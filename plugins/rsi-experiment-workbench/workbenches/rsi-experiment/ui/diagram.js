// The Astra diagram renders the current selection. Execution stays in the workbench.
function createDiagram(navigate) {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const narrow = matchMedia("(max-width:590px), (max-width:920px) and (orientation:portrait)");
  const paths = {
    arrow: "M4 12h16m-6-6 6 6-6 6",
    back: "M20 12H4m6-6-6 6 6 6",
    out: "M5 19 19 5M6 5h13v13",
    next: "M9 5l7 7-7 7",
    plus: "M12 4v16M4 12h16",
    minus: "M4 12h16",
    x: "M5 5l14 14m0-14L5 19",
    check: "M4 12l6 6L21 6",
    moon: "M21 13A9 9 0 1 1 11 3a8 8 0 0 0 10 10",
    sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1",
    history: "M3 11a9 9 0 1 1 2 7 M3 5v6h6m3-4v6l3 2",
    pointer: "M4 3l16 8-7 2-2 7z",
    fit: "M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5",
    play: "M6 4v16l14-8z",

    Skill: "M3 7l9-5 9 5v10l-9 5-9-5z M3 7l9 5 9-5m-9 5v10M8 4l9 5",
    Prompt: "M3 4h18v13H9l-6 4ZM8 9h9M8 13h5",
    Loop: "M3 11V7h17l-3-3m3 3-3 3m4 3v4H4l3-3m-3 3 3 3",
    terminal: "M3 4h18v16H3zM7 9l3 3-3 3m6 0h4",
    doc: "M5 3h10l4 4v14H5zM9 11h6m-6 4h6",
    lock: "M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3",
  };
  const icon = (id) =>
    '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" d="' +
    paths[id] +
    '"/></svg>';
  const art = (id) => '<svg class="art" aria-hidden="true"><use href="#art-' + id + '"/></svg>';
  const wideLayout = {
    harness: [136, 315, 239, 234],
    adapter: [400, 315, 180, 168],
    trace: [674, 105, 226, 116],
    bench: [961, 105, 236, 116],
    target: [674, 315, 190, 168],
    core: [961, 315, 220, 204],
    gate: [1246, 315, 192, 168],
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
  function wiring(states, label) {
    // Paths run between the edges of adjacent devices. Labels stay clickable.
    const lines = narrow.matches
      ? {
          source: ["M193 83H244", 218, 83, 0],
          receipt: ["M244 126H193", 218, 126, 180],
          collect: ["M319 174V257", 319, 217, 90, "会话", 349, 222],
          get: [
            "M278 174V202Q278 215 265 215H116Q103 215 103 228V257",
            197,
            215,
            180,
            "获取目标",
            219,
            203,
          ],
          samples: ["M319 385V450", 319, 418, 90, "出题", 349, 423],
          benchmark: ["M244 514H183", 213, 514, 180],
          bind: ["M103 385V441", 103, 413, 90, "绑定", 135, 418],
          candidate: ["M103 587V650", 103, 618, 90, "候选", 136, 623],
          deliver: ["M183 713H389Q408 713 408 694V123Q408 110 394 110", 278, 713, 0, "写回", 273, 696],
        }
      : {
          source: ["M256 292H310", 283, 292, 0],
          receipt: ["M310 341H256", 283, 341, 180],
          collect: ["M400 231V127Q400 105 422 105H561", 483, 105, 0, "拉取会话", 484, 85],
          samples: ["M787 105H843", 816, 105, 0],
          benchmark: ["M961 163V213", 961, 188, 90, "题库", 997, 193],
          get: ["M490 315H579", 534, 315, 0, "获取", 534, 294],
          bind: ["M769 315H851", 810, 315, 0, "绑定", 810, 294],
          candidate: ["M1071 315H1150", 1111, 315, 0, "候选", 1111, 294],
          deliver: [
            "M1246 399V493Q1246 515 1224 515H422Q400 515 400 493V399",
            696,
            515,
            180,
            label,
            829,
            497,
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
    let wires = "",
      ports = "";
    for (const [id, [path, x, y, angle, text, tx, ty]] of Object.entries(lines)) {
      const d = descriptions[id];
      wires += `<g class="edge" id="edge-${id}" tabindex="0" role="button" aria-label="${d}" data-edge="${id}">
   <title>${d}</title><path class="wire ${states[id] ? "live" : "waiting"}" d="${path}"/>
   <path class="tipArrow" transform="translate(${x} ${y}) rotate(${angle})" d="M-4 -5L2 0L-4 5"/>
   <path class="hit" d="${path}"/>${text ? `<text class="tag" x="${tx}" y="${ty}" text-anchor="middle">${esc(text)}</text>` : ""}</g>`;
      // Resolve end points from SVG geometry after mounting.
      ports += ["from", "to"]
        .map(
          (side) =>
            `<circle data-port="${id}" data-side="${side}" class="socket" r="5.5"><title>${d}</title></circle>`,
        )
        .join("");
    }
    $("wires").innerHTML = wires + '<g id="packets"></g>' + ports + '<path id="cable"/>';
    document.querySelectorAll(".socket").forEach((port) => {
      const path = $("edge-" + port.dataset.port).querySelector("path");
      const p = path.getPointAtLength(port.dataset.side === "from" ? 0 : path.getTotalLength());
      port.setAttribute("cx", p.x);
      port.setAttribute("cy", p.y);
    });
  }

  let drag = null,
    ignoreClick = false;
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
  function paint(data, harness, states, label) {
    const layout = narrow.matches ? tallLayout : wideLayout;
    $("board").style.width = narrow.matches ? "420px" : "1360px";
    $("board").style.height = narrow.matches ? "800px" : "576px";
    $("nodes").innerHTML = Object.entries(layout)
      .map(([id, [x, y, w, h]]) => {
        const pos = `left:${x}px;top:${y}px;width:${w}px;height:${h}px`;
        if (id === "harness")
          return `<div id="harness" data-node="harness" class="node ${states.source ? "" : "empty"}" style="${pos}">${harness}</div>`;
        const [live, sub, name] = data[id];
        return `<button class="node ${live || id === "core" ? "" : "empty"} ${["trace", "bench"].includes(id) ? "low" : ""}" data-node="${id}" title="${esc(name + " · " + sub)}" style="${pos}" data-astra="${id}">
   <i class="led ${live ? "on" : ""}"></i>${icon("out").replace('class="icon"', 'class="icon corner"')}${id === "core" ? motor() : art(id)}
   <span><strong>${name}</strong><small>${esc(sub)}</small></span>
  </button>`;
      })
      .join("");
    wiring(states, label);
  }
  let zoom = 1,
    baseScale = 1,
    panX = 0,
    panY = 0;
  function place() {
    $("board").style.transform = `translate(${panX}px,${panY}px) scale(${zoom})`;
    $("zoom").textContent = Math.round((100 * zoom) / baseScale) + "%";
  }
  function fit() {
    const w = $("viewport").clientWidth,
      h = $("viewport").clientHeight,
      m = narrow.matches;
    if (!w) return;
    baseScale = Math.min(
      m ? 1.12 : 1.24,
      (w - (m ? 8 : 44)) / (m ? 420 : 1360),
      Math.max(m ? 0.83 : 0.74, (h - 123) / (m ? 800 : 576)),
    );
    if (!m && w < 950) baseScale = Math.max(0.69, baseScale);
    zoom = baseScale;
    panX = Math.max(4, (w - (m ? 420 : 1360) * zoom) / 2);
    panY = Math.max(m ? 56 : 72, (h - (m ? 800 : 576) * zoom) / 2);
    place();
  }
  function scaleBy(factor, x = $("viewport").clientWidth / 2, y = $("viewport").clientHeight / 2) {
    const prev = zoom;
    zoom = Math.min(2.1 * baseScale, Math.max(0.55 * baseScale, zoom * factor));
    panX = x - ((x - panX) * zoom) / prev;
    panY = y - ((y - panY) * zoom) / prev;
    place();
  }
  function pan(dx, dy) {
    const w = $("viewport").clientWidth,
      h = $("viewport").clientHeight;
    panX = Math.max(80 - $("board").offsetWidth * zoom, Math.min(w - 80, panX + dx));
    panY = Math.max(80 - $("board").offsetHeight * zoom, Math.min(h - 80, panY + dy));
    place();
  }
  $("viewport").onwheel = (e) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey)
      scaleBy(
        e.deltaY > 0 ? 0.94 : 1.06,
        e.clientX,
        e.clientY - $("viewport").getBoundingClientRect().y,
      );
    else pan(-e.deltaX, -e.deltaY);
  };
  $("viewport").onpointerdown = (e) => {
    if (e.button !== 0) return;
    const port = e.target.closest("[data-port]");
    if (!port && e.target.closest(".node,.edge")) return;
    drag = { x: e.clientX, y: e.clientY, port };
    if (!port) {
      $("viewport").classList.add("panning");
      return;
    }
    const from = port.dataset.side === "from" ? 0 : 1;
    drag.compatible = Object.entries(edges)
      .filter(([, pair]) => pair[from] === edges[port.dataset.port][from])
      .map(([id, pair]) => [id, pair[1 - from]]);
    drag.compatible.forEach(([, to]) =>
      document.querySelector('[data-node="' + to + '"]').classList.add("dest"),
    );
  };
  window.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const { x, y, port } = drag;
    if (!port) {
      pan(e.clientX - x, e.clientY - y);
      drag.x = e.clientX;
      drag.y = e.clientY;
      return;
    }
    const r = $("board").getBoundingClientRect();
    const a = port.cx.baseVal.value,
      b = port.cy.baseVal.value,
      c = (e.clientX - r.left) / zoom,
      d = (e.clientY - r.top) / zoom;
    drag.moved = Math.hypot(c - a, d - b) > 9;
    $("cable").setAttribute("d", `M${a} ${b}C${(a + c) / 2} ${b} ${(a + c) / 2} ${d} ${c} ${d}`);
  });
  function release(e) {
    if (!drag) return;
    $("viewport").classList.remove("panning");
    const { port, moved, compatible } = drag;
    drag = null;
    if (!port) return;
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
    if (edge === "source")
      return '<circle r="8" fill="#ff7129" stroke="#fff" stroke-width="2"/><circle r="3" fill="white"/>';
    const kind = {
      collect: "trace",
      samples: "trace",
      benchmark: "bench",
      get: "target",
      bind: "target",
    }[edge];
    return kind
      ? `<use href="#art-${kind}" x="-16" y="-14" width="32" height="28"/>`
      : '<use href="#bundle"/>';
  }

  function transport(ids) {
    if (reduced.matches || $("canvas").hidden) return;
    const svg = $("wires");
    const times = ids.map((_, i) => i * 0.55),
      duration = 1;
    const intake = ids.findIndex((id) => id === "bind" || id === "benchmark");
    if (intake >= 0) {
      const core = document.querySelector('[data-node="core"]');
      const delay = times[intake] * 1000;
      setTimeout(() => core.classList.add("receiving"), delay + 260);
      setTimeout(() => core.classList.remove("receiving"), delay + 1640);
    }
    svg.setCurrentTime(0);
    $("packets").innerHTML = ids
      .map((id, i) => {
        const edge = $("edge-" + id),
          path = edge.querySelector("path");
        const start = times[i];
        const tint = {
          collect: "#4792dc",
          samples: "#4792dc",
          benchmark: "var(--lav)",
          get: "#f4942c",
          bind: "#f4942c",
        }[id];
        if (tint) {
          edge.style.setProperty("--signal", tint);
          edge.style.setProperty("--flowText", "color-mix(in srgb," + tint + " 67%,var(--ink))");
        }
        setTimeout(() => edge.classList.add("active"), start * 1000);
        setTimeout(() => edge.classList.remove("active"), (start + duration) * 1000);
        return `<g class="packet" opacity="0"><animate attributeName="opacity" values="0;1;1;0" keyTimes="0;.12;.88;1" begin="${start}s" dur="${duration}s"/><g>${parcel(id)}<animateTransform attributeName="transform" type="scale" values=".45;1;1;.45" keyTimes="0;.17;.83;1" begin="${start}s" dur="${duration}s"/></g><animateMotion begin="${start}s" dur="${duration}s" path="${path.getAttribute("d")}"/></g>`;
      })
      .join("");
  }
  // Paths run in data order. Marks and packets use the same palette on both views.
  const lanes = [
    ["target", "目标", -157, -85, "M-136 -85H-119Q-111 -85 -105 -79L-85 -59Q-79 -53 -71 -53H-50"],
    ["bench", "题库", -157, 10, "M-136 10H-119Q-111 10 -105 4L-85 -16Q-79 -22 -71 -22H-50"],
    ["candidate", "候选", 157, -38, "M49 -38H136"],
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
  <path d="M14 37.6 29 29.5" stroke="#a2e5df" stroke-width="1.4" stroke-linecap="round"/>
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
  // Meter the two inputs independently. Only send a candidate after assembly.
  function animateChannels(svg, time) {
    const windows = [
      [
        [0.04, 0.69],
        [1.94, 2.57],
      ],
      [
        [0.27, 0.9],
        [2.98, 3.54],
      ],
      [[2.57, 3.09]],
    ];
    svg.querySelectorAll(".channel").forEach((group, index) => {
      const [begin, end] = windows[index].find(([, b]) => time <= b) || windows[index].at(-1);
      const progress = smooth((time - begin) / (end - begin));
      const pulse = Math.sin(progress * Math.PI);
      const glow = index === 2 ? smooth((time - 2.82) * 4.5) : pulse;
      group.querySelector(".portHalo").style.opacity = glow * 0.18;
      const face = group.querySelector(".object");
      if (index === 2) face.style.opacity = 0.48 + 0.52 * glow;
      const scale = index === 2 ? 1 + 0.17 * Math.exp(-(((time - 3) / 0.12) ** 2)) : 1 + 0.08 * pulse;
      face.style.transform = "scale(" + scale + ")";
      const line = group.querySelector(".feed"),
        dot = group.querySelector(".spark");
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
    const f = still ? 0.7 : progress,
      time = step + f;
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
    // Fade through the same projected surface so marks never pop on a stage boundary.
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
    // Loop only the motion inside the current phase. Time never advances a real stage.
    function pulse(now) {
      if (!svg.isConnected || svg.closest("[hidden]")) return;
      animateMotor(svg, step, 0.5 - 0.32 * Math.cos(now / 760));
      if (!reduced.matches) frame = requestAnimationFrame(pulse);
    }
    pulse(performance.now());
  }
  return { icon, art, motor, paint, runMotor, fit, scaleBy, transport, reduced };
}
