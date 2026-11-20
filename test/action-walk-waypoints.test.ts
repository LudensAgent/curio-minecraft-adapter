import assert from "node:assert/strict";
import test from "node:test";

import {
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

function floor(
  from: { x: number; z: number },
  to: { x: number; z: number },
  y = 63
) {
  const blocks = [];
  for (let x = Math.min(from.x, to.x); x <= Math.max(from.x, to.x); x += 1) {
    for (let z = Math.min(from.z, to.z); z <= Math.max(from.z, to.z); z += 1) {
      blocks.push(block("stone", { x, y, z }));
      blocks.push(block("air", { x, y: y + 1, z }));
    }
  }
  return blocks;
}

function controlCalls(
  bot: Awaited<ReturnType<typeof startActionAdapter>>,
  key: string,
  state: boolean
): number {
  return bot.calls.filter(
    (call) =>
      call.method === "setControlState" &&
      call.args[0] === key &&
      call.args[1] === state
  ).length;
}

function lookYaws(
  bot: Awaited<ReturnType<typeof startActionAdapter>>
): number[] {
  return bot.calls
    .filter((call) => call.method === "look")
    .map((call) => call.args[0] as number);
}

test("walk_waypoints validates bounded input before pressing a key", async () => {
  const valid = [{ x: 0.5, y: 64, z: 1.5 }];
  const cases: readonly [string, Record<string, unknown>][] = [
    ["missing waypoints", {}],
    ["empty waypoints", { waypoints: [] }],
    [
      "too many waypoints",
      {
        waypoints: Array.from({ length: 17 }, (_value, index) => ({
          x: 0.5,
          y: 64,
          z: 0.5 + index,
        })),
      },
    ],
    [
      "non-finite position",
      { waypoints: [{ x: Number.NaN, y: 64, z: 1.5 }] },
    ],
    [
      "height change",
      { waypoints: [{ x: 0.5, y: 65, z: 1.5 }] },
    ],
    [
      "jump between waypoints",
      { waypoints: [{ x: 0.5, y: 64, z: 3.5 }] },
    ],
    [
      "short duration",
      { waypoints: valid, maxDurationMs: 50 },
    ],
    ["bad timeout", { waypoints: valid, timeoutMs: 0 }],
  ];
  for (const [label, request] of cases) {
    const transport = createActionTransport({
      blocks: floor({ x: 0, z: 0 }, { x: 0, z: 4 }),
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.walkWaypoints(request as never);
    assert.equal(result.status, "rejected", label);
    assert.equal(result.stopReason, "invalid_input", label);
    assert.equal(bot.controls.forward, false, label);
    assert.equal(controlCalls(bot, "forward", true), 0, label);
    await adapter.shutdown();
  }
});

test("walk_waypoints refuses an ungrounded or riding body", async () => {
  const feet = [{ x: 0.5, y: 64, z: 1.5 }];
  const ungrounded = createActionTransport({
    onGround: false,
    blocks: floor({ x: 0, z: 0 }, { x: 0, z: 2 }),
  });
  const ungroundedAdapter = createActionAdapter(ungrounded);
  const ungroundedBot = await startActionAdapter(ungroundedAdapter, ungrounded);
  const first = await ungroundedAdapter.actions.walkWaypoints({
    waypoints: feet,
  });
  assert.equal(first.status, "rejected");
  assert.equal(first.stopReason, "not_grounded");
  assert.equal(ungroundedBot.controls.forward, false);
  await ungroundedAdapter.shutdown();

  const riding = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 0, z: 2 }),
  });
  const ridingAdapter = createActionAdapter(riding);
  const ridingBot = await startActionAdapter(ridingAdapter, riding);
  ridingBot.vehicle = {
    id: 9,
    type: "boat",
    name: "boat",
    position: { x: 0.5, y: 64, z: 0.5 },
    isValid: true,
  } as never;
  const second = await ridingAdapter.actions.walkWaypoints({
    waypoints: feet,
  });
  assert.equal(second.status, "rejected");
  assert.equal(second.stopReason, "riding");
  assert.equal(ridingBot.controls.forward, false);
  await ridingAdapter.shutdown();
});

