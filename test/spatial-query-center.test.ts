import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftBaseTemplates } from "../src/base/index.ts";
import {
  createMinecraftCapabilities,
  type MinecraftCapabilitySpatialPort,
  type MinecraftSpatialQueryRequest,
} from "../src/capabilities/index.ts";
import { CAPABILITY_NOW, CAPABILITY_OWNER, createCapabilityBody } from "./fixtures/capability-body.ts";

type SearchAnchors = NonNullable<MinecraftCapabilitySpatialPort["searchAnchors"]>;
type SearchResult = Awaited<ReturnType<SearchAnchors>>;

const feet = { x: 230, y: 65, z: -202 };
const center = { x: 80, y: 28, z: -210 };
const scope = {
  worldId: "ludens:world",
  generation: "test-generation",
  spaceId: "overworld",
  representation: "voxel-3d" as const,
  frameRef: { providerId: "test-provider", resourceType: "spatial.frame", resourceId: "minecraft:voxel-grid/v1" },
  sourceProviderId: "test-provider",
  sourceEpoch: "3",
};
const legacyResult = {
  anchors: [
    { id: "table", category: "station", label: "crafting_table", coordinates: [81, 29, -209], observedAt: CAPABILITY_NOW },
    { id: "furnace", category: "station", label: "furnace", coordinates: [230, 65, -202], observedAt: CAPABILITY_NOW, stale: true },
    { id: "chest", category: "container", label: "chest", coordinates: [82, 28, -210], observedAt: CAPABILITY_NOW },
  ],
  truncated: false,
  diagnostics: {
    completeness: "complete",
    failedProviderIds: [],
    notQueriedProviderIds: [],
    truncated: false,
    issues: [],
  },
} satisfies SearchResult;

function spatialQueryHarness(searchAnchors: SearchAnchors, positionUnknown = false) {
  const body = createCapabilityBody({ position: feet, positionUnknown });
  const capabilities = createMinecraftCapabilities({
    body,
    spatial: {
      ingestSnapshot: async () => ({ ok: true }),
      createScope: (spaceId) => ({ ...scope, spaceId }),
      searchAnchors,
    },
  });
  const template = createMinecraftBaseTemplates({
    actions: { ...body.actions, moveStep: async () => assert.fail("spatial query must be read-only") },
    capabilities: () => capabilities,
    environment: () => ({
      ...body.readEnvironmentIdentity(),
      ownerId: CAPABILITY_OWNER,
      worldGeneration: scope.generation,
    }),
    now: () => CAPABILITY_NOW,
  }).find((entry) => entry.bindingKey === "minecraft-mineflayer/base/spatial_query");
  assert.ok(template);
  return { capabilities, template };
}

const tableAnchor = {
  category: "station",
  label: "crafting_table",
  position: { x: 81, y: 29, z: -209 },
  observedAt: CAPABILITY_NOW,
  stale: false,
};
const furnaceAnchor = {
  category: "station",
  label: "furnace",
  position: feet,
  observedAt: CAPABILITY_NOW,
  stale: true,
};

test("spatial.query gives dense pillars one preview slot each and keeps a rarer marker visible", async () => {
  const pillars = [81, 101, 121].flatMap((baseX) => Array.from({ length: 12 }, (_, index) => ({
    id: `brick-${baseX}-${index}`,
    category: "place" as const,
    label: "nether_bricks",
    coordinates: [baseX + index % 2, 29 + Math.floor(index / 4), -210 + Math.floor(index / 2) % 2],
    observedAt: CAPABILITY_NOW,
  })));
  const fence = {
    id: "fence",
    category: "place" as const,
    label: "nether_brick_fence",
    coordinates: [82, 32, -210],
    observedAt: CAPABILITY_NOW,
  };
  const { capabilities } = spatialQueryHarness(async () => ({
    ...legacyResult,
    anchors: [...pillars, fence],
  }));

  const out = await capabilities.querySpatial({ center, limit: 3 });
  assert.equal(out.status, "completed");
  assert.equal(out.truncated, true);
  assert.deepEqual(out.anchors.map(({ label, position }) => ({ label, position })), [
    { label: "nether_bricks", position: { x: 81, y: 29, z: -210 } },
    { label: "nether_brick_fence", position: { x: 82, y: 32, z: -210 } },
    { label: "nether_bricks", position: { x: 101, y: 29, z: -210 } },
  ]);
  assert.match(out.anchors[0]?.note ?? "", /12.*x=81\.\.82,y=29\.\.31,z=-210\.\.-209 2x3x2/);
  assert.match(out.anchors[2]?.note ?? "", /12.*x=101\.\.102,y=29\.\.31,z=-210\.\.-209 2x3x2/);
  assert.match(out.summary, /37 matched.*counts: nether_bricks=36, nether_brick_fence=1/);

  const complete = await capabilities.querySpatial({ center, mode: "anchors", limit: 4 });
  assert.equal(complete.truncated, false);
  assert.deepEqual(complete.anchors.map(({ position }) => position?.x), [81, 101, 121, 82]);
});

