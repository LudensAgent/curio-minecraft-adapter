import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { createMinecraftAdapter } from "../src/index.ts";
import { createMinecraftAdapterModule, type MinecraftAdapterHost } from "../src/module.ts";
import { readMinecraftVisibilitySeam } from "../src/perception/visibility-seam.ts";
import {
  MODULE_CONNECTION,
  MODULE_IMPLEMENTATIONS,
  MODULE_WORLD,
} from "./fixtures/module-catalog.ts";

import {
  createMinecraftLeashTracker,
  formatLeashHolderTarget,
} from "../src/perception/leash.ts";

test("attach_entity validates packets and reports leash changes", () => {
  const tracker = createMinecraftLeashTracker();
  const cases = [
    { label: "attach to player", packet: { entityId: 2, vehicleId: 1 }, changed: true, holder: 1 },
    { label: "repeat attachment", packet: { entityId: 2, vehicleId: 1 }, changed: false, holder: 1 },
    { label: "attach to knot", packet: { entityId: 2, vehicleId: 9 }, changed: true, holder: 9 },
    { label: "attach to other entity", packet: { entityId: 2, vehicleId: 8 }, changed: true, holder: 8 },
    { label: "missing packet", packet: undefined, changed: false, holder: 8 },
    { label: "null packet", packet: null, changed: false, holder: 8 },
    { label: "array packet", packet: [], changed: false, holder: 8 },
    { label: "missing mob", packet: { vehicleId: 1 }, changed: false, holder: 8 },
    { label: "fractional mob", packet: { entityId: 2.5, vehicleId: 1 }, changed: false, holder: 8 },
    { label: "zero mob", packet: { entityId: 0, vehicleId: 1 }, changed: false, holder: 8 },
    { label: "negative mob", packet: { entityId: -2, vehicleId: 1 }, changed: false, holder: 8 },
    { label: "string holder", packet: { entityId: 2, vehicleId: "1" }, changed: false, holder: 8 },
    { label: "fractional holder", packet: { entityId: 2, vehicleId: 1.5 }, changed: false, holder: 8 },
    { label: "infinite holder", packet: { entityId: 2, vehicleId: Infinity }, changed: false, holder: 8 },
    { label: "zero holder", packet: { entityId: 2, vehicleId: 0 }, changed: false, holder: 8 },
    { label: "invalid negative holder", packet: { entityId: 2, vehicleId: -2 }, changed: false, holder: 8 },
    { label: "self-loop", packet: { entityId: 2, vehicleId: 2 }, changed: false, holder: 8 },
    { label: "detach", packet: { entityId: 2, vehicleId: -1 }, changed: true, holder: null },
    { label: "repeat detachment", packet: { entityId: 2, vehicleId: -1 }, changed: false, holder: null },
  ];
  for (const { label, packet, changed, holder } of cases) {
    assert.equal(tracker.handleAttachEntityPacket(packet), changed, label);
    assert.equal(tracker.holderOf(2), holder, label);
  }
  assert.deepEqual([...tracker.snapshot()], []);
});

test("entity removal clears both sides of leash relationships", () => {
  const tracker = createMinecraftLeashTracker();
  tracker.handleAttachEntityPacket({ entityId: 6, vehicleId: 9 });
  tracker.handleAttachEntityPacket({ entityId: 3, vehicleId: 9 });
  tracker.handleAttachEntityPacket({ entityId: 9, vehicleId: 1 });
  tracker.handleAttachEntityPacket({ entityId: 4, vehicleId: 1 });
  tracker.handleAttachEntityPacket({ entityId: 5, vehicleId: 1 });

  assert.deepEqual(tracker.entitiesHeldBy(9), [3, 6]);
  const snapshot = tracker.snapshot();
  (snapshot as Map<number, number>).delete(3);
  assert.equal(tracker.holderOf(3), 9, "mutating a snapshot leaves the tracker intact");

  for (const [label, id, changed, expected] of [
    ["invalid entity ID", "9", false, [[6, 9], [3, 9], [9, 1], [4, 1], [5, 1]]],
    ["unknown entity", 10, false, [[6, 9], [3, 9], [9, 1], [4, 1], [5, 1]]],
    ["mob removed", 4, true, [[6, 9], [3, 9], [9, 1], [5, 1]]],
    ["knot removed", 9, true, [[5, 1]]],
    ["holder removed", 1, true, []],
  ] as const) {
    assert.equal(tracker.handleEntityGone(id), changed, label);
    assert.deepEqual([...tracker.snapshot()], expected, label);
  }

  tracker.handleAttachEntityPacket({ entityId: 2, vehicleId: 1 });
  const beforeClear = tracker.snapshot();
  tracker.clear();
  assert.deepEqual([...beforeClear], [[2, 1]]);
  assert.deepEqual(tracker.entitiesHeldBy(1), []);
});

