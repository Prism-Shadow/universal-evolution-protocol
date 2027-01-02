import { execFile } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { assertOwnerOnly } from '../service/secure-file.js';

interface Source {
  source_id: string;
  name: string;
  driver: string;
  scope: 'project' | 'global';
  workspace?: string;
}
interface Discovery { revision: string; sources: Source[] }
export interface LocalLaunch {
  projectId: string;
  agentId: string | null;
  discovery: Discovery;
  connect: (revision: string) => Promise<ConnectionResult>;
}
interface ConnectionResult {
  ok: boolean;
  code?: string;
  discovery?: Discovery;
  connected_sources?: string[];
  unavailable_sources?: string[];
}
interface Manifest {
  projectId: string;
  agentId: string | null;
  driver: string;
  sourceId?: string;
  l3Url: string;
  l2Port: number;
  handoffFile: string;
  cwd?: string;
  codexHome?: string;
  l2StateDir?: string;
  discovery: Discovery;
  sourcePaths?: NodeJS.ProcessEnv;
}

// Reusing L3 across launches must not silently substitute the first caller's
// profile. Transfer directory settings only, never model keys or executable paths.
const pathKeys = [
  'CODEX_HOME', 'RSI_ADAPTER_CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'RSI_ADAPTER_CLAUDE_CONFIG_DIR',
  'PI_AGENT_DIR', 'PI_CODING_AGENT_DIR', 'RSI_ADAPTER_PI_AGENT_DIR', 'PENGUIN_HOME',
  'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'OPENCODE_TEST_HOME', 'OPENCODE_DATA_DIR', 'OPENCODE_CONFIG_DIR',
  'RSI_OPENCODE_DATA_DIR', 'RSI_ADAPTER_OPENCODE_DATA_DIR', 'RSI_ADAPTER_OPENCODE_CONFIG_DIR',
  'RSI_ADAPTER_OPENCODE_DB', 'OPENCODE_DB',
] as const;

export function localSourcePaths(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const paths: NodeJS.ProcessEnv = {};
  for (const key of pathKeys) {
    const value = env[key];
    // OpenCode resolves relative database names under its data directory.
    if (value) paths[key] = key.endsWith('_DB') ? value : resolve(value);
  }
  return paths;
}

// Allow only presentation fields to cross into the workbench. An adapter's
// native config and the launcher's local command line remain private.
function publicDiscovery(input: Discovery): Discovery {
  if (!/^[a-f0-9]{64}$/.test(input.revision) || !Array.isArray(input.sources)) throw Error('Invalid discovery.');
  const sources = input.sources.map(({source_id, name, driver, scope, workspace}) => {
    if (!source_id || !name || !driver || (scope !== 'global' && scope !== 'project')) throw Error('Invalid local source.');
    return {source_id, name, driver, scope, ...(workspace && {workspace})};
  });
  return { revision: input.revision, sources };
}

// The CLI stages a short-lived, owner-only manifest alongside the server lock.
// Only its random ID is accepted on the authenticated ticket request. No browser
// request supplies a command, binary, file path, port, driver or project.
export async function readLocalLaunch(id: string, origin: string, config = process.env.RSI_PANEL_LAUNCH): Promise<LocalLaunch> {
  if (!config || !/^[a-f0-9]{64}$/.test(id)) throw Error('Invalid local launch.');
  const {cli, dir} = JSON.parse(config) as {cli: string; dir: string};
  if (!isAbsolute(cli) || !isAbsolute(dir)) throw Error('Invalid launcher configuration.');
  const file = join(dir, `workbench-launch-${id}.json`);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536 || Date.now() - stat.mtimeMs > 90_000 ||
      (process.platform !== 'win32' && stat.uid !== process.getuid!())) throw Error('Invalid local launch file.');
  assertOwnerOnly(file);
  const launch = JSON.parse(await readFile(file, 'utf8')) as Manifest;
  if (launch.l3Url !== origin || !launch.projectId || !launch.driver ||
      !isAbsolute(launch.handoffFile) || !Number.isInteger(launch.l2Port)) throw Error('Mismatched local server.');
  const args = [cli, 'up', '--json', '--no-install-hooks', '--driver', launch.driver, '--project', launch.projectId,
    '--l3-data-dir', dir, '--l3-port', new URL(origin).port, '--l2-port', String(launch.l2Port),
    '--handoff-file', launch.handoffFile];
  for (const [flag, value] of [['--agent', launch.agentId], ['--source-id', launch.sourceId],
    ['--l2-state-dir', launch.l2StateDir], ['--cwd', launch.cwd], ['--codex-home', launch.codexHome]] as const) {
    if (value) args.push(flag, value);
  }
  return {
    projectId: launch.projectId, agentId: launch.agentId, discovery: publicDiscovery(launch.discovery),
    async connect(revision) {
      const env = {...process.env};
      if (launch.sourcePaths) {
        for (const key of pathKeys) delete env[key];
        Object.assign(env, localSourcePaths(launch.sourcePaths));
      }
      const result = await promisify(execFile)(process.execPath, [...args, '--confirm-sources', revision],
        { env, timeout: 75_000, windowsHide: true, encoding: 'utf8' }).catch((error: {stdout?: string}) => {
        // A changed discovery is a nonzero CLI exit, but carries a new list for review.
        if (!error.stdout) throw error;
        return { stdout: error.stdout };
      });
      return JSON.parse(result.stdout) as ConnectionResult;
    },
  };
}

type Reply = {status: 200 | 400 | 409; body: Record<string, unknown>};
const changed: Reply = {status:409, body:{error:{code:'discovery_changed', message:'本机来源已变化，请刷新列表并重新确认。'}}};
const failed: Reply = {status:409, body:{error:{code:'connection_failed', message:'连接未完成，请核对来源和本机服务状态后重试。'}}};

export async function connectReviewedSources(launch: LocalLaunch, input: unknown): Promise<Reply> {
  const request = input as {confirmed?: unknown; revision?: unknown} | null;
  if (request?.confirmed !== true || typeof request.revision !== 'string' || Object.keys(request).length !== 2) {
    return {status:400, body:{error:{code:'confirmation_required', message:'请先确认本机来源清单。'}}};
  }
  const {revision, sources} = launch.discovery;
  if (request.revision !== revision || !sources.length) return changed;
  try {
    const result = await launch.connect(revision);
    if (!result.ok) {
      if (result.discovery && (result.code === 'discovery_changed' || result.code === 'no_sources')) {
        launch.discovery = publicDiscovery(result.discovery);
        return changed;
      }
      return failed;
    }
    const connected = new Set(result.connected_sources);
    const connected_sources = sources.map(source => source.source_id).filter(id => connected.has(id));
    const unavailable_sources = sources.map(source => source.source_id).filter(id => !connected.has(id));
    if (!unavailable_sources.length) launch.discovery = {revision, sources:[]};
    return {status:200, body:{ok:connected_sources.length > 0, connected_sources, unavailable_sources}};
  } catch {
    return failed;
  }
}
