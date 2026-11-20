/**
 * B18 E2 (group level): a navigation Base and a capability Base go through
 * real L4 material -> exact L6 binding -> adapter ledger -> the real B09
 * coordinator/B10 capability surface. The SDK transport is controlled, as in
 * the other Minecraft E2 suites.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createSkillRegistry,
  type RegistryContext,
} from "@ludens/capabilities/registry";
import { createMemoryRegistryStore } from "@ludens/capabilities/storage/memory-store";

import {
  applyMinecraftBaseRegistrations,
  createMinecraftBaseContractResolver,
  createMinecraftBaseImplementations,
  createMinecraftBaseTemplates,
  minecraftBaseDefinitionIdentity,
  planMinecraftBaseBindings,
  planMinecraftBaseRegistrations,
  recordMinecraftBaseValidation,
  type MinecraftBaseBinding,
  type MinecraftBaseTemplateBody,
  type ParsedMinecraftBaseDeclaration,
} from "../src/base/index.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import type { MinecraftCapabilities } from "../src/capabilities/types.ts";
import { createMinecraftNavigation } from "../src/navigation/index.ts";
import type { MinecraftNavigation } from "../src/navigation/types.ts";
import type { MinecraftAdapter } from "../src/index.ts";
import type { MinecraftActionPort } from "../src/actions/types.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";
import { BASE_PROVIDER_ID, readBaseAssets } from "./fixtures/base-assets.ts";
import {
  baseDescription,
  createL4Fixture,
  createMaterial,
  startMaterial,
  waitForTerminal,
} from "./fixtures/l4-minecraft.ts";
import {
  ADAPTER_WORLD_IDENTITY,
  GENERATION,
  createSpatialHarness,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";
import {
  NAVIGATION_NOW,
  flatWorldObservations,
} from "./fixtures/navigation-fixtures.ts";

const BINDING = { portId: "port.b18", scopeId: "scope.b18" };
const WORLD = { worldIdentity: ADAPTER_WORLD_IDENTITY, worldGeneration: GENERATION };
const FLAT = {
  minX: -2,
  maxX: 4,
  minZ: -2,
  maxZ: 2,
  floorY: 63,
  airTop: 67,
} as const;

function floorBlocks(): ReturnType<typeof block>[] {
  const blocks = [];
  for (let x = FLAT.minX; x <= FLAT.maxX; x += 1) {
    for (let z = FLAT.minZ; z <= FLAT.maxZ; z += 1) {
      blocks.push(block("stone", { x, y: FLAT.floorY, z }));
    }
  }
  return blocks;
}

async function registeredDeclarations(): Promise<{
  readonly declarations: readonly ParsedMinecraftBaseDeclaration[];
  readonly context: RegistryContext;
  readonly registry: ReturnType<typeof createSkillRegistry>;
  readonly contractValues: readonly unknown[];
}> {
  const { declarations, contractValues } = await readBaseAssets();
  let id = 0;
  const registry = createSkillRegistry({
    store: createMemoryRegistryStore(),
    clock: () => "2026-11-20T00:00:00.000Z",
    idFactory: () => `id-${(id += 1)}`,
  });
  await registry.open();
  const context: RegistryContext = {
    actorId: "installer",
    source: "test",
    permissions: [
      "registry.read",
      "registry.base.register",
      "registry.evidence.validation",
    ],
    providerId: BASE_PROVIDER_ID,
  };
  const plan = await planMinecraftBaseRegistrations({
    registry,
    context,
    declarations,
  });
  await applyMinecraftBaseRegistrations({
    registry,
    context,
    plan,
    mutationIdFor: (declaration) =>
      `register:${declaration.definition.skillId}@${declaration.definition.version}`,
  });
  const resolver = createMinecraftBaseContractResolver(contractValues);
  for (const declaration of declarations) {
    const report = await recordMinecraftBaseValidation({
      registry,
      context,
      declaration,
      contractResolver: resolver,
      mutationId: `validate:${declaration.definition.skillId}@${declaration.definition.version}`,
      evidenceRefs: ["b18:e2"],
    });
    assert.equal(report.validation.status, "valid");
  }
  return { declarations, context, registry, contractValues };
}

test("E2: travel_to and place_torch run through L4 and their real owners", async () => {
  const registered = await registeredDeclarations();
  const directory = await mkdtemp(join(tmpdir(), "b18-e2-groups-"));
  const transport = createActionTransport({
    position: { x: 0.5, y: 64, z: 0.5 },
    blocks: [...floorBlocks(), block("air", { x: 1, y: 64, z: 1 })],
    items: [{ slot: 36, name: "torch", count: 2 }],
  });
  let actions: MinecraftActionPort | null = null;
  let navigation: MinecraftNavigation | undefined;
  let capabilities: MinecraftCapabilities | undefined;
  const forward: MinecraftBaseTemplateBody = {
    actions: new Proxy({} as MinecraftActionPort, {
      get(_target, property) {
        return (...args: unknown[]) =>
          (
            actions as unknown as Record<
              string,
              (...values: unknown[]) => unknown
            >
          )[String(property)]!(...args);
      },
    }),
    navigation: () => navigation,
    capabilities: () => capabilities,
    environment: () => ({
      worldIdentity: ADAPTER_WORLD_IDENTITY,
      worldGeneration: GENERATION,
      dimension: "overworld",
      sourceEpoch: 0,
      environmentRevision: "env-b18",
      ownerId: "owner-b18",
    }),
    now: () => NAVIGATION_NOW,
  };
  const templates = createMinecraftBaseTemplates(forward);
  const bindings: MinecraftBaseBinding[] = [];
  for (const declaration of registered.declarations) {
    const identity = minecraftBaseDefinitionIdentity(declaration);
    const view = await registered.registry.getExact(identity.ref, registered.context);
    assert.ok(view.baseRegistration);
    bindings.push(
      planMinecraftBaseBindings({
        providerId: BASE_PROVIDER_ID,
        declarations: [declaration],
        registrations: [view.baseRegistration],
        templates,
      })[0]!
    );
  }
  const adapter = createActionAdapter(transport, {
    worldIdentity: WORLD.worldIdentity,
    worldGeneration: WORLD.worldGeneration,
    operationLedger: {
      directory,
      effectLimits: [{ effectKey: "block:edit", amount: 2 }],
    },
    baseImplementations: createMinecraftBaseImplementations(bindings),
  });
  await startActionAdapter(adapter, transport);
  actions = adapter.actions;
  const epoch = adapter.readEnvironmentIdentity().sourceEpoch;
  const harness = await createSpatialHarness({
    sourceEpoch: epoch,
    world: {
      worldId: "save-alpha",
      generation: GENERATION,
      adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
    },
  });
  await harness.memory.initialize();
  try {
    const observed = await harness.memory.ingestSnapshot(
      snapshotOf(flatWorldObservations(FLAT), {
        sourceEpoch: epoch,
        worldIdentity: ADAPTER_WORLD_IDENTITY,
        capturedAt: NAVIGATION_NOW,
      })
    );
    assert.equal(observed.ok, true, JSON.stringify(observed));
    navigation = createMinecraftNavigation({
      body: adapter,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    capabilities = createMinecraftCapabilities({
      body: adapter,
      navigation,
      worldGeneration: GENERATION,
      now: () => NAVIGATION_NOW,
    });
    const port = adapter.getSkillAdapterPort(BINDING);
    const environment = await port.getEnvironment();
    const fixture = createL4Fixture();
    try {
      const run = async (
        skillId: string,
        executionId: string,
        inputs: Record<string, unknown>
      ): Promise<Record<string, unknown>> => {
        const binding = bindings.find(
          (entry) => entry.declaration.definition.skillId === skillId
        );
        assert.ok(binding, skillId);
        const description = baseDescription({
          namespace: binding.declaration.definition.namespace,
          skillId: binding.declaration.definition.skillId,
          implementation: {
            registrationId: binding.registration.registrationId,
            providerRegistrationRevision:
              binding.registration.providerRegistrationRevision,
            bindingKey: binding.registration.implementation.bindingKey,
            implementationId:
              binding.registration.implementation.implementationId,
            implementationVersion:
              binding.registration.implementation.implementationVersion,
          },
          ref: binding.registration.ref,
          contract: binding.declaration.definition.execution.contract,
          environment,
          inputs,
        });
        const material = await createMaterial({
          description,
          binding: port.binding,
          environment,
          executionId,
          store: fixture.store,
        });
        const outcome = await startMaterial(fixture, {
          executionId,
          material,
          port,
        });
        assert.equal(outcome.kind, "accepted", skillId);
        assert.equal(
          await waitForTerminal(fixture.runtime, executionId),
          "completed",
          skillId
        );
        const stored = await fixture.store.findByExecutionId(executionId);
        assert.ok(stored);
        return stored.program.calls["root"]?.output as Record<string, unknown>;
      };

      const travel = await run("move.travel_to", "b18-e2-travel", {
        target: {
          kind: "feet",
          position: { x: 1.5, y: 64, z: 0.5 },
        },
        arrival: { kind: "near", radius: 1, metric: "horizontal" },
        budget: { maxWallTimeMs: 15_000, maxSegments: 8 },
      });
      assert.equal(travel.status, "completed");

      const torch = await run("block.place_torch", "b18-e2-torch", {
        position: { x: 1, y: 64, z: 1 },
        support: { x: 1, y: 63, z: 1 },
        face: "up",
        authorization: { edit: true },
        inventorySlot: 36,
      });
      assert.equal(torch.status, "completed");
      assert.equal(torch.placed, true);
      const toss = await run("item.toss", "b18-e2-toss", {
        slot: { namespace: "player", slot: 36 },
        count: 1,
        item: { name: "torch" },
      });
      assert.equal(toss.status, "completed");
    } finally {
      await fixture.runtime.shutdown();
    }
  } finally {
    await adapter.shutdown();
    await harness.dispose();
    await registered.registry.close();
    await rm(directory, { recursive: true, force: true });
  }
});
