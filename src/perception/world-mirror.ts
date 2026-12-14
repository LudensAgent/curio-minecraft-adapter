/**
 * Compact world chunk mirror and hierarchical empty-section-skipping DDA
 * engine for off-thread visibility, horizon, and entity LOS perception.
 *
 * Design invariants:
 * - Zero Mineflayer or SQLite runtime dependencies; runs cleanly both in a
 *   `worker_threads` consumer and in unit tests.
 * - Static `stateId -> OpticalClass` table eliminates per-voxel `bot.blockAt`,
 *   property, shape, and biome allocations during ray traversal.
 * - Empty-section skipping ONLY triggers on loaded sections whose blocks are
 *   provably 100% air AND only when `entry > maxAirDistance`, so unloaded
 *   chunks, opaque fluids, and near-field air recording remain strictly
 *   identical to voxel-by-voxel DDA (zero x-ray).
 */

import { partialFlowingLavaHeight } from "./blocks.ts";
import {
  AIR_NAMES,
  OPAQUE_FLUID_SURFACE_NAMES,
  SEE_THROUGH_NAMES,
  UNVERIFIED_EMPTY_SHAPE_NAMES,
  intersectVisibilityShapes,
  planVisibilityDirections,
  startVisibilityVoxel,
  type MinecraftSharedRayCastOutcome,
  type MinecraftSharedVisibilityRayCaster,
  type MinecraftVisibilityAirCandidate,
  type MinecraftVisibilityBounds,
  type MinecraftVisibilityGap,
  type MinecraftVisibilityLimits,
  type MinecraftVisibilityPartialReason,
  type MinecraftVisibilityPose,
  type MinecraftVisibilityRayCastResult,
  type MinecraftVisibilityRayStop,
  type MinecraftVisibilityScope,
  type MinecraftVisibilityShape,
  type MinecraftVisibilityStopDiagnostic,
  type MinecraftVisibilitySurface,
  type MinecraftVisibilityVec3,
} from "./visibility.ts";

export const OPTICAL_CLASS = Object.freeze({
  AIR: 0,
  SEE_THROUGH: 1,
  OPAQUE_FLUID: 2,
  UNVERIFIED: 3,
  UNKNOWN_SHAPE: 4,
  NON_OCCLUDING: 5,
  FULL_CUBE: 6,
  PARTIAL_SHAPES: 7,
} as const);

export type OpticalClassCode =
  (typeof OPTICAL_CLASS)[keyof typeof OPTICAL_CLASS];

export interface SerializedRegistryTable {
  readonly maxStateId: number;
  readonly opticalClass: Uint8Array;
  readonly blockNameIndex: Uint16Array;
  readonly blockNames: readonly string[];
  readonly partialShapes: readonly (readonly [
    number,
    readonly MinecraftVisibilityShape[],
  ])[];
  readonly biomeNames: readonly (string | null)[];
}

export interface CompiledRegistryTable {
  readonly maxStateId: number;
  readonly opticalClass: Uint8Array;
  readonly blockNameIndex: Uint16Array;
  readonly blockNames: readonly string[];
  readonly partialShapes: ReadonlyMap<number, readonly MinecraftVisibilityShape[]>;
  readonly biomeNames: readonly (string | null)[];
}

export type CompactBitContainer =
  | {
      readonly kind: "single";
      readonly value: number;
    }
  | {
      readonly kind: "indirect";
      readonly palette: Int32Array;
      readonly data: Uint32Array;
      readonly bitsPerValue: number;
      readonly valuesPerLong: number;
      readonly valueMask: number;
    }
  | {
      readonly kind: "direct";
      readonly data: Uint32Array;
      readonly bitsPerValue: number;
      readonly valuesPerLong: number;
      readonly valueMask: number;
    }
  | {
      readonly kind: "flat";
      readonly data: Int32Array;
    };

/** `null` represents a loaded 16x16x16 section proven to contain only air. */
export type CompactBlockSection = CompactBitContainer | null;

export interface CompactChunkColumn {
  readonly cx: number;
  readonly cz: number;
  readonly minY: number;
  readonly worldHeight: number;
  readonly sections: CompactBlockSection[];
  readonly biomes: (CompactBitContainer | null)[];
}

const EPSILON = 1e-9;
const UNKNOWN_NAME_INDEX = 0xffff;
const SECTION_VOLUME = 4096;
const BIOME_SECTION_VOLUME = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeBareName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const bare = raw.trim().toLowerCase().replace(/^minecraft:/, "");
  return bare.length > 0 ? bare : null;
}

function parseShapes(raw: unknown): readonly MinecraftVisibilityShape[] | null {
  if (!Array.isArray(raw)) return null;
  const shapes: MinecraftVisibilityShape[] = [];
  for (const item of raw) {
    if (!Array.isArray(item) || item.length !== 6) return null;
    const [a, b, c, d, e, f] = item as unknown[];
    if (
      typeof a !== "number" ||
      typeof b !== "number" ||
      typeof c !== "number" ||
      typeof d !== "number" ||
      typeof e !== "number" ||
      typeof f !== "number" ||
      !Number.isFinite(a) ||
      !Number.isFinite(b) ||
      !Number.isFinite(c) ||
      !Number.isFinite(d) ||
      !Number.isFinite(e) ||
      !Number.isFinite(f)
    ) {
      return null;
    }
    shapes.push([a, b, c, d, e, f]);
  }
  return shapes;
}

function isFullCubeShapes(shapes: readonly MinecraftVisibilityShape[]): boolean {
  if (shapes.length !== 1) return false;
  const s = shapes[0]!;
  return (
    s[0] === 0 &&
    s[1] === 0 &&
    s[2] === 0 &&
    s[3] === 1 &&
    s[4] === 1 &&
    s[5] === 1
  );
}

