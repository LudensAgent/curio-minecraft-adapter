/**
 * B10 bounded observation facts.
 *
 * Drops, vehicle state and supply arithmetic are facts from one capture or one
 * inventory read. A remembered drop is never current existence; seeing a drop
 * is not a pickup; unknown inventory arithmetic is not zero.
 */

import type {
  MinecraftCapabilityVec3,
  MinecraftDropFact,
  MinecraftDropFactsResult,
  MinecraftFindItemBackpackMatch,
  MinecraftFindItemContainerMatch,
  MinecraftFindItemRequest,
  MinecraftFindItemResult,
  MinecraftFindItemUnopenedContainer,
  MinecraftInspectBoxCell,
  MinecraftInspectBoxRequest,
  MinecraftInspectBoxResult,
  MinecraftReadDropsRequest,
  MinecraftSpatialCorridorEntry,
  MinecraftSpatialDeepestReachable,
  MinecraftSpatialMarkPlaceRequest,
  MinecraftSpatialMarkPlaceResult,
  MinecraftSpatialQueryAnchor,
  MinecraftSpatialQueryCategory,
  MinecraftSpatialQueryRequest,
  MinecraftSpatialQueryResult,
  MinecraftSupplyFactsResult,
  MinecraftVehicleResult,
} from "./types.ts";
import {
  assertBlockPosition,
  boundedInteger,
  boundedNumber,
  capabilityResultBase,
  createCapabilityContext,
  distance,
  finiteVec3,
  nonEmptyString,
} from "./common.ts";
import type { MinecraftBlockPosition } from "../perception/snapshot.ts";
import {
  createCorridorEntryConnectivityChecker,
  rankCorridorEntryConnectivity,
} from "../spatial/corridor-connectivity.ts";
import {
  CROP_MAX_AGE,
  findFirstLineOfSightBlocker,
  formatBlockLabelWithState,
  formatCropAgeBreakdown,
  isBlockVisuallyObserved,
  isOpaqueOcclusionBlock,
  MAX_BLOCK_READS,
  readNonNegativeIntProperty,
  type MinecraftBlockReadFact,
} from "../perception/blocks.ts";
import type { MinecraftCapabilityDependencies } from "./types.ts";
import {
  findUnmatchedExplicitQueryTargets,
  formatRelativeBlockOffset,
  isContainerAnchorBlock,
  isPlaceFixtureBlock,
  STATION_BLOCKS,
} from "../spatial/semantics.ts";
import type { MinecraftSpatialMarkPlaceWriteResult } from "../spatial/memory.ts";
import { isRememberedContainerStillPresent } from "../inventory/ledger.ts";
import {
  compareAnchorLabelCounts,
  countAnchorLabels,
  type MinecraftSpatialAnchorCount,
} from "../spatial/anchor-counts.ts";
import {
  formatUndergroundVisitedSummary,
  queryDeepestFootprints,
  queryFarthestFootprints,
  summarizeVisitedExtent,
  type MinecraftFootprintDirection,
} from "../spatial/footprints.ts";
import {
  DEFAULT_COVERAGE_CELL_SIZE,
  DEFAULT_COVERAGE_RADIUS_BLOCKS,
  MAX_COVERAGE_SPAN_BLOCKS,
  formatObservedCoverageSummary,
  queryObservedCoverage,
  type MinecraftSpatialCoverageBounds,
} from "../spatial/coverage.ts";
import { createMinecraftNavigationRules, minecraftCollisionShapeProvider } from "../navigation/rules.ts";
import {
  AIR_BLOCKS,
  FLUID_BLOCKS,
  entityViews,
  feetOf,
  inventoryCounts,
  isLavaBlock,
  isPassableBlock,
  jsonValue,
  observationOf,
  onGroundOf,
  vehicleOf,
} from "./observe.ts";

const DEFAULT_DROP_DISTANCE = 16;
const MAX_DROP_DISTANCE = 64;
const CONTAINER_BLOCK_QUERY_NAMES = new Set([
  "chest",
  "trapped_chest",
  "barrel",
  "furnace",
  "blast_furnace",
  "smoker",
  "shulker_box",
  "hopper",
  "dispenser",
  "dropper",
  "ender_chest",
]);

export function readDropFacts(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftReadDropsRequest = {}
): MinecraftDropFactsResult {
  const maxDistance = boundedNumber(
    request.maxDistance,
    "maxDistance",
    1,
    MAX_DROP_DISTANCE,
    DEFAULT_DROP_DISTANCE
  );
  const wanted =
    request.item === undefined ? null : nonEmptyString(request.item, "item");
  const snapshot = deps.body.captureSnapshot();
  const entities = entityViews(snapshot);
  const drops: MinecraftDropFact[] = [];
  let unidentifiedEntities = 0;
  let unmeasuredDrop = false;
  for (const entity of entities) {
    if (entity.item === null) {
      unidentifiedEntities += 1;
      continue;
    }
    if (entity.distance === null) {
      unmeasuredDrop = true;
      continue;
    }
    if (entity.distance > maxDistance) continue;
    if (wanted !== null && entity.item.name !== wanted) continue;
    drops.push(
      Object.freeze({
        entityId: entity.entityId,
        item: entity.item.name,
        count: entity.item.count,
        position: entity.position,
        distance: entity.distance,
        observedAt: entity.observedAt,
        captureId: snapshot.captureId,
      })
    );
  }
  return Object.freeze({
    capturedAt: snapshot.capturedAt,
    captureId: snapshot.captureId,
    dimension: snapshot.dimension,
    sourceEpoch: snapshot.sourceEpoch,
    drops: Object.freeze(drops),
    complete:
      snapshot.onlineState === "online" &&
      snapshot.completeness === "complete" &&
      !snapshot.scope.truncated &&
      !unmeasuredDrop &&
      unidentifiedEntities === 0,
    unidentifiedEntities,
  });
}

export function readSupplyFacts(
  deps: MinecraftCapabilityDependencies,
  request: { readonly needs: readonly { readonly item: string; readonly count: number }[] }
): MinecraftSupplyFactsResult {
  if (!Array.isArray(request.needs) || request.needs.length < 1 || request.needs.length > 64) {
    throw new TypeError("needs must contain between 1 and 64 item requirements");
  }
  const snapshot = deps.body.captureSnapshot();
  const counts = inventoryCounts(snapshot);
  const facts = request.needs.map((need) => {
    const item = nonEmptyString(need.item, "needs[].item");
    if (!Number.isInteger(need.count) || need.count < 0) {
      throw new TypeError("needs[].count must be a non-negative integer");
    }
    const have = counts === null ? null : (counts.get(item) ?? 0);
    return Object.freeze({
      item,
      have,
      required: need.count,
      shortfall: have === null ? null : Math.max(0, need.count - have),
    });
  });
  return Object.freeze({
    capturedAt: snapshot.capturedAt,
    captureId: snapshot.captureId,
    inventoryKnown: counts !== null,
    facts: Object.freeze(facts),
  });
}

function hullFacts(
  deps: MinecraftCapabilityDependencies,
  position: MinecraftCapabilityVec3
): { readonly cells: number; readonly blocked: number; readonly unknown: number; readonly clear: boolean | null } {
  const baseX = Math.floor(position.x);
  const baseY = Math.floor(position.y);
  const baseZ = Math.floor(position.z);
  const cells = [];
  for (let dx = -1; dx <= 1; dx += 1) {
    for (let dz = -1; dz <= 1; dz += 1) {
      for (const dy of [0, 1]) {
        cells.push({ x: baseX + dx, y: baseY + dy, z: baseZ + dz });
      }
    }
  }
  const facts = deps.body.readBlocks(cells).facts;
  let blocked = 0;
  let unknown = 0;
  for (const fact of facts) {
    if (fact.status !== "observed") unknown += 1;
    else if (isLavaBlock(fact) || !isPassableBlock(fact)) blocked += 1;
  }
  return Object.freeze({
    cells: facts.length,
    blocked,
    unknown,
    clear: unknown === 0 ? blocked === 0 : null,
  });
}

export function readVehicleFacts(deps: MinecraftCapabilityDependencies): MinecraftVehicleResult {
  const context = createCapabilityContext(deps.body, deps);
  const snapshot = deps.body.captureSnapshot();
  const view = vehicleOf(snapshot);
  return Object.freeze({
    ...capabilityResultBase(context, {
      status: view.known ? "completed" : "unknown",
      stopReason: view.known ? null : "vehicle_state_unknown",
      summary: view.known
        ? view.riding
          ? `riding vehicle ${view.vehicle?.entityId ?? "unknown"}`
          : "the body is not riding a vehicle"
        : "the transport does not expose a readable vehicle state",
      beforeCaptureId: snapshot.captureId,
      afterCaptureId: snapshot.captureId,
      actions: [],
    }),
    riding: view.riding,
    vehicle: view.vehicle,
    position: feetOf(snapshot),
    onGround: onGroundOf(snapshot),
    hull:
      view.riding && view.vehicle?.position !== null && view.vehicle?.position !== undefined
        ? hullFacts(deps, view.vehicle.position)
        : null,
  });
}

const SPATIAL_QUERY_CATEGORIES: ReadonlySet<MinecraftSpatialQueryCategory> = new Set([
  "all",
  "station",
  "container",
  "resource",
  "place",
]);

function normalizeItemQuery(raw: string): string {
  return raw.trim().toLowerCase().replace(/^minecraft:/, "");
}

function isWildcardItemQuery(normalizedQuery: string): boolean {
  return normalizedQuery === "*" || normalizedQuery === "all";
}

function isPrimaryItemMatch(itemName: string, normalizedQuery: string): boolean {
  if (isWildcardItemQuery(normalizedQuery)) return true;
  const bare = normalizeItemQuery(itemName);
  return bare === normalizedQuery || bare.endsWith(`_${normalizedQuery}`);
}

function isRelatedTokenMatch(itemName: string, normalizedQuery: string): boolean {
  return (
    normalizeItemQuery(itemName).split("_").includes(normalizedQuery) &&
    !isPrimaryItemMatch(itemName, normalizedQuery)
  );
}

function roundDistance(value: number): number {
  return Math.round(value * 10) / 10;
}

function posKey(dimension: string, pos: { readonly x: number; readonly y: number; readonly z: number }): string {
  return `${dimension}:${pos.x},${pos.y},${pos.z}`;
}

function backpackMatchesOf(
  snapshot: ReturnType<MinecraftCapabilityDependencies["body"]["captureSnapshot"]>,
  normalizedQuery: string,
  relatedTotals: Map<string, number>
): {
  readonly readable: boolean;
  readonly total: number;
  readonly matches: readonly MinecraftFindItemBackpackMatch[];
  readonly potionCounts: readonly {
    readonly name: string;
    readonly potion: string;
    readonly count: number;
  }[];
  readonly enchantItems: readonly {
    readonly name: string;
    readonly slot: number;
    readonly enchants: readonly string[];
  }[];
} {
  const readableObs = observationOf(snapshot, "inventory.empty_slots");
  if (readableObs === null || readableObs.status !== "observed") {
    return {
      readable: false,
      total: 0,
      matches: Object.freeze([]),
      potionCounts: Object.freeze([]),
      enchantItems: Object.freeze([]),
    };
  }
  const byItem = new Map<string, { count: number; slots: number[] }>();
  const potionTotals = new Map<string, { name: string; potion: string; count: number }>();
  const enchantItems: { readonly name: string; readonly slot: number; readonly enchants: readonly string[] }[] = [];
  let total = 0;
  for (const observation of snapshot.observations) {
    const match = /^inventory\.slot\.(\d+)$/.exec(observation.key);
    if (match === null) continue;
    if (
      observation.status !== "observed" ||
      observation.value?.type !== "json" ||
      observation.value.schemaId !== "minecraft.inventory_slot.v1"
    ) {
      continue;
    }
    const raw = observation.value.value;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    if (typeof record.name !== "string" || typeof record.count !== "number") continue;
    if (!isPrimaryItemMatch(record.name, normalizedQuery)) {
      if (record.count > 0 && isRelatedTokenMatch(record.name, normalizedQuery)) {
        relatedTotals.set(record.name, (relatedTotals.get(record.name) ?? 0) + record.count);
      }
      continue;
    }
    const slot = Number(match[1]);
    const entry = byItem.get(record.name) ?? { count: 0, slots: [] };
    entry.count += record.count;
    entry.slots.push(slot);
    byItem.set(record.name, entry);
    total += record.count;
    if (typeof record.potion === "string" && record.potion.length > 0) {
      const key = `${record.name}\u0000${record.potion}`;
      const potionEntry =
        potionTotals.get(key) ?? { name: record.name, potion: record.potion, count: 0 };
      potionEntry.count += record.count;
      potionTotals.set(key, potionEntry);
    }
    if (Array.isArray(record.enchants)) {
      const labels = record.enchants.filter((e): e is string => typeof e === "string" && e.length > 0);
      if (labels.length > 0) {
        enchantItems.push(Object.freeze({ name: record.name, slot, enchants: Object.freeze(labels) }));
      }
    }
  }
  const matches = [...byItem.entries()]
    .sort((left, right) => right[1].count - left[1].count || left[0].localeCompare(right[0]))
    .map(([item, data]) =>
      Object.freeze({
        item,
        count: data.count,
        slots: Object.freeze([...data.slots].sort((a, b) => a - b)),
      })
    );
  const potionCounts = [...potionTotals.values()]
    .sort(
      (left, right) =>
        right.count - left.count ||
        left.name.localeCompare(right.name) ||
        left.potion.localeCompare(right.potion)
    )
    .map((entry) => Object.freeze({ ...entry }));
  enchantItems.sort((left, right) => left.slot - right.slot || left.name.localeCompare(right.name));
  return {
    readable: true,
    total,
    matches: Object.freeze(matches),
    potionCounts: Object.freeze(potionCounts),
    enchantItems: Object.freeze(enchantItems),
  };
}

