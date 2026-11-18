/**
 * Bounded exact-position block readback.
 *
 * B10 capabilities need the identity of an exact cell outside the body
 * neighbourhood (a portal entrance, a torch target, an excavation cell). This
 * is a `local_sensor` read of the loaded world view, not visibility and not a
 * map: an unloaded cell is `not_loaded`, an unreadable transport is `unknown`,
 * and neither becomes air. The reader performs no game write and no scan.
 */

import { Vec3 } from "vec3";

import type {
  MinecraftBlockPosition,
  MinecraftSnapshotOnlineState,
} from "./snapshot.ts";

export const MAX_BLOCK_READS = 32;

export type MinecraftBlockReadStatus = "observed" | "not_loaded" | "unknown";

export interface MinecraftBlockReadFact {
  readonly position: MinecraftBlockPosition;
  readonly status: MinecraftBlockReadStatus;
  /** Block name when observed; never a guessed name. */
  readonly block: string | null;
  readonly stateId: number | null;
  readonly properties: Readonly<Record<string, unknown>> | null;
  readonly origin: "local_sensor";
  readonly method: "bot.blockAt";
  readonly observedAt: number;
  readonly diagnostic?: string;
}

export interface MinecraftBlockReadContext {
  readonly onlineState: MinecraftSnapshotOnlineState;
  readonly capturedAt: number;
  readonly sourceEpoch: number;
  readonly environmentRevision: string;
  readonly worldIdentity: string;
  readonly dimension: string;
}

export interface MinecraftBlockReadInput extends MinecraftBlockReadContext {
  readonly bot: {
    blockAt?(position: MinecraftBlockPosition): unknown;
  } | null;
  readonly positions: readonly MinecraftBlockPosition[];
}

export interface MinecraftBlockReadResult extends MinecraftBlockReadContext {
  readonly facts: readonly MinecraftBlockReadFact[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 512);
  try {
    return String(error).slice(0, 512);
  } catch {
    return "unknown error";
  }
}

function assertPositions(positions: unknown): asserts positions is readonly MinecraftBlockPosition[] {
  if (!Array.isArray(positions) || positions.length < 1) {
    throw new TypeError("readBlocks requires between 1 and 32 positions");
  }
  if (positions.length > MAX_BLOCK_READS) {
    throw new TypeError(`readBlocks accepts at most ${MAX_BLOCK_READS} positions`);
  }
  for (const position of positions) {
    if (
      !isRecord(position) ||
      !Number.isInteger(position.x) ||
      !Number.isInteger(position.y) ||
      !Number.isInteger(position.z)
    ) {
      throw new TypeError("readBlocks positions must be integer block coordinates");
    }
  }
}

function readOne(
  bot: { blockAt?(position: MinecraftBlockPosition): unknown } | null,
  onlineState: MinecraftSnapshotOnlineState,
  position: MinecraftBlockPosition,
  observedAt: number
): MinecraftBlockReadFact {
  const base = {
    position: Object.freeze({ x: position.x, y: position.y, z: position.z }),
    origin: "local_sensor" as const,
    method: "bot.blockAt" as const,
    observedAt,
  };
  if (onlineState !== "online" || bot === null || typeof bot.blockAt !== "function") {
    return Object.freeze({
      ...base,
      status: "unknown" as const,
      block: null,
      stateId: null,
      properties: null,
      diagnostic:
        onlineState === "online"
          ? "the transport does not expose bot.blockAt"
          : `the connection is ${onlineState}`,
    });
  }
  try {
    const block: unknown = bot.blockAt(new Vec3(position.x, position.y, position.z));
    if (block === null || block === undefined) {
      return Object.freeze({
        ...base,
        status: "not_loaded" as const,
        block: null,
        stateId: null,
        properties: null,
      });
    }
    if (!isRecord(block) || typeof block.name !== "string" || block.name.length === 0) {
      return Object.freeze({
        ...base,
        status: "unknown" as const,
        block: null,
        stateId: null,
        properties: null,
        diagnostic: "the block view has no readable name",
      });
    }
    const stateId =
      typeof block.stateId === "number" && Number.isFinite(block.stateId)
        ? block.stateId
        : null;
    let properties: Record<string, unknown> | null = null;
    if (typeof block.getProperties === "function") {
      try {
        const value: unknown = (block.getProperties as () => unknown)();
        properties = isRecord(value) ? { ...value } : null;
      } catch {
        properties = null;
      }
    }
    return Object.freeze({
      ...base,
      status: "observed" as const,
      block: block.name,
      stateId,
      properties: properties === null ? null : Object.freeze(properties),
    });
  } catch (error) {
    return Object.freeze({
      ...base,
      status: "unknown" as const,
      block: null,
      stateId: null,
      properties: null,
      diagnostic: describeError(error),
    });
  }
}

export function readMinecraftBlocks(input: MinecraftBlockReadInput): MinecraftBlockReadResult {
  assertPositions(input.positions);
  return Object.freeze({
    onlineState: input.onlineState,
    capturedAt: input.capturedAt,
    sourceEpoch: input.sourceEpoch,
    environmentRevision: input.environmentRevision,
    worldIdentity: input.worldIdentity,
    dimension: input.dimension,
    facts: Object.freeze(
      input.positions.map((position) =>
        readOne(input.bot, input.onlineState, position, input.capturedAt)
      )
    ),
  });
}
