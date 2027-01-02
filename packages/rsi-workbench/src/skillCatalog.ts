import type { Api, Draft, Overview, SkillCatalog, Source, Target } from './contract';
import { targetKey } from './selection';

export function driverName(source: Source) {
  return source.driver === 'codex' ? 'Codex' : source.driver === 'claude_code' ? 'Claude Code' : source.name;
}

export function sourceLabel(source: Source) {
  const harness = { codex: 'Codex CLI', claude_code: 'Claude Code', penguin: 'Penguin', opencode: 'OpenCode', pi: 'Pi' }[source.driver] ?? source.driver;
  return [...new Set([harness, source.name?.trim(), source.source_id].filter(Boolean))].join(' · ');
}

export const wholeSkillId = (target: Target) => target.target_id.split('#')[0]!;

export function sameSkillVersion(a: Target, b: Target) {
  return a.source_id === b.source_id && a.scope === b.scope && a.version === b.version &&
    wholeSkillId(a) === wholeSkillId(b);
}

export function sectionLabel(id: string) {
  return id === 'body' ? '正文' : id.replace(/_/g, ' ');
}

export function targetLabel(id: string) {
  const [name, section] = id.replace(/^skill:/, '').split('#');
  return section ? `${name} / ${sectionLabel(section)}` : name!;
}

export function skillSections(target: Target): Target[] {
  const parent = wholeSkillId(target);
  if (!Array.isArray(target.sections) || !/^skill:[\w-]+$/.test(parent)) return [];
  return [...new Set(target.sections)].filter(id =>
    typeof id === 'string' && /^[\w.:-]+$/.test(id) && parent.length + id.length < 192
  ).map(id => ({ ...target, target_id: parent + '#' + id, binding_id: parent.slice(6) }));
}

// Pool requests across all bindings, including when one has hundreds of Skills.
export async function mapLimited<T, U>(items: T[], signal: AbortSignal, work: (item: T) => Promise<U>) {
  const output: U[] = [];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      signal.throwIfAborted();
      const i = next++;
      output[i] = await work(items[i]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, 4) }, worker));
  signal.throwIfAborted();
  return output;
}

// The bridge already verified skills.pull, a local endpoint and a control token
// in `global_skills`. Every built-in adapter serves its user Skill directory here.
const GLOBAL_SKILL_DRIVERS = new Set(['codex', 'claude_code', 'opencode', 'penguin', 'pi']);

export function globalSources(overview: Overview) {
  const { session } = overview;
  if (session.source && session.source !== 'local_handoff' &&
      !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(String(session.l3_url))) return [];
  return overview.sources.filter(s => GLOBAL_SKILL_DRIVERS.has(s.driver) && s.global_skills !== false);
}

const route = (source: Source) => `/sources/${encodeURIComponent(source.source_id)}/targets/`;

