export interface DiffRow {
  kind: 'context' | 'add' | 'remove';
  text: string;
}

export interface LineDiffResult {
  rows: DiffRow[];
  added: number;
  removed: number;
  truncated: boolean;
}

const MAX_LCS_CELLS = 250_000;
const MAX_CHANGED_LINES = 5_000;
const CONTEXT_LINES = 2;

export function computeLineDiff(before: string, after: string): LineDiffResult {
  if (before === after) {
    return { rows: [], added: 0, removed: 0, truncated: false };
  }
  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0;
  let end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  while (
    a.length - end > start &&
    b.length - end > start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  ) {
    end += 1;
  }

  const x = a.slice(start, a.length - end);
  const y = b.slice(start, b.length - end);
  const rows: DiffRow[] = [];
  let added = 0;
  let removed = 0;
  let truncated = false;

  const push = (kind: DiffRow['kind'], text: string) => {
    rows.push({ kind, text });
    if (kind === 'add') added += 1;
    if (kind === 'remove') removed += 1;
  };

  for (const line of a.slice(Math.max(0, start - CONTEXT_LINES), start)) {
    push('context', line);
  }

  if ((x.length + 1) * (y.length + 1) > MAX_LCS_CELLS || x.length + y.length > MAX_CHANGED_LINES) {
    truncated = true;
    for (const line of x) push('remove', line);
    for (const line of y) push('add', line);
  } else {
    const table: Uint16Array[] = Array.from(
      { length: x.length + 1 },
      () => new Uint16Array(y.length + 1),
    );
    for (let i = x.length - 1; i >= 0; i -= 1) {
      const row = table[i]!;
      const nextRow = table[i + 1]!;
      for (let j = y.length - 1; j >= 0; j -= 1) {
        row[j] =
          x[i] === y[j]
            ? 1 + (nextRow[j + 1] ?? 0)
            : Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
      }
    }
    let i = 0;
    let j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        push('context', x[i]!);
        i += 1;
        j += 1;
      } else if (
        j === y.length ||
        (i < x.length && (table[i + 1]?.[j] ?? 0) >= (table[i]?.[j + 1] ?? 0))
      ) {
        push('remove', x[i]!);
        i += 1;
      } else {
        push('add', y[j]!);
        j += 1;
      }
    }
  }

  for (const line of a.slice(a.length - end, a.length - end + CONTEXT_LINES)) {
    push('context', line);
  }

  return { rows, added, removed, truncated };
}
