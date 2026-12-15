import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { classifyRetreatCell, formatRetreatBlockers } from "../src/capabilities/retreat-heading.ts";
import type { MinecraftActionResult } from "../src/actions/types.ts";
import { createCapabilityBody, type CapabilityBody } from "./fixtures/capability-body.ts";

function createCaps(body: CapabilityBody, now?: () => number) {
  return createMinecraftCapabilities({
    body,
    ...(now === undefined ? {} : { now }),
    worldGeneration: "generation-1",
  });
}

test("retreat moves horizontally away from a caller-supplied entity until target distance is measured", async () => {
  let clockMs = 10_000;
  const body = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    entities: [{ id: 42, name: "creeper", type: "hostile", position: { x: 0.5, y: 64, z: 0.5 } }],
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
    press: (_keys, durationMs, state) => {
      clockMs += durationMs;
      const fx = -Math.sin(state.yaw);
      const fz = -Math.cos(state.yaw);
      state.position = {
        x: state.position.x + fx * 4.5,
        y: state.position.y,
        z: state.position.z + fz * 4.5,
      };
    },
  });

  const result = await createCaps(body, () => clockMs).retreat({
    fromEntityId: 42,
    distance: 6,
    maxDurationMs: 4_000,
    sprint: true,
  });

  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.stopReason, null);
  assert.equal(result.fromEntityId, 42);
  assert.ok(result.distanceFromOrigin !== null && result.distanceFromOrigin >= 6);
  assert.ok(result.distanceAchieved !== null && result.distanceAchieved >= 4);
  assert.ok(result.position !== null && result.position.x > 6);
});

test("retreat avoids lava directly behind and angles onto an observed safe heading", async () => {
  let clockMs = 10_000;
  const body = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      // Straight away (+X at x=3, z=0) is lava; angled headings are grass_block.
      if (x === 3 && z === 0 && y === 63) return "lava";
      if (y === 63) return "grass_block";
      return "air";
    },
    press: (_keys, durationMs, state) => {
      clockMs += durationMs;
      const fx = -Math.sin(state.yaw);
      const fz = -Math.cos(state.yaw);
      state.position = {
        x: state.position.x + fx * 5.0,
        y: state.position.y,
        z: state.position.z + fz * 5.0,
      };
    },
  });

  const result = await createCaps(body, () => clockMs).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });

  assert.equal(result.status, "completed", result.summary);
  // Must have angled away from z=0.5 (not walked straight over the lava at x=3,z=0).
  assert.ok(result.position !== null && Math.abs(result.position.z - 0.5) > 1.0);
});

test("retreat rejects missing origin, blocks when surrounded by lava/walls, and respects AbortSignal", async () => {
  const emptyBody = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
  });
  const rejected = await createCaps(emptyBody).retreat({});
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.stopReason, "invalid_input");

  const boxedBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      if (x === 2 && z === 0 && y >= 64) return "air";
      if (y === 63) return "lava";
      return "stone";
    },
  });
  const blocked = await createCaps(boxedBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.stopReason, "retreat_path_blocked");

  const abort = new AbortController();
  abort.abort();
  const openBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
  });
  const cancelled = await createCaps(openBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
    signal: abort.signal,
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.stopReason, "aborted");
});

test("retreat covers already-at-distance, entity-to-fromPosition fallback, missing entity block, and stalled progress", async () => {
  const farBody = createCapabilityBody({
    position: { x: 10.5, y: 64, z: 0.5 },
    entities: [{ id: 42, name: "creeper", type: "hostile", position: { x: 0.5, y: 64, z: 0.5 } }],
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
  });
  const alreadyFar = await createCaps(farBody).retreat({
    fromEntityId: 42,
    distance: 6,
  });
  assert.equal(alreadyFar.status, "completed");
  assert.equal(alreadyFar.distanceAchieved, 0);
  assert.equal(alreadyFar.actions.length, 0);

  const missingOnlyBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
  });
  const missingBlocked = await createCaps(missingOnlyBody).retreat({
    fromEntityId: 999,
    distance: 6,
  });
  assert.equal(missingBlocked.status, "blocked");
  assert.equal(missingBlocked.stopReason, "origin_not_observed");

  let clockMs = 10_000;
  const fallbackBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
    press: (_keys, durationMs, state) => {
      clockMs += durationMs;
      const fx = -Math.sin(state.yaw);
      const fz = -Math.cos(state.yaw);
      state.position = {
        x: state.position.x + fx * 4.5,
        y: state.position.y,
        z: state.position.z + fz * 4.5,
      };
    },
  });
  const fallbackResult = await createCaps(fallbackBody, () => clockMs).retreat({
    fromEntityId: 999,
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(fallbackResult.status, "completed", fallbackResult.summary);
  assert.ok(fallbackResult.diagnostics.includes("entity_not_observed_using_from_position"));

  let stallClock = 10_000;
  const stalledBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
    press: (_keys, durationMs) => {
      stallClock += durationMs;
      // Body does not move (simulates cobweb/knockback stall).
    },
  });
  const stalledResult = await createCaps(stalledBody, () => stallClock).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(stalledResult.status, "partial");
  assert.equal(stalledResult.stopReason, "retreat_stalled");
});

