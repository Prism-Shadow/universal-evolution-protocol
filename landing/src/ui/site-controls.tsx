import { useEffect, useRef, useState } from "react";
import { CheckIcon, GitHubIcon, GlobeIcon, MonitorIcon, MoonIcon, SunIcon } from "./site-icons";

export type SiteThemeMode = "light" | "dark" | "system";
export type SiteLangPref = "en" | "zh" | "system";

const NEXT_THEME: Record<SiteThemeMode, SiteThemeMode> = {
  light: "dark",
  dark: "system",
  system: "light",
};

export function SiteThemeToggle({
  mode,
  onChange,
  labels,
}: {
  mode: SiteThemeMode;
  onChange: (mode: SiteThemeMode) => void;
  labels: Record<SiteThemeMode | "label", string>;
}) {
  const label = `${labels.label}: ${labels[mode]}`;
  const Icon = mode === "light" ? SunIcon : mode === "dark" ? MoonIcon : MonitorIcon;
  return (
    <button
      type="button"
      className="site-ui-icon-button"
      title={label}
      aria-label={label}
      onClick={() => onChange(NEXT_THEME[mode])}
    >
      <Icon className="h-[18px] w-[18px]" />
    </button>
  );
}

export function SiteLanguageMenu({
  value,
  onChange,
  labels,
}: {
  value: SiteLangPref;
  onChange: (value: SiteLangPref) => void;
  labels: Record<SiteLangPref | "label", string>;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        className="site-ui-language-trigger"
        title={labels.label}
        aria-label={labels.label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <GlobeIcon className="h-[18px] w-[18px]" />
        <span className="hidden sm:inline">{labels[value]}</span>
      </button>
      {open && (
        <div
          role="menu"
          aria-label={labels.label}
          className="site-ui site-ui-language-panel absolute right-0 z-50 mt-1.5 p-1"
        >
          {(["zh", "en", "system"] as const).map((option) => (
            <button
              key={option}
              type="button"
              role="menuitemradio"
              aria-checked={value === option}
              onClick={() => {
                onChange(option);
                setOpen(false);
              }}
              className="site-ui-language-option flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left"
            >
              <span>{labels[option]}</span>
              {value === option && <CheckIcon className="site-ui-language-check h-3.5 w-3.5" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function SiteGitHubLink({ href, label }: { href: string; label: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={label}
      aria-label={label}
      className="site-ui-github-link"
    >
      <GitHubIcon className="h-[18px] w-[18px]" />
      <span className="hidden sm:inline">GitHub</span>
    </a>
  );
}
