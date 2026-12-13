import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftNavigation, type MinecraftNavigationBody } from "../src/navigation/coordinator.ts";
import type { MinecraftObservationSnapshot } from "../src/perception/snapshot.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import { blockStateObservation, createNavigationHarness, NAVIGATION_NOW } from "./fixtures/navigation-fixtures.ts";

async function makeExploreWorld(
  blocks: ReadonlyMap<string, string>,
  observedKeys?: ReadonlySet<string>
) {
  const harness = await createNavigationHarness();
  const observations = [...blocks.entries()]
    .filter(([key]) => observedKeys === undefined || observedKeys.has(key))
    .map(([key, block]) => {
      const [x, y, z] = key.split(",").map(Number);
      return blockStateObservation({ x: x!, y: y!, z: z! }, block);
    });
  await harness.observe(observations);

  const baseBody = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    solid: (x, y, z) => (blocks.get(`${x},${y},${z}`) ?? "air") !== "air",
  });
  let tick = 1;
  const body: MinecraftNavigationBody = {
    ...baseBody,
    captureSnapshot: (options) => {
      const snap = baseBody.captureSnapshot({ ...(options ?? {}), sampleCells: undefined });
      const sampleCells = options?.sampleCells ?? [];
      const at = NAVIGATION_NOW + (tick += 1);
      const extraObs = sampleCells.flatMap((cell) => {
        const key = `${cell.x},${cell.y},${cell.z}`;
        if (observedKeys !== undefined && !observedKeys.has(key)) return [];
        const block = blocks.get(key) ?? "air";
        return [blockStateObservation(cell, block, {}, { observedAt: at })];
      });
      return {
        ...snap,
        capturedAt: at,
        observations: [...snap.observations, ...extraObs],
      } as MinecraftObservationSnapshot;
    },
    readBlocks: (positions) =>
      ({
        onlineState: "online",
        capturedAt: NAVIGATION_NOW,
        sourceEpoch: 1,
        environmentRevision: "rev-1",
        dimension: "overworld",
        worldIdentity: "world-1",
        worldGeneration: "gen-1",
        facts: positions.map((pos) => {
          const key = `${pos.x},${pos.y},${pos.z}`;
          const known = observedKeys === undefined || observedKeys.has(key);
          const block = blocks.get(key) ?? "air";
          return known
            ? {
                position: pos,
                status: "observed" as const,
                block,
                stateId: block === "air" ? 0 : 1,
                properties: {},
                origin: "local_sensor" as const,
                method: "bot.blockAt" as const,
                observedAt: NAVIGATION_NOW,
              }
            : {
                position: pos,
                status: "unobserved" as const,
                block: null,
                stateId: null,
                properties: {},
                origin: "local_sensor" as const,
                method: "bot.blockAt" as const,
                observedAt: NAVIGATION_NOW,
              };
        }),
      }) as unknown as ReturnType<NonNullable<MinecraftNavigationBody["readBlocks"]>>,
    actions: {
      ...baseBody.actions,
      mineCell: async (req) => ({
        status: "completed" as const,
        kind: "mine_cell" as const,
        summary: `mined (${req.position.x},${req.position.y},${req.position.z})`,
        evidence: {},
      }),
    },
  };
  const nav = createMinecraftNavigation({ spatial: harness.memory, body, now: () => NAVIGATION_NOW });
  return { harness, nav };
}

