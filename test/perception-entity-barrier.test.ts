import assert from "node:assert/strict";
import test from "node:test";

import { readContractDefinition, validateDataValue } from "@ludensagent/capabilities/validation/contracts";

import { createMinecraftBaseTemplates } from "../src/base/index.ts";
import { isRecord } from "../src/base/input.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { findDirectPathBarrier } from "../src/perception/blocks.ts";
import { captureMinecraftSnapshot, type CaptureMinecraftSnapshotInput } from "../src/perception/snapshot.ts";
import { block, createActionAdapter, createActionTransport, startActionAdapter } from "./fixtures/action-owner.ts";
import { readJson } from "./fixtures/base-assets.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";

const PLAYER = { x: 98.5, y: 67, z: -250.3 };
const COW = { id: 42, name: "cow", type: "animal", position: { x: 96.5, y: 67, z: -250.4 } };
const FENCE = { block: "acacia_fence", label: "acacia_fence", position: { x: 97, y: 67, z: -251 } };

function capture(
  block: { name: string; getProperties?: () => { open: boolean } } | null,
  options?: CaptureMinecraftSnapshotInput["options"],
  botOverrides?: Partial<NonNullable<CaptureMinecraftSnapshotInput["bot"]>>,
) {
  return captureMinecraftSnapshot({
    bot: {
      entity: { position: PLAYER },
      entities: { [COW.id]: COW },
      blockAt: ({ x, y, z }) => x === 97 && y === 67 && z === -251 ? block : { name: "air" },
      ...botOverrides,
    },
    onlineState: "online",
    capturedAt: 1_700_000_000_000,
    captureId: "entity-barrier",
    snapshotSeq: 1,
    sourceId: "minecraft-mineflayer",
    sourceEpoch: 1,
    environmentRevision: "test",
    worldIdentity: "test",
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: 11,
    options: { ...options, includeNotableBlocks: false },
  });
}

test("direct path reports the first observed walk barrier", () => {
  const from = { x: 0.5, y: 67, z: 0.5 };
  const to = { x: 2.5, y: 67, z: 0.5 };
  const center = { x: 1, y: 67, z: 0 };
  const cases = [
    { name: "fence", block: "acacia_fence", expected: { block: "acacia_fence", label: "acacia_fence", position: center } },
    { name: "wall", block: "cobblestone_wall", expected: { block: "cobblestone_wall", label: "cobblestone_wall", position: center } },
    { name: "closed gate", block: "acacia_fence_gate", open: false, expected: { block: "acacia_fence_gate", label: "acacia_fence_gate(closed)", position: center, open: false } },
    { name: "gate with unknown state", block: "acacia_fence_gate", expected: { block: "acacia_fence_gate", label: "acacia_fence_gate", position: center } },
    { name: "open gate", block: "acacia_fence_gate", open: true, expected: null },
    { name: "closed door", block: "oak_door", open: "false", expected: { block: "oak_door", label: "oak_door(closed)", position: center, open: false } },
    { name: "open door", block: "oak_door", open: "true", expected: null },
    { name: "glass", block: "glass", expected: { block: "glass", label: "glass", position: center } },
    { name: "tinted glass", block: "tinted_glass", expected: { block: "tinted_glass", label: "tinted_glass", position: center } },
    { name: "stained glass", block: "red_stained_glass", expected: { block: "red_stained_glass", label: "red_stained_glass", position: center } },
    { name: "glass pane", block: "glass_pane", expected: { block: "glass_pane", label: "glass_pane", position: center } },
    { name: "stained glass pane", block: "red_stained_glass_pane", expected: { block: "red_stained_glass_pane", label: "red_stained_glass_pane", position: center } },
    { name: "iron bars", block: "iron_bars", expected: { block: "iron_bars", label: "iron_bars", position: center } },
    { name: "one-block step", block: "grass_block", expected: null },
    { name: "passable block above terrain", block: "grass_block", above: "oak_door", open: true, expected: null },
    { name: "two-block wall", block: "stone", above: "stone", expected: { block: "stone", label: "stone", position: center } },
    { name: "unloaded upper cell", block: "stone", above: null, expected: null },
    { name: "unloaded cell", block: null, expected: null },
    { name: "clear path", block: "air", expected: null },
    { name: "beyond default distance", block: "acacia_fence", to: { x: 16.6, y: 67, z: 0.5 }, expected: null },
    { name: "beyond custom distance", block: "acacia_fence", maxDistance: 1.9, expected: null },
    { name: "non-finite distance", block: "acacia_fence", to: { x: Infinity, y: 67, z: 0.5 }, expected: null },
  ];
  for (const row of cases) {
    const actual = findDirectPathBarrier(
      (x, y, z) => x !== 1 || z !== 0 ? "air" : y === 67 ? row.block : row.above === undefined ? "air" : row.above,
      from,
      row.to ?? to,
      () => row.open === undefined ? null : { open: row.open },
      row.maxDistance,
    );
    assert.deepEqual(actual, row.expected, row.name);
  }
});

