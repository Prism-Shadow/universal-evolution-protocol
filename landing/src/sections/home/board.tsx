import { useLayoutEffect, useRef, useState } from "react";
import { useSiteLocale } from "../../ui";
import { usePrefersReducedMotion } from "../../lib/reduced-motion";
import { EngineDefs } from "./art";
import { glyphs, layout, wires } from "./layout";

const ids = ["agent", "adapter", "skill", "sessions", "bench", "engine", "delivery"] as const;
const labels = {
  zh: [
    ["连接助手", "选择被测 AI 助手", "助手已连接"],
    ["确认连接器", "核对读写权限", "已确认权限"],
    ["选优化目标", "选择 Skill 和版本", "原版已选定"],
    ["参考历史记录", "仅使用你授权的会话", "已选择会话"],
    ["准备题库", "导入或复用训练与测试题", "题库已就绪"],
    ["优化与对比", "授权 Agent 优化副本", "已回传成绩"],
    ["看成绩再应用", "核对分数和 Skill 改动", "已备份并更新"],
  ],
  en: [
    ["Connect agent", "Pick a target agent", "Agent connected"],
    ["Check adapter", "Review permissions", "Access confirmed"],
    ["Choose skill", "Select a version", "Baseline selected"],
    ["Select sessions", "Authorize specific traces", "Sessions selected"],
    ["Set benchmark", "Import or reuse tasks", "Tasks ready"],
    ["Train and test", "Authorize your agent", "Scores received"],
    ["Review results", "Inspect scores and diff", "Backup and update done"],
  ],
};

function Icon({ id }: { id: keyof typeof glyphs }) {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={glyphs[id]} />
    </svg>
  );
}

function Wires({ stage, reduce, caption }: { stage: number; reduce: boolean; caption: string }) {
  return (
    <svg className="wb-wires" viewBox="0 0 1360 350" aria-hidden="true">
      <defs>
        {Object.entries({ live: "#d95d1e", done: "#97a2b1", locked: "#c6ced9" }).map(([id, color]) => (
          <marker
            key={id}
            id={"arrow-" + id}
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path
              d="M1 2 L8 5 L1 8"
              fill="none"
              stroke={color}
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          </marker>
        ))}
      </defs>
      {wires.map(([id, at, d]) => {
        const status = at === stage ? "live" : at < stage ? "done" : "locked";
        return (
          <g key={id + status}>
            <path
              className={"wb-wire " + status + " " + id}
              d={d}
              pathLength={at === stage ? 1 : undefined}
              markerEnd={"url(#arrow-" + status + ")"}
            />
            {at === stage && !reduce && (
              <g>
                <circle r="10" className="wb-signal-halo" />
                <circle r="4" className="wb-signal" />
                <animateMotion dur="2.2s" repeatCount="indefinite" path={d} />
              </g>
            )}
          </g>
        );
      })}
      <g className={stage >= 6 ? "is-hot" : ""}>
        <rect
          className={"wb-pill-bg" + (stage >= 6 ? " is-hot" : "")}
          x="754"
          y="318"
          width="118"
          height="24"
          rx="12"
        />
        <text className="wb-pill-t" x="813" y="334" textAnchor="middle">
          {caption}
        </text>
      </g>
    </svg>
  );
}

