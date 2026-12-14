import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_ENTITY_VISIBILITY_CONFIG,
} from "../src/perception/entity-visibility.ts";
import { DEFAULT_HORIZON_SCAN_CONFIG } from "../src/perception/horizon.ts";
import {
  PerceptionWorkerHost,
  type MinecraftPerceptionWorldEventHandlers,
  type MinecraftPerceptionWorldSource,
} from "../src/perception/perception-worker-host.ts";
import {
  DEFAULT_VISIBILITY_LIMITS,
  castVisibilityRay,
  visibilityViewDirection,
  type MinecraftVisibilityBlockSample,
  type MinecraftVisibilityBounds,
  type MinecraftVisibilityScope,
  type MinecraftVisibilityVec3,
} from "../src/perception/visibility.ts";
import { getBotPerceptionWorldSource } from "../src/perception/visibility-seam.ts";
import {
  CompactWorldMirror,
  OPTICAL_CLASS,
  buildPerceptionRegistryTable,
  castMirrorVisibilityRay,
  compileRegistryTable,
  extractCompactChunkColumn,
  resolveRegistryStateProperties,
  traceMirrorRay,
} from "../src/perception/world-mirror.ts";

const BOUNDS: MinecraftVisibilityBounds = Object.freeze({ minY: -64, height: 384 });
const SCOPE: MinecraftVisibilityScope = Object.freeze({
  ownerId: "owner-1",
  worldIdentity: "world-1",
  worldGeneration: "gen-1",
  dimension: "overworld",
  sourceEpoch: 1,
  environmentRevision: "rev-1",
});

// Compact synthetic MC 1.20.1-like registry covering every optical class.
const STATE_AIR = 0;
const STATE_STONE = 1;
const STATE_WATER = 2;
const STATE_GLASS = 3;
const STATE_TORCH = 4;
const STATE_POWDER_SNOW = 5;
const STATE_SLAB_BOTTOM = 6;
const STATE_SLAB_TOP = 7;
const STATE_MYSTERY = 8;
const STATE_OAK_LOG_Y = 9;
const STATE_OAK_LOG_X = 10;
const STATE_BELL = 11;
const STATE_LAVA = 12;

function createSyntheticRegistry() {
  const fullCube = [[0, 0, 0, 1, 1, 1]];
  const slabBottom = [[0, 0, 0, 1, 0.5, 1]];
  const slabTop = [[0, 0.5, 0, 1, 1, 1]];

  const slabDef = {
    name: "oak_slab",
    minStateId: STATE_SLAB_BOTTOM,
    stateShapes: [slabBottom, slabTop],
    states: [
      { name: "type", type: "enum", num_values: 2, values: ["bottom", "top"] },
    ],
  };
  const logDef = {
    name: "oak_log",
    minStateId: STATE_OAK_LOG_Y,
    shapes: fullCube,
    states: [
      { name: "axis", type: "enum", num_values: 2, values: ["y", "x"] },
    ],
  };
  const bellDef = {
    name: "bell",
    minStateId: STATE_BELL,
    shapes: fullCube,
    states: [{ name: "powered", type: "bool", num_values: 2 }],
  };

  const blocksByStateId: Record<number, Record<string, unknown>> = {
    [STATE_AIR]: { name: "air", minStateId: STATE_AIR, shapes: [] },
    [STATE_STONE]: { name: "stone", minStateId: STATE_STONE, shapes: fullCube, states: [] },
    [STATE_WATER]: { name: "water", minStateId: STATE_WATER, shapes: [], states: [] },
    [STATE_GLASS]: { name: "glass", minStateId: STATE_GLASS, shapes: fullCube, states: [] },
    [STATE_TORCH]: { name: "torch", minStateId: STATE_TORCH, shapes: [], states: [] },
    [STATE_POWDER_SNOW]: {
      name: "powder_snow",
      minStateId: STATE_POWDER_SNOW,
      shapes: [],
      states: [],
    },
    [STATE_SLAB_BOTTOM]: slabDef,
    [STATE_SLAB_TOP]: slabDef,
    [STATE_MYSTERY]: { name: "unmodeled_block", minStateId: STATE_MYSTERY, shapes: null },
    [STATE_OAK_LOG_Y]: logDef,
    [STATE_OAK_LOG_X]: logDef,
    [STATE_BELL]: bellDef,
    [STATE_LAVA]: { name: "lava", minStateId: STATE_LAVA, shapes: [], states: [] },
  };

  const biomes = [
    { id: 0, name: "plains" },
    { id: 1, name: "ocean" },
    { id: 2, name: "savanna" },
  ];

  return { blocksByStateId, biomes };
}

