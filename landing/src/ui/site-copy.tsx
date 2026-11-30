import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { CheckIcon, CopyIcon, LinkIcon } from "./site-icons";

export async function writeSiteClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.cssText = "position:fixed;top:0;left:0;opacity:0";
    document.body.appendChild(area);
    try {
      area.select();
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      area.remove();
    }
  }
}

const LOOK = {
  pill: "site-copy inline-flex items-center gap-1.5 px-2 py-1 text-xs",
  "pill-md": "site-copy inline-flex shrink-0 items-center gap-1.5 px-2.5 py-1.5 text-xs",
  text: "site-copy-text inline-flex items-center gap-1.5",
} as const;

const GLYPH = { copy: CopyIcon, link: LinkIcon } as const;

export type SiteCopyLook = keyof typeof LOOK;

export function SiteCopyButton({
  text,
  label,
  announcement,
  look = "pill",
  glyph = "copy",
  className = "",
}: {
  text: string | (() => string);
  label: string;
  announcement: string;
  look?: SiteCopyLook;
  glyph?: keyof typeof GLYPH;
  className?: string;
}): ReactNode {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const Glyph = GLYPH[glyph];
  const onCopy = async () => {
    const value = typeof text === "function" ? text() : text;
    if (await writeSiteClipboard(value)) setCopied(true);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => void onCopy()}
        title={look === "text" ? undefined : label}
        className={`${LOOK[look]} ${className}`}
      >
        {copied ? (
          <CheckIcon className="site-copy-done h-3.5 w-3.5" />
        ) : (
          <Glyph className="h-3.5 w-3.5" />
        )}
        <span>{label}</span>
      </button>
      <span role="status" className="sr-only">
        {copied ? announcement : ""}
      </span>
    </>
  );
}
