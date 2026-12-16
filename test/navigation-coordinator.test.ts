import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftNavigation, createMinecraftNavigationRules } from "../src/navigation/index.ts";
import { createMinecraftSpatialMemory } from "../src/spatial/index.ts";
import { captureMinecraftSnapshot } from "../src/perception/snapshot.ts";
import {
  NAVIGATION_NOW,
  blockStateObservation,
  createNavigationHarness,
  flatWorldObservations,
  type NavigationHarness,
} from "./fixtures/navigation-fixtures.ts";
import { createFakeBody, type FakeBodyOptions } from "./fixtures/navigation-body.ts";
import { block, createActionAdapter, createActionTransport, startActionAdapter } from "./fixtures/action-owner.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";
import {
  ADAPTER_OWNER_ID,
  ADAPTER_WORLD_IDENTITY,
  EPOCH,
  GENERATION,
  WORLD_ID,
  createSpatialHarness,
} from "./fixtures/spatial-fixtures.ts";

const FLAT = {
  minX: -3,
  maxX: 32,
  minZ: -6,
  maxZ: 6,
  floorY: 63,
  airTop: 67,
} as const;

const DIG_AUTHORIZATION_HINT =
  'editAuthorization not supplied (pass editAuthorization: { dig: true, maxEdits: 4, tool: { item: "<pickaxe>" } } to authorize clearing blocking cells)';

test("travel_to builds an authorized crossing between isolated platforms using place_cell", async (t) => {
  const blocks = [];
  for (let x = -2; x <= 5; x++) {
    for (let z = -2; z <= 2; z++) {
      for (let y = 59; y <= 67; y++) {
        const platform = y === 63 && z === 0 && (x === 0 || x === 3);
        blocks.push(block(platform ? "stone" : "air", { x, y, z }));
      }
    }
  }
  const transport = createActionTransport({ blocks, items: [{ name: "cobblestone", count: 4, slot: 36 }] });
  const adapter = createActionAdapter(transport, { worldIdentity: ADAPTER_WORLD_IDENTITY, worldGeneration: GENERATION });
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  bot.moveSpeed = 0.11;
  const snapshot = adapter.captureSnapshot();
  const harness = await createSpatialHarness({ sourceEpoch: snapshot.sourceEpoch });
  t.after(() => harness.dispose());
  await harness.memory.initialize();
  const seeded = await harness.memory.ingestSnapshot({
    ...snapshot,
    observations: blocks.map(cell => blockStateObservation(cell.position, cell.name, {}, { observedAt: snapshot.capturedAt })),
  });
  assert.ok(seeded.ok);
  const navigation = createMinecraftNavigation({ body: adapter, spatial: harness.memory });
  const result = await navigation.travelTo({
    delegationId: "open-chasm", target: { kind: "cell", position: { x: 3, y: 64, z: 0 } },
    arrival: { kind: "exact" }, allowedModes: ["walk"],
    editAuthorization: { place: true, bridgeItems: ["cobblestone"], maxEdits: 4 },
  });
  assert.equal(result.status, "ARRIVED", `${result.summary} ${result.diagnostics.join(" ")}`);
  assert.deepEqual([1, 2].map(x => bot.getBlock({ x, y: 63, z: 0 })?.name), ["cobblestone", "cobblestone"]);
  assert.equal(bot.items[0]?.count, 2);
  assert.deepEqual(result.actions.filter(a => a.actionType === "place_cell").map(a => a.status), ["completed", "completed"]);
  assert.equal(result.actions.some(a => a.actionType === "mine_cell"), false);
  assert.match(result.summary, /edits=2/);
  assert.equal(Math.floor(bot.getPosition().x), 3);
  assert.equal(bot.getPosition().y, 64);
});

test("navigation uses the authorized pickaxe for both digs when bridging", async (t) => {
  for (const row of [
    { kind: "travel", obstacle: "stone", status: "ARRIVED", pickaxeSlot: 36, bridgeSlot: 12 },
    { kind: "explore", obstacle: "nether_bricks", status: "STOPPED", pickaxeSlot: 36, bridgeSlot: 12 },
    { kind: "travel", obstacle: "stone", status: "ARRIVED", pickaxeSlot: 12, bridgeSlot: 36 },
    { kind: "explore", obstacle: "nether_bricks", status: "STOPPED", pickaxeSlot: 12, bridgeSlot: 36 },
    { kind: "travel", obstacle: "stone", status: "ARRIVED", pickaxeSlot: 12, bridgeSlot: 37 },
  ] as const) {
    await t.test(`${row.kind}, pickaxe in slot ${row.pickaxeSlot}, bridge in slot ${row.bridgeSlot}`, async (t) => {
      const blocks = [];
      const bridgeBetweenDigs = row.bridgeSlot === 37;
      const bridgeX = bridgeBetweenDigs ? 2 : 1;
      const footObstacleX = bridgeBetweenDigs ? 1 : 2;
      const headObstacleX = row.kind === "travel" && row.pickaxeSlot === 12 ? 3 : 2;
      for (let x = -2; x <= 6; x++) {
        for (let z = -2; z <= 2; z++) {
          for (let y = 59; y <= 67; y++) {
            const name = y < 63 ? "air"
              : z !== 0 || y >= 66 || x < 0 || x > 4 ? "bedrock"
              : y === 63 ? x === bridgeX ? "air" : "stone"
              : x === (y === 65 ? headObstacleX : footObstacleX) ? row.obstacle : "air";
            blocks.push(block(name, { x, y, z }));
          }
        }
      }
      const transport = createActionTransport({ blocks, items: [
        { name: "diamond_pickaxe", count: 1, slot: row.pickaxeSlot },
        { name: "cobblestone", count: 4, slot: row.bridgeSlot },
        ...(bridgeBetweenDigs ? [{ name: "torch", count: 1, slot: 36 }]
          : row.pickaxeSlot === 12 ? [{ name: "diamond_pickaxe", count: 1, slot: 13 }] : []),
      ] });
      const adapter = createActionAdapter(transport, { worldIdentity: ADAPTER_WORLD_IDENTITY, worldGeneration: GENERATION });
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const [pickaxe, cobblestone] = bot.items;
      bot.inventory.slots[row.pickaxeSlot] = pickaxe;
      bot.inventory.slots[row.bridgeSlot] = cobblestone;
      if (bridgeBetweenDigs) bot.inventory.slots[36] = bot.items[2];
      bot.heldItem = bot.inventory.slots[36];
      bot.afterEquip = () => {
        // Mineflayer moves backpack equipment to the selected hotbar slot.
        const held = bot.heldItem;
        const previous = bot.inventory.slots[36];
        if (held?.slot !== 12 || previous == null) return;
        previous.slot = 12;
        held.slot = 36;
        bot.inventory.slots[12] = previous;
        bot.inventory.slots[36] = held;
      };
      const snapshot = adapter.captureSnapshot();
      const harness = await createSpatialHarness({ sourceEpoch: snapshot.sourceEpoch });
      t.after(() => harness.dispose());
      await harness.memory.initialize();
      const seeded = await harness.memory.ingestSnapshot({
        ...snapshot,
        observations: blocks.map(cell => blockStateObservation(cell.position, cell.name, {}, { observedAt: snapshot.capturedAt })),
      });
      assert.ok(seeded.ok);
      const navigation = createMinecraftNavigation({ body: adapter, spatial: harness.memory });
      const request = {
        delegationId: `bridge-then-dig-${row.kind}`,
        allowedModes: ["walk"] as const,
        editAuthorization: {
          dig: true, place: true, bridgeItems: ["cobblestone"], maxEdits: 6,
          ...(row.pickaxeSlot === 12 ? { tool: { item: "diamond_pickaxe", inventorySlot: 12 } } : {}),
        },
      };
      const result = row.kind === "travel"
        ? await navigation.travelTo({
          ...request, target: { kind: "cell", position: { x: 4, y: 64, z: 0 } }, arrival: { kind: "exact" },
        })
        : await navigation.exploreToward({
          ...request, direction: "E", distance: 3, maxLateral: 0.5,
        });
      assert.equal(bot.getBlock({ x: bridgeX, y: 63, z: 0 })?.name, "cobblestone", result.summary);
      assert.equal(cobblestone.count, 3);
      assert.equal(result.status, row.status, `${result.summary} ${result.diagnostics.join(" ")}`);
      if (row.kind === "explore") assert.equal(result.stopReason, "distance_met", result.summary);
      const edits = result.actions.filter(a => a.actionType === "place_cell" || a.actionType === "mine_cell");
      assert.deepEqual(edits.map(a => [a.actionType, a.status]), bridgeBetweenDigs ? [
        ["mine_cell", "completed"], ["place_cell", "completed"], ["mine_cell", "completed"],
      ] : [
        ["place_cell", "completed"], ["mine_cell", "completed"], ["mine_cell", "completed"],
      ]);
      assert.equal(bot.heldItem, pickaxe);
      assert.equal(bot.inventory.slots[12], bridgeBetweenDigs ? bot.items[2] : cobblestone);
      assert.equal(bot.getBlock({ x: footObstacleX, y: 64, z: 0 })?.name, "air");
      assert.equal(bot.getBlock({ x: headObstacleX, y: 65, z: 0 })?.name, "air");
    });
  }
});

async function setup(
  options: {
    readonly world?: Parameters<typeof flatWorldObservations>[0];
    readonly extra?: ReturnType<typeof blockStateObservation>[];
    readonly body?: FakeBodyOptions;
  } = {}
): Promise<{
  readonly harness: NavigationHarness;
  readonly body: ReturnType<typeof createFakeBody>;
  readonly navigation: ReturnType<typeof createMinecraftNavigation>;
}> {
  const harness = await createNavigationHarness();
  await harness.observe(flatWorldObservations(options.world ?? FLAT));
  if (options.extra !== undefined) await harness.observe(options.extra);
  const body = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    ...options.body,
  });
  const navigation = createMinecraftNavigation({
    body,
    spatial: harness.memory,
    now: () => NAVIGATION_NOW,
  });
  return { harness, body, navigation };
}

test("travel_to reports ARRIVED only from a measured stance", async () => {
  const { harness, body, navigation } = await setup();
  try {
    const result = await navigation.travelTo({
      delegationId: "travel-1",
      target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.equal(result.stopReason, "arrived");
    assert.ok(result.lastMeasure?.onGround);
    assert.ok(Math.abs((result.lastPosition?.x ?? 0) - 4.5) < 0.01);
    assert.ok(result.segments.length >= 1);
    assert.ok(result.actions.length >= 1);
    assert.ok(result.evidence.captureIds.length > 0);
    assert.equal(result.continuation?.eligible, false);
    assert.equal(body.calls.walkWaypoints >= 1, true);
    assert.equal(Object.isFrozen(result), true);
  } finally {
    await harness.dispose();
  }
});

test("travel_to gives resident section reads more room than section preparation", async (t) => {
  for (const row of [
    { name: "default section budget", budget: undefined, maxSections: 256, maxPrepareSections: 96 },
    { name: "smaller caller section budget", budget: { maxSections: 6 }, maxSections: 6, maxPrepareSections: 6 },
  ]) {
    await t.test(row.name, async (t) => {
      const { harness, body } = await setup();
      t.after(() => harness.dispose());
      const requests: { maxSections?: number; maxPrepareSections?: number }[] = [];
      const navigation = createMinecraftNavigation({
        body,
        spatial: {
          ...harness.memory,
          searchRouteCandidate(request) {
            requests.push({
              maxSections: request.budget?.maxSections,
              maxPrepareSections: request.budget?.maxPrepareSections,
            });
            return harness.memory.searchRouteCandidate(request);
          },
        },
        now: () => NAVIGATION_NOW,
      });
      await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
        ...(row.budget === undefined ? {} : { budget: row.budget }),
      });
      assert.ok(requests.length > 0);
      for (const request of requests) {
        assert.deepEqual(request, {
          maxSections: row.maxSections,
          maxPrepareSections: row.maxPrepareSections,
        });
      }
    });
  }
});

test("navigation bounds route searches by the delegated descent", async (t) => {
  for (const row of [
    { name: "climbing travel", startY: 57, targetY: 64, minY: 55 },
    { name: "descending travel inside shaft localBox (dy=-14)", startY: 64, targetY: 50, minY: 44 },
    { name: "deep descending travel beyond shaft localBox (dy=-70)", startY: 64, targetY: -6, minY: undefined },
    { name: "exploration", startY: 57, maxDescent: 3, minY: 54 },
  ]) {
    await t.test(row.name, async () => {
      const { harness, body } = await setup({
        world: { ...FLAT, floorY: row.startY - 1, airTop: row.startY + 3 },
        body: {
          position: { x: 0.5, y: row.startY, z: 0.5 }, grounded: true,
          solid: (x, y) => y === (x === 3 && row.targetY !== undefined ? row.targetY : row.startY) - 1,
        },
      });
      try {
        const limits: (number | undefined)[] = [];
        const navigation = createMinecraftNavigation({
          body,
          spatial: {
            ...harness.memory,
            searchRouteCandidate(request) {
              limits.push(request.minY);
              return harness.memory.searchRouteCandidate(request);
            },
          },
          now: () => NAVIGATION_NOW,
        });
        if (row.targetY === undefined) {
          const result = await navigation.exploreToward({
            delegationId: row.name,
            direction: "E",
            distance: 6,
            maxDescent: row.maxDescent,
            maxLateral: 1,
          });
          assert.ok(limits.length > 0, result.summary);
        } else {
          await navigation.travelTo({
            delegationId: row.name,
            target: { kind: "feet", position: { x: 3.5, y: row.targetY, z: 0.5 } },
          });
        }
        assert.ok(limits.length > 0);
        for (const limit of limits) assert.equal(limit, row.minY);
      } finally {
        await harness.dispose();
      }
    });
  }
});

test("exploreToward applies the delegated Y-axis limits on observed stairs", async (t) => {
  const cases = [
    {
      name: "default descent cap",
      rise: -1,
      request: {},
      status: "BLOCKED",
      reason: "descent_limit",
      maxDescent: 8,
      maxAscent: null,
      lastY: 56,
      hint: /descend=true/,
    },
    {
      name: "unrestricted descent",
      rise: -1,
      request: { descend: true },
      status: "STOPPED",
      reason: "distance_met",
      maxDescent: null,
      maxAscent: null,
      lastY: 54,
    },
    {
      name: "explicit ascent cap",
      rise: 1,
      request: { maxAscent: 2 },
      status: "BLOCKED",
      reason: "ascent_limit",
      maxDescent: 8,
      maxAscent: 2,
      lastY: 66,
      hint: /maxAscent=2/,
    },
    {
      name: "unrestricted ascent",
      rise: 1,
      request: {},
      status: "STOPPED",
      reason: "distance_met",
      maxDescent: 8,
      maxAscent: null,
      lastY: 74,
    },
  ];
  for (const row of cases) {
    await t.test(row.name, async () => {
      const harness = await createNavigationHarness();
      try {
        const solid = (x: number, y: number) => y < 64 + row.rise * Math.min(10, Math.max(0, x));
        const observations: ReturnType<typeof blockStateObservation>[] = [];
        for (let x = -2; x <= 14; x += 1) {
          for (let z = -2; z <= 2; z += 1) {
            for (let y = 51; y <= 77; y += 1) {
              observations.push(blockStateObservation({ x, y, z }, solid(x, y) ? "stone" : "air"));
            }
          }
        }
        await harness.observe(observations);
        const navigation = createMinecraftNavigation({
          body: createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 }, solid }),
          spatial: harness.memory,
          now: () => NAVIGATION_NOW,
        });
        const result = await navigation.exploreToward({
          delegationId: row.name,
          direction: "E",
          distance: 11,
          maxLateral: 0,
          allowedModes: ["walk", "step", "drop"],
          ...row.request,
        });
        assert.equal(result.status, row.status, result.summary);
        assert.equal(result.stopReason, row.reason, result.summary);
        if (row.hint !== undefined) assert.match(result.summary, row.hint);
        assert.equal(result.maxDescent, row.maxDescent, result.summary);
        assert.equal(result.maxAscent, row.maxAscent, result.summary);
        assert.equal(result.lastPosition?.y, row.lastY, result.summary);
      } finally {
        await harness.dispose();
      }
    });
  }
});

test("exploreToward reports elevation rejections at an unknown side frontier", async (t) => {
  for (const row of [
    {
      name: "default descent cap",
      rise: -1,
      limits: {},
      lastY: 56,
      note: "downward routes exceeded maxDescent=8 (pass descend=true without maxDescent for unrestricted descent, or pass a higher maxDescent alone in a new delegation)",
    },
    {
      name: "explicit ascent cap",
      rise: 1,
      limits: { maxAscent: 2 },
      lastY: 66,
      note: "upward routes exceeded maxAscent=2 (omit maxAscent or pass higher maxAscent in a new delegation)",
    },
  ]) {
    await t.test(row.name, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      const solid = (x: number, y: number) => y < 64 + row.rise * Math.min(10, Math.max(0, x));
      const observations: ReturnType<typeof blockStateObservation>[] = [];
      for (let x = -2; x <= 14; x += 1) {
        // The eastbound stairs are known. The south side is unobserved.
        for (let z = -2; z <= 0; z += 1) {
          for (let y = 51; y <= 77; y += 1) {
            observations.push(blockStateObservation({ x, y, z }, solid(x, y) ? "stone" : "air"));
          }
        }
      }
      await harness.observe(observations);
      const request = {
        direction: "E",
        distance: 11,
        maxLateral: 1,
        allowedModes: ["walk", "step", "drop"],
        unknownFrontierPolicy: "stop",
      } as const;
      const explore = (delegationId: string, limits: { descend?: boolean; maxAscent?: number }) =>
        createMinecraftNavigation({
          body: createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 }, solid, ignoreSampleCells: true }),
          spatial: harness.memory,
          now: () => NAVIGATION_NOW,
        }).exploreToward({ delegationId, ...request, ...limits });

      const limited = await explore(row.name, row.limits);
      assert.equal(limited.evidence.spatialSearchRuns.at(-1)?.status, "INSUFFICIENT_EVIDENCE", limited.summary);
      assert.equal(limited.status, "INSUFFICIENT_EVIDENCE", limited.summary);
      assert.equal(limited.stopReason, "unknown_boundary", limited.summary);
      assert.equal(limited.lastPosition?.y, row.lastY, limited.summary);

      if (row.rise === -1) {
        const unrestricted = await explore("descend freely", { descend: true });
        assert.equal(unrestricted.status, "STOPPED", unrestricted.summary);
        assert.equal(unrestricted.stopReason, "distance_met", unrestricted.summary);
        assert.equal(unrestricted.lastPosition?.y, 54, unrestricted.summary);
      }

      assert.ok(limited.summary.includes(row.note), limited.summary);
      assert.ok(limited.diagnostics.includes(row.note), limited.diagnostics.join("\n"));
    });
  }
});

test("climbing travel skips a downward dead-end prefix and blocked drop edits", async () => {
  const from = { x: 0.5, y: 57, z: 0.5 };
  const drop = { x: 1.5, y: 56, z: 0.5 };
  const endpoint = { x: 2.5, y: 53, z: 0.5 };
  const { harness, body } = await setup({
    world: { ...FLAT, floorY: 56, airTop: 60 },
    body: { position: from, grounded: true },
  });
  try {
    const mined: number[] = [];
    let dropVerifications = 0;
    const navigation = createMinecraftNavigation({
      body: {
        ...body,
        readBlocks(positions) {
          return {
            ...body.readEnvironmentIdentity(),
            onlineState: "online",
            capturedAt: NAVIGATION_NOW,
            facts: positions.map((position) => ({
              position,
              status: "observed",
              block: position.x === 1 && position.y <= 56 ? "dirt" : "air",
              stateId: null,
              properties: null,
              origin: "local_sensor",
              method: "bot.blockAt",
              observedAt: NAVIGATION_NOW,
            })),
          };
        },
        actions: {
          ...body.actions,
          async mineCell(request) {
            mined.push(request.position.y);
            throw new Error("unexpected excavation during climbing");
          },
        },
      },
      spatial: {
        ...harness.memory,
        verifyRouteTransition(request) {
          if (request.kind === "drop") dropVerifications += 1;
          return harness.memory.verifyRouteTransition(request);
        },
        async searchRouteCandidate(request) {
          const result = await harness.memory.searchRouteCandidate(request);
          return {
            ...result,
            status: "NO_PATH_IN_MEMORY",
            boundaries: [{ from, to: drop, kind: "drop", status: "BLOCKED", reason: "blocked" }],
            prefix: {
              points: [from, drop, endpoint],
              endpoint,
              transitions: [
                { kind: "drop", from, to: drop, cost: 1, hazards: [] },
                { kind: "drop", from: drop, to: endpoint, cost: 1, hazards: [] },
              ],
              distanceToTarget: 14,
              atTarget: false,
              atStart: false,
            },
          };
        },
      },
      now: () => NAVIGATION_NOW,
    });
    const result = await navigation.travelTo({
      delegationId: "climbing-over-pit",
      target: { kind: "feet", position: { x: 12.5, y: 64, z: 0.5 } },
      allowedModes: ["walk", "step", "drop"],
      editAuthorization: { dig: true, maxEdits: 4 },
    });
    assert.match(result.diagnostics.join("\n"), /skipped downward partial prefix to y=53 while target y=64 >= current y=57/);
    assert.equal(dropVerifications, 0);
    assert.deepEqual(mined, []);
    assert.equal(body.calls.walkWaypoints + body.calls.moveStep + body.calls.pressKeys, 0);
    assert.deepEqual(result.lastPosition, from);
  } finally {
    await harness.dispose();
  }
});

