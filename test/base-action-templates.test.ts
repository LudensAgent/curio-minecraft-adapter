/**
 * E1: every B18 action Base template validates its closed input and dispatches
 * exactly one bounded action through the owner's action port.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  readContractDefinition,
  validateDataValue,
} from "@ludensagent/capabilities/validation/contracts";

import { createMinecraftBaseTemplates } from "../src/base/templates.ts";
import type { MinecraftActionResult } from "../src/actions/types.ts";
import { readJson } from "./fixtures/base-assets.ts";

const NOW = 1_700_000_000_000;

function receipt(actionType: MinecraftActionResult["actionType"]): MinecraftActionResult {
  return {
    actionId: `action:${actionType}`,
    actionType,
    status: "completed",
    acceptedAt: NOW,
    startedAt: NOW,
    returnedAt: NOW + 1,
    sourceEpoch: 1,
    environmentRevision: "env-1",
    worldIdentity: "world",
    worldGeneration: "gen-1",
    ownerId: "owner-1",
    dimension: "overworld",
    target: null,
    inputs: {},
    sdkOutcome: "returned",
    observedOutcome: "confirmed",
    stopReason: null,
    expectedEffects: [],
    observedEffects: [],
    effectsKnown: true,
    attribution: "exact_target_effect",
    beforeCaptureId: "cap-before",
    afterCaptureId: "cap-after",
    sourceEventIds: [],
    eventSequences: [],
    evidenceRefs: ["receipt:1"],
    resourceChanges: [],
    controlState: null,
    diagnostics: [],
    summary: `${actionType} completed`,
  };
}

function fakeActions(
  calls: Array<{ readonly method: string; readonly args: unknown }>
): Record<string, unknown> {
  const methods = [
    "mineCell",
    "placeCell",
    "moveStep",
    "look",
    "pressKeys",
    "walkWaypoints",
    "interact",
    "useItem",
    "useItemHold",
    "hitEntity",
    "equip",
    "dismount",
    "windowClick",
    "transfer",
    "toss",
    "merge",
    "furnace",
    "trade",
    "anvil",
    "enchant",
    "craft",
  ];
  return Object.fromEntries(
    methods.map((method) => [
      method,
      async (args: unknown) => {
        calls.push({ method, args });
        return receipt(method === "moveStep" ? "move_step" : "look");
      },
    ])
  );
}

function templateFor(
  bindingKey: string
): ReturnType<typeof createMinecraftBaseTemplates>[number] {
  const template = templates.find((entry) => entry.bindingKey === bindingKey);
  assert.ok(template, `missing template ${bindingKey}`);
  return template;
}

const calls: Array<{ readonly method: string; readonly args: unknown }> = [];
const templates = createMinecraftBaseTemplates({
  actions: fakeActions(calls) as never,
});

test("new action Base templates dispatch the exact supplied inputs", async () => {
  const cases: Array<{
    readonly binding: string;
    readonly method: string;
    readonly inputs: Record<string, unknown>;
  }> = [
    {
      binding: "minecraft-mineflayer/base/look",
      method: "look",
      inputs: { yaw: 0.5, pitch: 0.1 },
    },
    {
      binding: "minecraft-mineflayer/base/press_keys",
      method: "pressKeys",
      inputs: { keys: { forward: true }, durationMs: 100 },
    },
    {
      binding: "minecraft-mineflayer/base/walk_waypoints",
      method: "walkWaypoints",
      inputs: { waypoints: [{ x: 1, y: 65, z: 0 }], allowStepUp: true, allowStepDown: false },
    },
    {
      binding: "minecraft-mineflayer/base/step",
      method: "moveStep",
      inputs: { direction: "E", distance: 1, allowStepUp: true },
    },
    {
      binding: "minecraft-mineflayer/base/interact",
      method: "interact",
      inputs: {
        target: { kind: "block", position: { x: 1, y: 64, z: 2 } },
        emptyHand: true,
      },
    },
    {
      binding: "minecraft-mineflayer/base/use_item",
      method: "useItem",
      inputs: { item: "bread", target: { kind: "self" } },
    },
    {
      binding: "minecraft-mineflayer/base/use_item_hold",
      method: "useItemHold",
      inputs: { item: "bow", durationMs: 500 },
    },
    {
      binding: "minecraft-mineflayer/base/hit_entity",
      method: "hitEntity",
      inputs: { entityId: 7 },
    },
    {
      binding: "minecraft-mineflayer/base/equip",
      method: "equip",
      inputs: { item: "shield", destination: "off-hand" },
    },
    {
      binding: "minecraft-mineflayer/base/dismount",
      method: "dismount",
      inputs: {},
    },
    {
      binding: "minecraft-mineflayer/base/window_click",
      method: "windowClick",
      inputs: { slot: { namespace: "player", slot: 9 }, button: 0, mode: 0 },
    },
    {
      binding: "minecraft-mineflayer/base/transfer",
      method: "transfer",
      inputs: {
        source: { namespace: "player", slot: 9 },
        destination: { namespace: "window", slot: 0 },
        count: 2,
      },
    },
    {
      binding: "minecraft-mineflayer/base/toss",
      method: "toss",
      inputs: { slot: { namespace: "player", slot: 9 }, count: 1 },
    },
    {
      binding: "minecraft-mineflayer/base/merge",
      method: "merge",
      inputs: {
        sources: [{ namespace: "player", slot: 9 }],
        destination: { namespace: "player", slot: 10 },
        item: { name: "stone" },
      },
    },
    {
      binding: "minecraft-mineflayer/base/furnace",
      method: "furnace",
      inputs: {
        position: { x: 1, y: 64, z: 0 },
        expectedBlock: "furnace",
        steps: [{ kind: "take_output", destination: { namespace: "player", slot: 9 }, count: 1 }],
      },
    },
    {
      binding: "minecraft-mineflayer/base/trade",
      method: "trade",
      inputs: {
        entityId: 3,
        offerIndex: 0,
        times: 1,
        expectedOffer: { input: { name: "emerald" }, output: { name: "bread" } },
      },
    },
    {
      binding: "minecraft-mineflayer/base/anvil",
      method: "anvil",
      inputs: {
        position: { x: 1, y: 64, z: 0 },
        expectedBlock: "anvil",
        input: { namespace: "player", slot: 9 },
        destination: { namespace: "player", slot: 10 },
      },
    },
    {
      binding: "minecraft-mineflayer/base/enchant",
      method: "enchant",
      inputs: {
        position: { x: 1, y: 64, z: 0 },
        expectedBlock: "enchanting_table",
        item: { namespace: "player", slot: 9 },
        lapis: { namespace: "player", slot: 10 },
        option: 0,
        destination: { namespace: "player", slot: 11 },
      },
    },
    {
      binding: "minecraft-mineflayer/base/craft",
      method: "craft",
      inputs: {
        result: { name: "crafting_table" },
        executions: 1,
        destination: { namespace: "player", slot: 9 },
      },
    },
  ];

  for (const testCase of cases) {
    const before = calls.length;
    const template = templateFor(testCase.binding);
    assert.deepEqual(template.validateInputs?.(testCase.inputs), { ok: true });
    const outcome = await template.invoke({
      operationId: "op-1",
      inputs: testCase.inputs,
      reservedEffects: [],
    });
    assert.equal(calls.length, before + 1, testCase.binding);
    assert.equal(calls[before]!.method, testCase.method, testCase.binding);
    const output = "output" in outcome ? outcome.output : undefined;
    assert.equal(
      (output as { readonly status?: string }).status,
      "completed",
      testCase.binding
    );
    if (testCase.method === "moveStep" || testCase.method === "walkWaypoints") {
      assert.deepEqual(calls[before]!.args, testCase.inputs, testCase.binding);
    }
    if (testCase.method !== "moveStep") {
      assert.equal(typeof (output as { readonly summary?: string }).summary, "string", testCase.binding);
    }
  }
});

test("new action Base templates reject unknown fields before dispatch", () => {
  const bridgeTemplates = [
    ["minecraft-mineflayer/base/look", { yaw: 0, pitch: 0 }],
    ["minecraft-mineflayer/base/press_keys", { keys: { forward: true }, durationMs: 50 }],
    ["minecraft-mineflayer/base/hit_entity", { entityId: 1 }],
    ["minecraft-mineflayer/base/craft", { result: { name: "stick" }, executions: 1, destination: { namespace: "player", slot: 1 } }],
  ] as const;
  for (const [binding, valid] of bridgeTemplates) {
    const template = templateFor(binding);
    const result = template.validateInputs?.({
      ...valid,
      unexpected: true,
    });
    assert.equal(result?.ok, false, binding);
  }
});

test("action Base readers accept every optional field", async () => {
  const slot = { namespace: "player", slot: 9 };
  const position = { x: 1, y: 64, z: 2 };
  const cases: Array<[string, Record<string, unknown>]> = [
    ["minecraft-mineflayer/base/look", { yaw: 0, pitch: 0, timeoutMs: 100 }],
    [
      "minecraft-mineflayer/base/press_keys",
      {
        keys: {
          forward: true,
          back: false,
          left: false,
          right: false,
          jump: true,
          sprint: false,
          sneak: false,
        },
        durationMs: 100,
        timeoutMs: 200,
      },
    ],
    [
      "minecraft-mineflayer/base/walk_waypoints",
      { waypoints: [position], maxDurationMs: 200, timeoutMs: 300 },
    ],
    [
      "minecraft-mineflayer/base/interact",
      {
        target: {
          kind: "block",
          position,
          expectedBlock: "stone",
        },
        item: "bread",
        inventorySlot: 9,
        timeoutMs: 100,
      },
    ],
    [
      "minecraft-mineflayer/base/interact",
      {
        target: { kind: "entity", entityId: 3, expectedName: "cow" },
        emptyHand: true,
        inventorySlot: 9,
        timeoutMs: 100,
      },
    ],
    [
      "minecraft-mineflayer/base/use_item",
      {
        item: "bread",
        inventorySlot: 9,
        target: { kind: "block", position, expectedBlock: "dirt" },
        timeoutMs: 100,
      },
    ],
    [
      "minecraft-mineflayer/base/use_item_hold",
      { item: "bow", inventorySlot: 9, durationMs: 100, timeoutMs: 200 },
    ],
    [
      "minecraft-mineflayer/base/hit_entity",
      { entityId: 3, expectedName: "zombie", timeoutMs: 100 },
    ],
    [
      "minecraft-mineflayer/base/equip",
      { item: "shield", destination: "off-hand", inventorySlot: 9, timeoutMs: 100 },
    ],
    ["minecraft-mineflayer/base/dismount", { timeoutMs: 100 }],
    [
      "minecraft-mineflayer/base/window_click",
      {
        slot,
        button: 1,
        mode: 2,
        expectedItem: { name: "stone", count: 1 },
        timeoutMs: 100,
      },
    ],
    [
      "minecraft-mineflayer/base/transfer",
      {
        source: slot,
        destination: { namespace: "window", slot: 0 },
        count: 2,
        item: { name: "stone" },
        container: { position, expectedBlock: "chest" },
        cursorReturnSlot: slot,
        closeContainer: true,
        timeoutMs: 100,
      },
    ],
    [
      "minecraft-mineflayer/base/toss",
      { slot, count: 1, item: { name: "stone" }, timeoutMs: 100 },
    ],
    [
      "minecraft-mineflayer/base/merge",
      {
        sources: [slot],
        destination: { namespace: "player", slot: 10 },
        item: { name: "stone" },
        container: { position, expectedBlock: "chest" },
        closeContainer: true,
        timeoutMs: 100,
      },
    ],
    [
      "minecraft-mineflayer/base/furnace",
      {
        position,
        expectedBlock: "furnace",
        steps: [
          { kind: "put_input", source: slot, count: 1, item: { name: "iron_ore" } },
          { kind: "put_fuel", source: slot, count: 1, item: { name: "coal" } },
          {
            kind: "wait_output",
            item: { name: "iron_ingot" },
            count: 1,
            timeoutMs: 1_000,
          },
          { kind: "take_output", destination: slot, count: 1, item: { name: "iron_ingot" } },
          { kind: "take_input", destination: slot, count: 1, item: { name: "iron_ore" } },
          { kind: "take_fuel", destination: slot, count: 1, item: { name: "coal" } },
        ],
        closeContainer: true,
        timeoutMs: 1_000,
      },
    ],
    [
      "minecraft-mineflayer/base/trade",
      {
        entityId: 3,
        expectedName: "villager",
        offerIndex: 0,
        times: 1,
        expectedOffer: {
          input: { name: "emerald" },
          second: { name: "book" },
          output: { name: "book" },
          price: 3,
        },
        timeoutMs: 1_000,
      },
    ],
    [
      "minecraft-mineflayer/base/anvil",
      {
        position,
        expectedBlock: "anvil",
        input: slot,
        second: slot,
        rename: "Blade",
        destination: slot,
        expectedResult: { name: "iron_sword" },
        maxXpLevels: 5,
        timeoutMs: 1_000,
      },
    ],
    [
      "minecraft-mineflayer/base/anvil",
      {
        position,
        expectedBlock: "anvil",
        input: slot,
        second: slot,
        previewOnly: true,
      },
    ],
    [
      "minecraft-mineflayer/base/enchant",
      {
        position,
        expectedBlock: "enchanting_table",
        item: slot,
        lapis: slot,
        option: 1,
        destination: slot,
        expectedEnchantment: "sharpness",
        maxXpLevels: 5,
        timeoutMs: 1_000,
      },
    ],
    [
      "minecraft-mineflayer/base/enchant",
      {
        position,
        expectedBlock: "enchanting_table",
        item: slot,
        previewOnly: true,
      },
    ],
    [
      "minecraft-mineflayer/base/craft",
      {
        result: { name: "stick" },
        executions: 1,
        table: { position, expectedBlock: "crafting_table" },
        materials: [{ name: "planks" }],
        sourceSlots: [slot],
        destination: slot,
        recipeFingerprint: "recipe-1",
        closeContainer: true,
        timeoutMs: 1_000,
      },
    ],
  ];
  for (const [binding, inputs] of cases) {
    const template = templateFor(binding);
    assert.deepEqual(template.validateInputs?.(inputs), { ok: true }, binding);
    await template.invoke({
      operationId: `optional-${binding}`,
      inputs,
      reservedEffects: [],
    });
  }
});

test("action Base readers reject malformed values with a field label", () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["minecraft-mineflayer/base/look", { yaw: Number.NaN, pitch: 0 }, "inputs.yaw"],
    ["minecraft-mineflayer/base/press_keys", { keys: { forward: false }, durationMs: 50 }, "inputs.keys"],
    ["minecraft-mineflayer/base/walk_waypoints", { waypoints: [] }, "inputs.waypoints"],
    ["minecraft-mineflayer/base/interact", { target: { kind: "other" }, emptyHand: true }, "inputs.target.kind"],
    ["minecraft-mineflayer/base/interact", { target: { kind: "block", position: { x: 0, y: 0, z: 0 } } }, "inputs.item"],
    ["minecraft-mineflayer/base/use_item", { item: "bread", target: { kind: "other" } }, "inputs.target.kind"],
    ["minecraft-mineflayer/base/hit_entity", { entityId: "minecraft:entity:x" }, "inputs.entityId"],
    ["minecraft-mineflayer/base/equip", { item: "x", destination: "tail" }, "inputs.destination"],
    ["minecraft-mineflayer/base/window_click", { slot: { namespace: "player", slot: 1 }, button: 2, mode: 0 }, "inputs.button"],
    ["minecraft-mineflayer/base/transfer", { source: { namespace: "player", slot: 1 }, destination: { namespace: "player", slot: 2 }, count: 0 }, "inputs.count"],
    ["minecraft-mineflayer/base/furnace", { position: { x: 0, y: 0, z: 0 }, expectedBlock: "furnace", steps: [{ kind: "other" }] }, "inputs.steps[0].kind"],
    ["minecraft-mineflayer/base/trade", { entityId: 1, offerIndex: 0, times: 1, expectedOffer: {} }, "inputs.expectedOffer.input"],
    ["minecraft-mineflayer/base/enchant", { position: { x: 0, y: 0, z: 0 }, expectedBlock: "enchanting_table", item: { namespace: "player", slot: 36 } }, "inputs.lapis"],
    ["minecraft-mineflayer/base/anvil", { position: { x: 0, y: 0, z: 0 }, expectedBlock: "anvil", input: { namespace: "player", slot: 36 }, rename: "Blade" }, "inputs.destination"],
    ["minecraft-mineflayer/base/excavate", { direction: "E", mode: "tunnel", length: 0, authorization: { edit: true } }, "inputs.length"],
  ];
  for (const [binding, inputs, field] of cases) {
    const template = templateFor(binding);
    const result = template.validateInputs?.(inputs);
    assert.equal(result?.ok, false, binding);
    assert.match((result as { message: string }).message, new RegExp(`^${field.replace(/[.[\]]/g, "\\$&")}`));
  }
});


test("entity references and continuous waypoints are accepted", () => {
  const templates = createMinecraftBaseTemplates({ actions: {} as never });
  const hit = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/hit_entity"
  )!;
  for (const entityId of [42, "42", "minecraft:entity:42"]) {
    assert.deepEqual(
      hit.validateInputs?.({ entityId }),
      { ok: true },
      String(entityId)
    );
  }
  assert.equal(
    hit.validateInputs?.({ entityId: "minecraft:entity:x" })?.ok,
    false
  );

  const walk = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/walk_waypoints"
  )!;
  assert.deepEqual(
    walk.validateInputs?.({ waypoints: [{ x: 0.5, y: 64, z: -0.25 }] }),
    { ok: true },
    "continuous feet positions are accepted"
  );
});

test("action templates hide malformed effect declarations", () => {
  const look = templateFor("minecraft-mineflayer/base/look");
  assert.deepEqual(look.declareEffects?.({}), []);
});

test("action templates forward cancellation and project waypoint progress", async () => {
  let seen: AbortSignal | undefined;
  const templates = createMinecraftBaseTemplates({
    actions: {
      mineCell: async () => receipt("look"),
      placeCell: async () => receipt("look"),
      moveStep: async () => receipt("move_step"),
      look: async (request: { readonly signal?: AbortSignal }) => {
        seen = request.signal;
        return receipt("look");
      },
      walkWaypoints: async (request: { readonly signal?: AbortSignal }) => {
        seen = request.signal;
        return {
          ...receipt("look"),
          waypointProgress: { reached: 1, total: 2 },
        };
      },
    } as never,
  });
  const controller = new AbortController();
  const walk = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/walk_waypoints"
  )!;
  const walkOutcome = (await walk.invoke({
    operationId: "op-walk",
    inputs: { waypoints: [{ x: 1, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }] },
    reservedEffects: [],
    signal: controller.signal,
  })) as { output: Record<string, unknown> };
  assert.equal(seen, controller.signal);
  assert.equal(walkOutcome.output.reached, 1);
  assert.equal(walkOutcome.output.total, 2);

  const look = templateFor("minecraft-mineflayer/base/look");
  await look.invoke({
    operationId: "op-look",
    inputs: { yaw: 0, pitch: 0 },
    reservedEffects: [],
    signal: controller.signal,
  });
  assert.equal(seen, controller.signal);
});

test("move_step output carries bounded stop facts on a refusal", async () => {
  const facts = {
    feet: { x: 1, y: 64, z: 2 },
    ahead: { x: 1, y: 64, z: 1 },
    supportStatus: "observed",
    supportBlock: "air",
    headStatus: "observed",
    headBlock: "air",
  };
  const templates = createMinecraftBaseTemplates({
    actions: {
      mineCell: async () => receipt("look"),
      placeCell: async () => receipt("look"),
      moveStep: async () => ({
        ...receipt("move_step"),
        stopReason: "edge",
        observedEffects: [
          {
            kind: "move.stop_facts",
            target: "self",
            observed: facts,
            source: "readback",
            observedAt: 1,
          },
        ],
      }),
    } as never,
  });
  const step = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/step"
  )!;
  const outcome = (await step.invoke({
    operationId: "op-step",
    inputs: { direction: "N", distance: 1 },
    reservedEffects: [],
  })) as { output: Record<string, unknown> };
  assert.deepEqual(outcome.output.stopFacts, facts);
});

test("self position projection rejects a malformed observed record", async () => {
  const templates = createMinecraftBaseTemplates({
    actions: {
      mineCell: async () => receipt("look"),
      placeCell: async () => receipt("look"),
      moveStep: async () => receipt("move_step"),
      dismount: async () => ({
        ...receipt("look"),
        observedEffects: [
          {
            kind: "self.position",
            target: "self",
            observed: { end: { x: 1 } },
            source: "readback",
            observedAt: NOW,
          },
        ],
      }),
    } as never,
  });
  const dismount = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/dismount"
  )!;
  const outcome = (await dismount.invoke({
    operationId: "op-bad-position",
    inputs: {},
    reservedEffects: [],
  })) as { output: Record<string, unknown> };
  assert.equal("position" in outcome.output, false);
});

test("self position accepts direct x/y/z observations", async () => {
  const templates = createMinecraftBaseTemplates({
    actions: {
      mineCell: async () => receipt("look"),
      placeCell: async () => receipt("look"),
      moveStep: async () => receipt("move_step"),
      dismount: async () => ({
        ...receipt("look"),
        observedEffects: [
          {
            kind: "self.position",
            target: "self",
            observed: { x: 3, y: 65, z: 4 },
            source: "readback",
            observedAt: NOW,
          },
        ],
      }),
    } as never,
  });
  const dismount = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/dismount"
  )!;
  const outcome = (await dismount.invoke({
    operationId: "op-direct-position",
    inputs: {},
    reservedEffects: [],
  })) as { output: Record<string, unknown> };
  assert.deepEqual(outcome.output.position, { x: 3, y: 65, z: 4 });
});

test("item.use projects a spawned entity id and satisfies the output contract", async () => {
  const contract = readContractDefinition(
    await readJson(
      "assets/contracts/minecraft-java-1.20.1/use-item.output.contract.json"
    ),
    { id: "ludens.minecraft.java.contract.item.use.output", version: "1" }
  );
  const spawnedEffect = (observed: unknown) => ({
    kind: "entity.spawned",
    target: "42",
    observed,
    source: "readback" as const,
    observedAt: NOW,
  });
  const cases = [
    {
      label: "boat placement exposes the observed id",
      effects: [
        spawnedEffect({
          id: 42,
          name: "oak_boat",
          type: "object",
          position: { x: 2.5, y: 64, z: 0.5 },
        }),
      ],
      expected: 42,
    },
    { label: "non-spawning use omits the id", effects: [], expected: undefined },
    {
      label: "non-integer id is not projected",
      effects: [spawnedEffect({ id: 4.5 })],
      expected: undefined,
    },
    {
      label: "missing id is not projected",
      effects: [spawnedEffect({ name: "oak_boat" })],
      expected: undefined,
    },
  ] as const;

  for (const scenario of cases) {
    const templates = createMinecraftBaseTemplates({
      actions: {
        useItem: async () => ({
          ...receipt("use_item"),
          observedEffects: scenario.effects,
        }),
      } as never,
    });
    const template = templates.find(
      (entry) => entry.bindingKey === "minecraft-mineflayer/base/use_item"
    )!;
    const outcome = (await template.invoke({
      operationId: `op-use-item-${scenario.label}`,
      inputs: {
        item: "oak_boat",
        target: { kind: "block", position: { x: 2, y: 64, z: 0 } },
      },
      reservedEffects: [],
    })) as { output: Record<string, unknown> };
    assert.equal(
      Object.hasOwn(outcome.output, "spawnedEntityId"),
      scenario.expected !== undefined,
      scenario.label
    );
    if (scenario.expected !== undefined) {
      assert.equal(outcome.output.spawnedEntityId, scenario.expected, scenario.label);
    }
    validateDataValue(contract.output, outcome.output, scenario.label);
  }
});

test("furnace.operate template accepts item.count fallback and take_input/take_fuel steps", async () => {
  const position = { x: 1, y: 64, z: 2 };
  const cases = [
    {
      label: "put_input falls back to item.count when sibling count is omitted and strips fallback item.count",
      step: { kind: "put_input", item: { name: "kelp", count: 6 } },
      expected: { kind: "put_input", count: 6, item: { name: "kelp" } },
    },
    {
      label: "put_fuel falls back to item.count when sibling count is omitted and strips fallback item.count",
      step: { kind: "put_fuel", item: { name: "coal", count: 3 } },
      expected: { kind: "put_fuel", count: 3, item: { name: "coal" } },
    },
    {
      label: "explicit sibling count overrides item.count while preserving item.count constraint",
      step: { kind: "put_input", count: 2, item: { name: "raw_iron", count: 16 } },
      expected: { kind: "put_input", count: 2, item: { name: "raw_iron", count: 16 } },
    },
    {
      label: "take_input omits count and item for full-stack withdrawal",
      step: { kind: "take_input" },
      expected: { kind: "take_input" },
    },
    {
      label: "take_fuel accepts count, item, and destination",
      step: {
        kind: "take_fuel",
        count: 4,
        item: { name: "coal" },
        destination: { namespace: "player", slot: 36 },
      },
      expected: {
        kind: "take_fuel",
        count: 4,
        item: { name: "coal" },
        destination: { namespace: "player", slot: 36 },
      },
    },
  ] as const;

  for (const tc of cases) {
    let seen: unknown;
    const templates = createMinecraftBaseTemplates({
      actions: {
        furnace: async (req: unknown) => {
          seen = req;
          return receipt("furnace");
        },
      } as never,
    });
    const template = templates.find(
      (entry) => entry.bindingKey === "minecraft-mineflayer/base/furnace"
    )!;
    await template.invoke({
      operationId: `op-furnace-${tc.label}`,
      inputs: { position, steps: [tc.step] },
      reservedEffects: [],
    });
    assert.deepEqual(
      (seen as { steps: unknown[] }).steps,
      [tc.expected],
      tc.label
    );
  }

  const invalidCases = [
    {
      label: "put_input missing both sibling count and item.count",
      step: { kind: "put_input", item: { name: "kelp" } },
      pattern: /steps\[0\]\.count/,
    },
    {
      label: "put_fuel with item.count=0 and missing sibling count",
      step: { kind: "put_fuel", item: { name: "coal", count: 0 } },
      pattern: /steps\[0\]\.count/,
    },
  ] as const;

  const templates = createMinecraftBaseTemplates({
    actions: { furnace: async () => receipt("furnace") } as never,
  });
  const template = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/furnace"
  )!;
  for (const tc of invalidCases) {
    await assert.rejects(
      () =>
        template.invoke({
          operationId: `op-furnace-invalid-${tc.label}`,
          inputs: { position, steps: [tc.step] },
          reservedEffects: [],
        }),
      tc.pattern,
      tc.label
    );
  }
});

test("look Base template validates direction/target/yaw forms and projects observed pose", async () => {
  const seenCalls: Record<string, unknown>[] = [];
  const templates = createMinecraftBaseTemplates({
    actions: {
      look: async (request: Record<string, unknown>) => {
        seenCalls.push(request);
        return {
          ...receipt("look"),
          inputs: request,
          observedEffects: [
            {
              kind: "self.pose",
              target: "self",
              observed: { yaw: -Math.PI, pitch: -0.2 },
              observedAt: 1000,
              method: "readback",
            },
          ],
        };
      },
    } as never,
  });
  const look = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/look"
  )!;

  const validCases = [
    { label: "direction only", inputs: { direction: "S" }, expected: { direction: "S" } },
    { label: "direction with pitch", inputs: { direction: "SE", pitch: -0.2 }, expected: { direction: "SE", pitch: -0.2 } },
    { label: "target point", inputs: { target: { x: 132, y: -17, z: 206 } }, expected: { target: { x: 132, y: -17, z: 206 } } },
    { label: "yaw without pitch", inputs: { yaw: 0 }, expected: { yaw: 0 } },
  ] as const;

  for (const tc of validCases) {
    assert.equal(look.validateInputs?.(tc.inputs)?.ok, true, tc.label);
    seenCalls.length = 0;
    const outcome = await look.invoke({
      operationId: `op-look-${tc.label}`,
      inputs: tc.inputs,
      reservedEffects: [],
    });
    assert.deepEqual(seenCalls, [tc.expected], tc.label);
    assert.equal(outcome.output.yaw, -Math.PI, tc.label);
    assert.equal(outcome.output.pitch, -0.2, tc.label);
  }

  const invalidCases = [
    { label: "empty", inputs: {} },
    { label: "yaw + direction", inputs: { yaw: 0, direction: "S" } },
    { label: "direction + target", inputs: { direction: "S", target: { x: 1, y: 2, z: 3 } } },
    { label: "target + pitch", inputs: { target: { x: 1, y: 2, z: 3 }, pitch: 0 } },
    { label: "unknown direction", inputs: { direction: "NORTH" } },
  ] as const;

  for (const tc of invalidCases) {
    assert.equal(look.validateInputs?.(tc.inputs)?.ok, false, tc.label);
  }
});
