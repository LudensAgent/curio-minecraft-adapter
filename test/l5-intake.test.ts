import assert from "node:assert/strict";
import test from "node:test";

import type { WorldIdentity } from "@ludensagent/cognitive-resources/world/identity";
import type { WorldObservationBatch } from "@ludensagent/cognitive-resources/world/observation";
import type {
  WorldIngestionResult,
  WorldIngestionStatus,
} from "@ludensagent/cognitive-resources/world/query";

import type {
  MinecraftObservation,
  MinecraftObservationSnapshot,
} from "../src/index.ts";
import { createAdapter, createTransport, start } from "./fixtures/fake-transport.ts";

const NOW = 1_700_000_000_000;
const WORLD: WorldIdentity = {
  worldId: "world-alpha",
  generation: "gen-1",
  gameId: "minecraft",
  edition: "java",
  adapterId: "minecraft-mineflayer",
};
const SCOPE = { type: "world", worldId: "world-alpha" } as const;

type InMemoryModule = typeof import("@ludensagent/cognitive-resources/world/in-memory");
type ProviderModule = typeof import("@ludensagent/cognitive-resources/world/provider");
type IntakeModule = typeof import("../examples/consumer/l5-observation-intake.ts");

let inMemory: InMemoryModule | null = null;
let worldProvider: ProviderModule | null = null;
let intake: IntakeModule | null = null;
try {
  inMemory = await import("@ludensagent/cognitive-resources/world/in-memory");
  worldProvider = await import("@ludensagent/cognitive-resources/world/provider");
  intake = await import("../examples/consumer/l5-observation-intake.ts");
} catch (error) {
  // The fixed contract artifacts are installed manually. Only a missing
  // artifact may skip the L5 evidence; a broken artifact must fail loudly.
  if ((error as { code?: string }).code !== "ERR_MODULE_NOT_FOUND") throw error;
}
const L5_AVAILABLE = inMemory !== null && worldProvider !== null && intake !== null;
const L5_SKIP = L5_AVAILABLE
  ? false
  : "cognitive-resources contract artifact is not installed";

function mapMinecraftSnapshotToBatches(
  ...args: Parameters<IntakeModule["mapMinecraftSnapshotToBatches"]>
): ReturnType<IntakeModule["mapMinecraftSnapshotToBatches"]> {
  if (intake === null) throw new Error("cognitive-resources contract artifact is not installed");
  return intake.mapMinecraftSnapshotToBatches(...args);
}

async function ingestMinecraftSnapshot(
  ...args: Parameters<IntakeModule["ingestMinecraftSnapshot"]>
): ReturnType<IntakeModule["ingestMinecraftSnapshot"]> {
  if (intake === null) throw new Error("cognitive-resources contract artifact is not installed");
  return intake.ingestMinecraftSnapshot(...args);
}

async function closeAdapter(
  adapter: ReturnType<typeof createAdapter>,
  transport: ReturnType<typeof createTransport>
): Promise<void> {
  const closing = adapter.shutdown();
  transport.bots[0]?.emit("end");
  await closing;
}

function providerWith(trustedSourceIds?: readonly string[]) {
  if (inMemory === null || worldProvider === null) {
    throw new Error("cognitive-resources contract artifact is not installed");
  }
  const store = inMemory.createInMemoryWorldStore({ providerId: "minecraft-world" });
  return worldProvider.createWorldModelProvider({
    store,
    ...(trustedSourceIds === undefined ? {} : { trustedSourceIds }),
  });
}

function observationKey(observation: {
  property: { namespace: string; name: string };
}): string {
  return `${observation.property.namespace}:${observation.property.name}`;
}

