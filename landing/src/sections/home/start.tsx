import { useState } from "react";
import { useSiteLocale, SiteCopyButton } from "../../ui";
import { S } from "../../lib/strings";
import { REPO_URL } from "../../lib/links";
const commands = [
  ["pnpm install --frozen-lockfile", "pnpm build", "node skills/uep/scripts/uep.mjs panel"],
  ["penguin rsi up", "penguin rsi status"],
];
export function Start() {
  const zh = useSiteLocale().locale === "zh";
  const [tab, setTab] = useState(0);
  return (
    <section className="section" id="start">
      <div className="wrap">
        <div className="section__head" data-reveal>
          <p className="kicker">
            <span className="kicker__i">04</span>
            {zh ? "快速开始" : "Quick start"}
          </p>
          <h2 className="h2">
            {zh ? (
              <>
                直接接上你现在
                <br className="m-br" />
                用的 AI 助手。
              </>
            ) : (
              "Connect your existing agent."
            )}
          </h2>
        </div>
        <div className="agents" data-reveal>
          <span>Codex CLI</span>
          <i>·</i>
          <span>Claude Code</span>
          <i>·</i>
          <span>Penguin</span>
          <i>·</i>
          <span>OpenCode</span>
          <i>·</i>
          <span>Pi</span>
          <i>·</i>
          <span className="sdk">{zh ? "自定义接入" : "Custom SDK"}</span>
        </div>
        <p className="note">
          {zh
            ? "工作台默认发现本机来源。核对清单后点“确认连接全部”，也可以暂不连接。请勿分享一次性启动链接。"
            : "The Workbench discovers local sources. Review the list, then confirm all connections or skip for now. Keep the one-time link private."}{" "}
          <a href={REPO_URL + "/pull/96"}>#96 →</a>
        </p>
        <div className="start">
          <div data-reveal>
            <h3 className="start__t">{zh ? "两种打开方式" : "Two ways to start"}</h3>
            <p className="start__d">
              {tab === 0
                ? zh
                  ? "克隆 UEP 仓库后，用 Node.js 24 和 pnpm 9.15.0 在仓库根目录运行。"
                  : "Clone UEP and run these commands at the repository root with Node.js 24 and pnpm 9.15.0."
                : zh
                  ? "在 Penguin 应用中心安装工作台插件，启动服务并检查状态，再打开工作台确认来源。"
                  : "Install the plugin in Penguin App Center. Start the service, check its status, then open the Workbench to review sources."}
            </p>
            <a
              className="start__link"
              href={
                tab === 0
                  ? REPO_URL
                  : REPO_URL +
                    "/blob/main/plugins/rsi-experiment-workbench/README" +
                    (zh ? ".zh" : "") +
                    ".md"
              }
            >
              {tab === 0 ? "GitHub" : zh ? "插件指南" : "Plugin guide"} →
            </a>
            　
            <a className="start__link" href={import.meta.env.BASE_URL + "rsi-api"}>
              {zh ? "查看 API 文档" : "API reference"} →
            </a>
          </div>
          <div className="term" data-reveal>
            <div className="term__bar">
              <span className="term__tabs">
                {[zh ? "独立浏览器" : "Browser", "Penguin"].map((name, i) => (
                  <button
                    key={name}
                    className={"term__tab" + (tab === i ? " is-active" : "")}
                    aria-pressed={tab === i}
                    onClick={() => setTab(i)}
                  >
                    {name}
                  </button>
                ))}
              </span>
              <SiteCopyButton
                key={tab}
                className="term__copy"
                look="text"
                text={commands[tab].join("\n")}
                label={S.copy.copy}
                announcement={S.copy.copied}
              />
            </div>
            <pre className="term__body">
              <code>
                {commands[tab].map((line) => (
                  <span key={line} style={{ display: "block" }}>
                    <span className="p">$ </span>
                    <span className="k">{line.split(" ")[0]}</span>
                    <span className="c">{line.slice(line.indexOf(" "))}</span>
                  </span>
                ))}
              </code>
            </pre>
          </div>
        </div>
      </div>
    </section>
  );
}
