import { expect, it, vi } from 'vitest';
import { sameSessionRead } from '../src/sourceRetry';
import type { Api } from '../src/contract';
import type { bankPayload } from '../src/selection';
import { generateFromSessions, importSessions, previewSessionFile, sessionVersionKey, importedTask, scoringGuide, sessionPage, sessionTasks, splitSessions, taskTexts } from '../src/sessionTasks';

const source = { source_id:'codex:local', name:'Codex', driver:'codex' };
const row = {source_id:source.source_id, session_id:'test 1'};
const imported = ['Review code','Review tests','Check SQL','Update report','Improve docs'].map((statement,i)=>({
  ...row,session_id:'test-'+i,statement,rubric:scoringGuide(statement),
}));
const signal = new AbortController().signal;

it('lists metadata only, keeps the real page cursor and verifies the source on detail', async () => {
  const api = vi.fn(async(path:string) => path.includes('?')
    ? {sessions:[row,{...row,source_id:'unrelated'}],total:9}
    : {session:{...row,session_id:'other'},records:[]});
  expect(await sessionPage(api as Api,source.source_id,0,signal)).toEqual({items:[row],next:2});
  expect(api.mock.calls).toEqual([['/sessions?source_id=codex%3Alocal&limit=25&offset=0',undefined,signal]]);
  await expect(sessionTasks(api as Api,row,signal)).rejects.toThrow('来源变化');
  expect(api.mock.calls[1]?.[0]).toEqual('/sessions/codex%3Alocal/test%201');
});

it('omits harness boilerplate, non-user turns and common credential values', () => {
  const user = (text:string) => ({type:'model_msg',payload:{role:'user',text}});
  expect(taskTexts([user('# AGENTS.md instructions for a workspace'),user('<environment_context>details'),
    {type:'tool_call',payload:{role:'user',text:'ignored'}},{role:'assistant',text:'ignored'},
    user('Review API_KEY=example and Bearer example')])).toEqual(['Review API_KEY=[已隐藏] and Bearer [已隐藏]']);
});

it('balances distinct tasks and never splits one session across groups', () => {
  const rows = [...imported,{...imported[0]!,statement:'Another turn'},
    {...imported[1]!,session_id:'duplicate',statement:' REVIEW  CODE '}, {...imported[0]!,session_id:'blank',statement:' '}];
  const split = splitSessions(rows,source.source_id);
  expect(split.training.map(s=>s.session_id)).toEqual(['test-0','test-2','test-4']);
  expect(split.test.map(s=>s.session_id)).toEqual(['test-1','test-3']);
  expect(split.skipped).toBe(3);
  expect(()=>splitSessions(rows,'foreign')).toThrow('不一致');
});

it('keeps edits, the selected benchmark and evidence when returning to the original turn', () => {
  const previous = { ...row, statement: 'Review code', rubric: 'Custom rubric' };
  // The importer treats a changed task identity as a new benchmark input.
  expect(importedTask({ ...row }, previous.statement, previous)).toBe(previous);
  const different = importedTask(row, 'Check SQL', previous);
  expect(different).toEqual({ ...row, statement: 'Check SQL', rubric: scoringGuide('Check SQL') });
  for (const other of [{ ...row, session_id: 'other' }, { ...row, source_id: 'other' }]) {
    expect(importedTask(other, previous.statement, previous).rubric).not.toBe(previous.rubric);
  }
});

it('does not save invalid samples or accept mismatched server splits', async () => {
  const api = vi.fn(async(_path:string, payload:ReturnType<typeof bankPayload>) => ({
    benchmark:{benchmark_id:payload.benchmark.id,manifest:payload.benchmark,
      split:{holdout:payload.split.diagnostic,diagnostic:payload.split.holdout}},
  }));
  await expect(generateFromSessions(api as Api,{source,imported:imported.slice(0,1)},signal)).rejects.toThrow('两条');
  expect(api).not.toHaveBeenCalled();
  await expect(generateFromSessions(api as Api,{source,imported},signal)).rejects.toThrow('预览不符');
});

it('saves only tasks and rubrics, then binds the validated server summary', async () => {
  const api = vi.fn(async(path:string, payload:ReturnType<typeof bankPayload>) => {
    expect(path).toBe('/benchmarks/import');
    expect(JSON.stringify(payload)).not.toMatch(/test-0|seed_session|source_id|secret/);
    expect(payload.cases).toHaveLength(5);
    expect(payload.cases[0]?.rubric).toContain('正常路径');
    return {benchmark:{benchmark_id:payload.benchmark.id,manifest:payload.benchmark,split:payload.split,content_sha256:"content",split_digest:"split"}};
  });
  const target = {source_id:source.source_id, scope:'default', target_id:'skill:review#rules'};
  const saved = await generateFromSessions(api as Api,{source,imported,target,evidence:['secret']},signal);
  expect(api).toHaveBeenCalledOnce();
  expect(saved.name).toBe('review · 会话题库');
  expect(saved).toMatchObject({content_sha256:'content', split_digest:'split', diagnostic:3,holdout:2,benchmark_id:expect.stringMatching(/^bench-/)});
});