test("a long walk rolls verified windows without a boundary release", async () => {
  const { harness, body, navigation } = await setup();
  try {
    const result = await navigation.travelTo({
      delegationId: "travel-rolling",
      target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.ok(
      body.calls.rolledWindows >= 1,
      "the coordinator supplied a next verified window"
    );
    assert.equal(
      body.calls.walkWaypoints,
      2,
      "two rolling actions cover twenty cells"
    );
    assert.ok(
      result.budget.used.distance >= 19,
      `distance is charged across rolled windows: ${result.budget.used.distance}`
    );
    assert.ok(Math.abs((result.lastPosition?.x ?? 0) - 20.5) < 0.01);
  } finally {
    await harness.dispose();
  }
});

test("travel_to validates waypoints from the settled feet before dispatch", async (t) => {
  const target = { kind: "cell", position: { x: 4, y: 64, z: 0 } } as const;
  for (const row of [
    {
      name: "landed 0.02 from the first waypoint", target, settledX: 1.52, settledY: 64,
      first: [2.5], searches: [[0.5, 64]],
    },
    {
      name: "landed 2.15 from the first waypoint", target, settledX: -0.65, settledY: 64,
      first: [0.35], searches: [[0.5, 64], [-0.65, 64]],
    },
    {
      name: "landed exactly two blocks from the first waypoint", target, settledX: -0.5, settledY: 64,
      first: [1.5], searches: [[0.5, 64]],
    },
    {
      name: "landed below the first waypoint", target, settledX: 1.52, settledY: 60,
      first: [2.52], searches: [[0.5, 64], [1.52, 60]],
    },
    {
      name: "landed at the only exact alignment waypoint",
      target: { kind: "feet" as const, position: { x: 1.3, y: 64, z: 0.5 } },
      settledY: 64, settledX: 1.29, first: [], searches: [],
    },
  ]) {
    await t.test(row.name, async (t) => {
      const { harness } = await setup();
      t.after(() => harness.dispose());
      if (row.settledY === 60) {
        await harness.observe(flatWorldObservations({ ...FLAT, floorY: 59, airTop: 62 }));
      }
      const transport = createActionTransport();
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.moveSpeed = 0.2;
      const solid = (_x: number, y: number) => y === 63 || y === 59;
      bot.blockAt = (position) => block(solid(position.x, position.y) ? "stone" : "air", position);
      let landed = false;
      let verified = false;
      const body = createFakeBody({ solid, get grounded() { return landed; } });
      const searchStarts: number[][] = [];
      const firstWaypoints: number[] = [];
      const navigation = createMinecraftNavigation({
        body: {
          ...body,
          captureSnapshot(options) {
            if (verified && !landed) {
              bot.setPosition(row.settledX, row.settledY, 0.5);
              landed = true;
            }
            body.setPosition(bot.getPosition());
            return body.captureSnapshot(options);
          },
          actions: {
            ...body.actions,
            walkWaypoints(request) {
              firstWaypoints.push(request.waypoints[0]!.x);
              return adapter.actions.walkWaypoints(request);
            },
          },
        },
        spatial: {
          ...harness.memory,
          searchRouteCandidate(request) {
            searchStarts.push([request.body.feet.x, request.body.feet.y]);
            return harness.memory.searchRouteCandidate(request);
          },
          verifyRouteTransition(request) {
            verified = true;
            return harness.memory.verifyRouteTransition(request);
          },
        },
        now: () => NAVIGATION_NOW,
      });
      const result = await navigation.travelTo({
        delegationId: row.name,
        target: row.target,
        arrival: row.settledY === 60
          ? { kind: "near", radius: 1, metric: "horizontal" }
          : { kind: "exact" },
        budget: { maxReplans: 1, maxActions: 1 },
      });
      assert.equal(result.status, "ARRIVED", result.summary);
      assert.deepEqual(firstWaypoints, row.first);
      assert.deepEqual(searchStarts, row.searches);
      assert.equal(result.actions.some((action) => action.stopReason === "invalid_input"), false);
      assert.equal(result.budget.used.replans, row.searches.length === 2 ? 1 : 0);
      assert.equal(result.segments.length, row.first.length);
      if (row.first.length === 0) {
        assert.equal(result.budget.used.distance, 0);
        assert.match(result.diagnostics.join("\n"), /already reached/);
      } else {
        assert.deepEqual(result.segments[0]?.from, { x: row.settledX, y: row.settledY, z: 0.5 });
      }
    });
  }
});

test("travel_to bounds stale walk replans and honors cancellation before dispatch", async (t) => {
  for (const row of [
    { name: "a second stale window stops", maxSearchRuns: 4, cancelAt: 0,
      searches: 2, landings: 2, status: "BLOCKED", reason: "stale_walk_window" },
    { name: "the search budget is exhausted", maxSearchRuns: 1, cancelAt: 0,
      searches: 1, landings: 1, status: "BUDGET_EXHAUSTED", reason: "maxSearchRuns" },
    { name: "the last replan returns an invalidated candidate", maxSearchRuns: 4, cancelAt: 0, invalidateRetry: true,
      searches: 2, landings: 1, status: "BUDGET_EXHAUSTED", reason: "maxReplans" },
    { name: "cancelled while the retry settles", maxSearchRuns: 4, cancelAt: 2,
      searches: 2, landings: 2, status: "CANCELLED", reason: "cancelled" },
  ]) {
    await t.test(row.name, async (t) => {
      const { harness, body } = await setup();
      t.after(() => harness.dispose());
      const controller = new AbortController();
      let searches = 0;
      let landings = 0;
      let driftPending = false;
      const navigation = createMinecraftNavigation({
        body: {
          ...body,
          captureSnapshot(options) {
            if (driftPending) {
              driftPending = false;
              body.setPosition({ ...body.position, x: body.position.x - 1.15 });
              landings += 1;
              if (landings === row.cancelAt) controller.abort();
            }
            return body.captureSnapshot(options);
          },
        },
        spatial: {
          ...harness.memory,
          async searchRouteCandidate(request) {
            searches += 1;
            const candidate = await harness.memory.searchRouteCandidate(request);
            return row.invalidateRetry && searches === 2 ? { ...candidate, status: "INVALIDATED" } : candidate;
          },
          verifyRouteTransition(request) {
            driftPending = true;
            return harness.memory.verifyRouteTransition(request);
          },
        },
        now: () => NAVIGATION_NOW,
      });
      const result = await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "cell", position: { x: 4, y: 64, z: 0 } },
        budget: { maxReplans: 1, maxSearchRuns: row.maxSearchRuns },
        signal: controller.signal,
      });
      assert.equal(result.status, row.status, result.summary);
      assert.equal(result.stopReason, row.reason);
      assert.equal(searches, row.searches);
      assert.equal(landings, row.landings);
      assert.equal(result.budget.used.replans, row.searches - 1);
      assert.equal(body.calls.walkWaypoints, 0);
      assert.deepEqual(result.segments, []);
    });
  }
});

test("rolling windows respect the remaining distance from the settled stance", async (t) => {
  for (const row of [
    { name: "longer first leg", x: -0.4, first: 1.5, end: 11.5, walked: 11.9 },
    { name: "first waypoint already reached", x: 1.52, first: 2.5, end: 13.5, walked: 11.98 },
  ]) {
    await t.test(row.name, async (t) => {
      const { harness, body } = await setup();
      t.after(() => harness.dispose());
      let drifted = false;
      const checkedFromLanding: number[] = [];
      const navigation = createMinecraftNavigation({
        body,
        spatial: {
          ...harness.memory,
          verifyRouteTransition(request) {
            if (request.from.x === row.x) checkedFromLanding.push(request.to.x);
            if (!drifted) {
              body.setPosition({ ...body.position, x: row.x });
              drifted = true;
            }
            return harness.memory.verifyRouteTransition(request);
          },
        },
        now: () => NAVIGATION_NOW,
      });
      const result = await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "cell", position: { x: 20, y: 64, z: 0 } },
        budget: { maxDistance: 12 },
      });
      assert.equal(result.stopReason, "maxDistance", result.summary);
      assert.equal(body.calls.rolledWindows, 1);
      assert.equal(result.lastPosition?.x, row.end);
      assert.equal(result.budget.used.distance, row.walked);
      assert.deepEqual(checkedFromLanding, [row.first]);
    });
  }
});

test("rolling windows stop before an invalid extension and replan from the reached endpoint", async (t) => {
  for (const [label, dx] of [["short leg", 0.02], ["long leg", 2.15]] as const) {
    await t.test(label, async (t) => {
      const { harness, body } = await setup();
      t.after(() => harness.dispose());
      const starts: number[] = [];
      const navigation = createMinecraftNavigation({
        body,
        spatial: {
          ...harness.memory,
          async searchRouteCandidate(request) {
            starts.push(request.body.feet.x);
            const route = await harness.memory.searchRouteCandidate(request);
            if (starts.length > 1) return route;
            const next = route.transitions[8]!;
            return { ...route, transitions: [
              ...route.transitions.slice(0, 8),
              { ...next, to: { ...next.to, x: next.from.x + dx } },
            ] };
          },
        },
        now: () => NAVIGATION_NOW,
      });
      const result = await navigation.travelTo({
        delegationId: label,
        target: { kind: "cell", position: { x: 10, y: 64, z: 0 } },
      });
      assert.equal(result.status, "ARRIVED", result.summary);
      assert.equal(body.calls.windowProviders, 1);
      assert.equal(body.calls.rolledWindows, 0);
      assert.deepEqual(starts, [0.5, 8.5]);
      assert.equal(result.budget.used.replans, 1);
    });
  }
});

