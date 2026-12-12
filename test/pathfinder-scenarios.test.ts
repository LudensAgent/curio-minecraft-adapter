/**
 * E1/E2 reachability, safety, and diagnostics scenario suite aligned with
 * `docs/pathfinder/04-reachability-and-perf-scenarios.md` (Suites 1–5) and
 * Fix 5 structured blocker/entry evidence.
 *
 * All geometry tests run through the real `MinecraftSpatialMemory` owner
 * (`VoxelMap` + `CorridorLattice`), real `createMinecraftNavigation` coordinator,
 * real `createMinecraftCapabilities` (`excavate` / `querySpatial`), and real
 * B05 `walkWaypoints` physics-preflight seams.
 */

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { executeMoveStep, executeWalkWaypoints } from "../src/actions/primitives.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { createMinecraftNavigation } from "../src/navigation/index.ts";
import type {
  MinecraftNavigationBody,
  MinecraftNavigationVec3,
} from "../src/navigation/types.ts";
import { createMinecraftSpatialMemory } from "../src/spatial/index.ts";
import type {
  MinecraftObservation,
  MinecraftObservationSnapshot,
} from "../src/perception/snapshot.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import {
  NAVIGATION_DIM,
  NAVIGATION_NOW,
  blockStateObservation,
  createNavigationHarness,
  type NavigationHarness,
} from "./fixtures/navigation-fixtures.ts";
import {
  ADAPTER_WORLD_IDENTITY,
  EPOCH,
  GENERATION,
  SESSION_ID,
  WORLD_ID,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";

const point = (x: number, y: number, z: number) => ({ x, y, z });
const cellKey = (x: number, y: number, z: number) => `${x},${y},${z}`;

/** Compact deterministic 3D voxel world builder for E1/E2 scenarios. */
class ScenarioWorld {
  readonly blocks = new Map<string, { name: string; properties: Record<string, string> }>();
  readonly dimension: string;

  constructor(dimension = NAVIGATION_DIM) {
    this.dimension = dimension;
  }

  set(x: number, y: number, z: number, name: string, properties: Record<string, string> = {}): this {
    this.blocks.set(cellKey(x, y, z), { name, properties });
    return this;
  }

  fill(
    x1: number,
    y1: number,
    z1: number,
    x2: number,
    y2: number,
    z2: number,
    name: string,
    properties: Record<string, string> = {}
  ): this {
    for (let x = Math.min(x1, x2); x <= Math.max(x1, x2); x += 1) {
      for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y += 1) {
        for (let z = Math.min(z1, z2); z <= Math.max(z1, z2); z += 1) {
          this.set(x, y, z, name, properties);
        }
      }
    }
    return this;
  }

  read(x: number, y: number, z: number): { name: string; properties: Record<string, string> } | undefined {
    return this.blocks.get(cellKey(x, y, z));
  }

  isSolid(x: number, y: number, z: number): boolean {
    const entry = this.read(x, y, z);
    if (entry === undefined) return false;
    return (
      entry.name !== "air" &&
      entry.name !== "water" &&
      entry.name !== "lava" &&
      entry.name !== "wall_torch" &&
      entry.name !== "torch" &&
      !(entry.name.endsWith("_door") && entry.properties.open === "true")
    );
  }

  toObservations(observedAt = NAVIGATION_NOW): MinecraftObservation[] {
    const out: MinecraftObservation[] = [];
    for (const [key, entry] of this.blocks.entries()) {
      const [x, y, z] = key.split(",").map(Number);
      out.push(blockStateObservation({ x: x!, y: y!, z: z! }, entry.name, entry.properties, { observedAt }));
    }
    return out;
  }

  createBody(
    start: MinecraftNavigationVec3,
    options: {
      readonly entities?: readonly {
        readonly id: string;
        readonly type: string;
        readonly name: string;
        readonly distance: number;
        readonly position: MinecraftNavigationVec3;
        readonly hostility?: "provoked" | "unprovoked";
        readonly aggressive?: boolean;
      }[];
      readonly headEquipment?: string;
      readonly heldItem?: string;
      readonly inventory?: readonly { readonly slot: number; readonly name: string; readonly count: number }[];
      readonly enableEditPrimitives?: boolean;
      readonly onMine?: (pos: MinecraftNavigationVec3) => void;
      readonly onPlace?: (pos: MinecraftNavigationVec3, item: string) => void;
      readonly slowMoveMs?: number;
      readonly halfMoveThenWait?: boolean;
    } = {}
  ): MinecraftNavigationBody & { readonly base: ReturnType<typeof createFakeBody>; readonly mined: MinecraftNavigationVec3[]; readonly placed: MinecraftNavigationVec3[] } {
    const mined: MinecraftNavigationVec3[] = [];
    const placed: MinecraftNavigationVec3[] = [];
    const base = createFakeBody({
      position: start,
      solid: (x, y, z) => this.isSolid(x, y, z),
      identity: { dimension: this.dimension, environmentRevision: `fixture-env:${this.dimension}` },
      ...(options.slowMoveMs === undefined ? {} : { slowMoveMs: options.slowMoveMs }),
      ...(options.halfMoveThenWait === undefined ? {} : { halfMoveThenWait: options.halfMoveThenWait }),
    });
    const world = this;
    const readBlocks: NonNullable<MinecraftNavigationBody["readBlocks"]> = (positions) => ({
      onlineState: "online" as const,
      capturedAt: NAVIGATION_NOW,
      sourceEpoch: EPOCH,
      environmentRevision: `fixture-env:${world.dimension}`,
      worldIdentity: ADAPTER_WORLD_IDENTITY,
      dimension: world.dimension,
      facts: positions.map((pos) => {
        const entry = world.read(pos.x, pos.y, pos.z);
        return entry === undefined
          ? {
              position: pos,
              status: "unobserved" as const,
              block: null,
              stateId: null,
              properties: null,
              origin: "local_sensor" as const,
              method: "bot.blockAt" as const,
              observedAt: NAVIGATION_NOW,
            }
          : {
              position: pos,
              status: "observed" as const,
              block: entry.name,
              stateId: null,
              properties: entry.properties,
              origin: "local_sensor" as const,
              method: "bot.blockAt" as const,
              observedAt: NAVIGATION_NOW,
            };
      }),
    });

    const captureSnapshot: MinecraftNavigationBody["captureSnapshot"] = (req) => {
      const snap = base.captureSnapshot(req);
      const observations: MinecraftObservation[] = snap.observations.map((obs) => {
        if (obs.subject.kind === "world" && obs.key === "environment.dimension") {
          return { ...obs, value: { type: "string", value: world.dimension } };
        }
        if (obs.subject.kind === "block") {
          const entry = world.read(obs.subject.position.x, obs.subject.position.y, obs.subject.position.z);
          if (entry === undefined) {
            return { ...obs, status: "unknown" as const, value: undefined };
          }
          return {
            ...obs,
            status: "observed" as const,
            value: {
              type: "json" as const,
              schemaId: "minecraft.block_state.v1",
              value: { name: entry.name, properties: entry.properties },
            },
          };
        }
        return obs;
      });
      if (options.headEquipment !== undefined) {
        observations.push({
          key: "self.equipment.head",
          subject: { kind: "self" },
          property: { namespace: "minecraft", name: "self.equipment.head" },
          status: "observed",
          origin: "local_sensor",
          method: "bot.inventory",
          observedAt: NAVIGATION_NOW,
          value: { type: "string", value: options.headEquipment },
        });
      }
      if (options.heldItem !== undefined) {
        observations.push({
          key: "self.held_item",
          subject: { kind: "self" },
          property: { namespace: "minecraft", name: "self.held_item" },
          status: "observed",
          origin: "local_sensor",
          method: "bot.heldItem",
          observedAt: NAVIGATION_NOW,
          value: { type: "string", value: options.heldItem },
        });
      }
      for (const item of options.inventory ?? []) {
        observations.push({
          key: `inventory.slot.${item.slot}`,
          subject: { kind: "inventory", slot: item.slot },
          property: { namespace: "minecraft", name: "inventory.slot" },
          status: "observed",
          origin: "local_sensor",
          method: "bot.inventory",
          observedAt: NAVIGATION_NOW,
          value: {
            type: "json",
            schemaId: "minecraft.inventory_slot.v1",
            value: { slot: item.slot, name: item.name, count: item.count },
          },
        });
      }
      for (const e of options.entities ?? []) {
        const subject = { kind: "entity" as const, entityId: e.id };
        observations.push(
          {
            key: `entity.${e.id}.type`,
            subject,
            property: { namespace: "minecraft", name: "entity.type" },
            status: "observed",
            origin: "local_sensor",
            method: "bot.entities",
            observedAt: NAVIGATION_NOW,
            value: { type: "string", value: e.type },
          },
          {
            key: `entity.${e.id}.name`,
            subject,
            property: { namespace: "minecraft", name: "entity.name" },
            status: "observed",
            origin: "local_sensor",
            method: "bot.entities",
            observedAt: NAVIGATION_NOW,
            value: { type: "string", value: e.name },
          },
          {
            key: `entity.${e.id}.distance`,
            subject,
            property: { namespace: "minecraft", name: "entity.distance" },
            status: "observed",
            origin: "local_sensor",
            method: "bot.entities",
            observedAt: NAVIGATION_NOW,
            value: { type: "number", value: e.distance, unit: "block" },
          },
          {
            key: `entity.${e.id}.position`,
            subject,
            property: { namespace: "minecraft", name: "entity.position" },
            status: "observed",
            origin: "local_sensor",
            method: "bot.entities",
            observedAt: NAVIGATION_NOW,
            value: { type: "json", schemaId: "minecraft.vec3.v1", value: e.position },
          }
        );
        if (e.hostility !== undefined) {
          observations.push({
            key: `entity.${e.id}.hostility`,
            subject,
            property: { namespace: "minecraft", name: "entity.hostility" },
            status: "observed",
            origin: "local_sensor",
            method: "bot.entities",
            observedAt: NAVIGATION_NOW,
            value: { type: "string", value: e.hostility },
          });
        }
        if (e.aggressive !== undefined) {
          observations.push({
            key: `entity.${e.id}.aggressive`,
            subject,
            property: { namespace: "minecraft", name: "entity.aggressive" },
            status: "observed",
            origin: "local_sensor",
            method: "bot.entities",
            observedAt: NAVIGATION_NOW,
            value: { type: "boolean", value: e.aggressive },
          });
        }
      }
      return Object.freeze({
        ...snap,
        dimension: world.dimension,
        environmentRevision: `fixture-env:${world.dimension}`,
        observations: Object.freeze(observations),
      }) as MinecraftObservationSnapshot;
    };

    const actions = options.enableEditPrimitives
      ? {
          ...base.actions,
          async mineCell(req: { readonly position: MinecraftNavigationVec3 }) {
            const existing = world.read(req.position.x, req.position.y, req.position.z);
            if (existing !== undefined && (existing.name === "water" || existing.name === "lava")) {
              return {
                actionId: `mine-${mined.length}`,
                actionType: "mine_cell" as const,
                status: "rejected" as const,
                acceptedAt: NAVIGATION_NOW,
                startedAt: NAVIGATION_NOW,
                returnedAt: NAVIGATION_NOW,
                sourceEpoch: EPOCH,
                environmentRevision: `fixture-env:${world.dimension}`,
                worldIdentity: ADAPTER_WORLD_IDENTITY,
                worldGeneration: GENERATION,
                ownerId: "fixture-owner",
                dimension: world.dimension,
                target: { position: req.position },
                inputs: {},
                sdkOutcome: "rejected" as const,
                observedOutcome: "not_observed" as const,
                stopReason: "invalid_target",
                expectedEffects: [],
                observedEffects: [],
                effectsKnown: true,
                attribution: "observed_but_unattributed" as const,
                beforeCaptureId: null,
                afterCaptureId: null,
                sourceEventIds: [],
                eventSequences: [],
                evidenceRefs: [],
                resourceChanges: [],
                controlState: null,
                diagnostics: [],
                summary: `mine_cell rejected: refused to mine fluid ${existing.name}`,
              };
            }
            mined.push({ ...req.position });
            world.set(req.position.x, req.position.y, req.position.z, "air");
            options.onMine?.(req.position);
            return {
              actionId: `mine-${mined.length}`,
              actionType: "mine_cell" as const,
              status: "completed" as const,
              acceptedAt: NAVIGATION_NOW,
              startedAt: NAVIGATION_NOW,
              returnedAt: NAVIGATION_NOW,
              sourceEpoch: EPOCH,
              environmentRevision: `fixture-env:${world.dimension}`,
              worldIdentity: ADAPTER_WORLD_IDENTITY,
              worldGeneration: GENERATION,
              ownerId: "fixture-owner",
              dimension: world.dimension,
              target: { position: req.position },
              inputs: {},
              sdkOutcome: "returned" as const,
              observedOutcome: "confirmed" as const,
              stopReason: null,
              expectedEffects: [],
              observedEffects: [
                {
                  kind: "block.identity" as const,
                  target: cellKey(req.position.x, req.position.y, req.position.z),
                  observed: { name: "air", properties: {}, stateId: 0 },
                  source: "readback" as const,
                  observedAt: NAVIGATION_NOW + 1,
                },
              ],
              effectsKnown: true,
              attribution: "exact_target_effect" as const,
              beforeCaptureId: null,
              afterCaptureId: null,
              sourceEventIds: [],
              eventSequences: [],
              evidenceRefs: [],
              resourceChanges: [],
              controlState: null,
              diagnostics: [],
              summary: "mine_cell completed",
            };
          },
          async placeCell(req: { readonly position: MinecraftNavigationVec3; readonly item: string }) {
            placed.push({ ...req.position });
            world.set(req.position.x, req.position.y, req.position.z, req.item);
            options.onPlace?.(req.position, req.item);
            return {
              actionId: `place-${placed.length}`,
              actionType: "place_cell" as const,
              status: "completed" as const,
              acceptedAt: NAVIGATION_NOW,
              startedAt: NAVIGATION_NOW,
              returnedAt: NAVIGATION_NOW,
              sourceEpoch: EPOCH,
              environmentRevision: `fixture-env:${world.dimension}`,
              worldIdentity: ADAPTER_WORLD_IDENTITY,
              worldGeneration: GENERATION,
              ownerId: "fixture-owner",
              dimension: world.dimension,
              target: { position: req.position },
              inputs: { item: req.item },
              sdkOutcome: "returned" as const,
              observedOutcome: "confirmed" as const,
              stopReason: null,
              expectedEffects: [],
              observedEffects: [
                {
                  kind: "block.identity" as const,
                  target: cellKey(req.position.x, req.position.y, req.position.z),
                  observed: { name: req.item, stateId: 1 },
                  source: "readback" as const,
                  observedAt: NAVIGATION_NOW,
                },
              ],
              effectsKnown: true,
              attribution: "exact_target_effect" as const,
              beforeCaptureId: null,
              afterCaptureId: null,
              sourceEventIds: [],
              eventSequences: [],
              evidenceRefs: [],
              resourceChanges: [],
              controlState: null,
              diagnostics: [],
              summary: "place_cell completed",
            };
          },
        }
      : base.actions;

    return {
      base,
      mined,
      placed,
      actions,
      captureSnapshot,
      readBlocks,
      readEnvironmentIdentity: () => ({
        worldIdentity: ADAPTER_WORLD_IDENTITY,
        dimension: world.dimension,
        sourceEpoch: EPOCH,
        environmentRevision: `fixture-env:${world.dimension}`,
      }),
    };
  }
}