test("explore_toward reports factual observed lateral and vertical openings on solid-wall stops", async (t) => {
  await t.test("blocked east by solid wall with open N/S/W corridors and observed ledge above", async (subtest) => {
    const blocks = new Map<string, string>();
    for (let x = -6; x <= 2; x += 1) {
      for (let z = -6; z <= 5; z += 1) {
        blocks.set(`${x},63,${z}`, "netherrack");
        for (let y = 64; y <= 69; y += 1) {
          blocks.set(`${x},${y},${z}`, "air");
        }
      }
    }
    // Solid wall blocking east at x=1 across z=-6..5, y=64..66.
    for (let z = -6; z <= 5; z += 1) {
      for (let y = 64; y <= 66; y += 1) {
        blocks.set(`1,${y},${z}`, "netherrack");
      }
    }
    // Close S corridor at z=4 (leaving 3m clear south) while N and W remain open >=6m.
    for (let y = 64; y <= 66; y += 1) {
      blocks.set(`0,${y},4`, "netherrack");
    }
    // Observed upper ledge at (0,67,0) supported by (0,66,0) with air at (0,67,0) and (0,68,0).
    blocks.set("0,66,0", "netherrack");

    const env = await makeExploreWorld(blocks);
    subtest.after(() => env.harness.dispose());

    const res = await env.nav.exploreToward({
      delegationId: "wall-with-side-openings",
      direction: "E",
      distance: 16,
      maxLateral: 0,
    });

    assert.equal(res.status, "BLOCKED", res.summary);
    assert.equal(res.stopReason, "no_path_geometry", res.summary);
    assert.match(res.summary, /nearbyObservedOpenings=N >=6m, S 3m, W >=6m, above \+3y @\(0,67,0\)/, res.summary);
    assert.doesNotMatch(res.summary, /\b(turn|should|try going|avoid digging|recommend)\b/i, res.summary);
  });

  await t.test("dead-end east tunnel stopping on edit_budget_exhausted reports only observed back exit W and never fabricates unobserved cavities", async (subtest) => {
    const blocks = new Map<string, string>();
    const observed = new Set<string>();
    // Floor y=63, ceiling y=66, solid walls N (z=-1), S (z=1), E (x=1..2); air tunnel W (x=-6..0, z=0).
    for (let x = -6; x <= 2; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        for (let y = 63; y <= 66; y += 1) {
          const isTunnelAir = z === 0 && x <= 0 && (y === 64 || y === 65);
          const key = `${x},${y},${z}`;
          blocks.set(key, isTunnelAir ? "air" : "netherrack");
          if (x <= 1) observed.add(key);
        }
      }
    }

    const env = await makeExploreWorld(blocks, observed);
    subtest.after(() => env.harness.dispose());

    const res = await env.nav.exploreToward({
      delegationId: "dead-end-tunnel-budget",
      direction: "E",
      distance: 16,
      maxLateral: 0,
      editAuthorization: { dig: true, maxEdits: 1 },
    });

    assert.equal(res.status, "BUDGET_EXHAUSTED", res.summary);
    assert.equal(res.stopReason, "edit_budget_exhausted", res.summary);
    assert.match(res.summary, /nearbyObservedOpenings=W >=6m/, res.summary);
    assert.doesNotMatch(res.summary, /nearbyObservedOpenings=[^;]*(?:N |S |E |above |below )/, res.summary);
  });

  await t.test("boxed-in solid room with unobserved exterior omits nearbyObservedOpenings", async (subtest) => {
    const blocks = new Map<string, string>();
    const observed = new Set<string>();
    for (let x = -1; x <= 1; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        for (let y = 63; y <= 66; y += 1) {
          const isCenterAir = x === 0 && z === 0 && (y === 64 || y === 65);
          const key = `${x},${y},${z}`;
          blocks.set(key, isCenterAir ? "air" : "netherrack");
          observed.add(key);
        }
      }
    }

    const env = await makeExploreWorld(blocks, observed);
    subtest.after(() => env.harness.dispose());

    const res = await env.nav.exploreToward({
      delegationId: "boxed-in-solid-room",
      direction: "E",
      distance: 16,
      maxLateral: 0,
    });

    assert.equal(res.status, "BLOCKED", res.summary);
    assert.doesNotMatch(res.summary, /nearbyObservedOpenings/, res.summary);
  });

  await t.test("stepped lateral slope (+1y/-1y) and lower cavern floor (below -3y) are detected when observed", async (subtest) => {
    const blocks = new Map<string, string>();
    for (let x = -4; x <= 2; x += 1) {
      for (let z = -4; z <= 4; z += 1) {
        for (let y = 60; y <= 68; y += 1) {
          blocks.set(`${x},${y},${z}`, "air");
        }
        blocks.set(`${x},63,${z}`, "netherrack");
      }
    }
    // Solid east wall at x=1 across z=-4..4, y=64..66.
    for (let z = -4; z <= 4; z += 1) {
      for (let y = 64; y <= 66; y += 1) {
        blocks.set(`1,${y},${z}`, "netherrack");
      }
    }
    // North corridor rises +1y at z=-1..-2 (floor at y=64) and stops at z=-3.
    blocks.set("0,64,-1", "netherrack");
    blocks.set("0,64,-2", "netherrack");
    blocks.set("0,65,-3", "netherrack");
    blocks.set("0,66,-3", "netherrack");
    // South corridor drops -1y at z=1..2 (floor at y=62, air at y=63..64) and stops at z=3.
    blocks.set("0,63,1", "air");
    blocks.set("0,62,1", "netherrack");
    blocks.set("0,63,2", "air");
    blocks.set("0,62,2", "netherrack");
    blocks.set("0,63,3", "netherrack");
    blocks.set("0,64,3", "netherrack");
    // West is blocked immediately at x=-1.
    blocks.set("-1,64,0", "netherrack");
    blocks.set("-1,65,0", "netherrack");
    // Lower cavern floor at (0,61,0) supported by (0,60,0) with air at (0,61,0) and (0,62,0).
    blocks.set("0,60,0", "netherrack");

    const env = await makeExploreWorld(blocks);
    subtest.after(() => env.harness.dispose());

    const res = await env.nav.exploreToward({
      delegationId: "stepped-and-below-cavity",
      direction: "E",
      distance: 16,
      maxLateral: 0,
    });

    assert.equal(res.status, "BLOCKED", res.summary);
    assert.match(res.summary, /nearbyObservedOpenings=N 2m, S 2m, above \+2y @\(-1,66,0\), below -3y @\(0,61,0\)/, res.summary);
  });

  await t.test("concave 4-block rock pocket detours laterally when maxLateral permits backtracking, but stays blocked at maxLateral=0", async (subtest) => {
    const blocks = new Map<string, string>();
    // Floor y=63, air y=64..66 across x=-6..14, z=-6..2.
    for (let x = -6; x <= 14; x += 1) {
      for (let z = -6; z <= 2; z += 1) {
        blocks.set(`${x},63,${z}`, "netherrack");
        for (let y = 64; y <= 66; y += 1) {
          blocks.set(`${x},${y},${z}`, "air");
        }
      }
    }
    // U-shaped rock pocket around origin (0,64,0) open only to the west (-X) for 4 blocks:
    // North wall at z=-1 across x=-3..1; South wall at z=1 across x=-3..1; East wall at x=1 across z=-1..1.
    // To reach east (x>=2), the body must backtrack west to x=-4 (4 blocks behind origin) then swing north at z=-2.
    for (let y = 64; y <= 66; y += 1) {
      for (let x = -3; x <= 1; x += 1) {
        blocks.set(`${x},${y},-1`, "netherrack");
        blocks.set(`${x},${y},1`, "netherrack");
      }
      blocks.set(`1,${y},0`, "netherrack");
    }

    const cases = [
      {
        label: "maxLateral=15 backs out 4 blocks and detours around pocket",
        maxLateral: 15,
        expectedStatus: "STOPPED",
        expectedStopReason: "distance_met",
      },
      {
        label: "maxLateral=0 enforces strict straight corridor without backtracking",
        maxLateral: 0,
        expectedStatus: "BLOCKED",
        expectedStopReason: "no_path_geometry",
      },
    ] as const;

    for (const tc of cases) {
      const env = await makeExploreWorld(blocks);
      subtest.after(() => env.harness.dispose());

      const res = await env.nav.exploreToward({
        delegationId: `concave-pocket-${tc.maxLateral}`,
        direction: "E",
        distance: 10,
        maxLateral: tc.maxLateral,
      });
      assert.equal(res.status, tc.expectedStatus, `${tc.label}: ${res.summary}`);
      assert.equal(res.stopReason, tc.expectedStopReason, `${tc.label}: ${res.summary}`);
      if (tc.expectedStopReason === "distance_met") {
        assert.ok(res.progress.along >= 9, `${tc.label}: expected along>=9, got ${res.progress.along}`);
      }
    }
  });
});
