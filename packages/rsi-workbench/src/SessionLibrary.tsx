import { useEffect, useMemo, useRef, useState } from 'react';
import { host as defaultHost } from './client';
import type { Benchmark, Draft, ImportedSession, Overview, PanelProps, SessionItem } from './contract';
import { SvgIcon } from './boardIcons';
import { sameSessionRead, type SessionReadScope } from './sourceRetry';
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
  createAndDispatchSession,
  dispatchToExistingSession,
  extractHostContext,
  navigateHostToSession,
  pollBenchmarkOnce,
  presetBenchmarkId,
  resolveTargetSession,
  shouldUpdateBoundSession,
  startBenchmarkPolling,
  type BenchmarkPollController,
  type DispatchOutcome,
  type WindowLike,
} from './penguinDispatch';
import AskPenguinHelp from './AskPenguinHelp';

export interface SessionExtractProps extends PanelProps {
  boundSessionId?: string;
  onBoundSessionChange?: (sessionId: string) => void;
  onStartPolling?: (benchmarkId: string, contextSignature: string) => void;
  onStopPolling?: () => void;
  pollingBenchmarkId?: string;
  pollingStatus?: string;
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
    onStartPolling,
    onStopPolling,
    pollingBenchmarkId,
    pollingStatus,
    win,
  } = props;
  const effectiveHost = propHost ?? defaultHost;
  const source = draft.source;
  const imported = draft.imported ?? [];
  const [choosing, choose] = useState(!imported.length || generationIssue(draft)?.action === '继续导入');
  const [selected, select] = useState<SessionItem[]>(() =>
    draft.selectedSessions?.length ? draft.selectedSessions : imported,
  );
  const [onlySelected, restrict] = useState(false);
  const [search, filter] = useState('');
  const [preview, expand] = useState<string>();
  const [questions, cache] = useState(new Map<string, string[]>());
  const [turns, pick] = useState(new Map<string, number>());
  const [failedRead, setFailedRead] = useState<{scope: SessionReadScope; retry: () => void}>();
  const [error, fail] = useState('');
  const [errorStatus, setErrorStatus] = useState<number | undefined>(undefined);
  const [errorKind, setErrorKind] = useState<'readonly' | 'confirm'>('readonly');
  const [busy, setBusy] = useState('');
  const [busyAction, setBusyAction] = useState<'extract' | 'import' | 'other' | ''>('');
  const [extractBenchId, setExtractBenchId] = useState(() => draft.pendingBenchmarkId ?? '');
  const [materializeFailures, setMaterializeFailures] = useState<MaterializeFailure[]>([]);
  const [materializedRows, setMaterializedRows] = useState<SessionItem[]>([]);
  const [dispatchOutcome, setDispatchOutcome] = useState<DispatchOutcome | null>(null);
  const [useNewSession, setUseNewSession] = useState(false);
  const [copiedBrief, setCopiedBrief] = useState(false);
  const [copiedCli, setCopiedCli] = useState(false);
  const [showCliFallback, setShowCliFallback] = useState(false);
  const [localPollBenchId, setLocalPollBenchId] = useState('');
  const [localPollMessage, setLocalPollMessage] = useState('');
  const [localCheckBusy, setLocalCheckBusy] = useState(false);

  const controller = useRef<AbortController | null>(null);
  const localPollRef = useRef<BenchmarkPollController | null>(null);
  const feedbackRef = useRef<HTMLDivElement | null>(null);
  const draftRef = useRef<Draft>(draft);
  const overviewRef = useRef<Overview>(overview);
  draftRef.current = draft;
  overviewRef.current = overview;

  useEffect(() => {
    return () => {
      controller.current?.abort();
      localPollRef.current?.stop();
    };
  }, []);

  useEffect(() => {
    if (!materializeFailures.length && !dispatchOutcome && !showCliFallback && !localPollMessage && !pollingStatus && !error) {
      return;
    }
    feedbackRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [materializeFailures.length, dispatchOutcome, showCliFallback, localPollMessage, pollingStatus, error]);

  const updateSelected = (next: SessionItem[]) => {
    const capped = next.slice(0, MAX_SELECTED_SESSIONS);
    select(capped);
    setDraft({ ...draftRef.current, selectedSessions: capped });
    setMaterializeFailures([]);
    setMaterializedRows([]);
    setDispatchOutcome(null);
    setExtractBenchId('');
  };

  const readScope = { draft, experimentId: experiment?.exp_id, search, onlySelected, turns, preview };
  const staleRead = failedRead && !sameSessionRead(failedRead.scope, readScope);
  useEffect(() => {
    if (!staleRead) return;
    setFailedRead(undefined);
    setErrorStatus(undefined);
    fail('');
  }, [staleRead]);

  const request = async (
    label: string,
    kind: 'confirm' | {retry: () => void; previewKey?: string},
    work: (signal: AbortSignal) => Promise<void>,
    action: 'extract' | 'import' | 'other' = 'other',
  ) => {
    if (controller.current) return;
    const active = new AbortController();
    controller.current = active;
    setBusy(label);
    setBusyAction(action);
    fail('');
    setErrorStatus(undefined);
    setFailedRead(undefined);
    setErrorKind(kind === 'confirm' ? 'confirm' : 'readonly');
    try {
      await work(active.signal);
    } catch (err) {
      if (!active.signal.aborted) {
        const parsed = extractErrorDetails(err);
        fail(parsed.message);
        setErrorStatus(parsed.status);
        if (kind !== 'confirm') {
          setFailedRead({scope: {...readScope, preview: kind.previewKey ?? preview}, retry: kind.retry});
        }
      }
    } finally {
      if (!active.signal.aborted) {
        controller.current = null;
        setBusy('');
        setBusyAction('');
      }
    }
  };

  const [targetTick, setTargetTick] = useState(0);
  const targetResolution = useMemo(() => {
    void targetTick;
    return resolveTargetSession({ host: effectiveHost, boundSessionId, win });
  }, [effectiveHost, boundSessionId, win, targetTick]);

  useEffect(() => {
    if (effectiveHost !== 'penguin' || win !== undefined || typeof window === 'undefined') return;
    let lastKey = JSON.stringify(resolveTargetSession({ host: effectiveHost, boundSessionId }));
    const sync = () => {
      const nextKey = JSON.stringify(resolveTargetSession({ host: effectiveHost, boundSessionId }));
      if (nextKey !== lastKey) {
        lastKey = nextKey;
        setTargetTick(t => t + 1);
      }
    };
    window.addEventListener('focus', sync);
    window.addEventListener('pointerdown', sync, true);
    document.addEventListener('visibilitychange', sync);
    let parentWin: Window | null = null;
    try {
      if (window.parent && window.parent !== window && window.parent.location.origin === window.location.origin) {
        parentWin = window.parent;
        parentWin.addEventListener('popstate', sync);
        parentWin.addEventListener('hashchange', sync);
      }
    } catch {}
    const timer = window.setInterval(sync, 500);
    return () => {
      window.removeEventListener('focus', sync);
      window.removeEventListener('pointerdown', sync, true);
      document.removeEventListener('visibilitychange', sync);
      if (parentWin) {
        try {
          parentWin.removeEventListener('popstate', sync);
          parentWin.removeEventListener('hashchange', sync);
        } catch {}
      }
      window.clearInterval(timer);
    };
  }, [effectiveHost, boundSessionId, win]);

  const hostContext = useMemo(() => extractHostContext(overview, null, win), [overview, win]);
  const canCreateNewSession = Boolean(
    effectiveHost === 'penguin' &&
      !targetResolution.crossOrigin &&
      targetResolution.mode !== 'unavailable' &&
      hostContext.projectId &&
      hostContext.agentId,
  );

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
    void request('加载中…', {retry: more}, async signal => {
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
    readPreview(row);
  }

  function readPreview(row: SessionItem) {
    const key = sessionKey(row);
    void request('读取中…', {retry: () => readPreview(row), previewKey: key}, async signal => {
      const tasks = await sessionTasks(api, row, signal);
      cache(prev => new Map(prev).set(key, tasks));
    });
  }

  function importSelected() {
    void request('导入中…', {retry: importSelected}, async signal => {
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

  function beginLocalPolling(benchmarkId: string, contextSig: string) {
    localPollRef.current?.stop();
    setLocalPollBenchId(benchmarkId);
    setLocalPollMessage(`正在等待 Penguin 导入题库 ${benchmarkId}…`);
    localPollRef.current = startBenchmarkPolling({
      api,
      benchmarkId,
      onStep: step => {
        if (step.state === 'waiting') {
          setLocalPollMessage(`正在等待 Penguin 导入题库 ${benchmarkId}（尚未就绪）…`);
          return;
        }
        if (step.state === 'timeout') {
          setLocalPollMessage(`等待 ${benchmarkId} 超时（10 分钟），可点击「立即检查」或复制 CLI 手动核对。`);
          return;
        }
        if (step.state === 'auth_error') {
          setLocalPollMessage(step.error);
          return;
        }
        if (step.state === 'error') {
          setLocalPollMessage(`检查题库失败：${step.error}`);
          return;
        }
        if (step.state === 'ready') {
          refresh();
          const currentDraft = draftRef.current;
          const currentSig = buildExtractContextSignature(currentDraft, overviewRef.current.namespace);
          if (currentSig !== contextSig) {
            setDraft({
              ...currentDraft,
              pendingBenchmarkId: undefined,
              pendingNoticeBenchmark: step.summary,
            });
            setLocalPollMessage(`题库 ${step.summary.benchmark_id} 已就绪（当前实验上下文已变更，未自动覆盖草稿）。`);
          } else {
            setDraft({
              ...currentDraft,
              benchmark: step.summary,
              pendingBenchmarkId: undefined,
              pendingNoticeBenchmark: undefined,
            });
            setLocalPollMessage(`已选中新题库：${step.composition.displayTitle}。请前往自进化引擎核对并确认后启动实验。`);
          }
          setLocalPollBenchId('');
          setExtractBenchId('');
        }
      },
    });
  }

  async function dispatchExtraction(
    sessionsForBrief: SessionItem[],
    benchmarkId: string,
    opts: { forceNew?: boolean; queueIfBusy?: boolean } = {},
  ) {
    const liveTarget = resolveTargetSession({ host: effectiveHost, boundSessionId, win });
    const liveHostContext = extractHostContext(overviewRef.current, null, win);
    const canCreateLive = Boolean(
      effectiveHost === 'penguin' &&
        !liveTarget.crossOrigin &&
        liveTarget.mode !== 'unavailable' &&
        liveHostContext.projectId &&
        liveHostContext.agentId,
    );
    const prompt = buildExtractionBrief({
      targetLabel: draft.target ? targetLabel(draft.target.target_id) : '目标 Skill',
      improvementGoal: draft.improvementGoal,
      benchmarkId,
      sessions: sessionsForBrief,
    });
    const contextSig = buildExtractContextSignature(draftRef.current, overviewRef.current.namespace);
    const canHostDispatch =
      effectiveHost === 'penguin' &&
      !liveTarget.crossOrigin &&
      liveTarget.mode !== 'unavailable' &&
      (Boolean(liveTarget.sessionId && !useNewSession && !opts.forceNew) ||
        canCreateLive);

    if (!canHostDispatch) {
      setShowCliFallback(true);
      setDraft({ ...draftRef.current, pendingBenchmarkId: benchmarkId });
      setDispatchOutcome({
        ok: false,
        reason: 'unavailable',
        error: '当前未连接到同源 Penguin 宿主会话，请复制任务单或 CLI 示例在终端执行，完成后点击「手动检查」。',
      });
      return;
    }

    const shouldNew = opts.forceNew || useNewSession || !liveTarget.sessionId;
    const result = shouldNew
      ? await createAndDispatchSession({
          projectId: liveHostContext.projectId,
          agentId: liveHostContext.agentId,
          title: `提题：${draft.target ? targetLabel(draft.target.target_id) : 'Skill'}`,
          prompt,
          apiBase: liveHostContext.apiBase,
        })
      : await dispatchToExistingSession({
          sessionId: liveTarget.sessionId!,
          prompt,
          queueIfBusy: opts.queueIfBusy,
          overviewProjectId: liveHostContext.projectId,
          apiBase: liveHostContext.apiBase,
        });

    setDispatchOutcome(result);
    if (!result.ok) {
      if (
        result.reason === 'restricted_approval' ||
        result.reason === 'forbidden' ||
        result.reason === 'missing_skill' ||
        result.reason === 'unavailable'
      ) {
        setShowCliFallback(true);
      }
      return;
    }

    if (shouldUpdateBoundSession(liveTarget, shouldNew, result.sessionId)) {
      onBoundSessionChange?.(result.sessionId);
    }
    setDraft({ ...draftRef.current, pendingBenchmarkId: benchmarkId });
    if (onStartPolling) {
      onStartPolling(benchmarkId, contextSig);
    } else {
      beginLocalPolling(benchmarkId, contextSig);
    }
  }

  function startPenguinExtraction() {
    if (!selected.length || selected.length > MAX_SELECTED_SESSIONS) return;
    const nextBenchId =
      dispatchOutcome?.ok || !extractBenchId
        ? presetBenchmarkId(draft.target?.target_id)
        : extractBenchId;
    setExtractBenchId(nextBenchId);
    setDispatchOutcome(null);
    setShowCliFallback(false);

    void request('准备会话快照…', 'confirm', async signal => {
      const batch = await materializeSelections(api, selected, signal);
      if (signal.aborted) return;
      if (batch.failed.length > 0) {
        setMaterializeFailures(batch.failed);
        setMaterializedRows(batch.succeeded);
        return;
      }
      setMaterializeFailures([]);
      setMaterializedRows(batch.succeeded);
      setBusy('发送提题任务…');
      await dispatchExtraction(batch.succeeded, nextBenchId);
    }, 'extract');
  }

  function continueWithSucceededMaterialize() {
    if (!materializedRows.length) return;
    const benchId = extractBenchId || presetBenchmarkId(draft.target?.target_id);
    setExtractBenchId(benchId);
    setMaterializeFailures([]);
    void request('发送提题任务…', 'confirm', async () => {
      await dispatchExtraction(materializedRows, benchId);
    }, 'extract');
  }

  async function handleManualCheck(benchId: string) {
    if (!benchId || localCheckBusy) return;
    setLocalCheckBusy(true);
    try {
      if (localPollRef.current && localPollBenchId === benchId) {
        await localPollRef.current.checkNow();
        return;
      }
      const res = await pollBenchmarkOnce(api, benchId);
      if (res.state === 'waiting') {
        setLocalPollMessage(`题库 ${benchId} 尚未导入完成（404），请稍后再检查。`);
      } else if (res.state === 'auth_error' || res.state === 'error') {
        setLocalPollMessage(res.error);
      } else if (res.state === 'ready') {
        refresh();
        setDraft({
          ...draftRef.current,
          benchmark: res.summary,
          pendingBenchmarkId: undefined,
          pendingNoticeBenchmark: undefined,
        });
        setLocalPollMessage(`已发现并选中题库 ${res.composition.displayTitle}。`);
      }
    } finally {
      setLocalCheckBusy(false);
    }
  }

  const activePollBenchId = pollingBenchmarkId || localPollBenchId || extractBenchId;
  const activePollText = pollingStatus || localPollMessage;
  const activeBriefSessions = materializedRows.length > 0 ? materializedRows : selected;
  const extractionBrief = activeBriefSessions.length
    ? buildExtractionBrief({
        targetLabel: draft.target ? targetLabel(draft.target.target_id) : '目标 Skill',
        improvementGoal: draft.improvementGoal,
        benchmarkId: activePollBenchId || presetBenchmarkId(draft.target?.target_id),
        sessions: activeBriefSessions,
      })
    : '';
  const extractionCli = activeBriefSessions.length
    ? buildExtractionCliExamples(
        activePollBenchId || presetBenchmarkId(draft.target?.target_id),
        activeBriefSessions,
      )
    : '';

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
    select(imported);
    choose(true);
    expand(undefined);
    fail('');
    filter('');
    restrict(false);
    if (!draft.sessionIndex) scanSessions?.();
  };
  const message = staleRead ? undefined : error || scanError;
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
                    <small>已成功准备 {materializedRows.length} 条会话，请确认是否仅用成功项继续。</small>
                    <button
                      type="button"
                      className="primary"
                      disabled={!materializedRows.length || !!busy}
                      onClick={continueWithSucceededMaterialize}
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
                    {dispatchOutcome.sessionId && effectiveHost === 'penguin' && !targetResolution.crossOrigin && (
                      <button
                        type="button"
                        className="quiet-link"
                        onClick={() => navigateHostToSession(dispatchOutcome.sessionId!, win)}
                      >
                        打开该会话
                      </button>
                    )}
                  </div>
                </div>
              )}

              {dispatchOutcome && !dispatchOutcome.ok && (
                <div className="rsi-extract-failures" role="alert">
                  <strong>{dispatchOutcome.error}</strong>
                  <div className="tool-line">
                    {dispatchOutcome.reason === 'busy' && targetResolution.sessionId && (
                      <button
                        type="button"
                        className="primary"
                        disabled={!!busy}
                        onClick={() =>
                          void request('排队发送…', 'confirm', () =>
                            dispatchExtraction(activeBriefSessions, activePollBenchId, { queueIfBusy: true }),
                          'extract')
                        }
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
                          onClick={() =>
                            void request('新建会话发送…', 'confirm', () =>
                              dispatchExtraction(activeBriefSessions, activePollBenchId, { forceNew: true }),
                            'extract')
                          }
                        >
                          新建会话
                        </button>
                      )}
                    <button type="button" onClick={() => setShowCliFallback(true)}>
                      复制任务单 / CLI
                    </button>
                  </div>
                </div>
              )}

              {(activePollText || showCliFallback) && (
                <div className="rsi-extract-poll" role="status">
                  {activePollText && <p>{activePollText}</p>}
                  {activePollBenchId && (
                    <div className="tool-line">
                      <button
                        type="button"
                        disabled={localCheckBusy}
                        onClick={() => void handleManualCheck(activePollBenchId)}
                      >
                        {localCheckBusy ? '检查中…' : '立即检查'}
                      </button>
                      {(localPollBenchId || pollingBenchmarkId) && (
                        <button
                          type="button"
                          className="quiet-link"
                          onClick={() => {
                            localPollRef.current?.stop();
                            setLocalPollBenchId('');
                            setLocalPollMessage('已停止等待题库轮询（不会取消 Penguin 已在执行的任务）。');
                            onStopPolling?.();
                          }}
                        >
                          停止等待
                        </button>
                      )}
                    </div>
                  )}

                  {showCliFallback && extractionBrief && (
                    <div className="rsi-extract-fallback">
                      <div className="tool-line">
                        <button
                          type="button"
                          onClick={() =>
                            void copyText(extractionBrief).then(ok => setCopiedBrief(ok))
                          }
                        >
                          {copiedBrief ? '已复制任务单' : '复制任务单'}
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void copyText(extractionCli).then(ok => setCopiedCli(ok))
                          }
                        >
                          {copiedCli ? '已复制 CLI 示例' : '复制本机 CLI 示例'}
                        </button>
                      </div>
                      <pre className="rsi-help-box__pre">{extractionBrief}</pre>
                      <details>
                        <summary>本机 CLI 示例</summary>
                        <pre className="rsi-help-box__pre">{extractionCli}</pre>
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
                      if (effectiveErrorKind !== 'readonly') return;
                      if (!error) scanSessions?.();
                      else failedRead?.retry();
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
                  onChange={e => setDraft({ ...draftRef.current, improvementGoal: e.target.value })}
                />
              </label>

              {effectiveHost === 'penguin' && (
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
                      onClick={() => setUseNewSession(v => !v)}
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
                    <button type="button" className="quiet-link" onClick={() => setUseNewSession(true)}>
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
                        : effectiveHost === 'penguin' && targetResolution.parentSessionId && !useNewSession
                          ? '将发送至当前会话 · 选 1–32 条可让 Penguin 提题'
                          : '选 1–32 条可让 Penguin 提题，或手动导入'}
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
                {busyAction === 'extract' && busy ? busy : '让 Penguin 提题'}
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
