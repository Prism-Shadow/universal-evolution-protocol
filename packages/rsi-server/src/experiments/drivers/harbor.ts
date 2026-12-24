import {
  assistantText,
  emptyTokenCounts,
  sessionMeta,
  taskBegin,
  taskEnd,
  thinkingMessage,
  tokenUsage,
  toolCall,
  toolCallOutput,
  userText,
  type AmspRecord,
  type TokenCounts,
} from "@prismshadow/amsp/records";
import {
  computeSessionContentSha256,
  computeSessionMetadataSha256,
  RsiError,
  validateAndDecodeSkillBundle,
  type ProofDataCoverage,
  type SkillBundle,
  type SnapshotHeader,
  type TracesPushPayload,
  type VisibilityGap,
  type VisibilityMap,
} from "@prismshadow/rsi-protocol";
import { createHash, randomUUID } from "node:crypto";
import { assertTaskDigests } from "../../project/checks.js";
import { evaluationPlan } from "../../project/evaluation.js";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BenchmarkStore } from "../../benchmarks/store.js";
import type { AdapterClient } from "../../client/adapter-client.js";
import type { RsiIngestService } from "../../service/ingest.js";
import type { RsiSourceRow } from "../../store/types.js";
import type { DiagnosticCluster, EvaluationContext, ExperimentDrivers, SideEvalOutput } from "../engine.js";
import { selectActions, type TrialFeedback } from "../diagnostic-feedback.js";
import { readHarborFeedback } from "./harbor-feedback.js";
import { harborTargetRun, type RecordedToolAction } from "./harbor-evidence.js";
import { TrialError, type TrialFailure } from "../../project/trial-ledger.js";
import { usage } from "../usage.js";
import { resolveEvalConcurrency } from "../verification.js";
import { ModelReplyError, recordedModelJson, type ExperimentModelClient } from "../model/client.js";
import { collectDiagnosticCases } from "./builtin-algorithms.js";
import { diagnosisPrompt, summarizeDiagnoseInput } from "./reference.js";
import { attributionReader } from "../diagnostic-attribution.js";
import { withHarborHome, type HarborProfile } from "./harbor-profile.js";

const POLL_INTERVAL_MS = 1_000;
const MAX_AGENT_MSG_CHARS = 1_500;

export interface HarborJobTaskEntry {
  path: string;
}

export interface HarborJobConfig {
  schema_version: 1;
  job_name: string;
  jobs_dir: string;
  n_attempts: number;
  n_concurrent_trials: number;
  quiet: boolean;
  environment: {
    type: "docker";
    force_build: boolean;
    delete: boolean;
  };
  agents: Array<{
    name: string;
    model_name: string;
    skills?: string[];
    kwargs: Record<string, unknown>;
  }>;
  tasks: HarborJobTaskEntry[];
}

export interface HarborJobRunInput {
  configPath: string;
  jobDir: string;
  config: HarborJobConfig;
  harborBin: string;
  onPoll?: () => Promise<void>;
}

export interface HarborJobRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface HarborTrialSummary {
  case_id: string;
  task_id: string;
  trial_dir: string;
  session_id: string;
  score: number;
  duration_ms: number;
  cost_usd: number | null;
  input_tokens: number;
  output_tokens: number;
  cache_tokens: number;
  verifier_tail: string;
  feedback?: TrialFeedback;
  omitted_tools?: number;
  last_agent_message: string;
  tool_calls: string[];
  target_run?: SideEvalOutput["case_scores"][number]["runs"][number]["target_run"];
}

export interface HarborDriverDeps {
  dataDir: string;
  profile?: HarborProfile;
  benchmarks: Pick<BenchmarkStore, "getCaseDetail" | "readHarborConfig">;
  adapterClient: Pick<AdapterClient, "pullSkills">;
  model: ExperimentModelClient;
  ingest?: Pick<RsiIngestService, "ingestPush">;
  now?: () => Date;
  fallback?: Partial<ExperimentDrivers>;
  harborBin?: string;
  concurrency?: number;
  runHarborJob?: (input: HarborJobRunInput) => Promise<HarborJobRunResult>;
}

interface AtifToolCall {
  tool_call_id?: string;
  function_name?: string;
  arguments?: unknown;
}

interface AtifObservationResult {
  source_call_id?: string;
  content?: unknown;
}

interface AtifStep {
  step_id?: number;
  timestamp?: string;
  source?: string;
  message?: unknown;
  reasoning_content?: unknown;
  tool_calls?: AtifToolCall[];
  observation?: {
    results?: AtifObservationResult[];
  };
}

interface AtifTrajectory {
  schema_version?: string;
  session_id?: string;
  agent?: {
    name?: string;
    version?: string;
    model_name?: string;
    extra?: { cwd?: string };
  };
  steps?: AtifStep[];
}

interface TrialResultJson {
  reward_valid?: boolean;
  started_at?: string;
  finished_at?: string | null;
  agent_result?: {
    n_input_tokens?: number | null;
    n_cache_tokens?: number | null;
    n_output_tokens?: number | null;
    cost_usd?: number | null;
  } | null;
  verifier_result?: {
    rewards?: Record<string, unknown> | null;
  } | null;
  exception_info?: {
    exception_type?: string;
    exception_message?: string;
  } | null;
}

