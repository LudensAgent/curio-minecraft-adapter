import assert from "node:assert/strict";
import { test } from "node:test";
import { readContractDefinition, validateDataValue } from "@ludensagent/capabilities/validation/contracts";
import { readJson } from "./fixtures/base-assets.ts";
import { createMinecraftBaseTemplates } from "../src/base/templates.ts";
import { block, createActionAdapter, createActionTransport, startActionAdapter } from "./fixtures/action-owner.ts";

test("deflect holds in the background, including while another action runs", async (t) => {
  const transport = createActionTransport({ blocks: airRay });
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  const bot = await startActionAdapter(adapter, transport);

  const hold = await adapter.actions.deflectGuard!({ state: "hold" });
  assert.equal(hold.status, "completed", hold.summary);
  assert.equal(hold.effectsKnown, true);
  assert.deepEqual(hold.observedEffects[0]?.observed,
    { deflecting: true, aimMode: "return_to_sender", maxDurationMs: 60_000 });
  assert.deepEqual(adapter.captureSnapshot().observations.find(({ key }) => key === "self.deflecting")?.value,
    { type: "boolean", value: true });
  assert.equal((await adapter.actions.look({ yaw: 1, pitch: 0 })).status, "completed");
  assert.equal(adapter.actions.deflecting, true);

  bot.entities[7] = flight(2.5);
  const setControlState = bot.setControlState.bind(bot);
  t.mock.method(bot, "setControlState", (key: string, active: boolean) => {
    setControlState(key, active);
    if (key === "forward" && active) {
      bot.emit("physicsTick");
      assert.equal(bot.controls.forward, true);
    }
  });
  const move = await adapter.actions.pressKeys({ keys: { forward: true }, durationMs: 50 });
  assert.equal(move.status, "completed", move.summary);
  assert.equal(bot.calls.filter(({ method }) => method === "attack").length, 1);
  const release = await adapter.actions.deflectGuard!({ state: "release" });
  assert.equal(release.status, "completed", release.summary);
  assert.equal(adapter.actions.deflecting, false);
  assert.equal(bot.listenerCount("physicsTick"), 0);
});

const flight = (x: number, name = "fireball", id = 7) => ({
  id, name, type: "object", isValid: true, height: 1,
  position: { x, y: 65, z: 0.5 }, velocity: { x: -1, y: 0, z: 0 },
});
const airRay = [0, 1, 2, 3, 4, 5].map((x) => block("air", { x, y: 65, z: 0 }));

test("spawn power carries a fireball into reach before the second position packet", async (t) => {
  const transport = createActionTransport({ blocks: airRay });
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  const bot = await startActionAdapter(adapter, transport);
  bot.attackHasNoEffect = true;
  const fireball = flight(18.5);
  fireball.position.y = 65.62;
  fireball.velocity.x = -0.1;
  bot.entities[7] = fireball;
  await adapter.actions.deflectGuard!({ state: "hold" });
  const strikes = () => bot.calls.filter(({ method }) => method === "look" || method === "attack");
  bot.emit("physicsTick"); // Observe spawn before the first server simulation tick.
  for (let tick = 1; tick <= 19; tick += 1) {
    if (tick === 10) fireball.position.x = 14.748;
    bot.emit("physicsTick");
    if (tick < 19) assert.equal(strikes().length, 0, `tick ${tick}`);
  }
  // The server positions at ticks 19 and 20 are 5.56 and 4.38 blocks from the eye.
  // The second position packet has yet to arrive when we send the strike.
  assert.equal(fireball.position.x, 14.748);
  assert.deepEqual(strikes().map(({ method }) => method), ["look", "attack"]);
});

