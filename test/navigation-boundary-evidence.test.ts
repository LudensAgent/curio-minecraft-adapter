import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_BOUNDARY_OBSERVATION_CELLS,
  boundaryObservationCells,
  boundaryObservationKey,
  selectBoundaryForObservation,
} from "../src/navigation/boundary-evidence.ts";
import type { MinecraftRouteBoundary } from "../src/spatial/navigation-types.ts";

function boundary(
  from: { x: number; y: number; z: number },
  to: { x: number; y: number; z: number },
  status: MinecraftRouteBoundary["status"] = "UNKNOWN",
  supportColumn?: { minY: number; maxY: number },
  evidenceCells?: readonly { x: number; y: number; z: number }[]
): MinecraftRouteBoundary {
  return Object.freeze({
    from,
    to,
    status,
    reason: "fixture boundary",
    ...(supportColumn === undefined ? {} : { supportColumn }),
    ...(evidenceCells === undefined ? {} : { evidenceCells }),
  });
}

const key = (cell: { x: number; y: number; z: number }): string =>
  `${cell.x},${cell.y},${cell.z}`;

interface CellCase {
  readonly name: string;
  readonly boundary: MinecraftRouteBoundary;
  readonly bearing: { readonly x: number; readonly z: number };
  readonly corridor?: {
    readonly origin: { readonly x: number; readonly y: number; readonly z: number };
    readonly maxLateral: number;
  };
  readonly includes: readonly string[];
  readonly excludes?: readonly string[];
  readonly length: number;
}

const CELL_CASES: readonly CellCase[] = [
  {
    name: "horizontal includes the next stance and sides within the corridor",
    boundary: boundary({ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }),
    bearing: { x: 1, z: 0 },
    corridor: { origin: { x: 0.5, y: 64, z: 0.5 }, maxLateral: 1 },
    includes: [
      "1,63,0",
      "1,64,0",
      "1,65,0",
      "2,63,0",
      "2,64,0",
      "2,65,0",
      "0,63,0",
      "0,64,0",
      "0,65,0",
      "1,64,1",
      "1,64,-1",
    ],
    length: 15,
  },
  {
    name: "diagonal reads both corner columns",
    boundary: boundary({ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 1 }),
    bearing: { x: 1, z: 1 },
    corridor: { origin: { x: 0.5, y: 64, z: 0.5 }, maxLateral: 2 },
    includes: ["2,64,2", "0,64,1", "1,64,0", "1,64,1"],
    length: 15,
  },
  {
    name: "zero lateral corridor skips side probes",
    boundary: boundary({ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }),
    bearing: { x: 1, z: 0 },
    corridor: { origin: { x: 0.5, y: 64, z: 0.5 }, maxLateral: 0 },
    includes: ["1,64,0", "2,64,0"],
    excludes: ["1,64,1", "1,64,-1"],
    length: 9,
  },
  {
    name: "beyond stance outside the lateral corridor is skipped",
    boundary: boundary({ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 1 }),
    bearing: { x: 1, z: 0 },
    corridor: { origin: { x: 0.5, y: 64, z: 0.5 }, maxLateral: 1 },
    includes: ["1,64,1", "1,64,0", "0,64,1", "0,64,0"],
    excludes: ["2,64,2"],
    length: 12,
  },
  {
    name: "missing support reads down to the scanned bottom",
    boundary: boundary(
      { x: 0, y: 64, z: 0 },
      { x: 1, y: 60, z: 0 },
      "UNKNOWN",
      { minY: 56, maxY: 59 }
    ),
    bearing: { x: 1, z: 0 },
    includes: ["1,59,0", "1,58,0", "1,57,0", "1,56,0", "2,60,0"],
    length: MAX_BOUNDARY_OBSERVATION_CELLS,
  },
  {
    name: "vertical reads the column without side probes",
    boundary: boundary({ x: 0, y: 64, z: 0 }, { x: 0, y: 62, z: 0 }),
    bearing: { x: 1, z: 0 },
    includes: ["0,60,0", "0,61,0", "0,62,0", "0,63,0", "0,64,0", "0,65,0"],
    length: 6,
  },
  {
    name: "self boundary falls back to the frozen bearing",
    boundary: boundary({ x: 0, y: 64, z: 0 }, { x: 0, y: 64, z: 0 }, "BLOCKED"),
    bearing: { x: 0, z: 1 },
    includes: ["0,63,0", "0,64,0", "0,65,0", "0,64,1", "0,63,1", "0,65,1"],
    length: 12,
  },
  {
    name: "gate evidenceCells are prioritized ahead of the generic stencil",
    boundary: boundary(
      { x: 0, y: 64, z: 0 },
      { x: 1, y: 65, z: 0 },
      "UNKNOWN",
      undefined,
      [
        { x: 0, y: 66, z: 0 },
        { x: 1, y: 67, z: 0 },
      ]
    ),
    bearing: { x: 1, z: 0 },
    corridor: { origin: { x: 0.5, y: 64, z: 0.5 }, maxLateral: 1 },
    includes: ["0,66,0", "1,67,0", "1,64,0", "1,65,0", "1,66,0"],
    length: MAX_BOUNDARY_OBSERVATION_CELLS,
  },
  {
    name: "fractional body footprint includes overhanging corner columns",
    boundary: boundary(
      { x: -845.814, y: 87, z: -148.719 },
      { x: -846.814, y: 87, z: -148.719 },
      "UNKNOWN"
    ),
    bearing: { x: -1, z: 0 },
    corridor: { origin: { x: -845.814, y: 87, z: -148.719 }, maxLateral: 1 },
    includes: ["-848,87,-150", "-848,88,-150", "-847,87,-149", "-847,88,-149"],
    length: 15,
  },
  {
    name: "fractional body footprint with supportColumn preserves minY across overhang columns",
    boundary: boundary(
      { x: -791.15, y: 99, z: -168.85 },
      { x: -792.15, y: 99, z: -168.85 },
      "UNKNOWN",
      { minY: 95, maxY: 100 }
    ),
    bearing: { x: -1, z: 0 },
    corridor: { origin: { x: -791.15, y: 99, z: -168.85 }, maxLateral: 4 },
    includes: ["-793,95,-169", "-793,95,-170", "-792,95,-169", "-792,95,-170"],
    length: MAX_BOUNDARY_OBSERVATION_CELLS,
  },
];

