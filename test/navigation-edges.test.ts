import assert from "node:assert/strict";
import test from "node:test";

import type { MinecraftActionResult, MinecraftWalkContinuationRequest } from "../src/actions/types.ts";
import { createMinecraftNavigation } from "../src/navigation/index.ts";
import type {
  MinecraftNavigationBudget,
  MinecraftNavigationSpatialPort,
  MinecraftNavigationVec3,
} from "../src/navigation/index.ts";
import type {
  MinecraftRouteFrontierRequest,
  MinecraftRouteFrontierResult,
  MinecraftRouteSearchRequest,
  MinecraftRouteSearchResult,
  MinecraftRouteTransition,
  MinecraftRouteTransitionRequest,
  MinecraftRouteTransitionVerdict,
} from "../src/spatial/navigation-types.ts";
import {
  ADAPTER_OWNER_ID,
  ADAPTER_WORLD_IDENTITY,
  createSpatialHarness,
  EPOCH,
  GENERATION,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";
import { blockStateObservation, NAVIGATION_NOW } from "./fixtures/navigation-fixtures.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";
import { block, createActionAdapter, createActionTransport, startActionAdapter } from "./fixtures/action-owner.ts";

const DIG_AUTHORIZATION_HINT =
  'editAuthorization not supplied (pass editAuthorization: { dig: true, maxEdits: 4, tool: { item: "<pickaxe>" } } to authorize clearing blocking cells)';
const BRIDGE_AUTHORIZATION_HINT =
  'editAuthorization not supplied (pass editAuthorization: { place: true, bridgeItems: ["cobblestone"], maxEdits: 4 } to authorize bridging gaps)';

const eastStep = (x: number, y: number) => y === (x === 1 ? 64 : 63);

function transition(
  kind: "walk" | "step" | "drop" | "jump" | "ladder",
  from: MinecraftNavigationVec3,
  to: MinecraftNavigationVec3
): MinecraftRouteTransition {
  return Object.freeze({ kind, from, to, cost: 1, hazards: Object.freeze([]) });
}

function walkRoute(
  feet: MinecraftNavigationVec3,
  cells: number,
  target = feet
): MinecraftRouteSearchResult {
  const transitions: MinecraftRouteTransition[] = [];
  const points: MinecraftNavigationVec3[] = [{ ...feet }];
  for (let index = 1; index <= cells; index += 1) {
    const from = { x: feet.x + index - 1, y: feet.y, z: feet.z };
    const to = { x: feet.x + index, y: feet.y, z: feet.z };
    transitions.push(transition("walk", from, to));
    points.push(to);
  }
  return Object.freeze({
    status: "FOUND",
    assurance: "geometry_only",
    evidenceMode: "current",
    executable: false,
    needsRevalidation: true,
    from: { ...feet },
    target: { ...target },
    arrival: { kind: "near" as const, radius: 0.75 },
    goalMetric: "3d",
    points: Object.freeze(points),
    transitions: Object.freeze(transitions),
    cost: cells,
    boundaries: Object.freeze([]),
    prefix: null,
    corridorLimited: false,
    unavailableSections: Object.freeze([]),
    reason: "found",
    budget: null,
    evaluatedAt: NAVIGATION_NOW,
    stats: Object.freeze({
      nodesReached: cells,
      nodesExpanded: cells,
      edgesEvaluated: cells,
      surfaceReads: cells,
      sectionsRead: 1,
      staleReads: 0,
      corridorSkipped: 0,
      boundariesTruncated: false,
      durationMs: 0,
      yieldCount: 0,
      maxSyncSliceMs: 0,
    }),
    preparation: null,
    searches: 1,
  });
}

function searchStatus(
  status: MinecraftRouteSearchResult["status"],
  reason = status
): MinecraftRouteSearchResult {
  return Object.freeze({
    ...walkRoute({ x: 0.5, y: 64, z: 0.5 }, 0),
    status,
    reason,
  });
}

function prefixRoute(
  feet: MinecraftNavigationVec3,
  cells: number,
  target: MinecraftNavigationVec3
): MinecraftRouteSearchResult {
  const route = walkRoute(feet, cells, target);
  return Object.freeze({
    ...route,
    status: "INSUFFICIENT_EVIDENCE",
    reason: "bounded prefix",
    prefix: Object.freeze({
      endpoint: route.transitions.at(-1)?.to ?? feet,
      points: route.points,
      transitions: route.transitions,
      distanceToTarget: Math.hypot(
        target.x - feet.x,
        target.z - feet.z
      ),
      atTarget: false,
      atStart: true,
    }),
  });
}

function routeFrom(
  feet: MinecraftNavigationVec3,
  transitions: readonly MinecraftRouteTransition[],
  target: MinecraftNavigationVec3
): MinecraftRouteSearchResult {
  return Object.freeze({
    ...walkRoute(feet, 0, target),
    transitions: Object.freeze([...transitions]),
    points: Object.freeze([feet, ...transitions.map((entry) => entry.to)]),
    cost: transitions.reduce((sum, entry) => sum + entry.cost, 0),
  });
}

function perpendicularPair(
  feet: MinecraftNavigationVec3,
  first: { readonly x: number; readonly z: number },
  second: { readonly x: number; readonly z: number },
  target: MinecraftNavigationVec3
): MinecraftRouteSearchResult {
  const firstTo = Object.freeze({
    x: feet.x + first.x,
    y: feet.y,
    z: feet.z + first.z,
  });
  const secondTo = Object.freeze({
    x: firstTo.x + second.x,
    y: feet.y,
    z: firstTo.z + second.z,
  });
  return routeFrom(
    feet,
    [
      transition("walk", feet, firstTo),
      transition("walk", firstTo, secondTo),
    ],
    target
  );
}

function openVerdict(
  status: MinecraftRouteTransitionVerdict["status"] = "OPEN"
): MinecraftRouteTransitionVerdict {
  return Object.freeze({
    status,
    assurance: "geometry_only",
    executable: false,
    kind: "walk",
    from: { x: 0.5, y: 64, z: 0.5 },
    to: { x: 1.5, y: 64, z: 0.5 },
    reasons: Object.freeze(
      status === "OPEN"
        ? []
        : [
            Object.freeze({
              kind: status.toLowerCase(),
              detail: "scripted",
              cells: Object.freeze([]),
            }),
          ]
    ),
    hazards: Object.freeze([]),
    dependencies: Object.freeze([]),
    validUntil: NAVIGATION_NOW,
    evaluatedAt: NAVIGATION_NOW,
    preparation: null,
  });
}

function diagnostics(
  overrides: Partial<{
    initialized: boolean;
    closed: boolean;
    sourceEpoch: number;
    sessionId: string;
    backendWorldId: string;
    adapterWorldIdentity: string;
    worldGeneration: string;
  }> = {}
) {
  return Object.freeze({
    initialized: true,
    closed: false,
    sourceEpoch: EPOCH,
    sessionId: "scripted-session",
    backendWorldId: "scripted-backend",
    adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
    adapterOwnerId: null,
    worldGeneration: "gen-1",
    pendingChanges: false,
    lastCheckpointId: null,
    changeSubscriptions: 0,
    changeBatchesDelivered: 0,
    changeBatchesDropped: 0,
    changeDeliveryErrors: 0,
    ingestionRejections: 0,
    ...overrides,
  });
}

interface ScriptedSpatial extends MinecraftNavigationSpatialPort {
  readonly calls: {
    search: number;
    verify: number;
    probe: number;
    ingest: number;
    stance: number;
  };
  setSearch(handler: (request: MinecraftRouteSearchRequest) => MinecraftRouteSearchResult): void;
  setVerify(handler: (request: MinecraftRouteTransitionRequest) => MinecraftRouteTransitionVerdict): void;
  setProbe(handler: (request: MinecraftRouteFrontierRequest) => Promise<MinecraftRouteFrontierResult>): void;
  setDiagnostics(handler: () => ReturnType<typeof diagnostics>): void;
  setIngest(handler: (snapshot: Parameters<MinecraftNavigationSpatialPort["ingestSnapshot"]>[0]) => Promise<Awaited<ReturnType<MinecraftNavigationSpatialPort["ingestSnapshot"]>>> | Awaited<ReturnType<MinecraftNavigationSpatialPort["ingestSnapshot"]>>): void;
}

function createScriptedSpatial(): ScriptedSpatial {
  const calls = { search: 0, verify: 0, probe: 0, ingest: 0, stance: 0 };
  let searchHandler = (request: MinecraftRouteSearchRequest) => {
    const distance = Math.abs(request.target.x - request.body.feet.x);
    const cells = Math.max(1, Math.min(8, Math.round(distance)));
    return walkRoute(request.body.feet, cells, request.target);
  };
  let verifyHandler = (_request: MinecraftRouteTransitionRequest) => openVerdict();
  let probeHandler = async (_request: MinecraftRouteFrontierRequest): Promise<MinecraftRouteFrontierResult> => Object.freeze({
    frontier: null,
    scan: Object.freeze({
      columns: 0,
      cells: 0,
      knownBlocked: 0,
      unknown: 0,
      stale: 0,
      unsupported: 0,
      notResident: 0,
    }),
    truncated: false,
    reason: "none",
    preparation: null,
  });
  let diagnosticsHandler = () => diagnostics();
  let ingestHandler: (
    snapshot: Parameters<MinecraftNavigationSpatialPort["ingestSnapshot"]>[0]
  ) =>
    | Promise<Awaited<ReturnType<MinecraftNavigationSpatialPort["ingestSnapshot"]>>>
    | Awaited<ReturnType<MinecraftNavigationSpatialPort["ingestSnapshot"]>> = () =>
    Object.freeze({
      accepted: 1,
      superseded: 0,
      attempted: 1,
      rejected: 0,
      rejections: Object.freeze([]),
      changedSections: 0,
      changedCells: 1,
      gaps: 0,
      ok: true,
    });
  return {
    calls,
    setSearch(handler) {
      searchHandler = handler;
    },
    setVerify(handler) {
      verifyHandler = handler;
    },
    setProbe(handler) {
      probeHandler = handler;
    },
    setDiagnostics(handler) {
      diagnosticsHandler = handler;
    },
    setIngest(handler) {
      ingestHandler = handler;
    },
    async searchRouteCandidate(request) {
      calls.search += 1;
      return searchHandler(request);
    },
    async verifyRouteTransition(request) {
      calls.verify += 1;
      return verifyHandler(request);
    },
    async probeRouteFrontier(request) {
      calls.probe += 1;
      return probeHandler(request);
    },
    recordMeasuredStance() {
      calls.stance += 1;
      return Object.freeze({ recorded: true, reason: null });
    },
    readDiagnostics: () => diagnosticsHandler(),
    async ingestSnapshot(snapshot) {
      calls.ingest += 1;
      return ingestHandler(snapshot);
    },
  };
}

function receipt(
  status: MinecraftActionResult["status"],
  stopReason: string | null = null,
  actionType: MinecraftActionResult["actionType"] = "move_step",
  waypointProgress?: { readonly reached: number; readonly total: number }
): MinecraftActionResult {
  return Object.freeze({
    actionId: `scripted-${Math.random().toString(36).slice(2)}`,
    actionType,
    status,
    ...(waypointProgress === undefined ? {} : { waypointProgress }),
    acceptedAt: NAVIGATION_NOW,
    startedAt: NAVIGATION_NOW,
    returnedAt: NAVIGATION_NOW,
    sourceEpoch: EPOCH,
    environmentRevision: "fixture-env:overworld",
    worldIdentity: ADAPTER_WORLD_IDENTITY,
    worldGeneration: GENERATION,
    ownerId: ADAPTER_OWNER_ID,
    dimension: "overworld",
    target: null,
    inputs: {},
    sdkOutcome: "returned",
    observedOutcome: status === "completed" ? "confirmed" : "unknown",
    stopReason,
    expectedEffects: [],
    observedEffects: [],
    effectsKnown: status !== "unknown",
    attribution: status === "completed" ? "exact_target_effect" : "unknown",
    beforeCaptureId: null,
    afterCaptureId: null,
    sourceEventIds: [],
    eventSequences: [],
    evidenceRefs: [],
    resourceChanges: [],
    controlState: null,
    diagnostics: [],
    summary: status,
  });
}

function navigationFor(
  body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } }),
  spatial: ScriptedSpatial = createScriptedSpatial(),
  now = () => NAVIGATION_NOW
) {
  return createMinecraftNavigation({ body, spatial, now });
}

/**
 * A body whose measured step differs from the plan through the fixture seam.
 * It moves along +x, so it is only used by the eastward scenarios below.
 */
function bodyWithScriptedStep(
  start: MinecraftNavigationVec3,
  step: (
    dispatch: number,
    requestedDistance: number
  ) => { readonly distance: number; readonly zOffset: number }
): ReturnType<typeof createFakeBody> {
  let body: ReturnType<typeof createFakeBody>;
  let dispatches = 0;
  body = createFakeBody({
    position: start,
    move: async (request) => {
      dispatches += 1;
      const position = body.position;
      const planned = step(dispatches, request.distance);
      body.setPosition({
        x: position.x + planned.distance,
        y: position.y,
        z: position.z + planned.zOffset,
      });
      return receipt("completed");
    },
  });
  return body;
}

type CapturedSnapshotOptions = NonNullable<Parameters<ReturnType<typeof createFakeBody>["captureSnapshot"]>[0]>;

/** A body wrapper that records the explicit sample cells each capture asks for. */
function bodyRecordingSamples(base: ReturnType<typeof createFakeBody>): {
  readonly body: ReturnType<typeof createFakeBody>;
  readonly sampled: (readonly MinecraftNavigationVec3[] | undefined)[];
  readonly optionsSeen: (CapturedSnapshotOptions | undefined)[];
} {
  const sampled: (readonly MinecraftNavigationVec3[] | undefined)[] = [];
  const optionsSeen: (CapturedSnapshotOptions | undefined)[] = [];
  const body = {
    ...base,
    captureSnapshot: (options?: CapturedSnapshotOptions) => {
      sampled.push(options?.sampleCells);
      optionsSeen.push(options);
      return base.captureSnapshot(options);
    },
  };
  return { body, sampled, optionsSeen };
}

function bodyWithScriptedWalk(
  start: MinecraftNavigationVec3,
  step: (
    dispatch: number,
    waypoints: readonly MinecraftNavigationVec3[]
  ) => {
    readonly position: MinecraftNavigationVec3;
    readonly reached: number;
    readonly status?: MinecraftActionResult["status"];
    readonly stopReason?: string | null;
  }
): ReturnType<typeof createFakeBody> {
  let body: ReturnType<typeof createFakeBody>;
  let dispatches = 0;
  body = createFakeBody({
    position: start,
    walk: async (request) => {
      dispatches += 1;
      const planned = step(dispatches, request.waypoints);
      body.setPosition(planned.position);
      return receipt(
        planned.status ?? "completed",
        planned.stopReason ?? null,
        "walk_waypoints",
        {
          reached: planned.reached,
          total: request.waypoints.length,
        }
      );
    },
  });
  return body;
}

/** A scripted spatial seam returning the remaining +x distance in whole cells. */
function scriptedLongRoute(): ScriptedSpatial {
  const spatial = createScriptedSpatial();
  spatial.setSearch((request) =>
    walkRoute(
      request.body.feet,
      Math.round(request.target.x - request.body.feet.x),
      request.target
    )
  );
  return spatial;
}

test("travel request validation returns structured failures", async () => {
  const cases: readonly [string, Record<string, unknown>][] = [
    ["empty delegation id", { delegationId: "" }],
    ["missing target", { delegationId: "d" }],
    [
      "bad target kind",
      {
        delegationId: "d",
        target: { kind: "somewhere", position: { x: 1, y: 64, z: 1 } },
      },
    ],
    [
      "non-finite position",
      {
        delegationId: "d",
        target: { kind: "feet", position: { x: Number.NaN, y: 64, z: 1 } },
      },
    ],
    [
      "non-integer cell",
      {
        delegationId: "d",
        target: { kind: "cell", position: { x: 1.5, y: 64, z: 1 } },
      },
    ],
    [
      "empty expected block",
      {
        delegationId: "d",
        target: { kind: "reach-block", position: { x: 1, y: 64, z: 1 }, expectedBlock: "" },
      },
    ],
    [
      "near without radius",
      {
        delegationId: "d",
        target: { kind: "feet", position: { x: 1, y: 64, z: 1 } },
        arrival: { kind: "near" },
      },
    ],
    [
      "negative near radius",
      {
        delegationId: "d",
        target: { kind: "feet", position: { x: 1, y: 64, z: 1 } },
        arrival: { kind: "near", radius: -1 },
      },
    ],
    [
      "bad arrival kind",
      {
        delegationId: "d",
        target: { kind: "feet", position: { x: 1, y: 64, z: 1 } },
        arrival: { kind: "circle" },
      },
    ],
    [
      "reach target with exact arrival",
      {
        delegationId: "d",
        target: { kind: "reach-block", position: { x: 1, y: 64, z: 1 } },
        arrival: { kind: "exact" },
      },
    ],
    [
      "feet target with reach arrival",
      {
        delegationId: "d",
        target: { kind: "feet", position: { x: 1, y: 64, z: 1 } },
        arrival: { kind: "reach-block" },
      },
    ],
    [
      "empty modes",
      {
        delegationId: "d",
        target: { kind: "feet", position: { x: 1, y: 64, z: 1 } },
        allowedModes: [],
      },
    ],
    [
      "unsupported mode",
      {
        delegationId: "d",
        target: { kind: "feet", position: { x: 1, y: 64, z: 1 } },
        allowedModes: ["swim"],
      },
    ],
    [
      "dig authorization",
      {
        delegationId: "d",
        target: { kind: "feet", position: { x: 1, y: 64, z: 1 } },
        editAuthorization: { dig: true },
      },
    ],
    [
      "invalid budget",
      {
        delegationId: "d",
        target: { kind: "feet", position: { x: 1, y: 64, z: 1 } },
        budget: { maxSegments: 0 },
      },
    ],
  ];
  const spatial = createScriptedSpatial();
  const navigation = navigationFor(undefined, spatial);
  for (const [label, request] of cases) {
    const result = await navigation.travelTo(request as never);
    assert.equal(result.status, "FAILED", label);
    assert.ok(
      result.stopReason === "invalid_request" ||
        result.stopReason.startsWith("invalid_budget"),
      `${label}: ${result.stopReason}`
    );
    assert.equal(result.segments.length, 0, label);
  }
  assert.equal(spatial.calls.search, 0);
});

test("explore request validation returns structured failures", async () => {
  const cases: readonly [string, Record<string, unknown>][] = [
    ["empty delegation id", { delegationId: "" }],
    ["missing direction", { delegationId: "d", distance: 4, maxLateral: 1 }],
    ["bad direction", { delegationId: "d", direction: "UP", distance: 4, maxLateral: 1 }],
    ["zero distance", { delegationId: "d", direction: "E", distance: 0, maxLateral: 1 }],
    ["negative lateral", { delegationId: "d", direction: "E", distance: 4, maxLateral: -1 }],
    [
      "bad until-visible target",
      {
        delegationId: "d",
        direction: "E",
        distance: 4,
        maxLateral: 1,
        stop: { kind: "until-visible", target: "" },
      },
    ],
    [
      "bad stop kind",
      {
        delegationId: "d",
        direction: "E",
        distance: 4,
        maxLateral: 1,
        stop: { kind: "forever" },
      },
    ],
    [
      "bad frontier policy",
      {
        delegationId: "d",
        direction: "E",
        distance: 4,
        maxLateral: 1,
        unknownFrontierPolicy: "explore",
      },
    ],
    [
      "place authorization",
      {
        delegationId: "d",
        direction: "E",
        distance: 4,
        maxLateral: 1,
        editAuthorization: { place: true },
      },
    ],
    [
      "invalid budget",
      {
        delegationId: "d",
        direction: "E",
        distance: 4,
        maxLateral: 1,
        budget: { maxActions: 0 },
      },
    ],
  ];
  const spatial = createScriptedSpatial();
  const navigation = navigationFor(undefined, spatial);
  for (const [label, request] of cases) {
    const result = await navigation.exploreToward(request as never);
    assert.equal(result.status, "FAILED", label);
    assert.ok(
      result.stopReason === "invalid_request" ||
        result.stopReason.startsWith("invalid_budget"),
      `${label}: ${result.stopReason}`
    );
  }
  assert.equal(spatial.calls.search, 0);
});

test("an unavailable or mismatched spatial owner is reported, not bypassed", async () => {
  const cases = [
    ["not initialized", { initialized: false }],
    ["closed", { closed: true }],
    ["world mismatch", { adapterWorldIdentity: "other-world" }],
    ["epoch mismatch", { sourceEpoch: EPOCH + 1 }],
  ] as const;
  for (const [label, overrides] of cases) {
    const spatial = createScriptedSpatial();
    spatial.setDiagnostics(() => diagnostics(overrides));
    const navigation = navigationFor(undefined, spatial);
    const result = await navigation.travelTo({
      delegationId: "d",
      target: { kind: "feet", position: { x: 2.5, y: 64, z: 0.5 } },
    });
    assert.equal(result.status, "UNAVAILABLE", label);
    assert.equal(spatial.calls.search, 0, label);
  }
  const unknownDimension = navigationFor(
    createFakeBody({ identity: { dimension: "unknown" } }),
    createScriptedSpatial()
  );
  const result = await unknownDimension.travelTo({
    delegationId: "d",
    target: { kind: "feet", position: { x: 2.5, y: 64, z: 0.5 } },
  });
  assert.equal(result.status, "UNAVAILABLE");
});

test("search terminal states map to explicit travel statuses", async () => {
  const expectations: readonly [
    MinecraftRouteSearchResult["status"],
    string
  ][] = [
    ["INSUFFICIENT_EVIDENCE", "INSUFFICIENT_EVIDENCE"],
    ["NO_PATH_IN_MEMORY", "NO_PATH"],
    ["UNSUPPORTED", "BLOCKED"],
    ["INVALIDATED", "BUDGET_EXHAUSTED"],
    ["BUDGET_EXHAUSTED", "BUDGET_EXHAUSTED"],
    ["CANCELLED", "CANCELLED"],
  ];
  for (const [status, expected] of expectations) {
    const spatial = createScriptedSpatial();
    spatial.setSearch(() => searchStatus(status));
    const navigation = navigationFor(undefined, spatial);
    const result = await navigation.travelTo({
      delegationId: "d",
      target: { kind: "feet", position: { x: 2.5, y: 64, z: 0.5 } },
    });
    assert.equal(result.status, expected, status);
  }
});

test("centering after a blocked search preserves the elevated walking surface beside a lower floor", async (t) => {
  for (const [block, height, blockedHeights] of [
    ["chest", 67.875, [67, 67.875]],
    ["farmland", 67.9375, [67]],
  ] as const) {
    await t.test(block, async () => {
      const start = { x: 74.24, y: height, z: -236.47 };
      const target = { kind: "feet", position: { x: 76.5, y: height, z: -236.5 } } as const;
      const body = createFakeBody({ position: start, grounded: true, ignoreSampleCells: true });
      const spatial = createScriptedSpatial();
      spatial.setSearch(({ body: { feet }, target }) => feet.x === start.x ? {
        ...walkRoute(feet, 0, target), status: "BUDGET_EXHAUSTED", budget: "time", reason: "search time slice exhausted",
        boundaries: blockedHeights.map(y => ({
          from: feet, to: { x: 75.24, y, z: -236.47 }, status: "BLOCKED", reason: `collision with ${block}`,
        })),
      } : walkRoute(feet, 2, target));
      spatial.setVerify(({ from, to }) => openVerdict(
        Math.floor(to.x) === 75 && (to.y !== height || from.x === start.x) ? "BLOCKED" : "OPEN"
      ));
      const result = await navigationFor(body, spatial).travelTo({
        delegationId: block, target, arrival: { kind: "exact" }, allowedModes: ["walk", "drop"],
      });
      assert.equal(result.status, "ARRIVED", result.summary);
      assert.deepEqual(result.segments[0]?.measuredTo, { x: 74.5, y: height, z: -236.5 });
      assert.deepEqual(result.lastPosition, target.position);
    });
  }
});

test("blocked travel distinguishes the block cell from the fractional height of the attempted step", async (t) => {
  for (const status of ["NO_PATH_IN_MEMORY", "BUDGET_EXHAUSTED"] as const) {
    await t.test(status, async () => {
      const spatial = createScriptedSpatial();
      const start = { x: 74.5, y: 67.875, z: -236.5 };
      const target = { kind: "feet", position: { x: 77.5, y: 67, z: -236.5 } } as const;
      spatial.setSearch(request => ({
        ...walkRoute(request.body.feet, 0, request.target), status, budget: status === "BUDGET_EXHAUSTED" ? "edges" : null,
        reason: "collision with chest at (75,67,-237)",
        boundaries: [{ from: start, to: { x: 75.5, y: 67.875, z: -236.5 },
          status: "BLOCKED", reason: "collision with chest at (75,67,-237)" }],
      }));
      const body = createFakeBody({ position: start, grounded: true, solid: (_x, y) => y === 66 });
      const result = await navigationFor(body, spatial).travelTo({ delegationId: status, target, arrival: { kind: "exact" } });
      assert.match(result.summary, /collision with chest at \(75,67,-237\)/);
      assert.match(result.summary, /\(74,67\.875,-237\)->\(75,67\.875,-237\)/);
    });
  }
});

test("short travel reports only observed doorway identities and open states at a solid obstruction", async (t) => {
  for (const row of [
    { label: "nearest visible open gate at a search limit", block: "oak_fence_gate", open: "true", budget: true,
      expected: "nearbyDoorway=oak_fence_gate@(2,64,3) [open]" },
    { label: "closed door at twenty blocks", block: "birch_door", open: "false", distance: 20,
      expected: "nearbyDoorway=birch_door@(2,64,3) [closed]" },
    { label: "cell twenty blocks west", block: "birch_door", open: "false", cellX: -20,
      expected: "nearbyDoorway=birch_door@(2,64,3) [closed]" },
    { label: "door with unknown state", block: "iron_door", expected: "nearbyDoorway=iron_door@(2,64,3) [unknown]" },
    { label: "collision at an open door panel", block: "oak_door", open: "true",
      reason: "collision with oak_door at (2,64,3)", expected: "nearbyDoorway=oak_door@(2,64,3) [open]" },
    { label: "collision-only sample", hidden: true, block: "oak_door", expected: null, digHint: true },
    { label: "outside the local window", block: "oak_door", z: 80, expected: null, digHint: true },
    { label: "beyond twenty blocks", block: "oak_door", distance: 20.1, expected: null },
    { label: "hazard stop", block: "oak_door", reason: "route enters fire hazard at (1,64,0)", expected: null },
  ]) {
    await t.test(row.label, async () => {
      const spatial = createScriptedSpatial();
      spatial.setSearch(({ body, target }) => ({
        ...walkRoute(body.feet, 0, target), status: row.budget ? "BUDGET_EXHAUSTED" : "NO_PATH_IN_MEMORY",
        budget: row.budget ? "edges" : null, reason: row.budget ? "edges" : "blocked",
        boundaries: [{ from: body.feet, to: { x: 1.5, y: 64, z: 0.5 }, status: "BLOCKED",
          reason: row.reason ?? "collision with cobblestone" }],
      }));
      const fake = createFakeBody();
      const door = blockStateObservation({ x: 2, y: 64, z: row.z ?? 3 }, row.block, row.open ? { open: row.open } : {});
      const nav = createMinecraftNavigation({
        spatial, now: () => NAVIGATION_NOW,
        body: {
          ...fake,
          readBlocks: () => assert.fail("a doorway lookup sampled live blocks"),
          captureSnapshot(options) {
            const snapshot = fake.captureSnapshot(options);
            return { ...snapshot, observations: [...snapshot.observations,
              row.hidden ? { ...door, origin: "local_sensor" as const, key: "world.nav_block.1" } : door,
              blockStateObservation({ x: 0, y: 64, z: 1 }, "oak_trapdoor", { open: "true" }),
              ...(row.budget ? [blockStateObservation({ x: 3, y: 64, z: 7 }, "oak_door", { open: "false" })] : []),
            ] };
          },
        },
      });
      const target = row.cellX === undefined
        ? { kind: "feet", position: { x: 0.5 + (row.distance ?? 4), y: 64, z: 0.5 } } as const
        : { kind: "cell", position: { x: row.cellX, y: 64, z: 0 } } as const;
      const result = await nav.travelTo({ delegationId: row.label, target, arrival: { kind: "exact" } });
      assert.equal(result.status, row.budget ? "BUDGET_EXHAUSTED" : "NO_PATH", result.summary);
      if (row.expected === null) assert.doesNotMatch(result.summary, /nearbyDoorway/);
      else assert.ok(result.summary.includes(row.expected), result.summary);
      if (row.reason?.includes("oak_door")) {
        assert.doesNotMatch(result.summary, /closed door\/gate blocks walking/);
        assert.match(result.summary, /oak_door is a protected structure/);
      }
      assert.equal(result.summary.includes(DIG_AUTHORIZATION_HINT), row.digHint === true, result.summary);
      assert.deepEqual(result.originalTarget, target);
      assert.deepEqual(result.actions, []);
    });
  }
});

test("short wall detours get one longer search within the remaining travel budget", async (t) => {
  for (const row of [
    { label: "wall at sixteen blocks", distance: 16, budget: "time", slices: [1500, 5000] },
    { label: "cell sixteen blocks west", distance: -16, cell: true, budget: "time", slices: [1500, 5000] },
    { label: "remaining wall time", distance: 4, budget: "time", wallTime: 3500, slices: [1500, 2000] },
    { label: "last search run", distance: 4, budget: "time", runs: 1, slices: [1500] },
    { label: "outside detour range", distance: 17, budget: "time", slices: [1500] },
    { label: "edge cap", distance: 4, budget: "edges", slices: [1500] },
    { label: "no wall evidence", distance: 4, budget: "time", reason: "column_no_support", slices: [1500] },
  ]) {
    await t.test(row.label, async () => {
      const spatial = createScriptedSpatial();
      const slices: number[] = [];
      let clock = 10_000;
      const searchTarget = { x: row.distance + 0.5, y: 64, z: 0.5 };
      const target = row.cell
        ? { kind: "cell", position: { x: row.distance, y: 64, z: 0 } } as const
        : { kind: "feet", position: searchTarget } as const;
      spatial.setSearch(request => {
        const slice = request.budget!.maxSearchMs!;
        slices.push(slice);
        assert.deepEqual(request.target, searchTarget);
        assert.equal(request.budget!.deadlineMs, clock + slice);
        clock += slice;
        return {
          ...walkRoute(request.body.feet, 0, request.target), status: "BUDGET_EXHAUSTED", budget: row.budget,
          boundaries: [{ from: request.body.feet, to: { x: 1.5, y: 64, z: 0.5 }, status: "BLOCKED",
            reason: row.reason ?? "collision with cobblestone" }],
        };
      });
      const result = await navigationFor(undefined, spatial, () => clock).travelTo({
        delegationId: row.label, target, arrival: { kind: "exact" }, allowedModes: ["walk"],
        budget: { maxWallTimeMs: row.wallTime ?? 30_000, maxSearchRuns: row.runs ?? 4 },
      });
      assert.deepEqual(slices, row.slices, result.summary);
      assert.equal(result.budget.used.searchRuns, row.slices.length);
      assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
      assert.deepEqual(result.actions, []);
    });
  }
});

test("travel reports a blocked step once and keeps nearby blockers for distant evidence gaps", async (t) => {
  const blocked = {
    status: "BLOCKED", reason: "collision with andesite",
    from: { x: 0.5, y: 64, z: 0.5 }, to: { x: 1.5, y: 64, z: 0.5 },
  } as const;
  const cases = [
    ["BLOCKED", `${DIG_AUTHORIZATION_HINT}; BLOCKED: collision with andesite on step ((0,64,0)->(1,64,0))`],
    ["UNKNOWN", "UNKNOWN: unobserved cell; nearby blocker: collision with andesite ((0,64,0)->(1,64,0))"],
  ] as const;
  for (const [primary, detail] of cases) {
    await t.test(primary, async () => {
      const spatial = createScriptedSpatial();
      spatial.setSearch(({ body, target }) => ({
        ...walkRoute(body.feet, 0, target),
        status: "INSUFFICIENT_EVIDENCE",
        boundaries: primary === "BLOCKED" ? [blocked] : [blocked, {
          status: primary, reason: "unobserved cell",
          from: { x: -5.5, y: 64, z: 0.5 }, to: { x: -6.5, y: 64, z: 0.5 },
        }],
      }));
      const blockAt = (x: number, y: number) =>
        y === 63 ? "stone" : x === 1 && y === 64 ? "andesite" : "air";
      const body = createFakeBody({ solid: (x, y) => blockAt(x, y) !== "air" });
      body.readBlocks = createCapabilityBody({ blockAt }).readBlocks;
      const mineCell = t.mock.fn(async () => assert.fail("unexpected dig"));
      body.actions.mineCell = mineCell;
      const result = await navigationFor(body, spatial).travelTo({
        delegationId: "travel-insufficient-evidence",
        target: { kind: "cell", position: { x: 2, y: 64, z: 0 } },
        arrival: { kind: "exact" },
      });
      assert.equal(result.status, "INSUFFICIENT_EVIDENCE", result.summary);
      assert.equal(mineCell.mock.callCount(), 0, result.summary);
      assert.ok(result.summary.endsWith(`; detail=${detail}`), result.summary);
    });
  }
});

test("travel reports one complete edit hint for a route obstacle and none for an invalid target", async (t) => {
  const cases = [
    ["invalid target", "TARGET_OCCUPIED: stone"],
    ["complete hint", "BLOCKED: stone"],
    ["cut after the field name", `BLOCKED: ${"stone wall ".repeat(15)}blocked`],
    ["cut inside the field name", `BLOCKED: ${"stone wall ".repeat(18)}blocked`],
  ] as const;
  for (const [label, detail] of cases) {
    await t.test(label, async () => {
      const reason = `${detail}; ${DIG_AUTHORIZATION_HINT}`;
      const spatial = createScriptedSpatial();
      spatial.setSearch(() => ({ ...searchStatus("INSUFFICIENT_EVIDENCE"), reason }));
      const result = await navigationFor(undefined, spatial).travelTo({
        delegationId: "travel-search-hint",
        target: { kind: "cell", position: { x: 2, y: 64, z: 0 } },
      });
      assert.equal(result.status, "INSUFFICIENT_EVIDENCE", result.summary);
      if (label === "invalid target") {
        assert.match(result.summary, /TARGET_OCCUPIED: stone/);
        assert.doesNotMatch(result.summary, /editAuthorization/);
        return;
      }
      assert.ok(result.summary.includes(`; detail=${DIG_AUTHORIZATION_HINT}; `), result.summary);
      assert.equal(result.summary.split("editAuthorization not supplied").length - 1, 1, result.summary);
    });
  }
});

