import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const app = readFileSync(new URL("../workbench/app.js", import.meta.url), "utf8");

class Element {
  textContent = "";
  append(...items: Array<Element | string>) {
    for (const item of items) this.textContent += item instanceof Element ? item.textContent : String(item);
  }
  replaceChildren(...items: Array<Element | string>) {
    this.textContent = "";
    this.append(...items);
  }
  setAttribute() {}
  scrollIntoView() {}
}

async function render(status: "paused" | "failed" | "completed", statistics?: unknown, overrides: Record<string, unknown> = {}) {
  const elements: Record<string, Element> = {};
  const calls: string[] = [];
  const scope = { side: "baseline", split: "diagnostic", case_id: "A", attempt: 0 };
  const summary = {
    status, exp_id: "exp", run_id: "run", benchmark_id: "suite", stage: "diagnose_eval", pause_reason: "evaluation_unconfirmed",
    target: { target_id: "skill:helper", version: { generation: 1, digest: "abcdef" } },
    runtime: {}, completed: 0, max_trials: 8, runs_per_case: 2, blockers: [], regressions: [], reasons: [],
    diagnostic: {}, holdout: {}, trial_counts: { recorded: 2, scored: 1, interrupted: 0, unconfirmed: 0, invalid: 1 },
    evaluation_failure: { reason: "agent_setup_timeout", stop_requested: true, exit_code: 130 },
    token_usage: { trials: { count: 2, input: 17, output: 5, missing_usage: 1, missing_cache_split: 1 } },
    ...overrides,
  };
  const responses: Record<string, unknown> = {
    status: { permissions: ["project:preview"], experiments: [{ exp_id: "exp" }] },
    show: summary,
    review: {
      ...summary, statistics, evaluation_failure_scope: scope,
      trials: [
        { ...scope, status: "scored", score: 0, tokens: { input: 17, output: 5 }, session_id: "private-session" },
        { ...scope, status: "invalid", score: null, failure: "agent_setup_timeout" },
      ],
      model_calls: [{ stage: "propose", attempt: 1, retry: 2, outcome: "invalid_repairs", duration_ms: 9,
        tokens: { input: 20, cached_input: 0, uncached_input: 20, output: 1 } }],
    },
  };
  // Exercise the real startup and render path with an in-memory DOM. No network or timer is used.
  await runInNewContext("(async () => {\n" + app + "\n})()", {
    document: { hidden: true, addEventListener() {}, createElement: () => new Element(),
      getElementById: (id: string) => elements[id] ??= new Element() },
    location: { hash: "" }, history: { replaceState() {} }, window: { addEventListener() {} },
    sessionStorage: { getItem: () => "exp", setItem() {} }, DOMException, AbortSignal, setTimeout() {},
    fetch: async (url: string) => {
      const action = url.split("/").at(-1)!;
      calls.push(action);
      return { ok: true, json: async () => responses[action] };
    },
  });
  expect(elements.notice?.textContent).toBe("");
  return { body: elements.app!.textContent, calls };
}

it("shows partial progress and stop provenance without requesting detailed rows while paused", async () => {
  const { body, calls } = await render("paused");
  expect(calls).toEqual(["status", "show"]);
  expect(body).toContain("已记录 2 次 · 有分数 1 · 无效 1");
  expect(body).toContain("执行器初始化超时 · 退出码 130 · 收到暂停请求");
  expect(body).toContain("缺少用量 1 次 · 缺少缓存拆分 1 次");
  expect(body).not.toContain("逐次执行记录");
});

it("distinguishes zero scores, missing usage and measured zero cache in review", async () => {
  const { body, calls } = await render("failed");
  expect(calls).toEqual(["status", "show", "review"]);
  expect(body).toContain("A · 原版 · 0 分 · 答题输入 17（缓存 未知，未缓存 未知） · 输出 5");
  expect(body).toContain("无效 · 执行器初始化超时");
  expect(body).toContain("重试 2 · 修复说明不完整");
  expect(body).toContain("输入 20（缓存 0，未缓存 20） · 输出 1");
  expect(body).not.toMatch(/private-session|NaN|null 分/);
});

