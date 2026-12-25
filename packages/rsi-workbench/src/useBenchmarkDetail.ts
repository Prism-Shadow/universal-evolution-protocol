import { useEffect, useState } from 'react';
import type { Api } from './contract';
import type { BenchmarkDetail } from './engine-types';

/** Counts can be shown before evaluation. Only label rows the report actually discloses. */
export function caseTitles(bank?: BenchmarkDetail | null): Map<string, string> {
  const titles = new Map<string, string>();
  for (const item of bank?.cases ?? []) {
    const title = item.statement ?? item.question ?? item.prompt;
    if (typeof title === 'string' && title.trim()) titles.set(item.case_id, title.trim());
  }
  return titles;
}

export function useBenchmarkDetail(api: Api, id?: string, refreshKey?: number) {
  const [bank, setBank] = useState<BenchmarkDetail | null>(null);
  useEffect(() => {
    if (!id) {
      setBank(null);
      return;
    }
    const controller = new AbortController();
    void api<{ benchmark: BenchmarkDetail } | BenchmarkDetail>(
      `/benchmarks/${encodeURIComponent(id)}`, undefined, controller.signal,
    ).then(result => {
      if (controller.signal.aborted) return;
      const detail = 'benchmark' in result ? result.benchmark : result;
      setBank(detail?.benchmark_id === id ? detail : null);
    }).catch(() => {
      if (!controller.signal.aborted) setBank(null);
    });
    return () => controller.abort();
  }, [api, id, refreshKey]);
  return id && bank?.benchmark_id === id ? bank : null;
}