test("travel reports proven target geometry after a search limit and preserves inconclusive budget stops", async (t) => {
  const lowCeiling = { solid: (x: number, y: number) => y === 63 || (x === 6 && y === 65) };
  const headroom = "TARGET_HEADROOM_BLOCKED: (6,65,0) is blocked by stone";
  const edgeLimit = "edge evaluation limit reached";
  const cases = [
    {
      label: "headroom blocked at an immediate search stop",
      kind: "feet", searchReason: edgeLimit, body: lowCeiling, detail: headroom, stop: "no_path_geometry",
    },
    {
      label: "the search already reported the sampled headroom obstruction",
      searchReason: `${edgeLimit}; ${headroom}; standing feet at (6,64,0) require 2 air cells`,
      kind: "cell", body: lowCeiling, detail: headroom, stop: "no_path_geometry",
    },
    {
      label: "unsupported cell after the edge budget is spent",
      kind: "cell", searchReason: null, stop: "no_path_geometry",
      body: { solid: (x: number, y: number) => x !== 6 && y === 63 },
      detail: "TARGET_NO_SUPPORT: (6,63,0) is air; no solid floor beneath target feet (6,64,0)",
    },
    {
      label: "floor disappears during the first search",
      kind: "feet", searchReason: edgeLimit, body: {}, losesFloor: true, stop: "no_path_geometry",
      detail: "TARGET_NO_SUPPORT: (6,63,0) is air; no solid floor beneath target feet (6,64,0)",
    },
    {
      label: "the only stance inside the near radius loses its floor",
      kind: "cell", searchReason: edgeLimit, body: {}, losesFloor: true, near: true, stop: "no_path_geometry",
      detail: "no standable cell within arrival radius 0.6",
    },
    {
      label: "unobserved feet after the edge budget is spent",
      kind: "feet", searchReason: null, body: { ignoreSampleCells: true }, stop: "maxSearchEdges",
      detail: "TARGET_UNOBSERVED: cell (6,64,0) required for standing at (6,64,0) was not observed",
    },
    {
      label: "fully observed standable cell",
      kind: "cell", searchReason: edgeLimit, body: {}, detail: null, stop: "search_budget",
    },
  ] as const;
  for (const entry of cases) {
    await t.test(entry.label, async () => {
      const spatial = createScriptedSpatial();
      spatial.setSearch(({ body, target }) =>
        entry.searchReason === null
          ? walkRoute(body.feet, 1, target)
          : { ...searchStatus("BUDGET_EXHAUSTED"), reason: entry.searchReason }
      );
      const body = "losesFloor" in entry
        ? createFakeBody({ solid: (x, y) => y === 63 && (x !== 6 || spatial.calls.search === 0) })
        : createFakeBody({ position: { x: -40.5, y: 64, z: 0.5 }, ...entry.body });
      const navigation = navigationFor(body, spatial);
      const result = await navigation.travelTo({
        delegationId: "target-at-search-limit",
        target: {
          kind: entry.kind,
          position: entry.kind === "cell" ? { x: 6, y: 64, z: 0 } : { x: 6.5, y: 64, z: 0.5 },
        },
        arrival: "near" in entry ? { kind: "near", radius: 0.6 } : { kind: "exact" },
        budget: { maxSearchEdges: 1 },
      });
      assert.equal(result.status, entry.stop === "no_path_geometry" ? "NO_PATH" : "BUDGET_EXHAUSTED", result.summary);
      assert.equal(result.stopReason, entry.stop, result.summary);
      assert.equal(result.budget.used.searchRuns, 1, result.summary);
      if (entry.searchReason === null) assert.equal(result.budget.used.searchEdges, 1, result.summary);
      if (entry.stop !== "no_path_geometry") {
        assert.ok(result.summary.includes(entry.searchReason === null ? "searchEdges=1/1" : edgeLimit), result.summary);
      }
      if (entry.detail === null) {
        assert.doesNotMatch(result.summary, /TARGET_/);
      } else {
        assert.equal(result.summary.split(entry.detail).length - 1, 1, result.summary);
      }
      assert.doesNotMatch(result.summary, /editAuthorization/, result.summary);
    });
  }
});

test("explore maps a cancelled search to CANCELLED without probing or sampling", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch(() => searchStatus("CANCELLED"));
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.exploreToward({
    delegationId: "explore-cancel",
    direction: "E",
    distance: 3,
    maxLateral: 0,
  });
  assert.equal(result.status, "CANCELLED", result.summary);
  assert.equal(result.stopReason, "cancelled");
  assert.equal(spatial.calls.probe, 0);
  assert.equal(body.calls.sampledCells, 0);
});

test("a stale live edge causes bounded replanning before a budget stop", async () => {
  const spatial = createScriptedSpatial();
  spatial.setVerify(() => openVerdict("STALE"));
  const navigation = navigationFor(undefined, spatial, () => NAVIGATION_NOW);
  const result = await navigation.travelTo({
    delegationId: "d",
    target: { kind: "feet", position: { x: 2.5, y: 64, z: 0.5 } },
    budget: { maxReplans: 2 },
  });
  assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
  assert.equal(result.stopReason, "maxReplans");
  assert.equal(result.segments.length, 0);
  assert.equal(result.evidence.spatialSearchRuns.length, 2);
});

test("action outcomes are classified without dispatching a second segment", async () => {
  const cases: readonly [
    string,
    (request: {
      readonly signal?: AbortSignal;
    }) => Promise<MinecraftActionResult>,
    string
  ][] = [
    ["failed", async () => receipt("failed", null, "walk_waypoints"), "BLOCKED"],
    ["unknown", async () => receipt("unknown", null, "walk_waypoints"), "BLOCKED"],
    ["cancelled", async () => receipt("cancelled", null, "walk_waypoints"), "CANCELLED"],
    [
      "blocked",
      async () => receipt("partial", "blocked", "walk_waypoints"),
      "BLOCKED",
    ],
    [
      "lateral",
      async () => receipt("partial", "lateral_deviation", "walk_waypoints"),
      "BLOCKED",
    ],
  ];
  for (const [label, move, expected] of cases) {
    const spatial = createScriptedSpatial();
    const navigation = navigationFor(
      createFakeBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        walk: move as never,
      }),
      spatial
    );
    const result = await navigation.travelTo({
      delegationId: "d",
      target: { kind: "feet", position: { x: 8.5, y: 64, z: 0.5 } },
    });
    assert.equal(result.status, expected, label);
    assert.equal(result.segments.length, 1, label);
    assert.equal(spatial.calls.search, 1, label);
  }
});

test("verification budget, distance and wall time stop the delegation", async () => {
  const verification = createScriptedSpatial();
  const navVerify = navigationFor(undefined, verification);
  const verifyResult = await navVerify.travelTo({
    delegationId: "v",
    target: { kind: "feet", position: { x: 8.5, y: 64, z: 0.5 } },
    budget: { maxVerifications: 1 },
  });
  assert.equal(verifyResult.status, "BUDGET_EXHAUSTED");

  const distance = createScriptedSpatial();
  const navDistance = navigationFor(undefined, distance);
  const distanceResult = await navDistance.travelTo({
    delegationId: "d",
    target: { kind: "feet", position: { x: 8.5, y: 64, z: 0.5 } },
    budget: { maxDistance: 0.5 },
  });
  assert.equal(distanceResult.status, "BUDGET_EXHAUSTED");

  let tick = 0;
  const timed = navigationFor(undefined, createScriptedSpatial(), () => {
    tick += 10_000;
    return NAVIGATION_NOW + tick;
  });
  const timedResult = await timed.travelTo({
    delegationId: "t",
    target: { kind: "feet", position: { x: 8.5, y: 64, z: 0.5 } },
    budget: { maxWallTimeMs: 1 },
  });
  assert.equal(timedResult.status, "TIMEOUT", timedResult.summary);
});

function frontierAt(cellX: number, y = 64): MinecraftRouteFrontierResult {
  return Object.freeze({
    frontier: Object.freeze({
      feet: Object.freeze({ x: cellX + 0.5, y, z: 0.5 }),
      cell: Object.freeze({ x: cellX, y, z: 0 }),
      along: cellX,
      lateral: 0,
      unknownNeighbors: 1,
    }),
    scan: Object.freeze({
      columns: 1, cells: 1, knownBlocked: 0, unknown: 0, stale: 0, unsupported: 0, notResident: 0,
    }),
    truncated: false,
    reason: "frontier found",
    preparation: null,
  });
}

test("explore probes a bounded frontier after an evidence gap", async () => {
  const spatial = createScriptedSpatial();
  let searches = 0;
  spatial.setSearch((request) => {
    searches += 1;
    if (searches === 1) return searchStatus("INSUFFICIENT_EVIDENCE");
    return walkRoute(request.body.feet, 2, request.target);
  });
  let ingestAtProbe = 0;
  spatial.setProbe(async () => {
    ingestAtProbe = spatial.calls.ingest;
    return frontierAt(2);
  });
  const navigation = navigationFor(undefined, spatial);
  const result = await navigation.exploreToward({
    delegationId: "e",
    direction: "E",
    distance: 4,
    maxLateral: 1,
  });
  assert.ok(result.frontier.probes >= 1);
  assert.ok(result.segments.length >= 1);
  assert.ok(result.progress.along > 0);
  assert.ok(spatial.calls.search >= 2);
  assert.ok(ingestAtProbe >= 1, "the pre-probe snapshot must be ingested");
  assert.ok(spatial.calls.ingest >= 2, "the next loop must ingest its fresh snapshot");
});

function boundarySearch(index: number): MinecraftRouteSearchResult {
  const endpoint = { x: 0.5, y: 64, z: 0.5 };
  return Object.freeze({
    ...walkRoute(endpoint, 0, endpoint),
    status: "INSUFFICIENT_EVIDENCE",
    reason: "boundary",
    boundaries: Object.freeze([
      Object.freeze({
        from: endpoint,
        to: { x: index + 0.5, y: 64, z: 0.5 },
        status: "UNKNOWN" as const,
        reason: "unknown",
      }),
    ]),
    prefix: Object.freeze({
      endpoint,
      points: Object.freeze([endpoint]),
      transitions: Object.freeze([]),
      distanceToTarget: 0,
      atTarget: false,
      atStart: true,
    }),
  });
}

test("explore does not pursue a probed frontier outside the vertical corridor", async () => {
  const cases = [
    { label: "below default descent cap", y: 55, limits: {} },
    { label: "above explicit ascent cap", y: 67, limits: { maxAscent: 2 } },
  ];
  for (const { label, y, limits } of cases) {
    const spatial = createScriptedSpatial();
    spatial.setSearch(request => spatial.calls.search === 1
      ? searchStatus("INSUFFICIENT_EVIDENCE")
      : walkRoute(request.body.feet, 2, request.target));
    spatial.setProbe(async () => frontierAt(2, y));
    const result = await navigationFor(undefined, spatial).exploreToward({
      delegationId: label,
      direction: "E",
      distance: 4,
      maxLateral: 1,
      ...limits,
    });
    assert.equal(result.status, "INSUFFICIENT_EVIDENCE", `${label}: ${result.summary}`);
    assert.equal(result.stopReason, "unknown_boundary", label);
    assert.equal(result.frontier.probes, 1, label);
    assert.equal(result.frontier.last?.feet.y, y, label);
    assert.equal(result.actions.length, 0, label);
    assert.equal(result.progress.along, 0, label);
    assert.equal(spatial.calls.search, 1, label);
  }
});

test("explore cap guidance survives long boundary diagnostics", async () => {
  const cases = [
    ["descent_limit", "descent cap maxDescent=8 reached (pass descend=true without maxDescent for unrestricted descent, or pass a higher maxDescent alone in a new delegation)"],
    ["ascent_limit", "ascent cap maxAscent=2 reached (omit maxAscent or pass higher maxAscent in a new delegation)"],
  ] as const;
  for (const [reason, hint] of cases) {
    const spatial = createScriptedSpatial();
    spatial.setSearch(({ body }) => ({
      ...searchStatus("NO_PATH_IN_MEMORY"),
      reason,
      boundaries: [{
        from: body.feet,
        to: { x: 1.5, y: 64, z: 0.5 },
        status: "BLOCKED",
        reason: `collision with ${"stone ".repeat(40)}`,
      }],
    }));
    const result = await navigationFor(undefined, spatial).exploreToward({
      delegationId: reason,
      direction: "E",
      distance: 4,
      maxLateral: 1,
      maxAscent: 2,
    });
    assert.equal(result.status, "BLOCKED", result.summary);
    assert.equal(result.stopReason, reason);
    assert.ok(result.summary.includes(hint), result.summary);
    assert.match(result.summary, /BLOCKED: collision with stone/);
  }
});

test("boundary observation shares the cumulative frontier budget", async () => {
  const spatial = createScriptedSpatial();
  let searches = 0;
  spatial.setSearch(() => {
    searches += 1;
    return boundarySearch(searches);
  });
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.exploreToward({
    delegationId: "explore-observation-budget",
    direction: "E",
    distance: 3,
    maxLateral: 0,
    budget: { maxFrontierProbes: 10 },
  });
  assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
  assert.equal(result.stopReason, "maxFrontierProbes");
  assert.ok(searches >= 11, `the shared budget did not stop the loop: ${searches}`);
  assert.ok(
    result.diagnostics.some((line) =>
      line.includes("frontier evidence budget exhausted")
    ),
    result.diagnostics.join("\n")
  );

  const surfaceShortfall = createScriptedSpatial();
  surfaceShortfall.setSearch(() => boundarySearch(1));
  const shortfallBody = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const shortfallResult = await navigationFor(
    shortfallBody,
    surfaceShortfall
  ).exploreToward({
    delegationId: "explore-observation-surface-shortfall",
    direction: "E",
    distance: 3,
    maxLateral: 0,
    budget: { maxSurfaceReads: 4 },
  });
  assert.equal(shortfallResult.status, "INSUFFICIENT_EVIDENCE");
  assert.equal(shortfallBody.calls.sampledCells, 0);
  assert.ok(
    shortfallResult.diagnostics.some((line) =>
      line.includes("boundary observation needs") &&
      line.includes("surface reads; 4 remain")
    ),
    shortfallResult.diagnostics.join("\n")
  );
});

test("travelTo refreshes a STALE boundary without evidenceCells using only its from/to stances", async () => {
  const spatial = createScriptedSpatial();
  const endpoint = { x: 0.5, y: 64, z: 0.5 };
  let searches = 0;
  spatial.setSearch((request) => {
    searches += 1;
    if (searches === 1) {
      return Object.freeze({
        ...walkRoute(endpoint, 0, request.target),
        status: "INSUFFICIENT_EVIDENCE" as const,
        reason: "stale edge",
        boundaries: Object.freeze([
          Object.freeze({
            from: endpoint,
            to: { x: 0.5, y: 64, z: 1.5 },
            status: "UNKNOWN" as const,
            reason: "unobserved side",
          }),
          Object.freeze({
            from: endpoint,
            to: { x: 1.5, y: 64, z: 0.5 },
            status: "STALE" as const,
            reason: "expired edge without evidenceCells",
          }),
        ]),
      });
    }
    return walkRoute(request.body.feet, 1, request.target);
  });
  const sampled: { x: number; y: number; z: number }[] = [];
  const base = createFakeBody({ position: endpoint });
  const body = {
    ...base,
    captureSnapshot: (options?: Parameters<typeof base.captureSnapshot>[0]) => {
      if (options?.sampleCells !== undefined && options.radius !== 0) sampled.push(...options.sampleCells);
      return base.captureSnapshot(options);
    },
  };
  const result = await navigationFor(body, spatial).travelTo({
    delegationId: "travel-stale-fallback-cells",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 0.5 } },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(searches, 2);
  assert.equal(sampled.length, 6);
  for (const cell of sampled) {
    assert.ok(
      (cell.x === 0 || cell.x === 1) && cell.z === 0 && cell.y >= 63 && cell.y <= 65,
      `unexpected sampled cell (${cell.x},${cell.y},${cell.z})`
    );
  }
});

test("explore reports the search evidence when it cannot advance to a frontier", async (t) => {
  const frontiers = [
    ["stop policy", "stop", null, 0],
    ["no frontier", "probe", null, 1],
    ["frontier within half a block", "probe", 0, 1],
    ["already tried frontier", "probe", 2, 2],
  ] as const;
  const searches = [
    ["NO_PATH_IN_MEMORY", "BLOCKED", "no_path_geometry"],
    ["INSUFFICIENT_EVIDENCE", "INSUFFICIENT_EVIDENCE", "unknown_boundary"],
  ] as const;
  for (const [label, policy, cellX, probes] of frontiers) {
    for (const [search, status, reason] of searches) {
      await t.test(`${label} / ${search}`, async () => {
        const spatial = createScriptedSpatial();
        spatial.setSearch(() => searchStatus(search));
        if (cellX !== null) spatial.setProbe(async () => frontierAt(cellX));
        const body = createFakeBody({ position: { x: 0.25, y: 64, z: 0.5 } });
        const result = await navigationFor(body, spatial).exploreToward({
          delegationId: "explore-frontier-stop",
          direction: "E",
          distance: 4,
          maxLateral: 1,
          unknownFrontierPolicy: policy,
        });
        assert.equal(result.status, status, result.summary);
        assert.equal(result.stopReason, reason, result.summary);
        assert.equal(spatial.calls.probe, probes);
        if (policy === "stop") assert.equal(body.calls.sampledCells, 0);
      });
    }
  }
});

test("explore reports an exhausted frontier probe budget", async () => {
  const exhausted = createScriptedSpatial();
  exhausted.setSearch(() => searchStatus("INSUFFICIENT_EVIDENCE"));
  exhausted.setProbe(async () => frontierAt(2));
  const navExhausted = navigationFor(undefined, exhausted);
  const exhaustedResult = await navExhausted.exploreToward({
    delegationId: "e",
    direction: "E",
    distance: 4,
    maxLateral: 1,
    budget: { maxFrontierProbes: 1 },
  });
  assert.equal(exhaustedResult.status, "BUDGET_EXHAUSTED");
  assert.equal(exhausted.calls.probe, 1);
});

test("explore reports the full missing authorization hint once at the front of the blocked detail", async (t) => {
  const cases = [
    ["long detail", "collision with stone ".repeat(20), false, `; detail=${DIG_AUTHORIZATION_HINT}; collision with stone `],
    ["gap with no support", "no support within the requested step/drop range", false, `; detail=${BRIDGE_AUTHORIZATION_HINT}; no support within the requested step/drop range`],
    ["hint already present", `stone wall; ${DIG_AUTHORIZATION_HINT}`, false, `; detail=${DIG_AUTHORIZATION_HINT}; stone wall`],
    ["hint cut off in the detail", `${"stone wall ".repeat(15)}blocked; ${DIG_AUTHORIZATION_HINT}`, false, `; detail=${DIG_AUTHORIZATION_HINT}; stone wall `],
    ["authorization supplied", "stone wall", true, "; detail=stone wall"],
  ] as const;
  for (const [label, reason, authorized, expectedFragment] of cases) {
    await t.test(label, async () => {
      const spatial = createScriptedSpatial();
      spatial.setSearch(() => ({ ...searchStatus("NO_PATH_IN_MEMORY"), reason }));
      const result = await navigationFor(undefined, spatial).exploreToward({
        delegationId: "explore-blocked-detail",
        direction: "E",
        distance: 4,
        maxLateral: 1,
        unknownFrontierPolicy: "stop",
        ...(authorized ? { editAuthorization: { dig: true, maxEdits: 4 } } : {}),
      });
      assert.equal(result.status, "BLOCKED", result.summary);
      assert.equal(result.stopReason, "no_path_geometry", result.summary);
      assert.ok(result.summary.includes(expectedFragment), result.summary);
      if (!authorized) {
        const expectedHint = label === "gap with no support" ? BRIDGE_AUTHORIZATION_HINT : DIG_AUTHORIZATION_HINT;
        assert.ok(result.summary.slice(0, 255).includes(expectedHint), `hint must fit inside bounded 255-char preview: ${result.summary}`);
      }
      assert.equal(result.summary.split("editAuthorization not supplied").length - 1, authorized ? 0 : 1);
    });
  }
});

test("missing support distinguishes cliff drops, lower travel targets and short gaps", async (t) => {
  for (const row of [
    { label: "explore above four observed air cells", mode: "explore", bottom: 59, targetY: 64, note: "cliffDrop>=4" },
    { label: "an evidence stop includes its observed cliff", mode: "explore", search: "INSUFFICIENT_EVIDENCE", bottom: 59, targetY: 64, note: "cliffDrop>=4" },
    { label: "travel above four observed air cells", mode: "travel", bottom: 59, targetY: 64, note: "cliffDrop>=4" },
    { label: "lower target with unobserved depth", mode: "travel", bottom: null, targetY: 60, note: "targetDrop=4" },
    { label: "lower target also lacks a floor", mode: "travel", bottom: null, unsupportedTarget: true, targetY: 60, note: "targetDrop=4" },
    { label: "level travel above three air cells", mode: "travel", bottom: 60, targetY: 64, note: BRIDGE_AUTHORIZATION_HINT },
    { label: "single-cell gap with a level bank", mode: "travel", bottom: 38, width: 1, targetY: 64, note: BRIDGE_AUTHORIZATION_HINT },
    { label: "two-cell gap with an ascending bank", mode: "travel", bottom: 38, width: 2, targetY: 65, note: BRIDGE_AUTHORIZATION_HINT },
    { label: "three-cell gap with a level bank", mode: "travel", bottom: 38, width: 3, targetY: 64, note: BRIDGE_AUTHORIZATION_HINT },
    { label: "bank hidden behind a solid wall", mode: "travel", bottom: 38, width: 2, wallX: 2, targetY: 64, note: "cliffDrop>=4" },
    { label: "lower target despite unavailable live reads", mode: "travel", bottom: null, readError: true, targetY: 60, note: "targetDrop=4" },
    { label: "an unobserved cell interrupts the drop evidence", mode: "travel", bottom: 38, unknownY: 62, targetY: 64, note: BRIDGE_AUTHORIZATION_HINT },
  ] as const) {
    await t.test(row.label, async () => {
      const spatial = createScriptedSpatial();
      spatial.setSearch(({ body, target }) => ({
        ...walkRoute(body.feet, 0, target), status: row.search ?? "NO_PATH_IN_MEMORY",
        boundaries: [{ status: "BLOCKED", reason: "column_no_support", from: body.feet, to: { x: 1.5, y: 64, z: 0.5 } }],
      }));
      const width = row.width ?? 7;
      const blockAt = (x: number, y: number) => {
        if (x <= 0) return y < 64 ? "stone" : "air";
        if (row.unsupportedTarget && x === 8) return y === 63 ? "stone" : "air";
        if (x > width) return y < row.targetY ? "stone" : "air";
        if (x === row.wallX && y >= 64) return "stone";
        if (y > 63) return "air";
        if (row.bottom === null || ("unknownY" in row && y === row.unknownY)) return null;
        return y <= row.bottom ? "lava" : "air";
      };
      const body = createFakeBody({ solid: (x, y) => blockAt(x, y) === "stone" });
      body.readBlocks = row.readError ? () => { throw new Error("block reader unavailable"); } : createCapabilityBody({ blockAt }).readBlocks;
      const nav = navigationFor(body, spatial);
      const req = { delegationId: "cliff-diagnostic", allowedModes: ["walk"] as const };
      const result = row.mode === "explore"
        ? await nav.exploreToward({ ...req, direction: "E", distance: 8, maxLateral: 1, unknownFrontierPolicy: "stop" })
        : await nav.travelTo({ ...req, target: { kind: "cell", position: { x: 8, y: row.targetY, z: 0 } }, arrival: { kind: "exact" } });
      assert.equal(result.status, row.search ?? (row.mode === "explore" ? "BLOCKED" : "NO_PATH"), result.summary);
      assert.ok(result.summary.includes(row.note), result.summary);
      assert.match(result.summary, /missing support at \(1,63,0\)/);
      if (row.note !== BRIDGE_AUTHORIZATION_HINT) assert.doesNotMatch(result.summary, /bridgeItems|pass editAuthorization/);
      if (row.note === BRIDGE_AUTHORIZATION_HINT) assert.doesNotMatch(result.summary, /cliffDrop|targetDrop/);
      if (row.bottom === null) assert.doesNotMatch(result.summary, /cliffDrop/);
      if (row.unsupportedTarget) assert.match(result.summary, /TARGET_NO_SUPPORT/);
      if (row.readError) assert.ok(result.diagnostics.some(message => message.includes("block reader unavailable")));
      if (row.mode === "explore") assert.match(result.summary, /maxLateral.*slope.*stairs_down/);
      assert.deepEqual(result.actions, []);
      assert.deepEqual(result.lastPosition, { x: 0.5, y: 64, z: 0.5 });
    });
  }
});

test("exploration can report a cliff from the observed map when live depth is incomplete", async (t) => {
  const harness = await createSpatialHarness();
  t.after(() => harness.dispose());
  await harness.memory.initialize();
  const solid = (x: number, y: number, z: number) => z !== 0 || x < 0 || (x === 0 ? y < 61 : y <= 38);
  const observations = [-1, 0, 1, 2].flatMap(x => [-1, 0, 1].flatMap(z =>
    [55, 56, 57, 58, 59, 60, 61, 62, 63, 64].map(y =>
      blockStateObservation({ x, y, z }, solid(x, y, z) ? "netherrack" : "air"))));
  assert.ok((await harness.memory.ingestSnapshot(snapshotOf(observations, { capturedAt: NAVIGATION_NOW }))).ok);
  for (const [label, live, expected] of [
    ["map only", undefined, "cliffDrop>=4 (mapped)"],
    ["unloaded live column", null, "cliffDrop>=4 (mapped)"],
    ["observed live floor supersedes the map", "stone", BRIDGE_AUTHORIZATION_HINT],
  ] as const) {
    await t.test(label, async () => {
      const body = createFakeBody({ position: { x: 0.5, y: 61, z: 0.5 }, solid });
      if (live !== undefined) body.readBlocks = createCapabilityBody({ blockAt: (_x, y) => y === 58 ? live : "air" }).readBlocks;
      const nav = createMinecraftNavigation({ body, spatial: harness.memory, now: () => NAVIGATION_NOW });
      const result = await nav.exploreToward({
        delegationId: "observed-ridge", direction: "E", distance: 8, maxLateral: 0,
        allowedModes: ["walk"], unknownFrontierPolicy: "stop",
      });
      assert.equal(result.status, "BLOCKED", result.summary);
      assert.ok(result.summary.includes(expected), result.summary);
      assert.doesNotMatch(result.summary, live === "stone" ? /cliffDrop/ : /bridgeItems/);
      assert.deepEqual(result.actions, []);
    });
  }
});

test("stopped exploration reports only nearby visited relays along the bearing or at a mapped flank", async (t) => {
  for (const row of [
    { label: "blocked facing west", direction: "W", forward: true, flank: false, status: "BLOCKED", note: "(-6,64,0)" },
    { label: "exhausted facing east", direction: "E", forward: true, flank: false, status: "BUDGET_EXHAUSTED", note: "(7,64,1)" },
    { label: "visited lateral flank borders unknown space", direction: "E", forward: false, flank: true, status: "BLOCKED", note: "(0,64,5)" },
    { label: "known neighbor and unvisited frontier cannot supply a relay", direction: "E", forward: false, flank: false, status: "BLOCKED", note: null },
    { label: "cancelled with a visited point ahead", direction: "E", forward: true, flank: false, status: "CANCELLED", note: null },
  ] as const) {
    await t.test(row.label, async (t) => {
      const footprint = (x: number, y: number, z: number, dimension = "overworld") => ({
        dimension, position: { x, y, z }, visitedAt: NAVIGATION_NOW, stale: false, fromPriorSession: false,
      });
      const visits = [
        footprint(0, 64, 0), footprint(0, 64, 5), footprint(0, 64, 9), footprint(-6, 64, 0),
        footprint(12, 42, 0), footprint(10, 82, 0),
        footprint(120, 64, 0), footprint(15, 64, 0, "the_nether"),
        ...(row.forward ? [footprint(7, 64, 1)] : []),
      ];
      const options = { sessionId: "frontier-relay", readFootprints: () => visits };
      const harness = await createSpatialHarness(options);
      t.after(() => harness.dispose());
      await harness.memory.initialize();
      const cage = [-2, -1, 0, 1, 2].flatMap(x => [-2, -1, 0, 1, 2].flatMap(z =>
        [62, 63, 64, 65, 66].map(y => blockStateObservation({ x, y, z },
          x === 0 && z === 0 && (y === 64 || y === 65) ? "air" : "stone"))));
      const seeded = await harness.memory.ingestSnapshot(snapshotOf([
        ...cage,
        blockStateObservation({ x: 0, y: 64, z: 5 }, "air"),
        blockStateObservation({ x: 0, y: 64, z: 8 }, "air"),
        ...(row.flank ? [] : [blockStateObservation({ x: 1, y: 64, z: 5 }, "air")]),
      ], { capturedAt: NAVIGATION_NOW }));
      assert.ok(seeded.ok);
      const body = createFakeBody();
      body.readBlocks = () => assert.fail("a footprint lookup sampled live blocks");
      const nav = createMinecraftNavigation({ body, spatial: harness.memory, now: () => NAVIGATION_NOW });
      const result = await nav.exploreToward({
        delegationId: row.label, direction: row.direction, distance: 16, maxLateral: 1, allowedModes: ["walk"],
        maxAscent: 2, maxDescent: 4, unknownFrontierPolicy: "stop",
        ...(row.status === "BUDGET_EXHAUSTED" ? { budget: { maxSearchEdges: 1 } } : {}),
        ...(row.status === "CANCELLED" ? { signal: AbortSignal.abort() } : {}),
      });
      assert.equal(result.status, row.status, result.summary);
      if (row.note === null) assert.doesNotMatch(result.summary, /nearbyFrontierRelay/);
      else assert.ok(result.summary.includes(`nearbyFrontierRelay=${row.note}`), result.summary);
      assert.deepEqual(result.actions, []);
      assert.equal(result.direction, row.direction);
      assert.equal(result.progress.along, 0);
      assert.equal(result.frontier.probes, 0);
    });
  }
});

test("explore relay progress is measured from the stopped position", async (t) => {
  for (const [label, distance, visits, expected] of [
    ["all visits behind the stop", 12, [[2, 64, 0]], null],
    ["one visit beyond the stop", 12, [[2, 64, 0], [6, 64, 0]], "nearbyFrontierRelay=(6,64,0)"],
    ["distance met", 4, [[6, 64, 0]], null],
    ["footprint reader unavailable", 12, [], null],
  ] as const) {
    await t.test(label, async () => {
      const route = createScriptedSpatial();
      route.setSearch(({ body, target }) => body.feet.x < 1 ? walkRoute(body.feet, 4, target) : searchStatus("NO_PATH_IN_MEMORY"));
      const spatial = { ...route, readVisitedSpatialCells: () => {
        if (label === "footprint reader unavailable") throw new Error("footprint reader unavailable");
        return visits;
      } };
      const nav = navigationFor(createFakeBody(), spatial);
      const result = await nav.exploreToward({
        delegationId: label, direction: "E", distance, maxLateral: 1, unknownFrontierPolicy: "stop",
      });
      assert.equal(result.status, distance === 4 ? "STOPPED" : "BLOCKED", result.summary);
      assert.deepEqual(result.lastPosition, { x: 4.5, y: 64, z: 0.5 });
      if (expected === null) assert.doesNotMatch(result.summary, /nearbyFrontierRelay/);
      else assert.ok(result.summary.includes(expected), result.summary);
      if (label === "footprint reader unavailable") assert.ok(result.diagnostics.some(message => message.includes(label)));
    });
  }
});

test("explore reports lateral drift and descent without correcting them", async () => {
  let body: ReturnType<typeof createFakeBody>;
  const drifting = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    walk: async (request) => {
      body.setPosition({ x: 4.5, y: 64, z: 1.0 });
      return receipt("completed", null, "walk_waypoints", {
        reached: request.waypoints.length,
        total: request.waypoints.length,
      });
    },
  });
  body = drifting;
  const driftNav = navigationFor(drifting, createScriptedSpatial());
  const drift = await driftNav.exploreToward({
    delegationId: "e",
    direction: "E",
    distance: 4,
    maxLateral: 0,
  });
  assert.equal(drift.status, "BLOCKED");
  assert.equal(drift.stopReason, "lateral_drift");
  assert.ok(drift.progress.lateral > 0);

  let descending: ReturnType<typeof createFakeBody>;
  const down = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    walk: async (request) => {
      descending.setPosition({ x: 4.5, y: 63, z: 0.5 });
      return receipt("completed", null, "walk_waypoints", {
        reached: request.waypoints.length,
        total: request.waypoints.length,
      });
    },
  });
  descending = down;
  const descentNav = navigationFor(down, createScriptedSpatial());
  const descent = await descentNav.exploreToward({
    delegationId: "e",
    direction: "E",
    distance: 4,
    maxLateral: 1,
    maxDescent: 0,
  });
  assert.equal(descent.status, "BLOCKED");
  assert.equal(descent.stopReason, "descent_limit");
});

test("explore stops at the next measurement after movement exceeds the ascent cap", async () => {
  const body = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    grounded: true,
    walk: async (request) => {
      body.setPosition({ x: 4.5, y: 65, z: 0.5 });
      return receipt("completed", null, "walk_waypoints", {
        reached: request.waypoints.length,
        total: request.waypoints.length,
      });
    },
  });
  const result = await navigationFor(body).exploreToward({
    delegationId: "explore-live-ascent-limit",
    direction: "E",
    distance: 4,
    maxLateral: 0,
    maxAscent: 0,
  });
  assert.equal(result.status, "BLOCKED", result.summary);
  assert.equal(result.stopReason, "ascent_limit");
  assert.equal(result.lastPosition?.y, 65);
  assert.equal(result.segments.length, 1);
});

test("continuation rejects unknown, completed, mismatched and reduced delegations", async () => {
  const spatial = createScriptedSpatial();
  const navigation = navigationFor(undefined, spatial);
  const unknown = await navigation.travelTo({
    delegationId: "missing",
    target: { kind: "feet", position: { x: 2.5, y: 64, z: 0.5 } },
    continuation: { delegationId: "missing" },
  });
  assert.equal(unknown.status, "FAILED");
  assert.equal(unknown.stopReason, "unknown_continuation");

  const arrived = await navigation.travelTo({
    delegationId: "done",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 0.5 } },
  });
  assert.equal(arrived.status, "ARRIVED");
  const completed = await navigation.travelTo({
    delegationId: "done",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 0.5 } },
    continuation: { delegationId: "done" },
  });
  assert.equal(completed.stopReason, "delegation_completed");

  const mismatch = await navigation.travelTo({
    delegationId: "done",
    target: { kind: "feet", position: { x: 5.5, y: 64, z: 0.5 } },
    continuation: { delegationId: "done" },
  });
  assert.equal(mismatch.status, "FAILED");

  const kindMismatch = await navigation.exploreToward({
    delegationId: "done",
    direction: "E",
    distance: 2,
    maxLateral: 1,
    continuation: { delegationId: "done" },
  });
  assert.equal(kindMismatch.status, "FAILED");

  const budgetStop = await navigation.travelTo({
    delegationId: "budget",
    target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
    budget: { maxSegments: 1 },
  });
  assert.equal(budgetStop.status, "BUDGET_EXHAUSTED");
  const reduction = await navigation.travelTo({
    delegationId: "budget",
    target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
    continuation: {
      delegationId: "budget",
      extendBudget: { maxSegments: 0.5 as unknown as number },
    },
  });
  assert.equal(reduction.status, "FAILED");
  assert.ok(reduction.stopReason.startsWith("invalid_budget_extension"));
});

test("a busy explore request keeps the caller's direction in its rejection", async () => {
  const slow = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slowMoveMs: 200,
    halfMoveThenWait: true,
  });
  const navigation = navigationFor(slow, createScriptedSpatial());
  const first = navigation.travelTo({
    delegationId: "busy-travel",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 0.5 } },
  });
  const busy = await navigation.exploreToward({
    delegationId: "busy-explore",
    direction: "E",
    distance: 4,
    maxLateral: 2,
  });
  assert.equal(busy.status, "BUSY");
  assert.equal(busy.direction, "E");
  assert.equal(busy.distance, 4);
  assert.equal(busy.maxLateral, 2);
  assert.equal(busy.segments.length, 0);
  await first;
});

test("a continuation is invalid after the source epoch or world changes", async () => {
  const spatial = createScriptedSpatial();
  const identity = {
    worldIdentity: ADAPTER_WORLD_IDENTITY,
    dimension: "overworld",
    sourceEpoch: EPOCH,
    environmentRevision: "fixture-env:overworld",
  };
  const body = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    identity,
  });
  const navigation = navigationFor(body, spatial);
  const target = { kind: "feet" as const, position: { x: 20.5, y: 64, z: 0.5 } };
  const stopped = await navigation.travelTo({
    delegationId: "scope-cont",
    target,
    budget: { maxSegments: 1 },
  });
  assert.equal(stopped.status, "BUDGET_EXHAUSTED");
  identity.sourceEpoch = EPOCH + 1;
  spatial.setDiagnostics(() => diagnostics({ sourceEpoch: EPOCH + 1 }));
  const rejected = await navigation.travelTo({
    delegationId: "scope-cont",
    target,
    continuation: {
      delegationId: "scope-cont",
      extendBudget: { maxSegments: 16 },
    },
  });
  assert.equal(rejected.status, "FAILED");
  assert.equal(rejected.stopReason, "continuation_scope_changed");
  // The failed continuation must not overwrite the original record with the
  // new scope, so a second attempt is rejected for the same reason.
  const again = await navigation.travelTo({
    delegationId: "scope-cont",
    target,
    continuation: {
      delegationId: "scope-cont",
      extendBudget: { maxSegments: 16 },
    },
  });
  assert.equal(again.status, "FAILED");
  assert.equal(again.stopReason, "continuation_scope_changed");
  // A spatial session change alone also invalidates the continuation.
  identity.sourceEpoch = EPOCH;
  spatial.setDiagnostics(() => diagnostics({ sessionId: "other-session" }));
  const sessionChange = await navigation.travelTo({
    delegationId: "scope-cont",
    target,
    continuation: {
      delegationId: "scope-cont",
      extendBudget: { maxSegments: 16 },
    },
  });
  assert.equal(sessionChange.status, "FAILED");
  assert.equal(sessionChange.stopReason, "continuation_scope_changed");
});

