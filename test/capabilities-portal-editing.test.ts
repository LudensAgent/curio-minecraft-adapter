import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities, type MinecraftExcavateRequest, type MinecraftExcavateResult } from "../src/capabilities/index.ts";
import { block, createActionAdapter, createActionTransport, startActionAdapter } from "./fixtures/action-owner.ts";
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
  assert.equal(noFloorBody.calls.filter((c) => c.startsWith("mine:")).length, 0);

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
    place: (_position, _item, state) =>
      state.blocks.get("1,64,0") === "air" && state.blocks.get("1,65,0") === "air"
        ? "completed"
        : "partial",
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
  assert.deepEqual(floorBody.calls.filter((call) => /^(mine|place):/.test(call)), [
    "mine:1,65,0",
    "mine:1,64,0",
    "place:1,63,0",
  ]);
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

  // 2) After the primitive moves the stack into the hotbar, the next
  // placement resolves the item there using the updated inventory.
  const placedSlots: Array<{ pos: string; slot: number | undefined }> = [];
  const tunnelBody = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    heldItem: { name: "iron_pickaxe", count: 1 },
    slots: [
      { name: "iron_pickaxe", count: 1, slot: 36 },
      { name: "cobblestone", count: 32, slot: 20 },
      { name: "dirt", count: 1, slot: 37 },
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
    const receipt = await origTunnelPlace(req);
    if (placedSlots.length === 1 && receipt.status === "completed") {
      tunnelBody.addItem("dirt", 1, 20);
      tunnelBody.addItem("cobblestone", 31, 37);
    }
    return receipt;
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
    { pos: "2,63,0", slot: 37 },
  ]);
  assert.match(result.summary, /2 floor block\(s\) placed/);
});

test("excavate reports only the contiguous open column below missing support", async (t) => {
  const cases = [
    { name: "five-block drop", endY: 58, block: "deepslate", expected: "drop=5 to deepslate at (1,58,0)", openCavern: true },
    { name: "three-block drop at the cavern threshold", endY: 60, block: "stone", expected: "drop=3 to stone at (1,60,0)", openCavern: true },
    { name: "one-block gap", endY: 62, block: "stone", expected: "drop=1 to stone at (1,62,0)" },
    { name: "stone conceals deeper ore", endY: 61, block: "stone", expected: "drop=2 to stone at (1,61,0)" },
    { name: "cobweb ends the air column", endY: 61, block: "cobweb", expected: "drop=2 to cobweb at (1,61,0)" },
    { name: "unloaded space conceals deeper ore", endY: 60, block: null, expected: null },
    { name: "unloaded floor after three observed air cells", endY: 59, block: null, expected: "drop>=4 (floor unobserved)", openCavern: true },
    { name: "deep cavity", endY: 46, block: "diamond_ore", expected: "drop>16 (deep cavity)", openCavern: true },
    { name: "passable feet at a cavern mouth", endY: 58, block: "stone", target: "vine", expected: "drop=5 to stone at (1,58,0)", openCavern: true },
    { name: "solid roof over a deep gap", endY: 58, block: "netherrack", roof: "netherrack", expected: "drop=5 to netherrack at (1,58,0)" },
    { name: "solid target conceals drop", endY: 58, block: "deepslate", target: "stone", expected: null },
  ];
  for (const row of cases) {
    await t.test(row.name, async () => {
      const body = createCapabilityBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        blockAt: (x, y, z) => {
          if (x === 1 && z === 0) {
            if (y === 64 && row.target !== undefined) return row.target;
            if (y === 66 && row.roof !== undefined) return row.roof;
            if (y > row.endY) return "cave_air";
            if (y === row.endY) return row.block;
            return "diamond_ore";
          }
          return y < 64 ? "stone" : "air";
        },
      });
      const result = await capabilities(body).excavate({
        direction: "E",
        mode: "tunnel",
        length: 1,
        authorization: { edit: true, maxActions: 8 },
      });
      assert.equal(result.status, "blocked", result.summary);
      assert.equal(result.stopReason, "support_missing", result.summary);
      if (row.openCavern) {
        assert.doesNotMatch(result.summary, /pass floorBlock|block\.place/);
        assert.match(result.summary, /tunnel exited into open space/);
      } else {
        assert.match(result.summary, /pass floorBlock: \{ item \}/);
      }
      // The objective localProfile tail may follow the open-space detail.
      const openSpaceDetail = result.summary.split("; open space below: ")[1] ?? null;
      assert.equal(
        openSpaceDetail === null ? null : openSpaceDetail.split("; localProfile:")[0]!,
        row.expected,
        result.summary
      );
      assert.doesNotMatch(result.summary, /diamond_ore/);
      assert.deepEqual(body.calls, []);
    });
  }
});

test("tunnel floor placement stops before a third consecutive open-cavern step", async (t) => {
  const cavern = { floorY: 58, head: "air", roof: "air", support: "air" };
  const rock = { ...cavern, floorY: 65 };
  const roofed = { ...cavern, roof: "netherrack" };
  const deep = { ...cavern, floorY: 46 };
  for (const row of [
    { name: "one-step crevasse into rock", columns: [cavern, rock], steps: 2, floors: [1], mines: ["mine:2,65,0", "mine:2,64,0"] },
    { name: "two-step crevasse into rock", columns: [cavern, cavern, rock], steps: 3, floors: [1, 2], mines: ["mine:3,65,0", "mine:3,64,0"] },
    { name: "continuous rock roof over a deep gap", columns: [roofed, roofed, roofed, roofed], steps: 4, floors: [1, 2, 3, 4] },
    { name: "roof interrupts open steps", columns: [cavern, cavern, roofed, cavern, cavern], steps: 5, floors: [1, 2, 3, 4, 5] },
    { name: "shallow drop interrupts open steps", columns: [cavern, cavern, { ...cavern, floorY: 61 }, cavern, cavern], steps: 5, floors: [1, 2, 3, 4, 5] },
    { name: "solid footing interrupts open steps", columns: [cavern, cavern, { ...cavern, floorY: 63 }, cavern, cavern], steps: 5, floors: [1, 2, 4, 5] },
    { name: "water support interrupts open steps", columns: [cavern, cavern, { ...cavern, support: "water" }, cavern, cavern], steps: 5, floors: [1, 2, 3, 4, 5] },
    { name: "mining interrupts open steps", columns: [cavern, cavern, { ...cavern, head: "netherrack" }, cavern, cavern], steps: 5, floors: [1, 2, 3, 4, 5], mines: ["mine:3,65,0"] },
    {
      name: "third open step at the cavern mouth", columns: [cavern, cavern, cavern, cavern], steps: 2, floors: [1, 2],
      stop: ["step 3/4", "0 block(s) mined, 2 floor block(s) placed", "drop=5 to netherrack at (3,58,0)", "position=(2.4,64.0,0.5)"],
    },
    {
      name: "floor beyond the probe", columns: [deep, deep, deep, deep], steps: 2, floors: [1, 2],
      stop: ["step 3/4", "0 block(s) mined, 2 floor block(s) placed", "drop>16 (deep cavity)", "position=(2.4,64.0,0.5)"],
    },
    {
      name: "southeast repeats the second patch before the third distinct gap",
      columns: Array.from({ length: 16 }, () => cavern), diagonal: true, steps: 4, floors: [1, 2],
      waypoints: [{ x: 1.5, y: 64, z: 1.5 }, { x: 2.5, y: 64, z: 2.5 }],
      stop: ["step 5/16", "0 block(s) mined, 2 floor block(s) placed", "drop=5 to netherrack at (3,58,3)", "position=(2.4,64.0,2.5)"],
    },
    {
      name: "counts include the rock and roofed passage before the cavern", columns: [{ ...rock, floorY: 66 }, roofed, cavern, cavern, cavern], steps: 4, floors: [2, 3, 4],
      mines: ["mine:1,65,0", "mine:1,64,0"],
      stop: ["step 5/5", "2 block(s) mined, 3 floor block(s) placed", "drop=5 to netherrack at (5,58,0)", "position=(4.4,64.0,0.5)"],
    },
  ]) {
    await t.test(row.name, async () => {
      const length = row.columns.length;
      const body = createCapabilityBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        heldItem: { name: "iron_pickaxe", count: 1 },
        slots: [{ name: "cobblestone", count: 16, slot: 37 }],
        blockAt: (x, y, z) => {
          const column = z === (row.diagonal ? x : 0) ? row.columns[x - 1] : undefined;
          if (column === undefined) return y <= 63 ? "netherrack" : "air";
          if (y <= column.floorY) return "netherrack";
          if (y === 63) return column.support;
          if (y === 65) return column.head;
          return y === 66 ? column.roof : "air";
        },
      });
      const movementReceipt = await body.actions.look({ yaw: 0, pitch: 0 });
      const walked: (typeof body.state.position)[] = [];
      body.actions.walkWaypoints = async ({ waypoints }) => {
        walked.push(...waypoints);
        const target = waypoints.at(-1)!;
        body.setPosition({ ...target, x: target.x - 0.1 });
        return { ...movementReceipt, actionType: "walk_waypoints" };
      };
      let spatialIngests = 0;
      const service = createMinecraftCapabilities({
        body,
        worldGeneration: "generation-1",
        spatial: {
          async ingestSnapshot() {
            spatialIngests += 1;
            return { ok: true };
          },
        },
      });

      const result = await service.excavate({
        mode: "tunnel", direction: row.diagonal ? "SE" : "E", length, authorization: { edit: true },
        tool: { item: "iron_pickaxe" }, floorBlock: { item: "cobblestone" },
      });

      assert.equal(result.status, row.stop ? "partial" : "completed", result.summary);
      assert.equal(result.stopReason, row.stop ? "open_cavern_ahead" : null, result.summary);
      assert.equal(result.stepsCompleted, row.steps, result.summary);
      assert.equal(result.residual, length - row.steps);
      const calls = body.calls.slice(1);
      assert.deepEqual(calls.filter((call) => call.startsWith("place:")), row.floors.map((x) => `place:${x},63,${row.diagonal ? x : 0}`));
      assert.deepEqual(calls.filter((call) => !call.startsWith("place:")), row.mines ?? []);
      assert.deepEqual(walked, row.waypoints ?? [1.5, 2.5, 3.5, 4.5, 5.5].slice(0, row.steps).map((x) => ({ x, y: 64, z: 0.5 })));
      for (const evidence of row.stop ?? []) assert.ok(result.summary.includes(evidence), result.summary);
      assert.ok(spatialIngests > 0, "spatial memory received a snapshot before return");
    });
  }
});

test("excavate verifies deferred floor placement before advancing", async (t) => {
  const mined = ["mine:1,65,0", "mine:1,64,0"];
  const place = "place:1,63,0";
  const retreat = "move:W:0.45";
  for (const scenario of [
    {
      name: "the delegated floor can be placed from the ledge before advancing",
      status: "completed",
      reason: null,
      fromLedge: true,
      calls: [...mined, place, "walk:1.5"],
    },
    {
      name: "a hidden horizontal floor face stops at the ledge without retreat",
      status: "partial", reason: "support_face_not_visible", placementReason: "support_face_not_visible",
      calls: [...mined, place],
    },
    {
      name: "body overlap retreats once and retries before advancing",
      status: "completed",
      reason: null,
      calls: [...mined, place, retreat, place, "walk:1.5"],
    },
    {
      name: "pre-dig alignment leaves enough budget for the delegated floor retry",
      status: "completed",
      reason: null,
      startZ: 0.18,
      maxActions: 5,
      calls: ["align", ...mined, place, retreat, place, "walk:1.5"],
    },
    {
      name: "cancellation after digging prevents placement",
      status: "cancelled",
      reason: "aborted",
      calls: mined,
      abortAfterDig: true,
    },
    {
      name: "cancellation during the retreat prevents the retry",
      status: "cancelled",
      reason: "aborted",
      calls: [...mined, place, retreat],
      abortDuringRetreat: true,
    },
    {
      name: "budget spent digging prevents placement",
      status: "partial",
      reason: "action_budget",
      calls: mined,
      maxActions: 2,
    },
    {
      name: "placement receipt without solid readback prevents advancing",
      status: "partial",
      reason: "support_missing",
      calls: [...mined, place],
      loseSupport: true,
    },
  ]) {
    await t.test(scenario.name, async () => {
      const controller = new AbortController();
      const start = { x: 0.5, y: 64, z: scenario.startZ ?? 0.5 };
      const support = { x: 1, y: 63, z: 0 };
      const body = createCapabilityBody({
        position: start,
        heldItem: { name: "iron_pickaxe", count: 1 },
        slots: [{ name: "cobblestone", count: 1, slot: 37 }],
        blockAt: (x, y, z) => {
          if (x === 1 && z === 0) {
            if (y === 63) return "air";
            if (y === 64 || y === 65) return "stone";
          }
          return y <= 63 ? "stone" : "air";
        },
        mine: (position) => {
          if (scenario.abortAfterDig && position.y === 64) controller.abort();
          return "completed";
        },
        place: (_position, _item, state) => scenario.loseSupport || scenario.fromLedge || state.position.x === 0.05
          ? "completed"
          : "partial",
      });
      const placeCell = body.actions.placeCell.bind(body.actions);
      let lastPlacement: Awaited<ReturnType<typeof placeCell>> | undefined;
      body.actions.placeCell = async (request) => {
        assert.equal(request.item, "cobblestone");
        assert.equal(request.sneak, true);
        assert.equal(request.signal, controller.signal);
        lastPlacement = await placeCell(request);
        if (scenario.loseSupport) body.setBlock(support, "air");
        return lastPlacement.status === "completed"
          ? lastPlacement
          : {
              ...lastPlacement,
              status: "rejected",
              sdkOutcome: "not_invoked",
              stopReason: scenario.placementReason ?? "body_in_target",
            };
      };
      body.actions.moveStep = async (request) => {
        assert.ok(lastPlacement);
        assert.equal(request.signal, controller.signal);
        body.calls.push(`move:${request.direction}:${request.distance}`);
        if (scenario.abortDuringRetreat) {
          controller.abort();
          return { ...lastPlacement, actionType: "move_step", status: "cancelled", stopReason: "aborted" };
        }
        body.setPosition({ ...body.state.position, x: 0.05 });
        return {
          ...lastPlacement,
          actionType: "move_step",
          status: "completed",
          sdkOutcome: "returned",
          observedOutcome: "confirmed",
          stopReason: null,
        };
      };
      body.actions.walkWaypoints = async (request) => {
        if (request.maxDurationMs === 1_500) {
          const target = { ...start, z: 0.5 };
          assert.deepEqual(request.waypoints, [target]);
          const movementReceipt = await body.actions.look({ yaw: 0, pitch: 0 });
          body.calls.push("align");
          body.setPosition(target);
          return { ...movementReceipt, actionType: "walk_waypoints" };
        }
        assert.ok(lastPlacement);
        assert.equal(body.readBlocks([support]).facts[0]?.block, "cobblestone");
        const target = request.waypoints.at(-1);
        assert.ok(target);
        body.calls.push(`walk:${target.x}`);
        body.setPosition(target);
        return { ...lastPlacement, actionType: "walk_waypoints" };
      };

      const result = await capabilities(body).excavate({
        direction: "E",
        mode: "tunnel",
        length: 1,
        authorization: { edit: true, maxActions: scenario.maxActions ?? 8 },
        floorBlock: { item: "cobblestone" },
        signal: controller.signal,
      });

      assert.equal(result.status, scenario.status, result.summary);
      assert.equal(result.stopReason, scenario.reason, result.summary);
      assert.equal(result.residual, scenario.status === "completed" ? 0 : 1);
      assert.deepEqual(result.cells, [{ x: 1, y: 65, z: 0 }, { x: 1, y: 64, z: 0 }]);
      assert.deepEqual(body.calls.filter((call) => call !== "look"), scenario.calls);
      assert.deepEqual(body.state.position, scenario.status === "completed" ? { x: 1.5, y: 64, z: 0.5 } : start);
      if (scenario.reason === "support_face_not_visible") {
        assert.match(result.summary, /blocking cells were cleared first/);
        assert.match(result.summary, /\(1,63,0\) still has no physically visible clickable support face/);
      }
    });
  }
});

