export function EngineDefs(){return (
<svg width="0" height="0" aria-hidden="true" style={{position:"absolute",pointerEvents:"none",overflow:"hidden"}}>
  <defs>
    <linearGradient id="metal" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stopColor="#c9d2dd" /><stop offset=".3" stopColor="#eef2f7" /><stop offset=".68" stopColor="#9ea8b7" /><stop offset="1" stopColor="#d2dae4" />
    </linearGradient>
    <linearGradient id="glass" x1="0" y1="0" x2=".2" y2="1">
      <stop stopColor="#ffffff" stopOpacity=".95" /><stop offset="1" stopColor="#e3eaf3" stopOpacity=".85" />
    </linearGradient>
    <linearGradient id="signal" x1=".23" x2=".78" y1="0" y2="1">
      <stop stopColor="#ffcb86" /><stop offset=".25" stopColor="#ff9947" /><stop offset=".65" stopColor="#f26422" /><stop offset="1" stopColor="#d9450f" />
    </linearGradient>
    <linearGradient id="plateSide" x1="0" y1="0" x2="1" y2="0">
      <stop stopColor="#f48a42" /><stop offset=".5" stopColor="#e05315" /><stop offset="1" stopColor="#f6934c" />
    </linearGradient>
    <linearGradient id="quartz" x2=".18" y2="1">
      <stop stopColor="#ffffff" stopOpacity=".9" /><stop offset=".6" stopColor="#e6edf6" stopOpacity=".55" /><stop offset="1" stopColor="#ffffff" stopOpacity=".92" />
    </linearGradient>
    <path id="isoPlate" d="M-67 -6 -11 -36Q0 -42 11 -36L67 -6Q78 0 67 6L11 36Q0 42 -11 36L-67 6Q-78 0 -67 -6Z" />
    <path id="isoRim" d="M-72.5 0L-72.5 8Q-72 11 -67 14L-11 44Q0 50 11 44L67 14Q72 11 72.5 8V0Z" />
    <g id="engineBase"><use href="#isoRim" fill="url(#metal)" stroke="#95a1b0" strokeWidth="1" /><use href="#isoPlate" fill="url(#glass)" stroke="#b8c3d1" strokeWidth="1" /></g>
    <g id="engineMid"><use href="#isoRim" fill="url(#metal)" fillOpacity=".86" stroke="#9aa5b4" strokeWidth=".9" /><use href="#isoPlate" fill="url(#quartz)" stroke="#d9e2ee" strokeWidth="1" /></g>
    <g id="engineTop"><use href="#isoRim" fill="url(#plateSide)" stroke="#cf450e" strokeWidth=".9" /><use href="#isoPlate" fill="url(#signal)" stroke="#ffba7a" strokeWidth="1" /><path d="M-50 -8 -14 -27" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" opacity=".38"/><path d="M-16 0h32M0 -9v18" stroke="#fff7ed" strokeWidth="3.2" strokeLinecap="round" opacity=".92" /></g>
  </defs></svg>

)}
 export const icons=[<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="8" r="3.6"/><path d="M5 20c.8-3.8 3.6-6 7-6s6.2 2.2 7 6"/></svg>,<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3.2 18.8 6v5.2c0 4.3-2.9 7.8-6.8 9.6-3.9-1.8-6.8-5.3-6.8-9.6V6L12 3.2z"/><path d="m9.4 12 1.9 1.9 3.6-3.8"/></svg>,<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M21 3 10.5 13.5"/><path d="M21 3 14.5 21l-4-7.5L3 9.5 21 3z"/></svg>];
