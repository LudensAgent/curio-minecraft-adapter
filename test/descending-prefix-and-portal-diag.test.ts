import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { describeNetherPortalOpening } from "../src/capabilities/portal.ts";
import { createMinecraftNavigation } from "../src/navigation/index.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import { NAVIGATION_NOW, createNavigationHarness } from "./fixtures/navigation-fixtures.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";

test("descending detour BUDGET_EXHAUSTED prefixes are preserved or truncated instead of silently dropped", async (t) => {
  const cases = [
    {
      name: "steep descent detour below target.y - 4.5 with 3D progress walks prefix",
      start: { x: 84.5, y: 67, z: -238.5 },
      target: { x: 96, y: 14, z: -215 },
      transitions: [
        { kind: "walk" as const, from: { x: 84.5, y: 67, z: -238.5 }, to: { x: 84.5, y: 67, z: -237.5 }, cost: 1, hazards: [] },
        { kind: "drop" as const, from: { x: 84.5, y: 67, z: -237.5 }, to: { x: 87.5, y: 9, z: -170.5 }, cost: 20, hazards: [] },
      ],
      endpoint: { x: 87.5, y: 9, z: -170.5 },
      expectSegments: true,
      expectDiagnosticPattern: null,
    },
    {
      name: "extreme downward overshoot truncates to last safe progressing step",
      start: { x: 84.5, y: 67, z: -238.5 },
      target: { x: 96, y: 14, z: -215 },
      transitions: [
        { kind: "walk" as const, from: { x: 84.5, y: 67, z: -238.5 }, to: { x: 85.5, y: 67, z: -237.5 }, cost: 1, hazards: [] },
        { kind: "drop" as const, from: { x: 85.5, y: 67, z: -237.5 }, to: { x: 85.5, y: 66, z: -237.5 }, cost: 1, hazards: [] },
        { kind: "drop" as const, from: { x: 85.5, y: 66, z: -237.5 }, to: { x: 87.5, y: -10, z: -170.5 }, cost: 20, hazards: [] },
      ],
      endpoint: { x: 87.5, y: -10, z: -170.5 },
      expectSegments: true,
      expectMinLastY: 66,
      expectDiagnosticPattern: null,
    },
    {
      name: "climb-then-drop prefix does not truncate onto step exceeding upward Y bound",
      start: { x: 84.5, y: 67, z: -238.5 },
      target: { x: 96, y: 67, z: -215 },
      transitions: [
        { kind: "step" as const, from: { x: 84.5, y: 67, z: -238.5 }, to: { x: 85.5, y: 80, z: -236.5 }, cost: 5, hazards: [] },
        { kind: "drop" as const, from: { x: 85.5, y: 80, z: -236.5 }, to: { x: 85.5, y: 60, z: -236.5 }, cost: 10, hazards: [] },
      ],
      endpoint: { x: 85.5, y: 60, z: -236.5 },
      expectSegments: false,
      expectMinLastY: null,
      expectDiagnosticPattern: /skipped downward partial prefix to y=60/,
    },
    {
      name: "flat target still rejects downward prefix and surfaces skipped diagnostic",
      start: { x: 84.5, y: 67, z: -238.5 },
      target: { x: 96, y: 67, z: -215 },
      transitions: [
        { kind: "drop" as const, from: { x: 84.5, y: 67, z: -238.5 }, to: { x: 84.5, y: 60, z: -238.5 }, cost: 5, hazards: [] },
      ],
      endpoint: { x: 84.5, y: 60, z: -238.5 },
      expectSegments: false,
      expectMinLastY: null,
      expectDiagnosticPattern: /skipped downward partial prefix to y=60/,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      let calls = 0;
      const body = createFakeBody({
        position: { ...row.start },
        solid: (_x, y) => y < row.start.y,
      });
      const navigation = createMinecraftNavigation({
        body,
        spatial: {
          ...harness.memory,
          async searchRouteCandidate(request) {
            calls += 1;
            const from = request.body.feet;
            const base = await harness.memory.searchRouteCandidate(request);
            if (calls > 1) {
              return {
                ...base,
                status: "BUDGET_EXHAUSTED",
                budget: "time",
                reason: "search stopped within its original cancellation or work budget",
                points: [from],
                transitions: [],
                boundaries: [],
                prefix: null,
              };
            }
            const distToTarget = Math.hypot(
              row.endpoint.x - row.target.x,
              row.endpoint.y - row.target.y,
              row.endpoint.z - row.target.z
            );
            return {
              ...base,
              status: "BUDGET_EXHAUSTED",
              budget: "time",
              reason: "search stopped within its original cancellation or work budget",
              points: [from],
              transitions: [],
              boundaries: [],
              prefix: {
                points: [from, ...row.transitions.map((step) => step.to)],
                transitions: [...row.transitions],
                endpoint: row.endpoint,
                distanceToTarget: distToTarget,
                atTarget: false,
                atStart: false,
              },
            };
          },
          async verifyRouteTransition() {
            return {
              status: "OPEN" as const,
              reasons: [],
              checkedAt: NAVIGATION_NOW + 1,
              evidenceMode: "current" as const,
            };
          },
        },
        now: () => NAVIGATION_NOW + 1,
      });

      const result = await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "feet", position: { ...row.target } },
        arrival: { kind: "near", radius: 3 },
      });

      if (row.expectSegments) {
        assert.ok(result.segments.length > 0, `expected prefix execution, got: ${result.summary}`);
        if ("expectMinLastY" in row && row.expectMinLastY !== null) {
          assert.ok((result.lastPosition?.y ?? -Infinity) >= row.expectMinLastY, result.summary);
        }
      } else {
        assert.equal(result.segments.length, 0, result.summary);
        assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
        if (row.expectDiagnosticPattern !== null) {
          assert.match(result.summary, row.expectDiagnosticPattern);
        }
      }
    });
  }
});