test("walk_waypoints holds forward across successive waypoints", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 0, z: 7 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.2;
  const result = await adapter.actions.walkWaypoints({
    waypoints: [
      { x: 0.5, y: 64, z: 2.5 },
      { x: 0.5, y: 64, z: 4.5 },
    ],
    maxDurationMs: 4000,
  });
  const progress = result.waypointProgress;
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.stopReason, null);
  assert.deepEqual(progress, { reached: 2, total: 2 });
  assert.equal(controlCalls(bot, "forward", true), 1);
  assert.equal(controlCalls(bot, "forward", false), 1);
  assert.equal(bot.controls.forward, false);
  assert.ok(bot.getPosition().z >= 4.4, JSON.stringify(bot.getPosition()));
  const waypointEvidence = result.observedEffects.find(
    (effect) => effect.kind === "self.waypoints"
  )?.observed as readonly { x: number; z: number }[] | undefined;
  assert.equal(waypointEvidence?.length, 2);
  assert.ok(
    waypointEvidence !== null &&
      waypointEvidence !== undefined &&
      waypointEvidence[0]!.z > 1 &&
      waypointEvidence[1]!.z > 4,
    JSON.stringify(waypointEvidence)
  );
  await adapter.shutdown();
});

test("walk_waypoints re-aims at a turn without releasing forward", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 3, z: 3 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.2;
  const result = await adapter.actions.walkWaypoints({
    waypoints: [
      { x: 0.5, y: 64, z: 2.5 },
      { x: 2.5, y: 64, z: 2.5 },
    ],
    maxDurationMs: 4000,
  });
  const progress = result.waypointProgress;
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(progress, { reached: 2, total: 2 });
  assert.equal(controlCalls(bot, "forward", true), 1);
  assert.equal(controlCalls(bot, "forward", false), 1);
  const yaws = lookYaws(bot);
  assert.ok(yaws.length >= 2, JSON.stringify(yaws));
  assert.ok(
    Math.abs(Math.abs(yaws[0]!) - Math.PI) < 0.2,
    `expected the first aim south, got ${JSON.stringify(yaws)}`
  );
  assert.ok(
    Math.abs(yaws[yaws.length - 1]! + Math.PI / 2) < 0.2,
    `expected the final aim east, got ${JSON.stringify(yaws)}`
  );
  await adapter.shutdown();
});