function resolveBlockShapes(
  blockEnum: Record<string, unknown>,
  stateId: number,
  collisionShapes: Record<string, unknown> | null
): readonly MinecraftVisibilityShape[] | null {
  const minStateId =
    typeof blockEnum.minStateId === "number" && Number.isInteger(blockEnum.minStateId)
      ? blockEnum.minStateId
      : stateId;
  const metadata = stateId - minStateId;

  if (Array.isArray(blockEnum.stateShapes)) {
    const candidate: unknown =
      blockEnum.stateShapes[metadata] !== undefined
        ? blockEnum.stateShapes[metadata]
        : blockEnum.stateShapes[0];
    const parsed = parseShapes(candidate);
    if (parsed !== null) return parsed;
  }
  if (Array.isArray(blockEnum.shapes)) {
    const parsed = parseShapes(blockEnum.shapes);
    if (parsed !== null) return parsed;
  }
  if (collisionShapes !== null) {
    const blocksMap = isRecord(collisionShapes.blocks)
      ? collisionShapes.blocks
      : null;
    const shapesMap = isRecord(collisionShapes.shapes)
      ? collisionShapes.shapes
      : null;
    const name = typeof blockEnum.name === "string" ? blockEnum.name : null;
    if (blocksMap !== null && shapesMap !== null && name !== null) {
      const shapeRef = blocksMap[name];
      let shapeId: unknown = undefined;
      if (Array.isArray(shapeRef)) {
        shapeId = shapeRef[metadata] !== undefined ? shapeRef[metadata] : shapeRef[0];
      } else {
        shapeId = shapeRef;
      }
      if (shapeId !== undefined && shapeId !== null) {
        const parsed = parseShapes(shapesMap[String(shapeId)]);
        if (parsed !== null) return parsed;
      }
    }
  }
  return null;
}

/**
 * Builds the static per-stateId optical classification and biome table once
 * from a Mineflayer/minecraft-data `registry`.
 */
export function buildPerceptionRegistryTable(
  registry: unknown
): SerializedRegistryTable | null {
  if (!isRecord(registry)) return null;
  const rawByState = registry.blocksByStateId;
  if (rawByState === null || rawByState === undefined || typeof rawByState !== "object") {
    return null;
  }

  let maxStateId = -1;
  const entries: Array<readonly [number, Record<string, unknown>]> = [];
  if (Array.isArray(rawByState)) {
    for (let stateId = 0; stateId < rawByState.length; stateId += 1) {
      const candidate: unknown = rawByState[stateId];
      if (!isRecord(candidate)) continue;
      entries.push([stateId, candidate]);
      if (stateId > maxStateId) maxStateId = stateId;
    }
  } else {
    for (const [key, candidate] of Object.entries(
      rawByState as Record<string, unknown>
    )) {
      const stateId = Number(key);
      if (!Number.isInteger(stateId) || stateId < 0 || !isRecord(candidate)) {
        continue;
      }
      entries.push([stateId, candidate]);
      if (stateId > maxStateId) maxStateId = stateId;
    }
  }
  if (maxStateId < 0) return null;

  const collisionShapes = isRecord(registry.blockCollisionShapes)
    ? registry.blockCollisionShapes
    : null;
  const size = maxStateId + 1;
  const opticalClass = new Uint8Array(size);
  opticalClass.fill(OPTICAL_CLASS.UNKNOWN_SHAPE);
  const blockNameIndex = new Uint16Array(size);
  blockNameIndex.fill(UNKNOWN_NAME_INDEX);

  const nameLookup = new Map<string, number>();
  const blockNames: string[] = [];
  const partialShapes: Array<readonly [number, readonly MinecraftVisibilityShape[]]> = [];
  const fluidPropCache = new Map<number, Readonly<Record<string, string>> | null>();

  for (const [stateId, blockEnum] of entries) {
    const name = normalizeBareName(blockEnum.name);
    if (name === null) continue;
    let nameId = nameLookup.get(name);
    if (nameId === undefined) {
      nameId = blockNames.length;
      if (nameId >= UNKNOWN_NAME_INDEX) continue;
      nameLookup.set(name, nameId);
      blockNames.push(name);
    }
    blockNameIndex[stateId] = nameId;

    if (AIR_NAMES.has(name)) {
      opticalClass[stateId] = OPTICAL_CLASS.AIR;
      continue;
    }
    if (SEE_THROUGH_NAMES.has(name)) {
      opticalClass[stateId] = OPTICAL_CLASS.SEE_THROUGH;
      continue;
    }
    if (OPAQUE_FLUID_SURFACE_NAMES.has(name)) {
      const props = resolveRegistryStateProperties(registry, stateId, fluidPropCache);
      const partialHeight = partialFlowingLavaHeight(name, props);
      if (partialHeight !== null) {
        opticalClass[stateId] = OPTICAL_CLASS.PARTIAL_SHAPES;
        partialShapes.push([stateId, [[0, 0, 0, 1, partialHeight, 1]]]);
      } else {
        opticalClass[stateId] = OPTICAL_CLASS.OPAQUE_FLUID;
      }
      continue;
    }
    if (UNVERIFIED_EMPTY_SHAPE_NAMES.has(name)) {
      opticalClass[stateId] = OPTICAL_CLASS.UNVERIFIED;
      continue;
    }
    const shapes = resolveBlockShapes(blockEnum, stateId, collisionShapes);
    if (shapes === null) {
      opticalClass[stateId] = OPTICAL_CLASS.UNKNOWN_SHAPE;
    } else if (shapes.length === 0) {
      opticalClass[stateId] = OPTICAL_CLASS.NON_OCCLUDING;
    } else if (isFullCubeShapes(shapes)) {
      opticalClass[stateId] = OPTICAL_CLASS.FULL_CUBE;
    } else {
      opticalClass[stateId] = OPTICAL_CLASS.PARTIAL_SHAPES;
      partialShapes.push([stateId, shapes]);
    }
  }

  // Biomes table indexed by biome id.
  const biomeNames: (string | null)[] = [];
  const rawBiomes = registry.biomes;
  if (Array.isArray(rawBiomes)) {
    for (let id = 0; id < rawBiomes.length; id += 1) {
      const entry: unknown = rawBiomes[id];
      biomeNames[id] = isRecord(entry) ? normalizeBareName(entry.name) : null;
    }
  } else if (isRecord(rawBiomes)) {
    for (const [key, entry] of Object.entries(rawBiomes)) {
      const id = Number(key);
      if (!Number.isInteger(id) || id < 0) continue;
      biomeNames[id] = isRecord(entry) ? normalizeBareName(entry.name) : null;
    }
  }

  return {
    maxStateId,
    opticalClass,
    blockNameIndex,
    blockNames,
    partialShapes,
    biomeNames,
  };
}

