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
      blocks.push(
        block("stone", { x, y, z }),
        ...[y + 1, y + 2, y + 3].map((airY) => block("air", { x, y: airY, z })),
      );
    }
  }
  return blocks;
}

test("move_step validates every bounded input before invoking the SDK", async () => {
  const cases = [
    { label: "bad direction", request: { direction: "X", distance: 1 } },
    { label: "nan distance", request: { direction: "N", distance: Number.NaN } },
    { label: "zero distance", request: { direction: "N", distance: 0 } },
    { label: "too far", request: { direction: "N", distance: 9 } },
    { label: "bad duration", request: { direction: "N", distance: 1, maxDurationMs: 50 } },
    { label: "bad timeout", request: { direction: "N", distance: 1, timeoutMs: 0 } },
  ] as const;

  for (const item of cases) {
    const transport = createActionTransport({ blocks: floor({ x: 0, z: -3 }, { x: 0, z: 1 }) });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.moveStep(item.request as never);
    assert.equal(result.status, "rejected", item.label);
    assert.equal(result.stopReason, item.label === "bad timeout" ? "invalid_input" : "invalid_input");
    assert.equal(bot.controls.forward, false);
    assert.equal(methods(bot).includes("look"), false, item.label);
    await adapter.shutdown();
  }
});

test("move_step refuses an ungrounded body instead of inventing a jump", async () => {
  const transport = createActionTransport({ onGround: false });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const result = await adapter.actions.moveStep({ direction: "N", distance: 1 });
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "not_grounded");
  assert.equal(bot.controls.forward, false);
  assert.equal(methods(bot).includes("jump"), false);
  await adapter.shutdown();
});

test("move_step airborne settling handles knockback landing and rejects liquid or unsettled states", async (t) => {
  for (const entry of [
    {
      name: "knockback arc lands within 350ms",
      inWater: false,
      vy: 0.35,
      landAfterMs: 60,
      expectStatus: "completed",
      expectStopReason: null,
    },
    {
      name: "in liquid rejects immediately without settling",
      inWater: true,
      vy: -0.2,
      landAfterMs: null,
      expectStatus: "rejected",
      expectStopReason: "not_grounded",
    },
    {
      name: "unsettled airborne body rejects after 350ms",
      inWater: false,
      vy: 0.35,
      landAfterMs: null,
      expectStatus: "rejected",
      expectStopReason: "not_grounded",
    },
  ]) {
    await t.test(entry.name, async () => {
      const blocks = [
        ...floor({ x: 0, z: -4 }, { x: 0, z: 1 }),
        ...(entry.inWater
          ? [block("water", { x: 0, y: 64, z: 0 }, { boundingBox: "empty", diggable: false })]
          : []),
      ];
      const transport = createActionTransport({ blocks });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.entity.onGround = false;
      bot.entity.velocity = { x: 0, y: entry.vy, z: 0 };
      if (entry.landAfterMs !== null) {
        setTimeout(() => {
          bot.entity.onGround = true;
          bot.entity.velocity = { x: 0, y: 0, z: 0 };
        }, entry.landAfterMs);
      }

      const result = await adapter.actions.moveStep({
        direction: "N",
        distance: 1,
        maxDurationMs: 2000,
      });

      assert.equal(result.status, entry.expectStatus);
      assert.equal(result.stopReason, entry.expectStopReason);
      if (entry.inWater) {
        assert.match(result.summary, /move\.swim/);
        assert.match(result.summary, /item\.use \+ vehicle\.mount \+ vehicle\.drive/);
      }
      await adapter.shutdown();
    });
  }
});

test("move_step completes only with measured displacement and a read support", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: -4 }, { x: 0, z: 1 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const before = bot.getPosition();

  const result = await adapter.actions.moveStep({
    direction: "N",
    distance: 1,
    maxDurationMs: 2000,
  });

  assert.equal(result.status, "completed");
  assert.equal(result.stopReason, null);
  assert.equal(result.sdkOutcome, "returned");
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(result.effectsKnown, true);
  assert.ok(result.beforeCaptureId);
  assert.ok(result.afterCaptureId);
  const after = bot.getPosition();
  assert.ok(before.z - after.z >= 0.85, `expected northward travel, got ${before.z - after.z}`);
  assert.equal(bot.controls.forward, false);
  assert.ok(result.controlState?.releaseConfirmed);
  assert.deepEqual(
    result.expectedEffects.map((effect) => effect.kind),
    ["self.position", "self.on_ground"]
  );
  assert.ok(result.observedEffects.some((effect) => effect.kind === "world.support_block"));
  const position = result.observedEffects.find(
    (effect) => effect.kind === "self.position"
  );
  assert.ok(position);
  const observed = position.observed as {
    onGround?: unknown;
    supportStatus?: unknown;
  };
  assert.equal(observed.onGround, true);
  assert.equal(observed.supportStatus, "observed");
  assert.equal(methods(bot).includes("dig"), false);
  assert.equal(methods(bot).includes("placeBlock"), false);
  assert.equal(methods(bot).includes("jump"), false);
  assert.equal(methods(bot).includes("clearControlStates"), false);
  await adapter.shutdown();
});

test("move_step reports a blocked stop with no invented route", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: -4 }, { x: 0, z: 1 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.autoMove = false;

  const result = await adapter.actions.moveStep({
    direction: "N",
    distance: 1,
    maxDurationMs: 700,
  });

  assert.equal(result.status, "failed");
  assert.equal(result.stopReason, "blocked");
  assert.equal(result.attribution, "observed_but_unattributed");
  assert.equal(bot.controls.forward, false);
  assert.equal(methods(bot).includes("clearControlStates"), false);
  const facts = stopFactsOf(result);
  assert.ok(facts, "a blocked stop reports its last confirmed geometry");
  assert.deepEqual(facts?.feet, { x: 0, y: 64, z: 0 });
  await adapter.shutdown();
});

function stopFactsOf(result: {
  readonly observedEffects: readonly { readonly kind: string; readonly observed: unknown }[];
}): Record<string, unknown> | undefined {
  return result.observedEffects.find(
    (effect) => effect.kind === "move.stop_facts"
  )?.observed as Record<string, unknown> | undefined;
}

test("move_step allows a verified one-block step down", async () => {
  const blocks = [
    ...floor({ x: 0, z: 0 }, { x: 0, z: 0 }),
    block("air", { x: 0, y: 65, z: -1 }),
    block("air", { x: 0, y: 64, z: -1 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 0, y: 63, z: -1 }, { boundingBox: "empty", diggable: false }),
    block("stone", { x: 0, y: 62, z: -1 }),
  ];
  const transport = createActionTransport({ blocks });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  // The fake body records the landing drop only when movement stops.
  bot.landingDrift = { x: 0, y: -1, z: 0 };

  const result = await adapter.actions.moveStep({
    direction: "N",
    distance: 1,
    maxDurationMs: 1200,
  });

  // The fake applies the landing drop after movement stops, so the receipt
  // readback is partial by design; crossing the landing and the measured
  // position are the evidence that the step was traversed. The fixture has no
  // cells beyond the landing, so a later terrain_unknown stop is expected.
  assert.notEqual(result.stopReason, "edge");
  assert.ok(bot.getPosition().z < 0.3, "a verified one-block drop is traversed");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(bot.getPosition().y, 63, "the body landed one cell lower");
  await adapter.shutdown();
});