test("direct path respects the start, end, and crossed cells of a bounded segment", () => {
  const from = { x: 0.5, y: 67, z: 0.5 };
  const to = { x: 2.5, y: 67, z: 0.5 };
  const cases = [
    { name: "skip starting fence", start: "acacia_fence", expected: null },
    { name: "skip starting gate with unknown state", start: "acacia_fence_gate", expected: null },
    { name: "skip starting open gate", start: "acacia_fence_gate", open: true, expected: null },
    { name: "check starting closed gate", start: "acacia_fence_gate", open: false, expected: { block: "acacia_fence_gate", label: "acacia_fence_gate(closed)", position: { x: 0, y: 67, z: 0 }, open: false } },
    { name: "check starting closed door in the same cell", start: "oak_door", open: false, to: from, expected: { block: "oak_door", label: "oak_door(closed)", position: { x: 0, y: 67, z: 0 }, open: false } },
    { name: "check the terminal cell", end: "oak_fence", expected: { block: "oak_fence", label: "oak_fence", position: { x: 2, y: 67, z: 0 } } },
    { name: "report the nearest barrier", middle: "iron_bars", end: "oak_fence", expected: { block: "iron_bars", label: "iron_bars", position: { x: 1, y: 67, z: 0 } } },
    { name: "ignore a corner-only contact", middle: "iron_bars", to: { x: 2.5, y: 67, z: 2.5 }, expected: null },
    { name: "include endpoint on a mixed-direction corner", to: { x: 1, y: 67, z: 0 }, endpointFence: true, expected: { block: "oak_fence", label: "oak_fence", position: { x: 1, y: 67, z: 0 } } },
    { name: "traverse vertical and northward crossings", to: { x: 0.5, y: 69, z: -2.5 }, elevatedFence: true, expected: { block: "oak_fence", label: "oak_fence", position: { x: 0, y: 68, z: -1 } } },
    { name: "stop at the step cap even with a larger range", to: { x: 80.5, y: 67, z: 0.5 }, maxDistance: 100, expected: null },
  ];
  for (const row of cases) {
    let reads = 0;
    const actual = findDirectPathBarrier((x, y, z) => {
      reads++;
      if (row.elevatedFence && x === 0 && y === 68 && z === -1) return "oak_fence";
      if (y !== 67 || z !== 0) return "air";
      if (x === 0) return row.start ?? "air";
      if (x === 1) return row.endpointFence ? "oak_fence" : row.middle ?? "air";
      if (x === 2) return row.end ?? "air";
      return x === 80 ? "oak_fence" : "air";
    }, from, row.to ?? to, row.open === undefined ? undefined : () => ({ open: row.open }), row.maxDistance);
    assert.deepEqual(actual, row.expected, row.name);
    assert.ok(reads <= 32, row.name);
  }
});

