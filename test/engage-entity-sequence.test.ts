import assert from "node:assert/strict";
import test from "node:test";

import {
  readContractDefinition,
  validateDataValue,
} from "@ludensagent/capabilities/validation/contracts";

import { createMinecraftBaseTemplates } from "../src/base/index.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import type {
  MinecraftCapabilityBody,
  MinecraftEngageEntityRequest,
  MinecraftEngageTargetSpec,
} from "../src/capabilities/index.ts";
import type { MinecraftSnapshotOptions } from "../src/perception/snapshot.ts";
import { readJson } from "./fixtures/base-assets.ts";
import {
  createCapabilityBody,
  stubNavigation,
  type CapabilityBody,
  type CapabilityBodyOptions,
} from "./fixtures/capability-body.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

interface SequenceHarnessOptions extends CapabilityBodyOptions {
  /** When false the hit wrapper leaves the entity observed (default true). */
  readonly removeOnHit?: boolean;
  readonly onHit?: (
    entityId: number,
    control: { readonly body: CapabilityBody; remove(entityId: number): void }
  ) => void;
}

/**
 * Wraps the capability body seam with the two observable effects the sequence
 * needs: a hit either removes the entity or not, and each tracked capture
 * reports whether the current target is still present.
 */
function createSequenceHarness(options: SequenceHarnessOptions = {}) {
  const body = createCapabilityBody(options);
  const removed = new Set<number>();
  const hits: number[] = [];
  const hitTimes: number[] = [];
  const remove = (entityId: number): void => {
    removed.add(entityId);
    body.removeEntity(entityId);
  };
  const bodyWithRemoval: MinecraftCapabilityBody = {
    ...body,
    captureSnapshot(captureOptions?: MinecraftSnapshotOptions) {
      const snapshot = body.captureSnapshot();
      const tracked = captureOptions?.checkEntityTrackedId;
      return typeof tracked === "number" && Number.isInteger(tracked) && tracked >= 0
        ? { ...snapshot, checkedEntityTracked: !removed.has(tracked) }
        : snapshot;
    },
    actions: {
      ...body.actions,
      async hitEntity(request) {
        hits.push(request.entityId);
        hitTimes.push(Date.now());
        const receipt = await body.actions.hitEntity(request);
        if (options.removeOnHit !== false) remove(request.entityId);
        options.onHit?.(request.entityId, { body, remove });
        return receipt;
      },
    },
  };
  return { body, bodyWithRemoval, removed, hits, hitTimes };
}

interface ShieldHarness {
  readonly body: CapabilityBody;
  readonly bodyWithShield: MinecraftCapabilityBody;
  readonly hits: number[];
  readonly hitBlocking: boolean[];
  raises(): number;
  lowers(): number;
  blocking(): boolean;
}

/**
 * Adds a controllable off-hand guard to the capability body seam so the shared
 * guard lifecycle can be observed without the real action owner.
 */
function createShieldHarness(options: CapabilityBodyOptions = {}): ShieldHarness {
  const body = createCapabilityBody(options);
  const removed = new Set<number>();
  const hits: number[] = [];
  const hitBlocking: boolean[] = [];
  let blocking = false;
  let raiseCount = 0;
  let lowerCount = 0;
  const bodyWithShield: MinecraftCapabilityBody = {
    ...body,
    captureSnapshot(captureOptions?: MinecraftSnapshotOptions) {
      const snapshot = body.captureSnapshot();
      const tracked = captureOptions?.checkEntityTrackedId;
      return typeof tracked === "number" && Number.isInteger(tracked) && tracked >= 0
        ? { ...snapshot, checkedEntityTracked: !removed.has(tracked) }
        : snapshot;
    },
    actions: {
      ...body.actions,
      get blocking() {
        return blocking;
      },
      async shieldGuard(request) {
        const receipt = await body.actions.look({ yaw: 0, pitch: 0 });
        if (request.state === "raise") {
          blocking = true;
          raiseCount += 1;
        } else {
          blocking = false;
          lowerCount += 1;
        }
        return { ...receipt, actionType: "shield_guard" };
      },
      async hitEntity(request) {
        hits.push(request.entityId);
        hitBlocking.push(blocking);
        const receipt = await body.actions.hitEntity(request);
        removed.add(request.entityId);
        body.removeEntity(request.entityId);
        return receipt;
      },
    },
  };
  return {
    body,
    bodyWithShield,
    hits,
    hitBlocking,
    raises: () => raiseCount,
    lowers: () => lowerCount,
    blocking: () => blocking,
  };
}

