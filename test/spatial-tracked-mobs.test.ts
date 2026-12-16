import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { entityViews } from "../src/capabilities/observe.ts";
import type { MinecraftCapabilitySpatialPort } from "../src/capabilities/types.ts";
import {
  captureMinecraftSnapshot,
  type MinecraftObservation,
  type MinecraftSnapshotScope,
} from "../src/perception/snapshot.ts";
import { createMinecraftSpatialMemory } from "../src/spatial/index.ts";
import { expandSpatialAnchorTokens } from "../src/spatial/semantics.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";
import {
  blockObservation,
  contextFor,
  createSpatialHarness,
  EPOCH,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";

const BASE_TIME = 1_700_000_000_000;

function selfPosObs(
  pos: { x: number; y: number; z: number },
  observedAt: number
): MinecraftObservation {
  return Object.freeze({
    key: "self.position",
    subject: { kind: "self" as const },
    property: { namespace: "minecraft" as const, name: "self.position" },
    status: "observed" as const,
    value: { type: "json" as const, schemaId: "minecraft.vec3.v1", value: pos },
    origin: "local_sensor" as const,
    observedAt,
    method: "fixture",
    evidenceRef: "self.position",
  });
}

function mobObservations(
  entityId: string,
  name: string,
  pos: { x: number; y: number; z: number },
  observedAt: number,
  uuid?: string
): MinecraftObservation[] {
  const base = (
    propertyName: "entity.name" | "entity.uuid" | "entity.position",
    value: MinecraftObservation["value"]
  ): MinecraftObservation => {
    const key = `entity.${entityId}.${propertyName.replace(/^entity\./, "")}`;
    return Object.freeze({
      key,
      subject: { kind: "entity" as const, entityId },
      property: { namespace: "minecraft" as const, name: propertyName },
      status: "observed" as const,
      value,
      origin: "local_sensor" as const,
      observedAt,
      method: "fixture",
      evidenceRef: key,
    });
  };
  return [
    base("entity.name", { type: "string", value: name }),
    ...(uuid === undefined ? [] : [base("entity.uuid", { type: "string", value: uuid })]),
    base("entity.position", {
      type: "json",
      schemaId: "minecraft.vec3.v1",
      value: pos,
    }),
  ];
}

function makeSnapshot(
  observations: readonly MinecraftObservation[],
  options: {
    dimension?: string;
    capturedAt?: number;
    scope?: Partial<MinecraftSnapshotScope>;
  } = {}
) {
  const snap = snapshotOf(observations, {
    ...(options.dimension === undefined ? {} : { dimension: options.dimension }),
    ...(options.capturedAt === undefined ? {} : { capturedAt: options.capturedAt }),
  });
  return Object.freeze({
    ...snap,
    scope: Object.freeze({
      ...snap.scope,
      radius: 16,
      maxEntities: 24,
      truncated: false,
      domains: Object.freeze(["environment", "self", "inventory", "entities", "blocks"] as const),
      ...options.scope,
    }),
  });
}

test("captureMinecraftSnapshot emits lowercase entity.uuid and entityViews parses it", () => {
  const rawUuid = "A1B2C3D4-E5F6-4789-ABCD-0123456789EF";
  const bot = {
    entity: {
      id: 1,
      position: { x: 0.5, y: 64, z: 0.5 },
      yaw: 0,
      pitch: 0,
      onGround: true,
    },
    entities: {
      1: { id: 1, type: "player", name: "bot", position: { x: 0.5, y: 64, z: 0.5 } },
      7: {
        id: 7,
        type: "mob",
        name: "sheep",
        uuid: rawUuid,
        position: { x: 4.5, y: 64, z: 0.5 },
      },
    },
    game: { dimension: "minecraft:overworld" },
    health: 20,
    food: 20,
    oxygenLevel: 20,
    inventory: { slots: [] },
    heldItem: null,
    blockAt: () => ({ name: "air" }),
  };
  const snapshot = captureMinecraftSnapshot({
    bot: bot as never,
    onlineState: "online",
    capturedAt: BASE_TIME,
    sourceId: "test",
    sourceEpoch: 1,
    environmentRevision: "rev-1",
    worldIdentity: "world-1",
    snapshotSeq: 1,
  });
  const uuidObs = snapshot.observations.find((o) => o.key === "entity.7.uuid");
  assert.equal(uuidObs?.status, "observed");
  assert.equal(uuidObs?.value?.type, "string");
  assert.equal(uuidObs?.value?.value, rawUuid.toLowerCase());
  const view = entityViews(snapshot).find((e) => e.entityId === "7");
  assert.equal(view?.uuid, rawUuid.toLowerCase());
});

test("tracks animals, villagers, and iron golems by UUID without TTL expiry, keeps empty overview clean, and answers bilingual queries", async (t) => {
  const harness = await createSpatialHarness();
  t.after(harness.dispose);
  await harness.memory.initialize();

  const t0 = BASE_TIME + 1_000;
  const report = await harness.memory.ingestSnapshot(
    makeSnapshot(
      [
        selfPosObs({ x: 0.5, y: 64, z: 0.5 }, t0),
        blockObservation({ x: 1, y: 64, z: 0 }, "crafting_table", { observedAt: t0 }),
        ...mobObservations("10", "sheep", { x: 5.2, y: 64, z: 2.7 }, t0, "uuid-sheep-1"),
        ...mobObservations("11", "villager", { x: 8.1, y: 64, z: -1.4 }, t0, "uuid-villager-1"),
        ...mobObservations("12", "iron_golem", { x: 9.0, y: 64, z: -2.0 }, t0, "uuid-golem-1"),
        // Non-whitelist hostile/aquatic and UUID-less mobs must be ignored.
        ...mobObservations("13", "zombie", { x: 6.0, y: 64, z: 0.0 }, t0, "uuid-zombie-1"),
        ...mobObservations("14", "cod", { x: 6.0, y: 62, z: 3.0 }, t0, "uuid-cod-1"),
        ...mobObservations("15", "cow", { x: 4.0, y: 64, z: 4.0 }, t0),
      ],
      { capturedAt: t0 }
    )
  );
  assert.equal(report.ok, true, JSON.stringify(report));

  // Summary counts stay clean (tracked mobs do not inflate stationsAndPlaces).
  assert.equal(harness.memory.readSummary("overworld").stationsAndPlaces, 1);
  assert.deepEqual(
    harness.memory.summarizeTrackedMobs("overworld").map((e) => `${e.label}:${e.count}`),
    ["iron_golem:1", "sheep:1", "villager:1"]
  );

  // Empty overview search does NOT mix tracked mobs into landmark anchors.
  const ctx = contextFor(harness.memory, "overworld");
  const overview = await harness.memory.searchAnchors({ scope: ctx.spatialScope }, ctx);
  assert.deepEqual(
    overview.anchors.map((a) => a.label),
    ["crafting_table"],
    "empty query must keep landmarks uncluttered by tracked mobs"
  );

  // Explicit bilingual queries recall matching species and overview groups.
  for (const [query, expected] of [
    ["sheep", ["sheep"]],
    ["绵羊", ["sheep"]],
    ["羊", ["sheep"]],
    ["villager", ["villager"]],
    ["村民", ["villager"]],
    ["iron_golem", ["iron_golem"]],
    ["铁傀儡", ["iron_golem"]],
    ["animals", ["iron_golem", "sheep", "villager"]],
    ["动物", ["iron_golem", "sheep", "villager"]],
  ] as const) {
    const res = await harness.memory.searchAnchors({ scope: ctx.spatialScope, query }, ctx);
    const labels = res.anchors.map((a) => a.label).sort();
    assert.deepEqual(labels, [...expected], `query=${query}`);
    for (const anchor of res.anchors) {
      assert.equal(anchor.observedAt, t0, `query=${query} preserves exact observedAt`);
      assert.match(anchor.note ?? "", /last-seen mobile entity/);
    }
  }

  // Negative alias guard: potato/piglin must not false-match horse/pig.
  assert.equal(expandSpatialAnchorTokens("马铃薯").includes("horse"), false);
  assert.equal(expandSpatialAnchorTokens("猪灵").includes("pig"), false);

  // Boolean connectors (OR / AND / NOT) must not survive as anchor tokens and false-match substrings like "ore".
  for (const [label, query, expectedTokens] of [
    ["OR between block names", "warped_nylium OR warped_stem", ["warped_nylium", "warped_stem"]],
    ["AND / NOT connectors", "chest AND barrel NOT coal_ore", ["chest", "barrel", "coal_ore"]],
    ["standalone OR yields no tokens", "OR", []],
  ] as const) {
    assert.deepEqual(expandSpatialAnchorTokens(query), [...expectedTokens], label);
  }
  const netherCtx = contextFor(harness.memory, "the_nether");
  await harness.memory.ingestSnapshot(
    makeSnapshot(
      [
        selfPosObs({ x: 0.5, y: 64, z: 0.5 }, t0),
        blockObservation("nether_quartz_ore", { x: 2, y: 64, z: 0 }, { observedAt: t0 }),
      ],
      { dimension: "the_nether", capturedAt: t0 }
    )
  );
  const orMiss = await harness.memory.searchAnchors(
    { scope: netherCtx.spatialScope, query: "warped_nylium OR warped_stem" },
    netherCtx
  );
  assert.equal(orMiss.anchors.length, 0, `OR must not match nether_quartz_ore: ${JSON.stringify(orMiss.anchors)}`);

  // querySpatial empty overview surfaces remembered mobs summary without polluting anchors.
  const body = createCapabilityBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const spatialOverview = await createMinecraftCapabilities({
    body,
    spatial: harness.memory,
    now: () => t0 + 180_000,
  }).querySpatial({});
  assert.equal(spatialOverview.status, "completed");
  assert.deepEqual(spatialOverview.anchors.map((a) => a.label), ["crafting_table"]);
  assert.match(spatialOverview.summary, /remembered mobs \(query by species\): iron_golem=1, sheep=1, villager=1/);

  // querySpatial explicit species query surfaces recency age and exact observedAt.
  const sheepQuery = await createMinecraftCapabilities({
    body,
    spatial: harness.memory,
    now: () => t0 + 180_000,
  }).querySpatial({ query: "羊" });
  assert.equal(sheepQuery.status, "completed");
  assert.equal(sheepQuery.anchors.length, 1);
  assert.deepEqual(sheepQuery.anchors[0]?.position, { x: 5, y: 64, z: 2 });
  assert.equal(sheepQuery.anchors[0]?.observedAt, t0);

  // Records persist across restart without TTL expiration (even 10 hours later).
  await harness.memory.close();
  const reopened = createMinecraftSpatialMemory({ ...harness.config, sourceEpoch: EPOCH + 1 });
  try {
    await reopened.initialize();
    const restoredCtx = contextFor(reopened, "overworld");
    const restored = await reopened.searchAnchors(
      { scope: restoredCtx.spatialScope, query: "animals" },
      restoredCtx
    );
    assert.equal(restored.anchors.length, 3);
    assert.equal(restored.anchors.every((a) => a.stale), true);
  } finally {
    await reopened.close();
  }
});

test("dirty-data hygiene: updates coordinates in place across reloads, cleans cross-dim and transformed mobs, and resurrects reappearing UUIDs", async (t) => {
  const harness = await createSpatialHarness();
  t.after(harness.dispose);
  await harness.memory.initialize();
  const ctx = contextFor(harness.memory, "overworld");

  // 1. Observe sheep (uuid-s1) and villager (uuid-v1) at t0.
  const t0 = BASE_TIME + 1_000;
  await harness.memory.ingestSnapshot(
    makeSnapshot(
      [
        selfPosObs({ x: 0.5, y: 64, z: 0.5 }, t0),
        ...mobObservations("20", "sheep", { x: 4.5, y: 64, z: 0.5 }, t0, "uuid-s1"),
        ...mobObservations("21", "villager", { x: 6.5, y: 64, z: 0.5 }, t0, "uuid-v1"),
      ],
      { capturedAt: t0 }
    )
  );

  // 2. Same sheep moves to (18, 64, -7) with a NEW entityId (e.g. after chunk reload) at the SAME timestamp t0.
  await harness.memory.ingestSnapshot(
    makeSnapshot(
      [
        selfPosObs({ x: 15.5, y: 64, z: -5.5 }, t0),
        ...mobObservations("99", "sheep", { x: 18.2, y: 64, z: -7.1 }, t0, "uuid-s1"),
      ],
      { capturedAt: t0 }
    )
  );
  const movedSheep = await harness.memory.searchAnchors({ scope: ctx.spatialScope, query: "sheep" }, ctx);
  assert.equal(movedSheep.anchors.length, 1, "moving sheep must update in place without leaving a duplicate");
  assert.deepEqual(movedSheep.anchors[0]?.coordinates, [18, 64, -8]);

  // 3. Villager transforms into zombie_villager (out of whitelist) with same UUID -> immediately removed!
  const t1 = t0 + 2_000;
  await harness.memory.ingestSnapshot(
    makeSnapshot(
      [
        selfPosObs({ x: 5.5, y: 64, z: 0.5 }, t1),
        ...mobObservations("21", "zombie_villager", { x: 6.5, y: 64, z: 0.5 }, t1, "uuid-v1"),
      ],
      { capturedAt: t1 }
    )
  );
  const villagersAfterTransform = await harness.memory.searchAnchors(
    { scope: ctx.spatialScope, query: "villager" },
    ctx
  );
  assert.equal(villagersAfterTransform.anchors.length, 0, "transformed villager must be removed immediately");

  // 4. Sheep enters Nether portal and is observed in the_nether with the same UUID -> overworld copy removed!
  const t2 = t1 + 2_000;
  await harness.memory.ingestSnapshot(
    makeSnapshot(
      [
        selfPosObs({ x: 2.5, y: 64, z: 2.5 }, t2),
        ...mobObservations("305", "sheep", { x: 3.5, y: 64, z: 2.5 }, t2, "uuid-s1"),
      ],
      { dimension: "the_nether", capturedAt: t2 }
    )
  );
  const overworldSheep = await harness.memory.searchAnchors({ scope: ctx.spatialScope, query: "sheep" }, ctx);
  assert.equal(overworldSheep.anchors.length, 0, "overworld record must be cleared when UUID appears in Nether");
  const netherCtx = contextFor(harness.memory, "the_nether");
  const netherSheep = await harness.memory.searchAnchors({ scope: netherCtx.spatialScope, query: "sheep" }, netherCtx);
  assert.equal(netherSheep.anchors.length, 1);
  assert.deepEqual(netherSheep.anchors[0]?.coordinates, [3, 64, 2]);

  // 5. Mark sheep gone, then observe same UUID again -> cleanly resurrected with fresh position!
  assert.equal(
    await harness.memory.markTrackedMobGone("the_nether", { uuid: "uuid-s1" }, t2 + 1_000),
    true
  );
  assert.equal(harness.memory.summarizeTrackedMobs("the_nether").length, 0);
  const t3 = t2 + 5_000;
  await harness.memory.ingestSnapshot(
    makeSnapshot(
      [
        selfPosObs({ x: 10.5, y: 64, z: 2.5 }, t3),
        ...mobObservations("310", "sheep", { x: 12.5, y: 64, z: 2.5 }, t3, "uuid-s1"),
      ],
      { dimension: "the_nether", capturedAt: t3 }
    )
  );
  const resurrected = await harness.memory.searchAnchors({ scope: netherCtx.spatialScope, query: "sheep" }, netherCtx);
  assert.equal(resurrected.anchors.length, 1);
  assert.deepEqual(resurrected.anchors[0]?.coordinates, [12, 64, 2]);
  assert.equal(resurrected.anchors[0]?.observedAt, t3);
});

test("visibility-verified removal respects walls, truncation, range, and 2-snapshot hysteresis", async (t) => {
  const harness = await createSpatialHarness();
  t.after(harness.dispose);
  await harness.memory.initialize();
  const ctx = contextFor(harness.memory, "overworld");

  const t0 = BASE_TIME + 1_000;
  // Record cow at (6, 64, 0) and a stone wall at (3, 65, 0) & (3, 64, 0).
  await harness.memory.ingestSnapshot(
    makeSnapshot(
      [
        selfPosObs({ x: 0.5, y: 64, z: 0.5 }, t0),
        blockObservation({ x: 3, y: 64, z: 0 }, "stone", { observedAt: t0 }),
        blockObservation({ x: 3, y: 65, z: 0 }, "stone", { observedAt: t0 }),
        ...mobObservations("40", "cow", { x: 6.5, y: 64, z: 0.5 }, t0, "uuid-cow-1"),
      ],
      { capturedAt: t0 }
    )
  );

  // Guard 1: Wall between eye (0.5, 65.62, 0.5) and cow (6.5, 64.9, 0.5) -> NEVER remove!
  for (let i = 1; i <= 3; i += 1) {
    await harness.memory.ingestSnapshot(
      makeSnapshot([selfPosObs({ x: 0.5, y: 64, z: 0.5 }, t0 + i * 1_000)], {
        capturedAt: t0 + i * 1_000,
      })
    );
  }
  assert.equal(harness.memory.summarizeTrackedMobs("overworld").length, 1, "occluded cow must not be removed");

  // Guard 2: Clear sightline from (5.5, 64, 3.5), but snapshot is truncated or missing entities domain -> NEVER remove!
  const tBlocked = t0 + 5_000;
  await harness.memory.ingestSnapshot(
    makeSnapshot([selfPosObs({ x: 5.5, y: 64, z: 3.5 }, tBlocked)], {
      capturedAt: tBlocked,
      scope: { truncated: true },
    })
  );
  await harness.memory.ingestSnapshot(
    makeSnapshot([selfPosObs({ x: 5.5, y: 64, z: 3.5 }, tBlocked + 1_000)], {
      capturedAt: tBlocked + 1_000,
      scope: { domains: ["self", "blocks"] },
    })
  );
  await harness.memory.ingestSnapshot(
    makeSnapshot([selfPosObs({ x: 5.5, y: 64, z: 3.5 }, tBlocked + 2_000)], {
      capturedAt: tBlocked + 2_000,
      scope: { radius: 4 },
    })
  );
  assert.equal(harness.memory.summarizeTrackedMobs("overworld").length, 1, "incomplete snapshots must not remove cow");

  // Guard 3: Out of reliable range (20m away) -> NEVER remove!
  await harness.memory.ingestSnapshot(
    makeSnapshot([selfPosObs({ x: 26.5, y: 64, z: 0.5 }, tBlocked + 3_000)], {
      capturedAt: tBlocked + 3_000,
    })
  );
  await harness.memory.ingestSnapshot(
    makeSnapshot([selfPosObs({ x: 26.5, y: 64, z: 0.5 }, tBlocked + 4_000)], {
      capturedAt: tBlocked + 4_000,
    })
  );
  assert.equal(harness.memory.summarizeTrackedMobs("overworld").length, 1, "distant cow must not be removed");

  // Guard 4: 2-snapshot hysteresis with clear sightline at (6.5, 64, 3.5).
  const tClear1 = tBlocked + 10_000;
  await harness.memory.ingestSnapshot(
    makeSnapshot([selfPosObs({ x: 6.5, y: 64, z: 3.5 }, tClear1)], { capturedAt: tClear1 })
  );
  // Same-timestamp duplicate snapshot must NOT count as the 2nd confirmation.
  await harness.memory.ingestSnapshot(
    makeSnapshot([selfPosObs({ x: 6.5, y: 64, z: 3.5 }, tClear1)], { capturedAt: tClear1 })
  );
  assert.equal(harness.memory.summarizeTrackedMobs("overworld").length, 1, "1 visible miss must not remove yet");

  // 2nd distinct-timestamp clear-sightline near-range snapshot confirms absence -> removed!
  const tClear2 = tClear1 + 1_000;
  await harness.memory.ingestSnapshot(
    makeSnapshot([selfPosObs({ x: 6.5, y: 64, z: 3.5 }, tClear2)], { capturedAt: tClear2 })
  );
  assert.equal(harness.memory.summarizeTrackedMobs("overworld").length, 0, "2nd visible miss removes cow");
  const afterGone = await harness.memory.searchAnchors({ scope: ctx.spatialScope, query: "cow" }, ctx);
  assert.equal(afterGone.anchors.length, 0);
});

test("entity.shoot immediately invokes markTrackedMobGone when killing a tracked mob", async () => {
  let arrows = 3;
  const removals: Array<{ dim: string; target: { uuid?: string; entityId?: string }; observedAt?: number }> = [];
  const body = createCapabilityBody({
    entities: [{ id: 8, type: "mob", name: "sheep", position: { x: 5.5, y: 64, z: 0.5 } }],
    slots: [{ slot: 36, name: "bow", count: 1 }, { slot: 9, name: "arrow", count: 3 }],
    use() {
      arrows -= 1;
      body.addItem("arrow", arrows, 9);
      if (arrows === 2) body.removeEntity(8);
      return "completed";
    },
  });
  const spatial: MinecraftCapabilitySpatialPort = {
    ingestSnapshot: async () => ({ ok: true }),
    markTrackedMobGone: async (dim, target, observedAt) => {
      removals.push({ dim, target, observedAt });
      return true;
    },
  };
  const result = await createMinecraftCapabilities({
    spatial,
    body: {
      ...body,
      captureSnapshot(options) {
        const snap = body.captureSnapshot(options);
        const withUuid = arrows > 2
          ? {
              ...snap,
              observations: Object.freeze([
                ...snap.observations,
                Object.freeze({
                  key: "entity.8.uuid",
                  subject: { kind: "entity" as const, entityId: "8" },
                  property: { namespace: "minecraft" as const, name: "entity.uuid" },
                  status: "observed" as const,
                  value: { type: "string" as const, value: "uuid-sheep-kill" },
                  origin: "local_sensor" as const,
                  observedAt: snap.capturedAt,
                  method: "fixture",
                  evidenceRef: "entity.8.uuid",
                }),
              ]),
            }
          : snap;
        return { ...withUuid, checkedEntityTracked: arrows !== 2 };
      },
    },
  }).shootEntity({
    delegationId: "sheep-shot",
    entityId: 8,
    expectedName: "sheep",
    weapon: { item: "bow" },
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.targetRemoved, true);
  assert.equal(removals.length, 1);
  assert.equal(removals[0]?.dim, "overworld");
  assert.deepEqual(removals[0]?.target, { uuid: "uuid-sheep-kill", entityId: "8" });
});

test("entity.engage invokes markTrackedMobGone on kill, entityId fallback removes active session mob, and unchanged cells refresh on heartbeat", async (t) => {
  const harness = await createSpatialHarness();
  t.after(harness.dispose);
  await harness.memory.initialize();
  const ctx = contextFor(harness.memory, "overworld");

  // 1. Same-cell observation within 15s skips unnecessary write; >= 15s heartbeat updates observedAt.
  const t0 = BASE_TIME + 1_000;
  await harness.memory.ingestSnapshot(
    makeSnapshot(
      [
        selfPosObs({ x: 0.5, y: 64, z: 0.5 }, t0),
        ...mobObservations("50", "pig", { x: 4.2, y: 64, z: 0.2 }, t0, "uuid-pig-1"),
      ],
      { capturedAt: t0 }
    )
  );
  await harness.memory.ingestSnapshot(
    makeSnapshot(
      [
        selfPosObs({ x: 0.5, y: 64, z: 0.5 }, t0 + 2_000),
        ...mobObservations("50", "pig", { x: 4.8, y: 64, z: 0.7 }, t0 + 2_000, "uuid-pig-1"),
      ],
      { capturedAt: t0 + 2_000 }
    )
  );
  let pigs = await harness.memory.searchAnchors({ scope: ctx.spatialScope, query: "pig" }, ctx);
  assert.equal(pigs.anchors[0]?.observedAt, t0, "same integer cell within 15s skips churn");

  await harness.memory.ingestSnapshot(
    makeSnapshot(
      [
        selfPosObs({ x: 0.5, y: 64, z: 0.5 }, t0 + 20_000),
        ...mobObservations("50", "pig", { x: 4.5, y: 64, z: 0.5 }, t0 + 20_000, "uuid-pig-1"),
      ],
      { capturedAt: t0 + 20_000 }
    )
  );
  pigs = await harness.memory.searchAnchors({ scope: ctx.spatialScope, query: "pig" }, ctx);
  assert.equal(pigs.anchors[0]?.observedAt, t0 + 20_000, "15s heartbeat refreshes observedAt");

  // 2. markTrackedMobGone supports active-session entityId fallback when uuid is omitted.
  assert.equal(
    await harness.memory.markTrackedMobGone("overworld", { entityId: "50" }, t0 + 21_000),
    true
  );
  assert.equal(harness.memory.summarizeTrackedMobs("overworld").length, 0);

  // 3. entity.engage immediately invokes markTrackedMobGone with uuid + entityId on confirmed kill.
  const engageRemovals: Array<{ dim: string; target: { uuid?: string; entityId?: string } }> = [];
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [{ id: 12, type: "mob", name: "sheep", position: { x: 2.0, y: 64, z: 0.5 } }],
  });
  let hitCount = 0;
  const baseHit = body.actions.hitEntity.bind(body.actions);
  body.actions.hitEntity = async (req) => {
    hitCount += 1;
    const receipt = await baseHit(req);
    body.removeEntity(12);
    return {
      ...receipt,
      observedEffects: Object.freeze([
        ...receipt.observedEffects,
        Object.freeze({
          kind: "entity.present" as const,
          target: "entity:12",
          observed: null,
          source: "readback" as const,
          observedAt: receipt.returnedAt,
        }),
      ]),
    };
  };
  const engageSpatial: MinecraftCapabilitySpatialPort = {
    ingestSnapshot: async () => ({ ok: true }),
    markTrackedMobGone: async (dim, target) => {
      engageRemovals.push({ dim, target });
      return true;
    },
  };
  const res = await createMinecraftCapabilities({
    spatial: engageSpatial,
    body: {
      ...body,
      captureSnapshot(options) {
        const snap = body.captureSnapshot(options);
        if (hitCount > 0) return snap;
        return {
          ...snap,
          observations: Object.freeze([
            ...snap.observations,
            Object.freeze({
              key: "entity.12.uuid",
              subject: { kind: "entity" as const, entityId: "12" },
              property: { namespace: "minecraft" as const, name: "entity.uuid" },
              status: "observed" as const,
              value: { type: "string" as const, value: "uuid-engage-sheep" },
              origin: "local_sensor" as const,
              observedAt: snap.capturedAt,
              method: "fixture",
              evidenceRef: "entity.12.uuid",
            }),
          ]),
        };
      },
    },
  }).engageEntity({
    delegationId: "engage-sheep-kill",
    entityId: 12,
    expectedName: "sheep",
  });
  assert.equal(res.status, "completed", res.summary);
  assert.equal(res.targetRemoved, true);
  assert.equal(engageRemovals.length, 1);
  assert.deepEqual(engageRemovals[0], {
    dim: "overworld",
    target: { uuid: "uuid-engage-sheep", entityId: "12" },
  });
});

