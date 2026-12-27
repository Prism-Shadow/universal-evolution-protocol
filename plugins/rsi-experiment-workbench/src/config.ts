import { Interface } from "@prismshadow/penguin-core/plugin";
import type {
  BenchmarkImportOptions,
  BenchmarkImportResult,
  RsiDownResult,
  RsiStatusResult,
  RsiUpOptions,
  RsiUpResult,
  SessionReadOptions,
  SessionReadResult,
} from "@prismshadow/rsi-stack";
import type { RsiWorkbenchSettings } from "./settings.js";

@Interface()
export abstract class RsiWorkbenchConfigReader {
  abstract get(name: string): Record<string, unknown>;
  abstract watch(name: string, cb: (values: Record<string, unknown>) => void): () => void;
}

export interface RsiWorkbenchStack {
  settings(): RsiWorkbenchSettings;
  defaultUpOptions(): RsiUpOptions;
  mergeOptions(overrides?: Partial<RsiUpOptions>): RsiUpOptions;
  up(overrides?: Partial<RsiUpOptions>): Promise<RsiUpResult>;
  status(overrides?: Partial<RsiUpOptions>): Promise<RsiStatusResult>;
  down(overrides?: Partial<RsiUpOptions>): Promise<RsiDownResult>;
  importBenchmarkDir(
    dir: string,
    opts?: BenchmarkImportOptions,
  ): Promise<BenchmarkImportResult>;
  readSession(
    sourceId: string,
    sessionId: string,
    opts?: SessionReadOptions,
  ): Promise<SessionReadResult>;
  cachedStatus(): RsiStatusResult | null;
  workbenchNotice?(l3Url?: string): { text: string; textZh: string } | undefined;
  refreshStatus(): Promise<RsiStatusResult>;
  handleSaved(): Promise<void>;
  acquireLease?(clientId: string): void;
  releaseLease?(clientId: string): void;
}