const OPEN_AIR = [0, 1, 2, 3].flatMap((x) =>
  [64, 65].map((y) => block("air", { x, y, z: 0 }))
);

test("entity.engage runs the caller's ordered targets with one equip and a shared swing cooldown", async () => {
  const harness = createSequenceHarness({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "iron_sword", count: 1 }],
    entities: [
      { id: 42, type: "mob", name: "skeleton", position: { x: 2, y: 64, z: 0.5 } },
      { id: 43, type: "mob", name: "zombie", position: { x: 2.2, y: 64, z: 0.5 } },
      { id: 44, type: "mob", name: "spider", position: { x: 2.4, y: 64, z: 0.5 } },
    ],
  });
  const capabilities = createMinecraftCapabilities({ body: harness.bodyWithRemoval });

  const result = await capabilities.engageEntity({
    delegationId: "sequence-happy",
    targets: [
      { entityId: 43, expectedName: "zombie" },
      { entityId: 42, expectedName: "skeleton" },
      { entityId: 44, expectedName: "spider" },
    ],
    tool: { item: "iron_sword", inventorySlot: 36 },
  });

  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.stopReason, null);
  assert.equal(result.targetRemoved, true);
  assert.equal(result.swings, 3);
  assert.equal(result.hitsConfirmed, 3);
  assert.equal(result.entityId, 44);
  assert.equal(result.expectedName, "spider");
  assert.equal(result.heldItem, "iron_sword");
  assert.match(result.summary, /\(with main-hand iron_sword\)$/);
  assert.deepEqual(harness.hits, [43, 42, 44], "attacks must follow the caller's exact order");
  assert.equal(
    harness.body.calls.filter((call) => call.startsWith("hit:")).join(","),
    "hit:43,hit:42,hit:44"
  );
  assert.equal(
    harness.body.calls.filter((call) => call.startsWith("equip:")).length,
    1,
    "the requested tool is equipped once for the whole sequence"
  );
  assert.ok(
    harness.hitTimes[1] - harness.hitTimes[0] >= 600,
    `the second target must wait out the shared swing cooldown (got ${harness.hitTimes[1] - harness.hitTimes[0]}ms)`
  );
  assert.ok(
    harness.hitTimes[2] - harness.hitTimes[1] >= 600,
    `the third target must wait out the shared swing cooldown (got ${harness.hitTimes[2] - harness.hitTimes[1]}ms)`
  );

  assert.ok(Array.isArray(result.targetResults));
  assert.ok(Object.isFrozen(result.targetResults));
  assert.deepEqual(
    result.targetResults.map((outcome) => outcome.entityId),
    [43, 42, 44]
  );
  for (const outcome of result.targetResults) {
    assert.equal(outcome.status, "completed", outcome.summary);
    assert.equal(outcome.stopReason, null);
    assert.equal(outcome.targetRemoved, true);
    assert.equal(outcome.swings, 1);
    assert.equal(outcome.hitsConfirmed, 1);
  }
});