test("server displacement replaces spawn power when the directions disagree", async (t) => {
  const transport = createActionTransport({ blocks: airRay });
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  const bot = await startActionAdapter(adapter, transport);
  bot.attackHasNoEffect = true;
  const fireball = flight(8.5);
  fireball.position.y = 65.62;
  fireball.velocity.x = 0.1;
  bot.entities[7] = fireball;
  await adapter.actions.deflectGuard!({ state: "hold" });
  const strikes = () => bot.calls.filter(({ method }) => method === "attack").length;
  bot.emit("physicsTick");
  bot.emit("physicsTick");
  fireball.position.x = 6.5;
  bot.emit("physicsTick");
  assert.equal(strikes(), 0);
  bot.emit("physicsTick");
  assert.equal(strikes(), 1, "the measured trajectory puts the next tick within reach");
});

test("frozen full-velocity fireballs get three consecutive attempts and six-tick-late confirmation", async (t) => {
  for (const evidence of ["position", "velocity", "too late"] as const) {
    await t.test(evidence, async (t) => {
      const transport = createActionTransport({ blocks: airRay });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.attackHasNoEffect = true;
      const fireball = flight(12.5);
      fireball.position.y = 65.62;
      fireball.velocity.x = -1.5;
      bot.entities[7] = fireball;
      await adapter.actions.deflectGuard!({ state: "hold" });
      const strikes = () => bot.calls.filter(({ method }) => method === "attack").length;
      bot.emit("physicsTick");
      for (let tick = 1; tick <= 9; tick += 1) {
        bot.emit("physicsTick");
        assert.equal(strikes(), Math.min(3, Math.max(0, tick - 3)), `tick ${tick}`);
      }
      assert.equal(fireball.position.x, 12.5);
      if (evidence === "too late") {
        for (let tick = 10; tick <= 19; tick += 1) bot.emit("physicsTick");
      }
      if (evidence === "position") fireball.position.x = 13.5;
      else fireball.velocity.x = 1.5;
      bot.emit("physicsTick");
      // Even a later trajectory change or removal cannot count a second time.
      fireball.position.x = 3;
      fireball.velocity.x = -1.5;
      bot.emit("physicsTick");
      delete bot.entities[7];
      bot.emit("physicsTick");
      const release = await adapter.actions.deflectGuard!({ state: "release" });
      const facts = release.observedEffects[0]?.observed as { attempts: number; deflectionsConfirmed: number };
      assert.equal(facts.attempts, 3);
      assert.equal(facts.deflectionsConfirmed, evidence === "too late" ? 0 : 1);
    });
  }
});

