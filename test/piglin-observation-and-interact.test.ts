import assert from "node:assert/strict";
import test from "node:test";

import { readContractDefinition, validateDataValue } from "@ludensagent/capabilities/validation/contracts";

import { createMinecraftBaseTemplates } from "../src/base/index.ts";
import { isRecord } from "../src/base/input.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { createActionAdapter, createActionTransport, methods, startActionAdapter } from "./fixtures/action-owner.ts";
import { readJson } from "./fixtures/base-assets.ts";

const gold = { name: "gold_ingot", count: 1 };
const sword = { name: "golden_sword", count: 1 };
const basePiglin = {
  id: 7, name: "piglin", type: "hostile", isValid: true,
  position: { x: 1.5, y: 64, z: 0.5 }, height: 1.95,
};

test("entity observations preserve known age and hand facts through the frozen Base output", async (t) => {
  const ref = { id: "ludens.minecraft.java.contract.entity.observe.output", version: "1" };
  const contract = readContractDefinition(
    await readJson("assets/contracts/minecraft-java-1.20.1/entity-observe.output.contract.json"),
    ref,
  );
  const piglinMetadata = Array.from({ length: 18 }, (_, index) => index === 17);
  const cases = [
    { label: "piglin age at slot 17", input: { metadata: piglinMetadata }, facts: { baby: true } },
    { label: "piglin zombification immunity at slot 16", input: { metadata: { 16: true } }, facts: {} },
    { label: "villager age at slot 16", input: { name: "villager", metadata: { 16: true } }, facts: { baby: true } },
    { label: "normalized age metadata lookup", input: { name: " Minecraft:ZOMBIFIED_PIGLIN ", metadata: { 16: true } }, facts: { baby: true } },
    { label: "adult age and invalid equipment entries", input: { metadata: { 17: false }, equipment: [null, { name: " " }] }, facts: {} },
    { label: "slot 0 takes precedence and slot 1 is off-hand", input: { equipment: [sword, gold], heldItem: gold },
      facts: { offHandItem: "gold_ingot", mainHandItem: "golden_sword" } },
    { label: "held item fallback", input: { equipment: [null], heldItem: sword }, facts: { mainHandItem: "golden_sword" } },
    { label: "player equipment is excluded", input: { name: "player", type: "player", equipment: [sword, gold] }, facts: {} },
    { label: "dropped item equipment is excluded", input: { name: "minecraft:item", equipment: [sword, gold] }, facts: {} },
    { label: "plain entity", input: { name: "cow", type: "animal" }, facts: {} },
  ];
  for (const { label, input, facts } of cases) {
    await t.test(label, async (t) => {
      const entity = { ...basePiglin, ...input };
      const transport = createActionTransport({ entities: [entity] });
      const adapter = createActionAdapter(transport);
      await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());

      const snapshot = adapter.captureSnapshot({ includeNotableBlocks: false });
      const entityFacts = snapshot.observations.filter(({ key }) => key.startsWith("entity.7."));
      const nearby = snapshot.observations.find(({ key }) => key === "nearby.summary");
      const extra = [
        ...(facts.baby ? [{
          key: "entity.7.baby", property: { namespace: "minecraft", name: "entity.baby" },
          status: "observed", origin: "reported", method: "entity.metadata",
          value: { type: "boolean", value: true },
        }] : []),
        ...(facts.offHandItem ? [{
          key: "entity.7.off_hand", property: { namespace: "minecraft", name: "entity.off_hand" },
          status: "observed", origin: "local_sensor", method: "entity.equipment",
          value: { type: "string", value: "gold_ingot" },
        }] : []),
        ...(facts.mainHandItem ? [{
          key: "entity.7.main_hand", property: { namespace: "minecraft", name: "entity.main_hand" },
          status: "observed", origin: "local_sensor", method: "entity.equipment",
          value: { type: "string", value: "golden_sword" },
        }] : []),
      ];
      assert.equal(entityFacts.length, 4 + extra.length);
      for (const expected of extra) {
        const found = entityFacts.find(({ key }) => key === expected.key);
        assert.ok(found, expected.key);
        const { key, property, status, origin, method, value } = found;
        assert.deepEqual({ key, property, status, origin, method, value }, expected);
      }
      const tags = `${facts.baby ? " [baby]" : ""}${facts.offHandItem ? " [offHand=gold_ingot]" : ""}`;
      assert.equal(nearby?.value?.value, `${entity.name} id=7 @(2,64,1) 1.0m E${tags}`);

      const capabilities = createMinecraftCapabilities({ body: adapter });
      const result = capabilities.observeEntities();
      assert.equal(result.status, "completed");
      assert.ok(result.summary.endsWith(`[${entity.name}#7${tags} 1.0m @(1,64,0)]`));
      assert.equal(result.entities.length, 1);
      const { baby, offHandItem, mainHandItem, ...publicEntity } = result.entities[0];
      assert.deepEqual(
        { ...(baby === undefined ? {} : { baby }), ...(offHandItem === undefined ? {} : { offHandItem }),
          ...(mainHandItem === undefined ? {} : { mainHandItem }) },
        facts,
      );

      const template = createMinecraftBaseTemplates({
        actions: adapter.actions,
        capabilities: () => capabilities,
        environment: () => ({ ...adapter.readEnvironmentIdentity(), worldGeneration: "test" }),
      }).find((entry) => entry.bindingKey === "minecraft-mineflayer/base/entity_observe");
      assert.ok(template);
      const { receipt, output } = await template.invoke({
        operationId: "observe-piglin-facts", inputs: {}, reservedEffects: [],
      });
      assert.equal(receipt.status, "completed");
      assert.equal(receipt.summary, result.summary);
      validateDataValue(contract.output, output, "output");
      assert.ok(isRecord(output));
      assert.equal(output.summary, result.summary);
      assert.deepEqual(output.entities, [publicEntity]);
    });
  }
});

