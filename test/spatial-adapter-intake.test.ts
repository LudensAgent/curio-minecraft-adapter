import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import test from "node:test";

import { createAdapter, createTransport, start } from "./fixtures/fake-transport.ts";
import {
  ADAPTER_WORLD_IDENTITY,
  contextFor,
  createSpatialHarness,
  WORLD_ID,
} from "./fixtures/spatial-fixtures.ts";

const NOW = 1_700_000_000_000;

function block(name: string, x: number, y: number, z: number) {
  return { name, position: { x, y, z } };
}

test("a real B04 snapshot is ingested without inventing cells or promoting unknown samples", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, {
    now: () => NOW,
    worldIdentity: ADAPTER_WORLD_IDENTITY,
    closeTimeoutMs: 50,
  });
  await start(adapter, transport);
  const bot = transport.bots[0];
  Object.assign(bot, {
    entity: {
      position: { x: 12.5, y: 64, z: -3.25 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0.5,
      pitch: -0.2,
      onGround: true,
      eyeHeight: 1.62,
      height: 1.8,
    },
    health: 20,
    food: 20,
    foodSaturation: 5,
    oxygenLevel: 20,
    isAlive: true,
    inventory: { slots: Array.from({ length: 46 }, () => null) },
    entities: {},
    blockAt: (position: { x: number; y: number; z: number }) =>
      block(position.y === 63 ? "stone" : "air", position.x, position.y, position.z),
    blockAtCursor: () => block("oak_planks", 12, 65, -5),
    entityAtCursor: () => null,
  });

  const snapshot = adapter.captureSnapshot();
  const harness = await createSpatialHarness({
    sourceEpoch: snapshot.sourceEpoch,
    sessionId: "adapter-session",
  });
  try {
    await harness.memory.initialize();
    const report = await harness.memory.ingestSnapshot(snapshot);
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.equal(report.accepted, 3);
    assert.equal(report.rejected, 0);

    const context = contextFor(harness.memory);
    const read = await harness.memory.readWindow(
      {
        scope: context.spatialScope,
        target: {
          kind: "metric-window",
          bounds: {
            kind: "bounds-3d",
            frameRef: context.spatialScope.frameRef,
            min: [12, 63, -5],
            max: [12, 65, -4],
          },
        },
        fields: ["occupancy", "material"],
        limits: {
          maxElements: 100,
          maxPartitions: 10,
          maxSnapshotBytes: 1_000_000,
          maxResultBytes: 1_000_000,
          timeoutMs: 5_000,
        },
      },
      context
    );
    assert.equal(read.snapshot.coverage.observedOccupied, 2);
    assert.equal(read.snapshot.coverage.observedEmpty, 1);
    assert.equal(read.snapshot.coverage.unknown, 3);
    const materials = new Set(
      read.snapshot.elements.map((element) => element.material)
    );
    assert.deepEqual([...materials].sort(), ["air", "oak_planks", "stone"]);
  } finally {
    try {
      await adapter.shutdown();
    } catch {
      // The fake transport does not confirm every close; disposal still runs.
    }
    await harness.dispose();
  }
});

