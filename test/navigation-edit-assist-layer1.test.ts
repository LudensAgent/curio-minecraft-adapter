/**
 * Layer-1 local edit-assist invariants.
 *
 * These tests drive the real seams: the pure ranking function that replaces
 * the coordinator's inline greedy score, and `attemptAuthorizedLocalEdit` with
 * the descent-trail inputs the coordinator now supplies. The controlled bodies
 * are state-machine fixtures, not Minecraft physics evidence (E4).
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftNavigation } from "../src/navigation/index.ts";
import {
  THIN_BARRIER_MAX_DEPTH,
  attemptAuthorizedLocalEdit,
  findLocalPillarReconnect,
  localEditCellKey,
  localEditEditCost,
  localEditProbeCells,
  normalizeNavigationEditAuthorization,
  probeThinBarrierAhead,
  rankLocalEditCandidates,
  type LocalEditCandidateDescriptor,
  type LocalEditGate,
} from "../src/navigation/edit-assist.ts";
import {
  nextPreviousStepDy,
  recordDescentStep,
  shouldClearDescentTrail,
} from "../src/navigation/descent-trail.ts";
import type { MinecraftNavigationVec3 } from "../src/navigation/types.ts";
import type { MinecraftRouteBoundary } from "../src/spatial/navigation-types.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import {
  blockStateObservation,
  createNavigationHarness,
  flatWorldObservations,
  NAVIGATION_NOW,
} from "./fixtures/navigation-fixtures.ts";

const FEET: MinecraftNavigationVec3 = { x: 0.5, y: 64, z: 0.5 };

function candidate(
  to: MinecraftNavigationVec3,
  mode: LocalEditCandidateDescriptor["mode"],
  key = `${to.x},${to.y},${to.z}:${mode}`
): LocalEditCandidateDescriptor {
  return {
    boundary: { from: FEET, to, status: "BLOCKED", reason: "blocked" },
    mode,
    longJump: false,
    key,
    source: "adjacent",
  };
}

function travelGate(
  feet: MinecraftNavigationVec3,
  target: MinecraftNavigationVec3
): LocalEditGate {
  return {
    kind: "travel",
    feet,
    fromCenter: {
      x: Math.floor(feet.x) + 0.5,
      y: Math.floor(feet.y),
      z: Math.floor(feet.z) + 0.5,
    },
    target,
  };
}

function observedMap(blocks: readonly { x: number; y: number; z: number; block: string }[]): Map<string, string | null> {
  return new Map(
    blocks.map((entry) => [localEditCellKey(entry), entry.block] as const)
  );
}

/** Builds a capability body whose block map is a pure function of position. */
function liveBodyAt(feet: MinecraftNavigationVec3, blockAt: (x: number, y: number, z: number) => string) {
  return createCapabilityBody({
    position: feet,
    slots: [{ slot: 36, name: "stone_pickaxe", count: 1 }],
    blockAt,
  });
}

function mergeBodies(
  live: ReturnType<typeof createCapabilityBody>,
  feet: MinecraftNavigationVec3
) {
  const walker = createFakeBody({ position: feet });
  return {
    body: {
      ...walker,
      readBlocks: live.readBlocks,
      captureSnapshot: live.captureSnapshot,
      actions: {
        ...walker.actions,
        mineCell: live.actions.mineCell,
        placeCell: live.actions.placeCell,
      },
    },
  };
}

test("travel ranking never climbs a wall top when the target is below", async (t) => {
  const target = { x: 0.5, y: 62, z: 60.5 };
  const wallTopStep = candidate({ x: 0.5, y: 65, z: 1.5 }, "step", "wall-top-step");
  const forwardWalk = candidate({ x: 0.5, y: 64, z: 1.5 }, "walk", "forward-walk");
  const forwardDrop = candidate({ x: 0.5, y: 63, z: 1.5 }, "drop", "forward-drop");
  // One-block wall at (0,64,1): its top is a clear step, while walking or
  // dropping through its column needs a dig.
  const observed = observedMap([
    { x: 0, y: 64, z: 1, block: "stone" },
    { x: 0, y: 65, z: 1, block: "air" },
    { x: 0, y: 66, z: 1, block: "air" },
    { x: 0, y: 63, z: 1, block: "air" },
    { x: 0, y: 62, z: 1, block: "stone" },
  ]);

  await t.test("the first step is not the wall-top climb", () => {
    const ranked = rankLocalEditCandidates({
      gate: travelGate(FEET, target),
      candidates: [wallTopStep, forwardWalk, forwardDrop],
      observed,
    });
    assert.ok(ranked.length > 0, "expected at least one candidate");
    assert.notEqual(ranked[0]!.key, wallTopStep.key);
    assert.ok(
      ranked.every((entry) => !(entry.mode === "step" && Math.floor(entry.boundary.to.y) > 64)),
      `a below-target climb survived: ${ranked.map((entry) => entry.key).join(", ")}`
    );
  });

  await t.test("six successive picks never alternate a +1 and -1 step", () => {
    const signs: number[] = [];
    const picked: string[] = [];
    let previousStepDy = 0;
    for (let step = 0; step < 6; step += 1) {
      const ranked = rankLocalEditCandidates({
        gate: travelGate(FEET, target),
        candidates: [wallTopStep, forwardWalk, forwardDrop],
        observed,
        ...(previousStepDy === 0 ? {} : { previousStepDy }),
      });
      assert.ok(ranked.length > 0, `step ${step} produced no candidate`);
      const choice = ranked[0]!;
      picked.push(choice.key);
      const stepDy = Math.floor(choice.boundary.to.y) - Math.floor(FEET.y);
      if (stepDy !== 0) {
        const sign = Math.sign(stepDy);
        const prior = signs[signs.length - 1];
        const alternates = prior !== undefined && prior !== 0 && sign !== 0 && sign === -prior;
        assert.equal(alternates, false, `step ${step} alternates vertically: ${picked.join(" -> ")}`);
        signs.push(sign);
      }
      previousStepDy = stepDy === 0 ? previousStepDy : Math.sign(stepDy);
    }
    // Wall-top climbs are filtered for the whole run, so every pick is a drop
    // or a walk toward the lower target.
    assert.ok(picked.every((key) => key !== wallTopStep.key), picked.join(" -> "));
  });
});

test("ranking prefers the lower-sign candidate when a vertical reversal is possible", () => {
  // Explore keeps both a step-up and a drop as advancing candidates, so the
  // oscillation guard is the only reason to prefer one over the other.
  const gate: LocalEditGate = {
    kind: "explore",
    feet: FEET,
    fromCenter: { x: 0.5, y: 64, z: 0.5 },
    origin: { x: 0, y: 64, z: 0 },
    bearing: { x: 0, z: 1 },
    maxLateral: 2,
    maxDescent: null,
    maxAscent: null,
  };
  const stepUp = candidate({ x: 0.5, y: 65, z: 1.5 }, "step", "step-up");
  const drop = candidate({ x: 0.5, y: 63, z: 1.5 }, "drop", "drop");
  const observed = observedMap([
    { x: 0, y: 65, z: 1, block: "air" },
    { x: 0, y: 66, z: 1, block: "air" },
    { x: 0, y: 64, z: 1, block: "stone" },
    { x: 0, y: 63, z: 1, block: "air" },
    { x: 0, y: 62, z: 1, block: "stone" },
  ]);
  const rankedWithoutHistory = rankLocalEditCandidates({
    gate,
    candidates: [stepUp, drop],
    observed,
  });
  assert.equal(rankedWithoutHistory.length, 2, "both candidates advance without history");

  const afterDrop = rankLocalEditCandidates({
    gate,
    candidates: [stepUp, drop],
    observed,
    previousStepDy: -1,
  });
  assert.deepEqual(afterDrop.map((entry) => entry.key), ["drop"]);

  const afterStepUp = rankLocalEditCandidates({
    gate,
    candidates: [stepUp, drop],
    observed,
    previousStepDy: 1,
  });
  assert.deepEqual(afterStepUp.map((entry) => entry.key), ["step-up"]);

  const noAlternative = rankLocalEditCandidates({
    gate,
    candidates: [drop],
    observed,
    previousStepDy: 1,
  });
  assert.deepEqual(noAlternative.map((entry) => entry.key), ["drop"], "the only candidate must survive");
});

test("ranking tie-breaks by mode, then target x/z, then key", () => {
  const gate = travelGate(FEET, { x: 1.5, y: 64, z: 1.5 });
  const sameLanding = { x: 1.5, y: 64, z: 1.5 };
  const ranked = rankLocalEditCandidates({
    gate,
    candidates: [
      candidate(sameLanding, "jump", "d"),
      candidate(sameLanding, "step", "c"),
      candidate(sameLanding, "drop", "b"),
      candidate(sameLanding, "walk", "a"),
    ],
    observed: observedMap([
      { x: 1, y: 64, z: 1, block: "air" },
      { x: 1, y: 65, z: 1, block: "air" },
      { x: 1, y: 63, z: 1, block: "stone" },
    ]),
  });
  assert.deepEqual(ranked.map((entry) => entry.mode), ["walk", "drop", "step", "jump"]);
});

test("unobserved landing cells cost more than observed clear cells", () => {
  const gate = travelGate(FEET, { x: 0.5, y: 62, z: 5.5 });
  const clear = candidate({ x: 0.5, y: 63, z: 1.5 }, "drop", "clear");
  const unread = candidate({ x: 0.5, y: 63, z: 2.5 }, "drop", "unread");
  const observed = observedMap([
    { x: 0, y: 64, z: 1, block: "air" },
    { x: 0, y: 63, z: 1, block: "air" },
    { x: 0, y: 62, z: 1, block: "stone" },
  ]);
  const ranked = rankLocalEditCandidates({
    gate,
    candidates: [unread, clear],
    observed,
  });
  assert.equal(ranked[0]?.key, "clear", ranked.map((entry) => entry.key).join(", "));
});

