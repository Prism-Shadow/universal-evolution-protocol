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
  let version = 0;
  let brokenParent = false;
  const nodes: PiTreeNode[] = [];
  entries.forEach((entry, index) => {
    const rec = asRecord(entry);
    if (rec === null) return;
    if (rec.type === "session") {
      if (typeof rec.id === "string") headerId = rec.id;
      if (typeof rec.version === "number") version = rec.version;
      return;
    }
    const hasId = typeof rec.id === "string" && rec.id !== "";
    // v1 is a linear log. Generate stable identities only in memory, as Pi's
    // migration does, without rewriting the user's session.
    if (!hasId && version >= 2) {
      brokenParent = true;
      return;
    }
    nodes.push({
      id: hasId ? rec.id as string : `legacy:${index}`,
      parentId: !hasId ? nodes.at(-1)?.id ?? null :
        typeof rec.parentId === "string" && rec.parentId !== "" ? rec.parentId : null,
      timestamp: typeof rec.timestamp === "string" ? rec.timestamp : "",
      index,
      record: rec,
    });
  });
  const byId = new Map(nodes.map((node) => [node.id, node]));
  if (byId.size !== nodes.length) brokenParent = true;
  const parents = new Set<string>();
  for (const node of nodes) {
    const parent = node.parentId;
    if (parent === null || parent === headerId) continue;
    const previous = byId.get(parent);
    if (!previous || previous.index >= node.index) brokenParent = true;
    parents.add(parent);
  }
  // Native Pi rebuilds its active leaf in append order. A clock correction
  // must not revive an abandoned branch. Keep the legacy unversioned ordering.
  const leaf = version >= 2 ? nodes.at(-1) : nodes.filter((node) => !parents.has(node.id))
    .sort((a, b) => a.timestamp === b.timestamp ? b.index - a.index : a.timestamp < b.timestamp ? 1 : -1)[0];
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