function bulkSnapshot(count: number): MinecraftObservationSnapshot {
  const observations: MinecraftObservation[] = [];
  for (let index = 0; index < count; index += 1) {
    observations.push({
      key: `bulk.${index}`,
      subject: { kind: "self" },
      property: { namespace: "minecraft", name: `bulk.${index}` },
      status: "observed",
      value: { type: "number", value: index },
      origin: "local_sensor",
      observedAt: NOW,
      method: "bulk",
      evidenceRef: `bulk.${index}`,
    });
  }
  return {
    captureId: "minecraft-mineflayer:bulk",
    snapshotSeq: 1,
    capturedAt: NOW,
    sourceId: "minecraft-mineflayer",
    sourceEpoch: 1,
    environmentRevision: "rev:1",
    worldIdentity: "127.0.0.1:25565",
    dimension: "overworld",
    onlineState: "online",
    scope: {
      radius: 16,
      maxEntities: 24,
      maxInventorySlots: 46,
      observations: observations.length,
      truncated: false,
      domains: ["environment", "self", "inventory", "entities", "blocks"],
    },
    completeness: "complete",
    observations,
  };
}

async function liveSnapshot(now: () => number) {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now });
  await start(adapter, transport);
  const bot = transport.bots[0];
  Object.assign(bot, {
    entity: {
      id: 1,
      position: { x: 12.5, y: 64, z: -3.25 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: true,
      eyeHeight: 1.62,
    },
    health: 20,
    food: 20,
    foodSaturation: 5,
    oxygenLevel: 20,
    isAlive: true,
    inventory: { slots: Array.from({ length: 46 }, () => null) },
    entities: {
      "7": {
        id: 7,
        name: "zombie",
        type: "hostile",
        position: { x: 14.5, y: 64, z: -1.25 },
      },
    },
    blockAt: (position: { x: number; y: number; z: number }) => ({
      name: "stone",
      position,
    }),
    blockAtCursor: () => ({ name: "oak_planks", position: { x: 12, y: 65, z: -5 } }),
    entityAtCursor: () => null,
  });
  const snapshot = adapter.captureSnapshot();
  return { adapter, transport, snapshot };
}

test("a live snapshot maps to L5 and is accepted with trusted provenance", { skip: L5_SKIP }, async () => {
  const { adapter, transport, snapshot } = await liveSnapshot(() => NOW);
  const provider = providerWith([snapshot.sourceId]);
  const observed = snapshot.observations.filter(
    (observation) => observation.status === "observed"
  );

  const report = await ingestMinecraftSnapshot(snapshot, {
    world: WORLD,
    factScope: SCOPE,
    provider,
    now: () => NOW + 1,
  });
  assert.equal(report.batches, 1);
  assert.equal(report.accepted, observed.length);
  assert.equal(report.rejected, 0);
  assert.equal(report.duplicate, 0);
  assert.equal(report.late, 0);

  const current = await provider.getCurrent({ world: WORLD }, { scope: SCOPE });
  assert.ok(current.items.length >= observed.length);
  const keys = current.items.map(observationKey);
  assert.ok(keys.includes("minecraft:self.position"));
  assert.ok(keys.includes("minecraft:self.health"));
  assert.ok(keys.includes("minecraft:entity.type"));

  const position = current.items.find(
    (item) => item.property.namespace === "minecraft" && item.property.name === "self.position"
  );
  assert.equal(position?.state.status, "known");
  assert.equal(
    position?.subject.kind === "object" ? position.subject.objectId : undefined,
    "minecraft:player",
    "the Agent's own facts use the discoverable player subject",
  );

  // Lexical discovery must reach the Agent's own facts by the avatar name.
  const playerQuery = await provider.getCurrent(
    { world: WORLD, text: "player" },
    { scope: SCOPE }
  );
  assert.ok(
    playerQuery.items.some(
      (item) =>
        item.property.namespace === "minecraft" &&
        item.property.name === "self.position"
    ),
    "a 'player' query reaches the avatar's own facts"
  );
  assert.deepEqual(
    position?.state.status === "known" ? position.state.value : undefined,
    {
      type: "json",
      schemaId: "minecraft.vec3.v1",
      value: { x: 12.5, y: 64, z: -3.25 },
    }
  );

  await closeAdapter(adapter, transport);
});