export async function findItem(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftFindItemRequest
): Promise<MinecraftFindItemResult> {
  const context = createCapabilityContext(deps.body, deps);
  let snapshot: ReturnType<MinecraftCapabilityDependencies["body"]["captureSnapshot"]> | null = null;
  try {
    const query = nonEmptyString(request.item, "item").trim();
    const normalizedQuery = normalizeItemQuery(query);
    if (normalizedQuery.length === 0) {
      throw new TypeError("item must be a non-empty string");
    }
    const requestedCount =
      request.count === undefined
        ? null
        : boundedInteger(request.count, "count", 1, 2_304, 1);
    const maxContainers = boundedInteger(
      request.maxContainers,
      "maxContainers",
      1,
      32,
      10
    );
    snapshot = deps.body.captureSnapshot({ includeNotableBlocks: false });
    const feet = feetOf(snapshot);
    const currentDim = snapshot.dimension;
    const relatedTotals = new Map<string, number>();
    const backpack = backpackMatchesOf(snapshot, normalizedQuery, relatedTotals);

    const containerFacts =
      typeof deps.body.readContainerFacts === "function"
        ? deps.body.readContainerFacts()
        : [];

    // Check whether currently loaded containers still exist before reporting them.
    const sameDimFacts = containerFacts.filter(
      (fact) => fact.dimension === currentDim
    );
    const removedPosKeys = new Set<string>();
    if (sameDimFacts.length > 0) {
      for (let offset = 0; offset < sameDimFacts.length; offset += 32) {
        const chunkFacts = sameDimFacts.slice(offset, offset + 32);
        const read = deps.body.readBlocks(chunkFacts.map((fact) => fact.position)).facts;
        for (let index = 0; index < chunkFacts.length; index += 1) {
          const observed = read[index];
          if (
            observed?.status === "observed" &&
            observed.block !== null &&
            !isRememberedContainerStillPresent(chunkFacts[index]!.blockName, observed.block)
          ) {
            removedPosKeys.add(posKey(currentDim, chunkFacts[index]!.position));
          }
        }
      }
    }

    const observedContainerKeys = new Set<string>();
    const matchedContainers: MinecraftFindItemContainerMatch[] = [];
    const containerPotionTotals = new Map<
      string,
      readonly { readonly name: string; readonly potion: string; readonly count: number }[]
    >();
    const containerEnchantItems = new Map<
      string,
      readonly { readonly name: string; readonly slot: number; readonly enchants: readonly string[] }[]
    >();
    let verifiedContainerTotal = 0;
    let unverifiedContainerTotal = 0;
    let otherDimensionContainerTotal = 0;
    let confirmedEmptyCount = 0;
    const isWildcard = isWildcardItemQuery(normalizedQuery);

    for (const fact of containerFacts) {
      const key = posKey(fact.dimension, fact.position);
      if (removedPosKeys.has(key)) continue;
      observedContainerKeys.add(key);

      const itemTotals = new Map<string, { count: number; slots: number[] }>();
      const potionTotals = new Map<string, { name: string; potion: string; count: number }>();
      const enchantList: { readonly name: string; readonly slot: number; readonly enchants: readonly string[] }[] = [];
      let containerCount = 0;
      let anyWindowItem = false;
      for (const slot of fact.slots) {
        if (slot.namespace !== "window" || slot.item === null) continue;
        if (slot.item.count <= 0) continue;
        anyWindowItem = true;
        if (!isPrimaryItemMatch(slot.item.name, normalizedQuery)) {
          if (
            fact.dimension === currentDim &&
            slot.item.count > 0 &&
            isRelatedTokenMatch(slot.item.name, normalizedQuery)
          ) {
            relatedTotals.set(slot.item.name, (relatedTotals.get(slot.item.name) ?? 0) + slot.item.count);
          }
          continue;
        }
        const total = itemTotals.get(slot.item.name) ?? { count: 0, slots: [] };
        total.count += slot.item.count;
        total.slots.push(slot.slot);
        itemTotals.set(slot.item.name, total);
        containerCount += slot.item.count;
        if (typeof slot.item.potion === "string" && slot.item.potion.length > 0) {
          const potionKey = `${slot.item.name}\u0000${slot.item.potion}`;
          const potionEntry =
            potionTotals.get(potionKey) ?? { name: slot.item.name, potion: slot.item.potion, count: 0 };
          potionEntry.count += slot.item.count;
          potionTotals.set(potionKey, potionEntry);
        }
        const labels = slot.item.enchantLabels ?? slot.item.enchants;
        if (labels !== null && labels !== undefined && labels.length > 0) {
          enchantList.push(
            Object.freeze({
              name: slot.item.name,
              slot: slot.slot,
              enchants: Object.freeze([...labels]),
            })
          );
        }
      }
      if (!anyWindowItem && fact.dimension === currentDim) {
        confirmedEmptyCount += 1;
      }
      if (containerCount <= 0) continue;
      if (fact.dimension !== currentDim) {
        otherDimensionContainerTotal += containerCount;
      } else if (fact.fromPriorSession === true || fact.stale) {
        unverifiedContainerTotal += containerCount;
      } else {
        verifiedContainerTotal += containerCount;
      }
      const dist =
        feet !== null && fact.dimension === currentDim
          ? roundDistance(
              distance(feet, {
                x: fact.position.x + 0.5,
                y: fact.position.y + 0.5,
                z: fact.position.z + 0.5,
              })
            )
          : null;
      const items = [...itemTotals.entries()]
        .sort((left, right) => right[1].count - left[1].count || left[0].localeCompare(right[0]))
        .map(([item, { count, slots }]) => Object.freeze({ item, count, slots: Object.freeze([...new Set(slots)].sort((a, b) => a - b)) }));
      if (potionTotals.size > 0) {
        containerPotionTotals.set(
          key,
          Object.freeze(
            [...potionTotals.values()]
              .sort(
                (left, right) =>
                  right.count - left.count ||
                  left.name.localeCompare(right.name) ||
                  left.potion.localeCompare(right.potion)
              )
              .map((entry) => Object.freeze({ ...entry }))
          )
        );
      }
      if (enchantList.length > 0) {
        enchantList.sort((left, right) => left.slot - right.slot || left.name.localeCompare(right.name));
        containerEnchantItems.set(key, Object.freeze(enchantList));
      }
      matchedContainers.push(
        Object.freeze({
          blockName: fact.blockName,
          position: fact.position,
          dimension: fact.dimension,
          distance: dist,
          count: containerCount,
          items: Object.freeze(items),
          stale: fact.stale,
          ...(fact.fromPriorSession === undefined
            ? {}
            : { fromPriorSession: fact.fromPriorSession }),
          observedAt: fact.observedAt,
          ...(requestedCount === null
            ? {}
            : { sufficient: containerCount >= requestedCount }),
        })
      );
    }

    matchedContainers.sort((left, right) => {
      const leftSame = left.dimension === currentDim;
      const rightSame = right.dimension === currentDim;
      if (leftSame !== rightSame) return leftSame ? -1 : 1;
      if (left.stale !== right.stale) return left.stale ? 1 : -1;
      const ld = left.distance ?? Number.POSITIVE_INFINITY;
      const rd = right.distance ?? Number.POSITIVE_INFINITY;
      if (ld !== rd) return ld - rd;
      return right.count - left.count;
    });
    const shownContainers = Object.freeze(matchedContainers.slice(0, maxContainers));

    // Surface remembered container anchors that have never been opened yet.
    const unopenedContainers: MinecraftFindItemUnopenedContainer[] = [];
    if (
      deps.spatial?.createScope !== undefined &&
      deps.spatial?.searchAnchors !== undefined
    ) {
      try {
        const scope = deps.spatial.createScope(currentDim);
        const search = await deps.spatial.searchAnchors(
          {
            scope,
            query: "container",
            ...(feet === null ? {} : { center: [feet.x, feet.y, feet.z] }),
            limit: 32,
          },
          {
            scope: {
              type: "agent",
              agentId: context.scope.ownerId ?? "minecraft-adapter",
            },
            spatialScope: scope,
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          }
        );
        for (const anchor of search.anchors) {
          if (anchor.category !== "container" || anchor.coordinates.length < 3) continue;
          const pos = Object.freeze({
            x: Math.floor(anchor.coordinates[0]!),
            y: Math.floor(anchor.coordinates[1]!),
            z: Math.floor(anchor.coordinates[2]!),
          });
          const key = posKey(currentDim, pos);
          if (observedContainerKeys.has(key) || removedPosKeys.has(key)) continue;
          const dist =
            feet === null
              ? null
              : roundDistance(
                  distance(feet, { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 })
                );
          unopenedContainers.push(
            Object.freeze({
              label: anchor.label,
              position: pos,
              distance: dist,
              stale: anchor.stale === true,
              observedAt: anchor.observedAt,
            })
          );
          if (unopenedContainers.length >= 8) break;
        }
      } catch {
        // Best-effort unopened anchor lookup; ledger results remain authoritative.
      }
    }

    const bareQuery = normalizedQuery.replace(/^minecraft:/, "");
    const isContainerBlockQuery =
      CONTAINER_BLOCK_QUERY_NAMES.has(bareQuery) ||
      bareQuery.endsWith("_shulker_box");
    const isStationBlockQuery = !isContainerBlockQuery && STATION_BLOCKS.has(bareQuery);
    const stationQuery = bareQuery.endsWith("_anvil")
      ? "anvil"
      : bareQuery.endsWith("_cauldron")
        ? "cauldron"
        : bareQuery;
    const placedStations: Array<{
      readonly label: string;
      readonly position: MinecraftBlockPosition;
      readonly distance: number | null;
      readonly stale: boolean;
    }> = [];
    if (
      isStationBlockQuery &&
      deps.spatial?.createScope !== undefined &&
      deps.spatial?.searchAnchors !== undefined
    ) {
      const matchesStation = (blockName: string): boolean =>
        stationQuery === "anvil"
          ? blockName === "anvil" || blockName.endsWith("_anvil")
          : stationQuery === "cauldron"
            ? blockName === "cauldron" || blockName.endsWith("_cauldron")
            : blockName === stationQuery;
      try {
        const scope = deps.spatial.createScope(currentDim);
        const search = await deps.spatial.searchAnchors(
          {
            scope,
            category: "station",
            query: stationQuery,
            ...(feet === null ? {} : { center: [feet.x, feet.y, feet.z] }),
            limit: 8,
          },
          {
            scope: {
              type: "agent",
              agentId: context.scope.ownerId ?? "minecraft-adapter",
            },
            spatialScope: scope,
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          }
        );
        const candidates = search.anchors.flatMap((anchor) => {
          if (anchor.category !== "station" || anchor.coordinates.length < 3) return [];
          const pos = Object.freeze({
            x: Math.floor(anchor.coordinates[0]!),
            y: Math.floor(anchor.coordinates[1]!),
            z: Math.floor(anchor.coordinates[2]!),
          });
          return [{ anchor, pos }];
        });
        const liveLoadedBlocks =
          candidates.length > 0 && deps.body.readBlocks !== undefined
            ? deps.body.readBlocks(candidates.map(({ pos }) => pos)).facts
            : [];
        for (let i = 0; i < candidates.length; i += 1) {
          const { anchor, pos } = candidates[i]!;
          const liveFact = liveLoadedBlocks[i];
          const liveBlock =
            liveFact?.status === "observed" && typeof liveFact.block === "string"
              ? liveFact.block.toLowerCase().replace(/^minecraft:/, "")
              : null;
          const resolvedLabel = liveBlock ?? anchor.label.toLowerCase().replace(/^minecraft:/, "");
          if (!matchesStation(resolvedLabel)) continue;
          const dist =
            feet === null
              ? null
              : roundDistance(
                  distance(feet, { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 })
                );
          placedStations.push(
            Object.freeze({
              label: resolvedLabel,
              position: pos,
              distance: dist,
              stale: liveBlock === null && anchor.stale === true,
            })
          );
        }
      } catch {
        // Best-effort placed station lookup; inventory/ledger results remain authoritative.
      }
    }

    let backpackText = backpack.readable ? `${backpack.total}` : "unknown";
    if (!isWildcard && backpack.readable) {
      const potionItems = backpack.potionCounts
        .slice(0, 6)
        .map(({ name, potion, count }) => `${name}(${potion}) x${count}`);
      const potionMore = backpack.potionCounts.length - potionItems.length;
      if (potionMore > 0) potionItems.push(`+${potionMore}`);
      const enchantDetails = backpack.enchantItems
        .slice(0, 6)
        .map(({ name, slot, enchants }) => `${name}[${enchants.join(", ")}] s${slot}`);
      const enchantMore = backpack.enchantItems.length - enchantDetails.length;
      if (enchantMore > 0) enchantDetails.push(`+${enchantMore}`);
      if (potionItems.length > 0) {
        backpackText += ` [${potionItems.join(", ")}]`;
      } else if (enchantDetails.length > 0) {
        backpackText += ` [${enchantDetails.join(", ")}]`;
      } else if (backpack.matches.some((match) => match.item !== normalizedQuery)) {
        const items = backpack.matches.slice(0, 6).map(({ item, count }) => `${item} x${count}`);
        const more = backpack.matches.length - items.length;
        if (more > 0) items.push(`+${more}`);
        backpackText += ` [${items.join(", ")}]`;
      }
    }
    const summaryContainerLimit = isWildcard ? 6 : 4;
    const containerList = shownContainers
      .slice(0, summaryContainerLimit)
      .map((entry) => {
        const offset =
          feet === null || entry.distance === null
            ? ""
            : formatRelativeBlockOffset(
                entry.position.x + 0.5 - feet.x,
                entry.position.z + 0.5 - feet.z,
                entry.position.y - Math.floor(feet.y),
              );
        const distText =
          entry.distance === null
            ? ` [${entry.dimension}]`
            : ` ${entry.distance}m${offset ? ` ${offset}` : ""}`;
        const freshnessTag =
          entry.fromPriorSession === true
            ? " (prior_session)"
            : entry.stale
              ? " (stale)"
              : "";
        if (isWildcard) {
          const itemPreview = entry.items
            .slice(0, 16)
            .map((it) => `${it.item} x${it.count}`)
            .join(", ");
          const more = entry.items.length > 16 ? `, +${entry.items.length - 16}` : "";
          return `${entry.blockName}@(${entry.position.x},${entry.position.y},${entry.position.z})${distText} [${itemPreview}${more}]${freshnessTag}`;
        }
        const slots = [...new Set(entry.items.flatMap((item) => item.slots))].sort((a, b) => a - b);
        const slotHint = slots.slice(0, 6).map((slot) => `w${slot}`).join(",");
        const more = slots.length > 6 ? `,+${slots.length - 6}` : "";
        const slotText = slots.length > 0 ? ` [${slotHint}${more}]` : "";
        const potionTotals = containerPotionTotals.get(posKey(entry.dimension, entry.position)) ?? [];
        const potionDetail =
          potionTotals.length === 0
            ? ""
            : ` (${potionTotals
                .slice(0, 4)
                .map(({ name, potion, count }) => `${name}(${potion}) x${count}`)
                .join(", ")}${potionTotals.length > 4 ? `, +${potionTotals.length - 4}` : ""})`;
        const enchantList = containerEnchantItems.get(posKey(entry.dimension, entry.position)) ?? [];
        const enchantDetail =
          enchantList.length === 0
            ? ""
            : ` (${enchantList
                .slice(0, 4)
                .map(({ name, slot, enchants }) => `${name}[${enchants.join(", ")}] w${slot}`)
                .join(", ")}${enchantList.length > 4 ? `, +${enchantList.length - 4}` : ""})`;
        return `${entry.blockName}@(${entry.position.x},${entry.position.y},${entry.position.z})${distText} x${entry.count}${potionDetail}${enchantDetail}${slotText}${freshnessTag}`;
      })
      .join(", ");
    const checkedRememberedCount = observedContainerKeys.size;
    const knownContainerDetail =
      containerList.length > 0
        ? ` [${containerList}]`
        : checkedRememberedCount > 0
          ? ` (0 in ${checkedRememberedCount} remembered container(s); ledger only, does not live-scan unopened containers)`
          : "";
    const knownContainerTotal = verifiedContainerTotal + unverifiedContainerTotal;
    const containerProvenance =
      unverifiedContainerTotal > 0
        ? ` (verified=${verifiedContainerTotal}, unverified=${unverifiedContainerTotal})`
        : "";
    let storedTypes = "";
    if (query === "*" && shownContainers.length > 0) {
      const storedTotals = new Map<string, number>();
      for (const container of shownContainers) {
        for (const { item, count } of container.items) {
          storedTotals.set(item, (storedTotals.get(item) ?? 0) + count);
        }
      }
      const uniqueNames = [...storedTotals]
        .sort(([leftName, leftCount], [rightName, rightCount]) =>
          rightCount - leftCount || leftName.localeCompare(rightName)
        )
        .map(([name]) => name);
      const omittedTypes = uniqueNames.length - 20;
      const more = omittedTypes > 0 ? `, +${omittedTypes} more` : "";
      const typeScope = omittedTypes <= 0 && shownContainers.length === matchedContainers.length
        ? "all remembered types; ledger only"
        : "ledger only";
      storedTypes = `; stored_types(${uniqueNames.length}): ${uniqueNames.slice(0, 20).join(", ")}${more} (${typeScope})`;
    }
    const otherDimensionDetail = otherDimensionContainerTotal > 0 ? ` (+${otherDimensionContainerTotal} other-dim)` : "";
    const containerSummary = storedTypes
      ? `${storedTypes}${knownContainerDetail}${otherDimensionDetail}`
      : `${otherDimensionDetail}${knownContainerDetail}`;
    const summaryParts = [
      `find_item "${query}": backpack=${backpackText}`,
      `known_containers=${knownContainerTotal}${containerProvenance}${containerSummary}`,
    ];
    if (!isWildcard && /[*?]/.test(normalizedQuery) && backpack.total === 0 && knownContainerTotal === 0) {
      summaryParts.push(
        "Wildcard patterns like *boat* are not expanded. Use an exact item ID such as acacia_boat or oak_boat, or inspect your inventory with player.status."
      );
    }
    if (isWildcard && confirmedEmptyCount > 0) {
      summaryParts.push(`confirmed_empty=${confirmedEmptyCount}`);
    }
    if (requestedCount !== null) {
      const verifiedTotal = (backpack.readable ? backpack.total : 0) + verifiedContainerTotal;
      const combinedTotal = verifiedTotal + unverifiedContainerTotal;
      if (verifiedTotal >= requestedCount) {
        summaryParts.push(`requested=${requestedCount} (sufficient)`);
      } else if (combinedTotal >= requestedCount) {
        summaryParts.push(
          `requested=${requestedCount} (unverified_only: ${verifiedTotal} verified + ${unverifiedContainerTotal} unverified; re-open to confirm)`
        );
      } else {
        const shortfall = requestedCount - verifiedTotal;
        const unverifiedDetail =
          unverifiedContainerTotal > 0 ? ` verified; ${unverifiedContainerTotal} unverified` : "";
        summaryParts.push(`requested=${requestedCount} (short=${shortfall}${unverifiedDetail})`);
      }
    }
    if (relatedTotals.size > 0) {
      const related = [...relatedTotals]
        .sort(([leftName, leftCount], [rightName, rightCount]) =>
          rightCount - leftCount || leftName.localeCompare(rightName)
        )
        .slice(0, 6)
        .map(([name, count]) => `${name} x${count}`);
      summaryParts.push(`related_not_counted=[${related.join(", ")}]`);
    }
    if (unopenedContainers.length > 0) {
      const unopenedList = unopenedContainers
        .slice(0, 4)
        .map((entry) => {
          const offset =
            feet === null || entry.distance === null
              ? ""
              : formatRelativeBlockOffset(
                  entry.position.x + 0.5 - feet.x,
                  entry.position.z + 0.5 - feet.z,
                  entry.position.y - Math.floor(feet.y),
                );
          const distText =
            entry.distance === null
              ? ""
              : ` ${entry.distance}m${offset ? ` ${offset}` : ""}`;
          const staleText = entry.stale ? " (stale)" : "";
          return `${entry.label}@(${entry.position.x},${entry.position.y},${entry.position.z})${distText}${staleText}`;
        })
        .join(", ");
      summaryParts.push(
        `unopened_containers=${unopenedContainers.length} [${unopenedList}]`
      );
    }
    if (isContainerBlockQuery) {
      summaryParts.push(
        'note: find_item searches carried/stored items; use spatial.query(category="container") to locate placed container blocks'
      );
    }
    if (isStationBlockQuery) {
      if (placedStations.length > 0) {
        const stationList = placedStations
          .slice(0, 4)
          .map((entry) => {
            const distText = entry.distance === null ? "" : ` ${entry.distance}m`;
            const staleText = entry.stale ? " (stale)" : "";
            return `${entry.label}@(${entry.position.x},${entry.position.y},${entry.position.z})${distText}${staleText}`;
          })
          .join(", ");
        summaryParts.push(
          `placed_stations=${placedStations.length} [${stationList}] (note: find_item searches carried/stored items; use spatial.query(category="station", query="${stationQuery}") for placed station blocks)`
        );
      } else {
        summaryParts.push(
          'placed_stations=0 (note: find_item searches carried/stored items; use spatial.query(category="station") to locate placed station blocks)'
        );
      }
    }

    return Object.freeze({
      ...capabilityResultBase(context, {
        status: "completed",
        stopReason: null,
        summary: summaryParts.join("; "),
        beforeCaptureId: snapshot.captureId,
        afterCaptureId: snapshot.captureId,
        actions: [],
      }),
      query,
      requestedCount,
      backpackCount: backpack.readable ? backpack.total : null,
      backpackMatches: backpack.matches,
      knownContainerTotal,
      otherDimensionContainerTotal,
      containers: shownContainers,
      unopenedContainers: Object.freeze(unopenedContainers),
    });
  } catch (error) {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status: "rejected",
        stopReason: "invalid_input",
        summary: error instanceof Error ? error.message : String(error),
        beforeCaptureId: snapshot?.captureId ?? null,
        afterCaptureId: snapshot?.captureId ?? null,
        actions: [],
      }),
      query: typeof request.item === "string" ? request.item : "",
      requestedCount: null,
      backpackCount: null,
      backpackMatches: Object.freeze([]),
      knownContainerTotal: 0,
      otherDimensionContainerTotal: 0,
      containers: Object.freeze([]),
      unopenedContainers: Object.freeze([]),
    });
  }
}

