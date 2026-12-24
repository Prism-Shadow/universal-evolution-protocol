import { useLayoutEffect, useRef, type ReactElement } from 'react';
import { prefersReducedMotion } from './canvasPhysics.js';

interface LaneSpec {
  kind: 'target' | 'bench' | 'candidate';
  name: string;
  x: number;
  y: number;
  d: string;
  windows: readonly (readonly [number, number])[];
}

const LANES: readonly LaneSpec[] = [
  {
    kind: 'target',
    name: '目标',
    x: -157,
    y: -85,
    d: 'M-136 -85H-119Q-111 -85 -105 -79L-85 -59Q-79 -53 -71 -53H-50',
    windows: [
      [0.04, 0.69],
      [1.94, 2.57],
    ],
  },
  {
    kind: 'bench',
    name: '题库',
    x: -157,
    y: 10,
    d: 'M-136 10H-119Q-111 10 -105 4L-85 -16Q-79 -22 -71 -22H-50',
    windows: [
      [0.27, 0.9],
      [2.98, 3.54],
    ],
  },
  {
    kind: 'candidate',
    name: '新版',
    x: 157,
    y: -38,
    d: 'M49 -38H136',
    windows: [[2.57, 3.09]],
  },
];

function smooth(x: number): number {
  const t = Math.max(0, Math.min(1, x));
  return t * t * (3 - 2 * t);
}

function animateChannels(svg: SVGSVGElement, time: number): void {
  const groups = svg.querySelectorAll<SVGGElement>('.channel');
  groups.forEach((group, index) => {
    const lane = LANES[index];
    if (!lane) return;
    const isCandidate = lane.kind === 'candidate';
    const foundWindow = lane.windows.find(([, b]) => time <= b) ?? lane.windows[lane.windows.length - 1];
    if (!foundWindow) return;
    const [begin, end] = foundWindow;
    const progress = smooth((time - begin) / (end - begin));
    const pulse = Math.sin(progress * Math.PI);
    const glow = isCandidate ? smooth((time - 2.82) * 4.5) : pulse;

    const halo = group.querySelector<SVGRectElement>('.portHalo');
    if (halo) halo.style.opacity = String(glow * 0.18);

    const face = group.querySelector<SVGGElement>('.object');
    if (face) {
      if (isCandidate) face.style.opacity = String(0.48 + 0.52 * glow);
      const scale = isCandidate
        ? 1 + 0.17 * Math.exp(-(((time - 3) / 0.12) ** 2))
        : 1 + 0.08 * pulse;
      face.style.transform = `scale(${scale})`;
    }

    const line = group.querySelector<SVGPathElement>('.feed');
    const dot = group.querySelector<SVGPathElement>('.spark');
    if (line) {
      line.style.strokeDashoffset = String(23 - progress * 123);
      line.style.opacity = String(pulse);
    }
    if (dot) {
      dot.style.strokeDashoffset = String(-progress * 123);
      dot.style.opacity = String(Math.min(1, pulse * 2));
    }
  });
}