test("retreat covers timeout, burst_budget, offline/unmeasurable snapshots, look/pressKeys failures, scope_changed, step-up, and negative autonomy", async () => {
  // 1. Timeout when clock advances past maxDurationMs during first burst.
  let timeoutClock = 10_000;
  const timeoutBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
    press: (_keys, _durationMs, state) => {
      timeoutClock += 1_200;
      state.position = { x: state.position.x + 1.0, y: 64, z: 0.5 };
    },
  });
  const timedOut = await createCaps(timeoutBody, () => timeoutClock).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 10,
    maxDurationMs: 1_000,
  });
  assert.equal(timedOut.status, "partial");
  assert.equal(timedOut.stopReason, "timeout");
  assert.ok(timedOut.beforeCaptureId !== null && timedOut.afterCaptureId !== null);
  assert.ok(timedOut.actions.every((a) => a.actionType === "look" || a.actionType === "press_keys"));

  // 2. Burst budget exhaustion when moving slowly without stalling.
  let burstClock = 10_000;
  const slowBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
    press: (_keys, _durationMs, state) => {
      burstClock += 200;
      state.position = { x: state.position.x + 0.5, y: 64, z: 0.5 };
    },
  });
  const burstExhausted = await createCaps(slowBody, () => burstClock).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 14,
    maxDurationMs: 10_000,
  });
  assert.equal(burstExhausted.status, "partial");
  assert.equal(burstExhausted.stopReason, "burst_budget");
  assert.ok(burstExhausted.actions.every((a) => a.actionType === "look" || a.actionType === "press_keys"));

  // 3. Unmeasurable initial position blocks cleanly.
  const unknownStartBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    positionUnknown: true,
  });
  const blockedUnknownStart = await createCaps(unknownStartBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(blockedUnknownStart.status, "blocked");
  assert.equal(blockedUnknownStart.stopReason, "self_position_unknown");

  // 4. Unmeasurable post-burst snapshot returns unknown with null position (never fabricates stale position).
  const unknownAfterBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
    positionUnknownAt: 2,
  });
  const unknownAfter = await createCaps(unknownAfterBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(unknownAfter.status, "unknown");
  assert.equal(unknownAfter.stopReason, "self_position_unknown");
  assert.equal(unknownAfter.position, null);
  assert.equal(unknownAfter.distanceAchieved, null);

  // 5. look unknown & pressKeys unknown / cancelled / rejected paths.
  const lookUnknownBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
    lookOutcome: "unknown",
  });
  const lookUnknown = await createCaps(lookUnknownBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(lookUnknown.status, "unknown");

  const pressCancelledBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
    pressOutcome: "cancelled",
  });
  const pressCancelled = await createCaps(pressCancelledBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(pressCancelled.status, "cancelled");

  const pressUnknownBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
    pressOutcome: "unknown",
  });
  const pressUnknown = await createCaps(pressUnknownBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(pressUnknown.status, "unknown");

  const pressRejectedBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
  });
  const origPressKeys = pressRejectedBody.actions.pressKeys;
  pressRejectedBody.actions.pressKeys = async (req) => ({
    ...(await origPressKeys(req)),
    status: "rejected",
    stopReason: "busy",
  });
  const pressRejected = await createCaps(pressRejectedBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(pressRejected.status, "blocked");
  assert.equal(pressRejected.stopReason, "busy");

  // 6. Scope change after look returns unknown / scope_changed.
  const scopeChangeBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
    afterLook: (state) => {
      state.dimension = "the_nether";
    },
  });
  const scopeChanged = await createCaps(scopeChangeBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(scopeChanged.status, "unknown");
  assert.equal(scopeChanged.stopReason, "scope_changed");

  // 7. 1-block step-up sets jump=true when straight walk is blocked by a single step.
  let jumped = false;
  const stepUpBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      if (y === 63) return "grass_block";
      // Ring of 1-block-tall steps around (2,64,0) with open air above.
      if (y === 64 && !(x === 2 && z === 0)) return "stone";
      return "air";
    },
    press: (keys, _durationMs, state) => {
      if (keys.jump) jumped = true;
      state.position = { x: state.position.x + 5.0, y: 65, z: 0.5 };
    },
  });
  const stepped = await createCaps(stepUpBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(stepped.status, "completed", stepped.summary);
  assert.equal(jumped, true);
});

