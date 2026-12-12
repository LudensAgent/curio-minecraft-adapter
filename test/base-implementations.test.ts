/**
 * E1: real Base templates over the real B05 action runtime, plus the exact
 * binding map and duplicate-identity rejection.
 */

import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createMinecraftBaseImplementations,
  createMinecraftBaseTemplates,
  planMinecraftBaseBindings,
  type MinecraftBaseBinding,
  type MinecraftBaseTemplate,
  type ParsedMinecraftBaseDeclaration,
} from "../src/base/index.ts";
import {
  MinecraftBaseTemplateInputError,
  readMinecraftBlockMineInput,
  readMinecraftBlockPlaceInput,
  readMinecraftMoveStepInput,
} from "../src/base/templates.ts";
import { validationOf } from "../src/base/input.ts";
import type { MinecraftActionResult } from "../src/actions/types.ts";
import type { MinecraftAdapter } from "../src/index.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
  type ActionFakeBot,
  type ActionTransport,
} from "./fixtures/action-owner.ts";
import {
  BASE_PROVIDER_ID,
  readBaseAssets,
  registrationFor,
} from "./fixtures/base-assets.ts";

async function declarations(): Promise<
  readonly ParsedMinecraftBaseDeclaration[]
> {
  return (await readBaseAssets()).declarations;
}

function floor(
  from: { x: number; z: number },
  to: { x: number; z: number },
  y = 63
) {
  const blocks = [];
  for (let x = Math.min(from.x, to.x); x <= Math.max(from.x, to.x); x += 1) {
    for (let z = Math.min(from.z, to.z); z <= Math.max(from.z, to.z); z += 1) {
      blocks.push(block("stone", { x, y, z }));
    }
  }
  return blocks;
}

interface Harness {
  readonly adapter: MinecraftAdapter;
  readonly bot: ActionFakeBot;
  readonly templates: readonly MinecraftBaseTemplate[];
}

async function harness(
  transport: ActionTransport
): Promise<Harness> {
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  return {
    adapter,
    bot,
    templates: createMinecraftBaseTemplates({ actions: adapter.actions }),
  };
}

function template(
  templates: readonly MinecraftBaseTemplate[],
  implementationId: string
): MinecraftBaseTemplate {
  const found = templates.find(
    (entry) => entry.implementationId === implementationId
  );
  assert.ok(found, `missing template ${implementationId}`);
  return found;
}

async function invoke(
  entry: MinecraftBaseTemplate,
  inputs: Readonly<Record<string, unknown>>
): Promise<{ receipt: { status: string }; output: Record<string, unknown> }> {
  const outcome = await entry.invoke({
    operationId: "op.test",
    inputs,
    reservedEffects: [],
  });
  assert.ok("receipt" in outcome, "template must return its receipt");
  assert.ok("output" in outcome, "template must return a domain output");
  return outcome as {
    receipt: { status: string };
    output: Record<string, unknown>;
  };
}

test("block.mine reports the exact cell, observed block and a strict effect", async () => {
  const transport = createActionTransport({
    blocks: [block("dirt", { x: 2, y: 64, z: 0 })],
  });
  const { adapter, templates } = await harness(transport);
  const mine = template(templates, "minecraft.base.dig_block");

  assert.deepEqual(mine.declareEffects!({ position: { x: 2, y: 64, z: 0 } }), [
    { effectKey: "block:edit", amount: 1 },
  ]);
  const result = await invoke(mine, {
    position: { x: 2, y: 64, z: 0 },
    expectedBlock: "dirt",
  });
  assert.equal(result.receipt.status, "completed");
  assert.equal(result.output.status, "completed");
  assert.equal(result.output.accepted, true);
  assert.equal(result.output.started, true);
  assert.equal(result.output.observedOutcome, "confirmed");
  assert.equal(result.output.attribution, "exact_target_effect");
  assert.equal(result.output.effectsKnown, true);
  assert.deepEqual(result.output.position, { x: 2, y: 64, z: 0 });
  assert.equal(result.output.expectedBlock, "dirt");
  assert.equal(result.output.observedBlock, "air");
  assert.equal(
    Array.isArray(result.output.evidenceRefs) &&
      (result.output.evidenceRefs as unknown[]).length > 0,
    true
  );
  await adapter.shutdown();
});

