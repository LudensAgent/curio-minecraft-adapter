import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import type { MinecraftClimbSegmentActionRequest } from "../src/actions/types.ts";
import { createMinecraftNavigation } from "../src/navigation/index.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import {
  blockStateObservation,
  createNavigationHarness,
  NAVIGATION_NOW,
} from "./fixtures/navigation-fixtures.ts";

type ClimbBlockKind = "ladder" | "vine" | "scaffolding";

async function climbFixture(
  t: TestContext,
  options: {
    readonly start: { x: number; y: number; z: number };
    readonly onGround: boolean;
    readonly climbBlock: ClimbBlockKind;
    readonly climbColumn?: { x: number; z: number; minY: number; maxY: number };
    readonly missingYs?: readonly number[];
    readonly floorY?: number;
    readonly extraSolid?: readonly { x: number; y: number; z: number }[];
    readonly stuck?: boolean;
  }
) {
  const col = options.climbColumn ?? { x: 0, z: 0, minY: 64, maxY: 74 };
  const missingSet = new Set(options.missingYs ?? []);
  const floorY = options.floorY ?? 63;
  const solidSet = new Set<string>(
    (options.extraSolid ?? []).map((p) => `${p.x},${p.y},${p.z}`)
  );
  const blocks = [];
  for (let x = -2; x <= 3; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      for (let y = floorY - 1; y <= col.maxY + 3; y += 1) {
        const key = `${x},${y},${z}`;
        if (y === floorY || solidSet.has(key)) {
          blocks.push(block("stone", { x, y, z }));
        } else if (
          x === col.x &&
          z === col.z &&
          y >= col.minY &&
          y <= col.maxY &&
          !missingSet.has(y)
        ) {
          blocks.push(
            block(options.climbBlock, { x, y, z }, { boundingBox: "empty" })
          );
        } else {
          blocks.push(block("air", { x, y, z }, { boundingBox: "empty" }));
        }
      }
    }
  }

  const transport = createActionTransport({
    position: options.start,
    blocks,
    onGround: options.onGround,
  });
  const adapter = createActionAdapter(transport, { now: () => Date.now() });
  const bot = await startActionAdapter(adapter, transport);
  bot.autoMove = false;
  t.after(() => adapter.shutdown());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });

  let position = { ...options.start };
  let grounded = options.onGround;
  let maxFallSpeed = 0;
  const samples: Array<{
    position: typeof position;
    grounded: boolean;
    forward: boolean;
    jump: boolean;
    sneak: boolean;
  }> = [];

  const isClimbableCell = (x: number, y: number, z: number): ClimbBlockKind | null => {
    const b = bot.getBlock({ x, y, z });
    if (b?.name === "ladder" || b?.name === "vine" || b?.name === "scaffolding") {
      return b.name;
    }
    return null;
  };
  const isSolidCell = (x: number, y: number, z: number): boolean => {
    const b = bot.getBlock({ x, y, z });
    return b !== null && b.name === "stone";
  };

  function physicsTick() {
    const { forward, jump, sneak } = bot.controls;
    samples.push({ position: { ...position }, grounded, forward, jump, sneak });
    if (options.stuck) {
      bot.entity.isCollidedHorizontally = true;
      return;
    }
    const fx = Math.floor(position.x);
    const fy = Math.floor(position.y);
    const fz = Math.floor(position.z);
    const climbHere =
      isClimbableCell(fx, fy, fz) ?? isClimbableCell(fx, fy - 1, fz);
    const yaw = Number(bot.entity.yaw);
    let nx = position.x;
    let ny = position.y;
    let nz = position.z;

    if (forward) {
      const step = 0.2;
      nx -= Math.sin(yaw) * step;
      nz -= Math.cos(yaw) * step;
    }

    if (climbHere === "ladder" || climbHere === "vine") {
      if (jump) {
        ny += 0.22;
        grounded = false;
      } else if (sneak) {
        // Holding sneak clings in place on ladder/vine.
        grounded = false;
      } else {
        ny -= 0.25;
        maxFallSpeed = Math.max(maxFallSpeed, 0.25);
      }
    } else if (climbHere === "scaffolding") {
      if (jump) {
        ny += 0.22;
        grounded = false;
      } else if (sneak) {
        ny -= 0.22;
        grounded = false;
      } else {
        // Without sneak, player stands on top of scaffolding.
        grounded = true;
      }
    } else if (!grounded) {
      ny -= 0.4;
      maxFallSpeed = Math.max(maxFallSpeed, 0.4);
    }

    const nfx = Math.floor(nx);
    const nfz = Math.floor(nz);
    const nfy = Math.floor(ny);
    if (isSolidCell(nfx, nfy - 1, nfz) && ny <= nfy + 0.05) {
      ny = nfy;
      grounded = true;
    } else if (isSolidCell(nfx, nfy, nfz)) {
      // Standing surface top at nfy + 1.
      ny = nfy + 1;
      grounded = true;
    } else if (climbHere !== "scaffolding" || jump || sneak) {
      grounded = false;
    }

    position = { x: nx, y: ny, z: nz };
    Object.assign(bot.entity, { position, onGround: grounded });
  }

  const climbSegment = adapter.actions.climbSegment;
  assert.ok(climbSegment);
  return {
    bot,
    samples,
    get position() {
      return position;
    },
    get grounded() {
      return grounded;
    },
    get maxFallSpeed() {
      return maxFallSpeed;
    },
    async run(request: MinecraftClimbSegmentActionRequest, beforeTick?: () => void) {
      let done = false;
      const pending = climbSegment(request).finally(() => {
        done = true;
      });
      for (let poll = 0; poll <= 605 && !done; poll += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (done) break;
        if (poll % 2 === 1) {
          beforeTick?.();
          physicsTick();
        }
        t.mock.timers.tick(25);
      }
      assert.ok(done, "climb_segment must finish within its bounded timeout");
      return pending;
    },
  };
}

