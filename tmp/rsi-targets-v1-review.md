# RSI 统一 Target 接口规范（targets/1）修订建议

本文档针对《RSI 统一 Target 协议 · Skill v1 兼容扩展》（2026-12-04 评审稿）提出 7 项具体修订建议。每项建议均对照已落地的 `/api/rsi/v1`（PRFC-0028）实现，给出问题根因与可直接合入规范的字段级改法。

## 1. 第 4 节与第 5 节：`ProofRef` 与 `grant_ref` 改为内联自包含签名载荷

评审稿第 4 节将 `ProofRef` 定义为 `{ format, ref, digest }`，并说明宿主通过可信查询或验签进行核验。第 5 节要求宿主核验独立发布方签发的 `grant_ref`。

### 问题根因

宿主 Adapter 通常运行在业务内网或开发者本地机器，不具备反向请求中心平台查询证明详情的网络条件。如果 `ProofRef` 与 `grant_ref` 仅传递引用 ID（`ref`），宿主在未联网状态下就无法读取 `base`、`candidate_digest`、`scope`、`verdict` 和 `expires_at`。这会破坏 `/api/rsi/v1` 现有的零外部 I/O、本地纯函数加 Ed25519 公钥验签门禁。

### 改动建议

按以下 3 步修改第 4 节与第 5 节的凭证结构：

1. 在 `ProofRef` 中增加内联证明载荷 `proof` 与签名字段 `signature`。常规请求必须内联携带完整 `proof` 对象。只有当证明体积超过 `limits.max_inline_asset_bytes` 且宿主声明支持出站拉取时，客户端才省略 `proof` 并由宿主按 `ref` 拉取。
2. 将 `grant_ref` 改为结构化的自包含签名对象 `PublishGrant`（或紧凑 JWS 字符串），由宿主使用本地受信公钥直接验签，并在本地 SQLite 账本中按 `grant_id` 记录单次消费。
3. 采用以下 JSON 结构定义 `ProofRef` 与 `PublishGrant`：

```json
{
	"verification": {
		"format": "target-proof/1",
		"ref": "prf_01j9x8k2m4",
		"digest": "85a28ed42a5d44b4bf9e6a267cd0dbde85cad04e5fe235fed844a654213ebbbf",
		"proof": {
			"issuer": "rsi-verifier",
			"source_id": "codex-dev-laptop",
			"agent_id": "coder",
			"target_id": "retry.max_attempts",
			"binding_id": "provider_retry",
			"contract_version": "1",
			"scope": "repo:demo",
			"base": {
				"binding_id": "provider_retry",
				"digest": "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
				"generation": 4
			},
			"candidate_digest": "f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5",
			"benchmark_digest": "69b2080f344fd0952d8e726cd6b9f112fa72c026e7122878c2179a8f6f651e0f",
			"environment_digest": "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff",
			"gate_digest": "ffeeddccbbaa00998877665544332211ffeeddccbbaa00998877665544332211",
			"baseline_run_ids": ["r-base-1", "r-base-2"],
			"candidate_run_ids": ["r-cand-1", "r-cand-2"],
			"verdict": "pass",
			"expires_at": "2026-12-15T00:00:00.000Z"
		},
		"signature": {
			"alg": "ed25519",
			"key_id": "verifier-key-2026",
			"value": "base64url_ed25519_signature"
		}
	},
	"grant_ref": {
		"grant_id": "grt_99887766",
		"action": "push",
		"agent_id": "coder",
		"scope": "repo:demo",
		"binding_id": "provider_retry",
		"expected_current": {
			"binding_id": "provider_retry",
			"digest": "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
			"generation": 4
		},
		"target_digest": "f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5",
		"expires_at": "2026-12-09T00:00:00.000Z",
		"signature": {
			"alg": "ed25519",
			"key_id": "publisher-key-2026",
			"value": "base64url_ed25519_signature"
		}
	}
}
```

## 2. 第 1 节与第 4 节：补齐 `replace_text` 的字节级段落锚点契约

评审稿第 1 节规定 `skill` 与 `prompt` 使用 `replace_text` 修改具名段落。第 4 节规定平台与宿主各自对 `base` 的完整资产应用 `change`，并核对 `candidate_digest`。

### 问题根因

Markdown 文件（`skill`）与模板文件（`prompt`）的具名段落如果没有字节级边界定义，平台与宿主在各自执行 `replace_text` 时极易产生 1 个字节以上的差异。常见差异包括是否保留 Markdown 标题行、段落末尾保留几个空行，以及 Windows `\r\n` 与 LF `\n` 换行符转换。任何一处字节差异都会导致双方算出的 `candidate_digest` 不一致，使 `POST /v1/targets/push` 报 `422 digest_mismatch`。

### 改动建议

在第 4 节 `Asset` 与 `Change` 中明确以下合成规则：

