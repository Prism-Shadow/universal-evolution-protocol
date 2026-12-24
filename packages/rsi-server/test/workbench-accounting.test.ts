import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const app = readFileSync(new URL("../workbench/app.js", import.meta.url), "utf8");

class Element {
  tag = "";
  id = "";
  value = "";
  checked = false;
  disabled = false;
  hidden = false;
  open = false;
  ariaLabel = "";
  textContent = "";
  onclick?: () => unknown;
  onchange?: () => unknown;
  oninput?: () => unknown;
  onclose?: () => unknown;
  children: Element[] = [];
  constructor(tag = "", text = "", value = "") {
    this.tag = tag;
    this.textContent = text;
    this.value = value;
  }
  append(...items: Array<Element | string>) {
    for (const item of items) {
      if (item instanceof Element) {
        this.children.push(item);
        this.textContent += item.textContent;
      } else {
        this.textContent += String(item);
      }
    }
  }
  replaceChildren(...items: Array<Element | string>) {
    this.children = [];
    this.textContent = "";
    this.append(...items);
  }
  setAttribute() {}
  scrollIntoView() {}
  showModal() { this.open = true; }
  close() { this.open = false; this.onclose?.(); }
  select() {}
  find(predicate: (el: Element) => boolean): Element | undefined {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const found = child.find(predicate);
      if (found) return found;
    }
    return undefined;
  }
  findAll(predicate: (el: Element) => boolean, out: Element[] = []): Element[] {
    if (predicate(this)) out.push(this);
    for (const child of this.children) child.findAll(predicate, out);
    return out;
  }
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
    document: { hidden: true, addEventListener() {}, createElement: (tag: string) => new Element(tag),
      getElementById: (id: string) => elements[id] ??= new Element("div") },
    Option: class extends Element { constructor(text = "", value = "") { super("option", text, value); } },
    location: { hash: "" }, history: { replaceState() {} }, window: { addEventListener() {} },
    sessionStorage: { getItem: () => "exp", setItem() {}, removeItem() {} }, DOMException, AbortSignal, setTimeout() {},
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
  expect(body).toContain("尚无测试集结果");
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
  expect(approved.body).toContain("训练集 · A　100 → 50");
  expect(approved.body).toContain("应用改动");
  expect(approved.body).not.toContain("保留原版 · 有题目退步");

  const blocked = await render("completed", undefined, { ...base, can_apply: false, blockers: ["exp_p_123456789"] });
  expect(blocked.body).toContain("保留原版 · 存在回退记录或其他验证尚未结束");
  expect(blocked.body).toContain("训练集 · A　100 → 50");

  const expired = await render("completed", undefined, { ...base, proof_valid: false, can_apply: false });
  expect(expired.body).toContain("保留原版 · 验证证明已过期");
  expect(expired.body).toContain("训练集 · A　100 → 50");

  const holdoutLoss = await render("completed", undefined, {
    ...base, gate: "rejected", proof_issued: false, proof_valid: false, can_apply: false,
    regressions: [diagnosticLoss, { split: "holdout", case_id: "B", baseline_score: 100, candidate_score: 50 }],
  });
  expect(holdoutLoss.body).toContain("保留原版 · 有题目退步");
  expect(holdoutLoss.body).toContain("训练集 · A　100 → 50");
  expect(holdoutLoss.body).toContain("测试集 · B　100 → 50");

  const holdoutRejected = await render("completed", undefined, {
    ...base, gate: "rejected", proof_issued: false, proof_valid: false, can_apply: false,
  });
  expect(holdoutRejected.body).toContain("保留原版 · 未通过验证");
  expect(holdoutRejected.body).toContain("训练集 · A　100 → 50");
});