test("re-submitting the same snapshot is idempotent at the L5 boundary", { skip: L5_SKIP }, async () => {
  const { adapter, transport, snapshot } = await liveSnapshot(() => NOW);
  const provider = providerWith([snapshot.sourceId]);
  const config = {
    world: WORLD,
    factScope: SCOPE,
    provider,
    now: () => NOW + 1,
  };

  const first = await ingestMinecraftSnapshot(snapshot, config);
  const second = await ingestMinecraftSnapshot(snapshot, config);
  assert.equal(first.accepted, first.results.length);
  assert.equal(second.accepted, 0);
  assert.equal(second.duplicate, first.results.length);
  const current = await provider.getCurrent({ world: WORLD }, { scope: SCOPE });
  assert.equal(current.items.length, first.accepted);

  await closeAdapter(adapter, transport);
});

test("an untrusted source fails closed per item instead of being accepted", { skip: L5_SKIP }, async () => {
  const { adapter, transport, snapshot } = await liveSnapshot(() => NOW);
  const provider = providerWith([]);
  const report = await ingestMinecraftSnapshot(snapshot, {
    world: WORLD,
    factScope: SCOPE,
    provider,
    now: () => NOW + 1,
  });
  assert.equal(report.accepted, 0);
  assert.equal(report.rejected, report.results.length);
  assert.ok(report.results.every((result) => result.issue?.code !== undefined));

  await closeAdapter(adapter, transport);
});

test("an older capture of the same facts is reported late, not accepted", { skip: L5_SKIP }, async () => {
  let now = NOW;
  const first = await liveSnapshot(() => now);
  now = NOW + 1_000;
  const second = await liveSnapshot(() => now);
  // Both snapshots come from distinct owners but the same source identity.
  const provider = providerWith(["minecraft-mineflayer"]);
  const newer = await ingestMinecraftSnapshot(second.snapshot, {
    world: WORLD,
    factScope: SCOPE,
    provider,
    now: () => NOW + 2_000,
  });
  const older = await ingestMinecraftSnapshot(first.snapshot, {
    world: WORLD,
    factScope: SCOPE,
    provider,
    now: () => NOW + 2_001,
  });
  assert.equal(newer.accepted, newer.results.length);
  assert.equal(older.late, older.results.length);
  assert.equal(older.accepted, 0);

  for (const entry of [first, second]) {
    await closeAdapter(entry.adapter, entry.transport);
  }
});

test("batches stay under WORLD_BATCH_LIMITS and keep unknown facts out", { skip: L5_SKIP }, () => {
  const snapshot = bulkSnapshot(300);
  const batches = mapMinecraftSnapshotToBatches(snapshot, {
    world: WORLD,
    recordedAt: NOW,
  });
  assert.equal(batches.length, 2);
  assert.equal(batches[0]?.observations.length, 256);
  assert.equal(batches[1]?.observations.length, 44);
  assert.equal(
    new Set(batches.flatMap((batch) => batch.observations.map((item) => item.observationId))).size,
    300
  );

  const withUnknown: MinecraftObservationSnapshot = {
    ...snapshot,
    observations: [
      ...snapshot.observations.slice(0, 1),
      {
        key: "self.health",
        subject: { kind: "self" },
        property: { namespace: "minecraft", name: "self.health" },
        status: "unknown",
        origin: "reported",
        observedAt: NOW,
        method: "update_health",
        evidenceRef: "self.health",
      },
      {
        key: "self.food",
        subject: { kind: "self" },
        property: { namespace: "minecraft", name: "self.food" },
        status: "not_loaded",
        origin: "reported",
        observedAt: NOW,
        method: "update_health",
        evidenceRef: "self.food",
      },
      {
        key: "self.oxygen",
        subject: { kind: "self" },
        property: { namespace: "minecraft", name: "self.oxygen" },
        status: "stale",
        origin: "reported",
        observedAt: NOW,
        method: "bot.oxygenLevel",
        evidenceRef: "self.oxygen",
      },
    ],
  };
  const mapped = mapMinecraftSnapshotToBatches(withUnknown, {
    world: WORLD,
    recordedAt: NOW,
  });
  assert.equal(mapped[0]?.observations.length, 1);
  assert.equal(mapped[0]?.observations[0]?.kind, "assertion");
});

