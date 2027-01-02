/**
 * Daemon capture→delivery loop:
 * - Given a pending spool event, a tick pulls that session once, consumes the event, and a
 *   null-session event is consumed without a pull.
 * - Given a pull failure, the spool event stays pending for the next tick.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { filterSnapshotByVisibility, RsiError, type ConnectionSummary, type TracesPullResponse } from "@prismshadow/rsi-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FULL_VISIBILITY } from "../src/config.js";
import { openAdapterDatabase, type AdapterDatabase } from "../src/db.js";
import type { HarnessDriver } from "../src/drivers/types.js";
import { CaptureQueue } from "../src/queue/capture.js";
import {
  runCaptureDeliveryTick,
  startCaptureDeliveryLoop,
  type CaptureDeliveryLoopOptions,
} from "../src/queue/daemon.js";
import { rolloutEntriesToAmsp } from "../src/drivers/codex/rollout.js";
import { createScriptedFetch } from "./helpers/fetch-fake.js";

const SOURCE = "codex-loop";

function fakeDriver(
  pull: (sessionId: string) => Promise<TracesPullResponse>,
  supportsPull = true,
): HarnessDriver {
  return {
    harnessType: "codex",
    capabilities: () => ({
      traces: { list: true, pull: supportsPull, push: true, source_replay: false },
      skills: {
        pull: true,
        push: true,
        rollback: true,
        needs_manual_approval: false,
        scopes: [],
        writable: true,
      },
      hooks: { install: false, events: [] },
      eval: { run: false },
    }),
    listTraces: async () => ({ sessions: [], page: 1, page_size: 50, has_more: false }),
    pullTrace: (req) => pull(req.session_id),
    resolveSkillsDir: async () => os.tmpdir(),
  };
}

describe("capture→delivery daemon loop", () => {
  let root: string;
  let stateDir: string;
  let db: AdapterDatabase;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "rsi-loop-"));
    stateDir = path.join(root, "state");
    db = openAdapterDatabase(stateDir);
  });

  afterEach(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  function options(
    driver: HarnessDriver,
    over: Partial<CaptureDeliveryLoopOptions> = {},
  ): CaptureDeliveryLoopOptions {
    return {
      queue: db.queue,
      driver,
      sourceId: SOURCE,
      stateDir,
      assignRevision: () => 1,
      intervalMs: 60_000,
      ...over,
    };
  }

  it("pulls a pending session once and consumes its spool events", async () => {
    const calls: string[] = [];
    const loop = startCaptureDeliveryLoop(
      options(
        fakeDriver(async (sessionId) => {
          calls.push(sessionId);
          return { snapshot: {} as TracesPullResponse["snapshot"] };
        }),
      ),
    );
    db.queue.insertSpoolEvent({
      eventId: "evt-1",
      hookId: "hook-1",
      sourceId: SOURCE,
      sessionId: "sess-1",
      observedAt: "2026-12-03T00:00:00.000Z",
      transcriptPath: null,
      payloadJson: "{}",
    });
    db.queue.insertSpoolEvent({
      eventId: "evt-2",
      hookId: "hook-1",
      sourceId: SOURCE,
      sessionId: null,
      observedAt: "2026-12-03T00:00:00.000Z",
      transcriptPath: null,
      payloadJson: "{}",
    });

    await loop.tick();
    await loop.close();

    expect(calls).toEqual(["sess-1"]);
    expect(db.queue.listPendingSpoolEvents(SOURCE, 10)).toEqual([]);
  });

  it("keeps a spool event pending when its capture fails", async () => {
    const errors: unknown[] = [];
    db.queue.insertSpoolEvent({
      eventId: "evt-fail",
      hookId: "hook-1",
      sourceId: SOURCE,
      sessionId: "sess-fail",
      observedAt: "2026-12-03T00:00:00.000Z",
      transcriptPath: null,
      payloadJson: "{}",
    });
    await runCaptureDeliveryTick(
      options(
        fakeDriver(async () => {
          throw new Error("capture failed");
        }),
        { onError: (err) => errors.push(err) },
      ),
    );
    expect(db.queue.listPendingSpoolEvents(SOURCE, 10)).toHaveLength(1);
    expect(errors).toHaveLength(1);
  });

  it("consumes a spool event without error when pullTrace throws session_not_found", async () => {
    const errors: unknown[] = [];
    db.queue.insertSpoolEvent({
      eventId: "evt-missing-rollout",
      hookId: "hook-1",
      sourceId: SOURCE,
      sessionId: "sess-missing",
      observedAt: "2026-12-03T00:00:00.000Z",
      transcriptPath: null,
      payloadJson: "{}",
    });
    await runCaptureDeliveryTick(
      options(
        fakeDriver(async () => {
          throw new RsiError("session_not_found", "No rollout for session sess-missing.", {
            phase: "pull_traces",
          });
        }),
        { onError: (err) => errors.push(err) },
      ),
    );
    expect(db.queue.listPendingSpoolEvents(SOURCE, 10)).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("discovers and pulls active Codex sessions from listTraces even without a spool event", async () => {
    const pulled: string[] = [];
    const customDriver: HarnessDriver = {
      ...fakeDriver(async (sessionId) => {
        pulled.push(sessionId);
        return { snapshot: {} as TracesPullResponse["snapshot"] };
      }),
      backgroundDiscovery: true,
      listTraces: async () => ({
        sessions: [
          {
            session_id: "sess-active-1",
            source_id: SOURCE,
            harness_type: "codex",
            status: "unknown",
            started_at: "2026-12-03T00:00:00.000Z",
            source_updated_at: "2026-12-03T00:05:00.000Z",
          },
        ],
        page: 1,
        page_size: 15,
        has_more: false,
      }),
    };
    await runCaptureDeliveryTick(
      options(customDriver, { now: () => new Date("2026-12-03T00:06:00.000Z") }),
    );
    expect(pulled).toEqual(["sess-active-1"]);
  });

  function pagedSource() {
    const now = Date.parse("2026-12-03T02:00:00.000Z");
    const pulled: string[] = [];
    const pages: number[] = [];
    const sizes: number[] = [];
    const ids = Array.from({ length: 12 }, (_, i) => "active-" + i);
    const driver: HarnessDriver = {
      ...fakeDriver(async (id) => {
        pulled.push(id);
        return { snapshot: {} as TracesPullResponse["snapshot"] };
      }),
      backgroundDiscovery: true,
      async listTraces({ page = 1, page_size = 5 }) {
        pages.push(page);
        sizes.push(page_size);
        const start = (page - 1) * page_size;
        return {
          page, page_size, has_more: start + page_size < ids.length,
          sessions: ids.slice(start, start + page_size).map((id) => {
            const age = id.startsWith("old") ? 3_600_001 : id === "boundary" ? 3_600_000 : 0;
            const time = new Date(now - age).toISOString();
            return {
              session_id: id, source_id: SOURCE, harness_type: "codex" as const,
              status: "idle" as const, started_at: time, source_updated_at: time,
            };
          }),
        };
      },
    };
    const opts = options(driver, { now: () => new Date(now), discoveryIntervalMs: 0 });
    return { ids, pages, sizes, pulled, opts };
  }

  it("rotates through tied active sessions five at a time and stops at the one-hour boundary", async () => {
    const { ids, pages, sizes, pulled, opts } = pagedSource();
    const active = [...ids, "boundary"];
    ids.push("boundary", ...Array.from({ length: 12 }, (_, i) => "old-" + i));
    const loop = startCaptureDeliveryLoop({ ...opts, discoveryPageSize: 200 });
    try {
      for (const count of [5, 10, 13]) {
        await loop.tick();
        expect(pulled).toHaveLength(count);
      }
      expect(pulled).toEqual(active);
      await loop.tick();
      expect(pages).toEqual([1, 2, 3, 1]);
      expect(sizes).toEqual([5, 5, 5, 5]);
      expect(pulled.some((id) => id.startsWith("old"))).toBe(false);
    } finally {
      await loop.close();
    }
  });

  it("revisits shifted rows and returns to the newest sessions after an empty page", async () => {
    const { ids, pages, pulled, opts } = pagedSource();
    const loop = startCaptureDeliveryLoop(opts);
    try {
      await loop.tick();
      ids.shift(); // active-5 moved to a page already visited by this sweep.
      await loop.tick();
      await loop.tick();
      expect(pulled).not.toContain("active-5");
      ids.unshift("new");
      await loop.tick();
      await loop.tick();
      expect(pulled).toContain("new");
      expect(pulled).toContain("active-5");
      ids.splice(0, ids.length, "latest");
      await loop.tick();
      await loop.tick();
      expect(pulled.at(-1)).toBe("latest");
      expect(pages).toEqual([1, 2, 3, 1, 2, 3, 1]);
    } finally {
      await loop.close();
    }
  });

  it("coalesces overlapping ticks into one capture", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    const loop = startCaptureDeliveryLoop(
      options(
        fakeDriver(async (sessionId) => {
          calls.push(sessionId);
          await gate;
          return { snapshot: {} as TracesPullResponse["snapshot"] };
        }),
      ),
    );
    db.queue.insertSpoolEvent({
      eventId: "evt-coalesce",
      hookId: "hook-1",
      sourceId: SOURCE,
      sessionId: "sess-coalesce",
      observedAt: "2026-12-03T00:00:00.000Z",
      transcriptPath: null,
      payloadJson: "{}",
    });

    const first = loop.tick();
    const second = loop.tick();
    release();
    await Promise.all([first, second]);
    await loop.close();
    expect(calls).toEqual(["sess-coalesce"]);
  });

  function nativeSource(revisions = [3,5]) {
    const now = "2026-12-03T00:05:00.000Z";
    let version = 1;
    const id = "native-session";
    const driver: HarnessDriver = {
      ...fakeDriver(async () => { throw new Error("unexpected fallback"); }),
      backgroundDiscovery: true,
      harnessType: "opencode",
      listTraces: async () => ({
        sessions: [{ session_id:id, source_id:SOURCE, harness_type:"opencode", status:"idle",
          started_at:now, source_updated_at:now }], page:1, page_size:5, has_more:false,
      }),
      async pullTrace(_, assign) {
        const snapshot = filterSnapshotByVisibility({
          session_id:id, source_id:SOURCE, harness_type:"opencode", status:"idle", started_at:now,
          started_at_source:"native", updated_at:now, visibility:FULL_VISIBILITY,
          raw_path:["/private/never-send"], revision:1, content_sha256:"", metadata_sha256:"",
          records:[{timestamp:now,type:"model_msg",payload:{type:"text",role:"user",text:"request "+version}}],
        });
        snapshot.revision = assign(id, snapshot.content_sha256, snapshot.metadata_sha256);
        return {snapshot};
      },
    };
    const connection: ConnectionSummary = {
      harness_type:driver.harnessType, connection_modes:["push"], access_level:"white_box",
      capabilities:driver.capabilities(), default_visibility:FULL_VISIBILITY,
    };
    const fake = createScriptedFetch(revisions.map(stored_revision => ({
      kind:"json",body:{accepted:"stored",stored_revision},
    })));
    const opts = options(driver, {
      now:()=>new Date(now), connection, serverUrl:"http://127.0.0.1:7373", ingestToken:"push-test",
      fetch:fake.fetch, assignRevision:(session,content,metadata)=>db.assignRevision(SOURCE,session,content,metadata),
      onError:error=>{throw error;},
    });
    const manual = () => driver.pullTrace({session_id:id},opts.assignRevision);
    const next = () => { version++; };
    return {id,opts,connection,fake,manual,next};
  }

  it("queues a native snapshot once, preserves prior revisions and never forwards local file names", async () => {
    const {id,opts,fake,manual,next} = nativeSource();
    await manual();
    next();
    expect((await manual()).snapshot.revision).toBe(2);
    expect(db.queue.getSession(SOURCE,id)).toBeNull();
    next();
    await runCaptureDeliveryTick(opts);
    await runCaptureDeliveryTick(opts);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.body).toMatchObject({mode:"snapshot",snapshot:{revision:3,session_id:id}});
    expect(fake.requests[0]?.bodyText).toContain("request 3");
    expect(fake.requests[0]?.bodyText).not.toContain("/private");
    expect((await manual()).snapshot.revision).toBe(3);
    next();
    await manual();
    next();
    db.queue.insertSpoolEvent({eventId:"native-5",hookId:"hook-1",sourceId:SOURCE,sessionId:id,
      observedAt:opts.now!().toISOString(),transcriptPath:null,payloadJson:"{}"});
    await runCaptureDeliveryTick(opts);
    expect(fake.requests[1]?.body).toMatchObject({mode:"snapshot",snapshot:{revision:5}});
    expect(db.queue.getSession(SOURCE,id)?.lastAckedRevision).toBe(5);
  });

  it("does not queue native pulls on a pull-only binding, missing delivery grant or mismatched source", async () => {
    const {opts,id,fake,connection} = nativeSource();
    await runCaptureDeliveryTick({...opts,connection:{...connection,connection_modes:["pull"]}});
    await runCaptureDeliveryTick({...opts,ingestToken:undefined});
    const errors:unknown[] = [];
    await runCaptureDeliveryTick({...opts,sourceId:"wrong-source",onError:e=>errors.push(e)});
    expect(errors).toHaveLength(1);
    expect(fake.requests).toHaveLength(0);
    expect(db.queue.getSession(SOURCE,id)).toBeNull();
    expect(db.queue.getSession("wrong-source",id)).toBeNull();
  });

  it("recovers changed native parts without a time bump or hook, only during active sweeps", async () => {
    const {opts, id, fake, next} = nativeSource([1, 2]);
    const start = opts.now!().getTime();
    let elapsed = 0;
    let pulls = 0;
    const original = opts.driver.pullTrace;
    const loop = startCaptureDeliveryLoop({
      ...opts,
      driver: {...opts.driver, async pullTrace(req, assign) {
        pulls++;
        return original(req, assign);
      }},
      discoveryIntervalMs: 0,
      now: () => new Date(start + elapsed),
    });
    try {
      await loop.tick();
      next();
      elapsed = 3_000;
      await loop.tick();
      expect(pulls).toBe(1);
      elapsed = 30_000;
      await loop.tick();
      expect(fake.requests[1]?.bodyText).toContain("request 2");
      expect(db.queue.getSession(SOURCE, id)?.lastAckedRevision).toBe(2);
      elapsed = 60_000;
      await loop.tick();
      expect(pulls).toBe(3);
      expect(fake.requests).toHaveLength(2);
      next();
      elapsed = 3_600_001;
      await loop.tick();
      expect(pulls).toBe(3);
      expect(fake.requests).toHaveLength(2);
    } finally {
      await loop.close();
    }
  });

  it("keeps pending bytes private on restart if the active policy hides their messages", async () => {
    const {opts,id,fake,connection} = nativeSource([1]);
    await runCaptureDeliveryTick({...opts,fetch:async()=>{throw new Error("offline");}});
    expect(db.queue.getSession(SOURCE,id)?.lastAckedRevision).toBe(0);
    db.close();
    db = openAdapterDatabase(stateDir);
    const later = {...opts,queue:db.queue,now:()=>new Date("2026-12-03T01:06:00.000Z")};
    await runCaptureDeliveryTick({...later,connection:{...connection,
      default_visibility:{...FULL_VISIBILITY,messages:"unavailable"}}},false);
    await runCaptureDeliveryTick({...later,connection:{...connection,connection_modes:["pull"]}},false);
    expect(fake.requests).toHaveLength(0);
    expect(db.queue.getSession(SOURCE,id)?.lastAckedRevision).toBe(0);
    await runCaptureDeliveryTick(later,false);
    expect(fake.requests).toHaveLength(1);
    expect(db.queue.getSession(SOURCE,id)?.lastAckedRevision).toBe(1);
  });

  it("reserves the original native revision when adding a loss interval, without repeated sends", async () => {
    const {opts,id,fake,manual} = nativeSource([2]);
    const first = (await manual()).snapshot;
    db.queue.recordQuotaHalt(SOURCE,"2026-12-03T00:06:00.000Z");
    const later = {...opts,now:()=>new Date("2026-12-03T00:08:00.000Z")};
    for (const eventId of ["ev-1","ev-2","ev-3"]) {
      db.queue.insertSpoolEvent({eventId,hookId:"hook-1",sourceId:SOURCE,sessionId:id,
        observedAt:later.now().toISOString(),transcriptPath:null,payloadJson:"{}"});
      await runCaptureDeliveryTick(later,false);
    }
    const saved = db.queue.getLatestRevision(SOURCE,id)!;
    expect(saved.revision).toBe(first.revision+1);
    expect(saved.metadataSha256).not.toBe(first.metadata_sha256);
    expect(saved.header.gaps).toContainEqual(expect.objectContaining({reason:"not_captured"}));
    expect(fake.requests).toHaveLength(1);
    expect((await manual()).snapshot.revision).toBeGreaterThan(saved.revision);
  });

  it("leaves spool events pending when the driver cannot pull", async () => {
    db.queue.insertSpoolEvent({
      eventId: "evt-no-pull",
      hookId: "hook-1",
      sourceId: SOURCE,
      sessionId: "sess-no-pull",
      observedAt: "2026-12-03T00:00:00.000Z",
      transcriptPath: null,
      payloadJson: "{}",
    });
    await runCaptureDeliveryTick(
      options(
        fakeDriver(async () => {
          throw new Error("must not pull");
        }, false),
      ),
    );
    expect(db.queue.listPendingSpoolEvents(SOURCE, 10)).toHaveLength(1);
  });

  it("delivers a queued revision to L3 when server credentials are configured", async () => {
    const capture = new CaptureQueue(db.queue, {
      now: () => new Date("2026-12-03T00:00:00.000Z"),
    });
    const records = rolloutEntriesToAmsp(
      [
        {
          timestamp: "2026-12-03T00:00:00.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "hello" },
        },
      ],
      { sessionId: "sess-deliver" },
    );
    await capture.captureSession({
      sourceId: SOURCE,
      sessionId: "sess-deliver",
      harnessType: "codex",
      startedAt: "2026-12-03T00:00:00.000Z",
      startedAtSource: "transcript",
      updatedAt: "2026-12-03T00:00:00.000Z",
      status: "idle",
      visibility: FULL_VISIBILITY,
      homeRef: "/tmp/codex",
      rolloutPath: "/tmp/codex/sess-deliver.jsonl",
      fileIdentity: "1:sess-deliver",
      byteOffset: 50,
      records,
    });
    const fake = createScriptedFetch([
      { kind: "json", body: { accepted: "stored", stored_revision: 1 } },
    ]);

    await runCaptureDeliveryTick(
      options(
        fakeDriver(async () => ({ snapshot: {} as TracesPullResponse["snapshot"] })),
        {
          serverUrl: "http://127.0.0.1:7373",
          ingestToken: "ingest-token",
          fetch: fake.fetch,
          now: () => new Date("2026-12-03T01:00:00.000Z"),
        },
      ),
    );

    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.url).toBe("http://127.0.0.1:7373/v1/traces/push");
    expect(fake.requests[0]?.headers.authorization).toBe("Bearer ingest-token");
    expect(fake.requests[0]?.body).toMatchObject({ source_id: SOURCE });
    expect(
      db.queue.listNextDeliverableRevisions(SOURCE, "2026-12-03T02:00:00.000Z", 10),
    ).toHaveLength(0);
  });
});
