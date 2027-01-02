import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { collectOfficialBenchmarkFiles, openBrowser, realEffects, rsiDown, rsiUp } from '../packages/rsi-stack/dist/index.js';

const { values: args, positionals } = parseArgs({ allowPositionals: true, options: Object.fromEntries(
  ['root', 'codex-home', 'project-dir', 'base-url', 'expected-model', 'benchmark', 'split', 'l3-port', 'l2-port', 'exp', 'round', 'confirm-sources'].map(k => [k, { type: 'string' }])) });
const [action] = positionals;
const image = 'rsi-codex-cell:0.180.0';
const model = 'deepseek-flash';
const endpoint = 'https://go.penguin.ooo/api/openai';
const build = fileURLToPath(new URL('../', import.meta.url));
const check = (value, message) => { if (!value) throw new Error(message); };
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const print = data => console.log(JSON.stringify(data, null, 2));
function directory(value, label) {
  check(value && isAbsolute(value) && lstatSync(value).isDirectory(), `${label} 必须是独立目录的绝对路径。`);
  return realpathSync(value);
}
function configured(home) {
  try {
    const file = join(home, 'auth.json');
    const st = lstatSync(file);
    if (!st.isFile() || st.nlink !== 1 || st.size > 16384 || st.uid !== process.getuid()) return false;
    const data = json(file);
    return typeof data?.OPENAI_API_KEY === 'string' && !!data.OPENAI_API_KEY.trim() && Object.keys(data).length === 1;
  } catch { return false; }
}
function offlineRuntime(env) {
  const run = (bin, argv) => execFileSync(bin, argv, { env, encoding: 'utf8', stdio: ['ignore','pipe','pipe'], timeout: 20000 }).trim();
  const [id, platform] = run('docker', ['image','inspect','--format','{{.Id}} {{.Os}}/{{.Architecture}}', image]).split(' ');
  check(/^sha256:[a-f0-9]{64}$/.test(id), '未找到固定的 Docker 镜像。');
  const actual = run('docker', ['run','--rm','--pull=never','--network=none','--read-only','--cap-drop=ALL',id,'/usr/local/bin/codex','--version']);
  check(actual === 'codex-cli 0.180.0' && actual === run('codex', ['--version']), '宿主和容器必须均为 Codex CLI 0.180.0。');
  return { image, id, platform, version: actual };
}
async function main() {
  check(['doctor','panel','open','connect','import','status','stop'].includes(action) && positionals.length === 1,
    '用法：node scripts/codex-demo.mjs doctor|panel|open|connect|import|status|stop --root DIR [--codex-home DIR --project-dir DIR --base-url URL --expected-model NAME]');
  check(args.root && isAbsolute(args.root), '必须显式提供 --root。');
  const root = resolve(args.root);
  if (!existsSync(root)) mkdirSync(root, { mode: 0o700, recursive: true });
  const st = lstatSync(root);
  check(st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o077), '请使用本人专用的 0700 临时状态目录。');
  const file = join(root, 'demo.json');
  const saved = existsSync(file) ? json(file) : null;
  const codexHome = directory(args['codex-home'] ?? saved?.codexHome, '--codex-home');
  const cwd = directory(args['project-dir'] ?? saved?.cwd, '--project-dir');
  const personal = join(homedir(), '.codex');
  check(codexHome !== homedir() && codexHome !== personal && (!existsSync(personal) || codexHome !== realpathSync(personal)), '禁止使用个人 Codex 登录目录。');
  const base = args['base-url'] ?? saved?.base;
  check(base === endpoint, '需要显式确认本轮 Responses 服务地址，禁止默认端点或带凭据的 URL。');
  const l3Port = Number(args['l3-port'] ?? saved?.l3Port ?? 17373);
  const l2Port = Number(args['l2-port'] ?? saved?.l2Port ?? 17374);
  check(l3Port !== l2Port && [l3Port,l2Port].every(p => Number.isInteger(p) && p >= 1024 && p <= 65535), '端口无效。');
  const expectedModel = args['expected-model'] ?? saved?.expectedModel;
  check(typeof expectedModel === 'string' && /^[a-zA-Z0-9._:/-]{1,128}$/.test(expectedModel), '请用 --expected-model 显式固定服务返回的模型全名。');
  const config = { codexHome, cwd, base, expectedModel, l3Port, l2Port };
  check(!saved || JSON.stringify(saved) === JSON.stringify(config), '目录或端口已改变，请另用新的专用 --root。');
  const handoffFile = join(root, 'l3', 'workbench-handoff.json');
  const opts = { driver:'codex', managed:true, panelOnly:true, installHooks:false, projectId:'codex_demo',
    sourceId:'codex-demo', agentId:'default_agent', l3Port, l2Port, codexHome, l3DataDir:join(root,'l3'),
    l2StateDir:join(root,'l2'), handoffFile, adapterBin:join(build,'packages/rsi-adapter/dist/bin.js'),
    serverBin:join(build,'packages/rsi-server/dist/bin.js') };
  const inherited = ['PATH','HOME','TMPDIR','LANG','DOCKER_HOST','DOCKER_CONTEXT','DOCKER_CONFIG','XDG_RUNTIME_DIR'];
  const env = { ...Object.fromEntries(inherited.flatMap(k => process.env[k] ? [[k,process.env[k]]] : [])),
    CODEX_HOME:codexHome, RSI_CODEX_DEMO:'1', RSI_CODEX_DEMO_EXPECTED_MODEL:expectedModel, RSI_CODEX_DEMO_BASE_URL:base, RSI_CODEX_DEMO_HOME:codexHome,
    RSI_EXPERIMENT_MODEL_DRIVER:'codex-cli', RSI_EXPERIMENT_MODEL:model,
    RSI_EVAL_IMAGE:image, RSI_ALLOW_HOST_CODEX_EVAL:'false',
    RSI_ADAPTER_STRICT_WRITES:'true', RSI_ADAPTER_REQUIRE_PUBLISH_GRANT:'true', RSI_ADAPTER_REQUIRE_PROOF_SIGNATURE:'true',
    RSI_ADAPTER_BACKGROUND_CAPTURE:'false', RSI_ADAPTER_CONNECTION_MODES:'pull' };
  const effects = { ...realEffects, env };
  process.chdir(cwd);
  if (action === 'stop') { check(saved, '没有已保存的隔离服务。'); const stopped = await rsiDown(opts, effects); check(stopped.ok, stopped.detail); return print(stopped); }
  const ready = configured(codexHome);
  const info = { build, root, codexHome, cwd, configurable:true, credentials_configured:ready,
    provider:'uep_demo', wire_api:'responses', execution:"external", student:model, requested_effort:'medium',
    expected_model:expectedModel, model_verified:false, gate_policy:'holdout_mean_gt_3pp_v1', verification_mode:'evolve', eval_environment:'target_harness' };
  if (!ready) {
    print({ ...info, runtime_verified:false, can_start:false });
    throw new Error('专用 CODEX_HOME/auth.json 缺失或无效，必须仅包含非空 OPENAI_API_KEY。未启动服务。');
  }
  if (['panel','open','doctor','connect'].includes(action)) {
    const runtime = offlineRuntime(env);
    print({ ...info, runtime, runtime_verified:true, verification_scope:'仅本机和镜像版本，未核实服务返回模型或思考强度', can_start:false });
    if (action === 'doctor') return;
    if (action === 'connect') {
      check(saved && existsSync(handoffFile), '请先用原 --root 打开工作台。');
      const confirmedDiscovery = args['confirm-sources'];
      check(/^[a-f0-9]{64}$/.test(confirmedDiscovery ?? ''), '请先用 panel 核对清单，再使用 connect --confirm-sources 和本次清单版本。');
      const stack = await rsiUp({...opts, panelOnly:false, confirmedDiscovery}, effects);
      check(stack.ok && stack.l2.healthy, stack.detail || '未连接原 Adapter。');
      return print({connected:true, started_experiment:false});
    }
    if (!saved) writeFileSync(file, JSON.stringify(config), { flag:'wx', mode:0o600 });
    const stack = await rsiUp(opts, effects);
    check(stack.ok, stack.detail || '独立面板未就绪。');
    if (action === 'open') await openBrowser(stack, 1, opts);
    return print({ panel:stack.l3_url, discovery:stack.discovery, l2:'核对来源后在工作台确认，或用 connect --confirm-sources 加本次清单版本',
      handoff_file:handoffFile, started_experiment:false });
  }
  check(saved, '请先 open。');
  const handoff = json(handoffFile);
  const origin = `http://127.0.0.1:${l3Port}`;
  check(handoff.l3_url === origin && handoff.source_id === opts.sourceId && handoff.project_id === opts.projectId, '工作台身份不符。');
  async function request(route, body) {
    const res = await fetch(origin + '/console/v1' + route, { redirect:'error', signal:AbortSignal.timeout(60000),
      headers:{authorization:`Bearer ${handoff.console_token}`, 'content-type':'application/json'},
      ...(body ? {method:'POST',body:JSON.stringify(body)} : {}) });
    const data = await res.json();
    check(res.ok, `请求被拒绝：HTTP ${res.status} ${data.error?.code ?? ''}`);
    return data;
  }
  if (action === 'import') {
    const dir = directory(args.benchmark, '--benchmark');
    const payload = await collectOfficialBenchmarkFiles(dir);
    if (args.split) {
      check(!payload.split && isAbsolute(args.split) && lstatSync(args.split).isFile(), '请只指定一个划分文件。');
      const {diagnostic, holdout} = json(args.split);
      payload.split = {diagnostic,holdout};
    }
    check(payload.split?.diagnostic?.length === 2 && payload.split?.holdout?.length === 2, '小试必须明确指定 2+2 题的 split.json。');
    const {benchmark} = await request('/benchmarks/import',payload);
    return print({benchmark_id:benchmark.benchmark_id, content_sha256:benchmark.content_sha256,
      diagnostic:benchmark.split.diagnostic.length, holdout:benchmark.split.holdout.length});
  }
  check(/^exp_[\w-]+$/.test(args.exp) && /^[1-9]\d*$/.test(args.round ?? '1'), '需要 --exp 和有效轮次。');
  const path = `/experiments/${args.exp}/rounds/${args.round ?? '1'}/handoff`;
  const task = await request(path);
  if (action === 'status') return print({ ...task, prompt:undefined });
}
main().catch(error => {
  console.error(error instanceof SyntaxError ? '配置或划分文件不是有效 JSON。' : error.message);
  process.exitCode = 1;
});
