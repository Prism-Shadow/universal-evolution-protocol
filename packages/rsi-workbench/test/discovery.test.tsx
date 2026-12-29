import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Board, Thumbnail } from '../src/board';
import { createCanvas } from '../src/canvasState';
import { DiscoveryContext, scanText, startScan, type ScanFrame } from '../src/discovery';

describe('canvas discovery', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([['agent',1300],['adapter',1040],['skill',1400],['sessions',1400]] as const)(
    'plays only the confirmed %s beat, even when the result is immediate', (target, duration) => {
      const frames: (ScanFrame | null)[] = [];
      const reveal = vi.fn();
      startScan(target, false, frame => frames.push(frame)).resolve({count:1,reveal});
      vi.advanceTimersByTime(duration-1);
      expect(frames.at(-1)).toEqual({node:target,target,ready:true,
        ...(target === 'sessions' ? {progress:{completed:1,total:1}} : {})});
      expect(reveal).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(frames.at(-1)).toMatchObject({node:target,count:1});
      vi.advanceTimersByTime(420);
      expect(reveal).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(5000);
      expect(frames.at(-1)).toBeNull();
      expect(frames.every(frame => !frame || frame.node === target)).toBe(true);
    });

  it('starts the requested preview on the Skill without replaying the connection', () => {
    const frames: (ScanFrame | null)[] = [];
    const scan = startScan('skill', false, frame => frames.push(frame));
    scan.progress(1, 3);
    expect(frames.at(-1)).toMatchObject({node:'skill', progress:{completed:1,total:3}});
    expect(scanText(frames.at(-1)!)).toBe('扫描 Skill · 1 / 3');
    expect(scanText(frames.at(-1)!, false)).toBe('扫描 Skill');
    scan.resolve({count:3});
    vi.advanceTimersByTime(1400);
    expect(frames.at(-1)).toMatchObject({node:'skill', count:3});
    expect(frames.every(frame => frame?.node === 'skill')).toBe(true);
    vi.runAllTimers();
    expect(frames.at(-1)).toBeNull();
  });

  it('animates generation from the imported sessions and waits for a validated bank', () => {
    const paint = vi.fn();
    const scan = startScan('bench', false, paint);
    expect(paint).toHaveBeenLastCalledWith({node:'sessions', target:'bench', ready:false});
    vi.advanceTimersByTime(5000);
    expect(paint).toHaveBeenLastCalledWith({node:'bench',target:'bench',ready:false});
    const reveal = vi.fn();
    scan.resolve({count:4,reveal});
    expect(reveal).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(reveal).toHaveBeenCalledOnce();
  });

  it('starts session discovery immediately on history and never replays the adapter', () => {
    const frames: (ScanFrame | null)[] = [];
    const scan = startScan('sessions', false, frame => frames.push(frame));
    expect(frames).toEqual([{target:'sessions', node:'sessions', ready:false}]);
    const reveal = vi.fn();
    scan.resolve({ count: 4, reveal });
    vi.advanceTimersByTime(1400);
    expect(frames.at(-1)).toMatchObject({node:'sessions', count:4});
    vi.advanceTimersByTime(420);
    expect(reveal).toHaveBeenCalledOnce();
    expect(frames.every(frame => !frame || frame.node === 'sessions')).toBe(true);
  });

  it('holds a slow preview at the target without manufacturing a result', () => {
    const paint = vi.fn();
    const reveal = vi.fn();
    const scan = startScan('skill', false, paint);
    vi.advanceTimersByTime(15_000);
    expect(paint.mock.calls.map(([frame]) => frame.node)).toEqual(['skill']);
    expect(paint).toHaveBeenLastCalledWith({target: 'skill', node: 'skill', ready: false});
    scan.reveal();
    expect(scan.signal.aborted).toBe(false);
    scan.resolve({ count: 7, reveal });
    expect(paint).toHaveBeenLastCalledWith({target: 'skill', node: 'skill', ready: true, count: 7});
    vi.runAllTimers();
    expect(reveal).toHaveBeenCalledOnce();
    expect(paint).toHaveBeenLastCalledWith(null);
  });

  it('retains visible stages on a fast response and allows immediate reveal', () => {
    const paint = vi.fn();
    const scan = startScan('skill', false, paint);
    const reveal = vi.fn();
    scan.resolve({ count: 2, reveal });
    expect(paint).toHaveBeenLastCalledWith({target: 'skill', node: 'skill', ready: true});
    expect(reveal).not.toHaveBeenCalled();
    scan.reveal();
    vi.runAllTimers();
    expect(reveal).toHaveBeenCalledOnce();
    expect(paint).toHaveBeenLastCalledWith(null);
  });

  it.each([false, true])('discards canceled results, including after response (ready=%s)', ready => {
    const paint = vi.fn();
    const scan = startScan('skill', false, paint);
    const reveal = vi.fn();
    if (ready) scan.resolve({ count: 2, reveal });
    scan.cancel();
    if (!ready) scan.resolve({ count: 2, reveal });
    scan.reveal();
    expect(scan.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(paint).toHaveBeenLastCalledWith(null);
    expect(reveal).not.toHaveBeenCalled();
  });

  it('separates a missing response from a valid empty list', () => {
    const frames: (ScanFrame | null)[] = [];
    const scan = startScan('sessions', false, frame => frames.push(frame));
    scan.resolve({count: 0});
    vi.runAllTimers();
    expect(frames.some(f => f?.node === 'skill')).toBe(false);
    expect(scanText(frames.at(-2)!)).toBe('没有历史会话');
    const failed = startScan('skill', false, frame => frames.push(frame));
    failed.resolve(undefined);
    vi.runAllTimers();
    expect(frames.slice(-2)).toEqual([{target:'skill', node:'skill', ready:false}, null]);
  });

  it('skips choreography and completion delays with reduced motion', () => {
    const paint = vi.fn();
    const reveal = vi.fn();
    startScan('skill', true, paint).resolve({ count: 5, reveal });
    expect(paint.mock.calls).toEqual([[{ target:'skill', node:'skill', ready:false }], [null]]);
    expect(vi.getTimerCount()).toBe(0);
    expect(reveal).toHaveBeenCalledOnce();
  });

  it('lights only the active canvas, its thumbnail and the requested wire', () => {
    const source = {source_id:'src', driver:'codex', name:'Codex'};
    const overview = {namespace:'qa', sources:[source], targets:[], benchmarks:[], experiments:[], session:{}};
    const canvas = createCanvas('test', {source});
    const other = createCanvas('other', {source});
    const frame: ScanFrame = {target:'skill', node:'skill', ready:false};
    const render = (quiet: boolean) => renderToStaticMarkup(
      <DiscoveryContext.Provider value={{canvasId:canvas.id, frame, run:vi.fn(), reveal:vi.fn(), cancel:vi.fn()}}>
        <Thumbnail overview={overview} canvas={canvas} />
        <Thumbnail overview={overview} canvas={other} />
        <Board overview={overview} canvas={canvas} open={vi.fn()} onCameraChange={vi.fn()} quiet={quiet} />
      </DiscoveryContext.Provider>,
    );
    const html = render(false);
    expect(html.match(/mini-card seeking/g)).toHaveLength(1);
    expect(html).toMatch(/class="node node-demo seeking" data-node="skill"/);
    expect(html).toMatch(/class="edge scanning"[^>]*data-edge="get"/);
    expect(html).not.toMatch(/class="edge scanning"[^>]*data-edge="collect"/);
    expect(html).toContain('scan-pulse');
    expect(render(true)).not.toContain('scan-pulse');
    expect(canvas.draft).toEqual({source});
  });
});
