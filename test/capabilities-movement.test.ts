import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { createActionAdapter, createActionTransport, startActionAdapter } from "./fixtures/action-owner.ts";
import {
  createCapabilityBody,
  stubNavigation,
  type CapabilityBody,
} from "./fixtures/capability-body.ts";

function capabilities(
  body: CapabilityBody,
  options: {
    readonly navigation?: ReturnType<typeof stubNavigation>;
    readonly now?: () => number;
  } = {}
) {
  return createMinecraftCapabilities({
    body,
    ...(options.navigation === undefined ? {} : { navigation: options.navigation }),
    ...(options.now === undefined ? {} : { now: options.now }),
    worldGeneration: "generation-1",
  });
}

test("approach delegates land movement to B09 and distinguishes observation evidence", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [{ id: 42, name: "cow", type: "passive", position: { x: 2.5, y: 64, z: 0.5 } }],
  });
  const navigation = stubNavigation(body, { moveTo: { x: 2.5, y: 64, z: 0.5 } });
  const capabilitiesUnderTest = capabilities(body, { navigation });
  const result = await capabilitiesUnderTest.approach({
    delegationId: "approach-cow",
    target: { kind: "entity", entityId: 42, expectedName: "cow" },
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.navigationStatus, "ARRIVED");
  assert.equal(result.targetEvidence, "local_sensor");
  assert.equal(result.targetEntityId, 42);
  assert.equal(navigation.requests.length, 1);
  assert.equal(navigation.requests[0]?.delegationId, "approach-cow");
  assert.equal(result.onGround, true);
});

test("approach-visible rejects a target with only local_sensor evidence", async () => {
  const body = createCapabilityBody({
    entities: [{ id: 42, name: "cow", type: "passive", position: { x: 2.5, y: 64, z: 0.5 } }],
  });
  const navigation = stubNavigation(body);
  const result = await capabilities(body, { navigation }).approach({
    delegationId: "approach-visible",
    target: { kind: "entity", entityId: 42, requireCurrentView: true },
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.stopReason, "target_not_visible");
  assert.equal(navigation.requests.length, 0);
});

test("approach uses current-view evidence when the crosshair targets the entity", async () => {
  const body = createCapabilityBody({
    entities: [{ id: 42, name: "cow", type: "passive", position: { x: 2.5, y: 64, z: 0.5 } }],
    cursorEntityId: 42,
  });
  const navigation = stubNavigation(body, { moveTo: { x: 2.5, y: 64, z: 0.5 } });
  const result = await capabilities(body, { navigation }).approach({
    delegationId: "approach-visible-ok",
    target: { kind: "entity", entityId: 42, requireCurrentView: true },
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.targetEvidence, "current_view");
});

test("approachVisible enforces current-view evidence and an entity target", async () => {
  const body = createCapabilityBody({
    entities: [{ id: 42, name: "cow", type: "passive", position: { x: 2.5, y: 64, z: 0.5 } }],
  });
  const navigation = stubNavigation(body, { moveTo: { x: 2.5, y: 64, z: 0.5 } });
  const hidden = await capabilities(body, { navigation }).approachVisible({
    delegationId: "visible-hidden",
    target: { kind: "entity", entityId: 42 },
  });
  assert.equal(hidden.status, "blocked");
  assert.equal(hidden.stopReason, "target_not_visible");
  assert.equal(navigation.requests.length, 0);

  const visibleBody = createCapabilityBody({
    entities: [{ id: 42, name: "cow", type: "passive", position: { x: 2.5, y: 64, z: 0.5 } }],
    cursorEntityId: 42,
  });
  const visible = await capabilities(visibleBody, {
    navigation: stubNavigation(visibleBody, { moveTo: { x: 2.5, y: 64, z: 0.5 } }),
  }).approachVisible({
    delegationId: "visible-ok",
    target: { kind: "entity", entityId: 42 },
  });
  assert.equal(visible.status, "completed", visible.summary);
  assert.equal(visible.targetEvidence, "current_view");

  const wrongKind = await capabilities(body, { navigation }).approachVisible({
    delegationId: "visible-cell",
    target: { kind: "cell", position: { x: 1, y: 64, z: 0 } },
  });
  assert.equal(wrongKind.status, "rejected");
  assert.equal(wrongKind.stopReason, "visible_entity_required");
});

test("approach never substitutes a remembered entity and never starts a pre-aborted request", async () => {
  const missing = createCapabilityBody();
  const navigation = stubNavigation(missing);
  const remembered = await capabilities(missing, { navigation }).approach({
    delegationId: "approach-missing",
    target: { kind: "entity", entityId: 7 },
  });
  assert.equal(remembered.status, "blocked");
  assert.equal(remembered.stopReason, "target_not_observed");
  assert.equal(navigation.requests.length, 0);

  const body = createCapabilityBody({
    entities: [{ id: 7, name: "cow", type: "passive", position: { x: 1.5, y: 64, z: 0.5 } }],
  });
  const aborted = new AbortController();
  aborted.abort();
  const cancelled = await capabilities(body, { navigation: stubNavigation(body) }).approach({
    delegationId: "approach-aborted",
    target: { kind: "entity", entityId: 7 },
    signal: aborted.signal,
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.navigationStatus, null);
});

test("approach reports a target identity change after ARRIVED instead of success", async () => {
  const body = createCapabilityBody({
    entities: [{ id: 9, name: "cow", type: "passive", position: { x: 2.5, y: 64, z: 0.5 } }],
  });
  const navigation = stubNavigation(body, {
    moveTo: { x: 2.5, y: 64, z: 0.5 },
    after: () => body.removeEntity(9),
  });
  const result = await capabilities(body, { navigation }).approach({
    delegationId: "approach-gone",
    target: { kind: "entity", entityId: 9 },
  });
  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "target_not_observed_after");
});

test("approach is unavailable without the B09 coordinator", async () => {
  const body = createCapabilityBody();
  const result = await capabilities(body).approach({
    delegationId: "approach-no-nav",
    target: { kind: "cell", position: { x: 3, y: 64, z: 0 } },
  });
  assert.equal(result.status, "unavailable");
  assert.equal(result.stopReason, "navigation_unavailable");
});

test("approach preserves navigation diagnostics and failure detail in summary", async () => {
  const cases = [
    {
      label: "budget exhausted",
      status: "BUDGET_EXHAUSTED" as const,
      stopReason: "maxReplans",
      navSummary:
        "travel_to BUDGET_EXHAUSTED (maxReplans); position=-805.34,89,-167.37; remaining=10.16; segments=1; detail=replans=2/2",
      navDiagnostics: ["route invalidated: STALE: expired"],
      expectedFragment: "replans=2/2",
    },
    {
      label: "insufficient evidence",
      status: "INSUFFICIENT_EVIDENCE" as const,
      stopReason: "insufficient_evidence",
      navSummary:
        "travel_to INSUFFICIENT_EVIDENCE (insufficient_evidence); position=-805.59,89,-167.37; remaining=3.02; segments=0; detail=UNKNOWN: support-surface coverage incomplete",
      navDiagnostics: ["no stale boundary available"],
      expectedFragment: "UNKNOWN: support-surface coverage incomplete",
    },
  ];
  for (const item of cases) {
    const body = createCapabilityBody();
    const navigation = stubNavigation(body, {
      status: item.status,
      stopReason: item.stopReason,
      summary: item.navSummary,
      diagnostics: item.navDiagnostics,
    });
    const result = await capabilities(body, { navigation }).approach({
      delegationId: `approach-${item.stopReason}`,
      target: { kind: "cell", position: { x: 3, y: 64, z: 0 } },
    });
    assert.ok(
      result.summary.startsWith(`approach ${item.status}: ${item.stopReason}`),
      `${item.label}: ${result.summary}`
    );
    assert.ok(
      result.summary.includes(item.expectedFragment),
      `${item.label}: expected "${item.expectedFragment}" in "${result.summary}"`
    );
    for (const line of item.navDiagnostics) {
      assert.ok(
        result.diagnostics.includes(line),
        `${item.label}: missing diagnostic "${line}"`
      );
    }
  }
});

test("descend lands only after measuring the requested support and feet cell", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) =>
      y <= 61 || (x === 0 && y === 63 && z === 0) ? "stone" : "air",
    press: (keys, _duration, state) => {
      if (keys.forward !== true) return;
      state.position = { x: 2.5, y: 62, z: 0.5 };
      state.onGround = true;
    },
  });
  const result = await capabilities(body).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.dropAchieved, 2);
  assert.equal(result.supportBlock, "stone");
  assert.equal(result.landingCell?.y, 62);
});

test("descend checks observed entry headroom before dispatching movement", async (t) => {
  const target = { x: -169, y: 12, z: -50 };
  const cases = [
    {
      label: "one-block drop into stone",
      startY: 13, entryY: 14, block: "stone",
      reason: "landing_body_blocked", evidence: /\(-169,14,-50\)=stone/,
    },
    {
      label: "multi-block drop with an intermediate stone block",
      startY: 15, entryY: 15, block: "stone",
      reason: "landing_body_blocked", evidence: /\(-169,15,-50\)=stone/,
    },
    {
      label: "lava in the entry headroom",
      startY: 13, entryY: 14, block: "lava",
      reason: "landing_in_lava", evidence: /\(-169,14,-50\)=lava/,
    },
    { label: "air in the entry headroom", startY: 13, entryY: 14, block: "air" },
    { label: "unobserved entry headroom", startY: 13, entryY: 14, block: null },
  ];

  for (const { label, startY, entryY, block, reason, evidence } of cases) {
    await t.test(label, async () => {
      const body = createCapabilityBody({
        position: { x: -169.3, y: startY, z: -49.6 },
        blockAt: (x, y, z) => {
          if (x !== target.x || z !== target.z) return "air";
          if (y === 11) return "stone";
          return y === entryY ? block : "air";
        },
        press: (keys, _duration, state) => {
          if (reason !== undefined || keys.forward !== true) return;
          state.position = { x: -168.5, y: 12, z: -49.5 };
          state.onGround = true;
        },
      });
      const result = await capabilities(body).descend({ target, maxDrop: 3 });

      if (evidence !== undefined) {
        assert.equal(result.status, "blocked", result.summary);
        assert.equal(result.stopReason, reason);
        assert.match(result.summary, evidence);
        assert.deepEqual(body.calls, []);
      } else {
        assert.equal(result.status, "completed", result.summary);
        assert.deepEqual(result.landingCell, target);
        assert.deepEqual(body.calls, ["look", "press:forward"]);
      }
    });
  }
});

test("descend rejects an over-budget drop and refuses a directly-below target", async () => {
  const body = createCapabilityBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const overBudget = await capabilities(body).descend({
    target: { x: 2, y: 60, z: 0 },
    maxDrop: 2,
  });
  assert.equal(overBudget.status, "rejected");
  assert.equal(overBudget.stopReason, "drop_exceeds_budget");

  const below = await capabilities(body).descend({
    target: { x: 0, y: 62, z: 0 },
    maxDrop: 3,
  });
  assert.equal(below.status, "blocked");
  assert.equal(below.stopReason, "target_requires_dig_or_climb");
});