test("a descending edit never re-digs a foothold support from the descent trail", async (t) => {
  const feet: MinecraftNavigationVec3 = { x: 1.5, y: 9, z: 0.5 };
  const world = (x: number, y: number, z: number): string => {
    if (z !== 0) return "air";
    // Column 0 is the foothold just left by a 10 -> 9 drop.
    if (x === 0 && y === 9) return "stone";
    if (x === 0 && y === 8) return "air";
    if (x === 0 && y === 7) return "stone";
    return "air";
  };
  const live = liveBodyAt(feet, world);
  const { body } = mergeBodies(live, feet);
  const auth = normalizeNavigationEditAuthorization({ dig: true, maxEdits: 4 });
  assert.ok(typeof auth === "object" && auth !== null);

  const outcome = await attemptAuthorizedLocalEdit({
    body,
    snapshot: live.captureSnapshot(),
    feet,
    boundary: { from: feet, to: { x: 0.5, y: 8, z: 0.5 }, status: "BLOCKED", reason: "blocked" },
    mode: "drop",
    auth,
    remainingEdits: 4,
    protectedFootholds: [{ x: 0, y: 9, z: 0 }],
  });
  assert.equal(outcome.applied, false);
  assert.match(outcome.diagnostic ?? "", /^descent_tread_protection:.*\(0,9,0\)/);
  assert.deepEqual(live.calls, []);
});

test("a same-column downward edit is refused instead of digging its own support", async (t) => {
  const feet: MinecraftNavigationVec3 = { x: 0.5, y: 10, z: 0.5 };
  const cases = [
    { label: "solid support", support: "stone", applied: false, reason: /^self_support_protection:/ },
    { label: "already observed air", support: "air", applied: false, reason: /not a 1-block local step/ },
  ] as const;
  for (const row of cases) {
    await t.test(row.label, async () => {
      const live = liveBodyAt(feet, (x, y, z) =>
        x === 0 && z === 0 && y === 9 ? row.support : "air"
      );
      const { body } = mergeBodies(live, feet);
      const auth = normalizeNavigationEditAuthorization({ dig: true, maxEdits: 4 });
      assert.ok(typeof auth === "object" && auth !== null);
      const outcome = await attemptAuthorizedLocalEdit({
        body,
        snapshot: live.captureSnapshot(),
        feet,
        boundary: { from: feet, to: { x: 0.5, y: 9, z: 0.5 }, status: "BLOCKED", reason: "blocked" },
        mode: "drop",
        auth,
        remainingEdits: 4,
      });
      assert.equal(outcome.applied, row.applied);
      assert.match(outcome.diagnostic ?? "", row.reason);
      assert.deepEqual(live.calls, []);
    });
  }
});

test("a multi-block drop into solid terrain is refused; an observed open chute stays editable", async (t) => {
  const feet: MinecraftNavigationVec3 = { x: 0.5, y: 10, z: 0.5 };
  const cases = [
    {
      label: "stepDy=-2 into solid landing foot and head",
      ty: 8,
      foot: "stone",
      head: "stone",
      applied: false,
      reason: /^unrecoverable_drop_in_solid_terrain:/,
      mined: [] as string[],
    },
    {
      label: "stepDy=-3 into solid landing foot and head",
      ty: 7,
      foot: "stone",
      head: "stone",
      applied: false,
      reason: /^unrecoverable_drop_in_solid_terrain:/,
      mined: [] as string[],
    },
    {
      label: "INC-060 regression: stepDy=-2 with an observed open landing clears headroom",
      ty: 8,
      foot: "air",
      head: "air",
      applied: true,
      reason: null as RegExp | null,
      mined: ["mine:1,10,0"],
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const live = liveBodyAt(feet, (x, y, z) => {
        if (x !== 1 || z !== 0) {
          return x === 0 && z === 0 && y === 9 ? "stone" : "air";
        }
        if (y === row.ty) return row.foot;
        if (y === row.ty + 1) return row.head;
        if (y === 10) return "dirt";
        if (y === row.ty - 1) return "stone";
        return "air";
      });
      const { body } = mergeBodies(live, feet);
      const auth = normalizeNavigationEditAuthorization({ dig: true, maxEdits: 4 });
      assert.ok(typeof auth === "object" && auth !== null);
      const outcome = await attemptAuthorizedLocalEdit({
        body,
        snapshot: live.captureSnapshot(),
        feet,
        boundary: {
          from: feet,
          to: { x: 1.5, y: row.ty, z: 0.5 },
          status: "BLOCKED",
          reason: "blocked",
        },
        mode: "drop",
        auth,
        remainingEdits: 4,
      });
      assert.equal(outcome.applied, row.applied, outcome.diagnostic ?? undefined);
      if (row.reason === null) {
        assert.equal(outcome.diagnostic, null);
      } else {
        assert.match(outcome.diagnostic ?? "", row.reason);
      }
      assert.deepEqual(live.calls, [...row.mined]);
    });
  }
});

test("twelve descending edits never return to the column just left and never mine its support", async (t) => {
  // Columns 0..N step one block lower per column: support at (x, 9-x) and an
  // editable headroom block at (x, 11-x). Moving forward advances the descent;
  // moving back would dig the foothold support left behind.
  const world = (x: number, y: number, z: number): string => {
    if (z !== 0 || x < 0) return "air";
    if (y === 9 - x) return "stone";
    if (x >= 1 && y === 11 - x) return "dirt";
    return "air";
  };
  const live = liveBodyAt({ x: 0.5, y: 10, z: 0.5 }, world);
  let feet: MinecraftNavigationVec3 = { x: 0.5, y: 10, z: 0.5 };
  const auth = normalizeNavigationEditAuthorization({ dig: true, maxEdits: 64 });
  assert.ok(typeof auth === "object" && auth !== null);
  const trail: { x: number; y: number; z: number }[] = [];
  const landedColumns: number[] = [0];
  const rejectedReturnDiagnostics: string[] = [];
  let minedBlocks = 0;

  for (let step = 0; step < 12; step += 1) {
    const column = Math.floor(feet.x);
    const level = Math.floor(feet.y);
    const attempts: MinecraftNavigationVec3[] = [];
    if (column > 0) attempts.push({ x: column - 1 + 0.5, y: level - 1, z: 0.5 });
    attempts.push({ x: column + 1 + 0.5, y: level - 1, z: 0.5 });

    let advanced = false;
    for (const to of attempts) {
      const before = live.calls.length;
      const outcome = await attemptAuthorizedLocalEdit({
        body: mergeBodies(live, feet).body,
        snapshot: live.captureSnapshot(),
        feet,
        boundary: { from: feet, to, status: "BLOCKED", reason: "blocked" },
        mode: "drop",
        auth,
        remainingEdits: 64,
        protectedFootholds: [...trail],
      });
      if (!outcome.applied) {
        if (outcome.diagnostic?.startsWith("descent_tread_protection:")) {
          rejectedReturnDiagnostics.push(outcome.diagnostic);
        }
        assert.equal(live.calls.length, before, `rejected edit mutated the world at step ${step}`);
        continue;
      }
      const minedNow = live.calls.slice(before);
      minedBlocks += minedNow.length;
      const landingColumn = Math.floor(outcome.actions.length > 0 ? to.x : feet.x);
      assert.ok(
        !trail.some((cell) => minedNow.some((call) => call === `mine:${cell.x},${cell.y},${cell.z}`)),
        `step ${step} mined a protected foothold support: ${minedNow.join(", ")}`
      );
      trail.push({ x: column, y: level - 1, z: 0 });
      if (trail.length > 4) trail.shift();
      landedColumns.push(landingColumn);
      feet = { x: to.x, y: to.y, z: to.z };
      advanced = true;
      break;
    }
    if (!advanced) break;
  }

  assert.ok(landedColumns.length >= 3, `expected several descending edits, got ${landedColumns.join(",")}`);
  for (let index = 2; index < landedColumns.length; index += 1) {
    const [a, b, c] = [landedColumns[index - 2]!, landedColumns[index - 1]!, landedColumns[index]!];
    assert.notEqual(a, c, `column sequence returns: ${landedColumns.join(" -> ")}`);
    assert.notEqual(a, b, `column sequence repeats: ${landedColumns.join(" -> ")}`);
  }
  assert.ok(rejectedReturnDiagnostics.length > 0, "expected at least one refused return dig");
  assert.ok(minedBlocks > 0, "expected the forward edits to mine headroom");
});

test("coordinator surfaces the unrecoverable drop refusal without mining", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const observations = [];
  for (let x = 0; x <= 2; x += 1) {
    for (let z = -1; z <= 1; z += 1) {
      for (let y = 58; y <= 65; y += 1) {
        observations.push(blockStateObservation({ x, y, z }, "stone"));
      }
    }
  }
  await harness.observe(observations);

  const feet: MinecraftNavigationVec3 = { x: 0.5, y: 64, z: 0.5 };
  const live = liveBodyAt(feet, (x, y, z) =>
    x === 0 && z === 0 && y === 63 ? "stone" : y <= 62 ? "stone" : "air"
  );
  const walker = createFakeBody({
    position: feet,
    solid: (x, y) => (x === 0 && y === 63) || (x === 1 && y === 59),
  });
  const navigation = createMinecraftNavigation({
    body: {
      ...walker,
      readBlocks: live.readBlocks,
      actions: { ...walker.actions, mineCell: live.actions.mineCell },
    },
    spatial: {
      ...harness.memory,
      async searchRouteCandidate(request) {
        const result = await harness.memory.searchRouteCandidate(request);
        return {
          ...result,
          status: "NO_PATH_IN_MEMORY",
          reason: "no_path",
          transitions: [],
          prefix: null,
          boundaries: [{
            from: request.body.feet,
            to: { x: 1.5, y: 61, z: 0.5 },
            status: "BLOCKED",
            reason: "blocked",
          }],
        };
      },
    },
    now: () => NAVIGATION_NOW,
  });
  const result = await navigation.travelTo({
    delegationId: "layer1-unrecoverable-drop",
    target: { kind: "feet", position: { x: 1.5, y: 60, z: 0.5 } },
    arrival: { kind: "exact" },
    allowedModes: ["drop"],
    editAuthorization: { dig: true, maxEdits: 4 },
    budget: { maxSearchRuns: 2 },
  });
  assert.notEqual(result.status, "ARRIVED", result.summary);
  assert.ok(
    result.diagnostics.some((line) => line.startsWith("unrecoverable_drop_in_solid_terrain:")),
    JSON.stringify({ summary: result.summary, diagnostics: result.diagnostics })
  );
  assert.deepEqual(live.calls.filter((call) => call.startsWith("mine:")), []);
});