test("excavate tool_required_for_harvest explains tool selection and breaking without drops", async (t) => {
  for (const [block, held, tier] of [
    ["stone", "wheat", "wooden"],
    ["diamond_ore", "stone_pickaxe", "iron"],
  ]) {
    await t.test(`${block} with ${held}`, async () => {
      const body = createCapabilityBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        heldItem: { name: held, count: 1 },
        slots: [{ name: held, count: 1, slot: 36 }],
        blockAt: (x, y, z) => (x === 1 && y >= 64 && y <= 65 && z === 0 ? block : y <= 63 ? "stone" : "air"),
      });
      const result = await capabilities(body).excavate({
        direction: "E",
        mode: "tunnel",
        length: 1,
        authorization: { edit: true, maxActions: 8 },
      });
      assert.equal(result.status, "blocked", result.summary);
      assert.equal(result.stopReason, "tool_required_for_harvest");
      assert.ok(result.summary.includes(`requires ${tier} pickaxe or higher for item drops`), result.summary);
      assert.match(result.summary, /pass tool: \{ item \} \(omit inventorySlot unless pinning a specific slot\)/);
      assert.match(result.summary, /still breaks the block slowly with no drop/);
      assert.match(result.summary, /block\.mine/);
      assert.deepEqual(body.calls.filter(call => /^(mine|equip):/.test(call)), []);
    });
  }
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

function excavationWithSpatialEvidence(body: CapabilityBody) {
  const captureSnapshot = body.captureSnapshot;
  const sampleKey = ({ x, y, z }: { x: number; y: number; z: number }) => `${x},${y},${z}`;
  const samples = new WeakMap<
    ReturnType<typeof captureSnapshot>,
    ReturnType<typeof body.readBlocks>["facts"]
  >();
  body.captureSnapshot = (options) => {
    const snapshot = captureSnapshot(options);
    if (options?.sampleCells !== undefined) {
      samples.set(snapshot, body.readBlocks(options.sampleCells).facts);
    }
    return snapshot;
  };
  const ingested = new Map<string, string | null>();
  const service = createMinecraftCapabilities({
    body,
    worldGeneration: "generation-1",
    spatial: {
      async ingestSnapshot(snapshot) {
        for (const fact of samples.get(snapshot) ?? []) {
          if (fact.status === "observed") ingested.set(sampleKey(fact.position), fact.block);
        }
        return { ok: true };
      },
    },
  });
  return { service, ingested };
}

test("excavate centers a descending staircase entrance and ingests observed voxel evidence", async (t) => {
  const center = { x: 0.5, y: 64, z: 0.5 };
  const landing = { x: 0.5, y: 63, z: 1.5 };
  const mined = ["mine:0,65,1", "mine:0,64,1", "mine:0,63,1"];
  for (const scenario of [
    { name: "off-center stance aligns before mining with a three-edit budget", x: 0.18, calls: ["align", ...mined, "advance"] },
    { name: "centered stance advances after mining without aligning", x: 0.5, calls: [...mined, "advance"] },
    { name: "a straddled stance aligns over its observed supporting cell", x: -0.18, calls: ["align", ...mined, "advance"] },
    { name: "an aborted request cannot dispatch alignment", x: 0.18, aborted: true, reason: "aborted", status: "cancelled", calls: [] },
    { name: "cancelled alignment prevents digging", x: 0.18, alignment: "cancelled", reason: "aborted", status: "cancelled", calls: ["align"] },
    { name: "unconfirmed alignment prevents digging", x: 0.18, alignment: "unknown", reason: "effect_unknown", status: "unknown", calls: ["align"] },
    { name: "budget stop still ingests the first mined cell", x: 0.5, maxActions: 1, reason: "action_budget", status: "partial", calls: mined.slice(0, 1) },
    { name: "revealed missing support still ingests both mined headroom cells", x: 0.5, missingSupport: true, reason: "support_missing", status: "partial", calls: mined.slice(0, 2) },
    { name: "failed advance still ingests the cleared column", x: 0.5, failAdvance: true, reason: "advance_off_target", status: "partial", calls: [...mined, "advance"] },
  ] as const) {
    await t.test(scenario.name, async () => {
      const controller = new AbortController();
      const body = createCapabilityBody({
        position: { ...center, x: scenario.x },
        heldItem: { name: "iron_pickaxe", count: 1 },
        blockAt: (x, y, z) => {
          if (x === 0 && z === 0 && y >= 64 && y <= 66) return "air";
          if (x === -1 && z === 0 && y === 63) return "air";
          if ("missingSupport" in scenario && x === 0 && y === 62 && z === 1) return "air";
          return "stone";
        },
      });
      const movementReceipt = await body.actions.look({ yaw: 0, pitch: 0 });
      const { service, ingested } = excavationWithSpatialEvidence(body);
      body.actions.walkWaypoints = async (request) => {
        const aligning = request.maxDurationMs === 1_500;
        const actionId = aligning ? "align" : "advance";
        body.calls.push(actionId);
        assert.equal(request.signal, controller.signal);
        assert.deepEqual(request.waypoints, aligning ? [center] : [landing]);
        const status = (aligning ? scenario.alignment : undefined) ?? "completed";
        if (status === "completed" && !("failAdvance" in scenario)) {
          body.setPosition(aligning ? center : landing);
        }
        return { ...movementReceipt, actionId, actionType: "walk_waypoints", status, effectsKnown: status !== "unknown" };
      };
      if ("aborted" in scenario) controller.abort();

      const result = await service.excavate({
        direction: "S",
        mode: "stairs_down",
        length: 1,
        authorization: { edit: true, maxActions: scenario.maxActions ?? 3 },
        signal: controller.signal,
      });

      assert.equal(result.status, "status" in scenario ? scenario.status : "completed", result.summary);
      assert.equal(result.stopReason, "reason" in scenario ? scenario.reason : null, result.summary);
      assert.deepEqual(result.startCell, { x: 0, y: 64, z: 0 });
      assert.deepEqual(body.calls.filter((call) => call !== "look"), scenario.calls);
      assert.deepEqual(
        result.actions.filter((action) => action.actionType === "walk_waypoints").map((action) => action.actionId),
        scenario.calls.filter((call) => call === "align" || call === "advance"),
      );
      if (scenario.calls.some((call) => call === "advance")) {
        assert.deepEqual(
          ["0,63,0", "0,64,0", "0,65,0", "0,66,0"].map((key) => ingested.get(key)),
          ["stone", "air", "air", "air"],
          "the entrance support, feet, head and crown reach spatial memory",
        );
      }
      for (const call of scenario.calls.filter((call) => call.startsWith("mine:"))) {
        const cell = call.slice("mine:".length);
        assert.equal(ingested.get(cell), "air", `spatial memory receives the mined cell at ${cell}`);
      }
      if ("maxActions" in scenario) {
        assert.equal(ingested.has("0,64,1"), false);
      }
      if ("missingSupport" in scenario) {
        assert.equal(ingested.has("0,63,1"), false);
      }
    });
  }
});

test("excavate executes caller-chosen headings without hard stair_undercut blocks and reports elevation and localProfile", async (t) => {
  const southStair = (x: number, y: number, z: number) =>
    x === 0 && z >= 0 && z <= 3 && y >= 64 + z && y <= 66 + z ? "air" : "stone";
  const northStair = (x: number, y: number, z: number) => southStair(x, y, -z);
  const stairAtStepTwo = (x: number, y: number, z: number) =>
    x === 0 && z === -1 ? (y === 64 ? "air" : "stone") : northStair(x, y, z);
  const cases: Array<Pick<MinecraftExcavateRequest, "mode" | "direction" | "floorBlock"> & {
    name: string;
    blocks: NonNullable<CapabilityBodyOptions["blockAt"]>;
    mine?: CapabilityBodyOptions["mine"];
    length?: number;
    maxActions?: number;
    startX?: number;
    expectedSnippet: string;
    expectedStatus?: MinecraftExcavateResult["status"];
    expectedStop?: string;
    expectedSteps?: number;
    expectedResidual?: number;
    expectedCells?: MinecraftExcavateResult["cells"];
    intactSupport?: MinecraftExcavateResult["cells"][number];
    expectedCalls?: readonly string[];
    expectedSpatial?: readonly [string, string];
    expectedLocalProfile?: string;
  }> = [
    {
      name: "stairs_down descends one block on a normal hillside and reports localProfile",
      mode: "stairs_down", direction: "S",
      blocks: (_x, y) => y <= 63 ? "stone" : "air",
      expectedSnippet: "descending (-1 Y/step, y 64 -> 63)",
      expectedLocalProfile: "localProfile: ahead=S(solid), behind=N(solid)",
    },
    {
      name: "stairs_up ascends one block",
      mode: "stairs_up", direction: "N",
      blocks: (_x, y, z) => (z <= -1 && y <= 66) || y <= 63 ? "stone" : "air",
      expectedSnippet: "ascending (+1 Y/step, y 64 -> 65)",
    },
    {
      name: "caller-selected stairs_down toward an ascending slope is not hard-blocked by stair_undercut",
      mode: "stairs_down", direction: "S", blocks: southStair,
      expectedSnippet: "descending (-1 Y/step, y 64 -> 63)",
      expectedCells: [{ x: 0, y: 64, z: 1 }, { x: 0, y: 63, z: 1 }],
      expectedCalls: ["mine:0,64,1", "mine:0,63,1", "walk:0.5,63,1.5"],
    },
    {
      name: "caller-selected tunnel toward an ascending contour executes without stair_undercut refusal",
      mode: "tunnel", direction: "N", blocks: northStair,
      expectedSnippet: "tunnel step(s) N",
      expectedCells: [{ x: 0, y: 64, z: -1 }],
      expectedCalls: ["mine:0,64,-1", "walk:0.5,64,-0.5"],
    },
    {
      name: "a spent budget stops a tunnel after the first step",
      mode: "tunnel", direction: "N", length: 2, blocks: stairAtStepTwo,
      maxActions: 1, expectedStop: "action_budget", expectedStatus: "partial",
      expectedSteps: 1, expectedResidual: 1,
      expectedCells: [{ x: 0, y: 65, z: -1 }],
      expectedCalls: ["mine:0,65,-1", "walk:0.5,64,-0.5"],
      expectedSpatial: ["0,65,-1", "air"],
      expectedSnippet: "action budget after 1/2 tunnel step(s)",
    },
    {
      name: "an incomplete earlier dig stops the tunnel cleanly",
      mode: "tunnel", direction: "N", length: 2, blocks: stairAtStepTwo,
      mine: () => "partial", expectedStop: "partial", expectedStatus: "partial",
      expectedSteps: 0, expectedResidual: 2,
      expectedSnippet: "excavate stopped at step 1",
      expectedCells: [], expectedCalls: ["mine:0,65,-1"],
    },
    {
      name: "a normal solid-ceiling tunnel completes", mode: "tunnel", direction: "N",
      blocks: (x, y, z) =>
        x === 0 && z === 0 && (y === 64 || y === 65) ? "air" : "stone",
      expectedSnippet: "tunnel step(s) N", length: 2,
    },
    {
      name: "completed 2-step stairs_down reports behind=ascending_stair in localProfile",
      mode: "stairs_down", direction: "S", length: 2,
      blocks: (x, y, z) =>
        x === 0 && z === 0 && y >= 64 && y <= 66 ? "air" : "stone",
      expectedSnippet: "descending (-1 Y/step, y 64 -> 62)",
      expectedLocalProfile: "behind=N(ascending_stair)",
    },
    {
      name: "a caller-selected 90-degree turn leaves the return stair intact",
      mode: "stairs_down", direction: "E", blocks: southStair,
      intactSupport: { x: 0, y: 64, z: 1 }, expectedSnippet: "descending (-1 Y/step, y 64 -> 63)",
      expectedCalls: ["mine:1,65,0", "mine:1,64,0", "mine:1,63,0", "walk:1.5,63,0.5"],
    },
    {
      name: "a caller-selected lateral offset leaves the return stair intact",
      mode: "stairs_down", direction: "S", startX: 1.5,
      blocks: (x, y, z) =>
        x === 1 && z === 0 && y >= 64 && y <= 66 ? "air" : southStair(x, y, z),
      intactSupport: { x: 0, y: 64, z: 1 }, expectedSnippet: "descending (-1 Y/step, y 64 -> 63)",
      expectedCalls: ["mine:1,65,1", "mine:1,64,1", "mine:1,63,1", "walk:1.5,63,1.5"],
    },
  ];
  for (const tc of cases) {
    await t.test(tc.name, async () => {
      const body = createCapabilityBody({
        position: { x: tc.startX ?? 0.5, y: 64, z: 0.5 },
        heldItem: { name: "iron_pickaxe", count: 1 },
        slots: [{ name: "iron_pickaxe", count: 1, slot: 36 }, { name: "cobblestone", count: 1, slot: 37 }],
        blockAt: tc.blocks,
        mine: tc.mine,
      });
      const movementReceipt = await body.actions.look({ yaw: 0, pitch: 0 });
      body.actions.walkWaypoints = async ({ waypoints }) => {
        for (const point of waypoints) {
          body.calls.push(`walk:${point.x},${point.y},${point.z}`);
          body.setPosition(point);
        }
        return { ...movementReceipt, actionType: "walk_waypoints" };
      };
      const { service, ingested } = excavationWithSpatialEvidence(body);
      const length = tc.length ?? 1;
      const res = await service.excavate({
        direction: tc.direction, mode: tc.mode, length,
        authorization: { edit: true, maxActions: tc.maxActions ?? 12 },
        tool: { item: "iron_pickaxe", inventorySlot: 36 }, floorBlock: tc.floorBlock,
      });
      assert.equal(res.status, tc.expectedStatus ?? "completed", res.summary);
      assert.equal(res.stopReason, tc.expectedStop ?? null, res.summary);
      assert.equal(res.mode, tc.mode);
      assert.equal(res.stepsCompleted, tc.expectedSteps ?? length, res.summary);
      assert.equal(res.residual, tc.expectedResidual ?? 0, res.summary);
      assert.ok(res.summary.includes(tc.expectedSnippet), res.summary);
      if (tc.expectedLocalProfile !== undefined) {
        assert.ok(res.summary.includes(tc.expectedLocalProfile), res.summary);
        assert.ok(res.localProfile !== undefined, "expected structured localProfile");
      }
      if (tc.expectedCalls !== undefined) assert.deepEqual(body.calls.slice(1), tc.expectedCalls);
      if (tc.expectedCells !== undefined) assert.deepEqual(res.cells, tc.expectedCells);
      if (tc.intactSupport !== undefined) assert.equal(body.readBlocks([tc.intactSupport]).facts[0]?.block, "stone");
      if (tc.expectedSpatial !== undefined) {
        const [key, blockName] = tc.expectedSpatial;
        assert.equal(ingested.get(key), blockName, `spatial evidence at ${key}`);
      }
      assert.deepEqual(res.diagnostics.filter((entry) => entry.startsWith("stair_undercut:")), []);
    });
  }
});

