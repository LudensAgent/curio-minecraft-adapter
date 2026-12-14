import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  formatExplosionCratersObservation,
  loadExplosionCraters,
  reconcileExplosionCraters,
  recordExplosionCrater,
  saveExplosionCraters,
  type TrackedExplosionCrater,
} from "../src/spatial/explosion-craters.ts";

test("recordExplosionCrater filters tiny blasts, merges nearby craters, and enforces per-dimension cap", () => {
  let craters: readonly TrackedExplosionCrater[] = [];

  // Ignored: tiny explosion / unknown dimension
  craters = recordExplosionCrater(craters, {
    dimension: "overworld",
    position: { x: 90, y: 80, z: 45 },
    affectedBlockCount: 3,
    recordedAt: 100,
  });
  craters = recordExplosionCrater(craters, {
    dimension: "unknown",
    position: { x: 90, y: 80, z: 45 },
    affectedBlockCount: 200,
    recordedAt: 101,
  });
  assert.equal(craters.length, 0);

  // Recorded with explicit affectedBlocks
  craters = recordExplosionCrater(craters, {
    dimension: "overworld",
    position: { x: 94, y: 80, z: 44 },
    affectedBlockCount: 240,
    affectedBlocks: [
      { x: 92, y: 76, z: 43 },
      { x: 95, y: 80, z: 46 },
      { x: 94, y: 77, z: 44 },
      { x: 93, y: 78, z: 45 },
    ],
    recordedAt: 200,
  });
  assert.equal(craters.length, 1);
  assert.deepEqual(craters[0]!.bounds, {
    min: { x: 92, y: 76, z: 43 },
    max: { x: 95, y: 80, z: 46 },
  });

  // Nearby explosion within 5 blocks merges and deepens floorY
  craters = recordExplosionCrater(craters, {
    dimension: "overworld",
    position: { x: 92, y: 79, z: 46 },
    affectedBlockCount: 180,
    affectedBlocks: [
      { x: 90, y: 74, z: 45 },
      { x: 93, y: 81, z: 48 },
      { x: 91, y: 75, z: 46 },
      { x: 92, y: 76, z: 47 },
    ],
    recordedAt: 300,
  });
  assert.equal(craters.length, 1);
  assert.equal(craters[0]!.floorY, 74);
  assert.equal(craters[0]!.rimY, 81);
  assert.deepEqual(craters[0]!.bounds, {
    min: { x: 90, y: 74, z: 43 },
    max: { x: 95, y: 81, z: 48 },
  });

  // Other dimension is isolated; cap at 8 in overworld
  craters = recordExplosionCrater(craters, {
    dimension: "the_nether",
    position: { x: 10, y: 78, z: -12 },
    affectedBlockCount: 40,
    radius: 3,
    recordedAt: 350,
  });
  for (let i = 0; i < 10; i += 1) {
    craters = recordExplosionCrater(craters, {
      dimension: "overworld",
      position: { x: 200 + i * 20, y: 70, z: 0 },
      affectedBlockCount: 50,
      radius: 3,
      recordedAt: 400 + i,
    });
  }
  assert.equal(craters.filter((c) => c.dimension === "overworld").length, 8);
  assert.equal(craters.filter((c) => c.dimension === "the_nether").length, 1);
});