test("descent history records footholds, caps the trail, and a short upward step clears it", async (t) => {
  const feet = (x: number, y: number): MinecraftNavigationVec3 => ({ x: x + 0.5, y, z: 0.5 });
  const trailFrom = (
    trail: ReturnType<typeof recordDescentStep>,
    x: number,
    y: number
  ) => recordDescentStep(trail, feet(x, y), -1);

  await t.test("downward edits append the support cell and de-duplicate it", () => {
    let trail = recordDescentStep([], feet(0, 10), -1);
    assert.deepEqual(trail.map((entry) => entry.support), [{ x: 0, y: 9, z: 0 }]);
    assert.deepEqual(trail[0]?.column, { x: 0, z: 0 });
    trail = trailFrom(trail, 1, 9);
    trail = trailFrom(trail, 2, 8);
    trail = trailFrom(trail, 3, 7);
    trail = trailFrom(trail, 4, 6);
    assert.equal(trail.length, 4, "trail must be capped at four entries");
    assert.deepEqual(
      trail.map((entry) => entry.support.y),
      [8, 7, 6, 5],
      "oldest footholds are dropped first"
    );
    trail = recordDescentStep(trail, feet(4, 6), -1);
    assert.equal(trail.length, 4, "re-recording the newest support must not grow the trail");
  });

  await t.test("an upward edit clears the trail and a horizontal edit leaves it unchanged", () => {
    const trail = recordDescentStep([], feet(0, 10), -1);
    assert.equal(recordDescentStep(trail, feet(0, 10), 1).length, 0, "upward edit clears");
    assert.equal(recordDescentStep(trail, feet(0, 10), 0).length, 1, "horizontal edit keeps");
  });

  await t.test("a short measured upward step clears the trail; a short level move does not", () => {
    assert.equal(
      shouldClearDescentTrail({
        editAssistActive: false,
        movedHorizontal: 0.2,
        fromY: 10,
        toY: 11,
      }),
      true,
      "a one-block step up must clear"
    );
    assert.equal(
      shouldClearDescentTrail({
        editAssistActive: false,
        movedHorizontal: 0.2,
        fromY: 10,
        toY: 10,
      }),
      false,
      "a short level step must not clear"
    );
    assert.equal(
      shouldClearDescentTrail({
        editAssistActive: false,
        movedHorizontal: 2.5,
        fromY: 10,
        toY: 10,
      }),
      true,
      "a 2.5m walk must clear"
    );
    assert.equal(
      shouldClearDescentTrail({
        editAssistActive: true,
        movedHorizontal: 5,
        fromY: 10,
        toY: 12,
      }),
      false,
      "edit-assist centering must not clear"
    );
  });

  await t.test("after a short upward step the old foothold no longer blocks a descent", async () => {
    const returnFeet: MinecraftNavigationVec3 = { x: 1.5, y: 9, z: 0.5 };
    const capBody = (support: string) => {
      const live = liveBodyAt(returnFeet, (x, y, z) => {
        if (z !== 0) return "air";
        if (x === 0 && y === 9) return support;
        if (x === 0 && y === 8) return "air";
        if (x === 0 && y === 7) return "stone";
        return "air";
      });
      return { live, body: mergeBodies(live, returnFeet).body };
    };
    const auth = normalizeNavigationEditAuthorization({ dig: true, maxEdits: 4 });
    assert.ok(typeof auth === "object" && auth !== null);
    const boundary: MinecraftRouteBoundary = {
      from: returnFeet,
      to: { x: 0.5, y: 8, z: 0.5 },
      status: "BLOCKED",
      reason: "blocked",
    };

    const protectedCase = capBody("dirt");
    const refused = await attemptAuthorizedLocalEdit({
      body: protectedCase.body,
      snapshot: protectedCase.live.captureSnapshot(),
      feet: returnFeet,
      boundary,
      mode: "drop",
      auth,
      remainingEdits: 4,
      protectedFootholds: [{ x: 0, y: 9, z: 0 }],
    });
    assert.match(refused.diagnostic ?? "", /^descent_tread_protection:/);
    assert.deepEqual(protectedCase.live.calls, []);

    const afterUpStep = capBody("dirt");
    const cleared = shouldClearDescentTrail({
      editAssistActive: false,
      movedHorizontal: 0.2,
      fromY: 9,
      toY: 10,
    });
    assert.equal(cleared, true);
    const allowed = await attemptAuthorizedLocalEdit({
      body: afterUpStep.body,
      snapshot: afterUpStep.live.captureSnapshot(),
      feet: returnFeet,
      boundary,
      mode: "drop",
      auth,
      remainingEdits: 4,
      protectedFootholds: [],
    });
    assert.equal(allowed.applied, true, allowed.diagnostic ?? undefined);
    assert.deepEqual(afterUpStep.live.calls, ["mine:0,9,0"]);
  });
});

test("a zero-dy edit does not erase the last non-zero edit sign", () => {
  let previous = 0;
  previous = nextPreviousStepDy(previous, 1);
  assert.equal(previous, 1);
  previous = nextPreviousStepDy(previous, 0);
  assert.equal(previous, 1, "a horizontal edit must keep the +1 sign");
  previous = nextPreviousStepDy(previous, -1);
  assert.equal(previous, -1);

  // The +1 -> 0 -> -1 sequence is still a reversal: the ranking layer keeps
  // suppressing the opposite-sign candidate after the zero-dy edit.
  const target = { x: 0.5, y: 64, z: 60.5 };
  const stepUp = candidate({ x: 0.5, y: 65, z: 1.5 }, "step", "step-up");
  const drop = candidate({ x: 0.5, y: 63, z: 1.5 }, "drop", "drop");
  const observed = observedMap([
    { x: 0, y: 65, z: 1, block: "air" },
    { x: 0, y: 66, z: 1, block: "air" },
    { x: 0, y: 64, z: 1, block: "stone" },
    { x: 0, y: 63, z: 1, block: "air" },
    { x: 0, y: 62, z: 1, block: "stone" },
  ]);
  const ranked = rankLocalEditCandidates({
    gate: travelGate(FEET, target),
    candidates: [stepUp, drop],
    observed,
    previousStepDy: 1,
  });
  assert.deepEqual(ranked.map((entry) => entry.key), ["step-up"]);
});

test("tie-breaks order by target x, then z, then code-unit key", () => {
  const target = { x: 0.5, y: 64, z: 60.5 };
  // Equal distance to the target, but one cell to either side of x=0.
  const observedX = observedMap([
    { x: -1, y: 64, z: 1, block: "air" },
    { x: -1, y: 65, z: 1, block: "air" },
    { x: -1, y: 63, z: 1, block: "stone" },
    { x: 1, y: 64, z: 1, block: "air" },
    { x: 1, y: 65, z: 1, block: "air" },
    { x: 1, y: 63, z: 1, block: "stone" },
  ]);
  // Keys are deliberately reversed relative to x so only x can explain the order.
  const negativeX = candidate({ x: -0.5, y: 64, z: 1.5 }, "walk", "m");
  const positiveX = candidate({ x: 1.5, y: 64, z: 1.5 }, "walk", "b");
  const byX = rankLocalEditCandidates({
    gate: travelGate(FEET, target),
    candidates: [positiveX, negativeX],
    observed: observedX,
  });
  assert.deepEqual(byX.map((entry) => entry.key), ["m", "b"], "negative x sorts first");

  // Equal distance on either side of z=60.5; keys again reverse the order.
  const observedZ = observedMap([
    { x: 0, y: 64, z: 59, block: "air" },
    { x: 0, y: 65, z: 59, block: "air" },
    { x: 0, y: 63, z: 59, block: "stone" },
    { x: 0, y: 64, z: 61, block: "air" },
    { x: 0, y: 65, z: 61, block: "air" },
    { x: 0, y: 63, z: 61, block: "stone" },
  ]);
  const negativeZ = candidate({ x: 0.5, y: 64, z: 59.5 }, "walk", "m");
  const positiveZ = candidate({ x: 0.5, y: 64, z: 61.5 }, "walk", "b");
  const byZ = rankLocalEditCandidates({
    gate: travelGate(FEET, target),
    candidates: [positiveZ, negativeZ],
    observed: observedZ,
  });
  assert.deepEqual(byZ.map((entry) => entry.key), ["m", "b"], "negative z sorts first");

  // Same landing and mode, unsorted keys. Code-unit order puts "Z" before "a";
  // a locale-aware compare could return the opposite on some platforms.
  const sameLanding = { x: 0.5, y: 64, z: 1.5 };
  const byKey = rankLocalEditCandidates({
    gate: travelGate(FEET, target),
    candidates: [
      candidate(sameLanding, "walk", "a"),
      candidate(sameLanding, "walk", "Z"),
    ],
    observed: observedMap([
      { x: 0, y: 64, z: 1, block: "air" },
      { x: 0, y: 65, z: 1, block: "air" },
      { x: 0, y: 63, z: 1, block: "stone" },
    ]),
  });
  assert.deepEqual(byKey.map((entry) => entry.key), ["Z", "a"]);
});

test("fluid landing cells are not reported as solid terrain and fluid clearance is priced as unminable", async (t) => {
  await t.test("a -2 drop into observed water does not use the solid-terrain refusal", async () => {
    const feet: MinecraftNavigationVec3 = { x: 0.5, y: 10, z: 0.5 };
    const live = liveBodyAt(feet, (x, y, z) => {
      if (x !== 1 || z !== 0) {
        return x === 0 && z === 0 && y === 9 ? "stone" : "air";
      }
      if (y === 8 || y === 9) return "water";
      if (y === 7) return "stone";
      return "air";
    });
    const { body } = mergeBodies(live, feet);
    const auth = normalizeNavigationEditAuthorization({ dig: true, maxEdits: 4 });
    assert.ok(typeof auth === "object" && auth !== null);
    const outcome = await attemptAuthorizedLocalEdit({
      body,
      snapshot: live.captureSnapshot(),
      feet,
      boundary: { from: feet, to: { x: 1.5, y: 8, z: 0.5 }, status: "BLOCKED", reason: "blocked" },
      mode: "drop",
      auth,
      remainingEdits: 4,
    });
    assert.equal(outcome.applied, false);
    assert.doesNotMatch(outcome.diagnostic ?? "", /unrecoverable_drop_in_solid_terrain/);
    assert.deepEqual(live.calls, []);
  });

  await t.test("fluid clearance cells cost four edits", () => {
    const from = { x: 0.5, y: 10, z: 0.5 };
    const to = { x: 1.5, y: 8, z: 0.5 };
    const cells = localEditProbeCells(from, to);
    const sweepKey = localEditCellKey({ x: 1, y: 10, z: 0 });
    const build = (sweepBlock: string) => {
      const map = new Map<string, string | null>();
      for (const cell of cells) {
        const key = localEditCellKey(cell.position);
        map.set(key, cell.role === "floor" ? "stone" : "air");
      }
      map.set(sweepKey, sweepBlock);
      return map;
    };
    assert.equal(localEditEditCost(cells, build("air")), 0);
    assert.equal(localEditEditCost(cells, build("stone")), 1);
    assert.equal(localEditEditCost(cells, build("water")), 4);
  });
});

