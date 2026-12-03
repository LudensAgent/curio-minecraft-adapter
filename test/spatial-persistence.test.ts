import assert from "node:assert/strict";
import fs, { rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";

import Database from "better-sqlite3";

import {
  flatWorldObservations,
} from "./fixtures/navigation-fixtures.ts";
import { createMinecraftNavigationRules } from "../src/navigation/rules.ts";
import {
  createMinecraftSpatialMemory,
  type MinecraftSpatialMemory,
} from "../src/spatial/index.ts";
import {
  actionResult,
  ADAPTER_WORLD_IDENTITY,
  blockObservation,
  containerFact,
  contextFor,
  createSpatialHarness,
  EPOCH,
  GENERATION,
  SESSION_ID,
  snapshotOf,
  WORLD_ID,
} from "./fixtures/spatial-fixtures.ts";

const BASE_TIME = 1_700_000_000_000;

test("placed blocks are published before checkpoint returns and transient rename failures are retried", async (t) => {
  const { memory, directory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const path = join(directory, "placed-blocks.json");
  const { rename } = fs;
  const attempts: string[] = [];
  let diskFull = false;
  const pos = { x: 1, y: 64, z: 0 };
  t.mock.method(fs, "rename", async (from: string, to: string) => {
    if (to === path) {
      attempts.push(from);
      const code = diskFull ? "ENOSPC" : ["EPERM", "EBUSY"][attempts.length - 1];
      if (code) throw Object.assign(new Error(code), { code });
      // An observation can supersede this snapshot while its rename is in flight.
      const observedAt = BASE_TIME + 1;
      await memory.ingestSnapshot(snapshotOf([blockObservation(pos, "air", { observedAt })], { capturedAt: observedAt }));
    }
    await rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  await memory.checkpoint();
  assert.equal(attempts.length, 0, "a clean checkpoint leaves the sidecar alone");
  const placed = await memory.ingestActionResult(actionResult({
    actionType: "place_cell", target: { position: pos },
    observedEffects: [{
      kind: "block.identity", target: "1,64,0", observed: { name: "cobblestone" },
      source: "readback", observedAt: BASE_TIME,
    }],
  }));
  assert.equal(placed.accepted, 1);
  await memory.checkpoint();
  assert.equal(attempts.length, 3);
  assert.equal(new Set(attempts).size, 1);
  const expectBlocks = async (blocks: Record<string, string>) => {
    assert.deepEqual(JSON.parse(await fs.readFile(path, "utf8")), {
      version: 1, worldId: memory.readDiagnostics().backendWorldId, blocks,
    });
  };
  const original = { "overworld:1,64,0": "cobblestone" };
  await expectBlocks(original);
  assert.equal(memory.isCellAgentPlaced("overworld", pos), false);

  diskFull = true;
  await memory.checkpoint();
  await expectBlocks(original);
  assert.equal(memory.readDiagnostics().pendingChanges, true, "the periodic timer must retry the failed sidecar");
  assert.equal((await fs.readdir(directory)).filter((name) => name.endsWith(".tmp")).length, 0);
  diskFull = false;
  await memory.close();
  await expectBlocks({});
  assert.equal(attempts.length, 4, "close flushes the outstanding snapshot synchronously");
});

test("SQLite restores self-placed beds, stations and containers across observation sessions", async (t) => {
  const first = await createSpatialHarness({ staleRestoredEvidence: true });
  t.after(first.dispose);
  await first.memory.initialize();
  const fixtures = [
    { name: "red_bed", position: { x: 2, y: 64, z: 1 }, properties: { part: "foot", facing: "west" } },
    { name: "crafting_table", position: { x: 3, y: 64, z: 1 } },
    { name: "chest", position: { x: 4, y: 64, z: 1 } },
  ];
  const head = { x: 1, y: 64, z: 1 };
  const placedAt = BASE_TIME + 2;
  for (const { name, position, properties } of fixtures) {
    const effect = {
      kind: "block.identity",
      target: `${position.x},64,1`,
      observed: { name, properties },
      source: "readback" as const,
      observedAt: placedAt,
    };
    const effects = name === "red_bed"
      ? [effect, { ...effect, target: "1,64,1", observed: { name, properties: { part: "head", facing: "west" } } }]
      : [effect];
    const placed = await first.memory.ingestActionResult(actionResult({
      actionId: `place-${name}`,
      actionType: "place_cell",
      target: { position },
      observedEffects: effects,
    }));
    assert.equal(placed.accepted, effects.length, JSON.stringify(placed));
  }
  assert.equal((await first.memory.checkpoint()).factsCommitted, true);
  assert.equal((await first.memory.close()).completed, true);

  const second = createMinecraftSpatialMemory({ ...first.config, sourceEpoch: EPOCH + 1 });
  try {
    await second.initialize();
    const context = contextFor(second);
    const lookup = async () => {
      const result = await second.searchAnchors({ scope: context.spatialScope, query: "self_placed" }, context);
      return result.anchors.map(({ label, coordinates, observedAt, origin, stale }) =>
        ({ label, coordinates, observedAt, origin, stale })
      ).sort((left, right) => left.label.localeCompare(right.label));
    };
    const expected = [
      { label: "chest", coordinates: [4, 64, 1], origin: "self_placed" },
      { label: "crafting_table", coordinates: [3, 64, 1], origin: "self_placed" },
      { label: "red_bed", coordinates: [2, 64, 1], origin: "self_placed" },
    ];
    assert.deepEqual(await lookup(), expected.map((anchor) => ({ ...anchor, observedAt: placedAt, stale: true })));

    const observedAt = BASE_TIME + 10;
    const refreshed = await second.ingestSnapshot(snapshotOf([
      blockObservation(head, "red_bed", { observedAt }),
      ...fixtures.slice(1).map(({ name, position }) => blockObservation(position, name, { observedAt })),
    ], { capturedAt: observedAt, sourceEpoch: EPOCH + 1 }));
    assert.equal(refreshed.accepted, 3, JSON.stringify(refreshed));
    assert.deepEqual(await lookup(), expected.map((anchor) => ({ ...anchor, observedAt, stale: false })));
  } finally {
    await second.close();
  }
});

function observations() {
  const out = [];
  for (let x = 0; x < 3; x += 1) {
    out.push(
      blockObservation({ x, y: 63, z: 0 }, "stone", { observedAt: BASE_TIME }),
      blockObservation({ x, y: 64, z: 0 }, "air", { observedAt: BASE_TIME })
    );
  }
  return out;
}

function query(scope: ReturnType<MinecraftSpatialMemory["createScope"]>) {
  return {
    scope,
    target: {
      kind: "metric-window" as const,
      bounds: {
        kind: "bounds-3d" as const,
        frameRef: scope.frameRef,
        min: [0, 63, 0] as const,
        max: [2, 64, 0] as const,
      },
    },
    fields: ["occupancy", "material"] as const,
    limits: {
      maxElements: 100,
      maxPartitions: 10,
      maxSnapshotBytes: 1_000_000,
      maxResultBytes: 1_000_000,
      timeoutMs: 5_000,
    },
  };
}

test("strict session gating marks restored cells stale while retaining container anchors", async () => {
  const first = await createSpatialHarness();
  const databasePath = first.databasePath;
  let firstMemory: MinecraftSpatialMemory | null = first.memory;
  let second: MinecraftSpatialMemory | null = null;
  try {
    await first.memory.initialize();
    const ingested = await first.memory.ingestSnapshot(snapshotOf(observations()));
    assert.equal(ingested.ok, true, JSON.stringify(ingested));
    assert.ok(ingested.changedSections >= 1);
    const container = first.memory.ingestContainerFact(containerFact());
    assert.equal(container.outcome, "inserted", container.detail ?? "");
    const checkpoint = await first.memory.checkpoint();
    assert.equal(checkpoint.factsCommitted, true);
    const closed = await first.memory.close();
    assert.equal(closed.completed, true);
    firstMemory = null;

    second = createMinecraftSpatialMemory({
      databasePath,
      staleRestoredEvidence: true,
      sourceEpoch: EPOCH + 1,
      // Reuse the same configured prefix: the per-owner token must still make
      // restored evidence distinguishable from a current session.
      sessionId: SESSION_ID,
      world: {
        worldId: WORLD_ID,
        generation: GENERATION,
        adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
      },
    });
    await second.initialize();
    const context = contextFor(second, "overworld");
    const read = await second.readWindow(query(context.spatialScope), context);
    assert.equal(read.snapshot.elements.length, 6);
    assert.equal(read.snapshot.coverage.complete, false);
    assert.equal(read.snapshot.coverage.observedEmpty, 0);
    assert.equal(read.snapshot.coverage.observedOccupied, 0);
    assert.equal(read.snapshot.coverage.unknown, 6);
    assert.equal(read.snapshot.observedAt, BASE_TIME);
    assert.ok(
      read.snapshot.elements.every((element) => element.state === "partial")
    );
    assert.ok(
      read.snapshot.coverage.gaps.some((gap) =>
        gap.detail?.includes("stale evidence")
      )
    );

    const anchors = second.readContainerAnchors();
    assert.equal(anchors.items.length, 1);
    assert.equal(anchors.items[0]?.externalRef, "overworld:4,64,4");
    assert.equal(anchors.items[0]?.observedAt, BASE_TIME);

    const refreshed = await second.ingestSnapshot(
      snapshotOf(
        [
          blockObservation({ x: 0, y: 64, z: 0 }, "stone", {
            observedAt: BASE_TIME + 60_000,
          }),
        ],
        { sourceEpoch: EPOCH + 1, capturedAt: BASE_TIME + 60_000 }
      )
    );
    assert.equal(refreshed.ok, true, JSON.stringify(refreshed));
    const reread = await second.readWindow(query(context.spatialScope), context);
    const cell = reread.snapshot.elements.find(
      (element) => element.coordinates.join(",") === "0,64,0"
    );
    assert.equal(cell?.state, "occupied");
    assert.notEqual(cell?.version, undefined);
    const untouched = reread.snapshot.elements.find(
      (element) => element.coordinates.join(",") === "1,64,0"
    );
    assert.equal(untouched?.state, "partial");
    assert.equal(reread.snapshot.coverage.observedOccupied, 1);
    assert.equal(reread.snapshot.coverage.unknown, 5);
    const closedSecond = await second.close();
    assert.equal(closedSecond.completed, true);
    second = null;
  } finally {
    if (firstMemory !== null) await firstMemory.close();
    if (second !== null) await second.close();
    await rm(first.directory, { recursive: true, force: true });
  }
});

test("an uncheckpointed observation is not claimed as persisted on close", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    await harness.memory.ingestSnapshot(snapshotOf(observations()));
    const closed = await harness.memory.close();
    assert.equal(closed.completed, true);
    assert.equal(closed.dirty, true);
    assert.equal(closed.lastConfirmedCheckpointId, null);
  } finally {
    await harness.dispose();
  }
});


test("a failed section load blocks only that section and still accepts a new one", async () => {
  const first = await createSpatialHarness();
  const databasePath = first.databasePath;
  let second: MinecraftSpatialMemory | null = null;
  try {
    await first.memory.initialize();
    await first.memory.ingestSnapshot(snapshotOf(observations()));
    await first.memory.checkpoint();
    await first.memory.close();

    const database = new Database(databasePath);
    try {
      database
        .prepare("UPDATE spatial_sections SET payload = 'broken' WHERE dimension = 'overworld'")
        .run();
    } finally {
      database.close();
    }

    second = createMinecraftSpatialMemory({
      databasePath,
      sourceEpoch: EPOCH + 1,
      // Reuse the same configured prefix: the per-owner token must still make
      // restored evidence distinguishable from a current session.
      sessionId: SESSION_ID,
      world: {
        worldId: WORLD_ID,
        generation: GENERATION,
        adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
      },
    });
    await second.initialize();
    const report = await second.ingestSnapshot(
      snapshotOf(
        [
          blockObservation({ x: 0, y: 64, z: 0 }, "stone", {
            observedAt: BASE_TIME + 40_000,
          }),
          blockObservation({ x: 100, y: 64, z: 100 }, "stone", {
            observedAt: BASE_TIME + 40_000,
          }),
        ],
        { sourceEpoch: EPOCH + 1, capturedAt: BASE_TIME + 40_000 }
      )
    );
    assert.equal(report.ok, false);
    assert.equal(report.accepted, 1);
    assert.equal(report.rejected, 1);
    assert.equal(report.rejections[0]?.code, "residency_unavailable");
    assert.equal(report.changedSections, 1);
    await second.close();
    second = null;
  } finally {
    if (second !== null) await second.close();
    await first.dispose();
  }
});

test("concurrent checkpoint, route search, section preparation, and window reads serialize without busy errors", async (t) => {
  const first = await createSpatialHarness();
  const databasePath = first.databasePath;
  try {
    await first.memory.initialize();
    const seeded = await first.memory.ingestSnapshot(
      snapshotOf(
        flatWorldObservations({
          minX: 0,
          maxX: 48,
          minZ: -2,
          maxZ: 2,
          floorY: 63,
          airTop: 66,
        }),
        { capturedAt: BASE_TIME }
      )
    );
    assert.equal(seeded.ok, true, JSON.stringify(seeded));
    await first.memory.checkpoint();
    await first.memory.close();

    const reopen = async () => {
      const mem = createMinecraftSpatialMemory({
        databasePath,
        sourceEpoch: EPOCH + 1,
        sessionId: SESSION_ID,
        world: {
          worldId: WORLD_ID,
          generation: GENERATION,
          adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
        },
      });
      await mem.initialize();
      const dirty = await mem.ingestSnapshot(
        snapshotOf(
          [blockObservation({ x: 96, y: 63, z: 96 }, "stone", { observedAt: BASE_TIME + 10_000 })],
          { sourceEpoch: EPOCH + 1, capturedAt: BASE_TIME + 10_000 }
        )
      );
      assert.equal(dirty.ok, true);
      return mem;
    };

    await t.test("checkpoint racing with searchRouteCandidate, prepareRouteSections, and readWindow", async () => {
      const second = await reopen();
      try {
        const ctx = contextFor(second, "overworld");
        const [ckpt, route, prepared, win] = await Promise.all([
          second.checkpoint(),
          second.searchRouteCandidate({
            dim: "overworld",
            target: { x: 35.5, y: 64, z: 0.5 },
            body: {
              feet: { x: 0.5, y: 64, z: 0.5 },
              width: 0.6,
              height: 1.8,
              pose: "standing",
            },
            rules: createMinecraftNavigationRules(),
            allowed: ["walk", "step", "drop"],
            arrival: { kind: "near", radius: 1.5, coordinates: "continuous" },
            goalMetric: "3d",
            budget: { maxNodes: 2_000, maxEdges: 8_000, maxSearchMs: 5_000, maxPrepareSections: 16 },
            clock: () => BASE_TIME + 10_000,
          }),
          second.prepareRouteSections([{ dim: "overworld", cx: 2, cz: 0, sy: 3 }]),
          second.readWindow(query(ctx.spatialScope), ctx),
        ]);
        assert.equal(typeof ckpt.checkpointId, "string");
        assert.equal(route.status, "FOUND", JSON.stringify(route));
        assert.equal(prepared.failed, false);
        assert.equal(win.snapshot.elements.length, 6);
      } finally {
        await second.close();
      }
    });

    await t.test("prepareRouteSections racing with checkpoint and an aborted queued prepare", async () => {
      const second = await reopen();
      try {
        const abortController = new AbortController();
        const ckptPromise = second.checkpoint();
        const abortedPrepare = second.prepareRouteSections(
          [{ dim: "overworld", cx: 1, cz: 0, sy: 4 }],
          abortController.signal
        );
        const followUpPrepare = second.prepareRouteSections([
          { dim: "overworld", cx: 0, cz: 0, sy: 3 },
          { dim: "overworld", cx: 2, cz: 0, sy: 4 },
        ]);
        abortController.abort(new Error("caller cancelled while queued"));

        const [ckpt, abortedResult, followUp] = await Promise.allSettled([
          ckptPromise,
          abortedPrepare,
          followUpPrepare,
        ]);
        assert.equal(ckpt.status, "fulfilled", ckpt.status === "rejected" ? String(ckpt.reason) : "");
        assert.equal(abortedResult.status, "rejected");
        assert.equal(followUp.status, "fulfilled", followUp.status === "rejected" ? String(followUp.reason) : "");
        if (followUp.status === "fulfilled") {
          assert.equal(followUp.value.failed, false);
        }
      } finally {
        await second.close();
      }
    });

    await t.test("mid-flight abort during prepareRouteSections releases acquired pin leases and pre-aborted signal rejects asynchronously", async () => {
      const tight = createMinecraftSpatialMemory({
        databasePath,
        sourceEpoch: EPOCH + 2,
        sessionId: SESSION_ID,
        residency: { maxResidentSections: 2, maxResidentBytes: 1_000_000 },
        world: {
          worldId: WORLD_ID,
          generation: GENERATION,
          adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
        },
      });
      await tight.initialize();
      try {
        const preAborted = new AbortController();
        preAborted.abort(new Error("already aborted"));
        let threwSync = false;
        let preAbortedPromise: Promise<unknown> | null = null;
        try {
          preAbortedPromise = tight.prepareRouteSections(
            [{ dim: "overworld", cx: 0, cz: 0, sy: 3 }],
            preAborted.signal
          );
        } catch {
          threwSync = true;
        }
        assert.equal(threwSync, false, "pre-aborted signal must reject asynchronously, not throw synchronously");
        await assert.rejects(preAbortedPromise!, /already aborted/);

        // Start prepareRouteSections with no prior queue blocker so activeManager.prepare()
        // begins immediately, then abort on the next microtask while it is in flight.
        const midFlight = new AbortController();
        const inFlightPrepare = tight.prepareRouteSections(
          [
            { dim: "overworld", cx: 0, cz: 0, sy: 3 },
            { dim: "overworld", cx: 1, cz: 0, sy: 3 },
          ],
          midFlight.signal
        );
        queueMicrotask(() => midFlight.abort(new Error("mid-flight abort")));
        await assert.rejects(inFlightPrepare, /mid-flight abort/);

        // If any pin lease leaked from the aborted prepare, maxResidentSections=2
        // would block evicting (0,0,3)/(1,0,3) when preparing (2,0,3)/(3,0,3).
        const afterAbort = await tight.prepareRouteSections([
          { dim: "overworld", cx: 2, cz: 0, sy: 3 },
          { dim: "overworld", cx: 3, cz: 0, sy: 3 },
        ]);
        assert.equal(afterAbort.failed, false, JSON.stringify(afterAbort));
      } finally {
        await tight.close();
      }
    });
  } finally {
    await first.dispose();
  }
});

test("default checkpoints split a voxel burst above 8 MiB and retain the rest for the next checkpoint", async (t) => {
  const { memory, databasePath, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  // Each of nine sections has a 1 MiB palette entry, so two batches suffice.
  const properties = { note: "x".repeat(1024 * 1024) };
  const samples = Array.from({ length: 9 }, (_, cx) => ({
    ...blockObservation({ x: cx * 16, y: 64, z: 0 }, "stone"),
    value: { type: "json", schemaId: "minecraft.block_state.v1", value: { name: "stone", properties } } as const,
  }));
  assert.equal((await memory.ingestSnapshot(snapshotOf(samples))).accepted, 9);
  const db = new Database(databasePath, { readonly: true });
  try {
    const committed = () => db.prepare("SELECT cx FROM spatial_sections ORDER BY cx").pluck().all();
    await memory.checkpoint();
    assert.deepEqual(committed(), [0, 1, 2, 3, 4, 5, 6]);
    assert.equal(memory.readDiagnostics().pendingChanges, true);
    await memory.checkpoint();
    assert.deepEqual(committed(), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal((await memory.close()).dirty, false);
  } finally {
    db.close();
  }
});

test("default 2 GiB snapshot budget reopens and checkpoints databases past the 64 MiB ceiling", async () => {
  const first = await createSpatialHarness();
  const databasePath = first.databasePath;
  let reopened: MinecraftSpatialMemory | null = null;
  try {
    await first.memory.initialize();
    const seeded = await first.memory.ingestSnapshot(snapshotOf(observations()));
    assert.equal(seeded.ok, true);
    await first.memory.checkpoint();
    await first.memory.close();

    // Seed committed section rows totaling > 64 MiB (67,108,864 bytes) to match
    // long-running live worlds while keeping valid v2 section payloads.
    const database = new Database(databasePath);
    try {
      const sample = database
        .prepare("SELECT world_id, payload, observed_cells, palette_entries, revision, game_version FROM spatial_sections LIMIT 1")
        .get() as {
          world_id: string;
          payload: string;
          observed_cells: number;
          palette_entries: number;
          revision: number;
          game_version: string;
        };
      const base = JSON.parse(sample.payload) as Record<string, unknown>;
      const fillerState = `stone[note=${"x".repeat(65_536)}]`;
      const palette = [...(base["palette"] as string[]), fillerState];
      const bits = Math.ceil(Math.log2(palette.length));
      const cells = Buffer.alloc(Math.ceil((4096 * bits) / 8), 0).toString("base64");
      const insert = database.prepare(
        "INSERT INTO spatial_sections (world_id, seq, id, payload, observed_cells, palette_entries, revision, dimension, cx, cz, sy, game_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      );
      const tx = database.transaction(() => {
        for (let i = 1; i <= 980; i += 1) {
          const cx = -200 - i;
          const cz = -200;
          const sy = 4;
          const payload = JSON.stringify({
            ...base,
            cx,
            cz,
            sy,
            palette,
            bits,
            cells,
          });
          insert.run(
            sample.world_id,
            100 + i,
            JSON.stringify(["overworld", cx, cz, sy]),
            payload,
            sample.observed_cells,
            palette.length,
            sample.revision,
            "overworld",
            cx,
            cz,
            sy,
            sample.game_version
          );
        }
      });
      tx();
      const bytesRow = database
        .prepare("SELECT SUM(octet_length(payload)) AS totalBytes FROM spatial_sections WHERE world_id = ?")
        .get(sample.world_id) as { totalBytes: number };
      assert.ok(bytesRow.totalBytes > 64 * 1024 * 1024, `expected > 64 MiB, got ${bytesRow.totalBytes}`);
    } finally {
      database.close();
    }

    reopened = createMinecraftSpatialMemory({
      databasePath,
      sourceEpoch: EPOCH + 1,
      sessionId: SESSION_ID,
      world: {
        worldId: WORLD_ID,
        generation: GENERATION,
        adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
      },
    });
    await reopened.initialize();
    const underground = await reopened.ingestSnapshot(
      snapshotOf(
        [
          blockObservation({ x: 102, y: -59, z: -205 }, "deepslate", {
            observedAt: BASE_TIME + 90_000,
          }),
        ],
        { sourceEpoch: EPOCH + 1, capturedAt: BASE_TIME + 90_000 }
      )
    );
    assert.equal(underground.ok, true, JSON.stringify(underground));
    const committed = await reopened.checkpoint();
    assert.equal(typeof committed.checkpointId, "string");
    await reopened.close();
    reopened = null;

    const verifyDb = new Database(databasePath, { readonly: true });
    try {
      const added = verifyDb
        .prepare("SELECT observed_cells FROM spatial_sections WHERE dimension = 'overworld' AND cx = 6 AND cz = -13 AND sy = -4")
        .get() as { observed_cells: number } | undefined;
      assert.equal(added?.observed_cells, 1);
    } finally {
      verifyDb.close();
    }
  } finally {
    if (reopened !== null) await reopened.close();
    await first.dispose();
  }
});
