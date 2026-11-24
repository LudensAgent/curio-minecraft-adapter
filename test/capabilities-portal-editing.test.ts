import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import {
  createCapabilityBody,
  type CapabilityBody,
  type CapabilityBodyOptions,
} from "./fixtures/capability-body.ts";

function capabilities(body: CapabilityBody) {
  return createMinecraftCapabilities({
    body,
    worldGeneration: "generation-1",
  });
}

function portalWorld(overrides: CapabilityBodyOptions = {}): CapabilityBody {
  return createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) =>
      y <= 63 ? "stone" : y === 64 && x === 1 && z === 0 ? "nether_portal" : "air",
    ...overrides,
  });
}

test("observePortal reports endpoint facts without claiming a traversable pair", () => {
  const body = portalWorld();
  const facts = capabilities(body).observePortal([
    { x: 1, y: 64, z: 0 },
    { x: 4, y: 64, z: 0 },
  ]);
  assert.equal(facts.observations.length, 2);
  assert.equal(facts.observations[0]?.kind, "nether_portal");
  assert.equal(facts.observations[0]?.status, "observed");
  assert.equal(facts.observations[0]?.source, "local_sensor");
  assert.equal(facts.observations[0]?.dimension, "overworld");
  assert.equal(facts.observations[1]?.kind, null);
  assert.equal(facts.observations[1]?.block, "air");
  assert.equal("pair" in facts, false);
});

test("activatePortal uses the exact caller-supplied frame, cell and item", async () => {
  const portalCell = { x: 1, y: 64, z: 0 };
  const frame = { x: 1, y: 63, z: 0 };
  let body: CapabilityBody;
  body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "flint_and_steel", count: 1 }],
    blockAt: (x, y, z) =>
      x === frame.x && y === frame.y && z === frame.z
        ? "obsidian"
        : y <= 63
          ? "stone"
          : "air",
    use: () => {
      body.setBlock(portalCell, "nether_portal");
      return "completed";
    },
  });
  const service = capabilities(body);
  const result = await service.activatePortal({
    frame,
    expectedFrameBlock: "obsidian",
    portalCell,
    expectedPortal: "nether_portal",
    item: "flint_and_steel",
    inventorySlot: 36,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.activated, true);
  assert.equal(result.portalBefore, "air");
  assert.equal(result.portalAfter, "nether_portal");
  assert.equal(result.frameBefore, "obsidian");

  const already = await service.activatePortal({
    frame,
    expectedFrameBlock: "obsidian",
    portalCell,
    expectedPortal: "nether_portal",
    item: "flint_and_steel",
    inventorySlot: 36,
  });
  assert.equal(already.status, "completed");
  assert.equal(already.stopReason, "already_active");
  assert.equal(already.activated, false);
});

test("activatePortal returns cancelled for a pre-aborted ignition", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "flint_and_steel", count: 1 }],
    blockAt: (x, y, z) =>
      x === 1 && y === 63 && z === 0 ? "obsidian" : y <= 63 ? "stone" : "air",
  });
  const abort = new AbortController();
  abort.abort();
  const result = await capabilities(body).activatePortal({
    frame: { x: 1, y: 63, z: 0 },
    expectedFrameBlock: "obsidian",
    portalCell: { x: 1, y: 64, z: 0 },
    expectedPortal: "nether_portal",
    item: "flint_and_steel",
    inventorySlot: 36,
    signal: abort.signal,
  });
  assert.equal(result.status, "cancelled");
  assert.equal(result.activated, false);
});

test("activatePortal polls the portal cell even when the block-use receipt is partial", async () => {
  const portalCell = { x: 1, y: 64, z: 0 };
  const frame = { x: 1, y: 63, z: 0 };
  const partialButActive = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "flint_and_steel", count: 1 }],
    blockAt: (x, y, z) =>
      x === frame.x && y === frame.y && z === frame.z ? "obsidian" : y <= 63 ? "stone" : "air",
    use: () => {
      partialButActive.setBlock(portalCell, "nether_portal");
      return "partial";
    },
  });
  const active = await capabilities(partialButActive).activatePortal({
    frame,
    expectedFrameBlock: "obsidian",
    portalCell,
    expectedPortal: "nether_portal",
    item: "flint_and_steel",
    inventorySlot: 36,
  });
  assert.equal(active.status, "completed", active.summary);
  assert.equal(active.activated, true);

  const partialSilent = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "flint_and_steel", count: 1 }],
    blockAt: (x, y, z) =>
      x === frame.x && y === frame.y && z === frame.z ? "obsidian" : y <= 63 ? "stone" : "air",
    use: () => "partial",
  });
  const silent = await capabilities(partialSilent).activatePortal({
    frame,
    expectedFrameBlock: "obsidian",
    portalCell,
    expectedPortal: "nether_portal",
    item: "flint_and_steel",
    inventorySlot: 36,
  });
  assert.equal(silent.status, "partial");
  assert.equal(silent.stopReason, "activation_not_observed");
});

