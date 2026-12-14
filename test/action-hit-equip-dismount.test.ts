import assert from "node:assert/strict";
import test from "node:test";

import {
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

const COW = {
  id: 7,
  name: "cow",
  type: "animal",
  isValid: true,
  position: { x: 1, y: 64, z: 0 },
  height: 1.4,
};

test("hit_entity refuses missing, mistyped, distant or occluded targets", async (t) => {
  const cases = [
    {
      label: "missing entity",
      request: { entityId: 42 },
      reason: "entity_gone",
      entities: [] as (typeof COW)[],
      blocks: [] as ReturnType<typeof block>[],
    },
    {
      label: "wrong entity name",
      request: { entityId: 7, expectedName: "pig" },
      reason: "target_mismatch",
      entities: [{ ...COW }],
      blocks: [],
    },
    {
      label: "out of reach",
      request: { entityId: 7 },
      reason: "out_of_reach",
      entities: [{ ...COW, position: { x: 10, y: 64, z: 0 } }],
      blocks: [],
    },
    {
      label: "occluded",
      request: { entityId: 7 },
      reason: "occluded",
      entities: [{ ...COW }],
      blocks: [block("stone", { x: 0, y: 65, z: 0 })],
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.label, async () => {
      const transport = createActionTransport({
        entities: item.entities.map((entity) => ({ ...entity })),
        blocks: [...item.blocks],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      const result = await adapter.actions.hitEntity(item.request as never);
      assert.equal(result.status, "rejected");
      assert.equal(result.stopReason, item.reason);
      assert.equal(methods(bot).includes("attack"), false);
      assert.equal(methods(bot).includes("mount"), false);
      await adapter.shutdown();
    });
  }
});

test("hit_entity aims along the first clear in-range ray on the selected hitbox", async (t) => {
  for (const [label, height, targetX, lowerBlock, upperBlock, aimOffset, reason] of [
    ["upper hitbox above a low wall", 2.9, 3, "air", "air", 0.845, null],
    ["lower hitbox under an overhang", 1.8, 3, "air", "air", -1.17, null],
    ["all rays blocked", 2.9, 3, "obsidian", "stone", null, "occluded"],
    ["clear lower ray beyond melee reach", 1.8, 3.65, "air", "air", null, "occluded"],
    ["alternate ray crosses an unloaded cell", 2.9, 3, "air", null, null, "line_of_sight_unknown"],
  ] as const) {
    await t.test(label, async (t) => {
      const target = { ...COW, height, position: { x: targetX, y: 64, z: 0.5 } };
      const blocks = [0, 1, 2, 3].flatMap((x) => [64, 65, 66].flatMap((y) => {
        const name = x !== 2 ? "air" : y === 65 ? "cobblestone" : y === 64 ? lowerBlock : upperBlock;
        return name === null ? [] : [block(name, { x, y, z: 0 })];
      }));
      const transport = createActionTransport({ entities: [target], blocks });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const attack = bot.attack.bind(bot);
      bot.attack = (entity) => {
        bot.emit("entityHurt", entity, bot.entity);
        attack(entity);
      };
      const result = await adapter.actions.hitEntity({ entityId: 7, expectedName: "cow" });
      assert.equal(result.stopReason, reason, result.summary);
      assert.equal(methods(bot).filter((method) => method === "attack").length, aimOffset === null ? 0 : 1);
      if (aimOffset === null) {
        assert.equal(result.status, "rejected");
        if (reason === "occluded") assert.match(result.summary, /block \(2,65,0\) is cobblestone/);
        return;
      }
      assert.equal(result.status, "completed", result.summary);
      const look = bot.calls.find((call) => call.method === "look");
      const pitch = look?.args[1];
      assert.ok(typeof pitch === "number" && Math.abs(pitch - Math.atan2(aimOffset, 2.5)) < 1e-9);
      assert.equal(look?.args[2], false);
      const before = result.observedEffects.find((effect) => effect.kind === "entity.present")?.observed;
      assert.ok(before && typeof before === "object" && "distance" in before && typeof before.distance === "number");
      assert.partialDeepStrictEqual(before, {
        position: target.position,
        aimPoint: { x: targetX, y: aimOffset > 0 ? 66.465 : 64.45, z: 0.5 },
      });
      assert.ok(Math.abs(before.distance - Math.hypot(2.5, aimOffset)) < 1e-9);
    });
  }
});

test("hit_entity holds the shield through aim and releases it at the strike", async (t) => {
  for (const aim of ["success", "throws", "aborts"] as const) {
    await t.test(aim, async (t) => {
      let now = 10_000;
      const transport = createActionTransport({
        entities: [{ ...COW }],
        items: [{ name: "shield", count: 1, slot: 45 }],
        blocks: [block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty", diggable: false })],
      });
      const adapter = createActionAdapter(transport, { now: () => now });
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      const controller = new AbortController();
      const look = bot.look.bind(bot);
      const deactivate = bot.deactivateItem.bind(bot);
      const attack = bot.attack.bind(bot);
      const shieldDuringLook: (typeof adapter.actions.blocking)[] = [];
      const shieldDuringAttack: (typeof adapter.actions.blocking)[] = [];
      bot.look = async (yaw, pitch, force) => {
        shieldDuringLook.push(adapter.actions.blocking);
        await look(yaw, pitch, force);
        if (aim === "throws") throw new Error("aim failed");
        if (aim === "aborts") controller.abort();
      };
      bot.deactivateItem = () => {
        deactivate();
        now = 10_100;
      };
      bot.attackHasNoEffect = true;
      bot.attack = (entity) => {
        shieldDuringAttack.push(adapter.actions.blocking);
        attack(entity);
        setImmediate(() => {
          now = 10_200;
          bot.emit("entityHurt", entity, bot.entity);
        });
      };

      const raised = await adapter.actions.shieldGuard({ state: "raise" });
      assert.equal(raised.status, "completed", raised.summary);

      const result = await adapter.actions.hitEntity({ entityId: COW.id, signal: controller.signal });
      assert.deepEqual(shieldDuringLook, [true], result.summary);
      assert.equal(bot.calls.find(({ method }) => method === "look")?.args[2], false);
      const handOperations = methods(bot).filter((method) => ["look", "deactivateItem", "attack"].includes(method));
      if (aim !== "success") {
        assert.equal(result.stopReason, aim === "throws" ? "sdk_error" : "aborted", result.summary);
        assert.deepEqual(handOperations, ["look"]);
        assert.equal(adapter.actions.blocking, true);
        return;
      }
      assert.equal(result.status, "completed", result.summary);
      assert.deepEqual(handOperations, ["look", "deactivateItem", "attack"]);
      assert.deepEqual(shieldDuringAttack, [false]);
      assert.equal(result.observedEffects.find(({ kind }) => kind === "entity.attack")?.observedAt, 10_100);
      assert.equal(result.observedEffects.find(({ kind }) => kind === "entity.hurt")?.observedAt, 10_200);
    });
  }
});

test("hit_entity can strike through vegetation, thin fixtures, signs and banners", async (t) => {
  const transport = createActionTransport({ entities: [{ ...COW }] });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  bot.attackHasNoEffect = true;
  const attack = bot.attack.bind(bot);
  bot.attack = (entity) => {
    attack(entity);
    bot.emit("entityHurt", entity, bot.entity);
  };
  for (const name of [
    "cobweb", "snow", "oak_sapling", "oak_carpet", "rail", "dandelion", "soul_wall_torch",
    "seagrass", "redstone_wire", "crimson_roots", "carrots", "weeping_vines_plant", "sculk_vein",
    "pitcher_plant", "oak_button", "stone_pressure_plate", "oak_sign", "oak_wall_sign",
    "oak_hanging_sign", "oak_wall_hanging_sign", "white_banner", "white_wall_banner",
  ]) {
    bot.blocks.set("0,65,0", block(name, { x: 0, y: 65, z: 0 }));
    const result = await adapter.actions.hitEntity({ entityId: 7 });
    assert.equal(result.status, "completed", `${name}: ${result.summary}`);
    assert.equal(result.stopReason, null, name);
  }
});

test("hit_entity sends exactly one attack and does not claim the disappearance as its cause", async () => {
  const transport = createActionTransport({
    entities: [{ ...COW }],
    blocks: [block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty", diggable: false })],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const result = await adapter.actions.hitEntity({ entityId: 7, expectedName: "cow" });

  assert.equal(result.status, "unknown");
  assert.equal(result.sdkOutcome, "returned");
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(result.attribution, "observed_but_unattributed");
  assert.equal(result.stopReason, "effect_unattributed");
  assert.equal(bot.calls.filter((call) => call.method === "attack").length, 1);
  const lookIndex = bot.calls.findIndex((call) => call.method === "look");
  const attackIndex = bot.calls.findIndex((call) => call.method === "attack");
  assert.ok(lookIndex >= 0 && lookIndex < attackIndex, "hit_entity must aim with bot.look before bot.attack");
  const lookArgs = bot.calls[lookIndex]!.args as [number, number, boolean];
  assert.equal(lookArgs[2], false, "hit_entity must use non-force look so the server receives look before swing");
  assert.equal(methods(bot).includes("mount"), false);
  assert.equal(methods(bot).includes("setControlState"), false);
  assert.equal(methods(bot).includes("clearControlStates"), false);
  assert.deepEqual(result.target, { entityId: 7 });
  await adapter.shutdown();
});

test("hit_entity reports an unconfirmed effect when the target stays tracked", async () => {
  const transport = createActionTransport({
    entities: [{ ...COW }],
    blocks: [block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty", diggable: false })],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.attackHasNoEffect = true;

  const result = await adapter.actions.hitEntity({ entityId: 7 });
  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "effect_unconfirmed");
  assert.equal(result.observedOutcome, "not_observed");
  assert.equal(result.attribution, "not_observed");
  await adapter.shutdown();
});

test("hit_entity confirms observed entityHurt events and ignores unrelated hurt attribution", async (t) => {
  const cases = [
    {
      label: "self-attributed entityHurt completes with exact attribution",
      emitEvent: (bot: Awaited<ReturnType<typeof startActionAdapter>>) => {
        bot.emit("entityHurt", bot.entities[7], bot.entity);
      },
      expectedStatus: "completed",
      expectedStopReason: null,
      expectedObservedOutcome: "confirmed",
      expectedAttribution: "exact_target_effect",
      expectHurtEffect: true,
    },
    {
      label: "unattributed 1-arg entityHurt completes with observed_but_unattributed",
      emitEvent: (bot: Awaited<ReturnType<typeof startActionAdapter>>) => {
        bot.emit("entityHurt", bot.entities[7]);
      },
      expectedStatus: "completed",
      expectedStopReason: null,
      expectedObservedOutcome: "confirmed",
      expectedAttribution: "observed_but_unattributed",
      expectHurtEffect: true,
    },
    {
      label: "entityHurt attributed to another attacker is ignored",
      emitEvent: (bot: Awaited<ReturnType<typeof startActionAdapter>>) => {
        bot.emit("entityHurt", bot.entities[7], { id: 999 });
      },
      expectedStatus: "unknown",
      expectedStopReason: "effect_unconfirmed",
      expectedObservedOutcome: "not_observed",
      expectedAttribution: "not_observed",
      expectHurtEffect: false,
    },
    {
      label: "entityHurt for a different target entity id is ignored",
      emitEvent: (bot: Awaited<ReturnType<typeof startActionAdapter>>) => {
        bot.emit("entityHurt", { id: 888 }, bot.entity);
      },
      expectedStatus: "unknown",
      expectedStopReason: "effect_unconfirmed",
      expectedObservedOutcome: "not_observed",
      expectedAttribution: "not_observed",
      expectHurtEffect: false,
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.label, async () => {
      const transport = createActionTransport({
        entities: [{ ...COW }],
        blocks: [block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty", diggable: false })],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.attackHasNoEffect = true;
      const originalAttack = bot.attack.bind(bot);
      bot.attack = (entity) => {
        originalAttack(entity);
        queueMicrotask(() => item.emitEvent(bot));
      };
      const beforeListeners = bot.listenerCount("entityHurt");

      const result = await adapter.actions.hitEntity({ entityId: 7, expectedName: "cow" });

      assert.equal(result.status, item.expectedStatus, item.label);
      assert.equal(result.stopReason, item.expectedStopReason, item.label);
      assert.equal(result.observedOutcome, item.expectedObservedOutcome, item.label);
      assert.equal(result.attribution, item.expectedAttribution, item.label);
      assert.equal(
        result.observedEffects.some((effect) => effect.kind === "entity.hurt"),
        item.expectHurtEffect,
        item.label
      );
      assert.equal(bot.listenerCount("entityHurt"), beforeListeners, "entityHurt listener must be cleaned up");
      await adapter.shutdown();
    });
  }
});

test("hit_entity reports an SDK error without inventing a hit", async () => {
  const transport = createActionTransport({
    entities: [{ ...COW }],
    blocks: [block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty", diggable: false })],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.attackThrows = true;

  const result = await adapter.actions.hitEntity({ entityId: 7 });
  assert.equal(result.status, "failed");
  assert.equal(result.stopReason, "sdk_error");
  assert.equal(result.sdkOutcome, "threw");
  assert.equal(bot.calls.filter((call) => call.method === "attack").length, 1);
  await adapter.shutdown();
});

test("hit_entity fails or cancels cleanly if aiming throws or is aborted before attack", async (t) => {
  await t.test("bot.look SDK error fails without invoking bot.attack", async () => {
    const transport = createActionTransport({
      entities: [{ ...COW }],
      blocks: [block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty", diggable: false })],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.lookThrows = true;
    const beforeListeners = bot.listenerCount("entityHurt");

    const result = await adapter.actions.hitEntity({ entityId: 7 });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "sdk_error");
    assert.equal(result.sdkOutcome, "threw");
    assert.equal(bot.calls.filter((call) => call.method === "attack").length, 0);
    assert.equal(bot.listenerCount("entityHurt"), beforeListeners);
    await adapter.shutdown();
  });

  await t.test("abort during pending bot.look cancels without invoking bot.attack", async () => {
    const transport = createActionTransport({
      entities: [{ ...COW }],
      blocks: [block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty", diggable: false })],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const controller = new AbortController();
    bot.look = async () => {
      controller.abort();
      await new Promise(() => undefined);
    };
    const beforeListeners = bot.listenerCount("entityHurt");

    const result = await adapter.actions.hitEntity({ entityId: 7, signal: controller.signal });
    assert.equal(result.status, "cancelled");
    assert.equal(result.stopReason, "aborted");
    assert.equal(result.sdkOutcome, "not_invoked");
    assert.equal(bot.calls.filter((call) => call.method === "attack").length, 0);
    assert.equal(bot.listenerCount("entityHurt"), beforeListeners);
    await adapter.shutdown();
  });
});

test("equip places only the requested item in the exact destination", async (t) => {
  await t.test("hand", async () => {
    const transport = createActionTransport({
      items: [
        { name: "stone", count: 4, slot: 36 },
        { name: "iron_pickaxe", count: 1, slot: 37 },
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);

    const result = await adapter.actions.equip({
      item: "iron_pickaxe",
      destination: "hand",
      inventorySlot: 37,
    });
    assert.equal(result.status, "completed");
    assert.equal(result.observedOutcome, "confirmed");
    assert.equal(bot.heldItem?.name, "iron_pickaxe");
    const equipCalls = bot.calls.filter((call) => call.method === "equip");
    assert.equal(equipCalls.length, 1);
    assert.equal((equipCalls[0].args[0] as { name: string }).name, "iron_pickaxe");
    assert.equal(equipCalls[0].args[1], "hand");
    await adapter.shutdown();
  });

  await t.test("off-hand", async () => {
    const transport = createActionTransport({
      items: [{ name: "shield", count: 1, slot: 38 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);

    const result = await adapter.actions.equip({
      item: "shield",
      destination: "off-hand",
      inventorySlot: 38,
    });
    assert.equal(result.status, "completed");
    assert.equal((bot.inventory.slots[45] as { name?: string } | null)?.name, "shield");
    await adapter.shutdown();
  });

  await t.test("already equipped in destination completes without SDK write", async () => {
    const transport = createActionTransport({
      items: [{ name: "iron_helmet", count: 1, slot: 5 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.equip({
      item: "iron_helmet",
      destination: "head",
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(result.sdkOutcome, "not_invoked");
    assert.equal(result.observedOutcome, "confirmed");
    assert.equal(bot.calls.filter((call) => call.method === "equip").length, 0);
    await adapter.shutdown();
  });
});

test("equip rejects missing, mismatched and unconfirmed items", async (t) => {
  await t.test("missing item", async () => {
    const transport = createActionTransport({
      items: [{ name: "stone", count: 4, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.equip({ item: "shield", destination: "off-hand" });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "missing_item");
    assert.equal(methods(bot).includes("equip"), false);
    await adapter.shutdown();
  });

  await t.test("slot mismatch", async () => {
    const transport = createActionTransport({
      items: [{ name: "stone", count: 4, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.equip({
      item: "shield",
      destination: "off-hand",
      inventorySlot: 36,
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "inventory_slot_mismatch");
    await adapter.shutdown();
  });

  await t.test("equip not confirmed", async () => {
    const transport = createActionTransport({
      items: [{ name: "shield", count: 1, slot: 38 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.failEquip = true;
    const result = await adapter.actions.equip({
      item: "shield",
      destination: "off-hand",
      inventorySlot: 38,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "equip_unconfirmed");
    assert.equal(result.observedOutcome, "not_observed");
    await adapter.shutdown();
  });
});

test("dismount refuses when not riding and confirms the actual riding state", async (t) => {
  await t.test("not mounted", async () => {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.dismount({});
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "not_mounted");
    assert.equal(methods(bot).includes("dismount"), false);
    await adapter.shutdown();
  });

  await t.test("success", async () => {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.vehicle = { ...COW };
    const result = await adapter.actions.dismount({});
    assert.equal(result.status, "completed");
    assert.equal(result.observedOutcome, "confirmed");
    assert.equal(bot.vehicle, null);
    assert.equal(methods(bot).includes("dismount"), true);
    assert.equal(methods(bot).includes("mount"), false);
    await adapter.shutdown();
  });

  await t.test("unconfirmed", async () => {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.vehicle = { ...COW };
    bot.failDismount = true;
    const result = await adapter.actions.dismount({ timeoutMs: 5000 });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "dismount_unconfirmed");
    assert.notEqual(bot.vehicle, null);
    await adapter.shutdown();
  });
});


test("equip waits briefly for the destination slot to catch up", async () => {
  const transport = createActionTransport({
    items: [{ name: "shield", count: 1, slot: 38 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.equipUpdateDelayMs = 150;

  const result = await adapter.actions.equip({
    item: "shield",
    destination: "off-hand",
    inventorySlot: 38,
  });

  assert.equal(result.status, "completed");
  assert.equal((bot.inventory.slots[45] as { name?: string } | null)?.name, "shield");
  await adapter.shutdown();
});

test("equip closes a stale open window when cursor is empty and rejects cursor_occupied when cursor holds an item", async (t) => {
  await t.test("stale open merchant window with empty cursor is closed before equip", async () => {
    const transport = createActionTransport({
      items: [{ name: "wheat", count: 8, slot: 25 }],
      entities: [
        {
          id: 19,
          name: "wandering_trader",
          type: "mob",
          isValid: true,
          position: { x: 1, y: 64, z: 0 },
          height: 1.95,
        },
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    await bot.openEntity(bot.entities[19]!);
    assert.notEqual(bot.currentWindow, null);
    const origEquip = bot.equip.bind(bot);
    bot.equip = async (targetItem, destination) => {
      assert.equal(bot.currentWindow, null, "equip must close stale currentWindow first");
      return origEquip(targetItem, destination);
    };

    const result = await adapter.actions.equip({
      item: "wheat",
      destination: "hand",
      inventorySlot: 25,
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(bot.currentWindow, null);
    assert.equal(bot.heldItem?.name, "wheat");
    await adapter.shutdown();
  });

  await t.test("open window with occupied cursor rejects cursor_occupied and preserves window and cursor", async () => {
    const transport = createActionTransport({
      items: [{ name: "wheat", count: 8, slot: 25 }],
      entities: [
        {
          id: 19,
          name: "wandering_trader",
          type: "mob",
          isValid: true,
          position: { x: 1, y: 64, z: 0 },
          height: 1.95,
        },
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const win = await bot.openEntity(bot.entities[19]!);
    win.selectedItem = { name: "emerald", count: 3, slot: -1 };

    const result = await adapter.actions.equip({
      item: "wheat",
      destination: "hand",
      inventorySlot: 25,
    });
    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "cursor_occupied");
    assert.match(result.summary, /emerald x3/);
    assert.equal(bot.currentWindow, win, "must not close window while cursor holds items");
    assert.equal(win.selectedItem?.name, "emerald");
    assert.equal(methods(bot).includes("equip"), false);
    await adapter.shutdown();
  });

  await t.test("INC-041: main-inventory hand equip uses atomic mode-2 swap without touching cursor", async () => {
    const transport = createActionTransport({
      items: [
        { name: "cobblestone", count: 64, slot: 36 },
        { name: "stone_pickaxe", count: 1, slot: 37 },
        { name: "iron_shovel", count: 1, slot: 27 },
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    // Fill all remaining hotbar slots so mode-2 swaps directly into quickBarSlot 0 (slot 36).
    for (let s = 38; s <= 44; s += 1) {
      bot.inventory.slots[s] = { name: "dirt", count: 1, slot: s };
    }
    bot.quickBarSlot = 0;
    bot.heldItem = bot.inventory.slots[36];
    const clickCalls: Array<readonly [number, number, number]> = [];
    const botExt = bot as unknown as {
      clickWindow: (slot: number, button: number, mode: number) => Promise<void>;
      updateHeldItem: () => void;
    };
    botExt.clickWindow = async (slot: number, button: number, mode: number) => {
      clickCalls.push([slot, button, mode]);
      if (mode === 2) {
        const hotbarSlot = 36 + button;
        const from = bot.inventory.slots[slot];
        const to = bot.inventory.slots[hotbarSlot];
        bot.inventory.slots[slot] = to ? { ...to, slot } : null;
        bot.inventory.slots[hotbarSlot] = from ? { ...from, slot: hotbarSlot } : null;
      }
    };
    botExt.updateHeldItem = () => {
      bot.heldItem = bot.inventory.slots[36 + bot.quickBarSlot] ?? null;
    };

    const result = await adapter.actions.equip({
      item: "iron_shovel",
      destination: "hand",
      inventorySlot: 27,
    });
    assert.equal(result.status, "completed", result.summary);
    assert.deepEqual(clickCalls, [[27, 0, 2]]);
    assert.equal(methods(bot).includes("equip"), false, "atomic mode-2 swap must bypass 3-click bot.equip");
    assert.equal(bot.inventory.selectedItem, null, "cursor must stay empty");
    assert.equal(bot.heldItem?.name, "iron_shovel");
    assert.equal(bot.inventory.slots[27]?.name, "cobblestone");
    await adapter.shutdown();
  });

  await t.test("INC-041: pure hotbar switch succeeds with stray cursor when no container window is open, while main-inventory switch still rejects", async () => {
    const transport = createActionTransport({
      items: [
        { name: "iron_shovel", count: 1, slot: 36 },
        { name: "stone_pickaxe", count: 1, slot: 37 },
        { name: "iron_pickaxe", count: 1, slot: 28 },
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.heldItem = bot.inventory.slots[36];
    bot.inventory.selectedItem = { name: "iron_shovel", count: 1, slot: -1 };

    const mainResult = await adapter.actions.equip({
      item: "iron_pickaxe",
      destination: "hand",
      inventorySlot: 28,
    });
    assert.equal(mainResult.status, "rejected", mainResult.summary);
    assert.equal(mainResult.stopReason, "cursor_occupied");

    const hotbarResult = await adapter.actions.equip({
      item: "stone_pickaxe",
      destination: "hand",
      inventorySlot: 37,
    });
    assert.equal(hotbarResult.status, "completed", hotbarResult.summary);
    assert.equal(bot.heldItem?.name, "stone_pickaxe");
    await adapter.shutdown();
  });
});

test("equip clears the requested equipment destination with confirmed readback", async (t) => {
  const cases: readonly {
    label: string;
    destination: "hand" | "off-hand" | "head";
    heldSlot?: number;
    fill?: number;
    matchingStackCounts?: readonly number[];
    openWindow?: boolean;
    abort?: "unequip" | "closeWindow";
    missingUnequip?: boolean;
    unchangedHotbar?: boolean;
    inventorySlot?: number;
    method?: string;
    argument?: number | string;
    summary?: string;
    reason?: string;
    throws?: boolean;
  }[] = [
    { label: "already empty hand", destination: "hand", summary: "hand is already empty" },
    { label: "empty hotbar slot", destination: "hand", heldSlot: 36, method: "setQuickBarSlot", argument: 1, summary: "emptied hand" },
    { label: "pinned empty hotbar slot from already empty hand", destination: "hand", inventorySlot: 42, method: "setQuickBarSlot", argument: 6, summary: "emptied hand" },
    { label: "full hotbar", destination: "hand", heldSlot: 36, fill: 8, method: "unequip", argument: "hand", summary: "emptied hand" },
    { label: "full storage leaves the container window open", destination: "hand", heldSlot: 36, fill: 35,
      openWindow: true, reason: "inventory_full" },
    { label: "unconfirmed switch to a pinned slot stops without unequip", destination: "hand", heldSlot: 36,
      inventorySlot: 40, unchangedHotbar: true, method: "setQuickBarSlot", argument: 4, reason: "equip_unconfirmed" },
    { label: "cancellation after closing the container and before emptying the hand", destination: "hand",
      heldSlot: 36, openWindow: true, abort: "closeWindow", reason: "aborted" },
    { label: "pinned occupied hotbar slot", destination: "hand", heldSlot: 36, inventorySlot: 36, reason: "inventory_slot_not_empty" },
    { label: "pinned main inventory slot", destination: "hand", inventorySlot: 10, reason: "invalid_input" },
    { label: "shield off-hand", destination: "off-hand", heldSlot: 45, method: "unequip", argument: "off-hand", summary: "unequipped off-hand" },
    { label: "iron helmet", destination: "head", heldSlot: 5, method: "unequip", argument: "head", summary: "unequipped head" },
    { label: "already empty off-hand", destination: "off-hand", summary: "off-hand is already empty" },
    { label: "already empty head", destination: "head", summary: "head is already empty" },
    { label: "off-hand with a pinned slot", destination: "off-hand", inventorySlot: 40, reason: "invalid_input" },
    { label: "head with a pinned slot", destination: "head", inventorySlot: 40, reason: "invalid_input" },
    { label: "off-hand item cannot be stored in a full inventory", destination: "off-hand", heldSlot: 45, fill: 36, reason: "inventory_full" },
    { label: "four free stack spaces cannot store 32 off-hand torches", destination: "off-hand",
      heldSlot: 45, fill: 36, matchingStackCounts: [60], reason: "inventory_full" },
    { label: "32 free stack spaces can store 32 off-hand torches", destination: "off-hand",
      heldSlot: 45, fill: 36, matchingStackCounts: [32], method: "unequip", argument: "off-hand", summary: "unequipped off-hand" },
    { label: "free space across matching stacks can store 32 off-hand torches", destination: "off-hand",
      heldSlot: 45, fill: 36, matchingStackCounts: [48, 48], method: "unequip", argument: "off-hand", summary: "unequipped off-hand" },
    { label: "transport lacks unequip", destination: "head", heldSlot: 5, missingUnequip: true, reason: "unsupported" },
    { label: "cancellation during unequip", destination: "head", heldSlot: 5, method: "unequip", argument: "head", abort: "unequip", reason: "aborted" },
    { label: "unequip throws", destination: "off-hand", heldSlot: 45, method: "unequip", argument: "off-hand", throws: true, reason: "sdk_error" },
  ];
  for (const scenario of cases) {
    await t.test(scenario.label, async (t) => {
      const stackableItem = scenario.matchingStackCounts === undefined ? null : { name: "torch", count: 32, stackSize: 64 };
      const heldItem = stackableItem ?? {
        name: scenario.destination === "hand" ? "shears" : scenario.destination === "off-hand" ? "shield" : "iron_helmet",
        count: 1,
      };
      const transport = createActionTransport({
        items: [
          ...(scenario.heldSlot === undefined ? [] : [{ ...heldItem, slot: scenario.heldSlot }]),
          ...Array.from({ length: scenario.fill ?? 0 }, (_, index) => {
            const slot = scenario.destination === "hand" && index < 8 ? 37 + index
              : 9 + (scenario.destination === "hand" ? index - 8 : index);
            const matchingCount = scenario.matchingStackCounts?.[index];
            return matchingCount === undefined
              ? { name: "stone", count: 64, slot }
              : { name: "torch", count: matchingCount, stackSize: 64, slot };
          }),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      if (scenario.destination === "hand") bot.heldItem = bot.inventory.slots[36];
      bot.unequipThrows = scenario.throws ?? false;
      const openWindow = scenario.openWindow ? { ...bot.inventory, id: 1, slots: [...bot.inventory.slots] } : null;
      bot.currentWindow = openWindow;
      const controller = new AbortController();
      if (scenario.abort === "closeWindow") {
        const closeWindow = bot.closeWindow.bind(bot);
        bot.closeWindow = (window) => {
          closeWindow(window);
          controller.abort();
        };
      }
      if (scenario.unchangedHotbar) {
        bot.setQuickBarSlot = (slot) => { bot.calls.push({ method: "setQuickBarSlot", args: [slot] }); };
      }
      const unequip = bot.unequip.bind(bot);
      bot.unequip = async (destination) => {
        if (scenario.abort === "unequip") {
          bot.calls.push({ method: "unequip", args: [destination] });
          controller.abort();
          return;
        }
        await unequip(destination);
        if (destination === "off-hand") bot.inventory.slots[45] = null;
        if (destination === "head") bot.inventory.slots[5] = null;
      };
      if (scenario.missingUnequip) Reflect.set(bot, "unequip", undefined);
      const result = await adapter.actions.equip({
        item: "empty", destination: scenario.destination, inventorySlot: scenario.inventorySlot, signal: controller.signal,
      });
      assert.deepEqual(
        bot.calls.filter(({ method }) => ["equip", "unequip", "setQuickBarSlot"].includes(method))
          .map(({ method, args }) => [method, ...args]),
        scenario.method === undefined ? [] : [[scenario.method, scenario.argument]],
        result.summary
      );
      if (openWindow !== null) {
        const closed = scenario.abort === "closeWindow";
        assert.equal(bot._client.writes.some(({ name }) => name === "close_window"), closed);
        assert.equal(bot.currentWindow, closed ? null : openWindow);
      }
      if (scenario.reason !== undefined) {
        const status = scenario.abort ? "cancelled" : scenario.throws || scenario.unchangedHotbar ? "failed" : "rejected";
        assert.equal(result.status, status, result.summary);
        assert.equal(result.stopReason, scenario.reason);
        const sdkOutcome = scenario.abort ? "unknown" : scenario.throws ? "threw"
          : scenario.unchangedHotbar ? "returned" : "not_invoked";
        assert.equal(result.sdkOutcome, sdkOutcome);
        if (scenario.abort) assert.equal(result.observedOutcome, "unknown");
        if (openWindow !== null && status === "rejected") assert.equal(result.startedAt, null);
        return;
      }
      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.sdkOutcome, scenario.method === undefined ? "not_invoked" : "returned");
      assert.equal(result.observedOutcome, "confirmed");
      assert.equal(result.summary, scenario.summary);
      assert.deepEqual(result.expectedEffects, [{
        kind: "equipment.destination", target: scenario.destination, expected: null,
      }]);
      assert.deepEqual(result.observedEffects.map(({ kind, target, observed }) => ({ kind, target, observed })), [{
        kind: "equipment.destination", target: scenario.destination, observed: null,
      }]);
    });
  }
});

test("hit_entity samples observed AABB edges for steep pillar/ledge strikes and respects vanilla 3.0m surface reach", async (t) => {
  const cases = [
    {
      label: "3-block pillar clears own cobblestone via far AABB face when centerline clips pillar",
      playerPos: { x: 164.5, y: 81, z: 45.35 },
      target: { id: 42, name: "zombie", type: "mob", isValid: true, position: { x: 164.5, y: 78, z: 46.3 }, height: 1.95, width: 0.6 },
      blocks: [
        block("cobblestone", { x: 164, y: 80, z: 45 }),
        block("cobblestone", { x: 164, y: 79, z: 45 }),
        block("cobblestone", { x: 164, y: 78, z: 45 }),
        ...[45, 46, 47].flatMap((z) => [78, 79, 80, 81, 82].map((y) =>
          z === 45 && y <= 80 ? null : block("air", { x: 164, y, z }, { boundingBox: "empty" })
        )).filter((entry): entry is ReturnType<typeof block> => entry !== null),
      ],
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
      expectAttacks: 1,
    },
    {
      label: "uphill target on 2-block ledge hits via near AABB face within 3.0m",
      playerPos: { x: 0.5, y: 64, z: 0.5 },
      target: { id: 42, name: "zombie", type: "mob", isValid: true, position: { x: 3.4, y: 66, z: 0.5 }, height: 1.95, width: 0.6 },
      blocks: [0, 1, 2, 3].flatMap((x) => [64, 65, 66, 67].map((y) =>
        block("air", { x, y, z: 0 }, { boundingBox: "empty" })
      )),
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
      expectAttacks: 1,
    },
    {
      label: "negative boundary: 4-block pillar above creeper rejects out_of_reach beyond 3.0m AABB reach",
      playerPos: { x: 164.5, y: 82, z: 45.5 },
      target: { id: 42, name: "creeper", type: "mob", isValid: true, position: { x: 164.5, y: 78, z: 46.35 }, height: 1.7, width: 0.6 },
      blocks: [45, 46].flatMap((z) => [78, 79, 80, 81, 82, 83].map((y) =>
        block("air", { x: 164, y, z }, { boundingBox: "empty" })
      )),
      expectStatus: "rejected" as const,
      expectStopReason: "out_of_reach",
      expectAttacks: 0,
    },
    {
      label: "negative boundary: fully walled entity still rejects occluded even with AABB width",
      playerPos: { x: 0.5, y: 64, z: 0.5 },
      target: { id: 42, name: "zombie", type: "mob", isValid: true, position: { x: 2.5, y: 64, z: 0.5 }, height: 1.95, width: 0.6 },
      blocks: [
        ...[64, 65, 66].flatMap((y) => [-1, 0, 1].map((z) => block("cobblestone", { x: 1, y, z }))),
        ...[64, 65, 66].map((y) => block("air", { x: 0, y, z: 0 }, { boundingBox: "empty" })),
        ...[64, 65, 66].map((y) => block("air", { x: 2, y, z: 0 }, { boundingBox: "empty" })),
      ],
      expectStatus: "rejected" as const,
      expectStopReason: "occluded",
      expectAttacks: 0,
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const transport = createActionTransport({
        position: row.playerPos,
        entities: [{ ...row.target }],
        blocks: row.blocks,
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const attack = bot.attack.bind(bot);
      bot.attack = (entity) => {
        bot.emit("entityHurt", entity, bot.entity);
        attack(entity);
      };
      const result = await adapter.actions.hitEntity({
        entityId: row.target.id,
        expectedName: row.target.name,
      });
      assert.equal(result.status, row.expectStatus, result.summary);
      assert.equal(result.stopReason, row.expectStopReason, result.summary);
      assert.equal(methods(bot).filter((method) => method === "attack").length, row.expectAttacks);
    });
  }
});

test("hitEntity rejects non-attackable entities before bot.attack and permits attackable non-mob entities and diagonal AABB corners", async (t) => {
  const cases = [
    { label: "dropped item", entity: { id: 50, name: "item", type: "object" }, expectStatus: "rejected" as const, expectStopReason: "non_attackable_entity", expectAttacks: 0 },
    { label: "item_stack alias", entity: { id: 51, name: "item_stack", type: "object" }, expectStatus: "rejected" as const, expectStopReason: "non_attackable_entity", expectAttacks: 0 },
    { label: "experience_orb by name", entity: { id: 52, name: "experience_orb", type: "orb" }, expectStatus: "rejected" as const, expectStopReason: "non_attackable_entity", expectAttacks: 0 },
    { label: "orb by type alone", entity: { id: 53, name: undefined, type: "orb" }, expectStatus: "rejected" as const, expectStopReason: "non_attackable_entity", expectAttacks: 0 },
    { label: "arrow projectile", entity: { id: 54, name: "arrow", type: "projectile" }, expectStatus: "rejected" as const, expectStopReason: "non_attackable_entity", expectAttacks: 0 },
    { label: "spectral_arrow projectile", entity: { id: 55, name: "spectral_arrow", type: "projectile" }, expectStatus: "rejected" as const, expectStopReason: "non_attackable_entity", expectAttacks: 0 },
    { label: "trident projectile", entity: { id: 56, name: "trident", type: "projectile" }, expectStatus: "rejected" as const, expectStopReason: "non_attackable_entity", expectAttacks: 0 },
    { label: "area_effect_cloud", entity: { id: 57, name: "area_effect_cloud", type: "other" }, expectStatus: "rejected" as const, expectStopReason: "non_attackable_entity", expectAttacks: 0 },
    { label: "attackable boat", entity: { id: 60, name: "boat", type: "object" }, expectStatus: "completed" as const, expectStopReason: null, expectAttacks: 1 },
    { label: "attackable minecart", entity: { id: 61, name: "minecart", type: "object" }, expectStatus: "completed" as const, expectStopReason: null, expectAttacks: 1 },
    { label: "attackable end_crystal", entity: { id: 62, name: "end_crystal", type: "object" }, expectStatus: "completed" as const, expectStopReason: null, expectAttacks: 1 },
    { label: "attackable ghast fireball", entity: { id: 63, name: "fireball", type: "projectile" }, expectStatus: "completed" as const, expectStopReason: null, expectAttacks: 1 },
  ];

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const transport = createActionTransport({
        position: { x: 0.5, y: 64, z: 0.5 },
        entities: [{ ...row.entity, isValid: true, position: { x: 2.0, y: 64, z: 0.5 } }],
        blocks: [0, 1, 2].flatMap((x) => [64, 65, 66].map((y) => block("air", { x, y, z: 0 }, { boundingBox: "empty" }))),
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const attack = bot.attack.bind(bot);
      bot.attack = (entity) => {
        bot.emit("entityHurt", entity, bot.entity);
        attack(entity);
      };
      const result = await adapter.actions.hitEntity({ entityId: row.entity.id });
      assert.equal(result.status, row.expectStatus, result.summary);
      assert.equal(result.stopReason, row.expectStopReason, result.summary);
      assert.equal(methods(bot).filter((method) => method === "attack").length, row.expectAttacks);
    });
  }

  await t.test("rejects attacking self entity before bot.attack", async (t) => {
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: [block("air", { x: 0, y: 64, z: 0 }, { boundingBox: "empty" }), block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty" })],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    t.after(() => adapter.shutdown());
    bot.entities[bot.entity.id] = bot.entity;
    const result = await adapter.actions.hitEntity({ entityId: bot.entity.id });
    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "non_attackable_entity", result.summary);
    assert.equal(methods(bot).filter((method) => method === "attack").length, 0);
  });

  await t.test("hits 45-degree diagonal blaze via closest square AABB corner (center 3.32m, radial 3.05m, corner 2.94m <= 3.00m)", async (t) => {
    const blocks = [0, 1, 2, 3].flatMap((x) =>
      [0, 1, 2, 3].flatMap((z) =>
        [64, 65, 66, 67].map((y) => block("air", { x, y, z }, { boundingBox: "empty" }))
      )
    );
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      entities: [{ id: 77, name: "blaze", type: "hostile", isValid: true, position: { x: 2.85, y: 64, z: 2.85 }, height: 1.8, width: 0.6 }],
      blocks,
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    t.after(() => adapter.shutdown());
    const attack = bot.attack.bind(bot);
    bot.attack = (entity) => {
      bot.emit("entityHurt", entity, bot.entity);
      attack(entity);
    };
    const result = await adapter.actions.hitEntity({ entityId: 77, expectedName: "blaze" });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(result.stopReason, null);
    assert.equal(methods(bot).filter((method) => method === "attack").length, 1);
  });
});
