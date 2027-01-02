/**
 * Probe a harness CLI `--version` without throwing into discovery.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const VERSION = /(\d+\.\d+\.\d+(?:-[\w.-]+)?)/;

export async function probeCliVersion(options: {
  command: string;
  args?: readonly string[];
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  shell?: boolean;
}): Promise<string | undefined> {
  try {
    const result = await execFileAsync(options.command, [...(options.args ?? ["--version"])], {
      timeout: options.timeoutMs ?? 3000,
      windowsHide: true,
      env: options.env ?? process.env,
      encoding: "utf8",
      shell: options.shell ?? process.platform === "win32",
    });
    const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    return VERSION.exec(text)?.[1];
  } catch {
    return undefined;
  }
}

export function parseSemver(text: string): string | undefined {
  return VERSION.exec(text)?.[1];
}
