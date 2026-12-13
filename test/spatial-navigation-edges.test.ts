import assert from "node:assert/strict";
import test from "node:test";

import {
  MinecraftSpatialError,
  createMinecraftSpatialMemory,
} from "../src/spatial/index.ts";
import { createMinecraftNavigationRules } from "../src/navigation/rules.ts";
import {
  ADAPTER_WORLD_IDENTITY,
  GENERATION,
  WORLD_ID,
  createSpatialHarness,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";
import {
  NAVIGATION_BODY,
  NAVIGATION_DIM,
  NAVIGATION_EPOCH,
  NAVIGATION_NOW,
  blockStateObservation,
  createNavigationHarness,
  flatWorldObservations,
} from "./fixtures/navigation-fixtures.ts";

const WORLD = {
  minX: -1,
  maxX: 6,
  minZ: -1,
  maxZ: 1,
  floorY: 63,
  airTop: 68,
} as const;

async function harness() {
  const h = await createNavigationHarness();
  await h.observe(flatWorldObservations(WORLD));
  return h;
}

function searchRequest(h: Awaited<ReturnType<typeof harness>>) {
  return {
    dim: NAVIGATION_DIM,
    target: { x: 2.5, y: 64, z: 0.5 },
    body: NAVIGATION_BODY,
    rules: h.rules,
    allowed: ["walk", "step", "drop"] as const,
    arrival: { kind: "exact" as const },
    clock: () => NAVIGATION_NOW,
  };
}

test("search rejects malformed requests at the owner boundary", async () => {
  const h = await harness();
  try {
    const base = searchRequest(h);
    const cases: readonly [string, Record<string, unknown>][] = [
      ["dim", { ...base, dim: "" }],
      ["target", { ...base, target: { x: Number.NaN, y: 64, z: 0 } }],
      ["body width", { ...base, body: { ...NAVIGATION_BODY, width: Number.NaN } }],
      ["body pose", { ...base, body: { ...NAVIGATION_BODY, pose: "crouching" } }],
      [
        "corridor bearing",
        {
          ...base,
          corridor: { origin: { x: 0, y: 64, z: 0 }, bearing: { x: 0, z: 0 }, maxLateral: 1 },
        },
      ],
      [
        "corridor lateral",
        {
          ...base,
          corridor: { origin: { x: 0, y: 64, z: 0 }, bearing: { x: 1, z: 0 }, maxLateral: -1 },
        },
      ],
      ["near radius missing", { ...base, arrival: { kind: "near" } }],
      ["near radius negative", { ...base, arrival: { kind: "near", radius: -1 } }],
      ["prepare budget", { ...base, budget: { maxPrepareSections: -1 } }],
      ["maxJumpDistance non-positive", { ...base, geometryLimits: { maxJumpDistance: 0 } }],
      ["maxSurfaceReads non-positive", { ...base, budget: { maxSurfaceReads: 0 } }],
      [
        "corridor minAlong > maxAlong",
        {
          ...base,
          corridor: {
            origin: { x: 0, y: 64, z: 0 },
            bearing: { x: 1, z: 0 },
            maxLateral: 1,
            minAlong: 5,
            maxAlong: 2,
          },
        },
      ],
      [
        "corridor minAlong NaN",
        {
          ...base,
          corridor: {
            origin: { x: 0, y: 64, z: 0 },
            bearing: { x: 1, z: 0 },
            maxLateral: 1,
            minAlong: Number.NaN,
          },
        },
      ],
    ];
    for (const [label, request] of cases) {
      await assert.rejects(
        () => h.memory.searchRouteCandidate(request as never),
        (error: unknown) =>
          error instanceof MinecraftSpatialError &&
          (error.code === "invalid_request" || error.code === "invalid_config"),
        label
      );
    }
  } finally {
    await h.dispose();
  }
});

test("route search reports elevation-limit edge rejections", async (t) => {
  const cases = [
    {
      label: "observed descent blocked by minY",
      landingFloorY: 61,
      limits: { minY: 63 },
      status: "NO_PATH_IN_MEMORY",
      reason: "descent_limit",
      elevationRejected: { descent: true, ascent: false },
    },
    {
      label: "descent blocked by minY with an unobserved frontier",
      landingFloorY: 61,
      limits: { minY: 63 },
      partiallyObserved: true,
      status: "INSUFFICIENT_EVIDENCE",
      elevationRejected: { descent: true, ascent: false },
    },
    {
      label: "observed ascent blocked by maxY",
      landingFloorY: 64,
      limits: { maxY: 64 },
      status: "NO_PATH_IN_MEMORY",
      reason: "ascent_limit",
      elevationRejected: { descent: false, ascent: true },
    },
    {
      label: "ascent blocked by maxY with an unobserved frontier",
      landingFloorY: 64,
      limits: { maxY: 64 },
      partiallyObserved: true,
      status: "INSUFFICIENT_EVIDENCE",
      elevationRejected: { descent: false, ascent: true },
    },
  ];
  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const h = await createNavigationHarness();
      t.after(() => h.dispose());
      await h.observe([
        ...flatWorldObservations({
          ...WORLD,
          maxX: 1,
          minZ: -2,
          maxZ: row.partiallyObserved ? 0 : 2,
        }),
        ...flatWorldObservations({
          ...WORLD,
          minX: 2,
          minZ: -2,
          maxZ: 2,
          floorY: row.landingFloorY,
        }),
      ]);

      const result = await h.memory.searchRouteCandidate({
        ...searchRequest(h),
        target: { x: 4.5, y: row.landingFloorY + 1, z: 0.5 },
        corridor: {
          origin: NAVIGATION_BODY.feet,
          bearing: { x: 1, z: 0 },
          maxLateral: 1,
          minAlong: 0,
          maxAlong: 5,
        },
        ...row.limits,
      });

      assert.equal(result.status, row.status, result.reason);
      if (row.reason !== undefined) assert.equal(result.reason, row.reason);
      if (row.partiallyObserved) {
        assert.ok(result.boundaries.some((boundary) => boundary.status === "UNKNOWN"));
      }
      assert.deepEqual(result.elevationRejected, row.elevationRejected);
      assert.ok(Object.isFrozen(result.elevationRejected));
    });
  }
});

