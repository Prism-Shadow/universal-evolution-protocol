# RSI 统一 Target 协议（targets/1）UEP 落地执行方案

本文档定义《RSI 统一 Target 协议 · Skill v1 兼容扩展》（`targets/1`）在 `universal-evolution-protocol` 仓库中的分阶段实施方案。方案包含 [tmp/rsi-targets-v1-review.md](./rsi-targets-v1-review.md) 中的全部 7 项规范修订，覆盖 `@prismshadow/rsi-protocol`、`@prismshadow/rsi-adapter`、`@prismshadow/rsi-eval-cell` 与 `@prismshadow/rsi-server` 四个包。

## 1. 架构决策与分层边界

现有 UEP 已实现完整的 Skill 级自进化闭环（PRFC-0028）。为引入 `targets/1`（支持 `skill`、`prompt`、`loop` 三类可写目标），本次改造采用“底层统一物理绑定账本、上层按目标类型插件化分发”的双层架构，避免维护两套文件锁、备份与崩溃恢复逻辑。

```text
  [L2 HTTP 路由层: packages/rsi-adapter/src/http/routes.ts]
    ├── 旧路由: POST /v1/skills/{pull,push,rollback}
    └── 新路由: POST /v1/targets/{list,pull,push,rollback}
                         │
                         ▼
  [Target 逻辑层: packages/rsi-adapter/src/targets/engine.ts]
    ├── SkillTargetHandler  (bind_artifact 整包替换 | replace_text 具名段落字节切片)
    ├── PromptTargetHandler (replace_text 模板段落切片 + {{var}} 占位符守恒校验)
    └── LoopTargetHandler   (set_parameter JSON Schema 整数/枚举边界校验)
                         │
                         ▼
  [Binding 物理层: packages/rsi-adapter/src/targets/binding-store.ts]
    ├── target_bindings 表: (source_id, agent_id, scope, binding_id) -> { last_digest, generation }
    ├── 惰性代次对账: 任意新旧路由读写或外部手动修改均单调推进 generation
    └── 两阶段原子切换: 复用 .rsi-staging / .rsi-backups / intent 表与进程内外双层锁
```

四个包的改动边界如下表所示：

| 包名 | 路径 | 核心改动 |
|---|---|---|
| `@prismshadow/rsi-protocol` | `packages/rsi-protocol` | 新增 `targets/1` 线类型、域分离 SHA-256、`replace_text` 字节切片合成纯函数、`target-proof/1` 与 `PublishGrant` Ed25519 签发/验签 |
| `@prismshadow/rsi-adapter` | `packages/rsi-adapter` | 新增 `target_bindings` / `target_write_receipts` / `target_consumed_grants` 表、`eval_jobs.run_id` 幂等、三类 `TargetKindHandler` 与 `/v1/targets/*` 路由 |
| `@prismshadow/rsi-eval-cell` | `packages/rsi-eval-cell` | 支持在隔离沙箱中对 `subject.candidate` 即时合成候选资产、核对 `candidate_digest` 并采集四阶 `target_evidence` |
| `@prismshadow/rsi-server` | `packages/rsi-server` | `AdapterClient` 支持 `/v1/targets/*`，`ProofIssuer` 签发内联 `ProofRef` 与 `PublishGrant`，`ExperimentEngine` 支持通用 Target 四阶段实验 |

---

## 2. Phase 1：`@prismshadow/rsi-protocol` 协议原语扩展

### 2.1 新增与修改文件

| 文件路径 | 操作 | 说明 |
|---|---|---|
| `packages/rsi-protocol/src/types.ts` | 修改 | 新增 `targets/1` 全部数据结构、扩展 `HarnessInfo`、`SnapshotHeader`、`EvalRunRequest`、`EvalRunResult` 与 `RsiErrorCode` |
| `packages/rsi-protocol/src/hash.ts` | 修改 | 新增 Prompt、Loop、`TargetEvidence`、`TargetProof` 与 `PublishGrant` 的域分离 SHA-256 函数 |
| `packages/rsi-protocol/src/targets.ts` | 新增 | 实现 UTF-8 LF 归一化、段落字节切片校验与 `applyTargetChange(baseAsset, change)` 纯函数 |
| `packages/rsi-protocol/src/proof.ts` | 修改 | 新增 `signTargetProof`、`verifyTargetProof`、`signPublishGrant` 与 `verifyPublishGrant` |
| `packages/rsi-protocol/src/index.ts` | 修改 | 导出新增类型与纯函数 |
| `packages/rsi-protocol/test/targets.test.ts` | 新增 | 覆盖三类资产哈希、字节级 `replace_text`、`set_parameter` 边界与双凭证离线验签测试 |