test("guard aims and strikes on the first clear tick within the selected reach", async (t) => {
  const cases = [
    { label: "reverse trajectory", input: {}, yaw: -Math.PI / 2, pitch: 0 },
    { label: "selected Ghast center", input: { returnTargetEntityId: 8 }, yaw: 0, pitch: Math.atan2(5, 10) },
    { label: "untracked target", input: { returnTargetEntityId: 88 }, yaw: -Math.PI / 2, pitch: 0 },
    { label: "away and custom reach", input: { aimMode: "away", maxInterceptDistance: 2 }, yaw: -Math.PI / 2, pitch: Math.PI / 6 },
    { label: "extended reach", input: { maxInterceptDistance: 5.5 }, yaw: -Math.PI / 2, pitch: 0 },
    { label: "missing velocity", input: {}, fallback: "missing", yaw: -Math.PI / 2, pitch: 0 },
    { label: "zero velocity", input: {}, fallback: "zero", yaw: -Math.PI / 2, pitch: 0 },
  ] as const;
  for (const scenario of cases) {
    await t.test(scenario.label, async (t) => {
      let now = 100;
      const transport = createActionTransport({ blocks: airRay });
      const adapter = createActionAdapter(transport, { now: () => now });
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.attackHasNoEffect = true;
      const originalAttack = bot.attack.bind(bot);
      t.mock.method(bot, "attack", (entity: Parameters<typeof bot.attack>[0]) => {
        bot._client.write("use_entity", { target: entity.id, mouse: 1 });
        originalAttack(entity);
      });
      const limit = "maxInterceptDistance" in scenario.input ? scenario.input.maxInterceptDistance : 4.5;
      const inside = limit + 0.4;
      const fireball = flight(inside + 2, "minecraft:fireball");
      fireball.position.y = 65.62;
      if ("fallback" in scenario) {
        if (scenario.fallback === "missing") Reflect.deleteProperty(fireball, "velocity");
        else fireball.velocity.x = 0;
      }
      bot.entities[7] = fireball;
      bot.entities[8] = {
        ...flight(0.5, "ghast", 8), position: { x: 0.5, y: 68.62, z: -9.5 }, height: 4,
      };
      bot.entities[9] = flight(2, "small_fireball", 9);
      bot.entities[10] = flight(2, "arrow", 10);
      const outgoing = flight(2, "fireball", 11);
      outgoing.velocity.x = 1;
      bot.entities[11] = outgoing;
      bot.entities[12] = { ...flight(20, "fireball", 12), position: { x: 20, y: 65, z: 7 } };
      const hold = await adapter.actions.deflectGuard!({ state: "hold", ...scenario.input });
      assert.equal(hold.status, "completed", hold.summary);
      const callStart = bot.calls.length;
      const writeStart = bot._client.writes.length;
      for (const x of [inside + 2, inside + 1.6]) {
        fireball.position.x = x;
        bot.emit("physicsTick");
      }
      assert.deepEqual(bot.calls.slice(callStart).filter(({ method }) => method !== "blockAt"), []);
      assert.equal(bot._client.writes.length, writeStart);

      // An incoming fireball within a tick of reach still needs a clear ray.
      const wall = { x: 1, y: 65, z: 0 };
      bot.setBlock(block("stone", wall));
      fireball.position.x = inside + 0.65;
      bot.emit("physicsTick");
      assert.equal(bot.calls.some(({ method }) => method === "attack"), false);
      bot.setBlock(block("water", wall, { boundingBox: "empty" }));
      fireball.position.x = inside;
      bot.emit("physicsTick");
      const calls = bot.calls.slice(callStart).filter(({ method }) => method !== "blockAt");
      assert.deepEqual(calls.map(({ method }) => method), ["look", "attack"]);
      const [yaw, pitch, force] = calls[0]!.args as [number, number, boolean];
      assert.ok(Math.abs(yaw - scenario.yaw) < 1e-10, `yaw ${yaw}`);
      assert.ok(Math.abs(pitch - scenario.pitch) < 1e-10, `pitch ${pitch}`);
      assert.equal(force, true);
      assert.equal(calls[1]!.args[0], fireball);
      const writes = bot._client.writes.slice(writeStart);
      assert.deepEqual(writes.map(({ name }) => name), ["look", "use_entity"]);
      assert.deepEqual(writes[1]!.params, { target: 7, mouse: 1 });
      const packet = writes[0]!.params as { yaw: number; pitch: number; onGround: boolean };
      assert.ok(Math.abs(packet.yaw - (scenario.yaw === 0 ? 180 : 270)) < 1e-10);
      assert.ok(Math.abs(packet.pitch + scenario.pitch * 180 / Math.PI) < 1e-10);
      assert.equal(packet.onGround, true);

      now = 350;
      const release = await adapter.actions.deflectGuard!({ state: "release" });
      assert.deepEqual(release.observedEffects[0]?.observed, {
        deflecting: false, wasDeflecting: true, heldDurationMs: 250, projectilesObserved: 1,
        attempts: 1, deflectionsConfirmed: 0, releaseReason: "explicit",
      });
      bot.emit("physicsTick");
      assert.equal(bot.calls.filter(({ method }) => method === "attack").length, 1);
    });
  }
});