test("excavate surfaces nearbyKnownCorridor behind solid side walls while filtering out the cell behind the player", async (t) => {
  const cases = [
    {
      name: "stopped heading S with a known west corridor 1 block behind the west wall reports nearbyKnownCorridor=W:(-26,53,203)",
      knownCorridors: [
        { x: -25, y: 54, z: 203 }, // behind step (must be ignored)
        { x: -26, y: 53, z: 203 }, // adjacent known west shaft behind W solid wall
      ],
      expectMatch: /nearbyKnownCorridor=W:\(-26,53,203\)/,
    },
    {
      name: "only the behind stair in corridor memory emits no nearbyKnownCorridor",
      knownCorridors: [{ x: -25, y: 54, z: 203 }],
      expectMatch: null,
    },
  ] as const;

  for (const tc of cases) {
    await t.test(tc.name, async () => {
      const body = createCapabilityBody({
        position: { x: -24.5, y: 54, z: 204.5 },
        heldItem: { name: "iron_pickaxe", count: 1 },
        slots: [{ name: "iron_pickaxe", count: 1, slot: 36 }],
        blockAt: (x, y, z) => {
          if (x === -25 && z === 204 && (y === 54 || y === 55)) return "air";
          if (x === -25 && z === 205 && y === 54) return "gravel";
          return "stone";
        },
      });
      const service = createMinecraftCapabilities({
        body,
        spatial: {
          async ingestSnapshot() {
            return { ok: true };
          },
          queryNearestCorridor(req) {
            let best: { x: number; y: number; z: number } | null = null;
            let bestDist = Infinity;
            for (const c of tc.knownCorridors) {
              const d = Math.hypot(req.target.x - c.x, req.target.y - c.y, req.target.z - c.z);
              if (d <= (req.maxRadius ?? 16) && d < bestDist) {
                best = c;
                bestDist = d;
              }
            }
            return best ? { nearestPoint: best, distance: bestDist, connectedFromReference: "unknown" } : null;
          },
        },
      });
      const res = await service.excavate({
        direction: "S",
        mode: "stairs_down",
        length: 4,
        authorization: { edit: true, maxActions: 12 },
        tool: { item: "iron_pickaxe", inventorySlot: 36 },
      });
      assert.equal(res.stopReason, "gravity_block", res.summary);
      if (tc.expectMatch !== null) {
        assert.match(res.summary, tc.expectMatch, res.summary);
      } else {
        assert.doesNotMatch(res.summary, /nearbyKnownCorridor=/, res.summary);
      }
    });
  }
});

test("excavate handles recessed cave water, concealed stairs_down water without X-ray, and exposed lava hints truthfully without auto-placing", async (t) => {
  await t.test("recessed tunnel-wall water without visible support face only recommends sealing breach cell", async () => {
    // Tunnel E from (0,64,0) breaching a flooded side cave (z >= 1, y <= 64 is water)
    // capped by stone ceiling (1,65,1) and player-side wall (0,64,1), whose faces toward
    // (1,64,1) both face away from eye (0.5,65.62,0.5) — matching 0145 #117/#118.
    const body = createCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      heldItem: { name: "iron_pickaxe", count: 1 },
      slots: [
        { name: "iron_pickaxe", count: 1, slot: 36 },
        { name: "cobblestone", count: 16, slot: 37 },
      ],
      blockAt: (x, y, z) => {
        if (x === 0 && z === 0 && (y === 64 || y === 65)) return "air";
        if (x >= 1 && z >= 1 && y <= 64) return "water";
        return "stone";
      },
    });
    const res = await capabilities(body).excavate({
      direction: "E",
      mode: "tunnel",
      length: 2,
      authorization: { edit: true, maxActions: 8 },
      tool: { item: "iron_pickaxe", inventorySlot: 36 },
    });
    assert.equal(res.status, "partial", res.summary);
    assert.equal(res.stopReason, "exposed_fluid");
    assert.match(res.summary, /cell \(1,64,0\) can be sealed with block\.place/);
    assert.match(res.summary, /no visible support face/);
    assert.doesNotMatch(res.summary, /or replaceable water at \(1,64,1\) can be sealed/);
    assert.equal(body.calls.filter((c) => c.startsWith("place:")).length, 0);
  });

  await t.test("stairs_down does not X-ray buried water under solid stone; mines upper rock then stops at exposed_fluid", async () => {
    // Player at (0.5,64,0.5) excavating stairs_down South:
    // Step 1 column is (0,65,1) [stone], (0,64,1) [stone], (0,63,1) [water over (0,62,1) water].
    // Before digging, (0,63,1) and (0,62,1) are completely buried beneath solid stone (0,64,1).
    let walked = false;
    const body = createCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      heldItem: { name: "iron_pickaxe", count: 1 },
      slots: [
        { name: "iron_pickaxe", count: 1, slot: 36 },
        { name: "cobblestone", count: 16, slot: 37 },
      ],
      blockAt: (x, y, z) => {
        if (x === 0 && z === 0 && (y === 64 || y === 65)) return "air";
        if (x === 0 && z === 1 && (y === 63 || y === 62)) return "water";
        return "stone";
      },
    });
    body.actions.walkWaypoints = async () => {
      walked = true;
      throw new Error("must not walk into uncovered water");
    };
    body.actions.moveStep = async () => {
      walked = true;
      throw new Error("must not step into uncovered water");
    };
    const res = await capabilities(body).excavate({
      direction: "S",
      mode: "stairs_down",
      length: 2,
      authorization: { edit: true, maxActions: 12 },
      tool: { item: "iron_pickaxe", inventorySlot: 36 },
    });
    assert.equal(res.status, "partial", res.summary);
    assert.equal(res.stopReason, "exposed_fluid");
    assert.deepEqual(body.calls.filter((c) => c.startsWith("mine:")), [
      "mine:0,65,1",
      "mine:0,64,1",
    ]);
    assert.equal(walked, false);
    assert.equal(body.calls.filter((c) => c.startsWith("place:")).length, 0);
    assert.match(res.summary, /\(0,63,1\)/);
  });

  await t.test("already-exposed lava in tunnel reports liquid_in_cell without suggesting move.swim", async () => {
    const body = createCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      blockAt: (x, y, z) =>
        x === 1 && y === 64 && z === 0 ? "lava" : y <= 63 ? "stone" : "air",
    });
    const res = await capabilities(body).excavate({
      direction: "E",
      mode: "tunnel",
      length: 1,
      authorization: { edit: true },
    });
    assert.equal(res.status, "blocked");
    assert.equal(res.stopReason, "liquid_in_cell");
    assert.doesNotMatch(res.summary, /move\.swim/);
  });
});