### 2.2 核心数据结构定义（`packages/rsi-protocol/src/types.ts`）

在 `types.ts` 中新增以下接口，并保持既有 v1 字段 100% 向后兼容：

```ts
export type TargetKind = "skill" | "prompt" | "loop" | "context_memory" | "tool_policy";
export type TargetOperationType = "replace_text" | "set_parameter" | "bind_artifact";
export type TargetEvidenceCoverage = "configured" | "bound" | "triggered" | "acted";

export interface TargetsExtensionLimits {
	max_inline_asset_bytes: number;
	max_list_page_size: number;
	max_operations_per_target: number;
}

export interface TargetsExtensionInfo {
	version: "1";
	kinds: TargetKind[];
	proof_formats: ("target-proof/1")[];
	eval_bindings: {
		baseline: boolean;
		candidate: boolean;
	};
	limits: TargetsExtensionLimits;
	scopes: string[];
	default_scope: string;
}

export interface BindingVersion {
	binding_id: string;
	digest: string;
	generation: number;
}

export interface TargetOperationSpec {
	type: TargetOperationType;
	schema: Record<string, unknown>;
}

export interface TargetCapabilities {
	observe: boolean;
	experiment: boolean;
	publish: boolean;
	rollback: boolean;
}

export interface TargetDescriptor {
	target_id: string;
	kind: TargetKind;
	scope: string;
	binding_id: string;
	locator: string;
	contract_version: "1";
	operations: TargetOperationSpec[];
	capabilities: TargetCapabilities;
	current_version: BindingVersion;
}

export interface AssetSectionSlice {
	rel_path?: string;
	start_byte: number;
	end_byte: number;
	section_sha256: string;
}

export interface TargetAsset {
	kind: TargetKind;
	format: "skill-bundle/1" | "prompt-template/1" | "loop-config/1";
	digest: string;
	body: unknown;
	sections?: Record<string, AssetSectionSlice>;
}

export interface TargetChange {
	operation: TargetOperationType;
	value: unknown;
}

export interface CandidateBinding {
	target_id: string;
	binding_id: string;
	base: BindingVersion;
	change: TargetChange;
	candidate_digest: string;
}

export interface TargetEvidenceEntry {
	run_id: string;
	target_id: string;
	binding_id: string;
	expected_digest?: string;
	actual_digest: string;
	coverage: TargetEvidenceCoverage;
	call_id?: string;
	record_index?: number;
}

export interface TargetProofPayload {
	issuer: string;
	source_id: string;
	agent_id: string;
	target_id: string;
	binding_id: string;
	contract_version: "1";
	scope: string;
	base: BindingVersion;
	candidate_digest: string;
	benchmark_digest: string;
	environment_digest: string;
	gate_digest: string;
	baseline_run_ids: string[];
	candidate_run_ids: string[];
	verdict: "pass";
	expires_at: string;
}

export interface ProofRef {
	format: "target-proof/1";
	ref: string;
	digest: string;
	proof: TargetProofPayload;
	signature: ProofSignature;
}

export interface PublishGrant {
	grant_id: string;
	action: "push" | "rollback";
	source_id: string;
	agent_id: string;
	scope: string;
	binding_id: string;
	expected_current: BindingVersion;
	target_digest: string;
	expires_at: string;
	signature: ProofSignature;
}

export interface WriteReceipt {
	request_id: string;
	binding_id: string;
	previous_version: BindingVersion;
	applied_version: BindingVersion;
	restore_ref: string;
	usage_evidence: TargetEvidenceEntry[];
}
```

