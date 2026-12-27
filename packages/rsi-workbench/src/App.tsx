import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactElement,
} from 'react';
import type { Api, Draft, Experiment, NodeId, Overview, PanelProps } from './contract.js';
import { prefersReducedMotion } from './canvasPhysics.js';
import {
  addCanvas,
  archiveCanvas,
  bindCanvasExperiment,
  computeNodeStates,
  createCanvas,
  isRecoverableLocalOffline,
  isRunningStatus,
  loadUiPrefs,
  loadWorkspace,
  openRunRecord,
  reconcileOverview,
  removeLocalCanvas,
  renameCanvas,
  resolveExperiment,
  saveUiPrefs,
  saveWorkspace,
  selectCanvas,
  setCanvasCamera,
  setCanvasDraft,
  setCanvasOpenNode,
  setCanvasRound,
  togglePinCanvas,
  unarchiveCanvas,
  type CameraState,
  type ThemeMode,
  type UiPrefs,
  type WorkspaceState,
} from './canvasState.js';
import { SvgDefs } from './boardDefs.js';
import { UepLogo, SvgIcon } from './boardIcons.js';
import { Board } from './board.js';
import { CompactRail, Overlay, Side, Top, type ModalId } from './sidebar.js';
import { isDetailPage, PanelHost } from './canvasPanel.js';
import { DiscoveryContext, useDiscovery } from './discovery.js';
import { selectSource, syncGlobalSkills, withCatalog } from './skillCatalog.js';
import { generateFromSessions, generationIssue, sessionPage } from './sessionTasks.js';
import {
  buildExtractContextSignature,
  startBenchmarkPolling,
  type BenchmarkPollController,
} from './penguinDispatch.js';
import AskPenguinHelp from './AskPenguinHelp.js';
import { dismissGuide, guideDismissed, nextGuideAction, shouldAutoShowGuide, type GuideAction } from './guide.js';
import './style.css';

export interface AppProps {
  api: Api;
  host: 'penguin' | 'browser';
  Panel: ComponentType<PanelProps>;
  openBrowser: () => void;
  onConnectLocal?: () => void;
  connectingLocal?: boolean;
  connectError?: string;
}

const DEGRADED_RESOURCE_LABELS: Record<string, string> = {
  sources: '来源',
  targets: 'Skill 目标',
  benchmarks: '题库',
  experiments: '实验记录',
};

export function sanitizeSessionError(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]')
    .replace(/(token|secret|authorization|password)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.length > 240 ? `${cleaned.slice(0, 239)}…` : cleaned;
}

export { isRecoverableLocalOffline };

export function formatSessionError(session: Record<string, unknown> | null | undefined): string {
  const detail = sanitizeSessionError(session?.error);
  if (detail) return detail;
  if (session?.code === 'unauthorized' || session?.http_status === 401) {
    return '连接认证已失效，请从原入口重新连接。';
  }
  if (session?.code === 'permission_denied' || session?.http_status === 403) {
    return '当前连接权限不足，请检查工作台访问授权。';
  }
  return '连接已失效，请从原入口重新连接。';
}

