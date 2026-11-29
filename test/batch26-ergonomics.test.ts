import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { createMinecraftBaseTemplates } from "../src/base/templates.ts";
import { createMinecraftActionRuntime } from "../src/actions/runtime.ts";
import { createMinecraftNavigation } from "../src/navigation/index.ts";
import { captureMinecraftSnapshot } from "../src/perception/snapshot.ts";
import {
  NAVIGATION_NOW,
  blockStateObservation,
  createNavigationHarness,
  flatWorldObservations,
} from "./fixtures/navigation-fixtures.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import type {
  MinecraftObservationSnapshot,
  MinecraftBlockPosition,
} from "../src/perception/snapshot.ts";
import type { MinecraftActionBotView } from "../src/actions/bot.ts";

function makeBlock(name: string, x: number, y: number, z: number) {
  return {
    name,
    type: name === "air" ? 0 : 1,
    stateId: name === "air" ? 0 : 1,
    boundingBox: name === "air" ? "empty" : "block",
    diggable: name !== "air" && name !== "bedrock",
    position: { x, y, z },
  };
}

function makeActionHarness(
  worldBlocks: Map<string, string>,
  initialPos = { x: 0.5, y: 64, z: 0.5 },
  initialInventory: Array<{ slot: number; name: string; count: number }> = []
) {
  let pos = { ...initialPos };
  let onGround = true;
  const controls = new Map<string, boolean>();
  const slots = new Array(46).fill(null) as Array<
    { slot: number; name: string; type: number; count: number; metadata: number } | null
  >;
  for (const item of initialInventory) {
    slots[item.slot] = {
      slot: item.slot,
      name: item.name,
      type: 1,
      count: item.count,
      metadata: 0,
    };
  }
  const keyOf = (p: { x: number; y: number; z: number }) =>
    `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;

  const bot: MinecraftActionBotView = {
    entity: {
      get position() {
        return { x: pos.x, y: pos.y, z: pos.z };
      },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      eyeHeight: 1.62,
      get onGround() {
        return onGround;
      },
    },
    get heldItem() {
      return slots[36];
    },
    inventory: {
      slots,
      items: () => slots.filter((s): s is NonNullable<typeof s> => s !== null),
    },
    blockAt(p: { x: number; y: number; z: number }) {
      const name = worldBlocks.get(keyOf(p)) ?? "air";
      return makeBlock(name, Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
    },
    setControlState(key: string, state: boolean) {
      controls.set(key, state);
      if (key === "jump" && state) {
        onGround = false;
        pos = { ...pos, y: pos.y + 1.15 };
      }
    },
    getControlState(key: string) {
      return controls.get(key) ?? false;
    },
    async look() {},
    async equip(item: { name: string }) {
      const idx = slots.findIndex((s) => s?.name === item.name);
      if (idx >= 0 && idx !== 36) {
        const tmp = slots[36];
        slots[36] = slots[idx];
        slots[idx] = tmp;
      }
    },
    async placeBlock(refBlock: { position: { x: number; y: number; z: number } }, faceVec: { x: number; y: number; z: number }) {
      const target = {
        x: refBlock.position.x + faceVec.x,
        y: refBlock.position.y + faceVec.y,
        z: refBlock.position.z + faceVec.z,
      };
      const held = slots[36];
      assert.ok(held, "expected held item when placing");
      worldBlocks.set(keyOf(target), held.name);
      held.count -= 1;
      if (held.count <= 0) slots[36] = null;
      if (pos.y > target.y + 0.9) {
        pos = { ...pos, y: target.y + 1 };
        onGround = true;
      }
    },
  } as unknown as MinecraftActionBotView;

  let nowMs = 1_000;
  const runtime = createMinecraftActionRuntime({
    adapterId: "minecraft-mineflayer",
    ownerId: "owner-1",
    now: () => {
      nowMs += 25;
      return nowMs;
    },
    readContext: () => ({
      state: "ready",
      connectionToken: bot,
      bot,
      sourceEpoch: 1,
      environmentRevision: "rev-1",
      dimension: "overworld",
      worldIdentity: "world-1",
      worldGeneration: "gen-1",
    }),
    isCurrent: () => true,
    captureSnapshot: () => ({} as MinecraftObservationSnapshot),
    subscribeEvents: async () => () => {},
  });

  return { bot, runtime, getPos: () => pos, setOnGround: (v: boolean) => { onGround = v; } };
}

test("block.place attaches to an observed solid floor when support and face are omitted", async () => {
  const blocks = new Map<string, string>([
    ["0,63,0", "stone"],
    ["1,63,0", "stone"],
    ["1,64,0", "air"],
  ]);
  const { runtime } = makeActionHarness(
    blocks,
    { x: 0.5, y: 64, z: 0.5 },
    [{ slot: 36, name: "cobblestone", count: 4 }]
  );
  const receipt = await runtime.port.placeCell({
    position: { x: 1, y: 64, z: 0 },
    item: "cobblestone",
  });
  assert.equal(receipt.status, "completed", receipt.summary);
  assert.equal(blocks.get("1,64,0"), "cobblestone");

  const templates = createMinecraftBaseTemplates({ actions: runtime.port });
  const placeTemplate = templates.find((t) => t.bindingKey === "minecraft-mineflayer/base/place_block")!;
  assert.equal(
    placeTemplate.validateInputs?.({ position: { x: 1, y: 64, z: 0 }, item: "cobblestone" })?.ok,
    true
  );
  assert.equal(
    placeTemplate.validateInputs?.({
      position: { x: 1, y: 64, z: 0 },
      item: "cobblestone",
      face: "up",
    })?.ok,
    true,
    "the up face identifies the support cell immediately below the target"
  );
});

test("pillarStep jumps and places caller-specified block under feet, and rejects blocked headroom", async () => {
  const blocks = new Map<string, string>([
    ["0,63,0", "stone"],
    ["0,64,0", "air"],
    ["0,65,0", "air"],
    ["0,66,0", "air"],
  ]);
  const { runtime, getPos } = makeActionHarness(
    blocks,
    { x: 0.5, y: 64, z: 0.5 },
    [{ slot: 36, name: "cobblestone", count: 3 }]
  );
  const receipt = await runtime.port.pillarStep!({ item: "cobblestone" });
  assert.equal(receipt.status, "completed", receipt.summary);
  assert.equal(blocks.get("0,64,0"), "cobblestone");
  assert.equal(getPos().y, 65);

  // Now block headroom at y+2 (67) and verify deterministic rejection before jump
  blocks.set("0,67,0", "stone");
  const blocked = await runtime.port.pillarStep!({ item: "cobblestone" });
  assert.equal(blocked.status, "rejected");
  assert.equal(blocked.stopReason, "headroom_blocked");
});

test("block.gather mines only exact requested block within reach and reports measured inventory delta", async () => {
  const world = new Map<string, string>([
    ["1,64,0", "oak_log"],
    ["1,65,0", "oak_log"],
    ["2,64,0", "birch_log"],
  ]);
  let oakLogCount = 0;
  const mined: MinecraftBlockPosition[] = [];
  const snapshot = (): MinecraftObservationSnapshot =>
    ({
      captureId: `cap-${mined.length}`,
      snapshotSeq: mined.length + 1,
      capturedAt: 1000,
      sourceId: "s",
      sourceEpoch: 1,
      environmentRevision: "rev-1",
      worldIdentity: "w",
      dimension: "overworld",
      onlineState: "online",
      scope: { radius: 8, maxEntities: 8, maxInventorySlots: 46, observations: 0, truncated: false, domains: ["self", "inventory"] },
      completeness: "complete",
      observations: [
        {
          key: "self.position",
          subject: { kind: "self" },
          property: { namespace: "minecraft", name: "self.position" },
          status: "observed",
          value: { type: "json", schemaId: "minecraft.vec3.v1", value: { x: 0.5, y: 64, z: 0.5 } },
          origin: "local_sensor",
          observedAt: 1000,
          method: "test",
          evidenceRef: "self.position",
        },
        {
          key: "inventory.empty_slots",
          subject: { kind: "self" },
          property: { namespace: "minecraft", name: "inventory.empty_slots" },
          status: "observed",
          value: { type: "number", value: 35 },
          origin: "local_sensor",
          observedAt: 1000,
          method: "test",
          evidenceRef: "inventory.empty_slots",
        },
        ...(oakLogCount > 0
          ? [
              {
                key: "inventory.slot.36",
                subject: { kind: "self" as const },
                property: { namespace: "minecraft" as const, name: "inventory.slot" },
                status: "observed" as const,
                value: {
                  type: "json" as const,
                  schemaId: "minecraft.inventory_slot.v1",
                  value: { slot: 36, name: "oak_log", count: oakLogCount },
                },
                origin: "local_sensor" as const,
                observedAt: 1000,
                method: "test",
                evidenceRef: "inventory.slot.36",
              },
            ]
          : []),
      ],
    }) as MinecraftObservationSnapshot;

  const caps = createMinecraftCapabilities({
    body: {
      captureSnapshot: snapshot,
      readEnvironmentIdentity: () => ({
        worldIdentity: "w",
        dimension: "overworld",
        sourceEpoch: 1,
        environmentRevision: "rev-1",
      }),
      readBlocks: (positions) => ({
        capturedAt: 1000,
        sourceEpoch: 1,
        environmentRevision: "rev-1",
        worldIdentity: "w",
        dimension: "overworld",
        onlineState: "online",
        facts: positions.map((p) => {
          const name = world.get(`${p.x},${p.y},${p.z}`) ?? "air";
          return {
            position: p,
            status: "observed" as const,
            block: name,
            stateId: name === "air" ? 0 : 1,
            diggable: name !== "air",
            properties: null,
            origin: "local_sensor" as const,
            method: "bot.blockAt" as const,
            observedAt: 1000,
          };
        }),
      }),
      findObservedBlocks: ({ block }) =>
        [...world.entries()]
          .filter(([, name]) => name === block)
          .map(([k]) => {
            const [x, y, z] = k.split(",").map(Number);
            return { x: x!, y: y!, z: z! };
          }),
      actions: {
        look: async () => { throw new Error("unused"); },
        pressKeys: async () => { throw new Error("unused"); },
        placeCell: async () => { throw new Error("unused"); },
        interact: async () => { throw new Error("unused"); },
        useItem: async () => { throw new Error("unused"); },
        useItemHold: async () => { throw new Error("unused"); },
        hitEntity: async () => { throw new Error("unused"); },
        equip: async () => { throw new Error("unused"); },
        dismount: async () => { throw new Error("unused"); },
        mineCell: async (req) => {
          const k = `${req.position.x},${req.position.y},${req.position.z}`;
          assert.equal(req.expectedBlock, "oak_log");
          world.set(k, "air");
          mined.push(req.position);
          oakLogCount += 1;
          return {
            actionId: `act-${mined.length}`,
            actionType: "mine_cell",
            status: "completed",
            sdkOutcome: "returned",
            observedOutcome: "confirmed",
            stopReason: null,
            expectedEffects: [],
            observedEffects: [],
            effectsKnown: true,
            attribution: "exact_target_effect",
            evidenceRefs: [],
            resourceChanges: [],
            summary: "mined",
          } as never;
        },
      },
    },
  });

  const result = await caps.gather({
    block: "oak_log",
    count: 2,
    collectDrops: false,
    authorization: { edit: true },
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.minedCount, 2);
  assert.equal(result.collectedItems.oak_log, 2);
  // Birch log must NEVER be substituted or touched.
  assert.equal(world.get("2,64,0"), "birch_log");
});

test("block.gather uses unique delegationIds across multiple unreachable candidates", async () => {
  const seenDelegations: string[] = [];
  const caps = createMinecraftCapabilities({
    body: {
      captureSnapshot: () =>
        ({
          captureId: "cap-1",
          snapshotSeq: 1,
          capturedAt: 1000,
          sourceId: "s",
          sourceEpoch: 1,
          environmentRevision: "rev-1",
          worldIdentity: "w",
          dimension: "overworld",
          onlineState: "online",
          scope: { radius: 8, maxEntities: 0, maxInventorySlots: 0, observations: 0, truncated: false, domains: ["self"] },
          completeness: "complete",
          observations: [
            {
              key: "self.position",
              subject: { kind: "self" },
              property: { namespace: "minecraft", name: "self.position" },
              status: "observed",
              value: { type: "json", schemaId: "minecraft.vec3.v1", value: { x: 0.5, y: 64, z: 0.5 } },
              origin: "local_sensor",
              observedAt: 1000,
              method: "test",
              evidenceRef: "self.position",
            },
          ],
        }) as MinecraftObservationSnapshot,
      readEnvironmentIdentity: () => ({
        worldIdentity: "w",
        dimension: "overworld",
        sourceEpoch: 1,
        environmentRevision: "rev-1",
      }),
      readBlocks: (positions) => ({
        capturedAt: 1000,
        sourceEpoch: 1,
        environmentRevision: "rev-1",
        worldIdentity: "w",
        dimension: "overworld",
        onlineState: "online",
        facts: positions.map((p) => ({
          position: p,
          status: "observed" as const,
          block: "coal_ore",
          stateId: 1,
          diggable: true,
          properties: null,
          origin: "local_sensor" as const,
          method: "bot.blockAt" as const,
          observedAt: 1000,
        })),
      }),
      findObservedBlocks: () => [
        { x: 6, y: 64, z: 0 },
        { x: 7, y: 64, z: 0 },
        { x: 8, y: 64, z: 0 },
      ],
      actions: {
        look: async () => { throw new Error("unused"); },
        pressKeys: async () => { throw new Error("unused"); },
        mineCell: async () => { throw new Error("unused"); },
        placeCell: async () => { throw new Error("unused"); },
        interact: async () => { throw new Error("unused"); },
        useItem: async () => { throw new Error("unused"); },
        useItemHold: async () => { throw new Error("unused"); },
        hitEntity: async () => { throw new Error("unused"); },
        equip: async () => { throw new Error("unused"); },
        dismount: async () => { throw new Error("unused"); },
      },
    },
    navigation: {
      travelTo: async (req) => {
        seenDelegations.push(req.delegationId);
        return {
          status: "NO_PATH",
          stopReason: "no_path_geometry",
          summary: "no path",
        } as never;
      },
    },
  });

  const res = await caps.gather({
    block: "coal_ore",
    count: 2,
    maxRadius: 10,
    authorization: { edit: true },
  });
  assert.equal(res.status, "blocked");
  assert.equal(seenDelegations.length, 3);
  assert.equal(new Set(seenDelegations).size, 3, "every travel attempt must have a unique delegationId");
});

test("travel_to diagnoses occupied target cell on NO_PATH and flags 0-movement ARRIVED", async () => {
  const harness = await createNavigationHarness();
  try {
    const isBlocked = (x: number, y: number, z: number): boolean =>
      y <= 63 ||
      Math.abs(x) >= 2 ||
      Math.abs(z) >= 2 ||
      (x === 0 && (y === 64 || y === 65) && z === -1);
    const observations = flatWorldObservations({
      minX: -2,
      maxX: 2,
      minZ: -2,
      maxZ: 2,
      floorY: 63,
      airTop: 67,
    }).map((obs) => {
      if (obs.subject.kind !== "block") return obs;
      const { x, y, z } = obs.subject.position;
      if (y > 63 && isBlocked(x, y, z)) {
        return blockStateObservation(obs.subject.position, "stone");
      }
      return obs;
    });
    await harness.observe(observations);
    const baseBody = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: isBlocked,
    });
    const nav = createMinecraftNavigation({
      body: baseBody,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW + 1,
    });

    // 1) 0-movement ARRIVED warning when already within near radius
    const arrived = await nav.travelTo({
      delegationId: "d-arrived",
      target: { kind: "feet", position: { x: 0.5, y: 64, z: -0.4 } },
      arrival: { kind: "near", radius: 1, metric: "3d" },
    });
    assert.equal(arrived.status, "ARRIVED", arrived.summary);
    assert.match(arrived.summary, /already within arrival radius \(0 movement performed\)/);
    assert.match(
      arrived.summary,
      /use target\.kind="cell" with arrival\.kind="exact"/,
      "feet target zero-move note must recommend target.kind=cell with exact to avoid unsupported_continuous_feet_target"
    );

    // 2) Occupied target cell diagnosis on NO_PATH instead of unrelated side wall
    const blocked = await nav.travelTo({
      delegationId: "d-occupied",
      target: { kind: "cell", position: { x: 0, y: 65, z: -1 } },
      arrival: { kind: "exact" },
    });
    assert.equal(blocked.status, "NO_PATH", blocked.summary);
    assert.match(blocked.summary, /TARGET_OCCUPIED: target cell \(0,65,-1\) is occupied by stone/);

    // 3) Integer target.kind="feet" bordering solid wall (-2,64,0) diagnoses TARGET_FEET_WALL_OVERLAP
    //    without mutating target, while target.kind="cell" (-1,64,0) and centered feet (-0.5,64,0.5) arrive cleanly.
    const feetCases = [
      {
        label: "integer feet (-1,64,0) hits x=-2 wall on exact alignment",
        target: { kind: "feet" as const, position: { x: -1, y: 64, z: 0 } },
        expectArrived: false,
      },
      {
        label: "cell (-1,64,0) uses cell center (-0.5,64,0.5) and arrives",
        target: { kind: "cell" as const, position: { x: -1, y: 64, z: 0 } },
        expectArrived: true,
      },
      {
        label: "centered feet (-0.5,64,0.5) arrives without false wall-overlap warning",
        target: { kind: "feet" as const, position: { x: -0.5, y: 64, z: 0.5 } },
        expectArrived: true,
      },
    ] as const;
    for (const fc of feetCases) {
      baseBody.setPosition({ x: 0.5, y: 64, z: 0.5 });
      const res = await nav.travelTo({
        delegationId: `d-${fc.label}`,
        target: fc.target,
        arrival: { kind: "exact" },
      });
      if (fc.expectArrived) {
        assert.equal(res.status, "ARRIVED", `${fc.label}: ${res.summary}`);
        assert.doesNotMatch(res.summary, /TARGET_FEET_WALL_OVERLAP/, fc.label);
      } else {
        assert.notEqual(res.status, "ARRIVED", `${fc.label}: ${res.summary}`);
        assert.match(
          res.summary,
          /TARGET_FEET_WALL_OVERLAP: feet \(-1,64,0\) overlaps stone at \(-2,64,0\); cell \(-1,64,0\) is open — use target\.kind="cell" or feet \(-0\.5,64,0\.5\)/,
          `${fc.label}: ${res.summary}`
        );
      }
    }
  } finally {
    await harness.dispose();
  }
});

test("navigationSampleRadius samples down to dy=-4 so ledge drops are observed, not UNKNOWN", () => {
  const snapshot = captureMinecraftSnapshot({
    bot: {
      entity: {
        position: { x: 0.5, y: 99, z: 0.5 },
        velocity: { x: 0, y: 0, z: 0 },
        yaw: 0,
        pitch: 0,
        eyeHeight: 1.62,
        onGround: true,
      },
      blockAt: (p: { x: number; y: number; z: number }) =>
        makeBlock(p.x === 0 && p.z === 0 && p.y === 98 ? "oak_leaves" : "air", p.x, p.y, p.z),
    } as never,
    onlineState: "online",
    capturedAt: 1_000,
    captureId: "cap-dy4",
    snapshotSeq: 1,
    sourceId: "s",
    sourceEpoch: 1,
    environmentRevision: "rev-1",
    worldIdentity: "w",
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: 1,
    options: { navigationSampleRadius: 4 },
  });
  const blockKeys = new Set(
    snapshot.observations
      .filter((obs) => obs.subject.kind === "block")
      .map((obs) => {
        const pos = (obs.subject as { kind: "block"; position: MinecraftBlockPosition }).position;
        return `${pos.x},${pos.y},${pos.z}`;
      })
  );
  // Standing at y=99, maxDrop=3 requires inspecting down to y=95 (dy=-4) on adjacent columns,
  // and ascending staircases within radius=4 require up to dy=+5 (y=104) for head/jump clearance.
  assert.ok(blockKeys.has("-1,95,0"), "must sample dy=-4 at adjacent column (-1,95,0)");
  assert.ok(blockKeys.has("1,95,0"), "must sample dy=-4 at adjacent column (1,95,0)");
  assert.ok(blockKeys.has("0,104,0"), "must sample dy=+5 at (0,104,0) for ascending stair headroom");
  assert.ok(blockKeys.has("3,104,0"), "must sample dy=+5 at (3,104,0) for 3-step ascending stair headroom");
});

test("travel_to centers wall-hugging fractional feet to climb 1-wide L-turn staircases without wasting moves on dead ends", async (t) => {
  const cases = [
    {
      label: "open L-turn staircase (S then E) from wall-hugging z=0.7001 centers and climbs to ARRIVED",
      sealTurn: false,
      expectedStatus: "ARRIVED",
      expectMinSegments: 2,
    },
    {
      label: "sealed dead-end corridor from wall-hugging z=0.7001 dispatches 0 centering moves",
      sealTurn: true,
      expectedStatus: "NO_PATH",
      expectMinSegments: 0,
    },
  ] as const;

  for (const tc of cases) {
    await t.test(tc.label, async () => {
      const harness = await createNavigationHarness();
      try {
        // (0,64,0) -> drop S (0,63,1) [OPEN even at z=1.7001 because z=2 is open!]
        // -> walk S (0,63,2) [HITS z=3 wall at z=2.7001!] -> step E (1,64,2) -> step E (2,65,2).
        // Because target y=65 >= start y=64 and the 1-step uncentered prefix dips to y=63,
        // coordinator skips the downward partial prefix, step 1 from feet is OPEN (so 1-block
        // neighbour check does not fire), and the bounded centered-search probe from (0.5,64,0.5)
        // finds FOUND and centers cleanly!
        const airCells = new Set<string>([
          "0,64,0", "0,65,0", "0,66,0",
          "0,63,1", "0,64,1", "0,65,1", "0,66,1",
          "0,63,2", "0,64,2", "0,65,2", "0,66,2",
          ...(tc.sealTurn
            ? []
            : [
                "1,64,2", "1,65,2", "1,66,2",
                "2,65,2", "2,66,2", "2,67,2",
              ]),
        ]);
        const obs = [];
        for (let x = -1; x <= 4; x += 1) {
          for (let z = -1; z <= 4; z += 1) {
            for (let y = 62; y <= 69; y += 1) {
              obs.push(
                blockStateObservation(
                  { x, y, z },
                  airCells.has(`${x},${y},${z}`) ? "air" : "stone"
                )
              );
            }
          }
        }
        await harness.observe(obs);
        const body = createFakeBody({
          position: { x: 0.5, y: 64, z: 0.7001 },
          solid: (x, y, z) => !airCells.has(`${x},${y},${z}`),
        });
        const nav = createMinecraftNavigation({
          body,
          spatial: harness.memory,
          now: () => NAVIGATION_NOW + 1,
        });
        const res = await nav.travelTo({
          delegationId: `l-turn-${tc.sealTurn ? "sealed" : "open"}`,
          target: { kind: "cell", position: { x: 2, y: 65, z: 2 } },
          arrival: { kind: "exact" },
        });
        assert.equal(res.status, tc.expectedStatus, res.summary);
        if (tc.sealTurn) {
          assert.equal(res.segments.length, 0, res.summary);
        } else {
          assert.ok(res.segments.length >= tc.expectMinSegments, res.summary);
        }
      } finally {
        await harness.dispose();
      }
    });
  }
});

test("block.excavate chunks spatial flush into <=16 sampleCells batches and flushes on action_budget", async () => {
  const sampleBatchSizes: number[] = [];
  const flushedCells = new Set<string>();
  let pos = { x: 0.5, y: 80, z: 0.5 };
  const world = new Map<string, string>();
  const caps = createMinecraftCapabilities({
    body: {
      captureSnapshot: (opts) => {
        if (opts?.sampleCells) {
          assert.ok(
            opts.sampleCells.length <= 16,
            `sampleCells batch exceeded 16: ${opts.sampleCells.length}`
          );
          sampleBatchSizes.push(opts.sampleCells.length);
          for (const c of opts.sampleCells) flushedCells.add(`${c.x},${c.y},${c.z}`);
        }
        return {
          captureId: "cap-exc",
          snapshotSeq: 1,
          capturedAt: 1000,
          sourceId: "s",
          sourceEpoch: 1,
          environmentRevision: "rev-1",
          worldIdentity: "w",
          dimension: "overworld",
          onlineState: "online",
          scope: { radius: 8, maxEntities: 0, maxInventorySlots: 0, observations: 0, truncated: false, domains: ["self"] },
          completeness: "complete",
          observations: [
            {
              key: "self.position",
              subject: { kind: "self" },
              property: { namespace: "minecraft", name: "self.position" },
              status: "observed",
              value: { type: "json", schemaId: "minecraft.vec3.v1", value: { ...pos } },
              origin: "local_sensor",
              observedAt: 1000,
              method: "test",
              evidenceRef: "self.position",
            },
            {
              key: "self.held_item",
              subject: { kind: "self" },
              property: { namespace: "minecraft", name: "self.held_item" },
              status: "observed",
              value: { type: "json", schemaId: "minecraft.inventory_slot.v1", value: { name: "stone_pickaxe", count: 1 } },
              origin: "local_sensor",
              observedAt: 1000,
              method: "test",
              evidenceRef: "self.held_item",
            },
          ],
        } as MinecraftObservationSnapshot;
      },
      readEnvironmentIdentity: () => ({
        worldIdentity: "w",
        dimension: "overworld",
        sourceEpoch: 1,
        environmentRevision: "rev-1",
      }),
      readBlocks: (positions) => ({
        capturedAt: 1000,
        sourceEpoch: 1,
        environmentRevision: "rev-1",
        worldIdentity: "w",
        dimension: "overworld",
        onlineState: "online",
        facts: positions.map((p) => {
          const name = world.get(`${p.x},${p.y},${p.z}`) ?? "stone";
          return {
            position: p,
            status: "observed" as const,
            block: name,
            stateId: name === "air" ? 0 : 1,
            diggable: name !== "air",
            properties: null,
            origin: "local_sensor" as const,
            method: "bot.blockAt" as const,
            observedAt: 1000,
          };
        }),
      }),
      actions: {
        look: async () => { throw new Error("unused"); },
        pressKeys: async () => { throw new Error("unused"); },
        placeCell: async () => { throw new Error("unused"); },
        interact: async () => { throw new Error("unused"); },
        useItem: async () => { throw new Error("unused"); },
        useItemHold: async () => { throw new Error("unused"); },
        hitEntity: async () => { throw new Error("unused"); },
        equip: async () => { throw new Error("unused"); },
        dismount: async () => { throw new Error("unused"); },
        walkWaypoints: async (req) => {
          const wp = req.waypoints[req.waypoints.length - 1]!;
          pos = { x: wp.x, y: wp.y, z: wp.z };
          return {
            actionId: "walk",
            actionType: "walk_waypoints",
            status: "completed",
            sdkOutcome: "returned",
            observedOutcome: "confirmed",
            stopReason: null,
            expectedEffects: [],
            observedEffects: [],
            effectsKnown: true,
            attribution: "exact_target_effect",
            evidenceRefs: [],
            resourceChanges: [],
            summary: "walked",
          } as never;
        },
        mineCell: async (req) => {
          world.set(`${req.position.x},${req.position.y},${req.position.z}`, "air");
          return {
            actionId: "mine",
            actionType: "mine_cell",
            status: "completed",
            sdkOutcome: "returned",
            observedOutcome: "confirmed",
            stopReason: null,
            expectedEffects: [],
            observedEffects: [],
            effectsKnown: true,
            attribution: "exact_target_effect",
            evidenceRefs: [],
            resourceChanges: [],
            summary: "mined",
          } as never;
        },
      },
    },
    spatial: {
      ingestSnapshot: async () => ({ accepted: 1, changedCells: 1 } as never),
    } as never,
  });

  // 6 stair steps = 24 spatial cells (>16), with maxActions=18 stopping mid-step 7.
  const res = await caps.excavate({
    mode: "stairs",
    direction: "S",
    length: 8,
    authorization: { edit: true, maxActions: 18 },
  });
  assert.equal(res.status, "partial", res.summary);
  assert.equal(res.stopReason, "action_budget");
  assert.ok(sampleBatchSizes.length >= 2, `expected chunked spatial flushes, got ${JSON.stringify(sampleBatchSizes)}`);
  assert.ok(flushedCells.size >= 20, `expected >=20 flushed stair cells, got ${flushedCells.size}`);
});

test("includeNotableBlocks=false skips the 8-block notable scan to keep internal captures fast", () => {
  let blockReads = 0;
  const bot = {
    entity: {
      position: { x: 0.5, y: 64, z: 0.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      eyeHeight: 1.62,
      onGround: true,
    },
    blockAt: (p: { x: number; y: number; z: number }) => {
      blockReads += 1;
      return makeBlock(
        p.x === 2 && p.y === 64 && p.z === 0 ? "iron_ore" : p.y <= 63 ? "stone" : "air",
        p.x,
        p.y,
        p.z
      );
    },
  } as never;
  const baseInput = {
    bot,
    onlineState: "online" as const,
    capturedAt: 1_000,
    captureId: "cap-fast",
    snapshotSeq: 1,
    sourceId: "s",
    sourceEpoch: 1,
    environmentRevision: "rev-1",
    worldIdentity: "w",
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: 1,
  };

  const fastSnap = captureMinecraftSnapshot({
    ...baseInput,
    options: { includeNotableBlocks: false },
  });
  const fastReads = blockReads;
  const fastStatus = fastSnap.observations.find((o) => o.key === "self.status_summary")?.value;
  assert.ok(fastReads < 30, `expected <30 blockAt reads when includeNotableBlocks=false, got ${fastReads}`);
  assert.ok(
    fastStatus?.type === "string" && !fastStatus.value.includes("nearby_blocks="),
    "fast internal snapshot must omit nearby_blocks scan"
  );

  blockReads = 0;
  const fullSnap = captureMinecraftSnapshot(baseInput);
  const fullStatus = fullSnap.observations.find((o) => o.key === "self.status_summary")?.value;
  assert.ok(
    fullStatus?.type === "string" && fullStatus.value.includes("iron_ore@(2,64,0)"),
    "default status snapshot must still include nearby_blocks"
  );
});

test("anti-x-ray: nearby_blocks and findObservedBlocks reject buried and wall-occluded ores while keeping visible targets", async () => {
  const world = new Map<string, string>();
  const set = (x: number, y: number, z: number, name: string) => world.set(`${x},${y},${z}`, name);
  // 1-wide tunnel running east from x=0..4 at y=64..65, z=0 surrounded by stone.
  for (let x = -4; x <= 6; x += 1) {
    for (let y = 62; y <= 67; y += 1) {
      for (let z = -4; z <= 4; z += 1) {
        set(x, y, z, "stone");
      }
    }
  }
  for (let x = 0; x <= 4; x += 1) {
    set(x, 64, 0, "air");
    set(x, 65, 0, "air");
  }
  // 1) Completely buried diamond_ore 2 blocks behind tunnel wall (6 solid neighbors).
  set(2, 64, 3, "diamond_ore");
  // 2) Exposed iron_ore inside a sealed side pocket separated by 1 solid stone wall at z=1.
  set(2, 64, 2, "iron_ore");
  set(2, 65, 2, "air"); // exposed face, but occluded from z=0 by stone at (2,64,1)/(2,65,1)
  // 3) Directly visible coal_ore on the tunnel wall at (3,65,1) (face at z=0 is air).
  set(3, 65, 1, "coal_ore");
  // 4) Directly visible oak_log through oak_leaves at (4,65,0) -> (5,65,0).
  set(4, 65, 0, "oak_leaves");
  set(5, 65, 0, "oak_log");

  const readBlockAt = (p: { x: number; y: number; z: number }) =>
    makeBlock(world.get(`${p.x},${p.y},${p.z}`) ?? "stone", p.x, p.y, p.z);

  const snap = captureMinecraftSnapshot({
    bot: {
      entity: {
        position: { x: 0.5, y: 64, z: 0.5 },
        velocity: { x: 0, y: 0, z: 0 },
        yaw: 0,
        pitch: 0,
        eyeHeight: 1.62,
        onGround: true,
      },
      blockAt: readBlockAt,
    } as never,
    onlineState: "online",
    capturedAt: 1_000,
    captureId: "cap-xray",
    snapshotSeq: 1,
    sourceId: "s",
    sourceEpoch: 1,
    environmentRevision: "rev-1",
    worldIdentity: "w",
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: 1,
  });
  const statusVal = snap.observations.find((o) => o.key === "self.status_summary")?.value;
  assert.equal(statusVal?.type, "string");
  const summary = statusVal.type === "string" ? statusVal.value : "";
  assert.ok(!summary.includes("diamond_ore"), `buried diamond_ore leaked in nearby_blocks: ${summary}`);
  assert.ok(!summary.includes("iron_ore"), `wall-occluded iron_ore leaked in nearby_blocks: ${summary}`);
  assert.ok(summary.includes("coal_ore@(3,65,1)"), `visible tunnel-wall coal_ore missing: ${summary}`);
  assert.ok(summary.includes("oak_log@(5,65,0)"), `leaves-visible oak_log missing: ${summary}`);

  // Also verify adapter.findObservedBlocks applies the same physical visibility rule.
  const { createAdapter, createTransport, start } = await import("./fixtures/fake-transport.ts");
  const transport = createTransport();
  const adapter = createAdapter(transport);
  await start(adapter, transport);
  const bot = transport.bots[0];
  Object.assign(bot, {
    entity: {
      id: 1,
      position: { x: 0.5, y: 64, z: 0.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      eyeHeight: 1.62,
      onGround: true,
    },
    blockAt: readBlockAt,
  });
  const center = { x: 0, y: 64, z: 0 };
  assert.deepEqual(
    adapter.findObservedBlocks({ block: "diamond_ore", center, maxRadius: 8, maxResults: 8 }),
    [],
    "findObservedBlocks must never return buried diamond_ore"
  );
  assert.deepEqual(
    adapter.findObservedBlocks({ block: "iron_ore", center, maxRadius: 8, maxResults: 8 }),
    [],
    "findObservedBlocks must never return wall-occluded iron_ore"
  );
  assert.deepEqual(
    adapter.findObservedBlocks({ block: "coal_ore", center, maxRadius: 8, maxResults: 8 }),
    [{ x: 3, y: 65, z: 1 }],
    "findObservedBlocks must return exposed line-of-sight coal_ore"
  );
  assert.deepEqual(
    adapter.findObservedBlocks({ block: "oak_log", center, maxRadius: 8, maxResults: 8 }),
    [{ x: 5, y: 65, z: 0 }],
    "findObservedBlocks must see oak_log through oak_leaves"
  );
  const closing = adapter.shutdown();
  bot.emit("end");
  await closing;
});

test("walkWaypoints releases forward and settles cleanly when overshooting a step-down while airborne", async () => {
  const { createAdapter, createTransport, start } = await import("./fixtures/fake-transport.ts");
  const transport = createTransport();
  const adapter = createAdapter(transport);
  await start(adapter, transport);
  const bot = transport.bots[0];
  const pos = { x: 0.5, y: 65.0, z: 0.5 };
  let onGround = true;
  const controls: Record<string, boolean> = { forward: false, jump: false };
  let tick = 0;
  let lookCalls = 0;
  Object.assign(bot, {
    entity: {
      id: 1,
      get position() {
        // Simulate stepping west (-x), crossing target (-0.5) while still falling,
        // then landing cleanly once forward is released.
        tick += 1;
        if (controls.forward && pos.x > -0.7) {
          pos.x = Math.max(-0.7, pos.x - 0.35);
          if (pos.x < 0.0) {
            onGround = false;
            pos.y = 64.45;
          }
        } else if (!onGround) {
          pos.y = 64.0;
          onGround = true;
        }
        return { x: pos.x, y: pos.y, z: pos.z };
      },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: Math.PI / 2,
      pitch: 0,
      eyeHeight: 1.62,
      get onGround() {
        return onGround;
      },
    },
    look: async () => {
      lookCalls += 1;
    },
    setControlState: (key: string, val: boolean) => {
      controls[key] = val;
    },
    getControlState: (key: string) => Boolean(controls[key]),
    blockAt: (p: { x: number; y: number; z: number }) => {
      if (p.x === 0 && p.y <= 64) return makeBlock("stone", p.x, p.y, p.z);
      if (p.x === -1 && p.y <= 63) return makeBlock("stone", p.x, p.y, p.z);
      return makeBlock("air", p.x, p.y, p.z);
    },
  });

  const walkRequest: import("../src/actions/types.ts").MinecraftWalkContinuationRequest = {
    waypoints: [{ x: -0.5, y: 64.0, z: 0.5 }],
    allowStepDown: true,
    maxDurationMs: 2_000,
  };
  const receipt = await adapter.actions.walkWaypoints(walkRequest);
  assert.equal(receipt.status, "completed", receipt.summary);
  assert.equal(receipt.waypointProgress?.reached, 1);
  assert.ok(lookCalls <= 2, `should not oscillate yaw while settling step-down (lookCalls=${lookCalls})`);
  const closing = adapter.shutdown();
  bot.emit("end");
  await closing;
});

test("block.excavate stops on caller-chosen stopOnBlocks when physically exposed and reports exposed_blocks", async () => {
  const world = new Map<string, string>();
  const set = (x: number, y: number, z: number, name: string) => world.set(`${x},${y},${z}`, name);
  for (let x = -3; x <= 3; x += 1) {
    for (let y = 55; y <= 68; y += 1) {
      for (let z = -2; z <= 10; z += 1) {
        set(x, y, z, "stone");
      }
    }
  }
  set(0, 64, 0, "air");
  set(0, 65, 0, "air");
  // Place iron_ore on the west wall adjacent to step 2 (0, 63, 2) -> (-1, 63, 2),
  // and coal_ore on the east wall adjacent to step 1 (0, 64, 1) -> (1, 64, 1).
  set(1, 64, 1, "coal_ore");
  set(-1, 63, 2, "iron_ore");
  // Buried diamond_ore 2 blocks away (not face-adjacent to the shaft!) must NOT trigger.
  set(-2, 63, 2, "diamond_ore");

  let pos = { x: 0.5, y: 64, z: 0.5 };
  const caps = createMinecraftCapabilities({
    body: {
      readEnvironmentIdentity: () => ({
        worldIdentity: "w",
        dimension: "overworld",
        sourceEpoch: 1,
        environmentRevision: "rev-1",
      }),
      captureSnapshot: () => ({
        captureId: "cap-exc",
        observations: [
          {
            key: "self.position",
            status: "observed",
            value: { type: "json", schemaId: "minecraft.vec3.v1", value: { ...pos } },
          },
          {
            key: "self.held_item",
            status: "observed",
            value: {
              type: "json",
              schemaId: "minecraft.inventory_slot.v1",
              value: { name: "stone_pickaxe", count: 1 },
            },
          },
        ],
      } as never),
      readBlocks: (positions) => ({
        onlineState: "online" as const,
        capturedAt: 1000,
        sourceEpoch: 1,
        environmentRevision: "rev-1",
        worldIdentity: "w",
        dimension: "overworld",
        facts: positions.map((p) => {
          const name = world.get(`${p.x},${p.y},${p.z}`) ?? "stone";
          return {
            position: p,
            status: "observed" as const,
            block: name,
            stateId: name === "air" ? 0 : 1,
            diggable: name !== "air",
            properties: null,
            origin: "local_sensor" as const,
            method: "bot.blockAt" as const,
            observedAt: 1000,
          };
        }),
      }),
      actions: {
        look: async () => { throw new Error("unused"); },
        pressKeys: async () => { throw new Error("unused"); },
        placeCell: async () => { throw new Error("unused"); },
        interact: async () => { throw new Error("unused"); },
        useItem: async () => { throw new Error("unused"); },
        useItemHold: async () => { throw new Error("unused"); },
        hitEntity: async () => { throw new Error("unused"); },
        equip: async () => { throw new Error("unused"); },
        dismount: async () => { throw new Error("unused"); },
        walkWaypoints: async (req) => {
          const wp = req.waypoints[req.waypoints.length - 1]!;
          pos = { x: wp.x, y: wp.y, z: wp.z };
          return {
            actionId: "walk",
            actionType: "walk_waypoints",
            status: "completed",
            sdkOutcome: "returned",
            observedOutcome: "confirmed",
            stopReason: null,
            expectedEffects: [],
            observedEffects: [],
            effectsKnown: true,
            attribution: "exact_target_effect",
            evidenceRefs: [],
            resourceChanges: [],
            summary: "walked",
          } as never;
        },
        mineCell: async (req) => {
          world.set(`${req.position.x},${req.position.y},${req.position.z}`, "air");
          return {
            actionId: "mine",
            actionType: "mine_cell",
            status: "completed",
            sdkOutcome: "returned",
            observedOutcome: "confirmed",
            stopReason: null,
            expectedEffects: [],
            observedEffects: [],
            effectsKnown: true,
            attribution: "exact_target_effect",
            evidenceRefs: [],
            resourceChanges: [],
            summary: "mined",
          } as never;
        },
      },
    },
  });

  // 1) Caller specifies stopOnBlocks: ["iron_ore", "diamond_ore"].
  // Must stop cleanly at step 2 when iron_ore@(-1,63,2) becomes physically exposed,
  // report both coal_ore and iron_ore in exposedBlocks, and NEVER x-ray diamond_ore@(-2,63,2).
  const res = await caps.excavate({
    mode: "stairs",
    direction: "S",
    length: 6,
    authorization: { edit: true },
    stopOnBlocks: ["iron_ore", "diamond_ore"],
  });
  assert.equal(res.status, "partial", res.summary);
  assert.equal(res.stopReason, "observed_stop_block", res.summary);
  assert.ok(res.summary.includes("iron_ore@(-1,63,2)"), res.summary);
  assert.ok(!res.summary.includes("diamond_ore"), `must not x-ray buried diamond_ore: ${res.summary}`);
  assert.ok(
    res.exposedBlocks?.some((b) => b.block === "coal_ore" && b.position.x === 1),
    "must also retain earlier exposed coal_ore along the shaft"
  );
  assert.equal(res.residual, 4, "must stop at step 2 of 6 without walking past iron_ore");

  // 2) Wildcard pattern "*_ore" matches exposed ores without enumerating every ore block name;
  // multi-wildcard / regex-metacharacter non-matching patterns stay linear-time and do not false-match.
  pos = { x: 0.5, y: 64, z: 0.5 };
  world.set("0,63,1", "stone");
  world.set("0,64,1", "stone");
  world.set("0,65,1", "stone");
  const wildRes = await caps.excavate({
    mode: "stairs",
    direction: "S",
    length: 6,
    authorization: { edit: true },
    stopOnBlocks: ["lava", "****[a-z]+_nomatch*", "*_ore"],
  });
  assert.equal(wildRes.status, "partial", wildRes.summary);
  assert.equal(wildRes.stopReason, "observed_stop_block", wildRes.summary);
  assert.ok(wildRes.summary.includes("coal_ore@(1,64,1)"), wildRes.summary);
  assert.equal(wildRes.residual, 5, "must stop on step 1 when coal_ore matches *_ore");
});

test("explicit player.respawn recovers from death while implicit respawn stays blocked and dead actions fail fast", async () => {
  const {
    createActionAdapter,
    createActionTransport,
    startActionAdapter,
  } = await import("./fixtures/action-owner.ts");
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  try {
    // 1) Alive: explicit respawn rejects cleanly with already_alive and writes nothing.
    const aliveRespawn = await adapter.actions.respawn!({});
    assert.equal(aliveRespawn.status, "rejected");
    assert.equal(aliveRespawn.stopReason, "already_alive");
    assert.equal(
      bot._client.writes.filter((p) => p.name === "client_command").length,
      0
    );

    // 2) Implicit/unsolicited client_command respawn is still blocked by the write guard.
    const implicitAllowed = bot._client.write("client_command", { actionId: 0 });
    assert.equal(implicitAllowed, false);
    assert.ok(
      adapter.readActionDiagnostics().some((d) => d.kind === "implicit_respawn_blocked"),
      "unsolicited client_command respawn must still record implicit_respawn_blocked"
    );

    // 3) Simulate death: non-respawn actions fail fast with player_dead.
    bot.isAlive = false;
    bot.health = 0;
    bot.emit("death");
    const blockedLook = await adapter.actions.look({ yaw: 0, pitch: 0 });
    assert.equal(blockedLook.status, "rejected");
    assert.equal(blockedLook.stopReason, "player_dead");
    assert.match(blockedLook.summary, /player\.respawn/);

    // 4) Explicit player.respawn succeeds, permits the client_command packet, and reads back recovered health + position.
    bot.entity.position = { x: 0.5, y: 70, z: 0.5 };
    const recovered = await adapter.actions.respawn!({});
    assert.equal(recovered.status, "completed", recovered.summary);
    assert.equal(recovered.observedOutcome, "confirmed");
    assert.equal(
      bot._client.writes.filter((p) => p.name === "client_command").length,
      1
    );
    assert.match(recovered.summary, /health=20/);
    assert.match(recovered.summary, /0\.5,70\.0,0\.5/);
  } finally {
    const closing = adapter.shutdown();
    bot.emit("end");
    await closing;
  }
});

test("furnace.operate template accepts wait_output without item constraint", () => {
  const dummyActions = {
    look: async () => { throw new Error("unused"); },
    pressKeys: async () => { throw new Error("unused"); },
    moveStep: async () => { throw new Error("unused"); },
    walkWaypoints: async () => { throw new Error("unused"); },
    mineCell: async () => { throw new Error("unused"); },
    placeCell: async () => { throw new Error("unused"); },
    interact: async () => { throw new Error("unused"); },
    useItem: async () => { throw new Error("unused"); },
    useItemHold: async () => { throw new Error("unused"); },
    hitEntity: async () => { throw new Error("unused"); },
    equip: async () => { throw new Error("unused"); },
    dismount: async () => { throw new Error("unused"); },
    respawn: async () => { throw new Error("unused"); },
    windowClick: async () => { throw new Error("unused"); },
    transfer: async () => { throw new Error("unused"); },
    toss: async () => { throw new Error("unused"); },
    merge: async () => { throw new Error("unused"); },
    craft: async () => { throw new Error("unused"); },
    furnace: async () => { throw new Error("unused"); },
    trade: async () => { throw new Error("unused"); },
    anvil: async () => { throw new Error("unused"); },
    enchant: async () => { throw new Error("unused"); },
  };
  const templates = createMinecraftBaseTemplates({ actions: dummyActions });
  const furnace = templates.find((t) => t.bindingKey === "minecraft-mineflayer/base/furnace");
  assert.ok(furnace);
  const validation = furnace.validateInputs!({
    position: { x: 1, y: 64, z: 2 },
    steps: [
      { kind: "put_input", count: 3, item: { name: "raw_iron" } },
      { kind: "put_fuel", count: 3, item: { name: "oak_planks" } },
      { kind: "wait_output", timeoutMs: 60_000 },
      { kind: "take_output" },
    ],
  });
  assert.equal(validation.ok, true, JSON.stringify(validation));

  const respawn = templates.find((t) => t.bindingKey === "minecraft-mineflayer/base/respawn");
  assert.ok(respawn);
  assert.equal(respawn.validateInputs!({}).ok, true);
  assert.equal(respawn.validateInputs!({ timeoutMs: 5_000 }).ok, true);
  assert.equal(respawn.validateInputs!({ timeoutMs: 0 }).ok, false);
});

test("death status_summary and player.death event report disabled auto-respawn and player.respawn capability", async () => {
  const {
    createActionAdapter,
    createActionTransport,
    startActionAdapter,
  } = await import("./fixtures/action-owner.ts");
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const received: unknown[] = [];
  const unsub = await adapter.eventSource.subscribe((raw) => {
    received.push(raw);
  });
  try {
    bot.isAlive = false;
    bot.health = 0;
    bot.emit("death");
    unsub();
    const deathRaw = received.find(
      (raw) => (raw as { facts?: { type?: string } })?.facts?.type === "player.death"
    );
    assert.ok(deathRaw !== undefined);
    const normalized = adapter.createEventNormalizer("ses_1").normalize(deathRaw);
    const sig = Array.isArray(normalized) ? normalized[0] : normalized;
    assert.ok(sig !== null && sig !== undefined);
    assert.match(sig.summary, /automatic respawn is disabled/);
    assert.match(sig.summary, /player\.respawn/);
  } finally {
    const closing = adapter.shutdown();
    bot.emit("end");
    await closing;
  }

  const snap = captureMinecraftSnapshot({
    bot: {
      health: 0,
      isAlive: false,
      entity: {
        position: { x: 0.5, y: 64, z: 0.5 },
        velocity: { x: 0, y: 0, z: 0 },
        yaw: 0,
        pitch: 0,
        eyeHeight: 1.62,
        onGround: true,
      },
    } as never,
    onlineState: "online",
    capturedAt: 1_000,
    captureId: "cap-dead",
    snapshotSeq: 1,
    sourceId: "minecraft-mineflayer",
    sourceEpoch: 1,
    environmentRevision: "rev-1",
    worldIdentity: "w",
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: 1,
    options: { includeNotableBlocks: false },
  });
  const statusVal = snap.observations.find((o) => o.key === "self.status_summary")?.value;
  assert.equal(statusVal?.type, "string");
  if (statusVal?.type === "string") {
    assert.match(statusVal.value, /dead \(auto-respawn disabled; call player\.respawn/);
  }
});

test("L5 spatial searchAnchors remembers distant observed stations, containers, and ores, revokes mined ores, and maps container contents to WorldModel", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createMinecraftSpatialMemory } = await import("../src/spatial/index.ts");
  const { mapContainerFactsToBatches } = await import("../src/observations/intake.ts");

  const dir = await mkdtemp(join(tmpdir(), "mc-l5-anchors-"));
  const spatial = createMinecraftSpatialMemory({
    databasePath: join(dir, "spatial.sqlite"),
    world: {
      worldId: "w-1",
      generation: "g-1",
      worldKey: "wk-1",
      adapterWorldIdentity: "127.0.0.1:25565",
    },
    sourceEpoch: 1,
    environmentRevision: "rev-1",
  });
  try {
    await spatial.initialize();
    await spatial.ingestSnapshot({
      captureId: "cap-1",
      snapshotSeq: 1,
      capturedAt: 2_000,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: "rev-1",
      worldIdentity: "127.0.0.1:25565",
      dimension: "overworld",
      onlineState: "online",
      scope: {
        radius: 16,
        maxEntities: 24,
        maxInventorySlots: 46,
        observations: 3,
        truncated: false,
        domains: [],
      },
      completeness: "complete",
      observations: [
        {
          key: "world.notable_block.10,64,-5",
          subject: { kind: "block", position: { x: 10, y: 64, z: -5 } },
          property: { namespace: "minecraft", name: "block.name" },
          status: "observed",
          value: { type: "string", value: "crafting_table" },
          origin: "current_view",
          observedAt: 2_000,
          method: "bot.blockAt.dda",
          evidenceRef: "e1",
        },
        {
          key: "world.notable_block.12,40,-5",
          subject: { kind: "block", position: { x: 12, y: 40, z: -5 } },
          property: { namespace: "minecraft", name: "block.name" },
          status: "observed",
          value: { type: "string", value: "iron_ore" },
          origin: "current_view",
          observedAt: 2_000,
          method: "bot.blockAt.dda",
          evidenceRef: "e2",
        },
        {
          key: "world.notable_block.11,64,-5",
          subject: { kind: "block", position: { x: 11, y: 64, z: -5 } },
          property: { namespace: "minecraft", name: "block.name" },
          status: "observed",
          value: { type: "string", value: "chest" },
          origin: "current_view",
          observedAt: 2_000,
          method: "bot.blockAt.dda",
          evidenceRef: "e3",
        },
      ],
    });

    const scope = spatial.createScope("overworld");
    const callCtx = {
      scope: { type: "agent" as const, agentId: "agent-1" },
      spatialScope: scope,
    };
    // Query from 100 blocks away — well outside the local ±16 metric window!
    const allRes = await spatial.searchAnchors(
      { scope, center: [110, 10, -5], limit: 10 },
      callCtx
    );
    assert.equal(allRes.anchors.length, 3);
    assert.ok(allRes.anchors.some((a) => a.category === "station" && a.label === "crafting_table"));
    assert.ok(allRes.anchors.some((a) => a.category === "container" && a.label === "chest"));
    assert.ok(allRes.anchors.some((a) => a.category === "resource" && a.label === "iron_ore"));

    // Window-shell container facts store externalRef as "overworld:x,y,z" with blockName in hostData;
    // searchAnchors must still surface blockName ("barrel") as the label and match query "barrel".
    spatial.ingestContainerFact({
      worldIdentity: "127.0.0.1:25565",
      worldGeneration: "g-1",
      dimension: "overworld",
      sourceEpoch: 1,
      position: { x: 14, y: 64, z: -5 },
      blockName: "barrel",
      observedAt: 2_500,
      stale: false,
      confirmedEmpty: true,
      slots: [],
    });
    const barrelRes = await spatial.searchAnchors(
      { scope, query: "barrel", center: [110, 10, -5], limit: 10 },
      callCtx
    );
    assert.ok(
      barrelRes.anchors.some((a) => a.category === "container" && a.label === "barrel"),
      `expected barrel container anchor label, got: ${JSON.stringify(barrelRes.anchors)}`
    );

    // Mining iron_ore (observing air at 12,40,-5) revokes the resource anchor automatically.
    await spatial.ingestSnapshot({
      captureId: "cap-2",
      snapshotSeq: 2,
      capturedAt: 3_000,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: "rev-1",
      worldIdentity: "127.0.0.1:25565",
      dimension: "overworld",
      onlineState: "online",
      scope: {
        radius: 16,
        maxEntities: 24,
        maxInventorySlots: 46,
        observations: 1,
        truncated: false,
        domains: [],
      },
      completeness: "complete",
      observations: [
        {
          key: "world.sample_block.12,40,-5",
          subject: { kind: "block", position: { x: 12, y: 40, z: -5 } },
          property: { namespace: "minecraft", name: "block.name" },
          status: "observed",
          value: { type: "string", value: "air" },
          origin: "local_sensor",
          observedAt: 3_000,
          method: "bot.blockAt",
          evidenceRef: "e4",
        },
      ],
    });
    const oreRes = await spatial.searchAnchors(
      { scope, query: "iron_ore", center: [110, 10, -5], limit: 10 },
      callCtx
    );
    assert.equal(oreRes.anchors.length, 0, "mined iron_ore must be revoked from remembered anchors");

    // Verify container facts map cleanly into WorldModel assertions with locationRef + items map.
    const batches = mapContainerFactsToBatches(
      [
        {
          worldIdentity: "127.0.0.1:25565",
          worldGeneration: "g-1",
          dimension: "overworld",
          sourceEpoch: 1,
          position: { x: 11, y: 64, z: -5 },
          blockName: "chest",
          observedAt: 4_000,
          stale: false,
          confirmedEmpty: false,
          slots: [
            {
              namespace: "window",
              slot: 0,
              item: {
                name: "iron_ingot",
                type: 265,
                slot: 0,
                count: 12,
                metadata: null,
                nbtHash: null,
                durabilityUsed: null,
                maxDurability: null,
                customName: null,
                enchants: [],
              },
            },
          ],
        },
      ],
      {
        world: {
          worldId: "w-1",
          generation: "g-1",
          adapterId: "minecraft-mineflayer",
        },
        recordedAt: 4_100,
      }
    );
    assert.equal(batches.length, 1);
    const obs = batches[0]!.observations[0]!;
    assert.equal(obs.kind, "assertion");
    assert.equal(obs.subject.kind, "object");
    if (obs.subject.kind === "object") {
      assert.equal(obs.subject.objectId, "minecraft:block:11,64,-5");
      assert.equal(obs.subject.locationRef?.resourceId, "minecraft:block:11,64,-5");
    }
    assert.equal(obs.property.name, "container.contents");
    assert.deepEqual(
      (obs.value as { value: { items: Record<string, number> } }).value.items,
      { iron_ingot: 12 }
    );
  } finally {
    await spatial.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Batch 35: block.gather stops after first block on bare-hand !canHarvest without auto-equipping", async () => {
  const world = new Map<string, string>([
    ["1,64,0", "stone"],
    ["2,64,0", "stone"],
    ["3,64,0", "stone"],
  ]);
  let equipCalls = 0;
  let mineCalls = 0;
  const snapshot = (): MinecraftObservationSnapshot =>
    ({
      captureId: `cap-${mineCalls}`,
      snapshotSeq: mineCalls + 1,
      capturedAt: 1000,
      sourceId: "s",
      sourceEpoch: 1,
      environmentRevision: "rev-1",
      worldIdentity: "w",
      dimension: "overworld",
      onlineState: "online",
      scope: {
        radius: 8,
        maxEntities: 8,
        maxInventorySlots: 46,
        observations: 0,
        truncated: false,
        domains: ["self", "inventory"],
      },
      completeness: "complete",
      observations: [
        {
          key: "self.position",
          subject: { kind: "self" },
          property: { namespace: "minecraft", name: "self.position" },
          status: "observed",
          value: { type: "json", schemaId: "minecraft.vec3.v1", value: { x: 0.5, y: 64, z: 0.5 } },
          origin: "local_sensor",
          observedAt: 1000,
          method: "test",
          evidenceRef: "self.position",
        },
        {
          key: "inventory.empty_slots",
          subject: { kind: "self" },
          property: { namespace: "minecraft", name: "inventory.empty_slots" },
          status: "observed",
          value: { type: "number", value: 35 },
          origin: "local_sensor",
          observedAt: 1000,
          method: "test",
          evidenceRef: "inventory.empty_slots",
        },
        {
          key: "inventory.slot.11",
          subject: { kind: "self" },
          property: { namespace: "minecraft", name: "inventory.slot" },
          status: "observed",
          value: {
            type: "json",
            schemaId: "minecraft.inventory_slot.v1",
            value: { slot: 11, name: "wooden_pickaxe", count: 1 },
          },
          origin: "local_sensor",
          observedAt: 1000,
          method: "test",
          evidenceRef: "inventory.slot.11",
        },
      ],
    }) as MinecraftObservationSnapshot;

  const caps = createMinecraftCapabilities({
    body: {
      captureSnapshot: snapshot,
      readEnvironmentIdentity: () => ({
        worldIdentity: "w",
        dimension: "overworld",
        sourceEpoch: 1,
        environmentRevision: "rev-1",
      }),
      readBlocks: (positions) => ({
        capturedAt: 1000,
        sourceEpoch: 1,
        environmentRevision: "rev-1",
        worldIdentity: "w",
        dimension: "overworld",
        onlineState: "online",
        facts: positions.map((p) => {
          const name = world.get(`${p.x},${p.y},${p.z}`) ?? "air";
          return {
            position: p,
            status: "observed" as const,
            block: name,
            stateId: name === "air" ? 0 : 1,
            diggable: name !== "air",
            properties: null,
            origin: "local_sensor" as const,
            method: "bot.blockAt" as const,
            observedAt: 1000,
          };
        }),
      }),
      findObservedBlocks: ({ block }) =>
        [...world.entries()]
          .filter(([, name]) => name === block)
          .map(([k]) => {
            const [x, y, z] = k.split(",").map(Number);
            return { x: x!, y: y!, z: z! };
          }),
      actions: {
        look: async () => { throw new Error("unused"); },
        pressKeys: async () => { throw new Error("unused"); },
        placeCell: async () => { throw new Error("unused"); },
        interact: async () => { throw new Error("unused"); },
        useItem: async () => { throw new Error("unused"); },
        useItemHold: async () => { throw new Error("unused"); },
        hitEntity: async () => { throw new Error("unused"); },
        dismount: async () => { throw new Error("unused"); },
        equip: async () => {
          equipCalls += 1;
          throw new Error("gather must never auto-equip a tool");
        },
        mineCell: async (req) => {
          mineCalls += 1;
          assert.equal(req.tool, undefined, "gather must not inject an unrequested tool");
          world.set(`${req.position.x},${req.position.y},${req.position.z}`, "air");
          return {
            actionId: `mine-${mineCalls}`,
            actionType: "mine_cell",
            status: "completed",
            acceptedAt: 1000,
            startedAt: 1000,
            returnedAt: 1050,
            sourceEpoch: 1,
            environmentRevision: "rev-1",
            worldIdentity: "w",
            worldGeneration: "",
            ownerId: "o",
            dimension: "overworld",
            target: { kind: "block", position: req.position },
            inputs: {},
            sdkOutcome: "returned",
            observedOutcome: "confirmed",
            stopReason: null,
            expectedEffects: [],
            observedEffects: [
              {
                kind: "block.harvest",
                target: `${req.position.x},${req.position.y},${req.position.z}`,
                observed: { canHarvest: false, heldItem: "empty hand" },
                source: "readback",
                observedAt: 1050,
              },
            ],
            effectsKnown: true,
            attribution: "exact_target_effect",
            evidenceRefs: [],
            summary:
              "mine_cell removed stone at 1,64,0 (now air) (broke with empty hand; no item drop — requires proper pickaxe/tool tier to harvest)",
          } as never;
        },
      },
    },
  });

  const res = await caps.gather({
    block: "stone",
    count: 5,
    maxRadius: 8,
    authorization: { edit: true, maxActions: 10 },
  });
  assert.equal(res.status, "partial");
  assert.equal(res.stopReason, "tool_requirement_unmet");
  assert.equal(res.minedCount, 1, "must stop after first unharvestable block instead of wasting 5 digs");
  assert.equal(mineCalls, 1);
  assert.equal(equipCalls, 0, "must never auto-equip wooden_pickaxe from slot 11");
  assert.match(res.summary, /collected: none/);
  assert.match(res.summary, /empty hand/);
  assert.match(res.summary, /no item drop/);
});

test("Batch 35: container ledger persists across restarts with honest stale flag and deduplicates across epochs", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createMinecraftContainerLedger } = await import("../src/inventory/ledger.ts");

  const dir = await mkdtemp(join(tmpdir(), "curio-container-ledger-"));
  const filePath = join(dir, "container-ledger.json");
  try {
    const ledger1 = createMinecraftContainerLedger({
      filePath,
      staleAfterMs: 60_000,
      worldIdentity: "127.0.0.1:25565",
      worldGeneration: "gen-1",
    });
    ledger1.record({
      worldIdentity: "127.0.0.1:25565",
      worldGeneration: "gen-1",
      dimension: "overworld",
      sourceEpoch: 1,
      position: { x: 10, y: 64, z: -4 },
      blockName: "chest",
      observedAt: 1_000,
      stale: false,
      confirmedEmpty: false,
      slots: [
        {
          namespace: "window",
          slot: 0,
          item: {
            name: "iron_ingot",
            count: 9,
            type: 265,
            metadata: 0,
            nbtHash: null,
            durabilityUsed: null,
            maxDurability: null,
            customName: null,
            enchants: null,
            slot: 0,
          },
        },
      ],
    });
    // Reconnect (sourceEpoch 2) re-observing the same chest overwrites in place.
    ledger1.record({
      worldIdentity: "127.0.0.1:25565",
      worldGeneration: "gen-1",
      dimension: "overworld",
      sourceEpoch: 2,
      position: { x: 10, y: 64, z: -4 },
      blockName: "chest",
      observedAt: 2_000,
      stale: false,
      confirmedEmpty: false,
      slots: [
        {
          namespace: "window",
          slot: 0,
          item: {
            name: "iron_ingot",
            count: 14,
            type: 265,
            metadata: 0,
            nbtHash: null,
            durabilityUsed: null,
            maxDurability: null,
            customName: null,
            enchants: null,
            slot: 0,
          },
        },
      ],
    });
    const live = ledger1.readAll(3_000);
    assert.equal(live.length, 1);
    assert.equal(live[0]!.stale, false);
    assert.equal(live[0]!.slots[0]!.item?.count, 14);

    // Simulated process restart: reloaded entries MUST report stale=true even within staleAfterMs.
    ledger1.flush();
    const ledger2 = createMinecraftContainerLedger({
      filePath,
      staleAfterMs: 60_000,
      worldIdentity: "127.0.0.1:25565",
      worldGeneration: "gen-1",
    });
    const reloaded = ledger2.readAll(3_000);
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0]!.stale, true, "prior-run persisted container must be marked stale until re-observed");
    assert.equal(reloaded[0]!.slots[0]!.item?.count, 14);

    // Different worldGeneration must NOT leak prior world's containers.
    const otherWorld = createMinecraftContainerLedger({
      filePath,
      staleAfterMs: 60_000,
      worldIdentity: "127.0.0.1:25565",
      worldGeneration: "gen-2",
    });
    assert.equal(otherWorld.readAll(3_000).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Batch 35: inventory.find_item and spatial.query return observed facts across backpack, containers, and spatial anchors", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createMinecraftSpatialMemory } = await import("../src/spatial/memory.ts");

  const dir = await mkdtemp(join(tmpdir(), "curio-query-skills-"));
  const spatial = createMinecraftSpatialMemory({
    databasePath: join(dir, "spatial.sqlite"),
    world: {
      worldId: "w-1",
      generation: "g-1",
      worldKey: "wk-1",
      adapterWorldIdentity: "127.0.0.1:25565",
    },
    sourceEpoch: 1,
    environmentRevision: "rev-1",
  });
  await spatial.initialize();
  try {
    await spatial.ingestSnapshot({
      captureId: "cap-q1",
      snapshotSeq: 1,
      capturedAt: 4_000,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: "rev-1",
      worldIdentity: "127.0.0.1:25565",
      dimension: "overworld",
      onlineState: "online",
      scope: {
        radius: 16,
        maxEntities: 16,
        maxInventorySlots: 46,
        observations: 4,
        truncated: false,
        domains: [],
      },
      completeness: "complete",
      observations: [
        {
          key: "world.notable_block.10,64,-4",
          subject: { kind: "block", position: { x: 10, y: 64, z: -4 } },
          property: { namespace: "minecraft", name: "block.name" },
          status: "observed",
          value: { type: "string", value: "chest" },
          origin: "current_view",
          observedAt: 4_000,
          method: "los_dda",
          evidenceRef: "e1",
        },
        {
          key: "world.notable_block.25,64,-4",
          subject: { kind: "block", position: { x: 25, y: 64, z: -4 } },
          property: { namespace: "minecraft", name: "block.name" },
          status: "observed",
          value: { type: "string", value: "barrel" },
          origin: "current_view",
          observedAt: 4_000,
          method: "los_dda",
          evidenceRef: "e2",
        },
        {
          key: "world.notable_block.12,64,-4",
          subject: { kind: "block", position: { x: 12, y: 64, z: -4 } },
          property: { namespace: "minecraft", name: "block.name" },
          status: "observed",
          value: { type: "string", value: "crafting_table" },
          origin: "current_view",
          observedAt: 4_000,
          method: "los_dda",
          evidenceRef: "e3",
        },
        {
          key: "world.notable_block.50,12,-4",
          subject: { kind: "block", position: { x: 50, y: 12, z: -4 } },
          property: { namespace: "minecraft", name: "block.name" },
          status: "observed",
          value: { type: "string", value: "diamond_ore" },
          origin: "current_view",
          observedAt: 4_000,
          method: "los_dda",
          evidenceRef: "e4",
        },
      ],
    });

    const loadedBlocks = new Map<string, string>([
      ["10,64,-4", "chest"],
      // Container at (15,64,-4) was broken and is now air -> must be omitted.
      ["15,64,-4", "air"],
    ]);

    const snapshot = (): MinecraftObservationSnapshot =>
      ({
        captureId: "cap-live",
        snapshotSeq: 2,
        capturedAt: 5_000,
        sourceId: "s",
        sourceEpoch: 1,
        environmentRevision: "rev-1",
        worldIdentity: "127.0.0.1:25565",
        dimension: "overworld",
        onlineState: "online",
        scope: {
          radius: 8,
          maxEntities: 8,
          maxInventorySlots: 46,
          observations: 0,
          truncated: false,
          domains: ["self", "inventory"],
        },
        completeness: "complete",
        observations: [
          {
            key: "self.position",
            subject: { kind: "self" },
            property: { namespace: "minecraft", name: "self.position" },
            status: "observed",
            value: { type: "json", schemaId: "minecraft.vec3.v1", value: { x: 0.5, y: 64, z: -4.5 } },
            origin: "local_sensor",
            observedAt: 5_000,
            method: "test",
            evidenceRef: "self.position",
          },
          {
            key: "inventory.empty_slots",
            subject: { kind: "self" },
            property: { namespace: "minecraft", name: "inventory.empty_slots" },
            status: "observed",
            value: { type: "number", value: 34 },
            origin: "local_sensor",
            observedAt: 5_000,
            method: "test",
            evidenceRef: "inventory.empty_slots",
          },
          {
            key: "inventory.slot.36",
            subject: { kind: "self" },
            property: { namespace: "minecraft", name: "inventory.slot" },
            status: "observed",
            value: {
              type: "json",
              schemaId: "minecraft.inventory_slot.v1",
              value: { slot: 36, name: "iron_ingot", count: 2 },
            },
            origin: "local_sensor",
            observedAt: 5_000,
            method: "test",
            evidenceRef: "inventory.slot.36",
          },
        ],
      }) as MinecraftObservationSnapshot;

    let chestSlots = [24, 2, 11].map((slot) => ({ slot, name: "iron_ingot", count: slot === 24 ? 8 : 1 }));
    const caps = createMinecraftCapabilities({
      spatial,
      worldGeneration: "g-1",
      now: () => 5_000,
      body: {
        captureSnapshot: snapshot,
        readEnvironmentIdentity: () => ({
          worldIdentity: "127.0.0.1:25565",
          dimension: "overworld",
          sourceEpoch: 1,
          environmentRevision: "rev-1",
        }),
        readBlocks: (positions) => ({
          capturedAt: 5_000,
          sourceEpoch: 1,
          environmentRevision: "rev-1",
          worldIdentity: "127.0.0.1:25565",
          dimension: "overworld",
          onlineState: "online",
          facts: positions.map((p) => {
            const b = loadedBlocks.get(`${p.x},${p.y},${p.z}`);
            return {
              position: p,
              status: b === undefined ? ("not_loaded" as const) : ("observed" as const),
              block: b ?? null,
              stateId: b === "air" ? 0 : b === undefined ? null : 1,
              diggable: b !== undefined && b !== "air",
              properties: null,
              origin: "local_sensor" as const,
              method: "bot.blockAt" as const,
              observedAt: 5_000,
            };
          }),
        }),
        readContainerFacts: () => [
          {
            worldIdentity: "127.0.0.1:25565",
            worldGeneration: "g-1",
            dimension: "overworld",
            sourceEpoch: 1,
            position: { x: 10, y: 64, z: -4 },
            blockName: "chest",
            observedAt: 4_500,
            stale: false,
            confirmedEmpty: false,
            slots: chestSlots.map(({ slot, name, count }) =>
              ({
                namespace: "window",
                slot,
                item: {
                  name,
                  count,
                  type: 265,
                  metadata: 0,
                  nbtHash: null,
                  durabilityUsed: null,
                  maxDurability: null,
                  customName: null,
                  enchants: null,
                  slot,
                },
              })
            ),
          },
          {
            worldIdentity: "127.0.0.1:25565",
            worldGeneration: "g-1",
            dimension: "overworld",
            sourceEpoch: 1,
            position: { x: 15, y: 64, z: -4 },
            blockName: "chest",
            observedAt: 4_000,
            stale: false,
            confirmedEmpty: false,
            slots: [
              {
                namespace: "window",
                slot: 0,
                item: {
                  name: "iron_ingot",
                  count: 64,
                  type: 265,
                  metadata: 0,
                  nbtHash: null,
                  durabilityUsed: null,
                  maxDurability: null,
                  customName: null,
                  enchants: null,
                  slot: 0,
                },
              },
            ],
          },
          {
            worldIdentity: "127.0.0.1:25565",
            worldGeneration: "g-1",
            dimension: "nether",
            sourceEpoch: 1,
            position: { x: 0, y: 70, z: 0 },
            blockName: "chest",
            observedAt: 3_000,
            stale: true,
            confirmedEmpty: false,
            slots: [
              {
                namespace: "window",
                slot: 0,
                item: {
                  name: "iron_ingot",
                  count: 5,
                  type: 265,
                  metadata: 0,
                  nbtHash: null,
                  durabilityUsed: null,
                  maxDurability: null,
                  customName: null,
                  enchants: null,
                  slot: 0,
                },
              },
            ],
          },
        ],
        actions: {
          look: async () => { throw new Error("unused"); },
          pressKeys: async () => { throw new Error("unused"); },
          mineCell: async () => { throw new Error("unused"); },
          placeCell: async () => { throw new Error("unused"); },
          interact: async () => { throw new Error("unused"); },
          useItem: async () => { throw new Error("unused"); },
          useItemHold: async () => { throw new Error("unused"); },
          hitEntity: async () => { throw new Error("unused"); },
          equip: async () => { throw new Error("unused"); },
          dismount: async () => { throw new Error("unused"); },
        },
      },
    });

    const found = await caps.findItem({ item: "iron_ingot", count: 8 });
    assert.equal(found.status, "completed");
    assert.equal(found.backpackCount, 2);
    assert.equal(found.knownContainerTotal, 10, "broken chest at 15,64,-4 must be excluded");
    assert.equal(found.otherDimensionContainerTotal, 5);
    assert.equal(found.containers.length, 2);
    for (const item of ["iron_ingot", "*"]) {
      const result = await caps.findItem({ item });
      assert.deepEqual(result.containers[0]!.items[0]!.slots, [2, 11, 24]);
      if (item !== "*") assert.match(result.summary, /\[w2,w11,w24\]/);
    }
    for (const [label, matchingSlots, hint] of [
      ["full chest", [24], "[w24]"],
      ["truncated hint", [24, 11, 6, 5, 4, 2, 0], "[w0,w2,w4,w5,w6,w11,+1]"],
    ] as const) {
      chestSlots = Array.from({ length: 27 }, (_, slot) => ({
        slot, name: matchingSlots.some((match) => match === slot) ? "obsidian" : "stone",
        count: slot === 24 ? 3 : 1,
      })).reverse();
      const result = await caps.findItem({ item: "obsidian" });
      assert.deepEqual(result.containers[0]!.items[0]!.slots, [...matchingSlots].sort((a, b) => a - b), label);
      assert.ok(result.summary.includes(hint), `${label}: ${result.summary}`);
      const wildcard = await caps.findItem({ item: "*" });
      assert.deepEqual(wildcard.containers[0]!.items.find(({ item }) => item === "obsidian")?.slots,
        [...matchingSlots].sort((a, b) => a - b), label);
      assert.deepEqual(wildcard.containers[0]!.items.find(({ item }) => item === "stone")?.slots,
        Array.from({ length: 27 }, (_, slot) => slot).filter((slot) => !matchingSlots.some((match) => match === slot)), label);
    }
    assert.equal(found.containers[0]!.dimension, "overworld");
    assert.equal(found.containers[0]!.sufficient, true);
    assert.equal(found.containers[1]!.dimension, "nether");
    assert.equal(found.containers[1]!.stale, true);
    assert.equal(found.unopenedContainers.length, 1);
    assert.equal(found.unopenedContainers[0]!.label, "barrel");
    assert.match(found.summary, /unopened_containers=1 \[barrel@\(25,64,-4\)/);

    const missingWheat = await caps.findItem({ item: "wheat" });
    assert.equal(missingWheat.status, "completed");
    assert.equal(missingWheat.knownContainerTotal, 0);
    assert.match(
      missingWheat.summary,
      /0 in 2 remembered container\(s\); ledger only, does not live-scan unopened containers/
    );
    assert.match(missingWheat.summary, /unopened_containers=1 \[barrel@\(25,64,-4\)/);

    const chestQuery = await caps.findItem({ item: "chest" });
    assert.equal(chestQuery.status, "completed");
    assert.match(chestQuery.summary, /spatial\.query\(category="container"\)/);

    const stations = await caps.querySpatial({ category: "station" });
    assert.equal(stations.status, "completed");
    assert.equal(stations.anchors.length, 1);
    assert.equal(stations.anchors[0]!.label, "crafting_table");

    const ores = await caps.querySpatial({ category: "resource", query: "diamond" });
    assert.equal(ores.status, "completed");
    assert.equal(ores.anchors.length, 1);
    assert.equal(ores.anchors[0]!.label, "diamond_ore");

    const nearbyOnly = await caps.querySpatial({ category: "resource", maxDistance: 20 });
    assert.equal(nearbyOnly.anchors.length, 0, "diamond_ore at ~72m must be excluded by maxDistance=20");
  } finally {
    await spatial.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Batch 36: non-DDA local_sensor navigation scans never index buried ores as spatial anchors", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createMinecraftSpatialMemory } = await import("../src/spatial/memory.ts");

  const dir = await mkdtemp(join(tmpdir(), "curio-no-xray-anchors-"));
  const spatial = createMinecraftSpatialMemory({
    databasePath: join(dir, "spatial.sqlite"),
    world: {
      worldId: "w-1",
      generation: "g-1",
      worldKey: "wk-1",
      adapterWorldIdentity: "127.0.0.1:25565",
    },
    sourceEpoch: 1,
    environmentRevision: "rev-1",
  });
  await spatial.initialize();
  try {
    // 1) Ingest buried iron_ore and diamond_ore via local_sensor (navigation cube scan, non-DDA).
    await spatial.ingestSnapshot({
      captureId: "cap-nav-cube",
      snapshotSeq: 1,
      capturedAt: 1_000,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: "rev-1",
      worldIdentity: "127.0.0.1:25565",
      dimension: "overworld",
      onlineState: "online",
      scope: {
        radius: 16,
        maxEntities: 16,
        maxInventorySlots: 46,
        observations: 3,
        truncated: false,
        domains: [],
      },
      completeness: "complete",
      observations: [
        {
          key: "world.sample_block.10,50,-4",
          subject: { kind: "block", position: { x: 10, y: 50, z: -4 } },
          property: { namespace: "minecraft", name: "block.name" },
          status: "observed",
          value: { type: "string", value: "iron_ore" },
          origin: "local_sensor",
          observedAt: 1_000,
          method: "bot.blockAt",
          evidenceRef: "e1",
        },
        {
          key: "world.sample_block.10,12,-4",
          subject: { kind: "block", position: { x: 10, y: 12, z: -4 } },
          property: { namespace: "minecraft", name: "block.name" },
          status: "observed",
          value: { type: "string", value: "diamond_ore" },
          origin: "local_sensor",
          observedAt: 1_000,
          method: "bot.blockAt",
          evidenceRef: "e2",
        },
        {
          key: "world.notable_block.5,64,-4",
          subject: { kind: "block", position: { x: 5, y: 64, z: -4 } },
          property: { namespace: "minecraft", name: "block.name" },
          status: "observed",
          value: { type: "string", value: "coal_ore" },
          origin: "current_view",
          observedAt: 1_000,
          method: "los_dda",
          evidenceRef: "e3",
        },
      ],
    });
    const scope = spatial.createScope("overworld");
    const callCtx = {
      scope: { type: "agent" as const, agentId: "agent-1" },
      spatialScope: scope,
    };
    const found = await spatial.searchAnchors(
      { scope, center: [5, 64, -4], limit: 20 },
      callCtx
    );
    assert.deepEqual(
      found.anchors.map((a) => a.label),
      ["coal_ore"],
      "only physically line-of-sight current_view ores may be indexed as anchors"
    );
    const summary = spatial.readSummary("overworld");
    assert.equal(summary.initialized, true);
    assert.equal(summary.resources, 1);

    // 2) Mining the visible coal_ore (local_sensor air readback) still revokes the tracked anchor.
    await spatial.ingestSnapshot({
      captureId: "cap-revoke",
      snapshotSeq: 2,
      capturedAt: 2_000,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: "rev-1",
      worldIdentity: "127.0.0.1:25565",
      dimension: "overworld",
      onlineState: "online",
      scope: {
        radius: 16,
        maxEntities: 16,
        maxInventorySlots: 46,
        observations: 1,
        truncated: false,
        domains: [],
      },
      completeness: "complete",
      observations: [
        {
          key: "world.sample_block.5,64,-4",
          subject: { kind: "block", position: { x: 5, y: 64, z: -4 } },
          property: { namespace: "minecraft", name: "block.name" },
          status: "observed",
          value: { type: "string", value: "air" },
          origin: "local_sensor",
          observedAt: 2_000,
          method: "bot.blockAt",
          evidenceRef: "e4",
        },
      ],
    });
    const afterRevoke = await spatial.searchAnchors(
      { scope, center: [5, 64, -4], limit: 20 },
      callCtx
    );
    assert.equal(afterRevoke.anchors.length, 0);
  } finally {
    await spatial.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Batch 36: block.gather prefers eye/torso-height oak_log over high canopy oak_log without substituting leaves", async () => {
  const mined: Array<{ x: number; y: number; z: number }> = [];
  const world = new Map<string, string>([
    ["2,68,0", "oak_log"], // canopy height (dy = +4)
    ["2,65,0", "oak_log"], // eye height (dy = +1)
    ["2,64,0", "oak_log"], // foot height (dy = 0)
  ]);
  const snapshot = (): MinecraftObservationSnapshot =>
    ({
      captureId: "cap-trunk",
      snapshotSeq: 1,
      capturedAt: 1000,
      sourceId: "s",
      sourceEpoch: 1,
      environmentRevision: "rev-1",
      worldIdentity: "w",
      dimension: "overworld",
      onlineState: "online",
      scope: {
        radius: 8,
        maxEntities: 8,
        maxInventorySlots: 46,
        observations: 0,
        truncated: false,
        domains: ["self", "inventory"],
      },
      completeness: "complete",
      observations: [
        {
          key: "self.position",
          subject: { kind: "self" },
          property: { namespace: "minecraft", name: "self.position" },
          status: "observed",
          value: { type: "json", schemaId: "minecraft.vec3.v1", value: { x: 0.5, y: 64, z: 0.5 } },
          origin: "local_sensor",
          observedAt: 1000,
          method: "test",
          evidenceRef: "self.position",
        },
        {
          key: "inventory.empty_slots",
          subject: { kind: "self" },
          property: { namespace: "minecraft", name: "inventory.empty_slots" },
          status: "observed",
          value: { type: "number", value: 35 },
          origin: "local_sensor",
          observedAt: 1000,
          method: "test",
          evidenceRef: "inventory.empty_slots",
        },
      ],
    }) as MinecraftObservationSnapshot;

  const caps = createMinecraftCapabilities({
    body: {
      captureSnapshot: snapshot,
      readEnvironmentIdentity: () => ({
        worldIdentity: "w",
        dimension: "overworld",
        sourceEpoch: 1,
        environmentRevision: "rev-1",
      }),
      readBlocks: (positions) => ({
        capturedAt: 1000,
        sourceEpoch: 1,
        environmentRevision: "rev-1",
        worldIdentity: "w",
        dimension: "overworld",
        onlineState: "online",
        facts: positions.map((p) => {
          const name = world.get(`${p.x},${p.y},${p.z}`) ?? "air";
          return {
            position: p,
            status: "observed" as const,
            block: name,
            stateId: name === "air" ? 0 : 1,
            diggable: name !== "air",
            properties: null,
            origin: "local_sensor" as const,
            method: "bot.blockAt" as const,
            observedAt: 1000,
          };
        }),
      }),
      // Deliberately return the canopy block first to confirm gather re-ranks it.
      findObservedBlocks: () => [
        { x: 2, y: 68, z: 0 },
        { x: 2, y: 64, z: 0 },
        { x: 2, y: 65, z: 0 },
      ],
      actions: {
        look: async () => { throw new Error("unused"); },
        pressKeys: async () => { throw new Error("unused"); },
        placeCell: async () => { throw new Error("unused"); },
        interact: async () => { throw new Error("unused"); },
        useItem: async () => { throw new Error("unused"); },
        useItemHold: async () => { throw new Error("unused"); },
        hitEntity: async () => { throw new Error("unused"); },
        equip: async () => { throw new Error("unused"); },
        dismount: async () => { throw new Error("unused"); },
        mineCell: async (req) => {
          mined.push(req.position);
          world.set(`${req.position.x},${req.position.y},${req.position.z}`, "air");
          return {
            actionId: `mine-${mined.length}`,
            actionType: "mine_cell",
            status: "completed",
            acceptedAt: 1000,
            startedAt: 1000,
            returnedAt: 1050,
            sourceEpoch: 1,
            environmentRevision: "rev-1",
            worldIdentity: "w",
            worldGeneration: "",
            ownerId: "o",
            dimension: "overworld",
            target: { kind: "block", position: req.position },
            inputs: {},
            sdkOutcome: "returned",
            observedOutcome: "confirmed",
            stopReason: null,
            expectedEffects: [],
            observedEffects: [],
            effectsKnown: true,
            attribution: "exact_target_effect",
            evidenceRefs: [],
            summary: "mined oak_log",
          } as never;
        },
      },
    },
  });

  const res = await caps.gather({
    block: "oak_log",
    count: 2,
    maxRadius: 8,
    authorization: { edit: true, maxActions: 5 },
  });
  assert.equal(res.status, "completed");
  assert.equal(mined.length, 2);
  assert.ok(
    mined.every((p) => p.y <= 65),
    `expected trunk-base logs (y<=65) before canopy y=68, got ${JSON.stringify(mined)}`
  );
});

test("Batch 37: navigationSampleRadius covers dy=-5, placeCell supports auto side-attach + sneak, and identical spare tools in main inventory equip cleanly", async () => {
  // 1) navigationSampleRadius covers dy = -5 (land-search default maxDrop=4 + support below)
  const snap = captureMinecraftSnapshot({
    bot: {
      health: 20,
      food: 20,
      isAlive: true,
      entity: {
        position: { x: 0.5, y: 41, z: 0.5 },
        velocity: { x: 0, y: 0, z: 0 },
        yaw: 0,
        pitch: 0,
        eyeHeight: 1.62,
        onGround: true,
      },
      blockAt: (p: { x: number; y: number; z: number }) =>
        makeBlock(p.y <= 35 ? "stone" : "air", p.x, p.y, p.z),
    } as never,
    onlineState: "online",
    capturedAt: 1_000,
    captureId: "cap-dy5",
    snapshotSeq: 1,
    sourceId: "s",
    sourceEpoch: 1,
    environmentRevision: "rev-1",
    worldIdentity: "w",
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: 1,
    options: { navigationSampleRadius: 2 },
  });
  assert.ok(
    snap.observations.some(
      (o) =>
        o.subject.kind === "block" &&
        o.subject.position.x === 1 &&
        o.subject.position.y === 36 &&
        o.subject.position.z === 0
    ),
    "navigationSampleRadius must include dy=-5 (y=36 for feetY=41) so columnSurfaces never reports false UNKNOWN on 4-block drops"
  );

  // 2) placeCell auto-attaches to horizontal side face over air AND holds/releases sneak when sneak=true,
  //    AND equipping one of two identical unused stone_pickaxes in main inventory slots 17 & 18 succeeds.
  const {
    createActionAdapter,
    createActionTransport,
    startActionAdapter,
  } = await import("./fixtures/action-owner.ts");
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  try {
    const blocks = new Map<string, string>([
      ["0,63,0", "stone"],
      ["1,63,0", "air"],
      ["1,62,0", "air"], // empty air below target (1,63,0) -> must side-attach to (0,63,0) face east!
    ]);
    let sneakSeenDuringPlace = false;
    let sneakReleasedAfter = false;
    const sneakStates: boolean[] = [];
    const cobble = {
      name: "cobblestone",
      type: 4,
      metadata: 0,
      count: 16,
      slot: 36,
      nbt: null,
      durabilityUsed: null,
      maxDurability: null,
    };
    const pick17 = {
      name: "stone_pickaxe",
      type: 274,
      metadata: 0,
      count: 1,
      slot: 17,
      nbt: null,
      durabilityUsed: 0,
      maxDurability: 131,
    };
    const pick18 = {
      name: "stone_pickaxe",
      type: 274,
      metadata: 0,
      count: 1,
      slot: 18,
      nbt: null,
      durabilityUsed: 0,
      maxDurability: 131,
    };
    let held: unknown = cobble;
    let invItems: Array<typeof cobble | typeof pick17> = [cobble, pick17, pick18];
    let currentSneak = false;
    Object.assign(bot, {
      heldItem: held,
      entity: {
        id: 1,
        // Sneaking past the east edge of (0,63,0) so the east face is physically visible to the eye.
        position: { x: 1.15, y: 64, z: 0.5 },
        velocity: { x: 0, y: 0, z: 0 },
        yaw: 0,
        pitch: 0,
        eyeHeight: 1.62,
        onGround: true,
      },
      inventory: {
        slots: Array.from({ length: 46 }, (_, i) => invItems.find((it) => it.slot === i) ?? null),
        items: () => invItems,
      },
      setControlState: (key: string, val: boolean) => {
        if (key === "sneak") {
          currentSneak = val;
          sneakStates.push(val);
        }
      },
      getControlState: (key: string) => (key === "sneak" ? currentSneak : false),
      blockAt: (p: { x: number; y: number; z: number }) =>
        makeBlock(blocks.get(`${p.x},${p.y},${p.z}`) ?? "air", p.x, p.y, p.z),
      equip: async (item: typeof pick17) => {
        held = item;
        (bot as unknown as { heldItem: unknown }).heldItem = item;
        if (item.slot === 17) {
          invItems = [cobble, { ...pick17, slot: 37 }, pick18];
          (bot.inventory as { slots: unknown[] }).slots = Array.from(
            { length: 46 },
            (_, i) => invItems.find((it) => it.slot === i) ?? null
          );
        }
      },
      placeBlock: async (
        refBlock: { position: { x: number; y: number; z: number } },
        faceVec: { x: number; y: number; z: number }
      ) => {
        sneakSeenDuringPlace = currentSneak;
        const tx = refBlock.position.x + faceVec.x;
        const ty = refBlock.position.y + faceVec.y;
        const tz = refBlock.position.z + faceVec.z;
        blocks.set(`${tx},${ty},${tz}`, "cobblestone");
        cobble.count -= 1;
      },
    });

    const placed = await adapter.actions.placeCell({
      position: { x: 1, y: 63, z: 0 },
      item: "cobblestone",
      sneak: true,
    });
    sneakReleasedAfter = !currentSneak;
    assert.equal(placed.status, "completed", placed.summary);
    assert.equal(sneakSeenDuringPlace, true, "sneak must be held while placing when sneak=true");
    assert.equal(sneakReleasedAfter, true, "sneak must be released safely after placement");
    assert.equal(blocks.get("1,63,0"), "cobblestone");

    // Equip identical stone_pickaxe from main-inventory slot 17 while slot 18 holds an identical copy.
    const equipped = await adapter.actions.equip({
      item: "stone_pickaxe",
      inventorySlot: 17,
      destination: "hand",
    });
    assert.equal(equipped.status, "completed", equipped.summary);
  } finally {
    const closing = adapter.shutdown();
    bot.emit("end");
    await closing;
  }
});

test("Batch 38: identical tools with Minecraft 1.20.1 Damage NBT equip cleanly and autoReconcileUnknown unblocks navigation via owner verification", async () => {
  const {
    createActionAdapter,
    createActionTransport,
    startActionAdapter,
  } = await import("./fixtures/action-owner.ts");
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  try {
    const damageZeroNbt = {
      type: "compound",
      name: "",
      value: { Damage: { type: "int", value: 0 } },
    };
    const pick20 = {
      name: "stone_pickaxe",
      type: 274,
      metadata: 0,
      count: 1,
      slot: 20,
      nbt: damageZeroNbt,
      durabilityUsed: 0,
      maxDurability: 131,
    };
    const pick21 = {
      name: "stone_pickaxe",
      type: 274,
      metadata: 0,
      count: 1,
      slot: 21,
      nbt: damageZeroNbt,
      durabilityUsed: 0,
      maxDurability: 131,
    };
    let invItems = [pick20, pick21];
    Object.assign(bot, {
      heldItem: null,
      entity: {
        id: 1,
        position: { x: 0.5, y: 64, z: 0.5 },
        velocity: { x: 0, y: 0, z: 0 },
        yaw: 0,
        pitch: 0,
        eyeHeight: 1.62,
        onGround: true,
      },
      inventory: {
        slots: Array.from({ length: 46 }, (_, i) => invItems.find((it) => it.slot === i) ?? null),
        items: () => invItems,
      },
      equip: async (item: typeof pick20) => {
        (bot as unknown as { heldItem: unknown }).heldItem = item;
        invItems = [{ ...pick20, slot: 36 }, pick21];
        (bot.inventory as { slots: unknown[] }).slots = Array.from(
          { length: 46 },
          (_, i) => invItems.find((it) => it.slot === i) ?? null
        );
      },
    });
    const equipped = await adapter.actions.equip({
      item: "stone_pickaxe",
      inventorySlot: 20,
      destination: "hand",
    });
    assert.equal(equipped.status, "completed", equipped.summary);
  } finally {
    const closing = adapter.shutdown();
    bot.emit("end");
    await closing;
  }

  // Verify autoReconcileUnknown clears an unresolved unknown action via owner reconciliation
  // and fails closed when reconciliation returns null.
  const { createMinecraftNavigation } = await import("../src/navigation/coordinator.ts");
  const { createNavigationHarness, flatWorldObservations, NAVIGATION_NOW } =
    await import("./fixtures/navigation-fixtures.ts");
  const { createFakeBody } = await import("./fixtures/navigation-body.ts");
  const harness = await createNavigationHarness();
  try {
    await harness.observe(
      flatWorldObservations({ minX: -1, maxX: 4, minZ: -1, maxZ: 1, floorY: 63, airTop: 66 })
    );
    const baseBody = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (_x: number, y: number) => y === 63,
    });
    let calls = 0;
    const flakyBody = {
      ...baseBody,
      actions: {
        ...baseBody.actions,
        walkWaypoints: async (req: Parameters<typeof baseBody.actions.walkWaypoints>[0]) => {
          calls += 1;
          if (calls === 1) {
            return {
              actionId: "walk-unknown-1",
              actionType: "walk_waypoints",
              status: "unknown",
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
              sdkOutcome: "unknown",
              observedOutcome: "unknown",
              stopReason: "unknown",
              expectedEffects: [],
              observedEffects: [],
              effectsKnown: false,
              attribution: "unknown",
              evidenceRefs: [],
              controlState: { releaseConfirmed: true, active: [] },
              summary: "transient unknown walk outcome",
            } as never;
          }
          return baseBody.actions.walkWaypoints(req);
        },
      },
    };
    let allowReconcile = false;
    const nav = createMinecraftNavigation({
      body: flakyBody,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
      autoReconcileUnknown: true,
      reconcileUnknownAction: async ({ actionId }) =>
        allowReconcile ? { actionId, resolution: "confirmed_stopped" } : null,
    });
    const first = await nav.travelTo({
      delegationId: "b38-first",
      target: { kind: "feet", position: { x: 2.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(first.status, "BLOCKED");
    assert.equal(nav.readDiagnostics().unresolvedActionId, "walk-unknown-1");

    // When owner cannot confirm stopped, stays fail-closed.
    const stillLocked = await nav.travelTo({
      delegationId: "b38-locked",
      target: { kind: "feet", position: { x: 2.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(stillLocked.stopReason, "unknown_recovery_required");

    // Once owner confirms stopped, autoReconcileUnknown clears the gate and arrives.
    allowReconcile = true;
    const recovered = await nav.travelTo({
      delegationId: "b38-recovered",
      target: { kind: "feet", position: { x: 2.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(recovered.status, "ARRIVED", recovered.summary);
    assert.equal(nav.readDiagnostics().recoveredUnknownActions, 1);
  } finally {
    await harness.dispose();
  }
});

test("Batch 39: excavate mode stairs_up climbs +1 Y/step with jump headroom and allowStepUp, and body_in_target references block.pillar", async () => {
  const world = new Map<string, string>();
  for (let x = -2; x <= 6; x += 1) {
    for (let y = 38; y <= 50; y += 1) {
      for (let z = -2; z <= 2; z += 1) {
        world.set(`${x},${y},${z}`, "stone");
      }
    }
  }
  // Start standing at (0, 40, 0) in a 2-high pocket.
  world.set("0,40,0", "air");
  world.set("0,41,0", "air");
  let pos = { x: 0.5, y: 40, z: 0.5 };
  let stepUpCalls = 0;
  const minedOrder: string[] = [];

  const caps = createMinecraftCapabilities({
    body: {
      readEnvironmentIdentity: () => ({
        worldIdentity: "w",
        dimension: "overworld",
        sourceEpoch: 1,
        environmentRevision: "rev-1",
      }),
      captureSnapshot: () =>
        ({
          captureId: `cap-up-${minedOrder.length}`,
          observations: [
            {
              key: "self.position",
              status: "observed",
              value: { type: "json", schemaId: "minecraft.vec3.v1", value: { ...pos } },
            },
            {
              key: "self.held_item",
              status: "observed",
              value: {
                type: "json",
                schemaId: "minecraft.inventory_slot.v1",
                value: { name: "stone_pickaxe", count: 1 },
              },
            },
          ],
        }) as never,
      readBlocks: (positions) => ({
        onlineState: "online" as const,
        capturedAt: 1000,
        sourceEpoch: 1,
        environmentRevision: "rev-1",
        worldIdentity: "w",
        dimension: "overworld",
        facts: positions.map((p) => {
          const name = world.get(`${p.x},${p.y},${p.z}`) ?? "stone";
          return {
            position: p,
            status: "observed" as const,
            block: name,
            stateId: name === "air" ? 0 : 1,
            diggable: name !== "air",
            properties: null,
            origin: "local_sensor" as const,
            method: "bot.blockAt" as const,
            observedAt: 1000,
          };
        }),
      }),
      actions: {
        look: async () => { throw new Error("unused"); },
        pressKeys: async () => { throw new Error("unused"); },
        placeCell: async () => { throw new Error("unused"); },
        interact: async () => { throw new Error("unused"); },
        useItem: async () => { throw new Error("unused"); },
        useItemHold: async () => { throw new Error("unused"); },
        hitEntity: async () => { throw new Error("unused"); },
        equip: async () => { throw new Error("unused"); },
        dismount: async () => { throw new Error("unused"); },
        walkWaypoints: async (req) => {
          assert.equal(
            (req as { allowStepUp?: boolean }).allowStepUp,
            true,
            "stairs_up must pass allowStepUp: true"
          );
          stepUpCalls += 1;
          const wp = req.waypoints[req.waypoints.length - 1]!;
          pos = { x: wp.x, y: wp.y, z: wp.z };
          return {
            actionId: `walk-up-${stepUpCalls}`,
            actionType: "walk_waypoints",
            status: "completed",
            sdkOutcome: "returned",
            observedOutcome: "confirmed",
            stopReason: null,
            expectedEffects: [],
            observedEffects: [],
            effectsKnown: true,
            attribution: "exact_target_effect",
            evidenceRefs: [],
            resourceChanges: [],
            summary: "stepped up",
          } as never;
        },
        mineCell: async (req) => {
          const key = `${req.position.x},${req.position.y},${req.position.z}`;
          minedOrder.push(key);
          world.set(key, "air");
          return {
            actionId: `mine-up-${minedOrder.length}`,
            actionType: "mine_cell",
            status: "completed",
            sdkOutcome: "returned",
            observedOutcome: "confirmed",
            stopReason: null,
            expectedEffects: [],
            observedEffects: [],
            effectsKnown: true,
            attribution: "exact_target_effect",
            evidenceRefs: [],
            resourceChanges: [],
            summary: `mined ${key}`,
          } as never;
        },
      },
    },
  });

  const res = await caps.excavate({
    direction: "E",
    mode: "stairs_up",
    length: 3,
    authorization: { edit: true, maxActions: 12 },
  });
  assert.equal(res.status, "completed", res.summary);
  assert.equal(stepUpCalls, 3);
  assert.equal(pos.x, 3.5);
  assert.equal(pos.y, 43);
  assert.equal(minedOrder[0], "0,42,0", "step 1 must clear jump headroom above current stance first");
  assert.equal(minedOrder[1], "1,42,0", "step 1 must clear destination head");
  assert.equal(minedOrder[2], "1,41,0", "step 1 must clear destination feet");

  // Also verify identical main-inventory stack + hotbar copy equips cleanly, and body_in_target mentions block.pillar.
  const { createActionAdapter, createActionTransport, startActionAdapter } =
    await import("./fixtures/action-owner.ts");
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  try {
    const cobble10 = { name: "cobblestone", type: 4, metadata: 0, count: 64, slot: 10, nbt: null, durabilityUsed: null, maxDurability: null };
    const cobble37 = { name: "cobblestone", type: 4, metadata: 0, count: 64, slot: 37, nbt: null, durabilityUsed: null, maxDurability: null };
    const invItems = [cobble10, cobble37];
    Object.assign(bot, {
      heldItem: null,
      entity: { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, eyeHeight: 1.62, onGround: true },
      inventory: {
        slots: Array.from({ length: 46 }, (_, i) => invItems.find((it) => it.slot === i) ?? null),
        items: () => invItems,
      },
      blockAt: (p: { x: number; y: number; z: number }) =>
        makeBlock(p.y <= 63 ? "stone" : "air", p.x, p.y, p.z),
      equip: async () => {
        (bot as unknown as { heldItem: unknown }).heldItem = cobble37;
      },
    });
    const equipped = await adapter.actions.equip({ item: "cobblestone", inventorySlot: 10, destination: "hand" });
    assert.equal(equipped.status, "completed", equipped.summary);

    const overlap = await adapter.actions.placeCell({
      position: { x: 0, y: 64, z: 0 },
      item: "cobblestone",
      inventorySlot: 37,
    });
    assert.equal(overlap.status, "rejected");
    assert.equal(overlap.stopReason, "body_in_target");
    assert.match(overlap.summary, /block\.pillar/);
  } finally {
    const closing = adapter.shutdown();
    bot.emit("end");
    await closing;
  }
});

test("excavate resolves startCell to straddled supporting stair tread when floor(start) overhangs air, without shifting into solid walls", async (t) => {
  const cases = [
    {
      label: "stair lip at (-80.64,26,202.99) shifts startCell to supporting (-81,26,203) and climbs (-81,27,204)",
      startPos: { x: -80.64, y: 26, z: 202.99 },
      rawFloorBlock: "air",
      straddledFloorBlock: "stone",
      straddledFeetBlock: "air",
      expectedStatus: "completed",
      expectedStartCell: { x: -81, y: 26, z: 203 },
    },
    {
      label: "corner overhang at (-80.25,26,202.99) ranks closest straddled cells and picks passable supporting (-81,26,203) over wall (-80,26,202)",
      startPos: { x: -80.25, y: 26, z: 202.99 },
      rawFloorBlock: "air",
      straddledFloorBlock: "stone",
      straddledFeetBlock: "stone",
      expectedStatus: "completed",
      expectedStartCell: { x: -81, y: 26, z: 203 },
    },
    {
      label: "negative safety: straddling a solid side wall (-80,26,202) keeps raw startCell (-81,26,202)",
      startPos: { x: -80.25, y: 26, z: 202.5 },
      rawFloorBlock: "air",
      straddledFloorBlock: "stone",
      straddledFeetBlock: "stone",
      expectedStatus: "blocked",
      expectedStartCell: { x: -81, y: 26, z: 202 },
    },
    {
      label: "supported raw startCell (-81,26,202) stays at (-81,26,202)",
      startPos: { x: -80.64, y: 26, z: 202.99 },
      rawFloorBlock: "stone",
      straddledFloorBlock: "stone",
      straddledFeetBlock: "air",
      expectedStatus: "blocked",
      expectedStartCell: { x: -81, y: 26, z: 202 },
    },
  ] as const;

  for (const tc of cases) {
    await t.test(tc.label, async () => {
      const world = new Map<string, string>();
      // (-81,26,202) open at y=26,27; (-81,26,203) open at y=26..28; (-81,27,204) supported by (-81,26,204)=stone.
      world.set("-81,25,202", tc.rawFloorBlock);
      world.set("-81,26,202", "air");
      world.set("-81,27,202", "air");
      world.set("-81,25,203", tc.straddledFloorBlock);
      world.set("-81,26,203", "air");
      world.set("-81,27,203", "air");
      world.set("-81,28,203", "air");
      world.set("-80,25,202", tc.straddledFloorBlock);
      world.set("-80,26,202", tc.straddledFeetBlock);
      world.set("-80,27,202", tc.straddledFeetBlock);
      world.set("-81,26,204", "stone");

      let pos: { x: number; y: number; z: number } = { ...tc.startPos };
      const caps = createMinecraftCapabilities({
        body: {
          readEnvironmentIdentity: () => ({
            worldIdentity: "w",
            dimension: "overworld",
            sourceEpoch: 1,
            environmentRevision: "rev-1",
          }),
          captureSnapshot: () =>
            ({
              captureId: "cap-lip",
              observations: [
                {
                  key: "self.position",
                  status: "observed",
                  value: { type: "json", schemaId: "minecraft.vec3.v1", value: { ...pos } },
                },
                {
                  key: "self.held_item",
                  status: "observed",
                  value: {
                    type: "json",
                    schemaId: "minecraft.inventory_slot.v1",
                    value: { name: "stone_pickaxe", count: 1 },
                  },
                },
              ],
            }) as never,
          readBlocks: (positions) => ({
            onlineState: "online" as const,
            capturedAt: 1000,
            sourceEpoch: 1,
            environmentRevision: "rev-1",
            worldIdentity: "w",
            dimension: "overworld",
            facts: positions.map((p) => {
              const name = world.get(`${p.x},${p.y},${p.z}`) ?? "stone";
              return {
                position: p,
                status: "observed" as const,
                block: name,
                stateId: name === "air" ? 0 : 1,
                diggable: name !== "air",
                properties: null,
                origin: "local_sensor" as const,
                method: "bot.blockAt" as const,
                observedAt: 1000,
              };
            }),
          }),
          actions: {
            look: async () => { throw new Error("unused"); },
            pressKeys: async () => { throw new Error("unused"); },
            placeCell: async () => { throw new Error("unused"); },
            interact: async () => { throw new Error("unused"); },
            useItem: async () => { throw new Error("unused"); },
            useItemHold: async () => { throw new Error("unused"); },
            hitEntity: async () => { throw new Error("unused"); },
            equip: async () => { throw new Error("unused"); },
            dismount: async () => { throw new Error("unused"); },
            walkWaypoints: async (req) => {
              const wp = req.waypoints[req.waypoints.length - 1]!;
              pos = { x: wp.x, y: wp.y, z: wp.z };
              return {
                actionId: "walk-lip",
                actionType: "walk_waypoints",
                status: "completed",
                sdkOutcome: "returned",
                observedOutcome: "confirmed",
                stopReason: null,
                expectedEffects: [],
                observedEffects: [],
                effectsKnown: true,
                attribution: "exact_target_effect",
                evidenceRefs: [],
                resourceChanges: [],
                summary: "stepped up",
              } as never;
            },
            mineCell: async (req) => {
              world.set(`${req.position.x},${req.position.y},${req.position.z}`, "air");
              return {
                actionId: "mine-lip",
                actionType: "mine_cell",
                status: "completed",
                sdkOutcome: "returned",
                observedOutcome: "confirmed",
                stopReason: null,
                expectedEffects: [],
                observedEffects: [],
                effectsKnown: true,
                attribution: "exact_target_effect",
                evidenceRefs: [],
                resourceChanges: [],
                summary: "mined",
              } as never;
            },
          },
        },
      });

      const res = await caps.excavate({
        direction: "S",
        mode: "stairs_up",
        length: 1,
        authorization: { edit: true, maxActions: 8 },
      });
      assert.equal(res.status, tc.expectedStatus, res.summary);
      assert.deepEqual(res.startCell, tc.expectedStartCell, res.summary);
    });
  }
});
