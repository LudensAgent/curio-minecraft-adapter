import { isDeepStrictEqual } from "node:util";
import loadBlocks from "prismarine-block";
import {
  checkPlaceFaceVisibility, defaultPlacedBlockForItem, FARMLAND_CROP_ITEMS, isInteractivePlaceSupport,
} from "../actions/primitives.ts";
import { bodyOverlapsCell, cellKey, FACE_VECTORS, isRecord } from "../actions/targets.ts";
import type { MinecraftBlockFace } from "../actions/types.ts";
import { isBlockVisuallyObserved, isOpaqueOcclusionBlock, MAX_BLOCK_READS, type MinecraftBlockReadFact } from "../perception/blocks.ts";
import { createHostileApproachWatch } from "../perception/hostile-watch.ts";
import type { MinecraftBlockPosition, MinecraftObservationSnapshot } from "../perception/snapshot.ts";
import {
  actionRef, assertBlockPosition, boundedInteger, capabilityResultBase, capabilityScopeCurrent,
  createCapabilityContext, finiteVec3, mapActionReceiptStatus, mapNavigationStatus, nonEmptyString,
} from "./common.ts";
import { AIR_BLOCKS, feetOf, inventoryCounts, inventorySlotOf, jsonValue } from "./observe.ts";
import type {
  MinecraftCapabilityActionRef,
  MinecraftCapabilityDependencies,
  MinecraftCapabilityNavigation,
  MinecraftCapabilityStatus,
  MinecraftPlantRequest,
  MinecraftPlantResult,
} from "./types.ts";

const SOILS = ["dirt", "grass_block", "podzol", "coarse_dirt", "mycelium", "rooted_dirt",
  "moss_block", "mud", "muddy_mangrove_roots"];
const SANDS = ["sand", "red_sand"];
const SAPLINGS = ["oak_sapling", "spruce_sapling", "birch_sapling", "jungle_sapling",
  "acacia_sapling", "dark_oak_sapling", "cherry_sapling", "azalea", "flowering_azalea"];
const MUSHROOMS = ["brown_mushroom", "red_mushroom"];
const SUBSTRATES = new Map<string, ReadonlySet<string>>();
for (const [items, ground] of [
  [[...FARMLAND_CROP_ITEMS], ["farmland"]],
  [["nether_wart"], ["soul_sand"]],
  [[...SAPLINGS, "sweet_berries"], [...SOILS, "farmland"]],
  [["mangrove_propagule"], [...SOILS, "farmland", "clay"]],
  [["bamboo"], [...SOILS, "farmland", ...SANDS, "gravel"]],
  [["sugar_cane"], [...SOILS, ...SANDS]],
  [["cactus"], SANDS],
  [["cocoa_beans"], ["jungle_log", "stripped_jungle_log", "jungle_wood", "stripped_jungle_wood"]],
  [["crimson_fungus", "warped_fungus"], ["crimson_nylium", "warped_nylium", "soul_soil", ...SOILS, "farmland"]],
  [MUSHROOMS, ["mycelium", "podzol"]],
]) {
  const supports = new Set(ground);
  items.forEach(item => SUBSTRATES.set(item, supports));
}

const SIDE_FACES = ["north", "south", "east", "west"] as const;
const TOP_FACE = ["up"] as const;
let blocks: ReturnType<typeof loadBlocks>;

function opaqueFullBlock(name: string, state: MinecraftBlockReadFact["properties"]): boolean {
  blocks ??= loadBlocks("1.20.1");
  try {
    const properties = Object.fromEntries(Object.entries(state ?? {}).map(([key, value]) => [key, String(value)]));
    const block = blocks.fromProperties(name, properties, 0);
    return !block.transparent && block.shapes.some(([minX, minY, minZ, maxX, maxY, maxZ]) =>
      minX === 0 && minY === 0 && minZ === 0 && maxX === 1 && maxY === 1 && maxZ === 1);
  } catch {
    // Unknown block names have no verified 1.20.1 support shape.
    return false;
  }
}