test("pillar centers within its standing cell for a clipped ceiling corner", async (t) => {
  const cell = { x: -62, y: -33, z: 179 };
  const center = { x: -61.5, y: -33, z: 179.5 };
  const offCenter = { x: -61.3, y: -33, z: 179.5 };
  const direct = ["pillar_step"];
  const assisted = ["walk_waypoints", "pillar_step"];
  for (const scenario of [
    { name: "the live corner clip permits one level walk and one placement", actions: assisted, jumps: [center] },
    { name: "only the northwest diagonal corner clips", position: { x: -61.75, y: -33, z: 179.25 },
      cornerCell: { x: -63, y: -31, z: 178 }, speed: Math.SQRT1_2 / 2, actions: assisted, jumps: [center] },
    { name: "solid headroom in the standing cell", ceiling: "stone", actions: direct, reason: "headroom_blocked" },
    { name: "unobserved headroom in the standing cell", ceiling: null, actions: direct, reason: "headroom_unreadable" },
    { name: "already centered below an adjacent ceiling", position: center, actions: direct, jumps: [center] },
    { name: "an off-center stance below a passable adjacent sign", corner: "oak_sign", actions: direct, jumps: [offCenter] },
    { name: "no solid floor under the standing cell", floor: "air", actions: direct, reason: "support_not_solid" },
    { name: "water at the feet", feet: "water", actions: direct, reason: "headroom_blocked" },
    { name: "a torch at head height", head: "torch", actions: direct, reason: "headroom_blocked" },
    { name: "ungrounded stance", onGround: false, actions: direct, reason: "not_grounded" },
    { name: "the only authorized action is reserved for the pillar step", maxActions: 1, actions: direct, reason: "headroom_blocked" },
    { name: "failed centering leaves the original corner check in force", walkFails: true, actions: assisted, reason: "headroom_blocked" },
    { name: "cancellation during the walk stops before the jump", cancelWalk: true, actions: ["walk_waypoints"], status: "cancelled", reason: "aborted" },
    { name: "a displacement out of the cell stops before placement", displaced: true, actions: ["walk_waypoints"], status: "blocked", reason: "standing_cell_changed" },
    { name: "only the second step clips a corner", steps: 2, corner: "air", actions: ["pillar_step", ...assisted], jumps: [offCenter, { ...center, y: -32 }] },
    { name: "cancelling the second step preserves the first placement", steps: 2, corner: "air", cancelWalk: true,
      actions: ["pillar_step", "walk_waypoints"], jumps: [offCenter], placed: [cell], status: "partial", reason: "aborted" },
  ]) {
    await t.test(scenario.name, async (t) => {
      const controller = new AbortController();
      const transport = createActionTransport({
        position: scenario.position ?? offCenter,
        onGround: scenario.onGround ?? true,
        items: [{ name: "cobblestone", count: 2, slot: 36 }],
        blocks: [
          block(scenario.floor ?? "stone", { ...cell, y: -34 }),
          block(scenario.feet ?? "air", cell, { boundingBox: "empty" }),
          block(scenario.head ?? "air", { ...cell, y: -32 }, { boundingBox: "empty" }),
          ...(scenario.ceiling === null ? [] : [block(scenario.ceiling ?? "air", { ...cell, y: -31 })]),
          block("air", { ...cell, y: -30 }),
          block(scenario.corner ?? "diorite", scenario.cornerCell ?? { x: -61, y: -31, z: 179 },
            { boundingBox: scenario.corner === undefined ? "block" : "empty" }),
          block("diorite", { x: -61, y: -30, z: 179 }),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.setQuickBarSlot(0);
      bot.moveSpeed = scenario.speed ?? 0.2;
      bot.lookThrows = scenario.walkFails ?? false;
      const jumpStarts: (typeof center)[] = [];
      const setControl = bot.setControlState.bind(bot);
      bot.setControlState = (key, pressed) => {
        const changed = bot.getControlState(key) !== pressed;
        setControl(key, pressed);
        if (!changed) return;
        if (key === "forward" && pressed && scenario.cancelWalk) controller.abort();
        if (key === "forward" && !pressed && scenario.displaced) bot.setPosition(-60.5, -33, 179.5);
        if (key === "jump") {
          const position = bot.getPosition();
          if (pressed) jumpStarts.push(position);
          bot.setPosition(position.x, pressed ? position.y + 1.1 : Math.floor(position.y), position.z);
          bot.entity.onGround = !pressed;
        }
      };

      const walk = t.mock.fn(adapter.actions.walkWaypoints);
      const service = createMinecraftCapabilities({
        body: { ...adapter, actions: { ...adapter.actions, walkWaypoints: walk } },
      });
      const steps = scenario.steps ?? 1;
      const result = await service.pillar({
        item: "cobblestone",
        steps,
        authorization: { edit: true, maxActions: scenario.maxActions },
        signal: controller.signal,
      });
      assert.equal(result.status, scenario.status ?? (scenario.reason ? "rejected" : "completed"), result.summary);
      assert.equal(result.stopReason, scenario.reason ?? null, result.summary);
      assert.deepEqual(result.actions.map(action => action.actionType), scenario.actions);
      assert.deepEqual(jumpStarts, scenario.jumps ?? []);
      const placed = scenario.placed ?? (scenario.reason ? [] : [cell, { ...cell, y: -32 }].slice(0, steps));
      assert.deepEqual(result.placedCells, placed);
      assert.equal(bot.calls.filter(call => call.method === "placeBlock").length, placed.length);
      assert.equal(bot.calls.some(call => call.method === "dig"), false);
      if (placed.length > 0) {
        assert.equal(result.consumed, placed.length);
        for (const position of placed) assert.equal(bot.getBlock(position)?.name, "cobblestone");
      }
      if (scenario.actions.includes("walk_waypoints")) {
        assert.equal(walk.mock.callCount(), 1);
        const [request] = walk.mock.calls[0].arguments;
        assert.deepEqual(request.waypoints, [{ ...center, y: steps === 2 ? -32 : -33 }]);
        assert.equal(request.signal, controller.signal);
      } else {
        assert.equal(bot.calls.some(({ method, args }) =>
          method === "setControlState" && ["forward", "back", "left", "right"].includes(String(args[0])) && args[1] === true
        ), false);
      }
      if (scenario.cancelWalk) assert.equal(result.actions.at(-1)?.status, "cancelled");
    });
  }
});

test("pillar only appends solid-footing swim note when ungrounded in water, not on headroom_blocked in 1-deep water", async (t) => {
  for (const tc of [
    {
      name: "grounded in 1-deep water failing on headroom_blocked omits false footing note",
      onGround: true,
      stopReason: "headroom_blocked",
      summary: "pillar_step rejected: solid stone at (0,66,0) blocks jump headroom",
      expectFootingNote: false,
    },
    {
      name: "floating ungrounded in water failing on not_grounded includes swim note",
      onGround: false,
      stopReason: "not_grounded",
      summary: "pillar_step requires a grounded body",
      expectFootingNote: true,
    },
  ]) {
    await t.test(tc.name, async () => {
      const body = createCapabilityBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        onGround: tc.onGround,
        inWater: true,
        slots: [{ slot: 36, name: "cobblestone", count: 8 }],
      });
      body.actions.pillarStep = async () => ({
        actionId: "pillar-1",
        actionType: "pillar_step",
        status: "rejected",
        acceptedAt: 1,
        startedAt: 1,
        returnedAt: 1,
        sourceEpoch: 3,
        environmentRevision: "capability-env:3:overworld",
        worldIdentity: "ludens:world",
        worldGeneration: "generation-1",
        ownerId: "owner-1",
        dimension: "overworld",
        target: {},
        inputs: {},
        sdkOutcome: "not_invoked",
        observedOutcome: "not_observed",
        stopReason: tc.stopReason,
        expectedEffects: [],
        observedEffects: [],
        effectsKnown: true,
        attribution: "not_observed",
        beforeCaptureId: null,
        afterCaptureId: null,
        sourceEventIds: [],
        eventSequences: [],
        evidenceRefs: [],
        resourceChanges: [],
        controlState: null,
        diagnostics: [],
        summary: tc.summary,
      });
      const res = await capabilities(body).pillar({
        item: "cobblestone",
        steps: 1,
        authorization: { edit: true },
      });
      assert.equal(res.stopReason, tc.stopReason);
      assert.equal(
        res.summary.includes("block.pillar requires solid footing"),
        tc.expectFootingNote,
        res.summary
      );
    });
  }
});

test("excavate re-centers once on bounded same-Y momentum overshoot and rejects far/wrong-Y/cancelled/unknown cases (INC-051)", async (t) => {
  type Scenario = {
    name: string;
    mode: "stairs_down" | "tunnel";
    direction: "W" | "E";
    start: { x: number; y: number; z: number };
    overshootPos: { x: number; y: number; z: number };
    abortBeforeRecenter?: boolean;
    recenterOutcome?: "completed" | "cancelled" | "unknown" | "failed";
    expectedStatus: "completed" | "partial" | "cancelled" | "unknown";
    expectedStopReason: string | null;
    expectedWalkCalls: number;
  };
  const cases: readonly Scenario[] = [
    {
      name: "stairs_down W airborne coasting (5.957, 2, -244.5) re-centers once into (6, 2, -245)",
      mode: "stairs_down",
      direction: "W",
      start: { x: 7.5, y: 3, z: -244.5 },
      overshootPos: { x: 5.957265509726551, y: 2, z: -244.49976307881818 },
      recenterOutcome: "completed",
      expectedStatus: "completed",
      expectedStopReason: null,
      expectedWalkCalls: 2,
    },
    {
      name: "flat tunnel tiny boundary coasting (57.0007, 17, -229.5) re-centers once into (56, 17, -230)",
      mode: "tunnel",
      direction: "E",
      start: { x: 55.5, y: 17, z: -229.5 },
      overshootPos: { x: 57.000747112864936, y: 17, z: -229.49938145018533 },
      recenterOutcome: "completed",
      expectedStatus: "completed",
      expectedStopReason: null,
      expectedWalkCalls: 2,
    },
    {
      name: "wrong-Y drop does not re-center and reports advance_off_target",
      mode: "stairs_down",
      direction: "W",
      start: { x: 7.5, y: 3, z: -244.5 },
      overshootPos: { x: 5.95, y: 0, z: -244.5 },
      expectedStatus: "partial",
      expectedStopReason: "advance_off_target",
      expectedWalkCalls: 1,
    },
    {
      name: "far horizontal displacement (> 0.90m from center) does not re-center",
      mode: "tunnel",
      direction: "E",
      start: { x: 55.5, y: 17, z: -229.5 },
      overshootPos: { x: 57.6, y: 17, z: -229.5 },
      expectedStatus: "partial",
      expectedStopReason: "advance_off_target",
      expectedWalkCalls: 1,
    },
    {
      name: "abort before re-center stops without dispatching a second walk",
      mode: "stairs_down",
      direction: "W",
      start: { x: 7.5, y: 3, z: -244.5 },
      overshootPos: { x: 5.957, y: 2, z: -244.5 },
      abortBeforeRecenter: true,
      expectedStatus: "cancelled",
      expectedStopReason: "aborted",
      expectedWalkCalls: 1,
    },
    {
      name: "cancellation during re-center returns cancelled",
      mode: "stairs_down",
      direction: "W",
      start: { x: 7.5, y: 3, z: -244.5 },
      overshootPos: { x: 5.957, y: 2, z: -244.5 },
      recenterOutcome: "cancelled",
      expectedStatus: "cancelled",
      expectedStopReason: "aborted",
      expectedWalkCalls: 2,
    },
    {
      name: "unconfirmed unknown re-center receipt returns unknown without claiming completion",
      mode: "stairs_down",
      direction: "W",
      start: { x: 7.5, y: 3, z: -244.5 },
      overshootPos: { x: 5.957, y: 2, z: -244.5 },
      recenterOutcome: "unknown",
      expectedStatus: "unknown",
      expectedStopReason: "unknown_boundary",
      expectedWalkCalls: 2,
    },
    {
      name: "failed re-center leaving body outside cell reports advance_off_target",
      mode: "stairs_down",
      direction: "W",
      start: { x: 7.5, y: 3, z: -244.5 },
      overshootPos: { x: 5.957, y: 2, z: -244.5 },
      recenterOutcome: "failed",
      expectedStatus: "partial",
      expectedStopReason: "advance_off_target",
      expectedWalkCalls: 2,
    },
  ];

  for (const tc of cases) {
    await t.test(tc.name, async () => {
      const controller = new AbortController();
      const targetCell =
        tc.mode === "stairs_down"
          ? { x: 6, y: 2, z: -245 }
          : { x: 56, y: 17, z: -230 };
      const body = createCapabilityBody({
        position: tc.start,
        heldItem: { name: "iron_pickaxe", count: 1 },
        blockAt: (x, y, z) => {
          if (x === targetCell.x && z === targetCell.z && y === targetCell.y - 1) return "stone";
          if (x === Math.floor(tc.start.x) && z === Math.floor(tc.start.z) && y === tc.start.y - 1) return "stone";
          return "air";
        },
      });
      const walkRequests: Array<Parameters<NonNullable<typeof body.actions.walkWaypoints>>[0]> = [];
      body.actions.walkWaypoints = async (req) => {
        walkRequests.push(req);
        const receipt = await body.actions.look({ yaw: 0, pitch: 0 });
        if (walkRequests.length === 1) {
          body.setPosition(tc.overshootPos);
          if (tc.abortBeforeRecenter) controller.abort();
          return { ...receipt, actionType: "walk_waypoints", status: "completed", stopReason: null };
        }
        assert.equal(req.allowStepDown, undefined);
        assert.equal(req.allowStepUp, undefined);
        assert.equal(req.maxDurationMs, 1_500);
        assert.deepEqual(req.waypoints, [
          { x: targetCell.x + 0.5, y: tc.overshootPos.y, z: targetCell.z + 0.5 },
        ]);
        if (tc.recenterOutcome === "cancelled") {
          controller.abort();
          return { ...receipt, actionType: "walk_waypoints", status: "cancelled", stopReason: "aborted" };
        }
        if (tc.recenterOutcome === "unknown") {
          return {
            ...receipt,
            actionType: "walk_waypoints",
            status: "unknown",
            effectsKnown: false,
            stopReason: "unknown_boundary",
            summary: "walk_waypoints unconfirmed",
          };
        }
        if (tc.recenterOutcome === "failed") {
          return { ...receipt, actionType: "walk_waypoints", status: "failed", stopReason: "blocked" };
        }
        body.setPosition({ x: targetCell.x + 0.5, y: targetCell.y, z: targetCell.z + 0.5 });
        return { ...receipt, actionType: "walk_waypoints", status: "completed", stopReason: null };
      };

      const res = await capabilities(body).excavate({
        direction: tc.direction,
        mode: tc.mode,
        length: 1,
        authorization: { edit: true, maxActions: 8 },
        signal: controller.signal,
      });
      assert.equal(res.status, tc.expectedStatus, res.summary);
      assert.equal(res.stopReason, tc.expectedStopReason, res.summary);
      assert.equal(walkRequests.length, tc.expectedWalkCalls);
      if (tc.expectedStatus === "completed") {
        assert.deepEqual(body.state.position, {
          x: targetCell.x + 0.5,
          y: targetCell.y,
          z: targetCell.z + 0.5,
        });
      }
    });
  }
});

test("INC-057: traversePortal settles delayed exit chunks after dimension flip and reports factual already-inside hint", async (t) => {
  const cases = [
    {
      label: "exit chunk loads 400ms after dimension change completes instead of premature exit_not_measured",
      mode: "delayed_chunk_loads" as const,
      maxWaitMs: 3_000,
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
      expectSupportBlock: "obsidian",
      expectSummaryMatch: /portal transition confirmed overworld -> the_nether; exit measured/,
    },
    {
      label: "exit chunk stays unloaded past settle window reports partial exit_not_measured",
      mode: "chunk_never_loads" as const,
      maxWaitMs: 1_000,
      expectStatus: "partial" as const,
      expectStopReason: "exit_not_measured",
      expectSupportBlock: null,
      expectSummaryMatch: /the dimension changed but the new feet\/support could not be read back/,
    },
    {
      label: "abort during post-transition exit settle returns cancelled without claiming completion",
      mode: "abort_during_settle" as const,
      maxWaitMs: 3_000,
      expectStatus: "cancelled" as const,
      expectStopReason: "aborted",
      expectSupportBlock: null,
      expectSummaryMatch: /cancelled/i,
    },
    {
      label: "world scope change during post-transition exit settle returns unknown scope_changed",
      mode: "scope_change_during_settle" as const,
      maxWaitMs: 3_000,
      expectStatus: "unknown" as const,
      expectStopReason: "scope_changed",
      expectSupportBlock: null,
      expectSummaryMatch: /world or owner changed/,
    },
    {
      label: "body already inside portal with no transition appends factual re-entry hint without auto-stepping out",
      mode: "already_inside_no_transition" as const,
      maxWaitMs: 1_000,
      expectStatus: "partial" as const,
      expectStopReason: "transition_not_observed",
      expectSupportBlock: "obsidian",
      expectSummaryMatch: /already inside the portal/,
    },
  ];
  for (const row of cases) {
    await t.test(row.label, async () => {
      let exitChunksLoaded = false;
      const controller = new AbortController();
      const startInPortal = row.mode === "already_inside_no_transition";
      const body = createCapabilityBody({
        position: startInPortal ? { x: 1.5, y: 64, z: 0.5 } : { x: 0.5, y: 64, z: 0.5 },
        blockAt: (x, y, z) => {
          if (row.mode !== "already_inside_no_transition" && body.state.dimension === "the_nether") {
            if (!exitChunksLoaded) return null;
            return y <= 63 ? "obsidian" : y === 64 && x === 1 && z === 0 ? "nether_portal" : "air";
          }
          return y <= 63 ? "obsidian" : y === 64 && x === 1 && z === 0 ? "nether_portal" : "air";
        },
        press: (_keys, _duration, state) => {
          state.position = { x: 1.5, y: 64, z: 0.5 };
          setTimeout(() => {
            state.dimension = "the_nether";
            state.epoch = 8;
            if (row.mode === "delayed_chunk_loads") {
              setTimeout(() => { exitChunksLoaded = true; }, 400);
            } else if (row.mode === "abort_during_settle") {
              setTimeout(() => controller.abort(), 300);
            } else if (row.mode === "scope_change_during_settle") {
              setTimeout(() => { state.worldIdentity = "minecraft:other-world"; }, 300);
            }
          }, 50);
        },
      });
      const res = await capabilities(body).traversePortal({
        entrance: { x: 1, y: 64, z: 0 },
        expectedBlock: "nether_portal",
        maxWaitMs: row.maxWaitMs,
        signal: controller.signal,
      });
      assert.equal(res.status, row.expectStatus, `${row.label}: ${res.summary}`);
      assert.equal(res.stopReason, row.expectStopReason, `${row.label}: ${res.summary}`);
      assert.equal(res.supportBlock, row.expectSupportBlock, `${row.label}: ${res.summary}`);
      assert.match(res.summary, row.expectSummaryMatch);
      if (startInPortal) {
        assert.equal(res.actions.length, 0, "must not auto-step out of portal");
      }
    });
  }
});

test("INC-058: traversePortal steps up onto a 1-block portal sill when close and reports factual geometry on portal_entry_not_reached", async (t) => {
  const cases = [
    {
      label: "1-block lower within 2.2m horizontally jumps onto portal sill and completes traversal",
      startPos: { x: 0.5, y: 63, z: 0.5 },
      entrance: { x: 1, y: 64, z: 0 },
      expectJumpCalled: true,
      expectFirstJump: true,
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
      expectSummaryMatch: /portal transition confirmed overworld -> the_nether; exit measured/,
    },
    {
      label: "1-block lower at 2.8m horizontally walks closer first, then jumps onto sill once <= 2.2m",
      startPos: { x: -1.3, y: 63, z: 0.5 },
      entrance: { x: 1, y: 64, z: 0 },
      expectJumpCalled: true,
      expectFirstJump: false,
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
      expectSummaryMatch: /portal transition confirmed overworld -> the_nether; exit measured/,
    },
    {
      label: "negative: same-level portal entry never presses jump",
      startPos: { x: 0.5, y: 64, z: 0.5 },
      entrance: { x: 1, y: 64, z: 0 },
      expectJumpCalled: false,
      expectFirstJump: false,
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
      expectSummaryMatch: /portal transition confirmed overworld -> the_nether; exit measured/,
    },
    {
      label: "negative: portal 2 blocks higher never jumps blindly and reports factual position/dy/horiz",
      startPos: { x: 0.5, y: 62, z: 0.5 },
      entrance: { x: 1, y: 64, z: 0 },
      expectJumpCalled: false,
      expectFirstJump: false,
      expectStatus: "blocked" as const,
      expectStopReason: "portal_entry_not_reached",
      expectSummaryMatch: /\(1,64,0\).*dy=\+2\.00.*exceeds single-block step-up/,
    },
    {
      label: "negative: blocked same-level entry includes factual position, entrance, dy and horiz in summary",
      startPos: { x: 0.5, y: 64, z: 0.5 },
      entrance: { x: 1, y: 64, z: 0 },
      blockEntry: true,
      expectJumpCalled: false,
      expectFirstJump: false,
      expectStatus: "blocked" as const,
      expectStopReason: "portal_entry_not_reached",
      expectSummaryMatch: /\(1,64,0\).*position=\(0\.50,64\.00,0\.50\).*dy=0\.00.*horiz=1\.00/,
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async () => {
      const pressedKeys: Array<Record<string, boolean>> = [];
      const body = createCapabilityBody({
        position: { ...row.startPos },
        blockAt: (x, y, z) =>
          y <= 62
            ? "stone"
            : x === row.entrance.x && z === row.entrance.z && y === row.entrance.y - 1
              ? "obsidian"
              : x === row.entrance.x && z === row.entrance.z && y === row.entrance.y
                ? "nether_portal"
                : "air",
        press: (keys, _duration, state) => {
          pressedKeys.push({ ...keys });
          if ("blockEntry" in row && row.blockEntry) return;
          const dy = row.entrance.y - state.position.y;
          if (dy > 0.5 && dy <= 1.25) {
            if (keys.jump) {
              state.position = { x: row.entrance.x + 0.5, y: row.entrance.y, z: row.entrance.z + 0.5 };
              setTimeout(() => {
                state.dimension = "the_nether";
                state.epoch = 8;
              }, 30);
            } else if (state.position.x < row.entrance.x - 0.5) {
              // Walk closer along +X until hitting the 1-block obsidian sill at x = entrance.x - 0.5.
              state.position = {
                x: Math.min(row.entrance.x - 0.5, state.position.x + 1.0),
                y: state.position.y,
                z: state.position.z,
              };
            }
          } else if (Math.abs(dy) <= 0.5) {
            state.position = { x: row.entrance.x + 0.5, y: row.entrance.y, z: row.entrance.z + 0.5 };
            setTimeout(() => {
              state.dimension = "the_nether";
              state.epoch = 8;
            }, 30);
          }
        },
      });
      const res = await capabilities(body).traversePortal({
        entrance: row.entrance,
        expectedBlock: "nether_portal",
        maxWaitMs: 3_000,
      });
      assert.equal(res.status, row.expectStatus, `${row.label}: ${res.summary}`);
      assert.equal(res.stopReason, row.expectStopReason, `${row.label}: ${res.summary}`);
      assert.match(res.summary, row.expectSummaryMatch);
      const anyJump = pressedKeys.some((k) => k.jump === true);
      assert.equal(anyJump, row.expectJumpCalled, `${row.label}: pressedKeys=${JSON.stringify(pressedKeys)}`);
      if (pressedKeys.length > 0) {
        assert.equal(Boolean(pressedKeys[0]?.jump), row.expectFirstJump, `${row.label}: first press=${JSON.stringify(pressedKeys[0])}`);
      }
    });
  }
});

test("INC-076: activatePortal derives interior click face, blocks non-adjacent nether frame, and reports post-ignition facts", async (t) => {
  const cases = [
    {
      label: "bottom sill obsidian passes face=up",
      frame: { x: 1, y: 63, z: 0 },
      portalCell: { x: 1, y: 64, z: 0 },
      extraObsidian: null as { x: number; y: number; z: number } | null,
      useOutcome: "completed" as const,
      afterBlock: "nether_portal",
      expectStatus: "completed",
      expectStopReason: null as string | null,
      expectFace: "up" as string | undefined,
      expectUsed: true,
      expectSummaryMatch: /active portal block/,
    },
    {
      label: "side pillar obsidian passes face=south",
      frame: { x: 1, y: 64, z: -1 },
      portalCell: { x: 1, y: 64, z: 0 },
      extraObsidian: null,
      useOutcome: "completed" as const,
      afterBlock: "nether_portal",
      expectStatus: "completed",
      expectStopReason: null,
      expectFace: "south",
      expectUsed: true,
      expectSummaryMatch: /active portal block/,
    },
    {
      label: "top lintel obsidian passes face=down",
      frame: { x: 1, y: 65, z: 0 },
      portalCell: { x: 1, y: 64, z: 0 },
      extraObsidian: null,
      useOutcome: "completed" as const,
      afterBlock: "nether_portal",
      expectStatus: "completed",
      expectStopReason: null,
      expectFace: "down",
      expectUsed: true,
      expectSummaryMatch: /active portal block/,
    },
    {
      label: "non-adjacent obsidian frame blocks before spending flint_and_steel",
      frame: { x: 2, y: 63, z: 0 },
      portalCell: { x: 1, y: 64, z: 0 },
      extraObsidian: { x: 1, y: 63, z: 0 },
      useOutcome: "completed" as const,
      afterBlock: "air",
      expectStatus: "blocked",
      expectStopReason: "frame_not_adjacent",
      expectFace: undefined,
      expectUsed: false,
      expectSummaryMatch: /not face-adjacent/,
    },
    {
      label: "fire readback reports incomplete obsidian frame guidance",
      frame: { x: 1, y: 63, z: 0 },
      portalCell: { x: 1, y: 64, z: 0 },
      extraObsidian: null,
      useOutcome: "unknown" as const,
      afterBlock: "fire",
      expectStatus: "unknown",
      expectStopReason: "activation_unknown",
      expectFace: "up",
      expectUsed: true,
      expectSummaryMatch: /portalAfter=fire.*closed rectangle.*2x3/i,
    },
    {
      label: "air readback reports face and coordinates instead of bare unknown",
      frame: { x: 1, y: 63, z: 0 },
      portalCell: { x: 1, y: 64, z: 0 },
      extraObsidian: null,
      useOutcome: "unknown" as const,
      afterBlock: "air",
      expectStatus: "unknown",
      expectStopReason: "activation_unknown",
      expectFace: "up",
      expectUsed: true,
      expectSummaryMatch: /face=up.*portalAfter=air/,
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async () => {
      const capturedTargets: unknown[] = [];
      const baseBody = createCapabilityBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        slots: [{ slot: 36, name: "flint_and_steel", count: 1 }],
        blockAt: (x, y, z) => {
          if (x === row.frame.x && y === row.frame.y && z === row.frame.z) return "obsidian";
          if (
            row.extraObsidian !== null &&
            x === row.extraObsidian.x &&
            y === row.extraObsidian.y &&
            z === row.extraObsidian.z
          ) {
            return "obsidian";
          }
          return y <= 63 ? "stone" : "air";
        },
        use: () => {
          baseBody.setBlock(row.portalCell, row.afterBlock);
          return row.useOutcome;
        },
      });
      const wrappedBody: CapabilityBody = {
        ...baseBody,
        actions: {
          ...baseBody.actions,
          useItem: async (req) => {
            capturedTargets.push(req.target);
            return baseBody.actions.useItem(req);
          },
        },
      };
      const result = await capabilities(wrappedBody).activatePortal({
        frame: row.frame,
        expectedFrameBlock: "obsidian",
        portalCell: row.portalCell,
        expectedPortal: "nether_portal",
        item: "flint_and_steel",
        inventorySlot: 36,
      });
      assert.equal(result.status, row.expectStatus, `${row.label}: ${result.summary}`);
      assert.equal(result.stopReason, row.expectStopReason, `${row.label}: ${result.summary}`);
      assert.match(result.summary, row.expectSummaryMatch, `${row.label}: ${result.summary}`);
      assert.equal(capturedTargets.length > 0, row.expectUsed, `${row.label}: useItem called`);
      if (row.expectUsed) {
        const target = capturedTargets[0] as { kind: string; face?: string };
        assert.equal(target.face, row.expectFace, `${row.label}: target=${JSON.stringify(target)}`);
      }
    });
  }
});