test("release distinguishes verified redirects and removals from unconfirmed hits", async (t) => {
  for (const scenario of ["velocity reversal", "position reversal", "removal", "removal with damage", "no change",
    "removal with unknown health"] as const) {
    await t.test(scenario, async (t) => {
      const transport = createActionTransport({ blocks: airRay });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.attackHasNoEffect = true;
      const fireball = flight(3);
      bot.entities[7] = fireball;
      const confirmed = scenario === "velocity reversal" || scenario === "position reversal" || scenario === "removal";
      assert.equal((await adapter.actions.deflectGuard!({ state: "hold", maxDeflections: 1 })).status, "completed");
      bot.emit("physicsTick");
      assert.equal(bot.calls.filter(({ method }) => method === "attack").length, 1);
      if (scenario === "velocity reversal") fireball.velocity.x = 1;
      if (scenario === "position reversal") fireball.position.x = 3.5;
      if (scenario.startsWith("removal")) delete bot.entities[7];
      if (scenario === "removal with damage") bot.health -= 4;
      if (scenario === "removal with unknown health") bot.health = NaN;
      bot.emit("physicsTick");
      assert.equal(adapter.actions.deflecting, !confirmed);
      const release = await adapter.actions.deflectGuard!({ state: "release" });
      assert.equal((release.observedEffects[0]?.observed as { deflectionsConfirmed: number }).deflectionsConfirmed,
        confirmed ? 1 : 0);
      assert.equal((release.observedEffects[0]?.observed as { releaseReason: string }).releaseReason,
        confirmed ? "max_deflections" : "explicit");
    });
  }
});

test("guard drops listeners on the duration, signal, health, death, scope, or next hold", async (t) => {
  for (const scenario of ["timeout", "aborted", "min_health_reached", "dead", "death event",
    "scope_changed", "superseded", "shutdown", "end event"] as const) {
    await t.test(scenario, async (t) => {
      let now = 0;
      const transport = createActionTransport();
      const adapter = createActionAdapter(transport, { now: () => now });
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      const controller = new AbortController();
      if (scenario === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
      const baseline = { end: bot.listenerCount("end"), death: bot.listenerCount("death") };
      assert.equal((await adapter.actions.deflectGuard!({
        state: "hold", maxDurationMs: 1_000, minHealth: 5, signal: controller.signal,
      })).status, "completed");
      assert.equal(bot.listenerCount("physicsTick"), 1);
      now = 1_000;
      if (scenario === "timeout") {
        t.mock.timers.tick(999);
        assert.equal(adapter.actions.deflecting, true);
        t.mock.timers.tick(1);
      } else if (scenario === "aborted") controller.abort();
      else if (scenario === "min_health_reached" || scenario === "dead") {
        bot.health = scenario === "dead" ? 0 : 5;
        bot.emit("physicsTick");
      } else if (scenario === "death event") bot.emit("death");
      else if (scenario === "scope_changed") {
        bot.game.dimension = "the_nether";
        bot.emit("game");
      } else if (scenario === "superseded") {
        assert.equal((await adapter.actions.deflectGuard!({ state: "hold" })).status, "completed");
        controller.abort();
        assert.equal(adapter.actions.deflecting, true);
        assert.equal(bot.listenerCount("physicsTick"), 1);
        assert.equal(bot.listenerCount("death"), baseline.death + 1);
        // A release of the renewed hold reports the renewed interval.
        now = 1_250;
      } else if (scenario === "shutdown") await adapter.shutdown();
      else bot.emit("end", "closed");

      if (scenario !== "shutdown" && scenario !== "end event") {
        const result = await adapter.actions.deflectGuard!({ state: "release" });
        assert.deepEqual(result.observedEffects[0]?.observed, {
          deflecting: false, wasDeflecting: scenario === "superseded",
          heldDurationMs: scenario === "superseded" ? 250 : 1_000,
          projectilesObserved: 0, attempts: 0, deflectionsConfirmed: 0,
          releaseReason: scenario === "superseded" ? "explicit" : scenario === "death event" ? "dead" : scenario,
        });
      }
      assert.equal(adapter.actions.deflecting, false);
      assert.equal(bot.listenerCount("physicsTick"), 0);
      assert.ok(bot.listenerCount("end") <= baseline.end);
      assert.ok(bot.listenerCount("death") <= baseline.death);
    });
  }
});

test("guard rejects invalid state and bounds without arming", async (t) => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  const bot = await startActionAdapter(adapter, transport);
  const guard = adapter.actions.deflectGuard!;
  for (const [label, patch] of Object.entries({
    missing: { state: undefined }, state: { state: "stop" }, aim: { aimMode: "nearest" },
    shortDuration: { maxDurationMs: 999 }, longDuration: { maxDurationMs: 120_001 },
    fractionalDuration: { maxDurationMs: 1_000.1 }, negativeId: { returnTargetEntityId: -1 },
    fractionalId: { returnTargetEntityId: 1.5 }, zeroCount: { maxDeflections: 0 },
    highCount: { maxDeflections: 17 }, fractionalCount: { maxDeflections: 1.5 },
    badHealth: { minHealth: NaN }, negativeHealth: { minHealth: -1 }, highHealth: { minHealth: 20 },
    badDistance: { maxInterceptDistance: Infinity }, shortReach: { maxInterceptDistance: 1.9 },
    longReach: { maxInterceptDistance: 5.5001 },
  })) {
    const result = await guard({ state: "hold", ...patch } as Parameters<typeof guard>[0]);
    assert.equal(result.stopReason, "invalid_input", label);
    assert.equal(bot.listenerCount("physicsTick"), 0, label);
  }
  for (const maxInterceptDistance of [2, 4.5, 5.5]) {
    assert.equal((await guard({ state: "hold", maxInterceptDistance })).status, "completed");
    await guard({ state: "release" });
  }
  const controller = new AbortController();
  const pendingHold = guard({ state: "hold", signal: controller.signal });
  controller.abort();
  assert.equal((await pendingHold).stopReason, "aborted");
  assert.equal(bot.listenerCount("physicsTick"), 0);
  Object.defineProperty(bot, "attack", { value: undefined });
  assert.equal((await guard({ state: "hold" })).stopReason, "unsupported");
  assert.equal(adapter.actions.deflecting, false);
});