interface MockBitArray {
  data: Uint32Array;
  bitsPerValue: number;
  valuesPerLong: number;
  valueMask: number;
}

function packNoSpanBitArray(values: readonly number[], bitsPerValue: number): MockBitArray {
  const valuesPerLong = Math.floor(64 / bitsPerValue);
  const longs = Math.ceil(values.length / valuesPerLong);
  const data = new Uint32Array(longs * 2);
  const valueMask = (1 << bitsPerValue) - 1;
  for (let i = 0; i < values.length; i += 1) {
    const startLongIndex = Math.floor(i / valuesPerLong);
    const indexInLong = (i - startLongIndex * valuesPerLong) * bitsPerValue;
    const val = (values[i]! & valueMask) >>> 0;
    if (indexInLong >= 32) {
      data[startLongIndex * 2 + 1] =
        ((data[startLongIndex * 2 + 1]! & ~(valueMask << (indexInLong - 32))) |
          (val << (indexInLong - 32))) >>>
        0;
    } else {
      data[startLongIndex * 2] =
        ((data[startLongIndex * 2]! & ~(valueMask << indexInLong)) |
          (val << indexInLong)) >>>
        0;
      if (indexInLong + bitsPerValue > 32) {
        data[startLongIndex * 2 + 1] =
          ((data[startLongIndex * 2 + 1]! &
            ~((1 << (indexInLong + bitsPerValue - 32)) - 1)) |
            (val >>> (32 - indexInLong))) >>>
          0;
      }
    }
  }
  return { data, bitsPerValue, valuesPerLong, valueMask };
}

function createFakeChunkColumn(
  blocks: ReadonlyMap<string, number>,
  cx: number,
  cz: number,
  biomeId = 0
) {
  const minY = -64;
  const worldHeight = 384;
  const numSections = worldHeight >> 4;
  const sections: unknown[] = new Array(numSections);
  const biomes: unknown[] = new Array(numSections);

  for (let s = 0; s < numSections; s += 1) {
    const baseY = minY + s * 16;
    const palette: number[] = [STATE_AIR];
    const paletteIdx = new Map<number, number>([[STATE_AIR, 0]]);
    const cells = new Array<number>(4096).fill(0);
    let nonAir = 0;

    for (let ly = 0; ly < 16; ly += 1) {
      for (let lz = 0; lz < 16; lz += 1) {
        for (let lx = 0; lx < 16; lx += 1) {
          const wx = (cx << 4) + lx;
          const wy = baseY + ly;
          const wz = (cz << 4) + lz;
          const stateId = blocks.get(`${wx},${wy},${wz}`) ?? STATE_AIR;
          if (stateId !== STATE_AIR) {
            nonAir += 1;
            let idx = paletteIdx.get(stateId);
            if (idx === undefined) {
              idx = palette.length;
              paletteIdx.set(stateId, idx);
              palette.push(stateId);
            }
            cells[(ly << 8) | (lz << 4) | lx] = idx;
          }
        }
      }
    }

    if (nonAir === 0) {
      sections[s] = {
        solidBlockCount: 0,
        data: { value: STATE_AIR },
      };
    } else if (palette.length === 1) {
      sections[s] = {
        solidBlockCount: 4096,
        data: { value: palette[0]! },
      };
    } else {
      const bits = Math.max(4, Math.ceil(Math.log2(palette.length)));
      sections[s] = {
        solidBlockCount: nonAir,
        data: {
          palette,
          data: packNoSpanBitArray(cells, bits),
        },
      };
    }

    biomes[s] = { data: { value: biomeId } };
  }

  return { minY, worldHeight, sections, biomes };
}