function evalCoverage(sessions: number): ProofDataCoverage {
  const available = { available: sessions, partial: 0, unavailable: 0, unknown: 0 };
  const unknown = { available: 0, partial: 0, unavailable: 0, unknown: sessions };
  return {
    sessions,
    excluded_sessions: 0,
    domains: {
      messages: available,
      tool_calls: available,
      skill_usage: unknown,
      subagents: unknown,
      raw_log: unknown,
    },
  };
}

function scaleRewardTo100(raw: number) {
  const scaled = raw <= 1 ? raw * 100 : raw;
  return { score: Math.min(100, Math.max(0, Math.round(scaled * 100) / 100)), unrounded_score: scaled };
}

function harborReasoningEffort(thinking: string): string {
  const norm = thinking.trim().toLowerCase();
  if (norm === "low" || norm === "medium" || norm === "high" || norm === "xhigh") {
    return norm;
  }
  return "low";
}

function resolveConcurrency(
  explicit?: number,
  ctx?: Parameters<ExperimentDrivers["evaluateSide"]>[0],
  parallelHoldout = false,
): { total: number; perSide: number } {
  const total = resolveEvalConcurrency(ctx, explicit);
  if (!parallelHoldout) return { total, perSide: total };
  if (total <= 1) return { total: 1, perSide: 1 };
  const perSide = ctx?.side === "baseline" ? Math.ceil(total / 2) : Math.floor(total / 2);
  return { total, perSide: Math.max(1, perSide) };
}

async function defaultRunHarborJob(
  input: HarborJobRunInput,
  env?: NodeJS.ProcessEnv,
  cwd?: string,
): Promise<HarborJobRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(input.harborBin, ["run", "-c", input.configPath, "-q"], {
      env,
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 64 * 1024) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8");
    });

    let polling: Promise<void> | undefined;
    let pollError: unknown;
    const timer = input.onPoll && setInterval(() => {
      if (polling || pollError) return;
      polling = input.onPoll!().catch(error => { pollError = error; }).finally(() => { polling = undefined; });
    }, POLL_INTERVAL_MS);

    child.on("error", (err) => {
      if (timer !== undefined) clearInterval(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      if (timer !== undefined) clearInterval(timer);
      // No late checkpoint may race the final directory scan or a paused run.
      void Promise.resolve(polling).then(() => {
        if (pollError) reject(pollError);
        else resolve({ exitCode: code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1), stdout, stderr });
      }, reject);
    });
  });
}

