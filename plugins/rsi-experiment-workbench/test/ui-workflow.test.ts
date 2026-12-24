import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { beforeAll, describe, expect, it } from "vitest";
import { parseCommand } from "../../../skills/uep/scripts/commands.mjs";

interface WorkbenchModel {
  STAGES: Array<{ key: string; num: number; title: string; desc: string }>;
  deriveReadiness: (state: unknown) => {
    connected: boolean;
    hasSource: boolean;
    sourceHealthy: boolean;
    hasBenchmark: boolean;
    skillCount: number;
    targetCount: number;
    readyForExperiment: boolean;
    steps: Array<{
      num: number;
      key: string;
      title: string;
      done: boolean;
      statusLabel: string;
      actions: Array<{ label: string; action: string; style: string }>;
    }>;
  };
  deriveRoundNextAction: (
    exp: unknown,
    round: unknown,
    stageFeatures?: Record<string, boolean>,
  ) => {
    recommendedStageIdx: number;
    status: string;
    tone: string;
    headline: string;
    detail: string;
    ctaLabel: string;
    ctaAction: string;
    ctaDisabled: boolean;
  };
  resolveSelectedStageIdx: (exp: unknown, round: unknown, nextAction: unknown) => number;
}

const ALL_STAGES_ENABLED = {
  diagnose_eval: true,
  diagnose: true,
  propose: true,
  holdout_eval: true,
};

let model: WorkbenchModel;

beforeAll(() => {
  const appPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "../workbenches/rsi-experiment/ui/app.js",
  );
  const code = readFileSync(appPath, "utf8");
  const sandbox: Record<string, unknown> = {
    URL,
    Set,
    Map,
    JSON,
    Math,
    Number,
    String,
    Array,
    Boolean,
    Date,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: appPath });
  model = sandbox.__RSI_WB_MODEL__ as WorkbenchModel;
});

describe("RSI workbench readiness model", () => {
  it("guides disconnected state toward starting or configuring service", () => {
    const r = model.deriveReadiness({ configured: false, connection: { handoff_available: true } });
    expect(r.connected).toBe(false);
    expect(r.readyForExperiment).toBe(false);
    expect(r.steps[0]?.done).toBe(false);
    expect(r.steps[0]?.actions.map((a) => a.action)).toEqual([
      "start-local-rsi",
      "use-local-l3",
      "open-l3",
    ]);
    expect(r.steps[1]?.actions).toEqual([]);
    expect(r.steps[2]?.actions).toEqual([]);
  });

  it("reports missing source and benchmark separately after connection", () => {
    const r = model.deriveReadiness({
      configured: true,
      connection: { l3_url: "http://127.0.0.1:7373" },
      session: { project_id: "p1" },
      sources: [],
      benchmarks: [],
    });
    expect(r.connected).toBe(true);
    expect(r.hasSource).toBe(false);
    expect(r.hasBenchmark).toBe(false);
    expect(r.readyForExperiment).toBe(false);
    expect(r.steps[0]?.done).toBe(true);
    expect(r.steps[1]?.actions.map((a) => a.action)).toEqual(["new-source"]);
    expect(r.steps[2]?.actions.map((a) => a.action)).toEqual([
      "import-starter-bench",
      "open-benchmark",
    ]);
  });

  it("becomes ready when service, source, and benchmark exist and counts skills and targets", () => {
    const r = model.deriveReadiness({
      configured: true,
      connection: { l3_url: "http://127.0.0.1:7373" },
      session: { project_id: "p1" },
      sources: [{ source_id: "src-codex" }],
      active_source_health: { ok: true, active_skills: ["skill-a", { name: "skill-b" }] },
      active_source_targets: [{ target_id: "prompt:system#rules" }, { target_id: "loop:retry" }],
      benchmarks: [{ benchmark_id: "bench-1", case_ids: ["c1", "c2"] }],
    });
    expect(r.readyForExperiment).toBe(true);
    expect(r.sourceHealthy).toBe(true);
    expect(r.skillCount).toBe(2);
    expect(r.targetCount).toBe(2);
    expect(r.steps.every((s) => s.done)).toBe(true);
  });
});

describe("RSI workbench round progression state machine", () => {
  const baseExp = { exp_id: "exp-1", connection_modes: ["push", "pull"] };

  it("advances recommended stage 0 -> 1 -> 2 -> 3 as stages complete", () => {
    const s0 = model.deriveRoundNextAction(
      baseExp,
      { round: 1, stages: {} },
      ALL_STAGES_ENABLED,
    );
    expect(s0.recommendedStageIdx).toBe(0);
    expect(s0.ctaAction).toBe("run-recommended-stage");
    expect(s0.ctaDisabled).toBe(false);

    const s1 = model.deriveRoundNextAction(
      baseExp,
      { round: 1, stages: { diagnose_eval: { status: "completed" } } },
      ALL_STAGES_ENABLED,
    );
    expect(s1.recommendedStageIdx).toBe(1);

    const s2 = model.deriveRoundNextAction(
      baseExp,
      {
        round: 1,
        stages: {
          diagnose_eval: { status: "completed" },
          diagnose: { status: "completed" },
        },
      },
      ALL_STAGES_ENABLED,
    );
    expect(s2.recommendedStageIdx).toBe(2);

    const s3 = model.deriveRoundNextAction(
      baseExp,
      {
        round: 1,
        stages: {
          diagnose_eval: { status: "completed" },
          diagnose: { status: "completed" },
          propose: { status: "completed" },
        },
      },
      ALL_STAGES_ENABLED,
    );
    expect(s3.recommendedStageIdx).toBe(3);
  });

  it("disables stage CTA when server driver capability is absent", () => {
    const action = model.deriveRoundNextAction(
      baseExp,
      { round: 1, stages: {} },
      { diagnose_eval: false },
    );
    expect(action.recommendedStageIdx).toBe(0);
    expect(action.ctaDisabled).toBe(true);
  });

  it("tracks running stage and failed stage recovery", () => {
    const running = model.deriveRoundNextAction(
      { ...baseExp, active_run: { run_id: "r1", stage: "propose", status: "running" } },
      { round: 1, stages: {} },
      ALL_STAGES_ENABLED,
    );
    expect(running.status).toBe("running");
    expect(running.recommendedStageIdx).toBe(2);
    expect(running.ctaDisabled).toBe(true);

    const failed = model.deriveRoundNextAction(
      baseExp,
      {
        round: 1,
        stages: {
          diagnose_eval: { status: "completed" },
          diagnose: { status: "failed" },
        },
      },
      ALL_STAGES_ENABLED,
    );
    expect(failed.status).toBe("failed");
    expect(failed.tone).toBe("warn");
    expect(failed.recommendedStageIdx).toBe(1);
    expect(failed.ctaDisabled).toBe(false);
  });

  it("recommends deploy, next-round, and handles rejected or push-only gates", () => {
    const allDone = {
      diagnose_eval: { status: "completed" },
      diagnose: { status: "completed" },
      propose: { status: "completed" },
      holdout_eval: { status: "completed" },
    };

    const readyDeploy = model.deriveRoundNextAction(
      baseExp,
      { round: 1, stages: allDone, gate_status: "approved", candidate_hash: "sha256:abc" },
      ALL_STAGES_ENABLED,
    );
    expect(readyDeploy.status).toBe("ready_deploy");
    expect(readyDeploy.ctaAction).toBe("deploy-round");
    expect(readyDeploy.tone).toBe("ok");

    const deployed = model.deriveRoundNextAction(
      baseExp,
      {
        round: 1,
        stages: allDone,
        gate_status: "approved",
        candidate_hash: "sha256:abc",
        deployed: { request_id: "wb-1" },
      },
      ALL_STAGES_ENABLED,
    );
    expect(deployed.status).toBe("deployed");
    expect(deployed.ctaAction).toBe("next-round");

    const rejected = model.deriveRoundNextAction(
      baseExp,
      { round: 1, stages: allDone, gate_status: "rejected", candidate_hash: "sha256:abc" },
      ALL_STAGES_ENABLED,
    );
    expect(rejected.status).toBe("rejected");
    expect(rejected.tone).toBe("warn");
    expect(rejected.ctaAction).toBe("next-round");

    const pushOnly = model.deriveRoundNextAction(
      { exp_id: "exp-2", connection_modes: ["push"] },
      { round: 1, stages: allDone, gate_status: "approved", candidate_hash: "sha256:abc" },
      ALL_STAGES_ENABLED,
    );
    expect(pushOnly.status).toBe("completed");
    expect(pushOnly.ctaAction).toBe("next-round");
  });

  it("auto-selects the new recommended stage when experiment or stage advances", () => {
    const round1 = { round: 1, stages: {} };
    const next0 = model.deriveRoundNextAction(baseExp, round1, ALL_STAGES_ENABLED);
    expect(model.resolveSelectedStageIdx(baseExp, round1, next0)).toBe(0);

    const round1After0 = { round: 1, stages: { diagnose_eval: { status: "completed" } } };
    const next1 = model.deriveRoundNextAction(baseExp, round1After0, ALL_STAGES_ENABLED);
    expect(model.resolveSelectedStageIdx(baseExp, round1After0, next1)).toBe(1);
  });
});