test("descend blocks on unloaded landing evidence and on a cancelled movement", async () => {
  const unloaded = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (x, y) => (x === 2 && y === 62 ? null : y <= 63 ? "stone" : "air"),
  });
  const blocked = await capabilities(unloaded).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
  });
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.stopReason, "landing_not_observed");

  const cancelled = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    pressOutcome: "cancelled",
    blockAt: (x, y) => (x === 2 && y <= 61 ? "stone" : "air"),
  });
  const refused = await capabilities(cancelled).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
  });
  assert.equal(refused.status, "cancelled");
  assert.equal(refused.actions.length, 2);
});

test("swim reaches a caller-supplied water point without inventing a shore", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    blockAt: (x, y, z) => {
      if (y < 62) return "stone";
      if (y === 62 && x >= 0 && x <= 4 && z >= -1 && z <= 1) return "water";
      return "air";
    },
    press: (keys, _duration, state) => {
      if (keys.forward !== true) return;
      state.position = { x: 3.4, y: 62, z: 0.5 };
      state.inWater = true;
    },
  });
  body.setBlock({ x: 3, y: 62, z: 0 }, "water");
  const result = await capabilities(body).swim({
    mode: "water_point",
    target: { x: 3.5, y: 62, z: 0.5 },
    maxActions: 8,
    maxDurationMs: 5000,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.enteredWater, true);
  assert.equal(result.inWater, true);
  assert.equal(result.dryFooting, false);
});

test("swim steers to the requested dry shore and reports the caller's target", async (t) => {
  const cases = [
    {
      label: "negative integer cell aims at its center",
      start: { x: -88.3, y: 31.2, z: -60.2 },
      target: { x: -88, y: 31, z: -60 },
      landing: { x: -87.5, y: 31, z: -59.5 },
      yaw: -2.2896263264,
    },
    {
      label: "fractional point stays exact",
      start: { x: 0.5, y: 62, z: 0.5 },
      target: { x: 3.25, y: 62, z: 0.75 },
      landing: { x: 3.25, y: 62, z: 0.75 },
      yaw: -1.6614562140,
    },
    {
      label: "one integer horizontal coordinate still denotes an exact point",
      start: { x: 0.5, y: 62, z: 0.75 },
      target: { x: 3, y: 62, z: 0.75 },
      landing: { x: 3, y: 62, z: 0.75 },
      yaw: -Math.PI / 2,
    },
  ];
  for (const { label, start, target, landing, yaw } of cases) {
    await t.test(label, async () => {
      const body = createCapabilityBody({
        position: start,
        inWater: true,
        onGround: false,
        blockAt: (_x, y) => y < landing.y ? "stone" : "air",
        press: (keys, _duration, state) => {
          if (keys.forward) {
            state.position = landing;
            state.onGround = true;
            state.inWater = false;
          }
        },
      });
      body.setBlock({ x: Math.floor(start.x), y: Math.floor(start.y), z: Math.floor(start.z) }, "water");
      const result = await capabilities(body).swim({ mode: "dry_shore", target, maxActions: 3 });
      assert.ok(Math.abs(body.state.yaw - yaw) < 1e-8, `expected yaw ${yaw}, got ${body.state.yaw}`);
      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.landed, true);
      assert.deepEqual(result.position, landing);
      assert.equal(result.distanceToTarget, 0);
      assert.deepEqual(result.target, target);
    });
  }
});

test("swim uses the integer cell center for the arrival radius and blocks ahead", async (t) => {
  const besideStep = { x: 2.7, y: 62.2, z: -0.1 };
  const cases = [
    {
      label: "within one block of the corner but outside the center's arrival radius",
      position: { x: -88.3, y: 31.2, z: -60.2 }, target: { x: -88, y: 31, z: -60 },
      yaw: -2.29, action: "press:forward",
    },
    {
      label: "climbs a wet step on the heading to the center",
      position: besideStep, target: { x: 5, y: 62, z: 0 },
      yaw: -1.78, action: "press:forward,jump",
    },
    {
      label: "rises before a wall on the heading to an elevated center",
      position: besideStep, target: { x: 5, y: 65, z: 0 },
      yaw: -1.78, action: "press:jump",
    },
  ];
  for (const { label, position, target, yaw, action } of cases) {
    await t.test(label, async () => {
      const body = createCapabilityBody({
        position, yaw, inWater: true, onGround: false,
        blockAt: () => "water", press: () => undefined,
      });
      body.setBlock({ x: 3, y: 62, z: 0 }, "cobblestone");
      const result = await capabilities(body).swim({ mode: "water_point", target, maxActions: 1 });
      assert.equal(result.stopReason, "not_arrived:action_budget", result.summary);
      assert.deepEqual(body.calls, [action]);
    });
  }
});

