# Universal Evolution Protocol（RSI API）

[English](README.md)

**RSI API**（*Recursive Self-Improvement API*，路由前缀 `/api/rsi/v1`）是一套面向编码 Agent 的跨 Harness 可验证自进化协议，用于将外部 Agent Harness（Codex CLI、Claude Code、OpenCode 及自定义 HTTP Adapter）接入离线评测与自进化平台，确保候选 Skill 仅在隔离基准上经客观证明优于基线并通过确定性闸门后，才允许备份并原子写回。

- **协议规范**：[PRFC-0028：RSI API（中文版）](docs/PRFC-0028-rsi-api.zh.md) · [PRFC-0028: RSI API (English)](docs/PRFC-0028-rsi-api.md)
- **交互式协议展示页**：[https://prism-shadow.github.io/universal-evolution-protocol/](https://prism-shadow.github.io/universal-evolution-protocol/)（源码位于 [`landing/`](landing/)）
- **相关生态**：[PenguinHarness](https://github.com/Prism-Shadow/penguin-harness) · [AMSP](https://penguin.ooo/amsp)
- **实现参考**：[独立 Codex CLI Adapter](examples/codex-cli-adapter/)包含可运行的契约检查和与 PRFC 的接口差异。

---

## 为什么需要 RSI API

让模型直接修改自己的 `SKILL.md` 并不难，难的是**证明改完之后确实更好、且没有在其他场景引入回归**。RSI API 将这一过程固化为「三层架构、六步闭环」：

1. **L1 外部 Harness**：照常运行，观察型 Hook 保持空 `stdout`、`exit 0`，主流程零阻塞。
2. **L2 薄 Adapter 边界**：部署在来源机器上，暴露 `/api/rsi/v1` 契约，将原生日志或 RPC 流归一化为版本化 `SessionSnapshot`，维护断网本地持久队列、单调分配 `revision`，并在写回 Skill 前执行 8 步确定性 `VerificationProof` 校验。
3. **L3 RSI 内部平台**：在物理隔离的 `rsi_*` 表空间沉淀快照、冻结并 pin Benchmark、在隔离环境中基于基线 `v0` 离线迭代候选包 `v1`，并签发密码学摘要保护的 `VerificationProof`。

### 五条架构不变量

1. **观察型采集永不阻塞**：观察型 Hook 绝不阻塞外部对话轮次，也不因平台离线而影响宿主会话。
2. **单一写者分配与版本仲裁**：`traces.pull` 内部导入与 `traces.push` 共用同一合并路径，按单调 `revision` 与双摘要（`content_sha256`、`metadata_sha256`）仲裁，旧版永不覆写新版。
3. **缺口显式表达而不造假**：五域四态可见性（`available` / `partial` / `unavailable` / `unknown`）；`unknown` 与 `unavailable` 必须省略业务字段并附 `Gap`，严禁派生为 `0` 或 `[]`。
4. **先验后写的原子写回与可回滚**：`skills.push` 强制执行 8 步 `VerificationProof` 校验、`base_hashes` 乐观锁、暂存目录备份与原子 `rename` 替换，并支持 `skills.rollback` 一键原子恢复。
5. **评测隔离与评分细则防泄题**：Benchmark 私有测试用例与评分细则严禁经由 `RsiError`、`repair_hint` 或 `details` 回流给优化或修复 Agent。

## 仓库结构

```text
.
├── docs/
│   ├── PRFC-0028-rsi-api.zh.md     # RSI API v1 协议规范（中文）
│   └── PRFC-0028-rsi-api.md        # RSI API v1 协议规范（英文）
├── landing/                        # 独立可运行的交互式协议展示页（React 19 + Vite + Tailwind CSS 4）
│   ├── public/og-rsi-api.png       # 分享卡片图（1200×630）
│   ├── src/                        # 协议类型、回放引擎、三层动态架构图、交互式契约浏览器
│   └── test/                       # 演示数据与状态机回放 Vitest 测试集
└── .github/workflows/
    └── deploy-pages.yml            # 落地页 CI（typecheck / test / build）与 GitHub Pages 自动部署
```

## 落地页本地开发

环境要求：Node.js `>= 22`（已在 `24` 验证）与 `pnpm` `9.x`。

```bash
cd landing
pnpm install
pnpm dev        # 启动本地开发服务器（http://localhost:7366）
```

运行类型检查、单元测试与生产构建：

```bash
cd landing
pnpm typecheck
pnpm test
pnpm build
```

## 路线图

- **M0 · 规范定稿与展示页（当前）**：冻结 PRFC-0028 v1 协议契约、RFC 8785 JCS 规范化哈希公式与交互式展示页。
- **M1 · 协议核心库与一致性测试套件**：落地 TypeScript 契约校验、JCS 哈希计算、8 步 `VerificationProof` 校验器、标准测试向量与接收端合并/pin 引擎。
- **M2 · 参考 Adapter 实现**：提供通用 `/api/rsi/v1` 薄 Adapter SDK 并完成首轮 Codex CLI（`0.172.0`）端到端闭环验证。
- **M3 · 多 Harness 扩展与工作台集成**：扩展 Claude Code、OpenCode 与自定义 HTTP Adapter，对接工作台界面。

## 开源协议

基于 [Apache License 2.0](LICENSE) 开源。