test("block.place reports the placed block and measured consumption", async () => {
  const transport = createActionTransport({
    blocks: [
      block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
      block("stone", { x: 1, y: 63, z: 0 }),
    ],
    items: [{ name: "dirt", count: 4, slot: 36 }],
  });
  const { adapter, templates } = await harness(transport);
  const place = template(templates, "minecraft.base.place_block");

  assert.deepEqual(
    place.declareEffects!({
      position: { x: 1, y: 64, z: 0 },
      item: "dirt",
      inventorySlot: 36,
      support: { x: 1, y: 63, z: 0 },
      face: "up",
    }),
    [
      { effectKey: "block:edit", amount: 1 },
      { effectKey: "item:dirt", amount: 1 },
    ]
  );
  const result = await invoke(place, {
    position: { x: 1, y: 64, z: 0 },
    item: "dirt",
    inventorySlot: 36,
    support: { x: 1, y: 63, z: 0 },
    face: "up",
  });
  assert.equal(result.receipt.status, "completed");
  assert.equal(result.output.placedBlock, "dirt");
  assert.equal(result.output.consumed, 1);
  assert.equal(result.output.effectsKnown, true);
  assert.equal(result.output.item, "dirt");
  await adapter.shutdown();
});

test("move.step reports measured displacement and declares no effects", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: -4 }, { x: 0, z: 1 }),
  });
  const { adapter, templates } = await harness(transport);
  const step = template(templates, "minecraft.base.step");
  assert.deepEqual(step.declareEffects!({ direction: "N", distance: 1 }), []);

  const result = await invoke(step, { direction: "N", distance: 1 });
  assert.equal(result.receipt.status, "completed");
  assert.equal(result.output.requestedDistance, 1);
  assert.ok(
    typeof result.output.travelled === "number" &&
      result.output.travelled >= 0.85,
    `expected measured travel, got ${String(result.output.travelled)}`
  );
  assert.ok(result.output.position);
  await adapter.shutdown();
});

test("input validation rejects unknown fields and ranges before dispatch", async () => {
  const transport = createActionTransport();
  const { adapter, templates } = await harness(transport);
  const mine = template(templates, "minecraft.base.dig_block");
  const place = template(templates, "minecraft.base.place_block");
  const step = template(templates, "minecraft.base.step");

  const cases = [
    {
      label: "unknown key",
      template: mine,
      inputs: { position: { x: 0, y: 0, z: 0 }, effect: "x" },
    },
    {
      label: "fractional coordinate",
      template: mine,
      inputs: { position: { x: 0.5, y: 64, z: 0 } },
    },
    {
      label: "tool slot out of range",
      template: mine,
      inputs: {
        position: { x: 0, y: 64, z: 0 },
        tool: { item: "diamond_pickaxe", inventorySlot: 46 },
      },
    },
    {
      label: "face enum",
      template: place,
      inputs: {
        position: { x: 1, y: 64, z: 0 },
        item: "dirt",
        support: { x: 0, y: 64, z: 0 },
        face: "upward",
      },
    },
    {
      label: "distance bound",
      template: step,
      inputs: { direction: "N", distance: 9 },
    },
    {
      label: "timeout bound",
      template: step,
      inputs: { direction: "N", distance: 1, timeoutMs: 0 },
    },
  ] as const;

  for (const testCase of cases) {
    const validation = testCase.template.validateInputs!(testCase.inputs);
    assert.equal(validation.ok, false, testCase.label);
    if (!validation.ok) {
      assert.equal(validation.code, "invalid_input", testCase.label);
    }
    assert.deepEqual(
      testCase.template.declareEffects!(testCase.inputs),
      [],
      testCase.label
    );
  }

  assert.throws(
    () => readMinecraftBlockMineInput({ position: { x: 0, y: 0, z: 0 }, x: 1 }),
    /is not a supported input/
  );
  await adapter.shutdown();
});

test("the exact binding map materializes five-field implementations", async () => {
  const parsed = await declarations();
  const transport = createActionTransport();
  const { adapter, templates } = await harness(transport);
  const registrations = parsed.map((declaration) =>
    registrationFor(declaration)
  );
  const bindings = planMinecraftBaseBindings({
    providerId: BASE_PROVIDER_ID,
    declarations: parsed,
    registrations,
    templates,
  });
  assert.equal(bindings.length, 55);
  const implementations = createMinecraftBaseImplementations(bindings);
  assert.deepEqual(
    implementations.map((entry) => entry.identity),
    registrations.map((registration) => ({
      registrationId: registration.registrationId,
      providerRegistrationRevision: registration.providerRegistrationRevision,
      bindingKey: registration.implementation.bindingKey,
      implementationId: registration.implementation.implementationId,
      implementationVersion: registration.implementation.implementationVersion,
    }))
  );
  await adapter.shutdown();
});

