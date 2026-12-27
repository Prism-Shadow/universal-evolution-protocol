import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { host as defaultHost } from './client';
import type { Draft, ImportedSession, PanelProps, SessionItem } from './contract';
import { SvgIcon } from './boardIcons';
import { driverName, mapLimited, targetLabel } from './skillCatalog';
import {
  MAX_SELECTED_SESSIONS,
  extractErrorDetails,
  formatSessionDate,
  generationIssue,
  materializeSelections,
  scoringGuide,
  sessionDisplayTitle,
  sessionKey,
  sessionPage,
  sessionTasks,
  splitSessions,
  type MaterializeFailure,
} from './sessionTasks';
import {
  buildExtractContextSignature,
  buildExtractionBrief,
  buildExtractionCliExamples,
  navigateHostToSession,
  presetBenchmarkId,
  type DispatchOutcome,
  type WindowLike,
} from './penguinDispatch';
import { receiveExtraction, useExtractionPolls, type ExtractionTask } from './extractionPolling';
import { sendPenguinTask, usePenguinTarget } from './usePenguinTarget';
import AskPenguinHelp from './AskPenguinHelp';

interface ExtractionAttempt {
  task: ExtractionTask;
  preparedCount: number;
  failures: MaterializeFailure[];
  brief: string;
  cli: string;
  outcome?: DispatchOutcome;
  showFallback?: boolean;
  copiedBrief?: boolean;
  copiedCli?: boolean;
}

export interface SessionExtractProps extends PanelProps {
  win?: WindowLike | null;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  return false;
}

