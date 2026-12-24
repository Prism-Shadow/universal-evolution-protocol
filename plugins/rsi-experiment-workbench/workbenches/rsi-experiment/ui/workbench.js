function createWorkbench() {
  const $ = field;
  const diagram = createDiagram(go);
  const dock = matchMedia("(min-width: 1160px)");
  const { icon, art, motor, Spring, wakeLoop } = diagram;
  const names = {
    harness: "Harness",
    adapter: "Adapter",
    trace: "Traces",
    bench: "Benchmark",
    target: "Targets",
    core: "RSI 进化引擎",
    gate: "验证与交付",
    history: "运行记录",
  };
  const start = location.hash.match(
    /^#(core|gate|trace|bench|target|harness|adapter|history)(?:\/(\d+))?$/,
  );
  let view = start?.[1] ?? "map";
  let roundNumber = Number(start?.[2]) || null;
  let presetBench = "",
    presetTarget = "",
    selectionKey = "",
    mapKey = "";
  let trail = null;
  let waiting = false;
  let frame = 0;
  let renderingSheet = false;
  const detailOpenState = new Map();
  let lastHoverContext = null;

  // ── L2 Physics-Driven Retargetable Hover Shell ─────────
  const shellAnim = {
    visible: false,
    hoveredId: null,
    pinned: false,
    openTimer: null,
    closeTimer: null,
    x: new Spring(0, { stiffness: 320, damping: 23, precision: 0.1 }),
    y: new Spring(0, { stiffness: 320, damping: 23, precision: 0.1 }),
    w: new Spring(280, { stiffness: 340, damping: 24, precision: 0.1 }),
    h: new Spring(140, { stiffness: 330, damping: 22, precision: 0.1 }),
    scale: new Spring(0.93, { stiffness: 420, damping: 21, precision: 0.0005 }),
    opacity: new Spring(0, { stiffness: 380, damping: 28, precision: 0.003 }),
  };

  function getShellPresentationRect() {
    return {
      left: shellAnim.x.value,
      top: shellAnim.y.value,
      width: shellAnim.w.value,
      height: shellAnim.h.value,
    };
  }

  function setBoardFocus(id) {
    const boardEl = $("board");
    if (!boardEl) return;
    boardEl.classList.toggle("focusing", Boolean(id));
    $("nodes")?.querySelectorAll(".node").forEach((el) => {
      el.classList.toggle("is-hovered", el.dataset.node === id);
    });
    $("wires")?.querySelectorAll(".edge").forEach((el) => {
      const rel = id && (el.dataset.from === id || el.dataset.to === id);
      el.classList.toggle("related", Boolean(rel));
    });
  }

  function stepShell(dt) {
    const shellEl = $("hover-shell");
    if (!shellEl) return false;
    const a = shellAnim.x.step(dt);
    const b = shellAnim.y.step(dt);
    const c = shellAnim.w.step(dt);
    const d = shellAnim.h.step(dt);
    const e = shellAnim.scale.step(dt);
    const f = shellAnim.opacity.step(dt);
    const vxStretch = Math.max(-0.024, Math.min(0.024, Math.abs(shellAnim.x.velocity) * 0.000018));
    const vyStretch = Math.max(-0.024, Math.min(0.024, Math.abs(shellAnim.y.velocity) * 0.000018));
    const sx = shellAnim.scale.value * (1 + vxStretch - vyStretch * 0.5);
    const sy = shellAnim.scale.value * (1 + vyStretch - vxStretch * 0.5);
    shellEl.style.transform = `translate3d(${shellAnim.x.value.toFixed(2)}px, ${shellAnim.y.value.toFixed(2)}px, 0) scale3d(${sx.toFixed(4)}, ${sy.toFixed(4)}, 1)`;
    shellEl.style.width = Math.max(120, shellAnim.w.value).toFixed(1) + "px";
    shellEl.style.height = Math.max(60, shellAnim.h.value).toFixed(1) + "px";
    shellEl.style.opacity = Math.max(0, Math.min(1, shellAnim.opacity.value)).toFixed(3);
    if (!shellAnim.visible && shellAnim.opacity.value < 0.02) {
      shellEl.classList.remove("interactive");
    }
    return a || b || c || d || e || f;
  }

  function closeHoverShell(force = false) {
    const shellEl = $("hover-shell");
    if (!shellEl || (shellAnim.pinned && !force)) return;
    clearTimeout(shellAnim.openTimer);
    clearTimeout(shellAnim.closeTimer);
    const prevId = shellAnim.hoveredId;
    shellAnim.pinned = false;
    shellAnim.hoveredId = null;
    setBoardFocus(null);
    if (!shellAnim.visible) return;
    shellAnim.visible = false;
    shellEl.classList.remove("interactive");
    const originEl = prevId ? $("nodes")?.querySelector(`[data-node="${prevId}"]`) : null;
    if (originEl && typeof originEl.getBoundingClientRect === "function") {
      const r = originEl.getBoundingClientRect();
      shellAnim.x.set(r.left, { stiffness: 360, damping: 28 });
      shellAnim.y.set(r.top, { stiffness: 360, damping: 28 });
      shellAnim.w.set(r.width, { stiffness: 360, damping: 28 });
      shellAnim.h.set(r.height, { stiffness: 360, damping: 28 });
    }
    shellAnim.scale.set(0.93, { stiffness: 380, damping: 28 });
    shellAnim.opacity.set(0, { stiffness: 420, damping: 30 });
    wakeLoop(stepShell);
  }

  function scheduleHoverClose() {
    if (shellAnim.pinned) return;
    clearTimeout(shellAnim.openTimer);
    clearTimeout(shellAnim.closeTimer);
    shellAnim.closeTimer = setTimeout(() => closeHoverShell(false), 160);
  }

  function computeShellRect(id, rect, width, naturalHeight) {
    const margin = 14;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 760;
    const height = Math.min(naturalHeight, vh - 2 * margin);
    let left, top;
    if (id === "bench") {
      if (rect.right + 12 + width < vw - margin) {
        left = rect.right + 10;
        top = Math.max(54, rect.top - 2);
      } else {
        left = Math.min(vw - width - margin, rect.left - 4);
        top = rect.top - 2;
      }
    } else if (id === "trace") {
      if (rect.left - 12 - width > margin) {
        left = rect.left - width - 10;
        top = Math.max(54, rect.top - 2);
      } else {
        left = Math.max(margin, rect.left - 4);
        top = rect.top - 2;
      }
    } else {
      left = rect.left + (rect.width - width) / 2;
      left = Math.max(margin, Math.min(vw - width - margin, left));
      top = rect.top - 2;
      if (top + height > vh - 72) {
        top = Math.max(54, rect.bottom - height + 2);
      }
    }
    top = Math.max(margin, Math.min(vh - height - margin, top));
    return { left: Math.round(left), top: Math.round(top), height };
  }

  // ── L3 Interruptible Shared-Surface Spring Transition ──
  const pageMorph = {
    mode: "map",
    originId: null,
    active: false,
    progress: new Spring(0, { stiffness: 280, damping: 24, precision: 0.001 }),
    x: new Spring(0, { stiffness: 300, damping: 24, precision: 0.1 }),
    y: new Spring(0, { stiffness: 300, damping: 24, precision: 0.1 }),
    w: new Spring(240, { stiffness: 300, damping: 24, precision: 0.1 }),
    h: new Spring(150, { stiffness: 300, damping: 24, precision: 0.1 }),
    r: new Spring(14, { stiffness: 300, damping: 24, precision: 0.05 }),
  };

  function getDetailTargetRect() {
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 760;
    const w = Math.min(1040, vw - 44);
    const left = (vw - w) / 2;
    const top = 64;
    const h = Math.min(vh - 92, 620);
    return { left, top, width: w, height: h };
  }

  function stepPageMorph(dt) {
    const canvasEl = $("canvas");
    const pageEl = $("page");
    const ghostEl = $("morph-ghost");
    if (!canvasEl || !pageEl || !ghostEl) return false;
    const pMoving = pageMorph.progress.step(dt);
    const ax = pageMorph.x.step(dt);
    const ay = pageMorph.y.step(dt);
    const aw = pageMorph.w.step(dt);
    const ah = pageMorph.h.step(dt);
    const ar = pageMorph.r.step(dt);
    const p = Math.max(0, Math.min(1.15, pageMorph.progress.value));
    const clamped = Math.max(0, Math.min(1, p));

    const canvasScale = 1 - clamped * 0.025;
    canvasEl.style.transform = `scale3d(${canvasScale.toFixed(4)}, ${canvasScale.toFixed(4)}, 1)`;
    canvasEl.style.opacity = (1 - Math.min(1, clamped * 1.15)).toFixed(3);
    canvasEl.style.pointerEvents = clamped > 0.3 ? "none" : "auto";

    const ghostAlpha =
      pageMorph.mode === "detail"
        ? Math.max(0, 1 - Math.max(0, (clamped - 0.55) / 0.45))
        : Math.max(0, Math.min(1, clamped * 1.6));
    const moving = pMoving || ax || ay || aw || ah || ar;
    if (moving && ghostAlpha > 0.01) {
      ghostEl.style.display = "block";
      ghostEl.style.transform = `translate3d(${pageMorph.x.value.toFixed(2)}px, ${pageMorph.y.value.toFixed(2)}px, 0)`;
      ghostEl.style.width = Math.max(40, pageMorph.w.value).toFixed(1) + "px";
      ghostEl.style.height = Math.max(40, pageMorph.h.value).toFixed(1) + "px";
      ghostEl.style.borderRadius = Math.max(8, pageMorph.r.value).toFixed(1) + "px";
      ghostEl.style.opacity = ghostAlpha.toFixed(3);
    } else {
      ghostEl.style.display = "none";
    }

    const pageAlpha = Math.max(0, Math.min(1, (clamped - 0.25) / 0.72));
    pageEl.style.opacity = pageAlpha.toFixed(3);
    const inner = pageEl.firstElementChild;
    if (inner) {
      const dy = (1 - p) * 18;
      const sc = 0.97 + p * 0.03;
      inner.style.transform = `translate3d(0, ${dy.toFixed(2)}px, 0) scale3d(${sc.toFixed(4)}, ${sc.toFixed(4)}, 1)`;
    }

    if (!moving) {
      pageMorph.active = false;
      ghostEl.style.display = "none";
      if (pageMorph.mode === "map") {
        pageEl.hidden = true;
        pageEl.style.opacity = "";
        canvasEl.hidden = false;
        canvasEl.style.transform = "";
        canvasEl.style.opacity = "";
        canvasEl.style.pointerEvents = "auto";
      } else {
        canvasEl.hidden = true;
        canvasEl.style.transform = "";
        canvasEl.style.opacity = "";
        pageEl.hidden = false;
        pageEl.style.opacity = "";
        if (inner) inner.style.transform = "";
      }
    }
    return moving;
  }

  diagram.setOnInteract?.(() => closeHoverShell(true));
  $("hover-shell")?.addEventListener("pointerenter", () => clearTimeout(shellAnim.closeTimer));
  $("hover-shell")?.addEventListener("pointerleave", () => scheduleHoverClose());

  function detailKey(det) {
    if (!det) return "";
    if (det.dataset?.detailId) return `id:${det.dataset.detailId}`;
    if (det.id) return `#${det.id}`;
    const sum = det.querySelector(":scope > summary")?.textContent?.trim();
    if (!sum) return "";
    const parentDet = det.parentElement?.closest("details");
    const parentSum = parentDet?.querySelector(":scope > summary")?.textContent?.trim() || "";
    const section =
      det.closest("article, section")?.querySelector("h2, h3")?.textContent?.trim() || "";
    const sessKey = det.closest("[data-session-key]")?.dataset?.sessionKey || "";
    return `${view}:${section}:${sessKey}:${parentSum}:${sum}`;
  }

  $("page")?.addEventListener(
    "toggle",
    (e) => {
      if (renderingSheet) return;
      const det = e.target;
      if (!det || det.tagName !== "DETAILS") return;
      if (det.open && det.dataset.skill) void loadSkill(det);
      const key = detailKey(det);
      if (!key) return;
      detailOpenState.set(key, Boolean(det.open));
    },
    true,
  );

  const btn = (title, action, glyph = "", type = "btn", disabled = false, hint = "") =>
    `<button class="${type}" data-workbench-action="${esc(action)}" ${disabled ? "disabled" : ""}${hint ? ` title="${esc(hint)}"` : ""}>${glyph ? icon(glyph) : ""}${esc(title)}</button>`;
  const primary = (title, action, glyph = "arrow", disabled = false, hint = "") =>
    btn(title, action, glyph, disabled ? "btn" : "primary", disabled, hint);
  const command = (title, action, type = "btn", disabled = false, hint = "") =>
    `<button class="${type}" data-action="${action}" ${disabled ? "disabled" : ""}${hint ? ` title="${esc(hint)}"` : ""}>${esc(title)}</button>`;
  const pill = (title, type = "") => `<span class="pill ${type}">${esc(title)}</span>`;
  const facts = (...pairs) =>
    `<dl class="factGrid">${pairs
      .map(
        ([k, v, style]) =>
          `<div><dt>${esc(k)}</dt><dd class="${style || ""}">${esc(v ?? "—")}</dd></div>`,
      )
      .join("")}</dl>`;
  const empty = (id, title, desc, actions = "") =>
    `<div class="panel emptyMsg">${art(id)}<h2>${esc(title)}</h2><p>${esc(desc)}</p><div class="actions">${actions}</div></div>`;
  const item = (glyph, title, desc, ...actions) =>
    `<div>${glyph}<div class="grow"><b>${esc(title)}</b><small>${esc(desc)}</small></div><div class="actions">${actions.join("")}</div></div>`;
  const source = () => state.sources?.find((s) => s.source_id === state.selection?.selected_source_id);
  const readyBenches = () => (state.benchmarks ?? []).filter(usableBenchmark);
  const display = (s) =>
    s?.harness_type === "codex" || s?.harness_type === "codex_cli"
      ? "Codex CLI"
      : s?.harness_type || s?.source_id || "";
  const targetName = (exp) => exp.target_id || exp.skill_name;
  const hasScope = (scope) => state.session?.scopes?.includes(scope) === true;
  const canRun = () => hasScope("experiment:run");
  const isReadOnlyRound = (exp, r) =>
    ["observe", "comparison"].includes(exp?.verification_mode) || r?.diagnostic_policy === "observe";
  const isPushOnlyExp = (exp) =>
    Array.isArray(exp?.connection_modes) && !exp.connection_modes.includes("pull");

  function canOpenDelivery(r) {
    return !!(r?.stages?.holdout_eval?.status === "completed" || r?.deployed || r?.proof_sha256);
  }

  function canStartNextRound(exp, r, p) {
    if (!exp || !r || exp.current_round !== r.round || !canRun() || exp.active_run || p?.run) return false;
    if (r.status === "paused") return false;
    if (p?.failed || r.status === "failed") return true;
    if (!p?.done) return false;
    if (r.deployed) return true;
    if (r.gate_status === "rejected" || r.gate_status === "overridden" || r.status === "gate_rejected") return true;
    if (["no_change", "diagnosis_only", "cancelled", "compared"].includes(r.status)) return true;
    if (isReadOnlyRound(exp, r) || isPushOnlyExp(exp)) return true;
    return false;
  }

  function nextRoundBlockReason(exp, r, p) {
    if (exp?.active_run || p?.run) return "本轮正在执行中，暂不可开启下一轮";
    if (r?.status === "paused") return "本轮已暂停，请先继续验证或结束本轮";
    if (!canRun()) return "当前连接只有查看权限";
    if (r?.gate_status === "approved" && !r?.deployed) return "请先完成本轮写回验证后再开启下一轮";
    return "需待本轮完成写回、失败或进入终态后开启下一轮";
  }
  const localTime = (ts) => {
    const d = new Date(ts);
    return ts && Number.isFinite(d.getTime())
      ? d.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })
      : "";
  };
  const clock = (ts) => {
    const d = new Date(ts);
    return Number.isFinite(d.getTime()) ? d.toLocaleTimeString("zh-CN", { hour12: false }) : "—";
  };

  function targets() {
    const list = collectTargetsByKind();
    const ids = new Set(list.filter((t) => !t.scope || t.scope === "default").map((t) => t.target_id));
    for (const name of collectSkillNames()) {
      if (!ids.has("skill:" + name))
        list.push({ kind: "skill", target_id: "skill:" + name, skillName: name });
    }
    return list;
  }

  function gateLabel(r) {
    if (r?.status === "diagnosis_only") return "仅诊断 · 保留原版";
    if (r?.status === "compared") return "已完成只读对照";
    if (r?.status === "cancelled") return "已结束 · 保留进度";
    if (r?.status === "paused") return "已暂停";
    if (r?.status === "no_change") return "无需改动";
    if (r?.deployed) return "已写回";
    if (r?.gate_status === "rejected") return "未通过验证";
    if (r?.gate_status === "approved") return "验证通过";
    if (r?.gate_status === "overridden") return "人工覆盖";
    return r?.candidate_hash ? "等待验证" : "等待候选";
  }

  function formatRuntimeModel(runtime) {
    const id = runtime?.model_id || "默认模型";
    return runtime?.model_id && runtime?.thinking ? `${id} (${runtime.thinking})` : id;
  }

  function formatEvalEnv(env, detailed = false) {
    if (env === "platform_mirror") {
      return detailed ? "服务端隔离容器 · platform_mirror" : "服务端隔离容器";
    }
    if (env === "target_harness") {
      return detailed ? "本机被测环境 · target_harness" : "本机被测环境";
    }
    return env || "服务默认";
  }

  function formatAlgorithm(exp, r, detailed = false) {
    if (exp?.verification_mode === "comparison") return "固定版本复验";
    const name = r?.algorithm || exp?.algorithm || "default";
    const ver = r?.algorithm_version ?? exp?.algorithm_version;
    if (detailed && typeof formatAlgorithmLabel === "function") return formatAlgorithmLabel(name, ver);
    const listed = state?.session?.features?.experiment_algorithms;
    const item = Array.isArray(listed) ? listed.find((a) => a?.name === name) : null;
    const display = item?.display_name || {
      skillopt: "SkillOpt", uepopt: "UEPOpt", gepa: "GEPA", reflexion: "Reflexion", "grid-search": "Grid Search",
    }[name] || name;
    return display;
  }

  function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "—";
    if (ms < 1000) return `${Math.round(ms)}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
  }

  function summarizeRoundCost(r) {
    if (!r) return { hasAny: false, durationText: "—", tokenText: "—", modelOverheadText: "—", compactText: "—", stageBreakdown: "" };
    // The four stage snapshots exclude earlier proposals. For planned runs
    // only the ledger includes all attempts, grading and model retries.
    if (r.max_trials != null) {
      const usage = r.recorded_usage;
      const hasAny = usage?.input != null && usage.output != null;
      return { hasAny, compactText: hasAny ? (usage.input + usage.output) + " tok" +
        (usage.missing_usage ? " · 仅已知用量" : "") : "—" };
    }
    const slots = [
      ["基准评测", [r.diagnostic_baseline_metrics]],
      ["缺陷诊断", [r.diagnose_metrics]],
      ["生成与复测", [r.propose_metrics, r.diagnostic_candidate_metrics]],
      ["测试集与门禁", [r.holdout_baseline_metrics, r.holdout_candidate_metrics]],
    ];
    let totalMs = 0;
    let hasMs = false;
    let totalIn = 0;
    let totalOut = 0;
    let hasTok = false;
    const parts = [];
    for (const [label, list] of slots) {
      let slotMs = 0;
      let slotHasMs = false;
      let slotTok = 0;
      let slotHasTok = false;
      for (const m of list) {
        if (!m) continue;
        if (Number.isFinite(m.duration_ms)) {
          slotMs += m.duration_ms;
          totalMs += m.duration_ms;
          slotHasMs = true;
          hasMs = true;
        }
        if (m.tokens && Number.isFinite(m.tokens.input) && Number.isFinite(m.tokens.output)) {
          const t = m.tokens.input + m.tokens.output;
          slotTok += t;
          totalIn += m.tokens.input;
          totalOut += m.tokens.output;
          slotHasTok = true;
          hasTok = true;
        }
      }
      if (slotHasMs || slotHasTok) {
        const segs = [];
        if (slotHasMs) segs.push(formatDuration(slotMs));
        if (slotHasTok && slotTok > 0) segs.push(`${slotTok} tok`);
        if (segs.length) parts.push(`${label} ${segs.join(" / ")}`);
      }
    }
    let modelMs = 0;
    let modelHasMs = false;
    let modelTok = 0;
    let modelHasTok = false;
    for (const m of [r.diagnose_metrics, r.propose_metrics]) {
      if (!m) continue;
      if (Number.isFinite(m.duration_ms)) {
        modelMs += m.duration_ms;
        modelHasMs = true;
      }
      if (m.tokens && Number.isFinite(m.tokens.input) && Number.isFinite(m.tokens.output)) {
        modelTok += m.tokens.input + m.tokens.output;
        modelHasTok = true;
      }
    }
    const modelSegs = [];
    if (modelHasMs) modelSegs.push(formatDuration(modelMs));
    if (modelHasTok && modelTok > 0) modelSegs.push(`${modelTok} tok`);
    const totalTok = totalIn + totalOut;
    const durationText = hasMs ? formatDuration(totalMs) : "—";
    const tokenText = hasTok && totalTok > 0 ? `${totalTok} (输入 ${totalIn} / 输出 ${totalOut})` : "—";
    const compactSegs = [];
    if (hasMs) compactSegs.push(durationText);
    if (hasTok && totalTok > 0) compactSegs.push(`${totalTok} tok`);
    return {
      hasAny: hasMs || (hasTok && totalTok > 0),
      durationText,
      tokenText,
      modelOverheadText: modelSegs.join(" / ") || "—",
      compactText: compactSegs.join(" · ") || "—",
      stageBreakdown: parts.join(" · "),
    };
  }

  function gateReasonSummary(r) {
    if (!r) return "";
    if (r.regressions?.length) return `${r.regressions.length} 道测试集题目退步`;
    const reasons = new Set(r.gate_reasons || []);
    if (reasons.has("score_not_improved")) return "分数未提升";
    if (reasons.has("pareto_not_improved")) return "未达帕累托改进";
    if ([...reasons].some((x) => String(x).startsWith("regressions_present"))) return "存在单题退步";
    if (reasons.size) return [...reasons].join("、");
    if (r.gate_status === "rejected") {
      const [hBase, hCand] = trajectory.scores(r, true);
      const [dBase, dCand] = trajectory.scores(r, false);
      const base = Number.isFinite(hBase) && Number.isFinite(hCand) ? hBase : dBase;
      const cand = Number.isFinite(hBase) && Number.isFinite(hCand) ? hCand : dCand;
      if (Number.isFinite(base) && Number.isFinite(cand)) {
        return cand < base ? "分数下降" : "分数未提升";
      }
      return "未达门禁条件";
    }
    return "";
  }

  function deliveryStatusNotes(r) {
    if (["diagnosis_only", "cancelled", "compared"].includes(r?.status) || r?.diagnostic_policy === "observe") {
      return { footLeft: gateLabel(r), footRight: "不签发凭证", footTone: "", hoverWrite: "保留原版", hoverTone: "" };
    }
    const proofText = r?.proof_sha256 ? "Proof ✓" : r?.gate_status === "rejected" ? "未签发凭证" : r?.status === "no_change" ? "跳过测试集" : "待签发";
    if (r?.status === "no_change") {
      return { footLeft: "本轮无需写回", footRight: proofText, footTone: "", hoverWrite: "本轮无需写回", hoverTone: "" };
    }
    if (r?.deployed) {
      return {
        footLeft: "已写回生效",
        footRight: r.proof_sha256 ? "Proof ✓" : "已覆盖写回",
        footTone: "ok",
        hoverWrite: `已写回 (${r.deployed.request_id || "OK"})`,
        hoverTone: "good",
      };
    }
    if (r?.gate_status === "rejected") {
      const reason = gateReasonSummary(r) || "未达门禁条件";
      return {
        footLeft: `原因 · ${reason}`,
        footRight: proofText,
        footTone: "bad",
        hoverWrite: "门禁已拦截",
        hoverTone: "bad",
      };
    }
    if (r?.gate_status === "approved" || r?.gate_status === "overridden") {
      return {
        footLeft: "需人工确认写回",
        footRight: proofText,
        footTone: "",
        hoverWrite: "需人工确认写回",
        hoverTone: "",
      };
    }
    return {
      footLeft: "验证通过后可写回",
      footRight: proofText,
      footTone: "",
      hoverWrite: "等待测试集验证",
      hoverTone: "",
    };
  }

  function computeLineDiff(baseStr, candStr) {
    const a = String(baseStr ?? "").split(/\r?\n/);
    const b = String(candStr ?? "").split(/\r?\n/);
    let prefix = 0;
    const minLen = Math.min(a.length, b.length);
    while (prefix < minLen && a[prefix] === b[prefix]) prefix += 1;
    let suffix = 0;
    while (
      suffix < minLen - prefix &&
      a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
    ) {
      suffix += 1;
    }
    const ops = [];
    for (let i = 0; i < prefix; i += 1) {
      ops.push({ type: "ctx", oldLine: i + 1, newLine: i + 1, text: a[i] });
    }
    const midA = a.slice(prefix, a.length - suffix);
    const midB = b.slice(prefix, b.length - suffix);
    const m = midA.length;
    const n = midB.length;
    if (m === 0) {
      for (let j = 0; j < n; j += 1) {
        ops.push({ type: "add", newLine: prefix + j + 1, text: midB[j] });
      }
    } else if (n === 0) {
      for (let i = 0; i < m; i += 1) {
        ops.push({ type: "del", oldLine: prefix + i + 1, text: midA[i] });
      }
    } else if (m * n <= 250000) {
      const cols = n + 1;
      const dp = new Int32Array((m + 1) * cols);
      for (let i = m - 1; i >= 0; i -= 1) {
        const rowOffset = i * cols;
        const nextRowOffset = (i + 1) * cols;
        for (let j = n - 1; j >= 0; j -= 1) {
          dp[rowOffset + j] =
            midA[i] === midB[j]
              ? dp[nextRowOffset + j + 1] + 1
              : Math.max(dp[nextRowOffset + j], dp[rowOffset + j + 1]);
        }
      }
      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (midA[i] === midB[j]) {
          ops.push({ type: "ctx", oldLine: prefix + i + 1, newLine: prefix + j + 1, text: midA[i] });
          i += 1;
          j += 1;
        } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
          ops.push({ type: "del", oldLine: prefix + i + 1, text: midA[i] });
          i += 1;
        } else {
          ops.push({ type: "add", newLine: prefix + j + 1, text: midB[j] });
          j += 1;
        }
      }
      while (i < m) {
        ops.push({ type: "del", oldLine: prefix + i + 1, text: midA[i] });
        i += 1;
      }
      while (j < n) {
        ops.push({ type: "add", newLine: prefix + j + 1, text: midB[j] });
        j += 1;
      }
    } else {
      for (let i = 0; i < m; i += 1) {
        ops.push({ type: "del", oldLine: prefix + i + 1, text: midA[i] });
      }
      for (let j = 0; j < n; j += 1) {
        ops.push({ type: "add", newLine: prefix + j + 1, text: midB[j] });
      }
    }
    for (let k = 0; k < suffix; k += 1) {
      const oldIdx = a.length - suffix + k;
      const newIdx = b.length - suffix + k;
      ops.push({ type: "ctx", oldLine: oldIdx + 1, newLine: newIdx + 1, text: a[oldIdx] });
    }
    return ops;
  }

  function renderContentDiff(baseVal, candVal, round) {
    if (baseVal === undefined || baseVal === null || candVal === undefined || candVal === null) {
      return "";
    }
    const formatVal = (v) => (typeof v === "string" ? v : pretty(v));
    const baseStr = formatVal(baseVal);
    const candStr = formatVal(candVal);
    if (baseStr === candStr) return "";
    const ops = computeLineDiff(baseStr, candStr);
    let added = 0;
    let removed = 0;
    for (const op of ops) {
      if (op.type === "add") added += 1;
      else if (op.type === "del") removed += 1;
    }
    const renderOp = (op) =>
      `<div class="diff-line ${op.type}"><span class="diff-num">${op.oldLine ?? ""}</span><span class="diff-num">${op.newLine ?? ""}</span><span class="diff-sign">${op.type === "add" ? "+" : op.type === "del" ? "-" : " "}</span><span class="diff-code">${esc(op.text)}</span></div>`;
    const chunks = [];
    let idx = 0;
    while (idx < ops.length) {
      if (ops[idx].type !== "ctx") {
        chunks.push(renderOp(ops[idx]));
        idx += 1;
        continue;
      }
      const start = idx;
      while (idx < ops.length && ops[idx].type === "ctx") idx += 1;
      const len = idx - start;
      if (len <= 6) {
        for (let k = start; k < idx; k += 1) chunks.push(renderOp(ops[k]));
      } else if (start === 0) {
        const hidden = len - 3;
        chunks.push(`<div class="diff-fold">⋯ 省略 ${hidden} 行未改动内容 ⋯</div>`);
        for (let k = idx - 3; k < idx; k += 1) chunks.push(renderOp(ops[k]));
      } else if (idx === ops.length) {
        const hidden = len - 3;
        for (let k = start; k < start + 3; k += 1) chunks.push(renderOp(ops[k]));
        chunks.push(`<div class="diff-fold">⋯ 省略 ${hidden} 行未改动内容 ⋯</div>`);
      } else {
        const hidden = len - 6;
        for (let k = start; k < start + 3; k += 1) chunks.push(renderOp(ops[k]));
        chunks.push(`<div class="diff-fold">⋯ 省略 ${hidden} 行未改动内容 ⋯</div>`);
        for (let k = idx - 3; k < idx; k += 1) chunks.push(renderOp(ops[k]));
      }
    }
    return `<details open class="diff-details" data-detail-id="diff-val-${esc(round)}"><summary>修改前后对比 (Diff) · +${added} / -${removed} 行</summary><div class="diff-view">${chunks.join("")}</div></details>`;
  }

  function next() {
    if (!state.session || !source()) return ["连接环境", "harness"];
    if (state.active_experiment) return ["查看实验", "core"];
    if (!readyBenches().length) return ["导入题库", "bench"];
    return ["选择实验目标", "target"];
  }

  function buildStageMiniBar(r, p) {
    const labels = ["基准", "诊断", "改写", "测试集"];
    const amt = p?.total ? Math.min(100, Math.round((p.count / p.total) * 100)) : 35;
    return `<div class="stage-bars">${STAGES.map((st, i) => {
      const done = p?.run ? i < p.step : r?.stages?.[st.key]?.status === "completed";
      const isNow = p?.run && i === p.step;
      const isFail = !p?.run && p?.failed && i === p.step;
      const cls = isFail ? "fail" : isNow ? "now" : done ? "done" : "";
      return `<div class="st-col ${cls}"><span class="st-seg ${cls}"><i${isNow ? ` style="width:${amt}%"` : ""}></i></span><span class="st-lbl">${labels[i]}</span></div>`;
    }).join("")}</div>`;
  }

  function buildBenchDots(exp, r) {
    const diagIds = exp?.split?.diagnostic ?? [];
    const holdIds = exp?.split?.holdout ?? [];
    if (!diagIds.length && !holdIds.length) {
      const benches = state.benchmarks ?? [];
      const usable = readyBenches();
      return `<div class="kv-list">
        <div class="kv-row"><span class="k">可用题库</span><span class="v mono">${usable.length} / ${benches.length} 套</span></div>
        <div class="kv-row"><span class="k">切分要求</span><span class="v sub">≥ 2 题 (训练集+测试集)</span></div>
      </div><div class="n-foot-note"><span>点击导入或管理题库</span></div>`;
    }
    const dBase = r?.diagnostic_case_scores?.baseline ?? [];
    const dCand = r?.diagnostic_case_scores?.candidate ?? [];
    const hBase = r?.holdout_case_scores?.baseline ?? [];
    const hCand = r?.holdout_case_scores?.candidate ?? [];
    const comps = r?.case_comparisons ?? [];
    const renderDots = (ids, isHoldout) => {
      const shown = ids.slice(0, 8);
      let doneCnt = 0;
      const dots = shown.map((cid) => {
        if (isHoldout) {
          const comp = comps.find((x) => x.case_id === cid);
          const hc = hCand.find((x) => x.case_id === cid);
          const hb = hBase.find((x) => x.case_id === cid);
          if (comp || hc || hb) doneCnt += 1;
          if (comp?.regression) return '<i class="sp-dot fail"></i>';
          if (comp && Number.isFinite(comp.delta) && comp.delta < 0) return '<i class="sp-dot warn"></i>';
          if (comp || hc) return '<i class="sp-dot pass"></i>';
          return '<i class="sp-dot pend"></i>';
        }
        const dc = dCand.find((x) => x.case_id === cid);
        const db = dBase.find((x) => x.case_id === cid);
        if (dc || db) doneCnt += 1;
        if (dc && db && dc.score < db.score) return '<i class="sp-dot warn"></i>';
        if (dc || db) return '<i class="sp-dot pass"></i>';
        return '<i class="sp-dot pend"></i>';
      });
      return { html: dots.join(""), done: doneCnt, total: ids.length };
    };
    const dRes = renderDots(diagIds, false);
    const hRes = renderDots(holdIds, true);
    const sha = exp.benchmark_content_sha256 ? exp.benchmark_content_sha256.slice(0, 8) : "—";
    const regCount = r?.regressions?.length ?? 0;
    return `<div class="split-prog">
      <div class="sp-row"><span>训练集</span><div class="sp-dots">${dRes.html}</div><span>已测 ${dRes.done}/${dRes.total}</span></div>
      <div class="sp-row"><span>测试集</span><div class="sp-dots">${hRes.html}</div><span${regCount ? ' class="bad"' : ""}>已测 ${hRes.done}/${hRes.total}</span></div>
    </div>
    <div class="n-foot-note"><span>${esc(exp.runs_per_case ?? 2)} runs/题 · ${regCount ? regCount + " 退步" : "0 退步"}</span><span class="hi">${esc(sha)}</span></div>`;
  }

  function buildHoverSpec(id, ctx) {
    const { exp, round, progress, s, healthy, sessions, benches, usableBenches, resources } = ctx;
    const skills = collectSkillNames(sessions || []);
    const l3Url = state.connection?.l3_url || "未连接";

    if (id === "harness") {
      if (!s) {
        return {
          title: "Harness",
          sub: state.session ? "尚未注册来源" : "等待连接进化服务",
          badge: [state.session ? "待接入" : "未连接", ""],
          kv: [
            ["L3 地址", l3Url, Boolean(state.connection?.l3_url)],
            ["状态", state.session ? "已登录，请添加被测环境" : "可启动本机 RSI 或配置远程连接"],
          ],
          rows: [],
          action: state.session
            ? { label: "添加来源", attr: 'data-action="new-source"', primary: true }
            : { label: "启动本机 RSI", attr: 'data-action="start-local-rsi"', primary: true },
        };
      }
      return {
        title: "Harness",
        sub: `${display(s)} · ${s.access_level || "gray_box"}`,
        badge: [healthy ? "在线" : healthy === false ? "异常" : "未知", healthy ? "ok" : healthy === false ? "bad" : ""],
        kv: [
          ["Source ID", s.source_id, true],
          ["L3 地址", l3Url, true],
          ["连接模式", (s.connection_modes || []).join(" + ") || "—"],
          ["来源数量", `${state.sources?.length ?? 0} 个已注册`],
        ],
        rows: [
          [
            "已发现 Skills",
            skills.length ? skills.slice(0, 3).join(", ") + (skills.length > 3 ? ` +${skills.length - 3}` : "") : "暂未扫描到",
            skills.length ? "good" : "",
          ],
        ],
        action: { label: "接入外部 Agent", attr: 'data-action="open-agent-onboard"' },
      };
    }

    if (id === "adapter") {
      const errMsg = state.active_source_health && !healthy ? state.active_source_health.error?.message : "";
      const byKind = { skill: 0, prompt: 0, loop: 0 };
      for (const t of resources) if (t.kind in byKind) byKind[t.kind] += 1;
      return {
        title: "Adapter",
        sub: s?.endpoint_url || (s ? s.source_id : "未连接"),
        badge: [healthy ? "健康" : healthy === false ? "异常" : "等待连接", healthy ? "ok" : healthy === false ? "bad" : ""],
        kv: [
          ["Endpoint", s?.endpoint_url || "仅推送 (push-only)", Boolean(s?.endpoint_url)],
          ["扫描资产", `Skill ${byKind.skill} · Prompt ${byKind.prompt} · Loop ${byKind.loop}`],
          ...(errMsg ? [["异常信息", errMsg]] : []),
        ],
        rows: resources.slice(0, 3).map((t) => [
          t.target_id,
          `${t.kind || "skill"} · gen ${t.current_version?.generation ?? 0}`,
          "",
        ]),
        action: s ? { label: "检查连接", attr: 'data-action="check-health"' } : { label: "配置连接", attr: 'data-action="open-l3"' },
      };
    }

    if (id === "trace") {
      const list = sessions ?? [];
      return {
        title: "Traces",
        sub: "近期执行会话与种子轨迹",
        badge: [state.recent_sessions_error ? "暂不可用" : `${list.length} 条`, state.recent_sessions_error ? "bad" : ""],
        kv: [
          ["会话总量", `${list.length} 条近期记录`],
          ["活跃 Skills", skills.length ? `${skills.length} 个` : "—"],
          ...(exp?.seed_session_ids?.length ? [["种子诊断", `已注入 ${exp.seed_session_ids.length} 条`]] : []),
        ],
        rows: list.slice(0, 3).map((sess) => [
          shortSessionId(sess.session_id),
          (sess.active_skills ?? []).map(skillNameOf).filter(Boolean).slice(0, 2).join(", ") || sess.source_id || "—",
          "",
        ]),
        action: { label: "同步本机会话", attr: 'data-action="sync-sessions"' },
      };
    }

    if (id === "bench") {
      const activeB =
        (exp && benches.find((b) => b.benchmark_id === exp.benchmark_id)) ||
        state.active_benchmark ||
        usableBenches[0] ||
        benches[0];
      const diagLen = exp?.split?.diagnostic?.length ?? null;
      const holdLen = exp?.split?.holdout?.length ?? null;
      const comps = round?.case_comparisons ?? [];
      return {
        title: "Benchmark",
        sub: activeB ? activeB.title || activeB.benchmark_id : "尚未导入题库",
        badge: [
          exp?.split_locked ? "分组已锁定" : usableBenches.length ? `${usableBenches.length} 套可用` : "待导入",
          exp?.split_locked ? "" : usableBenches.length ? "ok" : "",
        ],
        kv: [
          ["题库 ID", exp?.benchmark_id || activeB?.benchmark_id || "—", Boolean(exp?.benchmark_id || activeB?.benchmark_id)],
          [
            "题集切分",
            diagLen != null
              ? `训练集 ${diagLen} 题 · 测试集 ${holdLen} 题 · ${exp?.runs_per_case ?? 2} runs/题`
              : `${benches.length} 套已导入`,
          ],
          ...(exp?.benchmark_content_sha256 ? [["SHA-256", exp.benchmark_content_sha256.slice(0, 12), true]] : []),
        ],
        rows: comps.slice(0, 3).map((c) => {
          const d = Number.isFinite(c.delta) ? (c.delta > 0 ? "+" : "") + scoreText(c.delta) : "—";
          return [
            c.case_id,
            `${scoreText(c.baseline_score)} → ${scoreText(c.candidate_score)} (${d})`,
            c.regression ? "bad" : c.delta > 0 ? "good" : "",
          ];
        }),
        action: usableBenches.length
          ? { label: "导入新题库", attr: 'data-action="open-benchmark"' }
          : { label: "导入入门题库", attr: 'data-action="import-starter-bench"', primary: true },
      };
    }

    if (id === "target") {
      const activeT = ctx.activeTargetObj;
      const byKind = { skill: 0, prompt: 0, loop: 0 };
      for (const t of resources) if (t.kind in byKind) byKind[t.kind] += 1;
      return {
        title: "Targets",
        sub: exp ? targetName(exp) : `${resources.length} 个可进化目标`,
        badge: [
          activeT?.current_version?.generation != null ? `gen ${activeT.current_version.generation}` : `${resources.length} 个`,
          "",
        ],
        kv: [
          ["目标 ID", exp ? targetName(exp) : activeT?.target_id || "—", Boolean(exp || activeT)],
          ["资产分布", `Skill ${byKind.skill} · Prompt ${byKind.prompt} · Loop ${byKind.loop}`],
          ...(round?.candidate_hash ? [["候选哈希", String(round.candidate_hash).slice(0, 12), true]] : []),
        ],
        rows: resources.slice(0, 3).map((t) => [
          t.target_id,
          `${t.kind || "skill"} · gen ${t.current_version?.generation ?? 0}`,
          exp && t.target_id === exp.target_id && (t.scope || "default") === (exp.scope || "default") ? "live" : "",
        ]),
        action: exp?.target_id
          ? { label: "检查目标资产", attr: `data-action="inspect-target" data-target="${esc(exp.target_id)}" data-scope="${esc(exp.scope || "default")}"` }
          : { label: "手动创建实验", attr: 'data-workbench-action="configure"' },
      };
    }

    if (id === "core") {
      if (!exp || !round) {
        return {
          title: "RSI 进化引擎",
          sub: "等待绑定实验目标与题库",
          badge: ["待配置", ""],
          kv: [
            ["实验数量", `${state.experiments?.length ?? 0} 个历史实验`],
            ["下一步", next()[0]],
          ],
          rows: [],
          action: { label: next()[0], attr: `data-workbench-action="${next()[1]}"`, primary: true },
        };
      }
      const stLabel = (st) => {
        const sVal = round.stages?.[st.key]?.status;
        if (progress?.run && STAGES[progress.step]?.key === st.key) {
          return [progress.total ? `进行中 · ${progress.count}/${progress.total}` : "进行中", "live"];
        }
        if (sVal === "completed") return ["已完成", "good"];
        if (sVal === "failed") return ["失败", "bad"];
        if (sVal === "skipped") return ["已跳过", ""];
        return ["待运行", ""];
      };
      const curAction = progress?.run
        ? { label: "暂停运行", attr: 'data-action="pause-run"', primary: true }
        : progress?.done
          ? canOpenDelivery(round)
            ? { label: "验证与交付", attr: 'data-workbench-action="gate"', primary: true }
            : { label: "查看轨迹", attr: 'data-workbench-action="core"', primary: true }
          : exp.verification_mode
            ? { label: "查看验证进度", attr: 'data-workbench-action="core"', primary: true }
          : canRun()
            ? { label: "运行下一阶段", attr: 'data-action="run-recommended-stage"', primary: true }
            : { label: "刷新状态", attr: 'data-workbench-action="refresh"' };
      return {
        title: "RSI 进化引擎",
        sub: `R${round.round} · ${formatAlgorithm(exp, round)} · ${exp.gate_policy || "score_strict"}`,
        badge: [
          progress?.run ? `运行中 · 0${Math.max(1, progress.step + 1)}/04` : progress?.failed ? "运行失败" : progress?.done ? "已完成" : "待运行",
          progress?.run ? "live" : progress?.failed ? "bad" : progress?.done ? "ok" : "",
        ],
        kv: [
          ["实验 ID", exp.exp_id, true],
          ["执行模型", formatRuntimeModel(exp.runtime)],
          ["评测环境", formatEvalEnv(exp.eval_environment, true)],
        ],
        rows: STAGES.map((st, idx) => {
          const [txt, cls] = stLabel(st);
          return [`0${idx + 1} ${st.title}`, txt, cls];
        }),
        action: curAction,
      };
    }

    // gate
    const [dBase, dCand] = round ? trajectory.scores(round, false) : [null, null];
    const [hBase, hCand] = round ? trajectory.scores(round, true) : [null, null];
    const hDelta = Number.isFinite(hBase) && Number.isFinite(hCand) ? hCand - hBase : null;
    const dDelta = Number.isFinite(dBase) && Number.isFinite(dCand) ? dCand - dBase : null;
    const gTone =
      round?.deployed || round?.gate_status === "approved"
        ? "ok"
        : round?.gate_status === "rejected"
          ? "bad"
          : progress?.run && progress.step === 3
            ? "live"
            : "";
    const canQuickDeploy =
      exp &&
      round &&
      round.round === exp.current_round &&
      !["observe", "comparison"].includes(exp.verification_mode) && round.diagnostic_policy !== "observe" &&
      !exp.active_run &&
      round.gate_status === "approved" &&
      round.proof_sha256 &&
      !round.deployed &&
      hasScope("skills:deploy_approved") &&
      (!Array.isArray(exp.connection_modes) || exp.connection_modes.includes("pull"));
    const gNotes = deliveryStatusNotes(round);
    const gReason = gateReasonSummary(round);
    const rCost = summarizeRoundCost(round);
    return {
      title: "验证与交付",
      sub: exp ? `${exp.gate_policy || "score_strict"} 门禁` : "等待实验结果",
      badge: [gateLabel(round), gTone],
      kv: [
        [
          "训练集均分",
          Number.isFinite(dBase) ? `${scoreText(dBase)} → ${scoreText(dCand)}${dDelta != null ? ` (${dDelta > 0 ? "+" : ""}${scoreText(dDelta)})` : ""}` : "—",
        ],
        [
          "测试集均分",
          Number.isFinite(hBase) ? `${scoreText(hBase)} → ${scoreText(hCand)}${hDelta != null ? ` (${hDelta > 0 ? "+" : ""}${scoreText(hDelta)})` : ""}` : "尚未完成",
        ],
        ...(round?.gate_status === "rejected" && gReason ? [["未通过原因", gReason]] : []),
        ...(rCost.hasAny ? [["本轮开销", rCost.compactText]] : []),
        ...(round?.proof_sha256 ? [["验证凭证", round.proof_sha256.slice(0, 12), true]] : []),
      ],
      rows: [
        [
          "单题退步检查",
          round?.regressions?.length ? `${round.regressions.length} 道测试集题目退步` : round?.stages?.holdout_eval?.status === "completed" ? "0 退步" : "待测试集",
          round?.regressions?.length ? "bad" : round?.stages?.holdout_eval?.status === "completed" ? "good" : "",
        ],
        [
          "写回状态",
          gNotes.hoverWrite,
          gNotes.hoverTone,
        ],
      ],
      action: canQuickDeploy
        ? { label: "写回候选版本", attr: 'data-action="deploy-round"', primary: true }
        : { label: "查看验证报告", attr: 'data-workbench-action="gate"' },
    };
  }

  function openHoverShell(id, nodeEl) {
    const shellEl = $("hover-shell");
    if (!shellEl || view !== "map" || !lastHoverContext || diagram.narrow?.matches) return;
    if (typeof nodeEl?.getBoundingClientRect !== "function") return;
    const wasOpen = shellAnim.visible || shellAnim.opacity.value > 0.12;
    shellAnim.hoveredId = id;
    setBoardFocus(id);

    const spec = buildHoverSpec(id, lastHoverContext);
    const rect = nodeEl.getBoundingClientRect();
    const targetW = Math.max(Math.round(rect.width + 36), 296);

    const kvHtml = spec.kv
      .map(
        ([k, v, copyable]) =>
          `<dt>${esc(k)}</dt><dd><span class="${copyable ? "hs-code" : ""}" title="${esc(v)}">${esc(v)}</span>${copyable ? `<button class="copy-mini" data-copy-val="${esc(v)}" title="复制">${icon("copy", "icon-sm")}</button>` : ""}</dd>`,
      )
      .join("");
    const rowsHtml = spec.rows.length
      ? `<div class="hs-list">${spec.rows
          .map(([l, v, cls]) => `<div class="hs-row"><span class="lbl" title="${esc(l)}">${esc(l)}</span><span class="val ${cls}">${esc(v)}</span></div>`)
          .join("")}</div>`
      : "";
    const act = spec.action;
    shellEl.className = "interactive" + (spec.badge[1] === "live" ? " tone-live" : spec.badge[1] === "bad" ? " tone-bad" : "");
    shellEl.innerHTML = `<div class="hs-measure">
      <div class="hs-head" data-hs-enter="${esc(id)}">
        ${art(id)}
        <div class="n-titles"><div class="hs-title">${esc(spec.title)}</div><div class="hs-sub">${esc(spec.sub)}</div></div>
        <span class="hs-badge ${spec.badge[1]}">${esc(spec.badge[0])}</span>
        <button class="tool hs-pin ${shellAnim.pinned ? "pinned" : ""}" id="hs-pin" aria-pressed="${shellAnim.pinned}" title="${shellAnim.pinned ? "取消固定" : "固定展开卡"}" aria-label="固定展开卡">${icon("pin", "icon-xs")}</button>
      </div>
      <div class="hs-body hs-content-enter"><dl class="hs-kv">${kvHtml}</dl>${rowsHtml}</div>
      <div class="hs-foot hs-content-enter">
        ${act ? `<button class="${act.primary ? "primary" : "btn"} hs-act" ${act.attr}>${esc(act.label)}</button>` : "<span></span>"}
        <button class="hs-enter" data-hs-enter="${esc(id)}">进入详情 ${icon("out", "icon-sm")}</button>
      </div>
    </div>`;

    const prevW = shellEl.style.width;
    const prevH = shellEl.style.height;
    shellEl.style.width = targetW + "px";
    shellEl.style.height = "auto";
    // offsetHeight includes the border and ignores the previous animation's scale.
    const naturalHeight = shellEl.offsetHeight;
    const pos = computeShellRect(id, rect, targetW, naturalHeight);
    shellEl.classList.toggle("constrained", pos.height < naturalHeight);
    shellEl.style.width = prevW;
    shellEl.style.height = prevH;

    if (!wasOpen) {
      shellAnim.x.snap(rect.left);
      shellAnim.y.snap(rect.top);
      shellAnim.w.snap(rect.width);
      shellAnim.h.snap(rect.height);
      shellAnim.scale.snap(0.95);
      shellAnim.opacity.snap(0.05);
      shellAnim.scale.impulse(0.65);
    } else {
      shellAnim.scale.impulse(0.32);
    }

    shellAnim.visible = true;
    shellAnim.x.set(pos.left, { stiffness: 320, damping: 23 });
    shellAnim.y.set(pos.top, { stiffness: 320, damping: 23 });
    shellAnim.w.set(targetW, { stiffness: 340, damping: 24 });
    shellAnim.h.set(pos.height, { stiffness: 310, damping: 21 });
    shellAnim.scale.set(1, { stiffness: 400, damping: 20 });
    shellAnim.opacity.set(1, { stiffness: 380, damping: 28 });
    wakeLoop(stepShell);

    shellEl.querySelector("#hs-pin")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      shellAnim.pinned = !shellAnim.pinned;
      ev.currentTarget.classList.toggle("pinned", shellAnim.pinned);
      ev.currentTarget.setAttribute("aria-pressed", String(shellAnim.pinned));
      ev.currentTarget.title = shellAnim.pinned ? "取消固定" : "固定展开卡";
    });
    shellEl.querySelectorAll("[data-copy-val]").forEach((b) => {
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void copyText(b.dataset.copyVal);
      });
    });
    shellEl.querySelectorAll("[data-hs-enter]").forEach((b) => {
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        navigate(id, getShellPresentationRect());
      });
    });
    shellEl.querySelector(".hs-body")?.addEventListener("click", (ev) => {
      if (ev.target.closest("button, a, input")) return;
      ev.stopPropagation();
      navigate(id, getShellPresentationRect());
    });
    shellEl.querySelectorAll(".hs-act").forEach((b) => {
      b.addEventListener("click", () => closeHoverShell(true));
    });
  }

  function bindMapHovers() {
    if (!$("hover-shell") || diagram.narrow?.matches) return;
    $("nodes")?.querySelectorAll(".node").forEach((el) => {
      const id = el.dataset.node;
      if (!id) return;
      el.addEventListener("pointerenter", () => {
        if (view !== "map" || shellAnim.pinned) return;
        clearTimeout(shellAnim.closeTimer);
        if (shellAnim.hoveredId === id && shellAnim.visible) return;
        clearTimeout(shellAnim.openTimer);
        const delay = shellAnim.visible ? 40 : 110;
        shellAnim.openTimer = setTimeout(() => openHoverShell(id, el), delay);
      });
      el.addEventListener("pointerleave", () => scheduleHoverClose());
    });
  }

  function renderBottomDock(exp, round, progress) {
    const dockEl = $("bottom-dock");
    if (!dockEl) return;
    if (!exp || !round) {
      const [label, to] = next();
      const s = source();
      const healthy = state.active_source_health?.ok;
      dockEl.hidden = false;
      dockEl.innerHTML = `<span class="dock-item"><i class="led ${healthy ? "ok" : ""}"></i><strong>${esc(!state.session ? "待连接" : !s ? "待接入" : "已就绪")}</strong></span>
        <span class="dock-div"></span>
        <span class="dock-item">${esc(state.sources?.length ?? 0)} 来源 · ${esc(readyBenches().length)} 题库 · ${esc(targets().length)} 目标</span>
        <button class="dock-cta" data-workbench-action="${esc(to)}">${esc(label)}</button>`;
      return;
    }
    const [dBase, dCand] = trajectory.scores(round, false);
    const [hBase, hCand] = trajectory.scores(round, true);
    const hasHoldout = Number.isFinite(hBase) && Number.isFinite(hCand);
    const bScore = hasHoldout ? hBase : dBase;
    const cScore = hasHoldout ? hCand : dCand;
    const delta = Number.isFinite(bScore) && Number.isFinite(cScore) ? cScore - bScore : null;
    const scoreSummary = Number.isFinite(bScore)
      ? `${hasHoldout ? "测试集" : "训练集"} ${Number(bScore.toFixed(1))} → ${Number.isFinite(cScore) ? Number(cScore.toFixed(1)) : "—"}${delta != null ? ` (${delta > 0 ? "+" : ""}${Number(delta.toFixed(1))})` : ""}`
      : `R${round.round} · ${formatAlgorithm(exp, round)}`;
    const ledCls = progress?.run
      ? "live"
      : round.deployed || round.gate_status === "approved"
        ? "ok"
        : progress?.failed || round.gate_status === "rejected"
          ? "bad"
          : "";
    const statusTxt = progress?.run
      ? "运行中"
      : progress?.done || round.status === "paused"
        ? gateLabel(round)
      : round.deployed
        ? "已写回"
        : round.gate_status === "approved"
          ? "验证通过"
          : round.gate_status === "rejected"
            ? "门禁拦截"
            : progress?.failed
              ? "运行失败"
              : "待运行";
    const progTxt =
      progress?.run && progress.total
        ? `${STAGES[progress.step]?.title || "运行"} ${progress.count}/${progress.total}`
        : `第 ${round.round} 轮 · ${formatAlgorithm(exp, round)}`;
    const quickBtn = progress?.run
      ? `<button class="dock-mini" data-action="pause-run" title="暂停运行" aria-label="暂停运行">${icon("pause", "icon-xs")}</button>`
      : "";
    const ctaTarget = canOpenDelivery(round) && (round.gate_status === "approved" || round.gate_status === "rejected") ? "gate" : "core";
    const ctaLabel =
      round.gate_status === "approved" && !round.deployed
        ? "审核写回"
        : round.gate_status === "rejected"
          ? "查看拦截"
          : progress?.run
            ? "查看轨迹"
            : "打开实验";
    dockEl.hidden = false;
    dockEl.innerHTML = `<span class="dock-item"><i class="led ${ledCls}"></i><strong>${esc(statusTxt)}</strong></span>
      <span class="dock-div"></span>
      <span class="dock-item mono">${esc(targetName(exp))}</span>
      <span class="dock-div"></span>
      <span class="dock-item mono">${esc(progTxt)}</span>
      <span class="dock-div"></span>
      <span class="dock-item mono"><strong>${esc(scoreSummary)}</strong></span>
      ${quickBtn}
      <button class="dock-cta" data-workbench-action="${ctaTarget}">${esc(ctaLabel)}</button>`;
  }

  function drawMap(exp, round, progress) {
    const s = source();
    const healthy = state.active_source_health?.ok;
    const count = state.sources?.length ?? 0;
    const sessions = state.recent_sessions;
    const benches = state.benchmarks ?? [];
    const usableBenches = readyBenches();
    const allTargets = targets();
    const resources = groupTargets(allTargets).map(({ target, root }) => target ?? { kind: "skill", target_id: root });
    const activeTargetObj = exp?.target_id ? allTargets.find((t) => t.target_id === exp.target_id && (t.scope || "default") === (exp.scope || "default")) : resources[0];
    const skills = collectSkillNames(sessions || []);
    const [label] = next();
    lastHoverContext = { exp, round, progress, s, healthy, sessions, benches, usableBenches, resources, activeTargetObj };

    $("next").hidden = false;
    $("next").innerHTML = icon(exp ? "play" : "arrow") + (progress?.run ? "查看运行轨迹" : label);
    $("status").innerHTML =
      `<i class="led ${healthy ? "on" : ""}"></i>` +
      (hydratingStack
        ? "正在启动服务并注水…"
        : !state.session
          ? "等待连接"
          : !s
            ? "等待接入"
            : healthy
              ? "环境已连接"
              : healthy === false
                ? "检查连接"
                : "状态未知");

    const accessText = (lv) =>
      ({ white_box: "白盒", gray_box: "灰盒", black_box: "黑盒" })[lv] || lv || "灰盒";
    const harness = s
      ? `<div class="n-head" data-workbench-action="harness">${art("harness")}<div class="n-titles"><div class="n-name">Harness</div><div class="n-sub">${esc(display(s))} · ${esc(accessText(s.access_level))}</div></div><span class="n-status ${healthy ? "ok" : healthy === false ? "bad" : ""}"><i class="led ${healthy ? "ok" : healthy === false ? "bad" : ""}"></i>${healthy ? "在线" : healthy === false ? "异常" : `${count}源`}</span></div>
      <div class="n-body">
        <div class="kv-list" data-workbench-action="harness">
          <div class="kv-row"><span class="k">来源</span><span class="v mono" title="${esc(s.source_id)}">${esc(s.source_id)}</span></div>
          <div class="kv-row"><span class="k">模式</span><span class="v mono sub">${esc((s.connection_modes || []).join(" · ") || "—")}</span></div>
          <div class="kv-row"><span class="k">技能</span><span class="v">${skills.length} 个已发现</span></div>
        </div>
        <div class="n-foot-note"><button class="flat h-mini-btn" data-workbench-action="harness">${count} 个来源</button>${command("＋ 添加", "new-source", "flat h-mini-btn")}</div>
      </div>`
      : `<div class="n-head" data-workbench-action="harness">${art("harness")}<div class="n-titles"><div class="n-name">Harness</div><div class="n-sub">${state.session ? "待添加被测环境" : "未连接进化服务"}</div></div></div>
       <div class="n-body h-empty-actions">
       ${
         state.session
           ? command("添加来源", "new-source", "primary")
           : hydratingStack
             ? command("正在启动服务…", "start-local-rsi", "primary", true)
             : command("启动本机 RSI", "start-local-rsi", "primary")
       }
       ${command("接入外部 Agent", "open-agent-onboard", "flat")}${state.session ? "" : command("配置连接", "open-l3", "flat")}
       </div>`;

    const phase = progress?.run
      ? STAGES[progress.step]?.title || "排队中"
      : progress?.failed
        ? "运行失败"
        : progress?.done
          ? round?.status === "no_change"
            ? "诊断完成"
            : "评测完成"
          : exp
            ? "准备就绪"
            : hydratingStack && !state.session
              ? "后台注水中…"
              : "等待绑定";

    const byKind = { skill: 0, prompt: 0, loop: 0 };
    for (const t of resources) if (t.kind in byKind) byKind[t.kind] += 1;

    const latestSess = sessions?.[0];
    const [dBase, dCand] = round ? trajectory.scores(round, false) : [null, null];
    const [hBase, hCand] = round ? trajectory.scores(round, true) : [null, null];
    const hasHoldout = Number.isFinite(hBase) && Number.isFinite(hCand);
    const gBase = hasHoldout ? hBase : dBase;
    const gCand = hasHoldout ? hCand : dCand;
    const gDelta = Number.isFinite(gBase) && Number.isFinite(gCand) ? gCand - gBase : null;
    const gBad = round?.gate_status === "rejected" || (gDelta != null && gDelta < 0);
    const gNotes = deliveryStatusNotes(round);

    const targetGen = activeTargetObj?.current_version?.generation;
    const diffCount = round?.candidate_diff
      ? (round.candidate_diff.added?.length ?? 0) +
        (round.candidate_diff.modified?.length ?? 0) +
        (round.candidate_diff.removed?.length ?? 0)
      : 0;

    const data = {
      adapter: {
        live: !!healthy,
        name: names.adapter,
        sub: s?.endpoint_url ? s.endpoint_url.replace(/^https?:\/\//, "") : s ? "push-only" : "等待连接",
        statusText: healthy ? "正常" : healthy === false ? "异常" : "待连",
        statusTone: healthy ? "ok" : healthy === false ? "bad" : "",
        bodyHtml: `<div class="kv-list">
          <div class="kv-row"><span class="k">状态</span><span class="v ${healthy ? "ok" : healthy === false ? "bad" : "sub"}">${esc(healthy ? "已连接" : hydratingStack && !state.session ? "后台启动中…" : healthy === false ? "检查连接" : "等待接入")}</span></div>
          <div class="kv-row"><span class="k">资产</span><span class="v mono sub">${byKind.skill}S · ${byKind.prompt}P · ${byKind.loop}L</span></div>
        </div>
        <div class="n-foot-note"><span>L2 控制面</span><span class="hi">${healthy ? "OK" : "—"}</span></div>`,
      },
      trace: {
        live: !!(sessions?.length),
        name: names.trace,
        sub: state.recent_sessions_error ? "读取异常" : "近期执行会话",
        statusText: sessions?.length ? `${sessions.length} 条` : "0 条",
        statusTone: state.recent_sessions_error ? "bad" : "",
        bodyHtml: `<div class="kv-list">
          <div class="kv-row"><span class="k">种子注入</span><span class="v mono">${exp?.seed_session_ids?.length ? `${exp.seed_session_ids.length} 条已绑定` : "未注入"}</span></div>
          <div class="kv-row"><span class="k">最近会话</span><span class="v mono sub">${latestSess ? esc(shortSessionId(latestSess.session_id)) : "—"}</span></div>
        </div>
        <div class="n-foot-note"><span>活跃 Skills</span><span class="hi">${skills.length} 个</span></div>`,
      },
      bench: {
        live: !!(usableBenches.length),
        name: names.bench,
        sub: exp?.benchmark_id || (benches.length ? `${benches.length} 套题库` : "导入题库"),
        statusText: exp?.split_locked ? "已锁定" : usableBenches.length ? `${usableBenches.length} 套` : "待导入",
        statusTone: round?.regressions?.length ? "bad" : exp?.split_locked ? "" : usableBenches.length ? "ok" : "",
        bodyHtml: buildBenchDots(exp, round),
      },
      target: {
        live: !!(resources.length),
        name: names.target,
        sub: exp ? targetName(exp) : resources.length ? `${resources.length} 个目标` : "选择目标",
        statusText: targetGen != null ? `gen ${targetGen}` : `${resources.length} 个`,
        statusTone: "",
        bodyHtml: `<div class="kv-list">
          <div class="kv-row"><span class="k">类型</span><span class="v mono">${esc(exp?.target_kind || activeTargetObj?.kind || "skill")}</span></div>
          <div class="kv-row"><span class="k">候选状态</span><span class="v ${round?.candidate_hash ? "ok" : "sub"} mono">${diffCount ? `${diffCount} 处变更` : round?.candidate_hash ? "已生成候选" : "尚未改写"}</span></div>
        </div>
        <div class="n-foot-note"><span>Skill ${byKind.skill} · Prompt ${byKind.prompt} · Loop ${byKind.loop}</span></div>`,
      },
      core: {
        live: !!exp,
        working: !!progress?.run,
        name: names.core,
        sub: exp ? `R${round?.round ?? exp.current_round} · ${formatAlgorithm(exp, round)} · ${exp.gate_policy || "strict"}` : "等待创建实验",
        statusText: progress?.run ? "运行中" : progress?.failed ? "失败" : progress?.done ? "完成" : exp ? "就绪" : "空闲",
        statusTone: progress?.run ? "live" : progress?.failed ? "bad" : progress?.done ? "ok" : "",
        bodyHtml: exp
          ? `<div class="kv-list">
              <div class="kv-row"><span class="k">阶段</span><span class="v ${progress?.run ? "live" : progress?.failed ? "bad" : progress?.done ? "ok" : ""}">${esc(phase)}${progress?.run && progress.total ? ` (${progress.count}/${progress.total})` : ""}</span></div>
              <div class="kv-row"><span class="k">模型</span><span class="v mono sub">${esc(formatRuntimeModel(exp.runtime))}</span></div>
            </div>
            ${buildStageMiniBar(round, progress)}
            <div class="n-foot-note"><span>${esc(exp.exp_id)}</span><span class="hi">${esc(formatEvalEnv(exp.eval_environment, false))}</span></div>`
          : `<div class="kv-list">
              <div class="kv-row"><span class="k">状态</span><span class="v sub">${esc(phase)}</span></div>
              <div class="kv-row"><span class="k">历史实验</span><span class="v mono">${state.experiments?.length ?? 0} 个</span></div>
            </div>
            ${buildStageMiniBar(null, null)}
            <div class="n-foot-note"><span>点击选择目标并启动进化</span></div>`,
      },
      gate: {
        live: !!(round?.gate_status === "approved" || round?.deployed),
        name: names.gate,
        sub: exp ? `${exp.gate_policy || "score_strict"} 门禁` : "验证与安全写回",
        statusText: gateLabel(round),
        statusTone:
          round?.deployed || round?.gate_status === "approved"
            ? "ok"
            : round?.gate_status === "rejected"
              ? "bad"
              : progress?.run && progress.step === 3
                ? "live"
                : "",
        bodyHtml: `<div class="gate-bars">
          <div class="g-row"><span>基线</span><div class="g-track"><div class="g-fill" style="width:${Number.isFinite(gBase) ? Math.max(0, Math.min(100, gBase)) : 0}%"></div></div><span class="g-val">${Number.isFinite(gBase) ? Number(gBase.toFixed(1)) : "—"}</span></div>
          <div class="g-row"><span>候选</span><div class="g-track"><div class="g-fill ${gBad ? "bad" : "cand"}" style="width:${Number.isFinite(gCand) ? Math.max(0, Math.min(100, gCand)) : 0}%"></div></div><span class="g-val ${gBad ? "bad" : Number.isFinite(gCand) ? "ok" : ""}">${Number.isFinite(gCand) ? Number(gCand.toFixed(1)) : "—"}</span></div>
        </div>
        <div class="kv-list">
          <div class="kv-row"><span class="k">${hasHoldout ? "测试集变化" : "训练集变化"}</span><span class="v mono ${gDelta != null ? (gDelta > 0 ? "ok" : gDelta < 0 ? "bad" : "sub") : "sub"}">${gDelta != null ? (gDelta > 0 ? "+" : "") + scoreText(gDelta) : "—"}</span></div>
        </div>
        <div class="n-foot-note"><span class="${gNotes.footTone}">${esc(gNotes.footLeft)}</span><span>${esc(gNotes.footRight)}</span></div>`,
      },
    };

    const edgeStates = {
      working: data.core.working,
      source: healthy,
      collect: sessions?.length,
      get: resources.length,
      bind: exp?.exp_id,
      benchmark: exp?.benchmark_id,
      candidate: round?.candidate_hash,
      scoreDelta: gDelta,
      deliver: !!round?.deployed || round?.gate_status === "approved",
      blocked: !round?.deployed && round?.gate_status === "rejected",
      receipt: !!round?.deployed,
    };
    const edgeLabels = {
      collect: sessions?.length ? `${sessions.length} 会话` : "拉取会话",
      benchmark: exp?.split
        ? `训${exp.split.diagnostic?.length ?? 0}·测${exp.split.holdout?.length ?? 0}`
        : usableBenches.length
          ? `${usableBenches.length} 题库`
          : "题库",
      get: skills.length ? `${skills.length} Skills` : "获取目标",
      bind: targetGen != null ? `gen ${targetGen}` : "绑定",
      candidate: gDelta != null ? `${gDelta > 0 ? "+" : ""}${Number(gDelta.toFixed(1))}` : "候选",
      deliver: round?.deployed
        ? "已写回目标环境"
        : round?.gate_status === "approved"
          ? "验证通过 · 待审核写回"
          : round?.gate_status === "rejected"
            ? "门禁拦截 · 未写回"
            : "验证通过后审核写回",
    };

    renderBottomDock(exp, round, progress);

    const key = JSON.stringify([data, harness, edgeStates, edgeLabels, progress?.step]);
    if (mapKey === key) return;
    const checkViewport = !mapKey;
    mapKey = key;
    diagram.paint(data, harness, edgeStates, edgeLabels);
    bindMapHovers();
    if (checkViewport) diagram.fit({ instant: true, onlyIfResized: true });
    if (progress?.run && progress.step === 0) diagram.transport(["bind", "benchmark"]);
    else if (round?.candidate_hash && progress?.step === 3) diagram.transport(["candidate"]);
  }

  function sheet(title, subtitle, content, actions = "", roundKey = "") {
    const page = $("page");
    const nextHtml = `<div><div id="crumbs">${btn("系统图", "map", "back", "")} ${icon("next")} ${names[view]}</div>
      <div class="between title"><div class="row">${art(view === "history" ? "core" : view)}<div><h1>${esc(title)}</h1><p>${esc(subtitle)}</p></div></div>
      <div class="actions">${actions}</div></div>${content}</div>`;
    if (page.dataset.renderedView === view && page.dataset.renderedHtml === nextHtml) {
      return;
    }
    const sameView = page.dataset.renderedView === view;
    const sameSelection = page.dataset.renderedSelection === selectionKey;
    const sameRound = page.dataset.renderedRound === String(roundKey);
    if (sameView) {
      for (const det of page.querySelectorAll("details")) {
        const k = detailKey(det);
        if (k) detailOpenState.set(k, Boolean(det.open));
      }
    }
    const savedSelects = new Map();
    if (sameView && sameSelection) {
      for (const sid of ["round-select", "sessions-skill-filter", "swap-from", "swap-to"]) {
        if (sid === "round-select" && !sameRound) continue;
        const sel = $(sid);
        if (sel && sel.tagName === "SELECT") savedSelects.set(sid, sel.value);
      }
    }
    const scroll = page.scrollTop;
    const focus = document.activeElement?.dataset?.workbenchAction;
    const activeSelect = document.activeElement?.tagName === "SELECT" ? document.activeElement.id : null;
    const list = $("eventList");
    const pos = list?.scrollTop;
    renderingSheet = true;
    try {
      page.dataset.renderedView = view;
      page.dataset.renderedSelection = selectionKey;
      page.dataset.renderedRound = String(roundKey);
      page.dataset.renderedHtml = nextHtml;
      page.innerHTML = nextHtml;
      for (const det of page.querySelectorAll("details")) {
        const k = detailKey(det);
        if (k && detailOpenState.has(k)) det.open = Boolean(detailOpenState.get(k));
      }
      for (const [sid, val] of savedSelects) {
        const sel = $(sid);
        if (sel && [...(sel.options || [])].some((o) => o.value === val)) {
          sel.value = val;
        }
      }
    } finally {
      renderingSheet = false;
    }
    if (activeSelect && savedSelects.has(activeSelect)) $(activeSelect)?.focus({ preventScroll: true });
    if (focus)
      [...page.querySelectorAll("[data-workbench-action]")]
        .find((b) => b.dataset.workbenchAction === focus)
        ?.focus({ preventScroll: true });
    if ($("eventList")) {
      const current = $("eventList").querySelector('[aria-pressed="true"]');
      if (pos != null && trail?.pin) $("eventList").scrollTop = pos;
      else if (current)
        $("eventList").scrollTop =
          current.offsetTop - $("eventList").clientHeight + current.offsetHeight + 10;
    }
    page.scrollTop = scroll;
  }

  function targetActions(target, index, label = "选择") {
    const details = target.skillName
      ? `<button class="btn" data-action="copy-skill-prompt" data-skill="${esc(target.skillName)}">复制测试词</button>`
      : `<button class="btn" data-action="inspect-target" data-target="${esc(target.target_id)}" data-scope="${esc(target.scope ?? "")}">详情</button>`;
    if (target.kind === "context_memory" || target.capabilities?.experiment === false) return details;
    return details + btn(label, "pick/" + index, "arrow", "btn", !canRun());
  }

  async function loadSkill(groupEl) {
    const panel = groupEl.querySelector(".skillTree");
    if (panel.dataset.loaded || !panel.isConnected) return;
    const list = targets();
    const group = groupTargets(list).find((g) => g.root === groupEl.dataset.skill && (g.scope ?? "") === groupEl.dataset.scope);
    const sourceId = source()?.source_id;
    if (!group || !sourceId) return;
    panel.dataset.loaded = "true";
    panel.innerHTML = '<small role="status">正在读取 Skill 结构…</small>';
    const target = group.target || list[group.sections.values().next().value];
    const actions = (index) => targetActions(list[index], index);
    try {
      const result = await api(`/sources/${encodeURIComponent(sourceId)}/targets/pull`, {
        method: "POST",
        body: { target_id: target.target_id, scope: target.scope },
      });
      if (!panel.isConnected || source()?.source_id !== sourceId) return;
      if (!result.asset?.body?.files?.some((file) => file.rel_path === "SKILL.md")) {
        throw new Error("来源未提供 SKILL.md，当前仅显示可用分块。");
      }
      panel.innerHTML = renderSkillTree(group, result.asset, actions);
    } catch (error) {
      if (!panel.isConnected) return;
      delete panel.dataset.loaded;
      panel.innerHTML = `<div class="between"><small role="alert">无法读取文件结构 · ${esc(error.message)}</small>
        <button class="btn" data-retry-tree>重试</button></div>` +
        (group.sections.size ? renderSkillTree(group, null, actions) : "");
    }
  }

  function targetRows(s) {
    return groupTargets(targets()).map(({ root, target, index, sections, scope }) => {
      const gen = target?.current_version?.generation;
      const version = gen == null ? "" : " · gen " + gen;
      if (!root) {
        if (target.kind === "context_memory") {
          return item(`<span class="kind">${icon("Prompt")}</span>`, "AGENTS.md",
            display(s) + " · " + target.scope + " · 只读" + version, targetActions(target, index));
        }
        const type = target.kind === "prompt" ? "Prompt" : target.kind === "loop" ? "Loop" : "Skill";
        return item(`<span class="kind">${icon(type)}</span>`, target.target_id,
          display(s) + " · " + type + version, targetActions(target, index));
      }
      const key = JSON.stringify([selectionKey, scope, root]);
      return `<div class="skillRow">
        <details class="skillGroup" data-detail-id="${esc(key)}" data-skill="${esc(root)}" data-version="${esc(target?.current_version?.digest ?? "")}" data-scope="${esc(scope ?? "")}">
          <summary>${icon("next")}<span class="kind">${icon("Skill")}</span>
            <span class="grow"><b>${esc(root.slice(6))}</b><small>Skill · ${esc(scope || "default")}${esc(version)}${sections.size ? " · " + sections.size + " 个分块" : ""}</small></span>
          </summary>
          <div class="skillTree"></div>
        </details>
        ${target ? `<div class="actions">${targetActions(target, index, "选择整个 Skill")}</div>` : ""}
      </div>`;
    }).join("");
  }

  function resources() {
    if (!state.session) {
      sheet(
        hydratingStack ? "正在启动进化服务" : "连接进化服务",
        hydratingStack ? "后台正在拉起本机 RSI 服务并注水，请稍候…" : "启动本机 RSI 或连接已有服务。",
        empty(
          "adapter",
          hydratingStack
            ? "正在后台拉起服务进程…"
            : state.configured
              ? "服务暂不可用"
              : "连接后即可选择实验目标",
          hydratingStack
            ? "服务就绪后将自动加载本机来源、会话与评测题库。"
            : state.configured
              ? "检查进化服务地址和连接凭据后重试。"
              : "已启动过服务时，可以直接使用本机连接。",
          command(
            hydratingStack ? "正在启动本机 RSI…" : "启动本机 RSI",
            "start-local-rsi",
            "primary",
            hydratingStack,
          ) +
            (state.connection?.handoff_available ? command("使用本机连接", "use-local-l3") : "") +
            command("配置连接", "open-l3") +
            btn("刷新", "refresh"),
        ),
      );
      return;
    }
    const s = source();
    if (view === "adapter" || view === "harness" || (!s && view === "target")) {
      const healthErr =
        state.active_source_health?.ok === false
          ? state.active_source_health.error?.message || "连接异常，请检查来源设置。"
          : "";
      const rows = (state.sources ?? [])
        .map((entry, i) =>
          item(
            art("adapter"),
            display(entry),
            [entry.source_id, ({ white_box: "白盒", gray_box: "灰盒", black_box: "黑盒" })[entry.access_level] || entry.access_level,
              ...(entry.connection_modes || []), entry.agent_id].filter(Boolean).join(" · "),
            entry === s
              ? pill(healthErr ? "连接异常" : state.active_source_health?.ok ? "当前来源 · 已连接" : "当前来源", healthErr ? "bad" : "ready") +
                  command("检查连接", "check-health") +
                  command("编辑", "edit-source") +
                  command("删除", "delete-source", "btn destructive")
              : btn("选择", "source/" + i),
          ),
        )
        .join("");
      sheet(
        names[view],
        "选择一个已配置的来源，查看它的实验目标与接入状态。",
        (healthErr ? `<p class="danger">${esc(healthErr)}</p>` : "") +
          (rows
            ? '<div class="list">' + rows + "</div>"
            : empty(
                "harness",
                "添加第一个来源",
                "连接被测环境的 Adapter 后，即可选择 Skill。",
                command("添加来源", "new-source", "primary") +
                  command("接入外部 Agent", "open-agent-onboard"),
              )),
        command("服务设置", "open-l3") +
          (state.configured ? command("断开服务", "remove-l3", "btn destructive") : "") +
          command("接入外部 Agent", "open-agent-onboard") +
          (s ? command("添加来源", "new-source") + primary("选择目标", "target") : ""),
      );
      return;
    }
    if (view === "trace") {
      const sessions = state.recent_sessions ?? [];
      const err = state.recent_sessions_error;
      const skills = collectSkillNames(sessions);
      const filtered = filteredSessions();
      const selectedCount = pickedSessions().length;
      const allSelected = filtered.length > 0 && selectedCount === filtered.length;
      const filterEl = skills.length
        ? `<select id="sessions-skill-filter" aria-label="Skill 筛选"><option value="">全部 Skills</option>${skills.map((n) => option(n, n, n === sessionsSkillFilter)).join("")}</select>`
        : "";
      const headRow = `<div class="between"><label class="row"><input type="checkbox" id="sessions-select-all"${allSelected ? " checked" : ""} aria-label="全选或取消全选会话"/><b id="sessions-count">全选 (${selectedCount} / ${filtered.length})</b></label><small>每个已选会话提取一道题</small></div>`;
      const rows = filtered
        .map((sess) => {
          const key = sessionRowKey(sess);
          const checked = selectedSessionKeys.has(key);
          const badges = [
            ...(sess.active_skills ?? []).map((sk) => pill(skillNameOf(sk), "ready")),
            ...(sess.target_evidence ?? []).map((ev) =>
              pill(
                `${ev.target_id}:${ev.coverage}`,
                ev.coverage === "acted" || ev.coverage === "triggered" ? "ready" : "",
              ),
            ),
          ].join("");
          const path = String(sess.workspace ?? "").replace(/[\\/]+$/, "");
          const meta = [sess.source_id, path?.split(/[\\/]/).pop(), localTime(sess.updated_at)].filter(Boolean).join(" · ");
          return `<div data-session-key="${esc(key)}">
            <input type="checkbox" data-session-check="${esc(key)}"${checked ? " checked" : ""} aria-label="选择会话 ${esc(sess.session_id)}"/>
            <button class="traceOpen" data-action="open-session" aria-haspopup="dialog" aria-controls="trace-dialog">
              ${art("trace")}
              <span class="grow"><span class="row"><b title="${esc(sess.session_id)}">${esc(shortSessionId(sess.session_id))}</b>${badges}</span><small title="${esc(sess.workspace ?? "")}">${esc(meta)}</small></span>
              <span class="btn">查看对话 ${icon("next")}</span>
            </button>
          </div>`;
        })
        .join("");
      sheet(
        "Traces",
        "点击会话查看完整轨迹，勾选会话用于提题。",
        err
          ? empty(
              "trace",
              "读取会话列表失败",
              err,
              btn("重试", "refresh") + command("同步本机会话", "sync-sessions"),
            )
          : !sessions.length
            ? empty(
                "trace",
                "还没有会话记录",
                "同步本机 Adapter 存量会话，或复制接入提示词让外部 Agent 上传对话与 Skills。",
                command("同步本机会话", "sync-sessions", "primary") +
                  command("接入外部 Agent", "open-agent-onboard") +
                  command("复制连通验证词", "copy-smoke-prompt"),
              )
            : `<div class="list">${headRow}${rows || "<div><small>当前筛选条件下无匹配会话。</small></div>"}</div>`,
        filterEl +
          command("接入外部 Agent", "open-agent-onboard") +
          command("同步本机会话", "sync-sessions") +
          `<button id="seed-exp-btn" class="btn" data-action="open-seed-exp"${selectedCount < 1 ? " disabled" : ""}>${selectedCount > 0 ? `以已选会话诊断新建实验 (${selectedCount})` : "以已选会话诊断新建实验"}</button>` +
          `<button id="extract-bench-btn" class="primary" data-action="open-extract-bench"${selectedCount < 1 ? " disabled" : ""}>${selectedCount > 0 ? `从已选会话提取题库 (${selectedCount})` : "从已选会话提取题库"}</button>`,
      );
      updateExtractButtonState();
      return;
    }
    if (view === "bench") {
      const rows = (state.benchmarks ?? [])
        .map((b, i) => {
          const n = b.case_ids?.length;
          const title = b.title || b.manifest?.title || b.benchmark_id;
          return item(
            art("bench"),
            title,
            [title === b.benchmark_id ? "" : b.benchmark_id, Number.isInteger(n) ? n + " 道题" : "", b.content_sha256?.slice(0, 12)]
              .filter(Boolean)
              .join(" · "),
            (b.benchmark_id === state.active_benchmark?.benchmark_id ? pill("当前题库", "ready") : "") +
              (!usableBenchmark(b) ? pill("至少需要两题", "warn") : btn("选择题库", "suite/" + i, "arrow")),
          );
        })
        .join("");
      sheet(
        "Benchmark",
        "创建实验时固定题库版本，基线评测开始后锁定训练集和测试集。",
        rows
          ? '<div class="list">' + rows + "</div>"
          : empty(
              "bench",
              "还没有题库",
              "从文件导入或使用两道入门题，创建实验前可以检查题集。",
              command("导入入门题库", "import-starter-bench", "primary"),
            ),
        (rows && !readyBenches().length
          ? command("导入入门题库", "import-starter-bench", "primary")
          : "") +
          command("导入题库", "open-benchmark") +
          btn("从会话提取", "trace"),
      );
      return;
    }
    const rows = targetRows(s);
    sheet(
      "Targets",
      presetBench
        ? "已选题库 · " + presetBench
        : "展开 Skill 查看原始目录与章节，或直接选择整个 Skill。",
      rows
        ? '<div class="list">' + rows + "</div>"
        : empty(
            "target",
            "未发现可用目标",
            "检查来源连接，或手动输入已知的目标名称。",
            command("检查连接", "check-health"),
          ),
      command("接入外部 Agent", "open-agent-onboard") +
        btn("更换来源", "harness") +
        btn("手动创建实验", "configure", "plus", "btn", !canRun()),
    );
  }

  function historyPage() {
    const running = new Set(state.running_exp_ids);
    const rows = (state.experiments ?? [])
      .map((e) =>
        item(
          art("core"),
          targetName(e),
          [e.source_id, e.benchmark_id, "第 " + e.current_round + " 轮", e.exp_id, localTime(e.updated_at)].filter(Boolean).join(" · "),
          pill(
            running.has(e.exp_id) ? "运行中" : {
              running: "已停止",
              queued: "已停止",
              failed: "失败",
              created: "已创建",
              ready: "待继续",
              no_change: "无需改动",
              diagnosis_only: "仅诊断",
              compared: "只读对照",
              cancelled: "已结束",
              paused: "已暂停",
              awaiting_deploy: "待审核",
              gate_rejected: "未通过验证",
              deployed: "已写回",
            }[e.status] || e.status,
            running.has(e.exp_id) ? "live" : ["failed", "gate_rejected"].includes(e.status) ? "bad" : "",
          ),
          btn("查看轨迹", "experiment/" + e.exp_id, "arrow"),
        ),
      )
      .join("");
    sheet(
      names.history,
      `当前服务有 ${state.experiments?.length ?? 0} 个实验 · 按轮次查看执行过程和验证结果。`,
      `<article class="panel stack"><div class="between"><h2>本机项目</h2>${command("接入项目", "open-projects")}</div>
        <div id="project-history" class="stack"></div></article><h2>当前服务</h2>` + (rows
        ? '<div class="list">' + rows + "</div>"
        : empty("core", "还没有实验", "从已连接的环境中选择一个目标。", primary(...next()))),
      btn("新建实验", "target", "plus"),
    );
    void projectViews.list(true);
  }

  function showRunning(exp, round) {
    const ids = state.running_exp_ids ?? [];
    const button = $("running");
    const following = (view === "map" || view === "core") &&
      ids[0] === exp?.exp_id && exp?.active_run?.round === round?.round;
    button.hidden = !ids.length || view === "history" || (ids.length === 1 && following);
    if (button.hidden) return;
    button.textContent = ids.length + " 个运行中";
    button.dataset.workbenchAction = ids.length === 1 ? "experiment/" + ids[0] : "history";
    button.title = ids.length === 1 ? "查看运行轨迹 · " + ids[0] : "查看运行记录";
  }

  function syncTrail(exp, round) {
    const key = JSON.stringify([selectionKey, round.round]);
    if (trail?.key !== key) {
      trail = { key, expId: exp.exp_id, round: round.round, events: [], pin: null };
    }
    // Outside the engine, live events and the polled stage are enough to draw the map.
    if (view !== "core") return;
    const run = exp.active_run?.round === round.round ? exp.active_run : null;
    const latest = round.round === exp.current_round ? exp.latest_run?.run_id ?? exp.updated_at : null;
    const request = run?.run_id ?? JSON.stringify([round.stages, round.status, latest]);
    const sameRun = trail.request === request;
    // If SSE lags, recover a missing tail once per observed count, without refetching attempts.
    if (sameRun) {
      if (!run || trail.loading || trail.syncedCount === run.events_count) return;
      const last = trail.events.at(-1);
      if (last?.run_id === run.run_id && last.seq >= run.events_count) return;
    }
    trail.request = request;
    trail.syncedCount = run?.events_count;
    trail.loading = true;
    const pending = trail;
    Promise.all([
      api(`/experiments/${encodeURIComponent(exp.exp_id)}/rounds/${round.round}/timeline`),
      sameRun ? null : api(`/experiments/${encodeURIComponent(exp.exp_id)}/rounds/${round.round}/attempts`).catch(
        () => null,
      ),
    ])
      .then(([res, attempts]) => {
        if (trail !== pending || pending.request !== request) return;
        if (res?.exp_id !== exp.exp_id || res.round !== round.round || !Array.isArray(res.events))
          throw new Error("invalid_timeline");
        pending.events = trajectory.merge(res.events, pending.events);
        if (!sameRun) pending.attempts = Array.isArray(attempts?.attempts) ? attempts.attempts : [];
        pending.error = false;
      })
      .catch(() => {
        if (trail === pending && pending.request === request) pending.error = true;
      })
      .finally(() => {
        if (trail !== pending || pending.request !== request) return;
        pending.loading = false;
        schedule();
      });
  }

  function comparison(r, holdout) {
    const [base, candidate] = trajectory.scores(r, holdout);
    const delta = Number.isFinite(base) && Number.isFinite(candidate) ? candidate - base : null;
    const diff = delta == null ? "—" : (delta > 0 ? "+" : "") + scoreText(delta);
    const bm = holdout ? r.holdout_baseline_metrics : r.diagnostic_baseline_metrics;
    const cm = holdout ? r.holdout_candidate_metrics : r.diagnostic_candidate_metrics;
    const extra = [];
    if (Number.isFinite(bm?.duration_ms) && Number.isFinite(cm?.duration_ms)) {
      const dDelta = cm.duration_ms - bm.duration_ms;
      extra.push([
        "耗时对比",
        `${Math.round(bm.duration_ms)}ms → ${Math.round(cm.duration_ms)}ms`,
        dDelta < 0 ? "good" : dDelta > 0 ? "hot" : "",
      ]);
    }
    const bTok =
      bm?.tokens && Number.isFinite(bm.tokens.input) && Number.isFinite(bm.tokens.output)
        ? bm.tokens.input + bm.tokens.output
        : null;
    const cTok =
      cm?.tokens && Number.isFinite(cm.tokens.input) && Number.isFinite(cm.tokens.output)
        ? cm.tokens.input + cm.tokens.output
        : null;
    if (bTok !== null && cTok !== null && (bTok > 0 || cTok > 0)) {
      extra.push([
        "Token 对比",
        `${bTok} → ${cTok}`,
        cTok < bTok ? "good" : cTok > bTok ? "hot" : "",
      ]);
    }
    return facts(
      ["基线均分", scoreText(base)],
      ["候选均分", scoreText(candidate)],
      ["变化", diff, delta > 0 ? "good" : delta < 0 ? "danger" : ""],
      ...extra,
    );
  }

  function holdoutCasesOverview(r, exp) {
    const comparisons = Array.isArray(r?.case_comparisons) ? r.case_comparisons : [];
    const hBaseList = r?.holdout_case_scores?.baseline ?? [];
    const hCandList = r?.holdout_case_scores?.candidate ?? [];
    let rows = comparisons;
    if (!rows.length && (hBaseList.length || hCandList.length)) {
      const ids = [
        ...new Set([...hBaseList.map((x) => x.case_id), ...hCandList.map((x) => x.case_id)]),
      ];
      rows = ids.map((caseId) => {
        const b = hBaseList.find((x) => x.case_id === caseId);
        const c = hCandList.find((x) => x.case_id === caseId);
        const bScore = b?.score ?? null;
        const cScore = c?.score ?? null;
        const delta = Number.isFinite(bScore) && Number.isFinite(cScore) ? cScore - bScore : null;
        return {
          case_id: caseId,
          baseline_score: bScore,
          candidate_score: cScore,
          delta,
          regression: Number.isFinite(delta) ? delta < 0 : false,
        };
      });
    }
    if (!rows.length && r?.stages?.holdout_eval?.status === "completed" && exp?.split?.holdout?.length) {
      rows = exp.split.holdout.map((caseId) => ({
        case_id: caseId,
        baseline_score: null,
        candidate_score: null,
        delta: null,
        regression: false,
      }));
    }
    if (!rows.length) return "";
    const benchCases = new Map((state?.active_benchmark?.cases ?? []).map((c) => [c.case_id, c]));
    return rows
      .map((item) => {
        const caseId = item.case_id;
        const bData = hBaseList.find((x) => x.case_id === caseId);
        const cData = hCandList.find((x) => x.case_id === caseId);
        const bScore = item.baseline_score ?? bData?.score ?? null;
        const cScore = item.candidate_score ?? cData?.score ?? null;
        const delta = Number.isFinite(item.delta)
          ? item.delta
          : Number.isFinite(bScore) && Number.isFinite(cScore)
            ? cScore - bScore
            : null;
        const deltaText = delta == null ? "—" : (delta > 0 ? "+" : "") + scoreText(delta);
        const bc = benchCases.get(caseId);
        const stmt = bc?.statement || bc?.prompt || "";
        const regTag = item.regression ? " · 退步" : "";
        return `<details data-detail-id="holdout-case-${esc(r.round)}-${esc(caseId)}">
          <summary>测试集题目 · ${esc(caseId)} · ${esc(scoreText(bScore))} → ${esc(scoreText(cScore))} (${esc(deltaText)})${esc(regTag)}</summary>
          ${facts(
            ["基线得分", scoreText(bScore)],
            ["候选得分", scoreText(cScore)],
            ["变化", deltaText, delta > 0 ? "good" : delta < 0 || item.regression ? "danger" : ""],
          )}
          ${stmt ? `<details data-detail-id="holdout-stmt-${esc(r.round)}-${esc(caseId)}"><summary>题干 (${esc(caseId)})</summary><pre>${esc(stmt)}</pre></details>` : ""}
          ${cData ? renderCaseRunsList("候选回答", cData, `holdout-${r.round}-${caseId}-candidate`) : ""}
          ${bData ? renderCaseRunsList("基线回答", bData, `holdout-${r.round}-${caseId}-baseline`) : ""}
          <button class="link" data-case="${esc(caseId)}" data-round="${esc(r.round)}" data-side="candidate" data-split="holdout">查看题目与运行详情 ${icon("out")}</button>
        </details>`;
      })
      .join("");
  }

  function verification(r, exp = state?.active_experiment) {
    const reasons = new Set(r.gate_reasons || []);
    const coverage = (r.comparability_warnings || []).filter((w) => !reasons.has(w));
    const messages = [];
    if (reasons.has("score_not_improved")) messages.push("候选均分未超过基线。");
    if (reasons.has("pareto_not_improved")) messages.push("候选版本未满足帕累托改进条件。");
    if (reasons.size && !messages.length && !r.regressions?.length)
      messages.push("未满足门禁条件：" + [...reasons].join("、"));
    const domains = {
      messages: "消息",
      tool_calls: "工具调用",
      skill_usage: "技能使用",
      subagents: "子代理",
      raw_log: "原始日志",
    };
    const notices = coverage.map((w) => {
      const [kind, domain] = w.split(":");
      if (kind === "source_visibility") return (domains[domain] || domain) + "的可见性受限或未知";
      if (kind === "coverage_incomplete") return (domains[domain] || domain) + "覆盖不完整";
      if (kind === "push_only_source") return "仅推送来源，可导出证明包";
      return w;
    });
    const receipt = r.write_receipt;
    const cost = summarizeRoundCost(r);
    const costHtml = r.max_trials == null && cost.hasAny
      ? facts(
          ["本轮总耗时", cost.durationText],
          ["本轮总 Token", cost.tokenText],
          ["诊断与改写开销", cost.modelOverheadText],
        ) +
        (cost.stageBreakdown
          ? `<p class="muted">阶段开销明细：${esc(cost.stageBreakdown)}</p>`
          : "")
      : "";
    return (
      comparison(r, true) +
      costHtml +
      (r.regressions?.length ? `<p class="hot">有 ${r.regressions.length} 道测试集题目退步。</p>` : "") +
      messages.map((w) => `<p class="hot">${esc(w)}</p>`).join("") +
      holdoutCasesOverview(r, exp) +
      (notices.length
        ? `<details data-detail-id="holdout-notices-${esc(r.round)}"><summary class="hot">数据覆盖提示 · ${notices.length} 项</summary>${notices.map((w) => "<p>" + esc(w) + "</p>").join("")}</details>`
        : "") +
      (r.proof_sha256
        ? `<details data-detail-id="holdout-proof-${esc(r.round)}"><summary>验证凭证 · SHA-256</summary><code>${esc(r.proof_sha256)}</code></details>`
        : "<p>尚无验证凭证。</p>") +
      (receipt
        ? `<details data-detail-id="holdout-receipt-${esc(r.round)}"><summary>写回回执 · gen ${esc(receipt.previous_version?.generation ?? 0)} → gen ${esc(receipt.applied_version?.generation ?? 1)}</summary><code>${esc(receipt.restore_ref || "")}</code></details>`
        : "")
    );
  }

  function changes(r) {
    const diff = r.candidate_diff;
    const paths = diff
      ? ["added", "modified", "removed"].flatMap((k, i) =>
          (diff[k] ?? []).map((p) => ["＋ ", "~ ", "− "][i] + p),
        )
      : [];
    const formatVal = (v) =>
      typeof v === "string" ? v : v === undefined || v === null ? "—" : pretty(v);
    return (
      `<p>${esc(r.propose_rationale || "本轮尚未返回改写说明。")}</p>` +
      (paths.length ? "<pre>" + esc(paths.join("\n")) + "</pre>" : "") +
      (r.base_value != null && r.candidate_value != null ? renderContentDiff(r.base_value, r.candidate_value, r.round) : "") +
      (r.base_value != null
        ? `<details data-detail-id="base-val-${esc(r.round)}"><summary>基线内容预览</summary><pre>${esc(formatVal(r.base_value))}</pre></details>`
        : "") +
      (r.candidate_value != null
        ? `<details data-detail-id="cand-val-${esc(r.round)}"><summary>候选内容预览</summary><pre>${esc(formatVal(r.candidate_value))}</pre></details>`
        : "") +
      (r.candidate_hash
        ? `<details data-detail-id="cand-hash-${esc(r.round)}"><summary>候选版本 · SHA-256</summary><code>${esc(r.candidate_hash)}</code></details>`
        : "")
    );
  }

  function traceBlock(title, summary, raw, detailId = "") {
    if (!summary && !raw) return "";
    const attr = detailId ? ` data-detail-id="${esc(detailId)}"` : "";
    return `<details${attr}><summary>${esc(title)}</summary>${summary ? `<p>${esc(summary)}</p>` : ""}${raw ? `<pre>${esc(raw)}</pre>` : ""}</details>`;
  }

  function repairBlocks(repairs, idPrefix = "repair") {
    if (!Array.isArray(repairs) || !repairs.length) return "";
    return repairs
      .map(
        (item, idx) =>
          `<details data-detail-id="${esc(idPrefix)}-${idx}"><summary>${esc(item.cluster_id || "修复建议")}</summary><p>${esc(item.change || "")}</p><p>${esc(item.expected_behavior || "")}</p></details>`,
      )
      .join("");
  }

  function renderCaseRunsList(label, caseData, idPrefix = "case") {
    if (!caseData || !Array.isArray(caseData.runs) || !caseData.runs.length) return "";
    return caseData.runs
      .map(
        (run, idx) =>
          `<details data-detail-id="${esc(idPrefix)}-run-${esc(run.run_index ?? idx)}"><summary>${esc(label)} #${(run.run_index ?? idx) + 1} · ${esc(scoreText(run.score))}${Number.isFinite(run.duration_ms) ? ` · ${Math.round(run.duration_ms)}ms` : ""}</summary>${run.grader_reason ? `<p><b>评分理由：</b>${esc(run.grader_reason)}</p>` : ""}${run.final_output ? `<pre>${esc(run.final_output)}</pre>` : '<p class="muted">（无文本回答输出）</p>'}</details>`,
      )
      .join("");
  }

  function diagnosticCasesOverview(r, exp, includeCandidate = true, idPrefix = "diag") {
    const diagIds = exp?.split?.diagnostic ?? [];
    if (!diagIds.length) return "";
    const baseList = r?.diagnostic_case_scores?.baseline ?? [];
    const candList = r?.diagnostic_case_scores?.candidate ?? [];
    const benchCases = new Map((state?.active_benchmark?.cases ?? []).map((c) => [c.case_id, c]));
    return diagIds
      .map((caseId) => {
        const b = baseList.find((x) => x.case_id === caseId);
        const c = includeCandidate ? candList.find((x) => x.case_id === caseId) : null;
        const bc = benchCases.get(caseId);
        const stmt = bc?.statement || bc?.prompt || "";
        const scoreSummary = c
          ? `${scoreText(b?.score)} → ${scoreText(c.score)}`
          : `基线 ${scoreText(b?.score)}`;
        const sideAttr = c ? "candidate" : "baseline";
        return `<details data-detail-id="${esc(idPrefix)}-case-${esc(r.round)}-${esc(caseId)}">
          <summary>训练集题目 · ${esc(caseId)} · ${esc(scoreSummary)}</summary>
          ${stmt ? `<details data-detail-id="${esc(idPrefix)}-stmt-${esc(r.round)}-${esc(caseId)}"><summary>题干 (${esc(caseId)})</summary><pre>${esc(stmt)}</pre></details>` : ""}
          ${c ? renderCaseRunsList("候选回答", c, `${idPrefix}-${r.round}-${caseId}-candidate`) : ""}
          ${b ? renderCaseRunsList("基线回答", b, `${idPrefix}-${r.round}-${caseId}-baseline`) : ""}
          <button class="link" data-case="${esc(caseId)}" data-round="${esc(r.round)}" data-side="${sideAttr}" data-split="diagnostic">查看完整题目与工作区详情 ${icon("out")}</button>
        </details>`;
      })
      .join("");
  }

  function evidence(e, r, exp) {
    if (e.event === "run.failed") {
      if (e.code === "run_paused") {
        return `<p>实验已按请求暂停，已完成阶段的结果已保存，可随时点击右上角继续执行。</p><code>run_paused</code>`;
      }
      const stageErr =
        r?.stages?.[e.stage]?.error ||
        Object.values(r?.stages || {}).find((s) => s?.error)?.error;
      const reason =
        stageErr ||
        {
          benchmark_drift: "题库版本已变化，请检查题库或新建实验。",
          unsupported_capability: "请检查服务端驱动是否支持本阶段。",
          stage_precondition_failed: "请检查前置阶段和输入资源。",
        }[e.code] ||
        "检查运行环境和上一步的结果后重试。";
      return `<p>${esc(reason)}</p><code>${esc(e.code || "run.failed")}</code>`;
    }
    if (e.event === "run.started")
      return facts(
        ["来源", exp.source_id],
        ["每题运行", exp.runs_per_case],
        ["执行模型", formatRuntimeModel(exp.runtime)],
      );
    if (e.event === "trial.recorded") return "<p>请在验证报告的资源用量中核对这次执行的计分和用量。</p>";
    if (e.event === "model.retry" || e.event === "model.call" || e.event === "diagnostic.retry") {
      return "<p>请在验证报告的诊断与纠错中查看候选、重试原因及依据。</p>";
    }
    if (e.attempt && !e.current && (e.index === 1 || e.index === 2)) {
      return facts(["候选版本", "V" + e.attempt], ["训练集题目", e.case_id], ["得分", scoreText(e.score)]) +
        "<p>这条记录属于另一版候选。请在验证报告中查看该版本的诊断与逐题得分。</p>";
    }
    if (e.event === "case.completed") {
      const holdout = e.index === 3;
      const sideKey = e.side === "candidate" ? "candidate" : "baseline";
      const sideLabel = sideKey === "candidate" ? "候选回答" : "基线回答";
      const caseData = (
        holdout ? r?.holdout_case_scores?.[sideKey] : r?.diagnostic_case_scores?.[sideKey]
      )?.find((x) => x.case_id === e.case_id) ?? null;
      const benchCase =
        (state?.active_benchmark?.cases ?? []).find((c) => c.case_id === e.case_id) ?? null;
      const stmt = benchCase?.statement || benchCase?.prompt || "";
      return (
        facts(
          [holdout ? "测试集题目" : "训练集题目", e.case_id],
          ["版本", e.side === "candidate" ? "候选" : "基线"],
          ["得分", scoreText(e.score)],
        ) +
        (stmt
          ? `<details data-detail-id="ev-stmt-${esc(e.id)}-${esc(e.case_id)}"><summary>查看题干 (${esc(e.case_id)})</summary><pre>${esc(stmt)}</pre></details>`
          : "") +
        renderCaseRunsList(sideLabel, caseData, `ev-${e.id}-${sideKey}`) +
        (e.case_id
          ? `<button class="link" data-case="${esc(e.case_id)}" data-round="${esc(r.round)}" data-side="${sideKey}" data-split="${holdout ? "holdout" : "diagnostic"}">查看题目与运行详情 ${icon("out")}</button>`
          : "")
      );
    }
    if (e.event === "proof.issued")
      return `<p>验证凭证 · SHA-256</p><code>${esc(e.proof_sha256)}</code>`;
    if (e.event === "stage.started") return `<p>${esc(STAGES[e.index]?.desc)}</p>`;
    if (!e.current)
      return "<p>这是此前一次执行的记录。本轮已重新执行，以最新结果为准。被覆盖的诊断和提案见下方尝试列表。</p>";
    if (e.index === 0)
      return (
        facts(
          ["训练集题目", exp.split?.diagnostic?.length],
          ["基线均分", scoreText(trajectory.scores(r, false)[0])],
          ["每题运行", exp.runs_per_case],
        ) + diagnosticCasesOverview(r, exp, false, "core-diag-0")
      );
    if (e.index === 1)
      return (
        `<p>${esc(r.diagnosis_summary || "暂未收到诊断摘要。")}</p>` +
        (r.clusters || [])
          .map(
            (c, idx) =>
              `<details data-detail-id="cluster-${esc(r.round)}-${idx}"><summary>${esc(c.label)}</summary><p>${esc(c.evidence_summary)}</p></details>`,
          )
          .join("") +
        traceBlock(
          "诊断输入与模型回复",
          r.diagnose_input_summary,
          r.diagnose_raw_reply,
          `diagnose-trace-${r.round}`,
        )
      );
    if (e.index === 2)
      return (
        changes(r) +
        comparison(r, false) +
        diagnosticCasesOverview(r, exp, true, "core-diag-2") +
        repairBlocks(r.propose_repairs, `core-r-${r.round}-repair`) +
        traceBlock(
          "提案输入与模型回复",
          r.propose_input_summary,
          r.propose_raw_reply,
          `propose-trace-${r.round}`,
        )
      );
    return `<p>测试集 · ${gateLabel(r)}</p>` + verification(r, exp);
  }

  function runPane(exp, r, p) {
    const events = trajectory.describe(trail.events, r.selected_attempt);
    const current = events.find((e) => e.id === trail.pin) || events.at(-1);
    const rows = events
      .map((e, i) => {
        const latest = p.run && e === events.at(-1);
        const failed = e.event === "run.failed";
        const tone = latest ? "currentEvent" : failed && e.code !== "run_paused" ? "failed" : "";
        return `<button data-workbench-action="event/${i}" aria-pressed="${e === current}" class="${tone}">
        <time>${clock(e.ts)}</time><span class="eventDot"><i>${latest ? "" : icon(failed ? "x" : "check")}</i></span>
        <span class="eventName" title="${esc(e.label)}">${esc(e.label)}</span>${icon("next")}</button>`;
      })
      .join("");
    const detail = current
      ? `<div class="row eventMeta">${pill(STAGES[current.index]?.title || "实验", p.run ? "live" : "")}
      <small>${clock(current.ts)}</small><small class="push">${esc(current.run_id)}</small></div>
      <h3>${esc(current.label)}</h3>${evidence(current, r, exp)}`
      : `<p>${trail.loading ? "正在恢复运行记录…" : "暂无事件记录。"}${p.done ? "可查看已保存的验证结果。" : ""}</p>`;
    const hint = trail.error
      ? "历史事件暂不可用"
      : trail.interrupted && p.run
        ? "实时连接中断，正通过服务状态更新"
        : "";
    const attempts = (trail.attempts || [])
      .map(
        (attempt, index) => `<details data-detail-id="attempt-${esc(r.round)}-${index}">
        <summary>被覆盖的尝试 ${index + 1}${attempt.candidate_hash ? " · " + esc(String(attempt.candidate_hash).slice(0, 12)) : ""}</summary>
        <p>${esc(attempt.diagnosis_summary || "无诊断摘要")}</p>
        ${traceBlock("诊断输入与模型回复", attempt.diagnose_input_summary, attempt.diagnose_raw_reply, `attempt-${r.round}-${index}-diagnose-trace`)}
        <p>${esc(attempt.propose_rationale || "无提案说明")}</p>
        ${repairBlocks(attempt.propose_repairs, `attempt-${r.round}-${index}-repair`)}
        ${traceBlock("提案输入与模型回复", attempt.propose_input_summary, attempt.propose_raw_reply, `attempt-${r.round}-${index}-propose-trace`)}
        ${(attempt.holdout_case_scores?.candidate || [])
          .map((item) => `<p>测试集 ${esc(item.case_id)} · ${esc(scoreText(item.score))}</p>`)
          .join("")}
      </details>`,
      )
      .join("");
    return `<section id="runTrail" class="panel" data-state="${p.run ? "live" : p.failed ? "failed" : p.done ? "done" : "idle"}">
      <div class="row trailBar"><h3>运行轨迹</h3>${pill("第 " + r.round + " 轮")}${pill(formatAlgorithm(exp, r, true))}<small>${events.length} 条事件</small>
        ${hint ? '<small class="hot">' + hint + "</small>" + btn("重试", "reload", "", "link") : ""}
        <button class="liveLink push" data-workbench-action="follow" ${trail.pin ? "" : "disabled"}>
        <i class="led"></i>${trail.pin ? (p.run ? "回到当前步骤" : "回到最新结果") : p.run ? "跟随运行" : "最新记录"}</button></div>
      <div class="traceGrid"><div id="eventList" role="group" aria-label="按时间查看事件">${rows}</div>
        <div id="eventDetail" aria-live="polite">${detail}</div></div>
        ${attempts ? `<div class="stack"><h3>被覆盖的尝试</h3>${attempts}</div>` : ""}</section>`;
  }

  function gatePage(exp, r, p) {
    const current = r.round === exp.current_round;
    const isPushOnly = isPushOnlyExp(exp);
    const writable = current && !isPushOnly && !exp.active_run;
    const readOnly = isReadOnlyRound(exp, r);
    const canDeploy = writable && !readOnly && r.candidate_hash && !r.deployed && r.status !== "failed" &&
      r.stages?.holdout_eval?.status === "completed" && hasScope("skills:deploy_approved");
    const canRollback = writable && (r.deployed?.backup_id || r.write_receipt?.restore_ref) &&
      hasScope("skills:rollback");
    const nextReady = canStartNextRound(exp, r, p);
    const nextHint = nextReady ? "" : nextRoundBlockReason(exp, r, p);
    const controls =
      btn("运行轨迹", "core", "history") +
      (r.proof_sha256
        ? `<button class="btn" data-action="export-proof-bundle" data-round="${esc(r.round)}">导出证明包</button>`
        : "") +
      (canDeploy && r.gate_status === "approved" && r.proof_sha256
        ? command("写回候选版本", "deploy-round", "primary")
        : "") +
      (canDeploy && r.gate_status === "rejected" && hasScope("skills:override")
        ? command("强制覆盖写回…", "open-override")
        : "") +
      (canRollback ? command("回滚本轮写回", "rollback-skill") : "") +
      (current && canRun() && (p.done || p.run || r.status === "paused" || p.failed)
        ? command(
            "开启下一轮",
            "next-round",
            nextReady && !(canDeploy && r.gate_status === "approved") ? "primary" : "btn",
            !nextReady,
            nextHint,
          )
        : "");
    const deployStatus = r.deployed
      ? `<p class="good">已写回目标环境 · 请求号 <code>${esc(r.deployed.request_id)}</code>${r.deployed.backup_id ? ` · 备份 <code>${esc(r.deployed.backup_id)}</code>` : ""}</p>`
      : readOnly ? "<p>本轮为只读对照，不签发写回凭证。</p>"
      : "<p>运行实验不会自动写回目标环境。写回需要单独授权。</p>";
    sheet(
      names.gate,
      [targetName(exp), exp.benchmark_id, "第 " + r.round + " 轮"].join(" · "),
      verificationUI.panel() + (r.status === "no_change"
        ? `<article class="panel stack"><h2>无需改动</h2><p>训练集基线 ${scoreText(trajectory.scores(r, false)[0])}。未生成候选，已跳过测试集。</p></article>`
        : `<div class="split">
        <article class="panel stack"><div class="between"><h2>测试集结果</h2>${pill(gateLabel(r), r.gate_status === "approved" || r.deployed ? "ready" : r.gate_status === "rejected" ? "bad" : "")}</div>
        ${verification(r, exp)}
        ${deployStatus}</article>
        <article class="panel stack"><h2>训练集复测</h2>${comparison(r, false)}${diagnosticCasesOverview(r, exp, true, "gate-diag")}${changes(r)}${repairBlocks(r.propose_repairs, `gate-r-${r.round}-repair`)}</article>
      </div>`),
      controls,
      r.round,
    );
  }

  function benchmarkCasesList(exp, r) {
    const diagIds = exp?.split?.diagnostic ?? [];
    const holdoutIds = exp?.split?.holdout ?? [];
    if (!diagIds.length && !holdoutIds.length) return "";
    const caseMap = new Map((state?.active_benchmark?.cases ?? []).map((c) => [c.case_id, c]));
    const diagBase = r?.diagnostic_case_scores?.baseline ?? [];
    const diagCand = r?.diagnostic_case_scores?.candidate ?? [];
    const holdBase = r?.holdout_case_scores?.baseline ?? [];
    const holdCand = r?.holdout_case_scores?.candidate ?? [];
    const comps = r?.case_comparisons ?? [];
    const renderRow = (caseId, split) => {
      const bc = caseMap.get(caseId);
      const title = bc?.title && bc.title !== caseId ? `${bc.title} (${caseId})` : caseId;
      let bScore = null;
      let cScore = null;
      if (split === "holdout") {
        const comp = comps.find((x) => x.case_id === caseId);
        const hb = holdBase.find((x) => x.case_id === caseId);
        const hc = holdCand.find((x) => x.case_id === caseId);
        bScore = comp?.baseline_score ?? hb?.score ?? null;
        cScore = comp?.candidate_score ?? hc?.score ?? null;
      } else {
        const db = diagBase.find((x) => x.case_id === caseId);
        const dc = diagCand.find((x) => x.case_id === caseId);
        bScore = db?.score ?? null;
        cScore = dc?.score ?? null;
      }
      const scoreSummary =
        bScore != null || cScore != null
          ? `${scoreText(bScore)} → ${scoreText(cScore)}`
          : "尚未评测";
      const sideAttr = cScore != null ? "candidate" : "baseline";
      return `<div class="between bench-case-row">
        <div class="row">${pill(split === "holdout" ? "测试集" : "训练集")}<b>${esc(title)}</b><small class="mono">${esc(scoreSummary)}</small></div>
        <button class="link" data-case="${esc(caseId)}" data-round="${esc(r.round)}" data-side="${sideAttr}" data-split="${split}">查看题目与运行详情 ${icon("out")}</button>
      </div>`;
    };
    return `<details class="case-details" data-detail-id="bench-cases-${esc(exp.exp_id)}">
      <summary>题库题目明细（训练集 ${diagIds.length} 题 · 测试集 ${holdoutIds.length} 题）</summary>
      <div class="case-details-body">
        ${diagIds.map((id) => renderRow(id, "diagnostic")).join("")}
        ${holdoutIds.map((id) => renderRow(id, "holdout")).join("")}
      </div>
    </details>`;
  }

  function engine(exp, r, p) {
    const stage = STAGES[p.step];
    const avail = stageFeaturesFor(exp);
    const current = exp.current_round === r.round;
    const disabled = !canRun() || !avail[stage?.key] || !current || !!exp.active_run;
    const pending = p.step === 0 && !p.failed;
    const unchanged = r.status === "no_change";
    const isPaused = r.status === "paused";
    const managed = !!exp.verification_mode;
    const unconfirmed = isPaused && exp.active_run?.pause_reason === "evaluation_unconfirmed";
    const deliverable = canOpenDelivery(r);
    const nextReady = canStartNextRound(exp, r, p);
    const nextHint = nextReady ? "" : nextRoundBlockReason(exp, r, p);
    const deliveryHint = deliverable ? "" : "本轮未生成可交付候选或未进入测试集";
    const nextBtn = (asPrimary = false) =>
      current && canRun()
        ? command("开启下一轮", "next-round", asPrimary && nextReady ? "primary" : "btn", !nextReady, nextHint)
        : "";
    const controls = p.done
      ? nextBtn(!deliverable) + primary("验证与交付", "gate", "arrow", !deliverable, deliveryHint)
      : p.run
        ? nextBtn(false) + command("暂停运行", "pause-run", "btn", !canRun() || (managed && p.run.status === "queued")) + btn("刷新状态", "refresh")
        : managed && current && isPaused
          ? nextBtn(false) + command("结束本轮", "cancel-verification", "btn", !canRun()) +
            (unconfirmed ? "" : command("继续验证", "resume-verification", "primary", !canRun()))
        : managed && current && p.failed
          ? command("开启下一轮", "next-round", "primary", !nextReady, nextHint)
        : managed && current
          ? command("核对验证计划", "run-auto", "primary", disabled || avail.auto === false)
        : current
          ? (isPaused || p.failed ? nextBtn(false) : "") + command(
              (isPaused ? "继续" : p.failed ? "重试" : "运行") + (stage?.title || "当前阶段"),
              "run-recommended-stage",
              pending && avail.auto ? "btn" : "primary",
              disabled,
            ) + (pending && avail.auto ? command("运行完整实验", "run-auto", "primary", disabled) : "")
          : "";
    const phase = p.run
      ? p.step < 0
        ? "排队中"
        : "运行中"
      : isPaused
        ? "已暂停"
        : p.failed
          ? "运行失败"
          : "待运行";
    const heading = p.done ? gateLabel(r) : stage?.title || "等待执行";
    const budget = r.max_trials == null ? "" :
      ` · 已计分 ${esc(r.completed_trials)} / ${esc(r.max_trials)} 次 · 模型重试 ${esc(r.model_retries?.length ?? 0)} 次`;
    const amount = p.total ? Math.min(1, p.count / p.total) : 0;
    const caption = p.done
      ? unchanged
        ? "训练集全部通过，未发现需要修复的问题。本轮未生成候选，也未进行测试集评测。"
        : r.status === "cancelled" ? "已结束本轮，保留已计分和未完成的记录。"
        : r.status === "diagnosis_only" ? "本轮只保留诊断归因，没有生成可交付的候选。"
        : r.stages.holdout_eval?.status === "skipped" ? "本轮在诊断后停止，未执行测试集对照。"
        : "测试集评测已完成，可查看训练集与测试集的对照成绩。"
      : unconfirmed ? "上次派发的评测结果未确认，不能直接重发。请核对已记录用量后结束本轮。"
      : managed && p.failed ? "本次验证已停止。请先核对失败记录与用量，需要再次验证时开启新一轮。"
      : !p.run && !canRun()
        ? "当前连接只有查看权限。"
        : !p.run && !avail[stage?.key]
          ? "当前服务未启用本阶段驱动，请检查 RSI 服务配置。"
          : isPaused
            ? "实验已暂停并冻结当前进度，点击右上角可继续执行。"
            : p.failed
              ? "本次运行已停止。查看轨迹中的失败记录，再重试当前阶段。"
            : p.run && p.total && p.count
              ? (p.step === 3 ? "基线与候选测试集评测" : "训练集评测") +
                " · 已完成 " +
                p.count +
                " / " +
                p.total +
                " 项"
              : stage?.desc || "等待服务开始执行。";
    const steps = STAGES.map((s, i) => {
      const completed = p.run ? i < p.step : r.stages[s.key]?.status === "completed";
      const selected = i === p.step;
      const tone = selected ? (p.run ? "now" : p.failed ? "failed" : "pending") : completed ? "past" : "";
      const recorded = trail.events.some((e) => e.stage === s.key && e.event.startsWith("stage."));
      return `<button data-workbench-action="phase/${i}" ${recorded ? "" : "disabled"} class="${tone}"
        ${selected ? 'aria-current="step"' : ""} style="--cursor:${selected ? amount * 100 : 0}%">
        <div class="track"><b ${selected ? 'style="transform:scaleX(' + amount + ')"' : ""}></b></div><span>0${i + 1}</span>${s.title}</button>`;
    }).join("");
    const rounds =
      exp.rounds.length < 2
        ? ""
        : `<select id="round-select" aria-label="实验轮次">${exp.rounds.map((x) => option(x.round, "第 " + x.round + " 轮", x.round === r.round)).join("")}</select>`;
    const panel = `<section id="enginePanel" class="panel${p.run ? " working" : ""}">
      <div class="reactor">${motor(true)}</div><div class="engineInfo">
      <div class="between"><h2 id="stageName" aria-live="polite">${heading}${p.done ? "" : (stage ? "<small>0" + (p.step + 1) + " / 04</small>" : "") + pill(phase, p.run ? "live" : p.failed ? "bad" : "")}</h2>
      <div class="actions" id="engineControls">${controls}</div></div>
      <p id="stageDetail">${esc(caption)}${budget}</p><div id="stages" role="group" aria-label="实验阶段">${steps}</div>
      </div></section>`;
    const caseMap = new Map((state.active_benchmark?.cases ?? []).map((c) => [c.case_id, c]));
    const editableSplit =
      canRun() &&
      !exp.split_locked &&
      !exp.active_run &&
      exp.split?.diagnostic?.length &&
      exp.split?.holdout?.length;
    const splitControls = editableSplit
      ? `<details id="split-panel" class="case-details" data-detail-id="split-panel-${esc(exp.exp_id)}"><summary>调整训练集与测试集分组</summary><div class="case-details-body"><div class="row"><select id="swap-from" aria-label="从训练集移出">${exp.split.diagnostic.map((id) => option(id, "训练集 · " + (caseMap.get(id)?.title || id))).join("")}</select><select id="swap-to" aria-label="从测试集换入">${exp.split.holdout.map((id) => option(id, "测试集 · " + (caseMap.get(id)?.title || id))).join("")}</select>${command("交换分组", "swap-split")}</div></div></details>`
      : "";
    const benchCases = benchmarkCasesList(exp, r);
    const inspectTargetBtn = exp.target_id
      ? `<button class="link" data-action="inspect-target" data-target="${esc(exp.target_id)}" data-scope="${esc(exp.scope || "default")}">查看当前目标资产 ${icon("out")}</button>`
      : "";
    const seedInfo = exp.seed_session_ids?.length
      ? `<p>种子诊断会话 · ${exp.seed_session_ids.length} 条 (${esc(exp.seed_session_ids.map(shortSessionId).join(", "))})</p>`
      : "";
    const config = `<div class="split"><article class="panel stack">
      <div class="between"><div class="row">${art("target")}<h2>实验目标</h2></div>${pill(exp.target_kind || "skill")}${exp.seeded_skill ? pill("内置 Skill 包", "ready") : ""}</div>
      <div><h3>${esc(targetName(exp))}</h3><p>${esc(exp.source_id)} · ${esc(formatRuntimeModel(exp.runtime))} · ${esc(formatEvalEnv(exp.eval_environment, true))}</p></div>
      ${seedInfo}
      <p>启动后会调用已配置的评测和改写驱动，可能产生模型费用。写回需单独审核。</p>
      ${inspectTargetBtn}
      </article><article class="panel stack">
      <div class="between"><div class="row">${art("bench")}<h2>评测题库</h2></div>${pill(exp.split_locked ? "分组已锁定" : "可调整分组")}</div>
      <div><h3>${esc(exp.benchmark_id)}</h3><p>训练集 ${exp.split?.diagnostic?.length ?? "—"} 题 · 测试集 ${exp.split?.holdout?.length ?? "—"} 题 · 每题 ${esc(exp.runs_per_case ?? "—")} 次</p></div>
      <p>${esc(formatAlgorithm(exp, r, true))} · ${esc(exp.gate_policy)} · ${esc(exp.benchmark_content_sha256?.slice(0, 12))}</p>
      ${splitControls}${benchCases}</article></div>`;
    const hasTrace = trail.events.length || p.run || p.done || p.failed || p.step > 0;
    sheet(
      names.core,
      [exp.source_id, targetName(exp), exp.benchmark_id].join(" · "),
      panel + (hasTrace ? verificationUI.panel() + runPane(exp, r, p) : "") + config,
      rounds + btn("运行记录", "history", "history") + btn("新建实验", "target", "plus"),
      r.round,
    );
    if (p.run) diagram.runMotor($("enginePanel").querySelector(".motor"), p.step);
  }

  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      render();
    });
  }

  function displayedRound(exp) {
    const isLab = view === "core" || view === "gate";
    const number = roundNumber ?? (isLab && trail?.pin ? trail.round : exp?.active_run?.round);
    return exp?.rounds?.find((r) => r.round === number) ?? activeRound(exp);
  }

  function render() {
    if (!state || waiting) return;
    const exp = state.active_experiment;
    const key = JSON.stringify([
      state.connection?.l3_url,
      state.session?.project_id,
      state.session?.agent_id,
      state.selection?.selected_source_id,
      exp?.exp_id,
    ]);
    if (selectionKey !== key) {
      if (selectionKey) roundNumber = null;
      selectionKey = key;
      presetBench = presetTarget = "";
      trail = null;
    }
    const isLab = view === "core" || view === "gate";
    const round = displayedRound(exp);
    if (trail?.round !== round?.round) trail = null;
    if (round && (isLab || exp.active_run)) syncTrail(exp, round);
    $("rsi-workbench").classList.toggle("rejected", round?.gate_status === "rejected");
    const p = round && trajectory.progress(exp, round, trail?.events || []);
    showRunning(exp, round);
    $("project").textContent = state.session?.project_id || "RSI";
    if (!pageMorph.active) {
      $("canvas").hidden = view !== "map";
      $("page").hidden = view === "map";
    }
    if (!$("shortcuts").hidden) shortcuts(round, p);
    if (view === "map") return drawMap(exp, round, p);
    if (view === "history") return historyPage();
    if (!isLab) return resources();
    if (!exp || !round) {
      const [label, to] = next();
      sheet(
        names[view],
        "选择实验目标和题库后开始一轮进化。",
        empty(
          "core",
          "先创建实验",
          "指定一个 Skill 或其他目标，再为它选择题库。",
          primary(label, to === "core" ? "target" : to),
        ),
        btn("运行记录", "history", "history"),
      );
      return;
    }
    if (view === "gate") gatePage(exp, round, p);
    else engine(exp, round, p);
    void verificationUI.report(exp, round);
  }

  function navigate(to, fromRect) {
    const previous = view;
    const wasInFlight = pageMorph.active;
    const shellRect =
      fromRect ||
      (shellAnim.visible && shellAnim.hoveredId === to ? getShellPresentationRect() : null);
    const nodeEl = document.querySelector(`[data-node="${to}"]`);
    const previousNode = shellRect || (typeof nodeEl?.getBoundingClientRect === "function" ? nodeEl.getBoundingClientRect() : null);

    // Dismiss hover shell cleanly when leaving map
    if (to !== "map") {
      const shellEl = $("hover-shell");
      shellAnim.pinned = false;
      shellAnim.hoveredId = null;
      shellAnim.visible = false;
      shellAnim.opacity.snap(0);
      if (shellEl) {
        shellEl.style.opacity = "0";
        shellEl.classList.remove("interactive");
      }
      setBoardFocus(null);
    }

    view = to;
    if (to !== "core" && to !== "gate") roundNumber = null;
    if (to === "map") mapKey = "";
    if (!$("shortcuts").hidden) {
      if (!dock.matches) toggleAssistant();
      else if (chatExpanded()) expandChat(false);
    }
    $("page").scrollTop = 0;
    const hash = to === "map" ? "" : "#" + to + (roundNumber ? "/" + roundNumber : "");
    if (location.hash !== hash)
      history.replaceState(null, "", location.pathname + location.search + hash);

    const canMorph =
      !diagram.reduced.matches &&
      $("morph-ghost") &&
      typeof window !== "undefined" &&
      typeof window.innerWidth === "number";

    if (canMorph && previous === "map" && to !== "map" && previousNode) {
      pageMorph.originId = to;
      pageMorph.mode = "detail";
      pageMorph.active = true;
      $("canvas").hidden = false;
      $("page").hidden = false;
      render();
      const dest = getDetailTargetRect();
      if (!wasInFlight) {
        pageMorph.x.snap(previousNode.left);
        pageMorph.y.snap(previousNode.top);
        pageMorph.w.snap(previousNode.width);
        pageMorph.h.snap(previousNode.height);
        pageMorph.r.snap(14);
        pageMorph.progress.snap(0);
      }
      const cfg = { stiffness: 300, damping: 24 };
      pageMorph.x.set(dest.left, cfg);
      pageMorph.y.set(dest.top, cfg);
      pageMorph.w.set(dest.width, cfg);
      pageMorph.h.set(dest.height, cfg);
      pageMorph.r.set(13, cfg);
      pageMorph.progress.set(1, { stiffness: 280, damping: 23 });
      wakeLoop(stepPageMorph);
      return;
    }

    if (canMorph && previous !== "map" && to === "map") {
      pageMorph.mode = "map";
      pageMorph.active = true;
      $("canvas").hidden = false;
      $("page").hidden = false;
      render();
      const originNode = document.querySelector(`[data-node="${pageMorph.originId || previous}"]`);
      const endRect =
        typeof originNode?.getBoundingClientRect === "function"
          ? originNode.getBoundingClientRect()
          : {
              left: window.innerWidth / 2 - 110,
              top: window.innerHeight / 2 - 70,
              width: 220,
              height: 140,
            };
      if (!wasInFlight) {
        const cur = getDetailTargetRect();
        pageMorph.x.snap(cur.left);
        pageMorph.y.snap(cur.top);
        pageMorph.w.snap(cur.width);
        pageMorph.h.snap(cur.height);
        pageMorph.r.snap(13);
        pageMorph.progress.snap(1);
      }
      const retCfg = { stiffness: 320, damping: 26 };
      pageMorph.x.set(endRect.left, retCfg);
      pageMorph.y.set(endRect.top, retCfg);
      pageMorph.w.set(endRect.width, retCfg);
      pageMorph.h.set(endRect.height, retCfg);
      pageMorph.r.set(14, retCfg);
      pageMorph.progress.set(0, { stiffness: 300, damping: 25 });
      wakeLoop(stepPageMorph);
      return;
    }

    pageMorph.active = false;
    pageMorph.mode = to === "map" ? "map" : "detail";
    render();
  }

  async function select(body, to) {
    if (actionPending) return;
    await runAction(() => api("/selection", { body }), true);
    if (Object.entries(body).every(([k, v]) => state.selection?.[k] === v)) navigate(to);
    else announce("未能切换到所选资源，请刷新后重试。");
  }

  function configure() {
    if (!source()) return navigate("harness");
    if (!readyBenches().length) return navigate("bench");
    openExpDialog(presetTarget, presetBench || undefined);
  }

  function go(action) {
    const [to, id] = action.split("/");
    if (to === "refresh" || to === "reload") {
      if (actionPending) return;
      if (to === "reload" && trail) trail.request = undefined;
      signature = "";
      return void refresh(true);
    }
    if (to === "fit") return diagram.fit();
    if (to === "out" || to === "in") return diagram.scaleBy(to === "out" ? 0.84 : 1.19);
    if (!state) return;
    if (to === "assistant") return toggleAssistant();
    if (to === "expand-chat") return expandChat(!chatExpanded());
    if (to === "next") return go(next()[1]);
    if (to === "source")
      return void select(
        { selected_source_id: state.sources[id].source_id, selected_exp_id: null },
        "target",
      );
    if (to === "experiment") {
      if (!state.experiments?.some((e) => e.exp_id === id) || actionPending) return;
      roundNumber = null;
      if (trail) trail.pin = null;
      return void select({ selected_exp_id: id }, "core");
    }
    if (to === "suite") {
      presetBench = state.benchmarks[id].benchmark_id;
      if (!presetTarget) return navigate("target");
      return configure();
    }
    if (to === "pick") {
      const t = targets()[id];
      if (!t) return;
      if (t.kind === "context_memory" || t.capabilities?.experiment === false) return;
      presetTarget = t.skillName || targetChoice(t);
      return configure();
    }
    if (to === "configure") {
      presetTarget = "";
      return configure();
    }
    if (to === "event" || to === "follow" || to === "phase") {
      if (!trail) return;
      const e =
        to === "phase"
          ? trail.events.findLast((e) => e.stage === STAGES[id].key && e.event.startsWith("stage."))
          : trail.events[id];
      trail.pin = e ? trajectory.id(e) : null;
      render();
      if (to === "phase")
        $("eventList")?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (to === "history" || to === "map") presetTarget = presetBench = "";
    navigate(to);
  }

  let briefCases = "";
  let briefActions = "";

  function shortcuts(round, progress) {
    $("brief-content").hidden = $("brief-prompt").hidden = waiting;
    if (waiting) {
      $("brief-heading").textContent = "连接中断 · 暂无最新简报";
      return;
    }
    const exp = state.active_experiment;
    const brief = round
      ? roundBrief(exp, round, progress, gateLabel(round), canRun(), stageFeaturesFor(exp)[STAGES[progress.step]?.key])
      : preparationBrief(!!state.session, !!source(), targets().length, readyBenches().length);
    const warning = progress?.failed || (round?.gate_status === "rejected" && !round.deployed);
    $("brief-heading").textContent = (brief.label ?? "实验准备") + " · " + brief.title;
    $("brief-heading").classList.toggle("warning", !!warning);
    $("brief-progress").innerHTML = round ? buildStageMiniBar(round, progress) : "";
    $("suggestion").textContent = [...(brief.scores ?? [brief.counts]), brief.detail].join("\n");
    $("brief-prompt").textContent = brief.prompt;
    $("brief-copy").onclick = () => copyText(brief.text);
    $("brief-insert").value = brief.text;

    // Preserve keyboard focus across polling when the available actions stay the same.
    const cases = (brief.losses ?? []).slice(0, 3).map(({ id, base, score }) =>
      `<button class="briefCase" data-case="${esc(id)}" data-round="${esc(round.round)}" data-side="candidate" data-split="holdout">
        <span>${esc(id)}</span><span class="mono">${scoreText(base)} → ${scoreText(score)}</span>查看题目</button>`
    ).join("");
    const review = progress?.done && canOpenDelivery(round);
    const actions = round
      ? (review ? primary("验证与交付", "gate") + btn("查看轨迹", "core", "history")
        : primary("查看轨迹", "core", "history") + btn("刷新状态", "refresh"))
      : primary(...next()) + (source() ? btn("从会话提题", "trace") : btn("查看 Adapter", "adapter"));
    if (briefCases !== cases) $("brief-cases").innerHTML = briefCases = cases;
    if (briefActions !== actions) $("quick").innerHTML = briefActions = actions;
  }

  const chatExpanded = () => $("rsi-workbench").classList.contains("chatExpanded");

  function expandChat(expanded) {
    $("rsi-workbench").classList.toggle("chatExpanded", expanded);
    if (!expanded && view === "map") diagram.fit();
    const control = $("chat-expand");
    control.setAttribute("aria-pressed", String(expanded));
    control.title = expanded ? "返回工作台" : "展开对话";
    control.setAttribute("aria-label", control.title);
    control.innerHTML = icon(expanded ? "back" : "fit");
    $("chat-input").focus({ preventScroll: true });
  }

  function toggleAssistant() {
    const open = $("shortcuts").hidden;
    $("orb").hidden = open;
    $("orb").setAttribute("aria-expanded", String(open));
    if (chatExpanded()) expandChat(false);
    $("shortcuts").hidden = !open;
    if (view === "map" && dock.matches) diagram.fit();
    if (!open) {
      $("orb").focus({ preventScroll: true });
      return;
    }
    const exp = state.active_experiment;
    const round = displayedRound(exp);
    shortcuts(round, round && trajectory.progress(exp, round, trail?.events || []));
    $("chat-input").focus({ preventScroll: true });
    if (!diagram.reduced.matches) {
      $("shortcuts").animate(
        [{ opacity: 0, transform: "translateX(16px)" }, { opacity: 1, transform: "none" }],
        { duration: 180, easing: "ease-out" },
      );
    }
  }
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing || document.querySelector("dialog[open]")) return;
    if (globalThis.CSS?.supports("selector(select:open)") && document.querySelector("select:open")) return;
    if (!$("shortcuts").hidden) {
      if (chatExpanded()) expandChat(false);
      else toggleAssistant();
      return;
    }
    if (view !== "map") {
      navigate("map");
      return;
    }
    if (shellAnim.visible) closeHoverShell(true);
  });
  $("rsi-workbench")
    .querySelectorAll("[data-icon]")
    .forEach((el) => (el.outerHTML = icon(el.dataset.icon)));
  const applyTheme = (dark) => {
    $("rsi-workbench").classList.toggle("dark", dark);
    $("theme").setAttribute("aria-pressed", String(dark));
    $("theme").innerHTML = icon(dark ? "sun" : "moon");
  };
  try {
    const savedTheme = localStorage.getItem("rsi-wb-theme");
    applyTheme(
      savedTheme ? savedTheme === "dark" : document.documentElement.classList.contains("dark"),
    );
  } catch {}
  $("theme").onclick = () => {
    const dark = !$("rsi-workbench").classList.contains("dark");
    applyTheme(dark);
    try {
      localStorage.setItem("rsi-wb-theme", dark ? "dark" : "light");
    } catch {}
  };
  document.addEventListener("click", (e) => {
    const retry = e.target.closest("[data-retry-tree]");
    if (retry) return void loadSkill(retry.closest(".skillGroup"));
    const b = e.target.closest("[data-workbench-action]");
    if (b && !b.disabled) go(b.dataset.workbenchAction);
  });
  document.addEventListener("change", (e) => {
    if (e.target.id === "round-select") {
      roundNumber = Number(e.target.value);
      navigate("core");
    }
  });
  window.addEventListener("resize", () => {
    closeHoverShell(true);
    if (view === "map") {
      mapKey = "";
      schedule();
    }
  });
  return {
    selectWorkspace(id) {
      return select({ selected_source_id: id, selected_exp_id: null }, "target");
    },
    assistantRound() {
      return waiting ? undefined : displayedRound(state?.active_experiment);
    },
    reviewingHistory() {
      return (view === "core" || view === "gate") && (roundNumber !== null || !!trail?.pin);
    },
    reviewingTraces() {
      return view === "trace" && (selectedSessionKeys.size > 0 || $("trace-dialog")?.open || selectedTraceTurns.size > 0);
    },
    render() {
      waiting = false;
      render();
    },
    nextRound() {
      roundNumber = null;
      if (trail) trail.pin = null;
      if (view === "core") history.replaceState(null, "", "#core");
    },
    created() {
      roundNumber = null;
      navigate("core");
    },
    ingest(run, e) {
      if (
        trail?.expId !== state?.active_experiment?.exp_id ||
        trail?.round !== run.round ||
        !Number.isInteger(e.seq) ||
        e.seq < 1
      )
        return;
      const last = trail.events.at(-1);
      if (last?.run_id === e.run_id && last.seq >= e.seq) return;
      trail.events.push(e);
      trail.interrupted = false;
      if (view === "map" || view === "core" || view === "gate") schedule();
    },
    interrupted() {
      if (trail) {
        trail.interrupted = true;
        schedule();
      }
    },
    unavailable() {
      waiting = true;
      if (!$("shortcuts").hidden) shortcuts();
      $("canvas").hidden = true;
      $("page").hidden = false;
      delete $("page").dataset.renderedHtml;
      delete $("page").dataset.renderedView;
      $("page").innerHTML =
        "<div>" +
        empty(
          "adapter",
          "无法读取工作台状态",
          "检查插件和服务连接后重新加载。",
          btn("重试", "refresh"),
        ) +
        "</div>";
    },
  };
}