test("snapshot annotates a visible cow behind the pen fence without changing unobstructed summaries", () => {
  const cases = [
    { name: "cow behind a fence", block: { name: "acacia_fence" }, barrier: FENCE, tag: " [behind=acacia_fence@(97,67,-251)]" },
    { name: "cow behind a closed gate", block: { name: "acacia_fence_gate", getProperties: () => ({ open: false }) }, barrier: { block: "acacia_fence_gate", label: "acacia_fence_gate(closed)", position: { x: 97, y: 67, z: -251 }, open: false }, tag: " [behind=acacia_fence_gate(closed)@(97,67,-251)]" },
    { name: "open gate", block: { name: "acacia_fence_gate", getProperties: () => ({ open: true }) }, tag: "" },
    { name: "clear path", block: { name: "air" }, tag: "" },
    { name: "unloaded cell", block: null, tag: "" },
    { name: "current vehicle", block: { name: "acacia_fence" }, vehicle: COW, tag: "" },
  ];
  for (const { name, block, barrier, tag, vehicle } of cases) {
    const snapshot = capture(block, undefined, { vehicle });
    const fact = snapshot.observations.find(({ key }) => key === "entity.42.barrier");
    if (barrier === undefined) {
      assert.equal(fact, undefined, name);
    } else {
      assert.equal(fact?.status, "observed", name);
      assert.deepEqual(fact.subject, { kind: "entity", entityId: "42" }, name);
      assert.equal(fact.property.name, "entity.barrier", name);
      assert.equal(fact.origin, "local_sensor", name);
      assert.equal(fact.method, "bot.blockAt", name);
      assert.deepEqual(fact.value, { type: "json", schemaId: "minecraft.entity_barrier.v1", value: barrier }, name);
    }
    assert.deepEqual(snapshot.observations.find(({ key }) => key === "nearby.summary")?.value, {
      type: "string",
      value: `cow id=42 @(97,67,-250) 2.0m W${tag}`,
    }, name);
  }
  const distant = capture({ name: "acacia_fence" }, { radius: 32 }, {
    entities: { 42: { ...COW, position: { x: 81.5, y: 67, z: -250.4 } } },
  });
  assert.ok(distant.observations.some(({ key }) => key === "entity.42.position"));
  assert.ok(!distant.observations.some(({ key }) => key === "entity.42.barrier"));
  assert.deepEqual(distant.observations.find(({ key }) => key === "nearby.summary")?.value, {
    type: "string", value: "cow id=42 @(82,67,-250) 17.0m W",
  });
});

test("entity.observe returns barrier evidence and leaves the world untouched", () => {
  const cases = [
    { name: "fenced", block: { name: "acacia_fence" }, barrier: FENCE, tag: " [behind=acacia_fence@(97,67,-251)]" },
    { name: "closed gate", block: { name: "acacia_fence_gate", getProperties: () => ({ open: false }) }, barrier: { block: "acacia_fence_gate", label: "acacia_fence_gate(closed)", position: { x: 97, y: 67, z: -251 }, open: false }, tag: " [behind=acacia_fence_gate(closed)@(97,67,-251)]" },
    { name: "unobstructed", block: { name: "air" }, tag: "" },
  ];
  for (const { name, block, barrier, tag } of cases) {
    const body = createCapabilityBody({ position: PLAYER, heldItem: { name: "wheat", count: 1 } });
    const before = structuredClone(body.state);
    const capabilities = createMinecraftCapabilities({
      body: { ...body, captureSnapshot: (options) => capture(block, options) },
    });
    const result = capabilities.observeEntities({ filterType: "passive" });
    assert.equal(result.status, "completed", name);
    assert.equal(result.entities.length, 1, name);
    const { distance, ...entity } = result.entities[0];
    assert.ok(Math.abs(distance - 2.0025) < 0.00001, name);
    assert.deepEqual(entity, {
      entityId: 42,
      name: "cow",
      type: "passive",
      position: { x: 96.5, y: 67, z: -250.4 },
      ...(barrier === undefined ? {} : { barrier }),
    }, name);
    assert.ok(result.summary.endsWith(`[cow#42 2.0m @(96,67,-251)${tag}]`), result.summary);
    assert.deepEqual(result.actions, [], name);
    assert.deepEqual(body.calls, [], name);
    assert.deepEqual(body.travelRequests, [], name);
    assert.deepEqual(body.state, before, name);
  }
});

