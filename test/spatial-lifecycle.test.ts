import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createMinecraftSpatialMemory,
  MinecraftSpatialError,
} from "../src/spatial/index.ts";
import {
  blockObservation,
  contextFor,
  createSpatialHarness,
  EPOCH,
  SESSION_ID,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";

test("construction performs no filesystem I/O and rejects a relative database path", () => {
  assert.throws(
    () =>
      createMinecraftSpatialMemory({
        databasePath: "relative/spatial.sqlite",
        sourceEpoch: EPOCH,
        world: {
          worldId: "w",
          generation: "g",
          adapterWorldIdentity: "a",
        },
      }),
    (error: unknown) =>
      error instanceof MinecraftSpatialError && error.code === "invalid_config"
  );
});

test("a missing parent directory fails initialization instead of being created", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-spatial-life-"));
  try {
    const databasePath = join(directory, "missing", "spatial.sqlite");
    const memory = createMinecraftSpatialMemory({
      databasePath,
      sourceEpoch: EPOCH,
      sessionId: SESSION_ID,
      world: {
        worldId: "w",
        generation: "g",
        adapterWorldIdentity: "a",
      },
    });
    assert.equal(existsSync(join(directory, "missing")), false);
    await assert.rejects(memory.initialize(), /spatial backend/);
    assert.equal(existsSync(join(directory, "missing")), false);
    await memory.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("initialize opens one session; a second initialize and every post-close call are refused", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    await assert.rejects(
      harness.memory.initialize(),
      (error: unknown) =>
        error instanceof MinecraftSpatialError && error.code === "already_initialized"
    );
    const context = contextFor(harness.memory);
    const described = await harness.memory.describe(
      { scope: context.spatialScope },
      context
    );
    assert.equal(described.spaces.length, 1);

    const closed = await harness.memory.close();
    assert.equal(closed.dirty, false);
    const report = await harness.memory.ingestSnapshot(
      snapshotOf([blockObservation({ x: 0, y: 64, z: 0 }, "stone")])
    );
    assert.equal(report.ok, false);
    assert.equal(report.rejections[0]?.code, "closed");
    await assert.rejects(
      harness.memory.describe({ scope: context.spatialScope }, context),
      (error: unknown) =>
        typeof error === "object" &&
        error !== null &&
        (error as { code?: string }).code === "provider_unavailable"
    );
  } finally {
    await harness.dispose();
  }
});

test("ingestion requires an explicit checkpoint and close reports remaining dirty state", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    const report = await harness.memory.ingestSnapshot(
      snapshotOf([blockObservation({ x: 0, y: 64, z: 0 }, "stone")])
    );
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.equal(report.accepted, 1);
    assert.equal(harness.memory.readDiagnostics().pendingChanges, true);
    const checkpoint = await harness.memory.checkpoint();
    assert.match(checkpoint.checkpointId, /^[0-9a-f-]{36}$/);
    assert.equal(harness.memory.readDiagnostics().pendingChanges, false);
    const closed = await harness.memory.close();
    assert.equal(closed.completed, true);
    assert.equal(closed.dirty, false);
  } finally {
    await harness.dispose();
  }
});

test("a newer source epoch is bound explicitly; an older epoch cannot roll back", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    harness.memory.bindSourceEpoch(EPOCH + 2);
    assert.equal(harness.memory.readDiagnostics().sourceEpoch, EPOCH + 2);
    assert.throws(
      () => harness.memory.bindSourceEpoch(EPOCH),
      (error: unknown) =>
        error instanceof MinecraftSpatialError && error.code === "scope_mismatch"
    );
    const old = await harness.memory.ingestSnapshot(
      snapshotOf([blockObservation({ x: 0, y: 64, z: 0 }, "stone")], {
        sourceEpoch: EPOCH,
      })
    );
    assert.equal(old.ok, false);
    assert.equal(old.rejections[0]?.code, "stale_epoch");
  } finally {
    await harness.dispose();
  }
});

test("close during initialize waits for the open and then closes it", async () => {
  const harness = await createSpatialHarness();
  try {
    const first = harness.memory.initialize();
    const duplicate = harness.memory.initialize();
    assert.equal(first, duplicate);
    const closing = harness.memory.close();
    await first;
    const closed = await closing;
    assert.equal(closed.completed, true);
    assert.equal(harness.memory.readDiagnostics().closed, true);
    await assert.rejects(
      harness.memory.initialize(),
      (error: unknown) =>
        error instanceof MinecraftSpatialError && error.code === "closed"
    );
  } finally {
    await harness.dispose();
  }
});
