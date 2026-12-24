export type DiffLineKind = 'context' | 'add' | 'remove' | 'skip';

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  beforeLine?: number;
  afterLine?: number;
  skippedCount?: number;
}

export interface LineDiffResult {
  lines: DiffLine[];
  addedCount: number;
  removedCount: number;
  unchanged: boolean;
  truncated: boolean;
}

const MAX_LCS_CELLS = 250_000;
const MAX_LCS_LINES = 5000;

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

export function computeLineDiff(
  beforeText: string | null | undefined,
  afterText: string | null | undefined,
  contextLines = 2,
): LineDiffResult {
  const before = splitLines(beforeText ?? '');
  const after = splitLines(afterText ?? '');

  if (before.length === 0 && after.length === 0) {
    return { lines: [], addedCount: 0, removedCount: 0, unchanged: true, truncated: false };
  }

  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midBefore = before.slice(prefix, before.length - suffix);
  const midAfter = after.slice(prefix, after.length - suffix);

  if (midBefore.length === 0 && midAfter.length === 0) {
    return {
      lines: before.map((text, idx) => ({
        kind: 'context',
        text,
        beforeLine: idx + 1,
        afterLine: idx + 1,
      })),
      addedCount: 0,
      removedCount: 0,
      unchanged: true,
      truncated: false,
    };
  }

  const raw: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) {
    raw.push({
      kind: 'context',
      text: before[i] ?? '',
      beforeLine: i + 1,
      afterLine: i + 1,
    });
  }

  let truncated = false;
  let addedCount = 0;
  let removedCount = 0;

  if (
    midBefore.length + midAfter.length > MAX_LCS_LINES ||
    (midBefore.length + 1) * (midAfter.length + 1) > MAX_LCS_CELLS
  ) {
    truncated = true;
    for (let i = 0; i < midBefore.length; i++) {
      removedCount++;
      raw.push({
        kind: 'remove',
        text: midBefore[i] ?? '',
        beforeLine: prefix + i + 1,
      });
    }
    for (let j = 0; j < midAfter.length; j++) {
      addedCount++;
      raw.push({
        kind: 'add',
        text: midAfter[j] ?? '',
        afterLine: prefix + j + 1,
      });
    }
  } else {
    const m = midBefore.length;
    const n = midAfter.length;
    const width = n + 1;
    const dp = new Int32Array((m + 1) * width);

    for (let i = m - 1; i >= 0; i--) {
      const aLine = midBefore[i];
      for (let j = n - 1; j >= 0; j--) {
        if (aLine === midAfter[j]) {
          dp[i * width + j] = (dp[(i + 1) * width + (j + 1)] ?? 0) + 1;
        } else {
          const down = dp[(i + 1) * width + j] ?? 0;
          const right = dp[i * width + (j + 1)] ?? 0;
          dp[i * width + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m || j < n) {
      if (i < m && j < n && midBefore[i] === midAfter[j]) {
        raw.push({
          kind: 'context',
          text: midBefore[i] ?? '',
          beforeLine: prefix + i + 1,
          afterLine: prefix + j + 1,
        });
        i++;
        j++;
      } else {
        const down = i < m ? (dp[(i + 1) * width + j] ?? 0) : -1;
        const right = j < n ? (dp[i * width + (j + 1)] ?? 0) : -1;
        if (i < m && (j >= n || down >= right)) {
          removedCount++;
          raw.push({
            kind: 'remove',
            text: midBefore[i] ?? '',
            beforeLine: prefix + i + 1,
          });
          i++;
        } else if (j < n) {
          addedCount++;
          raw.push({
            kind: 'add',
            text: midAfter[j] ?? '',
            afterLine: prefix + j + 1,
          });
          j++;
        }
      }
    }
  }

  for (let k = 0; k < suffix; k++) {
    const bIdx = before.length - suffix + k;
    const aIdx = after.length - suffix + k;
    raw.push({
      kind: 'context',
      text: before[bIdx] ?? '',
      beforeLine: bIdx + 1,
      afterLine: aIdx + 1,
    });
  }

  if (contextLines < 0) {
    return { lines: raw, addedCount, removedCount, unchanged: false, truncated };
  }

  const keep = new Uint8Array(raw.length);
  for (let idx = 0; idx < raw.length; idx++) {
    if (raw[idx]?.kind !== 'context') {
      const start = Math.max(0, idx - contextLines);
      const end = Math.min(raw.length - 1, idx + contextLines);
      for (let w = start; w <= end; w++) {
        keep[w] = 1;
      }
    }
  }

  const collapsed: DiffLine[] = [];
  let skipRun = 0;
  for (let idx = 0; idx < raw.length; idx++) {
    if (keep[idx] === 1) {
      if (skipRun > 0) {
        collapsed.push({
          kind: 'skip',
          text: `… 已折叠 ${skipRun} 行未改动上下文 …`,
          skippedCount: skipRun,
        });
        skipRun = 0;
      }
      const line = raw[idx];
      if (line) collapsed.push(line);
    } else {
      skipRun++;
    }
  }
  if (skipRun > 0) {
    collapsed.push({
      kind: 'skip',
      text: `… 已折叠 ${skipRun} 行未改动上下文 …`,
      skippedCount: skipRun,
    });
  }

  return {
    lines: collapsed,
    addedCount,
    removedCount,
    unchanged: false,
    truncated,
  };
}