test("cancel without an active delegation is a no-op and diagnostics stay bounded", async () => {
  const navigation = navigationFor();
  navigation.cancel();
  const diagnostics = navigation.readDiagnostics();
  assert.equal(diagnostics.active, false);
  assert.equal(diagnostics.cancelledDelegations, 0);
});

test("reach-block travel uses geometric reach and never claims the block itself", async () => {
  const spatial = createScriptedSpatial();
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "reach",
    target: { kind: "reach-block", position: { x: 4, y: 64, z: 0 } },
    arrival: { kind: "reach-block", radius: 4.5 },
  });
  assert.ok(
    result.status === "ARRIVED" || result.status === "PARTIAL" || result.status === "BUDGET_EXHAUSTED",
    result.summary
  );
  if (result.status === "ARRIVED") {
    assert.ok(result.lastPosition !== null);
  }
});

test("a scope change during the delegation stops it without replaying", async () => {
  const spatial = createScriptedSpatial();
  let reads = 0;
  spatial.setDiagnostics(() => {
    reads += 1;
    return reads === 1 ? diagnostics() : diagnostics({ backendWorldId: "other" });
  });
  const navigation = navigationFor(undefined, spatial);
  const result = await navigation.travelTo({
    delegationId: "scope",
    target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
  });
  assert.equal(result.status, "FAILED");
  assert.equal(result.stopReason, "scope_changed");
  assert.equal(result.segments.length, 0);
});

test("travel and explore expose unexpected search errors in the summary and diagnostics", async () => {
  for (const kind of ["travel", "explore"]) {
    const spatial = createScriptedSpatial();
    const body = createFakeBody();
    let disconnected = false;
    spatial.setSearch(() => {
      disconnected = true;
      throw new Error("backend exploded");
    });
    const navigation = navigationFor({
      ...body,
      captureSnapshot: options => {
        if (disconnected) throw new Error("snapshot disconnected");
        return body.captureSnapshot(options);
      },
    }, spatial);
    const result = kind === "travel"
      ? await navigation.travelTo({
          delegationId: "error", target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
        })
      : await navigation.exploreToward({
          delegationId: "explore-error", direction: "E", distance: 4, maxLateral: 1,
        });
    assert.equal(result.status, "FAILED", result.summary);
    assert.equal(result.stopReason, "unexpected_error");
    assert.match(result.summary, /backend exploded/);
    assert.ok(result.diagnostics.some((line) => line.includes("backend exploded")));
    assert.ok(result.diagnostics.some((line) => line.includes("snapshot disconnected")));
    assert.deepEqual(result.lastPosition, { x: 0.5, y: 64, z: 0.5 });
  }
});

test("a descent-limit retry rejects downward-ending prefixes and only follows prefixes that climb back to the floor", async () => {
  const target = { x: 10.5, y: 66, z: 0.5 };
  for (const { label, length, endY, remaining, metric, follow } of [
    { label: "climbs back up after dip (3d)", length: 2, endY: 64, remaining: 8.246, metric: "3d", follow: true },
    { label: "ends below floor even when 3d distance shrinks", length: 2, endY: 63, remaining: 8.544, metric: "3d", follow: false },
    { label: "insufficient 3d progress", length: 1, endY: 64, remaining: 9.22, metric: "3d", follow: false },
    { label: "horizontal metric without 3d progress", length: 1, endY: 64, remaining: 9, metric: "horizontal", follow: false },
  ] as const) {
    const spatial = createScriptedSpatial();
    const body = createFakeBody({ solid: (x, y) => y === (x === 10 ? 65 : x < length ? 63 : endY - 1) });
    spatial.setSearch(({ body: { feet }, minY }) => {
      const blocked = { ...searchStatus("NO_PATH_IN_MEMORY"), target, reason: "descent_limit" };
      if (minY !== undefined) return blocked;
      const beforeEnd = { ...feet, x: length - 0.5 };
      const endpoint = { ...feet, x: length + 0.5, y: endY };
      const steps = [
        ...(length === 2 ? [transition("walk", feet, beforeEnd)] : []),
        transition(endY < feet.y ? "drop" : "walk", beforeEnd, endpoint),
      ];
      return {
        ...blocked,
        status: "INSUFFICIENT_EVIDENCE",
        goalMetric: metric,
        prefix: {
          atStart: false, atTarget: false, endpoint, transitions: steps,
          points: [feet, ...steps.map(step => step.to)], distanceToTarget: remaining,
        },
      };
    });
    const result = await navigationFor(body, spatial).travelTo({
      delegationId: `upward-prefix-${label}`,
      target: { kind: "feet", position: target },
      arrival: { kind: "near", radius: 0.25, metric },
      budget: { maxSearchRuns: 2 },
    });
    assert.equal(spatial.calls.search, 2, `${label}: ${result.summary}`);
    assert.deepEqual(
      result.lastPosition,
      follow ? { x: length + 0.5, y: endY, z: 0.5 } : { x: 0.5, y: 64, z: 0.5 },
      `${label}: ${result.summary}`
    );
  }

  // Mine-exit regression: exiting a mine shaft at y=67 toward a slightly lower
  // surface target at y=65 must never walk back down the shaft (y=47) on a
  // partial prefix, even though moving down-shaft toward the target shrinks 3D
  // distance from 50.72 to 40.63. Same when starting on a hill (y=69) where
  // minY is unconstrained.
  for (const { label, startY, hitDescentLimit } of [
    { label: "near-level surface target via descent_limit retry", startY: 67, hitDescentLimit: true },
    { label: "hilltop exit to lower surface target with unconstrained search", startY: 69, hitDescentLimit: false },
  ] as const) {
    const start = { x: -68.5, y: startY, z: -91.5 };
    const surfaceTarget = { x: -100, y: 65, z: -52 };
    const shaftBottom = { x: -68.5, y: 47, z: -70.5 };
    const spatial = createScriptedSpatial();
    const body = createFakeBody({ position: start });
    spatial.setSearch(({ body: { feet }, minY }) => {
      if (hitDescentLimit && minY !== undefined) {
        return { ...searchStatus("NO_PATH_IN_MEMORY"), target: surfaceTarget, reason: "descent_limit" };
      }
      const step = transition("drop", feet, shaftBottom);
      return {
        ...searchStatus("NO_PATH_IN_MEMORY"),
        target: surfaceTarget,
        prefix: {
          atStart: false,
          atTarget: false,
          endpoint: shaftBottom,
          transitions: [step],
          points: [feet, shaftBottom],
          distanceToTarget: 40.63,
        },
      };
    });
    const result = await navigationFor(body, spatial).travelTo({
      delegationId: `mine-exit-no-reentry-${startY}`,
      target: { kind: "feet", position: surfaceTarget },
      arrival: { kind: "near", radius: 2.5, metric: "3d" },
      budget: { maxSearchRuns: 2 },
    });
    assert.notEqual(result.status, "ARRIVED", `${label}: ${result.summary}`);
    assert.equal(result.segments.length, 0, `${label}: must not descend back into shaft`);
    assert.deepEqual(result.lastPosition, start, `${label}: ${result.summary}`);
    if (!hitDescentLimit) {
      assert.match(
        result.diagnostics.join("\n"),
        /skipped downward partial prefix to y=47 below target y=65 \(current y=69\)/,
        label
      );
    }
  }
});

test("NO_PATH names the exact missing footing even when the destination also has a terrain diagnostic", async () => {
  for (const reason of ["missing_support", "column_no_support", "fully observed column has no support within the requested step/drop range"]) {
    const spatial = createScriptedSpatial();
    spatial.setSearch(({ body: { feet }, target }) => ({
      ...searchStatus("NO_PATH_IN_MEMORY"),
      target,
      boundaries: [{ from: feet, to: { x: -0.5, y: 64, z: 0.5 }, status: "BLOCKED", reason }],
    }));
    const body = createFakeBody({ solid: (x, y) => x === -36 && y === 64 || x >= 0 && y === 63 });
    const result = await navigationFor(body, spatial).travelTo({
      delegationId: reason,
      target: { kind: "feet", position: { x: -35.5, y: 64, z: 0.5 } },
    });
    assert.equal(result.status, "NO_PATH", result.summary);
    assert.match(result.summary, /\(-1,63,0\)/);
    assert.match(result.summary, /TARGET_OCCUPIED/);
    assert.doesNotMatch(result.summary, /editAuthorization/);
  }
});

test("ingestion and stance-recording failures stay diagnostics, not arrival claims", async () => {
  const base = createScriptedSpatial();
  const spatial = {
    ...base,
    async ingestSnapshot() {
      throw new Error("ingest unavailable");
    },
    recordMeasuredStance() {
      throw new Error("stance rejected");
    },
  } as unknown as ScriptedSpatial;
  const navigation = navigationFor(undefined, spatial);
  const result = await navigation.travelTo({
    delegationId: "ingest",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 0.5 } },
  });
  assert.equal(result.status, "ARRIVED");
  assert.ok(result.diagnostics.some((line) => line.includes("spatial ingestion failed")));
  assert.ok(result.diagnostics.some((line) => line.includes("measured stance")));
});

test("an unconfirmed landing is not treated as a reached step", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch((request) =>
    Object.freeze({
      ...walkRoute(request.body.feet, 0),
      transitions: Object.freeze([
        transition(
          "step",
          { x: 0.5, y: 64, z: 0.5 },
          { x: 1.5, y: 65, z: 0.5 }
        ),
      ]),
      points: Object.freeze([
        { x: 0.5, y: 64, z: 0.5 },
        { x: 1.5, y: 65, z: 0.5 },
      ]),
    })
  );
  let virtualNow = NAVIGATION_NOW;
  let landingBody: ReturnType<typeof createFakeBody>;
  const navigation = createMinecraftNavigation({
    body: (landingBody = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: eastStep,
      grounded: false,
      press: async () => {
        landingBody.setPosition({ x: 1.5, y: 65, z: 0.5 });
        return receipt("completed", null, "press_keys");
      },
      look: async () => receipt("completed", null, "look"),
    })),
    spatial,
    now: () => virtualNow,
    sleep: async (ms) => {
      virtualNow += ms;
    },
  });
  const result = await navigation.travelTo({
    delegationId: "landing",
    target: { kind: "feet", position: { x: 1.5, y: 65, z: 0.5 } },
    budget: { perSegmentTimeoutMs: 500 },
  });
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.stopReason, "landing_unconfirmed");
});

test("an airborne off-cell landing is unconfirmed, not a deviation", async () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly grounded: boolean;
    readonly expected: string;
  }> = [
    { name: "airborne", grounded: false, expected: "landing_unconfirmed" },
    { name: "grounded", grounded: true, expected: "deviation" },
  ];
  for (const entry of cases) {
    const spatial = createScriptedSpatial();
    spatial.setSearch((request) =>
      Object.freeze({
        ...walkRoute(request.body.feet, 0),
        transitions: Object.freeze([
          transition(
            "step",
            { x: 0.5, y: 64, z: 0.5 },
            { x: 1.5, y: 65, z: 0.5 }
          ),
        ]),
        points: Object.freeze([
          { x: 0.5, y: 64, z: 0.5 },
          { x: 1.5, y: 65, z: 0.5 },
        ]),
      })
    );
    let virtualNow = NAVIGATION_NOW;
    let landingBody: ReturnType<typeof createFakeBody>;
    const navigation = createMinecraftNavigation({
      body: (landingBody = createFakeBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        solid: eastStep,
        grounded: entry.grounded,
        press: async () => {
          // One cell away, outside the near-cell landing tolerance.
          landingBody.setPosition({ x: 2.5, y: 65, z: 0.5 });
          return receipt("completed", null, "press_keys");
        },
        look: async () => receipt("completed", null, "look"),
      })),
      spatial,
      now: () => virtualNow,
      sleep: async (ms) => {
        virtualNow += ms;
      },
    });
    const result = await navigation.travelTo({
      delegationId: `landing-off-cell-${entry.name}`,
      target: { kind: "feet", position: { x: 1.5, y: 65, z: 0.5 } },
      budget: { perSegmentTimeoutMs: 500 },
    });
    assert.equal(result.status, "BLOCKED", entry.name);
    assert.equal(result.stopReason, entry.expected, entry.name);
  }
});

test("a near-cell landing advances and reanchors to the target", async () => {
  const spatial = createScriptedSpatial();
  const start = Object.freeze({ x: 0.5, y: 64, z: 0.5 });
  const target = Object.freeze({ x: 1.5, y: 65, z: 0.5 });
  const reanchor = Object.freeze({ x: 1.0, y: 65, z: 0.5 });
  spatial.setSearch((request) => {
    const from = request.body.feet;
    if (from.x >= 1.8) {
      return routeFrom(from, [transition("walk", from, reanchor)], reanchor);
    }
    return routeFrom(from, [transition("step", from, target)], target);
  });
  let body: ReturnType<typeof createFakeBody>;
  let moves = 0;
  body = createFakeBody({
    position: start,
    solid: eastStep,
    press: async () => {
      body.setPosition({ x: 2.0, y: 65, z: 0.5 });
      return receipt("completed", null, "press_keys");
    },
    move: async () => {
      moves += 1;
      body.setPosition(reanchor);
      return receipt("completed", null, "move_step");
    },
    look: async () => receipt("completed", null, "look"),
  });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "near-cell-reanchor",
    target: { kind: "feet", position: target },
    arrival: { kind: "near", radius: 0.75 },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(moves, 1);
  assert.equal(result.segments[0]?.stopReason, null);
});

test("a long per-segment timeout is clamped to each action's bound", async () => {
  const spatial = createScriptedSpatial();
  const feet = Object.freeze({ x: 0.5, y: 64, z: 0.5 });
  const landing = Object.freeze({ x: 1.5, y: 65, z: 0.5 });
  spatial.setSearch(() =>
    routeFrom(feet, [transition("step", feet, landing)], landing)
  );
  const timeouts: number[] = [];
  let body: ReturnType<typeof createFakeBody>;
  body = createFakeBody({
    position: feet,
    solid: eastStep,
    look: async (request) => {
      timeouts.push(request.timeoutMs ?? 0);
      return receipt("completed", null, "look");
    },
    press: async (request) => {
      timeouts.push(request.timeoutMs ?? 0);
      body.setPosition(landing);
      return receipt("completed", null, "press_keys");
    },
  });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "timeout-clamp",
    target: { kind: "feet", position: landing },
    budget: { perSegmentTimeoutMs: 20_000 },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.ok(timeouts.length >= 2);
  assert.ok(timeouts.every((value) => value <= 15_000));
  assert.equal(timeouts.includes(8_000), true);
  assert.equal(timeouts.includes(15_000), true);
});

test("a long per-segment timeout is clamped for a single-cell walk", async () => {
  const spatial = createScriptedSpatial();
  const feet = Object.freeze({ x: 0.5, y: 64, z: 0.5 });
  const landing = Object.freeze({ x: 1.5, y: 64, z: 0.5 });
  spatial.setSearch(() =>
    routeFrom(feet, [transition("walk", feet, landing)], landing)
  );
  const timeouts: number[] = [];
  let body: ReturnType<typeof createFakeBody>;
  body = createFakeBody({
    position: feet,
    move: async (request) => {
      timeouts.push(request.timeoutMs ?? 0);
      body.setPosition(landing);
      return receipt("completed", null, "move_step");
    },
  });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "timeout-clamp-move",
    target: { kind: "feet", position: landing },
    arrival: { kind: "near", radius: 0.75 },
    budget: { perSegmentTimeoutMs: 20_000 },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.deepEqual(timeouts, [8_000]);
});

test("walk windows receive the segment deadline within the waypoint action bounds", async (t) => {
  for (const [label, budget, expectedTimeout, expectedControl] of [
    ["default", {}, 12_000, 5_000],
    ["smaller caller budget", { perSegmentTimeoutMs: 900 }, 900, 900],
    ["larger caller budget", { perSegmentTimeoutMs: 20_000 }, 15_000, 5_000],
  ] as const) {
    await t.test(label, async () => {
      const target = { x: 4.5, y: 64, z: 0.5 };
      const deadlines: { timeout?: number; control?: number }[] = [];
      const body = createFakeBody({
        walk: async (request) => {
          deadlines.push({ timeout: request.timeoutMs, control: request.maxDurationMs });
          body.setPosition(request.waypoints.at(-1)!);
          return receipt("completed", null, "walk_waypoints", { reached: 4, total: 4 });
        },
      });
      const result = await navigationFor(body).travelTo({
        delegationId: "walk-deadline",
        target: { kind: "feet", position: target },
        budget,
      });
      assert.equal(result.status, "ARRIVED", result.summary);
      assert.deepEqual(deadlines, [{ timeout: expectedTimeout, control: expectedControl }]);
    });
  }
});

test("a failed non-walk action is classified before another segment", async () => {
  const cases: readonly [string, MinecraftActionResult["status"], string][] = [
    ["failed", "failed", "BLOCKED"],
    ["unknown", "unknown", "BLOCKED"],
    ["cancelled", "cancelled", "CANCELLED"],
  ];
  for (const [label, status, expected] of cases) {
    const spatial = createScriptedSpatial();
    spatial.setSearch((request) =>
      Object.freeze({
        ...walkRoute(request.body.feet, 0),
        transitions: Object.freeze([
          transition(
            "step",
            { x: 0.5, y: 64, z: 0.5 },
            { x: 1.5, y: 65, z: 0.5 }
          ),
        ]),
      })
    );
    const navigation = navigationFor(
      createFakeBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        solid: eastStep,
        press: async () => receipt(status, null, "press_keys"),
        look: async () => receipt("completed", null, "look"),
      }),
      spatial
    );
    const result = await navigation.travelTo({
      delegationId: "step-action",
      target: { kind: "feet", position: { x: 1.5, y: 65, z: 0.5 } },
    });
    assert.equal(result.status, expected, label);
    assert.equal(result.segments.length, 1, label);
  }
});

test("explore origin and stop predicates are validated and frozen", async () => {
  const spatial = createScriptedSpatial();
  const navigation = navigationFor(undefined, spatial);
  // Distant (>16m) mismatched origin is still rejected fail-closed.
  const mismatch = await navigation.exploreToward({
    delegationId: "origin",
    direction: "E",
    distance: 4,
    maxLateral: 1,
    origin: { x: 25.5, y: 64, z: 0.5 },
  });
  assert.equal(mismatch.status, "FAILED");
  assert.equal(mismatch.stopReason, "intent_mismatch");
  assert.match(mismatch.summary, /omit origin to start from current position/);

  // Local stale origin (<=16m) auto-reanchors to current feet without failing.
  const reanchoredNav = navigationFor(undefined, createScriptedSpatial());
  const reanchored = await reanchoredNav.exploreToward({
    delegationId: "origin-stale-local",
    direction: "E",
    distance: 2,
    maxLateral: 1,
    origin: { x: 5.5, y: 64, z: 0.5 },
  });
  assert.notEqual(reanchored.status, "FAILED", reanchored.summary);
  assert.ok(
    reanchored.diagnostics.some((line) => line.includes("re-anchored stale explore origin")),
    JSON.stringify(reanchored.diagnostics)
  );

  // Integer block cell matching the current feet stance (0.5, 64, 0.5) must not
  // trigger a spurious intent_mismatch.
  const integerCellNav = navigationFor(undefined, createScriptedSpatial());
  const integerCellOrigin = await integerCellNav.exploreToward({
    delegationId: "origin-integer-cell",
    direction: "E",
    distance: 2,
    maxLateral: 1,
    origin: { x: 0, y: 64, z: 0 },
  });
  assert.notEqual(integerCellOrigin.stopReason, "intent_mismatch", integerCellOrigin.summary);

  const matching = await navigation.exploreToward({
    delegationId: "origin-ok",
    direction: "E",
    distance: 2,
    maxLateral: 1,
    origin: { x: 0.5, y: 64, z: 0.5 },
  });
  assert.notEqual(matching.status, "FAILED", matching.summary);
});

test("until-visible outside its distance bound does not stop the delegation", async () => {
  const spatial = createScriptedSpatial();
  const body = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    visibleEntities: [
      { entityId: "9", type: "cow", distance: 60, position: { x: 60.5, y: 64, z: 0.5 } },
    ],
  });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.exploreToward({
    delegationId: "far-cow",
    direction: "E",
    distance: 2,
    maxLateral: 1,
    stop: { kind: "until-visible", target: "cow", maxDistance: 8 },
  });
  assert.equal(result.status, "STOPPED");
  assert.equal(result.stopReason, "distance_limit");
  assert.equal(result.sighting, null);
});

test("additional explore validation branches fail closed", async () => {
  const navigation = navigationFor();
  const cases: readonly [string, Record<string, unknown>][] = [
    ["distance cap", { delegationId: "d", direction: "E", distance: 3000, maxLateral: 1 }],
    ["lateral cap", { delegationId: "d", direction: "E", distance: 4, maxLateral: 200 }],
    ["negative descent", { delegationId: "d", direction: "E", distance: 4, maxLateral: 1, maxDescent: -1 }],
    ["bad origin", { delegationId: "d", direction: "E", distance: 4, maxLateral: 1, origin: { x: Number.NaN, y: 64, z: 0 } }],
    [
      "bad visible bound",
      {
        delegationId: "d",
        direction: "E",
        distance: 4,
        maxLateral: 1,
        stop: { kind: "until-visible", target: "cow", maxDistance: 0 },
      },
    ],
  ];
  for (const [label, request] of cases) {
    const result = await navigation.exploreToward(request as never);
    assert.equal(result.status, "FAILED", label);
    assert.equal(result.stopReason, "invalid_request", label);
  }
});

test("explore validates vertical limits at the request boundary", async () => {
  const spatial = createScriptedSpatial();
  const navigation = navigationFor(undefined, spatial);
  const request = { delegationId: "explore-limits", direction: "E", distance: 4, maxLateral: 1 } as const;
  const invalid = [
    { input: { descend: true, maxDescent: 4 }, error: "descend=true cannot be combined with maxDescent" },
    { input: { descend: "true" }, error: "descend must be a boolean" },
    ...[-1, 129, Number.NaN, "2"].map(maxAscent => ({
      input: { maxAscent },
      error: "maxAscent must be a finite number in [0, 128]",
    })),
  ];
  for (const { input, error } of invalid) {
    const result = await navigation.exploreToward({ ...request, ...input } as never);
    const label = `${Object.keys(input).join(", ")}=${Object.values(input).join(", ")}`;
    assert.equal(result.status, "FAILED", `${label}: ${result.summary}`);
    assert.equal(result.stopReason, "invalid_request", label);
    assert.ok(result.diagnostics.includes(error), `${label}: ${result.summary}`);
  }
  assert.equal(spatial.calls.search, 0);

  const accepted = await navigation.exploreToward({
    ...request, descend: false, maxDescent: 4, maxAscent: 128,
  });
  assert.equal(accepted.status, "STOPPED", accepted.summary);
  assert.equal(accepted.stopReason, "distance_met", accepted.summary);
  assert.equal(accepted.maxDescent, 4);
  assert.equal(accepted.maxAscent, 128);
});

test("reach-block travel can arrive at geometric reach of the exact block", async () => {
  const spatial = createScriptedSpatial();
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "reach-arrived",
    target: { kind: "reach-block", position: { x: 3, y: 64, z: 0 } },
    arrival: { kind: "reach-block", radius: 4.5 },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(result.stopReason, "arrived");
});

test("a pre-cancelled signal dispatches no search or action", async () => {
  for (const task of ["travel", "explore"] as const) {
    const spatial = createScriptedSpatial();
    const navigation = navigationFor(undefined, spatial);
    const controller = new AbortController();
    controller.abort();
    const result =
      task === "travel"
        ? await navigation.travelTo({
            delegationId: "pre-cancel",
            target: { kind: "feet", position: { x: 8.5, y: 64, z: 0.5 } },
            signal: controller.signal,
          })
        : await navigation.exploreToward({
            delegationId: "pre-cancel",
            direction: "E",
            distance: 8,
            maxLateral: 2,
            signal: controller.signal,
          });
    assert.equal(result.status, "CANCELLED", task);
    assert.equal(spatial.calls.search, 0, task);
    assert.equal(result.actions.length, 0, task);
  }
});

test("a scope change during search or verification blocks the action dispatch", async () => {
  for (const phase of ["search", "verify"] as const) {
    const spatial = createScriptedSpatial();
    const identity = {
      worldIdentity: ADAPTER_WORLD_IDENTITY,
      dimension: "overworld",
      sourceEpoch: EPOCH,
      environmentRevision: "fixture-env:overworld",
    };
    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      identity,
    });
    const change = () => {
      identity.sourceEpoch = EPOCH + 1;
      spatial.setDiagnostics(() => diagnostics({ sourceEpoch: EPOCH + 1 }));
    };
    if (phase === "search") {
      spatial.setSearch((request) => {
        change();
        return walkRoute(request.body.feet, 1, request.target);
      });
    } else {
      spatial.setVerify(() => {
        change();
        return openVerdict();
      });
    }
    const navigation = navigationFor(body, spatial);
    const result = await navigation.travelTo({
      delegationId: `scope-${phase}`,
      target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
    });
    assert.equal(result.status, "FAILED", phase);
    assert.equal(result.stopReason, "scope_changed", phase);
    assert.equal(body.calls.moveStep, 0, phase);
    assert.equal(body.calls.look, 0, phase);
    assert.equal(body.calls.pressKeys, 0, phase);
  }
});

test("distance and action limits are enforced before dispatch", async () => {
  const distanceSpatial = createScriptedSpatial();
  const distanceNavigation = navigationFor(undefined, distanceSpatial);
  const distance = await distanceNavigation.travelTo({
    delegationId: "hard-distance",
    target: { kind: "feet", position: { x: 8.5, y: 64, z: 0.5 } },
    budget: { maxDistance: 0.5 },
  });
  assert.equal(distance.status, "BUDGET_EXHAUSTED");
  assert.equal(distance.stopReason, "maxDistance");
  assert.equal(distance.actions.length, 0);

  const stepSpatial = createScriptedSpatial();
  stepSpatial.setSearch((request) =>
    Object.freeze({
      ...walkRoute(request.body.feet, 0),
      transitions: Object.freeze([
        transition("step", { x: 0.5, y: 64, z: 0.5 }, { x: 1.5, y: 65, z: 0.5 }),
      ]),
    })
  );
  const stepBody = createFakeBody({ solid: eastStep });
  const stepNavigation = navigationFor(stepBody, stepSpatial);
  const actions = await stepNavigation.travelTo({
    delegationId: "hard-actions",
    target: { kind: "feet", position: { x: 1.5, y: 65, z: 0.5 } },
    budget: { maxActions: 1 },
  });
  assert.equal(actions.status, "BUDGET_EXHAUSTED");
  assert.equal(actions.stopReason, "maxActions");
  assert.equal(stepBody.calls.look, 0);
  assert.equal(stepBody.calls.pressKeys, 0);
});

test("cancellation accounting keeps the measured partial displacement", async () => {
  const spatial = createScriptedSpatial();
  const body = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slowMoveMs: 200,
    halfMoveThenWait: true,
  });
  const navigation = navigationFor(body, spatial);
  const running = navigation.travelTo({
    delegationId: "cancel-accounting",
    target: { kind: "feet", position: { x: 10.5, y: 64, z: 0.5 } },
  });
  setTimeout(() => navigation.cancel("audit-cancel"), 40);
  const result = await running;
  assert.equal(result.status, "CANCELLED", result.summary);
  assert.ok(result.budget.used.distance > 0, "partial distance must be charged");
  assert.ok(result.segments.length >= 1);
  assert.ok(result.segments[0]?.measuredTo !== null);
  assert.ok((result.segments[0]?.measuredTo?.x ?? 0) > 0.5);
  assert.equal(result.displacementUnknown, false);
});

test("the last allowed segment can still complete with ARRIVED", async () => {
  const spatial = createScriptedSpatial();
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "last-segment",
    target: { kind: "feet", position: { x: 8.5, y: 64, z: 0.5 } },
    budget: { maxSegments: 1 },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(result.stopReason, "arrived");
  assert.equal(result.budget.used.segments, 1);
});

test("reusing a delegation id without continuation is rejected", async () => {
  const spatial = createScriptedSpatial();
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 }, slowMoveMs: 0 });
  const navigation = navigationFor(body, spatial);
  const first = await navigation.travelTo({
    delegationId: "reused-id",
    target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
    budget: { maxSegments: 1 },
  });
  assert.equal(first.status, "BUDGET_EXHAUSTED");
  const actions = body.calls.walkWaypoints;
  const reused = await navigation.travelTo({
    delegationId: "reused-id",
    target: { kind: "feet", position: { x: 24.5, y: 64, z: 0.5 } },
  });
  assert.equal(reused.status, "FAILED");
  assert.equal(reused.stopReason, "delegation_id_reused");
  assert.equal(body.calls.walkWaypoints, actions);
});

test("an unresolved unknown action locks body control until explicit reconciliation", async () => {
  const spatial = createScriptedSpatial();
  let firstMove = true;
  let body: ReturnType<typeof createFakeBody>;
  const unknown = Object.freeze({
    ...receipt("unknown"),
    effectsKnown: false,
    controlState: Object.freeze({
      keys: Object.freeze([]),
      released: false,
      releaseConfirmed: false,
      unconfirmedKeys: Object.freeze(["forward"]),
    }),
  }) as MinecraftActionResult;
  body = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    move: async () => {
      if (firstMove) {
        firstMove = false;
        return unknown;
      }
      body.setPosition({ x: 1.5, y: 64, z: 0.5 });
      return receipt("completed");
    },
  });
  const navigation = createMinecraftNavigation({
    body,
    spatial,
    now: () => NAVIGATION_NOW,
    reconcileUnknownAction: async ({ actionId }) =>
      actionId === unknown.actionId
        ? { actionId, resolution: "confirmed_stopped" as const }
        : null,
  });
  const first = await navigation.travelTo({
    delegationId: "unknown-1",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 0.5 } },
  });
  assert.equal(first.status, "BLOCKED");
  assert.equal(first.stopReason, "action_unknown");
  assert.equal(first.continuation?.eligible, false);
  assert.equal(navigation.readDiagnostics().unresolvedActionId, unknown.actionId);
  const actions = body.calls.walkWaypoints;

  const blocked = await navigation.travelTo({
    delegationId: "unknown-2",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 0.5 } },
  });
  assert.equal(blocked.status, "BLOCKED");
  assert.equal(blocked.stopReason, "unknown_recovery_required");
  assert.equal(body.calls.walkWaypoints, actions);

  const missing = await navigation.acknowledgeUnknownAction(undefined as never);
  assert.equal(missing.cleared, false);
  assert.equal(missing.reason, "action_id_required");
  const wrong = await navigation.acknowledgeUnknownAction({
    actionId: "not-the-action",
    resolution: "confirmed_stopped",
  });
  assert.equal(wrong.cleared, false);
  const invalid = await navigation.acknowledgeUnknownAction({
    actionId: unknown.actionId,
    resolution: "maybe" as never,
  });
  assert.equal(invalid.cleared, false);
  assert.equal(invalid.reason, "invalid_resolution");
  const stopMissing = await navigation.acknowledgeUnknownAction({
    actionId: unknown.actionId,
    resolution: "effect_confirmed",
  });
  assert.equal(stopMissing.cleared, false);
  assert.equal(stopMissing.reason, "stop_not_confirmed");
  const cleared = await navigation.acknowledgeUnknownAction({
    actionId: unknown.actionId,
    resolution: "confirmed_stopped",
  });
  assert.equal(cleared.cleared, true);
  assert.equal(navigation.readDiagnostics().unresolvedActionId, null);

  const recovered = await navigation.travelTo({
    delegationId: "unknown-3",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 0.5 } },
  });
  assert.equal(recovered.status, "ARRIVED", recovered.summary);
  assert.ok(body.calls.moveStep > actions);
});

test("unknown recovery requires a composition reconciler", async () => {
  const spatial = createScriptedSpatial();
  const body = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    move: async () => receipt("unknown"),
  });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "unknown-no-resolver",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 0.5 } },
  });
  assert.equal(result.status, "BLOCKED");
  const actionId = navigation.readDiagnostics().unresolvedActionId;
  assert.ok(actionId !== null);
  const ack = await navigation.acknowledgeUnknownAction({
    actionId: actionId!,
    resolution: "confirmed_stopped",
  });
  assert.equal(ack.cleared, false);
  assert.equal(ack.reason, "reconciliation_unavailable");
  assert.equal(navigation.readDiagnostics().unresolvedActionId, actionId);
});

test("local_sensor entities alone do not satisfy until-visible", async () => {
  const body = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    cursorTarget: false,
    visibleEntities: [
      { entityId: "7", type: "cow", distance: 3, position: { x: 3.5, y: 64, z: 0.5 } },
    ],
  });
  const navigation = navigationFor(body, createScriptedSpatial());
  const result = await navigation.exploreToward({
    delegationId: "wall-cow",
    direction: "E",
    distance: 2,
    maxLateral: 1,
    stop: { kind: "until-visible", target: "cow", maxDistance: 16 },
  });
  assert.notEqual(result.stopReason, "until_visible");
  assert.equal(result.sighting, null);
});

test("ladder candidates stop cleanly when ladder is disallowed or body lacks climbSegment", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch((request) =>
    Object.freeze({
      ...walkRoute(request.body.feet, 0),
      transitions: Object.freeze([
        transition("ladder", { x: 0.5, y: 64, z: 0.5 }, { x: 0.5, y: 65, z: 0.5 }),
      ]),
    })
  );
  const body = createFakeBody({ solid: eastStep, disableClimbSegment: true });
  const navigation = navigationFor(body, spatial);
  const disallowed = await navigation.travelTo({
    delegationId: "ladder-disallowed",
    target: { kind: "feet", position: { x: 1.5, y: 65, z: 0.5 } },
    allowedModes: ["walk", "step", "drop", "jump"],
  });
  assert.equal(disallowed.status, "BLOCKED");
  assert.equal(disallowed.stopReason, "disallowed_mode:ladder");
  assert.equal(body.calls.moveStep, 0);
  assert.equal(body.calls.pressKeys, 0);

  const missingExecutor = await navigation.travelTo({
    delegationId: "ladder-no-executor",
    target: { kind: "feet", position: { x: 1.5, y: 65, z: 0.5 } },
    allowedModes: ["ladder"],
  });
  assert.equal(missingExecutor.status, "BLOCKED");
  assert.ok(missingExecutor.stopReason.includes("unsupported_segment"), missingExecutor.stopReason);
  assert.equal(body.calls.moveStep, 0);
  assert.equal(body.calls.pressKeys, 0);
});

test("a two-block jump candidate is planned and executed", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch((request) =>
    Object.freeze({
      ...walkRoute(request.body.feet, 0),
      transitions: Object.freeze([
        transition("jump", { x: 0.5, y: 64, z: 0.5 }, { x: 2.5, y: 64, z: 0.5 }),
      ]),
      points: Object.freeze([
        { x: 0.5, y: 64, z: 0.5 },
        { x: 2.5, y: 64, z: 0.5 },
      ]),
    })
  );
  const checks: MinecraftRouteTransitionRequest[] = [];
  spatial.setVerify((request) => {
    checks.push(request);
    return openVerdict();
  });
  let body: ReturnType<typeof createFakeBody>;
  body = createFakeBody({
    position: { x: 0.3, y: 64, z: 0.5 },
    look: async () => receipt("completed", null, "look"),
    press: async () => {
      body.setPosition({ x: 2.3, y: 64, z: 0.5 });
      return receipt("completed", null, "press_keys");
    },
  });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "jump-two",
    target: { kind: "feet", position: { x: 2.3, y: 64, z: 0.5 } },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(result.segments[0]?.kind, "jump");
  const jumpCheck = checks.find((check) => check.kind === "jump");
  assert.ok(jumpCheck);
  assert.equal("plannedFrom" in jumpCheck, false);
  assert.ok(
    Math.abs((jumpCheck?.from.x ?? 0) - 0.3) < 1e-6,
    JSON.stringify(jumpCheck?.from)
  );
});

