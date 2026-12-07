import type { DriverPreference } from "@prismshadow/rsi-stack";

export interface RsiWorkbenchSettings {
  autoStart: boolean;
  driver: DriverPreference;
  l3Port: number;
  l2Port: number;
  projectId: string;
}

export function settingsFromRecord(raw: Record<string, unknown>): RsiWorkbenchSettings {
  const driver = raw.driver;
  const l3Port = Number(raw.l3Port);
  const l2Port = Number(raw.l2Port);
  return {
    autoStart: raw.autoStart === true,
    driver: driver === "codex" || driver === "penguin" || driver === "auto" ? driver : "auto",
    l3Port: Number.isInteger(l3Port) && l3Port >= 1 && l3Port <= 65535 ? l3Port : 7373,
    l2Port: Number.isInteger(l2Port) && l2Port >= 1 && l2Port <= 65535 ? l2Port : 7374,
    projectId:
      typeof raw.projectId === "string" && raw.projectId.trim() !== ""
        ? raw.projectId.trim()
        : "default_project",
  };
}