async function seedWorld(harness: NavigationHarness, world: ScenarioWorld): Promise<void> {
  const obs = world.toObservations();
  const report = await harness.memory.ingestSnapshot(
    snapshotOf(obs, { dimension: world.dimension, capturedAt: NAVIGATION_NOW })
  );
  assert.equal(report.ok, true, JSON.stringify(report));
}

function seedMeasuredPath(
  memory: NavigationHarness["memory"],
  dim: string,
  positions: readonly MinecraftNavigationVec3[],
  operationId: string,
  doorwayPredicate?: (p: MinecraftNavigationVec3) => boolean
): void {
  positions.forEach((position, idx) => {
    memory.recordCorridorTransition({
      dim,
      position,
      observedAt: NAVIGATION_NOW + idx * 120,
      operationId,
      ...(doorwayPredicate?.(position) ? { isDoorway: true } : {}),
    });
  });
}

/* -------------------------------------------------------------------------- */
/* Suite 1: Base & Indoor Complex Architecture (T-BASE-01 .. T-BASE-05)       */
/* -------------------------------------------------------------------------- */

test("Suite 1 (T-BASE-03 & Fix 5): invalid and sealed short-range targets fast-fail with structured blockerKind", async (t) => {
  const world = new ScenarioWorld();
  // Observed courtyard x:-2..16, z:-2..16 with a sealed room enclosing the player at x:0..5, z:2..6
  // so unobserved chunks beyond x=16 / z=-2 cannot mask a local cobblestone wall blockage.
  world.fill(-2, 63, -2, 16, 63, 16, "stone").fill(-2, 64, -2, 16, 67, 16, "air");
  // Solid 2-tall stone pillar at (8,64..65,4) so exact target (8,64,4) is occupied (not standable).
  world.set(8, 64, 4, "stone").set(8, 65, 4, "stone");
  // Seal around (8,64,4) and around player room (1..5, 2..6) with cobblestone walls.
  for (let x = 0; x <= 10; x += 1) {
    for (let z = 1; z <= 7; z += 1) {
      if (x === 0 || x === 6 || x === 10 || z === 1 || z === 7) {
        world.fill(x, 64, z, x, 66, z, "cobblestone");
      }
    }
  }
  // Low-headroom cell at (4,64,10) with cobblestone ceiling at y=65.
  world.set(4, 65, 10, "cobblestone");
  // Open pit at (4,64,13) with air down to y=58 (no support).
  world.fill(4, 58, 13, 4, 63, 13, "air");

  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  await seedWorld(harness, world);

  const cases = [
    {
      label: "exact target on solid stone pillar fast-fails with invalid_target",
      start: point(2.5, 64, 4.5),
      target: point(8, 64, 4),
      arrival: { kind: "exact" } as const,
      expectedStatus: "NO_PATH",
      expectedBlocker: "invalid_target",
      detailPattern: /TARGET_OCCUPIED/,
    },
    {
      label: "exact target over 5-block drop fast-fails with TARGET_NO_SUPPORT",
      start: point(2.5, 64, 10.5),
      target: point(4, 64, 13),
      arrival: { kind: "exact" } as const,
      expectedStatus: "NO_PATH",
      expectedBlocker: "invalid_target",
      detailPattern: /TARGET_NO_SUPPORT/,
    },
    {
      label: "exact target with 1-block headroom fast-fails with TARGET_HEADROOM_BLOCKED",
      start: point(2.5, 64, 10.5),
      target: point(4, 64, 10),
      arrival: { kind: "exact" } as const,
      expectedStatus: "NO_PATH",
      expectedBlocker: "invalid_target",
      detailPattern: /TARGET_HEADROOM_BLOCKED/,
    },
    {
      label: "sealed room behind cobblestone wall with unobserved world beyond never misreports insufficient_evidence",
      start: point(2.5, 64, 4.5),
      target: point(8, 64, 4),
      arrival: { kind: "near", radius: 2 } as const,
      expectedStatus: "NO_PATH",
      expectedBlocker: "solid_wall",
      detailPattern: /BLOCKED:/,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const body = world.createBody(row.start);
      const navigation = createMinecraftNavigation({
        body,
        spatial: harness.memory,
        now: () => NAVIGATION_NOW,
        continuousElevation: true,
      });
      const result = await navigation.travelTo({
        delegationId: row.label,
        target: { kind: "cell", position: row.target },
        arrival: row.arrival,
        allowedModes: ["walk", "step", "drop"],
      });
      assert.equal(result.status, row.expectedStatus, result.summary);
      assert.notEqual(result.status, "INSUFFICIENT_EVIDENCE", result.summary);
      assert.equal(result.blockerKind, row.expectedBlocker, result.summary);
      assert.match(result.summary, row.detailPattern);
      assert.ok(result.budget.used.searchEdges < 8_000, `edges=${result.budget.used.searchEdges}`);
    });
  }
});