export function describeSessionDegradation(
  session: Record<string, unknown> | null | undefined,
): string | null {
  if (!session || session.degraded !== true) return null;
  const rawResources = Array.isArray(session.degraded_resources)
    ? session.degraded_resources
    : [];
  const labels: string[] = [];
  let allPermissionDenied = rawResources.length > 0;
  for (const item of rawResources) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as { resource?: unknown; code?: unknown; status?: unknown };
    if (rec.code !== 'permission_denied' && rec.status !== 403) {
      allPermissionDenied = false;
    }
    if (typeof rec.resource === 'string' && rec.resource.trim()) {
      const label = DEGRADED_RESOURCE_LABELS[rec.resource] ?? rec.resource;
      if (!labels.includes(label)) labels.push(label);
    }
  }

  if (session.project_interface_only === true) {
    const scopeText = labels.length > 0 ? `（${labels.join('、')}）` : '';
    return `当前连接仅开放专用项目接口，通用列表${scopeText}已降级展示，空白项不代表无数据。`;
  }

  if (session.connected === false) {
    const detail = sanitizeSessionError(session.error);
    return detail
      ? `本机工作台服务暂不可达（${detail}），当前列表可能不完整。`
      : '本机工作台服务暂不可达，请重新连接本机工作台。';
  }

  if (labels.length > 0) {
    if (allPermissionDenied) {
      return `当前会话缺少读取权限，以下数据未加载：${labels.join('、')}（空白不代表无数据）。`;
    }
    return `部分后端数据读取失败（${labels.join('、')}），空白列表不代表无数据，可点击刷新重试。`;
  }

  const detail = sanitizeSessionError(session.error);
  return detail
    ? `后端返回部分降级状态（${detail}），空白列表不代表无数据。`
    : '后端数据读取部分降级，空白列表不代表无数据，可点击刷新重试。';
}

function nextTheme(current: ThemeMode): ThemeMode {
  if (current === 'auto') return 'light';
  if (current === 'light') return 'dark';
  return 'auto';
}

function resolveThemeAttr(theme: ThemeMode): 'light' | 'dark' | undefined {
  if (theme === 'light') return 'light';
  if (theme === 'dark') return 'dark';
  return undefined;
}

function ensureNonEmptyWorkspace(ws: WorkspaceState): WorkspaceState {
  if (ws.items.some((c) => !c.archived)) {
    const valid = ws.items.some((c) => c.id === ws.currentId && !c.archived);
    if (valid) return ws;
    const firstActive = ws.items.find((c) => !c.archived)!;
    return { ...ws, currentId: firstActive.id };
  }
  const fresh = createCanvas('未命名实验');
  return {
    ...ws,
    currentId: fresh.id,
    items: [fresh, ...ws.items],
  };
}

export function SessionDegradationBanner({
  host,
  session,
  overview,
  onRefresh,
  onConnectLocal,
  connectingLocal,
  boundSessionId,
  onBoundSessionChange,
}: {
  host: 'penguin' | 'browser';
  session: Record<string, unknown> | null | undefined;
  overview?: Pick<Overview, 'namespace' | 'session'> | null;
  onRefresh: () => void;
  onConnectLocal?: () => void;
  connectingLocal?: boolean;
  boundSessionId?: string;
  onBoundSessionChange?: (sessionId: string) => void;
}): ReactElement | null {
  const notice = describeSessionDegradation(session);
  if (!notice) return null;
  const recoverableLocal = isRecoverableLocalOffline(host, session);
  return (
    <div className="inline-banner inline-banner--warn" role="status">
      <SvgIcon id="alert" size={14} />
      <div className="inline-banner__content">
        <span>{notice}</span>
        <AskPenguinHelp
          host={host}
          overview={overview ?? (session ? { namespace: '', session } : null)}
          operation="检查工作台连接状态"
          status={typeof session?.http_status === 'number' ? session.http_status : undefined}
          error={notice}
          retryKind="readonly"
          onRetry={onRefresh}
          boundSessionId={boundSessionId}
          onBoundSessionChange={onBoundSessionChange}
          compact
        />
      </div>
      {recoverableLocal && onConnectLocal ? (
        <button
          type="button"
          className="banner-retry"
          disabled={connectingLocal}
          onClick={onConnectLocal}
        >
          {connectingLocal ? '连接中…' : '连接本机工作台'}
        </button>
      ) : (
        <button type="button" className="banner-retry" onClick={onRefresh}>
          重试
        </button>
      )}
    </div>
  );
}

