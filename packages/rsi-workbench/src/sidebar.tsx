import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
} from 'react';
import type { Experiment, NodeId, Overview } from './contract.js';
import {
  completionRatio,
  isRunningStatus,
  resolveExperiment,
  shortLabels,
  statusLabel,
  type CanvasItem,
  type ThemeMode,
  type WorkspaceState,
} from './canvasState.js';
import { Glyph, UepLogo, SvgIcon } from './boardIcons.js';
import { Thumbnail } from './board.js';

export type ModalId =
  | null
  | 'search'
  | 'archive'
  | 'history'
  | 'connections'
  | 'docs'
  | 'settings'
  | 'delete';

interface RenameProps {
  value: string;
  onCommit: (next: string) => void;
  onCancel: () => void;
}

function Rename({ value, onCommit, onCancel }: RenameProps): ReactElement {
  const [draft, setDraft] = useState(value);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);

  const commit = (): void => {
    const trimmed = draft.trim();
    if (trimmed && trimmed !== value) {
      onCommit(trimmed);
    } else {
      onCancel();
    }
  };

  return (
    <input
      ref={inputRef}
      className="rename-in"
      value={draft}
      aria-label="重命名画布"
      onChange={(ev) => setDraft(ev.target.value)}
      onBlur={commit}
      onClick={(ev) => ev.stopPropagation()}
      onKeyDown={(ev: ReactKeyboardEvent<HTMLInputElement>) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          commit();
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          onCancel();
        }
      }}
    />
  );
}

interface ContextMenuProps {
  canvas: CanvasItem;
  x: number;
  y: number;
  onClose: () => void;
  onRename: () => void;
  onTogglePin: () => void;
  onDuplicate: () => void;
  onToggleArchive: () => void;
  onRequestDelete: () => void;
}

function ContextMenu({
  canvas,
  x,
  y,
  onClose,
  onRename,
  onTogglePin,
  onDuplicate,
  onToggleArchive,
  onRequestDelete,
}: ContextMenuProps): ReactElement {
  useEffect(() => {
    const close = (): void => onClose();
    const onKey = (ev: globalThis.KeyboardEvent): void => {
      if (ev.key === 'Escape') onClose();
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const left = typeof window !== 'undefined' ? Math.min(x, Math.max(12, window.innerWidth - 196)) : x;
  const top = typeof window !== 'undefined' ? Math.min(y, Math.max(12, window.innerHeight - 220)) : y;

  return (
    <div
      className="ctx"
      role="menu"
      style={{ left, top }}
      onPointerDown={(ev) => ev.stopPropagation()}
    >
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          onRename();
        }}
      >
        <SvgIcon id="edit" size={14} />
        重命名
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          onTogglePin();
        }}
      >
        <SvgIcon id="pin" size={14} />
        {canvas.pinned ? '取消置顶' : '置顶画布'}
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          onDuplicate();
        }}
      >
        <SvgIcon id="copy" size={14} />
        复制草稿为新画布
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          onToggleArchive();
        }}
      >
        <SvgIcon id="archive" size={14} />
        {canvas.archived ? '从归档恢复' : '归档画布'}
      </button>
      <div className="ctx-sep" />
      <button
        type="button"
        role="menuitem"
        className="danger"
        onClick={() => {
          onClose();
          onRequestDelete();
        }}
      >
        <SvgIcon id="trash" size={14} />
        移除画布
      </button>
    </div>
  );
}

export interface CompactRailProps {
  workspace: WorkspaceState;
  activeId: string;
  overview: Overview;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onExpand: () => void;
  onOpenModal: (modal: ModalId) => void;
}

