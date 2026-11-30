import { createContext, useContext, useEffect, useState } from "react";
import type { CodeHighlighter } from "./site-highlight";

export const SiteCodeHighlight = createContext<CodeHighlighter | null>(null);

export function SiteCodeBlock({
  code,
  language,
  highlight,
}: {
  code: string;
  language: string;
  highlight?: CodeHighlighter;
}) {
  const provided = useContext(SiteCodeHighlight);
  const highlighter = highlight ?? provided;
  const [markup, setMarkup] = useState<{ __html: string } | null>(null);

  useEffect(() => {
    const normalized = language.trim().toLowerCase();
    if (!highlighter || !normalized || normalized === "text" || normalized === "plaintext") {
      setMarkup(null);
      return;
    }
    let alive = true;
    highlighter(code, normalized).then(
      (result) => {
        if (alive) setMarkup(result ? { __html: result } : null);
      },
      () => {
        if (alive) setMarkup(null);
      },
    );
    return () => {
      alive = false;
    };
  }, [code, language, highlighter]);

  return (
    <div className="site-code">
      {markup ? (
        <div dangerouslySetInnerHTML={markup} />
      ) : (
        <pre>
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
}
