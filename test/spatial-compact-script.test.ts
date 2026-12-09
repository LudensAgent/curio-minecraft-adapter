import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import Database from "better-sqlite3";
import { PersistentFactStore, type ResourceAnchorFact } from "@ludensagent/minecraft-3d-memory";
import { openSpatialSession } from "@ludensagent/minecraft-3d-memory/storage/sqlite";

import { compactFactStoreResources, compactSpatialDatabase, discoverSpatialDatabaseWorlds } from "../src/spatial/compact-patches.ts";
import { createMinecraftSpatialMemory } from "../src/spatial/memory.ts";
import { packPatchOffsets } from "../src/spatial/resource-patches.ts";
import {
  ADAPTER_WORLD_IDENTITY,
  EPOCH,
  GENERATION,
  SESSION_ID,
  WORLD_ID,
  actionResult,
  contextFor,
} from "./fixtures/spatial-fixtures.ts";

const BASE_TIME = 1_700_000_000_000;
const SOURCE = { source: "legacy", sessionId: "legacy-session" };

async function temporaryDatabase(t: TestContext) {
  const directory = await mkdtemp(join(process.cwd(), ".spatial-compaction-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, databasePath: join(directory, "spatial.sqlite") };
}

function open(databasePath: string, worldId: string, gameVersion = "1.20.1") {
  return openSpatialSession({ databasePath, worldId, gameVersion, voxelLoading: "manual" });
}

type SeedRow = readonly [
  id: string, label: string, x: number, dim?: string,
  hostData?: ResourceAnchorFact["hostData"], revoked?: boolean, observedAt?: number,
];

async function seed(databasePath: string, worldId: string, rows: readonly SeedRow[], gameVersion?: string) {
  const session = await open(databasePath, worldId, gameVersion);
  try {
    for (const [id, label, x, dim = "overworld", hostData, revoked = false, observedAt = BASE_TIME] of rows) {
      assert.equal(session.facts.upsertResource({
        id, worldId, dim, label, observedAt, hostData, revoked, source: SOURCE, sourceCell: { x, y: 64, z: 0 },
      }).outcome, "inserted", id);
    }
    assert.equal((await session.checkpoint()).factsCommitted, true);
  } finally {
    await session.close();
  }
}

test("dry run reports active anchor reductions for each world without changing the database", async (t) => {
  const { databasePath, directory } = await temporaryDatabase(t);
  await seed(databasePath, "world-a", [
    ["a", "iron_ore", 0], ["b", "iron_ore", 6], ["c", "iron_ore", 7],
    ["d", "melon_stem", 0], ["e", "diamond_ore", 0], ["f", "diamond_ore", 1],
    ["gone", "pumpkin_stem", 0, "overworld", undefined, true],
  ]);
  await seed(databasePath, "world-b", [
    ["a", "soul_sand", -16, "the_nether"], ["b", "soul_sand", 0, "the_nether"],
    ["c", "soul_sand", 0, "overworld"], ["d", "mushroom_stem", 0],
  ], "1.21.1");

  assert.deepEqual(discoverSpatialDatabaseWorlds(databasePath), [
    { worldId: "world-a", gameVersion: "1.20.1" },
    { worldId: "world-b", gameVersion: "1.21.1" },
  ]);
  const bytes = await readFile(databasePath);
  const report = await compactSpatialDatabase({ databasePath, apply: false });
  assert.equal(report.mode, "dry-run");
  assert.equal(report.backupPath, undefined);
  assert.deepEqual(report.worlds.map((world) => [
    world.worldId, world.activeBefore, world.activeAfter, world.invalidRevoked,
    world.siblingsFolded, world.patchesUpdated, world.exactKept,
  ]), [
    ["world-a", 6, 4, 1, 1, 2, 2],
    ["world-b", 4, 2, 1, 1, 2, 0],
  ]);
  assert.deepEqual(report.worlds[0]?.invalidRevokedByLabel, { melon_stem: 1 });
  assert.deepEqual(report.worlds[1]?.byDimension.the_nether, {
    activeBefore: 2, activeAfter: 1, invalidRevoked: 0, siblingsFolded: 1,
    patchesUpdated: 1, alreadyCompactedPatches: 0, exactKept: 0,
  });
  assert.deepEqual(report.worlds[0]?.byLabel, [
    { label: "iron_ore", activeBefore: 3, activeAfter: 2 },
    { label: "diamond_ore", activeBefore: 2, activeAfter: 2 },
    { label: "melon_stem", activeBefore: 1, activeAfter: 0 },
  ]);
  assert.deepEqual(await readFile(databasePath), bytes);
  assert.deepEqual((await readdir(directory)).filter((name) => name.includes(".bak")), []);
});

test("apply backs up every world, persists patches, and is a no-op on the second pass", async (t) => {
  const { databasePath } = await temporaryDatabase(t);
  const memory = createMinecraftSpatialMemory({
    databasePath,
    sourceEpoch: EPOCH,
    sessionId: SESSION_ID,
    world: { worldId: WORLD_ID, generation: GENERATION, adapterWorldIdentity: ADAPTER_WORLD_IDENTITY },
  });
  t.after(() => memory.close());
  const worldId = memory.readDiagnostics().backendWorldId;
  await seed(databasePath, worldId, [
    ["iron-pivot", "iron_ore", 0, "overworld", { patchVersion: 1, mergeRadius: 6, count: 1, offsetsB64: "MEY=", owner: "kept" }],
    ["iron-sibling", "iron_ore", 6, "overworld", undefined, false, BASE_TIME + 1],
    ["oak-alone", "oak_log", 40],
    ["oak-pivot", "oak_log", -16], ["oak-sibling", "oak_log", 0],
    ["stem-melon", "attached_melon_stem", 0],
    ["stem-pumpkin", "pumpkin_stem", 0, "overworld", undefined, false, BASE_TIME + 100],
    ["diamond", "diamond_ore", 0], ["spawner", "spawner", 0],
    ["bricks-pivot", "nether_bricks", 0, "the_nether"],
    ["bricks-sibling", "nether_bricks", 16, "the_nether"],
    ["nether-stem", "crimson_stem", 0, "the_nether"],
  ]);
  await seed(databasePath, "another-world", [
    ["soul-a", "soul_sand", 0], ["soul-b", "soul_sand", 16],
    ["soul-c", "soul_sand", 17], ["mushroom", "mushroom_stem", 1],
  ]);
  const nowMs = BASE_TIME + 25;
  const preview = await compactSpatialDatabase({ databasePath });
  const applied = await compactSpatialDatabase({ databasePath, apply: true, nowMs });
  assert.deepEqual(applied.worlds, preview.worlds);
  assert.match(applied.backupPath ?? "", /\.pre-patch-compact-.*\.bak$/);
  assert.deepEqual((await compactSpatialDatabase({ databasePath: applied.backupPath! })).worlds, preview.worlds);
  const world = applied.worlds.find((row) => row.worldId === worldId);
  assert.deepEqual([world?.activeBefore, world?.activeAfter, world?.invalidRevoked, world?.siblingsFolded, world?.patchesUpdated],
    [12, 7, 2, 3, 5]);

  const repeated = await compactSpatialDatabase({ databasePath, apply: true, backup: false });
  assert.equal(repeated.backupPath, undefined);
  assert.deepEqual(repeated.worlds.map((report) => [
    report.invalidRevoked, report.siblingsFolded, report.patchesUpdated, report.alreadyCompactedPatches,
  ]), [[0, 0, 0, 2], [0, 0, 0, 5]]);
  const stored = await open(databasePath, worldId);
  try {
    const all = stored.facts.resources({ includeGone: true }).items;
    assert.equal(all.find(({ id }) => id === "stem-melon")?.revokedAt, nowMs);
    assert.equal(all.find(({ id }) => id === "stem-pumpkin")?.revokedAt, BASE_TIME + 100);
    assert.equal(all.find(({ id }) => id === "iron-sibling")?.revokedAt, BASE_TIME + 1);
    assert.equal(all.find(({ id }) => id === "iron-pivot")?.hostData?.owner, "kept");
  } finally {
    await stored.close();
  }

  await memory.initialize();
  assert.equal(memory.readDiagnostics().pendingChanges, false);
  const context = contextFor(memory);
  const search = () => memory.searchAnchors({ scope: context.spatialScope, query: "iron_ore" }, context);
  const [iron] = (await search()).anchors;
  assert.deepEqual([iron?.id, iron?.observedCount, iron?.span, iron?.approximateRadius],
    ["iron-pivot", 2, [7, 1, 1], 6]);
  for (const x of [0, 6]) {
    const observedAt = nowMs + x;
    const mined = await memory.ingestActionResult(actionResult({
      actionId: `mine-${x}`,
      target: { position: { x, y: 64, z: 0 } },
      observedEffects: [{
        kind: "block.identity", target: `${x},64,0`, observed: { name: "air" }, source: "readback", observedAt,
      }],
    }));
    assert.equal(mined.accepted, 1, JSON.stringify(mined));
  }
  assert.deepEqual((await search()).anchors, []);
  assert.equal((await memory.checkpoint()).factsCommitted, true);
  await memory.close();
  const reopened = await open(databasePath, worldId);
  try {
    assert.equal(reopened.facts.resources({ includeGone: true }).items.find(({ id }) => id === "iron-pivot")?.revoked, true);
  } finally {
    await reopened.close();
  }
});

test("a live WAL session can be previewed and prevents apply before a backup is made", async (t) => {
  const { databasePath, directory } = await temporaryDatabase(t);
  await seed(databasePath, "world", [["stem", "melon_stem", 0]]);
  const writer = await open(databasePath, "world");
  try {
    assert.equal((await compactSpatialDatabase({ databasePath })).worlds[0]?.invalidRevoked, 1);
    await assert.rejects(compactSpatialDatabase({ databasePath, apply: true }),
      /Stop the live session before --apply/);
    assert.equal(writer.facts.resources().items.length, 1);
    assert.deepEqual((await readdir(directory)).filter((name) => name.includes(".bak")), []);
  } finally {
    await writer.close();
  }
});

test("the Node CLI discovers databases, skips backups, and only mutates on explicit apply", async (t) => {
  const { databasePath, directory } = await temporaryDatabase(t);
  await seed(databasePath, "world", [["a", "oak_log", 0], ["b", "oak_log", 8]]);
  const archive = join(directory, "previous.bak");
  await mkdir(archive);
  await copyFile(databasePath, join(archive, "spatial.sqlite"));
  const script = "scripts/compact-spatial-resource-patches.mjs";
  const run = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.equal(status, 0, stderr);
    return stdout;
  };

  assert.match(run("--help"), /Usage:/);
  const preview = JSON.parse(run("--dry-run", "--data-dir", directory, "--db", databasePath, "--json"));
  assert.equal(preview.length, 1);
  assert.equal(preview[0].mode, "dry-run");
  assert.equal(preview[0].worlds[0].siblingsFolded, 1);
  const applied = JSON.parse(run("--apply", "--db", databasePath, "--json"));
  assert.equal(applied[0].mode, "apply");
  assert.deepEqual(applied[0].worlds, preview[0].worlds);
  assert.ok(applied[0].backupPath);
  const post = JSON.parse(run("--data-dir", directory, "--json"));
  assert.equal(post.length, 1);
  assert.equal(post[0].worlds[0].alreadyCompactedPatches, 1);
});

test("compaction pages past archived facts and respects pivot distance, tie order, and capacity", () => {
  const worldId = "world";
  const facts = new PersistentFactStore({ worldId });
  const insert = (id: string, label: string, sourceCell: ResourceAnchorFact["sourceCell"],
    observedAt: number, hostData?: ResourceAnchorFact["hostData"], revoked = false) =>
    facts.upsertResource({ id, worldId, label, dim: "overworld", sourceCell, observedAt, source: SOURCE, hostData, revoked });

  for (let x = 0; x < 501; x++) {
    insert(`archive-${x}`, "melon_stem", { x, y: 0, z: 0 }, BASE_TIME, undefined, true);
  }
  const left = { x: 0, y: 64, z: 0 };
  const right = { x: 10, y: 64, z: 0 };
  const oneCell = { patchVersion: 1, mergeRadius: 6, count: 1, offsetsB64: "MEY=" };
  insert("z-left", "iron_ore", left, BASE_TIME, oneCell);
  insert("a-right", "iron_ore", right, BASE_TIME, oneCell);
  insert("center", "iron_ore", { x: 5, y: 64, z: 0 }, BASE_TIME + 1);
  insert("near-left", "iron_ore", { x: 4, y: 64, z: 0 }, BASE_TIME + 1);
  insert("outside", "iron_ore", { x: 17, y: 64, z: 0 }, BASE_TIME + 1,
    { patchVersion: 1, count: 1, offsetsB64: "AAA=" });

  insert("fractional", "iron_ore", { x: 3.5, y: 64, z: 0 }, BASE_TIME + 2);

  const pivot = { x: 50, y: 64, z: 0 };
  const members = Array.from({ length: 4096 }, (_, i) => ({
    x: pivot.x + i % 16 - 8, y: pivot.y + (i >> 4) % 16 - 8, z: (i >> 8) - 8,
  }));
  insert("full", "oak_log", pivot, BASE_TIME, {
    patchVersion: 1, mergeRadius: 16, count: 4096, offsetsB64: packPatchOffsets(pivot, members),
  });
  insert("near-full", "oak_log", { x: 50, y: 64, z: 8 }, BASE_TIME + 1);

  const minedPivot = { x: 100, y: 64, z: 0 };
  const withoutPivot = members.filter(({ x, y, z }) => x !== 50 || y !== 64 || z !== 0)
    .map(({ x, y, z }) => ({ x: x + 50, y, z }));
  insert("reserved", "oak_log", minedPivot, BASE_TIME, {
    patchVersion: 1, mergeRadius: 16, count: 4095, offsetsB64: packPatchOffsets(minedPivot, withoutPivot),
  });
  insert("near-reserved", "oak_log", { x: 100, y: 64, z: 8 }, BASE_TIME + 1);

  const report = compactFactStoreResources(facts, worldId);
  assert.deepEqual([report.activeBefore, report.activeAfter, report.siblingsFolded,
    report.patchesUpdated, report.alreadyCompactedPatches], [10, 8, 2, 6, 2]);
  assert.deepEqual(facts.resources({ worldId }).items.map(({ id, hostData }) => [id, hostData?.count]), [
    ["a-right", 2], ["fractional", 1], ["full", 4096], ["near-full", 1], ["near-reserved", 1], ["outside", 1], ["reserved", 4095], ["z-left", 2],
  ]);
  assert.equal(facts.resources({ worldId }).items.find(({ id }) => id === "a-right")?.hostData?.offsetsB64, "6zAwRg==");
});

test("discovery handles empty files and worlds without checkpoints", async (t) => {
  const { databasePath } = await temporaryDatabase(t);
  const db = new Database(databasePath);
  db.close();
  assert.deepEqual(discoverSpatialDatabaseWorlds(databasePath), []);
  assert.deepEqual((await compactSpatialDatabase({ databasePath, apply: true })).worlds, []);
  const legacy = new Database(databasePath);
  try {
    legacy.exec("CREATE TABLE fact_domain (world_id TEXT); INSERT INTO fact_domain VALUES ('domain-only')");
  } finally {
    legacy.close();
  }
  assert.deepEqual(discoverSpatialDatabaseWorlds(databasePath), [{ worldId: "domain-only", gameVersion: "1.20.1" }]);
  assert.equal((await compactSpatialDatabase({ databasePath })).worlds[0]?.activeBefore, 0);
});

test("apply preserves a backup that already exists at the requested destination", async (t) => {
  const { databasePath, directory } = await temporaryDatabase(t);
  await seed(databasePath, "world", [["stem", "melon_stem", 0]]);
  const backupPath = join(directory, "operator-backup.sqlite.bak");
  const options = { databasePath, backupPath, apply: true };
  assert.equal((await compactSpatialDatabase(options)).backupPath, backupPath);
  const original = await readFile(backupPath);
  await assert.rejects(compactSpatialDatabase(options), { code: "EEXIST" });
  assert.deepEqual(await readFile(backupPath), original);
});

test("a deferred fact checkpoint is reported as a failed apply", async (t) => {
  const { databasePath } = await temporaryDatabase(t);
  const worldId = "world";
  const dim = "overworld";
  const pos = { x: 0, y: 64, z: 0 };
  const session = await openSpatialSession({ databasePath, worldId, gameVersion: "1.20.1" });
  try {
    const observation = {
      worldId, dim, pos, state: { name: "iron_ore", properties: {} }, observedAt: BASE_TIME, stateComplete: true,
      evidence: "seen", source: "vision", sessionId: SOURCE.sessionId, sequence: 1,
    } as const;
    session.voxel.beginSession(observation.sessionId);
    session.voxel.observe(observation);
    const cell = session.voxel.cellAt(dim, 0, 64, 0);
    assert.equal(cell.observed, true);
    session.facts.upsertResource({
      id: "stale-source", worldId, dim, label: "iron_ore", sourceCell: pos, sourceCellVersion: cell.evidence.revision,
      observedAt: BASE_TIME, source: SOURCE, revoked: false,
    });
    assert.equal((await session.checkpoint()).factsCommitted, true);
    session.voxel.observe({
      ...observation, state: { name: "air", properties: {} }, observedAt: BASE_TIME + 1, sequence: 2,
    });
    await session.checkpoint();
  } finally {
    await session.close();
  }

  await assert.rejects(compactSpatialDatabase({ databasePath, apply: true }),
    /Spatial facts were not committed for world world \(stale-source: source_version_mismatch\).*Pre-compaction backup/);
  assert.equal((await compactSpatialDatabase({ databasePath })).worlds[0]?.patchesUpdated, 1);
});
