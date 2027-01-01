import { BudgetReview, SkippedTest } from './AlgorithmSettings';
import { matchesConfig, readConfig, reviewable, skippedTest, type BudgetReceipt, type StrictPolicy } from './algorithmConfig';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Api, Draft, Experiment, Overview, PanelProps } from './contract';
import { sendPenguinTask, usePenguinTarget } from './usePenguinTarget';
import { boundTarget } from './benchmarkAgent';
import type { ExperimentDetail, RunEventItem, StreamConnectionState, TrialProgress, VerificationReport } from './engine-types';
import { canReadReport, defaultRunsPerCase, isObserveOnlySession, parseSession } from './engine-metrics';
import { mergeRunEvents, startRunStream, TERMINAL_RUN_STATUSES } from './run-stream';

export interface Handoff extends BudgetReceipt {
  reproduction?: StrictPolicy;
  external_report?: VerificationReport['external_report'];
  exp_id: string; round: number; plan_id: string; canvas_id: string; handoff_id: string;
  read_only?: boolean; prompt: string; status: string; expires_at: string; run_id?: string;
}

export function handoffPath(id: string, round: number) {
  return `/experiments/${encodeURIComponent(id)}/rounds/${round}/handoff`;
}

const labels: Record<string,string> = {
  pending:'待授权', authorized:'已授权 · 待领取', claimed:'已领取', revoked:'已撤销', expired:'已过期',
  queued:'已提交排队', running:'运行中', paused:'已暂停', pausing:'暂停中', completed:'计分结束', failed:'运行异常', cancelled:'已结束',
  diagnose_eval:'原版训练', diagnose:'诊断训练问题', propose:'生成与回测候选', holdout_eval:'独立测试',
};

export function scoringPercent(p?: TrialProgress) {
  if (!p || !Number.isSafeInteger(p.planned) || p.planned <= 0 || !Number.isSafeInteger(p.scored) || p.scored < 0 || p.scored > p.planned) return;
  return Math.floor(p.scored * 100 / p.planned);
}

type Snapshot = {
  report?: VerificationReport; detail?: ExperimentDetail; events: RunEventItem[];
  state: StreamConnectionState; note?: string; updated?: string;
};
const empty: Snapshot = {events:[], state:'idle'};
const now = () => new Date().toLocaleTimeString();

export function mergeProgress(current: VerificationReport | undefined, event: RunEventItem) {
  if (!current || current.run_id !== event.run_id || (current.seq ?? -1) >= event.seq) return current;
  const changes: Record<string,string> = {'run.started':'running','run.resumed':'running','run.pause_requested':'pausing','run.paused':'paused'};
  return {...current, seq:event.seq, stage:event.stage ?? current.stage, attempt:event.attempt ?? current.attempt,
    status:changes[event.event] ?? current.status, trial_progress:event.trial_progress ?? current.trial_progress};
}

export const RunContext = createContext<(Snapshot & {
  enginePulse?: boolean;
  handoff?: Handoff; error?: string; query: (action?: 'authorize'|'revoke', confirmed?:()=>void) => Promise<void>; busy: boolean;
}) | null>(null);

type Props = { api:Api; canvasId:string; experiment?:Experiment; round:number; draft:Draft; overview:Overview; refresh:()=>void; children:ReactNode };

