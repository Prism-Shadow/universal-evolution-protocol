export interface PiTreeNode {
  id: string;
  parentId: string | null;
  timestamp: string;
  index: number;
  record: Record<string, unknown>;
}

export interface PiTreeResolution {
  active: PiTreeNode[];
  inactive: PiTreeNode[];
  brokenParent: boolean;
  headerId: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function resolvePiTree(entries: readonly unknown[]): PiTreeResolution {
  let headerId: string | null = null;
  const nodes: PiTreeNode[] = [];
  entries.forEach((entry, index) => {
    const rec = asRecord(entry);
    if (rec === null) return;
    if (rec.type === "session" && typeof rec.id === "string") {
      headerId = rec.id;
      return;
    }
    if (typeof rec.id !== "string" || rec.id === "") return;
    nodes.push({
      id: rec.id,
      parentId: typeof rec.parentId === "string" && rec.parentId !== "" ? rec.parentId : null,
      timestamp: typeof rec.timestamp === "string" ? rec.timestamp : "",
      index,
      record: rec,
    });
  });
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const children = new Map<string, PiTreeNode[]>();
  let brokenParent = false;
  for (const node of nodes) {
    const parent = node.parentId;
    if (parent !== null && parent !== headerId && !byId.has(parent)) brokenParent = true;
    const key = parent ?? "";
    const list = children.get(key) ?? [];
    list.push(node);
    children.set(key, list);
  }
  const leaves = nodes.filter((node) => !(children.get(node.id)?.length));
  leaves.sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? 1 : -1;
    return b.index - a.index;
  });
  const leaf = leaves[0];
  const activeIds = new Set<string>();
  const active: PiTreeNode[] = [];
  if (leaf !== undefined) {
    const seen = new Set<string>();
    let current: PiTreeNode | undefined = leaf;
    while (current !== undefined) {
      if (seen.has(current.id)) {
        brokenParent = true;
        break;
      }
      seen.add(current.id);
      active.push(current);
      if (current.parentId === null || current.parentId === headerId) break;
      current = byId.get(current.parentId);
      if (current === undefined) {
        brokenParent = true;
        break;
      }
    }
    active.reverse();
    for (const node of active) activeIds.add(node.id);
  }
  return {
    active,
    inactive: nodes.filter((node) => !activeIds.has(node.id)),
    brokenParent,
    headerId,
  };
}