test("activatePortal refuses a mismatched frame, an occupied cell and an unobserved cell", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "flint_and_steel", count: 1 }],
    blockAt: (x, y, z) =>
      x === 1 && y === 63 && z === 0
        ? "obsidian"
        : x === 2 && y === 64
          ? "stone"
          : x === 3 && y === 64
            ? null
            : y <= 63
              ? "stone"
              : "air",
  });
  const service = capabilities(body);
  const base = {
    frame: { x: 1, y: 63, z: 0 },
    expectedFrameBlock: "obsidian",
    expectedPortal: "nether_portal" as const,
    item: "flint_and_steel",
    inventorySlot: 36,
  };
  const mismatch = await service.activatePortal({
    ...base,
    expectedFrameBlock: "crying_obsidian",
    portalCell: { x: 1, y: 64, z: 0 },
  });
  assert.equal(mismatch.stopReason, "frame_identity_mismatch");
  const occupied = await service.activatePortal({
    ...base,
    portalCell: { x: 2, y: 64, z: 0 },
  });
  assert.equal(occupied.stopReason, "portal_cell_occupied");
  const unloaded = await service.activatePortal({
    ...base,
    portalCell: { x: 3, y: 64, z: 0 },
  });
  assert.equal(unloaded.stopReason, "cell_not_observed");
  const invalid = await service.activatePortal({
    ...base,
    frame: { x: 1.5, y: 63, z: 0 },
    portalCell: { x: 1, y: 64, z: 0 },
  });
  assert.equal(invalid.status, "rejected");
  const badKind = await service.activatePortal({
    ...base,
    portalCell: { x: 1, y: 64, z: 0 },
    expectedPortal: "end_gateway" as never,
  });
  assert.equal(badKind.status, "rejected");
});

test("activatePortal requires a reachable local frame before spending the item", async () => {
  const unsupported = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "flint_and_steel", count: 1 }],
    blockAt: (x, y, z) =>
      x === 3 && y === 63 && z === 0 ? "obsidian" : y <= 63 ? "stone" : "air",
  });
  const shape = await capabilities(unsupported).activatePortal({
    frame: { x: 3, y: 63, z: 0 },
    expectedFrameBlock: "obsidian",
    portalCell: { x: 1, y: 64, z: 0 },
    expectedPortal: "nether_portal",
    item: "flint_and_steel",
    inventorySlot: 36,
  });
  assert.equal(shape.status, "blocked");
  assert.equal(shape.stopReason, "frame_shape_unsupported");

  const unknownFrame = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "flint_and_steel", count: 1 }],
    blockAt: (x, y, z) => {
      if (x === 0 && y === 64 && z === 0) return null;
      return x === 1 && y === 63 && z === 0 ? "obsidian" : y <= 63 ? "stone" : "air";
    },
  });
  const unknown = await capabilities(unknownFrame).activatePortal({
    frame: { x: 1, y: 63, z: 0 },
    expectedFrameBlock: "obsidian",
    portalCell: { x: 1, y: 64, z: 0 },
    expectedPortal: "nether_portal",
    item: "flint_and_steel",
    inventorySlot: 36,
  });
  assert.equal(unknown.stopReason, "frame_shape_unknown");

  const far = createCapabilityBody({
    position: { x: 20.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "flint_and_steel", count: 1 }],
    blockAt: (x, y, z) =>
      x === 1 && y === 63 && z === 0 ? "obsidian" : y <= 63 ? "stone" : "air",
  });
  const outOfReach = await capabilities(far).activatePortal({
    frame: { x: 1, y: 63, z: 0 },
    expectedFrameBlock: "obsidian",
    portalCell: { x: 1, y: 64, z: 0 },
    expectedPortal: "nether_portal",
    item: "flint_and_steel",
    inventorySlot: 36,
  });
  assert.equal(outOfReach.stopReason, "frame_out_of_reach");
});