export function compileRegistryTable(
  serialized: SerializedRegistryTable
): CompiledRegistryTable {
  const partialShapes = new Map<number, readonly MinecraftVisibilityShape[]>();
  for (const [stateId, shapes] of serialized.partialShapes) {
    partialShapes.set(stateId, shapes);
  }
  return {
    maxStateId: serialized.maxStateId,
    opticalClass: serialized.opticalClass,
    blockNameIndex: serialized.blockNameIndex,
    blockNames: serialized.blockNames,
    partialShapes,
    biomeNames: serialized.biomeNames,
  };
}

/**
 * Decodes block state properties directly from `registry.blocksByStateId`
 * (identical to `prismarine-block`) and memoizes by `stateId` so hit surface
 * enrichment never allocates `Block` objects.
 */
export function resolveRegistryStateProperties(
  registry: unknown,
  stateId: number,
  cache: Map<number, Readonly<Record<string, string>> | null>
): Readonly<Record<string, string>> | null {
  const cached = cache.get(stateId);
  if (cached !== undefined) return cached;
  if (!isRecord(registry)) {
    cache.set(stateId, null);
    return null;
  }
  const byState = registry.blocksByStateId;
  let blockEnum: unknown = null;
  if (Array.isArray(byState)) {
    blockEnum = byState[stateId];
  } else if (isRecord(byState)) {
    blockEnum = byState[stateId] ?? byState[String(stateId)];
  }
  if (!isRecord(blockEnum)) {
    cache.set(stateId, null);
    return null;
  }
  const states = blockEnum.states;
  if (!Array.isArray(states) || states.length === 0) {
    const empty = Object.freeze({});
    cache.set(stateId, empty);
    return empty;
  }
  const minStateId =
    typeof blockEnum.minStateId === "number" && Number.isInteger(blockEnum.minStateId)
      ? blockEnum.minStateId
      : stateId;
  let data = stateId - minStateId;
  const props: Record<string, string> = {};
  for (let i = states.length - 1; i >= 0; i -= 1) {
    const prop: unknown = states[i];
    if (!isRecord(prop) || typeof prop.name !== "string") continue;
    const numValues =
      typeof prop.num_values === "number" && prop.num_values > 0
        ? prop.num_values
        : 1;
    const valueIndex = ((data % numValues) + numValues) % numValues;
    data = Math.floor(data / numValues);
    if (prop.type === "bool") {
      // Minecraft boolean block states encode index 0 = true, 1 = false.
      props[prop.name] = valueIndex === 0 ? "true" : "false";
    } else if (prop.type === "int") {
      if (Array.isArray(prop.values) && prop.values[valueIndex] !== undefined) {
        props[prop.name] = String(prop.values[valueIndex]);
      } else {
        props[prop.name] = String(valueIndex);
      }
    } else if (Array.isArray(prop.values) && prop.values[valueIndex] !== undefined) {
      props[prop.name] = String(prop.values[valueIndex]);
    } else {
      props[prop.name] = String(valueIndex);
    }
  }
  const frozen = Object.freeze(props);
  cache.set(stateId, frozen);
  return frozen;
}

function readBitArrayValue(
  data: Uint32Array,
  bitsPerValue: number,
  valuesPerLong: number,
  valueMask: number,
  index: number
): number {
  const startLongIndex = Math.floor(index / valuesPerLong);
  const indexInLong = (index - startLongIndex * valuesPerLong) * bitsPerValue;
  if (indexInLong >= 32) {
    const startLong = data[startLongIndex * 2 + 1] ?? 0;
    return (startLong >>> (indexInLong - 32)) & valueMask;
  }
  const startLong = data[startLongIndex * 2] ?? 0;
  let result = startLong >>> indexInLong;
  if (indexInLong + bitsPerValue > 32) {
    const endLong = data[startLongIndex * 2 + 1] ?? 0;
    result |= endLong << (32 - indexInLong);
  }
  return result & valueMask;
}

function readContainerValue(
  container: CompactBitContainer,
  index: number
): number {
  if (container.kind === "single") return container.value;
  if (container.kind === "flat") return container.data[index] ?? 0;
  const raw = readBitArrayValue(
    container.data,
    container.bitsPerValue,
    container.valuesPerLong,
    container.valueMask,
    index
  );
  if (container.kind === "indirect") {
    return container.palette[raw] ?? 0;
  }
  return raw;
}

function isAirStateId(stateId: number, opticalClass: Uint8Array): boolean {
  return (
    stateId >= 0 &&
    stateId < opticalClass.length &&
    opticalClass[stateId] === OPTICAL_CLASS.AIR
  );
}

function extractContainer(
  rawContainer: unknown,
  volume: number,
  transferables: ArrayBuffer[]
): CompactBitContainer | null {
  if (!isRecord(rawContainer)) return null;

  // SingleValueContainer: { value: number } without inner BitArray `data`.
  if (
    typeof rawContainer.value === "number" &&
    Number.isInteger(rawContainer.value) &&
    rawContainer.data === undefined
  ) {
    return { kind: "single", value: rawContainer.value };
  }

  const bitArray = isRecord(rawContainer.data) ? rawContainer.data : null;
  if (
    bitArray !== null &&
    bitArray.data instanceof Uint32Array &&
    typeof bitArray.bitsPerValue === "number" &&
    bitArray.bitsPerValue > 0 &&
    typeof bitArray.valuesPerLong === "number" &&
    bitArray.valuesPerLong > 0 &&
    typeof bitArray.valueMask === "number"
  ) {
    const copiedData = new Uint32Array(bitArray.data.length);
    copiedData.set(bitArray.data);
    transferables.push(copiedData.buffer);

    if (Array.isArray(rawContainer.palette)) {
      const palette = Int32Array.from(
        rawContainer.palette.map((v) =>
          typeof v === "number" && Number.isInteger(v) ? v : 0
        )
      );
      transferables.push(palette.buffer);
      return {
        kind: "indirect",
        palette,
        data: copiedData,
        bitsPerValue: bitArray.bitsPerValue,
        valuesPerLong: bitArray.valuesPerLong,
        valueMask: bitArray.valueMask,
      };
    }

    return {
      kind: "direct",
      data: copiedData,
      bitsPerValue: bitArray.bitsPerValue,
      valuesPerLong: bitArray.valuesPerLong,
      valueMask: bitArray.valueMask,
    };
  }

  // Fallback for custom containers exposing `.get(index)`.
  if (typeof rawContainer.get === "function") {
    const flat = new Int32Array(volume);
    const getter = rawContainer.get as (index: number) => unknown;
    for (let i = 0; i < volume; i += 1) {
      const value = getter.call(rawContainer, i);
      flat[i] = typeof value === "number" && Number.isInteger(value) ? value : 0;
    }
    transferables.push(flat.buffer);
    return { kind: "flat", data: flat };
  }

  return null;
}

