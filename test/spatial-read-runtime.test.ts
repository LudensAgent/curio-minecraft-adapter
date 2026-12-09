import assert from "node:assert/strict";
import test from "node:test";

import type {
  WorkingSetManager,
} from "@ludensagent/minecraft-3d-memory/storage/sqlite";
import type { SpatialScope } from "@ludensagent/cognitive-resources/spatial/contracts";

import {
  readMetricWindow,
  readTopologyNeighborhood,
  type SpatialReadRuntime,
} from "../src/spatial/read.ts";
import { validateSpatialRefs } from "../src/spatial/validate.ts";
import {
  createSpatialScope,
  resolveSpatialConfig,
} from "../src/spatial/scope.ts";

const NOW = 1_700_000_000_000;
const DIM = "overworld";

function evidenceAt(x: number, y: number, z: number, name = "stone") {
  return {
    observation: {
      pos: { x, y, z },
      state: { name, properties: {} },
      stateComplete: true,
      evidence: "seen" as const,
      observedAt: NOW,
      source: "vision" as const,
      sessionId: "session-a",
      sequence: 1,
      dim: DIM,
      worldId: "backend-world",
    },
    revision: 1,
    freshness: "FRESH" as const,
    validUntil: NOW + 60_000,
  };
}

function fakeSection(
  cx: number,
  cz: number,
  sy: number,
  cells: readonly [number, number, number][],
  name = "stone"
) {
  const evidence = new Map<number, ReturnType<typeof evidenceAt>>();
  for (const [x, y, z] of cells) {
    const lx = ((x % 16) + 16) % 16;
    const ly = ((y % 16) + 16) % 16;
    const lz = ((z % 16) + 16) % 16;
    evidence.set((ly * 16 + lz) * 16 + lx, evidenceAt(x, y, z, name));
  }
  return {
    key: { worldId: "backend-world", dim: DIM, cx, cz, sy },
    palette: [name],
    cells: new Uint8Array(0),
    bits: 1,
    explored: new Uint8Array(0),
    traversed: new Uint8Array(0),
    stale: new Uint8Array(0),
    risk: new Uint8Array(0),
    modified: new Uint8Array(0),
    evidence,
    revision: 1,
    lastObservedAt: NOW,
  };
}

interface FakeMapOptions {
  readonly residency?: Record<string, "resident" | "not_resident" | "loading" | "load_failed" | "no_record">;
  readonly sections?: Record<string, ReturnType<typeof fakeSection>>;
  readonly slowSections?: number;
  readonly slowCells?: number;
}

function fakeMap(options: FakeMapOptions = {}) {
  let slow = options.slowSections ?? 0;
  return {
    worldId: "backend-world",
    sectionResidency(key: { cx: number; cz: number; sy: number }) {
      const id = `${key.cx},${key.cz},${key.sy}`;
      return { residency: options.residency?.[id] ?? "no_record" };
    },
    sectionAt(_dim: string, x: number, y: number, z: number) {
      if (slow > 0) {
        slow -= 1;
        const until = Date.now() + 5;
        while (Date.now() < until) {
          // Controlled artificial latency for the wall-time test.
        }
      }
      const cx = Math.floor(x / 16);
      const cz = Math.floor(z / 16);
      const sy = Math.floor(y / 16);
      return options.sections?.[`${cx},${cz},${sy}`] ?? null;
    },
    cellAt(_dim: string, x: number, y: number, z: number) {
      if ((options.slowCells ?? 0) > 0) {
        const until = Date.now() + 5;
        while (Date.now() < until) {
          // Controlled artificial latency for the wall-time test.
        }
      }
      const cx = Math.floor(x / 16);
      const cz = Math.floor(z / 16);
      const sy = Math.floor(y / 16);
      const section = options.sections?.[`${cx},${cz},${sy}`];
      if (section === undefined) return { observed: false as const };
      const lx = ((x % 16) + 16) % 16;
      const ly = ((y % 16) + 16) % 16;
      const lz = ((z % 16) + 16) % 16;
      const evidence = section.evidence.get((ly * 16 + lz) * 16 + lx);
      return evidence === undefined
        ? { observed: false as const }
        : { observed: true as const, evidence };
    },
  };
}

