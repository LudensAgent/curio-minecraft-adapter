/**
 * E0: every committed input/output contract parses under the K1 constraint
 * DSL, and the reader-enforced semantics agree with the contract for every
 * Base template.
 *
 * The first sweep derives boundary and out-of-range values from each contract
 * constraint and drives both the contract and the actual reader with them. A
 * constraint is only excluded with a recorded reason for a rule the DSL cannot
 * express (exclusive bounds, per-kind required fields).
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  readContractDefinition,
  validateDataValue,
  type ContractDefinition,
  type SkillDataSchema,
} from "@ludensagent/capabilities/validation/contracts";

import { createMinecraftBaseTemplates } from "../src/base/index.ts";
import { BASE_VALID_INPUTS } from "./fixtures/base-valid-inputs.ts";
import { readBaseAssets, readJson } from "./fixtures/base-assets.ts";

const templates = createMinecraftBaseTemplates({ actions: {} as never });

function templateFor(bindingKey: string) {
  const found = templates.find((entry) => entry.bindingKey === bindingKey);
  assert.ok(found, bindingKey);
  return found;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function setPath(
  value: Record<string, unknown>,
  path: readonly (string | number)[],
  next: unknown
): void {
  let current: unknown = value;
  for (const segment of path.slice(0, -1)) {
    current = Array.isArray(current)
      ? current[segment as number]
      : (current as Record<string, unknown>)[segment as string];
  }
  const last = path[path.length - 1]!;
  if (Array.isArray(current)) {
    current[last as number] = next;
  } else {
    (current as Record<string, unknown>)[last as string] = next;
  }
}

function contractAccepts(
  contract: ContractDefinition,
  value: unknown
): boolean {
  try {
    validateDataValue(contract.input, value, "inputs");
    return true;
  } catch {
    return false;
  }
}

function pathString(path: readonly (string | number)[]): string {
  return path.join(".");
}

/** Rules the constraint DSL cannot express; each one is reader-only. */
const EXCLUSIONS: Readonly<Record<string, string>> = {
  "minecraft-mineflayer/base/approach:arrival.radius:minimum":
    "a near radius must be greater than 0; the DSL has no exclusive bound",
  "minecraft-mineflayer/base/approach:arrival.kind:enum-member":
    "an exact arrival takes no radius",
  "minecraft-mineflayer/base/approach:target.kind:enum-member":
    "an entity target requires an entityId",
  "minecraft-mineflayer/base/build_apply_batch:steps.0.kind:enum-member":
    "each build batch step kind validates its own required fields",
  "minecraft-mineflayer/base/engage_entity:maxSwings:maximum":
    "single-target caps at 12 swings while multi-target caps at 32; mode-dependent bounds are reader-enforced",
  "minecraft-mineflayer/base/engage_entity:maxDurationMs:maximum":
    "single-target caps at 15000ms while multi-target caps at 30000ms; mode-dependent bounds are reader-enforced",
  "minecraft-mineflayer/base/explore_toward:distance:minimum":
    "distance must be greater than 0; the DSL has no exclusive bound",
  "minecraft-mineflayer/base/explore_toward:stop.maxDistance:minimum":
    "maxDistance must be greater than 0; the DSL has no exclusive bound",
  "minecraft-mineflayer/base/furnace:steps.0.kind:enum-member":
    "each step kind requires a different field set",
  "minecraft-mineflayer/base/furnace:steps.0.source.namespace:enum-member":
    "wait_output ignores source; other slot inputs cover the shared slot reader",
  "minecraft-mineflayer/base/furnace:steps.0.source.namespace:enum-outside":
    "wait_output ignores source; other slot inputs cover the shared slot reader",
  "minecraft-mineflayer/base/furnace:steps.0.source.slot:minimum":
    "wait_output ignores source; other slot inputs cover the shared slot reader",
  "minecraft-mineflayer/base/furnace:steps.0.source.slot:maximum":
    "wait_output ignores source; other slot inputs cover the shared slot reader",
  "minecraft-mineflayer/base/furnace:steps.0.destination.namespace:enum-member":
    "wait_output ignores destination; other slot inputs cover the shared slot reader",
  "minecraft-mineflayer/base/furnace:steps.0.destination.namespace:enum-outside":
    "wait_output ignores destination; other slot inputs cover the shared slot reader",
  "minecraft-mineflayer/base/furnace:steps.0.destination.slot:minimum":
    "wait_output ignores destination; other slot inputs cover the shared slot reader",
  "minecraft-mineflayer/base/furnace:steps.0.destination.slot:maximum":
    "wait_output ignores destination; other slot inputs cover the shared slot reader",
  "minecraft-mineflayer/base/interact:target.kind:enum-member":
    "an entity target requires an entityId",
  "minecraft-mineflayer/base/spatial_query:yBand.min:maximum":
    "yBand.min must be <= yBand.max; cross-field ordering is reader-enforced",
  "minecraft-mineflayer/base/spatial_query:yBand.max:minimum":
    "yBand.min must be <= yBand.max; cross-field ordering is reader-enforced",
  "minecraft-mineflayer/base/swim:mode:enum-member":
    "water_point and dry_shore require a target",
  "minecraft-mineflayer/base/travel_to:arrival.kind:enum-member":
    "exact takes no radius and reach-block requires a reach-block target",
  "minecraft-mineflayer/base/travel_to:target.kind:enum-member":
    "reach-block requires a matching arrival",
  "minecraft-mineflayer/base/use_item:target.kind:enum-member":
    "a block target requires a position",
  "minecraft-mineflayer/base/use_item:target.position.x:integer":
    "a self target ignores position; the block variant and other cells cover the shared cell reader",
  "minecraft-mineflayer/base/use_item:target.position.y:integer":
    "a self target ignores position; the block variant and other cells cover the shared cell reader",
  "minecraft-mineflayer/base/use_item:target.position.z:integer":
    "a self target ignores position; the block variant and other cells cover the shared cell reader",
};

