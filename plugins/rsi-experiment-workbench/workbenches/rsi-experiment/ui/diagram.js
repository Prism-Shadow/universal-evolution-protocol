// The host may give a desktop workbench a portrait-shaped iframe.
function diagramFrame(width, height, touchPortrait) {
  const boardWidth = touchPortrait ? 420 : 1360;
  const boardHeight = touchPortrait ? 800 : 576;
  const gutter = touchPortrait ? 8 : width < 1100 ? 24 : 44;
  const scale = Math.min(
    touchPortrait ? 1.05 : 1.0,
    Math.max(touchPortrait ? 0 : 0.45, (width - gutter) / boardWidth),
    Math.max(touchPortrait ? 0.83 : 0.55, (height - 123) / boardHeight),
  );
  return {
    scale,
    x: Math.max(4, (width - boardWidth * scale) / 2),
    y: Math.max(touchPortrait ? 56 : 66, (height - boardHeight * scale) / 2),
  };
}

function createDiagram(navigate) {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const narrow = matchMedia("(max-width: 590px) and (pointer: coarse) and (orientation: portrait)");
  const nowMs = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

  // Zero-dependency velocity-preserving Spring physics (Apple Fluid Interfaces)
  class Spring {
    constructor(value = 0, { stiffness = 340, damping = 24, mass = 1, precision = 0.002 } = {}) {
      this.value = value;
      this.target = value;
      this.velocity = 0;
      this.stiffness = stiffness;
      this.damping = damping;
      this.mass = mass;
      this.precision = precision;
    }
    snap(v) {
      this.value = this.target = v;
      this.velocity = 0;
    }
    set(target, cfg) {
      if (cfg) {
        if (cfg.stiffness != null) this.stiffness = cfg.stiffness;
        if (cfg.damping != null) this.damping = cfg.damping;
        if (cfg.mass != null) this.mass = cfg.mass;
      }
      this.target = target;
      if (reduced.matches) this.snap(target);
    }
    impulse(dv) {
      if (!reduced.matches) this.velocity += dv;
    }
    isAtRest() {
      return (
        Math.abs(this.value - this.target) <= this.precision &&
        Math.abs(this.velocity) <= this.precision * 10
      );
    }
    step(dt) {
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

  const activeLoops = new Set();
  let loopRaf = 0;
  let lastTick = 0;
  function wakeLoop(fn) {
    activeLoops.add(fn);
    if (!loopRaf && typeof requestAnimationFrame === "function") {
      lastTick = nowMs();
      loopRaf = requestAnimationFrame(runLoop);
    }
  }
  function runLoop(now) {
    const dt = Math.max(0.001, Math.min(0.04, (now - lastTick) / 1000));
    lastTick = now;
    for (const fn of [...activeLoops]) {
      if (fn(dt) === false) activeLoops.delete(fn);
    }
    if (activeLoops.size) loopRaf = requestAnimationFrame(runLoop);
    else loopRaf = 0;
  }

  // SF-Symbols-inspired precision monochrome stroke icons (1.5px stroke)
  const paths = {
    harness: "M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 17.5v-11zM8 10l2.8 2.2L8 14.5m4.5 0H16",
    adapter: "M4 6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5v3a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 9.5v-3zm0 8A1.5 1.5 0 0 1 5.5 13h13a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5v-3zM7.5 8h.01M7.5 16h.01M14 8h2.5M14 16h2.5",
    trace: "M4 12h3l2.2-5 3.6 10 2.4-5H20M5 5h5M5 19h7",
    bench: "M6 4.5A1.5 1.5 0 0 1 7.5 3h9A1.5 1.5 0 0 1 18 4.5v15a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 19.5v-15zM9 9l1.4 1.4L13 7.8M9 14.5l1.4 1.4L13 13.3M14.8 9.2h.7M14.8 14.7h.7",
    target: "M12 3.2 19.5 7.5v9L12 20.8 4.5 16.5v-9L12 3.2zM12 12l7.5-4.5M12 12v8.8M12 12 4.5 7.5",
    core: "M12 4.2 19.5 8.3 12 12.4 4.5 8.3 12 4.2zM4.5 12l7.5 4.1 7.5-4.1M4.5 15.7 12 19.8l7.5-4.1",
    gate: "M12 3.2 18.8 6v5.2c0 4.3-2.9 7.8-6.8 9.6-3.9-1.8-6.8-5.3-6.8-9.6V6L12 3.2zm-2.4 8.8 2 2 3.8-4",
    arrow: "M4 12h16m-6-6 6 6-6 6",
    back: "M19 12H5m6-6-6 6 6 6",
    out: "M7 17 17 7M9 7h8v8",
    next: "M9 6l6 6-6 6",
    plus: "M12 5v14M5 12h14",
    minus: "M5 12h14",
    x: "M6 6l12 12m0-12L6 18",
    check: "M5 12.5l4.2 4.2L19 7",
    moon: "M20 13.5A8.5 8.5 0 1 1 10.5 4a7 7 0 0 0 9.5 9.5z",
    sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zm0-4.5V5m0 14v1.5M3.5 12H5m14 0h1.5M6 6l1 1m10 10 1 1M18 6l-1 1M7 17l-1 1",
    history: "M3.5 12a8.5 8.5 0 1 0 2.8-6.3L3.5 8.5m0-4.5v4.5H8m4-1v4.5l2.8 1.8",
    pointer: "M4 3l16 8-7 2-2 7z",
    fit: "M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9m6 0h3.5A1.5 1.5 0 0 1 20 5.5V9m0 6v3.5a1.5 1.5 0 0 1-1.5 1.5H15m-6 0H5.5A1.5 1.5 0 0 1 4 18.5V15",
    play: "M7.5 5.5v13l10.5-6.5z",
    pause: "M9 6.5v11m6-11v11",
    copy: "M8.5 8.5h10v11h-10zM5.5 15.5H4.5v-11h10v1",
    pin: "M12 17v4.5M9.2 4.5h5.6l-.8 5.5 2.5 2.5h-9L10 10l-.8-5.5z",
    Skill: "M12 3.2 19.5 7.5v9L12 20.8 4.5 16.5v-9L12 3.2zM12 12l7.5-4.5M12 12v8.8M12 12 4.5 7.5",
    Prompt: "M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v10a1.5 1.5 0 0 1-1.5 1.5H9l-5 3.5v-15zM8.5 9h7M8.5 12.5h4.5",
    Loop: "M4 11V7.5A1.5 1.5 0 0 1 5.5 6H19l-2.8-2.5M19 6l-2.8 2.5M20 13v3.5a1.5 1.5 0 0 1-1.5 1.5H5l2.8-2.5M5 18l2.8 2.5",
    terminal: "M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 17.5v-11zM8 10l2.8 2.2L8 14.5m4.5 0H16",
  };

  const icon = (id, cls = "icon") =>
    '<svg class="' +
    cls +
    '" viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="' +
    (paths[id] || paths.core) +
    '"/></svg>';

  const art = (id) =>
    '<span class="sf-ico art" data-art="' + id + '" aria-hidden="true">' + icon(id) + "</span>";

  // Compact Apple HIG node layout strictly inside 1360x576
  const wideLayout = {
    harness: [120, 316, 212, 166],
    adapter: [382, 316, 198, 152],
    trace: [658, 108, 224, 128],
    bench: [962, 108, 236, 128],
    target: [658, 316, 212, 152],
    core: [962, 316, 240, 168],
    gate: [1244, 316, 212, 156],
  };
  const tallLayout = {
    harness: [103, 102, 179, 188],
    adapter: [319, 102, 150, 143],
    trace: [319, 321, 149, 127],
    bench: [319, 514, 149, 127],
    target: [103, 321, 154, 127],
    core: [103, 514, 160, 145],
    gate: [103, 713, 160, 127],
  };

  const edges = {
    source: ["harness", "adapter", "harness"],
    collect: ["adapter", "trace", "trace"],
    samples: ["trace", "bench", "trace"],
    benchmark: ["bench", "core", "bench"],
    get: ["adapter", "target", "target"],
    bind: ["target", "core", "target"],
    candidate: ["core", "gate", "gate"],
    deliver: ["gate", "adapter", "gate"],
    receipt: ["adapter", "harness", "harness"],
  };

  function pillWidth(text) {
    let w = 0;
    for (const ch of String(text || "")) w += /[^\x00-\xff]/.test(ch) ? 10 : 6.1;
    return Math.max(36, Math.round(w + 14));
  }

  function wiring(states, edgeLabels = {}) {
    const deliverLabel = typeof edgeLabels === "string" ? edgeLabels : edgeLabels.deliver || "验证通过后审核写回";
    const labels = typeof edgeLabels === "object" && edgeLabels ? edgeLabels : {};
    const lines = narrow.matches
      ? {
          source: ["M193 83H244", 218, 83, 0],
          receipt: ["M244 126H193", 218, 126, 180],
          collect: ["M319 174V257", 319, 217, 90, labels.collect || "会话", 349, 218],
          get: [
            "M278 174V202Q278 215 265 215H116Q103 215 103 228V257",
            197,
            215,
            180,
            labels.get || "目标",
            197,
            215,
          ],
          samples: ["M319 385V450", 319, 418, 90, "出题", 349, 418],
          benchmark: ["M244 514H183", 213, 514, 180],
          bind: ["M103 385V441", 103, 413, 90, labels.bind || "绑定", 135, 413],
          candidate: ["M103 587V650", 103, 618, 90, labels.candidate || "候选", 136, 618],
          deliver: ["M183 713H389Q408 713 408 694V123Q408 110 394 110", 278, 713, 0, "写回", 278, 713],
        }
      : {
          source: ["M226 298H283", 255, 298, 0],
          receipt: ["M283 334H226", 255, 334, 180],
          collect: ["M382 240V126Q382 108 400 108H546", 468, 108, 0, labels.collect || "拉取会话", 468, 108],
          samples: ["M770 108H844", 807, 108, 0],
          benchmark: ["M962 172V232", 962, 202, 90, labels.benchmark || "题库", 962, 202],
          get: ["M481 316H552", 517, 316, 0, labels.get || "获取", 516, 316],
          bind: ["M764 316H842", 803, 316, 0, labels.bind || "绑定", 803, 316],
          candidate: ["M1082 316H1138", 1110, 316, 0, labels.candidate || "候选", 1110, 316],
          deliver: [
            "M1244 394V494Q1244 512 1226 512H400Q382 512 382 494V392",
            792,
            512,
            180,
            deliverLabel,
            813,
            512,
          ],
        };
    const descriptions = {
      source: "连接 Adapter",
      collect: "获取会话",
      samples: "从会话创建题库",
      benchmark: "绑定题库",
      get: "获取目标",
      bind: "绑定目标",
      candidate: "查看候选",
      deliver: "审核写回",
      receipt: "查看目标环境",
    };
    const tones = {
      source: "graphite",
      receipt: "graphite",
      candidate: states.working ? "signal" : "graphite",
      deliver: "graphite",
    };
    let wires = "";
    let ports = "";
    for (const [id, [path, x, y, angle, text, tx, ty]] of Object.entries(lines)) {
      const d = descriptions[id];
      const [fromId, toId] = edges[id];
      const live = Boolean(states[id]);
      const flowTone = tones[id] || "";
      let pillSvg = "";
      if (text) {
        const w = pillWidth(text);
        let tone = live ? "hot" : "";
        if (id === "candidate") tone = states.scoreDelta > 0 ? "hot" : states.scoreDelta < 0 ? "bad" : "";
        if (id === "deliver" && states.blocked) tone = "bad";
        pillSvg = `<g class="edge-pill" transform="translate(${tx} ${ty})"><rect class="edge-pill-rect" x="${-w / 2}" y="-9.5" width="${w}" height="19"/><text class="edge-pill-text${tone ? " " + tone : ""}">${esc(text)}</text></g>`;
      }
      wires += `<g class="edge" id="edge-${id}" tabindex="0" role="button" aria-label="${d}" data-edge="${id}" data-from="${fromId}" data-to="${toId}">
   <title>${d}</title><path class="wire ${live ? "live" : "waiting"}" d="${path}"/>
   ${live ? `<path class="wire flow ${flowTone}" d="${path}"/>` : ""}
   <path class="tipArrow" transform="translate(${x} ${y}) rotate(${angle})" d="M-3.4 -4L1.5 0L-3.4 4"/>
   <path class="hit" d="${path}"/>${pillSvg}</g>`;
      ports += ["from", "to"]
        .map(
          (side) =>
            `<circle data-port="${id}" data-side="${side}" class="socket" r="3.5"><title>${d}</title></circle>`,
        )
        .join("");
    }
    $("wires").innerHTML = wires + '<g id="packets"></g>' + ports + '<path id="cable"/>';
    document.querySelectorAll(".socket").forEach((port) => {
      const edgeEl = $("edge-" + port.dataset.port);
      const path = edgeEl?.querySelector("path");
      if (!path || typeof path.getTotalLength !== "function") return;
      const p = path.getPointAtLength(port.dataset.side === "from" ? 0 : path.getTotalLength());
      port.setAttribute("cx", p.x);
      port.setAttribute("cy", p.y);
    });
  }

  // Per-node tactile jelly springs (hover lift, press squish, release bounce)
  const nodeSprings = new Map();
  function getNodeSpring(id, el) {
    let s = nodeSprings.get(id);
    if (!s || s.el !== el) {
      s = {
        el,
        scale: new Spring(1, { stiffness: 460, damping: 20, precision: 0.0005 }),
        liftY: new Spring(0, { stiffness: 420, damping: 21, precision: 0.02 }),
      };
      nodeSprings.set(id, s);
    }
    return s;
  }
  function stepNodes(dt) {
    let alive = false;
    for (const s of nodeSprings.values()) {
      if (!s.el.isConnected) continue;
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
  function animateNode(id, el, { scale = 1, liftY = 0, impulse = 0, stiffness = 460, damping = 20 }) {
    const s = getNodeSpring(id, el);
    s.scale.set(scale, { stiffness, damping });
    s.liftY.set(liftY, { stiffness: stiffness - 40, damping });
    if (impulse) s.scale.impulse(impulse);
    wakeLoop(stepNodes);
  }

  let drag = null;
  let ignoreClick = false;
  let onInteractCallback = null;
  function notifyInteract() {
    if (typeof onInteractCallback === "function") onInteractCallback();
  }
  function follow(id) {
    if (!ignoreClick) navigate(edges[id][2]);
  }
  $("wires").addEventListener("click", (event) => {
    const id = event.target.closest("[data-edge]")?.dataset.edge;
    if (id) follow(id);
  });
  $("wires").addEventListener("keydown", (event) => {
    const id = event.target.closest("[data-edge]")?.dataset.edge;
    if (id && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      follow(id);
    }
  });

  function paint(data, harness, states, edgeLabels) {
    const layout = narrow.matches ? tallLayout : wideLayout;
    $("board").style.width = narrow.matches ? "420px" : "1360px";
    $("board").style.height = narrow.matches ? "800px" : "576px";
    nodeSprings.clear();
    $("nodes").innerHTML = Object.entries(layout)
      .map(([id, [x, y, w, h]]) => {
        const pos = `left:${x}px;top:${y}px;width:${w}px;height:${h}px`;
        if (id === "harness")
          return `<div id="harness" data-node="harness" class="node ${states.source ? "" : "empty"}" style="${pos}">${harness}</div>`;
        const entry = data[id];
        if (Array.isArray(entry)) {
          const [live, sub, name] = entry;
          return `<button class="node ${live || id === "core" ? "" : "empty"} ${["trace", "bench"].includes(id) ? "low" : ""}" data-node="${id}" title="${esc(name + " · " + sub)}" style="${pos}" data-workbench-action="${id}">
   <div class="n-head">${art(id)}<div class="n-titles"><div class="n-name">${esc(name)}</div><div class="n-sub">${esc(sub)}</div></div><i class="led ${live ? "on" : ""}"></i></div>
  </button>`;
        }
        const { live, name, sub, statusText = "", statusTone = "", bodyHtml = "", working = false } = entry;
        const completed = statusTone === "ok" && (id === "core" || id === "gate");
        const marker = completed ? icon("check") : statusTone ? `<i class="led ${statusTone}"></i>` : "";
        const statusChip = statusText
          ? `<span class="n-status ${statusTone}">${marker}${esc(statusText)}</span>`
          : `<i class="led ${live ? "on" : ""}"></i>`;
        return `<button class="node ${live || id === "core" ? "" : "empty"} ${working ? "working" : ""}" data-node="${id}" title="${esc(name + " · " + sub)}" style="${pos}" data-workbench-action="${id}">
   <div class="n-head">${art(id)}<div class="n-titles"><div class="n-name">${esc(name)}</div><div class="n-sub">${esc(sub)}</div></div>${statusChip}</div>
   ${bodyHtml ? `<div class="n-body">${bodyHtml}</div>` : ""}
  </button>`;
      })
      .join("");
    wiring(states, edgeLabels);
    $("nodes").querySelectorAll(".node").forEach((el) => {
      const id = el.dataset.node;
      el.addEventListener("pointerenter", () => {
        animateNode(id, el, { scale: 1.016, liftY: -2.5, impulse: 0.4, stiffness: 460, damping: 19 });
      });
      el.addEventListener("pointerleave", () => {
        animateNode(id, el, { scale: 1, liftY: 0, stiffness: 400, damping: 22 });
      });
      el.addEventListener("pointerdown", (ev) => {
        if (ev.button !== 0 || ev.target.closest("[data-action]")) return;
        animateNode(id, el, { scale: 0.97, liftY: 0.5, stiffness: 580, damping: 26 });
      });
      el.addEventListener("pointerup", () => {
        animateNode(id, el, { scale: 1.012, liftY: -2, impulse: 0.95, stiffness: 480, damping: 18 });
      });
    });
  }

  // Velocity-preserving spring camera (pan + zoom + momentum + rubber-band)
  let baseScale = 1;
  let fittedViewport = null;
  const cam = {
    x: new Spring(0, { stiffness: 310, damping: 26, precision: 0.05 }),
    y: new Spring(0, { stiffness: 310, damping: 26, precision: 0.05 }),
    z: new Spring(1, { stiffness: 330, damping: 25, precision: 0.0005 }),
    dragging: false,
  };
  function place() {
    $("board").style.transform = `translate3d(${cam.x.value.toFixed(2)}px,${cam.y.value.toFixed(2)}px,0) scale(${cam.z.value.toFixed(4)})`;
    $("zoom").textContent = Math.round((100 * cam.z.value) / baseScale) + "%";
  }
  function stepCam(dt) {
    if (cam.dragging) return false;
    const a = cam.x.step(dt);
    const b = cam.y.step(dt);
    const c = cam.z.step(dt);
    place();
    return a || b || c;
  }
  function clampCam(tx, ty, tz) {
    const vp = $("viewport");
    const w = vp.clientWidth || 1200;
    const h = vp.clientHeight || 700;
    const bw = ($("board").offsetWidth || (narrow.matches ? 420 : 1360)) * tz;
    const bh = ($("board").offsetHeight || (narrow.matches ? 800 : 576)) * tz;
    const minX = Math.min(24, w - bw - 24);
    const maxX = Math.max(w - 24 - bw, 24);
    const minY = Math.min(54, h - bh - 54);
    const maxY = Math.max(h - 54 - bh, 54);
    return {
      x: Math.max(minX, Math.min(maxX, tx)),
      y: Math.max(minY, Math.min(maxY, ty)),
    };
  }
  function fit({ instant = false, onlyIfResized = false } = {}) {
    const w = $("viewport").clientWidth;
    const h = $("viewport").clientHeight;
    const m = narrow.matches;
    if (!w) return;
    // Returning from a detail sheet repaints the nodes but keeps the same camera.
    if (
      onlyIfResized &&
      fittedViewport?.width === w &&
      fittedViewport.height === h &&
      fittedViewport.narrow === m
    ) return;
    fittedViewport = { width: w, height: h, narrow: m };
    const frame = diagramFrame(w, h, m);
    baseScale = frame.scale;
    $("board").classList.toggle("compact", !m && frame.scale < 0.78);
    if (instant || reduced.matches) {
      cam.x.snap(frame.x);
      cam.y.snap(frame.y);
      cam.z.snap(frame.scale);
      place();
    } else {
      notifyInteract();
      cam.x.set(frame.x, { stiffness: 300, damping: 24 });
      cam.y.set(frame.y, { stiffness: 300, damping: 24 });
      cam.z.set(frame.scale, { stiffness: 300, damping: 24 });
      wakeLoop(stepCam);
    }
  }
  function scaleBy(factor, x = $("viewport").clientWidth / 2, y = $("viewport").clientHeight / 2) {
    notifyInteract();
    const prev = cam.z.target;
    const nextZ = Math.min(2.0 * baseScale, Math.max(0.55 * baseScale, prev * factor));
    const nextX = x - ((x - cam.x.target) * nextZ) / prev;
    const nextY = y - ((y - cam.y.target) * nextZ) / prev;
    cam.z.set(nextZ, { stiffness: 340, damping: 24 });
    cam.x.set(nextX, { stiffness: 340, damping: 24 });
    cam.y.set(nextY, { stiffness: 340, damping: 24 });
    wakeLoop(stepCam);
  }
  $("viewport").onwheel = (e) => {
    e.preventDefault();
    notifyInteract();
    if (e.ctrlKey || e.metaKey)
      scaleBy(
        e.deltaY > 0 ? 0.93 : 1.08,
        e.clientX,
        e.clientY - $("viewport").getBoundingClientRect().y,
      );
    else {
      const clamped = clampCam(cam.x.target - e.deltaX, cam.y.target - e.deltaY, cam.z.target);
      cam.x.set(clamped.x, { stiffness: 260, damping: 28 });
      cam.y.set(clamped.y, { stiffness: 260, damping: 28 });
      wakeLoop(stepCam);
    }
  };
  $("viewport").onpointerdown = (e) => {
    if (e.button !== 0) return;
    const port = e.target.closest("[data-port]");
    if (!port && e.target.closest(".node,.edge")) return;
    notifyInteract();
    drag = { x: e.clientX, y: e.clientY, port, vx: 0, vy: 0, t: nowMs() };
    if (!port) {
      cam.dragging = true;
      cam.x.snap(cam.x.value);
      cam.y.snap(cam.y.value);
      cam.z.snap(cam.z.value);
      $("viewport").classList.add("panning");
      return;
    }
    const from = port.dataset.side === "from" ? 0 : 1;
    drag.compatible = Object.entries(edges)
      .filter(([, pair]) => pair[from] === edges[port.dataset.port][from])
      .map(([id, pair]) => [id, pair[1 - from]]);
    drag.compatible.forEach(([, to]) =>
      document.querySelector('[data-node="' + to + '"]')?.classList.add("dest"),
    );
  };
  window.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const { x, y, port } = drag;
    if (!port) {
      const now = nowMs();
      const dt = Math.max(0.004, (now - drag.t) / 1000);
      const dx = e.clientX - x;
      const dy = e.clientY - y;
      drag.vx = drag.vx * 0.6 + (dx / dt) * 0.4;
      drag.vy = drag.vy * 0.6 + (dy / dt) * 0.4;
      drag.x = e.clientX;
      drag.y = e.clientY;
      drag.t = now;
      const rawX = cam.x.value + dx;
      const rawY = cam.y.value + dy;
      const clamped = clampCam(rawX, rawY, cam.z.value);
      const resist = (val, bound) => bound + (val - bound) * 0.35;
      cam.x.snap(rawX !== clamped.x ? resist(rawX, clamped.x) : rawX);
      cam.y.snap(rawY !== clamped.y ? resist(rawY, clamped.y) : rawY);
      place();
      return;
    }
    const r = $("board").getBoundingClientRect();
    const a = port.cx.baseVal.value;
    const b = port.cy.baseVal.value;
    const c = (e.clientX - r.left) / cam.z.value;
    const d = (e.clientY - r.top) / cam.z.value;
    drag.moved = Math.hypot(c - a, d - b) > 9;
    $("cable").setAttribute("d", `M${a} ${b}C${(a + c) / 2} ${b} ${(a + c) / 2} ${d} ${c} ${d}`);
  });
  function release(e) {
    if (!drag) return;
    $("viewport").classList.remove("panning");
    const { port, moved, compatible, vx, vy } = drag;
    drag = null;
    if (!port) {
      cam.dragging = false;
      const projX = cam.x.value + vx * 0.15;
      const projY = cam.y.value + vy * 0.15;
      const clamped = clampCam(projX, projY, cam.z.value);
      cam.x.velocity = vx * 0.6;
      cam.y.velocity = vy * 0.6;
      cam.x.set(clamped.x, { stiffness: 190, damping: 24 });
      cam.y.set(clamped.y, { stiffness: 190, damping: 24 });
      wakeLoop(stepCam);
      return;
    }
    $("cable").removeAttribute("d");
    document.querySelectorAll(".dest").forEach((el) => el.classList.remove("dest"));
    if (e.type !== "pointerup") return;
    const hit = document.elementFromPoint(e.clientX, e.clientY);
    const pair = compatible.find(
      ([id, to]) => to === hit?.closest("[data-node]")?.dataset.node || id === hit?.dataset.port,
    );
    const id = moved ? pair?.[0] : port.dataset.port;
    if (!id) {
      announce("请把连线拖到高亮组件");
      return;
    }
    ignoreClick = true;
    setTimeout(() => (ignoreClick = false), 50);
    navigate(edges[id][2]);
  }
  window.addEventListener("pointerup", release);
  window.addEventListener("pointercancel", release);

  function parcel(edge) {
    const color =
      edge === "collect" || edge === "samples"
        ? "var(--ink)"
        : edge === "deliver" || edge === "receipt"
          ? "var(--graphite)"
          : "var(--signal)";
    return `<circle r="4.5" fill="${color}" stroke="var(--surface)" stroke-width="1.6"/>`;
  }

  function transport(ids) {
    if (reduced.matches || $("canvas").hidden) return;
    const svg = $("wires");
    const times = ids.map((_, i) => i * 0.55);
    const duration = 1;
    const intake = ids.findIndex((id) => id === "bind" || id === "benchmark");
    if (intake >= 0) {
      const core = document.querySelector('[data-node="core"]');
      const delay = times[intake] * 1000;
      setTimeout(() => core?.classList.add("receiving"), delay + 260);
      setTimeout(() => core?.classList.remove("receiving"), delay + 1640);
    }
    if (typeof svg.setCurrentTime === "function") svg.setCurrentTime(0);
    const packetsEl = $("packets");
    if (!packetsEl) return;
    packetsEl.innerHTML = ids
      .map((id, i) => {
        const edge = $("edge-" + id);
        const path = edge?.querySelector("path");
        if (!edge || !path) return "";
        const start = times[i];
        setTimeout(() => edge.classList.add("active"), start * 1000);
        setTimeout(() => edge.classList.remove("active"), (start + duration) * 1000);
        return `<g class="packet" opacity="0"><animate attributeName="opacity" values="0;1;1;0" keyTimes="0;.12;.88;1" begin="${start}s" dur="${duration}s"/><g>${parcel(id)}<animateTransform attributeName="transform" type="scale" values=".55;1;1;.55" keyTimes="0;.17;.83;1" begin="${start}s" dur="${duration}s"/></g><animateMotion begin="${start}s" dur="${duration}s" path="${path.getAttribute("d")}"/></g>`;
      })
      .join("");
  }

  // Detail-page interactive Engine motor (preserved cleanly for #enginePanel)
  const lanes = [
    [
      "target",
      "目标",
      -157,
      -85,
      "M-136 -85H-119Q-111 -85 -105 -79L-85 -59Q-79 -53 -71 -53H-50",
      [
        [0.04, 0.69],
        [1.94, 2.57],
      ],
    ],
    [
      "bench",
      "题库",
      -157,
      10,
      "M-136 10H-119Q-111 10 -105 4L-85 -16Q-79 -22 -71 -22H-50",
      [
        [0.27, 0.9],
        [2.98, 3.54],
      ],
    ],
    ["candidate", "候选", 157, -38, "M49 -38H136", [[2.57, 3.09]]],
  ];
  function ports() {
    return lanes
      .map(([kind, name, x, y, d]) => {
        const glyph =
          kind === "candidate"
            ? '<use href="#bundle" transform="scale(.91)"/>'
            : `<use href="#art-${kind}" x="-17" y="-15" width="34" height="30"/>`;
        return `<g class="channel ${kind}">
   <path d="${d}" class="pathway"/>
   <path transform="translate(${x < 0 ? -124 : 108} ${y})" d="M-3 -3.1 0 0-3 3.1" fill="none" stroke="var(--rail)" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round"/>
   <path d="${d}" class="feed" pathLength="100" stroke-dasharray="23 100"/>
   <path d="${d}" class="spark" pathLength="100" stroke-dasharray=".1 123"/>
   <g transform="translate(${x} ${y})">
    <rect class="portHalo" x="-23" y="-23" width="46" height="46" rx="15"/>
    <rect fill="var(--line)" x="-19" y="-17" width="38" height="38" rx="11"/>
    <rect class="terminal" x="-19" y="-19" width="38" height="38" rx="11"/>
    <g class="object">${glyph}</g>
    <text y="40" text-anchor="middle">${name}</text>
   </g>
  </g>`;
      })
      .join("");
  }
  function motor(wide = false) {
    return `<svg class="motor${wide ? "" : " art"}" viewBox="${wide ? "-199 -158 398 254" : "-90 -115 180 185"}" aria-hidden="true">
  ${wide ? ports() : ""}
  <use href="#plate" y="20" fill="#151e32" opacity=".18" filter="url(#blur)"/>
  <use href="#plate" transform="translate(0 17) scale(.9)" fill="#111c29" opacity=".24" filter="url(#blur)"/>
  <use href="#footing"/>
  <path d="M14 37.6 29 29.5" stroke="#d7dfe8" stroke-width="1.4" stroke-linecap="round"/>
  <path class="current" d="M14 37.6 29 29.5" stroke-width="2.4" pathLength="100" stroke-dasharray="32 97"/>
  <use href="#plate" transform="translate(0 -4) scale(.94)" fill="#424f67" opacity=".26" filter="url(#blur)"/>
  <g class="standoffs">
   ${[-45, -20, 20, 45].map((x) => `<g transform="translate(${x} ${31 - Math.abs(x) * 0.53})"><rect x="-3" y="-28" width="6" height="28" rx="2" fill="url(#metal)" stroke="#8e96a4" stroke-width=".6"/><rect x="-2.5" y="-6" width="5" height="4" rx="1" fill="#ff9958"/></g>`).join("")}
  </g>
  <g class="deck">
   <use href="#glassShelf"/>
   <ellipse cx="0" cy="-2" rx="74" ry="39" fill="url(#warmPool)"/>
   <use class="charge" href="#plate" transform="translate(0 -3) scale(.66)" fill="#ff7419" filter="url(#blur)"/>
   <g class="wake">
    <path d="M-40 -49V0L0 22 40 0V-49Z" fill="url(#beamFade)"/>
    <path d="M-40 -38V0L0 22 40 0V-38M0 22V-18M-21 11V-25M21 11V-25" fill="none" stroke="#ffedc7" stroke-width="1.3"/>
    <use href="#plate" transform="scale(.54)" fill="none" stroke="#fff4d3" stroke-width="3"/>
    <use class="wavefront" href="#plate" stroke="#fff5ca" stroke-width="2.5" fill="none"/>
    ${[-49, -29, -9, 9, 29, 49].map((x) => `<path d="M${x} ${31 - Math.abs(x) * 0.53}v-5" class="photon" stroke="#ff8024" stroke-width="2.5" stroke-linecap="round"/>`).join("")}
   </g>
  </g>
  <g class="cover">
   <use href="#orangePlate"/>
   <g clip-path="url(#capWindow)">
    <g class="shine"><path d="M-30 -50H5L43 50H9Z" fill="url(#reflection)"/></g>
    <g class="diagnostic"><path d="M-11 -51H5V51H-11Z" fill="url(#reflection)"/><path d="M4 -51V51" stroke="#fff8d2" stroke-width="1.8"/></g>
   </g>
   <use class="logo" href="#rsiMark"/>
   <g transform="matrix(1 .53 -1 .53 0 0)" fill="white">
    <g class="phase balance">${[-15, -5, 5, 15].map((x) => `<rect x="${x - 3}" y="-13" width="6" height="27" rx="2"/>`).join("")}</g>
    <g class="phase lens" fill="none" stroke="#fff" stroke-width="4.6" stroke-linecap="round">
     <circle cx="-4" cy="-4" r="13"/><path d="m6 6 12 12"/><circle cx="-4" cy="-4" r="3" fill="white" stroke="none"/>
    </g>
    <g class="phase tiles">${[
      [-16, -16],
      [2, -16],
      [-16, 2],
      [2, 2],
    ]
      .map(([x, y]) => `<rect x="${x}" y="${y}" width="14" height="14" rx="2"/>`)
      .join("")}</g>
    <g class="phase shield" fill="none" stroke="#fff" stroke-linecap="round" stroke-linejoin="round">
     <path d="M0 -21Q8 -16 17 -15V-3Q17 11 0 20Q-17 11-17-3V-15Q-8-16 0-21Z" stroke-width="3.4"/>
     <path class="seal" d="M0 -9V-1L7 2" stroke-width="4.5" pathLength="1" stroke-dasharray="1"/>
    </g>
   </g>
   <path class="capMarks" pathLength="100" d="M-62 11 -9 39Q0 44 9 39L62 11" fill="none" stroke="#fff2ca" stroke-width="1.8" stroke-linecap="round" stroke-dasharray="2 4.25"/>
  </g>
 </svg>`;
  }
  const smooth = (x) => {
    const t = Math.max(0, Math.min(1, x));
    return t * t * (3 - 2 * t);
  };
  function animateChannels(svg, time) {
    svg.querySelectorAll(".channel").forEach((group, index) => {
      const [kind, , , , , windows] = lanes[index];
      const isCandidate = kind === "candidate";
      const [begin, end] = windows.find(([, b]) => time <= b) || windows.at(-1);
      const progress = smooth((time - begin) / (end - begin));
      const pulse = Math.sin(progress * Math.PI);
      const glow = isCandidate ? smooth((time - 2.82) * 4.5) : pulse;
      group.querySelector(".portHalo").style.opacity = glow * 0.18;
      const face = group.querySelector(".object");
      if (isCandidate) face.style.opacity = 0.48 + 0.52 * glow;
      const scale = isCandidate
        ? 1 + 0.17 * Math.exp(-(((time - 3) / 0.12) ** 2))
        : 1 + 0.08 * pulse;
      face.style.transform = "scale(" + scale + ")";
      const line = group.querySelector(".feed");
      const dot = group.querySelector(".spark");
      line.style.strokeDashoffset = 23 - progress * 123;
      dot.style.strokeDashoffset = -progress * 123;
      line.style.opacity = pulse;
      dot.style.opacity = Math.min(1, pulse * 2);
    });
  }
  function animateMotor(svg, step, progress) {
    const el = (selector) => svg.querySelector(selector);
    const translate = (part, x, y) => (part.style.transform = "translate(" + x + "px," + y + "px)");
    const still = reduced.matches;
    const f = still ? 0.7 : progress;
    const time = step + f;
    const lift = still ? 1 : smooth(time * 3.5) * smooth((4 - time) * 4.1);
    const wave = Math.sin(time * Math.PI * 2);
    const y = lift * (37 + 3.8 * wave + 4.5 * Math.exp(-(((time - 0.33) / 0.11) ** 2)));
    translate(el(".cover"), 0, -52 - y);
    translate(el(".deck"), 0, -21 - lift * (12 + 2 * wave));
    el(".wake").style.opacity = lift;
    el(".standoffs").style.opacity = lift;
    el(".charge").style.opacity = 0.28 + lift * (0.44 + 0.17 * wave);
    el(".capMarks").style.opacity = lift * 0.76;
    el(".capMarks").style.strokeDashoffset = -time * 45;
    const current = el(".current");
    current.style.opacity = lift;
    current.style.strokeDashoffset = 15 - time * 129;
    const ring = el(".wavefront");
    const rise = (time * 1.5) % 1;
    ring.style.transform = "translateY(" + -rise * 31 + "px) scale(" + (rise * 0.09 + 0.47) + ")";
    ring.style.opacity = Math.sin(rise * Math.PI) * 0.96;
    animateChannels(svg, time);
    svg.querySelectorAll(".photon").forEach((dot, i) => {
      const phase = (time * 1.6 + i * 0.24) % 1;
      dot.style.opacity = Math.sin(phase * Math.PI);
      translate(dot, 0, -phase * (14 + lift * 17));
    });
    const intro = smooth(time * 6) * smooth((4 - time) * 6);
    el(".logo").style.opacity = 1 - intro;
    const glyphs = svg.querySelectorAll(".phase");
    glyphs.forEach((glyph, i) => {
      const local = time - i;
      const opacity = still
        ? Number(i === step)
        : smooth((local + 0.085) * 5.88) * smooth((1.085 - local) * 5.88) * intro;
      glyph.style.opacity = opacity;
      glyph.style.scale = 0.84 + 0.16 * opacity;
    });
    const [bars, lens, tiles] = glyphs;
    bars.querySelectorAll("rect").forEach((bar, i) => {
      const height = 10 + 22 * (0.5 + 0.5 * Math.sin(time * 12 + i * 1.8));
      bar.setAttribute("height", height);
      bar.setAttribute("y", 15 - height);
    });
    const scan = smooth(time - 1);
    translate(lens, 7 * Math.sin(scan * 6.28), 4 * Math.cos(scan * 6.28));
    const diagnostic = el(".diagnostic");
    diagnostic.style.opacity = Math.sin(scan * Math.PI);
    translate(diagnostic, -66 + 132 * scan, 0);
    tiles.querySelectorAll("rect").forEach((tile, i) => {
      const free = 1 - smooth((time - 1.93 - i * 0.09) * 2.8);
      translate(tile, (i % 2 ? 1 : -1) * 12 * free, (i < 2 ? -1 : 1) * 12 * free);
      tile.style.opacity = 1 - 0.82 * free;
    });
  }
  let frame = 0;
  function runMotor(svg, step) {
    cancelAnimationFrame(frame);
    if (!svg || step < 0) return;
    svg.dataset.step = String(step + 1);
    svg.closest(".node")?.classList.add("working");
    function pulse(now) {
      if (!svg.isConnected || svg.closest("[hidden]")) return;
      animateMotor(svg, step, 0.5 - 0.32 * Math.cos(now / 760));
      if (!reduced.matches) frame = requestAnimationFrame(pulse);
    }
    pulse(nowMs());
  }

  return {
    Spring,
    wakeLoop,
    icon,
    art,
    motor,
    paint,
    runMotor,
    fit,
    scaleBy,
    transport,
    reduced,
    narrow,
    setOnInteract(fn) {
      onInteractCallback = fn;
    },
  };
}