test("walk_waypoints stops at a missing support edge", async () => {
  const transport = createActionTransport({
    blocks: [
      ...floor({ x: 0, z: 0 }, { x: 0, z: 1 }),
      block("air", { x: 0, y: 64, z: 2 }),
      block("air", { x: 0, y: 63, z: 2 }),
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.2;
  const result = await adapter.actions.walkWaypoints({
    waypoints: [
      { x: 0.5, y: 64, z: 1.5 },
      { x: 0.5, y: 64, z: 2.5 },
      { x: 0.5, y: 64, z: 3.5 },
    ],
    maxDurationMs: 2000,
  });
  assert.notEqual(result.status, "completed");
  assert.equal(result.stopReason, "edge");
  assert.deepEqual(result.waypointProgress, { reached: 1, total: 3 });
  assert.equal(bot.controls.forward, false);
  assert.ok(result.observedEffects.some((effect) => effect.kind === "self.position"));
  await adapter.shutdown();
});

test("walk_waypoints stops on hazards, unknown terrain and no progress", async () => {
  const cases: readonly [
    string,
    ReturnType<typeof createActionTransport>,
    readonly { x: number; y: number; z: number }[],
    string,
    string,
    number
  ][] = [
    [
      "preflight hazard",
      createActionTransport({
        blocks: [
          ...floor({ x: 0, z: 0 }, { x: 0, z: 2 }),
          block("lava", { x: 0, y: 64, z: 1 }),
        ],
      }),
      [{ x: 0.5, y: 64, z: 1.5 }],
      "hazard",
      "rejected",
      0,
    ],
    [
      "in-loop hazard",
      createActionTransport({
        blocks: [
          ...floor({ x: 0, z: 0 }, { x: 0, z: 2 }),
          block("lava", { x: 0, y: 64, z: 2 }),
        ],
      }),
      [
        { x: 0.5, y: 64, z: 1.5 },
        { x: 0.5, y: 64, z: 2.5 },
      ],
      "hazard",
      "partial",
      1,
    ],
    [
      "terrain_unknown",
      createActionTransport({
        blocks: floor({ x: 0, z: 0 }, { x: 0, z: 1 }),
      }),
      [
        { x: 0.5, y: 64, z: 1.5 },
        { x: 0.5, y: 64, z: 2.5 },
      ],
      "terrain_unknown",
      "partial",
      1,
    ],
  ];
  for (const [label, transport, waypoints, expected, status, reached] of cases) {
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.moveSpeed = 0.2;
    const result = await adapter.actions.walkWaypoints({
      waypoints,
      maxDurationMs: 1500,
    });
    assert.equal(result.status, status, `${label}: ${result.summary}`);
    assert.equal(result.stopReason, expected, `${label}: ${result.summary}`);
    assert.equal(
      result.waypointProgress?.reached ?? 0,
      reached,
      `${label}: ${result.summary}`
    );
    assert.equal(
      controlCalls(bot, "forward", true),
      status === "rejected" ? 0 : 1,
      label
    );
    assert.equal(bot.controls.forward, false, label);
    await adapter.shutdown();
  }

  const blockedTransport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 0, z: 2 }),
  });
  const blockedAdapter = createActionAdapter(blockedTransport);
  const blockedBot = await startActionAdapter(blockedAdapter, blockedTransport);
  blockedBot.moveSpeed = 0;
  const blocked = await blockedAdapter.actions.walkWaypoints({
    waypoints: [{ x: 0.5, y: 64, z: 1.5 }],
    maxDurationMs: 1500,
  });
  assert.equal(blocked.stopReason, "blocked", blocked.summary);
  assert.equal(blockedBot.controls.forward, false);
  await blockedAdapter.shutdown();
});

test("walk_waypoints stops on lateral drift and unreadable position", async () => {
  const driftTransport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 3, z: 2 }, 63),
  });
  const driftAdapter = createActionAdapter(driftTransport);
  const driftBot = await startActionAdapter(driftAdapter, driftTransport);
  // The body moves perpendicular to the aim.
  driftBot.lookYawOffset = Math.PI / 2;
  driftBot.moveSpeed = 0.1;
  const drift = await driftAdapter.actions.walkWaypoints({
    waypoints: [{ x: 0.5, y: 64, z: 1.5 }],
    maxDurationMs: 1500,
  });
  assert.equal(drift.stopReason, "lateral_deviation", drift.summary);
  assert.equal(driftBot.controls.forward, false);
  await driftAdapter.shutdown();

  const lostTransport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 0, z: 2 }),
  });
  const lostAdapter = createActionAdapter(lostTransport);
  const lostBot = await startActionAdapter(lostAdapter, lostTransport);
  lostBot.moveSpeed = 0.2;
  const timer = setTimeout(() => {
    lostBot.entity.position = null;
  }, 60);
  const lost = await lostAdapter.actions.walkWaypoints({
    waypoints: [{ x: 0.5, y: 64, z: 1.5 }],
    maxDurationMs: 1500,
  });
  clearTimeout(timer);
  assert.equal(lost.stopReason, "position_unreadable", lost.summary);
  assert.equal(lost.effectsKnown, false);
  assert.equal(lostBot.controls.forward, false);
  await lostAdapter.shutdown();
});