test("the binding map fails closed on missing, mismatched and ambiguous entries", async () => {
  const parsed = await declarations();
  const transport = createActionTransport();
  const { adapter, templates } = await harness(transport);
  const registrations = parsed.map((declaration) =>
    registrationFor(declaration)
  );
  const mineIndex = parsed.findIndex(
    (declaration) => declaration.definition.skillId === "block.mine"
  );
  const mine = parsed[mineIndex]!;
  const mineRegistration = registrations[mineIndex]!;

  const cases: Array<{
    label: string;
    input: Parameters<typeof planMinecraftBaseBindings>[0];
    code: string;
  }> = [
    {
      label: "missing registration",
      input: {
        providerId: BASE_PROVIDER_ID,
        declarations: parsed,
        registrations: registrations.slice(1),
        templates,
      },
      code: "registration_missing",
    },
    {
      label: "unexpected registration",
      input: {
        providerId: BASE_PROVIDER_ID,
        declarations: parsed.slice(1),
        registrations,
        templates,
      },
      code: "unexpected_registration",
    },
    {
      label: "binding mismatch",
      input: {
        providerId: BASE_PROVIDER_ID,
        declarations: parsed,
        registrations: registrations.map((registration, index) =>
          index === 0
            ? {
                ...registration,
                implementation: {
                  ...registration.implementation,
                  bindingKey: "minecraft-mineflayer/base/other",
                },
              }
            : registration
        ),
        templates,
      },
      code: "registration_mismatch",
    },
    {
      label: "content hash mismatch",
      input: {
        providerId: BASE_PROVIDER_ID,
        declarations: parsed,
        registrations: registrations.map((registration, index) =>
          index === 0
            ? {
                ...registration,
                ref: { ...registration.ref, contentHash: `sha256:${"a".repeat(64)}` },
              }
            : registration
        ),
        templates,
      },
      code: "registration_mismatch",
    },
    {
      label: "missing template",
      input: {
        providerId: BASE_PROVIDER_ID,
        declarations: [mine],
        registrations: [mineRegistration],
        templates: templates.filter(
          (entry) => entry.implementationId !== "minecraft.base.dig_block"
        ),
      },
      code: "template_missing",
    },
    {
      label: "duplicate template",
      input: {
        providerId: BASE_PROVIDER_ID,
        declarations: [mine],
        registrations: [mineRegistration],
        templates: [...templates, templates[0]!],
      },
      code: "duplicate_template",
    },
  ];

  for (const testCase of cases) {
    assert.throws(
      () => planMinecraftBaseBindings(testCase.input),
      (error: unknown) => (error as { code?: string }).code === testCase.code,
      testCase.label
    );
  }
  for (const providerId of ["", "   ", 1]) {
    assert.throws(
      () =>
        planMinecraftBaseBindings({
          providerId: providerId as never,
          declarations: [mine],
          registrations: [mineRegistration],
          templates,
        }),
      (error: unknown) =>
        (error as { code?: string }).code === "invalid_provider_id",
      `providerId ${String(providerId)}`
    );
  }
  await adapter.shutdown();
});

test("the adapter constructor rejects duplicate five-field identities", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const identity = {
    registrationId: "reg.dup",
    providerRegistrationRevision: "rev.dup",
    bindingKey: "binding.dup",
    implementationId: "impl.dup",
    implementationVersion: "1.0.0",
  };
  const implementation = {
    identity,
    invoke: () => assert.fail("must not be invoked"),
  };
  assert.throws(
    () =>
      createActionAdapter(transport, {
        baseImplementations: [implementation, { ...implementation }],
      }),
    (error: unknown) =>
      (error as { code?: string }).code === "invalid_config"
  );
  assert.throws(
    () =>
      createActionAdapter(transport, {
        baseImplementations: [
          {
            identity: { ...identity, bindingKey: "" },
            invoke: () => assert.fail("must not be invoked"),
          },
        ],
      }),
    (error: unknown) =>
      (error as { code?: string }).code === "invalid_config"
  );
  await adapter.shutdown();
});

test("bindings keep old registrations addressable by their exact identity", async () => {
  const parsed = await declarations();
  const mine = parsed[0]!;
  const transport = createActionTransport();
  const { adapter, templates } = await harness(transport);
  const current = registrationFor(mine);
  // The two registrations represent different exact SkillRefs; the current
  // package declaration only covers 1.0.0, so both declarations are supplied
  // by a trusted catalog that still serves the older version.
  const olderDeclaration = {
    ...mine,
    definition: { ...mine.definition, version: "0.9.0" },
  };
  const older = registrationFor(olderDeclaration, {
    registrationId: "base:older",
    status: "disabled",
  });
  const bindings: readonly MinecraftBaseBinding[] = planMinecraftBaseBindings({
    providerId: BASE_PROVIDER_ID,
    declarations: [mine, olderDeclaration],
    registrations: [current, older],
    templates,
  });
  assert.deepEqual(
    bindings.map((binding) => binding.registration.status),
    ["registered", "disabled"]
  );
  assert.notEqual(
    bindings[0]!.identity.registrationId,
    bindings[1]!.identity.registrationId
  );
  await adapter.shutdown();
});