function runtime(
  map: ReturnType<typeof fakeMap>,
  prepare?: (keys: readonly unknown[]) => unknown,
  managerPresent = true,
  releaseThrows = false
): { runtime: SpatialReadRuntime; released: string[] } {
  const released: string[] = [];
  const config = resolveSpatialConfig({
    databasePath: "C:\\fake\\spatial.sqlite",
    sourceEpoch: 1,
    world: {
      worldId: "save",
      generation: "gen",
      adapterWorldIdentity: "adapter",
    },
  });
  const manager = managerPresent
    ? ({
        prepare: async (keys: readonly unknown[]) =>
          prepare === undefined
            ? {
                status: "failed",
                prepared: [],
                loaded: [],
                alreadyResident: [],
                noRecord: [],
                notReady: [],
                evicted: [],
                evictionRejected: [],
                capacity: { kind: "read_failed", message: "fake failure" },
                lease: { token: "", keys: [] },
                diagnostics: [],
              }
            : prepare(keys),
        releasePins: () => undefined,
      } as unknown as WorkingSetManager)
    : null;
  return {
    runtime: {
      map: map as never,
      manager,
      releasePins: (tokens) => {
        if (releaseThrows) throw new Error("pin release failed");
        released.push(...tokens);
      },
      maxPrepareBatchSections: 32,
      config,
      sourceEpoch: 1,
      sessionId: "session-a",
      staleRestoredEvidence: true,
    },
    released,
  };
}

function scope(): SpatialScope {
  const config = resolveSpatialConfig({
    databasePath: "C:\\fake\\spatial.sqlite",
    sourceEpoch: 1,
    world: {
      worldId: "save",
      generation: "gen",
      adapterWorldIdentity: "adapter",
    },
  });
  return createSpatialScope(config, DIM, 1, "session-a");
}

const LIMITS = {
  maxElements: 100,
  maxPartitions: 10,
  maxSnapshotBytes: 1_000_000,
  maxResultBytes: 1_000_000,
  timeoutMs: 5_000,
};

function metricTarget() {
  const frameRef = scope().frameRef;
  return {
    kind: "metric-window" as const,
    bounds: {
      kind: "bounds-3d" as const,
      frameRef,
      min: [0, 64, 0] as const,
      max: [0, 64, 0] as const,
    },
  };
}

test("loading, failed and non-resident sections keep their distinct read states", async () => {
  const residentMap = fakeMap({
    residency: { "0,0,4": "loading" },
  });
  const loading = runtime(residentMap);
  const loadingResult = await readMetricWindow(
    loading.runtime,
    scope(),
    metricTarget(),
    ["occupancy"],
    LIMITS,
    undefined
  );
  assert.equal(
    loadingResult.snapshot.partitions.find(
      (entry) => entry.partitionId === "section:0,0,4"
    )?.state,
    "not-resident"
  );
  assert.ok(
    loadingResult.snapshot.coverage.gaps.some(
      (gap) => gap.reason === "not-resident"
    )
  );

  const failedMap = fakeMap({ residency: { "0,0,4": "load_failed" } });
  const failed = runtime(failedMap);
  const failedResult = await readMetricWindow(
    failed.runtime,
    scope(),
    metricTarget(),
    ["occupancy"],
    LIMITS,
    undefined
  );
  assert.equal(failedResult.snapshot.partitions[0]?.state, "unreadable");
  assert.ok(
    failedResult.snapshot.coverage.gaps.some(
      (gap) => gap.reason === "read-failed"
    )
  );

  const preparedFailed = runtime(
    fakeMap({ residency: { "0,0,4": "not_resident" } })
  );
  const preparedFailedResult = await readMetricWindow(
    preparedFailed.runtime,
    scope(),
    metricTarget(),
    ["occupancy"],
    LIMITS,
    undefined
  );
  assert.equal(preparedFailedResult.snapshot.partitions[0]?.state, "unreadable");

  const noManager = runtime(
    fakeMap({ residency: { "0,0,4": "not_resident" } }),
    undefined,
    false
  );
  const noManagerResult = await readMetricWindow(
    noManager.runtime,
    scope(),
    metricTarget(),
    ["occupancy"],
    LIMITS,
    undefined
  );
  assert.equal(noManagerResult.snapshot.partitions[0]?.state, "unreadable");
});

