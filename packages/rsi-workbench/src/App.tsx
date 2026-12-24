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
  createCanvas,
  isRunningStatus,
  loadUiPrefs,
  loadWorkspace,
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
import { PenguinIcon, SvgIcon } from './boardIcons.js';
import { Board } from './board.js';
import { CompactRail, Overlay, Side, Top, type ModalId } from './sidebar.js';
import { PanelHost } from './canvasPanel.js';
import './style.css';

export interface AppProps {
  api: Api;
  host: 'penguin' | 'browser';
  Panel: ComponentType<PanelProps>;
  openBrowser: () => void;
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

export function App({ api, host, Panel, openBrowser }: AppProps): ReactElement {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceState | null>(null);
  const [prefs, setPrefs] = useState<UiPrefs>(() => loadUiPrefs());
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modal, setModal] = useState<ModalId>(null);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [systemQuiet, setSystemQuiet] = useState<boolean>(() => prefersReducedMotion());

  const reqSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = (): void => setSystemQuiet(mql.matches);
    update();
    mql.addEventListener('change', update);
    return () => mql.removeEventListener('change', update);
  }, []);

  const quiet = prefs.reduced || systemQuiet;

  useEffect(() => {
    saveUiPrefs(prefs);
    if (typeof document === 'undefined') return;
    const attr = resolveThemeAttr(prefs.theme);
    if (attr) {
      document.documentElement.setAttribute('data-theme', attr);
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  }, [prefs]);

  useEffect(() => {
    if (!workspace) return;
    saveWorkspace(workspace);
  }, [workspace]);

  const loadOverview = useCallback(
    async (isInitial: boolean): Promise<void> => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++reqSeqRef.current;

      if (isInitial) {
        setLoading(true);
      } else {
        setRefreshing(true);
      }

      try {
        const next = await api<Overview>('/canvas/overview', undefined, controller.signal);
        if (controller.signal.aborted || seq !== reqSeqRef.current) return;

        setOverview(next);
        setWorkspace((prev) => {
          const base =
            prev && prev.namespace === next.namespace
              ? prev
              : loadWorkspace(next.namespace);
          return ensureNonEmptyWorkspace(reconcileOverview(base, next));
        });
        setError(null);
      } catch (err) {
        if (controller.signal.aborted || seq !== reqSeqRef.current) return;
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

  const anyRunning = useMemo(() => {
    if (!overview) return false;
    return overview.experiments.some((exp) => isRunningStatus(exp.status));
  }, [overview]);

  useEffect(() => {
    if (!anyRunning) return;
    const timer = window.setInterval(() => {
      void loadOverview(false);
    }, 3500);
    return () => window.clearInterval(timer);
  }, [anyRunning, loadOverview]);

  useEffect(() => {
    const onKeyDown = (ev: globalThis.KeyboardEvent): void => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
        ev.preventDefault();
        setModal((m) => (m === 'search' ? null : 'search'));
        return;
      }
      if (ev.key === 'Escape') {
        if (modal) {
          setModal(null);
          return;
        }
        if (activeCanvas?.openNode) {
          const targetCanvasId = activeCanvas.id;
          setWorkspace((prev) =>
            prev ? setCanvasOpenNode(prev, targetCanvasId, null) : prev,
          );
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modal, activeCanvas]);

  const handleOpenNode = useCallback((canvasId: string, node: NodeId | null): void => {
    setWorkspace((prev) => (prev ? setCanvasOpenNode(prev, canvasId, node) : prev));
  }, []);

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
    setWorkspace((prev) => {
      if (!prev) return prev;
      const existing = prev.items.find((c) => c.expId === exp.exp_id);
      if (existing) {
        const restored = existing.archived ? unarchiveCanvas(prev, existing.id) : prev;
        return selectCanvas(restored, existing.id);
      }
      const created = addCanvas(prev);
      const targetId = created.currentId;
      if (!targetId) return created;
      return bindCanvasExperiment(created, targetId, exp);
    });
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
          <PenguinIcon size={28} />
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
        </div>
      </div>
    );
  }

  const boundCanvasId = activeCanvas.id;

  return (
    <div
      id="app"
      className={`uep-root${prefs.collapsed ? ' collapsed' : ''}`}
      data-theme={themeAttr}
      data-motion={quiet ? 'quiet' : 'full'}
    >
      <SvgDefs />

      {prefs.collapsed ? (
        <CompactRail
          workspace={workspace}
          activeId={boundCanvasId}
          overview={overview}
          onSelect={(id) => setWorkspace((prev) => (prev ? selectCanvas(prev, id) : prev))}
          onCreate={() => setWorkspace((prev) => (prev ? addCanvas(prev) : prev))}
          onExpand={() => setPrefs((p) => ({ ...p, collapsed: false }))}
          onOpenModal={setModal}
        />
      ) : (
        <Side
          workspace={workspace}
          activeId={boundCanvasId}
          overview={overview}
          onSelect={(id) => setWorkspace((prev) => (prev ? selectCanvas(prev, id) : prev))}
          onCreate={() => setWorkspace((prev) => (prev ? addCanvas(prev) : prev))}
          onDuplicate={(canvas) =>
            setWorkspace((prev) => (prev ? addCanvas(prev, canvas) : prev))
          }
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
          onCollapse={() => setPrefs((p) => ({ ...p, collapsed: true }))}
          onOpenModal={setModal}
        />
      )}

      <main id="main">
        <Top
          canvas={activeCanvas}
          overview={overview}
          experiment={activeExperiment}
          host={host}
          sidebarCollapsed={prefs.collapsed}
          refreshing={refreshing}
          theme={prefs.theme}
          onExpandSidebar={() => setPrefs((p) => ({ ...p, collapsed: false }))}
          onRenameCanvas={(name) =>
            setWorkspace((prev) => (prev ? renameCanvas(prev, boundCanvasId, name) : prev))
          }
          onRefresh={refresh}
          onOpenBrowser={openBrowser}
          onCycleTheme={() => setPrefs((p) => ({ ...p, theme: nextTheme(p.theme) }))}
          onOpenModal={setModal}
        />

        {error && (
          <div className="inline-banner" role="alert">
            <SvgIcon id="alert" size={14} />
            <span>刷新失败：{error}</span>
            <button type="button" className="banner-retry" onClick={refresh}>
              重试
            </button>
          </div>
        )}

        <section id="canvasArea" aria-label="七节点进化画布">
          <Board
            canvas={activeCanvas}
            overview={overview}
            experiment={activeExperiment}
            onCameraChange={(camera) => handleCameraChange(boundCanvasId, camera)}
            open={(node) => handleOpenNode(boundCanvasId, node)}
            quiet={quiet}
          />
        </section>
      </main>

      {activeCanvas.openNode && (
        <PanelHost
          Panel={Panel}
          canvasName={activeCanvas.name}
          host={host}
          openBrowser={openBrowser}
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
          open={(node) => handleOpenNode(boundCanvasId, node)}
          refresh={refresh}
        />
      )}

      <Overlay
        modal={modal}
        workspace={workspace}
        overview={overview}
        host={host}
        theme={prefs.theme}
        quiet={quiet}
        deleteTargetId={deleteTargetId}
        onClose={() => {
          setModal(null);
          setDeleteTargetId(null);
        }}
        onSelectCanvas={(id) =>
          setWorkspace((prev) => (prev ? selectCanvas(prev, id) : prev))
        }
        onUnarchiveCanvas={(id) =>
          setWorkspace((prev) => (prev ? unarchiveCanvas(prev, id) : prev))
        }
        onDeleteCanvas={(id) =>
          setWorkspace((prev) =>
            prev ? ensureNonEmptyWorkspace(removeLocalCanvas(prev, id)) : prev,
          )
        }
        onOpenExperiment={handleOpenExperiment}
        onOpenNode={(node) => handleOpenNode(boundCanvasId, node)}
        onOpenBrowser={openBrowser}
        onChangeTheme={(theme) => setPrefs((p) => ({ ...p, theme }))}
        onChangeQuiet={(nextQuiet) => setPrefs((p) => ({ ...p, reduced: nextQuiet }))}
      />
    </div>
  );
}

export default App;
