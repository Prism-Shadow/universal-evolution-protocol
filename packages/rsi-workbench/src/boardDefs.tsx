import type { ReactElement } from 'react';

export function SvgDefs(): ReactElement {
  return (
    <svg
      width="0"
      height="0"
      aria-hidden="true"
      style={{ position: 'absolute', pointerEvents: 'none', overflow: 'hidden' }}
    >
      <defs>
        <symbol id="uep-penguin" viewBox="0 0 40 40">
          <path
            d="M2 29c0-4 2-7 2-11C4 8 10 2 20 2s16 6 16 16c0 4 2 7 2 11l-4-1c-2 6-7 10-14 10S8 34 6 28z"
            fill="#20242b"
            stroke="#ffffff77"
            strokeWidth="1.2"
          />
          <path
            d="M8 23c0-5 1-12 7-12 2 0 4 2 5 4 1-2 3-4 5-4 6 0 7 7 7 12 0 7-6 11-12 11S8 30 8 23"
            fill="#fff"
          />
          <g fill="#1b2027">
            <ellipse cx="14.5" cy="20" rx="1.65" ry="2.2" />
            <ellipse cx="25.5" cy="20" rx="1.65" ry="2.2" />
          </g>
          <path d="M16 24q4-4 8 0-4 6-8 0" fill="#ff9126" />
        </symbol>

        <linearGradient id="silver" x2=".18" y2="1">
          <stop stopColor="#fff" />
          <stop offset=".52" stopColor="#e9ecf1" />
          <stop offset="1" stopColor="#adb5c4" />
        </linearGradient>
        <linearGradient id="dark" x2=".25" y2="1">
          <stop stopColor="#555f71" />
          <stop offset="1" stopColor="#202634" />
        </linearGradient>
        <linearGradient id="gold" x2=".35" y2="1">
          <stop stopColor="#fff4c0" />
          <stop offset=".45" stopColor="#ffc663" />
          <stop offset="1" stopColor="#ed8828" />
        </linearGradient>
        <filter id="shade" x="-.35" width="1.7" y="-.35" height="1.8">
          <feDropShadow dx="0" dy="3.2" stdDeviation="2.4" floodColor="#1f2636" floodOpacity=".18" />
        </filter>

        <g id="server">
          <path d="M8 9 24-2q2-2 7-2h45q8 0 8 6v12q0 3-4 6L67 29H14Z" fill="#9199a9" />
          <path d="M8 9 24-2q2-2 7-2h45q4 0 6 2L66 11Z" fill="url(#silver)" stroke="#b5bbca" />
          <rect x="6" y="8" width="64" height="23" rx="6" fill="url(#silver)" stroke="#a7afbc" />
          <rect x="12" y="13" width="52" height="12" rx="3.4" fill="url(#dark)" />
          <path d="M18 19h18" stroke="#979eac" strokeWidth="2" strokeLinecap="round" />
          <circle cx="57" cy="19" r="2.6" fill="#adb6c2" />
          <circle cx="49" cy="19" r="2" fill="#ffb464" />
        </g>

        <symbol id="art-harness" viewBox="0 0 96 84">
          <g filter="url(#shade)" transform="translate(1 -1) rotate(-8 50 43)">
            <rect x="18" y="13" width="67" height="58" rx="11" fill="#8e96a5" />
            <rect x="12" y="11" width="68" height="58" rx="11" fill="url(#silver)" stroke="#b4bcc9" />
            <rect x="16" y="15" width="60" height="49" rx="8" fill="url(#dark)" stroke="#222933" />
            <path
              d="m28 29 10 10-10 9m15 0h17"
              stroke="#fff"
              fill="none"
              strokeWidth="4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <circle cx="66" cy="24" r="2.7" fill="#adb6c2" />
          </g>
        </symbol>

        <symbol id="art-adapter" viewBox="0 0 96 84">
          <g filter="url(#shade)" transform="translate(2 11)">
            <use href="#server" y="27" />
            <use href="#server" />
          </g>
        </symbol>

        <symbol id="art-trace" viewBox="0 0 96 84">
          <g filter="url(#shade)" transform="rotate(-8 49 42)">
            <rect x="34" y="10" width="48" height="62" rx="8" fill="#616b78" />
            <rect x="23" y="7" width="48" height="62" rx="8" fill="url(#silver)" stroke="#8996a6" />
            <rect x="11" y="12" width="50" height="61" rx="8" fill="#f5f5f7" stroke="#8996a6" />
            <path d="M12 36h48v29q0 7-7 7H19q-7 0-7-7Z" fill="url(#silver)" opacity=".76" />
            <path
              d="M19 48h8l5-11 8 21 5-10h8"
              stroke="#616b78"
              strokeWidth="3"
              strokeLinejoin="round"
              strokeLinecap="round"
              fill="none"
            />
            <path d="M20 24h21" stroke="#8996a6" strokeWidth="4" strokeLinecap="round" />
          </g>
        </symbol>

        <symbol id="art-bench" viewBox="0 0 96 84">
          <g filter="url(#shade)" transform="rotate(8 48 44)">
            <rect x="24" y="10" width="53" height="65" rx="9" fill="#616b78" />
            <rect x="18" y="9" width="54" height="65" rx="8" fill="url(#silver)" stroke="#8996a6" />
            <rect x="24" y="16" width="42" height="50" rx="5" fill="#f5f5f7" />
            <rect x="34" y="6" width="22" height="14" rx="4" fill="url(#silver)" stroke="#9298aa" />
            <path
              d="M31 33l3 3 5-6m-8 17 3 3 5-6m6-11h13M45 47h13"
              stroke="#616b78"
              strokeWidth="3"
              fill="none"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </g>
        </symbol>

        <symbol id="art-target" viewBox="0 0 96 84">
          <g filter="url(#shade)" transform="rotate(-6 48 42)">
            <path d="M11 61V23q0-7 7-7h20l8 7h28q7 0 7 7v34z" fill="#e88421" />
            <rect x="18" y="25" width="58" height="38" rx="5" fill="#fff9de" stroke="#f4b653" />
            <rect x="22" y="31" width="56" height="34" rx="4" fill="white" stroke="#f4bb68" />
            <path d="M11 39h72l-4 26q-1 6-8 6H20q-7 0-7-6Z" fill="url(#gold)" stroke="#efa13c" />
            <path d="M37 49h19" stroke="#fff" strokeWidth="4" strokeLinecap="round" />
          </g>
        </symbol>

        <symbol id="art-gate" viewBox="0 0 96 84">
          <g filter="url(#shade)">
            <path d="M51 5Q67 16 80 17v21Q80 61 51 76 20 62 20 37V17Q36 16 51 5Z" fill="#616b78" />
            <path
              d="M45 5Q60 16 75 17v20Q75 61 45 76 15 62 15 37V17Q32 16 45 5Z"
              fill="url(#silver)"
              stroke="#8996a6"
            />
            <path
              d="M45 12Q58 21 69 22v16Q69 56 45 69 21 56 21 38V22Q33 21 45 12Z"
              fill="none"
              stroke="white"
              strokeOpacity=".72"
              strokeWidth="1.4"
            />
            <path
              d="m32 39 9 9 18-19"
              stroke="white"
              strokeWidth="5"
              strokeLinecap="round"
              strokeLinejoin="round"
              fill="none"
            />
          </g>
        </symbol>

        <linearGradient id="glass" x2=".42" y2="1">
          <stop stopColor="#fbfdff" />
          <stop offset=".34" stopColor="#d7dfe8" />
          <stop offset=".61" stopColor="#fbfcff" />
          <stop offset="1" stopColor="#d8e1eb" />
        </linearGradient>
        <linearGradient id="metal">
          <stop stopColor="#8d97a6" />
          <stop offset=".04" stopColor="#edf1f6" />
          <stop offset=".1" stopColor="#ccd3dc" />
          <stop offset=".33" stopColor="#f6f9ff" />
          <stop offset=".46" stopColor="#dce1e6" />
          <stop offset=".492" stopColor="#fff" />
          <stop offset=".54" stopColor="#a8b1bd" />
          <stop offset=".73" stopColor="#c8d0dc" />
          <stop offset=".958" stopColor="#8b96a5" />
          <stop offset="1" stopColor="#d2dae4" />
        </linearGradient>
        <linearGradient id="signal" x1=".23" x2=".78" y1="0" y2="1">
          <stop stopColor="#ffcb86" />
          <stop offset=".19" stopColor="#ff9f51" />
          <stop offset=".56" stopColor="#ff6927" />
          <stop offset="1" stopColor="#ed400c" />
        </linearGradient>
        <linearGradient id="side">
          <stop stopColor="#ffac66" />
          <stop offset=".07" stopColor="#ff8532" />
          <stop offset=".24" stopColor="#ffb066" />
          <stop offset=".46" stopColor="#f86720" />
          <stop offset=".494" stopColor="#ffb860" />
          <stop offset=".55" stopColor="#df3b08" />
          <stop offset=".76" stopColor="#fa5615" />
          <stop offset=".955" stopColor="#d9390c" />
          <stop offset="1" stopColor="#ffa15f" />
        </linearGradient>
        <linearGradient id="quartz" x2=".18" y2="1">
          <stop stopColor="#fdfefe" stopOpacity=".87" />
          <stop offset=".56" stopColor="#e3eaf4" stopOpacity=".45" />
          <stop offset=".99" stopColor="#fff" stopOpacity=".92" />
        </linearGradient>
        <linearGradient id="lidSheen" x1=".16" x2=".75" y2="1">
          <stop stopColor="#fffbef" stopOpacity=".66" />
          <stop offset=".5" stopColor="#ffdf91" stopOpacity=".13" />
          <stop offset=".51" stopColor="#ffdf91" stopOpacity="0" />
          <stop offset=".93" stopColor="#fff" stopOpacity=".08" />
        </linearGradient>
        <radialGradient id="warmPool">
          <stop stopColor="#ff731f" stopOpacity=".57" />
          <stop offset=".56" stopColor="#ff882f" stopOpacity=".28" />
          <stop offset="1" stopColor="#ff9956" stopOpacity="0" />
        </radialGradient>
        <filter id="blur" x="-.5" y="-.7" width="2" height="2.4">
          <feGaussianBlur stdDeviation="5" />
        </filter>
        <path
          id="plate"
          d="M-67 -6 -11 -36Q0 -42 11 -36L67 -6Q78 0 67 6L11 36Q0 42 -11 36L-67 6Q-78 0 -67 -6Z"
        />
        <path
          id="rim"
          d="M-72.5 0L-72.5 7Q-72 10 -67 13L-11 43Q0 49 11 43L67 13Q72 10 72.5 7V0Z"
        />
        <path
          id="bevel"
          d="M-72 1Q-72 4-67 6L-11 36Q0 42 11 36L67 6Q72 4 72 1"
          fill="none"
          strokeLinecap="round"
        />
        <g id="layer">
          <use href="#rim" fill="url(#metal)" stroke="#939faf" strokeWidth=".8" />
          <use href="#bevel" y="5.5" stroke="#fff" strokeOpacity=".53" />
          <use href="#plate" fill="url(#glass)" stroke="#b2becb" strokeWidth=".9" />
          <use href="#plate" transform="scale(.97)" fill="none" stroke="#fff" strokeWidth="1.5" />
        </g>
        <g id="footing">
          <use href="#plate" transform="translate(0 13) scale(.91)" fill="#8491a0" />
          <use href="#plate" transform="translate(0 11) scale(.91)" fill="#414958" />
          <use href="#layer" />
          <use href="#plate" transform="scale(.83)" fill="#8996a6" stroke="#677483" />
          <use href="#plate" transform="scale(.79)" fill="url(#metal)" stroke="#f8fafc" />
          <use href="#plate" transform="scale(.69)" fill="#8893a0" stroke="#fafaff" />
          <path d="M-59 14l15 8m3 1.6 6 3.2" stroke="#768393" strokeWidth="2.3" strokeLinecap="round" />
          <path d="M13 38 30 29" fill="none" stroke="#626d79" strokeWidth="3.5" strokeLinecap="round" />
          <path d="M43 20l17-9" stroke="#68727f" strokeDasharray="1.5 2" strokeWidth="3.1" />
        </g>
        <g id="glassShelf">
          <use href="#rim" fill="url(#metal)" fillOpacity=".88" stroke="#95a0ab" strokeWidth=".65" />
          <use href="#bevel" stroke="#fff" strokeWidth="1.6" y="5" />
          <use href="#bevel" stroke="#ff9e63" strokeOpacity=".64" strokeWidth="1.3" y="2.6" />
          <use href="#plate" fill="url(#quartz)" stroke="#edf2fa" strokeWidth="1" />
          <use href="#plate" transform="scale(.94)" fill="none" stroke="#fff" strokeWidth="1.7" />
          <use href="#plate" transform="scale(.82)" fill="none" stroke="#d5a282" strokeWidth=".8" />
          <g fill="none" stroke="#e7925f" strokeWidth=".9" opacity=".92">
            <path d="M-64 1l12 6 23-12m93 6L52 7 29-5M-48 12l14 7 14-7m68 0-14 7-14-7M-22 24 0 35 22 24M-19 17 0 27 19 17" />
            <path d="M-55 0 0-29 55 0" strokeWidth="3" strokeDasharray="1.3 3" />
          </g>
          <path d="M-58 1H-55M55 1h3M-2 31h4" stroke="#fff" strokeLinecap="round" strokeWidth="2.5" />
        </g>
        <clipPath id="capWindow">
          <use href="#plate" />
        </clipPath>
        <linearGradient id="beamFade" x1="0" x2="0" y1="0" y2="1">
          <stop stopColor="#ffebbd" stopOpacity="0" />
          <stop offset=".52" stopColor="#ffba50" stopOpacity=".43" />
          <stop offset="1" stopColor="#ff621c" stopOpacity=".74" />
        </linearGradient>
        <linearGradient id="reflection">
          <stop stopColor="white" stopOpacity="0" />
          <stop offset=".85" stopColor="#fff7db" stopOpacity=".5" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
        <g id="orangePlate">
          <use href="#rim" y="1.6" fill="#de410d" stroke="#bb370d" strokeWidth=".5" />
          <use href="#rim" fill="url(#side)" stroke="#e85b1a" strokeWidth=".6" />
          <use href="#bevel" y="5.6" stroke="#ffb471" strokeWidth="1.1" />
          <use href="#plate" fill="url(#signal)" stroke="#f76c27" strokeWidth=".7" />
          <use href="#plate" transform="scale(.962)" fill="url(#lidSheen)" stroke="#ffe5c6" strokeWidth="1.15" />
          <use href="#plate" transform="scale(.904)" fill="none" stroke="#ffcf96" strokeWidth=".8" opacity=".58" />
          <path d="M-64 1h3m122 0h3M-1 34h2M-1-34h2" stroke="#ffedc7" strokeWidth="1.5" strokeLinecap="round" />
        </g>
        <g id="bundle" strokeLinejoin="round" strokeWidth=".85" stroke="#fff">
          <path d="M-12-6 0-12 12-6 0 .6Z" fill="#ffb165" />
          <path d="M-12-6 0 .6V14L-12 7Z" fill="#ff792f" />
          <path d="M0 .6 12-6V7L0 14Z" fill="#ed4d14" />
          <path d="M-6-9 6-3V2" fill="none" stroke="#fff8e9" strokeWidth="2" />
        </g>
        <path id="rsiMark" d="m-30 1 14 8 20-11-14-8zM-7 13l14 7L34 5l-14-7zM-2-14l13 7 10-5-14-7z" fill="white" />
        <symbol id="art-core" viewBox="105 21 172 155">
          <g transform="translate(191 117)">
            <use href="#plate" y="16" fill="#191807" opacity=".16" filter="url(#blur)" />
            <use href="#layer" />
            <use href="#plate" transform="translate(0 -8) scale(.84)" fill="#676453" opacity=".3" filter="url(#blur)" />
            <use href="#layer" y="-20" />
            <use href="#plate" transform="translate(0 -27) scale(.84)" fill="#ed6221" opacity=".4" filter="url(#blur)" />
            <g transform="translate(0 -51)">
              <use href="#orangePlate" />
              <use href="#rsiMark" />
            </g>
          </g>
        </symbol>
      </defs>
    </svg>
  );
}
