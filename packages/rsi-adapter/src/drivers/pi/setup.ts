import type { AdapterConfig } from "../../config.js";
import type { AdapterDatabase } from "../../db.js";
import { PiDriver } from "./driver.js";

export function createPiStack(config: AdapterConfig, db: AdapterDatabase): { driver: PiDriver } {
  return { driver: new PiDriver({ config, db }) };
}