test("step verification keeps the planned column start", async () => {
  const spatial = createScriptedSpatial();
  const feet = Object.freeze({ x: 0.5, y: 64, z: 0.5 });
  const landing = Object.freeze({ x: 1.5, y: 65, z: 0.5 });
  spatial.setSearch(() =>
    routeFrom(feet, [transition("step", feet, landing)], landing)
  );
  const checks: MinecraftRouteTransitionRequest[] = [];
  spatial.setVerify((request) => {
    checks.push(request);
    return openVerdict();
  });
  let body: ReturnType<typeof createFakeBody>;
  body = createFakeBody({
    position: feet,
    solid: eastStep,
    look: async () => receipt("completed", null, "look"),
    press: async () => {
      body.setPosition(landing);
      return receipt("completed", null, "press_keys");
    },
  });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "step-planned-from",
    target: { kind: "feet", position: landing },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  const stepCheck = checks.find((check) => check.kind === "step");
  assert.ok(stepCheck);
  assert.deepEqual(stepCheck?.plannedFrom, feet);
});

test("a diagonal jump candidate is refused as unsupported geometry", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch((request) =>
    Object.freeze({
      ...walkRoute(request.body.feet, 0),
      transitions: Object.freeze([
        transition(
          "jump",
          { x: 0.5, y: 64, z: 0.5 },
          { x: 1.5, y: 64, z: 1.5 }
        ),
      ]),
      points: Object.freeze([
        { x: 0.5, y: 64, z: 0.5 },
        { x: 1.5, y: 64, z: 1.5 },
      ]),
    })
  );
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "jump-diagonal",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 1.5 } },
  });
  assert.equal(result.status, "BLOCKED", result.summary);
  assert.equal(result.stopReason, "unsupported_segment:jump_geometry");
  assert.equal(result.actions.length, 0);
  assert.equal(result.segments.length, 0);
  assert.equal(spatial.calls.verify, 0);
  assert.equal(body.calls.pressKeys, 0);
});

test("cancellation or epoch change during ingest is not reported as ARRIVED", async () => {
  for (const phase of ["cancel", "epoch", "move"] as const) {
    const spatial = createScriptedSpatial();
    const identity = {
      worldIdentity: ADAPTER_WORLD_IDENTITY,
      dimension: "overworld",
      sourceEpoch: EPOCH,
      environmentRevision: "fixture-env:overworld",
    };
    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      identity,
    });
    if (phase === "move") {
      spatial.setSearch(() => searchStatus("INSUFFICIENT_EVIDENCE"));
    }
    const navigation = navigationFor(body, spatial);
    spatial.setIngest(async () => {
      if (phase === "cancel") {
        navigation.cancel("ingest-cancel");
      } else if (phase === "epoch") {
        identity.sourceEpoch = EPOCH + 1;
        spatial.setDiagnostics(() => diagnostics({ sourceEpoch: EPOCH + 1 }));
      } else {
        body.setPosition({ x: 3.5, y: 64, z: 0.5 });
      }
      return Object.freeze({
        accepted: 1,
        superseded: 0,
        attempted: 1,
        rejected: 0,
        rejections: Object.freeze([]),
        changedSections: 0,
        changedCells: 1,
        gaps: 0,
        ok: true,
      });
    });
    const result = await navigation.travelTo({
      delegationId: `ingest-${phase}`,
      target: { kind: "feet", position: { x: 0.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.notEqual(result.status, "ARRIVED", phase);
    assert.equal(
      result.status,
      phase === "cancel"
        ? "CANCELLED"
        : phase === "epoch"
          ? "FAILED"
          : "INSUFFICIENT_EVIDENCE",
      phase
    );
    if (phase === "epoch") assert.equal(result.stopReason, "scope_changed");
  }
});

test("an explore continuation recovers the frozen origin and rejects changed vertical limits", async () => {
  const spatial = createScriptedSpatial();
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const request = {
    delegationId: "explore-cont",
    direction: "E",
    distance: 16,
    maxLateral: 1,
    maxAscent: 2,
  } as const;
  const first = await navigation.exploreToward({
    ...request,
    budget: { maxSegments: 1 },
  });
  assert.equal(first.status, "BUDGET_EXHAUSTED", first.summary);
  assert.equal(first.continuation?.eligible, true);
  assert.ok((first.lastPosition?.x ?? 0) > 8);
  const continuation = {
    delegationId: "explore-cont",
    extendBudget: { maxSegments: 8 },
  };
  for (const change of [{ maxAscent: 3 }, { descend: true }]) {
    const result = await navigation.exploreToward({ ...request, ...change, continuation });
    const label = JSON.stringify(change);
    assert.equal(result.status, "FAILED", `${label}: ${result.summary}`);
    assert.equal(result.stopReason, "intent_mismatch", label);
    assert.equal(result.actions.length, 0, label);
  }
  const second = await navigation.exploreToward({
    ...request,
    descend: false,
    maxDescent: 8,
    continuation,
  });
  assert.notEqual(second.stopReason, "intent_mismatch", second.summary);
  assert.equal(second.status, "STOPPED", second.summary);
  assert.equal(second.stopReason, "distance_met");
  assert.ok(second.progress.along >= 15.5);
});

test("a retained route candidate is consumed across segments with one search", async () => {
  const spatial = scriptedLongRoute();
  const start = Object.freeze({ x: 0.5, y: 64, z: 0.5 });
  const body = createFakeBody({ position: start });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "retained-route",
    target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(spatial.calls.search, 1);
  assert.equal(result.budget.used.searchRuns, 1);
  assert.deepEqual(
    result.segments.map((segment) => segment.movedHorizontal),
    [16, 4]
  );
});

test("a multi-cell straight run uses one walk window instead of per-cell steps", async () => {
  const spatial = scriptedLongRoute();
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "walk-window",
    target: { kind: "feet", position: { x: 8.5, y: 64, z: 0.5 } },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(body.calls.walkWaypoints, 1);
  assert.equal(body.calls.moveStep, 0);
  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0]?.movedHorizontal, 8);
});

test("a turn-inclusive walk run is one window", async () => {
  const spatial = createScriptedSpatial();
  const feet = Object.freeze({ x: 0.5, y: 64, z: 0.5 });
  spatial.setSearch(() => {
    const east1 = Object.freeze({ x: 1.5, y: 64, z: 0.5 });
    const east2 = Object.freeze({ x: 2.5, y: 64, z: 0.5 });
    const north = Object.freeze({ x: 2.5, y: 64, z: -0.5 });
    const east3 = Object.freeze({ x: 3.5, y: 64, z: -0.5 });
    return routeFrom(
      feet,
      [
        transition("walk", feet, east1),
        transition("walk", east1, east2),
        transition("walk", east2, north),
        transition("walk", north, east3),
      ],
      east3
    );
  });
  const checks: MinecraftRouteTransitionRequest[] = [];
  spatial.setVerify((request) => {
    checks.push(request);
    return openVerdict();
  });
  const body = createFakeBody({ position: feet });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "walk-turn-window",
    target: { kind: "feet", position: { x: 3.5, y: 64, z: -0.5 } },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(body.calls.walkWaypoints, 1);
  assert.equal(body.calls.moveStep, 0);
  assert.equal(result.segments.length, 1);
  assert.equal(spatial.calls.search, 1);
  assert.equal(result.budget.used.verifications, 4);
  assert.ok(
    Math.abs(result.budget.used.distance - 4) < 1e-6,
    JSON.stringify(result.budget.used)
  );
  assert.deepEqual(result.actions[0]?.waypointProgress, { reached: 4, total: 4 });
  assert.ok(
    checks.some(
      (check) =>
        Math.abs(check.from.x - 2.5) < 1e-9 &&
        Math.abs(check.from.z - 0.5) < 1e-9 &&
        Math.abs(check.to.x - 2.5) < 1e-9 &&
        Math.abs(check.to.z + 0.5) < 1e-9
    ),
    JSON.stringify(checks.map((check) => [check.from, check.to]))
  );
});

test("a partial turn window continues from the measured checkpoint", async () => {
  const spatial = createScriptedSpatial();
  const feet = Object.freeze({ x: 0.5, y: 64, z: 0.5 });
  spatial.setSearch(() => {
    const east1 = Object.freeze({ x: 1.5, y: 64, z: 0.5 });
    const east2 = Object.freeze({ x: 2.5, y: 64, z: 0.5 });
    const north = Object.freeze({ x: 2.5, y: 64, z: -0.5 });
    const east3 = Object.freeze({ x: 3.5, y: 64, z: -0.5 });
    return routeFrom(
      feet,
      [
        transition("walk", feet, east1),
        transition("walk", east1, east2),
        transition("walk", east2, north),
        transition("walk", north, east3),
      ],
      east3
    );
  });
  spatial.setVerify((request) => {
    const diagonal =
      Math.abs(request.to.x - request.from.x) > 0.9 &&
      Math.abs(request.to.z - request.from.z) > 0.9;
    return openVerdict(diagonal ? "STALE" : "OPEN");
  });
  const requested: MinecraftNavigationVec3[][] = [];
  let body: ReturnType<typeof createFakeBody>;
  body = createFakeBody({
    position: feet,
    walk: async (request) => {
      requested.push(request.waypoints.map((waypoint) => ({ ...waypoint })));
      const dispatch = requested.length;
      const position =
        dispatch === 1
          ? request.waypoints[1]!
          : request.waypoints[request.waypoints.length - 1]!;
      body.setPosition(position);
      return receipt(
        dispatch === 1 ? "partial" : "completed",
        dispatch === 1 ? "time_limit" : null,
        "walk_waypoints",
        {
          reached: dispatch === 1 ? 2 : request.waypoints.length,
          total: request.waypoints.length,
        }
      );
    },
  });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "walk-turn-partial",
    target: { kind: "feet", position: { x: 3.5, y: 64, z: -0.5 } },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(spatial.calls.search, 1);
  assert.equal(body.calls.walkWaypoints, 2);
  assert.deepEqual(
    result.segments.map((segment) => segment.movedHorizontal),
    [2, 1.41]
  );
  assert.ok(
    Math.abs((result.segments[1]?.from.x ?? 0) - 2.5) < 1e-6 &&
      Math.abs((result.segments[1]?.from.z ?? 0) - 0.5) < 1e-6,
    JSON.stringify(result.segments.map((segment) => segment.from))
  );
  assert.equal(result.actions[0]?.waypointProgress?.reached, 2);
  assert.deepEqual(requested, [
    [
      { x: 1.5, y: 64, z: 0.5 },
      { x: 2.5, y: 64, z: 0.5 },
      { x: 2.5, y: 64, z: -0.5 },
      { x: 3.5, y: 64, z: -0.5 },
    ],
    [
      { x: 2.5, y: 64, z: -0.5 },
      { x: 3.5, y: 64, z: -0.5 },
    ],
  ]);
  assert.equal(result.budget.used.verifications, 6);
});

test("a walk window with no reached checkpoint and no displacement stops", async () => {
  const spatial = scriptedLongRoute();
  const body = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    walk: async (request) =>
      receipt("partial", "time_limit", "walk_waypoints", {
        reached: 0,
        total: request.waypoints.length,
      }),
  });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "walk-window-no-progress",
    target: { kind: "feet", position: { x: 8.5, y: 64, z: 0.5 } },
  });
  assert.equal(result.status, "BLOCKED", result.summary);
  assert.equal(result.stopReason, "no_progress");
  assert.equal(result.segments.length, 1);
});

test("a partial walk window continues from the measured checkpoint", async () => {
  const spatial = scriptedLongRoute();
  const start = Object.freeze({ x: 0.5, y: 64, z: 0.5 });
  const body = bodyWithScriptedWalk(start, (dispatch, waypoints) => {
    if (dispatch === 1) {
      return {
        position: waypoints[2]!,
        reached: 3,
        status: "partial" as const,
        stopReason: "time_limit",
      };
    }
    return {
      position: waypoints[waypoints.length - 1]!,
      reached: waypoints.length,
    };
  });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "walk-partial",
    target: { kind: "feet", position: { x: 8.5, y: 64, z: 0.5 } },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(spatial.calls.search, 1);
  assert.deepEqual(
    result.segments.map((segment) => segment.movedHorizontal),
    [3, 5]
  );
  assert.ok(
    Math.abs((result.segments[1]?.from.x ?? 0) - 3.5) < 1e-6,
    JSON.stringify(result.segments.map((segment) => segment.from))
  );
  assert.equal(result.segments[0]?.stopReason, "time_limit");
});

test("a completed window without progress advances no checkpoint", async () => {
  const spatial = scriptedLongRoute();
  const start = Object.freeze({ x: 0.5, y: 64, z: 0.5 });
  let dispatch = 0;
  let body: ReturnType<typeof createFakeBody>;
  body = createFakeBody({
    position: start,
    walk: async (request) => {
      dispatch += 1;
      if (dispatch === 1) {
        body.setPosition(request.waypoints[2]!);
        return receipt("completed", null, "walk_waypoints");
      }
      body.setPosition(request.waypoints[request.waypoints.length - 1]!);
      return receipt("completed", null, "walk_waypoints", {
        reached: request.waypoints.length,
        total: request.waypoints.length,
      });
    },
  });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "walk-window-no-progress-field",
    target: { kind: "feet", position: { x: 8.5, y: 64, z: 0.5 } },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(spatial.calls.search, 2);
  assert.deepEqual(
    result.segments.map((segment) => segment.movedHorizontal),
    [3, 5]
  );
});

test("timed-out walk windows resume only from measured progress within the delegation deadline", async (t) => {
  const start = { x: 0.5, y: 64, z: 0.5 };
  const target = { ...start, x: 30.5 };
  for (const [label, measuredX, reached, elapsedMs, status, expectedNearEnd] of [
    ["18 of 30 rolling waypoints", 18.5, 18, 12_000, "ARRIVED", []],
    ["23 of 30 rolling waypoints", 23.5, 23, 12_000, "ARRIVED", [23.5]],
    ["one checkpoint and 1.5 blocks", 2, 1, 12_000, "ARRIVED"],
    ["two checkpoints before sliding back", 1.9, 2, 12_000, "ARRIVED"],
    ["one checkpoint under 1.5 blocks", 1.9, 1, 12_000, "TIMEOUT"],
    ["no movement", 0.5, 0, 12_000, "TIMEOUT"],
    ["no readable feet", null, 18, 12_000, "TIMEOUT"],
    ["wall clock exhausted", 18.5, 18, 30_000, "TIMEOUT"],
  ] as const) {
    await t.test(label, async () => {
      let now = NAVIGATION_NOW;
      const nearEnd: number[] = [];
      const body = createFakeBody({
        position: start,
        walk: async (request: MinecraftWalkContinuationRequest) => {
          const waypoints = [...request.waypoints];
          let next = await request.nextWindow?.();
          while (next?.length) {
            waypoints.push(...next);
            next = await request.nextWindow?.();
          }
          if (body.calls.walkWaypoints === 1) {
            now += elapsedMs;
            body.setPosition({ ...start, x: measuredX ?? NaN });
            return receipt(reached === 0 ? "cancelled" : "partial", "timeout", "walk_waypoints", {
              reached, total: waypoints.length,
            });
          }
          body.setPosition(waypoints.at(-1)!);
          return receipt("completed", null, "walk_waypoints", { reached: waypoints.length, total: waypoints.length });
        },
      });
      const result = await navigationFor(body, scriptedLongRoute(), () => now).travelTo({
        delegationId: "walk-timeout",
        target: { kind: "feet", position: target },
        budget: { maxWallTimeMs: 30_000, maxSearchRuns: 1 },
        onProgress: (progress) => nearEnd.push(progress.position.x),
      });
      assert.equal(result.status, status, result.summary);
      assert.equal(result.segments[0]?.stopReason, "timeout");
      assert.equal(result.segments[0]?.measuredTo?.x ?? null, measuredX);
      assert.deepEqual(result.actions[0]?.waypointProgress, { reached, total: 30 });
      if (status === "ARRIVED") {
        assert.equal(result.segments[1]?.from.x, measuredX);
        assert.deepEqual(result.lastPosition, target);
        assert.equal(result.budget.used.replans, 0);
        if (expectedNearEnd !== undefined) assert.deepEqual(nearEnd, expectedNearEnd);
      } else {
        assert.equal(result.stopReason, "action_timeout");
        assert.equal(result.actions.length, 1);
        assert.deepEqual(nearEnd, []);
      }
    });
  }
});

test("walk window stop reasons map to delegation statuses", async () => {
  const cases: readonly [string, string, string][] = [
    ["position_unreadable", "measure_unavailable", "BLOCKED"],
    ["aborted", "cancelled", "CANCELLED"],
    ["timeout", "action_timeout", "TIMEOUT"],
    ["shutdown", "shutdown", "BLOCKED"],
    ["connection_lost", "connection_lost", "BLOCKED"],
    ["environment_changed", "environment_changed", "BLOCKED"],
    ["landing_unconfirmed", "blocked", "BLOCKED"],
    ["hazard", "blocked", "BLOCKED"],
    ["edge", "blocked", "BLOCKED"],
    ["terrain_unknown", "blocked", "BLOCKED"],
  ];
  for (const [actionStop, expectedStop, expectedStatus] of cases) {
    const spatial = scriptedLongRoute();
    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      walk: async (request) =>
        receipt("partial", actionStop, "walk_waypoints", {
          reached: actionStop === "timeout" ? 0 : 4,
          total: request.waypoints.length,
        }),
    });
    const navigation = navigationFor(body, spatial);
    const result = await navigation.travelTo({
      delegationId: `walk-window-${actionStop}`,
      target: { kind: "feet", position: { x: 8.5, y: 64, z: 0.5 } },
    });
    assert.equal(result.status, expectedStatus, actionStop);
    assert.equal(result.stopReason, expectedStop, actionStop);
    assert.equal(result.segments.length, 1, actionStop);
  }
});

test("a cancelled window keeps a connection or environment cause", async () => {
  for (const cause of ["shutdown", "connection_lost", "environment_changed"]) {
    const spatial = scriptedLongRoute();
    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      walk: async () => receipt("cancelled", cause, "walk_waypoints"),
    });
    const navigation = navigationFor(body, spatial);
    const result = await navigation.travelTo({
      delegationId: `walk-window-cause-${cause}`,
      target: { kind: "feet", position: { x: 8.5, y: 64, z: 0.5 } },
    });
    assert.equal(result.status, "BLOCKED", cause);
    assert.equal(result.stopReason, cause);
    assert.equal(result.actions.length, 1);
  }
});

test("an exhausted search budget only blocks the next search, not a retained route", async () => {
  const spatial = scriptedLongRoute();
  const start = Object.freeze({ x: 0.5, y: 64, z: 0.5 });
  const body = createFakeBody({ position: start });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "retained-search-budget",
    target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
    budget: { maxSearchRuns: 1 },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(result.budget.used.searchRuns, 1);
  assert.equal(result.segments.length, 2);
});

test("a new search after the retained route is consumed is blocked by its own budget", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch((request) =>
    walkRoute(request.body.feet, 8, request.target)
  );
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "route-consumed",
    target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
    budget: { maxSearchRuns: 1 },
  });
  assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
  assert.equal(result.stopReason, "maxSearchRuns");
  assert.equal(result.budget.used.searchRuns, 1);
  assert.equal(result.segments.length, 1);
  assert.ok((result.lastPosition?.x ?? 0) > 8);
});

test("the cursor advances by measured checkpoints, not by planned steps", async () => {
  const spatial = scriptedLongRoute();
  const start = Object.freeze({ x: 0.5, y: 64, z: 0.5 });
  const body = bodyWithScriptedWalk(start, (dispatch, waypoints) => ({
    position:
      dispatch === 1 ? waypoints[6]! : waypoints[waypoints.length - 1]!,
    reached: dispatch === 1 ? 7 : waypoints.length,
  }));
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "measured-cursor",
    target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(spatial.calls.search, 1);
  assert.deepEqual(
    result.segments.map((segment) => segment.movedHorizontal),
    [7, 8, 5]
  );
  assert.ok(
    Math.abs((result.segments[1]?.from.x ?? 0) - 7.5) < 1e-6,
    JSON.stringify(result.segments.map((segment) => segment.from))
  );
});

test("each exhausted search resource blocks only the next search", async () => {
  const cases: readonly [
    string,
    {
      readonly budget: Partial<MinecraftNavigationBudget>;
      readonly result: MinecraftRouteSearchResult;
    }
  ][] = [
    ["maxSearchNodes", { budget: { maxSearchNodes: 8 }, result: walkRoute({ x: 0.5, y: 64, z: 0.5 }, 8) }],
    ["maxSearchEdges", { budget: { maxSearchEdges: 8 }, result: walkRoute({ x: 0.5, y: 64, z: 0.5 }, 8) }],
    ["maxSurfaceReads", { budget: { maxSurfaceReads: 8 }, result: walkRoute({ x: 0.5, y: 64, z: 0.5 }, 8) }],
  ];
  for (const [field, scenario] of cases) {
    const spatial = createScriptedSpatial();
    spatial.setSearch(() => scenario.result);
    const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
    const navigation = navigationFor(body, spatial);
    const result = await navigation.travelTo({
      delegationId: `search-budget-${field}`,
      target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
      budget: scenario.budget,
    });
    assert.equal(result.status, "BUDGET_EXHAUSTED", `${field}: ${result.summary}`);
    assert.equal(result.stopReason, field, field);
    assert.equal(result.segments.length, 1, field);
    assert.equal(spatial.calls.search, 1, field);
  }
});

test("an exhausted section budget still passes a positive per-search cap", async () => {
  const spatial = createScriptedSpatial();
  const sectionBudgets: (number | undefined)[] = [];
  let searches = 0;
  spatial.setSearch((request) => {
    searches += 1;
    sectionBudgets.push(request.budget?.maxSections);
    const remaining = Math.round(request.target.x - request.body.feet.x);
    return Object.freeze({
      ...walkRoute(request.body.feet, Math.min(8, remaining), request.target),
      ...(searches === 1
        ? {
            preparation: Object.freeze({
              requested: 1,
              prepared: 1,
              alreadyResident: 0,
              noRecord: 0,
              notReady: 0,
              evicted: 0,
              failed: false,
              capacity: null,
            }),
          }
        : {}),
    });
  });
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "resident-search",
    target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
    budget: { maxSections: 1 },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(spatial.calls.search, 3);
  assert.equal(sectionBudgets[1], 1);
  assert.equal(result.budget.used.sectionsPrepared, 1);
});

test("the replan budget allows only a bounded number of prefix searches", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch((request) =>
    prefixRoute(
      request.body.feet,
      Math.min(
        2,
        Math.round(request.target.x - request.body.feet.x)
      ),
      request.target
    )
  );
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "prefix-replans",
    target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
    budget: { maxReplans: 2 },
  });
  assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
  assert.equal(result.stopReason, "maxReplans");
  assert.equal(result.budget.used.replans, 2);
  assert.equal(spatial.calls.search, 2);
  assert.equal(result.segments.length, 2);
  assert.ok((result.lastPosition?.x ?? 0) > 4);
});

test("a completed window advances by its checkpoints when the measured stance is short", async () => {
  const spatial = scriptedLongRoute();
  const start = Object.freeze({ x: 0.5, y: 64, z: 0.5 });
  const body = bodyWithScriptedWalk(start, (dispatch, waypoints) => {
    const last = waypoints[waypoints.length - 1]!;
    return {
      position:
        dispatch === 1
          ? { x: last.x - 0.15, y: last.y, z: last.z }
          : last,
      reached: waypoints.length,
    };
  });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "cross-section",
    target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
    arrival: { kind: "near", radius: 0.3, metric: "3d" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(spatial.calls.search, 1);
  assert.deepEqual(
    result.segments.map((segment) => segment.movedHorizontal),
    [7.85, 8, 4]
  );
  assert.ok(
    Math.abs((result.segments[1]?.from.x ?? 0) - 8.35) < 1e-6,
    JSON.stringify(result.segments.map((segment) => segment.from))
  );
});

test("a measured stance outside the reconnect band discards the retained route", async () => {
  const spatial = scriptedLongRoute();
  const body = bodyWithScriptedWalk(
    { x: 0.5, y: 64, z: 0.5 },
    (dispatch, waypoints) => {
      const last = waypoints[waypoints.length - 1]!;
      return {
        position:
          dispatch === 1
            ? { x: last.x, y: last.y, z: last.z + 0.8 }
            : last,
        reached: waypoints.length,
      };
    }
  );
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "reanchor",
    target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
    arrival: { kind: "near", radius: 1.5, metric: "3d" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(spatial.calls.search, 2);
  assert.ok(
    Math.abs((result.lastPosition?.z ?? 0) - 1.3) < 1e-6,
    JSON.stringify(result.lastPosition)
  );
});

test("a retained suffix is discarded when its live verification fails", async () => {
  const spatial = scriptedLongRoute();
  let verdicts = 0;
  spatial.setVerify(() => {
    verdicts += 1;
    return openVerdict(verdicts <= 8 ? "OPEN" : "STALE");
  });
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "retained-invalidated",
    target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
    budget: { maxReplans: 2 },
  });
  assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
  assert.equal(result.stopReason, "maxReplans");
  assert.equal(spatial.calls.search, 2);
  assert.equal(result.segments.length, 1);
  assert.ok(
    result.diagnostics.some((entry) => entry.includes("route invalidated")),
    JSON.stringify(result.diagnostics)
  );
});

test("a missing diagonal side column is sampled and retried once", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch(() =>
    perpendicularPair(
      { x: 0.5, y: 64, z: 0.5 },
      { x: 1, z: 0 },
      { x: 0, z: 1 },
      { x: 1.5, y: 64, z: 1.5 }
    )
  );
  let diagonalChecks = 0;
  spatial.setVerify((request) => {
    const diagonal =
      Math.abs(request.to.x - request.from.x) > 0.9 &&
      Math.abs(request.to.z - request.from.z) > 0.9;
    if (!diagonal) return openVerdict();
    diagonalChecks += 1;
    return openVerdict(diagonalChecks === 1 ? "STALE" : "OPEN");
  });
  const base = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const { body, sampled, optionsSeen } = bodyRecordingSamples(base);
  const navigation = createMinecraftNavigation({
    body,
    spatial,
    now: () => NAVIGATION_NOW,
  });
  const result = await navigation.travelTo({
    delegationId: "diagonal-sample",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 1.5 } },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(diagonalChecks, 2);
  const cells = sampled.filter(
    (entry): entry is readonly MinecraftNavigationVec3[] => entry !== undefined
  );
  assert.ok(cells.length >= 1);
  assert.ok(
    cells.some((entry) =>
      entry.some(
        (cell) => cell.x === 1 && cell.y === 64 && cell.z === 0
      )
    ),
    JSON.stringify(cells)
  );
  assert.ok(
    cells.some((entry) =>
      entry.some(
        (cell) => cell.x === 0 && cell.y === 64 && cell.z === 1
      )
    ),
    JSON.stringify(cells)
  );
  assert.ok(
    cells.some((entry) =>
      entry.some(
        (cell) => cell.x === 1 && cell.y === 65 && cell.z === 0
      )
    ),
    "head cell"
  );
  assert.ok(
    cells.some((entry) =>
      entry.some(
        (cell) => cell.x === 1 && cell.y === 63 && cell.z === 0
      )
    ),
    "support cell"
  );
  assert.ok(cells.every((entry) => entry.length <= 16));
  assert.ok(
    cells.some((entry) =>
      entry.some(
        (cell) => cell.x === 0 && cell.y === 65 && cell.z === 1
      )
    ),
    "second head cell"
  );
  assert.ok(
    cells.some((entry) =>
      entry.some(
        (cell) => cell.x === 0 && cell.y === 63 && cell.z === 1
      )
    ),
    "second support cell"
  );
  assert.ok(
    optionsSeen
      .filter((options) => options?.sampleCells !== undefined)
      .every((options) => options?.navigationSampleRadius === undefined),
    "the targeted sample must not add a proximity radius"
  );
  assert.ok(
    cells.some((entry) =>
      entry.some(
        (cell) => cell.x === 1 && cell.y === 64 && cell.z === 1
      )
    ),
    "destination cell"
  );
  assert.ok(
    cells.every((entry) =>
      entry.every(
        (cell) =>
          Number.isInteger(cell.x) &&
          Number.isInteger(cell.y) &&
          Number.isInteger(cell.z)
      )
    )
  );
});

test("an unknown diagonal is sampled and retried once", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch(() =>
    perpendicularPair(
      { x: 0.5, y: 64, z: 0.5 },
      { x: 1, z: 0 },
      { x: 0, z: 1 },
      { x: 1.5, y: 64, z: 1.5 }
    )
  );
  let diagonalChecks = 0;
  spatial.setVerify((request) => {
    const diagonal =
      Math.abs(request.to.x - request.from.x) > 0.9 &&
      Math.abs(request.to.z - request.from.z) > 0.9;
    if (!diagonal) return openVerdict();
    diagonalChecks += 1;
    return openVerdict(diagonalChecks === 1 ? "UNKNOWN" : "OPEN");
  });
  const base = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const { body, sampled } = bodyRecordingSamples(base);
  const navigation = createMinecraftNavigation({
    body,
    spatial,
    now: () => NAVIGATION_NOW,
  });
  const result = await navigation.travelTo({
    delegationId: "diagonal-unknown-sample",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 1.5 } },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(diagonalChecks, 2);
  assert.ok(sampled.some((entry) => entry !== undefined && entry.length > 0));
});

test("a failed diagonal sample falls back without a retry", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch(() =>
    perpendicularPair(
      { x: 0.5, y: 64, z: 0.5 },
      { x: 1, z: 0 },
      { x: 0, z: 1 },
      { x: 1.5, y: 64, z: 1.5 }
    )
  );
  let diagonalChecks = 0;
  spatial.setVerify((request) => {
    const diagonal =
      Math.abs(request.to.x - request.from.x) > 0.9 &&
      Math.abs(request.to.z - request.from.z) > 0.9;
    if (!diagonal) return openVerdict();
    diagonalChecks += 1;
    return openVerdict("STALE");
  });
  const base = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const body = {
    ...base,
    captureSnapshot: (options?: {
      readonly sampleCells?: readonly MinecraftNavigationVec3[];
    }) => {
      if (options?.sampleCells !== undefined) {
        throw new Error("sample failed");
      }
      return base.captureSnapshot(options);
    },
  };
  const navigation = createMinecraftNavigation({
    body,
    spatial,
    now: () => NAVIGATION_NOW,
  });
  const result = await navigation.travelTo({
    delegationId: "diagonal-sample-failed",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 1.5 } },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(diagonalChecks, 1);
  assert.ok(
    result.diagnostics.some((entry) =>
      entry.includes("diagonal evidence sample failed")
    ),
    JSON.stringify(result.diagnostics)
  );
});

test("a known diagonal obstruction is not sampled", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch(() =>
    perpendicularPair(
      { x: 0.5, y: 64, z: 0.5 },
      { x: 1, z: 0 },
      { x: 0, z: 1 },
      { x: 1.5, y: 64, z: 1.5 }
    )
  );
  spatial.setVerify((request) => {
    const diagonal =
      Math.abs(request.to.x - request.from.x) > 0.9 &&
      Math.abs(request.to.z - request.from.z) > 0.9;
    return openVerdict(diagonal ? "BLOCKED" : "OPEN");
  });
  const base = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const { body, optionsSeen } = bodyRecordingSamples(base);
  const navigation = createMinecraftNavigation({
    body,
    spatial,
    now: () => NAVIGATION_NOW,
  });
  const result = await navigation.travelTo({
    delegationId: "diagonal-blocked-no-sample",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 1.5 } },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(
    optionsSeen.filter(options => options?.sampleCells !== undefined && options.radius !== 0).length,
    0
  );
});

test("diagonal sampling does not retry when evidence is unchanged", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch(() =>
    perpendicularPair(
      { x: 0.5, y: 64, z: 0.5 },
      { x: 1, z: 0 },
      { x: 0, z: 1 },
      { x: 1.5, y: 64, z: 1.5 }
    )
  );
  let diagonalChecks = 0;
  spatial.setVerify((request) => {
    const diagonal =
      Math.abs(request.to.x - request.from.x) > 0.9 &&
      Math.abs(request.to.z - request.from.z) > 0.9;
    if (!diagonal) return openVerdict();
    diagonalChecks += 1;
    return openVerdict("STALE");
  });
  spatial.setIngest(async () =>
    Object.freeze({
      accepted: 1,
      superseded: 0,
      attempted: 1,
      rejected: 0,
      rejections: Object.freeze([]),
      changedSections: 0,
      changedCells: 0,
      gaps: 0,
      ok: true,
    })
  );
  const base = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const { body, sampled, optionsSeen } = bodyRecordingSamples(base);
  const navigation = createMinecraftNavigation({
    body,
    spatial,
    now: () => NAVIGATION_NOW,
  });
  const result = await navigation.travelTo({
    delegationId: "diagonal-sample-unchanged",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 1.5 } },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(diagonalChecks, 1);
  assert.equal(body.calls.walkWaypoints, 1);
  assert.equal(body.calls.moveStep, 0);
  assert.ok(sampled.some((entry) => entry !== undefined && entry.length > 0));
});

test("an orthogonal pair is synthesized into a verified diagonal", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch(() =>
    perpendicularPair(
      { x: 0.5, y: 64, z: 0.5 },
      { x: 1, z: 0 },
      { x: 0, z: 1 },
      { x: 1.5, y: 64, z: 1.5 }
    )
  );
  const checks: MinecraftRouteTransitionRequest[] = [];
  spatial.setVerify((request) => {
    checks.push(request);
    return openVerdict();
  });
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "diagonal-synthesis",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 1.5 } },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(result.segments.length, 1);
  assert.ok(
    Math.abs((result.segments[0]?.movedHorizontal ?? 0) - Math.SQRT2) < 0.01,
    JSON.stringify(result.segments)
  );
  assert.equal(
    checks.filter(
      (check) =>
        Math.abs(check.to.x - check.from.x) > 0.9 &&
        Math.abs(check.to.z - check.from.z) > 0.9
    ).length,
    1,
    JSON.stringify(checks.map((check) => [check.from, check.to]))
  );
  assert.equal(spatial.calls.search, 1);
  assert.equal(result.budget.used.verifications, 1);
});

test("a merged plan skips only the synthesized edge and verifies the follow-up", async () => {
  const spatial = createScriptedSpatial();
  const feet = { x: 0.5, y: 64, z: 0.5 };
  const first = Object.freeze({ x: 1.5, y: 64, z: 0.5 });
  const second = Object.freeze({ x: 1.5, y: 64, z: 1.5 });
  const third = Object.freeze({ x: 2.5, y: 64, z: 2.5 });
  spatial.setSearch(() =>
    routeFrom(
      feet,
      [
        transition("walk", feet, first),
        transition("walk", first, second),
        transition("walk", second, third),
      ],
      third
    )
  );
  const checks: MinecraftRouteTransitionRequest[] = [];
  spatial.setVerify((request) => {
    checks.push(request);
    return openVerdict();
  });
  const body = createFakeBody({ position: feet });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "diagonal-merged",
    target: { kind: "feet", position: { x: 2.5, y: 64, z: 2.5 } },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0]?.movedHorizontal, 2.83);
  assert.equal(result.budget.used.verifications, 2);
  assert.equal(
    checks.filter(
      (check) =>
        Math.abs(check.to.x - check.from.x) > 0.9 &&
        Math.abs(check.to.z - check.from.z) > 0.9
    ).length,
    2
  );
});

test("a synthesized diagonal reuses its verification under a tight budget", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch(() =>
    perpendicularPair(
      { x: 0.5, y: 64, z: 0.5 },
      { x: 1, z: 0 },
      { x: 0, z: 1 },
      { x: 1.5, y: 64, z: 1.5 }
    )
  );
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "diagonal-verification-budget",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 1.5 } },
    arrival: { kind: "exact" },
    budget: { maxVerifications: 1 },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(result.segments.length, 1);
  assert.equal(result.budget.used.verifications, 1);
});

