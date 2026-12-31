import { useLocation } from "react-router";
import { RsiApiMark } from "./rsi-api-mark";
import { S } from "../lib/strings";
import { REPO_URL } from "../lib/links";
import {
  SiteGitHubLink,
  SiteLanguageMenu,
  SiteThemeToggle,
  useSiteLocale,
  useSiteTheme,
} from "../ui";

const NAV_ITEMS = [
  { href: "#architecture", key: "architecture" },
  { href: "#contract", key: "contract" },
  { href: "#quickstart", key: "quickstart" },
  { href: "#read-on", key: "readOn" },
] as const;

export function Header() {
  const docs = useLocation().pathname.startsWith("/rsi-api");
  const { mode, setMode } = useSiteTheme();
  const { lang, setLang } = useSiteLocale();

  return (
    <header className="site-ui site-ui-header">
      <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-2 sm:gap-4 px-4 sm:px-6">
        <div className="flex min-w-0 items-center gap-2 sm:gap-4">
          <a
            href={import.meta.env.BASE_URL}
            className="flex shrink-0 items-center gap-1.5"
          >
            <RsiApiMark className="h-7 w-7 shrink-0" />
            <span className="text-[15px] font-semibold tracking-tight text-gray-900 dark:text-gray-100">
              UEP
            </span>
          </a>
          <a
            className="whitespace-nowrap text-sm font-semibold"
            href={import.meta.env.BASE_URL + "rsi-api"}
          >
            RSI API
          </a>
          {!docs && (
            <nav
              aria-label="Section navigation"
              className="hidden items-center gap-1 lg:flex"
            >
              {NAV_ITEMS.map((item) => (
                <a key={item.key} href={item.href} className="site-ui-nav-link">
                  {S.nav[item.key]}
                </a>
              ))}
            </nav>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <SiteLanguageMenu value={lang} onChange={setLang} labels={S.lang} />
          <SiteThemeToggle mode={mode} onChange={setMode} labels={S.theme} />
          <SiteGitHubLink href={REPO_URL} label={S.nav.github} />
        </div>
      </div>
    </header>
  );
}
