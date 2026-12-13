import assert from "node:assert/strict";
import test from "node:test";

import {
  createMinecraftEventNormalizer,
  createMinecraftEventSource,
  isAggressiveMobMetadata,
} from "../src/events/source.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import {
  createHostileApproachWatch,
  validateStopOnHostileDistance,
} from "../src/perception/hostile-watch.ts";
import {
  readConditionalNeutralHostility,
  type MinecraftObservation,
  type MinecraftObservationSnapshot,
} from "../src/perception/snapshot.ts";

function makeSnapshot(
  selfPos: { x: number; y: number; z: number },
  entities: readonly {
    readonly id: string;
    readonly type: string;
    readonly name: string;
    readonly distance: number;
    readonly position: { x: number; y: number; z: number };
    readonly barrier?: { label: string; position: { x: number; y: number; z: number } };
    readonly hostility?: "provoked" | "unprovoked";
    readonly aggressive?: boolean;
  }[] = [],
  selfHeadEquipment: string | null = null
): MinecraftObservationSnapshot {
  const obs: MinecraftObservation[] = [
    {
      key: "self.position",
      subject: { kind: "self" },
      property: { namespace: "minecraft", name: "self.position" },
      status: "observed",
      origin: "local_sensor",
      method: "bot.entity.position",
      observedAt: 1_000,
      value: { type: "json", schemaId: "minecraft.vec3.v1", value: selfPos },
    },
    {
      key: "self.on_ground",
      subject: { kind: "self" },
      property: { namespace: "minecraft", name: "self.on_ground" },
      status: "observed",
      origin: "local_sensor",
      method: "bot.entity.onGround",
      observedAt: 1_000,
      value: { type: "boolean", value: true },
    },
  ];
  for (const e of entities) {
    const subject = { kind: "entity" as const, entityId: e.id };
    obs.push(
      {
        key: `entity.${e.id}.type`,
        subject,
        property: { namespace: "minecraft", name: "entity.type" },
        status: "observed",
        origin: "local_sensor",
        method: "bot.entities",
        observedAt: 1_000,
        value: { type: "string", value: e.type },
      },
      {
        key: `entity.${e.id}.name`,
        subject,
        property: { namespace: "minecraft", name: "entity.name" },
        status: "observed",
        origin: "local_sensor",
        method: "bot.entities",
        observedAt: 1_000,
        value: { type: "string", value: e.name },
      },
      {
        key: `entity.${e.id}.distance`,
        subject,
        property: { namespace: "minecraft", name: "entity.distance" },
        status: "observed",
        origin: "local_sensor",
        method: "bot.entities",
        observedAt: 1_000,
        value: { type: "number", value: e.distance, unit: "block" },
      },
      {
        key: `entity.${e.id}.position`,
        subject,
        property: { namespace: "minecraft", name: "entity.position" },
        status: "observed",
        origin: "local_sensor",
        method: "bot.entities",
        observedAt: 1_000,
        value: { type: "json", schemaId: "minecraft.vec3.v1", value: e.position },
      }
    );
    if (e.barrier !== undefined) {
      obs.push({
        key: `entity.${e.id}.barrier`,
        subject,
        property: { namespace: "minecraft", name: "entity.barrier" },
        status: "observed",
        origin: "local_sensor",
        method: "bot.blockAt",
        observedAt: 1_000,
        value: { type: "json", schemaId: "minecraft.entity_barrier.v1", value: e.barrier },
      });
    }
    if (e.hostility !== undefined) {
      obs.push({
        key: `entity.${e.id}.hostility`,
        subject,
        property: { namespace: "minecraft", name: "entity.hostility" },
        status: "observed",
        origin: "local_sensor",
        method: "entity.metadata",
        observedAt: 1_000,
        evidenceRef: `entity.${e.id}.hostility`,
        value: { type: "enum", value: e.hostility, namespace: "minecraft" },
      });
    }
    if (e.aggressive !== undefined) {
      obs.push({
        key: `entity.${e.id}.aggressive`,
        subject,
        property: { namespace: "minecraft", name: "entity.aggressive" },
        status: "observed",
        origin: "local_sensor",
        method: "entity.metadata[15]",
        observedAt: 1_000,
        evidenceRef: `entity.${e.id}.aggressive`,
        value: { type: "boolean", value: e.aggressive },
      });
    }
  }
  if (selfHeadEquipment !== null) {
    obs.push({
      key: "self.equipment.head",
      subject: { kind: "self" },
      property: { namespace: "minecraft", name: "self.equipment.head" },
      status: "observed",
      origin: "local_sensor",
      method: "bot.inventory.slots[5]",
      observedAt: 1_000,
      evidenceRef: "self.equipment.head",
      value: { type: "string", value: selfHeadEquipment },
    });
  }
  return {
    captureId: `cap-${Math.random().toString(36).slice(2, 8)}`,
    capturedAt: 1_000,
    environment: {
      worldIdentity: "w",
      dimension: "overworld",
      sourceEpoch: 1,
      environmentRevision: "rev-1",
    },
    observations: obs,
    truncated: false,
  } as unknown as MinecraftObservationSnapshot;
}

