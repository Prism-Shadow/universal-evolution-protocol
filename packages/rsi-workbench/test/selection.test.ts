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