interface Probe {
  readonly kind: string;
  readonly path: readonly (string | number)[];
  readonly value: unknown;
  readonly accepted: boolean;
}

function outsideEnumValue(
  values: readonly (string | number | boolean | null)[]
): unknown {
  return values.every((value) => typeof value === "string")
    ? "__outside__"
    : Math.max(...values.map((value) => Number(value))) + 1;
}

function probesFor(
  schema: SkillDataSchema,
  value: unknown,
  path: readonly (string | number)[]
): readonly Probe[] {
  if (schema.type === "object") {
    if (typeof value !== "object" || value === null) return [];
    const record = value as Record<string, unknown>;
    return Object.entries(schema.fields).flatMap(([key, field]) =>
      key in record
        ? probesFor(field, record[key], [...path, key])
        : []
    );
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) return [];
    const probes: Probe[] = [];
    if (schema.maxItems !== undefined) {
      probes.push({
        kind: "maxItems",
        path,
        value: Array.from({ length: schema.maxItems + 1 }, () =>
          clone(value[0])
        ),
        accepted: false,
      });
    }
    if (value.length > 0) {
      probes.push(...probesFor(schema.items, value[0], [...path, 0]));
    }
    return probes;
  }
  const probes: Probe[] = [];
  if (schema.enum !== undefined) {
    for (const entry of schema.enum) {
      probes.push({
        kind: "enum-member",
        path,
        value: entry,
        accepted: true,
      });
    }
    // This probe usually stays active when member probes are excluded; a field
    // the reader ignores for the current kind still needs its own exclusion.
    probes.push({
      kind: "enum-outside",
      path,
      value: outsideEnumValue(schema.enum),
      accepted: false,
    });
  }
  if (schema.type === "number") {
    if (schema.minimum !== undefined) {
      probes.push({
        kind: "minimum",
        path,
        value: schema.minimum,
        accepted: true,
      });
      probes.push({
        kind: "minimum",
        path,
        value: schema.minimum - (schema.integer === true ? 1 : 0.5),
        accepted: false,
      });
    }
    if (schema.maximum !== undefined) {
      probes.push({
        kind: "maximum",
        path,
        value: schema.maximum,
        accepted: true,
      });
      probes.push({
        kind: "maximum",
        path,
        value: schema.maximum + (schema.integer === true ? 1 : 0.5),
        accepted: false,
      });
    }
    if (
      schema.integer === true &&
      schema.minimum === undefined &&
      schema.maximum === undefined
    ) {
      probes.push({ kind: "integer", path, value: 0.5, accepted: false });
    }
  }
  return probes;
}

