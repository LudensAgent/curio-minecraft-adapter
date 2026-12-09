/**
 * B06 durable operation ledger: identity, dispatch boundary, recovery lookup,
 * idempotent effect settlement and cross-binding/world isolation.
 *
 * The adapter, action runtime and file store are the production
 * implementations. Only the transport and the injected trusted Base are
 * controlled.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type {
  AdapterEffectDeclaration,
  BaseImplementationIdentity,
} from "@ludensagent/execution/contracts";

import type {
  MinecraftActionResult,
  MinecraftAdapter,
  MinecraftBaseActionImplementation,
} from "../src/index.ts";
import { createFileOperationStore } from "../src/operations/file-store.ts";
import { createMinecraftOperationLedger } from "../src/operations/ledger.ts";
import type { MinecraftOperationRecord } from "../src/operations/types.ts";
import {
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

const IDENTITY: BaseImplementationIdentity = {
  registrationId: "reg.b06",
  providerRegistrationRevision: "rev.b06",
  bindingKey: "binding.b06.test",
  implementationId: "impl.minecraft.look",
  implementationVersion: "1.0.0",
};

const BINDING = { portId: "port.b06", scopeId: "scope.b06" };
const NAMESPACE = JSON.stringify([
  "ludens.minecraft-operation",
  "minecraft-mineflayer",
  BINDING.portId,
  BINDING.scopeId,
]);
const WORLD = { worldIdentity: "world.b06", worldGeneration: "gen-1" };

interface Harness {
  readonly adapter: MinecraftAdapter;
  readonly directory: string;
  readonly calls: string[];
  readonly clock: () => number;
  readonly port: ReturnType<MinecraftAdapter["getSkillAdapterPort"]>;
  readonly base: MinecraftBaseActionImplementation;
}

async function createHarness(
  options: {
    readonly effectLimits?: readonly AdapterEffectDeclaration[];
    readonly worldGeneration?: string;
    readonly worldIdentity?: string;
    readonly directory?: string;
    readonly hook?: (operationId: string) => Promise<MinecraftActionResult> | null;
  } = {}
): Promise<Harness> {
  const directory = options.directory ?? (await mkdtemp(join(tmpdir(), "b06-ledger-")));
  const calls: string[] = [];
  let ticks = 10_000;
  const clock = () => (ticks += 1);
  let adapter: MinecraftAdapter | null = null;
  const base: MinecraftBaseActionImplementation = {
    identity: IDENTITY,
    async invoke(request): Promise<MinecraftActionResult> {
      calls.push(request.operationId);
      const hooked = options.hook?.(request.operationId) ?? null;
      if (hooked !== null) return hooked;
      return adapter!.actions.look({ yaw: 0.25, pitch: 0.125 });
    },
  };
  const transport = createActionTransport();
  adapter = createActionAdapter(transport, {
    worldIdentity: options.worldIdentity ?? WORLD.worldIdentity,
    worldGeneration: options.worldGeneration ?? WORLD.worldGeneration,
    now: clock,
    operationLedger: {
      directory,
      ...(options.effectLimits === undefined
        ? {}
        : { effectLimits: options.effectLimits }),
    },
    baseImplementations: [base],
  });
  await startActionAdapter(adapter, transport);
  return {
    adapter,
    directory,
    calls,
    clock,
    port: adapter.getSkillAdapterPort(BINDING),
    base,
  };
}

async function getImplementation(port: Harness["port"]) {
  const implementation = await port.getBaseImplementation(IDENTITY);
  assert.ok(implementation);
  return implementation;
}

async function records(directory: string): Promise<MinecraftOperationRecord[]> {
  // The namespace is private to the adapter; the tests inspect the only
  // namespace directory the harness created. Each operation owns an
  // immutable version directory; the highest version is the current state.
  const namespaces = (await readdir(directory)).filter((entry) => entry.startsWith("ns-"));
  assert.equal(namespaces.length, 1);
  const namespaceDirectory = join(directory, namespaces[0]!);
  const records: MinecraftOperationRecord[] = [];
  for (const entry of await readdir(namespaceDirectory)) {
    if (entry.startsWith("op-")) {
      const versions = (await readdir(join(namespaceDirectory, entry)))
        .filter((file) => /^v\d+\.json$/.test(file))
        .sort((left, right) => Number(right.slice(1, -5)) - Number(left.slice(1, -5)));
      assert.ok(versions[0] !== undefined, "an operation directory must hold a version");
      records.push(
        JSON.parse(
          await readFile(join(namespaceDirectory, entry, versions[0]!), "utf8")
        )
      );
    } else if (entry.endsWith(".json")) {
      records.push(JSON.parse(await readFile(join(namespaceDirectory, entry), "utf8")));
    }
  }
  return records;
}

test("the same operationId reuses the stored result and never invokes twice", async () => {
  const harness = await createHarness();
  const implementation = await getImplementation(harness.port);
  const request = {
    operationId: "op-stable",
    implementation: IDENTITY,
    inputs: { yaw: 0.25, pitch: 0.125 },
    reservedEffects: [],
  };

  const first = await implementation.invoke(request);
  assert.equal(first.status, "completed");
  assert.equal(first.operationId, "op-stable");
  const second = await implementation.invoke(request);
  assert.deepEqual(second, first);
  assert.equal(harness.calls.length, 1);

  const lookup = await harness.port.getOperationStatus?.("op-stable");
  assert.equal(lookup?.status, "known");
  assert.deepEqual(lookup?.result, first);
  await harness.adapter.shutdown();
});

test("key order does not create a conflict, but changed inputs or implementation do", async () => {
  const harness = await createHarness();
  const implementation = await getImplementation(harness.port);

  const first = await implementation.invoke({
    operationId: "op-order",
    implementation: IDENTITY,
    inputs: { a: 1, b: { x: 2, y: 3 } },
    reservedEffects: [],
  });
  assert.equal(first.status, "completed");

  const reordered = await implementation.invoke({
    operationId: "op-order",
    implementation: IDENTITY,
    inputs: { b: { y: 3, x: 2 }, a: 1 },
    reservedEffects: [],
  });
  assert.deepEqual(reordered, first);
  assert.equal(harness.calls.length, 1);

  const changed = await implementation.invoke({
    operationId: "op-order",
    implementation: IDENTITY,
    inputs: { a: 2, b: { x: 2, y: 3 } },
    reservedEffects: [],
  });
  assert.equal(changed.status, "rejected");
  assert.equal(changed.error?.code, "operation_conflict");

  const otherIdentity = { ...IDENTITY, implementationVersion: "2.0.0" };
  const unregistered = await harness.port.getBaseImplementation(otherIdentity);
  assert.equal(unregistered, null);
  const wrongIdentity = await implementation.invoke({
    operationId: "op-order",
    implementation: otherIdentity,
    inputs: { a: 1, b: { x: 2, y: 3 } },
    reservedEffects: [],
  });
  assert.equal(wrongIdentity.status, "rejected");
  assert.equal(wrongIdentity.error?.code, "implementation_conflict");
  await harness.adapter.shutdown();
});

test("concurrent invokes admit exactly one dispatch and report the other as unknown", async () => {
  const harness = await createHarness({
    hook: async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return harness.adapter.actions.look({ yaw: 0.5, pitch: 0.25 });
    },
  });
  const implementation = await getImplementation(harness.port);
  const request = {
    operationId: "op-concurrent",
    implementation: IDENTITY,
    inputs: {},
    reservedEffects: [],
  };

  const [first, second] = await Promise.all([
    implementation.invoke(request),
    implementation.invoke(request),
  ]);
  assert.equal(harness.calls.length, 1);
  const statuses = [first.status, second.status].sort();
  assert.deepEqual(statuses, ["completed", "unknown"]);
  await harness.adapter.shutdown();
});

test("reserve and settle are idempotent and the unknown boundary never settles to zero", async () => {
  const harness = await createHarness({
    effectLimits: [{ effectKey: "block:edit", amount: 5 }],
  });
  const reserved = await harness.port.reserveEffect?.({
    operationId: "op-settle",
    implementation: IDENTITY,
    effects: [{ effectKey: "block:edit", amount: 1 }],
  });
  assert.deepEqual(reserved, { kind: "reserved" });
  assert.deepEqual(
    await harness.port.reserveEffect?.({
      operationId: "op-settle",
      implementation: IDENTITY,
      effects: [{ effectKey: "block:edit", amount: 1 }],
    }),
    { kind: "reserved" }
  );

  // A receipt whose target moved but whose consumption could not be measured.
  const implementationResult = await harness.adapter.actions.look({ yaw: 0.1, pitch: 0.1 });
  const receipt = { ...implementationResult, effectsKnown: false };

  const direct = createMinecraftOperationLedger({
    store: createFileOperationStore({ directory: harness.directory }),
    namespace: NAMESPACE,
    binding: BINDING,
    readWorld: () => ({
      worldIdentity: WORLD.worldIdentity,
      worldGeneration: WORLD.worldGeneration,
      characterId: "Ludens",
      dimension: "overworld",
      sourceEpoch: 1,
      environmentRevision: "env",
      ownerId: "owner",
    }),
    now: harness.clock,
    effectLimits: [{ effectKey: "block:edit", amount: 5 }],
  });

  const result = await direct.invoke(
    {
      operationId: "op-unknown-boundary",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [{ effectKey: "block:edit", amount: 1 }],
    },
    async () => receipt
  );
  assert.equal(result.effectsKnown, false);

  await direct.settle({
    operationId: "op-unknown-boundary",
    reserved: [{ effectKey: "block:edit", amount: 1 }],
    consumed: [],
    outcome: "unknown",
  });
  const stored = (await records(harness.directory)).find(
    (entry) => entry.operationId === "op-unknown-boundary"
  );
  assert.ok(stored);
  assert.equal(stored.consumption.settled, true);
  assert.equal(stored.consumption.unknown, true);
  assert.deepEqual(stored.consumption.consumed, []);
  await harness.adapter.shutdown();
});

test("a single reservation line is enforced atomically across operation ids", async () => {
  const harness = await createHarness({
    effectLimits: [{ effectKey: "block:edit", amount: 1 }],
  });

  const first = await harness.port.reserveEffect?.({
    operationId: "op-budget-a",
    implementation: IDENTITY,
    effects: [{ effectKey: "block:edit", amount: 1 }],
  });
  assert.deepEqual(first, { kind: "reserved" });
  const second = await harness.port.reserveEffect?.({
    operationId: "op-budget-b",
    implementation: IDENTITY,
    effects: [{ effectKey: "block:edit", amount: 1 }],
  });
  assert.equal(second?.kind, "rejected");
  await harness.adapter.shutdown();
});

test("an unconfigured effect key is unsupported instead of a fake strict reservation", async () => {
  const harness = await createHarness();
  const reply = await harness.port.reserveEffect?.({
    operationId: "op-unsupported",
    implementation: IDENTITY,
    effects: [{ effectKey: "item:snowball", amount: 1 }],
  });
  assert.equal(reply?.kind, "unsupported");
  await harness.adapter.shutdown();
});

test("an operation from another binding is not disclosed and a world change blocks redispatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "b06-ledger-world-"));
  const first = await createHarness({ directory });
  const implementation = await getImplementation(first.port);
  const result = await implementation.invoke({
    operationId: "op-world",
    implementation: IDENTITY,
    inputs: {},
    reservedEffects: [],
  });
  assert.equal(result.status, "completed");
  await first.adapter.shutdown();

  const renamed = first.adapter.getSkillAdapterPort({
    portId: "port.other",
    scopeId: "scope.other",
  });
  assert.deepEqual(await renamed.getOperationStatus?.("op-world"), {
    status: "unknown",
    reason: "operation_not_found",
  });

  const second = await createHarness({ directory, worldGeneration: "gen-2" });
  assert.deepEqual(await second.port.getOperationStatus?.("op-world"), {
    status: "unknown",
    reason: "world_or_character_changed",
  });
  const secondImplementation = await getImplementation(second.port);
  const afterWorldChange = await secondImplementation.invoke({
    operationId: "op-world",
    implementation: IDENTITY,
    inputs: {},
    reservedEffects: [],
  });
  assert.equal(afterWorldChange.status, "unknown");
  assert.equal(afterWorldChange.error?.code, "world_changed");
  assert.equal(second.calls.length, 0);
  await second.adapter.shutdown();
});

test("the real port rejects an empty operation id before the ledger", async () => {
  const harness = await createHarness();
  const implementation = await getImplementation(harness.port);
  const result = await implementation.invoke({
    operationId: "",
    implementation: IDENTITY,
    inputs: {},
    reservedEffects: [],
  });
  assert.equal(result.status, "rejected");
  assert.equal(result.error?.code, "invalid_operation_id");
  assert.equal(harness.calls.length, 0);
  await harness.adapter.shutdown();
});

test("missing trusted world identity rejects persistent dispatch but keeps local actions", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport, {
    operationLedger: { directory: await mkdtemp(join(tmpdir(), "b06-identity-")) },
    baseImplementations: [
      {
        identity: IDENTITY,
        invoke: () => adapter.actions.look({ yaw: 0, pitch: 0 }),
      },
    ],
  });
  await startActionAdapter(adapter, transport);
  const port = adapter.getSkillAdapterPort(BINDING);
  const implementation = await port.getBaseImplementation(IDENTITY);
  assert.ok(implementation);
  const result = await implementation.invoke({
    operationId: "op-no-world",
    implementation: IDENTITY,
    inputs: {},
    reservedEffects: [],
  });
  assert.equal(result.status, "rejected");
  assert.equal(result.error?.code, "identity_unverified");

  const local = await adapter.actions.look({ yaw: 0.2, pitch: 0.1 });
  assert.equal(local.status, "completed");
  await adapter.shutdown();
});

test("the ledger store survives a fresh in-process store instance", async () => {
  const directory = await mkdtemp(join(tmpdir(), "b06-restart-"));
  const harness = await createHarness({ directory });
  const implementation = await getImplementation(harness.port);
  const original = await implementation.invoke({
    operationId: "op-restart",
    implementation: IDENTITY,
    inputs: { value: 1 },
    reservedEffects: [],
  });
  await harness.adapter.shutdown();

  const reopened = createMinecraftOperationLedger({
    store: createFileOperationStore({ directory }),
    namespace: NAMESPACE,
    binding: BINDING,
    readWorld: () => ({
      worldIdentity: WORLD.worldIdentity,
      worldGeneration: WORLD.worldGeneration,
      characterId: "Ludens",
      dimension: "overworld",
      sourceEpoch: 7,
      environmentRevision: "env",
      ownerId: "another-owner",
    }),
    now: harness.clock,
  });
  const lookup = await reopened.lookup("op-restart");
  assert.equal(lookup.status, "known");
  assert.deepEqual(lookup.result, original);
  const again = await reopened.invoke(
    {
      operationId: "op-restart",
      implementation: IDENTITY,
      inputs: { value: 1 },
      reservedEffects: [],
    },
    async () => {
      throw new Error("must not dispatch again");
    }
  );
  assert.deepEqual(again, original);
});

test("corrupt ledger data fails closed without dispatching", async () => {
  const directory = await mkdtemp(join(tmpdir(), "b06-corrupt-"));
  // Create a valid namespace directory and a corrupt record.
  const namespace = NAMESPACE;
  const harness = await createHarness({ directory });
  const implementation = await getImplementation(harness.port);
  await implementation.invoke({
    operationId: "op-seed",
    implementation: IDENTITY,
    inputs: {},
    reservedEffects: [],
  });
  await harness.adapter.shutdown();
  const namespaces = (await readdir(directory)).filter((entry) => entry.startsWith("ns-"));
  const namespaceDirectory = join(directory, namespaces[0]!);
  const operationDirectory = (await readdir(namespaceDirectory)).find((entry) =>
    entry.startsWith("op-")
  );
  assert.ok(operationDirectory !== undefined);
  const versionFiles = (await readdir(join(namespaceDirectory, operationDirectory)))
    .filter((entry) => entry.endsWith(".json"))
    .sort((left, right) => Number(right.slice(1, -5)) - Number(left.slice(1, -5)));
  assert.ok(versionFiles[0] !== undefined);
  await (await import("node:fs/promises")).writeFile(
    join(namespaceDirectory, operationDirectory, versionFiles[0]!),
    "{ not json",
    "utf8"
  );

  const reopened = createMinecraftOperationLedger({
    store: createFileOperationStore({ directory }),
    namespace,
    binding: BINDING,
    readWorld: () => ({
      worldIdentity: WORLD.worldIdentity,
      worldGeneration: WORLD.worldGeneration,
      characterId: "Ludens",
      dimension: "overworld",
      sourceEpoch: 1,
      environmentRevision: "env",
      ownerId: "owner",
    }),
    now: harness.clock,
  });
  const lookup = await reopened.lookup("op-seed");
  assert.equal(lookup.status, "unknown");
  assert.match(lookup.reason ?? "", /unreadable/);
  let dispatched = false;
  const result = await reopened.invoke(
    {
      operationId: "op-seed",
      implementation: IDENTITY,
      inputs: {},
      reservedEffects: [],
    },
    async () => {
      dispatched = true;
      throw new Error("must not run");
    }
  );
  assert.equal(result.status, "unknown");
  assert.equal(dispatched, false);
  await rm(directory, { recursive: true, force: true });
});

test("invoke skips O(N) store.list scans when no configured effect limit matches reservedEffects", async (t) => {
  const cases = [
    {
      name: "no effectLimits configured",
      effectLimits: undefined,
      effects: [{ effectKey: "block:edit", amount: 1 }],
      expectListCalls: 0,
      expectSecondStatus: "completed",
    },
    {
      name: "effectLimits configured only for unrelated effect keys",
      effectLimits: [{ effectKey: "item:torch", amount: 1 }],
      effects: [{ effectKey: "block:edit", amount: 1 }],
      expectListCalls: 0,
      expectSecondStatus: "completed",
    },
    {
      name: "effectLimits covers reserved effect key and enforces budget",
      effectLimits: [{ effectKey: "block:edit", amount: 1 }],
      effects: [{ effectKey: "block:edit", amount: 1 }],
      expectListCalls: 2,
      expectSecondStatus: "rejected",
    },
  ] as const;

  for (const tc of cases) {
    await t.test(tc.name, async () => {
      const directory = await mkdtemp(join(tmpdir(), "b06-list-skip-"));
      try {
        const backing = createFileOperationStore({ directory });
        let listCalls = 0;
        const store = {
          ...backing,
          list: async (ns: string) => {
            listCalls += 1;
            return backing.list(ns);
          },
        };
        let now = 1_000;
        const ledger = createMinecraftOperationLedger({
          store,
          namespace: NAMESPACE,
          binding: BINDING,
          ...(tc.effectLimits === undefined ? {} : { effectLimits: tc.effectLimits }),
          readWorld: () => ({
            worldIdentity: WORLD.worldIdentity,
            worldGeneration: WORLD.worldGeneration,
            characterId: "Ludens",
            dimension: "overworld",
            sourceEpoch: 1,
            environmentRevision: "env",
            ownerId: "owner",
          }),
          now: () => (now += 10),
        });
        const harness = await createHarness({
          directory: await mkdtemp(join(tmpdir(), "b06-receipt-")),
        });
        const runSuccess = async () => harness.adapter.actions.look({ yaw: 0.25, pitch: 0.125 });
        try {
          const first = await ledger.invoke(
            {
              operationId: "op-1",
              implementation: IDENTITY,
              inputs: {},
              reservedEffects: tc.effects,
            },
            runSuccess
          );
          assert.equal(first.status, "completed");
          const second = await ledger.invoke(
            {
              operationId: "op-2",
              implementation: IDENTITY,
              inputs: {},
              reservedEffects: tc.effects,
            },
            runSuccess
          );
          assert.equal(second.status, tc.expectSecondStatus);
          assert.equal(listCalls, tc.expectListCalls);
        } finally {
          await harness.adapter.shutdown();
          await rm(harness.directory, { recursive: true, force: true });
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
});