test("the binding map rejects duplicate declarations and registrations", async () => {
  const parsed = await declarations();
  const transport = createActionTransport();
  const { adapter, templates } = await harness(transport);
  const mine = parsed[0]!;
  const registration = registrationFor(mine);

  const cases: Array<{
    label: string;
    input: Parameters<typeof planMinecraftBaseBindings>[0];
    code: string;
  }> = [
    {
      label: "duplicate declaration",
      input: {
        providerId: BASE_PROVIDER_ID,
        declarations: [mine, mine],
        registrations: [registration],
        templates,
      },
      code: "duplicate_declaration",
    },
    {
      label: "duplicate registration",
      input: {
        providerId: BASE_PROVIDER_ID,
        declarations: [mine],
        registrations: [
          registration,
          { ...registration, registrationId: "other-registration" },
        ],
        templates,
      },
      code: "duplicate_registration",
    },
    {
      label: "contract mismatch",
      input: {
        providerId: BASE_PROVIDER_ID,
        declarations: [mine],
        registrations: [
          { ...registration, contract: { id: "other.contract", version: "1" } },
        ],
        templates,
      },
      code: "registration_mismatch",
    },
    {
      label: "foreign provider",
      input: {
        providerId: BASE_PROVIDER_ID,
        declarations: [mine],
        registrations: [{ ...registration, providerId: "provider.other" }],
        templates,
      },
      code: "provider_mismatch",
    },
    {
      label: "missing registration id",
      input: {
        providerId: BASE_PROVIDER_ID,
        declarations: [mine],
        registrations: [{ ...registration, registrationId: "" }],
        templates,
      },
      code: "registration_mismatch",
    },
    {
      label: "wrong provider revision",
      input: {
        providerId: BASE_PROVIDER_ID,
        declarations: [mine],
        registrations: [
          {
            ...registration,
            providerRegistrationRevision: `sha256:${"a".repeat(64)}`,
          },
        ],
        templates,
      },
      code: "revision_mismatch",
    },
    {
      label: "contract version mismatch",
      input: {
        providerId: BASE_PROVIDER_ID,
        declarations: [mine],
        registrations: [
          {
            ...registration,
            contract: {
              id: registration.contract.id,
              version: "2",
            },
          },
        ],
        templates,
      },
      code: "registration_mismatch",
    },
    {
      label: "implementation id mismatch",
      input: {
        providerId: BASE_PROVIDER_ID,
        declarations: [mine],
        registrations: [
          {
            ...registration,
            implementation: {
              ...registration.implementation,
              implementationId: "minecraft.base.other",
            },
          },
        ],
        templates,
      },
      code: "registration_mismatch",
    },
    {
      label: "implementation version mismatch",
      input: {
        providerId: BASE_PROVIDER_ID,
        declarations: [mine],
        registrations: [
          {
            ...registration,
            implementation: {
              ...registration.implementation,
              implementationVersion: "9.9.9",
            },
          },
        ],
        templates,
      },
      code: "registration_mismatch",
    },
  ];
  for (const testCase of cases) {
    assert.throws(
      () => planMinecraftBaseBindings(testCase.input),
      (error: unknown) => (error as { code?: string }).code === testCase.code,
      testCase.label
    );
  }

  await adapter.shutdown();
});

test("template construction rejects a missing action body", () => {
  assert.throws(
    () => createMinecraftBaseTemplates(null as never),
    /B05 action port/
  );
  assert.throws(
    () => createMinecraftBaseTemplates({} as never),
    /B05 action port/
  );
  assert.throws(
    () => createMinecraftBaseTemplates(5 as never),
    /B05 action port/
  );
});

