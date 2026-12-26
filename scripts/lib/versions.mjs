import { existsSync, globSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const LOCKSTEP_PACKAGE_PATHS = [
  "package.json",
  "packages/rsi-protocol/package.json",
  "packages/rsi-eval-cell/package.json",
  "packages/rsi-adapter/package.json",
  "packages/rsi-server/package.json",
  "packages/rsi-stack/package.json",
  "packages/rsi-workbench/package.json",
  "plugins/rsi-experiment-workbench/package.json",
];

export const CALVER_TARGETS = [
  {
    id: "workbench",
    kind: "workbench-json",
    path: "plugins/rsi-experiment-workbench/workbenches/rsi-experiment/package.json",
    watchPaths: [
      "packages/rsi-workbench/src",
      "plugins/rsi-experiment-workbench/workbenches/rsi-experiment",
    ],
  },
  {
    id: "skill:rsi-workbench",
    kind: "skill-md",
    path: "plugins/rsi-experiment-workbench/skills/rsi-workbench/SKILL.md",
    watchPaths: ["plugins/rsi-experiment-workbench/skills/rsi-workbench"],
  },
  {
    id: "skill:uep-benchmark-extract",
    kind: "skill-md",
    path: "plugins/rsi-experiment-workbench/skills/uep-benchmark-extract/SKILL.md",
    watchPaths: ["plugins/rsi-experiment-workbench/skills/uep-benchmark-extract"],
  },
];

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const CALVER_RE = /^(\d{4})\.(0[1-9]|1[0-2])\.(0[1-9]|[12]\d|3[01])\.([1-9]\d*)$/;

export function parseSemver(version) {
  if (typeof version !== "string") return null;
  const match = SEMVER_RE.exec(version.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  return { major, minor, patch, raw: `${major}.${minor}.${patch}` };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa) throw new Error(`Invalid SemVer: ${a}`);
  if (!pb) throw new Error(`Invalid SemVer: ${b}`);
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  return 0;
}

export function bumpSemver(current, targetOrLevel) {
  const cur = parseSemver(current);
  if (!cur) throw new Error(`Invalid current SemVer: ${current}`);
  if (typeof targetOrLevel !== "string" || !targetOrLevel.trim()) {
    throw new Error("Missing SemVer bump level or target version");
  }
  const arg = targetOrLevel.trim();
  if (arg === "major") return `${cur.major + 1}.0.0`;
  if (arg === "minor") return `${cur.major}.${cur.minor + 1}.0`;
  if (arg === "patch") return `${cur.major}.${cur.minor}.${cur.patch + 1}`;
  const normalized = arg.startsWith("v") ? arg.slice(1) : arg;
  const parsed = parseSemver(normalized);
  if (!parsed) {
    throw new Error(
      `Invalid SemVer target '${targetOrLevel}' (expected patch, minor, major, or X.Y.Z)`,
    );
  }
  if (compareSemver(parsed.raw, current) <= 0) {
    throw new Error(`Release version ${parsed.raw} must be greater than ${current}`);
  }
  return parsed.raw;
}

function isValidCalendarDate(year, month, day) {
  if (year < 2000 || year > 2099) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

export function isValidCalver(value) {
  if (typeof value !== "string") return false;
  const match = CALVER_RE.exec(value.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return isValidCalendarDate(year, month, day);
}

export function formatUtcDateDot(date = new Date()) {
  const yyyy = String(date.getUTCFullYear()).padStart(4, "0");
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  return `${yyyy}.${mm}.${dd}`;
}

export function nextCalver(current, utcDateStr = formatUtcDateDot()) {
  if (!isValidCalver(current)) {
    throw new Error(`Invalid current CalVer: ${current}`);
  }
  const normalizedDate = String(utcDateStr).trim().replaceAll("-", ".");
  const dateParts = /^(\d{4})\.(0[1-9]|1[0-2])\.(0[1-9]|[12]\d|3[01])$/.exec(normalizedDate);
  if (
    !dateParts ||
    !isValidCalendarDate(Number(dateParts[1]), Number(dateParts[2]), Number(dateParts[3]))
  ) {
    throw new Error(`Invalid UTC date for CalVer: ${utcDateStr}`);
  }
  const match = CALVER_RE.exec(current.trim());
  const curDate = `${match[1]}.${match[2]}.${match[3]}`;
  const curSeq = Number(match[4]);
  if (curDate >= normalizedDate) {
    return `${curDate}.${curSeq + 1}`;
  }
  return `${normalizedDate}.1`;
}

export function readCalverTarget(repoRoot, target) {
  const fullPath = path.resolve(repoRoot, target.path);
  const raw = readFileSync(fullPath, "utf8");
  if (target.kind === "workbench-json") {
    const doc = JSON.parse(raw);
    return doc?.penguin?.version ?? null;
  }
  if (target.kind === "skill-md") {
    const match = raw.match(/^version:\s*(\S+)/m);
    return match ? match[1] : null;
  }
  throw new Error(`Unknown CalVer target kind: ${target.kind}`);
}

export function writeCalverTarget(repoRoot, target, nextVersion) {
  if (!isValidCalver(nextVersion)) {
    throw new Error(`Refusing to write invalid CalVer ${nextVersion} to ${target.path}`);
  }
  const fullPath = path.resolve(repoRoot, target.path);
  const raw = readFileSync(fullPath, "utf8");
  if (target.kind === "workbench-json") {
    const doc = JSON.parse(raw);
    if (!doc.penguin || typeof doc.penguin !== "object") {
      throw new Error(`${target.path} missing penguin object`);
    }
    doc.penguin.version = nextVersion;
    writeFileSync(fullPath, JSON.stringify(doc, null, 2) + "\n", "utf8");
    return;
  }
  if (target.kind === "skill-md") {
    if (!/^version:\s*\S+/m.test(raw)) {
      throw new Error(`${target.path} missing version frontmatter`);
    }
    const updated = raw.replace(/^version:\s*\S+/m, `version: ${nextVersion}`);
    writeFileSync(fullPath, updated, "utf8");
    return;
  }
  throw new Error(`Unknown CalVer target kind: ${target.kind}`);
}

export function checkVersionConsistency(repoRoot = process.cwd()) {
  const problems = [];
  const rootPkgPath = path.resolve(repoRoot, "package.json");
  if (!existsSync(rootPkgPath)) {
    return ["Missing root package.json"];
  }
  const rootPkg = JSON.parse(readFileSync(rootPkgPath, "utf8"));
  const rootVer = rootPkg.version;
  if (!parseSemver(rootVer)) {
    problems.push(`package.json version '${rootVer}' is not a valid SemVer (X.Y.Z)`);
  }

  const registeredSet = new Set(LOCKSTEP_PACKAGE_PATHS);
  for (const relPath of LOCKSTEP_PACKAGE_PATHS) {
    const absPath = path.resolve(repoRoot, relPath);
    if (!existsSync(absPath)) {
      problems.push(`Missing lockstep package file: ${relPath}`);
      continue;
    }
    const pkg = JSON.parse(readFileSync(absPath, "utf8"));
    if (!parseSemver(pkg.version)) {
      problems.push(`${relPath} has invalid SemVer '${pkg.version}'`);
    } else if (pkg.version !== rootVer) {
      problems.push(
        `${relPath} version '${pkg.version}' does not match root package.json version '${rootVer}'`,
      );
    }
  }

  for (const wsPkg of globSync("packages/*/package.json", { cwd: repoRoot })) {
    const normalized = wsPkg.replaceAll("\\", "/");
    if (!registeredSet.has(normalized)) {
      problems.push(`${normalized} is not registered in LOCKSTEP_PACKAGE_PATHS`);
    }
  }

  const wbManifestRel = "plugins/rsi-experiment-workbench/workbenches/rsi-experiment/package.json";
  const wbManifestAbs = path.resolve(repoRoot, wbManifestRel);
  if (existsSync(wbManifestAbs)) {
    const wbManifest = JSON.parse(readFileSync(wbManifestAbs, "utf8"));
    if (wbManifest.version !== "1.0.0") {
      problems.push(`${wbManifestRel} top-level version must remain '1.0.0', got '${wbManifest.version}'`);
    }
  }

  for (const target of CALVER_TARGETS) {
    const absPath = path.resolve(repoRoot, target.path);
    if (!existsSync(absPath)) {
      problems.push(`Missing CalVer target file: ${target.path}`);
      continue;
    }
    const ver = readCalverTarget(repoRoot, target);
    if (!ver) {
      problems.push(`${target.path} is missing its CalVer version field`);
    } else if (!isValidCalver(ver)) {
      problems.push(`${target.path} CalVer '${ver}' must match valid calendar YYYY.MM.DD.N`);
    }
  }

  const sourceChecks = [
    {
      relPath: "packages/rsi-stack/src/bin.ts",
      forbidden: /\.version\(\s*["'][^"']+["']\s*\)/,
      required: /\.version\(\s*pkg\.version\s*\)/,
      desc: "must read .version(pkg.version) from package.json instead of a hardcoded literal",
    },
    {
      relPath: "plugins/rsi-experiment-workbench/src/project-bin.ts",
      forbidden: /\.version\(\s*["'][^"']+["']\s*\)/,
      required: /\.version\(\s*pkg\.version\s*\)/,
      desc: "must wire .version(pkg.version) from package.json",
    },
    {
      relPath: "packages/rsi-adapter/src/drivers/codex/app-server.ts",
      forbidden: /\bversion:\s*["']\d+\.\d+\.\d+["']/,
      required: /\bversion:\s*pkg\.version\b/,
      desc: "must read clientInfo.version from package.json (pkg.version)",
    },
  ];

  for (const check of sourceChecks) {
    const absPath = path.resolve(repoRoot, check.relPath);
    if (!existsSync(absPath)) continue;
    const text = readFileSync(absPath, "utf8");
    if (check.forbidden.test(text) || !check.required.test(text)) {
      problems.push(`${check.relPath} ${check.desc}`);
    }
  }

  return problems;
}
