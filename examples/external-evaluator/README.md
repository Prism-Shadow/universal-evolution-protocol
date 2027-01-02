# 外部批量评测

将已领取的一组实验输入分成独立试次，在一台可信执行机上调用已配置的 Student 执行器和独立评分器。外部 Agent 按算法登记候选、选版、冻结和完成。UEP 保存授权、计划和成绩。适用于 Node.js 24 的仓库检出版本。

## 运行

先按[交接说明](../../docs/rsi/external-handoff.zh.md)完成领取。严格模式还须通过实测预检。在绑定工作台后端的同机同账号运行工具。管理员用绝对路径预先配置执行环境，禁止从题包、候选文本或对话参数加载模块。

| 环境变量 | 内容 |
| --- | --- |
| `UEP_HANDOFF_FILE` | 可选。显式指定本机私有连接文件，省略时沿用 UEP Skill 的工作台绑定 |
| `UEP_EVALUATION_DIR` | 独占、持久、权限 0700 的本地数据目录，所有批次和续期使用同一目录 |
| `UEP_EVALUATOR_MODULE` | 预先安装的可信执行器模块，负责对接本地 Harbor 或已有 Adapter 和评分器 |

## Harbor 与 Codex CLI

参考模块 `harbor.mjs` 适用 Linux、Harbor 0.27.0、Rootless Docker 与 Compose、Codex CLI 和单文件 `SKILL.md`。每次作答启动一个单题作业。题目提供 `instruction.md`、`task.toml`、`environment/Dockerfile` 和 `tests/test.sh`。原生 verifier 以 0–1 的 reward 计分，满分通过。多步任务和其他通过标准需使用对应驱动。

在可信执行机上构建协议包。给批次工具配置以下环境变量。模型认证文件须归运行账号所有，权限 0600，仅供本次实验使用。操作员须事先核对题包和镜像来源，限制容器网络和资源，确保 Student 无法读取评分器、参考答案和其他任务。请把题库挂载为只读，放在工作目录之外。

```sh
pnpm --filter @prismshadow/rsi-protocol build
export UEP_EVALUATOR_MODULE="$PWD/examples/external-evaluator/harbor.mjs"
export UEP_EVALUATION_DIR=/data/uep/evaluations
export UEP_HARBOR_CONFIG=/data/uep/harbor.json
export UEP_HARBOR_AUTH_FILE=/run/uep/codex-auth.json
export DOCKER_HOST="unix://$XDG_RUNTIME_DIR/docker.sock"
```

严格复现实验的 `UEP_HARBOR_CONFIG` 示例。替换本机路径和服务地址。选用[Office 80 环境清单](../office80-skillopt/environment.json)时保持文件原始字节。

```json
{
  "harbor_bin": "/data/harbor/bin/harbor",
  "benchmark_dir": "/data/uep/benchmarks/project/office80-1229",
  "environment_file": "/data/uep/environment.json",
  "base_url": "https://provider.example.invalid/api/openai",
  "max_concurrency": 2,
  "cpus": 2,
  "memory_mb": 4096
}
```

- `benchmark_dir` 指向第五步导入后的目录，含 `.rsi/harbor.json` 和 `.rsi/split.json`。Release 题包默认使用 `.rsi/release`。本地导入使用原目录，迁移时可以在配置中指定原始题包副本的 `task_root`，保留相对目录。无法唯一对应到原任务的自定义题号和评分说明会被拒绝。
- 普通模式可用已核准的 `benchmark_files_sha256` 代替 `environment_file`。用 `node examples/external-evaluator/harbor.mjs fingerprint /data/benchmark` 在可信源目录计算，覆盖评分器和输入文件。原始题包指纹、ZIP 摘要、UEP 快照摘要各自独立。
- `max_concurrency` 默认 2，计划并发超过此上限时停止。按预算核定 `cpus` 和 `memory_mb`，省略时沿用题目设置。GPU 数量为 0。可用绝对路径 `compose_file` 指定管理员维护的 Docker Compose 覆盖文件。模型端点使用 HTTPS Responses API。计划须明确 provider、模型、思考强度和 CLI 版本。

### 分机部署

Mac 只打开画布。将工作台后端、UEP Skill、批次工具、题包、Docker 和检查点放在同一台执行机，通过已有私有转发访问工作台。外部 Agent 通过受控命令调用工具，仅接收允许的输出。模型无权访问执行机的原始目录或 Docker 套接字。后端留在另一台机器时，现有工具不会远程派题，不能直接复制本机连接文件代替部署。

### 检查与运行

以下命令从仓库根目录运行。`H` 为第六步的实验编号。每次 `run` 运行到本批结束或遇到错误。运行中可在另一终端用 `status` 查询。

```sh
tool=examples/external-evaluator/evaluate.mjs
# 领取后先核对本机配置、版本和文件。此命令不启动容器或模型，不代替协调者上报预检。
node "$tool" check "$H"
# 只有获准运行且完成所需预检后才运行以下命令
node "$tool" run "$H" train baseline
node "$tool" status "$H" train baseline
trial=$(node "$tool" status "$H" train baseline | jq -r '.training[0].trial_id')
node "$tool" evidence "$H" train baseline "$trial"
node "$tool" regrade "$H" train baseline
# 外部 Agent 已登记 V2 后
node "$tool" run "$H" train candidate V2
# 外部 Agent 已冻结 V2 后
node "$tool" run "$H" test baseline
node "$tool" run "$H" test candidate V2
```