describe("UI assets contract", () => {
  it("keeps both Workbench themes aligned with the graphite and orange palette", () => {
    const ui = new URL("../workbenches/rsi-experiment/ui/", import.meta.url);
    const css = readFileSync(new URL("workbench.css", ui), "utf8");
    const colors = (token: string) =>
      Array.from(css.matchAll(new RegExp(`--${token}:\\s*(#[a-f0-9]{6});`, "gi")), (match) => match[1]);
    expect(colors("back")).toEqual(["#f5f5f7", "#141416"]);
    expect(colors("surface")).toEqual(["#ffffff", "#1c1c1e"]);
    expect(colors("tint")).toEqual(["#f5f5f7", "#242427"]);
    expect(colors("surface-3")).toEqual(["#ebebf0", "#2c2c30"]);
    expect(colors("ink")).toEqual(["#1d1d1f", "#f5f5f7"]);
    expect(colors("sub")).toEqual(["#6e6e73", "#a1a1a6"]);
    expect(colors("danger")).toEqual(["#c9343e", "#f26d77"]);
    expect(colors("graphite")).toEqual(["#616b78", "#adb6c2"]);
    expect(colors("signal")).toEqual(["#d95d1e", "#f07b42"]);
    expect(colors("hot")).toEqual(["#aa4211", "#ff9c67"]);
    expect(css).toMatch(/\.node\[data-node="core"\]\s*\{[^}]*border-color:[^;]*var\(--signal\)/);
    expect(css).toMatch(/\.sf-ico\[data-art="core"\]\s*\{[^}]*background:\s*var\(--signal\)/);
    for (const file of ["workbench.css", "overlays.css", "conversation.css", "diagram.js", "index.html", "icon.svg"]) {
      expect(readFileSync(new URL(file, ui), "utf8"), file).not.toMatch(/--mint|--mild|#(?:1b8a5a|38c98a|3fb950)\b/i);
    }
  });

  it("keeps required workbench DOM hooks in index.html and removes legacy #classic workbench", () => {
    const uiDir = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "../workbenches/rsi-experiment/ui",
    );
    const html = readFileSync(path.join(uiDir, "index.html"), "utf8");
    const workbenchJs = readFileSync(path.join(uiDir, "workbench.js"), "utf8");
    const js = readFileSync(path.join(uiDir, "app.js"), "utf8");

    for (const id of [
      "rsi-workbench",
      "canvas",
      "page",
      "board",
      "wires",
      "nodes",
      "l3-dialog",
      "source-dialog",
      "benchmark-dialog",
      "exp-dialog",
      "exp-target-kind",
      "exp-skill-select",
      "extract-bench-dialog",
      "agent-onboard-dialog",
      "override-dialog",
      "case-drawer",
      "trace-dialog",
      "target-drawer",
      "notice",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }

    for (const legacy of ['id="classic"', 'id="environment"', 'id="workbench"', 'data-workbench-action="classic"']) {
      expect(html).not.toContain(legacy);
    }

    expect(js).not.toMatch(/\bconst escape\s*=/);
    expect(workbenchJs).not.toContain('"classic"');
    for (const hook of [
      "sessions-select-all",
      "sessions-skill-filter",
      "extract-bench-btn",
      "deploy-round",
      "open-override",
      "export-proof-bundle",
      "rollback-skill",
      "swap-split",
    ]) {
      expect(workbenchJs).toContain(hook);
    }
  });

  function openWorkbench(hash = "#trace", globals = {}) {
    const uiDir = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "../workbenches/rsi-experiment/ui",
    );
    const code = [
      readFileSync(path.join(uiDir, "diagram.js"), "utf8"),
      readFileSync(path.join(uiDir, "trajectory.js"), "utf8"),
      readFileSync(path.join(uiDir, "agent.js"), "utf8"),
      readFileSync(path.join(uiDir, "markdown.js"), "utf8"),
      readFileSync(path.join(uiDir, "conversation.js"), "utf8"),
      readFileSync(path.join(uiDir, "targets.js"), "utf8"),
      readFileSync(path.join(uiDir, "workbench.js"), "utf8"),
      readFileSync(path.join(uiDir, "projects.js"), "utf8"),
      readFileSync(path.join(uiDir, "verification.js"), "utf8"),
      readFileSync(path.join(uiDir, "app.js"), "utf8"),
    ].join("\n");

    const makeEl = () => {
      const elListeners = new Map<string, Array<(ev: unknown) => void>>();
      return {
        innerHTML: "",
        textContent: "",
        hidden: false,
        scrollTop: 0,
        value: "",
        maxLength: 8000,
        focus: () => {},
        setSelectionRange: () => {},
        appendChild: () => {},
        onclick: null as (() => void) | null,
        clientWidth: 0,
        clientHeight: 200,
        offsetHeight: 40,
        offsetTop: 0,
        onwheel: null as ((event: Partial<WheelEvent>) => void) | null,
        style: {} as { transform?: string },
        dataset: {} as Record<string, string>,
        classList: {
          toggle: () => {},
          add: () => {},
          remove: () => {},
          contains: () => false,
        },
        setAttribute: () => {},
        getAttribute: () => null,
        addEventListener: (name: string, fn: (ev: unknown) => void) => {
          const list = elListeners.get(name) ?? [];
          list.push(fn);
          elListeners.set(name, list);
        },
        dispatchEvent: (ev: unknown) => {
          const type = (ev as { type?: string })?.type;
          if (!type) return;
          for (const fn of elListeners.get(type) ?? []) fn(ev);
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        animate: () => ({ finished: Promise.resolve() }),
        getBoundingClientRect: () => ({ x: 0, y: 0, width: 100, height: 100 }),
      };
    };

    const elements = new Map<string, ReturnType<typeof makeEl>>();
    for (const id of [
      "rsi-workbench",
      "canvas",
      "page",
      "board",
      "wires",
      "nodes",
      "viewport",
      "zoom",
      "next",
      "status",
      "project",
      "running",
      "enginePanel",
      "shortcuts",
      "suggestion",
      "quick",
      "chat-form",
      "chat-model",
      "chat-agent",
      "agent-hint",
      "chat-input",
      "chat-reset",
      "chat-log",
      "chat-send",
      "chat-prompts",
      "chat-start",
      "chat-brief",
      "brief-heading",
      "brief-prompt",
      "brief-progress",
      "brief-content",
      "brief-cases",
      "brief-insert",
      "brief-copy",
      "orb",
      "theme",
      "notice",
      "case-drawer",
      "drawer-title",
      "drawer-content",
      "target-drawer", "target-drawer-title", "target-drawer-content",
      "exp-env", "exp-target-kind", "exp-skill-select", "exp-skill-custom", "exp-skill-custom-wrap", "exp-algorithm",
    ]) {
      elements.set(id, makeEl());
    }
    elements.get("shortcuts")!.hidden = true;
    const caseDrawer = elements.get("case-drawer")! as ReturnType<typeof makeEl> & {
      showModal?: () => void;
    };
    caseDrawer.showModal = () => {};

    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const body = { tagName: "BODY", closest: () => null };
    const doc = {
      body,
      documentElement: makeEl(),
      activeElement: body as unknown,
      getElementById: (id: string) => elements.get(id) ?? null,
      addEventListener: (name: string, fn: (ev: unknown) => void) => {
        const list = listeners.get(name) ?? [];
        list.push(fn);
        listeners.set(name, list);
      },
      querySelector: () => null,
      querySelectorAll: () => [],
    };

    const pollCallbacks: Array<() => void> = [];
    const pendingFetches: Array<(res: unknown) => void> = [];
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const makeState = (sessionId: string) => ({
      configured: true,
      connection: { l3_url: "http://127.0.0.1:7373" },
      selection: { selected_source_id: "src-1" },
      session: { project_id: "default_project", scopes: ["experiment:read"], features: { experiment_stages: {} } },
      sources: [{ source_id: "src-1", harness_type: "codex", access_level: "gray_box" }],
      benchmarks: [],
      experiments: [],
      active_experiment: null,
      active_benchmark: null,
      active_source_health: { ok: true, mode: "pull", active_skills: ["ast-grep", "research"] },
      active_source_targets: [],
      recent_sessions: [
        { source_id: "src-1", session_id: sessionId, active_skills: ["ast-grep"] },
      ],
      recent_sessions_error: null,
    });

    const sandbox: Record<string, unknown> = {
      URL,
      URLSearchParams,
      Set,
      Map,
      JSON,
      Math,
      Number,
      String,
      Array,
      Boolean,
      Date,
      Promise,
      AbortController,
      setTimeout,
      clearTimeout,
      cancelAnimationFrame: () => {},
      requestAnimationFrame: (fn: () => void) => {
        queueMicrotask(fn);
        return 1;
      },
      setInterval: (fn: () => void) => {
        pollCallbacks.push(fn);
        return 1;
      },
      clearInterval: () => {},
      matchMedia: () => ({ matches: true }),
      history: { replaceState: () => {} },
      document: doc,
      location: { pathname: "/workbenches/rsi-experiment/ui/index.html", search: "", hash },
      localStorage: {
        getItem: () => null,
        setItem: () => {},
      },
      window: { addEventListener: () => {} },
      fetch: (url: string, init: RequestInit) =>
        new Promise((resolve) => {
          requests.push({ url, init });
          pendingFetches.push(resolve);
        }),
      ...globals,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox, { filename: "workbench-bundle.js" });
    const reply = async (payload: unknown) => {
      pendingFetches.shift()!(Response.json(payload));
      await new Promise((resolve) => setImmediate(resolve));
    };
    const click = (workbenchAction: string) => {
      const closest = (selector: string) => selector === "[data-workbench-action]" ? { dataset: { workbenchAction } } : null;
      for (const listener of listeners.get("click") ?? []) listener({ target: { closest } });
    };
    const refreshSelection = () => vm.runInNewContext("refresh(true, true)", sandbox);
    const onboarding = () => vm.runInNewContext("buildAgentOnboardingPrompt({ sourceId: 'src-1' })", sandbox) as string;
    const targetUi = vm.runInNewContext(
      "({ syncExpSkillFields, fillAlgorithmSelect, formatAlgorithmLabel, resolvedExpTargetPayload, openTargetDrawer, agentTargets, rollbackExperiment })",
      sandbox,
    ) as {
      syncExpSkillFields(value: string): void;
      fillAlgorithmSelect(selected?: string): void;
      formatAlgorithmLabel(name?: string, version?: string): string;
      resolvedExpTargetPayload(): unknown;
      openTargetDrawer(id: string, scope: string): Promise<void>;
      agentTargets(): Map<string, unknown>;
      rollbackExperiment(exp: object, round: object, ref: string): Promise<void>;
    };
    return { elements, makeEl, doc, body, listeners, pollCallbacks, makeState, pendingFetches, requests, reply, click, refreshSelection, onboarding, targetUi };
  }

  it.each([
    ["core", 760, 318],
    ["bench", 280, 252],
  ] as const)("fits the %s hover card using its unscaled border box at viewport height %i", async (id, innerHeight, height) => {
    const { elements, makeEl, makeState, reply } = openWorkbench("", {
      matchMedia: (query: string) => ({ matches: query.includes("prefers-reduced-motion") }),
      window: { innerHeight, addEventListener: () => {} },
      setTimeout: (fn: () => void) => queueMicrotask(fn),
    });
    const node = makeEl();
    node.dataset.node = id;
    node.getBoundingClientRect = () => ({ x: 350, y: 180, left: 350, top: 180, right: 610, bottom: 320, width: 260, height: 140 });
    Object.assign(elements.get("nodes")!, { querySelectorAll: () => [node] });
    const shell = makeEl();
    shell.offsetHeight = 318;
    Object.assign(shell, { firstElementChild: { getBoundingClientRect: () => ({ height: 294 }) } });
    elements.set("hover-shell", shell);
    await reply(makeState("demo"));
    node.dispatchEvent({ type: "pointerenter" });
    await new Promise((resolve) => setImmediate(resolve));

    expect(shell.innerHTML).toContain("hs-foot");
    expect(shell.style).toMatchObject({ height: height.toFixed(1) + "px" });
    if (height < shell.offsetHeight) expect(shell.style.transform).toContain(", 14.00px,");
  });

  it("offers preparation help without starting an assistant session or replacing the draft", async () => {
    const { elements, makeState, reply, requests, click } = openWorkbench("");
    await reply(makeState("s"));
    click("assistant");
    expect(elements.get("brief-heading")!.textContent).toContain("缺少可用题库");
    expect(elements.get("quick")!.innerHTML).toContain('data-workbench-action="bench"');
    const input = elements.get("chat-input")!;
    input.value = "怎么开始？";
    elements.get("brief-insert")!.onclick!();
    expect(input.value).toMatch(/^怎么开始？\n实验准备/);
    expect(input.value).not.toContain("127.0.0.1");
    input.value = "a".repeat(7999);
    elements.get("brief-insert")!.onclick!();
    expect(input.value).toHaveLength(7999);
    expect(elements.get("notice")!.textContent).toContain("超过 8000");
    expect(requests.some((r) => r.url.includes("/assistant/"))).toBe(false);
  });

  it("links to the worst holdout regressions on the displayed round and shares only aggregate data", async () => {
    const { elements, makeState, reply, requests, click, listeners } = openWorkbench("#core/1");
    const stages = Object.fromEntries(model.STAGES.map(({ key }) => [key, { status: "completed" }]));
    const round = {
      round: 1, stages, gate_status: "rejected", candidate_hash: "private-hash",
      diagnostic_baseline_score: 80, diagnostic_candidate_score: 90,
      holdout_baseline_score: 60, holdout_candidate_score: 50,
      case_comparisons: [
        { case_id: "small", baseline_score: 50, candidate_score: 49 },
        { case_id: "missing", baseline_score: 80, candidate_score: null },
        { case_id: "improved", baseline_score: 60, candidate_score: 90 },
      ],
      holdout_case_scores: {
        baseline: [{ case_id: '<private>"', score: 70 }],
        candidate: [{ case_id: '<private>"', score: 0 }],
      },
    };
    const exp = { exp_id: "private-exp", current_round: 2, rounds: [round, { round: 2, stages, gate_status: "approved" }] };
    await reply({ ...makeState("s"), active_experiment: exp });
    click("assistant");
    const cases = elements.get("brief-cases")!.innerHTML;
    expect(cases).toMatch(/&lt;private&gt;&quot;[\s\S]+small/);
    expect(cases).not.toMatch(/missing|improved|<private>/);
    expect(cases).toContain('data-round="1" data-side="candidate" data-split="holdout"');
    expect(elements.get("quick")!.innerHTML).not.toContain("deploy-round");
    elements.get("brief-insert")!.onclick!();
    const draft = elements.get("chat-input")!.value;
    expect(draft).toContain("历史 · 第 1 轮 · 未通过验证");
    expect(draft).toContain("训练集 · 基线 80 分 → 候选 90 分");
    expect(draft).toContain("测试集退步 2 题 · 最大降幅 70 分");
    expect(draft).not.toMatch(/private|small|127\.0\.0\.1/);
    for (const listener of listeners.get("change") ?? []) {
      listener({ target: { id: "round-select", value: "2", closest: () => null, matches: () => false } });
    }
    expect(elements.get("brief-heading")!.textContent).toContain("第 2 轮 · 验证通过");
    expect(elements.get("brief-cases")!.innerHTML).toBe("");
    expect(elements.get("chat-input")!.value).toBe(draft);
    expect(requests.some((r) => r.url.includes("/assistant/"))).toBe(false);
  });

  it("offers supported onboarding commands and stops at experiment creation", () => {
    const prompt = openWorkbench().onboarding();
    const examples = [...prompt.matchAll(/^node skills\/uep\/scripts\/uep\.mjs (.+)$/gm)];
    const names = examples.map(([, line]) => parseCommand(line!.trim().split(/\s+/)).positionals[0]);
    expect(names).toEqual(["import-session", "import-bench", "create"]);
  });

  it("offers platform evaluation without L2 eval.run and rejects manual replica selection", async () => {
    const { elements, makeState, reply, targetUi } = openWorkbench("");
    await reply({
      ...makeState("demo"),
      active_source_health: { ok: true, info: { capabilities: { eval: { run: false } } } },
      active_source_targets: [
        { target_id: "skill:live", kind: "skill", scope: "default", capabilities: { experiment: true } },
        { target_id: "skill:cached", kind: "skill", from_replica: true, capabilities: { experiment: false } },
      ],
    });
    targetUi.syncExpSkillFields("skill:live");
    expect(elements.get("exp-skill-select")!.innerHTML).not.toContain("skill:cached");
    elements.get("exp-env")!.value = "target_harness";
    expect(() => targetUi.resolvedExpTargetPayload()).toThrow(/本机评测/);
    elements.get("exp-env")!.value = "platform_mirror";
    expect(targetUi.resolvedExpTargetPayload()).toEqual({ target_id: "skill:live", target_kind: "skill" });
    elements.get("exp-skill-select")!.value = "__custom__";
    for (const name of ["cached", "skill:cached"]) {
      elements.get("exp-skill-custom")!.value = name;
      expect(() => targetUi.resolvedExpTargetPayload()).toThrow(/不可用于实验/);
    }
  });

  it("isolates same-ID targets and keeps scoped AGENTS.md inspect-only", async () => {
    const { elements, makeState, reply, requests, click, targetUi } = openWorkbench("");
    const base = makeState("demo");
    const agents = { target_id: "context_memory:AGENTS.md", kind: "context_memory", scope: "repo:a" };
    const id = "skill:research";
    await reply({
      ...base,
      session: { ...base.session, scopes: ["experiment:read", "experiment:run"] },
      active_source_health: { ok: true, active_skills: ["research"] },
      active_source_targets: [agents, ...["default", "repo:a"].map(scope => ({
        target_id: id, kind: "skill", scope,
      }))],
    });
    click("target");
    const page = elements.get("page")!.innerHTML;
    expect(page).toContain("AGENTS.md");
    expect(page).toContain("只读");
    expect(page).not.toContain('data-workbench-action="pick/0"');
    expect(page.match(/class="skillGroup"/g)).toHaveLength(2);
    expect(targetUi.agentTargets().get("repo:a/" + id)).toMatchObject({ scope: "repo:a", target_id: id });
    expect(targetUi.agentTargets().has("repo:a/" + agents.target_id)).toBe(false);
    targetUi.syncExpSkillFields(JSON.stringify(["repo:a", id]));
    expect(targetUi.resolvedExpTargetPayload()).toEqual({ scope: "repo:a", target_id: id, target_kind: "skill" });
    targetUi.syncExpSkillFields(id);
    expect(targetUi.resolvedExpTargetPayload()).toEqual({ target_id: id, target_kind: "skill" });
    elements.get("exp-skill-select")!.value = "__custom__";
    elements.get("exp-skill-custom")!.value = agents.target_id;
    expect(() => targetUi.resolvedExpTargetPayload()).toThrow(/不可用于实验/);
    Object.assign(elements.get("target-drawer")!, { showModal() {}, open: true });
    const show = targetUi.openTargetDrawer(agents.target_id, agents.scope);
    expect(JSON.parse(String(requests.at(-1)!.init.body))).toEqual({ target_id: agents.target_id, scope: agents.scope });
    await reply({ target: agents, asset: { format: "agents-md/1", body: "Rule <literal>" } });
    await show;
    const drawer = elements.get("target-drawer-content")!.innerHTML;
    expect(drawer).toContain("Rule &lt;literal&gt;");
    expect(drawer).not.toContain("pick-target-from-drawer");
    const rollback = targetUi.rollbackExperiment(
      { source_id: "src-1", scope: agents.scope, skill_name: "research", target_kind: "skill" },
      { candidate_hash: "v2" }, "saved",
    );
    expect(requests.at(-1)!.url).toContain("/targets/rollback");
    expect(JSON.parse(String(requests.at(-1)!.init.body))).toMatchObject({ scope: agents.scope });
    await reply({});
    await rollback;
  });

  it("counts a Skill once on the map and loads its hierarchy only on demand", async () => {
    const { elements, makeState, reply, requests, click } = openWorkbench("");
    const ids = ["skill:research", "skill:research#body", "skill:research#sources"];
    await reply({
      ...makeState("demo"),
      active_source_health: { ok: true, active_skills: ["research"] },
      active_source_targets: ids.map((target_id) => ({ target_id, kind: "skill" })),
    });
    expect(elements.get("nodes")!.innerHTML).toContain("Skill 1 · Prompt 0 · Loop 0");
    click("target");
    const html = elements.get("page")!.innerHTML;
    expect(html.match(/class="skillGroup"/g)).toHaveLength(1);
    expect(html).toContain("选择整个 Skill");
    expect(html).not.toContain("skill:research#sources");
    expect(requests.some((r) => r.url.includes("/targets/pull"))).toBe(false);
  });

  it("opens trace sessions separately from the checkboxes and defers polling in a modal", async () => {
    const { elements, doc, makeState, reply, pollCallbacks, requests } = openWorkbench();
    await reply(makeState("session"));
    const html = elements.get("page")!.innerHTML;
    expect(html).toContain('aria-controls="trace-dialog"');
    expect(html).toContain("data-session-check");
    expect(html).not.toContain("sessionDetail");
    const initial = requests.length;
    Object.assign(doc, { querySelector: (selector: string) => selector === "dialog[open]" ? {} : null });
    pollCallbacks[0]!();
    expect(requests).toHaveLength(initial);
  });

  it("reserves the live flow for running work and keeps the engine prominent after completion", async () => {
    const { elements, makeState, reply, pollCallbacks } = openWorkbench("", {
      EventSource: class {
        addEventListener() {}
        close() {}
      },
    });
    const state = makeState("session");
    const stages = Object.fromEntries(model.STAGES.map(({ key }) => [key, { status: "completed" }]));
    const round = { round: 1, candidate_hash: "candidate", stages };
    const exp = { exp_id: "exp", current_round: 1, rounds: [round] };
    const nodes = elements.get("nodes")!;
    const wires = elements.get("wires")!;
    await reply({
      ...state,
      active_experiment: {
        ...exp,
        active_run: { run_id: "run", round: 1, stage: "holdout_eval", status: "running" },
        rounds: [{ ...round, stages: { ...stages, holdout_eval: { status: "running" } } }],
      },
    });
    expect(nodes.innerHTML).toContain('class="n-status live"');
    expect(wires.innerHTML).toContain('class="wire flow signal"');

    pollCallbacks[0]!();
    await reply({
      ...state,
      active_experiment: {
        ...exp,
        rounds: [{ ...round, gate_status: "approved", baseline_score: 78, candidate_score: 86.5 }],
      },
    });
    expect(nodes.innerHTML).not.toContain('class="n-status live"');
    expect(nodes.innerHTML.match(/class="n-status ok"><svg/g)).toHaveLength(2);
    expect(nodes.innerHTML).toContain('data-art="core"');
    expect(nodes.innerHTML.match(/class="st-col done"/g)).toHaveLength(4);
    expect(nodes.innerHTML).toContain("+8.5");
    expect(wires.innerHTML).toContain('class="edge-pill-text hot">+8.5</text>');
    expect(wires.innerHTML).not.toContain('class="wire flow signal"');
    expect(wires.innerHTML).toContain('class="wire flow graphite"');
  });

  it("distinguishes waiting, tied and regressing scores from orange path labels", async () => {
    const { elements, makeState, reply, pollCallbacks } = openWorkbench("", {
      matchMedia: (query: string) => ({ matches: query.includes("prefers-reduced-motion") }),
    });
    const state = makeState("session");
    const wires = elements.get("wires")!;
    await reply(state);
    expect(wires.innerHTML).toContain('class="edge-pill-text hot">1 会话</text>');
    expect(wires.innerHTML).toContain('class="edge-pill-text">候选</text>');
    const round = { round: 1, stages: {}, candidate_hash: "candidate", diagnostic_baseline_score: 80 };
    for (const score of [80, 75]) {
      pollCallbacks[0]!();
      await reply({
        ...state,
        active_experiment: {
          exp_id: "exp", current_round: 1,
          rounds: [{ ...round, diagnostic_candidate_score: score, gate_status: "rejected" }],
        },
      });
      expect(wires.innerHTML).toContain(score === 80 ? 'class="edge-pill-text">0</text>' : 'class="edge-pill-text bad">-5</text>');
      expect(wires.innerHTML).toContain('class="edge-pill-text bad">门禁拦截 · 未写回</text>');
    }
  });

  it.each([
    ["paused", "pending", "idle"],
    ["failed", "failed", "failed"],
  ])("does not light the engine for a %s round", async (status, step, trail) => {
    const { elements, makeState, reply } = openWorkbench("#core");
    await reply({
      ...makeState("session"),
      active_experiment: {
        exp_id: "exp", current_round: 1,
        rounds: [{ round: 1, status, stages: { diagnose_eval: { status: "completed" } } }],
      },
    });
    const page = elements.get("page")!.innerHTML;
    expect(page).toContain('id="enginePanel" class="panel"');
    expect(page).toContain(`class="${step}"`);
    expect(page).toContain(`data-state="${trail}"`);
    expect(page).not.toContain('class="now"');
  });

  it("preserves off-center Ctrl+wheel zoom on Escape and still allows an explicit fit", async () => {
    const { elements, listeners, makeState, reply, click } = openWorkbench("", {
      matchMedia: (query: string) => ({ matches: query.includes("prefers-reduced-motion") }),
    });
    const viewport = elements.get("viewport")!;
    viewport.clientWidth = 1440;
    viewport.clientHeight = 852;
    const board = elements.get("board")!;
    const zoom = elements.get("zoom")!;
    await reply(makeState("initial"));
    const fitted = board.style.transform;
    viewport.onwheel!({ ctrlKey: true, deltaY: -100, clientX: 540, clientY: 340, preventDefault() {} });
    await Promise.resolve();
    const zoomed = board.style.transform;
    expect(zoom.textContent).toBe("108%");
    expect(zoomed).not.toBe(fitted);

    click("trace");
    expect(elements.get("canvas")!.hidden).toBe(true);
    for (const fn of listeners.get("keydown") ?? []) fn({ key: "Escape" });
    expect(elements.get("canvas")!.hidden).toBe(false);
    expect(zoom.textContent).toBe("108%");
    expect(board.style.transform).toBe(zoomed);

    click("fit");
    expect(zoom.textContent).toBe("100%");
    expect(board.style.transform).toBe(fitted);
  });

  it("refits on return if the viewport changed while the diagram was hidden", async () => {
    const { elements, makeState, reply, click } = openWorkbench("");
    const viewport = elements.get("viewport")!;
    viewport.clientWidth = 390;
    viewport.clientHeight = 800;
    await reply(makeState("initial"));
    const board = elements.get("board")!;
    const fitted = board.style.transform;
    click("in");
    await Promise.resolve();
    expect(elements.get("zoom")!.textContent).toBe("119%");
    click("trace");
    viewport.clientWidth = 320;
    click("map");
    expect(elements.get("zoom")!.textContent).toBe("100%");
    expect(board.style.transform).not.toBe(fitted);
  });

  it("preserves a panned diagram across a breadcrumb return, polling and a second visit", async () => {
    const { elements, makeState, reply, click, pollCallbacks } = openWorkbench("", {
      matchMedia: (query: string) => ({ matches: query.includes("prefers-reduced-motion") }),
    });
    const viewport = elements.get("viewport")!;
    viewport.clientWidth = 1440;
    viewport.clientHeight = 852;
    await reply(makeState("initial"));
    const board = elements.get("board")!;
    click("in");
    await Promise.resolve();
    const zoomed = board.style.transform;
    viewport.onwheel!({ deltaX: 45, deltaY: -35, preventDefault() {} });
    await Promise.resolve();
    const panned = board.style.transform;
    expect(panned).not.toBe(zoomed);
    click("trace");
    click("map");
    expect(board.style.transform).toBe(panned);
    pollCallbacks[0]!();
    await reply(makeState("next"));
    click("trace");
    click("map");
    expect(board.style.transform).toBe(panned);
  });

  it("defers in-flight refresh rendering while a main DOM select has focus and flushes on focusout", async () => {
    const { elements, doc, body, listeners, pollCallbacks, makeState, pendingFetches, reply } = openWorkbench();

    expect(pendingFetches).toHaveLength(1);
    await reply(makeState("sess-initial"));

    const page = elements.get("page")!;
    expect(page.innerHTML).toContain("sessions-skill-filter");
    expect(page.innerHTML).toContain("sess-initial");

    expect(pollCallbacks).toHaveLength(1);
    pollCallbacks[0]!();
    expect(pendingFetches).toHaveLength(1);

    doc.activeElement = { tagName: "SELECT", closest: () => null };
    const htmlBeforeResolve = page.innerHTML;

    await reply(makeState("sess-updated"));

    expect(page.innerHTML).toBe(htmlBeforeResolve);
    expect(page.innerHTML).not.toContain("sess-updated");

    doc.activeElement = body;
    for (const fn of listeners.get("focusout") ?? []) {
      fn({});
    }
    await new Promise((r) => setTimeout(r, 10));

    expect(pendingFetches).toHaveLength(1);
    await reply(makeState("sess-updated"));

    expect(page.innerHTML).toContain("sess-updated");
  });

  it("keeps checked traces on their source when another source starts a run mid-poll", async () => {
    const { listeners, elements, makeState, reply, pollCallbacks, requests } = openWorkbench();
    const state = makeState("reviewing");
    await reply(state);
    pollCallbacks[0]!();
    for (const change of listeners.get("change") ?? []) {
      change({ target: { id: "sessions-select-all", checked: true } });
    }
    await reply({ ...makeState("other"), selection: { selected_source_id: "src-2" } });
    pollCallbacks[0]!();
    expect(requests.at(-1)!.url).toContain("source_id=src-1");
    await reply({ ...state, running_exp_ids: ["external"] });
    expect(elements.get("page")!.innerHTML).toContain("从已选会话提取题库 (1)");
    expect(elements.get("running")!.dataset.workbenchAction).toBe("experiment/external");
  });

  it("keeps evaluation, approved deployment, override and rollback permissions separate", async () => {
    const { elements, makeState, reply, pollCallbacks } = openWorkbench("#gate");
    const stages = Object.fromEntries(model.STAGES.map(({ key }) => [key, { status: "completed" }]));
    const state = makeState("session");
    const show = async (scopes: string[], gate = "approved", deployed = false) => {
      const round = {
        round: 1, stages, candidate_hash: "hash", gate_status: gate,
        proof_sha256: gate === "approved" ? "proof" : null,
        deployed: deployed ? { backup_id: "backup" } : null,
      };
      await reply({
        ...state, session: { ...state.session, scopes: ["experiment:read", ...scopes] },
        active_experiment: { exp_id: "exp", current_round: 1, rounds: [round] },
      });
      const html = elements.get("page")!.innerHTML;
      pollCallbacks[0]!();
      return html;
    };
    const runner = await show(["experiment:run"]);
    expect(runner).toContain("next-round");
    expect(runner).not.toContain("deploy-round");
    const deploy = ["skills:deploy_approved"];
    expect(await show(deploy)).toContain("deploy-round");
    expect(await show(deploy, "rejected")).not.toContain("open-override");
    expect(await show([...deploy, "skills:override"], "rejected")).toContain("open-override");
    expect(await show(deploy, "approved", true)).not.toContain("rollback-skill");
    expect(await show(["skills:rollback"], "approved", true)).toContain("rollback-skill");
  });

  it("restores a pinned event after an L3 outage and exports the displayed round", async () => {
    const { listeners, elements, makeState, reply, click, pollCallbacks, requests } = openWorkbench("#core");
    const stages = Object.fromEntries(model.STAGES.map(({ key }) => [key, { status: "completed" }]));
    const round = { round: 1, proof_sha256: "proof-one", gate_status: "approved", stages };
    const exp = { exp_id: "exp", current_round: 1, rounds: [round] };
    const state = { ...makeState("session"), active_experiment: exp };
    await reply(state);
    await reply({ exp_id: "exp", round: 1, events: [{ run_id: "r1", seq: 1, event: "run.started" }] });
    await reply({ attempts: [] });
    click("event/0");
    click("gate");
    click("assistant");
    pollCallbacks[0]!();
    await reply({
      ...state,
      session: null,
      active_experiment: null,
      connection: { ...state.connection, error: "L3 unreachable: timeout" },
    });
    const page = elements.get("page")!;
    expect(page.innerHTML).not.toContain("export-proof-bundle");
    expect(elements.get("brief-content")!.hidden).toBe(true);
    pollCallbacks[0]!();
    expect(requests.at(-1)!.url).toContain("/state?exp_id=exp");
    await reply({ ...state, active_experiment: {
      ...exp, current_round: 2, rounds: [round, { ...round, round: 2, proof_sha256: "proof-two" }],
    } });
    expect(page.innerHTML).toContain("proof-one");
    expect(elements.get("brief-content")!.hidden).toBe(false);
    const shown = page.innerHTML.match(/data-action="export-proof-bundle" data-round="(\d+)"/)?.[1];
    expect(shown).toBe("1");
    const closest = (selector: string) => selector === "button[data-action]"
      ? { dataset: { action: "export-proof-bundle", round: shown } } : null;
    for (const listener of listeners.get("click") ?? []) listener({ target: { closest } });
    expect(requests.at(-1)!.url).toMatch(/\/experiments\/exp\/rounds\/1\/proof-bundle$/);
  });

  it("offers live runs without navigating, and selects by experiment ID after the list changes", async () => {
    const { elements, makeState, reply, click, pollCallbacks, requests } = openWorkbench();
    const state = {
      ...makeState("reviewing"),
      experiments: [{ exp_id: "external" }, { exp_id: "other" }],
      running_exp_ids: ["external"],
    };
    await reply(state);
    const hint = elements.get("running")!;
    expect(hint.hidden).toBe(false);
    expect(hint.dataset.workbenchAction).toBe("experiment/external");
    expect(elements.get("page")!.innerHTML).toContain("reviewing");
    pollCallbacks[0]!();
    await reply({ ...state, running_exp_ids: ["external", "other"] });
    expect(hint.dataset.workbenchAction).toBe("history");
    click(hint.dataset.workbenchAction!);
    expect(elements.get("page")!.innerHTML).toContain('data-workbench-action="experiment/external"');
    pollCallbacks[0]!();
    await reply({ ...state, experiments: [...state.experiments].reverse() });
    click("experiment/external");
    pollCallbacks[0]!();
    expect(requests.filter((r) => r.init.method !== "GET")).toHaveLength(1);
    expect(requests.at(-1)!.url).toMatch(/\/selection$/);
    expect(JSON.parse(String(requests.at(-1)!.init.body))).toEqual({ selected_exp_id: "external" });
  });

  it("recovers a missing SSE tail without duplicating runs or resubscribing after completion", async () => {
    const streams: EventSourceStub[] = [];
    class EventSourceStub {
      listeners = new Map<string, (event: unknown) => void>();
      readyState = 1;
      onerror = () => {};
      constructor(readonly url: string) { streams.push(this); }
      addEventListener(name: string, fn: (event: unknown) => void) { this.listeners.set(name, fn); }
      emit(type: string, seq: number, payload = {}) {
        this.listeners.get(type)!({ type, lastEventId: String(seq), data: JSON.stringify(payload) });
      }
      close() { this.readyState = 2; }
    }
    const { elements, makeState, reply, pollCallbacks, requests, pendingFetches, click, refreshSelection } =
      openWorkbench("#core", { EventSource: EventSourceStub });
    const run = { run_id: "run_1", stage: "auto", round: 1, status: "running", events_count: 2 };
    const exp = {
      exp_id: "external", current_round: 1, active_run: run,
      split: { diagnostic: ["one", "two"], holdout: ["three"] },
      rounds: [{ round: 1, stages: { diagnose_eval: { status: "running" } } }],
    };
    const state = { ...makeState("s"), active_experiment: exp, running_exp_ids: ["external"] };
    const timeline = {
      exp_id: exp.exp_id, round: 1, events: [
        { run_id: run.run_id, seq: 1, event: "run.started", stage: "auto" },
        { run_id: run.run_id, seq: 2, event: "stage.started", stage: "diagnose_eval" },
      ],
    };
    await reply(makeState("s"));
    pollCallbacks[0]!();
    await reply(state);
    await reply(timeline);
    await reply({ attempts: [] });
    const page = elements.get("page")!;
    expect(page.innerHTML).toContain("2 条事件");
    const stream = streams[0]!;
    expect(stream.url).toMatch(/\/runs\/run_1\/events$/);
    stream.onerror();
    pollCallbacks[0]!();
    expect(requests.at(-1)!.url).toContain("current_exp_id=external");
    await reply({ ...state, active_experiment: { ...exp, active_run: { ...run, events_count: 3 } } });
    const item = { run_id: run.run_id, seq: 3, event: "case.completed", stage: "diagnose_eval", case_id: "one" };
    expect(pendingFetches).toHaveLength(1);
    await reply({ ...timeline, events: [...timeline.events, item] });
    expect(page.innerHTML).toContain("已完成 1 / 2 项");
    stream.emit(item.event, item.seq, item);
    stream.emit(item.event, 4, { ...item, case_id: "two" });
    click("event/0");
    pollCallbacks[0]!();
    expect(requests.at(-1)!.url).toContain("/state?exp_id=external");
    await reply({ ...state, active_experiment: { ...exp, active_run: { ...run, events_count: 4 } } });
    expect(page.innerHTML).toContain("4 条事件");
    expect(pendingFetches).toHaveLength(0);
    pollCallbacks[0]!();
    const stale = pendingFetches.shift()!;
    stream.emit("run.completed", 5);
    await reply({ ...state, active_experiment: { ...exp, active_run: null }, running_exp_ids: [] });
    stale(Response.json(state));
    await new Promise((resolve) => setImmediate(resolve));
    expect(streams).toHaveLength(1);
    expect(stream.readyState).toBe(2);
    expect(requests.every((r) => r.init.method === "GET")).toBe(true);
    // An external start in the same experiment must not release a pinned event.
    await reply(timeline);
    await reply({ attempts: [] });
    pollCallbacks[0]!();
    await reply({ ...state, active_experiment: {
      ...exp, current_round: 2, rounds: [...exp.rounds, { ...exp.rounds[0], round: 2 }],
      active_run: { ...run, run_id: "run_2", round: 2 },
    } });
    expect(elements.get("running")!.hidden).toBe(false);
    expect(requests.some((r) => r.url.includes("rounds/2/timeline"))).toBe(false);
    // An old run ending during the post-create refresh cannot cancel the new selection.
    const selection = refreshSelection();
    const signal = requests.at(-1)!.init.signal;
    streams[1]!.emit("run.completed", 3);
    expect(signal?.aborted).toBe(false);
    expect(pendingFetches).toHaveLength(1);
    await reply(makeState("new"));
    await selection;
  });

  it("ignores volatile sync/health timestamps in polling signatures to avoid unnecessary re-renders", async () => {
    const { elements, makeState, reply, pollCallbacks } = openWorkbench("#core");
    const page = elements.get("page")!;
    const baseState = {
      ...makeState("s1"),
      active_source_health: { ok: true, checked_at: "2026-01-01T00:00:00Z", active_skills: ["s"] },
      active_source_targets: [
        { target_id: "skill:s", kind: "skill", last_synced_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
      ],
      active_experiment: {
        exp_id: "exp-1",
        current_round: 1,
        target_replica: { last_synced_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
        split: { diagnostic: ["d1"], holdout: ["h1"] },
        rounds: [{ round: 1, stages: {} }],
      },
    };
    await reply(baseState);
    await reply({ exp_id: "exp-1", round: 1, events: [] });
    await reply({ attempts: [] });

    let writes = 0;
    const origDesc = Object.getOwnPropertyDescriptor(page, "innerHTML");
    let htmlBuf = page.innerHTML;
    Object.defineProperty(page, "innerHTML", {
      configurable: true,
      get: () => htmlBuf,
      set: (v: string) => {
        writes += 1;
        htmlBuf = v;
      },
    });

    pollCallbacks[0]!();
    await reply({
      ...baseState,
      active_source_health: { ...baseState.active_source_health, checked_at: "2026-01-01T00:00:05Z" },
      active_source_targets: [
        { ...baseState.active_source_targets[0], last_synced_at: "2026-01-01T00:00:05Z", updated_at: "2026-01-01T00:00:05Z" },
      ],
      active_experiment: {
        ...baseState.active_experiment,
        target_replica: { last_synced_at: "2026-01-01T00:00:05Z", updated_at: "2026-01-01T00:00:05Z" },
      },
    });
    expect(writes).toBe(0);
    if (origDesc) Object.defineProperty(page, "innerHTML", origDesc);
  });

  it("preserves both open and closed <details> states and <select> values across re-renders", async () => {
    const { elements, makeState, reply, pollCallbacks } = openWorkbench("#core");
    const page = elements.get("page")!;

    type StubDetails = {
      tagName: string;
      open: boolean;
      id: string;
      dataset: Record<string, string>;
      parentElement: null;
      closest: () => null;
      querySelector: () => null;
    };
    let detailsNodes: StubDetails[] = [];
    const swapFrom = {
      tagName: "SELECT",
      value: "d1",
      options: [{ value: "d1" }, { value: "d2" }],
    };
    const origGetById = elements.get("page")!;
    void origGetById;

    const base = makeState("s1");
    const state = {
      ...base,
      session: { ...base.session, scopes: ["experiment:read", "experiment:run"] },
      active_benchmark: {
        benchmark_id: "b1",
        cases: [
          { case_id: "d1", title: "D1" },
          { case_id: "d2", title: "D2" },
          { case_id: "h1", title: "H1" },
        ],
      },
      active_experiment: {
        exp_id: "exp-1",
        benchmark_id: "b1",
        current_round: 1,
        split_locked: false,
        split: { diagnostic: ["d1", "d2"], holdout: ["h1"] },
        rounds: [{ round: 1, stages: {} }],
      },
    };

    const syncStubDetailsFromHtml = (html: string) => {
      const matches = [...html.matchAll(/<details([^>]*)>/g)];
      detailsNodes = matches.map((m) => {
        const attrs = m[1] || "";
        const idMatch = attrs.match(/id="([^"]+)"/);
        const detailIdMatch = attrs.match(/data-detail-id="([^"]+)"/);
        const hasOpen = /\bopen\b/.test(attrs);
        return {
          tagName: "DETAILS",
          open: hasOpen,
          id: idMatch?.[1] || "",
          dataset: detailIdMatch ? { detailId: detailIdMatch[1]! } : {},
          parentElement: null,
          closest: () => null,
          querySelector: () => null,
        };
      });
    };

    let htmlBuf = "";
    Object.defineProperty(page, "innerHTML", {
      configurable: true,
      get: () => htmlBuf,
      set: (v: string) => {
        htmlBuf = v;
        syncStubDetailsFromHtml(v);
      },
    });
    page.querySelectorAll = ((sel: string) => {
      if (sel === "details") return detailsNodes as unknown as never[];
      return [];
    }) as typeof page.querySelectorAll;
    elements.set("swap-from", swapFrom as unknown as ReturnType<typeof makeEl>);

    await reply(state);
    await reply({ exp_id: "exp-1", round: 1, events: [] });
    await reply({ attempts: [] });

    const benchDet = detailsNodes.find((d) => d.dataset.detailId === "bench-cases-exp-1")!;
    const splitDet = detailsNodes.find((d) => d.dataset.detailId === "split-panel-exp-1")!;
    expect(benchDet).toBeTruthy();
    expect(splitDet).toBeTruthy();

    // User opens bench-cases and keeps split-panel closed, and picks "d2" in #swap-from
    benchDet.open = true;
    page.dispatchEvent({ type: "toggle", target: benchDet });
    splitDet.open = true;
    page.dispatchEvent({ type: "toggle", target: splitDet });
    splitDet.open = false;
    page.dispatchEvent({ type: "toggle", target: splitDet });
    swapFrom.value = "d2";

    // Trigger a state change that re-renders #core
    pollCallbacks[0]!();
    await reply({
      ...state,
      active_experiment: {
        ...state.active_experiment,
        rounds: [{ round: 1, stages: { diagnose_eval: { status: "completed" } }, diagnostic_baseline_score: 80 }],
      },
    });
    await reply({ exp_id: "exp-1", round: 1, events: [{ run_id: "r1", seq: 1, event: "run.started" }] });
    await reply({ attempts: [] });

    const newBenchDet = detailsNodes.find((d) => d.dataset.detailId === "bench-cases-exp-1")!;
    const newSplitDet = detailsNodes.find((d) => d.dataset.detailId === "split-panel-exp-1")!;
    expect(newBenchDet.open).toBe(true);
    expect(newSplitDet.open).toBe(false);
    expect(swapFrom.value).toBe("d2");
  });

  it("renders holdout per-case comparisons, base_value, repairs, historical case links, and holdout drawer", async () => {
    const { listeners, elements, makeState, reply, click, requests, pendingFetches } = openWorkbench("#gate");
    const stages = Object.fromEntries(model.STAGES.map(({ key }) => [key, { status: "completed" }]));
    const round = {
      round: 1,
      stages,
      gate_status: "approved",
      base_value: "old skill body",
      candidate_value: "new skill body",
      candidate_hash: "cand-sha",
      proof_sha256: "proof-sha",
      propose_repairs: [
        { cluster_id: "c1", change: "clarify steps", expected_behavior: "output VERIFIED" },
      ],
      case_comparisons: [
        { case_id: "h1", baseline_score: 40, candidate_score: 90, delta: 50, regression: false },
      ],
      diagnostic_case_scores: {
        baseline: [{ case_id: "d1", score: 50, runs: [{ run_index: 0, score: 50, final_output: "base out", grader_reason: "missed" }] }],
        candidate: [{ case_id: "d1", score: 100, runs: [{ run_index: 0, score: 100, final_output: "cand out", grader_reason: "passed" }] }],
      },
    };
    const exp = {
      exp_id: "exp-1",
      benchmark_id: "bench-1",
      current_round: 1,
      split: { diagnostic: ["d1"], holdout: ["h1"] },
      rounds: [round],
    };
    const state = {
      ...makeState("s1"),
      active_benchmark: {
        benchmark_id: "bench-1",
        cases: [
          { case_id: "d1", title: "Diag 1", statement: "Diag prompt" },
          { case_id: "h1", title: "Holdout 1", statement: "Holdout prompt" },
        ],
      },
      active_experiment: exp,
    };
    await reply(state);

    const gateHtml = elements.get("page")!.innerHTML;
    expect(gateHtml).toContain("holdout-case-1-h1");
    expect(gateHtml).toContain("40 分");
    expect(gateHtml).toContain("90 分");
    expect(gateHtml).toContain("+50 分");
    expect(gateHtml).toContain('data-case="h1" data-round="1" data-side="candidate" data-split="holdout"');
    expect(gateHtml).toContain("base-val-1");
    expect(gateHtml).toContain("old skill body");
    expect(gateHtml).toContain("clarify steps");

    click("core");
    await reply({
      exp_id: "exp-1",
      round: 1,
      events: [
        { run_id: "r0", seq: 1, event: "stage.started", stage: "holdout_eval" },
        { run_id: "r0", seq: 2, event: "case.completed", stage: "holdout_eval", side: "candidate", case_id: "h1", score: 90 },
        { run_id: "r1", seq: 1, event: "stage.started", stage: "diagnose_eval" },
      ],
    });
    await reply({ attempts: [] });

    const coreHtml = elements.get("page")!.innerHTML;
    expect(coreHtml).toContain("bench-cases-exp-1");
    expect(coreHtml).toContain("Diag 1 (d1)");
    expect(coreHtml).toContain("Holdout 1 (h1)");

    // Select the overwritten (e.current === false) holdout case.completed event and verify its button still renders
    click("event/1");
    const evHtml = elements.get("page")!.innerHTML;
    expect(evHtml).toContain('data-case="h1" data-round="1" data-side="candidate" data-split="holdout"');

    // Click the holdout case button to open #case-drawer
    const closest = (selector: string) =>
      selector === "[data-case]"
        ? { dataset: { case: "h1", round: "1", side: "candidate", split: "holdout" } }
        : null;
    for (const listener of listeners.get("click") ?? []) listener({ target: { closest } });

    expect(requests.at(-1)!.url).toContain("/benchmarks/bench-1/cases/h1?exp_id=exp-1&round=1&split=holdout&side=candidate");
    expect(pendingFetches).toHaveLength(1);
    await reply({
      case: { case_id: "h1", title: "Holdout 1", statement: "Holdout prompt", rubric: "Holdout rubric" },
      holdout_eval: {
        round: 1,
        baseline: { score: 40, duration_ms: 1200, runs: [{ run_index: 0, score: 40, duration_ms: 1200 }] },
        candidate: { score: 90, duration_ms: 900, runs: [{ run_index: 0, score: 90, duration_ms: 900 }] },
      },
    });

    const drawerHtml = elements.get("drawer-content")!.innerHTML;
    expect(drawerHtml).toContain("测试集得分对比 (Holdout)");
    expect(drawerHtml).toContain("40 分");
    expect(drawerHtml).toContain("90 分");
    expect(drawerHtml).toContain("+50 分");
    expect(drawerHtml).toContain("Holdout 隔离策略隐藏");
  });

  it("surfaces gate rejection reason, bench completion, model/env labels, round cost, and content diff (Issue #37 items 02-08)", async () => {
    const { elements, makeEl, makeState, reply, click } = openWorkbench("", {
      matchMedia: (query: string) => ({ matches: query.includes("prefers-reduced-motion") }),
      window: { innerHeight: 800, addEventListener: () => {} },
      setTimeout: (fn: () => void) => queueMicrotask(fn),
    });
    const gateNode = makeEl();
    gateNode.dataset.node = "gate";
    gateNode.getBoundingClientRect = () => ({ x: 900, y: 180, left: 900, top: 180, right: 1160, bottom: 320, width: 260, height: 140 });
    const coreNode = makeEl();
    coreNode.dataset.node = "core";
    coreNode.getBoundingClientRect = () => ({ x: 500, y: 180, left: 500, top: 180, right: 760, bottom: 320, width: 260, height: 140 });
    Object.assign(elements.get("nodes")!, { querySelectorAll: () => [coreNode, gateNode] });
    const shell = makeEl();
    shell.offsetHeight = 300;
    Object.assign(shell, { firstElementChild: { getBoundingClientRect: () => ({ height: 280 }) } });
    elements.set("hover-shell", shell);

    const stages = Object.fromEntries(model.STAGES.map(({ key }) => [key, { status: "completed" }]));
    const round = {
      round: 1,
      stages,
      gate_status: "rejected",
      gate_reasons: ["score_not_improved"],
      diagnostic_baseline_score: 70,
      diagnostic_candidate_score: 85,
      holdout_baseline_score: 80,
      holdout_candidate_score: 80,
      diagnostic_case_scores: {
        baseline: [{ case_id: "d1", score: 70 }, { case_id: "d2", score: 70 }],
        candidate: [{ case_id: "d1", score: 85 }, { case_id: "d2", score: 85 }],
      },
      holdout_case_scores: {
        baseline: [{ case_id: "h1", score: 80 }, { case_id: "h2", score: 80 }],
        candidate: [{ case_id: "h1", score: 80 }, { case_id: "h2", score: 80 }],
      },
      case_comparisons: [
        { case_id: "h1", baseline_score: 80, candidate_score: 80, delta: 0, regression: false },
        { case_id: "h2", baseline_score: 80, candidate_score: 80, delta: 0, regression: false },
      ],
      diagnostic_baseline_metrics: { duration_ms: 1200, tokens: { input: 100, output: 50 } },
      diagnose_metrics: { duration_ms: 800, tokens: { input: 200, output: 100 } },
      propose_metrics: { duration_ms: 1500, tokens: { input: 300, output: 150 } },
      diagnostic_candidate_metrics: { duration_ms: 1100, tokens: { input: 120, output: 60 } },
      holdout_baseline_metrics: { duration_ms: 900, tokens: { input: 80, output: 40 } },
      holdout_candidate_metrics: { duration_ms: 1000, tokens: { input: 90, output: 50 } },
      base_value: "line 1\nold line 2\nline 3",
      candidate_value: "line 1\nnew line 2\nline 3",
      candidate_hash: "cand-sha",
      proof_sha256: null,
    };
    const exp = {
      exp_id: "exp-37",
      source_id: "src-1",
      target_id: "skill:demo",
      benchmark_id: "bench-37",
      current_round: 1,
      runs_per_case: 2,
      runtime: { model_id: "deepseek-flash", thinking: "medium" },
      eval_environment: "platform_mirror",
      split: { diagnostic: ["d1", "d2"], holdout: ["h1", "h2"] },
      rounds: [round],
    };

    await reply({ ...makeState("s37"), active_experiment: exp });

    const nodesHtml = elements.get("nodes")!.innerHTML;
    expect(nodesHtml).toContain("原因 · 分数未提升");
    expect(nodesHtml).toContain("未签发凭证");
    expect(nodesHtml).not.toContain("需人工确认写回");
    expect(nodesHtml).not.toContain("待签发");
    expect(nodesHtml.match(/已测 2\/2/g)).toHaveLength(2);
    expect(nodesHtml).toContain("deepseek-flash (medium)");
    expect(nodesHtml).toContain("服务端隔离容器");

    gateNode.dispatchEvent({ type: "pointerenter" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(shell.innerHTML).toContain("未通过原因");
    expect(shell.innerHTML).toContain("分数未提升");
    expect(shell.innerHTML).toContain("门禁已拦截");
    expect(shell.innerHTML).toContain("6.5s · 1340 tok");

    coreNode.dispatchEvent({ type: "pointerenter" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(shell.innerHTML).toContain("deepseek-flash (medium)");
    expect(shell.innerHTML).toContain("服务端隔离容器 · platform_mirror");

    click("core");
    await reply({
      exp_id: "exp-37",
      round: 1,
      events: [{ run_id: "r1", seq: 1, event: "run.started", stage: "auto" }],
    });
    await reply({ attempts: [] });
    const coreHtml = elements.get("page")!.innerHTML;
    expect(coreHtml).toContain("deepseek-flash (medium)");
    expect(coreHtml).toContain("服务端隔离容器 · platform_mirror");

    click("gate");
    const gateHtml = elements.get("page")!.innerHTML;
    expect(gateHtml).toContain("本轮总耗时");
    expect(gateHtml).toContain("6.5s");
    expect(gateHtml).toContain("本轮总 Token");
    expect(gateHtml).toContain("1340 (输入 890 / 输出 450)");
    expect(gateHtml).toContain("诊断与改写开销");
    expect(gateHtml).toContain("2.3s / 750 tok");
    expect(gateHtml).toContain("缺陷诊断 800ms / 300 tok");
    expect(gateHtml).toContain("生成与复测 2.6s / 630 tok");
    expect(gateHtml).toContain("修改前后对比 (Diff)");
    expect(gateHtml).toContain('class="diff-line add"');
    expect(gateHtml).toContain('class="diff-line del"');
  });

  it("disables delivery without a holdout candidate and gates next-round until deploy, failure, or non-writable completion", async () => {
    const { elements, makeState, reply, click, pollCallbacks, pendingFetches, requests } = openWorkbench("#core", {
      EventSource: class {
        addEventListener() {}
        close() {}
      },
    });
    const allDone = Object.fromEntries(model.STAGES.map(({ key }) => [key, { status: "completed" }]));
    const diagOnlyStages = {
      diagnose_eval: { status: "completed" },
      diagnose: { status: "completed" },
      propose: { status: "skipped" },
      holdout_eval: { status: "skipped" },
    };
    const state = makeState("session");
    const scopes = ["experiment:read", "experiment:run", "skills:deploy_approved"];
    const buttonTag = (html: string, attr: string) =>
      html.match(new RegExp(`<button[^>]*${attr}[^>]*>`))?.[0] ?? "";
    let step = 0;
    let nextReq = 0;

    const renderCore = async (expPatch: Record<string, unknown>, round: Record<string, unknown>) => {
      if (step > 0) pollCallbacks[0]!();
      step += 1;
      const payload = {
        ...state,
        session: { ...state.session, scopes },
        active_experiment: { exp_id: "exp", current_round: 1, rounds: [round], ...expPatch },
      };
      while (pendingFetches.length > 0) {
        const url = requests[nextReq++]?.url ?? "";
        await reply(
          url.includes("/events") ? { exp_id: "exp", round: 1, events: [] }
            : url.includes("/attempts") ? { attempts: [] }
            : url.includes("/report") ? { report: null }
            : payload,
        );
      }
      return elements.get("page")!.innerHTML;
    };

    // 1. diagnosis_only (no candidate / no holdout): next-round enabled, gate disabled, quick actions skip gate.
    const diagHtml = await renderCore({}, { round: 1, status: "diagnosis_only", stages: diagOnlyStages });
    expect(buttonTag(diagHtml, 'data-action="next-round"')).toContain("primary");
    expect(buttonTag(diagHtml, 'data-action="next-round"')).not.toContain("disabled");
    expect(buttonTag(diagHtml, 'data-workbench-action="gate"')).toContain("disabled");
    expect(elements.get("quick")!.innerHTML).not.toContain('data-workbench-action="gate"');

    // 2. no_change and cancelled without holdout: next-round enabled, gate disabled.
    for (const status of ["no_change", "cancelled"]) {
      const html = await renderCore({}, { round: 1, status, stages: diagOnlyStages });
      expect(buttonTag(html, 'data-action="next-round"')).not.toContain("disabled");
      expect(buttonTag(html, 'data-workbench-action="gate"')).toContain("disabled");
    }

    // 3. running and paused: next-round shown disabled.
    const runningHtml = await renderCore(
      { active_run: { run_id: "run-1", round: 1, stage: "diagnose_eval", status: "running" } },
      { round: 1, status: "running", stages: { diagnose_eval: { status: "running" } } },
    );
    expect(buttonTag(runningHtml, 'data-action="next-round"')).toContain("disabled");

    const pausedHtml = await renderCore(
      { verification_mode: "evolve" },
      { round: 1, status: "paused", stages: { diagnose_eval: { status: "completed" } } },
    );
    expect(buttonTag(pausedHtml, 'data-action="next-round"')).toContain("disabled");

    // 4. failed: next-round enabled for both managed and manual experiments.
    const managedFailedHtml = await renderCore(
      { verification_mode: "evolve" },
      { round: 1, status: "failed", stages: { diagnose_eval: { status: "failed" } } },
    );
    expect(buttonTag(managedFailedHtml, 'data-action="next-round"')).not.toContain("disabled");

    const manualFailedHtml = await renderCore(
      {},
      { round: 1, status: "failed", stages: { diagnose_eval: { status: "failed" } } },
    );
    expect(buttonTag(manualFailedHtml, 'data-action="next-round"')).not.toContain("disabled");

    // 5. approved awaiting deploy: next-round disabled on both core and gate pages, gate enabled.
    const awaitingRound = {
      round: 1, status: "awaiting_deploy", stages: allDone,
      candidate_hash: "sha256:cand", gate_status: "approved", proof_sha256: "proof-1",
    };
    const awaitingCoreHtml = await renderCore({}, awaitingRound);
    expect(buttonTag(awaitingCoreHtml, 'data-action="next-round"')).toContain("disabled");
    expect(buttonTag(awaitingCoreHtml, 'data-workbench-action="gate"')).toContain("primary");
    expect(buttonTag(awaitingCoreHtml, 'data-workbench-action="gate"')).not.toContain("disabled");

    click("gate");
    const awaitingGateHtml = elements.get("page")!.innerHTML;
    expect(buttonTag(awaitingGateHtml, 'data-action="next-round"')).toContain("disabled");
    expect(buttonTag(awaitingGateHtml, 'data-action="deploy-round"')).not.toContain("disabled");

    // 6. deployed, rejected (after holdout), and read-only comparison unlock next-round.
    click("core");
    for (const [expPatch, round] of [
      [{}, { ...awaitingRound, status: "deployed", deployed: { request_id: "req-1", backup_id: "b1" } }],
      [{}, { round: 1, status: "gate_rejected", stages: allDone, candidate_hash: "sha256:cand", gate_status: "rejected" }],
      [{ verification_mode: "comparison" }, { round: 1, status: "compared", stages: allDone, candidate_hash: "sha256:cand" }],
    ] as const) {
      const html = await renderCore(expPatch, round);
      expect(buttonTag(html, 'data-action="next-round"')).not.toContain("disabled");
      expect(buttonTag(html, 'data-workbench-action="gate"')).not.toContain("disabled");
    }
  });

  it("populates compatible algorithms, defaults whole Skills to skillopt, and preserves external default on incompatible targets", async () => {
    const { elements, makeState, reply, targetUi } = openWorkbench("#core");
    const base = makeState("s1");
    await reply({
      ...base,
      session: {
        ...base.session,
        features: {
          experiment_algorithms: [
            { name: "default", display_name: "default", version: "1", recommended: false, stages: { auto: true, diagnose: true, propose: true } },
            { name: "skillopt", display_name: "SkillOpt", version: "1", recommended: true, stages: { auto: true, diagnose: true, propose: true }, supported_target_kinds: ["skill"], supported_operations: ["bind_artifact"] },
            { name: "uepopt", display_name: "UEPOpt", version: "1", recommended: false, stages: { auto: true, diagnose: true, propose: true }, supported_target_kinds: ["skill"], supported_operations: ["bind_artifact"] },
            { name: "gepa", display_name: "GEPA", version: "1", recommended: false, stages: { auto: true, diagnose: true, propose: true }, supported_target_kinds: ["skill", "prompt", "loop"], supported_operations: ["bind_artifact", "replace_text", "set_parameter"] },
          ],
        },
      },
      active_source_targets: [
        { target_id: "skill:demo", kind: "skill" },
        { target_id: "skill:demo#rules", kind: "skill" },
        { target_id: "prompt:system#body", kind: "prompt" },
      ],
      active_experiment: {
        exp_id: "exp-opt",
        source_id: "src-1",
        target_id: "skill:demo",
        benchmark_id: "bench-1",
        current_round: 1,
        algorithm: "skillopt",
        algorithm_version: "1",
        split: { diagnostic: ["d1"], holdout: ["h1"] },
        rounds: [{ round: 1, stages: { diagnose_eval: { status: "completed" } } }],
      },
    });
    await reply({ exp_id: "exp-opt", round: 1, events: [] });
    await reply({ attempts: [] });

    expect(elements.get("page")!.innerHTML).toContain("SkillOpt (skillopt) · v1");
    expect(elements.get("page")!.innerHTML).toContain("训练集 1 题 · 测试集 1 题");

    elements.get("exp-target-kind")!.value = "skill";
    targetUi.syncExpSkillFields("skill:demo");
    targetUi.fillAlgorithmSelect();
    expect(elements.get("exp-algorithm")!.value).toBe("skillopt");
    expect(elements.get("exp-algorithm")!.innerHTML).toContain("SkillOpt (skillopt");
    expect(elements.get("exp-algorithm")!.innerHTML).toContain("UEPOpt (uepopt");
    expect(elements.get("exp-algorithm")!.innerHTML).toContain("推荐");

    targetUi.syncExpSkillFields("skill:demo#rules");
    targetUi.fillAlgorithmSelect(elements.get("exp-algorithm")!.value);
    expect(elements.get("exp-algorithm")!.value).toBe("default");
    expect(elements.get("exp-algorithm")!.innerHTML).not.toContain("SkillOpt");
    expect(elements.get("exp-algorithm")!.innerHTML).toContain("GEPA");

    elements.get("exp-target-kind")!.value = "prompt";
    targetUi.syncExpSkillFields("prompt:system#body");
    const selector = elements.get("exp-algorithm")!;
    selector.dataset.manual = "uepopt";
    targetUi.fillAlgorithmSelect("uepopt");
    expect(selector.value).toBe("uepopt");
    expect(selector.innerHTML).toContain("当前目标不可用，请改选");
    expect(targetUi.formatAlgorithmLabel("skillopt")).not.toContain("· v");
    selector.dataset.manual = "gepa";
    targetUi.fillAlgorithmSelect("gepa");
    expect(elements.get("exp-algorithm")!.value).toBe("gepa");
    expect(elements.get("exp-algorithm")!.innerHTML).not.toContain("SkillOpt");
  });
});

describe("Desktop workbench viewport", () => {
  const diagram = readFileSync(
    new URL("../workbenches/rsi-experiment/ui/diagram.js", import.meta.url),
    "utf8",
  );
  const frame = vm.runInNewContext(diagram + "\ndiagramFrame");

  it.each([
    [1920, 1014],
    [1440, 834],
    [1280, 654],
    [909, 654], // Laptop with the assistant docked
    [800, 940], // Narrow desktop split pane
    [720, 760],
  ])("keeps the entire horizontal diagram in view at %i × %i", (w, h) => {
    const { scale, x, y } = frame(w, h, false);
    expect(x).toBeGreaterThanOrEqual(0);
    expect(y).toBeGreaterThanOrEqual(60);
    expect(x + 1360 * scale).toBeLessThanOrEqual(w);
    expect(y + 576 * scale).toBeLessThanOrEqual(h);
  });
});