test("explore ranking keeps bearing and lateral gates and charges edit cost", () => {
  const gate: LocalEditGate = {
    kind: "explore",
    feet: { x: 0.5, y: 64, z: 0.5 },
    fromCenter: { x: 0.5, y: 64, z: 0.5 },
    origin: { x: 0, y: 64, z: 0 },
    bearing: { x: 0, z: 1 },
    maxLateral: 1,
    maxDescent: null,
    maxAscent: null,
  };
  const nearClear = candidate({ x: 0.5, y: 64, z: 1.5 }, "walk", "near-clear");
  const farUnread = candidate({ x: 0.5, y: 64, z: 2.5 }, "walk", "far-unread");
  const lateralOff = candidate({ x: 2.5, y: 64, z: 1.5 }, "walk", "lateral-off");
  const observed = observedMap([
    { x: 0, y: 64, z: 1, block: "air" },
    { x: 0, y: 65, z: 1, block: "air" },
    { x: 0, y: 63, z: 1, block: "stone" },
  ]);
  const ranked = rankLocalEditCandidates({
    gate,
    candidates: [lateralOff, farUnread, nearClear],
    observed,
  });
  assert.ok(ranked.every((entry) => entry.key !== lateralOff.key), "lateral gate must reject");
  assert.equal(ranked[0]?.key, nearClear.key, ranked.map((entry) => entry.key).join(", "));
});

test("coordinator still synthesizes the target step when every reported boundary fails gating", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  await harness.observe(
    flatWorldObservations({ minX: -2, maxX: 3, minZ: -2, maxZ: 3, floorY: 63, airTop: 68 })
  );
  const feet: MinecraftNavigationVec3 = { x: 0.5, y: 64, z: 0.5 };
  const walker = createFakeBody({ position: feet });
  const live = createCapabilityBody({
    position: feet,
    slots: [{ slot: 36, name: "iron_pickaxe", count: 1 }],
    blockAt: (x, y, z) => (y === 63 ? "stone" : x === 1 && y === 64 && z === 1 ? "dirt" : "air"),
  });
  const navigation = createMinecraftNavigation({
    body: {
      ...walker,
      readBlocks: live.readBlocks,
      captureSnapshot(options) {
        const snapshot = walker.captureSnapshot(options);
        const inventory = live.captureSnapshot().observations.filter(
          (fact) => fact.key.startsWith("inventory.") || fact.key === "self.held_item"
        );
        return { ...snapshot, observations: [...snapshot.observations, ...inventory] };
      },
      actions: {
        ...walker.actions,
        mineCell: live.actions.mineCell,
      },
    },
    spatial: {
      ...harness.memory,
      async searchRouteCandidate(request) {
        const result = await harness.memory.searchRouteCandidate(request);
        if (live.calls.includes("mine:1,64,1")) return result;
        // This reported boundary moves away from the target, so the gate
        // rejects it. The target fallback must still be synthesized.
        return {
          ...result,
          status: "NO_PATH_IN_MEMORY",
          reason: "no_path",
          boundaries: [{
            from: feet,
            to: { x: -0.5, y: 64, z: 0.5 },
            status: "BLOCKED",
            reason: "blocked",
          }],
          prefix: null,
          transitions: [],
        };
      },
    },
    now: () => NAVIGATION_NOW,
  });
  const result = await navigation.travelTo({
    delegationId: "layer1-target-fallback-after-gating",
    target: { kind: "cell", position: { x: 1, y: 64, z: 1 } },
    arrival: { kind: "exact" },
    allowedModes: ["walk"],
    editAuthorization: { dig: true, maxEdits: 1 },
    budget: { maxSearchRuns: 2 },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.deepEqual(
    live.calls.filter((call) => call === "mine:1,64,1"),
    ["mine:1,64,1"]
  );
});

test("travel gating restores the base downward rejection and restricts the target bypass", () => {
  // Target level with the body and far ahead. A downward candidate that
  // reduces horizontal distance must still be rejected: the base
  // improvesHorizWithoutDrop required ty >= fy.
  const target = { x: 0.5, y: 64, z: 60.5 };
  const downward = candidate({ x: 0.5, y: 63, z: 1.5 }, "drop", "downward");
  const downwardRanked = rankLocalEditCandidates({
    gate: travelGate(FEET, target),
    candidates: [downward],
    observed: observedMap([]),
  });
  assert.deepEqual(downwardRanked, [], "a downward detour must not pass the horizontal branch");

  // The target-cell bypass is only for the synthetic target fallback.
  const sameCellWalk: LocalEditCandidateDescriptor = {
    boundary: {
      from: FEET,
      to: { x: 0.5, y: 64, z: 0.5 },
      status: "BLOCKED",
      reason: "blocked",
    },
    mode: "walk",
    longJump: false,
    key: "same-cell",
    source: "search",
  };
  const asSearch = rankLocalEditCandidates({
    gate: travelGate(FEET, { x: 0.5, y: 64, z: 0.5 }),
    candidates: [sameCellWalk],
    observed: observedMap([
      { x: 0, y: 64, z: 0, block: "air" },
      { x: 0, y: 65, z: 0, block: "air" },
      { x: 0, y: 63, z: 0, block: "stone" },
    ]),
  });
  assert.deepEqual(asSearch, [], "a reported candidate cannot use the target bypass");

  const asTarget = rankLocalEditCandidates({
    gate: travelGate(FEET, { x: 0.5, y: 64, z: 0.5 }),
    candidates: [{ ...sameCellWalk, source: "target" }],
    observed: observedMap([
      { x: 0, y: 64, z: 0, block: "air" },
      { x: 0, y: 65, z: 0, block: "air" },
      { x: 0, y: 63, z: 0, block: "stone" },
    ]),
  });
  assert.deepEqual(asTarget.map((entry) => entry.key), ["same-cell"]);
});

test("step-up and jump edit costs match the cells the edit actually clears", async (t) => {
  await t.test("step-up includes the takeoff head", async () => {
    const feet: MinecraftNavigationVec3 = { x: 0.5, y: 64, z: 0.5 };
    const to = { x: 1.5, y: 65, z: 0.5 };
    const live = liveBodyAt(feet, (x, y, z) => {
      if (x === 0 && y === 66 && z === 0) return "dirt";
      if (x === 1 && y === 65 && z === 0) return "dirt";
      if (x === 1 && y === 66 && z === 0) return "dirt";
      if (x === 1 && y === 64 && z === 0) return "stone";
      if (x === 0 && y === 63 && z === 0) return "stone";
      return "air";
    });
    const observed = new Map<string, string | null>();
    for (const cell of localEditProbeCells(feet, to, "step")) {
      const fact = live.readBlocks([cell.position]).facts[0];
      observed.set(localEditCellKey(cell.position), fact?.status === "observed" ? fact.block : null);
    }
    const cost = localEditEditCost(localEditProbeCells(feet, to, "step"), observed);
    assert.equal(cost, 3, "takeoff head plus landing feet/head");

    const auth = normalizeNavigationEditAuthorization({ dig: true, maxEdits: 4 });
    assert.ok(typeof auth === "object" && auth !== null);
    const outcome = await attemptAuthorizedLocalEdit({
      body: mergeBodies(live, feet).body,
      snapshot: live.captureSnapshot(),
      feet,
      boundary: { from: feet, to, status: "BLOCKED", reason: "blocked" },
      mode: "step",
      auth,
      remainingEdits: 4,
    });
    assert.equal(outcome.applied, true, outcome.diagnostic ?? undefined);
    assert.equal(outcome.editsSpent, cost);
  });

  await t.test("jump includes takeoff/landing headroom and the two-block arc", async () => {
    const feet: MinecraftNavigationVec3 = { x: 0.5, y: 64, z: 0.5 };
    const to = { x: 2.5, y: 64, z: 0.5 };
    const dirtCells = new Set([
      "2,64,0", "2,65,0",
      "0,66,0", "0,67,0", "2,66,0", "2,67,0",
      "1,65,0", "1,66,0", "1,67,0",
    ]);
    const live = liveBodyAt(feet, (x, y, z) => {
      if (z !== 0) return "air";
      if (x === 2 && y === 63) return "stone";
      return dirtCells.has(`${x},${y},${z}`) ? "dirt" : "air";
    });
    const observed = new Map<string, string | null>();
    for (const cell of localEditProbeCells(feet, to, "jump")) {
      const fact = live.readBlocks([cell.position]).facts[0];
      observed.set(localEditCellKey(cell.position), fact?.status === "observed" ? fact.block : null);
    }
    const cost = localEditEditCost(localEditProbeCells(feet, to, "jump"), observed);
    assert.equal(cost, 9, "nine clearance cells for a two-block jump");

    const auth = normalizeNavigationEditAuthorization({ dig: true, maxEdits: 16 });
    assert.ok(typeof auth === "object" && auth !== null);
    const outcome = await attemptAuthorizedLocalEdit({
      body: mergeBodies(live, feet).body,
      snapshot: live.captureSnapshot(),
      feet,
      boundary: { from: feet, to, status: "BLOCKED", reason: "blocked" },
      mode: "jump",
      auth,
      remainingEdits: 16,
    });
    assert.equal(outcome.applied, true, outcome.diagnostic ?? undefined);
    assert.equal(outcome.editsSpent, cost);
  });
});

test("coordinator records a descent foothold and protects it on the next return edit", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const startFeet: MinecraftNavigationVec3 = { x: 0.5, y: 10, z: 0.5 };
  const world = (x: number, y: number, z: number): string => {
    if (z !== 0) return "air";
    if (x === 0 && y === 9) return "dirt"; // A foothold support
    if (x === 0 && y === 8) return "air";
    if (x === 0 && y === 7) return "stone";
    if (x === 1 && y === 10) return "dirt"; // first descent headroom
    if (x === 1 && y === 9) return "air";
    if (x === 1 && y === 8) return "stone";
    if (x === 1 && y === 5) return "stone"; // standable target support
    return "air";
  };
  const live = createCapabilityBody({
    position: startFeet,
    slots: [{ slot: 36, name: "stone_pickaxe", count: 1 }],
    blockAt: world,
  });
  const walker = createFakeBody({
    position: startFeet,
    solid: (x, y, z) =>
      (x === 0 && y === 9 && z === 0) ||
      (x === 1 && y === 8 && z === 0) ||
      (x === 1 && y === 5 && z === 0),
  });
  const mineCell = live.actions.mineCell;
  const navigation = createMinecraftNavigation({
    body: {
      ...walker,
      readBlocks: live.readBlocks,
      captureSnapshot(options) {
        const snapshot = walker.captureSnapshot(options);
        const inventory = live.captureSnapshot().observations.filter(
          (fact) => fact.key.startsWith("inventory.") || fact.key === "self.held_item"
        );
        return { ...snapshot, observations: [...snapshot.observations, ...inventory] };
      },
      actions: {
        ...walker.actions,
        async mineCell(request) {
          const receipt = await mineCell(request);
          if (
            receipt.status === "completed" &&
            request.position.x === 1 &&
            request.position.y === 10 &&
            request.position.z === 0
          ) {
            // The opened drop executes; the coordinator measures B next loop.
            walker.setPosition({ x: 1.5, y: 9, z: 0.5 });
          }
          return receipt;
        },
      },
    },
    spatial: {
      ...harness.memory,
      async searchRouteCandidate(request) {
        const result = await harness.memory.searchRouteCandidate(request);
        const descended = live.calls.includes("mine:1,10,0");
        const origin = descended ? walker.position : startFeet;
        return {
          ...result,
          status: "NO_PATH_IN_MEMORY",
          reason: "no_path",
          transitions: [],
          prefix: null,
          boundaries: descended
            ? [{
                from: origin,
                to: { x: 0.5, y: 8, z: 0.5 },
                status: "BLOCKED",
                reason: "blocked",
              }]
            : [{
                from: origin,
                to: { x: 1.5, y: 9, z: 0.5 },
                status: "BLOCKED",
                reason: "blocked",
              }],
        };
      },
    },
    now: () => NAVIGATION_NOW,
  });
  const result = await navigation.travelTo({
    delegationId: "layer1-descent-trail-recording",
    target: { kind: "feet", position: { x: 1, y: 6, z: 0.5 } },
    arrival: { kind: "near", radius: 1 },
    allowedModes: ["drop"],
    editAuthorization: { dig: true, maxEdits: 8 },
    budget: { maxSearchRuns: 3 },
  });
  assert.ok(
    live.calls.includes("mine:1,10,0"),
    JSON.stringify({ summary: result.summary, diagnostics: result.diagnostics, calls: live.calls })
  );
  assert.ok(
    !live.calls.includes("mine:0,9,0"),
    `the recorded foothold support must not be re-dug: ${live.calls.join(", ")}`
  );
  assert.ok(
    result.diagnostics.some((line) => line.startsWith("descent_tread_protection:")),
    JSON.stringify({ summary: result.summary, diagnostics: result.diagnostics })
  );
});