export function Board() {
  const { locale } = useSiteLocale();
  const zh = locale === "zh";
  const steps = labels[locale];
  const reduce = usePrefersReducedMotion();
  const [stage, select] = useState(0);
  const step = Math.min(stage, 6);
  const applied = stage === 7;
  const viewport = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0.72);
  const drag = useRef<{ x: number; left: number; moved: boolean } | null>(null);
  useLayoutEffect(() => {
    const el = viewport.current!;
    const observer = new ResizeObserver(() =>
      setScale(Math.min(1, Math.max(0.72, el.clientWidth / 1360))),
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = viewport.current!;
    el.scrollTo({
      left: layout[ids[step]][0] * scale - el.clientWidth / 2,
      behavior: reduce ? "instant" : "smooth",
    });
  }, [step, scale, reduce]);
  const confirm = zh ? "模拟写回" : "Simulate";
  const done = zh ? "已模拟写回" : "Simulated";
  return (
    <div className="sheet" id="heroCanvas">
      <EngineDefs />
      {["tl", "tr", "bl", "br"].map((c) => (
        <span key={c} className={"crop crop--" + c} />
      ))}
      <div
        className={"sheet__body" + (scale === 0.72 ? " is-scrollable" : "")}
        ref={viewport}
        onPointerDown={(e) => {
          drag.current = null;
          if (e.pointerType === "mouse" && scale === 0.72)
            drag.current = { x: e.clientX, left: e.currentTarget.scrollLeft, moved: false };
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d || !e.buttons) return;
          const dx = e.clientX - d.x;
          if (Math.abs(dx) > 4) {
            d.moved = true;
            e.currentTarget.setPointerCapture(e.pointerId);
            e.currentTarget.scrollLeft = d.left - dx;
          }
        }}
        onClickCapture={(e) => {
          if (e.detail && drag.current?.moved) e.stopPropagation();
        }}
      >
        <div className="wb-camera" style={{ width: 1360 * scale, height: 350 * scale }}>
          <div className="wb-board" style={{ transform: "scale(" + scale + ")" }}>
            <Wires
              stage={stage}
              reduce={reduce}
              caption={
                applied
                  ? done
                  : step === 6
                    ? zh
                      ? "待确认"
                      : "Review"
                    : zh
                      ? "确认后写回"
                      : "After approval"
              }
            />
            {ids.map((id, i) => {
              const [cx, cy, width, height] = layout[id];
              const [title, pending, complete] = steps[i];
              const subtitle = stage > i ? complete : pending;
              const status = step === i ? "is-active" : step > i ? "is-complete" : "is-locked";
              const engine = id === "engine";
              return (
                <button
                  key={id}
                  type="button"
                  className={["wb-node", status, engine ? "engine" : ""].join(" ")}
                  style={{ left: cx - width / 2, top: cy - height / 2, width, height }}
                  aria-current={step === i ? "step" : undefined}
                  onClick={() => select(i === 6 && step === 6 ? 7 : i)}
                >
                  {engine ? (
                    <>
                      <span className="wb-engine-row">
                        <svg className="wb-motor-svg" viewBox="-85 -70 170 140" aria-hidden="true">
                          <ellipse cx="0" cy="40" rx="70" ry="9" fill="rgba(120,60,20,.10)" />
                          <use href="#engineBase" y="24" />
                          <use href="#engineMid" y="4" />
                          <g transform="translate(0,-16)">
                            <g className="motor-top-group">
                              <use href="#engineTop" />
                            </g>
                          </g>
                        </svg>
                        <span>
                          <span className="wb-engine-title">{title}</span>
                          <span className="wb-engine-sub">{subtitle}</span>
                        </span>
                      </span>
                      <span className="wb-engine-cta">
                        {
                          (zh
                            ? ["等待计划授权", "外部 Agent 执行", "对比完成"]
                            : ["Await approval", "Agent running", "Compared"])[
                            stage < 5 ? 0 : stage === 5 ? 1 : 2
                          ]
                        }
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="wb-node-top">
                        <span className="wb-node-title">
                          <span className="wb-node-ico">
                            <Icon id={id} />
                          </span>
                          {title}
                        </span>
                        <span
                          className={"wb-node-state " + (stage > i ? "ok" : stage === i ? "dot" : "")}
                        >
                          {stage !== i && <Icon id={stage > i ? "check" : "lock"} />}
                        </span>
                      </span>
                      <span className="wb-node-sub">{subtitle}</span>
                      {i === 6 && step === 6 && (
                        <span className={"wb-node-btn" + (applied ? " is-done" : "")}>
                          {applied ? done : confirm}
                        </span>
                      )}
                    </>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>
      <div className="stage">
        <span className="stage__num">0{step + 1}</span>
        <p className="stage__t" aria-live="polite">
          {applied ? done : steps[step][0]}
        </p>
        <div className="stage__side">
          <span className="stage__dots">
            {steps.map(([title], i) => (
              <button
                key={title}
                type="button"
                aria-label={title}
                aria-current={step === i ? "step" : undefined}
                className={"stage__dot " + (step === i ? "is-active" : step > i ? "is-done" : "")}
                onClick={() => select(i)}
              />
            ))}
          </span>
          <span className="stage__nav">
            <button className="stage-btn" disabled={step === 0} onClick={() => select(step - 1)}>
              ← {zh ? "上一步" : "Back"}
            </button>
            <button className="stage-btn" onClick={() => select(applied ? 0 : stage + 1)}>
              {applied ? (zh ? "再看一次" : "Replay") : step === 6 ? confirm : zh ? "下一步" : "Next"} →
            </button>
          </span>
        </div>
      </div>
    </div>
  );
}
