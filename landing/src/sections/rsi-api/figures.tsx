import { useSiteLocale } from "../../ui";
import "./figures.css";

const paths = {
  adapter: "M5 8h14v12H5z M9 4v4m6-4v4M9 12h6m-6 4h3",
  console: "M3 4h18v13H3z M9 21h6m-3-4v4M7 9l2 2-2 2m5 0h4",
  agent: "M4 8h16v12H4z M12 4v4m-3 5v2m6-2v2M2 12v4m20-4v4",
};
export function ArchitectureFigure() {
  const zh = useSiteLocale().locale === "zh";
  const nodes = [
    [
      "adapter",
      "Adapter",
      "/v1",
      zh ? "读取授权会话和 Skill" : "Read approved traces and skills",
      "contract",
    ],
    [
      "console",
      "Workbench",
      "/console/v1",
      zh ? "管理题库、计划与授权" : "Manage benchmarks and consent",
      "sources",
    ],
    [
      "agent",
      zh ? "执行 Agent" : "Executor",
      "UEP Skill · #91",
      zh ? "优化副本、测试并上报" : "Optimize a copy, test and report",
      "claim",
    ],
  ] as const;
  return (
    <figure className="protocol-figure">
      <figcaption>
        <b>01</b>
        {zh ? "接口分工" : "Service boundaries"}
        <small>{zh ? "点击节点查看接口" : "Select a node for details"}</small>
      </figcaption>
      <div className="service-map">
        {nodes.map(([icon, name, route, detail, id]) => (
          <a key={id} href={"#" + id}>
            <svg
              width="30"
              height="30"
              viewBox="0 0 24 24"
              aria-hidden="true"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinejoin="round"
              strokeLinecap="round"
            >
              <path d={paths[icon]} />
            </svg>
            <strong>{name}</strong>
            <code>{route}</code>
            <span>{detail}</span>
          </a>
        ))}
      </div>
    </figure>
  );
}

export function SequenceFigure() {
  const zh = useSiteLocale().locale === "zh";
  const actors = ["Workbench", "UEP Server", "UEP Skill"];
  const calls = [
    [0, 1, "plan → handoff", zh ? "生成计划与提示词" : "Prepare prompt"],
    [0, 1, "handoff/authorize", zh ? "用户授权" : "User approves"],
    [2, 1, "handoff/access", zh ? "获取本轮访问权" : "Get capability"],
    [2, 1, "status → claim", zh ? "检查并领取" : "Check and claim"],
    [2, 1, "inputs", zh ? "请求本阶段输入" : "Request inputs"],
    [2, 1, "report → recheck", zh ? "回传并核对" : "Report and reconcile"],
    [0, 1, "GET R/report", zh ? "用户审阅结果" : "Review results"],
  ] as const;
  return (
    <figure className="protocol-figure">
      <figcaption>
        <b>02</b>
        {zh ? "交接时序" : "Handoff sequence"}
        <small>
          #91 · {zh ? "箭头指向请求接收方" : "Arrows point to the receiver"}
        </small>
      </figcaption>
      <div className="sequence">
        <div className="participants">
          {actors.map((name) => (
            <strong key={name}>{name}</strong>
          ))}
        </div>
        <ol>
          {calls.map(([from, to, call, desc]) => (
            <li key={call} className={from > to ? "inbound" : ""}>
              <span>
                {actors[from]} → {actors[to]}
              </span>
              <code>{call}</code>
              <em>{desc}</em>
            </li>
          ))}
        </ol>
      </div>
    </figure>
  );
}

export function DecisionFigure() {
  const zh = useSiteLocale().locale === "zh";
  return (
    <figure className="protocol-figure">
      <figcaption>
        <b>03</b>
        {zh ? "从报告到版本选择" : "From report to decision"}
        <small>#91 · verified=false</small>
      </figcaption>
      <div className="decision">
        <strong>GET R/report</strong>
        <div>
          <div>
            <span>
              {zh ? "保留原版或无写回资格" : "Keep baseline or ineligible"}
            </span>
            <strong>
              {zh ? "结束，保留当前文件" : "Finish without a write"}
            </strong>
          </div>
          <div>
            <span>
              {zh ? "选择新版且有 manual_apply" : "Candidate + manual_apply"}
            </span>
            <strong>{zh ? "确认写回" : "Confirm write"} · POST R/deploy</strong>
            <span>
              {zh ? "需要恢复时再次确认" : "Confirm again to restore"}
            </span>
            <strong>POST …/targets/rollback</strong>
          </div>
        </div>
      </div>
    </figure>
  );
}