/** Every path whose contract declares a constraint the sweep can probe. */
function constrainedPaths(
  schema: SkillDataSchema,
  path: readonly (string | number)[]
): readonly string[] {
  if (schema.type === "object") {
    return Object.entries(schema.fields).flatMap(([key, field]) =>
      constrainedPaths(field, [...path, key])
    );
  }
  if (schema.type === "array") {
    return [
      ...(schema.maxItems === undefined ? [] : [pathString(path)]),
      ...constrainedPaths(schema.items, [...path, 0]),
    ];
  }
  const constrained =
    schema.enum !== undefined ||
    schema.integer === true ||
    schema.minimum !== undefined ||
    schema.maximum !== undefined;
  return constrained ? [pathString(path)] : [];
}

function hasPath(value: unknown, path: string): boolean {
  let current: unknown = value;
  for (const segment of path.split(".")) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || current[index] === undefined) {
        return false;
      }
      current = current[index];
      continue;
    }
    if (
      typeof current !== "object" ||
      current === null ||
      !(segment in current)
    ) {
      return false;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return true;
}

function contractFor(
  assets: Awaited<ReturnType<typeof readBaseAssets>>,
  bindingKey: string
): ContractDefinition {
  const manifestEntry = assets.manifest.assets.skills.base.find(
    (entry) => entry.bindingKey === bindingKey
  );
  assert.ok(manifestEntry, bindingKey);
  const declaration = assets.declarations.find(
    (entry) =>
      entry.definition.skillId === manifestEntry.skillId &&
      entry.definition.version === manifestEntry.version
  );
  assert.ok(declaration, bindingKey);
  const ref = declaration.definition.inputContract;
  const value = assets.contractValues.find(
    (candidate) =>
      (candidate as { ref: { id: string; version: string } }).ref.id === ref.id &&
      (candidate as { ref: { id: string; version: string } }).ref.version ===
        ref.version
  );
  assert.ok(value, `${bindingKey} contract ${ref.id}`);
  return readContractDefinition(value, ref);
}

test("every committed contract parses under the constraint DSL", async () => {
  const assets = await readBaseAssets();
  const manifest = await readJson<{
    assets: { contracts: Array<{ id: string; version: string; path: string }> };
  }>("assets/ludens.game.json");
  assert.equal(manifest.assets.contracts.length, 110);
  for (const asset of manifest.assets.contracts) {
    const value = await readJson(`assets/${asset.path}`);
    assert.doesNotThrow(
      () =>
        readContractDefinition(value, {
          id: asset.id,
          version: asset.version,
        }),
      asset.path
    );
  }
  assert.equal(assets.declarations.length, 55);
});