function offset(p: MinecraftBlockPosition, face: MinecraftBlockFace, sign = 1): MinecraftBlockPosition {
  const v = FACE_VECTORS[face];
  return { x: p.x + sign * v.x, y: p.y + sign * v.y, z: p.z + sign * v.z };
}

type Site = { support: MinecraftBlockPosition; target: MinecraftBlockPosition; face: MinecraftBlockFace };

/** Other observed growth stages that occupy space for the selected planting family. */
function spacingFamily(item: string, expected: string) {
  const family = new Set([expected]);
  if (SAPLINGS.includes(item) || item === "mangrove_propagule") {
    const wood = item.includes("azalea") ? "oak" : item.replace(/_(sapling|propagule)$/, "");
    family.add(`${wood}_log`).add(`stripped_${wood}_log`).add(`${wood}_wood`).add(`stripped_${wood}_wood`);
    if (item.includes("azalea")) family.add("azalea").add("flowering_azalea");
  } else if (item.endsWith("_fungus")) {
    const stem = item.replace("_fungus", "_stem");
    family.add(stem).add(`stripped_${stem}`);
  } else if (item.endsWith("_mushroom")) {
    family.add(`${item}_block`).add("mushroom_stem");
  } else if (expected.endsWith("_stem")) {
    family.add(`attached_${expected}`).add(expected.replace("_stem", ""));
  } else if (item === "bamboo") family.add("bamboo_sapling");
  else if (item === "pitcher_pod") family.add("pitcher_plant");
  else if (item === "torchflower_seeds") family.add("torchflower");
  return family;
}

function eyeDistance(eye: MinecraftBlockPosition, cell: MinecraftBlockPosition) {
  return Math.hypot(eye.x - cell.x - 0.5, eye.y - cell.y - 0.5, eye.z - cell.z - 0.5);
}

function scanPlantingArea(
  body: MinecraftCapabilityDependencies["body"], feet: MinecraftBlockPosition, radius: number,
  visit: (fact: MinecraftBlockReadFact) => void
) {
  const batch: MinecraftBlockPosition[] = [];
  const cx = Math.floor(feet.x), cy = Math.floor(feet.y), cz = Math.floor(feet.z);
  for (let y = cy - 3; y <= cy + 4; y++) {
    for (let x = cx - radius; x <= cx + radius; x++) {
      for (let z = cz - radius; z <= cz + radius; z++) {
        batch.push({ x, y, z });
        if (batch.length === MAX_BLOCK_READS) {
          body.readBlocks(batch).facts.forEach(visit);
          batch.length = 0;
        }
      }
    }
  }
  if (batch.length) body.readBlocks(batch).facts.forEach(visit);
}

const PLANT_REACH = 4.5 - 0.15;

function plantingPose(snapshot: MinecraftObservationSnapshot) {
  const feet = feetOf(snapshot);
  const eye = finiteVec3(jsonValue(snapshot, "self.eye_position"));
  return feet && eye ? { feet, eye } : null;
}

