/**
 * P1/P2 Host integration: entity visibility, sound clues and the bounded
 * model summary. These features do not require the spatial backend.
 */

import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { AdapterHostInput } from "@ludens/composition/adapter-module";

import {
  createMinecraftAdapterModule,
  type MinecraftAdapterHost,
  type MinecraftEntityPerceptionModuleOptions,
  type MinecraftSoundPerceptionModuleOptions,
} from "../src/module.ts";
import { createActionTransport, type ActionTransport } from "./fixtures/action-owner.ts";
import {
  MODULE_CONNECTION,
  MODULE_IMPLEMENTATIONS,
  MODULE_WORLD,
} from "./fixtures/module-catalog.ts";

const AIR = (x: number, y: number, z: number) => ({
  name: "air",
  position: { x, y, z },
  stateId: 0,
  diggable: false,
  boundingBox: "empty" as const,
  props: {},
  shapes: [] as const,
});
const WALL = (x: number, y: number, z: number) => ({
  name: "stone",
  position: { x, y, z },
  stateId: 1,
  diggable: true,
  boundingBox: "block" as const,
  props: {},
  shapes: [[0, 0, 0, 1, 1, 1]] as const,
});

function aheadBlocks(): ReturnType<typeof AIR>[] {
  const blocks = [AIR(0, 64, 0), AIR(0, 65, 0)];
  for (let z = -1; z >= -7; z -= 1) {
    blocks.push(AIR(0, 64, z), AIR(0, 65, z));
  }
  return blocks;
}

type Block = ReturnType<typeof AIR> | ReturnType<typeof WALL>;

function botOptions(blocks: Block[] = aheadBlocks()) {
  return {
    position: { x: 0.5, y: 63, z: 0.5 },
    minY: -64,
    height: 384,
    dimension: "overworld",
    blocks,
    entities: [
      {
        id: 2,
        name: "cow",
        type: "animal",
        isValid: true,
        position: { x: 0.5, y: 64, z: -5 },
        width: 0.9,
        height: 1.4,
      },
    ],
  };
}

function hostInput(directory: string): AdapterHostInput {
  return {
    connection: MODULE_CONNECTION,
    dataDir: directory,
    worldIdentity: MODULE_WORLD,
    baseImplementations: { entries: MODULE_IMPLEMENTATIONS },
    clock: () => Date.now(),
  };
}

const ENTITIES: MinecraftEntityPerceptionModuleOptions = {
  scan: {
    maxDistance: 80,
    maxRays: 8,
    maxCandidates: 4,
    maxDdaSteps: 1_024,
    softDeadlineMs: 200,
  },
  schedule: {
    coalesceWindowMs: 10,
    minScanIntervalMs: 20,
    idleRescanMs: 5_000,
  },
  validityMs: 1_000,
};

const SOUND: MinecraftSoundPerceptionModuleOptions = {
  buffer: { capacity: 8, validForMs: 200, dedupeWindowMs: 100 },
};

async function waitFor(
  predicate: () => boolean,
  label: string,
  attempts = 400
): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function startHost(
  directory: string,
  run: ActionTransport,
  options: {
    readonly entities?: MinecraftEntityPerceptionModuleOptions;
    readonly sound?: MinecraftSoundPerceptionModuleOptions;
  }
) {
  const module = createMinecraftAdapterModule({
    createBot: run.createBot,
    spatial: false,
    ...(options.entities === undefined ? {} : { entities: options.entities }),
    ...(options.sound === undefined ? {} : { sound: options.sound }),
  });
  const host = (await module.createHost(hostInput(directory))) as MinecraftAdapterHost;
  const lease = host.openLease({ portId: "port", scopeId: "scope" });
  const initialized = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
  await waitFor(() => run.bots.length === 1, "the bot");
  run.bots[0]!.emit("spawn");
  await initialized;
  return { host, lease };
}