test("swim reports the observed end state when a budget expires", async (t) => {
  const cases = [
    { reason: "not_arrived:action_budget", mode: "water_point", maxActions: 1, elapsed: 0, dry: false },
    { reason: "not_arrived:time_limit", mode: "water_point", maxActions: 4, elapsed: 1000, dry: false },
    { reason: "not_surfaced:action_budget", mode: "surface", maxActions: 1, elapsed: 0, dry: false },
    { reason: "not_surfaced:time_limit", mode: "surface", maxActions: 4, elapsed: 1000, dry: true },
  ] as const;
  for (const { reason, mode, maxActions, elapsed, dry } of cases) {
    await t.test(reason, async () => {
      const end = { x: 2.7, y: 62.2, z: -0.1 };
      let now = 0;
      const body = createCapabilityBody({
        position: { x: 0.5, y: 62, z: 0.5 },
        yaw: -Math.PI / 2,
        inWater: true,
        onGround: false,
        oxygen: 8,
        blockAt: (_x, y) => y < 62 ? "stone" : y <= 63 ? "water" : "air",
        press: (_keys, _duration, state) => {
          state.position = end;
          state.inWater = !dry;
          state.onGround = dry;
          now = elapsed;
        },
      });
      body.setBlock({ x: 3, y: 62, z: 0 }, "cobblestone");
      body.setBlock({ x: 2, y: 64, z: -1 }, "andesite");
      if (dry) {
        body.setBlock({ x: 2, y: 62, z: -1 }, "air");
        body.setBlock({ x: 2, y: 63, z: -1 }, "air");
      }
      const result = await capabilities(body, { now: () => now }).swim({
        mode,
        ...(mode === "water_point" ? { target: { x: 5, y: 62, z: 0 } } : {}),
        maxActions,
        maxDurationMs: 1000,
      });
      assert.equal(result.status, "partial", result.summary);
      assert.equal(result.stopReason, reason);
      assert.equal(result.actions.length, 1);
      assert.deepEqual(result.position, end);
      assert.match(result.summary, /position=\(2\.7,62\.2,-0\.1\)/);
      assert.equal(result.inWater, !dry);
      assert.equal(result.dryFooting, dry);
      assert.ok(result.summary.includes(`inWater=${!dry}`), result.summary);
      assert.ok(result.summary.includes(`dryFooting=${dry}`), result.summary);
      if (mode === "water_point") {
        assert.ok(Math.abs((result.distanceToTarget ?? 0) - 2.86356421) < 1e-7);
        assert.match(result.summary, /distanceToTarget=2\.9/);
        assert.match(result.summary, /ahead=cobblestone at \(3,62,0\)/);
      } else {
        assert.equal(result.distanceToTarget, null);
        assert.doesNotMatch(result.summary, /distanceToTarget|ahead=/);
      }
      assert.equal(result.surfaced, dry);
      if (dry) assert.doesNotMatch(result.summary, /overhead=/);
      else assert.match(result.summary, /overhead=andesite at \(2,64,-1\)/);
    });
  }
  await t.test("the final post-action observation still reports in_lava, distance_budget, and confirmed completion", async () => {
    const lavaBody = createCapabilityBody({
      position: { x: 0.5, y: 62, z: 0.5 }, yaw: -Math.PI / 2, inWater: true,
      // Keep the lava beyond the one-block `lava_ahead` lookahead so the
      // post-action observation still exercises the in_lava readback.
      blockAt: (x) => (x === 3 ? "lava" : "water"),
      press: (_keys, _duration, state) => {
        state.position = { x: 3.5, y: 62, z: 0.5 };
        state.inWater = false;
      },
    });
    const lavaResult = await capabilities(lavaBody).swim({
      mode: "water_point", target: { x: 5, y: 62, z: 0 }, maxActions: 1,
    });
    assert.equal(lavaResult.status, "blocked", lavaResult.summary);
    assert.equal(lavaResult.stopReason, "in_lava");

    const surfaceBody = createCapabilityBody({
      position: { x: 0.5, y: 62, z: 0.5 }, inWater: true, oxygen: 20,
      blockAt: (_x, y) => (y === 62 ? "water" : y <= 61 ? "stone" : "air"),
      press: () => {},
    });
    let clockMs = 1_000;
    const origNow = Date.now;
    Date.now = () => {
      const current = clockMs;
      clockMs += 150;
      return current;
    };
    try {
      const surfaceResult = await capabilities(surfaceBody).swim({
        mode: "surface", maxActions: 1, maxDurationMs: 2000,
      });
      assert.equal(surfaceResult.status, "completed", surfaceResult.summary);
      assert.equal(surfaceResult.stopReason, null);
    } finally {
      Date.now = origNow;
    }
  });
  for (const endX of [5.5, 5.2]) {
    await t.test(`the final stroke reaches x=${endX} in the target cell before stability confirmation`, async () => {
      const body = createCapabilityBody({
        position: { x: 0.5, y: 62, z: 0.5 }, yaw: -Math.PI / 2, inWater: true,
        blockAt: () => "water",
        press: (_keys, _duration, state) => { state.position = { x: endX, y: 62, z: 0.5 }; },
      });
      body.setBlock({ x: 5, y: 63, z: 0 }, "granite");
      const result = await capabilities(body).swim({
        mode: "water_point", target: { x: 5, y: 62, z: 0 }, maxActions: 1,
      });
      assert.equal(result.stopReason, "not_arrived:action_budget", result.summary);
      assert.equal(result.arrived, false);
      assert.doesNotMatch(result.summary, /ahead=/);
      assert.match(result.summary, /overhead=granite at \(5,63,0\)/);
    });
  }
  await t.test("an unreadable end position leaves the posture and geometry unknown", async () => {
    const body = createCapabilityBody({
      inWater: true, oxygen: 8, blockAt: () => "water", positionUnknownAt: 3,
    });
    const result = await capabilities(body).swim({ mode: "surface", maxActions: 1 });
    assert.equal(result.status, "partial", result.summary);
    assert.equal(result.stopReason, "not_surfaced:action_budget");
    assert.equal(result.position, null);
    assert.equal(result.dryFooting, null);
    assert.equal(result.surfaced, null);
    assert.equal(result.submerged, null);
    assert.doesNotMatch(result.summary, /position=\(|ahead=|overhead=/);
  });
});

test("swim keeps treading after a budget stop only when alive, in water and authorized", async (t) => {
  for (const scenario of [
    { label: "surface action budget", mode: "surface", alive: true, wet: true, timedOut: false, floating: true },
    { label: "water point time limit", mode: "water_point", alive: true, wet: true, timedOut: true, floating: true },
    { label: "dry footing", mode: "surface", alive: true, wet: false, timedOut: false, floating: false },
    { label: "dead body", mode: "surface", alive: false, wet: true, timedOut: false, floating: false },
    { label: "explicit opt-out", mode: "water_point", alive: true, wet: true, timedOut: false, floating: false, holdSurface: false },
  ] as const) {
    await t.test(scenario.label, async (t) => {
      const transport = createActionTransport();
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.entity.isInWater = true;
      let now = 0;
      const body = createCapabilityBody({
        alive: scenario.alive, inWater: true, oxygen: 8, yaw: -Math.PI / 2,
        blockAt: (_x, y) => y < 64 ? "stone" : y === 64 ? "water" : "air",
        press: (_keys, _duration, state) => {
          state.inWater = scenario.wet;
          if (!scenario.wet) state.position = { ...state.position, y: 65 };
          if (scenario.timedOut) now = 1000;
        },
      });
      const result = await capabilities({ ...body, actions: {
        ...body.actions,
        get floating() { return adapter.actions.floating; },
        floatGuard: adapter.actions.floatGuard,
      } }, { now: () => now }).swim({
        mode: scenario.mode,
        ...(scenario.mode === "water_point" ? { target: { x: 5, y: 64, z: 0 } } : {}),
        ...("holdSurface" in scenario ? { holdSurface: scenario.holdSurface } : {}),
        maxActions: scenario.timedOut ? 2 : 1,
        maxDurationMs: 1000,
        maxHoldMs: 2000,
      });
      assert.equal(result.status, "partial", result.summary);
      assert.equal(result.stopReason, scenario.mode === "surface" ? "not_surfaced:action_budget" :
        scenario.timedOut ? "not_arrived:time_limit" : "not_arrived:action_budget");
      assert.equal(result.floating, scenario.floating);
      assert.equal(bot.controls.jump === true, scenario.floating);
      assert.deepEqual(result.actions.map(({ actionType }) => actionType),
        scenario.floating ? ["press_keys", "float_guard"] : ["press_keys"]);
    });
  }
});

test("swim reports bubble-column evidence when the movement budget expires", async (t) => {
  for (const scenario of [
    { label: "bubble column at feet", y: 64, block: "bubble_column", mode: "surface", evidence: /in bubble_column/ },
    { label: "bubble column at head", y: 65, block: "bubble_column", mode: "water_point", evidence: /in bubble_column/ },
    { label: "magma below water", y: 63, block: "magma_block", mode: "surface", evidence: /magma_block directly below.*bubble_column/ },
  ] as const) {
    await t.test(scenario.label, async () => {
      let now = 0;
      const body = createCapabilityBody({
        inWater: true, oxygen: 8, yaw: -Math.PI / 2,
        blockAt: (_x, y) => y === scenario.y ? scenario.block : y <= 65 ? "water" : "air",
        press: () => { now = 1000; },
      });
      const result = await capabilities(body, { now: () => now }).swim({
        mode: scenario.mode,
        ...(scenario.mode === "water_point" ? { target: { x: 5, y: 64, z: 0 } } : {}),
        maxDurationMs: 1000,
      });
      assert.equal(result.status, "partial", result.summary);
      assert.equal(result.stopReason, scenario.mode === "surface" ? "not_surfaced:time_limit" : "not_arrived:time_limit");
      assert.match(result.summary, scenario.evidence);
      assert.match(result.summary, /downward drag/);
      assert.deepEqual(body.calls, [scenario.mode === "surface" ? "press:jump" : "press:forward,jump"]);
    });
  }
});

test("swim stops on a rejected pressKeys receipt", async (t) => {
  for (const rejectOn of ["first stroke", "surface confirmation"] as const) {
    await t.test(rejectOn, async (t) => {
      const transport = createActionTransport();
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.entity.isInWater = true;
      bot.isAlive = rejectOn === "surface confirmation";
      const body = createCapabilityBody({
        inWater: true, oxygen: 8,
        blockAt: (_x, y) => y === 64 ? "water" : "air",
        press: (_keys, _duration, state) => {
          state.oxygen = 12;
          bot.isAlive = false;
        },
      });
      const result = await capabilities({ ...body, actions: {
        ...body.actions,
        pressKeys: (request) => bot.isAlive
          ? body.actions.pressKeys(request)
          : adapter.actions.pressKeys(request),
        get floating() { return adapter.actions.floating; },
        floatGuard: adapter.actions.floatGuard,
      } }, { now: () => 0 }).swim({ mode: "surface", maxActions: 3 });
      const afterStroke = rejectOn === "surface confirmation";
      assert.equal(result.actions.length, afterStroke ? 2 : 1);
      assert.equal(result.status, afterStroke ? "partial" : "blocked");
      assert.equal(result.stopReason, "player_dead");
      assert.equal(result.actions.at(-1)?.status, "rejected");
      assert.match(result.summary, /pressKeys rejected \(player_dead\)/);
      assert.equal(result.floating, false);
    });
  }
});

test("interrupted swims report the centered distance from the last observation", async (t) => {
  for (const [reason, status] of [["aborted", "cancelled"], ["scope_changed", "unknown"]] as const) {
    await t.test(reason, async () => {
      const controller = new AbortController();
      const body = createCapabilityBody({
        position: { x: 0.5, y: 62, z: 0.5 }, yaw: -Math.PI / 2, inWater: true,
        blockAt: () => "water",
        press: (_keys, _duration, state) => {
          if (reason === "aborted") controller.abort();
          else state.dimension = "the_nether";
        },
      });
      const result = await capabilities(body).swim({
        mode: "water_point", target: { x: 5, y: 62, z: 0 }, signal: controller.signal,
      });
      assert.equal(result.status, status, result.summary);
      assert.equal(result.stopReason, reason);
      assert.equal(result.distanceToTarget, 5);
      assert.deepEqual(body.calls, ["press:forward,jump"]);
    });
  }
});

test("surface never treats unknown oxygen as a successful breath", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    oxygen: null,
    blockAt: (_x, y) => (y <= 61 ? "stone" : "air"),
  });
  const result = await capabilities(body).swim({
    mode: "surface",
    maxActions: 2,
    maxDurationMs: 1500,
  });
  assert.equal(result.status, "partial");
  assert.equal(result.surfaced, true);
  assert.equal(result.oxygen, null);
  assert.match(result.stopReason ?? "", /not_surfaced/);
});

test("dry_shore rejects a water target and unloaded targets stay blocked", async () => {
  const body = createCapabilityBody({
    blockAt: (x, y) => (y === 62 && x === 3 ? "water" : y <= 61 ? "stone" : "air"),
  });
  const rejected = await capabilities(body).swim({
    mode: "dry_shore",
    target: { x: 3.5, y: 62, z: 0.5 },
  });
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.stopReason, "target_not_dry_shore");

  const unloaded = createCapabilityBody({
    blockAt: (x, y) => (x === 3 && y === 62 ? null : y <= 61 ? "stone" : "air"),
  });
  const blocked = await capabilities(unloaded).swim({
    mode: "water_point",
    target: { x: 3.5, y: 62, z: 0.5 },
  });
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.stopReason, "target_not_observed");
});

test("swim refuses a dry surface request and reports submerged contact", async () => {
  const dry = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
  });
  const notInWater = await capabilities(dry).swim({ mode: "surface" });
  assert.equal(notInWater.status, "blocked");
  assert.equal(notInWater.stopReason, "not_in_water");

  const under = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    oxygen: 12,
    blockAt: (_x, y) => {
      if (y < 62) return "stone";
      if (y === 62 || y === 63) return "water";
      return "air";
    },
    press: (_keys, _duration, state) => {
      state.position = { x: 3.5, y: 62, z: 0.5 };
    },
  });
  const submerged = await capabilities(under).swim({
    mode: "water_point",
    target: { x: 3.5, y: 62, z: 0.5 },
    maxActions: 6,
    maxDurationMs: 3000,
  });
  assert.equal(submerged.status, "completed", submerged.summary);
  assert.equal(submerged.submerged, true);
  assert.equal(submerged.surfaced, false);
});

test("water-point swim enforces oxygen and distance budgets", async () => {
  const oxygen = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    oxygen: 10,
    blockAt: (_x, y) => (y === 62 ? "water" : y <= 61 ? "stone" : "air"),
  });
  const oxygenResult = await capabilities(oxygen).swim({
    mode: "water_point",
    target: { x: 5.5, y: 62, z: 0.5 },
    minOxygen: 15,
    maxActions: 2,
  });
  assert.equal(oxygenResult.status, "partial");
  assert.equal(oxygenResult.stopReason, "oxygen_budget");

  const far = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    blockAt: (x, y) => (x >= 0 && y === 62 ? "water" : y <= 61 ? "stone" : "air"),
    press: (_keys, _duration, state) => {
      state.position = { x: 10.5, y: 62, z: 0.5 };
      state.inWater = true;
    },
  });
  const farResult = await capabilities(far).swim({
    mode: "water_point",
    target: { x: 20.5, y: 62, z: 0.5 },
    maxDistance: 2,
    maxActions: 3,
    maxDurationMs: 2000,
  });
  assert.equal(farResult.status, "partial");
  assert.equal(farResult.stopReason, "distance_budget");
});

test("swim stops before the stroke when lava is directly ahead", async (t) => {
  const cases = [
    {
      label: "lava at the ahead feet cell",
      blockAt: (x: number, y: number) =>
        x === 1 && y === 62 ? "lava" : y < 62 ? "stone" : y === 62 ? "water" : "air",
      lavaAt: "(1,62,0)",
    },
    {
      label: "lava pooled below an open ahead cell",
      blockAt: (x: number, y: number) =>
        x === 1 && y === 61 ? "lava"
          : x === 1 && y === 62 ? "air"
            : y < 62 ? "stone" : y === 62 ? "water" : "air",
      lavaAt: "(1,61,0)",
    },
  ] as const;
  for (const { label, blockAt, lavaAt } of cases) {
    await t.test(label, async () => {
      const body = createCapabilityBody({
        position: { x: 0.5, y: 62, z: 0.5 },
        yaw: -Math.PI / 2,
        inWater: true,
        blockAt,
      });
      const result = await capabilities(body, { now: () => 0 }).swim({
        mode: "water_point",
        target: { x: 5.5, y: 62, z: 0.5 },
        maxActions: 4,
      });
      assert.equal(result.status, "blocked", result.summary);
      assert.equal(result.stopReason, "lava_ahead", result.summary);
      assert.deepEqual(result.actions, [], "lava_ahead must stop before dispatching any action");
      assert.ok(
        result.summary.includes(`lava directly ahead at ${lavaAt}`),
        `${label}: ${result.summary}`
      );
      assert.equal(
        body.calls.some((call) => call.startsWith("press:")),
        false,
        `${label}: no movement stroke may be dispatched`
      );
    });
  }
});

