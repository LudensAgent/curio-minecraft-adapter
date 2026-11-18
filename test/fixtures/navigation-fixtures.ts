/**
 * Deterministic B09 navigation fixtures.
 *
 * They seed complete block states (name + properties) into the real B08
 * spatial owner so route geometry can resolve collision/support shapes. They
 * are typed adapter evidence, not a second spatial model.
 */

import type {
  MinecraftBlockPosition,
  MinecraftObservation,
} from "../../src/perception/snapshot.ts";
import { createMinecraftNavigationRules } from "../../src/navigation/rules.ts";
import {
  createSpatialHarness,
  EPOCH,
  snapshotOf,
  type SpatialHarness,
} from "./spatial-fixtures.ts";

/** Fixed clock used by every navigation fixture; comparable to observedAt. */
export const NAVIGATION_NOW = 1_800_000_000_000;

export interface BlockStateOptions {
  readonly observedAt?: number;
  readonly key?: string;
  readonly status?: MinecraftObservation["status"];
}

export function blockStateObservation(
  position: MinecraftBlockPosition,
  name: string | null,
  properties: Record<string, string> = {},
  options: BlockStateOptions = {}
): MinecraftObservation {
  const key = options.key ?? `block:${position.x},${position.y},${position.z}`;
  const status = options.status ?? (name === null ? "unknown" : "observed");
  return Object.freeze({
    key,
    subject: { kind: "block" as const, position },
    property: { namespace: "minecraft" as const, name: "block" },
    status,
    ...(status === "observed" && name !== null
      ? {
          value: {
            type: "json" as const,
            schemaId: "minecraft.block_state.v1",
            value: { name, properties },
          },
        }
      : {}),
    origin: "current_view" as const,
    observedAt: options.observedAt ?? NAVIGATION_NOW,
    method: "bot.blockAt",
    evidenceRef: key,
  });
}

export interface FlatWorldOptions {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  /** Y of the standable full-block surface. */
  readonly floorY: number;
  /** Highest observed air Y. */
  readonly airTop: number;
  readonly floorBlock?: string;
}

/** A flat standable floor with observed air above it. */
export function flatWorldObservations(
  options: FlatWorldOptions
): MinecraftObservation[] {
  const observations: MinecraftObservation[] = [];
  for (let x = options.minX; x <= options.maxX; x += 1) {
    for (let z = options.minZ; z <= options.maxZ; z += 1) {
      observations.push(
        blockStateObservation({ x, y: options.floorY, z }, options.floorBlock ?? "stone")
      );
      for (let y = options.floorY + 1; y <= options.airTop; y += 1) {
        observations.push(blockStateObservation({ x, y, z }, "air"));
      }
    }
  }
  return observations;
}

export interface NavigationHarness extends SpatialHarness {
  readonly rules: ReturnType<typeof createMinecraftNavigationRules>;
  observe(observations: readonly MinecraftObservation[]): Promise<void>;
}

export async function createNavigationHarness(): Promise<NavigationHarness> {
  const harness = await createSpatialHarness();
  const rules = createMinecraftNavigationRules();
  await harness.memory.initialize();
  return {
    ...harness,
    rules,
    async observe(observations) {
      const report = await harness.memory.ingestSnapshot(
        snapshotOf(observations, { capturedAt: NAVIGATION_NOW })
      );
      if (!report.ok) {
        throw new Error(`navigation fixture ingestion failed: ${JSON.stringify(report)}`);
      }
    },
  };
}

export const NAVIGATION_BODY = Object.freeze({
  feet: Object.freeze({ x: 0.5, y: 64, z: 0.5 }),
  width: 0.6,
  height: 1.8,
  pose: "standing" as const,
});

export const NAVIGATION_DIM = "overworld";
export const NAVIGATION_EPOCH = EPOCH;
