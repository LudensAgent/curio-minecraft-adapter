import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { isBlockVisuallyObserved } from "../src/perception/blocks.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

test("world.inspect_box enforces zero-xray 3D DDA visibility, extracts key block properties, and validates bounds", async (t) => {
  const blocks = [
    // Visible floor + wheat crop with age=7 + farmland with moisture=7.
    block("farmland", { x: 2, y: 63, z: 0 }, { props: { moisture: 7, ignored_key: "x" } }),
    block("wheat", { x: 2, y: 64, z: 0 }, { boundingBox: "empty", props: { age: 7 } }),
    block("air", { x: 2, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
    // Visible solid stone wall at x=3 blocking x=4.
    block("stone", { x: 3, y: 63, z: 0 }),
    block("stone", { x: 3, y: 64, z: 0 }),
    block("stone", { x: 3, y: 65, z: 0 }),
    // Hidden diamond_ore strictly behind the opaque wall + surrounded by stone (zero x-ray!).
    block("stone", { x: 4, y: 63, z: 0 }),
    block("diamond_ore", { x: 4, y: 64, z: 0 }),
    block("stone", { x: 4, y: 65, z: 0 }),
    block("stone", { x: 5, y: 64, z: 0 }),
    block("stone", { x: 4, y: 64, z: -1 }),
    block("stone", { x: 4, y: 64, z: 1 }),
    // Clear sight corridor from eye (0.5, 65.62, 0.5) to x=2..3.
    block("air", { x: 0, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 1, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 2, y: 66, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 3, y: 66, z: 0 }, { boundingBox: "empty", diggable: false }),
  ];

  const transport = createActionTransport({ blocks });
  const adapter = createActionAdapter(transport);
  await startActionAdapter(adapter, transport);
  const capabilities = createMinecraftCapabilities({ body: adapter });

  await t.test("returns visible blocks with filtered properties and marks hidden ore as occluded", () => {
    const result = capabilities.inspectBox({
      min: { x: 2, y: 63, z: 0 },
      max: { x: 4, y: 65, z: 0 },
    });
    assert.equal(result.status, "completed");
    assert.equal(result.counts.total, 9);
    const byPos = new Map(
      result.cells.map((c) => [`${c.position.x},${c.position.y},${c.position.z}`, c])
    );
    const wheat = byPos.get("2,64,0")!;
    assert.equal(wheat.status, "observed");
    assert.equal(wheat.block, "wheat");
    assert.equal(wheat.empty, false);
    assert.deepEqual(wheat.properties, { age: 7 });

    const farmland = byPos.get("2,63,0")!;
    assert.equal(farmland.status, "observed");
    assert.equal(farmland.block, "farmland");
    assert.deepEqual(farmland.properties, { moisture: 7 });

    const airCell = byPos.get("2,65,0")!;
    assert.equal(airCell.status, "observed");
    assert.equal(airCell.block, "air");
    assert.equal(airCell.empty, true);

    const hiddenOre = byPos.get("4,64,0")!;
    assert.equal(hiddenOre.status, "occluded");
    assert.equal(hiddenOre.block, undefined, "occluded cell must NEVER leak diamond_ore");
    assert.equal(hiddenOre.properties, undefined);
    assert.match(result.summary, /wheat\(age=7\/7,mature\)x1@\(2,64,0\)/, result.summary);
    assert.match(result.summary, /farmland\(moisture=7\/7\)x1@\(2,63,0\)/, result.summary);
  });

  await t.test("rejects oversized volume and blocks out-of-range boxes", () => {
    const oversized = capabilities.inspectBox({
      min: { x: 0, y: 60, z: 0 },
      max: { x: 5, y: 65, z: 5 },
    });
    assert.equal(oversized.status, "rejected");
    assert.equal(oversized.stopReason, "invalid_input");

    const farAway = capabilities.inspectBox({
      min: { x: 30, y: 64, z: 0 },
      max: { x: 31, y: 65, z: 1 },
    });
    assert.equal(farAway.status, "blocked");
    assert.equal(farAway.stopReason, "out_of_range");
  });

  await adapter.shutdown();
});

test("block.place_torch auto-selects a visible non-ceiling support when support/face are omitted", async () => {
  const blocks = [
    block("stone", { x: 0, y: 63, z: 0 }),
    block("stone", { x: 1, y: 63, z: 0 }),
    block("stone", { x: 2, y: 63, z: 0 }),
    block("air", { x: 0, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 1, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 2, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 2, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
  ];
  const transport = createActionTransport({
    blocks,
    items: [{ name: "torch", count: 4, slot: 36 }],
  });
  const adapter = createActionAdapter(transport);
  await startActionAdapter(adapter, transport);
  const capabilities = createMinecraftCapabilities({ body: adapter });

  const nonAdjacentSupport = await capabilities.placeTorch({
    position: { x: 2, y: 64, z: 0 },
    support: { x: 2, y: 61, z: 0 },
    authorization: { edit: true },
  });
  assert.equal(nonAdjacentSupport.status, "rejected");
  assert.equal(nonAdjacentSupport.stopReason, "invalid_input");

  // Mismatched explicit support/face preserves the underlying action hint summary.
  const mismatch = await capabilities.placeTorch({
    position: { x: 2, y: 64, z: 0 },
    support: { x: 2, y: 63, z: 0 },
    face: "north",
    authorization: { edit: true },
    inventorySlot: 36,
  });
  assert.equal(mismatch.status, "rejected");
  assert.equal(mismatch.stopReason, "support_face_mismatch");
  assert.match(mismatch.summary, /visible clickable supports/i);

  const placed = await capabilities.placeTorch({
    position: { x: 2, y: 64, z: 0 },
    authorization: { edit: true },
    inventorySlot: 36,
  });
  assert.equal(placed.status, "completed", placed.summary);
  assert.equal(placed.placed, true);

  // Lone face derives the unique orthogonal floor support and places cleanly.
  const loneFace = await capabilities.placeTorch({
    position: { x: 1, y: 64, z: 0 },
    face: "up",
    authorization: { edit: true },
    inventorySlot: 36,
  });
  assert.equal(loneFace.status, "completed", loneFace.summary);
  assert.equal(loneFace.placed, true);

  // Placing a torch inside the player's own 1-wide cell (body overlap) succeeds.
  const inOwnCell = await capabilities.placeTorch({
    position: { x: 0, y: 64, z: 0 },
    support: { x: 0, y: 63, z: 0 },
    authorization: { edit: true },
    inventorySlot: 36,
  });
  assert.equal(inOwnCell.status, "completed", inOwnCell.summary);
  assert.equal(inOwnCell.placed, true);

  await adapter.shutdown();
});

test("excavate stairs_up steps back slightly when floorBlock placement hits body_in_target", async () => {
  const world = new Map<string, string>();
  for (let x = -2; x <= 2; x += 1) {
    for (let z = -3; z <= 2; z += 1) {
      world.set(`${x},63,${z}`, "stone");
      for (let y = 64; y <= 67; y += 1) {
        world.set(`${x},${y},${z}`, "air");
      }
    }
  }
  const calls: string[] = [];
  let placeAttempts = 0;
  let playerZ = -0.95; // Toe overlaps z=-1 cell boundary when moving north.
  const body = {
    captureSnapshot: () =>
      ({
        captureId: "cap-exc",
        snapshotSeq: 1,
        capturedAt: 1_000,
        sourceId: "s",
        sourceEpoch: 1,
        environmentRevision: "rev-1",
        worldIdentity: "w",
        dimension: "overworld",
        onlineState: "online",
        scope: {
          radius: 8,
          maxEntities: 0,
          maxInventorySlots: 0,
          observations: 0,
          truncated: false,
          domains: ["self"],
        },
        completeness: "complete",
        observations: [
          {
            key: "self.position",
            subject: { kind: "self" },
            property: { namespace: "minecraft", name: "self.position" },
            status: "observed",
            value: {
              type: "json",
              schemaId: "minecraft.vec3.v1",
              value: { x: 0.5, y: 64, z: playerZ },
            },
            origin: "local_sensor",
            observedAt: 1_000,
            method: "test",
            evidenceRef: "self.position",
          },
          {
            key: "inventory.slot:36",
            subject: { kind: "self" },
            property: { namespace: "minecraft", name: "inventory.slot" },
            status: "observed",
            value: {
              type: "json",
              schemaId: "minecraft.inventory_slot.v1",
              value: { slot: 36, name: "cobblestone", count: 8 },
            },
            origin: "local_sensor",
            observedAt: 1_000,
            method: "test",
            evidenceRef: "inventory.slot:36",
          },
        ],
      }) as never,
    readEnvironmentIdentity: () => ({
      worldIdentity: "w",
      dimension: "overworld",
      sourceEpoch: 1,
      environmentRevision: "rev-1",
    }),
    readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => ({
      capturedAt: 1_000,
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
          observedAt: 1_000,
        };
      }),
    }),
    actions: {
      async placeCell(req: { position: { x: number; y: number; z: number }; item: string }) {
        placeAttempts += 1;
        calls.push(`place:${req.position.x},${req.position.y},${req.position.z}`);
        if (placeAttempts === 1) {
          return {
            actionId: "a-place-1",
            kind: "place_cell",
            status: "rejected",
            sdkOutcome: "not_invoked",
            observedOutcome: "not_observed",
            stopReason: "body_in_target",
            effectsKnown: true,
            attribution: "not_observed",
            evidenceRefs: [],
            summary: "body overlaps target",
          };
        }
        world.set(`${req.position.x},${req.position.y},${req.position.z}`, req.item);
        return {
          actionId: "a-place-2",
          kind: "place_cell",
          status: "completed",
          sdkOutcome: "returned",
          observedOutcome: "confirmed",
          stopReason: null,
          effectsKnown: true,
          attribution: "exact_target_effect",
          evidenceRefs: [],
          summary: "placed floor support",
        };
      },
      async moveStep(req: { direction: string; distance: number }) {
        calls.push(`move:${req.direction}:${req.distance}`);
        if (req.direction === "S") {
          playerZ += req.distance;
        }
        return {
          actionId: "a-move-1",
          kind: "move_step",
          status: "completed",
          sdkOutcome: "returned",
          observedOutcome: "confirmed",
          stopReason: null,
          effectsKnown: true,
          attribution: "exact_target_effect",
          evidenceRefs: [],
          summary: "moved",
        };
      },
    },
  };
  const capabilities = createMinecraftCapabilities({ body: body as never });
  const result = await capabilities.excavate({
    direction: "N",
    mode: "stairs_up",
    length: 1,
    floorBlock: { item: "cobblestone", inventorySlot: 36 },
    authorization: { edit: true, maxActions: 12 },
  });
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(calls.slice(0, 3), [
    "place:0,64,-2",
    "move:S:0.45",
    "place:0,64,-2",
  ]);
  assert.equal(world.get("0,64,-2"), "cobblestone");
});

test("excavate resolves a hotbar slot for fungible multi-stack floorBlock and fails closed on non-fungible stacks", async () => {
  const cases = [
    {
      label: "fungible multi-stack prefers hotbar slot 41 over main-inventory slot 27",
      slotObservations: [
        {
          key: "inventory.slot.27",
          value: { name: "cobblestone", count: 64 },
        },
        {
          key: "inventory.slot.41",
          value: { name: "cobblestone", count: 32 },
        },
      ],
      expectedSlot: 41,
    },
    {
      label: "non-fungible stack with customName fails closed (omits inventorySlot)",
      slotObservations: [
        {
          key: "inventory.slot.27",
          value: { name: "cobblestone", count: 16, customName: "Lucky Cobble" },
        },
        {
          key: "inventory.slot.41",
          value: { name: "cobblestone", count: 32 },
        },
      ],
      expectedSlot: undefined,
    },
  ];

  for (const tc of cases) {
    const world = new Map<string, string>([
      ["0,63,0", "stone"],
      ["0,63,-1", "air"],
      ["0,64,-1", "air"],
      ["0,65,-1", "air"],
      ["0,66,-1", "stone"],
    ]);
    let observedPlaceSlot: number | undefined = -1;
    const body = {
      captureSnapshot: () =>
        ({
          captureId: "cap-floor-slot",
          snapshotSeq: 1,
          capturedAt: 1_000,
          sourceId: "s",
          sourceEpoch: 1,
          environmentRevision: "rev-1",
          worldIdentity: "w",
          dimension: "overworld",
          onlineState: "online",
          scope: {
            radius: 8,
            maxEntities: 0,
            maxInventorySlots: 0,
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
              value: {
                type: "json",
                schemaId: "minecraft.vec3.v1",
                value: { x: 0.5, y: 64, z: 0.5 },
              },
              origin: "local_sensor",
              observedAt: 1_000,
              method: "test",
              evidenceRef: "self.position",
            },
            ...tc.slotObservations.map((entry) => ({
              key: entry.key,
              subject: { kind: "self" },
              property: { namespace: "minecraft", name: entry.key },
              status: "observed",
              value: {
                type: "json",
                schemaId: "minecraft.inventory_slot.v1",
                value: entry.value,
              },
              origin: "local_sensor",
              observedAt: 1_000,
              method: "test",
              evidenceRef: entry.key,
            })),
          ],
        }) as never,
      readEnvironmentIdentity: () => ({
        worldIdentity: "w",
        dimension: "overworld",
        sourceEpoch: 1,
        environmentRevision: "rev-1",
      }),
      readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => ({
        capturedAt: 1_000,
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
            observedAt: 1_000,
          };
        }),
      }),
      actions: {
        async placeCell(req: {
          position: { x: number; y: number; z: number };
          item: string;
          inventorySlot?: number;
        }) {
          observedPlaceSlot = req.inventorySlot;
          world.set(`${req.position.x},${req.position.y},${req.position.z}`, req.item);
          return {
            actionId: "a-place-slot",
            kind: "place_cell",
            status: "completed",
            sdkOutcome: "returned",
            observedOutcome: "confirmed",
            stopReason: null,
            effectsKnown: true,
            attribution: "exact_target_effect",
            evidenceRefs: [],
            summary: "placed floor support",
          };
        },
      },
    };
    const capabilities = createMinecraftCapabilities({ body: body as never });
    await capabilities.excavate({
      direction: "N",
      mode: "tunnel",
      length: 1,
      floorBlock: { item: "cobblestone" },
      authorization: { edit: true, maxActions: 8 },
    });
    assert.equal(observedPlaceSlot, tc.expectedSlot, tc.label);
  }
});

