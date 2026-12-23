export interface Usage {
  input: number;
  output: number;
  cached_input?: number;
  uncached_input?: number;
}

export function usage(input: unknown, output: unknown, cached?: unknown): Usage | undefined {
  const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (!count(input) || !count(output)) return;
  return count(cached) && cached <= input
    ? { input, output, cached_input: cached, uncached_input: input - cached }
    : { input, output };
}

export function usageTotals(records: ReadonlyArray<{ tokens?: Usage | null }>) {
  let input = 0, output = 0, cached = 0, uncached = 0, unknown = 0, unsplit = 0;
  for (const { tokens } of records) {
    if (!tokens) { unknown++; continue; }
    input += tokens.input;
    output += tokens.output;
    if (tokens.cached_input === undefined || tokens.uncached_input === undefined) unsplit++;
    else {
      cached += tokens.cached_input;
      uncached += tokens.uncached_input;
    }
  }
  const any = records.length > unknown;
  const split = records.length > unknown + unsplit;
  return {
    count: records.length, missing_usage: unknown, missing_cache_split: unsplit,
    input: any ? input : null, output: any ? output : null,
    cached_input: split ? cached : null, uncached_input: split ? uncached : null,
  };
}