test("rolling survives a re-anchored measured stance", async () => {
  const { harness, body, navigation } = await setup({
    body: { walkEndOffset: 0.1 },
  });
  try {
    const result = await navigation.travelTo({
      delegationId: "travel-rolling-offset",
      target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.ok(body.calls.rolledWindows >= 1);
    assert.equal(body.calls.walkWaypoints, 2);
  } finally {
    await harness.dispose();
  }
});

test("a vertical target is never reported as ARRIVED", async () => {
  const { harness, navigation } = await setup();
  try {
    const result = await navigation.travelTo({
      delegationId: "travel-vertical",
      target: { kind: "cell", position: { x: 4, y: 65, z: 0 } },
      arrival: { kind: "exact" },
    });
    assert.notEqual(result.status, "ARRIVED", result.summary);
    assert.notEqual(result.stopReason, "arrived");
    assert.equal(
      result.lastPosition === null ||
        Math.abs(result.lastPosition.y - 65) > 0.01 ||
        result.status === "INSUFFICIENT_EVIDENCE" ||
        result.status === "BLOCKED",
      true
    );
  } finally {
    await harness.dispose();
  }
});

test("unobserved terrain returns insufficient evidence and no segment", async () => {
  const harness = await createNavigationHarness();
  try {
    const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
    const navigation = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    const result = await navigation.travelTo({
      delegationId: "travel-unknown",
      target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
    });
    assert.equal(result.status, "INSUFFICIENT_EVIDENCE", result.summary);
    assert.match(result.summary, /travel_to routes only within observed spatial memory.*explore_toward probes unobserved terrain along a bearing/);
    assert.doesNotMatch(result.summary, /\b(should|must|recommend)\b/i);
    assert.equal(result.segments.length, 0);
    assert.equal(result.actions.length, 0);
  } finally {
    await harness.dispose();
  }
});

test("a step transition is executed through B05 and measured before ARRIVED", async () => {
  const { harness, navigation, body } = await setup({
    body: {
      solid: (x, y, z) => y === 63 || (x === 2 && y === 64 && z === 0),
    },
    extra: [
      blockStateObservation({ x: 2, y: 64, z: 0 }, "stone", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
      blockStateObservation({ x: 2, y: 65, z: 0 }, "air", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
      blockStateObservation({ x: 2, y: 66, z: 0 }, "air", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
    ],
  });
  try {
    const result = await navigation.travelTo({
      delegationId: "travel-step",
      target: { kind: "feet", position: { x: 2.5, y: 65, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.ok(
      result.segments.some((segment) => segment.kind === "step"),
      JSON.stringify(result.segments.map((segment) => segment.kind))
    );
    assert.equal(body.calls.pressKeys >= 1, true);
  } finally {
    await harness.dispose();
  }
});

test("a fully observed diagonal route is searched once and walked in bounded windows", async () => {
  const { harness, navigation } = await setup({
    world: {
      minX: -4,
      maxX: 24,
      minZ: -4,
      maxZ: 24,
      floorY: 63,
      airTop: 67,
    },
  });
  try {
    const result = await navigation.travelTo({
      delegationId: "travel-diagonal-long",
      target: { kind: "feet", position: { x: 18.5, y: 64, z: 18.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.equal(result.budget.used.searchRuns, 1);
    assert.equal(result.evidence.spatialSearchRuns.length, 1);
    // Each verified window rolls into the next while the body walks, so two
    // actions cover the eighteen diagonal cells.
    assert.equal(result.segments.length, 2);
    for (const point of result.trace) {
      assert.ok(Math.abs(point.x - point.z) < 1e-6, JSON.stringify(point));
    }
  } finally {
    await harness.dispose();
  }
});

test("a local fractional exact target is aligned through the real spatial verify", async () => {
  const { harness, navigation, body } = await setup();
  try {
    const result = await navigation.travelTo({
      delegationId: "travel-fractional-alignment",
      target: { kind: "feet", position: { x: 0.8, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.equal(result.budget.used.searchRuns, 0);
    assert.equal(body.calls.walkWaypoints, 1);
    assert.ok(Math.abs((result.lastPosition?.x ?? 0) - 0.8) < 1e-6);
  } finally {
    await harness.dispose();
  }
});

test("the cumulative budget is not reset between segments", async () => {
  const { harness, navigation } = await setup();
  try {
    const result = await navigation.travelTo({
      delegationId: "travel-budget",
      target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
      budget: { maxSegments: 1 },
    });
    assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
    assert.equal(result.budget.used.segments, 1);
    assert.ok((result.lastPosition?.x ?? 0) > 1);
    assert.equal(result.continuation?.eligible, true);
    assert.equal(result.continuation?.used.segments, 1);
  } finally {
    await harness.dispose();
  }
});

test("a continuation extends the budget without resetting spent amounts", async () => {
  const { harness, navigation } = await setup();
  try {
    const target = { kind: "feet" as const, position: { x: 20.5, y: 64, z: 0.5 } };
    const first = await navigation.travelTo({
      delegationId: "travel-resume",
      target,
      budget: { maxSegments: 1 },
    });
    assert.equal(first.status, "BUDGET_EXHAUSTED", first.summary);
    const firstUsed = first.budget.used.segments;
    const second = await navigation.travelTo({
      delegationId: "travel-resume",
      target,
      continuation: {
        delegationId: "travel-resume",
        extendBudget: { maxSegments: 16 },
      },
    });
    assert.equal(second.status, "ARRIVED", second.summary);
    assert.ok(second.budget.used.segments > firstUsed);
    assert.ok(second.budget.used.segments >= 2);
  } finally {
    await harness.dispose();
  }
});

test("cancelling mid-segment keeps the real displacement and releases control", async () => {
  const { harness, navigation } = await setup({
    body: { slowMoveMs: 400, halfMoveThenWait: true },
  });
  try {
    const running = navigation.travelTo({
      delegationId: "travel-cancel",
      target: { kind: "feet", position: { x: 10.5, y: 64, z: 0.5 } },
    });
    setTimeout(() => navigation.cancel("test-cancel"), 60);
    const result = await running;
    assert.equal(result.status, "CANCELLED", result.summary);
    assert.ok((result.lastPosition?.x ?? 0) > 0.5);
    assert.equal(result.actions.length, 1);
    assert.equal(result.actions[0]?.controlState?.releaseConfirmed, true);
    assert.ok(
      (result.actions[0]?.waypointProgress?.reached ?? 0) > 0,
      JSON.stringify(result.actions[0]?.waypointProgress)
    );
    assert.equal(navigation.readDiagnostics().cancelledDelegations, 1);
  } finally {
    await harness.dispose();
  }
});

test("a second concurrent delegation is rejected as busy, never queued", async () => {
  const { harness, navigation } = await setup({
    body: { slowMoveMs: 200, halfMoveThenWait: true },
  });
  try {
    const first = navigation.travelTo({
      delegationId: "travel-busy-1",
      target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
    });
    const second = await navigation.travelTo({
      delegationId: "travel-busy-2",
      target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
    });
    assert.equal(second.status, "BUSY");
    assert.equal(second.segments.length, 0);
    await first;
    assert.equal(navigation.readDiagnostics().busyRejections, 1);
  } finally {
    await harness.dispose();
  }
});

test("explore_toward follows the caller bearing and stops on measured distance", async () => {
  const { harness, navigation } = await setup();
  try {
    const result = await navigation.exploreToward({
      delegationId: "explore-east",
      direction: "E",
      distance: 5,
      maxLateral: 1,
    });
    assert.equal(result.status, "STOPPED", result.summary);
    assert.equal(result.stopReason, "distance_met");
    assert.ok(result.progress.along >= 4.5);
    assert.ok(result.progress.lateral <= 0.05);
    assert.ok(result.trace.length >= 2);
    for (const point of result.trace) {
      assert.ok(Math.abs(point.z - 0.5) < 0.01, "the bearing was not changed");
    }
    assert.equal(result.segments[0]?.ingest?.ok, true);
    assert.ok((result.segments[0]?.ingest?.accepted ?? 0) > 0);
  } finally {
    await harness.dispose();
  }
});

test("explore_toward observes a searched boundary and keeps advancing", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(
      flatWorldObservations({
        minX: 0,
        maxX: 0,
        minZ: -1,
        maxZ: 1,
        floorY: 63,
        airTop: 67,
      })
    );
    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
    });
    const navigation = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    const result = await navigation.exploreToward({
      delegationId: "explore-boundary-observation",
      direction: "E",
      distance: 3,
      maxLateral: 0,
    });
    assert.equal(result.status, "STOPPED", result.summary);
    assert.equal(result.stopReason, "distance_met");
    assert.ok(result.progress.along >= 2.5, result.summary);
    assert.ok(
      body.calls.sampledCells >= 12,
      `the exploration did not re-read successive boundaries: ${body.calls.sampledCells}`
    );
    const observed = result.diagnostics.filter((line) =>
      line.startsWith("observed ")
    );
    assert.ok(observed.length >= 2, result.diagnostics.join("\n"));
    assert.match(
      observed[0]!,
      /^observed \d+ boundary cells \(.+\); changed=\d+(?:; accepted=\d+)?$/
    );
    assert.ok(
      result.evidence.spatialSearchRuns.length >= 3,
      `expected repeated searches after observation: ${result.evidence.spatialSearchRuns.length}`
    );
  } finally {
    await harness.dispose();
  }
});

test("explore_toward falls back when a boundary read yields no usable evidence", async () => {
  const cases = [
    {
      name: "unknown sample cells",
      body: { ignoreSampleCells: true },
      diagnostic: "frontier probe",
    },
    {
      name: "sample failure",
      body: { sampleCellsError: "fixture sample failure" },
      diagnostic: "boundary observation failed",
    },
  ] as const;
  for (const item of cases) {
    const harness = await createNavigationHarness();
    try {
      await harness.observe(
        flatWorldObservations({
          minX: 0,
          maxX: 0,
          minZ: -1,
          maxZ: 1,
          floorY: 63,
          airTop: 67,
        })
      );
      const body = createFakeBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        ...item.body,
      });
      const navigation = createMinecraftNavigation({
        body,
        spatial: harness.memory,
        now: () => NAVIGATION_NOW,
      });
      const result = await navigation.exploreToward({
        delegationId: `explore-boundary-${item.name}`,
        direction: "E",
        distance: 3,
        maxLateral: 0,
      });
      assert.equal(
        result.status,
        "INSUFFICIENT_EVIDENCE",
        `${item.name}: ${result.summary}`
      );
      assert.ok(body.calls.sampledCells > 0, `${item.name}: no sample requested`);
      assert.equal(
        result.evidence.spatialSearchRuns.length,
        1,
        `${item.name}: a no-change read triggered another search`
      );
      assert.ok(
        result.diagnostics.some((line) => line.includes(item.diagnostic)),
        `${item.name}: ${result.diagnostics.join("\n")}`
      );
      const probe = result.diagnostics.find((line) =>
        line.includes("frontier probe")
      );
      assert.ok(probe, `${item.name}: missing probe diagnostics`);
      assert.match(probe, /unknown=\d+/, item.name);
      assert.match(probe, /truncated=(true|false)/, item.name);
    } finally {
      await harness.dispose();
    }
  }
});

test("explore_toward stops at a wall without changing direction", async () => {
  const wall: ReturnType<typeof blockStateObservation>[] = [];
  for (let z = -4; z <= 4; z += 1) {
    for (let y = 64; y <= 65; y += 1) {
      wall.push(
        blockStateObservation({ x: 2, y, z }, "stone", {}, {
          observedAt: NAVIGATION_NOW + 1,
        })
      );
    }
  }
  const { harness, navigation } = await setup({ extra: wall });
  try {
    const result = await navigation.exploreToward({
      delegationId: "explore-wall",
      direction: "E",
      distance: 6,
      maxLateral: 0,
    });
    assert.notEqual(result.status, "EXPLORED", result.summary);
    assert.ok(
      result.status === "INSUFFICIENT_EVIDENCE" || result.status === "BLOCKED",
      result.status
    );
    assert.ok(result.progress.lateral <= 0.05);
    for (const point of result.trace) {
      assert.ok(Math.abs(point.z - 0.5) < 0.01);
      assert.ok(point.x <= 2.01);
    }
  } finally {
    await harness.dispose();
  }
});

test("until-visible requires a current-view entity and reports the sighting", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(flatWorldObservations(FLAT));
    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      visibleEntities: [
        {
          entityId: "7",
          type: "cow",
          distance: 6,
          position: { x: 6.5, y: 64, z: 0.5 },
        },
      ],
    });
    const navigation = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    const result = await navigation.exploreToward({
      delegationId: "explore-cow",
      direction: "E",
      distance: 10,
      maxLateral: 2,
      stop: { kind: "until-visible", target: "cow", maxDistance: 16 },
    });
    assert.equal(result.status, "EXPLORED", result.summary);
    assert.equal(result.stopReason, "until_visible");
    assert.equal(result.sighting?.entityId, "7");
    assert.equal(result.segments.length, 0);
  } finally {
    await harness.dispose();
  }
});

test("invalid edit authorization is rejected without physical effect", async () => {
  const { harness, navigation, body } = await setup();
  try {
    const result = await navigation.travelTo({
      delegationId: "travel-dig",
      target: { kind: "feet", position: { x: 2.5, y: 64, z: 0.5 } },
      editAuthorization: { dig: false, place: false },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    // The explicit non-false form is not expressible in the type; the runtime
    // check is exercised by the malformed-shape test below.
    const malformed = await navigation.travelTo({
      delegationId: "travel-bad",
      target: { kind: "feet", position: { x: 2.5, y: 64, z: 0.5 } },
      editAuthorization: { dig: true } as unknown as { dig: false },
    });
    assert.equal(malformed.status, "FAILED");
    assert.equal(malformed.stopReason, "invalid_request");
    assert.equal(body.calls.walkWaypoints, 1);
  } finally {
    await harness.dispose();
  }
});

test("fractional feet offset near cell boundary stops with insufficient evidence instead of maxReplans", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(
      flatWorldObservations({
        minX: -806,
        maxX: -804,
        minZ: -169,
        maxZ: -167,
        floorY: 89,
        airTop: 93,
      })
    );
    const feet = { x: -804.3, y: 90, z: -167.37246969451752 };
    const body = createFakeBody({
      position: feet,
      solid: (_x, y) => y === 89,
    });
    const navigation = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    const travel = await navigation.travelTo({
      delegationId: "op-approach-fractional",
      target: { kind: "feet", position: { x: -796.3, y: 89, z: -168.5 } },
      arrival: { kind: "near", radius: 2, metric: "horizontal" },
    });
    assert.equal(travel.status, "INSUFFICIENT_EVIDENCE", travel.summary);
    assert.equal(travel.stopReason, "insufficient_evidence", travel.summary);
    // Exact boundary contact (x=-803.3 + 0.3 = -803.0) stays within observed
    // x=-804, so travelTo advances one verified segment and stops cleanly at
    // the unobserved x=-803 frontier instead of burning maxReplans.
    assert.equal(travel.segments.length, 1, travel.summary);
    assert.equal(travel.budget.used.replans, 1, travel.summary);

    const explore = await navigation.exploreToward({
      delegationId: "op-explore-fractional",
      direction: "E",
      distance: 4,
      maxLateral: 1,
    });
    assert.equal(explore.status, "STOPPED", explore.summary);
    assert.equal(explore.stopReason, "distance_met");
    assert.ok(explore.progress.along >= 3.5, explore.summary);
    assert.ok(
      explore.budget.used.replans <= explore.segments.length,
      explore.summary
    );
  } finally {
    await harness.dispose();
  }
});

test("travelTo refreshes stale observed boundary cells without exploring unknown terrain", async () => {
  const harness = await createNavigationHarness();
  let reopened: ReturnType<typeof createMinecraftSpatialMemory> | undefined;
  try {
    // Seed a 3-block floor in an earlier session, checkpoint, and reopen under
    // a new session id so restored cells are honestly marked STALE until
    // re-observed live.
    const priorAt = NAVIGATION_NOW - 10_000;
    await harness.observe(
      flatWorldObservations({
        minX: 0,
        maxX: 2,
        minZ: -1,
        maxZ: 1,
        floorY: 63,
        airTop: 66,
      }).map((item) => Object.freeze({ ...item, observedAt: priorAt }))
    );
    await harness.memory.checkpoint();
    await harness.memory.close();

    reopened = createMinecraftSpatialMemory({
      ...harness.config,
      sessionId: "session-reopened-refresh-stale",
      staleRestoredEvidence: true,
    });
    await reopened.initialize();

    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (x, y) => x >= 0 && x <= 2 && y === 63,
    });
    const navigation = createMinecraftNavigation({
      body,
      spatial: reopened,
      now: () => NAVIGATION_NOW,
    });

    const refreshed = await navigation.travelTo({
      delegationId: "travel-refresh-stale",
      target: { kind: "feet", position: { x: 1.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(refreshed.status, "ARRIVED", refreshed.summary);
    assert.ok(body.calls.sampledCells > 0, "expected stale boundary re-read");
    assert.equal(refreshed.segments.length, 1, refreshed.summary);

    // Beyond x=2 is genuinely unobserved (UNKNOWN); travelTo refreshes only the
    // remaining stale x=2 column, then stops at the unknown frontier. The
    // delegated target is beyond the local standing-volume check.
    const unknownTarget = await navigation.travelTo({
      delegationId: "travel-never-explores-unknown",
      target: { kind: "feet", position: { x: 40.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(unknownTarget.status, "INSUFFICIENT_EVIDENCE", unknownTarget.summary);
    assert.match(unknownTarget.summary, /detail=/, unknownTarget.summary);

    // Repeating from the now-fresh x=2.5 frontier toward the same target must
    // perform zero boundary samples.
    const sampledAtUnknownFrontier = body.calls.sampledCells;
    const repeatedAtUnknown = await navigation.travelTo({
      delegationId: "travel-unknown-frontier-no-probe",
      target: { kind: "feet", position: { x: 40.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(
      repeatedAtUnknown.status,
      "INSUFFICIENT_EVIDENCE",
      repeatedAtUnknown.summary
    );
    assert.equal(
      body.calls.sampledCells,
      sampledAtUnknownFrontier,
      "travelTo must not probe unobserved UNKNOWN cells"
    );
  } finally {
    await reopened?.close().catch(() => undefined);
    await harness.dispose();
  }
});

test("travelTo selects a STALE boundary ahead of UNKNOWN boundaries and samples only stale cells", async () => {
  const harness = await createNavigationHarness();
  let reopened: ReturnType<typeof createMinecraftSpatialMemory> | undefined;
  try {
    // Only (0,63..66,0) and (1,63..66,0) are observed in an earlier session
    // (restored as STALE); (2,*,0) and side columns z=+-1 are UNKNOWN.
    const priorAt = NAVIGATION_NOW - 10_000;
    await harness.observe(
      flatWorldObservations({
        minX: 0,
        maxX: 1,
        minZ: 0,
        maxZ: 0,
        floorY: 63,
        airTop: 66,
      }).map((item) => Object.freeze({ ...item, observedAt: priorAt }))
    );
    await harness.memory.checkpoint();
    await harness.memory.close();

    reopened = createMinecraftSpatialMemory({
      ...harness.config,
      sessionId: "session-reopened-stale-priority",
      staleRestoredEvidence: true,
    });
    await reopened.initialize();

    const sampledCoords: { x: number; y: number; z: number }[] = [];
    const base = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (_x, y) => y === 63,
    });
    const body = {
      ...base,
      captureSnapshot: (
        options?: Parameters<typeof base.captureSnapshot>[0]
      ) => {
        if (options?.sampleCells !== undefined) {
          sampledCoords.push(...options.sampleCells);
        }
        return base.captureSnapshot(options);
      },
    };
    const navigation = createMinecraftNavigation({
      body,
      spatial: reopened,
      now: () => NAVIGATION_NOW,
    });

    const result = await navigation.travelTo({
      delegationId: "travel-stale-only-cells",
      target: { kind: "feet", position: { x: 1.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.ok(sampledCoords.length > 0, "expected stale boundary sampling");
    for (const cell of sampledCoords) {
      assert.ok(
        cell.x >= 0 && cell.x <= 1 && cell.z === 0,
        `travelTo must not sample unobserved side/beyond cell (${cell.x},${cell.y},${cell.z})`
      );
    }
  } finally {
    await reopened?.close().catch(() => undefined);
    await harness.dispose();
  }
});

test("exploreToward reports BLOCKED unsupported_route instead of unknown_boundary when drop is disallowed", async () => {
  const harness = await createNavigationHarness();
  try {
    // Player stands on a 1-block high ledge at (0,64,0); east is blocked by a
    // 2-block wall at x=1, while N/S/W drop 1 block to y=63 so BLOCKED and
    // UNSUPPORTED boundaries coexist (matching the real-world ledge layout).
    const observations = [
      ...flatWorldObservations({
        minX: -2,
        maxX: 2,
        minZ: -2,
        maxZ: 2,
        floorY: 62,
        airTop: 66,
      }),
      blockStateObservation({ x: 0, y: 63, z: 0 }, "stone", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
      blockStateObservation({ x: 1, y: 63, z: 0 }, "stone", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
      blockStateObservation({ x: 1, y: 64, z: 0 }, "stone", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
      blockStateObservation({ x: 1, y: 65, z: 0 }, "stone", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
    ];
    await harness.observe(observations);

    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (x, y, z) =>
        y === 62 ||
        (x === 0 && y === 63 && z === 0) ||
        (x === 1 && y >= 63 && y <= 65 && z === 0),
    });
    const navigation = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW + 1,
    });

    const withoutDrop = await navigation.exploreToward({
      delegationId: "explore-no-drop-ledge",
      direction: "W",
      distance: 4,
      maxLateral: 2,
      allowedModes: ["walk", "step", "jump"],
      unknownFrontierPolicy: "probe",
    });
    assert.equal(withoutDrop.status, "BLOCKED", withoutDrop.summary);
    assert.equal(withoutDrop.stopReason, "unsupported_route", withoutDrop.summary);
    assert.doesNotMatch(withoutDrop.summary, /editAuthorization/);
    assert.match(
      withoutDrop.summary,
      /detail=UNSUPPORTED:.*drop is outside the requested movement kinds/i,
      withoutDrop.summary
    );

    const withDrop = await navigation.exploreToward({
      delegationId: "explore-with-drop-ledge",
      direction: "W",
      distance: 2,
      maxLateral: 1,
      allowedModes: ["walk", "step", "drop", "jump"],
      unknownFrontierPolicy: "probe",
    });
    assert.equal(withDrop.status, "STOPPED", withDrop.summary);
    assert.equal(withDrop.stopReason, "distance_met", withDrop.summary);
    assert.doesNotMatch(
      withDrop.summary,
      /; detail=/,
      `normal distance_met stop must not leak an earlier detail: ${withDrop.summary}`
    );
    assert.ok(withDrop.progress.along >= 1.5, withDrop.summary);
  } finally {
    await harness.dispose();
  }
});

test("navigation non-success summaries include actionable budget or boundary detail", async () => {
  const { harness, navigation } = await setup();
  try {
    const budgetStop = await navigation.travelTo({
      delegationId: "travel-budget-detail",
      target: { kind: "feet", position: { x: 6.5, y: 64, z: 0.5 } },
      budget: { maxDistance: 0.5 },
    });
    assert.equal(budgetStop.status, "BUDGET_EXHAUSTED", budgetStop.summary);
    assert.equal(budgetStop.stopReason, "maxDistance");
    assert.match(budgetStop.summary, /detail=.*distance=/, budgetStop.summary);
  } finally {
    await harness.dispose();
  }
});

test("14-block exploreToward completes within the 16384 surfaceReads budget across cold-start, observed-behind, production-snapshot, and hilly terrain", async () => {
  const cases = [
    {
      name: "observed behind with unobserved frontier ahead (fractional feet + jump)",
      seed: () =>
        flatWorldObservations({
          minX: -16,
          maxX: 2,
          minZ: -8,
          maxZ: 8,
          floorY: 63,
          airTop: 67,
        }),
      solid: (_x: number, y: number) => y === 63,
      allowedModes: ["walk", "step", "drop", "jump"] as const,
      expectedY: 64,
      useProductionSnapshot: false,
      maxExpectedSurfaceReads: 14_000,
    },
    {
      name: "observed behind with production captureMinecraftSnapshot (navigationSampleRadius=1)",
      seed: () =>
        flatWorldObservations({
          minX: -16,
          maxX: 2,
          minZ: -8,
          maxZ: 8,
          floorY: 63,
          airTop: 67,
        }),
      solid: (_x: number, y: number) => y === 63,
      allowedModes: ["walk", "step", "drop", "jump"] as const,
      expectedY: 64,
      useProductionSnapshot: true,
      maxExpectedSurfaceReads: 9_000,
    },
    {
      name: "cold-start 14-block flat explore via boundary observation (fractional feet + jump)",
      seed: () =>
        flatWorldObservations({
          minX: -1,
          maxX: 1,
          minZ: -1,
          maxZ: 1,
          floorY: 63,
          airTop: 67,
        }),
      solid: (_x: number, y: number) => y === 63,
      allowedModes: ["walk", "step", "drop", "jump"] as const,
      expectedY: 64,
      useProductionSnapshot: false,
      maxExpectedSurfaceReads: 11_000,
    },
    {
      name: "hilly terrain with 1-block rise and drop across 14 blocks (fractional feet)",
      seed: () => {
        const obs: ReturnType<typeof blockStateObservation>[] = [];
        for (let x = -16; x <= 16; x += 1) {
          const floorY = x >= 4 && x <= 10 ? 64 : 63;
          for (let z = -8; z <= 8; z += 1) {
            obs.push(blockStateObservation({ x, y: 63, z }, "stone"));
            if (floorY === 64) {
              obs.push(blockStateObservation({ x, y: 64, z }, "stone"));
            }
            for (let y = floorY + 1; y <= 68; y += 1) {
              obs.push(blockStateObservation({ x, y, z }, "air"));
            }
          }
        }
        return obs;
      },
      solid: (x: number, y: number) => y === 63 || (x >= 4 && x <= 10 && y === 64),
      allowedModes: ["walk", "step", "drop"] as const,
      expectedY: 64,
      useProductionSnapshot: false,
      maxExpectedSurfaceReads: 2_500,
    },
  ] as const;

  for (const scenario of cases) {
    const harness = await createNavigationHarness();
    try {
      await harness.observe(scenario.seed());
      const baseBody = createFakeBody({
        position: { x: 0.2, y: 64, z: 0.2 },
        solid: scenario.solid,
      });
      let snapshotSeq = 0;
      const body = scenario.useProductionSnapshot
        ? {
            ...baseBody,
            captureSnapshot(req?: Parameters<typeof baseBody.captureSnapshot>[0]) {
              snapshotSeq += 1;
              const pos = baseBody.position;
              const bot = {
                entity: {
                  position: { x: pos.x, y: pos.y, z: pos.z },
                  onGround: true,
                  yaw: 0,
                  pitch: 0,
                },
                blockAt(v: { readonly x: number; readonly y: number; readonly z: number }) {
                  const x = Math.floor(v.x);
                  const y = Math.floor(v.y);
                  const z = Math.floor(v.z);
                  const name = scenario.solid(x, y) ? "stone" : "air";
                  return { name, getProperties: () => ({}), position: { x, y, z } };
                },
                entities: {},
              };
              return captureMinecraftSnapshot({
                bot,
                onlineState: "online",
                dimension: "overworld",
                capturedAt: NAVIGATION_NOW + snapshotSeq,
                captureId: `prod-snap-${snapshotSeq}`,
                snapshotSeq,
                sourceId: ADAPTER_OWNER_ID,
                sourceEpoch: EPOCH,
                environmentRevision: "fixture-env:overworld",
                worldIdentity: ADAPTER_WORLD_IDENTITY,
                observedGameVersion: "1.21.4",
                configuredGameVersion: "1.21.4",
                selfEntityId: 1,
                options: {
                  radius: 1,
                  navigationSampleRadius: req?.navigationSampleRadius ?? 1,
                  ...(req?.sampleCells === undefined ? {} : { sampleCells: req.sampleCells }),
                },
              });
            },
          }
        : baseBody;
      const navigation = createMinecraftNavigation({
        body,
        spatial: harness.memory,
        now: () => NAVIGATION_NOW,
      });
      const result = await navigation.exploreToward({
        delegationId: `explore-14-${scenario.name}`,
        direction: "E",
        distance: 14,
        maxLateral: 6,
        allowedModes: [...scenario.allowedModes],
      });
      assert.equal(result.status, "STOPPED", `${scenario.name}: ${result.summary}`);
      assert.equal(result.stopReason, "distance_met", `${scenario.name}: ${result.summary}`);
      assert.ok(result.progress.along >= 13.5, `${scenario.name}: ${result.summary}`);
      assert.equal(result.lastPosition?.y, scenario.expectedY, scenario.name);
      assert.ok(
        result.budget.used.surfaceReads < scenario.maxExpectedSurfaceReads,
        `${scenario.name}: expected surfaceReads < ${scenario.maxExpectedSurfaceReads}, got ${result.budget.used.surfaceReads}`
      );
    } finally {
      await harness.dispose();
    }
  }
});

test("exploreToward distinguishes a known wall from an unknown boundary and preserves budget, descent, and lateral stops", async (t) => {
  const harness = await createNavigationHarness();
  try {
    const obs = flatWorldObservations({
      minX: -16,
      maxX: 16,
      minZ: -8,
      maxZ: 8,
      floorY: 63,
      airTop: 67,
    });
    for (let z = -8; z <= 8; z += 1) {
      for (let y = 64; y <= 66; y += 1) {
        obs.push(
          blockStateObservation({ x: 2, y, z }, "stone", {}, {
            observedAt: NAVIGATION_NOW + 1,
          })
        );
      }
    }
    await harness.observe(obs);

    const solid = (x: number, y: number) => y === 63 || (x === 2 && y >= 64 && y <= 66);
    const wallBody = createFakeBody({
      position: { x: 0.2, y: 64, z: 0.2 },
      solid,
    });
    wallBody.readBlocks = createCapabilityBody({
      blockAt: (x, y) => solid(x, y) ? "stone" : "air",
    }).readBlocks;
    const mineCell = t.mock.fn(async () => assert.fail("unexpected dig"));
    wallBody.actions.mineCell = mineCell;
    const wallNav = createMinecraftNavigation({
      body: wallBody,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW + 1,
    });
    const wallResult = await wallNav.exploreToward({
      delegationId: "explore-wall-observed-behind",
      direction: "E",
      distance: 14,
      maxLateral: 6,
      allowedModes: ["walk", "step", "drop", "jump"],
    });
    assert.equal(wallResult.evidence.spatialSearchRuns.at(-1)?.status, "NO_PATH_IN_MEMORY");
    assert.equal(wallResult.frontier.last, null);
    assert.equal(wallResult.status, "BLOCKED", wallResult.summary);
    assert.equal(wallResult.stopReason, "no_path_geometry", wallResult.summary);
    assert.equal(mineCell.mock.callCount(), 0);
    assert.match(wallResult.summary, /; detail=editAuthorization not supplied.*; BLOCKED:/, wallResult.summary);
    assert.ok(wallResult.summary.includes(`; detail=${DIG_AUTHORIZATION_HINT}; `), wallResult.summary);
    assert.equal(wallResult.segments.length, 1, wallResult.summary);
    assert.ok(
      wallResult.progress.along >= 0.9 && wallResult.progress.along <= 1.1,
      `expected ~1 block advance before wall, got ${wallResult.progress.along}`
    );
    assert.ok(
      wallResult.budget.used.surfaceReads < 3_000,
      `wall stop should not burn budget behind player: ${wallResult.budget.used.surfaceReads}`
    );
    for (const point of wallResult.trace) {
      assert.ok(point.x <= 2.01, `never crossed solid wall: ${JSON.stringify(point)}`);
    }

    const tightBody = createFakeBody({
      position: { x: 0.2, y: 64, z: 0.2 },
      solid: (_x, y) => y === 63,
    });
    const tightNav = createMinecraftNavigation({
      body: tightBody,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW + 1,
    });
    const tightResult = await tightNav.exploreToward({
      delegationId: "explore-tight-surface-reads",
      direction: "E",
      distance: 14,
      maxLateral: 6,
      allowedModes: ["walk", "step", "drop", "jump"],
      budget: { maxSurfaceReads: 32 },
    });
    assert.equal(tightResult.status, "BUDGET_EXHAUSTED", tightResult.summary);
    assert.equal(tightResult.stopReason, "maxSurfaceReads", tightResult.summary);
    assert.ok(
      tightResult.budget.used.surfaceReads <= 32,
      `tight surfaceReads cap exceeded: ${tightResult.budget.used.surfaceReads}`
    );
  } finally {
    await harness.dispose();
  }

  // Preserved stop reasons under horizontal explore target and bounded along corridor.
  const boundaryHarness = await createNavigationHarness();
  try {
    await boundaryHarness.observe(
      flatWorldObservations({
        minX: -4,
        maxX: 2,
        minZ: -2,
        maxZ: 2,
        floorY: 63,
        airTop: 67,
      })
    );
    const boundaryBody = createFakeBody({
      position: { x: 0.2, y: 64, z: 0.2 },
      solid: (_x, y) => y === 63,
      ignoreSampleCells: true,
    });
    const boundaryNav = createMinecraftNavigation({
      body: boundaryBody,
      spatial: boundaryHarness.memory,
      now: () => NAVIGATION_NOW,
    });
    const boundaryStop = await boundaryNav.exploreToward({
      delegationId: "explore-stop-unknown-boundary",
      direction: "E",
      distance: 10,
      maxLateral: 2,
      unknownFrontierPolicy: "stop",
    });
    assert.equal(boundaryStop.evidence.spatialSearchRuns.at(-1)?.status, "INSUFFICIENT_EVIDENCE");
    assert.equal(boundaryStop.status, "INSUFFICIENT_EVIDENCE", boundaryStop.summary);
    assert.equal(boundaryStop.stopReason, "unknown_boundary", boundaryStop.summary);
    assert.doesNotMatch(boundaryStop.summary, /editAuthorization/);
    assert.ok(boundaryStop.progress.along >= 1.5 && boundaryStop.progress.along <= 2.5, boundaryStop.summary);
  } finally {
    await boundaryHarness.dispose();
  }

  const cliffHarness = await createNavigationHarness();
  try {
    const cliffObs: ReturnType<typeof blockStateObservation>[] = [];
    for (let x = -1; x <= 6; x += 1) {
      const floorY = x >= 2 ? 61 : 63;
      for (let z = -2; z <= 2; z += 1) {
        cliffObs.push(blockStateObservation({ x, y: floorY, z }, "stone"));
        for (let y = floorY + 1; y <= 67; y += 1) {
          cliffObs.push(blockStateObservation({ x, y, z }, "air"));
        }
      }
    }
    await cliffHarness.observe(cliffObs);
    const routeRequest = {
      dim: "overworld",
      body: { feet: { x: 0.5, y: 64, z: 0.5 }, width: 0.6, height: 1.8, pose: "standing" },
      target: { x: 4.5, y: 62, z: 0.5 },
      rules: cliffHarness.rules,
      arrival: { kind: "exact" },
      corridor: {
        origin: { x: 0.5, y: 64, z: 0.5 },
        bearing: { x: 1, z: 0 },
        maxLateral: 1,
        minAlong: 0,
        maxAlong: 5,
      },
      clock: () => NAVIGATION_NOW,
    } as const;
    const unrestricted = await cliffHarness.memory.searchRouteCandidate(routeRequest);
    assert.equal(unrestricted.status, "FOUND", unrestricted.reason);
    const limited = await cliffHarness.memory.searchRouteCandidate({ ...routeRequest, minY: 63 });
    assert.equal(limited.status, "NO_PATH_IN_MEMORY", limited.reason);
    assert.equal(limited.reason, "descent_limit");
    assert.ok(limited.prefix?.transitions.every(({ to }) => to.y >= 63));
    await assert.rejects(
      cliffHarness.memory.searchRouteCandidate({ ...routeRequest, minY: Number.NaN }),
      /minY must be a finite number/,
    );

    const cliffBody = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (x, y) => (x >= 2 ? y === 61 : y === 63),
    });
    const cliffNav = createMinecraftNavigation({
      body: cliffBody,
      spatial: cliffHarness.memory,
      now: () => NAVIGATION_NOW,
    });
    const descentStop = await cliffNav.exploreToward({
      delegationId: "explore-stop-descent-limit",
      direction: "E",
      distance: 6,
      maxLateral: 1,
      maxDescent: 1,
      allowedModes: ["walk", "step", "drop"],
    });
    assert.equal(descentStop.status, "BLOCKED", descentStop.summary);
    assert.equal(descentStop.stopReason, "descent_limit", descentStop.summary);
    assert.match(descentStop.summary, /maxDescent=1/, descentStop.summary);
    assert.ok((descentStop.lastPosition?.y ?? 0) >= 63, descentStop.summary);
  } finally {
    await cliffHarness.dispose();
  }

  const driftHarness = await createNavigationHarness();
  try {
    await driftHarness.observe(
      flatWorldObservations({
        minX: -1,
        maxX: 8,
        minZ: -4,
        maxZ: 4,
        floorY: 63,
        airTop: 67,
      })
    );
    const baseDriftBody = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (_x, y) => y === 63,
    });
    const driftBody = {
      ...baseDriftBody,
      actions: {
        ...baseDriftBody.actions,
        async walkWaypoints(req: Parameters<typeof baseDriftBody.actions.walkWaypoints>[0]) {
          const receipt = await baseDriftBody.actions.walkWaypoints(req);
          // Simulate knockback/slip drifting 2.5 blocks laterally off the corridor.
          baseDriftBody.setPosition({ x: 2.5, y: 64, z: 3.0 });
          return receipt;
        },
      },
    };
    const driftNav = createMinecraftNavigation({
      body: driftBody,
      spatial: driftHarness.memory,
      now: () => NAVIGATION_NOW,
    });
    const driftStop = await driftNav.exploreToward({
      delegationId: "explore-stop-lateral-drift",
      direction: "E",
      distance: 8,
      maxLateral: 1,
      allowedModes: ["walk", "step", "drop"],
    });
    assert.equal(driftStop.status, "BLOCKED", driftStop.summary);
    assert.equal(driftStop.stopReason, "lateral_drift", driftStop.summary);
    assert.ok(driftStop.progress.lateral >= 2.0, driftStop.summary);
  } finally {
    await driftHarness.dispose();
  }
});

test("coordinator centers an off-center body when overhang blocks movement and never misreports failed centering", async () => {
  // Dead-end alcove at (0,64,0) with a 1-block-wide exit corridor along +Z:
  // (1,64,0) is open so standing off-center at x=0.85 is valid, while walls at
  // x=-1 (z=-1..4), z=-1 (x=0..1), x=2 (z=-1..1), and x=1 (z=1..4) block all
  // detours and overhang-block (0.85,64,0.5) -> (0.85,64,1.5) against (1,64,1).
  const wallCells: { x: number; z: number }[] = [
    ...[-1, 0, 1, 2, 3, 4].map((z) => ({ x: -1, z })),
    { x: 0, z: -1 },
    { x: 1, z: -1 },
    { x: 2, z: -1 },
    { x: 2, z: 0 },
    { x: 2, z: 1 },
    ...[1, 2, 3, 4].map((z) => ({ x: 1, z })),
  ];
  const wallSet = new Set(wallCells.map((cell) => `${cell.x},${cell.z}`));
  const baseFloorObs = flatWorldObservations({
    minX: -2,
    maxX: 3,
    minZ: -2,
    maxZ: 5,
    floorY: 63,
    airTop: 67,
  });
  const wallObs = wallCells.flatMap(({ x, z }) => [
    blockStateObservation({ x, y: 64, z }, "stone", {}, { observedAt: NAVIGATION_NOW + 1 }),
    blockStateObservation({ x, y: 65, z }, "stone", {}, { observedAt: NAVIGATION_NOW + 1 }),
    blockStateObservation({ x, y: 66, z }, "stone", {}, { observedAt: NAVIGATION_NOW + 1 }),
  ]);
  const solid = (x: number, y: number, z: number) =>
    y === 63 || (wallSet.has(`${x},${z}`) && y >= 64 && y <= 66);

  // Case 1: Centering succeeds and unblocks travel along the narrow corridor.
  const okHarness = await createNavigationHarness();
  try {
    await okHarness.observe(baseFloorObs);
    await okHarness.observe(wallObs);
    const body = createFakeBody({
      position: { x: 0.85, y: 64, z: 0.5 },
      solid,
    });
    const nav = createMinecraftNavigation({
      body,
      spatial: okHarness.memory,
      now: () => NAVIGATION_NOW + 1,
    });
    const arrived = await nav.travelTo({
      delegationId: "center-ok",
      target: { kind: "feet", position: { x: 0.5, y: 64, z: 3.5 } },
      arrival: { kind: "near", radius: 0.5 },
      allowedModes: ["walk", "step", "drop"],
    });
    assert.equal(arrived.status, "ARRIVED", arrived.summary);
    assert.ok(
      arrived.diagnostics.some((line) => line.includes("centered in cell (0,64,0)")),
      `expected centering diagnostic: ${JSON.stringify(arrived.diagnostics)}`
    );
  } finally {
    await okHarness.dispose();
  }

  // Case 2: When centering walk fails (blocked), diagnostics must not claim centering succeeded.
  const failHarness = await createNavigationHarness();
  try {
    await failHarness.observe(baseFloorObs);
    await failHarness.observe(wallObs);
    const baseBody = createFakeBody({
      position: { x: 0.85, y: 64, z: 0.5 },
      solid,
    });
    const blockedBody = {
      ...baseBody,
      actions: {
        ...baseBody.actions,
        async walkWaypoints(req: Parameters<typeof baseBody.actions.walkWaypoints>[0]) {
          const receipt = await baseBody.actions.walkWaypoints(req);
          baseBody.setPosition({ x: 0.85, y: 64, z: 0.5 });
          return {
            ...receipt,
            status: "failed" as const,
            stopReason: "blocked",
            observedOutcome: "not_observed" as const,
            attribution: "not_observed" as const,
            waypointProgress: { reached: 0, total: req.waypoints.length },
            summary: "blocked during centering",
          };
        },
      },
    };
    const nav = createMinecraftNavigation({
      body: blockedBody,
      spatial: failHarness.memory,
      now: () => NAVIGATION_NOW + 1,
    });
    const stopped = await nav.travelTo({
      delegationId: "center-fail",
      target: { kind: "feet", position: { x: 0.5, y: 64, z: 3.5 } },
      arrival: { kind: "near", radius: 0.5 },
      allowedModes: ["walk", "step", "drop"],
    });
    assert.equal(stopped.status, "NO_PATH", stopped.summary);
    assert.equal(
      stopped.diagnostics.some((line) => line.includes("centered in cell (0,64,0)")),
      false,
      `failed centering must not claim success: ${JSON.stringify(stopped.diagnostics)}`
    );
    assert.ok(
      stopped.diagnostics.some((line) => line.includes("cell centering stopped (blocked)")),
      `expected failed centering diagnostic: ${JSON.stringify(stopped.diagnostics)}`
    );
  } finally {
    await failHarness.dispose();
  }
});

test("explore_toward replans up to twice after grounded progress blocks then stops on a third block", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(flatWorldObservations({ ...FLAT, maxX: 16 }));
    const baseBody = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
    });
    let blockedCalls = 0;
    let curX = 0.5;
    const flakyBody = {
      ...baseBody,
      actions: {
        ...baseBody.actions,
        async walkWaypoints(req: Parameters<typeof baseBody.actions.walkWaypoints>[0]) {
          blockedCalls += 1;
          const receipt = await baseBody.actions.walkWaypoints(req);
          if (blockedCalls <= 2) {
            curX += 1;
            baseBody.setPosition({ x: curX, y: 64, z: 0.5 });
            return {
              ...receipt,
              status: "partial" as const,
              stopReason: "blocked",
              waypointProgress: { reached: 1, total: req.waypoints.length },
              summary: "transient block after 1m progress",
            };
          }
          return receipt;
        },
      },
    };
    const nav = createMinecraftNavigation({
      body: flakyBody,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    const recovered = await nav.exploreToward({
      delegationId: "explore-replan-recover",
      direction: "E",
      distance: 6,
      maxLateral: 1,
      allowedModes: ["walk"],
    });
    assert.equal(recovered.status, "STOPPED", recovered.summary);
    assert.equal(recovered.stopReason, "distance_met", recovered.summary);
    assert.ok(recovered.budget.used.replans >= 2, JSON.stringify(recovered.budget.used));

    // A third consecutive grounded progress block exceeds the 2-replan cap and stops.
    baseBody.setPosition({ x: 0.5, y: 64, z: 0.5 });
    let alwaysBlockCalls = 0;
    let capX = 0.5;
    const alwaysBlockedBody = {
      ...baseBody,
      actions: {
        ...baseBody.actions,
        async walkWaypoints(req: Parameters<typeof baseBody.actions.walkWaypoints>[0]) {
          alwaysBlockCalls += 1;
          const receipt = await baseBody.actions.walkWaypoints(req);
          capX += 0.5;
          baseBody.setPosition({ x: capX, y: 64, z: 0.5 });
          return {
            ...receipt,
            status: "partial" as const,
            stopReason: "blocked",
            waypointProgress: { reached: 0, total: req.waypoints.length },
            summary: "persistent block",
          };
        },
      },
    };
    const navCap = createMinecraftNavigation({
      body: alwaysBlockedBody,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    const capped = await navCap.exploreToward({
      delegationId: "explore-replan-cap",
      direction: "E",
      distance: 10,
      maxLateral: 1,
      allowedModes: ["walk"],
    });
    assert.equal(capped.status, "BLOCKED", capped.summary);
    assert.equal(capped.stopReason, "blocked", capped.summary);
    assert.ok(capped.summary.includes(`; detail=${DIG_AUTHORIZATION_HINT}; `), capped.summary);
    assert.equal(alwaysBlockCalls, 3);
  } finally {
    await harness.dispose();
  }
});

test("travelTo refreshes observed INCOMPLETE (stateComplete=false) boundary cells without exploring unknown terrain", async () => {
  const harness = await createNavigationHarness();
  try {
    // Seed a 3-block floor where floor support (y=63) is complete, while
    // (1,64,0) holds a stale partial (stateComplete=false) observation of a
    // property-dependent block (e.g. from cursor block_hit before mining),
    // producing "UNKNOWN: required evidence lacks complete block state".
    const partialObservations = flatWorldObservations({
      minX: 0,
      maxX: 2,
      minZ: -1,
      maxZ: 1,
      floorY: 63,
      airTop: 66,
    }).map((item) => {
      if (
        item.subject.kind === "block" &&
        item.subject.position.x === 1 &&
        item.subject.position.y === 64 &&
        item.subject.position.z === 0
      ) {
        return Object.freeze({
          ...item,
          observedAt: NAVIGATION_NOW - 1_000,
          value: { type: "string" as const, value: "oak_stairs" },
        });
      }
      return item;
    });
    await harness.observe(partialObservations);

    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (x, y) => x >= 0 && x <= 2 && y === 63,
    });
    const navigation = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });

    const refreshed = await navigation.travelTo({
      delegationId: "travel-refresh-incomplete",
      target: { kind: "feet", position: { x: 1.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(refreshed.status, "ARRIVED", refreshed.summary);
    assert.ok(body.calls.sampledCells > 0, "expected incomplete boundary re-read");
  } finally {
    await harness.dispose();
  }
});

test("continuousElevation chains flat walk and 1-block step-up in one walkWaypoints lease", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe([
      ...flatWorldObservations({
        minX: -1,
        maxX: 5,
        minZ: -1,
        maxZ: 1,
        floorY: 63,
        airTop: 67,
      }),
      blockStateObservation({ x: 2, y: 64, z: 0 }, "stone", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
      blockStateObservation({ x: 2, y: 65, z: 0 }, "air", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
      blockStateObservation({ x: 2, y: 66, z: 0 }, "air", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
      blockStateObservation({ x: 3, y: 64, z: 0 }, "stone", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
      blockStateObservation({ x: 3, y: 65, z: 0 }, "air", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
      blockStateObservation({ x: 3, y: 66, z: 0 }, "air", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
    ]);
    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (x, y, z) =>
        y === 63 || ((x === 2 || x === 3) && y === 64 && z === 0),
    });
    const navigation = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
      continuousElevation: true,
    });
    const result = await navigation.travelTo({
      delegationId: "travel-continuous-elevation",
      target: { kind: "feet", position: { x: 3.5, y: 65, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.equal(body.calls.walkWaypoints, 1);
    assert.equal(body.calls.pressKeys, 0);
  } finally {
    await harness.dispose();
  }
});

test("Batch 36: travelTo classifies failed+blocked walk receipts as blocked and replans around an obstacle", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(
      flatWorldObservations({
        minX: -1,
        maxX: 4,
        minZ: -2,
        maxZ: 2,
        floorY: 63,
        airTop: 66,
      })
    );
    let blockedOnce = false;
    const baseBody = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (x, y, z) => y === 63 || (blockedOnce && x === 2 && y === 64 && z === 0),
    });
    let walkCalls = 0;
    const body = {
      ...baseBody,
      actions: {
        ...baseBody.actions,
        walkWaypoints: async (request: Parameters<typeof baseBody.actions.walkWaypoints>[0]) => {
          walkCalls += 1;
          if (walkCalls === 1) {
            // Advance 1 block toward (1.5,64,0.5), then hit a newly-observed
            // solid obstacle at (2,64,0) and return a failed+blocked receipt.
            await baseBody.actions.walkWaypoints({
              ...request,
              waypoints: [{ x: 1.5, y: 64, z: 0.5 }],
            });
            blockedOnce = true;
            return {
              actionId: "walk-blocked-1",
              actionType: "walk_waypoints",
              status: "failed",
              acceptedAt: NAVIGATION_NOW,
              startedAt: NAVIGATION_NOW,
              returnedAt: NAVIGATION_NOW + 50,
              sourceEpoch: 1,
              environmentRevision: "rev-1",
              worldIdentity: "world-1",
              worldGeneration: "gen-1",
              ownerId: "owner-1",
              dimension: "overworld",
              target: { kind: "path" },
              inputs: {},
              sdkOutcome: "returned",
              observedOutcome: "not_confirmed",
              stopReason: "blocked",
              expectedEffects: [],
              observedEffects: [],
              effectsKnown: true,
              attribution: "no_effect",
              evidenceRefs: [],
              controlState: { releaseConfirmed: true, active: [] },
              waypointProgress: { reached: 1, total: request.waypoints.length },
              summary: "walk_waypoints blocked by stone at (2,64,0)",
            } as never;
          }
          return baseBody.actions.walkWaypoints(request);
        },
      },
    };
    const navigation = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    const result = await navigation.travelTo({
      delegationId: "travel-replan-failed-blocked",
      target: { kind: "feet", position: { x: 3.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.ok(walkCalls >= 2, `expected replan after failed+blocked walk (walkCalls=${walkCalls})`);
  } finally {
    await harness.dispose();
  }
});

test("travelTo distinguishes invalid target geometry from exhaustion on a standable target", async (t) => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe([
      ...flatWorldObservations({
        minX: -4,
        maxX: 38,
        minZ: -4,
        maxZ: 4,
        floorY: 63,
        airTop: 66,
      }),
      blockStateObservation({ x: 36, y: 64, z: 0 }, "stone", {}, { observedAt: NAVIGATION_NOW + 1 }),
    ]);
    for (const [label, targetX, editAuthorization] of [
      ["occupied, no edits", 36, undefined],
      ["occupied, placement only", 36, { dig: false, place: true, placeItem: "cobblestone", maxEdits: 1 }],
      ["occupied, digging", 36, { dig: true, maxEdits: 1 }],
      ["standable, digging", 35, { dig: true, maxEdits: 1 }],
    ] as const) {
      await t.test(label, async () => {
        const body = createFakeBody({
          position: { x: 0.5, y: 64, z: 0.5 },
          solid: (x, y, z) => y === 63 || (x === 36 && y === 64 && z === 0),
        });
        const navigation = createMinecraftNavigation({ body, spatial: harness.memory, now: () => NAVIGATION_NOW });
        const result = await navigation.travelTo({
          delegationId: "travel-budget-target-diag",
          target: { kind: "cell", position: { x: targetX, y: 64, z: 0 } },
          arrival: { kind: "exact" },
          budget: { maxSearchEdges: 24, maxWallTimeMs: 5_000 },
          editAuthorization,
        });
        if (targetX === 35) {
          assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
          assert.equal(result.stopReason, "maxSearchEdges", result.summary);
          assert.match(result.summary, /searchEdges=\d+\/24/);
          assert.match(result.summary, /dig: true.*3D.*branch.*rock/);
          assert.match(result.summary, /observed corridors without dig authorization/);
          assert.match(result.summary, /waypoints ~8-12 blocks apart/);
        } else {
          assert.equal(result.status, "NO_PATH", result.summary);
          assert.equal(result.stopReason, "no_path_geometry", result.summary);
          assert.match(result.summary, /TARGET_OCCUPIED: target cell \(36,64,0\) is occupied by stone; to stand on top of \(36,64,0\), target \(36,65,0\)/);
          assert.doesNotMatch(result.summary, /3D.*branch|editAuthorization/);
        }
      });
    }
  } finally {
    await harness.dispose();
  }
});

test("travelTo TARGET_OCCUPIED distinguishes standable top from wall and treats non-blocking passables accurately", async () => {
  const harness = await createNavigationHarness();
  try {
    // Wall at (6,64,0) and (6,65,0) -> cannot stand on top of (6,64,0).
    await harness.observe([
      ...flatWorldObservations({
        minX: -4,
        maxX: 8,
        minZ: -4,
        maxZ: 4,
        floorY: 63,
        airTop: 66,
      }),
      blockStateObservation({ x: 6, y: 64, z: 0 }, "stone", {}, { observedAt: NAVIGATION_NOW + 1 }),
      blockStateObservation({ x: 6, y: 65, z: 0 }, "stone", {}, { observedAt: NAVIGATION_NOW + 1 }),
    ]);
    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (x, y, z) => y === 63 || (x === 6 && (y === 64 || y === 65) && z === 0),
    });
    const navigation = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    const wallRes = await navigation.travelTo({
      delegationId: "travel-wall-target-diag",
      target: { kind: "cell", position: { x: 6, y: 64, z: 0 } },
      arrival: { kind: "exact" },
      budget: { maxSearchEdges: 24, maxWallTimeMs: 5_000 },
    });
    assert.match(wallRes.summary, /TARGET_OCCUPIED: target cell \(6,64,0\) is occupied by stone; standing feet require air/);
    assert.doesNotMatch(wallRes.summary, /to stand on top of/);

    // Passable blocks (soul_torch, ladder, rail) at target feet/head are walkable and never trigger TARGET_OCCUPIED.
    const passableHarness = await createNavigationHarness();
    try {
      await passableHarness.observe([
        ...flatWorldObservations({
          minX: -2,
          maxX: 5,
          minZ: -2,
          maxZ: 2,
          floorY: 63,
          airTop: 66,
        }),
        blockStateObservation({ x: 1, y: 64, z: 0 }, "soul_torch", {}, { observedAt: NAVIGATION_NOW + 2 }),
        blockStateObservation({ x: 2, y: 64, z: 0 }, "ladder", { facing: "north" }, { observedAt: NAVIGATION_NOW + 2 }),
        blockStateObservation({ x: 3, y: 64, z: 0 }, "rail", { shape: "east_west" }, { observedAt: NAVIGATION_NOW + 2 }),
      ]);
      const passableBody = createFakeBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        solid: (_x, y) => y === 63,
      });
      const passableNav = createMinecraftNavigation({
        body: passableBody,
        spatial: passableHarness.memory,
        now: () => NAVIGATION_NOW,
      });
      const walkRes = await passableNav.travelTo({
        delegationId: "travel-through-torch-ladder-rail",
        target: { kind: "cell", position: { x: 3, y: 64, z: 0 } },
        arrival: { kind: "exact" },
      });
      assert.equal(walkRes.status, "ARRIVED", walkRes.summary);
    } finally {
      await passableHarness.dispose();
    }
  } finally {
    await harness.dispose();
  }
});

test("travelTo auto-centers an off-center body in a 1-wide dead-end stone tunnel when 3 walls plus drops exceed 4 blocked boundaries", async () => {
  const harness = await createNavigationHarness();
  try {
    // Reproduces the exact 1-wide underground tunnel geometry:
    // open 1x2 corridor at (-1177, 40..41, 403..404), solid stone everywhere else
    // (including walls at x=-1178, x=-1176, z=402, z=405, floor y=39, ceiling y=42).
    // Standing off-center at (-1176.59, 40, 403.73), stepping South to z=404 projects
    // hitbox z=404.73+0.30=405.03 into wall z=405; centering to (-1176.5, 40, 403.5)
    // clears the overhang so travelTo reaches (-1177, 40, 404).
    const isOpen = (x: number, y: number, z: number) =>
      x === -1177 && (y === 40 || y === 41) && (z === 403 || z === 404);
    const obs: ReturnType<typeof blockStateObservation>[] = [];
    for (let x = -1179; x <= -1175; x += 1) {
      for (let y = 39; y <= 42; y += 1) {
        for (let z = 401; z <= 406; z += 1) {
          obs.push(
            blockStateObservation(
              { x, y, z },
              isOpen(x, y, z) ? "air" : "stone",
              {},
              { observedAt: NAVIGATION_NOW }
            )
          );
        }
      }
    }
    await harness.observe(obs);
    const body = createFakeBody({
      position: { x: -1176.59, y: 40, z: 403.73 },
      solid: (x, y, z) => !isOpen(x, y, z),
    });
    const nav = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    const res = await nav.travelTo({
      delegationId: "travel-1wide-tunnel-offcenter",
      target: { kind: "cell", position: { x: -1177, y: 40, z: 404 } },
      arrival: { kind: "near", radius: 0.25 },
      budget: { maxActions: 15, maxWallTimeMs: 5_000 },
    });
    assert.equal(res.status, "ARRIVED", res.summary);
  } finally {
    await harness.dispose();
  }
});

test("travelTo surfaces nearby blocker when INSUFFICIENT_EVIDENCE comes from a distant incomplete cell", async () => {
  const harness = await createNavigationHarness();
  try {
    // Player at (0.5, 43, 0.5) in a stone-walled corridor running west to x=-5,
    // walled off at x=1 (blocking target at x=4). At x=-6, y=44 is air and
    // (-6, 43, 0) is stored with stateComplete=false (remote incomplete cell).
    const obs: Array<ReturnType<typeof blockStateObservation> | {
      key: string;
      subject: { kind: "block"; position: { x: number; y: number; z: number } };
      property: { namespace: "minecraft"; name: string };
      origin: "current_view";
      method: "bot.blockAtCursor";
      status: "observed";
      value: { type: "json"; schemaId: "minecraft.block_hit.v1"; value: { name: string; position: { x: number; y: number; z: number } } };
      observedAt: number;
    }> = [];
    for (let x = -7; x <= 5; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        for (let y = 42; y <= 45; y += 1) {
          const corridor =
            z === 0 &&
            ((y === 43 || y === 44) && x >= -5 && x <= 0 ||
              (x === -6 && y === 44));
          obs.push(
            blockStateObservation(
              { x, y, z },
              corridor ? "air" : "stone",
              {},
              { observedAt: NAVIGATION_NOW }
            )
          );
        }
      }
    }
    // Overwrite (-6, 43, 0) with a name-only incomplete block_hit for a different block
    obs.push({
      key: "view.target_block",
      subject: { kind: "block", position: { x: -6, y: 43, z: 0 } },
      property: { namespace: "minecraft", name: "view.target_block" },
      origin: "current_view",
      method: "bot.blockAtCursor",
      status: "observed",
      value: {
        type: "json",
        schemaId: "minecraft.block_hit.v1",
        value: { name: "water", position: { x: -6, y: 43, z: 0 } },
      },
      observedAt: NAVIGATION_NOW + 1,
    });
    await harness.observe(obs as never);
    const body = createFakeBody({
      position: { x: 0.5, y: 43, z: 0.5 },
      solid: (x, y, z) => !(z === 0 && (y === 43 || y === 44) && x >= -5 && x <= 0),
      ignoreSampleCells: true,
    });
    const nav = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW + 2,
    });
    const res = await nav.travelTo({
      delegationId: "travel-distant-incomplete-surfaces-blocker",
      target: { kind: "cell", position: { x: 4, y: 43, z: 0 } },
      arrival: { kind: "exact" },
    });
    assert.equal(res.status, "INSUFFICIENT_EVIDENCE", res.summary);
    assert.match(res.summary, /detail=INCOMPLETE:/, res.summary);
    assert.match(res.summary, /nearby blocker: collision with stone/i, res.summary);
  } finally {
    await harness.dispose();
  }
});

test("travelTo reports occupied exact feet without digging or requesting edits", async (t) => {
  const harness = await createNavigationHarness();
  try {
    const obs: ReturnType<typeof blockStateObservation>[] = [];
    for (let x = -1; x <= 3; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        for (let y = 63; y <= 66; y += 1) {
          const isCorridor =
            z === 0 && (y === 64 || y === 65) && x >= 0 && x <= 1;
          obs.push(
            blockStateObservation(
              { x, y, z },
              isCorridor ? "air" : "stone",
              {},
              { observedAt: NAVIGATION_NOW + 1 }
            )
          );
        }
      }
    }
    await harness.observe(obs);
    const solid = (x: number, y: number, z: number) =>
      !(z === 0 && (y === 64 || y === 65) && x >= 0 && x <= 1);
    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid,
    });
    body.readBlocks = createCapabilityBody({
      blockAt: (x, y, z) => solid(x, y, z) ? "stone" : "air",
    }).readBlocks;
    const mineCell = t.mock.fn(async () => assert.fail("unexpected dig"));
    body.actions.mineCell = mineCell;
    const nav = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW + 2,
    });
    const res = await nav.travelTo({
      delegationId: "travel-exact-blocked-missing-edit-auth",
      target: { kind: "feet", position: { x: 2.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(res.status, "NO_PATH", res.summary);
    assert.equal(res.budget.used.searchRuns, 0);
    assert.match(res.summary, /TARGET_OCCUPIED/, res.summary);
    assert.doesNotMatch(res.summary, /editAuthorization/);
    assert.equal(mineCell.mock.callCount(), 0);
  } finally {
    await harness.dispose();
  }
});

test("travelTo recovers from a stationary step-up deviation miss and arrives", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe([
      ...flatWorldObservations({
        minX: -1,
        maxX: 3,
        minZ: -1,
        maxZ: 1,
        floorY: 63,
        airTop: 67,
      }),
      blockStateObservation({ x: 1, y: 64, z: 0 }, "stone", {}, { observedAt: NAVIGATION_NOW + 1 }),
      blockStateObservation({ x: 1, y: 65, z: 0 }, "air", {}, { observedAt: NAVIGATION_NOW + 1 }),
      blockStateObservation({ x: 1, y: 66, z: 0 }, "air", {}, { observedAt: NAVIGATION_NOW + 1 }),
    ]);
    const baseBody = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (x, y, z) => y === 63 || (x === 1 && y === 64 && z === 0),
    });
    let pressCalls = 0;
    const body = {
      ...baseBody,
      actions: {
        ...baseBody.actions,
        pressKeys: async (request: Parameters<typeof baseBody.actions.pressKeys>[0]) => {
          pressCalls += 1;
          if (pressCalls === 1) {
            // First step-up jump misses and leaves the bot grounded at the start cell
            // (0 horizontal movement -> triggers stationary step deviation).
            return {
              actionId: "press-step-miss-1",
              actionType: "press_keys",
              status: "completed",
              acceptedAt: NAVIGATION_NOW,
              startedAt: NAVIGATION_NOW,
              returnedAt: NAVIGATION_NOW + 50,
              sourceEpoch: 1,
              environmentRevision: "rev-1",
              worldIdentity: "world-1",
              worldGeneration: "gen-1",
              ownerId: "owner-1",
              dimension: "overworld",
              target: { kind: "self" },
              inputs: {},
              sdkOutcome: "returned",
              observedOutcome: "confirmed",
              stopReason: null,
              expectedEffects: [],
              observedEffects: [],
              effectsKnown: true,
              attribution: "exact_target_effect",
              evidenceRefs: [],
              controlState: { releaseConfirmed: true, active: [] },
              summary: "step jump missed",
            } as never;
          }
          return baseBody.actions.pressKeys(request);
        },
      },
    };
    const nav = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW + 2,
    });
    const res = await nav.travelTo({
      delegationId: "travel-step-miss-replan",
      target: { kind: "feet", position: { x: 1.5, y: 65, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(res.status, "ARRIVED", res.summary);
    assert.equal(pressCalls, 2, "expected one retry after stationary step miss");
  } finally {
    await harness.dispose();
  }
});

test("travelTo recovers from off-center edge stop by centering in cell and arriving", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(
      flatWorldObservations({
        minX: -1,
        maxX: 3,
        minZ: -1,
        maxZ: 1,
        floorY: 63,
        airTop: 66,
      })
    );
    const baseBody = createFakeBody({
      position: { x: 0.78, y: 64, z: 0.78 },
      solid: (_x, y) => y === 63,
    });
    let walkCalls = 0;
    const body = {
      ...baseBody,
      actions: {
        ...baseBody.actions,
        walkWaypoints: async (request: Parameters<typeof baseBody.actions.walkWaypoints>[0]) => {
          walkCalls += 1;
          if (walkCalls === 1) {
            return {
              actionId: "walk-edge-offcenter-1",
              actionType: "walk_waypoints",
              status: "rejected",
              acceptedAt: NAVIGATION_NOW,
              startedAt: NAVIGATION_NOW,
              returnedAt: NAVIGATION_NOW + 10,
              sourceEpoch: 1,
              environmentRevision: "rev-1",
              worldIdentity: "world-1",
              worldGeneration: "gen-1",
              ownerId: "owner-1",
              dimension: "overworld",
              target: { kind: "path" },
              inputs: {},
              sdkOutcome: "not_called",
              observedOutcome: "not_confirmed",
              stopReason: "edge",
              expectedEffects: [],
              observedEffects: [],
              effectsKnown: true,
              attribution: "none",
              evidenceRefs: [],
              controlState: { releaseConfirmed: true, active: [] },
              summary: "the first waypoint is not safely reachable: edge",
            } as never;
          }
          return baseBody.actions.walkWaypoints(request);
        },
      },
    };
    const nav = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW + 2,
    });
    const res = await nav.travelTo({
      delegationId: "travel-offcenter-edge-recover",
      target: { kind: "feet", position: { x: 2.5, y: 64, z: 0.5 } },
      arrival: { kind: "near", radius: 0.5 },
    });
    assert.equal(res.status, "ARRIVED", res.summary);
    assert.ok(walkCalls >= 3, `expected edge stop + center + arrive, got ${walkCalls}`);
  } finally {
    await harness.dispose();
  }
});

test("travelTo BUDGET_EXHAUSTED (maxSearchEdges) reports factual waypoint guidance, nearby BLOCKED boundary, and clean TARGET_* diagnostics", async (t) => {
  await t.test("open terrain without target defect or blocked boundary appends factual waypoint note", async () => {
    const harness = await createNavigationHarness();
    try {
      await harness.observe(
        flatWorldObservations({
          minX: -2,
          maxX: 30,
          minZ: -4,
          maxZ: 4,
          floorY: 63,
          airTop: 66,
        })
      );
      const body = createFakeBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        solid: (_x, y) => y === 63,
      });
      const navigation = createMinecraftNavigation({
        body,
        spatial: harness.memory,
        now: () => NAVIGATION_NOW,
      });
      const result = await navigation.travelTo({
        delegationId: "travel-edges-open-terrain",
        target: { kind: "cell", position: { x: 28, y: 64, z: 0 } },
        arrival: { kind: "exact" },
        budget: { maxSearchEdges: 24, maxWallTimeMs: 5_000 },
      });
      assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
      assert.equal(result.stopReason, "maxSearchEdges", result.summary);
      assert.match(result.summary, /searchEdges=\d+\/24/, result.summary);
      assert.ok(
        result.summary.includes(
          "no route found within 24 search edges (target may be behind a barrier, cliff, or unobserved gap; try a closer intermediate waypoint)"
        ),
        result.summary
      );
      assert.doesNotMatch(result.summary, /TARGET_|BLOCKED:|editAuthorization/, result.summary);
    } finally {
      await harness.dispose();
    }
  });

  await t.test("nearby BLOCKED boundary surfaces BLOCKED and editAuthorization hint without unauthorized digging", async () => {
    const wallCases = [
      { label: "prefix walk stops at wall (exhaustedSearchField)", startX: 0.5, minZ: -4 },
      { label: "already at wall with zero transitions (stopFromSearch)", startX: 2.5, minZ: -4 },
      { label: "at wall with earlier UNKNOWN boundary (stopFromSearch fallback)", startX: 2.5, minZ: 0 },
    ] as const;
    for (const tc of wallCases) {
      const harness = await createNavigationHarness();
      try {
        const wallObs: ReturnType<typeof blockStateObservation>[] = [];
        for (let z = tc.minZ; z <= 4; z += 1) {
          for (let y = 64; y <= 66; y += 1) {
            wallObs.push(
              blockStateObservation({ x: 3, y, z }, "stone", {}, { observedAt: NAVIGATION_NOW + 1 })
            );
          }
        }
        await harness.observe([
          ...flatWorldObservations({
            minX: -4,
            maxX: 8,
            minZ: tc.minZ,
            maxZ: 4,
            floorY: 63,
            airTop: 66,
          }),
          ...wallObs,
        ]);
        const body = createFakeBody({
          position: { x: tc.startX, y: 64, z: 0.5 },
          solid: (x, y, z) =>
            y === 63 || (x === 3 && y >= 64 && y <= 66 && z >= tc.minZ && z <= 4),
        });
        const mineCell = t.mock.fn(async () => assert.fail("unexpected unauthorized dig"));
        body.actions.mineCell = mineCell;
        const navigation = createMinecraftNavigation({
          body,
          spatial: harness.memory,
          now: () => NAVIGATION_NOW + 2,
        });
        const result = await navigation.travelTo({
          delegationId: `travel-edges-wall-${tc.startX}-${tc.minZ}`,
          target: { kind: "cell", position: { x: 6, y: 64, z: 0 } },
          arrival: { kind: "exact" },
          budget: { maxSearchEdges: 24, maxWallTimeMs: 5_000 },
        });
        assert.equal(result.status, "BUDGET_EXHAUSTED", `${tc.label}: ${result.summary}`);
        assert.equal(result.stopReason, "maxSearchEdges", `${tc.label}: ${result.summary}`);
        assert.match(result.summary, /searchEdges=\d+\/24/, `${tc.label}: ${result.summary}`);
        assert.match(result.summary, /BLOCKED:/, `${tc.label}: ${result.summary}`);
        assert.ok(result.summary.includes(`; detail=${DIG_AUTHORIZATION_HINT}; `), `${tc.label}: ${result.summary}`);
        assert.doesNotMatch(result.summary, /no route found within/, `${tc.label}: ${result.summary}`);
        assert.equal(mineCell.mock.callCount(), 0, tc.label);
      } finally {
        await harness.dispose();
      }
    }
  });

  await t.test("TARGET_OCCUPIED and TARGET_UNOBSERVED stay clean without redundant waypoint boilerplate", async () => {
    const targetCases = [
      {
        label: "TARGET_OCCUPIED target cell",
        observe: [
          ...flatWorldObservations({
            minX: -4,
            maxX: 8,
            minZ: -4,
            maxZ: 4,
            floorY: 63,
            airTop: 66,
          }),
          blockStateObservation({ x: 6, y: 64, z: 0 }, "stone", {}, { observedAt: NAVIGATION_NOW + 1 }),
        ],
        solid: (x: number, y: number, z: number) => y === 63 || (x === 6 && y === 64 && z === 0),
        ignoreSampleCells: false,
        target: { x: 6, y: 64, z: 0 },
        expectedDiag: /TARGET_OCCUPIED:/, expectedReason: "no_path_geometry",
      },
      {
        label: "TARGET_UNOBSERVED target cell",
        observe: flatWorldObservations({
          minX: -2,
          maxX: 20,
          minZ: -4,
          maxZ: 4,
          floorY: 63,
          airTop: 66,
        }),
        solid: (_x: number, y: number) => y === 63,
        ignoreSampleCells: true,
        target: { x: 18, y: 64, z: 0 },
        expectedDiag: /TARGET_UNOBSERVED:/, expectedReason: "maxSearchEdges",
      },
    ] as const;
    for (const tc of targetCases) {
      const harness = await createNavigationHarness();
      try {
        await harness.observe(tc.observe);
        const body = createFakeBody({
          position: { x: 0.5, y: 64, z: 0.5 },
          solid: tc.solid,
          ignoreSampleCells: tc.ignoreSampleCells,
        });
        const navigation = createMinecraftNavigation({
          body,
          spatial: harness.memory,
          now: () => NAVIGATION_NOW + 2,
        });
        const result = await navigation.travelTo({
          delegationId: `travel-edges-target-${tc.label}`,
          target: { kind: "cell", position: tc.target },
          arrival: { kind: "exact" },
          budget: { maxSearchEdges: 24, maxWallTimeMs: 5_000 },
        });
        assert.equal(result.stopReason, tc.expectedReason, result.summary);
        if (tc.expectedReason === "no_path_geometry") {
          assert.equal(result.status, "NO_PATH", tc.label);
          assert.equal(result.budget.used.searchRuns, 0, tc.label);
        } else {
          assert.equal(result.status, "BUDGET_EXHAUSTED", tc.label);
          assert.match(result.summary, /searchEdges=\d+\/24/, tc.label);
        }
        assert.match(result.summary, tc.expectedDiag, `${tc.label}: ${result.summary}`);
        assert.doesNotMatch(result.summary, /no route found within/, `${tc.label}: ${result.summary}`);
        if (tc.ignoreSampleCells) {
          assert.match(result.summary, /routes only within observed spatial memory/, result.summary);
        }
        assert.doesNotMatch(result.summary, /editAuthorization/, `${tc.label}: ${result.summary}`);
      } finally {
        await harness.dispose();
      }
    }
  });

  await t.test("omits false dig 3D-branching claim and reports significant vertical offset on maxSearchEdges", async () => {
    const cases = [
      {
        label: "dig=true horizontal target +23y above feet",
        target: { x: 28, y: 87, z: 0 },
        arrival: { kind: "near" as const, metric: "horizontal" as const, radius: 8 },
        dig: true,
        expectedVertical: /target is \+23y from current feet \(y=64 -> target\.y=87; horizontal arrival does not search unobserved terrain above\/below the barrier\)/,
      },
      {
        label: "3d target -12y below feet",
        target: { x: 28, y: 52, z: 0 },
        arrival: { kind: "exact" as const },
        dig: false,
        expectedVertical: /target is -12y from current feet \(y=64 -> target\.y=52\)/,
      },
      {
        label: "small vertical offset +3y omits vertical note",
        target: { x: 28, y: 67, z: 0 },
        arrival: { kind: "exact" as const },
        dig: true,
        expectedVertical: null,
      },
    ] as const;

    for (const row of cases) {
      const harness = await createNavigationHarness();
      try {
        await harness.observe(
          flatWorldObservations({
            minX: -2,
            maxX: 30,
            minZ: -4,
            maxZ: 4,
            floorY: 63,
            airTop: 66,
          })
        );
        const body = createFakeBody({
          position: { x: 0.5, y: 64, z: 0.5 },
          solid: (_x, y) => y === 63 || y === row.target.y - 1,
        });
        const navigation = createMinecraftNavigation({
          body,
          spatial: harness.memory,
          now: () => NAVIGATION_NOW,
        });
        const result = await navigation.travelTo({
          delegationId: `travel-edges-vertical-${row.label}`,
          target: { kind: "cell", position: row.target },
          arrival: row.arrival,
          ...(row.dig ? { editAuthorization: { dig: true, maxEdits: 8 } } : {}),
          budget: { maxSearchEdges: 24, maxWallTimeMs: 5_000 },
        });
        assert.equal(result.status, "BUDGET_EXHAUSTED", `${row.label}: ${result.summary}`);
        assert.equal(result.stopReason, "maxSearchEdges", `${row.label}: ${result.summary}`);
        assert.doesNotMatch(result.summary, /3D route branches through rock/, `${row.label}: ${result.summary}`);
        if (row.expectedVertical !== null) {
          assert.match(result.summary, row.expectedVertical, `${row.label}: ${result.summary}`);
        } else {
          assert.doesNotMatch(result.summary, /from current feet/, `${row.label}: ${result.summary}`);
        }
      } finally {
        await harness.dispose();
      }
    }
  });
});

test("INC-042: minY edgePolicy with truncated boundaries returns NO_PATH_IN_MEMORY and climbing travel_to finds deep-dip FOUND routes", async (t) => {
  await t.test("searchRouteCandidate keeps NO_PATH_IN_MEMORY when boundariesTruncated and policy rejected edges", async () => {
    const harness = await createNavigationHarness();
    try {
      // Fully enclosed stone cave pocket: (0,57,0) is open, (1,54,0) is a 3-block
      // drop rejected by minY=55, and all surrounding perimeter walls are solid stone
      // so zero UNKNOWN boundaries exist while dense walls truncate boundaries.
      const obs = [];
      for (let x = -2; x <= 4; x += 1) {
        for (let z = -2; z <= 2; z += 1) {
          const isPocket = x === 0 && z === 0;
          const isDropColumn = x === 1 && z === 0;
          const isTarget = x === 3 && z === 0;
          for (let y = 52; y <= 63; y += 1) {
            let block = "stone";
            if (isPocket && y >= 57 && y <= 59) block = "air";
            else if (isDropColumn && y >= 54 && y <= 59) block = "air";
            else if (isTarget && y >= 60 && y <= 62) block = "air";
            obs.push(blockStateObservation({ x, y, z }, block));
          }
        }
      }
      await harness.observe(obs);
      const res = await harness.memory.searchRouteCandidate({
        dim: "overworld",
        body: { feet: { x: 0.5, y: 57, z: 0.5 }, width: 0.6, height: 1.8, pose: "standing" },
        target: { x: 3.5, y: 60, z: 0.5 },
        rules: harness.rules,
        arrival: { kind: "exact" },
        minY: 55,
        budget: { maxBoundaries: 2 },
        clock: () => NAVIGATION_NOW,
      });
      assert.equal(res.stats.boundariesTruncated, true, "fixture must truncate boundaries");
      assert.equal(res.status, "NO_PATH_IN_MEMORY", res.reason);
      assert.equal(res.reason, "descent_limit");
    } finally {
      await harness.dispose();
    }
  });

  await t.test("travelTo climbs out via a complete FOUND route that dips 3 blocks below feet.y", async () => {
    const harness = await createNavigationHarness();
    try {
      // Fully enclosed corridor: standing at (0, 57, 0); target is (7, 58, 0).
      // Solid stone walls at x=-1, x=8, z=-1, z=1 prevent UNKNOWN boundaries.
      // The only open corridor steps down 3 blocks to y=54 (x=1..3), then climbs
      // 1 block per step back up to y=58 at x=7.
      const floorFor = (x: number, z: number): number => {
        if (z !== 0 || x < 0 || x > 7) return 63;
        const floors = [56, 55, 54, 53, 54, 55, 56, 57];
        return floors[x] ?? 63;
      };
      const obs = [];
      for (let x = -1; x <= 8; x += 1) {
        for (let z = -1; z <= 1; z += 1) {
          const fy = floorFor(x, z);
          for (let y = 52; y <= 63; y += 1) {
            obs.push(blockStateObservation({ x, y, z }, y <= fy ? "stone" : "air"));
          }
        }
      }
      await harness.observe(obs);
      const body = createFakeBody({
        position: { x: 0.5, y: 57, z: 0.5 },
        solid: (x, y, z) => y <= floorFor(x, z),
      });
      const nav = createMinecraftNavigation({
        body,
        spatial: harness.memory,
        now: () => NAVIGATION_NOW + 2,
      });
      const res = await nav.travelTo({
        delegationId: "travel-deep-dip-found",
        target: { kind: "cell", position: { x: 7, y: 58, z: 0 } },
        arrival: { kind: "near", radius: 0.5 },
        budget: { maxActions: 24, maxWallTimeMs: 5_000 },
      });
      assert.equal(res.status, "ARRIVED", res.summary);
      assert.ok((res.lastPosition?.y ?? 0) >= 58, res.summary);
    } finally {
      await harness.dispose();
    }
  });
});

test("INC-043: wall-flush off-center body (|offset|=0.20) recovers from walk_waypoints blocked via cell centering", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(
      flatWorldObservations({
        minX: -1,
        maxX: 5,
        minZ: -2,
        maxZ: 2,
        floorY: 63,
        airTop: 67,
      })
    );
    // Exact Minecraft wall-flush coordinate: 0.30 (offset = 0.200 from 0.50).
    const baseBody = createFakeBody({
      position: { x: 0.3, y: 64, z: 0.3 },
      solid: (_x, y) => y === 63,
    });
    let walkCalls = 0;
    const body = {
      ...baseBody,
      actions: {
        ...baseBody.actions,
        walkWaypoints: async (request: Parameters<typeof baseBody.actions.walkWaypoints>[0]) => {
          walkCalls += 1;
          if (walkCalls === 1) {
            return {
              actionId: "walk-blocked-wallflush-1",
              actionType: "walk_waypoints",
              status: "failed",
              acceptedAt: NAVIGATION_NOW,
              startedAt: NAVIGATION_NOW,
              returnedAt: NAVIGATION_NOW + 50,
              sourceEpoch: 1,
              environmentRevision: "rev-1",
              worldIdentity: "world-1",
              worldGeneration: "gen-1",
              ownerId: "owner-1",
              dimension: "overworld",
              target: { kind: "path" },
              inputs: {},
              sdkOutcome: "returned",
              observedOutcome: "not_observed",
              stopReason: "blocked",
              expectedEffects: [],
              observedEffects: [],
              effectsKnown: true,
              attribution: "observed_but_unattributed",
              evidenceRefs: [],
              controlState: { releaseConfirmed: true, active: [] },
              summary: "walk_waypoints 0/4 reached; travelled=0.00; stop=blocked",
            } as never;
          }
          return baseBody.actions.walkWaypoints(request);
        },
      },
    };
    const nav = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW + 2,
    });
    const res = await nav.travelTo({
      delegationId: "travel-wallflush-blocked-recover",
      target: { kind: "feet", position: { x: 2.5, y: 64, z: 0.5 } },
      arrival: { kind: "near", radius: 0.5 },
    });
    assert.equal(res.status, "ARRIVED", res.summary);
    assert.ok(walkCalls >= 3, `expected blocked stop + center + arrive, got ${walkCalls}`);
  } finally {
    await harness.dispose();
  }
});