* 文本归一化规则：计算段落偏移量前，所有 UTF-8 文本文件统一将 `\r\n` 归一化为 `\n`。
* 显式段表结构：当 `Target` 支持 `replace_text` 时，`POST /v1/targets/pull` 返回的 `Asset` 必须附带 `sections` 映射表，声明每个 `target_id` 所在的相对文件路径（`rel_path`，仅 `skill` 必填）、UTF-8 起始字节偏移 `start_byte`、结束字节偏移 `end_byte` 以及该切片的 `section_sha256`。
* 纯字节切片替换：应用 `replace_text` 时，合成函数仅将 `[start_byte, end_byte)` 区间内的 UTF-8 字节替换为 `change.value` 的 UTF-8 字节，不隐式添加或删除区间外的换行符。

```json
{
	"asset": {
		"kind": "skill",
		"format": "skill-bundle/1",
		"digest": "3f9a...",
		"body": {
			"name": "review-helper",
			"kind": "skill",
			"content_sha256": "3f9a...",
			"files": [
				{
					"rel_path": "SKILL.md",
					"encoding": "utf8",
					"content": "---\nname: review-helper\n---\n\n## Verify\nCheck tests.\n"
				}
			]
		},
		"sections": {
			"verify_step": {
				"rel_path": "SKILL.md",
				"start_byte": 39,
				"end_byte": 51,
				"section_sha256": "7c4d..."
			}
		}
	}
}
```

## 3. 第 3.1 节：将四阶运行证据移至 `SnapshotHeader` 顶层

评审稿第 3.1 节要求扩展运行证据携带在事件元数据中，同时要求新增域不能改变旧快照的序列化或摘要。

### 问题根因

上述两项要求在现有 `/api/rsi/v1` 哈希公式下互相冲突。在 PRFC-0028 中，`content_sha256` 是对快照内全部有效 `records`（`AmspRecord[]`）执行 RFC 8785（JCS）规范化后计算的 SHA-256。如果宿主直接往单条 `AmspRecord` 内部写入 `run_id`、`binding_id` 和 `actual_digest`，同一会话在附加证据前后的 `content_sha256` 必然改变。

### 改动建议

将运行证据的传输位置对齐现有 `skill_evidence` 的设计：

* 在 `SnapshotHeader`（即 `SessionSnapshot` 顶层）新增可选数组 `target_evidence?: TargetEvidenceEntry[]`。每条记录通过可选的 `call_id` 或 `record_index` 指向具体的 `AmspRecord`。
* 将 `target_evidence` 明确排除在 `content_sha256` 与 `metadata_sha256` 的哈希输入之外。
* 在 `POST /v1/eval/run` 的响应和 `target-proof/1` 证明中，单独对 `target_evidence` 计算 JCS 摘要并锁定。

```json
{
	"target_evidence": [
		{
			"run_id": "r-candidate",
			"target_id": "retry.max_attempts",
			"binding_id": "provider_retry",
			"expected_digest": "f6e5...",
			"actual_digest": "f6e5...",
			"coverage": "acted",
			"call_id": "call_429_retry_1"
		}
	]
}
```

## 4. 第 3.3 节与第 4 节：定义 `BindingVersion.generation` 的惰性对账规则

评审稿第 4 节规定 `BindingVersion.generation` 单调递增，包含回退和外部改动。第 3.3 节规定任何旧路由（`skills.push` 与 `skills.rollback`）写入都必须推进新接口可见的绑定代次。

### 问题根因

用户可能直接在宿主终端手动修改 `SKILL.md` 或配置文件，且修改时 Adapter 进程可能并未运行。如果没有常驻文件监控守护进程，规范需要定义宿主在何时检测外部改动并推进 `generation`，否则不同 Adapter 的代次表现会失步。

### 改动建议

在第 4 节补充 `generation` 的确定性惰性对账状态机：

1. 宿主在本地 SQLite 中维护统一的 `target_bindings` 表，主键为 `(source_id, agent_id, scope, binding_id)`，存储 `last_digest` 与整数 `generation`。
2. 每次执行 `targets.pull`、`skills.pull`，或在 `targets.push`、`targets.rollback`、`skills.push`、`skills.rollback` 持有文件锁复核时，宿主先计算底层物理资产当前的 `actual_digest`。
3. 如果表中尚无该 `binding_id` 的记录，宿主插入初始行 `last_digest = actual_digest, generation = 1`。
4. 如果表中已有记录且 `actual_digest !== last_digest`（无论是因为刚才完成了协议写入、回滚，还是发生了宿主外部手动修改），宿主在同一 SQLite 事务内更新 `last_digest = actual_digest, generation = generation + 1`。

## 5. 第 3.3 节：补齐 `eval.run` 的异步任务机制与 `run_id` 幂等状态流转

评审稿第 3.3 节规定扩展 `eval.run` 按 `run_id` 与请求摘要幂等，重复调用复用同一运行，但表中仅列出了同步返回 `200` 的字段。

### 问题根因

单次 Agent 评测耗时通常在数十秒到十余分钟，同步 HTTP 请求容易被反向代理或客户端超时中断。现有 `/api/rsi/v1` 已通过 `async: true` 返回 `202 Accepted`（携带 `job_id`）并配合 `GET /v1/eval/jobs/{job_id}` 轮询解决超时问题。评审稿需要补齐 `run_id` 幂等与异步 `job_id` 的映射关系。

