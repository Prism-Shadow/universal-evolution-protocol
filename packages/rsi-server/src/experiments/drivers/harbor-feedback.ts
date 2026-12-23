import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { trialFeedback, type DiagnosticCheck } from "../diagnostic-feedback.js";

const MAX_REPORT_BYTES = 256 * 1024;
const MAX_CHECKS = 32;
const MAX_LOG_CHARS = 2000;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function breakdown(item: unknown, index: number): DiagnosticCheck | undefined {
  if (!object(item)) return;
  const { name, result, total } = item;
  if (typeof total !== "number" || !Number.isFinite(total) || total <= 0 ||
      typeof result !== "number" || !Number.isFinite(result) || result < 0 || result > total) return;
  // Arbitrary check names can contain private data. Preserve opaque checkpoint numbers only.
  const id = typeof name === "string" && /^(?:grade_)?checkpoint_?\d{1,8}$/i.test(name) ? name : "item_" + (index + 1);
  return { source: "breakdown", id, earned: result, possible: total,
    status: result === total ? "passed" : result === 0 ? "failed" : "partial" };
}

function ctrf(item: unknown, index: number): DiagnosticCheck | undefined {
  if (!object(item)) return;
  const { status, message } = item;
  if (status !== "passed" && status !== "failed" && status !== "skipped" &&
      status !== "pending" && status !== "other") return;
  const check: DiagnosticCheck = {
    source: "ctrf", id: "test_" + (index + 1),
    status: status === "pending" || status === "other" ? "unknown" : status,
  };
  // Never forward the assertion body, reference values, test path, attachments or environment.
  if (status === "failed" && typeof message === "string") {
    if (/time[d ]?out/i.test(message)) check.category = "timeout";
    else if (/missing|not found/i.test(message)) check.category = "missing";
    else if (/format|parse|syntax/i.test(message)) check.category = "format";
    else if (/mismatch|differ|expected/i.test(message)) check.category = "mismatch";
  }
  return check;
}

/** A persisted job summary may be from another version. Restore only known report fields. */
export function storedHarborFeedback(score: number, value: unknown, tail: unknown) {
  if (value === undefined) return;
  const fallback = typeof tail === "string" ? tail : "";
  if (!object(value) || !Array.isArray(value.checks) || !Array.isArray(value.issues)) {
    return trialFeedback(score, fallback, [], ["invalid_summary"]);
  }
  const checks: DiagnosticCheck[] = [];
  const issues = value.issues.filter((s): s is string => typeof s === "string" &&
    /^(?:unsafe_directory|(?:breakdown\.json|ctrf\.json|evaluation\.log|test-stdout\.txt|checks|logs):(?:oversize|invalid|unreadable|truncated))$/.test(s));
  for (const [i, row] of value.checks.slice(0, MAX_CHECKS).entries()) {
    if (!object(row)) { issues.push("invalid_summary"); continue; }
    const check = row.source === "breakdown"
      ? breakdown({ name: row.id, result: row.earned, total: row.possible }, i)
      : row.source === "ctrf" ? ctrf({ status: row.status === "unknown" ? "other" : row.status }, i) : undefined;
    if (!check) { issues.push("invalid_summary"); continue; }
    if (typeof row.id === "string" && (check.source === "ctrf" ? /^test_\d{1,8}$/ : /^item_\d{1,8}$/).test(row.id)) {
      check.id = row.id;
    }
    if (row.category === "timeout" || row.category === "mismatch" || row.category === "missing" || row.category === "format") {
      check.category = row.category;
    }
    checks.push(check);
  }
  if (value.checks.length > MAX_CHECKS) issues.push("checks:truncated");
  const log = typeof value.detail === "string" ? value.detail : fallback;
  const result = trialFeedback(score, log, checks, [...new Set(issues)]);
  if (value.quality === "score_only" && result.quality === "missing") result.quality = "score_only";
  return result;
}

/** Optional diagnostic sidecars. Failure to read them must not invalidate or change a reward. */
export async function readHarborFeedback(trialDir: string, score: number) {
  const dir = path.join(trialDir, "verifier");
  const issues = new Set<string>();
  const checks: DiagnosticCheck[] = [];
  const reportDir = await lstat(dir).catch(() => null);
  if (!reportDir?.isDirectory()) return trialFeedback(score, "", [], reportDir ? ["unsafe_directory"] : []);

  async function read(file: string, tail = false) {
    let handle;
    try {
      // O_NOFOLLOW is unavailable on Windows. Refuse links before opening and check
      // the opened file's identity before consuming any verifier content.
      const target = path.join(dir, file);
      const entry = await lstat(target);
      if (!entry.isFile() || entry.nlink !== 1) throw new Error("Unsafe feedback file");
      handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || entry.dev !== stat.dev || entry.ino !== stat.ino) {
        throw new Error("Feedback file changed during open");
      }
      const limit = tail ? MAX_LOG_CHARS * 4 : MAX_REPORT_BYTES;
      if (stat.size > limit && !tail) {
        issues.add(file + ":oversize");
        return;
      }
      const buffer = Buffer.alloc(Math.min(stat.size, limit));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, stat.size - buffer.length);
      const raw = buffer.toString("utf8", 0, bytesRead);
      if (tail && (stat.size > limit || raw.length > MAX_LOG_CHARS)) issues.add(file + ":truncated");
      return tail ? raw.slice(-MAX_LOG_CHARS).trim() : raw;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") issues.add(file + ":unreadable");
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  for (const file of ["breakdown.json", "ctrf.json"]) {
    const raw = await read(file);
    if (raw === undefined) continue;
    try {
      const data: unknown = JSON.parse(raw);
      const rows = file === "breakdown.json" ? data :
        object(data) && object(data.results) ? data.results.tests : undefined;
      if (!Array.isArray(rows) || !rows.length) throw new Error("Missing checks");
      const parse = file === "breakdown.json" ? breakdown : ctrf;
      for (const [i, row] of rows.entries()) {
        const check = parse(row, i);
        if (check) checks.push(check);
        else issues.add(file + ":invalid");
      }
    } catch {
      issues.add(file + ":invalid");
    }
  }
  if (checks.length > MAX_CHECKS) {
    issues.add("checks:truncated");
    const priority = (c: DiagnosticCheck) => Number(c.status === "failed" || c.status === "partial");
    checks.sort((a, b) => priority(b) - priority(a));
  }
  const logs = [await read("test-stdout.txt", true), await read("evaluation.log", true)]
    .filter((s): s is string => !!s);
  const messages = [...new Set(logs.filter(s => !Number.isFinite(Number(s))))];
  if (messages.join("\n").length > MAX_LOG_CHARS) issues.add("logs:truncated");
  const detail = messages.length ? messages.map(s => s.slice(-Math.floor(MAX_LOG_CHARS / messages.length))).join("\n") : logs[0];
  return trialFeedback(score, detail, checks.slice(0, MAX_CHECKS), [...issues]);
}
