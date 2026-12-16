/**
 * B10 capability entry.
 *
 * One owner-scoped surface for Minecraft-specific non-navigation abilities.
 * It consumes the same B05 action owner, the B09 navigation coordinator for
 * land approach/pickup, and the adapter's bounded block reader. It owns no
 * second map, pathfinder, operation ledger or skill registry; construction
 * performs no I/O and starts no task.
 */

import type { MinecraftCapabilityDependencies, MinecraftCapabilities } from "./types.ts";
import { approach, approachVisible, descend, retreat, swim } from "./movement.ts";
import { dismountVehicle, driveVehicle, mountVehicle, placeVehicle } from "./vehicle.ts";
import { glide } from "./flight.ts";
import { activatePortal, observePortal, traversePortal } from "./portal.ts";
import {
  applyBuildBatch,
  excavate,
  gather,
  pillar,
  placeBlock,
  placeTorch,
  toolRequirement,
} from "./editing.ts";
import { engageEntity, fishOnce, holdItem, observeEntities, pickup, playerStatus } from "./interaction.ts";
import { shootEntity } from "./ranged.ts";
import { plant } from "./plant.ts";
import {
  findItem,
  inspectBox,
  markPlace,
  querySpatial,
  readDropFacts,
  readSupplyFacts,
  readVehicleFacts,
} from "./facts.ts";

export type {
  MinecraftObserveEntitiesRequest,
  MinecraftObserveEntitiesResult,
  MinecraftActivatePortalRequest,
  MinecraftActivatePortalResult,
  MinecraftApproachArrival,
  MinecraftApproachRequest,
  MinecraftApproachResult,
  MinecraftApproachTarget,
  MinecraftBuildBatchRepositionPolicy,
  MinecraftBuildBatchRequest,
  MinecraftBuildBatchResult,
  MinecraftBuildBatchStep,
  MinecraftBuildBatchStepOutcome,
  MinecraftCapabilities,
  MinecraftCapabilityActionRef,
  MinecraftCapabilityActions,
  MinecraftCapabilityBody,
  MinecraftCapabilityDependencies,
  MinecraftCapabilityNavigation,
  MinecraftCapabilityResultBase,
  MinecraftCapabilityScope,
  MinecraftCapabilitySpatialPort,
  MinecraftCapabilityStatus,
  MinecraftCapabilityVec3,
  MinecraftDescendRequest,
  MinecraftDescendResult,
  MinecraftRetreatRequest,
  MinecraftRetreatResult,
  MinecraftDriveVehicleRequest,
  MinecraftDriveVehicleResult,
  MinecraftDropFact,
  MinecraftDropFactsResult,
  MinecraftEditAuthorization,
  MinecraftEngageEntityRequest,
  MinecraftEngageEntityResult,
  MinecraftEngageTargetOutcome,
  MinecraftEngageTargetSpec,
  MinecraftEngageUnavailablePolicy,
  MinecraftShootEntityRequest,
  MinecraftShootEntityResult,
  MinecraftExcavateRequest,
  MinecraftExcavateResult,
  MinecraftExcavationDirection,
  MinecraftGatherRequest,
  MinecraftGatherResult,
  MinecraftPlantRequest,
  MinecraftPlantResult,
  MinecraftPillarRequest,
  MinecraftPillarResult,
  MinecraftFindItemBackpackMatch,
  MinecraftFindItemContainerMatch,
  MinecraftFindItemRequest,
  MinecraftFindItemResult,
  MinecraftFindItemUnopenedContainer,
  MinecraftInspectBoxCell,
  MinecraftInspectBoxCounts,
  MinecraftInspectBoxRequest,
  MinecraftInspectBoxResult,
  MinecraftFishOnceRequest,
  MinecraftFishOnceResult,
  MinecraftSpatialMarkPlaceRequest,
  MinecraftSpatialMarkPlaceResult,
  MinecraftSpatialQueryAnchor,
  MinecraftSpatialQueryCategory,
  MinecraftSpatialQueryDimension,
  MinecraftSpatialQueryRequest,
  MinecraftSpatialQueryResult,
  MinecraftGlideRequest,
  MinecraftGlideResult,
  MinecraftHoldItemRequest,
  MinecraftHoldItemResult,
  MinecraftMountVehicleRequest,
  MinecraftPlaceVehicleRequest,
  MinecraftPlaceVehicleResult,
  MinecraftDismountVehicleRequest,
  MinecraftDismountVehicleResult,
  MinecraftPickupRequest,
  MinecraftPickupResult,
  MinecraftPlayerEquipment,
  MinecraftPlayerStatusResult,
  MinecraftPlaceBlockRequest,
  MinecraftPlaceBlockResult,
  MinecraftPlaceTorchRequest,
  MinecraftPlaceTorchResult,
  MinecraftPortalFactsResult,
  MinecraftPortalKind,
  MinecraftPortalObservationFacts,
  MinecraftPortalTransition,
  MinecraftReadDropsRequest,
  MinecraftSupplyFact,
  MinecraftSupplyFactsResult,
  MinecraftSwimMode,
  MinecraftSwimRequest,
  MinecraftSwimResult,
  MinecraftToolClass,
  MinecraftToolRequirementRequest,
  MinecraftToolRequirementResult,
  MinecraftTraversePortalRequest,
  MinecraftTraversePortalResult,
  MinecraftVehicleFact,
  MinecraftVehicleHullFacts,
  MinecraftVehicleResult,
} from "./types.ts";