test("ranking keeps 1-block adjacent edits ahead of 2-block longJump even when longJump scores closer", () => {
  const gate = travelGate(FEET, { x: 0.5, y: 64, z: 10.5 });
  const adjacentWalk: LocalEditCandidateDescriptor = {
    boundary: { from: FEET, to: { x: 0.5, y: 64, z: 1.5 }, status: "BLOCKED", reason: "blocked" },
    mode: "walk",
    longJump: false,
    key: "adj-walk",
    source: "adjacent",
  };
  const longJump: LocalEditCandidateDescriptor = {
    boundary: { from: FEET, to: { x: 0.5, y: 64, z: 2.5 }, status: "BLOCKED", reason: "blocked" },
    mode: "jump",
    longJump: true,
    key: "long-jump",
    source: "search",
  };
  const observed = observedMap([
    { x: 0, y: 63, z: 1, block: "air" },
    { x: 0, y: 64, z: 1, block: "air" },
    { x: 0, y: 65, z: 1, block: "air" },
    { x: 0, y: 66, z: 1, block: "air" },
    { x: 0, y: 67, z: 1, block: "air" },
    { x: 0, y: 66, z: 0, block: "air" },
    { x: 0, y: 67, z: 0, block: "air" },
    { x: 0, y: 63, z: 2, block: "stone" },
    { x: 0, y: 64, z: 2, block: "air" },
    { x: 0, y: 65, z: 2, block: "air" },
    { x: 0, y: 66, z: 2, block: "air" },
    { x: 0, y: 67, z: 2, block: "air" },
  ]);
  const ranked = rankLocalEditCandidates({
    gate,
    candidates: [longJump, adjacentWalk],
    observed,
  });
  assert.deepEqual(ranked.map((entry) => entry.key), ["adj-walk", "long-jump"]);
});

test("geometric descent tread guard protects natural staircases and sole climbable exits even with empty descentTrail", async (t) => {
  const feet: MinecraftNavigationVec3 = { x: 0.5, y: 10, z: 0.5 };
  const auth = normalizeNavigationEditAuthorization({
    dig: true,
    maxEdits: 4,
    tool: { item: "stone_pickaxe" },
  });
  assert.ok(typeof auth === "object" && auth !== null);

  const cases = [
    {
      label: "sole climbable +1 exit in 1-wide pit is refused",
      blockAt: (x: number, y: number, z: number): string => {
        if (x === 0 && z === 0) return y <= 9 ? "stone" : "air";
        if (x === 1 && z === 0) return y <= 10 ? "stone" : "air";
        return "stone";
      },
      applied: false,
      diagnostic: /^descent_tread_protection:.*\(1,10,0\)/,
    },
    {
      label: "continuing ascending staircase behind tread is refused even with another level exit",
      blockAt: (x: number, y: number, z: number): string => {
        if (x === 0 && z === 0) return y <= 9 ? "stone" : "air";
        // Open level exit to the west (-x)
        if (x === -1 && z === 0) return y <= 9 ? "stone" : "air";
        // Ascending staircase to the east (+x): tread at (1,10,0), next tread at (2,11,0)
        if (x === 1 && z === 0) return y <= 10 ? "stone" : "air";
        if (x === 2 && z === 0) return y <= 11 ? "stone" : "air";
        return "stone";
      },
      applied: false,
      diagnostic: /^descent_tread_protection:.*\(1,10,0\)/,
    },
    {
      label: "non-stair isolated ledge with another walkable exit stays editable",
      blockAt: (x: number, y: number, z: number): string => {
        if (x === 0 && z === 0) return y <= 9 ? "stone" : "air";
        if (x === -1 && z === 0) return y <= 9 ? "stone" : "air";
        if (x === 1 && z === 0) return y <= 10 ? "stone" : "air";
        // No ascending stair behind (1,10,0): open flat air at x=2, y>=11
        if (x === 2 && z === 0) return y <= 10 ? "stone" : "air";
        return "stone";
      },
      applied: true,
      diagnostic: null,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const live = liveBodyAt(feet, row.blockAt);
      const { body } = mergeBodies(live, feet);
      const outcome = await attemptAuthorizedLocalEdit({
        body,
        snapshot: live.captureSnapshot(),
        feet,
        boundary: { from: feet, to: { x: 1.5, y: 9, z: 0.5 }, status: "BLOCKED", reason: "blocked" },
        mode: "drop",
        auth,
        remainingEdits: 4,
        protectedFootholds: [],
      });
      assert.equal(outcome.applied, row.applied, outcome.diagnostic ?? undefined);
      if (row.diagnostic === null) {
        assert.equal(outcome.diagnostic, null);
        assert.ok(live.calls.length > 0);
      } else {
        assert.match(outcome.diagnostic ?? "", row.diagnostic);
        assert.deepEqual(live.calls, []);
      }
    });
  }
});