test("retreat prefers dry 1-block step-up over water, looks ahead to a 2-block step, jumps in water, and steers around a stall", async () => {
  // 1. Straight away (+X) is water, angled (+35°/+70°) is a dry 1-block step-up: must jump up dry ledge instead of plunging into water.
  let choseWater = false;
  let stepUpJumped = false;
  const dryOverWaterBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      if (x === 3 && z === 0 && y === 63) return "water";
      if (y === 63) return "grass_block";
      // Dry 1-block step-up at surrounding non-water cells.
      if (y === 64 && !(x === 2 && z === 0) && !(x === 3 && z === 0)) return "stone";
      return "air";
    },
    press: (keys, _durationMs, state) => {
      const fx = -Math.sin(state.yaw);
      const fz = -Math.cos(state.yaw);
      if (Math.abs(fz) < 0.15 && fx > 0.8) choseWater = true;
      if (keys.jump) stepUpJumped = true;
      state.position = {
        x: state.position.x + fx * 5.0,
        y: state.position.y + 1,
        z: state.position.z + fz * 5.0,
      };
    },
  });
  const dryOverWater = await createCaps(dryOverWaterBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(dryOverWater.status, "completed", dryOverWater.summary);
  assert.equal(choseWater, false, "retreat must prefer dry 1-block step-up over stepping into water");
  assert.equal(stepUpJumped, true);

  // 2. Flat at +1 block, 1-block step at +2 blocks along straight-away heading triggers look-ahead jump.
  let lookAheadJumped = false;
  const lookAheadBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      if (y === 63) return "grass_block";
      if (x === 4 && z === 0 && y === 64) return "stone";
      return "air";
    },
    press: (keys, _durationMs, state) => {
      if (keys.jump) lookAheadJumped = true;
      state.position = { x: state.position.x + 5.0, y: 65, z: 0.5 };
    },
  });
  const lookAhead = await createCaps(lookAheadBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(lookAhead.status, "completed", lookAhead.summary);
  assert.equal(lookAheadJumped, true, "2-block look-ahead must enable jump for upcoming 1-block step");

  // 3. When only water is available (or already in water), retreat includes jump=true to stay afloat.
  let waterJumped = false;
  const waterOnlyBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (_x, y, _z) => (y === 63 ? "water" : "air"),
    press: (keys, _durationMs, state) => {
      if (keys.jump) waterJumped = true;
      state.position = { x: state.position.x + 5.0, y: 64, z: 0.5 };
    },
  });
  const waterRetreat = await createCaps(waterOnlyBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(waterRetreat.status, "completed", waterRetreat.summary);
  assert.equal(waterJumped, true, "water fallback must hold jump to avoid sinking");

  // 4. After a single stalled burst, retry burst angles away from the stalled yaw and holds jump=true.
  const yaws: number[] = [];
  const jumps: boolean[] = [];
  let burstIdx = 0;
  const unstickBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
    press: (keys, _durationMs, state) => {
      yaws.push(state.yaw);
      jumps.push(keys.jump === true);
      burstIdx += 1;
      if (burstIdx === 1) {
        // First burst clips a corner and stalls.
        return;
      }
      const fx = -Math.sin(state.yaw);
      const fz = -Math.cos(state.yaw);
      state.position = {
        x: state.position.x + fx * 5.0,
        y: state.position.y,
        z: state.position.z + fz * 5.0,
      };
    },
  });
  const unstuck = await createCaps(unstickBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(unstuck.status, "completed", unstuck.summary);
  assert.equal(yaws.length, 2);
  assert.ok(
    Math.abs(yaws[1]! - yaws[0]!) > 0.3,
    "retry burst after a stall must steer away from the stalled heading"
  );
  assert.equal(jumps[1], true, "retry burst after a stall must enable jump");
});

test("retreat avoids 2-block-ahead lava/cliffs, uses cautious bursts when boxed by far hazards, and finishes multi-burst 16-block retreats without premature burst_budget", async () => {
  // 1. Lava 2 blocks ahead (+X at x=4, z=0) while +1 block (x=3) is dry: must angle away.
  let lavaClock = 10_000;
  const farLavaBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      if (x === 4 && z === 0 && y === 63) return "lava";
      if (y === 63) return "grass_block";
      return "air";
    },
    press: (_keys, durationMs, state) => {
      assert.ok(durationMs <= 450, `sprint burst ${durationMs}ms must be <= 450ms`);
      lavaClock += durationMs;
      const fx = -Math.sin(state.yaw);
      const fz = -Math.cos(state.yaw);
      state.position = {
        x: state.position.x + fx * 2.2,
        y: state.position.y,
        z: state.position.z + fz * 2.2,
      };
    },
  });
  const farLava = await createCaps(farLavaBody, () => lavaClock).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(farLava.status, "completed", farLava.summary);
  assert.ok(
    farLava.position !== null && Math.abs(farLava.position.z - 0.5) > 0.8,
    "retreat must angle away from lava 2 blocks ahead"
  );

  // 2. Deep cliff (2+ block drop) 2 blocks ahead (+X at x=4, z=0): must angle away.
  let cliffClock = 10_000;
  const farCliffBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      if (x === 4 && z === 0) return "air";
      if (y === 63) return "grass_block";
      return "air";
    },
    press: (_keys, durationMs, state) => {
      cliffClock += durationMs;
      const fx = -Math.sin(state.yaw);
      const fz = -Math.cos(state.yaw);
      state.position = {
        x: state.position.x + fx * 2.2,
        y: state.position.y,
        z: state.position.z + fz * 2.2,
      };
    },
  });
  const farCliff = await createCaps(farCliffBody, () => cliffClock).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(farCliff.status, "completed", farCliff.summary);
  assert.ok(
    farCliff.position !== null && Math.abs(farCliff.position.z - 0.5) > 0.8,
    "retreat must angle away from a 2+ block cliff 2 blocks ahead"
  );

  // 3. Ring of lava 2 blocks away on every heading: falls back to cautious 200ms burst.
  const cautiousDurations: number[] = [];
  let cautiousClock = 10_000;
  const ringLavaBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      const dist = Math.hypot(x - 2, z - 0);
      if (y === 63 && dist >= 1.8 && dist <= 2.6) return "lava";
      if (y === 63) return "grass_block";
      return "air";
    },
    press: (_keys, durationMs, state) => {
      cautiousDurations.push(durationMs);
      cautiousClock += durationMs;
      state.position = { x: state.position.x + 4.5, y: 64, z: 0.5 };
    },
  });
  const cautiousRes = await createCaps(ringLavaBody, () => cautiousClock).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(cautiousRes.status, "completed", cautiousRes.summary);
  assert.equal(cautiousDurations[0], 200, "boxed-by-far-lava heading must cap burst to 200ms");

  // 4. 16-block retreat over rough terrain requiring 8 bursts completes without hitting burst_budget.
  let multiClock = 10_000;
  let multiBursts = 0;
  const multiBurstBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
    press: (_keys, durationMs, state) => {
      multiBursts += 1;
      multiClock += durationMs;
      const fx = -Math.sin(state.yaw);
      const fz = -Math.cos(state.yaw);
      state.position = {
        x: state.position.x + fx * 1.8,
        y: state.position.y,
        z: state.position.z + fz * 1.8,
      };
    },
  });
  const multiRes = await createCaps(multiBurstBody, () => multiClock).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 16,
    maxDurationMs: 12_000,
    sprint: true,
  });
  assert.equal(multiRes.status, "completed", multiRes.summary);
  assert.ok(multiBursts >= 8, `expected >= 8 bursts for 16-block retreat, got ${multiBursts}`);
});

