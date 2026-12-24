import type { ReactElement } from 'react';
import type { ArtId } from './canvasGeometry.js';

export type GlyphId =
  | ArtId
  | 'plus'
  | 'minus'
  | 'fit'
  | 'check'
  | 'x'
  | 'close'
  | 'lock'
  | 'chevronRight'
  | 'loader'
  | 'alert'
  | 'scan'
  | 'sidebar'
  | 'search'
  | 'history'
  | 'plug'
  | 'book'
  | 'settings'
  | 'dots'
  | 'pin'
  | 'edit'
  | 'copy'
  | 'archive'
  | 'trash'
  | 'arrowLeft'
  | 'external'
  | 'refresh'
  | 'sun'
  | 'moon'
  | 'monitor';

const GLYPH_PATHS: Record<GlyphId, string> = {
  harness:
    'M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 17.5v-11zM8 10l2.8 2.2L8 14.5m4.5 0H16',
  adapter:
    'M4 6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5v3a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 9.5v-3zm0 8A1.5 1.5 0 0 1 5.5 13h13a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5v-3zM7.5 8h.01M7.5 16h.01M14 8h2.5M14 16h2.5',
  trace: 'M4 12h3l2.2-5 3.6 10 2.4-5H20M5 5h5M5 19h7',
  bench:
    'M6 4.5A1.5 1.5 0 0 1 7.5 3h9A1.5 1.5 0 0 1 18 4.5v15a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 19.5v-15zM9 9l1.4 1.4L13 7.8M9 14.5l1.4 1.4L13 13.3M14.8 9.2h.7M14.8 14.7h.7',
  target:
    'M12 3.2 19.5 7.5v9L12 20.8 4.5 16.5v-9L12 3.2zM12 12l7.5-4.5M12 12v8.8M12 12 4.5 7.5',
  core: 'M12 4.2 19.5 8.3 12 12.4 4.5 8.3 12 4.2zM4.5 12l7.5 4.1 7.5-4.1M4.5 15.7 12 19.8l7.5-4.1',
  gate: 'M12 3.2 18.8 6v5.2c0 4.3-2.9 7.8-6.8 9.6-3.9-1.8-6.8-5.3-6.8-9.6V6L12 3.2zm-2.4 8.8 2 2 3.8-4',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  fit: 'M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9m6 0h3.5A1.5 1.5 0 0 1 20 5.5V9m0 6v3.5a1.5 1.5 0 0 1-1.5 1.5H15m-6 0H5.5A1.5 1.5 0 0 1 4 18.5V15',
  check: 'M5 12.5l4.2 4.2L19 7',
  x: 'M6 6l12 12m0-12L6 18',
  close: 'M6 6l12 12m0-12L6 18',
  lock: 'M7 11V8a5 5 0 0 1 10 0v3M6 11h12a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 18 20H6a1.5 1.5 0 0 1-1.5-1.5v-6A1.5 1.5 0 0 1 6 11z',
  chevronRight: 'M9 6l6 6-6 6',
  loader: 'M12 3a9 9 0 1 0 9 9',
  alert: 'M12 8v5m0 3.5h.01M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18z',
  scan: 'M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8m8 0h2.5A1.5 1.5 0 0 1 20 5.5V8m0 8v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16M7 12h10',
  sidebar: 'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5v-13zM9.5 4v16',
  search: 'M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM15.5 15.5L20 20',
  history: 'M3.5 12a8.5 8.5 0 1 0 2.8-6.3L3.5 8.5m0-4.5v4.5H8m4-1v4.5l2.8 1.8',
  plug: 'M9 7v5a3 3 0 0 0 6 0V7M10 4v3m4-3v3M12 15v5',
  book: 'M4 19V6.5A2.5 2.5 0 0 1 6.5 4H19v15.5H6.5A2.5 2.5 0 0 0 4 22V19zM8 8h7M8 12h5',
  settings:
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm7.4-2.1l-1.5-.9a6.4 6.4 0 0 0 0-1.9l1.5-.9a1 1 0 0 0 .4-1.3l-1-1.8a1 1 0 0 0-1.3-.4l-1.5.9a6.5 6.5 0 0 0-1.7-1V4a1 1 0 0 0-1-1h-2a1 1 0 0 0-1 1v1.7a6.5 6.5 0 0 0-1.7 1l-1.5-.9a1 1 0 0 0-1.3.4l-1 1.8a1 1 0 0 0 .4 1.3l1.5.9a6.4 6.4 0 0 0 0 1.9l-1.5.9a1 1 0 0 0-.4 1.3l1 1.8a1 1 0 0 0 1.3.4l1.5-.9a6.5 6.5 0 0 0 1.7 1V20a1 1 0 0 0 1 1h2a1 1 0 0 0 1-1v-1.7a6.5 6.5 0 0 0 1.7-1l1.5.9a1 1 0 0 0 1.3-.4l1-1.8a1 1 0 0 0-.4-1.3z',
  dots: 'M6 12h.01M12 12h.01M18 12h.01',
  pin: 'M12 17v4.5M9.2 4.5h5.6l-.8 5.5 2.5 2.5h-9L10 10l-.8-5.5z',
  edit: 'M4 20h4l10.5-10.5a2 2 0 0 0-2.8-2.8L5.2 17.2 4 20zM13.5 6.5l4 4',
  copy: 'M8.5 8.5h10v11h-10zM5.5 15.5H4.5v-11h10v1',
  archive: 'M4 6h16v3H4V6zm2 3h12v10a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 19V9zm4 4h4',
  trash: 'M4 7h16M10 11v6m4-6v6M6 7l1 12a1.5 1.5 0 0 0 1.5 1.5h7A1.5 1.5 0 0 0 17 19l1-12M9 7V4.5A.5.5 0 0 1 9.5 4h5a.5.5 0 0 1 .5.5V7',
  arrowLeft: 'M19 12H5m6-6-6 6 6 6',
  external: 'M14 5h5v5m-5 0L19 5M10 6H6.5A1.5 1.5 0 0 0 5 7.5v10A1.5 1.5 0 0 0 6.5 19h10a1.5 1.5 0 0 0 1.5-1.5V14',
  refresh: 'M20 11a8 8 0 1 0-2.1 5.4M20 5v6h-6',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm0-12v2m0 12v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4m11.4-11.4 1.4-1.4',
  moon: 'M20.4 14.5A8.5 8.5 0 0 1 9.5 3.6a8.5 8.5 0 1 0 10.9 10.9z',
  monitor: 'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9A1.5 1.5 0 0 1 18.5 16h-13A1.5 1.5 0 0 1 4 14.5v-9zM8.5 20h7M12 16v4',
};