test("activatePortal reports an unconfirmed ignition and an unknown use", async () => {
  const silent = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "flint_and_steel", count: 2 }],
    blockAt: (x, y, z) =>
      x === 1 && y === 63 && z === 0 ? "obsidian" : y <= 63 ? "stone" : "air",
  });
  const partial = await capabilities(silent).activatePortal({
    frame: { x: 1, y: 63, z: 0 },
    expectedFrameBlock: "obsidian",
    portalCell: { x: 1, y: 64, z: 0 },
    expectedPortal: "nether_portal",
    item: "flint_and_steel",
    inventorySlot: 36,
  });
  assert.equal(partial.status, "partial");
  assert.equal(partial.stopReason, "activation_not_observed");
  assert.equal(partial.activated, false);

  const unknown = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "flint_and_steel", count: 1 }],
    blockAt: (x, y, z) =>
      x === 1 && y === 63 && z === 0 ? "obsidian" : y <= 63 ? "stone" : "air",
    use: () => "unknown",
  });
  const unknownResult = await capabilities(unknown).activatePortal({
    frame: { x: 1, y: 63, z: 0 },
    expectedFrameBlock: "obsidian",
    portalCell: { x: 1, y: 64, z: 0 },
    expectedPortal: "nether_portal",
    item: "flint_and_steel",
    inventorySlot: 36,
  });
  assert.equal(unknownResult.status, "unknown");
});

test("activatePortal observes cancellation while waiting and a throwing spatial owner", async () => {
  const silent = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "flint_and_steel", count: 2 }],
    blockAt: (x, y, z) =>
      x === 1 && y === 63 && z === 0 ? "obsidian" : y <= 63 ? "stone" : "air",
  });
  const abort = new AbortController();
  const pending = capabilities(silent).activatePortal({
    frame: { x: 1, y: 63, z: 0 },
    expectedFrameBlock: "obsidian",
    portalCell: { x: 1, y: 64, z: 0 },
    expectedPortal: "nether_portal",
    item: "flint_and_steel",
    inventorySlot: 36,
    signal: abort.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  abort.abort();
  assert.equal((await pending).status, "cancelled");

  const transitioning = portalWorld({
    press: (_keys, _duration, state) => {
      state.position = { x: 1.5, y: 64, z: 0.5 };
      state.dimension = "the_nether";
      state.epoch = 4;
    },
  });
  const throwingSpatial = {
    async ingestSnapshot() {
      throw new Error("spatial offline");
    },
  };
  const result = await createMinecraftCapabilities({
    body: transitioning,
    spatial: throwingSpatial,
    worldGeneration: "generation-1",
  }).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
    maxWaitMs: 4000,
  });
  assert.equal(result.status, "completed");
  assert.equal(result.spatialIngest, "rejected");
  assert.match(result.diagnostics.join(" "), /spatial ingestion failed/);
});

test("traversePortal confirms a real dimension transition and remeasures the exit", async () => {
  const body = portalWorld({
    press: (_keys, _duration, state) => {
      state.position = { x: 1.5, y: 64, z: 0.5 };
      state.dimension = "the_nether";
      state.epoch = 4;
    },
  });
  const result = await capabilities(body).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
    maxWaitMs: 4000,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.entered, true);
  assert.equal(result.transition?.fromDimension, "overworld");
  assert.equal(result.transition?.toDimension, "the_nether");
  assert.equal(result.transition?.fromSourceEpoch, 3);
  assert.equal(result.transition?.toSourceEpoch, 4);
  assert.equal(result.exitFeetBlock, "nether_portal");
  assert.equal(result.supportBlock, "stone");
  assert.equal(result.bodyInPortal, true);
  assert.equal(body.state.dimension, "the_nether");
});

test("traversePortal propagates the exit capture to the optional B08 owner", async () => {
  const body = portalWorld({
    press: (_keys, _duration, state) => {
      state.position = { x: 1.5, y: 64, z: 0.5 };
      state.dimension = "the_nether";
      state.epoch = 4;
    },
  });
  const ingested: unknown[] = [];
  const spatial = {
    async ingestSnapshot(snapshot: unknown) {
      ingested.push(snapshot);
      return { ok: false, accepted: 0, gaps: 1 };
    },
  };
  const result = await createMinecraftCapabilities({
    body,
    spatial,
    worldGeneration: "generation-1",
  }).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
    maxWaitMs: 4000,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.spatialIngest, "rejected");
  assert.equal(ingested.length, 1);
  assert.equal((ingested[0] as { dimension: string }).dimension, "the_nether");
  assert.match(result.diagnostics.join(" "), /rejected by the spatial owner/);
});