test("entity.observe surfaces remembered tracked mobs outside live matches in summary while keeping entities[] strictly live", async () => {
  const trackedCounts = [
    { category: "place" as const, label: "pig", count: 4 },
    { category: "place" as const, label: "cow", count: 2 },
    { category: "place" as const, label: "villager", count: 2 },
    { category: "place" as const, label: "sheep", count: 1 },
    { category: "place" as const, label: "chicken", count: 1 },
    { category: "place" as const, label: "horse", count: 1 },
    { category: "place" as const, label: "wolf", count: 1 },
  ] as const;
  const spatial: MinecraftCapabilitySpatialPort = {
    ingestSnapshot: async () => ({ ok: true }),
    summarizeTrackedMobs: (dim) => (dim === "overworld" ? trackedCounts : []),
  };
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [
      { id: 10, type: "hostile", name: "zombie", position: { x: 5.5, y: 64, z: 0.5 } },
      { id: 11, type: "animal", name: "cow", position: { x: 3.5, y: 64, z: 0.5 } },
      { id: 12, type: "animal", name: "sheep", position: { x: 4.5, y: 64, z: 0.5 } },
    ],
  });
  const caps = createMinecraftCapabilities({ body, spatial });

  const cases = [
    {
      label: "passive scan subtracts live cow & sheep, keeps entities[] live, caps summary at 6 + overflow",
      request: { filterType: "passive" as const },
      expectedLiveNames: ["cow", "sheep"],
      expectedRemembered:
        "; remembered_mobs (spatial memory outside live matches; query coords via spatial.query): [pig=4, cow=1, villager=2, chicken=1, horse=1, wolf=1]",
    },
    {
      label: "nameContains=sheep omits remembered_mobs when the only remembered sheep is already live",
      request: { filterType: "passive" as const, nameContains: "sheep" },
      expectedLiveNames: ["sheep"],
      expectedRemembered: null,
    },
    {
      label: "nameContains=pig surfaces remembered pigs even when 0 pigs are live",
      request: { filterType: "passive" as const, nameContains: "pig" },
      expectedLiveNames: [],
      expectedRemembered:
        "; remembered_mobs (spatial memory outside live matches; query coords via spatial.query): [pig=4]",
    },
    {
      label: "overview alias nameContains=animals surfaces all remembered mobs outside live matches",
      request: { nameContains: "animals" },
      expectedLiveNames: [],
      expectedRemembered:
        "; remembered_mobs (spatial memory outside live matches; query coords via spatial.query): [pig=4, cow=2, villager=2, sheep=1, chicken=1, horse=1, +1 more]",
    },
    {
      label: "filterType=other with nameContains=villager surfaces remembered villagers",
      request: { filterType: "other" as const, nameContains: "villager" },
      expectedLiveNames: [],
      expectedRemembered:
        "; remembered_mobs (spatial memory outside live matches; query coords via spatial.query): [villager=2]",
    },
    {
      label: "filterType=other with non-tracked nameContains=boat omits remembered_mobs",
      request: { filterType: "other" as const, nameContains: "boat" },
      expectedLiveNames: [],
      expectedRemembered: null,
    },
    {
      label: "filterType=hostile never attaches remembered_mobs",
      request: { filterType: "hostile" as const },
      expectedLiveNames: ["zombie"],
      expectedRemembered: null,
    },
    {
      label: "filterType=item never attaches remembered_mobs",
      request: { filterType: "item" as const },
      expectedLiveNames: [],
      expectedRemembered: null,
    },
    {
      label: "filterType=all with live passive mobs omits remembered_mobs to stay concise",
      request: { filterType: "all" as const },
      expectedLiveNames: ["cow", "sheep", "zombie"],
      expectedRemembered: null,
    },
  ] as const;

  for (const tc of cases) {
    const res = caps.observeEntities(tc.request);
    assert.equal(res.status, "completed", tc.label);
    assert.deepEqual(
      res.entities.map((e) => e.name),
      tc.expectedLiveNames,
      `${tc.label}: entities[] must stay live-only`
    );
    if (tc.expectedRemembered === null) {
      assert.doesNotMatch(res.summary, /remembered_mobs/, `${tc.label}: ${res.summary}`);
    } else {
      assert.ok(
        res.summary.endsWith(tc.expectedRemembered),
        `${tc.label}: expected suffix ${tc.expectedRemembered}, got ${res.summary}`
      );
    }
  }

  // When filterType=all sees only hostile/non-passive live entities (0 live passive mobs), surface remembered_mobs.
  const hostileOnlyBody = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [{ id: 20, type: "hostile", name: "zombie", position: { x: 5.5, y: 64, z: 0.5 } }],
  });
  const hostileOnlyCaps = createMinecraftCapabilities({ body: hostileOnlyBody, spatial });
  const hostileOnlyAll = hostileOnlyCaps.observeEntities({ filterType: "all" });
  assert.deepEqual(hostileOnlyAll.entities.map((e) => e.name), ["zombie"]);
  assert.ok(
    hostileOnlyAll.summary.endsWith(
      "; remembered_mobs (spatial memory outside live matches; query coords via spatial.query): [pig=4, cow=2, villager=2, sheep=1, chicken=1, horse=1, +1 more]"
    ),
    hostileOnlyAll.summary
  );
});

