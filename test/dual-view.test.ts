import assert from "node:assert/strict";
import test from "node:test";

import type { GameAdapterPort } from "@ludensagent/core/extensions";
import type { BaseImplementationIdentity, SkillAdapterPort } from "@ludensagent/execution/contracts";

import { createMinecraftAdapter } from "../src/index.ts";
import {
  createControlledOwner,
  FIXTURE_IDENTITY,
  FIXTURE_MANIFEST,
} from "./fixtures/controlled-owner.ts";
import { CONFIG, createTransport } from "./fixtures/fake-transport.ts";

test("the fixture satisfies the real Core and L4 public ports", async () => {
  const owner = createControlledOwner();
  const coreView: GameAdapterPort = owner.coreView;
  const l4View: SkillAdapterPort = owner.l4View;

  assert.equal(coreView.manifest.adapterId, FIXTURE_MANIFEST.adapterId);
  assert.equal(l4View.binding.portId, "l4-fixture");

  const environment = await l4View.getEnvironment();
  assert.equal(environment.adapterId, FIXTURE_MANIFEST.adapterId);
  assert.equal(environment.gameId, FIXTURE_MANIFEST.gameId);
  assert.deepEqual(environment.gameVersion, { scheme: "minecraft-java", value: "1.20.1" });
  assert.equal(owner.snapshot().connectionAttempts, 0);
});

test("both views observe the same owner state across the lifecycle", async () => {
  const owner = createControlledOwner();
  const coreView: GameAdapterPort = owner.coreView;
  const l4View: SkillAdapterPort = owner.l4View;

  const before = await l4View.getEnvironment();
  assert.equal(before.environmentRevision, "fixture-env-0-idle");

  await coreView.initialize?.();
  const online = await l4View.getEnvironment();
  assert.equal(owner.snapshot().phase, "online");
  assert.equal(online.environmentRevision, "fixture-env-1-online");
  assert.notEqual(online.environmentRevision, before.environmentRevision);

  await coreView.shutdown?.();
  const offline = await l4View.getEnvironment();
  assert.equal(owner.snapshot().phase, "offline");
  assert.equal(offline.environmentRevision, "fixture-env-2-offline");
  assert.equal(owner.snapshot().initializeCalls, 1);
  assert.equal(owner.snapshot().shutdownCalls, 1);
  assert.equal(owner.snapshot().connectionAttempts, 0);
  assert.equal(owner.snapshot().invokeCalls, 0);
});

test("exact five-field lookup returns the fixture implementation and nothing else", async () => {
  const owner = createControlledOwner();
  const l4View: SkillAdapterPort = owner.l4View;

  const exact = await l4View.getBaseImplementation(FIXTURE_IDENTITY);
  assert.ok(exact);
  assert.deepEqual(exact.identity, FIXTURE_IDENTITY);

  const fields: readonly (keyof BaseImplementationIdentity)[] = [
    "registrationId",
    "providerRegistrationRevision",
    "bindingKey",
    "implementationId",
    "implementationVersion",
  ];
  for (const field of fields) {
    const mutated: BaseImplementationIdentity = {
      ...FIXTURE_IDENTITY,
      [field]: `${FIXTURE_IDENTITY[field]}-other`,
    };
    assert.equal(
      await l4View.getBaseImplementation(mutated),
      null,
      `a changed ${field} must not match`
    );
  }
  assert.equal(owner.snapshot().invokeCalls, 0, "lookup must not invoke the implementation");
});

test("getEnvironment honors an aborted signal", async () => {
  const owner = createControlledOwner();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(owner.l4View.getEnvironment(controller.signal));
});

test("the production owner backs the Core and L4 views with one connection state", async () => {
  const transport = createTransport();
  const owner = createMinecraftAdapter(CONFIG, { createBot: transport.createBot });
  const coreView: GameAdapterPort = owner.coreView;
  const l4View: SkillAdapterPort = owner.getSkillAdapterPort({
    portId: "l4-port",
    scopeId: "l4-scope",
  });

  assert.equal(coreView.manifest, owner.manifest);
  assert.equal((await l4View.getEnvironment()).environmentRevision, "minecraft-env:0:idle:unknown:127.0.0.1:25565");

  const initialized = coreView.initialize?.();
  transport.bots[0].emit("spawn");
  await initialized;

  const online = await l4View.getEnvironment();
  assert.equal(online.adapterId, owner.manifest.adapterId);
  assert.equal(online.environmentRevision, owner.readEnvironmentIdentity().environmentRevision);
  assert.equal(online.environmentRevision, "minecraft-env:1:ready:overworld:127.0.0.1:25565");
  assert.equal(transport.calls.length, 1);

  const closing = owner.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;

  const offline = await l4View.getEnvironment();
  assert.equal(offline.environmentRevision, owner.readEnvironmentIdentity().environmentRevision);
  assert.equal(offline.environmentRevision, "minecraft-env:2:ended:unknown:127.0.0.1:25565");
  assert.equal(transport.calls.length, 1);
});