同步修改现有结构：

1. `HarnessInfo` 新增 `extensions?: { targets?: TargetsExtensionInfo }`。
2. `SnapshotHeader` 新增 `target_evidence?: TargetEvidenceEntry[]`。
3. `EvalRunRequest` 新增可选字段 `run_id?: string` 与 `subject?: { type: "baseline"; target_id: string; base: BindingVersion } | { type: "candidate"; candidate: CandidateBinding }`，保留 `async?: boolean`。
4. `EvalRunResult` 新增可选字段 `run_id?: string`、`actual_binding?: BindingVersion` 与 `target_evidence_sha256?: string`。
5. `RsiErrorCode` 新增 `"target_not_found" | "ref_expired" | "binding_conflict"`。

### 2.3 域分离哈希与候选合成规则（`hash.ts` 与 `targets.ts`）

在 `packages/rsi-protocol/src/hash.ts` 中新增 5 个域分离摘要函数：

* `computePromptAssetSha256(text: string)`：先执行 `text.replace(/\r\n/g, "\n")`，再计算 `hex(SHA-256("rsi-prompt-v1\0" || utf8(normalized)))`。
* `computeLoopAssetSha256(config: Record<string, unknown>)`：计算 `hex(SHA-256("rsi-loop-v1\0" || JCS(config)))`。
* `computeTargetEvidenceSha256(entries: readonly TargetEvidenceEntry[])`：按 `(run_id, target_id, binding_id, coverage, call_id ?? "")` 排序后计算 `hex(SHA-256("rsi-target-evidence-v1\0" || JCS(sorted)))`。
* `computeTargetProofSha256(proof: TargetProofPayload)`：计算 `hex(SHA-256("rsi-target-proof-v1\0" || JCS(proof)))`。
* `computePublishGrantSha256(grant: Omit<PublishGrant, "signature">)`：计算 `hex(SHA-256("rsi-publish-grant-v1\0" || JCS(grant)))`。

在 `packages/rsi-protocol/src/targets.ts` 中实现纯函数 `applyTargetChange(baseAsset: TargetAsset, targetId: string, change: TargetChange, operationSpec: TargetOperationSpec): TargetAsset`：

1. **`replace_text`**：
   * 从 `baseAsset.sections?.[targetId]` 读取 `{ rel_path, start_byte, end_byte, section_sha256 }`。若缺失则抛出 `verification_gate_failed (reason: "schema_invalid")`。
   * 对目标 UTF-8 文本执行 `\r\n -> \n` 归一化后转为 `Buffer`，校验 `buf.subarray(start_byte, end_byte)` 的 SHA-256 等于 `section_sha256`。
   * 若 `baseAsset.kind === "prompt"`，提取原切片中的全部 `\{\{[a-zA-Z0-9_.-]+\}\}` 占位符集合，校验新文本包含相同占位符集合，防止必选变量丢失。
   * 将 `[start_byte, end_byte)` 替换为归一化后的 `Buffer.from(change.value, "utf8")`，重新计算整个 `SkillBundle`（`computeSkillBundleSha256`）或 Prompt（`computePromptAssetSha256`）的 `digest` 并更新 `sections`。
2. **`set_parameter`**：
   * 校验 `baseAsset.kind === "loop"` 且 `change.value` 满足 `operationSpec.schema`（必须为安全整数 `Number.isSafeInteger`，且在 `minimum` 与 `maximum` 闭区间内）。
   * 构造新配置对象 `{ ...(baseAsset.body as Record<string, unknown>), [targetId]: change.value }`，使用 `computeLoopAssetSha256` 计算新 `digest`。
3. **`bind_artifact`**：
   * 校验 `baseAsset.kind === "skill"`，调用现有 `validateSkillBundle` 校验传入的 `SkillBundle` 并重算 `computeSkillBundleSha256`。

---

## 3. Phase 2：`@prismshadow/rsi-adapter` 统一账本与路由实现

### 3.1 SQLite Schema 迁移（`packages/rsi-adapter/src/db.ts`）

在 `MIGRATIONS` 数组末尾追加 `"2026-12-08-targets-v1"` 迁移：

