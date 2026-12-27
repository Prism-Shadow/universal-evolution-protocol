import { useEffect, useMemo, useState } from 'react';
import type { Overview } from './contract';
import {
  buildTroubleshootingBrief,
  createAndDispatchSession,
  describeStackStatus,
  dispatchToExistingSession,
  extractHostContext,
  navigateHostToSession,
  resolveTargetSession,
  sanitizeDiagnosticError,
  shouldUpdateBoundSession,
  type DispatchOutcome,
  type HostFetch,
  type WindowLike,
} from './penguinDispatch';

export type TroubleshootingRetryKind = 'readonly' | 'confirm';

export interface AskPenguinHelpProps {
  host?: 'penguin' | 'browser';
  overview?: Pick<Overview, 'namespace' | 'session'> | null;
  operation: string;
  driver?: string;
  sourceId?: string;
  targetId?: string;
  status?: number;
  error: string;
  retryKind: TroubleshootingRetryKind;
  onRetry?: () => void;
  boundSessionId?: string;
  onBoundSessionChange?: (sessionId: string) => void;
  hostFetch?: HostFetch;
  win?: WindowLike | null;
  compact?: boolean;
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

export default function AskPenguinHelp(props: AskPenguinHelpProps) {
  const {
    host = 'browser',
    overview,
    operation,
    driver,
    sourceId,
    targetId,
    status,
    error,
    retryKind,
    onRetry,
    boundSessionId,
    onBoundSessionChange,
    hostFetch,
    win,
    compact = false,
  } = props;

  const [expanded, setExpanded] = useState(false);
  const [dispatching, setDispatching] = useState(false);
  const [outcome, setOutcome] = useState<DispatchOutcome | null>(null);
  const [copied, setCopied] = useState(false);
  const [useNewSession, setUseNewSession] = useState(false);
  const [reviewHint, setReviewHint] = useState('');

  const [snapshot, setSnapshot] = useState(() => ({
    namespace: overview?.namespace ?? '',
    sourceId: sourceId ?? '',
    targetId: targetId ?? '',
    error,
  }));

  useEffect(() => {
    if (error !== snapshot.error || (sourceId ?? '') !== snapshot.sourceId || (targetId ?? '') !== snapshot.targetId) {
      setSnapshot({
        namespace: overview?.namespace ?? '',
        sourceId: sourceId ?? '',
        targetId: targetId ?? '',
        error,
      });
      setOutcome(null);
      setReviewHint('');
    }
  }, [error, sourceId, targetId, overview?.namespace, snapshot.error, snapshot.sourceId, snapshot.targetId]);

  const namespaceChanged =
    Boolean(snapshot.namespace && overview?.namespace && snapshot.namespace !== overview.namespace);

  const brief = useMemo(
    () =>
      buildTroubleshootingBrief({
        operation,
        driver,
        sourceId,
        status,
        error,
        stackStatus: describeStackStatus(overview),
      }),
    [operation, driver, sourceId, status, error, overview],
  );

  const [targetTick, setTargetTick] = useState(0);
  const targetResolution = useMemo(() => {
    void targetTick;
    return resolveTargetSession({ host, boundSessionId, win });
  }, [host, boundSessionId, win, targetTick]);

  useEffect(() => {
    if (host !== 'penguin' || win !== undefined || typeof window === 'undefined') return;
    let lastKey = JSON.stringify(resolveTargetSession({ host, boundSessionId }));
    const sync = () => {
      const nextKey = JSON.stringify(resolveTargetSession({ host, boundSessionId }));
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
  }, [host, boundSessionId, win]);

  const hostContext = useMemo(() => extractHostContext(overview, null, win), [overview, win]);
  const canCreateNew = Boolean(host === 'penguin' && !targetResolution.crossOrigin && hostContext.projectId && hostContext.agentId);
  const canUseHostDispatch =
    host === 'penguin' &&
    !targetResolution.crossOrigin &&
    targetResolution.mode !== 'unavailable' &&
    (Boolean(targetResolution.sessionId && !useNewSession) || canCreateNew);

  async function sendToPenguin(opts: { forceNew?: boolean; queueIfBusy?: boolean } = {}) {
    if (dispatching) return;
    setDispatching(true);
    setOutcome(null);
    try {
      const liveTarget = resolveTargetSession({ host, boundSessionId, win });
      const liveHostContext = extractHostContext(overview, null, win);
      const shouldNew = opts.forceNew || useNewSession || !liveTarget.sessionId;
      const result = shouldNew
        ? await createAndDispatchSession({
            projectId: liveHostContext.projectId,
            agentId: liveHostContext.agentId,
            title: `排查：${operation}`,
            prompt: brief,
            hostFetch,
            apiBase: liveHostContext.apiBase,
          })
        : await dispatchToExistingSession({
            sessionId: liveTarget.sessionId!,
            prompt: brief,
            queueIfBusy: opts.queueIfBusy,
            overviewProjectId: liveHostContext.projectId,
            hostFetch,
            apiBase: liveHostContext.apiBase,
          });
      setOutcome(result);
      if (result.ok && shouldUpdateBoundSession(liveTarget, shouldNew, result.sessionId)) {
        onBoundSessionChange?.(result.sessionId);
      }
    } finally {
      setDispatching(false);
    }
  }

  async function handleCopy() {
    const ok = await copyText(brief);
    setCopied(ok);
    if (!ok) setExpanded(true);
  }

  function handleRetry() {
    if (namespaceChanged || !onRetry) return;
    if (retryKind === 'confirm') {
      setReviewHint('写入类操作不会自动重放，请复核目标后重新确认。');
      onRetry();
      return;
    }
    onRetry();
  }

  return (
    <div className={`rsi-help-box${compact ? ' rsi-help-box--compact' : ''}`} data-testid="ask-penguin-help">
      <div className="rsi-help-box__actions">
        {canUseHostDispatch ? (
          <button
            type="button"
            className="rsi-help-box__btn rsi-help-box__btn--primary"
            disabled={dispatching}
            onClick={() => void sendToPenguin()}
          >
            {dispatching ? '发送中…' : '让 Penguin 协助排查'}
          </button>
        ) : (
          <button
            type="button"
            className="rsi-help-box__btn"
            onClick={() => void handleCopy()}
          >
            {copied ? '已复制排查信息' : '复制排查信息'}
          </button>
        )}

        {onRetry && (
          <button
            type="button"
            className="rsi-help-box__btn"
            disabled={namespaceChanged}
            onClick={handleRetry}
          >
            {retryKind === 'confirm' ? '已修复，返回复核' : '已修复，重试'}
          </button>
        )}

        <button
          type="button"
          className="rsi-help-box__link"
          aria-expanded={expanded}
          onClick={() => setExpanded(v => !v)}
        >
          {expanded ? '收起排查详情' : '排查详情'}
        </button>
      </div>

      {namespaceChanged && (
        <small className="rsi-help-box__warn" role="status">
          项目已切换，请重新操作
        </small>
      )}

      {reviewHint && (
        <small className="rsi-help-box__hint" role="status">
          {reviewHint}
        </small>
      )}

      {targetResolution.conflict && !useNewSession && (
        <div className="rsi-help-box__notice" role="status">
          <span>{targetResolution.conflict}</span>
          {canCreateNew && (
            <button type="button" className="rsi-help-box__link" onClick={() => setUseNewSession(true)}>
              改为新建会话
            </button>
          )}
        </div>
      )}

      {outcome?.ok && (
        <div className="rsi-help-box__notice rsi-help-box__notice--ok" role="status">
          <span>
            已将排查任务发送至会话 {outcome.sessionId}
            {outcome.queued ? '（提交时已入队，当前状态以会话为准）' : ''}，不会自动修改文件或启动题库轮询。
          </span>
          {outcome.sessionId && host === 'penguin' && !targetResolution.crossOrigin && (
            <button
              type="button"
              className="rsi-help-box__link"
              onClick={() => navigateHostToSession(outcome.sessionId!, win)}
            >
              打开该会话
            </button>
          )}
        </div>
      )}

      {outcome && !outcome.ok && (
        <div className="rsi-help-box__notice rsi-help-box__notice--warn" role="alert">
          <span>{sanitizeDiagnosticError(outcome.error)}</span>
          <div className="rsi-help-box__subactions">
            {outcome.reason === 'busy' && targetResolution.sessionId && (
              <button
                type="button"
                className="rsi-help-box__btn"
                disabled={dispatching}
                onClick={() => void sendToPenguin({ queueIfBusy: true })}
              >
                排队发送
              </button>
            )}
            {(outcome.reason === 'busy' ||
              outcome.reason === 'restricted_approval' ||
              outcome.reason === 'forbidden' ||
              outcome.reason === 'project_conflict') &&
              canCreateNew && (
                <button
                  type="button"
                  className="rsi-help-box__btn"
                  disabled={dispatching}
                  onClick={() => void sendToPenguin({ forceNew: true })}
                >
                  新建会话发送
                </button>
              )}
            <button type="button" className="rsi-help-box__btn" onClick={() => void handleCopy()}>
              {copied ? '已复制排查信息' : '复制排查信息'}
            </button>
          </div>
        </div>
      )}

      {expanded && (
        <div className="rsi-help-box__detail">
          <small>
            {canUseHostDispatch
              ? targetResolution.sessionId && !useNewSession
                ? `目标会话：${targetResolution.sessionId}（${targetResolution.mode === 'bound' ? '已绑定' : '同源推算'}）`
                : '将新建诊断会话并发送脱敏摘要'
              : '未连接同源宿主会话，请复制下方排查单给 Penguin，或在本机运行只读诊断：penguin rsi status --json'}
          </small>
          <pre className="rsi-help-box__pre">{brief}</pre>
          {canUseHostDispatch && (
            <div className="rsi-help-box__subactions">
              <button type="button" className="rsi-help-box__btn" onClick={() => void handleCopy()}>
                {copied ? '已复制排查信息' : '复制排查信息'}
              </button>
              {targetResolution.sessionId && canCreateNew && (
                <button
                  type="button"
                  className="rsi-help-box__link"
                  onClick={() => setUseNewSession(v => !v)}
                >
                  {useNewSession ? '使用当前会话' : '改用新建会话'}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
