export interface SpringConfig {
  stiffness?: number;
  damping?: number;
  mass?: number;
  precision?: number;
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export class Spring {
  value: number;
  target: number;
  velocity: number;
  stiffness: number;
  damping: number;
  mass: number;
  precision: number;

  constructor(value = 0, cfg: SpringConfig = {}) {
    this.value = value;
    this.target = value;
    this.velocity = 0;
    this.stiffness = cfg.stiffness ?? 340;
    this.damping = cfg.damping ?? 24;
    this.mass = cfg.mass ?? 1;
    this.precision = cfg.precision ?? 0.002;
  }

  snap(v: number): void {
    this.value = v;
    this.target = v;
    this.velocity = 0;
  }

  set(target: number, cfg?: SpringConfig): void {
    if (cfg) {
      if (cfg.stiffness !== undefined) this.stiffness = cfg.stiffness;
      if (cfg.damping !== undefined) this.damping = cfg.damping;
      if (cfg.mass !== undefined) this.mass = cfg.mass;
    }
    this.target = target;
    if (prefersReducedMotion()) {
      this.snap(target);
    }
  }

  impulse(dv: number): void {
    if (!prefersReducedMotion()) {
      this.velocity += dv;
    }
  }

  isAtRest(): boolean {
    return (
      Math.abs(this.value - this.target) <= this.precision &&
      Math.abs(this.velocity) <= this.precision * 10
    );
  }

  step(dt: number): boolean {
    if (this.isAtRest()) {
      this.value = this.target;
      this.velocity = 0;
      return false;
    }
    const maxStep = 0.008;
    let rem = Math.min(dt, 0.05);
    while (rem > 0) {
      const h = Math.min(rem, maxStep);
      const force = -this.stiffness * (this.value - this.target) - this.damping * this.velocity;
      this.velocity += (force / this.mass) * h;
      this.value += this.velocity * h;
      rem -= h;
    }
    if (this.isAtRest()) {
      this.value = this.target;
      this.velocity = 0;
      return false;
    }
    return true;
  }
}

type LoopFn = (dt: number) => boolean;

const activeLoops = new Set<LoopFn>();
let loopRaf = 0;
let lastTick = 0;

function runLoop(now: number): void {
  const dt = Math.max(0.001, Math.min(0.04, (now - lastTick) / 1000));
  lastTick = now;
  for (const fn of [...activeLoops]) {
    if (!fn(dt)) {
      activeLoops.delete(fn);
    }
  }
  if (activeLoops.size > 0 && typeof requestAnimationFrame === 'function') {
    loopRaf = requestAnimationFrame(runLoop);
  } else {
    loopRaf = 0;
  }
}

export function wakeLoop(fn: LoopFn): void {
  activeLoops.add(fn);
  if (!loopRaf && typeof requestAnimationFrame === 'function') {
    lastTick = nowMs();
    loopRaf = requestAnimationFrame(runLoop);
  }
}

interface NodeSpringEntry {
  el: HTMLElement;
  scale: Spring;
  liftY: Spring;
}

const nodeSprings = new Map<string, NodeSpringEntry>();

function stepNodes(dt: number): boolean {
  let alive = false;
  for (const [id, s] of nodeSprings.entries()) {
    if (!s.el.isConnected) {
      nodeSprings.delete(id);
      continue;
    }
    const a = s.scale.step(dt);
    const b = s.liftY.step(dt);
    if (a || b) alive = true;
    const stretch = Math.max(-0.022, Math.min(0.022, s.scale.velocity * 0.011));
    const sx = s.scale.value + stretch;
    const sy = s.scale.value - stretch * 0.65;
    s.el.style.transform = `translate3d(-50%, calc(-50% + ${s.liftY.value.toFixed(2)}px), 0) scale3d(${sx.toFixed(4)}, ${sy.toFixed(4)}, 1)`;
  }
  return alive;
}

export interface NodeAnimationConfig {
  scale?: number;
  liftY?: number;
  impulse?: number;
  stiffness?: number;
  damping?: number;
}

export function animateNode(id: string, el: HTMLElement, cfg: NodeAnimationConfig): void {
  let entry = nodeSprings.get(id);
  if (!entry || entry.el !== el) {
    entry = {
      el,
      scale: new Spring(1, { stiffness: 460, damping: 20, precision: 0.0005 }),
      liftY: new Spring(0, { stiffness: 420, damping: 21, precision: 0.02 }),
    };
    nodeSprings.set(id, entry);
  }
  const stiffness = cfg.stiffness ?? 460;
  const damping = cfg.damping ?? 20;
  entry.scale.set(cfg.scale ?? 1, { stiffness, damping });
  entry.liftY.set(cfg.liftY ?? 0, { stiffness: stiffness - 40, damping });
  if (cfg.impulse) {
    entry.scale.impulse(cfg.impulse);
  }
  wakeLoop(stepNodes);
}