export function createMinecraftCapabilities(
  dependencies: MinecraftCapabilityDependencies
): MinecraftCapabilities {
  if (dependencies === null || typeof dependencies !== "object") {
    throw new TypeError("dependencies with a body are required");
  }
  const body = dependencies.body;
  if (
    body === null ||
    typeof body !== "object" ||
    body.actions === undefined ||
    typeof body.captureSnapshot !== "function" ||
    typeof body.readEnvironmentIdentity !== "function" ||
    typeof body.readBlocks !== "function"
  ) {
    throw new TypeError(
      "body must expose actions, captureSnapshot(), readEnvironmentIdentity() and readBlocks()"
    );
  }
  if (
    dependencies.worldGeneration !== undefined &&
    (typeof dependencies.worldGeneration !== "string" ||
      dependencies.worldGeneration.trim().length === 0)
  ) {
    throw new TypeError("worldGeneration must be a non-empty string when provided");
  }
  if (
    dependencies.spatial !== undefined &&
    (typeof dependencies.spatial !== "object" ||
      dependencies.spatial === null ||
      typeof dependencies.spatial.ingestSnapshot !== "function")
  ) {
    throw new TypeError("spatial must expose ingestSnapshot(snapshot) when provided");
  }
  const deps = Object.freeze({
    body,
    ...(dependencies.navigation === undefined ? {} : { navigation: dependencies.navigation }),
    ...(dependencies.spatial === undefined ? {} : { spatial: dependencies.spatial }),
    ...(dependencies.worldGeneration === undefined
      ? {}
      : { worldGeneration: dependencies.worldGeneration }),
    ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
  });

  // A null/non-object request is normalized to an empty object so every
  // capability returns its typed rejection instead of throwing while the
  // catch handler echoes a missing field.
  const asRequest = <T>(value: unknown): T =>
    (typeof value === "object" && value !== null ? value : {}) as T;
  const planting = { ...deps, approach: deps.navigation?.travelTo?.bind(deps.navigation) };
  const capabilities: MinecraftCapabilities = {
    observeEntities: (request) => observeEntities(deps, asRequest(request)),
    playerStatus: () => playerStatus(deps),
    approach: (request) => approach(deps, asRequest(request)),
    approachVisible: (request) => approachVisible(deps, asRequest(request)),
    descend: (request) => descend(deps, asRequest(request)),
    retreat: (request) => retreat(deps, asRequest(request)),
    swim: (request) => swim(deps, asRequest(request)),
    placeVehicle: (request) => placeVehicle(deps, asRequest(request)),
    mountVehicle: (request) => mountVehicle(deps, asRequest(request)),
    driveVehicle: (request) => driveVehicle(deps, asRequest(request)),
    dismountVehicle: (request = {}) => dismountVehicle(deps, asRequest(request)),
    glide: (request) => glide(deps, asRequest(request)),
    observePortal: (positions) => observePortal(deps, positions),
    activatePortal: (request) => activatePortal(deps, asRequest(request)),
    traversePortal: (request) => traversePortal(deps, asRequest(request)),
    excavate: (request) => excavate(deps, asRequest(request)),
    pillar: (request) => pillar(deps, asRequest(request)),
    gather: (request) => gather(deps, asRequest(request)),
    plant: (request) => plant(planting, asRequest(request)),
    placeBlock: (request) => placeBlock(deps, asRequest(request)),
    placeTorch: (request) => placeTorch(deps, asRequest(request)),
    toolRequirement: (request) => toolRequirement(deps, asRequest(request)),
    holdItem: (request) => holdItem(deps, asRequest(request)),
    fishOnce: (request) => fishOnce(deps, asRequest(request)),
    readDropFacts: (request = {}) => readDropFacts(deps, asRequest(request)),
    pickup: (request) => pickup(deps, asRequest(request)),
    readSupplyFacts: (request) => readSupplyFacts(deps, asRequest(request)),
    readVehicleFacts: () => readVehicleFacts(deps),
    findItem: (request) => findItem(deps, asRequest(request)),
    querySpatial: (request) => querySpatial(deps, asRequest(request)),
    markPlace: (request) => markPlace(deps, asRequest(request)),
    inspectBox: (request) => inspectBox(deps, asRequest(request)),
    engageEntity: (request) => engageEntity(deps, asRequest(request)),
    shootEntity: (request) => shootEntity(deps, asRequest(request)),
    applyBuildBatch: (request) => applyBuildBatch(deps, asRequest(request)),
  };
  return Object.freeze(capabilities);
}