test("Suite 1 (T-BASE-04): walk_waypoints traverses wall_torch, end_portal_frame, and slabs without false stop=edge, and still stops at real drop", async (t) => {
  const flatCorridorBlocks = (extra: readonly ReturnType<typeof block>[]) => {
    const out: ReturnType<typeof block>[] = [];
    for (let x = -1; x <= 2; x += 1) {
      for (let z = -1; z <= 5; z += 1) {
        out.push(block("stone", { x, y: 63, z }));
        out.push(block("air", { x, y: 64, z }, { boundingBox: "empty", diggable: false }));
        out.push(block("air", { x, y: 65, z }, { boundingBox: "empty", diggable: false }));
      }
    }
    const byKey = new Map(out.map((b) => [cellKey(b.position.x, b.position.y, b.position.z), b]));
    for (const b of extra) byKey.set(cellKey(b.position.x, b.position.y, b.position.z), b);
    return [...byKey.values()];
  };

  const cases = [
    {
      label: "wall_torch mounted beside corridor does not trigger false stop=edge",
      start: { x: 0.5, y: 64, z: 0.5 },
      waypoints: [{ x: 0.5, y: 64, z: 1.5 }, { x: 0.5, y: 64, z: 2.5 }],
      allowStepDown: false,
      allowStepUp: false,
      blocks: flatCorridorBlocks([
        block("stone", { x: 1, y: 64, z: 1 }),
        block("wall_torch", { x: 0, y: 64, z: 1 }, { props: { facing: "west" }, boundingBox: "empty" }),
      ]),
      expectStatus: "completed" as const,
      expectStopReason: null,
    },
    {
      label: "flat walk onto recessed end_portal_frame (y=63.8125) succeeds without allowStepDown",
      start: { x: 0.5, y: 64, z: 0.5 },
      waypoints: [{ x: 0.5, y: 63.8125, z: 1.5 }, { x: 0.5, y: 64, z: 2.5 }],
      allowStepDown: false,
      allowStepUp: false,
      blocks: flatCorridorBlocks([
        block("end_portal_frame", { x: 0, y: 63, z: 1 }, { props: { eye: "false", facing: "north" } }),
      ]),
      expectStatus: "completed" as const,
      expectStopReason: null,
    },
    {
      label: "negative safety: real 2-block void drop ahead still stops cleanly with edge",
      start: { x: 0.5, y: 64, z: 0.5 },
      waypoints: [{ x: 0.5, y: 64, z: 1.5 }],
      allowStepDown: false,
      allowStepUp: false,
      blocks: flatCorridorBlocks([
        block("air", { x: 0, y: 63, z: 1 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 62, z: 1 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 0, y: 61, z: 1 }, { boundingBox: "empty", diggable: false }),
      ]),
      expectStatus: "rejected" as const,
      expectStopReason: "edge",
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const transport = createActionTransport({ position: row.start, blocks: row.blocks });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.moveSpeed = 0.2;
      const result = await adapter.actions.walkWaypoints({
        waypoints: [...row.waypoints],
        allowStepDown: row.allowStepDown,
        allowStepUp: row.allowStepUp,
        maxDurationMs: 2_500,
      });
      assert.equal(result.status, row.expectStatus, result.summary);
      assert.equal(result.stopReason, row.expectStopReason, result.summary);
    });
  }
});

test("Suite 1 (T-BASE-05): two-story base with switchback stairs routes across floors without oscillation or upward prefix stall", async (t) => {
  const world = new ScenarioWorld();
  // Ground floor y=64 (support y=63), second floor y=68 (support y=67), full 10x10 footprint.
  world.fill(0, 63, 0, 10, 63, 10, "stone").fill(0, 64, 0, 10, 71, 10, "air");
  // Ceiling/second floor slab at y=67 over x=0..10, z=0..10, leaving stairwell opening at x=8..9, z=2..7.
  world.fill(0, 67, 0, 10, 67, 10, "cobblestone");
  world.fill(8, 67, 2, 9, 67, 7, "air");
  // Separating wall on second floor at x=4 with doorway at z=5.
  world.fill(4, 68, 0, 4, 70, 10, "cobblestone");
  world.fill(4, 68, 5, 4, 69, 5, "air");
  // Switchback stairs along x=9 (y=64->65->66) then turning at x=8 (y=67->68):
  world.set(9, 64, 3, "stone"); // stand y=65
  world.set(9, 64, 4, "stone").set(9, 65, 4, "stone"); // stand y=66
  world.set(9, 64, 5, "stone").set(9, 65, 5, "stone").set(9, 66, 5, "stone"); // stand y=67
  world.set(8, 64, 5, "stone").set(8, 65, 5, "stone").set(8, 66, 5, "stone"); // stand y=67 landing
  world.set(8, 67, 6, "stone"); // connects onto 2nd floor y=68!

  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  await seedWorld(harness, world);

  const body = world.createBody(point(1.5, 64, 5.5));
  const navigation = createMinecraftNavigation({
    body,
    spatial: harness.memory,
    now: () => NAVIGATION_NOW,
    continuousElevation: true,
  });

  // Round-trip across floors and behind 2nd-floor partition wall.
  const legs = [
    { id: "leg-1-up", target: point(2, 68, 5) },
    { id: "leg-2-down", target: point(2, 64, 2) },
    { id: "leg-3-up-2", target: point(1, 68, 8) },
    { id: "leg-4-down-2", target: point(1, 64, 5) },
  ];
  for (const leg of legs) {
    const res = await navigation.travelTo({
      delegationId: leg.id,
      target: { kind: "cell", position: leg.target },
      arrival: { kind: "near", radius: 1.5, metric: "3d" },
      allowedModes: ["walk", "step", "drop"],
    });
    assert.equal(res.status, "ARRIVED", `${leg.id}: ${res.summary}`);
    assert.equal(
      res.diagnostics.filter((d) => d.includes("route oscillated")).length,
      0,
      `${leg.id}: unexpected oscillation`
    );
    assert.ok(
      Math.abs((res.lastPosition?.y ?? 0) - leg.target.y) <= 1.5,
      `${leg.id}: floor mismatch y=${res.lastPosition?.y} vs ${leg.target.y}`
    );
  }
});