test("a synchronized entity ahead appears in the bounded summary", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-entity-"));
  const run = createActionTransport(botOptions());
  try {
    const { host, lease } = await startHost(directory, run, { entities: ENTITIES });
    await waitFor(
      () => host.readPerceptionSummary().entityStatus === "fresh",
      "the entity scan"
    );
    const summary = host.readPerceptionSummary();
    assert.equal(summary.enabled, true);
    assert.equal(summary.entities.length, 1);
    assert.equal(summary.entities[0]?.name, "cow");
    assert.equal(summary.entities[0]?.distanceBand, "0-16");
    assert.equal(summary.entities[0]?.sectorLabel, "N");
    assert.equal(summary.entities[0]?.ageMs >= 0, true);
    assert.equal("entities" in summary && !Array.isArray(summary.entities), false);
    assert.equal(host.readPerceptionDiagnostics().lastEntityScan?.seen, 1);
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a wall keeps the entity out of the fresh seen list", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-wall-"));
  const blocks = [...aheadBlocks(), WALL(0, 64, -2), WALL(0, 65, -2)];
  const run = createActionTransport(botOptions(blocks));
  try {
    const { host, lease } = await startHost(directory, run, { entities: ENTITIES });
    await waitFor(
      () => host.readPerceptionSummary().entityStatus === "fresh",
      "the entity scan"
    );
    const summary = host.readPerceptionSummary();
    assert.equal(summary.entities.length, 0);
    assert.equal(host.readPerceptionDiagnostics().lastEntityScan?.seen, 0);
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("named sounds and ghast world events enter the summary and expire", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-sound-"));
  const run = createActionTransport(botOptions());
  try {
    const { host, lease } = await startHost(directory, run, { sound: SOUND });
    const bot = run.bots[0]!;
    bot.emit(
      "soundEffectHeard",
      "minecraft:entity.ghast.scream",
      { x: 10, y: 64, z: -10 },
      1,
      1
    );
    await waitFor(
      () => host.readPerceptionSummary().sounds.length === 1,
      "the named sound"
    );
    let summary = host.readPerceptionSummary();
    assert.equal(summary.sounds[0]?.label, "minecraft:entity.ghast.scream");
    assert.equal(summary.sounds[0]?.category, "entity");
    assert.equal(summary.sounds[0]?.sectorLabel, "NE");
    assert.equal(summary.sounds[0]?.distanceBand, "0-16");
    assert.equal(summary.sounds[0]?.count, 1);

    bot.emit(
      "soundEffectHeard",
      "minecraft:entity.ghast.scream",
      { x: 11, y: 64, z: -11 },
      1,
      1
    );
    await waitFor(
      () => (host.readPerceptionSummary().sounds[0]?.count ?? 0) === 2,
      "the merged sound"
    );

    bot._client.emit("world_event", {
      effectId: 1015,
      location: { x: 40, y: 64, z: 0 },
    });
    await waitFor(
      () => host.readPerceptionSummary().sounds.length === 2,
      "the ghast warning"
    );
    summary = host.readPerceptionSummary();
    const warning = summary.sounds.find((sound) => sound.label === "ghast_warns");
    assert.ok(warning);
    assert.equal(warning?.distanceBand, "32-48");
    assert.equal(warning?.sectorLabel, "E");

    await new Promise((resolve) => setTimeout(resolve, 250));
    summary = host.readPerceptionSummary();
    assert.equal(summary.sounds.length, 0);
    assert.equal(summary.soundStatus, "empty");
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a dimension change clears old sound clues", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-scope-"));
  const run = createActionTransport(botOptions());
  try {
    const { host, lease } = await startHost(directory, run, { sound: SOUND });
    run.bots[0]!.emit(
      "soundEffectHeard",
      "minecraft:entity.cow.ambient",
      { x: 1, y: 64, z: -1 },
      1,
      1
    );
    await waitFor(
      () => host.readPerceptionSummary().sounds.length === 1,
      "the sound"
    );
    const bot = run.bots[0]!;
    bot.game = { dimension: "the_nether", minY: 0, height: 256 };
    bot.emit("game");
    await waitFor(
      () => host.readPerceptionSummary().sounds.length === 0,
      "the cleared sound"
    );
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("both inputs are off by default and construction writes no host data", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-off-"));
  const run = createActionTransport(botOptions());
  try {
    const module = createMinecraftAdapterModule({
      createBot: run.createBot,
      spatial: false,
    });
    const host = (await module.createHost(hostInput(directory))) as MinecraftAdapterHost;
    assert.deepEqual(await readdir(directory), []);
    const summary = host.readPerceptionSummary();
    assert.equal(summary.enabled, false);
    assert.equal(summary.entityStatus, "disabled");
    assert.equal(summary.soundStatus, "disabled");
    const diagnostics = host.readPerceptionDiagnostics();
    assert.equal(diagnostics.entitiesEnabled, false);
    assert.equal(diagnostics.soundEnabled, false);
    await host.shutdown();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reconnect clears old sound clues and scans the replacement owner", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-reconnect-"));
  const run = createActionTransport(botOptions());
  try {
    const { host, lease } = await startHost(directory, run, {
      entities: ENTITIES,
      sound: SOUND,
    });
    await waitFor(
      () => host.readPerceptionSummary().entityStatus === "fresh",
      "the first entity scan"
    );
    run.bots[0]!.emit(
      "soundEffectHeard",
      "minecraft:entity.cow.ambient",
      { x: 1, y: 64, z: -1 },
      1,
      1
    );
    await waitFor(
      () => host.readPerceptionSummary().sounds.length === 1,
      "the first sound"
    );
    run.bots[0]!.emit("end", "test-disconnect");
    await waitFor(
      () => host.readHealth().state === "disconnected",
      "the disconnect"
    );
    const reconnecting = host.reconnect();
    await waitFor(() => run.bots.length === 2, "the replacement bot");
    run.bots[1]!.emit("spawn");
    await reconnecting;
    assert.equal(host.readPerceptionSummary().sounds.length, 0);
    await waitFor(
      () => host.readPerceptionSummary().entityStatus === "fresh",
      "the replacement entity scan"
    );
    assert.equal(host.readPerceptionDiagnostics().entityScheduler?.started, true);
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a finished entity scan becomes stale after its validity window", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-stale-"));
  const run = createActionTransport(botOptions());
  try {
    const { host, lease } = await startHost(directory, run, {
      entities: { ...ENTITIES, validityMs: 20 },
    });
    await waitFor(
      () => host.readPerceptionSummary().entityStatus === "fresh",
      "the entity scan"
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    const summary = host.readPerceptionSummary();
    assert.equal(summary.entityStatus, "stale");
    assert.equal(summary.entities.length, 0);
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a head turn invalidates seen entities until the next scan", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-turn-"));
  const run = createActionTransport(botOptions());
  try {
    const { host, lease } = await startHost(directory, run, { entities: ENTITIES });
    await waitFor(
      () => host.readPerceptionSummary().entityStatus === "fresh",
      "the entity scan"
    );
    const bot = run.bots[0]!;
    bot.entity.yaw = 1;
    const summary = host.readPerceptionSummary();
    assert.equal(summary.entityStatus, "stale");
    assert.equal(summary.entities.length, 0);
    assert.equal(summary.diagnostics.includes("entity:pose changed since the scan"), true);
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a disconnect clears sound-only clues without a scheduler", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-sound-offline-"));
  const run = createActionTransport(botOptions());
  try {
    const { host, lease } = await startHost(directory, run, { sound: SOUND });
    run.bots[0]!.emit(
      "soundEffectHeard",
      "minecraft:entity.cow.ambient",
      { x: 1, y: 64, z: -1 },
      1,
      1
    );
    await waitFor(
      () => host.readPerceptionSummary().sounds.length === 1,
      "the sound"
    );
    run.bots[0]!.emit("end", "test-disconnect");
    await waitFor(
      () => host.readPerceptionSummary().sounds.length === 0,
      "the cleared sound"
    );
    await lease.gameAdapterPort.shutdown?.().catch(() => undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a partial entity scan is surfaced instead of looking complete", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-partial-"));
  const run = createActionTransport({
    ...botOptions(),
    entities: [
      {
        id: 2,
        name: "cow",
        type: "animal",
        isValid: true,
        position: { x: 0.5, y: 64, z: -5 },
        height: 1.4,
      },
      {
        id: 3,
        name: "zombie",
        type: "mob",
        isValid: true,
        position: { x: 0.5, y: 64, z: -6 },
        height: 1.95,
      },
    ],
  });
  try {
    const { host, lease } = await startHost(directory, run, {
      entities: { ...ENTITIES, scan: { ...ENTITIES.scan, maxCandidates: 1 } },
    });
    await waitFor(
      () => host.readPerceptionSummary().entityStatus === "partial",
      "the partial scan"
    );
    const summary = host.readPerceptionSummary();
    assert.equal(summary.entities.length, 1);
    assert.equal(
      summary.diagnostics.some((line) => line.includes("truncated")),
      true
    );
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a small head adjustment inside the validity threshold stays fresh", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-small-turn-"));
  const run = createActionTransport(botOptions());
  try {
    const { host, lease } = await startHost(directory, run, { entities: ENTITIES });
    await waitFor(
      () => host.readPerceptionSummary().entityStatus === "fresh",
      "the entity scan"
    );
    run.bots[0]!.entity.yaw = (2 * Math.PI) / 180;
    const summary = host.readPerceptionSummary();
    assert.equal(summary.entityStatus, "fresh");
    assert.equal(summary.entities.length, 1);
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a removed or displaced target stops being presented as current", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-target-"));
  const run = createActionTransport(botOptions());
  try {
    const { host, lease } = await startHost(directory, run, { entities: ENTITIES });
    await waitFor(
      () => host.readPerceptionSummary().entityStatus === "fresh",
      "the entity scan"
    );
    const bot = run.bots[0]!;
    bot.entities[2]!.position = { x: 0.5, y: 64, z: -12 };
    const moved = host.readPerceptionSummary();
    assert.equal(moved.entities.length, 0);
    assert.equal(moved.entityStatus, "partial");
    assert.equal(
      moved.diagnostics.includes("entity:target moved or removed"),
      true
    );

    bot.entities[2]!.position = { x: 0.5, y: 64, z: -5 };
    delete bot.entities[2];
    const removed = host.readPerceptionSummary();
    assert.equal(removed.entities.length, 0);
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Run observations separate seen entities from heard protocol sounds", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-run-"));
  const run = createActionTransport(botOptions());
  try {
    const { host, lease } = await startHost(directory, run, {
      entities: { ...ENTITIES, validityMs: 10_000 },
      sound: { buffer: { capacity: 8, validForMs: 10_000, dedupeWindowMs: 100 } },
    });
    await waitFor(
      () => host.readPerceptionSummary().entityStatus === "fresh",
      "the entity scan"
    );
    run.bots[0]!.emit(
      "soundEffectHeard",
      "minecraft:entity.ghast.scream",
      { x: 10, y: 64, z: -10 },
      1,
      1
    );
    await waitFor(
      () => host.readPerceptionSummary().soundStatus === "fresh",
      "the sound"
    );
    const observations = host.readRunObservations();
    assert.equal(observations.length, 2);
    const seen = observations.find((entry) =>
      entry.summary.startsWith("Seen entities")
    );
    const heard = observations.find((entry) =>
      entry.summary.startsWith("Heard protocol sounds")
    );
    assert.ok(seen);
    assert.ok(heard);
    assert.match(seen.summary, /cow/);
    assert.equal(seen.summary.includes("Seen entities: "), true);
    assert.match(heard.summary, /minecraft:entity\.ghast\.scream/);
    assert.match(heard.summary, /named_sound/);
    // No SDK entity id or raw entity list leaks into the model-facing text.
    assert.equal(seen.summary.includes("\"id\""), false);
    assert.equal(seen.summary.includes("entityId"), false);
    assert.equal(observations.filter((entry) => entry.id === seen.id).length, 1);
    assert.notEqual(seen.id, heard.id);
    assert.equal(seen.observedAt > 0, true);
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Run observations omit stale, unavailable and disabled evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-run-stale-"));
  const run = createActionTransport(botOptions());
  try {
    const { host, lease } = await startHost(directory, run, {
      entities: { ...ENTITIES, validityMs: 20 },
      sound: SOUND,
    });
    await waitFor(
      () => host.readPerceptionSummary().entityStatus === "fresh",
      "the entity scan"
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(host.readPerceptionSummary().entityStatus, "stale");
    assert.equal(host.readRunObservations().length, 0);
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Run observations omit unavailable entity evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-run-unavailable-"));
  const run = createActionTransport({ ...botOptions(), dimension: "unknown" });
  try {
    const { host, lease } = await startHost(directory, run, {
      entities: ENTITIES,
    });
    try {
      await waitFor(
        () =>
          (host.readPerceptionDiagnostics().entityScheduler?.skipped ?? 0) >=
          1,
        "the skipped entity scan"
      );
      const summary = host.readPerceptionSummary();
      assert.equal(summary.entityStatus, "unavailable");
      assert.deepEqual(host.readRunObservations(), []);
    } finally {
      await lease.gameAdapterPort.shutdown?.().catch(() => undefined);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Run observations omit empty, disconnected and scope-changed evidence", async () => {
  const emptyDirectory = await mkdtemp(join(tmpdir(), "perception-host-run-empty-"));
  const emptyRun = createActionTransport(botOptions());
  try {
    const { host, lease } = await startHost(emptyDirectory, emptyRun, {
      sound: SOUND,
    });
    assert.equal(host.readPerceptionSummary().soundStatus, "empty");
    assert.deepEqual(host.readRunObservations(), []);
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(emptyDirectory, { recursive: true, force: true });
  }

  const scopeDirectory = await mkdtemp(join(tmpdir(), "perception-host-run-scope-"));
  const scopeRun = createActionTransport(botOptions());
  try {
    const { host, lease } = await startHost(scopeDirectory, scopeRun, {
      entities: ENTITIES,
      sound: SOUND,
    });
    await waitFor(
      () => host.readPerceptionSummary().entityStatus === "fresh",
      "the entity scan"
    );
    scopeRun.bots[0]!.emit(
      "soundEffectHeard",
      "minecraft:entity.cow.ambient",
      { x: 1, y: 64, z: -1 },
      1,
      1
    );
    await waitFor(
      () => host.readPerceptionSummary().soundStatus === "fresh",
      "the sound"
    );
    scopeRun.bots[0]!.game = { dimension: "the_nether", minY: 0, height: 256 };
    scopeRun.bots[0]!.emit("game");
    await waitFor(
      () => host.readPerceptionSummary().soundStatus !== "fresh",
      "the cleared sound"
    );
    assert.equal(
      host
        .readRunObservations()
        .some((entry) => entry.summary.startsWith("Heard protocol sounds")),
      false
    );
    scopeRun.bots[0]!.emit("end", "test-disconnect");
    await waitFor(
      () => host.readHealth().state === "disconnected",
      "the disconnect"
    );
    assert.deepEqual(host.readRunObservations(), []);
    await lease.gameAdapterPort.shutdown?.().catch(() => undefined);
  } finally {
    await rm(scopeDirectory, { recursive: true, force: true });
  }
});

test("Run observations are empty when perception is disabled", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-run-off-"));
  const run = createActionTransport(botOptions());
  try {
    const module = createMinecraftAdapterModule({
      createBot: run.createBot,
      spatial: false,
    });
    const host = (await module.createHost(
      hostInput(directory)
    )) as MinecraftAdapterHost;
    assert.deepEqual(host.readRunObservations(), []);
    await host.shutdown();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the Host reports the observed dimension and spatial epoch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-identity-"));
  const run = createActionTransport(botOptions());
  try {
    const module = createMinecraftAdapterModule({
      createBot: run.createBot,
      spatial: true,
    });
    const host = (await module.createHost(
      hostInput(directory)
    )) as MinecraftAdapterHost;
    const before = await host.readEnvironmentIdentity();
    assert.equal(before.dimension, undefined);
    assert.equal(before.spatialSourceEpoch, undefined);
    const lease = host.openLease({ portId: "port", scopeId: "scope" });
    const initialized =
      lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
    await waitFor(() => run.bots.length === 1, "the bot");
    run.bots[0]!.emit("spawn");
    await initialized;
    const after = await host.readEnvironmentIdentity();
    assert.equal(after.dimension, "overworld");
    assert.equal(after.spatialSourceEpoch, "1");
    assert.notEqual(after.sourceEpoch, after.spatialSourceEpoch);
    const identity = host.readSpatialIdentity?.("overworld");
    assert.equal(identity?.scope.spaceId, "overworld");
    assert.equal(identity?.scope.worldId, MODULE_WORLD.worldId);
    assert.equal(identity?.scope.generation, MODULE_WORLD.generation);
    assert.equal(identity?.scope.worldKey, MODULE_WORLD.worldKey);
    assert.equal(identity?.scope.sourceEpoch, "1");
    assert.equal(identity?.scope.sourceId, "minecraft-mineflayer");
    assert.equal(identity?.binding.worldId, MODULE_WORLD.worldId);
    assert.equal(identity?.binding.sourceEpoch, "1");
    assert.equal(
      identity?.binding.environmentBindingId,
      identity?.scope.environmentBindingId
    );
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Run observations filter faint distant/subterranean step noise while formatting salient sounds with elevation, faintness and sound-only cues", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-sound-filter-"));
  const run = createActionTransport(botOptions());
  try {
    const { host, lease } = await startHost(directory, run, {
      sound: { buffer: { capacity: 8, validForMs: 10_000, dedupeWindowMs: 100 } },
    });
    const bot = run.bots[0]!;
    bot.emit(
      "soundEffectHeard",
      "minecraft:entity.silverfish.step",
      { x: 1.5, y: 56, z: 0.5 },
      0.15,
      1
    );
    bot.emit(
      "soundEffectHeard",
      "minecraft:entity.silverfish.step",
      { x: -10.5, y: 64.62, z: 0.5 },
      0.2,
      1
    );
    await waitFor(
      () => host.readPerceptionSummary().sounds.length === 2,
      "faint step sounds buffered"
    );
    const rawSummary = host.readPerceptionSummary();
    assert.equal(rawSummary.sounds.length, 2);
    assert.ok(rawSummary.sounds.some((s) => s.verticalDelta !== null && s.verticalDelta < -4));
    assert.equal(
      host
        .readRunObservations()
        .some((obs) => obs.summary.startsWith("Heard protocol sounds")),
      false
    );

    bot.emit(
      "soundEffectHeard",
      "minecraft:entity.zombie.ambient",
      { x: 3.5, y: 59.62, z: 0.5 },
      0.3,
      1
    );
    bot.emit(
      "soundEffectHeard",
      "minecraft:entity.silverfish.step",
      { x: 0.5, y: 64.62, z: -3.5 },
      0.2,
      1
    );
    await waitFor(
      () =>
        host
          .readRunObservations()
          .some((obs) => obs.summary.startsWith("Heard protocol sounds")),
      "salient sounds surfaced"
    );
    const heard = host
      .readRunObservations()
      .find((obs) => obs.summary.startsWith("Heard protocol sounds"));
    assert.ok(heard);
    assert.match(heard.summary, /minecraft:entity\.zombie\.ambient \(named_sound, faint, sound only\)/);
    assert.match(heard.summary, /5m below/);
    assert.match(heard.summary, /minecraft:entity\.silverfish\.step \(named_sound, faint, sound only\), N, ~4m/);
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Run observations suppress routine block, cave-ambient, UI, and deeply buried cave mob sounds while keeping salient hazard/landmark sounds", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-sound-salience-"));
  const run = createActionTransport(botOptions());
  try {
    const { host, lease } = await startHost(directory, run, {
      sound: { buffer: { capacity: 16, validForMs: 5_000, dedupeWindowMs: 50 } },
    });
    const bot = run.bots[0]!;
    // All of these are routine clutter or deep underground cave mob noises and must stay out of RunObservations:
    bot.emit("soundEffectHeard", "block.chest.open", { x: 1.5, y: 64, z: 0.5 }, 0.5, 1);
    bot.emit("soundEffectHeard", "block.cherry_wood_fence_gate.open", { x: 1.5, y: 64, z: 0.5 }, 0.5, 1);
    bot.emit("soundEffectHeard", "ambient.cave", { x: 2.5, y: 64, z: 0.5 }, 1, 1);
    bot.emit("soundEffectHeard", "ui.button.click", { x: 0.5, y: 64, z: 0.5 }, 1, 1);
    bot.emit("soundEffectHeard", "block.lava.ambient", { x: 13.5, y: 64, z: 0.5 }, 0.4, 1);
    bot.emit("soundEffectHeard", "entity.zombie.ambient", { x: 2.5, y: 55.62, z: 0.5 }, 1, 1);
    bot.emit("soundEffectHeard", "entity.skeleton.ambient", { x: 8.5, y: 59.62, z: 0.5 }, 1, 1);

    await waitFor(
      () =>
        host.readPerceptionSummary().soundStatus === "fresh" &&
        host.readPerceptionSummary().sounds.length > 0,
      "low-salience sounds buffered in raw summary"
    );
    assert.equal(
      host.readRunObservations().some((obs) => obs.summary.startsWith("Heard protocol sounds")),
      false
    );

    // Salient sounds (portal landmark, close lava hazard <= 8m, nearby same-level zombie) must surface:
    bot.emit("soundEffectHeard", "block.portal.ambient", { x: 6.5, y: 64, z: 0.5 }, 0.5, 1);
    bot.emit("soundEffectHeard", "block.lava.ambient", { x: 4.5, y: 64, z: 0.5 }, 0.5, 1);
    bot.emit("soundEffectHeard", "entity.zombie.ambient", { x: 3.5, y: 64.62, z: 0.5 }, 1, 1);

    await waitFor(
      () =>
        host
          .readRunObservations()
          .some((obs) => obs.summary.startsWith("Heard protocol sounds")),
      "salient sounds surfaced in run observations"
    );
    const heard = host
      .readRunObservations()
      .find((obs) => obs.summary.startsWith("Heard protocol sounds"));
    assert.ok(heard);
    assert.match(heard.summary, /block\.portal\.ambient/);
    assert.match(heard.summary, /block\.lava\.ambient/);
    assert.match(heard.summary, /entity\.zombie\.ambient/);
    assert.doesNotMatch(heard.summary, /block\.chest\.open/);
    assert.doesNotMatch(heard.summary, /ambient\.cave/);
    assert.doesNotMatch(heard.summary, /entity\.skeleton\.ambient/);
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Run observations surface nearby recent excavated passages in the current dimension and omit distant ones", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-passages-"));
  const blocks: Block[] = [];
  for (let x = -2; x <= 4; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      blocks.push(WALL(x, 62, z));
      blocks.push(
        x >= 1 && x <= 4 && z === 0 ? WALL(x, 63, z) : AIR(x, 63, z)
      );
      blocks.push(
        x >= 1 && x <= 4 && z === 0 ? WALL(x, 64, z) : AIR(x, 64, z)
      );
      blocks.push(AIR(x, 65, z));
    }
  }
  const run = createActionTransport({
    ...botOptions(blocks),
    position: { x: 0.5, y: 63, z: 0.5 },
    items: [{ name: "iron_pickaxe", count: 1, slot: 36 }],
  });
  try {
    const { host, lease } = await startHost(directory, run, {});
    const excavateIdentity = MODULE_IMPLEMENTATIONS.find(
      (entry) => entry.identity.bindingKey === "minecraft-mineflayer/base/excavate"
    )?.identity;
    assert.ok(excavateIdentity, "block.excavate identity must exist");
    const impl = await lease.skillAdapterPort.getBaseImplementation(
      excavateIdentity
    );
    assert.ok(impl, "excavate implementation must be bound");
    const response = await impl.invoke({
      operationId: "op-excavate-passage",
      implementation: excavateIdentity,
      inputs: {
        direction: "E",
        mode: "tunnel",
        length: 2,
        tool: { item: "iron_pickaxe", inventorySlot: 36 },
        authorization: { edit: true, maxActions: 8 },
      },
      reservedEffects: [],
    });
    assert.equal(response.status, "completed", JSON.stringify(response));

    const nearbyObs = host
      .readRunObservations()
      .find((entry) => entry.id === "minecraft:excavated_passages:overworld");
    assert.ok(nearbyObs, "expected nearby excavated passage observation");
    assert.match(
      nearbyObs.summary,
      /Recent excavated passages \(overworld\): tunnel E from \(0,63,0\) to \(2,63,0\) \(2 steps, 4 blocks\)/
    );

    // A contiguous second tunnel segment E from (2,63,0) to (4,63,0) coalesces
    // into one continuous chain instead of fragmenting passage memory.
    run.bots[0]!.entity.position = { x: 2.5, y: 63, z: 0.5 };
    const second = await impl.invoke({
      operationId: "op-excavate-passage-2",
      implementation: excavateIdentity,
      inputs: {
        direction: "E",
        mode: "tunnel",
        length: 2,
        tool: { item: "iron_pickaxe", inventorySlot: 36 },
        authorization: { edit: true, maxActions: 8 },
      },
      reservedEffects: [],
    });
    assert.equal(second.status, "completed", JSON.stringify(second));
    const mergedObs = host
      .readRunObservations()
      .find((entry) => entry.id === "minecraft:excavated_passages:overworld");
    assert.ok(mergedObs, "expected coalesced excavated passage observation");
    assert.match(
      mergedObs.summary,
      /tunnel E from \(0,63,0\) to \(4,63,0\) \(4 steps, 8 blocks\)/
    );

    run.bots[0]!.entity.position = { x: 60.5, y: 63, z: 0.5 };
    assert.equal(
      host
        .readRunObservations()
        .some((entry) => entry.id.startsWith("minecraft:excavated_passages:")),
      false
    );

    // Move back near the passage, then disconnect/reconnect and verify stale
    // epoch passages are cleared and never leak across reconnects.
    run.bots[0]!.entity.position = { x: 0.5, y: 63, z: 0.5 };
    assert.equal(
      host
        .readRunObservations()
        .some((entry) => entry.id === "minecraft:excavated_passages:overworld"),
      true
    );
    run.bots[0]!.emit("end", "test-disconnect");
    await waitFor(
      () => host.readHealth().state === "disconnected",
      "disconnect clears excavated passages"
    );
    const reconnecting = host.reconnect();
    await waitFor(() => run.bots.length === 2, "replacement bot for passages");
    run.bots[1]!.emit("spawn");
    await reconnecting;
    assert.equal(
      host
        .readRunObservations()
        .some((entry) => entry.id.startsWith("minecraft:excavated_passages:")),
      false
    );
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Run observations preserve the highest-reaching staircase in Recent excavated passages even when >5 closer horizontal tunnels exist", async () => {
  const directory = await mkdtemp(join(tmpdir(), "perception-host-best-stairs-"));
  const blocks: Block[] = [];
  // Build a solid volume covering a descending staircase at z=0 (x=0..2, y=65->63)
  // and 6 horizontal tunnels at z=2..7 (x=0..2, y=60).
  for (let x = -1; x <= 4; x += 1) {
    for (let z = -1; z <= 8; z += 1) {
      for (let y = 58; y <= 68; y += 1) {
        blocks.push(WALL(x, y, z));
      }
    }
  }
  // Open standing pockets for the staircase start at (0,65,0) and each tunnel start at (0,60,z).
  const replaceBlock = (b: Block) => {
    const idx = blocks.findIndex(
      (e) => e.position.x === b.position.x && e.position.y === b.position.y && e.position.z === b.position.z
    );
    if (idx !== -1) blocks[idx] = b;
    else blocks.push(b);
  };
  replaceBlock(AIR(0, 65, 0));
  replaceBlock(AIR(0, 66, 0));
  for (let z = 2; z <= 7; z += 1) {
    replaceBlock(AIR(0, 60, z));
    replaceBlock(AIR(0, 61, z));
  }
  const run = createActionTransport({
    ...botOptions(blocks),
    position: { x: 0.5, y: 65, z: 0.5 },
    items: [{ name: "iron_pickaxe", count: 1, slot: 36 }],
  });
  try {
    const { host, lease } = await startHost(directory, run, {});
    const excavateIdentity = MODULE_IMPLEMENTATIONS.find(
      (entry) => entry.identity.bindingKey === "minecraft-mineflayer/base/excavate"
    )?.identity;
    assert.ok(excavateIdentity);
    const impl = await lease.skillAdapterPort.getBaseImplementation(excavateIdentity);
    assert.ok(impl);

    // 1) Excavate high-elevation descending staircase at z=0 (y=65 -> y=64, 3 blocks mined).
    const stairRes = await impl.invoke({
      operationId: "op-stairs-high",
      implementation: excavateIdentity,
      inputs: {
        direction: "E",
        mode: "stairs",
        length: 1,
        tool: { item: "iron_pickaxe", inventorySlot: 36 },
        authorization: { edit: true, maxActions: 10 },
      },
      reservedEffects: [],
    });
    assert.equal(stairRes.status, "completed", JSON.stringify(stairRes));

    // 2) Excavate 6 closer horizontal tunnels at z=2..7, y=60.
    for (let z = 2; z <= 7; z += 1) {
      run.bots[0]!.entity.position = { x: 0.5, y: 60, z: z + 0.5 };
      const tunnelResult: { readonly status: string } = await impl.invoke({
        operationId: `op-tunnel-z${z}`,
        implementation: excavateIdentity,
        inputs: {
          direction: "E",
          mode: "tunnel",
          length: 2,
          tool: { item: "iron_pickaxe", inventorySlot: 36 },
          authorization: { edit: true, maxActions: 8 },
        },
        reservedEffects: [],
      });
      assert.equal(tunnelResult.status, "completed", JSON.stringify(tunnelResult));
    }

    // Stand near z=7 (farther from z=0 staircase than all 6 tunnels at z=2..7):
    // bestStaircase preservation must keep the z=0 staircase in the 5 shown passages.
    run.bots[0]!.entity.position = { x: 2.5, y: 60, z: 7.5 };
    const obs = host
      .readRunObservations()
      .find((entry) => entry.id === "minecraft:excavated_passages:overworld");
    assert.ok(obs, "expected excavated passages observation");
    assert.match(obs.summary, /stairs E from \(0,65,0\) to \(1,64,0\)/);
    await lease.gameAdapterPort.shutdown?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