export function CompactRail({
  workspace,
  activeId,
  overview,
  onSelect,
  onCreate,
  onExpand,
  onOpenModal,
}: CompactRailProps): ReactElement {
  const [peekId, setPeekId] = useState<string | null>(null);
  const [peekTop, setPeekTop] = useState<number>(80);

  const visible = useMemo(() => {
    const active = workspace.items.filter((c) => !c.archived);
    const pinned = active.filter((c) => c.pinned);
    const rest = active.filter((c) => !c.pinned);
    return [...pinned, ...rest];
  }, [workspace.items]);

  const labels = useMemo(() => shortLabels(visible), [visible]);
  const activeCanvas = visible.find((c) => c.id === activeId) ?? visible[0];
  const activeExp = activeCanvas ? resolveExperiment(workspace, overview, activeCanvas) : undefined;
  const ratio = activeCanvas ? completionRatio(activeCanvas, overview, activeExp) : 0;
  const ringR = 13;
  const ringC = 2 * Math.PI * ringR;
  const peekCanvas = peekId ? visible.find((c) => c.id === peekId) : undefined;
  const peekExp = peekCanvas ? resolveExperiment(workspace, overview, peekCanvas) : undefined;

  return (
    <aside id="rail" aria-label="紧凑画布栏">
      <div className="rail-top">
        <button
          type="button"
          className="rail-btn rail-brand"
          title="展开侧边栏"
          aria-label="展开侧边栏"
          onClick={onExpand}
        >
          <svg className="rail-ring" viewBox="0 0 34 34" aria-hidden="true">
            <circle className="rail-ring-bg" cx="17" cy="17" r={ringR} />
            <circle
              className="rail-ring-fg"
              cx="17"
              cy="17"
              r={ringR}
              strokeDasharray={ringC}
              strokeDashoffset={ringC * (1 - ratio)}
            />
          </svg>
          <UepLogo size={20} />
        </button>

        <button
          type="button"
          className="rail-btn"
          title="新建实验画布"
          aria-label="新建实验画布"
          onClick={onCreate}
        >
          <Glyph id="plus" size={15} />
        </button>

        <button
          type="button"
          className="rail-btn"
          title="搜索画布 (⌘K)"
          aria-label="搜索画布"
          onClick={() => onOpenModal('search')}
        >
          <SvgIcon id="search" size={15} />
        </button>
      </div>

      <div className="rail-list" onPointerLeave={() => setPeekId(null)}>
        {visible.map((c) => {
          const exp = resolveExperiment(workspace, overview, c);
          const badge = statusLabel(c, overview, exp);
          const running = Boolean(exp && isRunningStatus(exp.status));
          const isCurrent = c.id === activeId;
          return (
            <button
              key={c.id}
              type="button"
              className={`rail-item${isCurrent ? ' active' : ''}`}
              aria-label={c.name}
              aria-current={isCurrent ? 'page' : undefined}
              onPointerEnter={(ev) => {
                const rect = ev.currentTarget.getBoundingClientRect();
                setPeekTop(Math.max(56, Math.min(rect.top - 16, window.innerHeight - 230)));
                setPeekId(c.id);
              }}
              onClick={() => onSelect(c.id)}
            >
              <span className="rail-code">{labels.get(c.id) ?? c.name.slice(0, 2)}</span>
              <i
                className={`rail-dot led ${
                  badge.tone === 'bad'
                    ? 'bad'
                    : running || badge.tone === 'live'
                      ? 'live'
                      : badge.tone === 'ok'
                        ? 'on'
                        : ''
                }`}
              />
            </button>
          );
        })}
      </div>

      <div className="rail-foot">
        <button
          type="button"
          className="rail-btn"
          title="环境连接"
          aria-label="环境连接"
          onClick={() => onOpenModal('connections')}
        >
          <SvgIcon id="plug" size={15} />
        </button>
        <button
          type="button"
          className="rail-btn"
          title="已归档画布"
          aria-label="已归档画布"
          onClick={() => onOpenModal('archive')}
        >
          <SvgIcon id="archive" size={15} />
        </button>
        <button
          type="button"
          className="rail-btn"
          title="显示设置"
          aria-label="显示设置"
          onClick={() => onOpenModal('settings')}
        >
          <SvgIcon id="settings" size={15} />
        </button>
      </div>

      {peekCanvas && (
        <div
          className="rail-peek"
          style={{ top: peekTop }}
          onPointerEnter={() => setPeekId(peekCanvas.id)}
          onPointerLeave={() => setPeekId(null)}
        >
          <Thumbnail canvas={peekCanvas} overview={overview} experiment={peekExp} />
          <div className="rail-peek-meta">
            <strong>{peekCanvas.name}</strong>
            <span>
              {peekExp
                ? `${statusLabel(peekCanvas, overview, peekExp).text} · 第 ${peekCanvas.round} 轮`
                : peekCanvas.draft.source?.name ?? '空白实验草稿'}
            </span>
          </div>
        </div>
      )}
    </aside>
  );
}