it("selects recommended optimizer, preserves manual choice, shows algorithm in preview and report, and omits it on comparison or draft", async () => {
  const elements: Record<string, Element> = {};
  const requests: Array<{ action: string; body: Record<string, unknown> }> = [];
  const target = { scope: "project_scope", target_id: "skill:helper", path: ".agents/skills/helper/SKILL.md", version: { generation: 1, digest: "abcdef123" } };
  let catalogAlgorithms = [
    { name: "default", display_name: "default", version: "1", recommended: false, stages: { auto: true } },
    { name: "gepa", display_name: "GEPA", version: "1", recommended: false, stages: { auto: true } },
    { name: "skillopt", display_name: "SkillOpt", version: "1", recommended: true, stages: { auto: true } },
    { name: "uepopt", display_name: "UEPOpt", version: "1", recommended: false, stages: { auto: true } },
    { name: "broken", display_name: "BrokenOpt", version: "1", recommended: false, stages: { auto: false } },
  ];
  let planMode = "evolve";
  let planCanStart = true;
  let planReason: string | null = null;

  await runInNewContext("(async () => {\n" + app + "\n})()", {
    document: {
      hidden: true,
      addEventListener() {},
      createElement: (tag: string) => new Element(tag),
      getElementById: (id: string) => elements.app?.find(el => el.id === id) ?? (elements[id] ??= new Element("div")),
    },
    Option: class extends Element { constructor(text = "", value = "") { super("option", text, value); } },
    location: { hash: "" }, history: { replaceState() {} }, window: { addEventListener() {} },
    sessionStorage: { getItem: (k: string) => k === "access" ? "token" : null, setItem() {}, removeItem() {} }, DOMException, AbortSignal, setTimeout() {},
    fetch: async (url: string, init?: { body?: string }) => {
      const action = url.split("/").at(-1)!;
      const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : {};
      requests.push({ action, body });
      if (action === "status") return { ok: true, json: async () => ({ permissions: ["project:preview", "project:run"], experiments: [] }) };
      if (action === "catalog") {
        return {
          ok: true,
          json: async () => ({
            project: "demo", cwd: ".", permissions: ["project:preview", "project:run"],
            targets: [target], sessions: [], has_more: false,
            benchmarks: [{ id: "suite", diagnostic: 4, holdout: 4 }],
            diagnostic_policy: "auto",
            experiment_algorithms: catalogAlgorithms,
          }),
        };
      }
      if (action === "plan") {
        const algo = typeof body.algorithm === "string" ? body.algorithm : null;
        return {
          ok: true,
          json: async () => ({
            plan_id: "plan_" + (algo ?? "none") + "_" + (body.candidate ? "cmp" : "ev"),
            mode: body.candidate ? "comparison" : planMode,
            algorithm: body.candidate || planMode === "draft" ? null : (algo ?? "skillopt"),
            algorithm_version: body.candidate || planMode === "draft" ? null : "1",
            target, before: "# Skill\n", candidate: body.candidate,
            excerpts: [], runtime: { runner: "harbor", provider: "openai", model_id: "gpt-5" },
            can_start: planCanStart, reason: planReason,
            benchmark_id: body.benchmark_id ?? "suite", diagnostic: 4, holdout: 4,
            runs_per_case: body.runs_per_case ?? 2, max_trials: 16, retry_trials: 4,
            diagnostic_policy: "auto", max_model_retries: 4,
          }),
        };
      }
      if (action === "start") {
        const algo = typeof body.algorithm === "string" ? body.algorithm : "skillopt";
        return {
          ok: true,
          json: async () => ({
            status: "completed", exp_id: "exp_1", run_id: "run_1", benchmark_id: "suite",
            mode: body.candidate ? "comparison" : "evolve",
            algorithm: body.candidate ? null : algo,
            algorithm_version: body.candidate ? null : "1",
            target, runtime: { runner: "harbor", provider: "openai", model_id: "gpt-5" },
            completed: 16, max_trials: 16, runs_per_case: 2,
            blockers: [], regressions: [], reasons: [], diagnostic: {}, holdout: {},
          }),
        };
      }
      if (action === "show" || action === "review") {
        return {
          ok: true,
          json: async () => ({
            status: "completed", exp_id: "exp_1", run_id: "run_1", benchmark_id: "suite",
            mode: "evolve", algorithm: "gepa", algorithm_version: "1",
            target, runtime: { runner: "harbor", provider: "openai", model_id: "gpt-5" },
            completed: 16, max_trials: 16, runs_per_case: 2,
            blockers: [], regressions: [], reasons: [], diagnostic: {}, holdout: {},
          }),
        };
      }
      return { ok: true, json: async () => ({}) };
    },
  });

  const root = elements.app!;
  expect(root.textContent).toContain("suite · 训练集 4 / 测试集 4");
  const algoSelect = () => root.find(el => el.tag === "select" && el.ariaLabel === "优化算法");
  expect(algoSelect()?.value).toBe("skillopt");
  const optionValues = algoSelect()!.children.map(c => c.value);
  expect(optionValues[0]).toBe("skillopt");
  expect(optionValues).not.toContain("default");
  expect(algoSelect()!.children[0]!.textContent).toContain("SkillOpt (skillopt) · v1 · 推荐");

  algoSelect()!.value = "broken";
  algoSelect()!.onchange?.();
  expect(algoSelect()?.value).toBe("broken");
  expect(root.textContent).toContain("所选优化器缺少自动执行所需的阶段");
  const prepareBtn = () => root.find(el => el.id === "prepare")!;
  await prepareBtn().onclick?.();
  expect(elements.notice?.textContent).toContain("所选优化器不可用");

  algoSelect()!.value = "gepa";
  algoSelect()!.onchange?.();
  expect(algoSelect()?.value).toBe("gepa");
  await elements.refresh!.onclick?.();
  expect(algoSelect()?.value).toBe("gepa");

  await prepareBtn().onclick?.();
  expect(requests.at(-1)).toEqual({
    action: "plan",
    body: expect.objectContaining({ algorithm: "gepa", benchmark_id: "suite" }),
  });
  expect(root.textContent).toContain("训练集 4 · 测试集 4");
  expect(root.textContent).toContain("优化器 GEPA (gepa) · v1");

  const backBtn = root.find(el => el.tag === "button" && el.textContent === "修改选择")!;
  await backBtn.onclick?.();
  expect(algoSelect()?.value).toBe("gepa");
  const cmpCheck = root.find(el => el.tag === "label" && el.textContent.includes("固定版本复验"))!.find(el => el.tag === "input")!;
  cmpCheck.checked = true;
  cmpCheck.onchange?.();
  expect(algoSelect()).toBeUndefined();
  const candidateArea = root.find(el => el.tag === "textarea" && el.ariaLabel === "候选 SKILL.md")!;
  candidateArea.value = "---\nname: helper\n---\nFixed\n";
  candidateArea.oninput?.();
  await prepareBtn().onclick?.();
  expect(requests.at(-1)?.action).toBe("plan");
  expect(requests.at(-1)?.body).not.toHaveProperty("algorithm");
  expect(root.textContent).not.toContain("优化器 GEPA");

  await root.find(el => el.tag === "button" && el.textContent === "修改选择")!.onclick?.();
  const cmpCheck2 = root.find(el => el.tag === "label" && el.textContent.includes("固定版本复验"))!.find(el => el.tag === "input")!;
  cmpCheck2.checked = false;
  cmpCheck2.onchange?.();
  expect(algoSelect()?.value).toBe("gepa");
  const benchSelect = root.find(el => el.tag === "select" && el.ariaLabel === "验证题集")!;
  benchSelect.value = "";
  benchSelect.onchange?.();
  expect(algoSelect()).toBeUndefined();
  planMode = "draft";
  planCanStart = false;
  planReason = "missing_checks";
  await prepareBtn().onclick?.();
  expect(requests.at(-1)?.action).toBe("plan");
  expect(requests.at(-1)?.body).not.toHaveProperty("algorithm");
  expect(root.textContent).toContain("缺少训练集或独立测试集");
  await root.find(el => el.tag === "button" && el.textContent === "获取草案指令")!.onclick?.();
  expect(elements.modal?.find(el => el.tag === "textarea")?.value).not.toContain("algorithm");

  catalogAlgorithms = [
    { name: "default", display_name: "default", version: "ext-2", recommended: true, stages: { auto: true } },
    { name: "gepa", display_name: "GEPA", version: "1", recommended: false, stages: { auto: true } },
  ];
  planMode = "evolve";
  planCanStart = true;
  planReason = null;
  await root.find(el => el.tag === "button" && el.textContent === "修改选择")!.onclick?.();
  const benchSelect2 = root.find(el => el.tag === "select" && el.ariaLabel === "验证题集")!;
  benchSelect2.value = "suite";
  benchSelect2.onchange?.();
  await elements.refresh!.onclick?.();
  expect(algoSelect()!.children.map(c => c.value)).toEqual(["default", "gepa"]);
  expect(algoSelect()!.children[0]!.textContent).toContain("default · vext-2 · 推荐");
  expect(algoSelect()?.value).toBe("gepa");
  await prepareBtn().onclick?.();
  const startBtn = root.find(el => el.tag === "button" && el.textContent === "确认并开始验证")!;
  await startBtn.onclick?.();
  expect(requests.some(r => r.action === "start" && r.body.algorithm === "gepa")).toBe(true);
  expect(root.textContent).toContain("优化器 · GEPA (gepa) · v1");
  expect(root.textContent).toContain("训练集 · 原版 → 候选");
  expect(root.textContent).toContain("测试集 · 原版 → 候选");
});
