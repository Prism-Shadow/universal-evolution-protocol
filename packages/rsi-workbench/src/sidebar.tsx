import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
} from 'react';
import type { Experiment, NodeId, Overview, Source } from './contract.js';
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
import { driverName, globalSources, needsSourceChangeConfirmation, targetLabel } from './skillCatalog.js';
import { DiscoveryContext } from './discovery.js';
import Guide from './GuideDialog.js';
import type { GuideAction } from './guide.js';

export type ModalId =
  | null
  | 'search'
  | 'archive'
  | 'history'
  | 'connections'
  | 'docs'
  | 'tourDocs'
  | 'guide'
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
        if (ev.nativeEvent.isComposing) {
          // Enter and Escape belong to the input method until it finishes composing.
          ev.stopPropagation();
          return;
        }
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
  onClose: (restoreFocus?: boolean) => void;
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
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    menu.current?.querySelector('button')?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const close = (): void => onClose();
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [onClose]);

  const left = typeof window !== 'undefined' ? Math.min(x, Math.max(12, window.innerWidth - 196)) : x;
  const top = typeof window !== 'undefined' ? Math.min(y, Math.max(12, window.innerHeight - 220)) : y;

  return (
    <div
      ref={menu}
      className="ctx"
      role="menu"
      aria-label={`${canvas.name} 操作菜单`}
      style={{ left, top }}
      onPointerDown={(ev) => ev.stopPropagation()}
      onBlur={(ev) => {
        if (!ev.currentTarget.contains(ev.relatedTarget)) onClose();
      }}
      onKeyDown={(ev) => {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          onClose(true);
          return;
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(ev.key)) return;
        ev.preventDefault();
        const items = Array.from(ev.currentTarget.querySelectorAll('button'));
        const index = items.findIndex(item => item === ev.target);
        const next = ev.key === 'Home' ? 0 : ev.key === 'End' ? items.length - 1 :
          (index + (ev.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[next]?.focus();
      }}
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
  pluginUpdate?: boolean;
  workspace: WorkspaceState;
  activeId: string;
  overview: Overview;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onExpand: () => void;
  onOpenModal: (modal: ModalId) => void;
}

export function CompactRail({
  pluginUpdate,
  workspace,
  activeId,
  overview,
  onSelect,
  onCreate,
  onExpand,
  onOpenModal,
}: CompactRailProps): ReactElement {
  const [peekId, setPeekId] = useState<string | null>(null);
  const discovery = useContext(DiscoveryContext);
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
    <aside id="rail" aria-label="紧凑画布栏" inert={!!discovery?.frame}>
      <div className="rail-head">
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
      </div>

      <div className="rail-top">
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
          const isCurrent = c.id === activeId;
          const running = Boolean((isCurrent && discovery?.frame) || (exp && isRunningStatus(exp.status)));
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
          title="用户手册"
          aria-label="用户手册"
          onClick={() => onOpenModal('docs')}
        >
          <SvgIcon id="book" size={15} />
        </button>
        <button
          type="button"
          className="rail-btn"
          title="新手引导"
          aria-label="新手引导"
          onClick={() => onOpenModal('guide')}
        >
          <SvgIcon id="target" size={15} />
        </button>
        <button
          type="button"
          className="rail-btn"
          title={pluginUpdate ? '设置 · 插件有更新' : '设置'}
          aria-label={pluginUpdate ? '设置 · 插件有更新' : '设置'}
          onClick={() => onOpenModal('settings')}
        >
          <SvgIcon id="settings" size={15} />
          {pluginUpdate && <span className="plugin-update-dot" aria-hidden="true" />}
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
  pluginUpdate?: boolean;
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
  pluginUpdate,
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
  const scanning = !!useContext(DiscoveryContext)?.frame;
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number; trigger: HTMLElement } | null>(null);

  const activeList = useMemo(() => workspace.items.filter((c) => !c.archived), [workspace.items]);
  const archivedCount = workspace.items.length - activeList.length;
  const pinned = useMemo(() => activeList.filter((c) => c.pinned), [activeList]);
  const unpinned = useMemo(() => activeList.filter((c) => !c.pinned), [activeList]);

  const openMenu = (id: string, ev: ReactMouseEvent<HTMLElement>): void => {
    ev.preventDefault();
    ev.stopPropagation();
    const trigger = ev.currentTarget;
    const anchor = trigger.getBoundingClientRect();
    const keyboard = ev.clientX === 0 && ev.clientY === 0;
    setMenu({ id, trigger, x: keyboard ? anchor.left : ev.clientX, y: keyboard ? anchor.bottom : ev.clientY });
  };

  const renderCard = (c: CanvasItem): ReactElement => {
    const exp = resolveExperiment(workspace, overview, c);
    const isCurrent = c.id === activeId;
    const isRenaming = renamingId === c.id;
    const subtitle = exp
      ? `${statusLabel(c, overview, exp).text} · 第 ${c.round} 轮`
      : c.draft.target ? targetLabel(c.draft.target.target_id)
      : c.draft.catalog ? `${c.draft.catalog.skills.length} 个全局 Skill`
      : c.draft.source ? driverName(c.draft.source) : '等待选择';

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
          if (ev.target !== ev.currentTarget) return;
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
            <div className="card-sub truncate" title={subtitle}>{subtitle}</div>
          </div>
          <button
            type="button"
            className="card-more"
            title="画布操作"
            aria-label={`${c.name} 操作菜单`}
            aria-haspopup="menu"
            aria-expanded={menu?.id === c.id}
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
    <aside id="side" aria-label="实验画布侧栏" inert={scanning}>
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
          用户手册
        </button>
        <button type="button" className="foot-btn" onClick={() => onOpenModal('guide')}>
          <SvgIcon id="target" size={14} />
          新手引导
        </button>
        <button type="button" className="foot-btn" onClick={() => onOpenModal('settings')}>
          <SvgIcon id="settings" size={14} />
          设置
          {pluginUpdate && <span className="plugin-update-dot" role="img" aria-label="插件有更新" />}
        </button>
      </div>

      {menu && menuCanvas && (
        <ContextMenu
          canvas={menuCanvas}
          x={menu.x}
          y={menu.y}
          onClose={(restoreFocus) => {
            setMenu(null);
            if (restoreFocus) menu.trigger.focus();
          }}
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
  const scanning = !!useContext(DiscoveryContext)?.frame;
  const [editing, setEditing] = useState(false);

  const themeIcon = theme === 'dark' ? 'moon' : theme === 'light' ? 'sun' : 'monitor';
  const themeText = theme === 'dark' ? '深色' : theme === 'light' ? '浅色' : '自动';
  const badge = statusLabel(canvas, overview, experiment);

  return (
    <header id="top" className="between" inert={scanning}>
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

        <button type="button" className="top-btn" title="新建实验" onClick={onCreate}><Glyph id="plus" size={14} />新建实验</button>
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
          <button type="button" className="top-btn primary-soft" title="在浏览器打开" onClick={onOpenBrowser}>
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
  pluginUpdates?: ReactElement;
  modal: ModalId;
  workspace: WorkspaceState;
  overview: Overview;
  theme: ThemeMode;
  quiet: boolean;
  systemQuiet?: boolean;
  deleteTargetId: string | null;
  onClose: () => void;
  onSelectCanvas: (id: string) => void;
  onUnarchiveCanvas: (id: string) => void;
  onRequestDelete: (id: string) => void;
  onDeleteCanvas: (id: string) => void;
  onOpenExperiment: (exp: Experiment) => void;
  onOpenNode: (node: NodeId) => void;
  onChangeTheme: (theme: ThemeMode) => void;
  onChangeQuiet: (quiet: boolean) => void;
  activeSourceId?: string;
  onSelectSource?: (source: Source) => void;
  onStartGuide?: (action: GuideAction) => void;
  onShowTour?: (index?: number) => void;
  localConnection?: ReactElement;
}

export function Overlay({
  pluginUpdates,
  modal,
  workspace,
  overview,
  theme,
  quiet,
  systemQuiet,
  deleteTargetId,
  onClose,
  onSelectCanvas,
  onUnarchiveCanvas,
  onRequestDelete,
  onDeleteCanvas,
  onOpenExperiment,
  onOpenNode,
  onChangeTheme,
  onChangeQuiet,
  activeSourceId,
  onSelectSource,
  onStartGuide,
  onShowTour,
  localConnection,
}: OverlayProps): ReactElement | null {
  const [query, setQuery] = useState('');
  const [pendingSourceId, setPendingSourceId] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el) return;
    setQuery('');
    setPendingSourceId(undefined);
    el.showModal();
    el.querySelector<HTMLInputElement>('.modal-input')?.focus();
    return () => el.close();
  }, [modal]);

  if (!modal || modal === 'guide') return null;

  const archived = workspace.items.filter((c) => c.archived);
  const activeCanvas =
    workspace.items.find((c) => c.id === workspace.currentId && !c.archived) ??
    workspace.items.find((c) => !c.archived) ??
    workspace.items[0];
  if (modal === 'docs' || modal === 'tourDocs') {
    return (
      <dialog
        ref={dialog}
        className="guide-page"
        aria-labelledby="guide-heading"
        onCancel={ev => { ev.preventDefault(); onClose(); }}
      >
        <Guide
          returnToTour={modal === 'tourDocs'}
          localConnection={localConnection}
          draft={activeCanvas?.draft ?? {}}
          overview={overview}
          experiment={activeCanvas && resolveExperiment(workspace, overview, activeCanvas)}
          round={activeCanvas?.round}
          onStart={onStartGuide ?? onClose}
          onShowTour={onShowTour}
          onClose={onClose}
        />
      </dialog>
    );
  }
  const deleteTarget = deleteTargetId
    ? workspace.items.find((c) => c.id === deleteTargetId)
    : undefined;

  const searchResults = workspace.items.filter((c) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    const exp = resolveExperiment(workspace, overview, c);
    const targetId = exp?.target_id ?? c.draft.target?.target_id;
    return (
      c.name.toLowerCase().includes(q) ||
      (c.draft.source?.name ?? '').toLowerCase().includes(q) ||
      (c.draft.source && driverName(c.draft.source).toLowerCase().includes(q)) ||
      (c.draft.target?.scope ?? '').toLowerCase().includes(q) ||
      (targetId && [targetId, targetLabel(targetId)].some(name => name.toLowerCase().includes(q))) ||
      (c.draft.benchmark?.name ?? '').toLowerCase().includes(q) ||
      (exp?.name ?? '').toLowerCase().includes(q)
    );
  });

  return (
    <dialog
      ref={dialog}
      className="modal-backdrop"
      aria-labelledby="overlay-title"
      onCancel={ev => { ev.preventDefault(); onClose(); }}
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <div className="modal-card">
        <div className="modal-head">
          <strong id="overlay-title">
            {modal === 'search' && '搜索实验画布'}
            {modal === 'archive' && '已归档画布'}
            {modal === 'history' && '实验记录'}
            {modal === 'connections' && '环境连接概览'}
            {modal === 'settings' && '设置'}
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
                aria-label="搜索实验画布"
                placeholder="搜索画布、Agent、Skill 或题库"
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
                    const targetId = exp?.target_id ?? c.draft.target?.target_id;
                    const target = targetId ? targetLabel(targetId) : undefined;
                    const source = c.draft.source ? driverName(c.draft.source) : undefined;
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
                            {[target !== c.name && target, source, exp && `第 ${c.round} 轮`]
                              .filter(Boolean).join(' · ') || '空白草稿'}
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
                        onClick={() => onRequestDelete(c.id)}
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
                  const src = overview.sources.find((s) => s.source_id === exp.source_id);
                  const srcName = src ? driverName(src) : undefined;
                  const bound = workspace.items.find(item => item.expId === exp.exp_id);
                  const target = exp.target_id ? targetLabel(exp.target_id) : exp.name;
                  const name = bound?.name || target || '实验记录';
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
                        <strong>{name}</strong>
                        <span>
                          {[target !== name && target, srcName, `第 ${exp.current_round} 轮`].filter(Boolean).join(' · ')}
                        </span>
                      </div>
                      <span className="modal-tag">{statusLabel({ draft: bound?.draft ?? {}, round: exp.current_round }, overview, exp).text}</span>
                    </button>
                  );
                })
              )}
            </div>
          )}

          {modal === 'connections' && (localConnection ?? (
            <div className="modal-sections">
              <div className="modal-section">
                <div className="between">
                  <h4>Agent 来源 ({overview.sources.length})</h4>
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
                {overview.sources.length === 0 ? (
                  <div className="modal-empty">
                    尚未连接 Agent，请先配置来源。
                  </div>
                ) : (
                  <div className="modal-list">
                    {overview.sources.map((s) => {
                      const isActive = s.source_id === activeSourceId;
                      const canConnect = Boolean(onSelectSource) && globalSources(overview).some((g) => g.source_id === s.source_id);
                      const needsConfirmation = activeCanvas && needsSourceChangeConfirmation(activeCanvas.draft, s);
                      const connect = () => {
                        onSelectSource?.(s);
                        onClose();
                      };
                      if (canConnect && needsConfirmation && pendingSourceId === s.source_id) {
                        return (
                          <div key={s.source_id} className="modal-docs" role="group" aria-label="确认切换来源">
                            <strong>切换到 {driverName(s)}？</strong>
                            <p>切换来源会清除优化目标、会话选择和关联证据。已保存的快照和题库仍会保留。</p>
                            <div className="modal-actions">
                              <button type="button" autoFocus className="top-btn" onClick={() => setPendingSourceId(undefined)}>取消</button>
                              <button type="button" className="top-btn primary-soft" onClick={connect}>确认切换</button>
                            </div>
                          </div>
                        );
                      }
                      return (
                        <div key={s.source_id} className="modal-row static">
                          <div>
                            <strong>{driverName(s)}</strong>
                            <span>
                              {[s.global_skills ? '全局 Skills' : s.name, isActive && '当前已选择']
                                .filter(Boolean)
                                .join(' · ')}
                            </span>
                          </div>
                          {canConnect && (
                            <button
                              type="button"
                              className="top-btn"
                              aria-pressed={isActive}
                              onClick={() => needsConfirmation ? setPendingSourceId(s.source_id) : connect()}
                            >
                              {isActive ? '已选择' : '查看来源'}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <details className="modal-section">
                <summary>已同步目标 · {overview.targets.length}</summary>
                {overview.targets.length === 0 ? (
                  <div className="modal-empty">暂无已发现目标</div>
                ) : (
                  <div className="modal-list">
                    {overview.targets.map((t) => (
                      <div key={JSON.stringify([t.source_id,t.scope,t.target_id])} className="modal-row static">
                        <div>
                          <strong>{t.target_id.replace(/^skill:/,'')}</strong>
                          <span>
                            {t.scope === 'default' ? '全局' : t.scope} · {t.source_id}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </details>

              <details className="modal-section">
                <summary>已有题库 · {overview.benchmarks.length}</summary>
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
              </details>
            </div>
          ))}

          {modal === 'settings' && (
            <div className="modal-sections">
              {pluginUpdates}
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
                      aria-pressed={theme === val}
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
                    <small>{systemQuiet ? '系统已开启减弱动态效果，工作台跟随系统。' : '关闭弹性动效与粒子连线动画'}</small>
                  </span>
                  <input
                    type="checkbox"
                    checked={quiet}
                    disabled={systemQuiet}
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
                  ? '将移除本地草稿和视角设置。实验记录、会话快照和题库会保留，可从「运行记录」重新打开实验。'
                  : '移除后无法恢复本实验的草稿。共享会话快照和题库仍会保留。'}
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
    </dialog>
  );
}