```sql
CREATE TABLE IF NOT EXISTS target_bindings (
  source_id   TEXT NOT NULL,
  agent_id    TEXT NOT NULL,
  scope       TEXT NOT NULL,
  binding_id  TEXT NOT NULL,
  kind        TEXT NOT NULL,
  last_digest TEXT NOT NULL,
  generation  INTEGER NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (source_id, agent_id, scope, binding_id)
);

CREATE TABLE IF NOT EXISTS target_write_receipts (
  source_id             TEXT NOT NULL,
  agent_id              TEXT NOT NULL,
  scope                 TEXT NOT NULL,
  request_id            TEXT NOT NULL,
  action                TEXT NOT NULL CHECK (action IN ('push', 'rollback')),
  status                TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('pending', 'completed', 'aborted')),
  payload_sha256        TEXT NOT NULL,
  binding_id            TEXT NOT NULL,
  previous_version_json TEXT NOT NULL,
  applied_version_json  TEXT NOT NULL,
  restore_ref           TEXT NOT NULL,
  intent_json           TEXT,
  usage_evidence_json   TEXT NOT NULL DEFAULT '[]',
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  PRIMARY KEY (source_id, agent_id, scope, request_id)
);

CREATE TABLE IF NOT EXISTS target_consumed_grants (
  source_id   TEXT NOT NULL,
  grant_id    TEXT NOT NULL,
  request_id  TEXT NOT NULL,
  consumed_at TEXT NOT NULL,
  PRIMARY KEY (source_id, grant_id)
);

ALTER TABLE eval_jobs ADD COLUMN run_id TEXT;
ALTER TABLE eval_jobs ADD COLUMN request_sha256 TEXT;
ALTER TABLE eval_jobs ADD COLUMN actual_binding_json TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_eval_jobs_source_run
  ON eval_jobs (source_id, run_id) WHERE run_id IS NOT NULL;
```

### 3.2 `BindingVersion.generation` 惰性对账（`packages/rsi-adapter/src/targets/binding-store.ts`）

新增 `BindingStore`，提供确定性代次对账方法 `reconcileBinding(sourceId, agentId, scope, bindingId, kind, actualDigest): BindingVersion`：

1. 在 `AdapterDatabase.transaction` 内查询 `target_bindings` 主键 `(source_id, agent_id, scope, binding_id)`。
2. 若无记录，插入 `{ last_digest: actualDigest, generation: 1 }` 并返回 `{ binding_id: bindingId, digest: actualDigest, generation: 1 }`。
3. 若 `row.last_digest === actualDigest`，直接返回 `{ binding_id: bindingId, digest: actualDigest, generation: row.generation }`。
4. 若 `row.last_digest !== actualDigest`，更新 `last_digest = actualDigest, generation = row.generation + 1`，返回递增后的 `BindingVersion`。

**跨路由一致性挂钩**：在 `packages/rsi-adapter/src/skills/engine.ts` 的 `pull`、`push` 与 `rollback` 完成磁盘操作后，统一调用 `bindingStore.reconcileBinding(sourceId, agentId, defaultScope, skillName, "skill", currentHash)`，确保旧 `/v1/skills/*` 路由或外部手动编辑文件后，新 `/v1/targets/*` 路由立即观测到递增后的 `generation`。

### 3.3 Target 引擎与三类 Handler（`packages/rsi-adapter/src/targets/`）

新建以下模块：

* `packages/rsi-adapter/src/targets/sections.ts`：扫描 Markdown（`SKILL.md`）与 Prompt 模板中的具名标题（`## <SectionName>`）或 HTML 注释锚点（`<!-- rsi:target:<id> -->`），在 `\n` 归一化后计算 UTF-8 `[start_byte, end_byte)` 与 `section_sha256`。
* `packages/rsi-adapter/src/targets/handlers/skill-handler.ts`：
  * `list` / `pull`：读取宿主 `skillsDir` 下的每个 Skill，输出整体目标（`target_id: "skill:<name>"`, `operations: [bind_artifact]`）及段落目标（`target_id: "skill:<name>#<section>"`, `operations: [replace_text]`）。
  * `push` / `rollback`：复用 `SkillEngine` 的文件锁 `withSkillLocks`、`.rsi-staging` 写入、`.rsi-backups/<backup_id>` 备份与 `skill_push_intents` 崩溃恢复，将 `backup_id` 映射为 `WriteReceipt.restore_ref`。
