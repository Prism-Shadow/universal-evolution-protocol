import { mkdirSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

// Runtime lookup so bundlers never statically resolve the experimental `node:sqlite` builtin.
const sqlite = process.getBuiltinModule("node:sqlite") as {
  DatabaseSync: new (location: string) => DatabaseSync;
};

export type SqliteDatabase = DatabaseSync;

/** Initial L3 five-table schema. Skill epochs, receipts, and backups belong to the L2 adapter. */
const L3_DDL = `
CREATE TABLE IF NOT EXISTS rsi_sources (
  source_id               TEXT PRIMARY KEY,
  project_id              TEXT NOT NULL,
  agent_id                TEXT,
  harness_type            TEXT NOT NULL,
  harness_version         TEXT,
  access_level            TEXT NOT NULL,
  connection_modes_json   TEXT NOT NULL,
  capabilities_json       TEXT NOT NULL,
  default_visibility_json TEXT NOT NULL,
  endpoint_url            TEXT,
  created_at              TEXT NOT NULL,
  updated_at              TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rsi_sources_project ON rsi_sources(project_id);
CREATE TABLE IF NOT EXISTS rsi_tokens (
  token_id     TEXT PRIMARY KEY,
  source_id    TEXT NOT NULL REFERENCES rsi_sources(source_id) ON DELETE CASCADE,
  project_id   TEXT NOT NULL,
  role         TEXT NOT NULL,
  scopes_json  TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  prefix       TEXT NOT NULL,
  name         TEXT NOT NULL,
  created_by   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  expires_at   TEXT,
  revoked_at   TEXT,
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_rsi_tokens_source ON rsi_tokens(source_id);
CREATE TABLE IF NOT EXISTS rsi_sessions (
  source_id          TEXT NOT NULL REFERENCES rsi_sources(source_id) ON DELETE CASCADE,
  session_id         TEXT NOT NULL,
  project_id         TEXT NOT NULL,
  harness_type       TEXT NOT NULL,
  harness_version    TEXT,
  normalization      TEXT,
  workspace          TEXT,
  parent_session_id  TEXT,
  forked_from_id     TEXT,
  child_sessions_json TEXT,
  started_at         TEXT NOT NULL,
  started_at_source  TEXT NOT NULL,
  ended_at           TEXT,
  status             TEXT NOT NULL,
  stored_revision    INTEGER NOT NULL,
  sync_state         TEXT NOT NULL,
  content_sha256     TEXT NOT NULL,
  metadata_sha256    TEXT NOT NULL,
  visibility_json    TEXT NOT NULL,
  gaps_json          TEXT,
  active_skills_json TEXT,
  skill_evidence_json TEXT,
  integrity_json     TEXT,
  raw_path           TEXT,
  record_count       INTEGER NOT NULL DEFAULT 0,
  updated_at         TEXT NOT NULL,
  PRIMARY KEY (source_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_rsi_sessions_project ON rsi_sessions(project_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS rsi_revisions (
  source_id       TEXT NOT NULL,
  session_id      TEXT NOT NULL,
  revision        INTEGER NOT NULL,
  content_sha256  TEXT NOT NULL,
  metadata_sha256 TEXT NOT NULL,
  header_json     TEXT NOT NULL,
  blob_sha256     TEXT NOT NULL,
  record_count    INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (source_id, session_id, revision),
  FOREIGN KEY (source_id, session_id) REFERENCES rsi_sessions(source_id, session_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_rsi_revisions_blob ON rsi_revisions(blob_sha256);
CREATE TABLE IF NOT EXISTS rsi_revision_pins (
  pin_id         TEXT PRIMARY KEY,
  source_id      TEXT NOT NULL,
  session_id     TEXT NOT NULL,
  revision       INTEGER NOT NULL,
  content_sha256 TEXT NOT NULL,
  benchmark_id   TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  FOREIGN KEY (source_id, session_id, revision)
    REFERENCES rsi_revisions(source_id, session_id, revision) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_rsi_pins_revision ON rsi_revision_pins(source_id, session_id, revision);
`;

const M3_ENTERPRISE_BASE_DDL = `
ALTER TABLE rsi_sources ADD COLUMN control_token_enc TEXT;

CREATE TABLE rsi_tokens_v2 (
  token_id     TEXT PRIMARY KEY,
  source_id    TEXT REFERENCES rsi_sources(source_id) ON DELETE CASCADE,
  project_id   TEXT NOT NULL,
  agent_id     TEXT,
  role         TEXT NOT NULL,
  scopes_json  TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  prefix       TEXT NOT NULL,
  name         TEXT NOT NULL,
  created_by   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  expires_at   TEXT,
  revoked_at   TEXT,
  last_used_at TEXT
);
INSERT INTO rsi_tokens_v2 (
  token_id, source_id, project_id, agent_id, role, scopes_json, token_hash,
  prefix, name, created_by, created_at, expires_at, revoked_at, last_used_at
)
SELECT
  token_id, source_id, project_id, NULL, role, scopes_json, token_hash,
  prefix, name, created_by, created_at, expires_at, revoked_at, last_used_at
FROM rsi_tokens;
DROP TABLE rsi_tokens;
ALTER TABLE rsi_tokens_v2 RENAME TO rsi_tokens;
CREATE INDEX IF NOT EXISTS idx_rsi_tokens_source ON rsi_tokens(source_id);
CREATE INDEX IF NOT EXISTS idx_rsi_tokens_project_role ON rsi_tokens(project_id, role);
CREATE INDEX IF NOT EXISTS idx_rsi_revisions_created ON rsi_revisions(created_at);

CREATE TABLE IF NOT EXISTS rsi_audit_log (
  audit_id      TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL,
  source_id     TEXT,
  actor         TEXT NOT NULL,
  token_id      TEXT,
  action        TEXT NOT NULL,
  proof_sha256  TEXT,
  backup_id     TEXT,
  result        TEXT NOT NULL,
  details_json  TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rsi_audit_log_project_time
  ON rsi_audit_log(project_id, created_at DESC, audit_id DESC);
`;

const M3_EXPERIMENTS_DDL = `
CREATE TABLE IF NOT EXISTS rsi_experiments (
  exp_id                   TEXT PRIMARY KEY,
  project_id               TEXT NOT NULL,
  source_id                TEXT NOT NULL REFERENCES rsi_sources(source_id) ON DELETE CASCADE,
  agent_id                 TEXT,
  benchmark_id             TEXT NOT NULL,
  benchmark_content_sha256 TEXT NOT NULL,
  skill_name               TEXT NOT NULL,
  eval_environment         TEXT NOT NULL,
  runs_per_case            INTEGER NOT NULL,
  runtime_json             TEXT NOT NULL,
  gate_policy              TEXT NOT NULL,
  split_locked             INTEGER NOT NULL DEFAULT 0,
  current_round            INTEGER NOT NULL DEFAULT 1,
  status                   TEXT NOT NULL,
  state_json               TEXT NOT NULL,
  etag                     TEXT NOT NULL,
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rsi_experiments_project
  ON rsi_experiments(project_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS rsi_experiment_runs (
  run_id       TEXT PRIMARY KEY,
  exp_id       TEXT NOT NULL REFERENCES rsi_experiments(exp_id) ON DELETE CASCADE,
  project_id   TEXT NOT NULL,
  round        INTEGER NOT NULL,
  stage        TEXT NOT NULL,
  status       TEXT NOT NULL,
  events_json  TEXT NOT NULL,
  result_json  TEXT,
  error_json   TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rsi_runs_exp
  ON rsi_experiment_runs(exp_id, created_at DESC);
`;

const M4_TARGETS_DDL = `
ALTER TABLE rsi_sessions ADD COLUMN target_evidence_json TEXT;

ALTER TABLE rsi_experiments ADD COLUMN target_kind TEXT NOT NULL DEFAULT 'skill';
ALTER TABLE rsi_experiments ADD COLUMN target_id TEXT;
ALTER TABLE rsi_experiments ADD COLUMN binding_id TEXT;
ALTER TABLE rsi_experiments ADD COLUMN scope TEXT NOT NULL DEFAULT 'default';
ALTER TABLE rsi_experiments ADD COLUMN operation TEXT NOT NULL DEFAULT 'bind_artifact';
`;

const M5_TARGET_REPLICAS_DDL = `
CREATE TABLE IF NOT EXISTS rsi_targets (
  source_id              TEXT NOT NULL REFERENCES rsi_sources(source_id) ON DELETE CASCADE,
  scope                  TEXT NOT NULL DEFAULT 'default',
  target_id              TEXT NOT NULL,
  project_id             TEXT NOT NULL,
  agent_id               TEXT,
  binding_id             TEXT NOT NULL,
  kind                   TEXT NOT NULL,
  locator                TEXT NOT NULL,
  operations_json        TEXT NOT NULL,
  capabilities_json      TEXT NOT NULL,
  baseline_version_num   INTEGER NOT NULL DEFAULT 0,
  live_version_num       INTEGER,
  latest_rsi_version_num INTEGER NOT NULL DEFAULT 0,
  live_asset_digest      TEXT NOT NULL,
  live_generation        INTEGER NOT NULL DEFAULT 0,
  live_sync_state        TEXT NOT NULL DEFAULT 'in_sync',
  last_synced_at         TEXT NOT NULL,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  PRIMARY KEY (source_id, scope, target_id)
);
CREATE INDEX IF NOT EXISTS idx_rsi_targets_project
  ON rsi_targets(project_id, source_id, kind);

CREATE TABLE IF NOT EXISTS rsi_target_versions (
  source_id          TEXT NOT NULL,
  scope              TEXT NOT NULL DEFAULT 'default',
  target_id          TEXT NOT NULL,
  version_num        INTEGER NOT NULL,
  version_tag        TEXT NOT NULL,
  parent_version_num INTEGER,
  origin             TEXT NOT NULL,
  status             TEXT NOT NULL,
  binding_id         TEXT NOT NULL,
  asset_digest       TEXT NOT NULL,
  asset_json         TEXT,
  target_value_json  TEXT,
  change_json        TEXT,
  rationale          TEXT,
  exp_id             TEXT,
  round              INTEGER,
  baseline_score     REAL,
  candidate_score    REAL,
  delta_score        REAL,
  proof_sha256       TEXT,
  restore_ref        TEXT,
  harness_generation INTEGER,
  created_at         TEXT NOT NULL,
  deployed_at        TEXT,
  PRIMARY KEY (source_id, scope, target_id, version_num),
  FOREIGN KEY (source_id, scope, target_id)
    REFERENCES rsi_targets(source_id, scope, target_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_rsi_target_versions_digest
  ON rsi_target_versions(source_id, scope, target_id, asset_digest);
`;

const TARGET_WRITES_DDL = `
CREATE TABLE IF NOT EXISTS rsi_target_writes (
  source_id TEXT NOT NULL REFERENCES rsi_sources(source_id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  request_id TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  intent_sha256 TEXT NOT NULL,
  request_json TEXT NOT NULL,
  proof_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'rejected')),
  receipt_json TEXT,
  PRIMARY KEY (source_id, agent_id, scope, request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_rsi_target_pending
  ON rsi_target_writes(source_id, agent_id, scope, binding_id) WHERE status = 'pending';
`;

const MIGRATIONS: ReadonlyArray<{ readonly name: string; readonly sql: string }> = [
  { name: "2026-11-30-rsi-l3-tables", sql: L3_DDL },
  { name: "2026-12-02-m3-enterprise-base", sql: M3_ENTERPRISE_BASE_DDL },
  { name: "2026-12-02-m3-experiments", sql: M3_EXPERIMENTS_DDL },
  { name: "2026-12-08-m4-targets", sql: M4_TARGETS_DDL },
  { name: "2026-12-11-m5-target-replicas", sql: M5_TARGET_REPLICAS_DDL },
  { name: "2026-12-21-target-writes", sql: TARGET_WRITES_DDL },
  { name: "2026-12-25-session-title", sql: "ALTER TABLE rsi_sessions ADD COLUMN title TEXT;\n" },
];

function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
  const isApplied = db.prepare("SELECT 1 AS ok FROM schema_migrations WHERE name = ?");
  const record = db.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)");
  for (const migration of MIGRATIONS) {
    const applied = isApplied.get(migration.name satisfies SQLInputValue);
    if (applied !== undefined) continue;
    const at = new Date().toISOString();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(migration.sql);
      record.run(migration.name satisfies SQLInputValue, at);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
}

/** Opens `<dataDir>/rsi.db`, or `:memory:` in tests, and applies all L3 migrations atomically. */
export function openRsiDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new sqlite.DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db);
  return db;
}
