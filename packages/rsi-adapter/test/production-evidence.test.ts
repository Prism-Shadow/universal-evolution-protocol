import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { createTargetStore, toWireWriteReceipt } from "../src/targets/store.js";

it("only backfills fresh production actions for the exact current publication", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE target_asset_versions (asset_id TEXT, last_digest TEXT, generation INTEGER);
      CREATE TABLE target_write_receipts (
        source_id TEXT, agent_id TEXT, scope TEXT, asset_id TEXT, binding_id TEXT, request_id TEXT,
        status TEXT, action TEXT, dry_run INTEGER, completed_at TEXT, previous_version_json TEXT,
        applied_version_json TEXT, intent_json TEXT, usage_evidence_json TEXT, updated_at TEXT, payload_version INTEGER);
    `);
    const store = createTargetStore(db, (work) => work());
    const binding = { binding_id: "system", digest: "a".repeat(64), generation: 3 };
    const event = {
      origin: "production" as const, sourceId: "src", agentId: "agent", scope: "default",
      assetId: "prompt-root", taskId: "task", taskStartedAt: "2026-01-01T00:00:01Z",
      targetId: "prompt:system", binding, callId: "request", recordIndex: 5,
    };
    const observedAt = "2026-01-01T00:00:02Z";
    db.prepare("INSERT INTO target_asset_versions VALUES ('prompt-root', ?, 3)").run(binding.digest);
    db.prepare(`INSERT INTO target_write_receipts VALUES (
      'src','agent','default','prompt-root','system','req','completed','push',0,
      '2026-01-01T00:00:00Z','{}',?,?,'[]',NULL,1)`)
      .run(JSON.stringify(binding), JSON.stringify({ targetId: event.targetId }));
    // Previous adapters populated this field with evaluation results. Keep it audit-only.
    db.prepare("UPDATE target_write_receipts SET usage_evidence_json = ?")
      .run(JSON.stringify([{ run_id: "old-eval" }]));
    expect(store.appendUsageEvidence(event, observedAt)).toBe(0);
    expect(toWireWriteReceipt(store.getReceipt("src", "agent", "default", "req")!).usage_evidence).toEqual([]);
    db.exec("UPDATE target_write_receipts SET payload_version = 2, usage_evidence_json = '[]'");
    for (const change of [
      { taskStartedAt: "2025-12-31T23:59:59Z" }, { taskStartedAt: "bad" }, { agentId: "other" },
      { sourceId: "other" }, { scope: "other" }, { assetId: "other" }, { targetId: "other" },
      { binding: { ...binding, generation: 1 } }, { binding: { ...binding, digest: "b".repeat(64) } },
    ]) expect(store.appendUsageEvidence({ ...event, ...change }, observedAt)).toBe(0);
    expect(store.appendUsageEvidence(event, observedAt)).toBe(1);
    expect(store.appendUsageEvidence(event, observedAt)).toBe(0);
    db.exec("UPDATE target_asset_versions SET generation = 5");
    expect(store.appendUsageEvidence({ ...event, taskId: "later" }, observedAt)).toBe(0);
    const receipt = toWireWriteReceipt(store.getReceipt("src", "agent", "default", "req")!);
    expect(receipt.usage_evidence).toEqual([{
      run_id: "task", target_id: "prompt:system", binding_id: "system", actual_digest: binding.digest,
      coverage: "acted", call_id: "request", record_index: 5,
    }]);
  } finally {
    db.close();
  }
});
