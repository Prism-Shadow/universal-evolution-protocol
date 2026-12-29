import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Api, Draft, Experiment, Overview, SessionRef } from '../src/contract';
import {
  addCanvas, archiveCanvas, bindCanvasExperiment, computeNodeContent, computeNodeStates, loadWorkspace, openRunRecord,
  reconcileOverview, removeLocalCanvas, saveWorkspace, setCanvasDraft, storageKeyForNamespace,
  unsyncedExperiments, workspaceWriter,
} from '../src/canvasState';
import { ExperimentSync } from '../src/ExperimentSync';
import { importSessions, readTask, reviewEvidence, sessionKey, sessionPage, sessionVersionKey } from '../src/sessionTasks';
import { selectSavedBank } from '../src/selection';
import { selectSkill, selectSource } from '../src/skillCatalog';
import Panel from '../src/Panel';

const source = { source_id: 'src', name: 'Codex', driver: 'codex' };
const target = { source_id: 'src', target_id: 'skill:orders', scope: 'default', version: 'old:1' };
const bank = { benchmark_id: 'bank', name: 'Orders', diagnostic: 1, holdout: 1 };
const overview: Overview = {
  namespace: 'test', sources: [source], targets: [target], experiments: [], benchmarks: [bank], session: {},
};
const ref: SessionRef = {
  source_id: 'src', session_id: 'saved', stored_revision: 3, turn: 1,
  content_sha256: 'digest', metadata_sha256: 'metadata',
};
const live = { source_id: 'src', session_id: 'other', on_demand: true };
const signal = new AbortController().signal;
const questions = [{ role: 'user', text: 'First question' }, { role: 'user', text: 'Private second task' }];
const exp: Experiment = {
  exp_id: 'external', current_round: 1, name: 'External', status: 'running',
  source_id: 'src', target_id: 'skill:orders', benchmark_id: 'bank',
};

function storage() {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) };
}

afterEach(() => vi.unstubAllGlobals());