test("route search omits elevation evidence when no edge is rejected by an elevation limit", async (t) => {
  const h = await harness();
  t.after(() => h.dispose());
  const request = {
    ...searchRequest(h),
    minY: 64,
    maxY: 64,
    corridor: {
      origin: NAVIGATION_BODY.feet,
      bearing: { x: 1, z: 0 },
      maxLateral: 0,
      minAlong: 0,
      maxAlong: 5,
    },
  };

  await t.test("open route", async () => {
    const result = await h.memory.searchRouteCandidate(request);
    assert.equal(result.status, "FOUND", result.reason);
    assert.equal(result.elevationRejected, undefined);
    assert.equal(Object.hasOwn(result, "elevationRejected"), false);
  });

  await t.test("wall block", async () => {
    const observedAt = NAVIGATION_NOW + 1;
    await h.observe([
      blockStateObservation({ x: 1, y: 64, z: 0 }, "stone", {}, { observedAt }),
      blockStateObservation({ x: 1, y: 65, z: 0 }, "stone", {}, { observedAt }),
    ]);
    const result = await h.memory.searchRouteCandidate({ ...request, clock: () => observedAt });
    assert.equal(result.status, "NO_PATH_IN_MEMORY", result.reason);
    assert.equal(result.elevationRejected, undefined);
    assert.equal(Object.hasOwn(result, "elevationRejected"), false);
  });
});

test("remembered search is reported as historical geometry", async () => {
  const h = await harness();
  try {
    const result = await h.memory.searchRouteCandidate({
      ...searchRequest(h),
      evidenceMode: "remembered",
    });
    assert.equal(result.executable, false);
    assert.equal(result.assurance, "historical_geometry");
    assert.equal(result.evidenceMode, "remembered");
  } finally {
    await h.dispose();
  }
});

