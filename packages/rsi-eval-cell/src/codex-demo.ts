import { lstatSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateAndDecodeSkillBundle, type BindingVersion, type CodexRuntimeEvidence, type TargetAsset } from "@prismshadow/rsi-protocol";
import type { TargetObservation } from "./eval.js";

/** One decoder per child. Only Codex's own SSE diagnostics can attest the provider identity. */
export function demoRuntime(requested_model: string, image_id: string, expected_model: string) {
  const prefix = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+TRACE codex_api::sse::responses: SSE event: (.*)$/;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const ids = new Set<string>();
  let pending = "";
  let active: string | undefined;
  let invalid = false;
  let model: string | undefined;
  let effort: string | undefined;
  function accept(line: string) {
    const data = prefix.exec(line)?.[1];
    if (data === undefined) return;
    if (data === "[DONE]") return;
    const event = JSON.parse(data);
    if (typeof event?.type !== "string" || ["error", "response.failed", "response.incomplete"].includes(event.type)) {
      invalid = true;
      return;
    }
    const response = event.response;
    if (event.type === "response.created") {
      if (active || typeof response?.id !== "string" || !response.id || ids.has(response.id)) invalid = true;
      active = response?.id;
      return;
    }
    if (event.type !== "response.completed") {
      if (event.type.startsWith("response.")) active ??= "";
      return;
    }
    const level = response?.reasoning?.effort;
    if (response?.status !== "completed" || typeof response.id !== "string" || !response.id ||
        response.id.length > 256 || ids.has(response.id) || (active && active !== response.id) ||
        typeof response.model !== "string" || !/^[a-zA-Z0-9._:/-]{1,128}$/.test(response.model) ||
        typeof level !== "string" || !/^[a-z]{1,16}$/.test(level)) {
      invalid = true;
      return;
    }
    active = undefined;
    ids.add(response.id);
    model = model && model !== response.model ? "mixed" : response.model;
    effort = effort && effort !== level ? "mixed" : level;
  }
  return {
    write(chunk: Buffer) {
      if (invalid) return;
      try {
        const lines = (pending + decoder.decode(chunk, { stream: true })).split(/\r?\n/);
        pending = lines.pop()!;
        if (pending.length > 16 * 1024 * 1024) invalid = true;
        for (const line of lines) accept(line);
      } catch { invalid = true; }
      if (invalid) pending = "";
    },
    finish(session_id: string): CodexRuntimeEvidence {
      try { if (!invalid) accept(pending + decoder.decode()); } catch { invalid = true; }
      pending = "";
      const complete = !invalid && active === undefined && ids.size > 0;
      return { session_id, image_id, requested_model, expected_model, requested_effort: "medium",
        observed_model: complete ? model! : null, observed_effort: complete ? effort! : null,
        source: complete ? "response.completed" : "unconfirmed" };
    },
  };
}

export const invokeSkill = "/bin/sh /rsi/invoke-skill";

export function demoCredentials(source?: string): string {
  const home = process.env.RSI_CODEX_DEMO_HOME;
  if (!home || !path.isAbsolute(home) || !source || path.resolve(source) !== path.resolve(home) ||
      lstatSync(home).isSymbolicLink() || realpathSync(home) === path.join(realpathSync(os.homedir()), ".codex")) {
    throw new Error("Codex Demo requires an explicit, isolated RSI_CODEX_DEMO_HOME.");
  }
  const file = path.join(home, "auth.json");
  try {
    const stat = lstatSync(file);
    if (stat.isFile() && stat.nlink === 1 && stat.size <= 16384) {
      const data = JSON.parse(readFileSync(file, "utf8"));
      if (typeof data?.OPENAI_API_KEY === "string" && data.OPENAI_API_KEY.trim() && Object.keys(data).length === 1) {
        return JSON.stringify(data);
      }
    }
  } catch { /* Never include credential bytes or parser errors in diagnostics. */ }
  throw new Error("Codex Demo requires an isolated auth.json with a nonempty OPENAI_API_KEY only.");
}

export function demoEndpoint(): string {
  const raw = process.env.RSI_CODEX_DEMO_BASE_URL;
  if (!raw || !URL.canParse(raw)) throw new Error("Set RSI_CODEX_DEMO_BASE_URL explicitly.");
  const endpoint = new URL(raw);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      process.env.RSI_ALLOW_HOST_CODEX_EVAL === "true") {
    throw new Error("Codex Demo requires an HTTPS base URL without credentials and Docker-only evaluation.");
  }
  demoCredentials(process.env.RSI_CODEX_DEMO_HOME);
  return endpoint.href;
}

/** A model message, a mounted file, or an unrelated shell command is not an invocation. */
export function observeDemoSkill(runId: string, sessionId: string, stdout: string, subject: {
  targetId: string; actualBinding: BindingVersion; asset?: TargetAsset;
}): TargetObservation | undefined {
  const decoded = validateAndDecodeSkillBundle(subject.asset?.body);
  const binding = subject.actualBinding;
  if (!decoded.ok || decoded.content_sha256 !== binding.digest || decoded.name !== binding.binding_id) return;
  const file = decoded.files.find(item => item.rel_path === "SKILL.md");
  if (!file) return;
  const text = Buffer.from(file.bytes).toString("utf8");
  let started = false;
  let call: TargetObservation | undefined;
  let answered = false;
  const lines = stdout.split("\n");
  for (const [recordIndex, line] of lines.entries()) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event?.type === "thread.started") {
      if (started || event.thread_id !== sessionId) return;
      started = true;
    }
    if (!started || event?.type !== "item.completed") continue;
    const item = event.item;
    if (call && item?.type === "agent_message" && typeof item.text === "string" && item.text.trim()) answered = true;
    if (item?.type !== "command_execution" || item.status !== "completed" || item.exit_code !== 0 ||
        typeof item.id !== "string" || !item.id.trim() || typeof item.command !== "string") continue;
    const command = item.command.replace(/^\/(?:usr\/)?bin\/(?:ba|z)?sh -lc '([^']+)'$/, "$1");
    if (command !== invokeSkill || item.aggregated_output !== text) continue;
    call = { runId, targetId: subject.targetId, binding, recordIndex, kind: "skill", selected: true, callId: item.id };
    answered = false;
  }
  return answered ? call : undefined;
}
