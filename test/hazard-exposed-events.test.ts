import assert from "node:assert/strict";
import test, { describe, type TestContext } from "node:test";

import { createAdapter, createTransport, start } from "./fixtures/fake-transport.ts";
import {
  createMinecraftEventNormalizer,
  MINECRAFT_EVENT_TYPES,
  type MinecraftEventFacts,
  type MinecraftRawEvent,
} from "../src/events/source.ts";
import {
  formatEquipmentSummaryFromSnapshot,
  MINECRAFT_REFLEX_DOMAIN_SPEC,
} from "../src/events/reflex-domain.ts";
import { createMinecraftAdapterModule } from "../src/module.ts";
import type { MinecraftObservationSnapshot } from "../src/perception/snapshot.ts";

const NOW = 1_700_000_000_000;

interface FakeBlockEntry {
  readonly name: string;
  readonly level?: number;
  readonly metadata?: number;
}

function keyOf(x: number, y: number, z: number): string {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
}

async function setupBlockWorld(
  t: TestContext,
  blocks: ReadonlyMap<string, FakeBlockEntry>,
  playerPos: { readonly x: number; readonly y: number; readonly z: number } = {
    x: 0.5,
    y: 64,
    z: 0.5,
  }
) {
  let time = NOW;
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => time });
  const rawEvents: MinecraftRawEvent[] = [];
  await adapter.eventSource.subscribe((raw) => {
    rawEvents.push(raw as MinecraftRawEvent);
  });
  await start(adapter, transport);
  const bot = transport.bots[0]! as typeof transport.bots[number] & {
    blockAt?: (pos: { readonly x: number; readonly y: number; readonly z: number }) => unknown;
  };
  t.after(async () => {
    bot.emit("end", "test_cleanup");
    await adapter.shutdown();
  });
  bot.entity = {
    id: 1,
    position: { ...playerPos },
    yaw: 0,
    pitch: 0,
    velocity: { x: 0, y: 0, z: 0 },
  };
  bot.blockAt = (pos: { readonly x: number; readonly y: number; readonly z: number }) => {
    const k = keyOf(pos.x, pos.y, pos.z);
    const entry = blocks.get(k);
    const name = entry?.name ?? "air";
    return {
      name,
      position: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
      metadata: entry?.metadata ?? entry?.level ?? 0,
      getProperties: () =>
        entry?.level === undefined ? {} : { level: entry.level },
    };
  };
  const normalizer = createMinecraftEventNormalizer({
    sourceId: adapter.eventSource.id,
    gameId: "minecraft",
    sessionId: "session-1",
  });
  const hazardEvents = () =>
    rawEvents
      .map((ev) => ({
        raw: ev,
        facts: ev.facts,
        signal: normalizer.normalize(ev),
      }))
      .filter((entry) => entry.facts.type === "world.hazard_exposed");
  return {
    adapter,
    bot,
    advance: (ms: number) => {
      time += ms;
    },
    hazardEvents,
  };
}

function makeBlockArg(
  name: string,
  pos: { readonly x: number; readonly y: number; readonly z: number }
) {
  return { name, position: pos };
}