test("traversePortal refuses a changed entrance and never retries an unconfirmed transition", async () => {
  const mismatch = portalWorld();
  const refused = await capabilities(mismatch).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "end_portal",
  });
  assert.equal(refused.status, "blocked");
  assert.equal(refused.stopReason, "portal_identity_mismatch");
  assert.equal(mismatch.calls.length, 0);

  const body = portalWorld({
    press: (_keys, _duration, state) => {
      state.position = { x: 1.5, y: 64, z: 0.5 };
    },
  });
  const partial = await capabilities(body).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
    maxWaitMs: 1000,
  });
  assert.equal(partial.status, "partial");
  assert.equal(partial.stopReason, "transition_not_observed");
  assert.equal(partial.entered, true);
  assert.equal(partial.transition, null);
  const pressesAfter = body.calls.filter((call) => call.startsWith("press:")).length;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(
    body.calls.filter((call) => call.startsWith("press:")).length,
    pressesAfter,
    "no delayed traversal press is issued after the call returns"
  );
});

test("a reconnect into another world is not a portal traversal", async () => {
  const body = portalWorld({
    press: (_keys, _duration, state) => {
      state.position = { x: 1.5, y: 64, z: 0.5 };
      state.dimension = "the_nether";
      state.epoch = 4;
      state.worldIdentity = "ludens:other-world";
    },
  });
  const result = await capabilities(body).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
    maxWaitMs: 3000,
  });
  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "scope_changed");
  assert.equal(result.transition, null);
  assert.equal(result.spatialIngest, "unavailable");
});

test("an epoch-only change is not treated as a portal transition", async () => {
  const body = portalWorld({
    press: (_keys, _duration, state) => {
      state.position = { x: 1.5, y: 64, z: 0.5 };
      state.epoch = 8;
    },
  });
  const result = await capabilities(body).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
    maxWaitMs: 1000,
  });
  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "transition_not_observed");
  assert.equal(result.transition, null);
  assert.match(result.diagnostics.join(" "), /without a dimension change/);
});

test("portal entry tolerates a transiently unreadable body position", async () => {
  const body = portalWorld({ positionUnknownAt: 3 });
  const result = await capabilities(body).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
    maxWaitMs: 1000,
  });
  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "transition_not_observed");
});

test("traversePortal blocks an out-of-reach or unobserved entrance", async () => {
  const far = portalWorld({
    position: { x: 30.5, y: 64, z: 0.5 },
  });
  const outOfReach = await capabilities(far).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
  });
  assert.equal(outOfReach.status, "blocked");
  assert.equal(outOfReach.stopReason, "portal_out_of_reach");

  const unloaded = createCapabilityBody({
    blockAt: (x, y, z) => (x === 1 && y === 64 && z === 0 ? null : y <= 63 ? "stone" : "air"),
  });
  const notObserved = await capabilities(unloaded).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
  });
  assert.equal(notObserved.status, "blocked");
  assert.equal(notObserved.stopReason, "portal_not_observed");
});

test("excavate requires explicit authorization and stops on an unobserved or liquid cell", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) =>
      y === 64 && x >= 1 && x <= 2 && z === 0 ? "dirt" : y <= 63 ? "stone" : "air",
  });
  const refused = await capabilities(body).excavate({
    direction: "E",
    mode: "tunnel",
    length: 2,
    authorization: { edit: false } as unknown as { edit: true },
  });
  assert.equal(refused.status, "rejected");
  assert.equal(refused.stopReason, "edit_authorization_required");
  assert.equal(body.calls.length, 0);

  const done = await capabilities(body).excavate({
    direction: "E",
    mode: "tunnel",
    length: 2,
    authorization: { edit: true },
  });
  assert.equal(done.status, "completed", done.summary);
  assert.equal(done.cells.length, 2);
  assert.equal(done.residual, 0);
  assert.equal(done.lastBlock, "dirt");

  const liquid = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) =>
      y === 64 && x === 1 && z === 0 ? "water" : y <= 63 ? "stone" : "air",
  });
  const stopped = await capabilities(liquid).excavate({
    direction: "E",
    mode: "tunnel",
    length: 2,
    authorization: { edit: true },
  });
  assert.equal(stopped.status, "blocked");
  assert.equal(stopped.stopReason, "liquid_in_cell");
  assert.equal(liquid.calls.length, 0);
});