test("walk_waypoints reports an unconfirmed landing instead of completing", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 0, z: 2 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.2;
  const airborne = setInterval(() => {
    bot.entity.onGround = false;
  }, 10);
  const result = await adapter.actions.walkWaypoints({
    waypoints: [{ x: 0.5, y: 64, z: 1.5 }],
    maxDurationMs: 1500,
  });
  clearInterval(airborne);
  assert.equal(result.status, "partial", result.summary);
  assert.equal(result.stopReason, "landing_unconfirmed");
  assert.deepEqual(result.waypointProgress, { reached: 1, total: 1 });
  assert.equal(result.observedOutcome, "not_observed");
  assert.equal(result.attribution, "observed_but_unattributed");
  assert.equal(bot.controls.forward, false);
  await adapter.shutdown();
});

test("walk_waypoints cancellation releases control and reports reached", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 0, z: 7 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.1;
  const controller = new AbortController();
  const running = adapter.actions.walkWaypoints({
    waypoints: [
      { x: 0.5, y: 64, z: 1.5 },
      { x: 0.5, y: 64, z: 2.5 },
      { x: 0.5, y: 64, z: 3.5 },
      { x: 0.5, y: 64, z: 4.5 },
    ],
    maxDurationMs: 4000,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 650);
  const result = await running;
  assert.ok(
    result.status === "partial" || result.status === "cancelled",
    result.summary
  );
  assert.equal(result.stopReason, "aborted");
  assert.equal(bot.controls.forward, false);
  assert.equal(result.controlState?.releaseConfirmed, true);
  assert.deepEqual(result.waypointProgress, { reached: 1, total: 4 });
  await adapter.shutdown();
});

test("walk_waypoints reports a time limit with the reached waypoint count", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 0, z: 7 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.02;
  const result = await adapter.actions.walkWaypoints({
    waypoints: [
      { x: 0.5, y: 64, z: 1.5 },
      { x: 0.5, y: 64, z: 3.5 },
    ],
    maxDurationMs: 300,
  });
  const progress = result.waypointProgress;
  assert.equal(result.status, "partial", result.summary);
  assert.equal(result.stopReason, "time_limit");
  assert.deepEqual(progress, { reached: 0, total: 2 });
  assert.equal(bot.controls.forward, false);
  await adapter.shutdown();
});

test("walk_waypoints timeout releases control and keeps measured progress", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 0, z: 7 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.02;
  const result = await adapter.actions.walkWaypoints({
    waypoints: [{ x: 0.5, y: 64, z: 1.5 }],
    maxDurationMs: 4000,
    timeoutMs: 100,
  });
  assert.ok(
    result.status === "partial" || result.status === "cancelled",
    result.summary
  );
  assert.equal(result.stopReason, "timeout");
  assert.equal(bot.controls.forward, false);
  assert.equal(result.controlState?.releaseConfirmed, true);
  assert.deepEqual(result.waypointProgress, { reached: 0, total: 1 });
  await adapter.shutdown();
});

test("walk_waypoints measures post-release slip before completing", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 1, z: 2 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.2;
  bot.landingDrift = { x: 0.4, y: 0, z: 0 };
  const result = await adapter.actions.walkWaypoints({
    waypoints: [{ x: 0.5, y: 64, z: 1.5 }],
    maxDurationMs: 1500,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.ok(
    bot.getPosition().x >= 0.8,
    JSON.stringify(bot.getPosition())
  );
  const observed = result.observedEffects.find(
    (effect) => effect.kind === "self.position"
  )?.observed as { end?: { x: number } } | undefined;
  assert.ok(
    observed?.end !== undefined &&
      Math.abs(observed.end.x - bot.getPosition().x) < 1e-6,
    JSON.stringify(observed)
  );
  await adapter.shutdown();
});

test("walk_waypoints rejects a transport without bounded movement", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 0, z: 2 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  (bot as unknown as { look?: unknown }).look = undefined;
  const result = await adapter.actions.walkWaypoints({
    waypoints: [{ x: 0.5, y: 64, z: 1.5 }],
  });
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "unsupported");
  assert.equal(controlCalls(bot, "forward", true), 0);
  assert.equal(methods(bot).includes("look"), false);
  await adapter.shutdown();
});