test("retreat falls back to zero-fall-damage 2-3 block drops when perched and refuses damaging drops or lava", async (t) => {
  const cases = [
    {
      label: "3-block pillar over flat grass retreats cautiously without jump or sprint on ledge exit",
      startY: 81,
      groundY: 77,
      groundBlock: "grass_block",
      farLava: false,
      flatBridgeEast: false,
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
      expectNoJumpSprintOnFirstBurst: true,
      expectFirstBurstMs: 200,
    },
    {
      label: "2-block perch over flat grass retreats cautiously without jump or sprint on ledge exit",
      startY: 80,
      groundY: 77,
      groundBlock: "grass_block",
      farLava: false,
      flatBridgeEast: false,
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
      expectNoJumpSprintOnFirstBurst: true,
      expectFirstBurstMs: 200,
    },
    {
      label: "3-block pillar over non-lava water retreats off the pillar",
      startY: 81,
      groundY: 77,
      groundBlock: "water",
      farLava: false,
      flatBridgeEast: false,
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
      expectNoJumpSprintOnFirstBurst: true,
      expectFirstBurstMs: 200,
    },
    {
      label: "negative safety: 4-block damaging drop refuses retreat_path_blocked",
      startY: 82,
      groundY: 77,
      groundBlock: "grass_block",
      farLava: false,
      flatBridgeEast: false,
      expectStatus: "blocked" as const,
      expectStopReason: "retreat_path_blocked",
      expectNoJumpSprintOnFirstBurst: false,
      expectFirstBurstMs: null,
    },
    {
      label: "negative safety: 3-block drop onto lava refuses retreat_path_blocked",
      startY: 81,
      groundY: 77,
      groundBlock: "lava",
      farLava: false,
      flatBridgeEast: false,
      expectStatus: "blocked" as const,
      expectStopReason: "retreat_path_blocked",
      expectNoJumpSprintOnFirstBurst: false,
      expectFirstBurstMs: null,
    },
    {
      label: "negative safety: 3-block drop with lava 1 block beyond landing refuses retreat_path_blocked",
      startY: 81,
      groundY: 77,
      groundBlock: "grass_block",
      farLava: true,
      flatBridgeEast: false,
      expectStatus: "blocked" as const,
      expectStopReason: "retreat_path_blocked",
      expectNoJumpSprintOnFirstBurst: false,
      expectFirstBurstMs: null,
    },
    {
      label: "priority: 0-block flat bridge beats 3-block safe drop and keeps sprint enabled",
      startY: 81,
      groundY: 77,
      groundBlock: "grass_block",
      farLava: false,
      flatBridgeEast: true,
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
      expectNoJumpSprintOnFirstBurst: false,
      expectFirstBurstMs: null,
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async () => {
      let clockMs = 10_000;
      const bursts: Array<{ keys: Record<string, boolean | undefined>; durationMs: number }> = [];
      const body = createCapabilityBody({
        position: { x: 164.5, y: row.startY, z: 45.5 },
        entities: [{ id: 54373, name: "creeper", type: "hostile", position: { x: 164.5, y: row.groundY + 1, z: 46.4 } }],
        blockAt: (x, y, z) => {
          if (x === 164 && z === 45 && y >= row.groundY + 1 && y < row.startY) return "cobblestone";
          if (row.flatBridgeEast && z === 45 && x >= 165 && y === row.startY - 1) return "cobblestone";
          if (y === row.groundY) {
            if (row.farLava && Math.hypot(x - 164, z - 45) >= 1.8) return "lava";
            return row.groundBlock;
          }
          return "air";
        },
        press: (keys, durationMs, state) => {
          bursts.push({ keys: { ...keys }, durationMs });
          clockMs += durationMs;
          const fx = -Math.sin(state.yaw);
          const fz = -Math.cos(state.yaw);
          const nextY = row.flatBridgeEast ? row.startY : row.groundY + 1;
          const stepDist = bursts.length === 1 && !row.flatBridgeEast ? 1.5 : 5.5;
          state.position = {
            x: state.position.x + fx * stepDist,
            y: nextY,
            z: state.position.z + fz * stepDist,
          };
        },
      });
      const result = await createCaps(body, () => clockMs).retreat({
        fromEntityId: 54373,
        distance: 8,
        maxDurationMs: 6_000,
        sprint: true,
      });
      assert.equal(result.status, row.expectStatus, result.summary);
      assert.equal(result.stopReason, row.expectStopReason, result.summary);
      if (row.expectNoJumpSprintOnFirstBurst) {
        assert.ok(bursts.length >= 2, "expected ledge-exit burst followed by ground sprint burst");
        assert.equal(bursts[0]!.keys.jump, undefined, "ledge exit must not jump on a 2-3 block drop");
        assert.equal(bursts[0]!.keys.sprint, undefined, "ledge exit must not sprint off a 2-3 block drop");
        assert.equal(bursts[0]!.durationMs, row.expectFirstBurstMs);
        assert.equal(bursts[1]!.keys.sprint, true, "ground burst after landing resumes sprint");
      } else if (row.flatBridgeEast) {
        assert.ok(bursts.length >= 1);
        assert.equal(bursts[0]!.keys.sprint, true, "flat bridge heading keeps sprint enabled");
        assert.equal(result.position?.y, row.startY, "flat bridge heading avoids dropping off the pillar");
      } else {
        assert.equal(bursts.length, 0, "blocked retreat must not dispatch movement");
      }
    });
  }
});