test("searchAnchors filters to named mob species even when generic animal/mob words also appear in the query", async (t) => {
  const harness = await createSpatialHarness();
  t.after(harness.dispose);
  await harness.memory.initialize();
  const ctx = contextFor(harness.memory, "overworld");
  const t0 = BASE_TIME + 1_000;

  await harness.memory.ingestSnapshot(
    makeSnapshot(
      [
        selfPosObs({ x: 0.5, y: 64, z: 0.5 }, t0),
        ...mobObservations("101", "sheep", { x: 20.5, y: 64, z: 0.5 }, t0, "uuid-sheep-a"),
        ...mobObservations("102", "pig", { x: 30.5, y: 64, z: 0.5 }, t0, "uuid-pig-a"),
        ...mobObservations("103", "chicken", { x: 40.5, y: 64, z: 0.5 }, t0, "uuid-chicken-a"),
        ...mobObservations("104", "bee", { x: 5.5, y: 64, z: 0.5 }, t0, "uuid-bee-a"),
        ...mobObservations("105", "horse", { x: 8.5, y: 64, z: 0.5 }, t0, "uuid-horse-a"),
        ...mobObservations("106", "frog", { x: 10.5, y: 64, z: 0.5 }, t0, "uuid-frog-a"),
        ...mobObservations("107", "wolf", { x: 12.5, y: 64, z: 0.5 }, t0, "uuid-wolf-a"),
        ...mobObservations("108", "turtle", { x: 14.5, y: 64, z: 0.5 }, t0, "uuid-turtle-a"),
      ],
      { capturedAt: t0 }
    )
  );

  const cases = [
    {
      label: "explicit English species + Chinese overview word excludes unrelated mobs",
      query: "sheep pig cow chicken 动物 坐标",
      expectedLabels: ["sheep", "pig", "chicken"],
    },
    {
      label: "explicit English species + mob/animal word does not match tracked_mob note substring",
      query: "sheep pig mob animals",
      expectedLabels: ["sheep", "pig"],
    },
    {
      label: "pure Chinese overview query without named species returns all tracked mobs",
      query: "动物",
      expectedLabels: ["bee", "horse", "frog", "wolf", "turtle", "sheep", "pig", "chicken"],
    },
    {
      label: "pure English overview query without named species returns all tracked mobs",
      query: "passive animals",
      expectedLabels: ["bee", "horse", "frog", "wolf", "turtle", "sheep", "pig", "chicken"],
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const result = await harness.memory.searchAnchors(
        { scope: ctx.spatialScope, query: row.query, center: [0.5, 64, 0.5] },
        ctx
      );
      const labels = result.anchors.map((anchor) => anchor.label);
      assert.deepEqual(
        [...labels].sort(),
        [...row.expectedLabels].sort(),
        `${row.label}: got [${labels.join(", ")}]`
      );
    });
  }
});