it('invalidates a failed read when the session list, selection, turn or filter changes', () => {
  const draft = {source, selectedSessions:[row], sessionIndex:{items:[row], next:1}};
  const scope = {draft, search:'', onlySelected:false, turns:new Map<string, number>(), preview:'test'};
  expect(sameSessionRead(scope, {...scope})).toBe(true);
  for (const change of [
    {draft:{...draft, selectedSessions:[]}},
    {draft:{...draft, sessionIndex:{items:[row], next:null}}},
    {draft:{...draft, source:{...source, source_id:'other'}}},
    {experimentId:'running'}, {search:'narrow'}, {onlySelected:true},
    {turns:new Map([['test',1]])}, {preview:undefined},
  ]) {
    expect(sameSessionRead(scope, {...scope, ...change})).toBe(false);
  }
});

it('does not silently substitute stored sessions for a live scan', async () => {
  const api = vi.fn().mockResolvedValue({mode:'stored',sessions:[row],total:1});
  await expect(sessionPage(api, source.source_id, 0, signal)).rejects.toThrow('无法直接扫描');
});

it('previews Codex and JSON transcripts locally, then imports only confirmed user tasks under the connected source', async () => {
  const transcript = [
    {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'<environment_context>local'}]}},
    {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'Review token=example'}]}},
    {type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'private'}]}},
    {type:'tool_call',payload:{type:'message',role:'user',text:'ignored'}},
  ].map(record=>JSON.stringify(record)).join('\n');
  const local = previewSessionFile(source.source_id, transcript, 'secret-name.jsonl');
  const second = previewSessionFile(source.source_id, JSON.stringify({
    source_id:'foreign',session_id:'override',messages:[{role:'user',content:'hello'}]
  }), 'other.json');
  expect(second.source_id).toBe(source.source_id);
  expect(second.session_id).not.toBe('override');
  const api = vi.fn();
  const tasks = await sessionTasks(api,local,signal);
  expect(tasks).toEqual(['Review token=[已隐藏]']);
  expect(await sessionTasks(api,second,signal)).toEqual(['hello']);
  await expect(importSessions(api,[local],[],new Map(),new Map(),signal)).rejects.toThrow('先预览');
  expect(api).not.toHaveBeenCalled();
  const ack = {session_id:local.session_id, accepted:'stored', stored_revision:1, content_sha256:'content',metadata_sha256:'metadata'};
  api.mockResolvedValueOnce(ack).mockResolvedValueOnce({session:{...ack,source_id:source.source_id},records:[{role:'user',text:tasks[0]}]});
  const saved = await importSessions(api,[local],[],new Map(),new Map([[sessionVersionKey(local),tasks]]),signal);
  expect(api.mock.calls[0]?.[0]).toBe('/sessions/import');
  expect(api.mock.calls[0]?.[1]).toMatchObject({source_id:source.source_id, session_id:local.session_id, messages:[{role:'user',text:tasks[0]}]});
  expect(JSON.stringify(api.mock.calls)).not.toMatch(/secret-name|private|ignored|example|environment_context/);
  expect(api.mock.calls[1]?.[0]).toContain('?revision=1');
  expect(saved[0]).toMatchObject({session_id:local.session_id, stored_revision:1,statement:tasks[0]});
});

it('rejects malformed transcripts, non-user messages and mismatched upload receipts', async () => {
  expect(()=>previewSessionFile(source.source_id,'{','a')).toThrow('JSON');
  expect(()=>previewSessionFile(source.source_id,'[{"role":"assistant","text":"hello"}]','a')).toThrow('用户请求');
  const local=previewSessionFile(source.source_id,'[{"role":"user","text":"hello"}]','a');
  const api=vi.fn().mockResolvedValue({session_id:'wrong',accepted:'stored',stored_revision:1,content_sha256:'a',metadata_sha256:'b'});
  await expect(importSessions(api,[local],[],new Map(),new Map([[sessionVersionKey(local),['hello']]]),signal)).rejects.toThrow('无法核实');
  expect(api).toHaveBeenCalledOnce();
});