test("world identity mismatches fail closed before any ingest", { skip: L5_SKIP }, () => {
  const snapshot = bulkSnapshot(1);
  assert.throws(
    () =>
      mapMinecraftSnapshotToBatches(snapshot, {
        world: { ...WORLD, adapterId: "other-adapter" },
        recordedAt: NOW,
      }),
    /adapter/
  );
  assert.throws(
    () =>
      mapMinecraftSnapshotToBatches(snapshot, {
        world: { ...WORLD, worldId: "" },
        recordedAt: NOW,
      }),
    /worldId/
  );
  assert.throws(
    () =>
      mapMinecraftSnapshotToBatches(snapshot, {
        world: { ...WORLD, generation: undefined },
        recordedAt: NOW,
      }),
    /generation/
  );
  assert.throws(
    () =>
      mapMinecraftSnapshotToBatches(snapshot, {
        world: WORLD,
        recordedAt: NOW,
        evidenceProviderId: "",
      }),
    /evidenceProviderId/
  );
});

function observationFixture(
  index: number,
  overrides: Partial<MinecraftObservation> = {}
): MinecraftObservation {
  return {
    key: `fixture.${index}`,
    subject: { kind: "self" },
    property: { namespace: "minecraft", name: `fixture.${index}` },
    status: "observed",
    value: { type: "string", value: `value-${index}` },
    origin: "local_sensor",
    observedAt: NOW,
    method: "fixture",
    evidenceRef: `fixture.${index}`,
    ...overrides,
  };
}

test("origin and provenance mapping keeps direct, reported and rule-derived facts distinct", { skip: L5_SKIP }, () => {
  const snapshot: MinecraftObservationSnapshot = {
    ...bulkSnapshot(0),
    observations: [
      observationFixture(0, { origin: "current_view" }),
      observationFixture(1, { origin: "reported" }),
      observationFixture(2, {
        origin: "inferred",
        derivation: {
          ruleId: "minecraft.support-contact",
          ruleVersion: "1",
          inputRefs: ["fixture.2"],
        },
      }),
    ],
  };
  const batches = mapMinecraftSnapshotToBatches(snapshot, {
    world: WORLD,
    recordedAt: NOW,
    evidenceProviderId: "evidence-provider",
  });
  assert.deepEqual(
    batches[0]?.observations.map((observation) => [
      observation.origin,
      observation.source.kind,
      observation.evidenceRefs[0]?.source.providerId,
      observation.origin === "derived" ? observation.derivation?.ruleId : null,
      observation.evidenceRefs[0]?.relation,
    ]),
    [
      ["observed", "direct_observation", "evidence-provider", null, "observed_at"],
      ["reported", "adapter_report", "evidence-provider", null, "supports"],
      [
        "derived",
        "system_generated",
        "evidence-provider",
        "minecraft.support-contact",
        "derived_from",
      ],
    ]
  );

  const ruleDerived = observationFixture(3, { origin: "inferred" });
  assert.throws(
    () =>
      mapMinecraftSnapshotToBatches(
        { ...bulkSnapshot(0), observations: [ruleDerived] },
        { world: WORLD, recordedAt: NOW }
      ),
    /derivation/
  );
  assert.throws(
    () =>
      mapMinecraftSnapshotToBatches(
        {
          ...bulkSnapshot(0),
          observations: [observationFixture(4, { origin: "historical_map" })],
        },
        { world: WORLD, recordedAt: NOW }
      ),
    /historical_map/
  );
});

test("invalid intake time and oversized observation identity fail closed", { skip: L5_SKIP }, () => {
  const snapshot = bulkSnapshot(1);
  assert.throws(
    () =>
      mapMinecraftSnapshotToBatches(snapshot, {
        world: WORLD,
        recordedAt: Number.NaN,
      }),
    /recordedAt/
  );
  const longIds: MinecraftObservationSnapshot = {
    ...snapshot,
    captureId: "c".repeat(230),
    observations: [observationFixture(0, { evidenceRef: "e".repeat(30) })],
  };
  assert.throws(
    () => mapMinecraftSnapshotToBatches(longIds, { world: WORLD, recordedAt: NOW }),
    /observationId/
  );
});