test("strict input readers reject every malformed field and bound", () => {
  const mine = [
    null,
    { position: { x: "0", y: 0, z: 0 } },
    { position: { x: 0, y: 0, z: 0 }, expectedBlock: "" },
    { position: { x: 0, y: 0, z: 0 }, expectedBlock: 1 },
    { position: { x: 0, y: 0, z: 0 }, tool: { item: 1 } },
    { position: { x: 0, y: 0, z: 0 }, timeoutMs: "1" },
    { position: { x: 0, y: 0, z: 0 }, expectedStateId: -1 },
    { position: { x: 0, y: 0, z: 0 }, tool: "pickaxe" },
    { position: { x: 0, y: 0, z: 0 }, tool: {} },
    {
      position: { x: 0, y: 0, z: 0 },
      tool: { item: "pickaxe", inventorySlot: 46 },
    },
    { position: { x: 0, y: 0, z: 0 }, timeoutMs: 0 },
    { position: { y: 0, z: 0 } },
    { position: { x: 0.5, y: 0, z: 0 } },
    { position: { x: 0, y: 0, z: 0 }, expectedBlock: "dirt", extra: true },
  ] as const;
  const place = [
    {
      position: { x: 1, y: 64, z: 0 },
      item: 1,
      support: { x: 0, y: 64, z: 0 },
      face: "east",
    },
    {
      position: { x: 1, y: 64, z: 0 },
      item: "",
      support: { x: 0, y: 64, z: 0 },
      face: "east",
    },
    {
      position: { x: 1, y: 64, z: 0 },
      item: "dirt",
      support: { x: 0, y: 64, z: 0 },
      face: "east",
      inventorySlot: -1,
    },
    {
      position: { x: 1, y: 64, z: 0 },
      item: "dirt",
      support: { x: 0, y: 64, z: 0 },
      face: "east",
      expectedPlacedBlock: "",
    },
    {
      position: { x: 1, y: 64, z: 0 },
      item: "dirt",
      support: { x: 0, y: 64, z: 0 },
      face: "east",
      timeoutMs: 10_001,
    },
    {
      position: { x: 1, y: 64, z: 0 },
      item: "dirt",
      support: { x: 0, y: 61, z: 0 },
    },
  ] as const;
  const step = [
    { direction: "N", distance: Number.NaN },
    { direction: "N", distance: "1" },
    { direction: "N", distance: 1, maxDurationMs: 50 },
    { direction: "N", distance: 1, maxDurationMs: "50" },
    { direction: "N", distance: 1, timeoutMs: 8_001 },
    { direction: "X", distance: 1 },
    {},
  ] as const;

  const isInputError = (error: unknown) =>
    error instanceof MinecraftBaseTemplateInputError;
  for (const value of mine) {
    assert.throws(() => readMinecraftBlockMineInput(value as never), isInputError);
  }
  for (const value of place) {
    assert.throws(
      () => readMinecraftBlockPlaceInput(value as never),
      isInputError
    );
  }
  for (const value of step) {
    assert.throws(() => readMinecraftMoveStepInput(value as never), isInputError);
  }

  assert.deepEqual(
    readMinecraftBlockMineInput({
      position: { x: 0, y: 0, z: 0 },
      tool: { item: "pickaxe" },
    }),
    { position: { x: 0, y: 0, z: 0 }, tool: { item: "pickaxe" } }
  );
  // block.place derives the unique orthogonal partner when only face or only adjacent support is given.
  assert.deepEqual(
    readMinecraftBlockPlaceInput({
      position: { x: 1, y: 64, z: 0 },
      item: "dirt",
      face: "east",
    }),
    {
      position: { x: 1, y: 64, z: 0 },
      item: "dirt",
      support: { x: 0, y: 64, z: 0 },
      face: "east",
    }
  );
  assert.deepEqual(
    readMinecraftBlockPlaceInput({
      position: { x: 1, y: 64, z: 0 },
      item: "dirt",
      support: { x: 0, y: 64, z: 0 },
    }),
    {
      position: { x: 1, y: 64, z: 0 },
      item: "dirt",
      support: { x: 0, y: 64, z: 0 },
      face: "east",
    }
  );
  assert.throws(() =>
    readMinecraftMoveStepInput({ direction: "N", distance: 0.1 })
  );
});

function syntheticReceipt(
  overrides: Partial<MinecraftActionResult> = {}
): MinecraftActionResult {
  return {
    actionId: "action.test",
    actionType: "mine_cell",
    status: "completed",
    acceptedAt: 1,
    startedAt: 1,
    returnedAt: 2,
    sourceEpoch: 1,
    environmentRevision: "env",
    worldIdentity: "world",
    worldGeneration: "gen",
    ownerId: "owner",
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
    beforeCaptureId: null,
    afterCaptureId: null,
    sourceEventIds: [],
    eventSequences: [],
    evidenceRefs: [],
    resourceChanges: [],
    controlState: null,
    diagnostics: [],
    summary: "synthetic",
    ...overrides,
  } as MinecraftActionResult;
}

test("outputs omit unknown optional fields instead of inventing values", async () => {
  const receipts: Record<string, MinecraftActionResult> = {
    mine: syntheticReceipt({
      observedEffects: [
        {
          kind: "block.identity",
          target: "2,64,0",
          observed: null,
          source: "readback",
          observedAt: 2,
        },
      ],
    }),
    place: syntheticReceipt({ actionType: "place_cell" }),
    step: syntheticReceipt({
      actionType: "move_step",
      status: "unknown",
      effectsKnown: false,
      attribution: "unknown",
      observedOutcome: "unknown",
    }),
  };
  const templates = createMinecraftBaseTemplates({
    actions: {
      mineCell: async () => receipts.mine!,
      placeCell: async () => receipts.place!,
      moveStep: async () => receipts.step!,
    },
  });
  const mine = template(templates, "minecraft.base.dig_block");
  const place = template(templates, "minecraft.base.place_block");
  const step = template(templates, "minecraft.base.step");

  const mineOutcome = await invoke(mine, { position: { x: 2, y: 64, z: 0 } });
  assert.deepEqual(Object.keys(mineOutcome.output).sort(), [
    "accepted",
    "attribution",
    "effectsKnown",
    "evidenceRefs",
    "observedOutcome",
    "position",
    "started",
    "status",
  ]);
  assert.equal(mineOutcome.output.observedBlock, undefined);

  const placeOutcome = await invoke(place, {
    position: { x: 1, y: 64, z: 0 },
    item: "dirt",
    support: { x: 0, y: 64, z: 0 },
    face: "east",
  });
  assert.equal(placeOutcome.output.placedBlock, undefined);
  assert.equal(placeOutcome.output.consumed, undefined);
  assert.equal(placeOutcome.output.stopReason, undefined);

  const stepOutcome = await invoke(step, { direction: "N", distance: 1 });
  assert.equal(stepOutcome.output.travelled, undefined);
  assert.equal(stepOutcome.output.progress, undefined);
  assert.equal(stepOutcome.output.lateral, undefined);
  assert.equal(stepOutcome.output.position, undefined);
  assert.equal(stepOutcome.output.stopReason, undefined);
});