const SPATIAL_QUERY_MODES = new Set(["anchors", "deepest", "farthest", "coverage"]);
const SPATIAL_QUERY_DIMENSIONS = new Set(["overworld", "the_nether", "the_end"]);
/**
 * Terms that mean the caller is asking about a worked shaft or tunnel. Covers
 * both English and Chinese wording so a purely Chinese query still triggers
 * read-only corridor recall and the missing-anchor hint.
 */
const CORRIDOR_QUERY_KEYWORDS =
  /shaft|stair|tunnel|mine|cave|pit|deep|underground|corridor|矿道|竖井|矿井|阶梯|台阶|地道|矿坑|地下|通道|入口/i;
const ANCHOR_CLUSTER_RADIUS = 8;
const MIN_DENSE_ANCHORS = 5;
const FOOTPRINT_DIRECTIONS = new Set<MinecraftFootprintDirection>([
  "N",
  "NE",
  "E",
  "SE",
  "S",
  "SW",
  "W",
  "NW",
  "any",
]);

/** Reads nearby measured corridor/shaft entries; a pure read-only fact query. */
function corridorEntriesNear(
  deps: MinecraftCapabilityDependencies,
  dim: string,
  reference: { readonly x: number; readonly y: number; readonly z: number },
  selfPosition: { readonly x: number; readonly y: number; readonly z: number } | null = reference
): readonly MinecraftSpatialCorridorEntry[] {
  if (typeof deps.spatial?.queryCorridorEntries !== "function") return [];
  const rawEntries = deps.spatial.queryCorridorEntries({
    dim,
    reference: {
      x: Math.floor(reference.x),
      y: Math.floor(reference.y),
      z: Math.floor(reference.z),
    },
    limit: 12,
  });
  if (rawEntries.length === 0) return [];
  const checkConnectivity = createCorridorEntryConnectivityChecker(
    deps.spatial,
    dim,
    selfPosition
  );
  return rawEntries
    .map((fact, index) => ({
      fact,
      index,
      connectedFromSelf: checkConnectivity(fact.entry),
    }))
    .sort(
      (a, b) =>
        rankCorridorEntryConnectivity(a.connectedFromSelf) -
          rankCorridorEntryConnectivity(b.connectedFromSelf) || a.index - b.index
    )
    .slice(0, 5)
    .map(({ fact, connectedFromSelf }) =>
      Object.freeze({
        entry: Object.freeze({
          x: fact.entry.x,
          y: fact.entry.y,
          z: fact.entry.z,
        }),
        ...(fact.bottom === undefined
          ? {}
          : {
              bottom: Object.freeze({
                x: fact.bottom.x,
                y: fact.bottom.y,
                z: fact.bottom.z,
              }),
            }),
        distance: roundDistance(fact.distance),
        minY: fact.minY,
        maxY: fact.maxY,
        hits: fact.hits,
        connectedFromSelf,
      })
    );
}

function formatCorridorEntries(
  entries: readonly MinecraftSpatialCorridorEntry[]
): string {
  if (entries.length === 0) return "";
  return `; corridor_entries=[${entries.map(({ entry, distance, minY, maxY, hits, bottom, connectedFromSelf }) =>
    `entry@(${entry.x},${entry.y},${entry.z}) dist=${distance}m -> reaches y=${minY}..${maxY} (hits=${hits})${bottom === undefined ? "" : ` bottom@(${bottom.x},${bottom.y},${bottom.z})`}${connectedFromSelf === undefined ? "" : ` (connected_from_self=${connectedFromSelf})`}`
  ).join(", ")}]`;
}

