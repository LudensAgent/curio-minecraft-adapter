import assert from "node:assert/strict";
import test from "node:test";

import type { MinecraftActionBotView } from "../src/actions/bot.ts";
import type {
  MinecraftControlKey,
  MinecraftWalkContinuationRequest,
  MinecraftWalkWaypoint,
} from "../src/actions/types.ts";
import {
  MinecraftActionRejection,
  type MinecraftActionExecution,
} from "../src/actions/execution.ts";
import { executeWalkWaypoints } from "../src/actions/primitives.ts";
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
      blocks.push(
        block("stone", { x, y, z }),
        ...[y + 1, y + 2, y + 3].map((airY) => block("air", { x, y: airY, z })),
      );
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

/** Calls the internal rolling variant through the public action port. */
function walkContinuation(
  actions: ReturnType<typeof createActionAdapter>["actions"],
  request: MinecraftWalkContinuationRequest
) {
  return actions.walkWaypoints(request);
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
      "one-block rise with step up disabled",
      { waypoints: [{ x: 0.5, y: 65, z: 1.5 }], allowStepUp: false },
    ],
    [
      "half-block drop with step down disabled",
      { waypoints: [{ x: 0.5, y: 63.5, z: 1.5 }], allowStepDown: false },
    ],
    [
      "waypoint less than 0.01 blocks away",
      { waypoints: [{ x: 0.505, y: 64, z: 0.5 }] },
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
    [
      "non-function window provider",
      { waypoints: valid, nextWindow: 5 as never },
    ],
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

  const knockback = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 0, z: 2 }),
  });
  const knockbackAdapter = createActionAdapter(knockback);
  const knockbackBot = await startActionAdapter(knockbackAdapter, knockback);
  knockbackBot.entity.onGround = false;
  knockbackBot.entity.velocity = { x: 0, y: 0.3, z: 0 };
  setTimeout(() => {
    knockbackBot.entity.onGround = true;
    knockbackBot.entity.velocity = { x: 0, y: 0, z: 0 };
  }, 60);
  const settled = await knockbackAdapter.actions.walkWaypoints({
    waypoints: feet,
  });
  assert.equal(settled.status, "completed");
  await knockbackAdapter.shutdown();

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
  const result = await walkContinuation(adapter.actions, {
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
  assert.equal(controlCalls(bot, "sneak", true), 0, "flat corridor");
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

test("walk_waypoints rolls into a verified next window without releasing", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 0, z: 11 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.2;
  let windows = 0;
  const result = await walkContinuation(adapter.actions, {
    waypoints: [
      { x: 0.5, y: 64, z: 2.5 },
      { x: 0.5, y: 64, z: 4.5 },
    ],
    maxDurationMs: 4_000,
    nextWindow: async () => {
      windows += 1;
      return windows === 1
        ? [
            { x: 0.5, y: 64, z: 6.5 },
            { x: 0.5, y: 64, z: 8.5 },
          ]
        : null;
    },
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.stopReason, null);
  assert.deepEqual(result.waypointProgress, { reached: 4, total: 4 });
  assert.equal(controlCalls(bot, "forward", true), 1);
  assert.equal(controlCalls(bot, "forward", false), 1);
  assert.equal(bot.controls.forward, false);
  assert.ok(bot.getPosition().z >= 8.4, JSON.stringify(bot.getPosition()));
  assert.equal(windows, 2);
  await adapter.shutdown();
});

test("walk_waypoints appends a window prepared during the walk", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 0, z: 7 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.2;
  let windows = 0;
  const result = await walkContinuation(adapter.actions, {
    waypoints: [
      { x: 0.5, y: 64, z: 2.5 },
      { x: 0.5, y: 64, z: 4.5 },
    ],
    maxDurationMs: 4_000,
    nextWindow: async () => {
      windows += 1;
      if (windows > 1) return null;
      await new Promise((resolve) => setTimeout(resolve, 100));
      return [{ x: 0.5, y: 64, z: 6.5 }];
    },
  });
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(result.waypointProgress, { reached: 3, total: 3 });
  assert.equal(controlCalls(bot, "forward", true), 1);
  assert.equal(controlCalls(bot, "forward", false), 1);
  assert.ok(bot.getPosition().z >= 6.4, JSON.stringify(bot.getPosition()));
  await adapter.shutdown();
});

test("walk_waypoints brakes before an unready window using measured or fallback speed", async () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly margin: number;
    readonly prepare: (bot: Awaited<ReturnType<typeof startActionAdapter>>) => void;
  }> = [
    {
      name: "measured speed",
      margin: 0.8,
      prepare: (bot) => {
        bot.entity.velocity = { x: 0, y: 0, z: 0.2 };
      },
    },
    {
      name: "unreadable speed",
      margin: 0.75,
      prepare: (bot) => {
        delete bot.entity.velocity;
      },
    },
  ];
  for (const entry of cases) {
    const transport = createActionTransport({
      blocks: floor({ x: 0, z: 0 }, { x: 0, z: 7 }),
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.moveSpeed = 0.2;
    entry.prepare(bot);
    const result = await walkContinuation(adapter.actions, {
      waypoints: [
        { x: 0.5, y: 64, z: 2.5 },
        { x: 0.5, y: 64, z: 4.5 },
      ],
      maxDurationMs: 4_000,
      nextWindow: () => new Promise(() => {}),
    });
    assert.equal(result.status, "partial", `${entry.name}: ${result.summary}`);
    assert.equal(result.stopReason, "next_window_not_ready", entry.name);
    // The body stops within one 0.2-block poll of the applied margin.
    const shortfall = 4.5 - bot.getPosition().z;
    assert.ok(
      shortfall >= entry.margin - 0.25,
      `${entry.name}: ${JSON.stringify(bot.getPosition())}`
    );
    assert.ok(
      shortfall <= entry.margin + 0.05,
      `${entry.name}: ${JSON.stringify(bot.getPosition())}`
    );
    await adapter.shutdown();
  }
});

test("walk_waypoints stops at the window end when the next window is late", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 0, z: 7 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.2;
  const result = await walkContinuation(adapter.actions, {
    waypoints: [
      { x: 0.5, y: 64, z: 2.5 },
      { x: 0.5, y: 64, z: 4.5 },
    ],
    maxDurationMs: 4_000,
    nextWindow: () => new Promise(() => {}),
  });
  assert.equal(result.status, "partial", result.summary);
  assert.equal(result.stopReason, "next_window_not_ready");
  assert.deepEqual(result.waypointProgress, { reached: 2, total: 2 });
  assert.equal(controlCalls(bot, "forward", true), 1);
  // Input stops before the bounded wait and the lease release stops it again.
  assert.equal(controlCalls(bot, "forward", false), 2);
  assert.equal(bot.controls.forward, false);
  assert.ok(bot.getPosition().z >= 4.4, JSON.stringify(bot.getPosition()));
  await adapter.shutdown();
});

test("walk_waypoints rolls across multiple verified windows in one lease", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 0, z: 17 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.2;
  let windows = 0;
  let nextZ = 4.5;
  const result = await walkContinuation(adapter.actions, {
    waypoints: [
      { x: 0.5, y: 64, z: 2.5 },
      { x: 0.5, y: 64, z: 4.5 },
    ],
    maxDurationMs: 5_000,
    nextWindow: async () => {
      windows += 1;
      if (windows > 3) return null;
      const window = [
        { x: 0.5, y: 64, z: nextZ + 2 },
        { x: 0.5, y: 64, z: nextZ + 4 },
      ];
      nextZ += 4;
      return window;
    },
  });
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(result.waypointProgress, { reached: 8, total: 8 });
  assert.equal(controlCalls(bot, "forward", true), 1);
  assert.equal(controlCalls(bot, "forward", false), 1);
  assert.equal(bot.controls.forward, false);
  assert.ok(bot.getPosition().z >= 16.4, JSON.stringify(bot.getPosition()));
  assert.equal(windows, 4);
  await adapter.shutdown();
});

test("walk_waypoints stops on a malformed next window", async () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly nextWindow: () => Promise<readonly { x: number; y: number; z: number }[]>;
  }> = [
    {
      name: "height change",
      nextWindow: async () => [{ x: 0.5, y: 65, z: 6.5 }],
    },
    { name: "first waypoint beyond two blocks", nextWindow: async () => [{ x: 0.5, y: 64, z: 6.6 }] },
    { name: "empty window", nextWindow: async () => [] },
  ];
  for (const entry of cases) {
    const transport = createActionTransport({
      blocks: floor({ x: 0, z: 0 }, { x: 0, z: 7 }),
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.moveSpeed = 0.2;
    const result = await walkContinuation(adapter.actions, {
      waypoints: [
        { x: 0.5, y: 64, z: 2.5 },
        { x: 0.5, y: 64, z: 4.5 },
      ],
      maxDurationMs: 4_000,
      nextWindow: entry.nextWindow,
    });
    assert.equal(result.status, "partial", `${entry.name}: ${result.summary}`);
    assert.equal(result.stopReason, "next_window_invalid", entry.name);
    assert.deepEqual(
      result.waypointProgress,
      { reached: 2, total: 2 },
      entry.name
    );
    assert.equal(controlCalls(bot, "forward", true), 1, entry.name);
    assert.equal(controlCalls(bot, "forward", false), 1, entry.name);
    await adapter.shutdown();
  }
});

test("walk_waypoints completes when the next window cannot be prepared", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 0, z: 7 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.2;
  const result = await walkContinuation(adapter.actions, {
    waypoints: [
      { x: 0.5, y: 64, z: 2.5 },
      { x: 0.5, y: 64, z: 4.5 },
    ],
    maxDurationMs: 4_000,
    nextWindow: async () => {
      throw new Error("no verified continuation");
    },
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.stopReason, null);
  assert.deepEqual(result.waypointProgress, { reached: 2, total: 2 });
  assert.equal(controlCalls(bot, "forward", true), 1);
  assert.equal(controlCalls(bot, "forward", false), 1);
  await adapter.shutdown();
});

test("a window that settles after the action never changes the receipt", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 0, z: 7 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.2;
  let release: (() => void) | undefined;
  const late = new Promise<readonly { x: number; y: number; z: number }[]>(
    (resolve) => {
      release = () => resolve([{ x: 0.5, y: 64, z: 6.5 }]);
    }
  );
  const result = await walkContinuation(adapter.actions, {
    waypoints: [
      { x: 0.5, y: 64, z: 2.5 },
      { x: 0.5, y: 64, z: 4.5 },
    ],
    maxDurationMs: 4_000,
    nextWindow: () => late,
  });
  assert.equal(result.status, "partial", result.summary);
  assert.equal(result.stopReason, "next_window_not_ready");
  assert.deepEqual(result.waypointProgress, { reached: 2, total: 2 });
  release?.();
  await new Promise((resolve) => setTimeout(resolve, 10));
  // The receipt was already frozen, but a late append before the total was
  // computed would have changed it; the closed guard keeps it at two.
  assert.deepEqual(result.waypointProgress, { reached: 2, total: 2 });
  // Post-release slip is allowed; the late window (z=6.5) was not walked.
  assert.ok(bot.getPosition().z < 6.4, JSON.stringify(bot.getPosition()));
  // Input stopped before the wait; the lease release stopped it again.
  assert.equal(controlCalls(bot, "forward", false), 2);
  await adapter.shutdown();
});