test("output readers ignore unrelated, malformed and incomplete evidence", async () => {
  const receipts: Record<string, MinecraftActionResult> = {
    mine: syntheticReceipt({
      observedEffects: [
        {
          kind: "block.identity",
          target: "other,cell,0",
          observed: { name: "stone" },
          source: "readback",
          observedAt: 2,
        },
        {
          kind: "block.identity",
          target: "2,64,0",
          observed: { name: "" },
          source: "readback",
          observedAt: 2,
        },
      ],
    }),
    place: syntheticReceipt({
      actionType: "place_cell",
      resourceChanges: [
        { item: "dirt", before: 4, after: null, delta: null },
      ],
    }),
    step: syntheticReceipt({
      actionType: "move_step",
      observedEffects: [
        {
          kind: "self.position",
          target: "self",
          observed: null,
          source: "readback",
          observedAt: 2,
        },
        {
          kind: "self.position",
          target: "self",
          observed: { start: {}, end: null },
          source: "readback",
          observedAt: 2,
        },
      ],
    }),
  };
  const templates = createMinecraftBaseTemplates({
    actions: {
      mineCell: async () => receipts.mine!,
      placeCell: async () => receipts.place!,
      moveStep: async () => receipts.step!,
    },
  });
  const mine = template(templates, "minecraft.base.dig_block");
  const place = template(templates, "minecraft.base.place_block");
  const step = template(templates, "minecraft.base.step");

  const mineOutcome = await invoke(mine, { position: { x: 2, y: 64, z: 0 } });
  assert.equal(mineOutcome.output.observedBlock, undefined);
  const placeOutcome = await invoke(place, {
    position: { x: 1, y: 64, z: 0 },
    item: "dirt",
    support: { x: 0, y: 64, z: 0 },
    face: "east",
  });
  assert.equal(placeOutcome.output.consumed, undefined);
  assert.equal(placeOutcome.output.placedBlock, undefined);
  const stepOutcome = await invoke(step, { direction: "N", distance: 1 });
  assert.equal(stepOutcome.output.position, undefined);
  assert.equal(stepOutcome.output.travelled, undefined);

  const malformed = createMinecraftBaseTemplates({
    actions: {
      mineCell: async () =>
        syntheticReceipt({
          observedEffects: [
            {
              kind: "block.identity",
              target: "2,64,0",
              observed: { name: 5 },
              source: "readback",
              observedAt: 2,
            },
          ],
        }),
      placeCell: async () => syntheticReceipt({ actionType: "place_cell" }),
      moveStep: async () =>
        syntheticReceipt({
          actionType: "move_step",
          observedEffects: [
            {
              kind: "world.support_block",
              target: "0,63,0",
              observed: "stone",
              source: "readback",
              observedAt: 2,
            },
            {
              kind: "self.position",
              target: "self",
              observed: { start: {}, end: { x: "0", y: 0, z: 0 } },
              source: "readback",
              observedAt: 2,
            },
          ],
        }),
    },
  });
  assert.equal(
    (await invoke(template(malformed, "minecraft.base.dig_block"), {
      position: { x: 2, y: 64, z: 0 },
    })).output.observedBlock,
    undefined
  );
  assert.equal(
    (await invoke(template(malformed, "minecraft.base.step"), {
      direction: "N",
      distance: 1,
    })).output.position,
    undefined
  );
});

