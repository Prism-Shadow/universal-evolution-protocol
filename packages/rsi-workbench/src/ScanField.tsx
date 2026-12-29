import { useLayoutEffect, useRef, type RefObject } from 'react';
import { tallLayout, wideLayout } from './canvasGeometry.js';
import type { Spring } from './canvasPhysics.js';
import type { ScanNode } from './discovery.js';

interface Props {
  frame: {node: ScanNode | 'engine'; count?: number};
  camera: RefObject<{ x: Spring; y: Spring; z: Spring } | null>;
  viewport: RefObject<HTMLElement | null>;
  portrait: boolean;
  squash: number;
}

interface Wave {
  node: Props['frame']['node'];
  start: number;
  duration: number;
  radius: number;
  strength: number;
}

export function ScanField({ frame, camera, viewport, portrait, squash }: Props) {
  const field = useRef<HTMLCanvasElement>(null);
  const waves = useRef<Wave[]>([]);
  const { node, count } = frame;
  useLayoutEffect(() => {
    const emit = () => {
      const start = performance.now();
      const radius = { agent: 455, adapter: 390, skill: 354, sessions: 340, bench: 335, engine: 354 }[node];
      waves.current.push({ node, start, duration: 1500, radius, strength: 1 });
      if (node === 'agent') {
        waves.current.push({ node, start: start + 220, duration: 1110, radius: 302, strength: .6 });
      }
    };
    if (count !== undefined) {
      waves.current.push({ node, start: performance.now(), duration: 540, radius: 190, strength: .75 });
      return;
    }
    emit();
    if (node === 'engine') return;
    const repeat = window.setInterval(emit, 1400);
    return () => window.clearInterval(repeat);
  }, [node, count]);

  useLayoutEffect(() => {
    const canvas = field.current!;
    const ctx = canvas.getContext('2d');
    const view = viewport.current;
    if (!ctx || !view) return;
    const layout = portrait ? tallLayout : wideLayout;
    const signal = getComputedStyle(canvas).getPropertyValue('--signal').trim();
    let width: number, height: number, ox: number, oy: number, raf: number;
    const resize = () => {
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ox = view.offsetLeft;
      oy = view.offsetTop;
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    observer.observe(view);

    const paint = (now: number) => {
      const rig = camera.current;
      ctx.clearRect(0, 0, width, height);
      waves.current = waves.current.filter(w => now < w.start + w.duration);
      if (rig) for (const wave of waves.current) {
        const life = (now - wave.start) / wave.duration;
        if (life <= 0) continue;
        const [nx, ny] = layout[wave.node];
        const z = rig.z.value;
        const cx = ox + rig.x.value + nx * z;
        const cy = oy + rig.y.value + ny * squash * z;
        const radius = Math.min(wave.radius * z, Math.hypot(width, height) * .87);
        const r = radius * (1 - (1 - life) ** 1.55);
        const alpha = wave.strength * Math.min(1, life * 5) * (1 - life ** 1.8);
        const band = Math.min(78, r * .72);
        const halo = ctx.createRadialGradient(cx, cy, r - band, cx, cy, r + 16);
        halo.addColorStop(0, 'transparent');
        halo.addColorStop(band / (band + 16), signal);
        halo.addColorStop(1, 'transparent');
        ctx.globalAlpha = .085 * alpha;
        ctx.fillStyle = halo;
        ctx.fillRect(cx - r - 18, cy - r - 18, 2 * r + 36, 2 * r + 36);
        ctx.strokeStyle = ctx.fillStyle = signal;
        ctx.globalAlpha = .33 * alpha;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, 2 * Math.PI);
        ctx.stroke();
        // The native dot grid stays fixed even as the camera moves.
        for (let y = height / 2 % 22; y < height; y += 22) {
          const dy = y - cy;
          if (Math.abs(dy) > r + 20) continue;
          for (let x = width / 2 % 22; x < width; x += 22) {
            const dx = x - cx;
            const d = Math.sqrt(dx * dx + dy * dy) - r;
            if (d > 20 || d < -band) continue;
            const k = alpha * (1 - Math.abs(d) / (d > 0 ? 20 : band)) ** 1.5;
            if (k <= .025) continue;
            ctx.globalAlpha = k * .96;
            ctx.beginPath();
            ctx.arc(x, y, .9 + 1.65 * k, 0, 2 * Math.PI);
            ctx.fill();
          }
        }
      }
      raf = requestAnimationFrame(paint);
    };
    raf = requestAnimationFrame(paint);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [camera, viewport, portrait, squash]);

  return <canvas aria-hidden="true" className="scan-field" data-wave={node} ref={field} />;
}