describe('shared workbench resources', () => {
  it('lists saved metadata without scanning and never reimports a stored revision in a mixed selection', async () => {
    const saved = { ...live, on_demand: false, stored_revision: 1 };
    const api = vi.fn(async (path: string, body?: unknown) => {
      if (path === '/sessions?source_id=src&limit=25&offset=0&stored=1') {
        return { sessions: [ref, live, { ...ref, source_id: 'other' }], total: 3 };
      }
      if (path === '/sessions/materialize') {
        expect(body).toEqual({ source_id: 'src', session_ids: ['other'] });
        return { sessions: [saved] };
      }
      if (path === '/sessions/src/saved?revision=3') return { session: ref, records: questions };
      if (path === '/sessions/src/other?revision=1') return { session: saved, records: questions };
      throw new Error('Unexpected request ' + path);
    });
    const read = api as Api;
    expect(await sessionPage(read, 'src', 0, signal, true)).toEqual({ items: [ref], next: null, stored: true });
    const tasks = await importSessions(read, [ref, live], [], new Map([[sessionKey(ref), 1]]), new Map(), signal);
    expect(tasks.map(t => [t.session_id, t.statement, t.stored_revision])).toEqual([
      ['saved', 'Private second task', 3], ['other', 'First question', 1],
    ]);
    expect(api).toHaveBeenCalledTimes(4);
    const same = await importSessions(read, tasks, tasks, new Map(), new Map(), signal);
    expect(same[0]).toBe(tasks[0]);
    expect(api).toHaveBeenCalledTimes(4);
    const edited = { ...same[0]!, statement: 'manual', edits: { statement: 'manual', rubric: 'edited' } };
    const changed = await importSessions(read, [edited], [edited], new Map([[sessionKey(edited), 0]]), new Map(), signal);
    expect(changed[0]?.statement).toBe('First question');
    expect(changed[0]?.rubric).not.toBe('edited');
    expect(changed[0]?.edits).toBeUndefined();
  });

  it('keeps manual edits when a live selection resolves to the same revision and turn', async () => {
    const row = { source_id: ref.source_id, session_id: ref.session_id, on_demand: true };
    const api = vi.fn(async (path: string) => path === '/sessions/materialize'
      ? { sessions: [ref] }
      : { session: ref, records: questions }) as Api;
    const previous = { ...ref, statement: 'edited task', rubric: 'edited rubric',
      edits: { statement: 'edited task', rubric: 'edited rubric' } };
    const select = (previews: Map<string, string[]>, turns = new Map<string, number>()) =>
      importSessions(api, [row], [previous], turns, previews, signal);
    expect((await select(new Map()))[0]).toBe(previous);
    const preview = new Map([[sessionVersionKey(row), questions.map(q => q.text)]]);
    expect((await select(preview))[0]).toBe(previous);
    const [changed] = await select(preview, new Map([[sessionKey(row), 0]]));
    expect(changed?.statement).toBe('First question');
    expect(changed?.edits).toBeUndefined();
    preview.set(sessionVersionKey(row), ['First question', 'changed after preview']);
    await expect(select(preview)).rejects.toThrow('预览后变化');
  });

  it('keeps cached questions and turn choices scoped to the exact revision', async () => {
    const row = { source_id: ref.source_id, session_id: ref.session_id, on_demand: true };
    const updated = { ...row, stored_revision: 4, content_sha256: 'changed' };
    const api = vi.fn(async (path: string) => path === '/sessions/materialize'
      ? { sessions: [updated] }
      : { session: updated, records: [{ role: 'user', text: 'new first task' }] }) as Api;
    const prior = { ...ref, statement: 'private second', rubric: 'old', edits: { statement: 'old edit' } };
    const previews = new Map([[sessionVersionKey(ref), ['old first', 'private second']]]);
    expect(sessionVersionKey(row)).not.toBe(sessionVersionKey(ref));
    expect(sessionVersionKey(updated)).not.toBe(sessionVersionKey(ref));
    const [next] = await importSessions(api, [row], [prior], new Map(), previews, signal);
    expect(next).toMatchObject({ turn: 0, statement: 'new first task', stored_revision: 4 });
    expect(next?.edits).toBeUndefined();
    previews.set(sessionVersionKey(row), ['stale live preview']);
    await expect(importSessions(api, [row], [prior], new Map(), previews, signal)).rejects.toThrow('预览后变化');
  });

  it('rejects a mismatched preview, missing materialization or different version, without silently using live records', async () => {
    const api = vi.fn(async () => ({ session: ref, records: questions })) as Api;
    await expect(readTask(api, ref, signal, 'Old title')).rejects.toThrow('预览后变化');
    await expect(readTask(api, { ...ref, stored_revision: 2 }, signal)).rejects.toThrow('已变化');
    await expect(readTask(api, { ...ref, content_sha256: 'newer' }, signal)).rejects.toThrow('已变化');
    await expect(importSessions(api, [live], [], new Map(), new Map(), signal)).rejects.toThrow('保存失败');
    const task = await readTask(api, ref, signal);
    await expect(reviewEvidence(api, task, signal)).resolves.toEqual({
      session_id: 'saved', digest: 'digest:metadata', stored_revision: 3,
    });
    await expect(reviewEvidence(api, { ...task, metadata_sha256: 'changed' }, signal)).rejects.toThrow('不一致');
  });

  it('offers reuse after skipping history without bypassing missing prerequisites', () => {
    const html = renderToStaticMarkup(<Panel canvasId="c" node="bench" overview={overview} draft={{source,target,history:"skipped"}}
      api={vi.fn()} setDraft={vi.fn()} bind={vi.fn()} round={1} setRound={vi.fn()} open={vi.fn()} refresh={vi.fn()}/>);
    expect(html).toContain('复用已有题库');
    expect(html).toContain(bank.name);
    const picked = selectSavedBank({ evidence: ['old'], pendingBenchmarkId: 'late' }, bank);
    expect(computeNodeStates({ ...reconcileOverview(null, overview).items[0]!, draft: picked }, overview).bench).toBe('locked');
    expect(picked.evidence).toBeUndefined();
    expect(picked.pendingBenchmarkId).toBeUndefined();
    const draft = selectSkill(selectSource(picked, source), source, target);
    expect(draft.benchmark).toBe(bank);
    expect(computeNodeStates({ ...reconcileOverview(null, overview).items[0]!, draft }, overview).engine).toBe('locked');
  });

  it('drops inputs on a direct rebind of the same Skill and version', () => {
    const draft = { source, target: { ...target, binding_id: 'old' }, candidate: 'old text', improvementGoal: 'old goal' };
    const rebound = selectSkill(draft, source, { ...target, binding_id: 'new' });
    expect(rebound.candidate).toBeUndefined();
    expect(rebound.improvementGoal).toBeUndefined();
  });

  it.each([
    { target_id: 'skill:other' }, { scope: 'team' }, { version: 'new:2' }, { binding_id: 'different' },
  ])('never restores a candidate over a different target binding %o', change => {
    const local = storage();
    const first = storage();
    vi.stubGlobal('localStorage', local);
    vi.stubGlobal('sessionStorage', first);
    const ws = reconcileOverview(null, overview);
    const original = setCanvasDraft(ws, ws.currentId!, { source, target, benchmark: bank,
      mode: 'comparison', candidate: 'private candidate', improvementGoal: 'old target goal' });
    saveWorkspace(original);
    vi.stubGlobal('sessionStorage', storage());
    saveWorkspace(setCanvasDraft(original, ws.currentId!, { source, target: { ...target, ...change },
      benchmark: bank, mode: 'comparison' }));
    vi.stubGlobal('sessionStorage', first);
    const restored = loadWorkspace(overview.namespace)!.items[0]!.draft;
    expect(restored.target).toMatchObject(change);
    expect(restored.candidate).toBeUndefined();
    expect(restored.improvementGoal).toBeUndefined();
  });

  it('restores immutable references and tab edits but no trace text, scan cache, evidence or plan authorization', async () => {
    const local = storage();
    const tab = storage();
    vi.stubGlobal('localStorage', local);
    vi.stubGlobal('sessionStorage', tab);
    const original = reconcileOverview(null, overview);
    const draft: Draft = {
      source, target, benchmark: bank, runs: '4', algorithm: 'SkillOpt', mode: 'comparison',
      concurrency: '2', candidate: 'local candidate', improvementGoal: 'custom goal',
      sessionIndex: { items: [{ ...live, title: 'unselected title' }], next: null },
      selectedSessions: [ref, live], selectedTurns: { [sessionKey(live)]: 2 },
      imported: [{ ...ref, title: 'private title', statement: 'Private second task', rubric: 'edited',
        edits: { rubric: 'edited' } }],
      evidence: ['sensitive opt-in'], pendingBenchmarkId: 'pending',
      bankEditor: { title: 'untitled', diagnostic: [{ statement: 'test input', rubric: '' }], holdout: [] },
    };
    const ws = setCanvasDraft(original, original.currentId!, draft);
    expect(saveWorkspace(ws)).toBe(true);
    const key = storageKeyForNamespace(overview.namespace);
    expect(local.getItem(key)).not.toMatch(/unselected|private|opt-in|edited|custom goal|test input|candidate|Skill body/i);
    expect(tab.getItem(key)).not.toMatch(/private|opt-in|unselected/i);
    const reload = reconcileOverview(loadWorkspace(overview.namespace), {
      ...overview, targets: [{ ...target, version: 'new:2' }],
    }).items[0]!.draft;
    expect(reload).toMatchObject({
      source, target, benchmark: bank, mode: 'comparison', runs: '4', algorithm: 'SkillOpt', concurrency: '2',
      candidate: 'local candidate', improvementGoal: 'custom goal', bankEditor: draft.bankEditor,
      selectedTurns: { [sessionKey(live)]: 2 }, restoredBenchmarkId: 'pending',
    });
    expect(reload.selectedSessions?.map(sessionKey)).toEqual([sessionKey(ref), sessionKey(live)]);
    expect(reload.evidence).toBeUndefined();
    expect(reload.pendingBenchmarkId).toBeUndefined();
    expect(reload.sessionIndex).toBeUndefined();
    expect(reload.imported).toBeUndefined();
    const api = vi.fn(async () => ({ session: ref, records: questions })) as Api;
    expect(await readTask(api, reload.restoreSessions![0]!, signal)).toMatchObject({
      statement: 'Private second task', rubric: 'edited', stored_revision: 3, turn: 1,
    });
    expect(api).toHaveBeenCalledExactlyOnceWith('/sessions/src/saved?revision=3', undefined, signal);
    expect(loadWorkspace('another')).toBeNull();
    vi.stubGlobal('sessionStorage', storage());
    const otherTab = loadWorkspace(overview.namespace)!.items[0]!.draft;
    expect(otherTab.restoreSessions![0]!.edits).toBeUndefined();
    expect(otherTab.candidate).toBeUndefined();
    expect(otherTab.benchmark?.benchmark_id).toBe('bank');
  });
});