async function safeReadJson<T>(filePath: string): Promise<T | null> {
  if (!existsSync(filePath)) return null;
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function normalizePathKey(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function nonEmptyStr(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function hasSeededBaseline(ctx: EvaluationContext): boolean {
  const st = ctx.experiment.state as { seeded_skill_bundle?: unknown } | undefined;
  return Boolean(st?.seeded_skill_bundle);
}

function canPullBaseline(ctx: EvaluationContext): boolean {
  const allowPull =
    ctx.source.connectionModes.includes("pull") && ctx.source.endpointUrl !== null;
  if (ctx.experiment.evalEnvironment !== "platform_mirror" && !allowPull && !hasSeededBaseline(ctx)) {
    throw new RsiError(
      "unsupported_capability",
      "A push-only source cannot run target_harness evaluation; use platform_mirror.",
      { phase: "eval" },
    );
  }
  return allowPull;
}

async function resolveSkillForSide(
  deps: HarborDriverDeps,
  ctx: Parameters<ExperimentDrivers["evaluateSide"]>[0],
): Promise<{ bundle: SkillBundle | null; version: string }> {
  if (evaluationPlan(ctx.experiment, ctx.round) || ctx.side === "candidate") {
    const bundle = ctx.skillBundle ?? null;
    return { bundle, version: bundle?.content_sha256 ?? "absent" };
  }
  const allowPull = canPullBaseline(ctx);
  if (ctx.splitName === "holdout" || ctx.skillBundle !== null) {
    return { bundle: ctx.skillBundle, version: ctx.skillBundle?.content_sha256 ?? "absent" };
  }
  if (!allowPull) {
    return { bundle: null, version: "absent" };
  }
  try {
    const pulled = await deps.adapterClient.pullSkills(ctx.source, {
      ...(ctx.source.agentId !== null ? { agent_id: ctx.source.agentId } : {}),
      names: [ctx.experiment.skillName],
    });
    const found = pulled.skills.find((s) => s.name === ctx.experiment.skillName) ?? null;
    return { bundle: found, version: found?.content_sha256 ?? "absent" };
  } catch (err) {
    if (err instanceof RsiError && String(err.code) === "skill_not_found") {
      return { bundle: null, version: "absent" };
    }
    throw err;
  }
}

async function writeSkillDir(root: string, bundle: SkillBundle): Promise<string> {
  const decoded = validateAndDecodeSkillBundle(bundle);
  if (!decoded.ok) {
    throw new RsiError(
      "skill_invalid_format",
      `Candidate Skill bundle is invalid: ${decoded.reason}.`,
      { phase: "eval" },
    );
  }
  const skillDir = path.join(root, "skills", decoded.name);
  await mkdir(skillDir, { recursive: true });
  for (const file of decoded.files) {
    const relSegments = file.rel_path.split("/");
    const abs = path.resolve(skillDir, ...relSegments);
    const rel = path.relative(skillDir, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new RsiError("invalid_request", `Skill path escapes skill directory: ${file.rel_path}`, {
        phase: "eval",
      });
    }
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, file.bytes, { mode: 0o644 });
  }
  return skillDir;
}

async function listTrialDirs(jobDir: string): Promise<string[]> {
  if (!existsSync(jobDir)) return [];
  const entries = await readdir(jobDir, { withFileTypes: true }).catch(() => []);
  const dirs: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const abs = path.join(jobDir, entry.name);
    if (existsSync(path.join(abs, "config.json"))) {
      dirs.push(abs);
    }
  }
  return dirs.sort();
}

async function readTrialTaskPath(trialDir: string): Promise<string | null> {
  const parsed = await safeReadJson<{ task?: { path?: unknown } }>(
    path.join(trialDir, "config.json"),
  );
  return typeof parsed?.task?.path === "string" ? normalizePathKey(parsed.task.path) : null;
}

function exceptionFailure(result: TrialResultJson | null): TrialFailure | undefined {
  const info = result?.exception_info;
  if (info == null) return;
  const type = info.exception_type ?? "";
  if (/AgentSetupTimeout/i.test(type)) return "agent_setup_timeout";
  if (/AgentSetup|EnvironmentStart/i.test(type)) return "agent_setup_failed";
  if (/Verif|Reward|Grading/i.test(type)) return "grading_failed";
  if (/Timeout/i.test(type)) return "execution_timeout";
  return "execution_failed";
}

async function readTrialReward(trialDir: string, resultJson: TrialResultJson | null) {
  if (!nonEmptyStr(resultJson?.finished_at) || resultJson?.exception_info != null) return null;
  // Older Harbor versions omit the flag. An invalid reward may still have a numeric file.
  if (resultJson?.reward_valid !== undefined && resultJson.reward_valid !== true) return null;
  const rewardPath = path.join(trialDir, "verifier", "reward.txt");
  if (existsSync(rewardPath)) {
    const raw = (await readFile(rewardPath, "utf8").catch(() => "")).trim();
    if (raw !== "") {
      const n = Number(raw);
      if (Number.isFinite(n)) return scaleRewardTo100(n);
    }
  }
  const jsonReward = resultJson?.verifier_result?.rewards?.reward;
  if (typeof jsonReward === "number" && Number.isFinite(jsonReward)) {
    return scaleRewardTo100(jsonReward);
  }
  return null;
}

async function findRolloutFiles(rootDir: string): Promise<string[]> {
  if (!existsSync(rootDir)) return [];
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        found.push(abs);
      }
    }
  };
  await walk(rootDir);
  return found.sort();
}

function computeDurationMs(resultJson: TrialResultJson | null): number {
  if (!resultJson?.started_at || !resultJson.finished_at) return 0;
  const start = Date.parse(resultJson.started_at);
  const end = Date.parse(resultJson.finished_at);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 0;
  return end - start;
}

function asString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  return JSON.stringify(value);
}

function formatToolCallSummary(fnName: string, rawArgs: unknown, rawObs: unknown): string {
  let argText = "";
  if (typeof rawArgs === "object" && rawArgs !== null && "cmd" in rawArgs) {
    const cmdVal = (rawArgs as { cmd?: unknown }).cmd;
    argText = typeof cmdVal === "string" ? cmdVal.trim() : asString(rawArgs).trim();
  } else {
    argText = asString(rawArgs).trim();
  }
  const clippedArg = argText.length > 350 ? `${argText.slice(0, 350)}...` : argText;
  const obsText = asString(rawObs).trim();
  const clippedObs = obsText.length > 350 ? `${obsText.slice(0, 350)}...` : obsText;
  if (clippedArg === "" && clippedObs === "") return fnName;
  if (clippedObs === "") return `${fnName}: ${clippedArg}`;
  return `${fnName}: ${clippedArg} => ${clippedObs}`;
}

function stampRecord<T extends AmspRecord>(record: T, timestamp: string): T {
  return { ...record, timestamp };
}