export async function querySpatial(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftSpatialQueryRequest = {}
): Promise<MinecraftSpatialQueryResult> {
  const context = createCapabilityContext(deps.body, deps);
  let snapshot: ReturnType<MinecraftCapabilityDependencies["body"]["captureSnapshot"]> | null = null;
  try {
    const mode = request.mode === undefined ? "anchors" : request.mode;
    if (!SPATIAL_QUERY_MODES.has(mode)) {
      throw new TypeError("mode must be anchors, deepest, farthest or coverage");
    }
    const requestedDimension = request.dimension;
    if (
      requestedDimension !== undefined &&
      !SPATIAL_QUERY_DIMENSIONS.has(requestedDimension)
    ) {
      throw new TypeError("dimension must be overworld, the_nether or the_end");
    }
    const category: MinecraftSpatialQueryCategory =
      request.category === undefined ? "all" : request.category;
    if (!SPATIAL_QUERY_CATEGORIES.has(category)) {
      throw new TypeError("category must be all, station, container, resource or place");
    }
    const explicitCenter = request.center === undefined ? undefined : finiteVec3(request.center);
    if (explicitCenter === null) {
      throw new TypeError("center must be a finite {x, y, z} position");
    }
    const explicitOrigin =
      mode === "farthest" && request.origin !== undefined ? finiteVec3(request.origin) : undefined;
    if (explicitOrigin === null) {
      throw new TypeError("origin must be a finite {x, y, z} position");
    }
    const query =
      request.query === undefined ? null : nonEmptyString(request.query, "query").trim();
    const maxDistance =
      request.maxDistance === undefined
        ? null
        : boundedNumber(request.maxDistance, "maxDistance", 1, 512, 512);
    const minCount = request.minCount === undefined
      ? null
      : boundedInteger(request.minCount, "minCount", 1, 4096, 1);
    const limit = boundedInteger(
      request.limit,
      "limit",
      1,
      32,
      mode === "anchors" ? 16 : 5
    );

    snapshot = deps.body.captureSnapshot({ includeNotableBlocks: false });
    const currentDim = snapshot.dimension;
    const targetDim = requestedDimension ?? currentDim;
    const isCrossDimension = targetDim !== currentDim;
    const feet = feetOf(snapshot);
    const effectiveFeet = isCrossDimension ? null : feet;

    if (mode === "coverage") {
      if (typeof deps.spatial?.hasObservedChunk !== "function") {
        return Object.freeze({
          ...capabilityResultBase(context, {
            status: "unavailable",
            stopReason: "spatial_unavailable",
            summary: "spatial coverage query is unavailable in this adapter configuration",
            beforeCaptureId: snapshot.captureId,
            afterCaptureId: snapshot.captureId,
            actions: [],
          }),
          mode,
          category,
          query,
          dimension: targetDim,
          truncated: false,
          anchors: Object.freeze([]),
        });
      }
      const cellSize =
        request.cellSize === undefined
          ? DEFAULT_COVERAGE_CELL_SIZE
          : boundedInteger(request.cellSize, "cellSize", 16, 256, DEFAULT_COVERAGE_CELL_SIZE);
      const coverageLimit = Math.min(limit, 16);
      const footprints =
        typeof deps.body.readFootprints === "function"
          ? deps.body.readFootprints()
          : [];
      let bounds: MinecraftSpatialCoverageBounds;
      if (request.bounds !== undefined) {
        if (typeof request.bounds !== "object" || request.bounds === null) {
          throw new TypeError("bounds must be an object with minX, maxX, minZ, maxZ");
        }
        const { minX, maxX, minZ, maxZ } = request.bounds;
        if (
          typeof minX !== "number" || !Number.isFinite(minX) ||
          typeof maxX !== "number" || !Number.isFinite(maxX) ||
          typeof minZ !== "number" || !Number.isFinite(minZ) ||
          typeof maxZ !== "number" || !Number.isFinite(maxZ)
        ) {
          throw new TypeError("bounds coordinates must be finite numbers");
        }
        if (minX > maxX || minZ > maxZ) {
          throw new TypeError("bounds must satisfy minX <= maxX and minZ <= maxZ");
        }
        if (maxX - minX > MAX_COVERAGE_SPAN_BLOCKS || maxZ - minZ > MAX_COVERAGE_SPAN_BLOCKS) {
          throw new TypeError(
            `bounds span must not exceed ${MAX_COVERAGE_SPAN_BLOCKS} blocks per axis`
          );
        }
        bounds = { minX, maxX, minZ, maxZ };
      } else {
        const refPoint = explicitCenter ?? effectiveFeet;
        if (refPoint !== null) {
          const halfSpan = boundedNumber(
            request.maxHorizontalDistance,
            "maxHorizontalDistance",
            1,
            MAX_COVERAGE_SPAN_BLOCKS / 2,
            DEFAULT_COVERAGE_RADIUS_BLOCKS
          );
          bounds = {
            minX: Math.floor(refPoint.x - halfSpan),
            maxX: Math.floor(refPoint.x + halfSpan),
            minZ: Math.floor(refPoint.z - halfSpan),
            maxZ: Math.floor(refPoint.z + halfSpan),
          };
        } else {
          const visitedExtent = isCrossDimension
            ? summarizeVisitedExtent(footprints, { dimension: targetDim })
            : null;
          if (visitedExtent === null) {
            return Object.freeze({
              ...capabilityResultBase(context, {
                status: "blocked",
                stopReason: isCrossDimension ? "no_reference_for_dimension" : "position_unreadable",
                summary: isCrossDimension
                  ? `spatial.query (coverage ${targetDim}): no visited positions recorded in ${targetDim} and neither bounds nor center was provided`
                  : "spatial.query (coverage): player position is unreadable and neither bounds nor center was provided",
                beforeCaptureId: snapshot.captureId,
                afterCaptureId: snapshot.captureId,
                actions: [],
              }),
              mode,
              category,
              query,
              dimension: targetDim,
              truncated: false,
              anchors: Object.freeze([]),
            });
          }
          const midX = Math.floor((visitedExtent.minX + visitedExtent.maxX) / 2);
          const midZ = Math.floor((visitedExtent.minZ + visitedExtent.maxZ) / 2);
          const extentHalf = Math.ceil(
            Math.max(
              visitedExtent.maxX - visitedExtent.minX,
              visitedExtent.maxZ - visitedExtent.minZ
            ) / 2
          ) + 64;
          const defaultHalfSpan = Math.min(
            MAX_COVERAGE_SPAN_BLOCKS / 2,
            Math.max(DEFAULT_COVERAGE_RADIUS_BLOCKS, extentHalf)
          );
          const halfSpan = boundedNumber(
            request.maxHorizontalDistance,
            "maxHorizontalDistance",
            1,
            MAX_COVERAGE_SPAN_BLOCKS / 2,
            defaultHalfSpan
          );
          bounds = {
            minX: Math.floor(midX - halfSpan),
            maxX: Math.floor(midX + halfSpan),
            minZ: Math.floor(midZ - halfSpan),
            maxZ: Math.floor(midZ + halfSpan),
          };
        }
      }
      const spatialPort = deps.spatial;
      const coverage = queryObservedCoverage({
        dimension: targetDim,
        bounds,
        hasObservedChunk: (cx, cz) => spatialPort.hasObservedChunk!(targetDim, cx, cz),
        footprints,
        referencePosition: effectiveFeet,
        cellSize,
        limit: coverageLimit,
      });
      return Object.freeze({
        ...capabilityResultBase(context, {
          status: "completed",
          stopReason: null,
          summary: formatObservedCoverageSummary(coverage, targetDim, {
            currentDimension: currentDim,
          }),
          beforeCaptureId: snapshot.captureId,
          afterCaptureId: snapshot.captureId,
          actions: [],
        }),
        mode,
        category,
        query,
        dimension: targetDim,
        truncated: coverage.truncated,
        anchors: Object.freeze([]),
        coverage,
      });
    }

    if (mode === "deepest" || mode === "farthest") {
      const excludeFluids = request.excludeFluids ?? true;
      if (typeof excludeFluids !== "boolean") {
        throw new TypeError("excludeFluids must be a boolean");
      }
      const footprints =
        typeof deps.body.readFootprints === "function"
          ? deps.body.readFootprints()
          : [];
      const refPoint =
        mode === "deepest"
          ? (explicitCenter ?? effectiveFeet)
          : (explicitOrigin ?? effectiveFeet);
      if (refPoint === null) {
        return Object.freeze({
          ...capabilityResultBase(context, {
            status: "blocked",
            stopReason: isCrossDimension ? "no_reference_for_dimension" : "position_unreadable",
            summary: isCrossDimension
              ? `spatial.query (${mode} ${targetDim}): cross-dimension query requires explicit ${mode === "deepest" ? "center" : "origin"} while in ${currentDim}`
              : `spatial.query (${mode}): player position is unreadable and no ${mode === "deepest" ? "center" : "origin"} was provided`,
            beforeCaptureId: snapshot.captureId,
            afterCaptureId: snapshot.captureId,
            actions: [],
          }),
          mode,
          category,
          query,
          dimension: targetDim,
          truncated: false,
          anchors: Object.freeze([]),
          points: Object.freeze([]),
        });
      }
      if (mode === "deepest") {
        const maxHorizontalDistance = boundedNumber(
          request.maxHorizontalDistance,
          "maxHorizontalDistance",
          1,
          512,
          64
        );
        const maxY =
          request.maxY === undefined
            ? undefined
            : boundedNumber(request.maxY, "maxY", -64, 320, 320);
        const res = queryDeepestFootprints(footprints, {
          dimension: targetDim,
          center: refPoint,
          maxHorizontalDistance,
          ...(maxY === undefined ? {} : { maxY }),
          excludeFluids,
          limit,
          ...(isCrossDimension ? {} : { readBlocks: (positions) => deps.body.readBlocks(positions) }),
        });
        const corridorEntries = corridorEntriesNear(deps, targetDim, refPoint, effectiveFeet);
        let deepestReachable: MinecraftSpatialDeepestReachable | null = null;
        let reachabilityPrefix = "";
        const diagnostics: string[] = [];
        if (
          typeof deps.spatial?.searchRouteCandidate === "function" &&
          effectiveFeet !== null
        ) {
          const DEPTH_PROBE_TOTAL_BUDGET_MS = 450;
          const DEPTH_PROBE_MIN_SECONDARY_MS = 25;
          const DEPTH_PROBE_MIN_FALLBACK_MS = 15;
          const DEPTH_PROBE_MAX_PREPARE_SECTIONS = 64;
          const probeClock = deps.now ?? Date.now;
          const probeDeadlineMs = probeClock() + DEPTH_PROBE_TOTAL_BUDGET_MS;
          const deepestVisited = res.points.find((pt) => pt.y < effectiveFeet.y - 0.5) ?? null;
          const runDepthProbe = (
            target: { readonly x: number; readonly y: number; readonly z: number },
            maxPrepareSections: number
          ) => {
            const remainingMs = Math.max(1, probeDeadlineMs - probeClock());
            return deps.spatial!.searchRouteCandidate!({
              dim: targetDim,
              body: {
                feet: { x: effectiveFeet.x, y: effectiveFeet.y, z: effectiveFeet.z },
                width: 0.6,
                height: 1.8,
                pose: "standing",
              },
              target,
              rules: createMinecraftNavigationRules(),
              arrival: { kind: "near", radius: 1.5, coordinates: "cell" },
              evidenceMode: "remembered",
              allowed: ["walk", "step", "drop"],
              budget: {
                maxNodes: 16_384,
                maxEdges: 163_840,
                maxSurfaceReads: 262_144,
                maxSections: 256,
                maxPrepareSections,
                maxSearchMs: Math.min(350, remainingMs),
                deadlineMs: probeDeadlineMs,
              },
              ...(request.signal === undefined ? {} : { signal: request.signal }),
              ...(deps.now === undefined ? {} : { clock: deps.now }),
            });
          };
          let probePrepareCap = DEPTH_PROBE_MAX_PREPARE_SECTIONS;
          const runDepthProbeWithFallback = async (target: {
            readonly x: number;
            readonly y: number;
            readonly z: number;
          }) => {
            try {
              return await runDepthProbe(target, probePrepareCap);
            } catch (error) {
              if (
                probePrepareCap === 0 ||
                request.signal?.aborted ||
                probeDeadlineMs - probeClock() < DEPTH_PROBE_MIN_FALLBACK_MS
              ) {
                throw error;
              }
              probePrepareCap = 0;
              diagnostics.push(
                `reachability probe retrying resident-only after prepare error: ${error instanceof Error ? error.message : String(error)}`
              );
              return runDepthProbe(target, 0);
            }
          };
          const verticalTarget = {
            x: Math.floor(effectiveFeet.x) + 0.5,
            y: -64,
            z: Math.floor(effectiveFeet.z) + 0.5,
          };
          const primaryTarget =
            deepestVisited !== null
              ? {
                  x: deepestVisited.position.x + 0.5,
                  y: deepestVisited.position.y,
                  z: deepestVisited.position.z + 0.5,
                }
              : verticalTarget;
          try {
            const probe = await runDepthProbeWithFallback(primaryTarget);
            if (request.signal?.aborted || probe.status === "CANCELLED") {
              return Object.freeze({
                ...capabilityResultBase(context, {
                  status: "cancelled",
                  stopReason: "cancelled",
                  summary: "spatial.query (deepest): cancelled during reachability probe",
                  beforeCaptureId: snapshot.captureId,
                  afterCaptureId: snapshot.captureId,
                  actions: [],
                }),
                mode,
                category,
                query,
                dimension: targetDim,
                truncated: res.truncated,
                anchors: Object.freeze([]),
                points: res.points,
                deepestReachable: null,
              });
            }
            if (probe.status === "FOUND" && deepestVisited !== null) {
              deepestReachable = Object.freeze({
                position: deepestVisited.position,
                y: deepestVisited.y,
                matchesDeepestVisited: true,
                probeStatus: probe.status,
              });
              reachabilityPrefix = `deepest_reachable=(${deepestVisited.position.x},${deepestVisited.position.y},${deepestVisited.position.z}) y=${deepestVisited.y} [reachable in remembered map via move.travel_to]; `;
            } else {
              let best = probe.deepestReachable ?? probe.prefix?.endpoint ?? (probe.status === "FOUND" ? probe.points?.at(-1) ?? null : null);
              let probeStatus = probe.status;
              // When the deepest visited point is unreachable and wall-time budget
              // remains, run an unbiased vertical-descent probe from current feet
              // so A* heuristic bias toward a sealed mine does not miss a deeper
              // reachable path in another direction.
              if (
                deepestVisited !== null &&
                !request.signal?.aborted &&
                probeDeadlineMs - probeClock() >= DEPTH_PROBE_MIN_SECONDARY_MS
              ) {
                const verticalProbe = await runDepthProbeWithFallback(verticalTarget);
                if (request.signal?.aborted || verticalProbe.status === "CANCELLED") {
                  return Object.freeze({
                    ...capabilityResultBase(context, {
                      status: "cancelled",
                      stopReason: "cancelled",
                      summary: "spatial.query (deepest): cancelled during reachability probe",
                      beforeCaptureId: snapshot.captureId,
                      afterCaptureId: snapshot.captureId,
                      actions: [],
                    }),
                    mode,
                    category,
                    query,
                    dimension: currentDim,
                    truncated: res.truncated,
                    anchors: Object.freeze([]),
                    points: res.points,
                    deepestReachable: null,
                  });
                }
                const verticalBest =
                  verticalProbe.deepestReachable ??
                  verticalProbe.prefix?.endpoint ??
                  (verticalProbe.status === "FOUND" ? verticalProbe.points?.at(-1) ?? null : null);
                if (
                  verticalBest !== null &&
                  (best === null || verticalBest.y < best.y - 0.05)
                ) {
                  best = verticalBest;
                }
              }
              if (best !== null && best.y < effectiveFeet.y - 0.5) {
                const pos = Object.freeze({
                  x: Math.floor(best.x),
                  y: Math.floor(best.y),
                  z: Math.floor(best.z),
                });
                deepestReachable = Object.freeze({
                  position: pos,
                  y: pos.y,
                  matchesDeepestVisited: false,
                  probeStatus,
                });
                const visitedNote =
                  deepestVisited === null
                    ? ""
                    : `; deepest visited (${deepestVisited.position.x},${deepestVisited.position.y},${deepestVisited.position.z}) unreachable (${probeStatus})`;
                reachabilityPrefix = `deepest_reachable=(${pos.x},${pos.y},${pos.z}) y=${pos.y} [reachable in remembered map via move.travel_to${visitedNote}]; `;
              } else if (deepestVisited !== null) {
                reachabilityPrefix = `deepest_reachable=none_below_current_y(${Math.floor(effectiveFeet.y)}) [deepest visited (${deepestVisited.position.x},${deepestVisited.position.y},${deepestVisited.position.z}) unreachable: ${probeStatus}]; `;
              }
            }
          } catch (error) {
            if (request.signal?.aborted) {
              return Object.freeze({
                ...capabilityResultBase(context, {
                  status: "cancelled",
                  stopReason: "cancelled",
                  summary: "spatial.query (deepest): cancelled during reachability probe",
                  beforeCaptureId: snapshot.captureId,
                  afterCaptureId: snapshot.captureId,
                  actions: [],
                }),
                mode,
                category,
                query,
                dimension: targetDim,
                truncated: res.truncated,
                anchors: Object.freeze([]),
                points: res.points,
                deepestReachable: null,
              });
            }
            diagnostics.push(
              `reachability probe skipped: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        }
        const shown = res.points
          .map((pt) => {
            const staleTag = pt.fromPriorSession
              ? " (prior_session)"
              : pt.stale
                ? " (stale)"
                : "";
            const entryTag =
              pt.upperEntry === undefined
                ? ""
                : ` entry=@(${pt.upperEntry.position.x},${pt.upperEntry.position.y},${pt.upperEntry.position.z})(${pt.upperEntry.horizontalDistance}m)`;
            const waypoints = pt.upperEntry?.waypoints ?? [];
            const via = waypoints.length === 0
              ? ""
              : ` via ${waypoints.map(({ x, y, z }) => `@(${x},${y},${z})`).join(", ")}`;
            return `(${pt.position.x},${pt.position.y},${pt.position.z}) y=${pt.y} h=${pt.horizontalDistance}m${entryTag}${via} [${pt.surfaceState}]${staleTag}`;
          })
          .join(", ");
        const corridorText = formatCorridorEntries(corridorEntries);
        const undergroundSummary = formatUndergroundVisitedSummary(footprints, {
          dimension: targetDim,
        });
        const undergroundText = undergroundSummary === null ? "" : `; ${undergroundSummary}`;
        const dimTag = isCrossDimension ? `${targetDim}, ` : "";
        const summary =
          res.points.length > 0
            ? `spatial.query (deepest, ${dimTag}radius=${maxHorizontalDistance}m${maxY === undefined ? "" : `, maxY=${maxY}`}): ${reachabilityPrefix}${res.points.length} visited point(s)${res.truncated ? " (truncated)" : ""} [${shown}]${corridorText}${undergroundText}`
            : reachabilityPrefix.length > 0
              ? `spatial.query (deepest, ${dimTag}radius=${maxHorizontalDistance}m): ${reachabilityPrefix}no visited grounded points found in ${targetDim}${corridorText}${undergroundText}`
              : `spatial.query (deepest, ${dimTag}radius=${maxHorizontalDistance}m): no visited grounded points found in ${targetDim}${corridorText}${undergroundText}`;
        return Object.freeze({
          ...capabilityResultBase(context, {
            status: "completed",
            stopReason: null,
            summary,
            beforeCaptureId: snapshot.captureId,
            afterCaptureId: snapshot.captureId,
            actions: [],
            diagnostics,
          }),
          mode,
          category,
          query,
          dimension: targetDim,
          truncated: res.truncated,
          anchors: Object.freeze([]),
          points: res.points,
          deepestReachable,
          ...(corridorEntries.length === 0
            ? {}
            : { corridorEntries: Object.freeze([...corridorEntries]) }),
        });
      }

      const direction = request.direction;
      if (direction === undefined || !FOOTPRINT_DIRECTIONS.has(direction)) {
        throw new TypeError(
          "direction is required for farthest mode (N, NE, E, SE, S, SW, W, NW or any)"
        );
      }
      const coneHalfAngleDeg = boundedNumber(
        request.coneHalfAngleDeg,
        "coneHalfAngleDeg",
        5,
        90,
        35
      );
      let yBand: { readonly min?: number; readonly max?: number } | undefined;
      if (request.yBand !== undefined) {
        if (typeof request.yBand !== "object" || request.yBand === null) {
          throw new TypeError("yBand must be an object");
        }
        const min =
          request.yBand.min === undefined
            ? undefined
            : boundedNumber(request.yBand.min, "yBand.min", -64, 320, -64);
        const max =
          request.yBand.max === undefined
            ? undefined
            : boundedNumber(request.yBand.max, "yBand.max", -64, 320, 320);
        if (min !== undefined && max !== undefined && min > max) {
          throw new TypeError("yBand.min must be <= yBand.max");
        }
        yBand = {
          ...(min === undefined ? {} : { min }),
          ...(max === undefined ? {} : { max }),
        };
      }
      const res = queryFarthestFootprints(footprints, {
        dimension: targetDim,
        origin: refPoint,
        direction,
        coneHalfAngleDeg,
        ...(yBand === undefined ? {} : { yBand }),
        excludeFluids,
        limit,
        ...(isCrossDimension ? {} : { readBlocks: (positions) => deps.body.readBlocks(positions) }),
      });
      const shown = res.points
        .map((pt) => {
          const staleTag = pt.fromPriorSession
            ? " (prior_session)"
            : pt.stale
              ? " (stale)"
              : "";
          const frontierTag = pt.adjacentUnknown === true ? " frontier" : "";
          return `(${pt.position.x},${pt.position.y},${pt.position.z}) along=${pt.along}m lat=${pt.lateral}m [${pt.surfaceState}${frontierTag}]${staleTag}`;
        })
        .join(", ");
      const dimTag = isCrossDimension ? `${targetDim} ` : "";
      const summary =
        res.points.length > 0
          ? `spatial.query (farthest ${dimTag}${direction}): ${res.points.length} visited point(s)${res.truncated ? " (truncated)" : ""} [${shown}]`
          : `spatial.query (farthest ${dimTag}${direction}): no visited grounded points found in ${targetDim}`;
      return Object.freeze({
        ...capabilityResultBase(context, {
          status: "completed",
          stopReason: null,
          summary,
          beforeCaptureId: snapshot.captureId,
          afterCaptureId: snapshot.captureId,
          actions: [],
        }),
        mode,
        category,
        query,
        dimension: targetDim,
        truncated: res.truncated,
        anchors: Object.freeze([]),
        points: res.points,
      });
    }

    if (
      deps.spatial?.createScope === undefined ||
      deps.spatial?.searchAnchors === undefined
    ) {
      return Object.freeze({
        ...capabilityResultBase(context, {
          status: "unavailable",
          stopReason: "spatial_unavailable",
          summary: "spatial memory is unavailable in this adapter configuration",
          beforeCaptureId: snapshot.captureId,
          afterCaptureId: snapshot.captureId,
          actions: [],
        }),
        mode,
        category,
        query,
        dimension: targetDim,
        truncated: false,
        anchors: Object.freeze([]),
      });
    }

    const scope = deps.spatial.createScope(targetDim);
    const anchorCenter = explicitCenter ?? effectiveFeet;
    const searchQuery = query ?? (category !== "all" ? category : undefined);
    const raw = await deps.spatial.searchAnchors(
      {
        scope,
        ...(searchQuery === undefined ? {} : { query: searchQuery }),
        ...(anchorCenter === null ? {} : { center: [anchorCenter.x, anchorCenter.y, anchorCenter.z] }),
        ...(category === "all" ? {} : { category }),
        ...(maxDistance === null ? {} : { maxDistance }),
        ...(minCount === null || minCount <= 1 ? {} : { minCount }),
        limit: 64,
      },
      {
        scope: {
          type: "agent",
          agentId: context.scope.ownerId ?? "minecraft-adapter",
        },
        spatialScope: scope,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      }
    );

    const filtered: MinecraftSpatialQueryAnchor[] = [];
    for (const anchor of raw.anchors) {
      if (anchor.coordinates.length < 3) continue;
      if (category !== "all" && anchor.category !== category) continue;
      const pos = Object.freeze({
        x: Math.floor(anchor.coordinates[0]!),
        y: Math.floor(anchor.coordinates[1]!),
        z: Math.floor(anchor.coordinates[2]!),
      });
      const dist =
        anchorCenter === null
          ? null
          : roundDistance(
              distance(anchorCenter, { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 })
            );
      if (maxDistance !== null && dist !== null && dist > maxDistance) continue;
      const { approximateRadius, observedCount, patchCount, span, note } = anchor;
      if (minCount !== null && minCount > 1 && (observedCount ?? 1) < minCount) continue;
      const base = {
        category: anchor.category,
        label: anchor.label,
        distance: dist,
        observedAt: anchor.observedAt,
        stale: anchor.stale === true,
        ...(anchor.origin === undefined ? {} : { origin: anchor.origin }),
      };
      if (approximateRadius !== undefined && approximateRadius > 0) {
        const count = observedCount ?? patchCount ?? 1;
        const spanObject = span !== undefined && span.length >= 3
          ? Object.freeze({ x: span[0], y: span[1], z: span[2] })
          : Object.freeze({ x: 1, y: 1, z: 1 });
        filtered.push(Object.freeze({
          ...base,
          precision: "approximate",
          approximateCenter: pos,
          samplePosition: pos,
          approximateRadius,
          observedCount: count,
          patchCount: count,
          span: spanObject,
          note: note ?? "Area reference only. Move nearby and verify exact blocks with live view or world.inspect_box.",
        }));
      } else {
        filtered.push(Object.freeze({
          ...base,
          position: pos,
          ...(observedCount === undefined ? {} : { observedCount }),
          ...(note === undefined ? {} : { note }),
        }));
      }
    }

    const clusters: Array<{
      anchor: MinecraftSpatialQueryAnchor;
      positions: MinecraftBlockPosition[];
      indices: number[];
    }> = [];
    for (const [index, anchor] of filtered.entries()) {
      const { position } = anchor;
      if (position === undefined) continue;
      const cluster = clusters.find((candidate) =>
        candidate.anchor.category === anchor.category &&
        candidate.anchor.label === anchor.label &&
        candidate.anchor.stale === anchor.stale &&
        candidate.anchor.origin === anchor.origin &&
        distance(candidate.positions[0]!, position) <= ANCHOR_CLUSTER_RADIUS
      );
      if (cluster === undefined) {
        clusters.push({ anchor, positions: [position], indices: [index] });
      } else {
        cluster.positions.push(position);
        cluster.indices.push(index);
      }
    }
    const representatives: Array<MinecraftSpatialQueryAnchor | undefined> = [...filtered];
    for (const { anchor, positions, indices } of clusters) {
      if (positions.length < MIN_DENSE_ANCHORS) continue;
      const [first, ...rest] = indices;
      representatives[first!] = Object.freeze({
        ...anchor,
        note: `Cluster of ${positions.length} matching anchors (observed span ${summarizeBlockSpan(positions).text}).`,
      });
      for (const index of rest) representatives[index] = undefined;
    }
    let anchorPreview = representatives.filter((anchor) => anchor !== undefined);
    if (anchorPreview.length < filtered.length && anchorPreview.length > limit) {
      const firstByLabel = new Map<string, MinecraftSpatialQueryAnchor>();
      const rest: MinecraftSpatialQueryAnchor[] = [];
      for (const anchor of anchorPreview) {
        const key = `${anchor.category}:${anchor.label}`;
        if (firstByLabel.has(key)) rest.push(anchor);
        else firstByLabel.set(key, anchor);
      }
      anchorPreview = [...firstByLabel.values(), ...rest];
    }

    const truncated = raw.truncated || anchorPreview.length > limit;
    let totalMatched = filtered.length;
    let totalIsExact = !raw.truncated;
    let labelCounts: readonly MinecraftSpatialAnchorCount[] = countAnchorLabels(filtered);
    const backendTotal = raw.totalMatched;
    const globalCounts = raw.labelCounts;
    const preFiltered = raw.preFiltered === true;
    // Legacy ports can return totals that include anchors excluded by local filters.
    const hasGlobalCounts =
      raw.truncated &&
      (maxDistance === null || preFiltered) &&
      (minCount === null || minCount <= 1 || preFiltered) &&
      backendTotal !== undefined &&
      globalCounts !== undefined;
    if (hasGlobalCounts) {
      if (category === "all" || preFiltered) {
        totalMatched = backendTotal;
        totalIsExact = true;
        labelCounts = globalCounts;
      } else {
        const categoryCounts = globalCounts.filter((entry) => entry.category === category);
        const countedLabels = new Set(categoryCounts.map(({ label }) => label));
        // The global top 16 can omit labels from this category. Include any
        // additional labels seen in the preview without counting them twice.
        labelCounts = [
          ...categoryCounts,
          ...labelCounts.filter(({ label }) => !countedLabels.has(label)),
        ].sort(compareAnchorLabelCounts);
        totalMatched = labelCounts.reduce((total, entry) => total + entry.count, 0);
        totalIsExact = globalCounts.reduce((total, entry) => total + entry.count, 0) === backendTotal;
      }
    }
    const countsText = labelCounts.slice(0, 6).map(({ category: entryCategory, label, count }) => {
      const exact = totalIsExact || (hasGlobalCounts && globalCounts.some((entry) =>
        entry.category === entryCategory && entry.label === label
      ));
      return `${label}${exact ? "=" : ">="}${count}`;
    }).join(", ");
    const matchesText = `${totalIsExact ? "" : "at least "}${totalMatched} matched${truncated ? " (truncated)" : ""}`;
    const anchors = anchorPreview.slice(0, limit);
    const spatial = deps.spatial;
    let cancelled = request.signal?.aborted === true;
    if (!cancelled && (query !== null || category !== "all") && effectiveFeet !== null &&
      typeof spatial?.searchRouteCandidate === "function" &&
      (request.center === undefined || distance(effectiveFeet, request.center) <= 2) && anchors.length > 0) {
      const searchRouteCandidate = spatial.searchRouteCandidate.bind(spatial);
      const probeClock = deps.now ?? Date.now;
      const probeDeadlineMs = probeClock() + 350;
      const body = { feet: { x: effectiveFeet.x, y: effectiveFeet.y, z: effectiveFeet.z }, width: 0.6, height: 1.8, pose: "standing" as const };
      const rules = createMinecraftNavigationRules();
      for (const [index, anchor] of anchors.slice(0, 4).entries()) {
        if (probeDeadlineMs - probeClock() < 15) break;
        const block = anchor.position ?? anchor.samplePosition ?? anchor.approximateCenter!;
        const target = { x: block.x + 0.5, y: block.y, z: block.z + 0.5 };
        const runProbe = async (maxPrepareSections: number) => searchRouteCandidate({
          dim: targetDim,
          body,
          target,
          rules,
          arrival: { kind: "near", radius: 2.5, coordinates: "cell" },
          evidenceMode: "remembered",
          allowed: ["walk", "step", "drop", "jump", "ladder"],
          budget: {
            maxNodes: 2_048,
            maxEdges: 20_480,
            maxSurfaceReads: 32_768,
            maxSections: 96,
            maxPrepareSections,
            maxSearchMs: Math.min(90, Math.max(1, probeDeadlineMs - probeClock())),
            deadlineMs: probeDeadlineMs,
          },
          ...(request.signal === undefined ? {} : { signal: request.signal }),
          ...(deps.now === undefined ? {} : { clock: deps.now }),
        });
        const probe = await runProbe(index === 0 ? 48 : 16).catch(async () => {
          if (request.signal?.aborted || probeDeadlineMs - probeClock() < 15) return undefined;
          return runProbe(0).catch(() => undefined);
        });
        cancelled = request.signal?.aborted === true || probe?.status === "CANCELLED";
        if (cancelled) break;
        if (probe === undefined) continue;
        const reachable = probe.status === "FOUND";
        const prefix = probe.prefix;
        const end = reachable ? probe.points?.at(-1) ?? effectiveFeet : prefix != null && !prefix.atStart ? prefix.endpoint : undefined;
        if (end === undefined) continue;
        anchors[index] = Object.freeze({
          ...anchor,
          nearestFrontier: Object.freeze({
            position: Object.freeze({ x: Math.floor(end.x), y: Math.floor(end.y), z: Math.floor(end.z) }),
            remainingDistance: roundDistance(reachable ? distance(end, target) : prefix!.distanceToTarget),
            status: reachable ? "reachable" : "frontier",
          }),
        });
      }
    }
    if (cancelled) {
      return Object.freeze({
        ...capabilityResultBase(context, {
          status: "cancelled",
          stopReason: "cancelled",
          summary: "spatial.query (anchors): cancelled during reachability probe",
          beforeCaptureId: snapshot.captureId,
          afterCaptureId: snapshot.captureId,
          actions: [],
        }),
        mode,
        category,
        query,
        dimension: targetDim,
        truncated,
        anchors: Object.freeze([]),
      });
    }
    const summaryLimit = request.limit === undefined ? 8 : limit;
    const shownAnchors = anchors.slice(0, summaryLimit);
    // Objective, read-only corridor proximity for underground/resource anchors.
    const corridorNotes = new Map<string, string>();
    const corridorProximityByKey = new Map<
      string,
      NonNullable<MinecraftSpatialQueryAnchor["nearestCorridor"]>
    >();
    if (typeof deps.spatial?.queryNearestCorridor === "function") {
      const reference = effectiveFeet === null
        ? undefined
        : { x: Math.floor(effectiveFeet.x), y: Math.floor(effectiveFeet.y), z: Math.floor(effectiveFeet.z) };
      for (const anchor of shownAnchors) {
        const position = anchor.position ?? anchor.samplePosition ?? anchor.approximateCenter;
        if (position === undefined) continue;
        if (anchor.category !== "resource" && (effectiveFeet === null || position.y >= effectiveFeet.y - 4)) {
          continue;
        }
        const proximity = deps.spatial.queryNearestCorridor({
          dim: targetDim,
          target: position,
          ...(reference === undefined ? {} : { reference }),
          maxRadius: 16,
        });
        if (proximity === null) continue;
        const connected: "yes" | "no" | "unknown" = proximity.connectedFromReference === true
          ? "yes"
          : proximity.connectedFromReference === false
            ? "no"
            : "unknown";
        const key = `${position.x},${position.y},${position.z}`;
        const roundedDist = roundDistance(proximity.distance);
        corridorProximityByKey.set(
          key,
          Object.freeze({
            nearestPoint: Object.freeze({
              x: proximity.nearestPoint.x,
              y: proximity.nearestPoint.y,
              z: proximity.nearestPoint.z,
            }),
            distance: roundedDist,
            connectedFromReference: connected,
          })
        );
        corridorNotes.set(
          key,
          ` nearestCorridor=@(${proximity.nearestPoint.x},${proximity.nearestPoint.y},${proximity.nearestPoint.z}) ${roundedDist}m (connected_from_self=${connected})`
        );
      }
    }
    const enrichedAnchors = corridorProximityByKey.size === 0
      ? anchors
      : anchors.map((anchor) => {
          const pos = anchor.position ?? anchor.samplePosition ?? anchor.approximateCenter;
          if (pos === undefined) return anchor;
          const nearestCorridor = corridorProximityByKey.get(`${pos.x},${pos.y},${pos.z}`);
          return nearestCorridor === undefined
            ? anchor
            : Object.freeze({ ...anchor, nearestCorridor });
        });
    const containerLedgerNotes = new Map<string, string>();
    if (typeof deps.body.readContainerFacts === "function") {
      const shownContainerKeys = new Set(
        shownAnchors
          .filter((anchor) => anchor.category === "container" && anchor.position !== undefined)
          .map((anchor) => `${anchor.position!.x},${anchor.position!.y},${anchor.position!.z}`)
      );
      if (shownContainerKeys.size > 0) {
        const matchingFacts = deps.body
          .readContainerFacts()
          .filter(
            (fact) =>
              fact.dimension === targetDim &&
              shownContainerKeys.has(`${fact.position.x},${fact.position.y},${fact.position.z}`)
          );
        const removedKeys = new Set<string>();
        if (!isCrossDimension && matchingFacts.length > 0 && typeof deps.body.readBlocks === "function") {
          const read = deps.body.readBlocks(matchingFacts.map((fact) => fact.position)).facts;
          for (let index = 0; index < matchingFacts.length; index += 1) {
            const observed = read[index];
            if (
              observed?.status === "observed" &&
              observed.block !== null &&
              !isRememberedContainerStillPresent(matchingFacts[index]!.blockName, observed.block)
            ) {
              const p = matchingFacts[index]!.position;
              removedKeys.add(`${p.x},${p.y},${p.z}`);
            }
          }
        }
        for (const fact of matchingFacts) {
          const key = `${fact.position.x},${fact.position.y},${fact.position.z}`;
          if (removedKeys.has(key)) continue;
          const totals = new Map<string, number>();
          for (const slot of fact.slots) {
            if (slot.namespace !== "window" || slot.item === null || slot.item.count <= 0) continue;
            totals.set(slot.item.name, (totals.get(slot.item.name) ?? 0) + slot.item.count);
          }
          const ranked = [...totals.entries()].sort(
            (left, right) => right[1] - left[1] || left[0].localeCompare(right[0])
          );
          const unverified = fact.fromPriorSession === true || fact.stale;
          const provenance = fact.fromPriorSession === true
            ? " (prior_session)"
            : fact.stale
              ? " (stale)"
              : "";
          const prefix = unverified ? "remembered" : "stored";
          if (ranked.length > 0) {
            const previewItems = ranked
              .slice(0, 3)
              .map(([name, count]) => `${name} x${count}`)
              .join(", ");
            const more = ranked.length > 3 ? `, +${ranked.length - 3}` : "";
            containerLedgerNotes.set(key, ` [${prefix}: ${previewItems}${more}${provenance}]`);
          } else if (fact.confirmedEmpty) {
            containerLedgerNotes.set(key, ` [${prefix}: empty${provenance}]`);
          }
        }
      }
    }
    const corridorKeywords =
      query !== null && CORRIDOR_QUERY_KEYWORDS.test(query);
    const anchorCorridorEntries =
      corridorKeywords && effectiveFeet !== null
        ? corridorEntriesNear(deps, targetDim, effectiveFeet)
        : [];
    const corridorRecallText = formatCorridorEntries(anchorCorridorEntries);
    const snapshotCapturedAt = snapshot.capturedAt;
    const shown = shownAnchors
      .map((anchor) => {
        const { x, y, z } = anchor.position ?? anchor.samplePosition ?? anchor.approximateCenter!;
        const offset = anchorCenter === null || anchor.distance === null ? "" : formatRelativeBlockOffset(
          x + 0.5 - anchorCenter.x,
          z + 0.5 - anchorCenter.z,
          y - Math.floor(anchorCenter.y),
        );
        const distText = anchor.distance === null ? "" : ` ${anchor.distance}m${offset ? ` ${offset}` : ""}`;
        const nf = anchor.nearestFrontier;
        const frontierText = nf === undefined ? "" : nf.status === "reachable"
          ? ` [reachable @(${nf.position.x},${nf.position.y},${nf.position.z})]`
          : ` [frontier=@(${nf.position.x},${nf.position.y},${nf.position.z}) rem=${nf.remainingDistance}m]`;
        const originText = anchor.origin === "self_placed" ? " [self-placed]" : "";
        const ledgerText = anchor.position !== undefined && anchor.category === "container"
          ? (containerLedgerNotes.get(`${x},${y},${z}`) ?? "")
          : "";
        const staleText = anchor.stale ? " (stale)" : "";
        const corridorText = corridorNotes.get(`${x},${y},${z}`) ?? "";
        const isTrackedMob = anchor.note?.includes("last-seen mobile entity") === true;
        const mobAgeText = isTrackedMob
          ? (() => {
              const ageSec = Math.max(0, Math.round((snapshotCapturedAt - anchor.observedAt) / 1000));
              const ageLabel =
                ageSec < 60
                  ? `${ageSec}s ago`
                  : ageSec < 3600
                    ? `${Math.round(ageSec / 60)}m ago`
                    : `${Math.round(ageSec / 3600)}h ago`;
              const countPrefix =
                anchor.observedCount !== undefined && anchor.observedCount > 1
                  ? `x${anchor.observedCount}, `
                  : "";
              return ` [${countPrefix}seen ${ageLabel}]`;
            })()
          : "";
        const biomeMatch = anchor.note?.match(/(?:^|;\s*)near observed biome ([a-z0-9_]+)/i);
        const biomeTag = biomeMatch !== null && biomeMatch !== undefined ? ` [biome~${biomeMatch[1]}]` : "";
        if (anchor.position !== undefined) {
          return `${anchor.label}@(${x},${y},${z})${distText}${mobAgeText}${biomeTag}${frontierText}${originText}${ledgerText}${staleText}${corridorText}`;
        }
        const radius = anchor.approximateRadius!;
        const count = anchor.observedCount ?? anchor.patchCount ?? 1;
        const { span } = anchor;
        const kind = radius >= 16 ? "patch" : "vein";
        const spanText = span === undefined ? "" : `, span ${span.x}x${span.y}x${span.z}m`;
        const scaleTag = count === 1 ? "[single=1, 1x1x1m]" : `[${kind}=${count}${spanText}]`;
        return `${anchor.label}~near(${x},${y},${z})±${radius}m${scaleTag}${biomeTag}${distText}${frontierText}${originText}${staleText}${corridorText}`;
      })
      .join(", ");
    const moreAnchors = anchors.length > shownAnchors.length
      ? `, +${anchors.length - shownAnchors.length} more`
      : "";
    const filterLabel = `${isCrossDimension ? `${targetDim}, ` : ""}${category}${query === null ? "" : `, "${query}"`}`;
    const shaftHint =
      anchors.length === 0 &&
      query !== null &&
      CORRIDOR_QUERY_KEYWORDS.test(query)
        ? ' (anchors index observed stations/beds/containers/ores only; use mode: "deepest" for lowest visited shaft/cave points or mode: "farthest" with direction for tunnel endpoints)'
        : "";
    const unmatchedTargets =
      anchors.length > 0 && query !== null
        ? findUnmatchedExplicitQueryTargets(query, anchors, labelCounts)
        : [];
    const unmatchedPrefix =
      unmatchedTargets.length > 0
        ? `(0 direct matches for: ${unmatchedTargets.join(", ")}) `
        : "";
    const preview =
      anchors.length > 0
        ? `${unmatchedPrefix}${anchors.length} observed anchor(s), ${matchesText} [${shown}${moreAnchors}]`
        : totalMatched > 0
          ? `${matchesText}, no anchors in preview`
          : `no observed anchors found in ${targetDim}${truncated ? " (truncated)" : ""}${shaftHint}`;
    const fungusBiomeHint = shownAnchors.some(
      (anchor) => anchor.label === "warped_fungus" || anchor.label === "crimson_fungus"
    )
      ? "; note: lone warped_fungus/crimson_fungus can spawn naturally in the other Nether forest (confirm forest biome via warped_nylium/crimson_nylium, *_stem, or self.biome)"
      : "";
    const approximateHint = anchors.some((anchor) => anchor.precision === "approximate")
      ? "; note: ~near(x,y,z)±Rm shows samplePosition=(x,y,z) (closest remembered member block in that area — do NOT pass approximateCenter to block.mine/container.open without live verification; target samplePosition with move.travel_to using reach-block or arrival.allowFrontier: true, then verify live; [single=1] = isolated single block, [patch=N]/[vein=N] = multi-block cluster)"
      : "";
    const trackedMobOverview =
      query === null && category === "all" && typeof deps.spatial?.summarizeTrackedMobs === "function"
        ? deps.spatial.summarizeTrackedMobs(targetDim)
        : [];
    const trackedMobHint =
      trackedMobOverview.length > 0
        ? `; remembered mobs (query by species): ${trackedMobOverview
            .slice(0, 6)
            .map(({ label, count }) => `${label}=${count}`)
            .join(", ")}${trackedMobOverview.length > 6 ? `, +${trackedMobOverview.length - 6} more` : ""}`
        : "";
    // Lead with corridor recall so downstream summary truncation cannot clip the
    // measured shaft bottoms behind a long anchor list.
    const corridorLead = corridorRecallText === "" ? "" : `${corridorRecallText.slice(2)}; `;
    const summary = `spatial.query (${filterLabel}): ${corridorLead}${preview}${countsText === "" ? "" : `, counts: ${countsText}`}${trackedMobHint}${fungusBiomeHint}${approximateHint}`;

    return Object.freeze({
      ...capabilityResultBase(context, {
        status: "completed",
        stopReason: null,
        summary,
        beforeCaptureId: snapshot.captureId,
        afterCaptureId: snapshot.captureId,
        actions: [],
      }),
      mode,
      category,
      query,
      dimension: targetDim,
      truncated,
      anchors: Object.freeze(enrichedAnchors),
      ...(anchorCorridorEntries.length === 0
        ? {}
        : { corridorEntries: Object.freeze([...anchorCorridorEntries]) }),
    });
  } catch (error) {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status: "rejected",
        stopReason: "invalid_input",
        summary: error instanceof Error ? error.message : String(error),
        beforeCaptureId: snapshot?.captureId ?? null,
        afterCaptureId: snapshot?.captureId ?? null,
        actions: [],
      }),
      mode: "anchors",
      category: "all",
      query: null,
      dimension: snapshot?.dimension ?? context.scope.dimension,
      truncated: false,
      anchors: Object.freeze([]),
    });
  }
}

export const MAX_INSPECT_BOX_CELLS = 1024;
export const MAX_INSPECT_BOX_DISTANCE = 24;
export const INSPECT_BOX_VOLUME_EXAMPLES =
  `10x10x10 = 1000, room 12x8x10 = 960, or narrow corridor slice 4x4x64 = ${MAX_INSPECT_BOX_CELLS}`;

export function formatInspectBoxSwapHint(min: MinecraftBlockPosition, max: MinecraftBlockPosition): string {
  return `swap to min={x:${Math.min(min.x, max.x)},y:${Math.min(min.y, max.y)},z:${Math.min(min.z, max.z)}}` +
    `, max={x:${Math.max(min.x, max.x)},y:${Math.max(min.y, max.y)},z:${Math.max(min.z, max.z)}}`;
}

const MAX_VERIFIED_VIEW_CELLS = 128;
const INSPECT_NOTABLE_BLOCKS = /(?:_ore|_planks|_fence|_fence_gate|_stairs|_door)$|^(?:ancient_debris|obsidian|crying_obsidian|lava|water|spawner|rail|powered_rail|detector_rail|activator_rail|cobweb|ladder|scaffolding|nether_wart|bookshelf|chiseled_bookshelf|bee_nest|beehive|tnt|powder_snow|torch|wall_torch|soul_torch|soul_wall_torch|lantern|soul_lantern)$/;

function isInspectNotableBlock(rawName: string): boolean {
  const name = rawName.toLowerCase().replace(/^minecraft:/, "");
  return (
    INSPECT_NOTABLE_BLOCKS.test(name) ||
    CROP_MAX_AGE[name] !== undefined ||
    name === "farmland" ||
    name === "pitcher_crop" ||
    name === "torchflower_crop" ||
    STATION_BLOCKS.has(name) ||
    isContainerAnchorBlock(name) ||
    isPlaceFixtureBlock(name)
  );
}
const INSPECT_PROPERTY_KEYS: ReadonlySet<string> = new Set([
  "age",
  "moisture",
  "lit",
  "open",
  "facing",
  "eye",
  "half",
  "axis",
  "level",
  "waterlogged",
  "occupied",
  "powered",
  "part",
  "type",
  "shape",
]);

function filterInspectProperties(
  raw: Readonly<Record<string, unknown>> | null
): Readonly<Record<string, string | number | boolean>> | undefined {
  if (raw === null) return undefined;
  const out: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (!INSPECT_PROPERTY_KEYS.has(key)) continue;
    if (
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      out[key] = value;
      count += 1;
    }
  }
  return count > 0 ? Object.freeze(out) : undefined;
}

function boxKey(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

function summarizeBlockSpan(coords: readonly MinecraftBlockPosition[]) {
  const xs = coords.map(({ x }) => x);
  const ys = coords.map(({ y }) => y);
  const zs = coords.map(({ z }) => z);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const minZ = Math.min(...zs);
  const maxZ = Math.max(...zs);
  return {
    maxY,
    text: `x=${minX}..${maxX},y=${minY}..${maxY},z=${minZ}..${maxZ} ` +
      `${maxX - minX + 1}x${maxY - minY + 1}x${maxZ - minZ + 1}`,
  };
}

/**
 * Selects up to `limit` representative positions from an already distance-sorted
 * list using greedy farthest-point sampling seeded by the nearest item.
 * Preserves the nearest anchor first while spreading subsequent samples across
 * the inspected region instead of clustering adjacent cells.
 */
function selectDispersedPositionSamples<T extends { readonly position: MinecraftBlockPosition }>(
  sortedItems: readonly T[],
  limit: number
): readonly T[] {
  if (limit <= 0) return [];
  if (sortedItems.length <= limit) return sortedItems;
  const selected: T[] = [sortedItems[0]!];
  const chosen = new Set<number>([0]);
  while (selected.length < limit) {
    let bestIndex = -1;
    let bestMinDistSq = -1;
    let bestSumDistSq = -1;
    for (let index = 1; index < sortedItems.length; index += 1) {
      if (chosen.has(index)) continue;
      const candidate = sortedItems[index]!.position;
      let minDistSq = Infinity;
      let sumDistSq = 0;
      for (const picked of selected) {
        const dx = candidate.x - picked.position.x;
        const dy = candidate.y - picked.position.y;
        const dz = candidate.z - picked.position.z;
        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq < minDistSq) minDistSq = distSq;
        sumDistSq += distSq;
      }
      if (
        minDistSq > bestMinDistSq ||
        (minDistSq === bestMinDistSq && sumDistSq > bestSumDistSq)
      ) {
        bestMinDistSq = minDistSq;
        bestSumDistSq = sumDistSq;
        bestIndex = index;
      }
    }
    if (bestIndex < 0) break;
    chosen.add(bestIndex);
    selected.push(sortedItems[bestIndex]!);
  }
  return selected;
}

/**
 * Bounded region inspection using 3D DDA (`isBlockVisuallyObserved`) over
 * at most 512 integer cells with a center within 24 blocks of the player's eyes.
 * Partial blocks can let sight through their voxel. Loaded cells blocked
 * behind opaque terrain return `occluded` without a block name or properties.
 */
export function inspectBox(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftInspectBoxRequest
): MinecraftInspectBoxResult {
  const context = createCapabilityContext(deps.body, deps);
  let snapshot: ReturnType<MinecraftCapabilityDependencies["body"]["captureSnapshot"]> | null = null;
  const fallbackCoord: MinecraftBlockPosition = Object.freeze({ x: 0, y: 0, z: 0 });
  try {
    const { min, max } = request;
    assertBlockPosition(min, "min");
    assertBlockPosition(max, "max");
    if (min.x > max.x || min.y > max.y || min.z > max.z) {
      throw new TypeError(
        `min coordinates must be <= max coordinates on every axis; ${formatInspectBoxSwapHint(min, max)}`
      );
    }
    const dx = max.x - min.x + 1;
    const dy = max.y - min.y + 1;
    const dz = max.z - min.z + 1;
    const total = dx * dy * dz;
    if (total > MAX_INSPECT_BOX_CELLS) {
      throw new TypeError(
        `inspect box volume ${total} (${dx}x${dy}x${dz}) exceeds maximum ${MAX_INSPECT_BOX_CELLS} cells ` +
        `(e.g. ${INSPECT_BOX_VOLUME_EXAMPLES})`
      );
    }
    if (
      request.includeEmpty !== undefined &&
      typeof request.includeEmpty !== "boolean"
    ) {
      throw new TypeError("includeEmpty must be a boolean");
    }
    if (
      request.includeProperties !== undefined &&
      typeof request.includeProperties !== "boolean"
    ) {
      throw new TypeError("includeProperties must be a boolean");
    }
    const includeEmpty = request.includeEmpty ?? true;
    const includeProperties = request.includeProperties ?? true;

    snapshot = deps.body.captureSnapshot({ includeNotableBlocks: false });
    const feet = feetOf(snapshot);
    if (feet === null) {
      return Object.freeze({
        ...capabilityResultBase(context, {
          status: "blocked",
          stopReason: "position_unreadable",
          summary: "cannot inspect box because player position is unreadable",
          beforeCaptureId: snapshot.captureId,
          afterCaptureId: snapshot.captureId,
          actions: [],
        }),
        min: request.min,
        max: request.max,
        dimension: snapshot.dimension,
        counts: Object.freeze({
          total,
          observed: 0,
          empty: 0,
          occluded: 0,
          notLoaded: 0,
        }),
        cells: Object.freeze([]),
      });
    }
    const eye = finiteVec3(jsonValue(snapshot, "self.eye_position", "minecraft.vec3.v1")) ??
      { x: feet.x, y: feet.y + 1.62, z: feet.z };
    const center = {
      x: (request.min.x + request.max.x + 1) / 2,
      y: (request.min.y + request.max.y + 1) / 2,
      z: (request.min.z + request.max.z + 1) / 2,
    };
    const centerDistance = distance(eye, center);
    if (centerDistance > MAX_INSPECT_BOX_DISTANCE) {
      return Object.freeze({
        ...capabilityResultBase(context, {
          status: "blocked",
          stopReason: "out_of_range",
          summary: `inspect box center is ${centerDistance.toFixed(1)}m away (limit ${MAX_INSPECT_BOX_DISTANCE}m)`,
          beforeCaptureId: snapshot.captureId,
          afterCaptureId: snapshot.captureId,
          actions: [],
        }),
        min: request.min,
        max: request.max,
        dimension: snapshot.dimension,
        counts: Object.freeze({
          total,
          observed: 0,
          empty: 0,
          occluded: 0,
          notLoaded: 0,
        }),
        cells: Object.freeze([]),
      });
    }

    const positions: MinecraftBlockPosition[] = [];
    for (let y = request.min.y; y <= request.max.y; y += 1) {
      for (let x = request.min.x; x <= request.max.x; x += 1) {
        for (let z = request.min.z; z <= request.max.z; z += 1) {
          positions.push(Object.freeze({ x, y, z }));
        }
      }
    }

    const cache = new Map<string, MinecraftBlockReadFact>();
    for (let offset = 0; offset < positions.length; offset += MAX_BLOCK_READS) {
      const batch = positions.slice(offset, offset + MAX_BLOCK_READS);
      const read = deps.body.readBlocks(batch);
      for (const fact of read.facts) {
        cache.set(boxKey(fact.position.x, fact.position.y, fact.position.z), fact);
      }
    }

    const readFact = (x: number, y: number, z: number) => {
      const key = boxKey(x, y, z);
      let fact = cache.get(key);
      if (fact === undefined) {
        const fetched = deps.body.readBlocks([{ x, y, z }]).facts[0];
        if (fetched !== undefined) {
          cache.set(key, fetched);
          fact = fetched;
        }
      }
      return fact?.status === "observed" ? fact : null;
    };

    const readName = (x: number, y: number, z: number) => readFact(x, y, z)?.block ?? null;
    const readProperties = (x: number, y: number, z: number) => readFact(x, y, z)?.properties ?? null;
    const ex = Math.floor(eye.x);
    const ey = Math.floor(eye.y);
    const ez = Math.floor(eye.z);
    const eyeName = readName(ex, ey, ez);
    const eyeOpaque = eyeName !== null && isOpaqueOcclusionBlock(eyeName, () => readProperties(ex, ey, ez));
    const eyeKey = boxKey(ex, ey, ez);

    const cells: MinecraftInspectBoxCell[] = [];
    const verifiedViewCells: MinecraftBlockPosition[] = [];
    let observedCount = 0;
    const visibleAir = new Set<string>();
    let minEmptyY = Infinity;
    let maxEmptyY = -Infinity;
    let occludedCount = 0;
    const occludedCoords: MinecraftBlockPosition[] = [];
    let notLoadedCount = 0;
    const solidCoordsByBlock = new Map<
      string,
      {
        notable: boolean;
        coords: MinecraftBlockPosition[];
        cropGroup?: {
          readonly maxAge: number;
          readonly ageCounts: Map<number, number>;
          unknownCount: number;
        };
      }
    >();
    const stairCells: MinecraftBlockPosition[] = [];

    for (const pos of positions) {
      const key = boxKey(pos.x, pos.y, pos.z);
      const fact = cache.get(key);
      if (fact === undefined || fact.status === "not_loaded") {
        notLoadedCount += 1;
        cells.push(Object.freeze({ position: pos, status: "not_loaded" as const }));
        continue;
      }
      if (fact.status !== "observed" || fact.block === null) {
        cells.push(Object.freeze({ position: pos, status: "unknown" as const }));
        continue;
      }
      if (
        eyeName === null ||
        (eyeOpaque && key !== eyeKey) ||
        !isBlockVisuallyObserved(readName, eye, pos, readProperties)
      ) {
        occludedCount += 1;
        occludedCoords.push(pos);
        cells.push(Object.freeze({ position: pos, status: "occluded" as const }));
        continue;
      }
      verifiedViewCells.push(pos);
      observedCount += 1;
      const empty = AIR_BLOCKS.has(fact.block);
      if (empty) {
        visibleAir.add(key);
        minEmptyY = Math.min(minEmptyY, pos.y);
        maxEmptyY = Math.max(maxEmptyY, pos.y);
      } else {
        if (fact.block.endsWith("_stairs")) stairCells.push(pos);
        const bareName = fact.block.toLowerCase().replace(/^minecraft:/, "");
        const cropMaxAge = CROP_MAX_AGE[bareName];
        if (cropMaxAge !== undefined) {
          let group = solidCoordsByBlock.get(fact.block);
          if (group === undefined) {
            group = {
              notable: true,
              coords: [],
              cropGroup: {
                maxAge: cropMaxAge,
                ageCounts: new Map(),
                unknownCount: 0,
              },
            };
            solidCoordsByBlock.set(fact.block, group);
          }
          group.coords.push(pos);
          const age = readNonNegativeIntProperty(fact.properties, "age");
          if (age !== null && age <= cropMaxAge) {
            group.cropGroup!.ageCounts.set(age, (group.cropGroup!.ageCounts.get(age) ?? 0) + 1);
          } else {
            group.cropGroup!.unknownCount += 1;
          }
        } else {
          const blockLabel = formatBlockLabelWithState(fact.block, fact.properties);
          let group = solidCoordsByBlock.get(blockLabel);
          if (group === undefined) {
            group = { notable: isInspectNotableBlock(fact.block), coords: [] };
            solidCoordsByBlock.set(blockLabel, group);
          }
          group.coords.push(pos);
        }
      }
      if (!includeEmpty && empty) {
        continue;
      }
      const properties = includeProperties
        ? filterInspectProperties(fact.properties)
        : undefined;
      cells.push(
        Object.freeze({
          position: pos,
          status: "observed" as const,
          block: fact.block,
          empty,
          ...(properties === undefined ? {} : { properties }),
        })
      );
    }

    if (deps.spatial !== undefined && verifiedViewCells.length > 0) {
      try {
        for (let offset = 0; offset < verifiedViewCells.length; offset += MAX_VERIFIED_VIEW_CELLS) {
          const sampled = deps.body.captureSnapshot({
            includeNotableBlocks: false,
            verifiedViewCells: verifiedViewCells.slice(offset, offset + MAX_VERIFIED_VIEW_CELLS),
          });
          void deps.spatial.ingestSnapshot(sampled).catch(() => undefined);
        }
      } catch {
        // Spatial evidence is a best-effort side effect of inspection.
      }
    }

    const emptyCount = visibleAir.size;
    const maxCoordsPerBlock = observedCount - emptyCount <= 18 ? 18 : 4;
    const coordinateLabel = ({ x, y, z }: MinecraftBlockPosition) => `(${x},${y},${z})`;
    const distanceToCell = ({ x, y, z }: MinecraftBlockPosition) =>
      distance(eye, { x: x + 0.5, y: y + 0.5, z: z + 0.5 });
    const topSolids = [...solidCoordsByBlock.entries()]
      .sort(
        (left, right) =>
          Number(right[1].notable) - Number(left[1].notable) ||
          right[1].coords.length - left[1].coords.length ||
          left[0].localeCompare(right[0])
      )
      .filter(([, group], index) => group.notable || index < 6)
      .map(([name, { coords, cropGroup }]) => {
        let displayName = name;
        if (cropGroup !== undefined) {
          const { maxAge, ageCounts, unknownCount } = cropGroup;
          if (ageCounts.size === 1 && unknownCount === 0) {
            const [[onlyAge]] = [...ageCounts.entries()];
            displayName = `${name}(age=${onlyAge}/${maxAge}${onlyAge! >= maxAge ? ",mature" : ""})`;
          } else if (ageCounts.size > 0) {
            const breakdown = formatCropAgeBreakdown(ageCounts, maxAge, { markMature: true });
            const unknownNote = unknownCount > 0 ? `, unknown x${unknownCount}` : "";
            displayName = `${name}(ages: ${breakdown}${unknownNote})`;
          }
        }
        const sampledCoords =
          coords.length <= maxCoordsPerBlock
            ? coords
            : selectDispersedPositionSamples(
                coords
                  .map((position) => ({ position, distance: distanceToCell(position) }))
                  .sort(
                    (left, right) =>
                      left.distance - right.distance ||
                      left.position.y - right.position.y ||
                      left.position.x - right.position.x ||
                      left.position.z - right.position.z
                  ),
                maxCoordsPerBlock
              ).map(({ position }) => position);
        const shown = sampledCoords.map(coordinateLabel).join(",");
        const more =
          coords.length > maxCoordsPerBlock
            ? `,+${coords.length - maxCoordsPerBlock}`
            : "";
        if (coords.length < 4) return `${displayName}x${coords.length}@${shown}${more}`;
        const { maxY, text } = summarizeBlockSpan(coords);
        // A cell on the ceiling has no in-box observation immediately above it.
        const clipped = maxY === request.max.y ? ",top_clipped" : "";
        return `${displayName}x${coords.length}[${text}${clipped}]@${shown}${more}`;
      })
      .join("; ");
    const stairs = stairCells.map((position) => ({ position, distance: distanceToCell(position) }))
      .sort((left, right) =>
        left.position.y - right.position.y ||
        left.distance - right.distance ||
        left.position.x - right.position.x ||
        left.position.z - right.position.z
      );
    const lowStair = stairs[0]?.position;
    const maxStairY = stairs.at(-1)?.position.y;
    const highStair = stairs.find(({ position }) => position.y === maxStairY)?.position;
    const stairsSummary = lowStair !== undefined && highStair !== undefined && lowStair.y < highStair.y
      ? ` stairs=y${lowStair.y}..${highStair.y}@${coordinateLabel(lowStair)}->${coordinateLabel(highStair)}`
      : "";

    let openSidesSummary = "";
    let floorsSummary = "";
    let airSummary = "";
    if (emptyCount >= 8) {
      const floorSupport = (position: MinecraftBlockPosition, block: string) => {
        if (AIR_BLOCKS.has(block) || FLUID_BLOCKS.has(block)) return false;
        const properties = Object.fromEntries(
          Object.entries(cache.get(boxKey(position.x, position.y, position.z))?.properties ?? {})
            .map(([key, value]) => [key, String(value)])
        );
        const shape = minecraftCollisionShapeProvider.resolve({ name: block, properties }, position, {
          cell: (x, y, z) => ({ pos: { x, y, z }, kind: "unobserved" }),
        });
        return shape.kind === "shape" ? shape.shape.supportFaces.length > 0 : undefined;
      };
      const floors = cells.filter(({ position, block }) =>
        block !== undefined &&
        visibleAir.has(boxKey(position.x, position.y + 1, position.z)) &&
        floorSupport(position, block) === true
      ).map(({ position }) => ({
        position,
        distance: distanceToCell(position),
      })).sort((left, right) =>
        left.distance - right.distance ||
        left.position.y - right.position.y ||
        left.position.x - right.position.x ||
        left.position.z - right.position.z
      );
      airSummary = ` air_y=${minEmptyY}..${maxEmptyY}`;
      floorsSummary = ` floors=${floors.length}`;
      if (floors.length > 0) {
        const sampledFloors = selectDispersedPositionSamples(floors, 3);
        floorsSummary += `@${sampledFloors.map(({ position }) => coordinateLabel(position)).join(",")}`;
        if (dx >= 2 || dz >= 2) {
          // Each floor already has visible air immediately above it.
          const openings = floors.flatMap(({ position: { x, y, z } }) => {
            if (!visibleAir.has(boxKey(x, y + 2, z))) return [];
            return [{
              position: { x, y: y + 1, z },
              distance: distance(eye, { x: x + 0.5, y: y + 1.5, z: z + 0.5 }),
            }];
          }).sort((left, right) => left.distance - right.distance);
          const faces = [
            ["N", "z", request.min.z],
            ["E", "x", request.max.x],
            ["S", "z", request.max.z],
            ["W", "x", request.min.x],
          ] as const;
          const openSides = faces.flatMap(([side, axis, bound]) => {
            const candidates = openings.filter(({ position }) => position[axis] === bound);
            const [nearest] = candidates;
            if (nearest === undefined) return [];
            const count = candidates.length > 1 ? `(${candidates.length})` : "";
            return [`${side}${count}@${coordinateLabel(nearest.position)}`];
          });
          if (openSides.length > 0) {
            openSidesSummary = ` open_sides=${openSides.join(",")}`;
          } else if (dx >= 3 && dy >= 3 && dz >= 3) {
            const observed = new Set(verifiedViewCells.map(({ x, y, z }) => boxKey(x, y, z)));
            const allBoundaryTripletsClosed = positions.every((position) => {
              const { x, y, z } = position;
              if (y > max.y - 2 || (x !== min.x && x !== max.x && z !== min.z && z !== max.z)) {
                return true;
              }
              const feet = boxKey(x, y + 1, z);
              const head = boxKey(x, y + 2, z);
              if ((observed.has(feet) && !visibleAir.has(feet)) ||
                  (observed.has(head) && !visibleAir.has(head))) {
                return true;
              }
              const floor = boxKey(x, y, z);
              const block = observed.has(floor) ? cache.get(floor)?.block : undefined;
              return block != null && floorSupport(position, block) === false;
            });
            if (allBoundaryTripletsClosed) {
              openSidesSummary = " open_sides=none";
            }
          }
        }
      }
    }
    let occlusionSummary = "";
    if (occludedCount > 0) {
      if (occludedCoords.length <= 6) {
        occlusionSummary += ` occluded_cells=${occludedCoords.map(coordinateLabel).join(",")}`;
      }
      const maxSampledOccluded = 64;
      const stride = Math.max(1, Math.floor(occludedCoords.length / maxSampledOccluded));
      const blockers = new Map<
        string,
        { readonly label: string; readonly position: MinecraftBlockPosition; count: number; readonly dist: number }
      >();
      for (let i = 0, sampled = 0; i < occludedCoords.length && sampled < maxSampledOccluded; i += stride, sampled += 1) {
        const blocker = findFirstLineOfSightBlocker(readName, readProperties, eye, occludedCoords[i]!);
        if (blocker === null) continue;
        const bKey = `${blocker.label}@${boxKey(blocker.position.x, blocker.position.y, blocker.position.z)}`;
        const existing = blockers.get(bKey);
        if (existing !== undefined) {
          existing.count += 1;
        } else {
          blockers.set(bKey, {
            label: blocker.label,
            position: blocker.position,
            count: 1,
            dist: distanceToCell(blocker.position),
          });
        }
      }
      if (blockers.size > 0) {
        const topBlockers = [...blockers.values()]
          .sort(
            (left, right) =>
              right.count - left.count ||
              left.dist - right.dist ||
              left.position.y - right.position.y ||
              left.position.x - right.position.x ||
              left.position.z - right.position.z
          )
          .slice(0, 3)
          .map(({ label, position, count }) => `${label}@${coordinateLabel(position)}x${count}`);
        const eyeLabel = `(${eye.x.toFixed(1)},${eye.y.toFixed(1)},${eye.z.toFixed(1)})`;
        occlusionSummary += ` blocked_by=[${topBlockers.join(", ")}] from_eye=${eyeLabel}`;
      }
    }
    const summary =
      `inspect_box (${request.min.x},${request.min.y},${request.min.z})..(${request.max.x},${request.max.y},${request.max.z}): ` +
      `${observedCount}/${total} visible (${emptyCount} empty, ${occludedCount} occluded, ${notLoadedCount} not_loaded)` +
      openSidesSummary + stairsSummary + floorsSummary + airSummary +
      (topSolids.length > 0 ? ` [${topSolids}]` : "") +
      occlusionSummary;

    return Object.freeze({
      ...capabilityResultBase(context, {
        status: "completed",
        stopReason: null,
        summary,
        beforeCaptureId: snapshot.captureId,
        afterCaptureId: snapshot.captureId,
        actions: [],
      }),
      min: request.min,
      max: request.max,
      dimension: snapshot.dimension,
      counts: Object.freeze({
        total,
        observed: observedCount,
        empty: emptyCount,
        occluded: occludedCount,
        notLoaded: notLoadedCount,
      }),
      cells: Object.freeze(cells),
    });
  } catch (error) {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status: "rejected",
        stopReason: "invalid_input",
        summary: error instanceof Error ? error.message : String(error),
        beforeCaptureId: snapshot?.captureId ?? null,
        afterCaptureId: snapshot?.captureId ?? null,
        actions: [],
      }),
      min: fallbackCoord,
      max: fallbackCoord,
      dimension: snapshot?.dimension ?? context.scope.dimension,
      counts: Object.freeze({
        total: 0,
        observed: 0,
        empty: 0,
        occluded: 0,
        notLoaded: 0,
      }),
      cells: Object.freeze([]),
    });
  }
}

const MAX_WAYPOINT_NAME_LENGTH = 64;
const MAX_WAYPOINT_NOTE_LENGTH = 200;

export async function markPlace(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftSpatialMarkPlaceRequest = {} as MinecraftSpatialMarkPlaceRequest
): Promise<MinecraftSpatialMarkPlaceResult> {
  const context = createCapabilityContext(deps.body, deps);
  const now = deps.now ?? Date.now;
  let snapshot: ReturnType<MinecraftCapabilityDependencies["body"]["captureSnapshot"]> | null = null;
  let action: "set" | "remove" = "set";
  let name = "";
  let note: string | undefined;
  let explicitPosition: MinecraftCapabilityVec3 | undefined;

  try {
    const rawName = nonEmptyString(request.name, "name").trim();
    if (rawName.length === 0 || rawName.length > MAX_WAYPOINT_NAME_LENGTH) {
      throw new TypeError(`name must be 1..${MAX_WAYPOINT_NAME_LENGTH} characters`);
    }
    name = rawName;

    const rawAction = request.action ?? "set";
    if (rawAction !== "set" && rawAction !== "remove") {
      throw new TypeError('action must be "set" or "remove"');
    }
    action = rawAction;

    if (request.note !== undefined) {
      if (typeof request.note !== "string") {
        throw new TypeError("note must be a string");
      }
      const trimmedNote = request.note.trim();
      if (trimmedNote.length > MAX_WAYPOINT_NOTE_LENGTH) {
        throw new TypeError(`note must be at most ${MAX_WAYPOINT_NOTE_LENGTH} characters`);
      }
      if (trimmedNote.length > 0) {
        note = trimmedNote;
      }
    }

    const parsedPosition =
      request.position === undefined ? undefined : finiteVec3(request.position);
    if (parsedPosition === null) {
      throw new TypeError("position must be a finite {x, y, z} coordinate");
    }
    explicitPosition = parsedPosition;
  } catch (error) {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status: "rejected",
        stopReason: "invalid_input",
        summary: error instanceof Error ? error.message : String(error),
        beforeCaptureId: null,
        afterCaptureId: null,
        actions: [],
      }),
      action,
      outcome: "rejected" as const,
      name,
      dimension: context.scope.dimension,
      position: null,
      note: null,
      observedAt: null,
      persisted: false,
    });
  }

  snapshot = deps.body.captureSnapshot({ includeNotableBlocks: false });
  const currentDim = snapshot.dimension;

  if (typeof deps.spatial?.markPlace !== "function") {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status: "blocked",
        stopReason: "spatial_memory_unavailable",
        summary: `spatial.mark_place (${action}): spatial memory is not available`,
        beforeCaptureId: snapshot.captureId,
        afterCaptureId: snapshot.captureId,
        actions: [],
      }),
      action,
      outcome: "blocked" as const,
      name,
      dimension: currentDim,
      position: null,
      note: note ?? null,
      observedAt: null,
      persisted: false,
    });
  }

  let resolvedPosition: MinecraftBlockPosition | undefined;
  if (action === "set") {
    const targetPos = explicitPosition ?? feetOf(snapshot);
    if (targetPos === null) {
      return Object.freeze({
        ...capabilityResultBase(context, {
          status: "blocked",
          stopReason: "position_unreadable",
          summary:
            "spatial.mark_place (set): player position is unreadable and no position was provided",
          beforeCaptureId: snapshot.captureId,
          afterCaptureId: snapshot.captureId,
          actions: [],
        }),
        action,
        outcome: "blocked" as const,
        name,
        dimension: currentDim,
        position: null,
        note: note ?? null,
        observedAt: null,
        persisted: false,
      });
    }
    resolvedPosition = {
      x: Math.floor(targetPos.x),
      y: Math.floor(targetPos.y),
      z: Math.floor(targetPos.z),
    };
  }

  let write: MinecraftSpatialMarkPlaceWriteResult;
  try {
    write = await deps.spatial.markPlace({
      dim: currentDim,
      name,
      action,
      ...(resolvedPosition === undefined ? {} : { position: resolvedPosition }),
      ...(note === undefined ? {} : { note }),
      observedAt: now(),
    });
  } catch (error) {
    const isNotOpen =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { readonly code?: unknown }).code === "not_initialized";
    const message = error instanceof Error ? error.message : String(error);
    return Object.freeze({
      ...capabilityResultBase(context, {
        status: "blocked",
        stopReason: isNotOpen ? "spatial_memory_unavailable" : "spatial_write_failed",
        summary: `spatial.mark_place (${action}): ${message}`,
        beforeCaptureId: snapshot.captureId,
        afterCaptureId: snapshot.captureId,
        actions: [],
      }),
      action,
      outcome: isNotOpen ? ("blocked" as const) : ("failed" as const),
      name,
      dimension: currentDim,
      position: null,
      note: note ?? null,
      observedAt: null,
      persisted: false,
    });
  }

  const posLabel =
    write.position === null
      ? ""
      : ` @(${write.position.x},${write.position.y},${write.position.z})`;
  const noteLabel = write.note === null ? "" : ` [${write.note}]`;
  const persistLabel = write.persisted ? "" : " (checkpoint pending)";

  if (write.outcome === "not_found") {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status: "blocked",
        stopReason: "waypoint_not_found",
        summary: `spatial.mark_place (remove): no active waypoint named "${name}" in ${currentDim}`,
        beforeCaptureId: snapshot.captureId,
        afterCaptureId: snapshot.captureId,
        actions: [],
      }),
      action,
      outcome: "not_found" as const,
      name: write.name,
      dimension: write.dimension,
      position: null,
      note: null,
      observedAt: write.observedAt,
      persisted: write.persisted,
    });
  }

  const summary =
    write.outcome === "removed"
      ? `spatial.mark_place (removed): "${write.name}" in ${write.dimension}${posLabel}${persistLabel}`
      : `spatial.mark_place (${write.outcome}): "${write.name}" in ${write.dimension}${posLabel}${noteLabel}${persistLabel}`;

  return Object.freeze({
    ...capabilityResultBase(context, {
      status: "completed",
      stopReason: null,
      summary,
      beforeCaptureId: snapshot.captureId,
      afterCaptureId: snapshot.captureId,
      actions: [],
    }),
    action,
    outcome: write.outcome,
    name: write.name,
    dimension: write.dimension,
    position: write.position,
    note: write.note,
    observedAt: write.observedAt,
    persisted: write.persisted,
  });
}
