import { describe, expect, it, vi } from 'vitest';
import { retrySourceRead } from '../src/sourceRetry';
import type { Api, Overview, Target } from '../src/contract';
import { globalSources, selectSkill, selectSource, skillSections, syncGlobalSkills, withCatalog } from '../src/skillCatalog';

const codex = {source_id:'codex:one', name:'Codex', driver:'codex', global_skills:true};
const claude = {source_id:'cc', name:'Claude Code', driver:'claude_code', global_skills:true};
const project = {...codex, source_id:'local-project', global_skills:false};
const t = {source_id:codex.source_id, target_id:'skill:review', scope:'default', version:'digest:2'};
const overview: Overview = {namespace:'test', sources:[codex,project,claude], targets:[t],
  benchmarks:[], experiments:[], session:{source:'local_handoff'}};

describe('automatic global Skill discovery', () => {
  it('never enumerates a project binding, other scopes, sessions or unchanged versions', async () => {
    const twin = {...t,source_id:claude.source_id};
    const add = {...t,target_id:'skill:new'};
    const api = vi.fn(async (path:string, body:unknown) => {
      if (path.endsWith('preview')) {
        expect(body).toEqual({scope:'default',kind:'skill',include_sections:true});
        return { targets:[t,twin,add,add,{...t,scope:'project_abc'},{...t,target_id:'skill:review#intro'},
          {...t,target_id:'prompt:x'},{...t,source_id:'unrelated'}] };
      }
      if (path.endsWith('import')) {
        const target = path.includes('codex%3Aone') ? add : twin;
        expect(body).toEqual({scope:'default',target_id:target.target_id,version:target.version});
        return {target};
      }
      throw new Error('unexpected API');
    });
    const progress = vi.fn();
    const catalog = await syncGlobalSkills(api as Api,overview,new AbortController().signal,progress);
    expect(catalog).toEqual({sources:[codex,claude],skills:[t,add,twin],issues:[]});
    expect(api.mock.calls.map(([path]) => path)).toEqual([
      '/sources/codex%3Aone/targets/preview','/sources/cc/targets/preview',
      '/sources/codex%3Aone/targets/import','/sources/cc/targets/import']);
    expect(progress).toHaveBeenLastCalledWith(3,3);
    const draft = withCatalog({},catalog);
    expect(draft.source).toEqual(codex);
    expect(draft.target).toBeUndefined();
    expect(selectSkill(draft,claude,twin)).toMatchObject({source:claude,target:twin});
    const bound = {...draft, target:t, benchmark:{name:'bank',benchmark_id:'one'},evidence:['s']};
    expect(withCatalog(bound,catalog).benchmark).toEqual(bound.benchmark);
    expect(selectSkill(bound,codex,t)).toEqual(bound);
    expect(selectSkill(bound,claude,twin).benchmark).toBeUndefined();
    expect(selectSkill(bound,codex,{...t,version:'digest:3'}).evidence).toBeUndefined();
    expect(selectSource(bound,codex)).toBe(bound);
    expect(selectSource(bound,claude)).toEqual({catalog,source:claude});
  });

  it('keeps section choices on cached and fresh bundles without pulling each section', async () => {
    const add = {...t,target_id:'skill:new'};
    const api = vi.fn(async (path:string) => path.endsWith('preview')
      ? {targets:[{...t,sections:['rules','rules','../bad','a#b']}, {...add,sections:['body','output']}]}
      : {target:add});
    const catalog = await syncGlobalSkills(api as Api,{...overview,sources:[codex]},new AbortController().signal,vi.fn());
    expect(api).toHaveBeenCalledTimes(2);
    const [rules] = skillSections(catalog.skills[0]!);
    expect(skillSections(catalog.skills[0]!)).toEqual([{...catalog.skills[0],target_id:'skill:review#rules',binding_id:'review'}]);
    expect(skillSections(catalog.skills[1]!).map(s => s.target_id)).toEqual(['skill:new#body','skill:new#output']);
    const bank = {name:'bank',benchmark_id:'one'};
    const draft = {catalog, source:codex, target:t, benchmark:bank, evidence:['s'], algorithm:'skillopt'};
    const selected = selectSkill(draft,codex,rules!);
    expect(selected.algorithm).toBeUndefined();
    expect(selected).toMatchObject({benchmark:bank,evidence:['s'],target:rules});
    expect(selectSkill(selected,codex,t).benchmark).toEqual(bank);
    expect(selectSkill(selected,codex,{...rules!,version:'digest:3'}).benchmark).toBeUndefined();
  });

  it('skips remote consoles and project-only sources without guessing a global root', () => {
    expect(globalSources({...overview,session:{source:'saved',l3_url:'https://example.org'}})).toEqual([]);
    expect(globalSources({...overview,sources:[project]})).toEqual([]);
  });

  it('discovers Penguin and OpenCode beside Codex and Claude Code on one page', async () => {
    const penguin = {source_id:'penguin:one', name:'Penguin', driver:'penguin', global_skills:true};
    const opencode = {source_id:'oc', name:'OpenCode', driver:'opencode', global_skills:true};
    const custom = {source_id:'custom', name:'Custom', driver:'custom', global_skills:true};
    const all = {...overview, sources:[codex,project,claude,penguin,opencode,custom]};
    expect(globalSources(all)).toEqual([codex,claude,penguin,opencode]);
    const api = vi.fn(async (path:string) => {
      const source = all.sources.find(s => path.startsWith(`/sources/${encodeURIComponent(s.source_id)}/targets/`))!;
      const target = {...t, source_id:source.source_id};
      return path.endsWith('preview') ? {targets:[target]} : {target};
    });
    const catalog = await syncGlobalSkills(api as Api, all, new AbortController().signal, vi.fn());
    expect(catalog.sources).toEqual([codex,claude,penguin,opencode]);
    expect(catalog.skills.map(s => s.source_id)).toEqual([codex.source_id,claude.source_id,penguin.source_id,opencode.source_id]);
    expect(catalog.issues).toEqual([]);
    const called = api.mock.calls.map(([path]) => path);
    expect(called.some(path => path.includes('local-project') || path.includes('custom'))).toBe(false);
  });

  it('keeps successful items, accepts exact duplicates and rejects drifted results', async () => {
    const more = ['same','stale','other'].map(id=>({...t,target_id:'skill:'+id}));
    const api = vi.fn(async (path:string, body:Target) => {
      if (path.includes('/cc/')) throw new Error('offline');
      if (path.endsWith('preview')) return {targets:[t,...more]};
      if (body.target_id === 'skill:same') throw Object.assign(new Error(), {status:409,code:'target_already_imported'});
      if (body.target_id === 'skill:other') throw Object.assign(new Error(), {status:409,code:'binding_conflict'});
      return {target:{...more[1],version:'drifted'}};
    });
    const catalog = await syncGlobalSkills(api as Api,overview,new AbortController().signal,vi.fn());
    expect(catalog.issues).toHaveLength(3);
    expect(catalog.skills).toEqual([t,more[0]]);
    expect(catalog.sources).toEqual([codex]);
  });

  it('stops queued imports when cancelled and never exceeds four concurrent calls', async () => {
    const controller = new AbortController();
    const targets = Array.from({length:12},(_,i)=>({...t,target_id:'skill:x'+i}));
    let issued=0;
    const api = vi.fn(async (path:string, body:Target) => {
      if (path.endsWith('preview')) return {targets};
      issued++;
      await Promise.resolve();
      controller.abort();
      return {target:{...body,source_id:codex.source_id}};
    });
    await expect(syncGlobalSkills(api as Api,overview,controller.signal,vi.fn())).rejects.toMatchObject({name:'AbortError'});
    expect(issued).toBe(4);
  });

  it('retries only the failed source read and never repeats an import or a removed source', () => {
    const actions = { preview:vi.fn(), chooseWorkspace:vi.fn(), scanSkills:vi.fn() };
    retrySourceRead({kind:'preview',source:project}, overview.sources, actions);
    retrySourceRead({kind:'preview',source:project}, [codex], actions);
    retrySourceRead({kind:'workspace'}, overview.sources, actions);
    retrySourceRead({kind:'import',source:project}, overview.sources, actions);
    expect(actions.preview.mock.calls).toEqual([[project]]);
    expect(actions.chooseWorkspace).toHaveBeenCalledOnce();
    expect(actions.scanSkills).not.toHaveBeenCalled();
    retrySourceRead(undefined, overview.sources, actions);
    expect(actions.scanSkills).toHaveBeenCalledOnce();
  });
});
