import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { host as defaultHost } from './client';
import type { Draft, ImportedSession, PanelProps, SessionItem } from './contract';
import { SvgIcon } from './boardIcons';
import { sameSessionRead, type SessionReadScope } from './sourceRetry';
import { driverName, mapLimited, sourceLabel, targetLabel } from './skillCatalog';
import {
  MAX_SELECTED_SESSIONS,
  extractErrorDetails,
  formatSessionDate,
  generationIssue,
  importSessions,
  isStored,
  reviewEvidence,
  readTask,
  materializeSelections,
  sessionDisplayTitle,
  sessionKey,
  sessionVersionKey,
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
  snapshots: SessionItem[];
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
  reviewOnly?: boolean;
  onChangeOrigin?: () => void;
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
  const refs = props.draft.restoreSessions;
  const [available, setAvailable] = useState<ImportedSession[]>();
  const [retry, setRetry] = useState(0);
  const change = useRef(props.setDraft);
  change.current = props.setDraft;

  // Resolve only the opened canvas. A refresh must never scan the live source or repeat an import.
  useEffect(() => {
    if (!refs?.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    setAvailable(undefined);
    void mapLimited(refs, signal, async row => {
      try { return await readTask(props.api, row, signal); }
      catch { return null; }
    }).then(results => {
      if (signal.aborted) return;
      const imported = results.filter((item): item is NonNullable<typeof item> => item !== null);
      if (imported.length !== refs.length) return setAvailable(imported);
      change.current(current => current.restoreSessions !== refs ? current :
        { ...current, imported, restoreSessions: undefined });
    }).catch(() => {
      if (!signal.aborted) setAvailable([]);
    });
    return () => controller.abort();
  }, [refs, props.api, retry]);

  if (!refs?.length) return <SessionPicker {...props}/>;
  if (!available) return <p role="status">正在读取已保存的 {refs.length} 条会话快照…</p>;
  return <section className="desktop-tools">
    <p role="alert">有 {refs.length - available.length} 条快照暂时无法读取，可能已过期或缺少权限。当前实验的引用仍保留。</p>
    <div className="tool-line">
      <button onClick={() => setRetry(n => n + 1)}>重试</button>
      {!props.experiment && <button onClick={() => {
        props.setDraft(current => ({ ...current, restoreSessions: undefined, selectedSessions: undefined,
          imported: available, selectedTurns: undefined, evidence: undefined, useExistingBank: !!current.benchmark }));
        if (!available.length) props.scanSessions?.();
      }}>{available.length ? `仅保留可读取的 ${available.length} 条` : '清除本实验的会话引用并重新选择'}</button>}
    </div>
  </section>;
}

function SessionPicker(props: SessionExtractProps) {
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
  const selected = draft.selectedSessions ?? imported;
  const [choosing, choose] = useState(() => !!(draft.connector && draft.sessionIndex) || !imported.length || selected.length !== imported.length ||
    !!Object.keys(draft.selectedTurns ?? {}).length ||
    selected.some((row, i) => sessionVersionKey(row) !== sessionVersionKey(imported[i]!)));
  const [onlySelected, restrict] = useState(() => !draft.sessionIndex && selected.length > 0);
  const [search, filter] = useState('');
  const [preview, expand] = useState<string>();
  const [questions, cache] = useState(new Map<string, string[]>());
  const [turns, pick] = useState(() => new Map(Object.entries(draft.selectedTurns ?? {})));
  const [failedRead, setFailedRead] = useState<{scope: SessionReadScope; retry: () => void}>();
  const [error, fail] = useState('');
  const [errorStatus, setErrorStatus] = useState<number | undefined>(undefined);
  const [errorKind, setErrorKind] = useState<'readonly' | 'confirm'>('readonly');
  const [busy, setBusy] = useState('');
  const [busyAction, setBusyAction] = useState<'extract' | 'import' | 'other' | ''>('');
  const [attempt, setAttempt] = useState<ExtractionAttempt>();
  const [snapshot, allowSnapshot] = useState(false);
  const [material, allowMaterial] = useState(false);
  const [evidenceAllowed, allowTraining] = useState(false);
  const explicit = !!draft.connector;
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
  const extractLabel = blocked ? '准备任务单' : receiptMissing ? '核对后重发' : '让Penguin提取题目';
  const allStored = selected.length > 0 && selected.every(isStored);
  const showExtraction = !explicit && (effectiveHost === 'penguin' || source?.driver === 'penguin');
  const extractHint = !showExtraction
    ? `选 1–${MAX_SELECTED_SESSIONS} 条会话，${explicit ? '预览后确认快照和用途' : '手动导入'}`
    : receiptMissing
    ? '可打开会话或检查题库'
    : target.available && targetResolution.parentSessionId && !useNewSession
      ? '将发送至当前会话 · 选 1–32 条可让Penguin提取题目'
      : blocked ? '选 1–32 条可生成任务单，或手动导入' : '选 1–32 条可让Penguin提取题目，或手动导入';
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

  const editExtraction = (patch: Pick<Draft, 'selectedSessions' | 'selectedTurns' | 'improvementGoal'>) => {
    if (poll?.ready) polls.discard(canvasId);
    setAttempt(undefined);
    setDraft({ ...draftRef.current, ...patch, pendingBenchmarkId: undefined });
  };

  const updateSelected = (next: SessionItem[], choices = turns) => {
    const selectedSessions = next.slice(0, MAX_SELECTED_SESSIONS);
    const keys = new Set(selectedSessions.map(sessionKey));
    const active = new Map([...choices].filter(([key]) => keys.has(key)));
    pick(active);
    editExtraction({ selectedSessions, selectedTurns: Object.fromEntries(active) });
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
    controller.current = { active, action };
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

  if (!source) return <p>尚未连接会话来源。</p>;
  const sourceId = source.source_id;
  const { items = [], next } = draft.sessionIndex ?? {};
  const files = !!draft.sessionIndex?.files;
  const stored = draft.sessionIndex ? !!draft.sessionIndex.stored : selected.length > 0 && selected.every(isStored);
  const selectedById = new Map(selected.map(row => [sessionKey(row), row]));
  const selectedVersions = new Set(selected.map(sessionVersionKey));
  const checkedVersion = (row: SessionItem) => selectedVersions.has(sessionVersionKey(row));
  const locked = !!experiment;
  const atSelectionLimit = selected.length >= MAX_SELECTED_SESSIONS;

  const order = new Map(items.map((row, i) => [sessionKey(row), i + 1]));
  const importedByVersion = new Map(imported.map(row => [sessionVersionKey(row), row]));

  const titleOf = (row: SessionItem) => {
    const key = sessionKey(row);
    const version = sessionVersionKey(row);
    const previewQ = questions.get(version)?.[checkedVersion(row) ? turns.get(key) ?? 0 : 0];
    const importedStmt = importedByVersion.get(version)?.statement;
    return sessionDisplayTitle(row, previewQ, importedStmt, order.get(key));
  };

  const query = search.trim().toLowerCase();
  const visible = onlySelected
    ? selected
    : items.filter(row => {
        const key = sessionVersionKey(row);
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

  const additions = visible.filter(row => !checkedVersion(row));
  const visibleSelected = visible.length - additions.length;
  const hidden = selected.length - visibleSelected;
  const replacements = additions.filter(row => selectedById.has(sessionKey(row))).length;
  const remaining = MAX_SELECTED_SESSIONS - selected.length + replacements;
  const clearVisible = visibleSelected > 0 && (!additions.length || !remaining);
  function selectionAction() {
    if (clearVisible) return additions.length ? '取消当前结果的勾选' : '取消全选';
    if (!remaining) return '已达选择上限';
    if (replacements) return '选用当前版本';
    if (additions.length > remaining) return selected.length ? `再选 ${remaining} 条` : `选择前 ${remaining} 条`;
    return '全选当前结果';
  }

  function switchList(saved: boolean) {
    void request('读取中…', { retry: () => switchList(saved) }, async signal => {
      const page = await sessionPage(api, sourceId, 0, signal, saved);
      setDraft({ ...draftRef.current, sessionIndex: page, ...(explicit ? {selectedSessions:[], selectedTurns:undefined} : {}) });
      if (explicit) {
        pick(new Map()); allowSnapshot(false); allowMaterial(false); allowTraining(false);
      }
      cache(new Map());
      expand(undefined);
      restrict(false);
      filter('');
    });
  }

  function more() {
    if (next == null) return;
    void request('加载中…', {retry: more}, async signal => {
      const page = await sessionPage(api, sourceId, next, signal, stored);
      const unique = new Map([...items, ...page.items].map(row => [sessionKey(row), row]));
      setDraft({ ...draftRef.current, sessionIndex: { ...page, items: [...unique.values()] } });
    });
  }

  // Replacing a version keeps this session's place in the training/test split.
  function selectVersions(rows: SessionItem[], turn?: number) {
    const next = new Map(selectedById);
    const choices = new Map(turns);
    for (const row of rows) {
      const key = sessionKey(row);
      if (!next.has(key) && next.size >= MAX_SELECTED_SESSIONS) continue;
      if (!checkedVersion(row)) choices.delete(key);
      if (turn !== undefined) choices.set(key, turn);
      next.set(key, row);
    }
    updateSelected([...next.values()], choices);
  }

  function toggle(row: SessionItem) {
    const key = sessionKey(row);
    if (checkedVersion(row)) {
      if (onlySelected && selected.length === 1) restrict(false);
      updateSelected(selected.filter(s => sessionKey(s) !== key));
      return;
    }
    if (atSelectionLimit && !selectedById.has(key)) {
      fail(`每次最多选择 ${MAX_SELECTED_SESSIONS} 条会话。`);
      setErrorKind('readonly');
      return;
    }
    selectVersions([row]);
  }

  function selectAllVisible() {
    if (clearVisible) {
      const visibleKeys = new Set(visible.map(sessionVersionKey));
      updateSelected(selected.filter(s => !visibleKeys.has(sessionVersionKey(s))));
      return;
    }
    selectVersions(additions);
  }

  function peek(row: SessionItem) {
    const key = sessionVersionKey(row);
    expand(preview === key ? undefined : key);
    if (preview === key || questions.has(key)) return;
    readPreview(row);
  }

  function readPreview(row: SessionItem) {
    const key = sessionVersionKey(row);
    void request('读取中…', {retry: () => readPreview(row), previewKey: key}, async signal => {
      const tasks = await sessionTasks(api, row, signal);
      cache(prev => new Map(prev).set(key, tasks));
    });
  }

  function importSelected() {
    void request('导入中…', 'confirm', async signal => {
      const tasks = await importSessions(api, selected, imported, turns, questions, signal).catch(error => {
        if (!files || selected.length < 2 || signal.aborted) throw error;
        const detail = error instanceof Error ? error.message : '文件导入未完成。';
        throw new Error(detail + ' 部分文件可能已保存，保留当前选择重试可避免重复导入。');
      });
      const changed = tasks.length !== imported.length || tasks.some((row, i) => row !== imported[i]);
      signal.throwIfAborted();
      const current = draftRef.current;
      setDraft({
        ...current, imported: tasks, selectedSessions: undefined, selectedTurns: undefined,
        ...(changed ? { benchmark: current.useExistingBank ? current.benchmark : undefined,
          evidence: undefined, pendingBenchmarkId: undefined } : {}),
        ...(explicit ? { materialAllowed: material, evidence: evidenceAllowed ? tasks.map(t => t.session_id) : undefined } : {}),
      });
      choose(false);
      expand(undefined);
      pick(new Map());
    }, 'import');
  }

  function track({ task, snapshots }: ExtractionAttempt, automatic: boolean) {
    // Keep the exact successful subset, including its revisions, through reloads and retries.
    const next = { ...draftRef.current, selectedSessions: snapshots, pendingBenchmarkId: task.benchmarkId };
    const current = { ...task, contextSignature: buildExtractContextSignature(next, task.namespace) };
    setDraft(next);
    polls.start(current, automatic);
    return current;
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
    const { task, brief } = prepared;
    if (!isCurrent(task, signal)) return;
    setAttempt(undefined);
    const create = !opts.queueSessionId && Boolean(opts.forceNew || useNewSession);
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
    const tracked = outcome.ok || showFallback || outcome.reason === 'delivery_unknown'
      ? track(prepared, outcome.ok) : task;
    setAttempt({ ...prepared, task: tracked, failures: [], outcome, showFallback });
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
        snapshots: batch.succeeded,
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
    if (!attempt?.snapshots.length) return;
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
  const update = (row: ImportedSession, patch: NonNullable<ImportedSession['edits']>) => {
    const key = sessionKey(row);
    setDraft({
      ...draft,
      imported: imported.map(s => (sessionKey(s) === key ? { ...s, ...patch, edits: { ...s.edits, ...patch } } : s)),
      benchmark: draft.useExistingBank ? draft.benchmark : undefined,
      evidence: undefined,
    });
  };
  const showList = () => {
    updateSelected(imported, new Map());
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
            {!explicit && <div className="seg-group" aria-label="会话来源">
              <button type="button" className={`seg-btn${stored ? ' active' : ''}`} disabled={!!busy} aria-pressed={stored} onClick={() => switchList(true)}>已导入</button>
              <button type="button" className={`seg-btn${!stored ? ' active' : ''}`} disabled={!!busy} aria-pressed={!stored} onClick={() => switchList(false)}>来源会话</button>
            </div>}
            {props.onChangeOrigin && <button disabled={!!busy} onClick={props.onChangeOrigin}>改用其他方式</button>}
            <strong>
              {explicit ? sourceLabel(source) : driverName(source)} · {next != null ? '已加载 ' : ''}
              {items.length} 条会话
            </strong>
            {!files && <button
              className="quiet-link"
              disabled={!!busy}
              onClick={() => switchList(stored)}
            >
              <SvgIcon id="refresh" size={14} /> {stored ? '刷新列表' : '重新扫描'}
            </button>}
          </div>

          {locked ? <small>仅供查看。本轮题目请在测试题库中查看。</small> : (
            <small>{files ? '请检查每条对话。确认后仅上传所选文件中的全部用户请求，请勿包含敏感内容。' : stored
              ? '可复用此来源已保存的快照。选题和编辑只影响当前实验。'
              : !showExtraction ? '预览不会保存会话。确认导入后，所选快照才会保存到当前服务。'
              : '预览不会保存会话。导入或提题时，所选会话的快照将保存到当前服务，供其他实验复用。'}</small>
          )}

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
                    <small>已成功准备 {attempt?.snapshots.length} 条会话，请确认是否仅用成功项继续。</small>
                    <button
                      type="button"
                      className="primary"
                      disabled={!attempt?.snapshots.length || !!busy}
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
                      {dispatchOutcome.queued ? '。提交时已入队，当前状态以会话为准。如已撤回，可停止等待。' : ''}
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
                      const task = poll?.task === attempt.task ? attempt.task : track(attempt, false);
                      setAttempt({ ...attempt, task, showFallback: true });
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
                      disabled={!!busy || !visible.length || (!remaining && !clearVisible)}
                      onClick={selectAllVisible}
                    >
                      {selectionAction()}
                    </button>
                  )}
                </div>
              )}

              <div className="picker-group">
                {visible.map(row => {
                  const key = sessionVersionKey(row);
                  const id = row.session_id;
                  const choice = selectedById.get(sessionKey(row));
                  const checked = checkedVersion(row);
                  const expanded = preview === key;
                  const list = questions.get(key);
                  const prior = importedByVersion.get(key);
                  const turn = turns.get(sessionKey(row)) ?? prior?.turn ?? (prior && list ? list.indexOf(prior.statement) : 0);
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
                              disabled={!!busy || (!choice && atSelectionLimit)}
                              onChange={() => toggle(row)}
                              aria-label={`选择 ${label}`}
                            />
                          )}
                          <span>
                            <strong title={name}>{name}</strong>
                            <small title={id}>{context === name ? shortId : context}{isStored(row) && ` · 快照 v${row.stored_revision}`}
                              {choice && !checked && ' · 勾选可替换已选版本'}</small>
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
                          {showExtraction && !locked && !!list?.length && <small>选题仅影响手动导入，Penguin 按会话提题。</small>}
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
                                    disabled={!!busy || (!choice && atSelectionLimit)}
                                    onChange={() => selectVersions([row], i)}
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
          {!onlySelected && !draft.sessionIndex && !message && !busy && (
            <p className="picker-empty">请扫描历史会话或导入对话文件。</p>
          )}
          {!onlySelected && draft.sessionIndex && !items.length && !message && !busy && (
            <p className="picker-empty">{stored ? '此来源暂无已导入的会话，请切换到「来源会话」。' : source.driver === 'codex' ? '当前 Codex 目录没有对话。请核对目录，或在此来源完成普通对话后重扫。隔离评测记录不会自动列入。' : '当前项目没有可用的历史会话。可重新扫描，或改用其他方式。'}
              {!stored && source.driver === 'codex' && source.codex_home && <><br/><code>{source.codex_home}</code></>}
            </p>
          )}

          {!locked && showExtraction && (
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
                          ? useNewSession ? '将新建会话发送提题任务' : '未绑定当前会话，可复制任务单或选择新建会话'
                          : '未检测到同源 Penguin 宿主项目/Agent，将提供任务单与 CLI 示例'}
                  </small>
                  {canCreateNewSession && (
                    <button
                      type="button"
                      className="quiet-link"
                      disabled={!!busy}
                      onClick={() => {
                        setAttempt(undefined);
                        setUseNewSession(v => !v);
                      }}
                    >
                      {useNewSession ? targetResolution.sessionId ? '改回当前会话' : '取消新建' : '改用新建会话'}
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

          {explicit && !locked && !items.length && !selected.length && !imported.length &&
            <footer className="picker-footer trace-footer"><button type="button" onClick={()=>open(null)}>取消</button></footer>}
          {!locked && (items.length > 0 || selected.length > 0 || imported.length > 0) && (
            <footer className={explicit ? 'picker-footer trace-footer' : 'picker-footer'}>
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
                    ? `已达上限 ${MAX_SELECTED_SESSIONS} 条${hidden ? ` · ${hidden} 条不在当前结果中` : ''}`
                    : hidden
                      ? `有 ${hidden} 条不在当前结果中`
                      : draft.benchmark && !draft.useExistingBank
                        ? '更换会话后需重新生成题库'
                        : !explicit && allStored && !receiptMissing ? '复用已保存的快照' : extractHint}
                </small>
              </div>
              {!explicit && !!imported.length && (
                <button
                  disabled={!!busy}
                  className="quiet-link"
                  onClick={() => {
                    updateSelected(imported, new Map());
                    expand(undefined);
                    choose(false);
                    fail('');
                  }}
                >
                  返回
                </button>
              )}
              {explicit ? <div className="trace-consent">
                <label><input type="checkbox" checked={snapshot} disabled={!!busy} onChange={e => allowSnapshot(e.target.checked)}/>同意保存所选对话</label>
                <label><input type="checkbox" checked={material} disabled={!!busy} onChange={e => allowMaterial(e.target.checked)}/>允许从对话中提取题目</label>
                {!files && <label><input type="checkbox" checked={evidenceAllowed} disabled={!!busy} onChange={e => allowTraining(e.target.checked)}/>整条会话用作训练证据</label>}
                <small>每条对话选一个用户请求，逐条预览后确认。</small>
              </div> : showExtraction && <button
                type="button"
                disabled={!!busy || !selected.length || selected.length > MAX_SELECTED_SESSIONS}
                onClick={startPenguinExtraction}
              >
                {busyAction === 'extract' && busy ? busy : extractLabel}
              </button>}
              {explicit && <button type="button" disabled={!!busy} onClick={() => open(null)}>取消</button>}
              <button
                className="primary"
                disabled={!!busy || !selected.length || (explicit && (!snapshot || selected.some(row => !questions.get(sessionVersionKey(row))?.length)))}
                onClick={importSelected}
              >
                {busyAction === 'import' && busy ? busy : explicit ? '确认使用所选记录' : allStored ? '使用所选会话' : '导入所选会话'}
              </button>
            </footer>
          )}
        </>
      ) : (
        <>
          <div className="tool-line">
            <strong>已导入 {imported.length} 条会话</strong>
            {!locked && !props.reviewOnly && (
              <button className="quiet-link" onClick={showList}>
                <SvgIcon id="plus" size={14} /> 调整会话
              </button>
            )}
          </div>
          <small>{locked ? '展开查看已导入的题目和评分规则。' : '展开可编辑题目和评分规则。编辑内容在本标签页刷新后保留。'}题库不包含完整会话。</small>
          {draft.useExistingBank && !locked && <small>当前实验使用独立题库。重新生成才会替换本实验的题库引用。</small>}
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
                  <fieldset disabled={locked || !!busy}>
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
                    {group === '训练' && !locked && !props.reviewOnly && !draft.useExistingBank && (
                      <label className="evidence-option">
                        <input
                          type="checkbox"
                          checked={!!attached}
                          disabled={!attached && (draft.evidence?.length ?? 0) >= 32}
                          onChange={() => {
                            if (attached) {
                              setDraft({ ...draft, evidence: draft.evidence?.filter(id => id !== row.session_id) });
                            } else {
                              void request('核对会话…', 'confirm', async signal => {
                                await reviewEvidence(api, row, signal);
                                const current = draftRef.current;
                                if (!current.useExistingBank) {
                                  setDraft({ ...current, evidence: [...(current.evidence ?? []), row.session_id] });
                                }
                              });
                            }
                          }}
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
          {!locked && !props.reviewOnly && (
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