test("INC-076: executeUseItem forwards explicit target.face to bot.activateBlock and rejects invalid face", async (t) => {
  const observedDirections: Array<{ x: number; y: number; z: number } | undefined> = [];
  const transport = createActionTransport({
    position: { x: 0.5, y: 64, z: 0.5 },
    items: [{ slot: 36, name: "flint_and_steel", count: 1 }],
    blocks: [block("obsidian", { x: 1, y: 64, z: -1 })],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  (bot as { activateBlock?: (b: unknown, dir?: { x: number; y: number; z: number }) => Promise<void> }).activateBlock = async (
    _b,
    dir
  ) => {
    observedDirections.push(dir ? { x: dir.x, y: dir.y, z: dir.z } : undefined);
  };

  await adapter.actions.useItem({
    item: "flint_and_steel",
    inventorySlot: 36,
    target: {
      kind: "block",
      position: { x: 1, y: 64, z: -1 },
      expectedBlock: "obsidian",
      face: "south",
    },
  });
  assert.deepEqual(observedDirections[0], { x: 0, y: 0, z: 1 });

  const bad = await adapter.actions.useItem({
    item: "flint_and_steel",
    inventorySlot: 36,
    target: {
      kind: "block",
      position: { x: 1, y: 64, z: -1 },
      expectedBlock: "obsidian",
      face: "diagonal" as never,
    },
  });
  assert.equal(bad.status, "rejected");
  assert.equal(bad.stopReason, "invalid_input");
});




test("excavate executes step>=2 headings toward ascending terrain and reports objective localProfile on completion", async (t) => {
  const floorAt = (z: number): number => {
    if (z === -1) return 62;
    if (z === -2) return 61;
    if (z === -3 || z === -4 || z === -5) return 60;
    return 63;
  };
  const blocks = (x: number, y: number, z: number): string => {
    if (x !== 0) return "stone";
    const floor = floorAt(z);
    if (y <= floor) return "stone";
    return y <= floor + 3 ? "air" : "stone";
  };
  const cases = [
    {
      name: "stairs_down at step 2 completes caller heading without stair_undercut refusal",
      mode: "stairs_down" as const,
      position: { x: 0.5, y: 61, z: -4.5 },
    },
    {
      name: "tunnel at step 2 completes caller heading, attaches localProfile, and reports undercut_notice",
      mode: "tunnel" as const,
      position: { x: 0.5, y: 61, z: -3.5 },
      expectUndercutNotice: true,
    },
    {
      name: "tunnel into plain solid rock wall does not emit undercut_notice",
      mode: "tunnel" as const,
      position: { x: 0.5, y: 61, z: -3.5 },
      plainWall: true,
      expectUndercutNotice: false,
    },
  ] as const;
  for (const tc of cases) {
    await t.test(tc.name, async () => {
      const body = createCapabilityBody({
        position: { ...tc.position },
        heldItem: { name: "iron_pickaxe", count: 1 },
        slots: [{ name: "iron_pickaxe", count: 1, slot: 36 }],
        blockAt: "plainWall" in tc && tc.plainWall
          ? (x, y, z) => (x === 0 && z === -4 && (y === 61 || y === 62) ? "air" : "stone")
          : blocks,
      });
      const movementReceipt = await body.actions.look({ yaw: 0, pitch: 0 });
      body.actions.walkWaypoints = async ({ waypoints }) => {
        for (const point of waypoints) body.setPosition(point);
        return { ...movementReceipt, actionType: "walk_waypoints" };
      };
      const result = await capabilities(body).excavate({
        direction: "S",
        mode: tc.mode,
        length: 2,
        authorization: { edit: true, maxActions: 12 },
        tool: { item: "iron_pickaxe", inventorySlot: 36 },
      });
      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.stopReason, null, result.summary);
      assert.ok(result.localProfile !== undefined, result.summary);
      assert.ok(result.summary.includes("localProfile:"), result.summary);
      if ("expectUndercutNotice" in tc) {
        assert.equal(
          result.summary.includes("undercut_notice:"),
          tc.expectUndercutNotice,
          result.summary
        );
      }
    });
  }
});

test("excavate reports objective four-direction localProfile when missing support stops it", async () => {
  // Player at (0,64,0) tunnels west into a drop. Behind (east) is a return
  // stair; north/south are solid walls.
  const blocks = (x: number, y: number, z: number): string => {
    if (x === -1) return "air"; // observed drop ahead
    if (x === 0 && Math.abs(z) === 1) return y >= 64 && y <= 65 ? "stone" : "air";
    if (x === 1) return y === 64 ? "stone" : "air"; // return riser
    if (x === 2) return y === 65 ? "stone" : "air"; // next tread
    if (x === 0) return y === 63 ? "stone" : "air"; // standing floor
    return "stone";
  };
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    heldItem: { name: "iron_pickaxe", count: 1 },
    slots: [{ name: "iron_pickaxe", count: 1, slot: 36 }],
    blockAt: blocks,
  });
  const result = await capabilities(body).excavate({
    direction: "W",
    mode: "tunnel",
    length: 2,
    authorization: { edit: true, maxActions: 8 },
    tool: { item: "iron_pickaxe", inventorySlot: 36 },
  });
  assert.equal(result.stopReason, "support_missing", result.summary);
  assert.deepEqual(result.localProfile, {
    origin: { x: 0, y: 64, z: 0 },
    ahead: { direction: "W", classification: "drop_or_cavern" },
    behind: { direction: "E", classification: "ascending_stair" },
    left: { direction: "S", classification: "solid" },
    right: { direction: "N", classification: "solid" },
  });
  assert.ok(
    result.summary.includes(
      "localProfile: ahead=W(drop_or_cavern), behind=E(ascending_stair), left=S(solid), right=N(solid)"
    ),
    result.summary
  );
});