test("piglin interact reports barter outcomes and observed off-hand evidence", async (t) => {
  const cases = [
    { label: "emptyHand", item: null,
      note: "piglin does not open a merchant window; bartering has no GUI and uses gold_ingot" },
    { label: "baby piglin", item: "gold_ingot", metadata: { 17: true },
      note: "baby piglin does not accept right-clicked gold_ingot for bartering; no window opened" },
    { label: "busy piglin off-hand after activation", item: "gold_ingot", equipmentAfter: [null, gold],
      note: "piglin already holds gold_ingot in off-hand and did not accept gold_ingot; no window opened" },
    { label: "busy piglin off-hand before activation", item: "gold_ingot", equipmentBefore: [null, gold], equipmentAfter: [null, null],
      note: "piglin already holds gold_ingot in off-hand and did not accept gold_ingot; no window opened" },
    { label: "non-barter item", item: "wheat",
      note: "piglin only accepts gold_ingot for right-click bartering; no window opened" },
    { label: "unaccepted gold on an adult with zombification immunity", item: "gold_ingot", metadata: { 16: true },
      note: "piglin did not accept gold_ingot; adult piglins ignore right-clicked gold_ingot while admiring, on cooldown, aggravated, or fleeing, and bartering opens no window" },
    { label: "accepted gold with observed off-hand", item: "gold_ingot", equipmentAfter: [null, gold], consumes: true,
      note: "no window opened; piglin offHand=gold_ingot" },
    { label: "accepted gold with no off-hand readback", item: "gold_ingot", consumes: true,
      note: "no window opened" },
  ];
  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const entity = { ...basePiglin, metadata: row.metadata, equipment: row.equipmentBefore };
      const transport = createActionTransport({
        items: row.item === null ? [] : [{ name: row.item, count: 2, slot: 36 }],
        entities: [entity],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.useItemConsumes = row.consumes === true;
      if (row.equipmentAfter !== undefined) {
        const activateEntity = bot.activateEntity.bind(bot);
        bot.activateEntity = async (target) => {
          await activateEntity(target);
          Object.assign(bot.entities[target.id], { equipment: row.equipmentAfter });
        };
      }
      const result = await adapter.actions.interact({
        target: { kind: "entity", entityId: 7, expectedName: "piglin" },
        item: row.item,
        ...(row.item === null ? {} : { inventorySlot: 36 }),
      });
      const prefix = row.consumes
        ? "interact used gold_ingot on entity 7"
        : "interact returned without an observed effect on entity 7";
      assert.equal(result.summary, `${prefix} (${row.note})`);
      assert.equal(result.sdkOutcome, "returned");
      assert.equal(result.status, row.consumes ? "completed" : "unknown");
      assert.equal(result.observedOutcome, row.consumes ? "confirmed" : "not_observed");
      assert.equal(result.stopReason, row.consumes ? null : "effect_unconfirmed");
      assert.deepEqual(result.resourceChanges, row.consumes ? [{ item: "gold_ingot", before: 2, after: 1, delta: -1 }] : []);
      assert.equal(result.observedEffects.some(({ kind }) => kind === "window.opened"), false);
      assert.equal(methods(bot).filter((method) => method === "activateEntity").length, 1);
    });
  }
});
