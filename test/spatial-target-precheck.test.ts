import assert from "node:assert/strict";
import test from "node:test";

import {
  blockStateObservation,
  createNavigationHarness,
  flatWorldObservations,
  NAVIGATION_BODY,
  NAVIGATION_DIM,
  NAVIGATION_NOW,
} from "./fixtures/navigation-fixtures.ts";

function room(targetX: number, width: number, door?: "open" | "closed" | "unobserved") {
  const observations = [];
  const tall = door === "open" || door === "closed";
  for (let x = -10; x <= targetX + 5; x += 1) {
    for (let z = -7; z <= 7; z += 1) {
      const wall = Math.max(Math.abs(x - targetX), Math.abs(z)) === width;
      for (let y = tall ? 60 : 63; y <= (tall ? 70 : 66); y += 1) {
        const entrance = x === targetX - width && z === 0 && (y === 64 || y === 65);
        if (entrance && door === "unobserved") continue;
        observations.push(entrance && tall
          ? blockStateObservation({ x, y, z }, "oak_door", {
              half: y === 64 ? "lower" : "upper", facing: "east", hinge: "left",
              open: String(door === "open"), powered: "false",
            })
          : blockStateObservation({ x, y, z }, y <= 63 || wall ? "stone" : "air"));
      }
    }
  }
  return observations;
}

test("walk-only search rules out a sealed target at short and long distances", async () => {
  for (const targetX of [5, 80]) {
    const harness = await createNavigationHarness();
    try {
      await harness.observe(room(targetX, 2));
      const request = {
        dim: NAVIGATION_DIM,
        target: { x: targetX + 0.5, y: 64, z: 0.5 },
        body: NAVIGATION_BODY,
        rules: harness.rules,
        allowed: ["walk"] as const,
        clock: () => NAVIGATION_NOW,
      };
      const result = await harness.memory.searchRouteCandidate({ ...request, budget: { maxNodes: 128 } });

      assert.equal(result.status, "NO_PATH_IN_MEMORY", `${targetX}m: ${result.reason}`);
      assert.equal(result.budget, null);
      assert.ok(result.stats.nodesExpanded > 0 && result.stats.nodesExpanded <= 80);
      assert.equal(result.searches, 0);
      assert.ok(result.boundaries.some((boundary) => boundary.evidenceCells?.length));

      const tiny = await harness.memory.searchRouteCandidate({ ...request, budget: { maxNodes: 127 } });
      assert.equal(tiny.status, "BUDGET_EXHAUSTED", `${targetX}m: ${tiny.reason}`);
      assert.equal(tiny.budget, "nodes");
      assert.equal(tiny.searches, 1);
    } finally {
      await harness.dispose();
    }
  }
});

test("reverse reachability follows a one-way drop from a two-block ledge into a pit", async () => {
  const harness = await createNavigationHarness();
  try {
    const observations = [];
    for (let x = -2; x <= 5; x += 1) {
      for (let z = -2; z <= 2; z += 1) {
        const floor = z === 0 && x >= 0 && x <= 2 ? x === 2 ? 63 : 65 : 70;
        for (let y = 61; y <= 72; y += 1) {
          observations.push(blockStateObservation({ x, y, z }, y <= floor ? "stone" : "air"));
        }
      }
    }
    await harness.observe(observations);
    const target = { x: 2.5, y: 64, z: 0.5 };
    const result = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target,
      body: { ...NAVIGATION_BODY, feet: { x: 0.5, y: 66, z: 0.5 } },
      rules: harness.rules,
      allowed: ["walk", "drop"],
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(result.status, "FOUND", result.reason);
    assert.equal(result.searches, 1);
    assert.deepEqual(result.points.at(-1), target);
    assert.deepEqual(result.transitions.map(edge => edge.kind), ["walk", "drop"]);
  } finally {
    await harness.dispose();
  }
});

