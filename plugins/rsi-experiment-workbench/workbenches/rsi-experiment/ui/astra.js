function createAstra() {
  const $ = field;
  const diagram = createDiagram(go);
  const dock = matchMedia("(min-width: 1160px)");
  const { icon, art, motor } = diagram;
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
      const key = detailKey(det);
      if (!key) return;
      detailOpenState.set(key, Boolean(det.open));
    },
    true,
  );

  const btn = (title, action, glyph = "", type = "btn", disabled = false) =>
    `<button class="${type}" data-astra="${esc(action)}" ${disabled ? "disabled" : ""}>${glyph ? icon(glyph) : ""}${esc(title)}</button>`;
  const primary = (title, action, glyph = "arrow") => btn(title, action, glyph, "primary");
  const command = (title, action, type = "btn", disabled = false) =>
    `<button class="${type}" data-action="${action}" ${disabled ? "disabled" : ""}>${esc(title)}</button>`;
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
  const clock = (ts) => {
    const d = new Date(ts);
    return Number.isFinite(d.getTime()) ? d.toLocaleTimeString("zh-CN", { hour12: false }) : "—";
  };

  function targets() {
    const list = collectTargetsByKind();
    const ids = new Set(list.map((t) => t.target_id));
    for (const name of collectSkillNames()) {
      if (!ids.has("skill:" + name))
        list.push({ kind: "skill", target_id: "skill:" + name, skillName: name });
    }
    return list;
  }

  function gateLabel(r) {
    if (r?.status === "no_change") return "无需改动";
    if (r?.deployed) return "已写回";
    if (r?.gate_status === "rejected") return "未通过验证";
    if (r?.gate_status === "approved") return "验证通过";
    if (r?.gate_status === "overridden") return "人工覆盖";
    return r?.candidate_hash ? "等待验证" : "等待候选";
  }

  function next() {
    if (!state.session || !source()) return ["连接环境", "harness"];
    if (state.active_experiment) return ["查看实验", "core"];
    if (!readyBenches().length) return ["导入题库", "bench"];
    return ["选择实验目标", "target"];
  }

  function drawMap(exp, round, progress) {
    const s = source(),
      healthy = state.active_source_health?.ok;
    const count = state.sources?.length ?? 0;
    const sessions = state.recent_sessions;
    const benches = state.benchmarks ?? [];
    const usableBenches = readyBenches();
    const resources = targets();
    const [label] = next();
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
    const harness = s
      ? `<div class="between">${btn("Harness", "harness", "out", "")}<small>${count} 个</small></div>
      <button class="source" data-astra="harness">${icon("terminal")}<span>${esc(display(s))}</span><i class="led ${healthy ? "on" : ""}"></i></button>
      <small title="${esc(s.source_id)}">${esc(s.source_id)}</small>${command("＋ 添加来源", "new-source", "flat")}`
      : `<button class="open" data-astra="harness">${art("harness")}<strong>Harness</strong></button>
       ${
         state.session
           ? command("添加来源", "new-source", "primary")
           : hydratingStack
             ? command("正在启动服务…", "start-local-rsi", "primary", true)
             : command("启动本机 RSI", "start-local-rsi", "primary")
       }
       ${state.session ? command("接入外部 Agent", "open-agent-onboard", "flat") : command("配置连接", "open-l3", "flat")}`;
    const phase = progress?.run
      ? STAGES[progress.step]?.title || "排队中"
      : progress?.failed
        ? "运行失败"
        : progress?.done
          ? round?.status === "no_change" ? "诊断完成" : "评测完成"
          : exp
            ? "准备就绪"
            : hydratingStack && !state.session
              ? "后台注水中…"
              : "等待绑定";
    const data = {
      adapter: [
        healthy,
        healthy
          ? "已连接"
          : hydratingStack && !state.session
            ? "后台启动中…"
            : !s
              ? "等待连接"
              : healthy === false
                ? "检查连接"
                : "状态未知",
      ],
      trace: [
        sessions?.length,
        state.recent_sessions_error
          ? "暂不可用"
          : sessions?.length
            ? sessions.length + " 条近期会话"
            : hydratingStack && !state.session
              ? "等待同步…"
              : "查看会话",
      ],
      bench: [usableBenches.length, benches.length ? benches.length + " 套题库" : "导入题库"],
      target: [resources.length, resources.length ? resources.length + " 个目标" : "选择目标"],
      core: [exp, phase],
      gate: [round?.gate_status === "approved" || round?.deployed, gateLabel(round)],
    };
    for (const [k, v] of Object.entries(data)) {
      v[0] = !!v[0];
      v.push(names[k]);
    }
    const edges = {
      source: healthy,
      collect: sessions?.length,
      get: resources.length,
      bind: exp?.exp_id,
      benchmark: exp?.benchmark_id,
      candidate: round?.candidate_hash,
      deliver: !!round?.deployed,
      receipt: !!round?.deployed,
    };
    const key = JSON.stringify([data, harness, edges, progress?.step]);
    if (mapKey === key) return;
    const fit = !mapKey;
    mapKey = key;
    diagram.paint(
      data,
      harness,
      edges,
      round?.deployed
        ? "已写回目标环境"
        : round?.gate_status === "approved"
          ? "验证通过 · 等待审核写回"
          : "验证通过后审核写回",
    );
    if (fit) diagram.fit();
    if (progress?.run && progress.step === 0) diagram.transport(["bind", "benchmark"]);
    else if (round?.candidate_hash && progress?.step === 3) diagram.transport(["candidate"]);
    if (progress?.run) diagram.runMotor($("board").querySelector(".motor"), progress.step);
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
    const focus = document.activeElement?.dataset?.astra;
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
    if (focus)
      [...page.querySelectorAll("[data-astra]")]
        .find((b) => b.dataset.astra === focus)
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
        state.active_source_health && !state.active_source_health.ok
          ? state.active_source_health.error?.message
          : "";
      const rows = (state.sources ?? [])
        .map((entry, i) =>
          item(
            art("adapter"),
            display(entry),
            [entry.source_id, entry.access_level, ...(entry.connection_modes || [])].join(" · "),
            entry === s
              ? pill("当前来源", "ready") +
                  command("检查连接", "check-health") +
                  command("编辑", "edit-source") +
                  command("删除", "delete-source")
              : btn("选择", "source/" + i),
          ),
        )
        .join("");
      sheet(
        names[view],
        "选择一个已配置的来源，查看它的实验目标与接入状态。",
        (healthErr ? `<p class="hot">${esc(healthErr)}</p>` : "") +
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
          (state.configured ? command("断开服务", "remove-l3") : "") +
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
          const detail = expandedSessionDetails.get(key);
          const badges = [
            ...(sess.active_skills ?? []).map((sk) => pill(skillNameOf(sk), "ready")),
            ...(sess.target_evidence ?? []).map((ev) =>
              pill(
                `${ev.target_id}:${ev.coverage}`,
                ev.coverage === "acted" || ev.coverage === "triggered" ? "ready" : "",
              ),
            ),
          ].join("");
          const meta = [sess.source_id, sess.workspace, sess.updated_at].filter(Boolean).join(" · ");
          return `<div data-session-key="${esc(key)}">
            <input type="checkbox" data-session-check="${esc(key)}"${checked ? " checked" : ""} aria-label="选择会话 ${esc(sess.session_id)}"/>
            ${art("trace")}
            <div class="grow"><div class="row"><b title="${esc(sess.session_id)}">${esc(shortSessionId(sess.session_id))}</b>${badges}</div><small>${esc(meta)}</small></div>
            <button class="btn" data-action="toggle-session-detail" aria-expanded="${Boolean(detail)}" aria-controls="${detailRowDomId(key)}">${detail ? "收起对话" : "查看对话"}</button>
            <div id="${detailRowDomId(key)}" class="sessionDetail"${detail ? "" : " hidden"}>${detail ? sessionConversation(detail) : ""}</div>
          </div>`;
        })
        .join("");
      sheet(
        "Traces",
        "查看对话，选择要提取为评测题的轮次。",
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
          return item(
            art("bench"),
            b.title || b.manifest?.title || b.benchmark_id,
            [b.benchmark_id, Number.isInteger(n) ? n + " 道题" : "", b.content_sha256?.slice(0, 12)]
              .filter(Boolean)
              .join(" · "),
            !usableBenchmark(b) ? pill("至少需要两题", "warn") : btn("选择题库", "suite/" + i, "arrow"),
          );
        })
        .join("");
      sheet(
        "Benchmark",
        "创建实验时固定题库版本，基线评测开始后锁定诊断集和盲测集。",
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
    const rows = targets()
      .map((t, i) => {
        const type = t.kind === "prompt" ? "Prompt" : t.kind === "loop" ? "Loop" : "Skill";
        const gen = t.current_version?.generation;
        return item(
          `<span class="kind ${type}">${icon(type)}</span>`,
          t.target_id,
          display(s) + " · " + type + (gen == null ? "" : " · gen " + gen),
          (t.skillName
            ? `<button class="btn" data-action="copy-skill-prompt" data-skill="${esc(t.skillName)}">复制测试词</button>`
            : `<button class="btn" data-action="inspect-target" data-target="${esc(t.target_id)}">详情</button>`) +
            btn("选择", "pick/" + i, "arrow", "btn", !canRun()),
        );
      })
      .join("");
    sheet(
      "Targets",
      presetBench
        ? "已选题库 · " + presetBench
        : "选择 " + display(s) + " 中要改进的 Skill 或其他目标。",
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
          [e.source_id, e.benchmark_id, "第 " + e.current_round + " 轮", e.exp_id].join(" · "),
          pill(
            running.has(e.exp_id) ? "运行中" : {
              running: "已停止",
              queued: "已停止",
              failed: "失败",
              created: "已创建",
              ready: "待继续",
              no_change: "无需改动",
              awaiting_deploy: "待审核",
              gate_rejected: "未通过验证",
              deployed: "已写回",
            }[e.status] || e.status,
            running.has(e.exp_id) ? "ready" : "",
          ),
          btn("查看轨迹", "experiment/" + e.exp_id, "arrow"),
        ),
      )
      .join("");
    sheet(
      names.history,
      "打开实验，按轮次查看执行过程和验证结果。",
      rows
        ? '<div class="list">' + rows + "</div>"
        : empty("core", "还没有实验", "从已连接的环境中选择一个目标。", primary(...next())),
      btn("新建实验", "target", "plus"),
    );
  }

  function showRunning(exp, round) {
    const ids = state.running_exp_ids ?? [];
    const button = $("running");
    const following = (view === "map" || view === "core") &&
      ids[0] === exp?.exp_id && exp?.active_run?.round === round?.round;
    button.hidden = !ids.length || view === "history" || (ids.length === 1 && following);
    if (button.hidden) return;
    button.textContent = ids.length + " 个运行中";
    button.dataset.astra = ids.length === 1 ? "experiment/" + ids[0] : "history";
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
      ["变化", diff, delta > 0 ? "good" : delta < 0 ? "hot" : ""],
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
          <summary>盲测题 · ${esc(caseId)} · ${esc(scoreText(bScore))} → ${esc(scoreText(cScore))} (${esc(deltaText)})${esc(regTag)}</summary>
          ${facts(
            ["基线得分", scoreText(bScore)],
            ["候选得分", scoreText(cScore)],
            ["变化", deltaText, delta > 0 ? "good" : delta < 0 || item.regression ? "hot" : ""],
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
    return (
      comparison(r, true) +
      (r.regressions?.length ? `<p class="hot">有 ${r.regressions.length} 道盲测题退步。</p>` : "") +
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
          <summary>诊断题 · ${esc(caseId)} · ${esc(scoreSummary)}</summary>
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
        ["执行模型", exp.runtime?.model_id],
      );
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
          [holdout ? "盲测题" : "诊断题", e.case_id],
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
          ["诊断题", exp.split?.diagnostic?.length],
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
    return `<p>盲测 · ${gateLabel(r)}</p>` + verification(r, exp);
  }

  function runPane(exp, r, p) {
    const events = trajectory.describe(trail.events);
    const current = events.find((e) => e.id === trail.pin) || events.at(-1);
    const rows = events
      .map((e, i) => {
        const latest = p.run && e === events.at(-1);
        const failed = e.event === "run.failed";
        return `<button data-astra="event/${i}" aria-pressed="${e === current}" class="${latest ? "currentEvent" : failed ? "failed" : ""}">
        <time>${clock(e.ts)}</time><span class="eventDot"><i>${latest ? "" : icon(failed ? "x" : "check")}</i></span>
        <span class="eventName" title="${esc(e.label)}">${esc(e.label)}</span>${icon("next")}</button>`;
      })
      .join("");
    const detail = current
      ? `<div class="row eventMeta">${pill(STAGES[current.index]?.title || "实验", "warn")}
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
          .map((item) => `<p>盲测 ${esc(item.case_id)} · ${esc(scoreText(item.score))}</p>`)
          .join("")}
      </details>`,
      )
      .join("");
    return `<section id="runTrail" class="panel" data-state="${p.done ? "done" : "live"}">
      <div class="row trailBar"><h3>运行轨迹</h3>${pill("第 " + r.round + " 轮")}${pill(exp.algorithm || "default")}<small>${events.length} 条事件</small>
        ${hint ? '<small class="hot">' + hint + "</small>" + btn("重试", "reload", "", "link") : ""}
        <button class="liveLink push" data-astra="follow" ${trail.pin ? "" : "disabled"}>
        <i class="led"></i>${trail.pin ? (p.run ? "回到当前步骤" : "回到最新结果") : p.run ? "跟随运行" : "最新记录"}</button></div>
      <div class="traceGrid"><div id="eventList" role="group" aria-label="按时间查看事件">${rows}</div>
        <div id="eventDetail" aria-live="polite">${detail}</div></div>
        ${attempts ? `<div class="stack"><h3>被覆盖的尝试</h3>${attempts}</div>` : ""}</section>`;
  }

  function gatePage(exp, r, p) {
    const current = r.round === exp.current_round;
    const isPushOnly =
      Array.isArray(exp.connection_modes) && !exp.connection_modes.includes("pull");
    const writable = current && !isPushOnly && !exp.active_run;
    const canDeploy = writable && r.candidate_hash && !r.deployed && r.status !== "failed" &&
      r.stages?.holdout_eval?.status === "completed" && hasScope("skills:deploy_approved");
    const canRollback = writable && (r.deployed?.backup_id || r.write_receipt?.restore_ref) &&
      hasScope("skills:rollback");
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
      (current && p.done && !exp.active_run && canRun()
        ? command(
            "开启下一轮",
            "next-round",
            canDeploy && r.gate_status === "approved" ? "btn" : "primary",
          )
        : "");
    const deployStatus = r.deployed
      ? `<p class="good">已写回目标环境 · 请求号 <code>${esc(r.deployed.request_id)}</code>${r.deployed.backup_id ? ` · 备份 <code>${esc(r.deployed.backup_id)}</code>` : ""}</p>`
      : "<p>运行实验不会自动写回目标环境。写回需要单独授权。</p>";
    sheet(
      names.gate,
      [targetName(exp), exp.benchmark_id, "第 " + r.round + " 轮"].join(" · "),
      r.status === "no_change"
        ? `<article class="panel stack"><h2>无需改动</h2><p>诊断基线 ${scoreText(trajectory.scores(r, false)[0])}。未生成候选，已跳过盲测。</p></article>`
        : `<div class="split">
        <article class="panel stack"><div class="between"><h2>盲测结果</h2>${pill(gateLabel(r), r.gate_status === "approved" || r.deployed ? "ready" : "warn")}</div>
        ${verification(r, exp)}
        ${deployStatus}</article>
        <article class="panel stack"><h2>诊断集复测</h2>${comparison(r, false)}${diagnosticCasesOverview(r, exp, true, "gate-diag")}${changes(r)}${repairBlocks(r.propose_repairs, `gate-r-${r.round}-repair`)}</article>
      </div>`,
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
      return `<div class="between" style="padding:8px 0;border-top:1px solid var(--line)">
        <div class="row">${pill(split === "holdout" ? "盲测" : "诊断", split === "holdout" ? "warn" : "")}<b>${esc(title)}</b><small>${esc(scoreSummary)}</small></div>
        <button class="link" data-case="${esc(caseId)}" data-round="${esc(r.round)}" data-side="${sideAttr}" data-split="${split}">查看题目与运行详情 ${icon("out")}</button>
      </div>`;
    };
    return `<details data-detail-id="bench-cases-${esc(exp.exp_id)}">
      <summary>题库题目明细（诊断 ${diagIds.length} 题 · 盲测 ${holdoutIds.length} 题）</summary>
      <div style="margin-top:10px">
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
    const controls = p.done
      ? (current && canRun() && !exp.active_run ? command("开启下一轮", "next-round") : "") +
        (unchanged ? "" : primary("验证与交付", "gate"))
      : p.run
        ? command("暂停运行", "pause-run", "btn", !canRun()) + btn("刷新状态", "refresh")
        : current
          ? command(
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
    const amount = p.total ? Math.min(1, p.count / p.total) : 0;
    const caption = p.done
      ? unchanged
        ? "诊断集全部通过，未发现需要修复的问题。本轮未生成候选，也未进行盲测。"
        : "盲测已完成，可查看诊断集与盲测集的对照成绩。"
      : !p.run && !canRun()
        ? "当前连接只有查看权限。"
        : !p.run && !avail[stage?.key]
          ? "当前服务未启用本阶段驱动，请检查 RSI 服务配置。"
          : isPaused
            ? "实验已暂停并冻结当前进度，点击右上角可继续执行。"
            : p.failed
              ? "本次运行已停止。查看轨迹中的失败记录，再重试当前阶段。"
            : p.run && p.total && p.count
              ? (p.step === 3 ? "基线与候选盲测" : "诊断集评测") +
                " · 已完成 " +
                p.count +
                " / " +
                p.total +
                " 项"
              : stage?.desc || "等待服务开始执行。";
    const steps = STAGES.map((s, i) => {
      const completed = p.run ? i < p.step : r.stages[s.key]?.status === "completed";
      const selected = i === p.step;
      const recorded = trail.events.some((e) => e.stage === s.key && e.event.startsWith("stage."));
      return `<button data-astra="phase/${i}" ${recorded ? "" : "disabled"} class="${selected ? "now" : completed ? "past" : ""}"
        ${selected ? 'aria-current="step"' : ""} style="--cursor:${selected ? amount * 100 : 0}%">
        <div class="track"><b ${selected ? 'style="transform:scaleX(' + amount + ')"' : ""}></b></div><span>0${i + 1}</span>${s.title}</button>`;
    }).join("");
    const rounds =
      exp.rounds.length < 2
        ? ""
        : `<select id="round-select" aria-label="实验轮次">${exp.rounds.map((x) => option(x.round, "第 " + x.round + " 轮", x.round === r.round)).join("")}</select>`;
    const panel = `<section id="enginePanel" class="panel">
      <div class="reactor">${motor(true)}</div><div class="engineInfo">
      <div class="between"><h2 id="stageName" aria-live="polite">${heading}${p.done ? "" : (stage ? "<small>0" + (p.step + 1) + " / 04</small>" : "") + pill(phase, "warn")}</h2>
      <div class="actions" id="engineControls">${controls}</div></div>
      <p id="stageDetail">${esc(caption)}</p><div id="stages" role="group" aria-label="实验阶段">${steps}</div>
      </div></section>`;
    const caseMap = new Map((state.active_benchmark?.cases ?? []).map((c) => [c.case_id, c]));
    const editableSplit =
      canRun() &&
      !exp.split_locked &&
      !exp.active_run &&
      exp.split?.diagnostic?.length &&
      exp.split?.holdout?.length;
    const splitControls = editableSplit
      ? `<details id="split-panel" data-detail-id="split-panel-${esc(exp.exp_id)}"><summary>调整诊断集与盲测集分组</summary><div class="row" style="margin-top:10px"><select id="swap-from" aria-label="从诊断集移出">${exp.split.diagnostic.map((id) => option(id, "诊断 · " + (caseMap.get(id)?.title || id))).join("")}</select><select id="swap-to" aria-label="从盲测集换入">${exp.split.holdout.map((id) => option(id, "盲测 · " + (caseMap.get(id)?.title || id))).join("")}</select>${command("交换分组", "swap-split")}</div></details>`
      : "";
    const benchCases = benchmarkCasesList(exp, r);
    const inspectTargetBtn = exp.target_id
      ? `<button class="link" data-action="inspect-target" data-target="${esc(exp.target_id)}">查看当前目标资产 ${icon("out")}</button>`
      : "";
    const seedInfo = exp.seed_session_ids?.length
      ? `<p>种子诊断会话 · ${exp.seed_session_ids.length} 条 (${esc(exp.seed_session_ids.map(shortSessionId).join(", "))})</p>`
      : "";
    const config = `<div class="split"><article class="panel stack">
      <div class="between"><div class="row">${art("target")}<h2>实验目标</h2></div>${pill(exp.target_kind || "skill")}${exp.seeded_skill ? pill("内置 Skill 包", "ready") : ""}</div>
      <div><h3>${esc(targetName(exp))}</h3><p>${esc(exp.source_id)} · ${esc(exp.runtime?.model_id)} · ${esc(exp.eval_environment)}</p></div>
      ${seedInfo}
      <p>启动后会调用已配置的评测和改写驱动，可能产生模型费用。写回需单独审核。</p>
      ${inspectTargetBtn}
      </article><article class="panel stack">
      <div class="between"><div class="row">${art("bench")}<h2>评测题库</h2></div>${pill(exp.split_locked ? "分组已锁定" : "可调整分组")}</div>
      <div><h3>${esc(exp.benchmark_id)}</h3><p>诊断 ${exp.split?.diagnostic?.length ?? "—"} 题 · 盲测 ${exp.split?.holdout?.length ?? "—"} 题 · 每题 ${esc(exp.runs_per_case ?? "—")} 次</p></div>
      <p>${esc(exp.algorithm || "default")} · ${esc(exp.gate_policy)} · ${esc(exp.benchmark_content_sha256?.slice(0, 12))}</p>
      ${splitControls}${benchCases}</article></div>`;
    const hasTrace = trail.events.length || p.run || p.done || p.failed || p.step > 0;
    sheet(
      names.core,
      [exp.source_id, targetName(exp), exp.benchmark_id].join(" · "),
      panel + (hasTrace ? runPane(exp, r, p) : "") + config,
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
    const displayedRound = roundNumber ?? (isLab && trail?.pin ? trail.round : exp?.active_run?.round);
    const round = exp?.rounds?.find((r) => r.round === displayedRound) ?? activeRound(exp);
    if (trail?.round !== round?.round) trail = null;
    if (round && (isLab || exp.active_run)) syncTrail(exp, round);
    $("astra").classList.toggle("rejected", round?.gate_status === "rejected");
    const p = round && trajectory.progress(exp, round, trail?.events || []);
    showRunning(exp, round);
    $("project").textContent = state.session?.project_id || "RSI";
    $("canvas").hidden = view !== "map";
    $("page").hidden = view === "map";
    if (!$("shortcuts").hidden) shortcuts();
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
  }

  function navigate(to) {
    const previous = view;
    const previousNode = document.querySelector(`[data-node="${to}"]`)?.getBoundingClientRect();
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
    render();
    if (previous === "map" && previousNode && !diagram.reduced.matches) {
      $("page").style.transformOrigin =
        previousNode.x +
        previousNode.width / 2 +
        "px " +
        (previousNode.y + previousNode.height / 2 - $("page").offsetTop) +
        "px";
      $("page").animate(
        [
          { opacity: 0.1, transform: "scale(.93)" },
          { opacity: 1, transform: "scale(1)" },
        ],
        { duration: 270, easing: "cubic-bezier(.2,.75,.22,1)" },
      );
    }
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
      presetTarget = t.skillName || t.target_id;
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

  function shortcuts() {
    $("suggestion").textContent = "可以问我实验流程和评分规则。提问时请提供必要信息，避免粘贴密钥。";
    $("quick").innerHTML =
      primary(...next()) +
      btn("运行记录", "history", "history") +
      command("生成 Agent 接入提示词", "open-agent-onboard");
  }

  const chatExpanded = () => $("astra").classList.contains("chatExpanded");

  function expandChat(expanded) {
    $("astra").classList.toggle("chatExpanded", expanded);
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
    shortcuts();
    $("chat-input").focus({ preventScroll: true });
    if (!diagram.reduced.matches) {
      $("shortcuts").animate(
        [{ opacity: 0, transform: "translateX(16px)" }, { opacity: 1, transform: "none" }],
        { duration: 180, easing: "ease-out" },
      );
    }
  }
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || $("shortcuts").hidden || event.isComposing ||
        document.querySelector("dialog[open]")) return;
    if (chatExpanded()) expandChat(false);
    else toggleAssistant();
  });
  $("astra")
    .querySelectorAll("[data-icon]")
    .forEach((el) => (el.outerHTML = icon(el.dataset.icon)));
  const applyTheme = (dark) => {
    $("astra").classList.toggle("dark", dark);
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
    const dark = !$("astra").classList.contains("dark");
    applyTheme(dark);
    try {
      localStorage.setItem("rsi-wb-theme", dark ? "dark" : "light");
    } catch {}
  };
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-astra]");
    if (b && !b.disabled) go(b.dataset.astra);
  });
  document.addEventListener("change", (e) => {
    if (e.target.id === "round-select") {
      roundNumber = Number(e.target.value);
      navigate("core");
    }
  });
  window.addEventListener("resize", () => {
    if (view === "map") {
      mapKey = "";
      schedule();
    }
  });
  return {
    reviewingHistory() {
      return (view === "core" || view === "gate") && (roundNumber !== null || !!trail?.pin);
    },
    reviewingTraces() {
      return view === "trace" && (selectedSessionKeys.size > 0 || expandedSessionDetails.size > 0);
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
