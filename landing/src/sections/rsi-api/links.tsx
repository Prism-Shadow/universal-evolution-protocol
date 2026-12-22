/** Specification, client guides, examples and upstream references. */
import { ExternalLinkIcon, useSiteLocale } from "@prismshadow/penguin-ui/site";
import { S } from "../../lib/strings";
import { PENGUIN_REPO_URL, PENGUIN_SITE_URL, REPO_URL, localizedDoc, RSI_API_SPEC_URL } from "../../lib/links";
import { Section } from "../../components/section";
import { ExternalLink, ExternalLinkScope } from "../../components/external-link";

const ITEMS = [
  { key: "spec", href: RSI_API_SPEC_URL },
  { key: "cli", href: `${REPO_URL}/blob/main/docs/rsi/cli.md` },
  { key: "sdk", href: `${REPO_URL}/tree/main/examples/trace-adapter` },
  { key: "workbench", href: `${REPO_URL}/blob/main/plugins/rsi-experiment-workbench/README.md` },
  { key: "amsp", href: `${PENGUIN_SITE_URL}/amsp` },
  { key: "prfc18", href: `${PENGUIN_REPO_URL}/blob/main/rfcs/PRFC-0018-amsp.md` },
  { key: "prfc19", href: `${PENGUIN_REPO_URL}/blob/main/rfcs/PRFC-0019-rsi-toolkits.md` },
  { key: "repo", href: REPO_URL },
] as const;

const ROW =
  "flex items-baseline gap-4 py-3 text-sm leading-6 transition-colors hover:text-gray-950 dark:hover:text-white";

export function RsiApiLinks() {
  const { locale } = useSiteLocale();
  const L = S.rsiApi.links;
  return (
    <Section id="read-on" title={L.title}>
      <ExternalLinkScope>
        <ul className="mx-auto max-w-3xl divide-y divide-gray-200 border-y border-gray-200 dark:divide-gray-800 dark:border-gray-800">
          {ITEMS.map((item) => {
            const words = L.items[item.key];
            return (
              <li key={item.key}>
                <ExternalLink href={item.key === "cli" ? item.href : localizedDoc(item.href, locale)} className={ROW}>
                  <span className="shrink-0 font-semibold text-gray-900 dark:text-gray-100">
                    {words.name}
                  </span>
                  <span className="min-w-0 flex-1 text-gray-500 sm:truncate dark:text-gray-400">
                    {words.text}
                  </span>
                  <ExternalLinkIcon className="h-3.5 w-3.5 shrink-0 text-gray-400 dark:text-gray-500" />
                </ExternalLink>
              </li>
            );
          })}
        </ul>
      </ExternalLinkScope>
    </Section>
  );
}
