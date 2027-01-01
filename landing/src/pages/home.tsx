import { useEffect, useRef, type CSSProperties } from "react";
import { useSiteLocale } from "../ui";
import { useDocumentMeta } from "../lib/document-meta";
import { REPO_URL } from "../lib/links";
import { usePrefersReducedMotion } from "../lib/reduced-motion";
import { Board } from "../sections/home/board";
import { Flow } from "../sections/home/flow";
import { icons } from "../sections/home/art";
import { Start } from "../sections/home/start";
import "../sections/home/home.css";

const api = import.meta.env.BASE_URL + "rsi-api";
const principles = {
  zh: [
    ["拿真实任务说话", "原版和新版做同一套题", "同时检查提升和退步的题目", "分数持平或下降时可保留原版"],
    ["分开训练与测试", "只用训练反馈修改副本", "冻结版本后再取独立测试题", "执行端还需隔离本地题包"],
    [
      "你点头才生效",
      "授权实验不会自动改写 Skill",
      "报告允许时，确认后先备份再更新",
      "需要恢复时另行确认回滚",
    ],
  ],
  en: [
    [
      "Use the same tasks",
      "Compare both versions under matching conditions",
      "Review regressions alongside gains",
      "Keep the original if scores stall or fall",
    ],
    [
      "Separate train and test",
      "Edit a copy using training feedback",
      "Freeze it before requesting held-out tasks",
      "Isolate local test files on the executor",
    ],
    [
      "Stay in control",
      "An experiment grant cannot change your skill",
      "Approve eligible updates with a backup",
      "Confirm separately to roll back",
    ],
  ],
};
const examples = [
  ["SQL 分析", "SQL analysis", 75, 83.3],
  ["演示文稿", "Presentations", 42.2, 47.6],
  ["文档生成", "Documents", 60, 53.3],
  ["电子表格", "Spreadsheets", 100, 100],
] as const;

function Results() {
  const zh = useSiteLocale().locale === "zh";
  return (
    <section className="section" id="result">
      <div className="wrap">
        <div className="section__head" data-reveal>
          <p className="kicker">
            <span className="kicker__i">03</span>
            {zh ? "效果示例" : "Illustrative results"}
          </p>
          <h2 className="h2">
            {zh ? (
              <>
                看清每项变化，
                <br />
                再决定用哪个版本。
              </>
            ) : (
              <>
                See what changed.
                <br />
                Choose which version to keep.
              </>
            )}
          </h2>
        </div>
        <div className="bench" data-reveal role="table" aria-label={zh ? "示意分数" : "Example scores"}>
          <div className="bench__row bench__row--head" role="row">
            {(zh
              ? ["任务", "原版 → 新版", "对比", "变化", "示例选择"]
              : ["Task", "Original → New", "Comparison", "Change", "Decision"]
            ).map((name) => (
              <span key={name} role="columnheader">
                {name}
              </span>
            ))}
          </div>
          {examples.map(([cn, en, before, after]) => {
            const delta = after - before;
            return (
              <div className="bench__row" role="row" key={en}>
                <span className="bench__name" role="cell">
                  {zh ? cn : en}
                </span>
                <span className="bench__score" role="cell">
                  {before.toFixed(1)} <i>→</i> <b>{after.toFixed(1)}</b>
                </span>
                <span className="bars" role="cell" aria-hidden="true">
                  <span className="bar" style={{ "--w": before / 100 } as CSSProperties} />
                  <span
                    className={
                      "bar bar--after " + (delta < 0 ? "is-down" : delta === 0 ? "is-flat" : "")
                    }
                    style={{ "--w": after / 100 } as CSSProperties}
                  />
                </span>
                <span
                  role="cell"
                  className={"bench__delta " + (delta > 0 ? "up" : delta < 0 ? "down" : "flat")}
                >
                  {delta > 0 ? "+" : ""}
                  {delta.toFixed(1)}
                </span>
                <span
                  role="cell"
                  className={"bench__state " + (delta < 0 ? "blocked" : delta === 0 ? "kept" : "")}
                >
                  {delta > 0 ? (zh ? "审阅新版" : "Review") : zh ? "保留原版" : "Keep original"}
                </span>
              </div>
            );
          })}
        </div>
        <p className="footnote" data-reveal>
          {zh
            ? "以上为演示数据，未经过正式实验验证。实际成绩由外部 Agent 上报，原版复测的分差只反映波动。"
            : "Illustrative data only. Actual scores are reported by the external agent. Repeating the baseline measures variation, not improvement."}
        </p>
      </div>
    </section>
  );
}