test("excavate stops out of reach instead of walking or extending itself", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) =>
      y === 64 && x >= 1 && z === 0 ? "dirt" : y <= 63 ? "stone" : "air",
  });
  const result = await capabilities(body).excavate({
    direction: "E",
    mode: "tunnel",
    length: 6,
    authorization: { edit: true },
  });
  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "out_of_reach");
  assert.equal(body.state.position.x, 0.5, "excavate never moves the body");
});

test("placeBlock requires authorization, an observed support and the exact material", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "cobblestone", count: 4 }],
    blockAt: (x, y, z) =>
      y === 64 && x === 1 && z === 0 ? "cobblestone" : y <= 63 ? "stone" : "air",
  });
  const target = { x: 2, y: 64, z: 0 };
  const support = { x: 1, y: 64, z: 0 };
  const unauthorized = await capabilities(body).placeBlock({
    position: target,
    item: "cobblestone",
    support,
    face: "west",
    authorization: { edit: false } as unknown as { edit: true },
  });
  assert.equal(unauthorized.stopReason, "edit_authorization_required");

  const missing = await capabilities(
    createCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      blockAt: (x, y, z) =>
        y === 64 && x === 1 && z === 0 ? "cobblestone" : y <= 63 ? "stone" : "air",
    })
  ).placeBlock({
    position: target,
    item: "cobblestone",
    support,
    face: "west",
    authorization: { edit: true },
  });
  assert.equal(missing.status, "blocked");
  assert.equal(missing.stopReason, "missing_item");

  const placed = await capabilities(body).placeBlock({
    position: target,
    item: "cobblestone",
    support,
    face: "west",
    authorization: { edit: true },
  });
  assert.equal(placed.status, "completed", placed.summary);
  assert.equal(placed.placedBlock, "cobblestone");
  assert.equal(placed.consumed, 1);
  assert.equal(body.state.position.x, 0.5);
});

test("placeTorch is idempotent and never fabricates consumption", async () => {
  const present = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "torch", count: 2 }],
    blockAt: (x, y, z) =>
      y === 64 && x === 1 && z === 0
        ? "stone"
        : y === 64 && x === 2 && z === 0
          ? "torch"
          : y <= 63
            ? "stone"
            : "air",
  });
  const satisfied = await capabilities(present).placeTorch({
    position: { x: 2, y: 64, z: 0 },
    support: { x: 1, y: 64, z: 0 },
    face: "west",
    authorization: { edit: true },
  });
  assert.equal(satisfied.status, "completed");
  assert.equal(satisfied.stopReason, "already_satisfied");
  assert.equal(satisfied.alreadySatisfied, true);
  assert.equal(satisfied.placed, false);
  assert.equal(present.calls.length, 0);

  const empty = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) =>
      y === 64 && x === 1 && z === 0 ? "stone" : y <= 63 ? "stone" : "air",
  });
  const missing = await capabilities(empty).placeTorch({
    position: { x: 2, y: 64, z: 0 },
    support: { x: 1, y: 64, z: 0 },
    face: "west",
    authorization: { edit: true },
  });
  assert.equal(missing.status, "blocked");
  assert.equal(missing.stopReason, "missing_item");
});

test("toolRequirement reports requirement facts and keeps unknown tool state unknown", () => {
  const body = createCapabilityBody({
    heldItem: { name: "iron_pickaxe", count: 1 },
    blockAt: (_x, y) => (y === 64 ? "diamond_ore" : y <= 63 ? "stone" : "air"),
  });
  const insufficient = capabilities(body).toolRequirement({ position: { x: 2, y: 64, z: 0 } });
  assert.equal(insufficient.required?.toolClass, "pickaxe");
  assert.equal(insufficient.required?.minimumTier, "iron");
  assert.equal(insufficient.heldItem, "iron_pickaxe");
  assert.equal(insufficient.satisfied, true);

  const wooden = createCapabilityBody({
    heldItem: { name: "wooden_pickaxe", count: 1 },
    blockAt: (_x, y) => (y === 64 ? "diamond_ore" : y <= 63 ? "stone" : "air"),
  });
  const tooWeak = capabilities(wooden).toolRequirement({ position: { x: 2, y: 64, z: 0 } });
  assert.equal(tooWeak.satisfied, false);

  const unknown = createCapabilityBody({
    heldItemUnknown: true,
    blockAt: (_x, y) => (y === 64 ? "stone" : y <= 63 ? "stone" : "air"),
  });
  const unknownResult = capabilities(unknown).toolRequirement({
    position: { x: 2, y: 64, z: 0 },
  });
  assert.equal(unknownResult.heldItemKnown, false);
  assert.equal(unknownResult.satisfied, null);
});