test("navigation cube samples from captureSnapshot never expose buried ore material through readWindow", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, {
    now: () => NOW,
    worldIdentity: ADAPTER_WORLD_IDENTITY,
    closeTimeoutMs: 50,
  });
  await start(adapter, transport);
  const bot = transport.bots[0];
  Object.assign(bot, {
    entity: {
      position: { x: 0.5, y: -56, z: 0.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: true,
      eyeHeight: 1.62,
      height: 1.8,
    },
    health: 20,
    food: 20,
    foodSaturation: 5,
    oxygenLevel: 20,
    isAlive: true,
    inventory: { slots: Array.from({ length: 46 }, () => null) },
    entities: {},
    blockAt: (position: { x: number; y: number; z: number }) => {
      if (position.x === 3 && position.y === -56 && position.z === 0) {
        return block("deepslate_diamond_ore", position.x, position.y, position.z);
      }
      if (position.x === -3 && position.y === -56 && position.z === 0) {
        return block("air", position.x, position.y, position.z);
      }
      if (position.x === 0 && (position.y === -56 || position.y === -55) && position.z === 0) {
        return block("air", position.x, position.y, position.z);
      }
      return block("deepslate", position.x, position.y, position.z);
    },
    blockAtCursor: () => block("deepslate", 1, -55, 0),
    entityAtCursor: () => null,
  });

  const snapshot = adapter.captureSnapshot({ navigationSampleRadius: 4 });
  const harness = await createSpatialHarness({
    sourceEpoch: snapshot.sourceEpoch,
    sessionId: "adapter-session",
  });
  try {
    await harness.memory.initialize();
    const report = await harness.memory.ingestSnapshot(snapshot);
    assert.equal(report.ok, true, JSON.stringify(report));

    const context = contextFor(harness.memory);
    const read = await harness.memory.readWindow(
      {
        scope: context.spatialScope,
        target: {
          kind: "metric-window",
          bounds: {
            kind: "bounds-3d",
            frameRef: context.spatialScope.frameRef,
            min: [-4, -58, -4],
            max: [4, -54, 4],
          },
        },
        fields: ["occupancy", "material"],
        limits: {
          maxElements: 2000,
          maxPartitions: 16,
          maxSnapshotBytes: 1_000_000,
          maxResultBytes: 1_000_000,
          timeoutMs: 5_000,
        },
      },
      context
    );
    const exposedWall = read.snapshot.elements.find(
      (el) =>
        el.coordinates[0] === 1 &&
        el.coordinates[1] === -56 &&
        el.coordinates[2] === 0
    );
    assert.equal(
      exposedWall?.state,
      "occupied",
      "adjacent exposed deepslate wall next to open body cell must still be observed"
    );
    const buried = read.snapshot.elements.find(
      (el) =>
        el.coordinates[0] === 3 &&
        el.coordinates[1] === -56 &&
        el.coordinates[2] === 0
    );
    assert.equal(
      buried,
      undefined,
      "buried deepslate_diamond_ore behind solid deepslate must never be written into spatial memory"
    );
    const hiddenCave = read.snapshot.elements.find(
      (el) =>
        el.coordinates[0] === -3 &&
        el.coordinates[1] === -56 &&
        el.coordinates[2] === 0
    );
    assert.equal(
      hiddenCave,
      undefined,
      "disconnected air cave behind solid deepslate must never be written into spatial memory"
    );
    assert.equal(
      read.snapshot.elements.some((el) => el.material === "deepslate_diamond_ore"),
      false
    );
  } finally {
    try {
      await adapter.shutdown();
    } catch {
      // ignore
    }
    await harness.dispose();
  }
});

