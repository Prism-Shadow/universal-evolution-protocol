import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { HomePage } from "../src/pages/home";
import { SiteLocaleProvider } from "../src/ui";
import { setStringsLocale } from "../src/lib/strings";

afterEach(() => {
  vi.unstubAllGlobals();
  setStringsLocale("en");
});

it.each(["zh", "en"] as const)(
  "renders the %s product tour without presenting demo scores as verified",
  (locale) => {
    vi.stubGlobal("navigator", { language: locale });
    const page = renderToStaticMarkup(
      createElement(SiteLocaleProvider, {
        onLocale: setStringsLocale,
        children: createElement(HomePage),
      }),
    );
    expect(page.match(/class="stage__dot /g)).toHaveLength(7);
    expect(page.match(/id="step-\d"/g)).toHaveLength(6);
    expect(page).toContain(locale === "zh" ? "以上为演示数据" : "Illustrative data only");
    expect(page).toContain("skills/uep/scripts/uep.mjs panel");
    expect(page).toContain(locale === "zh" ? "确认连接全部" : "confirm all connections");
    expect(page).toContain(locale === "zh" ? "暂不连接" : "skip for now");
    expect(page).toContain('href="' + import.meta.env.BASE_URL + 'rsi-api"');
    expect(page).not.toMatch(/已上线|自动拦下|\bL[23]\b|api\.html/);
  },
);