test("retreat collision-shape classifier distinguishes foliage, carpets, open doors/gates, tall barriers, fluids, and hazards", () => {
  const mkFact = (
    block: string | null,
    properties: Readonly<Record<string, unknown>> | null = null,
    status: "observed" | "not_loaded" = "observed"
  ) => ({
    position: { x: 0, y: 64, z: 0 },
    status,
    block,
    stateId: null,
    properties,
    origin: "local_sensor" as const,
    method: "bot.blockAt" as const,
    observedAt: 1,
  });

  const cases: ReadonlyArray<readonly [string, ReturnType<typeof mkFact>, string]> = [
    ["unloaded cell is unknown", mkFact(null, null, "not_loaded"), "unknown"],
    ["lava", mkFact("lava"), "lava"],
    ["flowing_lava", mkFact("flowing_lava"), "lava"],
    ["water", mkFact("water"), "water"],
    ["flowing_water", mkFact("flowing_water"), "water"],
    ["waterlogged slab is water", mkFact("oak_slab", { waterlogged: "true" }), "water"],
    ["fire is hazard_passable", mkFact("fire"), "hazard_passable"],
    ["soul_fire is hazard_passable", mkFact("soul_fire"), "hazard_passable"],
    ["sweet_berry_bush is hazard_passable", mkFact("sweet_berry_bush"), "hazard_passable"],
    ["magma_block is hazard_support", mkFact("magma_block"), "hazard_support"],
    ["campfire is hazard_support", mkFact("campfire"), "hazard_support"],
    ["crimson_roots is passable", mkFact("crimson_roots"), "passable"],
    ["warped_roots is passable", mkFact("warped_roots"), "passable"],
    ["nether_sprouts is passable", mkFact("nether_sprouts"), "passable"],
    ["crimson_fungus is passable", mkFact("crimson_fungus"), "passable"],
    ["nether_wart is passable", mkFact("nether_wart"), "passable"],
    ["soul_torch is passable", mkFact("soul_torch"), "passable"],
    ["stone_pressure_plate is passable", mkFact("stone_pressure_plate"), "passable"],
    ["oak_button is passable", mkFact("oak_button"), "passable"],
    ["open oak_door is passable", mkFact("oak_door", { open: "true" }), "passable"],
    ["open oak_fence_gate is passable", mkFact("oak_fence_gate", { open: "true" }), "passable"],
    ["closed oak_fence_gate is tall_barrier", mkFact("oak_fence_gate", { open: "false" }), "tall_barrier"],
    ["nether_brick_fence is tall_barrier", mkFact("nether_brick_fence"), "tall_barrier"],
    ["cobblestone_wall is tall_barrier", mkFact("cobblestone_wall"), "tall_barrier"],
    ["red_carpet is thin_auto_step", mkFact("red_carpet"), "thin_auto_step"],
    ["bottom oak_slab is auto_step", mkFact("oak_slab", { type: "bottom" }), "auto_step"],
    ["stone is solid", mkFact("stone"), "solid"],
    ["minecraft:netherrack prefix strips cleanly", mkFact("minecraft:netherrack"), "solid"],
  ];

  for (const [label, fact, expected] of cases) {
    assert.equal(classifyRetreatCell(fact), expected, label);
  }

  assert.equal(
    formatRetreatBlockers({ walls: 2, tallBarriers: 3, lava: 1, cliffs: 0, hazards: 0, unknown: 0 }),
    "1 lava, 3 tall_barrier, 2 wall"
  );
  assert.equal(
    formatRetreatBlockers({ walls: 0, tallBarriers: 0, lava: 0, cliffs: 0, hazards: 0, unknown: 0 }),
    "none"
  );
});