test("reconcileExplosionCraters reports open craters, auto-resolves backfilled craters, and stays quiet on unobserved ones", () => {
  const crater: TrackedExplosionCrater = {
    id: "overworld:94,80,45",
    dimension: "overworld",
    center: { x: 94, y: 80, z: 45 },
    bounds: { min: { x: 93, y: 77, z: 44 }, max: { x: 95, y: 80, z: 46 } },
    rimY: 80,
    floorY: 77,
    recordedAt: 1000,
    affectedBlockCount: 120,
  };
  const netherCrater: TrackedExplosionCrater = {
    id: "the_nether:10,78,-12",
    dimension: "the_nether",
    center: { x: 10, y: 78, z: -12 },
    bounds: { min: { x: 9, y: 76, z: -13 }, max: { x: 11, y: 78, z: -11 } },
    rimY: 78,
    floorY: 76,
    recordedAt: 900,
    affectedBlockCount: 40,
  };

  const cases = [
    {
      name: "observed open crater with minecraft: prefix emits factual summary with siteBounds",
      blockFor: (_y: number) => ({ status: "observed" as const, block: "minecraft:air" }),
      expectRetained: 2,
      expectMutated: false,
      expectSummary: /Observed unrepaired explosion crater\(s\) \(overworld\): 1 crater\(s\) — @\(94,80,45\).*rim y=80, floor y=77, siteBounds min=\(93,77,44\) max=\(95,81,46\)/,
    },
    {
      name: "observed crater with null block label still counts as open",
      blockFor: (_y: number) => ({ status: "observed" as const, block: null }),
      expectRetained: 2,
      expectMutated: false,
      expectSummary: /Observed unrepaired explosion crater\(s\) \(overworld\): 1 crater\(s\)/,
    },
    {
      name: "backfilled crater auto-resolves and clears signal while keeping other dimensions",
      blockFor: (_y: number) => ({ status: "observed" as const, block: "dirt" }),
      expectRetained: 1,
      expectMutated: true,
      expectSummary: null,
    },
    {
      name: "unobserved distant crater is retained silently without emitting noise",
      blockFor: (_y: number) => ({ status: "unobserved" as const, block: null }),
      expectRetained: 2,
      expectMutated: false,
      expectSummary: null,
    },
  ] as const;

  for (const row of cases) {
    const reconciled = reconcileExplosionCraters(
      [crater, netherCrater],
      "overworld",
      (positions) => ({ facts: positions.map((p) => row.blockFor(p.y)) })
    );
    assert.equal(reconciled.retained.length, row.expectRetained, row.name);
    assert.equal(reconciled.mutated, row.expectMutated, row.name);
    const summary = formatExplosionCratersObservation("overworld", reconciled.active);
    if (row.expectSummary === null) {
      assert.equal(summary, null, row.name);
    } else {
      assert.match(summary ?? "", row.expectSummary, row.name);
    }
  }

  // More than 3 active craters truncates display to 3 with (+N more) sorted newest-first.
  const many = [1, 2, 3, 4].map((idx) => ({
    ...crater,
    id: `overworld:${idx * 20},80,45`,
    center: { x: idx * 20, y: 80, z: 45 },
    bounds: { min: { x: idx * 20 - 1, y: 77, z: 44 }, max: { x: idx * 20 + 1, y: 80, z: 46 } },
    recordedAt: 1000 + idx * 100,
  }));
  const multi = reconcileExplosionCraters(many, "overworld", (positions) => ({
    facts: positions.map(() => ({ status: "observed" as const, block: "air" })),
  }));
  const multiSummary = formatExplosionCratersObservation("overworld", multi.active);
  assert.match(multiSummary ?? "", /^Observed unrepaired explosion crater\(s\) \(overworld\): 4 crater\(s\) — @\(80,80,45\).*\(\+1 more\)$/);
});

