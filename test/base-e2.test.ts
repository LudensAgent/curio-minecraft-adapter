/**
 * E2: committed package assets -> real L6 registration + validation -> exact
 * binding -> real adapter port/ledger -> real L4 runtime -> real B05 action.
 *
 * Only the transport and the L4 material are controlled; the registry, the
 * contract resolver, the validator, the binding map, the operation ledger and
 * the action runtime are production code.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  createSkillRegistry,
  type RegistryContext,
  type SkillRegistry,
} from "@ludensagent/capabilities/registry";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";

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
import type { MinecraftActionPort } from "../src/actions/types.ts";
import type { MinecraftAdapter } from "../src/index.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
  type ActionFakeBot,
  type ActionTransport,
} from "./fixtures/action-owner.ts";
import { BASE_PROVIDER_ID, readBaseAssets } from "./fixtures/base-assets.ts";
import {
  baseDescription,
  createL4Fixture,
  createMaterial,
  operationIdFor,
  startMaterial,
  waitForTerminal,
} from "./fixtures/l4-minecraft.ts";

const BINDING = { portId: "port.b12", scopeId: "scope.b12" };
const WORLD = { worldIdentity: "world.b12", worldGeneration: "gen-b12" };

interface RegisteredFixture {
  readonly registry: SkillRegistry;
  readonly declarations: readonly ParsedMinecraftBaseDeclaration[];
  readonly context: RegistryContext;
}

async function registeredFixture(): Promise<RegisteredFixture> {
  const { declarations, contractValues } = await readBaseAssets();
  let id = 0;
  const registry = createSkillRegistry({
    store: createMemoryRegistryStore(),
    clock: () => "2026-11-19T00:00:00.000Z",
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
    providerId: "provider.minecraft",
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
      evidenceRefs: ["b12:e2"],
    });
    assert.equal(report.validation.status, "valid");
  }
  return { registry, declarations, context };
}

interface Harness {
  readonly adapter: MinecraftAdapter;
  readonly bot: ActionFakeBot;
  readonly bindings: readonly MinecraftBaseBinding[];
  readonly directory: string;
  readonly fixture: ReturnType<typeof createL4Fixture>;
}

async function harness(
  registered: RegisteredFixture,
  transport: ActionTransport
): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), "b12-e2-"));
  let actions: MinecraftActionPort | null = null;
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
    environment: () => ({
      worldIdentity: WORLD.worldIdentity,
      worldGeneration: WORLD.worldGeneration,
      dimension: "overworld",
      sourceEpoch: 0,
      environmentRevision: "env-e2",
      ownerId: "owner-e2",
    }),
    now: () => 1_700_000_000_000,
  };
  const templates = createMinecraftBaseTemplates(forward);
  const bindings: MinecraftBaseBinding[] = [];
  for (const declaration of registered.declarations) {
    const identity = minecraftBaseDefinitionIdentity(declaration);
    const view = await registered.registry.getExact(
      identity.ref,
      registered.context
    );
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
  const implementations = createMinecraftBaseImplementations(bindings);
  const adapter = createActionAdapter(transport, {
    worldIdentity: WORLD.worldIdentity,
    worldGeneration: WORLD.worldGeneration,
    operationLedger: {
      directory,
      effectLimits: [
        { effectKey: "block:edit", amount: 4 },
        { effectKey: "item:dirt", amount: 4 },
      ],
    },
    baseImplementations: implementations,
  });
  const bot = await startActionAdapter(adapter, transport);
  actions = adapter.actions;
  return {
    adapter,
    bot,
    bindings,
    directory,
    fixture: createL4Fixture(),
  };
}

function bindingFor(
  harnessValue: Harness,
  skillId: string
): MinecraftBaseBinding {
  const found = harnessValue.bindings.find(
    (binding) => binding.declaration.definition.skillId === skillId
  );
  assert.ok(found, `missing binding ${skillId}`);
  return found;
}

function identityOf(binding: MinecraftBaseBinding) {
  return {
    registrationId: binding.registration.registrationId,
    providerRegistrationRevision:
      binding.registration.providerRegistrationRevision,
    bindingKey: binding.registration.implementation.bindingKey,
    implementationId: binding.registration.implementation.implementationId,
    implementationVersion:
      binding.registration.implementation.implementationVersion,
  };
}

function digCalls(bot: ActionFakeBot): number {
  return bot.calls.filter((call) => call.method === "dig").length;
}

test("E2: a registered block.mine runs through L4, the ledger and a real dig", async () => {
  const registered = await registeredFixture();
  const transport = createActionTransport({
    blocks: [block("dirt", { x: 2, y: 64, z: 0 })],
  });
  const value = await harness(registered, transport);
  const binding = bindingFor(value, "block.mine");
  const port = value.adapter.getSkillAdapterPort(BINDING);
  const environment = await port.getEnvironment();
  const description = baseDescription({
    namespace: binding.declaration.definition.namespace,
    skillId: binding.declaration.definition.skillId,
    implementation: identityOf(binding),
    ref: binding.registration.ref,
    contract: binding.declaration.definition.execution.contract,
    environment,
    inputs: { position: { x: 2, y: 64, z: 0 }, expectedBlock: "dirt" },
  });
  const executionId = "b12-e2-mine";
  const material = await createMaterial({
    description,
    binding: port.binding,
    environment,
    executionId,
    store: value.fixture.store,
  });
  const outcome = await startMaterial(value.fixture, {
    executionId,
    material,
    port,
  });
  assert.equal(outcome.kind, "accepted");
  assert.equal(
    await waitForTerminal(value.fixture.runtime, executionId),
    "completed"
  );
  assert.equal(digCalls(value.bot), 1);

  const stored = await value.fixture.store.findByExecutionId(executionId);
  assert.ok(stored);
  assert.equal(stored.report.calls[0]?.status, "completed");
  assert.deepEqual(stored.report.calls[0]?.consumedEffects, [
    { effectKey: "block:edit", amount: 1 },
  ]);
  const output = stored.program.calls["root"]?.output as Record<
    string,
    unknown
  >;
  assert.equal(output.status, "completed");
  assert.equal(output.accepted, true);
  assert.equal(output.started, true);
  assert.equal(output.observedOutcome, "confirmed");
  assert.equal(output.attribution, "exact_target_effect");
  assert.equal(output.effectsKnown, true);
  assert.deepEqual(output.position, { x: 2, y: 64, z: 0 });
  assert.equal(output.expectedBlock, "dirt");
  assert.equal(output.observedBlock, "air");
  assert.equal(Array.isArray(output.evidenceRefs), true);

  const operationId = operationIdFor(executionId);
  const lookup = await port.getOperationStatus?.(operationId);
  assert.equal(lookup?.status, "known");
  assert.equal(lookup?.result?.status, "completed");
  assert.deepEqual(lookup?.result?.consumedEffects, [
    { effectKey: "block:edit", amount: 1 },
  ]);

  await value.fixture.runtime.shutdown();
  await value.adapter.shutdown();
  await registered.registry.close();
  await rm(value.directory, { recursive: true, force: true });
});

test("E2: a single divergent identity field returns binding_unavailable", async () => {
  const registered = await registeredFixture();
  const transport = createActionTransport({
    blocks: [block("dirt", { x: 2, y: 64, z: 0 })],
  });
  const value = await harness(registered, transport);
  const binding = bindingFor(value, "block.mine");
  const port = value.adapter.getSkillAdapterPort(BINDING);
  const environment = await port.getEnvironment();
  const description = baseDescription({
    namespace: binding.declaration.definition.namespace,
    skillId: binding.declaration.definition.skillId,
    implementation: {
      ...identityOf(binding),
      providerRegistrationRevision: "sha256:divergent",
    },
    ref: binding.registration.ref,
    contract: binding.declaration.definition.execution.contract,
    environment,
    inputs: { position: { x: 2, y: 64, z: 0 } },
  });
  const executionId = "b12-e2-wrong-identity";
  const material = await createMaterial({
    description,
    binding: port.binding,
    environment,
    executionId,
    store: value.fixture.store,
  });
  const outcome = await startMaterial(value.fixture, {
    executionId,
    material,
    port,
  });
  assert.notEqual(outcome.kind, "accepted");
  assert.equal(
    JSON.stringify(outcome).includes("binding_unavailable"),
    true,
    JSON.stringify(outcome)
  );
  assert.equal(digCalls(value.bot), 0);

  await value.fixture.runtime.shutdown();
  await value.adapter.shutdown();
  await registered.registry.close();
  await rm(value.directory, { recursive: true, force: true });
});

test("E2: malformed inputs are rejected before the durable dispatch boundary", async () => {
  const registered = await registeredFixture();
  const transport = createActionTransport({
    blocks: [block("dirt", { x: 2, y: 64, z: 0 })],
  });
  const value = await harness(registered, transport);
  const binding = bindingFor(value, "block.mine");
  const port = value.adapter.getSkillAdapterPort(BINDING);
  const environment = await port.getEnvironment();
  const description = baseDescription({
    namespace: binding.declaration.definition.namespace,
    skillId: binding.declaration.definition.skillId,
    implementation: identityOf(binding),
    ref: binding.registration.ref,
    contract: binding.declaration.definition.execution.contract,
    environment,
    inputs: { position: { x: 2, y: 64, z: 0 }, unexpected: true },
  });
  const executionId = "b12-e2-invalid";
  const material = await createMaterial({
    description,
    binding: port.binding,
    environment,
    executionId,
    store: value.fixture.store,
  });
  const outcome = await startMaterial(value.fixture, {
    executionId,
    material,
    port,
  });
  assert.equal(outcome.kind, "accepted");
  assert.equal(
    await waitForTerminal(value.fixture.runtime, executionId),
    "failed"
  );
  assert.equal(digCalls(value.bot), 0);
  const stored = await value.fixture.store.findByExecutionId(executionId);
  assert.ok(stored);
  assert.equal(stored.report.calls[0]?.status, "rejected");
  const lookup = await port.getOperationStatus?.(operationIdFor(executionId));
  assert.equal(lookup?.status, "unknown");

  await value.fixture.runtime.shutdown();
  await value.adapter.shutdown();
  await registered.registry.close();
  await rm(value.directory, { recursive: true, force: true });
});

const E3_FIXTURE = fileURLToPath(
  new URL("./fixtures/b12-e3-child.ts", import.meta.url)
);

function runE3(args: readonly string[]) {
  return spawnSync(process.execPath, [E3_FIXTURE, ...args], {
    encoding: "utf8",
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
}

test("E3: a separate process restores the exact registration and operation without replay", async () => {
  const root = await mkdtemp(join(tmpdir(), "b12-e3-"));
  try {
    const prepared = runE3(["--mode", "prepare", "--root", root]);
    assert.equal(prepared.status, 0, `prepare failed: ${prepared.stderr}`);
    const artifact = JSON.parse(
      await readFile(join(root, "artifact.json"), "utf8")
    ) as {
      operationId: string;
      resultStatus: string;
      consumed: Array<{ effectKey: string; amount: number }>;
    };
    assert.equal(artifact.resultStatus, "completed");
    assert.deepEqual(artifact.consumed, [
      { effectKey: "block:edit", amount: 1 },
    ]);

    const restored = runE3(["--mode", "restore", "--root", root]);
    assert.equal(restored.status, 0, `restore failed: ${restored.stderr}`);
    const result = JSON.parse(
      restored.stdout.trim().split("\n").at(-1) ?? "{}"
    ) as {
      registrationStatus: string | null;
      registrationMatches: boolean;
      lookupStatus: string | null;
      resultStatus: string | null;
      consumed: Array<{ effectKey: string; amount: number }>;
      implementationAvailable: boolean;
      digCalls: number;
    };
    assert.equal(result.registrationStatus, "registered");
    assert.equal(result.registrationMatches, true);
    assert.equal(result.lookupStatus, "known");
    assert.equal(result.resultStatus, "completed");
    assert.deepEqual(result.consumed, [{ effectKey: "block:edit", amount: 1 }]);
    assert.equal(result.implementationAvailable, true);
    assert.equal(result.digCalls, 0, "restore must not replay the game action");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("E2: registered look and move.step run through L4 and the ledger", async () => {
  const registered = await registeredFixture();
  const ground = [];
  for (let z = -4; z <= 1; z += 1) {
    ground.push(block("stone", { x: 0, y: 63, z }));
  }
  const transport = createActionTransport({ blocks: ground });
  const value = await harness(registered, transport);
  const port = value.adapter.getSkillAdapterPort(BINDING);
  const environment = await port.getEnvironment();
  const cases = [
    {
      skillId: "look",
      executionId: "b18-e2-look",
      inputs: { yaw: 0.5, pitch: 0.25 },
      method: "look",
      assertOutput: (output: Record<string, unknown>) => {
        assert.equal(output.status, "completed");
        assert.equal(output.effectsKnown, true);
      },
    },
    {
      skillId: "move.step",
      executionId: "b18-e2-step",
      inputs: { direction: "N", distance: 1, maxDurationMs: 2000 },
      method: "look",
      assertOutput: (output: Record<string, unknown>) => {
        assert.equal(output.status, "completed");
        assert.equal(output.requestedDistance, 1);
      },
    },
  ];
  for (const testCase of cases) {
    const callsBefore = value.bot.calls.filter(
      (call) => call.method === testCase.method
    ).length;
    const binding = bindingFor(value, testCase.skillId);
    const description = baseDescription({
      namespace: binding.declaration.definition.namespace,
      skillId: binding.declaration.definition.skillId,
      implementation: identityOf(binding),
      ref: binding.registration.ref,
      contract: binding.declaration.definition.execution.contract,
      environment,
      inputs: testCase.inputs,
    });
    const material = await createMaterial({
      description,
      binding: port.binding,
      environment,
      executionId: testCase.executionId,
      store: value.fixture.store,
    });
    const outcome = await startMaterial(value.fixture, {
      executionId: testCase.executionId,
      material,
      port,
    });
    assert.equal(outcome.kind, "accepted", testCase.skillId);
    assert.equal(
      await waitForTerminal(value.fixture.runtime, testCase.executionId),
      "completed",
      testCase.skillId
    );
    assert.equal(
      callsBefore <
        value.bot.calls.filter((call) => call.method === testCase.method)
          .length,
      true,
      testCase.skillId
    );
    const stored = await value.fixture.store.findByExecutionId(
      testCase.executionId
    );
    assert.ok(stored);
    const output = stored.program.calls["root"]?.output as Record<
      string,
      unknown
    >;
    testCase.assertOutput(output);
  }

  await value.fixture.runtime.shutdown();
  await value.adapter.shutdown();
  await registered.registry.close();
  await rm(value.directory, { recursive: true, force: true });
});