/**
 * Extracts a compact, zero-copy-transferable column snapshot from a
 * `prismarine-chunk` 1.18+ `ChunkColumn`. Pure-air sections collapse to `null`
 * (0 bytes) so the Worker can both minimize RAM and empty-skip entire 16x16x16
 * air cubes during DDA.
 */
export function extractCompactChunkColumn(
  rawColumn: unknown,
  cx: number,
  cz: number,
  opticalClass: Uint8Array
): {
  readonly column: CompactChunkColumn;
  readonly transferables: ArrayBuffer[];
} | null {
  if (!isRecord(rawColumn)) return null;
  const rawSections = rawColumn.sections;
  if (!Array.isArray(rawSections) || rawSections.length === 0) return null;

  const minY =
    typeof rawColumn.minY === "number" && Number.isInteger(rawColumn.minY)
      ? rawColumn.minY
      : -64;
  const worldHeight =
    typeof rawColumn.worldHeight === "number" &&
    Number.isInteger(rawColumn.worldHeight) &&
    rawColumn.worldHeight > 0
      ? rawColumn.worldHeight
      : rawSections.length * 16;

  const transferables: ArrayBuffer[] = [];
  const sections: CompactBlockSection[] = new Array(rawSections.length);

  for (let i = 0; i < rawSections.length; i += 1) {
    const rawSec: unknown = rawSections[i];
    if (rawSec === null || rawSec === undefined) {
      sections[i] = null;
      continue;
    }
    if (!isRecord(rawSec)) {
      // Fail closed: an unrecognized non-null section must never be treated as proven air.
      return null;
    }
    // `solidBlockCount === 0` in prismarine-chunk means every entry has stateId === 0.
    if (rawSec.solidBlockCount === 0 && isAirStateId(0, opticalClass)) {
      sections[i] = null;
      continue;
    }
    const inner = rawSec.data;
    if (
      isRecord(inner) &&
      typeof inner.value === "number" &&
      inner.data === undefined &&
      isAirStateId(inner.value, opticalClass)
    ) {
      sections[i] = null;
      continue;
    }
    if (
      isRecord(inner) &&
      Array.isArray(inner.palette) &&
      inner.palette.length > 0 &&
      inner.palette.every(
        (v) => typeof v === "number" && isAirStateId(v, opticalClass)
      )
    ) {
      sections[i] = null;
      continue;
    }
    const extracted = extractContainer(inner, SECTION_VOLUME, transferables);
    if (extracted === null) {
      // Fail closed: never collapse an unparseable container to proven air (prevents x-ray).
      return null;
    }
    if (
      extracted.kind === "single" &&
      isAirStateId(extracted.value, opticalClass)
    ) {
      sections[i] = null;
      continue;
    }
    sections[i] = extracted;
  }

  const rawBiomes = Array.isArray(rawColumn.biomes) ? rawColumn.biomes : [];
  const biomes: (CompactBitContainer | null)[] = new Array(rawSections.length);
  for (let i = 0; i < rawSections.length; i += 1) {
    const rawBio: unknown = rawBiomes[i];
    if (!isRecord(rawBio)) {
      biomes[i] = null;
      continue;
    }
    biomes[i] = extractContainer(
      rawBio.data,
      BIOME_SECTION_VOLUME,
      transferables
    );
  }

  return {
    column: { cx, cz, minY, worldHeight, sections, biomes },
    transferables,
  };
}

function chunkKey(cx: number, cz: number): string {
  return `${cx},${cz}`;
}

/**
 * In-memory compact chunk mirror owned by the Perception Worker (or directly
 * instantiated in tests).
 */
export class CompactWorldMirror {
  private readonly columns = new Map<string, CompactChunkColumn>();
  private registry: CompiledRegistryTable | null = null;

  setRegistry(serialized: SerializedRegistryTable): void {
    this.registry = compileRegistryTable(serialized);
  }

  getRegistry(): CompiledRegistryTable | null {
    return this.registry;
  }

  setColumn(column: CompactChunkColumn): void {
    this.columns.set(chunkKey(column.cx, column.cz), column);
  }

  deleteColumn(cx: number, cz: number): void {
    this.columns.delete(chunkKey(cx, cz));
  }

  clear(): void {
    this.columns.clear();
  }

  columnCount(): number {
    return this.columns.size;
  }

  updateBlock(x: number, y: number, z: number, stateId: number): void {
    const cx = x >> 4;
    const cz = z >> 4;
    const column = this.columns.get(chunkKey(cx, cz));
    if (column === undefined) return;
    const sectionIndex = (y - column.minY) >> 4;
    if (sectionIndex < 0 || sectionIndex >= column.sections.length) return;
    const lx = x & 15;
    const ly = (y - column.minY) & 15;
    const lz = z & 15;
    const cellIndex = (ly << 8) | (lz << 4) | lx;

    const current = column.sections[sectionIndex];
    if (current === null || current === undefined) {
      if (
        this.registry !== null &&
        isAirStateId(stateId, this.registry.opticalClass)
      ) {
        return;
      }
      const flat = new Int32Array(SECTION_VOLUME);
      flat[cellIndex] = stateId;
      column.sections[sectionIndex] = { kind: "flat", data: flat };
      return;
    }
    if (current.kind === "flat") {
      current.data[cellIndex] = stateId;
      return;
    }
    if (current.kind === "single") {
      if (current.value === stateId) return;
      const flat = new Int32Array(SECTION_VOLUME);
      flat.fill(current.value);
      flat[cellIndex] = stateId;
      column.sections[sectionIndex] = { kind: "flat", data: flat };
      return;
    }
    // Promote indirect/direct section to flat Int32Array on first live mutation.
    const flat = new Int32Array(SECTION_VOLUME);
    for (let i = 0; i < SECTION_VOLUME; i += 1) {
      flat[i] = readContainerValue(current, i);
    }
    flat[cellIndex] = stateId;
    column.sections[sectionIndex] = { kind: "flat", data: flat };
  }