test("boundary observation cell sets are bounded and complete", () => {
  for (const item of CELL_CASES) {
    const cells = boundaryObservationCells({
      boundary: item.boundary,
      bearing: item.bearing,
      ...(item.corridor === undefined ? {} : { corridor: item.corridor }),
    });
    const keys = new Set(cells.map(key));
    for (const expected of item.includes) {
      assert.ok(
        keys.has(expected),
        `${item.name}: missing ${expected}: ${[...keys].join(" | ")}`
      );
    }
    for (const forbidden of item.excludes ?? []) {
      assert.equal(
        keys.has(forbidden),
        false,
        `${item.name}: unexpectedly read ${forbidden}`
      );
    }
    assert.equal(
      cells.length,
      item.length,
      `${item.name}: cell count ${cells.length}`
    );
    assert.equal(
      keys.size,
      cells.length,
      `${item.name}: duplicate cells`
    );
  }
  const gated = boundaryObservationCells({
    boundary: boundary(
      { x: 0, y: 64, z: 0 },
      { x: 1, y: 65, z: 0 },
      "UNKNOWN",
      undefined,
      [
        { x: 0, y: 66, z: 0 },
        { x: 1, y: 67, z: 0 },
      ]
    ),
    bearing: { x: 1, z: 0 },
    corridor: { origin: { x: 0.5, y: 64, z: 0.5 }, maxLateral: 1 },
  });
  assert.deepEqual(
    gated.slice(0, 2).map(key),
    ["0,66,0", "1,67,0"],
    "evidenceCells must be placed ahead of the generic stencil"
  );
  assert.equal(
    gated.some((cell) => key(cell) === "0,65,0"),
    false,
    "prioritizing evidenceCells displaces the tail of the near stance at the 16-cell cap"
  );
});

test("boundary identity separates the same cells at a different status", () => {
  const unknown = boundary({ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }, "UNKNOWN");
  const blocked = boundary({ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }, "BLOCKED");
  assert.notEqual(
    boundaryObservationKey(unknown),
    boundaryObservationKey(blocked)
  );
  assert.equal(
    boundaryObservationKey(unknown),
    boundaryObservationKey(
      boundary({ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }, "UNKNOWN")
    )
  );
});

function searchView(
  boundaries: MinecraftRouteBoundary[],
  endpoint: { x: number; y: number; z: number } | null,
  target = { x: 8, y: 64, z: 0 }
): Parameters<typeof selectBoundaryForObservation>[0] {
  return {
    boundaries,
    prefix:
      endpoint === null
        ? null
        : {
            endpoint,
            points: [endpoint],
            transitions: [],
            distanceToTarget: Math.hypot(
              endpoint.x - target.x,
              endpoint.y - target.y,
              endpoint.z - target.z
            ),
            atTarget: false,
            atStart: true,
          },
    target,
  };
}

