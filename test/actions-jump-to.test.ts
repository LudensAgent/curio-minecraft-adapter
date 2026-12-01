import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import type { MinecraftJumpToActionRequest } from "../src/actions/types.ts";
import { createMinecraftNavigation } from "../src/navigation/index.ts";
import { block, createActionAdapter, createActionTransport, startActionAdapter } from "./fixtures/action-owner.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import {
  blockStateObservation,
  createNavigationHarness,
  flatWorldObservations,
  NAVIGATION_NOW,
} from "./fixtures/navigation-fixtures.ts";

const start = { x: 0.5, y: 64, z: 0.5 };
const gapTarget = { x: 2.5, y: 64, z: 0.5 };

// Tick the transport independently of the action's 25 ms polling loop.
// Positions and controls are read through the normal SDK-facing bot surface.
async function jumpFixture(
  t: TestContext,
  target: MinecraftJumpToActionRequest["target"],
  { missingLanding = false, onGround = true, stuck = false, crosswind = false } = {}
) {
  const targetX = Math.floor(target.x);
  const columns = [{ x: 0, top: start.y }, ...(missingLanding ? [] : [{ x: targetX, top: target.y }])];
  const blocks = Array.from({ length: 10 }, (_, index) => index + 58).flatMap((y) =>
    Array.from({ length: 7 }, (_, index) => index - 1).map((x) =>
      block(columns.some((column) => column.x === x && column.top - 1 === y) ? "stone" : "air", { x, y, z: 0 })
    )
  );
  const transport = createActionTransport({ position: start, blocks, onGround });
  const adapter = createActionAdapter(transport, { now: () => Date.now() });
  const bot = await startActionAdapter(adapter, transport);
  bot.autoMove = false;
  t.after(() => adapter.shutdown());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });

  let position = { ...start };
  let velocity = { x: 0, y: 0, z: 0 };
  let grounded = onGround;
  let jumped = false;
  bot.entity.velocity = velocity;
  const samples: {
    position: typeof position;
    grounded: boolean;
    forward: boolean;
    back: boolean;
    jump: boolean;
    sneak: boolean;
    tookOff: boolean;
  }[] = [];

  function physicsTick() {
    const { forward, back, jump, sneak } = bot.controls;
    const tookOff = grounded && jump && !stuck;
    samples.push({ position, grounded, forward, back, jump, sneak, tookOff });
    if (stuck) {
      bot.entity.isCollidedHorizontally = true;
      return;
    }
    if (crosswind && tookOff && !jumped) velocity = { ...velocity, z: 0.04 };
    jumped ||= tookOff;
    const yaw = Number(bot.entity.yaw);
    const acceleration = (Number(forward) - Number(back)) * (grounded ? (sneak ? 0.03 : 0.1) : 0.02);
    let vx = velocity.x - Math.sin(yaw) * acceleration;
    const vz = velocity.z - Math.cos(yaw) * acceleration;
    const vy = tookOff ? 0.42 : velocity.y;
    let x = position.x + vx;
    let y = position.y + vy;
    const z = position.z + vz;
    const blocked = target.y > start.y && x + 0.3 > targetX && y < target.y && position.x < targetX;
    if (blocked) {
      x = targetX - 0.3;
      vx = 0;
    }
    // Sneaking clips horizontal movement if the player's hitbox would leave its support.
    if (sneak && grounded && !columns.some((column) =>
      position.y === column.top && x + 0.3 > column.x && x - 0.3 < column.x + 1
    )) {
      x = position.x;
      vx = 0;
    }
    const support = Math.max(...columns.filter((column) =>
      x + 0.3 > column.x && x - 0.3 < column.x + 1 && z > -0.3 && z < 1.3 &&
      position.y >= column.top && y <= column.top
    ).map((column) => column.top));
    // Vanilla reports ground contact only when downward movement is clipped.
    const nextGrounded = vy < 0 && support !== -Infinity;
    if (nextGrounded) y = support;
    const drag = grounded ? 0.546 : 0.91;
    velocity = { x: vx * drag, y: ((nextGrounded ? 0 : vy) - 0.08) * 0.98, z: vz * drag };
    position = { x, y, z };
    grounded = nextGrounded;
    Object.assign(bot.entity, { position, velocity, onGround: grounded, isCollidedHorizontally: blocked });
  }

  const jumpTo = adapter.actions.jumpTo;
  assert.ok(jumpTo);
  return {
    bot,
    samples,
    get position() { return position; },
    async run(request: MinecraftJumpToActionRequest, beforeTick?: () => void) {
      let done = false;
      const pending = jumpTo(request).finally(() => { done = true; });
      for (let poll = 0; poll <= 605 && !done; poll += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (done) break;
        if (poll % 2 === 1) {
          beforeTick?.();
          physicsTick();
        }
        t.mock.timers.tick(25);
      }
      assert.ok(done, "action must finish within its bounded timeout");
      return pending;
    },
  };
}