// The parent keys this by canvas, experiment and round. Changing views never changes that key.
export function RunMonitor({api, canvasId, experiment, round, draft, overview, refresh, children}: Props) {
  const expId = experiment?.exp_id;
  const session = parseSession(overview.session);
  const observeOnly = isObserveOnlySession(session);
  const readable = canReadReport(session);
  const [snapshot, set] = useState(empty);
  const [handoff, receive] = useState<Handoff>();
  const [error, fail] = useState('');
  const [busy, lock] = useState(false);
  const [revision, retry] = useState(0);
  const request = useRef<AbortController | null>(null);
  const ref = draft.planRef;
  const planId = ref && ref.expId === expId && ref.round === round ? ref.planId : undefined;
  const runId = handoff?.run_id ?? (experiment?.current_round === round ? experiment.run_id : undefined) ?? snapshot.report?.run_id;
  const ended = TERMINAL_RUN_STATUSES.has(snapshot.report?.status ?? '');
  const poll = !!planId && !runId && !['revoked','expired'].includes(handoff?.status ?? '');
  // An observed handoff becoming a real run is the only start cue. Never replay on restore or resume.
  const waiting = useRef(false);
  const [enginePulse, pulse] = useState(false);
  useEffect(() => {
    if (!runId && handoff && poll) waiting.current = true;
    if (!waiting.current || !runId || snapshot.report?.run_id !== runId || snapshot.report.status !== 'running') return;
    waiting.current = false;
    pulse(true);
  }, [handoff, poll, runId, snapshot.report?.run_id, snapshot.report?.status]);
  useEffect(() => {
    if (!enginePulse) return;
    const timeout = setTimeout(() => pulse(false), 1500);
    return () => clearTimeout(timeout);
  }, [enginePulse]);
  async function query(action?: 'authorize'|'revoke',confirmed?:()=>void) {
    if (!expId || !planId || busy || (action && (!handoff || error))) return;
    request.current?.abort();
    const ac = new AbortController(); request.current = ac;
    if (action) lock(true);
    try {
      const result = await api<Handoff>(handoffPath(expId,round) + (action ? `/${action}` : ''),
        action ? {handoff_id:handoff!.handoff_id, plan_id:planId} : undefined, ac.signal);
      if (ac.signal.aborted) return;
      if (result.exp_id !== expId || result.round !== round || result.canvas_id !== canvasId || result.plan_id !== planId ||
          (handoff && result.handoff_id !== handoff.handoff_id)) throw new Error('原任务与当前画布或计划不一致');
      const expected = readConfig(draft.algorithmForm);
      if (expected && ['pending','authorized'].includes(result.status) && !matchesConfig(expected,result)) throw new Error('交接与算法配置或计分预算不一致');
      receive(result); fail('');
      if (action==='authorize' && result.status==='authorized' && !result.read_only) confirmed?.();
      if (result.run_id && !runId) refresh();
    } catch (e) {
      if (!ac.signal.aborted) fail(`交接待核对。${e instanceof Error ? e.message : '请查询原任务。'}`);
    } finally { if (request.current === ac) { request.current = null; lock(false); } }
  }
  useEffect(() => {
    if (!poll || !readable) return;
    const timer = setTimeout(() => { if (!request.current) void query(); retry(n => n+1); }, revision ? 2500 : 0);
    return () => clearTimeout(timer);
  }, [poll, revision, readable]);
  useEffect(() => () => request.current?.abort(), []);

  useEffect(() => {
    if (!expId || !readable || (!runId && planId)) return;
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function reconcile() {
      try {
        const report = await api<VerificationReport>(`/experiments/${encodeURIComponent(expId!)}/rounds/${round}/report`, undefined, ac.signal);
        if (ac.signal.aborted || report.exp_id !== expId || report.round !== round || (runId && report.run_id !== runId)) return;
        set(prev => (prev.report?.seq ?? -1) > (report.seq ?? -1) ? prev : {...prev, report, updated:now()});
        if (TERMINAL_RUN_STATUSES.has(report.status)) return;
      } catch { if (ac.signal.aborted) return; }
      timer = setTimeout(reconcile, 10000);
    }
    void reconcile();
    return () => { ac.abort(); clearTimeout(timer); };
  }, [api, expId, runId, round, readable, planId, experiment?.status]);

  useEffect(() => {
    if (!expId || !runId || ended || (!readable && !observeOnly)) return;
    const seed: VerificationReport = {exp_id:expId, round, run_id:runId, status:handoff?.run_id === runId ? handoff.status : experiment?.status === 'running' ? 'running' : 'queued', runs_per_case:Number(draft.runs ?? defaultRunsPerCase(session, draft.mode)), completed:0};
    return startRunStream({api, expId, round, runId, observeOnly,
      initialLastSeq:snapshot.report?.run_id === runId ? String(snapshot.report.seq ?? '') : '',
      onEvent(event) {
        set(prev => {
          const current = prev.report?.run_id === runId ? prev.report : seed;
          const report = mergeProgress(current, event);
          if (!report || report === current) return prev;
          if (observeOnly && ['run.completed','run.failed','run.cancelled'].includes(event.event)) report.status = event.event.slice(4);
          return {...prev, report, events:mergeRunEvents(prev.events, [event]), updated:now()};
        });
      },
      onSync({report, experiment:detail}) {
        if (report && (report.exp_id !== expId || report.round !== round || report.run_id !== runId)) return;
        set(prev => ({...prev, detail:detail ?? prev.detail, report:report && (report.seq ?? -1) >= (prev.report?.seq ?? -1) ? report : prev.report, updated:now()}));
      },
      onConnectionChange(state,note) { set(prev => prev.state === state && prev.note === note ? prev : {...prev,state,note}); },
    });
  }, [api, expId, round, runId, observeOnly, readable, ended]);
  useEffect(() => { if (ended || snapshot.report?.status === 'paused') refresh(); }, [ended, snapshot.report?.status]);
  return <RunContext.Provider value={{...snapshot,handoff,error,query,busy,enginePulse}}>{children}</RunContext.Provider>;
}

