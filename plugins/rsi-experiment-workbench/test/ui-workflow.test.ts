import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { beforeAll, describe, expect, it } from "vitest";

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
  it("keeps required Astra DOM hooks in index.html and removes legacy #classic workbench", () => {
    const uiDir = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "../workbenches/rsi-experiment/ui",
    );
    const html = readFileSync(path.join(uiDir, "index.html"), "utf8");
    const astraJs = readFileSync(path.join(uiDir, "astra.js"), "utf8");
    const js = readFileSync(path.join(uiDir, "app.js"), "utf8");

    for (const id of [
      "astra",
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
      "target-drawer",
      "notice",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }

    for (const legacy of ['id="classic"', 'id="environment"', 'id="workbench"', 'data-astra="classic"']) {
      expect(html).not.toContain(legacy);
    }

    expect(js).not.toMatch(/\bconst escape\s*=/);
    expect(astraJs).not.toContain('"classic"');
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
      expect(astraJs).toContain(hook);
    }
  });

  it("defers in-flight refresh rendering while a main DOM select has focus and flushes on focusout", async () => {
    const uiDir = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "../workbenches/rsi-experiment/ui",
    );
    const code = [
      readFileSync(path.join(uiDir, "diagram.js"), "utf8"),
      readFileSync(path.join(uiDir, "trajectory.js"), "utf8"),
      readFileSync(path.join(uiDir, "conversation.js"), "utf8"),
      readFileSync(path.join(uiDir, "astra.js"), "utf8"),
      readFileSync(path.join(uiDir, "app.js"), "utf8"),
    ].join("\n");

    const makeEl = () => ({
      innerHTML: "",
      textContent: "",
      hidden: false,
      scrollTop: 0,
      clientHeight: 200,
      offsetHeight: 40,
      offsetTop: 0,
      style: {},
      dataset: {},
      classList: {
        toggle: () => {},
        add: () => {},
        remove: () => {},
        contains: () => false,
      },
      setAttribute: () => {},
      getAttribute: () => null,
      addEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
      animate: () => ({ finished: Promise.resolve() }),
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    });

    const elements = new Map<string, ReturnType<typeof makeEl>>();
    for (const id of [
      "astra",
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
      "shortcuts",
      "suggestion",
      "quick",
      "orb",
      "theme",
      "notice",
    ]) {
      elements.set(id, makeEl());
    }
    elements.get("shortcuts")!.hidden = true;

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
    const makeState = (sessionId: string) => ({
      configured: true,
      connection: { l3_url: "http://127.0.0.1:7373" },
      selection: { selected_source_id: "src-1" },
      session: { project_id: "default_project", features: { experiment_stages: {} } },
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
      setTimeout,
      clearTimeout,
      requestAnimationFrame: (fn: () => void) => {
        fn();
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
      location: { pathname: "/workbenches/rsi-experiment/ui/index.html", search: "", hash: "#trace" },
      localStorage: {
        getItem: () => null,
        setItem: () => {},
      },
      window: { addEventListener: () => {} },
      fetch: () =>
        new Promise((resolve) => {
          pendingFetches.push(resolve);
        }),
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox, { filename: "astra-bundle.js" });

    expect(pendingFetches).toHaveLength(1);
    pendingFetches.shift()?.({
      ok: true,
      status: 200,
      json: async () => makeState("sess-initial"),
    });
    await new Promise((r) => setTimeout(r, 10));

    const page = elements.get("page")!;
    expect(page.innerHTML).toContain("sessions-skill-filter");
    expect(page.innerHTML).toContain("sess-initial");

    expect(pollCallbacks).toHaveLength(1);
    pollCallbacks[0]!();
    expect(pendingFetches).toHaveLength(1);

    doc.activeElement = { tagName: "SELECT", closest: () => null };
    const htmlBeforeResolve = page.innerHTML;

    pendingFetches.shift()?.({
      ok: true,
      status: 200,
      json: async () => makeState("sess-updated"),
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(page.innerHTML).toBe(htmlBeforeResolve);
    expect(page.innerHTML).not.toContain("sess-updated");

    doc.activeElement = body;
    for (const fn of listeners.get("focusout") ?? []) {
      fn({});
    }
    await new Promise((r) => setTimeout(r, 10));

    expect(pendingFetches).toHaveLength(1);
    pendingFetches.shift()?.({
      ok: true,
      status: 200,
      json: async () => makeState("sess-updated"),
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(page.innerHTML).toContain("sess-updated");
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