* `packages/rsi-adapter/src/targets/handlers/prompt-handler.ts`：
  * 管理宿主配置的 Prompt 模板文件（位于 `<workspace>/.rsi/prompts/*.md` 或驱动指定的系统提示词路径），支持段落级 `replace_text`，通过 `.rsi-backups/targets/<restore_ref>` 保存原文快照以支持字节级回滚。
* `packages/rsi-adapter/src/targets/handlers/loop-handler.ts`：
  * 管理宿主循环控制参数文件（如 Codex 驱动的 `config.toml` 或 `<workspace>/.rsi/loop.json` 中的 `retry.max_attempts`、`retry.base_delay_ms`），通过 JSON Schema 校验参数范围并原子替换配置文件。
* `packages/rsi-adapter/src/targets/engine.ts`：
  * 统一实现 `listTargets`、`pullTarget`、`pushTarget`、`rollbackTarget`：
    1. **幂等检查**：计算请求体 `payload_sha256`。若 `target_write_receipts` 中存在相同 `(source_id, agent_id, scope, request_id)`：摘要一致则直接返回最新 `WriteReceipt`（包含已回填的 `usage_evidence`）；摘要不一致则返回 `409 request_id_conflict`。
    2. **双凭证离线验签**：调用 `verifyTargetProof` 校验 `verification`（核对 `source_id`、`agent_id`、`target_id`、`binding_id`、`scope`、`base`、`candidate_digest`、`verdict === "pass"`、`expires_at` 及 `verifier` 公钥签名）；若配置要求独立发布授权或请求携带 `grant_ref`，调用 `verifyPublishGrant` 校验 `publisher` 公钥签名、检查 `expires_at`（过期返回 `410 ref_expired`），并校验 `target_consumed_grants` 未消费该 `grant_id`。
    3. **加锁与基线复核**：持有对应 `binding_id` 文件锁后，调用 `reconcileBinding` 获取当前真实 `BindingVersion`。若与 `base`（或 `rollback.expected_current`）的 `digest` 或 `generation` 不一致，返回 `409 binding_conflict`。
    4. **候选合成与摘要核对**：调用 `applyTargetChange(baseAsset, target_id, change, opSpec)` 生成候选资产；若算出的 `digest !== candidate_digest`，返回 `422 verification_gate_failed`（`details: { reason: "digest_mismatch" }`）。
    5. **原子切换与账本落盘**：将候选资产写入 `.rsi-staging`，将原资产移入 `.rsi-backups` 生成 `restore_ref`，原子 rename 到位后在单一 SQLite 事务内更新 `target_bindings`（`generation + 1`）、写入 `target_write_receipts` 并记录 `target_consumed_grants`。

### 3.4 HTTP 路由与 `eval.run` 幂等扩展（`packages/rsi-adapter/src/http/`）

1. **`packages/rsi-adapter/src/http/gate.ts`**：
   * 新增 scope 辅助判断：读接口接受 `"targets:read"` 或 `"control:read"`；写接口接受 `"targets:write"` 或 `"skills:write"`。
