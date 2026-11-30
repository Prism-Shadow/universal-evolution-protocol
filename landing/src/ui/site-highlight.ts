import type { HighlighterCore } from "shiki/core";

export type CodeHighlighter = (code: string, language: string) => Promise<string | null>;

const LANG_ALIASES: Record<string, string> = {
  json: "json",
  jsonc: "json",
  ts: "typescript",
  tsx: "typescript",
  typescript: "typescript",
  js: "typescript",
  sh: "bash",
  bash: "bash",
  shell: "bash",
  curl: "bash",
};

let highlighterPromise: Promise<HighlighterCore> | null = null;

async function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = (async () => {
      const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, light, dark, json, ts, bash] =
        await Promise.all([
          import("shiki/core"),
          import("shiki/engine/javascript"),
          import("@shikijs/themes/github-light"),
          import("@shikijs/themes/github-dark"),
          import("@shikijs/langs/json"),
          import("@shikijs/langs/typescript"),
          import("@shikijs/langs/bash"),
        ]);
      return createHighlighterCore({
        themes: [light.default, dark.default],
        langs: [json.default, ts.default, bash.default],
        engine: createJavaScriptRegexEngine(),
      });
    })();
  }
  return highlighterPromise;
}

export const highlightSiteCode: CodeHighlighter = async (code, language) => {
  const lang = LANG_ALIASES[language.trim().toLowerCase()];
  if (!lang) return null;
  const highlighter = await getHighlighter();
  return highlighter.codeToHtml(code, {
    lang,
    themes: { light: "github-light", dark: "github-dark" },
    defaultColor: "light",
  });
};
