# 第五步 · 从 GitHub Release 导入 Harbor 题库

工作台继续调用 `POST /console/v1/benchmarks/import`。服务端下载公开附件并暂存，用户确认后题库才会出现在项目里。第四步的历史会话选择和第三步的 Skill 备份保持原流程。

## 预检与确认

所有请求都使用同一项目和控制台令牌。第一次请求示例如下，链接仅作格式示意。

```json
{"format":"workbench_source","github_url":"https://github.com/OWNER/REPO/releases/tag/v1","preview":true}
```

支持 `/releases/tag/<tag>`、`/releases/latest`、`/releases/download/<tag>/<name>.zip` 和 `/releases/latest/download/<name>.zip`。可选的 `benchmark_id` 默认取附件文件名去掉扩展名并规范化。保留相同的请求字段，按响应体的 `status` 继续。

| 响应 | 工作台操作 |
| --- | --- |
| 200 · `select_asset` | 从 `release_assets` 展示附件名、版本和大小。用户选择后在原请求中增加数字 `asset_id`。只有一个可用附件时直接下载。 |
| 202 · `downloading` 或 `extracting` | 记住 `release_job`，在原请求中带上它，每 1–2 秒轮询一次。下载进度取 `downloaded_bytes / release_asset.size`，解包时显示阶段。 |
| 200 · `published` | 展示附件版本、训练和测试数量及摘要。此时 `format=harbor`、`grading=harbor_ref`、`runtime_verified=false`。附件摘要为 `release_asset.sha256` 的 64 位十六进制值，保留服务端返回的 `split`。 |
| 用户确认 | 使用同一 `release_job`，将 `preview` 改为 `false`，带上预检结果中的 `content_sha256` 和 `split_digest`，请求字段名分别为 `expected_content_sha256` 和 `expected_split_digest`。201 返回原有的 `{benchmark}`。 |
| 用户取消 | 用 `preview:true`、`release_job` 和 `cancel:true` 取消，返回 `cancelled`。预检结果保留 15 分钟。过期或服务重启后需重新预检。 |

Release 请求不发送 `snapshot_sha`、客户端 `split` 或上传文件。普通 GitHub 仓库和目录仍使用原有的提交 SHA。若返回 `benchmark_in_use`，请更换题库 ID 重新导入。同版本同划分可复用。错误说明取 `error.message`。

## 题包与执行环境

- ZIP 附件须有 GitHub SHA-256 摘要，最大 1 GiB，展开最多 2 GiB、5000 个文件。仅导入顶层或一层包装目录下唯一的 `benchmark/`，忽略同级 `skills/`。
- 题包需包含 2–200 个 Harbor 任务，每题都有 `task.toml`、`instruction.md`、`tests/test.sh` 和 `environment/Dockerfile`。以 `train/` 和 `test/`、任务元数据或 `selection/*.tsv` 明确每题分组，各来源须一致。请勿再放置单独的 `split.json`。
- 每题可附一份 UTF-8 评分说明，文件名为 `rubric.md` 或 `rubric/README.md`。题库快照保留原文，缺省时显示 Harbor 验证器说明。实际评分继续使用该题的验证器。Release 导入不需要配置[本地题库目录](cli.md#harbor-subsets)。
- 确认后，服务端在 `<dataDir>/benchmarks/<project>/<benchmark_id>/.rsi/` 中保留 `release/` 和 `harbor.json` 的逐题映射。导入过程不会执行脚本、安装 Skill 或启动实验。执行机须能读取已授权的题包。运行时仍由[外部 Agent](external-handoff.zh.md)按当前阶段获准的题号调用隔离评测器，评分文件和参考答案只供评测端使用。
