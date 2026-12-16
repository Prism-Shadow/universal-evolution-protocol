import path from "node:path";
import { pathToFileURL } from "node:url";
import type { BenchmarkStore } from "../../benchmarks/store.js";
import type { AdapterClient } from "../../client/adapter-client.js";
import type { ProofKeyStore } from "../../proof/key-store.js";
import type { RsiRepo } from "../../store/repo.js";
import { externalAlgorithmName } from "../algorithms.js";
import type { ExperimentDrivers } from "../engine.js";

export interface ExperimentDriverContext {
  dataDir: string;
  repo: RsiRepo;
  benchmarks: BenchmarkStore;
  adapterClient: AdapterClient;
  proofKeys: ProofKeyStore;
  now: () => Date;
}

export type ExperimentDriverFactory = (
  ctx: ExperimentDriverContext,
) => Partial<ExperimentDrivers> | Promise<Partial<ExperimentDrivers>>;

const KNOWN_DRIVERS = [
  "checkEvaluation",
  "evaluateSide",
  "diagnoseDefects",
  "proposeCandidate",
] as const satisfies ReadonlyArray<keyof ExperimentDrivers>;

export interface NamedExperimentDrivers {
  name: string;
  drivers: Partial<ExperimentDrivers>;
}

/**
 * Loads a trusted operator-configured module. The module must export
 * `createExperimentDrivers(ctx)` (or a default factory) returning driver functions.
 * An optional `algorithmName` string registers that module under a stable name.
 */
export async function loadNamedExperimentDrivers(
  modulePath: string,
  ctx: ExperimentDriverContext,
): Promise<NamedExperimentDrivers> {
  const resolved = path.resolve(modulePath);
  let mod: unknown;
  try {
    mod = await import(pathToFileURL(resolved).href);
  } catch (err) {
    throw new Error(
      `Cannot load experiment drivers module ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const record = mod as Record<string, unknown>;
  const factory = record.createExperimentDrivers ?? record.default;
  if (typeof factory !== "function") {
    throw new Error(
      `Experiment drivers module ${resolved} must export createExperimentDrivers(ctx) or a default factory.`,
    );
  }
  const drivers = await (factory as ExperimentDriverFactory)(ctx);
  if (typeof drivers !== "object" || drivers === null || Array.isArray(drivers)) {
    throw new Error(`Experiment drivers module ${resolved} returned no driver object.`);
  }
  let recognized = 0;
  for (const [name, value] of Object.entries(drivers)) {
    if (!(KNOWN_DRIVERS as readonly string[]).includes(name)) {
      throw new Error(`Unknown experiment driver "${name}" from ${resolved}.`);
    }
    if (typeof value !== "function") {
      throw new Error(`Experiment driver "${name}" from ${resolved} is not a function.`);
    }
    if (name !== "checkEvaluation") recognized += 1;
  }
  if (recognized === 0) {
    throw new Error(`Experiment drivers module ${resolved} returned no drivers.`);
  }
  return { name: externalAlgorithmName(record.algorithmName, resolved), drivers };
}

export async function loadExperimentDrivers(
  modulePath: string,
  ctx: ExperimentDriverContext,
): Promise<Partial<ExperimentDrivers>> {
  return (await loadNamedExperimentDrivers(modulePath, ctx)).drivers;
}