test("gather no_observed_target reports direct-LOS scope and remembered spatial anchors, and pickup explains vanished drops", async () => {
  const transport = createActionTransport({
    blocks: [block("stone", { x: 0, y: 63, z: 0 })],
  });
  const adapter = createActionAdapter(transport);
  await startActionAdapter(adapter, transport);
  const capabilities = createMinecraftCapabilities({
    body: adapter,
    spatial: {
      ingestSnapshot: async () => ({ ok: true }),
      createScope: (spaceId: string) => ({ spaceId } as never),
      searchAnchors: async () => ({
        anchors: [
          {
            category: "resource",
            label: "coal_ore",
            coordinates: [4, 63, 0],
            observedAt: 1_000,
          } as never,
        ],
        truncated: false,
        diagnostics: {} as never,
      }),
    },
  });

  const gathered = await capabilities.gather({
    block: "coal_ore",
    count: 1,
    maxRadius: 16,
    authorization: { edit: true, maxActions: 8 },
  });
  assert.equal(gathered.status, "blocked");
  assert.equal(gathered.stopReason, "no_observed_target");
  assert.match(gathered.summary, /direct line of sight/i);
  assert.match(gathered.summary, /previously observed in spatial memory.*\(4,63,0\)/i);

  const picked = await capabilities.pickup({
    delegationId: "pickup-vanished-1",
    entityId: 999,
  });
  assert.equal(picked.status, "blocked");
  assert.equal(picked.stopReason, "drop_not_observed");
  assert.match(picked.summary, /auto-collected into inventory or despawned/i);

  // Direct test of isBlockVisuallyObserved inset-corner sampling vs zero-xray solid wall:
  // Eye at (1.65, 65.62, 2.5), target stone at (2, 65, 0) has dirt at (1, 65, 1) and (1, 65, 0)
  // blocking the west face and south-face center ray (at z=2, x=1.93 hits dirt), while the
  // south-east inset corner (2.8, 65.5, 0.98) passes through air at (2, 65, 2) -> (2, 65, 1).
  const partialWorld = new Map<string, string>([
    ["2,65,0", "stone"],
    ["1,65,0", "dirt"],
    ["1,65,1", "dirt"],
  ]);
  assert.equal(
    isBlockVisuallyObserved(
      (x, y, z) => partialWorld.get(`${x},${y},${z}`) ?? "air",
      { x: 1.65, y: 65.62, z: 2.5 },
      { x: 2, y: 65, z: 0 }
    ),
    true
  );
  const walledWorld = new Map<string, string>([
    ["3,65,0", "diamond_ore"],
    ["2,65,0", "stone"],
    ["4,65,0", "stone"],
    ["3,64,0", "stone"],
    ["3,66,0", "stone"],
    ["3,65,-1", "stone"],
    ["3,65,1", "stone"],
  ]);
  assert.equal(
    isBlockVisuallyObserved(
      (x, y, z) => walledWorld.get(`${x},${y},${z}`) ?? "air",
      { x: 0.5, y: 65.62, z: 0.5 },
      { x: 3, y: 65, z: 0 }
    ),
    false
  );

  await adapter.shutdown();
});