test("holder labels use the player's ID and synchronized knot names", () => {
  for (const [label, selfId, name, expected] of [
    ["own player", 9, "leash_knot", "self"],
    ["current knot name", 1, "leash_knot", "fence"],
    ["alternate knot name", null, "leash_hitch", "fence"],
    ["other known entity", 1, "player", "entity#9"],
    ["missing entity", 1, null, "entity#9"],
  ] as const) {
    assert.equal(
      formatLeashHolderTarget(9, selfId, () => name === null ? null : { name }),
      expected,
      label
    );
  }
  assert.equal(formatLeashHolderTarget(9, null), "entity#9", "no resolver");
});

class LeashTestBot extends EventEmitter {
  readonly _client = new EventEmitter();
  readonly version = "1.20.1";
  readonly health = 20;
  readonly food = 20;
  readonly entity = {
    id: 1,
    position: { x: 0.5, y: 63, z: 0.5 },
    yaw: 0,
    pitch: 0,
    eyeHeight: 1.62,
  };
  game = { dimension: "overworld", minY: -64, height: 384 };
  readonly entities: Record<number, Record<string, unknown>> = {
    2: {
      id: 2,
      name: "cow",
      type: "animal",
      position: { x: 0.5, y: 64, z: -4 },
      height: 1.4,
      vehicle: { id: 1 },
    },
    3: {
      id: 3,
      name: "sheep",
      type: "animal",
      position: { x: 1.5, y: 64, z: -5 },
      height: 1.3,
    },
    9: { id: 9, name: "leash_knot" },
  };

  blockAt() {
    return { name: "air", stateId: 0, boundingBox: "empty", shapes: [] };
  }

  end(reason?: string) {
    this.emit("end", reason);
  }
}

test("the owner accepts spawn-sync attachments and retires its packet listener", async () => {
  const bot = new LeashTestBot();
  const adapter = createMinecraftAdapter(MODULE_CONNECTION, { createBot: () => bot });
  const initialized = adapter.initialize();
  try {
    const readLeashState = readMinecraftVisibilitySeam(adapter)?.readLeashState;
    assert.ok(readLeashState);
    const read = () => [...readLeashState().holders];
    assert.deepEqual(read(), [], "leash state is private before readiness");
    bot._client.emit("attach_entity", { entityId: 3, vehicleId: 9 });
    bot.emit("entityGone", { id: 9 });
    bot._client.emit("attach_entity", { entityId: 2, vehicleId: 1 });
    bot.emit("spawn");
    await initialized;
    assert.deepEqual(read(), [[2, 1]], "spawn sync applies attachments and removals");

    bot.end("remote disconnect");
    assert.equal(bot._client.listenerCount("attach_entity"), 0);
    assert.equal(bot._client.emit("attach_entity", { entityId: 3, vehicleId: 9 }), false);
    assert.deepEqual(read(), [], "disconnected owners expose no leash state");
  } finally {
    await Promise.allSettled([initialized, adapter.shutdown()]);
  }
});

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