test("climb_segment executes vine descent, ladder ascent/descent, scaffolding descent, and platform entry/exit", async (t) => {
  const cases = [
    {
      label: "high canopy vine descent to solid ground (zero uncontrolled fall)",
      climbBlock: "vine" as const,
      start: { x: 0.5, y: 74, z: 0.5 },
      target: { x: 0.5, y: 64, z: 0.5 },
      onGround: false,
      expectGroundedEnd: true,
      expectSneakUsed: false,
      expectJumpUsed: false,
    },
    {
      label: "mine-shaft ladder ascent",
      climbBlock: "ladder" as const,
      start: { x: 0.5, y: 64, z: 0.5 },
      target: { x: 0.5, y: 70, z: 0.5 },
      onGround: true,
      expectGroundedEnd: false,
      expectSneakUsed: false,
      expectJumpUsed: true,
    },
    {
      label: "mine-shaft ladder descent to shaft floor",
      climbBlock: "ladder" as const,
      start: { x: 0.5, y: 70, z: 0.5 },
      target: { x: 0.5, y: 64, z: 0.5 },
      onGround: false,
      expectGroundedEnd: true,
      expectSneakUsed: false,
      expectJumpUsed: false,
    },
    {
      label: "scaffolding controlled descent uses sneak",
      climbBlock: "scaffolding" as const,
      start: { x: 0.5, y: 70, z: 0.5 },
      target: { x: 0.5, y: 64, z: 0.5 },
      onGround: true,
      expectGroundedEnd: true,
      expectSneakUsed: true,
      expectJumpUsed: false,
    },
    {
      label: "horizontal entry from platform onto hanging ladder",
      climbBlock: "ladder" as const,
      start: { x: 1.5, y: 68, z: 0.5 },
      target: { x: 0.5, y: 68, z: 0.5 },
      onGround: true,
      extraSolid: [{ x: 1, y: 67, z: 0 }],
      expectGroundedEnd: false,
      expectSneakUsed: false,
      expectJumpUsed: false,
    },
    {
      label: "horizontal exit from ladder onto adjacent platform",
      climbBlock: "ladder" as const,
      start: { x: 0.5, y: 68, z: 0.5 },
      target: { x: 1.5, y: 68, z: 0.5 },
      onGround: false,
      extraSolid: [{ x: 1, y: 67, z: 0 }],
      expectGroundedEnd: true,
      expectSneakUsed: false,
      expectJumpUsed: null,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const fixture = await climbFixture(t, {
        start: row.start,
        onGround: row.onGround,
        climbBlock: row.climbBlock,
        extraSolid: "extraSolid" in row ? row.extraSolid : undefined,
      });
      const result = await fixture.run({ target: row.target });
      assert.equal(
        result.status,
        "completed",
        `${result.summary}; final=${JSON.stringify(fixture.position)}`
      );
      assert.equal(result.actionType, "climb_segment");
      assert.equal(result.stopReason, null);
      assert.ok(Math.abs(fixture.position.y - row.target.y) <= 0.4);
      assert.equal(Math.floor(fixture.position.x), Math.floor(row.target.x));
      assert.equal(Math.floor(fixture.position.z), Math.floor(row.target.z));
      if (row.expectGroundedEnd) {
        assert.equal(fixture.grounded, true);
      }
      assert.equal(
        fixture.samples.some((s) => s.sneak),
        row.expectSneakUsed
      );
      if (row.expectJumpUsed !== null) {
        assert.equal(
          fixture.samples.some((s) => s.jump),
          row.expectJumpUsed
        );
      }
      assert.ok(fixture.maxFallSpeed <= 0.25, "controlled climb must avoid uncontrolled freefall");
      assert.ok(Object.values(fixture.bot.controls).every((held) => !held));
      assert.equal(result.controlState?.releaseConfirmed, true);
    });
  }
});

