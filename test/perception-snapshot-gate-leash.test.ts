import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import {
  captureMinecraftSnapshot,
  type CaptureMinecraftSnapshotInput,
  type MinecraftObservationSnapshot,
} from "../src/perception/snapshot.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";

const PLAYER = { x: 74.5, y: 66, z: -227.5 };
const SELF_ID = 11;

function capture(
  bot: CaptureMinecraftSnapshotInput["bot"],
  input?: Partial<Pick<CaptureMinecraftSnapshotInput, "options" | "leashHolders" | "selfEntityId">>,
) {
  return captureMinecraftSnapshot({
    bot,
    onlineState: "online",
    capturedAt: 1_700_000_000_000,
    captureId: "gate-leash",
    snapshotSeq: 1,
    sourceId: "minecraft-mineflayer",
    sourceEpoch: 1,
    environmentRevision: "test",
    worldIdentity: "test",
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: SELF_ID,
    ...input,
  });
}

function summary(snapshot: MinecraftObservationSnapshot, key: string): string {
  const value = snapshot.observations.find((fact) => fact.key === key)?.value;
  assert.ok(value?.type === "string", key);
  return value.value;
}

test("adjacent reports tall barriers, step-ups, and open passages with their hazards", () => {
  const cases = [
    { feet: "acacia_fence_gate", props: { open: false }, expected: "wall(acacia_fence_gate(closed))" },
    { feet: "acacia_fence_gate", expected: "wall(acacia_fence_gate)" },
    { feet: "acacia_fence", expected: "wall(acacia_fence)" },
    { feet: "cobblestone_wall", expected: "wall(cobblestone_wall)" },
    { feet: "dirt", expected: "step_up(dirt)" },
    { feet: "oak_slab", props: { type: "bottom" }, expected: "step_up(oak_slab(bottom))" },
    { feet: "acacia_fence_gate", props: { open: true }, expected: "open_passage(acacia_fence_gate(open))" },
    {
      feet: "oak_door", props: { open: true, half: "lower" }, upperDoor: true, upperOpen: true, floor: "water",
      expected: "open_passage(oak_door(open)), E(75,65,-228):water",
    },
    {
      feet: "acacia_fence_gate", props: { open: true }, floor: "lava",
      expected: "open_passage(acacia_fence_gate(open)), E(75,65,-228):lava",
    },
    {
      feet: "acacia_fence_gate", props: { open: true }, floor: "air",
      expected: "open_passage(acacia_fence_gate(open)), E(75,65,-228):drop>16(open)",
    },
    {
      feet: "oak_door", props: { open: true, half: "lower" }, upperDoor: true, upperOpen: undefined,
      expected: "open_passage(oak_door(open)), E(75,67,-228):low_ceiling(oak_door)",
    },
  ];
  for (const row of cases) {
    const snapshot = capture({
      entity: { position: PLAYER },
      blockAt: ({ x, y, z }) => {
        if (x === 75 && z === -228) {
          if (y === 65) return { name: row.floor ?? "stone" };
          if (y === 66) return { name: row.feet, getProperties: () => row.props };
          if (y === 67 && row.upperDoor) {
            return { name: "oak_door", getProperties: () => ({ open: row.upperOpen, half: "upper" }) };
          }
        }
        return { name: y === 65 ? "stone" : "air" };
      },
    }, { options: { includeNotableBlocks: false } });
    const status = summary(snapshot, "self.status_summary");
    assert.equal(status.match(/adjacent=\[([^\]]*)\]/)?.[1], `E(75,66,-228):${row.expected}`, status);
  }
});

test("nearby_blocks includes visible gates and doors and excludes those behind opaque terrain", () => {
  const cases = [
    { name: "acacia_fence_gate", open: true, wall: false, expected: "acacia_fence_gate(open)@(78,66,-228) 4m E" },
    { name: "acacia_fence_gate", open: false, wall: false, expected: "acacia_fence_gate(closed)@(78,66,-228) 4m E" },
    { name: "oak_door", open: true, wall: false, expected: "oak_door(open)@(78,66,-228) 4m E" },
    { name: "oak_door", open: false, wall: false, expected: "oak_door(closed)@(78,66,-228) 4m E" },
    { name: "acacia_fence_gate", open: true, wall: true, expected: undefined },
    { name: "acacia_fence_gate", open: false, wall: true, expected: undefined },
    { name: "oak_door", open: false, wall: true, expected: undefined },
  ];
  for (const { name, open, wall, expected } of cases) {
    const snapshot = capture({
      entity: { position: PLAYER },
      blockAt: ({ x, y, z }) => {
        if (x === 78 && y === 66 && z === -228) {
          return { name, getProperties: () => ({ open }) };
        }
        return { name: y <= 65 || (wall && x === 76 && y <= 70) ? "stone" : "air" };
      },
    });
    const status = summary(snapshot, "self.status_summary");
    assert.equal(status.match(/nearby_blocks=\[([^\]]*)\]/)?.[1], expected, status);
  }
});