test("createHostileApproachWatch validates bounds, ignores barriers/passive mobs, and suppresses stationary jitter", () => {
  assert.equal(createHostileApproachWatch(undefined, null), null);
  for (const invalid of [1, 1.99, 16.01, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => validateStopOnHostileDistance(invalid), RangeError);
  }

  const origin = { x: 0.5, y: 64, z: 0.5 };
  // Initial snapshot has skeleton#1 already stationary at 9.0m (within 10m).
  const initial = makeSnapshot(origin, [
    { id: "1", type: "hostile", name: "skeleton", distance: 9.0, position: { x: 9.5, y: 64, z: 0.5 } },
  ]);
  const watch = createHostileApproachWatch(10, initial)!;
  assert.ok(watch !== null);

  // Small drift (9.0 -> 8.5, delta 0.5 < 0.75) does NOT jitter-stop.
  assert.equal(
    watch.check(
      makeSnapshot(origin, [
        { id: "1", type: "hostile", name: "skeleton", distance: 8.5, position: { x: 9.0, y: 64, z: 0.5 } },
        // Passive mob at 3m and barrier-blocked zombie at 3m must both be ignored.
        { id: "2", type: "passive", name: "sheep", distance: 3.0, position: { x: 3.5, y: 64, z: 0.5 } },
        {
          id: "3",
          type: "hostile",
          name: "zombie",
          distance: 3.0,
          position: { x: -2.5, y: 64, z: 0.5 },
          barrier: { label: "oak_fence", position: { x: -1, y: 64, z: 0 } },
        },
      ])
    ),
    null
  );

  // Actively closing in by >= 0.75m (9.0 -> 8.2) triggers cleanly.
  const closing = watch.check(
    makeSnapshot(origin, [
      { id: "1", type: "hostile", name: "skeleton", distance: 8.2, position: { x: 8.7, y: 64, z: 0.5 } },
    ])
  );
  assert.ok(closing !== null);
  assert.equal(closing.entityId, "1");
  assert.equal(closing.name, "skeleton");
  assert.ok(closing.summary.includes("skeleton id=1"));
  assert.ok(closing.summary.includes("8.2m E"));

  // Newly entering hostile triggers immediately.
  const newlyEntered = watch.check(
    makeSnapshot(origin, [
      { id: "9", type: "hostile", name: "creeper", distance: 7.5, position: { x: 0.5, y: 64, z: -7.0 } },
    ])
  );
  assert.ok(newlyEntered !== null);
  assert.equal(newlyEntered.entityId, "9");
  assert.ok(newlyEntered.summary.includes("creeper id=9"));

  // Exit hysteresis: once skeleton#1 exits beyond maxDistance + 2 (12.5m), re-entering at 9.5m triggers.
  assert.equal(
    watch.check(
      makeSnapshot(origin, [
        { id: "1", type: "hostile", name: "skeleton", distance: 12.5, position: { x: 13.0, y: 64, z: 0.5 } },
      ])
    ),
    null
  );
  const reEntered = watch.check(
    makeSnapshot(origin, [
      { id: "1", type: "hostile", name: "skeleton", distance: 9.5, position: { x: 10.0, y: 64, z: 0.5 } },
    ])
  );
  assert.ok(reEntered !== null);
  assert.equal(reEntered.entityId, "1");

  // Imminent melee (<= 4m) triggers even if already present at start.
  const meleeWatch = createHostileApproachWatch(
    10,
    makeSnapshot(origin, [
      { id: "7", type: "hostile", name: "zombie", distance: 3.5, position: { x: 4.0, y: 64, z: 0.5 } },
    ])
  )!;
  const meleeHit = meleeWatch.check(
    makeSnapshot(origin, [
      { id: "7", type: "hostile", name: "zombie", distance: 3.5, position: { x: 4.0, y: 64, z: 0.5 } },
    ])
  );
  assert.ok(meleeHit !== null);
  assert.equal(meleeHit.entityId, "7");
});

