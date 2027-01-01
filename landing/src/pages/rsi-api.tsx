import {
  ArchitectureFigure,
  SequenceFigure,
  DecisionFigure,
} from "../sections/rsi-api/figures";
import { useEffect, useState } from "react";
import { useSiteLocale } from "../ui";
import { CodeCard } from "../components/code-card";
import { useDocumentMeta } from "../lib/document-meta";
import { localizedDoc, REPO_URL } from "../lib/links";
import { RSI_ADAPTER_URL } from "../lib/rsi-api-quickstart";
import { RsiApiContract } from "../sections/rsi-api/contract";
import "./reference.css";

const sections = [
  ["connect", "接入与认证", "Authentication"],
  ["contract", "接口与数据模型", "API catalog"],
  ["sources", "来源与题库", "Sources & benchmarks"],
  ["plan", "计划与授权", "Plan & authorize"],
  ["claim", "领取与取数", "Claim & inputs"],
  ["scores", "计分与进度", "Scoring & progress"],
  ["review", "审阅与写回", "Review & deploy"],
  ["errors", "错误处理", "Error handling"],
] as const;

const binding = { plan_id: "<plan_id>", handoff_id: "<handoff_id>" };
const json = (value: object) => JSON.stringify(value, null, 2);
const proposal =
  "https://github.com/lzh368/universal-evolution-protocol/blob/75910ffc2855765d57312712fb4a25e42f671688/docs/rsi/";