function buildAmspRecordsFromTrial(args: {
  sessionId: string;
  provider: string;
  modelId: string;
  workspace: string;
  startedAt: string;
  trajectory: AtifTrajectory | null;
  verifierTail: string;
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
}): {
  records: AmspRecord[];
  toolCalls: string[];
  lastAgentMessage: string;
  actions: RecordedToolAction[];
} {
  const records: AmspRecord[] = [
    stampRecord(
      sessionMeta({
        session_id: args.sessionId,
        provider: args.provider,
        model_id: args.modelId,
        model_context_window: "unknown",
        system_prompt: "",
        agent_state: "",
        workspace: args.workspace,
        source: "cli",
      }),
      args.startedAt,
    ),
    stampRecord(taskBegin(), args.startedAt),
  ];

  const toolCalls: string[] = [];
  const actions: RecordedToolAction[] = [];
  let lastAgentMessage = "";
  const steps = args.trajectory?.steps ?? [];

  for (const step of steps) {
    const ts =
      typeof step.timestamp === "string" && !Number.isNaN(Date.parse(step.timestamp))
        ? step.timestamp
        : args.startedAt;
    if (step.source === "user") {
      const msg = asString(step.message).trim();
      if (msg !== "") records.push(stampRecord(userText(msg), ts));
    } else if (step.source === "agent") {
      const reasoning = asString(step.reasoning_content).trim();
      if (reasoning !== "") {
        records.push(stampRecord(thinkingMessage(reasoning), ts));
      }
      const msg = asString(step.message).trim();
      if (msg !== "") {
        lastAgentMessage = msg.slice(-MAX_AGENT_MSG_CHARS);
        records.push(stampRecord(assistantText(msg), ts));
      }
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      const obsResults = Array.isArray(step.observation?.results)
        ? step.observation.results
        : [];
      for (let i = 0; i < calls.length; i += 1) {
        const call = calls[i]!;
        const callId = call.tool_call_id ?? `call_${step.step_id ?? 0}_${i}`;
        const fnName = call.function_name ?? "tool";
        records.push(
          stampRecord(
            toolCall({
              name: fnName,
              arguments: asString(call.arguments),
              toolCallId: callId,
            }),
            ts,
          ),
        );
        const matched = obsResults.filter(r => r.source_call_id === callId);
        const obs = matched[0] ?? obsResults[i];
        if (call.tool_call_id && matched.length === 1) {
          actions.push({ callId, name: fnName, args: call.arguments, output: matched[0]!.content,
            recordIndex: records.length - 1 });
        }
        toolCalls.push(formatToolCallSummary(fnName, call.arguments, obs?.content));
        if (obs !== undefined) {
          records.push(
            stampRecord(
              toolCallOutput({
                output: asString(obs.content),
                toolCallId: callId,
                status: "completed",
              }),
              ts,
            ),
          );
        }
      }
    }
  }

  if (args.verifierTail !== "") {
    records.push(
      stampRecord(
        toolCall({
          name: "harbor.verifier",
          arguments: "tests/test.sh",
          toolCallId: "harbor_verifier",
        }),
        args.startedAt,
      ),
      stampRecord(
        toolCallOutput({
          output: args.verifierTail,
          toolCallId: "harbor_verifier",
          status: "completed",
        }),
        args.startedAt,
      ),
    );
  }

  const totalCounts: TokenCounts = {
    ...emptyTokenCounts(),
    cache_read: args.cacheTokens,
    output: args.outputTokens,
    total: args.inputTokens + args.outputTokens,
  };
  records.push(stampRecord(tokenUsage(totalCounts, totalCounts), args.startedAt));
  records.push(stampRecord(taskEnd(), args.startedAt));

  return { records, toolCalls, lastAgentMessage, actions };
}

async function ingestTrialSession(args: {
  ingest: Pick<RsiIngestService, "ingestPush">;
  source: RsiSourceRow;
  sessionId: string;
  startedAt: string;
  endedAt: string;
  workspace: string;
  records: AmspRecord[];
  activeSkill?: string;
  rawPaths: string[];
}): Promise<void> {
  const visibility: VisibilityMap = {
    messages: "available",
    tool_calls: "available",
    skill_usage: args.activeSkill !== undefined ? "available" : "unknown",
    subagents: "unknown",
    raw_log: args.rawPaths.length > 0 ? "available" : "unavailable",
  };
  const gaps: VisibilityGap[] = [
    { domain: "subagents", reason: "not_captured" },
  ];
  if (args.activeSkill === undefined) {
    gaps.push({ domain: "skill_usage", reason: "not_captured" });
  }
  if (args.rawPaths.length === 0) {
    gaps.push({ domain: "raw_log", reason: "not_captured" });
  }

  const contentSha = computeSessionContentSha256(args.records);
  const baseHeader: SnapshotHeader = {
    session_id: args.sessionId,
    source_id: args.source.sourceId,
    harness_type: args.source.harnessType,
    normalization: "normalized",
    workspace: args.workspace,
    started_at: args.startedAt,
    started_at_source: args.startedAt,
    updated_at: args.endedAt,
    ended_at: args.endedAt,
    status: "completed",
    revision: 1,
    content_sha256: contentSha,
    metadata_sha256: "0".repeat(64),
    ...(args.activeSkill !== undefined ? { active_skills: [args.activeSkill] } : {}),
    visibility,
    gaps,
    ...(args.rawPaths.length > 0 ? { raw_path: args.rawPaths } : {}),
  };
  const metadataSha = computeSessionMetadataSha256(baseHeader);
  const payload: TracesPushPayload = {
    mode: "snapshot",
    source_id: args.source.sourceId,
    snapshot: {
      ...baseHeader,
      metadata_sha256: metadataSha,
      records: args.records,
    },
  };
  await args.ingest.ingestPush(args.source, payload);
}