test("excavate classifies descending_stair behind stairs_up, front-loads undercut/sealed notices before exposed, and reports pillar headroom context", async (t) => {
  await t.test("stairs_up stopped mid-flight reports behind=descending_stair instead of drop_or_cavern", async () => {
    // Player at (0,55,2) after climbing stairs_up S from (0,53,0) -> (0,54,1) -> (0,55,2),
    // with gravel ahead at (0,56,3) stopping the next S step.
    const body = createCapabilityBody({
      position: { x: 0.5, y: 55, z: 2.5 },
      heldItem: { name: "stone_pickaxe", count: 1 },
      slots: [{ name: "stone_pickaxe", count: 1, slot: 36 }],
      blockAt: (x, y, z) => {
        if (x !== 0) return "stone";
        if (z === 2) return y >= 55 && y <= 57 ? "air" : "stone";
        if (z === 1) return y >= 54 && y <= 56 ? "air" : "stone";
        if (z === 0) return y >= 53 && y <= 55 ? "air" : "stone";
        if (z === 3 && y === 56) return "gravel";
        return "stone";
      },
    });
    const result = await capabilities(body).excavate({
      direction: "S",
      mode: "stairs_up",
      length: 4,
      authorization: { edit: true, maxActions: 24 },
      tool: { item: "stone_pickaxe", inventorySlot: 36 },
    });
    assert.equal(result.stopReason, "gravity_block", result.summary);
    assert.equal(result.localProfile?.behind.direction, "N", result.summary);
    assert.equal(result.localProfile?.behind.classification, "descending_stair", result.summary);
    assert.match(result.summary, /behind=N\(descending_stair\)/, result.summary);
  });

  await t.test("stairs_up with floorBlock reversing over a descending staircase honors heading and front-loads sealed_passage_notice", async () => {
    const world = new Map<string, string>();
    const defaultBlock = (x: number, y: number, z: number): string => {
      if (x !== 0) return "stone";
      if (z === 2) return y >= 55 && y <= 57 ? "air" : "stone";
      if (z === 1) return y >= 54 && y <= 56 ? "air" : "stone";
      if (z === 0) return y >= 53 && y <= 55 ? "air" : "stone";
      if (z === 1 && y === 58) return "iron_ore";
      return "stone";
    };
    const body = createCapabilityBody({
      position: { x: 0.5, y: 55, z: 2.5 },
      heldItem: { name: "iron_pickaxe", count: 1 },
      slots: [
        { name: "iron_pickaxe", count: 1, slot: 36 },
        { name: "cobblestone", count: 16, slot: 37 },
      ],
      blockAt: (x, y, z) => world.get(`${x},${y},${z}`) ?? defaultBlock(x, y, z),
    });
    const origMine = body.actions.mineCell;
    body.actions.mineCell = async (req) => {
      const receipt = await origMine(req);
      if (receipt.status === "completed") {
        world.set(`${req.position.x},${req.position.y},${req.position.z}`, "air");
      }
      return receipt;
    };
    const origPlace = body.actions.placeCell;
    body.actions.placeCell = async (req) => {
      const receipt = await origPlace(req);
      if (receipt.status === "completed") {
        world.set(`${req.position.x},${req.position.y},${req.position.z}`, req.item);
      }
      return receipt;
    };
    const movementReceipt = await body.actions.look({ yaw: 0, pitch: 0 });
    body.actions.walkWaypoints = async ({ waypoints }) => {
      for (const wp of waypoints) body.setPosition(wp);
      return { ...movementReceipt, actionType: "walk_waypoints" };
    };
    const result = await capabilities(body).excavate({
      direction: "N",
      mode: "stairs_up",
      length: 1,
      floorBlock: { item: "cobblestone", inventorySlot: 37 },
      authorization: { edit: true, maxActions: 12 },
      tool: { item: "iron_pickaxe", inventorySlot: 36 },
    });
    assert.equal(result.status, "completed", result.summary);
    assert.match(result.summary, /sealed_passage_notice: placed floor support at \(0,55,1\) above an open descending staircase/, result.summary);
    const sealedIdx = result.summary.indexOf("sealed_passage_notice:");
    const profileIdx = result.summary.indexOf("localProfile:");
    assert.ok(sealedIdx > 0 && sealedIdx < profileIdx, `sealed_passage_notice must precede localProfile: ${result.summary}`);
  });

  await t.test("undercut_notice precedes exposed=[...] and localProfile so summary truncation cannot drop it", async () => {
    const body = createCapabilityBody({
      position: { x: 0.5, y: 61, z: -3.5 },
      heldItem: { name: "iron_pickaxe", count: 1 },
      slots: [{ name: "iron_pickaxe", count: 1, slot: 36 }],
      blockAt: (x, y, z) => {
        if (x === 1 && y === 61 && z === -2) return "copper_ore";
        if (x !== 0) return "stone";
        const floor = z === -1 ? 62 : z === -2 ? 61 : z <= -3 ? 60 : 63;
        if (y <= floor) return "stone";
        return y <= floor + 3 ? "air" : "stone";
      },
    });
    const movementReceipt = await body.actions.look({ yaw: 0, pitch: 0 });
    body.actions.walkWaypoints = async ({ waypoints }) => {
      for (const wp of waypoints) body.setPosition(wp);
      return { ...movementReceipt, actionType: "walk_waypoints" };
    };
    const result = await capabilities(body).excavate({
      direction: "S",
      mode: "tunnel",
      length: 2,
      authorization: { edit: true, maxActions: 12 },
      tool: { item: "iron_pickaxe", inventorySlot: 36 },
    });
    assert.equal(result.status, "completed", result.summary);
    const undercutIdx = result.summary.indexOf("undercut_notice:");
    const profileIdx = result.summary.indexOf("localProfile:");
    assert.ok(undercutIdx > 0 && undercutIdx < profileIdx, `undercut_notice must precede localProfile: ${result.summary}`);
    const exposedIdx = result.summary.indexOf("exposed=[");
    if (exposedIdx >= 0) {
      assert.ok(undercutIdx < exposedIdx, `undercut_notice must precede exposed=[...]: ${result.summary}`);
    }
  });

  await t.test("pillar headroom_blocked reports overhead solid thickness and neutral 4-way localProfile without urging blind ceiling mining", async (t) => {
    for (const tc of [
      {
        name: "continuous solid rock overhead reports overhead_solid>=4 and descending_stair in localProfile",
        overheadAirAt: null as number | null,
        expectOverhead: /overhead_solid>=4 blocks above \(0,55,2\)/,
      },
      {
        name: "1-block ceiling with air above omits overhead_solid>= and still includes localProfile",
        overheadAirAt: 58,
        expectOverhead: null,
      },
    ]) {
      await t.test(tc.name, async () => {
        const body = createCapabilityBody({
          position: { x: 0.5, y: 55, z: 2.5 },
          slots: [{ slot: 36, name: "cobblestone", count: 8 }],
          blockAt: (x, y, z) => {
            if (x === 0 && z === 2 && tc.overheadAirAt !== null && y >= tc.overheadAirAt) return "air";
            if (x !== 0) return "stone";
            if (z === 2) return y === 55 || y === 56 ? "air" : "stone";
            if (z === 1) return y >= 54 && y <= 56 ? "air" : "stone";
            if (z === 0) return y >= 53 && y <= 55 ? "air" : "stone";
            return "stone";
          },
        });
        body.actions.pillarStep = async () => ({
          actionId: "pillar-headroom",
          actionType: "pillar_step",
          status: "rejected",
          acceptedAt: 1,
          startedAt: 1,
          returnedAt: 1,
          sourceEpoch: 3,
          environmentRevision: "capability-env:3:overworld",
          worldIdentity: "ludens:world",
          worldGeneration: "generation-1",
          ownerId: "owner-1",
          dimension: "overworld",
          target: {},
          inputs: {},
          sdkOutcome: "not_invoked",
          observedOutcome: "not_observed",
          expectedEffects: [],
          observedEffects: [],
          effectsKnown: true,
          attribution: "not_observed",
          beforeCaptureId: null,
          afterCaptureId: null,
          sourceEventIds: [],
          eventSequences: [],
          evidenceRefs: [],
          resourceChanges: [],
          controlState: null,
          diagnostics: [],
          stopReason: "headroom_blocked",
          summary: "headroom cell (0,57,2) is blocked by stone (block.pillar requires air at y+2)",
        });
        const res = await capabilities(body).pillar({
          item: "cobblestone",
          inventorySlot: 36,
          steps: 2,
          authorization: { edit: true, maxActions: 4 },
        });
        assert.equal(res.stopReason, "headroom_blocked", res.summary);
        assert.doesNotMatch(res.summary, /mine it before pillaring up/i, res.summary);
        assert.match(res.summary, /localProfile: N\(descending_stair\), E\(solid\), S\(solid\), W\(solid\)/, res.summary);
        if (tc.expectOverhead !== null) {
          assert.match(res.summary, tc.expectOverhead, res.summary);
        } else {
          assert.doesNotMatch(res.summary, /overhead_solid/, res.summary);
        }
      });
    }
  });
});