test("buildPerceptionRegistryTable classifies every optical class and decodes state properties", () => {
  const registry = createSyntheticRegistry();
  const table = buildPerceptionRegistryTable(registry);
  assert.ok(table);

  const expectedClasses: readonly (readonly [number, number, string])[] = [
    [STATE_AIR, OPTICAL_CLASS.AIR, "air"],
    [STATE_STONE, OPTICAL_CLASS.FULL_CUBE, "stone"],
    [STATE_WATER, OPTICAL_CLASS.OPAQUE_FLUID, "water"],
    [STATE_LAVA, OPTICAL_CLASS.OPAQUE_FLUID, "lava"],
    [STATE_GLASS, OPTICAL_CLASS.SEE_THROUGH, "glass"],
    [STATE_TORCH, OPTICAL_CLASS.NON_OCCLUDING, "torch"],
    [STATE_POWDER_SNOW, OPTICAL_CLASS.UNVERIFIED, "powder_snow"],
    [STATE_SLAB_BOTTOM, OPTICAL_CLASS.PARTIAL_SHAPES, "oak_slab bottom"],
    [STATE_SLAB_TOP, OPTICAL_CLASS.PARTIAL_SHAPES, "oak_slab top"],
    [STATE_MYSTERY, OPTICAL_CLASS.UNKNOWN_SHAPE, "unmodeled_block"],
  ];
  for (const [stateId, expected, label] of expectedClasses) {
    assert.equal(
      table.opticalClass[stateId],
      expected,
      `optical class mismatch for ${label}`
    );
  }

  const propCache = new Map<number, Readonly<Record<string, string>> | null>();
  assert.deepEqual(resolveRegistryStateProperties(registry, STATE_SLAB_BOTTOM, propCache), {
    type: "bottom",
  });
  assert.deepEqual(resolveRegistryStateProperties(registry, STATE_SLAB_TOP, propCache), {
    type: "top",
  });
  assert.deepEqual(resolveRegistryStateProperties(registry, STATE_OAK_LOG_X, propCache), {
    axis: "x",
  });
  // MC boolean state index 0 = true.
  assert.deepEqual(resolveRegistryStateProperties(registry, STATE_BELL, propCache), {
    powered: "true",
  });

  // Lava states with declared `level` property: level=0 and level=8..15 stay OPAQUE_FLUID;
  // horizontal flowing states level=1..7 map to PARTIAL_SHAPES with height (8 - level) / 9.
  const lavaStates = [{ name: "level", type: "int", num_values: 16 }];
  const lavaRegistry = {
    blocksByStateId: {
      0: { name: "air", minStateId: 0, shapes: [], states: [] },
      ...Object.fromEntries(
        Array.from({ length: 16 }, (_, lvl) => [
          100 + lvl,
          { name: "lava", minStateId: 100, shapes: [], states: lavaStates },
        ])
      ),
    },
    biomes: [],
  };
  const lavaTable = buildPerceptionRegistryTable(lavaRegistry);
  assert.ok(lavaTable);
  const partialByState = new Map(lavaTable.partialShapes);
  for (let lvl = 0; lvl < 16; lvl += 1) {
    const sid = 100 + lvl;
    if (lvl >= 1 && lvl <= 7) {
      assert.equal(lavaTable.opticalClass[sid], OPTICAL_CLASS.PARTIAL_SHAPES, `lava level=${lvl}`);
      assert.deepEqual(partialByState.get(sid), [[0, 0, 0, 1, (8 - lvl) / 9, 1]], `lava shape level=${lvl}`);
    } else {
      assert.equal(lavaTable.opticalClass[sid], OPTICAL_CLASS.OPAQUE_FLUID, `lava level=${lvl}`);
      assert.equal(partialByState.has(sid), false, `lava no partial shape level=${lvl}`);
    }
  }

  // Verify mirror raycast respects partial height for uncapped lava(level=2) and stays
  // full-cube opaque when lava(level=2) is capped by lava at y+1 (zero x-ray).
  const mirrorCases: ReadonlyArray<{
    readonly label: string;
    readonly eyeY: number;
    readonly cappedAbove: boolean;
    readonly expectedHitX: number;
  }> = [
    { label: "uncapped lava(level=2) blocks low ray at y=64.5", eyeY: 64.5, cappedAbove: false, expectedHitX: 2 },
    { label: "uncapped lava(level=2) lets high ray at y=64.85 see lava(level=0) behind", eyeY: 64.85, cappedAbove: false, expectedHitX: 3 },
    { label: "lava-capped lava(level=2) blocks high ray at y=64.85 (zero x-ray)", eyeY: 64.85, cappedAbove: true, expectedHitX: 2 },
  ];
  const compiledLavaTable = compileRegistryTable(lavaTable);
  for (const row of mirrorCases) {
    const mirror = new CompactWorldMirror();
    mirror.setRegistry(lavaTable);
    const cellMap = new Map<string, number>([
      ["2,64,0", 102], // lava(level=2)
      ["3,64,0", 100], // lava(level=0) behind
    ]);
    if (row.cappedAbove) cellMap.set("2,65,0", 108); // lava(level=8) directly above
    const col = extractCompactChunkColumn(createFakeChunkColumn(cellMap, 0, 0, 0), 0, 0, lavaTable.opticalClass)!;
    mirror.setColumn(col.column);
    const cast = castMirrorVisibilityRay({
      mirror,
      registry: compiledLavaTable,
      pose: { eye: { x: 0.5, y: row.eyeY, z: 0.5 }, yaw: -Math.PI / 2, pitch: 0 },
      bounds: BOUNDS,
      direction: { x: 1, y: 0, z: 0 },
      maxDistance: 8,
      maxSteps: 32,
      observedAt: 1_000,
    });
    assert.equal(cast.status, "blocked", row.label);
    assert.equal(cast.surface?.position.x, row.expectedHitX, row.label);
  }
  // Memoized reference equality on second lookup.
  assert.equal(
    resolveRegistryStateProperties(registry, STATE_OAK_LOG_X, propCache),
    resolveRegistryStateProperties(registry, STATE_OAK_LOG_X, propCache)
  );
});