export async function plant(
  deps: MinecraftCapabilityDependencies & { readonly approach?: MinecraftCapabilityNavigation["travelTo"] },
  request: MinecraftPlantRequest
): Promise<MinecraftPlantResult> {
  const context = createCapabilityContext(deps.body, deps);
  let item = "";
  let requestedCount = 1;
  const plantedCells: MinecraftBlockPosition[] = [];
  const usedSupportCells: MinecraftBlockPosition[] = [];
  const actions: MinecraftCapabilityActionRef[] = [];
  const diagnostics: string[] = [];
  let before: MinecraftObservationSnapshot | null = null;
  let last: MinecraftObservationSnapshot | null = null;
  let consumedCount = 0;
  let initialCount = 0;
  let dispatched = false;

  function measureInventory(snapshot: MinecraftObservationSnapshot) {
    const inventory = inventoryCounts(snapshot);
    if (inventory === null) return null;
    const remaining = inventory.get(item) ?? 0;
    consumedCount = Math.max(0, initialCount - remaining);
    return remaining;
  }

  async function finish(status: MinecraftCapabilityStatus, stopReason: string | null, detail: string): Promise<MinecraftPlantResult> {
    if (plantedCells.length && deps.spatial && capabilityScopeCurrent(context)) {
      try {
        const sampled = deps.body.captureSnapshot({ sampleCells: plantedCells });
        last = sampled;
        measureInventory(sampled);
        const ingested = await deps.spatial.ingestSnapshot(sampled);
        if (!ingested.ok) diagnostics.push("Spatial memory did not accept the planting snapshot");
      } catch (error) {
        diagnostics.push(`Spatial sampling failed: ${String(error)}`);
      }
    }
    const summary = `Planted ${plantedCells.length}/${requestedCount} ${item}. ${detail}`;
    return Object.freeze({
      ...capabilityResultBase(context, {
        status, stopReason, summary, actions, diagnostics,
        beforeCaptureId: before?.captureId ?? null, afterCaptureId: last?.captureId ?? null,
      }),
      item, requestedCount, plantedCount: plantedCells.length,
      plantedCells: Object.freeze(plantedCells), usedSupportCells: Object.freeze(usedSupportCells), consumedCount,
    });
  }

  try {
    item = nonEmptyString(request.item, "item").replace(/^minecraft:/, "");
    const positions = request.positions;
    if (positions !== undefined) {
      if (!Array.isArray(positions) || positions.length < 1 || positions.length > 16) {
        throw new TypeError("positions must contain 1 to 16 block coordinates");
      }
      positions.forEach((position, index) => assertBlockPosition(position, `positions[${index}]`));
    }
    requestedCount = boundedInteger(request.count, "count", 1, positions?.length ?? 16, positions?.length ?? 1);
    if (request.authorization?.edit !== true) return finish("rejected", "edit_authorization_required", "Planting requires edit authorization");
    const substrates = SUBSTRATES.get(item);
    if (!substrates) return finish("rejected", "unsupported_plantable", `Unsupported planting item ${item}`);
    const maxActions = boundedInteger(request.authorization.maxActions, "authorization.maxActions", 1, 64, requestedCount * 4);
    const maxRadius = boundedInteger(request.maxRadius, "maxRadius", 1, 16, 10);
    const minSpacing = boundedInteger(request.minSpacing, "minSpacing", 0, 8, 0);
    boundedInteger(request.inventorySlot, "inventorySlot", 0, 45, 0);
    if (request.signal?.aborted) return finish("cancelled", "aborted", "Cancelled before scanning");
    before = last = deps.body.captureSnapshot();
    const watch = createHostileApproachWatch(request.stopOnHostileDistance, before);
    const inventory = inventoryCounts(before);
    if (inventory === null) return finish("blocked", "inventory_unreadable", "Cannot measure the planting inventory");
    initialCount = inventory.get(item) ?? 0;
    if (initialCount === 0) return finish("blocked", "missing_item", `No ${item} in inventory`);
    if (request.inventorySlot !== undefined) {
      const pinned = inventorySlotOf(before, request.inventorySlot);
      if (pinned.item?.name !== item) return finish("blocked", "inventory_slot_mismatch", `Slot ${request.inventorySlot} does not hold ${item}`);
      if (request.inventorySlot >= 9 && request.inventorySlot <= 35) {
        const held = jsonValue(before, "self.held_item");
        if (isRecord(held)) {
          const { slot, ...stack } = held;
          if (slot !== request.inventorySlot && isDeepStrictEqual(stack, jsonValue(before, `inventory.slot.${request.inventorySlot}`))) {
            return finish("blocked", "ambiguous_stack_identity", "The pinned stack is indistinguishable from the stack already held");
          }
        }
      }
    }
    const start = plantingPose(before);
    if (!start) return finish("blocked", "position_unreadable", "Cannot measure planting reach");
    let pose = start;
    const hostile = watch?.check(before);
    if (hostile) return finish("blocked", "observed_hostile", hostile.summary);
    const expected = defaultPlacedBlockForItem(item);
    const matchesPlant = (name: string | null) => name === expected || (item === "bamboo" && name === "bamboo_sapling");
    const supportsItem = (fact: MinecraftBlockReadFact) => fact.status === "observed" && fact.block !== null &&
      (substrates.has(fact.block) || (positions !== undefined && MUSHROOMS.includes(item) && opaqueFullBlock(fact.block, fact.properties)));
    const cache = new Map<string, MinecraftBlockReadFact>();
    const read = (p: MinecraftBlockPosition) => {
      const key = cellKey(p);
      const cached = cache.get(key);
      if (cached) return cached;
      const fact = deps.body.readBlocks([p]).facts[0];
      cache.set(key, fact);
      return fact;
    };
    const nameAt = (p: MinecraftBlockPosition) => {
      const fact = read(p);
      return fact.status === "observed" ? fact.block : null;
    };
    const collides = ["cactus", "bamboo", "cocoa_beans"].includes(item);
    const problemAt = ({ support, target }: Site): string | null => {
      if (!supportsItem(read(support))) return "invalid_substrate";
      const targetName = nameAt(target);
      if (matchesPlant(targetName)) return "already_planted";
      if (!AIR_BLOCKS.has(targetName ?? "")) return "target_not_empty";
      if (collides && bodyOverlapsCell(pose.feet, target)) return "body_in_target";
      if (item === "sugar_cane" && !SIDE_FACES.some(side => {
        const neighbour = nameAt(offset(support, side));
        return neighbour === "water" || neighbour === "frosted_ice";
      })) return "water_required";
      if (item === "cactus" && !SIDE_FACES.every(side => AIR_BLOCKS.has(nameAt(offset(target, side)) ?? ""))) return "cactus_neighbour";
      return null;
    };
    const foundSupports: MinecraftBlockPosition[] = [];
    const neighbours: MinecraftBlockPosition[] = [];
    const family = spacingFamily(item, expected);
    const recordNeighbour = (fact: MinecraftBlockReadFact) => {
      if (minSpacing && fact.status === "observed" && fact.block !== null && family.has(fact.block)) neighbours.push(fact.position);
    };
    if (!positions || minSpacing) scanPlantingArea(deps.body, pose.feet, maxRadius, fact => {
      cache.set(cellKey(fact.position), fact);
      recordNeighbour(fact);
      if (!positions && supportsItem(fact)) foundSupports.push(fact.position);
    });
    const visible = (p: MinecraftBlockPosition) =>
      isBlockVisuallyObserved((x, y, z) => nameAt({ x, y, z }), pose.eye, p);
    const faceVisible = ({ support, target, face }: Site) => checkPlaceFaceVisibility(p => {
      const name = nameAt(p);
      return name === null || isOpaqueOcclusionBlock(name) ? name ?? "unobserved" : null;
    }, pose.eye, support, face, target).visible;
    const sites = new Map<string, Site>();
    const already = new Set<string>();
    let reason = "no_observed_target";
    function skip(problem: string, target: MinecraftBlockPosition) {
      reason = problem;
      if (positions) {
        if (problem === "already_planted") already.add(cellKey(target));
        diagnostics.push(`${problem.replaceAll("_", " ")} at (${cellKey(target)})`);
      }
    }
    for (const position of positions ?? foundSupports) {
      const at = read(position);
      if (matchesPlant(nameAt(position))) {
        skip("already_planted", position);
        continue;
      }
      const fromSupport = supportsItem(at);
      if (!fromSupport && !AIR_BLOCKS.has(nameAt(position) ?? "")) {
        skip("invalid_substrate", position);
        continue;
      }
      const candidates: Site[] = (item === "cocoa_beans" ? SIDE_FACES : TOP_FACE).map(face => ({
        support: fromSupport ? position : offset(position, face, -1),
        target: fromSupport ? offset(position, face) : position, face,
      }));
      // For a log coordinate choose its nearest usable side. For an air coordinate prefer the far
      // reference log, whose attachment face looks back towards the player.
      candidates.sort((a, b) =>
        Number(faceVisible(b)) - Number(faceVisible(a)) ||
        (fromSupport ? eyeDistance(pose.eye, a.target) - eyeDistance(pose.eye, b.target)
          : eyeDistance(pose.eye, b.support) - eyeDistance(pose.eye, a.support)));
      let existing: MinecraftBlockPosition | undefined;
      for (const site of candidates) {
        const problem = problemAt(site);
        if (problem) {
          if (problem === "already_planted") existing ??= site.target;
          else skip(problem, site.target);
          continue;
        }
        if (!positions && !visible(site.support)) continue;
        sites.set(`${cellKey(site.support)}/${site.face}`, site);
        existing = undefined;
        if (positions) break;
      }
      if (existing) skip("already_planted", existing);
    }
    const pending = [...sites.values()];
    const inReach = (site: Site) => Math.max(eyeDistance(pose.eye, site.support), eyeDistance(pose.eye, site.target)) <= PLANT_REACH;
    const orderSites = () => pending.sort((a, b) => Number(inReach(b)) - Number(inReach(a)) ||
      (positions ? 0 : eyeDistance(pose.eye, a.support) - eyeDistance(pose.eye, b.support)));
    orderSites();
    let edits = 0;
    let approaches = 0;
    const progress = () => plantedCells.length ? "partial" : "blocked";
    const crowded = (p: MinecraftBlockPosition) => minSpacing > 0 && neighbours.some(n =>
      Math.max(Math.abs(n.x - p.x), Math.abs(n.z - p.z)) < minSpacing);

    const goal = Math.min(requestedCount, initialCount);
    while (pending.length && plantedCells.length < goal) {
      const site = pending.shift()!;
      const { support, target, face } = site;
      if (request.signal?.aborted) return finish(plantedCells.length ? "partial" : "cancelled", "aborted", "Planting was cancelled");
      if (!capabilityScopeCurrent(context)) { last = null; return finish("unknown", "scope_changed", "The planting environment changed"); }
      if (edits >= maxActions) return finish(progress(), "action_budget", "Reached the authorized action budget");
      if (crowded(target)) { skip("min_spacing", target); continue; }
      cache.clear();
      const problem = problemAt(site);
      if (problem) { skip(problem, target); continue; }
      if (!inReach(site)) {
        if (!deps.approach) { skip("out_of_reach", target); continue; }
        if (++approaches > 16) return finish(progress(), "approach_budget", "Reached the bounded approach limit");
        dispatched = true;
        const travel = await deps.approach({
          delegationId: `plant-${context.startedAt}-${approaches}`, target: { kind: "cell", position: support },
          arrival: { kind: "near", radius: 3.5, metric: "3d" },
          budget: { maxDistance: Math.ceil(eyeDistance(pose.eye, support)) + 8, maxWallTimeMs: 12_000, maxReplans: 3 },
          stopOnHostileDistance: request.stopOnHostileDistance, signal: request.signal,
        });
        actions.push(...travel.actions.map(actionRef));
        if (!capabilityScopeCurrent(context)) { last = null; return finish("unknown", "scope_changed", "The planting environment changed during approach"); }
        last = deps.body.captureSnapshot();
        const remaining = measureInventory(last);
        if (travel.displacementUnknown) return finish("unknown", travel.stopReason, travel.summary);
        const threat = watch?.check(last);
        if (threat || travel.stopReason === "observed_hostile") return finish(progress(), "observed_hostile", threat?.summary ?? travel.summary);
        if (request.signal?.aborted || travel.status === "CANCELLED") return finish(plantedCells.length ? "partial" : "cancelled", "aborted", travel.summary);
        if (travel.status !== "ARRIVED") {
          const status = mapNavigationStatus(travel.status);
          return finish(status === "unknown" || !plantedCells.length ? status : "partial", travel.stopReason, travel.summary);
        }
        if (remaining === null) return finish("unknown", "inventory_unreadable", "Cannot verify inventory after approaching");
        if (remaining === 0) return finish(progress(), "insufficient_items", `No ${item} left after approaching`);
        const arrived = plantingPose(last);
        if (!arrived) return finish("unknown", "position_unreadable", "Cannot measure reach after approaching");
        pose = arrived;
        orderSites();
        if (!inReach(site)) { skip("out_of_reach", target); continue; }
        cache.clear();
        if (minSpacing) scanPlantingArea(deps.body, pose.feet, maxRadius, recordNeighbour);
        const arrivedProblem = problemAt(site);
        if (arrivedProblem || crowded(target)) { skip(arrivedProblem ?? "min_spacing", target); continue; }
      }
      if (!positions && (!visible(support) || !faceVisible(site))) { skip("target_not_visible", target); continue; }
      // The first slot identifies the exact source stack. Mineflayer can move it to the
      // hotbar, so subsequent writes keep the exact item and reuse the current hand.
      const common = { item, inventorySlot: edits === 0 ? request.inventorySlot : undefined, signal: request.signal };
      edits++;
      dispatched = true;
      const receipt = FARMLAND_CROP_ITEMS.has(item)
        ? await deps.body.actions.useItem({ ...common, target: { kind: "block", position: support, expectedBlock: "farmland", face } })
        : await deps.body.actions.placeCell({
            ...common, position: target, support, face, expectedPlacedBlock: item === "bamboo" ? undefined : expected,
            sneak: isInteractivePlaceSupport(read(support).block) || undefined,
          });
      actions.push(actionRef(receipt));
      if (!capabilityScopeCurrent(context)) { last = null; return finish("unknown", "scope_changed", "The environment changed after dispatch"); }
      last = deps.body.captureSnapshot();
      const remaining = measureInventory(last);
      const observed = deps.body.readBlocks([target]).facts[0];
      const planted = receipt.sdkOutcome !== "not_invoked" && observed.status === "observed" && matchesPlant(observed.block);
      if (planted) {
        plantedCells.push(target);
        usedSupportCells.push(support);
        neighbours.push(target);
      }
      if (remaining === null || observed.status !== "observed" || (!receipt.effectsKnown && receipt.status === "cancelled")) {
        return finish("unknown", "planting_unconfirmed", "Target, inventory or interrupted action outcome unavailable");
      }
      const outcome = mapActionReceiptStatus(receipt);
      if (outcome.status === "unknown") return finish("unknown", outcome.stopReason, receipt.summary);
      if (outcome.status === "cancelled" || request.signal?.aborted) return finish(plantedCells.length ? "partial" : "cancelled", "aborted", receipt.summary);
      if (outcome.status !== "completed") return finish(plantedCells.length ? "partial" : outcome.status, outcome.stopReason, receipt.summary);
      if (!planted) return finish("partial", "planting_unconfirmed", `Read back ${observed.block} at (${cellKey(target)})`);
      if (plantedCells.length < goal) {
        const threat = watch?.check(last);
        if (threat) return finish("partial", "observed_hostile", threat.summary);
        if (!remaining) return finish("partial", "insufficient_items", `No ${item} left in inventory`);
        const current = plantingPose(last);
        if (!current) return finish("partial", "position_unreadable", "Cannot measure reach for the next planting");
        pose = current;
        orderSites();
      }
    }
    if (initialCount < requestedCount && plantedCells.length === initialCount) return finish("partial", "insufficient_items", `Only ${initialCount} were available initially`);
    for (const cell of plantedCells) already.delete(cellKey(cell));
    if (plantedCells.length + already.size >= requestedCount) return finish("completed", null, "Requested planting sites verified");
    return finish(progress(), reason, `No more eligible sites (${reason})`);
  } catch (error) {
    if (dispatched) last = null;
    return finish(dispatched ? "unknown" : "rejected", dispatched ? "internal_error" : "invalid_input", String(error));
  }
}