test("swim uses a longer continuous stroke toward a distant water target", async (t) => {
  const durations: number[] = [];
  const swimOnce = async (
    target: { x: number; y: number; z: number },
    options: { readonly maxActions?: number; readonly maxDurationMs?: number; readonly now?: () => number } = {}
  ) => {
    durations.length = 0;
    const body = createCapabilityBody({
      position: { x: 0.5, y: 62, z: 0.5 },
      yaw: -Math.PI / 2,
      inWater: true,
      blockAt: (_x, y) => (y < 62 ? "stone" : y === 62 ? "water" : "air"),
      press: (_keys, duration) => {
        durations.push(duration);
      },
    });
    await capabilities(body, { now: options.now ?? (() => 0) }).swim({
      mode: "water_point",
      target,
      maxActions: options.maxActions ?? 1,
      ...(options.maxDurationMs === undefined ? {} : { maxDurationMs: options.maxDurationMs }),
    });
    return durations[0];
  };

  await t.test("a target beyond 1.5 blocks uses the 900ms stroke", async () => {
    assert.equal(await swimOnce({ x: 5.5, y: 62, z: 0.5 }), 900);
  });

  await t.test("a target within 1.5 blocks keeps the 450ms stroke", async () => {
    assert.equal(await swimOnce({ x: 2, y: 62, z: 0.5 }), 450);
  });

  await t.test("the long stroke is capped by the remaining time budget", async () => {
    let now = 0;
    const body = createCapabilityBody({
      position: { x: 0.5, y: 62, z: 0.5 },
      yaw: -Math.PI / 2,
      inWater: true,
      blockAt: (_x, y) => (y < 62 ? "stone" : y === 62 ? "water" : "air"),
      onCapture: (seq) => {
        if (seq === 2) now = 300;
      },
      press: (_keys, duration) => {
        durations.push(duration);
      },
    });
    durations.length = 0;
    await capabilities(body, { now: () => now }).swim({
      mode: "water_point",
      target: { x: 5.5, y: 62, z: 0.5 },
      maxActions: 1,
      maxDurationMs: 1000,
    });
    assert.equal(durations[0], 700, `expected the 900ms stroke capped to 700ms, got ${durations[0]}`);
  });

  await t.test("a rise-first stroke stays at 450ms", async () => {
    durations.length = 0;
    const body = createCapabilityBody({
      position: { x: 0.5, y: 62, z: 0.5 },
      yaw: -Math.PI / 2,
      inWater: true,
      blockAt: (x, y) => {
        if (x === 1 && (y === 62 || y === 63)) return "stone";
        if (y < 62) return "stone";
        return y <= 65 ? "water" : "air";
      },
      press: (_keys, duration) => {
        durations.push(duration);
      },
    });
    await capabilities(body, { now: () => 0 }).swim({
      mode: "water_point",
      target: { x: 5.5, y: 65, z: 0.5 },
      maxActions: 1,
    });
    assert.equal(durations[0], 450, `expected a rise-first stroke of 450ms, got ${durations[0]}`);
  });
});

test("swim stops early after five stagnant strokes against a water ledge", async () => {
  const start = { x: 0.5, y: 62, z: 0.5 };
  const pressedKeys: string[] = [];
  const body = createCapabilityBody({
    position: start,
    yaw: -Math.PI / 2,
    inWater: true,
    blockAt: (x, y) => {
      if (x === 1 && (y === 62 || y === 63)) return "stone";
      if (y < 62) return "stone";
      return y === 62 ? "water" : "air";
    },
    press: (keys) => {
      pressedKeys.push(
        Object.entries(keys)
          .filter(([, value]) => value === true)
          .map(([key]) => key)
          .sort()
          .join("+")
      );
    },
  });
  const result = await capabilities(body, { now: () => 0 }).swim({
    mode: "water_point",
    target: { x: 5.5, y: 62, z: 0.5 },
    maxActions: 12,
    maxDurationMs: 15000,
  });
  assert.equal(result.status, "partial", result.summary);
  assert.equal(result.stopReason, "swim_stalled", result.summary);
  assert.match(result.summary, /swim made no progress for 5 consecutive strokes/);
  assert.match(result.summary, /solid ahead=stone at \(1,62,0\)/);
  assert.match(result.summary, /distanceToTarget=5\.0/);
  assert.equal(pressedKeys.length, 5, `expected exactly five strokes before the stall stop, got ${pressedKeys.length}`);
  assert.deepEqual(result.position, start);
});


test("surface recovers breath despite a low or unknown oxygen floor and holds jump beyond the call", async (t) => {
  for (const oxygen of [8, null, 20]) {
    await t.test(`starting oxygen ${oxygen}`, async (t) => {
      const transport = createActionTransport();
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.entity.isInWater = true;
      const body = createCapabilityBody({
        position: { x: 0.5, y: 62, z: 0.5 }, inWater: true, oxygen,
        blockAt: (_x, y) => y === 62 ? "water" : y <= 61 ? "stone" : "air",
        press: (_keys, _duration, state) => { state.oxygen = 12; },
      });
      let time = 0;
      const swim = createMinecraftCapabilities({
        body: { ...body, actions: {
          ...body.actions,
          get floating() { return adapter.actions.floating; },
          floatGuard: adapter.actions.floatGuard,
        } },
        now: () => (time += 400),
      }).swim;
      const controller = new AbortController();
      const result = await swim({
        mode: "surface", minOxygen: 19, maxDurationMs: 5_000, maxHoldMs: 2_000, signal: controller.signal,
      });
      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.floating, true);
      assert.match(result.summary, /sustained surface treading is active/i);
      if (oxygen === 20) assert.deepEqual(body.calls, []);
      assert.equal(result.actions.at(-1)?.actionType, "float_guard");
      controller.abort();
      assert.equal(bot.controls.jump, true);
    });
  }
});

test("water-point swimming holds jump at the same height and dives with sprint", async (t) => {
  const cases = [
    { targetY: 62, maxActions: 1, calls: ["press:forward,jump"] },
    // A dive first pitches the view down, then sprints forward to swim down.
    { targetY: 59, maxActions: 2, calls: ["look", "press:forward,sprint"] },
  ] as const;
  for (const { targetY, maxActions, calls } of cases) {
    await t.test(`target Y=${targetY}`, async () => {
      const body = createCapabilityBody({
        position: { x: 0.5, y: 62, z: 0.5 }, inWater: true, yaw: -Math.PI / 2,
        blockAt: (_x, y) => y <= 62 ? "water" : "air",
      });
      await capabilities(body).swim({
        mode: "water_point", target: { x: 5.5, y: targetY, z: 0.5 }, maxActions,
      });
      assert.deepEqual(body.calls, [...calls]);
      if (targetY === 59) {
        assert.ok(body.state.pitch < -0.35 && body.state.pitch > -1.35,
          `expected a steep downward dive pitch, got ${body.state.pitch}`);
      }
    });
  }
});

test("water-point strokes sprint while submerged slightly below the target without rising", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 62.2, z: 0.5 }, yaw: -Math.PI / 2, inWater: true, onGround: false,
    blockAt: (_x, y) => (y < 62 ? "stone" : "water"),
    press: () => undefined,
  });
  const result = await capabilities(body).swim({
    mode: "water_point", target: { x: 5.5, y: 62, z: 0.5 }, maxActions: 1,
  });
  assert.equal(result.stopReason, "not_arrived:action_budget", result.summary);
  assert.deepEqual(body.calls, ["press:forward,sprint"]);
});

test("swim pitches by target height using Mineflayer's sign (positive up, negative down)", async (t) => {
  const cases = [
    { label: "rises toward a higher target", targetY: 65, expectedPitch: 0.5 },
    { label: "levels toward a same-height target", targetY: 62, expectedPitch: -0.2 },
  ] as const;
  for (const { label, targetY, expectedPitch } of cases) {
    await t.test(label, async () => {
      const body = createCapabilityBody({
        position: { x: 0.5, y: 62, z: 0.5 }, inWater: true, yaw: 0,
        blockAt: () => "water",
      });
      await capabilities(body).swim({
        mode: "water_point", target: { x: 5.5, y: targetY, z: 0.5 }, maxActions: 1,
      });
      assert.deepEqual(body.calls, ["look"]);
      assert.equal(body.state.pitch, expectedPitch);
    });
  }
});

test("a straight-down dive keeps the current yaw and pitches steeply down", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 }, inWater: true, yaw: 1,
    blockAt: (_x, y) => y <= 62 ? "water" : "air",
  });
  await capabilities(body).swim({
    mode: "water_point", target: { x: 0.5, y: 58, z: 0.5 }, maxActions: 1,
  });
  assert.deepEqual(body.calls, ["look"]);
  assert.equal(body.state.yaw, 1, "a zero horizontal vector must not twitch the yaw");
  assert.equal(body.state.pitch, -1.35);
});

test("a pitch-blind dive harness receives exactly one dive look", async () => {
  const base = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 }, inWater: true, yaw: -Math.PI / 2,
    blockAt: (_x, y) => y <= 62 ? "water" : "air",
  });
  const body = {
    ...base,
    captureSnapshot: () => {
      const snapshot = base.captureSnapshot();
      return {
        ...snapshot,
        observations: snapshot.observations.filter((entry) => entry.key !== "self.pitch"),
      };
    },
  };
  await capabilities(body).swim({
    mode: "water_point", target: { x: 5.5, y: 59, z: 0.5 }, maxActions: 3,
  });
  assert.equal(body.calls.filter((call) => call === "look").length, 1);
  assert.deepEqual(
    body.calls.filter((call) => call.startsWith("press:")),
    ["press:forward,sprint", "press:forward,sprint"]
  );
});