export function RsiApiPage() {
  const { locale } = useSiteLocale();
  const zh = locale === "zh";
  const t = (cn: string, en: string) => (zh ? cn : en);
  const title = (i: number) => sections[i][zh ? 1 : 2];
  const [active, setActive] = useState<string>("connect");
  const summary = t(
    "Adapter 提供会话和 Skill。Workbench 管理题库与实验。新版交接流程由外部 Agent 执行优化并回传成绩。",
    "Adapters expose sessions and skills. Workbench manages benchmarks and experiments. In the proposed handoff, an external agent runs optimization and reports scores.",
  );
  useDocumentMeta("RSI API · UEP", summary, {
    image: "og-rsi-api.png",
    imageAlt: "RSI API",
  });

  useEffect(() => {
    const update = () => {
      const current = sections.filter(
        ([id]) =>
          (document.getElementById(id)?.getBoundingClientRect().top ??
            Infinity) <= 145,
      );
      setActive(current.at(-1)?.[0] ?? "connect");
    };
    document.getElementById(location.hash.slice(1))?.scrollIntoView();
    update();
    window.addEventListener("scroll", update, { passive: true });
    return () => window.removeEventListener("scroll", update);
  }, []);

  return (
    <div className="reference">
      <nav aria-label={t("文档目录", "Contents")}>
        {sections.map(([id], i) => (
          <a
            href={`#${id}`}
            key={id}
            aria-current={active === id ? "location" : undefined}
          >
            <small>0{i + 1}</small>
            {title(i)}
          </a>
        ))}
      </nav>
      <div className="guide">
        <span className="edition">UEP 0.3.5　/　HTTP v1</span>
        <h1>RSI API</h1>
        <p>{summary}</p>
        <a
          href={localizedDoc(
            REPO_URL + "/blob/main/docs/rsi/rsi-api.md",
            locale,
          )}
        >
          {t("阅读 v1 规范", "Read the v1 reference")} ↗
        </a>
        <section id="connect">
          <h2>{title(0)}</h2>
          <ArchitectureFigure />
          <p>
            {t(
              "先用具备 control:read 的 control 令牌探测本机 Adapter。检查返回的能力声明，再请求可用接口。POST 正文使用 application/json。",
              "Probe the local adapter with a control token scoped to control:read. Check advertised capabilities before calling optional methods. Send POST bodies as application/json.",
            )}
          </p>
          <CodeCard
            code={`curl -fsS ${RSI_ADAPTER_URL}/info \\\n  -H "Authorization: Bearer $RSI_CONTROL_TOKEN"`}
          />
          <p>
            {t(
              "接收端默认监听 127.0.0.1:7373。POST /v1/traces/push 使用绑定来源的 ingest 令牌和 traces:push 权限。/console/v1 另用控制台凭据。切勿在 Prompt 中传递凭据。为 SDK 示例单独配置控制令牌。跨机连接请使用 TLS 反向代理或 SSH 隧道。",
              "The receiver listens on 127.0.0.1:7373 by default. POST /v1/traces/push requires a source-bound ingest token with traces:push. Use separate console credentials for /console/v1. Keep credentials out of prompts. Give SDK examples their own control token. Use a TLS reverse proxy or an SSH tunnel between machines.",
            )}
          </p>
        </section>
        <RsiApiContract />
        <section id="sources">
          <h2>{title(2)}</h2>
          <p>
            {t(
              "确认连接器和来源后，选定 Skill 版本，只读取获准使用的会话。按 ID 复用题库，或先预览再导入，核对训练与测试划分。",
              "Confirm the connector and source, pin a skill version and read only authorized sessions. Reuse a benchmark by ID or preview an import. Check the train/test split.",
            )}
          </p>
          <CodeCard
            label="HTTP"
            code={`GET  /console/v1/sources
GET  /v1/skills
GET  /v1/traces
GET  /v1/traces/{session_id}
GET  /console/v1/benchmarks/{id}
POST /console/v1/benchmarks/import`}
          />
          <p>
            {t(
              "本机来源需用户确认后才连接。支持的连接器见",
              "Connecting local sources requires confirmation. See the connectors in",
            )}{" "}
            <a href={REPO_URL + "/pull/96"}>#96 ↗</a> · Penguin / Codex / Claude
            Code / OpenCode / Pi
          </p>
        </section>
        <section id="plan">
          <span className="edition">
            {t(
              "交接、上报及人工写回接口",
              "Handoff, reporting and manual updates",
            )}{" "}
            · <a href={REPO_URL + "/pull/91"}>#91 ↗</a>
          </span>
          <h2>{title(3)}</h2>
          <SequenceFigure />
          <p>
            {t(
              "用来源、目标、canvas_id 和题库创建实验，核对模型、算法、重复次数和并发。R 代表下列轮次路径。生成 Prompt 后，用户确认才授权。",
              "Create an experiment with the source, target, canvas_id and benchmark. Review the models, algorithm, repeats and concurrency. R expands to the round path below. Generate the prompt and obtain user approval before authorizing.",
            )}
          </p>
          <CodeCard
            label="Workbench · #91"
            code={`POST /console/v1/verifications
R = /console/v1/experiments/{exp_id}/rounds/{round}
POST R/plan
POST R/handoff
POST R/handoff/authorize
GET  R/handoff
POST R/handoff/revoke`}
          />
          <CodeCard
            label={t("创建请求节选", "Creation request excerpt")}
            code={json({
              verification_mode: "evolve",
              eval_environment: "target_harness",
              execution: "external",
              algorithm: "skillopt",
              train_runs_per_case: 1,
              runs_per_case: 3,
            })}
          />
        </section>
        <section id="claim">
          <h2>{title(4)} · #91</h2>
          <p>
            {t(
              "UEP Skill 以所有者身份解析交接编号，再用 plan_id 与 handoff_id 换取本轮 capability。后续 skill 请求用它作为 Bearer，正文都带这两个编号。30 分钟内领取，领取后最多 24 小时回传。撤销后停止。",
              "The local UEP Skill resolves the handoff as its owner and exchanges both IDs for a round capability. Use that capability as the Bearer token for skill calls and include both IDs in each body. Claim within 30 minutes and report within 24 hours of claiming. Stop on revocation.",
            )}
          </p>
          <CodeCard
            label="UEP Skill"
            code={`GET  /console/v1/handoffs/{handoff_id}
POST R/handoff/access
POST R/handoff/skill/status
POST R/handoff/skill/claim
POST R/handoff/skill/inputs`}
          />
          <CodeCard label="POST R/handoff/skill/claim" code={json(binding)} />
          <CodeCard
            label={t("领取响应节选", "Claim response excerpt")}
            code={json({
              ...binding,
              execution: "external",
              status: "claimed",
            })}
          />
          <p>
            {t(
              "inputs 返回原版和训练题编号。授权的历史证据只含引用和统计。执行端应隔离本地题包，仅用训练反馈修改副本。冻结后才按计划取测试题。",
              "Inputs supply the baseline and training IDs. Seed evidence contains references and statistics only. Isolate local test files and edit a copy using training feedback only. Fetch eligible test IDs after freezing.",
            )}
          </p>
        </section>
        <section id="scores">
          <h2>{title(5)} · #91</h2>
          <p>
            {t(
              "通过 report 依次登记准备进度、训练试次、候选、冻结选择、独立测试和完成状态。progress 只记录最近活动。断线后用 recheck 核对已登记结果。",
              "Use report for preparation, training trials, candidates, freeze, independent testing and completion. Progress records the latest activity only. Reconcile recorded results with recheck after reconnecting.",
            )}
          </p>
          <CodeCard
            label="POST R/handoff/skill/report"
            code={json({
              ...binding,
              report: { kind: "progress", phase: "preparing" },
            })}
          />
          <CodeCard label="POST R/handoff/skill/recheck" code={json(binding)} />
          <p>
            {t(
              "两版使用相同测试条件。每遍先对题目求均值，再计算跨遍均值和样本标准差。缺分用 null 并注明原因，零分计入。查看 usage_by_attempt 核对用量。若冻结原版，分差只反映复测波动。",
              "Match test conditions across versions. Average cases within each repeat, then compute the mean and sample standard deviation across repeats. Record missing scores as null with a reason and count zeros. Inspect usage_by_attempt. A frozen baseline measures retest variation only.",
            )}
          </p>
          <a href={proposal + "experiment-api.zh.md"}>
            {t("完整上报格式", "Reporting schema (Chinese)")} ↗
          </a>
        </section>
        <section id="review">
          <h2>{title(6)} · #91</h2>
          <DecisionFigure />
          <p>
            {t(
              "GET R/report 返回外部成绩，verified=false。按 external_report.final_side 和 final_candidate_id 确认选版，比较 before 与 candidate。保留原版无需写回。提升超过 3 个百分点是目标，人工写回资格以报告顶层 manual_apply 为准。界面尚有旧凭证检查。",
              "GET R/report contains external scores with verified=false. Inspect external_report.final_side and final_candidate_id, then compare before with candidate. Keeping the baseline requires no write. The >3 percentage point goal does not determine manual eligibility. Check top-level manual_apply. The UI still has legacy proof checks.",
            )}
          </p>
          <p>
            {t(
              "所有者需具备 experiment:read、experiment:run、skills:deploy_approved、skills:override，Adapter 需支持 manual-skill/1、发布和回滚。用户另行确认后，原样提交审阅时的 manual_apply。版本冲突时停止并重新审阅。",
              "The owner needs experiment:read, experiment:run, skills:deploy_approved and skills:override. The adapter must support manual-skill/1, deployment and rollback. After separate approval, send exactly the reviewed manual_apply. Stop and review again on version conflicts.",
            )}
          </p>
          <CodeCard
            label="POST R/deploy"
            code={json({
              candidate_hash: "<candidate_hash>",
              manual_confirmation: "<manual_confirmation>",
            })}
          />
          <p>
            {t(
              "写入前备份。回滚需再次确认和 skills:rollback 权限。向 POST /console/v1/sources/{source_id}/targets/rollback 传原作用域、回执的 binding_id、restore_ref 和 expected_current（取 applied_version）。",
              "A backup precedes the write. Rollback requires fresh confirmation and skills:rollback. Send the original scope, receipt binding_id, restore_ref and expected_current set to applied_version to POST /console/v1/sources/{source_id}/targets/rollback.",
            )}
          </p>
          <a href={proposal + "external-handoff.zh.md"}>
            {t("交接与回滚细节", "Handoff details (Chinese)")} ↗
          </a>
        </section>
        <section id="errors">
          <h2>{title(7)}</h2>
          <CodeCard
            label="/v1"
            code="401 unauthorized&#10;403 permission_denied&#10;415 invalid_request"
          />
          <p>
            {t(
              "依次检查令牌有效期、权限和 JSON 媒体类型。#91 的 409 claim_required 需要先领取，plan_mismatch 需要核对两个编号，handoff_inactive 需重新查询状态。",
              "Check token validity, scope and JSON content type respectively. For #91 conflicts (409), claim first for claim_required, check both IDs for plan_mismatch and refresh status for handoff_inactive.",
            )}
          </p>
        </section>
      </div>
    </div>
  );
}