export function useApplicationAccess(draft:Draft, experiment:Experiment | undefined, round:number) {
  const report = useContext(RunContext)?.report;
  const plan = draft.planRef;
  if (!experiment || (!plan && report?.gate_policy !== 'holdout_mean_gt_3pp_v1')) return true;
  if (plan && (plan.expId !== experiment.exp_id || plan.round !== round)) return false;
  if (draft.write?.round === round && draft.write.expId === experiment.exp_id) return true;
  if (report?.round !== round || report.exp_id !== experiment.exp_id || (plan && report.plan_id !== plan.planId)) return false;
  return report.rolled_back || report.applied || (report.status === 'completed' && report.gate === 'approved' &&
    report.gate_policy === 'holdout_mean_gt_3pp_v1' && report.can_apply !== false && report.proof_valid === true && report.proof_issued === true);
}

function budgetNotice(report?: VerificationReport['external_report']) {
  if (!report?.budget_status) return null;
  const {recorded,max_trials:limit} = report.trial_progress ?? {};
  const counts = Number.isSafeInteger(recorded) && Number.isSafeInteger(limit)
    ? `已记录 ${recorded} 次作答，批准上限 ${limit} 次。` : '';
  return <p role="alert" className="rsi-engine-alert">
    {report.budget_status === 'exceeded' ? '已超出评测预算。' : '历史记录与批准的评测计划不一致。'}
    {counts}保留历史记录，停止追加评测和新写回。
  </p>;
}

export function TrialMeter({compact=false}: {compact?:boolean}) {
  const live = useContext(RunContext);
  if (!live) return null;
  const {report, handoff, state, updated} = live;
  const warning = budgetNotice(report?.external_report) ?? budgetNotice(handoff?.external_report);
  if (warning) return warning;
  const skipped = skippedTest(report?.external_report) || skippedTest(handoff?.external_report);
  if (skipped) return <div className="trial-meter" role="status">保留原版 V0 · 已跳过独立测试</div>;
  const progress = report?.trial_progress;
  const status = report?.status ?? handoff?.status;
  const started = report?.run_id && ['running','pausing','paused','failed','completed','cancelled'].includes(report.status);
  const percent = started ? scoringPercent(progress) : undefined;
  const phase = status === 'completed' ? report?.gate === 'approved' ? '门禁通过' : report?.gate === 'rejected' ? '未通过' : '无法判定'
    : status === 'running' && report?.stage ? labels[report.stage] ?? (percent === 100 ? '正在核验证据' : '运行中') : labels[status ?? ''] ?? '等待启动';
  const disconnected = state === 'reconnecting' || state === 'error';
  return <div className={`trial-meter${compact ? ' compact' : ''}`}>
    <span aria-live="polite">第 {report?.round ?? handoff?.round ?? 1} 轮 · {disconnected ? '连接中断' : phase}</span>
    <div>{percent === undefined ? <span className="meter-track"/> : <progress aria-label="本轮计分进度" value={percent} max={100}/>}
      {percent !== undefined && <b>{percent}%</b>}</div>
    <span>{disconnected ? `上次同步 ${updated ?? '—'}` : percent !== undefined && progress ? `已计分 ${progress.scored} / ${progress.planned} 次${progress.retry_trials ? ` · 纠错 +${progress.retry_trials}` : ''}` : started ? '正在获取进度' : '尚未计分'}</span>
    {!compact && progress && <p>预算 {progress.max_trials} · 无效 {progress.invalid} · 未确认 {progress.unconfirmed} · 中断 {progress.interrupted}</p>}
  </div>;
}

type Destination = Pick<PanelProps,'host'|'overview'|'boundSessionId'|'onBoundSessionChange'>;

