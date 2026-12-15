/**
 * P2: bounded vision evidence through the real B08 spatial owner.
 *
 * The cases use the fixed SQLite backend and read every write back through the
 * real `readWindow`. They pin: surface evidence, occupied -> air updates,
 * air candidates that must stay unknown, scope/epoch re-checks, dedupe and the
 * batch capacity split.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  bindSpatialSourceContext,
  createMinecraftSpatialMemory,
  ingestVisionBatch,
  readSpatialVisionCell,
} from "../src/spatial/memory.ts";
import type {
  MinecraftSpatialMemoryConfig,
  MinecraftSpatialVisionBatch,
} from "../src/spatial/types.ts";
import {
  ADAPTER_OWNER_ID,
  ADAPTER_WORLD_IDENTITY,
  blockObservation,
  contextFor,
  createSpatialHarness,
  EPOCH,
  GENERATION,
  snapshotOf,
  WORLD_ID,
} from "./fixtures/spatial-fixtures.ts";

const ENV = "fixture-env:overworld";

function surface(
  x: number,
  y: number,
  z: number,
  name: string,
  observedAt: number
): MinecraftSpatialVisionBatch["surfaces"][number] {
  return {
    position: { x, y, z },
    name,
    properties: {},
    observedAt,
  };
}

function air(
  x: number,
  y: number,
  z: number,
  observedAt: number
): MinecraftSpatialVisionBatch["air"][number] {
  return { position: { x, y, z }, observedAt };
}

function batch(
  overrides: Partial<MinecraftSpatialVisionBatch> = {}
): MinecraftSpatialVisionBatch {
  return {
    online: true,
    gaps: 0,
    worldIdentity: ADAPTER_WORLD_IDENTITY,
    worldGeneration: GENERATION,
    ownerId: ADAPTER_OWNER_ID,
    dimension: "overworld",
    sourceEpoch: EPOCH,
    environmentRevision: ENV,
    surfaces: [],
    air: [],
    ...overrides,
  };
}

async function readCells(
  memory: Awaited<ReturnType<typeof createSpatialHarness>>["memory"],
  min: readonly [number, number, number],
  max: readonly [number, number, number]
) {
  const context = contextFor(memory);
  return memory.readWindow(
    {
      scope: context.spatialScope,
      target: {
        kind: "metric-window",
        bounds: {
          kind: "bounds-3d",
          frameRef: context.spatialScope.frameRef,
          min,
          max,
        },
      },
      fields: ["occupancy", "material"],
      limits: {
        maxElements: 100,
        maxPartitions: 10,
        maxSnapshotBytes: 1_000_000,
        maxResultBytes: 1_000_000,
        timeoutMs: 5_000,
      },
    },
    context
  );
}

async function harness(options: {
  readonly adapterOwnerId?: string;
  readonly environmentRevision?: string;
} = {}) {
  const harnessed = await createSpatialHarness({
    adapterOwnerId: options.adapterOwnerId ?? ADAPTER_OWNER_ID,
    environmentRevision: options.environmentRevision ?? ENV,
  });
  await harnessed.memory.initialize();
  bindSpatialSourceContext(
    harnessed.memory,
    EPOCH,
    options.environmentRevision ?? ENV,
    "overworld"
  );
  return harnessed;
}

test("a surface batch writes observed evidence and an unoccupied air candidate stays unknown", async () => {
  const { memory, dispose } = await harness();
  try {
    const report = await ingestVisionBatch(memory, 
      batch({
        surfaces: [surface(1, 64, 0, "stone", 1_500)],
        air: [air(2, 64, 0, 1_600)],
      })
    );
    assert.equal(report.ok, true, JSON.stringify(report.rejections));
    assert.equal(report.accepted, 1);
    assert.equal(report.surfacesAccepted, 1);
    assert.equal(report.airAccepted, 0);
    assert.equal(report.airSkipped, 1);
    assert.equal(report.changedCells, 1);

    const read = await readCells(memory, [1, 64, 0], [2, 64, 0]);
    assert.equal(read.snapshot.coverage.observedOccupied, 1);
    assert.equal(read.snapshot.coverage.observedEmpty, 0);
    assert.equal(read.snapshot.coverage.unknown, 1);
    const stone = read.snapshot.elements.find(
      (element) =>
        element.coordinates[0] === 1 &&
        element.coordinates[1] === 64 &&
        element.coordinates[2] === 0
    );
    assert.equal(stone?.material, "stone");
  } finally {
    await dispose();
  }
});

test("a later air read updates an occupied resident cell; an older read is skipped", async () => {
  const { memory, dispose } = await harness();
  try {
    const seeded = await memory.ingestSnapshot(
      snapshotOf([blockObservation({ x: 1, y: 64, z: 0 }, "stone", {
        observedAt: 1_000,
      })])
    );
    assert.equal(seeded.accepted, 1);

    const older = await ingestVisionBatch(memory, 
      batch({ air: [air(1, 64, 0, 900)] })
    );
    assert.equal(older.airAccepted, 0);
    assert.equal(older.airSkipped, 1);
    const stillStone = await readCells(memory, [1, 64, 0], [1, 64, 0]);
    assert.equal(stillStone.snapshot.coverage.observedOccupied, 1);

    const update = await ingestVisionBatch(memory, 
      batch({ air: [air(1, 64, 0, 2_000)] })
    );
    assert.equal(update.airAccepted, 1);
    assert.equal(update.airSkipped, 0);
    const empty = await readCells(memory, [1, 64, 0], [1, 64, 0]);
    assert.equal(empty.snapshot.coverage.observedEmpty, 1);
    assert.equal(empty.snapshot.elements[0]?.material, "air");
  } finally {
    await dispose();
  }
});

test("air candidates in never-observed cells do not create a section or an empty claim", async () => {
  const { memory, dispose } = await harness();
  try {
    const report = await ingestVisionBatch(memory, 
      batch({ air: [air(40, 64, 40, 2_000)] })
    );
    assert.equal(report.airAccepted, 0);
    assert.equal(report.airSkipped, 1);
    const read = await readCells(memory, [40, 64, 40], [40, 64, 40]);
    assert.equal(read.snapshot.coverage.unknown, 1);
    assert.equal(read.snapshot.coverage.observedEmpty, 0);
  } finally {
    await dispose();
  }
});

test("surfaces are deduplicated by newest read time", async () => {
  const { memory, dispose } = await harness();
  try {
    const report = await ingestVisionBatch(memory, 
      batch({
        surfaces: [
          surface(1, 64, 0, "dirt", 1_000),
          surface(1, 64, 0, "stone", 2_000),
        ],
      })
    );
    assert.equal(report.accepted, 1);
    assert.equal(report.surfacesAccepted, 1);
    const read = await readCells(memory, [1, 64, 0], [1, 64, 0]);
    assert.equal(read.snapshot.elements[0]?.material, "stone");
  } finally {
    await dispose();
  }
});

test("a wrong world, generation, owner, epoch, environment or dimension is rejected before writing", async () => {
  const { memory, dispose } = await harness();
  try {
    const cases: readonly [Partial<MinecraftSpatialVisionBatch>, string][] = [
      [{ worldIdentity: "another-world" }, "world_mismatch"],
      [{ worldGeneration: "another-generation" }, "generation_mismatch"],
      [{ ownerId: "another-owner" }, "world_mismatch"],
      [{ sourceEpoch: EPOCH + 1 }, "stale_epoch"],
      [{ environmentRevision: "another-env" }, "stale_epoch"],
      [{ dimension: "unknown" }, "dimension_unknown"],
      [
        {
          surfaces: [
            { position: { x: 1, y: 64, z: 0 }, name: "", properties: {}, observedAt: 1_000 },
          ],
        },
        "malformed",
      ],
      [
        {
          surfaces: [
            {
              position: { x: 1.5, y: 64, z: 0 },
              name: "stone",
              properties: {},
              observedAt: 1_000,
            },
          ],
        },
        "malformed",
      ],
      [
        {
          surfaces: [
            {
              position: { x: 1, y: 64, z: 0 },
              name: "stone",
              properties: {},
              observedAt: Number.NaN,
            },
          ],
        },
        "malformed",
      ],
    ];
    for (const [overrides, code] of cases) {
      const report = await ingestVisionBatch(memory, 
        batch({
          ...overrides,
          surfaces: overrides.surfaces ?? [surface(1, 64, 0, "stone", 1_000)],
        })
      );
      assert.equal(report.ok, false, JSON.stringify(overrides));
      assert.equal(report.accepted, 0, JSON.stringify(overrides));
      assert.equal(
        report.rejections.some((rejection) => rejection.code === code),
        true,
        `${JSON.stringify(overrides)} -> ${JSON.stringify(report.rejections)}`
      );
    }
    const read = await readCells(memory, [1, 64, 0], [1, 64, 0]);
    assert.equal(read.snapshot.coverage.unknown, 1);
  } finally {
    await dispose();
  }
});

test("the write batch prioritizes air updates and bounds the surface overflow", async () => {
  const { memory, dispose } = await harness();
  try {
    await memory.ingestSnapshot(
      snapshotOf([
        blockObservation({ x: 1, y: 64, z: 0 }, "stone", { observedAt: 1_000 }),
        blockObservation({ x: 2, y: 64, z: 0 }, "stone", { observedAt: 1_000 }),
      ])
    );
    const report = await ingestVisionBatch(memory, 
      batch({
        air: [air(1, 64, 0, 2_000), air(2, 64, 0, 2_000)],
        surfaces: [
          surface(3, 64, 0, "dirt", 2_000),
          surface(4, 64, 0, "dirt", 2_000),
        ],
        maxWrites: 2,
        maxAirUpdates: 1,
      })
    );
    assert.equal(report.airAccepted, 1);
    assert.equal(report.airOverflow, 1);
    assert.equal(report.surfacesAccepted, 1);
    assert.equal(report.surfaceOverflow, 1);
    const read = await readCells(memory, [1, 64, 0], [4, 64, 0]);
    assert.equal(read.snapshot.coverage.observedEmpty, 1);
    assert.equal(read.snapshot.coverage.observedOccupied, 2);
    assert.equal(read.snapshot.coverage.unknown, 1);
  } finally {
    await dispose();
  }
});

test("an epoch change queued behind an in-flight ingest rejects the old batch", async () => {
  const { memory, dispose } = await harness();
  try {
    const pending = ingestVisionBatch(memory, 
      batch({ surfaces: [surface(1, 64, 0, "stone", 1_500)] })
    );
    bindSpatialSourceContext(
      memory,
      EPOCH + 1,
      "fixture-env:overworld:next",
      "overworld"
    );
    const report = await pending;
    assert.equal(report.ok, false);
    assert.equal(report.accepted, 0);
    assert.equal(report.rejections[0]?.code, "stale_epoch");
    assert.equal(
      memory.createScope("overworld").environmentRevision,
      "fixture-env:overworld:next"
    );
    assert.equal(
      memory.createWorldBinding().environmentRevision,
      "fixture-env:overworld:next"
    );
    const read = await readCells(memory, [1, 64, 0], [1, 64, 0]);
    assert.equal(read.snapshot.coverage.unknown, 1);
  } finally {
    await dispose();
  }
});

test("a scope change during a pending section load blocks the old batch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-vision-race-"));
  const config: MinecraftSpatialMemoryConfig = {
    databasePath: join(directory, "spatial.sqlite"),
    sourceEpoch: EPOCH,
    sessionId: "race-session",
    world: {
      worldId: WORLD_ID,
      generation: GENERATION,
      adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
    },
    adapterOwnerId: ADAPTER_OWNER_ID,
    environmentRevision: ENV,
  };
  const first = createMinecraftSpatialMemory(config);
  let second: ReturnType<typeof createMinecraftSpatialMemory> | null = null;
  try {
    await first.initialize();
    await first.ingestSnapshot(
      snapshotOf([
        blockObservation({ x: 40, y: 64, z: 40 }, "stone", {
          observedAt: 1_000,
        }),
      ])
    );
    await first.checkpoint();
    await first.close();

    second = createMinecraftSpatialMemory(config);
    await second.initialize();
    bindSpatialSourceContext(second, EPOCH, ENV, "overworld");
    const pending = ingestVisionBatch(second,
      batch({ surfaces: [surface(40, 64, 40, "dirt", 3_000)] })
    );
    await new Promise((resolve) => setImmediate(resolve));
    bindSpatialSourceContext(
      second,
      EPOCH + 1,
      "fixture-env:overworld:next",
      "overworld"
    );
    const report = await pending;
    assert.equal(report.ok, false);
    assert.equal(report.accepted, 0);
    assert.equal(report.rejections[0]?.code, "stale_epoch");

    const read = await readCells(second, [40, 64, 40], [40, 64, 40]);
    assert.equal(read.snapshot.elements[0]?.material, "stone");
    assert.equal(read.snapshot.observedAt, 1_000);
  } finally {
    await second?.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

test("an already-observed air cell is not rewritten", async () => {
  const { memory, dispose } = await harness();
  try {
    await memory.ingestSnapshot(
      snapshotOf([blockObservation({ x: 1, y: 64, z: 0 }, "air", {
        observedAt: 1_000,
      })])
    );
    const report = await ingestVisionBatch(memory, 
      batch({ air: [air(1, 64, 0, 2_000)] })
    );
    assert.equal(report.airAccepted, 0);
    assert.equal(report.airSkipped, 1);
  } finally {
    await dispose();
  }
});

test("equal-time duplicate surfaces keep the later batch entry", async () => {
  const { memory, dispose } = await harness();
  try {
    const report = await ingestVisionBatch(memory, 
      batch({
        surfaces: [
          surface(1, 64, 0, "dirt", 2_000),
          surface(1, 64, 0, "stone", 2_000),
        ],
      })
    );
    assert.equal(report.accepted, 1);
    const read = await readCells(memory, [1, 64, 0], [1, 64, 0]);
    assert.equal(read.snapshot.elements[0]?.material, "stone");
  } finally {
    await dispose();
  }
});

test("malformed surfaces are rejected without hiding a valid surface", async () => {
  const { memory, dispose } = await harness();
  try {
    const report = await ingestVisionBatch(memory, 
      batch({
        surfaces: [
          {
            position: { x: 1, y: 64, z: 0 },
            name: "stone",
            properties: "axis" as unknown as Record<string, string>,
            observedAt: 1_000,
          },
          {
            position: { x: 1, y: 64, z: 0 },
            name: "stone",
            properties: { axis: {} } as unknown as Record<string, string>,
            observedAt: 1_000,
          },
          {
            position: { x: 1, y: 64, z: 0 },
            name: "stone",
            properties: [] as unknown as Record<string, string>,
            observedAt: 1_000,
          },
          {
            position: { x: 2, y: 64, z: 0 },
            name: "dirt",
            properties: { axis: 3 } as unknown as Record<string, string>,
            observedAt: 1_000,
          },
        ],
        air: [
          { position: { x: 1.5, y: 64, z: 0 }, observedAt: 1_000 },
          { position: { x: 3, y: 64, z: 0 }, observedAt: Number.NaN },
        ],
      })
    );
    assert.equal(report.ok, false);
    assert.equal(report.accepted, 1);
    assert.equal(report.surfacesAccepted, 1);
    assert.equal(
      report.rejections
        .filter((rejection) => rejection.code === "malformed")
        .reduce((total, rejection) => total + rejection.count, 0),
      5,
      JSON.stringify(report.rejections)
    );
  } finally {
    await dispose();
  }
});

test("invalid batch capacity and a non-open lifecycle are rejected", async () => {
  const idleHarness = await createSpatialHarness({
    adapterOwnerId: ADAPTER_OWNER_ID,
    environmentRevision: ENV,
  });
  try {
    const idle = await ingestVisionBatch(idleHarness.memory, batch());
    assert.equal(idle.rejections[0]?.code, "not_initialized");
  } finally {
    await idleHarness.dispose();
  }

  const { memory, dispose } = await harness();
  try {
    for (const overrides of [
      { maxWrites: 0 },
      { maxWrites: 5000 },
      { maxAirUpdates: -1 },
      { maxAirUpdates: 5000 },
      { maxWrites: 2, maxAirUpdates: 3 },
    ] satisfies Partial<MinecraftSpatialVisionBatch>[]) {
      const report = await ingestVisionBatch(memory, batch(overrides));
      assert.equal(report.ok, false, JSON.stringify(overrides));
      assert.equal(report.rejections[0]?.code, "malformed");
    }

    const queued = ingestVisionBatch(memory, 
      batch({ surfaces: [surface(1, 64, 0, "stone", 1_000)] })
    );
    const closing = memory.close();
    const report = await queued;
    assert.equal(report.ok, false);
    assert.equal(report.rejections[0]?.code, "closed");
    await closing;

    const afterClose = await ingestVisionBatch(memory, batch());
    assert.equal(afterClose.rejections[0]?.code, "closed");
  } finally {
    await dispose();
  }
});

test("a missing property set, a missing position and a non-object batch stay explicit", async () => {
  const { memory, dispose } = await harness();
  try {
    const report = await ingestVisionBatch(memory, 
      batch({
        surfaces: [
          {
            position: null as unknown as { x: number; y: number; z: number },
            name: "stone",
            properties: {},
            observedAt: 1_000,
          },
          {
            position: "cell" as unknown as { x: number; y: number; z: number },
            name: "stone",
            properties: {},
            observedAt: 1_000,
          },
          {
            position: { x: 5, y: 64, z: 0 },
            name: "stone",
            properties: null,
            observedAt: 1_000,
          },
        ],
      })
    );
    assert.equal(report.ok, false);
    assert.equal(report.surfacesAccepted, 1);
    const read = await readCells(memory, [5, 64, 0], [5, 64, 0]);
    assert.equal(read.snapshot.elements[0]?.material, "stone");

    const nullBatch = await ingestVisionBatch(memory, 
      null as unknown as MinecraftSpatialVisionBatch
    );
    assert.equal(nullBatch.rejections[0]?.code, "malformed");
    const badArrays = await ingestVisionBatch(memory, 
      batch({ surfaces: "x" as unknown as [] })
    );
    assert.equal(badArrays.rejections[0]?.code, "malformed");

    const closing = memory.close();
    const duringClose = await ingestVisionBatch(memory, batch());
    assert.equal(duringClose.rejections[0]?.code, "closed");
    await closing;
  } finally {
    await dispose();
  }
});

test("surface state properties are preserved when complete", async () => {
  const { memory, dispose } = await harness();
  try {
    const report = await ingestVisionBatch(memory, 
      batch({
        surfaces: [
          {
            position: { x: 1, y: 64, z: 0 },
            name: "oak_log",
            properties: { axis: "y" },
            observedAt: 1_000,
          },
        ],
      })
    );
    assert.equal(report.surfacesAccepted, 1);
    const read = await readCells(memory, [1, 64, 0], [1, 64, 0]);
    assert.equal(read.snapshot.elements[0]?.material, "oak_log");
  } finally {
    await dispose();
  }
});

test("offline, mismatched-dimension and mismatched-bound-context batches are rejected", async () => {
  const { memory, dispose } = await harness();
  try {
    const offline = await ingestVisionBatch(memory, batch({ online: false }));
    assert.equal(offline.rejections[0]?.code, "offline");

    bindSpatialSourceContext(memory, EPOCH, ENV, "overworld");
    const otherDimension = await ingestVisionBatch(
      memory,
      batch({ dimension: "the_nether" })
    );
    assert.equal(otherDimension.rejections[0]?.code, "dimension_unknown");

    const otherRevision = await ingestVisionBatch(
      memory,
      batch({ environmentRevision: "fixture-env:the_nether" })
    );
    assert.equal(otherRevision.rejections[0]?.code, "stale_epoch");
  } finally {
    await dispose();
  }
});

test("equal-time surface evidence wins over an air candidate", async () => {
  const { memory, dispose } = await harness();
  try {
    const report = await ingestVisionBatch(
      memory,
      batch({
        surfaces: [surface(1, 64, 0, "stone", 2_000)],
        air: [air(1, 64, 0, 2_000)],
      })
    );
    assert.equal(report.surfacesAccepted, 1);
    assert.equal(report.airAccepted, 0);
    const cell = readSpatialVisionCell(memory, "overworld", {
      x: 1,
      y: 64,
      z: 0,
    });
    assert.equal(cell.observed, true);
    if (cell.observed) assert.equal(cell.state.name, "stone");
  } finally {
    await dispose();
  }
});

test("the stored cell keeps the vision source and read time", async () => {
  const { memory, dispose } = await harness();
  try {
    await ingestVisionBatch(
      memory,
      batch({
        surfaces: [surface(1, 64, 0, "stone", 1_500)],
        gaps: 3,
      })
    );
    const evidence = readSpatialVisionCell(memory, "overworld", {
      x: 1,
      y: 64,
      z: 0,
    });
    assert.equal(evidence.observed, true);
    if (evidence.observed) {
      assert.equal(evidence.source, "vision");
      assert.equal(evidence.evidence, "seen");
      assert.equal(evidence.sessionCurrent, true);
      assert.equal(evidence.freshness, "FRESH");
      assert.equal(evidence.observedAt, 1_500);
      assert.equal(evidence.stateComplete, true);
      assert.equal(evidence.state.name, "stone");
    }
    assert.equal(readSpatialVisionCell(memory, "overworld", { x: 9, y: 64, z: 9 }).observed, false);
  } finally {
    await dispose();
  }
});

test("the report carries scanner gaps as diagnostics only", async () => {
  const { memory, dispose } = await harness();
  try {
    const report = await ingestVisionBatch(memory, batch({ gaps: 7 }));
    assert.equal(report.gaps, 7);
    assert.equal(report.accepted, 0);
    assert.equal(report.ok, true);
    const read = await readCells(memory, [1, 64, 0], [1, 64, 0]);
    assert.equal(read.snapshot.coverage.unknown, 1);
  } finally {
    await dispose();
  }
});

test("a full spatial ingest queue is reported, not thrown", async () => {
  const { memory, dispose } = await harness();
  try {
    const pending = Array.from({ length: 17 }, (_, index) =>
      ingestVisionBatch(
        memory,
        batch({
          surfaces: [surface(10 + index, 64, 0, "stone", 2_000)],
        })
      )
    );
    const reports = await Promise.all(pending);
    assert.equal(
      reports.some((report) =>
        report.rejections.some(
          (rejection) => rejection.code === "backend_rejected"
        )
      ),
      true,
      JSON.stringify(reports.map((report) => report.rejections))
    );
    const retried = await ingestVisionBatch(
      memory,
      batch({ surfaces: [surface(20, 64, 0, "stone", 2_000)] })
    );
    assert.equal(retried.ok, true);
    assert.equal(retried.surfacesAccepted, 1);
    assert.equal(
      readSpatialVisionCell(memory, "overworld", { x: 20, y: 64, z: 0 }).observed,
      true
    );
  } finally {
    await dispose();
  }
});

test("invalid gap counts and a non-string surface name are malformed", async () => {
  const { memory, dispose } = await harness();
  try {
    for (const gaps of [-1, 1.5, Number.NaN]) {
      const report = await ingestVisionBatch(memory, batch({ gaps }));
      assert.equal(report.rejections[0]?.code, "malformed", String(gaps));
    }
    const named = await ingestVisionBatch(
      memory,
      batch({
        surfaces: [
          {
            position: { x: 1, y: 64, z: 0 },
            name: 42 as unknown as string,
            properties: {},
            observedAt: 1_000,
          },
        ],
      })
    );
    assert.equal(named.rejections[0]?.code, "malformed");
  } finally {
    await dispose();
  }
});

test("the internal read seams stay explicit without an open session", async () => {
  const { memory, dispose } = await createSpatialHarness({
    adapterOwnerId: ADAPTER_OWNER_ID,
    environmentRevision: ENV,
  });
  try {
    assert.deepEqual(readSpatialVisionCell(memory, "overworld", { x: 1, y: 64, z: 0 }), {
      observed: false,
    });
    const report = await ingestVisionBatch(memory, batch());
    assert.equal(report.rejections[0]?.code, "not_initialized");
    bindSpatialSourceContext(memory, EPOCH, ENV, "overworld");
  } finally {
    await dispose();
  }

  const missing = {} as unknown as Parameters<typeof ingestVisionBatch>[0];
  const fallback = await ingestVisionBatch(missing, batch());
  assert.equal(fallback.rejections[0]?.code, "not_initialized");
  assert.deepEqual(readSpatialVisionCell(missing, "overworld", { x: 0, y: 0, z: 0 }), {
    observed: false,
  });
  bindSpatialSourceContext(missing, EPOCH, ENV, "overworld");
});

test("a dimension change during a pending section load blocks the old batch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-vision-dim-race-"));
  const config: MinecraftSpatialMemoryConfig = {
    databasePath: join(directory, "spatial.sqlite"),
    sourceEpoch: EPOCH,
    sessionId: "dimension-race",
    world: {
      worldId: WORLD_ID,
      generation: GENERATION,
      adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
    },
    adapterOwnerId: ADAPTER_OWNER_ID,
    environmentRevision: ENV,
  };
  const first = createMinecraftSpatialMemory(config);
  let second: ReturnType<typeof createMinecraftSpatialMemory> | null = null;
  try {
    await first.initialize();
    await first.ingestSnapshot(
      snapshotOf([
        blockObservation({ x: 40, y: 64, z: 40 }, "stone", {
          observedAt: 1_000,
        }),
      ])
    );
    await first.checkpoint();
    await first.close();

    second = createMinecraftSpatialMemory(config);
    await second.initialize();
    bindSpatialSourceContext(second, EPOCH, ENV, "overworld");
    const pending = ingestVisionBatch(
      second,
      batch({ surfaces: [surface(40, 64, 40, "dirt", 3_000)] })
    );
    await new Promise((resolve) => setImmediate(resolve));
    bindSpatialSourceContext(second, EPOCH, ENV, "the_nether");
    const report = await pending;
    assert.equal(report.ok, false);
    assert.equal(report.accepted, 0);
    assert.equal(report.rejections[0]?.code, "dimension_unknown");

    const read = await readCells(second, [40, 64, 40], [40, 64, 40]);
    assert.equal(read.snapshot.elements[0]?.material, "stone");
  } finally {
    await second?.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

test("vision ingest fails closed until a source dimension is bound", async () => {
  const { memory, dispose } = await createSpatialHarness({
    adapterOwnerId: ADAPTER_OWNER_ID,
    environmentRevision: ENV,
  });
  try {
    await memory.initialize();
    const report = await ingestVisionBatch(
      memory,
      batch({ surfaces: [surface(1, 64, 0, "stone", 2_000)] })
    );
    assert.equal(report.ok, false);
    assert.equal(report.rejections[0]?.code, "dimension_unknown");
    assert.equal(
      readSpatialVisionCell(memory, "overworld", { x: 1, y: 64, z: 0 }).observed,
      false
    );
  } finally {
    await dispose();
  }
});

test("equal-time air evidence is skipped instead of reported as an applied update", async () => {
  const { memory, dispose } = await harness();
  try {
    await memory.ingestSnapshot(
      snapshotOf([
        blockObservation({ x: 1, y: 64, z: 0 }, "stone", {
          observedAt: 2_000,
        }),
      ])
    );
    const report = await ingestVisionBatch(
      memory,
      batch({ air: [air(1, 64, 0, 2_000)] })
    );
    assert.equal(report.airAccepted, 0);
    assert.equal(report.airSkipped, 1);
    const evidence = readSpatialVisionCell(memory, "overworld", {
      x: 1,
      y: 64,
      z: 0,
    });
    assert.equal(evidence.observed, true);
    if (evidence.observed) assert.equal(evidence.state.name, "stone");
  } finally {
    await dispose();
  }
});

test("a same-epoch context change rotates the observer session", async () => {
  const { memory, dispose } = await harness();
  try {
    await ingestVisionBatch(
      memory,
      batch({ surfaces: [surface(1, 64, 0, "stone", 1_000)] })
    );
    const before = memory.readDiagnostics().sessionId;
    bindSpatialSourceContext(memory, EPOCH, "fixture-env:overworld:next", "overworld");
    const after = memory.readDiagnostics().sessionId;
    assert.notEqual(after, before);
    const evidence = readSpatialVisionCell(memory, "overworld", {
      x: 1,
      y: 64,
      z: 0,
    });
    assert.equal(evidence.observed, true);
    if (evidence.observed) {
      assert.equal(evidence.sessionCurrent, false);
    }
  } finally {
    await dispose();
  }
});

test("vision ingest distinguishes first insert, same-state refresh, and state change counts", async () => {
  const { memory, dispose } = await harness();
  try {
    const cases = [
      {
        label: "initial insert",
        batch: batch({ surfaces: [surface(3, 64, 0, "stone", 1_500)] }),
        expected: { accepted: 1, insertedCells: 1, changedCells: 1, changedSections: 1 },
      },
      {
        label: "same-state refresh excludes refreshed cells and sections",
        batch: batch({ surfaces: [surface(3, 64, 0, "stone", 2_500)] }),
        expected: { accepted: 1, insertedCells: 0, changedCells: 0, changedSections: 0 },
      },
      {
        label: "state mutation increments changedCells without insertedCells",
        batch: batch({ surfaces: [surface(3, 64, 0, "cobblestone", 3_500)] }),
        expected: { accepted: 1, insertedCells: 0, changedCells: 1, changedSections: 1 },
      },
    ];
    for (const tc of cases) {
      const report = await ingestVisionBatch(memory, tc.batch);
      assert.equal(report.ok, true, `${tc.label}: ${JSON.stringify(report)}`);
      assert.deepEqual(
        {
          accepted: report.accepted,
          insertedCells: report.insertedCells,
          changedCells: report.changedCells,
          changedSections: report.changedSections,
        },
        tc.expected,
        tc.label
      );
    }
  } finally {
    await dispose();
  }
});