test("a retained corner rolls as one turn window without a boundary release", async () => {
  const spatial = createScriptedSpatial();
  const feet = { x: 0.5, y: 64, z: 0.5 };
  spatial.setSearch(() => {
    const transitions: MinecraftRouteTransition[] = [];
    let from: MinecraftNavigationVec3 = feet;
    for (let index = 1; index <= 8; index += 1) {
      const to = Object.freeze({ x: feet.x + index, y: 64, z: 0.5 });
      transitions.push(transition("walk", from, to));
      from = to;
    }
    const north = Object.freeze({ x: 8.5, y: 64, z: -0.5 });
    const east = Object.freeze({ x: 9.5, y: 64, z: -0.5 });
    transitions.push(transition("walk", from, north));
    transitions.push(transition("walk", north, east));
    return routeFrom(feet, transitions, east);
  });
  const checks: MinecraftRouteTransitionRequest[] = [];
  spatial.setVerify((request) => {
    checks.push(request);
    return openVerdict();
  });
  const body = createFakeBody({ position: feet });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "diagonal-retained-suffix",
    target: { kind: "feet", position: { x: 9.5, y: 64, z: -0.5 } },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  // The next verified window rolls the corner as two turn waypoints, so the
  // eight-cell approach and the turn commit as one continuous segment. The
  // diagonal-synthesis optimization remains covered by the preceding tests
  // for windows that are planned without a rolling provider.
  assert.equal(result.segments.length, 1);
  assert.ok(
    Math.abs((result.segments[0]?.movedHorizontal ?? 0) - Math.hypot(9, 1)) <
      0.01
  );
  assert.ok(
    checks.some(
      (check) =>
        Math.abs(check.from.x - 8.5) < 1e-9 &&
        Math.abs(check.from.z - 0.5) < 1e-9 &&
        Math.abs(check.to.x - 8.5) < 1e-9 &&
        Math.abs(check.to.z + 0.5) < 1e-9
    ),
    JSON.stringify(checks.map((check) => [check.from, check.to]))
  );
  assert.ok(
    checks.some(
      (check) =>
        Math.abs(check.from.x - 8.5) < 1e-9 &&
        Math.abs(check.from.z + 0.5) < 1e-9 &&
        Math.abs(check.to.x - 9.5) < 1e-9 &&
        Math.abs(check.to.z + 0.5) < 1e-9
    ),
    JSON.stringify(checks.map((check) => [check.from, check.to]))
  );
});

test("synthesis keeps integer route endpoints after a fractional measured step", async () => {
  const spatial = createScriptedSpatial();
  const feet = Object.freeze({ x: 0.5, y: 64, z: 0.5 });
  spatial.setSearch(() => {
    const transitions: MinecraftRouteTransition[] = [];
    let from: MinecraftNavigationVec3 = feet;
    for (let index = 1; index <= 8; index += 1) {
      const to = Object.freeze({ x: feet.x + index, y: 64, z: 0.5 });
      transitions.push(transition("walk", from, to));
      from = to;
    }
    const north = Object.freeze({ x: 8.5, y: 64, z: -0.5 });
    const east = Object.freeze({ x: 9.5, y: 64, z: -0.5 });
    transitions.push(transition("walk", from, north));
    transitions.push(transition("walk", north, east));
    return routeFrom(feet, transitions, east);
  });
  const checks: MinecraftRouteTransitionRequest[] = [];
  spatial.setVerify((request) => {
    checks.push(request);
    return openVerdict();
  });
  let body: ReturnType<typeof createFakeBody>;
  body = createFakeBody({
    position: feet,
    walk: async (request) => {
      const last = request.waypoints[request.waypoints.length - 1]!;
      body.setPosition({ x: last.x - 0.15, y: last.y, z: last.z });
      return receipt("completed", null, "walk_waypoints", {
        reached: request.waypoints.length,
        total: request.waypoints.length,
      });
    },
  });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "diagonal-fractional",
    target: { kind: "feet", position: { x: 9.5, y: 64, z: -0.5 } },
    arrival: { kind: "near", radius: 0.3, metric: "3d" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.deepEqual(
    result.segments.map((segment) => segment.movedHorizontal),
    [7.85, 1.41]
  );
  assert.ok(
    checks.some(
      (check) =>
        Math.abs(check.from.x - 8.35) < 1e-6 &&
        Math.abs(check.from.z - 0.5) < 1e-6 &&
        Math.abs(check.to.x - 9.35) < 1e-6 &&
        Math.abs(check.to.z + 0.5) < 1e-6
    ),
    JSON.stringify(checks.map((check) => [check.from, check.to]))
  );
});

test("a rejected diagonal falls back to the original orthogonal steps", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch(() =>
    perpendicularPair(
      { x: 0.5, y: 64, z: 0.5 },
      { x: 1, z: 0 },
      { x: 0, z: 1 },
      { x: 1.5, y: 64, z: 1.5 }
    )
  );
  spatial.setVerify((request) => {
    const diagonal =
      Math.abs(request.to.x - request.from.x) > 0.9 &&
      Math.abs(request.to.z - request.from.z) > 0.9;
    return openVerdict(diagonal ? "STALE" : "OPEN");
  });
  const requested: MinecraftNavigationVec3[][] = [];
  let body: ReturnType<typeof createFakeBody>;
  body = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    walk: async (request) => {
      requested.push(request.waypoints.map((waypoint) => ({ ...waypoint })));
      const last = request.waypoints[request.waypoints.length - 1]!;
      body.setPosition(last);
      return receipt("completed", null, "walk_waypoints", {
        reached: request.waypoints.length,
        total: request.waypoints.length,
      });
    },
  });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "diagonal-fallback",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 1.5 } },
    arrival: { kind: "exact" },
    budget: { maxVerifications: 2 },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(result.segments.length, 1);
  assert.deepEqual(requested, [
    [
      { x: 1.5, y: 64, z: 0.5 },
      { x: 1.5, y: 64, z: 1.5 },
    ],
  ]);
  assert.equal(body.calls.walkWaypoints, 1);
  assert.equal(body.calls.moveStep, 0);
  assert.equal(result.budget.used.verifications, 2);
  assert.equal(spatial.calls.search, 1);
});

test("synthesis requires two same-height unit orthogonal walks", async () => {
  const feet = { x: 0.5, y: 64, z: 0.5 };
  const cases: readonly [
    string,
    readonly [MinecraftRouteTransition, MinecraftRouteTransition]
  ][] = [
    [
      "non-walk",
      [
        transition("step", feet, { x: 1.5, y: 65, z: 0.5 }),
        transition("walk", { x: 1.5, y: 65, z: 0.5 }, { x: 1.5, y: 65, z: 1.5 }),
      ],
    ],
    [
      "vertical walk",
      [
        transition("walk", feet, { x: 1.5, y: 65, z: 0.5 }),
        transition("walk", { x: 1.5, y: 65, z: 0.5 }, { x: 1.5, y: 65, z: 1.5 }),
      ],
    ],
  ];
  for (const [label, transitions] of cases) {
    const spatial = createScriptedSpatial();
    const target = transitions[0].to;
    spatial.setSearch(() => routeFrom(feet, transitions, target));
    const checks: MinecraftRouteTransitionRequest[] = [];
    spatial.setVerify((request) => {
      checks.push(request);
      return openVerdict();
    });
    const body = createFakeBody({ position: feet, solid: eastStep });
    const navigation = navigationFor(body, spatial);
    const result = await navigation.travelTo({
      delegationId: `synthesis-shape-${label}`,
      target: { kind: "feet", position: target },
      budget: { maxSegments: 1 },
    });
    assert.equal(spatial.calls.search, 1, label);
    assert.equal(
      checks.filter(
        (check) =>
          Math.abs(check.to.x - check.from.x) > 0.9 &&
          Math.abs(check.to.z - check.from.z) > 0.9
      ).length,
      0,
      `${label}: ${result.summary}`
    );
  }
});

test("a diagonal inside the explore corridor is synthesized", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch((request) => {
    // Real routes sit on the half-block cell grid.
    const x = Math.round(request.body.feet.x - 0.5) + 0.5;
    const z = Math.round(request.body.feet.z - 0.5) + 0.5;
    return perpendicularPair(
      { x, y: request.body.feet.y, z },
      { x: 1, z: 0 },
      { x: 0, z: 1 },
      { x: x + 1, y: request.body.feet.y, z: z + 1 }
    );
  });
  const checks: MinecraftRouteTransitionRequest[] = [];
  spatial.setVerify((request) => {
    checks.push(request);
    return openVerdict();
  });
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.exploreToward({
    delegationId: "diagonal-corridor-pass",
    direction: "SE",
    distance: 1.5,
    maxLateral: 0.5,
  });
  assert.equal(result.status, "STOPPED", result.summary);
  assert.equal(result.stopReason, "distance_met");
  assert.equal(result.segments.length, 1);
  assert.ok(
    checks.some(
      (check) =>
        Math.abs(check.to.x - check.from.x) > 0.9 &&
        Math.abs(check.to.z - check.from.z) > 0.9
    ),
    JSON.stringify(checks.map((check) => [check.from, check.to]))
  );
});

test("synthesis ignores non-unit and non-adjacent pairs", async () => {
  const cases: readonly [
    string,
    MinecraftNavigationVec3,
    readonly [MinecraftRouteTransition, MinecraftRouteTransition],
    MinecraftNavigationVec3,
    string
  ][] = [
    [
      "non-unit",
      { x: 0.5, y: 64, z: 0.5 },
      [
        transition("walk", { x: 0.5, y: 64, z: 0.5 }, { x: 2.5, y: 64, z: 0.5 }),
        transition("walk", { x: 2.5, y: 64, z: 0.5 }, { x: 2.5, y: 64, z: 1.5 }),
      ],
      { x: 2.5, y: 64, z: 1.5 },
      "unsupported_segment:walk_geometry",
    ],
    [
      "non-adjacent",
      { x: 0.5, y: 64, z: 0.5 },
      [
        transition("walk", { x: 0.5, y: 64, z: 0.5 }, { x: 1.5, y: 64, z: 0.5 }),
        transition("walk", { x: 5.5, y: 64, z: 0.5 }, { x: 5.5, y: 64, z: 1.5 }),
      ],
      { x: 1.5, y: 64, z: 0.5 },
      "arrived",
    ],
  ];
  for (const [label, feet, transitions, target, expectedStop] of cases) {
    const spatial = createScriptedSpatial();
    spatial.setSearch(() => routeFrom(feet, transitions, target));
    const checks: MinecraftRouteTransitionRequest[] = [];
    spatial.setVerify((request) => {
      checks.push(request);
      return openVerdict();
    });
    const body = createFakeBody({ position: feet });
    const navigation = navigationFor(body, spatial);
    const result = await navigation.travelTo({
      delegationId: `synthesis-${label}`,
      target: { kind: "feet", position: target },
      arrival: { kind: "exact" },
    });
    assert.equal(result.stopReason, expectedStop, `${label}: ${result.summary}`);
    assert.equal(
      checks.filter(
        (check) =>
          Math.abs(check.to.x - check.from.x) > 0.9 &&
          Math.abs(check.to.z - check.from.z) > 0.9
      ).length,
      0,
      label
    );
  }
});

test("a synthesized diagonal must fit the remaining distance budget", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch(() =>
    perpendicularPair(
      { x: 0.5, y: 64, z: 0.5 },
      { x: 1, z: 0 },
      { x: 0, z: 1 },
      { x: 1.5, y: 64, z: 1.5 }
    )
  );
  const checks: MinecraftRouteTransitionRequest[] = [];
  spatial.setVerify((request) => {
    checks.push(request);
    return openVerdict();
  });
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "diagonal-budget",
    target: { kind: "feet", position: { x: 1.5, y: 64, z: 1.5 } },
    arrival: { kind: "exact" },
    budget: { maxDistance: 1.2 },
  });
  assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
  assert.equal(result.stopReason, "maxDistance");
  assert.equal(result.segments.length, 1);
  assert.match(result.summary, /detail=.*distance=1\/1\.2.*initialTargetDistance=1\.41; remainingTargetDistance=1\b/);
  assert.ok(
    checks.every(
      (check) =>
        Math.abs(check.to.x - check.from.x) < 0.1 ||
        Math.abs(check.to.z - check.from.z) < 0.1
    ),
    JSON.stringify(checks.map((check) => [check.from, check.to]))
  );
});

test("an over-distance diagonal synthesis is rejected before verification", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch(() =>
    perpendicularPair(
      { x: 0.5, y: 64, z: 0.5 },
      { x: 1, z: 0 },
      { x: 0, z: 1 },
      { x: 1.5, y: 64, z: 1.5 }
    )
  );
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.exploreToward({
    delegationId: "explore-synthesis-distance",
    direction: "SE",
    distance: 0.75,
    maxLateral: 1,
  });
  assert.equal(result.status, "STOPPED", result.summary);
  assert.equal(result.stopReason, "distance_limit");
  assert.equal(result.actions.length, 0);
  assert.equal(result.segments.length, 0);
  assert.equal(spatial.calls.verify, 0);
});

test("explore boundary violations stop before verification or dispatch", async () => {
  const feet = Object.freeze({ x: 0.5, y: 64, z: 0.5 });
  const cases: readonly [
    string,
    {
      readonly direction: "N" | "E";
      readonly distance: number;
      readonly maxLateral: number;
      readonly maxDescent?: number;
      readonly maxAscent?: number;
    },
    readonly MinecraftRouteTransition[],
    string,
    string
  ][] = [
    [
      "lateral",
      { direction: "N", distance: 4, maxLateral: 0 },
      [transition("walk", feet, { x: 1.5, y: 64, z: 0.5 })],
      "BLOCKED",
      "lateral_drift",
    ],
    [
      "descent",
      { direction: "E", distance: 4, maxLateral: 1, maxDescent: 0 },
      [transition("drop", feet, { x: 0.5, y: 63, z: 1.5 })],
      "BLOCKED",
      "descent_limit",
    ],
    [
      "ascent",
      { direction: "E", distance: 4, maxLateral: 1, maxAscent: 0 },
      [transition("step", feet, { x: 1.5, y: 65, z: 0.5 })],
      "BLOCKED",
      "ascent_limit",
    ],
    [
      "distance",
      { direction: "E", distance: 2, maxLateral: 1 },
      Array.from({ length: 5 }, (_value, index) =>
        transition(
          "walk",
          { x: 0.5 + index, y: 64, z: 0.5 },
          { x: 1.5 + index, y: 64, z: 0.5 }
        )
      ),
      "STOPPED",
      "distance_limit",
    ],
  ];
  for (const [label, intent, transitions, status, stopReason] of cases) {
    const spatial = createScriptedSpatial();
    const last = transitions[transitions.length - 1]!;
    spatial.setSearch(() => routeFrom(feet, transitions, last.to));
    const body = createFakeBody({ position: feet });
    const navigation = navigationFor(body, spatial);
    const result = await navigation.exploreToward({
      delegationId: `explore-boundary-${label}`,
      ...intent,
    });
    assert.equal(result.status, status, `${label}: ${result.summary}`);
    assert.equal(result.stopReason, stopReason, label);
    assert.equal(result.actions.length, 0, label);
    assert.equal(result.segments.length, 0, label);
    assert.equal(body.calls.walkWaypoints, 0, label);
    assert.equal(body.calls.moveStep, 0, label);
    assert.equal(body.calls.pressKeys, 0, label);
    assert.equal(spatial.calls.verify, 0, label);
  }
});

test("explore only clears a step landing within the authorized ascent", async () => {
  const cases = [
    { maxAscent: 0, expectedMined: [], status: "BLOCKED", reason: "no_path_geometry" },
    { maxAscent: 1, expectedMined: [{ x: 1, y: 65, z: 0 }], status: "STOPPED", reason: "distance_met" },
  ];
  for (const { maxAscent, expectedMined, status, reason } of cases) {
    const feet = { x: 0.5, y: 64, z: 0.5 };
    const landing = { x: 1.5, y: 65, z: 0.5 };
    const spatial = createScriptedSpatial();
    let dirtPresent = true;
    spatial.setSearch(({ target }) => dirtPresent
      ? {
          ...searchStatus("NO_PATH_IN_MEMORY"),
          boundaries: [{ from: feet, to: landing, status: "BLOCKED", reason: "collision with dirt" }],
        }
      : routeFrom(feet, [transition("step", feet, landing)], target));
    const blockAt = (x: number, y: number, z: number) =>
      y <= 63 || (x === 1 && y === 64 && z === 0) ? "stone" :
        dirtPresent && x === 1 && y === 65 && z === 0 ? "dirt" : "air";
    const body = createFakeBody({ position: feet, solid: (x, y, z) => blockAt(x, y, z) !== "air" });
    body.readBlocks = createCapabilityBody({ blockAt }).readBlocks;
    const mined: MinecraftNavigationVec3[] = [];
    body.actions.mineCell = async ({ position }) => {
      mined.push(position);
      dirtPresent = false;
      return receipt("completed", null, "mine_cell");
    };
    const result = await navigationFor(body, spatial).exploreToward({
      delegationId: `explore-step-edit-${maxAscent}`,
      direction: "E",
      distance: 1,
      maxLateral: 0,
      maxAscent,
      allowedModes: ["step"],
      unknownFrontierPolicy: "stop",
      editAuthorization: { dig: true, maxEdits: 1 },
    });
    assert.deepEqual(mined, expectedMined, `maxAscent=${maxAscent}: ${result.summary}`);
    assert.equal(result.status, status, `maxAscent=${maxAscent}: ${result.summary}`);
    assert.equal(result.stopReason, reason, result.summary);
  }
});

test("a local fractional exact feet target is reached by one verified alignment", async () => {
  const cases: readonly [string, { x: number; z: number }][] = [
    ["axis", { x: 0.8, z: 0.5 }],
    ["diagonal", { x: 1.2, z: 1.2 }],
  ];
  for (const [label, position] of cases) {
    const spatial = createScriptedSpatial();
    const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
    const navigation = navigationFor(body, spatial);
    const result = await navigation.travelTo({
      delegationId: `feet-align-${label}`,
      target: {
        kind: "feet",
        position: { x: position.x, y: 64, z: position.z },
      },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "ARRIVED", `${label}: ${result.summary}`);
    assert.equal(spatial.calls.search, 0, label);
    assert.equal(spatial.calls.verify, 1, label);
    assert.equal(body.calls.walkWaypoints, 1, label);
    assert.equal(body.calls.moveStep, 0, label);
    assert.equal(result.segments.length, 1, label);
    assert.ok(
      Math.abs((result.lastPosition?.x ?? 0) - position.x) < 1e-6 &&
        Math.abs((result.lastPosition?.z ?? 0) - position.z) < 1e-6,
      `${label}: ${JSON.stringify(result.lastPosition)}`
    );
  }
});

test("a local alignment respects distance and allowed-mode limits", async () => {
  const distanceSpatial = createScriptedSpatial();
  const distanceBody = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
  });
  const distanceNav = navigationFor(distanceBody, distanceSpatial);
  const overBudget = await distanceNav.travelTo({
    delegationId: "feet-align-budget",
    target: { kind: "feet", position: { x: 0.8, y: 64, z: 0.5 } },
    arrival: { kind: "exact" },
    budget: { maxDistance: 0.1 },
  });
  assert.equal(overBudget.status, "BUDGET_EXHAUSTED", overBudget.summary);
  assert.equal(overBudget.stopReason, "maxDistance");
  assert.equal(distanceBody.calls.walkWaypoints, 0);
  assert.equal(distanceSpatial.calls.verify, 0);

  const modeSpatial = createScriptedSpatial();
  modeSpatial.setSearch(() => searchStatus("NO_PATH_IN_MEMORY"));
  const modeBody = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const modeNav = navigationFor(modeBody, modeSpatial);
  const disallowed = await modeNav.travelTo({
    delegationId: "feet-align-mode",
    target: { kind: "feet", position: { x: 0.8, y: 64, z: 0.5 } },
    arrival: { kind: "exact" },
    allowedModes: ["drop"],
  });
  assert.equal(disallowed.status, "NO_PATH", disallowed.summary);
  assert.equal(modeBody.calls.walkWaypoints, 0);
  assert.equal(modeBody.calls.moveStep, 0);
  assert.equal(disallowed.actions.length, 0);
});

test("a local alignment with walk disallowed refuses vertical or distance mismatch explicitly", async () => {
  const spatial = createScriptedSpatial();
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const vertical = await navigation.travelTo({
    delegationId: "feet-align-height",
    target: { kind: "feet", position: { x: 0.8, y: 65, z: 0.5 } },
    arrival: { kind: "exact" },
    allowedModes: ["step"],
  });
  assert.equal(vertical.status, "BLOCKED", vertical.summary);
  assert.equal(vertical.stopReason, "unsupported_continuous_feet_target");
  assert.equal(body.calls.walkWaypoints, 0);
  assert.equal(spatial.calls.search, 0);

  const tooFar = await navigation.travelTo({
    delegationId: "feet-align-too-far",
    target: { kind: "feet", position: { x: 1.51, y: 64, z: 0.5 } },
    arrival: { kind: "exact" },
    allowedModes: ["step"],
  });
  assert.equal(tooFar.status, "BLOCKED", tooFar.summary);
  assert.equal(tooFar.stopReason, "unsupported_continuous_feet_target");
  assert.equal(body.calls.walkWaypoints, 0);
  assert.equal(spatial.calls.search, 0);
});

test("a failed local alignment keeps its measured progress", async () => {
  const spatial = createScriptedSpatial();
  const body = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    walk: async (request) =>
      receipt("partial", "blocked", "walk_waypoints", {
        reached: request.waypoints.length,
        total: request.waypoints.length,
      }),
  });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "feet-align-failed",
    target: { kind: "feet", position: { x: 0.8, y: 64, z: 0.5 } },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "BLOCKED", result.summary);
  assert.equal(result.stopReason, "blocked");
  assert.equal(result.actions.length, 1);
  assert.equal(result.segments.length, 1);
  assert.ok(
    Math.abs((result.lastPosition?.x ?? 0) - 0.5) < 1e-6,
    JSON.stringify(result.lastPosition)
  );
});

test("a local alignment that never converges stops after bounded attempts", async () => {
  const spatial = createScriptedSpatial();
  const body = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    walk: async (request) =>
      receipt("completed", null, "walk_waypoints", {
        reached: request.waypoints.length,
        total: request.waypoints.length,
      }),
  });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "feet-align-stuck",
    target: { kind: "feet", position: { x: 0.8, y: 64, z: 0.5 } },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "BLOCKED", result.summary);
  assert.equal(result.stopReason, "exact_alignment_not_converged");
  assert.equal(result.actions.length, 2);
});

test("an invalidated local alignment does not dispatch a key", async () => {
  const spatial = createScriptedSpatial();
  spatial.setVerify(() => openVerdict("STALE"));
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "feet-align-invalid",
    target: { kind: "feet", position: { x: 0.8, y: 64, z: 0.5 } },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "BLOCKED", result.summary);
  assert.equal(result.stopReason, "exact_alignment_invalidated");
  assert.equal(body.calls.walkWaypoints, 0);
  assert.equal(body.calls.moveStep, 0);
  assert.equal(result.actions.length, 0);
  assert.equal(spatial.calls.search, 0);
});

test("INC-044: multi-block exact continuous feet target approaches via search and aligns to ARRIVED", async () => {
  const spatial = createScriptedSpatial();
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = navigationFor(body, spatial);
  const exact = await navigation.travelTo({
    delegationId: "feet-exact-float",
    target: { kind: "feet", position: { x: 1.8, y: 64, z: 0.5 } },
    arrival: { kind: "exact" },
  });
  assert.equal(exact.status, "ARRIVED", exact.summary);
  assert.ok(spatial.calls.search >= 1);
  assert.ok(Math.abs((exact.lastPosition?.x ?? 0) - 1.8) <= 0.12, exact.summary);

  const near = await navigation.travelTo({
    delegationId: "feet-near-float",
    target: { kind: "feet", position: { x: 1.8, y: 64, z: 0.5 } },
    arrival: { kind: "near", radius: 0.5, metric: "3d" },
  });
  assert.equal(near.status, "ARRIVED", near.summary);
  assert.ok(spatial.calls.search >= 1);
});

test("feet near travel uses cell coordinates in route search to match floored arrivalSatisfied on negative fractional feet", async () => {
  const spatial = createScriptedSpatial();
  const seenArrivals: unknown[] = [];
  spatial.setSearch((request) => {
    seenArrivals.push(request.arrival);
    return Object.freeze({
      ...walkRoute(request.body.feet, 0, request.target),
      transitions: Object.freeze([
        transition(
          "walk",
          { x: -1167.46, y: 64, z: 384.7 },
          { x: -1167.46, y: 64, z: 385.7 }
        ),
      ]),
      points: Object.freeze([
        { x: -1167.46, y: 64, z: 384.7 },
        { x: -1167.46, y: 64, z: 385.7 },
      ]),
      cost: 1,
    });
  });
  const body = createFakeBody({ position: { x: -1167.46, y: 64, z: 384.7 } });
  const navigation = navigationFor(body, spatial);
  const result = await navigation.travelTo({
    delegationId: "feet-near-negative-cell-alignment",
    target: { kind: "feet", position: { x: -1167, y: 64, z: 386 } },
    arrival: { kind: "near", radius: 2, metric: "3d" },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.deepEqual(seenArrivals[0], {
    kind: "near",
    radius: 2,
    coordinates: "cell",
  });
});

test("travelTo rejects fully observed unstandable arrival volumes before spending its search budget", async (t) => {
  const nominal = { x: -97, y: 51, z: -33 };
  for (const [label, kind, position, arrival, obstacle, name, detail] of [
    ["andesite inside a 0.6m radius", "cell", nominal, { kind: "near", radius: 0.6 }, nominal,
      "andesite", /TARGET_OCCUPIED:.*andesite.*no standable cell within arrival radius 0\.6/],
    ["water at exact feet", "cell", nominal, { kind: "exact" }, nominal,
      "water", /TARGET_OCCUPIED:.*water/],
    ["blocked head", "cell", nominal, { kind: "exact" }, { ...nominal, y: 52 },
      "andesite", /TARGET_HEADROOM_BLOCKED:.*andesite/],
    ["liquid floor", "cell", nominal, { kind: "exact" }, { ...nominal, y: 50 },
      "lava", /TARGET_NO_SUPPORT:.*lava/],
    ["fractional feet overlap", "feet", { x: -96.9, y: 51, z: -32.5 }, { kind: "exact" }, { ...nominal, x: -98 },
      "andesite", /TARGET_FEET_WALL_OVERLAP:.*andesite at \(-98,51,-33\)/],
  ] as const) {
    await t.test(label, async (t) => {
      const transport = createActionTransport({ position: { x: -99.5, y: 51, z: -32.5 } });
      const body = createActionAdapter(transport, { worldIdentity: ADAPTER_WORLD_IDENTITY });
      const bot = await startActionAdapter(body, transport);
      t.after(() => body.shutdown());
      for (const x of [-98, -97]) {
        for (const y of [50, 51, 52, 53]) {
          bot.setBlock(block(y === 50 ? "stone" : "air", { x, y, z: -33 }));
        }
      }
      bot.setBlock(block(name, obstacle));
      const spatial = createScriptedSpatial();
      spatial.setDiagnostics(() => diagnostics({ sourceEpoch: body.readEnvironmentIdentity().sourceEpoch }));
      spatial.setSearch(() => ({ ...searchStatus("BUDGET_EXHAUSTED"), budget: "nodes" }));
      const result = await createMinecraftNavigation({ body, spatial }).travelTo({
        delegationId: label, target: { kind, position }, arrival, budget: { maxSearchRuns: 1 },
      });
      assert.equal(result.status, "NO_PATH", result.summary);
      assert.equal(result.stopReason, "no_path_geometry");
      assert.equal(spatial.calls.search, 0);
      assert.equal(result.budget.used.searchNodes, 0);
      assert.equal(result.actions.length, 0);
      assert.match(result.summary, detail);
    });
  }
});

test("an observed invalid exact feet target stops travel without editing the destination", async (t) => {
  for (const [label, solid, detail, allowFrontier, searches] of [
    ["occupied feet", (x: number, y: number) => y === 63 || (x === 6 && y === 64), /TARGET_OCCUPIED:/, false, 0],
    ["blocked head", (x: number, y: number) => y === 63 || (x === 6 && y === 65), /TARGET_HEADROOM_BLOCKED:/, false, 0],
    ["missing floor", (x: number, y: number) => y === 63 && x !== 6, /TARGET_NO_SUPPORT:/, false, 0],
    ["frontier allowed but no progress", (x: number, y: number) => y === 63 && x !== 6, /TARGET_NO_SUPPORT:/, true, 1],
  ] as const) {
    await t.test(label, async () => {
      const spatial = createScriptedSpatial();
      spatial.setSearch(() => searchStatus("BUDGET_EXHAUSTED"));
      const target = { kind: "feet", position: { x: 6.5, y: 64, z: 0.5 } } as const;
      const result = await navigationFor(createFakeBody({ solid }), spatial).travelTo({
        delegationId: label, target, arrival: { kind: "exact", allowFrontier },
        editAuthorization: { dig: true, place: true, bridgeItems: ["cobblestone"], maxEdits: 4 },
      });
      assert.equal(result.status, "NO_PATH", result.summary);
      assert.equal(result.stopReason, "no_path_geometry", result.summary);
      assert.match(result.summary, detail);
      assert.doesNotMatch(result.summary, /editAuthorization/);
      assert.equal(spatial.calls.search, searches);
      assert.deepEqual(result.actions, []);
      assert.deepEqual(result.originalTarget, target);
    });
  }
});

test("travelTo keeps searching when the target check lacks proof or falls outside its scope", async (t) => {
  const waypoint = { x: 4.5, y: 76, z: 0.5 };
  for (const [label, kind, target, edit, shaft, missing, samples] of [
    ["occupied feet with unread head", "cell", { x: 6, y: 64, z: 0 }, false, false, [6, 65, 0], 1],
    ["unread fractional overlap", "feet", { x: 6.1, y: 64, z: 0.5 }, false, false, [5, 65, 0], 1],
    ["beyond 32 meters", "cell", { x: 33, y: 64, z: 0 }, false, false, null, 0],
    ["caller authorized editing", "cell", { x: 6, y: 64, z: 0 }, true, false, null, 0],
    ["intermediate shaft waypoint", "cell", { x: 6, y: 85, z: 0 }, false, true, null, 0],
    ["block reach", "reach-block", { x: 6, y: 64, z: 0 }, false, false, null, 0],
  ] as const) {
    await t.test(label, async () => {
      const live = createFakeBody({ solid: () => true });
      const spatial = createScriptedSpatial();
      let captures = 0;
      let searched: MinecraftNavigationVec3 | undefined;
      spatial.setSearch(request => {
        searched = request.target;
        return searchStatus("CANCELLED");
      });
      const navigation = createMinecraftNavigation({
        body: {
          ...live,
          captureSnapshot(options) {
            const snapshot = live.captureSnapshot(options);
            if (options?.sampleCells === undefined) return snapshot;
            captures++;
            if (missing === null) return snapshot;
            return { ...snapshot, observations: snapshot.observations.filter(({ subject }) =>
              subject.kind !== "block" || subject.position.x !== missing[0] ||
              subject.position.y !== missing[1] || subject.position.z !== missing[2]
            ) };
          },
        },
        spatial: { ...spatial, ...(shaft ? { resolveShaftWaypoints: () => [waypoint] } : {}) },
      });
      const result = await navigation.travelTo({
        delegationId: label, target: { kind, position: target },
        ...(edit ? { editAuthorization: { dig: true, maxEdits: 1 } } : {}),
      });
      assert.equal(result.status, "CANCELLED", result.summary);
      assert.equal(spatial.calls.search, 1);
      assert.equal(captures, samples);
      if (shaft) assert.deepEqual(searched, waypoint);
      assert.equal(result.actions.length, 0);
    });
  }
});

test("travelTo preserves the observed block name when standing geometry is unknown", async (t) => {
  for (const [label, arrival, value, name] of [
    ["name-only stairs", { kind: "exact" }, { type: "string", value: "oak_stairs" }, "oak_stairs"],
    ["unresolved portal shape", { kind: "near", radius: 0.6 },
      { type: "json", schemaId: "minecraft.block_state.v1", value: { name: "nether_portal", properties: { axis: "x" } } }, "nether_portal"],
  ] as const) {
    await t.test(label, async () => {
      const live = createFakeBody();
      const spatial = createScriptedSpatial();
      spatial.setSearch(() => searchStatus("BUDGET_EXHAUSTED"));
      const navigation = createMinecraftNavigation({
        spatial,
        body: {
          ...live,
          captureSnapshot(options) {
            const snapshot = live.captureSnapshot(options);
            return { ...snapshot, observations: snapshot.observations.map(observation => {
              const subject = observation.subject;
              return subject.kind === "block" && subject.position.x === 6 && subject.position.y === 64
                ? { ...observation, value } : observation;
            }) };
          },
        },
      });
      const result = await navigation.travelTo({
        delegationId: label, target: { kind: "cell", position: { x: 6, y: 64, z: 0 } },
        arrival, budget: { maxSearchRuns: 1 },
      });
      assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
      assert.equal(spatial.calls.search, 1);
      assert.ok(result.summary.includes(`standing geometry of ${name} at (6,64,0) is unknown`), result.summary);
    });
  }
});

test("near travel chooses its first search stance from the live, delegated arrival volume", async (t) => {
  const target = { kind: "feet", position: { x: -96.95, y: 51, z: -32.95 } } as const;
  const reason = "backend search limit ".repeat(16);
  for (const [label, radius, metric, clearFeet, unload, expected] of [
    ["nominal stance stays first", 1, "3d", [[-97, 51, -33], [-96, 51, -33]], null, "original"],
    ["vertical column takes precedence", 2.5, "3d", [[-97, 53, -33], [-96, 51, -33]], null, [-96.5, 53, -32.5]],
    ["closest horizontal stance first", 2.5, "3d", [[-95, 51, -33], [-96, 51, -33]], null, [-95.5, 51, -32.5]],
    ["negative fractional feet on the one-cell boundary", 1, "3d", [[-96, 51, -33]], null, [-95.5, 51, -32.5]],
    ["offset in all three axes inside 2.5", 2.5, "3d", [[-95, 52, -32]], null, [-94.5, 52, -31.5]],
    ["same stance outside 2.4", 2.4, "3d", [[-95, 52, -32]], null, "blocked"],
    ["horizontal radius admits another elevation", 0.6, "horizontal", [[-97, 53, -33]], null, [-96.5, 53, -32.5]],
    ["horizontal column extends beyond the sampled heights", 0.6, "horizontal", [], null, "original"],
    ["one unloaded floor despite a known nearby stance", 1, "3d", [[-96, 51, -33]], [-98, 50, -33], "original"],
    ["larger volumes defer to search", 3, "3d", [[-97, 52, -33]], null, "original"],
  ] as const) {
    await t.test(label, async (t) => {
      const transport = createActionTransport({ position: { x: -101.5, y: 51, z: -32.5 } });
      const owner = createActionAdapter(transport, { worldIdentity: ADAPTER_WORLD_IDENTITY });
      const bot = await startActionAdapter(owner, transport);
      t.after(() => owner.shutdown());
      for (let x = -99; x <= -95; x++) {
        for (let z = -35; z <= -31; z++) {
          for (let y = 48; y <= 54; y++) bot.setBlock(block("andesite", { x, y, z }));
        }
      }
      for (const [x, y, z] of clearFeet) {
        bot.setBlock(block("air", { x, y, z }));
        bot.setBlock(block("air", { x, y: y + 1, z }));
      }
      if (unload !== null) bot.removeBlock({ x: unload[0], y: unload[1], z: unload[2] });
      const captures: number[] = [];
      const requests: MinecraftRouteSearchRequest[] = [];
      const spatial = createScriptedSpatial();
      spatial.setDiagnostics(() => diagnostics({ sourceEpoch: owner.readEnvironmentIdentity().sourceEpoch }));
      spatial.setSearch(request => {
        // Radius 3-4 may now prove an invalid target volume before A*; radius
        // >4 still defers to search without pre-captures.
        if (radius > 4) assert.equal(captures.length, 0, "target captures before A*");
        else if (radius > 2.5) assert.ok(captures.length >= 1, "target captures before A*");
        else assert.equal(captures.length, 1, "target captures before A*");
        requests.push(request);
        return { ...searchStatus("BUDGET_EXHAUSTED"), reason, budget: "nodes" };
      });
      const navigation = createMinecraftNavigation({
        spatial,
        body: {
          actions: owner.actions,
          readEnvironmentIdentity: owner.readEnvironmentIdentity,
          captureSnapshot(options) {
            if (options?.sampleCells !== undefined) {
              assert.equal(options.radius, 0);
              assert.equal(options.maxEntities, 0);
              captures.push(options.sampleCells.length);
            }
            return owner.captureSnapshot(options);
          },
        },
      });
      const arrival = { kind: "near", radius, metric } as const;
      const result = await navigation.travelTo({ delegationId: label, target, arrival, budget: { maxSearchRuns: 1 } });
      assert.deepEqual(result.originalTarget, target);
      assert.deepEqual(result.arrival, arrival);
      if (radius === 2.5) assert.ok(captures[0]! > 16, "exercises the complete production volume capture");
      if (expected === "blocked") {
        assert.equal(captures.length, 1);
        assert.equal(requests.length, 0);
        assert.equal(result.stopReason, "no_path_geometry", result.summary);
        assert.match(result.summary, /TARGET_OCCUPIED:.*no standable cell within arrival radius 2\.4/);
      } else {
        assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
        assert.equal(requests.length, 1);
        const [request] = requests;
        assert.deepEqual(request!.target, expected === "original" ? target.position : {
          x: expected[0], y: expected[1], z: expected[2],
        });
        assert.deepEqual(request!.arrival, {
          kind: "near", radius: expected === "original" ? radius : Math.min(0.75, radius), coordinates: "cell",
        });
        assert.equal(request!.goalMetric, expected === "original" ? metric : "3d");
        assert.equal(result.diagnostics.some(line => line.includes("anchored near target")), expected !== "original");
        if (unload !== null) {
          assert.match(result.summary, /TARGET_OCCUPIED: target cell \(-97,51,-33\) is occupied by andesite.*backend search limit/);
        }
      }
    });
  }
});

test("travelTo defers to search for attainable fractional standing heights", async (t) => {
  const transport = createActionTransport({ position: { x: 0.5, y: 64, z: 0.5 } });
  const body = createActionAdapter(transport, { worldIdentity: ADAPTER_WORLD_IDENTITY });
  const bot = await startActionAdapter(body, transport);
  t.after(() => body.shutdown());
  for (const y of [62, 63, 64, 65, 66]) {
    bot.setBlock(block(y <= 63 ? "stone" : "air", { x: 5, y, z: 0 }));
  }
  const spatial = createScriptedSpatial();
  spatial.setDiagnostics(() => diagnostics({ sourceEpoch: body.readEnvironmentIdentity().sourceEpoch }));
  spatial.setSearch(() => searchStatus("CANCELLED"));
  const navigation = createMinecraftNavigation({ body, spatial });
  for (const [label, y, arrival] of [
    ["just below a solid floor's top", 63.96, { kind: "exact" }],
    ["just above a solid floor's top", 64.04, { kind: "exact" }],
    ["near cell with a bottom slab", 64, { kind: "near", radius: 0.6 }],
  ] as const) {
    if (arrival.kind === "near") {
      bot.setBlock(block("stone_slab", { x: 5, y: 64, z: 0 }, { props: { type: "bottom" } }));
    }
    const result = await navigation.travelTo({
      delegationId: label, target: { kind: "feet", position: { x: 5.5, y, z: 0.5 } }, arrival,
    });
    assert.equal(result.status, "CANCELLED", `${label}: ${result.summary}`);
    assert.equal(result.budget.used.searchRuns, 1, label);
  }
});

test("travelTo does not falsely reject fractional corner feet targets and falls back to full delegated near volume when heuristic anchor is unreachable", async (t) => {
  await t.test("fractional feet near cell corner with radius 0.5 on open flat terrain defers to search", async (t) => {
    const transport = createActionTransport({ position: { x: -99.5, y: 51, z: -32.5 } });
    const body = createActionAdapter(transport, { worldIdentity: ADAPTER_WORLD_IDENTITY });
    const bot = await startActionAdapter(body, transport);
    t.after(() => body.shutdown());
    for (let x = -100; x <= -96; x++) {
      for (let z = -34; z <= -32; z++) {
        for (const y of [50, 51, 52, 53]) {
          bot.setBlock(block(y === 50 ? "stone" : "air", { x, y, z }));
        }
      }
    }
    const spatial = createScriptedSpatial();
    spatial.setDiagnostics(() => diagnostics({ sourceEpoch: body.readEnvironmentIdentity().sourceEpoch }));
    spatial.setSearch(() => searchStatus("CANCELLED"));
    const result = await createMinecraftNavigation({ body, spatial }).travelTo({
      delegationId: "corner-feet-small-radius",
      target: { kind: "feet", position: { x: -96.95, y: 51, z: -32.95 } },
      arrival: { kind: "near", radius: 0.5, metric: "3d" },
    });
    assert.equal(result.status, "CANCELLED", result.summary);
    assert.equal(spatial.calls.search, 1);
  });

  await t.test("unreachable precheck anchor falls back to the caller's full delegated near volume", async (t) => {
    const transport = createActionTransport({ position: { x: -99.5, y: 51, z: -32.5 } });
    const body = createActionAdapter(transport, { worldIdentity: ADAPTER_WORLD_IDENTITY });
    const bot = await startActionAdapter(body, transport);
    t.after(() => body.shutdown());
    for (let x = -100; x <= -95; x++) {
      for (let z = -35; z <= -31; z++) {
        for (const y of [49, 50, 51, 52, 53, 54]) {
          bot.setBlock(block(y <= 50 ? "stone" : "air", { x, y, z }));
        }
      }
    }
    // Nominal cell (-97,51,-33) is solid stone so same-column y+1 (-97,52,-33) is chosen as precheck anchor.
    bot.setBlock(block("stone", { x: -97, y: 51, z: -33 }));
    const seenRequests: Array<{ target: { x: number; y: number; z: number }; arrival: unknown }> = [];
    const spatial = createScriptedSpatial();
    spatial.setDiagnostics(() => diagnostics({ sourceEpoch: body.readEnvironmentIdentity().sourceEpoch }));
    spatial.setSearch((req) => {
      seenRequests.push({ target: req.target, arrival: req.arrival });
      if (seenRequests.length === 1) {
        // First search to heuristic anchor (-97.5, 52, -32.5) is unreachable.
        return searchStatus("NO_PATH_IN_MEMORY");
      }
      // Second search must be the caller's full delegated near volume.
      return searchStatus("CANCELLED");
    });
    const result = await createMinecraftNavigation({ body, spatial }).travelTo({
      delegationId: "precheck-anchor-fallback",
      target: { kind: "cell", position: { x: -97, y: 51, z: -33 } },
      arrival: { kind: "near", radius: 1.5, metric: "3d" },
      budget: { maxSearchRuns: 4 },
    });
    assert.equal(result.status, "CANCELLED", result.summary);
    assert.equal(seenRequests.length, 2);
    assert.deepEqual(seenRequests[0]!.target, { x: -96.5, y: 52, z: -32.5 });
    assert.deepEqual(seenRequests[1]!.arrival, { kind: "near", radius: 1.5, coordinates: "cell" });
  });
});

test("NO_PATH diagnostics report closed doors and start jump-headroom blockers", async () => {
  // 1) Closed door blocker includes an actionable door hint.
  const doorSpatial = createScriptedSpatial();
  doorSpatial.setSearch(() =>
    Object.freeze({
      ...searchStatus("NO_PATH_IN_MEMORY"),
      boundaries: Object.freeze([
        {
          from: { x: 0, y: 64, z: 0 },
          to: { x: 1, y: 64, z: 0 },
          status: "BLOCKED" as const,
          reason: "collision with oak_door",
          evidenceCells: Object.freeze([{ x: 1, y: 64, z: 0 }]),
        },
      ]),
    })
  );
  const doorBody = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const doorNav = navigationFor(doorBody, doorSpatial);
  const doorRes = await doorNav.travelTo({
    delegationId: "door-blocked-diag",
    target: { kind: "feet", position: { x: 3, y: 64, z: 0 } },
    arrival: { kind: "near", radius: 1, metric: "3d" },
  });
  assert.equal(doorRes.status, "NO_PATH");
  assert.match(doorRes.summary, /oak_door/);
  assert.match(doorRes.summary, /closed door\/gate blocks walking/i);

  // 2) Climbing target (target.y > feet.y) with solid ceiling at feet.y + 2 reports START_HEADROOM_BLOCKED.
  const pitSpatial = createScriptedSpatial();
  pitSpatial.setSearch(() => searchStatus("NO_PATH_IN_MEMORY"));
  const pitBody = createFakeBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    solid: (x, y, z) => (y <= 63) || (x === 0 && y === 66 && z === 0) || (x === 2 && y === 64 && z === 0),
  });
  const pitNav = navigationFor(pitBody, pitSpatial);
  const pitRes = await pitNav.travelTo({
    delegationId: "pit-headroom-diag",
    target: { kind: "feet", position: { x: 2, y: 65, z: 0 } },
    arrival: { kind: "near", radius: 1, metric: "3d" },
  });
  assert.equal(pitRes.status, "NO_PATH");
  assert.match(pitRes.summary, /START_HEADROOM_BLOCKED: \(0,66,0\)/);
});