export interface SideProps {
  workspace: WorkspaceState;
  activeId: string;
  overview: Overview;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onDuplicate: (canvas: CanvasItem) => void;
  onRename: (id: string, name: string) => void;
  onTogglePin: (id: string) => void;
  onToggleArchive: (id: string) => void;
  onRequestDelete: (id: string) => void;
  onCollapse: () => void;
  onOpenModal: (modal: ModalId) => void;
}

export function Side({
  workspace,
  activeId,
  overview,
  onSelect,
  onCreate,
  onDuplicate,
  onRename,
  onTogglePin,
  onToggleArchive,
  onRequestDelete,
  onCollapse,
  onOpenModal,
}: SideProps): ReactElement {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);

  const activeList = useMemo(() => workspace.items.filter((c) => !c.archived), [workspace.items]);
  const archivedCount = workspace.items.length - activeList.length;
  const pinned = useMemo(() => activeList.filter((c) => c.pinned), [activeList]);
  const unpinned = useMemo(() => activeList.filter((c) => !c.pinned), [activeList]);

  const openMenu = (id: string, ev: ReactMouseEvent<HTMLElement>): void => {
    ev.preventDefault();
    ev.stopPropagation();
    setMenu({ id, x: ev.clientX, y: ev.clientY });
  };

  const renderCard = (c: CanvasItem): ReactElement => {
    const exp = resolveExperiment(workspace, overview, c);
    const isCurrent = c.id === activeId;
    const isRenaming = renamingId === c.id;
    const subtitle = exp
      ? `${statusLabel(c, overview, exp).text} · 第 ${c.round} 轮`
      : c.draft.source
        ? `${c.draft.source.name}${c.draft.benchmark ? ` · ${c.draft.benchmark.name}` : ''}`
        : '点击节点配置实验';

    return (
      <div
        key={c.id}
        className={`card${isCurrent ? ' active' : ''}`}
        role="button"
        tabIndex={0}
        aria-current={isCurrent ? 'page' : undefined}
        onClick={() => onSelect(c.id)}
        onContextMenu={(ev) => openMenu(c.id, ev)}
        onKeyDown={(ev: ReactKeyboardEvent<HTMLDivElement>) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            onSelect(c.id);
          }
        }}
      >
        <Thumbnail canvas={c} overview={overview} experiment={exp} />
        <div className="card-foot">
          <div className="card-meta">
            {isRenaming ? (
              <Rename
                value={c.name}
                onCommit={(next) => {
                  onRename(c.id, next);
                  setRenamingId(null);
                }}
                onCancel={() => setRenamingId(null)}
              />
            ) : (
              <div className="card-title">
                {c.pinned && <SvgIcon id="pin" size={12} className="pin-mark" />}
                <span className="truncate">{c.name}</span>
              </div>
            )}
            <div className="card-sub truncate">{subtitle}</div>
          </div>
          <button
            type="button"
            className="card-more"
            title="画布操作"
            aria-label={`${c.name} 操作菜单`}
            onClick={(ev) => openMenu(c.id, ev)}
          >
            <SvgIcon id="dots" size={14} />
          </button>
        </div>
      </div>
    );
  };

  const menuCanvas = menu ? workspace.items.find((c) => c.id === menu.id) : undefined;

  return (
    <aside id="side" aria-label="实验画布侧栏">
      <div className="side-head">
        <div className="brand" role="img" aria-label="UEP 实验工作台">
          <UepLogo size={24} wordmark />
          <span className="brand-caption">实验工作台</span>
        </div>
        <div className="row">
          <button
            type="button"
            className="tool"
            title="收起侧边栏"
            aria-label="收起侧边栏"
            onClick={onCollapse}
          >
            <SvgIcon id="sidebar" size={15} />
          </button>
        </div>
      </div>

      <div className="side-actions">
        <div className="side-quick">
          <button type="button" className="quick-btn" onClick={() => onOpenModal('search')}>
            <SvgIcon id="search" size={14} />
            <span>搜索</span>
            <kbd>⌘K</kbd>
          </button>
          <button type="button" className="quick-btn" onClick={() => onOpenModal('history')}>
            <SvgIcon id="history" size={14} />运行记录
          </button>
          <button type="button" className="quick-btn" onClick={() => onOpenModal('connections')}>
            <SvgIcon id="plug" size={14} />连接管理
          </button>
          {archivedCount > 0 && <button type="button" className="quick-btn" onClick={() => onOpenModal('archive')}>
            <SvgIcon id="archive" size={14} />归档<span className="pill-num">{archivedCount}</span>
          </button>}
        </div>
      </div>

      <div className="side-scroll">
        {pinned.length > 0 && (
          <div className="side-group">
            <div className="side-label">置顶画布</div>
            <div className="cards">{pinned.map(renderCard)}</div>
          </div>
        )}
        <div className="side-group">
          <div className="side-label between">{pinned.length > 0 ? '全部画布' : '实验画布'}
            <button type="button" className="tool" aria-label="新建实验画布" onClick={onCreate}><Glyph id="plus" size={14} /></button>
          </div>
          <div className="cards">{unpinned.map(renderCard)}</div>
        </div>
      </div>

      <div className="side-foot">
        <button type="button" className="foot-btn" onClick={() => onOpenModal('docs')}>
          <SvgIcon id="book" size={14} />
          使用文档
        </button>
        <button type="button" className="foot-btn" onClick={() => onOpenModal('settings')}>
          <SvgIcon id="settings" size={14} />
          设置
        </button>
      </div>

      {menu && menuCanvas && (
        <ContextMenu
          canvas={menuCanvas}
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          onRename={() => setRenamingId(menuCanvas.id)}
          onTogglePin={() => onTogglePin(menuCanvas.id)}
          onDuplicate={() => onDuplicate(menuCanvas)}
          onToggleArchive={() => onToggleArchive(menuCanvas.id)}
          onRequestDelete={() => onRequestDelete(menuCanvas.id)}
        />
      )}
    </aside>
  );
}

