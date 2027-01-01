import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import BenchmarkPicker from '../src/BenchmarkPicker';
import { githubLink, localSource, previewSource, previewSplit, verifyBank } from '../src/benchmarkSource';
import { benchmarkPrompt, boundTarget, contactBoundSession } from '../src/benchmarkAgent';
import type { PanelProps } from '../src/contract';
import { readPenguinTarget } from '../src/usePenguinTarget';

const link = 'https://github.com/example/demo/tree/main/harbor';
const signal = new AbortController().signal;
const bank = {benchmark_id:'demo',name:'Demo',diagnostic:1,holdout:2,format:'harbor',status:'draft',runtime_verified:false,
  content_sha256:'content', split_digest:'split',snapshot_sha:'a'.repeat(40)};
const detail = {...bank,manifest:{title:'Demo',status:'draft'},split:{diagnostic:['a'],holdout:['b','c']}};

describe('导入题库', () => {
  it('无划分时只预览题号，确认训练数量后按原提交重新预检', async () => {
    const ids = Array.from({length:80}, (_,i)=>String(i+1));
    const ready = {...bank,status:'published',grading:'text_rubric'};
    const split = { diagnostic:ids.slice(0,30), holdout:ids.slice(30) };
    const api = vi.fn().mockResolvedValueOnce({...ready,case_ids:ids,needs_split:true,diagnostic:0,holdout:0})
      .mockResolvedValueOnce({...ready,diagnostic:30,holdout:50,split});
    const first = await previewSource(api,{github_url:link},signal);
    await expect(verifyBank(api,first,signal)).rejects.toThrow(/确认题库划分/);
    await expect(previewSplit(api,first,80,signal)).rejects.toThrow(/至少一/);
    expect(api).toHaveBeenCalledTimes(1);
    const next = await previewSplit(api,first,30,signal);
    expect(api.mock.calls[1]?.[1]).toMatchObject({github_url:link,snapshot_sha:bank.snapshot_sha,split,preview:true});
    expect(next.bank).toMatchObject({diagnostic:30,holdout:50,draft_only:false});
  });
  it('打开只提供两条入口与已有题库，不触发预检或保存', () => {
    const api = vi.fn();
    const props = {api, canvasId:'canvas', overview:{namespace:'demo',session:{},benchmarks:[bank]}} as unknown as PanelProps;
    const html = renderToStaticMarkup(<BenchmarkPicker {...props} onSave={api}/>);
    expect(html).toMatch(/aria-label="题库来源"><button[^>]+>根据 Trace 生成题库<\/button><button[^>]+>导入题库<\/button>/);
    expect(html).toMatch(/class="bank-row"[^>]* aria-pressed="false"/);
    for (const label of ['手动导入','让 Agent 导入','复用已有题库','Demo']) expect(html).toContain(label);
    expect(html).not.toMatch(/JSON|题库 ID|case_id|<input|<textarea/);
    expect(api).not.toHaveBeenCalled();
  });
  it('预检与确认分离，固定提交与两种摘要，不重新划分', async () => {
    const api = vi.fn().mockResolvedValueOnce(bank).mockResolvedValueOnce({benchmark:detail});
    const source = {github_url:githubLink(link)};
    const preview = await previewSource(api, source, signal);
    expect(api.mock.calls).toEqual([['/benchmarks/import',{...source,format:'workbench_source',preview:true},signal]]);
    expect(await verifyBank(api,preview,signal)).toMatchObject({draft_only:true,diagnostic:1,holdout:2,content_sha256:'content',split_digest:'split'});
    expect(api.mock.calls[1]).toEqual(['/benchmarks/import',{...source,format:'workbench_source',preview:false,
      expected_content_sha256:'content',expected_split_digest:'split',snapshot_sha:bank.snapshot_sha},signal]);
  });
  it('仅发布版可用于计划，预检与回执的状态必须一致', async () => {
    const api = vi.fn().mockResolvedValueOnce({...bank,format:'official',status:'published',snapshot_sha:undefined})
      .mockResolvedValueOnce({benchmark:detail}).mockResolvedValueOnce({benchmark:{...detail,manifest:{title:'Demo',status:'published'}}});
    const result = await previewSource(api,{zip_base64:'YWJj'},signal);
    await expect(verifyBank(api,result,signal)).rejects.toThrow(/回执/);
    expect((await verifyBank(api,result,signal)).draft_only).toBeFalsy();
    expect(api.mock.calls[2]?.[1]).not.toHaveProperty('snapshot_sha');
  });
  it('丢弃过期预检，拒绝未固定的远端和被替换的回执或已有库', async () => {
    const ac = new AbortController();
    const api = vi.fn().mockResolvedValueOnce(bank).mockResolvedValueOnce({...bank,snapshot_sha:undefined})
      .mockResolvedValue({benchmark:{...detail,split_digest:'new'}});
    const source = {github_url:link};
    const pending = previewSource(api,source,ac.signal);
    ac.abort();
    await expect(pending).rejects.toMatchObject({name:'AbortError'});
    await expect(previewSource(api,source,signal)).rejects.toThrow(/版本/);
    await expect(verifyBank(api,{kind:'reuse',bank},signal)).rejects.toThrow(/版本/);
    await expect(verifyBank(api,{kind:'import',bank:{...bank,format:'harbor',status:'draft',runtime_verified:false},source},signal)).rejects.toThrow(/回执/);
  });
  it('本地 ZIP、文件夹与单文件互斥，超限先拒绝再读取', async () => {
    const zip = new File(['abc'],'demo.ZIP');
    expect(await localSource([zip],signal)).toEqual({zip_base64:'YWJj'});
    const file = new File(['abc'],'benchmark.json');
    expect(await localSource([file],signal)).toEqual({files:[{rel_path:'benchmark.json',content_base64:'YWJj'}]});
    Object.defineProperty(file,'webkitRelativePath',{value:'demo/benchmark.json'});
    expect(await localSource([file],signal)).toEqual({files:[{rel_path:'demo/benchmark.json',content_base64:'YWJj'}]});
    const read = vi.spyOn(file,'arrayBuffer');
    Object.defineProperty(file,'size',{value:3*1024*1024});
    await expect(localSource([file],signal)).rejects.toThrow(/MiB/);
    expect(read).not.toHaveBeenCalled();
  });
});