test("INC-044b: near travelTo targeting an occupied floor block anchors to standable top within caller radius", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(
      flatWorldObservations({
        minX: -1,
        maxX: 6,
        minZ: -2,
        maxZ: 2,
        floorY: 63,
        airTop: 67,
      })
    );
    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (_x, y) => y <= 63,
    });
    const nav = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW + 2,
    });
    // Caller targets floor block (4, 63, 0) with radius 1.0 (3d): (4, 64, 0) is
    // distance 1.0 <= radius and standable on top of the floor.
    const res = await nav.travelTo({
      delegationId: "travel-near-occupied-floor-anchor",
      target: { kind: "cell", position: { x: 4, y: 63, z: 0 } },
      arrival: { kind: "near", radius: 1.0, metric: "3d" },
    });
    assert.equal(res.status, "ARRIVED", res.summary);
    assert.ok(
      Math.hypot((res.lastPosition?.x ?? 0) - 4.5, (res.lastPosition?.y ?? 0) - 63, (res.lastPosition?.z ?? 0) - 0.5) <= 1.01,
      res.summary
    );

    // Autonomy boundary: when the only standable cell (4, 64, 0) is OUTSIDE the
    // caller's radius (0.5 < 1.0), near-anchoring must NOT override the target.
    body.setPosition({ x: 0.5, y: 64, z: 0.5 });
    const outsideRadius = await nav.travelTo({
      delegationId: "travel-near-occupied-outside-radius",
      target: { kind: "cell", position: { x: 4, y: 63, z: 0 } },
      arrival: { kind: "near", radius: 0.5, metric: "3d" },
    });
    assert.notEqual(outsideRadius.status, "ARRIVED", outsideRadius.summary);
    assert.ok(
      !outsideRadius.diagnostics.some((line) => line.includes("anchored near target")),
      JSON.stringify(outsideRadius.diagnostics)
    );
  } finally {
    await harness.dispose();
  }
});