test("swim applies the requested posture on water and dry finishes", async (t) => {
  for (const scenario of [
    { label: "water point defaults to hold", mode: "water_point", initial: false, floating: true },
    { label: "water point opts out", mode: "water_point", holdSurface: false, initial: true, floating: false },
    { label: "water point opts in", mode: "water_point", holdSurface: true, initial: false, floating: true },
    { label: "surface opts out", mode: "surface", holdSurface: false, initial: true, floating: false },
    { label: "dry shore releases", mode: "dry_shore", initial: true, floating: false },
    { label: "dry shore rejects hold", mode: "dry_shore", holdSurface: true, initial: false, floating: false },
  ] as const) {
    await t.test(scenario.label, async (t) => {
      const transport = createActionTransport();
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.entity.isInWater = true;
      if (scenario.initial) {
        assert.equal((await adapter.actions.floatGuard!({ state: "hold" })).status, "completed");
      }
      const dry = scenario.mode === "dry_shore";
      const position = { x: 0.5, y: 62, z: 0.5 };
      const body = createCapabilityBody({
        position, inWater: !dry, onGround: dry, oxygen: 20,
        blockAt: (_x, y) => y === 62 && !dry ? "water" : y < 62 ? "stone" : "air",
      });
      let time = 0;
      const swim = createMinecraftCapabilities({
        body: { ...body, actions: {
          ...body.actions,
          get floating() { return adapter.actions.floating; },
          floatGuard: adapter.actions.floatGuard,
        } },
        now: () => (time += 700),
      }).swim;
      const holdSurface = "holdSurface" in scenario ? scenario.holdSurface : undefined;
      const result = await swim({
        mode: scenario.mode,
        target: scenario.mode === "surface" ? undefined : position,
        ...(holdSurface === undefined ? {} : { holdSurface }),
        maxDurationMs: 5_000,
      });
      if (dry && holdSurface === true) {
        assert.equal(result.stopReason, "invalid_input");
        assert.match(result.summary, /dry_shore.*holdSurface/);
        assert.deepEqual(result.actions, []);
      } else {
        assert.equal(result.status, "completed", result.summary);
        assert.equal(result.floating, scenario.floating);
        assert.equal(result.actions.filter(({ actionType }) => actionType === "float_guard").length, 1);
      }
      assert.equal(bot.controls.jump, scenario.floating);
    });
  }
});

test("swim reports an unreadable head cell as unknown submersion", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    oxygen: 10,
    blockAt: (x, y, z) => {
      if (x === 0 && y === 63 && z === 0) return null;
      return y <= 61 ? "stone" : "air";
    },
  });
  const result = await capabilities(body).swim({
    mode: "surface",
    maxActions: 1,
    maxDurationMs: 1500,
  });
  assert.equal(result.status, "partial");
  assert.equal(result.submerged, null);
});

test("surface never completes after leaving the water or drifting beyond the distance budget", async () => {
  const ashore = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    oxygen: 20,
    blockAt: (x, y) =>
      x <= 1 && (y === 62 || y === 63) ? "water" : y <= 61 ? "stone" : "air",
    press: (_keys, _duration, state) => {
      state.position = { x: 10.5, y: 64, z: 0.5 };
      state.inWater = false;
      state.onGround = true;
    },
  });
  const dry = await capabilities(ashore).swim({
    mode: "surface",
    maxActions: 3,
    maxDurationMs: 2000,
  });
  assert.notEqual(dry.status, "completed");
  assert.equal(dry.inWater, false);

  const drifting = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    oxygen: 5,
    blockAt: (_x, y) => (y <= 61 ? "stone" : "air"),
    press: (_keys, _duration, state) => {
      state.position = { x: 20.5, y: 62, z: 0.5 };
      state.inWater = true;
    },
  });
  const drifted = await capabilities(drifting).swim({
    mode: "surface",
    maxDistance: 4,
    maxActions: 3,
    maxDurationMs: 2000,
  });
  assert.equal(drifted.status, "partial");
  assert.equal(drifted.stopReason, "distance_budget");
});

test("approach notes vertical offset when horizontal near-arrival succeeds at a different Y", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
  });
  const navigation = stubNavigation(body, { moveTo: { x: 0.5, y: 64, z: 0.5 } });
  const result = await capabilities(body, { navigation }).approach({
    delegationId: "approach-high",
    target: { kind: "cell", position: { x: 0, y: 74, z: 0 } },
    arrival: { kind: "near", radius: 2, metric: "horizontal" },
  });
  assert.equal(result.status, "completed");
  assert.match(result.summary, /position=0\.5,64\.0,0\.5/);
  assert.match(result.summary, /vertical offset to target\.y=74 is \+10\.0 blocks/);
});

test("approach water hint reads self.in_water and swim detects y+1 ceiling & hints nearby targets", async () => {
  const wetBody = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    blockAt: (_x, y) => (y === 62 ? "water" : y <= 61 ? "stone" : "air"),
  });
  const failedApproach = await capabilities(wetBody, {
    navigation: stubNavigation(wetBody, {
      status: "NO_PATH",
      stopReason: "no_path",
    }),
  }).approach({
    delegationId: "approach-wet",
    target: { kind: "cell", position: { x: 5, y: 64, z: 0 } },
  });
  assert.match(failedApproach.summary, /move\.swim/);

  const ceilingBody = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    oxygen: 8,
    blockAt: (x, y, z) => {
      if (x === 0 && y === 62 && z === 0) return "water";
      if (x === 0 && y === 63 && z === 0) return "stone";
      return y <= 61 ? "stone" : "air";
    },
  });
  const ceilingResult = await capabilities(ceilingBody).swim({
    mode: "surface",
    maxActions: 2,
    maxDurationMs: 1000,
  });
  assert.equal(ceilingResult.status, "blocked");
  assert.equal(ceilingResult.stopReason, "ceiling_blocked");

  const shoreBody = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    blockAt: (x, y) => {
      if (x === 0 && y === 62) return "water";
      if (x === 2 && y === 62) return "stone";
      return y <= 61 ? "stone" : "air";
    },
  });
  const missingTarget = await capabilities(shoreBody).swim({
    mode: "dry_shore",
  } as Parameters<ReturnType<typeof capabilities>["swim"]>[0]);
  assert.equal(missingTarget.status, "rejected");
  assert.match(missingTarget.summary, /requires a target/);
  assert.match(missingTarget.summary, /observed nearby dry_shore/);
});

test("swim dry_shore adds a wide-water diagnostic for a distant shore with no observed footing", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    blockAt: (x, y) => {
      if (x === 10 && y === 61) return "water";
      if (x === 10 && (y === 62 || y === 63)) return "air";
      return y <= 61 ? "stone" : "air";
    },
  });
  const result = await capabilities(body).swim({
    mode: "dry_shore",
    target: { x: 10.5, y: 62, z: 0.5 },
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.stopReason, "shore_support_missing");
  assert.match(result.summary, /no observed solid footing/);
  assert.match(result.summary, /move\.swim/);
  assert.match(result.summary, /water_point/);
  assert.match(result.summary, /item\.use/);
  assert.match(result.summary, /vehicle\.mount/);
  assert.match(result.summary, /vehicle\.drive/);
  assert.match(result.summary, /observed nearby dry_shore/);
});

test("swim dry_shore keeps a nearby invalid shore free of wide-water claims", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    blockAt: (x, y) => (x === 2 && y === 61 ? "water" : y <= 61 ? "stone" : "air"),
  });
  const result = await capabilities(body).swim({
    mode: "dry_shore",
    target: { x: 2.5, y: 62, z: 0.5 },
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.stopReason, "shore_support_missing");
  assert.doesNotMatch(result.summary, /distant shore|no observed solid footing|vehicle\.mount|vehicle\.drive/);
});

test("descend reports exact blocking cells on landing_body_blocked and exits early when stationary on ground", async () => {
  const blockedBody = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (x, y) => {
      if (x === 2 && y === 63) return "stone";
      if (x === 2 && y <= 61) return "stone";
      return y <= 63 && x <= 1 ? "stone" : "air";
    },
  });
  const blocked = await capabilities(blockedBody).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
  });
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.stopReason, "landing_body_blocked");
  assert.match(blocked.summary, /\(2,62,0\)=air/);
  assert.match(blocked.summary, /\(2,63,0\)=stone/);

  const stuckBody = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    onGround: true,
    press: () => undefined,
    blockAt: (x, y) => (x === 2 && y <= 61 ? "stone" : y <= 63 && x <= 1 ? "stone" : "air"),
  });
  const startedAt = Date.now();
  const stuck = await capabilities(stuckBody).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
    maxDurationMs: 6_000,
  });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(stuck.status, "partial");
  assert.equal(stuck.stopReason, "landing_not_confirmed");
  assert.match(stuck.summary, /target \(2,62,0\)/);
  assert.match(stuck.summary, /position=\(0\.5,64\.0,0\.5\)/);
  assert.ok(elapsedMs < 2_500, `expected early stationary exit <2500ms, got ${elapsedMs}ms`);
});

test("approach rewrites travel_to editAuthorization hint without authorizing digs and preserves non-blocked summaries", async () => {
  const cases = [
    {
      label: "blocked NO_PATH rewrites travel_to editAuthorization hint and preserves geometry",
      status: "NO_PATH" as const,
      stopReason: "no_path_geometry",
      navSummary:
        "travel_to NO_PATH (no_path_geometry); position=-805.34,89,-167.37; remaining=10.16; segments=0; detail=BLOCKED: solid block stone at (-804,89,-167); editAuthorization not supplied (pass editAuthorization: { dig: true, maxEdits: 4 } to authorize clearing blocking cells)",
      expectedSummary:
        "approach NO_PATH: no_path_geometry; position=-805.34,89,-167.37; remaining=10.16; segments=0; detail=BLOCKED: solid block stone at (-804,89,-167); move.approach does not accept editAuthorization (use move.travel_to with editAuthorization: { dig: true, maxEdits: 4 } or clear blocking cells with block.mine)",
    },
    {
      label: "a missing floor keeps the bridge authorization on move.travel_to",
      status: "NO_PATH" as const,
      stopReason: "no_path_geometry",
      navSummary:
        'travel_to NO_PATH (no_path_geometry); detail=editAuthorization not supplied (pass editAuthorization: { place: true, bridgeItems: ["cobblestone"], maxEdits: 4 } to authorize bridging gaps); BLOCKED: missing support at (1,63,0)',
      expectedSummary:
        'approach NO_PATH: no_path_geometry; detail=move.approach does not accept editAuthorization (use move.travel_to with editAuthorization: { place: true, bridgeItems: ["cobblestone"], maxEdits: 4 } or place floor support with block.place); BLOCKED: missing support at (1,63,0)',
    },
    {
      label: "non-blocked summary without editAuthorization hint passes through unchanged",
      status: "BUDGET_EXHAUSTED" as const,
      stopReason: "maxReplans",
      navSummary:
        "travel_to BUDGET_EXHAUSTED (maxReplans); position=0.5,64,0.5; remaining=4.5; segments=1; detail=replans=2/2",
      expectedSummary:
        "approach BUDGET_EXHAUSTED: maxReplans; position=0.5,64,0.5; remaining=4.5; segments=1; detail=replans=2/2",
    },
  ] as const;

  for (const tc of cases) {
    const body = createCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
    });
    const navigation = stubNavigation(body, {
      status: tc.status,
      stopReason: tc.stopReason,
      summary: tc.navSummary,
    });
    const result = await capabilities(body, { navigation }).approach({
      delegationId: `approach-inc014-${tc.stopReason}`,
      target: { kind: "cell", position: { x: 5, y: 64, z: 0 } },
    });
    assert.equal(result.summary, tc.expectedSummary, tc.label);
    assert.equal(
      result.summary.includes("editAuthorization not supplied"),
      false,
      `${tc.label}: must never tell caller to pass editAuthorization to move.approach`
    );
    assert.equal(navigation.requests.length, 1, tc.label);
    assert.equal(
      navigation.requests[0]?.editAuthorization,
      undefined,
      `${tc.label}: move.approach must never authorize navigation digs`
    );
    assert.equal(result.actions.length, 0, `${tc.label}: zero unauthorized actions`);
  }

  // Verify item.pickup and entity.engage also rewrite the travel_to editAuthorization hint.
  const dropBody = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [
      {
        id: 11,
        name: "item",
        type: "object",
        position: { x: 2.5, y: 64, z: 0.5 },
        item: { name: "diamond", count: 1 },
      },
    ],
  });
  const pickupNav = stubNavigation(dropBody, {
    status: "NO_PATH",
    stopReason: "no_path_geometry",
    summary:
      "travel_to NO_PATH (no_path_geometry); position=0.5,64,0.5; remaining=2; segments=0; detail=BLOCKED: stone at (1,64,0); editAuthorization not supplied (pass editAuthorization: { dig: true, maxEdits: 4 } to authorize clearing blocking cells)",
  });
  const pickupResult = await capabilities(dropBody, { navigation: pickupNav }).pickup({
    entityId: 11,
    delegationId: "pickup-inc014",
  });
  assert.equal(pickupResult.status, "blocked");
  assert.equal(
    pickupResult.summary,
    "pickup approach NO_PATH: no_path_geometry (drop diamond at (2,64,0)); detail=BLOCKED: stone at (1,64,0); item.pickup does not accept editAuthorization (use move.travel_to with editAuthorization: { dig: true, maxEdits: 4 } or clear blocking cells with block.mine)"
  );
  assert.equal(pickupNav.requests[0]?.editAuthorization, undefined);

  const mobBody = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [
      { id: 42, name: "zombie", type: "mob", position: { x: 8.5, y: 64, z: 0.5 } },
    ],
  });
  const engageNav = stubNavigation(mobBody, {
    status: "NO_PATH",
    stopReason: "no_path_geometry",
    summary:
      "travel_to NO_PATH (no_path_geometry); position=0.5,64,0.5; remaining=8; segments=0; detail=BLOCKED: stone at (2,64,0); editAuthorization not supplied (pass editAuthorization: { dig: true, maxEdits: 4 } to authorize clearing blocking cells)",
  });
  const engageResult = await capabilities(mobBody, { navigation: engageNav }).engageEntity({
    entityId: 42,
    delegationId: "engage-inc014",
  });
  assert.equal(engageResult.status, "blocked");
  assert.equal(
    engageResult.summary,
    "could not close to melee range (8.0m away): travel_to NO_PATH (no_path_geometry); position=0.5,64,0.5; remaining=8; segments=0; detail=BLOCKED: stone at (2,64,0); entity.engage does not accept editAuthorization (use move.travel_to with editAuthorization: { dig: true, maxEdits: 4 } or clear blocking cells with block.mine)"
  );
  assert.equal(engageNav.requests[0]?.editAuthorization, undefined);
});