describe('concurrent workbench tabs', () => {
  function twoTabs() {
    vi.stubGlobal('localStorage', storage());
    vi.stubGlobal('sessionStorage', storage());
    const start = reconcileOverview(null, overview, false);
    saveWorkspace(start);
    const a = loadWorkspace(overview.namespace)!;
    vi.stubGlobal('sessionStorage', storage());
    return { a, b: loadWorkspace(overview.namespace)! };
  }

  it('merges the same verified receipt on rollback without treating JSON key order as an edit', async () => {
    const {a}=twoTabs();
    const writer=workspaceWriter(overview.namespace);
    const write={expId:exp.exp_id,round:1,requestId:'request',candidateHash:'candidate',verifiedVersion:'digest:2'};
    const applied=bindCanvasExperiment(setCanvasDraft(a,a.currentId!,{source,target,write}),a.currentId!,{...exp,status:'deployed'});
    expect(await writer.save(applied)).toBe(true);
    const other=loadWorkspace(overview.namespace)!;
    const renamed={...other,items:other.items.map(item=>({...item,name:'另一个窗口',named:true}))};
    expect(saveWorkspace(renamed,other)).toBe(true);
    const rollback=setCanvasDraft(applied,a.currentId!,d=>({...d,write:undefined}));
    expect(await writer.save(rollback)).toBe(true);
    const restored=loadWorkspace(overview.namespace)!.items[0]!;
    expect(restored.name).toBe('另一个窗口');
    expect(restored.draft.write).toBeUndefined();
    const synced=reconcileOverview(applied,{...overview,experiments:[{...exp,status:'rolled_back'}]});
    expect(synced.items[0]!.draft.write).toBeUndefined();
    expect(computeNodeContent(synced.items[0]!,overview,'adapter',{...exp,status:'rolled_back'}).detail).not.toContain('已写回');
    expect(saveWorkspace(synced,applied)).toBe(true);
  });

  it('does not erase a different verified version or its edits during rollback', () => {
    const {a}=twoTabs();
    const write={expId:exp.exp_id,round:1,requestId:'r',candidateHash:'c',verifiedVersion:'one:2'};
    const applied=setCanvasDraft(a,a.currentId!,{source,target,write});
    expect(saveWorkspace(applied,a)).toBe(true);
    const other=loadWorkspace(overview.namespace)!;
    const changed=setCanvasDraft(other,a.currentId!,d=>({...d,runs:'5',write:{...write,verifiedVersion:'other:3'}}));
    expect(saveWorkspace(changed,other)).toBe(true);
    expect(saveWorkspace(setCanvasDraft(applied,a.currentId!,d=>({...d,write:undefined})),applied)).toBe('conflict');
    expect(loadWorkspace(overview.namespace)!.items[0]!.draft).toMatchObject({runs:'5',write:{verifiedVersion:'other:3'}});
  });

  it('flushes tab edits synchronously even if another page holds the workspace lock', async () => {
    const { a } = twoTabs();
    saveWorkspace(setCanvasDraft(a, a.currentId!, { source, target, mode: 'comparison', benchmark: bank }));
    let release!: () => void;
    const lock = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal('navigator', { locks: { request: async (_key: string, commit: () => unknown) => {
      await lock;
      return commit();
    } } });
    const writer = workspaceWriter(overview.namespace);
    const initial = writer.initial!;
    const pending = writer.save(setCanvasDraft(initial, initial.currentId!, d => ({ ...d, candidate: 'last key' })));
    expect(loadWorkspace(overview.namespace)?.items[0]?.draft.candidate).toBe('last key');
    release();
    await expect(pending).resolves.toBe(true);
  });

  it('recovers the latest queued references on reload without overwriting another tab', async () => {
    const { a, b } = twoTabs();
    const writer = workspaceWriter(overview.namespace);
    // The page unloads with both callbacks still waiting on the other tab's lock.
    vi.stubGlobal('navigator', { locks: { request: () => new Promise(() => {}) } });
    const created = addCanvas(a);
    void writer.save(created);
    void writer.save(setCanvasDraft(created, created.currentId!, {
      source, target, benchmark: bank, candidate: 'my candidate', evidence: ['not persisted'],
    }));
    const tab = sessionStorage;
    vi.stubGlobal('sessionStorage', storage());
    saveWorkspace(setCanvasDraft(b, b.currentId!, { runs: '3' }), b);
    vi.stubGlobal('sessionStorage', tab);
    vi.stubGlobal('navigator', {});
    const reloaded = workspaceWriter(overview.namespace);
    expect(reloaded.initial?.currentId).toBe(created.currentId);
    expect(reloaded.initial?.items[0]?.draft).toMatchObject({ candidate: 'my candidate', benchmark: { benchmark_id: 'bank' } });
    expect(reloaded.initial?.items[0]?.draft.evidence).toBeUndefined();
    expect(reloaded.initial?.items[1]?.draft.runs).toBe('3');
    expect(await reloaded.save(reloaded.initial!)).toBe(true);
    expect(loadWorkspace(overview.namespace, false)?.items.map(item => item.id)).toEqual([created.currentId, b.currentId]);
    expect(tab.getItem(storageKeyForNamespace(overview.namespace))).not.toContain('pending');
  });

  it('does not lose a new experiment when a stale tab receives an overview or edits another canvas', () => {
    const { a, b } = twoTabs();
    const added = addCanvas(a);
    const newer = setCanvasDraft(added, added.currentId!, { source, target, benchmark: bank });
    expect(saveWorkspace(newer, a)).toBe(true);
    const refresh = reconcileOverview(b, { ...overview, experiments: [exp] }, false);
    expect(saveWorkspace(refresh, b)).toBe(true);
    const reload = () => loadWorkspace(overview.namespace)!;
    expect(reload().items.map(item => item.id)).toEqual([added.currentId, a.currentId]);
    const edited = setCanvasDraft(refresh, b.currentId!, { runs: '5' });
    expect(saveWorkspace(edited, refresh)).toBe(true);
    expect(reload().items.map(item => [item.id, item.draft.runs, item.draft.benchmark?.benchmark_id]))
      .toEqual([[added.currentId, undefined, 'bank'], [b.currentId, '5', undefined]]);
  });

  it('rejects conflicting settings and never revives a deleted canvas on a stale write', () => {
    const { a, b } = twoTabs();
    const first = setCanvasDraft(a, a.currentId!, { runs: '3' });
    saveWorkspace(first, a);
    const stale = setCanvasDraft(b, b.currentId!, { runs: '4' });
    expect(saveWorkspace(stale, b)).toBe('conflict');
    expect(loadWorkspace(overview.namespace)?.items[0]?.draft.runs).toBe('3');
    const deleted = removeLocalCanvas(addCanvas(first), a.currentId!);
    saveWorkspace(deleted, first);
    expect(saveWorkspace(stale, b)).toBe('conflict');
    expect(loadWorkspace(overview.namespace)?.items.map(item => item.id)).toEqual([deleted.currentId]);
  });

  it('applies archive and removal from the second tab that synced the same external experiment', () => {
    const { a, b } = twoTabs();
    const catalog = { ...overview, experiments: [exp] };
    const first = reconcileOverview(a, catalog);
    const second = reconcileOverview(b, catalog);
    saveWorkspace(first, a);
    saveWorkspace(second, b);
    const localId = second.items.find(item => item.expId === exp.exp_id)!.id;
    const archived = archiveCanvas(second, localId);
    expect(saveWorkspace(archived, second)).toBe(true);
    expect(loadWorkspace(overview.namespace)?.items.find(item => item.expId === exp.exp_id)?.archived).toBe(true);
    saveWorkspace(removeLocalCanvas(archived, localId), archived);
    const reload = loadWorkspace(overview.namespace)!;
    expect(reload.items.map(item => item.id)).toEqual([a.currentId]);
    expect(unsyncedExperiments(reload, catalog)).toEqual([]);
  });

  it('keeps the originating canvas when a different tab synced its in-flight allocation first', () => {
    const { a, b } = twoTabs();
    const synced = reconcileOverview(b, { ...overview, experiments: [exp] });
    saveWorkspace(synced, b);
    const bound = bindCanvasExperiment(a, a.currentId!, exp);
    expect(saveWorkspace(bound, a)).toBe(true);
    const saved = loadWorkspace(overview.namespace)!;
    expect(saved.items.map(item => [item.id, item.expId])).toEqual([[a.currentId, exp.exp_id]]);
  });

  it('deduplicates simultaneous syncs and retains removals from a different tab', () => {
    const { a, b } = twoTabs();
    const catalog = { ...overview, experiments: [exp] };
    const first = reconcileOverview(a, catalog);
    const second = reconcileOverview(b, catalog);
    saveWorkspace(first, a);
    saveWorkspace(second, b);
    expect(loadWorkspace(overview.namespace)?.items.filter(item => item.expId === exp.exp_id)).toHaveLength(1);
    saveWorkspace(removeLocalCanvas(first, first.items[1]!.id), first);
    saveWorkspace(reconcileOverview(second, catalog, false), second);
    const reloaded = loadWorkspace(overview.namespace)!;
    expect(reloaded.items.some(item => item.expId === exp.exp_id)).toBe(false);
    expect(unsyncedExperiments(reloaded, catalog)).toEqual([]);
  });
});