function animateMotor(svg: SVGSVGElement, step: number, progress: number, quiet: boolean): void {
  const el = <T extends SVGElement>(selector: string): T | null => svg.querySelector<T>(selector);
  const translate = (part: SVGElement | null, x: number, y: number): void => {
    if (part) part.style.transform = `translate(${x}px,${y}px)`;
  };

  const still = quiet || prefersReducedMotion();
  const f = still ? 0.7 : progress;
  const time = step + f;
  const lift = still ? 1 : smooth(time * 3.5) * smooth((4 - time) * 4.1);
  const wave = Math.sin(time * Math.PI * 2);
  const y = lift * (37 + 3.8 * wave + 4.5 * Math.exp(-(((time - 0.33) / 0.11) ** 2)));

  translate(el('.cover'), 0, -52 - y);
  translate(el('.deck'), 0, -21 - lift * (12 + 2 * wave));

  const wake = el('.wake');
  if (wake) wake.style.opacity = String(lift);
  const standoffs = el('.standoffs');
  if (standoffs) standoffs.style.opacity = String(lift);
  const charge = el('.charge');
  if (charge) charge.style.opacity = String(0.28 + lift * (0.44 + 0.17 * wave));

  const capMarks = el<SVGPathElement>('.capMarks');
  if (capMarks) {
    capMarks.style.opacity = String(lift * 0.76);
    capMarks.style.strokeDashoffset = String(-time * 45);
  }

  const current = el<SVGPathElement>('.current');
  if (current) {
    current.style.opacity = String(lift);
    current.style.strokeDashoffset = String(15 - time * 129);
  }

  const ring = el<SVGUseElement>('.wavefront');
  if (ring) {
    const rise = (time * 1.5) % 1;
    ring.style.transform = `translateY(${-rise * 31}px) scale(${rise * 0.09 + 0.47})`;
    ring.style.opacity = String(Math.sin(rise * Math.PI) * 0.96);
  }

  animateChannels(svg, time);

  svg.querySelectorAll<SVGPathElement>('.photon').forEach((dot, i) => {
    const phase = (time * 1.6 + i * 0.24) % 1;
    dot.style.opacity = String(Math.sin(phase * Math.PI));
    translate(dot, 0, -phase * (14 + lift * 17));
  });

  const intro = smooth(time * 6) * smooth((4 - time) * 6);
  const logo = el('.logo');
  if (logo) logo.style.opacity = String(1 - intro);

  const glyphs = svg.querySelectorAll<SVGGElement>('.phase');
  glyphs.forEach((glyph, i) => {
    const local = time - i;
    const opacity = still
      ? Number(i === step)
      : smooth((local + 0.085) * 5.88) * smooth((1.085 - local) * 5.88) * intro;
    glyph.style.opacity = String(opacity);
    glyph.style.scale = String(0.84 + 0.16 * opacity);
  });

  const bars = glyphs[0];
  if (bars) {
    bars.querySelectorAll<SVGRectElement>('rect').forEach((bar, i) => {
      const height = 10 + 22 * (0.5 + 0.5 * Math.sin(time * 12 + i * 1.8));
      bar.setAttribute('height', String(height));
      bar.setAttribute('y', String(15 - height));
    });
  }

  const lens = glyphs[1] ?? null;
  const scan = smooth(time - 1);
  translate(lens, 7 * Math.sin(scan * 6.28), 4 * Math.cos(scan * 6.28));

  const diagnostic = el('.diagnostic');
  if (diagnostic) {
    diagnostic.style.opacity = String(Math.sin(scan * Math.PI));
    translate(diagnostic, -66 + 132 * scan, 0);
  }

  const tiles = glyphs[2];
  if (tiles) {
    tiles.querySelectorAll<SVGRectElement>('rect').forEach((tile, i) => {
      const free = 1 - smooth((time - 1.93 - i * 0.09) * 2.8);
      translate(tile, (i % 2 ? 1 : -1) * 12 * free, (i < 2 ? -1 : 1) * 12 * free);
      tile.style.opacity = String(1 - 0.82 * free);
    });
  }
}

export interface EngineProps {
  stage?: number | null;
  moving?: boolean;
  compact?: boolean;
  quiet?: boolean;
}

const STANDOFF_X = [-45, -20, 20, 45] as const;
const PHOTON_X = [-49, -29, -9, 9, 29, 49] as const;
const BALANCE_X = [-15, -5, 5, 15] as const;
const TILE_COORDS = [
  [-16, -16],
  [2, -16],
  [-16, 2],
  [2, 2],
] as const;