test("per-search slice timeout maps to search_budget instead of false maxWallTimeMs, bounds per-search deadlineMs, and bounds descending minY with deep-dip fallback", async (t) => {
  const budgetCases = [
    {
      label: "per-search time slice cap with ample task wall time reports search_budget",
      advanceMs: 1_505,
      maxWallTimeMs: 120_000,
      expectedMaxSearchMs: 1_500,
      expectedDeadlineMs: 11_500,
      expectedStopReason: "search_budget",
      forbidWallTimeRatio: true,
    },
    {
      label: "search exhausting the actual task maxWallTimeMs reports maxWallTimeMs",
      advanceMs: 400,
      maxWallTimeMs: 400,
      expectedMaxSearchMs: 400,
      expectedDeadlineMs: 10_400,
      expectedStopReason: "maxWallTimeMs",
      forbidWallTimeRatio: false,
    },
  ] as const;

  for (const tc of budgetCases) {
    await t.test(tc.label, async () => {
      let currentNow = 10_000;
      const seenMaxSearchMs: Array<number | undefined> = [];
      const seenDeadlines: Array<number | undefined> = [];
      const seenMinY: Array<number | undefined> = [];
      const spatial = createScriptedSpatial();
      spatial.setSearch((req) => {
        seenMaxSearchMs.push(req.budget?.maxSearchMs);
        seenDeadlines.push(req.budget?.deadlineMs);
        seenMinY.push(req.minY);
        currentNow += tc.advanceMs;
        return Object.freeze({
          ...searchStatus("BUDGET_EXHAUSTED"),
          budget: "time" as const,
          reason: "search time slice exhausted",
          boundaries: Object.freeze([
            {
              from: { x: 0, y: 62, z: 0 },
              to: { x: 1, y: 61, z: 0 },
              status: "BLOCKED" as const,
              reason: "collision with sand",
              evidenceCells: Object.freeze([{ x: 1, y: 62, z: 0 }]),
            },
          ]),
        });
      });
      const body = createFakeBody({ position: { x: 0.5, y: 62, z: 0.5 } });
      const nav = createMinecraftNavigation({
        body,
        spatial,
        now: () => currentNow,
      });
      const res = await nav.travelTo({
        delegationId: `slice-time-${tc.expectedStopReason}`,
        target: { kind: "feet", position: { x: 6, y: 61, z: 0 } },
        arrival: { kind: "near", radius: 2, metric: "horizontal" },
        budget: { maxWallTimeMs: tc.maxWallTimeMs },
      });
      assert.equal(res.status, "BUDGET_EXHAUSTED", res.summary);
      assert.equal(res.stopReason, tc.expectedStopReason, res.summary);
      assert.equal(seenMinY[0], 59, "descending 1 block (62 -> 61) must still bound initial minY to min(feet.y,target.y)-2");
      assert.equal(seenMaxSearchMs[0], tc.expectedMaxSearchMs, tc.label);
      assert.equal(seenDeadlines[0], tc.expectedDeadlineMs, tc.label);
      if (tc.forbidWallTimeRatio) {
        assert.doesNotMatch(res.summary, /wallTimeMs=/, res.summary);
      } else {
        assert.match(res.summary, /wallTimeMs=/, res.summary);
      }
    });
  }

  await t.test("near-level step-down travelTo retries unconstrained with 600ms slice when initial minY hits descent_limit", async () => {
    const seenMinY: Array<number | undefined> = [];
    const seenMaxSearchMs: Array<number | undefined> = [];
    const seenDeadlines: Array<number | undefined> = [];
    const spatial = createScriptedSpatial();
    spatial.setSearch((req) => {
      seenMinY.push(req.minY);
      seenMaxSearchMs.push(req.budget?.maxSearchMs);
      seenDeadlines.push(req.budget?.deadlineMs);
      if (req.minY !== undefined) {
        return Object.freeze({
          ...searchStatus("NO_PATH_IN_MEMORY"),
          target: req.target,
          reason: "descent_limit",
        });
      }
      // The ledge at x=3 is grounded and within the horizontal one-cell arrival.
      return walkRoute(req.body.feet, 3, req.target);
    });
    const body = createFakeBody({ solid: (x, y) => y === (x === 4 ? 62 : 63) });
    const nav = createMinecraftNavigation({
      body,
      spatial,
      now: () => 10_000,
    });
    const res = await nav.travelTo({
      delegationId: "deep-dip-descending-fallback",
      target: { kind: "feet", position: { x: 4.5, y: 63, z: 0.5 } },
      arrival: { kind: "near", radius: 1, metric: "horizontal" },
    });
    assert.equal(res.status, "ARRIVED", res.summary);
    assert.deepEqual(seenMinY, [61, undefined]);
    assert.deepEqual(seenMaxSearchMs, [1_500, 600]);
    assert.deepEqual(seenDeadlines, [11_500, 10_600]);
  });

  await t.test("genuine deep descents and re-anchored standable targets below feet.y - 2.05 leave minY unconstrained", async () => {
    const deepSeenMinY: Array<number | undefined> = [];
    const deepSpatial = createScriptedSpatial();
    deepSpatial.setSearch((req) => {
      deepSeenMinY.push(req.minY);
      return searchStatus("NO_PATH_IN_MEMORY");
    });
    const deepBody = createFakeBody({ solid: (x, y) => y === (x === 4 ? 49 : 63) });
    const deepRes = await navigationFor(deepBody, deepSpatial).travelTo({
      delegationId: "deep-descent-unconstrained",
      target: { kind: "feet", position: { x: 4.5, y: 50, z: 0.5 } },
      arrival: { kind: "near", radius: 1, metric: "3d" },
    });
    assert.equal(deepRes.status, "NO_PATH", deepRes.summary);
    assert.deepEqual(deepSeenMinY, [undefined]);

    // When a `near` target at y=63 has solid floor only at y=60 (standable dy=-2 -> y=61 < feet.y - 2.05 = 61.95),
    // anchoredSearch re-anchors `target` to y=61 and `searchRoute` must compute minY from `target.y` (undefined),
    // not `intent.target.position.y` (which would falsely clamp minY to 61).
    const anchorSeen: Array<{ readonly targetY: number; readonly minY: number | undefined }> = [];
    const anchorSpatial = createScriptedSpatial();
    anchorSpatial.setSearch((req) => {
      anchorSeen.push({ targetY: req.target.y, minY: req.minY });
      return searchStatus("NO_PATH_IN_MEMORY");
    });
    const blockAt = (x: number, y: number, z: number) =>
      x >= 3 && x <= 5 && z >= -1 && z <= 1
        ? y <= 60
          ? "stone"
          : "air"
        : y <= 63
          ? "stone"
          : "air";
    const anchorBody = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (x, y, z) => blockAt(x, y, z) !== "air",
    });
    const anchorRes = await navigationFor(anchorBody, anchorSpatial).travelTo({
      delegationId: "reanchored-below-threshold",
      target: { kind: "feet", position: { x: 4.5, y: 63, z: 0.5 } },
      arrival: { kind: "near", radius: 3, metric: "3d" },
    });
    assert.equal(anchorRes.status, "NO_PATH", anchorRes.summary);
    assert.deepEqual(anchorSeen, [
      { targetY: 63, minY: 61 },
      { targetY: 61, minY: undefined },
    ]);
  });

  await t.test("authorized local dig synthesizes 1-block horizontal progress toward a high shaft target when search reports only a 2-block jump boundary", async () => {
    const blocks = new Map<string, string>();
    const blockAt = (x: number, y: number, z: number) => {
      const k = `${x},${y},${z}`;
      if (blocks.has(k)) return blocks.get(k)!;
      if (y <= 51) return "stone";
      if (x === 1 && z === 0 && (y === 52 || y === 53)) return "stone";
      return "air";
    };
    const capBody = createCapabilityBody({
      position: { x: 0.5, y: 52, z: 0.5 },
      heldItem: { name: "stone_pickaxe", count: 1 },
      slots: [{ name: "stone_pickaxe", count: 1, slot: 36 }],
      blockAt,
    });
    const body = createFakeBody({
      position: { x: 0.5, y: 52, z: 0.5 },
      solid: (x, y, z) => blockAt(x, y, z) !== "air",
    });
    body.readBlocks = capBody.readBlocks;
    const minedCells: string[] = [];
    body.actions.mineCell = async (req) => {
      const k = `${req.position.x},${req.position.y},${req.position.z}`;
      minedCells.push(k);
      blocks.set(k, "air");
      return receipt("completed", null, "mine_cell");
    };

    const spatial = createScriptedSpatial();
    spatial.setSearch((req) => {
      if (blockAt(1, 52, 0) !== "air" || blockAt(1, 53, 0) !== "air") {
        // Only a 2-block jump boundary is reported under BUDGET_EXHAUSTED, while target is +8 blocks above (dy=8, dx=1).
        return Object.freeze({
          ...searchStatus("BUDGET_EXHAUSTED"),
          budget: "time" as const,
          reason: "search time slice exhausted",
          boundaries: Object.freeze([
            {
              from: { x: 0.5, y: 52, z: 0.5 },
              to: { x: 2.5, y: 52, z: 0.5 },
              status: "BLOCKED" as const,
              reason: "collision with stone",
            },
          ]),
        });
      }
      return walkRoute(req.body.feet, 1, { x: 1.5, y: 52, z: 0.5 });
    });

    // Negative autonomy check: without editAuthorization, never mines.
    const unauthorized = await navigationFor(body, spatial).travelTo({
      delegationId: "no-auth-high-dy",
      target: { kind: "feet", position: { x: 1.5, y: 60, z: 0.5 } },
      arrival: { kind: "near", radius: 8.02, metric: "3d" },
    });
    assert.equal(unauthorized.status, "BUDGET_EXHAUSTED");
    assert.equal(minedCells.length, 0);

    // Authorized dig clears (1,52,0) & (1,53,0) despite |dy|=8 shrinking 3D dist by only 0.062 (< 0.1).
    const authorized = await navigationFor(body, spatial).travelTo({
      delegationId: "auth-high-dy",
      target: { kind: "feet", position: { x: 1.5, y: 60, z: 0.5 } },
      arrival: { kind: "near", radius: 8.02, metric: "3d" },
      editAuthorization: {
        dig: true,
        maxEdits: 4,
        tool: { item: "stone_pickaxe", inventorySlot: 36 },
      },
    });
    assert.equal(authorized.status, "ARRIVED", authorized.summary);
    assert.ok(minedCells.includes("1,52,0") && minedCells.includes("1,53,0"), JSON.stringify(minedCells));
  });

  await t.test("stair-lip overhang centers onto the straddled supporting tread without editAuthorization and rejects unsupported/wall cells", async () => {
    // Reproduces curio-test-01-0145 (-80.64, 26, 202.90): body AABB (+0.30 -> 203.20)
    // rests on stair tread (-81, 25, 203)=stone while (-81, 25, 202)=air and (-81, 28, 202)=andesite.
    const blockAt = (x: number, y: number, z: number): string => {
      if (x !== -81) return "stone";
      if (z === 202) return y <= 24 || y >= 28 ? "stone" : "air";
      if (z === 203) return y <= 25 || y >= 29 ? "stone" : "air";
      if (z === 204) return y <= 26 || y >= 30 ? "stone" : "air";
      return "stone";
    };
    const body = createFakeBody({
      position: { x: -80.64, y: 26, z: 202.9 },
      solid: (x, y, z) => blockAt(x, y, z) !== "air",
    });
    let mined = 0;
    body.actions.mineCell = async () => {
      mined += 1;
      return receipt("completed", null, "mine_cell");
    };
    const spatial = createScriptedSpatial();
    spatial.setVerify((req) => {
      // Walking to unsupported (-80.5, 26, 202.5) fails; walking onto (-80.5, 26, 203.5) is OPEN.
      if (req.kind === "walk") {
        if (Math.floor(req.to.x) !== -81) return openVerdict("BLOCKED");
        const supZ = Math.floor(req.to.z);
        return blockAt(-81, Math.floor(req.to.y) - 1, supZ) === "stone" &&
          blockAt(-81, Math.floor(req.to.y), supZ) === "air"
          ? openVerdict()
          : openVerdict("BLOCKED");
      }
      if (req.kind === "step") {
        if (Math.floor(req.to.x) !== -81 || Math.floor(req.to.z) !== 204 || Math.round(req.to.y) !== 27) {
          return openVerdict("BLOCKED");
        }
        // From z=202.90, back of 0.6m hitbox (202.60) clips (-81, 28, 202) ceiling; from z=203.50 it is OPEN.
        return req.from.z - 0.3 < 203 ? openVerdict("BLOCKED") : openVerdict();
      }
      return openVerdict("BLOCKED");
    });
    spatial.setSearch((req) => {
      if (req.body.feet.z < 203) {
        return Object.freeze({
          ...searchStatus("NO_PATH_IN_MEMORY"),
          reason: "collision with stone at (-80, 26, 202)",
          from: req.body.feet,
          target: req.target,
          boundaries: Object.freeze([
            {
              from: req.body.feet,
              to: { x: -79.64, y: 26, z: 202.9 },
              status: "BLOCKED" as const,
              reason: "collision with stone at (-80, 26, 202)",
            },
          ]),
        });
      }
      return routeFrom(
        req.body.feet,
        [transition("step", req.body.feet, { x: -80.5, y: 27, z: 204.5 })],
        req.target
      );
    });

    const climbed = await navigationFor(body, spatial).travelTo({
      delegationId: "stair-lip-overhang-climb",
      target: { kind: "feet", position: { x: -80.5, y: 27, z: 204.5 } },
      arrival: { kind: "near", radius: 0.6, metric: "3d" },
    });
    assert.equal(climbed.status, "ARRIVED", climbed.summary);
    assert.equal(mined, 0, "must never dig without editAuthorization");
    assert.ok(
      climbed.diagnostics.some((d) => d.includes("centered in cell (-81,26,203)")),
      climbed.diagnostics.join("\n")
    );

    // Replan-after-step-miss on stair lip: when a step segment deviates back onto
    // (-80.64, 26, 202.90), inline replan centering skips unsupported (-80.5, 26, 202.5)
    // and centers onto (-80.5, 26, 203.5).
    let stepAttempts = 0;
    const missBody = createFakeBody({
      position: { x: -80.64, y: 26, z: 202.9 },
      solid: (x, y, z) => blockAt(x, y, z) !== "air",
    });
    const origPressKeys = missBody.actions.pressKeys;
    missBody.actions.pressKeys = async (req) => {
      if (req.keys.jump === true) {
        stepAttempts += 1;
        if (stepAttempts === 1) {
          return receipt("completed", null, "press_keys");
        }
      }
      return origPressKeys(req);
    };
    const missSpatial = createScriptedSpatial();
    missSpatial.setVerify((req) => {
      if (req.kind === "walk") {
        const supZ = Math.floor(req.to.z);
        return Math.floor(req.to.x) === -81 && blockAt(-81, 25, supZ) === "stone"
          ? openVerdict()
          : openVerdict("BLOCKED");
      }
      return openVerdict();
    });
    missSpatial.setSearch((req) =>
      routeFrom(
        req.body.feet,
        [transition("step", req.body.feet, { x: req.body.feet.x, y: 27, z: req.body.feet.z + 1 })],
        req.target
      )
    );
    const missRes = await navigationFor(missBody, missSpatial).travelTo({
      delegationId: "stair-lip-step-miss-replan",
      target: { kind: "feet", position: { x: -80.5, y: 27, z: 204.5 } },
      arrival: { kind: "near", radius: 0.6, metric: "3d" },
    });
    assert.equal(missRes.status, "ARRIVED", missRes.summary);
    assert.ok(stepAttempts >= 2);

    // Negative safety: when the straddled neighbour is a solid wall (-80,26,202) or pit, never center into it.
    const wallBody = createFakeBody({
      position: { x: -80.25, y: 26, z: 202.5 },
      solid: (x, y, z) => blockAt(x, y, z) !== "air",
    });
    const wallSpatial = createScriptedSpatial();
    wallSpatial.setVerify(() => openVerdict("BLOCKED"));
    wallSpatial.setSearch(() => ({ ...searchStatus("NO_PATH_IN_MEMORY"), reason: "blocked" }));
    const wallRes = await navigationFor(wallBody, wallSpatial).travelTo({
      delegationId: "stair-lip-wall-negative",
      target: { kind: "feet", position: { x: -78.5, y: 27, z: 202.5 } },
      arrival: { kind: "near", radius: 0.6, metric: "3d" },
    });
    assert.equal(wallRes.status, "NO_PATH", wallRes.summary);
    assert.equal(wallRes.segments.length, 0);

    // Regression for post-executePlan stop: if centering in primary cell stops with
    // non-null stopReason, must return false immediately without dispatching a second
    // centering move on the straddled cell using stale `feet`.
    let centerWalkCalls = 0;
    const stopBody = createFakeBody({
      position: { x: -80.64, y: 26, z: 202.9 },
      solid: (x, y, z) => !(x === -81 && z === 204 && (y === 27 || y === 28)),
    });
    stopBody.actions.walkWaypoints = async () => {
      centerWalkCalls += 1;
      return receipt("failed", "blocked", "walk_waypoints");
    };
    const stopSpatial = createScriptedSpatial();
    stopSpatial.setVerify((req) =>
      req.from.z === 202.9 && req.kind === "step" ? openVerdict("BLOCKED") : openVerdict()
    );
    stopSpatial.setSearch(() => ({ ...searchStatus("NO_PATH_IN_MEMORY"), reason: "blocked" }));
    const stopRes = await navigationFor(stopBody, stopSpatial).travelTo({
      delegationId: "stair-lip-stop-no-fallthrough",
      target: { kind: "feet", position: { x: -80.5, y: 27, z: 204.5 } },
      arrival: { kind: "near", radius: 0.6, metric: "3d" },
    });
    assert.equal(stopRes.status, "NO_PATH", stopRes.summary);
    assert.equal(centerWalkCalls, 1, "must not dispatch a second centering move from stale feet");
  });

  await t.test("time-sliced BUDGET_EXHAUSTED search with retained prefix advances down deep staircase and arrives on next slice", async () => {
    const body = createFakeBody({
      position: { x: -108.5, y: 52, z: -48.5 },
      solid: (_x, y, z) => y <= 51 - (z + 49),
    });
    const spatial = createScriptedSpatial();
    let searchCalls = 0;
    spatial.setSearch((req) => {
      searchCalls += 1;
      if (searchCalls === 1) {
        const p1 = { x: -108.5, y: 51, z: -47.5 };
        const p2 = { x: -108.5, y: 50, z: -46.5 };
        return Object.freeze({
          ...searchStatus("BUDGET_EXHAUSTED"),
          from: { ...req.body.feet },
          target: { ...req.target },
          budget: "time" as const,
          reason: "search stopped within its original cancellation or work budget",
          prefix: Object.freeze({
            endpoint: p2,
            points: Object.freeze([{ ...req.body.feet }, p1, p2]),
            transitions: Object.freeze([
              transition("drop", req.body.feet, p1),
              transition("drop", p1, p2),
            ]),
            distanceToTarget: Math.hypot(p2.x - req.target.x, p2.y - req.target.y, p2.z - req.target.z),
            atTarget: false,
            atStart: false,
          }),
        });
      }
      const p3 = { x: -108.5, y: 49, z: -45.5 };
      return Object.freeze({
        ...walkRoute(req.body.feet, 0, req.target),
        points: Object.freeze([{ ...req.body.feet }, p3]),
        transitions: Object.freeze([transition("drop", req.body.feet, p3)]),
        cost: 3,
      });
    });
    const res = await navigationFor(body, spatial).travelTo({
      delegationId: "time-slice-prefix-descent",
      target: { kind: "cell", position: { x: -109, y: 49, z: -46 } },
      arrival: { kind: "near", radius: 1, metric: "3d" },
    });
    assert.equal(res.status, "ARRIVED", res.summary);
    assert.equal(searchCalls, 2);
    assert.equal(res.segments.length, 3);
  });
});

test("INC-011: explore pendingFrontier uses 0.45 radius, recovers from 0-transition FOUND, and unexpected_found includes detail", async () => {
  // Case 1: pendingFrontier uses radius 0.45 and recovers if frontier returns 0-transition FOUND
  {
    const spatial = createScriptedSpatial();
    const seenRadii: number[] = [];
    let calls = 0;
    spatial.setProbe(async () =>
      Object.freeze({
        frontier: Object.freeze({
          cell: { x: 1, y: 64, z: 0 },
          feet: { x: 1.5, y: 64, z: 0.5 },
          along: 1,
          lateral: 0,
          unknownNeighbors: 1,
        }),
        scan: Object.freeze({
          columns: 2,
          cells: 4,
          knownBlocked: 0,
          unknown: 1,
          stale: 0,
          unsupported: 0,
          notResident: 0,
        }),
        truncated: false,
        reason: "frontier_found",
        preparation: null,
      })
    );
    spatial.setSearch((req) => {
      calls += 1;
      if (req.arrival?.kind === "near" && req.arrival.radius !== undefined) {
        seenRadii.push(req.arrival.radius);
      }
      if (calls === 1) {
        return searchStatus("INSUFFICIENT_EVIDENCE");
      }
      if (calls === 2) {
        return Object.freeze({
          ...walkRoute(req.body.feet, 0, req.target),
          transitions: Object.freeze([]),
          reason: "start geometrically satisfies the target; measured arrival is still required",
        });
      }
      return walkRoute(req.body.feet, 4, req.target);
    });
    const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
    const res = await navigationFor(body, spatial).exploreToward({
      delegationId: "inc-011-pending-frontier",
      direction: "E",
      distance: 4,
      maxLateral: 1,
      unknownFrontierPolicy: "probe",
    });
    assert.equal(res.status, "STOPPED", res.summary);
    assert.equal(res.stopReason, "distance_met", res.summary);
    assert.equal(seenRadii[1], 0.45, `expected pendingFrontier radius 0.45, got ${JSON.stringify(seenRadii)}`);
  }

  // Case 2: non-frontier 0-transition FOUND while grounded below distance stops with BLOCKED unexpected_found + diagnostic detail
  {
    const spatial = createScriptedSpatial();
    spatial.setSearch((req) =>
      Object.freeze({
        ...walkRoute(req.body.feet, 0, req.target),
        transitions: Object.freeze([]),
        reason: "start geometrically satisfies the target; measured arrival is still required",
      })
    );
    const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
    const res = await navigationFor(body, spatial).exploreToward({
      delegationId: "inc-011-unexpected-found-detail",
      direction: "E",
      distance: 4,
      maxLateral: 1,
      unknownFrontierPolicy: "probe",
    });
    assert.equal(res.status, "BLOCKED", res.summary);
    assert.equal(res.stopReason, "unexpected_found", res.summary);
    assert.match(res.summary, /search returned FOUND with 0 transitions.*along=0\/4/, res.summary);
  }
});

test("INC-041: mid-route execution stops preserve walk_waypoints detail and near search_budget surfaces local obstacle instead of unrelated center target", async (t) => {
  const execCases = [
    {
      label: "near radius=3 integer feet bordering cobblestone preserves walk_waypoints stop=edge instead of false TARGET_FEET_WALL_OVERLAP",
      start: { x: 83.68, y: 67, z: -238.7 },
      target: { kind: "feet" as const, position: { x: 77, y: 67, z: -245 } },
      arrival: { kind: "near" as const, radius: 3 },
      solid: (x: number, y: number, z: number) =>
        y === 66 || (x === 77 && y === 67 && z === -246),
      expectMatch: /walk_waypoints 2\/14 reached; travelled=2\.44; stop=edge/,
      expectNoMatch: /TARGET_FEET_WALL_OVERLAP/,
    },
    {
      label: "near radius=2 mid-route stop 6m away preserves local walk_waypoints instead of distant TARGET_NO_SUPPORT",
      start: { x: 86.02, y: 68, z: -250.78 },
      target: { kind: "feet" as const, position: { x: 91, y: 69, z: -248 } },
      arrival: { kind: "near" as const, radius: 2, metric: "horizontal" as const },
      solid: (x: number, y: number, z: number) =>
        y === 67 && !(x === 91 && z === -248),
      expectMatch: /walk_waypoints 2\/14 reached; travelled=2\.44; stop=edge/,
      expectNoMatch: /TARGET_NO_SUPPORT/,
    },
    {
      label: "exact target within 2.5m preserves walk_waypoints stop and appends TARGET_OCCUPIED",
      start: { x: 0.5, y: 64, z: 0.5 },
      target: { kind: "cell" as const, position: { x: 2, y: 64, z: 0 } },
      arrival: { kind: "exact" as const },
      solid: (x: number, y: number, z: number) =>
        y === 63 || (x === 2 && y === 64 && z === 0),
      expectMatch: /walk_waypoints 2\/14 reached; travelled=2\.44; stop=edge \(pos=.*\); TARGET_OCCUPIED: target cell \(2,64,0\)/,
      expectNoMatch: null,
      withEditAuth: true,
    },
    {
      label: "exact target within 2.5m preserves full walk_waypoints stop when summary already contains TARGET_OCCUPIED",
      start: { x: 0.5, y: 64, z: 0.5 },
      target: { kind: "cell" as const, position: { x: 2, y: 64, z: 0 } },
      arrival: { kind: "exact" as const },
      solid: (x: number, y: number, z: number) =>
        y === 63 || (x === 2 && y === 64 && z === 0),
      summary:
        "walk_waypoints 2/14 reached; travelled=2.44; stop=edge; TARGET_OCCUPIED: target cell (2,64,0) is occupied by stone; to stand on top of (2,64,0), target (2,65,0)",
      expectMatch:
        /detail=walk_waypoints 2\/14 reached; travelled=2\.44; stop=edge; TARGET_OCCUPIED: target cell \(2,64,0\) is occupied by stone; to stand on top of \(2,64,0\), target \(2,65,0\)$/,
      expectNoMatch: null,
      withEditAuth: true,
    },
    {
      label: "climbing under low start ceiling preserves walk_waypoints stop and appends START_HEADROOM_BLOCKED",
      start: { x: 0.5, y: 64, z: 0.5 },
      target: { kind: "cell" as const, position: { x: 8, y: 66, z: 0 } },
      arrival: { kind: "near" as const, radius: 3 },
      solid: (x: number, y: number, z: number) =>
        y === 63 || (x === 0 && y === 66 && z === 0) || (x === 8 && y === 65 && z === 0),
      expectMatch: /walk_waypoints 2\/14 reached; travelled=2\.44; stop=edge \(pos=.*\); START_HEADROOM_BLOCKED: \(0,66,0\)/,
      expectNoMatch: null,
    },
  ] as const;

  for (const row of execCases) {
    await t.test(row.label, async () => {
      const spatial = createScriptedSpatial();
      spatial.setSearch(({ body, target }) => walkRoute(body.feet, 2, target));
      const baseBody = createFakeBody({ position: row.start, solid: row.solid });
      const body: typeof baseBody = {
        ...baseBody,
        actions: {
          ...baseBody.actions,
          walkWaypoints: async () =>
            Object.freeze({
              ...receipt("failed", "edge", "walk_waypoints", { reached: 2, total: 14 }),
              summary:
                "summary" in row
                  ? row.summary
                  : "walk_waypoints 2/14 reached; travelled=2.44; stop=edge (pos=(83.72,67.00,-238.70) ahead (82,67,-238) support=air)",
            }),
        },
      };
      const res = await navigationFor(body, spatial).travelTo({
        delegationId: `inc-041-exec-${row.label.slice(0, 12)}`,
        target: row.target,
        arrival: row.arrival,
        budget: { maxReplans: 2 },
        ...("withEditAuth" in row && row.withEditAuth
          ? { editAuthorization: { dig: true, maxEdits: 1, tool: { item: "iron_pickaxe" } } }
          : {}),
      });
      assert.equal(res.status, "BLOCKED", res.summary);
      assert.match(res.summary, row.expectMatch, res.summary);
      if (row.expectNoMatch !== null) {
        assert.doesNotMatch(res.summary, row.expectNoMatch, res.summary);
      }
    });
  }

  const budgetCases = [
    {
      label: "near horizontal radius=2.5 with standable anchor suppresses center TARGET_OCCUPIED and surfaces local A* fence blocker",
      start: { x: 85.48, y: 67, z: -236.26 },
      target: { kind: "feet" as const, position: { x: 88, y: 67, z: -237 } },
      arrival: { kind: "near" as const, radius: 2.5, metric: "horizontal" as const },
      solid: (x: number, y: number, z: number) =>
        y === 66 || (x === 88 && y === 67 && z === -237),
      boundaries: [
        Object.freeze({
          status: "BLOCKED" as const,
          from: { x: 85.48, y: 67, z: -236.26 },
          to: { x: 86.48, y: 67, z: -236.26 },
          reason: "collision with acacia_fence at (86, 68, -237)",
        }),
      ],
      expectMatch: /BLOCKED: collision with acacia_fence at \(86, 68, -237\)/,
      expectNoMatch: /TARGET_OCCUPIED:/,
    },
    {
      label: "distant near radius=8 suppresses center TARGET_HEADROOM_BLOCKED and surfaces SEARCH_HORIZON",
      start: { x: 82.48, y: 67, z: -286.78 },
      target: { kind: "feet" as const, position: { x: 79, y: 65, z: -243 } },
      arrival: { kind: "near" as const, radius: 8, metric: "horizontal" as const },
      solid: (x: number, y: number, z: number) =>
        y === 64 || (x === 79 && y === 66 && z === -243),
      boundaries: [],
      expectMatch: /SEARCH_HORIZON: search exhausted search_budget/,
      expectNoMatch: /TARGET_HEADROOM_BLOCKED:/,
    },
  ] as const;

  for (const row of budgetCases) {
    await t.test(row.label, async () => {
      const spatial = createScriptedSpatial();
      spatial.setSearch(() =>
        Object.freeze({
          ...searchStatus("BUDGET_EXHAUSTED"),
          reason: "search stopped within its original cancellation or work budget",
          boundaries: Object.freeze([...row.boundaries]),
        })
      );
      const body = createFakeBody({ position: row.start, solid: row.solid });
      const res = await navigationFor(body, spatial).travelTo({
        delegationId: `inc-041-budget-${row.label.slice(0, 12)}`,
        target: row.target,
        arrival: row.arrival,
        budget: { maxSearchRuns: 6 },
      });
      assert.equal(res.status, "BUDGET_EXHAUSTED", res.summary);
      assert.equal(res.stopReason, "search_budget", res.summary);
      assert.match(res.summary, row.expectMatch, res.summary);
      assert.doesNotMatch(res.summary, row.expectNoMatch, res.summary);
    });
  }
});