test("spatial.query preserves nearby pairs and sparse same-label anchors", async () => {
  const { capabilities } = spatialQueryHarness(async () => ({
    ...legacyResult,
    anchors: [81, 82, 101, 121, 141, 161].map((x) => ({
      id: `brick-${x}`,
      category: "place" as const,
      label: "nether_bricks",
      coordinates: [x, 29, -210],
      observedAt: CAPABILITY_NOW,
    })),
  }));

  const out = await capabilities.querySpatial({ center });
  assert.equal(out.truncated, false);
  assert.deepEqual(out.anchors.map(({ position, note }) => [position?.x, note]), [
    [81, undefined], [82, undefined], [101, undefined],
    [121, undefined], [141, undefined], [161, undefined],
  ]);
});

const centerCases = [
  {
    label: "explicit center far from readable feet",
    positionUnknown: false,
    input: { center },
    forwardedCenter: { center: [80, 28, -210] },
    expected: [{ ...tableAnchor, distance: 2.6 }],
  },
  {
    label: "explicit center with unreadable feet",
    positionUnknown: true,
    input: { center },
    forwardedCenter: { center: [80, 28, -210] },
    expected: [{ ...tableAnchor, distance: 2.6 }],
  },
  {
    label: "omitted center defaults to feet",
    positionUnknown: false,
    input: {},
    forwardedCenter: { center: [230, 65, -202] },
    expected: [{ ...furnaceAnchor, distance: 0.9 }],
  },
  {
    label: "omitted center with unreadable feet",
    positionUnknown: true,
    input: {},
    forwardedCenter: {},
    expected: [{ ...tableAnchor, distance: null }, { ...furnaceAnchor, distance: null }],
  },
];

for (const row of centerCases) {
  test(`spatial.query anchors uses ${row.label}`, async () => {
    const calls: Parameters<SearchAnchors>[0][] = [];
    const { capabilities, template } = spatialQueryHarness(async (query) => {
      calls.push(query);
      return legacyResult;
    }, row.positionUnknown);
    const input = { category: "station", maxDistance: 32, ...row.input } satisfies MinecraftSpatialQueryRequest;
    const expectedQuery = {
      scope,
      query: "station",
      category: "station",
      maxDistance: 32,
      limit: 64,
      ...row.forwardedCenter,
    };

    const direct = await capabilities.querySpatial(input);
    assert.deepEqual(calls, [expectedQuery]);
    assert.equal(direct.status, "completed");
    assert.deepEqual(direct.anchors, row.expected);

    const base = await template.invoke({ operationId: "op.query-anchors", inputs: input, reservedEffects: [] });
    assert.deepEqual(calls, [expectedQuery, expectedQuery]);
    assert.ok("receipt" in base);
    assert.equal(base.receipt.status, "completed");
    const output = base.output;
    assert.ok(output && typeof output === "object" && "anchors" in output);
    assert.deepEqual(
      output.anchors,
      row.expected.map(({ distance, ...anchor }) => distance === null ? anchor : { ...anchor, distance })
    );
  });
}

const backendCounts = {
  totalMatched: 24,
  labelCounts: [{ category: "station", label: "crafting_table", count: 24 }],
} satisfies Partial<SearchResult>;

const countCases: readonly {
  readonly label: string;
  readonly maxDistance?: number;
  readonly result: SearchResult;
  readonly summary: RegExp;
}[] = [
  {
    label: "exact counts from a backend that applied both filters",
    maxDistance: 32,
    result: {
      ...legacyResult,
      ...backendCounts,
      anchors: [legacyResult.anchors[0]!],
      truncated: true,
      preFiltered: true,
    },
    summary: /, 24 matched \(truncated\).*counts: crafting_table=24$/,
  },
  {
    label: "lower-bound counts from legacy results with a radius",
    maxDistance: 32,
    result: { ...legacyResult, ...backendCounts, truncated: true, totalMatched: 28 },
    summary: /, at least 1 matched \(truncated\).*counts: crafting_table>=1$/,
  },
  {
    label: "category counts from complete legacy label totals without a radius",
    result: {
      ...legacyResult,
      truncated: true,
      totalMatched: 28,
      labelCounts: [
        ...backendCounts.labelCounts,
        { category: "station", label: "furnace", count: 1 },
        { category: "container", label: "chest", count: 3 },
      ],
    },
    summary: /, 25 matched \(truncated\).*counts: crafting_table=24, furnace=1$/,
  },
  {
    label: "lower-bound counts when the backend omits per-label totals",
    maxDistance: 32,
    result: {
      ...legacyResult,
      truncated: true,
      preFiltered: true,
      totalMatched: 24,
      anchors: [legacyResult.anchors[0]!],
    },
    summary: /, at least 1 matched \(truncated\).*counts: crafting_table>=1$/,
  },
  {
    label: "lower-bound counts when the backend omits the total",
    maxDistance: 32,
    result: {
      ...legacyResult,
      truncated: true,
      preFiltered: true,
      labelCounts: backendCounts.labelCounts,
      anchors: [legacyResult.anchors[0]!],
    },
    summary: /, at least 1 matched \(truncated\).*counts: crafting_table>=1$/,
  },
];