test("jump_to executes a single grounded takeoff and brakes on the selected landing", async (t) => {
  for (const { label, target, kind, crosswind } of [
    { label: "two-block move across a one-block gap", target: gapTarget, kind: "jump", crosswind: true },
    { label: "one-block narrow bridge", target: { x: 1.5, y: 64, z: 0.5 }, kind: "jump" },
    { label: "one-block step up", target: { x: 1.5, y: 65, z: 0.5 }, kind: "step" },
  ] as const) {
    await t.test(label, async (t) => {
      const fixture = await jumpFixture(t, target, { crosswind });
      const result = await fixture.run({ kind, target });
      const { samples, position, bot } = fixture;
      assert.equal(result.status, "completed", `${result.summary}; final position ${JSON.stringify(position)}`);
      assert.equal(result.actionType, "jump_to");
      assert.deepEqual(
        { x: Math.floor(position.x), y: position.y, z: Math.floor(position.z) },
        { x: Math.floor(target.x), y: target.y, z: 0 }
      );
      const takeoffs = samples.filter((sample) => sample.tookOff);
      assert.equal(takeoffs.length, 1, "jump is pulsed exactly once");
      const takeoff = samples.findIndex((sample) => sample.tookOff);
      if (kind === "jump") {
        assert.ok(samples.slice(0, takeoff).some((sample) => sample.grounded && sample.forward && !sample.jump),
          "forward run-up must precede takeoff");
      }
      assert.ok(samples.slice(takeoff + 1).every((sample) => !sample.jump), "jump must release by the next tick");
      assert.ok(samples.some((sample) => !sample.grounded && !sample.forward), "forward must release before landing");
      assert.ok(samples.some((sample) => sample.grounded && sample.sneak && !sample.forward), "sneak brakes on landing");
      if (crosswind) {
        assert.ok(bot.calls.filter((call) => call.method === "look").length > 1, "correct yaw during lateral drift");
      }
      assert.ok(Object.values(bot.controls).every((held) => !held));
      assert.ok(result.controlState?.releaseConfirmed);
      assert.ok(result.observedEffects.some((effect) => effect.kind === "self.position"));
      assert.ok(result.observedEffects.some((effect) => effect.kind === "self.controls"));
    });
  }
});

test("jump_to releases movement at the fall guard and reports deviation", async (t) => {
  const fixture = await jumpFixture(t, gapTarget, { missingLanding: true });
  const result = await fixture.run({ kind: "jump", target: gapTarget });
  assert.equal(result.status, "partial", result.summary);
  assert.equal(result.stopReason, "deviation");
  assert.ok(fixture.position.y < 62.5, "the bot crossed the fall guard");
  assert.ok(fixture.samples.at(-1)!.position.y >= 62.5, "stop on the first tick below the guard");
  assert.ok(Object.values(fixture.bot.controls).every((held) => !held));
  assert.equal(result.controlState?.releaseConfirmed, true);
});

test("jump_to releases its lease on cancellation during takeoff or landing", async (t) => {
  for (const phase of ["jump", "sneak"] as const) {
    await t.test(phase, async (t) => {
      const fixture = await jumpFixture(t, gapTarget);
      const controller = new AbortController();
      const result = await fixture.run({ kind: "jump", target: gapTarget, signal: controller.signal }, () => {
        if (fixture.bot.controls[phase]) controller.abort();
      });
      assert.ok(controller.signal.aborted);
      assert.equal(result.status, "cancelled", result.summary);
      assert.equal(result.stopReason, "aborted");
      assert.ok(Object.values(fixture.bot.controls).every((held) => !held));
      assert.equal(result.controlState?.releaseConfirmed, true);
    });
  }
});

