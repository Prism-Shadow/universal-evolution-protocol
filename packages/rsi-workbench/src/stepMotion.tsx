import { useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { setCanvasOpenNode, type WorkspaceState } from './canvasState';
import { SvgIcon } from './boardIcons';

export type StepSignal = {
  scope:string; phase:'verified'|'leaving'|'flight'|'arrived'; message:string; version:string;
};

// A hidden tab must not spend the user's only chance to see a receipt.
function visibleClock(duration:number, finish:()=>void, paint?:(t:number)=>void) {
  let elapsed = 0, previous = 0, frame = 0;
  function tick(now:number) {
    if (document.hidden) { previous = 0; return; }
    if (previous) elapsed += Math.min(80, now - previous);
    previous = now;
    paint?.(Math.min(1,elapsed/duration));
    if (elapsed >= duration) finish();
    else frame = requestAnimationFrame(tick);
  }
  function resume() {
    cancelAnimationFrame(frame);
    previous = 0;
    if (!document.hidden) frame = requestAnimationFrame(tick);
  }
  document.addEventListener('visibilitychange', resume);
  resume();
  return () => { cancelAnimationFrame(frame); document.removeEventListener('visibilitychange', resume); };
}

export function useStepMotion(workspace:WorkspaceState|null, setWorkspace:Dispatch<SetStateAction<WorkspaceState|null>>, quiet:boolean, covered:boolean) {
  const [event, set] = useState<StepSignal>();
  const canvas = workspace?.items.find(c => c.id === workspace.currentId);
  const scope = JSON.stringify([workspace?.namespace,canvas?.id,canvas?.expId,canvas?.round,canvas?.draft.planRef?.planId]);
  const panel = canvas?.openNode;
  const version = canvas?.draft.write?.verifiedVersion;
  const signal = event?.scope===scope && event.version===version && !covered ? event : undefined;
  const id = canvas?.id;
  function confirmed(message:string, verifiedVersion:string) {
    if (panel==='delivery' && !covered) set({scope,phase:'verified',message,version:verifiedVersion});
  }
  useLayoutEffect(()=>{
    if (!event) return;
    const {phase}=event;
    const receipt=phase==='verified'||phase==='leaving';
    if (!signal || (panel && (panel!=='delivery' || !receipt))) { set(undefined); return; }
    const advance=(phase:StepSignal['phase'])=>set(current=>current===event ? {...event,phase}:current);
    if (!panel && receipt) { advance(quiet?'arrived':'flight'); return; }
    if (phase==='flight' && quiet) { advance('arrived'); return; }
    const duration={verified:1250,leaving:quiet?0:170,flight:2050,arrived:1200};
    return visibleClock(duration[phase],()=>{
      if (phase==='verified') advance('leaving');
      else if (phase==='leaving') {
        setWorkspace(ws=>ws && id && ws.currentId===id && ws.items.some(c=>c.id===id && c.openNode==='delivery')
          ? setCanvasOpenNode(ws,id,null) : ws);
      } else if (phase==='flight') advance('arrived');
      else set(undefined);
    });
  },[event,signal,panel,quiet,id,setWorkspace]);
  useLayoutEffect(()=>{
    if (event && !panel && document.activeElement===document.body) {
      document.querySelector<HTMLElement>('#board [data-node=delivery]')?.focus({preventScroll:true});
    }
  },[event,panel]);
  return {signal,confirmed};
}

export function Transfer({d}:{d:string}) {
  const trail = useRef<SVGPathElement>(null);
  const packet = useRef<SVGGElement>(null);
  useLayoutEffect(()=>{
    const path = trail.current!, badge = packet.current!;
    const length = path.getTotalLength();
    return visibleClock(2020,()=>{},t=>{
      const distance = length*(.5-.5*Math.cos(Math.PI*t));
      const {x,y}=path.getPointAtLength(distance);
      path.style.strokeDasharray=`${distance} ${length+1}`;
      badge.setAttribute('transform',`translate(${x} ${y})`);
      badge.style.opacity=String(Math.min(1,t*12,(1-t)*12));
    });
  },[d]);
  return <g className="step-transfer">
    <path ref={trail} d={d} strokeDasharray="0 5000"/>
    <g ref={packet} opacity="0">
      <rect x="-37" y="-16" width="74" height="32" rx="10"/>
        <path d="M-26 -8h10l5 5v11h-15z M-16 -8v6h5 M-22 2h7"/>
        <text x="12" y="5" textAnchor="middle">Skill</text>
    </g>
  </g>;
}

export function StepNotice({signal}:{signal:StepSignal}) {
  return <div className="step-receipt" role="status"><SvgIcon id="check" size={18}/>{signal.message}</div>;
}