export interface IconProps {
  id: GlyphId;
  size?: number;
  className?: string;
}

export function SvgIcon({ id, size = 16, className }: IconProps): ReactElement {
  return (
    <svg
      className={className ? `icon ${className}` : 'icon'}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        d={GLYPH_PATHS[id]}
      />
    </svg>
  );
}

export function UepLogo({ size, wordmark = false }: { size: number; wordmark?: boolean }): ReactElement {
  return (
    <svg className="uep-logo" width={wordmark ? size * 82 / 24 : size} height={size}
      viewBox={wordmark ? '0 0 82 24' : '0 0 24 24'} fill="currentColor" aria-hidden="true">
      <path d="M3 8.4 7 10.7V15L12 17.9 17 15V10.7L21 8.4V17.3L12 22.5 3 17.3Z M6 5.4 12 1.9 18 5.4 14.4 7.5 12 6.1 9.6 7.5Z" />
      {wordmark && <path transform="translate(27 3)" fillRule="evenodd" d="M0 0H4V11.8L8 14.1 12 11.8V0H16V14L8 18.6 0 14Z M20 0H34V3.6H24V7.2H33V10.7H24V14.5H34V18H20Z M38 0H47.6C56.6 0 56.6 12.5 47.6 12.5H42V18H38Z M42 3.6V8.9H47.3C51.1 8.9 51.1 3.6 47.3 3.6Z" />}
    </svg>
  );
}

export function Glyph({ id, size = 15, className }: { id: GlyphId; size?: number; className?: string }): ReactElement {
  return (
    <span className="glyph" aria-hidden="true">
      <SvgIcon id={id} size={size} className={className} />
    </span>
  );
}

export function Art({ id }: { id: ArtId }): ReactElement {
  return (
    <span className="sf-ico art" data-art={id} aria-hidden="true">
      <SvgIcon id={id} size={17} />
    </span>
  );
}