若冻结 V0，最后一行省略 V2，仍需独立测两组。只有冻结计划明确允许的中间版本可加入测试。最后由 Agent 登记 `complete`。已过期的授权需先在原计划下重新授权和领取，用新编号继续。

- `total` 是计划次数，`queued` 等待派发，`running` 正在答题，`unresolved` 表示中断后作答结果待核对。累计 `answered` 含已交付产物，`graded` 有有效成绩，`missing` 缺分，`reported` 为已登记试次（含缺分）。累计值有重叠。
- 训练组 `status` 返回已确认试次的成绩、用量和动作摘要。冻结前按试次调用 `evidence` 查看脱敏题面、工具类别、文件格式、退出码、错误类别、末条可见答复和得分。最多 64 条事件，题面和答复分别限 4096、2048 字符。摘要采用启发式分类，节选缺失的行为记为未知。仅将当前父版的材料作为数据交给 Teacher。测试组只返回计数。
- 每批按计划并发上限分组，每组派发前重新核对授权，撤销后停止派发后续组。已在途的任务需执行器管理。画布统计已上报成绩，执行机上用 `status` 查实际队列。
- 同一计划只运行一个写入进程。不要手工重复上报。重发同一条 `run` 时先原样补交未确认的回执，再按原试次 ID 恢复。无法确认是否已作答时停止。Harbor 原始记录在 `UEP_EVALUATION_DIR/harbor/<trial_id>/job`。核对 Codex rollout 的版本、provider、模型和思考强度，核对成功读取指定 Skill 的完整输出。严格要求读取时，缺证据即停止。
- 有效的超时成绩保留。评分异常登记为 `null`，不补零。`regrade` 先重读原生结果，仅在产物清单和文件指纹未变化时调用 Harbor 的独立复评。需要支持 separate 模式的 verifier。无法重放时保留缺分，不再调用 Student。
- 固定项目计划的 `dynamic_trials=false`，只允许原版、一个训练候选和两组独立测试。`max_trials` 是作答上限。缺分仅能按原试次引用执行 `regrade`，不可用 `retry` 替换。每个分组开始前核对整个计划的本机检查点。若发现旧版补答，停止派题并核对历史记录。原件丢失、检查点不一致或需要新答案时，请另行审阅新计划。
- 只有计划允许补答，且取得用户对该训练试次的单独授权后，才可使用 `retry`。执行端为本次命令设置 `UEP_APPROVED_RETRY_TRIAL_ID`，值为已确认缺分的原试次编号，再调用 `node "$tool" retry "$H" train candidate V2`（原版用 `train baseline`）。执行器只为该题该遍新建一次作答，保留原记录。重复授权同一编号、有效成绩和测试题均拒绝。若中断，先查 `status`，按原流程恢复已启动的试次。
- 数据目录按计划保存 SQLite 检查点，`traces/<trial_id>` 是对应试次的逻辑引用。保留检查点和原产物直到完成审阅。每个计划固定一台执行机，未提供跨机互斥、跨实验基线复用或独立认证，外部成绩仍为 `verified:false`。

## 执行器模块

按执行环境接入一次，可跨实验复用。模块导出异步 `prepare(inputs)`，核对本机题包、分组、运行时、指令、评分器和隔离能力，不匹配时抛错。返回以下对象。

| 成员 | 契约 |
| --- | --- |
| `identity` | 非空字符串，绑定执行环境和评分器的稳定摘要。各组及复评须完全一致 |
| `answer({case_id, repeat, trial_id, skill_text})` | 按试次 ID 去重，在独立环境注入该版本，返回不可变产物引用 `artifact` 和实际观测的 `evidence`、用量、耗时、训练 `trace`。不向 Student 传入评分器等私有内容 |
| `recover({case_id, repeat, trial_id})` | 可选。只找回同一试次的原始结果，返回与 answer 相同的对象。找不到时停止核对 |
| `grade({case_id, repeat, trial_id, artifact, regrade})` | 用原评分器独立判分，返回 0–100 的 `score` 及可选布尔值 `passed`。空值、非法分数或异常均记作缺分 |

命令行 `run` 派发新作答前，通过原上报接口发送一次[首批派题通知](../../docs/rsi/experiment-api.zh.md#阶段与进度)。只读查询、复评及已全部登记的分组不会发送派题通知，通知不增加计分次数。

试次证据格式见 [UEP Skill](../../skills/uep/SKILL.md)。短轨迹 `trace` 只收动作和状态。可选的 `training_evidence` 按[训练证据字段](training-evidence.mjs)过滤，仅保存在本机。模块可另行导出 `checkDeployment(inputs)` 用于 `check`，此时没有分组或测试题输入。

[端到端用例](../../packages/rsi-server/test/external-skill-flow.test.ts)包含可运行的模拟模块及真实 Skill CLI 调用。[批次用例](../../packages/rsi-server/test/external-evaluator.test.ts)覆盖 30 训、50 测、各三次，模拟断点、丢失回执和原产物复评。

```sh
pnpm --dir packages/rsi-server exec vitest run test/external-evaluator.test.ts test/external-skill-flow.test.ts test/external-harbor.test.ts test/harbor-benchmark.test.ts
node --test scripts/test/harbor-result.test.mjs scripts/test/training-evidence.test.mjs
```

[Harbor 模拟联调](../../packages/rsi-server/test/external-harbor.test.ts)使用真实题库导入、检查点、原生格式解析和成绩登记，进程调用使用替身。真实冒烟需另行授权，先用独立小计划、并发 1、一道训练题，核对模型、Skill 读取、原生 reward 与登记分数，重复同一命令确认没有第二次作答。正式实验保持原计划与划分。
