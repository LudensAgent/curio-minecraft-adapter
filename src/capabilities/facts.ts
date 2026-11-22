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
  MinecraftReadDropsRequest,
  MinecraftSpatialQueryAnchor,
  MinecraftSpatialQueryCategory,
  MinecraftSpatialQueryRequest,
  MinecraftSpatialQueryResult,
  MinecraftSupplyFactsResult,
  MinecraftVehicleResult,
} from "./types.ts";
import {
  boundedInteger,
  boundedNumber,
  capabilityResultBase,
  createCapabilityContext,
  distance,
  nonEmptyString,
} from "./common.ts";
import type { MinecraftCapabilityDependencies } from "./types.ts";
import {
  AIR_BLOCKS,
  entityViews,
  feetOf,
  inventoryCounts,
  isLavaBlock,
  isPassableBlock,
  observationOf,
  onGroundOf,
  vehicleOf,
} from "./observe.ts";

const DEFAULT_DROP_DISTANCE = 16;
const MAX_DROP_DISTANCE = 64;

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

function itemMatchesQuery(itemName: string, normalizedQuery: string): boolean {
  return itemName.toLowerCase().replace(/^minecraft:/, "").includes(normalizedQuery);
}

function roundDistance(value: number): number {
  return Math.round(value * 10) / 10;
}

function posKey(dimension: string, pos: { readonly x: number; readonly y: number; readonly z: number }): string {
  return `${dimension}:${pos.x},${pos.y},${pos.z}`;
}