test("excavate protects suspended elevated walkways over open drops and classifies them in localProfile", async (t) => {
  const suspendedBridgeWorld = (x: number, y: number, z: number): string => {
    if (x === -7 && z === -72) return y <= 34 ? "cobblestone" : "air";
    if (x === -7 && z <= -73 && z >= -80) {
      if (y === 35) return "cobblestone";
      if (y === 31) return "lava";
      return y < 31 ? "netherrack" : "cave_air";
    }
    if (y <= 31) return "lava";
    return "cave_air";
  };
  const rockThenBridgeWorld = (x: number, y: number, z: number): string => {
    if (x === -7 && z === -73) return y <= 37 ? "netherrack" : "air";
    return suspendedBridgeWorld(x, y, z);
  };
  const groundedWalkwayWorld = (x: number, y: number, z: number): string => {
    if (y <= 63) return "stone";
    if (x === 0 && z <= -1 && z >= -3 && y === 64) return "cobblestone";
    return "air";
  };
  const solidWallWithShallowGapWorld = (x: number, y: number, z: number): string => {
    if (x === -7 && z === -72) return y <= 34 ? "netherrack" : "air";
    if (x === -7 && z === -73) {
      if (y === 34) return "cave_air";
      if (y === 33) return "netherrack";
      return y <= 37 ? "netherrack" : "air";
    }
    return y <= 37 ? "netherrack" : "air";
  };

  const cases = [
    {
      name: "tunnel without floorBlock at suspended bridge reports drop and walkway without suggesting floorBlock",
      position: { x: -6.5, y: 35, z: -71.5 },
      blockAt: suspendedBridgeWorld,
      floorBlock: undefined,
      length: 6,
      expectedStatus: "blocked" as const,
      expectedStop: "support_missing",
      expectedSteps: 0,
      expectedMined: 0,
      expectedPlaced: 0,
      expectedAhead: "elevated_walkway",
      expectMatch: [/drop=3 to lava at \(-7,31,-73\)/, /elevated walkway/i, /ahead=N\(elevated_walkway\)/],
      expectNoMatch: [/pass floorBlock|block\.place/i],
    },
    {
      name: "tunnel with floorBlock at suspended bridge stops before dismantling any bridge block",
      position: { x: -6.5, y: 35, z: -71.5 },
      blockAt: suspendedBridgeWorld,
      floorBlock: { item: "cobblestone" },
      length: 10,
      expectedStatus: "blocked" as const,
      expectedStop: "open_cavern_ahead",
      expectedSteps: 0,
      expectedMined: 0,
      expectedPlaced: 0,
      expectedAhead: "elevated_walkway",
      expectMatch: [/drop=3 to lava at \(-7,31,-73\)/, /elevated walkway/i, /ahead=N\(elevated_walkway\)/],
      expectNoMatch: [/undercut_notice:/],
    },
    {
      name: "tunnel mining solid rock then reaching suspended bridge stops partial without dismantling bridge",
      position: { x: -6.5, y: 35, z: -71.5 },
      blockAt: rockThenBridgeWorld,
      floorBlock: { item: "cobblestone" },
      length: 6,
      expectedStatus: "partial" as const,
      expectedStop: "open_cavern_ahead",
      expectedSteps: 1,
      expectedMined: 2,
      expectedPlaced: 0,
      expectedAhead: "elevated_walkway",
      expectMatch: [/drop=3 to lava at \(-7,31,-74\)/, /elevated walkway/i, /ahead=N\(elevated_walkway\)/],
      expectNoMatch: [],
      intactCell: { x: -7, y: 35, z: -74 },
    },
    {
      name: "tunnel on solid ground mining a horizontal elevated walkway completes and emits undercut_notice",
      position: { x: 0.5, y: 64, z: 0.5 },
      blockAt: groundedWalkwayWorld,
      floorBlock: undefined,
      length: 1,
      expectedStatus: "completed" as const,
      expectedStop: null,
      expectedSteps: 1,
      expectedMined: 1,
      expectedPlaced: 0,
      expectedAhead: "solid",
      expectMatch: [/undercut_notice:/, /elevated walkway/i],
      expectNoMatch: [],
    },
    {
      name: "negative: normal solid rock wall over 1-block gap still completes with floorBlock",
      position: { x: -6.5, y: 35, z: -71.5 },
      blockAt: solidWallWithShallowGapWorld,
      floorBlock: { item: "cobblestone" },
      length: 1,
      expectedStatus: "completed" as const,
      expectedStop: null,
      expectedSteps: 1,
      expectedMined: 2,
      expectedPlaced: 1,
      expectedAhead: "solid",
      expectMatch: [/ahead=N\(solid\)/],
      expectNoMatch: [/undercut_notice:|elevated walkway/i],
    },
  ] as const;

  for (const tc of cases) {
    await t.test(tc.name, async () => {
      const body = createCapabilityBody({
        position: { ...tc.position },
        heldItem: { name: "iron_pickaxe", count: 1 },
        slots: [
          { name: "iron_pickaxe", count: 1, slot: 36 },
          { name: "cobblestone", count: 32, slot: 37 },
        ],
        blockAt: tc.blockAt,
      });
      const movementReceipt = await body.actions.look({ yaw: 0, pitch: 0 });
      body.actions.walkWaypoints = async ({ waypoints }) => {
        for (const point of waypoints) body.setPosition(point);
        return { ...movementReceipt, actionType: "walk_waypoints" };
      };
      const result = await capabilities(body).excavate({
        direction: "N",
        mode: "tunnel",
        length: tc.length,
        authorization: { edit: true, maxActions: 32 },
        tool: { item: "iron_pickaxe", inventorySlot: 36 },
        ...(tc.floorBlock === undefined ? {} : { floorBlock: tc.floorBlock }),
      });
      assert.equal(result.status, tc.expectedStatus, result.summary);
      assert.equal(result.stopReason, tc.expectedStop, result.summary);
      assert.equal(result.stepsCompleted, tc.expectedSteps, result.summary);
      assert.equal(result.cells.length, tc.expectedMined, result.summary);
      const placedCalls = body.calls.filter((call) => call.startsWith("place:"));
      assert.equal(placedCalls.length, tc.expectedPlaced, result.summary);
      assert.equal(result.localProfile?.ahead.classification, tc.expectedAhead, result.summary);
      for (const re of tc.expectMatch) assert.match(result.summary, re, result.summary);
      for (const re of tc.expectNoMatch) assert.doesNotMatch(result.summary, re, result.summary);
      if ("intactCell" in tc && tc.intactCell !== undefined) {
        assert.equal(body.readBlocks([tc.intactCell]).facts[0]?.block, "cobblestone");
      }
    });
  }
});

test("excavate tracks pinned main-inventory tool across floorBlock swaps and delayed post-mine durability updates without touching spare copies", async (t) => {
  type SlotEntry = { name: string; count: number; durabilityUsed?: number; maxDurability?: number };
  const attachInventoryOverlay = (
    body: ReturnType<typeof createCapabilityBody>,
    slots: Map<number, SlotEntry>,
    getHeldSlot: () => number
  ) => {
    const origCapture = body.captureSnapshot.bind(body);
    body.captureSnapshot = (options) => {
      const snap = origCapture(options);
      const filtered = snap.observations.filter(
        (obs) => obs.key !== "self.held_item" && !/^inventory\.slot\.\d+$/.test(obs.key)
      );
      const heldSlot = getHeldSlot();
      const held = slots.get(heldSlot);
      filtered.push({
        key: "self.held_item",
        subject: { kind: "self" as const },
        property: { namespace: "minecraft" as const, name: "self.held_item" },
        origin: "local_sensor" as const,
        method: "test.overlay",
        status: "observed" as const,
        observedAt: snap.capturedAt,
        evidenceRef: "self.held_item",
        value: {
          type: "json" as const,
          schemaId: "minecraft.inventory_slot.v1",
          value: held === undefined ? null : { ...held, slot: heldSlot },
        },
      });
      for (let s = 9; s <= 44; s += 1) {
        const entry = slots.get(s);
        filtered.push({
          key: `inventory.slot.${s}`,
          subject: { kind: "self" as const },
          property: { namespace: "minecraft" as const, name: `inventory.slot.${s}` },
          origin: "local_sensor" as const,
          method: "test.overlay",
          status: "observed" as const,
          observedAt: snap.capturedAt,
          evidenceRef: `inventory.slot.${s}`,
          value: {
            type: "json" as const,
            schemaId: "minecraft.inventory_slot.v1",
            value: entry === undefined ? null : { ...entry, slot: s },
          },
        });
      }
      return { ...snap, observations: Object.freeze(filtered) };
    };
  };

  await t.test("two iron_pickaxes + main-inventory tool + floorBlock + delayed +1 durability lag completes all steps cleanly", async () => {
    const slots = new Map<number, SlotEntry>([
      [18, { name: "iron_pickaxe", count: 1, durabilityUsed: 10, maxDurability: 250 }],
      [41, { name: "iron_pickaxe", count: 1, durabilityUsed: 120, maxDurability: 250 }],
      [43, { name: "cobblestone", count: 32 }],
    ]);
    let heldSlot = 43;
    const blocks = new Map<string, string>();
    const keyOf = (x: number, y: number, z: number) => `${x},${y},${z}`;
    const readBlock = (x: number, y: number, z: number): string => {
      const override = blocks.get(keyOf(x, y, z));
      if (override !== undefined) return override;
      if (x === 0 && z === 0 && y === 63) return "netherrack";
      if ((z === -1 || z === -2) && x === 0 && y === 63) return "air";
      if ((z === -1 || z === -2) && x === 0 && (y === 64 || y === 65)) return "netherrack";
      if ((z === -1 || z === -2) && x === 0 && y === 66) return "netherrack";
      if (y <= 62) return "netherrack";
      return "air";
    };
    const body = createCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      blockAt: readBlock,
    });
    attachInventoryOverlay(body, slots, () => heldSlot);

    const mineToolRequests: Array<{ item: string; inventorySlot?: number }> = [];
    const origMine = body.actions.mineCell.bind(body.actions);
    let pendingDurabilityLag = 0;
    body.actions.mineCell = async (req) => {
      if (req.tool !== undefined) {
        mineToolRequests.push({ item: req.tool.item, inventorySlot: req.tool.inventorySlot });
        // Reject unpinned tool when two iron_pickaxes exist, reproducing primitives.ts inventory_slot_required.
        if (req.tool.inventorySlot === undefined) {
          return {
            actionId: "mine-reject",
            actionType: "mine_cell",
            status: "rejected",
            stopReason: "inventory_slot_required",
            sdkOutcome: "not_invoked",
            summary: "multiple matching stacks exist; pass inventorySlot",
            beforeCaptureId: "b",
            afterCaptureId: "a",
            startedAt: 1,
            completedAt: 2,
          };
        }
        const src = req.tool.inventorySlot;
        assert.notEqual(src, 41, "must never switch to the spare pickaxe in slot 41");
        if (src < 36) {
          const moving = slots.get(src);
          const displaced = slots.get(heldSlot);
          if (moving !== undefined) slots.set(heldSlot, moving);
          else slots.delete(heldSlot);
          if (displaced !== undefined) slots.set(src, displaced);
          else slots.delete(src);
        } else {
          heldSlot = src;
        }
        // Simulate server set_slot durability lag: do NOT increment immediately;
        // increment will land during the subsequent floor placement / step move.
        pendingDurabilityLag += 1;
      }
      blocks.set(keyOf(req.position.x, req.position.y, req.position.z), "air");
      return origMine(req);
    };
    const origPlace = body.actions.placeCell.bind(body.actions);
    body.actions.placeCell = async (req) => {
      assert.ok(req.inventorySlot !== undefined, "floorBlock placement must stay pinned");
      const src = req.inventorySlot;
      if (src < 36) {
        const moving = slots.get(src);
        const displaced = slots.get(heldSlot);
        if (moving !== undefined) slots.set(heldSlot, moving);
        else slots.delete(heldSlot);
        if (displaced !== undefined) slots.set(src, displaced);
        else slots.delete(src);
      } else {
        heldSlot = src;
      }
      const floor = slots.get(heldSlot);
      if (floor !== undefined) {
        floor.count -= 1;
      }
      // Deliver the delayed server set_slot durability tick to the delegated pickaxe during placeCell!
      if (pendingDurabilityLag > 0) {
        for (const [slot, item] of slots) {
          if (slot !== 41 && item.name === "iron_pickaxe" && item.durabilityUsed !== undefined) {
            item.durabilityUsed += pendingDurabilityLag;
            pendingDurabilityLag = 0;
            break;
          }
        }
      }
      blocks.set(keyOf(req.position.x, req.position.y, req.position.z), req.item);
      return origPlace(req);
    };
    const movementReceipt = await body.actions.look({ yaw: 0, pitch: 0 });
    body.actions.walkWaypoints = async ({ waypoints }) => {
      for (const point of waypoints) body.setPosition(point);
      return { ...movementReceipt, actionType: "walk_waypoints" };
    };

    const result = await capabilities(body).excavate({
      direction: "N",
      mode: "tunnel",
      length: 2,
      authorization: { edit: true, maxActions: 16 },
      tool: { item: "iron_pickaxe", inventorySlot: 18 },
      floorBlock: { item: "cobblestone", inventorySlot: 43 },
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(result.stepsCompleted, 2);
    assert.equal(mineToolRequests.length, 4);
    assert.ok(
      mineToolRequests.every((req) => req.inventorySlot !== undefined && req.inventorySlot !== 41),
      `every mineCell call must stay pinned to the delegated pickaxe: ${JSON.stringify(mineToolRequests)}`
    );
  });

  await t.test("ambiguous wear-lagged duplicate pickaxes without a matching slot fail closed", async () => {
    const slots = new Map<number, SlotEntry>([
      [36, { name: "iron_pickaxe", count: 1, durabilityUsed: 10, maxDurability: 250 }],
      [38, { name: "iron_pickaxe", count: 1, durabilityUsed: 11, maxDurability: 250 }],
      [37, { name: "cobblestone", count: 32 }],
    ]);
    let heldSlot = 36;
    const blocks = new Map<string, string>();
    const keyOf = (x: number, y: number, z: number) => `${x},${y},${z}`;
    const body = createCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      blockAt: (x, y, z) => {
        const override = blocks.get(keyOf(x, y, z));
        if (override !== undefined) return override;
        if (x === 0 && z === 0 && y === 63) return "netherrack";
        if ((z === -1 || z === -2) && x === 0 && y === 63) return "air";
        if ((z === -1 || z === -2) && x === 0 && (y === 64 || y === 65)) return "netherrack";
        if ((z === -1 || z === -2) && x === 0 && y === 66) return "netherrack";
        if (y <= 62) return "netherrack";
        return "air";
      },
    });
    attachInventoryOverlay(body, slots, () => heldSlot);
    const origMine = body.actions.mineCell.bind(body.actions);
    body.actions.mineCell = async (req) => {
      blocks.set(keyOf(req.position.x, req.position.y, req.position.z), "air");
      return origMine(req);
    };
    const origPlace = body.actions.placeCell.bind(body.actions);
    body.actions.placeCell = async (req) => {
      heldSlot = 37;
      // Move the previously held pickaxe off slot 36 into slot 20 AND drift its durability
      // so both slot 20 and slot 38 look like +1 wear-lag candidates with neither at slot 36.
      const moved = slots.get(36)!;
      slots.delete(36);
      slots.set(20, { ...moved, durabilityUsed: 11 });
      blocks.set(keyOf(req.position.x, req.position.y, req.position.z), req.item);
      return origPlace(req);
    };
    const movementReceipt = await body.actions.look({ yaw: 0, pitch: 0 });
    body.actions.walkWaypoints = async ({ waypoints }) => {
      for (const point of waypoints) body.setPosition(point);
      return { ...movementReceipt, actionType: "walk_waypoints" };
    };
    const result = await capabilities(body).excavate({
      direction: "N",
      mode: "tunnel",
      length: 2,
      authorization: { edit: true, maxActions: 16 },
      floorBlock: { item: "cobblestone", inventorySlot: 37 },
    });
    assert.equal(result.status, "partial", result.summary);
    assert.equal(result.stopReason, "tool_no_longer_held", result.summary);
  });
});