test("INC-045b: exploreToward facing a fully observed solid wall reports BLOCKED no_path_geometry instead of unknown_boundary", async () => {
  const harness = await createNavigationHarness();
  try {
    const obs: ReturnType<typeof blockStateObservation>[] = [];
    for (let x = -2; x <= 6; x += 1) {
      for (let z = -3; z <= 3; z += 1) {
        obs.push(blockStateObservation({ x, y: 63, z }, "stone"));
        for (let y = 64; y <= 67; y += 1) {
          const isWall = x >= 2 || x === -2 || Math.abs(z) === 3 || y === 67;
          obs.push(blockStateObservation({ x, y, z }, isWall ? "stone" : "air"));
        }
      }
    }
    await harness.observe(obs);
    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (x, y, z) => y <= 63 || x >= 2 || x <= -2 || Math.abs(z) >= 3 || y >= 67,
    });
    const nav = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW + 3,
    });
    const res = await nav.exploreToward({
      delegationId: "explore-solid-wall-geometry",
      direction: "E",
      distance: 6,
      maxLateral: 1,
      unknownFrontierPolicy: "probe",
    });
    assert.equal(res.status, "BLOCKED", res.summary);
    assert.equal(res.stopReason, "no_path_geometry", res.summary);
  } finally {
    await harness.dispose();
  }
});

