/**
 * E2: the real L4 execution runtime drives the real B06 port, real ledger and
 * real B05 action runtime. Only the transport and the trusted Base mapping
 * are controlled.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { BaseImplementationIdentity } from "@ludensagent/execution/contracts";

import type {
  MinecraftAdapter,
  MinecraftBaseActionImplementation,
} from "../src/index.ts";
import { createFileOperationStore } from "../src/operations/file-store.ts";
import { operationEffectsFingerprint } from "../src/operations/identity.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";
import {
  baseDescription,
  createL4Fixture,
  createMaterial,
  operationIdFor,
  startMaterial,
  waitForTerminal,
} from "./fixtures/l4-minecraft.ts";

const BINDING = { portId: "port.l4", scopeId: "scope.l4" };
const NAMESPACE = "minecraft-mineflayer:port.l4:scope.l4";
const WORLD = { worldIdentity: "world.l4", worldGeneration: "gen-1" };
const MINE_IDENTITY: BaseImplementationIdentity = {
  registrationId: "reg.l4.mine",
  providerRegistrationRevision: "rev.l4",
  bindingKey: "binding.l4.mine",
  implementationId: "impl.minecraft.mine_cell",
  implementationVersion: "1.0.0",
};
const LOOK_IDENTITY: BaseImplementationIdentity = {
  registrationId: "reg.l4.look",
  providerRegistrationRevision: "rev.l4",
  bindingKey: "binding.l4.look",
  implementationId: "impl.minecraft.look",
  implementationVersion: "1.0.0",
};
const MINE_INPUTS = { position: { x: 2, y: 63, z: 0 }, expectedBlock: "dirt" };

interface L4Harness {
  readonly adapter: MinecraftAdapter;
  readonly directory: string;
  readonly mineCalls: number[];
  readonly lookCalls: number[];
  readonly port: ReturnType<MinecraftAdapter["getSkillAdapterPort"]>;
}

async function createHarness(directory?: string): Promise<L4Harness> {
  const root = directory ?? (await mkdtemp(join(tmpdir(), "b06-l4-")));
  const mineCalls: number[] = [];
  const lookCalls: number[] = [];
  let adapter: MinecraftAdapter | null = null;
  const mineBase: MinecraftBaseActionImplementation = {
    identity: MINE_IDENTITY,
    declareEffects: () => [{ effectKey: "block:edit", amount: 1 }],
    async invoke(request) {
      const position = request.inputs.position as
        | { x: number; y: number; z: number }
        | undefined;
      if (position === undefined) throw new Error("missing position");
      mineCalls.push(position.x);
      const expectedBlock =
        typeof request.inputs.expectedBlock === "string"
          ? request.inputs.expectedBlock
          : undefined;
      return adapter!.actions.mineCell({
        position,
        ...(expectedBlock === undefined ? {} : { expectedBlock }),
      });
    },
  };
  const lookBase: MinecraftBaseActionImplementation = {
    identity: LOOK_IDENTITY,
    async invoke() {
      lookCalls.push(1);
      return adapter!.actions.look({ yaw: 0.25, pitch: 0.125 });
    },
  };
  const transport = createActionTransport({
    blocks: [block("dirt", { x: 2, y: 63, z: 0 }), block("stone", { x: 0, y: 63, z: 0 })],
  });
  adapter = createActionAdapter(transport, {
    worldIdentity: WORLD.worldIdentity,
    worldGeneration: WORLD.worldGeneration,
    operationLedger: {
      directory: root,
      effectLimits: [{ effectKey: "block:edit", amount: 4 }],
    },
    baseImplementations: [mineBase, lookBase],
  });
  await startActionAdapter(adapter, transport);
  return {
    adapter,
    directory: root,
    mineCalls,
    lookCalls,
    port: adapter.getSkillAdapterPort(BINDING),
  };
}

test("E2: a real L4 base call reserves strictly, dispatches once and settles", async () => {
  const harness = await createHarness();
  const fixture = createL4Fixture();
  const environment = await harness.port.getEnvironment();
  const description = baseDescription({
    namespace: "minecraft.b06",
    skillId: "mine",
    implementation: MINE_IDENTITY,
    environment,
    inputs: MINE_INPUTS,
  });
  const executionId = "exec-l4-mine";
  const material = await createMaterial({
    description,
    binding: harness.port.binding,
    environment,
    executionId,
    store: fixture.store,
  });

  const outcome = await startMaterial(fixture, {
    executionId,
    material,
    port: harness.port,
  });
  assert.equal(outcome.kind, "accepted");
  assert.equal(await waitForTerminal(fixture.runtime, executionId), "completed");
  assert.equal(harness.mineCalls.length, 1);

  const stored = await fixture.store.findByExecutionId(executionId);
  assert.ok(stored);
  assert.equal(stored.report.effectEnforcement, "strict");
  assert.equal(stored.report.calls[0]?.status, "completed");
  assert.deepEqual(stored.report.calls[0]?.consumedEffects, [
    { effectKey: "block:edit", amount: 1 },
  ]);
  assert.deepEqual(stored.report.observedEffects, [
    { effectKey: "block:edit", amount: 1 },
  ]);

  const operationId = operationIdFor(executionId);
  const lookup = await harness.port.getOperationStatus?.(operationId);
  assert.equal(lookup?.status, "known");
  assert.equal(lookup?.result?.operationId, operationId);
  assert.equal(lookup?.result?.effectsKnown, true);
  assert.deepEqual(await harness.port.getOperationStatus?.("op-does-not-exist"), {
    status: "unknown",
    reason: "operation_not_found",
  });
  await fixture.runtime.shutdown();
  await harness.adapter.shutdown();
});

test("E2: a prepared checkpoint retries through lookup-free dispatch exactly once", async () => {
  const harness = await createHarness();
  const fixture = createL4Fixture();
  const environment = await harness.port.getEnvironment();
  const description = baseDescription({
    namespace: "minecraft.b06",
    skillId: "mine.prepared",
    implementation: MINE_IDENTITY,
    environment,
    inputs: MINE_INPUTS,
  });
  const executionId = "exec-l4-prepared";
  const operationId = operationIdFor(executionId);
  const reservation = await harness.port.reserveEffect?.({
    operationId,
    implementation: MINE_IDENTITY,
    effects: [{ effectKey: "block:edit", amount: 1 }],
  });
  assert.deepEqual(reservation, { kind: "reserved" });

  const material = await createMaterial({
    description,
    binding: harness.port.binding,
    environment,
    executionId,
    store: fixture.store,
  });
  const seeded = {
    ...material,
    version: material.version + 1,
    updatedAt: material.updatedAt,
    program: {
      ...material.program,
      pendingOperation: {
        path: "root",
        callId: "root",
        operationId,
        implementation: MINE_IDENTITY,
        ref: description.root,
        status: "prepared" as const,
        preparedAt: 4_000,
      },
    },
  };
  await fixture.store.update(seeded, material.version);

  const outcome = await startMaterial(fixture, {
    executionId,
    material: seeded,
    port: harness.port,
  });
  assert.equal(outcome.kind, "accepted", JSON.stringify(outcome));
  assert.equal(await waitForTerminal(fixture.runtime, executionId), "completed");
  assert.equal(harness.mineCalls.length, 1);
  await fixture.runtime.shutdown();
  await harness.adapter.shutdown();
});

test("E2: a dispatching checkpoint without a result stays unknown and is not replayed", async () => {
  const harness = await createHarness();
  const fixture = createL4Fixture();
  const environment = await harness.port.getEnvironment();
  const description = baseDescription({
    namespace: "minecraft.b06",
    skillId: "look.pending",
    implementation: LOOK_IDENTITY,
    environment,
    inputs: {},
  });
  const executionId = "exec-l4-pending";
  const operationId = "op-l4-pending";
  await createFileOperationStore({ directory: harness.directory }).create({
    format: "ludens.minecraft-operation-ledger",
    schemaVersion: 1,
    namespace: NAMESPACE,
    binding: BINDING,
    operationId,
    implementation: LOOK_IDENTITY,
    inputs: {},
    inputsFingerprint: null,
    effectFingerprint: operationEffectsFingerprint([]),
    reservedEffects: [],
    world: {
      worldIdentity: WORLD.worldIdentity,
      worldGeneration: WORLD.worldGeneration,
      characterId: "Ludens",
      dimension: "overworld",
      sourceEpoch: 1,
      environmentRevision: environment.environmentRevision,
      ownerId: "owner",
    },
    phase: "dispatching",
    actionId: null,
    receivedAt: 4_000,
    dispatchingAt: 4_001,
    finishedAt: null,
    result: null,
    consumption: {
      reserved: [],
      consumed: [],
      unknown: false,
      settled: false,
      settlementOutcome: null,
      conflict: false,
    },
    evidence: [],
    diagnostics: [],
    version: 0,
  });
  const material = await createMaterial({
    description,
    binding: harness.port.binding,
    environment,
    executionId,
    store: fixture.store,
  });
  const seeded = {
    ...material,
    version: material.version + 1,
    updatedAt: material.updatedAt,
    program: {
      ...material.program,
      pendingOperation: {
        path: "root",
        callId: "root",
        operationId,
        implementation: LOOK_IDENTITY,
        ref: description.root,
        status: "dispatching" as const,
        preparedAt: 4_000,
      },
    },
  };
  await fixture.store.update(seeded, material.version);

  const outcome = await startMaterial(fixture, {
    executionId,
    material: seeded,
    port: harness.port,
  });
  assert.equal(outcome.kind, "accepted", JSON.stringify(outcome));
  const terminal = await waitForTerminal(fixture.runtime, executionId);
  assert.equal(terminal, "unknown", JSON.stringify(await fixture.runtime.getStatus(executionId)));
  assert.equal(harness.lookCalls.length, 0);
  assert.deepEqual(await harness.port.getOperationStatus?.(operationId), {
    status: "unknown",
    reason: "dispatch_result_unknown",
  });
  await fixture.runtime.shutdown();
  await harness.adapter.shutdown();
});

test("E2: a dispatching checkpoint with a persisted result recovers without dispatch", async () => {
  const harness = await createHarness();
  const fixture = createL4Fixture();
  const environment = await harness.port.getEnvironment();
  const description = baseDescription({
    namespace: "minecraft.b06",
    skillId: "look.recovered",
    implementation: LOOK_IDENTITY,
    environment,
    inputs: {},
  });
  const executionId = "exec-l4-recovered";
  const operationId = "op-l4-recovered";
  const result = {
    operationId,
    status: "completed" as const,
    summary: "the original look receipt was persisted before the crash",
    observedAt: 4_500,
    evidence: [],
    consumedEffects: [],
    effectsKnown: true,
  };
  await createFileOperationStore({ directory: harness.directory }).create({
    format: "ludens.minecraft-operation-ledger",
    schemaVersion: 1,
    namespace: NAMESPACE,
    binding: BINDING,
    operationId,
    implementation: LOOK_IDENTITY,
    inputs: {},
    inputsFingerprint: null,
    effectFingerprint: operationEffectsFingerprint([]),
    reservedEffects: [],
    world: {
      worldIdentity: WORLD.worldIdentity,
      worldGeneration: WORLD.worldGeneration,
      characterId: "Ludens",
      dimension: "overworld",
      sourceEpoch: 1,
      environmentRevision: environment.environmentRevision,
      ownerId: "owner",
    },
    phase: "completed",
    actionId: "action.recovered",
    receivedAt: 4_000,
    dispatchingAt: 4_001,
    finishedAt: 4_500,
    result,
    consumption: {
      reserved: [],
      consumed: [],
      unknown: false,
      settled: false,
      settlementOutcome: null,
      conflict: false,
    },
    evidence: [],
    diagnostics: [],
    version: 0,
  });
  const material = await createMaterial({
    description,
    binding: harness.port.binding,
    environment,
    executionId,
    store: fixture.store,
  });
  const seeded = {
    ...material,
    version: material.version + 1,
    updatedAt: material.updatedAt,
    program: {
      ...material.program,
      pendingOperation: {
        path: "root",
        callId: "root",
        operationId,
        implementation: LOOK_IDENTITY,
        ref: description.root,
        status: "dispatching" as const,
        preparedAt: 4_000,
      },
    },
  };
  await fixture.store.update(seeded, material.version);

  const outcome = await startMaterial(fixture, {
    executionId,
    material: seeded,
    port: harness.port,
  });
  assert.equal(outcome.kind, "accepted", JSON.stringify(outcome));
  const terminal = await waitForTerminal(fixture.runtime, executionId);
  assert.equal(terminal, "completed", JSON.stringify(await fixture.runtime.getStatus(executionId)));
  assert.equal(harness.lookCalls.length, 0);
  const stored = await fixture.store.findByExecutionId(executionId);
  assert.equal(stored?.report.calls[0]?.operationId, operationId);
  assert.equal(stored?.report.calls[0]?.status, "completed");
  await fixture.runtime.shutdown();
  await harness.adapter.shutdown();
  await rm(harness.directory, { recursive: true, force: true });
});
