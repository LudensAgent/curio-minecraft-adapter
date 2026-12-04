import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import type { MinecraftRouteMovementKind } from "../src/spatial/navigation-types.ts";
import {
  NAVIGATION_BODY, NAVIGATION_DIM, NAVIGATION_NOW,
  blockStateObservation, createNavigationHarness,
} from "./fixtures/navigation-fixtures.ts";

async function search(
  t: TestContext,
  blockAt: (x: number, y: number, z: number) => string,
  target = { x: 4.5, y: 64, z: 0.5 },
  allowed: readonly MinecraftRouteMovementKind[] = ["walk", "step", "drop", "jump"],
  start: { x: number; y: number; z: number } = NAVIGATION_BODY.feet
) {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const observations = [];
  for (let x = -3; x <= 10; x += 1) {
    for (let z = -4; z <= 5; z += 1) {
      for (let y = 55; y <= 71; y += 1) {
        observations.push(blockStateObservation({ x, y, z }, blockAt(x, y, z)));
      }
    }
  }
  await harness.observe(observations);
  return harness.memory.searchRouteCandidate({
    dim: NAVIGATION_DIM, body: { ...NAVIGATION_BODY, feet: start }, target,
    rules: harness.rules, geometryLimits: { maxJumpDistance: 2 }, allowed, arrival: { kind: "exact" }, clock: () => NAVIGATION_NOW,
  });
}

const flat = (y: number) => y <= 63 ? "stone" : "air";

for (const block of ["fire", "soul_fire", "lava", "cactus"]) {
  test(`jump through body-height ${block} in an enclosed corridor is blocked`, async (t) => {
    const route = await search(t, (x, y, z) =>
      z !== 0 || x < 0 || x > 4 ? "stone" : x === 2 && y === 64 ? block : flat(y));
    assert.equal(route.status, "NO_PATH_IN_MEMORY", route.reason);
    assert.equal(route.reason, `route enters ${block} hazard at (2,64,0)`);
  });
}

for (const block of ["fire", "soul_fire", "lava", "cactus"]) {
  test(`open terrain detours around body-height ${block}`, async (t) => {
    const route = await search(t, (x, y, z) => x === 2 && y === 64 && z === 0 ? block : flat(y));
    assert.equal(route.status, "FOUND", route.reason);
    assert.ok(route.points.some(point => Math.floor(point.z) !== 0));
    assert.ok(route.transitions.every(({ from, to }) =>
      Math.floor(from.z) !== 0 || Math.floor(to.z) !== 0 ||
      Math.max(from.x, to.x) < 2 || Math.min(from.x, to.x) >= 3));
  });
}

for (const block of ["lava", "fire"]) {
  test(`walk takes a full block of clearance from adjacent ${block}`, async (t) => {
    const route = await search(t, (x, y, z) =>
      x === 3 && y === (block === "lava" ? 63 : 64) && z === 1 ? block : flat(y),
      { x: 7.5, y: 64, z: 0.5 }, ["walk"]);
    assert.equal(route.status, "FOUND", route.reason);
    assert.ok(route.points.every(({ x, z }) =>
      Math.abs(Math.floor(x) - 3) > 1 || Math.abs(Math.floor(z) - 1) > 1),
    JSON.stringify(route.points));
  });

  test(`diagonal route avoids the body-height ${block} corner`, async (t) => {
    const route = await search(t, (x, y, z) => x === 1 && y === 64 && z === 0 ? block : flat(y),
      { x: 1.5, y: 64, z: 1.5 });
    assert.equal(route.status, "FOUND", route.reason);
    assert.ok(route.transitions.length > 1);
  });
}

for (const block of ["lava", "magma_block"]) {
  test(`jump clears a recessed ${block} trench`, async (t) => {
    const route = await search(t, (x, y, z) =>
      z !== 0 || x < 0 || x > 4 ? "stone" : x === 2 && y === 63 ? block : flat(y));
    assert.equal(route.status, "FOUND", route.reason);
    assert.ok(route.transitions.some(({ kind, from, to }) => kind === "jump" && from.x === 1.5 && to.x === 3.5));
  });
}

test("land route can leave a fire at its starting stance", async (t) => {
  const route = await search(t, (x, y, z) => x === 0 && y === 64 && z === 0 ? "fire" : flat(y));
  assert.equal(route.status, "FOUND", route.reason);
  assert.ok(route.transitions.length > 0);
});

for (const lavaY of [63, 64]) {
  test(`one-wide stone bridge remains traversable beside lava at y=${lavaY}`, async (t) => {
    const route = await search(t, (_x, y, z) =>
      z === 0 ? flat(y) : Math.abs(z) === 1 && y === lavaY ? "lava" : "air",
      { x: 4.5, y: 64, z: 0.5 }, ["walk"]);
    assert.equal(route.status, "FOUND", route.reason);
    assert.ok(route.points.every(point => Math.floor(point.z) === 0));
  });
}

for (const [label, hazardX] of [["above jump gap", 2], ["above takeoff cell", 1]] as const) {
  test(`jump under hanging lava at y=66 (${label}) is blocked`, async (t) => {
    const route = await search(t, (x, y, z) =>
      z !== 0 || x < 0 || x > 4
        ? "stone"
        : x === hazardX && y === 66
          ? "lava"
          : x === 2 && y === 63
            ? "magma_block"
            : flat(y));
    assert.equal(route.status, "NO_PATH_IN_MEMORY", route.reason);
    assert.ok(
      route.boundaries.some((b) =>
        b.reason.includes(`lava hazard at (${hazardX},66,0)`)
      ) || route.reason.includes(`lava hazard at (${hazardX},66,0)`),
      JSON.stringify({ reason: route.reason, boundaries: route.boundaries })
    );
  });
}

