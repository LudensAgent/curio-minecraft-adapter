import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftBaseTemplates } from "../src/base/index.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { block, createActionAdapter, createActionTransport, methods, startActionAdapter } from "./fixtures/action-owner.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";

test("entity.shoot stops after the selected target disappears and reports arrow depletion", async () => {
  let arrows = 4;
  const body = createCapabilityBody({
    entities: [
      { id: 42, type: "mob", name: "ghast", position: { x: 5.5, y: 104, z: 0.5 } },
      { id: 43, type: "mob", name: "ghast", position: { x: 1.5, y: 64, z: 0.5 } },
    ],
    slots: [{ slot: 36, name: "bow", count: 1 }, { slot: 9, name: "arrow", count: 4 }],
    use(item) {
      assert.equal(item, "bow");
      arrows -= 1;
      body.addItem("arrow", arrows, 9);
      if (arrows === 2) body.removeEntity(42);
      return "completed";
    },
  });
  const result = await createMinecraftCapabilities({
    body: {
      ...body,
      captureSnapshot(options) {
        const snapshot = body.captureSnapshot(options);
        return { ...snapshot, checkedEntityTracked: arrows !== 2 };
      },
    },
  }).shootEntity({
    delegationId: "ranged-test", entityId: 42, expectedName: "minecraft:ghast", weapon: { item: "bow" },
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.shotsFired, 2);
  assert.equal(result.ammoConsumed, 2);
  assert.equal(result.targetRemoved, true);
  assert.equal(result.finalDistance, null);
  assert.deepEqual(result.actions.map((action) => action.actionType),
    ["equip", "look", "use_item_hold", "look", "use_item_hold"]);
  assert.deepEqual(body.calls, ["equip:bow:hand", "look", "hold:bow:1050", "look", "hold:bow:1050"]);
  assert.ok(Math.abs(body.state.pitch - 1.470) < 0.015, String(body.state.pitch));
});

const target = { id: 42, type: "mob", name: "skeleton", position: { x: 3.5, y: 64, z: 0.5 }, isValid: true };
const bowRequest = { delegationId: "ranged-test", entityId: 42, weapon: { item: "bow" } };

test("entity.shoot stops without unauthorized action when preflight or aim fails", async (t) => {
  for (const [label, config, request, reason] of [
    ["unsupported weapon", {}, { weapon: { item: "trident" } }, "invalid_input"],
    ["missing weapon", { slots: [] }, {}, "missing_weapon"],
    ["missing ammo", { slots: [{ slot: 36, name: "bow", count: 1 }] }, {}, "missing_ammo"],
    ["name mismatch", {}, { expectedName: "minecraft:ghast" }, "target_mismatch"],
    ["health floor", { health: 5 }, { minHealth: 5 }, "min_health_reached"],
    ["short budget for the draw", {}, { maxDurationMs: 1_000 }, "timeout"],
    ["absent target", { entities: [] }, {}, "target_not_observed"],
    ["unreadable self position", { positionUnknown: true }, {}, "self_not_observed"],
    ["outside range", { entities: [{ ...target, position: { x: 70.5, y: 64, z: 0.5 } }] }, {}, "out_of_range"],
    ["out of ballistic reach", { entities: [{ ...target, position: { x: 0.5, y: 121, z: 0.5 } }] },
      { weapon: { item: "egg" } }, "ballistic_unreachable"],
  ] as const) {
    await t.test(label, async () => {
      const body = createCapabilityBody({
        entities: [target],
        slots: [{ slot: 36, name: "bow", count: 1 }, { slot: 9, name: "tipped_arrow", count: 2 },
          { slot: 37, name: "egg", count: 2 }],
        heldItem: { name: "weapon" in request ? request.weapon.item : "bow", count: 1 },
        ...config,
      });
      const result = await createMinecraftCapabilities({ body }).shootEntity({ ...bowRequest, ...request });
      assert.equal(result.status, reason === "invalid_input" ? "rejected" : "blocked", result.summary);
      assert.equal(result.stopReason, reason, result.summary);
      assert.equal(result.shotsFired, 0);
      assert.deepEqual(body.calls, []);
    });
  }
});

test("entity.shoot honours the shot limit, moving aim, health floor, abort and scope", async (t) => {
  for (const [label, reason, status, shots] of [
    ["shot limit", "max_shots", "partial", 1],
    ["moving target", "max_shots", "partial", 1],
    ["health changes after aim", "min_health_reached", "blocked", 0],
    ["abort after aim", "aborted", "cancelled", 0],
    ["scope changes after aim", "scope_changed", "blocked", 0],
    ["deadline passes after aim", "timeout", "blocked", 0],
  ] as const) {
    await t.test(label, async () => {
      const controller = new AbortController();
      let now = 1_000;
      const moving = label === "moving target";
      const observed = moving ? { ...target, position: { x: 20.5, y: 64, z: 0.5 } } : target;
      const weapon = moving ? "egg" : "snowball";
      const body = createCapabilityBody({
        entities: [observed],
        slots: [{ slot: 36, name: weapon, count: 4 }, { slot: 37, name: "bow", count: 1 }],
        heldItem: { name: weapon, count: 4 },
        afterLook() {
          if (reason === "min_health_reached") body.setHealth(4);
          if (reason === "aborted") controller.abort();
          if (reason === "scope_changed") body.setDimension("the_nether", 99);
          if (reason === "timeout") now += 2_000;
        },
      });
      const result = await createMinecraftCapabilities({
        now: () => now,
        body: {
          ...body,
          captureSnapshot(options) {
            const snapshot = body.captureSnapshot(options);
            return moving ? {
              ...snapshot,
              shotTarget: { outOfRange: false, occluded: false, height: 2, velocity: { x: 0, y: 0, z: 0.25 } },
            } : snapshot;
          },
        },
      }).shootEntity({
        ...bowRequest, weapon: { item: weapon }, maxShots: 1, maxDurationMs: 2_000,
        signal: controller.signal, minHealth: 5, chargeMs: 200,
      });
      assert.equal(result.status, status, result.summary);
      assert.equal(result.stopReason, reason, result.summary);
      assert.equal(result.shotsFired, shots);
      assert.equal(result.ammoConsumed, reason === "scope_changed" ? null : shots);
      assert.deepEqual(result.actions.map((action) => action.actionType), shots === 1 ? ["look", "use_item"] : ["look"]);
      if (moving) {
        // Evaluate the observed aim with the game's iterative tick update.
        let [x, y, z] = [0.5, 65.52, 0.5];
        const { yaw, pitch } = body.state;
        let vx = -1.5 * Math.sin(yaw) * Math.cos(pitch);
        let vy = 1.5 * Math.sin(pitch);
        let vz = -1.5 * Math.cos(yaw) * Math.cos(pitch);
        for (let tick = 1; tick <= 30; tick += 1) {
          const fraction = (20.5 - x) / vx;
          if (fraction >= 0 && fraction <= 1) {
            assert.ok(Math.abs(y + vy * fraction - 65) < 0.05, "height at intercept");
            assert.ok(Math.abs(z + vz * fraction - (0.5 + 0.25 * (tick + fraction))) < 0.05, "lateral lead at intercept");
            return;
          }
          x += vx;
          y += vy;
          z += vz;
          vx *= 0.99;
          vy = vy * 0.99 - 0.03;
          vz *= 0.99;
        }
        assert.fail("projectile did not reach the target's x coordinate");
      }
    });
  }
});

test("entity.shoot reacquires the same observed target after a brief gap", async () => {
  let ammo = 3;
  let hiddenCaptures = 0;
  const body = createCapabilityBody({
    entities: [target, { ...target, id: 43, position: { x: 0.5, y: 64, z: 2 } }],
    slots: [{ slot: 36, name: "bow", count: 1 }, { slot: 9, name: "arrow", count: 3 }],
    heldItem: { name: "bow", count: 1 },
    use() {
      ammo -= 1;
      body.addItem("arrow", ammo, 9);
      return "completed";
    },
  });
  const result = await createMinecraftCapabilities({
    body: {
      ...body,
      captureSnapshot(options) {
        const snapshot = body.captureSnapshot(options);
        if (ammo === 2 && hiddenCaptures++ < 3) {
          return { ...snapshot, checkedEntityTracked: true,
            observations: snapshot.observations.filter(({ key }) => !key.startsWith("entity.42.")) };
        }
        return snapshot;
      },
    },
  }).shootEntity({ ...bowRequest, maxShots: 2 });
  assert.equal(result.stopReason, "max_shots", result.summary);
  assert.equal(result.shotsFired, 2);
  assert.equal(result.finalDistance, 3);
  assert.deepEqual(result.actions.map((action) => action.actionType), ["look", "use_item_hold", "look", "use_item_hold"]);
});

test("entity.shoot separates discharge evidence from incomplete attempts", async (t) => {
  for (const [label, useConsumes, reason, status, shots] of [
    ["new terrain obstruction", true, "line_of_sight_blocked", "partial", 1],
    ["no observed discharge", false, "shot_unconfirmed", "unknown", 0],
  ] as const) {
    await t.test(label, async () => {
      let used = false;
      const body = createCapabilityBody({
        entities: [target],
        slots: [{ slot: 36, name: "egg", count: 3 }],
        heldItem: { name: "egg", count: 3 },
        useConsumes,
        use() {
          used = true;
          return "completed";
        },
      });
      const result = await createMinecraftCapabilities({
        body: {
          ...body,
          captureSnapshot(options) {
            return {
              ...body.captureSnapshot(options),
              shotTarget: { outOfRange: false, occluded: used && useConsumes },
            };
          },
        },
      }).shootEntity({ ...bowRequest, weapon: { item: "egg" } });
      assert.equal(result.status, status, result.summary);
      assert.equal(result.stopReason, reason, result.summary);
      assert.equal(result.shotsFired, shots);
      assert.equal(result.ammoConsumed, shots);
      assert.deepEqual(result.actions.map((action) => action.actionType), ["look", "use_item"]);
    });
  }
});

test("entity.shoot checks owner terrain without revealing the occluded target pose", async (t) => {
  const wall = [63, 64, 65, 66].map((y) => block("stone", { x: 2, y, z: 0 }));
  const transport = createActionTransport({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [target],
    blocks: [block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty" }), ...wall],
    items: [{ slot: 36, name: "bow", count: 1 }, { slot: 9, name: "arrow", count: 2 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  const snapshot = adapter.captureSnapshot({ radius: 64, shootTargetId: 42 });
  assert.equal(snapshot.shotTarget?.occluded, true);
  assert.equal(snapshot.observations.some(({ key }) => key === "entity.42.position"), false);
  const result = await createMinecraftCapabilities({ body: adapter }).shootEntity(bowRequest);
  assert.equal(result.status, "blocked");
  assert.equal(result.stopReason, "line_of_sight_blocked");
  assert.match(result.summary, /blocked by stone at \(2,\d+,0\)/);
  assert.ok(result.diagnostics.some((entry) => /blocked by stone at \(2,\d+,0\)/.test(entry)));
  assert.deepEqual(result.actions, []);
  const waived = await createMinecraftCapabilities({ body: adapter }).shootEntity({
    ...bowRequest, requireLineOfSight: false,
  });
  assert.equal(waived.stopReason, "target_not_observed");
  assert.deepEqual(waived.actions, []);
  assert.equal(methods(bot).some((method) => ["equip", "look", "activateItem", "attack", "setControlState"].includes(method)), false);
});

test("entity.shoot Base binding loads an arrow and discharges the selected crossbow", async (t) => {
  const transport = createActionTransport({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [target],
    items: [{ slot: 36, name: "crossbow", count: 1, durabilityUsed: 0 },
      { slot: 9, name: "spectral_arrow", count: 4 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  bot.useItemConsumes = false;
  const activate = bot.activateItem.bind(bot);
  const deactivate = bot.deactivateItem.bind(bot);
  let loaded = false;
  let fired = false;
  bot.activateItem = () => {
    activate();
    if (!loaded) return;
    assert.equal(bot.heldItem?.name, "crossbow");
    bot.heldItem.nbt = null;
    bot.heldItem.durabilityUsed = 1;
    fired = true;
    delete bot.entities[42];
  };
  bot.deactivateItem = () => {
    deactivate();
    if (fired) return;
    assert.equal(bot.heldItem?.name, "crossbow");
    bot.heldItem.nbt = {
      type: "compound",
      value: {
        Charged: { type: "byte", value: 1 },
        ChargedProjectiles: { type: "list", value: {
          type: "compound", value: [{ id: { type: "string", value: "minecraft:spectral_arrow" } }],
        } },
      },
    };
    const arrow = bot.inventory.slots[9]!;
    assert.equal(arrow.name, "spectral_arrow");
    arrow.count -= 1;
    loaded = true;
  };
  const capabilities = createMinecraftCapabilities({ body: adapter });
  const binding = createMinecraftBaseTemplates({
    actions: adapter.actions,
    capabilities: () => capabilities,
    environment: () => ({ ...adapter.readEnvironmentIdentity(), worldGeneration: "test" }),
  }).find((entry) => entry.bindingKey === "minecraft-mineflayer/base/shoot_entity");
  assert.ok(binding);
  assert.equal(binding.implementationId, "minecraft.base.shoot_entity");
  const inputs = { entityId: "minecraft:entity:42", weapon: { item: "crossbow", inventorySlot: 36 },
    maxShots: 2 };
  assert.equal(binding.validateInputs?.(inputs).ok, true);
  assert.equal(binding.validateInputs?.({ ...inputs, entityId: 42 }).ok, true);
  assert.equal(binding.validateInputs?.({ ...inputs, weapon: { item: "sword" } }).ok, false);
  const { receipt, output } = await binding.invoke({
    operationId: "shoot-crossbow", inputs, reservedEffects: [],
  });
  assert.equal(receipt.status, "completed", receipt.summary);
  assert.partialDeepStrictEqual(output, { shotsFired: 1, ammoConsumed: 1, targetRemoved: true });
  const writes = methods(bot).filter((method) => ["equip", "look", "activateItem", "deactivateItem", "attack", "setControlState"].includes(method));
  assert.deepEqual(writes, ["equip", "activateItem", "deactivateItem", "look", "activateItem", "deactivateItem"]);
});

test("entity.shoot allows long-range end_crystal shots up to 96 blocks and rejects beyond 96", async (t) => {
  await t.test("unoccluded high end_crystal at ~73 blocks is aimed and destroyed", async (sub) => {
    const crystal = { id: 77, type: "other", name: "end_crystal", position: { x: 60.5, y: 102, z: 0.5 }, isValid: true };
    const transport = createActionTransport({
      position: { x: 0.5, y: 60, z: 0.5 },
      entities: [crystal],
      items: [{ slot: 36, name: "bow", count: 1, durabilityUsed: 0 }, { slot: 9, name: "arrow", count: 4 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    sub.after(() => adapter.shutdown());
    bot.useItemConsumes = false;
    const deactivate = bot.deactivateItem.bind(bot);
    bot.deactivateItem = () => {
      deactivate();
      const arrows = bot.inventory.slots[9]!;
      arrows.count -= 1;
      delete bot.entities[77];
    };
    const result = await createMinecraftCapabilities({ body: adapter }).shootEntity({
      delegationId: "crystal-73m",
      entityId: 77,
      expectedName: "end_crystal",
      weapon: { item: "bow", inventorySlot: 36 },
      maxShots: 1,
      chargeMs: 1_050,
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(result.stopReason, "target_removed");
    assert.equal(result.shotsFired, 1);
    assert.equal(result.targetRemoved, true);
    assert.ok(Number(bot.entity.pitch) > 0.5, `expected upward pitch for elevated crystal, got ${String(bot.entity.pitch)}`);
  });

  await t.test("end_crystal beyond 96 blocks (100 blocks) is blocked out_of_range", async (sub) => {
    const farCrystal = { id: 78, type: "other", name: "end_crystal", position: { x: 100.5, y: 60, z: 0.5 }, isValid: true };
    const transport = createActionTransport({
      position: { x: 0.5, y: 60, z: 0.5 },
      entities: [farCrystal],
      items: [{ slot: 36, name: "bow", count: 1 }, { slot: 9, name: "arrow", count: 4 }],
    });
    const adapter = createActionAdapter(transport);
    await startActionAdapter(adapter, transport);
    sub.after(() => adapter.shutdown());
    const result = await createMinecraftCapabilities({ body: adapter }).shootEntity({
      delegationId: "crystal-100m",
      entityId: 78,
      expectedName: "end_crystal",
      weapon: { item: "bow", inventorySlot: 36 },
    });
    assert.equal(result.status, "blocked");
    assert.equal(result.stopReason, "out_of_range");
    assert.deepEqual(result.actions, []);
  });
});

test("entity.shoot re-aims a bow shot at a fast ender_dragon just before release", async (t) => {
  const dragon = {
    id: 77,
    type: "mob",
    name: "ender_dragon",
    position: { x: 50.5, y: 64, z: 0.5 },
    isValid: true,
  };
  const transport = createActionTransport({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [dragon],
    items: [{ slot: 36, name: "bow", count: 1, durabilityUsed: 0 }, { slot: 9, name: "arrow", count: 4 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  bot.useItemConsumes = false;
  // The SDK reports a stationary entity velocity even while the dragon moves.
  Object.assign(bot.entities[77]!, { velocity: { x: 0, y: 0, z: 0 } });
  const activate = bot.activateItem.bind(bot);
  const deactivate = bot.deactivateItem.bind(bot);
  let activationYaw: number | null = null;
  let releaseYaw: number | null = null;
  bot.activateItem = () => {
    activationYaw = Number(bot.entity.yaw);
    activate();
    // The dragon crosses ~21 blocks sideways during the ~1050 ms full draw.
    bot.entities[77]!.position = { x: 50.5, y: 64, z: 21.5 };
  };
  bot.deactivateItem = () => {
    releaseYaw = Number(bot.entity.yaw);
    deactivate();
    bot.inventory.slots[9]!.count -= 1;
    delete bot.entities[77];
  };

  const result = await createMinecraftCapabilities({ body: adapter }).shootEntity({
    delegationId: "dragon-reaim",
    entityId: 77,
    expectedName: "ender_dragon",
    weapon: { item: "bow", inventorySlot: 36 },
    maxShots: 1,
    chargeMs: 1_050,
  });

  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.shotsFired, 1);
  assert.equal(result.targetRemoved, true);
  assert.ok(activationYaw !== null && releaseYaw !== null);

  // The measured draw velocity is re-aimed after the hold and before release,
  // turning the shot further toward the direction the dragon is moving.
  assert.ok(releaseYaw! < activationYaw! - 0.3,
    `expected the release yaw ${String(releaseYaw)} to lead past the initial yaw ${String(activationYaw)}`);
  const sequence = bot.calls.map((call) => call.method);
  assert.ok(sequence.lastIndexOf("activateItem") < sequence.lastIndexOf("look"));
  assert.ok(sequence.lastIndexOf("look") < sequence.lastIndexOf("deactivateItem"));

  // Intersect the released ray with the dragon's plane and compare the
  // horizontal lead to the old 12-block clamp.
  const eye = { x: 0.5, y: 65.52, z: 0.5 };
  const pitch = Number(bot.entity.pitch);
  const dx = -Math.sin(releaseYaw!) * Math.cos(pitch);
  const dz = -Math.cos(releaseYaw!) * Math.cos(pitch);
  const lateralLead = eye.z + dz * ((50.5 - eye.x) / dx) - 21.5;
  assert.ok(Number.isFinite(lateralLead) && lateralLead > 12,
    `expected a lead beyond the old 12-block clamp, got ${lateralLead}`);
});

test("entity.shoot still releases the bow when the target is lost during the draw", async (t) => {
  const dragon = {
    id: 77,
    type: "mob",
    name: "ender_dragon",
    position: { x: 30.5, y: 64, z: 0.5 },
    isValid: true,
  };
  const transport = createActionTransport({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [dragon],
    items: [{ slot: 36, name: "bow", count: 1, durabilityUsed: 0 }, { slot: 9, name: "arrow", count: 4 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  bot.useItemConsumes = false;
  const activate = bot.activateItem.bind(bot);
  const deactivate = bot.deactivateItem.bind(bot);
  let deactivations = 0;
  bot.activateItem = () => {
    activate();
    // The dragon disappears mid-draw, so the pre-release re-aim returns null.
    delete bot.entities[77];
  };
  bot.deactivateItem = () => {
    deactivations += 1;
    deactivate();
    bot.inventory.slots[9]!.count -= 1;
  };

  const result = await createMinecraftCapabilities({ body: adapter }).shootEntity({
    delegationId: "dragon-lost",
    entityId: 77,
    expectedName: "ender_dragon",
    weapon: { item: "bow", inventorySlot: 36 },
    maxShots: 1,
    chargeMs: 1_050,
  });

  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.shotsFired, 1);
  assert.equal(deactivations, 1);
  const sequence = bot.calls.map((call) => call.method);
  const activatedAt = sequence.lastIndexOf("activateItem");
  const deactivatedAt = sequence.lastIndexOf("deactivateItem");
  assert.ok(activatedAt >= 0 && deactivatedAt > activatedAt);
  // A null re-aim performs no extra look before the release.
  assert.equal(sequence.slice(activatedAt + 1, deactivatedAt).includes("look"), false);
});

test("entity.shoot stops at a distant caged end_crystal without dispatching an arrow", async (t) => {
  const crystal = {
    id: 77,
    type: "other",
    name: "end_crystal",
    position: { x: 60.5, y: 102, z: 0.5 },
    isValid: true,
  };
  const transport = createActionTransport({
    position: { x: 0.5, y: 60, z: 0.5 },
    entities: [crystal],
    // The viewer-facing wall (x=59) of the 3x3x3 iron_bars cage around cell (60,102,0).
    blocks: [
      block("iron_bars", { x: 59, y: 102, z: 0 }),
      block("iron_bars", { x: 59, y: 103, z: 0 }),
    ],
    items: [{ slot: 36, name: "bow", count: 1, durabilityUsed: 0 }, { slot: 9, name: "arrow", count: 4 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());

  const snapshot = adapter.captureSnapshot({ radius: 64, shootTargetId: 77 });
  assert.equal(snapshot.shotTarget?.occluded, true);
  // The transparent cage keeps the crystal visually observable.
  assert.ok(snapshot.observations.some(({ key }) => key === "entity.77.position"));
  const nearby = snapshot.observations.find(({ key }) => key === "nearby.summary")?.value;
  assert.match(nearby?.type === "string" ? nearby.value : "", /\[behind=iron_bars@\(59,102,0\)\]/);

  const result = await createMinecraftCapabilities({ body: adapter }).shootEntity({
    delegationId: "caged-crystal",
    entityId: 77,
    expectedName: "end_crystal",
    weapon: { item: "bow", inventorySlot: 36 },
  });
  assert.equal(result.status, "blocked", result.summary);
  assert.equal(result.stopReason, "line_of_sight_blocked", result.summary);
  assert.match(result.summary, /blocked by iron_bars at \(59,102,0\)/);
  assert.ok(result.diagnostics.includes("blocked by iron_bars at (59,102,0)"));
  assert.equal(result.shotsFired, 0);
  assert.deepEqual(result.actions, []);
  assert.equal(
    methods(bot).some((method) => ["equip", "look", "activateItem", "deactivateItem"].includes(method)),
    false
  );
});