export function Engine({
  stage = null,
  moving = false,
  compact = false,
  quiet = false,
}: EngineProps): ReactElement {
  const svgRef = useRef<SVGSVGElement | null>(null);

  useLayoutEffect(() => {
    const svg = svgRef.current;
    if (!svg || stage === null) return;
    const reduced = quiet || Boolean(svg.closest('[data-motion="quiet"]'));
    let frame = 0;
    const show = (now: number): void => {
      const p = moving && !reduced && !prefersReducedMotion() ? 0.5 - 0.32 * Math.cos(now / 760) : 0.64;
      animateMotor(svg, stage, p, reduced);
      if (moving && !reduced && !prefersReducedMotion() && typeof requestAnimationFrame === 'function') {
        frame = requestAnimationFrame(show);
      }
    };
    const initialNow = typeof performance !== 'undefined' ? performance.now() : 0;
    show(initialNow);
    return () => {
      if (frame && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame);
      }
    };
  }, [stage, moving, quiet]);

  const wide = !compact;

  return (
    <div className={compact ? 'engine-chip' : 'reactor engine-live'}>
      <svg
        key={stage === null ? 'idle' : 'active'}
        data-step={stage ?? undefined}
        ref={svgRef}
        className={wide ? 'motor' : 'motor art'}
        viewBox={wide ? '-199 -158 398 254' : '-90 -115 180 185'}
        aria-hidden="true"
      >
        {wide &&
          LANES.map((lane) => (
            <g key={lane.kind} className={`channel ${lane.kind}`}>
              <path d={lane.d} className="pathway" />
              <path
                transform={`translate(${lane.x < 0 ? -124 : 108} ${lane.y})`}
                d="M-3 -3.1 0 0-3 3.1"
                fill="none"
                stroke="var(--rail)"
                strokeWidth="1.65"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
              <path d={lane.d} className="feed" pathLength={100} strokeDasharray="23 100" />
              <path d={lane.d} className="spark" pathLength={100} strokeDasharray=".1 123" />
              <g transform={`translate(${lane.x} ${lane.y})`}>
                <rect className="portHalo" x="-23" y="-23" width="46" height="46" rx="15" />
                <rect fill="var(--line)" x="-19" y="-17" width="38" height="38" rx="11" />
                <rect className="terminal" x="-19" y="-19" width="38" height="38" rx="11" />
                <g className="object">
                  {lane.kind === 'candidate' ? (
                    <use href="#bundle" transform="scale(.91)" />
                  ) : (
                    <use href={`#art-${lane.kind}`} x="-17" y="-15" width="34" height="30" />
                  )}
                </g>
                <text y="40" textAnchor="middle">
                  {lane.name}
                </text>
              </g>
            </g>
          ))}

        <use href="#plate" y="20" fill="#151e32" opacity=".18" filter="url(#blur)" />
        <use
          href="#plate"
          transform="translate(0 17) scale(.9)"
          fill="#111c29"
          opacity=".24"
          filter="url(#blur)"
        />
        <use href="#footing" />
        <path d="M14 37.6 29 29.5" stroke="#d7dfe8" strokeWidth="1.4" strokeLinecap="round" />
        <path
          className="current"
          d="M14 37.6 29 29.5"
          strokeWidth="2.4"
          pathLength={100}
          strokeDasharray="32 97"
        />
        <use
          href="#plate"
          transform="translate(0 -4) scale(.94)"
          fill="#424f67"
          opacity=".26"
          filter="url(#blur)"
        />

        <g className="standoffs">
          {STANDOFF_X.map((x) => (
            <g key={x} transform={`translate(${x} ${31 - Math.abs(x) * 0.53})`}>
              <rect
                x="-3"
                y="-28"
                width="6"
                height="28"
                rx="2"
                fill="url(#metal)"
                stroke="#8e96a4"
                strokeWidth=".6"
              />
              <rect x="-2.5" y="-6" width="5" height="4" rx="1" fill="#ff9958" />
            </g>
          ))}
        </g>

        <g className="deck">
          <use href="#glassShelf" />
          <ellipse cx="0" cy="-2" rx="74" ry="39" fill="url(#warmPool)" />
          <use
            className="charge"
            href="#plate"
            transform="translate(0 -3) scale(.66)"
            fill="#ff7419"
            filter="url(#blur)"
          />
          <g className="wake">
            <path d="M-40 -49V0L0 22 40 0V-49Z" fill="url(#beamFade)" />
            <path
              d="M-40 -38V0L0 22 40 0V-38M0 22V-18M-21 11V-25M21 11V-25"
              fill="none"
              stroke="#ffedc7"
              strokeWidth="1.3"
            />
            <use href="#plate" transform="scale(.54)" fill="none" stroke="#fff4d3" strokeWidth="3" />
            <use className="wavefront" href="#plate" stroke="#fff5ca" strokeWidth="2.5" fill="none" />
            {PHOTON_X.map((x) => (
              <path
                key={x}
                d={`M${x} ${31 - Math.abs(x) * 0.53}v-5`}
                className="photon"
                stroke="#ff8024"
                strokeWidth="2.5"
                strokeLinecap="round"
              />
            ))}
          </g>
        </g>

        <g className="cover">
          <use href="#orangePlate" />
          <g clipPath="url(#capWindow)">
            <g className="shine">
              <path d="M-30 -50H5L43 50H9Z" fill="url(#reflection)" />
            </g>
            <g className="diagnostic">
              <path d="M-11 -51H5V51H-11Z" fill="url(#reflection)" />
              <path d="M4 -51V51" stroke="#fff8d2" strokeWidth="1.8" />
            </g>
          </g>
          <use className="logo" href="#rsiMark" />
          <g transform="matrix(1 .53 -1 .53 0 0)" fill="white">
            <g className="phase balance">
              {BALANCE_X.map((x) => (
                <rect key={x} x={x - 3} y="-13" width="6" height="27" rx="2" />
              ))}
            </g>
            <g className="phase lens" fill="none" stroke="#fff" strokeWidth="4.6" strokeLinecap="round">
              <circle cx="-4" cy="-4" r="13" />
              <path d="m6 6 12 12" />
              <circle cx="-4" cy="-4" r="3" fill="white" stroke="none" />
            </g>
            <g className="phase tiles">
              {TILE_COORDS.map(([x, y], idx) => (
                <rect key={idx} x={x} y={y} width="14" height="14" rx="2" />
              ))}
            </g>
            <g className="phase shield" fill="none" stroke="#fff" strokeLinecap="round" strokeLinejoin="round">
              <path
                d="M0 -21Q8 -16 17 -15V-3Q17 11 0 20Q-17 11-17-3V-15Q-8-16 0-21Z"
                strokeWidth="3.4"
              />
              <path className="seal" d="M0 -9V-1L7 2" strokeWidth="4.5" pathLength={1} strokeDasharray="1" />
            </g>
          </g>
          <path
            className="capMarks"
            pathLength={100}
            d="M-62 11 -9 39Q0 44 9 39L62 11"
            fill="none"
            stroke="#fff2ca"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeDasharray="2 4.25"
          />
        </g>
      </svg>
    </div>
  );
}
