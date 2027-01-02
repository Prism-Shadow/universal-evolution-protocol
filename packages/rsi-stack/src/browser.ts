import { isAbsolute, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { localSourcePaths, writeOwnerOnlyFile } from '@prismshadow/rsi-server';
import { promisify } from 'node:util';
import { realpath, stat } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { lstat, readFile, unlink } from 'node:fs/promises';
import type { RsiUpOptions, RsiUpResult } from './stack.js';

// The launching CLI owns the paths. Hand them to the local server during ticket
// issuance, never to the browser, and never reuse a different window's project.
function stageLocalReview(stack: RsiUpResult, options: RsiUpOptions) {
  const id = randomBytes(32).toString('hex');
  const dir = resolve(options.l3DataDir || process.env.RSI_SERVER_HOME?.trim() || join(homedir(), '.penguin', 'rsi-server'));
  const file = join(dir, `workbench-launch-${id}.json`);
  writeOwnerOnlyFile(file, JSON.stringify({
    discovery: stack.discovery, projectId: stack.project_id, agentId: stack.agent_id,
    driver: options.driver ?? 'auto', sourceId: options.sourceId,
    l3Url: stack.l3_url, l2Port: options.l2Port ?? 7374,
    handoffFile: resolve(stack.handoff_file), sourcePaths: localSourcePaths(process.env),
    ...(options.l2StateDir && { l2StateDir: resolve(options.l2StateDir) }),
    ...(options.cwd && { cwd: resolve(options.cwd) }),
    ...(options.codexHome && { codexHome: resolve(options.codexHome) }),
  }));
  return { id, file };
}

export async function browserUrl(stack: RsiUpResult, concurrency?: number, options?: RsiUpOptions) {
  if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32)) {
    throw new Error('Expected concurrency from 1 to 32.');
  }
  if (!stack.ok || !/^http:\/\/127\.0\.0\.1:\d+$/.test(stack.l3_url)) throw new Error('Local stack unavailable.');
  const file = await lstat(stack.handoff_file);
  if (!file.isFile() || file.nlink !== 1 || file.size > 16384 || (process.platform !== 'win32' &&
      (file.uid !== process.getuid!() || (file.mode & 0o077)))) throw new Error('Unsafe workbench handoff.');
  const handoff = JSON.parse(await readFile(stack.handoff_file, 'utf8'));
  if (handoff.l3_url !== stack.l3_url || handoff.project_id !== stack.project_id || handoff.agent_id !== stack.agent_id ||
      handoff.source_id !== stack.source_id || typeof handoff.console_token !== 'string' || !handoff.console_token) {
    throw new Error('Workbench handoff does not match the local stack.');
  }
  const review = options && stack.discovery ? stageLocalReview(stack, options) : undefined;
  try {
    const res = await fetch(`${stack.l3_url}/workbench/ticket`, { method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${handoff.console_token}`,
        ...(review && { 'x-uep-local-launch': review.id }),
        ...(concurrency !== undefined ? { 'x-uep-concurrency': String(concurrency) } : {}) }, signal: AbortSignal.timeout(5000) });
    const grant = res.ok ? await res.json() as { ticket?: string } : null;
    if (!grant?.ticket || !/^[a-f0-9]{64}$/.test(grant.ticket)) throw new Error('Workbench access unavailable.');
    return `${stack.l3_url}/workbench/#${grant.ticket}`;
  } finally {
    if (review) await unlink(review.file);
  }
}

export async function openBrowser(stack: RsiUpResult, concurrency?: number, options?: RsiUpOptions) {
  const url = await browserUrl(stack, concurrency, options);
  const [command, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]] as const
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]] as const;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', shell: false });
    child.once('error', () => reject(new Error('Cannot launch the default browser.')));
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('Cannot open the workbench.')));
  });
}

function isLinuxPickerCancel(failure: { code?: number | string; stdout?: string; stderr?: string }) {
  if (failure.code !== 1 || String(failure.stdout ?? '').trim()) return false;
  // Zenity cancel exits 1 with empty stdout. GTK may still write Gtk-Message lines.
  // Display and other runtime failures also exit 1, but they write warnings or errors.
  const lines = String(failure.stderr ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return lines.every(line => line.includes('Gtk-Message:'));
}

export async function chooseWorkspace() {
  const [command, args] = process.platform === 'darwin'
    ? ['/usr/bin/osascript', ['-e', 'try', '-e', 'POSIX path of (choose folder with prompt "UEP · 选择本机项目")', '-e', 'on error number -128', '-e', 'return ""', '-e', 'end try']] as const
    : process.platform === 'win32'
      ? ['powershell.exe', ['-NoProfile', '-STA', '-Command', '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; if ($d.ShowDialog() -eq "OK") { $d.SelectedPath }']] as const
      : ['zenity', ['--file-selection', '--directory', '--title=UEP']] as const;
  let stdout = '';
  try {
    ({ stdout } = await promisify(execFile)(command, [...args], { encoding: 'utf8' }));
  } catch (err) {
    const failure = err as { code?: number | string; stdout?: string; stderr?: string };
    if (process.platform !== 'darwin' && process.platform !== 'win32' && isLinuxPickerCancel(failure)) {
      return undefined;
    }
    throw err;
  }
  const directory = stdout.replace(/\r?\n$/, '');
  if (!directory) return undefined;
  if (!isAbsolute(directory) || !(await stat(directory)).isDirectory()) throw new Error('Expected a local directory.');
  return realpath(directory);
}