test("swim reports head-cell blocker on target_not_dry_shore and holds jump over wet stair steps even when target.y < start.y", async (t) => {
  await t.test("dry_shore target with air feet but solid head cell explicitly reports blocked head cell", async () => {
    const body = createCapabilityBody({
      position: { x: 0.5, y: 62, z: 0.5 },
      inWater: true,
      blockAt: (x, y, z) => {
        if (x === 3 && y === 62 && z === 0) return "air";
        if (x === 3 && y === 63 && z === 0) return "stone";
        if (y <= 61) return "stone";
        return x <= 2 && y === 62 && z === 0 ? "water" : "air";
      },
    });
    const res = await capabilities(body).swim({
      mode: "dry_shore",
      target: { x: 3.5, y: 62, z: 0.5 },
    });
    assert.equal(res.status, "rejected");
    assert.equal(res.stopReason, "target_not_dry_shore");
    assert.match(res.summary, /head cell \(3,63,0\) is blocked by stone/);
  });

  await t.test("swim holds forward+jump to climb a 1-block wet stair riser even when target.y < position.y", async () => {
    const pressedKeys: string[] = [];
    const body = createCapabilityBody({
      position: { x: 0.5, y: 37, z: 0.5 },
      inWater: true,
      oxygen: 18,
      blockAt: (x, y, z) => {
        if (z !== 0) return y <= 36 ? "stone" : "air";
        if (x === 0 && y === 37) return "water";
        if (x === 0 && y <= 36) return "stone";
        // 1-block wet stair riser at (1,37,0) with water/air headroom at y=38..39,
        // leading to dry landing at (2,36,0) on (2,35,0)=stone.
        if (x === 1 && y <= 37) return "stone";
        if (x === 1 && y === 38) return "water";
        if (x === 2 && y <= 35) return "stone";
        return "air";
      },
      press: (keys, _duration, state) => {
        pressedKeys.push(
          Object.entries(keys)
            .filter(([, v]) => v === true)
            .map(([k]) => k)
            .sort()
            .join("+")
        );
        if (keys.forward && keys.jump) {
          state.position = { x: 2.5, y: 36, z: 0.5 };
          state.inWater = false;
          state.onGround = true;
        }
      },
    });
    const res = await capabilities(body).swim({
      mode: "dry_shore",
      target: { x: 2.5, y: 36, z: 0.5 },
      maxActions: 6,
      maxDurationMs: 3000,
    });
    assert.equal(res.status, "completed", res.summary);
    assert.equal(pressedKeys.includes("forward+jump"), true, `expected forward+jump in ${pressedKeys.join(", ")}`);
  });
});

test("INC-012: swim surface accepts dry footing recovery and 1-block shore climbs press forward+jump", async (t) => {
  await t.test("surface completes on dry footing after starting in water and skips dry-land jumps while oxygen refills", async () => {
    const cases = [
      {
        name: "immediate full oxygen on dry footing",
        startOxygen: 20,
        dryOxygenByPoll: [20, 20, 20],
        expectedStatus: "completed" as const,
        expectedStopReason: null,
        summaryPattern: /surfaced onto dry footing/,
      },
      {
        name: "oxygen refills on dry footing without jumping",
        startOxygen: 8,
        dryOxygenByPoll: [10, 14, 16, 18],
        expectedStatus: "completed" as const,
        expectedStopReason: null,
        summaryPattern: /surfaced onto dry footing/,
      },
      {
        name: "dry footing without sufficient oxygen recovery fails closed on time_limit without jumping",
        startOxygen: 8,
        dryOxygenByPoll: [10, 10, 10],
        expectedStatus: "partial" as const,
        expectedStopReason: "not_surfaced:time_limit",
        summaryPattern: /inWater=false, dryFooting=true/,
      },
    ];
    for (const tc of cases) {
      let poll = 0;
      let pressCount = 0;
      const body = createCapabilityBody({
        position: { x: 0.5, y: 69, z: 0.5 },
        inWater: true,
        onGround: false,
        oxygen: tc.startOxygen,
        blockAt: (x, y) => {
          if (x === 0 && y === 69) return "water";
          if (y <= 68) return "stone";
          return "air";
        },
        press: (_keys, _duration, state) => {
          pressCount += 1;
          // Simulate bobbing out of shallow water onto adjacent dry stone bank.
          state.position = { x: 1.5, y: 69, z: 0.5 };
          state.inWater = false;
          state.onGround = true;
        },
      });
      const origCapture = body.captureSnapshot.bind(body);
      body.captureSnapshot = (req) => {
        const snap = origCapture(req);
        if (pressCount > 0) {
          const nextOxy = tc.dryOxygenByPoll[Math.min(poll, tc.dryOxygenByPoll.length - 1)]!;
          poll += 1;
          return {
            ...snap,
            observations: snap.observations.map((obs) =>
              obs.key === "self.oxygen"
                ? { ...obs, value: { type: "number" as const, value: nextOxy } }
                : obs
            ),
          };
        }
        return snap;
      };
      const res = await capabilities(body).swim({
        mode: "surface",
        maxActions: 8,
        maxDurationMs: tc.expectedStatus === "partial" ? 1000 : 2500,
      });
      assert.equal(res.status, tc.expectedStatus, `${tc.name}: ${res.summary}`);
      assert.equal(res.stopReason, tc.expectedStopReason, `${tc.name}: ${res.summary}`);
      assert.equal(res.dryFooting, true, `${tc.name}: ${res.summary}`);
      assert.equal(res.inWater, false, `${tc.name}: ${res.summary}`);
      assert.equal(pressCount, 1, `${tc.name}: must not jump again after landing on dry footing`);
      assert.match(res.summary, tc.summaryPattern, `${tc.name}: ${res.summary}`);
    }
  });

  await t.test("dry_shore from 1-block shallow water onto +1y shore presses forward+jump instead of jump-only", async () => {
    const pressed: Array<Record<string, boolean>> = [];
    const body = createCapabilityBody({
      position: { x: 0.5, y: 69, z: 0.5 },
      yaw: -Math.PI / 2,
      inWater: true,
      onGround: false,
      oxygen: 20,
      blockAt: (x, y) => {
        if (x === 0 && y === 69) return "water";
        if (x === 1 && y === 69) return "grass_block";
        if (y <= 68) return "stone";
        return "air";
      },
      press: (keys, _duration, state) => {
        pressed.push({ ...keys });
        if (keys.forward && keys.jump) {
          state.position = { x: 1.5, y: 70, z: 0.5 };
          state.inWater = false;
          state.onGround = true;
        }
      },
    });
    const res = await capabilities(body).swim({
      mode: "dry_shore",
      target: { x: 1, y: 70, z: 0 },
      maxActions: 6,
      maxDurationMs: 2500,
    });
    assert.equal(res.status, "completed", res.summary);
    assert.equal(res.dryFooting, true);
    assert.ok(pressed.length >= 1, "expected at least one movement press");
    assert.deepEqual(pressed[0], { forward: true, jump: true });
  });
});


test("descend resolves floor targets and stops forward input above the requested cell", async (t) => {
  const cases = [
    { name: "stone", surface: 62, targetY: 61 },
    { name: "farmland", surface: 61.9375, targetY: 62 },
    { name: "stone_slab", surface: 61.5, targetY: 61 },
    { name: "white_carpet", surface: 61.0625, targetY: 61 },
    { name: "oak_stairs", surface: 61.5, targetY: 61, landingZ: 0.85 },
  ];
  for (const { name, surface, targetY, landingZ = 0.5 } of cases) {
    await t.test(name, async () => {
      const durations: number[] = [];
      const body = createCapabilityBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        blockAt: (x, y) => y <= 60 ? "stone" : x === 1 && y === 61 ? name : "air",
        press: (keys, duration, state) => {
          assert.deepEqual(keys, { forward: true });
          durations.push(duration);
          assert.ok(durations.length <= 2, "no forward input over the landing cell");
          state.position = { x: durations.length === 1 ? 0.8 : 1.15, y: 64, z: 0.5 };
          state.onGround = durations.length === 1;
          if (!state.onGround) setTimeout(() => {
            state.position = { x: 1.25, y: surface, z: landingZ };
            state.onGround = true;
          }, 40);
        },
      });
      const target = { x: 1, y: targetY, z: 0 };
      const result = await capabilities(body).descend({ target, maxDrop: 3 });
      assert.equal(result.status, "completed", result.summary);
      assert.deepEqual(result.target, target);
      assert.equal(result.position?.y, surface);
      assert.deepEqual(result.landingCell, { x: 1, y: Math.floor(surface), z: 0 });
      assert.equal(result.supportBlock, name);
      assert.equal(result.diagnostics.some((note) => /normalized landing/.test(note)), targetY === 61);
      assert.equal(durations.length, 2);
      assert.ok(durations.every((duration) => duration <= 150));
    });
  }
});