  /**
   * Returns `true` ONLY when the chunk column is loaded AND the 16x16x16
   * section is proven 100% air (`null`). Unloaded chunks always return `false`
   * so empty-section skipping never x-rays through unloaded space.
   */
  isLoadedSectionAllAir(cx: number, cz: number, sy: number): boolean {
    const column = this.columns.get(chunkKey(cx, cz));
    if (column === undefined) return false;
    const sectionIndex = sy - (column.minY >> 4);
    if (sectionIndex < 0 || sectionIndex >= column.sections.length) return false;
    return column.sections[sectionIndex] === null;
  }

  /** Returns `stateId >= 0`, or `-1` when the chunk column is not loaded. */
  getStateId(x: number, y: number, z: number): number {
    const cx = x >> 4;
    const cz = z >> 4;
    const column = this.columns.get(chunkKey(cx, cz));
    if (column === undefined) return -1;
    const sectionIndex = (y - column.minY) >> 4;
    if (sectionIndex < 0 || sectionIndex >= column.sections.length) return 0;
    const section = column.sections[sectionIndex];
    if (section === null || section === undefined) return 0;
    const lx = x & 15;
    const ly = (y - column.minY) & 15;
    const lz = z & 15;
    return readContainerValue(section, (ly << 8) | (lz << 4) | lx);
  }

  /** Returns `biomeId >= 0`, or `-1` if unavailable. */
  getBiomeId(x: number, y: number, z: number): number {
    const cx = x >> 4;
    const cz = z >> 4;
    const column = this.columns.get(chunkKey(cx, cz));
    if (column === undefined) return -1;
    const sectionIndex = (y - column.minY) >> 4;
    if (sectionIndex < 0 || sectionIndex >= column.biomes.length) return -1;
    const biomeSection = column.biomes[sectionIndex];
    if (biomeSection === null || biomeSection === undefined) return -1;
    const bx = (x & 15) >> 2;
    const by = ((y - column.minY) & 15) >> 2;
    const bz = (z & 15) >> 2;
    return readContainerValue(biomeSection, (by << 4) | (bz << 2) | bx);
  }
}

export interface MirrorRayOutcome {
  readonly stop: MinecraftVisibilityRayStop;
  readonly exhausted: boolean;
  readonly surface: MinecraftVisibilitySurface | null;
  readonly air: readonly MinecraftVisibilityAirCandidate[];
  readonly gap: MinecraftVisibilityGap | null;
  readonly diagnostics: readonly MinecraftVisibilityStopDiagnostic[];
  readonly reachedDistance: number;
  readonly sectionSkips: number;
}

interface MirrorStepCounter {
  total: number;
  blockReads: number;
  sectionSkips: number;
}

function buildMirrorSurface(
  mirror: CompactWorldMirror,
  registry: CompiledRegistryTable,
  vx: number,
  vy: number,
  vz: number,
  stateId: number,
  distance: number,
  observedAt: number
): MinecraftVisibilitySurface {
  const nameIdx = registry.blockNameIndex[stateId] ?? UNKNOWN_NAME_INDEX;
  const name =
    nameIdx !== UNKNOWN_NAME_INDEX
      ? (registry.blockNames[nameIdx] ?? "unknown")
      : "unknown";
  const biomeId = mirror.getBiomeId(vx, vy, vz);
  const biome =
    biomeId >= 0 && biomeId < registry.biomeNames.length
      ? (registry.biomeNames[biomeId] ?? null)
      : null;
  return {
    position: { x: vx, y: vy, z: vz },
    name,
    stateId,
    // Hydrated lazily from the registry stateId cache on the main thread when
    // ingesting into spatial memory (only for the ~100-400 hit surfaces).
    properties: null,
    stateComplete: false,
    ...(biome === null ? {} : { biome }),
    observedAt,
    distance,
  };
}

/**
 * Zero-allocation hierarchical DDA ray traversal on `CompactWorldMirror`.
 *
 * When `entry > maxAirDistance` and the current 16x16x16 section is loaded and
 * proven 100% air, the ray jumps straight to the section exit boundary in one
 * DDA step while keeping `(vx, vy, vz)` and `(tMaxX, tMaxY, tMaxZ)` locked to
 * the exact voxel lattice.
 */