test("climb_segment stops safely on missing mid-column climbable, stall, timeout, and AbortSignal", async (t) => {
  await t.test("missing mid-column climbable stops with climbable_missing", async (t) => {
    const fixture = await climbFixture(t, {
      start: { x: 0.5, y: 74, z: 0.5 },
      onGround: false,
      climbBlock: "vine",
      missingYs: [69, 70, 71],
    });
    const result = await fixture.run({ target: { x: 0.5, y: 64, z: 0.5 } });
    assert.equal(result.stopReason, "climbable_missing", result.summary);
    assert.notEqual(result.status, "completed");
    assert.ok(Object.values(fixture.bot.controls).every((held) => !held));
    assert.equal(result.controlState?.releaseConfirmed, true);
  });

  for (const [timeoutMs, expected] of [
    [3_000, "blocked"],
    [150, "timeout"],
  ] as const) {
    await t.test(`stuck climb stops with ${expected}`, async (t) => {
      const fixture = await climbFixture(t, {
        start: { x: 0.5, y: 64, z: 0.5 },
        onGround: true,
        climbBlock: "ladder",
        stuck: true,
      });
      const result = await fixture.run({
        target: { x: 0.5, y: 70, z: 0.5 },
        timeoutMs,
      });
      assert.equal(result.stopReason, expected, result.summary);
      assert.notEqual(result.status, "completed");
      assert.ok(Object.values(fixture.bot.controls).every((held) => !held));
      assert.equal(result.controlState?.releaseConfirmed, true);
    });
  }

  await t.test("AbortSignal cancels climbing and releases controls immediately", async (t) => {
    const fixture = await climbFixture(t, {
      start: { x: 0.5, y: 64, z: 0.5 },
      onGround: true,
      climbBlock: "ladder",
    });
    const controller = new AbortController();
    const result = await fixture.run(
      { target: { x: 0.5, y: 72, z: 0.5 }, signal: controller.signal },
      () => {
        if (fixture.position.y >= 65.5) controller.abort();
      }
    );
    assert.ok(controller.signal.aborted);
    assert.equal(result.status, "cancelled", result.summary);
    assert.equal(result.stopReason, "aborted");
    assert.ok(Object.values(fixture.bot.controls).every((held) => !held));
    assert.equal(result.controlState?.releaseConfirmed, true);
  });

  await t.test("rejects malformed inputs and non-climbable airborne start without touching controls", async (t) => {
    const fixture = await climbFixture(t, {
      start: { x: 2.5, y: 68, z: 0.5 },
      onGround: false,
      climbBlock: "ladder",
    });
    for (const [label, request, expected] of [
      ["non-finite target", { target: { x: 2.5, y: Infinity, z: 0.5 } }, "invalid_input"],
      ["invalid timeout", { target: { x: 2.5, y: 64, z: 0.5 }, timeoutMs: 15_001 }, "invalid_input"],
      ["airborne non-climbable start", { target: { x: 2.5, y: 64, z: 0.5 } }, "not_climbable"],
    ] as const) {
      const result = await fixture.run(request);
      assert.equal(result.status, "rejected", label);
      assert.equal(result.stopReason, expected, label);
    }
    assert.equal(
      fixture.bot.calls.some((call) => call.method === "setControlState"),
      false
    );
  });
});