test("transition verification rejects malformed requests and supports drop and jump", async () => {
  const h = await harness();
  try {
    const base = {
      dim: NAVIGATION_DIM,
      body: NAVIGATION_BODY,
      rules: h.rules,
      clock: () => NAVIGATION_NOW,
    };
    await assert.rejects(
      () =>
        h.memory.verifyRouteTransition({
          ...base,
          kind: "walk",
          from: { x: Number.NaN, y: 64, z: 0.5 },
          to: { x: 1.5, y: 64, z: 0.5 },
        }),
      MinecraftSpatialError
    );
    await assert.rejects(
      () =>
        h.memory.verifyRouteTransition({
          ...base,
          kind: "walk",
          dim: "",
          from: { x: 0.5, y: 64, z: 0.5 },
          to: { x: 1.5, y: 64, z: 0.5 },
        }),
      MinecraftSpatialError
    );
    await assert.rejects(
      () =>
        h.memory.verifyRouteTransition({
          ...base,
          kind: "fly",
          from: { x: 0.5, y: 64, z: 0.5 },
          to: { x: 1.5, y: 64, z: 0.5 },
        } as never),
      MinecraftSpatialError
    );

    const drop = await h.memory.verifyRouteTransition({
      ...base,
      kind: "drop",
      body: { ...NAVIGATION_BODY, feet: { x: 1.5, y: 64, z: 0.5 } },
      from: { x: 1.5, y: 64, z: 0.5 },
      to: { x: 2.5, y: 64, z: 0.5 },
    });
    assert.notEqual(drop.status, "OPEN");
    const jump = await h.memory.verifyRouteTransition({
      ...base,
      kind: "jump",
      from: { x: 0.5, y: 64, z: 0.5 },
      to: { x: 1.5, y: 64, z: 0.5 },
    });
    assert.equal(jump.status, "OPEN", JSON.stringify(jump.reasons));
    const ladder = await h.memory.verifyRouteTransition({
      ...base,
      kind: "ladder",
      from: { x: 0.5, y: 64, z: 0.5 },
      to: { x: 0.5, y: 65, z: 0.5 },
    });
    assert.notEqual(ladder.status, "OPEN");
  } finally {
    await h.dispose();
  }
});

test("frontier probing rejects malformed input and reports truncation and gaps", async () => {
  const h = await harness();
  try {
    const base = {
      dim: NAVIGATION_DIM,
      origin: { x: 0.5, y: 64, z: 0.5 },
      bearing: { x: 1, z: 0 },
      maxLateral: 1,
      maxAlong: 4,
      anchorY: 64,
      from: { x: 0.5, y: 64, z: 0.5 },
      shapeProvider: h.rules.shapeProvider,
      clock: () => NAVIGATION_NOW,
    };
    await assert.rejects(
      () => h.memory.probeRouteFrontier({ ...base, bearing: { x: 0, z: 0 } }),
      MinecraftSpatialError
    );
    await assert.rejects(
      () => h.memory.probeRouteFrontier({ ...base, maxLateral: -1 }),
      MinecraftSpatialError
    );
    await assert.rejects(
      () => h.memory.probeRouteFrontier({ ...base, origin: { x: Number.NaN, y: 64, z: 0 } }),
      MinecraftSpatialError
    );
    const truncated = await h.memory.probeRouteFrontier({
      ...base,
      maxColumns: 1,
      maxCells: 1,
    });
    assert.equal(truncated.frontier, null);
    assert.equal(truncated.truncated, true);
    assert.ok(truncated.scan.unknown >= 0);

    // Long corridor with wide maxLateral where far chunks (along=17..100) are
    // unobserved `no_record` void must skip unobserved void and find the actual
    // observed frontier instead of burning maxColumns=128 at along=99..100.
    const wideVoid = await h.memory.probeRouteFrontier({
      ...base,
      maxLateral: 45,
      maxAlong: 100,
      maxColumns: 128,
      maxCells: 4096,
    });
    assert.ok(wideVoid.frontier !== null, `expected observed frontier, got ${JSON.stringify(wideVoid)}`);
    assert.ok(wideVoid.frontier.along >= 2 && wideVoid.frontier.along <= 20, JSON.stringify(wideVoid.frontier));

    // When observed columns exceed maxColumns, strided 2D sampling across the
    // observed corridor still locates a frontier rather than scanning only one row.
    const strided = await h.memory.probeRouteFrontier({
      ...base,
      maxLateral: 4,
      maxAlong: 16,
      maxColumns: 12,
      maxCells: 4096,
    });
    assert.equal(strided.truncated, true);
    assert.ok(strided.frontier !== null, `expected strided observed frontier, got ${JSON.stringify(strided)}`);

    // Corridor pointing entirely into unobserved `no_record` void reports
    // unknown > 0 and truncated when skipped columns exceed maxColumns.
    const allUnobserved = await h.memory.probeRouteFrontier({
      ...base,
      bearing: { x: -1, z: 0 },
      origin: { x: -500.5, y: 64, z: 0.5 },
      from: { x: -500.5, y: 64, z: 0.5 },
      maxLateral: 10,
      maxAlong: 40,
      maxColumns: 32,
    });
    assert.equal(allUnobserved.frontier, null);
    assert.ok(allUnobserved.scan.unknown > 0);
    assert.equal(allUnobserved.truncated, true);
  } finally {
    await h.dispose();
  }
});