export function traceMirrorRay(
  mirror: CompactWorldMirror,
  registry: CompiledRegistryTable,
  origin: MinecraftVisibilityVec3,
  direction: MinecraftVisibilityVec3,
  bounds: MinecraftVisibilityBounds,
  maxDistance: number,
  maxAirDistance: number,
  maxDdaSteps: number,
  observedAt: number,
  recordAir: boolean,
  steps: MirrorStepCounter
): MirrorRayOutcome {
  const air: MinecraftVisibilityAirCandidate[] = [];
  const diagnostics: MinecraftVisibilityStopDiagnostic[] = [];
  const empty = (
    stop: MinecraftVisibilityRayStop,
    reachedDistance: number,
    skips: number
  ): MirrorRayOutcome => ({
    stop,
    exhausted: false,
    surface: null,
    air,
    gap: null,
    diagnostics,
    reachedDistance,
    sectionSkips: skips,
  });

  const start = startVisibilityVoxel(origin, direction);
  let vx = start.x;
  let vy = start.y;
  let vz = start.z;

  const stepX = direction.x > 0 ? 1 : direction.x < 0 ? -1 : 0;
  const stepY = direction.y > 0 ? 1 : direction.y < 0 ? -1 : 0;
  const stepZ = direction.z > 0 ? 1 : direction.z < 0 ? -1 : 0;

  const tDeltaX = stepX === 0 ? Infinity : Math.abs(1 / direction.x);
  const tDeltaY = stepY === 0 ? Infinity : Math.abs(1 / direction.y);
  const tDeltaZ = stepZ === 0 ? Infinity : Math.abs(1 / direction.z);

  let tMaxX =
    stepX === 0
      ? Infinity
      : stepX > 0
        ? (vx + 1 - origin.x) / direction.x
        : (vx - origin.x) / direction.x;
  let tMaxY =
    stepY === 0
      ? Infinity
      : stepY > 0
        ? (vy + 1 - origin.y) / direction.y
        : (vy - origin.y) / direction.y;
  let tMaxZ =
    stepZ === 0
      ? Infinity
      : stepZ > 0
        ? (vz + 1 - origin.z) / direction.z
        : (vz - origin.z) / direction.z;

  let entry = 0;
  let sectionSkips = 0;
  const minY = bounds.minY;
  const maxY = bounds.minY + bounds.height;
  const opticalClass = registry.opticalClass;
  const maxStateId = registry.maxStateId;

  for (;;) {
    if (steps.total >= maxDdaSteps) {
      return {
        stop: "step_budget",
        exhausted: true,
        surface: null,
        air,
        gap: null,
        diagnostics,
        reachedDistance: entry,
        sectionSkips,
      };
    }
    if (vy < minY || vy >= maxY) {
      return empty("out_of_bounds", entry, sectionSkips);
    }
    steps.total += 1;

    // Hierarchical empty-section skip: safe ONLY when beyond air recording
    // distance AND the 16x16x16 section is loaded & proven 100% air.
    const canSkipSection = !recordAir || entry > maxAirDistance;
    if (canSkipSection) {
      const sx = vx >> 4;
      const sy = vy >> 4;
      const sz = vz >> 4;
      if (mirror.isLoadedSectionAllAir(sx, sz, sy)) {
        const remX = stepX > 0 ? (sx << 4) + 15 - vx : stepX < 0 ? vx - (sx << 4) : 0;
        const remY = stepY > 0 ? (sy << 4) + 15 - vy : stepY < 0 ? vy - (sy << 4) : 0;
        const remZ = stepZ > 0 ? (sz << 4) + 15 - vz : stepZ < 0 ? vz - (sz << 4) : 0;

        const tExitX = stepX === 0 ? Infinity : tMaxX + remX * tDeltaX;
        const tExitY = stepY === 0 ? Infinity : tMaxY + remY * tDeltaY;
        const tExitZ = stepZ === 0 ? Infinity : tMaxZ + remZ * tDeltaZ;
        const tSkip = Math.min(tExitX, tExitY, tExitZ);

        sectionSkips += 1;
        steps.sectionSkips += 1;

        if (tSkip > maxDistance) {
          return empty("range", maxDistance, sectionSkips);
        }

        if (stepX !== 0) {
          if (Math.abs(tExitX - tSkip) <= EPSILON) {
            const count = remX + 1;
            vx += stepX * count;
            tMaxX += count * tDeltaX;
          } else if (tSkip >= tMaxX - EPSILON) {
            const count = Math.min(
              remX,
              Math.floor((tSkip - tMaxX + EPSILON) / tDeltaX) + 1
            );
            if (count > 0) {
              vx += stepX * count;
              tMaxX += count * tDeltaX;
            }
          }
        }
        if (stepY !== 0) {
          if (Math.abs(tExitY - tSkip) <= EPSILON) {
            const count = remY + 1;
            vy += stepY * count;
            tMaxY += count * tDeltaY;
          } else if (tSkip >= tMaxY - EPSILON) {
            const count = Math.min(
              remY,
              Math.floor((tSkip - tMaxY + EPSILON) / tDeltaY) + 1
            );
            if (count > 0) {
              vy += stepY * count;
              tMaxY += count * tDeltaY;
            }
          }
        }
        if (stepZ !== 0) {
          if (Math.abs(tExitZ - tSkip) <= EPSILON) {
            const count = remZ + 1;
            vz += stepZ * count;
            tMaxZ += count * tDeltaZ;
          } else if (tSkip >= tMaxZ - EPSILON) {
            const count = Math.min(
              remZ,
              Math.floor((tSkip - tMaxZ + EPSILON) / tDeltaZ) + 1
            );
            if (count > 0) {
              vz += stepZ * count;
              tMaxZ += count * tDeltaZ;
            }
          }
        }
        entry = tSkip;
        continue;
      }
    }

    steps.blockReads += 1;
    const stateId = mirror.getStateId(vx, vy, vz);
    const next = Math.min(tMaxX, tMaxY, tMaxZ);

    if (stateId < 0) {
      return {
        stop: "unloaded",
        exhausted: false,
        surface: null,
        air,
        gap: {
          position: { x: vx, y: vy, z: vz },
          reason: "unloaded",
        },
        diagnostics,
        reachedDistance: entry,
        sectionSkips,
      };
    }

    const kind =
      stateId <= maxStateId
        ? (opticalClass[stateId] ?? OPTICAL_CLASS.UNKNOWN_SHAPE)
        : OPTICAL_CLASS.UNKNOWN_SHAPE;

    if (kind === OPTICAL_CLASS.AIR) {
      if (recordAir && entry <= maxAirDistance) {
        air.push({ position: { x: vx, y: vy, z: vz }, observedAt });
      }
    } else if (
      kind === OPTICAL_CLASS.SEE_THROUGH ||
      kind === OPTICAL_CLASS.NON_OCCLUDING
    ) {
      // Approved see-through or empty-shape non-occluding block: continue.
    } else if (
      kind === OPTICAL_CLASS.FULL_CUBE ||
      kind === OPTICAL_CLASS.OPAQUE_FLUID
    ) {
      return {
        stop: "surface",
        exhausted: false,
        air,
        gap: null,
        diagnostics,
        surface: buildMirrorSurface(
          mirror,
          registry,
          vx,
          vy,
          vz,
          stateId,
          entry,
          observedAt
        ),
        reachedDistance: entry,
        sectionSkips,
      };
    } else if (kind === OPTICAL_CLASS.PARTIAL_SHAPES) {
      const nameIdx = registry.blockNameIndex[stateId] ?? UNKNOWN_NAME_INDEX;
      const blockName =
        nameIdx < registry.blockNames.length ? registry.blockNames[nameIdx] : null;
      if (
        (blockName === "lava" || blockName === "flowing_lava") &&
        vy + 1 < maxY
      ) {
        // Horizontal flowing lava capped by lava or an unloaded cell above
        // fills the full voxel height (fail-closed zero x-ray).
        const aboveStateId = mirror.getStateId(vx, vy + 1, vz);
        const aboveNameIdx =
          aboveStateId >= 0 && aboveStateId <= maxStateId
            ? (registry.blockNameIndex[aboveStateId] ?? UNKNOWN_NAME_INDEX)
            : UNKNOWN_NAME_INDEX;
        const aboveName =
          aboveNameIdx < registry.blockNames.length
            ? registry.blockNames[aboveNameIdx]
            : null;
        if (
          aboveStateId < 0 ||
          aboveName === "lava" ||
          aboveName === "flowing_lava"
        ) {
          return {
            stop: "surface",
            exhausted: false,
            air,
            gap: null,
            diagnostics,
            surface: buildMirrorSurface(
              mirror,
              registry,
              vx,
              vy,
              vz,
              stateId,
              entry,
              observedAt
            ),
            reachedDistance: entry,
            sectionSkips,
          };
        }
      }
      const shapes = registry.partialShapes.get(stateId);
      if (shapes !== undefined && shapes.length > 0) {
        const exit = Math.min(next, maxDistance);
        const hit = intersectVisibilityShapes(
          origin,
          direction,
          { x: vx, y: vy, z: vz },
          shapes,
          entry,
          exit
        );
        if (hit !== null) {
          return {
            stop: "surface",
            exhausted: false,
            air,
            gap: null,
            diagnostics,
            surface: buildMirrorSurface(
              mirror,
              registry,
              vx,
              vy,
              vz,
              stateId,
              hit,
              observedAt
            ),
            reachedDistance: hit,
            sectionSkips,
          };
        }
      }
    } else if (kind === OPTICAL_CLASS.UNVERIFIED) {
      const nameIdx = registry.blockNameIndex[stateId] ?? UNKNOWN_NAME_INDEX;
      const name =
        nameIdx !== UNKNOWN_NAME_INDEX
          ? (registry.blockNames[nameIdx] ?? "unknown")
          : "unknown";
      diagnostics.push({
        position: { x: vx, y: vy, z: vz },
        reason: "unsupported_material",
        detail: name,
      });
      return empty("unsupported_material", entry, sectionSkips);
    } else {
      const nameIdx = registry.blockNameIndex[stateId] ?? UNKNOWN_NAME_INDEX;
      const name =
        nameIdx !== UNKNOWN_NAME_INDEX
          ? (registry.blockNames[nameIdx] ?? "unknown")
          : "unknown";
      diagnostics.push({
        position: { x: vx, y: vy, z: vz },
        reason: "unknown_shape",
        detail: `no collision shape model for ${name}`,
      });
      return empty("unknown_shape", entry, sectionSkips);
    }

    if (next > maxDistance) {
      return empty("range", maxDistance, sectionSkips);
    }
    if (Math.abs(tMaxX - next) <= EPSILON) {
      vx += stepX;
      tMaxX += tDeltaX;
    }
    if (Math.abs(tMaxY - next) <= EPSILON) {
      vy += stepY;
      tMaxY += tDeltaY;
    }
    if (Math.abs(tMaxZ - next) <= EPSILON) {
      vz += stepZ;
      tMaxZ += tDeltaZ;
    }
    entry = next;
  }
}