test("boundary selection keeps only the reachable endpoint's evidence gap", () => {
  const selected = selectBoundaryForObservation(
    searchView(
      [
        boundary({ x: 0, y: 64, z: 3 }, { x: 1, y: 64, z: 3 }, "UNKNOWN"),
        boundary({ x: 0, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }, "STALE"),
        boundary({ x: 0, y: 64, z: 0 }, { x: 1, y: 65, z: 0 }, "BLOCKED"),
        boundary({ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }, "UNKNOWN"),
      ],
      { x: 0, y: 64, z: 0 }
    ),
    { x: 0.5, y: 64, z: 0.5 }
  );
  assert.equal(selected?.to.x, 2);
  assert.equal(selected?.status, "STALE");
});

test("boundary selection accepts INCOMPLETE and falls back to measured feet", () => {
  const selected = selectBoundaryForObservation(
    searchView(
      [boundary({ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }, "INCOMPLETE")],
      null
    ),
    { x: 0.5, y: 64, z: 0.5 }
  );
  assert.equal(selected?.status, "INCOMPLETE");
});

test("boundary selection rejects a reachable endpoint with only known blockers", () => {
  const selected = selectBoundaryForObservation(
    searchView(
      [boundary({ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }, "BLOCKED")],
      { x: 0, y: 64, z: 0 }
    ),
    { x: 0.5, y: 64, z: 0.5 }
  );
  assert.equal(selected, undefined);
});

test("boundary selection prefers an adjacent UNKNOWN gap over a 2-block jump gap and skips excluded keys", () => {
  const adjacent = boundary({ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }, "UNKNOWN");
  const jumpGap = boundary({ x: 0, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }, "UNKNOWN");
  const view = searchView([jumpGap, adjacent], { x: 0, y: 64, z: 0 });
  const first = selectBoundaryForObservation(view, { x: 0.5, y: 64, z: 0.5 });
  assert.equal(first?.to.x, 1);

  const second = selectBoundaryForObservation(
    view,
    { x: 0.5, y: 64, z: 0.5 },
    new Set([boundaryObservationKey(adjacent)])
  );
  assert.equal(second?.to.x, 2);
});

test("boundary selection ordering is permutation-invariant across mixed STALE/UNKNOWN and prefers forward jump over backward adjacent", () => {
  const forwardJumpUnknown = boundary({ x: 0, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }, "UNKNOWN");
  const adjacentStale = boundary({ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }, "STALE");
  const adjacentUnknown = boundary({ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }, "UNKNOWN");
  const backwardAdjacentUnknown = boundary({ x: 0, y: 64, z: 0 }, { x: -1, y: 64, z: 0 }, "UNKNOWN");

  // All 6 permutations of mixed (forwardJumpUnknown, adjacentStale, adjacentUnknown)
  // must agree on the same winner (adjacentStale / adjacentUnknown both score 7.0,
  // strictly better than forwardJumpUnknown at 7.5).
  const triple = [forwardJumpUnknown, adjacentStale, adjacentUnknown];
  const permutations: MinecraftRouteBoundary[][] = [
    [triple[0]!, triple[1]!, triple[2]!],
    [triple[0]!, triple[2]!, triple[1]!],
    [triple[1]!, triple[0]!, triple[2]!],
    [triple[1]!, triple[2]!, triple[0]!],
    [triple[2]!, triple[0]!, triple[1]!],
    [triple[2]!, triple[1]!, triple[0]!],
  ];
  for (const perm of permutations) {
    const picked = selectBoundaryForObservation(
      searchView(perm, { x: 0, y: 64, z: 0 }),
      { x: 0.5, y: 64, z: 0.5 }
    );
    assert.equal(picked?.to.x, 1, `unexpected winner for permutation: ${JSON.stringify(picked)}`);
  }

  // Forward 2-block jump UNKNOWN (score 6 + 1.5 = 7.5) still beats backward
  // adjacent UNKNOWN (score 9.0).
  const forwardVsBackward = selectBoundaryForObservation(
    searchView([backwardAdjacentUnknown, forwardJumpUnknown], { x: 0, y: 64, z: 0 }),
    { x: 0.5, y: 64, z: 0.5 }
  );
  assert.equal(forwardVsBackward?.to.x, 2);
});