test("entity.approached downgrades urgency to normal/passive when separated by a physical barrier", () => {
  const source = createMinecraftEventSource({
    sourceId: "minecraft-mineflayer",
    sourceInstanceId: "inst-1",
    now: () => 10_000,
    readEpoch: () => 1,
    readDimension: () => "overworld",
  });
  const normalizer = createMinecraftEventNormalizer({
    sessionId: "ses-1",
    gameId: "minecraft",
    sourceId: "minecraft-mineflayer",
  });
  const received: Array<{ urgency: string; handlingHint?: string }> = [];
  source.subscribe((raw) => {
    const normalized = normalizer.normalize(raw);
    if (normalized && !Array.isArray(normalized)) {
      received.push({ urgency: normalized.urgency, handlingHint: normalized.handlingHint });
    }
  });
  const baseFact = {
    type: "entity.approached" as const,
    entityId: "55",
    entityName: "skeleton",
    entityType: "hostile",
    distance: 7.2,
    position: { x: 7, y: 64, z: 0 },
    entity: {
      entityId: "55",
      name: "skeleton",
      type: "hostile",
      distance: 7.2,
      position: { x: 7, y: 64, z: 0 },
    },
  };
  source.record(baseFact);
  source.record({
    ...baseFact,
    entityId: "56",
    barrier: { block: "oak_fence", label: "oak_fence", position: { x: 3, y: 64, z: 0 } },
  });
  source.record({
    ...baseFact,
    entityId: "57",
    entityName: "chicken",
    entityType: "passive",
    entity: { ...baseFact.entity, entityId: "57", name: "chicken", type: "passive" },
  });
  source.record({
    ...baseFact,
    entityId: "58",
    entityName: "chatGPT",
    entityType: "player",
    entity: { ...baseFact.entity, entityId: "58", name: "chatGPT", type: "player" },
  });
  source.record({
    ...baseFact,
    entityId: "59",
    entityName: "zombified_piglin",
    entityType: "hostile",
    entity: { ...baseFact.entity, entityId: "59", name: "zombified_piglin", type: "hostile" },
  });
  source.record({
    ...baseFact,
    entityId: "59b",
    entityName: "minecraft:zombified_piglin",
    entityType: "hostile",
    aggressive: false,
    entity: { ...baseFact.entity, entityId: "59b", name: "minecraft:zombified_piglin", type: "hostile" },
  });
  source.record({
    ...baseFact,
    entityId: "60",
    entityName: "zombified_piglin",
    entityType: "hostile",
    aggressive: true,
    entity: { ...baseFact.entity, entityId: "60", name: "zombified_piglin", type: "hostile" },
  });
  source.record({
    ...baseFact,
    entityId: "61",
    entityName: "zombified_piglin",
    entityType: "hostile",
    aggressive: true,
    barrier: { block: "oak_fence", label: "oak_fence", position: { x: 3, y: 64, z: 0 } },
    entity: { ...baseFact.entity, entityId: "61", name: "zombified_piglin", type: "hostile" },
  });
  assert.equal(received.length, 8);
  assert.deepEqual(received[0], { urgency: "high", handlingHint: "fast_wakeup" });
  assert.deepEqual(received[1], { urgency: "normal", handlingHint: "passive" });
  assert.deepEqual(received[2], { urgency: "low", handlingHint: "passive" });
  assert.deepEqual(received[3], { urgency: "normal", handlingHint: "passive" });
  assert.deepEqual(received[4], { urgency: "normal", handlingHint: "passive" });
  assert.deepEqual(received[5], { urgency: "normal", handlingHint: "passive" });
  assert.deepEqual(received[6], { urgency: "high", handlingHint: "fast_wakeup" });
  assert.deepEqual(received[7], { urgency: "normal", handlingHint: "passive" });
});