test("describeNetherPortalOpening and portal/travel diagnostics report axis and open floor faces", async (t) => {
  await t.test("describeNetherPortalOpening table", () => {
    const cases = [
      {
        name: "x-axis portal reports N/S open faces at lowest portal Y",
        pos: { x: 100, y: 72, z: -268 },
        blocks: new Map([
          ["100,72,-268", { block: "nether_portal", properties: { axis: "x" } }],
          ["100,71,-268", { block: "nether_portal", properties: { axis: "x" } }],
          ["100,70,-268", { block: "nether_portal", properties: { axis: "x" } }],
          ["100,69,-268", { block: "obsidian", properties: {} }],
        ]),
        expected: "nether_portal axis=x opens on N/S at floor y=70: (100,70,-269) or (100,70,-267) (E/W are frame pillars)",
      },
      {
        name: "x-axis portal top row with obsidian lintel warns against mining top frame",
        pos: { x: 132, y: -16, z: 206 },
        blocks: new Map([
          ["132,-15,206", { block: "obsidian", properties: {} }],
          ["132,-16,206", { block: "nether_portal", properties: { axis: "x" } }],
          ["132,-17,206", { block: "nether_portal", properties: { axis: "x" } }],
          ["132,-18,206", { block: "nether_portal", properties: { axis: "x" } }],
          ["132,-19,206", { block: "obsidian", properties: {} }],
        ]),
        expected: "nether_portal axis=x opens on N/S at floor y=-18: (132,-18,205) or (132,-18,207) (E/W are frame pillars); top frame obsidian at y=-15 blocks head at y=-16 (enter at y=-18, do not mine frame)",
      },
      {
        name: "z-axis portal reports E/W open faces at floor Y",
        pos: { x: 10, y: 65, z: 20 },
        blocks: new Map([
          ["10,65,20", { block: "nether_portal", properties: { axis: "z" } }],
          ["10,64,20", { block: "nether_portal", properties: { axis: "z" } }],
          ["10,63,20", { block: "obsidian", properties: {} }],
        ]),
        expected: "nether_portal axis=z opens on E/W at floor y=64: (9,64,20) or (11,64,20) (N/S are frame pillars)",
      },
      {
        name: "missing axis at single Y returns null",
        pos: { x: 1, y: 64, z: 0 },
        blocks: new Map([
          ["1,64,0", { block: "nether_portal", properties: {} }],
          ["1,63,0", { block: "obsidian", properties: {} }],
        ]),
        expected: null,
      },
      {
        name: "non-portal block returns null",
        pos: { x: 1, y: 64, z: 0 },
        blocks: new Map([["1,64,0", { block: "stone", properties: {} }]]),
        expected: null,
      },
    ] as const;

    for (const row of cases) {
      const got = describeNetherPortalOpening(
        (positions) => ({
          facts: positions.map((p) => {
            const hit = row.blocks.get(`${p.x},${p.y},${p.z}`);
            return hit === undefined
              ? { status: "observed", block: "air", properties: {} }
              : { status: "observed", block: hit.block, properties: hit.properties };
          }),
        }),
        row.pos
      );
      assert.equal(got, row.expected, row.name);
    }
  });

  await t.test("traversePortal portal_out_of_reach includes factual portal opening geometry", async () => {
    const baseBody = createCapabilityBody({
      position: { x: 102.3, y: 68, z: -267.5 },
      blockAt: (x, y, z) =>
        x === 100 && z === -268 && y >= 70 && y <= 72 ? "nether_portal" : y <= 67 ? "stone" : "air",
    });
    const body = {
      ...baseBody,
      readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => {
        const res = baseBody.readBlocks(positions);
        return {
          ...res,
          facts: res.facts.map((fact) =>
            fact.block === "nether_portal"
              ? { ...fact, properties: { axis: "x" } }
              : fact
          ),
        };
      },
    };
    const res = await createMinecraftCapabilities({ body, worldGeneration: "gen-1" }).traversePortal({
      entrance: { x: 100, y: 72, z: -268 },
      expectedBlock: "nether_portal",
      maxWaitMs: 2000,
    });
    assert.equal(res.status, "blocked");
    assert.equal(res.stopReason, "portal_out_of_reach");
    assert.match(res.summary, /nether_portal axis=x opens on N\/S at floor y=70: \(100,70,-269\) or \(100,70,-267\)/);
  });

  await t.test("travel_to reach-block failure on nether_portal appends opening geometry without mutating target", async (t) => {
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    const baseBody = createFakeBody({
      position: { x: 102.3, y: 68, z: -267.5 },
      solid: (_x, y) => y <= 67,
    });
    const body = {
      ...baseBody,
      readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => ({
        dimension: "overworld",
        sourceEpoch: 1,
        facts: positions.map((p) => {
          const isPortal = p.x === 100 && p.z === -268 && p.y >= 70 && p.y <= 72;
          return {
            position: p,
            status: "observed" as const,
            block: isPortal ? "nether_portal" : p.y <= 67 ? "stone" : "air",
            properties: isPortal ? { axis: "x" } : {},
            observedAt: NAVIGATION_NOW + 1,
          };
        }),
      }),
    };
    const navigation = createMinecraftNavigation({
      body,
      spatial: {
        ...harness.memory,
        async searchRouteCandidate(request) {
          const base = await harness.memory.searchRouteCandidate(request);
          return {
            ...base,
            status: "INSUFFICIENT_EVIDENCE",
            reason: "unobserved terrain",
            points: [request.body.feet],
            transitions: [],
            boundaries: [],
            prefix: null,
          };
        },
      },
      now: () => NAVIGATION_NOW + 1,
    });

    const result = await navigation.travelTo({
      delegationId: "portal-reach-block-diag",
      target: { kind: "reach-block", position: { x: 100, y: 72, z: -268 } },
      arrival: { kind: "reach-block", radius: 3 },
    });
    assert.equal(result.status, "INSUFFICIENT_EVIDENCE", result.summary);
    assert.match(result.summary, /nether_portal axis=x opens on N\/S at floor y=70: \(100,70,-269\) or \(100,70,-267\)/);
  });
});
