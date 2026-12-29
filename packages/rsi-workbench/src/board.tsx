import { Transfer, type StepSignal } from './stepMotion';
import { RunContext, TrialMeter, useApplicationAccess } from './RunMonitor';
import {
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from 'react';
import type { Experiment, NodeId, Overview } from './contract.js';
import {
  NODE_ART_ID,
  NODE_LABELS,
  NODE_ORDER,
  PHASES,
  clampCameraMove,
  computeCameraFit,
  computeNodeHeights,
  computeWires,
  tallLayout,
  wideLayout,
  type NodeVisualMode,
  type WireLiveState,
} from './canvasGeometry.js';
import { Spring, animateNode, wakeLoop } from './canvasPhysics.js';
import {
  computeNodeContent,
  computeNodeStates,
  computeWireLiveState,
  isPausedStatus,
  isRunningStatus,
  motorStageFromStatus,
  resolveSource,
  stageIndex,
  statusLabel,
  type CameraState,
  type CanvasItem,
} from './canvasState.js';
import { Art, Glyph, SvgIcon } from './boardIcons.js';
import { Engine } from './boardMotor.js';
import { DiscoveryContext, scanText, type ScanFrame } from './discovery.js';
import { ScanField } from './ScanField.js';

// Tween only toward observed counts. The response controls completion.
function ScanReadout({ scan, quiet }: { scan: ScanFrame; quiet: boolean }) {
  const value = scan.progress?.completed;
  const [shown, setShown] = useState(0);
  const previous = useRef(0);
  useEffect(() => {
    if (quiet || !value || scan.count !== undefined) return;
    const from = previous.current;
    const duration = from === 0 ? 640 : 170;
    const started = performance.now();
    let raf: number;
    const update = (now: number) => {
      const t = Math.max(0, Math.min(1, (now - started) / duration));
      previous.current = from + Math.round((value - from) * (1 - (1 - t) ** 2));
      setShown(previous.current);
      if (t < 1) raf = requestAnimationFrame(update);
    };
    raf = requestAnimationFrame(update);
    return () => cancelAnimationFrame(raf);
  }, [value, quiet, scan.count]);
  if (quiet || scan.count !== undefined || !value) return <span>{scanText(scan)}</span>;
  if (scan.node === 'sessions') return <span>已读取 {shown} 条会话</span>;
  return <span>扫描 Skill · {shown} / {scan.progress?.total}</span>;
}

function useBoardState(canvas: CanvasItem, overview: Overview, experiment?: Experiment) {
  const discovery = useContext(DiscoveryContext);
  const scan = discovery?.canvasId === canvas.id ? discovery.frame : null;
  const states = computeNodeStates(canvas, overview, experiment);
  const mayReview = useApplicationAccess(canvas.draft, experiment, canvas.round);
  if (!mayReview) states.delivery = 'locked';
  const live = computeWireLiveState(canvas, states, experiment);
  const badge = statusLabel(canvas, overview, experiment);
  if (scan) {
    // Keep discovery separate from selection, evidence and experiment progress.
    states[scan.node] = scan.count === undefined ? 'seeking' : 'found';
    if (scan.target !== scan.node && states[scan.target] === 'current') states[scan.target] = 'available';
    if (scan.node === 'skill') live.get = true;
    if (scan.target === 'sessions' && scan.node === 'sessions') live.collect = true;
    if (scan.target === 'bench' && scan.node === 'bench') {
      states.sessions = 'complete';
      live.samples = true;
    }
    badge.text = scan.target === 'agent' || scan.target === 'adapter' ? scanText(scan)
      : scan.target === 'bench' ? (scan.count === undefined ? '生成题库中' : '题库已生成')
      : scan.count === undefined ? '扫描中' : '扫描完成';
    badge.tone = scan.count === undefined ? 'live' : 'ok';
  }
  return { states, live, badge, scan };
}

interface WiresProps {
  returning?:boolean;
  scoring?: boolean;
  live: WireLiveState;
  portrait?: boolean;
  heights: Record<NodeId, number>;
  mini?: boolean;
  squash?: number;
  hoveredNode?: NodeId | null;
  scan?: ScanFrame | null;
}

function Wires({
  returning,
  scoring = false,
  live,
  portrait = false,
  heights,
  mini = false,
  squash = 1,
  hoveredNode = null,
  scan,
}: WiresProps): ReactElement {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const pulse = !scan ? null
    : scan.target === 'bench' ? (scan.count !== undefined ? 'benchmark' : 'samples')
    : scan.target === 'sessions' ? 'collect'
    : scan.node === 'agent' ? null : scan.node === 'adapter' ? 'source' : 'get';

  const normalizedHeights = useMemo(() => {
    const out = {} as Record<NodeId, number>;
    for (const id of NODE_ORDER) {
      out[id] = heights[id] / squash;
    }
    return out;
  }, [heights, squash]);

  const wires = useMemo(
    () => computeWires(live, portrait, normalizedHeights, mini, !!heights.engine && !mini && scoring),
    [live, portrait, normalizedHeights, mini, scoring],
  );

  useLayoutEffect(() => {
    if (mini) return;
    const svg = svgRef.current;
    if (!svg) return;
    svg.querySelectorAll<SVGCircleElement>('[data-port]').forEach((dot) => {
      const edgeId = dot.dataset.port;
      if (!edgeId) return;
      const wire = svg.querySelector<SVGPathElement>(`[data-edge="${edgeId}"] .wire`);
      if (!wire || typeof wire.getPointAtLength !== 'function' || typeof wire.getTotalLength !== 'function') {
        return;
      }
      const len = wire.getTotalLength();
      const pos = wire.getPointAtLength(dot.dataset.side === 'from' ? 0 : len);
      dot.setAttribute('cx', String(pos.x));
      dot.setAttribute('cy', String(pos.y));
    });
  }, [wires, mini]);

  return (
    <svg
      ref={svgRef}
      aria-hidden="true"
      className={`connections${live.working ? ' working' : ''}`}
      viewBox={portrait ? '0 0 420 800' : '0 0 1360 576'}
      preserveAspectRatio="none"
    >
      {wires.map((wire) => {
        const related = hoveredNode !== null && (wire.from === hoveredNode || wire.to === hoveredNode);
        const edgeClass = [
          'edge',
          related ? 'related' : '',
          wire.id === pulse ? 'scanning' : '',
        ]
          .filter(Boolean)
          .join(' ');
        return (
          <g
            key={wire.id}
            className={edgeClass}
            aria-hidden="true"
            data-edge={wire.id}
            data-from={wire.from}
            data-to={wire.to}
          >
            <title>{wire.description}</title>
            <path className={`wire ${wire.live ? 'live' : 'waiting'}`} d={wire.d} />
            {wire.live && (
              <path
                className={`wire flow${wire.flowTone ? ` ${wire.flowTone}` : ''}`}
                d={wire.d}
              />
            )}
            {!mini && wire.id === pulse && (
              <g key={scan?.node} className="scan-pulse">
                <path pathLength="100" d={wire.d} />
                <path pathLength="100" d={wire.d} />
              </g>
            )}
            <path
              className="tipArrow"
              transform={`translate(${wire.arrowX} ${wire.arrowY}) rotate(${wire.angle})`}
              d="M-3.4 -4L1.5 0L-3.4 4"
            />
            <path className="hit" d={wire.d} />
            {wire.pill && (
              <g className="edge-pill" transform={`translate(${wire.pill.tx} ${wire.pill.ty})`}>
                <rect
                  className="edge-pill-rect"
                  x={-wire.pill.width / 2}
                  y="-9.5"
                  width={wire.pill.width}
                  height="19"
                />
                <text className={`edge-pill-text${wire.pill.tone ? ` ${wire.pill.tone}` : ''}`}>
                  {wire.pill.text}
                </text>
              </g>
            )}
          </g>
        );
      })}
      {!mini &&
        wires.flatMap((wire) =>
          (['from', 'to'] as const).map((side) => (
            <circle
              key={`${wire.id}-${side}`}
              data-port={wire.id}
              data-side={side}
              className="socket"
              r="3.5"
            >
              <title>{wire.description}</title>
            </circle>
          )),
        )}
      {returning && wires.filter(w=>w.id==='deliver').map(w=><Transfer key={w.id} d={w.d}/>)}
    </svg>
  );
}

export interface ThumbnailProps {
  canvas: CanvasItem;
  overview: Overview;
  experiment?: Experiment;
}

export const Thumbnail = memo(function Thumbnail({
  canvas,
  overview,
  experiment,
}: ThumbnailProps): ReactElement {
  const { states, live, badge, scan } = useBoardState(canvas, overview, experiment);
  const heights = computeNodeHeights(states, false, true);
  const running = Boolean(experiment && isRunningStatus(experiment.status));
  const showStatus = Boolean(experiment) || badge.tone !== 'idle';

  return (
    <div className="mini" aria-hidden="true">
      <div className="mini-board">
        <Wires live={live} heights={heights} scan={scan} mini />
        {NODE_ORDER.map((id) => {
          const [x, y, w] = wideLayout[id];
          const cls = [
            'mini-card',
            states[id],
            running && id === 'engine' ? 'anim' : '',
          ]
            .filter(Boolean)
            .join(' ');
          return (
            <span
              key={id}
              className={cls}
              style={{
                left: `${x / 13.6}%`,
                top: `${y / 5.76}%`,
                width: `${w / 13.6}%`,
                height: `${heights[id] / 5.76}%`,
              }}
            >
              <Glyph id={NODE_ART_ID[id]} size={12} />
            </span>
          );
        })}
      </div>
      {showStatus && (
        <span className={`mini-status${running || scan ? ' running' : ''}`}>
          {badge.tone === 'ok' ? (
            <SvgIcon id="check" size={11} />
          ) : (
            <i className={`led ${badge.tone === 'bad' ? 'bad' : badge.tone === 'live' ? 'live' : 'on'}`} />
          )}
          {badge.text}
        </span>
      )}
    </div>
  );
});

interface CanvasNodeProps {
  scan: ScanFrame | null;
  canvas: CanvasItem;
  overview: Overview;
  experiment?: Experiment;
  id: NodeId;
  mode: NodeVisualMode;
  box: readonly [number, number, number];
  height: number;
  open: (node: NodeId, action?: boolean) => void;
  quiet: boolean;
  hovered: boolean;
  onHover: (id: NodeId | null) => void;
}

function CanvasNode({
  scan,
  canvas,
  overview,
  experiment,
  id,
  mode,
  box,
  height,
  open,
  quiet,
  hovered,
  onHover,
}: CanvasNodeProps): ReactElement {
  const [x, y, w] = box;
  const nodeRef = useRef<HTMLDivElement | HTMLButtonElement | null>(null);

  useLayoutEffect(() => {
    const el = nodeRef.current;
    if (!quiet && el && ['current', 'complete', 'seeking', 'found'].includes(mode)) {
      animateNode(id, el, { scale: 1, liftY: 0, impulse: mode === 'complete' || mode === 'seeking' ? 1.85 : 0.88, stiffness: 400, damping: 22 });
    }
  }, [mode, quiet, id]);

  const content = computeNodeContent(canvas, overview, id, experiment);
  const locked = mode === 'locked';
  if (id === 'delivery' && locked && experiment && canvas.draft.planRef) content.detail = '等待通过门禁并核验证明';
  const primary = mode === 'current';
  const failed = mode === 'fault';
  const artId = NODE_ART_ID[id];

  const spring = (el: HTMLElement, cfg: Parameters<typeof animateNode>[2]): void => {
    if (!quiet && !locked) {
      animateNode(id, el, cfg);
    }
  };

  const className = [
    'node',
    'node-demo',
    mode,
    locked ? 'empty' : '',
    failed ? 'fault' : '',
    hovered ? 'is-hovered' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const sourceName = id === 'agent' ? resolveSource(canvas, overview, experiment)?.name : undefined;
  const commonHandlers = {
    className,
    'data-node': id,
    style: { left: x, top: y, width: w, height },
    title: locked ? content.detail : sourceName ?? `${content.title} · ${content.detail}`,
    onPointerEnter: (ev: ReactPointerEvent<HTMLElement>) => {
      if (locked) return;
      onHover(id);
      spring(ev.currentTarget, {
        scale: 1.016,
        liftY: -2.5,
        impulse: 0.4,
        stiffness: 460,
        damping: 19,
      });
    },
    onPointerLeave: (ev: ReactPointerEvent<HTMLElement>) => {
      onHover(null);
      spring(ev.currentTarget, { scale: 1, liftY: 0, stiffness: 400, damping: 22 });
    },
    onPointerDown: (ev: ReactPointerEvent<HTMLElement>) =>
      spring(ev.currentTarget, { scale: 0.97, liftY: 0.5, stiffness: 580, damping: 26 }),
    onPointerUp: (ev: ReactPointerEvent<HTMLElement>) =>
      spring(ev.currentTarget, { scale: 1.012, liftY: -2, impulse: 0.95, stiffness: 480, damping: 18 }),
  };

  if (id === 'engine') {
    const running = Boolean(experiment && isRunningStatus(experiment.status));
    const paused = Boolean(experiment && isPausedStatus(experiment.status));
    const working = running || paused;
    const stage = working && experiment ? motorStageFromStatus(experiment.status) : null;

    const engineHead = (
      <div className="engine-head">
        <Engine compact stage={stage} moving={running && !quiet} quiet={quiet} />
        <div className="engine-label">
          <strong>{content.title}</strong>
          <span>{content.detail}</span>
        </div>
        {locked ? (
          <SvgIcon id="lock" className="engine-lock" size={14} />
        ) : failed ? (
          <SvgIcon id="alert" className="engine-lock" size={15} />
        ) : !primary ? (
          <SvgIcon id="check" size={15} />
        ) : null}
      </div>
    );

    const hasCta = primary || failed;
    const engineClass = `${className} engine-node${working ? ' processing' : ''}`;

    if (hasCta) {
      return (
        <div
          ref={(el) => {
            nodeRef.current = el;
          }}
          role="button"
          tabIndex={0}
          aria-label={`${content.title} · ${content.detail} · ${content.action}`}
          {...commonHandlers}
          className={engineClass}
          onClick={() => open(id)}
          onKeyDown={(ev: ReactKeyboardEvent<HTMLDivElement>) => {
            if (ev.target === ev.currentTarget && (ev.key === 'Enter' || ev.key === ' ')) {
              ev.preventDefault();
              open(id);
            }
          }}
        >
          {engineHead}
          <button
            type="button"
            className="primary"
            onClick={(ev) => {
              ev.stopPropagation();
              open(id);
            }}
          >
            {content.action}
          </button>
        </div>
      );
    }

    return (
      <button
        ref={(el) => {
          nodeRef.current = el;
        }}
        type="button"
        aria-label={`${content.title} · ${content.detail}`}
        {...commonHandlers}
        className={engineClass}
        disabled={locked}
        onClick={() => open(id)}
      >
        {engineHead}
      </button>
    );
  }

  if (scan?.node === id) {
    const title = NODE_LABELS[id];
    return (
      <div {...commonHandlers} ref={el => { nodeRef.current = el; }} title={undefined}>
        <div className="n-head">
          <Art id={artId} />
          <div className="n-titles"><div className="n-name">{title}</div></div>
          {mode === 'seeking' ? (
            <span aria-hidden="true" className="scan-symbol"><SvgIcon id="scan" size={15} /></span>
          ) : <SvgIcon id="check" size={17} />}
        </div>
        <div className="detail-text scan-readout"><ScanReadout key={scan.node} scan={scan} quiet={quiet} /></div>
      </div>
    );
  }

  const detail = content.detail;
  const head = (
    <div className="n-head">
      <Art id={artId} />
      <div className="n-titles">
        <div className="n-name">{content.title}</div>
      </div>
      {locked ? (
        <SvgIcon id="lock" size={16} />
      ) : failed ? (
        <SvgIcon id="alert" size={17} />
      ) : mode === 'complete' && id !== 'agent' ? (
        <SvgIcon id="check" size={17} />
      ) : !primary ? (
        <SvgIcon id="chevronRight" size={16} />
      ) : null}
    </div>
  );

  const hasCta = (primary || failed) && Boolean(content.action);

  if (hasCta) {
    return (
      <div
        ref={(el) => {
          nodeRef.current = el;
        }}
        role="button"
        tabIndex={0}
        aria-label={`${content.title} · ${content.detail} · ${content.action}`}
        {...commonHandlers}
        onClick={() => open(id)}
        onKeyDown={(ev: ReactKeyboardEvent<HTMLDivElement>) => {
          if (ev.target === ev.currentTarget && (ev.key === 'Enter' || ev.key === ' ')) {
            ev.preventDefault();
            open(id);
          }
        }}
      >
        {head}
        <div className="detail-text">{detail}</div>
        <button
          type="button"
          className="primary"
          onClick={(ev) => {
            ev.stopPropagation();
            open(id, true);
          }}
        >
          {content.action}
        </button>
      </div>
    );
  }

  return (
    <button
      ref={(el) => {
        nodeRef.current = el;
      }}
      type="button"
      disabled={locked}
      aria-label={locked || content.title === NODE_LABELS[id]
        ? `${NODE_LABELS[id]} · ${detail}` : `${NODE_LABELS[id]} · ${content.title} · ${detail}`}
      {...commonHandlers}
      onClick={() => open(id)}
    >
      {head}
      <div className="detail-text">{detail}</div>
    </button>
  );
}

export interface BoardProps {
  touring?: boolean;
  canvas: CanvasItem;
  overview: Overview;
  experiment?: Experiment;
  signal?: StepSignal;
  onCameraChange: (camera: CameraState) => void;
  open: (node: NodeId, action?: boolean) => void;
  quiet: boolean;
}

interface CameraRig {
  x: Spring;
  y: Spring;
  z: Spring;
  portrait: boolean;
  step?: (dt: number) => boolean;
}

export function Board({
  touring,
  canvas,
  overview,
  experiment,
  onCameraChange,
  signal,
  open,
  quiet,
}: BoardProps): ReactElement {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const boardRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number; pending?: CameraState } | null>(null);
  useLayoutEffect(() => {
    dragRef.current = null;
    viewportRef.current?.classList.remove('panning');
    const viewport = viewportRef.current;
    if (viewport && !quiet && typeof viewport.animate === 'function') {
      const animation = viewport.animate([{ opacity: .45, scale: 1.02 }, { opacity: 1, scale: 1 }], {
        duration: 235, easing: 'cubic-bezier(.22,.8,.27,1)',
      });
      return () => animation.cancel();
    }
    return undefined;
  }, [canvas.id, quiet]);
  const cameraRigRef = useRef<CameraRig | null>(null);
  const latestRef = useRef({ canvas, onCameraChange });
  latestRef.current = { canvas, onCameraChange };

  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [hoveredNode, setHoveredNode] = useState<NodeId | null>(null);
  // A scanning card replaces the hovered element before pointerleave can fire.
  useLayoutEffect(() => { setHoveredNode(null); }, [canvas.id, canvas.openNode]);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const resize = (): void => {
      const w = el.clientWidth || 1080;
      const h = el.clientHeight || 620;
      setSize((old) => (old.w === w && old.h === h ? old : { w, h }));
    };
    resize();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(resize);
      observer.observe(el);
    }
    document.addEventListener('visibilitychange', resize);
    window.addEventListener('pageshow', resize);
    return () => {
      observer?.disconnect();
      document.removeEventListener('visibilitychange', resize);
      window.removeEventListener('pageshow', resize);
    };
  }, []);

  const { portrait, short, boardW, boardH, fit } = computeCameraFit(
    size.w || 1080,
    size.h || 620,
    !!experiment,
  );
  const squash = short ? boardH / 800 : 1;
  // Fit the entire tour without overwriting a saved pan or zoom.
  const cam = touring || signal ? { x: 0, y: 0, zoom: 1 } : canvas.camera;
  const zoom = fit * cam.zoom;
  const { states, live, badge, scan } = useBoardState(canvas, overview, experiment);
  const heights = computeNodeHeights(states, portrait, false, short);

  const tx = (size.w - boardW * zoom) / 2 + cam.x * size.w;
  const ty = (size.h - boardH * zoom) / 2 + cam.y * size.h;

  useLayoutEffect(() => {
    if (!size.w) return;
    const el = boardRef.current;
    if (!el) return;
    if (!cameraRigRef.current) {
      cameraRigRef.current = {
        x: new Spring(tx, { stiffness: 310, damping: 26, precision: 0.05 }),
        y: new Spring(ty, { stiffness: 310, damping: 26, precision: 0.05 }),
        z: new Spring(zoom, { stiffness: 330, damping: 25, precision: 0.0005 }),
        portrait,
      };
    }
    const rig = cameraRigRef.current;
    const paint = (): void => {
      el.style.transform = `translate3d(${rig.x.value}px,${rig.y.value}px,0) scale(${rig.z.value})`;
    };
    const step = (dt: number): boolean => {
      if (!el.isConnected) return false;
      const a = rig.x.step(dt);
      const b = rig.y.step(dt);
      const d = rig.z.step(dt);
      paint();
      return a || b || d;
    };
    const snap = touring || Boolean(dragRef.current) || quiet || rig.portrait !== portrait;
    if (snap) {
      rig.x.snap(tx);
      rig.y.snap(ty);
      rig.z.snap(zoom);
    } else {
      rig.x.set(tx);
      rig.y.set(ty);
      rig.z.set(zoom);
    }
    rig.portrait = portrait;
    paint();
    if (!snap) {
      if (!rig.step) rig.step = step;
      wakeLoop(rig.step);
    }
  }, [tx, ty, zoom, touring, quiet, portrait, size.w, canvas.id]);

  function move(nextX: number, nextY: number, nextZoom = latestRef.current.canvas.camera.zoom): void {
    const clamped = clampCameraMove(
      nextX,
      nextY,
      nextZoom,
      fit,
      boardW,
      boardH,
      size.w || 1080,
      size.h || 620,
    );
    const drag = dragRef.current;
    const rig = cameraRigRef.current;
    if (drag && rig && boardRef.current) {
      drag.pending = clamped;
      const scale = clamped.zoom * fit;
      rig.x.snap((size.w - boardW * scale) / 2 + clamped.x * size.w);
      rig.y.snap((size.h - boardH * scale) / 2 + clamped.y * size.h);
      rig.z.snap(scale);
      boardRef.current.style.transform = `translate3d(${rig.x.value}px,${rig.y.value}px,0) scale(${scale})`;
      return;
    }
    latestRef.current.onCameraChange(clamped);
  }

  function magnify(factor: number, dx = 0, dy = 0): void {
    const v = latestRef.current.canvas.camera;
    const z = Math.min(2.5, Math.max(0.55, v.zoom * factor));
    move(dx + ((v.x - dx) * z) / v.zoom, dy + ((v.y - dy) * z) / v.zoom, z);
  }

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const wheel = (ev: WheelEvent): void => {
      ev.preventDefault();
      if (dragRef.current) return;
      const r = el.getBoundingClientRect();
      const v = latestRef.current.canvas.camera;
      if (ev.ctrlKey || ev.metaKey) {
        magnify(
          ev.deltaY > 0 ? 0.93 : 1.08,
          (ev.clientX - r.left) / Math.max(1, r.width) - 0.5,
          (ev.clientY - r.top) / Math.max(1, r.height) - 0.5,
        );
      } else {
        move(
          v.x - ev.deltaX / Math.max(1, r.width),
          v.y - ev.deltaY / Math.max(1, r.height),
          v.zoom,
        );
      }
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  });

  function handlePointerDown(ev: ReactPointerEvent<HTMLDivElement>): void {
    const target = ev.target as HTMLElement | null;
    if (!ev.isPrimary || ev.button !== 0 || target?.closest('.node,button')) return;
    if (typeof ev.currentTarget.setPointerCapture === 'function') {
      ev.currentTarget.setPointerCapture(ev.pointerId);
    }
    dragRef.current = { x: ev.clientX, y: ev.clientY, ox: cam.x, oy: cam.y };
    ev.currentTarget.classList.add('panning');
  }

  function handlePointerMove(ev: ReactPointerEvent<HTMLDivElement>): void {
    const d = dragRef.current;
    if (!ev.isPrimary || !d) return;
    move(d.ox + (ev.clientX - d.x) / Math.max(1, size.w), d.oy + (ev.clientY - d.y) / Math.max(1, size.h));
  }

  function handlePointerEnd(ev: ReactPointerEvent<HTMLDivElement>): void {
    if (!ev.isPrimary) return;
    const pending = dragRef.current?.pending;
    dragRef.current = null;
    if (pending) latestRef.current.onCameraChange(pending);
    ev.currentTarget.classList.remove('panning');
  }

  const reset = (): void => {
    onCameraChange({ x: 0, y: 0, zoom: 1 });
  };

  const currentStage = stageIndex(canvas, overview, experiment);
  const enginePulse = useContext(RunContext)?.enginePulse;
  const wave = scan?.node === 'agent' || scan?.node === 'adapter' ? scan
    : !scan && enginePulse ? {node:'engine' as const} : undefined;
  const layout = portrait ? tallLayout : wideLayout;
  const running = Boolean(experiment && isRunningStatus(experiment.status));

  const boardClass = [
    portrait ? 'tall' : 'wide',
    fit < 0.86 ? 'small' : '',
    short ? 'compact-board' : '',
    fit < 0.67 ? 'tighter' : '',
    scan ? 'discovering' : hoveredNode ? 'focusing' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <>
      <div id="canvasHead" className="between">
        <div className="row">
          <h1>实验画布</h1>
          <span className="rule" />
          <span id="status" role="status">
            <i
              className={`led ${
                badge.tone === 'bad'
                  ? 'bad'
                  : running || badge.tone === 'live'
                    ? 'live'
                    : badge.tone === 'ok'
                      ? 'on'
                      : ''
              }`}
            />
            {badge.text}
            {experiment ? ` · 第 ${canvas.round} 轮` : ''}
          </span>
        </div>
        <div className="phases">
          {PHASES.map((label, i) => (
            <span
              key={label}
              aria-current={currentStage === i ? 'step' : undefined}
              className={currentStage > i ? 'past' : ''}
            >
              {currentStage > i ? <SvgIcon id="check" size={12} /> : null}
              {label}
            </span>
          ))}
        </div>
      </div>

      {wave && !quiet && size.w > 0 && (
        <ScanField key={wave.node} frame={wave} camera={cameraRigRef} viewport={viewportRef} portrait={portrait} squash={squash} />
      )}
      <div
        ref={viewportRef}
        id="viewport"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onLostPointerCapture={handlePointerEnd}
        onDoubleClick={(ev) => {
          const target = ev.target as HTMLElement | null;
          if (!target?.closest('.node')) reset();
        }}
      >
        <div
          id="board"
          data-return={signal?.phase}
          inert={!!scan}
          className={boardClass}
          ref={boardRef}
          style={{
            width: boardW,
            height: boardH,
            visibility: size.w ? 'visible' : 'hidden',
          }}
        >
          <Wires
            live={live}
            portrait={portrait}
            heights={heights}
            squash={squash}
            returning={signal?.phase==='flight' && !quiet}
            scoring={!!experiment}
            hoveredNode={scan ? null : hoveredNode}
            scan={quiet ? null : scan}
          />
          {experiment && <div className="canvas-scoring" style={{left:layout.engine[0], top:layout.engine[1]*squash + heights.engine/2 + 5, width:layout.engine[2]}}>
            <TrialMeter compact/>
          </div>}
          {NODE_ORDER.map((id) => {
            const [nx, ny, nw] = layout[id];
            return (
              <CanvasNode
                key={id}
                scan={scan}
                canvas={canvas}
                overview={overview}
                experiment={experiment}
                id={id}
                mode={states[id]}
                box={[nx, ny * squash, nw]}
                height={heights[id]}
                open={open}
                quiet={quiet}
                hovered={hoveredNode === id}
                onHover={setHoveredNode}
              />
            );
          })}
        </div>
      </div>

      <div className="row" id="controls">
        <button type="button" className="tool" title="缩小" aria-label="缩小" onClick={() => magnify(0.84)}>
          <Glyph id="minus" size={14} />
        </button>
        <button type="button" id="zoom" title="重置视图" onClick={reset}>
          {Math.round(cam.zoom * 100)}%
        </button>
        <button type="button" className="tool" title="放大" aria-label="放大" onClick={() => magnify(1 / 0.84)}>
          <Glyph id="plus" size={14} />
        </button>
        <span className="rule" />
        <button type="button" className="tool" title="适应画布" aria-label="适应画布" onClick={reset}>
          <Glyph id="fit" size={14} />
        </button>
      </div>
    </>
  );
}