test("re-observing a cell after a confirmed agent_action mine_cell via navigationSampleRadius succeeds without backend_rejected", async () => {
  const transport = createTransport();
  let clock = NOW;
  const adapter = createAdapter(transport, {
    now: () => clock,
    worldIdentity: ADAPTER_WORLD_IDENTITY,
    closeTimeoutMs: 50,
  });
  await start(adapter, transport);
  const bot = transport.bots[0];
  Object.assign(bot, {
    entity: {
      position: { x: 0.5, y: 64, z: 0.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: true,
      eyeHeight: 1.62,
      height: 1.8,
    },
    health: 20,
    food: 20,
    foodSaturation: 5,
    oxygenLevel: 20,
    isAlive: true,
    inventory: { slots: Array.from({ length: 46 }, () => null) },
    entities: {},
    blockAt: (position: { x: number; y: number; z: number }) =>
      position.y <= 63 && !(position.x === 1 && position.y === 63 && position.z === 0)
        ? block("stone", position.x, position.y, position.z)
        : block("air", position.x, position.y, position.z),
    blockAtCursor: () => null,
    entityAtCursor: () => null,
  });

  const initial = adapter.captureSnapshot();
  const harness = await createSpatialHarness({
    sourceEpoch: initial.sourceEpoch,
    sessionId: "adapter-session",
  });
  try {
    await harness.memory.initialize();
    const actionReport = await harness.memory.ingestActionResult({
      actionId: "mine-1",
      actionType: "mine_cell",
      status: "completed",
      accepted: true,
      started: true,
      observedOutcome: "confirmed",
      attribution: "confirmed",
      effectsKnown: true,
      summary: "mined stone at 1,63,0",
      startedAt: clock,
      endedAt: clock,
      sourceEpoch: initial.sourceEpoch,
      environmentRevision: initial.environmentRevision,
      worldIdentity: ADAPTER_WORLD_IDENTITY,
      worldGeneration: "gen-1",
      dimension: "overworld",
      ownerId: initial.sourceId,
      evidenceRefs: [],
      expectedEffects: [],
      observedEffects: [
        {
          kind: "block.identity",
          target: "1,63,0",
          observed: { name: "air", properties: {} },
          source: "readback",
          observedAt: clock,
        },
      ],
    } as never);
    assert.equal(actionReport.ok, true, JSON.stringify(actionReport));
    assert.equal(actionReport.accepted, 1);

    clock += 1000;
    const navSnapshot = adapter.captureSnapshot({ navigationSampleRadius: 2 });
    const navReport = await harness.memory.ingestSnapshot(navSnapshot);
    assert.equal(navReport.ok, true, JSON.stringify(navReport));
    assert.equal(navReport.rejected, 0);
    assert.ok(navReport.accepted > 10, `expected nav cube accepted, got ${navReport.accepted}`);
  } finally {
    try {
      await adapter.shutdown();
    } catch {
      // ignore
    }
    await harness.dispose();
  }
});

test("a snapshot from another trusted adapter world is refused", async () => {
  const harness = await createSpatialHarness({
    world: {
      worldId: WORLD_ID,
      generation: "gen-1",
      adapterWorldIdentity: "another-adapter-world",
    },
  });
  const transport = createTransport();
  const adapter = createAdapter(transport, {
    now: () => NOW,
    worldIdentity: ADAPTER_WORLD_IDENTITY,
    closeTimeoutMs: 50,
  });
  try {
    await harness.memory.initialize();
    await start(adapter, transport);
    Object.assign(transport.bots[0], {
      entity: {
        position: { x: 0.5, y: 64, z: 0.5 },
        velocity: { x: 0, y: 0, z: 0 },
        yaw: 0,
        pitch: 0,
        onGround: true,
        eyeHeight: 1.62,
        height: 1.8,
      },
      health: 20,
      food: 20,
      foodSaturation: 5,
      oxygenLevel: 20,
      isAlive: true,
      inventory: { slots: Array.from({ length: 46 }, () => null) },
      entities: {},
      blockAt: (position: { x: number; y: number; z: number }) =>
        block("stone", position.x, position.y, position.z),
      blockAtCursor: () => null,
      entityAtCursor: () => null,
    });
    const snapshot = adapter.captureSnapshot();
    const report = await harness.memory.ingestSnapshot(snapshot);
    assert.equal(report.ok, false);
    assert.equal(report.rejections[0]?.code, "world_mismatch");
    assert.equal(report.accepted, 0);
  } finally {
    try {
      await adapter.shutdown();
    } catch {
      // The fake transport does not confirm every close; disposal still runs.
    }
    await harness.dispose();
  }
});

test("ingestSnapshot automatically checkpoints and evicts cold LRU sections under tight maxResidentBytes instead of freezing with backend_rejected", async () => {
  const transport = createTransport();
  let clock = NOW;
  const adapter = createAdapter(transport, {
    now: () => clock,
    worldIdentity: ADAPTER_WORLD_IDENTITY,
    closeTimeoutMs: 50,
  });
  await start(adapter, transport);
  const bot = transport.bots[0];
  let currentX = 8.5;
  Object.assign(bot, {
    entity: {
      get position() {
        return { x: currentX, y: 70, z: 8.5 };
      },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: true,
      eyeHeight: 1.62,
      height: 1.8,
    },
    health: 20,
    food: 20,
    foodSaturation: 5,
    oxygenLevel: 20,
    isAlive: true,
    inventory: { slots: Array.from({ length: 46 }, () => null) },
    entities: {},
    blockAt: (position: { x: number; y: number; z: number }) =>
      position.y <= 69
        ? block("stone", position.x, position.y, position.z)
        : block("air", position.x, position.y, position.z),
    blockAtCursor: () => null,
    entityAtCursor: () => null,
  });

  const initial = adapter.captureSnapshot();
  const harness = await createSpatialHarness({
    sourceEpoch: initial.sourceEpoch,
    sessionId: "eviction-session",
    residency: {
      maxResidentBytes: 512 * 1024,
      maxResidentSections: 4,
    },
  });
  try {
    await harness.memory.initialize();
    for (let step = 0; step < 8; step += 1) {
      currentX = step * 32 + 8.5;
      clock += 1_000;
      const snap = adapter.captureSnapshot({ navigationSampleRadius: 2 });
      const report = await harness.memory.ingestSnapshot(snap);
      assert.equal(
        report.ok,
        true,
        `step ${step} rejected: ${JSON.stringify(report.rejections)}`
      );
      assert.equal(report.rejected, 0, `step ${step} had rejections`);
      assert.ok(report.accepted > 10, `step ${step} expected accepted > 10, got ${report.accepted}`);
    }

    currentX = 8.5;
    clock += 1_000;
    const revisitSnap = adapter.captureSnapshot({ navigationSampleRadius: 2 });
    const revisitReport = await harness.memory.ingestSnapshot(revisitSnap);
    assert.equal(
      revisitReport.ok,
      true,
      `revisit rejected: ${JSON.stringify(revisitReport.rejections)}`
    );
    assert.equal(revisitReport.rejected, 0);
    assert.ok(revisitReport.accepted > 10);
    assert.equal(harness.memory.readDiagnostics().ingestionRejections, 0);
  } finally {
    try {
      await adapter.shutdown();
    } catch {
      // ignore
    }
    await harness.dispose();
  }
});

test("prepareRouteSections checkpoints and evicts dirty resident sections instead of failing under tight residency caps", async () => {
  const transport = createTransport();
  let clock = NOW;
  const adapter = createAdapter(transport, {
    now: () => clock,
    worldIdentity: ADAPTER_WORLD_IDENTITY,
    closeTimeoutMs: 50,
  });
  await start(adapter, transport);
  const bot = transport.bots[0];
  let currentX = 8.5;
  Object.assign(bot, {
    entity: {
      get position() {
        return { x: currentX, y: 70, z: 8.5 };
      },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: true,
      eyeHeight: 1.62,
      height: 1.8,
    },
    health: 20,
    food: 20,
    foodSaturation: 5,
    oxygenLevel: 20,
    isAlive: true,
    inventory: { slots: Array.from({ length: 46 }, () => null) },
    entities: {},
    blockAt: (position: { x: number; y: number; z: number }) =>
      position.y <= 69
        ? block("stone", position.x, position.y, position.z)
        : block("air", position.x, position.y, position.z),
    blockAtCursor: () => null,
    entityAtCursor: () => null,
  });

  const initial = adapter.captureSnapshot();
  const harness = await createSpatialHarness({
    sourceEpoch: initial.sourceEpoch,
    sessionId: "prepare-eviction-session",
    residency: {
      maxResidentBytes: 512 * 1024,
      maxResidentSections: 4,
    },
  });
  try {
    await harness.memory.initialize();
    for (let step = 0; step < 6; step += 1) {
      currentX = step * 32 + 8.5;
      clock += 1_000;
      const snap = adapter.captureSnapshot({ navigationSampleRadius: 2 });
      const report = await harness.memory.ingestSnapshot(snap);
      assert.equal(report.ok, true, `step ${step} rejected`);
    }

    const prepared = await harness.memory.prepareRouteSections([
      { dim: "overworld", cx: 0, cz: 0, sy: 4 },
    ]);
    assert.equal(
      prepared.failed,
      false,
      `expected prepareRouteSections to recover via eviction, got ${JSON.stringify(prepared)}`
    );
    assert.equal(prepared.prepared + prepared.alreadyResident, 1, JSON.stringify(prepared));
  } finally {
    try {
      await adapter.shutdown();
    } catch {
      // ignore
    }
    await harness.dispose();
  }
});
