import { useEffect, useRef } from "react";
import { useLocation } from "react-router";
import { RsiApiMark } from "./rsi-api-mark";
import { REPO_URL } from "../lib/links";
import { useSiteLocale, SiteThemeToggle, useSiteTheme } from "../ui";
import { S } from "../lib/strings";

export function Header() {
  const docs = useLocation().pathname.startsWith("/rsi-api");
  const { locale, setLang } = useSiteLocale();
  const { mode, setMode } = useSiteTheme();
  const zh = locale === "zh";
  const home = import.meta.env.BASE_URL;
  const nav = useRef<HTMLDivElement>(null);
  const progress = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    function update() {
      const max = document.documentElement.scrollHeight - window.innerHeight;
      nav.current?.classList.toggle("is-scrolled", window.scrollY > 16);
      if (progress.current)
        progress.current.style.transform =
          "scaleX(" + (max > 0 ? Math.min(1, window.scrollY / max) : 0) + ")";
    }
    update();
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, []);
  return (
    <header className={"uep-header" + (docs ? " docs-nav" : "")}>
      <div className="nav" ref={nav}>
        <div className="nav__in">
          <a className="brand" href={docs ? home : "#top"}>
            <RsiApiMark className="mark" />
            UEP
          </a>
          <nav className="nav__links" aria-label={zh ? "主导航" : "Main"}>
            <a href={home + "#collab"}>{zh ? "怎么运作" : "How it works"}</a>
            <a href={home + "#result"} className="nav-result">
              {zh ? "效果示例" : "Examples"}
            </a>
            <a href={home + "rsi-api"} aria-current={docs ? "page" : undefined}>
              {zh ? "API 文档" : "RSI API"}
            </a>
            <a className="nav-gh" href={REPO_URL}>
              GitHub
            </a>
          </nav>
          <button
            className="language"
            aria-label={zh ? "Switch to English" : "切换至中文"}
            onClick={() => setLang(zh ? "en" : "zh")}
          >
            {zh ? "EN" : "中文"}
          </button>
          {docs && (
            <div className="site-ui">
              <SiteThemeToggle mode={mode} onChange={setMode} labels={S.theme} />
            </div>
          )}
          <a className="btn btn--primary btn--sm nav__cta" href={home + "#start"}>
            {zh ? "快速开始" : "Get started"}
          </a>
        </div>
        <span className="nav__progress" ref={progress} aria-hidden="true" />
      </div>
    </header>
  );
}