const overview = {namespace:'demo',session:{project_id:'p',agent_id:'a'}};
const target = readPenguinTarget({host:'penguin',overview,boundSessionId:'bound',win:null});
const session = {sessionId:'bound',agentId:'a',projectId:'p',status:'idle'};
describe('只读 Agent 预检', () => {
  it('只接受公开仓库或 tree 链接和单行画布标识', () => {
    const prompt = benchmarkPrompt(link,'canvas-123');
    for (const text of [link,'canvas-123','只读预检','不要写入','亲自确认']) expect(prompt).toContain(text);
    expect(githubLink('https://github.com/example/demo/')).toBe('https://github.com/example/demo');
    for (const url of [link+'?token=secret',link+'#secret',link+'/../x',link+'%0A',link+'\nhello',
      'https://name:secret@github.com/example/demo','https://github.com.evil/example/demo']) {
      expect(() => benchmarkPrompt(url,'canvas')).toThrow();
    }
    expect(() => benchmarkPrompt(link,'canvas\nother')).toThrow();
  });
  it('未绑定、推断会话和失效绑定均不发请求', async () => {
    const fetcher = vi.fn();
    expect(boundTarget(readPenguinTarget({host:'penguin',overview,win:null}))).toBeUndefined();
    expect(boundTarget({...target,resolution:{mode:'inferred',sessionId:'bound'}})).toBeUndefined();
    await expect(contactBoundSession({...target,isCurrent:()=>false},signal,'prompt',fetcher)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([{sessionId:undefined},{sessionId:'other'},{agentId:'other'},{projectId:'other'},{archived:true},{status:'running'},{approvalMode:'read-only'}])('会话校验失败不投递 %j', async change => {
    const fetcher = vi.fn(async () => Response.json({session:{...session,...change}}));
    await expect(contactBoundSession(target,signal,'prompt',fetcher)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith('/api/sessions/bound',expect.objectContaining({method:'GET'}));
  });
  it('验证不投递，显式发送前再次验证，仅投递已有会话', async () => {
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => Response.json(init?.method === 'GET' ? {session} : {sessionId:'bound'}));
    await contactBoundSession(target,signal,undefined,fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await contactBoundSession(target,signal,'prompt',fetcher);
    expect(fetcher.mock.calls.map(([url,init]) => [url,init?.method])).toEqual([
      ['/api/sessions/bound','GET'],['/api/sessions/bound','GET'],['/api/sessions/bound/tasks','POST'],
    ]);
  });
});