test("reverse reachability includes lower step predecessors and jump-range predecessors", async () => {
  for (const row of [
    { target: { x: 2.5, y: 65, z: 0.5 }, allowed: ["walk", "step"], expected: ["walk", "step"] },
    { target: { x: 4.5, y: 64, z: 0.5 }, allowed: ["jump"], expected: ["jump", "jump"] },
  ] as const) {
    const harness = await createNavigationHarness();
    try {
      const observations = [];
      for (let x = -2; x <= 6; x += 1) {
        for (let z = -2; z <= 2; z += 1) {
          let floor = 70;
          if (z === 0 && x >= 0 && x <= Math.floor(row.target.x)) {
            floor = row.target.y === 65 ? (x === 2 ? 64 : 63) : (x % 2 === 0 ? 63 : 60);
          }
          for (let y = 60; y <= 72; y += 1) {
            observations.push(blockStateObservation({ x, y, z }, y <= floor ? "stone" : "air"));
          }
        }
      }
      await harness.observe(observations);
      const result = await harness.memory.searchRouteCandidate({
        dim: NAVIGATION_DIM,
        target: row.target,
        body: NAVIGATION_BODY,
        rules: harness.rules,
        allowed: row.allowed,
        geometryLimits: { maxJumpDistance: 2 },
        clock: () => NAVIGATION_NOW,
      });
      assert.equal(result.status, "FOUND", `${row.allowed.join(", ")}: ${result.reason}`);
      assert.deepEqual(result.points.at(-1), row.target);
      assert.deepEqual(result.transitions.map(edge => edge.kind), row.expected);
    } finally {
      await harness.dispose();
    }
  }
});

test("an unobserved predecessor at the target enclosure hands off to forward search", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(room(5, 2, "unobserved"));
    const result = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 5.5, y: 64, z: 0.5 },
      body: NAVIGATION_BODY,
      rules: harness.rules,
      allowed: ["walk"],
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(result.status, "INSUFFICIENT_EVIDENCE", result.reason);
    assert.equal(result.searches, 1);
  } finally {
    await harness.dispose();
  }
});

test("an open basin hands off to forward search when it exceeds the reverse node cap", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(flatWorldObservations({
      minX: -2, maxX: 40, minZ: -10, maxZ: 10, floorY: 63, airTop: 66,
    }));
    const target = { x: 25.5, y: 64, z: 0.5 };
    const result = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target,
      body: NAVIGATION_BODY,
      rules: harness.rules,
      allowed: ["walk"],
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(result.status, "FOUND", result.reason);
    assert.equal(result.searches, 1);
    assert.deepEqual(result.points.at(-1), target);
    assert.equal(result.cost, 25);
  } finally {
    await harness.dispose();
  }
});

test("cell-coordinate near search covers every legal goal on either side of a door", async () => {
  for (const row of [
    { door: "closed", width: 3, status: "NO_PATH_IN_MEMORY" },
    { door: "open", width: 3, status: "FOUND" },
    { door: "closed", width: 1, status: "FOUND" },
  ] as const) {
    const harness = await createNavigationHarness();
    try {
      await harness.observe(room(5, row.width, row.door));
      const result = await harness.memory.searchRouteCandidate({
        dim: NAVIGATION_DIM,
        target: { x: 5.1, y: 64, z: 0.1 },
        body: NAVIGATION_BODY,
        rules: harness.rules,
        allowed: ["walk"],
        arrival: { kind: "near", radius: 2, coordinates: "cell" },
        clock: () => NAVIGATION_NOW,
      });
      assert.equal(result.status, row.status, `${row.door} door, walls at ${row.width}m: ${result.reason}`);
      if (row.status === "NO_PATH_IN_MEMORY") {
        assert.ok(result.stats.nodesExpanded <= 80);
        assert.equal(result.searches, 0);
      } else {
        assert.deepEqual(result.points.at(-1), { x: 3.5, y: 64, z: 0.5 });
        assert.equal(result.searches, 1);
      }
    } finally {
      await harness.dispose();
    }
  }
});
