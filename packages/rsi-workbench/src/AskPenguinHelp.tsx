import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Overview } from './contract';
import {
  buildTroubleshootingBrief,
  navigateHostToSession,
  sanitizeDiagnosticError,
  unconfirmedTask,
  type DispatchOutcome,
  type HostFetch,
  type WindowLike,
} from './penguinDispatch';
import { sendPenguinTask, usePenguinTarget } from './usePenguinTarget';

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
    }
  }, [error, sourceId, targetId, overview?.namespace, snapshot.error, snapshot.sourceId, snapshot.targetId]);

  const namespaceChanged =
    Boolean(snapshot.namespace && overview?.namespace && snapshot.namespace !== overview.namespace);

  const brief = useMemo(
    () => buildTroubleshootingBrief({ operation, driver, sourceId, status, overview }),
    [operation, driver, sourceId, status, overview],
  );

  const target = usePenguinTarget({ host, overview, boundSessionId, win });
  const { resolution: targetResolution, canCreate: canCreateNew } = target;
  const receiptMissing = outcome?.reason === 'delivery_unknown';
  const sessionId = outcome?.sessionId;
  const openSession = sessionId && host === 'penguin' && !targetResolution.crossOrigin && (
    <button type="button" className="rsi-help-box__link" onClick={() => target.isCurrent() && navigateHostToSession(sessionId, win)}>
      打开该会话
    </button>
  );
  const canUseHostDispatch = target.available && (Boolean(targetResolution.sessionId && !useNewSession) || canCreateNew);
  const request = useRef<AbortController | null>(null);
  const copyRequest = useRef(0);
  const missingReceipts = useRef(new Map<string, string>());

  // Two different errors can now have the same external brief. Keep reminders
  // only for this error, and restore one only in the dock that initiated it.
  useLayoutEffect(() => {
    missingReceipts.current.clear();
  }, [brief, error, sourceId, targetId]);

  useLayoutEffect(() => {
    const postedId = missingReceipts.current.get(target.key);
    setDispatching(false);
    setOutcome(postedId ? unconfirmedTask(postedId) : null);
    setUseNewSession(Boolean(postedId && postedId !== targetResolution.sessionId));
    setCopied(false);
    setReviewHint('');
    return () => {
      request.current?.abort();
      request.current = null;
      copyRequest.current++;
    };
  }, [target.key, targetResolution.sessionId, brief, error, sourceId, targetId]);

  async function sendToPenguin(opts: { forceNew?: boolean; queueSessionId?: string } = {}) {
    if (request.current || namespaceChanged || !target.isCurrent()) return;
    const active = new AbortController();
    request.current = active;
    missingReceipts.current.delete(target.key);
    setDispatching(true);
    setOutcome(null);
    try {
      const result = await sendPenguinTask(target, {
        title: `排查：${operation}`,
        prompt: brief,
        signal: active.signal,
        useNewSession: Boolean(opts.forceNew || useNewSession),
        queueSessionId: opts.queueSessionId,
        onInterruptedPost: id => missingReceipts.current.set(target.key, id),
        onBoundSessionChange,
        hostFetch,
      });
      if (result && !active.signal.aborted && target.isCurrent()) {
        if (result.reason === 'delivery_unknown' && result.sessionId) {
          missingReceipts.current.set(target.key, result.sessionId);
        }
        setOutcome(result);
      }
    } finally {
      if (request.current === active) {
        request.current = null;
        setDispatching(false);
      }
    }
  }

  async function handleCopy() {
    const seq = ++copyRequest.current;
    const ok = await copyText(brief);
    if (seq !== copyRequest.current || !target.isCurrent()) return;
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
            disabled={dispatching || namespaceChanged}
            onClick={() => {
              if (!targetResolution.sessionId && !useNewSession) setExpanded(true);
              else void sendToPenguin();
            }}
          >
            {dispatching ? '发送中…' : receiptMissing ? '核对后重发' : '发给Penguin帮忙'}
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
            <button type="button" className="rsi-help-box__link" disabled={dispatching} onClick={() => {
              setOutcome(null);
              setUseNewSession(true);
            }}>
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
          {openSession}
        </div>
      )}

      {outcome && !outcome.ok && (
        <div className="rsi-help-box__notice rsi-help-box__notice--warn" role="alert">
          <span>{sanitizeDiagnosticError(outcome.error)}</span>
          <div className="rsi-help-box__subactions">
            {receiptMissing && openSession}
            {outcome.reason === 'busy' && outcome.sessionId && (
              <button
                type="button"
                className="rsi-help-box__btn"
                disabled={dispatching}
                onClick={() => void sendToPenguin({ queueSessionId: outcome.sessionId })}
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
                ? `目标会话：${targetResolution.sessionId}（${targetResolution.parentSessionId ? '当前停靠' : '已绑定'}）`
                : '确认新建诊断会话后发送脱敏摘要'
              : '未连接同源宿主会话，请复制下方排查单给 Penguin，或在本机运行只读诊断：penguin rsi status --json'}
          </small>
          <pre className="rsi-help-box__pre">{brief}</pre>
          {canUseHostDispatch && (
            <div className="rsi-help-box__subactions">
              {!targetResolution.sessionId && canCreateNew && (
                <button type="button" className="rsi-help-box__btn" disabled={dispatching || namespaceChanged}
                  onClick={() => void sendToPenguin({ forceNew: true })}>新建会话并发送</button>
              )}
              <button type="button" className="rsi-help-box__btn" onClick={() => void handleCopy()}>
                {copied ? '已复制排查信息' : '复制排查信息'}
              </button>
              {targetResolution.sessionId && canCreateNew && (
                <button
                  type="button"
                  className="rsi-help-box__link"
                  disabled={dispatching}
                  onClick={() => {
                    setOutcome(null);
                    setUseNewSession(v => !v);
                  }}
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