test("move_step refuses an unverified step down", async (t) => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly blocks: ReturnType<typeof block>[];
    readonly stopReason: string;
  }> = [
    {
      name: "landing hazard",
      blocks: [
        block("air", { x: 0, y: 65, z: -1 }),
        block("air", { x: 0, y: 64, z: -1 }, { boundingBox: "empty", diggable: false }),
        block("lava", { x: 0, y: 63, z: -1 }, { boundingBox: "empty" }),
        block("stone", { x: 0, y: 62, z: -1 }),
      ],
      stopReason: "edge",
    },
    {
      name: "deeper drop",
      blocks: [
        block("air", { x: 0, y: 65, z: -1 }),
        block("air", { x: 0, y: 64, z: -1 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 63, z: -1 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 62, z: -1 }, { boundingBox: "empty", diggable: false }),
        block("stone", { x: 0, y: 61, z: -1 }),
      ],
      stopReason: "edge",
    },
    {
      name: "blocked headroom",
      blocks: [
        block("air", { x: 0, y: 65, z: -1 }),
        block("stone", { x: 0, y: 64, z: -1 }),
        block("air", { x: 0, y: 63, z: -1 }, { boundingBox: "empty", diggable: false }),
        block("stone", { x: 0, y: 62, z: -1 }),
      ],
      stopReason: "blocked",
    },
    {
      name: "unloaded landing",
      blocks: [],
      stopReason: "terrain_unknown",
    },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async () => {
      const transport = createActionTransport({
        blocks: [...floor({ x: 0, z: 0 }, { x: 0, z: 0 }), ...entry.blocks],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);

      const result = await adapter.actions.moveStep({
        direction: "N",
        distance: 1,
        maxDurationMs: 1200,
      });

      assert.equal(result.status, "failed", entry.name);
      assert.equal(result.stopReason, entry.stopReason, entry.name);
      assert.ok(bot.getPosition().z > 0.3, `${entry.name}: no fall`);
      const facts = stopFactsOf(result);
      assert.ok(facts, `${entry.name}: stop geometry is reported`);
      if (entry.name === "deeper drop") {
        assert.equal(facts?.drop, 2, "the verified drop depth is reported");
      }
      await adapter.shutdown();
    });
  }

  await t.test("unreadable landing identity", async () => {
    const unreadable = {
      ...block("air", { x: 0, y: 63, z: -1 }, {
        boundingBox: "empty",
        diggable: false,
      }),
      name: undefined as never,
    };
    const transport = createActionTransport({
      blocks: [
        ...floor({ x: 0, z: 0 }, { x: 0, z: 0 }),
        block("air", { x: 0, y: 65, z: -1 }),
        block("air", { x: 0, y: 64, z: -1 }, {
          boundingBox: "empty",
          diggable: false,
        }),
        unreadable,
        block("stone", { x: 0, y: 62, z: -1 }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.moveStep({
      direction: "N",
      distance: 1,
      maxDurationMs: 1200,
    });
    assert.equal(result.stopReason, "edge");
    assert.ok(bot.getPosition().z > 0.3);
    await adapter.shutdown();
  });
});

test("move_step stops before a missing support edge or a hazard", async (t) => {
  await t.test("edge", async () => {
    const blocks = [
      ...floor({ x: 0, z: 0 }, { x: 0, z: 0 }),
      ...[63, 64, 65].map((y) => block("air", { x: 0, y, z: -1 })),
    ];
    const transport = createActionTransport({ blocks });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);

    const result = await adapter.actions.moveStep({
      direction: "N",
      distance: 1,
      maxDurationMs: 1200,
    });

    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "edge");
    assert.ok(bot.getPosition().z > 0.3, "must not step off the observed edge");
    const facts = stopFactsOf(result);
    assert.deepEqual(facts?.feet, { x: 0, y: 64, z: 0 });
    assert.deepEqual(facts?.ahead, { x: 0, y: 64, z: -1 });
    assert.equal(facts?.supportStatus, "observed");
    assert.equal(facts?.supportBlock, "air");
    assert.equal(facts?.headStatus, "observed");
    assert.equal(facts?.headBlock, "air");
    assert.equal(facts?.drop, undefined, "the missing support is not a verified drop");
    await adapter.shutdown();
  });

  await t.test("hazard", async () => {
    const blocks = [...floor({ x: 0, z: 0 }, { x: 0, z: 0 })];
    blocks.push(
      block("lava", { x: 0, y: 64, z: -1 }, { boundingBox: "empty" }),
      block("air", { x: 0, y: 65, z: -1 }),
    );
    const transport = createActionTransport({ blocks });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);

    const result = await adapter.actions.moveStep({
      direction: "N",
      distance: 1,
      maxDurationMs: 1200,
    });

    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "hazard");
    assert.ok(bot.getPosition().z > 0.3, "must not step into lava");
    await adapter.shutdown();
  });
});

test("move_step cancellation releases forward and reports actual partial travel", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: -6 }, { x: 0, z: 1 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const controller = new AbortController();

  const pending = adapter.actions.moveStep({
    direction: "N",
    distance: 5,
    maxDurationMs: 5000,
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  controller.abort();
  const result = await pending;

  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "aborted");
  assert.equal(bot.controls.forward, false);
  assert.equal(result.controlState?.releaseConfirmed, true);
  const travelled = (result.observedEffects[0]?.observed as { travelled?: number } | undefined)
    ?.travelled;
  assert.ok((travelled ?? 0) > 0.05);
  await adapter.shutdown();
});

test("move_step timeout stops at the runtime bound and releases controls", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: -10 }, { x: 0, z: 1 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const result = await adapter.actions.moveStep({
    direction: "N",
    distance: 8,
    maxDurationMs: 5000,
    timeoutMs: 200,
  });

  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "timeout");
  assert.equal(bot.controls.forward, false);
  await adapter.shutdown();
});