test("INC-048: descending travelTo that cannot reach deep target reports deepestReachable cell without redirecting", async () => {
  const harness = await createNavigationHarness();
  try {
    // Build an enclosed staircase descending EAST from (0,64,0) down to (3,61,0)
    // while target (-12,61,0) is sealed behind solid stone to the WEST so moving
    // east increases 3D distance (0 prefix segments) while (3,61,0) is deepestReachable.
    const obs: ReturnType<typeof blockStateObservation>[] = [];
    for (let x = -13; x <= 5; x += 1) {
      for (let z = -2; z <= 2; z += 1) {
        for (let y = 59; y <= 67; y += 1) {
          const isStairShaft =
            z === 0 &&
            x >= 0 &&
            x <= 3 &&
            y >= 64 - x &&
            y <= 66 - x + 1;
          const isSealedTarget = x === -12 && z === 0 && (y === 61 || y === 62);
          const isSolid = !isStairShaft && !isSealedTarget;
          obs.push(blockStateObservation({ x, y, z }, isSolid ? "stone" : "air"));
        }
      }
    }
    await harness.observe(obs);
    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (x, y, z) => {
        const isStairShaft =
          z === 0 &&
          x >= 0 &&
          x <= 3 &&
          y >= 64 - x &&
          y <= 66 - x + 1;
        const isSealedTarget = x === -12 && z === 0 && (y === 61 || y === 62);
        return !isStairShaft && !isSealedTarget;
      },
    });
    const nav = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW + 4,
    });
    const res = await nav.travelTo({
      delegationId: "travel-deep-unreachable-reports-deepest",
      target: { kind: "cell", position: { x: -12, y: 61, z: 0 } },
      arrival: { kind: "near", radius: 1, metric: "3d" },
    });
    assert.notEqual(res.status, "ARRIVED", res.summary);
    assert.equal(res.segments.length, 0, "must not silently redirect away from requested target");
    assert.match(res.summary, /deepestReachable=\(3,61,0\)/, res.summary);
  } finally {
    await harness.dispose();
  }
});

test("INC-011: explore_toward finish-line alignment avoids dead-zone unknown_boundary across cardinal, diagonal, step-up, wall, and ungrounded cases", async () => {
  const cases = [
    {
      name: "cardinal S 0.62m short of distance (exact live 29.38/30 dead-zone)",
      origin: { x: 0.5, y: 64, z: -0.88 },
      start: { x: 0.5, y: 64, z: -0.5 },
      direction: "S" as const,
      distance: 1,
      maxLateral: 1,
      onGround: true,
      stepUpZ: null as number | null,
      wallZ: null as number | null,
      expectedStatus: "STOPPED",
      expectedReason: "distance_met",
      minAlong: 0.5,
      maxAlong: 1.5,
    },
    {
      name: "cardinal E 0.73m short of distance (exact live 47.27/48 dead-zone)",
      origin: { x: 0.23, y: 64, z: 0.5 },
      start: { x: 0.5, y: 64, z: 0.5 },
      direction: "E" as const,
      distance: 1,
      maxLateral: 1,
      onGround: true,
      stepUpZ: null,
      wallZ: null,
      expectedStatus: "STOPPED",
      expectedReason: "distance_met",
      minAlong: 0.5,
      maxAlong: 1.5,
    },
    {
      name: "diagonal SE origin (0,0) distance 3 finishes cleanly without dead-zone",
      origin: { x: 0.0, y: 64, z: 0.0 },
      start: { x: 0.0, y: 64, z: 0.0 },
      direction: "SE" as const,
      distance: 3,
      maxLateral: 1,
      onGround: true,
      stepUpZ: null,
      wallZ: null,
      expectedStatus: "STOPPED",
      expectedReason: "distance_met",
      minAlong: 2.5,
      maxAlong: 3.5,
    },
    {
      name: "cardinal S 0.62m short with 1-block step up at final cell completes via step transition",
      origin: { x: 0.5, y: 64, z: -0.88 },
      start: { x: 0.5, y: 64, z: -0.5 },
      direction: "S" as const,
      distance: 1,
      maxLateral: 1,
      onGround: true,
      stepUpZ: 0,
      wallZ: null,
      expectedStatus: "STOPPED",
      expectedReason: "distance_met",
      minAlong: 0.5,
      maxAlong: 1.5,
    },
    {
      name: "cardinal S 0.62m short with solid wall at final cell reports BLOCKED no_path_geometry (not unknown_boundary)",
      origin: { x: 0.5, y: 64, z: -0.88 },
      start: { x: 0.5, y: 64, z: -0.5 },
      direction: "S" as const,
      distance: 1,
      maxLateral: 0,
      onGround: true,
      stepUpZ: null,
      wallZ: 0,
      expectedStatus: "BLOCKED",
      expectedReason: "no_path_geometry",
      minAlong: 0,
      maxAlong: 0.5,
    },
    {
      name: "cardinal S sub-cell feet (0.5,64,0.05) with origin z=-0.39 finishes cleanly instead of unexpected_found",
      origin: { x: 0.5, y: 64, z: -0.39 },
      start: { x: 0.5, y: 64, z: 0.05 },
      direction: "S" as const,
      distance: 1,
      maxLateral: 1,
      onGround: true,
      stepUpZ: null,
      wallZ: null,
      expectedStatus: "STOPPED",
      expectedReason: "distance_met",
      minAlong: 0.5,
      maxAlong: 1.5,
    },
    {
      name: "diagonal SE sub-cell feet (2.01,64,1.49) near finish finishes cleanly instead of unexpected_found",
      origin: { x: 1.6, y: 64, z: 1.08 },
      start: { x: 2.01, y: 64, z: 1.49 },
      direction: "SE" as const,
      distance: 1.2,
      maxLateral: 1,
      onGround: true,
      stepUpZ: null,
      wallZ: null,
      expectedStatus: "STOPPED",
      expectedReason: "distance_met",
      minAlong: 0.7,
      maxAlong: 1.7,
    },
    {
      name: "cardinal S off-center narrow maxLateral corridor keeps target in-corridor",
      origin: { x: 0.2, y: 64, z: -0.88 },
      start: { x: -0.25, y: 64, z: -0.5 },
      direction: "S" as const,
      distance: 1,
      maxLateral: 0.5,
      onGround: true,
      stepUpZ: null,
      wallZ: null,
      expectedStatus: "STOPPED",
      expectedReason: "distance_met",
      minAlong: 0.5,
      maxAlong: 1.5,
    },
    {
      name: "multi-segment cardinal S distance=10 (> MAX_SEGMENT_DISTANCE) with fractional origin crosses finish cleanly",
      origin: { x: 0.5, y: 64, z: -4.88 },
      start: { x: 0.5, y: 64, z: -4.5 },
      direction: "S" as const,
      distance: 10,
      maxLateral: 1,
      onGround: true,
      stepUpZ: null,
      wallZ: null,
      expectedStatus: "STOPPED",
      expectedReason: "distance_met",
      minAlong: 9.5,
      maxAlong: 10.5,
    },
    {
      name: "not grounded at distance reports BLOCKED not_grounded instead of unknown_boundary or false distance_met",
      origin: { x: 0.5, y: 64, z: -0.1 },
      start: { x: 0.5, y: 64, z: 0.5 },
      direction: "S" as const,
      distance: 1,
      maxLateral: 1,
      onGround: false,
      stepUpZ: null,
      wallZ: null,
      expectedStatus: "BLOCKED",
      expectedReason: "not_grounded",
      minAlong: 0.5,
      maxAlong: 1.5,
    },
  ];

  for (const tc of cases) {
    const harness = await createNavigationHarness();
    try {
      const obs: ReturnType<typeof blockStateObservation>[] = [];
      for (let x = -3; x <= 8; x += 1) {
        for (let z = -6; z <= 8; z += 1) {
          const floorY = tc.stepUpZ !== null && z >= tc.stepUpZ ? 64 : 63;
          for (let y = 63; y <= 67; y += 1) {
            const isWall = tc.wallZ !== null && z >= tc.wallZ && y >= 64 && y <= 66;
            const isSolid = y <= floorY || isWall;
            obs.push(blockStateObservation({ x, y, z }, isSolid ? "stone" : "air"));
          }
        }
      }
      await harness.observe(obs);
      const body = createFakeBody({
        position: tc.start,
        grounded: tc.onGround,
        solid: (x, y, z) => {
          const floorY = tc.stepUpZ !== null && z >= tc.stepUpZ ? 64 : 63;
          const isWall = tc.wallZ !== null && z >= tc.wallZ && y >= 64 && y <= 66;
          return y <= floorY || isWall;
        },
      });
      const nav = createMinecraftNavigation({
        body,
        spatial: harness.memory,
        now: () => NAVIGATION_NOW + 10,
      });
      const res = await nav.exploreToward({
        delegationId: `inc-011-${tc.name}`,
        direction: tc.direction,
        distance: tc.distance,
        maxLateral: tc.maxLateral,
        origin: tc.origin,
        unknownFrontierPolicy: "probe",
      });
      assert.equal(res.status, tc.expectedStatus, `${tc.name}: ${res.summary}`);
      assert.equal(res.stopReason, tc.expectedReason, `${tc.name}: ${res.summary}`);
      assert.ok(
        res.progress.along >= tc.minAlong - 1e-6 && res.progress.along <= tc.maxAlong + 1e-6,
        `${tc.name}: expected along in [${tc.minAlong}, ${tc.maxAlong}], got ${res.progress.along} (${res.summary})`
      );
    } finally {
      await harness.dispose();
    }
  }
});

test("INC-013: land navigation detours around observed water/lava, rejects flooded corridors without stepping in, and still allows bridges/jumps/flat dry exits", async () => {
  const cases = [
    {
      name: "detours on dry land around flooded 2-block puddle instead of walking into water",
      start: { x: 0.5, y: 64, z: 0.5 },
      target: { x: 5, y: 64, z: 0 },
      blockAt: (x: number, y: number, z: number) => {
        if (y <= 63) return "stone";
        if ((x === 2 || x === 3) && y === 64 && z === 0) return "water";
        return "air";
      },
      expectedStatus: "ARRIVED" as const,
      expectedReason: "arrived",
      forbidWaterCell: { x: 2, y: 64, z: 0 },
      summaryPattern: /ARRIVED/,
    },
    {
      name: "flooded enclosed corridor stops on dry ground with water diagnostic instead of entering water",
      start: { x: 0.5, y: 64, z: 0.5 },
      target: { x: 5, y: 64, z: 0 },
      blockAt: (x: number, y: number, z: number) => {
        if (y <= 63) return "stone";
        if (z !== 0 || x <= -1) return "stone";
        if (x >= 2 && x <= 4 && y === 64 && z === 0) return "water";
        return "air";
      },
      expectedStatus: "NO_PATH" as const,
      expectedReason: "no_path_geometry",
      forbidWaterCell: { x: 2, y: 64, z: 0 },
      summaryPattern: /route enters water at \(2,64,0\)/,
    },
    {
      name: "lava-blocked enclosed corridor stops on dry ground with lava diagnostic",
      start: { x: 0.5, y: 64, z: 0.5 },
      target: { x: 5, y: 64, z: 0 },
      blockAt: (x: number, y: number, z: number) => {
        if (y <= 63) return "stone";
        if (z !== 0 || x <= -1) return "stone";
        if (x >= 2 && x <= 4 && y === 64 && z === 0) return "lava";
        return "air";
      },
      expectedStatus: "NO_PATH" as const,
      expectedReason: "no_path_geometry",
      forbidWaterCell: { x: 2, y: 64, z: 0 },
      summaryPattern: /route enters lava hazard at \(2,64,0\)/,
    },
    {
      name: "flooded +1y step-up starting in water is rejected instead of failing in walk_waypoints",
      start: { x: 0.5, y: 64, z: 0.5 },
      target: { x: 1, y: 65, z: 0 },
      blockAt: (x: number, y: number, z: number) => {
        if (z !== 0 || x <= -1) return "stone";
        if (x === 0 && y === 64) return "water";
        if (x >= 1 && y === 64) return "stone";
        if (y <= 63) return "stone";
        return "air";
      },
      expectedStatus: "NO_PATH" as const,
      expectedReason: "no_path_geometry",
      forbidWaterCell: null,
      summaryPattern: /route enters water at \(0,64,0\)/,
    },
    {
      name: "dry bridge above water and flat step out of shallow water onto dry land remain allowed",
      start: { x: 0.5, y: 64, z: 0.5 },
      target: { x: 3, y: 64, z: 0 },
      blockAt: (x: number, y: number, z: number) => {
        if (z !== 0) return "stone";
        if (x === 0 && y === 64) return "water";
        if (x === 2 && y === 62) return "water";
        if (y <= 63) return "stone";
        return "air";
      },
      expectedStatus: "ARRIVED" as const,
      expectedReason: "arrived",
      forbidWaterCell: null,
      summaryPattern: /ARRIVED/,
    },
  ];

  for (const tc of cases) {
    const harness = await createNavigationHarness();
    try {
      const obs: ReturnType<typeof blockStateObservation>[] = [];
      for (let x = -1; x <= 6; x += 1) {
        for (let z = -2; z <= 2; z += 1) {
          for (let y = 62; y <= 67; y += 1) {
            obs.push(blockStateObservation({ x, y, z }, tc.blockAt(x, y, z)));
          }
        }
      }
      await harness.observe(obs);
      const body = createFakeBody({
        position: tc.start,
        solid: (x, y, z) => tc.blockAt(x, y, z) === "stone",
        ignoreSampleCells: true,
      });
      const nav = createMinecraftNavigation({
        body,
        spatial: harness.memory,
        now: () => NAVIGATION_NOW + 20,
      });
      const res = await nav.travelTo({
        delegationId: `inc-013-${tc.name}`,
        target: { kind: "cell", position: tc.target },
        arrival: { kind: "exact" },
      });
      assert.equal(res.status, tc.expectedStatus, `${tc.name}: ${res.summary}`);
      assert.equal(res.stopReason, tc.expectedReason, `${tc.name}: ${res.summary}`);
      assert.match(res.summary, tc.summaryPattern, `${tc.name}: ${res.summary}`);
      if (tc.forbidWaterCell !== null) {
        const entered = res.trace.some(
          (pt) =>
            Math.floor(pt.x) === tc.forbidWaterCell!.x &&
            Math.floor(pt.y) === tc.forbidWaterCell!.y &&
            Math.floor(pt.z) === tc.forbidWaterCell!.z
        );
        assert.equal(entered, false, `${tc.name}: trace must not enter fluid cell (${JSON.stringify(res.trace)})`);
      }
    } finally {
      await harness.dispose();
    }
  }

  // Direct spatial search seam: jumping over a 1-block recessed water stream onto dry land remains FOUND.
  const jumpHarness = await createNavigationHarness();
  try {
    const obs: ReturnType<typeof blockStateObservation>[] = [];
    for (let x = -1; x <= 5; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        for (let y = 62; y <= 67; y += 1) {
          const name =
            z !== 0 || x <= -1
              ? "stone"
              : x === 2 && y === 63
                ? "water"
                : y <= 63
                  ? "stone"
                  : "air";
          obs.push(blockStateObservation({ x, y, z }, name));
        }
      }
    }
    await jumpHarness.observe(obs);
    const search = await jumpHarness.memory.searchRouteCandidate({
      dim: "overworld",
      target: { x: 4.5, y: 64, z: 0.5 },
      body: { feet: { x: 0.5, y: 64, z: 0.5 }, width: 0.6, height: 1.8, pose: "standing" },
      rules: createMinecraftNavigationRules(),
      arrival: { kind: "exact" },
      allowed: ["walk", "step", "drop", "jump"],
      clock: () => NAVIGATION_NOW + 20,
    });
    assert.equal(search.status, "FOUND", search.reason);
    assert.ok(
      search.transitions.some((step) => step.kind === "jump" && step.to.x === 3.5 && step.to.y === 64),
      `expected jump over (2,63,0) water stream, got ${JSON.stringify(search.transitions)}`
    );
  } finally {
    await jumpHarness.dispose();
  }
});