test("the Host reports live leash targets for seen mobs across lifecycle changes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-leashes-"));
  let bot = new LeashTestBot();
  const module = createMinecraftAdapterModule({
    createBot: () => bot,
    spatial: false,
    entities: {
      schedule: { coalesceWindowMs: 5, minScanIntervalMs: 10, idleRescanMs: 50 },
      validityMs: 2_000,
    },
  });
  const host = (await module.createHost({
    connection: MODULE_CONNECTION,
    dataDir: directory,
    worldIdentity: MODULE_WORLD,
    baseImplementations: { entries: MODULE_IMPLEMENTATIONS },
  })) as MinecraftAdapterHost;
  const lease = host.openLease({ portId: "port", scopeId: "scope" });
  const read = () => host.readPerceptionSummary();
  const observations = () => host.readRunObservations()
    .find((entry) => entry.summary.startsWith("Seen entities"))?.summary ?? "";
  const waitForScan = () => waitFor(
    () => read().entityStatus === "fresh" && read().entities.length === 2,
    "both mobs to be seen"
  );
  const assertLeashes = (label: string, cow?: string, sheep?: string) => {
    assert.deepEqual(
      read().entities.map(({ name, leashedTo }) => [name, leashedTo]),
      [["cow", cow], ["sheep", sheep]],
      label
    );
  };

  try {
    const initialized = lease.gameAdapterPort.initialize?.();
    bot.emit("spawn");
    await initialized;
    await waitForScan();

    bot._client.emit("set_passengers", { entityId: 1, passengers: [2] });
    assertLeashes("riding metadata alone leaves both leash targets absent");

    bot._client.emit("attach_entity", { entityId: 2, vehicleId: 1 });
    bot._client.emit("attach_entity", { entityId: 3, vehicleId: 9 });
    assertLeashes("both attachments appear without another scan", "self", "fence");
    assert.match(observations(), /^Seen entities.*cow \(animal\)[^;]*leashed_to=self/);
    assert.match(observations(), /sheep \(animal\)[^;]*leashed_to=fence/);

    bot.emit("death");
    assertLeashes("death drops player-held leashes and preserves fence ties", undefined, "fence");
    bot.emit("game");
    bot.emit("respawn");
    assertLeashes("same-dimension respawn preserves the fence tie", undefined, "fence");
    delete bot.entities[9];
    bot.emit("entityGone", { id: 9 });
    assertLeashes("breaking the knot removes its ties");
    assert.doesNotMatch(observations(), /leashed_to=/);

    bot._client.emit("attach_entity", { entityId: 2, vehicleId: 20 });
    assertLeashes("unknown holders retain their entity ID", "entity#20");
    bot.emit("entityGone", bot.entities[2]);
    bot.entities[2] = { ...bot.entities[2] };
    assertLeashes("a replacement mob with the same ID has no leash");

    bot._client.emit("attach_entity", { entityId: 2, vehicleId: 1 });
    bot.game = { dimension: "the_nether", minY: 0, height: 256 };
    bot.emit("game");
    await waitForScan();
    assertLeashes("a new dimension does not inherit recycled IDs");

    bot._client.emit("attach_entity", { entityId: 2, vehicleId: 1 });
    const previous = bot;
    previous.end("remote disconnect");
    assert.equal(previous._client.listenerCount("attach_entity"), 0);
    assert.equal(observations(), "");

    bot = new LeashTestBot();
    const reconnected = host.reconnect();
    await waitFor(() => bot._client.listenerCount("attach_entity") === 1, "the new connection");
    bot.emit("spawn");
    await reconnected;
    await waitForScan();
    assertLeashes("a new connection starts without old leash state");

    bot._client.emit("attach_entity", { entityId: 3, vehicleId: 9 });
    assertLeashes("the replacement connection tracks its own packets", undefined, "fence");

    bot.entities[4] = {
      id: 4,
      name: "item",
      type: "item",
      position: { x: 0.5, y: 64, z: -6 },
      height: 0.25,
      getDroppedItem: () => ({ name: "lead", count: 2 }),
    };
    bot._client.emit("attach_entity", { entityId: 4, vehicleId: 1 });
    await waitFor(() => read().entities.some((entity) => entity.entityId === 4), "the dropped item");
    const itemText = observations().split("; ").find((entry) => entry.includes("item:lead x2"));
    assert.ok(itemText, "the dropped item is formatted as a stack");
    assert.doesNotMatch(itemText, /leashed_to=/);

    await lease.gameAdapterPort.shutdown?.();
    assert.equal(bot._client.listenerCount("attach_entity"), 0);
    assert.equal(observations(), "");
  } finally {
    await lease.gameAdapterPort.shutdown?.();
    await rm(directory, { recursive: true, force: true });
  }
});