test("a connection end during movement stops the segment without a replay", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: -6 }, { x: 0, z: 1 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const pending = adapter.actions.moveStep({
    direction: "N",
    distance: 5,
    maxDurationMs: 5000,
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  bot.emit("end", "server closed");
  const result = await pending;

  assert.ok(result.status === "partial" || result.status === "cancelled");
  assert.equal(result.stopReason, "connection_lost");
  assert.equal(bot.controls.forward, false);
  assert.equal(transport.calls.length, 1);
  await adapter.shutdown();
});

test("move_step reports corner_blocker when center ahead is air but hitbox clips an adjacent solid block", async () => {
  const blocks = [
    ...floor({ x: 0, z: -1 }, { x: 0, z: 0 }),
    ...[-1, 0].flatMap((z) => [64, 65].map((y) => block("air", { x: 1, y, z }))),
    block("sand", { x: 1, y: 64, z: -1 }),
  ];
  const transport = createActionTransport({
    position: { x: 0.85, y: 64, z: 0.3 },
    blocks,
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.autoMove = false;

  const result = await adapter.actions.moveStep({
    direction: "N",
    distance: 1.2,
    maxDurationMs: 1200,
  });

  assert.equal(result.stopReason, "blocked");
  assert.match(result.summary, /corner_blocker=\(1,64,-1\):sand/);
  await adapter.shutdown();
});

test("pillar_step places on the solid part of the standing footprint", async () => {
  const blocks = [
    block("air", { x: 0, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 0, y: 63, z: 0 }, { boundingBox: "empty", diggable: false }),
    block("stone", { x: 1, y: 63, z: 0 }),
    block("air", { x: 0, y: 66, z: 0 }, { boundingBox: "empty", diggable: false }),
    ...[64, 65, 66].map((y) => block("air", { x: 1, y, z: 0 }, { boundingBox: "empty" })),
  ];
  const transport = createActionTransport({
    position: { x: 0.85, y: 64, z: 0.3 },
    blocks,
    items: [{ name: "dirt", count: 4, slot: 36 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const setControl = bot.setControlState.bind(bot);
  bot.setControlState = (key, state) => {
    setControl(key, state);
    if (key === "jump") bot.setPosition(0.85, state ? 65.1 : 65, 0.3);
  };
  const result = await adapter.actions.pillarStep!({ item: "dirt" });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(bot.getBlock({ x: 1, y: 64, z: 0 })?.name, "dirt");
  assert.equal(bot.getBlock({ x: 0, y: 64, z: 0 })?.name, "air");
  assert.ok(result.observedEffects.some((effect) => effect.kind === "block.identity" && effect.target === "1,64,0"));
  await adapter.shutdown();
});

test("move_step stop=edge includes verified drop depth and multi-block drop guidance in summary", async () => {
  const blocks = [
    ...floor({ x: 0, z: 0 }, { x: 0, z: 0 }),
    block("air", { x: 0, y: 65, z: -1 }),
    block("air", { x: 0, y: 64, z: -1 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 0, y: 63, z: -1 }, { boundingBox: "empty", diggable: false }),
    block("air", { x: 0, y: 62, z: -1 }, { boundingBox: "empty", diggable: false }),
    block("stone", { x: 0, y: 61, z: -1 }),
  ];
  const transport = createActionTransport({ blocks });
  const adapter = createActionAdapter(transport);
  await startActionAdapter(adapter, transport);

  const result = await adapter.actions.moveStep({
    direction: "N",
    distance: 1,
    maxDurationMs: 1200,
  });

  assert.equal(result.stopReason, "edge");
  assert.match(result.summary, /drop=2/);
  assert.match(result.summary, /move\.travel_to or move\.descend/);
  await adapter.shutdown();
});

test("move_step grounded overhang recovery unsticks ledge stances without weakening pit/cliff/wall safety", async (t) => {
  await t.test("grounded player sliding south along a solid west ledge completes instead of failing with edge", async () => {
    // Reproduces live failure #195: position (-1163.94, 66, 386.21) has 2-deep air
    // under feet (-1164, 66, 386) while hitbox west edge (-1164.22) rides solid
    // stone at (-1165, 65, 386) into solid floor at (-1164, 65, 387).
    const transport = createActionTransport({
      position: { x: -1163.94, y: 66, z: 386.21 },
      blocks: [
        ...[-1165, -1164, -1163].flatMap((x) => [385, 386, 387, 388].flatMap((z) =>
          [66, 67].map((y) => block("air", { x, y, z })))),
        block("stone", { x: -1165, y: 65, z: 386 }),
        block("stone", { x: -1165, y: 65, z: 387 }),
        block("stone", { x: -1164, y: 65, z: 387 }),
        block("stone", { x: -1164, y: 65, z: 388 }),
        block("air", { x: -1164, y: 66, z: 386 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 65, z: 386 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 64, z: 386 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 66, z: 387 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 66, z: 388 }, { boundingBox: "empty", diggable: false }),
      ],
    });
    const adapter = createActionAdapter(transport);
    await startActionAdapter(adapter, transport);
    const result = await adapter.actions.moveStep({
      direction: "S",
      distance: 1,
      maxDurationMs: 2_000,
    });
    assert.equal(result.status, "completed", result.summary);
    await adapter.shutdown();
  });

  await t.test("negative safety: grounded overhang still stops with edge when walking east across the 2-deep pit", async () => {
    const transport = createActionTransport({
      position: { x: -1163.94, y: 66, z: 386.21 },
      blocks: [
        ...[-1165, -1164, -1163].flatMap((x) => [385, 386, 387, 388].flatMap((z) =>
          [66, 67].map((y) => block("air", { x, y, z })))),
        block("stone", { x: -1165, y: 65, z: 386 }),
        block("stone", { x: -1163, y: 65, z: 386 }),
        block("air", { x: -1164, y: 66, z: 386 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 65, z: 386 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 64, z: 386 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1163, y: 66, z: 386 }, { boundingBox: "empty", diggable: false }),
      ],
    });
    const adapter = createActionAdapter(transport);
    await startActionAdapter(adapter, transport);
    const result = await adapter.actions.moveStep({
      direction: "E",
      distance: 1,
      maxDurationMs: 1_200,
    });
    assert.equal(result.stopReason, "edge", result.summary);
    await adapter.shutdown();
  });

  await t.test("negative safety: grounded overhang still stops with blocked when exitCell is a solid wall", async () => {
    const transport = createActionTransport({
      position: { x: -1163.94, y: 66, z: 386.21 },
      blocks: [
        ...[-1165, -1164, -1163].flatMap((x) => [385, 386, 387, 388].flatMap((z) =>
          [66, 67].map((y) => block("air", { x, y, z })))),
        block("stone", { x: -1165, y: 65, z: 386 }),
        block("stone", { x: -1164, y: 66, z: 387 }),
        block("stone", { x: -1164, y: 65, z: 387 }),
        block("air", { x: -1164, y: 66, z: 386 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 65, z: 386 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -1164, y: 64, z: 386 }, { boundingBox: "empty", diggable: false }),
      ],
    });
    const adapter = createActionAdapter(transport);
    await startActionAdapter(adapter, transport);
    const result = await adapter.actions.moveStep({
      direction: "S",
      distance: 1,
      maxDurationMs: 1_200,
    });
    assert.equal(result.stopReason, "blocked", result.summary);
    await adapter.shutdown();
  });
});

test("move_step blocked summary reports 1-block step-up and low-ceiling geometry hints", async (t) => {
  const cases = [
    {
      label: "1-block step-up (ahead solid, ahead_head and ahead+2 air)",
      blocks: [
        ...floor({ x: 0, z: -2 }, { x: 0, z: 1 }, 63),
        block("cobblestone", { x: 0, y: 64, z: -1 }),
        block("air", { x: 0, y: 65, z: -1 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 66, z: -1 }, { boundingBox: "empty", diggable: false }),
      ],
      expectPattern: /1-block step-up; allowStepUp defaults to false/,
    },
    {
      label: "low ceiling (ahead air, ahead_head solid)",
      blocks: [
        ...floor({ x: 0, z: -2 }, { x: 0, z: 1 }, 63),
        block("air", { x: 0, y: 64, z: -1 }, { boundingBox: "empty", diggable: false }),
        block("diorite", { x: 0, y: 65, z: -1 }),
      ],
      expectPattern: /low ceiling at ahead_head — mine ahead_head to pass/,
    },
    {
      label: "1-block step-up with ceiling blocked at y+2",
      blocks: [
        ...floor({ x: 0, z: -2 }, { x: 0, z: 1 }, 63),
        block("cobblestone", { x: 0, y: 64, z: -1 }),
        block("air", { x: 0, y: 65, z: -1 }, { boundingBox: "empty", diggable: false }),
        block("stone", { x: 0, y: 66, z: -1 }),
      ],
      expectPattern: /1-block step-up with ceiling blocked at \(0,66,-1\)=stone/,
    },
    {
      label: "2-block solid wall at ahead and ahead_head",
      blocks: [
        ...floor({ x: 0, z: -2 }, { x: 0, z: 1 }, 63),
        block("stone", { x: 0, y: 64, z: -1 }),
        block("stone", { x: 0, y: 65, z: -1 }),
      ],
      expectPattern: /solid wall at ahead and ahead_head/,
    },
    {
      label: "nether_portal top frame lintel at ahead_head does not advise mining",
      blocks: [
        ...floor({ x: 0, z: 0 }, { x: 0, z: 1 }, 63),
        block("obsidian", { x: 0, y: 61, z: -1 }),
        block("nether_portal", { x: 0, y: 62, z: -1 }, { boundingBox: "empty", diggable: false }),
        block("nether_portal", { x: 0, y: 63, z: -1 }, { boundingBox: "empty", diggable: false }),
        block("nether_portal", { x: 0, y: 64, z: -1 }, { boundingBox: "empty", diggable: false }),
        block("obsidian", { x: 0, y: 65, z: -1 }),
      ],
      expectPattern: /nether_portal top frame obsidian at \(0,65,-1\) blocks head; portal interior extends down to y=62 — enter at y=62 instead of mining the frame/,
      forbidPattern: /mine ahead_head/,
    },
    {
      label: "nether_portal side pillar at ahead/ahead_head does not advise mining",
      blocks: [
        ...floor({ x: 0, z: -2 }, { x: 0, z: 1 }, 63),
        block("obsidian", { x: 0, y: 64, z: -1 }),
        block("obsidian", { x: 0, y: 65, z: -1 }),
        block("nether_portal", { x: 1, y: 64, z: -1 }, { boundingBox: "empty", diggable: false }),
      ],
      expectPattern: /nether_portal frame pillar at ahead\/ahead_head — approach the open face instead of mining the frame/,
      forbidPattern: /mine both cells/,
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.label, async () => {
      const transport = createActionTransport({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: item.blocks,
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.autoMove = false;
      const result = await adapter.actions.moveStep({
        direction: "N",
        distance: 1,
        maxDurationMs: 1_000,
      });
      assert.equal(result.stopReason, "blocked", result.summary);
      assert.match(result.summary, item.expectPattern, item.label);
      if ("forbidPattern" in item) {
        assert.doesNotMatch(result.summary, item.forbidPattern, item.label);
      }
      await adapter.shutdown();
    });
  }
});

test("pillar_step and place_cell explain non-replaceable feet/target occupancy clearly", async () => {
  const transport = createActionTransport({
    position: { x: 0.5, y: 64, z: 0.5 },
    items: [{ name: "cobblestone", count: 8, slot: 36 }],
    blocks: [
      ...floor({ x: -1, z: -1 }, { x: 1, z: 1 }, 63),
      block("torch", { x: 0, y: 64, z: 0 }, { boundingBox: "empty" }),
      block("stone", { x: 1, y: 64, z: 0 }),
    ],
  });
  const adapter = createActionAdapter(transport);
  await startActionAdapter(adapter, transport);
  assert.ok(adapter.actions.pillarStep !== undefined);
  const pillar = await adapter.actions.pillarStep({ item: "cobblestone", inventorySlot: 36 });
  assert.equal(pillar.stopReason, "target_not_replaceable");
  assert.match(pillar.summary, /occupied by non-replaceable torch/);
  assert.match(pillar.summary, /mine torch at \(0,64,0\) or step onto an empty cell first/);

  const place = await adapter.actions.placeCell({
    position: { x: 1, y: 64, z: 0 },
    support: { x: 1, y: 63, z: 0 },
    face: "up",
    item: "cobblestone",
    inventorySlot: 36,
  });
  assert.equal(place.stopReason, "target_not_replaceable");
  assert.match(place.summary, /occupied by non-replaceable stone/);
  await adapter.shutdown();
});

test("move_step reports blocked (not edge) when ahead is a solid step or wall above air", async () => {
  const transport = createActionTransport({
    position: { x: -1164.5, y: 55, z: 391.5 },
    blocks: [
      block("stone", { x: -1165, y: 54, z: 391 }),
      block("air", { x: -1165, y: 55, z: 391 }, { boundingBox: "empty", diggable: false }),
      block("air", { x: -1165, y: 56, z: 391 }, { boundingBox: "empty", diggable: false }),
      // Solid 1-block cobblestone step at (-1165, 55, 392) with air underneath at y=54
      block("cobblestone", { x: -1165, y: 55, z: 392 }),
      block("air", { x: -1165, y: 56, z: 392 }, { boundingBox: "empty", diggable: false }),
      block("air", { x: -1165, y: 57, z: 392 }, { boundingBox: "empty", diggable: false }),
      block("air", { x: -1165, y: 54, z: 392 }, { boundingBox: "empty", diggable: false }),
      block("stone", { x: -1165, y: 53, z: 392 }),
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.autoMove = false;
  const result = await adapter.actions.moveStep({
    direction: "S",
    distance: 0.6,
    maxDurationMs: 1_000,
  });
  assert.equal(result.stopReason, "blocked", result.summary);
  assert.match(result.summary, /1-block step-up; allowStepUp defaults to false/, result.summary);
  await adapter.shutdown();
});

test("recessed full-surface blocks (farmland 0.9375, soul_sand 0.875) resolve feet above the block without weakening cliff or slab safety", async (t) => {
  const stepCases = [
    {
      label: "move_step S across farmland at y=71.9375 over air basement completes",
      position: { x: -95.33, y: 71.9375, z: -60.25 },
      direction: "S" as const,
      blocks: [
        block("farmland", { x: -96, y: 71, z: -61 }),
        block("farmland", { x: -96, y: 71, z: -60 }),
        block("farmland", { x: -96, y: 71, z: -59 }),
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
      label: "move_step W from soul_sand at y=71.875 onto adjacent dirt completes",
      landingY: 72,
      position: { x: -95.5, y: 71.875, z: -60.5 },
      direction: "W" as const,
      blocks: [
        block("soul_sand", { x: -96, y: 71, z: -61 }),
        block("dirt", { x: -97, y: 71, z: -61 }),
        block("air", { x: -96, y: 70, z: -61 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -97, y: 70, z: -61 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -96, y: 72, z: -61 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -97, y: 72, z: -61 }, { boundingBox: "empty", diggable: false }),
      ],
      expectStatus: "completed",
      expectStopReason: null,
    },
    {
      label: "negative safety: move_step S from farmland at y=71.9375 into a real 2-block cliff still stops with edge",
      position: { x: -95.5, y: 71.9375, z: -60.5 },
      direction: "S" as const,
      blocks: [
        block("farmland", { x: -96, y: 71, z: -61 }),
        block("air", { x: -96, y: 72, z: -61 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -96, y: 72, z: -60 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -96, y: 71, z: -60 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -96, y: 70, z: -60 }, { boundingBox: "empty", diggable: false }),
        block("stone", { x: -96, y: 69, z: -60 }),
      ],
      expectStatus: "failed",
      expectStopReason: "edge",
    },
    {
      label: "negative safety: standing on bottom slab at y=71.5 keeps feet cell at y=71 and stops on wall at y=71",
      position: { x: 0.5, y: 71.5, z: 0.5 },
      direction: "S" as const,
      blocks: [
        block("stone", { x: 0, y: 70, z: 0 }),
        block("stone_slab", { x: 0, y: 71, z: 0 }),
        block("air", { x: 0, y: 72, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("stone", { x: 0, y: 71, z: 1 }),
        block("air", { x: 0, y: 70, z: 1 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 72, z: 1 }, { boundingBox: "empty", diggable: false }),
      ],
      expectStatus: "failed",
      expectStopReason: "blocked",
    },
  ] as const;

  for (const tc of stepCases) {
    await t.test(tc.label, async () => {
      const transport = createActionTransport({
        position: tc.position,
        blocks: [
          ...tc.blocks.flatMap(({ position: { x, z } }) => [73, 74].map((y) => block("air", { x, y, z }))),
          ...tc.blocks,
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      if (tc.expectStopReason === "blocked") bot.autoMove = false;
      if ("landingY" in tc) {
        const setPosition = bot.setPosition.bind(bot);
        bot.setPosition = (x, y, z) => setPosition(x, x < -96 ? tc.landingY : y, z);
      }
      const result = await adapter.actions.moveStep({
        direction: tc.direction,
        distance: 1,
        maxDurationMs: 1_500,
      });
      assert.equal(result.status, tc.expectStatus, `${tc.label}: ${result.summary}`);
      assert.equal(result.stopReason, tc.expectStopReason, `${tc.label}: ${result.summary}`);
      await adapter.shutdown();
    });
  }

  await t.test("pillar_step while standing on farmland at y=71.9375 targets (-96,72,-61) instead of rejecting farmland", async () => {
    const transport = createActionTransport({
      position: { x: -95.5, y: 71.9375, z: -60.5 },
      blocks: [
        block("farmland", { x: -96, y: 71, z: -61 }),
        block("air", { x: -96, y: 72, z: -61 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -96, y: 73, z: -61 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -96, y: 74, z: -61 }, { boundingBox: "empty", diggable: false }),
      ],
      items: [{ name: "cobblestone", count: 8, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const setControl = bot.setControlState.bind(bot);
    bot.setControlState = (key, state) => {
      setControl(key, state);
      if (key === "jump") bot.setPosition(-95.5, state ? 73.15 : 73, -60.5);
    };
    assert.ok(adapter.actions.pillarStep !== undefined);
    const result = await adapter.actions.pillarStep({ item: "cobblestone", inventorySlot: 36 });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(bot.getBlock({ x: -96, y: 72, z: -61 })?.name, "cobblestone");
    await adapter.shutdown();
  });
});

test("INC-056: move_step end-support readback handles recessed farmland, ledge-departure ticks over observed air, and unloaded floors", async (t) => {
  const cases = [
    {
      label: "grounded at integer y=65 over recessed farmland completes instead of unknown",
      endY: 65,
      onGround: true,
      destMode: "farmland" as const,
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
      expectEffectsKnown: true,
      expectObservedOutcome: "confirmed" as const,
      expectAttribution: "exact_target_effect" as const,
    },
    {
      label: "grounded ledge-departure tick over observed air reports partial landing_unconfirmed with effectsKnown=true",
      endY: 65.5,
      onGround: true,
      destMode: "observed_air" as const,
      expectStatus: "partial" as const,
      expectStopReason: "landing_unconfirmed",
      expectEffectsKnown: true,
      expectObservedOutcome: "not_observed" as const,
      expectAttribution: "observed_but_unattributed" as const,
    },
    {
      label: "airborne over observed floor reports partial landing_unconfirmed with effectsKnown=true",
      endY: 65.15,
      onGround: false,
      destMode: "stone" as const,
      expectStatus: "partial" as const,
      expectStopReason: "landing_unconfirmed",
      expectEffectsKnown: true,
      expectObservedOutcome: "not_observed" as const,
      expectAttribution: "observed_but_unattributed" as const,
    },
    {
      label: "grounded over unloaded destination floor stays unknown with effectsKnown=false (negative safety)",
      endY: 65,
      onGround: true,
      destMode: "unloaded" as const,
      expectStatus: "unknown" as const,
      expectStopReason: "landing_unconfirmed",
      expectEffectsKnown: false,
      expectObservedOutcome: "unknown" as const,
      expectAttribution: "unknown" as const,
    },
    {
      label: "fractional endY=65.5 with unloaded feet cell stays unknown with effectsKnown=false (negative safety)",
      endY: 65.5,
      onGround: true,
      destMode: "unloaded_feet" as const,
      expectStatus: "unknown" as const,
      expectStopReason: "landing_unconfirmed",
      expectEffectsKnown: false,
      expectObservedOutcome: "unknown" as const,
      expectAttribution: "unknown" as const,
    },
  ];
  for (const row of cases) {
    await t.test(row.label, async () => {
      const blocks = [...floor({ x: 0, z: 0 }, { x: 2, z: 0 }, 64)];
      if (row.destMode === "farmland") {
        blocks.push(
          block("farmland", { x: 1, y: 64, z: 0 }, {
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
        const crossed = x >= 1.45;
        setPosition(x, crossed ? row.endY : y, z);
        if (crossed) {
          bot.entity.onGround = row.onGround;
          if (row.destMode === "unloaded") {
            bot.blockAt = (pos) =>
              pos.x === 1 && pos.y === 64 && pos.z === 0 ? null : origBlockAt(pos);
          } else if (row.destMode === "unloaded_feet") {
            bot.blockAt = (pos) =>
              pos.x === 1 && pos.y === 65 && pos.z === 0 ? null : origBlockAt(pos);
          } else if (row.destMode === "observed_air") {
            bot.blockAt = (pos) =>
              pos.y === 64 && pos.x >= 1
                ? block("air", pos, { boundingBox: "empty", diggable: false })
                : origBlockAt(pos);
          }
        }
      };
      const result = await adapter.actions.moveStep({
        direction: "E",
        distance: 1,
        maxDurationMs: 1_500,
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

test("INC-064: move_step stop=hazard always reports exact hazard block and coordinates even when ahead and support are air", async (t) => {
  const cases = [
    {
      label: "lateral hitbox fire beside drop reports hazard fire with exact cell",
      position: { x: 17.95, y: 63, z: -35.49 },
      direction: "N" as const,
      blocks: [
        block("netherrack", { x: 17, y: 62, z: -36 }),
        block("netherrack", { x: 18, y: 62, z: -36 }),
        block("netherrack", { x: 18, y: 62, z: -37 }),
        block("fire", { x: 18, y: 63, z: -37 }, { boundingBox: "empty", diggable: false }),
        block("netherrack", { x: 17, y: 59, z: -37 }),
      ],
      expectStopReason: "hazard",
      expectMatch: /stop=hazard; .*hazard fire at \(18,63,-37\)/,
      forbidMatch: /stop=edge/,
    },
    {
      label: "one-block step-down onto magma_block reports hazard magma_block at lower floor cell",
      position: { x: 0.5, y: 65, z: 0.5 },
      direction: "E" as const,
      blocks: [
        block("stone", { x: 0, y: 64, z: 0 }),
        block("magma_block", { x: 1, y: 63, z: 0 }),
      ],
      expectStopReason: "hazard",
      expectMatch: /stop=hazard; .*hazard magma_block at \(1,63,0\)/,
      forbidMatch: /stop=edge/,
    },
    {
      label: "direct ahead fire reports hazard fire at ahead cell",
      position: { x: 0.5, y: 65, z: 0.5 },
      direction: "E" as const,
      blocks: [
        block("stone", { x: 0, y: 64, z: 0 }),
        block("stone", { x: 1, y: 64, z: 0 }),
        block("fire", { x: 1, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
      ],
      expectStopReason: "hazard",
      expectMatch: /stop=hazard; .*hazard fire at \(1,65,0\)/,
      forbidMatch: /stop=edge/,
    },
    {
      label: "grounded overhang exit onto fire reports hazard fire from exit probe",
      position: { x: 0.25, y: 65, z: 0.85 },
      direction: "E" as const,
      blocks: [
        block("air", { x: 0, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 66, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("stone", { x: 0, y: 64, z: 1 }),
        block("air", { x: 0, y: 65, z: 1 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 66, z: 1 }, { boundingBox: "empty", diggable: false }),
        block("stone", { x: 1, y: 64, z: 0 }),
        block("air", { x: 1, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 1, y: 66, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("stone", { x: 1, y: 64, z: 1 }),
        block("fire", { x: 1, y: 65, z: 1 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 1, y: 66, z: 1 }, { boundingBox: "empty", diggable: false }),
      ],
      expectStopReason: "hazard",
      expectMatch: /stop=hazard; .*hazard fire at \(1,65,1\)/,
      forbidMatch: /stop=edge/,
    },
    {
      label: "mid-alignment lateral hazard reports exact hazard block and coordinates",
      position: { x: 1.78, y: 65, z: 0.85 },
      direction: "N" as const,
      blocks: [
        ...floor({ x: 1, z: -1 }, { x: 2, z: 1 }, 64),
        ...[1, 2].flatMap((x) => [-1, 0, 1].flatMap((z) => [65, 66].map((y) =>
          block("air", { x, y, z }, { boundingBox: "empty", diggable: false })))),
        block("stone", { x: 2, y: 65, z: -1 }),
      ],
      onLeftControl: (bot: { setBlock: (b: ReturnType<typeof block>) => void }) => {
        bot.setBlock(block("fire", { x: 1, y: 65, z: 1 }, { boundingBox: "empty", diggable: false }));
      },
      expectStopReason: "hazard",
      expectMatch: /stop=hazard; .*hazard fire at \(1,65,1\)/,
      forbidMatch: /stop=blocked/,
    },
    {
      label: "non-hazard air drop reports stop=edge without hazard detail",
      position: { x: 0.5, y: 65, z: 0.5 },
      direction: "E" as const,
      blocks: [
        block("stone", { x: 0, y: 64, z: 0 }),
        block("air", { x: 1, y: 66, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 1, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 1, y: 63, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 1, y: 62, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 1, y: 61, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("stone", { x: 1, y: 60, z: 0 }),
      ],
      expectStopReason: "edge",
      expectMatch: /stop=edge;/,
      forbidMatch: /hazard [a-z0-9_]+ at \(/,
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async () => {
      const transport = createActionTransport({
        position: row.position,
        blocks: row.blocks,
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      if (row.onLeftControl !== undefined) {
        const origSetControlState = bot.setControlState.bind(bot);
        let injected = false;
        bot.setControlState = (control: string, state: boolean) => {
          origSetControlState(control, state);
          if (!injected && control === "left" && state) {
            injected = true;
            row.onLeftControl(bot);
          }
        };
      }
      const result = await adapter.actions.moveStep({
        direction: row.direction,
        distance: 1,
        maxDurationMs: 1_500,
      });
      assert.equal(result.stopReason, row.expectStopReason, `${row.label}: ${result.summary}`);
      assert.match(result.summary, row.expectMatch, `${row.label}: ${result.summary}`);
      assert.doesNotMatch(result.summary, row.forbidMatch, `${row.label}: ${result.summary}`);
      await adapter.shutdown();
    });
  }
});

test("INC-065: move_step allows escaping already-occupied fire/magma_block onto safe ground while still blocking new or deeper hazards", async (t) => {
  const cases = [
    {
      label: "standing in fire at (17.48,63,-35.40) escapes W onto safe netherrack",
      position: { x: 17.48, y: 63, z: -35.4 },
      direction: "W" as const,
      distance: 1,
      blocks: [
        block("netherrack", { x: 17, y: 62, z: -36 }),
        block("fire", { x: 17, y: 63, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 17, y: 64, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("netherrack", { x: 16, y: 62, z: -36 }),
        block("air", { x: 16, y: 63, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 16, y: 64, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("netherrack", { x: 15, y: 62, z: -36 }),
        block("air", { x: 15, y: 63, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 15, y: 64, z: -36 }, { boundingBox: "empty", diggable: false }),
      ],
      expectStatus: "completed",
      expectStopReason: null,
      expectMatch: /move_step W requested 1\.00/,
    },
    {
      label: "standing on magma_block near west edge escapes E onto safe netherrack",
      position: { x: 17.2, y: 63, z: -35.5 },
      direction: "E" as const,
      distance: 1,
      blocks: [
        block("magma_block", { x: 17, y: 62, z: -36 }),
        block("air", { x: 17, y: 63, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 17, y: 64, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("netherrack", { x: 18, y: 62, z: -36 }),
        block("air", { x: 18, y: 63, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 18, y: 64, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("netherrack", { x: 19, y: 62, z: -36 }),
        block("air", { x: 19, y: 63, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 19, y: 64, z: -36 }, { boundingBox: "empty", diggable: false }),
      ],
      expectStatus: "completed",
      expectStopReason: null,
      expectMatch: /move_step E requested 1\.00/,
    },
    {
      label: "standing in fire still stops before stepping into adjacent lava",
      position: { x: 17.48, y: 63, z: -35.4 },
      direction: "E" as const,
      distance: 1,
      blocks: [
        block("netherrack", { x: 17, y: 62, z: -36 }),
        block("fire", { x: 17, y: 63, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 17, y: 64, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("netherrack", { x: 18, y: 62, z: -36 }),
        block("lava", { x: 18, y: 63, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 18, y: 64, z: -36 }, { boundingBox: "empty", diggable: false }),
      ],
      expectStatus: "failed",
      expectStopReason: "hazard",
      expectMatch: /stop=hazard; .*hazard lava at \(18,63,-36\)/,
    },
    {
      label: "grazing east rim of fire still stops when stepping deeper W into fire",
      position: { x: 17.93, y: 63, z: -35.45 },
      direction: "W" as const,
      distance: 1,
      blocks: [
        block("netherrack", { x: 17, y: 62, z: -36 }),
        block("fire", { x: 17, y: 63, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 17, y: 64, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("netherrack", { x: 18, y: 62, z: -36 }),
        block("air", { x: 18, y: 63, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 18, y: 64, z: -36 }, { boundingBox: "empty", diggable: false }),
      ],
      expectStatus: "failed",
      expectStopReason: "hazard",
      expectMatch: /stop=hazard; .*hazard fire at \(17,63,-36\)/,
    },
    {
      label: "standing on magma_block still stops before stepping onto another magma_block",
      position: { x: 17.2, y: 63, z: -35.5 },
      direction: "E" as const,
      distance: 1,
      blocks: [
        block("magma_block", { x: 17, y: 62, z: -36 }),
        block("air", { x: 17, y: 63, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 17, y: 64, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("magma_block", { x: 18, y: 62, z: -36 }),
        block("air", { x: 18, y: 63, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 18, y: 64, z: -36 }, { boundingBox: "empty", diggable: false }),
      ],
      expectStatus: "failed",
      expectStopReason: "hazard",
      expectMatch: /stop=hazard; .*hazard magma_block at \(18,62,-36\)/,
    },
    {
      label: "standing on magma_block still stops on short step staying inside magma_block",
      position: { x: 17.2, y: 63, z: -35.5 },
      direction: "E" as const,
      distance: 0.4,
      blocks: [
        block("magma_block", { x: 17, y: 62, z: -36 }),
        block("air", { x: 17, y: 63, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 17, y: 64, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("netherrack", { x: 18, y: 62, z: -36 }),
        block("air", { x: 18, y: 63, z: -36 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 18, y: 64, z: -36 }, { boundingBox: "empty", diggable: false }),
      ],
      expectStatus: "failed",
      expectStopReason: "hazard",
      expectMatch: /stop=hazard; .*hazard magma_block at \(17,62,-36\)/,
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async () => {
      const transport = createActionTransport({
        position: row.position,
        blocks: row.blocks,
      });
      const adapter = createActionAdapter(transport);
      await startActionAdapter(adapter, transport);
      const result = await adapter.actions.moveStep({
        direction: row.direction,
        distance: row.distance,
        maxDurationMs: 1_500,
      });
      assert.equal(result.status, row.expectStatus, `${row.label}: ${result.summary}`);
      assert.equal(result.stopReason, row.expectStopReason, `${row.label}: ${result.summary}`);
      assert.match(result.summary, row.expectMatch, `${row.label}: ${result.summary}`);
      await adapter.shutdown();
    });
  }
});

test("INC-069: recessed auto-step ceiling clearance matches prismarine-physics (+0.6m step lift)", async (t) => {
  const soulSandShape = { boundingBox: "block" as const, shapes: [[0, 0, 0, 1, 0.875, 1]] as const };
  const farmlandShape = { boundingBox: "block" as const, shapes: [[0, 0, 0, 1, 0.9375, 1]] as const };
  const bottomSlabShape = { boundingBox: "block" as const, shapes: [[0, 0, 0, 1, 0.5, 1]] as const };
  const airOpts = { boundingBox: "empty" as const, diggable: false };

  const cases = [
    {
      label: "move_step soul_sand -> netherrack with (-7,35,-56)=netherrack reports ceiling blocker instead of 1-block step-up",
      mode: "step" as const,
      position: { x: -7.5, y: 32.875, z: -55.5 },
      landingY: 33,
      blocks: [
        block("soul_sand", { x: -8, y: 32, z: -56 }, soulSandShape),
        block("netherrack", { x: -7, y: 32, z: -56 }),
        ...[33, 34, 35].map((y) => block("air", { x: -8, y, z: -56 }, airOpts)),
        ...[33, 34].map((y) => block("air", { x: -7, y, z: -56 }, airOpts)),
        block("netherrack", { x: -7, y: 35, z: -56 }),
      ],
      expectStatus: "failed" as const,
      expectStopReason: "blocked" as string | null,
      expectMatch: /ceiling blocked at \(-7,35,-56\)=netherrack/,
      forbidMatch: /1-block step-up|one-block ascent/,
    },
    {
      label: "walk_waypoints preflight rejects soul_sand -> netherrack with (-7,35,-56)=netherrack and names (-7,35,-56)",
      mode: "waypoints" as const,
      position: { x: -7.5, y: 32.875, z: -55.5 },
      landingY: 33,
      waypoint: { x: -6.5, y: 33, z: -55.5 },
      blocks: [
        block("soul_sand", { x: -8, y: 32, z: -56 }, soulSandShape),
        block("netherrack", { x: -7, y: 32, z: -56 }),
        ...[33, 34, 35].map((y) => block("air", { x: -8, y, z: -56 }, airOpts)),
        ...[33, 34].map((y) => block("air", { x: -7, y, z: -56 }, airOpts)),
        block("netherrack", { x: -7, y: 35, z: -56 }),
      ],
      expectStatus: "rejected" as const,
      expectStopReason: "blocked" as string | null,
      expectMatch: /obstructed by netherrack at \(-7,35,-56\)/,
    },
    {
      label: "move_step farmland -> dirt with (1,67,0)=stone reports ceiling blocker at (1,67,0)",
      mode: "step" as const,
      position: { x: 0.5, y: 64.9375, z: 0.5 },
      landingY: 65,
      blocks: [
        block("farmland", { x: 0, y: 64, z: 0 }, farmlandShape),
        block("dirt", { x: 1, y: 64, z: 0 }),
        ...[65, 66, 67].map((y) => block("air", { x: 0, y, z: 0 }, airOpts)),
        ...[65, 66].map((y) => block("air", { x: 1, y, z: 0 }, airOpts)),
        block("stone", { x: 1, y: 67, z: 0 }),
      ],
      expectStatus: "failed" as const,
      expectStopReason: "blocked" as string | null,
      expectMatch: /ceiling blocked at \(1,67,0\)=stone/,
      forbidMatch: /1-block step-up|one-block ascent/,
    },
    {
      label: "negative: 2-high corridor with both (-8,35,-56) and (-7,35,-56) solid clamps lift and completes",
      mode: "step" as const,
      position: { x: -7.5, y: 32.875, z: -55.5 },
      landingY: 33,
      blocks: [
        block("soul_sand", { x: -8, y: 32, z: -56 }, soulSandShape),
        block("netherrack", { x: -7, y: 32, z: -56 }),
        ...[33, 34].map((y) => block("air", { x: -8, y, z: -56 }, airOpts)),
        ...[33, 34].map((y) => block("air", { x: -7, y, z: -56 }, airOpts)),
        block("netherrack", { x: -8, y: 35, z: -56 }),
        block("netherrack", { x: -7, y: 35, z: -56 }),
      ],
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
    },
    {
      label: "negative: open sky above (-7,35,-56)=air completes",
      mode: "step" as const,
      position: { x: -7.5, y: 32.875, z: -55.5 },
      landingY: 33,
      blocks: [
        block("soul_sand", { x: -8, y: 32, z: -56 }, soulSandShape),
        block("netherrack", { x: -7, y: 32, z: -56 }),
        ...[33, 34, 35].map((y) => block("air", { x: -8, y, z: -56 }, airOpts)),
        ...[33, 34, 35].map((y) => block("air", { x: -7, y, z: -56 }, airOpts)),
      ],
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
    },
    {
      label: "negative: bottom stone_slab (64.5) -> stone (65.0) with (1,67,0)=stone completes (64.5+2.4=66.9 < 67)",
      mode: "step" as const,
      position: { x: 0.5, y: 64.5, z: 0.5 },
      landingY: 65,
      blocks: [
        block("stone_slab", { x: 0, y: 64, z: 0 }, bottomSlabShape),
        block("stone", { x: 1, y: 64, z: 0 }),
        ...[65, 66, 67].map((y) => block("air", { x: 0, y, z: 0 }, airOpts)),
        ...[65, 66].map((y) => block("air", { x: 1, y, z: 0 }, airOpts)),
        block("stone", { x: 1, y: 67, z: 0 }),
      ],
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async () => {
      const transport = createActionTransport({
        position: row.position,
        blocks: row.blocks,
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      const setPosition = bot.setPosition.bind(bot);
      const crossX = Math.floor(row.position.x) + 1;
      bot.setPosition = (x, y, z) => setPosition(x, x >= crossX ? row.landingY : y, z);
      const result =
        row.mode === "waypoints"
          ? await adapter.actions.walkWaypoints({
              waypoints: [row.waypoint!],
              allowStepUp: true,
              allowStepDown: true,
              maxDurationMs: 1_500,
            })
          : await adapter.actions.moveStep({
              direction: "E",
              distance: 1,
              allowStepUp: true,
              maxDurationMs: 1_500,
            });
      assert.equal(result.status, row.expectStatus, `${row.label}: ${result.summary}`);
      assert.equal(result.stopReason, row.expectStopReason, `${row.label}: ${result.summary}`);
      if ("expectMatch" in row && row.expectMatch !== undefined) {
        assert.match(result.summary, row.expectMatch, `${row.label}: ${result.summary}`);
      }
      if ("forbidMatch" in row && row.forbidMatch !== undefined) {
        assert.doesNotMatch(result.summary, row.forbidMatch, `${row.label}: ${result.summary}`);
      }
      await adapter.shutdown();
    });
  }
});

test("INC-073: move_step stop=blocked always reports exact obstructing block and coordinates when hitbox hits a block one cell past ahead", async (t) => {
  const airOpts = { boundingBox: "empty" as const, diggable: false };
  const cases = [
    {
      label: "R83 10:55:17Z 2-high solid wall at (20,17..18,-229) past air ahead(19,17,-229)",
      position: { x: 19.17, y: 17, z: -228.5 },
      direction: "E" as const,
      blocks: [
        block("stone", { x: 19, y: 16, z: -229 }),
        ...[17, 18, 19].map((y) => block("air", { x: 19, y, z: -229 }, airOpts)),
        block("stone", { x: 20, y: 16, z: -229 }),
        block("stone", { x: 20, y: 17, z: -229 }),
        block("stone", { x: 20, y: 18, z: -229 }),
      ],
      expectMatch: /obstructed by solid wall at \(20,17,-229\)=stone and \(20,18,-229\)=stone/,
    },
    {
      label: "R83 10:56:18Z 1-block step-up at (19,17,-231) past air ahead(19,17,-230) with allowStepUp=false",
      position: { x: 19.5, y: 17, z: -229.17 },
      direction: "N" as const,
      blocks: [
        block("stone", { x: 19, y: 16, z: -230 }),
        ...[17, 18, 19].map((y) => block("air", { x: 19, y, z: -230 }, airOpts)),
        block("stone", { x: 19, y: 16, z: -231 }),
        block("stone", { x: 19, y: 17, z: -231 }),
        ...[18, 19].map((y) => block("air", { x: 19, y, z: -231 }, airOpts)),
      ],
      expectMatch: /obstructed by stone at \(19,17,-231\); 1-block step-up; allowStepUp defaults to false/,
    },
    {
      label: "1-block step-up at (19,17,-231) past air ahead with ceiling blocked at (19,19,-231)",
      position: { x: 19.5, y: 17, z: -229.17 },
      direction: "N" as const,
      blocks: [
        block("stone", { x: 19, y: 16, z: -230 }),
        ...[17, 18, 19].map((y) => block("air", { x: 19, y, z: -230 }, airOpts)),
        block("stone", { x: 19, y: 16, z: -231 }),
        block("stone", { x: 19, y: 17, z: -231 }),
        block("air", { x: 19, y: 18, z: -231 }, airOpts),
        block("netherrack", { x: 19, y: 19, z: -231 }),
      ],
      expectMatch: /obstructed by stone at \(19,17,-231\) with ceiling blocked at \(19,19,-231\)=netherrack/,
    },
    {
      label: "head-level overhang at (20,18,-229) past air ahead(19,17,-229)",
      position: { x: 19.17, y: 17, z: -228.5 },
      direction: "E" as const,
      blocks: [
        block("stone", { x: 19, y: 16, z: -229 }),
        ...[17, 18, 19].map((y) => block("air", { x: 19, y, z: -229 }, airOpts)),
        block("stone", { x: 20, y: 16, z: -229 }),
        block("air", { x: 20, y: 17, z: -229 }, airOpts),
        block("cobblestone", { x: 20, y: 18, z: -229 }),
      ],
      expectMatch: /obstructed by cobblestone at \(20,18,-229\)/,
    },
    {
      label: "negative: lateral corner_blocker reports corner_blocker without duplicating obstructed by",
      position: { x: 19.17, y: 17, z: -228.15 },
      direction: "E" as const,
      blocks: [
        block("stone", { x: 19, y: 16, z: -229 }),
        ...[17, 18, 19].map((y) => block("air", { x: 19, y, z: -229 }, airOpts)),
        block("stone", { x: 20, y: 16, z: -229 }),
        ...[17, 18, 19].map((y) => block("air", { x: 20, y, z: -229 }, airOpts)),
        block("stone", { x: 19, y: 16, z: -228 }),
        block("stone", { x: 19, y: 17, z: -228 }),
        block("stone", { x: 19, y: 18, z: -228 }),
        block("stone", { x: 20, y: 16, z: -228 }),
        block("cobblestone", { x: 20, y: 17, z: -228 }),
        block("cobblestone", { x: 20, y: 18, z: -228 }),
        block("stone", { x: 19, y: 17, z: -230 }),
        block("stone", { x: 19, y: 18, z: -230 }),
      ],
      expectMatch: /corner_blocker=\(19,17,-228\):stone/,
      forbidMatch: /obstructed by/,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const transport = createActionTransport({
        position: row.position,
        blocks: row.blocks,
      });
      const adapter = createActionAdapter(transport);
      await startActionAdapter(adapter, transport);
      const result = await adapter.actions.moveStep({
        direction: row.direction,
        distance: 2,
        maxDurationMs: 1_500,
      });
      assert.equal(result.status, "failed", `${row.label}: ${result.summary}`);
      assert.equal(result.stopReason, "blocked", `${row.label}: ${result.summary}`);
      assert.match(result.summary, row.expectMatch, `${row.label}: ${result.summary}`);
      if ("forbidMatch" in row) {
        assert.doesNotMatch(result.summary, row.forbidMatch, `${row.label}: ${result.summary}`);
      }
      await adapter.shutdown();
    });
  }
});