test("INC-061: travel_to settles briefly airborne initial stance, skips settle in fluid, respects abort, and omits false dig hints or duplicate coords on non-editable blockers", async (t) => {
  await t.test("airborne initial stance settle, fluid skip, persistent airborne fallback, and abort", async () => {
    const cases = [
      {
        label: "mid-fall start (y=64.54 -> lands at y=64 after settle poll 1) settles and arrives",
        initialY: 64.54,
        landAfterSleeps: 1 as number | null,
        fluidKey: null as "self.in_water" | "self.in_lava" | null,
        abortOnSleep: false,
        expectedStatus: "ARRIVED" as const,
        expectedReason: "arrived",
        minSleeps: 1,
        maxSleeps: 2,
      },
      {
        label: "in-water ungrounded start skips landing settle polls immediately",
        initialY: 64.54,
        landAfterSleeps: null as number | null,
        fluidKey: "self.in_water" as const,
        abortOnSleep: false,
        expectedStatus: "NO_PATH" as const,
        expectedReason: "no_path_geometry",
        minSleeps: 0,
        maxSleeps: 0,
      },
      {
        label: "in-lava ungrounded start skips landing settle polls immediately",
        initialY: 64.54,
        landAfterSleeps: null as number | null,
        fluidKey: "self.in_lava" as const,
        abortOnSleep: false,
        expectedStatus: "NO_PATH" as const,
        expectedReason: "no_path_geometry",
        minSleeps: 0,
        maxSleeps: 0,
      },
      {
        label: "persistent airborne start exhausts bounded settle wait without fabricating ground",
        initialY: 64.54,
        landAfterSleeps: null as number | null,
        fluidKey: null,
        abortOnSleep: false,
        expectedStatus: "NO_PATH" as const,
        expectedReason: "no_path_geometry",
        minSleeps: 1,
        maxSleeps: 16,
      },
      {
        label: "abort during airborne initial landing settle cancels without moving",
        initialY: 64.54,
        landAfterSleeps: null as number | null,
        fluidKey: null,
        abortOnSleep: true,
        expectedStatus: "CANCELLED" as const,
        expectedReason: "cancelled",
        minSleeps: 1,
        maxSleeps: 1,
      },
    ];

    for (const tc of cases) {
      const harness = await createNavigationHarness();
      try {
        await harness.observe(
          flatWorldObservations({ minX: -1, maxX: 5, minZ: -2, maxZ: 2, floorY: 63, airTop: 67 })
        );
        let clock = NAVIGATION_NOW + 20;
        let captures = 0;
        let sleeps = 0;
        const base = createFakeBody({
          position: { x: 0.5, y: tc.initialY, z: 0.5 },
          solid: (_x, y) => y <= 63,
          ignoreSampleCells: true,
        });
        const wrappedBody: typeof base = {
          ...base,
          captureSnapshot(request) {
            captures += 1;
            const landed = tc.landAfterSleeps !== null && sleeps >= tc.landAfterSleeps;
            if (landed && base.position.y !== 64) {
              base.setPosition({ x: base.position.x, y: 64, z: base.position.z });
            }
            const snap = base.captureSnapshot(request);
            const observations = snap.observations.map((obs) =>
              obs.key === "self.on_ground"
                ? Object.freeze({ ...obs, value: Object.freeze({ type: "boolean" as const, value: landed }) })
                : obs
            );
            if (tc.fluidKey !== null) {
              observations.push(
                Object.freeze({
                  key: tc.fluidKey,
                  subject: { kind: "self" as const },
                  property: { namespace: "minecraft" as const, name: tc.fluidKey },
                  status: "observed" as const,
                  value: Object.freeze({ type: "boolean" as const, value: true }),
                  origin: "local_sensor" as const,
                  observedAt: clock,
                  method: "fixture",
                  evidenceRef: tc.fluidKey,
                })
              );
            }
            return Object.freeze({
              ...snap,
              captureId: `inc061-${captures}`,
              capturedAt: clock,
              observations: Object.freeze(observations),
            });
          },
        };
        const controller = new AbortController();
        const nav = createMinecraftNavigation({
          body: wrappedBody,
          spatial: harness.memory,
          now: () => clock,
          sleep: async (ms) => {
            sleeps += 1;
            clock += ms;
            if (tc.abortOnSleep) controller.abort();
          },
        });
        const target = { kind: "cell" as const, position: { x: 2, y: 64, z: 0 } };
        const res = await nav.travelTo({
          delegationId: `inc-061-${tc.label}`,
          target,
          arrival: { kind: "exact" },
          signal: controller.signal,
          budget: { perSegmentTimeoutMs: 500 },
        });
        assert.equal(res.status, tc.expectedStatus, `${tc.label}: ${res.summary}`);
        assert.equal(res.stopReason, tc.expectedReason, `${tc.label}: ${res.summary}`);
        assert.deepEqual(res.originalTarget, target, `${tc.label}: target must stay untouched`);
        assert.ok(
          sleeps >= tc.minSleeps && sleeps <= tc.maxSleeps,
          `${tc.label}: expected sleeps in [${tc.minSleeps}, ${tc.maxSleeps}], got ${sleeps}`
        );
        if (tc.expectedStatus !== "ARRIVED") {
          assert.equal(
            base.calls.walkWaypoints + base.calls.moveStep + base.calls.pressKeys,
            0,
            `${tc.label}: must not move when not landed/cancelled`
          );
          assert.equal(
            res.summary.includes("editAuthorization not supplied"),
            false,
            `${tc.label}: start-support/cancel must not emit dig hint (${res.summary})`
          );
        }
      } finally {
        await harness.dispose();
      }
    }
  });

  await t.test("non-editable fluid/start-support blockers suppress false dig hint and duplicate coordinates while solid/gap hints stay intact", async () => {
    const cases = [
      {
        label: "lava hazard omits dig hint and duplicate coord",
        start: { x: 0.5, y: 64, z: 0.5 },
        target: { x: 4, y: 64, z: 0 },
        blockAt: (x: number, y: number, z: number) => {
          if (y <= 63) return "stone";
          if (z !== 0 || x <= -1) return "stone";
          if (x >= 2 && x <= 3 && y === 64 && z === 0) return "lava";
          return "air";
        },
        expectMatch: /route enters lava hazard at \(2,64,0\) \(\(1,64,0\)->\(2,64,0\)\)/,
        forbidMatch: /at \(2,64,0\) at \(2,64,0\)|editAuthorization not supplied/,
      },
      {
        label: "water corridor omits dig hint and duplicate coord",
        start: { x: 0.5, y: 64, z: 0.5 },
        target: { x: 4, y: 64, z: 0 },
        blockAt: (x: number, y: number, z: number) => {
          if (y <= 63) return "stone";
          if (z !== 0 || x <= -1) return "stone";
          if (x >= 2 && x <= 3 && y === 64 && z === 0) return "water";
          return "air";
        },
        expectMatch: /route enters water at \(2,64,0\).*\(\(1,64,0\)->\(2,64,0\)\)/,
        forbidMatch: /at \(2,64,0\) \(\(1,64,0\)|editAuthorization not supplied/,
      },
      {
        label: "unsupported start position omits dig/bridge hint and duplicate coord",
        start: { x: 0.5, y: 64.54, z: 0.5 },
        target: { x: 2, y: 64, z: 0 },
        blockAt: (_x: number, y: number) => (y === 63 ? "stone" : "air"),
        expectMatch: /no standable support beneath start position \(0,64,0\) \(\(0,64,0\)->/,
        forbidMatch: /at \(0,64,0\)|editAuthorization not supplied|bridgeItems/,
      },
      {
        label: "solid stone wall retains dig authorization hint",
        start: { x: 0.5, y: 64, z: 0.5 },
        target: { x: 3, y: 64, z: 0 },
        blockAt: (x: number, y: number, z: number) => {
          if (y <= 63) return "stone";
          if (z !== 0 || x <= -1) return "stone";
          if (x === 2 && (y === 64 || y === 65) && z === 0) return "stone";
          return "air";
        },
        expectMatch: /editAuthorization not supplied.*dig: true/,
        forbidMatch: /bridgeItems/,
      },
      {
        label: "destination gap retains bridge authorization hint without duplicate coord",
        start: { x: 0.5, y: 64, z: 0.5 },
        target: { x: 3, y: 64, z: 0 },
        blockAt: (x: number, y: number, z: number) => {
          if (x === 2 && z === 0) return y <= 58 ? "stone" : "air";
          if (y === 63) return "stone";
          if (y >= 64 && Math.abs(x) + Math.abs(z) === 1 && x !== 1) return "stone";
          if (z !== 0 || x <= -1) return "stone";
          return "air";
        },
        expectMatch: /bridgeItems.*missing support at \(2,63,0\)/,
        forbidMatch: /at \(2,63,0\) at \(2,63,0\)|dig: true/,
      },
    ];

    for (const tc of cases) {
      const harness = await createNavigationHarness();
      try {
        const obs: ReturnType<typeof blockStateObservation>[] = [];
        for (let x = -1; x <= 5; x += 1) {
          for (let z = -2; z <= 2; z += 1) {
            for (let y = 58; y <= 67; y += 1) {
              obs.push(blockStateObservation({ x, y, z }, tc.blockAt(x, y, z)));
            }
          }
        }
        await harness.observe(obs);
        const body = createFakeBody({
          position: tc.start,
          solid: (x, y, z) => tc.blockAt(x, y, z) === "stone",
          grounded: true,
          ignoreSampleCells: true,
        });
        const nav = createMinecraftNavigation({
          body,
          spatial: harness.memory,
          now: () => NAVIGATION_NOW + 20,
        });
        const res = await nav.travelTo({
          delegationId: `inc-061-${tc.label}`,
          target: { kind: "cell", position: tc.target },
          allowedModes: ["walk", "step", "drop"],
          arrival: { kind: "exact" },
        });
        assert.equal(res.status, "NO_PATH", `${tc.label}: ${res.summary}`);
        assert.match(res.summary, tc.expectMatch, `${tc.label}: ${res.summary}`);
        assert.doesNotMatch(res.summary, tc.forbidMatch, `${tc.label}: ${res.summary}`);
      } finally {
        await harness.dispose();
      }
    }
  });
});

test("INC-062: travel_to settles mid-route and post-ingest airborne transitions without double-waiting, and bails early on mid-settle fluid or scope change", async () => {
  const cases = [
    {
      label: "mid-route airborne transition after grounded segment settles and arrives",
      mode: "mid-route" as const,
      expectedStatus: "ARRIVED" as const,
      expectedReason: "arrived",
      minSleeps: 1,
      maxSleeps: 2,
    },
    {
      label: "post-ingest airborne drift settles before search and arrives",
      mode: "post-ingest" as const,
      expectedStatus: "ARRIVED" as const,
      expectedReason: "arrived",
      minSleeps: 1,
      maxSleeps: 2,
    },
    {
      label: "mid-settle entry into water bails after first poll instead of exhausting wait",
      mode: "mid-settle-water" as const,
      expectedStatus: "NO_PATH" as const,
      expectedReason: "no_path_geometry",
      minSleeps: 1,
      maxSleeps: 1,
    },
    {
      label: "scope change during airborne settle aborts immediately with FAILED scope_changed",
      mode: "mid-settle-scope" as const,
      expectedStatus: "FAILED" as const,
      expectedReason: "scope_changed",
      minSleeps: 1,
      maxSleeps: 1,
    },
    {
      label: "ungrounded walk end does not trigger a second consecutive settle wait in runLoop",
      mode: "no-double-wait" as const,
      expectedStatus: "NO_PATH" as const,
      expectedReason: "no_path_geometry",
      minSleeps: 5,
      maxSleeps: 5,
    },
  ];

  for (const tc of cases) {
    const harness = await createNavigationHarness();
    try {
      await harness.observe(
        flatWorldObservations({ minX: -1, maxX: 6, minZ: -2, maxZ: 2, floorY: 63, airTop: 67 })
      );
      let clock = NAVIGATION_NOW + 20;
      let captures = 0;
      let sleeps = 0;
      let walks = 0;
      let walkEndCapture = Number.POSITIVE_INFINITY;
      let currentDim = "overworld";
      const base = createFakeBody({
        position: { x: 0.5, y: tc.mode === "mid-settle-water" || tc.mode === "mid-settle-scope" ? 64.54 : 64, z: 0.5 },
        solid: (_x, y) => y <= 63,
        ignoreSampleCells: true,
      });
      const wrappedBody: typeof base = {
        ...base,
        actions: {
          ...base.actions,
          async walkWaypoints(req) {
            walks += 1;
            const shortened =
              (tc.mode === "mid-route" || tc.mode === "no-double-wait") &&
              walks === 1 &&
              req.waypoints.length > 1
                ? { ...req, waypoints: [req.waypoints[0]!], continueWindow: undefined }
                : req;
            const receipt = await base.actions.walkWaypoints(shortened);
            if (walks === 1) walkEndCapture = captures;
            return receipt;
          },
        },
        captureSnapshot(request) {
          captures += 1;
          let onGround = true;
          let inWater = false;
          if (tc.mode === "mid-route") {
            // Capture walkEndCapture + 1 is executePlan's post-move check (grounded); loop 2 starts at walkEndCapture + 2 (airborne until 1 sleep).
            if (captures >= walkEndCapture + 2 && sleeps === 0) {
              onGround = false;
              base.setPosition({ x: 1.5, y: 64.54, z: 0.5 });
            } else if (captures >= walkEndCapture + 2 && sleeps >= 1 && base.position.y !== 64) {
              base.setPosition({ x: 1.5, y: 64, z: 0.5 });
            }
          } else if (tc.mode === "no-double-wait") {
            // Walk 1 ends permanently airborne at walkEndCapture + 1; executePlan waits 5x100ms, loop 2 must not wait again.
            if (captures >= walkEndCapture + 1) {
              onGround = false;
              base.setPosition({ x: 1.5, y: 64.54, z: 0.5 });
            }
          } else if (tc.mode === "post-ingest") {
            // Capture 1 (pre-ingest) is grounded; capture 2 (post-ingest refresh) drifts airborne until 1 sleep passes.
            if (captures >= 2 && sleeps === 0) {
              onGround = false;
              base.setPosition({ x: 0.5, y: 64.54, z: 0.5 });
            } else if (sleeps >= 1 && base.position.y !== 64) {
              base.setPosition({ x: 0.5, y: 64, z: 0.5 });
            }
          } else if (tc.mode === "mid-settle-water") {
            onGround = false;
            inWater = sleeps >= 1;
          } else if (tc.mode === "mid-settle-scope") {
            onGround = false;
          }
          const snap = base.captureSnapshot(request);
          const observations = snap.observations.map((obs) =>
            obs.key === "self.on_ground"
              ? Object.freeze({ ...obs, value: Object.freeze({ type: "boolean" as const, value: onGround }) })
              : obs
          );
          if (inWater) {
            observations.push(
              Object.freeze({
                key: "self.in_water",
                subject: { kind: "self" as const },
                property: { namespace: "minecraft" as const, name: "self.in_water" },
                status: "observed" as const,
                value: Object.freeze({ type: "boolean" as const, value: true }),
                origin: "local_sensor" as const,
                observedAt: clock,
                method: "fixture",
                evidenceRef: "self.in_water",
              })
            );
          }
          return Object.freeze({
            ...snap,
            dimension: currentDim,
            captureId: `inc062-${captures}`,
            capturedAt: clock,
            observations: Object.freeze(observations),
          });
        },
        readEnvironmentIdentity() {
          return Object.freeze({ ...base.readEnvironmentIdentity(), dimension: currentDim });
        },
      };
      const nav = createMinecraftNavigation({
        body: wrappedBody,
        spatial: harness.memory,
        now: () => clock,
        sleep: async (ms) => {
          sleeps += 1;
          clock += ms;
          if (tc.mode === "mid-settle-scope") currentDim = "the_nether";
        },
      });
      const res = await nav.travelTo({
        delegationId: `inc-062-${tc.label}`,
        target: { kind: "cell", position: { x: 3, y: 64, z: 0 } },
        arrival: { kind: "exact" },
        budget: { perSegmentTimeoutMs: 500 },
      });
      assert.equal(res.status, tc.expectedStatus, `${tc.label}: ${res.summary}`);
      assert.equal(res.stopReason, tc.expectedReason, `${tc.label}: ${res.summary}`);
      assert.ok(
        sleeps >= tc.minSleeps && sleeps <= tc.maxSleeps,
        `${tc.label}: expected sleeps in [${tc.minSleeps}, ${tc.maxSleeps}], got ${sleeps}`
      );
    } finally {
      await harness.dispose();
    }
  }
});

test("INC-063: land navigation detours around observed fire/magma_block hazards, allows stepping off a hazard start, and omits false dig hints on hazard/edge stops", async (t) => {
  await t.test("travel_to detours around fire/magma_block, reports clean non-diggable hazard boundary in enclosed corridors, and allows stepping off a hazard start", async () => {
    const cases = [
      {
        label: "detours around fire block in open corridor",
        start: { x: 0.5, y: 64, z: 0.5 },
        target: { x: 4, y: 64, z: 0 },
        blockAt: (x: number, y: number, z: number) => {
          if (y <= 63) return "stone";
          if (x === 2 && y === 64 && z === 0) return "fire";
          return "air";
        },
        expectedStatus: "ARRIVED" as const,
        forbidFootCell: { x: 2, y: 64, z: 0 },
        expectMatch: /ARRIVED/,
        forbidMatch: /editAuthorization not supplied/,
      },
      {
        label: "detours around magma_block floor in open corridor",
        start: { x: 0.5, y: 64, z: 0.5 },
        target: { x: 4, y: 64, z: 0 },
        blockAt: (x: number, y: number, z: number) => {
          if (x === 2 && y === 63 && z === 0) return "magma_block";
          if (y <= 63) return "stone";
          return "air";
        },
        expectedStatus: "ARRIVED" as const,
        forbidFootCell: { x: 2, y: 64, z: 0 },
        expectMatch: /ARRIVED/,
        forbidMatch: /editAuthorization not supplied/,
      },
      {
        label: "enclosed fire corridor stops with fire hazard detail and no dig hint or duplicate coord",
        start: { x: 0.5, y: 64, z: 0.5 },
        target: { x: 4, y: 64, z: 0 },
        blockAt: (x: number, y: number, z: number) => {
          if (y <= 63) return "stone";
          if (z !== 0 || x <= -1) return "stone";
          if (x >= 2 && x <= 3 && y === 64 && z === 0) return "fire";
          return "air";
        },
        expectedStatus: "NO_PATH" as const,
        forbidFootCell: { x: 2, y: 64, z: 0 },
        expectMatch: /route enters fire hazard at \(2,64,0\) \(\(1,64,0\)->\(2,64,0\)\)/,
        forbidMatch: /at \(2,64,0\) at \(2,64,0\)|editAuthorization not supplied/,
      },
      {
        label: "enclosed magma_block floor corridor stops with magma_block hazard detail and no dig hint",
        start: { x: 0.5, y: 64, z: 0.5 },
        target: { x: 4, y: 64, z: 0 },
        blockAt: (x: number, y: number, z: number) => {
          if (x >= 2 && x <= 3 && y === 63 && z === 0) return "magma_block";
          if (y <= 63) return "stone";
          if (z !== 0 || x <= -1) return "stone";
          return "air";
        },
        expectedStatus: "NO_PATH" as const,
        forbidFootCell: { x: 2, y: 64, z: 0 },
        expectMatch: /route enters magma_block hazard at \(2,63,0\) \(\(1,64,0\)->\(2,64,0\)\)/,
        forbidMatch: /at \(2,63,0\) at \(2,63,0\)|editAuthorization not supplied/,
      },
      {
        label: "starting on fire still routes off onto safe stone",
        start: { x: 0.5, y: 64, z: 0.5 },
        target: { x: 2, y: 64, z: 0 },
        blockAt: (x: number, y: number, z: number) => {
          if (x === 0 && y === 64 && z === 0) return "fire";
          if (y <= 63) return "stone";
          if (z !== 0 || x <= -1) return "stone";
          return "air";
        },
        expectedStatus: "ARRIVED" as const,
        forbidFootCell: null,
        expectMatch: /ARRIVED/,
        forbidMatch: /editAuthorization not supplied/,
      },
      {
        label: "step-up escape from fire start onto safe elevated stone succeeds",
        start: { x: 0.5, y: 64, z: 0.5 },
        target: { x: 2, y: 65, z: 0 },
        blockAt: (x: number, y: number, z: number) => {
          if (x === 0 && y === 64 && z === 0) return "fire";
          if (x >= 1 && y === 64 && z === 0) return "stone";
          if (y <= 63) return "stone";
          if (z !== 0 || x <= -1) return "stone";
          return "air";
        },
        expectedStatus: "ARRIVED" as const,
        forbidFootCell: null,
        expectMatch: /ARRIVED/,
        forbidMatch: /editAuthorization not supplied/,
      },
      {
        label: "dry bridge ledge beside lava at floorY remains traversable without false lava_contact",
        start: { x: 0.5, y: 64, z: 0.25 },
        target: { x: 2, y: 64, z: 0 },
        blockAt: (x: number, y: number, z: number) => {
          if (y === 63 && z === -1) return "lava";
          if (y <= 63) return "stone";
          if (z > 0 || x <= -1) return "stone";
          return "air";
        },
        expectedStatus: "ARRIVED" as const,
        forbidFootCell: null,
        expectMatch: /ARRIVED/,
        forbidMatch: /lava_contact|route enters lava/,
      },
      {
        label: "mixed water and fire in same destination column prioritizes fire hazard over water",
        start: { x: 0.5, y: 64, z: 0.5 },
        target: { x: 4, y: 64, z: 0 },
        blockAt: (x: number, y: number, z: number) => {
          if (y <= 63) return "stone";
          if (z !== 0 || x <= -1) return "stone";
          if (x >= 2 && x <= 3 && y === 64 && z === 0) return "water";
          if (x >= 2 && x <= 3 && y === 65 && z === 0) return "fire";
          return "air";
        },
        expectedStatus: "NO_PATH" as const,
        forbidFootCell: { x: 2, y: 64, z: 0 },
        expectMatch: /route enters fire hazard at \(2,65,0\) \(\(1,64,0\)->\(2,64,0\)\)/,
        forbidMatch: /route enters water|editAuthorization not supplied/,
      },
    ];

    for (const tc of cases) {
      const harness = await createNavigationHarness();
      try {
        const obs: ReturnType<typeof blockStateObservation>[] = [];
        for (let x = -1; x <= 5; x += 1) {
          for (let z = -2; z <= 2; z += 1) {
            for (let y = 62; y <= 67; y += 1) {
              obs.push(blockStateObservation({ x, y, z }, tc.blockAt(x, y, z)));
            }
          }
        }
        await harness.observe(obs);
        const plannedWaypoints: Array<{ x: number; y: number; z: number }> = [];
        const base = createFakeBody({
          position: tc.start,
          solid: (x, y, z) => {
            const name = tc.blockAt(x, y, z);
            return name === "stone" || name === "magma_block";
          },
          ignoreSampleCells: true,
        });
        const body: typeof base = {
          ...base,
          actions: {
            ...base.actions,
            async walkWaypoints(req) {
              plannedWaypoints.push(...req.waypoints);
              return base.actions.walkWaypoints(req);
            },
          },
        };
        const nav = createMinecraftNavigation({
          body,
          spatial: harness.memory,
          now: () => NAVIGATION_NOW + 20,
        });
        const res = await nav.travelTo({
          delegationId: `inc-063-${tc.label}`,
          target: { kind: "cell", position: tc.target },
          arrival: { kind: "exact" },
        });
        assert.equal(res.status, tc.expectedStatus, `${tc.label}: ${res.summary}`);
        assert.match(res.summary, tc.expectMatch, `${tc.label}: ${res.summary}`);
        assert.doesNotMatch(res.summary, tc.forbidMatch, `${tc.label}: ${res.summary}`);
        if (tc.forbidFootCell !== null) {
          const entered = [...res.trace, ...plannedWaypoints].some(
            (pt) =>
              Math.floor(pt.x) === tc.forbidFootCell!.x &&
              Math.floor(pt.y) === tc.forbidFootCell!.y &&
              Math.floor(pt.z) === tc.forbidFootCell!.z
          );
          assert.equal(
            entered,
            false,
            `${tc.label}: route/waypoints must not enter hazard cell (waypoints=${JSON.stringify(plannedWaypoints)})`
          );
        }
      } finally {
        await harness.dispose();
      }
    }
  });

  await t.test("explore_toward suppresses false dig hint on preflight/walk hazard and edge stops while retaining it on solid obstructions", async () => {
    const cases = [
      {
        label: "preflight hazard fire suppresses dig hint",
        walkSummary: "the first waypoint is not safely reachable: hazard (pos=(0.50,64.00,0.50) hazard fire at (1,64,0))",
        stopReason: "hazard",
        expectDigHint: false,
      },
      {
        label: "mid-walk hazard stop suppresses dig hint",
        walkSummary: "walk_waypoints 0/1 reached; travelled=0.10; stop=hazard (pos=(0.50,64.00,0.50) hazard fire at (1,64,0))",
        stopReason: "hazard",
        expectDigHint: false,
      },
      {
        label: "mid-walk edge stop suppresses dig hint",
        walkSummary: "walk_waypoints 0/1 reached; travelled=0.10; stop=edge (pos=(0.50,64.00,0.50) ahead (1,64,0) support=fire)",
        stopReason: "edge",
        expectDigHint: false,
      },
      {
        label: "preflight solid obstruction retains dig hint",
        walkSummary: "the first waypoint is not safely reachable: blocked (pos=(0.50,64.00,0.50) obstructed by cobblestone at (1,64,0))",
        stopReason: "blocked",
        expectDigHint: true,
      },
    ];

    for (const tc of cases) {
      const harness = await createNavigationHarness();
      try {
        await harness.observe(
          flatWorldObservations({ minX: -1, maxX: 6, minZ: -2, maxZ: 2, floorY: 63, airTop: 67 })
        );
        const base = createFakeBody({
          position: { x: 0.5, y: 64, z: 0.5 },
          solid: (_x, y) => y <= 63,
          ignoreSampleCells: true,
        });
        const wrappedBody: typeof base = {
          ...base,
          actions: {
            ...base.actions,
            async walkWaypoints(req) {
              const ok = await base.actions.walkWaypoints({ ...req, waypoints: [req.waypoints[0]!] });
              base.setPosition({ x: 0.5, y: 64, z: 0.5 });
              return Object.freeze({
                ...ok,
                status: "rejected" as const,
                stopReason: tc.stopReason,
                summary: tc.walkSummary,
                waypointProgress: Object.freeze({ reached: 0, total: req.waypoints.length }),
              });
            },
          },
        };
        const nav = createMinecraftNavigation({
          body: wrappedBody,
          spatial: harness.memory,
          now: () => NAVIGATION_NOW + 20,
        });
        const res = await nav.exploreToward({
          delegationId: `inc-063-explore-${tc.label}`,
          direction: "E",
          distance: 4,
          maxLateral: 1,
          unknownFrontierPolicy: "stop",
        });
        assert.equal(res.status, "BLOCKED", `${tc.label}: ${res.summary}`);
        assert.equal(
          res.summary.includes("editAuthorization not supplied"),
          tc.expectDigHint,
          `${tc.label}: ${res.summary}`
        );
      } finally {
        await harness.dispose();
      }
    }
  });

  await t.test("sub-cell drop verification rejects contact hazards and preserves lava > hazard > water priority", async () => {
    const cases = [
      {
        label: "drop through fire reports hazard_contact",
        y64Block: "air",
        y65Block: "fire",
        expectedCode: "hazard_contact",
        expectedDetail: /drop intersects fire/,
      },
      {
        label: "drop through water (y=64) and fire (y=65) prioritizes hazard_contact over water",
        y64Block: "water",
        y65Block: "fire",
        expectedCode: "hazard_contact",
        expectedDetail: /drop intersects fire/,
      },
      {
        label: "drop through water (y=64) and lava (y=65) prioritizes lava_contact over water",
        y64Block: "water",
        y65Block: "lava",
        expectedCode: "lava_contact",
        expectedDetail: /drop intersects lava/,
      },
    ];
    for (const tc of cases) {
      const harness = await createNavigationHarness();
      try {
        const obs: ReturnType<typeof blockStateObservation>[] = [];
        for (let x = -1; x <= 3; x += 1) {
          for (let z = -1; z <= 1; z += 1) {
            for (let y = 63; y <= 67; y += 1) {
              let name = y <= 63 ? "stone" : "air";
              if (x === 0 && y === 63 && z === 0) name = "acacia_fence";
              if (x === 1 && y === 64 && z === 0) name = tc.y64Block;
              if (x === 1 && y === 65 && z === 0) name = tc.y65Block;
              obs.push(
                blockStateObservation(
                  { x, y, z },
                  name,
                  name === "acacia_fence" ? { east: "true" } : {}
                )
              );
            }
          }
        }
        await harness.observe(obs);
        const verdict = await harness.memory.verifyRouteTransition({
          dim: "overworld",
          kind: "drop",
          from: { x: 1.06, y: 64.5, z: 0.5 },
          to: { x: 1.5, y: 64, z: 0.5 },
          body: { feet: { x: 1.06, y: 64.5, z: 0.5 }, width: 0.6, height: 1.8, pose: "standing" },
          rules: createMinecraftNavigationRules(),
          clock: () => NAVIGATION_NOW + 20,
        });
        assert.equal(verdict.status, "BLOCKED", `${tc.label}: ${JSON.stringify(verdict)}`);
        assert.equal(verdict.reasons[0]?.kind, tc.expectedCode, `${tc.label}: ${JSON.stringify(verdict.reasons)}`);
        assert.match(verdict.reasons[0]?.detail ?? "", tc.expectedDetail, `${tc.label}: ${JSON.stringify(verdict.reasons)}`);
      } finally {
        await harness.dispose();
      }
    }
  });
});

test("navigation front-loads edit-assist refusal when a held sword would wear and no tool was authorized", async (t) => {
  const blocks: ReturnType<typeof block>[] = [];
  for (let x = -1; x <= 4; x += 1) {
    for (let z = -1; z <= 1; z += 1) {
      for (let y = 62; y <= 67; y += 1) {
        const inCorridor = x >= 0 && x <= 3 && z === 0 && (y === 64 || y === 65);
        blocks.push(block(inCorridor ? x === 1 ? "dirt" : "air" : "bedrock", { x, y, z }));
      }
    }
  }

  for (const mode of ["travel_to", "explore_toward"] as const) {
    await t.test(mode, async (t) => {
      const transport = createActionTransport({
        blocks,
        items: [{ name: "iron_sword", count: 1, slot: 36 }, { name: "iron_shovel", count: 1, slot: 12 }],
      });
      const adapter = createActionAdapter(transport, { worldIdentity: ADAPTER_WORLD_IDENTITY, worldGeneration: GENERATION });
      const bot = await startActionAdapter(adapter, transport);
      bot.heldItem = bot.items[0];
      t.after(() => adapter.shutdown());
      const snapshot = adapter.captureSnapshot();
      const harness = await createSpatialHarness({ sourceEpoch: snapshot.sourceEpoch });
      t.after(() => harness.dispose());
      await harness.memory.initialize();
      const seeded = await harness.memory.ingestSnapshot({
        ...snapshot,
        observations: blocks.map((cell) => blockStateObservation(cell.position, cell.name, {}, { observedAt: snapshot.capturedAt })),
      });
      assert.ok(seeded.ok);
      const navigation = createMinecraftNavigation({ body: adapter, spatial: harness.memory });
      const request = {
        delegationId: `sword-wear-${mode}`,
        allowedModes: ["walk"] as const,
        editAuthorization: { dig: true, maxEdits: 4 },
      };
      const result = mode === "travel_to"
        ? await navigation.travelTo({
            ...request,
            target: { kind: "cell", position: { x: 3, y: 64, z: 0 } },
            arrival: { kind: "exact" },
          })
        : await navigation.exploreToward({ ...request, direction: "E", distance: 3, maxLateral: 0 });

      assert.match(
        result.summary.slice(0, 240),
        /edit_assist: refused to mine dirt at \(1,6[45],0\) with iron_sword \(costs 2 durability\/block\)/,
        result.summary
      );
      assert.match(result.summary, /edit_assist: refused to mine dirt.*; BLOCKED:/, result.summary);
      assert.deepEqual(bot.calls.filter(({ method }) => ["dig", "equip", "unequip"].includes(method)), []);
    });
  }
});

test("INC-066: travel_to surfaces edit-assist refusal diagnostics in summary detail when authorized digging is refused", async (t) => {
  const cases = [
    {
      label: "adjacent water hazard behind stone barrier surfaces refused-to-mine water diagnostic",
      items: [{ name: "iron_pickaxe", count: 1, slot: 36 }],
      blockAt: (x: number, y: number, z: number) => {
        if (y <= 63) return "stone";
        if (z !== 0 || y >= 66 || x < 0 || x > 3) return "stone";
        if (x === 1 && (y === 64 || y === 65)) return "stone";
        if (x === 2 && y === 65) return "water";
        return "air";
      },
      editAuthorization: { dig: true, maxEdits: 4, tool: { item: "iron_pickaxe" } },
      expectStatus: "NO_PATH" as const,
      expectMatch: /edit_assist: refused to mine \(1,6[45],0\): adjacent water hazard/,
      forbidMatch: /editAuthorization not supplied/,
    },
    {
      label: "bare-handed dig against stone barrier surfaces pickaxe-required refusal diagnostic",
      items: [] as { name: string; count: number; slot: number }[],
      blockAt: (x: number, y: number, z: number) => {
        if (y <= 63) return "stone";
        if (z !== 0 || y >= 66 || x < 0 || x > 3) return "stone";
        if (x === 1 && (y === 64 || y === 65)) return "stone";
        return "air";
      },
      editAuthorization: { dig: true, maxEdits: 4 },
      expectStatus: "NO_PATH" as const,
      expectMatch: /edit_assist: refused to mine stone at \(1,6[45],0\) bare-handed — pass editAuthorization\.tool: \{ item: "<pickaxe>" \} or \{ item: "empty" \} \(no drop\); BLOCKED:/,
      forbidMatch: /editAuthorization not supplied/,
    },
    {
      label: "holding cobblestone does not authorize the pickaxe in the backpack",
      items: [
        { name: "cobblestone", count: 4, slot: 36 },
        { name: "diamond_pickaxe", count: 1, slot: 12 },
      ],
      blockAt: (x: number, y: number, z: number) => {
        if (y <= 63) return "stone";
        if (z !== 0 || y >= 66 || x < 0 || x > 3) return "stone";
        if (x === 1 && (y === 64 || y === 65)) return "nether_bricks";
        return "air";
      },
      editAuthorization: { dig: true, maxEdits: 4 },
      expectStatus: "NO_PATH" as const,
      expectMatch: /edit_assist: refused to mine nether_bricks at \(1,6[45],0\) with cobblestone — pass editAuthorization\.tool: \{ item: "<pickaxe>" \} or \{ item: "empty" \} \(no drop\); BLOCKED:/,
      forbidMatch: /bare-handed|editAuthorization not supplied/,
    },
    {
      label: "unauthorized dig does not emit edit_assist diagnostic",
      items: [{ name: "iron_pickaxe", count: 1, slot: 36 }],
      blockAt: (x: number, y: number, z: number) => {
        if (y <= 63) return "stone";
        if (z !== 0 || y >= 66 || x < 0 || x > 3) return "stone";
        if (x === 1 && (y === 64 || y === 65)) return "stone";
        return "air";
      },
      editAuthorization: undefined,
      expectStatus: "NO_PATH" as const,
      expectMatch: /editAuthorization not supplied/,
      forbidMatch: /edit_assist:/,
    },
    {
      label: "authorized dig bypasses water-backed candidate 0, clears lastEditDiagnostic on applied edit, and omits edit_assist on ARRIVED",
      items: [{ name: "iron_pickaxe", count: 1, slot: 36 }],
      target: { x: 1, y: 64, z: 2 },
      blockAt: (x: number, y: number, z: number) => {
        if (y <= 63) return "stone";
        if (y >= 66 || x < 0 || x > 2 || z < 0 || z > 2) return "stone";
        if (x === 1 && z === 1 && (y === 64 || y === 65)) return "stone";
        if (x === 2 && z === 1 && y === 65) return "water";
        if (x === 0 && z === 1 && (y === 64 || y === 65)) return "stone";
        if (x === 1 && z === 0 && (y === 64 || y === 65)) return "stone";
        return "air";
      },
      editAuthorization: { dig: true, maxEdits: 4, tool: { item: "iron_pickaxe" } },
      expectStatus: "ARRIVED" as const,
      expectMatch: /ARRIVED.*edits=2/,
      forbidMatch: /edit_assist:|adjacent water hazard/,
    },
    {
      label: "cleared lastEditDiagnostic after applied edit does not leak stale water refusal into later bedrock stop",
      items: [{ name: "iron_pickaxe", count: 1, slot: 36 }],
      target: { x: 1, y: 64, z: 2 },
      blockAt: (x: number, y: number, z: number) => {
        if (y <= 63) return "stone";
        if (y >= 66 || x < 0 || x > 2 || z < 0 || z > 2) return "stone";
        if (x === 1 && z === 1 && (y === 64 || y === 65)) return "stone";
        if (x === 2 && z === 1 && y === 65) return "water";
        if (x === 0 && z === 1 && (y === 64 || y === 65)) return "stone";
        if (x === 1 && z === 0 && (y === 64 || y === 65)) return "stone";
        if (x === 1 && z === 2 && (y === 64 || y === 65)) return "bedrock";
        return "air";
      },
      editAuthorization: { dig: true, maxEdits: 4, tool: { item: "iron_pickaxe" } },
      expectStatus: "NO_PATH" as const,
      expectMatch: /bedrock/,
      forbidMatch: /adjacent water hazard/,
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const blocks = [];
      for (let x = -1; x <= 4; x += 1) {
        for (let z = -1; z <= 3; z += 1) {
          for (let y = 62; y <= 67; y += 1) {
            blocks.push(block(row.blockAt(x, y, z), { x, y, z }));
          }
        }
      }
      const transport = createActionTransport({ blocks, items: row.items });
      const adapter = createActionAdapter(transport, { worldIdentity: ADAPTER_WORLD_IDENTITY, worldGeneration: GENERATION });
      const bot = await startActionAdapter(adapter, transport);
      if (row.items[0]?.name === "cobblestone") bot.heldItem = bot.items[0];
      t.after(() => adapter.shutdown());
      const snapshot = adapter.captureSnapshot();
      const harness = await createSpatialHarness({ sourceEpoch: snapshot.sourceEpoch });
      t.after(() => harness.dispose());
      await harness.memory.initialize();
      const seeded = await harness.memory.ingestSnapshot({
        ...snapshot,
        observations: blocks.map((cell) => blockStateObservation(cell.position, cell.name, {}, { observedAt: snapshot.capturedAt })),
      });
      assert.ok(seeded.ok);
      const navigation = createMinecraftNavigation({ body: adapter, spatial: harness.memory });
      const result = await navigation.travelTo({
        delegationId: `inc-066-${row.label}`,
        target: { kind: "cell", position: row.target ?? { x: 3, y: 64, z: 0 } },
        arrival: { kind: "exact" },
        allowedModes: ["walk"],
        ...(row.editAuthorization === undefined ? {} : { editAuthorization: row.editAuthorization }),
      });
      assert.equal(result.status, row.expectStatus, `${row.label}: ${result.summary}`);
      assert.match(result.summary, row.expectMatch, result.summary);
      if (row.editAuthorization?.dig && row.editAuthorization.tool === undefined) {
        assert.equal(bot.calls.some(call => call.method === "equip" || call.method === "dig"), false);
        assert.ok(result.summary.slice(0, 240).includes('pass editAuthorization.tool: { item: "<pickaxe>" }'), result.summary);
      }
      assert.doesNotMatch(result.summary, row.forbidMatch, `${row.label}: ${result.summary}`);
    });
  }
});

test("travel_to settles stale onGround=true over open air on descending stairs before replanning", async () => {
  // Exact 3-high descending staircase + flat tunnel geometry from live run:
  // x=0: floor y=70 (feet y=71, air 71..73, ceiling stone 74)
  // x=1: floor y=69 (feet y=70, air 70..72, ceiling stone 73)
  // x=2: floor y=68 (feet y=69, air 69..71, ceiling stone 72)
  // x=3: stair bottom floor y=67 (feet y=68, air 68..70, ceiling stone 71)
  // x=4..5: flat tunnel floor y=67 (feet y=68, air 68..69, ceiling stone 70)
  const blockAt = (x: number, y: number, z: number): string => {
    if (z !== 0) return "stone";
    if (x === 0) return y >= 71 && y <= 73 ? "air" : "stone";
    if (x === 1) return y >= 70 && y <= 72 ? "air" : "stone";
    if (x === 2) return y >= 69 && y <= 71 ? "air" : "stone";
    if (x === 3) return y >= 68 && y <= 70 ? "air" : "stone";
    if (x >= 4 && x <= 5) return y >= 68 && y <= 69 ? "air" : "stone";
    return "stone";
  };

  const stairObservations = () => {
    const out = [];
    for (let x = -1; x <= 6; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        for (let y = 66; y <= 75; y += 1) {
          out.push(blockStateObservation({ x, y, z }, blockAt(x, y, z)));
        }
      }
    }
    return out;
  };

  const cases = [
    {
      label: "post-walk stale onGround=true over open air on descending stair settles onto real tread and arrives",
      mode: "post-walk-stale" as const,
      expectedStatus: "ARRIVED" as const,
      expectedReason: "arrived",
      minSleeps: 2,
      maxSleeps: 3,
      forbidSummary: /collision with stone at \(2, 72, 0\)/,
    },
    {
      label: "mid-route drift onto open air with stale onGround=true settles in runLoop and arrives",
      mode: "mid-route-stale" as const,
      expectedStatus: "ARRIVED" as const,
      expectedReason: "arrived",
      minSleeps: 1,
      maxSleeps: 2,
      forbidSummary: /collision with stone at \(2, 72, 0\)/,
    },
    {
      label: "persistent unsupported onGround=true over open air waits once without double-waiting",
      mode: "persistent-unsupported" as const,
      expectedStatus: "NO_PATH" as const,
      expectedReason: "no_path_geometry",
      minSleeps: 5,
      maxSleeps: 5,
      forbidSummary: null,
    },
    {
      label: "straddled stair lip supported by adjacent tread settles with 0 sleeps",
      mode: "straddled-lip" as const,
      expectedStatus: "ARRIVED" as const,
      expectedReason: "arrived",
      minSleeps: 0,
      maxSleeps: 0,
      forbidSummary: null,
    },
    {
      label: "unobserved cell below feet does not falsely trigger open-air settle wait",
      mode: "unobserved-below" as const,
      expectedStatus: "NO_PATH" as const,
      expectedReason: "no_path_geometry",
      minSleeps: 0,
      maxSleeps: 0,
      forbidSummary: null,
    },
  ];

  for (const tc of cases) {
    const harness = await createNavigationHarness();
    try {
      await harness.observe(stairObservations());
      let clock = NAVIGATION_NOW + 20;
      let captures = 0;
      let sleeps = 0;
      let walks = 0;
      let walkEndCapture = Number.POSITIVE_INFINITY;
      const base = createFakeBody({
        position: { x: 0.5, y: 71, z: 0.5 },
        solid: (x, y, z) => blockAt(x, y, z) !== "air",
        ignoreSampleCells: true,
      });
      const wrappedBody: typeof base = {
        ...base,
        readBlocks(positions) {
          return Object.freeze({
            dimension: "overworld",
            observedAt: clock,
            facts: Object.freeze(
              positions.map((pos) => {
                if (tc.mode === "unobserved-below" && pos.x === 1 && pos.y === 70 && pos.z === 0) {
                  return Object.freeze({
                    position: Object.freeze({ ...pos }),
                    status: "unobserved" as const,
                    block: null,
                    observedAt: clock,
                  });
                }
                return Object.freeze({
                  position: Object.freeze({ ...pos }),
                  status: "observed" as const,
                  block: blockAt(pos.x, pos.y, pos.z),
                  observedAt: clock,
                });
              })
            ),
          });
        },
        actions: {
          ...base.actions,
          async walkWaypoints(req) {
            walks += 1;
            const shortened =
              walks === 1 && req.waypoints.length > 1
                ? { ...req, waypoints: [req.waypoints[0]!], continueWindow: undefined }
                : req;
            const receipt = await base.actions.walkWaypoints(shortened);
            if (walks === 1) {
              walkEndCapture = captures;
              if (tc.mode === "post-walk-stale" || tc.mode === "persistent-unsupported" || tc.mode === "unobserved-below") {
                // Bot stepped off tread x=0 into column x=1 at y=71 before gravity ticked.
                base.setPosition({ x: 1.38, y: 71, z: 0.49 });
              } else if (tc.mode === "mid-route-stale") {
                // Walk 1 ends still supported on tread x=0; drift happens before loop 2 search.
                base.setPosition({ x: 0.9, y: 71, z: 0.5 });
              } else if (tc.mode === "straddled-lip") {
                // 1.2 - 0.3 = 0.9 < 1.0: footprint still straddles solid tread (0,70,0).
                base.setPosition({ x: 1.2, y: 71, z: 0.5 });
              }
            }
            return receipt;
          },
        },
        captureSnapshot(request) {
          captures += 1;
          let onGround = true;
          if (tc.mode === "post-walk-stale" && captures >= walkEndCapture + 1) {
            if (sleeps === 0) {
              onGround = true;
              base.setPosition({ x: 1.38, y: 71, z: 0.49 });
            } else if (sleeps === 1) {
              onGround = false;
              base.setPosition({ x: 1.5, y: 70.8, z: 0.5 });
            } else if (walks === 1) {
              onGround = true;
              base.setPosition({ x: 1.5, y: 70, z: 0.5 });
            }
          } else if (tc.mode === "mid-route-stale" && captures >= walkEndCapture + 2 && walks === 1) {
            if (sleeps === 0) {
              onGround = true;
              base.setPosition({ x: 1.38, y: 71, z: 0.49 });
            } else {
              onGround = true;
              base.setPosition({ x: 1.5, y: 70, z: 0.5 });
            }
          }
          const snap = base.captureSnapshot(request);
          const observations = snap.observations.map((obs) =>
            obs.key === "self.on_ground"
              ? Object.freeze({ ...obs, value: Object.freeze({ type: "boolean" as const, value: onGround }) })
              : obs
          );
          return Object.freeze({
            ...snap,
            captureId: `stale-air-stair-${captures}`,
            capturedAt: clock,
            observations: Object.freeze(observations),
          });
        },
      };
      const nav = createMinecraftNavigation({
        body: wrappedBody,
        spatial: harness.memory,
        continuousElevation: true,
        now: () => clock,
        sleep: async (ms) => {
          sleeps += 1;
          clock += ms;
        },
      });
      const res = await nav.travelTo({
        delegationId: `stale-air-stair-${tc.label}`,
        target: { kind: "feet", position: { x: 5, y: 68, z: 0 } },
        arrival: { kind: "near", radius: 1 },
        allowedModes: ["walk", "step", "drop", "jump"],
        budget: { perSegmentTimeoutMs: 500 },
      });
      assert.equal(res.status, tc.expectedStatus, `${tc.label}: ${res.summary}`);
      assert.equal(res.stopReason, tc.expectedReason, `${tc.label}: ${res.summary}`);
      if (tc.forbidSummary !== null) {
        assert.doesNotMatch(res.summary, tc.forbidSummary, `${tc.label}: ${res.summary}`);
      }
      assert.ok(
        sleeps >= tc.minSleeps && sleeps <= tc.maxSleeps,
        `${tc.label}: expected sleeps in [${tc.minSleeps}, ${tc.maxSleeps}], got ${sleeps}; summary=${res.summary}; trace=${JSON.stringify(res.trace)}`
      );
    } finally {
      await harness.dispose();
    }
  }
});