/**
 * Creates a `MinecraftSharedVisibilityRayCaster` backed by `CompactWorldMirror`
 * so `scanMinecraftHorizon` runs verbatim inside the Perception Worker with
 * empty-section skipping and zero object allocations on air.
 */
export function createMirrorVisibilityRayCaster(input: {
  readonly mirror: CompactWorldMirror;
  readonly registry: CompiledRegistryTable;
  readonly bounds: MinecraftVisibilityBounds;
  readonly maxDistance: number;
  readonly maxDdaSteps: number;
  readonly observedAt: number;
}): MinecraftSharedVisibilityRayCaster {
  const steps: MirrorStepCounter = { total: 0, blockReads: 0, sectionSkips: 0 };
  return {
    cast(
      origin: MinecraftVisibilityVec3,
      direction: MinecraftVisibilityVec3
    ): MinecraftSharedRayCastOutcome {
      const outcome = traceMirrorRay(
        input.mirror,
        input.registry,
        origin,
        direction,
        input.bounds,
        input.maxDistance,
        0,
        input.maxDdaSteps,
        input.observedAt,
        false,
        steps
      );
      return {
        stop: outcome.stop,
        exhausted: outcome.exhausted,
        surface: outcome.surface,
        gap: outcome.gap,
        reachedDistance: outcome.reachedDistance,
      };
    },
    readStats() {
      return {
        ddaSteps: steps.total,
        blockReads: steps.blockReads,
        cacheHits: steps.sectionSkips,
      };
    },
  };
}

/** Single-ray LOS cast on `CompactWorldMirror` (for `scanMinecraftEntities`). */
export function castMirrorVisibilityRay(input: {
  readonly mirror: CompactWorldMirror;
  readonly registry: CompiledRegistryTable;
  readonly pose: MinecraftVisibilityPose;
  readonly bounds: MinecraftVisibilityBounds;
  readonly direction: MinecraftVisibilityVec3;
  readonly maxDistance: number;
  readonly maxSteps: number;
  readonly observedAt: number;
}): MinecraftVisibilityRayCastResult {
  const length = Math.hypot(
    input.direction.x,
    input.direction.y,
    input.direction.z
  );
  if (!Number.isFinite(length) || length === 0) {
    return {
      status: "unknown",
      distance: null,
      ddaSteps: 0,
      blockReads: 0,
      surface: null,
    };
  }
  const direction = {
    x: input.direction.x / length,
    y: input.direction.y / length,
    z: input.direction.z / length,
  };
  const steps: MirrorStepCounter = { total: 0, blockReads: 0, sectionSkips: 0 };
  const outcome = traceMirrorRay(
    input.mirror,
    input.registry,
    input.pose.eye,
    direction,
    input.bounds,
    input.maxDistance,
    0,
    input.maxSteps,
    input.observedAt,
    false,
    steps
  );
  if (outcome.exhausted) {
    return {
      status: "budget",
      distance: null,
      ddaSteps: steps.total,
      blockReads: steps.blockReads,
      surface: null,
    };
  }
  if (outcome.stop === "range") {
    return {
      status: "clear",
      distance: input.maxDistance,
      ddaSteps: steps.total,
      blockReads: steps.blockReads,
      surface: null,
    };
  }
  if (outcome.stop === "surface") {
    return {
      status: "blocked",
      distance: outcome.surface?.distance ?? null,
      ddaSteps: steps.total,
      blockReads: steps.blockReads,
      surface: outcome.surface,
    };
  }
  if (outcome.stop === "out_of_bounds") {
    return {
      status: "out_of_bounds",
      distance: null,
      ddaSteps: steps.total,
      blockReads: steps.blockReads,
      surface: null,
    };
  }
  return {
    status: "unknown",
    distance: null,
    ddaSteps: steps.total,
    blockReads: steps.blockReads,
    surface: null,
  };
}