test("probeThinBarrierAhead distinguishes thin obstacles, unobserved occlusions, and continuous solid rock", async (t) => {
  const farTarget: MinecraftNavigationVec3 = { x: 0.5, y: 64, z: 40.5 };
  const stepForward: MinecraftNavigationVec3 = { x: 0.5, y: 64, z: 1.5 };
  const makeReader = (blockAt: (x: number, y: number, z: number) => string | null) =>
    (positions: readonly { x: number; y: number; z: number }[]) => ({
      facts: positions.map((position) => {
        const block = blockAt(position.x, position.y, position.z);
        return block === null
          ? { position, status: "unobserved" as const, block: null }
          : { position, status: "observed" as const, block };
      }),
    });

  const cases = [
    {
      label: "missing reader fails open",
      input: {
        readBlocks: undefined,
        feet: FEET,
        to: stepForward,
        target: farTarget,
        digCount: 2,
        landingFeetSolid: true,
      },
      expectedKind: "thin_barrier",
      expectedReason: "no_reader",
    },
    {
      label: "pure bridge (digCount=0) fails open",
      input: {
        readBlocks: makeReader(() => "stone"),
        feet: FEET,
        to: stepForward,
        target: farTarget,
        digCount: 0,
        landingFeetSolid: false,
      },
      expectedKind: "thin_barrier",
      expectedReason: "no_dig_needed",
    },
    {
      label: "single headroom clear (digCount=1, open landing feet) fails open",
      input: {
        readBlocks: makeReader(() => "stone"),
        feet: FEET,
        to: stepForward,
        target: farTarget,
        digCount: 1,
        landingFeetSolid: false,
      },
      expectedKind: "thin_barrier",
      expectedReason: "single_headroom_clear",
    },
    {
      label: "target within thin barrier depth (<= 4.5m) fails open",
      input: {
        readBlocks: makeReader(() => "stone"),
        feet: FEET,
        to: stepForward,
        target: { x: 0.5, y: 64, z: 4.5 },
        digCount: 2,
        landingFeetSolid: true,
      },
      expectedKind: "thin_barrier",
      expectedReason: "target_within_thin_barrier",
    },
    {
      label: "zero horizontal step fails open",
      input: {
        readBlocks: makeReader(() => "stone"),
        feet: FEET,
        to: { x: 0.5, y: 63, z: 0.5 },
        target: farTarget,
        digCount: 2,
        landingFeetSolid: true,
      },
      expectedKind: "thin_barrier",
      expectedReason: "no_horizontal_step",
    },
    {
      label: "unobserved cells behind wall face fail open",
      input: {
        readBlocks: makeReader((_x, _y, z) => (z <= 2 ? "stone" : null)),
        feet: FEET,
        to: stepForward,
        target: farTarget,
        digCount: 2,
        landingFeetSolid: true,
      },
      expectedKind: "thin_barrier",
      expectedReason: "unobserved_beyond_face",
    },
    {
      label: "open 2-high cavity at d=4 (4-block wall) returns thin_barrier",
      input: {
        readBlocks: makeReader((_x, y, z) => (z === 5 && (y === 64 || y === 65) ? "air" : "stone")),
        feet: FEET,
        to: stepForward,
        target: farTarget,
        digCount: 2,
        landingFeetSolid: true,
      },
      expectedKind: "thin_barrier",
      expectedReason: "open_cavity_ahead",
    },
    {
      label: "open 2-high cavity at ey=+1 with short_grass returns thin_barrier",
      input: {
        readBlocks: makeReader((_x, y, z) =>
          z === 3 && y === 65 ? "short_grass" : z === 3 && y === 66 ? "air" : "stone"
        ),
        feet: FEET,
        to: stepForward,
        target: farTarget,
        digCount: 2,
        landingFeetSolid: true,
      },
      expectedKind: "thin_barrier",
      expectedReason: "open_cavity_ahead",
    },
    {
      label: "water pocket is not treated as passable open cavity",
      input: {
        readBlocks: makeReader((_x, y, z) => (z === 3 && (y === 64 || y === 65) ? "water" : "stone")),
        feet: FEET,
        to: stepForward,
        target: farTarget,
        digCount: 2,
        landingFeetSolid: true,
      },
      expectedKind: "solid_terrain_ahead",
      expectedDirection: { x: 0, y: 0, z: 1 },
    },
    {
      label: "continuous observed solid rock across d=1..4 returns solid_terrain_ahead",
      input: {
        readBlocks: makeReader(() => "deepslate"),
        feet: FEET,
        to: { x: 1.5, y: 63, z: 0.5 },
        target: { x: 1.5, y: 10, z: 0.5 },
        digCount: 3,
        landingFeetSolid: true,
      },
      expectedKind: "solid_terrain_ahead",
      expectedDirection: { x: 1, y: -1, z: 0 },
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, () => {
      const result = probeThinBarrierAhead(row.input as never);
      assert.equal(result.kind, row.expectedKind);
      if (row.expectedKind === "thin_barrier" && result.kind === "thin_barrier") {
        assert.equal(result.reason, row.expectedReason);
      } else if (row.expectedKind === "solid_terrain_ahead" && result.kind === "solid_terrain_ahead") {
        assert.equal(result.observedSolidDepth, THIN_BARRIER_MAX_DEPTH);
        assert.deepEqual(result.direction, row.expectedDirection);
      }
    });
  }
});

test("horizontal bridge assist never fills a walkable 1-block descending stair step while preserving true gap and hazard bridging", async (t) => {
  const stairFeet: MinecraftNavigationVec3 = { x: 51.5, y: 66, z: 123.5 };
  const walkBoundary: MinecraftRouteBoundary = {
    from: stairFeet,
    to: { x: 52.5, y: 66, z: 123.5 },
    status: "BLOCKED",
    reason: "missing_support",
  };
  const auth = normalizeNavigationEditAuthorization({
    dig: false,
    place: true,
    placeItem: "cobblestone",
    maxEdits: 4,
  });
  assert.ok(typeof auth === "object" && auth !== null);

  const cases = [
    {
      label: "1-wide descending staircase with ceiling ahead refuses bridging",
      blockAt: (x: number, y: number, z: number) => {
        if (z !== 123) return "stone";
        if (x === 51 && y === 65) return "stone";
        if (x === 52 && y === 64) return "stone";
        if (x === 53 && y === 63) return "stone";
        if (x === 52 && y >= 68) return "stone";
        if (x === 53 && y >= 67) return "stone";
        return y <= 62 ? "stone" : "air";
      },
      descendingTarget: true,
      allowStepDown: true,
      expectedPlaced: false,
      expectedReason: /^stair_step_bridge_protection:/,
    },
    {
      label: "open-sky descending staircase refuses bridging when target is below",
      blockAt: (x: number, y: number, z: number) => {
        if (z === 123 && x === 51 && y === 65) return "stone";
        if (z === 123 && x === 52 && y === 64) return "stone";
        return y <= 63 ? "stone" : "air";
      },
      descendingTarget: true,
      allowStepDown: true,
      expectedPlaced: false,
      expectedReason: /^stair_step_bridge_protection:/,
    },
    {
      label: "1-wide staircase ceiling refuses bridging even when drop mode is disallowed",
      blockAt: (x: number, y: number, z: number) => {
        if (z === 123 && x === 51 && y === 65) return "stone";
        if (z === 123 && x === 52 && y === 64) return "stone";
        if (z === 123 && x === 53 && y === 67) return "stone";
        return y <= 63 ? "stone" : "air";
      },
      descendingTarget: false,
      allowStepDown: false,
      expectedPlaced: false,
      expectedReason: /^stair_step_bridge_protection:/,
    },
    {
      label: "level 1-block dry dip with drop allowed refuses unnecessary bridge",
      blockAt: (x: number, y: number, z: number) => {
        if (z === 123 && x === 51 && y === 65) return "stone";
        if (z === 123 && x === 52 && y === 64) return "stone";
        return y <= 63 ? "stone" : "air";
      },
      descendingTarget: false,
      allowStepDown: true,
      expectedPlaced: false,
      expectedReason: /^stair_step_bridge_protection:/,
    },
    {
      label: "true 2-block dry gap allows bridging",
      blockAt: (x: number, y: number, z: number) => {
        if (z === 123 && x === 51 && y === 65) return "stone";
        return y <= 62 ? "stone" : "air";
      },
      descendingTarget: false,
      allowStepDown: true,
      expectedPlaced: true,
    },
    {
      label: "1-block-deep water floor allows bridging",
      blockAt: (x: number, y: number, z: number) => {
        if (z === 123 && x === 51 && y === 65) return "stone";
        if (z === 123 && x === 52 && y === 65) return "water";
        if (z === 123 && x === 52 && y === 64) return "stone";
        if (z === 123 && x >= 53 && y === 65) return "stone";
        return y <= 63 ? "stone" : "air";
      },
      descendingTarget: true,
      allowStepDown: true,
      expectedPlaced: true,
    },
    {
      label: "1-block drop onto magma_block hazard allows bridging",
      blockAt: (x: number, y: number, z: number) => {
        if (z === 123 && x === 51 && y === 65) return "stone";
        if (z === 123 && x === 52 && y === 64) return "magma_block";
        return y <= 63 ? "stone" : "air";
      },
      descendingTarget: true,
      allowStepDown: true,
      expectedPlaced: true,
    },
    {
      label: "fire inside toFloor cell allows bridging",
      blockAt: (x: number, y: number, z: number) => {
        if (z === 123 && x === 51 && y === 65) return "stone";
        if (z === 123 && x === 52 && y === 65) return "fire";
        if (z === 123 && x === 52 && y === 64) return "stone";
        return y <= 63 ? "stone" : "air";
      },
      descendingTarget: true,
      allowStepDown: true,
      expectedPlaced: true,
    },
    {
      label: "ascending target across 1-block dip into climbable +1 ledge allows bridging",
      blockAt: (x: number, y: number, z: number) => {
        if (z === 123 && x === 51 && y === 65) return "stone";
        if (z === 123 && x === 52 && y === 64) return "stone";
        if (z === 123 && x === 53 && y === 66) return "stone";
        if (z === 123 && x === 53 && y === 65) return "stone";
        return y <= 63 ? "stone" : "air";
      },
      ascendingTarget: true,
      descendingTarget: false,
      allowStepDown: true,
      expectedPlaced: true,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const live = createCapabilityBody({
        position: stairFeet,
        slots: [{ slot: 36, name: "cobblestone", count: 16 }],
        blockAt: row.blockAt,
      });
      const { body } = mergeBodies(live, stairFeet);
      const outcome = await attemptAuthorizedLocalEdit({
        body,
        snapshot: live.captureSnapshot(),
        feet: stairFeet,
        boundary: walkBoundary,
        mode: "walk",
        ascendingTarget: "ascendingTarget" in row ? row.ascendingTarget : false,
        descendingTarget: row.descendingTarget,
        allowStepDown: row.allowStepDown,
        auth,
        remainingEdits: 4,
      });
      assert.equal(outcome.applied, row.expectedPlaced, outcome.diagnostic ?? undefined);
      assert.equal(outcome.editsSpent, row.expectedPlaced ? 1 : 0);
      assert.deepEqual(
        live.calls.filter((call) => call.startsWith("place:")),
        row.expectedPlaced ? ["place:52,65,123"] : []
      );
      if ("expectedReason" in row && row.expectedReason !== undefined) {
        assert.match(outcome.diagnostic ?? "", row.expectedReason);
      }
    });
  }
});