test("jump_to rejects malformed inputs and an ungrounded or unreadable start", async (t) => {
  const fixture = await jumpFixture(t, gapTarget, { onGround: false });
  const valid = { kind: "jump", target: gapTarget } as const;
  for (const [label, request, expected] of [
    ["non-finite target", { ...valid, target: { ...gapTarget, z: Infinity } }, "invalid_input"],
    ["invalid kind", { ...valid, kind: "fall" } as unknown as MinecraftJumpToActionRequest, "invalid_input"],
    ["invalid timeout", { ...valid, timeoutMs: 15_001 }, "invalid_input"],
    ["ungrounded start", valid, "not_grounded"],
  ] as const) {
    const result = await fixture.run(request);
    assert.equal(result.status, "rejected", label);
    assert.equal(result.stopReason, expected, label);
  }
  fixture.bot.entity.position = undefined;
  const result = await fixture.run(valid);
  assert.equal(result.status, "rejected", result.summary);
  assert.equal(result.stopReason, "position_unreadable");
  assert.ok(!fixture.bot.calls.some((call) => call.method === "setControlState"));
});

test("jump_to releases forward and jump on a grounded stall or timeout", async (t) => {
  for (const [timeoutMs, expected] of [[2_500, "blocked"], [150, "timeout"]] as const) {
    await t.test(expected, async (t) => {
      const fixture = await jumpFixture(t, gapTarget, { stuck: true });
      const result = await fixture.run({ kind: "jump", target: gapTarget, timeoutMs });
      assert.equal(result.stopReason, expected, result.summary);
      assert.notEqual(result.status, "completed");
      assert.ok(Object.values(fixture.bot.controls).every((held) => !held));
      assert.equal(result.controlState?.releaseConfirmed, true);
    });
  }
});