test("retreat handles fences, nether foliage, flowing lava, emergency fire escape, corner escape, and 2-ahead dead ends", async () => {
  // 1. Straight away (+X) is nether_brick_fence (1.5 blocks tall): must NOT treat as 1-block stepUp, angles around instead.
  let jumpedIntoFence = false;
  const fenceBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      if (y === 63) return "nether_bricks";
      if (x === 3 && z === 0 && y === 64) return "nether_brick_fence";
      return "air";
    },
    press: (keys, _durationMs, state) => {
      const fx = -Math.sin(state.yaw);
      const fz = -Math.cos(state.yaw);
      if (fx > 0.85 && Math.abs(fz) < 0.2 && keys.jump) jumpedIntoFence = true;
      state.position = { x: state.position.x + fx * 5.0, y: 64, z: state.position.z + fz * 5.0 };
    },
  });
  const fenceRes = await createCaps(fenceBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(fenceRes.status, "completed", fenceRes.summary);
  assert.equal(jumpedIntoFence, false, "must never try to step-up onto a 1.5-block nether_brick_fence");
  assert.ok(fenceRes.position !== null && Math.abs(fenceRes.position.z - 0.5) > 1.0);

  // 2. Surrounded entirely by nether_brick_fence reports tall_barrier in blocker summary.
  const fencedBoxBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      if (y === 63) return "nether_bricks";
      if (y === 64 && !(x === 2 && z === 0)) return "nether_brick_fence";
      return "air";
    },
  });
  const fencedBox = await createCaps(fencedBoxBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(fencedBox.status, "blocked");
  assert.equal(fencedBox.stopReason, "retreat_path_blocked");
  assert.match(fencedBox.summary, /tall_barrier/);

  // 3. Nether foliage (crimson_roots + red_carpet) straight ahead is walked through cleanly without jump.
  let foliageJumped = false;
  const foliageBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      if (y === 63) return "crimson_nylium";
      if (x === 3 && z === 0 && y === 64) return "crimson_roots";
      if (x === 4 && z === 0 && y === 64) return "red_carpet";
      return "air";
    },
    press: (keys, _durationMs, state) => {
      if (keys.jump) foliageJumped = true;
      state.position = { x: state.position.x + 5.0, y: 64, z: 0.5 };
    },
  });
  const foliageRes = await createCaps(foliageBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(foliageRes.status, "completed", foliageRes.summary);
  assert.equal(foliageJumped, false);

  // 4. flowing_lava is treated identically to lava (strictly avoided / blocked).
  const flowingLavaBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      if (x === 2 && z === 0 && y === 63) return "netherrack";
      if (y === 63) return "flowing_lava";
      return "air";
    },
  });
  const flowingLavaRes = await createCaps(flowingLavaBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(flowingLavaRes.status, "blocked");
  assert.equal(flowingLavaRes.stopReason, "retreat_path_blocked");
  assert.match(flowingLavaRes.summary, /lava/);

  // 5. Fire ring on all sides triggers cautious emergency escape (200ms, no sprint) instead of paralysis.
  const fireDurations: number[] = [];
  const fireSprints: boolean[] = [];
  const fireRingBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      if (y === 63) return "netherrack";
      if (y === 64 && !(x === 2 && z === 0)) return "fire";
      return "air";
    },
    press: (keys, durationMs, state) => {
      fireDurations.push(durationMs);
      fireSprints.push(keys.sprint === true);
      state.position = { x: state.position.x + 5.0, y: 64, z: 0.5 };
    },
  });
  const fireRingRes = await createCaps(fireRingBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
    sprint: true,
  });
  assert.equal(fireRingRes.status, "completed", fireRingRes.summary);
  assert.equal(fireDurations[0], 200, "emergency fire escape must use cautious 200ms burst");
  assert.equal(fireSprints[0], false, "emergency fire escape must suppress sprint");

  // 6. Corner escape (+-145 deg) activates when all 0..+-110 deg headings are walled in.
  const cornerBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      if (y === 63) return "stone";
      // Wall off every cell with x >= 2 except self (2,0); only x === 1 (behind/corner) is open.
      if (y >= 64 && y <= 65 && x >= 2 && !(x === 2 && z === 0)) return "stone";
      return "air";
    },
    press: (_keys, _durationMs, state) => {
      const fx = -Math.sin(state.yaw);
      const fz = -Math.cos(state.yaw);
      state.position = { x: state.position.x + fx * 2.0, y: 64, z: state.position.z + fz * 6.0 };
    },
  });
  const cornerRes = await createCaps(cornerBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(cornerRes.status, "completed", cornerRes.summary);
});

