import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftNavigation } from "../src/navigation/index.ts";
import {
  NAVIGATION_NOW,
  blockStateObservation,
  createNavigationHarness,
  flatWorldObservations,
  type NavigationHarness,
} from "./fixtures/navigation-fixtures.ts";
import { createFakeBody, type FakeBodyOptions } from "./fixtures/navigation-body.ts";

const FLAT = {
  minX: -3,
  maxX: 32,
  minZ: -6,
  maxZ: 6,
  floorY: 63,
  airTop: 67,
} as const;

async function setup(
  options: {
    readonly world?: Parameters<typeof flatWorldObservations>[0];
    readonly extra?: ReturnType<typeof blockStateObservation>[];
    readonly body?: FakeBodyOptions;
  } = {}
): Promise<{
  readonly harness: NavigationHarness;
  readonly body: ReturnType<typeof createFakeBody>;
  readonly navigation: ReturnType<typeof createMinecraftNavigation>;
}> {
  const harness = await createNavigationHarness();
  await harness.observe(flatWorldObservations(options.world ?? FLAT));
  if (options.extra !== undefined) await harness.observe(options.extra);
  const body = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    ...options.body,
  });
  const navigation = createMinecraftNavigation({
    body,
    spatial: harness.memory,
    now: () => NAVIGATION_NOW,
  });
  return { harness, body, navigation };
}

