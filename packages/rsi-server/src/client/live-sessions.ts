import { computeSessionContentSha256, computeSessionMetadataSha256 } from '@prismshadow/rsi-protocol';
import type { RsiSourceRow } from '../store/types.js';
import { ConsoleError } from '../http/console-auth.js';
import { getBoundAdapterInfo, type AdapterClient } from './adapter-client.js';

// A push-only source has a durable revision. A live source must revalidate its preview digest.
export interface PreviewRef { session_id: string; digest: string; stored_revision?: number }

export async function supportsPreview(client: AdapterClient, source: RsiSourceRow) {
  if (source.connectionModes.length !== 1 || !source.connectionModes.includes('pull') || !source.endpointUrl ||
      !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(source.endpointUrl) || !source.controlTokenEnc) return false;
  const info = await getBoundAdapterInfo(client, source);
  const extensions = info.extensions as Record<string, unknown> | undefined;
  return extensions?.workbench_preview === true;
}

export async function listLiveSessions(client: AdapterClient, source: RsiSourceRow, limit: number, offset: number) {
  const page = Math.floor(offset / limit) + 1;
  const skip = offset % limit;
  const read = (page: number) => client.listTraces(source, { page, page_size: limit, agent_id: source.agentId ?? undefined });
  const first = await read(page);
  const next = skip && first.has_more ? await read(page + 1) : undefined;
  const items = [...first.sessions.slice(skip), ...next?.sessions ?? []];
  const sessions = items.slice(0, limit).map(item => {
    if (item.source_id !== source.sourceId || item.harness_type !== source.harnessType || !item.session_id) {
      throw new ConsoleError(502, 'source_unavailable', 'Unexpected session binding.');
    }
    const workspace = workspaceLabel(item.workspace);
    const title = normalizeTitle(item.title);
    return { session_id: item.session_id, source_id: source.sourceId, project_id: source.projectId,
      ...(title !== undefined ? { title } : {}),
      ...(workspace ? {workspace_name: workspace} : {}),
      harness_type: source.harnessType, started_at: item.started_at, updated_at: item.source_updated_at,
      status: item.status,
      ...(Array.isArray(item.active_skills) ? { active_skills: item.active_skills } : {}),
      ...(Array.isArray(item.skill_evidence) ? { skill_evidence: item.skill_evidence } : {}),
      on_demand: true };
  });
  const has_more = items.length > limit || (next ?? first).has_more;
  return { sessions, limit, offset, has_more, total: offset + sessions.length + Number(has_more) };
}

function workspaceLabel(raw: unknown): string | undefined {
  return typeof raw === 'string'
    ? raw.split(/[\\/]/).filter(Boolean).at(-1)?.slice(0, 100)
    : undefined;
}

export function normalizeTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().slice(0, 512);
  return trimmed === '' ? undefined : trimmed;
}

export async function pullValidatedPreview(client: AdapterClient, source: RsiSourceRow, sessionId: string) {
  if (!await supportsPreview(client, source)) throw new ConsoleError(409, 'preview_unavailable', 'Reopen this session.');
  const { snapshot } = await client.previewTrace(source, sessionId);
  if (!snapshot || snapshot.session_id !== sessionId || snapshot.source_id !== source.sourceId ||
      snapshot.harness_type !== source.harnessType || !Array.isArray(snapshot.records) ||
      computeSessionContentSha256(snapshot.records) !== snapshot.content_sha256 ||
      computeSessionMetadataSha256(snapshot) !== snapshot.metadata_sha256) {
    throw new ConsoleError(502, 'source_unavailable', 'Session preview does not match the requested binding.');
  }
  return snapshot;
}

export async function previewSession(client: AdapterClient, source: RsiSourceRow, sessionId: string, expected?: string) {
  const snapshot = await pullValidatedPreview(client, source, sessionId);
  const digest = snapshot.content_sha256 + ':' + snapshot.metadata_sha256;
  if (expected !== undefined && digest !== expected) throw new ConsoleError(409, 'session_changed', 'Review the changed session before continuing.');
  const title = normalizeTitle(snapshot.title);
  const workspace = workspaceLabel(snapshot.workspace);
  return { session: { source_id: source.sourceId, project_id: source.projectId, session_id: sessionId,
    ...(title !== undefined ? { title } : {}),
    ...(workspace ? { workspace_name: workspace } : {}),
    ...(Array.isArray(snapshot.active_skills) ? { active_skills: snapshot.active_skills } : {}),
    ...(Array.isArray(snapshot.skill_evidence) ? { skill_evidence: snapshot.skill_evidence } : {}),
    status: snapshot.status, started_at: snapshot.started_at, updated_at: snapshot.updated_at,
    visibility: snapshot.visibility,
    target_evidence: snapshot.target_evidence, preview_digest: digest }, records: snapshot.records };
}