test("excavate never places floor blocks without floorBlock, places caller-authorized floorBlock over air/water (never lava), and completes traversal of already-passable steps", async () => {
  // 1) Negative autonomy check: without floorBlock, excavate stops at support_missing
  // and dispatches zero placeCell calls even when cobblestone is in inventory.
  const noFloorBody = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    heldItem: { name: "iron_pickaxe", count: 1 },
    slots: [
      { name: "iron_pickaxe", count: 1, slot: 36 },
      { name: "cobblestone", count: 16, slot: 37 },
    ],
    blockAt: (x, y, z) => {
      if (x === 1 && z === 0 && y === 63) return "air";
      if (x === 1 && z === 0 && (y === 64 || y === 65)) return "stone";
      return y <= 63 ? "stone" : "air";
    },
  });
  const blocked = await capabilities(noFloorBody).excavate({
    direction: "E",
    mode: "tunnel",
    length: 1,
    authorization: { edit: true, maxActions: 8 },
  });
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.stopReason, "support_missing");
  assert.match(blocked.summary, /floorBlock/);
  assert.equal(noFloorBody.calls.filter((c) => c.startsWith("place:")).length, 0);

  // 2) With explicit floorBlock: { item: "cobblestone" }, excavate places floor
  // over an air support gap and mines the tunnel step cleanly.
  const floorBody = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    heldItem: { name: "iron_pickaxe", count: 1 },
    slots: [
      { name: "iron_pickaxe", count: 1, slot: 36 },
      { name: "cobblestone", count: 16, slot: 37 },
    ],
    blockAt: (x, y, z) => {
      if (x === 1 && z === 0 && y === 63) return "air";
      if (x === 1 && z === 0 && (y === 64 || y === 65)) return "stone";
      return y <= 63 ? "stone" : "air";
    },
  });
  const bridged = await capabilities(floorBody).excavate({
    direction: "E",
    mode: "tunnel",
    length: 1,
    authorization: { edit: true, maxActions: 8 },
    tool: { item: "iron_pickaxe", inventorySlot: 36 },
    floorBlock: { item: "cobblestone", inventorySlot: 37 },
  });
  assert.equal(bridged.status, "completed", bridged.summary);
  assert.equal(floorBody.calls.filter((c) => c.startsWith("place:")).length, 1);
  assert.equal(floorBody.calls.filter((c) => c.startsWith("mine:")).length, 2);
  assert.match(bridged.summary, /1 floor block\(s\) placed/);

  // 3) Lava support gaps are NEVER bridged even when floorBlock is supplied.
  const lavaBody = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    heldItem: { name: "iron_pickaxe", count: 1 },
    slots: [
      { name: "iron_pickaxe", count: 1, slot: 36 },
      { name: "cobblestone", count: 16, slot: 37 },
    ],
    blockAt: (x, y, z) => {
      if (x === 1 && z === 0 && y === 63) return "lava";
      if (x === 1 && z === 0 && (y === 64 || y === 65)) return "stone";
      return y <= 63 ? "stone" : "air";
    },
  });
  const lavaBlocked = await capabilities(lavaBody).excavate({
    direction: "E",
    mode: "tunnel",
    length: 1,
    authorization: { edit: true, maxActions: 8 },
    floorBlock: { item: "cobblestone", inventorySlot: 37 },
  });
  assert.equal(lavaBlocked.status, "blocked");
  assert.equal(lavaBlocked.stopReason, "support_missing");
  assert.equal(lavaBody.calls.filter((c) => c.startsWith("place:")).length, 0);
});