test("a prepared lease is released and a missing resident section is absent", async () => {
  const section = fakeSection(0, 0, 4, [[0, 64, 0]]);
  const map = fakeMap({
    residency: { "0,0,4": "not_resident" },
    sections: { "0,0,4": section },
  });
  const prepared = runtime(map, () => ({
    status: "ready",
    prepared: [{ worldId: "backend-world", dim: DIM, cx: 0, cz: 0, sy: 4 }],
    loaded: [],
    alreadyResident: [],
    noRecord: [],
    notReady: [],
    evicted: [],
    evictionRejected: [],
    capacity: null,
    lease: {
      token: "lease-1",
      keys: [{ worldId: "backend-world", dim: DIM, cx: 0, cz: 0, sy: 4 }],
    },
    diagnostics: [],
  }));
  const result = await readMetricWindow(
    prepared.runtime,
    scope(),
    metricTarget(),
    ["occupancy", "material"],
    LIMITS,
    undefined
  );
  assert.equal(result.snapshot.elements.length, 1);
  assert.deepEqual(prepared.released, ["lease-1"]);

  const nullSectionMap = fakeMap({
    residency: { "0,0,4": "resident" },
  });
  const nullSection = runtime(nullSectionMap);
  const nullResult = await readMetricWindow(
    nullSection.runtime,
    scope(),
    metricTarget(),
    ["occupancy"],
    LIMITS,
    undefined
  );
  assert.equal(nullResult.snapshot.partitions[0]?.state, "unreadable");
  assert.equal(nullResult.snapshot.truncated, true);
  assert.ok(
    nullResult.snapshot.coverage.gaps.some(
      (gap) => gap.reason === "read-failed"
    )
  );
});

test("a metric deadline is reported as a timeout, not a partial window", async () => {
  const map = fakeMap({
    residency: { "0,0,4": "resident", "1,0,4": "resident" },
    sections: {
      "0,0,4": fakeSection(0, 0, 4, [[0, 64, 0]]),
      "1,0,4": fakeSection(1, 0, 4, [[16, 64, 0]]),
    },
    slowSections: 2,
  });
  const prepared = runtime(map);
  const frameRef = scope().frameRef;
  await assert.rejects(
    readMetricWindow(
      prepared.runtime,
      scope(),
      {
        kind: "metric-window",
        bounds: {
          kind: "bounds-3d",
          frameRef,
          min: [0, 64, 0],
          max: [16, 64, 0],
        },
      },
      ["occupancy"],
      { ...LIMITS, timeoutMs: 1 },
      undefined
    ),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      (error as { code?: string }).code === "timeout"
  );
});

test("topology reads preserve loading, unreadable and missing sections", async () => {
  const target = {
    kind: "topology-neighborhood" as const,
    seeds: ["0,64,0"],
    maxHops: 1,
  };
  const loading = runtime(fakeMap({ residency: { "0,0,4": "loading" } }));
  const loadingResult = await readTopologyNeighborhood(
    loading.runtime,
    scope(),
    target,
    ["occupancy"],
    LIMITS,
    undefined
  );
  assert.equal(
    loadingResult.snapshot.partitions.find(
      (entry) => entry.partitionId === "section:0,0,4"
    )?.state,
    "not-resident"
  );
  assert.equal(loadingResult.snapshot.truncated, true);

  const unreadable = runtime(fakeMap({ residency: { "0,0,4": "load_failed" } }));
  const unreadableResult = await readTopologyNeighborhood(
    unreadable.runtime,
    scope(),
    target,
    ["occupancy"],
    LIMITS,
    undefined
  );
  assert.equal(
    unreadableResult.snapshot.partitions.find(
      (entry) => entry.partitionId === "section:0,0,4"
    )?.state,
    "unreadable"
  );

  const nullSection = runtime(fakeMap({ residency: { "0,0,4": "resident" } }));
  const nullResult = await readTopologyNeighborhood(
    nullSection.runtime,
    scope(),
    target,
    ["occupancy"],
    LIMITS,
    undefined
  );
  assert.equal(
    nullResult.snapshot.partitions.find(
      (entry) => entry.partitionId === "section:0,0,4"
    )?.state,
    "unscanned"
  );
});

test("topology partition and wall-time budgets are enforced", async () => {
  const map = fakeMap({
    residency: { "0,0,4": "resident", "1,0,4": "resident" },
    sections: {
      "0,0,4": fakeSection(0, 0, 4, [[0, 64, 0]]),
      "1,0,4": fakeSection(1, 0, 4, [[16, 64, 0]]),
    },
  });
  const limited = runtime(map);
  const result = await readTopologyNeighborhood(
    limited.runtime,
    scope(),
    {
      kind: "topology-neighborhood",
      seeds: ["0,64,0"],
      maxHops: 2,
    },
    ["occupancy"],
    { ...LIMITS, maxPartitions: 1 },
    undefined
  );
  assert.equal(result.snapshot.truncated, true);
  assert.ok(
    result.snapshot.coverage.gaps.some(
      (gap) => gap.reason === "budget-truncated"
    )
  );

  const slow = runtime(
    fakeMap({
      residency: { "0,0,4": "resident" },
      sections: { "0,0,4": fakeSection(0, 0, 4, [[0, 64, 0]]) },
      slowCells: 1,
    })
  );
  const controller = new AbortController();
  const pending = readTopologyNeighborhood(
    slow.runtime,
    scope(),
    {
      kind: "topology-neighborhood",
      seeds: ["0,64,0"],
      maxHops: 2,
    },
    ["occupancy"],
    { ...LIMITS, timeoutMs: 1 },
    controller.signal
  );
  await assert.rejects(
    pending,
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      (error as { code?: string }).code === "timeout"
  );
});