test("isAggressiveMobMetadata reads Mob flags bit 0x04 and returns undefined when unobserved", () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly entity: unknown;
    readonly expected: boolean | undefined;
  }> = [
    { label: "null entity", entity: null, expected: undefined },
    { label: "missing metadata array", entity: { name: "zombified_piglin" }, expected: undefined },
    { label: "missing index 15", entity: { metadata: [] }, expected: undefined },
    { label: "non-numeric index 15", entity: { metadata: Object.assign([], { 15: "4" }) }, expected: undefined },
    { label: "flags 0 (neutral)", entity: { metadata: Object.assign([], { 15: 0 }) }, expected: false },
    { label: "flags 0x02 (left-handed, not aggressive)", entity: { metadata: Object.assign([], { 15: 0x02 }) }, expected: false },
    { label: "flags 0x04 (aggressive)", entity: { metadata: Object.assign([], { 15: 0x04 }) }, expected: true },
    { label: "flags 0x06 (left-handed + aggressive)", entity: { metadata: Object.assign([], { 15: 0x06 }) }, expected: true },
  ];
  for (const c of cases) {
    assert.equal(isAggressiveMobMetadata(c.entity), c.expected, c.label);
  }
});

test("block.excavate stops cleanly on approaching hostile only when caller passes stopOnHostileDistance", async () => {
  const world = new Map<string, string>();
  for (let x = -2; x <= 2; x += 1) {
    for (let y = 62; y <= 67; y += 1) {
      for (let z = -1; z <= 8; z += 1) {
        world.set(`${x},${y},${z}`, "stone");
      }
    }
  }
  world.set("0,64,0", "air");
  world.set("0,65,0", "air");

  let pos = { x: 0.5, y: 64, z: 0.5 };
  let captures = 0;
  const caps = createMinecraftCapabilities({
    body: {
      readEnvironmentIdentity: () => ({
        worldIdentity: "w",
        dimension: "overworld",
        sourceEpoch: 1,
        environmentRevision: "rev-1",
      }),
      captureSnapshot: () => {
        captures += 1;
        // On step 2 (after 1st step mined), a skeleton enters 7.5m in clear view.
        const entities =
          captures >= 3
            ? [{ id: "42", type: "hostile", name: "skeleton", distance: 7.5, position: { x: 0.5, y: 64, z: 8.0 } }]
            : [];
        return makeSnapshot(pos, entities);
      },
      readBlocks: (positions) => ({
        facts: positions.map((p) => ({
          position: p,
          status: "observed" as const,
          block: world.get(`${p.x},${p.y},${p.z}`) ?? "air",
        })),
      }),
      actions: {
        mineCell: async (req) => {
          world.set(`${req.position.x},${req.position.y},${req.position.z}`, "air");
          return {
            actionId: "m",
            actionType: "mine_cell",
            status: "completed",
            accepted: true,
            started: true,
            finished: true,
            summary: "mined",
            evidence: [],
          } as never;
        },
        moveStep: async () => {
          pos = { x: pos.x, y: pos.y, z: pos.z + 1 };
          return {
            actionId: "mv",
            actionType: "move_step",
            status: "completed",
            accepted: true,
            started: true,
            finished: true,
            summary: "moved",
            evidence: [],
          } as never;
        },
      } as never,
    } as never,
  });

  // 1) With stopOnHostileDistance: 10 -> stops cleanly with observed_hostile.
  const stopped = await caps.excavate({
    mode: "tunnel",
    direction: "S",
    length: 4,
    authorization: { edit: true },
    stopOnHostileDistance: 10,
  });
  assert.equal(stopped.status, "partial", stopped.summary);
  assert.equal(stopped.stopReason, "observed_hostile", stopped.summary);
  assert.ok(stopped.summary.includes("skeleton id=42"), stopped.summary);

  // 2) Autonomy negative test: omitting stopOnHostileDistance never stops on hostiles.
  pos = { x: 0.5, y: 64, z: 0.5 };
  captures = 10;
  for (let z = 1; z <= 4; z += 1) {
    world.set(`0,64,${z}`, "stone");
    world.set(`0,65,${z}`, "stone");
  }
  const uninterrupted = await caps.excavate({
    mode: "tunnel",
    direction: "S",
    length: 4,
    authorization: { edit: true },
  });
  assert.equal(uninterrupted.status, "completed", uninterrupted.summary);
  assert.equal(uninterrupted.stepsCompleted, 4);
});