test("every Base template enforces its contract constraints", async () => {
  const assets = await readBaseAssets();
  const bindings = assets.manifest.assets.skills.base.map(
    (entry) => entry.bindingKey
  );
  assert.deepEqual(
    [...bindings].sort(),
    Object.keys(BASE_VALID_INPUTS).sort(),
    "the fixture covers every Base template"
  );
  const seenExclusions = new Set<string>();
  for (const binding of bindings) {
    const contract = contractFor(assets, binding);
    const template = templateFor(binding);
    const inputs = BASE_VALID_INPUTS[binding]!;
    assert.equal(
      contractAccepts(contract, inputs),
      true,
      `${binding}: contract accepts the fixture`
    );
    assert.equal(
      template.validateInputs?.(inputs)?.ok,
      true,
      `${binding}: reader accepts the fixture`
    );
    // Each build step kind owns different fields, including mutually exclusive
    // coordinate forms. Drive owns two mutually exclusive target forms, so both
    // variants must be probed to cover the route and bearing constraints.
    const variants =
      binding === "minecraft-mineflayer/base/build_apply_batch" && Array.isArray(inputs.steps)
        ? inputs.steps.map((step) => ({ ...inputs, steps: [step] }))
        : binding === "minecraft-mineflayer/base/drive_vehicle"
          ? [inputs, { direction: "E", distance: 4 }]
          : binding === "minecraft-mineflayer/base/look"
            ? [inputs, { direction: "S", pitch: 0 }, { target: { x: 10, y: 64, z: 20 } }]
            : binding === "minecraft-mineflayer/base/engage_entity"
            ? [
                inputs,
                {
                  targets: [{ entityId: "minecraft:entity:7", expectedName: "skeleton", maxSwings: 4 }],
                  onTargetUnavailable: "skip",
                  maxSwings: 8,
                  maxDurationMs: 12_000,
                },
              ]
            : [inputs];
    assert.deepEqual(
      constrainedPaths(contract.input, []).filter(
        (path) => !variants.some(variant => hasPath(variant, path))
      ),
      [],
      `${binding}: the fixture covers every constrained field`
    );
    for (const { variant, probe } of variants.flatMap(variant =>
      probesFor(contract.input, variant, []).map(probe => ({ variant, probe })))) {
      const key = `${binding}:${pathString(probe.path)}:${probe.kind}`;
      const reason = EXCLUSIONS[key];
      if (reason !== undefined) {
        seenExclusions.add(key);
        continue;
      }
      const mutated = clone(variant);
      setPath(mutated, probe.path, probe.value);
      const label = `${key} = ${JSON.stringify(probe.value)}`;
      assert.equal(
        contractAccepts(contract, mutated),
        probe.accepted,
        `${label}: contract ${probe.accepted ? "accepts" : "rejects"}`
      );
      const reader = template.validateInputs?.(mutated);
      assert.equal(
        reader?.ok,
        probe.accepted,
        `${label}: reader ${probe.accepted ? "accepts" : "rejects"}${
          reader?.ok === false ? ` (${reader.message})` : ""
        }`
      );
    }
  }
  assert.deepEqual(
    [...seenExclusions].sort(),
    Object.keys(EXCLUSIONS).sort(),
    "every recorded exclusion is still exercised"
  );
});

test("entity.shoot input bounds and weapon enum agree with the Base reader", async () => {
  const assets = await readBaseAssets();
  const binding = "minecraft-mineflayer/base/shoot_entity";
  const contract = contractFor(assets, binding);
  const template = templateFor(binding);
  const inputs = BASE_VALID_INPUTS[binding]!;
  assert.equal(contractAccepts(contract, inputs), true);
  assert.equal(template.validateInputs?.(inputs)?.ok, true);
  for (const probe of probesFor(contract.input, inputs, [])) {
    const mutated = clone(inputs);
    setPath(mutated, probe.path, probe.value);
    const label = `${pathString(probe.path)}: ${JSON.stringify(probe.value)}`;
    assert.equal(contractAccepts(contract, mutated), probe.accepted, label);
    assert.equal(template.validateInputs?.(mutated)?.ok, probe.accepted, label);
  }
});