function posKey(pos: MinecraftVisibilityVec3): string {
  return `${pos.x},${pos.y},${pos.z}`;
}

/**
 * Full Layer 1 perspective visibility scan running on `CompactWorldMirror`
 * inside the Perception Worker thread.
 */
export function scanMirrorVisibility(input: {
  readonly mirror: CompactWorldMirror;
  readonly registry: CompiledRegistryTable;
  readonly pose: MinecraftVisibilityPose;
  readonly bounds: MinecraftVisibilityBounds;
  readonly scope: MinecraftVisibilityScope;
  readonly config: MinecraftVisibilityLimits;
  readonly observedAt: number;
  readonly now: () => number;
}): {
  readonly scope: MinecraftVisibilityScope;
  readonly pose: MinecraftVisibilityPose;
  readonly config: MinecraftVisibilityLimits;
  readonly status: "complete" | "partial";
  readonly discardReason: null;
  readonly partialReason: MinecraftVisibilityPartialReason | null;
  readonly plannedRays: number;
  readonly completedRays: number;
  readonly ddaSteps: number;
  readonly blockReads: number;
  readonly cacheHits: number;
  readonly surfaces: readonly MinecraftVisibilitySurface[];
  readonly air: readonly MinecraftVisibilityAirCandidate[];
  readonly gaps: readonly MinecraftVisibilityGap[];
  readonly diagnostics: readonly MinecraftVisibilityStopDiagnostic[];
  readonly airOverflow: number;
  readonly gapOverflow: number;
  readonly diagnosticOverflow: number;
  readonly rayStops: Readonly<Record<MinecraftVisibilityRayStop, number>>;
  readonly slices: number;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly elapsedMs: number;
} {
  const startedAt = input.now();
  const config = input.config;
  const maxAirDistance = config.maxAirDistance ?? config.maxDistance;
  const directions = planVisibilityDirections(input.pose, config);
  const plannedRays = directions.length;

  const surfaces = new Map<
    string,
    MinecraftVisibilitySurface & { readonly order: number }
  >();
  const air = new Map<string, MinecraftVisibilityAirCandidate>();
  const gaps = new Map<string, MinecraftVisibilityGap>();
  const diagnostics = new Map<string, MinecraftVisibilityStopDiagnostic>();
  const steps: MirrorStepCounter = { total: 0, blockReads: 0, sectionSkips: 0 };
  const rayStops: Record<MinecraftVisibilityRayStop, number> = {
    surface: 0,
    range: 0,
    out_of_bounds: 0,
    unloaded: 0,
    unknown: 0,
    unsupported_material: 0,
    unknown_shape: 0,
    step_budget: 0,
  };
  let airOverflow = 0;
  let gapOverflow = 0;
  let diagnosticOverflow = 0;
  let completedRays = 0;
  let partialReason: MinecraftVisibilityPartialReason | null = null;

  for (let index = 0; index < directions.length; index += 1) {
    if ((index & 31) === 0 && input.now() - startedAt >= config.softDeadlineMs) {
      partialReason = "soft_deadline";
      break;
    }
    if (surfaces.size >= config.maxSurfaceEvidence) {
      partialReason = "surface_budget";
      break;
    }

    const outcome = traceMirrorRay(
      input.mirror,
      input.registry,
      input.pose.eye,
      directions[index]!,
      input.bounds,
      config.maxDistance,
      maxAirDistance,
      config.maxDdaSteps,
      input.observedAt,
      config.maxAirCandidates > 0 && maxAirDistance > 0,
      steps
    );
    if (outcome.exhausted) {
      rayStops.step_budget += 1;
      partialReason = "step_budget";
      break;
    }
    rayStops[outcome.stop] += 1;
    completedRays += 1;

    if (outcome.surface !== null) {
      const key = posKey(outcome.surface.position);
      const existing = surfaces.get(key);
      if (
        existing === undefined ||
        outcome.surface.distance < existing.distance
      ) {
        surfaces.set(key, { ...outcome.surface, order: index });
      }
    }
    for (const candidate of outcome.air) {
      const key = posKey(candidate.position);
      if (air.has(key)) continue;
      if (air.size >= config.maxAirCandidates) {
        airOverflow += 1;
        continue;
      }
      air.set(key, candidate);
    }
    if (outcome.gap !== null) {
      const key = posKey(outcome.gap.position);
      if (!gaps.has(key)) {
        if (gaps.size >= config.maxGaps) {
          gapOverflow += 1;
        } else {
          gaps.set(key, outcome.gap);
        }
      }
    }
    for (const diagnostic of outcome.diagnostics) {
      const key = `${diagnostic.reason}:${posKey(diagnostic.position)}`;
      if (diagnostics.has(key)) continue;
      if (diagnostics.size >= config.maxDiagnostics) {
        diagnosticOverflow += 1;
        continue;
      }
      diagnostics.set(key, diagnostic);
    }
  }

  const finishedAt = input.now();
  const surfaceList = [...surfaces.values()]
    .sort((left, right) => left.order - right.order)
    .map(({ order: _order, ...surface }) => surface);

  return {
    scope: input.scope,
    pose: input.pose,
    config,
    status: partialReason !== null ? "partial" : "complete",
    discardReason: null,
    partialReason,
    plannedRays,
    completedRays,
    ddaSteps: steps.total,
    blockReads: steps.blockReads,
    cacheHits: steps.sectionSkips,
    surfaces: surfaceList,
    air: [...air.values()],
    gaps: [...gaps.values()],
    diagnostics: [...diagnostics.values()],
    airOverflow,
    gapOverflow,
    diagnosticOverflow,
    rayStops,
    slices: 1,
    startedAt,
    finishedAt,
    elapsedMs: finishedAt - startedAt,
  };
}