### 改动建议

在第 3.3 节补充以下规则：

* 保留请求参数 `async?: boolean`（默认 `false`）与轮询路由 `GET /v1/eval/jobs/{job_id}`。
* 宿主按 `(source_id, run_id)` 持久化请求参数的 JCS 摘要 `request_sha256` 与对应的 `job_id`。
* 当客户端携带相同 `run_id` 再次调用 `POST /v1/eval/run` 时，宿主按以下 3 条分支响应：
  * 如果本次请求的 `request_sha256` 与已记录值不同，返回 `409 request_id_conflict`。
  * 如果 `request_sha256` 相同且运行已处于终态（`completed`、`failed` 或 `timeout`），直接返回 `200` 与已持久化的 `EvalRunResult`。
  * 如果 `request_sha256` 相同且运行仍处于 `queued` 或 `running` 状态，当请求带 `async: true` 时返回 `202 { job_id, state }`，当请求不带 `async: true` 时挂起等待该运行结束并返回同一 `EvalRunResult`。

## 6. 第 3.1 节与第 7 节：对齐 `/api/rsi/v1` 已落地字段名与错误码

评审稿第 2 节声明既有 v1 方法继续遵循原请求格式、默认值和错误信封，但第 3.1 节与第 7 节出现了多处字段重命名。

### 问题根因

修改已上线接口的字段名与错误码会迫使平台和宿主同时维护两套解析分支。具体不一致处如下表所示：

| 位置 | 评审稿写法 | PRFC-0028 已落地写法 |
|---|---|---|
| `POST /v1/traces/push` 请求 | `snapshot`（delta 模式）、`added_records` | `header`（delta 模式）、`append_records` |
| `POST /v1/traces/push` 响应 | `accepted`、`stored_revision`、`content_sha256` | `accepted`、`stored_revision`、`sync` |
| `POST /v1/hooks` 请求 | `events[]` | `event`（单数 `"Stop" \| "SessionEnd"`） |
| `DELETE /v1/hooks/{hook_id}` 响应 | `hook_id`、`uninstalled`、`restored_paths[]` | `hook_id`、`removed`、`purged_count` |
| `POST /v1/traces/list` 响应 | 未明确列名，提及包含修订信息 | `sessions`、`page`、`page_size`、`has_more` |
| 幂等冲突错误码（409） | `idempotency_conflict` | `request_id_conflict` |
| 门禁与校验失败错误码（422） | `schema_invalid`、`digest_mismatch`、`proof_invalid` | `verification_gate_failed` |

### 改动建议

* 第 3.1 节所有既有 `/api/rsi/v1` 接口的请求与响应字段名完全沿用上表右侧的 PRFC-0028 已落地定义。
* 第 7 节错误码仅增量新增 3 个通用目标专属错误码：`target_not_found`（404）、`ref_expired`（410）和 `binding_conflict`（409）。
* 幂等键冲突统一使用 `request_id_conflict`（409）。Schema 校验失败、候选摘要不匹配与证明无效统一使用 `verification_gate_failed`（422），并在 `error.details.reason` 中通过枚举值 `"schema_invalid"`、`"digest_mismatch"`、`"proof_invalid"` 区分具体原因。

## 7. 第 3.2 节与第 4 节：明确 `scope` 发现机制与 `usage_evidence` 回填方式

评审稿第 3.2 节将 `scope` 列为 `targets.pull`、`targets.push` 和 `targets.rollback` 的必填字段。第 4 节规定 `WriteReceipt` 包含 `usage_evidence[]`。

### 问题根因

1. 客户端在首次调用 `targets.pull` 前，无法从 `GET /v1/info` 或 `POST /v1/targets/list` 中得知宿主合法的 `scope` 值（例如是 `"repo:demo"` 还是 `"default"`）。
2. `POST /v1/targets/push` 在完成文件或配置切换时立即返回 `WriteReceipt`。此时新会话尚未产生，同步返回的 `usage_evidence` 必定为空数组 `[]`。文档未说明平台后续通过哪个调用读取回填后的 `usage_evidence`。

### 改动建议

* 在 `GET /v1/info` 的 `extensions.targets` 中增加 `scopes: string[]` 与 `default_scope: string`。同时在 `POST /v1/targets/list` 返回的每个 `Target` 对象中增加 `scope: string` 字段。
* 在第 3.2 节补充说明：`POST /v1/targets/push` 首次写入成功时返回的 `WriteReceipt.usage_evidence` 固定为 `[]`。当后续新任务执行并产生绑定证据后，平台使用相同的 `(agent_id, request_id)` 与原请求参数重调 `POST /v1/targets/push`（触发第 4 节规定的“相同 `request_id` 同参数重查返回同一操作的最新回执”），或通过新增的 `POST /v1/targets/receipt` 路由拉取更新后的 `usage_evidence[]`。