test("verifyRouteTransition blocks jumps sweeping through body-height hazards and allows recessed trenches", async (t) => {
  const cases = [
    {
      label: "body-height fire at gap",
      blockAt: (x: number, y: number, z: number) => x === 2 && y === 64 && z === 0 ? "fire" : flat(y),
      expectedStatus: "BLOCKED" as const,
      expectedKind: "hazard_contact",
      expectedDetail: "jump intersects fire",
      expectedCell: { x: 2, y: 64, z: 0 },
    },
    {
      label: "hanging lava at jump apex y=66",
      blockAt: (x: number, y: number, z: number) =>
        x === 2 && y === 66 && z === 0 ? "lava" : x === 2 && y === 63 && z === 0 ? "air" : flat(y),
      expectedStatus: "BLOCKED" as const,
      expectedKind: "lava_contact",
      expectedDetail: "jump intersects lava",
      expectedCell: { x: 2, y: 66, z: 0 },
    },
    {
      label: "recessed lava trench below feet stays OPEN",
      blockAt: (x: number, y: number, z: number) => x === 2 && y === 63 && z === 0 ? "lava" : flat(y),
      expectedStatus: "OPEN" as const,
      expectedKind: null,
      expectedDetail: null,
      expectedCell: null,
    },
  ];
  for (const tc of cases) {
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    const observations = [];
    for (let x = 0; x <= 4; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        for (let y = 62; y <= 68; y += 1) {
          observations.push(blockStateObservation({ x, y, z }, tc.blockAt(x, y, z)));
        }
      }
    }
    await harness.observe(observations);
    const result = await harness.memory.verifyRouteTransition({
      dim: NAVIGATION_DIM,
      body: { ...NAVIGATION_BODY, feet: { x: 1.5, y: 64, z: 0.5 } },
      from: { x: 1.5, y: 64, z: 0.5 },
      to: { x: 3.5, y: 64, z: 0.5 },
      kind: "jump",
      rules: harness.rules,
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(result.status, tc.expectedStatus, tc.label);
    if (tc.expectedStatus === "BLOCKED") {
      assert.equal(result.reasons[0]?.kind, tc.expectedKind, tc.label);
      assert.equal(result.reasons[0]?.detail, tc.expectedDetail, tc.label);
      assert.deepEqual(result.reasons[0]?.cells, [tc.expectedCell], tc.label);
    }
  }
});

test("water-blocked corridor reports swimming and boat crossing options", async (t) => {
  const route = await search(
    t,
    (x, y, z) =>
      z !== 0 || x < 0 || x > 4
        ? "stone"
        : x === 2 && y === 64
          ? "water"
          : flat(y),
    { x: 4.5, y: 64, z: 0.5 },
    ["walk"]
  );
  assert.equal(route.status, "NO_PATH_IN_MEMORY", route.reason);
  assert.match(route.reason ?? "", /route enters water at \(2,64,0\)/);
  assert.match(route.reason ?? "", /move\.swim/);
  assert.match(route.reason ?? "", /item\.use \+ vehicle\.mount \+ vehicle\.drive/);
});

test("drop search prefers a supported runout and retains a ledge route", async (t) => {
  for (const { hazard, safeDescent, unobservedGap } of [
    { hazard: "lava", safeDescent: true, unobservedGap: false },
    { hazard: "air", safeDescent: true, unobservedGap: false },
    { hazard: "lava", safeDescent: false, unobservedGap: false },
    { hazard: "lava", safeDescent: true, unobservedGap: true },
  ]) {
    await t.test(`${hazard}, safe descent ${safeDescent ? "available" : "absent"}${unobservedGap ? ", unobserved gap" : ""}`, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      const observations = [];
      for (let x = -3; x <= 10; x += 1) {
        for (let z = -4; z <= 5; z += 1) {
          for (let y = 55; y <= 71; y += 1) {
            if (unobservedGap && x === 2 && y === 60 && z === 0) continue;
            const block = x === 2 && y === 57 && z === 0
              ? hazard
              : x === 0 && y === 67 && (z === 0 || (safeDescent && z === 1))
                ? "stone"
                : y === 63 && ((x === 1 && z === 0) || (safeDescent && z === 1 && (x === 1 || x === 2)))
                  ? "stone"
                  : "air";
            observations.push(blockStateObservation({ x, y, z }, block));
          }
        }
      }
      await harness.observe(observations);
      const route = await harness.memory.searchRouteCandidate({
        dim: NAVIGATION_DIM,
        body: { ...NAVIGATION_BODY, feet: { x: 0.5, y: 68, z: 0.5 } },
        target: { x: 1.5, y: 64, z: 0.5 },
        rules: harness.rules,
        geometryLimits: { maxJumpDistance: 2 },
        allowed: ["walk", "drop"],
        arrival: { kind: "exact" },
        clock: () => NAVIGATION_NOW,
      });
      assert.equal(route.status, "FOUND", route.reason);
      const drops = route.transitions.filter(({ kind }) => kind === "drop");
      assert.equal(drops.length, 1, JSON.stringify(route.transitions));
      assert.equal(drops[0]?.to.z, safeDescent ? 1.5 : 0.5, JSON.stringify(route.transitions));
    });
  }
});