test("excavate stairs with floorBlock never ghost-places beneath standing block and drops main-inventory slot after first visible placement", async () => {
  // 1) Negative realism check: descending stairs into an open mid-air void must
  // NEVER attempt to place an anchor on the hidden underside (0,62,0) beneath
  // the standing block (0,63,0).
  const voidPlacements: string[] = [];
  const voidBody = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    heldItem: { name: "iron_pickaxe", count: 1 },
    slots: [
      { name: "iron_pickaxe", count: 1, slot: 36 },
      { name: "cobblestone", count: 32, slot: 20 },
    ],
    blockAt: (x, y, z) => {
      if (x === 0 && y === 63 && z === 0) return "stone";
      return "air";
    },
  });
  const origVoidPlace = voidBody.actions.placeCell.bind(voidBody.actions);
  voidBody.actions.placeCell = async (req) => {
    voidPlacements.push(`${req.position.x},${req.position.y},${req.position.z}`);
    return origVoidPlace(req);
  };
  await capabilities(voidBody).excavate({
    direction: "E",
    mode: "stairs",
    length: 1,
    authorization: { edit: true, maxActions: 8 },
    tool: { item: "iron_pickaxe", inventorySlot: 36 },
    floorBlock: { item: "cobblestone", inventorySlot: 20 },
  });
  assert.equal(
    voidPlacements.includes("0,62,0"),
    false,
    "excavate must never attempt to ghost-place beneath the standing block"
  );

  // 2) Main-inventory floorBlock slot (< 36) is dropped after first placement
  // so step 2 reuses the hotbar stack cleanly instead of hitting inventory_slot_empty.
  const placedSlots: Array<{ pos: string; slot: number | undefined }> = [];
  const tunnelBody = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    heldItem: { name: "iron_pickaxe", count: 1 },
    slots: [
      { name: "iron_pickaxe", count: 1, slot: 36 },
      { name: "cobblestone", count: 32, slot: 20 },
    ],
    blockAt: (x, y, z) => {
      if ((x === 1 || x === 2) && z === 0 && y === 63) return "air";
      return y <= 63 ? "stone" : "air";
    },
  });
  const origTunnelPlace = tunnelBody.actions.placeCell.bind(tunnelBody.actions);
  tunnelBody.actions.placeCell = async (req) => {
    placedSlots.push({
      pos: `${req.position.x},${req.position.y},${req.position.z}`,
      slot: req.inventorySlot,
    });
    return origTunnelPlace(req);
  };
  const result = await capabilities(tunnelBody).excavate({
    direction: "E",
    mode: "tunnel",
    length: 2,
    authorization: { edit: true, maxActions: 8 },
    tool: { item: "iron_pickaxe", inventorySlot: 36 },
    floorBlock: { item: "cobblestone", inventorySlot: 20 },
  });
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(placedSlots, [
    { pos: "1,63,0", slot: 20 },
    { pos: "2,63,0", slot: undefined },
  ]);
  assert.match(result.summary, /2 floor block\(s\) placed/);
});

test("excavate tool_required_for_harvest clarifies stone is still breakable without drops via block.mine", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    heldItem: { name: "wheat", count: 2 },
    slots: [{ name: "wheat", count: 2, slot: 36 }],
    blockAt: (x, y, z) => (x === 1 && y >= 64 && y <= 65 && z === 0 ? "stone" : y <= 63 ? "stone" : "air"),
  });
  const result = await capabilities(body).excavate({
    direction: "E",
    mode: "tunnel",
    length: 1,
    authorization: { edit: true, maxActions: 8 },
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.stopReason, "tool_required_for_harvest");
  assert.match(result.summary, /requires wooden pickaxe or higher for item drops/);
  assert.match(result.summary, /still breaks the block slowly with no drop/);
  assert.match(result.summary, /block\.mine/);
});