test("hierarchical empty-section-skipping DDA matches brute-force visibility.ts bit-for-bit and cuts steps dramatically", () => {
  const registry = createSyntheticRegistry();
  const serialized = buildPerceptionRegistryTable(registry)!;
  const compiled = compileRegistryTable(serialized);

  // Build a 10x10 chunk world (chunks -2..7 in X and Z = 160m span) with:
  // - empty air sky sections above y=64
  // - a distant stone cliff at x=92, y=64..85
  // - a water strip at x=24, y=64 (must block rays behind it — zero x-ray)
  // - a glass window at x=12, y=65..67 (must pass through)
  // - a bottom slab at x=18, y=65 (partial shape intersection)
  // - unloaded chunks beyond cx > 6
  const blocks = new Map<string, number>();
  for (let z = -10; z <= 25; z += 1) {
    for (let y = 60; y <= 85; y += 1) {
      blocks.set(`92,${y},${z}`, STATE_STONE);
    }
  }
  for (let z = -6; z <= 6; z += 1) {
    blocks.set(`24,64,${z}`, STATE_WATER);
    blocks.set(`26,64,${z}`, STATE_STONE); // hidden behind water!
  }
  for (let z = -3; z <= 3; z += 1) {
    for (let y = 65; y <= 67; y += 1) {
      blocks.set(`12,${y},${z}`, STATE_GLASS);
    }
  }
  blocks.set("18,65,0", STATE_SLAB_BOTTOM);
  blocks.set("10,65,5", STATE_TORCH);
  blocks.set("-20,65,0", STATE_LAVA);
  blocks.set("-22,65,0", STATE_STONE); // hidden behind lava!

  const mirror = new CompactWorldMirror();
  mirror.setRegistry(serialized);
  const loadedChunks = new Set<string>();
  for (let cx = -2; cx <= 6; cx += 1) {
    for (let cz = -2; cz <= 3; cz += 1) {
      loadedChunks.add(`${cx},${cz}`);
      const biomeId = cx >= 5 ? 2 : 0;
      const rawCol = createFakeChunkColumn(blocks, cx, cz, biomeId);
      const extracted = extractCompactChunkColumn(
        rawCol,
        cx,
        cz,
        serialized.opticalClass
      )!;
      mirror.setColumn(extracted.column);
    }
  }

  // Confirm pure-air sky sections collapsed to empty-skipping `null`.
  assert.equal(mirror.isLoadedSectionAllAir(2, 0, 5), true); // y = 80..95 pure air
  assert.equal(mirror.isLoadedSectionAllAir(99, 99, 5), false); // unloaded chunk MUST NOT skip!

  const readBruteForceBlock = (
    pos: MinecraftVisibilityVec3
  ): MinecraftVisibilityBlockSample => {
    const cx = pos.x >> 4;
    const cz = pos.z >> 4;
    if (!loadedChunks.has(`${cx},${cz}`)) return { status: "not_loaded" };
    const stateId = blocks.get(`${pos.x},${pos.y},${pos.z}`) ?? STATE_AIR;
    const def = registry.blocksByStateId[stateId]!;
    const shapes =
      stateId === STATE_SLAB_BOTTOM
        ? ([[0, 0, 0, 1, 0.5, 1]] as const)
        : stateId === STATE_SLAB_TOP
          ? ([[0, 0.5, 0, 1, 1, 1]] as const)
          : Array.isArray(def.shapes)
            ? (def.shapes as readonly (readonly [number, number, number, number, number, number])[])
            : null;
    const biome = cx >= 5 ? "savanna" : "plains";
    return {
      status: "observed",
      name: String(def.name),
      stateId,
      properties: {},
      shapes,
      biome,
      observedAt: 1000,
    };
  };

  const origin = { x: 0.5, y: 65.62, z: 0.5 };
  let totalMirrorSteps = 0;
  let totalBruteSteps = 0;

  // Sweep 72 azimuths x 5 pitches = 360 rays across positive/negative/diagonal/unloaded/partial cases.
  for (let a = 0; a < 72; a += 1) {
    const yaw = (a / 72) * Math.PI * 2 - Math.PI;
    for (const pitchDeg of [-15, -4, 0, 6, 20]) {
      const pitch = (pitchDeg * Math.PI) / 180;
      const dir = visibilityViewDirection(yaw, pitch);

      const mirrorRes = castMirrorVisibilityRay({
        mirror,
        registry: compiled,
        pose: { eye: origin, yaw, pitch },
        bounds: BOUNDS,
        direction: dir,
        maxDistance: 120,
        maxSteps: 500,
        observedAt: 1000,
      });
      const bruteRes = castVisibilityRay({
        pose: { eye: origin, yaw, pitch },
        bounds: BOUNDS,
        direction: dir,
        maxDistance: 120,
        maxSteps: 500,
        readBlock: readBruteForceBlock,
      });

      totalMirrorSteps += mirrorRes.ddaSteps;
      totalBruteSteps += bruteRes.ddaSteps;

      assert.equal(
        mirrorRes.status,
        bruteRes.status,
        `status mismatch at yaw=${yaw.toFixed(3)} pitch=${pitchDeg}`
      );
      if (bruteRes.surface !== null) {
        assert.ok(mirrorRes.surface, `missing surface at yaw=${yaw.toFixed(3)} pitch=${pitchDeg}`);
        assert.deepEqual(mirrorRes.surface.position, bruteRes.surface.position);
        assert.equal(mirrorRes.surface.name, bruteRes.surface.name);
        assert.equal(mirrorRes.surface.biome, bruteRes.surface.biome);
        assert.ok(
          Math.abs(mirrorRes.surface.distance - bruteRes.surface.distance) < 1e-5,
          `distance mismatch: ${mirrorRes.surface.distance} vs ${bruteRes.surface.distance}`
        );
      } else {
        assert.equal(mirrorRes.surface, null);
      }
    }
  }

  // Verify empty-section skipping cuts total DDA steps by >65% on this realistic world.
  assert.ok(
    totalMirrorSteps < totalBruteSteps * 0.35,
    `expected empty-section skip to cut steps by >65%, got mirror=${totalMirrorSteps} vs brute=${totalBruteSteps}`
  );

  // Verify live blockUpdate mutates empty-air section cleanly and stops empty-skipping it.
  const steps = { total: 0, blockReads: 0, sectionSkips: 0 };
  mirror.updateBlock(36, 82, 0, STATE_STONE);
  assert.equal(mirror.isLoadedSectionAllAir(2, 0, 5), false);
  const afterPlace = traceMirrorRay(
    mirror,
    compiled,
    { x: 0.5, y: 82.5, z: 0.5 },
    { x: 1, y: 0, z: 0 },
    BOUNDS,
    80,
    0,
    500,
    2000,
    false,
    steps
  );
  assert.equal(afterPlace.stop, "surface");
  assert.deepEqual(afterPlace.surface?.position, { x: 36, y: 82, z: 0 });
  assert.equal(afterPlace.surface?.name, "stone");
});