test("a self-held lead keeps an occluded mob observable while other holders require sight", () => {
  const entities = {
    191360: { id: 191360, name: "cow", type: "animal", position: { x: 77.5, y: 66, z: -227 } },
    21: { id: 21, name: "sheep", position: { x: 73.5, y: 66, z: -227.5 } },
    22: { id: 22, name: "pig", position: { x: 78.5, y: 66, z: -227.5 } },
    23: { id: 23, name: "goat", position: { x: 72.5, y: 66, z: -227.5 } },
    24: { id: 24, name: "horse", position: { x: 73.5, y: 66, z: -226.5 } },
    25: { id: 25, name: "mule", position: { x: 79.5, y: 66, z: -227.5 } },
    90: { id: 90, name: "leash_knot", position: { x: 73.5, y: 67, z: -227.5 } },
    hitch: { id: 91, name: "leash_hitch", position: { x: 73.5, y: 67, z: -226.5 } },
  };
  const bot = {
    entity: { id: SELF_ID, position: PLAYER },
    entities,
    blockAt: ({ x, y }: { x: number; y: number }) => ({
      name: x === 76 && y <= 70 ? "stone" : "air",
    }),
  };
  const snapshot = capture(bot, {
    selfEntityId: null,
    leashHolders: new Map([[191360, SELF_ID], [21, 90], [22, 90], [23, 100], [24, 91], [25, 100]]),
    options: { includeNotableBlocks: false },
  });
  const status = summary(snapshot, "self.status_summary");
  assert.match(status, /leashed=\[cow#191360@\(78,66,-227\) 3\.0m\]/);
  const nearby = summary(snapshot, "nearby.summary");
  assert.match(nearby, /cow id=191360\(leashed_to=self\)/);
  assert.match(nearby, /sheep id=21\(leashed_to=fence\)/);
  assert.doesNotMatch(nearby, /(?:pig id=22|mule id=25)/);
  for (const [entityId, label, origin] of [
    [191360, "self", "touch_or_interaction"],
    [21, "fence", "current_view"],
    [23, "entity#100", "current_view"],
    [24, "fence", "current_view"],
  ] as const) {
    const key = `entity.${entityId}.leashed_to`;
    const fact = snapshot.observations.find((entry) => entry.key === key);
    assert.equal(fact?.property.name, "entity.leashed_to", key);
    assert.deepEqual(fact.subject, { kind: "entity", entityId: String(entityId) }, key);
    assert.equal(fact.origin, origin, key);
    assert.equal(fact.method, "protocol.attach_entity", key);
    assert.deepEqual(fact.value, { type: "string", value: label }, key);
  }
  for (const id of [22, 25]) {
    assert.ok(!snapshot.observations.some(({ key }) => key.startsWith(`entity.${id}.`)), String(id));
  }
  const unheld = capture(bot, { options: { includeNotableBlocks: false } });
  assert.doesNotMatch(summary(unheld, "nearby.summary"), /(?:cow id=191360|leashed_to=)/);
});

test("self status bounds and sorts held leads while preserving unknown entity details", () => {
  const entities = {
    4: { id: 4, type: "animal", position: { x: 75, y: 67.4, z: -227 } },
    5: { id: 5, name: "pig", position: { x: NaN, y: 66, z: -227 } },
    6: { id: 6, name: "sheep", isValid: false, position: PLAYER },
  };
  const leashHolders = new Map([999, 21, 8, 7, 6, 5, 4, 2, -1, 0, 1.25].map((id) => [id, SELF_ID]));
  leashHolders.set(3, 100);
  const cases = [
    { entity: { position: PLAYER }, expected: "entity#2, animal#4@(75,67,-227) 1.6m, pig#5, entity#6, entity#7, entity#8, +2 more" },
    { entity: {}, expected: "entity#2, animal#4@(75,67,-227), pig#5, entity#6, entity#7, entity#8, +2 more" },
  ];
  for (const { entity, expected } of cases) {
    const snapshot = capture({ entity, entities }, { leashHolders });
    const status = summary(snapshot, "self.status_summary");
    assert.equal(status.match(/leashed=\[([^\]]*)\]/)?.[1], expected, status);
  }
  assert.match(summary(capture({ entity: { position: PLAYER } }, {
    leashHolders: new Map([[999, SELF_ID]]),
  }), "self.status_summary"), /leashed=\[entity#999\]/);
  const unknownSelf = capture({ entity: { position: PLAYER }, entities }, { leashHolders, selfEntityId: null });
  assert.doesNotMatch(summary(unknownSelf, "self.status_summary"), /leashed=/);
});

test("leashed entity facts and navigation samples stay within the snapshot observation cap", () => {
  const ids = Array.from({ length: 128 }, (_, index) => index + 100);
  const entities = Object.fromEntries(ids.map((id) => [id, {
    id,
    name: "cow",
    type: "animal",
    kind: "Passive mobs",
    position: { x: PLAYER.x + (id - 100) / 10, y: PLAYER.y, z: PLAYER.z },
  }]));
  const snapshot = capture({
    entity: { position: PLAYER },
    entities,
    blockAt: () => ({ name: "air" }),
  }, {
    leashHolders: new Map(ids.map((id) => [id, SELF_ID])),
    options: { maxEntities: 128, navigationSampleRadius: 5 },
  });
  assert.equal(snapshot.observations.length, 2_000);
  assert.equal(snapshot.scope.observations, 2_000);
  assert.equal(snapshot.observations.filter((fact) => fact.property.name === "entity.leashed_to").length, 128);
});


test("entity.observe adds the leash to its summary and preserves the entity contract", () => {
  const body = createCapabilityBody();
  const capabilities = createMinecraftCapabilities({
    body: {
      ...body,
      captureSnapshot: (options) => capture({
        entity: { position: PLAYER },
        entities: {
          191360: { id: 191360, name: "cow", type: "animal", position: { x: 75, y: 66, z: -227 } },
        },
      }, { options, leashHolders: new Map([[191360, SELF_ID]]) }),
    },
  });
  const result = capabilities.observeEntities({ filterType: "passive" });
  assert.equal(result.status, "completed");
  assert.match(result.summary, /cow#191360\(leashed_to=self\) 0\.7m @\(75,66,-227\)/);
  assert.deepEqual(result.entities, [{
    entityId: 191360,
    name: "cow",
    type: "passive",
    position: { x: 75, y: 66, z: -227 },
    distance: Math.SQRT1_2,
  }]);
});

