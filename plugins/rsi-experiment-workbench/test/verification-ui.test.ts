import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

const controls = readFileSync(new URL("../workbenches/rsi-experiment/ui/verification.js", import.meta.url), "utf8");

function setup(mode = "evolve") {
  const exp = { exp_id: "exp_1", current_round: 1, verification_mode: mode, source_id: "src" };
  const state = { session: { features: { verification: { version: 1, diagnostic_policy: "auto" } } }, active_experiment: exp };
  const plan = { plan_id: "frozen", max_trials: 10, retry_trials: 2, target: { version: {} }, mode };
  const api = vi.fn(async (route: string, _opts: unknown) => route.endsWith("/plan") ? plan : { run_id: "once" });
  const form = { onsubmit: async () => {} };
  const candidate = { value: "", oninput: () => {} };
  const dialog = { open: false, showModal() { this.open = true; }, close() { this.open = false; } };
  const elements: Record<string, unknown> = {
    "verification-form": form, "verification-candidate": candidate, "verification-dialog": dialog,
    "verification-error": {}, "verification-summary": {}, "verification-submit": {}, "verification-fixed": {},
  };
  const ui = runInNewContext(controls + "\nverificationUI", {
    state, api, actionPending: false, field: (id: string) => elements[id], esc: String, spec: () => "",
    announce: vi.fn(), refresh: vi.fn(), signature: "",
  });
  return { ui, state, exp, api, form, candidate, dialog };
}

it("requires a separate confirmation, surfaces the resolved optimizer, and suppresses duplicate submissions", async () => {
  const { ui, exp, api, form } = setup();
  Object.assign(exp, { algorithm: "skillopt", algorithm_version: "1" });
  const specs: Array<[string, string]> = [];
  const customUi = runInNewContext(controls + "\nverificationUI", {
    state: { session: { features: { verification: { version: 1, diagnostic_policy: "auto" } } }, active_experiment: exp },
    api, actionPending: false,
    field: (id: string) => ({
      "verification-form": form, "verification-candidate": { value: "", oninput: () => {} },
      "verification-dialog": { open: false, showModal() { this.open = true; }, close() { this.open = false; } },
      "verification-error": {}, "verification-summary": {}, "verification-submit": {}, "verification-fixed": {},
    })[id],
    esc: String, spec: (k: string, v: string) => { specs.push([k, v]); return ""; },
    announce: vi.fn(), refresh: vi.fn(), signature: "",
  });
  customUi.preview(exp);
  await new Promise(resolve => setImmediate(resolve));
  expect(api.mock.calls).toEqual([["/experiments/exp_1/rounds/1/plan", { body: {} }]]);
  expect(specs).toContainEqual(["优化器", "skillopt · v1"]);
  expect(specs.some(([k, v]) => k === "分组" && v.includes("训练集") && v.includes("测试集"))).toBe(true);
  await Promise.all([form.onsubmit(), form.onsubmit()]);
  expect(api).toHaveBeenCalledTimes(2);
  expect(api.mock.calls[1]).toEqual(["/experiments/exp_1/rounds/1/verify", { body: { plan_id: "frozen", max_trials: 10 } }]);
});

it("re-previews edited comparisons and refuses to submit across a change of selection", async () => {
  const { ui, exp, api, form, candidate, dialog } = setup("comparison");
  ui.preview(exp);
  expect(api).not.toHaveBeenCalled();
  for (const value of ["first", "second"]) {
    candidate.value = value;
    candidate.oninput();
    await form.onsubmit();
    expect(api.mock.calls.at(-1)).toEqual(["/experiments/exp_1/rounds/1/plan", { body: { candidate: value } }]);
  }
  exp.current_round++;
  await form.onsubmit();
  expect(api).toHaveBeenCalledTimes(2);
  expect(dialog.open).toBe(false);
});

it("only defaults new whole Skills on capable services to automatic verification", () => {
  const { ui, state } = setup();
  expect(ui.defaultMode({ target_kind: "skill", target_id: "skill:one" })).toBe("evolve");
  expect(ui.defaultMode({ target_kind: "prompt", target_id: "prompt:one" })).toBe("manual");
  expect(ui.defaultMode({ target_kind: "skill", target_id: "skill:one#part" })).toBe("manual");
  state.session.features.verification.diagnostic_policy = "observe";
  expect(ui.defaultMode({ target_kind: "skill", skill_name: "one" })).toBe("observe");
  state.session.features.verification.version = 0;
  expect(ui.defaultMode({ target_kind: "skill", skill_name: "one" })).toBe("manual");
});