test("entity.observe omits malformed barrier observations", () => {
  const snapshot = capture({ name: "acacia_fence" });
  const cases = [
    { name: "null", value: null },
    { name: "array", value: [] },
    { name: "non-string block", value: { ...FENCE, block: 2 } },
    { name: "non-string label", value: { ...FENCE, label: null } },
    { name: "missing position", value: { block: "acacia_fence", label: "acacia_fence" } },
    { name: "fractional x", value: { ...FENCE, position: { x: 97.5, y: 67, z: -251 } } },
    { name: "fractional y", value: { ...FENCE, position: { x: 97, y: 67.5, z: -251 } } },
    { name: "fractional z", value: { ...FENCE, position: { x: 97, y: 67, z: -251.5 } } },
    { name: "non-boolean open", value: { ...FENCE, open: "false" } },
    { name: "other schema", schemaId: "minecraft.vec3.v1", value: FENCE },
  ];
  let supplied = 0;
  for (const { name, value, schemaId } of cases) {
    const body = createCapabilityBody();
    const capabilities = createMinecraftCapabilities({
      body: { ...body, captureSnapshot: () => ({
        ...snapshot,
        observations: snapshot.observations.map((fact) => {
          if (fact.key !== "entity.42.barrier") return fact;
          supplied++;
          return { ...fact, value: { type: "json", schemaId: schemaId ?? "minecraft.entity_barrier.v1", value } };
        }),
      }) },
    });
    const result = capabilities.observeEntities();
    assert.equal(result.entities.length, 1, name);
    assert.equal(Object.hasOwn(result.entities[0], "barrier"), false, name);
    assert.doesNotMatch(result.summary, /\[behind=/, name);
  }
  assert.equal(supplied, cases.length);
});

test("Base entity.observe reports a fence in summary and satisfies the frozen output contract", async (t) => {
  const transport = createActionTransport({
    position: PLAYER,
    entities: [{ ...COW, isValid: true }],
    blocks: [block("acacia_fence", { x: 97, y: 67, z: -251 })],
  });
  const adapter = createActionAdapter(transport);
  await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  const capabilities = createMinecraftCapabilities({ body: adapter });
  const template = createMinecraftBaseTemplates({
    actions: adapter.actions,
    capabilities: () => capabilities,
    environment: () => ({ ...adapter.readEnvironmentIdentity(), worldGeneration: "test" }),
  }).find((entry) => entry.bindingKey === "minecraft-mineflayer/base/entity_observe");
  assert.ok(template);

  const ref = { id: "ludens.minecraft.java.contract.entity.observe.output", version: "1" };
  const contract = readContractDefinition(
    await readJson("assets/contracts/minecraft-java-1.20.1/entity-observe.output.contract.json"),
    ref,
  );
  const { receipt, output } = await template.invoke({
    operationId: "observe-fenced-cow",
    inputs: { filterType: "passive" },
    reservedEffects: [],
  });
  assert.equal(receipt.status, "completed");
  assert.match(receipt.summary, /\[behind=acacia_fence@\(97,67,-251\)\]/);
  validateDataValue(contract.output, output, "output");
  assert.ok(isRecord(output));
  assert.equal(output.summary, receipt.summary);
  assert.ok(Array.isArray(output.entities));
  assert.equal(output.entities.length, 1);
  const cow = output.entities[0];
  assert.ok(isRecord(cow));
  assert.equal(cow.entityId, 42);
  assert.equal(Object.hasOwn(cow, "barrier"), false);
});