test("saveExplosionCraters and loadExplosionCraters round-trip and tolerate missing/corrupt files", () => {
  const dir = mkdtempSync(join(tmpdir(), "ludens-craters-"));
  try {
    const filePath = join(dir, "explosion-craters.json");
    assert.deepEqual(loadExplosionCraters(filePath), []);

    const sample: readonly TrackedExplosionCrater[] = [
      {
        id: "overworld:94,80,45",
        dimension: "overworld",
        center: { x: 94, y: 80, z: 45 },
        bounds: { min: { x: 92, y: 76, z: 43 }, max: { x: 96, y: 80, z: 47 } },
        rimY: 80,
        floorY: 76,
        recordedAt: 5000,
        affectedBlockCount: 200,
      },
    ];
    saveExplosionCraters(filePath, sample);
    assert.deepEqual(loadExplosionCraters(filePath), sample);

    // Non-array JSON and mixed malformed entries are filtered gracefully.
    writeFileSync(filePath, JSON.stringify({ not: "an-array" }), "utf8");
    assert.deepEqual(loadExplosionCraters(filePath), []);

    writeFileSync(
      filePath,
      JSON.stringify([
        null,
        { id: "bad-center", dimension: "overworld", center: null },
        { id: "bad-float", dimension: "overworld", center: { x: 1.5, y: 70, z: 0 } },
        sample[0],
      ]),
      "utf8"
    );
    assert.deepEqual(loadExplosionCraters(filePath), sample);

    writeFileSync(filePath, "{not-valid-json", "utf8");
    assert.deepEqual(loadExplosionCraters(filePath), []);

    // Best-effort save never throws even when target path is an existing directory.
    assert.doesNotThrow(() => saveExplosionCraters(dir, sample));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recordExplosionCrater and reconcileExplosionCraters track exact destroyed solid cells without counting hillside sky air", () => {
  // 1. Mid-air or stone-impact blast with 0 destroyed solid blocks is ignored even when affectedBlockCount is huge.
  let craters = recordExplosionCrater([], {
    dimension: "overworld",
    position: { x: 100, y: 74, z: 30 },
    affectedBlockCount: 280,
    destroyedBlocks: [],
    recordedAt: 1000,
  });
  assert.equal(craters.length, 0);

  // 2. Hillside Creeper blast: 312 packet offsets (mostly sky air), only 8 real solid blocks destroyed across y=71..74.
  const destroyed = [
    { x: 100, y: 71, z: 30 },
    { x: 101, y: 71, z: 30 },
    { x: 100, y: 72, z: 30 },
    { x: 101, y: 72, z: 30 },
    { x: 102, y: 72, z: 31 },
    { x: 102, y: 73, z: 31 },
    { x: 103, y: 73, z: 32 },
    { x: 103, y: 74, z: 32 },
  ];
  craters = recordExplosionCrater([], {
    dimension: "overworld",
    position: { x: 101, y: 74, z: 31 },
    affectedBlockCount: 312,
    destroyedBlocks: [...destroyed, destroyed[0]!], // includes duplicate
    recordedAt: 2000,
  });
  assert.equal(craters.length, 1);
  assert.equal(craters[0]!.destroyedCells?.length, 8);
  assert.equal(craters[0]!.affectedBlockCount, 8);
  assert.equal(craters[0]!.floorY, 71);
  assert.equal(craters[0]!.rimY, 74);

  // Reconciling reads ONLY those 8 destroyed cells (never the surrounding hillside sky air!).
  let queriedCount = 0;
  const open = reconcileExplosionCraters(craters, "overworld", (positions) => {
    queriedCount = positions.length;
    return { facts: positions.map(() => ({ status: "observed" as const, block: "air" })) };
  });
  assert.equal(queriedCount, 8);
  assert.equal(open.active.length, 1);
  assert.equal(open.active[0]!.openCells, 8);

  // Backfilling those 8 solid cells resolves the crater immediately even though hillside air above remains air.
  const filledKeys = new Set(destroyed.map((c) => `${c.x},${c.y},${c.z}`));
  const resolved = reconcileExplosionCraters(craters, "overworld", (positions) => ({
    facts: positions.map((p) => ({
      status: "observed" as const,
      block: filledKeys.has(`${p.x},${p.y},${p.z}`) ? "dirt" : "air",
    })),
  }));
  assert.equal(resolved.retained.length, 0);
  assert.equal(resolved.active.length, 0);
  assert.equal(resolved.mutated, true);

  // Nearby second blast with destroyedBlocks merges and deduplicates destroyedCells cleanly.
  const merged = recordExplosionCrater(craters, {
    dimension: "overworld",
    position: { x: 102, y: 73, z: 31 },
    affectedBlockCount: 150,
    destroyedBlocks: [
      { x: 103, y: 74, z: 32 },
      { x: 104, y: 74, z: 32 },
      { x: 104, y: 75, z: 32 },
    ],
    recordedAt: 3000,
  });
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.destroyedCells?.length, 10);
  assert.equal(merged[0]!.rimY, 75);

  // Persistence round-trip preserves destroyedCells.
  const dir = mkdtempSync(join(tmpdir(), "ludens-craters-cells-"));
  try {
    const filePath = join(dir, "explosion-craters.json");
    saveExplosionCraters(filePath, merged);
    assert.deepEqual(loadExplosionCraters(filePath), merged);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcileExplosionCraters filters distant craters by actor proximity while retaining them and formats openY ranges", () => {
  const crater: TrackedExplosionCrater = {
    id: "overworld:94,79,45",
    dimension: "overworld",
    center: { x: 94, y: 79, z: 45 },
    bounds: { min: { x: 93, y: 77, z: 44 }, max: { x: 95, y: 80, z: 46 } },
    rimY: 80,
    floorY: 77,
    recordedAt: 1000,
    affectedBlockCount: 6,
    destroyedCells: [
      { x: 93, y: 77, z: 45 },
      { x: 94, y: 77, z: 45 },
      { x: 95, y: 77, z: 45 },
      { x: 94, y: 79, z: 45 },
    ],
  };

  const cases = [
    {
      name: "nearby actor emits active crater with openY span when multiple heights are open",
      actorPosition: { x: 100, y: 80, z: 50 },
      blockFor: (_y: number) => ({ status: "observed" as const, block: "air" }),
      expectActive: 1,
      expectSummary: /floor y=77, siteBounds min=\(93,77,44\) max=\(95,81,46\), openY=77\.\.79/,
    },
    {
      name: "single open height omits redundant openY span",
      actorPosition: { x: 95, y: 79, z: 46 },
      blockFor: (y: number) => ({ status: "observed" as const, block: y === 77 ? "air" : "dirt" }),
      expectActive: 1,
      expectSummary: /floor y=77, siteBounds min=\(93,77,44\) max=\(95,81,46\)\)$/,
    },
    {
      name: "horizontally distant actor suppresses crater without discarding it",
      actorPosition: { x: 140, y: 79, z: 45 },
      blockFor: (_y: number) => ({ status: "observed" as const, block: "air" }),
      expectActive: 0,
      expectSummary: null,
    },
    {
      name: "vertically distant underground actor suppresses surface crater while retaining it",
      actorPosition: { x: 94, y: 40, z: 45 },
      blockFor: (_y: number) => ({ status: "observed" as const, block: "air" }),
      expectActive: 0,
      expectSummary: null,
    },
  ] as const;

  for (const row of cases) {
    const reconciled = reconcileExplosionCraters(
      [crater],
      "overworld",
      (positions) => ({ facts: positions.map((p) => row.blockFor(p.y)) }),
      { actorPosition: row.actorPosition }
    );
    assert.equal(reconciled.retained.length, 1, `${row.name}: crater must remain retained`);
    assert.equal(reconciled.mutated, false, row.name);
    assert.equal(reconciled.active.length, row.expectActive, row.name);
    const summary = formatExplosionCratersObservation("overworld", reconciled.active);
    if (row.expectSummary === null) {
      assert.equal(summary, null, row.name);
    } else {
      assert.match(summary ?? "", row.expectSummary, row.name);
    }
  }
});