test("entity.engage omits targetResults for a single-target entityId call", async () => {
  const harness = createSequenceHarness({
    entities: [{ id: 42, type: "mob", name: "skeleton", position: { x: 2, y: 64, z: 0.5 } }],
  });
  const result = await createMinecraftCapabilities({ body: harness.bodyWithRemoval }).engageEntity({
    delegationId: "single-shape",
    entityId: 42,
    maxSwings: 1,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.targetRemoved, true);
  assert.equal(Object.hasOwn(result, "targetResults"), false);
});

test("entity.engage applies onTargetUnavailable as skip or stop per failed target", async (t) => {
  const cases = [
    {
      label: "target_not_observed skip",
      targets: [{ entityId: 99 }, { entityId: 42 }] as MinecraftEngageTargetSpec[],
      policy: "skip",
      outcomes: [["blocked", "target_not_observed"], ["completed", null]],
      status: "partial",
      stopReason: "target_not_observed",
      hits: [42],
    },
    {
      label: "target_not_observed stop",
      targets: [{ entityId: 99 }, { entityId: 42 }] as MinecraftEngageTargetSpec[],
      policy: "stop",
      outcomes: [["blocked", "target_not_observed"]],
      status: "blocked",
      stopReason: "target_not_observed",
      hits: [],
    },
    {
      label: "target_mismatch skip",
      targets: [
        { entityId: 42, expectedName: "zombie" },
        { entityId: 43 },
      ] as MinecraftEngageTargetSpec[],
      policy: "skip",
      outcomes: [["blocked", "target_mismatch"], ["completed", null]],
      status: "partial",
      stopReason: "target_mismatch",
      hits: [43],
    },
    {
      label: "target_mismatch stop",
      targets: [
        { entityId: 42, expectedName: "zombie" },
        { entityId: 43 },
      ] as MinecraftEngageTargetSpec[],
      policy: "stop",
      outcomes: [["blocked", "target_mismatch"]],
      status: "blocked",
      stopReason: "target_mismatch",
      hits: [],
    },
    {
      label: "out_of_reach skip",
      targets: [{ entityId: 50 }, { entityId: 42 }] as MinecraftEngageTargetSpec[],
      policy: "skip",
      outcomes: [["blocked", "out_of_reach"], ["completed", null]],
      status: "partial",
      stopReason: "out_of_reach",
      hits: [42],
    },
    {
      label: "out_of_reach stop",
      targets: [{ entityId: 50 }, { entityId: 42 }] as MinecraftEngageTargetSpec[],
      policy: "stop",
      outcomes: [["blocked", "out_of_reach"]],
      status: "blocked",
      stopReason: "out_of_reach",
      hits: [],
    },
  ] as const;

  for (const testCase of cases) {
    await t.test(testCase.label, async () => {
      const harness = createSequenceHarness({
        entities: [
          { id: 42, type: "mob", name: "skeleton", position: { x: 2, y: 64, z: 0.5 } },
          { id: 43, type: "mob", name: "zombie", position: { x: 2.2, y: 64, z: 0.5 } },
          { id: 50, type: "mob", name: "zombie", position: { x: 10, y: 64, z: 0.5 } },
        ],
      });
      const result = await createMinecraftCapabilities({ body: harness.bodyWithRemoval }).engageEntity({
        delegationId: `policy-${testCase.label}`,
        targets: testCase.targets,
        onTargetUnavailable: testCase.policy,
      });
      assert.equal(result.status, testCase.status, result.summary);
      assert.equal(result.stopReason, testCase.stopReason, result.summary);
      assert.deepEqual(harness.hits, testCase.hits);
      assert.ok(result.targetResults);
      assert.deepEqual(
        result.targetResults.map((outcome) => [outcome.status, outcome.stopReason]),
        testCase.outcomes.map((outcome) => [...outcome])
      );
      assert.equal(result.targetResults.length, testCase.outcomes.length);
    });
  }
});

test("entity.engage stops the whole sequence on minHealth, abort, timeout and total swing exhaustion", async (t) => {
  const target = (id: number, name: string, x: number) => ({
    id,
    type: "mob",
    name,
    position: { x, y: 64, z: 0.5 },
  });

  await t.test("minHealth", async () => {
    const harness = createSequenceHarness({
      entities: [target(42, "skeleton", 2), target(43, "zombie", 2.2)],
      onHit: (entityId, control) => {
        if (entityId === 42) control.body.setHealth(3);
      },
    });
    const result = await createMinecraftCapabilities({ body: harness.bodyWithRemoval }).engageEntity({
      delegationId: "stop-min-health",
      targets: [{ entityId: 42 }, { entityId: 43 }],
      minHealth: 6,
    });
    assert.equal(result.status, "partial", result.summary);
    assert.equal(result.stopReason, "min_health_reached");
    assert.equal(result.swings, 1);
    assert.equal(result.hitsConfirmed, 1);
    assert.equal(result.targetRemoved, false);
    assert.deepEqual(harness.hits, [42]);
    assert.equal(result.targetResults?.length, 1);
    assert.equal(result.entityId, 42, "entityId is the last attempted target");
  });

  await t.test("abort signal", async () => {
    const controller = new AbortController();
    const harness = createSequenceHarness({
      entities: [target(42, "skeleton", 2), target(43, "zombie", 2.2)],
      onHit: (entityId) => {
        if (entityId === 42) controller.abort();
      },
    });
    const result = await createMinecraftCapabilities({ body: harness.bodyWithRemoval }).engageEntity({
      delegationId: "stop-abort",
      targets: [{ entityId: 42 }, { entityId: 43 }],
      signal: controller.signal,
    });
    assert.equal(result.status, "cancelled", result.summary);
    assert.equal(result.stopReason, "aborted");
    assert.deepEqual(harness.hits, [42]);
    assert.equal(result.targetResults?.length, 1);
    assert.equal(result.entityId, 42, "entityId is the last attempted target");
  });

  await t.test("timeout", async () => {
    let elapsed = 0;
    const harness = createSequenceHarness({
      entities: [target(42, "skeleton", 2), target(43, "zombie", 2.2)],
      onHit: (entityId) => {
        if (entityId === 42) elapsed += 2_000;
      },
    });
    const result = await createMinecraftCapabilities({
      body: harness.bodyWithRemoval,
      now: () => elapsed,
    }).engageEntity({
      delegationId: "stop-timeout",
      targets: [{ entityId: 42 }, { entityId: 43 }],
      maxDurationMs: 1_000,
    });
    assert.equal(result.status, "partial", result.summary);
    assert.equal(result.stopReason, "timeout");
    assert.deepEqual(harness.hits, [42]);
    assert.equal(result.targetResults?.length, 1);
    assert.equal(result.entityId, 42, "entityId is the last attempted target");
  });

  await t.test("total swing budget", async () => {
    const harness = createSequenceHarness({
      entities: [target(42, "skeleton", 2), target(43, "zombie", 2.2), target(44, "spider", 2.4)],
    });
    const result = await createMinecraftCapabilities({ body: harness.bodyWithRemoval }).engageEntity({
      delegationId: "stop-max-swings",
      targets: [{ entityId: 42 }, { entityId: 43 }, { entityId: 44 }],
      maxSwings: 2,
    });
    assert.equal(result.status, "partial", result.summary);
    assert.equal(result.stopReason, "max_swings_reached");
    assert.equal(result.swings, 2);
    assert.equal(result.hitsConfirmed, 2);
    assert.deepEqual(harness.hits, [42, 43]);
    assert.equal(result.targetResults?.length, 2);
    assert.equal(result.entityId, 43, "the un-attempted third target is not reported");
  });
});

test("entity.engage records per-target swing exhaustion without ending the sequence", async () => {
  const harness = createSequenceHarness({
    entities: [
      { id: 42, type: "mob", name: "skeleton", position: { x: 2, y: 64, z: 0.5 } },
      { id: 43, type: "mob", name: "zombie", position: { x: 2.2, y: 64, z: 0.5 } },
    ],
    removeOnHit: false,
    onHit: (entityId, control) => {
      if (entityId === 43) control.remove(43);
    },
  });
  const result = await createMinecraftCapabilities({ body: harness.bodyWithRemoval }).engageEntity({
    delegationId: "per-target-budget",
    targets: [{ entityId: 42, maxSwings: 1 }, { entityId: 43 }],
  });

  assert.equal(result.status, "partial", result.summary);
  assert.equal(result.stopReason, "max_swings_reached");
  assert.equal(result.swings, 2);
  assert.deepEqual(harness.hits, [42, 43]);
  assert.equal(result.targetResults?.length, 2);
  assert.equal(result.targetResults?.[0].status, "partial");
  assert.equal(result.targetResults?.[0].stopReason, "max_swings_reached");
  assert.equal(result.targetResults?.[0].swings, 1);
  assert.equal(result.targetResults?.[0].targetRemoved, false);
  assert.equal(result.targetResults?.[1].status, "completed");
  assert.equal(result.targetResults?.[1].targetRemoved, true);
});

test("entity.engage validates the single-vs-multi request contract", async (t) => {
  const body = createCapabilityBody({});
  const cases: {
    label: string;
    request: MinecraftEngageEntityRequest;
    summary: string;
    entityId: number;
    hasTargetResults: boolean;
  }[] = [
    {
      label: "both entityId and targets",
      request: { delegationId: "v", entityId: 7, targets: [{ entityId: 7 }] },
      summary: "provide either entityId or targets, not both",
      entityId: 7,
      hasTargetResults: true,
    },
    {
      label: "neither entityId nor targets",
      request: { delegationId: "v" },
      summary: "either entityId or targets is required",
      entityId: -1,
      hasTargetResults: false,
    },
    {
      label: "empty targets",
      request: { delegationId: "v", targets: [] },
      summary: "targets must be an array of 1 to 8 target specs",
      entityId: -1,
      hasTargetResults: true,
    },
    {
      label: "more than eight targets",
      request: {
        delegationId: "v",
        targets: Array.from({ length: 9 }, (_, index) => ({ entityId: index })),
      },
      summary: "targets must be an array of 1 to 8 target specs",
      entityId: -1,
      hasTargetResults: true,
    },
    {
      label: "duplicate entityId",
      request: { delegationId: "v", targets: [{ entityId: 42 }, { entityId: 42 }] },
      summary: "targets must not contain duplicate entityId 42",
      entityId: -1,
      hasTargetResults: true,
    },
    {
      label: "top-level expectedName",
      request: {
        delegationId: "v",
        targets: [{ entityId: 42 }],
        expectedName: "skeleton",
      },
      summary:
        "expectedName cannot be combined with targets; set expectedName on each target entry",
      entityId: -1,
      hasTargetResults: true,
    },
    {
      label: "invalid onTargetUnavailable",
      request: {
        delegationId: "v",
        targets: [{ entityId: 42 }],
        onTargetUnavailable: "pause" as never,
      },
      summary: 'onTargetUnavailable must be "stop" or "skip"',
      entityId: -1,
      hasTargetResults: true,
    },
    {
      label: "negative target entityId",
      request: { delegationId: "v", targets: [{ entityId: -1 }] },
      summary: "targets[0].entityId must be a non-negative integer",
      entityId: -1,
      hasTargetResults: true,
    },
    {
      label: "non-integer target entityId",
      request: { delegationId: "v", targets: [{ entityId: 1.5 }] },
      summary: "targets[0].entityId must be a non-negative integer",
      entityId: -1,
      hasTargetResults: true,
    },
    {
      label: "target maxSwings out of range",
      request: { delegationId: "v", targets: [{ entityId: 42, maxSwings: 13 }] },
      summary: "targets[0].maxSwings must be an integer between 1 and 12",
      entityId: -1,
      hasTargetResults: true,
    },
    {
      label: "total maxSwings out of range",
      request: { delegationId: "v", targets: [{ entityId: 42 }], maxSwings: 33 },
      summary: "maxSwings must be an integer between 1 and 32",
      entityId: -1,
      hasTargetResults: true,
    },
    {
      label: "non-boolean off-hand shield option",
      request: {
        delegationId: "v",
        targets: [{ entityId: 42 }],
        useOffHandShield: "true" as never,
      },
      summary: "useOffHandShield must be a boolean",
      entityId: -1,
      hasTargetResults: true,
    },
    {
      label: "single-target invalid onTargetUnavailable",
      request: {
        delegationId: "v",
        entityId: 42,
        onTargetUnavailable: "later" as never,
      },
      summary: 'onTargetUnavailable must be "stop" or "skip"',
      entityId: 42,
      hasTargetResults: false,
    },
  ];

  for (const testCase of cases) {
    await t.test(testCase.label, async () => {
      const result = await createMinecraftCapabilities({ body }).engageEntity(testCase.request);
      assert.equal(result.status, "rejected", result.summary);
      assert.equal(result.stopReason, "invalid_input");
      assert.equal(result.summary, testCase.summary);
      assert.equal(result.entityId, testCase.entityId);
      assert.equal(result.swings, 0);
      assert.equal(result.hitsConfirmed, 0);
      assert.equal(Object.hasOwn(result, "targetResults"), testCase.hasTargetResults);
      if (testCase.hasTargetResults) assert.deepEqual(result.targetResults, []);
      assert.deepEqual(body.calls, []);
    });
  }
});

test("entity.engage negative autonomy: an unlisted closer hostile is never attacked", async () => {
  const harness = createSequenceHarness({
    entities: [
      { id: 42, type: "mob", name: "skeleton", position: { x: 2, y: 64, z: 0.5 } },
      // Closer hostile that is not in the caller's target list.
      { id: 99, type: "hostile", name: "zombie", position: { x: 0.7, y: 64, z: 0.5 } },
      { id: 43, type: "mob", name: "spider", position: { x: 2.2, y: 64, z: 0.5 } },
    ],
  });
  const result = await createMinecraftCapabilities({ body: harness.bodyWithRemoval }).engageEntity({
    delegationId: "negative-autonomy",
    targets: [{ entityId: 42 }, { entityId: 43 }],
  });

  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(harness.hits, [42, 43]);
  assert.equal(harness.body.calls.some((call) => call === "hit:99"), false);
  assert.equal(harness.body.calls.some((call) => call.startsWith("equip:")), false);
  assert.deepEqual(result.targetResults?.map((outcome) => outcome.entityId), [42, 43]);
});

test("entity.engage keeps one shared off-hand guard across target transitions and lowers it once", async () => {
  const harness = createShieldHarness({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [
      { slot: 45, name: "shield", count: 1 },
      { slot: 36, name: "iron_sword", count: 1 },
    ],
    entities: [
      // Out of melee reach, so the authorized approach raises the guard.
      { id: 50, type: "mob", name: "zombie", position: { x: 10, y: 64, z: 0.5 } },
      { id: 42, type: "mob", name: "skeleton", position: { x: 2, y: 64, z: 0.5 } },
    ],
  });
  const navigation = stubNavigation(harness.body, {
    status: "BLOCKED",
    stopReason: "navigation_blocked",
  });
  const result = await createMinecraftCapabilities({
    body: harness.bodyWithShield,
    navigation,
  }).engageEntity({
    delegationId: "shared-guard",
    targets: [{ entityId: 50, expectedName: "zombie" }, { entityId: 42, expectedName: "skeleton" }],
    tool: { item: "iron_sword", inventorySlot: 36 },
    useOffHandShield: true,
    maxDurationMs: 8_000,
  });

  assert.equal(result.status, "partial", result.summary);
  assert.equal(result.stopReason, "navigation_blocked");
  assert.deepEqual(harness.hits, [42]);
  assert.deepEqual(
    harness.hitBlocking,
    [true],
    "the guard raised for the first target is still up when the second target is struck"
  );
  assert.equal(harness.raises(), 1, "the shared guard is raised once across the transition");
  assert.equal(harness.lowers(), 1, "the shared guard is lowered once on exit");
  assert.equal(harness.blocking(), false);
  assert.equal(result.shieldRaises, 1);
  assert.equal(
    result.actions.filter(({ actionType }) => actionType === "shield_guard").length,
    2,
    "one raise and one exit lower"
  );
  assert.equal(result.targetResults?.[0].stopReason, "navigation_blocked");
  assert.equal(result.targetResults?.[1].status, "completed");
});

test("entity.engage restores a caller-raised off-hand guard after a multi-target sequence", async (t) => {
  const transport = createActionTransport({
    items: [
      { name: "iron_sword", slot: 36, count: 1 },
      { name: "shield", slot: 45, count: 1, durabilityUsed: 4 },
    ],
    blocks: OPEN_AIR,
    entities: [
      { id: 42, type: "hostile", name: "skeleton", isValid: true, position: { x: 2, y: 64, z: 0.5 } },
      { id: 43, type: "hostile", name: "zombie", isValid: true, position: { x: 2.2, y: 64, z: 0.5 } },
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  bot.setQuickBarSlot(0);
  const raised = await adapter.actions.shieldGuard({ state: "raise", hand: "off-hand" });
  assert.equal(raised.status, "completed", raised.summary);
  assert.equal(adapter.actions.blocking, true);

  const attack = bot.attack.bind(bot);
  bot.attack = (entity) => {
    bot.emit("entityHurt", entity, bot.entity);
    delete bot.entities[entity.id];
    attack(entity);
  };

  const result = await createMinecraftCapabilities({ body: adapter }).engageEntity({
    delegationId: "restore-guard",
    targets: [
      { entityId: 42, expectedName: "skeleton" },
      { entityId: 43, expectedName: "zombie" },
    ],
    tool: { item: "iron_sword", inventorySlot: 36 },
    useOffHandShield: true,
    maxSwings: 4,
  });

  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.targetRemoved, true);
  assert.equal(adapter.actions.blocking, true, "the caller-raised guard is restored on exit");
  assert.ok(result.shieldRaises !== undefined && result.shieldRaises >= 1);
  assert.equal(methods(bot).includes("deactivateItem"), true);
});

const ENGAGE_ENVIRONMENT = {
  worldIdentity: "world",
  worldGeneration: "gen-1",
  dimension: "overworld",
  sourceEpoch: 3,
  environmentRevision: "env-3",
  ownerId: "owner-1",
};

function engageTemplateFor(
  capabilities: ReturnType<typeof createMinecraftCapabilities>
) {
  const template = createMinecraftBaseTemplates({
    actions: {} as never,
    capabilities: () => capabilities,
    environment: () => ENGAGE_ENVIRONMENT,
  }).find((entry) => entry.bindingKey === "minecraft-mineflayer/base/engage_entity");
  assert.ok(template);
  return template;
}

test("entity.engage base template runs ordered targets with minecraft:entity ids and omits null targetResult optionals", async () => {
  const harness = createSequenceHarness({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "iron_sword", count: 1 }],
    entities: [
      { id: 42, type: "mob", name: "skeleton", position: { x: 2, y: 64, z: 0.5 } },
      { id: 43, type: "mob", name: "zombie", position: { x: 2.2, y: 64, z: 0.5 } },
      { id: 44, type: "mob", name: "spider", position: { x: 2.4, y: 64, z: 0.5 } },
    ],
  });
  const template = engageTemplateFor(
    createMinecraftCapabilities({ body: harness.bodyWithRemoval })
  );

  const outcome = await template.invoke({
    operationId: "template-sequence",
    inputs: {
      targets: [
        { entityId: "minecraft:entity:43", expectedName: "zombie", maxSwings: 2 },
        { entityId: "minecraft:entity:42" },
        { entityId: "minecraft:entity:44" },
      ],
      onTargetUnavailable: "skip",
      tool: { item: "iron_sword", inventorySlot: 36 },
    },
    reservedEffects: [],
  });

  assert.equal(outcome.receipt.status, "completed");
  assert.deepEqual(harness.hits, [43, 42, 44], "the base template keeps the caller's order");
  const output = outcome.output as Record<string, unknown>;

  const contract = readContractDefinition(
    await readJson("assets/contracts/minecraft-java-1.20.1/engage-entity.output.contract.json"),
    { id: "ludens.minecraft.java.contract.entity.engage.output", version: "1" }
  );
  validateDataValue(contract.output, output, "output");

  const targetResults = output.targetResults as Array<Record<string, unknown>>;
  assert.equal(targetResults.length, 3);
  assert.deepEqual(
    targetResults.map((entry) => entry.entityId),
    [43, 42, 44]
  );
  assert.equal(targetResults[0]?.expectedName, "zombie");
  assert.equal(Object.hasOwn(targetResults[1]!, "expectedName"), false);
  for (const entry of targetResults) {
    assert.equal(entry.status, "completed");
    assert.equal(entry.targetRemoved, true);
    assert.equal(entry.swings, 1);
    assert.equal(entry.hitsConfirmed, 1);
    assert.equal(Object.hasOwn(entry, "stopReason"), false, "completed targets omit a null stopReason");
    assert.equal(Object.hasOwn(entry, "finalDistance"), false, "removed targets omit a null finalDistance");
  }
});

test("entity.engage base template applies onTargetUnavailable and reports per-target stop reasons", async () => {
  const harness = createSequenceHarness({
    entities: [{ id: 42, type: "mob", name: "skeleton", position: { x: 2, y: 64, z: 0.5 } }],
  });
  const template = engageTemplateFor(
    createMinecraftCapabilities({ body: harness.bodyWithRemoval })
  );

  const outcome = await template.invoke({
    operationId: "template-skip",
    inputs: {
      targets: [
        { entityId: "minecraft:entity:99" },
        { entityId: "minecraft:entity:42" },
      ],
      onTargetUnavailable: "skip",
    },
    reservedEffects: [],
  });

  assert.equal(outcome.receipt.status, "partial");
  assert.deepEqual(harness.hits, [42]);
  const targetResults = (outcome.output as Record<string, unknown>)
    .targetResults as Array<Record<string, unknown>>;
  assert.deepEqual(
    targetResults.map((entry) => [entry.entityId, entry.status, entry.stopReason]),
    [
      [99, "blocked", "target_not_observed"],
      [42, "completed", undefined],
    ]
  );
  const [skipped, completed] = targetResults;
  assert.equal(Object.hasOwn(skipped!, "expectedName"), false);
  assert.equal(Object.hasOwn(skipped!, "finalDistance"), false);
  assert.equal(Object.hasOwn(completed!, "stopReason"), false);
});

test("entity.engage base template rejects invalid multi-target inputs fail-closed", async (t) => {
  const template = engageTemplateFor(createMinecraftCapabilities({ body: createCapabilityBody({}) }));
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly inputs: Record<string, unknown>;
    readonly message: RegExp;
  }> = [
    {
      label: "both entityId and targets",
      inputs: { entityId: 7, targets: [{ entityId: 7 }] },
      message: /inputs: provide either entityId or targets, not both/,
    },
    {
      label: "neither entityId nor targets",
      inputs: {},
      message: /inputs: either entityId or targets is required/,
    },
    {
      label: "top-level expectedName with targets",
      inputs: { targets: [{ entityId: 42 }], expectedName: "skeleton" },
      message: /inputs\.expectedName: expectedName cannot be combined with targets/,
    },
    {
      label: "empty targets",
      inputs: { targets: [] },
      message: /inputs\.targets: must contain between 1 and 8 entries/,
    },
    {
      label: "more than eight targets",
      inputs: { targets: Array.from({ length: 9 }, (_, index) => ({ entityId: index })) },
      message: /inputs\.targets: must contain between 1 and 8 entries/,
    },
    {
      label: "duplicate target entityId",
      inputs: { targets: [{ entityId: 42 }, { entityId: "minecraft:entity:42" }] },
      message: /inputs\.targets: duplicate entityId 42/,
    },
    {
      label: "invalid target entityId",
      inputs: { targets: [{ entityId: "minecraft:entity:not-an-id" }] },
      message: /inputs\.targets\[0\]\.entityId: must be an entity id/,
    },
    {
      label: "target maxSwings out of range",
      inputs: { targets: [{ entityId: 42, maxSwings: 13 }] },
      message: /inputs\.targets\[0\]\.maxSwings: must be an integer between 1 and 12/,
    },
    {
      label: "single-target maxSwings above the unified bound",
      inputs: { entityId: 42, maxSwings: 33 },
      message: /inputs\.maxSwings: must be an integer between 1 and 32/,
    },
    {
      label: "multi-target total maxSwings above the multi bound",
      inputs: { targets: [{ entityId: 42 }], maxSwings: 33 },
      message: /inputs\.maxSwings: must be an integer between 1 and 32/,
    },
    {
      label: "single-target duration above the unified bound",
      inputs: { entityId: 42, maxDurationMs: 30_001 },
      message: /inputs\.maxDurationMs: must be an integer between 1000 and 30000/,
    },
    {
      label: "multi-target duration above the multi bound",
      inputs: { targets: [{ entityId: 42 }], maxDurationMs: 30_001 },
      message: /inputs\.maxDurationMs: must be an integer between 1000 and 30000/,
    },
    {
      label: "invalid onTargetUnavailable",
      inputs: { targets: [{ entityId: 42 }], onTargetUnavailable: "pause" },
      message: /inputs\.onTargetUnavailable: must be one of stop, skip/,
    },
  ];

  for (const testCase of cases) {
    await t.test(testCase.label, async () => {
      await assert.rejects(
        template.invoke({
          operationId: `template-reject-${testCase.label}`,
          inputs: testCase.inputs,
          reservedEffects: [],
        }),
        testCase.message
      );
      assert.equal(template.validateInputs?.(testCase.inputs)?.ok, false);
    });
  }
});