test("excavate stops immediately with exposed_fluid before advancing when mining exposes adjacent water or lava", async (t) => {
  for (const entry of [
    {
      name: "adjacent water exposed on tunnel wall",
      blocks: (x: number, y: number, z: number) => {
        if (x === 1 && y === 64 && z === 1) return "water";
        if (x >= 1 && x <= 3 && (y === 64 || y === 65) && z === 0) return "stone";
        return y <= 63 ? "stone" : "air";
      },
      expectedFluid: "water",
      expectedFluidCoord: "(1,64,1)",
      expectReplaceableNote: true,
    },
    {
      name: "adjacent lava prioritized over adjacent water",
      blocks: (x: number, y: number, z: number) => {
        if (x === 1 && y === 64 && z === 1) return "water";
        if (x === 1 && y === 64 && z === -1) return "lava";
        if (x >= 1 && x <= 3 && (y === 64 || y === 65) && z === 0) return "stone";
        return y <= 63 ? "stone" : "air";
      },
      expectedFluid: "lava",
      expectedFluidCoord: "(1,64,-1)",
      expectReplaceableNote: true,
    },
    {
      name: "adjacent bubble_column stops without claiming bubble_column is replaceable",
      blocks: (x: number, y: number, z: number) => {
        if (x === 1 && y === 64 && z === 1) return "bubble_column";
        if (x >= 1 && x <= 3 && (y === 64 || y === 65) && z === 0) return "stone";
        return y <= 63 ? "stone" : "air";
      },
      expectedFluid: "bubble_column",
      expectedFluidCoord: "(1,64,1)",
      expectReplaceableNote: false,
    },
  ]) {
    await t.test(entry.name, async () => {
      let walked = false;
      const body = createCapabilityBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        heldItem: { name: "iron_pickaxe", count: 1 },
        slots: [
          { name: "iron_pickaxe", count: 1, slot: 36 },
          { name: "cobblestone", count: 16, slot: 37 },
        ],
        blockAt: entry.blocks,
      });
      body.actions.walkWaypoints = async () => {
        walked = true;
        throw new Error("excavate must not advance after exposing fluid");
      };
      body.actions.moveStep = async () => {
        walked = true;
        throw new Error("excavate must not step forward after exposing fluid");
      };
      const result = await capabilities(body).excavate({
        direction: "E",
        mode: "tunnel",
        length: 3,
        authorization: { edit: true, maxActions: 12 },
        tool: { item: "iron_pickaxe", inventorySlot: 36 },
      });
      assert.equal(result.status, "partial", result.summary);
      assert.equal(result.stopReason, "exposed_fluid");
      assert.equal(result.lastBlock, entry.expectedFluid);
      assert.equal(walked, false, "must not advance into breached cell");
      assert.equal(
        body.calls.filter((call) => call.startsWith("place:")).length,
        0,
        "must never auto-plug fluid"
      );
      assert.ok(
        result.summary.includes(entry.expectedFluidCoord),
        `expected fluid coord ${entry.expectedFluidCoord} in: ${result.summary}`
      );
      assert.ok(result.summary.includes("block.place"), result.summary);
      assert.equal(
        result.summary.includes(`replaceable ${entry.expectedFluid}`),
        entry.expectReplaceableNote,
        result.summary
      );
    });
  }
});

test("excavate emits factual passage metadata to onExcavatedPassage only when at least 3 blocks are mined", async () => {
  const passages: Array<Record<string, unknown>> = [];

  // 1) Two-step tunnel (4 blocks mined) emits passage metadata.
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    heldItem: { name: "iron_pickaxe", count: 1 },
    slots: [{ name: "iron_pickaxe", count: 1, slot: 36 }],
    blockAt: (x, y, z) =>
      x >= 1 && x <= 2 && (y === 64 || y === 65) && z === 0
        ? "stone"
        : y <= 63
          ? "stone"
          : "air",
  });
  const tunnelResult = await createMinecraftCapabilities({
    body,
    onExcavatedPassage: (passage) => {
      passages.push(passage as unknown as Record<string, unknown>);
    },
    worldGeneration: "generation-1",
  }).excavate({
    direction: "E",
    mode: "tunnel",
    length: 2,
    authorization: { edit: true, maxActions: 8 },
    tool: { item: "iron_pickaxe", inventorySlot: 36 },
  });
  assert.equal(tunnelResult.status, "completed", tunnelResult.summary);
  assert.equal(passages.length, 1);
  assert.equal(passages[0]?.mode, "tunnel");
  assert.equal(passages[0]?.direction, "E");
  assert.equal(passages[0]?.dimension, "overworld");
  assert.deepEqual(passages[0]?.startCell, { x: 0, y: 64, z: 0 });
  assert.deepEqual(passages[0]?.endCell, { x: 2, y: 64, z: 0 });
  assert.equal(passages[0]?.stepsCleared, 2);
  assert.equal(passages[0]?.cellsMined, 4);

  // 2) Single-step 2-block tunnel (< 3 blocks mined) does not emit a passage.
  const smallBody = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    heldItem: { name: "iron_pickaxe", count: 1 },
    slots: [{ name: "iron_pickaxe", count: 1, slot: 36 }],
    blockAt: (x, y, z) =>
      x === 1 && (y === 64 || y === 65) && z === 0
        ? "stone"
        : y <= 63
          ? "stone"
          : "air",
  });
  const smallResult = await createMinecraftCapabilities({
    body: smallBody,
    onExcavatedPassage: (passage) => {
      passages.push(passage as unknown as Record<string, unknown>);
    },
    worldGeneration: "generation-1",
  }).excavate({
    direction: "E",
    mode: "tunnel",
    length: 1,
    authorization: { edit: true, maxActions: 4 },
    tool: { item: "iron_pickaxe", inventorySlot: 36 },
  });
  assert.equal(smallResult.status, "completed", smallResult.summary);
  assert.equal(passages.length, 1);
});