test("S-SAFE-01: conditional neutrals suppress unprovoked stops but keep provoked and true-hostile alerts", async (t) => {
  const origin = { x: 0.5, y: 64, z: 0.5 };
  const entityAt = (distance: number) => ({ x: origin.x + distance, y: 64, z: origin.z });
  const stationaryRows = [
    { label: "unprovoked enderman is ignored", name: "enderman", distance: 6, hostility: "unprovoked" as const, head: null, stop: false },
    { label: "unprovoked enderman with carved pumpkin is ignored", name: "enderman", distance: 6, hostility: "unprovoked" as const, head: "carved_pumpkin", stop: false },
    { label: "unprovoked zombified_piglin at melee range is ignored", name: "zombified_piglin", distance: 3, hostility: "unprovoked" as const, head: null, stop: false },
    { label: "provoked enderman stops", name: "enderman", distance: 6, hostility: "provoked" as const, head: null, stop: true },
    { label: "provoked zombified_piglin stops", name: "zombified_piglin", distance: 6, hostility: "provoked" as const, head: null, stop: true },
    { label: "true hostile zombie stops", name: "zombie", distance: 6, hostility: undefined, head: null, stop: true },
    { label: "true hostile skeleton at melee range stops", name: "skeleton", distance: 3, hostility: undefined, head: null, stop: true },
    { label: "unknown aggression stays conservative", name: "enderman", distance: 5, hostility: undefined, head: null, stop: true },
  ] as const;
  for (const row of stationaryRows) {
    await t.test(row.label, () => {
      const watch = createHostileApproachWatch(16, makeSnapshot(origin));
      assert.ok(watch !== null);
      const hit = watch.check(
        makeSnapshot(
          origin,
          [{
            id: "7",
            type: "hostile",
            name: row.name,
            distance: row.distance,
            position: entityAt(row.distance),
            ...(row.hostility === undefined ? {} : { hostility: row.hostility }),
          }],
          row.head
        )
      );
      assert.equal(hit !== null, row.stop, hit?.summary ?? "no stop");
    });
  }

  await t.test("two frames of self-driven charging stop an unprovoked enderman", () => {
    const watch = createHostileApproachWatch(
      16,
      makeSnapshot(origin, [{
        id: "7", type: "hostile", name: "enderman", distance: 10, position: entityAt(10), hostility: "unprovoked",
      }])
    )!;
    assert.equal(
      watch.check(makeSnapshot(origin, [{
        id: "7", type: "hostile", name: "enderman", distance: 9, position: entityAt(9), hostility: "unprovoked",
      }])),
      null,
      "one approach frame is not yet proof"
    );
    const charging = watch.check(makeSnapshot(origin, [{
      id: "7", type: "hostile", name: "enderman", distance: 8, position: entityAt(8), hostility: "unprovoked",
    }]));
    assert.ok(charging !== null);
    assert.equal(charging.name, "enderman");
  });

  await t.test("the player walking toward a stationary unprovoked enderman is not a charge", () => {
    const watch = createHostileApproachWatch(
      16,
      makeSnapshot(origin, [{
        id: "7", type: "hostile", name: "enderman", distance: 10, position: entityAt(10), hostility: "unprovoked",
      }])
    )!;
    for (const selfX of [1.5, 2.5]) {
      const self = { x: selfX, y: 64, z: 0.5 };
      const hit = watch.check(makeSnapshot(self, [{
        id: "7", type: "hostile", name: "enderman", distance: 10 - (selfX - origin.x), position: entityAt(10), hostility: "unprovoked",
      }]));
      assert.equal(hit, null, `player movement at x=${selfX} must not trigger`);
    }
  });

  await t.test("lateral pacing by an unprovoked enderman is not a charge", () => {
    const watch = createHostileApproachWatch(
      16,
      makeSnapshot(origin, [{
        id: "7", type: "hostile", name: "enderman", distance: 10, position: { x: 10.5, y: 64, z: 0.5 }, hostility: "unprovoked",
      }])
    )!;
    for (const z of [1.5, 2.5]) {
      const hit = watch.check(makeSnapshot(origin, [{
        id: "7", type: "hostile", name: "enderman", distance: 10, position: { x: 10.5, y: 64, z }, hostility: "unprovoked",
      }]));
      assert.equal(hit, null);
    }
  });
});