test("travel_to plans and executes vine canopy descent and ladder shaft ascent, and enforces allowedModes autonomy", async (t) => {
  await t.test("canopy vine descent reaches ground via bounded climb segments", async (t) => {
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    const obs = [];
    for (let x = -1; x <= 2; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        for (let y = 63; y <= 76; y += 1) {
          if (y === 63) {
            obs.push(blockStateObservation({ x, y, z }, "stone"));
          } else if (x === 0 && z === 0 && y >= 64 && y <= 74) {
            obs.push(blockStateObservation({ x, y, z }, "vine", { south: "true" }));
          } else if (x === 0 && z === 1 && y >= 64 && y <= 74) {
            obs.push(blockStateObservation({ x, y, z }, "jungle_log"));
          } else if (x === 1 && z === 0 && y === 73) {
            obs.push(blockStateObservation({ x, y, z }, "jungle_leaves"));
          } else {
            obs.push(blockStateObservation({ x, y, z }, "air"));
          }
        }
      }
    }
    await harness.observe(obs);

    const solid = (x: number, y: number, z: number) =>
      y === 63 || (x === 1 && y === 73 && z === 0) || (x === 0 && z === 1 && y >= 64 && y <= 74);
    const body = createFakeBody({ position: { x: 1.5, y: 74, z: 0.5 }, solid });
    const fixtureReceipt = await body.actions.look({ yaw: 0, pitch: 0 });
    const climbTargets: Array<{ x: number; y: number; z: number }> = [];
    const navBody = {
      ...body,
      captureSnapshot(options?: Parameters<typeof body.captureSnapshot>[0]) {
        const snap = body.captureSnapshot(options);
        return Object.freeze({
          ...snap,
          observations: Object.freeze(
            snap.observations.filter((item) => item.subject.kind !== "block")
          ),
        });
      },
      readBlocks(positions: readonly { x: number; y: number; z: number }[]) {
        return {
          dimension: "overworld",
          sourceEpoch: 1,
          facts: positions.map((pos) => ({
            position: pos,
            status: "observed" as const,
            block:
              pos.x === 0 && pos.z === 0 && pos.y >= 64 && pos.y <= 74
                ? "vine"
                : solid(pos.x, pos.y, pos.z)
                  ? "stone"
                  : "air",
            properties: {},
            observedAt: NAVIGATION_NOW,
          })),
        };
      },
      actions: {
        ...body.actions,
        async climbSegment(request: MinecraftClimbSegmentActionRequest) {
          climbTargets.push({ ...request.target });
          body.setPosition(request.target);
          return {
            ...fixtureReceipt,
            actionId: `climb-${climbTargets.length}`,
            actionType: "climb_segment" as const,
          };
        },
      },
    };
    const navigation = createMinecraftNavigation({
      body: navBody,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    const result = await navigation.travelTo({
      delegationId: "canopy-vine-descent",
      target: { kind: "feet", position: { x: 0.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
      allowedModes: ["walk", "step", "drop", "jump", "ladder"],
    });

    assert.equal(result.status, "ARRIVED", result.summary);
    assert.ok(climbTargets.length >= 2, `expected entry + vertical climb segments, got ${climbTargets.length}`);
    assert.deepEqual(result.lastPosition, { x: 0.5, y: 64, z: 0.5 });
    assert.ok(result.segments.some((seg) => seg.kind === "ladder"));
  });

  await t.test("mine-shaft ladder ascent enters, climbs, and exits onto upper ledge", async (t) => {
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    const obs = [];
    for (let x = -1; x <= 3; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        for (let y = 63; y <= 71; y += 1) {
          if (y === 63 || (x === 2 && y === 68 && z === 0)) {
            obs.push(blockStateObservation({ x, y, z }, "stone"));
          } else if (x === 1 && z === 0 && y >= 64 && y <= 69) {
            obs.push(blockStateObservation({ x, y, z }, "ladder", { facing: "north" }));
          } else if (x === 1 && z === 1 && y >= 64 && y <= 69) {
            obs.push(blockStateObservation({ x, y, z }, "stone"));
          } else {
            obs.push(blockStateObservation({ x, y, z }, "air"));
          }
        }
      }
    }
    await harness.observe(obs);

    const solid = (x: number, y: number, z: number) =>
      y === 63 || (x === 2 && y === 68 && z === 0) || (x === 1 && z === 1 && y >= 64 && y <= 69);
    const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 }, solid });
    const fixtureReceipt = await body.actions.look({ yaw: 0, pitch: 0 });
    let climbCalls = 0;
    const navBody = {
      ...body,
      captureSnapshot(options?: Parameters<typeof body.captureSnapshot>[0]) {
        const snap = body.captureSnapshot(options);
        return Object.freeze({
          ...snap,
          observations: Object.freeze(
            snap.observations.filter((item) => item.subject.kind !== "block")
          ),
        });
      },
      readBlocks(positions: readonly { x: number; y: number; z: number }[]) {
        return {
          dimension: "overworld",
          sourceEpoch: 1,
          facts: positions.map((pos) => ({
            position: pos,
            status: "observed" as const,
            block:
              pos.x === 1 && pos.z === 0 && pos.y >= 64 && pos.y <= 69
                ? "ladder"
                : solid(pos.x, pos.y, pos.z)
                  ? "stone"
                  : "air",
            properties: {},
            observedAt: NAVIGATION_NOW,
          })),
        };
      },
      actions: {
        ...body.actions,
        async climbSegment(request: MinecraftClimbSegmentActionRequest) {
          climbCalls += 1;
          body.setPosition(request.target);
          return {
            ...fixtureReceipt,
            actionId: `shaft-climb-${climbCalls}`,
            actionType: "climb_segment" as const,
          };
        },
      },
    };
    const navigation = createMinecraftNavigation({
      body: navBody,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    const result = await navigation.travelTo({
      delegationId: "shaft-ladder-ascent",
      target: { kind: "feet", position: { x: 2.5, y: 69, z: 0.5 } },
      arrival: { kind: "exact" },
      allowedModes: ["walk", "ladder"],
    });

    assert.equal(result.status, "ARRIVED", result.summary);
    assert.ok(climbCalls >= 2, `expected ladder ascent + exit calls, got ${climbCalls}`);
    assert.deepEqual(result.lastPosition, { x: 2.5, y: 69, z: 0.5 });
  });

  await t.test("negative autonomy: omitting ladder from allowedModes never climbs a ladder", async (t) => {
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    const obs = [];
    for (let x = -1; x <= 2; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        for (let y = 63; y <= 70; y += 1) {
          if (y === 63 || (x === 1 && y === 68 && z === 0)) {
            obs.push(blockStateObservation({ x, y, z }, "stone"));
          } else if (x === 0 && z === 0 && y >= 64 && y <= 69) {
            obs.push(blockStateObservation({ x, y, z }, "ladder", { facing: "north" }));
          } else {
            obs.push(blockStateObservation({ x, y, z }, "air"));
          }
        }
      }
    }
    await harness.observe(obs);

    const solid = (x: number, y: number, z: number) => y === 63 || (x === 1 && y === 68 && z === 0);
    const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 }, solid });
    let climbCalls = 0;
    const navBody = {
      ...body,
      actions: {
        ...body.actions,
        async climbSegment() {
          climbCalls += 1;
          throw new Error("climbSegment must never be invoked when ladder is omitted from allowedModes");
        },
      },
    };
    const navigation = createMinecraftNavigation({
      body: navBody,
      spatial: harness.memory,
      now: () => NAVIGATION_NOW,
    });
    const result = await navigation.travelTo({
      delegationId: "no-ladder-allowed",
      target: { kind: "feet", position: { x: 1.5, y: 69, z: 0.5 } },
      arrival: { kind: "exact" },
      allowedModes: ["walk", "step", "drop", "jump"],
    });

    assert.notEqual(result.status, "ARRIVED");
    assert.equal(climbCalls, 0);
    assert.equal(result.segments.some((seg) => seg.kind === "ladder"), false);
  });
});