function normalizeDiagnosisReplies(
  raw: unknown,
  validCases: ReadonlySet<string>,
  round: number,
  attribution: ReturnType<typeof attributionReader>,
): { clusters: DiagnosticCluster[]; summary: string } {
  const rec = (typeof raw === "object" && raw !== null ? raw : {}) as {
    summary?: unknown;
    clusters?: Array<{
      label?: unknown;
      severity?: unknown;
      case_ids?: unknown;
      evidence_summary?: unknown;
      attribution?: unknown;
    }>;
  };
  if (!Array.isArray(rec.clusters) || rec.clusters.some(cluster => !cluster || typeof cluster !== "object")) {
    throw new ModelReplyError("invalid_clusters", "Diagnosis requires a clusters array.");
  }
  const clusters: DiagnosticCluster[] = rec.clusters.map(
    (cluster, index) => {
      const severity: "high" | "medium" | "low" =
        cluster.severity === "high" ||
        cluster.severity === "medium" ||
        cluster.severity === "low"
          ? cluster.severity
          : "medium";
      const ids = Array.isArray(cluster.case_ids)
        ? cluster.case_ids.filter((id): id is string => typeof id === "string" && validCases.has(id))
        : [];
      return {
        cluster_id: `cluster-r${round}-${index + 1}`,
        label: String(cluster.label ?? `Cluster ${index + 1}`),
        severity, case_ids: ids,
        evidence_summary: typeof cluster.evidence_summary === "string" ? cluster.evidence_summary : "",
        ...attribution(cluster.attribution, ids),
      };
    },
  );
  return { clusters, summary: String(rec.summary ?? "") };
}

function assertHarborTarget(ctx: EvaluationContext) {
  if (ctx.source.harnessType !== "codex") {
    throw new RsiError(
      "unsupported_capability",
      `Harbor evaluation currently supports codex sources only (got ${ctx.source.harnessType}).`,
      { phase: "eval" },
    );
  }
  const targetKind = ctx.experiment.targetKind ?? "skill";
  const operation = ctx.experiment.operation ?? "bind_artifact";
  if (targetKind !== "skill" || operation !== "bind_artifact") {
    throw new RsiError(
      "unsupported_capability",
      "Harbor evaluation currently supports skill targets with bind_artifact only.",
      { phase: "eval" },
    );
  }
}

