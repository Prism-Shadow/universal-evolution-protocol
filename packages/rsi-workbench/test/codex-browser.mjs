// Run after vite build: node test/codex-browser.mjs. Only the built assets are served.
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { findChromeBinary, launchHeadlessChrome } from '../../../scripts/check-browser.mjs';

function fixture() {
  Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.fixtureState.copied=text;}}});
  const calls = [];
  const source = {source_id:'demo', driver:'codex', name:'Codex CLI',project_id:'demo',agent_id:'fixture',codex_home:'/demo'};
  const globalSource = {source_id:'global-demo',driver:'claude_code',name:'Claude Code'};
  const projects = innerWidth === 420 ? Array.from({length:13},(_,i)=>({
    source_id:'mobile-project-'+i, driver:'pi', name:'Pi', scope:'project', workspace:'示例项目 '+i+' · 테스트',
  })) : [];
  const available = [source,globalSource,...projects];
  const target = {source_id:'demo',target_id:'skill:office',scope:'default',version:'digest:1',binding_id:'office',path:'/demo/office'};
  const bank = {benchmark_id:'office-demo', name:'Office Demo', diagnostic:2,holdout:2,content_sha256:'content',split_digest:'split'};
  const experiment = {source_id:'demo',exp_id:'exp',target_id:target.target_id,scope:'default',benchmark_id:bank.benchmark_id,current_round:1,status:'draft',name:'Demo'};
  const session = {source:'local_handoff',connected:true, scopes:['experiment:read','experiment:run','sources:manage'], features:{verification:{version:1},experiment_stages:{auto:true},execution:'external',experiment_runtime:{runner:'external',student_model:'fixture-student'}}};
  const overview = {namespace:'test', sources:[],session,targets:[],benchmarks:[bank],experiments:[],
    local_discovery:{revision:'demo-batch',sources:[
      {...globalSource,scope:'global'}, {source_id:'demo',driver:'codex',name:'Codex CLI',scope:'project',workspace:'/demo'},...projects,
    ]}};
  const receipt = {handoff_id:'h',plan_id:'plan',exp_id:'exp',round:1,prompt:'fixture prompt',status:'pending',expires_at:'2099-01-01'};
  const trial_progress = {scored:168,planned:480,max_trials:570,retry_trials:0,invalid:0,unconfirmed:0,interrupted:0};
  let streams = 0;
  const row = {source_id:'demo',session_id:'trace-demo',title:'Demo office task'};
  const snapshot = {...row,stored_revision:1,content_sha256:'trace-content',metadata_sha256:'trace-meta'};
  const records = [{type:'model_msg',payload:{role:'user',text:'整理演示表格，检查以下记录。'.repeat(180) + 'END-OF-DEMO'}}];
  // 重开同一画布时只给原任务状态，不提供可再次投递的 Prompt。
  const history = JSON.parse(sessionStorage.getItem('fixture-history') ?? 'null');
  const gate_policy = 'holdout_mean_gt_3pp_v1';
  if (history) {
    overview.sources = available;
    delete overview.local_discovery;
    session.scopes.push('skills:deploy_approved','skills:rollback');
    Object.assign(experiment, {status:'awaiting_deploy',gate_policy,rounds:[{round:1,candidate_hash:'hash',gate_status:'approved'}]});
    if(history.rolledBack) experiment.status='rolled_back';
    overview.experiments.push(experiment);
    Object.assign(receipt,{read_only:true,canvas_id:history.canvas_id,status:'completed',run_id:'run'});
    delete receipt.prompt;
  }
  window.fixtureState = {calls, get streams() { return streams; }, finish(valid) {
    sessionStorage.setItem('fixture-history',JSON.stringify({canvas_id:receipt.canvas_id,valid}));
  }};
  localStorage.setItem('uep-workbench-guide-v1','1');
  window.fetch = async (url,opts={}) => {
    const path = String(url).split('/workbench').at(-1);
    const body = opts.body && JSON.parse(opts.body);
    calls.push([path,body]);
    const json = value => Response.json(value);
    if (path === '/canvas/overview') return json(overview);
    if (path === '/sources/connect') {
      await new Promise(resolve=>setTimeout(resolve,160));
      overview.sources = available;
      overview.local_discovery.sources = [];
      return json({ok:true,connected_sources:available.map(row=>row.source_id),unavailable_sources:[]});
    }
    if (path === '/sources/demo/health') return json({ok:true,info:{harness_version:'0.1',capabilities:{skills:{pull:true}}}});
    if (history && path.endsWith('/deploy')) {
      const version={binding_id:'office',digest:'a1b2c3d4e5f6',generation:2};
      const write_receipt={binding_id:'office',restore_ref:'trst_fixture',applied_version:version,
        previous_version:{binding_id:'office',digest:'digest',generation:1}};
      experiment.status='deployed';
      experiment.target_replica={...target,current_version:version};
      Object.assign(experiment.rounds[0],{status:'deployed',deployed:{request_id:body.request_id},write_receipt});
      return json({write_receipt,push:{}});
    }
    if(history && path==='/sources/demo/targets/rollback') {
      experiment.status='rolled_back';experiment.rounds[0].status='rolled_back';
      sessionStorage.setItem('fixture-history',JSON.stringify({...history,rolledBack:true}));
      return json({rolled_back:true});
    }
    if(history && path==='/sources/demo/targets/preview') {
      await new Promise(resolve=>setTimeout(resolve,180));
      return json({target:{...target,version:innerWidth===1400?'other:3':'a1b2c3d4e5f6:2'}});
    }
    if (path === '/sources/demo/targets/preview') return json(body.target_id ? {target:{...target,markdown:'# Demo',files:['SKILL.md']}} : {targets:[target]});
    if (path === '/sources/demo/targets/import' && body.backup) return json({target:{...target,backup_ref:'ref'}});
    if (path.startsWith('/sessions?source_id=demo&')) return json({sessions:[row],total:1});
    if (path === '/sessions/demo/trace-demo' || path === '/sessions/demo/trace-demo?revision=1') return json({session:snapshot,records});
    if (path === '/sessions/materialize') return json({sessions:[snapshot],failed:[]});
    if (path === '/benchmarks/office-demo') return json({benchmark:{...bank,manifest:{title:bank.name},split:{diagnostic:['a','b'],holdout:['c','d']},cases:[]}});
    if (path === '/verifications') { overview.experiments.push(experiment); return json({experiment}); }
    if (path === '/experiments/exp') return json({experiment});
    if (path.endsWith('/plan')) return json({plan_id:'plan',mode:'evolve',runs_per_case:2,benchmark_id:bank.benchmark_id,target:{...target,version:{digest:'digest',generation:1}}});
    if (path.endsWith('/timeline')) return json({events:[]});
    if (path.endsWith('/handoff')) { if (body) receipt.canvas_id = body.canvas_id; return json(receipt); }
    if (path.endsWith('/authorize')) {
      receipt.status='authorized';
      setTimeout(() => { receipt.run_id='run';receipt.status='running';experiment.run_id='run';experiment.status='running'; },80);
      return json(receipt);
    }
    if (history && path.endsWith('/report')) {
      const baseline = {mean:70,scored_trials:4};
      const candidate = {mean:90,scored_trials:4};
      const pair = {attempt:1,paired_cases:2,mean_delta:20,regressed:1,improved:1,unchanged:0,baseline,candidate};
      const group = {planned_cases:2,versions:[],cases:[],comparisons:[pair]};
      const diagnostic = {...group,comparisons:[{...pair,mean_delta:50,baseline:{...baseline,mean:50,all_perfect_rate:0},
        candidate:{...candidate,mean:100,all_perfect_rate:1}}]};
      return json({exp_id:'exp',round:1,run_id:'run',plan_id:'plan',seq:10,status:'completed',gate_policy,gate:'approved',
        applied:experiment.status==='deployed',rolled_back:experiment.status==='rolled_back',
        mode:'evolve',proof_issued:true,proof_valid:history.valid,can_apply:history.valid,selected_attempt:1,
        runs_per_case:2,completed:16,max_trials:20,trial_progress:{...trial_progress,scored:16,planned:16,max_trials:20},
        before:'# Demo',candidate:'# Better',statistics:{diagnostic,holdout:group}});
    }
    if (path.endsWith('/report')) return json({exp_id:'exp',round:1,completed:0,runs_per_case:2,status:experiment.status,run_id:experiment.run_id,seq:1,trial_progress});
    if (path === '/runs/run/events') {
      streams++;
      return new Response(new ReadableStream({start(c) {
        c.enqueue(new TextEncoder().encode(`id: 2\nevent: trial.recorded\ndata: ${JSON.stringify({trial_progress})}\n\n`));
      }}),{headers:{'Content-Type':'text/event-stream'}});
    }
    return json({});
  };
}