test("PerceptionWorkerHost runs visibility, horizon, and entity scans off-thread with live chunk/block sync and clean teardown", async () => {
  const registry = createSyntheticRegistry();
  const blocks = new Map<string, number>();
  // Wall at x=8 blocking a bell behind it at x=12, plus a distant bell landmark at x=40.
  blocks.set("8,65,0", STATE_OAK_LOG_X);
  blocks.set("12,65,0", STATE_BELL);
  blocks.set("40,66,0", STATE_BELL);
  // Water strip at x=20..26, shore beyond water at x=34 (y=64).
  for (let x = 20; x <= 26; x += 1) {
    blocks.set(`${x},64,4`, STATE_WATER);
  }
  blocks.set("34,64,4", STATE_STONE);

  const columns = new Map<string, ReturnType<typeof createFakeChunkColumn>>();
  for (let cx = -1; cx <= 3; cx += 1) {
    for (let cz = -1; cz <= 1; cz += 1) {
      columns.set(`${cx},${cz}`, createFakeChunkColumn(blocks, cx, cz, 2));
    }
  }

  let worldHandlers: MinecraftPerceptionWorldEventHandlers | null = null;
  let unsubscribed = false;
  const source: MinecraftPerceptionWorldSource = {
    registry,
    getLoadedColumns() {
      return [...columns.entries()].map(([key, column]) => {
        const [cx, cz] = key.split(",");
        return { cx: Number(cx), cz: Number(cz), column };
      });
    },
    subscribeWorldEvents(handlers) {
      worldHandlers = handlers;
      return () => {
        unsubscribed = true;
        worldHandlers = null;
      };
    },
  };

  const host = new PerceptionWorkerHost();
  try {
    assert.equal(host.attachSource(source), true);
    assert.equal(host.isReadyFor(source), true);

    // 1. Visibility scan sees the oak_log wall at (8,65,0) with hydrated properties (`axis=x`), NOT the hidden bell at x=12.
    const vis1 = await host.scanVisibility({
      pose: { eye: { x: 0.5, y: 65.5, z: 0.5 }, yaw: -Math.PI / 2, pitch: 0 },
      bounds: BOUNDS,
      scope: SCOPE,
      config: {
        ...DEFAULT_VISIBILITY_LIMITS,
        gridColumns: 3,
        gridRows: 3,
        maxPlannedRays: 9,
        horizontalFovDegrees: 4,
        verticalFovDegrees: 4,
      },
      observedAt: 10_000,
    });
    const wallHit = vis1.surfaces.find(
      (s) => s.position.x === 8 && s.position.y === 65 && s.position.z === 0
    );
    assert.ok(wallHit, "expected off-thread visibility scan to hit oak_log wall");
    assert.equal(wallHit.name, "oak_log");
    assert.deepEqual(wallHit.properties, { axis: "x" });
    assert.equal(wallHit.stateComplete, true);
    assert.equal(
      vis1.surfaces.some((s) => s.position.x === 12 && s.position.y === 65),
      false,
      "must not x-ray through oak_log to hidden bell"
    );

    // 2. Live blockUpdate digs the wall at (8,65,0) -> next off-thread scan sees the bell at (12,65,0)!
    worldHandlers?.onBlockUpdate(8, 65, 0, STATE_AIR);
    const vis2 = await host.scanVisibility({
      pose: { eye: { x: 0.5, y: 65.5, z: 0.5 }, yaw: -Math.PI / 2, pitch: 0 },
      bounds: BOUNDS,
      scope: SCOPE,
      config: {
        ...DEFAULT_VISIBILITY_LIMITS,
        gridColumns: 3,
        gridRows: 3,
        maxPlannedRays: 9,
        horizontalFovDegrees: 4,
        verticalFovDegrees: 4,
      },
      observedAt: 11_000,
    });
    const bellHit = vis2.surfaces.find(
      (s) => s.position.x === 12 && s.position.y === 65 && s.position.z === 0
    );
    assert.ok(bellHit, "expected blockUpdate to expose bell behind dug wall");
    assert.equal(bellHit.name, "bell");
    assert.deepEqual(bellHit.properties, { powered: "true" });

    // 3. Entity LOS scan off-thread: clear villager at x=6 is seen; villager behind stone wall at x=42 is blocked.
    worldHandlers?.onBlockUpdate(38, 65, 0, STATE_STONE);
    worldHandlers?.onBlockUpdate(38, 66, 0, STATE_STONE);
    const entRes = await host.scanEntities({
      pose: { eye: { x: 0.5, y: 65.5, z: 0.5 }, yaw: -Math.PI / 2, pitch: 0 },
      bounds: BOUNDS,
      scope: SCOPE,
      config: DEFAULT_ENTITY_VISIBILITY_CONFIG,
      candidates: [
        {
          entityId: 101,
          name: "villager",
          type: "mob",
          position: { x: 6.5, y: 64.5, z: 0.5 },
          height: 1.95,
          observedAt: 12_000,
        },
        {
          entityId: 102,
          name: "villager",
          type: "mob",
          position: { x: 42.5, y: 64.5, z: 0.5 },
          height: 1.95,
          observedAt: 12_000,
        },
      ],
      candidatesTruncated: false,
      observedAt: 12_000,
    });
    assert.deepEqual(
      entRes.seen.map((e) => e.entityId),
      [101]
    );

    // 4. Horizon 360° scan off-thread detects distant bell landmark at x=40.
    worldHandlers?.onBlockUpdate(12, 65, 0, STATE_AIR);
    worldHandlers?.onBlockUpdate(38, 65, 0, STATE_AIR);
    worldHandlers?.onBlockUpdate(38, 66, 0, STATE_AIR);
    const horizonRes = await host.scanHorizon({
      pose: { eye: { x: 0.5, y: 66.5, z: 0.5 }, yaw: -Math.PI / 2, pitch: 0 },
      bounds: BOUNDS,
      scope: SCOPE,
      config: {
        ...DEFAULT_HORIZON_SCAN_CONFIG,
        maxDistance: 64,
        pitchAnglesDegrees: [-4, -2, 0, 2],
      },
      observedAt: 13_000,
    });
    assert.equal(horizonRes.status, "complete");
    assert.ok(
      horizonRes.landmarks.some((l) => l.name === "bell" && l.position.x === 40),
      "expected off-thread horizon scan to report distant bell landmark"
    );
    const bellAnchor = horizonRes.anchorSurfaces.find(
      (s) => s.name === "bell" && s.position.x === 40
    );
    assert.deepEqual(bellAnchor?.properties, { powered: "true" });

    // 5. Chunk unload removes chunk from worker mirror -> ray reports unloaded gap!
    worldHandlers?.onChunkUnload(2, 0);
    const visAfterUnload = await host.scanVisibility({
      pose: { eye: { x: 0.5, y: 66.5, z: 0.5 }, yaw: -Math.PI / 2, pitch: 0 },
      bounds: BOUNDS,
      scope: SCOPE,
      config: {
        ...DEFAULT_VISIBILITY_LIMITS,
        gridColumns: 1,
        gridRows: 1,
        maxPlannedRays: 1,
        maxDistance: 48,
      },
      observedAt: 14_000,
    });
    assert.equal(visAfterUnload.gaps.length, 1);
    assert.equal(visAfterUnload.gaps[0]?.reason, "unloaded");
    assert.equal(visAfterUnload.gaps[0]?.position.x, 32);

    // 6. Pre-aborted and mid-flight AbortSignal cancellation reject cleanly.
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () =>
        host.scanVisibility({
          pose: { eye: { x: 0.5, y: 65.5, z: 0.5 }, yaw: -Math.PI / 2, pitch: 0 },
          bounds: BOUNDS,
          scope: SCOPE,
          config: DEFAULT_VISIBILITY_LIMITS,
          observedAt: 14_500,
          signal: preAborted.signal,
        }),
      /aborted/
    );

    const midFlightAbort = new AbortController();
    const abortedScan = host.scanVisibility({
      pose: { eye: { x: 0.5, y: 65.5, z: 0.5 }, yaw: -Math.PI / 2, pitch: 0 },
      bounds: BOUNDS,
      scope: SCOPE,
      config: DEFAULT_VISIBILITY_LIMITS,
      observedAt: 14_600,
      signal: midFlightAbort.signal,
    });
    midFlightAbort.abort();
    await assert.rejects(() => abortedScan, /aborted/);

    // 7. Mid-flight resetWorldMirror rejects in-flight scans immediately and clears old chunks.
    columns.clear();
    const supersededScan = host.scanVisibility({
      pose: { eye: { x: 0.5, y: 65.5, z: 0.5 }, yaw: -Math.PI / 2, pitch: 0 },
      bounds: BOUNDS,
      scope: SCOPE,
      config: DEFAULT_VISIBILITY_LIMITS,
      observedAt: 14_800,
    });
    host.resetWorldMirror(source);
    await assert.rejects(() => supersededScan, /reset/);

    const visAfterReset = await host.scanVisibility({
      pose: { eye: { x: 0.5, y: 65.5, z: 0.5 }, yaw: -Math.PI / 2, pitch: 0 },
      bounds: BOUNDS,
      scope: SCOPE,
      config: {
        ...DEFAULT_VISIBILITY_LIMITS,
        gridColumns: 1,
        gridRows: 1,
        maxPlannedRays: 1,
        maxDistance: 32,
      },
      observedAt: 15_000,
    });
    assert.equal(visAfterReset.surfaces.length, 0);
    assert.equal(visAfterReset.gaps[0]?.reason, "unloaded");
  } finally {
    await host.dispose();
  }
  assert.equal(unsubscribed, true);
});