describe('one canvas per experiment', () => {
  it('offers only new experiment IDs and synchronizes once without replacing the current draft', () => {
    const ws = reconcileOverview(null, overview);
    const original = setCanvasDraft(ws, ws.currentId!, { source, target, benchmark: bank });
    const next = { ...overview, experiments: [exp, exp] };
    const discovered = reconcileOverview(original, next, false);
    const pending = unsyncedExperiments(discovered, next);
    expect(pending).toEqual([exp]);
    expect(unsyncedExperiments(discovered, { ...next, namespace: 'other' })).toEqual([]);
    expect(discovered.items).toHaveLength(1);
    expect(renderToStaticMarkup(<ExperimentSync pending={pending} sync={vi.fn()}/>)).toContain('有 1 个实验可同步');
    const synced = reconcileOverview(discovered, next);
    expect(synced.currentId).toBe(original.currentId);
    expect(synced.items[0]!.draft).toEqual(original.items[0]!.draft);
    expect(synced.items[1]!.draft).toMatchObject({ source, target, benchmark: bank });
    expect(reconcileOverview(synced, next).items).toHaveLength(2);
    const archived = archiveCanvas(synced, synced.items[1]!.id);
    expect(unsyncedExperiments(archived, next)).toEqual([]);
    const removed = removeLocalCanvas(archived, synced.items[1]!.id);
    expect(unsyncedExperiments(removed, next)).toEqual([]);
    const fromHistory = openRunRecord(removed, exp, next);
    expect(fromHistory.items).toHaveLength(2);
    expect(fromHistory.items.find(item => item.id === fromHistory.currentId)?.draft)
      .toMatchObject({ source, target, benchmark: bank });
    expect(openRunRecord(removed, exp, { ...next, namespace: 'other' })).toBe(removed);
    expect(removed.items[0]!.draft.benchmark).toEqual(bank);
  });

  it('keeps an allocated ID through reload without accepting a rejected plan or carrying evidence consent', () => {
    vi.stubGlobal('localStorage', storage());
    vi.stubGlobal('sessionStorage', storage());
    const allocated = { ...exp, status: 'draft' };
    const next = { ...overview, experiments: [allocated] };
    const original = reconcileOverview(null, overview);
    const allocatedDraft = { source, target, benchmark: bank, reservedExpId: allocated.exp_id };
    const pending = setCanvasDraft(original, original.currentId!, allocatedDraft);
    expect(saveWorkspace(pending)).toBe(true);
    const reload = reconcileOverview(loadWorkspace(overview.namespace), next, false);
    expect(reload.items[0]?.expId).toBeUndefined();
    expect(reload.items[0]?.draft.reservedExpId).toBe(allocated.exp_id);
    expect(unsyncedExperiments(reload, next)).toEqual([]);
    expect(openRunRecord(reload, allocated, next).items).toHaveLength(1);
    const edited = setCanvasDraft(reload, reload.currentId!, draft => ({ ...draft, runs: '5' }));
    expect(unsyncedExperiments(edited, next)).toEqual([allocated]);
    saveWorkspace(setCanvasDraft(original, original.currentId!, { ...allocatedDraft, evidence: ['one'] }));
    expect(loadWorkspace(overview.namespace)?.items[0]?.draft.reservedExpId).toBeUndefined();
    const changed = { ...next, experiments: [{ ...allocated, benchmark_id: 'other' }] };
    expect(unsyncedExperiments(reconcileOverview(pending, changed, false), changed)).toEqual(changed.experiments);
  });

  it('does not offer a locally allocated experiment or duplicate a card that raced with binding', () => {
    const original = reconcileOverview(null, overview);
    const next = { ...overview, experiments: [exp] };
    const ws = setCanvasDraft(original, original.currentId!, { source, target, reservedExpId: exp.exp_id });
    expect(unsyncedExperiments(ws, next)).toEqual([]);
    const raced = reconcileOverview(original, next);
    const bound = bindCanvasExperiment(raced, original.currentId!, exp);
    expect(bound.items).toHaveLength(1);
    expect(bound.items[0]!.expId).toBe(exp.exp_id);
    expect(bindCanvasExperiment(bound, original.currentId!, { ...exp, exp_id: 'another' })).toBe(bound);
    expect(bindCanvasExperiment(bound, 'removed', exp)).toBe(bound);
    expect(unsyncedExperiments(bound, next)).toEqual([]);
    expect(addCanvas(bound, bound.items[0]).items[0]!.expId).toBeUndefined();
  });
});