test("walk_waypoints re-aims at a turn without releasing forward", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 3, z: 3 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.2;
  const result = await walkContinuation(adapter.actions, {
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
  assert.equal(controlCalls(bot, "sneak", true), 0, "turn with solid floor beyond it");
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

test("walk_waypoints rolls a turn into one continuous lease", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: 0 }, { x: 3, z: 3 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.2;
  let windows = 0;
  const result = await walkContinuation(adapter.actions, {
    waypoints: [
      { x: 0.5, y: 64, z: 2.5 },
      { x: 2.5, y: 64, z: 2.5 },
    ],
    maxDurationMs: 4_000,
    nextWindow: async () => {
      windows += 1;
      return windows === 1 ? [{ x: 2.5, y: 64, z: 1.5 }] : null;
    },
  });
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(result.waypointProgress, { reached: 3, total: 3 });
  assert.equal(controlCalls(bot, "forward", true), 1);
  assert.equal(controlCalls(bot, "forward", false), 1);
  const yaws = lookYaws(bot);
  assert.ok(
    Math.abs(yaws[yaws.length - 1] ?? Infinity) < 0.2,
    `expected the final aim north, got ${JSON.stringify(yaws)}`
  );
  assert.ok(
    Math.abs((bot.getPosition().z ?? Infinity) - 1.5) < 0.2,
    JSON.stringify(bot.getPosition())
  );
  await adapter.shutdown();
});

test("walk_waypoints stops at a missing support edge", async () => {
  const transport = createActionTransport({
    blocks: [
      ...floor({ x: 0, z: 0 }, { x: 0, z: 1 }),
      block("air", { x: 0, y: 65, z: 2 }), block("air", { x: 0, y: 64, z: 2 }),
      block("air", { x: 0, y: 63, z: 2 }),
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.2;
  const result = await walkContinuation(adapter.actions, {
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

test("walk_waypoints holds sneak while settling a grounded edge or hazard stop", async (t) => {
  for (const [label, reason, obstacle, speedKnown] of [
    ["edge", "edge", "air", true], ["hazard", "hazard", "lava", true],
    ["edge with unreadable speed", "edge", "air", false],
  ] as const) {
    await t.test(label, async (t) => {
      const transport = createActionTransport({ blocks: [
        ...floor({ x: 0, z: 0 }, { x: 0, z: 1 }),
        block("air", { x: 0, y: 65, z: 2 }),
        block(obstacle, { x: 0, y: 64, z: 2 }, { boundingBox: "empty" }),
        block("air", { x: 0, y: 63, z: 2 }),
      ] });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.moveSpeed = 0.2;
      if (speedKnown) bot.entity.velocity = { x: 0, y: 0, z: 0.215 };
      else delete bot.entity.velocity;
      const setControl = bot.setControlState.bind(bot);
      let brakingTick: Promise<boolean[]> | undefined;
      bot.setControlState = (key, held) => {
        setControl(key, held);
        if (key === "forward" && !held && !brakingTick) {
          brakingTick = new Promise((resolve) => setTimeout(() => {
            resolve([bot.controls.forward, bot.controls.jump, bot.controls.sneak]);
            if (speedKnown) bot.entity.velocity = { x: 0, y: 0, z: 0.01 };
          }, 50));
        }
      };
      const result = await adapter.actions.walkWaypoints({ waypoints: [
        { x: 0.5, y: 64, z: 1.5 }, { x: 0.5, y: 64, z: 2.5 },
      ] });
      assert.equal(result.status, "partial", result.summary);
      assert.equal(result.stopReason, reason);
      assert.deepEqual(result.waypointProgress, { reached: 1, total: 2 });
      assert.deepEqual(await brakingTick, [false, false, true], "controls on the braking tick");
      assert.equal(bot.controls.sneak, false);
      assert.deepEqual(result.controlState?.keys, ["forward", "sneak"]);
      assert.equal(result.controlState?.releaseConfirmed, true);
      assert.deepEqual(result.expectedEffects.find((effect) => effect.kind === "self.controls")?.expected,
        { keys: ["forward", "sneak"], released: true });
    });
  }
});

test("walk_waypoints releases the braking controls synchronously on abort", async (t) => {
  const transport = createActionTransport({ blocks: [
    ...floor({ x: 0, z: 0 }, { x: 0, z: 1 }),
    block("air", { x: 0, y: 65, z: 2 }), block("air", { x: 0, y: 64, z: 2 }), block("air", { x: 0, y: 63, z: 2 }),
  ] });
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.2;
  bot.entity.velocity = { x: 0, y: 0, z: 0.215 };
  const controller = new AbortController();
  let notifyBraking: () => void;
  const braking = new Promise<void>((resolve) => { notifyBraking = resolve; });
  const setControl = bot.setControlState.bind(bot);
  bot.setControlState = (key, held) => {
    setControl(key, held);
    if (bot.controls.sneak && !bot.controls.forward) notifyBraking();
  };
  const running = adapter.actions.walkWaypoints({
    waypoints: [{ x: 0.5, y: 64, z: 1.5 }, { x: 0.5, y: 64, z: 2.5 }], signal: controller.signal,
  });
  assert.equal(await Promise.race([braking.then(() => "braking"), running.then(() => "finished")]), "braking");
  controller.abort();
  assert.equal(bot.controls.sneak, false);
  assert.equal(bot.controls.forward, false);
  assert.equal(bot.controls.jump, false);
  const result = await running;
  assert.equal(result.status, "partial", result.summary);
  assert.equal(result.stopReason, "aborted");
  assert.deepEqual(result.waypointProgress, { reached: 1, total: 2 });
  assert.equal(result.controlState?.releaseConfirmed, true);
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
    const result = await walkContinuation(adapter.actions, {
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
  const result = await walkContinuation(adapter.actions, {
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
  const running = walkContinuation(adapter.actions, {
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
  const result = await walkContinuation(adapter.actions, {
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
  const result = await walkContinuation(adapter.actions, {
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
  const result = await walkContinuation(adapter.actions, {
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
  const result = await walkContinuation(adapter.actions, {
    waypoints: [{ x: 0.5, y: 64, z: 1.5 }],
  });
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "unsupported");
  assert.equal(controlCalls(bot, "forward", true), 0);
  assert.equal(methods(bot).includes("look"), false);
  await adapter.shutdown();
});

test("walk_waypoints clamps safety lookahead on an intermediate turn before a drop-off", async () => {
  // L-shaped floor: (0,0) -> (0,1) -> (1,1), with air drop-off directly ahead at (0,63,2).
  const transport = createActionTransport({
    blocks: [
      ...floor({ x: 0, z: 0 }, { x: 0, z: 1 }),
      ...floor({ x: 1, z: 1 }, { x: 1, z: 1 }),
      block("air", { x: 0, y: 63, z: 2 }, { boundingBox: "empty", diggable: false }),
      block("air", { x: 0, y: 65, z: 2 }), block("air", { x: 0, y: 64, z: 2 }, { boundingBox: "empty", diggable: false }),
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.2;
  const result = await walkContinuation(adapter.actions, {
    waypoints: [
      { x: 0.5, y: 64, z: 1.5 },
      { x: 1.5, y: 64, z: 1.5 },
    ],
    maxDurationMs: 3_000,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(result.waypointProgress, { reached: 2, total: 2 });
  await adapter.shutdown();
});

test("walk_waypoints slows its approach to an exposed final waypoint or turn", async (t) => {
  for (const turn of [false, true]) {
    for (const rim of ["cliff", "lava"]) {
      await t.test(`${turn ? "turn" : "final"} before ${rim}`, async (t) => {
        const target = { x: 0.5, y: 64, z: 1.6 };
        const waypoints = turn ? [target, { ...target, x: 1.5 }] : [target];
        const transport = createActionTransport({ blocks: [
          ...floor({ x: 0, z: 0 }, { x: 2, z: 1 }),
          block("air", { x: 0, y: 65, z: 2 }),
          block(rim === "cliff" ? "air" : "lava", { x: 0, y: 64, z: 2 }, { boundingBox: "empty" }),
          block(rim === "cliff" ? "air" : "stone", { x: 0, y: 63, z: 2 }),
          block("air", { x: 0, y: 62, z: 2 }),
        ] });
        const adapter = createActionAdapter(transport);
        t.after(() => adapter.shutdown());
        const bot = await startActionAdapter(adapter, transport);
        bot.autoMove = false;
        let vx = 0;
        let vz = 0;
        let approachZ: number | undefined;
        let furthestZ = bot.getPosition().z;
        // Retain horizontal momentum after direction and key changes, including after the receipt.
        const physicsTick = () => {
          const { x, y, z } = bot.getPosition();
          const speed = bot.controls.forward ? (bot.controls.sneak ? 0.065 : 0.215) : 0;
          if (bot.controls.forward && bot.controls.sneak && !bot.controls.jump && x < 0.51) {
            approachZ ??= z;
          }
          const yaw = Number(bot.entity.yaw);
          vx = 0.6 * vx - 0.4 * speed * Math.sin(yaw);
          vz = 0.6 * vz - 0.4 * speed * Math.cos(yaw);
          bot.entity.velocity = { x: vx, y: 0, z: vz };
          bot.setPosition(x + vx, y, z + vz);
          furthestZ = Math.max(furthestZ, z + vz);
        };
        const timer = setInterval(physicsTick, 50);
        t.after(() => clearInterval(timer));
        const result = await walkContinuation(adapter.actions, {
          waypoints, maxDurationMs: 3000,
          ...(!turn && rim === "lava" ? { nextWindow: async () => null } : {}),
        });
        clearInterval(timer);
        for (let tick = 0; tick < 10; tick++) physicsTick();
        assert.equal(result.status, "completed", result.summary);
        assert.equal(result.stopReason, null);
        assert.deepEqual(result.waypointProgress, { reached: waypoints.length, total: waypoints.length });
        assert.ok(furthestZ + 0.3 < 2, `body reached the exposed column at z=${furthestZ}`);
        assert.ok(approachZ !== undefined && approachZ < target.z, `sneak approach at z=${approachZ}`);
        assert.equal(bot.controls.forward, false);
        assert.equal(bot.controls.sneak, false);
      });
    }
  }
});

test("walk_waypoints clamps short exposed approaches on the first movement or arrival tick", async (t) => {
  const cliff = {
    start: { x: 0.5, z: 1.5 }, target: { x: 0.5, y: 64, z: 1.6 },
    blocks: [...floor({ x: 0, z: 1 }, { x: 0, z: 1 }),
      block("air", { x: 0, y: 65, z: 2 }), block("air", { x: 0, y: 64, z: 2 }), block("air", { x: 0, y: 63, z: 2 })],
  };
  const cases = [
    { label: "straight cliff", ...cliff, rolling: false },
    { label: "rolling end confirmed on arrival", ...cliff, rolling: true },
    { label: "diagonal overshoot would cross lava before solid ground", rolling: false, start: { x: 1.59, z: 1.43 }, target: { x: 1.69, y: 64, z: 1.55 },
      blocks: [...floor({ x: 1, z: 1 }, { x: 2, z: 2 }), block("lava", { x: 2, y: 64, z: 1 })] },
  ];
  for (const { label, start, target, blocks, rolling } of cases) {
    await t.test(label, async (t) => {
      const transport = createActionTransport({ position: { ...start, y: 64 }, blocks });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.autoMove = false;
      bot.entity.velocity = { x: 0, y: 0, z: 0.215 };
      const setControl = bot.setControlState.bind(bot);
      let firstTick: Promise<boolean> | undefined;
      let brakingTick: Promise<boolean> | undefined;
      bot.setControlState = (key, held) => {
        setControl(key, held);
        if (key === "forward" && held && !firstTick) {
          firstTick = Promise.resolve().then(() => {
            bot.setPosition(target.x, target.y, target.z);
            return bot.controls.sneak;
          });
        } else if (key === "forward" && !held && !brakingTick) {
          brakingTick = Promise.resolve().then(() => {
            bot.entity.velocity = { x: 0, y: 0, z: 0.01 };
            return bot.controls.sneak;
          });
        }
      };
      const result = await walkContinuation(adapter.actions, {
        waypoints: [target], ...(rolling ? { nextWindow: async () => null } : {}),
      });
      assert.equal(result.status, "completed", result.summary);
      if (!rolling) assert.equal(await firstTick, true);
      assert.equal(await brakingTick, true);
      assert.equal(bot.controls.sneak, false);
    });
  }
});

test("walk_waypoints takes a planned one-block descent around a corner", async (t) => {
  for (const beyondCorner of ["one-block shelf", "deep cliff"]) {
    await t.test(beyondCorner, async (t) => {
      const transport = createActionTransport({ blocks: [
        ...floor({ x: 0, z: 0 }, { x: 0, z: 1 }),
        ...floor({ x: 1, z: 1 }, { x: 2, z: 1 }, 62),
        block("air", { x: 0, y: 65, z: 2 }), block("air", { x: 0, y: 64, z: 2 }), block("air", { x: 0, y: 63, z: 2 }),
        block(beyondCorner === "deep cliff" ? "air" : "stone", { x: 0, y: 62, z: 2 }),
      ] });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.moveSpeed = 0.2;
      const setPosition = bot.setPosition.bind(bot);
      bot.setPosition = (x, y, z) => {
        if (x >= 1 && y === 64 && bot.controls.sneak) return;
        setPosition(x, x >= 1.3 ? 63 : y, z);
      };
      const result = await walkContinuation(adapter.actions, {
        waypoints: [{ x: 0.5, y: 64, z: 1.5 }, { x: 1.5, y: 63, z: 1.5 }], allowStepDown: true,
      });
      assert.equal(result.status, "completed", result.summary);
      assert.deepEqual(result.waypointProgress, { reached: 2, total: 2 });
      assert.equal(controlCalls(bot, "sneak", true), beyondCorner === "deep cliff" ? 1 : 0);
      assert.equal(bot.controls.sneak, false);
    });
  }
});

test("walk_waypoints preflight does not probe past a short first waypoint into a drop-off and preserves deep-cliff edge rejection", async (t) => {
  await t.test("off-center short approach to turn before drop-off completes", async () => {
    // Bot starts at z=1.15 heading 0.35 blocks to (0.5,64,1.5) before turning east;
    // air drop-off sits at z=2. Preflight lookahead must not probe past 0.35 into z=2.
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 1.15 },
      blocks: [
        ...[64, 65].map((y) => block("air", { x: 0, y, z: 0 })),
        ...floor({ x: 0, z: 1 }, { x: 1, z: 1 }),
        block("air", { x: 0, y: 63, z: 2 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 65, z: 2 }), block("air", { x: 0, y: 64, z: 2 }, { boundingBox: "empty", diggable: false }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.moveSpeed = 0.2;
    const result = await walkContinuation(adapter.actions, {
      waypoints: [
        { x: 0.5, y: 64, z: 1.5 },
        { x: 1.5, y: 64, z: 1.5 },
      ],
      maxDurationMs: 3_000,
    });
    assert.equal(result.status, "completed", result.summary);
    assert.deepEqual(result.waypointProgress, { reached: 2, total: 2 });
    await adapter.shutdown();
  });

  await t.test("crest approach before verified 1-block step-down completes with allowStepDown", async () => {
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 1.15 },
      blocks: [
        ...[64, 65].map((y) => block("air", { x: 0, y, z: 0 })),
        ...floor({ x: 0, z: 1 }, { x: 0, z: 1 }, 63),
        block("air", { x: 0, y: 65, z: 2 }), block("air", { x: 0, y: 64, z: 2 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 63, z: 2 }, { boundingBox: "empty", diggable: false }),
        block("stone", { x: 0, y: 62, z: 2 }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.moveSpeed = 0.2;
    const origSetControl = bot.setControlState.bind(bot);
    bot.setControlState = (control: string, state: boolean) => {
      origSetControl(control, state);
    };
    // Drop after the trailing edge of the hitbox clears the upper floor.
    const stepTimer = setInterval(() => {
      const pos = bot.getPosition();
      if (pos.z >= 2.3 && pos.y > 63) {
        bot.setPosition(pos.x, 63, pos.z);
      }
    }, 10);
    try {
      const result = await walkContinuation(adapter.actions, {
        waypoints: [
          { x: 0.5, y: 64, z: 1.5 },
          { x: 0.5, y: 63, z: 2.5 },
        ],
        allowStepDown: true,
        maxDurationMs: 3_000,
      });
      assert.equal(result.status, "completed", result.summary);
      assert.deepEqual(result.waypointProgress, { reached: 2, total: 2 });
      assert.equal(controlCalls(bot, "sneak", true), 0, "verified one-block descent");
    } finally {
      clearInterval(stepTimer);
      await adapter.shutdown();
    }
  });

  await t.test("negative safety: 2-block cliff ahead still stops with edge before falling even with allowStepDown", async () => {
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 1.5 },
      blocks: [
        ...floor({ x: 0, z: 1 }, { x: 0, z: 1 }, 63),
        block("air", { x: 0, y: 65, z: 2 }), block("air", { x: 0, y: 64, z: 2 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 63, z: 2 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 62, z: 2 }, { boundingBox: "empty", diggable: false }),
        block("stone", { x: 0, y: 61, z: 2 }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.moveSpeed = 0.2;
    const result = await walkContinuation(adapter.actions, {
      waypoints: [{ x: 0.5, y: 63, z: 2.5 }],
      allowStepDown: true,
      maxDurationMs: 2_000,
    });
    assert.notEqual(result.status, "completed");
    assert.equal(result.stopReason, "edge");
    assert.ok(bot.getPosition().z < 2.0, JSON.stringify(bot.getPosition()));
    await adapter.shutdown();
  });
});

test("walk_waypoints pulses jump and holds forward across a verified 1-block step-up", async () => {
  const transport = createActionTransport({
    blocks: [
      ...floor({ x: 0, z: 0 }, { x: 0, z: 1 }, 63),
      block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
      block("air", { x: 0, y: 65, z: 1 }, { boundingBox: "empty", diggable: false }),
      block("air", { x: 0, y: 66, z: 0 }, { boundingBox: "empty", diggable: false }),
      block("air", { x: 0, y: 66, z: 1 }, { boundingBox: "empty", diggable: false }),
      block("stone", { x: 0, y: 64, z: 2 }),
      block("air", { x: 0, y: 65, z: 2 }, { boundingBox: "empty", diggable: false }),
      block("air", { x: 0, y: 66, z: 2 }, { boundingBox: "empty", diggable: false }),
      block("stone", { x: 0, y: 64, z: 3 }),
      block("air", { x: 0, y: 65, z: 3 }, { boundingBox: "empty", diggable: false }),
      block("air", { x: 0, y: 66, z: 3 }, { boundingBox: "empty", diggable: false }),
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.2;
  const setPosition = bot.setPosition.bind(bot);
  bot.setPosition = (x, y, z) => {
    setPosition(x, y, z);
    if (y >= 65) bot.entity.onGround = z >= 2;
  };
  const origSetControl = bot.setControlState.bind(bot);
  bot.setControlState = (control: string, state: boolean) => {
    origSetControl(control, state);
    // Simulate stepping up onto the 1-block ledge when jump is pressed near z=2.
    if (control === "jump" && state && bot.getPosition().y < 65) {
      const pos = bot.getPosition();
      bot.setPosition(pos.x, 65, pos.z);
    }
  };
  const result = await walkContinuation(adapter.actions, {
    waypoints: [
      { x: 0.5, y: 64, z: 1.5 },
      { x: 0.5, y: 65, z: 2.5 },
      { x: 0.5, y: 65, z: 3.5 },
    ],
    allowStepUp: true,
    maxDurationMs: 4_000,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(result.waypointProgress, { reached: 3, total: 3 });
  assert.equal(controlCalls(bot, "forward", true), 1);
  assert.ok(controlCalls(bot, "jump", true) >= 1, "expected predictive step-up jump press");
  assert.equal(bot.controls.jump, false);
  await adapter.shutdown();
});

test("walk_waypoints bounds flush step-up recovery and releases back on interruption", async (t) => {
  const cases = [
    ["safe run-up completes", "completed", 1],
    ["hazard behind prevents backing", "failed", 0],
    ["continued stall gets one attempt", "failed", 1],
    ["cancellation while backing", "cancelled", 1],
  ] as const;
  await Promise.all(cases.map(([label, status, backPresses]) => t.test(label, async () => {
    const start = { x: backPresses === 0 ? 0.32 : 0.05, y: 64, z: 1.7 };
    const destination = { x: backPresses === 0 ? 0.7 : 0.4, y: 65, z: 2.5 };
    const transport = createActionTransport({
      position: start,
      blocks: [
        ...floor({ x: -1, z: 1 }, { x: 0, z: 1 }),
        block(backPresses === 0 ? "lava" : "air", { x: -1, y: 64, z: 1 }),
        block("air", { x: 0, y: 66, z: 1 }),
        block("stone", { x: 0, y: 67, z: 1 }),
        ...[64, 65, 66].map((y) => block("air", { x: -1, y, z: 2 })),
        block("stone", { x: 0, y: 64, z: 2 }),
        block("air", { x: 0, y: 65, z: 2 }),
        block("air", { x: 0, y: 66, z: 2 }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.autoMove = false;
    const abort = new AbortController();
    const setControl = bot.setControlState.bind(bot);
    bot.setControlState = (key, state) => {
      setControl(key, state);
      if (key === "back" && state) {
        assert.equal(bot.controls.forward, false);
        assert.equal(bot.controls.jump, false);
        if (status === "cancelled") {
          setTimeout(() => abort.abort(), 10);
        } else if (status === "completed") {
          bot.setPosition(-0.03, 64, 1.51);
        }
      }
      if (key === "jump" && state && status === "completed" && bot.getPosition().z < 1.6) {
        assert.equal(bot.controls.back, false);
        assert.equal(bot.controls.forward, true);
        bot.setPosition(destination.x, destination.y, destination.z);
      }
    };
    try {
      const result = await walkContinuation(adapter.actions, {
        waypoints: [destination], allowStepUp: true, signal: abort.signal,
        maxDurationMs: 3_000,
      });
      assert.equal(result.status, status, result.summary);
      assert.equal(controlCalls(bot, "back", true), backPresses);
      assert.equal(controlCalls(bot, "back", false), backPresses);
      assert.equal(bot.controls.back ?? false, false);
      assert.equal(bot.controls.forward, false);
      assert.equal(bot.controls.jump ?? false, false);
      if (status === "failed") {
        assert.equal(result.stopReason, "blocked");
        assert.match(result.summary, new RegExp(`recovery=${backPresses ? "attempted" : "skipped"}`));
        assert.match(result.summary, /ceil=stone/);
      }
    } finally {
      await adapter.shutdown();
    }
  })));
});

test("walk_waypoints checks support at the outer edge of the player hitbox", async (t) => {
  const cases = [
    { label: "walks along the ledge", z: -32.07, status: "completed" },
    { label: "rejects the cliff past the ledge", z: -34.07, status: "rejected" },
  ] as const;
  for (const { label, z, status } of cases) {
    await t.test(label, async () => {
      const transport = createActionTransport({
        position: { x: -163.30, y: 65, z: -33.07 },
        blocks: [
          ...[-35, -34, -33, -32, -31].flatMap((z) => [
            block("air", { x: -164, y: 66, z }),
            ...[65, 66].map((y) => block("air", { x: -163, y, z })),
            block("air", { x: -164, y: 64, z }, { boundingBox: "empty" }),
            block("air", { x: -164, y: 65, z }, { boundingBox: "empty" }),
          ]),
          ...floor({ x: -163, z: -33 }, { x: -163, z: -31 }, 64),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.moveSpeed = 0.2;
      const result = await walkContinuation(adapter.actions, {
        waypoints: [{ x: -163.30, y: 65, z }],
        maxDurationMs: 3_000,
      });
      assert.equal(result.status, status, result.summary);
      if (status === "rejected") {
        assert.equal(result.stopReason, "edge");
        assert.match(result.summary, /^the first waypoint is not safely reachable: edge \(ahead \(-164,65,-34\) support=air; perched on solid \(-163,64,-33\)\)/);
        assert.deepEqual(methods(bot).filter((method) =>
          ["look", "lookAt", "setControlState", "clearControlStates"].includes(method)
        ), []);
      } else {
        assert.deepEqual(result.waypointProgress, { reached: 1, total: 1 });
      }
      await adapter.shutdown();
    });
  }
});

test("walk_waypoints grounded overhang recovery unsticks ledge stances without weakening cliff safety", async (t) => {
  await t.test("grounded player overhanging an unsupported feet cell walks back onto solid adjacent cell", async () => {
    // Player center at x=-1163.76 (feet cell -1164 has 2-deep air beneath it),
    // grounded via 0.6-wide hitbox on solid sand at (-1165, 64, 391), 0.24 blocks west.
    const transport = createActionTransport({
      position: { x: -1163.76, y: 65, z: 391.52 },
      blocks: [
        ...[-1166, -1165, -1164, -1163].flatMap((x) => [391, 392].flatMap((z) =>
          [65, 66].map((y) => block("air", { x, y, z })))),
        block("sand", { x: -1165, y: 64, z: 391 }),
        block("sand", { x: -1166, y: 64, z: 391 }),
        block("air", { x: -1165, y: 65, z: 391 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1166, y: 65, z: 391 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 65, z: 391 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 64, z: 391 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 63, z: 391 }, { boundingBox: "empty", diggable: false }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.moveSpeed = 0.2;
    // Short first waypoint (0.30 blocks west) keeps preflight lookahead inside feet (-1164)
    // unless grounded overhang recovery probes exitCell (-1165, 65, 391).
    const result = await walkContinuation(adapter.actions, {
      waypoints: [
        { x: -1164.06, y: 65, z: 391.52 },
        { x: -1165.06, y: 65, z: 391.52 },
      ],
      maxDurationMs: 3_000,
    });
    assert.equal(result.status, "completed", result.summary);
    assert.deepEqual(result.waypointProgress, { reached: 2, total: 2 });
    await adapter.shutdown();
  });

  await t.test("negative safety: grounded overhang still rejects walking east across the 2-deep pit (tExit > 0.35)", async () => {
    const transport = createActionTransport({
      position: { x: -1163.76, y: 65, z: 391.52 },
      blocks: [
        ...[-1166, -1165, -1164, -1163].flatMap((x) => [391, 392].flatMap((z) =>
          [65, 66].map((y) => block("air", { x, y, z })))),
        block("sand", { x: -1165, y: 64, z: 391 }),
        block("sand", { x: -1163, y: 64, z: 391 }),
        block("air", { x: -1164, y: 65, z: 391 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 64, z: 391 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 63, z: 391 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1163, y: 65, z: 391 }, { boundingBox: "empty", diggable: false }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.moveSpeed = 0.2;
    const result = await walkContinuation(adapter.actions, {
      waypoints: [{ x: -1162.76, y: 65, z: 391.52 }],
      maxDurationMs: 2_000,
    });
    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "edge");
    await adapter.shutdown();
  });

  await t.test("negative safety: grounded overhang still rejects stepping into another 2-deep cliff (exitCell unsupported)", async () => {
    const transport = createActionTransport({
      position: { x: -1163.76, y: 65, z: 391.52 },
      blocks: [
        ...[-1165, -1164].map((x) => block("air", { x, y: 66, z: 391 })),
        block("air", { x: -1165, y: 65, z: 391 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1165, y: 64, z: 391 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1165, y: 63, z: 391 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 65, z: 391 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 64, z: 391 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 63, z: 391 }, { boundingBox: "empty", diggable: false }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.moveSpeed = 0.2;
    const result = await walkContinuation(adapter.actions, {
      waypoints: [{ x: -1164.06, y: 65, z: 391.52 }],
      maxDurationMs: 2_000,
    });
    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "edge");
    await adapter.shutdown();
  });

  await t.test("grounded overhang steps down south along solid ledge when preflightLookahead stays inside feet", async () => {
    // Player center at (-1163.76, 65, 391.52): feet (-1164, 65, 391) has 2-deep air
    // beneath it, while hitbox west edge (-1164.06) rests on solid sand at (-1165, 64, 391).
    // Stepping down south (dy=-1) clamps preflightLookahead to 0.45 (391.97, still in z=391),
    // so grounded overhang recovery must verify midpoint hitbox support and exitCell (-1164, 65, 392).
    const transport = createActionTransport({
      position: { x: -1163.76, y: 65, z: 391.52 },
      blocks: [
        ...[-1166, -1165, -1164, -1163].flatMap((x) => [391, 392].flatMap((z) =>
          [65, 66].map((y) => block("air", { x, y, z })))),
        block("sand", { x: -1165, y: 64, z: 391 }),
        block("air", { x: -1164, y: 65, z: 391 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 64, z: 391 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 63, z: 391 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 65, z: 392 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 64, z: 392 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1165, y: 64, z: 392 }),
        block("stone", { x: -1164, y: 63, z: 392 }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.moveSpeed = 0.2;
    const stepTimer = setInterval(() => {
      const pos = bot.getPosition();
      if (pos.z >= 392.3 && pos.y > 64) {
        bot.setPosition(pos.x, 64, pos.z);
      }
    }, 10);
    try {
      const result = await walkContinuation(adapter.actions, {
        waypoints: [{ x: -1163.76, y: 64, z: 392.52 }],
        allowStepDown: true,
        maxDurationMs: 3_000,
      });
      assert.equal(result.status, "completed", result.summary);
      assert.deepEqual(result.waypointProgress, { reached: 1, total: 1 });
    } finally {
      clearInterval(stepTimer);
      await adapter.shutdown();
    }
  });

  await t.test("negative safety: grounded overhang rejects walking into a solid wall at exitCell when allowStepUp is false", async () => {
    // Preflight lookahead (0.45 for step-down) lands at z=391.97 (still in feet z=391),
    // exercising the overhang exitCell check against solid stone at (-1164, 65, 392).
    const transport = createActionTransport({
      position: { x: -1163.76, y: 65, z: 391.52 },
      blocks: [
        ...[-1166, -1165, -1164, -1163].flatMap((x) => [391, 392].flatMap((z) =>
          [65, 66].map((y) => block("air", { x, y, z })))),
        block("sand", { x: -1165, y: 64, z: 391 }),
        block("stone", { x: -1164, y: 65, z: 392 }),
        block("stone", { x: -1164, y: 64, z: 392 }),
        block("air", { x: -1164, y: 65, z: 391 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 64, z: 391 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 63, z: 391 }, { boundingBox: "empty", diggable: false }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.moveSpeed = 0.2;
    const result = await walkContinuation(adapter.actions, {
      waypoints: [{ x: -1163.76, y: 64, z: 392.52 }],
      allowStepDown: true,
      maxDurationMs: 2_000,
    });
    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "blocked");
    await adapter.shutdown();
  });

  await t.test("parallel walk along a solid ledge edge succeeds with continuous hitbox support and still stops before a cliff", async () => {
    // Player center at (-1167.02, 64, 407.32) sits 0.02m inside unsupported air
    // column x=-1168 while hitbox east edge (-1166.74) rests solidly on x=-1167
    // along z=405..407. Walking north to z=406.32 must succeed cleanly.
    const transport = createActionTransport({
      position: { x: -1167.02, y: 64, z: 407.32 },
      blocks: [
        ...[-1168, -1167].flatMap((x) => [405, 406, 407].flatMap((z) =>
          [64, 65].map((y) => block("air", { x, y, z })))),
        block("stone", { x: -1167, y: 63, z: 407 }),
        block("stone", { x: -1167, y: 63, z: 406 }),
        block("stone", { x: -1167, y: 63, z: 405 }),
        block("air", { x: -1168, y: 64, z: 407 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1168, y: 63, z: 407 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1168, y: 62, z: 407 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1168, y: 64, z: 406 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1168, y: 63, z: 406 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1168, y: 62, z: 406 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1168, y: 64, z: 405 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1168, y: 63, z: 405 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1168, y: 62, z: 405 }, { boundingBox: "empty", diggable: false }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.moveSpeed = 0.2;
    const ok = await walkContinuation(adapter.actions, {
      waypoints: [{ x: -1167.02, y: 64, z: 406.32 }],
      maxDurationMs: 3_000,
    });
    assert.equal(ok.status, "completed", ok.summary);
    assert.deepEqual(ok.waypointProgress, { reached: 1, total: 1 });
    await adapter.shutdown();

    // Negative safety: when the adjacent solid strip terminates at z=407 (z=406 is air),
    // walking north across the end of the ledge must still reject with edge.
    const cliffTransport = createActionTransport({
      position: { x: -1167.02, y: 64, z: 407.32 },
      blocks: [
        ...[-1168, -1167].flatMap((x) => [405, 406, 407].flatMap((z) =>
          [64, 65].map((y) => block("air", { x, y, z })))),
        block("stone", { x: -1167, y: 63, z: 407 }),
        block("air", { x: -1167, y: 63, z: 406 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1167, y: 62, z: 406 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1168, y: 64, z: 407 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1168, y: 63, z: 407 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1168, y: 62, z: 407 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1168, y: 64, z: 406 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1168, y: 63, z: 406 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1168, y: 62, z: 406 }, { boundingBox: "empty", diggable: false }),
      ],
    });
    const cliffAdapter = createActionAdapter(cliffTransport);
    await startActionAdapter(cliffAdapter, cliffTransport);
    const rejected = await walkContinuation(cliffAdapter.actions, {
      waypoints: [{ x: -1167.02, y: 64, z: 406.32 }],
      maxDurationMs: 2_000,
    });
    assert.equal(rejected.status, "rejected", rejected.summary);
    assert.equal(rejected.stopReason, "edge");

    // Negative safety: a short waypoint sitting 0.20m past the cliff edge (still
    // within the 0.30m hitbox overhang) must ALSO reject with edge so momentum
    // cannot carry the player off the ledge.
    const overshootRejected = await walkContinuation(cliffAdapter.actions, {
      waypoints: [{ x: -1167.02, y: 64, z: 406.80 }],
      maxDurationMs: 2_000,
    });
    assert.equal(overshootRejected.status, "rejected", overshootRejected.summary);
    assert.equal(overshootRejected.stopReason, "edge");
    await cliffAdapter.shutdown();
  });

  await t.test("flat walk toward a solid wall above air rejects with blocked rather than edge", async () => {
    const transport = createActionTransport({
      position: { x: 0.5, y: 55, z: 0.5 },
      blocks: [
        ...[0, 1].map((z) => block("air", { x: 0, y: 56, z })),
        block("stone", { x: 0, y: 54, z: 0 }),
        block("air", { x: 0, y: 55, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("cobblestone", { x: 0, y: 55, z: 1 }),
        block("air", { x: 0, y: 54, z: 1 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 53, z: 1 }, { boundingBox: "empty", diggable: false }),
      ],
    });
    const adapter = createActionAdapter(transport);
    await startActionAdapter(adapter, transport);
    const result = await walkContinuation(adapter.actions, {
      waypoints: [{ x: 0.5, y: 55, z: 1.5 }],
      maxDurationMs: 2_000,
    });
    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "blocked", result.summary);
    await adapter.shutdown();
  });

  await t.test("diagonal ledge perch stepping down 1 block with allowStepDown completes while 2-block drop rejects with edge", async () => {
    // Perched on solid (-169,67,-10) with center in (-168.85,68,-10.85), stepping to (-168.5,67,-10.5) supported by (-169,66,-11) / (-169,67,-10).
    const stepDownTransport = createActionTransport({
      position: { x: -168.85, y: 68, z: -10.85 },
      blocks: [
        ...[-170, -169, -168].flatMap((x) => [-12, -11, -10].flatMap((z) =>
          [67, 68, 69].map((y) => block("air", { x, y, z })))),
        block("stone", { x: -169, y: 67, z: -10 }),
        block("air", { x: -169, y: 68, z: -10 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -169, y: 69, z: -10 }, { boundingBox: "empty", diggable: false }),
        block("stone", { x: -169, y: 66, z: -11 }),
        block("stone", { x: -169, y: 67, z: -11 }),
        block("air", { x: -169, y: 68, z: -11 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -169, y: 69, z: -11 }, { boundingBox: "empty", diggable: false }),
        block("stone", { x: -168, y: 66, z: -11 }),
        block("stone", { x: -168, y: 66, z: -10 }),
        block("air", { x: -168, y: 67, z: -10 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -168, y: 68, z: -10 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -168, y: 67, z: -11 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -168, y: 68, z: -11 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -168, y: 69, z: -11 }, { boundingBox: "empty", diggable: false }),
      ],
    });
    const stepAdapter = createActionAdapter(stepDownTransport);
    const stepBot = await startActionAdapter(stepAdapter, stepDownTransport);
    stepBot.moveSpeed = 0.2;
    const stepTimer = setInterval(() => {
      const pos = stepBot.getPosition();
      if (pos.x >= -168.68 && pos.y > 67) {
        stepBot.setPosition(pos.x, 67, pos.z);
      }
    }, 10);
    try {
      const ok = await walkContinuation(stepAdapter.actions, {
        waypoints: [{ x: -168.5, y: 67, z: -10.5 }],
        allowStepDown: true,
        maxDurationMs: 2_500,
      });
      assert.equal(ok.status, "completed", ok.summary);
      assert.deepEqual(ok.waypointProgress, { reached: 1, total: 1 });
    } finally {
      clearInterval(stepTimer);
      await stepAdapter.shutdown();
    }

    // Negative safety: when (-168,66,-11) is also air (2-block drop), allowStepDown still rejects with edge.
    const deepDropTransport = createActionTransport({
      position: { x: -168.85, y: 68, z: -10.85 },
      blocks: [
        ...[-170, -169, -168].flatMap((x) => [-12, -11, -10].flatMap((z) =>
          [67, 68, 69].map((y) => block("air", { x, y, z })))),
        block("stone", { x: -169, y: 67, z: -10 }),
        block("air", { x: -169, y: 68, z: -10 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -169, y: 66, z: -11 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -169, y: 67, z: -11 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -169, y: 68, z: -11 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -168, y: 66, z: -11 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -168, y: 67, z: -11 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -168, y: 68, z: -11 }, { boundingBox: "empty", diggable: false }),
      ],
    });
    const deepAdapter = createActionAdapter(deepDropTransport);
    await startActionAdapter(deepAdapter, deepDropTransport);
    const deepRes = await walkContinuation(deepAdapter.actions, {
      waypoints: [{ x: -168.5, y: 67, z: -10.5 }],
      allowStepDown: true,
      maxDurationMs: 2_000,
    });
    assert.equal(deepRes.status, "rejected", deepRes.summary);
    assert.equal(deepRes.stopReason, "edge", deepRes.summary);
    await deepAdapter.shutdown();
  });
});

test("walk_waypoints traverses recessed farmland (0.9375) and soul_sand (0.875) without false height rejections or step-down stalls", async (t) => {
  const cases = [
    {
      label: "flat walk off farmland (71.9375) onto full dirt (72.0) over air basement",
      surfaceTransitionZ: -59.3,
      start: { x: -95.33, y: 71.9375, z: -60.25 },
      waypoints: [
        { x: -95.5, y: 72, z: -59.5 },
        { x: -95.5, y: 72, z: -58.5 },
      ],
      allowStepUp: false,
      allowStepDown: false,
      blocks: [
        block("farmland", { x: -96, y: 71, z: -61 }),
        block("farmland", { x: -96, y: 71, z: -60 }),
        block("dirt", { x: -96, y: 71, z: -59 }),
        block("air", { x: -96, y: 70, z: -61 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -96, y: 70, z: -60 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -96, y: 70, z: -59 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -96, y: 72, z: -61 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -96, y: 72, z: -60 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -96, y: 72, z: -59 }, { boundingBox: "empty", diggable: false }),
      ],
      expectStatus: "completed",
      expectStopReason: null,
    },
    {
      label: "walk onto farmland (72.0 -> 71.9375) with allowStepDown does not stall in settlingStepDown",
      surfaceTransitionZ: -59.3,
      start: { x: -95.5, y: 72, z: -58.5 },
      waypoints: [{ x: -95.5, y: 71.9375, z: -59.5 }],
      allowStepUp: false,
      allowStepDown: true,
      blocks: [
        block("dirt", { x: -96, y: 71, z: -59 }),
        block("farmland", { x: -96, y: 71, z: -60 }),
        block("air", { x: -96, y: 72, z: -59 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -96, y: 72, z: -60 }, { boundingBox: "empty", diggable: false }),
      ],
      expectStatus: "completed",
      expectStopReason: null,
    },
    {
      label: "flat walk off soul_sand (71.875) onto stone (72.0)",
      surfaceTransitionZ: 0.7,
      start: { x: 0.5, y: 71.875, z: 0.5 },
      waypoints: [{ x: 0.5, y: 72, z: 1.5 }],
      allowStepUp: false,
      allowStepDown: false,
      blocks: [
        block("soul_sand", { x: 0, y: 71, z: 0 }),
        block("stone", { x: 0, y: 71, z: 1 }),
        block("air", { x: 0, y: 72, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 72, z: 1 }, { boundingBox: "empty", diggable: false }),
      ],
      expectStatus: "completed",
      expectStopReason: null,
    },
    {
      label: "a 0.5-block rise off a slab auto-steps onto full stone",
      surfaceTransitionZ: 0.7,
      start: { x: 0.5, y: 71.5, z: 0.5 },
      waypoints: [{ x: 0.5, y: 72, z: 1.5 }],
      allowStepUp: false,
      allowStepDown: false,
      blocks: [
        block("stone_slab", { x: 0, y: 71, z: 0 }),
        block("stone", { x: 0, y: 71, z: 1 }),
        block("air", { x: 0, y: 72, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 72, z: 1 }, { boundingBox: "empty", diggable: false }),
      ],
      expectStatus: "completed",
      expectStopReason: null,
    },
    {
      label: "step-up of 1.125 blocks from soul_sand (71.875 -> 73.0) with allowStepUp is accepted",
      start: { x: 0.5, y: 71.875, z: 0.5 },
      waypoints: [{ x: 0.5, y: 73, z: 1.5 }],
      allowStepUp: true,
      allowStepDown: false,
      blocks: [
        block("soul_sand", { x: 0, y: 71, z: 0 }),
        block("air", { x: 0, y: 72, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 73, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 74, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 71, z: 1 }),
        block("stone", { x: 0, y: 72, z: 1 }),
        block("air", { x: 0, y: 73, z: 1 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 74, z: 1 }, { boundingBox: "empty", diggable: false }),
      ],
      expectStatus: "completed",
      expectStopReason: null,
    },
    {
      label: "negative: 1.5-block drop (73.0 -> 71.5) still rejects invalid_input even with allowStepDown",
      start: { x: 0.5, y: 73, z: 0.5 },
      waypoints: [{ x: 0.5, y: 71.5, z: 1.5 }],
      allowStepUp: false,
      allowStepDown: true,
      blocks: [
        block("stone", { x: 0, y: 72, z: 0 }),
        block("stone_slab", { x: 0, y: 71, z: 1 }),
        block("air", { x: 0, y: 73, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 72, z: 1 }, { boundingBox: "empty", diggable: false }),
      ],
      expectStatus: "rejected",
      expectStopReason: "invalid_input",
    },
  ] as const;

  for (const tc of cases) {
    await t.test(tc.label, async () => {
      const transport = createActionTransport({
        position: tc.start,
        blocks: [
          ...tc.blocks.flatMap(({ position: { x, z } }) => [73, 74].map((y) => block("air", { x, y, z }))),
          ...tc.blocks,
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.moveSpeed = 0.2;
      if (tc.allowStepUp && tc.expectStatus === "completed") {
        const setPosition = bot.setPosition.bind(bot);
        bot.setPosition = (x, y, z) => {
          setPosition(x, y, z);
          if (y === tc.waypoints[0]!.y) bot.entity.onGround = z >= 1;
        };
        const setControl = bot.setControlState.bind(bot);
        bot.setControlState = (key, held) => {
          setControl(key, held);
          if (key === "jump" && held) {
            const p = bot.getPosition();
            bot.setPosition(p.x, tc.waypoints[0]!.y, p.z);
          }
        };
      }
      if ("surfaceTransitionZ" in tc) {
        const destination = tc.waypoints[tc.waypoints.length - 1]!;
        const setPosition = bot.setPosition.bind(bot);
        bot.setPosition = (x, y, z) => {
          const crossed = destination.z > tc.start.z ? z >= tc.surfaceTransitionZ : z <= tc.surfaceTransitionZ;
          setPosition(x, crossed ? destination.y : y, z);
        };
      }
      const result = await walkContinuation(adapter.actions, {
        waypoints: [...tc.waypoints],
        allowStepUp: tc.allowStepUp,
        allowStepDown: tc.allowStepDown,
        maxDurationMs: 2_000,
      });
      assert.equal(result.status, tc.expectStatus, `${tc.label}: ${result.summary}`);
      assert.equal(result.stopReason, tc.expectStopReason, `${tc.label}: ${result.summary}`);
      await adapter.shutdown();
    });
  }
});

test("walk_waypoints follows rounded feet waypoints from a recessed surface to the observed floor", async (t) => {
  const cases = [
    ["chest", 67.875, 3],
    ["trapped_chest", 67.875, 3],
    ["ender_chest", 67.875, 3],
    ["soul_sand", 67.875, 3],
    ["farmland", 67.9375, 3],
    ["chest", 67.875, 4],
    ["chest", 67.875, 4, true],
  ] as const;
  for (const [name, standingY, count, rolling] of cases) {
    await t.test(`${name}, ${count} waypoints${rolling ? " across two windows" : ""}`, async (t) => {
      const transport = createActionTransport({
        position: { x: 74.24, y: standingY, z: -236.47 },
        blocks: [
          ...floor({ x: 73, z: -238 }, { x: 78, z: -235 }, 66),
          block(name, { x: 74, y: 67, z: -237 }),
          block(name, { x: 75, y: 67, z: -237 }),
        ],
      });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.moveSpeed = 0.1;
      const setPosition = bot.setPosition.bind(bot);
      bot.setPosition = (x, y, z) => setPosition(x, x >= 76.3 ? 67 : y, z);
      const waypoints = [75, 76, 77, 78].slice(0, count).map((x) => ({ x, y: 68, z: -237 }));
      const windows = [waypoints.slice(3)];
      const result = await walkContinuation(adapter.actions, {
        waypoints: rolling ? waypoints.slice(0, 3) : waypoints,
        ...(rolling ? { nextWindow: async () => windows.shift() ?? null } : {}),
        allowStepDown: true,
        allowStepUp: false,
        maxDurationMs: 5_000,
      });
      assert.equal(result.status, "completed", result.summary);
      assert.deepEqual(result.waypointProgress, { reached: count, total: count });
      assert.equal(bot.getPosition().y, 67);
    });
  }
});

test("walk_waypoints refuses unsafe landings below rounded feet waypoints", async (t) => {
  const cases = [
    { label: "descent disabled", enabled: false, floorY: 66, support: "stone", feet: "air", stop: "edge" },
    { label: "2.9375-block drop", enabled: true, floorY: 64, support: "stone", feet: "air", stop: "edge" },
    { label: "a safe floor beyond a two-block pit", enabled: true, floorY: 64, support: "stone",
      feet: "air", stop: "edge", beyondPit: true },
    { label: "1.0625-block drop", enabled: true, floorY: 66, support: "soul_sand", feet: "air", stop: "edge" },
    { label: "water on the floor", enabled: true, floorY: 66, support: "stone", feet: "water", stop: "edge" },
    { label: "lava on the floor", enabled: true, floorY: 66, support: "stone", feet: "lava", stop: "hazard" },
    { label: "fire on the floor", enabled: true, floorY: 66, support: "stone", feet: "fire", stop: "hazard" },
  ] as const;
  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const beyondPit = "beyondPit" in row;
      const transport = createActionTransport({
        position: { x: beyondPit ? 75.5 : 75.65, y: 67.9375, z: -236.5 },
        blocks: [
          ...floor({ x: 75, z: -237 }, { x: 75, z: -237 }, 66),
          block("farmland", { x: 75, y: 67, z: -237 }),
          ...floor({ x: 76, z: -237 }, { x: 76, z: -237 }, row.floorY),
          block(row.support, { x: 76, y: row.floorY, z: -237 }),
          block(row.feet, { x: 76, y: 67, z: -237 }, { boundingBox: "empty" }),
          ...(beyondPit ? floor({ x: 77, z: -237 }, { x: 77, z: -237 }, 66) : []),
        ],
      });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      const result = await adapter.actions.walkWaypoints({
        waypoints: [{ x: beyondPit ? 77.5 : 76.55, y: 68, z: -236.5 }],
        allowStepDown: row.enabled,
      });
      assert.equal(result.stopReason, row.stop, result.summary);
      if (beyondPit) {
        assert.equal(controlCalls(bot, "forward", true), 1, result.summary);
        assert.ok(bot.getPosition().x < 76, result.summary);
        assert.ok(controlCalls(bot, "sneak", true) > 0, result.summary);
      } else {
        assert.equal(controlCalls(bot, "forward", true), 0, result.summary);
      }
    });
  }
});

test("walk_waypoints end-support readback handles grounded recessed farmland, ledge-departure ticks, and airborne observed vs unloaded floors", async (t) => {
  const cases = [
    {
      label: "grounded at integer y=65 over recessed farmland (top 64.9375) completes instead of unknown",
      endY: 65,
      onGround: true,
      unloadedDestFloor: false,
      destBlock: "farmland" as const,
      maxDurationMs: 1_500,
      waypoints: [{ x: 0.5, y: 65, z: 1.5 }],
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
      expectEffectsKnown: true,
      expectObservedOutcome: "confirmed" as const,
      expectAttribution: "exact_target_effect" as const,
    },
    {
      label: "airborne slightly above observed stone floor reports partial landing_unconfirmed instead of unknown",
      endY: 65.15,
      onGround: false,
      unloadedDestFloor: false,
      destBlock: "stone" as const,
      maxDurationMs: 1_500,
      waypoints: [{ x: 0.5, y: 65, z: 1.5 }],
      expectStatus: "partial" as const,
      expectStopReason: "landing_unconfirmed",
      expectEffectsKnown: true,
      expectObservedOutcome: "not_observed" as const,
      expectAttribution: "observed_but_unattributed" as const,
    },
    {
      label: "airborne over unloaded destination floor stays unknown",
      endY: 65.15,
      onGround: false,
      unloadedDestFloor: true,
      destBlock: "stone" as const,
      maxDurationMs: 1_500,
      waypoints: [{ x: 0.5, y: 65, z: 1.5 }],
      expectStatus: "unknown" as const,
      expectStopReason: "landing_unconfirmed",
      expectEffectsKnown: false,
      expectObservedOutcome: "unknown" as const,
      expectAttribution: "unknown" as const,
    },
    {
      label: "grounded ledge-departure tick over observed air at waypoint end reports partial landing_unconfirmed instead of unknown (INC-056)",
      endY: 65,
      onGround: true,
      unloadedDestFloor: false,
      destBlock: "air" as const,
      maxDurationMs: 1_500,
      waypoints: [{ x: 0.5, y: 65, z: 1.5 }],
      expectStatus: "partial" as const,
      expectStopReason: "landing_unconfirmed",
      expectEffectsKnown: true,
      expectObservedOutcome: "not_observed" as const,
      expectAttribution: "observed_but_unattributed" as const,
    },
    {
      label: "grounded ledge-departure tick over observed air at edge preserves partial edge instead of unknown (INC-056)",
      endY: 65,
      onGround: true,
      unloadedDestFloor: false,
      destBlock: "air" as const,
      maxDurationMs: 1_500,
      waypoints: [
        { x: 0.5, y: 65, z: 1.5 },
        { x: 0.5, y: 65, z: 2.5 },
        { x: 0.5, y: 65, z: 3.5 },
      ],
      expectStatus: "partial" as const,
      expectStopReason: "edge",
      expectEffectsKnown: true,
      expectObservedOutcome: "not_observed" as const,
      expectAttribution: "observed_but_unattributed" as const,
    },
    {
      label: "grounded ledge-departure tick over observed 1-block step-down air at time_limit preserves partial time_limit instead of unknown (INC-056)",
      endY: 65,
      onGround: true,
      unloadedDestFloor: false,
      destBlock: "step_down_air" as const,
      maxDurationMs: 260,
      waypoints: [
        { x: 0.5, y: 65, z: 1.5 },
        { x: 0.5, y: 64, z: 2.5 },
        { x: 0.5, y: 64, z: 3.5 },
      ],
      expectStatus: "partial" as const,
      expectStopReason: "time_limit",
      expectEffectsKnown: true,
      expectObservedOutcome: "not_observed" as const,
      expectAttribution: "observed_but_unattributed" as const,
    },
    {
      label: "grounded over unloaded destination floor stays unknown (negative safety)",
      endY: 65,
      onGround: true,
      unloadedDestFloor: true,
      destBlock: "air" as const,
      maxDurationMs: 1_500,
      waypoints: [{ x: 0.5, y: 65, z: 1.5 }],
      expectStatus: "unknown" as const,
      expectStopReason: "landing_unconfirmed",
      expectEffectsKnown: false,
      expectObservedOutcome: "unknown" as const,
      expectAttribution: "unknown" as const,
    },
    {
      label: "fractional endY=65.5 with unloaded feet cell stays unknown (negative safety)",
      endY: 65.5,
      onGround: true,
      unloadedDestFloor: false,
      destBlock: "unloaded_feet" as const,
      maxDurationMs: 1_500,
      waypoints: [{ x: 0.5, y: 65, z: 1.5 }],
      expectStatus: "unknown" as const,
      expectStopReason: "landing_unconfirmed",
      expectEffectsKnown: false,
      expectObservedOutcome: "unknown" as const,
      expectAttribution: "unknown" as const,
    },
  ];
  for (const row of cases) {
    await t.test(row.label, async () => {
      const blocks = [
        ...floor({ x: 0, z: 0 }, { x: 0, z: 4 }, 64),
      ];
      if (row.destBlock === "farmland") {
        blocks.push(
          block("farmland", { x: 0, y: 64, z: 1 }, {
            boundingBox: "block",
            shapes: [[0, 0, 0, 1, 0.9375, 1]],
          })
        );
      }
      const transport = createActionTransport({
        position: { x: 0.5, y: 65, z: 0.5 },
        blocks,
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.moveSpeed = 0.25;
      const origBlockAt = bot.blockAt.bind(bot);
      const setPosition = bot.setPosition.bind(bot);
      bot.setPosition = (x, y, z) => {
        const crossed = z >= 1.45;
        setPosition(x, crossed ? row.endY : y, z);
        if (crossed) {
          bot.entity.onGround = row.onGround;
          if (row.unloadedDestFloor) {
            bot.blockAt = (pos) =>
              pos.x === 0 && pos.y === 64 && pos.z === 1 ? null : origBlockAt(pos);
          } else if (row.destBlock === "unloaded_feet") {
            bot.blockAt = (pos) =>
              pos.x === 0 && pos.y === 65 && pos.z === 1 ? null : origBlockAt(pos);
          } else if (row.destBlock === "air" || row.destBlock === "step_down_air") {
            // Simulate vanilla Y-first ledge-departure tick: entity.onGround stays true
            // for one tick after X/Z slides off the upper step onto observed air.
            bot.blockAt = (pos) =>
              pos.y === 64 && pos.z >= 1
                ? block("air", pos, { boundingBox: "empty", diggable: false })
                : row.destBlock === "step_down_air" && pos.y === 63 && pos.z >= 1
                  ? block("stone", pos)
                  : origBlockAt(pos);
          }
        }
      };
      const result = await walkContinuation(adapter.actions, {
        waypoints: row.waypoints,
        maxDurationMs: row.maxDurationMs,
        ...(row.destBlock === "air" || row.destBlock === "step_down_air" ? { allowStepDown: true } : {}),
      });
      assert.equal(result.status, row.expectStatus, `${row.label}: ${result.summary}`);
      assert.equal(result.stopReason, row.expectStopReason, `${row.label}: ${result.summary}`);
      assert.equal(result.effectsKnown, row.expectEffectsKnown, `${row.label}: ${result.summary}`);
      assert.equal(result.observedOutcome, row.expectObservedOutcome, `${row.label}: ${result.summary}`);
      assert.equal(result.attribution, row.expectAttribution, `${row.label}: ${result.summary}`);
      await adapter.shutdown();
    });
  }
});

test("walk_waypoints checks landing clearance and support under a jump-apex ceiling", async (t) => {
  const landingFloor = { x: 0, y: 23, z: 1 };
  const cases = [
    { label: "ceiling above settled head", stopReason: null },
    { label: "low ceiling", obstacle: block("stone", { x: 0, y: 25, z: 1 }), stopReason: "blocked" },
    { label: "wall at landing feet", obstacle: block("stone", { x: 0, y: 24, z: 1 }), stopReason: "blocked" },
    { label: "hazard at apex head", obstacle: block("lava", { x: 0, y: 26, z: 1 }), stopReason: "hazard" },
    { label: "drop below a grazed ceiling", obstacle: block("air", landingFloor), stopReason: "edge" },
    { label: "unloaded floor below a grazed ceiling", unloadFloor: true, stopReason: "terrain_unknown" },
  ];
  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const transport = createActionTransport({
        position: { x: 0.5, y: 23, z: 0.5 },
        blocks: [
          ...floor({ x: 0, z: 0 }, { x: 0, z: 1 }, 22),
          block("stone", landingFloor),
          block("air", { x: 0, y: 26, z: 0 }),
          block("stone", { x: 0, y: 26, z: 1 }),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.moveSpeed = 0.08;
      const setPosition = bot.setPosition.bind(bot);
      bot.setPosition = (x, y, z) => {
        const landed = y === 24.25 && z >= 1.35;
        setPosition(x, landed ? 24 : y, z);
        if (landed) bot.entity.onGround = true;
      };
      const setControlState = bot.setControlState.bind(bot);
      bot.setControlState = (control, state) => {
        setControlState(control, state);
        if (control === "jump" && state && bot.getPosition().y === 23) {
          // Reveal any new obstruction or missing floor after preflight succeeds.
          if (row.obstacle !== undefined) bot.setBlock(row.obstacle);
          if (row.unloadFloor) bot.removeBlock(landingFloor);
          setPosition(0.5, 24.25, 0.8);
          bot.entity.onGround = false;
        }
      };
      const result = await walkContinuation(adapter.actions, {
        waypoints: [{ x: 0.5, y: 24, z: 1.5 }],
        allowStepUp: true,
        maxDurationMs: 1_500,
      });
      assert.ok(controlCalls(bot, "jump", true) > 0, result.summary);
      assert.equal(result.stopReason, row.stopReason, result.summary);
      if (row.stopReason === null) assert.equal(result.status, "completed", result.summary);
    });
  }
});

test("walk_waypoints tolerates vanilla jump-apex height above planned floor without weakening edge or hazard safety", async (t) => {
  const cases = [
    {
      label: "step-up onto flat continuation through y+0.25 jump apex completes",
      blocks: [
        ...floor({ x: 0, z: 0 }, { x: 0, z: 3 }, 64),
        block("grass_block", { x: 0, y: 65, z: 1 }),
        block("grass_block", { x: 0, y: 65, z: 2 }),
        block("grass_block", { x: 0, y: 65, z: 3 }),
      ],
      waypoints: [
        { x: 0.5, y: 66, z: 1.5 },
        { x: 0.5, y: 66, z: 2.5 },
      ],
      allowStepDown: false,
      apexY: 66.25,
      apexRange: [0.65, 1.85] as const,
      landY: 66,
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
    },
    {
      label: "consecutive 1-block step-ups through y+0.22 jump apex complete",
      blocks: [
        ...floor({ x: 0, z: 0 }, { x: 0, z: 3 }, 64),
        ...[0, 1, 2, 3].flatMap((z) => [68, 69].map((y) => block("air", { x: 0, y, z }))),
        block("grass_block", { x: 0, y: 65, z: 1 }),
        block("grass_block", { x: 0, y: 65, z: 2 }),
        block("grass_block", { x: 0, y: 66, z: 2 }),
        block("grass_block", { x: 0, y: 65, z: 3 }),
        block("grass_block", { x: 0, y: 66, z: 3 }),
      ],
      waypoints: [
        { x: 0.5, y: 66, z: 1.5 },
        { x: 0.5, y: 67, z: 2.5 },
      ],
      allowStepDown: false,
      apexY: 67.22,
      apexRange: [1.65, 2.25] as const,
      landY: 67,
      midStepRange: [0.65, 1.65] as const,
      midStepY: 66,
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
    },
    {
      label: "step-up into planned 1-block step-down across y+0.25 crest apex completes",
      blocks: [
        ...floor({ x: 0, z: 0 }, { x: 0, z: 3 }, 64),
        block("grass_block", { x: 0, y: 65, z: 1 }),
      ],
      waypoints: [
        { x: 0.5, y: 66, z: 1.5 },
        { x: 0.5, y: 65, z: 2.5 },
      ],
      allowStepDown: true,
      apexY: 66.25,
      apexRange: [0.65, 2.3] as const,
      landY: 65,
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
    },
    {
      label: "negative safety: jump apex before unplanned 1-block drop stops with edge when allowStepDown is false",
      blocks: [
        ...floor({ x: 0, z: 0 }, { x: 0, z: 3 }, 64),
        block("grass_block", { x: 0, y: 65, z: 1 }),
      ],
      waypoints: [
        { x: 0.5, y: 66, z: 1.5 },
        { x: 0.5, y: 66, z: 2.5 },
      ],
      allowStepDown: false,
      apexY: 66.25,
      apexRange: [0.65, 1.85] as const,
      landY: 66,
      expectStatus: "partial" as const,
      expectStopReason: "edge",
    },
    {
      label: "negative safety: jump apex before 2-block cliff stops with edge even when allowStepDown is true",
      blocks: [
        ...floor({ x: 0, z: 0 }, { x: 0, z: 3 }, 63),
        ...[0, 1, 2, 3].flatMap((z) => [67, 68].map((y) => block("air", { x: 0, y, z }))),
        block("stone", { x: 0, y: 64, z: 0 }),
        block("stone", { x: 0, y: 64, z: 1 }),
        block("grass_block", { x: 0, y: 65, z: 1 }),
      ],
      waypoints: [
        { x: 0.5, y: 66, z: 1.5 },
        { x: 0.5, y: 65, z: 2.5 },
      ],
      allowStepDown: true,
      apexY: 66.25,
      apexRange: [0.65, 1.85] as const,
      landY: 65,
      expectStatus: "partial" as const,
      expectStopReason: "edge",
    },
    {
      label: "negative safety: jump apex before lava hazard still stops with hazard",
      blocks: [
        ...floor({ x: 0, z: 0 }, { x: 0, z: 3 }, 64),
        block("grass_block", { x: 0, y: 65, z: 1 }),
        block("grass_block", { x: 0, y: 65, z: 2 }),
        block("lava", { x: 0, y: 66, z: 2 }, { boundingBox: "empty" }),
      ],
      waypoints: [
        { x: 0.5, y: 66, z: 1.5 },
        { x: 0.5, y: 66, z: 2.5 },
      ],
      allowStepDown: false,
      apexY: 66.25,
      apexRange: [0.65, 1.85] as const,
      landY: 66,
      expectStatus: "partial" as const,
      expectStopReason: "hazard",
    },
  ];
  for (const row of cases) {
    await t.test(row.label, async () => {
      const transport = createActionTransport({
        position: { x: 0.5, y: 65, z: 0.5 },
        blocks: row.blocks,
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.moveSpeed = 0.08;
      const setPosition = bot.setPosition.bind(bot);
      bot.setPosition = (x, _y, z) => {
        const inApex = z >= row.apexRange[0] && z <= row.apexRange[1];
        if (inApex) {
          setPosition(x, row.apexY, z);
          bot.entity.onGround = false;
        } else if (z > row.apexRange[1]) {
          setPosition(x, row.landY, z);
          bot.entity.onGround = true;
        } else if (row.midStepY !== undefined && row.midStepRange !== undefined && z >= row.midStepRange[0]) {
          setPosition(x, row.midStepY, z);
          bot.entity.onGround = true;
        } else {
          setPosition(x, 65, z);
          bot.entity.onGround = true;
        }
      };
      const origSetControl = bot.setControlState.bind(bot);
      bot.setControlState = (control: string, state: boolean) => {
        origSetControl(control, state);
        if (control === "jump" && state) {
          const pos = bot.getPosition();
          if (row.midStepY !== undefined && pos.y < row.midStepY) {
            bot.setPosition(pos.x, row.midStepY, pos.z);
          } else if (pos.y < row.apexY) {
            setPosition(pos.x, row.apexY, pos.z);
            bot.entity.onGround = false;
          }
        }
      };
      const result = await walkContinuation(adapter.actions, {
        waypoints: row.waypoints,
        allowStepUp: true,
        allowStepDown: row.allowStepDown,
        maxDurationMs: 2_500,
      });
      assert.equal(result.status, row.expectStatus, `${row.label}: ${result.summary}`);
      assert.equal(result.stopReason, row.expectStopReason, `${row.label}: ${result.summary}`);
      await adapter.shutdown();
    });
  }
});

test("walk_waypoints parallel ledge step-down allows bounded hitbox-supported descents while preserving cliff, fluid, and obstruction safety", async (t) => {
  type BlockSetter = (x: number, y: number, z: number, name: string, props?: Record<string, string>) => void;
  const stairWest = { facing: "west", half: "bottom", shape: "straight", waterlogged: "false" };
  const stairNorth = { facing: "north", half: "bottom", shape: "straight", waterlogged: "false" };
  const slabTop = { type: "top", waterlogged: "false" };
  const baseRoofBlocks = () => {
    const map = new Map<string, ReturnType<typeof block>>();
    for (let x = 92; x <= 97; x++) {
      for (let z = -252; z <= -248; z++) {
        for (let y = 65; y <= 71; y++) {
          map.set(
            `${x},${y},${z}`,
            block(y <= 66 ? "grass_block" : "air", { x, y, z }, y <= 66 ? {} : { boundingBox: "empty", diggable: false })
          );
        }
      }
    }
    const set: BlockSetter = (x, y, z, name, props) => {
      map.set(`${x},${y},${z}`, block(name, { x, y, z }, props === undefined ? {} : { props }));
    };
    set(95, 67, -250, "acacia_stairs", stairWest);
    set(94, 67, -250, "acacia_slab", slabTop);
    set(94, 68, -250, "acacia_stairs", stairWest);
    set(93, 68, -250, "acacia_slab", slabTop);
    set(93, 69, -251, "acacia_stairs", stairNorth);
    return { map, set };
  };

  const cases = [
    {
      label: "perched stair edge steps down east along adjacent stair strip (z=-250.01) including mid-air frame",
      start: { x: 94.83, y: 68.5, z: -250.01 },
      waypoint: { x: 95.83, y: 67.5, z: -250.01 },
      allowStepDown: true,
      midYAtX: [95.46, 68.0] as const,
      dropAtX: 95.70,
      airborneRange: [95.31, 95.45] as const,
      expectStatus: "completed" as const,
      expectStopReason: null,
    },
    {
      label: "perched south stair edge steps down east along adjacent stair strip (z=-248.97)",
      start: { x: 94.91, y: 68.5, z: -248.97 },
      waypoint: { x: 95.91, y: 67.5, z: -248.97 },
      allowStepDown: true,
      midYAtX: [95.25, 68.0] as const,
      dropAtX: 95.80,
      expectStatus: "completed" as const,
      expectStopReason: null,
    },
    {
      label: "upper stair tread steps down east past air column onto lower stair (y 69.5 -> 68.5)",
      start: { x: 93.57, y: 69.5, z: -250.07 },
      waypoint: { x: 94.57, y: 68.5, z: -250.07 },
      allowStepDown: true,
      dropAtX: 94.30,
      expectStatus: "completed" as const,
      expectStopReason: null,
    },
    {
      label: "negative safety: same perched stair ledge rejects with edge when allowStepDown is false",
      start: { x: 94.83, y: 68.5, z: -250.01 },
      waypoint: { x: 95.83, y: 68.5, z: -250.01 },
      allowStepDown: false,
      expectStatus: "rejected" as const,
      expectStopReason: "edge",
    },
    {
      label: "negative safety: cliff > 1.15m drop past stair strip rejects with edge even with allowStepDown",
      start: { x: 94.83, y: 68.5, z: -250.01 },
      waypoint: { x: 95.83, y: 67.5, z: -250.01 },
      allowStepDown: true,
      customize: (set: BlockSetter) => {
        set(95, 67, -250, "air");
      },
      expectStatus: "rejected" as const,
      expectStopReason: "edge",
    },
    {
      label: "negative safety: water in lower landing air column rejects with edge even with allowStepDown",
      start: { x: 94.83, y: 68.5, z: -250.01 },
      waypoint: { x: 95.83, y: 67.5, z: -250.01 },
      allowStepDown: true,
      customize: (set: BlockSetter) => {
        set(95, 67, -251, "water", { level: "0" });
        set(95, 68, -251, "water", { level: "0" });
      },
      expectStatus: "rejected" as const,
      expectStopReason: "edge",
    },
    {
      label: "negative safety: unloaded lower landing cell rejects with edge even with allowStepDown",
      start: { x: 94.83, y: 68.5, z: -250.01 },
      waypoint: { x: 95.83, y: 67.5, z: -250.01 },
      allowStepDown: true,
      customize: (set: BlockSetter) => {
        set(95, 67, -250, "acacia_slab", { type: "bottom", waterlogged: "false" });
      },
      deleteCells: ["95,67,-251"] as const,
      expectStatus: "rejected" as const,
      expectStopReason: "edge",
    },
    {
      label: "negative safety: hazardous lower support (magma_block) rejects with edge even with allowStepDown",
      start: { x: 94.83, y: 68.5, z: -250.01 },
      waypoint: { x: 95.83, y: 67.5, z: -250.01 },
      allowStepDown: true,
      customize: (set: BlockSetter) => {
        set(95, 67, -250, "magma_block");
      },
      expectStatus: "rejected" as const,
      expectStopReason: "edge",
    },
    {
      label: "negative safety: solid obstruction at lower landing rejects with edge even with allowStepDown",
      start: { x: 94.98, y: 68.5, z: -250.01 },
      waypoint: { x: 95.98, y: 67.5, z: -250.01 },
      allowStepDown: true,
      customize: (set: BlockSetter) => {
        set(96, 68, -250, "stone");
      },
      expectStatus: "rejected" as const,
      expectStopReason: "edge",
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async () => {
      const { map, set } = baseRoofBlocks();
      row.customize?.(set);
      if ("deleteCells" in row && row.deleteCells !== undefined) {
        for (const key of row.deleteCells) map.delete(key);
      }
      const transport = createActionTransport({
        position: row.start,
        blocks: [...map.values()],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.moveSpeed = 0.15;
      if (row.dropAtX !== undefined) {
        const setPosition = bot.setPosition.bind(bot);
        bot.setPosition = (x, _y, z) => {
          if (row.airborneRange !== undefined && x >= row.airborneRange[0] && x <= row.airborneRange[1]) {
            setPosition(x, row.start.y - 0.12, z);
            bot.entity.onGround = false;
          } else if (x >= row.dropAtX) {
            setPosition(x, row.waypoint.y, z);
            bot.entity.onGround = true;
          } else if ("midYAtX" in row && row.midYAtX !== undefined && x >= row.midYAtX[0]) {
            setPosition(x, row.midYAtX[1], z);
            bot.entity.onGround = true;
          } else {
            setPosition(x, row.start.y, z);
            bot.entity.onGround = true;
          }
        };
      }
      const result = await walkContinuation(adapter.actions, {
        waypoints: [row.waypoint],
        allowStepDown: row.allowStepDown,
        maxDurationMs: 2_500,
      });
      assert.equal(result.status, row.expectStatus, `${row.label}: ${result.summary}`);
      assert.equal(result.stopReason, row.expectStopReason, `${row.label}: ${result.summary}`);
      await adapter.shutdown();
    });
  }
});

test("INC-041: mid-walk stop=edge includes stopping position, ahead cell, and observed support evidence", async () => {
  const blocks = [
    block("stone", { x: 0, y: 63, z: 0 }),
    block("stone", { x: 1, y: 63, z: 0 }),
    block("air", { x: 2, y: 63, z: 0 }),
    block("air", { x: 2, y: 62, z: 0 }),
    block("air", { x: 2, y: 61, z: 0 }),
    block("air", { x: 0, y: 64, z: 0 }),
    block("air", { x: 1, y: 64, z: 0 }),
    block("air", { x: 2, y: 64, z: 0 }),
    block("air", { x: 0, y: 65, z: 0 }),
    block("air", { x: 1, y: 65, z: 0 }),
    block("air", { x: 2, y: 65, z: 0 }),
  ];
  const transport = createActionTransport({
    position: { x: 0.5, y: 64, z: 0.5 },
    blocks,
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = 0.2;
  const result = await walkContinuation(adapter.actions, {
    waypoints: [
      { x: 1.5, y: 64, z: 0.5 },
      { x: 2.5, y: 64, z: 0.5 },
    ],
    allowStepDown: false,
    maxDurationMs: 2_500,
  });
  assert.equal(result.stopReason, "edge", result.summary);
  assert.match(result.summary, /stop=edge \(pos=\([^)]+\) ahead \(2,64,0\) support=air\)/, result.summary);
  await adapter.shutdown();
});

test("INC-043: walk_waypoints holds jump continuously to climb out of shallow water onto a 1-block dry shore without breaking stall or dry-land semantics", async (t) => {
  const cases = [
    {
      label: "shallow water via entity.isInWater holds jump past y+0.6 auto-step threshold and climbs onto grass_block shore",
      useEntityInWater: true,
      waterFeetBlock: true,
      stalledInWater: false,
      expectStatus: "completed",
      expectStopReason: null,
      expectBackPressed: false,
    },
    {
      label: "shallow water via feet water block holds jump continuously even when entity.isInWater flag lags",
      useEntityInWater: false,
      waterFeetBlock: true,
      stalledInWater: false,
      expectStatus: "completed",
      expectStopReason: null,
      expectBackPressed: false,
    },
    {
      label: "negative: water climb blocked by wall without vertical progress still times out as blocked and releases controls",
      useEntityInWater: true,
      waterFeetBlock: true,
      stalledInWater: true,
      expectStatus: "failed",
      expectStopReason: "blocked",
      expectBackPressed: false,
    },
    {
      label: "negative: dry-land step-up still releases jump when airborne (no continuous air-jump hold)",
      useEntityInWater: false,
      waterFeetBlock: false,
      stalledInWater: false,
      expectStatus: "completed",
      expectStopReason: null,
      expectBackPressed: false,
      assertDryJumpReleasesMidAir: true,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const blocks = [
        block("dirt", { x: 113, y: 61, z: -243 }),
        block(row.waterFeetBlock ? "water" : "air", { x: 113, y: 62, z: -243 }, { boundingBox: "empty" }),
        block("air", { x: 113, y: 63, z: -243 }, { boundingBox: "empty" }),
        block("air", { x: 113, y: 64, z: -243 }, { boundingBox: "empty" }),
        block("dirt", { x: 113, y: 61, z: -244 }),
        block("grass_block", { x: 113, y: 62, z: -244 }),
        block("air", { x: 113, y: 63, z: -244 }, { boundingBox: "empty" }),
        block("air", { x: 113, y: 64, z: -244 }, { boundingBox: "empty" }),
      ];
      const transport = createActionTransport({
        position: { x: 113.5, y: 62, z: -242.7 },
        blocks,
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.moveSpeed = 0.12;
      if (row.useEntityInWater) {
        (bot.entity as Record<string, unknown>).isInWater = true;
      }
      let jumpHeld = false;
      let backPressed = false;
      let jumpReleasedWhileAirborne = false;
      const origSetControl = bot.setControlState.bind(bot);
      bot.setControlState = (control, state) => {
        if (control === "jump") {
          if (!state && jumpHeld && bot.entity.onGround === false) {
            jumpReleasedWhileAirborne = true;
          }
          jumpHeld = state;
        }
        if (control === "back" && state) backPressed = true;
        origSetControl(control, state);
      };
      let curY = 62;
      let curZ = -242.7;
      const origSetPos = bot.setPosition.bind(bot);
      bot.setPosition = (x, _y, z) => {
        if (row.waterFeetBlock) {
          if (row.stalledInWater) {
            (bot.entity as Record<string, unknown>).isCollidedHorizontally = true;
            curY = 62;
            curZ = -242.7;
            origSetPos(113.5, curY, curZ);
            bot.entity.onGround = true;
            return;
          }
          if (curY < 63) {
            if (jumpHeld) {
              const nextY = Math.min(63, curY + 0.16);
              const cleared = nextY >= 63;
              (bot.entity as Record<string, unknown>).isCollidedHorizontally = !cleared;
              (bot.entity as Record<string, unknown>).isInWater = !cleared && row.useEntityInWater;
              curY = nextY;
              curZ = cleared ? Math.max(-243.5, curZ - 0.18) : -242.7;
              origSetPos(113.5, curY, curZ);
              bot.entity.onGround = cleared;
            } else {
              // Releasing jump in water sinks back to the riverbed (reproducing live stall).
              (bot.entity as Record<string, unknown>).isCollidedHorizontally = true;
              curY = 62;
              curZ = -242.7;
              origSetPos(113.5, curY, curZ);
              bot.entity.onGround = true;
            }
            return;
          }
          (bot.entity as Record<string, unknown>).isInWater = false;
          (bot.entity as Record<string, unknown>).isCollidedHorizontally = false;
          curY = 63;
          curZ = z;
          origSetPos(x, curY, curZ);
          bot.entity.onGround = true;
          return;
        }
        // Dry-land 1-block jump arc
        const nextZ = z;
        if (nextZ > -243.0) {
          const midAir = jumpHeld || curY > 62;
          curY = midAir ? Math.min(63, curY + 0.45) : 62;
          curZ = nextZ;
          origSetPos(x, curY, curZ);
          bot.entity.onGround = curY === 62;
        } else {
          curY = 63;
          curZ = nextZ;
          origSetPos(x, curY, curZ);
          bot.entity.onGround = true;
        }
      };
      const result = await walkContinuation(adapter.actions, {
        waypoints: [{ x: 113.5, y: 63, z: -243.5 }],
        allowStepUp: true,
        maxDurationMs: 2_500,
      });
      assert.equal(result.status, row.expectStatus, `${row.label}: ${result.summary}`);
      assert.equal(result.stopReason, row.expectStopReason, `${row.label}: ${result.summary}`);
      assert.equal(backPressed, row.expectBackPressed, `${row.label}: unexpected back control`);
      assert.equal(result.controlState?.releaseConfirmed, true, `${row.label}: controls not released`);
      if ("assertDryJumpReleasesMidAir" in row && row.assertDryJumpReleasesMidAir) {
        assert.equal(jumpReleasedWhileAirborne, true, `${row.label}: dry jump should release mid-air`);
      }
      await adapter.shutdown();
    });
  }
});

test("walk_waypoints can leave a starting wall scrape without crossing a wall", async (t) => {
  const cases = [
    { label: "clears a corner at rounded x=71.70 to the west", x: 71.704, toX: 70.7, toZ: -241.97, stop: null },
    { label: "clears the same corner to the south", x: 71.704, toX: 71.704, toZ: -240.97, stop: null },
    { label: "slides out along the grazed face", x: 72.55, toX: 73.55, toZ: -241.65, stop: null },
    { label: "slides parallel until the footprint clears", x: 72.55, toX: 73.55, toZ: -241.97, stop: null },
    { label: "slides out while supported by the adjacent ledge", x: 72.1, toX: 73.55, toZ: -241.97,
      overhang: true, stop: null },
    { label: "finishes clearing the scrape across a waypoint handoff", x: 72.55, viaZ: -241.695,
      toX: 72.55, toZ: -240.95, stop: null },
    { label: "turning back into the same wall is blocked", x: 72.55, viaZ: -241.55,
      toX: 72.55, toZ: -243.5, stop: "blocked" },
    { label: "moves away from the east face", x: 73.28, z: -242.5, toX: 73.45, toZ: -241.55, stop: null },
    { label: "moves away from the north face", x: 72.5, z: -243.29, toX: 73.05, toZ: -243.48, stop: null },
    { label: "stays against the wall at the destination", x: 72.55, toX: 72.85, toZ: -241.97, stop: "blocked" },
    { label: "crosses the wall to a clear destination", x: 72.55, toX: 72.55, toZ: -243.5, stop: "blocked" },
    { label: "center already inside a solid wall", x: 72.55, z: -242.5, toX: 72.55, toZ: -241.5, stop: "blocked" },
    { label: "cuts deeper into a corner before clearing it", x: 71.704, toX: 72.5, toZ: -241.5, stop: "blocked" },
    { label: "a second wall blocks the exit", x: 72.55, toX: 73.55, toZ: -241.65,
      extra: "stone_bricks", stop: "blocked" },
    { label: "fire blocks the exit", x: 72.55, toX: 73.55, toZ: -241.65, extra: "fire", stop: "hazard" },
  ] as const;
  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const transport = createActionTransport({
        position: { x: row.x, y: 66, z: "z" in row ? row.z : -241.97 },
        blocks: [
          ...floor({ x: 70, z: -244 }, { x: 74, z: -240 }, 65),
          block("cobblestone", { x: 72, y: 66, z: -243 }),
          ...("overhang" in row ? [block("air", { x: 72, y: 65, z: -242 })] : []),
          ...("extra" in row ? [block(row.extra, { x: 73, y: 66, z: -242 })] : []),
        ],
      });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.moveSpeed = "viaZ" in row ? 0.085 : 0.1;
      const result = await adapter.actions.walkWaypoints({
        waypoints: [
          ...("viaZ" in row ? [{ x: row.x, y: 66, z: row.viaZ }] : []),
          { x: row.toX, y: 66, z: row.toZ },
        ],
      });
      assert.equal(result.stopReason, row.stop, result.summary);
      if (row.stop === null) {
        assert.equal(result.status, "completed", result.summary);
        assert.equal(result.waypointProgress?.reached, "viaZ" in row ? 2 : 1, result.summary);
      } else if ("viaZ" in row) {
        assert.deepEqual(result.waypointProgress, { reached: 1, total: 2 }, result.summary);
        assert.ok(bot.getPosition().z >= -241.7, result.summary);
      } else {
        if ("extra" in row) assert.ok(result.summary.includes(`${row.extra} at (73,66,-242)`), result.summary);
        assert.equal(controlCalls(bot, "forward", true), 0, result.summary);
      }
    });
  }
});

test("INC-049: walk_waypoints preflight blocked reports exact obstructing block and coordinates", async (t) => {
  const cases = [
    {
      label: "solid bedrock at ahead foot cell reports exact obstructing block and coordinates",
      blocks: [
        block("deepslate", { x: 0, y: -60, z: 0 }),
        block("air", { x: 0, y: -59, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 0, y: -58, z: 0 }, { boundingBox: "empty" }),
        block("deepslate", { x: 1, y: -60, z: 0 }),
        block("bedrock", { x: 1, y: -59, z: 0 }),
        block("air", { x: 1, y: -58, z: 0 }, { boundingBox: "empty" }),
      ],
      start: { x: 0.5, y: -59, z: 0.5 },
      waypoint: { x: 1.5, y: -59, z: 0.5 },
      allowStepUp: false,
      expectedMatch: /the first waypoint is not safely reachable: blocked \(pos=\(0\.50,-59\.00,0\.50\) obstructed by bedrock at \(1,-59,0\)\)/,
    },
    {
      label: "low deepslate ceiling blocking step-up reports ceiling cell and block name",
      blocks: [
        block("deepslate", { x: 0, y: -60, z: 0 }),
        block("air", { x: 0, y: -59, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 0, y: -58, z: 0 }, { boundingBox: "empty" }),
        block("deepslate", { x: 0, y: -57, z: 0 }),
        block("deepslate", { x: 1, y: -59, z: 0 }),
        block("air", { x: 1, y: -58, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 1, y: -57, z: 0 }, { boundingBox: "empty" }),
      ],
      start: { x: 0.5, y: -59, z: 0.5 },
      waypoint: { x: 1.5, y: -58, z: 0.5 },
      allowStepUp: true,
      expectedMatch: /the first waypoint is not safely reachable: blocked \(pos=\(0\.50,-59\.00,0\.50\) obstructed by deepslate at \(0,-57,0\)\)/,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const transport = createActionTransport({
        position: row.start,
        blocks: row.blocks,
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      const result = await walkContinuation(adapter.actions, {
        waypoints: [row.waypoint],
        allowStepUp: row.allowStepUp,
        maxDurationMs: 1_500,
      });
      assert.equal(result.status, "rejected", result.summary);
      assert.equal(result.stopReason, "blocked", result.summary);
      assert.match(result.summary, row.expectedMatch, result.summary);
      assert.equal(bot.calls.filter((call) => call.method === "setControlState").length, 0);
      await adapter.shutdown();
    });
  }
});

test("INC-059: walk_waypoints preflight and mid-walk hazard stops report exact hazard block and coordinates", async (t) => {
  const preflightCases = [
    {
      label: "standing in fire stepping through adjacent fire reports ahead hazard block and coordinates",
      blocks: [
        block("netherrack", { x: 17, y: 61, z: -38 }),
        block("fire", { x: 17, y: 62, z: -38 }, { boundingBox: "empty" }),
        block("air", { x: 17, y: 63, z: -38 }, { boundingBox: "empty" }),
        block("netherrack", { x: 18, y: 61, z: -38 }),
        block("fire", { x: 18, y: 62, z: -38 }, { boundingBox: "empty" }),
        block("air", { x: 18, y: 63, z: -38 }, { boundingBox: "empty" }),
        block("netherrack", { x: 19, y: 61, z: -38 }),
        block("air", { x: 19, y: 62, z: -38 }, { boundingBox: "empty" }),
        block("air", { x: 19, y: 63, z: -38 }, { boundingBox: "empty" }),
      ],
      start: { x: 17.5, y: 62, z: -37.5 },
      waypoint: { x: 19.5, y: 62, z: -37.5 },
      expectedMatch: /the first waypoint is not safely reachable: hazard \(pos=\(17\.50,62\.00,-37\.50\) hazard fire at \(18,62,-38\)\)/,
    },
    {
      label: "ahead lava obstruction reports hazard block and coordinates",
      blocks: [
        block("netherrack", { x: 17, y: 61, z: -38 }),
        block("air", { x: 17, y: 62, z: -38 }, { boundingBox: "empty" }),
        block("air", { x: 17, y: 63, z: -38 }, { boundingBox: "empty" }),
        block("netherrack", { x: 18, y: 61, z: -38 }),
        block("lava", { x: 18, y: 62, z: -38 }, { boundingBox: "empty" }),
        block("air", { x: 18, y: 63, z: -38 }, { boundingBox: "empty" }),
      ],
      start: { x: 17.5, y: 62, z: -37.5 },
      waypoint: { x: 18.5, y: 62, z: -37.5 },
      expectedMatch: /the first waypoint is not safely reachable: hazard \(pos=\(17\.50,62\.00,-37\.50\) hazard lava at \(18,62,-38\)\)/,
    },
    {
      label: "ahead magma_block floor surface reports hazard block and coordinates",
      blocks: [
        block("netherrack", { x: 17, y: 61, z: -38 }),
        block("air", { x: 17, y: 62, z: -38 }, { boundingBox: "empty" }),
        block("air", { x: 17, y: 63, z: -38 }, { boundingBox: "empty" }),
        block("magma_block", { x: 18, y: 61, z: -38 }),
        block("air", { x: 18, y: 62, z: -38 }, { boundingBox: "empty" }),
        block("air", { x: 18, y: 63, z: -38 }, { boundingBox: "empty" }),
      ],
      start: { x: 17.5, y: 62, z: -37.5 },
      waypoint: { x: 18.5, y: 62, z: -37.5 },
      expectedMatch: /the first waypoint is not safely reachable: hazard \(pos=\(17\.50,62\.00,-37\.50\) hazard magma_block at \(18,61,-38\)\)/,
    },
  ] as const;

  for (const row of preflightCases) {
    await t.test(row.label, async () => {
      const transport = createActionTransport({
        position: row.start,
        blocks: row.blocks,
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      const result = await walkContinuation(adapter.actions, {
        waypoints: [row.waypoint],
        maxDurationMs: 1_500,
      });
      assert.equal(result.status, "rejected", result.summary);
      assert.equal(result.stopReason, "hazard", result.summary);
      assert.match(result.summary, row.expectedMatch, result.summary);
      assert.equal(bot.calls.filter((call) => call.method === "setControlState").length, 0);
      await adapter.shutdown();
    });
  }

  const midWalkCases = [
    {
      label: "mid-walk fire ahead reports exact hazard block and coordinates",
      blocks: [
        block("netherrack", { x: 0, y: 63, z: 0 }),
        block("air", { x: 0, y: 64, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty" }),
        block("netherrack", { x: 1, y: 63, z: 0 }),
        block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 1, y: 65, z: 0 }, { boundingBox: "empty" }),
        block("netherrack", { x: 2, y: 63, z: 0 }),
        block("fire", { x: 2, y: 64, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 2, y: 65, z: 0 }, { boundingBox: "empty" }),
      ],
      start: { x: 0.5, y: 64, z: 0.5 },
      waypoints: [
        { x: 1.5, y: 64, z: 0.5 },
        { x: 2.5, y: 64, z: 0.5 },
      ],
      allowStepDown: false,
      allowStepUp: false,
      airborneApexY: null as number | null,
      expectedMatch: /stop=hazard \(pos=\(1\.\d{2},64\.00,0\.50\) hazard fire at \(2,64,0\)\)/,
    },
    {
      label: "mid-walk approachingStepDown onto lower magma_block uses matching step-down probe",
      blocks: [
        block("netherrack", { x: 0, y: 63, z: 0 }),
        block("air", { x: 0, y: 64, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty" }),
        block("netherrack", { x: 1, y: 63, z: 0 }),
        block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 1, y: 65, z: 0 }, { boundingBox: "empty" }),
        block("magma_block", { x: 2, y: 62, z: 0 }),
        block("air", { x: 2, y: 63, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 2, y: 64, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 2, y: 65, z: 0 }, { boundingBox: "empty" }),
      ],
      start: { x: 0.5, y: 64, z: 0.5 },
      waypoints: [
        { x: 1.5, y: 64, z: 0.5 },
        { x: 2.5, y: 63, z: 0.5 },
      ],
      allowStepDown: true,
      allowStepUp: false,
      airborneApexY: null as number | null,
      expectedMatch: /stop=hazard \(pos=\(1\.\d{2},64\.00,0\.50\) hazard magma_block at \(2,62,0\)\)/,
    },
    {
      label: "mid-walk jumpSettleY ceiling graze probes settled floor hazard and reports magma_block",
      blocks: [
        block("netherrack", { x: 0, y: 63, z: 0 }),
        block("air", { x: 0, y: 64, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 0, y: 66, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 0, y: 67, z: 0 }, { boundingBox: "empty" }),
        block("netherrack", { x: 1, y: 64, z: 0 }),
        block("air", { x: 1, y: 65, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 1, y: 66, z: 0 }, { boundingBox: "empty" }),
        block("netherrack", { x: 1, y: 67, z: 0 }),
        block("magma_block", { x: 2, y: 64, z: 0 }),
        block("air", { x: 2, y: 65, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 2, y: 66, z: 0 }, { boundingBox: "empty" }),
        block("netherrack", { x: 2, y: 67, z: 0 }),
      ],
      start: { x: 0.5, y: 64, z: 0.5 },
      waypoints: [
        { x: 1.5, y: 65, z: 0.5 },
        { x: 2.5, y: 65, z: 0.5 },
      ],
      allowStepDown: false,
      allowStepUp: true,
      airborneApexY: 65.25,
      expectedMatch: /stop=hazard \(pos=\(1\.\d{2},65\.25,0\.50\) hazard magma_block at \(2,64,0\)\)/,
    },
  ] as const;

  for (const row of midWalkCases) {
    await t.test(row.label, async () => {
      const transport = createActionTransport({
        position: row.start,
        blocks: row.blocks,
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      if (row.airborneApexY !== null) {
        const apexY = row.airborneApexY;
        const origSetPos = bot.setPosition.bind(bot);
        bot.setPosition = (x, y, z) => {
          if (x >= 1.1) {
            origSetPos(1.55, apexY, z);
            bot.entity.onGround = false;
            return;
          }
          origSetPos(x, y, z);
        };
      }
      const result = await walkContinuation(adapter.actions, {
        waypoints: [...row.waypoints],
        allowStepDown: row.allowStepDown,
        allowStepUp: row.allowStepUp,
        maxDurationMs: 1_500,
      });
      assert.equal(result.stopReason, "hazard", result.summary);
      assert.match(result.summary, row.expectedMatch, result.summary);
      await adapter.shutdown();
    });
  }
});

test("INC-065: walk_waypoints allows escaping already-occupied fire or magma_block to a safe waypoint while still blocking new hazards", async (t) => {
  const cases = [
    {
      label: "standing in fire at (17.48,63,-35.40) walks W to safe (16.5,63,-35.5)",
      blocks: [
        block("netherrack", { x: 17, y: 62, z: -36 }),
        block("fire", { x: 17, y: 63, z: -36 }, { boundingBox: "empty" }),
        block("air", { x: 17, y: 64, z: -36 }, { boundingBox: "empty" }),
        block("netherrack", { x: 16, y: 62, z: -36 }),
        block("air", { x: 16, y: 63, z: -36 }, { boundingBox: "empty" }),
        block("air", { x: 16, y: 64, z: -36 }, { boundingBox: "empty" }),
      ],
      start: { x: 17.48, y: 63, z: -35.4 },
      waypoints: [{ x: 16.5, y: 63, z: -35.5 }],
      expectStatus: "completed",
      expectStopReason: null,
      expectMatch: /1\/1 reached/,
    },
    {
      label: "standing on magma_block near west edge walks E to safe (18.5,63,-35.5)",
      blocks: [
        block("magma_block", { x: 17, y: 62, z: -36 }),
        block("air", { x: 17, y: 63, z: -36 }, { boundingBox: "empty" }),
        block("air", { x: 17, y: 64, z: -36 }, { boundingBox: "empty" }),
        block("netherrack", { x: 18, y: 62, z: -36 }),
        block("air", { x: 18, y: 63, z: -36 }, { boundingBox: "empty" }),
        block("air", { x: 18, y: 64, z: -36 }, { boundingBox: "empty" }),
      ],
      start: { x: 17.2, y: 63, z: -35.5 },
      waypoints: [{ x: 18.5, y: 63, z: -35.5 }],
      expectStatus: "completed",
      expectStopReason: null,
      expectMatch: /1\/1 reached/,
    },
    {
      label: "standing on magma_block still rejects walking onto adjacent magma_block with exact hazard coords",
      blocks: [
        block("magma_block", { x: 17, y: 62, z: -36 }),
        block("air", { x: 17, y: 63, z: -36 }, { boundingBox: "empty" }),
        block("air", { x: 17, y: 64, z: -36 }, { boundingBox: "empty" }),
        block("magma_block", { x: 18, y: 62, z: -36 }),
        block("air", { x: 18, y: 63, z: -36 }, { boundingBox: "empty" }),
        block("air", { x: 18, y: 64, z: -36 }, { boundingBox: "empty" }),
        block("netherrack", { x: 19, y: 62, z: -36 }),
        block("air", { x: 19, y: 63, z: -36 }, { boundingBox: "empty" }),
        block("air", { x: 19, y: 64, z: -36 }, { boundingBox: "empty" }),
      ],
      start: { x: 17.2, y: 63, z: -35.5 },
      waypoints: [{ x: 19.2, y: 63, z: -35.5 }],
      expectStatus: "rejected",
      expectStopReason: "hazard",
      expectMatch: /the first waypoint is not safely reachable: hazard \(pos=\(17\.20,63\.00,-35\.50\) hazard magma_block at \(18,62,-36\)\)/,
    },
    {
      label: "standing in fire still rejects walking into adjacent lava with exact lava coords",
      blocks: [
        block("netherrack", { x: 17, y: 62, z: -36 }),
        block("fire", { x: 17, y: 63, z: -36 }, { boundingBox: "empty" }),
        block("air", { x: 17, y: 64, z: -36 }, { boundingBox: "empty" }),
        block("netherrack", { x: 18, y: 62, z: -36 }),
        block("lava", { x: 18, y: 63, z: -36 }, { boundingBox: "empty" }),
        block("air", { x: 18, y: 64, z: -36 }, { boundingBox: "empty" }),
        block("netherrack", { x: 19, y: 62, z: -36 }),
        block("air", { x: 19, y: 63, z: -36 }, { boundingBox: "empty" }),
        block("air", { x: 19, y: 64, z: -36 }, { boundingBox: "empty" }),
      ],
      start: { x: 17.48, y: 63, z: -35.4 },
      waypoints: [{ x: 19.48, y: 63, z: -35.4 }],
      expectStatus: "rejected",
      expectStopReason: "hazard",
      expectMatch: /the first waypoint is not safely reachable: hazard \(pos=\(17\.48,63\.00,-35\.40\) hazard lava at \(18,63,-36\)\)/,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const transport = createActionTransport({
        position: row.start,
        blocks: row.blocks,
      });
      const adapter = createActionAdapter(transport);
      await startActionAdapter(adapter, transport);
      const result = await walkContinuation(adapter.actions, {
        waypoints: [...row.waypoints],
        maxDurationMs: 1_500,
      });
      assert.equal(result.status, row.expectStatus, `${row.label}: ${result.summary}`);
      assert.equal(result.stopReason, row.expectStopReason, `${row.label}: ${result.summary}`);
      assert.match(result.summary, row.expectMatch, `${row.label}: ${result.summary}`);
      await adapter.shutdown();
    });
  }
});

test("walk_waypoints allows post-step-down airborne settling onto flat follow-up waypoints while keeping drop, hazard, wall, and ceiling bounds (INC-070)", async (t) => {
  const eastBaseBlocks = [
    block("grass_block", { x: 108, y: 67, z: -267 }),
    ...[68, 69, 70].map((y) => block("air", { x: 108, y, z: -267 }, { boundingBox: "empty" })),
    block("grass_block", { x: 109, y: 66, z: -267 }),
    ...[67, 68, 69, 70].map((y) => block("air", { x: 109, y, z: -267 }, { boundingBox: "empty" })),
  ];
  const eastFlatTarget = [
    block("grass_block", { x: 110, y: 66, z: -267 }),
    ...[67, 68, 69].map((y) => block("air", { x: 110, y, z: -267 }, { boundingBox: "empty" })),
  ];
  const westBlocks = [
    block("grass_block", { x: 96, y: 67, z: -270 }),
    ...[68, 69, 70].map((y) => block("air", { x: 96, y, z: -270 }, { boundingBox: "empty" })),
    block("grass_block", { x: 95, y: 66, z: -270 }),
    ...[67, 68, 69, 70].map((y) => block("air", { x: 95, y, z: -270 }, { boundingBox: "empty" })),
    block("grass_block", { x: 94, y: 66, z: -270 }),
    ...[67, 68, 69].map((y) => block("air", { x: 94, y, z: -270 }, { boundingBox: "empty" })),
  ];

  const cases = [
    {
      label: "R79 East step-down settling at y=67.23 onto flat follow-up completes on early turn (INC-070)",
      blocks: [...eastBaseBlocks, ...eastFlatTarget],
      start: { x: 108.5, y: 68, z: -266.5 },
      waypoints: [
        { x: 109.5, y: 67, z: -266.5 },
        { x: 110.5, y: 67, z: -266.5 },
      ],
      allowStepDown: true,
      allowStepUp: false,
      moveSpeed: 0.15,
      airborneY: (x: number) => (x < 109.3 ? { y: 68, onGround: true } : x < 109.75 ? { y: 67.23, onGround: false } : { y: 67, onGround: true }),
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
      expectReached: 2,
    },
    {
      label: "R78 West step-down settling at y=67.23 onto flat follow-up completes (INC-070)",
      blocks: westBlocks,
      start: { x: 96.5, y: 68, z: -269.5 },
      waypoints: [
        { x: 95.5, y: 67, z: -269.5 },
        { x: 94.5, y: 67, z: -269.5 },
      ],
      allowStepDown: true,
      allowStepUp: false,
      moveSpeed: 0.25,
      airborneY: (x: number) => (x > 95.7 ? { y: 68, onGround: true } : x > 95.2 ? { y: 67.23, onGround: false } : { y: 67, onGround: true }),
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
      expectReached: 2,
    },
    {
      label: "consecutive 1-block step-downs (68 -> 67 -> 66) settling through y=67.23 on early turn complete (INC-070)",
      blocks: [
        ...eastBaseBlocks,
        block("grass_block", { x: 110, y: 65, z: -267 }),
        ...[66, 67, 68, 69].map((y) => block("air", { x: 110, y, z: -267 }, { boundingBox: "empty" })),
      ],
      start: { x: 108.5, y: 68, z: -266.5 },
      waypoints: [
        { x: 109.5, y: 67, z: -266.5 },
        { x: 110.5, y: 66, z: -266.5 },
      ],
      allowStepDown: true,
      allowStepUp: false,
      moveSpeed: 0.15,
      airborneY: (x: number) => (x < 109.3 ? { y: 68, onGround: true } : x < 109.75 ? { y: 67.23, onGround: false } : x < 110.3 ? { y: 67, onGround: true } : { y: 66, onGround: true }),
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
      expectReached: 2,
    },
    {
      label: "negative safety: early turn at y=67.23 does not grant step-down onto unrequested 1-block drop on flat follow-up",
      blocks: [
        ...eastBaseBlocks,
        block("grass_block", { x: 110, y: 65, z: -267 }),
        ...[66, 67, 68, 69].map((y) => block("air", { x: 110, y, z: -267 }, { boundingBox: "empty" })),
      ],
      start: { x: 108.5, y: 68, z: -266.5 },
      waypoints: [
        { x: 109.5, y: 67, z: -266.5 },
        { x: 110.5, y: 67, z: -266.5 },
      ],
      allowStepDown: true,
      allowStepUp: false,
      moveSpeed: 0.15,
      settleOnStop: true,
      airborneY: (x: number) => (x < 109.3 ? { y: 68, onGround: true } : x < 109.75 ? { y: 67.23, onGround: false } : { y: 67, onGround: true }),
      expectStatus: "partial" as const,
      expectStopReason: "edge" as string | null,
      expectReached: 1,
      expectEndY: 67,
    },
    {
      label: "negative safety: post-step-down settling at y=67.23 still stops with edge before unrequested drop",
      blocks: [
        ...eastBaseBlocks,
        block("grass_block", { x: 110, y: 65, z: -267 }),
        ...[66, 67, 68, 69].map((y) => block("air", { x: 110, y, z: -267 }, { boundingBox: "empty" })),
      ],
      start: { x: 108.5, y: 68, z: -266.5 },
      waypoints: [
        { x: 109.5, y: 67, z: -266.5 },
        { x: 110.5, y: 67, z: -266.5 },
      ],
      allowStepDown: true,
      allowStepUp: false,
      moveSpeed: 0.25,
      airborneY: (x: number) => (x < 109.3 ? { y: 68, onGround: true } : x < 109.75 ? { y: 67.23, onGround: false } : { y: 67, onGround: true }),
      expectStatus: "partial" as const,
      expectStopReason: "edge" as string | null,
      expectReached: 1,
    },
    {
      label: "negative safety: post-step-down settling at y=67.23 still stops with hazard before fire",
      blocks: [
        ...eastBaseBlocks,
        block("netherrack", { x: 110, y: 66, z: -267 }),
        block("fire", { x: 110, y: 67, z: -267 }, { boundingBox: "empty" }),
        ...[68, 69].map((y) => block("air", { x: 110, y, z: -267 }, { boundingBox: "empty" })),
      ],
      start: { x: 108.5, y: 68, z: -266.5 },
      waypoints: [
        { x: 109.5, y: 67, z: -266.5 },
        { x: 110.5, y: 67, z: -266.5 },
      ],
      allowStepDown: true,
      allowStepUp: false,
      moveSpeed: 0.25,
      airborneY: (x: number) => (x < 109.3 ? { y: 68, onGround: true } : x < 109.75 ? { y: 67.23, onGround: false } : { y: 67, onGround: true }),
      expectStatus: "partial" as const,
      expectStopReason: "hazard" as string | null,
      expectReached: 1,
    },
    {
      label: "negative safety: post-step-down settling at y=67.23 still stops with blocked before solid wall",
      blocks: [
        ...eastBaseBlocks,
        block("grass_block", { x: 110, y: 66, z: -267 }),
        block("stone", { x: 110, y: 67, z: -267 }),
        block("stone", { x: 110, y: 68, z: -267 }),
      ],
      start: { x: 108.5, y: 68, z: -266.5 },
      waypoints: [
        { x: 109.5, y: 67, z: -266.5 },
        { x: 110.5, y: 67, z: -266.5 },
      ],
      allowStepDown: true,
      allowStepUp: false,
      moveSpeed: 0.25,
      airborneY: (x: number) => (x < 109.3 ? { y: 68, onGround: true } : x < 109.75 ? { y: 67.23, onGround: false } : { y: 67, onGround: true }),
      expectStatus: "partial" as const,
      expectStopReason: "blocked" as string | null,
      expectReached: 1,
    },
    {
      label: "negative safety: airborne above settle margin (y=67.55 > 67.40) on flat follow-up still stops with edge",
      blocks: [...eastBaseBlocks, ...eastFlatTarget],
      start: { x: 108.5, y: 68, z: -266.5 },
      waypoints: [
        { x: 109.5, y: 67, z: -266.5 },
        { x: 110.5, y: 67, z: -266.5 },
      ],
      allowStepDown: true,
      allowStepUp: false,
      moveSpeed: 0.15,
      airborneY: (x: number) => (x < 109.3 ? { y: 68, onGround: true } : x < 109.6 ? { y: 67.23, onGround: false } : { y: 67.55, onGround: false }),
      expectStatus: "partial" as const,
      expectStopReason: "edge" as string | null,
      expectReached: 1,
    },
    {
      label: "negative safety: flat-only walk (allowStepDown=false, allowStepUp=false) airborne at y=67.23 still stops with edge",
      blocks: [
        block("grass_block", { x: 108, y: 66, z: -267 }),
        ...[67, 68, 69].map((y) => block("air", { x: 108, y, z: -267 }, { boundingBox: "empty" })),
        block("grass_block", { x: 109, y: 66, z: -267 }),
        ...[67, 68, 69].map((y) => block("air", { x: 109, y, z: -267 }, { boundingBox: "empty" })),
        ...eastFlatTarget,
      ],
      start: { x: 108.5, y: 67, z: -266.5 },
      waypoints: [
        { x: 109.5, y: 67, z: -266.5 },
        { x: 110.5, y: 67, z: -266.5 },
      ],
      allowStepDown: false,
      allowStepUp: false,
      moveSpeed: 0.15,
      airborneY: (x: number) => (x < 109.3 ? { y: 67, onGround: true } : { y: 67.23, onGround: false }),
      expectStatus: "partial" as const,
      expectStopReason: "edge" as string | null,
      expectReached: 0,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const transport = createActionTransport({
        position: row.start,
        blocks: row.blocks,
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.moveSpeed = row.moveSpeed;
      const setPosition = bot.setPosition.bind(bot);
      let settledByGravity = false;
      bot.setPosition = (x, _y, z) => {
        const state = settledByGravity ? { y: 67, onGround: true } : row.airborneY(x);
        setPosition(x, state.y, z);
        bot.entity.onGround = state.onGround;
      };
      if ("settleOnStop" in row && row.settleOnStop) {
        const setControl = bot.setControlState.bind(bot);
        bot.setControlState = (control: string, held: boolean) => {
          setControl(control, held);
          if (control === "forward" && !held && !bot.entity.onGround && bot.getPosition().x >= 109.3) {
            settledByGravity = true;
            const pos = bot.getPosition();
            setPosition(pos.x, 67, pos.z);
            bot.entity.onGround = true;
          }
        };
      }
      const result = await walkContinuation(adapter.actions, {
        waypoints: [...row.waypoints],
        allowStepDown: row.allowStepDown,
        allowStepUp: row.allowStepUp,
        maxDurationMs: 2_500,
      });
      assert.equal(result.status, row.expectStatus, `${row.label}: ${result.summary}`);
      assert.equal(result.stopReason, row.expectStopReason, `${row.label}: ${result.summary}`);
      assert.equal(result.waypointProgress?.reached, row.expectReached, `${row.label}: ${result.summary}`);
      if ("expectEndY" in row) {
        assert.equal(bot.getPosition().y, row.expectEndY, `${row.label}: expected grounded landing before stop`);
      }
      await adapter.shutdown();
    });
  }
});

test("walk_waypoints mid-walk stop=blocked reports observed obstruction block and coordinates (INC-077)", async (t) => {
  const cases = [
    {
      label: "mid-walk wall obstruction reports cobblestone block and coordinate",
      start: { x: 79.5, y: 67, z: -237.5 },
      blocks: [
        ...floor({ x: 77, z: -238 }, { x: 80, z: -235 }, 66),
        block("cobblestone", { x: 78, y: 67, z: -236 }),
        block("cobblestone", { x: 78, y: 68, z: -236 }),
      ],
      waypoints: [
        { x: 78.5, y: 67, z: -237.5 },
        { x: 78.5, y: 67, z: -235.5 },
      ],
      stallAfterFirst: false,
      expectObstruction: "obstructed by cobblestone at (78,67,-236)",
    },
    {
      label: "mid-walk fence obstruction reports acacia_fence block and coordinate",
      start: { x: 73.5, y: 66, z: -233.5 },
      blocks: [
        ...floor({ x: 72, z: -237 }, { x: 74, z: -233 }, 65),
        block("acacia_fence", { x: 73, y: 66, z: -236 }),
      ],
      waypoints: [
        { x: 73.5, y: 66, z: -234.5 },
        { x: 73.5, y: 66, z: -236.5 },
      ],
      stallAfterFirst: false,
      expectObstruction: "obstructed by acacia_fence at (73,66,-236)",
    },
    {
      label: "negative: mid-walk stall in clear air does not fabricate an obstruction",
      start: { x: 73.5, y: 66, z: -233.5 },
      blocks: [
        ...floor({ x: 72, z: -237 }, { x: 74, z: -233 }, 65),
      ],
      waypoints: [
        { x: 73.5, y: 66, z: -234.5 },
        { x: 73.5, y: 66, z: -236.5 },
      ],
      stallAfterFirst: true,
      expectObstruction: null,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const transport = createActionTransport({
        position: row.start,
        blocks: row.blocks,
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.moveSpeed = 0.2;
      if (row.stallAfterFirst) {
        const setPosition = bot.setPosition.bind(bot);
        bot.setPosition = (x, y, z) => {
          if (z <= -234.6) return;
          setPosition(x, y, z);
        };
      }
      const result = await walkContinuation(adapter.actions, {
        waypoints: [...row.waypoints],
        maxDurationMs: 2_500,
      });
      assert.equal(result.status, "partial", `${row.label}: ${result.summary}`);
      assert.equal(result.stopReason, "blocked", `${row.label}: ${result.summary}`);
      assert.match(result.summary, /\[start=\(.*\) end=\(.*\) target=\(.*\) ground=true collided=false/, row.label);
      if (row.expectObstruction !== null) {
        assert.ok(
          result.summary.includes(row.expectObstruction),
          `${row.label}: expected "${row.expectObstruction}" in "${result.summary}"`
        );
      } else {
        assert.ok(
          !result.summary.includes("obstructed by"),
          `${row.label}: unexpected fabricated obstruction in "${result.summary}"`
        );
      }
      await adapter.shutdown();
    });
  }
});

test("walk_waypoints centers integer coordinates on 1-block bridge knife-edges without shifting wide flat ground", async (t) => {
  const buildBridge = (xs: readonly number[], zMin: number, zMax: number, y: number) => {
    const cells = [];
    for (let x = Math.min(...xs) - 1; x <= Math.max(...xs) + 1; x += 1) {
      for (let z = zMin - 1; z <= zMax + 1; z += 1) {
        const solid = xs.includes(x) && z >= zMin && z <= zMax;
        cells.push(block(solid ? "cobblestone" : "air", { x, y, z }));
        cells.push(block("air", { x, y: y + 1, z }));
        cells.push(block("air", { x, y: y + 2, z }));
      }
    }
    return cells;
  };

  const cases = [
    {
      label: "negative-X 1-block bridge centers integer x=-150 with fractional z onto x=-149.5",
      start: { x: -149.5, y: 68, z: -185.5 },
      blocks: buildBridge([-150], -189, -185, 67),
      waypoints: [
        { x: -150, y: 68, z: -186.5 },
        { x: -150, y: 68, z: -188 },
      ],
      expectXMin: -149.8,
      expectXMax: -149.2,
    },
    {
      label: "positive-X 1-block bridge centers integer x=10 with fractional z onto x=10.5",
      start: { x: 10.5, y: 68, z: 0.5 },
      blocks: buildBridge([10], 0, 4, 67),
      waypoints: [
        { x: 10, y: 68, z: 1.5 },
        { x: 10, y: 68, z: 3 },
      ],
      expectXMin: 10.2,
      expectXMax: 10.8,
    },
    {
      label: "negative-X 1-block bridge with side basalt wall at x=-151 still centers integer x=-150 with fractional z onto x=-149.5",
      start: { x: -149.5, y: 68, z: -206.5 },
      blocks: [
        ...buildBridge([-150], -210, -206, 67).filter(
          (b) => !(b.position.x === -151 && b.position.y === 69 && b.position.z === -209)
        ),
        block("basalt", { x: -151, y: 69, z: -209 }),
      ],
      waypoints: [
        { x: -150, y: 68, z: -207.7 },
        { x: -150, y: 68, z: -209.2 },
      ],
      expectXMin: -149.8,
      expectXMax: -149.2,
    },
    {
      label: "wide flat ground preserves exact integer x=-150 without unnecessary shifting",
      start: { x: -150, y: 68, z: -185.5 },
      blocks: buildBridge([-151, -150, -149], -189, -185, 67),
      waypoints: [
        { x: -150, y: 68, z: -186.5 },
        { x: -150, y: 68, z: -188 },
      ],
      expectXMin: -150.25,
      expectXMax: -149.75,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const transport = createActionTransport({
        position: row.start,
        blocks: row.blocks,
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.moveSpeed = 0.2;
      const result = await walkContinuation(adapter.actions, {
        waypoints: [...row.waypoints],
        allowStepDown: false,
        maxDurationMs: 3_000,
      });
      assert.equal(result.status, "completed", `${row.label}: ${result.summary}`);
      const endPos = bot.entity.position;
      assert.ok(
        endPos.x >= row.expectXMin && endPos.x <= row.expectXMax,
        `${row.label}: expected end x in [${row.expectXMin}, ${row.expectXMax}], got ${endPos.x}`
      );
      await adapter.shutdown();
    });
  }
});

test("walk_waypoints skips approach sneak before 1-block curbs while preserving sneak before >=2-block drops and hazards", async (t) => {
  const cases = [
    {
      label: "1-block curb ahead does not trigger approach sneak",
      aheadBlocks: [
        block("air", { x: 0, y: 65, z: 2 }),
        block("air", { x: 0, y: 64, z: 2 }),
        block("air", { x: 0, y: 63, z: 2 }),
        block("stone", { x: 0, y: 62, z: 2 }),
      ],
      expectSneak: false,
    },
    {
      label: "2-block drop ahead still triggers approach sneak and prevents overshoot",
      aheadBlocks: [
        block("air", { x: 0, y: 65, z: 2 }),
        block("air", { x: 0, y: 64, z: 2 }),
        block("air", { x: 0, y: 63, z: 2 }),
        block("air", { x: 0, y: 62, z: 2 }),
        block("stone", { x: 0, y: 61, z: 2 }),
      ],
      expectSneak: true,
    },
    {
      label: "lava hazard ahead still triggers approach sneak",
      aheadBlocks: [
        block("air", { x: 0, y: 65, z: 2 }),
        block("lava", { x: 0, y: 64, z: 2 }, { boundingBox: "empty" }),
        block("stone", { x: 0, y: 63, z: 2 }),
      ],
      expectSneak: true,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const transport = createActionTransport({
        blocks: [...floor({ x: 0, z: 0 }, { x: 0, z: 1 }), ...row.aheadBlocks],
      });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.moveSpeed = 0.2;
      const result = await walkContinuation(adapter.actions, {
        waypoints: [{ x: 0.5, y: 64, z: 1.5 }],
        allowStepDown: false,
        maxDurationMs: 3_000,
      });
      assert.equal(result.status, "completed", `${row.label}: ${result.summary}`);
      const sneaks = controlCalls(bot, "sneak", true);
      if (row.expectSneak) {
        assert.ok(sneaks >= 1, `${row.label}: expected sneak >= 1, got ${sneaks}`);
        assert.ok(bot.entity.position.z + 0.3 < 2, `${row.label}: overshot into z=2 (${bot.entity.position.z})`);
      } else {
        assert.equal(sneaks, 0, `${row.label}: expected 0 sneaks on 1-block curb, got ${sneaks}`);
      }
      assert.equal(bot.controls.sneak, false);
    });
  }
});

test("walk_waypoints steps up into a 1-block-higher open doorway across turns, off-center starts, and residual lateral momentum", async (t) => {
  type ShapeBox = readonly [number, number, number, number, number, number];
  interface SimBlock {
    readonly name: string;
    readonly boundingBox: "block" | "empty";
    readonly shapes: readonly ShapeBox[];
    readonly _properties: Readonly<Record<string, unknown>>;
    getProperties(): Readonly<Record<string, unknown>>;
  }

  function buildCabinDoorwayWorld(options: {
    readonly closedDoor?: boolean;
    readonly hinge?: "left" | "right";
  }) {
    const closedDoor = options.closedDoor === true;
    const hinge = options.hinge ?? "left";
    const world = new Map<string, SimBlock>();
    const fullBox: readonly ShapeBox[] = [[0, 0, 0, 1, 1, 1]];
    const solid = (name: string): SimBlock => ({
      name,
      boundingBox: "block",
      shapes: fullBox,
      _properties: {},
      getProperties: () => ({}),
    });
    const air: SimBlock = {
      name: "air",
      boundingBox: "empty",
      shapes: [],
      _properties: {},
      getProperties: () => ({}),
    };
    for (let x = 28; x <= 38; x += 1) {
      for (let z = 126; z <= 133; z += 1) {
        if (z >= 130) world.set(`${x},70,${z}`, solid("cobblestone"));
        if (z <= 129) world.set(`${x},71,${z}`, solid("oak_planks"));
      }
    }
    for (let x = 28; x <= 38; x += 1) {
      for (let y = 72; y <= 74; y += 1) {
        if (x === 32 && (y === 72 || y === 73)) {
          const props = {
            facing: "south",
            hinge,
            open: !closedDoor,
            powered: false,
            half: y === 72 ? "lower" : "upper",
          };
          const shapes: readonly ShapeBox[] = closedDoor
            ? [[0, 0, 0.8125, 1, 1, 1]]
            : hinge === "left"
              ? [[0.8125, 0, 0, 1, 1, 1]]
              : [[0, 0, 0, 0.1875, 1, 1]];
          world.set(`${x},${y},129`, {
            name: "oak_door",
            boundingBox: "block",
            shapes,
            _properties: props,
            getProperties: () => props,
          });
        } else {
          world.set(`${x},${y},129`, solid("oak_planks"));
        }
      }
    }
    const getBlock = (x: number, y: number, z: number): SimBlock =>
      world.get(`${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`) ?? air;
    const collidesAt = (px: number, py: number, pz: number): boolean => {
      const minX = px - 0.3;
      const maxX = px + 0.3;
      const minY = py;
      const maxY = py + 1.8;
      const minZ = pz - 0.3;
      const maxZ = pz + 0.3;
      for (let bx = Math.floor(minX); bx <= Math.floor(maxX); bx += 1) {
        for (let by = Math.floor(minY); by <= Math.floor(maxY); by += 1) {
          for (let bz = Math.floor(minZ); bz <= Math.floor(maxZ); bz += 1) {
            for (const [sMinX, sMinY, sMinZ, sMaxX, sMaxY, sMaxZ] of getBlock(bx, by, bz).shapes) {
              if (
                maxX > bx + sMinX + 1e-6 &&
                minX < bx + sMaxX - 1e-6 &&
                maxY > by + sMinY + 1e-6 &&
                minY < by + sMaxY - 1e-6 &&
                maxZ > bz + sMinZ + 1e-6 &&
                minZ < bz + sMaxZ - 1e-6
              ) {
                return true;
              }
            }
          }
        }
      }
      return false;
    };
    return { getBlock, collidesAt };
  }

  const cases: ReadonlyArray<{
    readonly label: string;
    readonly start: MinecraftWalkWaypoint;
    readonly waypoints: readonly MinecraftWalkWaypoint[];
    readonly initVel?: { readonly x: number; readonly y: number; readonly z: number };
    readonly closedDoor?: boolean;
    readonly hinge?: "left" | "right";
    readonly allowStepUp?: boolean;
    readonly expectStatus: "completed" | "rejected";
    readonly expectStopReason: string | null;
    readonly expectSneak?: boolean;
  }> = [
    {
      label: "90-degree turn from East into 1-block-higher open doorway brakes and enters cleanly",
      start: { x: 33.44, y: 71, z: 130.5 },
      waypoints: [
        { x: 32.44, y: 71, z: 130.5 },
        { x: 32.44, y: 72, z: 129.5 },
        { x: 32.44, y: 72, z: 128.5 },
      ],
      expectStatus: "completed",
      expectStopReason: null,
      expectSneak: true,
    },
    {
      label: "90-degree turn from East flush against wall (z=130.37) avoids jamb clip",
      start: { x: 34.42, y: 71, z: 130.37 },
      waypoints: [
        { x: 33.42, y: 71, z: 130.37 },
        { x: 32.42, y: 71, z: 130.37 },
        { x: 32.42, y: 72, z: 129.37 },
        { x: 32.42, y: 72, z: 128.37 },
      ],
      expectStatus: "completed",
      expectStopReason: null,
      expectSneak: true,
    },
    {
      label: "90-degree turn from West into 1-block-higher open doorway clears door leaf",
      start: { x: 31.4, y: 71, z: 130.5 },
      waypoints: [
        { x: 32.4, y: 71, z: 130.5 },
        { x: 32.4, y: 72, z: 129.5 },
        { x: 32.4, y: 72, z: 128.5 },
      ],
      expectStatus: "completed",
      expectStopReason: null,
      expectSneak: true,
    },
    {
      label: "off-center start (32.55) centers doorway waypoint and avoids mid-air blocked abort",
      start: { x: 32.55, y: 71, z: 130.5 },
      waypoints: [
        { x: 32.55, y: 72, z: 129.5 },
        { x: 32.55, y: 72, z: 128.5 },
      ],
      expectStatus: "completed",
      expectStopReason: null,
    },
    {
      label: "off-center start (32.55) with waypoint past doorway maintains mid-air lane continuity",
      start: { x: 32.55, y: 71, z: 130.5 },
      waypoints: [{ x: 32.55, y: 72, z: 128.5 }],
      expectStatus: "completed",
      expectStopReason: null,
    },
    {
      label: "residual lateral velocity (vx=-0.215) damps on ground before step-up jump",
      start: { x: 32.42, y: 71, z: 130.37 },
      waypoints: [
        { x: 32.42, y: 72, z: 129.37 },
        { x: 32.42, y: 72, z: 128.37 },
      ],
      initVel: { x: -0.215, y: 0, z: 0 },
      expectStatus: "completed",
      expectStopReason: null,
    },
    {
      label: "opposite hinge (hinge=right) turn from East enters cleanly",
      start: { x: 34.42, y: 71, z: 130.37 },
      waypoints: [
        { x: 33.42, y: 71, z: 130.37 },
        { x: 32.42, y: 71, z: 130.37 },
        { x: 32.42, y: 72, z: 129.37 },
        { x: 32.42, y: 72, z: 128.37 },
      ],
      hinge: "right",
      expectStatus: "completed",
      expectStopReason: null,
    },
    {
      label: "negative safety: closed 1-block-higher door rejects blocked without interacting or digging",
      start: { x: 32.44, y: 71, z: 130.5 },
      waypoints: [{ x: 32.44, y: 72, z: 129.5 }],
      closedDoor: true,
      expectStatus: "rejected",
      expectStopReason: "blocked",
    },
    {
      label: "negative safety: step-up disabled rejects 1-block-higher doorway with invalid_input",
      start: { x: 32.44, y: 71, z: 130.5 },
      waypoints: [{ x: 32.44, y: 72, z: 129.5 }],
      allowStepUp: false,
      expectStatus: "rejected",
      expectStopReason: "invalid_input",
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async () => {
      const { getBlock, collidesAt } = buildCabinDoorwayWorld({
        closedDoor: row.closedDoor,
        hinge: row.hinge,
      });
      const pos = { ...row.start };
      const vel = { ...(row.initVel ?? { x: 0, y: 0, z: 0 }) };
      const ctrl: Record<MinecraftControlKey, boolean> = {
        forward: false,
        back: false,
        left: false,
        right: false,
        jump: false,
        sprint: false,
        sneak: false,
      };
      let yaw = 0;
      let onGround = true;
      let collidedHorizontally = false;
      let sneakPresses = 0;
      let simTime = 1_000_000;
      let accumMs = 0;

      const stepPhysics = () => {
        if (ctrl.jump && onGround) {
          vel.y = 0.42;
          onGround = false;
        }
        let forward = (ctrl.forward ? 1 : 0) - (ctrl.back ? 1 : 0);
        let strafe = (ctrl.left ? 1 : 0) - (ctrl.right ? 1 : 0);
        if (ctrl.sneak) {
          forward *= 0.3;
          strafe *= 0.3;
        }
        const mag = Math.hypot(forward, strafe);
        if (mag > 0) {
          const accel = onGround ? 0.098 : 0.02;
          const sin = Math.sin(yaw);
          const cos = Math.cos(yaw);
          vel.x += ((-forward * sin + strafe * cos) / mag) * accel;
          vel.z += ((-forward * cos - strafe * sin) / mag) * accel;
        }
        collidedHorizontally = false;
        const testVy = onGround && vel.y <= 0 ? -0.08 : vel.y;
        if (!collidesAt(pos.x, pos.y + testVy, pos.z)) {
          pos.y += vel.y;
          onGround = false;
        } else {
          if (testVy < 0) {
            pos.y = Math.floor(pos.y + testVy + 1e-6) + 1;
            onGround = true;
          }
          vel.y = 0;
        }
        if (!collidesAt(pos.x + vel.x, pos.y, pos.z)) {
          pos.x += vel.x;
        } else {
          collidedHorizontally = true;
          vel.x = 0;
        }
        if (!collidesAt(pos.x, pos.y, pos.z + vel.z)) {
          pos.z += vel.z;
        } else {
          collidedHorizontally = true;
          vel.z = 0;
        }
        if (!onGround) vel.y = (vel.y - 0.08) * 0.98;
        const drag = onGround ? 0.546 : 0.91;
        vel.x *= drag;
        vel.z *= drag;
        if (Math.abs(vel.x) < 1e-4) vel.x = 0;
        if (Math.abs(vel.z) < 1e-4) vel.z = 0;
      };

      const bot: MinecraftActionBotView = {
        entity: {
          get position() {
            return { ...pos };
          },
          get velocity() {
            return { ...vel };
          },
          get yaw() {
            return yaw;
          },
          pitch: 0,
          get onGround() {
            return onGround;
          },
          get isCollidedHorizontally() {
            return collidedHorizontally;
          },
          isInWater: false,
        },
        blockAt: (point) => getBlock(point.x, point.y, point.z),
        setControlState: (key, state) => {
          if (key === "sneak" && state) sneakPresses += 1;
          ctrl[key] = state;
        },
        look: async (nextYaw) => {
          yaw = nextYaw;
        },
      };

      const execution: MinecraftActionExecution = {
        actionId: "sim-doorway-stepup",
        actionType: "walk_waypoints",
        bot,
        signal: new AbortController().signal,
        deadline: simTime + 15_000,
        now: () => simTime,
        markStarted: () => {},
        abortCause: () => null,
        checkContext: () => {},
        runSdk: (fn) => fn(),
        runCleanup: (_packets, fn) => fn(),
        sleep: async (ms) => {
          simTime += ms;
          accumMs += ms;
          while (accumMs >= 50) {
            accumMs -= 50;
            stepPhysics();
          }
        },
        acquireControls: (keys, previous) => {
          const allKeys = Array.from(new Set([...(previous?.keys ?? []), ...keys]));
          for (const key of keys) {
            if (key === "sneak") sneakPresses += 1;
            ctrl[key] = true;
          }
          return {
            keys: allKeys,
            release: () => {
              for (const key of allKeys) {
                ctrl[key] = false;
              }
              return {
                keys: allKeys,
                released: true,
                releaseConfirmed: true,
                unconfirmedKeys: [],
              };
            },
          };
        },
      };

      if (row.expectStatus === "rejected") {
        await assert.rejects(
          () =>
            executeWalkWaypoints(execution, {
              waypoints: row.waypoints,
              allowStepUp: row.allowStepUp ?? true,
              allowStepDown: true,
              maxDurationMs: 5_000,
            }),
          (err: unknown) => {
            assert.ok(err instanceof MinecraftActionRejection, `${row.label}: expected MinecraftActionRejection`);
            assert.equal(err.stopReason, row.expectStopReason, `${row.label}: ${err.message}`);
            return true;
          }
        );
        return;
      }

      const result = await executeWalkWaypoints(execution, {
        waypoints: row.waypoints,
        allowStepUp: row.allowStepUp ?? true,
        allowStepDown: true,
        maxDurationMs: 5_000,
      });
      assert.equal(result.status, "completed", `${row.label}: ${result.summary}`);
      assert.equal(result.stopReason, null, `${row.label}: ${result.summary}`);
      assert.deepEqual(result.waypointProgress, {
        reached: row.waypoints.length,
        total: row.waypoints.length,
      });
      assert.equal(pos.y, 72, `${row.label}: expected landed inside cabin at y=72, got y=${pos.y}`);
      assert.ok(pos.z < 129, `${row.label}: expected inside cabin (z<129), got z=${pos.z}`);
      if (row.expectSneak) {
        assert.ok(sneakPresses >= 1, `${row.label}: expected approach sneak before turn into step-up`);
      }
      assert.equal(ctrl.sneak, false);
      assert.equal(ctrl.jump, false);
    });
  }
});