function backpackMatchesOf(
  snapshot: ReturnType<MinecraftCapabilityDependencies["body"]["captureSnapshot"]>,
  normalizedQuery: string
): { readonly readable: boolean; readonly total: number; readonly matches: readonly MinecraftFindItemBackpackMatch[] } {
  const readableObs = observationOf(snapshot, "inventory.empty_slots");
  if (readableObs === null || readableObs.status !== "observed") {
    return { readable: false, total: 0, matches: Object.freeze([]) };
  }
  const byItem = new Map<string, { count: number; slots: number[] }>();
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
    if (!itemMatchesQuery(record.name, normalizedQuery)) continue;
    const slot = Number(match[1]);
    const entry = byItem.get(record.name) ?? { count: 0, slots: [] };
    entry.count += record.count;
    entry.slots.push(slot);
    byItem.set(record.name, entry);
    total += record.count;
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
  return { readable: true, total, matches: Object.freeze(matches) };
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
    const backpack = backpackMatchesOf(snapshot, normalizedQuery);

    const containerFacts =
      typeof deps.body.readContainerFacts === "function"
        ? deps.body.readContainerFacts()
        : [];

    // Check whether currently loaded containers still exist before reporting them.
    const sameDimPositions = containerFacts
      .filter((fact) => fact.dimension === currentDim)
      .map((fact) => fact.position);
    const removedPosKeys = new Set<string>();
    if (sameDimPositions.length > 0) {
      for (let offset = 0; offset < sameDimPositions.length; offset += 32) {
        const chunk = sameDimPositions.slice(offset, offset + 32);
        const read = deps.body.readBlocks(chunk).facts;
        for (let index = 0; index < read.length; index += 1) {
          const fact = read[index];
          if (fact?.status === "observed" && fact.block !== null && AIR_BLOCKS.has(fact.block)) {
            removedPosKeys.add(posKey(currentDim, chunk[index]!));
          }
        }
      }
    }

    const observedContainerKeys = new Set<string>();
    const matchedContainers: MinecraftFindItemContainerMatch[] = [];
    let knownContainerTotal = 0;
    let otherDimensionContainerTotal = 0;

    for (const fact of containerFacts) {
      const key = posKey(fact.dimension, fact.position);
      if (removedPosKeys.has(key)) continue;
      observedContainerKeys.add(key);

      const itemTotals = new Map<string, number>();
      let containerCount = 0;
      for (const slot of fact.slots) {
        if (slot.namespace !== "window" || slot.item === null) continue;
        if (!itemMatchesQuery(slot.item.name, normalizedQuery)) continue;
        itemTotals.set(
          slot.item.name,
          (itemTotals.get(slot.item.name) ?? 0) + slot.item.count
        );
        containerCount += slot.item.count;
      }
      if (containerCount <= 0) continue;
      if (fact.dimension === currentDim) {
        knownContainerTotal += containerCount;
      } else {
        otherDimensionContainerTotal += containerCount;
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
        .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
        .map(([item, count]) => Object.freeze({ item, count }));
      matchedContainers.push(
        Object.freeze({
          blockName: fact.blockName,
          position: fact.position,
          dimension: fact.dimension,
          distance: dist,
          count: containerCount,
          items: Object.freeze(items),
          stale: fact.stale,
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

    const backpackText = backpack.readable ? `${backpack.total}` : "unknown";
    const containerList = shownContainers
      .slice(0, 4)
      .map((entry) => {
        const distText =
          entry.distance === null ? ` [${entry.dimension}]` : ` ${entry.distance}m`;
        const staleText = entry.stale ? " (stale)" : "";
        return `${entry.blockName}@(${entry.position.x},${entry.position.y},${entry.position.z})${distText} x${entry.count}${staleText}`;
      })
      .join(", ");
    const summaryParts = [
      `find_item "${query}": backpack=${backpackText}`,
      `known_containers=${knownContainerTotal}${otherDimensionContainerTotal > 0 ? ` (+${otherDimensionContainerTotal} other-dim)` : ""}${containerList.length > 0 ? ` [${containerList}]` : ""}`,
    ];
    if (requestedCount !== null) {
      const totalCurrent = (backpack.readable ? backpack.total : 0) + knownContainerTotal;
      summaryParts.push(
        `requested=${requestedCount} (${totalCurrent >= requestedCount ? "sufficient" : `short=${requestedCount - totalCurrent}`})`
      );
    }
    if (unopenedContainers.length > 0) {
      summaryParts.push(`unopened_containers=${unopenedContainers.length}`);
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

export async function querySpatial(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftSpatialQueryRequest = {}
): Promise<MinecraftSpatialQueryResult> {
  const context = createCapabilityContext(deps.body, deps);
  let snapshot: ReturnType<MinecraftCapabilityDependencies["body"]["captureSnapshot"]> | null = null;
  try {
    const category: MinecraftSpatialQueryCategory =
      request.category === undefined ? "all" : request.category;
    if (!SPATIAL_QUERY_CATEGORIES.has(category)) {
      throw new TypeError("category must be all, station, container, resource or place");
    }
    const query =
      request.query === undefined ? null : nonEmptyString(request.query, "query").trim();
    const maxDistance =
      request.maxDistance === undefined
        ? null
        : boundedNumber(request.maxDistance, "maxDistance", 1, 512, 512);
    const limit = boundedInteger(request.limit, "limit", 1, 32, 16);

    snapshot = deps.body.captureSnapshot({ includeNotableBlocks: false });
    const currentDim = snapshot.dimension;
    const feet = feetOf(snapshot);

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
        category,
        query,
        dimension: currentDim,
        truncated: false,
        anchors: Object.freeze([]),
      });
    }

    const scope = deps.spatial.createScope(currentDim);
    const searchQuery = query ?? (category !== "all" ? category : undefined);
    const raw = await deps.spatial.searchAnchors(
      {
        scope,
        ...(searchQuery === undefined ? {} : { query: searchQuery }),
        ...(feet === null ? {} : { center: [feet.x, feet.y, feet.z] }),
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
        feet === null
          ? null
          : roundDistance(
              distance(feet, { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 })
            );
      if (maxDistance !== null && dist !== null && dist > maxDistance) continue;
      filtered.push(
        Object.freeze({
          category: anchor.category,
          label: anchor.label,
          position: pos,
          distance: dist,
          observedAt: anchor.observedAt,
          stale: anchor.stale === true,
        })
      );
    }

    const truncated = raw.truncated || filtered.length > limit;
    const anchors = Object.freeze(filtered.slice(0, limit));
    const shown = anchors
      .slice(0, 6)
      .map((anchor) => {
        const distText = anchor.distance === null ? "" : ` ${anchor.distance}m`;
        const staleText = anchor.stale ? " (stale)" : "";
        return `${anchor.label}@(${anchor.position.x},${anchor.position.y},${anchor.position.z})${distText}${staleText}`;
      })
      .join(", ");
    const filterLabel = `${category}${query === null ? "" : `, "${query}"`}`;
    const summary =
      anchors.length > 0
        ? `spatial.query (${filterLabel}): ${anchors.length} observed anchor(s)${truncated ? " (truncated)" : ""} [${shown}]`
        : `spatial.query (${filterLabel}): no observed anchors found in ${currentDim}`;

    return Object.freeze({
      ...capabilityResultBase(context, {
        status: "completed",
        stopReason: null,
        summary,
        beforeCaptureId: snapshot.captureId,
        afterCaptureId: snapshot.captureId,
        actions: [],
      }),
      category,
      query,
      dimension: currentDim,
      truncated,
      anchors,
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
      category: "all",
      query: null,
      dimension: snapshot?.dimension ?? context.scope.dimension,
      truncated: false,
      anchors: Object.freeze([]),
    });
  }
}
