import type { CanvasItem, WorkspaceState } from './canvasState.js';
import { draftReferences } from './draftStorage.js';

function persistedCanvas({ draft, id, name, named, pinned, archived, expId, round, openNode, camera, createdAt }: CanvasItem) {
  return { id, refs: draftReferences(draft), name, named, pinned, archived, expId, round, openNode, camera, createdAt };
}
type Canvas = ReturnType<typeof persistedCanvas>;

export function workspaceSnapshot(ws: WorkspaceState | null) {
  return {
    currentId: ws?.currentId ?? null,
    removedExpIds: ws?.removedExpIds ?? [],
    items: ws?.items.map(persistedCanvas) ?? [],
  };
}
type Snapshot = ReturnType<typeof workspaceSnapshot>;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const settings = (item: Canvas) => [item.refs, item.expId, item.round];

// A rollback and an overview refresh can remove the same receipt in either order.
// Merge only that removal; never merge across bindings, plans or different receipts.
function rollbackRefs(prior: Canvas, local: Canvas, current: Canvas) {
  const write=prior.refs.write;
  if (!write?.verifiedVersion || !prior.expId || write.expId!==prior.expId || write.round!==prior.round) return;
  const scope = (c:Canvas) => [c.expId,c.round,c.refs.source,c.refs.target,c.refs.planRef];
  for (const side of [local,current]) {
    if (!same(scope(prior),scope(side)) || (side.refs.write && !same(side.refs.write,write))) return;
  }
  const cleared={...prior.refs,write:undefined};
  if (same(local.refs,cleared)) return {...current.refs,write:undefined};
  if (same(current.refs,cleared)) return {...local.refs,write:undefined};
}

// Apply only the tab's changes since its last successful write. A background refresh
// must never replace another tab's drafts, undo removals or duplicate a synced run.
export function mergeWorkspace(base: Snapshot, next: Snapshot, disk: Snapshot) {
  const before = new Map(base.items.map(item => [item.id, item]));
  const local = new Map(next.items.map(item => [item.id, item]));
  const saved = new Map(disk.items.map(item => [item.id, item]));
  // Two tabs can assign different canvas IDs to the same server experiment.
  const synced = new Map<string, string>();
  for (const item of disk.items) if (item.expId) synced.set(item.expId, item.id);
  const savedFor = ({ id, expId }: Canvas) => saved.get(expId ? synced.get(expId) ?? id : id);
  const removed = new Set(disk.removedExpIds);
  let conflict = false;
  for (const prior of base.items) {
    if (local.has(prior.id)) continue;
    const current = savedFor(prior);
    if (current && (!same(settings(prior), settings(current)) || current.name !== prior.name)) {
      conflict = true;
      continue;
    }
    if (current) saved.delete(current.id);
    if (prior.expId && next.removedExpIds.includes(prior.expId)) removed.add(prior.expId);
  }

  const added: Canvas[] = [];
  for (const item of next.items) {
    const prior = before.get(item.id);
    if (same(item, prior)) continue;
    const current = savedFor(prior ?? item);
    if (!prior) {
      if (item.expId) {
        if (current?.expId === item.expId) continue;
        if (removed.has(item.expId) && !base.removedExpIds.includes(item.expId)) continue;
        removed.delete(item.expId);
      }
      if (!current) added.push(item);
      else if (!same(item, current)) conflict = true;
      continue;
    }
    const changed = !same(settings(prior), settings(item));
    if (!current) {
      // A view-only action on a deleted canvas should not bring it back.
      if (changed || prior.name !== item.name) conflict = true;
      continue;
    }
    let refs = item.refs;
    if (changed && !same(settings(prior), settings(current)) && !same(settings(item), settings(current))) {
      const merged = rollbackRefs(prior,item,current);
      if (!merged) { conflict = true; continue; }
      refs = merged;
    }
    if (item.name !== prior.name && current.name !== prior.name && current.name !== item.name) {
      conflict = true;
      continue;
    }
    if (!prior.expId && item.expId) {
      // A different tab may have synced this allocation while our request was in flight.
      const duplicate = savedFor(item);
      if (duplicate && duplicate.id !== current.id) saved.delete(duplicate.id);
      synced.set(item.expId, current.id);
      removed.delete(item.expId);
    }
    saved.set(current.id, {
      ...current,
      ...(changed ? { refs, expId: item.expId, round: item.round } : {}),
      ...(item.name !== prior.name || item.named !== prior.named ? { name: item.name, named: item.named } : {}),
      ...(item.pinned !== prior.pinned ? { pinned: item.pinned } : {}),
      ...(item.archived !== prior.archived ? { archived: item.archived } : {}),
      ...(item.openNode !== prior.openNode ? { openNode: item.openNode } : {}),
      ...(!same(item.camera, prior.camera) ? { camera: item.camera } : {}),
    });
  }
  const items = [...added.filter(item => !item.expId), ...saved.values(), ...added.filter(item => item.expId)];
  const wanted = next.currentId === base.currentId ? disk.currentId : next.currentId;
  const selected = wanted && (local.get(wanted) ?? disk.items.find(item => item.id === wanted));
  const activeId = selected && selected.expId ? synced.get(selected.expId) ?? wanted : wanted;
  const currentId = items.find(item => item.id === activeId && !item.archived)?.id ??
    items.find(item => !item.archived)?.id ?? null;
  return { snapshot: { currentId, removedExpIds: [...removed], items }, conflict };
}