export default function SessionLibrary(props: SessionExtractProps) {
  const {
    draft,
    setDraft,
    api,
    overview,
    scanSessions,
    generateBench,
    scanError,
    experiment,
    refresh,
    open,
    host: propHost,
    boundSessionId,
    onBoundSessionChange,
    canvasId,
    win,
  } = props;
  const effectiveHost = propHost ?? defaultHost;
  const source = draft.source;
  const imported = draft.imported ?? [];
  const [choosing, choose] = useState(!imported.length || generationIssue(draft)?.action === '继续导入');
  const selected = draft.selectedSessions ?? imported;
  const [onlySelected, restrict] = useState(false);
  const [search, filter] = useState('');
  const [preview, expand] = useState<string>();
  const [questions, cache] = useState(new Map<string, string[]>());
  const [turns, pick] = useState(new Map<string, number>());
  const [error, fail] = useState('');
  const [errorStatus, setErrorStatus] = useState<number | undefined>(undefined);
  const [errorKind, setErrorKind] = useState<'readonly' | 'confirm'>('readonly');
  const [busy, setBusy] = useState('');
  const [busyAction, setBusyAction] = useState<'extract' | 'import' | 'other' | ''>('');
  const [attempt, setAttempt] = useState<ExtractionAttempt>();
  const [useNewSession, setUseNewSession] = useState(false);
  const controller = useRef<{ active: AbortController; action: string } | null>(null);
  const feedbackRef = useRef<HTMLDivElement | null>(null);
  const dispatchAlertRef = useRef<HTMLDivElement | null>(null);
  const draftRef = useRef<Draft>(draft);
  draftRef.current = draft;

  const target = usePenguinTarget({ host: effectiveHost, boundSessionId, overview, win });
  const { resolution: targetResolution, canCreate: canCreateNewSession } = target;
  const blocked = !target.available && targetResolution.conflict;
  const signature = buildExtractContextSignature(draft, overview.namespace);
  const localPolls = useExtractionPolls(api, overview.namespace, (task, summary) => {
    if (task.namespace !== overview.namespace || task.canvasId !== canvasId) return;
    const active = !experiment && task.targetKey === target.key && target.isCurrent();
    setDraft(receiveExtraction(draftRef.current, task, summary, active));
    refresh();
  });
  const polls = props.extractionPolls ?? localPolls;
  const poll = polls.get(canvasId, target.key);
  let activePollText = poll?.status ?? '';
  if (poll?.ready) {
    if (draft.benchmark?.benchmark_id !== poll.task.benchmarkId) activePollText = '';
  } else if (poll && (poll.task.contextSignature !== signature || draft.pendingBenchmarkId !== poll.task.benchmarkId)) {
    activePollText = `上次提题的结果不会自动选用。${poll.status}`;
  }
  const dispatchOutcome = attempt?.outcome;
  const receiptMissing = dispatchOutcome?.reason === 'delivery_unknown';
  const extractLabel = blocked ? '准备任务单' : receiptMissing ? '核对后重发' : '让 Penguin 提题';
  const extractHint = receiptMissing
    ? '可打开会话或检查题库'
    : target.available && targetResolution.parentSessionId && !useNewSession
      ? '将发送至当前会话 · 选 1–32 条可让 Penguin 提题'
      : blocked ? '选 1–32 条可生成任务单，或手动导入' : '选 1–32 条可让 Penguin 提题，或手动导入';
  const sessionId = dispatchOutcome?.sessionId;
  const openSession = sessionId && effectiveHost === 'penguin' && !targetResolution.crossOrigin && (
    <button type="button" className="quiet-link" onClick={() => target.isCurrent() && navigateHostToSession(sessionId, win)}>
      打开该会话
    </button>
  );
  const materializeFailures = attempt?.failures ?? [];
  const showCliFallback = attempt?.showFallback;

  useLayoutEffect(() => () => controller.current?.active.abort(), []);

  useLayoutEffect(() => {
    setAttempt(undefined);
    setUseNewSession(false);
  }, [canvasId, target.key]);

  useLayoutEffect(() => {
    if (controller.current?.action === 'extract') {
      controller.current.active.abort();
      controller.current = null;
      setBusy('');
      setBusyAction('');
    }
    setAttempt(current => {
      if (current?.task.contextSignature === signature) return current;
      return current?.outcome?.ok && draft.benchmark?.benchmark_id === current.task.benchmarkId ? current : undefined;
    });
  }, [canvasId, target.key, signature, experiment?.exp_id, draft.benchmark?.benchmark_id]);

  useEffect(() => {
    if (!materializeFailures.length && !dispatchOutcome && !showCliFallback && !activePollText && !error) {
      return;
    }
    // In a short bottom dock the feedback wrapper's scroll margin can hide the warning behind the sticky footer.
    if (receiptMissing) dispatchAlertRef.current?.scrollIntoView?.({ block: 'start' });
    else feedbackRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [materializeFailures.length, dispatchOutcome, receiptMissing, showCliFallback, activePollText, error]);

  const editExtraction = (patch: Pick<Draft, 'selectedSessions' | 'improvementGoal'>) => {
    if (poll?.ready) polls.discard(canvasId);
    setAttempt(undefined);
    setDraft({ ...draftRef.current, ...patch, pendingBenchmarkId: undefined });
  };

  const updateSelected = (next: SessionItem[]) => {
    editExtraction({ selectedSessions: next.slice(0, MAX_SELECTED_SESSIONS) });
  };

  const request = async (
    label: string,
    kind: 'readonly' | 'confirm',
    work: (signal: AbortSignal) => Promise<void>,
    action: 'extract' | 'import' | 'other' = 'other',
  ) => {
    if (controller.current) return;
    const active = new AbortController();
    controller.current = { active, action };
    setBusy(label);
    setBusyAction(action);
    fail('');
    setErrorStatus(undefined);
    setErrorKind(kind);
    try {
      await work(active.signal);
    } catch (err) {
      if (!active.signal.aborted) {
        const parsed = extractErrorDetails(err);
        fail(parsed.message);
        setErrorStatus(parsed.status);
      }
    } finally {
      if (!active.signal.aborted) {
        controller.current = null;
        setBusy('');
        setBusyAction('');
      }
    }
  };

  if (!source) return <p>尚未连接会话来源。</p>;
  const sourceId = source.source_id;
  const { items = [], next } = draft.sessionIndex ?? {};
  const selectedKeys = new Set(selected.map(sessionKey));
  const locked = !!experiment;
  const atSelectionLimit = selected.length >= MAX_SELECTED_SESSIONS;

  const order = new Map(items.map((row, i) => [sessionKey(row), i + 1]));
  const importedByKey = new Map(imported.map(row => [sessionKey(row), row]));

  const titleOf = (row: SessionItem) => {
    const key = sessionKey(row);
    const previewQ = questions.get(key)?.[turns.get(key) ?? 0];
    const importedStmt = importedByKey.get(key)?.statement;
    return sessionDisplayTitle(row, previewQ, importedStmt, order.get(key));
  };

  const query = search.trim().toLowerCase();
  const visible = onlySelected
    ? selected
    : items.filter(row => {
        const key = sessionKey(row);
        return [
          row.source_id,
          row.session_id,
          titleOf(row),
          row.workspace_name,
          formatSessionDate(row),
          questions.get(key)?.join(' '),
        ]
          .join(' ')
          .toLowerCase()
          .includes(query);
      });

  const hidden = selected.length - visible.filter(s => selectedKeys.has(sessionKey(s))).length;
  const allVisibleSelected = visible.length > 0 && visible.every(row => selectedKeys.has(sessionKey(row)));

  function more() {
    if (next == null) return;
    void request('加载中…', 'readonly', async signal => {
      const page = await sessionPage(api, sourceId, next, signal);
      const unique = new Map([...items, ...page.items].map(row => [sessionKey(row), row]));
      setDraft({ ...draftRef.current, sessionIndex: { items: [...unique.values()], next: page.next } });
    });
  }

  function toggle(row: SessionItem) {
    const key = sessionKey(row);
    if (selectedKeys.has(key)) {
      if (onlySelected && selected.length === 1) restrict(false);
      updateSelected(selected.filter(s => sessionKey(s) !== key));
      return;
    }
    if (atSelectionLimit) {
      fail(`每次最多选择 ${MAX_SELECTED_SESSIONS} 条会话。`);
      setErrorKind('readonly');
      return;
    }
    updateSelected([...selected, row]);
  }

  function selectAllVisible() {
    if (allVisibleSelected) {
      const visibleKeys = new Set(visible.map(sessionKey));
      updateSelected(selected.filter(s => !visibleKeys.has(sessionKey(s))));
      return;
    }
    const additions = visible.filter(row => !selectedKeys.has(sessionKey(row)));
    const remaining = MAX_SELECTED_SESSIONS - selected.length;
    if (remaining <= 0) {
      fail(`每次最多选择 ${MAX_SELECTED_SESSIONS} 条会话。`);
      setErrorKind('readonly');
      return;
    }
    updateSelected([...selected, ...additions.slice(0, remaining)]);
  }

  function peek(row: SessionItem) {
    const key = sessionKey(row);
    expand(preview === key ? undefined : key);
    if (preview === key || questions.has(key)) return;
    void request('读取中…', 'readonly', async signal => {
      const tasks = await sessionTasks(api, row, signal);
      cache(prev => new Map(prev).set(key, tasks));
    });
  }

  function importSelected() {
    void request('导入中…', 'readonly', async signal => {
      const tasks = await mapLimited(selected, signal, async row => {
        const key = sessionKey(row);
        const existing = importedByKey.get(key);
        if (existing && !turns.has(key)) return existing;
        const list = questions.get(key) ?? (await sessionTasks(api, row, signal));
        const statement = list[turns.get(key) ?? 0];
        if (!statement) {
          throw new Error(`「${titleOf(row).slice(0, 48)}」没有可提取的用户任务，请取消勾选。`);
        }
        return { ...row, statement, rubric: scoringGuide(statement) };
      });
      const changed = tasks.length !== imported.length || tasks.some((row, i) => row !== imported[i]);
      if (changed) {
        setDraft({ ...draftRef.current, imported: tasks, benchmark: undefined, evidence: undefined });
      }
      choose(false);
      expand(undefined);
      pick(new Map());
    }, 'import');
  }

  function track(task: ExtractionTask, automatic: boolean) {
    setDraft({ ...draftRef.current, pendingBenchmarkId: task.benchmarkId });
    polls.start(task, automatic);
  }

  function isCurrent(task: ExtractionTask, signal: AbortSignal) {
    return !signal.aborted && target.isCurrent() && task.targetKey === target.key &&
      task.contextSignature === buildExtractContextSignature(draftRef.current, overview.namespace);
  }

  async function dispatchExtraction(
    prepared: ExtractionAttempt,
    signal: AbortSignal,
    opts: { forceNew?: boolean; queueSessionId?: string } = {},
  ) {
    const { task, preparedCount, brief, cli } = prepared;
    if (!isCurrent(task, signal)) return;
    setAttempt(undefined);
    const create = !opts.queueSessionId && Boolean(opts.forceNew || useNewSession || !targetResolution.sessionId);
    const outcome: DispatchOutcome | undefined = target.available && (!create || canCreateNewSession)
      ? await sendPenguinTask(target, {
          prompt: brief,
          title: `提题：${draft.target ? targetLabel(draft.target.target_id) : 'Skill'}`,
          signal,
          useNewSession: create,
          queueSessionId: opts.queueSessionId,
          onInterruptedPost: () => polls.start(task, false,
            `未确认提题任务是否送达。请先核对 Penguin 会话，或检查题库 ${task.benchmarkId}，避免重复发送。`),
          onBoundSessionChange,
        })
      : {
          ok: false,
          reason: 'unavailable',
          error: blocked || '当前未连接到同源 Penguin 宿主会话，请复制任务单或 CLI 示例在终端执行，完成后点击「立即检查」。',
        };
    if (!outcome || !isCurrent(task, signal)) return;
    const showFallback = !outcome.ok && (
      outcome.reason === 'restricted_approval' || outcome.reason === 'forbidden' ||
      outcome.reason === 'missing_skill' || outcome.reason === 'unavailable'
    );
    setAttempt({ task, preparedCount, brief, cli, failures: [], outcome, showFallback });
    if (outcome.ok || showFallback || outcome.reason === 'delivery_unknown') track(task, outcome.ok);
  }

  function startPenguinExtraction() {
    if (controller.current || !target.isCurrent() || !selected.length || selected.length > MAX_SELECTED_SESSIONS) return;
    const task: ExtractionTask = {
      canvasId,
      namespace: overview.namespace,
      targetKey: target.key,
      contextSignature: signature,
      benchmarkId: presetBenchmarkId(draft.target?.target_id),
    };
    // The previous task remains checkable until a new dispatch or fallback replaces it.
    if (poll?.ready) polls.discard(canvasId);
    setAttempt(undefined);
    if (draft.pendingBenchmarkId) setDraft({ ...draft, pendingBenchmarkId: undefined });

    void request('准备会话快照…', 'confirm', async signal => {
      const batch = await materializeSelections(api, selected, signal);
      if (!isCurrent(task, signal)) return;
      // Freeze the exact successful subset and ID for every retry, copy and manual check.
      const prepared: ExtractionAttempt = {
        task,
        preparedCount: batch.succeeded.length,
        failures: batch.failed,
        brief: buildExtractionBrief({
          targetLabel: draft.target ? targetLabel(draft.target.target_id) : '目标 Skill',
          improvementGoal: draft.improvementGoal,
          benchmarkId: task.benchmarkId,
          sessions: batch.succeeded,
        }),
        cli: buildExtractionCliExamples(task.benchmarkId, batch.succeeded),
      };
      if (batch.failed.length) {
        setAttempt(prepared);
        return;
      }
      setBusy('发送提题任务…');
      await dispatchExtraction(prepared, signal);
    }, 'extract');
  }

  function retryExtraction(label: string, opts: { forceNew?: boolean; queueSessionId?: string } = {}) {
    if (!attempt?.preparedCount) return;
    void request(label, 'confirm', signal => dispatchExtraction(attempt, signal, opts), 'extract');
  }

  async function copyExtraction(kind: 'brief' | 'cli') {
    if (!attempt || !target.isCurrent()) return;
    const ok = await copyText(attempt[kind]);
    if (!target.isCurrent()) return;
    const key = kind === 'brief' ? 'copiedBrief' : 'copiedCli';
    setAttempt(current => current?.task === attempt.task && current.showFallback ? { ...current, [key]: ok } : current);
  }

  const { training, test, skipped } = splitSessions(imported, sourceId);
  const issue = generationIssue(draft);
  const update = (row: ImportedSession, patch: Partial<ImportedSession>) => {
    const key = sessionKey(row);
    setDraft({
      ...draft,
      imported: imported.map(s => (sessionKey(s) === key ? { ...s, ...patch } : s)),
      benchmark: undefined,
      evidence: undefined,
    });
  };
  const showList = () => {
    updateSelected(imported);
    choose(true);
    expand(undefined);
    fail('');
    filter('');
    restrict(false);
    if (!draft.sessionIndex) scanSessions?.();
  };
  const message = error || scanError;
  const effectiveErrorKind: 'readonly' | 'confirm' = scanError && !error ? 'readonly' : errorKind;

  return (
    <section className="desktop-tools session-picker" aria-busy={!!busy}>
      {draft.pendingNoticeBenchmark && (
        <div className="rsi-bench-notice" role="status">
          <div>
            <strong>新题库已导入：{draft.pendingNoticeBenchmark.name}</strong>
            <small>
              检测到当前实验上下文已变更，未自动覆盖您的草稿。
            </small>
          </div>
          <button
            type="button"
            className="quiet-link"
            onClick={() => open('bench')}
          >
            查看新题库
          </button>
        </div>
      )}

      {choosing ? (
        <>
          <div className="tool-line">
            <strong>
              {driverName(source)} · {next != null ? '已加载 ' : ''}
              {items.length} 条会话
            </strong>
            <button
              className="quiet-link"
              disabled={!!busy}
              onClick={() => {
                fail('');
                cache(new Map());
                pick(new Map());
                expand(undefined);
                restrict(false);
                filter('');
                scanSessions?.();
              }}
            >
              <SvgIcon id="refresh" size={14} /> 重新扫描
            </button>
          </div>

          {locked && <small>仅供查看。这里列出该来源的全部会话，本轮题目请在测试题库中查看。</small>}

          {(materializeFailures.length > 0 || dispatchOutcome || activePollText || showCliFallback || message) && (
            <div ref={feedbackRef} className="rsi-extract-feedback">
              {materializeFailures.length > 0 && (
                <div className="rsi-extract-failures" role="alert">
                  <strong>部分会话准备失败（共 {materializeFailures.length} 条）</strong>
                  <ul>
                    {materializeFailures.map(item => (
                      <li key={`${item.source_id}\0${item.session_id}`}>
                        <code>
                          {item.source_id} / {item.session_id}
                        </code>
                        ：{item.error}
                      </li>
                    ))}
                  </ul>
                  <div className="tool-line">
                    <small>已成功准备 {attempt?.preparedCount} 条会话，请确认是否仅用成功项继续。</small>
                    <button
                      type="button"
                      className="primary"
                      disabled={!attempt?.preparedCount || !!busy}
                      onClick={() => retryExtraction('发送提题任务…')}
                    >
                      仅用成功项继续
                    </button>
                  </div>
                </div>
              )}

              {dispatchOutcome?.ok && (
                <div className="rsi-extract-success" role="status">
                  <div className="tool-line">
                    <strong>
                      已发送提题任务至 Penguin 会话 {dispatchOutcome.sessionId}
                      {dispatchOutcome.queued ? '（已加入队列）' : ''}
                    </strong>
                    {openSession}
                  </div>
                </div>
              )}

              {dispatchOutcome && !dispatchOutcome.ok && (
                <div ref={dispatchAlertRef} className="rsi-extract-failures" role="alert">
                  <strong>{dispatchOutcome.error}</strong>
                  <div className="tool-line">
                    {receiptMissing && openSession}
                    {dispatchOutcome.reason === 'busy' && dispatchOutcome.sessionId && (
                      <button
                        type="button"
                        className="primary"
                        disabled={!!busy}
                        onClick={() => retryExtraction('排队发送…', { queueSessionId: dispatchOutcome.sessionId })}
                      >
                        排队发送
                      </button>
                    )}
                    {(dispatchOutcome.reason === 'busy' ||
                      dispatchOutcome.reason === 'restricted_approval' ||
                      dispatchOutcome.reason === 'forbidden' ||
                      dispatchOutcome.reason === 'project_conflict') &&
                      canCreateNewSession && (
                        <button
                          type="button"
                          disabled={!!busy}
                          onClick={() => retryExtraction('新建会话发送…', { forceNew: true })}
                        >
                          新建会话
                        </button>
                      )}
                    <button type="button" onClick={() => {
                      if (!attempt || !target.isCurrent()) return;
                      setAttempt({ ...attempt, showFallback: true });
                      if (poll?.task !== attempt.task) track(attempt.task, false);
                    }}>
                      复制任务单 / CLI
                    </button>
                  </div>
                </div>
              )}

              {(activePollText || showCliFallback) && (
                <div className="rsi-extract-poll" role="status">
                  {activePollText && <p>{activePollText}</p>}
                  {poll && !poll.ready && (
                    <div className="tool-line">
                      <button
                        type="button"
                        disabled={poll.checking}
                        onClick={() => void poll.checkNow()}
                      >
                        {poll.checking ? '检查中…' : '立即检查'}
                      </button>
                      {poll.running && (
                        <button
                          type="button"
                          className="quiet-link"
                          onClick={poll.stop}
                        >
                          停止等待
                        </button>
                      )}
                    </div>
                  )}

                  {showCliFallback && attempt && (
                    <div className="rsi-extract-fallback">
                      <div className="tool-line">
                        <button
                          type="button"
                          onClick={() => void copyExtraction('brief')}
                        >
                          {attempt.copiedBrief ? '已复制任务单' : '复制任务单'}
                        </button>
                        <button
                          type="button"
                          onClick={() => void copyExtraction('cli')}
                        >
                          {attempt.copiedCli ? '已复制 CLI 示例' : '复制本机 CLI 示例'}
                        </button>
                      </div>
                      <pre className="rsi-help-box__pre">{attempt.brief}</pre>
                      <details>
                        <summary>本机 CLI 示例</summary>
                        <pre className="rsi-help-box__pre">{attempt.cli}</pre>
                      </details>
                    </div>
                  )}
                </div>
              )}

              {message && (
                <div className="rsi-help-stack">
                  <p role="alert">{message}</p>
                  <AskPenguinHelp
                    host={effectiveHost}
                    overview={overview}
                    operation="读取或导入历史会话"
                    driver={source.driver}
                    sourceId={source.source_id}
                    targetId={draft.target?.target_id}
                    status={errorStatus}
                    error={message}
                    retryKind={effectiveErrorKind}
                    onRetry={() => {
                      fail('');
                      setErrorStatus(undefined);
                      if (effectiveErrorKind === 'readonly') scanSessions?.();
                    }}
                    boundSessionId={boundSessionId}
                    onBoundSessionChange={onBoundSessionChange}
                    win={win}
                    compact
                  />
                </div>
              )}
            </div>
          )}

          {(items.length > 0 || onlySelected) && (
            <>
              {onlySelected ? (
                <div className="picker-filter">
                  <button className="quiet-link" onClick={() => restrict(false)}>
                    <SvgIcon id="arrowLeft" size={14} /> 全部会话
                  </button>
                  <button
                    className="quiet-link"
                    disabled={!!busy}
                    onClick={() => {
                      updateSelected([]);
                      restrict(false);
                    }}
                  >
                    清空选择
                  </button>
                </div>
              ) : (
                <div className="picker-filter">
                  <input
                    type="search"
                    placeholder="搜索项目、标题或时间"
                    aria-label="搜索历史会话"
                    value={search}
                    onChange={e => filter(e.target.value)}
                  />
                  {!locked && (
                    <button
                      className="quiet-link"
                      disabled={!!busy || !visible.length}
                      onClick={selectAllVisible}
                    >
                      {allVisibleSelected ? '取消全选' : '全选当前结果'}
                    </button>
                  )}
                </div>
              )}

              <div className="picker-group">
                {visible.map(row => {
                  const key = sessionKey(row);
                  const id = row.session_id;
                  const checked = selectedKeys.has(key);
                  const expanded = preview === key;
                  const list = questions.get(key);
                  const prior = importedByKey.get(key);
                  const turn = turns.get(key) ?? (prior && list ? list.indexOf(prior.statement) : 0);
                  const when = formatSessionDate(row);
                  const name = titleOf(row);
                  const shortId = id.length > 18 ? `…${id.slice(-8)}` : id;
                  const context = [row.workspace_name, when || shortId].filter(Boolean).join(' · ');
                  const label = `${name.slice(0, 64)} · ${shortId}`;
                  return (
                    <div key={key} className={`session-item${checked ? ' selected' : ''}`}>
                      <div className="session-row">
                        <label>
                          {!locked && (
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={!!busy || (!checked && atSelectionLimit)}
                              onChange={() => toggle(row)}
                              aria-label={`选择 ${label}`}
                            />
                          )}
                          <span>
                            <strong title={name}>{name}</strong>
                            <small title={id}>{context}</small>
                          </span>
                        </label>
                        <button
                          className="quiet-link"
                          aria-expanded={expanded}
                          disabled={!!busy}
                          aria-label={`${expanded ? '收起' : '预览'} ${label}`}
                          onClick={() => peek(row)}
                        >
                          {expanded ? '收起' : '预览'} <SvgIcon id="chevronRight" size={13} />
                        </button>
                      </div>
                      {expanded && (
                        <section className="task-preview">
                          {!list ? (
                            <small>{busy || '暂时无法预览'}</small>
                          ) : list.length === 0 ? (
                            <small>没有可提取的用户任务。</small>
                          ) : (
                            list.map((q, i) => (
                              <label key={i}>
                                {!locked && (
                                  <input
                                    type="radio"
                                    name={`turn-${key}`}
                                    checked={checked && turn === i}
                                    onChange={() => {
                                      pick(new Map(turns).set(key, i));
                                      if (!checked) toggle(row);
                                    }}
                                  />
                                )}
                                <span>{q}</span>
                              </label>
                            ))
                          )}
                        </section>
                      )}
                    </div>
                  );
                })}
                {!visible.length && (
                  <div className="picker-empty">
                    没有匹配的会话。
                    <button className="quiet-link" onClick={() => filter('')}>
                      清除搜索
                    </button>
                  </div>
                )}
              </div>
            </>
          )}

          {next != null && !onlySelected && (
            <button className="quiet-link" disabled={!!busy} onClick={more}>
              加载更多
            </button>
          )}
          {!onlySelected && !items.length && !message && (
            <p className="picker-empty">这个 Agent 还没有可用的历史会话。</p>
          )}

          {!locked && (
            <div className="rsi-extract-box">
              <label className="rsi-extract-box__field">
                <small>改进目标（选填，留空亦可）</small>
                <input
                  type="text"
                  aria-label="改进目标（选填）"
                  placeholder="选填：希望重点改进的行为或边界（可留空）"
                  value={draft.improvementGoal ?? ''}
                  disabled={!!busy}
                  onChange={e => editExtraction({ improvementGoal: e.target.value })}
                />
              </label>

              {effectiveHost === 'penguin' && !blocked && (
                <div className="rsi-extract-box__target">
                  <small>
                    {targetResolution.crossOrigin
                      ? '当前面板为跨域嵌入，请使用复制任务单或 CLI 示例。'
                      : targetResolution.sessionId && !useNewSession
                        ? targetResolution.parentSessionId
                          ? `将发送至当前停靠会话 ${targetResolution.sessionId}`
                          : `将发送至会话 ${targetResolution.sessionId}（已绑定）`
                        : canCreateNewSession
                          ? '将自动新建会话发送提题任务'
                          : '未检测到同源 Penguin 宿主项目/Agent，将提供任务单与 CLI 示例'}
                  </small>
                  {targetResolution.sessionId && canCreateNewSession && (
                    <button
                      type="button"
                      className="quiet-link"
                      disabled={!!busy}
                      onClick={() => {
                        setAttempt(undefined);
                        setUseNewSession(v => !v);
                      }}
                    >
                      {useNewSession ? '改回当前会话' : '改用新建会话'}
                    </button>
                  )}
                </div>
              )}

              {targetResolution.conflict && !useNewSession && (
                <div className="rsi-bench-notice rsi-bench-notice--draft" role="status">
                  <span>{targetResolution.conflict}</span>
                  {canCreateNewSession && (
                    <button type="button" className="quiet-link" disabled={!!busy} onClick={() => {
                      setAttempt(undefined);
                      setUseNewSession(true);
                    }}>
                      新建会话
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {!locked && (items.length > 0 || selected.length > 0 || imported.length > 0) && (
            <footer className="picker-footer">
              <div>
                {selected.length ? (
                  <button
                    className="selected-count"
                    aria-pressed={onlySelected}
                    disabled={!!busy}
                    onClick={() => restrict(!onlySelected)}
                  >
                    已选 {selected.length} / {MAX_SELECTED_SESSIONS} 条 <SvgIcon id="chevronRight" size={13} />
                  </button>
                ) : (
                  <strong>请选择会话</strong>
                )}
                <small>
                  {atSelectionLimit
                    ? `已达上限 ${MAX_SELECTED_SESSIONS} 条`
                    : hidden
                      ? `有 ${hidden} 条不在当前结果中`
                      : draft.benchmark
                        ? '更换会话后需重新生成题库'
                        : extractHint}
                </small>
              </div>
              {!!imported.length && (
                <button
                  disabled={!!busy}
                  className="quiet-link"
                  onClick={() => {
                    choose(false);
                    fail('');
                  }}
                >
                  返回
                </button>
              )}
              <button
                type="button"
                disabled={!!busy || !selected.length || selected.length > MAX_SELECTED_SESSIONS}
                onClick={startPenguinExtraction}
              >
                {busyAction === 'extract' && busy ? busy : extractLabel}
              </button>
              <button
                className="primary"
                disabled={!!busy || !selected.length}
                onClick={importSelected}
              >
                {busyAction === 'import' && busy ? busy : '导入所选会话'}
              </button>
            </footer>
          )}
        </>
      ) : (
        <>
          <div className="tool-line">
            <strong>已导入 {imported.length} 条会话</strong>
            {!locked && (
              <button className="quiet-link" onClick={showList}>
                <SvgIcon id="plus" size={14} /> 调整会话
              </button>
            )}
          </div>
          <small>{locked ? '展开查看已导入的题目和评分规则。' : '展开可编辑题目和评分规则。'}题库不包含完整会话。</small>
          <div className="picker-group">
            {imported.map((row, i) => {
              const key = sessionKey(row);
              const group = training.includes(row) ? '训练' : test.includes(row) ? '测试' : '跳过';
              const attached = draft.evidence?.includes(row.session_id);
              return (
                <details className="task-review" key={key}>
                  <summary>
                    <small>{group}</small>
                    <span>{row.statement || '未填写题干'}</span>
                    <SvgIcon id="chevronRight" size={14} />
                  </summary>
                  <fieldset disabled={locked}>
                    <label>
                      题干
                      <textarea
                        rows={3}
                        value={row.statement}
                        aria-label={`第 ${i + 1} 题题干`}
                        onChange={e => update(row, { statement: e.target.value })}
                      />
                    </label>
                    <label>
                      评分规则
                      <textarea
                        rows={4}
                        value={row.rubric}
                        aria-label={`第 ${i + 1} 题评分规则`}
                        onChange={e => update(row, { rubric: e.target.value })}
                      />
                    </label>
                    {group === '训练' && !locked && (
                      <label className="evidence-option">
                        <input
                          type="checkbox"
                          checked={!!attached}
                          disabled={!attached && (draft.evidence?.length ?? 0) >= 32}
                          onChange={() =>
                            setDraft({
                              ...draft,
                              evidence: attached
                                ? draft.evidence?.filter(id => id !== row.session_id)
                                : [...(draft.evidence ?? []), row.session_id],
                            })
                          }
                        />
                        额外引用整条会话作归因证据，运行时可能发送给模型
                      </label>
                    )}
                  </fieldset>
                </details>
              );
            })}
          </div>
          {!!skipped && <small>已跳过 {skipped} 个空白或重复任务。</small>}
          {issue && <p role="status">{issue.detail}</p>}
          {message && (
            <div className="rsi-help-stack">
              <p role="alert">{message}</p>
              <AskPenguinHelp
                host={effectiveHost}
                overview={overview}
                operation="生成测试题库"
                driver={source.driver}
                sourceId={source.source_id}
                targetId={draft.target?.target_id}
                status={errorStatus}
                error={message}
                retryKind="confirm"
                onRetry={() => {
                  fail('');
                  setErrorStatus(undefined);
                }}
                boundSessionId={boundSessionId}
                onBoundSessionChange={onBoundSessionChange}
                compact
              />
            </div>
          )}
          {!locked && (
            <footer className="picker-footer">
              <span>
                训练 {training.length} 题 · 测试 {test.length} 题
              </span>
              {!test.length ? (
                <button className="primary" onClick={showList}>
                  继续导入
                </button>
              ) : (
                <button className="primary" disabled={!!busy || !!issue} onClick={generateBench}>
                  {draft.benchmark ? '重新生成题库' : '生成测试题库'}
                </button>
              )}
            </footer>
          )}
        </>
      )}
    </section>
  );
}
