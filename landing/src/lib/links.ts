/** Outbound URLs for the standalone RSI API landing page. */
export const REPO_URL = "https://github.com/Prism-Shadow/universal-evolution-protocol";
export const PENGUIN_SITE_URL = "https://penguin.ooo";
export const PENGUIN_REPO_URL = "https://github.com/Prism-Shadow/penguin-harness";
export const RSI_API_SPEC_URL = `${REPO_URL}/blob/main/docs/PRFC-0028-rsi-api.md`;

export function localizedDoc(url: string, locale: "zh" | "en") {
  return locale === "zh" ? url.replace(/\.md$/, ".zh.md") : url;
}