test("safe column-landing invariant prevents unnecessary bridging across 1..3-block drops and decouples head-clearance digging", async (t) => {
  const auth = normalizeNavigationEditAuthorization({
    dig: true,
    place: true,
    placeItem: "cobblestone",
    tool: { item: "empty" },
    maxEdits: 6,
  });
  assert.ok(typeof auth === "object" && auth !== null);

  const cases = [
    {
      label: "stepDy=-1 with head blocker above open 2-block descending stair digs ONLY the head blocker without bridging (exec_ed811eca regression)",
      feet: { x: 183.5, y: -19, z: 72.5 },
      to: { x: 183.5, y: -20, z: 73.5 },
      descendingTarget: true,
      allowStepDown: true,
      blockAt: (x: number, y: number, z: number) => {
        if (x !== 183) return "tuff";
        if (z === 72) return y === -20 ? "cobblestone" : y <= -21 ? "tuff" : y >= -16 ? "tuff" : "air";
        if (z === 73) return y === -22 ? "tuff" : y <= -22 ? "tuff" : y >= -18 ? "tuff" : "air";
        if (z === 74) return y <= -23 ? "tuff" : y >= -19 ? "tuff" : "air";
        return "tuff";
      },
      expectedApplied: true,
      expectedDigs: ["mine:183,-18,73"],
      expectedPlaces: [] as string[],
    },
    {
      label: "stepDy=0 with head blocker and solid stair ceiling ahead above open 2-block descending stair digs ONLY head blocker without bridging",
      feet: { x: 183.5, y: -20, z: 73.5 },
      to: { x: 183.5, y: -20, z: 74.5 },
      descendingTarget: false,
      allowStepDown: true,
      blockAt: (x: number, y: number, z: number) => {
        if (x !== 183) return "tuff";
        if (z === 73) return y === -21 ? "cobblestone" : y <= -22 ? "tuff" : y >= -17 ? "tuff" : "air";
        if (z === 74) return y <= -23 ? "tuff" : y >= -19 ? "tuff" : "air";
        if (z === 75) return y <= -24 ? "tuff" : y >= -20 ? "tuff" : "air";
        return "tuff";
      },
      expectedApplied: true,
      expectedDigs: ["mine:183,-19,74"],
      expectedPlaces: [] as string[],
    },
    {
      label: "stepDy=-1 descending target above open 2-block drop with no blocker refuses bridging",
      feet: { x: 51.5, y: 66, z: 123.5 },
      to: { x: 52.5, y: 65, z: 123.5 },
      descendingTarget: true,
      allowStepDown: true,
      blockAt: (x: number, y: number, z: number) => {
        if (z === 123 && x === 51 && y === 65) return "stone";
        if (z === 123 && x === 52 && y === 63) return "stone";
        return y <= 62 ? "stone" : "air";
      },
      expectedApplied: false,
      expectedDigs: [] as string[],
      expectedPlaces: [] as string[],
      expectedReason: /^stair_step_bridge_protection:/,
    },
    {
      label: "stepDy=0 level target with solid stair ceiling ahead above open 3-block safe drop refuses bridging",
      feet: { x: 51.5, y: 66, z: 123.5 },
      to: { x: 52.5, y: 66, z: 123.5 },
      descendingTarget: false,
      allowStepDown: true,
      blockAt: (x: number, y: number, z: number) => {
        if (z === 123 && x === 51 && y === 65) return "stone";
        if (z === 123 && x === 52 && y <= 62) return "stone";
        if (z === 123 && x === 53 && y >= 67) return "stone";
        return y <= 61 ? "stone" : "air";
      },
      expectedApplied: false,
      expectedDigs: [] as string[],
      expectedPlaces: [] as string[],
      expectedReason: /^stair_step_bridge_protection:/,
    },
    {
      label: "stepDy=-1 descending target over 4-block unsafe drop still allows bridging",
      feet: { x: 51.5, y: 66, z: 123.5 },
      to: { x: 52.5, y: 65, z: 123.5 },
      descendingTarget: true,
      allowStepDown: true,
      blockAt: (x: number, y: number, z: number) => {
        if (z === 123 && x === 51 && y === 65) return "stone";
        return y <= 60 ? "stone" : "air";
      },
      expectedApplied: true,
      expectedDigs: [] as string[],
      expectedPlaces: ["place:52,64,123"],
    },
    {
      label: "stepDy=-1 with head blocker above open 2-block descending stair succeeds even when place is unauthorized",
      feet: { x: 183.5, y: -19, z: 72.5 },
      to: { x: 183.5, y: -20, z: 73.5 },
      descendingTarget: true,
      allowStepDown: true,
      placeAuthorized: false,
      blockAt: (x: number, y: number, z: number) => {
        if (x !== 183) return "tuff";
        if (z === 72) return y === -20 ? "cobblestone" : y <= -21 ? "tuff" : y >= -16 ? "tuff" : "air";
        if (z === 73) return y <= -22 ? "tuff" : y >= -18 ? "tuff" : "air";
        if (z === 74) return y <= -23 ? "tuff" : y >= -19 ? "tuff" : "air";
        return "tuff";
      },
      expectedApplied: true,
      expectedDigs: ["mine:183,-18,73"],
      expectedPlaces: [] as string[],
    },
    {
      label: "stepDy=-1 descending target over lava inside 2-block drop column still allows bridging",
      feet: { x: 51.5, y: 66, z: 123.5 },
      to: { x: 52.5, y: 65, z: 123.5 },
      descendingTarget: true,
      allowStepDown: true,
      blockAt: (x: number, y: number, z: number) => {
        if (z === 123 && x === 51 && y === 65) return "stone";
        if (z === 123 && x === 52 && y === 63) return "lava";
        return y <= 62 ? "stone" : "air";
      },
      expectedApplied: true,
      expectedDigs: [] as string[],
      expectedPlaces: ["place:52,64,123"],
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const live = createCapabilityBody({
        position: row.feet,
        slots: [{ slot: 36, name: "cobblestone", count: 16 }],
        blockAt: row.blockAt,
      });
      const { body } = mergeBodies(live, row.feet);
      const rowAuth =
        "placeAuthorized" in row && row.placeAuthorized === false
          ? normalizeNavigationEditAuthorization({
              dig: true,
              place: false,
              tool: { item: "empty" },
              maxEdits: 6,
            })
          : auth;
      assert.ok(typeof rowAuth === "object" && rowAuth !== null);
      const outcome = await attemptAuthorizedLocalEdit({
        body,
        snapshot: live.captureSnapshot(),
        feet: row.feet,
        boundary: {
          from: row.feet,
          to: row.to,
          status: "BLOCKED",
          reason: "blocked",
        },
        mode: "walk",
        ascendingTarget: false,
        descendingTarget: row.descendingTarget,
        allowStepDown: row.allowStepDown,
        auth: rowAuth,
        remainingEdits: 6,
      });
      assert.equal(outcome.applied, row.expectedApplied, outcome.diagnostic ?? undefined);
      assert.deepEqual(
        live.calls.filter((call) => call.startsWith("mine:")),
        row.expectedDigs,
      );
      assert.deepEqual(
        live.calls.filter((call) => call.startsWith("place:")),
        row.expectedPlaces,
      );
      if ("expectedReason" in row && row.expectedReason !== undefined) {
        assert.match(outcome.diagnostic ?? "", row.expectedReason);
      }
    });
  }
});

test("coordinator never plugs an open descending staircase when search stalls mid-shaft", async (t) => {
  const stairFeet: MinecraftNavigationVec3 = { x: 51.35, y: 66, z: 123.5 };
  const isAirInStair = (x: number, y: number, z: number): boolean => {
    if (z !== 123) return false;
    // Exact 1-wide descending E staircase geometry: floor at y = 116 - x, 3-high air (y = floor+1..floor+3).
    const floorY = 116 - x;
    return x >= 49 && x <= 57 && y >= floorY + 1 && y <= floorY + 3;
  };
  const blockAt = (x: number, y: number, z: number): string =>
    isAirInStair(x, y, z) ? "air" : "stone";

  const cases = [
    {
      label: "BUDGET_EXHAUSTED with placeItem never places cobblestone into lower step (52,65,123)",
      stalled: "BUDGET_EXHAUSTED" as const,
      editAuthorization: { dig: true, place: true, placeItem: "cobblestone", maxEdits: 16 },
    },
    {
      label: "NO_PATH_IN_MEMORY with placeItem never places cobblestone into lower step (52,65,123)",
      stalled: "NO_PATH_IN_MEMORY" as const,
      editAuthorization: { dig: true, place: true, placeItem: "cobblestone", maxEdits: 16 },
    },
    {
      label: "NO_PATH_IN_MEMORY with bridgeItems never places cobblestone into lower step (52,65,123)",
      stalled: "NO_PATH_IN_MEMORY" as const,
      editAuthorization: { dig: true, place: true, bridgeItems: ["cobblestone"], maxEdits: 16 },
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (sub) => {
      const harness = await createNavigationHarness();
      sub.after(() => harness.dispose());
      const observations = [];
      for (let x = 49; x <= 57; x += 1) {
        for (let z = 122; z <= 124; z += 1) {
          for (let y = 58; y <= 70; y += 1) {
            observations.push(blockStateObservation({ x, y, z }, blockAt(x, y, z)));
          }
        }
      }
      await harness.observe(observations);

      const live = createCapabilityBody({
        position: stairFeet,
        slots: [
          { slot: 36, name: "stone_pickaxe", count: 1 },
          { slot: 37, name: "cobblestone", count: 32 },
        ],
        blockAt,
      });
      const walker = createFakeBody({
        position: stairFeet,
        solid: (x, y, z) => blockAt(x, y, z) !== "air",
      });
      const walks: MinecraftNavigationVec3[] = [];
      const navigation = createMinecraftNavigation({
        body: {
          ...walker,
          readBlocks: live.readBlocks,
          captureSnapshot(options) {
            const snapshot = walker.captureSnapshot(options);
            const inventory = live.captureSnapshot().observations.filter(
              (fact) => fact.key.startsWith("inventory.") || fact.key === "self.held_item"
            );
            return { ...snapshot, observations: [...snapshot.observations, ...inventory] };
          },
          actions: {
            ...walker.actions,
            mineCell: live.actions.mineCell,
            placeCell: live.actions.placeCell,
            async walkWaypoints(request) {
              walks.push(...request.waypoints);
              return walker.actions.walkWaypoints(request);
            },
          },
        },
        spatial: {
          ...harness.memory,
          async searchRouteCandidate(request) {
            const base = await harness.memory.searchRouteCandidate(request);
            return {
              ...base,
              status: row.stalled,
              reason: row.stalled === "BUDGET_EXHAUSTED" ? "search_budget" : "no_path",
              budget: row.stalled === "BUDGET_EXHAUSTED" ? "nodes" : null,
              transitions: [],
              prefix: null,
              boundaries: [],
            };
          },
        },
        now: () => NAVIGATION_NOW,
      });

      await navigation.travelTo({
        delegationId: row.label,
        target: { kind: "feet", position: { x: 59, y: -51, z: 119 } },
        arrival: { kind: "near", radius: 2 },
        allowedModes: ["walk", "step", "drop", "jump"],
        editAuthorization: row.editAuthorization,
        budget: { maxSearchRuns: 2, maxReplans: 3 },
      });

      assert.deepEqual(
        live.calls.filter((call) => call.startsWith("place:")),
        [],
        `must not plug open staircase with cobblestone; calls=${JSON.stringify(live.calls)}`
      );
      assert.equal(live.readBlocks([{ x: 52, y: 65, z: 123 }]).facts[0]?.block, "air");
      assert.deepEqual(walks, [], "must not waste a pre-bridge centering walk on a walkable stair step");
    });
  }
});