test("excavate handles magma_block floor safely with caller-authorized floorBlock and stops cleanly when unauthorized", async (t) => {
  const cases = [
    {
      label: "authorized floorBlock replaces magma_block floor (even beside lava at y-1) before advancing",
      floorBlock: { item: "netherrack" },
      stopOnBlocks: undefined,
      maxActions: 12,
      netherrackCount: 16,
      isolateMagmaOverLava: false,
      expectedStatus: "completed",
      expectedStopReason: null,
      expectedSteps: 2,
      expectMagmaReplaced: true,
    },
    {
      label: "without floorBlock stops before mining with support_hazard",
      floorBlock: undefined,
      stopOnBlocks: undefined,
      maxActions: 12,
      netherrackCount: 16,
      isolateMagmaOverLava: false,
      expectedStatus: "blocked",
      expectedStopReason: "support_hazard",
      expectedSteps: 0,
      expectMagmaReplaced: false,
    },
    {
      label: "magma_block in stopOnBlocks is never auto-replaced",
      floorBlock: { item: "netherrack" },
      stopOnBlocks: ["magma_block"],
      maxActions: 12,
      netherrackCount: 16,
      isolateMagmaOverLava: false,
      expectedStatus: "partial",
      expectedStopReason: "observed_stop_block",
      expectedSteps: 1,
      expectMagmaReplaced: false,
    },
    {
      label: "exhausted floorBlock inventory refuses before mining magma_block",
      floorBlock: { item: "netherrack" },
      stopOnBlocks: undefined,
      maxActions: 12,
      netherrackCount: 0,
      isolateMagmaOverLava: false,
      expectedStatus: "blocked",
      expectedStopReason: "inventory_slot_empty",
      expectedSteps: 0,
      expectMagmaReplaced: false,
    },
    {
      label: "tight action budget refuses before digging magma_block without room to place replacement",
      floorBlock: { item: "netherrack" },
      stopOnBlocks: undefined,
      maxActions: 3,
      netherrackCount: 16,
      isolateMagmaOverLava: false,
      expectedStatus: "partial",
      expectedStopReason: "action_budget",
      expectedSteps: 0,
      expectMagmaReplaced: false,
    },
    {
      label: "isolated magma_block with solid rock only at y+1 (cleared cell) refuses before mining",
      floorBlock: { item: "netherrack" },
      stopOnBlocks: undefined,
      maxActions: 12,
      netherrackCount: 16,
      isolateMagmaOverLava: true,
      expectedStatus: "partial",
      expectedStopReason: "support_hazard",
      expectedSteps: 0,
      expectMagmaReplaced: false,
    },
  ] as const;

  for (const tc of cases) {
    await t.test(tc.label, async () => {
      const blocks = new Map<string, string>();
      const keyOf = (x: number, y: number, z: number) => `${x},${y},${z}`;
      blocks.set(keyOf(0, 31, 0), tc.isolateMagmaOverLava ? "lava" : "netherrack");
      blocks.set(keyOf(0, 31, -1), "magma_block");
      blocks.set(keyOf(1, 31, -1), "lava"); // lava shoreline adjacent at y-1
      blocks.set(keyOf(-1, 31, -1), "lava");
      blocks.set(keyOf(0, 30, -1), "lava"); // lava below magma_block
      blocks.set(keyOf(0, 31, -2), tc.isolateMagmaOverLava ? "lava" : "netherrack");
      if (tc.isolateMagmaOverLava) {
        // Player stands one level higher for stairs_down; support (0,30,-1) is magma_block surrounded by lava on all 5 remaining faces.
        blocks.set(keyOf(0, 31, 0), "netherrack");
        blocks.set(keyOf(0, 30, -1), "magma_block");
        blocks.set(keyOf(1, 30, -1), "lava");
        blocks.set(keyOf(-1, 30, -1), "lava");
        blocks.set(keyOf(0, 30, 0), "lava");
        blocks.set(keyOf(0, 30, -2), "lava");
        blocks.set(keyOf(0, 29, -1), "lava");
        blocks.set(keyOf(0, 31, -1), "netherrack");
      }
      blocks.set(keyOf(0, 32, -1), "netherrack");
      blocks.set(keyOf(0, 33, -1), "netherrack");
      blocks.set(keyOf(0, 34, -1), "netherrack");
      blocks.set(keyOf(0, 32, -2), "netherrack");
      blocks.set(keyOf(0, 33, -2), "netherrack");
      blocks.set(keyOf(0, 34, -2), "netherrack");

      const minedFloor: string[] = [];
      const placedFloor: string[] = [];
      const slots: Array<{ slot: number; name: string; count: number }> = [
        { slot: 36, name: "iron_pickaxe", count: 1 },
      ];
      if (tc.netherrackCount > 0) {
        slots.push({ slot: 37, name: "netherrack", count: tc.netherrackCount });
      }
      const body = createCapabilityBody({
        dimension: "the_nether",
        position: { x: 0.5, y: 32, z: 0.5 },
        slots,
        blockAt: (x, y, z) => blocks.get(keyOf(x, y, z)) ?? (y <= 30 ? "netherrack" : "air"),
      });
      const magmaKey = tc.isolateMagmaOverLava ? "0,30,-1" : "0,31,-1";
      const origMine = body.actions.mineCell.bind(body.actions);
      body.actions.mineCell = async (req) => {
        const k = keyOf(req.position.x, req.position.y, req.position.z);
        if (k === magmaKey) minedFloor.push(k);
        blocks.set(k, "air");
        return origMine(req);
      };
      const origPlace = body.actions.placeCell.bind(body.actions);
      body.actions.placeCell = async (req) => {
        const k = keyOf(req.position.x, req.position.y, req.position.z);
        if (k === magmaKey) placedFloor.push(req.item);
        blocks.set(k, req.item);
        return origPlace(req);
      };
      const moveReceipt = await body.actions.look({ yaw: 0, pitch: 0 });
      body.actions.walkWaypoints = async ({ waypoints }) => {
        for (const pt of waypoints) body.setPosition(pt);
        return { ...moveReceipt, actionType: "walk_waypoints" };
      };

      const res = await capabilities(body).excavate({
        direction: "N",
        mode: tc.isolateMagmaOverLava ? "stairs_down" : "tunnel",
        length: 2,
        authorization: { edit: true, maxActions: tc.maxActions },
        tool: { item: "iron_pickaxe" },
        ...(tc.floorBlock === undefined ? {} : { floorBlock: tc.floorBlock }),
        ...(tc.stopOnBlocks === undefined ? {} : { stopOnBlocks: [...tc.stopOnBlocks] }),
      });

      assert.equal(res.status, tc.expectedStatus, res.summary);
      assert.equal(res.stopReason, tc.expectedStopReason, res.summary);
      assert.equal(res.stepsCompleted, tc.expectedSteps, res.summary);
      if (tc.expectMagmaReplaced) {
        assert.deepEqual(minedFloor, [magmaKey]);
        assert.deepEqual(placedFloor, ["netherrack"]);
        assert.equal(blocks.get(magmaKey), "netherrack");
      } else {
        assert.deepEqual(minedFloor, [], "magma_block must not be mined when replacement is unauthorized or blocked");
        assert.equal(blocks.get(magmaKey), "magma_block");
      }
    });
  }
});

test("excavate stairs_up reports overhead solid cover and sky access on finish, and guards/notices sealing horizontal open passages", async (t) => {
  await t.test("stairs_up finish reports overhead_solid>=4 + sky=0 underground and open sky when surfaced", async () => {
    for (const tc of [
      {
        label: "underground stairs_up reports enclosed sky=0 and solid ceiling thickness",
        skyStatus: "health=20/20, cell=(0,65,0), light=0/15 (block=0, sky=0), no_sky_access",
        ceilingAbove: true,
        expectMatches: [/overhead_solid>=4/, /sky=0 \(enclosed\/no sky access\)/],
        expectNoMatch: /open sky overhead/,
      },
      {
        label: "surfaced stairs_up under open sky reports sky=15 (open sky overhead)",
        skyStatus: "health=20/20, cell=(0,65,0), light=15/15 (block=0, sky=15)",
        ceilingAbove: false,
        expectMatches: [/sky=15 \(open sky overhead\)/],
        expectNoMatch: /overhead_solid/,
      },
    ] as const) {
      const blocks = new Map<string, string>();
      const k = (x: number, y: number, z: number) => `${x},${y},${z}`;
      blocks.set(k(0, 63, 0), "stone");
      blocks.set(k(0, 64, 0), "air");
      blocks.set(k(0, 65, 0), "air");
      blocks.set(k(0, 66, 0), "air");
      blocks.set(k(0, 64, -1), "stone");
      blocks.set(k(0, 65, -1), "stone");
      blocks.set(k(0, 66, -1), "stone");
      blocks.set(k(0, 67, -1), "stone");
      const baseBody = createCapabilityBody({
        dimension: "overworld",
        position: { x: 0.5, y: 64, z: 0.5 },
        slots: [{ slot: 36, name: "iron_pickaxe", count: 1 }],
        blockAt: (x, y, z) => {
          const explicit = blocks.get(k(x, y, z));
          if (explicit !== undefined) return explicit;
          if (y <= 63) return "stone";
          if (tc.ceilingAbove && y >= 68) return "stone";
          return "air";
        },
      });
      const origMine = baseBody.actions.mineCell.bind(baseBody.actions);
      baseBody.actions.mineCell = async (req) => {
        blocks.set(k(req.position.x, req.position.y, req.position.z), "air");
        return origMine(req);
      };
      const moveReceipt = await baseBody.actions.look({ yaw: 0, pitch: 0 });
      baseBody.actions.walkWaypoints = async ({ waypoints }) => {
        for (const pt of waypoints) baseBody.setPosition(pt);
        return { ...moveReceipt, actionType: "walk_waypoints" };
      };
      const bodyWithStatus: CapabilityBody = {
        ...baseBody,
        captureSnapshot: (opts) => {
          const snap = baseBody.captureSnapshot(opts);
          return Object.freeze({
            ...snap,
            observations: Object.freeze([
              ...snap.observations.filter((o) => o.key !== "self.status_summary"),
              Object.freeze({
                key: "self.status_summary",
                subject: Object.freeze({ kind: "self" as const }),
                property: Object.freeze({ name: "self.status_summary", namespace: "minecraft" as const }),
                value: Object.freeze({ type: "string" as const, value: tc.skyStatus }),
                status: "observed" as const,
                observedAt: snap.capturedAt,
                provenance: Object.freeze({ origin: "local_sensor" as const, method: "bot.entity" }),
              }),
            ]),
          });
        },
      };

      const res = await capabilities(bodyWithStatus).excavate({
        direction: "N",
        mode: "stairs_up",
        length: 1,
        authorization: { edit: true, maxActions: 12 },
        tool: { item: "iron_pickaxe" },
      });
      assert.equal(res.status, "completed", `${tc.label}: ${res.summary}`);
      for (const re of tc.expectMatches) {
        assert.match(res.summary, re, `${tc.label}: ${res.summary}`);
      }
      assert.doesNotMatch(res.summary, tc.expectNoMatch, `${tc.label}: ${res.summary}`);
    }
  });

  await t.test("stairs_up warns without suggesting floorBlock when crossing an open horizontal passage, and emits sealed_passage_notice if floorBlock is passed", async () => {
    for (const tc of [
      {
        label: "without floorBlock warns about existing horizontal passage and omits pass floorBlock prompt",
        floorBlock: undefined,
        expectStatus: "blocked" as const,
        expectStopReason: "support_missing",
        expectMatch: /existing open horizontal passage/i,
        expectNoMatch: /pass floorBlock/i,
      },
      {
        label: "with explicit floorBlock places support and emits sealed_passage_notice for horizontal passage",
        floorBlock: { item: "cobblestone" } as const,
        expectStatus: "completed" as const,
        expectStopReason: null,
        expectMatch: /sealed_passage_notice:.*horizontal passage/i,
        expectNoMatch: null,
      },
    ] as const) {
      const blocks = new Map<string, string>();
      const k = (x: number, y: number, z: number) => `${x},${y},${z}`;
      // Player at (0, 64, 0) heading N (z=-1): open horizontal tunnel at y=64..65 from z=-1 to z=-3 with floor at y=63.
      blocks.set(k(0, 63, 0), "stone");
      blocks.set(k(0, 64, 0), "air");
      blocks.set(k(0, 65, 0), "air");
      blocks.set(k(0, 66, 0), "air");
      for (const z of [-1, -2, -3]) {
        blocks.set(k(0, 63, z), "stone");
        blocks.set(k(0, 64, z), "air");
        blocks.set(k(0, 65, z), "air");
        blocks.set(k(0, 66, z), "stone");
        blocks.set(k(0, 67, z), "stone");
      }
      const body = createCapabilityBody({
        dimension: "overworld",
        position: { x: 0.5, y: 64, z: 0.5 },
        slots: [
          { slot: 36, name: "iron_pickaxe", count: 1 },
          { slot: 37, name: "cobblestone", count: 16 },
        ],
        blockAt: (x, y, z) => blocks.get(k(x, y, z)) ?? "stone",
      });
      const origMine = body.actions.mineCell.bind(body.actions);
      body.actions.mineCell = async (req) => {
        blocks.set(k(req.position.x, req.position.y, req.position.z), "air");
        return origMine(req);
      };
      const origPlace = body.actions.placeCell.bind(body.actions);
      body.actions.placeCell = async (req) => {
        blocks.set(k(req.position.x, req.position.y, req.position.z), req.item);
        return origPlace(req);
      };
      const moveReceipt = await body.actions.look({ yaw: 0, pitch: 0 });
      body.actions.walkWaypoints = async ({ waypoints }) => {
        for (const pt of waypoints) body.setPosition(pt);
        return { ...moveReceipt, actionType: "walk_waypoints" };
      };

      const res = await capabilities(body).excavate({
        direction: "N",
        mode: "stairs_up",
        length: 1,
        authorization: { edit: true, maxActions: 12 },
        tool: { item: "iron_pickaxe" },
        ...(tc.floorBlock === undefined ? {} : { floorBlock: tc.floorBlock }),
      });
      assert.equal(res.status, tc.expectStatus, `${tc.label}: ${res.summary}`);
      assert.equal(res.stopReason, tc.expectStopReason, `${tc.label}: ${res.summary}`);
      assert.match(res.summary, tc.expectMatch, `${tc.label}: ${res.summary}`);
      if (tc.expectNoMatch !== null) {
        assert.doesNotMatch(res.summary, tc.expectNoMatch, `${tc.label}: ${res.summary}`);
      }
    }
  });
});
