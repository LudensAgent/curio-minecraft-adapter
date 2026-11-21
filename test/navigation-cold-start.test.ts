import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftNavigation } from "../src/navigation/index.ts";
import { captureMinecraftSnapshot } from "../src/perception/snapshot.ts";
import {
  ADAPTER_WORLD_IDENTITY,
  EPOCH,
  createSpatialHarness,
} from "./fixtures/spatial-fixtures.ts";
import { NAVIGATION_NOW } from "./fixtures/navigation-fixtures.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";

function coldBot() {
  const world = (x: number, y: number, z: number) =>
    y === 63 ? "stone" : "air";
  return {
    entity: {
      id: 1,
      position: { x: 0.5, y: 64, z: 0.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      eyeHeight: 1.62,
      onGround: true,
    },
    health: 20,
    food: 20,
    foodSaturation: 5,
    oxygenLevel: 300,
    isAlive: true,
    inventory: { slots: [] },
    entities: {},
    username: "Cold",
    blockAt(position: { x: number; y: number; z: number }) {
      const cell = {
        x: Math.floor(position.x),
        y: Math.floor(position.y),
        z: Math.floor(position.z),
      };
      return {
        name: world(cell.x, cell.y, cell.z),
        position: cell,
        getProperties: () => ({}),
      };
    },
    blockAtCursor: () => null,
    entityAtCursor: () => null,
  };
}

function capture(radius: 0 | 1 | 2) {
  return captureMinecraftSnapshot({
    bot: coldBot(),
    onlineState: "online",
    capturedAt: NAVIGATION_NOW,
    captureId: `cold-${radius}`,
    snapshotSeq: 1,
    sourceId: "minecraft-mineflayer",
    sourceEpoch: EPOCH,
    environmentRevision: "fixture-env:overworld",
    worldIdentity: ADAPTER_WORLD_IDENTITY,
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: 1,
    options: { radius: 16, maxEntities: 4, navigationSampleRadius: radius },
  });
}

function observedKeys(snapshot: ReturnType<typeof capture>) {
  return new Map(
    snapshot.observations
      .filter((item) => item.subject.kind === "block" && item.status === "observed")
      .map((item) => [
        `${item.subject.kind === "block" ? `${item.subject.position.x},${item.subject.position.y},${item.subject.position.z}` : ""}`,
        item.key,
      ])
  );
}

test("navigation-local sampling adds head, support, one-block drop floor and next-step cells", () => {
  const without = capture(0);
  const withSample = capture(1);
  const withRadiusTwo = capture(2);
  const cold = observedKeys(without);
  assert.equal(cold.has("1,64,0"), false);
  const sampled = observedKeys(withSample);
  const sampledTwo = observedKeys(withRadiusTwo);
  for (const cell of [
    "0,63,0",
    "0,64,0",
    "0,65,0",
    "1,62,0",
    "1,63,0",
    "1,64,0",
    "1,65,0",
    "-1,62,0",
    "0,62,1",
    "0,62,-1",
  ]) {
    assert.equal(sampled.has(cell), true, `radius=1 missing ${cell}`);
    assert.equal(sampledTwo.has(cell), true, `radius=2 missing ${cell}`);
  }
  assert.ok(
    withSample.observations.length > without.observations.length,
    "the sample must add observations"
  );
});

test("a cold spatial library can drop one block off a ledge from production sampling alone", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    const ledgeWorld = (x: number, y: number, z: number) => {
      if (x === 0 && z === 0 && y === 63) return "stone";
      if (x === 1 && z === 0 && y === 62) return "stone";
      return "air";
    };
    const ledgeBot = {
      ...coldBot(),
      blockAt(position: { x: number; y: number; z: number }) {
        const cell = {
          x: Math.floor(position.x),
          y: Math.floor(position.y),
          z: Math.floor(position.z),
        };
        return {
          name: ledgeWorld(cell.x, cell.y, cell.z),
          position: cell,
          getProperties: () => ({}),
        };
      },
    };
    const snapshot = captureMinecraftSnapshot({
      bot: ledgeBot,
      onlineState: "online",
      capturedAt: NAVIGATION_NOW,
      captureId: "cold-drop-1",
      snapshotSeq: 1,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: EPOCH,
      environmentRevision: "fixture-env:overworld",
      worldIdentity: ADAPTER_WORLD_IDENTITY,
      dimension: "overworld",
      observedGameVersion: "1.20.1",
      configuredGameVersion: "1.20.1",
      selfEntityId: 1,
      options: { radius: 16, maxEntities: 4, navigationSampleRadius: 1 },
    });
    const base = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (x, y, z) => ledgeWorld(x, y, z) === "stone",
    });
    let first = true;
    const body = {
      ...base,
      captureSnapshot: (
        options?: Parameters<typeof base.captureSnapshot>[0]
      ) => {
        if (first) {
          first = false;
          return snapshot;
        }
        return base.captureSnapshot(options);
      },
    };
    const navigation = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    const result = await navigation.travelTo({
      delegationId: "cold-drop",
      target: { kind: "feet", position: { x: 1.5, y: 63, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.equal(result.segments.length, 1);
    assert.equal(result.segments[0]?.kind, "drop");
  } finally {
    await harness.dispose();
  }
});

test("a cold spatial library can complete a small move from production sampling alone", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    const snapshot = capture(1);
    const base = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
    let first = true;
    // The first capture is the production sampler; the coordinator itself must
    // ingest it. Later captures come from the controlled body as it moves.
    const body = {
      ...base,
      captureSnapshot: (
        options?: Parameters<typeof base.captureSnapshot>[0]
      ) => {
        if (first) {
          first = false;
          return snapshot;
        }
        return base.captureSnapshot(options);
      },
    };
    const navigation = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    const result = await navigation.travelTo({
      delegationId: "cold-start",
      target: { kind: "feet", position: { x: 1.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.equal(result.segments.length, 1);
    assert.equal(result.evidence.captureIds[0], "cold-1");
    assert.ok(result.evidence.captureIds.length >= 2);
  } finally {
    await harness.dispose();
  }
});