it("renders paired delivery, zero variance, partial scores and model use by version", async () => {
  const baseline = { mean: 50, full_rate: 0.5, perfect_trials: 1, scored_trials: 2, pooled_stddev: 70.71,
    all_perfect_cases: 0, all_perfect_rate: 0, all_zero_cases: 0, all_zero_rate: 0 };
  const candidate = { ...baseline, mean: 0, full_rate: 0, perfect_trials: 0, pooled_stddev: 0, all_zero_cases: 1, all_zero_rate: 1 };
  const { body } = await render("failed", {
    diagnostic: {
      planned_cases: 2,
      versions: [{ attempt: 0, complete_cases: 2 }, { attempt: 1, complete_cases: 1 }, { attempt: 2, complete_cases: 0 }],
      comparisons: [
        { attempt: 1, paired_cases: 1, improved: 0, unchanged: 0, regressed: 1, baseline, candidate, full_rate_delta_pp: -50 },
        { attempt: 2, paired_cases: 0, improved: 0, unchanged: 0, regressed: 0, baseline: null, candidate: null },
      ],
      cases: [{ case_id: "A", versions: [
        { attempt: 0, scores: [100, 0], source: "case", statistics: { ...baseline, sample_variance: 5000, sample_stddev: 70.71, precise: true } },
        { attempt: 1, scores: [0, 0], mean_delta: -50, source: "case", statistics: { ...candidate, sample_variance: 0, sample_stddev: 0, precise: true },
          findings: [{ kind: "grader_dispute", label: "Review" }] },
        { attempt: 2, scores: [0], source: "ledger", statistics: null, failures: ["execution_timeout"] },
      ] }],
    },
    holdout: null,
    resources: [{ stage: "propose", attempt: 2, input: 5, output: 1, count: 1, duration_ms: 1500 }],
  });
  expect(body).toContain("V1 · 完整配对 1 / 2 题");
  expect(body).toContain("-50.00 个百分点");
  expect(body).toContain("V2 · 完整配对 0 / 2 题");
  expect(body).toContain("V1 退化 -50.00 分");
  expect(body).toContain("V2 · 整题未确认 · 执行超时");
  expect(body).toContain("V1 生成前诊断 · 评分争议 · Review");
  expect(body).toContain("样本方差5000.000.00—");
  expect(body).toContain("尚无留出结果");
  expect(body).toContain("V2 · 生成模型 1 次");
  expect(body).not.toMatch(/undefined|NaN|Infinity/);
});

it("approves valid proofs with diagnostic-only losses while preserving blockers, expiry and holdout failures", async () => {
  const diagnosticLoss = { split: "diagnostic", case_id: "A", baseline_score: 100, candidate_score: 50 };
  const base = {
    gate: "approved", proof_issued: true, proof_valid: true, can_apply: true,
    holdout: { baseline: { score: 50, case_count: 2 }, candidate: { score: 100, case_count: 2 } },
    regressions: [diagnosticLoss],
  };
  const approved = await render("completed", undefined, base);
  expect(approved.body).toContain("验证通过 · 等待确认");
  expect(approved.body).toContain("诊断 · A　100 → 50");
  expect(approved.body).toContain("应用改动");
  expect(approved.body).not.toContain("保留原版 · 有题目退步");

  const blocked = await render("completed", undefined, { ...base, can_apply: false, blockers: ["exp_p_123456789"] });
  expect(blocked.body).toContain("保留原版 · 存在回退记录或其他验证尚未结束");
  expect(blocked.body).toContain("诊断 · A　100 → 50");

  const expired = await render("completed", undefined, { ...base, proof_valid: false, can_apply: false });
  expect(expired.body).toContain("保留原版 · 验证证明已过期");
  expect(expired.body).toContain("诊断 · A　100 → 50");

  const holdoutLoss = await render("completed", undefined, {
    ...base, gate: "rejected", proof_issued: false, proof_valid: false, can_apply: false,
    regressions: [diagnosticLoss, { split: "holdout", case_id: "B", baseline_score: 100, candidate_score: 50 }],
  });
  expect(holdoutLoss.body).toContain("保留原版 · 有题目退步");
  expect(holdoutLoss.body).toContain("诊断 · A　100 → 50");
  expect(holdoutLoss.body).toContain("留出 · B　100 → 50");

  const holdoutRejected = await render("completed", undefined, {
    ...base, gate: "rejected", proof_issued: false, proof_valid: false, can_apply: false,
  });
  expect(holdoutRejected.body).toContain("保留原版 · 未通过验证");
  expect(holdoutRejected.body).toContain("诊断 · A　100 → 50");
});