async function record(cdp,name,action,done) {
  const {evaluate,send}=cdp;
  const dir=process.env.MOTION_DIR && join(process.env.MOTION_DIR,name);
  if (dir) await mkdir(dir,{recursive:true});
  const frames=[];
  const start=await evaluate('performance.now()');
  async function sample() {
    const snap=await evaluate(`(()=>{
      const q=s=>document.querySelector(s);
      const c=q('canvas.scan-field');
      const p=q('.step-transfer g');
      const dialog=q('.panel-backdrop[open]');
      const r=dialog?.getBoundingClientRect();
      const node=q('#board .seeking,#board .found');
      const ctx=c?.getContext('2d');
      let lit=0;
      if(ctx){
        const pixels=ctx.getImageData(0,0,c.width,c.height).data;
        for(let i=3;i<pixels.length;i+=64) if(pixels[i]>8) lit++;
      }
      return {ms:Math.round(performance.now()-${start}),lit,scan:!!c,wave:c?.dataset.wave,node:node?.dataset.node,
        active:[...document.querySelectorAll('#board .seeking,#board .found')].map(n=>n.dataset.node),
        found:!!q('#board .found'),sweep:node && getComputedStyle(node,'::before').animationName,
        pulse:q('.scan-pulse')?.parentElement.dataset.edge,board:!dialog&&!q('#experiment-page'),
        phase:q('#board')?.dataset.return??q('#experiment-page')?.dataset.phase,
        packet:p?.getAttribute('transform'),box:r&&[r.x,r.y,r.width,r.height],strip:!!q('.scan-strip'),
        modal:!!q('.panel-backdrop:modal'),readback:q('.step-receipt')?.textContent};
    })()`);
    frames.push(snap);
    if(dir) {
      snap.file=`${String(frames.length).padStart(3,'0')}-${snap.ms}ms.jpg`;
      const {data}=await send('Page.captureScreenshot',{format:'jpeg',quality:92});
      await writeFile(join(dir,snap.file),Buffer.from(data,'base64'),{flag:'wx'});
    }
    return snap;
  }
  await sample();
  const clickMs=Math.round(await evaluate('performance.now()')-start);
  await action();
  do {
    const snap=await sample();
    if(done(snap)) break;
    if(snap.ms>9000) throw new Error(`${name} 未完成 ${JSON.stringify(snap)}`);
    await new Promise(r=>setTimeout(r,dir?54:85));
  } while(true);
  await new Promise(r=>setTimeout(r,230));
  await sample();
  if(dir) await writeFile(join(dir,'timing.json'),JSON.stringify({clickMs,frames},null,2));
  console.log(name,frames.length,'帧',frames.at(-1).ms,'ms', [...new Set(frames.flatMap(f=>f.active))], 'waves', [...new Set(frames.filter(f=>f.lit).map(f=>f.wave))]);
  return frames;
}