// Persist only delivery state. A lost POST receipt must not trigger an implicit resend on remount.
function PenguinHandoff({item, destination}:{item:Handoff; destination:Destination}) {
  const target = usePenguinTarget({...destination, host:'penguin'});
  const session = boundTarget(target);
  const key = 'uep-delivery:' + item.handoff_id;
  const [state, setState] = useState(() => {
    try { return typeof localStorage === 'undefined' ? '' : localStorage.getItem(key) ?? ''; }
    catch { return 'unavailable'; }
  });
  const [error, fail] = useState('');
  const [queue, setQueue] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), [target.key]);
  async function send(create:boolean, queued=false) {
    if (request.current || (!create && !session) || !target.isCurrent()) return;
    const ac = new AbortController();
    request.current = ac;
    fail('');
    const save = (value:string) => {
      try {
        if (value) localStorage.setItem(key,value);
        else localStorage.removeItem(key);
      } catch { setState('unavailable'); return false; }
      setState(value);
      return true;
    };
    try {
      const prior = localStorage.getItem(key);
      if (prior) { setState(prior); return; }
      if (!save('checking')) return;
      const result = await sendPenguinTask(target,{
        prompt:item.prompt,title:'UEP 自进化实验', signal:ac.signal, useNewSession:create,
        requireMatchingContext:true, queueSessionId:queued ? session : undefined,
        onBoundSessionChange:destination.onBoundSessionChange,
      });
      if (result?.ok) save(result.queued ? 'queued' : 'sent');
      else if (!result || result.reason === 'delivery_unknown') save('unknown');
      else {
        save('');
        setQueue(result.reason === 'busy' && result.sessionId === session ? session ?? '' : '');
        fail(result.error || '未能发送，请核对会话。');
      }
    } catch { save('unknown'); }
    finally { request.current = null; }
  }
  if (state === 'unavailable') return <p>无法保存投递回执，请复制 Prompt。</p>;
  if (state) return <p role="status">{state === 'sent' ? 'Penguin 已接收，等待 Agent 领取。' :
    state === 'queued' ? '已在 Penguin 排队，等待 Agent 领取。' : '送达待核对，请查询原任务和 Penguin 队列，避免重发。'}</p>;
  return <div className="rsi-engine-actions">
    {session ? <button className="rsi-engine-btn" onClick={()=>void send(false,queue===session)}>
      {queue === session ? '确认排队发送' : '发送到当前 Penguin 会话'} · {session}
    </button> : <small>未验证当前 Penguin 会话，可复制 Prompt。</small>}
    {target.canCreate && <button className="rsi-engine-btn" onClick={()=>void send(true)}>新建会话并发送</button>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function HandoffReview({reset,confirmed,destination}: {reset:()=>void;confirmed?:()=>void;destination?:Destination}) {
  const visible = useRef(true);
  useEffect(()=>{visible.current=true; return ()=>{visible.current=false;};},[]);
  const live = useContext(RunContext);
  const [copy, note] = useState('');
  if (!live) return null;
  const {handoff:h, query, busy, error} = live;
  const warning = budgetNotice(h?.external_report) ?? budgetNotice(live.report?.external_report);
  if (warning) return <section className="rsi-engine-card">{warning}
    {error && <p role="alert">{error}</p>}
    <button className="rsi-engine-btn" disabled={busy} onClick={() => query()}>查询原任务</button>
  </section>;
  if (skippedTest(h?.external_report)) return <SkippedTest/>;
  const invalid = !!h && !reviewable(h, h.reproduction);
  return <section className="rsi-engine-card"><h3>任务交接 · UEP Skill</h3>
    {error && <p role="alert">{error}</p>}
    {h && <><p role="status">{labels[h.status] ?? h.status} · {h.exp_id} · 第 {h.round} 轮 · 有效期至 {h.expires_at}</p>
      {h.read_only || h.run_id ? <p>仅跟踪原任务 {h.run_id ?? '（交接已失效）'}，无法使用旧指令重新启动。</p> : <>
      <BudgetReview receipt={h} recipe={h.reproduction}/>
      <pre className="rsi-engine-pre">{h.prompt}</pre>
      <details><summary>查看接入方法</summary>将指令交给已绑定的 Agent，通过可信的 UEP Skill 领取。复制不等于授权。本计划只允许启动一次，写回需另行确认。</details>
      <button className="rsi-engine-btn" onClick={async () => {
        try { await navigator.clipboard.writeText(h.prompt); note('已复制，尚未确认送达'); } catch { note('请手动复制上方指令'); }
      }}>复制 Prompt</button><span role="status">{copy}</span>
      {destination?.host === 'penguin' && h.status === 'authorized' && !error && !busy && !invalid &&
        <PenguinHandoff key={h.handoff_id} item={h} destination={destination}/>}
      {h.status === 'pending' && <button className="rsi-engine-btn primary" disabled={busy || !!error || invalid} onClick={()=>query('authorize',()=>{ if (visible.current) confirmed?.(); })}>{busy?'正在核对授权…':'授权本次启动'}</button>}
      {['pending','authorized'].includes(h.status) && <button className="rsi-engine-btn" disabled={busy || !!error} onClick={() => query('revoke')}>撤销交接</button>}
      </>}
      {['expired','revoked'].includes(h.status) && <button className="rsi-engine-btn" onClick={reset}>返回配置</button>}</>}
    <button className="rsi-engine-btn" disabled={busy} onClick={() => query()}>查询原任务</button>
  </section>;
}
