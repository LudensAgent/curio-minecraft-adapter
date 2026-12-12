/**
 * E1: navigation and capability Base templates delegate the exact caller
 * request, project a capability receipt and reject a missing owner seam.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  readContractDefinition,
  validateDataValue,
} from "@ludensagent/capabilities/validation/contracts";

import { createMinecraftBaseTemplates } from "../src/base/templates.ts";
import { readBaseAssets } from "./fixtures/base-assets.ts";
import {
  capabilityActionStatus,
  capabilityReceipt,
  unavailableReceipt,
} from "../src/base/capability-receipt.ts";

const NOW = 1_700_000_000_000;
const ENVIRONMENT = {
  worldIdentity: "world",
  worldGeneration: "gen-1",
  dimension: "overworld",
  sourceEpoch: 3,
  environmentRevision: "env-3",
  ownerId: "owner-1",
};

test("block.plant reserves the effective number of edits and delegates that count and all planting constraints", async () => {
  const soil = { x: 68, y: 64, z: -234 };
  const planted = { x: 68, y: 65, z: -234 };
  const calls: unknown[] = [];
  const [template] = createMinecraftBaseTemplates({
    actions: {} as never,
    capabilities: () => ({ async plant(request: unknown) {
      calls.push(request);
      return { ...capabilityResult(), item: "wheat_seeds", requestedCount: 1, plantedCount: 1,
        plantedCells: [planted], usedSupportCells: [soil], consumedCount: 1 };
    } }) as never,
    environment: () => ENVIRONMENT,
  }).filter(entry => entry.bindingKey === "minecraft-mineflayer/base/plant");
  assert.ok(template);
  for (const [inputs, amount] of [
    [{ item: "carrot" }, 1],
    [{ item: "oak_sapling", count: 6, maxRadius: 12, minSpacing: 4 }, 6],
    [{ item: "carrot", positions: [soil, planted] }, 2],
    [{ item: "carrot", positions: [soil, planted], count: 1 }, 1],
  ] as const) assert.deepEqual(template.declareEffects?.(inputs), [{ effectKey: "block:edit", amount }]);
  const inputs = { item: "wheat_seeds", positions: [soil], minSpacing: 2, maxRadius: 8, inventorySlot: 10, stopOnHostileDistance: 6 };
  const signal = new AbortController().signal;
  const result = await template.invoke({ operationId: "plant", inputs, signal, reservedEffects: [] });
  assert.deepEqual(calls, [{ ...inputs, count: 1, authorization: { edit: true, maxActions: 4 }, signal }]);
  assert.partialDeepStrictEqual(result, { output: { plantedCells: [planted], usedSupportCells: [soil], consumedCount: 1 } });
});

function capabilityResult(overrides: Record<string, unknown> = {}) {
  return {
    status: "completed",
    stopReason: null,
    summary: "done",
    startedAt: NOW,
    returnedAt: NOW + 1,
    scope: {
      worldIdentity: "world",
      worldGeneration: "gen-1",
      dimension: "overworld",
      sourceEpoch: 3,
      environmentRevision: "env-3",
      ownerId: "owner-1",
    },
    beforeCaptureId: "cap-before",
    afterCaptureId: "cap-after",
    actions: [],
    diagnostics: [],
    ...overrides,
  };
}

test("capability status maps to the receipt status without inventing success", () => {
  const cases: Array<[string, string]> = [
    ["completed", "completed"],
    ["ARRIVED", "completed"],
    ["EXPLORED", "completed"],
    ["partial", "partial"],
    ["STOPPED", "partial"],
    ["cancelled", "cancelled"],
    ["CANCELLED", "cancelled"],
    ["unknown", "unknown"],
    ["INSUFFICIENT_EVIDENCE", "rejected"],
    ["blocked", "rejected"],
    ["unavailable", "rejected"],
    ["NO_PATH", "rejected"],
    ["TIMEOUT", "failed"],
    ["BUDGET_EXHAUSTED", "failed"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(capabilityActionStatus(input), expected, input);
  }
  assert.equal(capabilityActionStatus("STOPPED", { stopReason: "distance_met" }), "completed");
  assert.equal(capabilityActionStatus("STOPPED", { stopReason: "lateral_drift" }), "partial");

  const distanceMetReceipt = capabilityReceipt({
    operationId: "op-distance-met",
    result: capabilityResult({ status: "STOPPED", stopReason: "distance_met" }),
    environment: ENVIRONMENT,
    now: NOW,
    inputs: {},
    reservedEffects: [],
  });
  assert.equal(distanceMetReceipt.status, "completed");
  assert.equal(distanceMetReceipt.observedOutcome, "confirmed");

  const receipt = capabilityReceipt({
    operationId: "op-1",
    result: capabilityResult({ status: "ARRIVED", actions: [{ actionId: "a-1", status: "completed" }] }),
    environment: ENVIRONMENT,
    now: NOW,
    inputs: {},
    reservedEffects: [],
  });
  assert.equal(receipt.actionType, "capability");
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.observedOutcome, "confirmed");
  assert.equal(receipt.startedAt, NOW);
  assert.deepEqual(receipt.evidenceRefs, [
    "capability:op-1",
    "before:cap-before",
    "after:cap-after",
    "action:a-1",
  ]);
  assert.deepEqual(receipt.expectedEffects, []);
  assert.equal(receipt.attribution, "not_observed");

  const unavailable = unavailableReceipt({
    operationId: "op-2",
    environment: ENVIRONMENT,
    now: NOW,
    reason: "seam missing",
  });
  assert.equal(unavailable.status, "rejected");
  assert.equal(unavailable.acceptedAt, null);
  assert.equal(unavailable.startedAt, null);
  assert.equal(unavailable.sdkOutcome, "not_invoked");

  const boundaryCases = [
    {
      label: "insufficient evidence with no dispatched actions is rejected with known effects",
      result: capabilityResult({
        status: "INSUFFICIENT_EVIDENCE",
        stopReason: "unknown_boundary",
        actions: [],
        displacementUnknown: false,
      }),
      expectedStatus: "rejected",
      expectedEffectsKnown: true,
      expectedStarted: false,
    },
    {
      label: "insufficient evidence after measured partial movement is partial with known effects",
      result: capabilityResult({
        status: "INSUFFICIENT_EVIDENCE",
        stopReason: "unknown_boundary",
        actions: [{ actionId: "a-step", status: "completed" }],
        displacementUnknown: false,
      }),
      expectedStatus: "partial",
      expectedEffectsKnown: true,
      expectedStarted: true,
    },
    {
      label: "unmeasured post-dispatch displacement stays unknown with effectsKnown false",
      result: capabilityResult({
        status: "BLOCKED",
        stopReason: "post_measure_unavailable",
        actions: [{ actionId: "a-step", status: "unknown" }],
        displacementUnknown: true,
      }),
      expectedStatus: "unknown",
      expectedEffectsKnown: false,
      expectedStarted: true,
    },
  ] as const;
  for (const entry of boundaryCases) {
    const mapped = capabilityReceipt({
      operationId: "op-boundary",
      result: entry.result,
      environment: ENVIRONMENT,
      now: NOW,
      inputs: {},
      reservedEffects: [],
    });
    assert.equal(mapped.status, entry.expectedStatus, entry.label);
    assert.equal(mapped.effectsKnown, entry.expectedEffectsKnown, entry.label);
    assert.equal(mapped.startedAt !== null, entry.expectedStarted, entry.label);
  }
});

test("navigation templates delegate the exact target and project progress", async (t) => {
  const travels: unknown[] = [];
  const explores: unknown[] = [];
  const templates = createMinecraftBaseTemplates({
    actions: {} as never,
    navigation: () => ({
      async travelTo(request: unknown) {
        travels.push(request);
        return capabilityResult({
          status: "ARRIVED",
          lastPosition: { x: 10, y: 64, z: 2 },
          progress: {
            travelledDistance: 12,
            remainingDistance: 0,
          },
          segments: [{}, {}],
        });
      },
      async exploreToward(request: unknown) {
        explores.push(request);
        return capabilityResult({
          status: "EXPLORED",
          lastPosition: { x: 5, y: 64, z: 0 },
          progress: {
            along: 5,
            lateral: 0.2,
            changedCells: 9,
            frontierProbes: 1,
          },
        });
      },
    }) as never,
    environment: () => ENVIRONMENT,
    now: () => NOW,
  });

  const travel = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/travel_to"
  )!;
  const travelOutcome = (await travel.invoke({
    operationId: "op-travel",
    inputs: {
      target: { kind: "feet", position: { x: 10, y: 64, z: 2 } },
      arrival: { kind: "near", radius: 1 },
    },
    reservedEffects: [],
  })) as { output: Record<string, unknown>; receipt: { actionType: string } };
  assert.equal((travels[0] as { delegationId: string }).delegationId, "op-travel");
  assert.deepEqual((travels[0] as { target: unknown }).target, {
    kind: "feet",
    position: { x: 10, y: 64, z: 2 },
  });
  assert.equal(travelOutcome.receipt.actionType, "capability");
  assert.equal(travelOutcome.output.status, "completed");
  assert.deepEqual(travelOutcome.output.position, { x: 10, y: 64, z: 2 });
  assert.equal(travelOutcome.output.travelledDistance, 12);
  assert.equal(travelOutcome.output.segmentCount, 2);

  const explore = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/explore_toward"
  )!;
  const exploreOutcome = (await explore.invoke({
    operationId: "op-explore",
    inputs: { direction: "E", distance: 8, maxLateral: 2 },
    reservedEffects: [],
  })) as { output: Record<string, unknown> };
  assert.equal((explores[0] as { direction: string }).direction, "E");
  assert.equal(exploreOutcome.output.along, 5);
  assert.equal(exploreOutcome.output.changedCells, 9);

  for (const [label, inputs, expected] of [
    ["unrestricted descent", { descend: true }, { descend: true }],
    ["descent cap alone", { maxDescent: 6 }, { maxDescent: 6 }],
    ["explicit cap takes precedence over unrestricted descent", { descend: true, maxDescent: 6 }, { maxDescent: 6 }],
    ["zero descent cap takes precedence", { descend: true, maxDescent: 0 }, { maxDescent: 0 }],
    ["descent cap with descend false", { descend: false, maxDescent: 3 }, { descend: false, maxDescent: 3 }],
    ["explicit ascent cap", { maxAscent: 0 }, { maxAscent: 0 }],
  ] as const) {
    await t.test(label, async () => {
      const requestInputs = { direction: "E", distance: 8, maxLateral: 2, ...inputs };
      assert.deepEqual(explore.validateInputs?.(requestInputs), { ok: true });
      await explore.invoke({
        operationId: "op-explore-elevation",
        inputs: requestInputs,
        reservedEffects: [],
      });
      assert.deepEqual(explores.at(-1), {
        delegationId: "op-explore-elevation",
        direction: "E",
        distance: 8,
        maxLateral: 2,
        ...expected,
      });
    });
  }

  for (const [label, inputs, message] of [
    ["descent cap below zero", { maxDescent: -1 }, "inputs.maxDescent: must be a number between 0 and 128"],
    ["descent cap above 128 with descend true", { descend: true, maxDescent: 129 }, "inputs.maxDescent: must be a number between 0 and 128"],
    ["non-boolean descend", { descend: "true" }, "inputs.descend: must be a boolean"],
    ["ascent cap below zero", { maxAscent: -1 }, "inputs.maxAscent: must be a number between 0 and 128"],
    ["ascent cap above 128", { maxAscent: 129 }, "inputs.maxAscent: must be a number between 0 and 128"],
  ] as const) {
    await t.test(label, async () => {
      const before = explores.length;
      const requestInputs = { direction: "E", distance: 8, maxLateral: 2, ...inputs };
      assert.equal(explore.validateInputs?.(requestInputs).ok, false);
      await assert.rejects(explore.invoke({
        operationId: "op-explore-invalid-elevation",
        inputs: requestInputs,
        reservedEffects: [],
      }), { message });
      assert.equal(explores.length, before);
    });
  }
});

test("capability templates delegate and reject a missing seam without dispatch", async () => {
  const held: unknown[] = [];
  const templates = createMinecraftBaseTemplates({
    actions: {} as never,
    capabilities: () =>
      ({
        async holdItem(request: unknown) {
          held.push(request);
          return capabilityResult({
            item: "bow",
            durationMs: 500,
            actions: [{ actionId: "a-use", status: "completed" }],
          });
        },
      }) as never,
    environment: () => ENVIRONMENT,
    now: () => NOW,
  });

  const hold = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/hold_item"
  )!;
  const outcome = (await hold.invoke({
    operationId: "op-hold",
    inputs: { item: "bow", durationMs: 500 },
    reservedEffects: [],
  })) as { output: Record<string, unknown> };
  assert.equal((held[0] as { item: string }).item, "bow");
  assert.equal(outcome.output.item, "bow");
  assert.equal(outcome.output.durationMs, 500);

  const bare = createMinecraftBaseTemplates({
    actions: {} as never,
    environment: () => ENVIRONMENT,
    now: () => NOW,
  });
  const travel = bare.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/travel_to"
  )!;
  const unavailable = (await travel.invoke({
    operationId: "op-none",
    inputs: { target: { kind: "feet", position: { x: 0, y: 64, z: 0 } } },
    reservedEffects: [],
  })) as { receipt: { status: string; stopReason: string | null } };
  assert.equal(unavailable.receipt.status, "rejected");
  assert.equal(unavailable.receipt.stopReason, "spatial_unavailable");
});

test("every capability template delegates its exact request", async () => {
  const calls: Array<{ readonly method: string; readonly request: unknown }> = [];
  const position = { x: 1, y: 64, z: 2 };
  const methods: Record<string, (request: unknown) => unknown> = {
    async approachVisible(request) {
      calls.push({ method: "approachVisible", request });
      return capabilityResult({
        distanceToTarget: 1,
        targetEntityId: 7,
        targetEvidence: "current_view",
        position,
      });
    },
    async approach(request) {
      calls.push({ method: "approach", request });
      const target = (request as { target?: { kind?: string; entityId?: number } }).target;
      return capabilityResult({
        distanceToTarget: 1,
        position,
        ...(target?.kind === "entity"
          ? {
              targetEntityId: target.entityId ?? null,
              targetEvidence: "local_sensor",
            }
          : {}),
      });
    },
    async descend(request) {
      calls.push({ method: "descend", request });
      return capabilityResult({ dropAchieved: 1, landingCell: position });
    },
    async swim(request) {
      calls.push({ method: "swim", request });
      return capabilityResult({ inWater: true, mode: "surface", position });
    },
    async pickup(request) {
      calls.push({ method: "pickup", request });
      return capabilityResult({
        item: "stone",
        collected: 1,
        pickupObserved: true,
        position,
      });
    },
    async fishOnce(request) {
      calls.push({ method: "fishOnce", request });
      return capabilityResult({ usePerformed: true, aim: null });
    },
    async excavate(request) {
      calls.push({ method: "excavate", request });
      return capabilityResult({
        startCell: position,
        planned: 2,
        residual: 0,
        cells: [],
      });
    },
    async placeTorch(request) {
      calls.push({ method: "placeTorch", request });
      return capabilityResult({ placed: true, alreadySatisfied: false });
    },
    async mountVehicle(request) {
      calls.push({ method: "mountVehicle", request });
      return capabilityResult({ riding: true });
    },
    async driveVehicle(request) {
      calls.push({ method: "driveVehicle", request });
      return capabilityResult({
        waypointsReached: 1,
        waypointsTotal: 1,
        distanceTravelled: 2,
        position,
      });
    },
    async activatePortal(request) {
      calls.push({ method: "activatePortal", request });
      return capabilityResult({
        portalBefore: null,
        portalAfter: "nether_portal",
      });
    },
    async traversePortal(request) {
      calls.push({ method: "traversePortal", request });
      return capabilityResult({
        transition: {
          fromDimension: "overworld",
          toDimension: "the_nether",
        },
      });
    },
    async glide(request) {
      calls.push({ method: "glide", request });
      return capabilityResult({
        landed: true,
        crashed: false,
        distanceToTarget: 0,
        position,
      });
    },
  };
  const templates = createMinecraftBaseTemplates({
    actions: {} as never,
    capabilities: () => methods as never,
    environment: () => ENVIRONMENT,
    now: () => NOW,
  });

  const cases: Array<{
    readonly binding: string;
    readonly method: string;
    readonly inputs: Record<string, unknown>;
    readonly output?: Record<string, unknown>;
  }> = [
    {
      binding: "minecraft-mineflayer/base/approach",
      method: "approach",
      inputs: { target: { kind: "entity", entityId: 7 } },
      output: { targetEntityId: 7, targetEvidence: "local_sensor" },
    },
    {
      binding: "minecraft-mineflayer/base/approach",
      method: "approach",
      inputs: { target: { kind: "cell", position } },
      output: { distanceToTarget: 1 },
    },
    {
      binding: "minecraft-mineflayer/base/approach",
      method: "approach",
      inputs: {
        target: { kind: "feet", position: { x: 1.5, y: 64, z: 2.5 } },
      },
    },
    {
      binding: "minecraft-mineflayer/base/descend",
      method: "descend",
      inputs: { target: position, maxDrop: 3 },
      output: { dropAchieved: 1 },
    },
    {
      binding: "minecraft-mineflayer/base/swim",
      method: "swim",
      inputs: { mode: "surface" },
      output: { inWater: true, mode: "surface" },
    },
    {
      binding: "minecraft-mineflayer/base/pickup",
      method: "pickup",
      inputs: { entityId: 4 },
      output: { item: "stone", collected: 1, pickupObserved: true },
    },
    {
      binding: "minecraft-mineflayer/base/fish_once",
      method: "fishOnce",
      inputs: {},
      output: { usePerformed: true },
    },
    {
      binding: "minecraft-mineflayer/base/excavate",
      method: "excavate",
      inputs: {
        direction: "E",
        mode: "tunnel",
        length: 2,
        authorization: { edit: true },
      },
      output: { planned: 2, residual: 0 },
    },
    {
      binding: "minecraft-mineflayer/base/place_torch",
      method: "placeTorch",
      inputs: {
        position,
        support: { x: 1, y: 64, z: 1 },
        face: "north",
        authorization: { edit: true },
      },
      output: { placed: true },
    },
    {
      binding: "minecraft-mineflayer/base/mount_vehicle",
      method: "mountVehicle",
      inputs: { entityId: 3 },
      output: { riding: true },
    },
    {
      binding: "minecraft-mineflayer/base/drive_vehicle",
      method: "driveVehicle",
      inputs: { route: [position] },
      output: { waypointsReached: 1, waypointsTotal: 1, distanceTravelled: 2 },
    },
    {
      binding: "minecraft-mineflayer/base/activate_portal",
      method: "activatePortal",
      inputs: {
        frame: position,
        expectedFrameBlock: "obsidian",
        portalCell: { x: 1, y: 65, z: 2 },
        expectedPortal: "nether_portal",
        item: "flint_and_steel",
      },
      output: { portalAfter: "nether_portal" },
    },
    {
      binding: "minecraft-mineflayer/base/traverse_portal",
      method: "traversePortal",
      inputs: { entrance: position, expectedBlock: "nether_portal" },
      output: { fromDimension: "overworld", toDimension: "the_nether" },
    },
    {
      binding: "minecraft-mineflayer/base/glide",
      method: "glide",
      inputs: { target: position },
      output: { landed: true, crashed: false, distanceToTarget: 0 },
    },
  ];

  for (const testCase of cases) {
    const template = templates.find(
      (entry) => entry.bindingKey === testCase.binding
    )!;
    assert.deepEqual(
      template.validateInputs?.(testCase.inputs),
      { ok: true },
      testCase.binding
    );
    const before = calls.length;
    const outcome = (await template.invoke({
      operationId: `op-${before}`,
      inputs: testCase.inputs,
      reservedEffects: [],
    })) as { output: Record<string, unknown> };
    assert.equal(calls.length, before + 1, testCase.binding);
    assert.equal(calls[before]!.method, testCase.method, testCase.binding);
    for (const [key, value] of Object.entries(testCase.output ?? {})) {
      assert.deepEqual(outcome.output[key], value, `${testCase.binding}.${key}`);
    }
  }

  const excavate = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/excavate"
  )!;
  assert.deepEqual(
    excavate.declareEffects?.({
      direction: "E",
      mode: "tunnel",
      length: 2,
      authorization: { edit: true },
    }),
    [{ effectKey: "block:edit", amount: 2 }]
  );
  assert.deepEqual(excavate.declareEffects?.({}), []);
});

test("capability templates reject unknown fields before dispatch", () => {
  const templates = createMinecraftBaseTemplates({
    actions: {} as never,
    navigation: () => ({}) as never,
    capabilities: () => ({}) as never,
    environment: () => ENVIRONMENT,
    now: () => NOW,
  });
  const cases: Array<[string, Record<string, unknown>]> = [
    [
      "minecraft-mineflayer/base/excavate",
      { direction: "E", mode: "tunnel", length: 1, authorization: { edit: true } },
    ],
    [
      "minecraft-mineflayer/base/place_torch",
      {
        position: { x: 0, y: 64, z: 0 },
        support: { x: 0, y: 64, z: 1 },
        face: "up",
        authorization: { edit: true },
      },
    ],
    ["minecraft-mineflayer/base/mount_vehicle", { entityId: 1 }],
    [
      "minecraft-mineflayer/base/drive_vehicle",
      { route: [{ x: 0, y: 64, z: 0 }] },
    ],
    [
      "minecraft-mineflayer/base/activate_portal",
      {
        frame: { x: 0, y: 64, z: 0 },
        expectedFrameBlock: "obsidian",
        portalCell: { x: 0, y: 65, z: 0 },
        expectedPortal: "nether_portal",
        item: "flint_and_steel",
      },
    ],
    [
      "minecraft-mineflayer/base/traverse_portal",
      { entrance: { x: 0, y: 64, z: 0 }, expectedBlock: "nether_portal" },
    ],
    ["minecraft-mineflayer/base/glide", { target: { x: 0, y: 64, z: 0 } }],
  ];
  for (const [binding, valid] of cases) {
    const template = templates.find((entry) => entry.bindingKey === binding)!;
    assert.deepEqual(
      template.validateInputs?.({ ...valid, unexpected: true }),
      {
        ok: false,
        code: "invalid_input",
        message: "inputs.unexpected: is not a supported input",
        field: "inputs.unexpected",
      },
      binding
    );
  }
});

test("capability readers accept every optional field", async () => {
  const position = { x: 1, y: 64, z: 2 };
  const slot = { namespace: "player", slot: 9 };
  const cases: Array<[string, Record<string, unknown>]> = [
    [
      "minecraft-mineflayer/base/travel_to",
      {
        target: { kind: "reach-block", position, expectedBlock: "stone" },
        arrival: { kind: "reach-block", radius: 2 },
        allowedModes: ["walk", "step"],
        targetSource: { kind: "caller", ref: "ref-1", revision: "rev-1" },
        budget: { maxWallTimeMs: 1_000, maxActions: 4 },
      },
    ],
    [
      "minecraft-mineflayer/base/travel_to",
      {
        target: { kind: "cell", position },
        arrival: { kind: "near", radius: 2 },
      },
    ],
    [
      "minecraft-mineflayer/base/explore_toward",
      {
        direction: "NE",
        distance: 8,
        origin: position,
        maxLateral: 2,
        maxDescent: 3,
        stop: { kind: "until-visible", target: "cow", maxDistance: 16 },
        allowedModes: ["walk"],
        unknownFrontierPolicy: "probe",
        budget: { maxDistance: 16 },
      },
    ],
    [
      "minecraft-mineflayer/base/approach",
      {
        target: { kind: "entity", entityId: 3, expectedName: "cow" },
        arrival: { kind: "near", radius: 2 },
        budget: { maxActions: 8 },
      },
    ],
    [
      "minecraft-mineflayer/base/descend",
      { target: position, maxDrop: 3, maxDurationMs: 1_000 },
    ],
    [
      "minecraft-mineflayer/base/swim",
      {
        mode: "water_point",
        target: position,
        maxDurationMs: 1_000,
        maxActions: 4,
        maxDistance: 8,
        minOxygen: 4,
        holdSurface: true,
        maxHoldMs: 120_000,
      },
    ],
    [
      "minecraft-mineflayer/base/pickup",
      { entityId: 4, budget: { maxActions: 4 }, confirmMs: 1_000 },
    ],
    [
      "minecraft-mineflayer/base/hold_item",
      { item: "bow", inventorySlot: 9, durationMs: 100, timeoutMs: 200 },
    ],
    [
      "minecraft-mineflayer/base/fish_once",
      { aim: position, maxWaitMs: 2_000, inventorySlot: 9 },
    ],
    [
      "minecraft-mineflayer/base/excavate",
      {
        direction: "E",
        mode: "stairs",
        length: 2,
        authorization: { edit: true, maxActions: 4 },
        tool: { item: "iron_pickaxe", inventorySlot: 9 },
      },
    ],
    [
      "minecraft-mineflayer/base/place_torch",
      {
        position,
        support: position,
        face: "up",
        authorization: { edit: true, maxActions: 1 },
        inventorySlot: 9,
      },
    ],
    [
      "minecraft-mineflayer/base/mount_vehicle",
      { entityId: 3, expectedName: "boat", maxDistance: 3, timeoutMs: 1_000 },
    ],
    [
      "minecraft-mineflayer/base/drive_vehicle",
      {
        route: [position, { x: 2, y: 64, z: 2 }],
        arrivalRadius: 2,
        maxDurationMs: 1_000,
        maxActions: 4,
      },
    ],
    [
      "minecraft-mineflayer/base/drive_vehicle",
      {
        direction: "NE",
        distance: 8,
        arrivalRadius: 2,
        maxDurationMs: 1_000,
        maxActions: 4,
      },
    ],
    [
      "minecraft-mineflayer/base/activate_portal",
      {
        frame: position,
        expectedFrameBlock: "obsidian",
        portalCell: { x: 1, y: 65, z: 2 },
        expectedPortal: "nether_portal",
        item: "flint_and_steel",
        inventorySlot: 9,
      },
    ],
    [
      "minecraft-mineflayer/base/traverse_portal",
      { entrance: position, expectedBlock: "nether_portal", maxWaitMs: 2_000 },
    ],
    [
      "minecraft-mineflayer/base/glide",
      {
        target: position,
        arrivalRadius: 2,
        rockets: { allow: true, max: 2 },
        maxDurationMs: 1_000,
      },
    ],
  ];
  const navigation = {
    async travelTo() {
      return capabilityResult({
        status: "ARRIVED",
        lastPosition: position,
        progress: { travelledDistance: 1, remainingDistance: 0 },
        segments: [],
      });
    },
    async exploreToward() {
      return capabilityResult({
        status: "EXPLORED",
        lastPosition: position,
        progress: {
          along: 1,
          lateral: 0,
          changedCells: 1,
          frontierProbes: 0,
        },
      });
    },
  };
  const capabilities = new Proxy(
    {},
    {
      get: () => async () => capabilityResult({ position }),
    }
  );
  const templates = createMinecraftBaseTemplates({
    actions: {} as never,
    navigation: () => navigation as never,
    capabilities: () => capabilities as never,
    environment: () => ENVIRONMENT,
    now: () => NOW,
  });
  for (const [binding, inputs] of cases) {
    const template = templates.find((entry) => entry.bindingKey === binding)!;
    assert.deepEqual(template.validateInputs?.(inputs), { ok: true }, binding);
    await template.invoke({
      operationId: `optional-${binding}`,
      inputs,
      reservedEffects: [],
    });
  }
  assert.deepEqual(slot, { namespace: "player", slot: 9 });
});

test("drive_vehicle accepts exactly one of route or direction + distance under its reader and contract", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const template = createMinecraftBaseTemplates({
    actions: {} as never,
    capabilities: () =>
      ({
        async driveVehicle(request: Record<string, unknown>) {
          calls.push(request);
          return capabilityResult({
            waypointsReached: 1,
            waypointsTotal: 1,
            distanceTravelled: 2,
            position: { x: 1, y: 64, z: 2 },
          });
        },
      }) as never,
    environment: () => ENVIRONMENT,
    now: () => NOW,
  }).find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/drive_vehicle"
  )!;

  const assets = await readBaseAssets();
  const ref = {
    id: "ludens.minecraft.java.contract.vehicle.drive.input",
    version: "1",
  };
  const value = assets.contractValues.find(
    (candidate) =>
      (candidate as { ref: { id: string } }).ref.id === ref.id
  );
  assert.ok(value, "drive contract asset");
  const contract = readContractDefinition(value, ref);

  const waypoint = { x: 1, y: 64, z: 2 };
  const accepted = [
    { route: [waypoint] },
    {
      route: [waypoint],
      arrivalRadius: 2,
      maxDurationMs: 1_000,
      maxActions: 4,
    },
    { direction: "NE", distance: 8 },
  ];
  for (const inputs of accepted) {
    assert.doesNotThrow(
      () => validateDataValue(contract.input, inputs, "inputs"),
      `contract accepts ${JSON.stringify(inputs)}`
    );
    assert.deepEqual(
      template.validateInputs?.(inputs),
      { ok: true },
      `reader accepts ${JSON.stringify(inputs)}`
    );
  }

  // The structural contract cannot express "exactly one target form"; the
  // reader owns that rule and must reject every mixture or omission.
  for (const inputs of [
    { route: [waypoint], direction: "N", distance: 2 },
    { route: [waypoint], distance: 2 },
    { route: [waypoint], direction: "N" },
    { direction: "N" },
    { distance: 2 },
    {},
  ]) {
    assert.doesNotThrow(
      () => validateDataValue(contract.input, inputs, "inputs"),
      `contract stays structural for ${JSON.stringify(inputs)}`
    );
    assert.equal(
      template.validateInputs?.(inputs).ok,
      false,
      `reader rejects ${JSON.stringify(inputs)}`
    );
  }

  for (const inputs of [
    { direction: "X", distance: 2 },
    { direction: "N", distance: 0 },
    { direction: "N", distance: 257 },
    { route: Array.from({ length: 33 }, () => waypoint) },
    { route: [waypoint], unexpected: true },
  ]) {
    assert.throws(
      () => validateDataValue(contract.input, inputs, "inputs"),
      `contract rejects ${JSON.stringify(inputs)}`
    );
    assert.equal(
      template.validateInputs?.(inputs).ok,
      false,
      `reader rejects ${JSON.stringify(inputs)}`
    );
  }

  for (const [inputs, expected] of [
    [{ route: [waypoint], arrivalRadius: 2 }, { route: [waypoint], arrivalRadius: 2 }],
    [{ direction: "NE", distance: 8 }, { direction: "NE", distance: 8 }],
  ] as const) {
    const before = calls.length;
    await template.invoke({
      operationId: `drive-${before}`,
      inputs,
      reservedEffects: [],
    });
    assert.deepEqual(calls[before], expected);
  }
});

test("inspect_box accepts room and corridor volumes up to 1024 cells and explains invalid bounds", () => {
  const template = createMinecraftBaseTemplates({ actions: {} as never })
    .find((entry) => entry.bindingKey === "minecraft-mineflayer/base/inspect_box")!;
  assert.match(template.preconditions[0] ?? "", /inclusive volume.*1024 cells.*4x4x64 = 1024/i);
  assert.match(template.inputConstraints?.max ?? "", /inclusive.*<= 1024.*12x8x10/i);
  const min = { x: 0, y: 0, z: -33 };
  assert.deepEqual(template.validateInputs?.({ min, max: { x: 9, y: 7, z: -24 } }), { ok: true });
  assert.deepEqual(template.validateInputs?.({
    min: { x: -123, y: 57, z: -281 },
    max: { x: -120, y: 60, z: -218 },
  }), { ok: true });
  const corridorMin = { x: -123, y: 57, z: -218 };
  for (const [inputs, field, detail] of [
    [
      { min, max: { x: -1, y: 2, z: -42 } },
      "inputs.min",
      "inputs.min must be <= inputs.max on every axis (inverted: x: min 0 > max -1, z: min -33 > max -42); swap to min={x:-1,y:0,z:-42}, max={x:0,y:2,z:-33}",
    ],
    [
      { min: corridorMin, max: { x: -120, y: 60, z: -224 } },
      "inputs.min",
      "inputs.min must be <= inputs.max on every axis (inverted: z: min -218 > max -224); swap to min={x:-123,y:57,z:-224}, max={x:-120,y:60,z:-218}",
    ],
    [
      { min, max: { x: 10, y: 9, z: -24 } },
      "inputs",
      "inputs box volume 1100 (11x10x10 inclusive: max - min + 1) exceeds maximum 1024 cells (e.g. 10x10x10 = 1000, room 12x8x10 = 960, or narrow corridor slice 4x4x64 = 1024)",
    ],
    [
      { min: corridorMin, max: { x: -112, y: 65, z: -208 } },
      "inputs",
      "inputs box volume 1188 (12x9x11 inclusive: max - min + 1) exceeds maximum 1024 cells (e.g. 10x10x10 = 1000, room 12x8x10 = 960, or narrow corridor slice 4x4x64 = 1024)",
    ],
  ] as const) {
    assert.deepEqual(template.validateInputs?.(inputs), {
      ok: false, code: "invalid_input", field, message: `${field}: ${detail}`,
    }, JSON.stringify(inputs));
    assert.deepEqual(template.declareEffects?.(inputs), []);
  }
});

test("capability readers reject malformed values with a field label", () => {
  const position = { x: 1, y: 64, z: 2 };
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["minecraft-mineflayer/base/travel_to", { target: { kind: "other", position } }, "inputs.target.kind"],
    ["minecraft-mineflayer/base/travel_to", { target: { kind: "feet", position }, arrival: { kind: "other" } }, "inputs.arrival.kind"],
    ["minecraft-mineflayer/base/travel_to", { target: { kind: "feet", position }, budget: { maxActions: 0 } }, "inputs.budget.maxActions"],
    ["minecraft-mineflayer/base/explore_toward", { distance: 1, maxLateral: 1 }, "inputs.direction"],
    ["minecraft-mineflayer/base/approach", { target: { kind: "other" } }, "inputs.target.kind"],
    ["minecraft-mineflayer/base/descend", { target: position, maxDrop: 0 }, "inputs.maxDrop"],
    ["minecraft-mineflayer/base/swim", { mode: "other" }, "inputs.mode"],
    ["minecraft-mineflayer/base/pickup", { entityId: -1 }, "inputs.entityId"],
    ["minecraft-mineflayer/base/hold_item", { item: "bow", durationMs: 0 }, "inputs.durationMs"],
    ["minecraft-mineflayer/base/fish_once", { maxWaitMs: 0 }, "inputs.maxWaitMs"],
    ["minecraft-mineflayer/base/excavate", { direction: "E", mode: "tunnel", length: 1, authorization: { edit: false } }, "inputs.authorization.edit"],
    ["minecraft-mineflayer/base/excavate", { direction: "E", mode: "other", length: 1, authorization: { edit: true } }, "inputs.mode"],
    ["minecraft-mineflayer/base/place_torch", { position, support: position, face: "up", authorization: { edit: false } }, "inputs.authorization.edit"],
    ["minecraft-mineflayer/base/mount_vehicle", { entityId: 1, maxDistance: 0 }, "inputs.maxDistance"],
    ["minecraft-mineflayer/base/drive_vehicle", { route: [] }, "inputs.route"],
    ["minecraft-mineflayer/base/activate_portal", { frame: position, expectedFrameBlock: "obsidian", portalCell: position, expectedPortal: "nether_portal", item: "flint_and_steel", inventorySlot: 46 }, "inputs.inventorySlot"],
    ["minecraft-mineflayer/base/traverse_portal", { entrance: position, expectedBlock: "nether_portal", maxWaitMs: 0 }, "inputs.maxWaitMs"],
    ["minecraft-mineflayer/base/glide", { target: position, rockets: { allow: true, max: 65 } }, "inputs.rockets.max"],
  ];
  const templates = createMinecraftBaseTemplates({
    actions: {} as never,
    environment: () => ENVIRONMENT,
    now: () => NOW,
  });
  for (const [binding, inputs, field] of cases) {
    const template = templates.find((entry) => entry.bindingKey === binding)!;
    const result = template.validateInputs?.(inputs);
    assert.equal(result?.ok, false, `${binding} ${field}`);
    assert.match(
      (result as { message: string }).message,
      new RegExp(`^${field.replaceAll(".", "\\.")}`),
      binding
    );
  }
});

test("capability receipts keep unknown defaults and explicit overrides", () => {
  const defaults = capabilityReceipt({
    operationId: "op-default",
    result: { status: "unknown", stopReason: null, summary: "unread" },
    environment: ENVIRONMENT,
    now: NOW,
    inputs: {},
    reservedEffects: [],
  });
  assert.equal(defaults.status, "unknown");
  assert.equal(defaults.acceptedAt, NOW);
  assert.equal(defaults.startedAt, null);
  assert.equal(defaults.sdkOutcome, "not_invoked");
  assert.equal(defaults.observedOutcome, "unknown");
  assert.equal(defaults.effectsKnown, false);
  assert.equal(defaults.beforeCaptureId, null);
  assert.deepEqual(defaults.evidenceRefs, ["capability:op-default"]);
  assert.equal(defaults.worldIdentity, ENVIRONMENT.worldIdentity);

  const overridden = capabilityReceipt({
    operationId: "op-override",
    result: capabilityResult({
      status: "completed",
      scope: null,
      actions: [{ actionId: "a-1", status: "completed" }],
    }),
    environment: ENVIRONMENT,
    now: NOW,
    inputs: {},
    reservedEffects: [],
    effectsKnown: false,
    observedOutcome: "not_observed",
  });
  assert.equal(overridden.effectsKnown, false);
  assert.equal(overridden.observedOutcome, "not_observed");
  assert.equal(overridden.worldGeneration, ENVIRONMENT.worldGeneration);
});

test("capability templates omit null domain values instead of inventing them", async () => {
  const position = { x: 1, y: 64, z: 2 };
  const nullResult = (overrides: Record<string, unknown> = {}) =>
    capabilityResult({
      position: null,
      distanceToTarget: null,
      targetEntityId: null,
      targetEvidence: null,
      dropAchieved: null,
      landingCell: null,
      inWater: null,
      item: null,
      collected: null,
      pickupObserved: null,
      durationMs: null,
      usePerformed: false,
      aim: null,
      startCell: null,
      planned: 0,
      residual: 0,
      placed: false,
      alreadySatisfied: true,
      riding: null,
      distanceTravelled: null,
      portalBefore: null,
      portalAfter: null,
      transition: null,
      landed: false,
      crashed: false,
      ...overrides,
    });
  const capabilities = new Proxy(
    {},
    { get: () => async () => nullResult() }
  );
  const templates = createMinecraftBaseTemplates({
    actions: {} as never,
    capabilities: () => capabilities as never,
    environment: () => ENVIRONMENT,
    now: () => NOW,
  });

  const cases: Array<[string, Record<string, unknown>]> = [
    ["minecraft-mineflayer/base/approach", { target: { kind: "entity", entityId: 1 } }],
    ["minecraft-mineflayer/base/descend", { target: position, maxDrop: 1 }],
    ["minecraft-mineflayer/base/swim", { mode: "surface" }],
    ["minecraft-mineflayer/base/pickup", { entityId: 1 }],
    ["minecraft-mineflayer/base/hold_item", { item: "bow", durationMs: 100 }],
    ["minecraft-mineflayer/base/fish_once", {}],
    ["minecraft-mineflayer/base/excavate", { direction: "E", mode: "tunnel", length: 1, authorization: { edit: true } }],
    ["minecraft-mineflayer/base/place_torch", { position, support: position, face: "up", authorization: { edit: true } }],
    ["minecraft-mineflayer/base/mount_vehicle", { entityId: 1 }],
    ["minecraft-mineflayer/base/drive_vehicle", { route: [position] }],
    ["minecraft-mineflayer/base/activate_portal", { frame: position, expectedFrameBlock: "obsidian", portalCell: position, expectedPortal: "nether_portal", item: "flint_and_steel" }],
    ["minecraft-mineflayer/base/traverse_portal", { entrance: position, expectedBlock: "nether_portal" }],
    ["minecraft-mineflayer/base/glide", { target: position }],
  ];
  for (const [binding, inputs] of cases) {
    const template = templates.find((entry) => entry.bindingKey === binding)!;
    const outcome = (await template.invoke({
      operationId: `null-${binding}`,
      inputs,
      reservedEffects: [],
    })) as { output: Record<string, unknown>; receipt: { effectsKnown: boolean } };
    assert.equal("position" in outcome.output, false, binding);
    assert.equal("distanceToTarget" in outcome.output, false, binding);
    assert.equal("landingCell" in outcome.output, false, binding);
    assert.equal("portalAfter" in outcome.output, false, binding);
  }
});

test("capability templates forward cancellation", async () => {
  let seen: AbortSignal | undefined;
  const templates = createMinecraftBaseTemplates({
    actions: {} as never,
    navigation: () =>
      ({
        async travelTo(request: { readonly signal?: AbortSignal }) {
          seen = request.signal;
          return capabilityResult({
            status: "ARRIVED",
            lastPosition: null,
            progress: { travelledDistance: 0, remainingDistance: null },
            segments: [],
          });
        },
        async exploreToward() {
          return capabilityResult({ status: "EXPLORED" });
        },
      }) as never,
    capabilities: () => ({}) as never,
    environment: () => ENVIRONMENT,
    now: () => NOW,
  });
  const travel = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/travel_to"
  )!;
  const controller = new AbortController();
  const outcome = (await travel.invoke({
    operationId: "op-cancel",
    inputs: { target: { kind: "feet", position: { x: 1, y: 64, z: 2 } } },
    reservedEffects: [],
    signal: controller.signal,
  })) as { receipt: { status: string } };
  assert.equal(seen, controller.signal);
  assert.equal(outcome.receipt.status, "completed");
});

test("a missing environment fails closed before dispatch", async () => {
  const templates = createMinecraftBaseTemplates({
    actions: {} as never,
    navigation: () => ({}) as never,
    capabilities: () => ({}) as never,
  });
  const travel = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/travel_to"
  )!;
  const outcome = (await travel.invoke({
    operationId: "op-unbound",
    inputs: { target: { kind: "feet", position: { x: 1, y: 64, z: 2 } } },
    reservedEffects: [],
  })) as { receipt: { status: string; stopReason: string | null } };
  assert.equal(outcome.receipt.status, "rejected");
  assert.equal(outcome.receipt.stopReason, "spatial_unavailable");
});

test("navigation readers mirror the coordinator's request rules", () => {
  const position = { x: 1, y: 64, z: 2 };
  const templates = createMinecraftBaseTemplates({
    actions: {} as never,
    navigation: () => ({}) as never,
    environment: () => ENVIRONMENT,
    now: () => NOW,
  });
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["minecraft-mineflayer/base/explore_toward", { direction: "E", distance: 0, maxLateral: 1 }, "inputs.distance"],
    ["minecraft-mineflayer/base/explore_toward", { direction: "E", distance: 1, maxLateral: 1, stop: { kind: "until-visible" } }, "inputs.stop.target"],
    ["minecraft-mineflayer/base/explore_toward", { direction: "E", distance: 1, maxLateral: 1, stop: { kind: "until-visible", target: "cow", maxDistance: 200 } }, "inputs.stop.maxDistance"],
    ["minecraft-mineflayer/base/explore_toward", { direction: "E", distance: 1, maxLateral: 1, unknownFrontierPolicy: "bogus" }, "inputs.unknownFrontierPolicy"],
    ["minecraft-mineflayer/base/travel_to", { target: { kind: "reach-block", position }, arrival: { kind: "reach-block", radius: 0 } }, "inputs.arrival.radius"],
    ["minecraft-mineflayer/base/travel_to", { target: { kind: "feet", position }, arrival: { kind: "reach-block", radius: 2 } }, "inputs.arrival.kind"],
    ["minecraft-mineflayer/base/approach", { target: { kind: "entity", entityId: 1 }, arrival: { kind: "reach-block", radius: 1 } }, "inputs.arrival.kind"],
    ["minecraft-mineflayer/base/approach", { target: { kind: "entity", entityId: 1 }, arrival: { kind: "near" } }, "inputs.arrival.radius"],
    ["minecraft-mineflayer/base/approach", { target: { kind: "entity", entityId: 1 }, arrival: { kind: "exact", radius: 1 } }, "inputs.arrival.radius"],
  ];
  for (const [binding, inputs, field] of cases) {
    const template = templates.find((entry) => entry.bindingKey === binding)!;
    const result = template.validateInputs?.(inputs);
    assert.equal(result?.ok, false, `${binding} ${field}`);
    assert.match(
      (result as { message: string }).message,
      new RegExp(`^${field.replaceAll(".", "\\.")}`),
      binding
    );
  }
});

test("navigation readers reject the remaining coordinator violations", () => {
  const position = { x: 1, y: 64, z: 2 };
  const templates = createMinecraftBaseTemplates({
    actions: {} as never,
    navigation: () => ({}) as never,
    environment: () => ENVIRONMENT,
    now: () => NOW,
  });
  const cases: Array<[string, Record<string, unknown>, string]> = [
    [
      "minecraft-mineflayer/base/travel_to",
      {
        target: { kind: "feet", position },
        arrival: { kind: "near", radius: 1, metric: "diagonal" },
      },
      "inputs.arrival.metric",
    ],
    [
      "minecraft-mineflayer/base/explore_toward",
      {
        direction: "E",
        distance: 1,
        maxLateral: 1,
        stop: { kind: "until-visible", target: "x".repeat(65) },
      },
      "inputs.stop.target",
    ],
    [
      "minecraft-mineflayer/base/explore_toward",
      {
        direction: "E",
        distance: 1,
        maxLateral: 1,
        stop: { kind: "until-visible", target: "cow", maxDistance: 0 },
      },
      "inputs.stop.maxDistance",
    ],
    [
      "minecraft-mineflayer/base/approach",
      {
        target: { kind: "entity", entityId: 1 },
        arrival: { kind: "near", radius: 0 },
      },
      "inputs.arrival.radius",
    ],
    [
      "minecraft-mineflayer/base/swim",
      { mode: "surface", target: position },
      "inputs.target",
    ],
    [
      "minecraft-mineflayer/base/swim",
      { mode: "water_point" },
      "inputs.target",
    ],
  ];
  for (const [binding, inputs, field] of cases) {
    const template = templates.find((entry) => entry.bindingKey === binding)!;
    const result = template.validateInputs?.(inputs);
    assert.equal(result?.ok, false, `${binding} ${field}`);
    assert.match(
      (result as { message: string }).message,
      new RegExp(`^${field.replaceAll(".", "\\.")}`),
      binding
    );
  }
});

test("placement capabilities declare their exact edit effects", () => {
  const templates = createMinecraftBaseTemplates({
    actions: {} as never,
    environment: () => ENVIRONMENT,
    now: () => NOW,
  });
  const torch = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/place_torch"
  )!;
  assert.deepEqual(
    torch.declareEffects?.({
      position: { x: 1, y: 64, z: 2 },
      support: { x: 1, y: 63, z: 2 },
      face: "up",
      authorization: { edit: true },
    }),
    [{ effectKey: "block:edit", amount: 1 }]
  );
  const portal = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/activate_portal"
  )!;
  assert.deepEqual(
    portal.declareEffects?.({
      frame: { x: 1, y: 64, z: 2 },
      expectedFrameBlock: "obsidian",
      portalCell: { x: 1, y: 65, z: 2 },
      expectedPortal: "nether_portal",
      item: "flint_and_steel",
    }),
    [{ effectKey: "block:edit", amount: 1 }]
  );
});

test("receipt acceptance follows dispatch facts, not status alone", () => {
  const withActions = capabilityReceipt({
    operationId: "op-blocked-after-dispatch",
    result: capabilityResult({
      status: "BLOCKED",
      actions: [{ actionId: "a-1", status: "completed" }],
    }),
    environment: ENVIRONMENT,
    now: NOW,
    inputs: {},
    reservedEffects: [],
  });
  assert.equal(withActions.status, "rejected");
  assert.equal(withActions.acceptedAt, NOW);
  assert.notEqual(withActions.startedAt, null);

  const beforeDispatch = capabilityReceipt({
    operationId: "op-blocked-before-dispatch",
    result: capabilityResult({ status: "BLOCKED", actions: [], startedAt: NOW }),
    environment: ENVIRONMENT,
    now: NOW,
    inputs: {},
    reservedEffects: [],
  });
  assert.equal(beforeDispatch.status, "rejected");
  assert.equal(beforeDispatch.acceptedAt, null);
  assert.equal(beforeDispatch.startedAt, null);
});

test("travel_to normalizes cell+reach-block while rejecting feet+reach-block, and edit templates keep effectsKnown accurate", async () => {
  const position = { x: 1, y: 64, z: 2 };
  let capturedTravelTarget: unknown = null;
  let capturedNearEndCalls = 0;
  let excavateMode: "partial_reach" | "failed_after_dig" = "partial_reach";
  const templates = createMinecraftBaseTemplates({
    actions: {} as never,
    navigation: () =>
      ({
        async travelTo(request: {
          target: unknown;
          onProgress?: (p: { stage: "near_end"; fraction: number; summary: string }) => void;
        }) {
          capturedTravelTarget = request.target;
          request.onProgress?.({
            stage: "near_end",
            fraction: 0.65,
            summary: "travel_to is nearing completion",
          });
          // Duplicate call must be suppressed by the single-fire guard.
          request.onProgress?.({
            stage: "near_end",
            fraction: 0.85,
            summary: "duplicate should be ignored",
          });
          return capabilityResult({
            status: "ARRIVED",
            lastPosition: { x: 1, y: 64, z: 2 },
            progress: { travelledDistance: 4, remainingDistance: 0 },
            segments: [{}],
          });
        },
      }) as never,
    capabilities: () =>
      ({
        async excavate() {
          if (excavateMode === "failed_after_dig") {
            return capabilityResult({
              status: "failed",
              stopReason: "dig_failed",
              startCell: { x: 0, y: 64, z: 0 },
              planned: 6,
              residual: 5,
              cells: [{ x: 1, y: 65, z: 0 }],
              actions: [
                { actionId: "a1", status: "completed" },
                { actionId: "a2", status: "failed" },
              ],
            });
          }
          return capabilityResult({
            status: "partial",
            stopReason: "out_of_reach",
            startCell: { x: 0, y: 64, z: 0 },
            planned: 6,
            residual: 4,
            cells: [
              { x: 1, y: 65, z: 0 },
              { x: 1, y: 64, z: 0 },
            ],
            actions: [{ actionId: "a1", status: "completed" }],
          });
        },
        async placeTorch() {
          return capabilityResult({
            status: "rejected",
            stopReason: "out_of_reach",
            placed: false,
            alreadySatisfied: false,
            actions: [],
          });
        },
        async activatePortal() {
          return capabilityResult({
            status: "rejected",
            stopReason: "missing_item",
            portalAfter: null,
            actions: [],
          });
        },
      }) as never,
    environment: () => ENVIRONMENT,
    now: () => NOW,
  });

  const travel = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/travel_to"
  )!;
  assert.equal(
    travel.validateInputs?.({
      target: { kind: "cell", position },
      arrival: { kind: "reach-block", radius: 4 },
    })?.ok,
    true
  );
  assert.equal(
    travel.validateInputs?.({
      target: { kind: "feet", position },
      arrival: { kind: "reach-block", radius: 4 },
    })?.ok,
    false
  );
  await travel.invoke({
    operationId: "op-travel-cell-reach",
    inputs: {
      target: { kind: "cell", position },
      arrival: { kind: "reach-block", radius: 4 },
    },
    reservedEffects: [],
    reportProgress: async () => {
      capturedNearEndCalls += 1;
      return {} as never;
    },
  });
  assert.deepEqual(capturedTravelTarget, { kind: "reach-block", position });
  assert.equal(capturedNearEndCalls, 1);

  const excavate = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/excavate"
  )!;
  const excRes = (await excavate.invoke({
    operationId: "op-exc-partial",
    inputs: { direction: "E", mode: "tunnel", length: 6, authorization: { edit: true } },
    reservedEffects: [],
  })) as { receipt: { status: string; effectsKnown: boolean }; output: Record<string, unknown> };
  assert.equal(excRes.receipt.status, "partial");
  assert.equal(excRes.receipt.effectsKnown, true);
  assert.equal(excRes.output.cellsMined, 2);
  assert.deepEqual(excRes.output.lastCell, { x: 1, y: 64, z: 0 });

  excavateMode = "failed_after_dig";
  const excFailRes = (await excavate.invoke({
    operationId: "op-exc-failed",
    inputs: { direction: "E", mode: "tunnel", length: 6, authorization: { edit: true } },
    reservedEffects: [],
  })) as { receipt: { status: string; effectsKnown: boolean } };
  assert.equal(excFailRes.receipt.status, "failed");
  assert.equal(excFailRes.receipt.effectsKnown, false);

  const torch = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/place_torch"
  )!;
  const torchRes = (await torch.invoke({
    operationId: "op-torch-rej",
    inputs: { position, support: { x: 1, y: 63, z: 2 }, face: "up", authorization: { edit: true } },
    reservedEffects: [],
  })) as { receipt: { status: string; effectsKnown: boolean } };
  assert.equal(torchRes.receipt.status, "rejected");
  assert.equal(torchRes.receipt.effectsKnown, true);

  const portal = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/activate_portal"
  )!;
  const portalRes = (await portal.invoke({
    operationId: "op-portal-rej",
    inputs: {
      frame: position,
      expectedFrameBlock: "obsidian",
      portalCell: { x: 1, y: 65, z: 2 },
      expectedPortal: "nether_portal",
      item: "flint_and_steel",
    },
    reservedEffects: [],
  })) as { receipt: { status: string; effectsKnown: boolean } };
  assert.equal(portalRes.receipt.status, "rejected");
  assert.equal(portalRes.receipt.effectsKnown, true);

  // When placeTorch or activatePortal dispatches an action that fails/doesn't read back
  // but cleanly captures afterCaptureId, effectsKnown must stay true so no unknown_open
  // execution leaks.
  const failedAfterTemplates = createMinecraftBaseTemplates({
    actions: {} as never,
    capabilities: () =>
      ({
        async placeTorch() {
          return capabilityResult({
            status: "failed",
            stopReason: "torch_not_read_back",
            placed: false,
            alreadySatisfied: false,
            actions: [{ actionId: "a-torch", status: "failed" }],
            afterCaptureId: "cap-after",
          });
        },
        async activatePortal() {
          return capabilityResult({
            status: "failed",
            stopReason: "portal_not_activated",
            portalAfter: null,
            actions: [{ actionId: "a-portal", status: "failed" }],
            afterCaptureId: "cap-after",
          });
        },
      }) as never,
    environment: () => ENVIRONMENT,
    now: () => NOW,
  });
  const torchFailed = (await failedAfterTemplates
    .find((entry) => entry.bindingKey === "minecraft-mineflayer/base/place_torch")!
    .invoke({
      operationId: "op-torch-fail-known",
      inputs: { position, support: { x: 1, y: 63, z: 2 }, face: "up", authorization: { edit: true } },
      reservedEffects: [],
    })) as { receipt: { status: string; effectsKnown: boolean } };
  assert.equal(torchFailed.receipt.status, "failed");
  assert.equal(torchFailed.receipt.effectsKnown, true);

  const portalFailed = (await failedAfterTemplates
    .find((entry) => entry.bindingKey === "minecraft-mineflayer/base/activate_portal")!
    .invoke({
      operationId: "op-portal-fail-known",
      inputs: {
        frame: position,
        expectedFrameBlock: "obsidian",
        portalCell: { x: 1, y: 65, z: 2 },
        expectedPortal: "nether_portal",
        item: "flint_and_steel",
      },
      reservedEffects: [],
    })) as { receipt: { status: string; effectsKnown: boolean } };
  assert.equal(portalFailed.receipt.status, "failed");
  assert.equal(portalFailed.receipt.effectsKnown, true);
});

test("INC-044/045: move.travel_to and move.explore_toward normalize compatible target, arrival, editAuthorization, and compass direction inputs", async () => {
  const seenTravel: Array<{
    target: { kind: string; position: { x: number; y: number; z: number } };
    arrival?: { kind: string; radius?: number; metric?: string };
    editAuthorization?: { dig?: boolean; maxEdits?: number };
  }> = [];
  const seenExplore: Array<{
    direction: string;
    distance: number;
    editAuthorization?: { dig?: boolean; maxEdits?: number };
  }> = [];
  const templates = createMinecraftBaseTemplates({
    actions: {} as never,
    navigation: () =>
      ({
        async travelTo(req: (typeof seenTravel)[number]) {
          seenTravel.push(req);
          return capabilityResult({
            status: "ARRIVED",
            stopReason: null,
            actions: [],
            progress: { travelledDistance: 0, remainingDistance: 0 },
            segments: [],
            position: { x: 0.5, y: 64, z: 0.5 },
          });
        },
        async exploreToward(req: (typeof seenExplore)[number]) {
          seenExplore.push(req);
          return capabilityResult({
            status: "STOPPED",
            stopReason: "distance_met",
            actions: [],
            progress: { along: 4, lateral: 0, newCells: 0 },
            segments: [],
            position: { x: 4.5, y: 64, z: 0.5 },
          });
        },
      }) as never,
    environment: () => ENVIRONMENT,
    now: () => NOW,
  });
  const travel = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/travel_to"
  )!;
  const explore = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/explore_toward"
  )!;

  for (const tc of [
    {
      label: "reach-block with near arrival normalizes to reach-block arrival preserving radius",
      inputs: {
        target: { kind: "reach-block", position: { x: 1, y: 64, z: 2 } },
        arrival: { kind: "near", radius: 3 },
      },
      expectedTarget: { kind: "reach-block", position: { x: 1, y: 64, z: 2 } },
      expectedArrival: { kind: "reach-block", radius: 3 },
    },
    {
      label: "reach-block with omitted arrival defaults to reach-block arrival",
      inputs: {
        target: { kind: "reach-block", position: { x: 1.7, y: 64.2, z: -2.3 } },
      },
      expectedTarget: { kind: "reach-block", position: { x: 1, y: 64, z: -3 } },
      expectedArrival: { kind: "reach-block" },
    },
    {
      label: "reach-block with exact arrival normalizes to reach-block arrival",
      inputs: {
        target: { kind: "reach-block", position: { x: 1, y: 64, z: 2 } },
        arrival: { kind: "exact" },
      },
      expectedTarget: { kind: "reach-block", position: { x: 1, y: 64, z: 2 } },
      expectedArrival: { kind: "reach-block" },
    },
    {
      label: "cell target floors fractional coordinates",
      inputs: {
        target: { kind: "cell", position: { x: -175.4, y: 63.9, z: -38.1 } },
        arrival: { kind: "exact" },
      },
      expectedTarget: { kind: "cell", position: { x: -176, y: 63, z: -39 } },
      expectedArrival: { kind: "exact" },
    },
    {
      label: "exact arrival with positive radius normalizes to near arrival",
      inputs: {
        target: { kind: "feet", position: { x: 1, y: 64, z: 2 } },
        arrival: { kind: "exact", radius: 1.5 },
      },
      expectedTarget: { kind: "feet", position: { x: 1, y: 64, z: 2 } },
      expectedArrival: { kind: "near", radius: 1.5, metric: "3d" },
    },
    {
      label: "near arrival without radius defaults to radius 1",
      inputs: {
        target: { kind: "feet", position: { x: 1, y: 64, z: 2 } },
        arrival: { kind: "near" },
      },
      expectedTarget: { kind: "feet", position: { x: 1, y: 64, z: 2 } },
      expectedArrival: { kind: "near", radius: 1 },
    },
    {
      label: "feet target without arrival defaults to gentle near 0.5 3d tolerance",
      inputs: {
        target: { kind: "feet", position: { x: 1.25, y: 64, z: 2.75 } },
        editAuthorization: { dig: true },
      },
      expectedTarget: { kind: "feet", position: { x: 1.25, y: 64, z: 2.75 } },
      expectedArrival: { kind: "near", radius: 0.5, metric: "3d" },
      expectedMaxEdits: 4,
    },
  ]) {
    seenTravel.length = 0;
    const res = (await travel.invoke({
      operationId: `op-${tc.label}`,
      inputs: tc.inputs,
      reservedEffects: [],
    })) as { receipt: { status: string } };
    assert.equal(res.receipt.status, "completed", tc.label);
    assert.deepEqual(seenTravel[0]?.target, tc.expectedTarget, tc.label);
    assert.deepEqual(seenTravel[0]?.arrival, tc.expectedArrival, tc.label);
    if (tc.expectedMaxEdits !== undefined) {
      assert.equal(seenTravel[0]?.editAuthorization?.maxEdits, tc.expectedMaxEdits, tc.label);
    }
  }

  const editAuthorization = { place: true, placeItem: "cobblestone", maxEdits: 2 };
  for (const [entry, inputs, seen] of [
    [travel, { target: { kind: "feet", position: { x: 1, y: 64, z: 2 } } }, seenTravel],
    [explore, { direction: "N", distance: 4 }, seenExplore],
  ] as const) {
    assert.deepEqual(entry.validateInputs?.({ ...inputs, editAuthorization }), { ok: true });
    await entry.invoke({ operationId: "single-bridge-item", inputs: { ...inputs, editAuthorization }, reservedEffects: [] });
    assert.deepEqual(seen.at(-1)?.editAuthorization, editAuthorization, entry.bindingKey);
  }

  for (const [rawDir, canonical] of [
    ["east", "E"],
    ["north-west", "NW"],
    [" s ", "S"],
  ] as const) {
    seenExplore.length = 0;
    const res = (await explore.invoke({
      operationId: `op-dir-${canonical}`,
      inputs: { direction: rawDir, distance: 4, editAuthorization: { dig: false } },
      reservedEffects: [],
    })) as { receipt: { status: string } };
    assert.equal(res.receipt.status, "completed", rawDir);
    assert.equal(seenExplore[0]?.direction, canonical, rawDir);
    assert.equal(seenExplore[0]?.editAuthorization, undefined, rawDir);
  }
});

test("only strictly read-only zero-effect observation templates expose readOnly: true and propagate it through bindings and port", async () => {
  const templates = createMinecraftBaseTemplates({
    actions: {} as never,
    environment: () => ENVIRONMENT,
    now: () => NOW,
  });
  const readOnlyKeys = templates
    .filter((entry) => entry.readOnly === true)
    .map((entry) => entry.bindingKey)
    .sort();
  assert.deepEqual(readOnlyKeys, [
    "minecraft-mineflayer/base/entity_observe",
    "minecraft-mineflayer/base/find_item",
    "minecraft-mineflayer/base/inspect_box",
    "minecraft-mineflayer/base/player_status",
    "minecraft-mineflayer/base/spatial_query",
  ]);
  for (const entry of templates) {
    if (entry.readOnly === true) {
      assert.deepEqual(entry.effects, [], `${entry.bindingKey} must declare zero effects`);
    }
  }
  assert.equal(templates.length, 55);
  const travelTemplate = templates.find((entry) => entry.bindingKey === "minecraft-mineflayer/base/travel_to");
  const exploreTemplate = templates.find((entry) => entry.bindingKey === "minecraft-mineflayer/base/explore_toward");
  assert.ok(travelTemplate !== undefined && exploreTemplate !== undefined);
  assert.match(travelTemplate.preconditions.join("\n"), /<=4 blocks.*solid_terrain_ahead/i);
  assert.match(travelTemplate.preconditions.join("\n"), /block\.excavate/);
  assert.doesNotMatch(travelTemplate.preconditions.join("\n"), /bounded 3D plan|through-rock channel/i);
  assert.doesNotMatch(exploreTemplate.preconditions.join("\n"), /through-rock channel/i);
  const writableSpotChecks = [
    "minecraft-mineflayer/base/shield_guard",
    "minecraft-mineflayer/base/toss",
    "minecraft-mineflayer/base/look",
    "minecraft-mineflayer/base/furnace",
    "minecraft-mineflayer/base/travel_to",
    "minecraft-mineflayer/base/pickup",
    "minecraft-mineflayer/base/gather",
  ];
  for (const key of writableSpotChecks) {
    const match = templates.find((entry) => entry.bindingKey === key);
    assert.ok(match !== undefined, `missing template ${key}`);
    assert.notEqual(match.readOnly, true, `${key} must not be marked readOnly`);
  }

  const { createMinecraftBaseImplementations } = await import("../src/base/binding.ts");
  const { createMinecraftOperationPort } = await import("../src/operations/port.ts");
  const sampleTemplates = [
    templates.find((entry) => entry.bindingKey === "minecraft-mineflayer/base/find_item")!,
    templates.find((entry) => entry.bindingKey === "minecraft-mineflayer/base/toss")!,
  ];
  const identities = sampleTemplates.map((template, index) => ({
    registrationId: `reg-${index}`,
    providerRegistrationRevision: "rev-1",
    bindingKey: template.bindingKey,
    implementationId: template.implementationId,
    implementationVersion: template.implementationVersion,
  }));
  const materialized = createMinecraftBaseImplementations(
    sampleTemplates.map((template, index) => ({
      declaration: {} as never,
      registration: {} as never,
      template,
      identity: identities[index]!,
    }))
  );
  assert.equal(materialized[0]?.readOnly, true);
  assert.equal(materialized[1]?.readOnly, undefined);

  const port = createMinecraftOperationPort({
    binding: { portId: "p1", scopeId: "s1" },
    ledger: {} as never,
    implementations: materialized,
    getEnvironment: async () => ({
      adapterId: "minecraft-mineflayer",
      gameVersion: { scheme: "minecraft-java", value: "1.20.1" },
      environmentRevision: "rev-1",
    }),
    now: () => NOW,
  });
  const findImpl = await port.getBaseImplementation(identities[0]!);
  const tossImpl = await port.getBaseImplementation(identities[1]!);
  assert.equal(findImpl?.readOnly, true);
  assert.equal(tossImpl?.readOnly, undefined);
});