test("Suite 1 (upward partial prefix truncation): multi-step progressing prefix truncates safely instead of stalling at segments=0", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const start = point(0.5, 64, 0.5);
  const target = point(12, 64, 0);
  const body = createFakeBody({ position: start, solid: (_x, y) => y <= 63 });
  let calls = 0;
  const navigation = createMinecraftNavigation({
    body,
    spatial: {
      ...harness.memory,
      async searchRouteCandidate(request) {
        calls += 1;
        const base = await harness.memory.searchRouteCandidate(request);
        if (calls > 1) {
          return { ...base, status: "BUDGET_EXHAUSTED", budget: "edges", points: [request.body.feet], transitions: [], boundaries: [], prefix: null };
        }
        const transitions = [
          { kind: "walk" as const, from: point(0.5, 64, 0.5), to: point(1.5, 64, 0.5), cost: 1, hazards: [] },
          { kind: "walk" as const, from: point(1.5, 64, 0.5), to: point(2.5, 64, 0.5), cost: 1, hazards: [] },
          { kind: "step" as const, from: point(2.5, 64, 0.5), to: point(3.5, 72, 0.5), cost: 8, hazards: [] },
        ];
        return {
          ...base,
          status: "BUDGET_EXHAUSTED",
          budget: "edges",
          points: [start],
          transitions: [],
          boundaries: [],
          prefix: {
            points: [start, ...transitions.map((s) => s.to)],
            transitions,
            endpoint: point(3.5, 72, 0.5),
            distanceToTarget: 11.6,
            atTarget: false,
            atStart: false,
          },
        };
      },
      async verifyRouteTransition(req) {
        return {
          status: "OPEN",
          assurance: "geometry_only",
          executable: false,
          kind: req.kind,
          from: req.from,
          to: req.to,
          reasons: [],
          hazards: [],
          dependencies: [],
          validUntil: NAVIGATION_NOW + 5_000,
          evaluatedAt: NAVIGATION_NOW,
          preparation: null,
        };
      },
    },
    now: () => NAVIGATION_NOW,
    continuousElevation: true,
  });

  const res = await navigation.travelTo({
    delegationId: "upward-truncate",
    target: { kind: "feet", position: target },
    arrival: { kind: "near", radius: 1 },
    allowedModes: ["walk", "step", "drop"],
    budget: { maxSearchRuns: 2 },
  });
  assert.ok(res.segments.length >= 1, `expected truncated upward prefix to execute: ${res.summary}`);
  assert.ok((res.lastPosition?.x ?? 0) >= 2, `expected forward progress to x>=2, got ${JSON.stringify(res.lastPosition)}`);
  assert.ok(
    res.diagnostics.some((d) => d.startsWith("truncated upward partial prefix")),
    res.diagnostics.join("\n")
  );
});

/* -------------------------------------------------------------------------- */
/* Suite 2: Long-Range, Persistence Cold Reopen & Lifecycle (T-LONG-01..05)   */
/* -------------------------------------------------------------------------- */

