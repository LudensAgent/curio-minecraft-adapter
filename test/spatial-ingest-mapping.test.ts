import assert from "node:assert/strict";
import test from "node:test";

import {
  mapActionResult,
  mapContainerFact,
  mapSnapshotObservations,
  RejectionCollector,
  type SpatialMappingContext,
} from "../src/spatial/ingest.ts";
import {
  actionResult,
  ADAPTER_WORLD_IDENTITY,
  blockObservation,
  containerFact,
  EPOCH,
  GENERATION,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";

const BACKEND_WORLD = "minecraft:save-alpha@gen-1";

function context(): SpatialMappingContext {
  let sequence = 0;
  return {
    backendWorldId: BACKEND_WORLD,
    adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
    generation: GENERATION,
    sourceEpoch: EPOCH,
    sessionId: "session-a",
    nextSequence: () => {
      sequence += 1;
      return sequence;
    },
  };
}

test("observed snapshot blocks become cells; unknown and not-loaded samples become gaps", () => {
  const rejections = new RejectionCollector();
  const snapshot = snapshotOf([
    blockObservation({ x: 1, y: 64, z: 0 }, "stone"),
    blockObservation({ x: 2, y: 64, z: 0 }, "air"),
    blockObservation({ x: 3, y: 64, z: 0 }, null, { status: "unknown" }),
    blockObservation({ x: 4, y: 64, z: 0 }, null, {
      status: "not_loaded",
      key: "not-loaded",
    }),
  ]);
  const mapped = mapSnapshotObservations(snapshot, context(), rejections);
  assert.equal(mapped.ok, true);
  assert.equal(mapped.observations.length, 2);
  assert.deepEqual(
    mapped.observations.map((observation) => [
      observation.pos.x,
      observation.state.name,
      observation.stateComplete,
      observation.source,
    ]),
    [
      [1, "stone", false, "vision"],
      [2, "air", true, "vision"],
    ]
  );
  assert.equal(mapped.gaps.length, 2);
  assert.deepEqual(
    mapped.gaps.map((gap) => gap.reason),
    ["unknown", "unloaded"]
  );
  // Unknown cells are diagnostics, not rejections.
  assert.equal(rejections.total, 0);
});

test("snapshot scope, epoch and dimension gates reject the whole batch", () => {
  const cases = [
    {
      name: "world mismatch",
      snapshot: snapshotOf([blockObservation({ x: 0, y: 64, z: 0 }, "stone")], {
        worldIdentity: "another-world",
      }),
      detail: "worldIdentity",
    },
    {
      name: "stale epoch",
      snapshot: snapshotOf([blockObservation({ x: 0, y: 64, z: 0 }, "stone")], {
        sourceEpoch: EPOCH - 1,
      }),
      detail: "source epoch",
    },
    {
      name: "unknown dimension",
      snapshot: snapshotOf([blockObservation({ x: 0, y: 64, z: 0 }, "stone")], {
        dimension: "unknown",
      }),
      detail: "dimension",
    },
    {
      name: "offline",
      snapshot: snapshotOf([blockObservation({ x: 0, y: 64, z: 0 }, "stone")], {
        onlineState: "offline",
      }),
      detail: "not online",
    },
  ] as const;
  for (const entry of cases) {
    const rejections = new RejectionCollector();
    const mapped = mapSnapshotObservations(entry.snapshot, context(), rejections);
    assert.equal(mapped.ok, false, entry.name);
    assert.equal(mapped.observations.length, 0, entry.name);
    assert.match(rejections.list()[0]?.detail ?? "", new RegExp(entry.detail), entry.name);
  }
});

test("reported and inferred origins never become observed cells", () => {
  const rejections = new RejectionCollector();
  const snapshot = snapshotOf([
    blockObservation({ x: 1, y: 64, z: 0 }, "stone", { origin: "reported" }),
    blockObservation({ x: 2, y: 64, z: 0 }, "dirt", { origin: "inferred" }),
    blockObservation({ x: 3, y: 64, z: 0 }, "sand", { origin: "historical_map" }),
  ]);
  const mapped = mapSnapshotObservations(snapshot, context(), rejections);
  assert.equal(mapped.observations.length, 0);
  assert.equal(rejections.list()[0]?.code, "unsupported_origin");
  assert.equal(rejections.total, 3);
});

test("one position sampled twice yields one deterministic observation", () => {
  const first = blockObservation({ x: 1, y: 64, z: 0 }, "stone", {
    key: "view.target_block",
    observedAt: 1_700_000_000_010,
  });
  const second = blockObservation({ x: 1, y: 64, z: 0 }, "air", {
    key: "world.body_cell_block",
    origin: "local_sensor",
    observedAt: 1_700_000_000_000,
  });
  const mapped = mapSnapshotObservations(
    snapshotOf([first, second]),
    context(),
    new RejectionCollector()
  );
  assert.equal(mapped.observations.length, 1);
  assert.equal(mapped.observations[0]?.state.name, "stone");
  assert.equal(mapped.observations[0]?.source, "vision");
});

test("action readback uses the after sample and attributes only confirmed effects", () => {
  const rejections = new RejectionCollector();
  const mapped = mapActionResult(actionResult(), context(), rejections);
  assert.equal(mapped.ok, true);
  assert.equal(mapped.observations.length, 1);
  const [observation] = mapped.observations;
  assert.equal(observation?.state.name, "air");
  assert.equal(observation?.stateComplete, true);
  assert.equal(observation?.evidence, "confirmed_effect");
  assert.equal(observation?.source, "agent_action");
  assert.equal(observation?.actionId, "action-1");
  assert.equal(mapped.modified.length, 1);
  assert.deepEqual(mapped.modified[0]?.pos, { x: 1, y: 64, z: 0 });
  assert.equal(rejections.total, 0);
});

test("a durable B06 operation id is used only for a confirmed effect", () => {
  const confirmed = mapActionResult(
    actionResult(),
    context(),
    new RejectionCollector(),
    "operation-7"
  );
  assert.equal(confirmed.observations[0]?.actionId, "operation-7");
  assert.equal(confirmed.modified[0]?.actionId, "operation-7");

  const unconfirmed = mapActionResult(
    actionResult({ status: "unknown", observedOutcome: "unknown", attribution: "unknown" }),
    context(),
    new RejectionCollector(),
    "operation-7"
  );
  assert.equal(unconfirmed.observations[0]?.actionId, undefined);
});

test("unconfirmed action readback is a seen cell, never a confirmed effect", () => {
  const mapped = mapActionResult(
    actionResult({
      status: "partial",
      observedOutcome: "not_observed",
      attribution: "not_observed",
      effectsKnown: true,
    }),
    context(),
    new RejectionCollector()
  );
  assert.equal(mapped.observations.length, 1);
  assert.equal(mapped.observations[0]?.evidence, "seen");
  assert.equal(mapped.observations[0]?.source, "vision");
  assert.equal(mapped.observations[0]?.actionId, undefined);
  assert.equal(mapped.modified.length, 0);
});

test("stale-epoch action is rejected instead of writing an old cell", () => {
  const rejections = new RejectionCollector();
  const mapped = mapActionResult(
    actionResult({ sourceEpoch: EPOCH - 1 }),
    context(),
    rejections
  );
  assert.equal(mapped.ok, false);
  assert.equal(mapped.observations.length, 0);
  assert.equal(rejections.list()[0]?.code, "stale_epoch");
});

test("action evidence from another world or generation is rejected", () => {
  const worldRejections = new RejectionCollector();
  const world = mapActionResult(
    actionResult({ worldIdentity: "other-world" }),
    context(),
    worldRejections
  );
  assert.equal(world.ok, false);
  assert.equal(world.observations.length, 0);
  assert.equal(worldRejections.list()[0]?.code, "world_mismatch");

  const generationRejections = new RejectionCollector();
  const generation = mapActionResult(
    actionResult({ worldGeneration: "other-generation" }),
    context(),
    generationRejections
  );
  assert.equal(generation.ok, false);
  assert.equal(generation.observations.length, 0);
  assert.equal(generationRejections.list()[0]?.code, "generation_mismatch");
});

test("container mapping keeps the shell anchor and drops every slot", () => {
  const rejections = new RejectionCollector();
  const anchor = mapContainerFact(containerFact(), context(), rejections);
  assert.notEqual(anchor, null);
  assert.equal(anchor?.externalRef, "overworld:4,64,4");
  assert.equal(anchor?.id, "container:overworld:4,64,4");
  assert.equal(anchor?.gone, false);
  assert.deepEqual(anchor?.hostData, { blockName: "chest" });
  assert.equal("slots" in (anchor ?? {}), false);
  assert.equal("confirmedEmpty" in (anchor ?? {}), false);
  assert.equal(rejections.total, 0);
});

test("container mapping rejects another generation and stale epoch", () => {
  const staleRejections = new RejectionCollector();
  assert.equal(
    mapContainerFact(
      containerFact({ sourceEpoch: EPOCH - 1 }),
      context(),
      staleRejections
    ),
    null
  );
  assert.equal(staleRejections.list()[0]?.code, "stale_epoch");

  const generationRejections = new RejectionCollector();
  assert.equal(
    mapContainerFact(
      containerFact({ worldGeneration: "gen-2" }),
      context(),
      generationRejections
    ),
    null
  );
  assert.equal(generationRejections.list()[0]?.code, "generation_mismatch");
});

test("malformed block samples are diagnosed instead of being guessed", () => {
  const base = blockObservation({ x: 1, y: 64, z: 0 }, "stone");
  const samples = [
    { ...base, key: "fractional", subject: { kind: "block" as const, position: { x: 0.5, y: 64, z: 0 } } },
    { ...base, key: "no-time", observedAt: Number.NaN },
    { ...base, key: "no-value", value: undefined },
    {
      ...base,
      key: "wrong-schema",
      value: { type: "json" as const, schemaId: "other", value: { name: "stone" } },
    },
    {
      ...base,
      key: "wrong-position",
      value: {
        type: "json" as const,
        schemaId: "minecraft.block_hit.v1",
        value: { name: "stone", position: { x: 9, y: 9, z: 9 } },
      },
    },
    {
      ...base,
      key: "unnamed-json",
      value: {
        type: "json" as const,
        schemaId: "minecraft.block_hit.v1",
        value: { name: "", position: { x: 1, y: 64, z: 0 } },
      },
    },
  ];
  const mapped = mapSnapshotObservations(
    snapshotOf(samples),
    context(),
    new RejectionCollector()
  );
  assert.equal(mapped.observations.length, 0);
  assert.equal(mapped.ok, true);
});

test("same-time duplicates prefer a complete state, then current_view", () => {
  const incomplete = blockObservation({ x: 1, y: 64, z: 0 }, "stone", {
    key: "incomplete",
    origin: "local_sensor",
  });
  const complete = {
    ...blockObservation({ x: 1, y: 64, z: 0 }, "stone", { key: "complete" }),
    value: {
      type: "json" as const,
      schemaId: "minecraft.block_hit.v1",
      value: { name: "stone", position: { x: 1, y: 64, z: 0 } },
    },
  };
  const mapped = mapSnapshotObservations(
    snapshotOf([incomplete, complete]),
    context(),
    new RejectionCollector()
  );
  assert.equal(mapped.observations.length, 1);
  assert.equal(mapped.observations[0]?.stateComplete, false);
  assert.equal(mapped.observations[0]?.source, "vision");

  const sensor = blockObservation({ x: 2, y: 64, z: 0 }, "dirt", {
    key: "sensor",
    origin: "local_sensor",
  });
  const view = blockObservation({ x: 2, y: 64, z: 0 }, "grass_block", {
    key: "view",
    observedAt: sensor.observedAt,
  });
  const preferred = mapSnapshotObservations(
    snapshotOf([view, sensor]),
    context(),
    new RejectionCollector()
  );
  assert.equal(preferred.observations[0]?.state.name, "grass_block");
  assert.equal(preferred.observations[0]?.source, "vision");
});

test("action mapping rejects malformed readbacks and unrepresentable properties", () => {
  const malformed = mapActionResult(
    actionResult({
      observedEffects: [
        {
          kind: "block.identity",
          target: "not-a-cell",
          observed: { name: "stone" },
          source: "readback",
          observedAt: 1,
        },
      ],
    }),
    context(),
    new RejectionCollector()
  );
  assert.equal(malformed.observations.length, 0);

  const noName = mapActionResult(
    actionResult({
      observedEffects: [
        {
          kind: "block.identity",
          target: "1,64,0",
          observed: { properties: {} },
          source: "readback",
          observedAt: 1,
        },
      ],
    }),
    context(),
    new RejectionCollector()
  );
  assert.equal(noName.observations.length, 0);

  const oddProperties = mapActionResult(
    actionResult({
      observedEffects: [
        {
          kind: "block.identity",
          target: "1,64,0",
          observed: { name: "stone", properties: { nested: { a: 1 } } },
          source: "readback",
          observedAt: 2,
        },
      ],
    }),
    context(),
    new RejectionCollector()
  );
  assert.equal(oddProperties.observations.length, 1);
  assert.equal(oddProperties.observations[0]?.stateComplete, false);
  assert.deepEqual(oddProperties.observations[0]?.state.properties, {});

  const numericProperties = mapActionResult(
    actionResult({
      observedEffects: [
        {
          kind: "block.identity",
          target: "1,64,0",
          observed: { name: "stone", properties: { level: 2, lit: true } },
          source: "readback",
          observedAt: 3,
        },
      ],
    }),
    context(),
    new RejectionCollector()
  );
  assert.deepEqual(numericProperties.observations[0]?.state.properties, {
    level: "2",
    lit: "true",
  });

  const unknownDimension = mapActionResult(
    actionResult({ dimension: "unknown" }),
    context(),
    new RejectionCollector()
  );
  assert.equal(unknownDimension.ok, false);
  assert.equal(unknownDimension.observations.length, 0);
});

test("container mapping rejects malformed identity fields", () => {
  const cases = [
    containerFact({ worldIdentity: "elsewhere" }),
    containerFact({ dimension: "unknown" }),
    containerFact({ position: { x: 0.5, y: 64, z: 0 } }),
    containerFact({ blockName: "" }),
    containerFact({ observedAt: Number.NaN }),
    containerFact({ stale: true }),
  ];
  for (const fact of cases) {
    const rejections = new RejectionCollector();
    assert.equal(mapContainerFact(fact, context(), rejections), null);
    assert.ok(rejections.total >= 1);
  }
});

test("rejection tallies aggregate identical reasons and ignore zero counts", () => {
  const collector = new RejectionCollector();
  collector.add("malformed", "same", 0);
  collector.add("malformed", "same", 2);
  collector.add("malformed", "same", 3);
  collector.add("malformed", "different", 1);
  assert.equal(collector.total, 6);
  assert.deepEqual(
    collector.list().map((entry) => [entry.code, entry.detail, entry.count]),
    [
      ["malformed", "same", 5],
      ["malformed", "different", 1],
    ]
  );
});

test("string properties and non-numeric action targets are handled explicitly", () => {
  const withStringProperty = mapActionResult(
    actionResult({
      observedEffects: [
        {
          kind: "block.identity",
          target: "1,64,0",
          observed: { name: "oak_log", properties: { axis: "y" } },
          source: "readback",
          observedAt: 4,
        },
      ],
    }),
    context(),
    new RejectionCollector()
  );
  assert.deepEqual(withStringProperty.observations[0]?.state.properties, {
    axis: "y",
  });
  assert.equal(withStringProperty.observations[0]?.stateComplete, true);

  const badNumber = mapActionResult(
    actionResult({
      observedEffects: [
        {
          kind: "block.identity",
          target: "1,not-a-number,0",
          observed: { name: "stone" },
          source: "readback",
          observedAt: 5,
        },
      ],
    }),
    context(),
    new RejectionCollector()
  );
  assert.equal(badNumber.observations.length, 0);
});

test("non-block subjects, unsupported values and non-record properties are ignored", () => {
  const mapped = mapSnapshotObservations(
    snapshotOf([
      {
        key: "world.online",
        subject: { kind: "world" },
        property: { namespace: "minecraft" as const, name: "online" },
        status: "observed",
        value: { type: "boolean", value: true },
        origin: "current_view",
        observedAt: 1,
        method: "fixture",
        evidenceRef: "world.online",
      },
      {
        key: "number-value",
        subject: { kind: "block", position: { x: 1, y: 64, z: 0 } },
        property: { namespace: "minecraft" as const, name: "block" },
        status: "observed",
        value: { type: "number", value: 1 },
        origin: "current_view",
        observedAt: 1,
        method: "bot.blockAt",
        evidenceRef: "number-value",
      },
    ]),
    context(),
    new RejectionCollector()
  );
  assert.equal(mapped.observations.length, 0);

  const action = mapActionResult(
    actionResult({
      observedEffects: [
        {
          kind: "block.identity",
          target: "1,64,0",
          observed: { name: "stone", properties: "not-a-record" },
          source: "readback",
          observedAt: 6,
        },
        {
          kind: "block.identity",
          target: "2,64,0",
          observed: "not-a-record",
          source: "readback",
          observedAt: 6,
        },
        {
          kind: "block.identity",
          target: "3,64,0",
          observed: { name: "stone" },
          source: "readback",
          observedAt: Number.NaN,
        },
      ],
    }),
    context(),
    new RejectionCollector()
  );
  assert.equal(action.observations.length, 1);
  assert.deepEqual(action.observations[0]?.state.properties, {});

  const container = mapContainerFact(
    containerFact({ dimension: "" }),
    context(),
    new RejectionCollector()
  );
  assert.equal(container, null);
});