test("serialized-size limits split batches and fail a single oversized fact", { skip: L5_SKIP }, () => {
  const large = (index: number): MinecraftObservation =>
    observationFixture(index, {
      value: { type: "string", value: "x".repeat(600_000) },
    });
  const split = mapMinecraftSnapshotToBatches(
    { ...bulkSnapshot(0), observations: [large(0), large(1)] },
    { world: WORLD, recordedAt: NOW }
  );
  assert.equal(split.length, 2);
  assert.equal(split[0]?.observations.length, 1);
  assert.equal(split[1]?.observations.length, 1);

  assert.throws(
    () =>
      mapMinecraftSnapshotToBatches(
        {
          ...bulkSnapshot(0),
          observations: [
            observationFixture(0, {
              value: { type: "string", value: "x".repeat(1_100_000) },
            }),
          ],
        },
        { world: WORLD, recordedAt: NOW }
      ),
    /serialized batch limit/
  );
  assert.throws(
    () =>
      mapMinecraftSnapshotToBatches(
        {
          ...bulkSnapshot(0),
          observations: [
            observationFixture(0),
            observationFixture(1, {
              value: { type: "string", value: "x".repeat(1_100_000) },
            }),
          ],
        },
        { world: WORLD, recordedAt: NOW }
      ),
    /serialized batch limit/
  );
});

test("intake counts mixed statuses, keeps acceptance time, and reports provider failure", { skip: L5_SKIP }, async () => {
  const snapshot = bulkSnapshot(300);
  const seen: WorldObservationBatch[] = [];
  let calls = 0;
  const statuses: readonly WorldIngestionStatus[] = [
    "accepted",
    "rejected",
    "duplicate",
    "late",
  ];
  const provider = {
    async ingest(batch: WorldObservationBatch): Promise<WorldIngestionResult> {
      calls += 1;
      seen.push(batch);
      if (calls === 2) throw new Error("provider down");
      return {
        revision: "r1",
        diagnostics: {
          completeness: "partial",
          failedProviderIds: [],
          notQueriedProviderIds: [],
          truncated: false,
          issues: [],
        },
        results: batch.observations.map((observation, index) => ({
          observationId: observation.observationId,
          status: statuses[Math.min(index, statuses.length - 1)]!,
        })),
      };
    },
  };

  const report = await ingestMinecraftSnapshot(snapshot, {
    world: WORLD,
    factScope: SCOPE,
    provider,
    now: () => NOW + 7,
  });
  assert.equal(report.batches, 2);
  assert.equal(report.accepted, 1);
  assert.equal(report.rejected, 1);
  assert.equal(report.duplicate, 1);
  assert.equal(report.late, 253);
  assert.equal(report.ok, false);
  assert.equal(report.failedBatches, 1);
  assert.match(report.errors[0] ?? "", /provider down/);
  assert.equal(seen[0]?.observations[0]?.recordedAt, NOW + 7);
  assert.equal(
    seen[0]?.observations[0]?.evidenceRefs[0]?.source.revision,
    snapshot.captureId
  );
});

test("intake defaults the acceptance clock, forwards cancellation, and stringifies failures", { skip: L5_SKIP }, async () => {
  const controller = new AbortController();
  const provider = {
    async ingest(
      batch: WorldObservationBatch,
      context: { scope: unknown; signal?: AbortSignal }
    ): Promise<WorldIngestionResult> {
      assert.equal(context.signal, controller.signal);
      assert.equal(typeof batch.observations[0]?.recordedAt, "number");
      throw "offline";
    },
  };
  const report = await ingestMinecraftSnapshot(bulkSnapshot(1), {
    world: WORLD,
    factScope: SCOPE,
    provider,
    signal: controller.signal,
  });
  assert.equal(report.ok, false);
  assert.equal(report.failedBatches, 1);
  assert.deepEqual(report.errors, ["offline"]);

  await assert.rejects(
    ingestMinecraftSnapshot(bulkSnapshot(1), {
      world: WORLD,
      factScope: SCOPE,
      provider,
      now: () => Number.NaN,
    }),
    /acceptance clock/
  );
});