test("conditional neutral hostility reads only directly observed metadata", () => {
  const cases = [
    { label: "enderman with no metadata", entity: { name: "enderman" }, head: null, expected: null },
    { label: "screaming enderman", entity: { name: "enderman", metadata: Object.assign([], { 17: true, 18: false }) }, head: null, expected: "provoked" },
    { label: "staring enderman without pumpkin", entity: { name: "enderman", metadata: Object.assign([], { 17: false, 18: true }) }, head: null, expected: "provoked" },
    { label: "staring enderman with carved pumpkin", entity: { name: "enderman", metadata: Object.assign([], { 17: false, 18: true }) }, head: "carved_pumpkin", expected: "unprovoked" },
    { label: "calm enderman", entity: { name: "enderman", metadata: Object.assign([], { 17: false, 18: false }) }, head: null, expected: "unprovoked" },
    { label: "angry zombified piglin", entity: { name: "zombified_piglin", metadata: Object.assign([], { 15: 0x04 }) }, head: null, expected: "provoked" },
    { label: "calm zombified piglin", entity: { name: "zombified_piglin", metadata: Object.assign([], { 15: 0 }) }, head: null, expected: "unprovoked" },
    { label: "sparse 1.20.1 right-handed calm zombified piglin (slot 15 omitted, slot 9 health present)", entity: { name: "zombified_piglin", metadata: Object.assign([], { 9: 20 }) }, head: null, expected: "unprovoked" },
    { label: "sparse 1.20.1 calm zombified piglin with object metadata map", entity: { name: "zombified_piglin", metadata: { 9: 20 } }, head: null, expected: "unprovoked" },
    { label: "zombified piglin with empty object metadata stays unknown", entity: { name: "zombified_piglin", metadata: {} }, head: null, expected: null },
    { label: "sparse 1.20.1 calm enderman (slots 15/17/18 omitted, slot 9 health present)", entity: { name: "enderman", metadata: Object.assign([], { 9: 40 }) }, head: null, expected: "unprovoked" },
    { label: "sparse 1.20.1 staring enderman without pumpkin", entity: { name: "enderman", metadata: Object.assign([], { 9: 40, 18: true }) }, head: null, expected: "provoked" },
    { label: "sparse 1.20.1 provoked zombified piglin with slot 9 and slot 15=0x04", entity: { name: "zombified_piglin", metadata: Object.assign([], { 9: 20, 15: 0x04 }) }, head: null, expected: "provoked" },
    { label: "zombified piglin with empty metadata array stays unknown", entity: { name: "zombified_piglin", metadata: [] }, head: null, expected: null },
    { label: "zombified piglin with malformed non-numeric slot 15 stays unknown", entity: { name: "zombified_piglin", metadata: Object.assign([], { 9: 20, 15: "4" }) }, head: null, expected: null },
    { label: "zombified piglin without metadata", entity: { name: "zombified_piglin" }, head: null, expected: null },
    { label: "unconditional zombie", entity: { name: "zombie", metadata: Object.assign([], { 15: 0x04 }) }, head: null, expected: null },
  ] as const;
  for (const row of cases) {
    assert.equal(
      readConditionalNeutralHostility(row.entity, row.head),
      row.expected,
      row.label
    );
  }
});