2. **`packages/rsi-adapter/src/http/routes.ts`**：
   * `GET /v1/info`：当驱动提供 `targets` 引擎时，填充 `extensions.targets`（含 `scopes` 与 `default_scope`）。
   * 新增 4 个 POST 路由：
     * `POST /v1/targets/list`（支持 `kind?`、`scope?`、`cursor?`、`limit?` 分页）
     * `POST /v1/targets/pull`（入参 `{ agent_id, target_id, scope }`，返回 `{ target, binding_version, target_value, asset }`）
     * `POST /v1/targets/push`（入参 `{ request_id, agent_id, scope, candidate, verification, grant_ref? }`，返回 `WriteReceipt`）
     * `POST /v1/targets/rollback`（入参 `{ request_id, agent_id, scope, binding_id, expected_current, restore_ref, reason, grant_ref? }`，返回 `WriteReceipt`）
   * 扩展 `POST /v1/eval/run`：
     * 若传入 `run_id`，计算请求参数（除 `async` 外）的 JCS 摘要 `request_sha256`，查询 `eval_jobs WHERE source_id = ? AND run_id = ?`：
       * 若存在且 `request_sha256` 不同，返回 `409 request_id_conflict`。
       * 若存在且状态为终态（`completed` / `failed` / `timeout`），直接返回 `200` 与 `result_json`。
       * 若存在且状态为 `queued` 或 `running`：`async: true` 返回 `202 { job_id, state }`；`async: false` 等待该任务 Promise 完成后返回同一 `EvalRunResult`。

---

## 4. Phase 3：`@prismshadow/rsi-eval-cell` 与驱动层沙箱评测

### 4.1 候选资产沙箱注入（`packages/rsi-eval-cell/src/eval.ts`）

在 `runIsolatedCodexEval`（以及 `packages/rsi-adapter/src/drivers/codex/eval.ts`）中增加 `subject` 处理分支：

1. **基线模式（`subject.type === "baseline"`）**：
   * 读取沙箱内目标绑定的当前真实摘要，核对等于 `subject.base.digest`；若不一致返回 `409 binding_conflict`。
   * 记录 `actual_binding = subject.base`。
2. **候选模式（`subject.type === "candidate"`）**：
   * 先核对宿主基线等于 `subject.candidate.base`。
   * 在临时隔离目录（`CODEX_HOME` 或临时 workspace 副本）中调用 `applyTargetChange` 合成候选文件，核对合成后的摘要等于 `subject.candidate.candidate_digest`（不匹配返回 `422 verification_gate_failed` + `reason: "digest_mismatch"`）。
   * 将合成后的文件写入评测沙箱（绝不修改宿主正式目录），记录 `actual_binding = { binding_id, digest: candidate_digest, generation: base.generation }`。

### 4.2 四阶运行证据采集与回填

在评测及正常会话捕获（`packages/rsi-adapter/src/drivers/codex/skill-evidence.ts` 扩展为 `target-evidence.ts`）中生成 `TargetEvidenceEntry[]`：

1. `configured`：评测沙箱或宿主配置文件中存在该 `binding_id`。
2. `bound`：进程启动时实际加载了该 `binding_id`，且 `actual_digest` 已锁定。
3. `triggered`：从 rollout / trace 事件中观测到对应 Skill 被读取、Prompt 模板被渲染或 Loop 重试策略被触发。
4. `acted`：观测到受该 Target 支配的实际工具调用或重试动作，填入对应的 `call_id` 或 `record_index`。

采集完成后：
* 将 `target_evidence` 挂载到 `SnapshotHeader.target_evidence`（不计入 `content_sha256` 与 `metadata_sha256`）。
* 在 `EvalRunResult` 中返回 `actual_binding` 与 `target_evidence_sha256`。
* 当正式环境会话产生 `target_evidence` 时，Adapter 检索 `target_write_receipts` 中匹配 `(source_id, binding_id, applied_version.digest)` 的最近一条回执，将新证据追加至 `usage_evidence_json`。

---

## 5. Phase 4：`@prismshadow/rsi-server`（L3）实验编排与双密钥签发

### 5.1 L3 数据库迁移（`packages/rsi-server/src/db.ts`）

在 `MIGRATIONS` 中追加 `"2026-12-08-m4-targets"`：

```sql
ALTER TABLE rsi_sessions ADD COLUMN target_evidence_json TEXT;

ALTER TABLE rsi_experiments ADD COLUMN target_kind TEXT NOT NULL DEFAULT 'skill';
ALTER TABLE rsi_experiments ADD COLUMN target_id TEXT;
ALTER TABLE rsi_experiments ADD COLUMN binding_id TEXT;
ALTER TABLE rsi_experiments ADD COLUMN scope TEXT NOT NULL DEFAULT 'default';
ALTER TABLE rsi_experiments ADD COLUMN operation TEXT NOT NULL DEFAULT 'bind_artifact';
```