test("findLocalPillarReconnect locates reachable vertical openings to undercut ascending stairs and rejects dead ends", async (t) => {
  // Exact x=39 screenshot undercut staircase:
  // floor y=52 at z=110..114, tunnel air y=53..54 at z=110..114;
  // old ascending staircase intact from z=113 (floor y=55, air y=56..58) up to z=120 (floor y=62, air y=63..65).
  const undercutWorld = (x: number, y: number, z: number): string => {
    if (x !== 39) return "stone";
    if (z >= 110 && z <= 114 && y >= 53 && y <= 54) return "air";
    if (z === 111 && y >= 55 && y <= 56) return "air";
    if (z === 112 && y >= 55 && y <= 57) return "air";
    if (z >= 113 && z <= 120) {
      const floorY = 55 + (z - 113);
      if (y >= floorY + 1 && y <= floorY + 3) return "air";
    }
    return "stone";
  };
  const makeReader = (blockAt: (x: number, y: number, z: number) => string | null) =>
    createCapabilityBody({
      position: { x: 39.5, y: 53, z: 114.45 },
      blockAt: (x, y, z) => blockAt(x, y, z),
    }).readBlocks;

  const cases = [
    {
      label: "undercut tunnel dead-end (39,53,114) walks 2 north to (39,53,112) and reconnects to (39,56,113) with 2 pillars",
      feet: { x: 39.5, y: 53, z: 114.45 },
      target: { x: 39.5, y: 70, z: 119.5 },
      blockAt: undercutWorld,
      expected: {
        pillarColumn: { x: 39, y: 53, z: 112 },
        ledge: { x: 39, y: 56, z: 113 },
        rise: 3,
        pillarsNeeded: 2,
        walkLength: 2,
      },
    },
    {
      label: "standing directly beneath opening (39,53,112) needs 0 walk steps and 2 pillars",
      feet: { x: 39.5, y: 53, z: 112.5 },
      target: { x: 39.5, y: 70, z: 119.5 },
      blockAt: undercutWorld,
      expected: {
        pillarColumn: { x: 39, y: 53, z: 112 },
        ledge: { x: 39, y: 56, z: 113 },
        rise: 3,
        pillarsNeeded: 2,
        walkLength: 0,
      },
    },
    {
      label: "dead-end 1x2 wall pocket above (no continuing exit or open ceiling) is rejected",
      feet: { x: 39.5, y: 53, z: 112.5 },
      target: { x: 39.5, y: 70, z: 119.5 },
      blockAt: (x: number, y: number, z: number) => {
        if (x !== 39) return "stone";
        if (z === 112 && y >= 53 && y <= 57) return "air";
        if (z === 113 && y >= 56 && y <= 57) return "air"; // 1x2 closed pocket, ceiling solid at y=58
        return "stone";
      },
      expected: null,
    },
    {
      label: "obstructed pillar takeoff headroom (ceiling at fy+rise+1) is rejected",
      feet: { x: 39.5, y: 53, z: 112.5 },
      target: { x: 39.5, y: 70, z: 119.5 },
      blockAt: (x: number, y: number, z: number) =>
        x === 39 && y === 57 && z === 112 ? "stone" : undercutWorld(x, y, z),
      expected: null,
    },
    {
      label: "5-block vertical gap exceeds bounded 4-block rise cap",
      feet: { x: 39.5, y: 51, z: 112.5 },
      target: { x: 39.5, y: 70, z: 119.5 },
      blockAt: (x: number, y: number, z: number) => {
        if (x !== 39) return "stone";
        if (z === 112 && y >= 51 && y <= 57) return "air";
        if (z >= 113 && z <= 116 && y >= 56 && y <= 58) return "air";
        return "stone";
      },
      expected: null,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, () => {
      const plan = findLocalPillarReconnect({
        readBlocks: makeReader(row.blockAt),
        feet: row.feet,
        target: row.target,
      });
      if (row.expected === null) {
        assert.equal(plan, null);
      } else {
        assert.ok(plan !== null, "expected reconnect plan");
        assert.deepEqual(plan.pillarColumn, row.expected.pillarColumn);
        assert.deepEqual(plan.ledge, row.expected.ledge);
        assert.equal(plan.rise, row.expected.rise);
        assert.equal(plan.pillarsNeeded, row.expected.pillarsNeeded);
        assert.equal(plan.walkPath.length, row.expected.walkLength);
      }
    });
  }
});

test("coordinator walks back to an overhead opening and pillars up to reconnect an undercut staircase instead of triggering solid_terrain_ahead", async (t) => {
  const startFeet: MinecraftNavigationVec3 = { x: 39.5, y: 53, z: 114.45 };
  const targetFeet: MinecraftNavigationVec3 = { x: 39.5, y: 61, z: 118.5 };
  const buildWorld = () => {
    const overrides = new Map<string, string>();
    const blockAt = (x: number, y: number, z: number): string => {
      const hit = overrides.get(`${x},${y},${z}`);
      if (hit !== undefined) return hit;
      if (x !== 39) return "stone";
      if (z >= 110 && z <= 114 && y >= 53 && y <= 54) return "air";
      if (z === 111 && y >= 55 && y <= 56) return "air";
      if (z === 112 && y >= 55 && y <= 57) return "air";
      if (z >= 113 && z <= 121) {
        const floorY = 55 + (z - 113);
        if (y >= floorY + 1 && y <= floorY + 3) return "air";
      }
      return "stone";
    };
    return { overrides, blockAt };
  };

  const cases = [
    {
      label: "place authorized walks 2 north, pillars 2 blocks at (39,53..54,112), and arrives via existing staircase",
      editAuthorization: { dig: true, place: true, placeItem: "cobblestone", maxEdits: 16 },
      expectedStatus: "ARRIVED" as const,
      expectedPillars: 2,
      expectedMines: 0,
    },
    {
      label: "negative autonomy: dig-only authorization refuses pillaring and reports open_passage_overhead instead of solid_terrain_ahead",
      editAuthorization: { dig: true, maxEdits: 16 },
      expectedStatus: "NO_PATH" as const,
      expectedPillars: 0,
      expectedMines: 0,
      expectedDetail: /open_passage_overhead:.*\(39,53,112\).*\(39,56,113\)/,
    },
    {
      label: "negative budget: maxEdits=1 (< 2 needed) refuses partial pillar and reports open_passage_overhead",
      editAuthorization: { dig: true, place: true, placeItem: "cobblestone", maxEdits: 1 },
      expectedStatus: "NO_PATH" as const,
      expectedPillars: 0,
      expectedMines: 0,
      expectedDetail: /open_passage_overhead:.*needs 2 pillar/,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (sub) => {
      const { overrides, blockAt } = buildWorld();
      const harness = await createNavigationHarness();
      sub.after(() => harness.dispose());
      const observations = [];
      for (let x = 38; x <= 40; x += 1) {
        for (let z = 109; z <= 122; z += 1) {
          for (let y = 51; y <= 66; y += 1) {
            observations.push(blockStateObservation({ x, y, z }, blockAt(x, y, z)));
          }
        }
      }
      await harness.observe(observations);

      let cobbleCount = 32;
      const live = createCapabilityBody({
        position: startFeet,
        slots: [
          { slot: 36, name: "stone_pickaxe", count: 1 },
          { slot: 37, name: "cobblestone", count: cobbleCount },
        ],
        blockAt,
      });
      const walker = createFakeBody({
        position: startFeet,
        solid: (x, y, z) => blockAt(x, y, z) !== "air",
      });
      const pillarCells: { x: number; y: number; z: number }[] = [];
      let obsAt = NAVIGATION_NOW + 100;
      const navigation = createMinecraftNavigation({
        body: {
          ...walker,
          readBlocks: live.readBlocks,
          captureSnapshot(options) {
            obsAt += 1;
            const snapshot = walker.captureSnapshot(options);
            const refreshedBlocks = snapshot.observations.map((fact) => {
              if (fact.subject.kind !== "block") return fact;
              const pos = fact.subject.position;
              return blockStateObservation(pos, blockAt(pos.x, pos.y, pos.z), {}, { key: fact.key, observedAt: obsAt });
            });
            const extraBlocks = (options?.sampleCells ?? []).map((pos) =>
              blockStateObservation(pos, blockAt(pos.x, pos.y, pos.z), {}, { observedAt: obsAt })
            );
            const inventory = live.captureSnapshot().observations.filter(
              (fact) => fact.key.startsWith("inventory.") || fact.key === "self.held_item"
            );
            return { ...snapshot, capturedAt: obsAt, observations: [...refreshedBlocks, ...extraBlocks, ...inventory] };
          },
          actions: {
            ...walker.actions,
            mineCell: live.actions.mineCell,
            placeCell: live.actions.placeCell,
            async pillarStep(request) {
              const fx = Math.floor(walker.position.x);
              const fy = Math.floor(walker.position.y);
              const fz = Math.floor(walker.position.z);
              overrides.set(`${fx},${fy},${fz}`, request.item);
              cobbleCount -= 1;
              pillarCells.push({ x: fx, y: fy, z: fz });
              walker.setPosition({ x: fx + 0.5, y: fy + 1, z: fz + 0.5 });
              const base = await live.actions.look({ yaw: 0, pitch: 0 });
              return { ...base, actionType: "pillar_step", status: "completed", summary: `pillared ${request.item} at (${fx},${fy},${fz})` };
            },
          },
        },
        spatial: harness.memory,
        now: () => obsAt,
      });

      const result = await navigation.travelTo({
        delegationId: row.label,
        target: { kind: "feet", position: targetFeet },
        arrival: { kind: "near", radius: 1.5 },
        allowedModes: ["walk", "step", "drop", "jump"],
        editAuthorization: row.editAuthorization,
        budget: { maxDistance: 40, maxWallTimeMs: 60_000 },
      });

      assert.equal(result.status, row.expectedStatus, result.summary);
      assert.equal(pillarCells.length, row.expectedPillars, `pillarCells=${JSON.stringify(pillarCells)}; summary=${result.summary}`);
      assert.equal(live.calls.filter((c) => c.startsWith("mine:")).length, row.expectedMines);
      if ("expectedDetail" in row && row.expectedDetail !== undefined) {
        assert.match(result.summary, row.expectedDetail);
        assert.notEqual(result.stopReason, "solid_terrain_ahead", result.summary);
      }
    });
  }
});
