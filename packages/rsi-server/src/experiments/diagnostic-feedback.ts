import type { SideEvalOutput } from "./engine.js";

export interface DiagnosticCheck {
  source: "breakdown" | "ctrf";
  id: string;
  status: "passed" | "failed" | "partial" | "skipped" | "unknown";
  earned?: number;
  possible?: number;
  category?: "mismatch" | "missing" | "timeout" | "format";
}

export interface TrialFeedback {
  quality: "structured" | "text" | "score_only" | "missing" | "conflict";
  checks: DiagnosticCheck[];
  issues: string[];
  detail?: string;
}

export interface TrialEvidence {
  session_id: string;
  score: number;
  tool_calls: unknown;
  verifier_tail?: string;
  last_agent_message?: string;
  feedback?: TrialFeedback;
  omitted_tools?: number;
}

type CaseResult = SideEvalOutput["case_scores"][number];

/** Model input only. Never include the original report, workspace, host paths or action records. */
export function diagnosticText(s: string, limit = 512): string {
  return s
    .replace(/(?:authorization|(?:api[_-]?key|password|access[_-]?token|secret)|reference[_ -]?(?:answer|sql)|gold[_ -]?answer)["']?\s*[:=][^\r\n]*/gi, "[redacted]")
    .replace(/(?:\bbearer\s+\S+|\bsk-[\w-]{8,}|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b\d{3}-\d{2}-\d{4}\b)/gi, "[redacted]")
    .replace(/(?:\/Users|\/home|\/private|\/root)\/[^\s"']+/g, "[path]")
    .trim().slice(0, limit);
}

export function trialFeedback(
  score: number, reason: string | null | undefined, checks: DiagnosticCheck[] = [], issues: string[] = [],
): TrialFeedback {
  const value = reason?.trim() ?? "";
  const numeric = value.length > 0 && Number.isFinite(Number(value));
  const detail = numeric ? "" : diagnosticText(value, 2000);
  const graded = checks.filter(c => c.status !== "unknown" && c.status !== "skipped");
  // We do not know the weights. Only report unmistakable disagreements, never rescore.
  const conflict = graded.length > 0 && (
    (score === 100 && graded.some(c => c.status !== "passed")) ||
    (score === 0 && graded.every(c => c.status === "passed"))
  );
  return {
    quality: conflict ? "conflict" : checks.length ? "structured" : detail ? "text" : numeric ? "score_only" : "missing",
    checks, issues, ...(detail ? { detail } : {}),
  };
}

/** Keep an early exception and the actual verification even when later tool calls are noisy. */
export function selectActions(calls: string[], limit: number): string[] {
  if (calls.length <= limit) return calls;
  const important = calls.flatMap((text, i) =>
    /\b(?:error|exception|failed|failure|verify|assert|validate|check|traceback|mismatch)\b/i.test(text) ? [i] : []);
  const keep = new Set(important.slice(0, Math.floor(limit / 2)));
  for (let i = calls.length - 1; i >= 0 && keep.size < limit; i--) keep.add(i);
  return calls.filter((_, i) => keep.has(i));
}

export function repeatStatistics(scores: readonly number[]) {
  const count = scores.length;
  const mean = count ? scores.reduce((sum, score) => sum + score, 0) / count : null;
  const variance = count > 1 && mean !== null
    ? scores.reduce((sum, score) => sum + (score - mean) ** 2, 0) / (count - 1) : null;
  return { count, mean, sample_variance: variance, sample_stddev: variance === null ? null : Math.sqrt(variance) };
}

export function diagnosticCase(
  item: CaseResult, side: "baseline" | "candidate", evidence = item.harbor_evidence,
) {
  const bySession = new Map<string, TrialEvidence | null>();
  for (const entry of evidence ?? []) {
    // Never pick one of two contradictory records for a single execution.
    bySession.set(entry.session_id, bySession.has(entry.session_id) ? null : entry);
  }
  // Some older summaries only have trial evidence. Never join two trials by position.
  const runs: CaseResult["runs"] = item.runs.length ? item.runs : [...bySession.values()].flatMap(e => e ? [{
    session_id: e.session_id, score: e.score, cost: null, duration_ms: 0,
  }] : []);
  const trials = runs.map((run, index) => {
    const raw = bySession.get(run.session_id);
    const e = raw?.score === run.score ? raw : undefined;
    const issues = raw === null ? ["duplicate_session"] : raw && !e ? ["score_mismatch"] : [];
    const feedback = e?.feedback ?? trialFeedback(run.score, e?.verifier_tail || run.diagnostic?.grader_reason, [], issues);
    if (issues.length) feedback.quality = "conflict";
    const calls = Array.isArray(e?.tool_calls) ? e.tool_calls.filter((c): c is string => typeof c === "string") : [];
    const actions = selectActions(calls, side === "baseline" ? 20 : 5).map(c => diagnosticText(c, side === "baseline" ? 720 : 320));
    const output = e?.last_agent_message ?? run.diagnostic?.final_output;
    const usage = run.target_run?.target_evidence ?? run.diagnostic?.target_evidence ?? [];
    return {
      ref: side + ":" + item.case_id + ":" + (index + 1), score: run.score, duration_ms: run.duration_ms,
      observed_coverage: [...new Set(usage.map(entry => entry.coverage))],
      feedback, actions, omitted_tools: (e?.omitted_tools ?? 0) + calls.length - actions.length,
      ...(output ? { final_output: diagnosticText(output, side === "baseline" ? 1500 : 512) } : {}),
    };
  });
  return {
    case_id: item.case_id, score: item.score, duration_ms: item.duration_ms, tool_calls: item.tool_calls,
    statistics: repeatStatistics(trials.map(t => t.score)), trials,
  };
}