### 5.2 证明与发布授权签发（`packages/rsi-server/src/proof/`）

1. **`packages/rsi-server/src/proof/key-store.ts`**：
   * 支持 `verifier`（实验验证签名密钥）与 `publisher`（发布门禁授权签名密钥）两套独立 Ed25519 密钥对（默认自动生成并持久化在 `<dataDir>/keys/verifier.pem` 与 `<dataDir>/keys/publisher.pem`）。
2. **`packages/rsi-server/src/proof/issuer.ts`**：
   * 新增 `issueTargetProof(input, keyStore): IssueTargetProofResult`：复用现有覆盖率、对称性、回归检测与帕累托改进判定，签发自包含 `ProofRef`（`format: "target-proof/1"`，内联 `proof` 与 `signature`）。
   * 新增 `issuePublishGrant(input, keyStore): PublishGrant`：在实验通过门禁或人工审批通过后，使用 `publisher` 私钥签发带 `grant_id`、`expected_current`、`target_digest` 与默认 15 分钟 `expires_at` 的 `PublishGrant`。

### 5.3 `AdapterClient` 与 `ExperimentEngine` 升级

1. **`packages/rsi-server/src/client/adapter-client.ts`**：
   * 新增 `listTargets`、`pullTarget`、`pushTarget`、`rollbackTarget` 四个方法，并在 `runEval` 中透传 `run_id` 与 `subject`。
2. **`packages/rsi-server/src/experiments/engine.ts`**：
   * 协商逻辑：读取 `adapterClient.getInfo()`。若 `info.extensions?.targets?.version === "1"`，四阶段实验（`diagnose_eval -> diagnose -> propose -> holdout_eval`）统一使用 `targets.pull` 获取基线 `Asset` 与 `sections`，使用 `eval.run({ run_id, subject })` 跑盲测，并在部署时调用 `targets.push({ candidate, verification, grant_ref })`；若目标 Adapter 未声明 `extensions.targets` 且实验目标为 `skill`，自动走既有 `/v1/skills/*` 兼容路径。

---

## 6. Phase 5：实施顺序与验收门禁

按以下 4 个原子提交（或 PR）顺序推进，每步均可独立编译并通过测试：

1. **Step 1（`packages/rsi-protocol`）**：落地类型、哈希、`applyTargetChange` 与 `target-proof/1` / `PublishGrant` 验签。
   * 验收命令：`pnpm --filter @prismshadow/rsi-protocol test && pnpm --filter @prismshadow/rsi-protocol typecheck`
2. **Step 2（`packages/rsi-eval-cell` + `packages/rsi-adapter`）**：落地 `target_bindings` 惰性对账、三类 `TargetKindHandler`、`/v1/targets/*` 路由、`/v1/skills/*` 代次联动与 `eval.run` 的 `run_id` 幂等状态机。
   * 验收命令：`pnpm --filter @prismshadow/rsi-eval-cell test && pnpm --filter @prismshadow/rsi-adapter test`
3. **Step 3（`packages/rsi-server`）**：落地 L3 表迁移、`issueTargetProof`、`issuePublishGrant`、`AdapterClient` 新方法与通用 Target 实验状态机。
   * 验收命令：`pnpm --filter @prismshadow/rsi-server test`
4. **Step 4（全链路集成验收）**：在 `packages/rsi-adapter/test/` 与 `packages/rsi-server/test/` 新增端到端测试，覆盖：
   * `skill`（段落级 `replace_text` 与整包 `bind_artifact`）、`prompt`（`replace_text` 占位符守恒）、`loop`（`set_parameter` 边界检查）完整拉取、评测、写回与回滚；
   * 通过 `/v1/skills/push` 写入后，调用 `/v1/targets/pull` 验证 `generation` 单调递增；
   * 模拟进程在 `.rsi-staging` 切换中途崩溃，重启后自动对账恢复且相同 `request_id` 幂等返回同一 `WriteReceipt`。
   * 最终全仓门禁：`pnpm build && pnpm typecheck && pnpm test`。