describe("world.hazard_exposed event detection and reflex domain spec", () => {
  test("never fires when walking past a passive static lava lake without a blockUpdate breach", async (t) => {
    const world = new Map<string, FakeBlockEntry>();
    for (let x = 2; x <= 6; x += 1) {
      for (let z = -2; z <= 2; z += 1) {
        world.set(keyOf(x, 63, z), { name: "lava", level: 0 });
      }
    }
    const { bot, hazardEvents } = await setupBlockWorld(t, world, {
      x: 0.5,
      y: 64,
      z: 0.5,
    });
    // Move around right next to the open lava lake.
    (bot.entity as { position: { x: number; y: number; z: number } }).position = {
      x: 1.5,
      y: 64,
      z: 0.5,
    };
    bot.emit("move");
    (bot.entity as { position: { x: number; y: number; z: number } }).position = {
      x: 1.5,
      y: 64,
      z: 1.5,
    };
    bot.emit("move");
    assert.equal(hazardEvents().length, 0);
  });

  test("classifies physical breach scenarios (isolated pocket, ceiling breach, lake wall, low pit, flowing lava, water)", async (t) => {
    const cases: readonly {
      readonly label: string;
      readonly blocks: readonly [string, FakeBlockEntry][];
      readonly breachPos: { readonly x: number; readonly y: number; readonly z: number };
      readonly expected: {
        readonly blockName: "lava" | "water";
        readonly isSource: boolean;
        readonly position: { readonly x: number; readonly y: number; readonly z: number };
        readonly dy: number;
        readonly canFlowTowardPlayer: boolean;
        readonly adjacentSameFluidCount: number;
        readonly urgency: "high" | "normal";
      };
    }[] = [
      {
        label: "isolated wall lava source pocket at player feet level",
        blocks: [
          [keyOf(2, 64, 0), { name: "lava", level: 0 }],
          [keyOf(3, 64, 0), { name: "stone" }],
          [keyOf(2, 65, 0), { name: "stone" }],
          [keyOf(2, 63, 0), { name: "stone" }],
        ],
        breachPos: { x: 1, y: 64, z: 0 },
        expected: {
          blockName: "lava",
          isSource: true,
          position: { x: 2, y: 64, z: 0 },
          dy: 0,
          canFlowTowardPlayer: true,
          adjacentSameFluidCount: 0,
          urgency: "high",
        },
      },
      {
        label: "ceiling lava breach directly overhead",
        blocks: [[keyOf(0, 67, 0), { name: "lava", level: 0 }]],
        breachPos: { x: 0, y: 66, z: 0 },
        expected: {
          blockName: "lava",
          isSource: true,
          position: { x: 0, y: 67, z: 0 },
          dy: 3,
          canFlowTowardPlayer: true,
          adjacentSameFluidCount: 0,
          urgency: "high",
        },
      },
      {
        label: "breached underground lava lake wall counts only visible horizontal+upper neighbors (excludes lower and occluded behind-wall fluid)",
        blocks: [
          [keyOf(2, 64, 0), { name: "lava", level: 0 }],
          // Visible horizontal + upper lava neighbors (3 counted):
          [keyOf(2, 64, 1), { name: "lava", level: 0 }],
          [keyOf(2, 64, -1), { name: "lava", level: 0 }],
          [keyOf(2, 65, 0), { name: "lava", level: 0 }],
          // Lower neighbor below fluidPos MUST NOT be counted:
          [keyOf(2, 63, 0), { name: "lava", level: 0 }],
          // Occluded neighbor behind solid cover at (2,64,0) / (3,64,0) with wall blocking sight:
          [keyOf(2, 65, 1), { name: "stone" }],
          [keyOf(2, 65, -1), { name: "stone" }],
          [keyOf(3, 65, 0), { name: "stone" }],
        ],
        breachPos: { x: 1, y: 64, z: 0 },
        expected: {
          blockName: "lava",
          isSource: true,
          position: { x: 2, y: 64, z: 0 },
          dy: 0,
          canFlowTowardPlayer: true,
          adjacentSameFluidCount: 3,
          urgency: "high",
        },
      },
      {
        label: "low-pit lava exposed below player feet (non-flowing toward player)",
        blocks: [[keyOf(2, 62, 0), { name: "lava", level: 0 }]],
        breachPos: { x: 2, y: 63, z: 0 },
        expected: {
          blockName: "lava",
          isSource: true,
          position: { x: 2, y: 62, z: 0 },
          dy: -2,
          canFlowTowardPlayer: false,
          adjacentSameFluidCount: 0,
          urgency: "normal",
        },
      },
      {
        label: "deep pit breach below feetY - 1 keeps canFlowTowardPlayer false even when fluid is above breach",
        blocks: [[keyOf(2, 63, 0), { name: "lava", level: 0 }]],
        breachPos: { x: 2, y: 62, z: 0 },
        expected: {
          blockName: "lava",
          isSource: true,
          position: { x: 2, y: 63, z: 0 },
          dy: -1,
          canFlowTowardPlayer: false,
          adjacentSameFluidCount: 0,
          urgency: "normal",
        },
      },
      {
        label: "missing level property does not guess isSource=true from metadata=0",
        blocks: [[keyOf(2, 64, 0), { name: "lava", metadata: 0 }]],
        breachPos: { x: 1, y: 64, z: 0 },
        expected: {
          blockName: "lava",
          isSource: false,
          position: { x: 2, y: 64, z: 0 },
          dy: 0,
          canFlowTowardPlayer: true,
          adjacentSameFluidCount: 0,
          urgency: "high",
        },
      },
      {
        label: "flowing lava exposed at wall level",
        blocks: [[keyOf(2, 65, 0), { name: "lava", level: 4 }]],
        breachPos: { x: 1, y: 65, z: 0 },
        expected: {
          blockName: "lava",
          isSource: false,
          position: { x: 2, y: 65, z: 0 },
          dy: 1,
          canFlowTowardPlayer: true,
          adjacentSameFluidCount: 0,
          urgency: "high",
        },
      },
      {
        label: "water source exposed at wall level keeps normal urgency",
        blocks: [[keyOf(2, 64, 0), { name: "water", level: 0 }]],
        breachPos: { x: 1, y: 64, z: 0 },
        expected: {
          blockName: "water",
          isSource: true,
          position: { x: 2, y: 64, z: 0 },
          dy: 0,
          canFlowTowardPlayer: true,
          adjacentSameFluidCount: 0,
          urgency: "normal",
        },
      },
    ];

    for (const tc of cases) {
      const world = new Map<string, FakeBlockEntry>(tc.blocks);
      const { bot, hazardEvents } = await setupBlockWorld(t, world);
      bot.emit(
        "blockUpdate",
        makeBlockArg("stone", tc.breachPos),
        makeBlockArg("air", tc.breachPos)
      );
      const events = hazardEvents();
      assert.equal(events.length, 1, `${tc.label}: expected 1 event`);
      const facts = events[0]!.facts as Extract<
        MinecraftEventFacts,
        { readonly type: "world.hazard_exposed" }
      >;
      assert.equal(facts.blockName, tc.expected.blockName, tc.label);
      assert.equal(facts.isSource, tc.expected.isSource, tc.label);
      assert.deepEqual(facts.position, tc.expected.position, tc.label);
      assert.deepEqual(facts.breachPosition, tc.breachPos, tc.label);
      assert.equal(facts.dy, tc.expected.dy, tc.label);
      assert.equal(facts.canFlowTowardPlayer, tc.expected.canFlowTowardPlayer, tc.label);
      assert.equal(facts.adjacentSameFluidCount, tc.expected.adjacentSameFluidCount, tc.label);
      assert.ok(facts.distance > 0 && facts.distance <= 6, tc.label);
      const normalized = events[0]!.signal;
      const sig = Array.isArray(normalized) ? normalized[0] : normalized;
      assert.equal(sig?.urgency, tc.expected.urgency, tc.label);
    }
  });

  test("enforces zero-x-ray occlusion, distance/transition guards, 1.5s cooldown, and cleanup on disconnect", async (t) => {
    const world = new Map<string, FakeBlockEntry>([
      // Solid opaque wall completely blocking sightline from eye (0.5, 65.62, 0.5) to (3, 64, 0) & (4, 64, 0)
      [keyOf(1, 64, 0), { name: "stone" }],
      [keyOf(1, 65, 0), { name: "stone" }],
      [keyOf(1, 66, 0), { name: "stone" }],
      [keyOf(1, 64, 1), { name: "stone" }],
      [keyOf(1, 65, 1), { name: "stone" }],
      [keyOf(1, 64, -1), { name: "stone" }],
      [keyOf(1, 65, -1), { name: "stone" }],
      [keyOf(2, 65, 0), { name: "stone" }],
      [keyOf(3, 65, 0), { name: "stone" }],
      [keyOf(4, 64, 0), { name: "lava", level: 0 }],
      // Unoccluded fluid on the -X side for cooldown/transition tests
      [keyOf(-2, 64, 0), { name: "lava", level: 0 }],
      // Out-of-range fluid (> 5m)
      [keyOf(0, 64, 8), { name: "lava", level: 0 }],
    ]);
    const { bot, advance, hazardEvents } = await setupBlockWorld(t, world);

    // 1. Occluded behind wall: zero x-ray -> 0 events.
    bot.emit(
      "blockUpdate",
      makeBlockArg("stone", { x: 3, y: 64, z: 0 }),
      makeBlockArg("air", { x: 3, y: 64, z: 0 })
    );
    assert.equal(hazardEvents().length, 0, "occluded lava behind wall must not fire");

    // 2. Non-solid -> air (air->air, lava->air) and solid->solid ignored.
    bot.emit(
      "blockUpdate",
      makeBlockArg("air", { x: -1, y: 64, z: 0 }),
      makeBlockArg("air", { x: -1, y: 64, z: 0 })
    );
    bot.emit(
      "blockUpdate",
      makeBlockArg("lava", { x: -1, y: 64, z: 0 }),
      makeBlockArg("air", { x: -1, y: 64, z: 0 })
    );
    bot.emit(
      "blockUpdate",
      makeBlockArg("stone", { x: -1, y: 64, z: 0 }),
      makeBlockArg("cobblestone", { x: -1, y: 64, z: 0 })
    );
    // Out of range (> 5m).
    bot.emit(
      "blockUpdate",
      makeBlockArg("stone", { x: 0, y: 64, z: 7 }),
      makeBlockArg("air", { x: 0, y: 64, z: 7 })
    );
    assert.equal(hazardEvents().length, 0);

    // 3. Valid visible breach fires once, then suppresses within 1.5s cooldown, then fires after 1.5s.
    bot.emit(
      "blockUpdate",
      makeBlockArg("stone", { x: -1, y: 64, z: 0 }),
      makeBlockArg("air", { x: -1, y: 64, z: 0 })
    );
    assert.equal(hazardEvents().length, 1);

    advance(1_000);
    bot.emit(
      "blockUpdate",
      makeBlockArg("stone", { x: -1, y: 64, z: 0 }),
      makeBlockArg("air", { x: -1, y: 64, z: 0 })
    );
    assert.equal(hazardEvents().length, 1, "must dedupe within 1.5s cooldown");

    advance(600);
    bot.emit(
      "blockUpdate",
      makeBlockArg("stone", { x: -1, y: 64, z: 0 }),
      makeBlockArg("air", { x: -1, y: 64, z: 0 })
    );
    assert.equal(hazardEvents().length, 2, "must re-emit after 1.5s cooldown");

    // 4. After disconnect/end, late blockUpdate must not emit.
    bot.emit("end", "disconnect");
    advance(2_000);
    bot.emit(
      "blockUpdate",
      makeBlockArg("stone", { x: -1, y: 64, z: 0 }),
      makeBlockArg("air", { x: -1, y: 64, z: 0 })
    );
    assert.equal(hazardEvents().length, 2);
  });

  test("exports authoritative MINECRAFT_REFLEX_DOMAIN_SPEC and read-only equipment summary", () => {
    const knownTypes = new Set<string>(MINECRAFT_EVENT_TYPES);
    assert.ok(MINECRAFT_REFLEX_DOMAIN_SPEC.eventSchemas.length >= 6);
    for (const decl of MINECRAFT_REFLEX_DOMAIN_SPEC.eventSchemas) {
      assert.equal(
        knownTypes.has(decl.eventType),
        true,
        `declared reflex eventType "${decl.eventType}" must exist in MINECRAFT_EVENT_TYPES`
      );
      assert.equal(decl.payloadSchema.type, "object");
    }
    const hazardSchema = MINECRAFT_REFLEX_DOMAIN_SPEC.eventSchemas.find(
      (entry) => entry.eventType === "world.hazard_exposed"
    );
    assert.ok(hazardSchema);
    assert.deepEqual(Object.keys(hazardSchema.payloadSchema.fields).sort(), [
      "adjacentSameFluidCount",
      "blockName",
      "breachPosition",
      "canFlowTowardPlayer",
      "distance",
      "dy",
      "isSource",
      "position",
    ]);

    const approachedSchema = MINECRAFT_REFLEX_DOMAIN_SPEC.eventSchemas.find(
      (entry) => entry.eventType === "entity.approached"
    );
    assert.ok(approachedSchema);
    assert.ok(
      approachedSchema.payloadSchema.optional?.includes("barrier"),
      "entity.approached schema must mark barrier as optional"
    );
    assert.deepEqual(approachedSchema.payloadSchema.fields.barrier, {
      type: "object",
      fields: {
        block: { type: "string" },
        label: { type: "string" },
        position: {
          type: "object",
          fields: {
            x: { type: "number", integer: true },
            y: { type: "number", integer: true },
            z: { type: "number", integer: true },
          },
          optional: [],
        },
        open: { type: "boolean" },
      },
      optional: ["open"],
    });
    const domainNotes = MINECRAFT_REFLEX_DOMAIN_SPEC.domainNotes ?? "";
    assert.match(domainNotes, /10m.*8m.*5\.5m.*3\.5m/);
    assert.match(domainNotes, /entity\.fuse.*1\.5s/i);
    assert.match(domainNotes, /inventorySlot/);

    const mod = createMinecraftAdapterModule();
    assert.ok(mod.reflexDomain);
    assert.equal(
      mod.reflexDomain.eventSchemas.length,
      MINECRAFT_REFLEX_DOMAIN_SPEC.eventSchemas.length
    );
    assert.equal(mod.reflexDomain.readEquipmentSummary?.({} as never), undefined);

    const onlineSnap = {
      onlineState: "online",
      observations: [
        {
          key: "self.status_summary",
          status: "observed",
          value: { type: "string", value: "health=20/20, food=20/20" },
        },
        {
          key: "self.held_item_summary",
          status: "observed",
          value: { type: "string", value: "iron_sword x1; off-hand: shield x1" },
        },
        {
          key: "self.inventory.slot.36",
          status: "observed",
          value: {
            type: "json",
            schemaId: "minecraft.inventory_slot.v1",
            value: { name: "cobblestone", count: 32 },
          },
        },
        {
          key: "self.inventory.slot.45",
          status: "observed",
          value: {
            type: "json",
            schemaId: "minecraft.inventory_slot.v1",
            value: { name: "shield", count: 1 },
          },
        },
      ],
    } as unknown as MinecraftObservationSnapshot;
    const summary = formatEquipmentSummaryFromSnapshot(onlineSnap);
    assert.ok(summary);
    assert.match(summary, /health=20\/20/);
    assert.match(summary, /iron_sword x1; off-hand: shield x1/);
    assert.match(summary, /cobblestonex32/);
    assert.match(summary, /shieldx1/);

    assert.equal(
      formatEquipmentSummaryFromSnapshot({
        onlineState: "offline",
        observations: [],
      } as unknown as MinecraftObservationSnapshot),
      undefined
    );
    assert.equal(
      formatEquipmentSummaryFromSnapshot({
        onlineState: "online",
        observations: [
          { key: "self.status_summary", status: "unknown" },
          {
            key: "self.held_item",
            status: "observed",
            value: {
              type: "json",
              schemaId: "minecraft.inventory_slot.v1",
              value: { name: "stick", count: 1 },
            },
          },
        ],
      } as unknown as MinecraftObservationSnapshot),
      undefined
    );

    const manySlots = Array.from({ length: 34 }, (_, idx) => ({
      key: `self.inventory.slot.${idx}`,
      status: "observed",
      value: {
        type: "json",
        schemaId: "minecraft.inventory_slot.v1",
        value: { name: `item_${String(idx).padStart(2, "0")}`, count: 1 },
      },
    }));
    const truncatedSummary = formatEquipmentSummaryFromSnapshot({
      onlineState: "online",
      observations: [
        ...manySlots,
        {
          key: "self.inventory.slot.35",
          status: "observed",
          value: {
            type: "json",
            schemaId: "minecraft.inventory_slot.v1",
            value: { name: "item_00", count: 2 },
          },
        },
      ],
    } as unknown as MinecraftObservationSnapshot);
    assert.ok(truncatedSummary);
    assert.match(truncatedSummary, /item_00x3/);
    assert.match(truncatedSummary, /\(\+2 more\)/);
  });
});