test("retreat enforces player_dead pre-check, distinguishes origin_entity_gone vs occluded origin_not_observed, supports distance up to 24, and guards <50ms timeout, oscillation stall, and pursuit telemetry", async () => {
  // 1. Dead player rejects with player_dead BEFORE origin lookup.
  const deadBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    alive: false,
    health: 0,
  });
  const deadRes = await createCaps(deadBody).retreat({
    fromEntityId: 999,
    distance: 6,
  });
  assert.equal(deadRes.status, "rejected");
  assert.equal(deadRes.stopReason, "player_dead");

  // 2. checkedEntityTracked === false -> origin_entity_gone; checkedEntityTracked === true -> origin_not_observed with fallback hint.
  for (const [label, tracked, expectedReason, expectedPattern] of [
    ["absent from world table", false, "origin_entity_gone", /no longer present/],
    ["tracked but occluded", true, "origin_not_observed", /occluded.*fromPosition/],
  ] as const) {
    const baseBody = createCapabilityBody({
      position: { x: 2.5, y: 64, z: 0.5 },
      blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
    });
    const origSnap = baseBody.captureSnapshot.bind(baseBody);
    baseBody.captureSnapshot = (opts) => ({
      ...origSnap(opts),
      checkedEntityTracked: tracked,
    });
    const res = await createCaps(baseBody).retreat({ fromEntityId: 777, distance: 6 });
    assert.equal(res.status, "blocked", label);
    assert.equal(res.stopReason, expectedReason, label);
    assert.match(res.summary, expectedPattern, label);
  }

  // 3. Distance up to 24 succeeds; 25 is rejected.
  const farDistBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
    press: (_keys, _durationMs, state) => {
      state.position = { x: state.position.x + 25.0, y: 64, z: 0.5 };
    },
  });
  const ok24 = await createCaps(farDistBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 24,
  });
  assert.equal(ok24.status, "completed", ok24.summary);
  const bad25 = await createCaps(farDistBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 25,
  });
  assert.equal(bad25.status, "rejected");
  assert.equal(bad25.stopReason, "invalid_input");

  // 4. Remaining time in 1..49ms exits gracefully as timeout without calling pressKeys(<50ms).
  let remClock = 10_000;
  let minPressMs = Infinity;
  const remBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
    press: (_keys, durationMs, state) => {
      minPressMs = Math.min(minPressMs, durationMs);
      remClock += 470; // Leaves 30ms of 500ms budget!
      state.position = { x: state.position.x + 1.0, y: 64, z: 0.5 };
    },
  });
  const remRes = await createCaps(remBody, () => remClock).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 10,
    maxDurationMs: 500,
  });
  assert.equal(remRes.status, "partial");
  assert.equal(remRes.stopReason, "timeout");
  assert.ok(minPressMs >= 50, `pressKeys must never receive < 50ms, got ${minPressMs}`);

  // 5. Wall-rubbing oscillation (+0.20 / -0.20) triggers rolling-window stall instead of burning full budget.
  let oscStep = 0;
  const oscBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
    press: (_keys, _durationMs, state) => {
      oscStep += 1;
      state.position = {
        x: oscStep % 2 === 1 ? 2.7 : 2.5,
        y: 64,
        z: 0.5,
      };
    },
  });
  const oscRes = await createCaps(oscBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 10,
    maxDurationMs: 8_000,
  });
  assert.equal(oscRes.status, "partial");
  assert.equal(oscRes.stopReason, "retreat_stalled");
  assert.ok(oscStep <= 8, `expected rolling oscillation stall within 8 bursts, ran ${oscStep}`);

  // 6. Pursuing origin entity reports pursuit telemetry on timeout.
  let pursueClock = 10_000;
  let pursuerX = 0.5;
  const pursueBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    entities: [{ id: 88, name: "piglin", type: "hostile", position: { x: 0.5, y: 64, z: 0.5 } }],
    blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
    press: (_keys, durationMs, state) => {
      pursueClock += durationMs;
      state.position = { x: state.position.x + 1.5, y: 64, z: 0.5 };
      pursuerX += 1.4;
      pursueBody.setEntityPosition(88, { x: pursuerX, y: 64, z: 0.5 });
    },
  });
  const pursueRes = await createCaps(pursueBody, () => pursueClock).retreat({
    fromEntityId: 88,
    distance: 10,
    maxDurationMs: 1_000,
  });
  assert.equal(pursueRes.status, "partial");
  assert.equal(pursueRes.stopReason, "timeout");
  assert.match(pursueRes.summary, /pursuing/);

  // 7. 2-block-ahead dead-end wall ranks below an open 2-ahead corridor, and magma_block is avoided unless boxed.
  const deadEndBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      if (y === 63) return "stone";
      if (x === 4 && z === 0 && (y === 64 || y === 65)) return "stone";
      return "air";
    },
    press: (_keys, _durationMs, state) => {
      const fx = -Math.sin(state.yaw);
      const fz = -Math.cos(state.yaw);
      state.position = { x: state.position.x + fx * 5.0, y: 64, z: state.position.z + fz * 5.0 };
    },
  });
  const deadEndRes = await createCaps(deadEndBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(deadEndRes.status, "completed", deadEndRes.summary);
  assert.ok(deadEndRes.position !== null && Math.abs(deadEndRes.position.z - 0.5) > 0.8, "must prefer open 2-ahead corridor over 2-ahead dead-end wall");

  const magmaRingBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      if (x === 2 && z === 0 && y === 63) return "netherrack";
      if (y === 63) return "magma_block";
      return "air";
    },
    press: (_keys, _durationMs, state) => {
      state.position = { x: state.position.x + 5.0, y: 64, z: 0.5 };
    },
  });
  const magmaRingRes = await createCaps(magmaRingBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(magmaRingRes.status, "completed", magmaRingRes.summary);

  const unloadedBody = createCapabilityBody({
    position: { x: 2.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => (x === 2 && z === 0 && y === 63 ? "stone" : null),
  });
  const unloadedRes = await createCaps(unloadedBody).retreat({
    fromPosition: { x: 0.5, y: 64, z: 0.5 },
    distance: 6,
  });
  assert.equal(unloadedRes.status, "blocked");
  assert.match(unloadedRes.summary, /unknown/);
});