test("a throwing input hook rejects before dispatch without a ledger record", async () => {
  const directory = await mkdtemp(join(tmpdir(), "b12-port-"));
  const transport = createActionTransport();
  const identity = {
    registrationId: "reg.throw",
    providerRegistrationRevision: "rev.throw",
    bindingKey: "binding.throw",
    implementationId: "impl.throw",
    implementationVersion: "1.0.0",
  };
  const adapter = createActionAdapter(transport, {
    operationLedger: { directory },
    baseImplementations: [
      {
        identity,
        validateInputs: () => {
          throw new Error("validation defect");
        },
        invoke: () => assert.fail("a rejected validation must not invoke"),
      },
    ],
  });
  await startActionAdapter(adapter, transport);
  try {
    const port = adapter.getSkillAdapterPort({
      portId: "port.throw",
      scopeId: "scope.throw",
    });
    const implementation = await port.getBaseImplementation(identity);
    assert.ok(implementation);
    const result = await implementation.invoke({
      operationId: "op.throw",
      implementation: identity,
      inputs: {},
      reservedEffects: [],
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.error?.code, "input_validation_error");
    assert.equal(result.effectsKnown, true);
    assert.equal(
      (await port.getOperationStatus?.("op.throw"))?.status,
      "unknown"
    );
  } finally {
    await adapter.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the port exposes read-only input validation before admission", async () => {
  const directory = await mkdtemp(join(tmpdir(), "b12-validate-"));
  const transport = createActionTransport();
  const identity = {
    registrationId: "reg.validate",
    providerRegistrationRevision: "rev.validate",
    bindingKey: "binding.validate",
    implementationId: "impl.validate",
    implementationVersion: "1.0.0",
  };
  const adapter = createActionAdapter(transport, {
    operationLedger: { directory },
    baseImplementations: [
      {
        identity,
        validateInputs: (inputs) =>
          validationOf(() => readMinecraftBlockMineInput(inputs)),
        invoke: () => assert.fail("validation must not invoke"),
      },
      {
        identity: { ...identity, implementationId: "impl.no_validation" },
        invoke: () => assert.fail("validation must not invoke"),
      },
      {
        identity: { ...identity, implementationId: "impl.no_field" },
        validateInputs: () => ({
          ok: false,
          code: "invalid_input",
          message: "the reader reported no field",
        }),
        invoke: () => assert.fail("validation must not invoke"),
      },
    ],
  });
  await startActionAdapter(adapter, transport);
  try {
    const port = adapter.getSkillAdapterPort({
      portId: "port.validate",
      scopeId: "scope.validate",
    });
    const valid = await port.validateInputs!({
      implementation: identity,
      inputs: { position: { x: 2, y: 64, z: 0 } },
    });
    assert.deepEqual(valid, { valid: true, issues: [] });

    const invalid = await port.validateInputs!({
      implementation: identity,
      inputs: { position: { x: 2.5, y: 64, z: 0 } },
    });
    assert.equal(invalid.valid, false);
    assert.equal(invalid.issues[0]?.path, "inputs.position.x");
    assert.match(invalid.issues[0]?.message ?? "", /integer coordinate/);

    const unknown = await port.validateInputs!({
      implementation: { ...identity, implementationId: "impl.missing" },
      inputs: {},
    });
    assert.equal(unknown.valid, false);
    assert.equal(unknown.issues[0]?.path, "implementation");

    const unchecked = await port.validateInputs!({
      implementation: { ...identity, implementationId: "impl.no_validation" },
      inputs: {},
    });
    assert.deepEqual(unchecked, { valid: true, issues: [] });

    const fieldless = await port.validateInputs!({
      implementation: { ...identity, implementationId: "impl.no_field" },
      inputs: {},
    });
    assert.equal(fieldless.valid, false);
    assert.equal(fieldless.issues[0]?.path, "inputs");

    // Validation is read-only: no ledger record or file was created.
    assert.deepEqual(await readdir(directory).catch(() => []), []);
  } finally {
    await adapter.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("declareEffects does not hide a non-input defect", async () => {
  const transport = createActionTransport();
  const { adapter, templates } = await harness(transport);
  const mine = template(templates, "minecraft.base.dig_block");
  const place = template(templates, "minecraft.base.place_block");
  const hostile = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error("hostile keys");
      },
      getOwnPropertyDescriptor() {
        return { enumerable: true, configurable: true };
      },
    }
  );
  assert.throws(
    () => mine.declareEffects!(hostile as never),
    /hostile keys/
  );
  assert.throws(
    () => place.declareEffects!(hostile as never),
    /hostile keys/
  );
  assert.throws(
    () => mine.validateInputs!(hostile as never),
    /hostile keys/
  );
  await adapter.shutdown();
});

test("optional inputs and a cancellation signal reach the bounded action", async () => {
  const transport = createActionTransport({
    blocks: [
      block("dirt", { x: 2, y: 64, z: 0 }),
      block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
      block("stone", { x: 0, y: 64, z: 0 }),
      ...floor({ x: 0, z: -4 }, { x: 0, z: 1 }),
    ],
    items: [{ name: "dirt", count: 4, slot: 36 }],
  });
  const { adapter, templates } = await harness(transport);
  const signal = new AbortController().signal;
  const mine = template(templates, "minecraft.base.dig_block");
  const place = template(templates, "minecraft.base.place_block");
  const step = template(templates, "minecraft.base.step");

  const mineOutcome = await mine.invoke({
    operationId: "op.optional.mine",
    inputs: {
      position: { x: 2, y: 64, z: 0 },
      expectedStateId: 1,
    },
    reservedEffects: [],
    signal,
  });
  assert.equal("receipt" in mineOutcome, true);

  const placeOutcome = await place.invoke({
    operationId: "op.optional.place",
    inputs: {
      position: { x: 1, y: 64, z: 0 },
      item: "dirt",
      inventorySlot: 36,
      support: { x: 0, y: 64, z: 0 },
      face: "east",
      expectedPlacedBlock: "dirt",
    },
    reservedEffects: [],
    signal,
  });
  assert.equal("receipt" in placeOutcome, true);

  const stepOutcome = await step.invoke({
    operationId: "op.optional.step",
    inputs: { direction: "N", distance: 1, maxDurationMs: 2_000 },
    reservedEffects: [],
    signal,
  });
  assert.equal("receipt" in stepOutcome, true);
  await adapter.shutdown();
});

test("implementations without optional hooks remain valid", async () => {
  const parsed = await declarations();
  const templates = createMinecraftBaseTemplates({
    actions: {
      mineCell: async () => syntheticReceipt(),
      placeCell: async () => syntheticReceipt(),
      moveStep: async () => syntheticReceipt(),
    },
  });
  // A trusted catalog template may omit the optional pre-dispatch hooks.
  const target = parsed[0]!;
  const template = templates.find(
    (entry) =>
      entry.bindingKey === target.implementation.bindingKey &&
      entry.implementationId === target.implementation.implementationId
  );
  assert.ok(template);
  const metadata = {
    ...template,
    declareEffects: undefined,
    validateInputs: undefined,
  };
  const bindings = planMinecraftBaseBindings({
    providerId: BASE_PROVIDER_ID,
    declarations: [parsed[0]!],
    registrations: [registrationFor(parsed[0]!)],
    templates: [metadata],
  });
  const implementations = createMinecraftBaseImplementations(bindings);
  assert.equal(implementations[0]!.declareEffects, undefined);
  assert.equal(implementations[0]!.validateInputs, undefined);
});

test("dismount template delegates recover=true to capabilities.dismountVehicle and fails closed when capability seam is missing", async () => {
  let received: unknown;
  const templatesWithCap = createMinecraftBaseTemplates({
    actions: {
      mineCell: async () => syntheticReceipt(),
      placeCell: async () => syntheticReceipt(),
      moveStep: async () => syntheticReceipt(),
      dismount: async () => syntheticReceipt({ actionType: "dismount" }),
    } as never,
    capabilities: () =>
      ({
        dismountVehicle: async (req: unknown) => {
          received = req;
          return {
            status: "completed",
            stopReason: null,
            summary: "dismounted and recovered oak_boat into inventory",
            startedAt: 10,
            returnedAt: 20,
            beforeCaptureId: "cap-1",
            afterCaptureId: "cap-2",
            actions: [],
            diagnostics: [],
            scope: null,
            position: { x: 1, y: 64, z: 2 },
            dismounted: true,
            recovered: true,
            vehicleEntityId: "5",
            recoveredItem: "oak_boat",
          };
        },
      }) as never,
    environment: () => ({
      worldIdentity: "world-1",
      worldGeneration: "gen-1",
      dimension: "overworld",
      sourceEpoch: 1,
      environmentRevision: "rev-1",
      ownerId: "bot-1",
    }),
    now: () => 25,
  });
  const dismount = template(templatesWithCap, "minecraft.base.dismount");
  const outcome = await invoke(dismount, { recover: true, recoverTimeoutMs: 4000 });
  assert.deepEqual(received, { recover: true, recoverTimeoutMs: 4000 });
  assert.equal(outcome.receipt.status, "completed");
  assert.equal(outcome.output.dismounted, true);
  assert.equal(outcome.output.recovered, true);
  assert.equal(outcome.output.vehicleEntityId, "5");
  assert.equal(outcome.output.recoveredItem, "oak_boat");
  assert.deepEqual(outcome.output.position, { x: 1, y: 64, z: 2 });

  const templatesWithoutCap = createMinecraftBaseTemplates({
    actions: {
      mineCell: async () => syntheticReceipt(),
      placeCell: async () => syntheticReceipt(),
      moveStep: async () => syntheticReceipt(),
      dismount: async () => syntheticReceipt({ actionType: "dismount" }),
    } as never,
  });
  const dismountNoCap = template(templatesWithoutCap, "minecraft.base.dismount");
  const rejected = await invoke(dismountNoCap, { recover: true });
  assert.equal(rejected.receipt.status, "rejected");
  assert.equal(rejected.receipt.stopReason, "capability_unavailable");
});