test("projectile.deflect contract bounds and aim modes agree with the Base reader", async () => {
  const assets = await readBaseAssets();
  const binding = "minecraft-mineflayer/base/deflect_projectile";
  const contract = contractFor(assets, binding);
  const template = templateFor(binding);
  const inputs = BASE_VALID_INPUTS[binding]!;
  assert.equal(contractAccepts(contract, {}), false);
  assert.equal(template.validateInputs?.({})?.ok, false);
  assert.equal(contractAccepts(contract, { state: "release" }), true);
  assert.equal(template.validateInputs?.({ state: "release" })?.ok, true);
  assert.equal(contractAccepts(contract, inputs), true);
  assert.equal(template.validateInputs?.(inputs)?.ok, true);
  assert.equal(template.validateInputs?.({ state: "hold", returnTargetEntityId: 42 })?.ok, true);
  assert.equal(template.validateInputs?.({ state: "hold", returnTargetEntityId: "minecraft:entity:-1" })?.ok, false);
  for (const [reach, accepted] of [[1.9999, false], [2, true], [4.5, true], [5.5, true], [5.5001, false]] as const) {
    const input = { state: "hold", maxInterceptDistance: reach };
    assert.equal(contractAccepts(contract, input), accepted, `contract reach ${reach}`);
    assert.equal(template.validateInputs?.(input)?.ok, accepted, `template reach ${reach}`);
  }
  for (const probe of probesFor(contract.input, inputs, [])) {
    const mutated = clone(inputs);
    setPath(mutated, probe.path, probe.value);
    const label = `${pathString(probe.path)}: ${JSON.stringify(probe.value)}`;
    assert.equal(contractAccepts(contract, mutated), probe.accepted, label);
    assert.equal(template.validateInputs?.(mutated)?.ok, probe.accepted, label);
  }
});

test("conditional input variants agree with the readers", async () => {
  const assets = await readBaseAssets();
  const slot = { namespace: "player", slot: 9 } as const;
  const cell = { x: 1, y: 64, z: 0 } as const;
  const feet = { x: 0.5, y: 64, z: 0.25 } as const;
  const cases: ReadonlyArray<{
    readonly binding: string;
    readonly name: string;
    readonly inputs: Record<string, unknown>;
  }> = [
    {
      binding: "minecraft-mineflayer/base/furnace",
      name: "furnace put_input",
      inputs: {
        position: cell,
        expectedBlock: "furnace",
        steps: [
          {
            kind: "put_input",
            source: slot,
            count: 1,
            item: { name: "iron_ore" },
          },
        ],
      },
    },
    {
      binding: "minecraft-mineflayer/base/furnace",
      name: "furnace put_fuel",
      inputs: {
        position: cell,
        expectedBlock: "furnace",
        steps: [
          {
            kind: "put_fuel",
            source: slot,
            count: 1,
            item: { name: "coal" },
          },
        ],
      },
    },
    {
      binding: "minecraft-mineflayer/base/furnace",
      name: "furnace wait_output",
      inputs: {
        position: cell,
        expectedBlock: "furnace",
        steps: [
          {
            kind: "wait_output",
            item: { name: "iron_ingot" },
            count: 1,
            timeoutMs: 1_000,
          },
        ],
      },
    },
    {
      binding: "minecraft-mineflayer/base/furnace",
      name: "furnace take_output",
      inputs: {
        position: cell,
        expectedBlock: "furnace",
        steps: [{ kind: "take_output", destination: slot, count: 1 }],
      },
    },
    {
      binding: "minecraft-mineflayer/base/swim",
      name: "swim water_point",
      inputs: { mode: "water_point", target: feet },
    },
    {
      binding: "minecraft-mineflayer/base/swim",
      name: "swim dry_shore",
      inputs: { mode: "dry_shore", target: feet },
    },
    {
      binding: "minecraft-mineflayer/base/travel_to",
      name: "travel_to feet",
      inputs: { target: { kind: "feet", position: feet } },
    },
    {
      binding: "minecraft-mineflayer/base/travel_to",
      name: "travel_to reach-block",
      inputs: {
        target: { kind: "reach-block", position: cell, expectedBlock: "stone" },
        arrival: { kind: "reach-block", radius: 2 },
      },
    },
    {
      binding: "minecraft-mineflayer/base/travel_to",
      name: "travel_to exact arrival",
      inputs: {
        target: { kind: "cell", position: cell },
        arrival: { kind: "exact" },
      },
    },
    {
      binding: "minecraft-mineflayer/base/approach",
      name: "approach feet",
      inputs: { target: { kind: "feet", position: feet } },
    },
    {
      binding: "minecraft-mineflayer/base/approach",
      name: "approach entity",
      inputs: {
        target: { kind: "entity", entityId: "minecraft:entity:7" },
      },
    },
    {
      binding: "minecraft-mineflayer/base/approach",
      name: "approach exact arrival",
      inputs: {
        target: { kind: "cell", position: cell },
        arrival: { kind: "exact" },
      },
    },
    {
      binding: "minecraft-mineflayer/base/interact",
      name: "interact entity",
      inputs: {
        target: { kind: "entity", entityId: "minecraft:entity:7" },
        emptyHand: true,
      },
    },
    {
      binding: "minecraft-mineflayer/base/use_item",
      name: "use_item block",
      inputs: { item: "bread", target: { kind: "block", position: cell } },
    },
  ];
  for (const entry of cases) {
    const contract = contractFor(assets, entry.binding);
    const template = templateFor(entry.binding);
    assert.equal(
      contractAccepts(contract, entry.inputs),
      true,
      `${entry.name}: contract accepts`
    );
    assert.equal(
      template.validateInputs?.(entry.inputs)?.ok,
      true,
      `${entry.name}: reader accepts`
    );
  }
});