for (const { kind, target } of [
  { kind: "jump", target: gapTarget },
  { kind: "drop", target: { x: 1.5, y: 60, z: 0.5 } },
] as const) {
  test(`travel_to dispatches one ${kind} action and verifies the measured landing`, async (t) => {
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    const solid = (x: number, y: number, z: number) => z === 0 && ((x === 0 && y === 63) || (x === Math.floor(target.x) && y === target.y - 1));
    await harness.observe(flatWorldObservations({
      minX: -2, maxX: 4, minZ: -2, maxZ: 2, floorY: target.y - 1, airTop: 67,
    }).map((observation) => {
      assert.equal(observation.subject.kind, "block");
      const { x, y, z } = observation.subject.position;
      return blockStateObservation({ x, y, z }, solid(x, y, z) ? "stone" : "air");
    }));

    const body = createFakeBody({ position: start, solid });
    const fixtureReceipt = await body.actions.look({ yaw: 0, pitch: 0 });
    let jumpCalls = 0;
    const navigationBody = {
      ...body,
      actions: {
        ...body.actions,
        async jumpTo(request: MinecraftJumpToActionRequest) {
          jumpCalls += 1;
          assert.deepEqual(request.target, target);
          assert.equal(request.kind, kind);
          assert.equal(request.signal?.aborted, false);
          assert.ok(request.timeoutMs !== undefined && request.timeoutMs >= 100 && request.timeoutMs <= 15_000);
          // Reuse the fixture receipt, but let the coordinator observe the landing via a snapshot.
          body.setPosition(target);
          return { ...fixtureReceipt, actionId: "closed-loop-jump", actionType: "jump_to" as const };
        },
      },
    };
    const navigation = createMinecraftNavigation({
      body: navigationBody,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    const result = await navigation.travelTo({
      delegationId: `closed-loop-${kind}`,
      target: { kind: "feet", position: target },
      arrival: { kind: "exact" },
      allowedModes: [kind],
      budget: { maxActions: 1 },
    });

    assert.equal(jumpCalls, 1, result.summary);
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.equal(result.budget.used.actions, 1);
    assert.deepEqual(result.segments[0]?.actionIds, ["closed-loop-jump"]);
    assert.deepEqual(result.segments[0]?.measuredTo, target);
    assert.equal(body.calls.pressKeys, 0);
    assert.equal(body.calls.look, 1, "only the fixture looks to create its receipt");
  });

}

test("drop lands on the selected ledge and releases controls", async (t) => {
  for (const { height, phase } of [
    { height: 1, phase: "completion" },
    { height: 3, phase: "completion" },
    { height: 4, phase: "completion" },
    { height: 4, phase: "back" },
    { height: 4, phase: "sneak" },
  ] as const) {
    await t.test(`${height}-block drop, ${phase}`, async (t) => {
      const target = { x: 1.5, y: start.y - height, z: 0.5 };
      const fixture = await jumpFixture(t, target);
      const controller = new AbortController();
      const result = await fixture.run({ kind: "drop", target, signal: controller.signal }, () => {
        if (phase !== "completion" && fixture.bot.controls[phase]) controller.abort();
      });
      assert.equal(result.status, phase === "completion" ? "completed" : "cancelled",
        `${result.summary}; final position ${JSON.stringify(fixture.position)}`);
      if (phase === "completion") {
        assert.equal(Math.floor(fixture.position.x), 1);
        assert.equal(fixture.position.y, target.y);
        assert.equal(Math.floor(fixture.position.z), 0);
        if (height === 4) assert.ok(fixture.samples.some(({ back, grounded }) => back && !grounded));
      }
      assert.ok(!fixture.bot.calls.some(({ method, args }) =>
        method === "setControlState" && args[0] === "jump" && args[1] === true));
      assert.ok(Object.values(fixture.bot.controls).every((held) => !held));
      assert.equal(result.controlState?.releaseConfirmed, true);
    });
  }
});

test("drop reports deviation when landing on an unexpected intermediate ledge", async (t) => {
  const target = { x: 1.5, y: start.y - 4, z: 0.5 };
  const fixture = await jumpFixture(t, { x: 1.5, y: start.y - 2, z: 0.5 });
  const result = await fixture.run({ kind: "drop", target });
  assert.equal(result.stopReason, "deviation", result.summary);
  assert.ok(Object.values(fixture.bot.controls).every((held) => !held));
  assert.equal(result.controlState?.releaseConfirmed, true);
});

test("travel_to propagates jumpTo stop detail into summary when jumpTo fails", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const target = { x: 1.5, y: start.y - 2, z: 0.5 };
  const solid = (x: number, y: number, z: number) =>
    (x === 0 && y === 63 && z === 0) || (x === 1 && y === 61 && z === 0);
  await harness.observe(flatWorldObservations({
    minX: -1,
    maxX: 3,
    minZ: -1,
    maxZ: 1,
    floorY: 59,
    airTop: 67,
  }).map((observation) => {
    assert.equal(observation.subject.kind, "block");
    const { x, y, z } = observation.subject.position;
    return blockStateObservation({ x, y, z }, solid(x, y, z) ? "stone" : "air");
  }));
  const body = createFakeBody({ position: start, solid });
  const fixtureReceipt = await body.actions.look({ yaw: 0, pitch: 0 });
  const navigation = createMinecraftNavigation({
    body: {
      ...body,
      actions: {
        ...body.actions,
        async jumpTo() {
          return {
            ...fixtureReceipt,
            actionId: "closed-loop-drop-fail",
            actionType: "jump_to" as const,
            status: "failed" as const,
            stopReason: "landing_unconfirmed",
            summary: "jump_to failed (landing_unconfirmed)",
          };
        },
      },
    },
    spatial: harness.memory,
    now: () => NAVIGATION_NOW,
  });
  const result = await navigation.travelTo({
    delegationId: "closed-loop-drop-stop-detail",
    target: { kind: "feet", position: target },
    arrival: { kind: "exact" },
    allowedModes: ["drop"],
    budget: { maxActions: 1 },
  });
  assert.notEqual(result.status, "ARRIVED");
  assert.match(result.summary, /jump_to failed \(landing_unconfirmed\)/);
});