test("halo expansion and an empty resident section stay explicit", async () => {
  const empty = fakeSection(0, 0, 4, []);
  const map = fakeMap({
    residency: { "0,0,4": "resident" },
    sections: { "0,0,4": empty },
  });
  const prepared = runtime(map);
  const frameRef = scope().frameRef;
  const result = await readMetricWindow(
    prepared.runtime,
    scope(),
    {
      kind: "metric-window",
      bounds: {
        kind: "bounds-3d",
        frameRef,
        min: [0, 64, 0],
        max: [0, 64, 0],
      },
      halo: 1,
    },
    ["occupancy"],
    LIMITS,
    undefined
  );
  assert.equal(result.snapshot.coverage.elementCount, 27);
  assert.equal(result.snapshot.coverage.unknown, 27);
  assert.equal(result.snapshot.coverage.unscanned, 0);
  const residentPartition = result.snapshot.partitions.find(
    (entry) => entry.partitionId === "section:0,0,4"
  );
  assert.equal(residentPartition?.state, "read");
  assert.ok((residentPartition?.version.length ?? 0) > 0);
});

test("absent metric sections are unobserved, and a failing pin release is contained", async () => {
  const map = fakeMap({
    residency: { "0,0,3": "no_record", "0,0,4": "not_resident" },
    sections: { "0,0,4": fakeSection(0, 0, 4, [[0, 64, 0]]) },
  });
  const prepared = runtime(map, () => ({
    status: "ready",
    prepared: [{ worldId: "backend-world", dim: DIM, cx: 0, cz: 0, sy: 4 }],
    loaded: [],
    alreadyResident: [],
    noRecord: [],
    notReady: [],
    evicted: [],
    evictionRejected: [],
    capacity: null,
    lease: {
      token: "lease-1",
      keys: [{ worldId: "backend-world", dim: DIM, cx: 0, cz: 0, sy: 4 }],
    },
    diagnostics: [],
  }), true, true);
  const frameRef = scope().frameRef;
  const result = await readMetricWindow(
    prepared.runtime,
    scope(),
    {
      kind: "metric-window",
      bounds: {
        kind: "bounds-3d",
        frameRef,
        min: [0, 63, 0],
        max: [0, 64, 0],
      },
    },
    ["occupancy"],
    LIMITS,
    undefined
  );
  assert.equal(result.snapshot.elements.length, 1);
  assert.equal(result.snapshot.partitions[0]?.state, "unscanned");
  assert.equal(result.snapshot.coverage.unknown, 1);
  assert.ok(
    result.snapshot.coverage.gaps.some(
      (gap) => gap.reason === "unobserved"
    )
  );
  assert.equal(
    result.snapshot.coverage.gaps.some(
      (gap) => gap.reason === "budget-truncated"
    ),
    false
  );
});


test("validateRefs reports a disappeared resident section and a past deadline", async () => {
  const prepared = runtime(
    fakeMap({ residency: { "0,0,4": "resident" } })
  );
  const disappeared = await validateSpatialRefs(
    prepared.runtime,
    scope(),
    [
      {
        kind: "partition",
        id: "section:0,0,4",
        version: "r1",
        spaceId: DIM,
        partitionId: "section:0,0,4",
      },
    ],
    5_000,
    undefined
  );
  assert.equal(disappeared.results[0]?.status, "unavailable");
  await assert.rejects(
    validateSpatialRefs(
      prepared.runtime,
      scope(),
      [
        {
          kind: "space",
          id: DIM,
          version: "1",
          spaceId: DIM,
        },
      ],
      -1,
      undefined
    ),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      (error as { code?: string }).code === "timeout"
  );
});