test("reader-only rules stay reader-enforced and are documented gaps", async () => {
  const assets = await readBaseAssets();
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly binding: string;
    readonly inputs: Record<string, unknown>;
    readonly contract: boolean;
    readonly reader: boolean;
  }> = [
    {
      name: "minimum array length",
      binding: "minecraft-mineflayer/base/walk_waypoints",
      inputs: { waypoints: [] },
      contract: true,
      reader: false,
    },
    {
      name: "numeric entity id union",
      binding: "minecraft-mineflayer/base/pickup",
      inputs: { entityId: 4 },
      contract: false,
      reader: true,
    },
    {
      name: "non-empty item name",
      binding: "minecraft-mineflayer/base/toss",
      inputs: {
        slot: { namespace: "player", slot: 9 },
        count: 1,
        item: { name: "" },
      },
      contract: true,
      reader: false,
    },
    {
      name: "exclusive positive distance",
      binding: "minecraft-mineflayer/base/explore_toward",
      inputs: { direction: "E", distance: 0, maxLateral: 2 },
      contract: true,
      reader: false,
    },
    {
      name: "exclusive positive near radius",
      binding: "minecraft-mineflayer/base/approach",
      inputs: {
        target: { kind: "cell", position: { x: 0, y: 64, z: 0 } },
        arrival: { kind: "near", radius: 0 },
      },
      contract: true,
      reader: false,
    },
    {
      name: "reach-block target defaults to a matching arrival",
      binding: "minecraft-mineflayer/base/travel_to",
      inputs: {
        target: { kind: "reach-block", position: { x: 0, y: 64, z: 0 } },
      },
      contract: true,
      reader: true,
    },
    {
      name: "positive radius on an exact travel arrival normalizes to near",
      binding: "minecraft-mineflayer/base/travel_to",
      inputs: {
        target: { kind: "cell", position: { x: 0, y: 64, z: 0 } },
        arrival: { kind: "exact", radius: 2 },
      },
      contract: true,
      reader: true,
    },
    {
      name: "near arrival requires a radius",
      binding: "minecraft-mineflayer/base/approach",
      inputs: {
        target: { kind: "cell", position: { x: 0, y: 64, z: 0 } },
        arrival: { kind: "near" },
      },
      contract: true,
      reader: false,
    },
    {
      name: "entity target requires an entity id",
      binding: "minecraft-mineflayer/base/approach",
      inputs: { target: { kind: "entity" } },
      contract: true,
      reader: false,
    },
    {
      name: "water mode requires a target",
      binding: "minecraft-mineflayer/base/swim",
      inputs: { mode: "water_point" },
      contract: true,
      reader: false,
    },
    {
      name: "dry-shore swim forbids sustained treading",
      binding: "minecraft-mineflayer/base/swim",
      inputs: { mode: "dry_shore", target: { x: 0, y: 64, z: 0 }, holdSurface: true },
      contract: true,
      reader: false,
    },
    {
      name: "stop maxDistance is positive",
      binding: "minecraft-mineflayer/base/explore_toward",
      inputs: {
        direction: "E",
        distance: 8,
        maxLateral: 2,
        stop: { kind: "until-visible", target: "stone", maxDistance: 0 },
      },
      contract: true,
      reader: false,
    },
    {
      name: "allowedModes is not empty",
      binding: "minecraft-mineflayer/base/travel_to",
      inputs: {
        target: { kind: "cell", position: { x: 0, y: 64, z: 0 } },
        allowedModes: [],
      },
      contract: true,
      reader: false,
    },
    {
      name: "furnace steps is not empty",
      binding: "minecraft-mineflayer/base/furnace",
      inputs: {
        position: { x: 0, y: 64, z: 0 },
        expectedBlock: "furnace",
        steps: [],
      },
      contract: true,
      reader: false,
    },
    {
      name: "put step ignores timeoutMs below the wait floor",
      binding: "minecraft-mineflayer/base/furnace",
      inputs: {
        position: { x: 0, y: 64, z: 0 },
        expectedBlock: "furnace",
        steps: [
          {
            kind: "put_input",
            source: { namespace: "player", slot: 9 },
            count: 1,
            item: { name: "iron_ore" },
            timeoutMs: 500,
          },
        ],
      },
      contract: false,
      reader: true,
    },
  ];
  for (const entry of cases) {
    const contract = contractFor(assets, entry.binding);
    const template = templateFor(entry.binding);
    assert.equal(
      contractAccepts(contract, entry.inputs),
      entry.contract,
      `${entry.name}: contract`
    );
    assert.equal(
      template.validateInputs?.(entry.inputs)?.ok,
      entry.reader,
      `${entry.name}: reader`
    );
  }
});