export async function syncGlobalSkills(
  api: Api, overview: Overview, signal: AbortSignal,
  progress: (completed: number, total: number) => void,
): Promise<SkillCatalog> {
  const eligible = globalSources(overview);
  if (!eligible.length) throw new Error('尚未接入支持全局 Skill 的本机来源。请检查 Codex、Penguin、Claude Code 或 OpenCode 连接。');
  const issues: string[] = [];
  const previews = await mapLimited(eligible, signal, async source => {
    try {
      // An omitted scope would enumerate every project. For these drivers
      // "default" is the user Skill directory. Codex "global" is AGENTS.md.
      const { targets } = await api<{ targets: Target[] }>(route(source) + 'preview',
        { kind: 'skill', scope: 'default', include_sections: true }, signal);
      const unique = new Map<string, Target>();
      for (const t of targets) {
        if (t.source_id !== source.source_id || t.scope !== 'default' ||
            !/^skill:[\w-]+$/.test(t.target_id) || !t.version) continue;
        const key = targetKey(t);
        if (unique.has(key) && unique.get(key)?.version !== t.version) throw new Error('版本冲突');
        unique.set(key, t);
      }
      return { source, targets: [...unique.values()] };
    } catch (err) {
      signal.throwIfAborted();
      issues.push(`${driverName(source)} 未能扫描。${(err as Error).message}`);
    }
  });
  const connected = previews.flatMap(p => p ? [p] : []);
  if (!connected.length) throw new Error(issues.join(' '));
  const items = connected.flatMap(({ source, targets }) => targets.map(target => ({ source, target })));
  const stored = new Map(overview.targets.map(t => [targetKey(t), t]));
  const canImport = !Array.isArray(overview.session.scopes) || overview.session.scopes.includes('experiment:run');
  let completed = 0;
  progress(0, items.length);
  const results = await mapLimited(items, signal, async ({ source, target: t }) => {
    try {
      const match = stored.get(targetKey(t));
      if (match && match.version === t.version) return { ...match, ...t };
      if (!canImport) return;
      const { target } = await api<{ target: Target }>(route(source) + 'import',
        { target_id: t.target_id, scope: 'default', version: t.version }, signal);
      if (targetKey(target) !== targetKey(t) || target.version !== t.version) throw new Error('目标或版本已变化');
      return { ...t, ...target };
    } catch (err) {
      signal.throwIfAborted();
      // The server checks binding, digest and generation before this conflict.
      // Another workbench can import exactly this version after our preview.
      const conflict = err as { status?: number; code?: string };
      if (conflict.status === 409 && conflict.code === 'target_already_imported') return t;
      issues.push(`${driverName(source)} · ${t.target_id.slice(6)} 拉取失败。${(err as Error).message}`);
    } finally {
      if (!signal.aborted) progress(++completed, items.length);
    }
  });
  const skills = results.filter((item): item is Target => !!item);
  if (!canImport && skills.length < items.length) issues.push('当前连接只有读取权限，无法拉取新版本。');
  return { sources: connected.map(p => p.source), skills, issues };
}

export function withCatalog(draft: Draft, catalog: SkillCatalog): Draft {
  const retained = catalog.sources.find(s => s.source_id === draft.source?.source_id);
  const source = retained ?? catalog.sources.find(s => s.source_id === catalog.skills[0]?.source_id) ?? catalog.sources[0];
  // Rescanning refreshes the catalog, never silently rebases a selected version.
  if (draft.source && (draft.target || draft.imported?.length || draft.restoreSessions?.length ||
    draft.selectedSessions?.length || draft.benchmark)) return { ...draft, catalog };
  return { ...draft, source, catalog, sessionIndex: retained ? draft.sessionIndex : undefined };
}

export function needsSourceChangeConfirmation(draft: Draft, source: Source): boolean {
  return Boolean(draft.source && draft.source.source_id !== source.source_id &&
    (draft.target || draft.imported?.length || draft.restoreSessions?.length || draft.selectedSessions?.length ||
      draft.benchmark || draft.evidence?.length));
}

function changeSource(draft: Draft, source: Source): Draft {
  return { catalog: draft.catalog, source, bankEditor: draft.bankEditor,
    ...(draft.useExistingBank ? { benchmark: draft.benchmark, useExistingBank: true } : {}) };
}

export function selectSource(draft: Draft, source: Source): Draft {
  if (draft.source?.source_id === source.source_id) return draft;
  const target = draft.target?.source_id === source.source_id ? draft.target : undefined;
  if (target) return { ...draft, source };
  return changeSource(draft, source);
}

export function selectSkill(draft: Draft, source: Source, target: Target): Draft {
  if (draft.source?.source_id !== source.source_id || (draft.target && !sameSkillVersion(draft.target, target))) {
    return { ...changeSource(draft, source), target };
  }
  const next = { ...draft, source, target };
  if (draft.target && (draft.target.target_id !== target.target_id || draft.target.binding_id !== target.binding_id)) {
    delete next.candidate;
    delete next.improvementGoal;
  }
  if (draft.target && draft.target.target_id.includes('#') !== target.target_id.includes('#')) delete next.algorithm;
  return next;
}