export function App({ api, host, Panel, openBrowser, onConnectLocal, connectingLocal, connectError }: AppProps): ReactElement {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceState | null>(null);
  const [prefs, setPrefs] = useState<UiPrefs>(() => loadUiPrefs());
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [scanError, setScanError] = useState('');
  const [modal, setModal] = useState<ModalId>(null);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [systemQuiet, setSystemQuiet] = useState<boolean>(() => prefersReducedMotion());
  const [narrow, setNarrow] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const collapsed = narrow ? !drawer : prefs.collapsed;

  const [boundSessionId, setBoundSessionId] = useState<string | undefined>(undefined);
  const [pollingBenchmarkId, setPollingBenchmarkId] = useState<string | undefined>(undefined);
  const [pollingStatus, setPollingStatus] = useState<string | undefined>(undefined);

  const reqSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const pollRef = useRef<BenchmarkPollController | null>(null);
  const guideCheckedRef = useRef(false);
  const overviewRef = useRef<Overview | null>(null);
  const workspaceRef = useRef<WorkspaceState | null>(null);
  overviewRef.current = overview;
  workspaceRef.current = workspace;

  useEffect(() => () => {
    pollRef.current?.stop();
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    const compact = window.matchMedia('(max-width: 720px)');
    const resize = () => {
      setNarrow(compact.matches);
      setDrawer(false);
    };
    const update = (): void => setSystemQuiet(mql.matches);
    update();
    resize();
    mql.addEventListener('change', update);
    compact.addEventListener('change', resize);
    return () => {
      mql.removeEventListener('change', update);
      compact.removeEventListener('change', resize);
    };
  }, []);

  const quiet = prefs.reduced || systemQuiet;

  useEffect(() => {
    saveUiPrefs(prefs);
    if (host === 'penguin' || typeof document === 'undefined') return;
    const attr = resolveThemeAttr(prefs.theme);
    if (attr) {
      document.documentElement.setAttribute('data-theme', attr);
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  }, [host, prefs]);

  useEffect(() => {
    if (!workspace) return;
    saveWorkspace(workspace);
  }, [workspace]);

  const loadOverview = useCallback(
    async (isInitial: boolean, scanSignal?: AbortSignal): Promise<Overview | undefined> => {
      abortRef.current?.abort();
      const controller = new AbortController();
      const signal = scanSignal ? AbortSignal.any([scanSignal, controller.signal]) : controller.signal;
      abortRef.current = controller;
      const seq = ++reqSeqRef.current;

      if (isInitial) {
        setLoading(true);
      } else {
        setRefreshing(true);
      }

      try {
        const next = await api<Overview>('/canvas/overview', undefined, signal);
        if (signal.aborted || seq !== reqSeqRef.current) return;

        setOverview(next);
        setWorkspace((prev) => {
          const base =
            prev && prev.namespace === next.namespace
              ? prev
              : loadWorkspace(next.namespace);
          return ensureNonEmptyWorkspace(reconcileOverview(base, next));
        });
        setError(null);
        return next;
      } catch (err) {
        if (signal.aborted || seq !== reqSeqRef.current) return;
        const message = err instanceof Error ? err.message : '加载实验工作台失败';
        setError(message);
      } finally {
        if (!controller.signal.aborted && seq === reqSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [api],
  );

  useEffect(() => {
    void loadOverview(true);
    return () => {
      abortRef.current?.abort();
    };
  }, [loadOverview]);

  const refresh = useCallback((): void => {
    void loadOverview(false);
  }, [loadOverview]);

  const activeCanvas = useMemo(() => {
    if (!workspace) return undefined;
    return (
      workspace.items.find((c) => c.id === workspace.currentId) ??
      workspace.items.find((c) => !c.archived) ??
      workspace.items[0]
    );
  }, [workspace]);

  const activeExperiment = useMemo(() => {
    if (!workspace || !overview || !activeCanvas) return undefined;
    return resolveExperiment(workspace, overview, activeCanvas);
  }, [workspace, overview, activeCanvas]);

  useEffect(() => {
    if (!overview || !workspace || !activeCanvas || guideCheckedRef.current) return;
    guideCheckedRef.current = true;
    if (shouldAutoShowGuide({
      dismissed: guideDismissed(),
      draft: activeCanvas.draft,
      openNode: activeCanvas.openNode,
      hasExperiment: Boolean(activeExperiment),
    })) {
      setModal((current) => current ?? 'guide');
    }
  }, [overview, workspace, activeCanvas, activeExperiment]);

  const discovery = useDiscovery(activeCanvas?.id, quiet);
  const scanning = !!discovery.frame;

  const anyRunning = useMemo(() => {
    if (!overview) return false;
    return overview.experiments.some((exp) => isRunningStatus(exp.status));
  }, [overview]);

  useEffect(() => {
    if (!anyRunning || scanning) return;
    const timer = window.setInterval(() => {
      void loadOverview(false);
    }, 3500);
    return () => window.clearInterval(timer);
  }, [anyRunning, loadOverview, scanning]);

  const handleOpenNode = useCallback((canvasId: string, node: NodeId | null): void => {
    setWorkspace((prev) => (prev ? setCanvasOpenNode(prev, canvasId, node) : prev));
    const previous = activeCanvas?.openNode;
    if (!node && isDetailPage(previous)) {
      requestAnimationFrame(() => document.querySelector<HTMLElement>(`#board [data-node="${previous}"]`)?.focus({ preventScroll: true }));
    }
  }, [activeCanvas?.openNode]);

  useEffect(() => {
    const onKeyDown = (ev: globalThis.KeyboardEvent): void => {
      if ((activeCanvas?.openNode && !isDetailPage(activeCanvas.openNode)) || document.querySelector('dialog[open]')) return;
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
        ev.preventDefault();
        setModal((m) => (m === 'search' ? null : 'search'));
        return;
      }
      if (ev.key === 'Escape') {
        if (modal) {
          if (modal === 'guide') dismissGuide();
          setModal(null);
          return;
        }
        if (ev.defaultPrevented || document.querySelector('dialog[open], [role="alertdialog"], [aria-modal="true"]')) return;
        if (drawer) setDrawer(false);
        else if (activeCanvas?.openNode) handleOpenNode(activeCanvas.id, null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modal, activeCanvas, drawer, handleOpenNode]);

  const handleSetDraft = useCallback((canvasId: string, nextDraft: Draft): void => {
    setWorkspace((prev) => (prev ? setCanvasDraft(prev, canvasId, nextDraft) : prev));
  }, []);

  const handleBindExperiment = useCallback((canvasId: string, exp: Experiment): void => {
    setOverview((prev) => {
      if (!prev) return prev;
      const idx = prev.experiments.findIndex((item) => item.exp_id === exp.exp_id);
      const experiments =
        idx >= 0
          ? prev.experiments.map((item, i) => (i === idx ? exp : item))
          : [exp, ...prev.experiments];
      return { ...prev, experiments };
    });
    setWorkspace((prev) => (prev ? bindCanvasExperiment(prev, canvasId, exp) : prev));
  }, []);

  const handleSetRound = useCallback((canvasId: string, round: number): void => {
    setWorkspace((prev) => (prev ? setCanvasRound(prev, canvasId, round) : prev));
  }, []);

  const handleCameraChange = useCallback((canvasId: string, camera: CameraState): void => {
    setWorkspace((prev) => (prev ? setCanvasCamera(prev, canvasId, camera) : prev));
  }, []);

  const handleOpenExperiment = useCallback((exp: Experiment): void => {
    setDrawer(false);
    setWorkspace(prev => prev ? openRunRecord(prev, exp) : prev);
  }, []);

  const themeAttr = resolveThemeAttr(prefs.theme);

  if (loading && !overview) {
    return (
      <div
        className="uep-root uep-shell-state"
        data-theme={themeAttr}
        data-motion={quiet ? 'quiet' : 'full'}
      >
        <SvgDefs />
        <div className="state-card">
          <UepLogo size={32} />
          <strong>正在加载 UEP 实验工作台…</strong>
          <span>正在准备画布与环境连接状态</span>
        </div>
      </div>
    );
  }

  if (!overview || !workspace || !activeCanvas) {
    return (
      <div
        className="uep-root uep-shell-state"
        data-theme={themeAttr}
        data-motion={quiet ? 'quiet' : 'full'}
      >
        <SvgDefs />
        <div className="state-card">
          <SvgIcon id="alert" size={26} />
          <strong>无法加载工作台总览</strong>
          <span>{error ?? '后端未返回有效数据'}</span>
          <div className="row state-actions">
            <button type="button" className="primary" onClick={() => void loadOverview(true)}>
              重试加载
            </button>
            {host === 'penguin' && (
              <button type="button" className="top-btn" onClick={openBrowser}>
                在浏览器打开
              </button>
            )}
          </div>
          <AskPenguinHelp
            host={host}
            overview={null}
            operation="加载工作台总览"
            error={error ?? '后端未返回有效数据'}
            retryKind="readonly"
            onRetry={() => void loadOverview(true)}
            boundSessionId={boundSessionId}
            onBoundSessionChange={setBoundSessionId}
            compact
          />
        </div>
      </div>
    );
  }

  const boundCanvasId = activeCanvas.id;
  const { draft } = activeCanvas;
  const states = computeNodeStates(activeCanvas, overview, activeExperiment);
  const canOpenNoticeBench = (node: NodeId | null) =>
    node === 'bench' && Boolean(draft.pendingNoticeBenchmark);
  const open = (node: NodeId | null) => {
    setScanError('');
    setWorkspace((prev) => {
      if (!prev) return prev;
      const current = prev.items.find((c) => c.id === boundCanvasId);
      if (node && current && computeNodeStates(current, overview, activeExperiment)[node] === 'locked' && !canOpenNoticeBench(node)) {
        return prev;
      }
      return setCanvasOpenNode(prev, boundCanvasId, node);
    });
    const previous = activeCanvas?.openNode;
    if (!node && isDetailPage(previous)) {
      requestAnimationFrame(() => document.querySelector<HTMLElement>(`#board [data-node="${previous}"]`)?.focus({ preventScroll: true }));
    }
  };
  const startPollingForCanvas = (benchmarkId: string, contextSignature: string) => {
    const targetCanvasId = boundCanvasId;
    pollRef.current?.stop();
    setPollingBenchmarkId(benchmarkId);
    setPollingStatus(`正在等待 Penguin 导入题库 ${benchmarkId}…`);
    pollRef.current = startBenchmarkPolling({
      api,
      benchmarkId,
      onStep: step => {
        if (step.state === 'waiting') {
          setPollingStatus(`正在等待 Penguin 导入题库 ${benchmarkId}（尚未就绪）…`);
          return;
        }
        if (step.state === 'timeout') {
          setPollingStatus(`等待 ${benchmarkId} 超时（10 分钟），可点击「立即检查」手动核对。`);
          return;
        }
        if (step.state === 'auth_error') {
          setPollingStatus(step.error);
          setPollingBenchmarkId(undefined);
          return;
        }
        if (step.state === 'error') {
          setPollingStatus(`检查题库失败：${step.error}`);
          return;
        }
        if (step.state === 'ready') {
          refresh();
          const curWs = workspaceRef.current;
          const curOv = overviewRef.current;
          const targetCanvas = curWs?.items.find(item => item.id === targetCanvasId);
          const sameActive = curWs?.currentId === targetCanvasId;
          const currentSig =
            targetCanvas && curOv ? buildExtractContextSignature(targetCanvas.draft, curOv.namespace) : '';
          if (!targetCanvas || !sameActive || currentSig !== contextSignature) {
            setWorkspace(prev => {
              if (!prev) return prev;
              const existing = prev.items.find(item => item.id === targetCanvasId);
              if (!existing) return prev;
              return setCanvasDraft(prev, targetCanvasId, {
                ...existing.draft,
                pendingBenchmarkId: undefined,
                pendingNoticeBenchmark: step.summary,
              });
            });
            setPollingStatus(`新题库 ${step.summary.benchmark_id} 已导入（上下文已变更，未自动覆盖草稿）。`);
          } else {
            setWorkspace(prev => {
              if (!prev) return prev;
              const existing = prev.items.find(item => item.id === targetCanvasId);
              if (!existing) return prev;
              return setCanvasDraft(prev, targetCanvasId, {
                ...existing.draft,
                benchmark: step.summary,
                pendingBenchmarkId: undefined,
                pendingNoticeBenchmark: undefined,
              });
            });
            setPollingStatus(`已选中新题库：${step.composition.displayTitle}。请前往自进化引擎确认后启动实验。`);
          }
          setPollingBenchmarkId(undefined);
        }
      },
    });
  };
  const stopPollingForCanvas = () => {
    pollRef.current?.stop();
    pollRef.current = null;
    setPollingBenchmarkId(undefined);
    setPollingStatus('已停止等待题库轮询（不会取消 Penguin 已在执行的任务）。');
  };
  const finish = (next: Draft) => {
    handleSetDraft(boundCanvasId, next);
    open(null);
  };
  const failed = (err: Error) => setScanError(err.message || '操作失败，请重试。');
  const scanSkills = () => {
    if (scanning || activeExperiment) return;
    const fromSkill = activeCanvas.openNode === 'skill';
    open('agent');
    void discovery.run('skill', async (signal, progress) => {
      const next = await loadOverview(false, signal);
      if (!next || next.namespace !== overview.namespace || next.session.connected === false) return;
      const catalog = await syncGlobalSkills(api, next, signal, progress);
      return { count: catalog.skills.length, reveal: () => {
        handleSetDraft(boundCanvasId, withCatalog(draft, catalog));
        handleOpenNode(boundCanvasId, fromSkill ? 'skill' : 'agent');
        refresh();
      } };
    }).catch(failed);
  };
  const scanSessions = () => {
    const source = draft.source;
    if (scanning || !source || states.sessions === 'locked') return;
    open('sessions');
    void discovery.run('sessions', async signal => {
      const sessionIndex = await sessionPage(api, source.source_id, 0, signal);
      return { count: sessionIndex.items.length, reveal: () => {
        handleSetDraft(boundCanvasId, { ...draft, sessionIndex });
      } };
    }).catch(failed);
  };
  const generateBench = () => {
    if (scanning || activeExperiment || !draft.imported?.length || states.sessions === 'locked') return;
    open('sessions');
    void discovery.run('bench', async signal => {
      const benchmark = await generateFromSessions(api, draft, signal);
      return { count: (benchmark.diagnostic ?? 0) + (benchmark.holdout ?? 0), reveal: () => {
        finish({ ...draft, benchmark });
        refresh();
      } };
    }).catch(failed);
  };
  const expand = () => narrow ? setDrawer(true) : setPrefs(p => ({ ...p, collapsed: false }));
  const collapse = () => narrow ? setDrawer(false) : setPrefs(p => ({ ...p, collapsed: true }));
  const select = (id: string) => {
    setDrawer(false);
    setWorkspace(prev => prev ? selectCanvas(prev, id) : prev);
  };
  const create = () => {
    setDrawer(false);
    setWorkspace(prev => prev ? addCanvas(prev) : prev);
  };
  const startGuide = (override?: GuideAction) => {
    dismissGuide();
    setModal(null);
    if (!overview || !workspace || !activeCanvas) return;
    const action = override ?? nextGuideAction(activeCanvas.draft, overview, activeExperiment);
    if (action.type === 'scanSkills') scanSkills();
    else if (action.type === 'scanSessions') scanSessions();
    else open(action.node);
  };

  // Modal dialogs make the desktop notice inert, even when it hasn't been dismissed.
  const localConnection = onConnectLocal && isRecoverableLocalOffline(host, overview.session) ? (
    <section className="desktop-tools" aria-busy={connectingLocal}>
      <p>尚未连接本机服务。连接后点击「启动扫描」查找 Agent。</p>
      {connectError && <p role="alert">{connectError}</p>}
      <button type="button" className="primary" disabled={connectingLocal} onClick={onConnectLocal}>
        {connectingLocal ? '连接中…' : '连接本机工作台'}
      </button>
    </section>
  ) : undefined;

  const panel = activeCanvas.openNode &&
    (states[activeCanvas.openNode] !== 'locked' || canOpenNoticeBench(activeCanvas.openNode)) && (
    <PanelHost
      key={boundCanvasId}
      Panel={Panel}
      host={host}
      localConnection={localConnection}
      refreshError={error}
      canvasName={activeCanvas.name}
      api={api}
      overview={overview}
      canvasId={boundCanvasId}
      node={activeCanvas.openNode}
      draft={activeCanvas.draft}
      setDraft={(nextDraft) => handleSetDraft(boundCanvasId, nextDraft)}
      experiment={activeExperiment}
      bind={(exp) => handleBindExperiment(boundCanvasId, exp)}
      round={activeCanvas.round}
      setRound={(round) => handleSetRound(boundCanvasId, round)}
      open={open}
      scanSkills={scanSkills}
      scanSessions={scanSessions}
      generateBench={generateBench}
      scanError={scanError}
      refresh={refresh}
      refreshKey={refreshKey}
      boundSessionId={boundSessionId}
      onBoundSessionChange={setBoundSessionId}
      onStartPolling={startPollingForCanvas}
      onStopPolling={stopPollingForCanvas}
      pollingBenchmarkId={pollingBenchmarkId}
      pollingStatus={pollingStatus}
    />
  );
  const detailPage = panel && isDetailPage(activeCanvas.openNode);

  const desktop = (
    <div
      id="app"
      className={`uep-root${collapsed ? ' collapsed' : ''}`}
      data-theme={themeAttr}
      data-motion={quiet ? 'quiet' : 'full'}
    >
      <SvgDefs />

      {drawer && <button type="button" className="drawer-veil" tabIndex={-1} aria-label="关闭侧边栏" onClick={collapse} />}
      {collapsed ? (
        <CompactRail
          workspace={workspace}
          activeId={boundCanvasId}
          overview={overview}
          onSelect={select}
          onCreate={create}
          onExpand={expand}
          onOpenModal={setModal}
        />
      ) : (
        <Side
          workspace={workspace}
          activeId={boundCanvasId}
          overview={overview}
          onSelect={select}
          onCreate={create}
          onDuplicate={(canvas) => {
            setDrawer(false);
            setWorkspace((prev) => (prev ? addCanvas(prev, canvas) : prev));
          }}
          onRename={(id, name) =>
            setWorkspace((prev) => (prev ? renameCanvas(prev, id, name) : prev))
          }
          onTogglePin={(id) =>
            setWorkspace((prev) => (prev ? togglePinCanvas(prev, id) : prev))
          }
          onToggleArchive={(id) =>
            setWorkspace((prev) => {
              if (!prev) return prev;
              const target = prev.items.find((c) => c.id === id);
              if (!target) return prev;
              const next = target.archived ? unarchiveCanvas(prev, id) : archiveCanvas(prev, id);
              return ensureNonEmptyWorkspace(next);
            })
          }
          onRequestDelete={(id) => {
            setDeleteTargetId(id);
            setModal('delete');
          }}
          onCollapse={collapse}
          onOpenModal={(id) => { setDrawer(false); setModal(id); }}
        />
      )}

      <main id="main" inert={drawer}>
        <Top
          canvas={activeCanvas}
          overview={overview}
          experiment={activeExperiment}
          host={host}
          sidebarCollapsed={collapsed}
          refreshing={refreshing}
          theme={prefs.theme}
          onCreate={create}
          onExpandSidebar={expand}
          onRenameCanvas={(name) =>
            setWorkspace((prev) => (prev ? renameCanvas(prev, boundCanvasId, name) : prev))
          }
          onRefresh={() => {
            if (detailPage) setRefreshKey(key => key + 1);
            refresh();
          }}
          onOpenBrowser={openBrowser}
          onCycleTheme={() => setPrefs((p) => ({ ...p, theme: nextTheme(p.theme) }))}
          onOpenModal={setModal}
        />

        {error && (
          <div className="inline-banner" role="alert">
            <SvgIcon id="alert" size={14} />
            <div className="inline-banner__content">
              <span>刷新失败：{error}</span>
              <AskPenguinHelp
                host={host}
                overview={overview}
                operation="刷新工作台总览"
                error={error}
                retryKind="readonly"
                onRetry={refresh}
                boundSessionId={boundSessionId}
                onBoundSessionChange={setBoundSessionId}
                compact
              />
            </div>
            <button type="button" className="banner-retry" onClick={refresh}>
              重试
            </button>
          </div>
        )}

        {!error && (
          <SessionDegradationBanner
            host={host}
            session={overview.session}
            overview={overview}
            onRefresh={refresh}
            onConnectLocal={onConnectLocal}
            connectingLocal={connectingLocal}
            boundSessionId={boundSessionId}
            onBoundSessionChange={setBoundSessionId}
          />
        )}

        {draft.pendingNoticeBenchmark && (
          <div className="inline-banner inline-banner--warn" role="status">
            <SvgIcon id="alert" size={14} />
            <span>
              新题库 {draft.pendingNoticeBenchmark.name}（{draft.pendingNoticeBenchmark.benchmark_id}）已就绪，因上下文已变更未自动覆盖当前草稿。
            </span>
            <button
              type="button"
              className="banner-retry"
              onClick={() => open('bench')}
            >
              查看新题库
            </button>
          </div>
        )}

        {detailPage ? panel : <section id="canvasArea" aria-label="七节点进化画布">
          <Board
            canvas={activeCanvas}
            overview={overview}
            experiment={activeExperiment}
            onCameraChange={(camera) => handleCameraChange(boundCanvasId, camera)}
            open={(node, action) => {
              if (scanning || states[node] === 'locked') return;
              if (node === 'agent' && !activeExperiment && !draft.source && overview.sources.length) return scanSkills();
              if (node === 'sessions') {
                if (!draft.imported?.length) return draft.sessionIndex ? open(node) : scanSessions();
                if (action && !draft.benchmark && !generationIssue(draft)) return generateBench();
              }
              open(node);
            }}
            quiet={quiet}
          />
        </section>}
      </main>

      {!detailPage && panel}

      <Overlay
        modal={modal}
        localConnection={localConnection}
        workspace={workspace}
        overview={overview}
        theme={prefs.theme}
        quiet={quiet}
        deleteTargetId={deleteTargetId}
        activeSourceId={draft.source?.source_id}
        onSelectSource={
          !activeExperiment
            ? (source) => {
                handleSetDraft(boundCanvasId, selectSource(draft, source));
                handleOpenNode(boundCanvasId, 'skill');
              }
            : undefined
        }
        onClose={() => {
          if (modal === 'guide') dismissGuide();
          setModal(null);
          setDeleteTargetId(null);
        }}
        onStartGuide={startGuide}
        onSelectCanvas={(id) =>
          setWorkspace((prev) => (prev ? selectCanvas(prev, id) : prev))
        }
        onUnarchiveCanvas={(id) =>
          setWorkspace((prev) => (prev ? unarchiveCanvas(prev, id) : prev))
        }
        onRequestDelete={(id) => {
          setDeleteTargetId(id);
          setModal('delete');
        }}
        onDeleteCanvas={(id) =>
          setWorkspace((prev) =>
            prev ? ensureNonEmptyWorkspace(removeLocalCanvas(prev, id)) : prev,
          )
        }
        onOpenExperiment={handleOpenExperiment}
        onOpenNode={open}
        onChangeTheme={(theme) => setPrefs((p) => ({ ...p, theme }))}
        onChangeQuiet={(nextQuiet) => setPrefs((p) => ({ ...p, reduced: nextQuiet }))}
      />
    </div>
  );
  return <DiscoveryContext.Provider value={discovery}>{desktop}</DiscoveryContext.Provider>;
}

export default App;
