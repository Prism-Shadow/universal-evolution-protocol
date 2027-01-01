import { computeSessionContentSha256, computeSessionMetadataSha256, type HarnessInfo } from '@prismshadow/rsi-protocol';
import type { RsiSourceRow } from '../store/types.js';
import { ConsoleError } from '../http/console-auth.js';
import { getBoundAdapterInfo, type AdapterClient } from './adapter-client.js';

// A push-only source has a durable revision. A live source must revalidate its preview digest.
export interface PreviewRef { session_id: string; digest: string; stored_revision?: number }

function scanRestriction(source: RsiSourceRow) {
  if (!source.connectionModes.includes('pull')) return 'pull_unavailable';
  if (!source.controlTokenEnc || !source.endpointUrl ||
      !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(source.endpointUrl)) return 'local_binding_required';
  if (source.connectionModes.includes('push') && source.harnessType !== 'codex') return 'preview_unavailable';
}

// Use the same authenticated discovery result for health and the session picker.
export function sessionScan(source: RsiSourceRow, info: HarnessInfo) {
  const reason = scanRestriction(source);
  if (reason) return { live: false, reason };
  const ext = info.extensions;
  if (!ext || !('workbench_preview' in ext) || ext.workbench_preview !== true) {
    return { live: false, reason: 'preview_unavailable' };
  }
  // getBoundAdapterInfo validates the binding when present. Require it for mixed sources.
  if (source.connectionModes.includes('push') && (!ext.binding || info.harness_type !== 'codex' ||
      !info.connection_modes?.includes('push') || !info.connection_modes.includes('pull') ||
      !info.capabilities?.traces?.list || !info.capabilities.traces.pull)) {
    return { live: false, reason: 'mixed_binding_required' };
  }
  return { live: true };
}

export async function supportsPreview(client: AdapterClient, source: RsiSourceRow, boundInfo?: HarnessInfo) {
  if (scanRestriction(source)) return false;
  return sessionScan(source, boundInfo ?? await getBoundAdapterInfo(client, source)).live;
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
  const exact = !has_more && (offset === 0 || sessions.length > 0);
  return { mode: 'live', sessions, limit, offset, has_more, ...(exact ? { total: offset + sessions.length } : {}) };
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

export async function pullValidatedPreview(client: AdapterClient, source: RsiSourceRow, sessionId: string, boundInfo?: HarnessInfo) {
  if (!await supportsPreview(client, source, boundInfo)) throw new ConsoleError(409, 'preview_unavailable', 'Reopen this session.');
  const { snapshot } = await client.previewTrace(source, sessionId);
  if (!snapshot || snapshot.session_id !== sessionId || snapshot.source_id !== source.sourceId ||
      snapshot.harness_type !== source.harnessType || !Array.isArray(snapshot.records) ||
      computeSessionContentSha256(snapshot.records) !== snapshot.content_sha256 ||
      computeSessionMetadataSha256(snapshot) !== snapshot.metadata_sha256) {
    throw new ConsoleError(502, 'source_unavailable', 'Session preview does not match the requested binding.');
  }
  return snapshot;
}

export async function previewSession(client: AdapterClient, source: RsiSourceRow, sessionId: string, expected?: string, boundInfo?: HarnessInfo) {
  const snapshot = await pullValidatedPreview(client, source, sessionId, boundInfo);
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