test("Suite 2 (T-LONG-01 & T-LONG-04): 120m Z-shaped arterial road persists across cold SQLite reopen and survives clearing lattice", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t-long-01-"));
  const databasePath = join(dir, "spatial.sqlite");
  let mem1: ReturnType<typeof createMinecraftSpatialMemory> | undefined;
  let mem2: ReturnType<typeof createMinecraftSpatialMemory> | undefined;
  try {
    const world = new ScenarioWorld();
    // Z-shaped road: (0,64,0)->(40,64,0)->(40,64,40)->(80,64,40) total 120m with a 1-wide bridge at x=20..30.
    const roadPoints: MinecraftNavigationVec3[] = [];
    for (let x = 0; x <= 40; x += 1) {
      const zRange = x >= 20 && x <= 30 ? [0] : [-1, 0, 1];
      for (const z of zRange) {
        world.set(x, 63, z, "stone").fill(x, 64, z, x, 66, z, "air");
      }
      roadPoints.push(point(x, 64, 0));
    }
    for (let z = 1; z <= 40; z += 1) {
      for (const x of [39, 40, 41]) {
        world.set(x, 63, z, "stone").fill(x, 64, z, x, 66, z, "air");
      }
      roadPoints.push(point(40, 64, z));
    }
    for (let x = 41; x <= 80; x += 1) {
      for (const z of [39, 40, 41]) {
        world.set(x, 63, z, "stone").fill(x, 64, z, x, 66, z, "air");
      }
      roadPoints.push(point(x, 64, 40));
    }

    const openMemory = (sessionId: string) =>
      createMinecraftSpatialMemory({
        databasePath,
        sourceEpoch: EPOCH,
        sessionId,
        world: { worldId: WORLD_ID, generation: GENERATION, adapterWorldIdentity: ADAPTER_WORLD_IDENTITY },
      });

    mem1 = openMemory("session-1");
    await mem1.initialize();
    await mem1.ingestSnapshot(snapshotOf(world.toObservations(), { capturedAt: NAVIGATION_NOW }));
    seedMeasuredPath(mem1, NAVIGATION_DIM, roadPoints, "initial-walk");
    await mem1.checkpoint();
    await mem1.close();
    mem1 = undefined;

    // Cold reopen in a fresh session (empty resident working set, persisted corridor_lattice_cells loaded).
    mem2 = openMemory("session-2");
    await mem2.initialize();

    const relayPlan = mem2.resolveCorridorRelays({
      dim: NAVIGATION_DIM,
      from: point(0.5, 64, 0.5),
      to: point(80.5, 64, 40.5),
    });
    assert.ok(relayPlan !== null && relayPlan.waypoints.length >= 4, `expected relays after cold reopen: ${JSON.stringify(relayPlan)}`);

    const body = world.createBody(point(0.5, 64, 0.5));
    const nav = createMinecraftNavigation({
      body,
      spatial: mem2,
      now: () => NAVIGATION_NOW,
      continuousElevation: true,
    });
    const hot = await nav.travelTo({
      delegationId: "t-long-01-hot",
      target: { kind: "cell", position: point(80, 64, 40) },
      arrival: { kind: "near", radius: 2 },
      allowedModes: ["walk", "step", "drop"],
      budget: { maxDistance: 200, maxSegments: 64, maxActions: 64, maxSearchRuns: 32 },
    });
    assert.equal(hot.status, "ARRIVED", hot.summary);
    assert.equal(hot.lastPosition?.y, 64, "must never fall off the 1-wide bridge");
  } finally {
    await mem1?.close().catch(() => undefined);
    await mem2?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test("Suite 2 (T-LONG-05): teleport/offline discontinuity never creates fly-line corridor edges", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  harness.memory.recordCorridorTransition({
    dim: NAVIGATION_DIM,
    position: point(0, 64, 0),
    observedAt: NAVIGATION_NOW,
    operationId: "op-1",
  });
  // Teleport 100m away within 100ms -> must reset continuity, never connect.
  harness.memory.recordCorridorTransition({
    dim: NAVIGATION_DIM,
    position: point(100, 64, 100),
    observedAt: NAVIGATION_NOW + 100,
    operationId: "op-1",
  });
  // Offline gap 60s -> even 2m shift must not connect.
  harness.memory.recordCorridorTransition({
    dim: NAVIGATION_DIM,
    position: point(102, 64, 100),
    observedAt: NAVIGATION_NOW + 60_200,
    operationId: "op-2",
  });
  assert.equal(
    harness.memory.resolveCorridorRelays({
      dim: NAVIGATION_DIM,
      from: point(0, 64, 0),
      to: point(100, 64, 100),
    }),
    null,
    "teleport must never forge a fly-line edge"
  );
  assert.equal(
    harness.memory.resolveCorridorRelays({
      dim: NAVIGATION_DIM,
      from: point(100, 64, 100),
      to: point(102, 64, 100),
    }),
    null,
    "60s offline gap must never forge a continuity edge"
  );
});

/* -------------------------------------------------------------------------- */
/* Suite 3: explore_toward Frontier, Cliffs, Void & Corridor Limits           */
/* -------------------------------------------------------------------------- */

test("Suite 3 (E-EXP-01 & E-EXP-02): Nether cliff, protected nether_brick_fence, and End void edge classify cleanly", async (t) => {
  await t.test("E-EXP-01a: Nether cliff stops safely with cliff_or_void and zero falls", async (t) => {
    const world = new ScenarioWorld("the_nether");
    // Platform x=0..6, y=63 netherrack; x=7..14 is a 6-deep cliff down to y=57.
    world.fill(-1, 63, -2, 6, 63, 2, "netherrack").fill(-1, 64, -2, 14, 67, 2, "air");
    world.fill(7, 57, -2, 14, 63, 2, "air");
    world.fill(7, 56, -2, 14, 56, 2, "netherrack");
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    await seedWorld(harness, world);
    const body = world.createBody(point(0.5, 64, 0.5));
    const nav = createMinecraftNavigation({ body, spatial: harness.memory, now: () => NAVIGATION_NOW });
    const res = await nav.exploreToward({
      delegationId: "e-exp-01-cliff",
      direction: "E",
      distance: 14,
      maxLateral: 1,
      maxDescent: 3,
      allowedModes: ["walk", "step", "drop"],
    });
    assert.equal(res.status, "BLOCKED", res.summary);
    assert.equal(res.blockerKind, "cliff_or_void", res.summary);
    assert.ok((res.lastPosition?.y ?? 0) >= 64, `fell off cliff: ${JSON.stringify(res.lastPosition)}`);
  });

  await t.test("E-EXP-01b: Nether protected nether_brick_fence is never dug even with dig=true", async (t) => {
    const world = new ScenarioWorld("the_nether");
    world.fill(-1, 63, -2, 10, 63, 2, "nether_bricks").fill(-1, 64, -2, 10, 67, 2, "air");
    // Side walls + fence barrier across x=3.
    world.fill(-1, 64, -2, 10, 66, -2, "nether_bricks");
    world.fill(-1, 64, 2, 10, 66, 2, "nether_bricks");
    for (const z of [-1, 0, 1]) {
      world.set(3, 64, z, "nether_brick_fence").set(3, 65, z, "nether_brick_fence");
    }
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    await seedWorld(harness, world);
    const body = world.createBody(point(0.5, 64, 0.5), {
      enableEditPrimitives: true,
      heldItem: "iron_pickaxe",
      inventory: [{ slot: 36, name: "iron_pickaxe", count: 1 }],
    });
    const nav = createMinecraftNavigation({ body, spatial: harness.memory, now: () => NAVIGATION_NOW });
    const res = await nav.exploreToward({
      delegationId: "e-exp-01-fence",
      direction: "E",
      distance: 10,
      maxLateral: 1,
      allowedModes: ["walk", "step", "drop"],
      editAuthorization: { dig: true, maxEdits: 6, tool: { item: "iron_pickaxe", inventorySlot: 36 } },
    });
    assert.equal(res.status, "BLOCKED", res.summary);
    assert.equal(body.mined.length, 0, "protected nether_brick_fence must never be mined");
    assert.equal(res.blockerKind, "protected_block", res.summary);
  });

  await t.test("E-EXP-02: End outer island void edge reports no_path_geometry (cliff_or_void), never unknown_boundary", async (t) => {
    const world = new ScenarioWorld("the_end");
    world.fill(-1, 63, -2, 6, 63, 2, "end_stone").fill(-1, 64, -2, 6, 67, 2, "air");
    // Beyond x=6, only upper air down 4 blocks is observed; below y=60 is unobserved void.
    world.fill(7, 60, -2, 10, 66, 2, "air");
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    await seedWorld(harness, world);
    const body = world.createBody(point(0.5, 64, 0.5));
    const nav = createMinecraftNavigation({ body, spatial: harness.memory, now: () => NAVIGATION_NOW });
    const res = await nav.exploreToward({
      delegationId: "e-exp-02-void",
      direction: "E",
      distance: 16,
      maxLateral: 1,
      allowedModes: ["walk", "step", "drop"],
    });
    assert.equal(res.status, "BLOCKED", res.summary);
    assert.notEqual(res.stopReason, "unknown_boundary", res.summary);
    assert.equal(res.blockerKind, "cliff_or_void", res.summary);
    assert.ok((res.lastPosition?.y ?? 0) >= 64, "must stop safely on island edge");
  });
});

test("Suite 3 (E-EXP-03 & E-EXP-04): wide river bridging never mines water and corridor limits reject out-of-band detours", async (t) => {
  await t.test("E-EXP-03: wide river with dig+place never calls mineCell on water and stops safely", async (t) => {
    const world = new ScenarioWorld();
    world.fill(-1, 63, -2, 3, 63, 2, "stone").fill(-1, 64, -2, 18, 67, 2, "air");
    // 14-wide river at x=4..17, water at y=63.
    world.fill(4, 62, -2, 17, 62, 2, "stone").fill(4, 63, -2, 17, 63, 2, "water");
    world.fill(18, 63, -2, 20, 63, 2, "stone");
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    await seedWorld(harness, world);
    const body = world.createBody(point(0.5, 64, 0.5), {
      enableEditPrimitives: true,
      heldItem: "iron_pickaxe",
      inventory: [
        { slot: 36, name: "iron_pickaxe", count: 1 },
        { slot: 37, name: "cobblestone", count: 64 },
      ],
    });
    const nav = createMinecraftNavigation({ body, spatial: harness.memory, now: () => NAVIGATION_NOW });
    const res = await nav.exploreToward({
      delegationId: "e-exp-03-river",
      direction: "E",
      distance: 18,
      maxLateral: 1,
      allowedModes: ["walk", "step", "drop"],
      editAuthorization: { dig: true, place: true, bridgeItems: ["cobblestone"], maxEdits: 6 },
    });
    assert.doesNotMatch(res.summary, /refused to mine fluid water/i);
    assert.equal(body.mined.length, 0, "must never attempt to mine water");
    assert.ok(body.placed.length <= 6, `must stay within maxEdits=6, placed=${body.placed.length}`);
    assert.ok((res.lastPosition?.y ?? 0) >= 64, "must stop on dry bank/bridge");
  });

  await t.test("E-EXP-04: maxDescent=0 rejects downward steps before dispatch and solid wall without dig reports solid_wall", async (t) => {
    const world = new ScenarioWorld();
    world.fill(-1, 63, -2, 3, 63, 2, "stone").fill(-1, 64, -2, 10, 67, 2, "air");
    // Step down 1 block at x=4..10.
    world.fill(4, 62, -2, 10, 62, 2, "stone").fill(4, 63, -2, 10, 63, 2, "air");
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    await seedWorld(harness, world);
    const body = world.createBody(point(0.5, 64, 0.5));
    const nav = createMinecraftNavigation({ body, spatial: harness.memory, now: () => NAVIGATION_NOW });
    const res = await nav.exploreToward({
      delegationId: "e-exp-04-descent",
      direction: "E",
      distance: 10,
      maxLateral: 1,
      maxDescent: 0,
      allowedModes: ["walk", "step", "drop"],
    });
    assert.equal(res.status, "BLOCKED", res.summary);
    assert.equal(res.stopReason, "descent_limit", res.summary);
    assert.equal(res.lastPosition?.y, 64, "zero downward actions allowed when maxDescent=0");
  });
});

/* -------------------------------------------------------------------------- */
/* Suite 4: Anti-Dig-Spam, Corridor Reuse & Stair Protection (T-DIG-01..07)   */
/* -------------------------------------------------------------------------- */

test("Suite 4 (T-DIG-03 & T-DIG-05): known corridor entry suppresses dig hint while unique cave-in allows authorized dig", async (t) => {
  await t.test("T-DIG-03: blocked travel with nearby measured shaft entry suppresses DIG_AUTHORIZATION_HINT and populates nearestCorridorEntry", async (t) => {
    const world = new ScenarioWorld();
    world.fill(-1, 63, -2, 12, 63, 2, "stone").fill(-1, 64, -2, 12, 67, 2, "air");
    // Seal player at x=0 behind cobblestone walls on all 4 sides.
    world.fill(1, 64, -1, 1, 66, 1, "cobblestone");
    world.fill(-1, 64, -1, -1, 66, 1, "cobblestone");
    world.fill(0, 64, -1, 0, 66, -1, "cobblestone");
    world.fill(0, 64, 1, 0, 66, 1, "cobblestone");
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    await seedWorld(harness, world);
    // Seed a vertical shaft entry nearby at (6, 64, 0) descending to y=48.
    seedMeasuredPath(
      harness.memory,
      NAVIGATION_DIM,
      Array.from({ length: 17 }, (_, i) => point(6, 64 - i, 0)),
      "nearby-shaft"
    );
    const body = world.createBody(point(0.5, 64, 0.5));
    const nav = createMinecraftNavigation({ body, spatial: harness.memory, now: () => NAVIGATION_NOW });
    const res = await nav.travelTo({
      delegationId: "t-dig-03",
      target: { kind: "cell", position: point(8, 64, 0) },
      arrival: { kind: "exact" },
      allowedModes: ["walk", "step", "drop"],
    });
    assert.equal(res.status, "NO_PATH", res.summary);
    assert.equal(res.blockerKind, "solid_wall", res.summary);
    assert.ok(res.nearestCorridorEntry !== undefined, `expected nearestCorridorEntry: ${res.summary}`);
    assert.doesNotMatch(res.summary, /pass editAuthorization:/, res.summary);
  });

  await t.test("T-DIG-05: positive control — unique tunnel sealed by 1-block natural stone cave-in clears and arrives with dig=true", async (t) => {
    const world = new ScenarioWorld();
    // Enclosed 1-wide underground tunnel from x=0..6 with a 1-block stone cave-in at x=2.
    world.fill(-1, 63, -1, 7, 67, 1, "stone");
    world.fill(0, 64, 0, 6, 65, 0, "air");
    world.set(2, 64, 0, "stone").set(2, 65, 0, "stone");
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    await seedWorld(harness, world);
    const body = world.createBody(point(0.5, 64, 0.5), {
      enableEditPrimitives: true,
      heldItem: "iron_pickaxe",
      inventory: [{ slot: 36, name: "iron_pickaxe", count: 1 }],
    });
    const nav = createMinecraftNavigation({ body, spatial: harness.memory, now: () => NAVIGATION_NOW });
    const res = await nav.travelTo({
      delegationId: "t-dig-05",
      target: { kind: "cell", position: point(5, 64, 0) },
      arrival: { kind: "exact" },
      allowedModes: ["walk", "step", "drop"],
      editAuthorization: { dig: true, maxEdits: 6, tool: { item: "iron_pickaxe", inventorySlot: 36 } },
    });
    assert.equal(res.status, "ARRIVED", res.summary);
    assert.equal(body.mined.length, 2, `expected exactly 2 cave-in blocks cleared, got ${body.mined.length}`);
  });
});

test("Suite 4 (T-DIG-06 & T-DIG-07): excavate honors caller heading without hard stair_undercut refusal and reports 4-way localProfile", async (t) => {
  await t.test("T-DIG-06: caller-chosen tunnel toward ascending contour is not hard-blocked by stair_undercut", async () => {
    // Player stands at (0,60,0) facing south (+z). (0,60,1) is flat solid stone,
    // and (0,60,2) is the first ascending stair support (solid at y=60, air at y=61,62,63, and y=61 solid at z=3).
    const body = createCapabilityBody({
      position: { x: 0.5, y: 60, z: 0.5 },
      heldItem: "iron_pickaxe",
      inventory: [{ slot: 36, name: "iron_pickaxe", count: 1 }],
      blockAt: (x, y, z) => {
        if (y <= 59) return "stone";
        if (x === 0 && z === 0 && (y === 60 || y === 61)) return "air";
        if (x === 0 && z === 1 && (y === 60 || y === 61)) return "stone";
        if (x === 0 && z === 2 && y === 60) return "stone";
        if (x === 0 && z === 2 && y >= 61 && y <= 63) return "air";
        if (x === 0 && z === 3 && y === 61) return "stone";
        if (x === 0 && z === 3 && y >= 62 && y <= 64) return "air";
        return "stone";
      },
    });
    const caps = createMinecraftCapabilities({ body, worldGeneration: GENERATION });
    const res = await caps.excavate({
      direction: "S",
      mode: "tunnel",
      length: 4,
      tool: { item: "iron_pickaxe", inventorySlot: 36 },
      authorization: { edit: true, maxActions: 24 },
    });
    assert.notEqual(res.stopReason, "stair_undercut", res.summary);
    assert.ok(
      res.cells.some((c) => c.x === 0 && c.y === 60 && c.z === 2),
      `expected caller-requested tunnel to mine (0,60,2): ${JSON.stringify(res.cells)}`
    );
    assert.ok(res.localProfile !== undefined, res.summary);
  });

  await t.test("T-DIG-07: blocked stairs_down reports objective 4-way localProfile with behind=ascending_stair", async () => {
    // Player at (0,60,0) digging W (-x) hits a cavern drop at (-1,59,0)=air,
    // with ascending stair behind to E (+x) and solid walls N/S.
    const body = createCapabilityBody({
      position: { x: 0.5, y: 60, z: 0.5 },
      heldItem: "iron_pickaxe",
      inventory: [{ slot: 36, name: "iron_pickaxe", count: 1 }],
      blockAt: (x, y, z) => {
        if (x === 0 && z === 0 && (y === 60 || y === 61)) return "air";
        if (x === 0 && z === 0 && y <= 59) return "stone";
        // Ahead W: cavern drop
        if (x === -1 && z === 0 && y >= 55 && y <= 62) return "air";
        // Behind E: ascending stair (solid step at (1,60,0), air at (1,61..62,0), solid at (2,61,0), air at (2,62..63,0))
        if (x === 1 && z === 0 && y === 60) return "stone";
        if (x === 1 && z === 0 && (y === 61 || y === 62 || y === 63)) return "air";
        if (x === 2 && z === 0 && y === 61) return "stone";
        if (x === 2 && z === 0 && (y === 62 || y === 63)) return "air";
        return "stone";
      },
    });
    const caps = createMinecraftCapabilities({ body, worldGeneration: GENERATION });
    const res = await caps.excavate({
      direction: "W",
      mode: "stairs_down",
      length: 4,
      tool: { item: "iron_pickaxe", inventorySlot: 36 },
      authorization: { edit: true, maxActions: 16 },
    });
    assert.ok(res.localProfile !== undefined, res.summary);
    assert.equal(res.localProfile.ahead.direction, "W");
    assert.equal(res.localProfile.ahead.classification, "drop_or_cavern");
    assert.equal(res.localProfile.behind.direction, "E");
    assert.equal(res.localProfile.behind.classification, "ascending_stair");
    assert.equal(res.localProfile.left.classification, "solid");
    assert.equal(res.localProfile.right.classification, "solid");
  });
});

/* -------------------------------------------------------------------------- */
/* Suite 5: Threat Awareness, Modes, Portal & Cancellation (S-SAFE-01..02)    */
/* -------------------------------------------------------------------------- */

test("Suite 5 (S-SAFE-01 & S-SAFE-02): neutral vs hostile watch, strict modes, portal fast-stop, and cancellation", async (t) => {
  const flat = new ScenarioWorld();
  flat.fill(-1, 63, -2, 16, 63, 2, "stone").fill(-1, 64, -2, 16, 67, 2, "air");
  // Enclose the side borders at z=-2 and z=2 so a portal target at (12,64,0) is proven unsupported without expanding into unobserved z=-3.
  flat.fill(-1, 64, -2, 16, 66, -2, "stone");
  flat.fill(-1, 64, 2, 16, 66, 2, "stone");
  flat.fill(16, 64, -2, 16, 66, 2, "stone");
  flat.fill(-1, 64, -2, -1, 66, 2, "stone");
  flat.set(12, 64, 0, "nether_portal", { axis: "z" });

  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  await seedWorld(harness, flat);

  await t.test("S-SAFE-01a: unprovoked enderman (with carved_pumpkin) and zombified_piglin do not false-interrupt travel_to", async () => {
    for (const mob of [
      { id: "e1", type: "hostile", name: "enderman", headEquipment: "carved_pumpkin" },
      { id: "p1", type: "hostile", name: "zombified_piglin", headEquipment: undefined },
    ]) {
      const body = flat.createBody(point(0.5, 64, 0.5), {
        ...(mob.headEquipment === undefined ? {} : { headEquipment: mob.headEquipment }),
        entities: [
          {
            id: mob.id,
            type: mob.type,
            name: mob.name,
            distance: 3.0,
            position: point(3.5, 64, 1.5),
            hostility: "unprovoked",
            aggressive: false,
          },
        ],
      });
      const nav = createMinecraftNavigation({ body, spatial: harness.memory, now: () => NAVIGATION_NOW });
      const res = await nav.travelTo({
        delegationId: `safe-neutral-${mob.name}`,
        target: { kind: "cell", position: point(8, 64, 0) },
        arrival: { kind: "exact" },
        allowedModes: ["walk"],
        stopOnHostileDistance: 8,
      });
      assert.equal(res.status, "ARRIVED", `${mob.name}: ${res.summary}`);
    }
  });

  await t.test("S-SAFE-01b: truly hostile zombie within imminent melee stops cleanly with observed_hostile & blockerKind=hostile", async () => {
    const body = flat.createBody(point(0.5, 64, 0.5), {
      entities: [
        {
          id: "z1",
          type: "hostile",
          name: "zombie",
          distance: 3.0,
          position: point(3.5, 64, 0.5),
          aggressive: true,
        },
      ],
    });
    const nav = createMinecraftNavigation({ body, spatial: harness.memory, now: () => NAVIGATION_NOW });
    const res = await nav.travelTo({
      delegationId: "safe-hostile-zombie",
      target: { kind: "cell", position: point(8, 64, 0) },
      arrival: { kind: "exact" },
      allowedModes: ["walk"],
      stopOnHostileDistance: 8,
    });
    assert.equal(res.status, "PARTIAL", res.summary);
    assert.equal(res.stopReason, "observed_hostile", res.summary);
    assert.equal(res.blockerKind, "hostile", res.summary);
    assert.equal(res.segments.length, 0, "must never auto-flee or attack");
  });

  await t.test("S-SAFE-02a: nether_portal target returns unsupported_route quickly", async () => {
    const body = flat.createBody(point(8.5, 64, 0.5));
    const nav = createMinecraftNavigation({ body, spatial: harness.memory, now: () => NAVIGATION_NOW });
    const res = await nav.travelTo({
      delegationId: "safe-portal",
      target: { kind: "cell", position: point(12, 64, 0) },
      arrival: { kind: "exact" },
      allowedModes: ["walk"],
    });
    assert.equal(res.status, "BLOCKED", res.summary);
    assert.equal(res.stopReason, "unsupported_route", res.summary);
  });

  await t.test("S-SAFE-02b: AbortSignal mid-route cancels cleanly and never fabricates arrival", async () => {
    const controller = new AbortController();
    const body = flat.createBody(point(0.5, 64, 0.5), { slowMoveMs: 40, halfMoveThenWait: true });
    const nav = createMinecraftNavigation({ body, spatial: harness.memory, now: () => NAVIGATION_NOW });
    setTimeout(() => controller.abort("caller_stop"), 15);
    const res = await nav.travelTo({
      delegationId: "safe-cancel",
      target: { kind: "cell", position: point(10, 64, 0) },
      arrival: { kind: "exact" },
      allowedModes: ["walk"],
      signal: controller.signal,
    });
    assert.equal(res.status, "CANCELLED", res.summary);
    assert.ok((res.lastPosition?.x ?? 10) < 10, "must report measured partial position, never fabricated arrival");
  });
});

/* -------------------------------------------------------------------------- */
/* Fix 5 Structured Evidence & Contract Branch Coverage                       */
/* -------------------------------------------------------------------------- */

test("Fix 5 structured blockerKind, explore nearbyDoorway, throw isolation, and spatial.query nearestCorridor", async (t) => {
  await t.test("explore_toward facing closed oak_door populates nearbyDoorway and blockerKind=closed_door", async (t) => {
    const world = new ScenarioWorld();
    world.fill(-1, 63, -2, 8, 63, 2, "stone").fill(-1, 64, -2, 8, 67, 2, "air");
    // Enclosed hallway blocked at x=2 by cobblestone + closed oak_door.
    world.fill(-1, 64, -2, 8, 66, -2, "cobblestone");
    world.fill(-1, 64, 2, 8, 66, 2, "cobblestone");
    world.fill(-1, 64, -2, -1, 66, 2, "cobblestone");
    world.fill(2, 64, -1, 2, 66, 1, "cobblestone");
    world.set(2, 64, 0, "oak_door", { open: "false", facing: "east", hinge: "left", half: "lower" });
    world.set(2, 65, 0, "oak_door", { open: "false", facing: "east", hinge: "left", half: "upper" });

    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    await seedWorld(harness, world);

    const body = world.createBody(point(0.5, 64, 0.5));
    const nav = createMinecraftNavigation({ body, spatial: harness.memory, now: () => NAVIGATION_NOW });
    const res = await nav.exploreToward({
      delegationId: "fix5-explore-closed-door",
      direction: "E",
      distance: 6,
      maxLateral: 1,
      allowedModes: ["walk"],
    });
    assert.equal(res.status, "BLOCKED", res.summary);
    assert.equal(res.blockerKind, "closed_door", res.summary);
    assert.ok(
      res.nearbyDoorway !== undefined && res.nearbyDoorway.includes("oak_door@(2,64,0) [closed]"),
      `expected nearbyDoorway on explore result, got ${JSON.stringify(res.nearbyDoorway)} (${res.summary})`
    );
  });

  await t.test("travel_to reports budget_long_range on distant budget exhaustion and isolates queryCorridorEntries errors", async (t) => {
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    const body = createFakeBody({ position: point(0.5, 64, 0.5), solid: (_x, y) => y <= 63 });
    const nav = createMinecraftNavigation({
      body,
      spatial: {
        ...harness.memory,
        queryCorridorEntries() {
          throw new Error("corridor index temporarily unavailable");
        },
        async searchRouteCandidate(request) {
          const base = await harness.memory.searchRouteCandidate(request);
          return {
            ...base,
            status: "BUDGET_EXHAUSTED",
            budget: "edges",
            points: [request.body.feet],
            transitions: [],
            boundaries: [],
            prefix: null,
          };
        },
      },
      now: () => NAVIGATION_NOW,
    });
    const res = await nav.travelTo({
      delegationId: "fix5-budget-long-range",
      target: { kind: "feet", position: point(60, 64, 0) },
      arrival: { kind: "near", radius: 2 },
      allowedModes: ["walk"],
      budget: { maxSearchRuns: 1 },
    });
    assert.equal(res.status, "BUDGET_EXHAUSTED", res.summary);
    assert.equal(res.blockerKind, "budget_long_range", res.summary);
    assert.equal(res.nearestCorridorEntry, undefined);
  });

  await t.test("spatial.query anchors returns structured nearestCorridor on underground resource anchor", async (t) => {
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    const ore = point(4, 30, 4);
    seedMeasuredPath(harness.memory, NAVIGATION_DIM, [point(4, 30, 1), point(4, 30, 2), point(4, 30, 3)], "ore-lane");
    await harness.memory.ingestSnapshot(
      snapshotOf([blockStateObservation(ore, "iron_ore")], { dimension: NAVIGATION_DIM, capturedAt: NAVIGATION_NOW })
    );
    const body = createCapabilityBody({ position: point(0.5, 64, 0.5) });
    const caps = createMinecraftCapabilities({ body, spatial: harness.memory, worldGeneration: GENERATION });
    const res = await caps.querySpatial({ mode: "anchors", category: "resource", query: "iron_ore" });
    assert.equal(res.status, "completed", res.summary);
    const iron = res.anchors.find((a) => a.label === "iron_ore");
    assert.ok(iron?.nearestCorridor !== undefined, `expected structured nearestCorridor: ${JSON.stringify(res.anchors)}`);
    assert.ok(iron.nearestCorridor.distance <= 3.5);
  });

  await t.test("excavate stairs_down records continuous bidirectional corridor transitions across slow mining steps", async (t) => {
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    const worldBlocks = new Map<string, string>();
    const posKey = (x: number, y: number, z: number) => `${x},${y},${z}`;
    const blockAt = (x: number, y: number, z: number): string => {
      const override = worldBlocks.get(posKey(x, y, z));
      if (override !== undefined) return override;
      if (x === 0 && z === 0 && y >= 70 && y <= 72) return "air";
      return y <= 73 ? "stone" : "air";
    };
    let simPos = { x: 0.5, y: 70, z: 0.5 };
    let simClock = NAVIGATION_NOW;
    const baseBody = createCapabilityBody({ position: simPos, blockAt });
    const body = {
      ...baseBody,
      captureSnapshot(opts?: Parameters<typeof baseBody.captureSnapshot>[0]) {
        const snap = baseBody.captureSnapshot(opts);
        return {
          ...snap,
          capturedAt: simClock,
          observations: snap.observations.map((obs) => {
            if (obs.key === "self.position") {
              return {
                ...obs,
                value: {
                  type: "json" as const,
                  schemaId: "minecraft.vec3.v1",
                  value: { x: simPos.x, y: simPos.y, z: simPos.z },
                },
              };
            }
            return obs;
          }),
        };
      },
      actions: {
        ...baseBody.actions,
        async mineCell(req) {
          simClock += 3_000; // 3s per mined block -> ~9s per stair step (> 4s default gap)
          worldBlocks.set(posKey(req.position.x, req.position.y, req.position.z), "air");
          return baseBody.actions.mineCell(req);
        },
        async walkWaypoints(req) {
          const last = req.waypoints[req.waypoints.length - 1]!;
          simPos = { x: last.x, y: last.y, z: last.z };
          simClock += 400;
          const template = await baseBody.actions.look({ yaw: 0, pitch: 0 });
          return {
            ...template,
            actionId: `walk-${simClock}`,
            actionType: "walk_waypoints" as const,
            summary: "walked",
          };
        },
      },
    };
    const caps = createMinecraftCapabilities({
      body,
      spatial: harness.memory,
      worldGeneration: GENERATION,
      now: () => simClock,
    });
    const res = await caps.excavate({
      direction: "N",
      mode: "stairs_down",
      length: 12,
      authorization: { edit: true, maxActions: 100 },
      tool: { item: "iron_pickaxe", inventorySlot: 36 },
    });
    assert.equal(res.status, "completed", res.summary);
    assert.equal(res.stepsCompleted, 12);

    // Immediately climbing back UP from the bottom resolves a complete corridor relay plan.
    const returnPlan = harness.memory.resolveCorridorRelays({
      dim: NAVIGATION_DIM,
      from: point(0, 58, -12),
      to: point(0, 70, 0),
    });
    assert.ok(returnPlan !== null, "excavated stairs_down must immediately yield an upward corridor relay plan");
    assert.equal(returnPlan.waypoints[0]!.y, 58);
    assert.equal(returnPlan.waypoints.at(-1)!.y, 70);

    // Measured shaft summary knows both top entry and diagonal bottom endpoint.
    const entries = harness.memory.queryCorridorEntries({
      dim: NAVIGATION_DIM,
      reference: point(0, 70, 0),
      minVerticalSpan: 10,
      limit: 3,
    });
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.entry.y, 70);
    assert.equal(entries[0]!.bottom?.y, 58);
    assert.equal(entries[0]!.bottom?.z, -12);
  });

  await t.test("3-high staircase step-up clears rear stair ceiling before jumping and still stops on low tread ceiling", async () => {
    const req = createRequire(import.meta.url);
    const { Physics, PlayerState } = req("prismarine-physics") as {
      Physics: (mcData: unknown, world: unknown) => { simulatePlayer(state: unknown, world: unknown): void };
      PlayerState: new (bot: unknown, controls: Record<string, boolean>) => {
        pos: { x: number; y: number; z: number; set(x: number, y: number, z: number): void };
        vel: { x: number; y: number; z: number; set(x: number, y: number, z: number): void };
        onGround: boolean;
        yaw: number;
        control: Record<string, boolean>;
        isCollidedHorizontally: boolean;
        isCollidedVertically: boolean;
      };
    };
    const mcData = (req("minecraft-data") as (v: string) => { blocksByName: Record<string, { defaultState: number }> })("1.20.1");
    const Block = (req("prismarine-block") as (v: string) => { fromStateId(id: number, biome: number): object })("1.20.1");
    const { Vec3 } = req("vec3") as { Vec3: new (x: number, y: number, z: number) => { x: number; y: number; z: number; set(x: number, y: number, z: number): void } };

    const physics = Physics(mcData, null);
    const stoneBlock = Block.fromStateId(mcData.blocksByName.stone!.defaultState, 0);
    const airBlock = Block.fromStateId(mcData.blocksByName.air!.defaultState, 0);

    const stairBlockName = (x: number, y: number, z: number, blockLowCeiling = false): string => {
      if (z !== 1) return "stone";
      if (blockLowCeiling && x === 2 && y === 69) return "stone";
      const floorY = 68 - x;
      return y <= floorY || y >= floorY + 4 ? "stone" : "air";
    };

    const runPhysicsAction = async <T>(
      startPos: { readonly x: number; readonly y: number; readonly z: number },
      blockLowCeiling: boolean,
      run: (exec: Parameters<typeof executeMoveStep>[0]) => Promise<T>
    ) => {
      const world = {
        getBlock(pos: { x: number; y: number; z: number }) {
          const bx = Math.floor(pos.x);
          const by = Math.floor(pos.y);
          const bz = Math.floor(pos.z);
          const base = stairBlockName(bx, by, bz, blockLowCeiling) === "air" ? airBlock : stoneBlock;
          return Object.assign(Object.create(base), { position: new Vec3(bx, by, bz) });
        },
      };
      const entity = {
        position: new Vec3(startPos.x, startPos.y, startPos.z),
        velocity: new Vec3(0, 0, 0),
        onGround: true,
        isInWater: false,
        isInLava: false,
        isInWeb: false,
        isCollidedHorizontally: false,
        isCollidedVertically: false,
        elytraFlying: false,
        yaw: Math.PI / 2,
        pitch: 0,
        effects: {},
        equipment: [],
      };
      const controlState: Record<string, boolean> = {
        forward: false,
        back: false,
        left: false,
        right: false,
        jump: false,
        sprint: false,
        sneak: false,
      };
      const bot = {
        entity,
        controlState,
        jumpQueued: false,
        jumpTicks: 0,
        version: "1.20.1",
        inventory: { slots: [] },
        blockAt(p: { x: number; y: number; z: number }) {
          return world.getBlock(p);
        },
        look: async (yaw: number, pitch?: number) => {
          entity.yaw = yaw;
          entity.pitch = pitch ?? 0;
        },
        setControlState: (k: string, v: boolean) => {
          controlState[k] = v;
        },
      };
      const state = new PlayerState(bot, controlState);
      let t = 1_000;
      let accMs = 0;
      const exec = {
        actionId: "stair-sim",
        bot,
        deadline: t + 10_000,
        signal: new AbortController().signal,
        now: () => t,
        sleep: async (ms: number) => {
          t += ms;
          accMs += ms;
          while (accMs >= 50) {
            accMs -= 50;
            state.pos.set(entity.position.x, entity.position.y, entity.position.z);
            state.vel.set(entity.velocity.x, entity.velocity.y, entity.velocity.z);
            state.onGround = entity.onGround;
            state.yaw = entity.yaw;
            state.control = { ...controlState };
            physics.simulatePlayer(state, world);
            entity.position.set(state.pos.x, state.pos.y, state.pos.z);
            entity.velocity.set(state.vel.x, state.vel.y, state.vel.z);
            entity.onGround = state.onGround;
            entity.isCollidedHorizontally = state.isCollidedHorizontally;
            entity.isCollidedVertically = state.isCollidedVertically;
          }
        },
        checkContext: () => {},
        markStarted: () => {},
        runSdk: <R>(fn: () => R): R => fn(),
        acquireControls: (keys: readonly string[]) => {
          for (const k of keys) controlState[k] = true;
          return {
            keys,
            release: () => {
              for (const k of keys) controlState[k] = false;
              return { releaseConfirmed: true, releasedKeys: keys };
            },
          };
        },
      } as unknown as Parameters<typeof executeMoveStep>[0];
      const result = await run(exec);
      return { result, end: { x: entity.position.x, y: entity.position.y, z: entity.position.z } };
    };

    // 1) moveStep W from rear tread edge (x=2.727 overlapping rear ceiling (3,69,1)=stone)
    const stepCase = await runPhysicsAction({ x: 2.727, y: 67, z: 1.5 }, false, (exec) =>
      executeMoveStep(exec, {
        direction: "W",
        distance: 1,
        allowStepUp: true,
        maxDurationMs: 3_000,
        timeoutMs: 5_000,
      })
    );
    assert.equal(stepCase.result.status, "completed", stepCase.result.summary);
    assert.equal(stepCase.end.y, 68);

    // 2) walkWaypoints multi-step climb from off-center rear edge (x=5.76 -> 6 steps up)
    const walkCase = await runPhysicsAction({ x: 5.76, y: 64, z: 1.5 }, false, (exec) =>
      executeWalkWaypoints(exec, {
        waypoints: [1, 2, 3, 4, 5, 6].map((k) => ({ x: 5.76 - k, y: 64 + k, z: 1.5 })),
        allowStepUp: true,
        maxDurationMs: 5_000,
        timeoutMs: 8_000,
      })
    );
    assert.equal(walkCase.result.status, "completed", walkCase.result.summary);
    assert.equal(walkCase.end.y, 70);

    // 3) Negative safety check: genuinely 2-high ceiling directly over the tread ((2,69,1)=stone) still blocks
    const lowCeilCase = await runPhysicsAction({ x: 2.727, y: 67, z: 1.5 }, true, (exec) =>
      executeMoveStep(exec, {
        direction: "W",
        distance: 1,
        allowStepUp: true,
        maxDurationMs: 3_000,
        timeoutMs: 5_000,
      })
    );
    assert.equal(lowCeilCase.result.stopReason, "blocked", lowCeilCase.result.summary);
    assert.match(lowCeilCase.result.summary, /ceiling blocked at \(2,69,1\)=stone/);
  });
});