test("default reach excludes a fireball that the maximum reach includes", async (t) => {
  const transport = createActionTransport({ blocks: airRay });
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  const bot = await startActionAdapter(adapter, transport);
  bot.attackHasNoEffect = true;
  const fireball = flight(5.7);
  fireball.position.y = 65.62;
  fireball.velocity.x = -0.3;
  bot.entities[7] = fireball;
  const guard = adapter.actions.deflectGuard!;
  const strikes = () => bot.calls.filter(({ method }) => method === "attack").length;
  assert.equal((await guard({ state: "hold" })).status, "completed");
  bot.emit("physicsTick");
  assert.equal(strikes(), 0, "the next-tick distance is 4.9 blocks");
  assert.equal((await guard({ state: "hold", maxInterceptDistance: 5.5 })).status, "completed");
  bot.emit("physicsTick");
  assert.equal(strikes(), 1);
});

test("guard disarms and reports a transport failure", async (t) => {
  for (const failure of ["attackThrows", "lookThrows"] as const) {
    await t.test(failure, async (t) => {
      const transport = createActionTransport({ blocks: airRay });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot[failure] = true;
      bot.entities[7] = flight(3);
      await adapter.actions.deflectGuard!({ state: "hold" });
      bot.emit("physicsTick");
      await Promise.resolve();
      assert.equal(adapter.actions.deflecting, false);
      assert.ok(adapter.readActionDiagnostics().some(({ kind, actionType }) =>
        kind === "deflect_guard_error" && actionType === "deflect_guard"));
      const release = await adapter.actions.deflectGuard!({ state: "release" });
      assert.equal((release.observedEffects[0]?.observed as { releaseReason: string }).releaseReason, "transport_error");
    });
  }
});