test("retreat delegates to retreatStride when supported by the action port and maps every outcome", async (t) => {
  const mkStrideResult = (
    overrides: Partial<MinecraftActionResult>
  ): MinecraftActionResult => ({
    actionId: "act-stride-1",
    actionType: "retreat_stride",
    status: "completed",
    sdkOutcome: "returned",
    observedOutcome: "confirmed",
    stopReason: null,
    startedAt: 100,
    returnedAt: 200,
    scope: {
      worldIdentity: "ludens:world",
      worldGeneration: "generation-1",
      dimension: "overworld",
      sourceEpoch: 3,
      environmentRevision: "rev-1",
      ownerId: "owner-1",
    },
    beforeCaptureId: "cap-1",
    afterCaptureId: "cap-2",
    target: null,
    inputs: {},
    expectedEffects: [],
    observedEffects: [
      {
        kind: "retreat.origin",
        target: "42",
        observed: {
          initial: { x: 0.5, y: 64, z: 0.5 },
          final: { x: 2.5, y: 64, z: 0.5 },
          originMoved: 2.0,
        },
        source: "readback",
        observedAt: 200,
      },
    ],
    effectsKnown: true,
    attribution: "exact_target_effect",
    evidenceRefs: [],
    eventRefs: [],
    controlState: null,
    summary: "retreated 8.0 blocks (now 8.0 blocks from origin)",
    ...overrides,
  });

  const cases = [
    {
      label: "completed stride moves body to target distance",
      stride: mkStrideResult({ status: "completed", stopReason: null }),
      endX: 10.5,
      expectStatus: "completed" as const,
      expectStop: null as string | null,
    },
    {
      label: "partial timeout stride preserves summary and tracked origin",
      stride: mkStrideResult({ status: "partial", stopReason: "timeout", summary: "retreat reached time budget" }),
      endX: 5.5,
      expectStatus: "partial" as const,
      expectStop: "timeout",
    },
    {
      label: "failed blocked stride maps to blocked",
      stride: mkStrideResult({ status: "failed", stopReason: "retreat_path_blocked", summary: "blocked" }),
      endX: 2.5,
      expectStatus: "blocked" as const,
      expectStop: "retreat_path_blocked",
    },
    {
      label: "cancelled stride maps to cancelled",
      stride: mkStrideResult({ status: "cancelled", stopReason: "player_dead", summary: "interrupted" }),
      endX: 3.5,
      expectStatus: "cancelled" as const,
      expectStop: "player_dead",
    },
    {
      label: "rejected player_dead stride maps to rejected",
      stride: mkStrideResult({ status: "rejected", stopReason: "player_dead", summary: "dead" }),
      endX: 2.5,
      expectStatus: "rejected" as const,
      expectStop: "player_dead",
    },
    {
      label: "unknown stride maps to unknown with null position",
      stride: mkStrideResult({ status: "unknown", stopReason: "control_release_unconfirmed", effectsKnown: false }),
      endX: 2.5,
      expectStatus: "unknown" as const,
      expectStop: "control_release_unconfirmed",
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async () => {
      const body = createCapabilityBody({
        position: { x: 2.5, y: 64, z: 0.5 },
        entities: [{ id: 42, name: "creeper", type: "hostile", position: { x: 0.5, y: 64, z: 0.5 } }],
        blockAt: (_x, y, _z) => (y === 63 ? "grass_block" : "air"),
      });
      let strideCalled = false;
      (body.actions as { retreatStride?: typeof body.actions.retreatStride }).retreatStride = async () => {
        strideCalled = true;
        body.state.position = { x: row.endX, y: 64, z: 0.5 };
        return row.stride;
      };
      const res = await createCaps(body).retreat({ fromEntityId: 42, distance: 8, maxDurationMs: 4_000 });
      assert.equal(strideCalled, true);
      assert.equal(res.status, row.expectStatus, res.summary);
      assert.equal(res.stopReason, row.expectStop);
      assert.deepEqual(res.actions.map((a) => a.actionType), ["retreat_stride"]);
      if (row.expectStatus !== "unknown") {
        assert.deepEqual(res.fromPosition, { x: 2.5, y: 64, z: 0.5 });
      }
    });
  }
});