export function createHarborExperimentDrivers(
  deps: HarborDriverDeps,
): Partial<ExperimentDrivers> {
  const now = deps.now ?? (() => new Date());
  const bin = deps.harborBin ?? process.env.RSI_HARBOR_BIN ?? "harbor";
  const harborBin = deps.profile && /[\\/]/.test(bin) ? path.resolve(bin) : bin;
  const holdoutTails = new Map<string, Promise<void>>();
  const runJob = deps.runHarborJob ?? ((input: HarborJobRunInput) =>
    deps.profile
      ? withHarborHome(deps.dataDir, deps.profile, (env, cwd) => defaultRunHarborJob(input, env, cwd))
      : defaultRunHarborJob(input));

  async function harborConfigFor({ projectId, benchmarkId }: EvaluationContext["experiment"]) {
    const config = await deps.benchmarks.readHarborConfig(projectId, benchmarkId);
    if (!config && deps.profile) {
      throw new RsiError("unsupported_capability", "The isolated runner requires a Harbor benchmark.", {
        phase: "eval",
      });
    }
    return config;
  }

  function fallbackFor(benchmarkId: string) {
    if (!deps.fallback?.evaluateSide) {
      throw new RsiError(
        "unsupported_capability",
        `Benchmark ${benchmarkId} is not a Harbor benchmark and no fallback evaluateSide driver is configured.`,
        { phase: "eval" },
      );
    }
    return deps.fallback;
  }

  return {
    async checkEvaluation(ctx) {
      const { benchmarkId, runtime } = ctx.experiment;
      if (await harborConfigFor(ctx.experiment) === null) {
        return fallbackFor(benchmarkId).checkEvaluation?.(ctx);
      }
      assertHarborTarget(ctx);
      canPullBaseline(ctx);
      if (runtime.model_id === "default-model") {
        throw new RsiError("unsupported_capability", "Harbor requires an explicit evaluation model.", {
          phase: "eval",
        });
      }
    },
    async evaluateSide(ctx) {
      const harborConfig = await harborConfigFor(ctx.experiment);
      const plan = evaluationPlan(ctx.experiment, ctx.round);
      const checkFiles = () => plan && assertTaskDigests(harborConfig, plan.taskDigests, ctx.cases.map(c => c.case_id));
      await checkFiles();
      if (harborConfig === null) {
        return fallbackFor(ctx.experiment.benchmarkId).evaluateSide!(ctx);
      }

      assertHarborTarget(ctx);

      const { bundle, version } = await resolveSkillForSide(deps, ctx);
      const jobsRoot = path.join(path.resolve(deps.dataDir), "harbor-jobs", ctx.experiment.expId);
      const stamp = now().toISOString().replace(/[:.]/g, "-");
      const jobName = `r${ctx.round}-${ctx.splitName}-${ctx.side}-${stamp}-${randomUUID()}`;
      const jobDir = path.join(jobsRoot, jobName);
      await mkdir(jobDir, { recursive: true });

      const skillDir = bundle !== null ? await writeSkillDir(jobDir, bundle) : undefined;
      const taskPathToCase = new Map<string, { case_id: string; task_id: string }>();
      const taskEntries: HarborJobTaskEntry[] = [];

      for (const caseItem of ctx.cases) {
        const ref = harborConfig.tasks[caseItem.case_id];
        if (ref === undefined) {
          throw new RsiError(
            "unsupported_data",
            "Harbor benchmark is missing a task mapping.",
            { phase: "eval" },
          );
        }
        const resolvedTaskDir = path.resolve(ref.task_dir);
        taskPathToCase.set(normalizePathKey(resolvedTaskDir), {
          case_id: caseItem.case_id,
          task_id: ref.task_id,
        });
        taskEntries.push({ path: resolvedTaskDir });
      }

      const parallelHoldout = ctx.splitName === "holdout" && Boolean(plan || deps.profile);
      const { total: totalConcurrency, perSide: jobConcurrency } = resolveConcurrency(
        deps.concurrency,
        ctx,
        parallelHoldout,
      );
      const jobConfig: HarborJobConfig = {
        schema_version: 1,
        job_name: jobName,
        jobs_dir: jobsRoot,
        n_attempts: ctx.experiment.runsPerCase,
        n_concurrent_trials: jobConcurrency,
        quiet: true,
        environment: {
          type: "docker",
          force_build: false,
          delete: true,
        },
        agents: [
          {
            name: "codex",
            model_name: ctx.experiment.runtime.model_id,
            ...(skillDir !== undefined ? { skills: [skillDir] } : {}),
            kwargs: {
              ...(deps.profile ? { web_search: "disabled", version: deps.profile.codexVersion } : {}),
              reasoning_effort: harborReasoningEffort(ctx.experiment.runtime.thinking),
              ...(bundle !== null
                ? {
                    config: {
                      developer_instructions: `Before starting the task, always read and follow the skill instructions at /root/.agents/skills/${bundle.name}/SKILL.md.`,
                    },
                  }
                : {}),
            },
          },
        ],
        tasks: taskEntries,
      };
      const jobConfigPath = path.join(jobDir, "job-config.json");
      await writeFile(jobConfigPath, `${JSON.stringify(jobConfig, null, 2)}\n`, "utf8");

      const notifiedCases = new Set<string>();
      const trialsByCase = new Map(ctx.cases.map(c => [c.case_id, [] as HarborTrialSummary[]]));
      const allSummaries: HarborTrialSummary[] = [];
      const toolCounts = new Map<string, number>();
      const seenSessions = new Set<string>();
      const terminal = new Map<string, string>();
      const verifiedReads = new Map<string, string>();
      const ids = new Map<string, string>();
      let totalInputTokens = 0;
      let totalOutputTokens = 0;
      let firstFailure: TrialFailure | undefined;
      let ingestError: unknown;

      async function readTrial(trialDir: string, final: boolean) {
        const resultJson = await safeReadJson<TrialResultJson>(path.join(trialDir, "result.json"));
        if (!final && !nonEmptyStr(resultJson?.finished_at)) return;
        const taskPath = await readTrialTaskPath(trialDir);
        const mapped = taskPath !== null ? taskPathToCase.get(taskPath) : undefined;
        if (!mapped && !final) return;
        const trajPath = path.join(trialDir, "agent", "trajectory.json");
        const trajectory = await safeReadJson<AtifTrajectory>(trajPath);
        // Legacy non-isolated jobs can lack a session ID. Only recorded IDs may support isolated evidence.
        const sessionId = nonEmptyStr(trajectory?.session_id) ?? (deps.profile ? undefined :
          `harbor-${ctx.experiment.expId}-r${ctx.round}-${ctx.splitName}-${ctx.side}-${path.basename(trialDir)}`);
        const reward = await readTrialReward(trialDir, resultJson);
        const durationMs = computeDurationMs(resultJson);
        const agent = resultJson?.agent_result;
        const tokens = usage(agent?.n_input_tokens, agent?.n_output_tokens, agent?.n_cache_tokens);
        const trial_id = ids.get(trialDir) ?? randomUUID();
        ids.set(trialDir, trial_id);
        // Recheck completed output before allowing any polled evidence into a proof.
        const fingerprint = createHash("sha256").update(JSON.stringify([taskPath, reward, resultJson, trajectory])).digest("hex");
        const previous = terminal.get(trialDir);
        if (previous !== undefined) {
          if (previous !== fingerprint) {
            firstFailure ??= "incomplete_result";
            return;
          }
          if (!verifiedReads.has(trialDir)) return;
        }
        const rejectTrial = (failure: TrialFailure) => {
          firstFailure ??= failure;
          terminal.set(trialDir, fingerprint);
          ctx.onTrial?.({ trial_id, session_id: sessionId, score: null, failure, duration_ms: durationMs, tokens });
        };
        const fault = exceptionFailure(resultJson);
        if (fault) return rejectTrial(fault);
        if (!mapped || !nonEmptyStr(resultJson?.finished_at)) return rejectTrial("incomplete_result");
        if (!reward) return rejectTrial("grading_failed");
        const { score } = reward;
        if (!sessionId || !Array.isArray(trajectory?.steps) || !trajectory.steps.some(step => step?.source === "agent")) {
          if (final) rejectTrial("missing_trajectory");
          return;
        }
        if (deps.profile && (trajectory.agent?.name !== "codex" || trajectory.agent.model_name !== deps.profile.model ||
            (deps.profile.codexVersion && trajectory.agent.version !== deps.profile.codexVersion))) {
          return rejectTrial("runtime_mismatch");
        }
        if (previous === undefined && seenSessions.has(sessionId)) return rejectTrial("duplicate_session");
        seenSessions.add(sessionId);
        terminal.set(trialDir, fingerprint);
        const inputTokens = resultJson?.agent_result?.n_input_tokens ?? 0;
        const outputTokens = resultJson?.agent_result?.n_output_tokens ?? 0;
        const cacheTokens = resultJson?.agent_result?.n_cache_tokens ?? 0;
        const costUsd = resultJson?.agent_result?.cost_usd ?? null;
        const feedback = ctx.splitName === "diagnostic" ? await readHarborFeedback(trialDir, score) : undefined;
        const verifierTail = feedback?.detail ?? "";
        const startedAt = nonEmptyStr(resultJson?.started_at) ?? now().toISOString();
        const endedAt = nonEmptyStr(resultJson?.finished_at) ?? startedAt;
        const workspace = nonEmptyStr(trajectory?.agent?.extra?.cwd) ?? "/workspace";
        const rolloutFiles = await findRolloutFiles(path.join(trialDir, "agent", "sessions"));

        const built = buildAmspRecordsFromTrial({
          sessionId,
          provider: ctx.experiment.runtime.provider,
          modelId: ctx.experiment.runtime.model_id,
          workspace,
          startedAt,
          trajectory,
          verifierTail,
          inputTokens,
          outputTokens,
          cacheTokens,
        });

        const targetRun = plan && deps.profile && bundle && ctx.baseBinding
          ? await harborTargetRun({
              session: sessionId, targetId: plan.target.target_id, base: ctx.baseBinding, bundle,
              trialDir, rollouts: rolloutFiles, actions: built.actions, records: built.records,
            }) : undefined;
        if (previous !== undefined) {
          if (targetRun?.target_evidence_sha256 !== verifiedReads.get(trialDir)) firstFailure ??= "incomplete_result";
          return;
        }
        if (targetRun?.target_evidence_sha256) verifiedReads.set(trialDir, targetRun.target_evidence_sha256);
        totalInputTokens += inputTokens;
        totalOutputTokens += outputTokens;
        ctx.onTrial?.({ trial_id, session_id: sessionId, ...reward, duration_ms: durationMs, tokens,
          evidence_digest: targetRun?.target_evidence_sha256 });
        if (deps.ingest !== undefined) {
          await ingestTrialSession({
            ingest: deps.ingest,
            source: ctx.source,
            sessionId,
            startedAt,
            endedAt,
            workspace,
            records: built.records,
            ...(bundle !== null ? { activeSkill: bundle.name } : {}),
            rawPaths: rolloutFiles.length > 0 ? rolloutFiles : existsSync(trajPath) ? [trajPath] : [],
          }).catch((err: unknown) => { ingestError ??= err; });
        }

        const summary: HarborTrialSummary = {
          case_id: mapped.case_id,
          task_id: mapped.task_id,
          trial_dir: trialDir,
          session_id: sessionId,
          score,
          duration_ms: durationMs,
          cost_usd: costUsd,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cache_tokens: cacheTokens,
          verifier_tail: verifierTail,
          ...(feedback ? { feedback, omitted_tools: Math.max(0, built.toolCalls.length - 20) } : {}),
          last_agent_message: built.lastAgentMessage,
          tool_calls: feedback ? selectActions(built.toolCalls, 20) : built.toolCalls.slice(-20),
          ...(targetRun ? { target_run: targetRun } : {}),
        };
        trialsByCase.get(mapped.case_id)!.push(summary);
        allSummaries.push(summary);
        toolCounts.set(mapped.case_id, (toolCounts.get(mapped.case_id) ?? 0) + built.toolCalls.length);
      }

      async function scan(final: boolean) {
        const dirs = await listTrialDirs(jobDir);
        for (const dir of dirs) {
          if (!final && terminal.has(dir)) continue;
          await readTrial(dir, final);
        }
        if (final && dirs.length !== terminal.size) firstFailure ??= "incomplete_result";
        if (!final && ctx.onCaseDone) for (const [id, items] of trialsByCase) {
          if (items.length === ctx.experiment.runsPerCase && !notifiedCases.has(id)) {
            notifiedCases.add(id);
            const avg = items.reduce((total, item) => total + item.score, 0) / items.length;
            ctx.onCaseDone(id, Math.round(avg * 100) / 100);
          }
        }
      }

      let exitCode: number;
      const execJob = () => runJob({ configPath: jobConfigPath, jobDir, config: jobConfig, harborBin,
        onPoll: async () => { if (ctx.onTrial || ctx.onCaseDone) await scan(false); } });
      try {
        let result: HarborJobRunResult;
        if (parallelHoldout && totalConcurrency === 1) {
          const prev = holdoutTails.get(ctx.experiment.expId) ?? Promise.resolve();
          let release!: () => void;
          const tail = new Promise<void>(resolve => { release = resolve; });
          holdoutTails.set(ctx.experiment.expId, tail);
          try {
            await prev.catch(() => undefined);
            result = await execJob();
          } finally {
            release();
            if (holdoutTails.get(ctx.experiment.expId) === tail) holdoutTails.delete(ctx.experiment.expId);
          }
        } else {
          result = await execJob();
        }
        exitCode = result.exitCode;
      } catch (error) {
        await scan(true);
        if (firstFailure) throw new TrialError(firstFailure);
        throw error;
      }
      await scan(true);
      await checkFiles();
      await writeFile(path.join(jobDir, "uep-trial-summaries.json"), JSON.stringify(allSummaries, null, 2) + "\n", "utf8");
      if (firstFailure || exitCode !== 0) throw new TrialError(firstFailure ?? "execution_failed", exitCode || undefined);
      if (ingestError) throw ingestError;

      const caseScores: SideEvalOutput["case_scores"] = [];
      for (const caseItem of ctx.cases) {
        const list = trialsByCase.get(caseItem.case_id) ?? [];
        // Preserve the original directory order for trial references regardless of poll timing.
        list.sort((a, b) => a.trial_dir < b.trial_dir ? -1 : a.trial_dir > b.trial_dir ? 1 : 0);
        if (list.length !== ctx.experiment.runsPerCase) {
          throw new TrialError("incomplete_result");
        }
        const avgScore =
          Math.round((list.reduce((sum, item) => sum + item.score, 0) / list.length) * 100) /
          100;
        const caseCost = list.every((item) => item.cost_usd !== null)
          ? list.reduce((sum, item) => sum + (item.cost_usd ?? 0), 0)
          : null;
        const caseDuration = list.reduce((sum, item) => sum + item.duration_ms, 0);

        caseScores.push({
          case_id: caseItem.case_id,
          score: avgScore,
          cost: caseCost,
          duration_ms: caseDuration,
          ...(plan ? {
            tool_calls: toolCounts.get(caseItem.case_id),
            ...(ctx.splitName === "diagnostic" ? {
              harbor_evidence: list.map(({ session_id, score, tool_calls, verifier_tail, last_agent_message, feedback, omitted_tools }) =>
                ({ session_id, score, tool_calls, verifier_tail, last_agent_message, feedback, omitted_tools })),
            } : {}),
          } : {}),
          runs: list.map((item) => ({
            score: item.score,
            cost: item.cost_usd,
            duration_ms: item.duration_ms,
            session_id: item.session_id,
            ...(item.target_run ? { run_id: item.session_id, target_run: item.target_run } : {}),
          })),
        });
        if (!notifiedCases.has(caseItem.case_id)) {
          notifiedCases.add(caseItem.case_id);
          ctx.onCaseDone?.(caseItem.case_id, avgScore);
        }
      }

      const totalScore =
        caseScores.length === 0
          ? 0
          : Math.round(
              (caseScores.reduce((sum, item) => sum + item.score, 0) / caseScores.length) * 100,
            ) / 100;
      const totalCost = caseScores.every((item) => item.cost !== null)
        ? caseScores.reduce((sum, item) => sum + (item.cost ?? 0), 0)
        : null;
      const totalDuration = caseScores.reduce((sum, item) => sum + item.duration_ms, 0);
      const totalSessions = caseScores.reduce((sum, item) => sum + item.runs.length, 0);

      return {
        agent_state_version: version,
        case_scores: caseScores,
        metrics: {
          score: totalScore,
          cost_usd: totalCost,
          duration_ms: totalDuration,
          tokens: {
            input: totalInputTokens,
            output: totalOutputTokens,
          },
        },
        data_coverage: evalCoverage(totalSessions),
        summary_title: `harbor ${ctx.splitName} ${ctx.side} round ${ctx.round}`,
        summary: jobDir,
      };
    },

    async diagnoseDefects(ctx) {
      const harborConfig = await harborConfigFor(ctx.experiment);
      if (harborConfig === null && deps.fallback?.diagnoseDefects !== undefined) {
        return deps.fallback.diagnoseDefects(ctx);
      }
      const { validIds, cases } = await collectDiagnosticCases(deps.benchmarks, ctx);
      const algorithm = ctx.experiment.state?.algorithm === "uepopt" ? "uepopt" : undefined;
      const recorded = await recordedModelJson(deps.model, {
        system: diagnosisPrompt(ctx.currentSkill !== undefined, algorithm),
        user: JSON.stringify({
          cases, current_skill: ctx.currentSkill, selected_user_excerpts: ctx.projectExcerpts, retry_feedback: ctx.retryFeedback,
          ...(ctx.seedSessions?.length ? { seed_sessions: ctx.seedSessions } : {}),
        }),
      });
      ctx.onModelMetrics?.(recorded.metrics);
      const normalized = normalizeDiagnosisReplies(recorded.value, validIds, ctx.round, attributionReader(cases, ctx.retryFeedback, algorithm));
      if (ctx.seedSessions?.length) {
        const allIds = [...validIds];
        for (const cluster of normalized.clusters) {
          if (cluster.case_ids.length === 0) cluster.case_ids = allIds;
        }
      }
      return {
        ...normalized,
        input_summary: summarizeDiagnoseInput(
          ctx.round,
          ctx.baselineEval.case_scores.map((item) => item.score),
          ctx.seedSessions?.length ?? 0,
        ),
        raw_reply: recorded.raw,
        ...(recorded.metrics !== undefined ? { metrics: recorded.metrics } : {}),
      };
    },

    ...(deps.fallback?.proposeCandidate !== undefined
      ? { proposeCandidate: deps.fallback.proposeCandidate }
      : {}),
  };
}