test("dry-shore swim accepts the observed support as the requested target", async (t) => {
  for (const [name, surface, landingZ] of [
    ["grass_block", 70, 0.5],
    ["stone_slab", 69.5, 0.5],
    ["oak_stairs", 69.5, 0.85],
  ] as const) {
    await t.test(name, async () => {
      const body = createCapabilityBody({
        position: { x: 0.5, y: 69, z: 0.5 },
        inWater: true,
        onGround: false,
        blockAt: (x, y) => y < 69 ? "stone" : y === 69 && x === 1 ? name : y === 69 && x === 0 ? "water" : "air",
        press: (keys, _duration, state) => {
          assert.deepEqual(keys, { forward: true, jump: true });
          state.position = { x: 1.5, y: surface, z: landingZ };
          state.inWater = false;
          state.onGround = true;
        },
      });
      const target = { x: 1, y: 69, z: 0 };
      const result = await capabilities(body).swim({ mode: "dry_shore", target });
      assert.equal(result.status, "completed", result.summary);
      assert.deepEqual(result.target, target);
      assert.equal(result.position?.y, surface);
      assert.equal(result.dryFooting, true);
      assert.ok(result.diagnostics.some((note) => /normalized shore/.test(note)));
    });
  }
});


test("descend rejects a solid target whose top is level with the starting feet", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (_x, y) => y <= 63 ? "stone" : "air",
  });
  const target = { x: 2, y: 63, z: 0 };
  const result = await capabilities(body).descend({ target, maxDrop: 3 });
  assert.equal(result.status, "blocked", result.summary);
  assert.equal(result.stopReason, "landing_body_blocked");
  assert.deepEqual(result.target, target);
  assert.deepEqual(result.landingCell, { x: 0, y: 64, z: 0 });
  assert.equal(result.diagnostics.some((note) => /normalized landing/.test(note)), false);
  assert.equal(result.actions.length, 0);
});

test("INC-068: descend keeps approaching past the 0.3m ledge hitbox lip while still grounded at start height", async (t) => {
  const cases = [
    {
      label: "+z ledge lip perched at z=1.25 (onGround=true) pushes off on second pulse and lands",
      start: { x: 0.5, y: 64, z: 0.5 },
      target: { x: 0, y: 62, z: 1 },
      blockAt: (x: number, y: number, z: number) =>
        (x === 0 && z === 1 ? y <= 61 : y <= 63) ? "stone" : "air",
      pulses: [
        { pos: { x: 0.5, y: 64, z: 1.25 }, onGround: true },
        { pos: { x: 0.5, y: 63.2, z: 1.45 }, onGround: false },
      ],
      postAirPos: { x: 0.5, y: 62, z: 1.5 },
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
      expectPressCount: 2,
    },
    {
      label: "-x ledge lip perched at x=-0.20 (onGround=true) pushes off on second pulse and lands",
      start: { x: 0.5, y: 64, z: 0.5 },
      target: { x: -1, y: 62, z: 0 },
      blockAt: (x: number, y: number, z: number) =>
        (x === -1 && z === 0 ? y <= 61 : y <= 63) ? "stone" : "air",
      pulses: [
        { pos: { x: -0.2, y: 64, z: 0.5 }, onGround: true },
        { pos: { x: -0.45, y: 63.1, z: 0.5 }, onGround: false },
      ],
      postAirPos: { x: -0.5, y: 62, z: 0.5 },
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
      expectPressCount: 2,
    },
    {
      label: "negative: airborne in target column stops pressing forward immediately without overshoot",
      start: { x: 0.5, y: 64, z: 0.5 },
      target: { x: 0, y: 62, z: 1 },
      blockAt: (x: number, y: number, z: number) =>
        (x === 0 && z === 1 ? y <= 61 : y <= 63) ? "stone" : "air",
      pulses: [
        { pos: { x: 0.5, y: 63.4, z: 1.35 }, onGround: false },
      ],
      postAirPos: { x: 0.5, y: 62, z: 1.45 },
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
      expectPressCount: 1,
    },
    {
      label: "negative: blocked while perched in target column exits early via stationaryGroundPolls",
      start: { x: 0.5, y: 64, z: 0.5 },
      target: { x: 0, y: 62, z: 1 },
      blockAt: (x: number, y: number, z: number) =>
        (x === 0 && z === 1 ? y <= 61 : y <= 63) ? "stone" : "air",
      pulses: [
        { pos: { x: 0.5, y: 64, z: 1.25 }, onGround: true },
      ],
      postAirPos: null,
      expectStatus: "partial" as const,
      expectStopReason: "landing_not_confirmed",
      expectPressCount: 2,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      let pressCount = 0;
      let airborneState: { position: { x: number; y: number; z: number }; onGround: boolean } | null = null;
      let airPollsRemaining = 0;
      const body = createCapabilityBody({
        position: row.start,
        onGround: true,
        blockAt: row.blockAt,
        press: (_keys, _duration, state) => {
          const step = row.pulses[pressCount];
          pressCount += 1;
          if (step !== undefined) {
            state.position = { ...step.pos };
            state.onGround = step.onGround;
            if (!step.onGround && row.postAirPos !== null) {
              airborneState = state;
              airPollsRemaining = 1;
            }
          }
        },
      });
      const origCapture = body.captureSnapshot.bind(body);
      body.captureSnapshot = () => {
        if (airborneState !== null && row.postAirPos !== null) {
          if (airPollsRemaining > 0) {
            airPollsRemaining -= 1;
          } else {
            airborneState.position = { ...row.postAirPos };
            airborneState.onGround = true;
            airborneState = null;
          }
        }
        return origCapture();
      };
      const result = await capabilities(body).descend({
        target: row.target,
        maxDrop: 3,
        maxDurationMs: 4_000,
      });
      assert.equal(result.status, row.expectStatus, result.summary);
      assert.equal(result.stopReason, row.expectStopReason, result.summary);
      assert.equal(pressCount, row.expectPressCount, `${row.label}: pressCount`);
    });
  }
});

test("descend delegates adjacent grounded drops to closed-loop jumpTo while preserving strict landing contracts", async (t) => {
  const cases = [
    {
      label: "adjacent 3-block pillar drop completes via jumpTo without open-loop pressKeys",
      start: { x: 164.57, y: 81, z: 45.42 },
      target: { x: 165, y: 78, z: 45 },
      maxDrop: 3,
      jumpStatus: "completed" as const,
      jumpStopReason: null as string | null,
      landPos: { x: 165.5, y: 78, z: 45.5 },
      landOnGround: true,
      landBlock: "grass_block",
      expectJumpToCalls: 1,
      expectPressCalls: 0,
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
    },
    {
      label: "strict landing_off_target preserved when jumpTo lands one column past target",
      start: { x: 164.57, y: 81, z: 45.42 },
      target: { x: 165, y: 78, z: 45 },
      maxDrop: 3,
      jumpStatus: "partial" as const,
      jumpStopReason: "deviation",
      landPos: { x: 166.3, y: 78, z: 45.5 },
      landOnGround: true,
      landBlock: "grass_block",
      expectJumpToCalls: 1,
      expectPressCalls: 0,
      expectStatus: "partial" as const,
      expectStopReason: "landing_off_target",
    },
    {
      label: "exceeded_max_drop reported when body drops past budget",
      start: { x: 164.57, y: 81, z: 45.42 },
      target: { x: 165, y: 78, z: 45 },
      maxDrop: 3,
      jumpStatus: "partial" as const,
      jumpStopReason: "deviation",
      landPos: { x: 165.5, y: 76, z: 45.5 },
      landOnGround: true,
      landBlock: "grass_block",
      expectJumpToCalls: 1,
      expectPressCalls: 0,
      expectStatus: "partial" as const,
      expectStopReason: "exceeded_max_drop",
    },
    {
      label: "cancelled jumpTo propagates cancellation cleanly",
      start: { x: 164.57, y: 81, z: 45.42 },
      target: { x: 165, y: 78, z: 45 },
      maxDrop: 3,
      jumpStatus: "cancelled" as const,
      jumpStopReason: "aborted",
      landPos: { x: 164.57, y: 81, z: 45.42 },
      landOnGround: true,
      landBlock: "grass_block",
      expectJumpToCalls: 1,
      expectPressCalls: 0,
      expectStatus: "cancelled" as const,
      expectStopReason: "aborted",
    },
    {
      label: "unknown jumpTo receipt returns unknown without claiming completion",
      start: { x: 164.57, y: 81, z: 45.42 },
      target: { x: 165, y: 78, z: 45 },
      maxDrop: 3,
      jumpStatus: "unknown" as const,
      jumpStopReason: "landing_unconfirmed",
      landPos: { x: 165.5, y: 78, z: 45.5 },
      landOnGround: true,
      landBlock: "grass_block",
      expectJumpToCalls: 1,
      expectPressCalls: 0,
      expectStatus: "unknown" as const,
      expectStopReason: "landing_unconfirmed",
    },
    {
      label: "rejected jumpTo with no displacement returns blocked",
      start: { x: 164.57, y: 81, z: 45.42 },
      target: { x: 165, y: 78, z: 45 },
      maxDrop: 3,
      jumpStatus: "rejected" as const,
      jumpStopReason: "not_grounded",
      landPos: { x: 164.57, y: 81, z: 45.42 },
      landOnGround: true,
      landBlock: "grass_block",
      expectJumpToCalls: 1,
      expectPressCalls: 0,
      expectStatus: "blocked" as const,
      expectStopReason: "not_grounded",
    },
    {
      label: "2-column horizontal drop skips adjacent jumpTo and uses fallback pressKeys loop",
      start: { x: 164.5, y: 81, z: 45.5 },
      target: { x: 166, y: 78, z: 45 },
      maxDrop: 3,
      jumpStatus: "completed" as const,
      jumpStopReason: null as string | null,
      landPos: { x: 166.5, y: 78, z: 45.5 },
      landOnGround: true,
      landBlock: "grass_block",
      expectJumpToCalls: 0,
      expectPressCalls: 1,
      expectStatus: "completed" as const,
      expectStopReason: null as string | null,
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async () => {
      let jumpCalls = 0;
      let pressCalls = 0;
      let jumpKind: string | null = null;
      const body = createCapabilityBody({
        position: row.start,
        onGround: true,
        blockAt: (x, y, z) => {
          if (x === 164 && z === 45 && y >= 78 && y <= 80) return "cobblestone";
          if (y === 77) return row.landBlock;
          return "air";
        },
        press: (_keys, _duration, state) => {
          pressCalls += 1;
          state.position = { ...row.landPos };
          state.onGround = row.landOnGround;
        },
      });
      const wrappedBody = {
        ...body,
        actions: {
          ...body.actions,
          jumpTo: async (request: {
            readonly target: { readonly x: number; readonly y: number; readonly z: number };
            readonly kind: "jump" | "step" | "drop";
          }) => {
            jumpCalls += 1;
            jumpKind = request.kind;
            body.state.position = { ...row.landPos };
            body.state.onGround = row.landOnGround;
            return {
              actionId: `jump-${jumpCalls}`,
              actionType: "jump_to" as const,
              status: row.jumpStatus,
              accepted: row.jumpStatus !== "rejected",
              started: row.jumpStatus !== "rejected",
              sdkOutcome: row.jumpStatus === "rejected" ? ("not_invoked" as const) : ("returned" as const),
              observedOutcome: row.jumpStatus === "completed" ? ("confirmed" as const) : ("not_observed" as const),
              attribution: row.jumpStatus === "completed" ? ("observed_after_action" as const) : ("not_observed" as const),
              stopReason: row.jumpStopReason,
              expectedEffects: [],
              observedEffects: [],
              resourceChanges: [],
              evidenceRefs: [],
              effectsKnown: row.jumpStatus !== "unknown",
              startedAt: 1,
              returnedAt: 2,
              summary: `stub jumpTo ${row.jumpStatus}`,
            };
          },
        },
      };
      const result = await capabilities(wrappedBody).descend({
        target: row.target,
        maxDrop: row.maxDrop,
        maxDurationMs: 4_000,
      });
      assert.equal(jumpCalls, row.expectJumpToCalls, `${row.label}: jumpTo call count`);
      if (row.expectJumpToCalls > 0) {
        assert.equal(jumpKind, "drop");
      }
      assert.equal(pressCalls, row.expectPressCalls, `${row.label}: pressKeys call count`);
      assert.equal(result.status, row.expectStatus, result.summary);
      assert.equal(result.stopReason, row.expectStopReason, result.summary);
    });
  }
});

