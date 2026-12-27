import { expect,it } from 'vitest';
import { bankPayload, filterBanks, prompts, targetKey, validateBankSelection, validateGroups } from '../src/selection';

it('finds same-title benchmarks by ID or title',()=>{
  const banks = ['office-sql','office-doc'].map(benchmark_id=>({benchmark_id,name:'办公题库'}));
  expect(filterBanks(banks,' SQL ')).toEqual([banks[0]]);
  expect(filterBanks(banks,'办公')).toEqual(banks);
});

it('distinguishes project and global bindings even with the same name',()=>{
  const source={target_id:'skill:db',source_id:'local'};
  expect(targetKey({...source,scope:'project'})).not.toBe(targetKey({...source,scope:'default'}));
});
it('checks overlap, empty and uneven groups before submission',()=>{
  expect(validateGroups(['a','b'],['c','d'])).toBeUndefined();
  expect(validateGroups([],['a'])).toBeTruthy();
  expect(validateGroups([' a ','b'],['Ａ','c'])).toBeTruthy();
  expect(validateGroups(['a','b'],['c','d','e','f'])).toBeTruthy();
});
it('identifies missing fields and both sides of a duplicate without exposing the question text',()=>{
  const a={statement:'核对 A',rubric:'正确'};
  const b={statement:'核对 B',rubric:'正确'};
  expect(()=>bankPayload('',[],[])).toThrow('训练集和测试集中各添加至少 1 道题');
  expect(()=>bankPayload('订单',[a],[])).toThrow('请在测试集中添加');
  expect(()=>bankPayload('',[a],[b])).toThrow('请填写题库名称');
  expect(()=>bankPayload('订单',[a],[{...b,rubric:' '}])).toThrow('测试集第 1 题的评分规则');
  expect(validateGroups(['题干','  '],['其他'])).toContain('训练集第 2 题的题干');
  const duplicate = ['核对 B', ' 核对   ａ '];
  expect(validateGroups([a.statement],duplicate)).toBe('测试集第 2 题与训练集第 1 题的题干重复，请替换其中一道。');
  expect(validateBankSelection([a.statement],duplicate).error).toBe(validateGroups([a.statement],duplicate));
});
it('allows selecting existing unbalanced benchmarks with a non-blocking notice while still blocking empty, blank, or duplicate cases',()=>{
  const uneven = validateBankSelection(['a','b'],['c','d','e','f']);
  expect(uneven.error).toBeUndefined();
  expect(uneven.notice).toContain('固定版本复验');
  expect(validateBankSelection([],['c']).error).toBeTruthy();
  expect(validateBankSelection(['a'],[]).error).toBeTruthy();
  expect(validateBankSelection(['a',' '],['c','d']).error).toBeTruthy();
  expect(validateBankSelection([' a '],['Ａ','c','d']).error).toBeTruthy();
  expect(validateBankSelection(['a','b'],['c','d'])).toEqual({});
});
it('preserves explicit training cases instead of moving the middle one to test',()=>{
  const item=(statement:string)=>({statement,rubric:'correct'});
  const p=bankPayload('SQL',[item('a'),item('b')],[item('c')]);
  expect(p.split.diagnostic).toEqual(p.cases.slice(0,2).map(t=>t.id));
});
it('does not convert tools, reasoning or answers into user questions',()=>{
  const body={role:'user',text:'SQL'};
  expect(prompts([{type:'tool_call',payload:body},{type:'reasoning',body},{...body,role:'assistant'},
    {type:'message',payload:body}])).toEqual(['SQL']);
});