test("readMetricWindow omits material on stale air cells while keeping fresh air and stale solids", async () => {
  const section = fakeSection(0, 0, 4, [
    [0, 64, 0],
    [1, 64, 0],
    [2, 64, 0],
  ], "air");
  const staleAir = evidenceAt(1, 64, 0, "air");
  staleAir.freshness = "STALE" as unknown as "FRESH";
  section.evidence.set(((0 * 16) + 0) * 16 + 1, staleAir);
  const staleSolid = evidenceAt(2, 64, 0, "oak_log");
  staleSolid.freshness = "STALE" as unknown as "FRESH";
  section.evidence.set(((0 * 16) + 0) * 16 + 2, staleSolid);

  const prepared = runtime(
    fakeMap({
      residency: { "0,0,4": "resident" },
      sections: { "0,0,4": section },
    })
  );
  const result = await readMetricWindow(
    prepared.runtime,
    scope(),
    {
      kind: "metric-window",
      bounds: {
        kind: "bounds-3d",
        frameRef: scope().frameRef,
        min: [0, 64, 0],
        max: [2, 64, 0],
      },
    },
    ["occupancy", "material"],
    LIMITS,
    undefined
  );
  const byX = new Map(
    result.snapshot.elements.map((el) => [el.coordinates[0], el])
  );
  assert.equal(byX.get(0)?.state, "empty");
  assert.equal(byX.get(0)?.material, "air");
  assert.equal(byX.get(1)?.state, "partial");
  assert.equal(byX.get(1)?.material, undefined);
  assert.equal(byX.get(2)?.state, "partial");
  assert.equal(byX.get(2)?.material, "oak_log");
});

test("readMetricWindow prioritizes recorded sections nearest the window center when maxPartitions truncates", async () => {
  // Bounds span cx=-2..2 (5 sections along X), only cx=0 (center) and cx=2 are recorded.
  // With maxPartitions=2, both recorded sections must be read ahead of empty no_record corners,
  // and cx=0 (center) must come before cx=2.
  const centerSec = fakeSection(0, 0, 4, [[4, 64, 4]], "crafting_table");
  const farSec = fakeSection(2, 0, 4, [[36, 64, 4]], "iron_ore");
  const map = fakeMap({
    residency: {
      "0,0,4": "resident",
      "2,0,4": "resident",
    },
    sections: {
      "0,0,4": centerSec,
      "2,0,4": farSec,
    },
  });
  const prepared = runtime(map);
  const frameRef = scope().frameRef;
  const result = await readMetricWindow(
    prepared.runtime,
    scope(),
    {
      kind: "metric-window",
      bounds: {
        kind: "bounds-3d",
        frameRef,
        min: [-32, 64, 0],
        max: [40, 64, 8],
      },
    },
    ["occupancy", "material"],
    { ...LIMITS, maxPartitions: 2 },
    undefined
  );
  const materials = result.snapshot.elements.map((el) => el.material);
  assert.deepEqual(materials, ["crafting_table", "iron_ore"]);
  assert.equal(result.snapshot.truncated, true);
  assert.ok(
    result.snapshot.coverage.gaps.some((gap) => gap.reason === "budget-truncated")
  );
});

test("readMetricWindow never exposes material on local_rescan occupied cells (zero x-ray)", async () => {
  const sec = fakeSection(0, 0, -4, [[2, -56, 2]], "deepslate_diamond_ore");
  const idx = (8 * 16 + 2) * 16 + 2;
  const entry = sec.evidence.get(idx);
  assert.ok(entry !== undefined);
  sec.evidence.set(idx, {
    ...entry,
    observation: {
      ...entry.observation,
      source: "local_rescan" as unknown as "vision",
    },
  });
  const seenIdx = (8 * 16 + 2) * 16 + 3;
  sec.evidence.set(seenIdx, evidenceAt(3, -56, 2, "deepslate"));
  const map = fakeMap({
    residency: { "0,0,-4": "resident" },
    sections: { "0,0,-4": sec },
  });
  const prepared = runtime(map);
  const frameRef = scope().frameRef;
  const result = await readMetricWindow(
    prepared.runtime,
    scope(),
    {
      kind: "metric-window",
      bounds: {
        kind: "bounds-3d",
        frameRef,
        min: [0, -56, 0],
        max: [4, -56, 4],
      },
    },
    ["occupancy", "material"],
    LIMITS,
    undefined
  );
  const byX = new Map(result.snapshot.elements.map((el) => [el.coordinates[0], el]));
  assert.equal(byX.get(2)?.state, "occupied");
  assert.equal(
    byX.get(2)?.material,
    undefined,
    "local_rescan behind-wall cell must never leak its ore material"
  );
  assert.equal(byX.get(3)?.state, "occupied");
  assert.equal(byX.get(3)?.material, "deepslate");
});
