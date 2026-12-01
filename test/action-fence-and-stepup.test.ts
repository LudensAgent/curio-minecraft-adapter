import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { block, createActionAdapter, createActionTransport, startActionAdapter } from "./fixtures/action-owner.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";

function terrain(minZ = -1, maxZ = 2) {
  return Array.from({ length: maxZ - minZ + 1 }, (_, i) => i + minZ).flatMap((z) =>
    [-1, 0, 1].flatMap((x) => [61, 62, 63, 64, 65, 66, 67, 68].map((y) =>
      block(y === 63 ? "stone" : "air", { x, y, z })
    ))
  );
}

test("move_step reports the actual height of a barrier with empty block properties", async (t) => {
  const cases = [
    { name: "oak_fence" },
    { name: "cobblestone_wall" },
    { name: "oak_fence_gate" },
    { name: "oak_fence", stepDown: true },
  ];
  for (const { name, stepDown = false } of cases) {
    await t.test(stepDown ? `${name} after stepping down` : name, async (t) => {
      const transport = createActionTransport({
        position: { x: 0.5, y: stepDown ? 65 : 64, z: 0.5 },
        blocks: [
          ...terrain(),
          ...(stepDown ? [block("stone", { x: 0, y: 64, z: 0 })] : []),
          block(name, { x: 0, y: 64, z: stepDown ? 2 : 1 }),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      if (stepDown) {
        bot.moveSpeed = 0.1;
        const setPosition = bot.setPosition.bind(bot);
        bot.setPosition = (x, _y, z) => {
          bot.entity.onGround = z <= 1.2 || z >= 1.3;
          setPosition(x, z >= 1.3 ? 64 : z > 1.2 ? 64.7 : 65, z);
        };
      }
      const result = await adapter.actions.moveStep({ direction: "S", distance: stepDown ? 2.5 : 1, allowStepUp: false });
      assert.equal(result.stopReason, "blocked", result.summary);
      assert.equal(bot.getPosition().y, 64);
      assert.match(result.summary, new RegExp(`${name} is 1.5 blocks tall and cannot be jumped over`));
      assert.doesNotMatch(result.summary, /1-block step-up|one-block ascent/);
      assert.equal(bot.calls.some(({ method, args }) =>
        method === "setControlState" && args[1] === true && ["jump", "back"].includes(String(args[0]))
      ), false);
    });
  }
});

test("ground movement verifies a protruding support before allowing a deeper dismount", async (t) => {
  const cases = [
    { from: "oak_fence", y: 65.5, to: "stone", landing: 64, blockY: 63, stop: null },
    { from: "cobblestone_wall", y: 65.5, to: "farmland", landing: 63.9375, blockY: 63, stop: null },
    { from: "oak_fence_gate", y: 65.5, to: "stone", landing: 64, blockY: 63, stop: null },
    { from: "oak_fence_gate", y: 65.5, to: "soul_sand", landing: 63.875, blockY: 63, stop: null },
    { from: "stone", y: 65, to: "stone", landing: 63, blockY: 62, stop: "edge" },
    { from: "oak_fence", y: 65.5, to: "stone", landing: 63, blockY: 62, stop: "edge" },
    { from: "oak_fence", y: 65.5, to: "water", landing: 64, blockY: 63, stop: "edge" },
    { from: "oak_fence", y: 65.5, to: "stone", landing: 64, blockY: 63, stop: "edge", sideObstruction: true },
    { from: "oak_fence", y: 65.5, to: "stone", landing: 64, blockY: 63, stop: "edge", disabled: true },
    { from: "oak_fence", y: 65.5, to: "stone", landing: 64, blockY: 63, stop: "terrain_unknown", ceiling: "unknown" },
  ] as const;
  for (const scenario of cases) {
    for (const action of ["moveStep", "walkWaypoints"] as const) {
      const ceiling = "ceiling" in scenario ? scenario.ceiling : undefined;
      const sideObstruction = "sideObstruction" in scenario;
      const disabled = "disabled" in scenario;
      if (disabled && action === "moveStep") continue;
      const label = ceiling ? "unknown ceiling" : sideObstruction ? "body obstruction" : disabled ? "step-down disabled" : "";
      const x = sideObstruction ? 0.8 : 0.5;
      await t.test(`${action}: ${scenario.from} ${scenario.y} to ${scenario.to} ${scenario.landing}${label ? `, ${label}` : ""}`, async (t) => {
        const transport = createActionTransport({
          position: { x, y: scenario.y, z: 0.5 },
          blocks: [
            ...terrain().filter(({ position }) => ceiling !== "unknown" ||
              position.x !== 0 || position.y !== 65 || position.z !== 1),
            block(scenario.from, { x: 0, y: 64, z: 0 }),
            ...(sideObstruction ? [block("stone", { x: 1, y: 64, z: 1 })] : []),
            block("air", { x: 0, y: 63, z: 1 }),
            block(scenario.to === "water" ? "stone" : scenario.to, { x: 0, y: scenario.blockY, z: 1 }),
            ...(scenario.to === "water" ? [block("water", { x: 0, y: 64, z: 1 })] : []),
          ],
        });
        const adapter = createActionAdapter(transport);
        const bot = await startActionAdapter(adapter, transport);
        t.after(() => adapter.shutdown());
        bot.moveSpeed = 0.1;
        const setPosition = bot.setPosition.bind(bot);
        bot.setPosition = (x, _y, z) => {
          bot.entity.onGround = z <= 0.925 || z >= 1.25;
          const y = z >= 1.25 ? scenario.landing
            : z >= 1.1 ? scenario.landing + 0.1
            : z > 0.925 ? scenario.y - 0.2
            : scenario.y;
          setPosition(x, y, z);
        };
        const result = action === "moveStep"
          ? await adapter.actions.moveStep({ direction: "S", distance: 1 })
          : await adapter.actions.walkWaypoints({
              waypoints: [{ x, y: disabled ? scenario.y : scenario.landing, z: 1.5 }], allowStepDown: !disabled,
            });
        if (scenario.stop === null) {
          assert.equal(result.status, "completed", result.summary);
          assert.equal(bot.getPosition().y, scenario.landing);
        } else if (action === "walkWaypoints" && scenario.landing === 63) {
          assert.equal(result.status, "rejected", result.summary);
          assert.match(result.summary, /waypoint elevation exceeds the enabled step height/);
        } else {
          assert.equal(result.stopReason, scenario.stop, result.summary);
          assert.equal(bot.getPosition().y, scenario.y);
        }
        assert.equal(bot.calls.some(({ method, args }) =>
          method === "setControlState" && args[0] === "jump" && args[1] === true
        ), false);
      });
    }
  }
});


test("move_step gives an authorized jump time to rise and backs off a flush face once", async (t) => {
  const cases = [
    { label: "slow full-block ascent", support: "stone", startY: 64, landing: "stone", landingY: 65, flush: false },
    { label: "flush full block", support: "stone", startY: 64, landing: "stone", landingY: 65, flush: true },
    { label: "flush landing before backoff", support: "stone", startY: 64, landing: "stone", landingY: 65, flush: true, earlyLanding: true },
    { label: "liftoff after two grounded polls", support: "stone", startY: 64, landing: "stone", landingY: 65, flush: false, groundedTicks: 2 },
    { label: "flush farmland to full block", support: "farmland", startY: 63.9375, landing: "stone", landingY: 65, flush: true },
    { label: "flush soul sand to full block", support: "soul_sand", startY: 63.875, landing: "stone", landingY: 65, flush: true },
    { label: "flush slab to slab", support: "stone_slab", startY: 63.5, landing: "stone_slab", landingY: 64.5, flush: true },
    { label: "predictive lead", support: "stone", startY: 64, landing: "stone", landingY: 65, flush: false, startZ: 0.05 },
    { label: "jump disabled", support: "stone", startY: 64, landing: "stone", landingY: 65, flush: false, allowStepUp: false },
    { label: "obstruction at actual jump apex", support: "stone", startY: 64, landing: "stone", landingY: 65, flush: false, obstructApex: true },
    ...(["cliff", "hazard", "wall"] as const).map((rear) => ({
      label: `unsafe rear ${rear}`, support: "stone", startY: 64, landing: "stone", landingY: 65, flush: true, rear,
    })),
    ...(["jump", "back"] as const).map((cancelOn) => ({
      label: `cancel during ${cancelOn}`, support: "stone", startY: 64, landing: "stone", landingY: 65, flush: true, cancelOn,
    })),
  ];
  for (const scenario of cases) {
    await t.test(scenario.label, async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000 });
      const rear = "rear" in scenario ? scenario.rear : undefined;
      const startZ = rear !== undefined ? 0.31 : "startZ" in scenario ? scenario.startZ! : 0.7;
      const face = rear !== undefined ? 0.31 : 0.7;
      const allowStepUp = !("allowStepUp" in scenario);
      const cancelOn = "cancelOn" in scenario ? scenario.cancelOn : undefined;
      const rearBlocks = rear === "cliff"
        ? [block("air", { x: 0, y: 63, z: -1 })]
        : rear === undefined ? [] : [block(rear === "hazard" ? "lava" : "stone", { x: 0, y: 64, z: -1 })];
      const transport = createActionTransport({
        position: { x: 0.5, y: scenario.startY, z: startZ },
        blocks: [
          ...terrain(), ...rearBlocks, block(scenario.support, { x: 0, y: 63, z: 0 }),
          ...[1, 2].map((z) => block(scenario.landing, { x: 0, y: 64, z })),
          ...(rear === undefined ? [] : [{
            ...block("stone", { x: 0, y: 64, z: 0 }),
            shapes: [[0, 0, 0.61, 1, 1, 1]],
          }]),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const abort = new AbortController();
      const setControl = bot.setControlState.bind(bot);
      const jumpsFrom: number[] = [];
      let jumpsBeforeBackoff = 0;
      bot.setControlState = (key, held) => {
        setControl(key, held);
        if (held && key === "jump" && bot.entity.onGround === true) jumpsFrom.push(bot.getPosition().z);
        if (held && key === "back") jumpsBeforeBackoff = jumpsFrom.length;
        if (held && key === cancelOn) queueMicrotask(() => abort.abort());
      };
      const setPosition = bot.setPosition.bind(bot);
      bot.moveSpeed = 0.1;
      let jumpTick = 0;
      let groundedTicks = "groundedTicks" in scenario ? scenario.groundedTicks ?? 0 : 0;
      let clearedFace = !scenario.flush;
      bot.setPosition = (x, y, z) => {
        if (bot.controls.back) {
          clearedFace = true;
        } else if (jumpTick > 0 || (bot.controls.jump && y < scenario.landingY)) {
          if (groundedTicks > 0) {
            groundedTicks -= 1;
            setPosition(x, y, Math.min(z, face));
            return;
          }
          jumpTick += 1;
          const shortJump = "earlyLanding" in scenario && !clearedFace;
          const offsets = shortJump ? [0.42, 0.75, 0.42, 0.2] : [0.42, 0.75, 1.0, 1.17, 1.252, 1.20, 1.14];
          if (jumpTick <= offsets.length) {
            if ("obstructApex" in scenario && jumpTick === 5) {
              bot.setBlock(block("stone", { x: 0, y: 67, z: 0 }));
            }
            bot.entity.onGround = false;
            y = scenario.startY + offsets[jumpTick - 1]!;
            // The face holds horizontal motion through the first five ticks.
            if (jumpTick <= 5 || !clearedFace) z = Math.min(z, face);
          } else {
            bot.entity.onGround = true;
            jumpTick = 0;
            y = clearedFace && z >= 0.7 ? scenario.landingY : scenario.startY;
            if (!clearedFace) z = Math.min(z, face);
            if (shortJump) groundedTicks = 1;
          }
        } else if (y < scenario.landingY) {
          z = Math.min(z, face);
        }
        setPosition(x, y, z);
      };
      const move = adapter.actions.moveStep({
        direction: "S", distance: 1.35 - startZ, allowStepUp, maxDurationMs: 1700, signal: abort.signal,
      });
      // Flush action continuations between timer ticks to keep physics and polling ordered.
      for (let elapsed = 0; elapsed < 2_500; elapsed += 25) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        t.mock.timers.tick(25);
      }
      const result = await move;
      const backPresses = bot.calls.filter(({ method, args }) =>
        method === "setControlState" && args[0] === "back" && args[1] === true);
      if (cancelOn !== undefined) {
        assert.equal(result.stopReason, "aborted", result.summary);
      } else if (!allowStepUp || rear !== undefined || "obstructApex" in scenario) {
        assert.equal(result.stopReason, "blocked", result.summary);
      } else {
        assert.equal(result.status, "completed", result.summary);
        assert.equal(bot.getPosition().y, scenario.landingY);
        if (startZ === 0.05) assert.ok(jumpsFrom[0]! <= 0.15, `jump started at z=${jumpsFrom[0]}`);
        if ("groundedTicks" in scenario) assert.deepEqual(jumpsFrom, [startZ]);
        if ("earlyLanding" in scenario) assert.equal(jumpsBeforeBackoff, 2, "retries after landing and before backoff");
      }
      if (!allowStepUp) assert.deepEqual(jumpsFrom, []);
      assert.equal(backPresses.length, scenario.flush && rear === undefined && cancelOn !== "jump" ? 1 : 0);
      assert.ok(Object.values(bot.controls).every((held) => !held), "releases all controls");
    });
  }
});


test("small rises only require jump when support ends before the higher face", async (t) => {
  const cases = [
    { name: "fence cardinal", support: "oak_fence", diagonal: false, gap: true },
    { name: "wall diagonal", support: "cobblestone_wall", diagonal: true, gap: true },
    { name: "continuous slab", support: "stone_slab", diagonal: false, gap: false },
  ] as const;
  for (const { name, support, diagonal, gap } of cases) {
    for (const action of ["moveStep", "walkWaypoints"] as const) {
      for (const mode of gap ? ["jump", "no jump", "unknown clearance", "blocked clearance"] as const : ["no jump"] as const) {
        await t.test(`${action}: ${name}, ${mode}`, async (t) => {
          const start = { x: diagonal ? 0.18 : 0.5, y: 65.5, z: diagonal ? 0.72 : 0.5 };
          const target = { x: diagonal ? 1.13 : 0.5, y: 66, z: diagonal ? 1.67 : 1.5 };
          const obstruction = diagonal ? { x: 1, y: 65, z: 1 } : { x: 0, y: 65, z: 1 };
          const ceiling = { ...obstruction, y: 67 };
          const blocks = [
            ...terrain().filter(({ position }) => mode !== "unknown clearance" ||
              position.x !== ceiling.x || position.y !== ceiling.y || position.z !== ceiling.z),
            block(support, { x: 0, y: gap ? 64 : 65, z: 0 }),
            !diagonal && gap
              ? { ...block("stone", obstruction), shapes: [[0, 0, 0.34, 1, 1, 1]] }
              : block("stone", obstruction),
            ...(mode === "blocked clearance" ? [block("stone", ceiling)] : []),
          ];
          const transport = createActionTransport({ position: start, blocks });
          const adapter = createActionAdapter(transport);
          const bot = await startActionAdapter(adapter, transport);
          t.after(() => adapter.shutdown());
          bot.moveSpeed = 0.12;
          const setPosition = bot.setPosition.bind(bot);
          let jumped = false;
          let jumpTick = 0;
          bot.setPosition = (x, _y, z) => {
            if (bot.controls.jump) jumped = true;
            if (jumped && jumpTick < 6) {
              jumpTick += 1;
              bot.entity.onGround = false;
              setPosition(x, [65.92, 66.25, 66.5, 66.67, 66.752, 66.7][jumpTick - 1]!, z);
              return;
            }
            const beyondGap = diagonal ? x >= 0.7 : z >= 1.04;
            const lostSupport = diagonal ? z > 1.05 : z > 0.925;
            bot.entity.onGround = !gap || beyondGap || !lostSupport;
            const y = beyondGap && (!gap || jumped) ? 66 : gap && lostSupport ? 65.2 : 65.5;
            setPosition(x, y, z);
          };
          const options = { allowStepUp: mode !== "no jump", maxDurationMs: 1200 };
          const result = action === "moveStep"
            ? await adapter.actions.moveStep({
                ...options, direction: diagonal ? "SE" : "S", distance: Math.hypot(target.x - start.x, target.z - start.z),
              })
            : await adapter.actions.walkWaypoints({ ...options, waypoints: [target] });
          if (gap && mode !== "jump") {
            assert.equal(result.stopReason, mode === "unknown clearance" ? "terrain_unknown" : "blocked", result.summary);
            if (action === "moveStep" && mode === "no jump") assert.match(result.summary, /requires allowStepUp/);
            assert.equal(bot.getPosition().y, 65.5);
            assert.equal(jumped, false);
          } else {
            assert.equal(result.status, "completed", result.summary);
            assert.equal(bot.getPosition().y, 66);
            assert.equal(jumped, gap);
          }
          assert.ok(Object.values(bot.controls).every((held) => !held));
        });
      }
    }
  }
});


test("empty fence and wall properties do not invent a lateral connection", async (t) => {
  const cases = [
    { name: "oak_fence", x: -0.05, west: true },
    { name: "cobblestone_wall", x: -0.075, west: "low" },
  ];
  for (const { name, x, west } of cases) {
    for (const connected of [false, true]) {
      await t.test(`${name}, ${connected ? "connected" : "empty properties"}`, async (t) => {
        const transport = createActionTransport({
          position: { x, y: 64, z: 0.5 },
          blocks: [...terrain(), block(name, { x: 0, y: 64, z: 1 }, { props: connected ? { west } : {} })],
        });
        const adapter = createActionAdapter(transport);
        await startActionAdapter(adapter, transport);
        t.after(() => adapter.shutdown());
        const result = await adapter.actions.moveStep({ direction: "S", distance: 1 });
        assert.equal(result.stopReason, connected ? "blocked" : null, result.summary);
        if (!connected) assert.equal(result.status, "completed", result.summary);
      });
    }
  }
});

test("descend measures the observed top of supports with missing connection properties", async (t) => {
  const cases = [
    { name: "oak_fence", z: 0.5, completed: true },
    { name: "oak_fence", z: 0.98, completed: false },
    { name: "cobblestone_wall", z: 0.5, completed: true },
  ];
  for (const { name, z, completed } of cases) {
    await t.test(`${name} at z=${z}`, async () => {
      const body = createCapabilityBody({
        position: { x: 0.5, y: 65, z: 0.5 },
        blockAt: (x, y) => x === 1 && y === 61 ? name : x === 0 && y === 64 ? "stone" : "air",
        press: (_keys, _duration, state) => {
          state.position = { x: 1.5, y: 62.5, z };
          state.onGround = true;
        },
      });
      const result = await createMinecraftCapabilities({ body, worldGeneration: "generation-1" })
        .descend({ target: { x: 1, y: 62, z: 0 }, maxDrop: 3 });
      assert.equal(result.stopReason, completed ? null : "landing_not_confirmed", result.summary);
      if (completed) {
        assert.equal(result.supportBlock, name);
        assert.equal(result.position?.y, 62.5);
      }
    });
  }
});

test("airborne step-up ascent under a 3-block ceiling does not trigger a phantom mid-air gap jump", async (t) => {
  const cases = [
    {
      label: "3-tall staircase ceiling at startY+3 (stone)",
      ceilingY: 67,
      ceilingBlock: "stone",
      allowStepUp: true,
      airborneStart: false,
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
    },
    {
      label: "3-tall canopy ceiling at startY+3 (oak_leaves)",
      ceilingY: 67,
      ceilingBlock: "oak_leaves",
      allowStepUp: true,
      airborneStart: false,
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
    },
    {
      label: "negative safety: 2-tall tunnel ceiling at startY+2 still blocks",
      ceilingY: 66,
      ceilingBlock: "stone",
      allowStepUp: true,
      airborneStart: false,
      expectStatus: "blocked" as const,
      expectStopReason: "blocked",
    },
    {
      label: "negative safety: airborne unauthorized small rise with allowStepUp=false still blocks mid-walk",
      ceilingY: null as number | null,
      ceilingBlock: "stone",
      allowStepUp: false,
      airborneStart: true,
      expectStatus: "blocked" as const,
      expectStopReason: "blocked",
    },
  ] as const;
  for (const scenario of cases) {
    for (const action of ["moveStep", "walkWaypoints"] as const) {
      await t.test(`${action}: ${scenario.label}`, async (t) => {
        const stepZ = scenario.airborneStart ? 2 : 1;
        const blocks = [
          ...terrain(-1, 3),
          // 1-block step up at stepZ (landing y=65); 3-tall ceiling above start cell z=0 (and ahead z=1 at y+1)
          block("stone", { x: 0, y: 64, z: stepZ }),
          block("stone", { x: 0, y: 64, z: stepZ + 1 }),
          ...(scenario.ceilingY !== null
            ? [
                block(scenario.ceilingBlock, { x: 0, y: scenario.ceilingY, z: 0 }),
                block(scenario.ceilingBlock, { x: 0, y: scenario.ceilingY + 1, z: 1 }),
              ]
            : []),
        ];
        const transport = createActionTransport({
          position: { x: 0.5, y: 64, z: 0.3 },
          blocks,
        });
        const adapter = createActionAdapter(transport);
        const bot = await startActionAdapter(adapter, transport);
        t.after(() => adapter.shutdown());
        bot.moveSpeed = 0.1;
        const setPosition = bot.setPosition.bind(bot);
        let jumpTick = 0;
        let jumped = false;
        const offsets = [0.42, 0.75, 0.85, 1.0, 1.15, 1.2];
        bot.setPosition = (x, y, z) => {
          if (scenario.airborneStart && z >= 1.5 && y < 65) {
            // Mid-walk airborne state with rise = 0.45 <= AUTO_STEP_HEIGHT facing stone at z=2.
            bot.entity.onGround = false;
            setPosition(x, 64.55, Math.min(z, 1.65));
            return;
          }
          if (bot.controls.jump && y < 65) jumped = true;
          if (jumped && jumpTick < offsets.length) {
            jumpTick += 1;
            bot.entity.onGround = false;
            const nextY = 64 + offsets[jumpTick - 1]!;
            const nextZ = nextY >= 65 ? Math.min(z, 1.2) : Math.min(z, 0.7);
            setPosition(x, nextY, nextZ);
            return;
          }
          if (jumped) {
            bot.entity.onGround = true;
            setPosition(x, 65, z);
            return;
          }
          setPosition(x, y, Math.min(z, scenario.airborneStart ? 1.6 : 0.7));
        };
        const result = action === "moveStep"
          ? await adapter.actions.moveStep({
              direction: "S",
              distance: scenario.airborneStart ? 2.2 : 1.2,
              allowStepUp: scenario.allowStepUp,
              maxDurationMs: 1_500,
            })
          : await adapter.actions.walkWaypoints({
              waypoints: scenario.airborneStart
                ? [
                    { x: 0.5, y: 64, z: 1.5 },
                    { x: 0.5, y: 64.5, z: 2.5 },
                  ]
                : [{ x: 0.5, y: 65, z: 1.5 }],
              allowStepUp: scenario.allowStepUp,
              maxDurationMs: 1_500,
            });
        if (scenario.expectStatus === "completed") {
          assert.equal(result.status, "completed", result.summary);
          assert.equal(result.stopReason, null, result.summary);
          assert.equal(bot.getPosition().y, 65, result.summary);
        } else {
          assert.equal(result.stopReason, scenario.expectStopReason, result.summary);
          assert.notEqual(result.status, "completed", result.summary);
          if (scenario.airborneStart) {
            assert.notEqual(result.status, "rejected", `should pass preflight and block mid-walk: ${result.summary}`);
          }
        }
        assert.ok(Object.values(bot.controls).every((held) => !held), "releases all controls");
      });
    }
  }
});

test("move_step centers through a 1-wide open fence gate across straddled cell boundaries and blocks on closed gates", async (t) => {
  const cases = [
    { label: "off-center inside gate cell", startZ: -222.06, gateOpen: true, expectCompleted: true },
    { label: "body straddling adjacent fence cell", startZ: -221.96, gateOpen: true, expectCompleted: true },
    { label: "negative: closed gate still blocks", startZ: -222.5, gateOpen: false, expectCompleted: false },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const blocks = [];
      for (let x = 87; x <= 91; x += 1) {
        for (let z = -225; z <= -221; z += 1) {
          blocks.push(block("grass_block", { x, y: 64, z }));
          blocks.push(block("air", { x, y: 65, z }, { boundingBox: "empty", diggable: false }));
          blocks.push(block("air", { x, y: 66, z }, { boundingBox: "empty", diggable: false }));
        }
      }
      blocks.push(block("oak_fence", { x: 89, y: 65, z: -224 }, { props: { south: "false", north: "false" } }));
      blocks.push(block("oak_fence", { x: 89, y: 65, z: -222 }, { props: { south: "false", north: "false" } }));
      blocks.push(
        block("oak_fence_gate", { x: 89, y: 65, z: -223 }, {
          props: { facing: "west", open: row.gateOpen },
          boundingBox: row.gateOpen ? "empty" : "block",
        })
      );

      const transport = createActionTransport({
        position: { x: 90.4, y: 65, z: row.startZ },
        blocks,
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());

      const result = await adapter.actions.moveStep({
        direction: "W",
        distance: 2,
        maxDurationMs: 2_500,
      });
      if (row.expectCompleted) {
        assert.equal(result.status, "completed", result.summary);
        assert.equal(result.stopReason, null, result.summary);
        assert.ok(bot.getPosition().x < 89, `expected to pass x=89 gate, ended at ${JSON.stringify(bot.getPosition())}`);
      } else {
        assert.equal(result.stopReason, "blocked", result.summary);
        assert.match(result.summary, /closed oak_fence_gate/);
      }
      assert.ok(Object.values(bot.controls).every((held) => !held));
    });
  }
});