test("Base binding parses an entity reference and projects hold and release evidence", async (t) => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport, { now: () => 90 });
  t.after(() => adapter.shutdown());
  await startActionAdapter(adapter, transport);
  const template = createMinecraftBaseTemplates({ actions: adapter.actions }).find(
    ({ implementationId }) => implementationId === "minecraft.base.deflect_projectile",
  );
  assert.ok(template);
  assert.equal(template.bindingKey, "minecraft-mineflayer/base/deflect_projectile");
  const contract = readContractDefinition(
    await readJson("assets/contracts/minecraft-java-1.20.1/deflect-projectile.output.contract.json"),
    { id: "ludens.minecraft.java.contract.projectile.deflect.output", version: "2" },
  );
  const controller = new AbortController();
  const hold = await template.invoke({
    operationId: "guard-hold", reservedEffects: [], signal: controller.signal,
    inputs: { state: "hold", returnTargetEntityId: "minecraft:entity:25", maxDurationMs: 120_000,
      aimMode: "return_to_sender", maxDeflections: 16, minHealth: 2.5, maxInterceptDistance: 3 },
  });
  assert.equal(hold.receipt?.status, "completed");
  assert.ok("output" in hold);
  validateDataValue(contract.output, hold.output, "hold");
  assert.deepEqual(hold.output, {
    status: "completed", accepted: true, started: true, observedOutcome: "confirmed",
    attribution: "exact_target_effect", effectsKnown: true, evidenceRefs: hold.receipt?.evidenceRefs,
    summary: "Deflection guard armed for up to 120000 ms", state: "hold", deflecting: true,
    aimMode: "return_to_sender", maxDurationMs: 120_000, returnTargetEntityId: 25,
    maxDeflections: 16, minHealth: 2.5,
  });
  controller.abort();
  const release = await template.invoke({ operationId: "guard-release", reservedEffects: [], inputs: { state: "release" } });
  assert.ok("output" in release);
  validateDataValue(contract.output, release.output, "release");
  assert.deepEqual(release.output, {
    status: "completed", accepted: true, started: true, observedOutcome: "confirmed",
    attribution: "exact_target_effect", effectsKnown: true, evidenceRefs: release.receipt?.evidenceRefs,
    summary: "Deflection guard is idle", state: "release", deflecting: false, wasDeflecting: false,
    heldDurationMs: 0, projectilesObserved: 0, attempts: 0, deflectionsConfirmed: 0, releaseReason: "aborted",
  });
});

test("guard keeps observing across unloaded terrain and the verification window", async (t) => {
  const transport = createActionTransport({ blocks: airRay });
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  const bot = await startActionAdapter(adapter, transport);
  bot.attackHasNoEffect = true;
  const guard = adapter.actions.deflectGuard!;
  const idle = await guard({ state: "release" });
  assert.deepEqual(idle.observedEffects[0]?.observed, {
    deflecting: false, wasDeflecting: false, heldDurationMs: 0, projectilesObserved: 0,
    attempts: 0, deflectionsConfirmed: 0, releaseReason: "explicit",
  });

  const fireball = flight(2.5);
  bot.entities[7] = fireball;
  bot.entities[8] = { ...flight(3, "fireball", 8), isValid: false };
  const malformed = flight(3, "fireball", 9);
  malformed.position.y = NaN;
  bot.entities[9] = malformed;
  const cell = { x: 1, y: 65, z: 0 };
  bot.removeBlock(cell);
  assert.equal((await guard({ state: "hold" })).status, "completed");
  const attacks = () => bot.calls.filter(({ method }) => method === "attack").length;
  bot.emit("physicsTick");
  assert.equal(attacks(), 0);

  bot.setBlock(block("air", cell));
  bot.emit("physicsTick");
  assert.equal(attacks(), 1);
  fireball.velocity.x = 1;
  bot.emit("physicsTick");
  assert.equal(adapter.actions.deflecting, true);
  fireball.velocity.x = -1;
  bot.emit("physicsTick");
  assert.equal(attacks(), 1, "a confirmed fireball is not struck again while tracked");
  delete bot.entities[7];
  bot.emit("physicsTick");
  const release = await guard({ state: "release" });
  const facts = release.observedEffects[0]?.observed;
  assert.ok(facts && typeof facts === "object");
  assert.deepEqual({ ...facts, heldDurationMs: 0 }, {
    deflecting: false, wasDeflecting: true, heldDurationMs: 0, projectilesObserved: 1, attempts: 1,
    deflectionsConfirmed: 1, releaseReason: "explicit",
  });
});
