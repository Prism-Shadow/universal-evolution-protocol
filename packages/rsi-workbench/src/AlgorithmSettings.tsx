import { officePreset, readConfig, reviewable, toForm } from './algorithmConfig';
import type { AlgorithmForm, BudgetReceipt, StrictPolicy, UpdatePolicy } from './algorithmConfig';

export function AlgorithmSettings({algorithm, form, change}: {
  algorithm: string; form?: AlgorithmForm; change: (value?: AlgorithmForm) => void;
}) {
  const office = algorithm === 'skillopt';
  const preset = !form?.custom && form?.implementation === officePreset.implementation &&
    form.implementation_version === officePreset.implementation_version && form.parameters === JSON.stringify(officePreset.parameters);
  return <div className="rsi-engine-field">
    <label htmlFor="rsi-algorithm-config">算法配置</label>
    <select id="rsi-algorithm-config" className="rsi-engine-select"
      value={!form ? '' : preset && office ? 'office' : 'custom'}
      onChange={e => change(e.target.value === 'office' ? toForm(officePreset) : e.target.value === 'custom'
        ? {...toForm({...officePreset, implementation:algorithm, parameters:{}}), custom:true} : undefined)}>
      <option value="">默认设置</option>
      {office && <option value="office">实验四 · SkillOpt Office 单实验</option>}
      <option value="custom">自定义配置</option>
    </select>
    {!form && office && <span className="rsi-engine-sub">默认执行已安装的完整 SkillOpt 流程。请在授权前核对轮数和预算。</span>}
    {form && <>
      <span className="rsi-engine-sub">Teacher 沿用接收 Prompt 的会话模型和思考强度。</span>
      <div className="rsi-engine-specs">
        <label>最多更新次数（1–50）
          <input type="number" className="rsi-engine-input" min="1" max="50" value={form.max_updates || ''}
            onChange={e => change({...form, max_updates:Number(e.target.value)})}/>
        </label>
        <label>Teacher 上下文
          <select className="rsi-engine-select" value={form.teacher_context}
            onChange={e => change({...form, teacher_context:e.target.value as UpdatePolicy['teacher_context']})}>
            <option value="isolated_per_experiment">每个实验独立</option>
            <option value="isolated_per_update">每次更新独立</option>
          </select>
        </label>
        <label>停止条件
          <select className="rsi-engine-select" value={form.stop_condition}
            onChange={e => change({...form, stop_condition:e.target.value as UpdatePolicy['stop_condition']})}>
            <option value="first_improvement">训练首次严格提分即停止</option>
            <option value="max_updates">达到更新上限时停止</option>
          </select>
        </label>
        <label>训练未提分时
          <select className="rsi-engine-select" value={form.on_no_improvement}
            onChange={e => change({...form, on_no_improvement:e.target.value as UpdatePolicy['on_no_improvement']})}>
            <option value="skip_test">保留 V0，跳过独立测试</option>
            <option value="test_both">执行两组独立测试</option>
          </select>
        </label>
      </div>
      {preset && office ? <span className="rsi-engine-sub">{form.implementation} · v{form.implementation_version} · {form.parameters}</span> : <>
        <div className="rsi-engine-specs">
          <label>实现名称<input className="rsi-engine-input" value={form.implementation}
            onChange={e => change({...form, implementation:e.target.value})}/></label>
          <label>实现版本<input className="rsi-engine-input" value={form.implementation_version}
            onChange={e => change({...form, implementation_version:e.target.value})}/></label>
        </div>
        <label>参数（JSON 对象，值仅限数字或布尔值）
          <input className="rsi-engine-input" value={form.parameters} onChange={e => change({...form, parameters:e.target.value})}/>
        </label>
      </>}
      {!readConfig(form) && <span role="alert">请核对实现名称、版本、参数及更新次数。</span>}
    </>}
  </div>;
}

export function PolicySummary({policy}: {policy: Partial<UpdatePolicy>}) {
  return <span>
    {policy.teacher_context === 'isolated_per_experiment' ? '每个实验独立上下文' : '每次更新独立上下文'}
    {' · 最多更新 '}{policy.max_updates} 次
    {policy.stop_condition === 'first_improvement' ? '，训练首次严格提分即停止' : policy.stop_condition ? '，达到上限时停止' : ''}。
    {policy.on_no_improvement === 'skip_test' ? '未提分时保留 V0，跳过独立测试。' : policy.on_no_improvement ? '未提分时执行两组独立测试。' : ''}
  </span>;
}

export function BudgetReview({receipt, recipe}: {receipt: BudgetReceipt; recipe?: StrictPolicy}) {
  const cfg = receipt.algorithm_config;
  const b = receipt.trial_budget;
  const slots = receipt.executor_concurrency && receipt.concurrency && receipt.executor_concurrency < receipt.concurrency
    ? <span>授权并发上限 {receipt.concurrency}，执行器同时最多运行 {receipt.executor_concurrency} 题，其余分批执行。</span> : null;
  if (receipt.dynamic_trials !== false && !b && !cfg && !recipe?.stop_condition && !recipe?.on_no_improvement) return slots;
  const policy = recipe ?? cfg;
  if (!b || !reviewable(receipt,recipe))
    return <div className="rsi-engine-alert" role="alert">服务端配置或计分预算不完整，请重新核对计划。</div>;
  return <div className="rsi-engine-field" aria-label="授权前核对" style={{overflowWrap:'anywhere'}}>
    {slots}
    {receipt.default_schedule && <span>默认流程共 {receipt.default_schedule.epochs} 个 Epoch，最多评测 {receipt.default_schedule.max_train_versions} 组训练版本，含原版和复测。</span>}
    {receipt.dynamic_trials === false ? <>
      <strong>项目最多作答 {receipt.max_trials} 次，含训练 {b.max_train} 次和独立测试 {b.max_test} 次</strong>
      <span>训练只评测原版和一个候选。缺分时可复评原作答，追加作答需重新确认计划。</span>
    </> : <>
      <strong>预计计分 {receipt.estimated_trials} 次 · 最多 {receipt.max_trials} 次</strong>
      <span>训练预计 {b.estimated_train} 次，最多 {b.max_train} 次。独立测试预计 {b.estimated_test} 次，最多 {b.max_test} 次。</span>
    </>}
    {cfg && <span>{cfg.implementation} · v{cfg.implementation_version} · {JSON.stringify(cfg.parameters)}</span>}
    {policy && <><span>{recipe ? 'Teacher · '+recipe.teacher_model+'（'+recipe.teacher_thinking+'）' :
      'Teacher 沿用接收 Prompt 的会话模型和思考强度。'}</span><PolicySummary policy={policy}/></>}
  </div>;
}

export function SkippedTest() {
  return <div role="status" className="rsi-engine-card">
    <strong>保留原版 V0 · 已跳过独立测试</strong>
    <span>训练未严格提分，本轮按计划结束，无需写回。</span>
  </div>;
}
