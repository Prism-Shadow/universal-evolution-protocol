import { useSiteLocale } from "@prismshadow/penguin-ui/site";
import { PENGUIN_SITE_URL, REPO_URL, localizedDoc, RSI_API_SPEC_URL } from "../lib/links";
import { S } from "../lib/strings";

export function Footer() {
  const { locale } = useSiteLocale();
  return (
    <footer className="border-t border-gray-200 px-4 py-8 text-sm text-gray-500 sm:px-6 dark:border-gray-800 dark:text-gray-400">
      <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
        <p>{S.footer.tagline}</p>
        <div className="flex flex-wrap items-center gap-5">
          <a
            href={localizedDoc(RSI_API_SPEC_URL, locale)}
            target="_blank"
            rel="noopener noreferrer"
            className="transition-colors hover:text-gray-900 dark:hover:text-gray-100"
          >
            {S.footer.spec}
          </a>
          <a
            href={PENGUIN_SITE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="transition-colors hover:text-gray-900 dark:hover:text-gray-100"
          >
            {S.footer.penguin}
          </a>
          <a
            href={REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="transition-colors hover:text-gray-900 dark:hover:text-gray-100"
          >
            {S.footer.github}
          </a>
        </div>
      </div>
    </footer>
  );
}
