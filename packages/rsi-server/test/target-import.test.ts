import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  computeSkillBundleSha256,
  TARGETS_EXTENSION_LIMITS,
  type BindingVersion,
  type SkillBundle,
  type TargetDescriptor,
} from "@prismshadow/rsi-protocol";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterClient } from "../src/client/adapter-client.js";
import { mountBrowser } from "../src/http/browser.js";
import { hashRsiToken } from "../src/service/keys.js";
import { admin, NOW, openStack, source } from "./helpers.js";

function makeSkill(name: string, bodyText: string, generation: number): {
  bundle: SkillBundle;
  version: BindingVersion;
} {
  const content = `---\nname: ${name}\ndescription: ${name} skill\n---\n${bodyText}\n`;
  const digest = computeSkillBundleSha256([{ rel_path: "SKILL.md", bytes: Buffer.from(content) }]);
  return {
    bundle: {
      kind: "skill",
      name,
      content_sha256: digest,
      files: [{ rel_path: "SKILL.md", encoding: "utf8", content }],
    },
    version: { binding_id: name, digest, generation },
  };
}

function bearer(token: string, json = false): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

describe("console target preview and selective versioned import", () => {
  const stacks: Array<{ close: () => Promise<void> }> = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    while (stacks.length > 0) await stacks.pop()!.close();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it("previews Codex whole skills across authorized scopes with zero DB writes, then selectively imports by version", async () => {
    const sourceId = "codex-main";
    const agentId = "default_agent";
    const pullCalls: Array<{ scope?: string; target_id: string }> = [];

    let defaultReview = makeSkill("review", "Check patch thoroughly.", 1);
    const defaultAudit = makeSkill("audit", "Audit security boundaries.", 2);
    const repoReview = makeSkill("review", "Repo-specific patch review.", 3);

    const caps = {
      ...source().capabilities,
      skills: { ...source().capabilities.skills, pull: true, push: true, rollback: true, writable: true },
    };

    const makeSkillDescriptors = (scope: string, name: string, ver: BindingVersion): TargetDescriptor[] => [
      {
        target_id: `skill:${name}`,
        kind: "skill",
        scope,
        binding_id: name,
        locator: `skills/${name}`,
        contract_version: "1",
        operations: [{ type: "bind_artifact", schema: { type: "object" } }],
        capabilities: { observe: true, experiment: true, publish: true, rollback: true },
        current_version: ver,
      },
      {
        target_id: `skill:${name}#rules`,
        kind: "skill",
        scope,
        binding_id: name,
        locator: `skills/${name}/SKILL.md#rules`,
        contract_version: "1",
        operations: [{ type: "replace_text", schema: { type: "string" } }],
        capabilities: { observe: true, experiment: true, publish: true, rollback: true },
        current_version: ver,
      },
    ];

    const adapterClient = {
      async getInfo() {
        return {
          protocol_version: "v1",
          source_id: sourceId,
          harness_type: "codex",
          connection_modes: ["pull"],
          access_level: "white_box",
          capabilities: caps,
          default_visibility: source().defaultVisibility,
          extensions: {
            binding: { project_id: "p1", agent_id: agentId },
            targets: {
              version: "1",
              kinds: ["skill", "prompt", "loop", "context_memory"],
              scopes: ["default", "global", "repo:demo"],
              default_scope: "default",
              scoped_subjects: true,
              limits: TARGETS_EXTENSION_LIMITS,
              proof_formats: ["target-proof/1"],
              eval_bindings: { baseline: true, candidate: true },
            },
          },
        };
      },
      async listTargets(_src, req = {}) {
        const scope = req.scope ?? "default";
        if (scope === "default") {
          if (!req.cursor) {
            const section = makeSkillDescriptors("default", "review", defaultReview.version)[1]!;
            return {
              targets: [
                ...makeSkillDescriptors("default", "audit", defaultAudit.version),
                // A parent can be on a later page. Ignore stale, read-only and incompatible sections.
                { ...section, target_id: "skill:review#stale", current_version: { ...defaultReview.version, generation: 9 } },
                { ...section, target_id: "skill:review#read", capabilities: { ...section.capabilities, experiment: false } },
                { ...section, target_id: "skill:review#other", operations: [{ type: "bind_artifact", schema: { type: "object" } }] },
                { ...section, target_id: "skill:review#intro" },
                {
                  target_id: "prompt:system#rules",
                  kind: "prompt",
                  scope: "default",
                  binding_id: "system",
                  locator: "prompts/system.md#rules",
                  contract_version: "1",
                  operations: [{ type: "replace_text", schema: { type: "string" } }],
                  capabilities: { observe: true, experiment: true, publish: true, rollback: true },
                  current_version: { binding_id: "system", digest: "a".repeat(64), generation: 1 },
                },
              ],
              has_more: true,
              next_cursor: "audit",
            };
          }
          return {
            targets: [
              ...makeSkillDescriptors("default", "review", defaultReview.version),
              {
                target_id: "loop:retry.max_attempts",
                kind: "loop",
                scope: "default",
                binding_id: "loop_config",
                locator: "loop.json#retry.max_attempts",
                contract_version: "1",
                operations: [{ type: "set_parameter", schema: { type: "integer" } }],
                capabilities: { observe: true, experiment: true, publish: true, rollback: true },
                current_version: { binding_id: "loop_config", digest: "b".repeat(64), generation: 1 },
              },
            ],
            has_more: false,
          };
        }
        if (scope === "global") {
          return {
            targets: [
              {
                target_id: "context_memory:AGENTS.md",
                kind: "context_memory",
                scope: "global",
                binding_id: "AGENTS.md",
                locator: "AGENTS.md",
                contract_version: "1",
                operations: [],
                capabilities: { observe: true, experiment: false, publish: false, rollback: false },
                current_version: { binding_id: "AGENTS.md", digest: "c".repeat(64), generation: 1 },
              },
            ],
            has_more: false,
          };
        }
        if (scope === "repo:demo") {
          return {
            targets: makeSkillDescriptors("repo:demo", "review", repoReview.version),
            has_more: false,
          };
        }
        throw new Error(`Unexpected scope ${scope}`);
      },
      async pullTarget(_src, req) {
        pullCalls.push({ scope: req.scope, target_id: req.target_id });
        const scope = req.scope ?? "default";
        const entry =
          scope === "repo:demo" && req.target_id === "skill:review"
            ? repoReview
            : scope === "default" && req.target_id === "skill:review"
              ? defaultReview
              : scope === "default" && req.target_id === "skill:audit"
                ? defaultAudit
                : null;
        if (!entry) throw new Error(`Missing mock target ${scope}:${req.target_id}`);
        const name = entry.bundle.name;
        return {
          pulled_at: NOW.toISOString(),
          target: makeSkillDescriptors(scope, name, entry.version)[0]!,
          binding_version: entry.version,
          target_value: entry.bundle,
          asset: {
            kind: "skill",
            format: "skill-bundle/1",
            digest: entry.version.digest,
            body: entry.bundle,
          },
        };
      },
    } as Partial<AdapterClient> as AdapterClient;

    const stack = await openStack(() => NOW, { adapterClient });
    stacks.push(stack);

    await admin(stack.app, "/admin/v1/sources", {
      method: "POST",
      body: JSON.stringify({
        source_id: sourceId,
        project_id: "p1",
        agent_id: agentId,
        harness_type: "codex",
        capabilities: caps,
        connection_modes: ["pull"],
        endpoint_url: "http://127.0.0.1:7374",
      }),
    });
    const conRes = await admin(stack.app, "/admin/v1/console-tokens", {
      method: "POST",
      body: JSON.stringify({ project_id: "p1", name: "con" }),
    });
    const con = ((await conRes.json()) as { secret: string }).secret;

    const previewRes = await stack.app.request(`/console/v1/sources/${sourceId}/targets/preview`, {
      method: "POST",
      headers: bearer(con, true),
      body: JSON.stringify({}),
    });
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as {
      targets: Array<{
        source_id: string;
        target_id: string;
        scope: string;
        version: string;
        binding_id?: string;
        path?: string;
      }>;
    };
    expect(previewBody.targets).toEqual([
      {
        source_id: sourceId,
        target_id: "skill:audit",
        scope: "default",
        version: `${defaultAudit.version.digest}:2`,
        binding_id: "audit",
        path: "skills/audit",
      },
      {
        source_id: sourceId,
        target_id: "skill:review",
        scope: "default",
        version: `${defaultReview.version.digest}:1`,
        binding_id: "review",
        path: "skills/review",
      },
      {
        source_id: sourceId,
        target_id: "skill:review",
        scope: "repo:demo",
        version: `${repoReview.version.digest}:3`,
        binding_id: "review",
        path: "skills/review",
      },
    ]);
    const tree = await stack.app.request(`/console/v1/sources/${sourceId}/targets/preview`, {
      method: "POST", headers: bearer(con, true),
      body: JSON.stringify({ kind: "skill", scope: "default", include_sections: true }),
    });
    expect(tree.status).toBe(200);
    expect(await tree.json()).toEqual({
      targets: [
        { ...previewBody.targets[0], sections: ["rules"] },
        { ...previewBody.targets[1], sections: ["intro", "rules"] },
      ],
    });
    // Preview must never pull full bundles or write any target/version rows.
    expect(pullCalls).toHaveLength(0);
    expect(stack.repo.listTargets({ projectId: "p1", sourceId })).toHaveLength(0);

    // Selectively import only repo:demo skill:review
    const repoItem = previewBody.targets[2]!;
    const importRes = await stack.app.request(`/console/v1/sources/${sourceId}/targets/import`, {
      method: "POST",
      headers: bearer(con, true),
      body: JSON.stringify({
        target_id: repoItem.target_id,
        scope: repoItem.scope,
        version: repoItem.version,
      }),
    });
    expect(importRes.status).toBe(201);
    expect(await importRes.json()).toEqual({
      target: {
        source_id: sourceId,
        target_id: "skill:review",
        scope: "repo:demo",
        version: repoItem.version,
        binding_id: "review",
      },
    });
    expect(pullCalls).toEqual([{ scope: "repo:demo", target_id: "skill:review" }]);

    const stored = stack.repo.listTargets({ projectId: "p1", sourceId });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      sourceId,
      scope: "repo:demo",
      targetId: "skill:review",
      bindingId: "review",
      liveAssetDigest: repoReview.version.digest,
      liveGeneration: 3,
    });
    expect(stack.repo.listTargetVersions(sourceId, "repo:demo", "skill:review")).toHaveLength(1);

    // Duplicate import of the same (source, scope, target, version) is rejected with zero extra rows.
    const dupRes = await stack.app.request(`/console/v1/sources/${sourceId}/targets/import`, {
      method: "POST",
      headers: bearer(con, true),
      body: JSON.stringify({
        target_id: repoItem.target_id,
        scope: repoItem.scope,
        version: repoItem.version,
      }),
    });
    expect(dupRes.status).toBe(409);
    expect(((await dupRes.json()) as { error: { code: string } }).error.code).toBe(
      "target_already_imported",
    );
    expect(stack.repo.listTargetVersions(sourceId, "repo:demo", "skill:review")).toHaveLength(1);

    const selected = (action: string) => stack.app.request(`/console/v1/sources/${sourceId}/targets/${action}`, {
      method: "POST", headers: bearer(con, true), body: JSON.stringify({ ...repoItem, backup: true }),
    });
    expect(await (await selected("preview")).json()).toMatchObject({ target: {
      files: ["SKILL.md"], markdown: expect.stringContaining("Repo-specific"),
    } });
    const root = join(stack.dir, "skill-backups");
    expect(existsSync(root)).toBe(false);
    const receipt = await (await selected("import")).json() as { target: { backup_path: string } };
    expect(receipt).toMatchObject({ target: { backup_ref: expect.stringContaining(repoItem.version) } });
    const file = receipt.target.backup_path;
    expect(file).toMatch(/review-v3-.*[\\/]SKILL.md$/);
    expect(readFileSync(file, "utf8")).toBe(repoReview.bundle.files[0]!.content);
    expect(await (await selected("import")).json()).toEqual(receipt);
    writeFileSync(file, "edited");
    expect((await selected("import")).status).toBe(500);
    expect(readFileSync(file, "utf8")).toBe("edited");
    expect(stack.repo.listTargetVersions(sourceId, "repo:demo", "skill:review")).toHaveLength(1);
    pullCalls.splice(1);

    // A failed first backup cannot import a new target or overwrite local data.
    rmSync(root, { recursive: true });
    writeFileSync(root, "blocked");
    const failedBackup = await stack.app.request(`/console/v1/sources/${sourceId}/targets/import`, {
      method:"POST", headers:bearer(con,true), body:JSON.stringify({...previewBody.targets[0],backup:true}),
    });
    expect(failedBackup.status).toBe(500);
    expect(await failedBackup.json()).toMatchObject({error:{code:"backup_failed"}});
    expect(stack.repo.getTarget(sourceId,"default","skill:audit")).toBeNull();
    expect(readFileSync(root,"utf8")).toBe("blocked");
    rmSync(root);
    pullCalls.splice(1);

    // Digest drift between preview and import is rejected without writing to DB.
    const staleDefaultVersion = previewBody.targets[1]!.version;
    defaultReview = makeSkill("review", "Edited externally on disk.", 2);
    const driftRes = await stack.app.request(`/console/v1/sources/${sourceId}/targets/import`, {
      method: "POST",
      headers: bearer(con, true),
      body: JSON.stringify({
        target_id: "skill:review",
        scope: "default",
        version: staleDefaultVersion,
      }),
    });
    expect(driftRes.status).toBe(409);
    expect(((await driftRes.json()) as { error: { code: string } }).error.code).toBe(
      "binding_conflict",
    );
    expect(stack.repo.getTarget(sourceId, "default", "skill:review")).toBeNull();

    // Generation-only drift (same digest, higher generation) is also rejected.
    const driftedDigestSameGenOld = `${defaultReview.version.digest}:2`;
    defaultReview = makeSkill("review", "Edited externally on disk.", 4);
    const genDriftRes = await stack.app.request(`/console/v1/sources/${sourceId}/targets/import`, {
      method: "POST",
      headers: bearer(con, true),
      body: JSON.stringify({
        target_id: "skill:review",
        scope: "default",
        version: driftedDigestSameGenOld,
      }),
    });
    expect(genDriftRes.status).toBe(409);
    expect(stack.repo.getTarget(sourceId, "default", "skill:review")).toBeNull();

    // Re-preview picks up the new version and imports cleanly.
    const repreviewRes = await stack.app.request(`/console/v1/sources/${sourceId}/targets/preview`, {
      method: "POST",
      headers: bearer(con, true),
      body: JSON.stringify({ scope: "default" }),
    });
    expect(repreviewRes.status).toBe(200);
    const repreviewBody = (await repreviewRes.json()) as {
      targets: Array<{ target_id: string; scope: string; version: string }>;
    };
    const freshReview = repreviewBody.targets.find((t) => t.target_id === "skill:review")!;
    expect(freshReview.version).toBe(`${defaultReview.version.digest}:4`);

    const freshImportRes = await stack.app.request(
      `/console/v1/sources/${sourceId}/targets/import`,
      {
        method: "POST",
        headers: bearer(con, true),
        body: JSON.stringify(freshReview),
      },
    );
    expect(freshImportRes.status).toBe(201);
    expect(stack.repo.listTargets({ projectId: "p1", sourceId })).toHaveLength(2);
  });

  it("supports every built-in harness source, rejects non-whole-skill / unauthorized sources / scopes, and works end-to-end via workbench bridge", async () => {
    const claudeSkill = makeSkill("summarize", "Summarize cleanly.", 1);
    const claudeCaps = {
      ...source().capabilities,
      skills: { ...source().capabilities.skills, pull: true, push: true, rollback: true, writable: true },
    };

    const adapterClient = {
      async getInfo(src) {
        return {
          protocol_version: "v1",
          source_id: src.sourceId,
          harness_type: src.harnessType,
          connection_modes: ["pull"],
          access_level: "white_box",
          capabilities: claudeCaps,
          default_visibility: source().defaultVisibility,
          extensions: {
            binding: { project_id: src.projectId, agent_id: src.agentId ?? "default_agent" },
            ...(src.sourceId === "project-src" ? { project: { version: "1", worktree_id: "wt1" } } : {}),
            targets: {
              version: "1",
              kinds: ["skill"],
              scopes: ["default"],
              default_scope: "default",
              limits: TARGETS_EXTENSION_LIMITS,
              proof_formats: ["target-proof/1"],
              eval_bindings: { baseline: true, candidate: true },
            },
          },
        };
      },
      async listTargets(src, req = {}) {
        if (["claude-src", "opencode-src", "penguin-src"].includes(src.sourceId)) {
          return {
            targets: [
              {
                target_id: "skill:summarize",
                kind: "skill",
                scope: req.scope ?? "default",
                binding_id: "summarize",
                locator: "skills/summarize",
                contract_version: "1",
                operations: [{ type: "bind_artifact", schema: { type: "object" } }],
                capabilities: { observe: true, experiment: true, publish: true, rollback: true },
                current_version: claudeSkill.version,
              },
            ],
            has_more: false,
          };
        }
        return { targets: [], has_more: false };
      },
      async pullTarget(src, req) {
        expect(["claude-src", "opencode-src", "penguin-src"]).toContain(src.sourceId);
        expect(req.scope).toBe("default");
        expect(req.target_id).toBe("skill:summarize");
        return {
          pulled_at: NOW.toISOString(),
          target: {
            target_id: "skill:summarize",
            kind: "skill",
            scope: "default",
            binding_id: "summarize",
            locator: "skills/summarize",
            contract_version: "1",
            operations: [{ type: "bind_artifact", schema: { type: "object" } }],
            capabilities: { observe: true, experiment: true, publish: true, rollback: true },
            current_version: claudeSkill.version,
          },
          binding_version: claudeSkill.version,
          target_value: claudeSkill.bundle,
          asset: {
            kind: "skill",
            format: "skill-bundle/1",
            digest: claudeSkill.version.digest,
            body: claudeSkill.bundle,
          },
        };
      },
    } as Partial<AdapterClient> as AdapterClient;

    const stack = await openStack(() => NOW, { adapterClient });
    stacks.push(stack);

    for (const cfg of [
      {
        source_id: "claude-src",
        project_id: "p1",
        harness_type: "claude_code",
        capabilities: claudeCaps,
        connection_modes: ["pull"],
        endpoint_url: "http://127.0.0.1:7375",
      },
      {
        source_id: "push-only",
        project_id: "p1",
        harness_type: "codex",
        connection_modes: ["push"],
      },
      {
        source_id: "opencode-src",
        project_id: "p1",
        harness_type: "opencode",
        capabilities: claudeCaps,
        connection_modes: ["pull"],
        endpoint_url: "http://127.0.0.1:7376",
      },
      {
        source_id: "penguin-src",
        project_id: "p1",
        harness_type: "penguin",
        capabilities: claudeCaps,
        connection_modes: ["pull"],
        endpoint_url: "http://127.0.0.1:7379",
      },
      {
        source_id: "custom-src",
        project_id: "p1",
        harness_type: "custom",
        capabilities: claudeCaps,
        connection_modes: ["pull"],
        endpoint_url: "http://127.0.0.1:7380",
      },
      {
        source_id: "project-src",
        project_id: "p1",
        harness_type: "codex",
        capabilities: claudeCaps,
        connection_modes: ["pull"],
        endpoint_url: "http://127.0.0.1:7377",
      },
      {
        source_id: "other-agent-src",
        project_id: "p1",
        agent_id: "agent_b",
        harness_type: "claude_code",
        capabilities: claudeCaps,
        connection_modes: ["pull"],
        endpoint_url: "http://127.0.0.1:7378",
      },
    ]) {
      expect(
        (
          await admin(stack.app, "/admin/v1/sources", {
            method: "POST",
            body: JSON.stringify(cfg),
          })
        ).status,
      ).toBe(201);
    }

    const readOnlySecret = (
      (await (
        await admin(stack.app, "/admin/v1/console-tokens", {
          method: "POST",
          body: JSON.stringify({ project_id: "p1", name: "readonly", scopes: ["experiment:read"] }),
        })
      ).json()) as { secret: string }
    ).secret;

    const agentASecret = (
      (await (
        await admin(stack.app, "/admin/v1/console-tokens", {
          method: "POST",
          body: JSON.stringify({ project_id: "p1", agent_id: "agent_a", name: "agent-a" }),
        })
      ).json()) as { secret: string }
    ).secret;

    const fullSecret = (
      (await (
        await admin(stack.app, "/admin/v1/console-tokens", {
          method: "POST",
          body: JSON.stringify({ project_id: "p1", name: "full" }),
        })
      ).json()) as { secret: string }
    ).secret;

    // Permission checks
    expect(
      (
        await stack.app.request("/console/v1/sources/claude-src/targets/preview", {
          method: "POST",
          headers: bearer(readOnlySecret, true),
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await stack.app.request("/console/v1/sources/claude-src/targets/import", {
          method: "POST",
          headers: bearer(readOnlySecret, true),
          body: JSON.stringify({
            target_id: "skill:summarize",
            scope: "default",
            version: `${claudeSkill.version.digest}:1`,
          }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await stack.app.request("/console/v1/sources/other-agent-src/targets/preview", {
          method: "POST",
          headers: bearer(agentASecret, true),
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);

    // Unsupported sources / scopes / target kinds
    expect(
      (
        await stack.app.request("/console/v1/sources/push-only/targets/preview", {
          method: "POST",
          headers: bearer(fullSecret, true),
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(409);
    // Every built-in adapter that declares skills.pull scans and imports like Claude Code.
    for (const builtIn of ["opencode-src", "penguin-src"]) {
      const preview = await stack.app.request(`/console/v1/sources/${builtIn}/targets/preview`, {
        method: "POST",
        headers: bearer(fullSecret, true),
        body: JSON.stringify({}),
      });
      expect(preview.status).toBe(200);
      const previewBody = (await preview.json()) as { targets: Array<{ target_id: string }> };
      expect(previewBody.targets.map((t) => t.target_id)).toEqual(["skill:summarize"]);
      expect(
        (
          await stack.app.request(`/console/v1/sources/${builtIn}/targets/import`, {
            method: "POST",
            headers: bearer(fullSecret, true),
            body: JSON.stringify({
              target_id: "skill:summarize",
              scope: "default",
              version: `${claudeSkill.version.digest}:1`,
            }),
          })
        ).status,
      ).toBe(201);
    }
    expect(
      (
        await stack.app.request("/console/v1/sources/custom-src/targets/preview", {
          method: "POST",
          headers: bearer(fullSecret, true),
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await stack.app.request("/console/v1/sources/project-src/targets/preview", {
          method: "POST",
          headers: bearer(fullSecret, true),
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await stack.app.request("/console/v1/sources/claude-src/targets/preview", {
          method: "POST",
          headers: bearer(fullSecret, true),
          body: JSON.stringify({ scope: "repo:unauthorized" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await stack.app.request("/console/v1/sources/claude-src/targets/import", {
          method: "POST",
          headers: bearer(fullSecret, true),
          body: JSON.stringify({
            target_id: "skill:summarize",
            scope: "repo:unauthorized",
            version: `${claudeSkill.version.digest}:1`,
          }),
        })
      ).status,
    ).toBe(403);
    for (const nonWholeTarget of ["skill:summarize#rules", "prompt:system#rules", "loop:max_steps"]) {
      expect(
        (
          await stack.app.request("/console/v1/sources/claude-src/targets/import", {
            method: "POST",
            headers: bearer(fullSecret, true),
            body: JSON.stringify({
              target_id: nonWholeTarget,
              scope: "default",
              version: `${claudeSkill.version.digest}:1`,
            }),
          })
        ).status,
      ).toBe(409);
    }

    // End-to-end Workbench bridge (built from workbenches/rsi-experiment/index.ts)
    const dir = mkdtempSync(join(tmpdir(), "uep-target-import-bridge-"));
    tempDirs.push(dir);
    execFileSync(process.execPath, ["build-browser.mjs", dir]);

    const origin = "http://127.0.0.1:7373";
    const host = "127.0.0.1:7373";
    const browserApp = new Hono();
    mountBrowser(
      browserApp,
      {
        origin,
        valid: (secret) => {
          const row = stack.repo.findTokenByHash(hashRsiToken(secret));
          return !!row && row.role === "console" && !row.revokedAt && row.scopes.includes("experiment:read");
        },
        now: () => NOW,
      },
      pathToFileURL(dir + "/"),
    );

    // Route the bridge's L3 fetch calls directly to stack.app.
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const targetUrl = String(url);
      const parsed = new URL(targetUrl);
      return stack.app.request(parsed.pathname + parsed.search, {
        method: init?.method,
        headers: init?.headers,
        body: init?.body,
      });
    });

    const ticketRes = await browserApp.request(`${origin}/workbench/ticket`, {
      method: "POST",
      headers: { host, origin, authorization: `Bearer ${fullSecret}` },
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const redeemRes = await browserApp.request(`${origin}/workbench/redeem`, {
      method: "POST",
      headers: { host, origin, "x-uep-ticket": ticket },
    });
    const cookie = redeemRes.headers.get("set-cookie")!.split(";")[0]!;
    const { page } = (await redeemRes.json()) as { page: string };
    const apiBase = `${origin}/workbench/${page}/api/main/workbench`;

    const bridgePreviewRes = await browserApp.request(
      `${apiBase}/sources/claude-src/targets/preview`,
      {
        method: "POST",
        headers: { host, origin, cookie, "content-type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(bridgePreviewRes.status).toBe(200);
    const bridgePreview = (await bridgePreviewRes.json()) as {
      targets: Array<{
        source_id: string;
        target_id: string;
        scope: string;
        version: string;
        binding_id?: string;
        path?: string;
      }>;
    };
    expect(bridgePreview.targets).toEqual([
      {
        source_id: "claude-src",
        target_id: "skill:summarize",
        scope: "default",
        version: `${claudeSkill.version.digest}:1`,
        binding_id: "summarize",
        path: "skills/summarize",
      },
    ]);
    expect(stack.repo.listTargets({ projectId: "p1", sourceId: "claude-src" })).toHaveLength(0);

    // Bridge rejects invalid scope before forwarding.
    expect(
      (
        await browserApp.request(`${apiBase}/sources/claude-src/targets/import`, {
          method: "POST",
          headers: { host, origin, cookie, "content-type": "application/json" },
          body: JSON.stringify({
            target_id: "skill:summarize",
            scope: "bad scope!",
            version: bridgePreview.targets[0]!.version,
          }),
        })
      ).status,
    ).toBe(400);

    const bridgeImportRes = await browserApp.request(
      `${apiBase}/sources/claude-src/targets/import`,
      {
        method: "POST",
        headers: { host, origin, cookie, "content-type": "application/json" },
        body: JSON.stringify({
          target_id: bridgePreview.targets[0]!.target_id,
          scope: bridgePreview.targets[0]!.scope,
          version: bridgePreview.targets[0]!.version,
        }),
      },
    );
    expect(bridgeImportRes.status).toBe(201);
    expect(await bridgeImportRes.json()).toEqual({
      target: {
        source_id: "claude-src",
        target_id: "skill:summarize",
        scope: "default",
        version: `${claudeSkill.version.digest}:1`,
        binding_id: "summarize",
      },
    });
    expect(stack.repo.listTargets({ projectId: "p1", sourceId: "claude-src" })).toHaveLength(1);
  });
});