export function HomePage() {
  const { locale } = useSiteLocale();
  const zh = locale === "zh";
  const reduce = usePrefersReducedMotion();
  const root = useRef<HTMLDivElement>(null);
  const bg = useRef<HTMLDivElement>(null);
  const spot = useRef<HTMLSpanElement>(null);
  const summary = zh
    ? "让 Agent 用真实任务优化 Skill 副本。看过成绩和改动，再决定是否更新。"
    : "Have your agent refine a skill on real tasks. Compare scores and changes before deciding whether to update.";
  useDocumentMeta(zh ? "UEP · 让 AI 助手持续进化" : "UEP · Improve your agent’s skills", summary, {
    image: "og-rsi-api.png",
    imageAlt: "RSI API",
  });
  useEffect(() => {
    const page = root.current!;
    const frame = requestAnimationFrame(() => page.classList.add("is-ready"));
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries)
          if (entry.isIntersecting) {
            entry.target.classList.add("is-in");
            observer.unobserve(entry.target);
          }
      },
      { threshold: 0.08 },
    );
    page.querySelectorAll("[data-reveal]").forEach((el) => observer.observe(el));
    document.getElementById(location.hash.slice(1))?.scrollIntoView({ behavior: "instant" });
    function scroll() {
      if (bg.current) bg.current.style.transform = "translateY(" + -window.scrollY * 0.12 + "px)";
    }
    if (!reduce) window.addEventListener("scroll", scroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("scroll", scroll);
    };
  }, [reduce]);

  return (
    <div ref={root} className="uep-home">
      <section
        className="hero"
        id="top"
        onPointerMove={(e) => {
          if (reduce || !bg.current || !spot.current) return;
          const rect = bg.current.getBoundingClientRect();
          spot.current.style.transform =
            "translate3d(" + (e.clientX - rect.left) + "px," + (e.clientY - rect.top) + "px,0)";
          spot.current.classList.add("is-on");
        }}
      >
        <div className="hero__bg" ref={bg} aria-hidden="true">
          <span className="grid" />
          <span className="spot" ref={spot} />
        </div>
        <div className="wrap">
          <div className="hero__head">
            <p className="kicker">
              <b>UEP</b>
              <span>·</span>
              {zh ? "让 AI 助手持续进化" : "Universal Evolution Protocol"}
            </p>
            <h1 className="hero__title">
              <span className="line">
                <span className="line__in">{zh ? "让你的 AI 助手，" : "Help your agent"}</span>
              </span>
              <span className="line">
                <span className="line__in">
                  {zh ? (
                    <>
                      越用<mark>越强</mark>。
                    </>
                  ) : (
                    <>
                      get <mark>better</mark> with use.
                    </>
                  )}
                </span>
              </span>
            </h1>
            <p className="hero__sub" data-hero="4">
              {summary}
            </p>
            <div className="hero__cta" data-hero="5">
              <a className="btn btn--primary" href="#start">
                {zh ? "快速开始" : "Get started"}
              </a>
              <a className="btn btn--ghost" href={api}>
                {zh ? "API 文档" : "API docs"}
              </a>
            </div>
          </div>
          <div className="hero__board" data-hero="7">
            <Board />
          </div>
          <p className="preview-note">
            {zh
              ? "交互演示 · 连接来源、授权评测和写回分别确认。演示不会修改文件。"
              : "Interactive demo · Connection, evaluation and updates each need approval. No files are changed."}{" "}
            <a href={REPO_URL + "/pull/91"}>#91 ↗</a>
          </p>
        </div>
      </section>
      <section className="section" id="collab">
        <div className="wrap">
          <div className="section__head" data-reveal>
            <p className="kicker">
              <span className="kicker__i">01</span>
              {zh ? "怎么运作" : "How it works"}
            </p>
            <h2 className="h2">
              {zh ? (
                <>
                  六步跑通，
                  <br className="m-br" />
                  先试再改。
                </>
              ) : (
                "Six steps from trial to decision."
              )}
            </h2>
            <p className="lead">
              {zh
                ? "你选目标，UEP 管理计划、授权和记录。外部 Agent 执行算法，修改副本并安排独立测试。"
                : "You choose the target. UEP manages the plan, access and records. Your external agent runs the algorithm, edits a copy and coordinates independent tests."}
            </p>
          </div>
          <figure className="sheet flow" data-reveal>
            {["tl", "tr", "bl", "br"].map((c) => (
              <span key={c} className={"crop crop--" + c} />
            ))}
            <Flow />
          </figure>
        </div>
      </section>
      <section className="section" id="bounds">
        <div className="wrap">
          <div className="section__head" data-reveal>
            <p className="kicker">
              <span className="kicker__i">02</span>
              {zh ? "为什么放心" : "Safeguards"}
            </p>
            <h2 className="h2">
              {zh ? (
                <>
                  改的是副本，
                  <br />
                  原版由你决定。
                </>
              ) : (
                <>
                  Experiment on a copy.
                  <br />
                  Keep control of the original.
                </>
              )}
            </h2>
          </div>
          <div className="bounds">
            {principles[locale].map(([title, ...lines], i) => (
              <article
                key={title}
                className="bound"
                data-reveal
                style={{ "--d": i * 90 + "ms" } as CSSProperties}
              >
                <div className="bound__ico" aria-hidden="true">
                  {icons[i]}
                </div>
                <h3 className="bound__t">{title}</h3>
                <ul className="bound__list">
                  {lines.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </article>
            ))}
          </div>
        </div>
      </section>
      <Results />
      <Start />
      <section className="closing">
        <div className="wrap closing__in" data-reveal>
          <h2 className="closing__t">
            {zh ? (
              <>
                给你的 AI 助手，
                <br className="m-br" />
                装上自我进化闭环。
              </>
            ) : (
              "Give your agent a feedback loop."
            )}
          </h2>
          <div className="closing__cta">
            <a className="btn btn--primary" href={REPO_URL}>
              {zh ? "查看 GitHub" : "View on GitHub"}
            </a>
            <a className="btn btn--ghost" href={api}>
              {zh ? "浏览 API 文档" : "Browse API docs"}
            </a>
          </div>
          <footer className="foot">
            <span>UEP</span>
            <i>·</i>Apache-2.0<i>·</i>
            <a href={api}>{zh ? "API 文档" : "API docs"}</a>
            <i>·</i>
            <a href={REPO_URL}>GitHub</a>
          </footer>
        </div>
      </section>
    </div>
  );
}