test("frontier probing separates stale, unsupported and blocked columns", async () => {
  const staleHarness = await createSpatialHarness({ staleRestoredEvidence: true });
  try {
    await staleHarness.memory.initialize();
    await staleHarness.memory.ingestSnapshot(snapshotOf(flatWorldObservations(WORLD)));
    staleHarness.memory.bindSourceEpoch(NAVIGATION_EPOCH + 1);
    const stale = await staleHarness.memory.probeRouteFrontier({
      dim: NAVIGATION_DIM,
      origin: { x: 0.5, y: 64, z: 0.5 },
      bearing: { x: 1, z: 0 },
      maxLateral: 1,
      maxAlong: 4,
      anchorY: 64,
      from: { x: 0.5, y: 64, z: 0.5 },
      shapeProvider: createMinecraftNavigationRules().shapeProvider,
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(stale.frontier, null);
    assert.ok(stale.scan.stale > 0);
  } finally {
    await staleHarness.dispose();
  }

  const unsupportedHarness = await createNavigationHarness();
  try {
    await unsupportedHarness.observe(
      flatWorldObservations({
        minX: 0,
        maxX: 2,
        minZ: 0,
        maxZ: 0,
        floorY: 63,
        airTop: 66,
      })
    );
    await unsupportedHarness.observe([
      blockStateObservation({ x: 2, y: 64, z: 0 }, "nether_portal", { axis: "x" }, {
        observedAt: NAVIGATION_NOW + 1,
      }),
    ]);
    const unsupported = await unsupportedHarness.memory.probeRouteFrontier({
      dim: NAVIGATION_DIM,
      origin: { x: 0.5, y: 64, z: 0.5 },
      bearing: { x: 1, z: 0 },
      maxLateral: 0,
      maxAlong: 3,
      anchorY: 64,
      from: { x: 0.5, y: 64, z: 0.5 },
      shapeProvider: unsupportedHarness.rules.shapeProvider,
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(unsupported.frontier, null);
    assert.ok(unsupported.scan.unsupported > 0);
  } finally {
    await unsupportedHarness.dispose();
  }
});

test("preparation accepts negative section coordinates and rejects an empty dimension", async () => {
  const h = await harness();
  try {
    const empty = await h.memory.prepareRouteSections([]);
    assert.equal(empty.requested, 0);
    const negative = await h.memory.prepareRouteSections([
      { dim: NAVIGATION_DIM, cx: -1, cz: -1, sy: 3 },
    ]);
    assert.equal(negative.requested, 1);
    await assert.rejects(
      () =>
        h.memory.prepareRouteSections([{ dim: "", cx: 0, cz: 0, sy: 3 }]),
      MinecraftSpatialError
    );
    assert.throws(
      () =>
        h.memory.recordMeasuredStance(
          { x: 0.5, y: 64, z: 0.5 },
          ""
        ),
      MinecraftSpatialError
    );
  } finally {
    await h.dispose();
  }
});

test("searchRouteCandidate retains verified prefix under BUDGET_EXHAUSTED and truncates stale prefix tail without changing status", async () => {
  const h = await createNavigationHarness();
  try {
    await h.observe(
      flatWorldObservations({
        minX: 0,
        maxX: 8,
        minZ: 0,
        maxZ: 0,
        floorY: 63,
        airTop: 66,
      })
    );
    const cleanBudget = await h.memory.searchRouteCandidate({
      ...searchRequest(h),
      target: { x: 7.5, y: 64, z: 0.5 },
      budget: { maxNodes: 4, maxSearchMs: 1_500 },
    });
    assert.equal(cleanBudget.status, "BUDGET_EXHAUSTED");
    assert.equal(cleanBudget.budget, "nodes");
    assert.ok(cleanBudget.prefix !== null, "expected non-null prefix under node budget stop");
    assert.equal(cleanBudget.prefix.transitions.length, 3);
    assert.equal(cleanBudget.prefix.atStart, false);
  } finally {
    await h.dispose();
  }

  const sh = await createSpatialHarness({ staleRestoredEvidence: true });
  try {
    await sh.memory.initialize();
    await sh.memory.ingestSnapshot(
      snapshotOf(
        [blockStateObservation({ x: 2, y: 64, z: 2 }, "stone", {}, { observedAt: NAVIGATION_NOW })],
        { capturedAt: NAVIGATION_NOW }
      )
    );
    await sh.memory.checkpoint();
    await sh.memory.close();

    const { createMinecraftSpatialMemory } = await import("../src/spatial/index.ts");
    const reopened = createMinecraftSpatialMemory({
      ...sh.config,
      sessionId: "session-b",
      staleRestoredEvidence: true,
    });
    try {
      await reopened.initialize();
      await reopened.ingestSnapshot(
        snapshotOf(
          flatWorldObservations({
            minX: -1,
            maxX: 8,
            minZ: -1,
            maxZ: 1,
            floorY: 63,
            airTop: 66,
          }),
          { capturedAt: NAVIGATION_NOW + 10 }
        )
      );
      const makeNeighborRule = (triggerX: number) => ({
        ...h.rules,
        shapeProvider: {
          version: h.rules.shapeProvider.version,
          resolve(
            state: Parameters<typeof h.rules.shapeProvider.resolve>[0],
            pos: Parameters<typeof h.rules.shapeProvider.resolve>[1],
            read: Parameters<typeof h.rules.shapeProvider.resolve>[2]
          ) {
            if (pos.x === triggerX) {
              read.cell(2, 64, 2);
            }
            return h.rules.shapeProvider.resolve(state, pos, read);
          },
        },
      });

      const zeroPrefixBudget = await reopened.searchRouteCandidate({
        dim: NAVIGATION_DIM,
        target: { x: 7.5, y: 64, z: 0.5 },
        body: NAVIGATION_BODY,
        rules: makeNeighborRule(0),
        allowed: ["walk", "step", "drop"],
        arrival: { kind: "exact" },
        budget: { maxNodes: 4, maxSearchMs: 1_500 },
        clock: () => NAVIGATION_NOW + 10,
      });
      assert.equal(zeroPrefixBudget.status, "BUDGET_EXHAUSTED");
      assert.equal(zeroPrefixBudget.prefix, null);

      const truncatedBudget = await reopened.searchRouteCandidate({
        dim: NAVIGATION_DIM,
        target: { x: 7.5, y: 64, z: 0.5 },
        body: NAVIGATION_BODY,
        rules: makeNeighborRule(2),
        allowed: ["walk", "step", "drop"],
        arrival: { kind: "exact" },
        budget: { maxNodes: 4, maxSearchMs: 1_500 },
        clock: () => NAVIGATION_NOW + 10,
      });
      assert.equal(truncatedBudget.status, "BUDGET_EXHAUSTED");
      assert.ok(truncatedBudget.prefix !== null);
      assert.equal(truncatedBudget.prefix.transitions.length, 1);
      assert.equal(truncatedBudget.prefix.transitions[0]?.to.x, 1.5);
    } finally {
      await reopened.close();
    }
  } finally {
    await sh.dispose();
  }
});

test("INC-057: starting inside an observed nether_portal exits cleanly while blocking entry and re-entry", async (t) => {
  const h = await harness();
  try {
    await h.observe(
      flatWorldObservations({
        minX: -1,
        maxX: 4,
        minZ: -2,
        maxZ: 2,
        floorY: 63,
        airTop: 66,
      })
    );
    // Two-wide nether_portal at x=1..2, z=0, y=64..65
    await h.observe([
      blockStateObservation({ x: 1, y: 64, z: 0 }, "nether_portal", { axis: "x" }, { observedAt: NAVIGATION_NOW + 1 }),
      blockStateObservation({ x: 1, y: 65, z: 0 }, "nether_portal", { axis: "x" }, { observedAt: NAVIGATION_NOW + 1 }),
      blockStateObservation({ x: 2, y: 64, z: 0 }, "nether_portal", { axis: "x" }, { observedAt: NAVIGATION_NOW + 1 }),
      blockStateObservation({ x: 2, y: 65, z: 0 }, "nether_portal", { axis: "x" }, { observedAt: NAVIGATION_NOW + 1 }),
    ]);

    const cases = [
      {
        label: "centered inside portal (1.5,64,0.5) routes out to non-portal target (1.5,64,2.5)",
        start: { x: 1.5, y: 64, z: 0.5 },
        target: { x: 1.5, y: 64, z: 2.5 },
        expectStatus: "FOUND" as const,
      },
      {
        label: "off-center inside portal (1.31,64,0.5) routes out to (1.5,64,-1.5) without stalling on calibration",
        start: { x: 1.31, y: 64, z: 0.5 },
        target: { x: 1.5, y: 64, z: -1.5 },
        expectStatus: "FOUND" as const,
      },
      {
        label: "negative: inside portal (1.5,64,0.5) cannot walk sideways into adjacent portal cell (2.5,64,0.5)",
        start: { x: 1.5, y: 64, z: 0.5 },
        target: { x: 2.5, y: 64, z: 0.5 },
        expectFound: false,
      },
      {
        label: "negative: outside portal (1.5,64,1.5) cannot walk into portal cell (1.5,64,0.5)",
        start: { x: 1.5, y: 64, z: 1.5 },
        target: { x: 1.5, y: 64, z: 0.5 },
        expectFound: false,
      },
    ];

    for (const row of cases) {
      await t.test(row.label, async () => {
        const res = await h.memory.searchRouteCandidate({
          dim: NAVIGATION_DIM,
          target: row.target,
          body: { ...NAVIGATION_BODY, feet: row.start },
          rules: h.rules,
          allowed: ["walk", "step", "drop"],
          arrival: { kind: "near", radius: 0.5 },
          calibrate: true,
          clock: () => NAVIGATION_NOW + 10,
        });
        if ("expectStatus" in row && row.expectStatus === "FOUND") {
          assert.equal(res.status, "FOUND", `${row.label}: ${res.reason}`);
          assert.ok(res.transitions.length >= 1, "expected at least one exit transition");
          for (const tr of res.transitions) {
            const tx = Math.floor(tr.to.x);
            const tz = Math.floor(tr.to.z);
            assert.ok(!(tz === 0 && (tx === 1 || tx === 2)), `route must never step into portal cell: (${tr.to.x},${tr.to.y},${tr.to.z})`);
          }
          // Verify first exit transition directly via verifyRouteTransition
          const first = res.transitions[0]!;
          const verdict = await h.memory.verifyRouteTransition({
            dim: NAVIGATION_DIM,
            kind: first.kind,
            from: first.from,
            to: first.to,
            body: { ...NAVIGATION_BODY, feet: row.start },
            rules: h.rules,
            clock: () => NAVIGATION_NOW + 10,
          });
          assert.equal(verdict.status, "OPEN", `${row.label}: exit verification must be OPEN`);
        } else {
          assert.notEqual(res.status, "FOUND", `${row.label}: must never route into a portal cell`);
          assert.ok(
            res.status === "UNSUPPORTED" || res.boundaries.some((b) => b.status === "UNSUPPORTED"),
            `${row.label}: expected UNSUPPORTED status or boundary, got ${res.status}`
          );
        }
      });
    }

    await t.test("negative: verifyRouteTransition rejects stepping into or staying inside a portal cell", async () => {
      const stayInPortal = await h.memory.verifyRouteTransition({
        dim: NAVIGATION_DIM,
        kind: "walk",
        from: { x: 1.31, y: 64, z: 0.5 },
        to: { x: 1.5, y: 64, z: 0.5 },
        body: { ...NAVIGATION_BODY, feet: { x: 1.31, y: 64, z: 0.5 } },
        rules: h.rules,
        clock: () => NAVIGATION_NOW + 10,
      });
      assert.equal(stayInPortal.status, "UNSUPPORTED");

      const intoAdjacentPortal = await h.memory.verifyRouteTransition({
        dim: NAVIGATION_DIM,
        kind: "walk",
        from: { x: 1.5, y: 64, z: 0.5 },
        to: { x: 2.5, y: 64, z: 0.5 },
        body: { ...NAVIGATION_BODY, feet: { x: 1.5, y: 64, z: 0.5 } },
        rules: h.rules,
        clock: () => NAVIGATION_NOW + 10,
      });
      assert.equal(intoAdjacentPortal.status, "UNSUPPORTED");
    });
  } finally {
    await h.dispose();
  }
});

test("cold-section nether_portal on a chunk and section boundary prepares body sections and exits cleanly", async (t) => {
  const h = await createNavigationHarness();
  t.after(() => h.dispose());
  await h.observe(flatWorldObservations({
    minX: 13,
    maxX: 18,
    minZ: -35,
    maxZ: -29,
    floorY: 63,
    airTop: 66,
  }));
  // Portal at (15..16, 64..65, -32): z=-32 is a chunk boundary (cz=-2 vs -3) and y=64 is a section boundary (sy=4 vs 3).
  await h.observe([
    blockStateObservation({ x: 14, y: 64, z: -32 }, "obsidian", {}, { observedAt: NAVIGATION_NOW + 1 }),
    blockStateObservation({ x: 14, y: 65, z: -32 }, "obsidian", {}, { observedAt: NAVIGATION_NOW + 1 }),
    blockStateObservation({ x: 15, y: 64, z: -32 }, "nether_portal", { axis: "x" }, { observedAt: NAVIGATION_NOW + 1 }),
    blockStateObservation({ x: 15, y: 65, z: -32 }, "nether_portal", { axis: "x" }, { observedAt: NAVIGATION_NOW + 1 }),
    blockStateObservation({ x: 16, y: 64, z: -32 }, "nether_portal", { axis: "x" }, { observedAt: NAVIGATION_NOW + 1 }),
    blockStateObservation({ x: 16, y: 65, z: -32 }, "nether_portal", { axis: "x" }, { observedAt: NAVIGATION_NOW + 1 }),
    blockStateObservation({ x: 17, y: 64, z: -32 }, "obsidian", {}, { observedAt: NAVIGATION_NOW + 1 }),
    blockStateObservation({ x: 17, y: 65, z: -32 }, "obsidian", {}, { observedAt: NAVIGATION_NOW + 1 }),
  ]);
  await h.memory.checkpoint();
  await h.memory.close();

  const cold = createMinecraftSpatialMemory({
    databasePath: h.databasePath,
    world: {
      worldId: WORLD_ID,
      adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
      generation: GENERATION,
    },
    sourceEpoch: NAVIGATION_EPOCH,
    gameVersion: "1.20.1",
  });
  await cold.initialize();
  try {
    const res = await cold.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 15.5, y: 64, z: -33.5 },
      body: { ...NAVIGATION_BODY, feet: { x: 15.5, y: 64, z: -31.5 } },
      rules: h.rules,
      allowed: ["walk", "step", "drop", "jump"],
      arrival: { kind: "near", radius: 0.5, coordinates: "continuous" },
      calibrate: false,
      clock: () => NAVIGATION_NOW + 10,
    });
    assert.equal(res.status, "FOUND", res.reason);
    assert.ok(res.transitions.length >= 1, "expected exit transition from cold portal section");
    for (const tr of res.transitions) {
      assert.ok(
        !(Math.floor(tr.to.z) === -32 && (Math.floor(tr.to.x) === 15 || Math.floor(tr.to.x) === 16)),
        `must not step into portal cell: (${tr.to.x},${tr.to.y},${tr.to.z})`
      );
    }
  } finally {
    await cold.close();
  }
});

test("adjacent nether_portal does not hijack blocked non-portal searches into UNSUPPORTED", async (t) => {
  const cases = [
    {
      label: "outside portal with N/E/W walled off returns NO_PATH_IN_MEMORY rather than portal UNSUPPORTED",
      start: { x: 1.5, y: 64, z: -0.5 },
      target: { x: 1.5, y: 64, z: -5.5 },
      extraBlocks: [
        // Wall off N, E, W of (1, 64, -1); portal sits directly S at (1, 64, 0)
        { x: 1, y: 64, z: -2, name: "netherrack" },
        { x: 1, y: 65, z: -2, name: "netherrack" },
        { x: 0, y: 64, z: -1, name: "netherrack" },
        { x: 0, y: 65, z: -1, name: "netherrack" },
        { x: 2, y: 64, z: -1, name: "netherrack" },
        { x: 2, y: 65, z: -1, name: "netherrack" },
      ],
      expectedStatus: "NO_PATH_IN_MEMORY" as const,
      expectedReasonPattern: /netherrack|collision/,
    },
    {
      label: "inside portal with all non-portal exits walled off returns NO_PATH_IN_MEMORY",
      start: { x: 1.5, y: 64, z: 0.5 },
      target: { x: 1.5, y: 64, z: -5.5 },
      extraBlocks: [
        // Adjacent portal at x=2, walls on N/S/W of (1, 64, 0)
        { x: 1, y: 64, z: -1, name: "netherrack" },
        { x: 1, y: 65, z: -1, name: "netherrack" },
        { x: 1, y: 64, z: 1, name: "netherrack" },
        { x: 1, y: 65, z: 1, name: "netherrack" },
        { x: 0, y: 64, z: 0, name: "netherrack" },
        { x: 0, y: 65, z: 0, name: "netherrack" },
      ],
      expectedStatus: "NO_PATH_IN_MEMORY" as const,
      expectedReasonPattern: /netherrack|collision/,
    },
    {
      label: "negative: genuinely unknown block alongside walls stays UNSUPPORTED",
      start: { x: 1.5, y: 64, z: -0.5 },
      target: { x: 1.5, y: 64, z: -5.5 },
      extraBlocks: [
        { x: 1, y: 64, z: -2, name: "not_a_real_block" },
        { x: 0, y: 64, z: -1, name: "netherrack" },
        { x: 0, y: 65, z: -1, name: "netherrack" },
        { x: 2, y: 64, z: -1, name: "netherrack" },
        { x: 2, y: 65, z: -1, name: "netherrack" },
      ],
      expectedStatus: "UNSUPPORTED" as const,
      expectedReasonPattern: /not_a_real_block|unsupported/i,
    },
    {
      label: "negative: targeting a nether_portal cell stays UNSUPPORTED with explicit portal message",
      start: { x: 1.5, y: 64, z: -0.5 },
      target: { x: 1.5, y: 64, z: 0.5 },
      extraBlocks: [
        { x: 0, y: 64, z: -1, name: "netherrack" },
        { x: 0, y: 65, z: -1, name: "netherrack" },
        { x: 2, y: 64, z: -1, name: "netherrack" },
        { x: 2, y: 65, z: -1, name: "netherrack" },
        { x: 1, y: 64, z: -2, name: "netherrack" },
        { x: 1, y: 65, z: -2, name: "netherrack" },
      ],
      expectedStatus: "UNSUPPORTED" as const,
      expectedReasonPattern: /land movement does not enter portal block nether_portal/,
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async () => {
      const h = await harness();
      try {
        await h.observe(
          flatWorldObservations({
            minX: -1,
            maxX: 4,
            minZ: -6,
            maxZ: 2,
            floorY: 63,
            airTop: 66,
          })
        );
        await h.observe([
          blockStateObservation({ x: 1, y: 64, z: 0 }, "nether_portal", { axis: "x" }, { observedAt: NAVIGATION_NOW + 1 }),
          blockStateObservation({ x: 1, y: 65, z: 0 }, "nether_portal", { axis: "x" }, { observedAt: NAVIGATION_NOW + 1 }),
          blockStateObservation({ x: 2, y: 64, z: 0 }, "nether_portal", { axis: "x" }, { observedAt: NAVIGATION_NOW + 1 }),
          blockStateObservation({ x: 2, y: 65, z: 0 }, "nether_portal", { axis: "x" }, { observedAt: NAVIGATION_NOW + 1 }),
          ...row.extraBlocks.map((b) =>
            blockStateObservation({ x: b.x, y: b.y, z: b.z }, b.name, {}, { observedAt: NAVIGATION_NOW + 2 })
          ),
        ]);
        const res = await h.memory.searchRouteCandidate({
          dim: NAVIGATION_DIM,
          target: row.target,
          body: { ...NAVIGATION_BODY, feet: row.start },
          rules: h.rules,
          allowed: ["walk", "step", "drop"],
          arrival: { kind: "near", radius: 0.5 },
          calibrate: true,
          clock: () => NAVIGATION_NOW + 10,
        });
        assert.equal(res.status, row.expectedStatus, `${row.label}: status=${res.status}, reason=${res.reason}`);
        const detail = `${res.reason} ${res.boundaries.map((b) => b.reason).join(" ")}`;
        assert.match(detail, row.expectedReasonPattern, `${row.label}: ${detail}`);
      } finally {
        await h.dispose();
      }
    });
  }
});