export interface TopProps {
  canvas: CanvasItem;
  overview: Overview;
  experiment?: Experiment;
  host: 'penguin' | 'browser';
  sidebarCollapsed: boolean;
  refreshing: boolean;
  theme: ThemeMode;
  onCreate: () => void;
  onExpandSidebar: () => void;
  onRenameCanvas: (name: string) => void;
  onRefresh: () => void;
  onOpenBrowser: () => void;
  onCycleTheme: () => void;
  onOpenModal: (modal: ModalId) => void;
}

export function Top({
  canvas,
  overview,
  experiment,
  host,
  sidebarCollapsed,
  refreshing,
  theme,
  onCreate,
  onExpandSidebar,
  onRenameCanvas,
  onRefresh,
  onOpenBrowser,
  onCycleTheme,
  onOpenModal,
}: TopProps): ReactElement {
  const [editing, setEditing] = useState(false);

  const themeIcon = theme === 'dark' ? 'moon' : theme === 'light' ? 'sun' : 'monitor';
  const themeText = theme === 'dark' ? '深色' : theme === 'light' ? '浅色' : '自动';
  const badge = statusLabel(canvas, overview, experiment);

  return (
    <header id="top" className="between">
      <div className="row top-left">
        {sidebarCollapsed && (
          <button
            type="button"
            className="tool"
            title="展开侧边栏"
            aria-label="展开侧边栏"
            onClick={onExpandSidebar}
          >
            <SvgIcon id="sidebar" size={15} />
          </button>
        )}

        <button type="button" className="top-btn" onClick={onCreate}><Glyph id="plus" size={14} />新建实验</button>
        <span className="rule" />
        {editing ? (
          <Rename
            value={canvas.name}
            onCommit={(next) => {
              onRenameCanvas(next);
              setEditing(false);
            }}
            onCancel={() => setEditing(false)}
          />
        ) : (
          <button
            type="button"
            className="top-title"
            title="点击重命名当前画布"
            onClick={() => setEditing(true)}
          >
            <span>{canvas.name}</span>
            <SvgIcon id="edit" size={13} className="top-edit-icon" />
          </button>
        )}

        {experiment && (
          <span className="exp-pill">
            {badge.text} · 第 {canvas.round} 轮
          </span>
        )}
      </div>

      <div className="row top-right">
        {host === 'penguin' && (
          <button type="button" className="top-btn primary-soft" onClick={onOpenBrowser}>
            <SvgIcon id="external" size={14} />
            在浏览器打开
          </button>
        )}

        <button
          type="button"
          className={`top-btn${refreshing ? ' spinning' : ''}`}
          title="刷新实验状态"
          onClick={onRefresh}
          disabled={refreshing}
        >
          <SvgIcon id="refresh" size={14} />
          {refreshing ? '刷新中…' : '刷新'}
        </button>

        <button
          type="button"
          className="top-btn"
          title={`当前主题：${themeText}（点击切换）`}
          onClick={onCycleTheme}
        >
          <SvgIcon id={themeIcon} size={14} />
          {themeText}
        </button>

        <button
          type="button"
          className="tool"
          title="搜索画布 (⌘K)"
          aria-label="搜索画布"
          onClick={() => onOpenModal('search')}
        >
          <SvgIcon id="search" size={14} />
        </button>
      </div>
    </header>
  );
}