test("travel_to reports ARRIVED only from a measured stance", async () => {
  const { harness, body, navigation } = await setup();
  try {
    const result = await navigation.travelTo({
      delegationId: "travel-1",
      target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.equal(result.stopReason, "arrived");
    assert.ok(result.lastMeasure?.onGround);
    assert.ok(Math.abs((result.lastPosition?.x ?? 0) - 4.5) < 0.01);
    assert.ok(result.segments.length >= 1);
    assert.ok(result.actions.length >= 1);
    assert.ok(result.evidence.captureIds.length > 0);
    assert.equal(result.continuation?.eligible, false);
    assert.equal(body.calls.walkWaypoints >= 1, true);
    assert.equal(Object.isFrozen(result), true);
  } finally {
    await harness.dispose();
  }
});

test("a long walk rolls verified windows without a boundary release", async () => {
  const { harness, body, navigation } = await setup();
  try {
    const result = await navigation.travelTo({
      delegationId: "travel-rolling",
      target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.ok(
      body.calls.rolledWindows >= 1,
      "the coordinator supplied a next verified window"
    );
    assert.equal(
      body.calls.walkWaypoints,
      2,
      "two rolling actions cover twenty cells"
    );
    assert.ok(
      result.budget.used.distance >= 19,
      `distance is charged across rolled windows: ${result.budget.used.distance}`
    );
    assert.ok(Math.abs((result.lastPosition?.x ?? 0) - 20.5) < 0.01);
  } finally {
    await harness.dispose();
  }
});

test("rolling survives a re-anchored measured stance", async () => {
  const { harness, body, navigation } = await setup({
    body: { walkEndOffset: 0.1 },
  });
  try {
    const result = await navigation.travelTo({
      delegationId: "travel-rolling-offset",
      target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.ok(body.calls.rolledWindows >= 1);
    assert.equal(body.calls.walkWaypoints, 2);
  } finally {
    await harness.dispose();
  }
});

test("a vertical target is never reported as ARRIVED", async () => {
  const { harness, navigation } = await setup();
  try {
    const result = await navigation.travelTo({
      delegationId: "travel-vertical",
      target: { kind: "cell", position: { x: 4, y: 65, z: 0 } },
      arrival: { kind: "exact" },
    });
    assert.notEqual(result.status, "ARRIVED", result.summary);
    assert.notEqual(result.stopReason, "arrived");
    assert.equal(
      result.lastPosition === null ||
        Math.abs(result.lastPosition.y - 65) > 0.01 ||
        result.status === "INSUFFICIENT_EVIDENCE" ||
        result.status === "BLOCKED",
      true
    );
  } finally {
    await harness.dispose();
  }
});

test("unobserved terrain returns insufficient evidence and no segment", async () => {
  const harness = await createNavigationHarness();
  try {
    const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
    const navigation = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    const result = await navigation.travelTo({
      delegationId: "travel-unknown",
      target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
    });
    assert.equal(result.status, "INSUFFICIENT_EVIDENCE", result.summary);
    assert.equal(result.segments.length, 0);
    assert.equal(result.actions.length, 0);
  } finally {
    await harness.dispose();
  }
});

test("a step transition is executed through B05 and measured before ARRIVED", async () => {
  const { harness, navigation, body } = await setup({
    body: {
      solid: (x, y, z) => y === 63 || (x === 2 && y === 64 && z === 0),
    },
    extra: [
      blockStateObservation({ x: 2, y: 64, z: 0 }, "stone", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
      blockStateObservation({ x: 2, y: 65, z: 0 }, "air", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
      blockStateObservation({ x: 2, y: 66, z: 0 }, "air", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
    ],
  });
  try {
    const result = await navigation.travelTo({
      delegationId: "travel-step",
      target: { kind: "feet", position: { x: 2.5, y: 65, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.ok(
      result.segments.some((segment) => segment.kind === "step"),
      JSON.stringify(result.segments.map((segment) => segment.kind))
    );
    assert.equal(body.calls.pressKeys >= 1, true);
  } finally {
    await harness.dispose();
  }
});

test("a fully observed diagonal route is searched once and walked in bounded windows", async () => {
  const { harness, navigation } = await setup({
    world: {
      minX: -4,
      maxX: 24,
      minZ: -4,
      maxZ: 24,
      floorY: 63,
      airTop: 67,
    },
  });
  try {
    const result = await navigation.travelTo({
      delegationId: "travel-diagonal-long",
      target: { kind: "feet", position: { x: 18.5, y: 64, z: 18.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.equal(result.budget.used.searchRuns, 1);
    assert.equal(result.evidence.spatialSearchRuns.length, 1);
    // Each verified window rolls into the next while the body walks, so two
    // actions cover the eighteen diagonal cells.
    assert.equal(result.segments.length, 2);
    for (const point of result.trace) {
      assert.ok(Math.abs(point.x - point.z) < 1e-6, JSON.stringify(point));
    }
  } finally {
    await harness.dispose();
  }
});

test("a local fractional exact target is aligned through the real spatial verify", async () => {
  const { harness, navigation, body } = await setup();
  try {
    const result = await navigation.travelTo({
      delegationId: "travel-fractional-alignment",
      target: { kind: "feet", position: { x: 0.8, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.equal(result.budget.used.searchRuns, 0);
    assert.equal(body.calls.walkWaypoints, 1);
    assert.ok(Math.abs((result.lastPosition?.x ?? 0) - 0.8) < 1e-6);
  } finally {
    await harness.dispose();
  }
});

test("the cumulative budget is not reset between segments", async () => {
  const { harness, navigation } = await setup();
  try {
    const result = await navigation.travelTo({
      delegationId: "travel-budget",
      target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
      budget: { maxSegments: 1 },
    });
    assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
    assert.equal(result.budget.used.segments, 1);
    assert.ok((result.lastPosition?.x ?? 0) > 1);
    assert.equal(result.continuation?.eligible, true);
    assert.equal(result.continuation?.used.segments, 1);
  } finally {
    await harness.dispose();
  }
});

test("a continuation extends the budget without resetting spent amounts", async () => {
  const { harness, navigation } = await setup();
  try {
    const target = { kind: "feet" as const, position: { x: 20.5, y: 64, z: 0.5 } };
    const first = await navigation.travelTo({
      delegationId: "travel-resume",
      target,
      budget: { maxSegments: 1 },
    });
    assert.equal(first.status, "BUDGET_EXHAUSTED", first.summary);
    const firstUsed = first.budget.used.segments;
    const second = await navigation.travelTo({
      delegationId: "travel-resume",
      target,
      continuation: {
        delegationId: "travel-resume",
        extendBudget: { maxSegments: 16 },
      },
    });
    assert.equal(second.status, "ARRIVED", second.summary);
    assert.ok(second.budget.used.segments > firstUsed);
    assert.ok(second.budget.used.segments >= 2);
  } finally {
    await harness.dispose();
  }
});

test("cancelling mid-segment keeps the real displacement and releases control", async () => {
  const { harness, navigation } = await setup({
    body: { slowMoveMs: 400, halfMoveThenWait: true },
  });
  try {
    const running = navigation.travelTo({
      delegationId: "travel-cancel",
      target: { kind: "feet", position: { x: 10.5, y: 64, z: 0.5 } },
    });
    setTimeout(() => navigation.cancel("test-cancel"), 60);
    const result = await running;
    assert.equal(result.status, "CANCELLED", result.summary);
    assert.ok((result.lastPosition?.x ?? 0) > 0.5);
    assert.equal(result.actions.length, 1);
    assert.equal(result.actions[0]?.controlState?.releaseConfirmed, true);
    assert.ok(
      (result.actions[0]?.waypointProgress?.reached ?? 0) > 0,
      JSON.stringify(result.actions[0]?.waypointProgress)
    );
    assert.equal(navigation.readDiagnostics().cancelledDelegations, 1);
  } finally {
    await harness.dispose();
  }
});

test("a second concurrent delegation is rejected as busy, never queued", async () => {
  const { harness, navigation } = await setup({
    body: { slowMoveMs: 200, halfMoveThenWait: true },
  });
  try {
    const first = navigation.travelTo({
      delegationId: "travel-busy-1",
      target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
    });
    const second = await navigation.travelTo({
      delegationId: "travel-busy-2",
      target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
    });
    assert.equal(second.status, "BUSY");
    assert.equal(second.segments.length, 0);
    await first;
    assert.equal(navigation.readDiagnostics().busyRejections, 1);
  } finally {
    await harness.dispose();
  }
});

test("explore_toward follows the caller bearing and stops on measured distance", async () => {
  const { harness, navigation } = await setup();
  try {
    const result = await navigation.exploreToward({
      delegationId: "explore-east",
      direction: "E",
      distance: 5,
      maxLateral: 1,
    });
    assert.equal(result.status, "STOPPED", result.summary);
    assert.equal(result.stopReason, "distance_met");
    assert.ok(result.progress.along >= 4.5);
    assert.ok(result.progress.lateral <= 0.05);
    assert.ok(result.trace.length >= 2);
    for (const point of result.trace) {
      assert.ok(Math.abs(point.z - 0.5) < 0.01, "the bearing was not changed");
    }
    assert.equal(result.segments[0]?.ingest?.ok, true);
    assert.ok((result.segments[0]?.ingest?.accepted ?? 0) > 0);
  } finally {
    await harness.dispose();
  }
});

test("explore_toward observes a searched boundary and keeps advancing", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(
      flatWorldObservations({
        minX: 0,
        maxX: 0,
        minZ: -1,
        maxZ: 1,
        floorY: 63,
        airTop: 67,
      })
    );
    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
    });
    const navigation = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    const result = await navigation.exploreToward({
      delegationId: "explore-boundary-observation",
      direction: "E",
      distance: 3,
      maxLateral: 0,
    });
    assert.equal(result.status, "STOPPED", result.summary);
    assert.equal(result.stopReason, "distance_met");
    assert.ok(result.progress.along >= 2.5, result.summary);
    assert.ok(
      body.calls.sampledCells >= 12,
      `the exploration did not re-read successive boundaries: ${body.calls.sampledCells}`
    );
    const observed = result.diagnostics.filter((line) =>
      line.startsWith("observed ")
    );
    assert.ok(observed.length >= 2, result.diagnostics.join("\n"));
    assert.match(observed[0]!, /^observed \d+ boundary cells \(.+\); changed=\d+$/);
    assert.ok(
      result.evidence.spatialSearchRuns.length >= 3,
      `expected repeated searches after observation: ${result.evidence.spatialSearchRuns.length}`
    );
  } finally {
    await harness.dispose();
  }
});

test("explore_toward falls back when a boundary read yields no usable evidence", async () => {
  const cases = [
    {
      name: "unknown sample cells",
      body: { ignoreSampleCells: true },
      diagnostic: "frontier probe",
    },
    {
      name: "sample failure",
      body: { sampleCellsError: "fixture sample failure" },
      diagnostic: "boundary observation failed",
    },
  ] as const;
  for (const item of cases) {
    const harness = await createNavigationHarness();
    try {
      await harness.observe(
        flatWorldObservations({
          minX: 0,
          maxX: 0,
          minZ: -1,
          maxZ: 1,
          floorY: 63,
          airTop: 67,
        })
      );
      const body = createFakeBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        ...item.body,
      });
      const navigation = createMinecraftNavigation({
        body,
        spatial: harness.memory,
        now: () => NAVIGATION_NOW,
      });
      const result = await navigation.exploreToward({
        delegationId: `explore-boundary-${item.name}`,
        direction: "E",
        distance: 3,
        maxLateral: 0,
      });
      assert.equal(
        result.status,
        "INSUFFICIENT_EVIDENCE",
        `${item.name}: ${result.summary}`
      );
      assert.ok(body.calls.sampledCells > 0, `${item.name}: no sample requested`);
      assert.equal(
        result.evidence.spatialSearchRuns.length,
        1,
        `${item.name}: a no-change read triggered another search`
      );
      assert.ok(
        result.diagnostics.some((line) => line.includes(item.diagnostic)),
        `${item.name}: ${result.diagnostics.join("\n")}`
      );
      const probe = result.diagnostics.find((line) =>
        line.includes("frontier probe")
      );
      assert.ok(probe, `${item.name}: missing probe diagnostics`);
      assert.match(probe, /unknown=\d+/, item.name);
      assert.match(probe, /truncated=(true|false)/, item.name);
    } finally {
      await harness.dispose();
    }
  }
});

test("explore_toward stops at a wall without changing direction", async () => {
  const wall: ReturnType<typeof blockStateObservation>[] = [];
  for (let z = -4; z <= 4; z += 1) {
    for (let y = 64; y <= 65; y += 1) {
      wall.push(
        blockStateObservation({ x: 2, y, z }, "stone", {}, {
          observedAt: NAVIGATION_NOW + 1,
        })
      );
    }
  }
  const { harness, navigation } = await setup({ extra: wall });
  try {
    const result = await navigation.exploreToward({
      delegationId: "explore-wall",
      direction: "E",
      distance: 6,
      maxLateral: 0,
    });
    assert.notEqual(result.status, "EXPLORED", result.summary);
    assert.ok(
      result.status === "INSUFFICIENT_EVIDENCE" || result.status === "BLOCKED",
      result.status
    );
    assert.ok(result.progress.lateral <= 0.05);
    for (const point of result.trace) {
      assert.ok(Math.abs(point.z - 0.5) < 0.01);
      assert.ok(point.x <= 2.01);
    }
  } finally {
    await harness.dispose();
  }
});

test("until-visible requires a current-view entity and reports the sighting", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(flatWorldObservations(FLAT));
    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      visibleEntities: [
        {
          entityId: "7",
          type: "cow",
          distance: 6,
          position: { x: 6.5, y: 64, z: 0.5 },
        },
      ],
    });
    const navigation = createMinecraftNavigation({
      body,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    const result = await navigation.exploreToward({
      delegationId: "explore-cow",
      direction: "E",
      distance: 10,
      maxLateral: 2,
      stop: { kind: "until-visible", target: "cow", maxDistance: 16 },
    });
    assert.equal(result.status, "EXPLORED", result.summary);
    assert.equal(result.stopReason, "until_visible");
    assert.equal(result.sighting?.entityId, "7");
    assert.equal(result.segments.length, 0);
  } finally {
    await harness.dispose();
  }
});

test("invalid edit authorization is rejected without physical effect", async () => {
  const { harness, navigation, body } = await setup();
  try {
    const result = await navigation.travelTo({
      delegationId: "travel-dig",
      target: { kind: "feet", position: { x: 2.5, y: 64, z: 0.5 } },
      editAuthorization: { dig: false, place: false },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    // The explicit non-false form is not expressible in the type; the runtime
    // check is exercised by the malformed-shape test below.
    const malformed = await navigation.travelTo({
      delegationId: "travel-bad",
      target: { kind: "feet", position: { x: 2.5, y: 64, z: 0.5 } },
      editAuthorization: { dig: true } as unknown as { dig: false },
    });
    assert.equal(malformed.status, "FAILED");
    assert.equal(malformed.stopReason, "invalid_request");
    assert.equal(body.calls.walkWaypoints, 1);
  } finally {
    await harness.dispose();
  }
});
