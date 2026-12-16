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

  function openWorkbench(hash = "#trace", globals = {}) {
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
      dataset: {} as Record<string, string>,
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
      "running",
      "enginePanel",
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
    vm.runInNewContext(code, sandbox, { filename: "astra-bundle.js" });
    const reply = async (payload: unknown) => {
      pendingFetches.shift()!(Response.json(payload));
      await new Promise((resolve) => setImmediate(resolve));
    };
    const click = (astra: string) => {
      const closest = (selector: string) => selector === "[data-astra]" ? { dataset: { astra } } : null;
      for (const listener of listeners.get("click") ?? []) listener({ target: { closest } });
    };
    const refreshSelection = () => vm.runInNewContext("refresh(true, true)", sandbox);
    return { elements, doc, body, listeners, pollCallbacks, makeState, pendingFetches, requests, reply, click, refreshSelection };
  }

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
    expect(elements.get("running")!.dataset.astra).toBe("experiment/external");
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
    pollCallbacks[0]!();
    await reply({
      ...state,
      session: null,
      active_experiment: null,
      connection: { ...state.connection, error: "L3 unreachable: timeout" },
    });
    const page = elements.get("page")!;
    expect(page.innerHTML).not.toContain("export-proof-bundle");
    pollCallbacks[0]!();
    expect(requests.at(-1)!.url).toContain("/state?exp_id=exp");
    await reply({ ...state, active_experiment: {
      ...exp, current_round: 2, rounds: [round, { ...round, round: 2, proof_sha256: "proof-two" }],
    } });
    expect(page.innerHTML).toContain("proof-one");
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
    expect(hint.dataset.astra).toBe("experiment/external");
    expect(elements.get("page")!.innerHTML).toContain("reviewing");
    pollCallbacks[0]!();
    await reply({ ...state, running_exp_ids: ["external", "other"] });
    expect(hint.dataset.astra).toBe("history");
    click(hint.dataset.astra!);
    expect(elements.get("page")!.innerHTML).toContain('data-astra="experiment/external"');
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