test("descend fallback loop applies airborne back braking when momentum passes targetCenter on a multi-block drop", async () => {
  const pressedKeys: Array<Record<string, boolean | undefined>> = [];
  let step = 0;
  const body = createCapabilityBody({
    position: { x: 164.5, y: 81, z: 45.5 },
    onGround: true,
    blockAt: (x, y, z) => {
      if (x === 164 && z === 45 && y >= 78 && y <= 80) return "cobblestone";
      if (y === 77) return "grass_block";
      return "air";
    },
    press: (keys, _duration, state) => {
      pressedKeys.push({ ...keys });
      step += 1;
      if (step === 1) {
        // Still airborne and drifted slightly past target center x=165.5.
        state.position = { x: 165.7, y: 79.5, z: 45.5 };
        state.onGround = false;
      } else {
        // Airborne back brake settles inside the requested landing column.
        state.position = { x: 165.5, y: 78, z: 45.5 };
        state.onGround = true;
      }
    },
  });
  const result = await capabilities(body).descend({
    target: { x: 165, y: 78, z: 45 },
    maxDrop: 3,
    maxDurationMs: 4_000,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(pressedKeys.length, 2);
  assert.equal(pressedKeys[0]?.forward, true);
  assert.equal(pressedKeys[1]?.back, true);
});

test("approach widens entity snapshot capture up to 64m so observed distant mobs are approachable", async (t) => {
  const cases = [
    {
      label: "17.8m chicken with budget.maxDistance=40",
      target: { kind: "entity" as const, entityId: 396423, expectedName: "chicken" },
      entityPos: { x: 18.3, y: 64, z: 0.5 },
      budget: { maxDistance: 40 },
      moveTo: { x: 18.3, y: 64, z: 0.5 },
      afterPos: undefined as { x: number; y: number; z: number } | undefined,
      expectStatus: "completed" as const,
      expectStopReason: "arrived",
      expectRadius: 40,
      expectMaxEntities: 128,
    },
    {
      label: "43.8m cow with budget.maxDistance=80 clamped to 64m capture cap",
      target: { kind: "entity" as const, entityId: 385877, expectedName: "cow" },
      entityPos: { x: 44.3, y: 64, z: 0.5 },
      budget: { maxDistance: 80 },
      moveTo: { x: 44.3, y: 64, z: 0.5 },
      afterPos: undefined,
      expectStatus: "completed" as const,
      expectStopReason: "arrived",
      expectRadius: 64,
      expectMaxEntities: 128,
    },
    {
      label: "30m pig with omitted budget defaults entity capture radius to 64m",
      target: { kind: "entity" as const, entityId: 111, expectedName: "pig" },
      entityPos: { x: 30.5, y: 64, z: 0.5 },
      budget: undefined,
      moveTo: { x: 30.5, y: 64, z: 0.5 },
      afterPos: undefined,
      expectStatus: "completed" as const,
      expectStopReason: "arrived",
      expectRadius: 64,
      expectMaxEntities: 128,
    },
    {
      label: "70m sheep beyond 64m live capture cap remains target_not_observed",
      target: { kind: "entity" as const, entityId: 222, expectedName: "sheep" },
      entityPos: { x: 70.5, y: 64, z: 0.5 },
      budget: { maxDistance: 80 },
      moveTo: { x: 70.5, y: 64, z: 0.5 },
      afterPos: undefined,
      expectStatus: "blocked" as const,
      expectStopReason: "target_not_observed",
      expectRadius: 64,
      expectMaxEntities: 128,
    },
    {
      label: "24m cow that flees 20m past frozen cell reports target_out_of_reach instead of target_not_observed_after",
      target: { kind: "entity" as const, entityId: 333, expectedName: "cow" },
      entityPos: { x: 24.5, y: 64, z: 0.5 },
      budget: { maxDistance: 40 },
      moveTo: { x: 24.5, y: 64, z: 0.5 },
      afterPos: { x: 44.5, y: 64, z: 0.5 },
      expectStatus: "partial" as const,
      expectStopReason: "target_out_of_reach",
      expectRadius: 40,
      expectMaxEntities: 128,
    },
    {
      label: "non-entity cell target keeps default captureSnapshot options undefined",
      target: { kind: "cell" as const, position: { x: 5, y: 64, z: 0 } },
      entityPos: { x: 25.5, y: 64, z: 0.5 },
      budget: { maxDistance: 40 },
      moveTo: { x: 5.5, y: 64, z: 0.5 },
      afterPos: undefined,
      expectStatus: "completed" as const,
      expectStopReason: "arrived",
      expectRadius: undefined,
      expectMaxEntities: undefined,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const entity = {
        id: row.target.kind === "entity" ? row.target.entityId : 999,
        name: row.target.kind === "entity" ? row.target.expectedName : "cow",
        type: "passive",
        position: { ...row.entityPos },
      };
      const baseBody = createCapabilityBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        entities: [entity],
      });
      let fledAfterArrival = false;
      const seenOptions: Array<{ radius?: number; maxEntities?: number } | undefined> = [];
      const radiusFilteredBody: CapabilityBody = {
        ...baseBody,
        captureSnapshot(opts) {
          seenOptions.push(opts === undefined ? undefined : { radius: opts.radius, maxEntities: opts.maxEntities });
          const raw = baseBody.captureSnapshot(opts);
          const effectiveRadius = opts?.radius ?? 16;
          const selfPosObs = raw.observations.find((o) => o.property.name === "self.position");
          const selfPos = (selfPosObs?.value as { value?: { x: number; y: number; z: number } } | undefined)?.value ?? {
            x: 0.5,
            y: 64,
            z: 0.5,
          };
          const adjustedObservations =
            fledAfterArrival && row.afterPos !== undefined
              ? raw.observations.map((obs) =>
                  obs.subject.kind === "entity" &&
                  obs.subject.entityId === String(entity.id) &&
                  obs.property.name === "entity.position"
                    ? Object.freeze({
                        ...obs,
                        value: Object.freeze({
                          ...(obs.value as { type: "json"; schemaId: string }),
                          value: Object.freeze({ ...row.afterPos! }),
                        }),
                      })
                    : obs
                )
              : raw.observations;
          const outOfRangeIds = new Set<string>();
          for (const obs of adjustedObservations) {
            if (obs.subject.kind !== "entity" || obs.property.name !== "entity.position") continue;
            const pos = (obs.value as { value?: { x: number; y: number; z: number } } | undefined)?.value;
            if (!pos) continue;
            const dist = Math.hypot(pos.x - selfPos.x, pos.y - selfPos.y, pos.z - selfPos.z);
            if (dist > effectiveRadius) outOfRangeIds.add(obs.subject.entityId);
          }
          if (outOfRangeIds.size === 0 && !fledAfterArrival) return raw;
          return Object.freeze({
            ...raw,
            observations: Object.freeze(
              adjustedObservations.filter(
                (obs) => obs.subject.kind !== "entity" || !outOfRangeIds.has(obs.subject.entityId)
              )
            ),
          });
        },
      };
      const navigation = stubNavigation(baseBody, {
        moveTo: row.moveTo,
        ...(row.afterPos === undefined
          ? {}
          : {
              after: () => {
                fledAfterArrival = true;
              },
            }),
      });
      const result = await capabilities(radiusFilteredBody, { navigation }).approach({
        delegationId: `approach-${row.label}`,
        target: row.target,
        ...(row.budget === undefined ? {} : { budget: row.budget }),
      });
      assert.equal(result.status, row.expectStatus, `${row.label}: ${result.summary}`);
      assert.equal(result.stopReason, row.expectStopReason, `${row.label}: ${result.summary}`);
      assert.equal(seenOptions[0]?.radius, row.expectRadius, `${row.label}: before capture radius`);
      assert.equal(seenOptions[0]?.maxEntities, row.expectMaxEntities, `${row.label}: before capture maxEntities`);
    });
  }
});

test("swim blocks immediately with riding when the body is mounted in a vehicle", async () => {
  const body = createCapabilityBody({
    position: { x: 120.5, y: 62.56, z: -70.5 },
    inWater: true,
    onGround: false,
    vehicle: { entityId: 450498, name: "boat", type: "object", position: { x: 120.5, y: 62.56, z: -70.5 } },
    blockAt: (_x, y) => (y <= 62 ? "water" : "air"),
  });
  const result = await capabilities(body).swim({
    mode: "water_point",
    target: { x: 130, y: 62, z: -70 },
  });
  assert.equal(result.status, "blocked", result.summary);
  assert.equal(result.stopReason, "riding", result.summary);
  assert.match(result.summary, /boat#450498.*vehicle\.dismount/i, result.summary);
  assert.deepEqual(result.actions, []);
});