for (const { label, maxDistance, result, summary } of countCases) {
  test(`spatial.query anchors reports ${label}`, async () => {
    const calls: Parameters<SearchAnchors>[0][] = [];
    const { capabilities } = spatialQueryHarness(async (query) => {
      calls.push(query);
      return result;
    });
    const out = await capabilities.querySpatial({
      category: "station",
      query: "c",
      center,
      ...(maxDistance === undefined ? {} : { maxDistance }),
    });
    assert.deepEqual(calls, [{
      scope,
      query: "c",
      center: [80, 28, -210],
      category: "station",
      ...(maxDistance === undefined ? {} : { maxDistance }),
      limit: 64,
    }]);
    assert.equal(out.status, "completed");
    assert.equal(out.truncated, true);
    assert.match(out.summary, summary);
  });
}

const invalidReferences = [
  { input: { mode: "anchors", center: { x: Number.NaN, y: 64, z: 0 } }, field: "center" },
  { input: { mode: "deepest", center: { x: 80, y: Number.POSITIVE_INFINITY, z: -210 } }, field: "center" },
  { input: { mode: "farthest", direction: "E", origin: { x: 0, y: 64, z: Number.POSITIVE_INFINITY } }, field: "origin" },
] as const satisfies readonly {
  readonly input: MinecraftSpatialQueryRequest;
  readonly field: string;
}[];

for (const { input, field } of invalidReferences) {
  test(`spatial.query rejects a non-finite ${field} in ${input.mode} mode`, async () => {
    const { capabilities, template } = spatialQueryHarness(async () => legacyResult);
    const out = await capabilities.querySpatial(input);
    assert.equal(out.status, "rejected");
    assert.equal(out.stopReason, "invalid_input");
    assert.equal(out.summary, `${field} must be a finite {x, y, z} position`);
    assert.equal(template.validateInputs?.(input).ok, false);
  });
}

const explicitFootprintReferences = [
  { mode: "deepest", center },
  { mode: "farthest", origin: center, direction: "E" },
] as const satisfies readonly MinecraftSpatialQueryRequest[];

for (const input of explicitFootprintReferences) {
  test(`spatial.query ${input.mode} accepts an explicit reference with unreadable feet`, async () => {
    const { capabilities } = spatialQueryHarness(async () => assert.fail("footprint queries use visited points"), true);
    const out = await capabilities.querySpatial(input);
    assert.equal(out.status, "completed");
    assert.equal(out.mode, input.mode);
    assert.deepEqual(out.points, []);
  });
}

test("spatial.query passes the caller's cancellation signal to anchor search", async () => {
  const controller = new AbortController();
  let receivedSignal: AbortSignal | undefined;
  let observedAbort = false;
  const { template } = spatialQueryHarness(async (_query, context) => {
    receivedSignal = context.signal;
    context.signal?.addEventListener("abort", () => { observedAbort = true; }, { once: true });
    controller.abort();
    return legacyResult;
  });

  await template.invoke({
    operationId: "op.cancel-anchor-search",
    inputs: { center },
    reservedEffects: [],
    signal: controller.signal,
  });
  assert.equal(receivedSignal, controller.signal);
  assert.equal(observedAbort, true);
});

test("spatial.query summary flags explicit target terms with zero direct matches", async (t) => {
  const cases = [
    {
      label: "English explicit target missing from matched fortress anchors",
      query: "fortress blaze spawner corridor",
      anchors: [
        { id: "p1", category: "place" as const, label: "blaze_kill_station", coordinates: [10, 67, 10] as const, observedAt: 10 },
      ],
      expectedPrefix: "(0 direct matches for: spawner)",
    },
    {
      label: "Chinese explicit target missing from matched fortress anchors",
      query: "fortress 刷怪笼 走廊",
      anchors: [
        { id: "p1", category: "place" as const, label: "fortress_north", coordinates: [10, 67, 10] as const, observedAt: 10 },
      ],
      expectedPrefix: "(0 direct matches for: spawner)",
    },
    {
      label: "explicit target present in anchors omits missing prefix",
      query: "fortress spawner",
      anchors: [
        { id: "r1", category: "resource" as const, label: "spawner", coordinates: [10, 67, 10] as const, observedAt: 10 },
      ],
      expectedPrefix: null,
    },
    {
      label: "broad fortress query without explicit block target omits missing prefix",
      query: "fortress corridor",
      anchors: [
        { id: "p1", category: "place" as const, label: "fortress_north", coordinates: [10, 67, 10] as const, observedAt: 10 },
      ],
      expectedPrefix: null,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const { capabilities } = spatialQueryHarness(async () => ({
        scope: { worldId: "minecraft:test", spaceId: "the_nether", representation: "voxel-3d" },
        anchors: row.anchors,
        truncated: false,
      }));
      const out = await capabilities.querySpatial({ query: row.query });
      assert.equal(out.status, "completed");
      if (row.expectedPrefix === null) {
        assert.doesNotMatch(out.summary, /0 direct matches for:/);
      } else {
        assert.ok(out.summary.includes(row.expectedPrefix), out.summary);
      }
    });
  }
});
