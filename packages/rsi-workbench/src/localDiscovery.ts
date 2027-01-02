import type { Api, LocalDiscovery, Overview } from './contract';

export function localDiscoveryNotice(overview: Overview) {
  const { session } = overview;
  const hint = session.local_discovery_notice;
  if (!overview.local_discovery && session.host === 'penguin' && !session.disconnected &&
      (session.source === 'local_handoff' || session.source === null) && typeof hint === 'string') return hint.trim();
}

// The host supplies the capability and the exact batch it will register.
// Never construct a local batch from connected sources or browser paths.
export function localDiscovery(overview: Overview | null) {
  if (!overview?.local_discovery?.revision) return;
  const { session, local_discovery } = overview;
  if (session.connected === false || session.authorized === false || session.project_interface_only ||
      (session.source && session.source !== 'local_handoff')) return;
  if (Array.isArray(session.scopes) &&
      (!session.scopes.includes('experiment:read') || !session.scopes.includes('sources:manage'))) return;
  return local_discovery;
}

export interface Review {
  namespace: string;
  list?: LocalDiscovery;
  message?: string;
  refreshOnly?: boolean;
  unavailable?: string[];
}

interface ConnectionResult {
  ok: boolean;
  connected_sources: string[];
  unavailable_sources: string[];
}

export type RefreshOverview = () => Promise<Overview | undefined>;

// A failed refresh leaves the outcome unknown. Only a read is safe to retry
// until the user has reviewed the current list, including any partial success.
export async function submitReview(
  api: Api, refresh: RefreshOverview, review: Review,
): Promise<Review> {
  const { namespace, list } = review;
  if (!list?.sources.length) return { namespace };
  let result: ConnectionResult | undefined;
  let message = '';
  if (!review.refreshOnly) {
    try {
      result = await api<ConnectionResult>('/sources/connect', { confirmed: true, revision: list.revision });
      const count = result.connected_sources.length;
      const missed = result.unavailable_sources.length;
      message = missed ? `已连接 ${count} 个来源，${missed} 个暂不可用。请检查本机环境后重试。`
        : result.ok ? `已连接 ${count} 个本机来源。请在「选择 Harness」中选择本次实验的来源。`
        : '连接未完成，请检查本机服务后重试。';
    } catch (err) {
      result = undefined;
      const failure = err as { code?: string; status?: number } | null;
      if (failure?.code === 'connection_busy') message = '正在连接本机来源，请稍后重试。';
      else if (failure?.code === 'discovery_changed' || (!failure?.code && failure?.status === 409)) message = '本机来源清单已变化，请重新核对。';
      else message = '未能确认连接结果，请检查本机服务后重试。';
    }
  }
  const next = await refresh().catch(() => undefined);
  if (!next) return {
    namespace, list, refreshOnly: true,
    message: '未能刷新连接状态。请先刷新清单，再决定是否连接。',
  };
  if (next.namespace !== namespace) return { namespace };
  const current = localDiscovery(next);
  if (result?.ok && result.connected_sources.some(id => !next.sources.some(source => source.source_id === id))) {
    message = '部分连接尚未出现在来源列表，请刷新工作台后再选择。';
  }
  if (!current?.sources.length) return { namespace, message };
  return { namespace, list: current, message: message || '清单已刷新，请重新核对。',
    unavailable: result?.unavailable_sources };
}
