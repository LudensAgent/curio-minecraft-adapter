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