test("INC-045: perched half-slab/stair start stepping onto a lower flat walk floor anchors waypoint Y to floor and enables bounded step-down without violating mode or cliff limits", async (t) => {
  const cases = [
    {
      label: "multi-cell flat walk from perched stair (y=70.5 -> floor y=70.0) promotes first leg to drop and enables allowStepDown",
      start: { x: 91.01, y: 70.5, z: -251.76 },
      transitions: [
        transition("walk", { x: 91.5, y: 70, z: -251.5 }, { x: 90.5, y: 70, z: -251.5 }),
        transition("walk", { x: 90.5, y: 70, z: -251.5 }, { x: 89.5, y: 70, z: -251.5 }),
      ],
      target: { x: 89.5, y: 70, z: -251.5 },
      allowedModes: ["walk", "step", "drop"] as const,
      expectVerifyKind: "drop",
      expectWalkStepDown: true,
      expectFirstWaypointY: 70,
      expectFirstWaypointX: 90.5,
      expectFirstWaypointZ: -251.5,
      expectStatus: "ARRIVED",
    },
    {
      label: "single-cell flat walk from perched stair (y=70.5 -> floor y=70.0) still dispatches walkWaypoints with allowStepDown",
      start: { x: 91.01, y: 70.5, z: -251.76 },
      transitions: [
        transition("walk", { x: 91.5, y: 70, z: -251.5 }, { x: 90.5, y: 70, z: -251.5 }),
      ],
      target: { x: 90.5, y: 70, z: -251.5 },
      allowedModes: ["walk", "step", "drop"] as const,
      expectVerifyKind: "drop",
      expectWalkStepDown: true,
      expectFirstWaypointY: 70,
      expectFirstWaypointX: 90.5,
      expectFirstWaypointZ: -251.5,
      expectStatus: "ARRIVED",
    },
    {
      label: "negative: allowedModes without drop never promotes perched walk to drop or sets allowStepDown",
      start: { x: 91.01, y: 70.5, z: -251.76 },
      transitions: [
        transition("walk", { x: 91.5, y: 70, z: -251.5 }, { x: 90.5, y: 70, z: -251.5 }),
        transition("walk", { x: 90.5, y: 70, z: -251.5 }, { x: 89.5, y: 70, z: -251.5 }),
      ],
      target: { x: 89.5, y: 70, z: -251.5 },
      allowedModes: ["walk", "step"] as const,
      expectVerifyKind: "walk",
      expectWalkStepDown: undefined,
      expectFirstWaypointY: 70.5,
      expectFirstWaypointX: 90.01,
      expectFirstWaypointZ: -251.76,
      expectStatus: "ARRIVED",
    },
    {
      label: "negative: cliff height above MAX_WALK_STEP_HEIGHT (2.0m drop) never silently promotes perched walk",
      start: { x: 91.01, y: 72, z: -251.76 },
      transitions: [
        transition("walk", { x: 91.5, y: 70, z: -251.5 }, { x: 90.5, y: 70, z: -251.5 }),
        transition("walk", { x: 90.5, y: 70, z: -251.5 }, { x: 89.5, y: 70, z: -251.5 }),
      ],
      target: { x: 89.5, y: 70, z: -251.5 },
      allowedModes: ["walk", "step", "drop"] as const,
      expectVerifyKind: "walk",
      expectWalkStepDown: undefined,
      expectFirstWaypointY: 72,
      expectFirstWaypointX: 90.01,
      expectFirstWaypointZ: -251.76,
      expectStatus: "ARRIVED",
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const verified: MinecraftRouteTransitionRequest[] = [];
      const walkRequests: MinecraftWalkContinuationRequest[] = [];
      const spatial = createScriptedSpatial();
      spatial.setSearch(() => routeFrom(row.start, row.transitions, row.target));
      spatial.setVerify((req) => {
        verified.push(req);
        return openVerdict("OPEN");
      });
      const baseBody = createFakeBody({
        position: row.start,
        solid: (_x, y) => y === 69,
      });
      const body: typeof baseBody = {
        ...baseBody,
        actions: {
          ...baseBody.actions,
          walkWaypoints: async (req) => {
            walkRequests.push(req);
            const last = req.waypoints[req.waypoints.length - 1]!;
            baseBody.setPosition({ ...last, y: row.target.y });
            return receipt("completed", null, "walk_waypoints", {
              reached: req.waypoints.length,
              total: req.waypoints.length,
            });
          },
        },
      };
      const res = await navigationFor(body, spatial).travelTo({
        delegationId: `inc-045-${row.label.slice(0, 14)}`,
        target: { kind: "feet", position: row.target },
        allowedModes: [...row.allowedModes],
      });
      assert.equal(res.status, row.expectStatus, res.summary);
      assert.ok(verified.length >= 1, "expected transition verification");
      assert.equal(verified[0]!.kind, row.expectVerifyKind, `${row.label}: verify kind`);
      if (row.expectVerifyKind === "drop") {
        assert.equal(verified[0]!.plannedFrom, undefined, `${row.label}: perched drop verifies from actual stance`);
      }
      assert.ok(walkRequests.length >= 1, `${row.label}: expected walkWaypoints dispatch`);
      assert.equal(walkRequests[0]!.allowStepDown, row.expectWalkStepDown, `${row.label}: allowStepDown`);
      assert.ok(
        Math.abs(walkRequests[0]!.waypoints[0]!.y - row.expectFirstWaypointY) < 1e-6,
        `${row.label}: first waypoint y=${walkRequests[0]!.waypoints[0]!.y}`
      );
      assert.ok(
        Math.abs(walkRequests[0]!.waypoints[0]!.x - row.expectFirstWaypointX) < 1e-6,
        `${row.label}: first waypoint x=${walkRequests[0]!.waypoints[0]!.x}`
      );
      assert.ok(
        Math.abs(walkRequests[0]!.waypoints[0]!.z - row.expectFirstWaypointZ) < 1e-6,
        `${row.label}: first waypoint z=${walkRequests[0]!.waypoints[0]!.z}`
      );
    });
  }
});

test("INC-056: coordinator never swallows fatal or unresolved stops across main loop and centering paths", async (t) => {
  const mainLoopCases = [
    {
      label: "action_unknown on multi-cell walk starting with sub-cell centering reports action_unknown with detail",
      actionResult: Object.freeze({
        ...receipt("unknown", "time_limit", "walk_waypoints", { reached: 2, total: 3 }),
        effectsKnown: false,
        summary: "walk_waypoints 2/3 reached; travelled=2.10; stop=time_limit",
      }) as MinecraftActionResult,
      expectStopReason: "action_unknown",
      expectDetailContains: "walk_waypoints 2/3 reached; travelled=2.10; stop=time_limit",
      expectUnresolvedLock: true,
    },
    {
      label: "partial timeout with effectsKnown=false does not loop via canContinueWalk into unknown_recovery_required",
      actionResult: Object.freeze({
        ...receipt("partial", "timeout", "walk_waypoints", { reached: 2, total: 3 }),
        effectsKnown: false,
        summary: "walk_waypoints 2/3 reached; travelled=2.10; stop=timeout",
      }) as MinecraftActionResult,
      expectStopReason: "action_timeout",
      expectDetailContains: "walk_waypoints 2/3 reached; travelled=2.10; stop=timeout",
      expectUnresolvedLock: true,
    },
    {
      label: "connection_lost on multi-cell walk starting with sub-cell centering stops immediately without retrying",
      actionResult: Object.freeze({
        ...receipt("cancelled", "connection_lost", "walk_waypoints", { reached: 0, total: 3 }),
        effectsKnown: true,
        summary: "walk_waypoints interrupted (connection_lost)",
      }) as MinecraftActionResult,
      expectStopReason: "connection_lost",
      expectDetailContains: "walk_waypoints interrupted (connection_lost)",
      expectUnresolvedLock: false,
    },
  ];
  for (const row of mainLoopCases) {
    await t.test(row.label, async () => {
      const start = { x: 0.25, y: 64, z: 0.5 };
      const target = { x: 3.5, y: 64, z: 0.5 };
      const transitions: readonly MinecraftRouteTransition[] = [
        transition("walk", start, { x: 0.5, y: 64, z: 0.5 }),
        transition("walk", { x: 0.5, y: 64, z: 0.5 }, { x: 1.5, y: 64, z: 0.5 }),
        transition("walk", { x: 1.5, y: 64, z: 0.5 }, { x: 2.5, y: 64, z: 0.5 }),
      ];
      const spatial = createScriptedSpatial();
      spatial.setSearch(() => routeFrom(start, transitions, target));
      const baseBody = createFakeBody({ position: start });
      let calls = 0;
      const body = {
        ...baseBody,
        actions: {
          ...baseBody.actions,
          walkWaypoints: async () => {
            calls += 1;
            baseBody.setPosition({ x: 2.5, y: 64, z: 0.5 });
            return row.actionResult;
          },
        },
      };
      const nav = navigationFor(body, spatial);
      const first = await nav.travelTo({
        delegationId: `inc-056-main-${row.expectStopReason}`,
        target: { kind: "feet", position: target },
      });
      assert.equal(calls, 1, "must not re-enter loop after fatal/unresolved action");
      assert.equal(first.stopReason, row.expectStopReason, first.summary);
      assert.match(first.summary, new RegExp(row.expectDetailContains.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.equal(nav.readDiagnostics().unresolvedActionId !== null, row.expectUnresolvedLock);

      if (row.expectUnresolvedLock) {
        // Negative safety: a follow-up travelTo without reconciliation must still refuse with unknown_recovery_required.
        const second = await nav.travelTo({
          delegationId: `inc-056-followup-${row.expectStopReason}`,
          target: { kind: "feet", position: target },
        });
        assert.equal(second.status, "BLOCKED");
        assert.equal(second.stopReason, "unknown_recovery_required");
        assert.equal(calls, 1, "follow-up travelTo must not dispatch while unresolved lock is held");
      }
    });
  }

  const centeringCases = [
    {
      label: "centerExec (off-center edge replan) propagates action_unknown with detail instead of looping to unknown_recovery_required",
      path: "centerExec" as const,
      centerResult: Object.freeze({
        ...receipt("unknown", "time_limit", "walk_waypoints", { reached: 0, total: 1 }),
        effectsKnown: false,
        summary: "walk_waypoints centerExec unknown detail",
      }) as MinecraftActionResult,
      expectStopReason: "action_unknown",
      expectDetailContains: "walk_waypoints centerExec unknown detail",
    },
    {
      label: "centerExec (off-center edge replan) propagates connection_lost instead of retrying",
      path: "centerExec" as const,
      centerResult: Object.freeze({
        ...receipt("cancelled", "connection_lost", "walk_waypoints", { reached: 0, total: 1 }),
        effectsKnown: true,
        summary: "walk_waypoints centerExec connection_lost",
      }) as MinecraftActionResult,
      expectStopReason: "connection_lost",
      expectDetailContains: "walk_waypoints centerExec connection_lost",
    },
    {
      label: "tryCenterInCurrentCell propagates action_unknown with detail instead of returning false to unknown_recovery_required",
      path: "tryCenterInCurrentCell" as const,
      centerResult: Object.freeze({
        ...receipt("unknown", "time_limit", "walk_waypoints", { reached: 0, total: 1 }),
        effectsKnown: false,
        summary: "walk_waypoints tryCenter unknown detail",
      }) as MinecraftActionResult,
      expectStopReason: "action_unknown",
      expectDetailContains: "walk_waypoints tryCenter unknown detail",
    },
    {
      label: "tryCenterInCurrentCell propagates connection_lost instead of falling through to NO_PATH",
      path: "tryCenterInCurrentCell" as const,
      centerResult: Object.freeze({
        ...receipt("cancelled", "connection_lost", "walk_waypoints", { reached: 0, total: 1 }),
        effectsKnown: true,
        summary: "walk_waypoints tryCenter connection_lost",
      }) as MinecraftActionResult,
      expectStopReason: "connection_lost",
      expectDetailContains: "walk_waypoints tryCenter connection_lost",
    },
  ];
  for (const row of centeringCases) {
    await t.test(row.label, async () => {
      const target = { x: 3.5, y: 64, z: 0.5 };
      const start = row.path === "centerExec"
        ? { x: 0.5, y: 64, z: 0.5 }
        : { x: 0.25, y: 64, z: 0.5 };
      const spatial = createScriptedSpatial();
      if (row.path === "centerExec") {
        const transitions: readonly MinecraftRouteTransition[] = [
          transition("walk", start, { x: 1.5, y: 64, z: 0.5 }),
          transition("walk", { x: 1.5, y: 64, z: 0.5 }, { x: 2.5, y: 64, z: 0.5 }),
        ];
        spatial.setSearch(() => routeFrom(start, transitions, target));
      } else {
        spatial.setSearch((req) => {
          if (Math.abs(req.body.feet.x - 0.5) < 0.05) {
            return routeFrom(req.body.feet, [transition("walk", req.body.feet, { x: 1.5, y: 64, z: 0.5 })], target);
          }
          return {
            ...routeFrom(req.body.feet, [], target),
            status: "NO_PATH_IN_MEMORY",
            transitions: [],
            prefix: null,
          };
        });
        spatial.setVerify((req) =>
          Math.abs(req.from.x - 0.25) < 0.05 && Math.abs(req.to.x - 0.5) > 0.05
            ? openVerdict("BLOCKED")
            : openVerdict("OPEN")
        );
      }
      const baseBody = createFakeBody({ position: start });
      let calls = 0;
      const body = {
        ...baseBody,
        actions: {
          ...baseBody.actions,
          walkWaypoints: async () => {
            calls += 1;
            if (row.path === "centerExec" && calls === 1) {
              // Land off-center on edge stop to enter canReplanOffCenterStop -> centerExec.
              baseBody.setPosition({ x: 0.72, y: 64, z: 0.5 });
              return Object.freeze({
                ...receipt("partial", "edge", "walk_waypoints", { reached: 0, total: 2 }),
                effectsKnown: true,
                summary: "walk_waypoints 0/2 reached; stop=edge",
              }) as MinecraftActionResult;
            }
            return row.centerResult;
          },
        },
      };
      const nav = navigationFor(body, spatial);
      const res = await nav.travelTo({
        delegationId: `inc-056-${row.path}-${row.expectStopReason}`,
        target: { kind: "feet", position: target },
      });
      assert.equal(calls, row.path === "centerExec" ? 2 : 1, `${row.label}: unexpected dispatch count`);
      assert.equal(res.stopReason, row.expectStopReason, res.summary);
      assert.match(res.summary, new RegExp(row.expectDetailContains.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    });
  }
});

test("INC-059: near horizontal sub-cell radius (< 1) on solid column surfaces TARGET_OCCUPIED and cell-grid constraint", async (t) => {
  const cases = [
    {
      label: "integer feet on full-height cobblestone column with horizontal radius=0.9 surfaces TARGET_OCCUPIED and column note",
      start: { x: 81.4, y: 67, z: -244.4 },
      target: { kind: "feet" as const, position: { x: 82, y: 67, z: -245 } },
      arrival: { kind: "near" as const, radius: 0.9, metric: "horizontal" as const },
      solid: (x: number, y: number, z: number) =>
        y === 66 || (x === 82 && z === -245 && y >= 65 && y <= 69),
      boundaries: [
        Object.freeze({
          status: "BLOCKED" as const,
          from: { x: 81.4, y: 67, z: -244.4 },
          to: { x: 82.4, y: 67, z: -244.4 },
          reason: "collision with cobblestone at (82, 67, -245)",
        }),
      ],
      expectMatch: /TARGET_OCCUPIED: target cell \(82,67,-245\) is occupied by stone;.*cell-aligned radius 0\.9 < 1 requires column \(82,-245\)/,
      expectNoMatch: null,
    },
    {
      label: "fractional feet in full-height solid column with horizontal radius=0.6 surfaces TARGET_OCCUPIED and column note",
      start: { x: 78.56, y: 67, z: -234.66 },
      target: { kind: "feet" as const, position: { x: 78.5, y: 67, z: -235.2 } },
      arrival: { kind: "near" as const, radius: 0.6, metric: "horizontal" as const },
      solid: (x: number, y: number, z: number) =>
        y === 66 || (x === 78 && z === -236 && y >= 65 && y <= 69),
      boundaries: [],
      expectMatch: /TARGET_OCCUPIED: target cell \(78,67,-236\) is occupied by stone;.*cell-aligned radius 0\.6 < 1 requires column \(78,-236\)/,
      expectNoMatch: null,
    },
    {
      label: "horizontal radius=1 on solid wall block group surfaces TARGET_OCCUPIED without < 1 column suffix",
      start: { x: 79.4, y: 67, z: -244.4 },
      target: { kind: "feet" as const, position: { x: 82, y: 67, z: -245 } },
      arrival: { kind: "near" as const, radius: 1, metric: "horizontal" as const },
      solid: (x: number, y: number, z: number) =>
        y === 66 || (Math.abs(x - 82) <= 1 && Math.abs(z - -245) <= 1 && y >= 65 && y <= 69),
      boundaries: [],
      expectMatch: /TARGET_OCCUPIED: target cell \(82,67,-245\) is occupied by stone/,
      expectNoMatch: /cell-aligned radius/,
    },
    {
      label: "horizontal radius=0.8 with standable anchor above occupied target preserves INC-041 suppression over < 1 note",
      start: { x: 81.4, y: 67, z: -244.4 },
      target: { kind: "feet" as const, position: { x: 82, y: 67, z: -245 } },
      arrival: { kind: "near" as const, radius: 0.8, metric: "horizontal" as const },
      solid: (x: number, y: number, z: number) =>
        y === 66 || (x === 82 && y === 67 && z === -245),
      boundaries: [
        Object.freeze({
          status: "BLOCKED" as const,
          from: { x: 81.4, y: 67, z: -244.4 },
          to: { x: 82.4, y: 67, z: -244.4 },
          reason: "collision with cobblestone at (82, 67, -245)",
        }),
      ],
      expectMatch: /BLOCKED: collision with cobblestone at \(82, 67, -245\)/,
      expectNoMatch: /TARGET_OCCUPIED:|cell-aligned radius/,
    },
    {
      label: "horizontal radius=2.5 with standable anchor above occupied target preserves INC-041 suppression",
      start: { x: 85.48, y: 67, z: -236.26 },
      target: { kind: "feet" as const, position: { x: 88, y: 67, z: -237 } },
      arrival: { kind: "near" as const, radius: 2.5, metric: "horizontal" as const },
      solid: (x: number, y: number, z: number) =>
        y === 66 || (x === 88 && y === 67 && z === -237),
      boundaries: [
        Object.freeze({
          status: "BLOCKED" as const,
          from: { x: 85.48, y: 67, z: -236.26 },
          to: { x: 86.48, y: 67, z: -236.26 },
          reason: "collision with acacia_fence at (86, 68, -237)",
        }),
      ],
      expectMatch: /BLOCKED: collision with acacia_fence at \(86, 68, -237\)/,
      expectNoMatch: /TARGET_OCCUPIED:/,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const spatial = createScriptedSpatial();
      spatial.setSearch(() =>
        Object.freeze({
          ...searchStatus("BUDGET_EXHAUSTED"),
          reason: "search stopped within its original cancellation or work budget",
          boundaries: Object.freeze([...row.boundaries]),
        })
      );
      const body = createFakeBody({ position: row.start, solid: row.solid });
      const res = await navigationFor(body, spatial).travelTo({
        delegationId: `inc-059-${row.arrival.radius}`,
        target: row.target,
        arrival: row.arrival,
        budget: { maxSearchRuns: 4 },
      });
      assert.equal(res.status, "BUDGET_EXHAUSTED", res.summary);
      assert.equal(res.stopReason, "search_budget", res.summary);
      assert.match(res.summary, row.expectMatch, res.summary);
      if (row.expectNoMatch !== null) {
        assert.doesNotMatch(res.summary, row.expectNoMatch, res.summary);
      }
    });
  }
});

test("INC-067: re-anchored step/drop verification omits mismatched plannedFrom and completed sub-cell centering marks centeredCells", async (t) => {
  const unitAxisRangeValid = (req: MinecraftRouteTransitionRequest): boolean => {
    const origin = req.plannedFrom ?? req.from;
    const dx = Math.abs(req.to.x - origin.x);
    const dz = Math.abs(req.to.z - origin.z);
    return (
      (Math.abs(dx - 1) <= 1e-4 && dz <= 1e-4) ||
      (Math.abs(dz - 1) <= 1e-4 && dx <= 1e-4)
    );
  };

  const cases = [
    {
      label: "multi-block drop after sub-cell centering settling 0.05m off center omits mismatched plannedFrom and arrives",
      continuousElevation: true,
      start: { x: 18.58, y: 14, z: -244.5 },
      target: { x: 17.5, y: 11, z: -244.5 },
      centeringLandsAt: { x: 18.55, y: 14, z: -244.5 },
      centeringDropLandsAt: null as { x: number; y: number; z: number } | null,
      cancelCenteringWalk: false,
      routeFor: (feet: { x: number; y: number; z: number }, calibrate: boolean) =>
        calibrate
          ? routeFrom(
              feet,
              [
                transition("walk", feet, { x: 18.5, y: 14, z: -244.5 }),
                transition("drop", { x: 18.5, y: 14, z: -244.5 }, { x: 17.5, y: 11, z: -244.5 }),
              ],
              { x: 17.5, y: 11, z: -244.5 }
            )
          : routeFrom(
              feet,
              [transition("drop", feet, { x: feet.x - 1, y: 11, z: -244.5 })],
              { x: feet.x - 1, y: 11, z: -244.5 }
            ),
      invalidateFirstDrop: false,
      blockReanchoredDrop: false,
      expectStatus: "ARRIVED" as const,
      expectStepOrDropPlannedFrom: undefined as { x: number; y: number; z: number } | undefined,
      expectHasElevCheck: true,
      expectSecondSearchCalibrate: null as boolean | null,
      expectCenteredDiagnostic: true,
      expectStoppedCenteringDiagnostic: false,
      expectPressCount: 1,
    },
    {
      label: "non-centered walk-window 1-block drop omits mismatched plannedFrom and arrives",
      continuousElevation: true,
      start: { x: 18.58, y: 14, z: -244.5 },
      target: { x: 16.58, y: 13, z: -244.5 },
      centeringLandsAt: null,
      centeringDropLandsAt: null as { x: number; y: number; z: number } | null,
      cancelCenteringWalk: false,
      routeFor: (feet: { x: number; y: number; z: number }) =>
        routeFrom(
          feet,
          [
            transition("drop", { x: 18.52, y: 14, z: -244.5 }, { x: 17.52, y: 13, z: -244.5 }),
            transition("walk", { x: 17.52, y: 13, z: -244.5 }, { x: 16.52, y: 13, z: -244.5 }),
          ],
          { x: 16.52, y: 13, z: -244.5 }
        ),
      invalidateFirstDrop: false,
      blockReanchoredDrop: false,
      expectStatus: "ARRIVED" as const,
      expectStepOrDropPlannedFrom: undefined as { x: number; y: number; z: number } | undefined,
      expectHasElevCheck: true,
      expectSecondSearchCalibrate: null as boolean | null,
      expectCenteredDiagnostic: false,
      expectStoppedCenteringDiagnostic: false,
      expectPressCount: 0,
    },
    {
      label: "centered walk-window step preserves plannedFrom when waypoint equals transition.to",
      continuousElevation: true,
      start: { x: 0.58, y: 64, z: 0.5 },
      target: { x: 2.5, y: 65, z: 0.5 },
      centeringLandsAt: null,
      centeringDropLandsAt: null as { x: number; y: number; z: number } | null,
      cancelCenteringWalk: false,
      routeFor: (feet: { x: number; y: number; z: number }) =>
        routeFrom(
          feet,
          [
            transition("step", { x: 0.5, y: 64, z: 0.5 }, { x: 1.5, y: 65, z: 0.5 }),
            transition("walk", { x: 1.5, y: 65, z: 0.5 }, { x: 2.5, y: 65, z: 0.5 }),
          ],
          { x: 2.5, y: 65, z: 0.5 }
        ),
      invalidateFirstDrop: false,
      blockReanchoredDrop: false,
      expectStatus: "ARRIVED" as const,
      expectStepOrDropPlannedFrom: { x: 0.5, y: 64, z: 0.5 },
      expectHasElevCheck: true,
      expectSecondSearchCalibrate: null as boolean | null,
      expectCenteredDiagnostic: false,
      expectStoppedCenteringDiagnostic: false,
      expectPressCount: 0,
    },
    {
      label: "completed sub-cell centering walk marks centeredCells so subsequent replan disables calibrate",
      continuousElevation: true,
      start: { x: 18.58, y: 14, z: -244.5 },
      target: { x: 17.5, y: 11, z: -244.5 },
      centeringLandsAt: { x: 18.55, y: 14, z: -244.5 },
      centeringDropLandsAt: null as { x: number; y: number; z: number } | null,
      cancelCenteringWalk: false,
      routeFor: (feet: { x: number; y: number; z: number }, calibrate: boolean) =>
        calibrate
          ? routeFrom(
              feet,
              [
                transition("walk", feet, { x: 18.5, y: 14, z: -244.5 }),
                transition("drop", { x: 18.5, y: 14, z: -244.5 }, { x: 17.5, y: 11, z: -244.5 }),
              ],
              { x: 17.5, y: 11, z: -244.5 }
            )
          : routeFrom(
              feet,
              [transition("drop", feet, { x: feet.x - 1, y: 11, z: -244.5 })],
              { x: feet.x - 1, y: 11, z: -244.5 }
            ),
      invalidateFirstDrop: true,
      blockReanchoredDrop: false,
      expectStatus: "ARRIVED" as const,
      expectStepOrDropPlannedFrom: undefined as { x: number; y: number; z: number } | undefined,
      expectHasElevCheck: true,
      expectSecondSearchCalibrate: false,
      expectCenteredDiagnostic: true,
      expectStoppedCenteringDiagnostic: false,
      expectPressCount: 1,
    },
    {
      label: "completed sub-cell centering drop (windowReached=null) marks centeredCells so subsequent replan disables calibrate",
      continuousElevation: true,
      start: { x: 18.58, y: 15.5, z: -244.5 },
      target: { x: 17.5, y: 11, z: -244.5 },
      centeringLandsAt: null,
      centeringDropLandsAt: { x: 18.55, y: 14, z: -244.5 },
      cancelCenteringWalk: false,
      routeFor: (feet: { x: number; y: number; z: number }, calibrate: boolean) =>
        calibrate
          ? routeFrom(
              feet,
              [
                transition("drop", feet, { x: 18.5, y: 14, z: -244.5 }),
                transition("drop", { x: 18.5, y: 14, z: -244.5 }, { x: 17.5, y: 11, z: -244.5 }),
              ],
              { x: 17.5, y: 11, z: -244.5 }
            )
          : routeFrom(
              feet,
              [transition("drop", feet, { x: feet.x - 1, y: 11, z: -244.5 })],
              { x: feet.x - 1, y: 11, z: -244.5 }
            ),
      invalidateFirstDrop: true,
      blockReanchoredDrop: false,
      expectStatus: "ARRIVED" as const,
      expectStepOrDropPlannedFrom: undefined as { x: number; y: number; z: number } | undefined,
      expectHasElevCheck: true,
      expectSecondSearchCalibrate: false,
      expectCenteredDiagnostic: true,
      expectStoppedCenteringDiagnostic: false,
      expectPressCount: 2,
    },
    {
      label: "negative: cancelled sub-cell centering walk (windowReached=0) does not mark centering completed",
      continuousElevation: true,
      start: { x: 18.58, y: 14, z: -244.5 },
      target: { x: 17.5, y: 11, z: -244.5 },
      centeringLandsAt: null,
      centeringDropLandsAt: null as { x: number; y: number; z: number } | null,
      cancelCenteringWalk: true,
      routeFor: (feet: { x: number; y: number; z: number }) =>
        routeFrom(
          feet,
          [
            transition("walk", feet, { x: 18.5, y: 14, z: -244.5 }),
            transition("drop", { x: 18.5, y: 14, z: -244.5 }, { x: 17.5, y: 11, z: -244.5 }),
          ],
          { x: 17.5, y: 11, z: -244.5 }
        ),
      invalidateFirstDrop: false,
      blockReanchoredDrop: false,
      expectStatus: "CANCELLED" as const,
      expectStepOrDropPlannedFrom: undefined as { x: number; y: number; z: number } | undefined,
      expectHasElevCheck: false,
      expectSecondSearchCalibrate: null as boolean | null,
      expectCenteredDiagnostic: false,
      expectStoppedCenteringDiagnostic: true,
      expectPressCount: 0,
    },
    {
      label: "negative: genuinely blocked re-anchored drop refuses dispatch without oscillating",
      continuousElevation: true,
      start: { x: 18.58, y: 14, z: -244.5 },
      target: { x: 17.5, y: 11, z: -244.5 },
      centeringLandsAt: { x: 18.55, y: 14, z: -244.5 },
      centeringDropLandsAt: null as { x: number; y: number; z: number } | null,
      cancelCenteringWalk: false,
      routeFor: (feet: { x: number; y: number; z: number }, calibrate: boolean) =>
        calibrate
          ? routeFrom(
              feet,
              [
                transition("walk", feet, { x: 18.5, y: 14, z: -244.5 }),
                transition("drop", { x: 18.5, y: 14, z: -244.5 }, { x: 17.5, y: 11, z: -244.5 }),
              ],
              { x: 17.5, y: 11, z: -244.5 }
            )
          : searchStatus("NO_PATH_IN_MEMORY"),
      invalidateFirstDrop: false,
      blockReanchoredDrop: true,
      expectStatus: "NO_PATH" as const,
      expectStepOrDropPlannedFrom: undefined as { x: number; y: number; z: number } | undefined,
      expectHasElevCheck: true,
      expectSecondSearchCalibrate: false,
      expectCenteredDiagnostic: true,
      expectStoppedCenteringDiagnostic: false,
      expectPressCount: 0,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const spatial = createScriptedSpatial();
      const searchCalibrates: boolean[] = [];
      const verifyChecks: MinecraftRouteTransitionRequest[] = [];
      let dropVerifyCalls = 0;
      let pressCount = 0;

      spatial.setSearch((req) => {
        searchCalibrates.push(req.calibrate === true);
        return row.routeFor(req.body.feet, req.calibrate === true);
      });
      spatial.setVerify((req) => {
        verifyChecks.push(req);
        const isSubCellDrop =
          req.kind === "drop" &&
          Math.hypot(req.to.x - req.from.x, req.to.z - req.from.z) < 0.85;
        if ((req.kind === "step" || req.kind === "drop") && !isSubCellDrop) {
          dropVerifyCalls += 1;
          if (!unitAxisRangeValid(req)) {
            return Object.freeze({
              ...openVerdict(),
              status: "UNSUPPORTED" as const,
              reasons: Object.freeze([
                Object.freeze({
                  kind: "unsupported_range" as const,
                  detail: `${req.kind} must move exactly one block along one horizontal axis`,
                  cells: Object.freeze([]),
                }),
              ]),
            });
          }
          if (row.blockReanchoredDrop || (row.invalidateFirstDrop && dropVerifyCalls === 1)) {
            return Object.freeze({
              ...openVerdict(),
              status: "BLOCKED" as const,
              reasons: Object.freeze([
                Object.freeze({
                  kind: "collision" as const,
                  detail: "collision with stone at (17, 13, -245)",
                  cells: Object.freeze([]),
                }),
              ]),
            });
          }
        }
        return openVerdict();
      });

      const baseBody = createFakeBody({
        position: row.start,
        solid: (_x, y) =>
          y === Math.floor(row.target.y) - 1 ||
          (y === Math.floor(row.start.y) - 1 && _x === Math.floor(row.start.x)) ||
          (row.centeringDropLandsAt !== null && y === Math.floor(row.centeringDropLandsAt.y) - 1),
        look: async () => receipt("completed", null, "look"),
        press: async () => {
          pressCount += 1;
          const nextPos =
            pressCount === 1 && row.centeringDropLandsAt !== null
              ? row.centeringDropLandsAt
              : row.target;
          baseBody.setPosition(nextPos);
          return receipt("completed", null, "press_keys");
        },
      });
      const body: typeof baseBody = {
        ...baseBody,
        actions: {
          ...baseBody.actions,
          walkWaypoints: async (req) => {
            if (row.cancelCenteringWalk) {
              return receipt("cancelled", "aborted", "walk_waypoints", {
                reached: 0,
                total: req.waypoints.length,
              });
            }
            const last = req.waypoints[req.waypoints.length - 1]!;
            const nextPos =
              req.waypoints.length === 1 && row.centeringLandsAt !== null
                ? row.centeringLandsAt
                : last;
            baseBody.setPosition(nextPos);
            return receipt("completed", null, "walk_waypoints", {
              reached: req.waypoints.length,
              total: req.waypoints.length,
            });
          },
        },
      };

      const res = await createMinecraftNavigation({
        body,
        spatial,
        now: () => NAVIGATION_NOW,
        continuousElevation: row.continuousElevation,
      }).travelTo({
        delegationId: `inc-067-${row.label.slice(0, 16)}`,
        target: { kind: "feet", position: row.target },
        arrival: { kind: "near", radius: 0.75 },
        budget: { maxSearchRuns: 10, maxReplans: 10, maxSegments: 12 },
      });

      assert.equal(res.status, row.expectStatus, res.summary);
      assert.notEqual(res.stopReason, "route_oscillation", res.summary);
      assert.equal(pressCount, row.expectPressCount, `${row.label}: pressCount`);
      const elevCheck = verifyChecks.find(
        (c) =>
          (c.kind === "step" || c.kind === "drop") &&
          Math.hypot(c.to.x - c.from.x, c.to.z - c.from.z) >= 0.85
      );
      if (row.expectHasElevCheck) {
        assert.ok(elevCheck, `${row.label}: expected step/drop verification`);
        assert.deepEqual(
          elevCheck.plannedFrom,
          row.expectStepOrDropPlannedFrom,
          `${row.label}: plannedFrom`
        );
      }
      if (row.expectSecondSearchCalibrate !== null) {
        assert.ok(searchCalibrates.length >= 2, `${row.label}: expected replan search`);
        assert.equal(
          searchCalibrates[1],
          row.expectSecondSearchCalibrate,
          `${row.label}: second search calibrate`
        );
      }
      assert.equal(
        res.diagnostics.some((d) => d.startsWith("centered in cell ")),
        row.expectCenteredDiagnostic,
        `${row.label}: centered diagnostic (${res.diagnostics.join(" | ")})`
      );
      assert.equal(
        res.diagnostics.some((d) => d.startsWith("cell centering stopped (")),
        row.expectStoppedCenteringDiagnostic,
        `${row.label}: stopped centering diagnostic (${res.diagnostics.join(" | ")})`
      );
    });
  }
});



/* ==== exhausted-search prefix resume regression tests ==== */

/**
 * A budget-exhausted search result carrying a progressing walkable prefix.
 * `edgesEvaluated` is charged by the coordinator, so `maxEdges` is chosen to
 * exhaust `maxSearchEdges` after this single search.
 */
function budgetPrefixRoute(
  feet: MinecraftNavigationVec3,
  cells: number,
  target: MinecraftNavigationVec3,
  maxEdges: number
): MinecraftRouteSearchResult {
  const route = walkRoute(feet, cells, target);
  const endpoint = route.transitions.at(-1)?.to ?? feet;
  return Object.freeze({
    ...route,
    status: "BUDGET_EXHAUSTED",
    budget: "edges",
    reason: "edges",
    transitions: Object.freeze([]),
    prefix: Object.freeze({
      endpoint,
      points: route.points,
      transitions: route.transitions,
      distanceToTarget: Math.hypot(target.x - endpoint.x, target.z - endpoint.z),
      atTarget: false,
      atStart: false,
    }),
    stats: Object.freeze({ ...route.stats, edgesEvaluated: maxEdges }),
  });
}

/**
 * A body whose walk windows land where the scenario says and report an
 * explicit checkpoint count. A first window that lands at its endpoint while
 * reporting one checkpoint reproduces the live shortfall where the retained
 * cursor falls behind the measured stance.
 */
function bodyWithScriptedWalks(
  start: MinecraftNavigationVec3,
  script: (
    walk: number,
    waypoints: readonly MinecraftNavigationVec3[]
  ) => { readonly landing: MinecraftNavigationVec3; readonly reached: number }
): ReturnType<typeof createFakeBody> {
  let body: ReturnType<typeof createFakeBody>;
  let walks = 0;
  body = createFakeBody({
    position: start,
    walk: async (request) => {
      const index = walks;
      walks += 1;
      const waypoints = request.waypoints;
      const chosen = script(index, waypoints);
      body.setPosition(chosen.landing);
      return receipt("completed", null, "walk_waypoints", {
        reached: chosen.reached,
        total: waypoints.length,
      });
    },
  });
  return body;
}

const PREFIX_START = { x: 0.5, y: 64, z: 0.5 } as const;
const PREFIX_TARGET = { x: 60.5, y: 64, z: 0.5 } as const;
const PREFIX_CELLS = 24;

function prefixSearch(maxEdges: number) {
  return (request: MinecraftRouteSearchRequest) =>
    budgetPrefixRoute(request.body.feet, PREFIX_CELLS, request.target, maxEdges);
}

test("an exhausted search budget resumes a verified prefix across several segments", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch(prefixSearch(8));
  const body = bodyWithScriptedWalks(PREFIX_START, (walk, waypoints) => ({
    landing: waypoints.at(-1)!,
    reached: walk === 0 ? 1 : waypoints.length,
  }));
  const result = await navigationFor(body, spatial).travelTo({
    delegationId: "resume-prefix",
    target: { kind: "feet", position: PREFIX_TARGET },
    arrival: { kind: "near", radius: 0.75 },
    budget: { maxSearchEdges: 8, maxSegments: 12, maxDistance: 120, maxWallTimeMs: 30_000 },
  });
  assert.equal(spatial.calls.search, 1, result.summary);
  assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
  assert.equal(result.stopReason, "maxSearchEdges", result.summary);
  // The live bug stopped after the first segment and discarded the rest of the
  // mine-shaft prefix. Resuming must walk the cached prefix to its endpoint.
  assert.ok(
    result.segments.length > 1,
    `expected the prefix to resume across segments, got ${result.segments.length}: ${result.summary}`
  );
  assert.deepEqual(result.lastPosition, { x: 24.5, y: 64, z: 0.5 });
  assert.match(result.summary, /closestReachable=\(24\.5,64,0\.5\)/, result.summary);
  assert.ok(
    result.diagnostics.some((entry) => entry.startsWith("resuming verified search prefix")),
    result.diagnostics.join(" | ")
  );
});

test("resuming skips a partially crossed transition instead of replaying it", async () => {
  const spatial = createScriptedSpatial();
  spatial.setSearch(prefixSearch(8));
  const body = bodyWithScriptedWalks(PREFIX_START, (walk, waypoints) => {
    const last = waypoints.at(-1)!;
    return {
      landing: walk === 0 ? { x: last.x - 0.4, y: last.y, z: last.z } : last,
      reached: walk === 0 ? 1 : waypoints.length,
    };
  });
  const result = await navigationFor(body, spatial).travelTo({
    delegationId: "resume-partial-transition",
    target: { kind: "feet", position: PREFIX_TARGET },
    arrival: { kind: "near", radius: 0.75 },
    budget: { maxSearchEdges: 8, maxSegments: 12, maxDistance: 120, maxWallTimeMs: 30_000 },
  });
  assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
  assert.equal(result.stopReason, "maxSearchEdges", result.summary);
  assert.ok(result.segments.length > 1, result.summary);
  // Re-anchored windows step from the measured 0.4m offset, so the resumed
  // endpoint lands one re-anchored window away from the absolute prefix end.
  assert.ok(
    Math.abs((result.lastPosition?.x ?? Number.NaN) - 24.1) <= 0.01,
    result.summary
  );
  assert.ok(
    result.diagnostics.some((entry) => entry.startsWith("resuming verified search prefix")),
    result.diagnostics.join(" | ")
  );
});

test("resuming an exhausted-budget prefix still respects budgets, cancellation, and geometry", async (t) => {
  const hooks: { cancel: (() => void) | null } = { cancel: null };
  const rows = [
    {
      name: "segment budget stops at the limit",
      budget: { maxSearchEdges: 8, maxSegments: 2, maxDistance: 120, maxWallTimeMs: 30_000 },
      script: (walk: number, waypoints: readonly MinecraftNavigationVec3[]) => ({
        landing: waypoints.at(-1)!,
        reached: walk === 0 ? 1 : waypoints.length,
      }),
      expectStatus: "BUDGET_EXHAUSTED",
      expectReason: "maxSegments",
      expectSegments: 2,
      expectLastX: 16.5,
    },
    {
      name: "distance budget stops before the prefix endpoint",
      budget: { maxSearchEdges: 8, maxSegments: 12, maxDistance: 10, maxWallTimeMs: 30_000 },
      script: (walk: number, waypoints: readonly MinecraftNavigationVec3[]) => ({
        landing: waypoints.at(-1)!,
        reached: walk === 0 ? 1 : waypoints.length,
      }),
      expectStatus: "BUDGET_EXHAUSTED",
      expectReason: "maxDistance",
      expectSegments: 2,
      expectLastX: 10.5,
    },
    {
      name: "cancellation during a resumed segment",
      budget: { maxSearchEdges: 8, maxSegments: 12, maxDistance: 120, maxWallTimeMs: 30_000 },
      script: (walk: number, waypoints: readonly MinecraftNavigationVec3[]) => {
        if (walk >= 1) hooks.cancel?.();
        return { landing: waypoints.at(-1)!, reached: walk === 0 ? 1 : waypoints.length };
      },
      expectStatus: "CANCELLED",
      expectReason: "cancelled",
      expectSegments: 2,
      expectLastX: 16.5,
    },
    {
      name: "an off-prefix deviation is not resumed",
      budget: { maxSearchEdges: 8, maxSegments: 12, maxDistance: 120, maxWallTimeMs: 30_000 },
      script: (walk: number, waypoints: readonly MinecraftNavigationVec3[]) => {
        const last = waypoints.at(-1)!;
        return {
          landing: walk === 0 ? { x: last.x, y: last.y, z: last.z + 2 } : last,
          reached: waypoints.length,
        };
      },
      expectStatus: "BUDGET_EXHAUSTED",
      expectReason: "maxSearchEdges",
      expectSegments: 1,
      expectLastX: 8.5,
    },
  ] as const;

  for (const row of rows) {
    await t.test(row.name, async () => {
      const spatial = createScriptedSpatial();
      spatial.setSearch(prefixSearch(8));
      const body = bodyWithScriptedWalks(PREFIX_START, row.script);
      const navigation = navigationFor(body, spatial);
      hooks.cancel = () => navigation.cancel();
      const result = await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "feet", position: PREFIX_TARGET },
        arrival: { kind: "near", radius: 0.75 },
        budget: row.budget,
      });
      assert.equal(result.status, row.expectStatus, result.summary);
      assert.equal(result.stopReason, row.expectReason, result.summary);
      assert.equal(result.segments.length, row.expectSegments, result.summary);
      assert.equal(result.lastPosition?.x, row.expectLastX, result.summary);
    });
  }
});