async function exercise(cdp,width,height,withTrace) {
  const {evaluate,send,waitFor,controlPoint,clickButton} = cdp;
  const button = text => clickButton('dialog[open] button, #experiment-page button',text,text);
  const card = id => clickButton(`#board [data-node="${id}"]`,id);
  const calls = part => evaluate(`window.fixtureState.calls.filter(([path]) => path.includes(${JSON.stringify(part)}))`);
  const quiet=width===420;
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'dark'},{name:'prefers-reduced-motion',value:quiet?'reduce':'no-preference'}]});
  const idle=()=>waitFor(`!document.querySelector('dialog[open],#experiment-page')`,'停在画布');
  const detail=async id=>{await card(id);await clickButton('dialog .step-form .primary','按需打开详情');};
  const confirmStep=async (node,label)=>{
    const frames=await record(cdp,`${width}-${node}`,()=>button(label),f=>f.board);
    assert.ok(frames.every(f=>f.active.every(id=>id===node)),`未经确认播放其他节点 ${node}`);
    assert.ok(frames.at(-1).board && !frames.at(-1).strip && !frames.at(-1).scan);
    if (quiet) assert.ok(frames.every(f=>!f.scan && !f.pulse));
    else {
      const pulse={agent:undefined, adapter:'source', skill:'get', sessions:'collect'}[node];
      assert.ok(frames.some(f=>f.node===node && f.sweep==='seek' && f.strip && f.pulse===pulse && !f.modal),`缺少当前节点扫光或流光 ${node}`);
      assert.ok(frames.every(f=>!f.pulse || f.pulse===pulse));
      if (node==='agent' || node==='adapter') {
        assert.ok(frames.some(f=>f.wave===node && f.lit>4 && !f.modal));
        assert.ok(frames.every(f=>!f.scan || f.wave===node));
      } else {
        assert.ok(frames.every(f=>!f.scan));
      }
      assert.ok(frames.some(f=>f.found && f.node===node));
      assert.ok(frames.at(-1).ms>=({agent:1720,adapter:1460,skill:1820,sessions:1820})[node]);
    }
    assert.equal(await evaluate('document.querySelector("#board [data-node=bench]").disabled'),true);
    return frames;
  };
  const scan=async(node,label)=>{
    await confirmStep(node,label);
    await card(node);
  };
  const checked = selector => waitFor(`document.querySelector(${JSON.stringify(selector)})?.checked`,selector);
  await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:`http://127.0.0.1:${server.address().port}/`});
  await waitFor('document.querySelectorAll("#board .locked").length===6','new canvas locks');
  await waitFor('!!document.querySelector(".local-discovery[open]")','local sources');
  assert.equal(await evaluate('document.activeElement.dataset.testid'),'local-discovery-skip');
  assert.equal(await evaluate('document.querySelectorAll(".local-discovery li").length'),quiet ? 15 : 2);
  for (const [w,h] of quiet ? [[320,480],[740,360],[width,height]] : [[width,height]]) {
    if (quiet) {
      await send('Emulation.setDeviceMetricsOverride',{width:w,height:h,deviceScaleFactor:1,mobile:false});
      await waitFor(`innerWidth===${w} && innerHeight===${h}`,'resized confirmation');
      assert.ok(await evaluate(`document.querySelector('.local-discovery ul').scrollHeight >
        document.querySelector('.local-discovery ul').clientHeight`),'long lists scroll independently');
    }
    assert.ok(await evaluate(`[...document.querySelectorAll('.local-discovery button')].every(b=>{
      const r=b.getBoundingClientRect();
      return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight &&
        document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)===b;
    })`),`visible review actions at ${w}x${h}`);
  }
  assert.deepEqual(await calls('/sources/'),[]);
  if (quiet) {
    for (const type of ['keyDown','keyUp']) await send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  } else await button('暂不连接');
  await idle();
  assert.equal(await evaluate('document.activeElement.dataset.testid'),'local-discovery-open');
  assert.deepEqual(await calls('/sources/'),[],'skip must not connect');
  await clickButton('[data-testid=local-discovery-open]','reopen local sources');
  if (quiet) {
    await waitFor('!!document.querySelector(".local-discovery[open]")','review before double click');
    await evaluate(`(() => {
      const confirm = document.querySelector('[data-testid=local-discovery-confirm]');
      confirm.click();
      confirm.click();
    })()`);
  } else await button('确认连接全部');
  await idle();
  const confirmed = [['/sources/connect',{confirmed:true,revision:'demo-batch'}]];
  assert.deepEqual(await calls('/sources/'),confirmed);
  assert.deepEqual(await calls('/sessions'),[]);
  assert.equal(await evaluate('document.querySelectorAll("#board .locked").length'),6);
  await card('agent');
  for(const kind of ['penguin','claude_code','opencode','codex']) {
    await clickButton(`[data-driver=${kind}]`,kind);
    assert.equal(await evaluate('document.activeElement.dataset.driver'),kind);
    if(!['codex','claude_code'].includes(kind)) assert.ok(await evaluate(`document.querySelector('.source-setup code')?.textContent.includes('--driver ${kind} --choose')`));
  }
  await confirmStep('agent','确认使用');
  assert.deepEqual(await calls('/sources/'),confirmed,'implicit connection');
  assert.equal(await evaluate('document.querySelector("#board [data-node=skill]").disabled'),true);
  await card('adapter');
  assert.deepEqual(await calls('/sources/'),confirmed,'source selection probed assets');
  await controlPoint('dialog .primary','连接','检查连接');
  assert.doesNotMatch(await evaluate('document.body.innerText'),/确认复用|复用连接/);
  const adapter=await confirmStep('adapter','检查连接');
  const [x,y,w,h]=adapter[0].box;
  console.log('②',x,y,w,h,'quiet',quiet);
  assert.ok(w>=320 && w<=380 && x>=10 && y>=10 && x+w<=width-10 && y+h<=height-10 && h<350);
  assert.ok(adapter.every(f=>!f.box || f.box[0]>16 || f.box[1]>16));
  assert.deepEqual(await calls('/connect'),confirmed);
  assert.equal((await calls('/sources/demo/health')).length,1);
  await card('skill');
  assert.deepEqual(await calls('/targets'),[],'implicit scan');
  assert.match(await evaluate('document.querySelector(".panel-sheet").innerText'),/③ 选择优化目标[\s\S]*Codex CLI/);
  await scan('skill','开始扫描'); await clickButton('.step-form input[type=search] ~ button','office preview');
  assert.deepEqual(await calls('/import'),[],'implicit import');
  await button('确认目标并备份'); await idle(); await card('sessions');
  assert.deepEqual(await calls('/sessions'),[],'implicit session read');
  if (width === 1414 && height === 745) {
    const titles = await evaluate(`['adapter','skill'].map(id => {
      const title = document.querySelector('#board [data-node=' + id + '] .n-name');
      const range = document.createRange();
      range.selectNodeContents(title);
      return {text:title.textContent, clipped:title.scrollWidth > title.clientWidth,
        lines:new Set([...range.getClientRects()].map(rect=>Math.round(rect.top))).size};
    })`);
    assert.deepEqual(titles,[
      {text:'② 检查连接器',clipped:false,lines:1},
      {text:'③ 选择优化目标',clipped:false,lines:1},
    ]);
  }
  assert.doesNotMatch(await evaluate('document.querySelector(".step-form").innerText'),/不使用历史|跳过/);
  for (const cancel of [true,false]) {
      if(cancel) await scan('sessions','扫描历史会话');
      else {await button('扫描历史会话');await idle();await card('sessions');}
      await button('预览');
      await waitFor('document.querySelector(".task-preview")?.innerText.includes("END-OF-DEMO")','long trace');
      const text = await evaluate('document.querySelector(".panel-sheet").innerText');
      assert.match(text,/④ 选择历史会话[\s\S]*Codex CLI/);
      assert.doesNotMatch(text,/Penguin/);
      const scroll = await controlPoint('.task-preview','long preview wheel target');
      await send('Input.dispatchMouseEvent',{type:'mouseWheel',...scroll,deltaX:0,deltaY:240});
      await waitFor('document.querySelector(".task-preview").scrollTop>0','scrollable preview');
      await clickButton('.task-preview input[type=radio]','trace selection');
      await checked('.session-row input');
      await checked('.task-preview input');
      assert.equal(await evaluate('document.querySelector(".trace-footer .primary").disabled'),true);
      const layout = await evaluate(`(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const consent = document.querySelector('.trace-consent');
        const labels = [...consent.querySelectorAll('label')];
        return {count:labels.length, overflow:consent.scrollWidth-consent.clientWidth,
          maxLines:Math.max(...labels.map(el=>el.getBoundingClientRect().height/parseFloat(getComputedStyle(el).lineHeight))),
          overlap:rect('.task-preview').bottom > rect('.trace-footer').top || rect('.trace-consent').bottom > rect('.trace-footer .primary').top};
      })()`);
      assert.equal(layout.count,3);
      assert.ok(layout.overflow<=1 && layout.maxLines<=2.1 && !layout.overlap,`consent layout ${JSON.stringify(layout)}`);
      for (let i=1;i<=3;i++) {
        const selector = `.trace-consent label:nth-child(${i}) input`;
        await clickButton(selector,`consent ${i}`); await checked(selector);
      }
      await controlPoint('.trace-footer .primary','confirm selection');
      assert.deepEqual(await calls('/sessions/materialize'),[],'preview or consent persisted before confirmation');
      if (cancel) {
        await button('取消');
        await waitFor('!document.querySelector("dialog[open]")','cancel closed picker');
        assert.equal(await evaluate('document.querySelector("#board [data-node=bench]").disabled'),true);
        await card('sessions');
      } else {
        assert.equal(await evaluate('document.querySelector("#board [data-node=bench]").disabled'),true);
        await button('确认使用所选记录');await idle();await card('sessions');
        await waitFor('document.querySelector(".step-form")?.innerText.includes("训练证据 1 条")','trace receipt');
        assert.deepEqual(await calls('/sessions/materialize'),[['/sessions/materialize',{source_id:'demo',session_ids:['trace-demo']}]]);
      }
    }
  await button('返回画布'); await idle(); await card('bench');
  await button('让 Agent 导入');
  await clickButton('input[aria-label="GitHub 链接"]','公开链接');
  await send('Input.insertText',{text:'https://github.com/fixture/tasks/tree/main/demo'});
  await button('生成 Prompt');
  await waitFor(`document.querySelector('textarea[aria-label="题库导入 Prompt"]')?.value.includes('fixture/tasks/tree/main/demo')`,'Agent 只读提示');
  assert.doesNotMatch(await evaluate('document.querySelector(".benchmark-picker").innerText'),/发送到已验证会话|END-OF-DEMO/);
  await button('复制 Prompt');
  await waitFor(`document.querySelector('.benchmark-picker [role=status]')?.innerText.includes('复制')`,'复制反馈');
  assert.match(await evaluate('window.fixtureState.copied'),/fixture\/tasks\/tree\/main\/demo/);
  assert.deepEqual(await calls('/benchmarks/import'),[]);
  await button('返回');
  await clickButton('.step-form > strong + button','reuse existing version');
  await controlPoint('.step-form footer .primary','confirm benchmark','确认使用此版本');
  await button('取消');
  await waitFor('!document.querySelector("dialog[open]")','cancel benchmark');
  assert.equal(await evaluate('document.querySelector("#board [data-node=engine]").disabled'),true);
  await card('bench'); await clickButton('.step-form > strong + button','reuse existing version'); await button('确认使用此版本');
  await idle(); await detail('engine');
  assert.deepEqual(await calls('/benchmarks/import'),[]);
  assert.deepEqual(await calls('/verifications'),[]);
  assert.match(await evaluate('document.body.innerText'),/fixture-student/);
  assert.doesNotMatch(await evaluate('document.body.innerText'),/教师模型/);
  assert.equal(await evaluate('document.querySelector("#rsi-engine-runs").value'),'3');
  await clickButton('button[aria-label="增加每题重复次数"]','repeat increment');
  await waitFor('document.querySelector("#rsi-engine-runs").value==="4"','repeat increment');
  await clickButton('button[aria-label="减少每题重复次数"]','repeat decrement');
  await waitFor('document.querySelector("#rsi-engine-runs").value==="3"','repeat decrement');
  await clickButton('button[aria-label="减少每题重复次数"]','repeat decrement');
  await waitFor('document.querySelector("#rsi-engine-runs").value==="2"','repeat decrement');
  await button('生成实验 Prompt'); await controlPoint('#experiment-page button','handoff','授权本次启动');
  const [[,body]] = await calls('/verifications');
  assert.equal(body.student_model,'fixture-student');
  assert.equal('teacher_model' in body,false);
  assert.equal(body.runs_per_case,2);
  assert.equal(body.eval_environment,'target_harness');
  assert.equal(body.verification_mode,'evolve');
  assert.equal(body.gate_policy,'holdout_mean_gt_3pp_v1');
  assert.deepEqual(body.seed_session_ids,['trace-demo']);
  assert.deepEqual(await calls('/authorize'),[]);
  assert.equal(await evaluate('window.fixtureState.streams'),0);
  if (!quiet) {
    let lit=false;
    const launch=await record(cdp,`${width}-engine`,()=>button('授权本次启动'),f=>{
      if (f.wave==='engine' && f.lit>4 && f.board) lit=true;
      return lit && !f.scan;
    });
    assert.ok(launch.every(f=>!f.scan || (f.wave==='engine' && !f.strip)));
  } else { await button('授权本次启动'); await idle(); }
  await waitFor('document.querySelector(".canvas-scoring")?.textContent.includes("35%")','live canvas');
  await detail('engine'); await waitFor('document.querySelector(".trial-meter")?.textContent.includes("35%")','live detail');
  await button('返回画布');
  await waitFor('document.querySelector(".canvas-scoring")?.textContent.includes("35%")','return to canvas');
  assert.equal(await evaluate('!!document.querySelector("canvas.scan-field")'),false);
  assert.equal(await evaluate('window.fixtureState.streams'),1);
  assert.deepEqual(await calls('/verify'),[]);
  assert.deepEqual(await calls('/projects'),[]);
  assert.equal(await evaluate('document.querySelector("#board [data-node=delivery]").disabled'),true);
  const [meter,engine,delivery] = await evaluate(`['.canvas-scoring','#board [data-node=engine]','#board [data-node=delivery]'].map(s=>document.querySelector(s).getBoundingClientRect().toJSON())`);
  assert.ok(meter.top >= engine.bottom && meter.width>0,`scoring strip top ${meter.top} overlaps engine bottom ${engine.bottom}, width ${meter.width}`);
  assert.ok(meter.right <= delivery.left || meter.bottom <= delivery.top,'scoring strip overlaps delivery');
  {
    for (const valid of [false,true]) {
      const start = await evaluate('performance.timeOrigin');
      await evaluate(`window.fixtureState.finish(${valid})`);
      await send('Page.reload');
      await waitFor(`performance.timeOrigin !== ${start} && document.querySelector('.canvas-scoring')?.textContent.includes('16 / 16')`, 'original run restored');
      const selector = valid ? '[role=button][tabindex="0"] > button.primary:enabled' : '.locked:disabled';
      await waitFor(`!!document.querySelector('#board [data-node=delivery]${selector}')`, `delivery: ${selector}`);
      assert.deepEqual(await calls('/verifications'),[]);
      assert.deepEqual(await calls('/authorize'),[]);
      assert.deepEqual(await calls('/verify'),[]);
    }
    await detail('engine');
    await waitFor(`document.querySelector('.rsi-engine-kpis')?.innerText.includes('+20 pp')`, 'frozen holdout KPI');
    assert.doesNotMatch(await evaluate('document.querySelector("#experiment-page").innerText'), /累计最佳|本版提升|\+100 pp/);
    await button('返回画布');
    await detail('delivery');
    await waitFor(`document.querySelector('.rsi-report__metrics-grid')?.innerText.includes('+20 pp')`, 'same frozen result in delivery');
    await button('应用到目标（需确认）');
    await controlPoint('.rsi-confirm-dialog__footer button','review only','确认写回 Skill');
    await clickButton('.rsi-confirm-dialog__footer [data-cancel]','cancel write');
    assert.deepEqual(await calls('/deploy'),[]);
    if (width===420) {
      await button('保留原版');
      await waitFor(`document.body.innerText.includes('已保留原版')`, 'retained without writing');
      assert.deepEqual(await calls('/deploy'),[]);
    } else {
      await button('应用到目标（需确认）');
      const submit=()=>clickButton('.rsi-confirm-dialog__footer button','模拟确认写回','确认写回 Skill');
      if(width===1400) {
        await submit();
        await waitFor(`document.body.innerText.includes('实时目标与回执不一致')`,'回读冲突');
        assert.equal(await evaluate('!!document.querySelector(".step-transfer,.step-receipt,#board")'),false);
      } else {
        const frames=await record(cdp,`${width}-return`,submit,f=>f.phase==='arrived');
        assert.ok(frames.some(f=>f.phase==='verified' && f.readback?.includes('回读成功')));
        assert.ok(frames.every(f=>!f.scan));
        assert.ok(new Set(frames.filter(f=>f.phase==='flight').map(f=>f.packet)).size>2);
        assert.equal((await calls('/targets/preview')).length,1);
        assert.equal((await calls('/connect')).length,0);
        await waitFor(`document.querySelector('#board [data-node=adapter]')?.innerText.includes('a1b2c3d4:2')`,'②版本');
        await detail('delivery');
        await waitFor(`document.body.innerText.includes('trst_fixture')`,'回执摘要');
        assert.doesNotMatch(await evaluate('document.body.innerText'),/·\s*·\s*trst_fixture/);
        await button('回滚到上一版本');
        await clickButton('.rsi-confirm-dialog__footer button','模拟回滚','确认回滚');
        await waitFor(`document.body.innerText.includes('已回滚到写回前版本')`,'回滚回执');
        assert.doesNotMatch(await evaluate('document.body.innerText'),/另一标签页已修改/);
        assert.equal((await calls('/rollback')).length,1);
        await button('返回画布');await idle();
        assert.equal(await evaluate('!!document.querySelector(".step-transfer")'),false);
        assert.equal((await calls('/deploy')).length,1);
        const start=await evaluate('performance.timeOrigin');
        await send('Page.reload');
        await waitFor(`performance.timeOrigin!==${start} && !!document.querySelector('#board [data-node=adapter]')`,'回滚重开');
        assert.doesNotMatch(await evaluate('document.querySelector("#board [data-node=adapter]").innerText'),/已写回|a1b2c3d4/);
        assert.deepEqual(await calls('/deploy'),[]);
      }
    }
  }
  assert.deepEqual(cdp.pageErrors,[]);
}

const server = createServer(async (req,res) => {
  if (req.url === '/') {
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.end(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/desktop.css"><div id="root"></div><script>(${fixture})()</script><script type="module" src="/desktop.js"></script>`);
  } else if (['/desktop.js','/desktop.css'].includes(req.url)) {
    res.setHeader('Content-Type',req.url.endsWith('.js') ? 'text/javascript' : 'text/css');
    res.end(await readFile(new URL(`../dist${req.url}`,import.meta.url)));
  } else { res.writeHead(404);res.end(); }
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
try {
  for (const [width,height,withTrace] of [[1400,900,false],[1414,745,true],[420,720,true]]) {
    if (process.env.MOTION_WIDTH && width!==Number(process.env.MOTION_WIDTH)) continue;
    const cdp = await launchHeadlessChrome(findChromeBinary(),process.env.MOTION_TMP);
    try {
      await exercise(cdp,width,height,withTrace);
      console.log(`${width}x${height} trace PASS`);
    } catch (error) {
      console.error(await cdp.evaluate('document.body.innerText.slice(-650)').catch(()=>''));
      throw error;
    } finally { await cdp.close(); }
  }
} finally { server.close(); }
