/**
 * Minecraft Java 1.20.1 compact schematic codec (`minecraft.palette-rle.v1`).
 *
 * Inspired by Litematica / Create Schematic formats: stores an explicit block
 * state palette (`minecraft:<id>` + optional block-state `properties` such as
 * `facing`, `half`, `axis`, `waterlogged`) and per-Y-layer run-length encoded
 * index streams. Compresses large builds (e.g. 16x16x16 = 4,096 cells or up to
 * 16,384 cells) into a few kilobytes while remaining human-inspectable JSON and
 * lossless across encode/decode round-trips.
 */

export interface SpatialCellCoord {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface SpatialBlueprintCell extends SpatialCellCoord {
  readonly expect: string;
  readonly properties?: Readonly<Record<string, string | number | boolean>>;
  readonly role?: "subgrade";
}

export interface SpatialBlueprintBounds {
  readonly min: SpatialCellCoord;
  readonly max: SpatialCellCoord;
}

export interface CanonicalSpatialBlueprint {
  readonly blueprintId: string;
  readonly title: string;
  readonly bounds: SpatialBlueprintBounds;
  readonly cells: readonly SpatialBlueprintCell[];
}

export interface BlueprintFormatCodec {
  readonly formatId: string;
  readonly fileExtension: string;
  readonly encode: (blueprint: CanonicalSpatialBlueprint) => Uint8Array;
  readonly decode: (bytes: Uint8Array) => CanonicalSpatialBlueprint;
}

interface MinecraftPaletteEntry {
  readonly name: string;
  readonly properties?: Readonly<Record<string, string | number | boolean>>;
  readonly role?: "subgrade";
}

interface MinecraftLayerRle {
  readonly y: number;
  readonly runs: readonly (readonly [number, number])[];
}

interface MinecraftPaletteRleSchematic {
  readonly schemaVersion: 1;
  readonly format: "minecraft.palette-rle.v1";
  readonly blueprintId: string;
  readonly title: string;
  readonly origin: readonly [number, number, number];
  readonly size: readonly [number, number, number];
  readonly palette: readonly MinecraftPaletteEntry[];
  readonly layers: readonly MinecraftLayerRle[];
}

const UNSPECIFIED_NAME = "ludens:unspecified";
const AIR_NAME = "minecraft:air";

function toMinecraftBlockName(expect: string): string {
  if (expect === "empty") return AIR_NAME;
  return expect.includes(":") ? expect : `minecraft:${expect}`;
}

function fromMinecraftBlockName(name: string): string {
  if (name === AIR_NAME || name === "air" || name === "empty") return "empty";
  return name.startsWith("minecraft:") ? name.slice("minecraft:".length) : name;
}

function paletteKeyOf(
  name: string,
  properties: NonNullable<MinecraftPaletteEntry["properties"]> = {},
  role?: MinecraftPaletteEntry["role"],
): string {
  const entries = Object.keys(properties).sort().map((key) => [key, properties[key]]);
  return JSON.stringify([name, entries, role]);
}

function validatePaletteRole(name: string, role: unknown): void {
  if (role === undefined) return;
  if (role !== "subgrade" || name === UNSPECIFIED_NAME || fromMinecraftBlockName(name) === "empty") {
    throw new Error(`invalid schematic role for ${name}. Expected "subgrade" on a non-empty block.`);
  }
}

export const MINECRAFT_BLUEPRINT_CODEC: BlueprintFormatCodec = Object.freeze({
  formatId: "minecraft.palette-rle.v1",
  fileExtension: "mcschem.json",
  encode(blueprint: CanonicalSpatialBlueprint): Uint8Array {
    const { min, max } = blueprint.bounds;
    const sizeX = max.x - min.x + 1;
    const sizeY = max.y - min.y + 1;
    const sizeZ = max.z - min.z + 1;

    const palette: MinecraftPaletteEntry[] = [{ name: UNSPECIFIED_NAME }];
    const paletteIndex = new Map<string, number>([[paletteKeyOf(UNSPECIFIED_NAME), 0]]);
    const getPaletteIndex = (cell: SpatialBlueprintCell): number => {
      const name = toMinecraftBlockName(cell.expect);
      validatePaletteRole(name, cell.role);
      const key = paletteKeyOf(name, cell.properties, cell.role);
      const existing = paletteIndex.get(key);
      if (existing !== undefined) return existing;
      const idx = palette.length;
      palette.push({
        name,
        ...(cell.properties === undefined || Object.keys(cell.properties).length === 0
          ? {}
          : { properties: cell.properties }),
        ...(cell.role === "subgrade" ? { role: cell.role } : {}),
      });
      paletteIndex.set(key, idx);
      return idx;
    };

    const byLayer = new Map<number, Map<number, number>>();
    for (const cell of blueprint.cells) {
      const lx = cell.x - min.x;
      const ly = cell.y - min.y;
      const lz = cell.z - min.z;
      if (lx < 0 || lx >= sizeX || ly < 0 || ly >= sizeY || lz < 0 || lz >= sizeZ) {
        throw new Error(
          `cell (${cell.x},${cell.y},${cell.z}) is outside schematic bounds`
        );
      }
      let layerCells = byLayer.get(cell.y);
      if (layerCells === undefined) {
        layerCells = new Map<number, number>();
        byLayer.set(cell.y, layerCells);
      }
      layerCells.set(lz * sizeX + lx, getPaletteIndex(cell));
    }

    const layerArea = sizeX * sizeZ;
    const layers: MinecraftLayerRle[] = [];
    const sortedY = [...byLayer.keys()].sort((a, b) => a - b);
    for (const y of sortedY) {
      const layerCells = byLayer.get(y)!;
      const runs: Array<[number, number]> = [];
      for (let i = 0; i < layerArea; i += 1) {
        const pIdx = layerCells.get(i) ?? 0;
        const prev = runs[runs.length - 1];
        if (prev !== undefined && prev[0] === pIdx) {
          prev[1] += 1;
        } else {
          runs.push([pIdx, 1]);
        }
      }
      layers.push({ y, runs });
    }

    const schematic: MinecraftPaletteRleSchematic = {
      schemaVersion: 1,
      format: "minecraft.palette-rle.v1",
      blueprintId: blueprint.blueprintId,
      title: blueprint.title,
      origin: [min.x, min.y, min.z],
      size: [sizeX, sizeY, sizeZ],
      palette,
      layers,
    };
    return new TextEncoder().encode(JSON.stringify(schematic));
  },

  decode(bytes: Uint8Array): CanonicalSpatialBlueprint {
    const raw = JSON.parse(new TextDecoder().decode(bytes)) as Partial<MinecraftPaletteRleSchematic>;
    if (
      raw === null ||
      typeof raw !== "object" ||
      raw.format !== "minecraft.palette-rle.v1" ||
      raw.schemaVersion !== 1 ||
      typeof raw.blueprintId !== "string" ||
      typeof raw.title !== "string" ||
      !Array.isArray(raw.origin) ||
      raw.origin.length !== 3 ||
      !Array.isArray(raw.size) ||
      raw.size.length !== 3 ||
      !Array.isArray(raw.palette) ||
      !Array.isArray(raw.layers)
    ) {
      throw new Error("corrupt minecraft.palette-rle.v1 schematic payload");
    }

    const [ox, oy, oz] = raw.origin;
    const [sizeX, sizeY, sizeZ] = raw.size;
    if (
      !Number.isInteger(ox) ||
      !Number.isInteger(oy) ||
      !Number.isInteger(oz) ||
      !Number.isInteger(sizeX) ||
      !Number.isInteger(sizeY) ||
      !Number.isInteger(sizeZ) ||
      sizeX <= 0 ||
      sizeY <= 0 ||
      sizeZ <= 0
    ) {
      throw new Error("invalid minecraft.palette-rle.v1 origin/size");
    }

    for (const entry of raw.palette) {
      if (typeof entry?.name !== "string") {
        throw new Error("corrupt palette entry in minecraft.palette-rle.v1");
      }
      validatePaletteRole(entry.name, entry.role);
    }

    const layerArea = sizeX * sizeZ;
    const cells: SpatialBlueprintCell[] = [];
    for (const layer of raw.layers) {
      if (
        layer === null ||
        typeof layer !== "object" ||
        !Number.isInteger(layer.y) ||
        !Array.isArray(layer.runs)
      ) {
        throw new Error("corrupt layer entry in minecraft.palette-rle.v1");
      }
      let cursor = 0;
      for (const run of layer.runs) {
        if (
          !Array.isArray(run) ||
          run.length !== 2 ||
          !Number.isInteger(run[0]) ||
          !Number.isInteger(run[1]) ||
          run[1] <= 0
        ) {
          throw new Error("corrupt RLE run in minecraft.palette-rle.v1");
        }
        const [pIdx, count] = run;
        if (pIdx < 0 || pIdx >= raw.palette.length) {
          throw new Error(`palette index ${pIdx} out of range`);
        }
        const entry = raw.palette[pIdx]!;
        if (pIdx === 0 && entry.name === UNSPECIFIED_NAME) {
          cursor += count;
          continue;
        }
        const expect = fromMinecraftBlockName(entry.name);
        for (let k = 0; k < count; k += 1) {
          const idx = cursor + k;
          if (idx >= layerArea) {
            throw new Error(`RLE layer y=${layer.y} exceeds layer area ${layerArea}`);
          }
          const lz = Math.floor(idx / sizeX);
          const lx = idx % sizeX;
          cells.push({
            x: ox + lx,
            y: layer.y,
            z: oz + lz,
            expect,
            ...(entry.properties === undefined ||
            Object.keys(entry.properties).length === 0
              ? {}
              : { properties: entry.properties }),
            ...(entry.role === "subgrade" ? { role: entry.role } : {}),
          });
        }
        cursor += count;
      }
    }

    return {
      blueprintId: raw.blueprintId,
      title: raw.title,
      bounds: {
        min: { x: ox, y: oy, z: oz },
        max: { x: ox + sizeX - 1, y: oy + sizeY - 1, z: oz + sizeZ - 1 },
      },
      cells,
    };
  },
});