test("an exhausted search budget without a walkable prefix still stops immediately", async (t) => {
  const rows = [
    {
      name: "no prefix",
      search: (request: MinecraftRouteSearchRequest): MinecraftRouteSearchResult => ({
        ...walkRoute(request.body.feet, 0, request.target),
        status: "BUDGET_EXHAUSTED",
        budget: "edges",
        reason: "edges",
        stats: Object.freeze({
          ...walkRoute(request.body.feet, 0, request.target).stats,
          edgesEvaluated: 8,
        }),
      }),
    },
    {
      name: "prefix at the start",
      search: (request: MinecraftRouteSearchRequest): MinecraftRouteSearchResult => ({
        ...budgetPrefixRoute(request.body.feet, 0, request.target, 8),
        prefix: Object.freeze({
          endpoint: { ...request.body.feet },
          points: Object.freeze([{ ...request.body.feet }]),
          transitions: Object.freeze([]),
          distanceToTarget: Math.hypot(
            request.target.x - request.body.feet.x,
            request.target.z - request.body.feet.z
          ),
          atTarget: false,
          atStart: true,
        }),
      }),
    },
  ] as const;

  for (const row of rows) {
    await t.test(row.name, async () => {
      const spatial = createScriptedSpatial();
      spatial.setSearch(row.search);
      const body = bodyWithScriptedWalks(PREFIX_START, (_walk, waypoints) => ({
        landing: waypoints.at(-1)!,
        reached: waypoints.length,
      }));
      const result = await navigationFor(body, spatial).travelTo({
        delegationId: row.name,
        target: { kind: "feet", position: PREFIX_TARGET },
        arrival: { kind: "near", radius: 0.75 },
        budget: { maxSearchEdges: 8, maxWallTimeMs: 30_000 },
      });
      assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
      assert.equal(result.stopReason, "maxSearchEdges", result.summary);
      assert.equal(result.segments.length, 0, result.summary);
    });
  }
});

test("T-BASE-03: an observed invalid near(4) target volume fast-fails before A*", async () => {
  // A five-high stone pillar at the target column leaves no standable stance
  // inside the radius-4 volume; the volume is fully observed.
  const solid = (x: number, y: number, z: number) =>
    x === 6 && z === 0 && y >= 64 && y <= 68;
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 }, solid });
  const spatial = createScriptedSpatial();
  spatial.setSearch(() => assert.fail("A* must not run for a proven-unstandable near volume"));
  const result = await navigationFor(body, spatial).travelTo({
    delegationId: "t-base-03-near-4",
    target: { kind: "cell", position: { x: 6, y: 64, z: 0 } },
    arrival: { kind: "near", radius: 4, metric: "3d" },
  });
  assert.equal(result.status, "NO_PATH", result.summary);
  assert.equal(result.stopReason, "no_path_geometry", result.summary);
  assert.match(result.summary, /TARGET_OCCUPIED:/, result.summary);
  assert.equal(spatial.calls.search, 0);
  assert.equal(result.segments.length, 0);
});

test("short-range INSUFFICIENT_EVIDENCE at a sealed wall reports no_path_geometry, not unknown evidence", async (t) => {
  const blocked = {
    from: { x: 0.5, y: 64, z: 0.5 },
    to: { x: 1.5, y: 64, z: 0.5 },
    status: "BLOCKED" as const,
    reason: "collision with stone",
  };
  const farUnknown = {
    from: { x: -8.5, y: 64, z: 0.5 },
    to: { x: -9.5, y: 64, z: 0.5 },
    status: "UNKNOWN" as const,
    reason: "unobserved cell",
  };
  for (const [label, westOpen] of [["sealed wall", false], ["observed west exit", true]] as const) {
    await t.test(label, async () => {
      const body = createFakeBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        solid: (x, y, z) => y === 63 ||
          (y >= 64 && y <= 65 && (
            x === 1 ||
            Math.abs(z) === 1 ||
            (x === -1 && !westOpen)
          )),
      });
      const spatial = createScriptedSpatial();
      spatial.setSearch(({ body: requestBody, target }) => ({
        ...walkRoute(requestBody.feet, 0, target),
        status: "INSUFFICIENT_EVIDENCE",
        boundaries: [blocked, farUnknown],
      }));
      const result = await navigationFor(body, spatial).travelTo({
        delegationId: `t-base-03-${label}`,
        target: { kind: "cell", position: { x: 5, y: 64, z: 0 } },
        arrival: { kind: "exact" },
      });
      if (westOpen) {
        assert.equal(result.status, "INSUFFICIENT_EVIDENCE", result.summary);
        assert.equal(result.stopReason, "insufficient_evidence", result.summary);
      } else {
        assert.equal(result.status, "NO_PATH", result.summary);
        assert.equal(result.stopReason, "no_path_geometry", result.summary);
        assert.match(result.summary, /local geometric blockage/, result.summary);
        assert.match(result.summary, /collision with stone/, result.summary);
      }
    });
  }
});

test("T-DIG-03: known openings suppress the mechanical dig-authorization hint", async (t) => {
  await t.test("closed doorway in a local wall", async () => {
    const spatial = createScriptedSpatial();
    spatial.setSearch(({ body, target }) => ({
      ...walkRoute(body.feet, 0, target),
      status: "NO_PATH_IN_MEMORY",
      reason: "collision with oak_door at (2,64,3)",
      boundaries: [{
        from: body.feet,
        to: { x: 1.5, y: 64, z: 0.5 },
        status: "BLOCKED",
        reason: "collision with cobblestone",
      }],
    }));
    const fake = createFakeBody();
    const door = blockStateObservation({ x: 2, y: 64, z: 3 }, "birch_door", { open: "false" });
    const nav = createMinecraftNavigation({
      spatial,
      now: () => NAVIGATION_NOW,
      body: {
        ...fake,
        captureSnapshot(options) {
          const snapshot = fake.captureSnapshot(options);
          return { ...snapshot, observations: [...snapshot.observations, door] };
        },
      },
    });
    const result = await nav.travelTo({
      delegationId: "t-dig-03-door",
      target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "NO_PATH", result.summary);
    assert.match(result.summary, /nearbyDoorway=birch_door@\(2,64,3\) \[closed\]/, result.summary);
    assert.doesNotMatch(result.summary, /editAuthorization not supplied/, result.summary);
    assert.deepEqual(result.actions, []);
  });

  await t.test("known shaft entry on a long vertical failure", async () => {
    const spatial = createScriptedSpatial();
    spatial.setSearch(({ body, target }) => ({
      ...walkRoute(body.feet, 0, target),
      status: "NO_PATH_IN_MEMORY",
      reason: "collision with gravel at (0, 63, 0)",
      boundaries: [{
        from: body.feet,
        to: { x: 0.5, y: 63, z: 0.5 },
        status: "BLOCKED",
        reason: "collision with gravel",
      }],
    }));
    const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
    const nav = createMinecraftNavigation({
      spatial: {
        ...spatial,
        resolveShaftWaypoints: () => [{ x: 1.5, y: 52, z: 0.5 }],
      } as never,
      body,
      now: () => NAVIGATION_NOW,
    });
    const result = await nav.travelTo({
      delegationId: "t-dig-03-shaft",
      target: { kind: "feet", position: { x: 1.5, y: 44, z: 0.5 } },
      arrival: { kind: "near", radius: 2 },
    });
    assert.equal(result.status, "NO_PATH", result.summary);
    assert.match(result.summary, /nearbyShaftRelay=\(1,52,0\)/, result.summary);
    assert.doesNotMatch(result.summary, /editAuthorization not supplied/, result.summary);
  });
});

test("E-EXP-02: an observed void edge classifies as no_path_geometry with cliff evidence", async (t) => {
  for (const [label, solid, expectedStatus, expectedReason] of [
    ["void edge ahead", (x: number, y: number) => x <= 0 && y === 63, "BLOCKED", "no_path_geometry"],
    ["level ground ahead", () => true, "INSUFFICIENT_EVIDENCE", "unknown_boundary"],
  ] as const) {
    await t.test(label, async () => {
      const spatial = createScriptedSpatial();
      spatial.setSearch(({ body, target }) => ({
        ...walkRoute(body.feet, 0, target),
        status: "INSUFFICIENT_EVIDENCE",
        reason: "unknown boundary",
        boundaries: [],
      }));
      const body = createFakeBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        solid,
      });
      const result = await navigationFor(body, spatial).exploreToward({
        delegationId: `e-exp-02-${label}`,
        direction: "E",
        distance: 8,
        maxLateral: 1,
      });
      assert.equal(result.status, expectedStatus, result.summary);
      assert.equal(result.stopReason, expectedReason, result.summary);
      if (expectedReason === "no_path_geometry") {
        assert.match(result.summary, /void_edge: cliffDrop>=4/, result.summary);
        assert.doesNotMatch(result.summary, /unknown_boundary/, result.summary);
      }
    });
  }

  await t.test("unobserved sub-floor cells in the_end stay unknown_boundary", async () => {
    const spatial = createScriptedSpatial();
    spatial.setSearch(({ body, target }) => ({
      ...walkRoute(body.feet, 0, target),
      status: "INSUFFICIENT_EVIDENCE",
      reason: "unknown boundary",
      boundaries: [],
    }));
    const baseBody = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      dimension: "the_end",
      solid: (x, y) => x <= 0 && y === 63,
    });
    const body = {
      ...baseBody,
      captureSnapshot(request?: Parameters<typeof baseBody.captureSnapshot>[0]) {
        const snap = baseBody.captureSnapshot(request);
        return {
          ...snap,
          observations: snap.observations.filter(
            (obs) => !(obs.subject.kind === "block" && obs.subject.position.x > 0 && obs.subject.position.y < 64)
          ),
        };
      },
    };
    const result = await navigationFor(body, spatial).exploreToward({
      delegationId: "e-exp-02-unobserved-end",
      direction: "E",
      distance: 8,
      maxLateral: 1,
    });
    assert.equal(result.status, "INSUFFICIENT_EVIDENCE", result.summary);
    assert.equal(result.stopReason, "unknown_boundary", result.summary);
  });
});

test("near arrival radius>2.5 with blocked center suppresses TARGET_HEADROOM_BLOCKED when volume is standable or occluded behind a wall", async (t) => {
  const wallBoundary = Object.freeze({
    status: "BLOCKED" as const,
    from: { x: -5.52, y: 33, z: 9.5 },
    to: { x: -6.52, y: 33, z: 9.5 },
    reason: "collision with cobblestone at (-7, 34, 9)",
  });
  const cases = [
    {
      label: "3d near radius=3 with standable neighbor (-8,33,4) reports solid_wall without TARGET_HEADROOM_BLOCKED",
      arrival: { kind: "near" as const, radius: 3, metric: "3d" as const },
      occludeNeighbors: false,
      revealSolidAfterSearch: false,
      allSolidVolume: false,
      expectedStatus: "BUDGET_EXHAUSTED" as const,
      expectedBlocker: "solid_wall" as const,
      expectMatch: /BLOCKED: collision with cobblestone at \(-7, 34, 9\)/,
      expectNoMatch: /TARGET_HEADROOM_BLOCKED:/,
    },
    {
      label: "horizontal near radius=3 with standable neighbor (-8,33,4) reports solid_wall without TARGET_HEADROOM_BLOCKED",
      arrival: { kind: "near" as const, radius: 3, metric: "horizontal" as const },
      occludeNeighbors: false,
      revealSolidAfterSearch: false,
      allSolidVolume: false,
      expectedStatus: "BUDGET_EXHAUSTED" as const,
      expectedBlocker: "solid_wall" as const,
      expectMatch: /BLOCKED: collision with cobblestone at \(-7, 34, 9\)/,
      expectNoMatch: /TARGET_HEADROOM_BLOCKED:/,
    },
    {
      label: "3d near radius=3 with neighbors occluded behind mid-route wall reports solid_wall without TARGET_HEADROOM_BLOCKED",
      arrival: { kind: "near" as const, radius: 3, metric: "3d" as const },
      occludeNeighbors: true,
      revealSolidAfterSearch: false,
      allSolidVolume: false,
      expectedStatus: "BUDGET_EXHAUSTED" as const,
      expectedBlocker: "solid_wall" as const,
      expectMatch: /BLOCKED: collision with cobblestone at \(-7, 34, 9\)/,
      expectNoMatch: /TARGET_HEADROOM_BLOCKED:/,
    },
    {
      label: "negative: 3d near radius=3 where entire observed volume is solid still rejects with invalid_target",
      arrival: { kind: "near" as const, radius: 3, metric: "3d" as const },
      occludeNeighbors: false,
      revealSolidAfterSearch: false,
      allSolidVolume: true,
      expectedStatus: "NO_PATH" as const,
      expectedBlocker: "invalid_target" as const,
      expectMatch: /TARGET_OCCUPIED:.*no standable cell within arrival radius 3/,
      expectNoMatch: null,
    },
    {
      label: "negative: 3d near radius=3 revealed solid after stalled search rejects via checkStalledTravelTarget",
      arrival: { kind: "near" as const, radius: 3, metric: "3d" as const },
      occludeNeighbors: false,
      revealSolidAfterSearch: true,
      allSolidVolume: true,
      expectedStatus: "NO_PATH" as const,
      expectedBlocker: "invalid_target" as const,
      expectMatch: /TARGET_OCCUPIED:.*no standable cell within arrival radius 3/,
      expectNoMatch: null,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      let searchCalls = 0;
      const spatial = createScriptedSpatial();
      spatial.setSearch(() => {
        searchCalls += 1;
        return Object.freeze({
          ...searchStatus(row.revealSolidAfterSearch ? "NO_PATH_IN_MEMORY" : "BUDGET_EXHAUSTED"),
          budget: row.revealSolidAfterSearch ? null : "edges",
          reason: row.revealSolidAfterSearch
            ? "no route found in memory"
            : "search stopped within its original cancellation or work budget",
          boundaries: Object.freeze([wallBoundary]),
        });
      });
      const baseBody = createFakeBody({
        position: { x: row.revealSolidAfterSearch ? -5.5 : -5.52, y: 33, z: 9.5 },
        solid: (x, y, z) => {
          if (row.allSolidVolume) {
            return Math.hypot(x - -7, y - 33, z - 4) <= 4.5 || y === 32;
          }
          if (x === -7 && y >= 34 && y <= 37 && z === 4) return true; // blocked center ceiling/headroom
          if (x === -8 && y === 32 && z === 4) return true; // standable neighbor floor
          if (x === -7 && y === 34 && z === 9) return true; // mid-route doorway blocker
          return y === 32 && x >= -6;
        },
      });
      const body =
        row.occludeNeighbors || row.revealSolidAfterSearch
          ? {
              ...baseBody,
              captureSnapshot(request?: Parameters<typeof baseBody.captureSnapshot>[0]) {
                const snap = baseBody.captureSnapshot(request);
                if (row.revealSolidAfterSearch && searchCalls > 0) {
                  return snap;
                }
                return {
                  ...snap,
                  observations: snap.observations.filter(
                    (obs) =>
                      !(
                        obs.subject.kind === "block" &&
                        obs.subject.position.z <= 6 &&
                        !(obs.subject.position.x === -7 && obs.subject.position.z === 4)
                      )
                  ),
                };
              },
            }
          : baseBody;
      const res = await navigationFor(body, spatial).travelTo({
        delegationId: `near-r3-${row.label.slice(0, 12)}`,
        target: { kind: "feet", position: { x: -7, y: 33, z: 4 } },
        arrival: row.arrival,
        budget: { maxSearchRuns: row.revealSolidAfterSearch ? 1 : 4 },
      });
      assert.equal(res.status, row.expectedStatus, res.summary);
      assert.equal(res.blockerKind, row.expectedBlocker, res.summary);
      assert.match(res.summary, row.expectMatch, res.summary);
      if (row.revealSolidAfterSearch) {
        assert.ok(searchCalls >= 1, "expected precheck to defer to search before stalled-target rejection");
      }
      if (row.expectNoMatch !== null) {
        assert.doesNotMatch(res.summary, row.expectNoMatch, res.summary);
      }
    });
  }
});

test("explore_toward rejects descending dead-end NO_PATH_IN_MEMORY prefixes, reports underground enclosed fact, and filters dead-end frontier relays", async (t) => {
  const stepDownTransitions = [
    transition("drop", { x: 0.5, y: 64, z: 0.5 }, { x: 1.5, y: 63, z: 0.5 }),
    transition("drop", { x: 1.5, y: 63, z: 0.5 }, { x: 2.5, y: 62, z: 0.5 }),
    transition("drop", { x: 2.5, y: 62, z: 0.5 }, { x: 3.5, y: 61, z: 0.5 }),
    transition("drop", { x: 3.5, y: 61, z: 0.5 }, { x: 4.5, y: 60, z: 0.5 }),
  ];

  const cases = [
    {
      label: "NE explore inside sealed W-up/E-down shaft rejects descending dead-end prefix and reports enclosed ceiling",
      direction: "NE" as const,
      maxDescent: undefined as number | undefined,
      searchStatusKind: "NO_PATH_IN_MEMORY" as const,
      searchReason: "no route found in memory",
      boundaryStatus: "BLOCKED" as const,
      expectWalked: false,
      expectStatus: "BLOCKED" as const,
      expectMatch: /enclosed\(sky=0, ceiling=stone@y=67\)/,
    },
    {
      label: "NE explore with maxDescent=4 hitting descent_limit on lateral dead-end still rejects descending prefix",
      direction: "NE" as const,
      maxDescent: 4,
      searchStatusKind: "NO_PATH_IN_MEMORY" as const,
      searchReason: "descent_limit",
      boundaryStatus: "BLOCKED" as const,
      expectWalked: false,
      expectStatus: "BLOCKED" as const,
      expectMatch: /enclosed\(sky=0, ceiling=stone@y=67\)/,
    },
    {
      label: "positive control: E explore descending toward unobserved INSUFFICIENT_EVIDENCE frontier still walks the prefix",
      direction: "E" as const,
      maxDescent: 8,
      searchStatusKind: "INSUFFICIENT_EVIDENCE" as const,
      searchReason: "frontier unknown",
      boundaryStatus: "UNKNOWN" as const,
      expectWalked: true,
      expectStatus: "INSUFFICIENT_EVIDENCE" as const,
      expectMatch: null,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      let walked = false;
      const spatial = createScriptedSpatial();
      spatial.setSearch(({ body }) => {
        if (walked) {
          return Object.freeze({
            ...searchStatus(row.searchStatusKind),
            reason: row.searchReason,
            boundaries: Object.freeze([
              {
                status: row.boundaryStatus,
                from: body.feet,
                to: { x: body.feet.x + 1, y: body.feet.y, z: body.feet.z },
                reason: row.boundaryStatus === "BLOCKED" ? "SOLID_OBSTRUCTION" : "UNKNOWN",
              },
            ]),
          });
        }
        return Object.freeze({
          ...searchStatus(row.searchStatusKind),
          reason: row.searchReason,
          prefix: Object.freeze({
            atStart: false,
            endpoint: { x: 4.5, y: 60, z: 0.5 },
            transitions: Object.freeze(stepDownTransitions),
          }),
          boundaries: Object.freeze([
            {
              status: row.boundaryStatus,
              from: { x: 4.5, y: 60, z: 0.5 },
              to: { x: 5.5, y: 60, z: 0.5 },
              reason: row.boundaryStatus === "BLOCKED" ? "SOLID_OBSTRUCTION" : "UNKNOWN",
            },
          ]),
        });
      });
      const baseBody = createFakeBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        solid: (x, y, z) => {
          if (x === 0 && z === 0 && (y === 64 || y === 65 || y === 66)) return false;
          if (y >= 67) return true;
          if (y <= 59) return true;
          return y < 64 - x;
        },
        walk: async (req) => {
          walked = true;
          const last = req.waypoints[req.waypoints.length - 1]!;
          baseBody.setPosition(last);
          return receipt("completed", null, "walk_waypoints", {
            reached: req.waypoints.length,
            total: req.waypoints.length,
          });
        },
        move: async () => {
          walked = true;
          baseBody.setPosition({ x: 1.5, y: 63, z: 0.5 });
          return receipt("completed", null, "move_step");
        },
        press: async () => {
          walked = true;
          baseBody.setPosition({ x: 1.5, y: 63, z: 0.5 });
          return receipt("completed", null, "press_keys");
        },
      });
      const body = {
        ...baseBody,
        readBlocks: (positions: readonly { readonly x: number; readonly y: number; readonly z: number }[]) => ({
          facts: positions.map((pos) => ({
            position: pos,
            status: "observed" as const,
            block: pos.y >= 67 || pos.y <= 59 || pos.y < 64 - pos.x ? "stone" : "air",
            properties: {},
          })),
        }),
        captureSnapshot: (req?: Parameters<typeof baseBody.captureSnapshot>[0]) => {
          const snap = baseBody.captureSnapshot(req);
          return Object.freeze({
            ...snap,
            observations: Object.freeze([
              ...snap.observations,
              Object.freeze({
                key: "self.status_summary",
                subject: Object.freeze({ kind: "self" as const }),
                property: Object.freeze({ name: "self.status_summary", namespace: "minecraft" as const }),
                value: Object.freeze({
                  type: "string" as const,
                  value: "health=20/20, cell=(0,64,0), light=0/15 (block=0, sky=0), no_sky_access",
                }),
                status: "observed" as const,
                observedAt: snap.capturedAt,
                provenance: Object.freeze({ origin: "local_sensor" as const, method: "bot.entity" }),
              }),
            ]),
          });
        },
      };
      const res = await navigationFor(body, spatial).exploreToward({
        delegationId: `explore-deadend-${row.label.slice(0, 12)}`,
        direction: row.direction,
        distance: 24,
        maxLateral: 8,
        ...(row.maxDescent === undefined ? {} : { maxDescent: row.maxDescent }),
        unknownFrontierPolicy: "stop",
      });
      if (row.expectWalked) {
        assert.ok(res.segments.length >= 1, res.summary);
      } else {
        assert.equal(res.segments.length, 0, res.summary);
      }
      assert.equal(res.status, row.expectStatus, res.summary);
      if (row.expectMatch !== null) {
        assert.match(res.summary, row.expectMatch, res.summary);
      }
    });
  }

  await t.test("nearbyFrontierRelay skips visited forward cells whose ahead cells are observed solid while keeping open/unobserved relays", async (t) => {
    const visits = [
      { dimension: "overworld", position: { x: 0, y: 64, z: 0 }, visitedAt: NAVIGATION_NOW, stale: false, fromPriorSession: false },
      { dimension: "overworld", position: { x: 8, y: 64, z: 0 }, visitedAt: NAVIGATION_NOW, stale: false, fromPriorSession: false },
      { dimension: "overworld", position: { x: 5, y: 64, z: 0 }, visitedAt: NAVIGATION_NOW, stale: false, fromPriorSession: false },
    ];
    const harness = await createSpatialHarness({ sessionId: "deadend-relay", readFootprints: () => visits });
    t.after(() => harness.dispose());
    await harness.memory.initialize();
    const cage = [-1, 0, 1].flatMap((x) =>
      [-1, 0, 1].flatMap((z) =>
        [63, 64, 65, 66].map((y) =>
          blockStateObservation({ x, y, z }, x === 0 && z === 0 && (y === 64 || y === 65) ? "air" : "stone")
        )
      )
    );
    // Further cell (8,64,0) is observed blocked ahead at (9,64,0)/(9,65,0); closer (5,64,0) is unobserved ahead.
    const seeded = await harness.memory.ingestSnapshot(
      snapshotOf(
        [
          ...cage,
          blockStateObservation({ x: 8, y: 64, z: 0 }, "air"),
          blockStateObservation({ x: 9, y: 64, z: 0 }, "stone"),
          blockStateObservation({ x: 9, y: 65, z: 0 }, "stone"),
          blockStateObservation({ x: 5, y: 64, z: 0 }, "air"),
        ],
        { capturedAt: NAVIGATION_NOW }
      )
    );
    assert.ok(seeded.ok);
    const nav = createMinecraftNavigation({ body: createFakeBody(), spatial: harness.memory, now: () => NAVIGATION_NOW });
    const res = await nav.exploreToward({
      delegationId: "skip-solid-relay",
      direction: "E",
      distance: 16,
      maxLateral: 2,
      unknownFrontierPolicy: "stop",
    });
    assert.equal(res.status, "BLOCKED", res.summary);
    assert.ok(res.summary.includes("nearbyFrontierRelay=(5,64,0)"), res.summary);
    assert.equal(res.summary.includes("nearbyFrontierRelay=(8,64,0)"), false, res.summary);
  });
});

test("travel_to and explore_toward block immediately with riding when mounted in a vehicle", async (t) => {
  const makeMountedBody = () => {
    const base = createFakeBody({ position: { x: 120.5, y: 62.56, z: -70.5 } });
    return {
      ...base,
      captureSnapshot: (req?: Parameters<typeof base.captureSnapshot>[0]) => {
        const snap = base.captureSnapshot(req);
        return Object.freeze({
          ...snap,
          observations: Object.freeze([
            ...snap.observations,
            Object.freeze({
              key: "self.vehicle",
              subject: Object.freeze({ kind: "self" as const }),
              property: Object.freeze({ name: "self.vehicle", namespace: "minecraft" as const }),
              value: Object.freeze({
                type: "json" as const,
                schemaId: "minecraft.entity_ref.v1",
                value: Object.freeze({
                  entityId: "450498",
                  name: "boat",
                  type: "object",
                  position: Object.freeze({ x: 120.5, y: 62.56, z: -70.5 }),
                  velocity: Object.freeze({ x: 0, y: 0, z: 0 }),
                }),
              }),
              status: "observed" as const,
              observedAt: snap.capturedAt,
              provenance: Object.freeze({ origin: "local_sensor" as const, method: "bot.vehicle" }),
            }),
          ]),
        });
      },
    };
  };

  await t.test("travel_to stops with BLOCKED / riding before searching or stepping", async () => {
    const spatial = createScriptedSpatial();
    const res = await navigationFor(makeMountedBody(), spatial).travelTo({
      delegationId: "mounted-travel",
      target: { kind: "feet", position: { x: 130, y: 63, z: -70 } },
    });
    assert.equal(res.status, "BLOCKED", res.summary);
    assert.equal(res.stopReason, "riding", res.summary);
    assert.match(res.summary, /boat#450498.*vehicle\.dismount/i, res.summary);
    assert.deepEqual(res.segments, []);
    assert.deepEqual(res.actions, []);
  });

  await t.test("explore_toward stops with BLOCKED / riding before searching or stepping", async () => {
    const spatial = createScriptedSpatial();
    const res = await navigationFor(makeMountedBody(), spatial).exploreToward({
      delegationId: "mounted-explore",
      direction: "E",
      distance: 20,
      maxLateral: 4,
    });
    assert.equal(res.status, "BLOCKED", res.summary);
    assert.equal(res.stopReason, "riding", res.summary);
    assert.match(res.summary, /boat#450498.*vehicle\.dismount/i, res.summary);
    assert.deepEqual(res.segments, []);
    assert.deepEqual(res.actions, []);
  });
});