export interface OverlayProps {
  modal: ModalId;
  workspace: WorkspaceState;
  overview: Overview;
  host: 'penguin' | 'browser';
  theme: ThemeMode;
  quiet: boolean;
  deleteTargetId: string | null;
  onClose: () => void;
  onSelectCanvas: (id: string) => void;
  onUnarchiveCanvas: (id: string) => void;
  onDeleteCanvas: (id: string) => void;
  onOpenExperiment: (exp: Experiment) => void;
  onOpenNode: (node: NodeId) => void;
  onOpenBrowser: () => void;
  onChangeTheme: (theme: ThemeMode) => void;
  onChangeQuiet: (quiet: boolean) => void;
}

export function Overlay({
  modal,
  workspace,
  overview,
  host,
  theme,
  quiet,
  deleteTargetId,
  onClose,
  onSelectCanvas,
  onUnarchiveCanvas,
  onDeleteCanvas,
  onOpenExperiment,
  onOpenNode,
  onOpenBrowser,
  onChangeTheme,
  onChangeQuiet,
}: OverlayProps): ReactElement | null {
  const [query, setQuery] = useState('');

  useEffect(() => {
    setQuery('');
  }, [modal]);

  if (!modal) return null;

  const archived = workspace.items.filter((c) => c.archived);
  const deleteTarget = deleteTargetId
    ? workspace.items.find((c) => c.id === deleteTargetId)
    : undefined;

  const searchResults = workspace.items.filter((c) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    const exp = resolveExperiment(workspace, overview, c);
    return (
      c.name.toLowerCase().includes(q) ||
      (c.draft.source?.name ?? '').toLowerCase().includes(q) ||
      (c.draft.target?.scope ?? '').toLowerCase().includes(q) ||
      (c.draft.target?.target_id ?? '').toLowerCase().includes(q) ||
      (c.draft.benchmark?.name ?? '').toLowerCase().includes(q) ||
      (exp?.name ?? '').toLowerCase().includes(q)
    );
  });

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <div className="modal-card">
        <div className="modal-head">
          <strong>
            {modal === 'search' && '搜索实验画布'}
            {modal === 'archive' && '已归档画布'}
            {modal === 'history' && '实验记录'}
            {modal === 'connections' && '环境连接概览'}
            {modal === 'docs' && '工作台操作说明'}
            {modal === 'settings' && '显示与主题设置'}
            {modal === 'delete' && '移除画布'}
          </strong>
          <button type="button" className="tool" aria-label="关闭弹窗" onClick={onClose}>
            <SvgIcon id="close" size={15} />
          </button>
        </div>

        <div className="modal-body">
          {modal === 'search' && (
            <>
              <input
                className="modal-input"
                autoFocus
                placeholder="按画布名称、Agent 来源、优化目标或题库搜索…"
                value={query}
                onChange={(ev) => setQuery(ev.target.value)}
              />
              <div className="modal-list">
                {searchResults.length === 0 ? (
                  <div className="modal-empty">没有匹配的画布记录</div>
                ) : (
                  searchResults.map((c) => {
                    const exp = resolveExperiment(workspace, overview, c);
                    const badge = statusLabel(c, overview, exp);
                    return (
                      <button
                        key={c.id}
                        type="button"
                        className="modal-row"
                        onClick={() => {
                          if (c.archived) onUnarchiveCanvas(c.id);
                          onSelectCanvas(c.id);
                          onClose();
                        }}
                      >
                        <div>
                          <strong>{c.name}</strong>
                          <span>
                            {exp
                              ? `${exp.name || '已绑定实验'} · 第 ${c.round} 轮`
                              : c.draft.source?.name ?? '空白草稿'}
                            {c.archived ? ' · 已归档' : ''}
                          </span>
                        </div>
                        <span className="modal-tag">{badge.text}</span>
                      </button>
                    );
                  })
                )}
              </div>
            </>
          )}

          {modal === 'archive' && (
            <div className="modal-list">
              {archived.length === 0 ? (
                <div className="modal-empty">暂无已归档画布</div>
              ) : (
                archived.map((c) => (
                  <div key={c.id} className="modal-row static">
                    <div>
                      <strong>{c.name}</strong>
                      <span>{c.expId ? '已关联实验（仅本地视图）' : '本地草稿'}</span>
                    </div>
                    <div className="row">
                      <button
                        type="button"
                        className="top-btn"
                        onClick={() => {
                          onUnarchiveCanvas(c.id);
                          onSelectCanvas(c.id);
                          onClose();
                        }}
                      >
                        恢复
                      </button>
                      <button
                        type="button"
                        className="top-btn danger"
                        onClick={() => onDeleteCanvas(c.id)}
                      >
                        移除
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {modal === 'history' && (
            <div className="modal-list">
              {overview.experiments.length === 0 ? (
                <div className="modal-empty">暂无历史实验记录</div>
              ) : (
                overview.experiments.map((exp) => {
                  const srcName = overview.sources.find((s) => s.source_id === exp.source_id)?.name;
                  return (
                    <button
                      key={exp.exp_id}
                      type="button"
                      className="modal-row"
                      onClick={() => {
                        onOpenExperiment(exp);
                        onClose();
                      }}
                    >
                      <div>
                        <strong>{exp.name || '实验记录'}</strong>
                        <span>
                          第 {exp.current_round} 轮{srcName ? ` · 来源 ${srcName}` : ''}
                        </span>
                      </div>
                      <span className="modal-tag">{exp.status}</span>
                    </button>
                  );
                })
              )}
            </div>
          )}

          {modal === 'connections' && (
            <div className="modal-sections">
              <div className="modal-section">
                <div className="between">
                  <h4>Agent 来源 ({overview.sources.length})</h4>
                  <div className="row">
                    {host === 'penguin' && (
                      <button
                        type="button"
                        className="top-btn primary-soft"
                        onClick={() => {
                          onOpenBrowser();
                          onClose();
                        }}
                      >
                        <SvgIcon id="external" size={13} />
                        在浏览器打开
                      </button>
                    )}
                    <button
                      type="button"
                      className="top-btn"
                      onClick={() => {
                        onOpenNode('agent');
                        onClose();
                      }}
                    >
                      配置来源
                    </button>
                  </div>
                </div>
                {overview.sources.length === 0 ? (
                  <div className="modal-empty">
                    尚未连接来源，点击画布「连接 Agent」节点或上方「配置来源」即可接入。
                  </div>
                ) : (
                  <div className="modal-list">
                    {overview.sources.map((s) => (
                      <div key={s.source_id} className="modal-row static">
                        <div>
                          <strong>{s.name}</strong>
                          <span>{s.driver}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="modal-section">
                <h4>进化目标 Skill ({overview.targets.length})</h4>
                {overview.targets.length === 0 ? (
                  <div className="modal-empty">暂无已发现目标</div>
                ) : (
                  <div className="modal-list">
                    {overview.targets.map((t) => (
                      <div key={`${t.source_id}:${t.target_id}`} className="modal-row static">
                        <div>
                          <strong>{t.target_id}</strong>
                          <span>
                            {t.scope || 'whole'}
                            {t.version ? ` · v${t.version}` : ''}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="modal-section">
                <h4>题库 ({overview.benchmarks.length})</h4>
                {overview.benchmarks.length === 0 ? (
                  <div className="modal-empty">暂无题库</div>
                ) : (
                  <div className="modal-list">
                    {overview.benchmarks.map((b) => (
                      <div key={b.benchmark_id} className="modal-row static">
                        <div>
                          <strong>{b.name}</strong>
                          <span>
                            {b.diagnostic !== undefined ? `训练集 ${b.diagnostic}` : '已配置题库'}
                            {b.holdout !== undefined ? ` · 测试集 ${b.holdout}` : ''}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {modal === 'docs' && (
            <div className="modal-docs">
              <p>画布按「连接环境 → 准备实验 → 自动进化 → 验证结果」组织 7 个节点，所有节点均可随时点击打开对应面板。</p>
              <ul>
                <li>
                  <strong>多画布隔离：</strong>当前项目下的每个画布独立维护实验配置草稿、轮次、打开面板与缩放平移视角；本地仅记忆画布名称、视角和实验关联，未提交草稿与会话证据不跨刷新保留，复制画布也不会带入会话证据。
                </li>
                <li>
                  <strong>画布操作：</strong>拖拽空白区域平移，滚轮平移，<code>⌘/Ctrl + 滚轮</code> 以光标为中心缩放，双击空白处重置视角。
                </li>
                <li>
                  <strong>快捷键：</strong><code>⌘/Ctrl + K</code> 搜索画布，<code>Esc</code> 关闭当前面板或弹窗。
                </li>
              </ul>
            </div>
          )}

          {modal === 'settings' && (
            <div className="modal-sections">
              <div className="modal-section">
                <h4>界面主题</h4>
                <div className="seg-group">
                  {(
                    [
                      ['auto', '跟随系统'],
                      ['light', '浅色'],
                      ['dark', '深色'],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={`seg-btn${theme === val ? ' active' : ''}`}
                      onClick={() => onChangeTheme(val)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="modal-section">
                <label className="toggle-row">
                  <span>
                    <strong>减弱动态效果</strong>
                    <small>关闭弹性动效与粒子连线动画</small>
                  </span>
                  <input
                    type="checkbox"
                    checked={quiet}
                    onChange={(ev) => onChangeQuiet(ev.target.checked)}
                  />
                </label>
              </div>
            </div>
          )}

          {modal === 'delete' && deleteTarget && (
            <div className="modal-docs">
              <p>
                确定要从本地工作台移除画布 <strong>{deleteTarget.name}</strong> 吗？
                {deleteTarget.expId
                  ? '该画布已关联实验，移除仅清除本地视图与视角状态，不会删除实验数据。'
                  : '移除后该画布当前的配置与视角状态将无法恢复。'}
              </p>
              <div className="modal-actions">
                <button type="button" className="top-btn" onClick={onClose}>
                  取消
                </button>
                <button
                  type="button"
                  className="top-btn danger"
                  onClick={() => {
                    onDeleteCanvas(deleteTarget.id);
                    onClose();
                  }}
                >
                  确认移除
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
