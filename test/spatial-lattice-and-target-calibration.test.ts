import assert from "node:assert/strict";
import test from "node:test";

import {
  blockStateObservation,
  createNavigationHarness,
  NAVIGATION_BODY,
  NAVIGATION_DIM,
  NAVIGATION_NOW,
} from "./fixtures/navigation-fixtures.ts";

test("search calibrates off-center starts before entering a one-block-wide stairwell", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const observations = [];
  for (let z = -1; z <= 8; z += 1) {
    const footY = 64 - Math.min(4, Math.max(0, z - 1));
    for (let x = -2; x <= 2; x += 1) {
      for (let y = 58; y <= 67; y += 1) {
        const solid = y < footY || (z >= 2 && x !== 0);
        observations.push(blockStateObservation({ x, y, z }, solid ? "stone" : "air"));
      }
    }
  }
  await harness.observe(observations);
  const target = { x: 0.5, y: 60, z: 6.5 };
  const base = {
    dim: NAVIGATION_DIM,
    target,
    rules: harness.rules,
    allowed: ["walk", "drop"] as const,
    clock: () => NAVIGATION_NOW,
  };
  await t.test("keeps the fractional stance when calibration is omitted or disabled", async () => {
    const feet = { x: 0.18, y: 64, z: 0.84 };
    for (const options of [{}, { calibrate: false }]) {
      const result = await harness.memory.searchRouteCandidate({
        ...base,
        ...options,
        target: { x: 1.5, y: 64, z: 0.5 },
        body: { ...NAVIGATION_BODY, feet },
        arrival: { kind: "near", radius: 0.5 },
      });
      assert.equal(result.status, "FOUND", result.reason);
      assert.equal(result.preparation, null);
      assert.deepEqual(result.from, feet);
      assert.equal(result.transitions.length, 1);
      assert.deepEqual(result.transitions[0]?.from, feet);
      const end = result.transitions[0]!.to;
      assert.ok(Math.abs(end.x - 1.18) < 1e-9);
      assert.equal(end.y, 64);
      assert.equal(end.z, 0.84);
    }
  });

  const calibrated = { ...base, calibrate: true };
  for (const [label, feet, status, budget] of [
    ["caller abort during centering", { x: 0.18, y: 64, z: 0.84 }, "CANCELLED", null],
    ["deadline during target snapping", NAVIGATION_BODY.feet, "BUDGET_EXHAUSTED", "time"],
    ["read cap during remembered centering", { x: 0.18, y: 64, z: 0.84 }, "BUDGET_EXHAUSTED", "reads"],
  ] as const) {
    await t.test(label, async () => {
      const controller = new AbortController();
      let now = NAVIGATION_NOW;
      let cellsResolved = 0;
      const rules = {
        ...harness.rules,
        shapeProvider: {
          ...harness.rules.shapeProvider,
          resolve(...args: Parameters<typeof harness.rules.shapeProvider.resolve>) {
            cellsResolved += 1;
            if (status === "CANCELLED") controller.abort();
            if (budget === "time") now += 100;
            return harness.rules.shapeProvider.resolve(...args);
          },
        },
      };
      const result = await harness.memory.searchRouteCandidate({
        ...calibrated,
        target: { x: 1, y: 60, z: 6 },
        body: { ...NAVIGATION_BODY, feet },
        arrival: { kind: "near", radius: 1.1 },
        rules,
        evidenceMode: budget === "reads" ? "remembered" : "current",
        clock: () => now,
        signal: controller.signal,
        budget: {
          deadlineMs: NAVIGATION_NOW + 100,
          ...(budget === "reads" ? { maxSurfaceReads: 1 } : {}),
        },
      });
      assert.equal(result.status, status, result.reason);
      assert.equal(result.budget, budget);
      assert.ok(result.points.every((point) => point.x === feet.x && point.y === feet.y && point.z === feet.z));
      assert.deepEqual(result.transitions, []);
      assert.equal(result.stats.surfaceReads, 1);
      assert.equal(cellsResolved, 1);
    });
  }
  for (const [label, feet] of [
    ["straddling two boundaries", { x: 0.18, y: 64, z: 0.84 }],
    ["negative fractional X", { x: -0.12, y: 64, z: 0.63 }],
  ] as const) {
    await t.test(label, async () => {
      const result = await harness.memory.searchRouteCandidate({
        ...calibrated,
        body: { ...NAVIGATION_BODY, feet },
      });
      const centered = { x: Math.floor(feet.x) + 0.5, y: 64, z: 0.5 };
      assert.equal(result.status, "FOUND", result.reason);
      assert.deepEqual(result.from, feet);
      assert.deepEqual(result.points.slice(0, 2), [feet, centered]);
      assert.deepEqual(result.points.at(-1), target);
      assert.deepEqual(result.transitions[0], {
        kind: "walk",
        from: feet,
        to: centered,
        cost: Math.hypot(centered.x - feet.x, centered.z - feet.z),
        hazards: [],
      });
      assert.equal(result.transitions.filter((edge) => edge.kind === "drop").length, 4);
      const edgeCost = result.transitions.reduce((cost, edge) => cost + edge.cost, 0);
      assert.ok(Math.abs(result.cost - edgeCost) < 1e-9);
    });
  }

  for (const [label, supplied, coordinates, goalMetric, endpoint] of [
    ["solid tread", { x: 0, y: 59, z: 5 }, "cell", "3d", { x: 0.5, y: 60, z: 5.5 }],
    ["tunnel wall", { x: 1, y: 60, z: 6 }, "continuous", "3d", target],
    ["air above floor", { x: 0, y: 61, z: 6 }, "cell", "3d", target],
    ["horizontal arrival", { x: 0, y: 66, z: 6 }, "cell", "horizontal", target],
  ] as const) {
    await t.test(label, async () => {
      const arrival = { kind: "near", radius: 1.1, coordinates } as const;
      const result = await harness.memory.searchRouteCandidate({
        ...calibrated,
        target: supplied,
        body: NAVIGATION_BODY,
        arrival,
        goalMetric,
      });
      assert.equal(result.status, "FOUND", result.reason);
      assert.deepEqual(result.target, supplied);
      assert.deepEqual(result.arrival, arrival);
      assert.equal(result.goalMetric, goalMetric);
      assert.deepEqual(result.points.at(-1), endpoint);
    });
  }

  for (const [label, supplied, expected] of [
    ["preserves a distant fractional lattice target", { x: 2.18, y: 64, z: 0.84 }, "FOUND"],
    ["preserves local exact arrival without centering", { x: 0.18, y: 64, z: 0.84 }, "FOUND"],
    ["rejects a local exact target outside the original lattice", { x: 0.5, y: 64, z: 0.5 }, "UNSUPPORTED"],
  ] as const) {
    await t.test(label, async () => {
      const feet = { x: 0.18, y: 64, z: 0.84 };
      const result = await harness.memory.searchRouteCandidate({
        ...calibrated,
        target: supplied,
        body: { ...NAVIGATION_BODY, feet },
        arrival: { kind: "exact" },
      });
      assert.equal(result.status, expected, result.reason);
      if (expected === "FOUND") {
        const end = result.points.at(-1)!;
        assert.ok(Math.hypot(end.x - supplied.x, end.y - supplied.y, end.z - supplied.z) < 1e-9);
        assert.ok(result.points.every((point) => Math.abs(point.x - feet.x - Math.round(point.x - feet.x)) < 1e-9));
      }
    });
  }

  await t.test("skips wall-overlapping target snaps when walk is disallowed", async () => {
    const feet = { x: 0.18, y: 64, z: 1.5 };
    const result = await harness.memory.searchRouteCandidate({
      ...calibrated,
      target: { x: 0.5, y: 62, z: 2.5 },
      body: { ...NAVIGATION_BODY, feet },
      allowed: ["drop"],
      arrival: { kind: "near", radius: 2.4 },
    });
    assert.equal(result.status, "FOUND", result.reason);
    assert.equal(result.searches, 1);
    assert.deepEqual(result.points, [feet]);
    assert.deepEqual(result.transitions, []);
  });

  await t.test("falls back to the original stance in a tight near-arrival pocket", async () => {
    const feet = { x: 0.18, y: 64, z: 0.84 };
    const result = await harness.memory.searchRouteCandidate({
      ...calibrated,
      target: { x: 0.19, y: 64, z: 0.84 },
      body: { ...NAVIGATION_BODY, feet },
      arrival: { kind: "near", radius: 0.04 },
      corridor: { origin: feet, bearing: { x: 1, z: 0 }, maxLateral: 0.4, minAlong: -0.35, maxAlong: 0.35 },
    });
    assert.equal(result.status, "FOUND", result.reason);
    assert.equal(result.searches, 2);
    assert.deepEqual(result.points, [feet]);
    assert.deepEqual(result.transitions, []);
  });

  await t.test("prepares a prefix from the original stance when the target is unobserved", async () => {
    const feet = { x: 0.18, y: 64, z: 0.84 };
    const result = await harness.memory.searchRouteCandidate({
      ...calibrated,
      target: { x: 0, y: 60, z: 15 },
      body: { ...NAVIGATION_BODY, feet },
      arrival: { kind: "near", radius: 1, coordinates: "cell" },
    });
    assert.equal(result.status, "INSUFFICIENT_EVIDENCE", result.reason);
    assert.deepEqual(result.prefix?.points.slice(0, 2), [feet, NAVIGATION_BODY.feet]);
    assert.deepEqual(result.prefix?.endpoint, { x: 0.5, y: 60, z: 8.5 });
    assert.equal(result.prefix?.distanceToTarget, 7);
    assert.equal(result.prefix?.atStart, false);
  });
});