test("extractCompactChunkColumn fails closed on unrecognized section containers instead of collapsing to air", () => {
  const registry = createSyntheticRegistry();
  const table = buildPerceptionRegistryTable(registry)!;

  const malformedNonRecord = {
    minY: -64,
    worldHeight: 384,
    sections: ["not-a-section"],
    biomes: [],
  };
  assert.equal(
    extractCompactChunkColumn(malformedNonRecord, 0, 0, table.opticalClass),
    null
  );

  const unrecognizedContainer = {
    minY: -64,
    worldHeight: 384,
    sections: [{ solidBlockCount: 12, data: { unsupportedFormat: true } }],
    biomes: [],
  };
  assert.equal(
    extractCompactChunkColumn(unrecognizedContainer, 0, 0, table.opticalClass),
    null
  );
});

test("getBotPerceptionWorldSource adapts Mineflayer string chunk keys and cleans up event listeners", () => {
  const registry = createSyntheticRegistry();
  const fakeColumn = createFakeChunkColumn(new Map(), 2, -3, 0);
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  const fakeBot = {
    registry,
    world: {
      getColumns() {
        // Matches prismarine-world's World.getColumns() which returns string chunkX/chunkZ.
        return [{ chunkX: "2", chunkZ: "-3", column: fakeColumn }];
      },
      getColumn(cx: number, cz: number) {
        return cx === 2 && cz === -3 ? fakeColumn : undefined;
      },
    },
    on(event: string, fn: (...args: unknown[]) => void) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
    },
    removeListener(event: string, fn: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(fn);
    },
  };

  const source = getBotPerceptionWorldSource(fakeBot);
  assert.ok(source);
  assert.equal(getBotPerceptionWorldSource(fakeBot), source, "must cache stable identity per bot");

  const initial = source.getLoadedColumns();
  assert.equal(initial.length, 1);
  assert.equal(initial[0]?.cx, 2);
  assert.equal(initial[0]?.cz, -3);
  assert.equal(initial[0]?.column, fakeColumn);

  const seen: string[] = [];
  const detach = source.subscribeWorldEvents({
    onChunkLoad: (cx, cz) => seen.push(`load:${cx},${cz}`),
    onChunkUnload: (cx, cz) => seen.push(`unload:${cx},${cz}`),
    onBlockUpdate: (x, y, z, stateId) => seen.push(`block:${x},${y},${z}=${stateId}`),
  });
  for (const fn of listeners.get("chunkColumnLoad") ?? []) fn({ x: 32, y: 0, z: -48 });
  for (const fn of listeners.get("blockUpdate") ?? [])
    fn(null, { position: { x: 33, y: 64, z: -47 }, stateId: STATE_STONE });
  for (const fn of listeners.get("chunkColumnUnload") ?? []) fn({ x: 32, y: 0, z: -48 });

  assert.deepEqual(seen, ["load:2,-3", "block:33,64,-47=1", "unload:2,-3"]);

  detach();
  assert.equal(listeners.get("chunkColumnLoad")?.size ?? 0, 0);
  assert.equal(listeners.get("chunkColumnUnload")?.size ?? 0, 0);
  assert.equal(listeners.get("blockUpdate")?.size ?? 0, 0);
});