test("contract constraints agree with the Base readers", async () => {
  const assets = await readBaseAssets();

  interface Case {
    readonly name: string;
    readonly binding: string;
    readonly baseline: Record<string, unknown>;
    readonly path: readonly (string | number)[];
    readonly accept: unknown;
    readonly reject: unknown;
  }
  const cases: readonly Case[] = [
    {
      name: "look pitch radians",
      binding: "minecraft-mineflayer/base/look",
      baseline: { yaw: 0, pitch: 0 },
      path: ["pitch"],
      accept: Math.PI / 2,
      reject: Math.PI,
    },
    {
      name: "look timeout range",
      binding: "minecraft-mineflayer/base/look",
      baseline: { yaw: 0, pitch: 0 },
      path: ["timeoutMs"],
      accept: 8_000,
      reject: 8_001,
    },
    {
      name: "move step direction enum",
      binding: "minecraft-mineflayer/base/step",
      baseline: { direction: "N", distance: 1 },
      path: ["direction"],
      accept: "NW",
      reject: "X",
    },
    {
      name: "move step distance range",
      binding: "minecraft-mineflayer/base/step",
      baseline: { direction: "N", distance: 1 },
      path: ["distance"],
      accept: 8,
      reject: 8.5,
    },
    {
      name: "excavate mode enum",
      binding: "minecraft-mineflayer/base/excavate",
      baseline: {
        direction: "E",
        mode: "tunnel",
        length: 2,
        authorization: { edit: true },
      },
      path: ["mode"],
      accept: "stairs",
      reject: "other",
    },
    {
      name: "block mine integer cell",
      binding: "minecraft-mineflayer/base/dig_block",
      baseline: { position: { x: 0, y: 64, z: 0 } },
      path: ["position", "x"],
      accept: 1,
      reject: 1.5,
    },
    {
      name: "approach near radius",
      binding: "minecraft-mineflayer/base/approach",
      baseline: {
        target: { kind: "cell", position: { x: 0, y: 64, z: 0 } },
        arrival: { kind: "near", radius: 2 },
      },
      path: ["arrival", "radius"],
      accept: 8,
      reject: 9,
    },
    {
      name: "pickup confirm window",
      binding: "minecraft-mineflayer/base/pickup",
      baseline: { entityId: "minecraft:entity:42" },
      path: ["confirmMs"],
      accept: 5_000,
      reject: 5_001,
    },
    {
      name: "descend maxDrop range",
      binding: "minecraft-mineflayer/base/descend",
      baseline: { target: { x: 0, y: 63, z: 0 }, maxDrop: 4 },
      path: ["maxDrop"],
      accept: 16,
      reject: 17,
    },
    {
      name: "walk waypoints continuous feet",
      binding: "minecraft-mineflayer/base/walk_waypoints",
      baseline: { waypoints: [{ x: 0.5, y: 64, z: 0.25 }] },
      path: ["waypoints", 0, "x"],
      accept: 0.75,
      reject: "x",
    },
    {
      name: "interact target kind",
      binding: "minecraft-mineflayer/base/interact",
      baseline: {
        target: { kind: "entity", entityId: "minecraft:entity:42" },
        emptyHand: true,
      },
      path: ["target", "kind"],
      accept: "entity",
      reject: "other",
    },
    {
      name: "furnace put source namespace",
      binding: "minecraft-mineflayer/base/furnace",
      baseline: {
        position: { x: 1, y: 64, z: 0 },
        expectedBlock: "furnace",
        steps: [
          {
            kind: "put_input",
            source: { namespace: "player", slot: 9 },
            count: 1,
            item: { name: "iron_ore" },
          },
        ],
      },
      path: ["steps", 0, "source", "namespace"],
      accept: "window",
      reject: "other",
    },
    {
      name: "furnace put source slot",
      binding: "minecraft-mineflayer/base/furnace",
      baseline: {
        position: { x: 1, y: 64, z: 0 },
        expectedBlock: "furnace",
        steps: [
          {
            kind: "put_input",
            source: { namespace: "player", slot: 9 },
            count: 1,
            item: { name: "iron_ore" },
          },
        ],
      },
      path: ["steps", 0, "source", "slot"],
      accept: 200,
      reject: 201,
    },
    {
      name: "furnace take destination slot",
      binding: "minecraft-mineflayer/base/furnace",
      baseline: {
        position: { x: 1, y: 64, z: 0 },
        expectedBlock: "furnace",
        steps: [
          {
            kind: "take_output",
            destination: { namespace: "player", slot: 9 },
            count: 1,
          },
        ],
      },
      path: ["steps", 0, "destination", "slot"],
      accept: 200,
      reject: 201,
    },
    {
      name: "use item block cell",
      binding: "minecraft-mineflayer/base/use_item",
      baseline: {
        item: "bread",
        target: { kind: "block", position: { x: 0, y: 64, z: 0 } },
      },
      path: ["target", "position", "x"],
      accept: 1,
      reject: 1.5,
    },
  ];

  for (const entry of cases) {
    const contract = contractFor(assets, entry.binding);
    const template = templateFor(entry.binding);
    const accepted = clone(entry.baseline);
    setPath(accepted, entry.path, entry.accept);
    assert.equal(
      contractAccepts(contract, accepted),
      true,
      `${entry.name}: contract accepts`
    );
    assert.equal(
      template.validateInputs?.(accepted)?.ok,
      true,
      `${entry.name}: reader accepts`
    );

    const rejected = clone(entry.baseline);
    setPath(rejected, entry.path, entry.reject);
    assert.equal(
      contractAccepts(contract, rejected),
      false,
      `${entry.name}: contract rejects`
    );
    const readerResult = template.validateInputs?.(rejected);
    assert.equal(readerResult?.ok, false, `${entry.name}: reader rejects`);
    const field = entry.path
      .map((segment) =>
        typeof segment === "number" ? `[${segment}]` : `.${segment}`
      )
      .join("");
    assert.match(
      (readerResult as { message: string }).message,
      new RegExp(`^inputs${field.replace(/[.[\]]/g, "\\$&")}:`),
      `${entry.name}: reader field`
    );
  }
});