test("explore_toward reports only newly inserted cells in newCells instead of refreshed or mutated corridor cells", async () => {
  const cases = [
    {
      label: "already-observed corridor (refreshed only)",
      preObserveMaxX: 12,
      restartStale: false,
      mutateFloorAtX: null as number | null,
      expectInsertedZero: true,
      expectChangedZero: true,
    },
    {
      label: "restarted already-observed corridor with one changed block (zero newly discovered cells)",
      preObserveMaxX: 12,
      restartStale: true,
      mutateFloorAtX: 2 as number | null,
      expectInsertedZero: true,
      expectChangedZero: false,
    },
    {
      label: "partially unobserved corridor ahead (genuinely new cells inserted)",
      preObserveMaxX: 2,
      restartStale: false,
      mutateFloorAtX: null as number | null,
      expectInsertedZero: false,
      expectChangedZero: false,
    },
  ] as const;

  for (const tc of cases) {
    const harness = await createNavigationHarness();
    let reopened: ReturnType<typeof createMinecraftSpatialMemory> | null = null;
    try {
      await harness.observe(
        flatWorldObservations({
          minX: -4,
          maxX: tc.preObserveMaxX,
          minZ: -4,
          maxZ: 4,
          floorY: 63,
          airTop: 67,
        })
      );
      let spatial = harness.memory;
      let epoch = EPOCH;
      if (tc.restartStale) {
        await harness.memory.checkpoint();
        await harness.memory.close();
        epoch = EPOCH + 1;
        reopened = createMinecraftSpatialMemory({
          databasePath: harness.databasePath,
          staleRestoredEvidence: true,
          sourceEpoch: epoch,
          sessionId: "reopened-explore-new-cells",
          world: {
            worldId: WORLD_ID,
            generation: GENERATION,
            adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
          },
        });
        await reopened.initialize();
        spatial = reopened;
      }

      const baseBody = createFakeBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        solid: (_x, y) => y === 63,
        identity: { sourceEpoch: epoch },
      });
      let captures = 0;
      const body = {
        ...baseBody,
        captureSnapshot(request?: Parameters<typeof baseBody.captureSnapshot>[0]) {
          captures += 1;
          const observedAt = NAVIGATION_NOW + 5_000 + captures * 100;
          const snap = baseBody.captureSnapshot(request);
          const pos = snap.observations.find((o) => o.key === "self.position")?.value;
          const feet = pos && pos.type === "json" ? (pos.value as { x: number; y: number; z: number }) : { x: 0, y: 64, z: 0 };
          const fx = Math.floor(feet.x);
          const fz = Math.floor(feet.z);
          const extra = [];
          for (let dx = -1; dx <= 6; dx += 1) {
            const bx = fx + dx;
            const floorBlock = tc.mutateFloorAtX !== null && bx === tc.mutateFloorAtX ? "cobblestone" : "stone";
            extra.push(
              blockStateObservation({ x: bx, y: 63, z: fz }, floorBlock, {}, { observedAt }),
              blockStateObservation({ x: bx, y: 64, z: fz }, "air", {}, { observedAt }),
              blockStateObservation({ x: bx, y: 65, z: fz }, "air", {}, { observedAt })
            );
          }
          const updated = snap.observations.map((obs) => Object.freeze({ ...obs, observedAt }));
          return Object.freeze({
            ...snap,
            sourceEpoch: epoch,
            capturedAt: observedAt,
            observations: Object.freeze([...updated, ...extra]),
          });
        },
      };
      const nav = createMinecraftNavigation({
        body,
        spatial,
        now: () => NAVIGATION_NOW + 5_000,
      });
      const result = await nav.exploreToward({
        delegationId: `explore-new-cells-${tc.label}`,
        direction: "E",
        distance: 5,
        maxLateral: 4,
        allowedModes: ["walk"],
      });
      assert.ok(
        result.progress.along >= 4,
        `${tc.label}: expected progress, got ${result.summary}; diagnostics=${JSON.stringify(result.diagnostics)}`
      );
      if (tc.expectInsertedZero) {
        assert.equal(result.progress.insertedCells, 0, `${tc.label}: ${result.summary}`);
        assert.match(result.summary, /\bnewCells=0\b/, `${tc.label}: ${result.summary}`);
      } else {
        assert.ok(
          (result.progress.insertedCells ?? 0) > 0,
          `${tc.label}: expected insertedCells > 0, got ${JSON.stringify(result.progress)}`
        );
        assert.ok(
          result.summary.includes(`newCells=${result.progress.insertedCells}`),
          `${tc.label}: ${result.summary}`
        );
      }
      if (tc.expectChangedZero) {
        assert.equal(result.progress.changedCells, 0, `${tc.label}: ${result.summary}`);
      } else {
        assert.ok(
          result.progress.changedCells > 0,
          `${tc.label}: expected changedCells > 0, got ${JSON.stringify(result.progress)}`
        );
      }
    } finally {
      if (reopened !== null) await reopened.close();
      await harness.dispose();
    }
  }
});
