/**
 * B10 portal facts and explicit cross-dimension traversal.
 *
 * An observed portal block is an endpoint fact, not a paired or traversable
 * connection. Traversal only enters a caller-supplied entrance that is still
 * the expected block, waits for a real dimension/source-epoch change, and then
 * remeasures feet, support and portal contact in the new dimension. It never
 * builds a frame, gathers materials, scans for a portal, or walks further after
 * the exit. Activation is a separate explicit call with a caller-supplied
 * frame, interior cell and ignition item.
 */

import type { MinecraftObservationSnapshot } from "../perception/snapshot.ts";
import type { MinecraftBlockPosition } from "../perception/snapshot.ts";
import type {
  MinecraftActivatePortalRequest,
  MinecraftActivatePortalResult,
  MinecraftCapabilityStatus,
  MinecraftCapabilityVec3,
  MinecraftPortalObservationFacts,
  MinecraftPortalFactsResult,
  MinecraftPortalKind,
  MinecraftPortalTransition,
  MinecraftTraversePortalRequest,
  MinecraftTraversePortalResult,
} from "./types.ts";
import {
  actionIsUnknown,
  actionRef,
  assertBlockPosition,
  boundedInteger,
  capabilityResultBase,
  capabilityScopeCurrent,
  createCapabilityContext,
  dispatchBlocker,
  distance,
  finiteVec3,
  mapActionReceiptStatus,
  nonEmptyString,
  sameCapabilityWorld,
  sleep,
  yawToward,
} from "./common.ts";
import type { MinecraftCapabilityDependencies } from "./types.ts";
import {
  booleanValue,
  feetOf,
  isPassableBlock,
  isSupportBlock,
  onGroundOf,
  portalKindOf,
  supportBlockOf,
} from "./observe.ts";

const PORTAL_ENTRY_ACTIONS = 12;
const PORTAL_ENTRY_BLOCK_MS = 250;
const PORTAL_ENTRY_STEP_UP_MS = 350;
const PORTAL_STEP_UP_MIN_DY = 0.5;
const PORTAL_STEP_UP_MAX_DY = 1.25;
const PORTAL_STEP_UP_HORIZONTAL_REACH = 2.2;
const PORTAL_POLL_MS = 200;
const PORTAL_EXIT_MEASURE_SETTLE_MS = 2_500;
const PORTAL_REACH = 4;

export function describeNetherPortalOpening(
  readBlocks: (positions: readonly MinecraftBlockPosition[]) => {
    readonly facts: readonly {
      readonly status: string;
      readonly block: string | null;
      readonly properties?: Readonly<Record<string, unknown>> | null;
    }[];
  },
  pos: MinecraftBlockPosition
): string | null {
  const { facts } = readBlocks([
    pos,
    { x: pos.x, y: pos.y - 1, z: pos.z },
    { x: pos.x, y: pos.y - 2, z: pos.z },
    { x: pos.x, y: pos.y - 3, z: pos.z },
    { x: pos.x, y: pos.y + 1, z: pos.z },
  ]);
  const root = facts[0];
  if (root === undefined || root.status !== "observed" || root.block !== "nether_portal") {
    return null;
  }
  let floorY = pos.y;
  for (let i = 1; i <= 3; i += 1) {
    const below = facts[i];
    if (below !== undefined && below.status === "observed" && below.block === "nether_portal") {
      floorY = pos.y - i;
    } else {
      break;
    }
  }
  const above = facts[4];
  const lintelBlocked =
    floorY < pos.y &&
    above !== undefined &&
    above.status === "observed" &&
    above.block !== null &&
    above.block !== "nether_portal" &&
    above.block !== "air" &&
    above.block !== "cave_air" &&
    above.block !== "void_air";
  const lintelNote = lintelBlocked
    ? `; top frame ${above.block} at y=${pos.y + 1} blocks head at y=${pos.y} (enter at y=${floorY}, do not mine frame)`
    : "";
  const axis = root.properties?.axis;
  if (axis === "x") {
    return `nether_portal axis=x opens on N/S at floor y=${floorY}: (${pos.x},${floorY},${pos.z - 1}) or (${pos.x},${floorY},${pos.z + 1}) (E/W are frame pillars)${lintelNote}`;
  }
  if (axis === "z") {
    return `nether_portal axis=z opens on E/W at floor y=${floorY}: (${pos.x - 1},${floorY},${pos.z}) or (${pos.x + 1},${floorY},${pos.z}) (N/S are frame pillars)${lintelNote}`;
  }
  return floorY !== pos.y ? `nether_portal floor is at y=${floorY}${lintelNote}` : null;
}

export function observePortal(
  deps: MinecraftCapabilityDependencies,
  positions: readonly MinecraftBlockPosition[]
): MinecraftPortalFactsResult {
  const read = deps.body.readBlocks(positions);
  const observations: MinecraftPortalObservationFacts[] = read.facts.map((fact) =>
    Object.freeze({
      position: fact.position,
      status: fact.status,
      block: fact.block,
      properties: fact.properties,
      kind: portalKindOf(fact.block),
      dimension: read.dimension,
      sourceEpoch: read.sourceEpoch,
      observedAt: fact.observedAt,
      source: "local_sensor" as const,
      ...(fact.diagnostic === undefined ? {} : { diagnostic: fact.diagnostic }),
    })
  );
  return Object.freeze({
    dimension: read.dimension,
    sourceEpoch: read.sourceEpoch,
    worldIdentity: read.worldIdentity,
    capturedAt: read.capturedAt,
    observations: Object.freeze(observations),
  });
}

/**
 * B10 explicit portal activation: the caller supplies the observed frame
 * block, the exact interior cell and the ignition item. The adapter uses that
 * item once, then waits for the portal block to be read back. It never builds
 * a frame, gathers materials or chooses an ignition target.
 */
export async function activatePortal(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftActivatePortalRequest
): Promise<MinecraftActivatePortalResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];
  const diagnostics: string[] = [];

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    fields: {
      frameBefore: string | null;
      portalBefore: string | null;
      portalAfter: string | null;
      activated: boolean;
    },
    after: MinecraftObservationSnapshot | null
  ): MinecraftActivatePortalResult {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions,
        diagnostics,
      }),
      frame: request.frame,
      frameBefore: fields.frameBefore,
      portalCell: request.portalCell,
      portalBefore: fields.portalBefore,
      portalAfter: fields.portalAfter,
      expectedPortal: request.expectedPortal,
      activated: fields.activated,
    });
  }

  try {
    assertBlockPosition(request.frame, "frame");
    assertBlockPosition(request.portalCell, "portalCell");
    const expectedFrameBlock = nonEmptyString(request.expectedFrameBlock, "expectedFrameBlock");
    const item = nonEmptyString(request.item, "item");
    if (request.expectedPortal !== "nether_portal" && request.expectedPortal !== "end_portal") {
      throw new TypeError("expectedPortal must be nether_portal or end_portal");
    }
    before = deps.body.captureSnapshot();
    const start = feetOf(before);
    if (start === null) {
      return finish("blocked", "position_unreadable", "portal activation needs a measured body position", {
        frameBefore: null, portalBefore: null, portalAfter: null, activated: false,
      }, before);
    }
    if (booleanValue(before, "self.alive") === false) {
      return finish("blocked", "body_not_alive", "the body is not alive", {
        frameBefore: null, portalBefore: null, portalAfter: null, activated: false,
      }, before);
    }
    if (booleanValue(before, "self.in_lava") === true) {
      return finish("blocked", "unsafe_body_state", "the body is in lava", {
        frameBefore: null, portalBefore: null, portalAfter: null, activated: false,
      }, before);
    }
    if (
      distance(
        { x: start.x, y: start.y + 1.62, z: start.z },
        { x: request.frame.x + 0.5, y: request.frame.y + 0.5, z: request.frame.z + 0.5 }
      ) > PORTAL_REACH
    ) {
      return finish("blocked", "frame_out_of_reach", "the frame is beyond the body's reach", {
        frameBefore: null, portalBefore: null, portalAfter: null, activated: false,
      }, before);
    }
    const facts = deps.body.readBlocks([request.frame, request.portalCell]).facts;
    const frameFact = facts[0];
    const portalFact = facts[1];
    if (frameFact.status !== "observed" || portalFact.status !== "observed") {
      return finish("blocked", "cell_not_observed", "the frame or portal cell is not currently loaded", {
        frameBefore: frameFact.block, portalBefore: portalFact.block, portalAfter: null,
        activated: false,
      }, before);
    }
    if (frameFact.block !== expectedFrameBlock) {
      return finish("blocked", "frame_identity_mismatch", `the frame is ${frameFact.block}, not ${expectedFrameBlock}`, {
        frameBefore: frameFact.block, portalBefore: portalFact.block, portalAfter: null,
        activated: false,
      }, before);
    }
    if (portalFact.block === request.expectedPortal) {
      return finish("completed", "already_active", "the requested portal block is already active", {
        frameBefore: frameFact.block, portalBefore: portalFact.block,
        portalAfter: portalFact.block, activated: false,
      }, before);
    }
    if (!isPassableBlock(portalFact)) {
      return finish("blocked", "portal_cell_occupied", `the portal cell is ${portalFact.block ?? "unknown"}`, {
        frameBefore: frameFact.block, portalBefore: portalFact.block, portalAfter: null,
        activated: false,
      }, before);
    }
    // Local frame-adjacency evidence, not a full multiblock validator: at least
    // one neighbouring frame block must be observed before the ignition item is
    // spent. Unknown neighbours are not treated as a valid frame.
    const neighbours = deps.body.readBlocks([
      { x: request.portalCell.x - 1, y: request.portalCell.y, z: request.portalCell.z },
      { x: request.portalCell.x + 1, y: request.portalCell.y, z: request.portalCell.z },
      { x: request.portalCell.x, y: request.portalCell.y, z: request.portalCell.z - 1 },
      { x: request.portalCell.x, y: request.portalCell.y, z: request.portalCell.z + 1 },
      { x: request.portalCell.x, y: request.portalCell.y - 1, z: request.portalCell.z },
      { x: request.portalCell.x, y: request.portalCell.y + 1, z: request.portalCell.z },
    ]).facts;
    const frameNames =
      request.expectedPortal === "nether_portal"
        ? new Set(["obsidian", "crying_obsidian"])
        : new Set(["end_portal_frame"]);
    const observedNeighbours = neighbours.filter((fact) => fact.status === "observed");
    if (observedNeighbours.length < neighbours.length) {
      return finish("blocked", "frame_shape_unknown", "one or more frame-adjacent cells are unreadable", {
        frameBefore: frameFact.block, portalBefore: portalFact.block, portalAfter: null,
        activated: false,
      }, before);
    }
    if (!observedNeighbours.some((fact) => fact.block !== null && frameNames.has(fact.block))) {
      return finish("blocked", "frame_shape_unsupported", "no observed frame block is adjacent to the portal cell", {
        frameBefore: frameFact.block, portalBefore: portalFact.block, portalAfter: null,
        activated: false,
      }, before);
    }
    const faceOffset = {
      x: request.portalCell.x - request.frame.x,
      y: request.portalCell.y - request.frame.y,
      z: request.portalCell.z - request.frame.z,
    };
    const clickFace =
      faceOffset.x === 0 && faceOffset.y === 1 && faceOffset.z === 0
        ? ("up" as const)
        : faceOffset.x === 0 && faceOffset.y === -1 && faceOffset.z === 0
          ? ("down" as const)
          : faceOffset.x === 0 && faceOffset.y === 0 && faceOffset.z === -1
            ? ("north" as const)
            : faceOffset.x === 0 && faceOffset.y === 0 && faceOffset.z === 1
              ? ("south" as const)
              : faceOffset.x === 1 && faceOffset.y === 0 && faceOffset.z === 0
                ? ("east" as const)
                : faceOffset.x === -1 && faceOffset.y === 0 && faceOffset.z === 0
                  ? ("west" as const)
                  : undefined;
    if (request.expectedPortal === "nether_portal" && clickFace === undefined) {
      return finish(
        "blocked",
        "frame_not_adjacent",
        `frame (${request.frame.x},${request.frame.y},${request.frame.z}) is not face-adjacent to portalCell (${request.portalCell.x},${request.portalCell.y},${request.portalCell.z}); pass an obsidian frame block directly adjacent to portalCell`,
        {
          frameBefore: frameFact.block, portalBefore: portalFact.block, portalAfter: null,
          activated: false,
        },
        before
      );
    }
    const blockedBeforeIgnition = dispatchBlocker(context, request.signal, undefined, actions.length > 0);
    if (blockedBeforeIgnition !== null) {
      return finish(blockedBeforeIgnition.status, blockedBeforeIgnition.stopReason, "activation stopped before the ignition dispatch", {
        frameBefore: frameFact.block, portalBefore: portalFact.block, portalAfter: null,
        activated: false,
      }, before);
    }
    const useTarget: Parameters<typeof deps.body.actions.useItem>[0]["target"] =
      clickFace === undefined
        ? { kind: "block", position: request.frame, expectedBlock: expectedFrameBlock }
        : {
            kind: "block",
            position: request.frame,
            expectedBlock: expectedFrameBlock,
            face: clickFace,
          };
    const receipt = await deps.body.actions.useItem({
      item,
      target: useTarget,
      ...(request.inventorySlot === undefined ? {} : { inventorySlot: request.inventorySlot }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    actions.push(actionRef(receipt));
    const mapped = mapActionReceiptStatus(receipt);
    if (mapped.status === "rejected" || mapped.status === "cancelled") {
      const after = receipt.status === "unknown" ? null : deps.body.captureSnapshot();
      return finish(mapped.status, mapped.stopReason, `portal activation stopped: ${mapped.stopReason}`, {
        frameBefore: frameFact.block, portalBefore: portalFact.block, portalAfter: null,
        activated: false,
      }, after);
    }
    // A block-target B05 use reads the *frame* back; igniting a portal changes
    // the adjacent interior cell, so the receipt may be partial/unknown even
    // when the portal activated. Poll the exact portal cell for the real
    // effect, and keep an unconfirmed receipt unknown only if it never appears.
    const deadline = context.now() + 1500;
    let last: MinecraftObservationSnapshot | null = deps.body.captureSnapshot();
    while (context.now() < deadline) {
      if (request.signal?.aborted) {
        return finish("cancelled", "aborted", "portal activation was cancelled", {
          frameBefore: frameFact.block, portalBefore: portalFact.block, portalAfter: null,
          activated: false,
        }, last);
      }
      const blocked = dispatchBlocker(context, request.signal, undefined, actions.length > 0);
      if (blocked !== null) {
        return finish(blocked.status, blocked.stopReason, "activation stopped while polling: the delegation is no longer current", {
          frameBefore: frameFact.block, portalBefore: portalFact.block, portalAfter: null,
          activated: false,
        }, last);
      }
      const read = deps.body.readBlocks([request.portalCell]).facts[0];
      if (read.status === "observed" && read.block === request.expectedPortal) {
        return finish("completed", null, "portal activation read back the active portal block", {
          frameBefore: frameFact.block, portalBefore: portalFact.block,
          portalAfter: read.block, activated: true,
        }, last);
      }
      await sleep(150, request.signal);
      last = deps.body.captureSnapshot();
    }
    const finalBlocker = dispatchBlocker(
      context,
      request.signal,
      undefined,
      actions.length > 0
    );
    if (finalBlocker !== null) {
      return finish(finalBlocker.status, finalBlocker.stopReason, "activation stopped after waiting: the delegation is no longer current", {
        frameBefore: frameFact.block, portalBefore: portalFact.block, portalAfter: null,
        activated: false,
      }, last);
    }
    const final = deps.body.readBlocks([request.portalCell]).facts[0];
    const portalAfterLabel = final.status === "observed" ? (final.block ?? "unknown") : "unobserved";
    const postEvidence =
      `frame=(${request.frame.x},${request.frame.y},${request.frame.z}) face=${clickFace ?? "default"} ` +
      `portalCell=(${request.portalCell.x},${request.portalCell.y},${request.portalCell.z}) portalAfter=${portalAfterLabel}` +
      (request.expectedPortal === "nether_portal" && portalAfterLabel === "fire"
        ? " (fire ignited in portalCell without forming nether_portal; verify the obsidian frame is a closed rectangle with at least 2x3 interior air)"
        : "");
    if (actionIsUnknown(receipt)) {
      return finish(
        "unknown",
        receipt.stopReason ?? "activation_unknown",
        `the ignition effect is unknown and no portal block was read back (${postEvidence})`,
        {
          frameBefore: frameFact.block, portalBefore: portalFact.block,
          portalAfter: final.block, activated: false,
        },
        last
      );
    }
    return finish(
      "partial",
      "activation_not_observed",
      `the ignition returned but the portal block was not read back (${postEvidence})`,
      {
        frameBefore: frameFact.block, portalBefore: portalFact.block,
        portalAfter: final.block, activated: false,
      },
      last
    );
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      { frameBefore: null, portalBefore: null, portalAfter: null, activated: false },
      before
    );
  }
}

function eyeCell(snapshot: MinecraftObservationSnapshot): MinecraftBlockPosition | null {
  const observation = snapshot.observations.find((entry) => entry.key === "self.eye_position");
  const eye =
    observation?.status === "observed" &&
    observation.value?.type === "json" &&
    observation.value.schemaId === "minecraft.vec3.v1"
      ? finiteVec3(observation.value.value)
      : null;
  if (eye === null) return null;
  return { x: Math.floor(eye.x), y: Math.floor(eye.y), z: Math.floor(eye.z) };
}

export async function traversePortal(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftTraversePortalRequest
): Promise<MinecraftTraversePortalResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];
  const diagnostics: string[] = [];
  let spatialIngest: "accepted" | "rejected" | "unavailable" | null =
    deps.spatial === undefined ? "unavailable" : null;

  async function ingestExit(snapshot: MinecraftObservationSnapshot | null): Promise<void> {
    if (deps.spatial === undefined || snapshot === null) return;
    try {
      const report = await deps.spatial.ingestSnapshot(snapshot);
      spatialIngest = report.ok ? "accepted" : "rejected";
      if (!report.ok) diagnostics.push("the exit capture was rejected by the spatial owner");
    } catch (error) {
      spatialIngest = "rejected";
      diagnostics.push(
        `spatial ingestion failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    fields: {
      entered: boolean;
      transition: MinecraftPortalTransition | null;
      position: MinecraftCapabilityVec3 | null;
      onGround: boolean | null;
      supportBlock: string | null;
      exitFeetBlock: string | null;
      bodyInPortal: boolean | null;
    },
    after: MinecraftObservationSnapshot | null
  ): MinecraftTraversePortalResult {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions,
        diagnostics,
      }),
      entrance: request.entrance,
      expectedBlock: request.expectedBlock,
      entered: fields.entered,
      transition: fields.transition,
      position: fields.position,
      onGround: fields.onGround,
      supportBlock: fields.supportBlock,
      exitFeetBlock: fields.exitFeetBlock,
      bodyInPortal: fields.bodyInPortal,
      ...(spatialIngest === null ? {} : { spatialIngest }),
    });
  }

  try {
    const entrance = request.entrance;
    if (
      entrance === null ||
      typeof entrance !== "object" ||
      !Number.isInteger(entrance.x) ||
      !Number.isInteger(entrance.y) ||
      !Number.isInteger(entrance.z)
    ) {
      throw new TypeError("entrance must be an integer block position");
    }
    if (
      request.expectedBlock !== "nether_portal" &&
      request.expectedBlock !== "end_portal" &&
      request.expectedBlock !== "end_gateway"
    ) {
      throw new TypeError("expectedBlock must be nether_portal, end_portal or end_gateway");
    }
    const expected: MinecraftPortalKind = request.expectedBlock;
    const maxWaitMs = boundedInteger(request.maxWaitMs, "maxWaitMs", 1000, 60_000, 15_000);
    before = deps.body.captureSnapshot();
    const start = feetOf(before);
    const fromDimension = context.scope.dimension;
    const fromEpoch = context.scope.sourceEpoch;
    if (start === null) {
      return finish("blocked", "position_unreadable", "portal traversal needs a measured start position", {
        entered: false, transition: null, position: null, onGround: onGroundOf(before),
        supportBlock: supportBlockOf(before), exitFeetBlock: null, bodyInPortal: null,
      }, before);
    }

    const entranceRead = deps.body.readBlocks([entrance]).facts[0];
    if (entranceRead.status !== "observed" || entranceRead.block === null) {
      return finish(
        "blocked",
        "portal_not_observed",
        `the entrance block is ${entranceRead.status}; a remembered portal is not used`,
        {
          entered: false, transition: null, position: start, onGround: onGroundOf(before),
          supportBlock: supportBlockOf(before), exitFeetBlock: null, bodyInPortal: null,
        },
        before
      );
    }
    if (entranceRead.block !== expected) {
      return finish(
        "blocked",
        "portal_identity_mismatch",
        `the entrance block is ${entranceRead.block}, not ${expected}`,
        {
          entered: false, transition: null, position: start, onGround: onGroundOf(before),
          supportBlock: supportBlockOf(before), exitFeetBlock: null, bodyInPortal: null,
        },
        before
      );
    }
    const openingNote =
      expected === "nether_portal"
        ? describeNetherPortalOpening((cells) => deps.body.readBlocks(cells), entrance)
        : null;
    const openingSuffix = openingNote === null ? "" : `; ${openingNote}`;
    const entranceCenter: MinecraftCapabilityVec3 = {
      x: entrance.x + 0.5,
      y: entrance.y + 0.5,
      z: entrance.z + 0.5,
    };
    if (distance(start, entranceCenter) > PORTAL_REACH) {
      return finish(
        "blocked",
        "portal_out_of_reach",
        `the entrance is ${distance(start, entranceCenter).toFixed(2)} blocks away; approach it first${openingSuffix}`,
        {
          entered: false, transition: null, position: start, onGround: onGroundOf(before),
          supportBlock: supportBlockOf(before), exitFeetBlock: null, bodyInPortal: null,
        },
        before
      );
    }

    const bodyCells = (): { feet: MinecraftBlockPosition | null; head: MinecraftBlockPosition | null } => {
      const current = deps.body.captureSnapshot();
      const feet = feetOf(current);
      const head = eyeCell(current);
      return {
        feet:
          feet === null
            ? null
            : { x: Math.floor(feet.x), y: Math.floor(feet.y + 0.15), z: Math.floor(feet.z) },
        head,
      };
    };
    const bodyInPortal = (): boolean | null => {
      const cells = bodyCells();
      const wanted = [cells.feet, cells.head].filter(
        (cell): cell is MinecraftBlockPosition => cell !== null
      );
      if (wanted.length === 0) return null;
      const facts = deps.body.readBlocks(wanted).facts;
      if (facts.some((fact) => fact.status === "unknown")) return null;
      return facts.some((fact) => fact.block === expected);
    };

    let entered = bodyInPortal() === true;
    const entryDeadline = context.now() + Math.min(maxWaitMs, 5000);
    while (!entered && actions.length < PORTAL_ENTRY_ACTIONS && context.now() < entryDeadline) {
      if (request.signal?.aborted) {
        return finish("cancelled", "aborted", "portal entry was cancelled", {
          entered: false, transition: null, position: feetOf(deps.body.captureSnapshot()),
          onGround: null, supportBlock: null, exitFeetBlock: null,
          bodyInPortal: bodyInPortal(),
        }, null);
      }
      if (!capabilityScopeCurrent(context)) {
        return finish("unknown", "scope_changed", "the environment changed before entering the portal", {
          entered: false, transition: null, position: null, onGround: null,
          supportBlock: null, exitFeetBlock: null, bodyInPortal: null,
        }, null);
      }
      const stepCapture = deps.body.captureSnapshot();
      const current = feetOf(stepCapture);
      if (current === null) {
        await sleep(PORTAL_ENTRY_BLOCK_MS, request.signal);
        continue;
      }
      const blockedBeforeLook = dispatchBlocker(context, request.signal, entryDeadline, actions.length > 0);
      if (blockedBeforeLook !== null) {
        return finish(blockedBeforeLook.status, blockedBeforeLook.stopReason, "portal entry stopped before the look dispatch", {
          entered: false, transition: null, position: current, onGround: null,
          supportBlock: null, exitFeetBlock: null, bodyInPortal: bodyInPortal(),
        }, null);
      }
      const look = await deps.body.actions.look({
        yaw: yawToward(current, entranceCenter),
        pitch: 0.2,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      actions.push(actionRef(look));
      if (look.status === "cancelled") {
        return finish("cancelled", look.stopReason ?? "aborted", "portal entry was cancelled", {
          entered: false, transition: null, position: current, onGround: null,
          supportBlock: null, exitFeetBlock: null, bodyInPortal: bodyInPortal(),
        }, null);
      }
      if (actionIsUnknown(look)) {
        return finish("unknown", "look_unknown", "the portal entry look outcome is unknown", {
          entered: false, transition: null, position: current, onGround: null,
          supportBlock: null, exitFeetBlock: null, bodyInPortal: null,
        }, null);
      }
      const blockedBeforePress = dispatchBlocker(context, request.signal, entryDeadline, actions.length > 0);
      if (blockedBeforePress !== null) {
        return finish(blockedBeforePress.status, blockedBeforePress.stopReason, "portal entry stopped before the movement dispatch", {
          entered: false, transition: null, position: current, onGround: null,
          supportBlock: null, exitFeetBlock: null, bodyInPortal: bodyInPortal(),
        }, null);
      }
      const entryDy = entrance.y - current.y;
      const entryHoriz = Math.hypot(entranceCenter.x - current.x, entranceCenter.z - current.z);
      const stepUpNeeded =
        entryDy > PORTAL_STEP_UP_MIN_DY &&
        entryDy <= PORTAL_STEP_UP_MAX_DY &&
        entryHoriz <= PORTAL_STEP_UP_HORIZONTAL_REACH &&
        onGroundOf(stepCapture) !== false;
      const press = await deps.body.actions.pressKeys({
        keys: stepUpNeeded ? { forward: true, jump: true } : { forward: true },
        durationMs: stepUpNeeded ? PORTAL_ENTRY_STEP_UP_MS : PORTAL_ENTRY_BLOCK_MS,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      actions.push(actionRef(press));
      if (press.status === "cancelled") {
        return finish("cancelled", press.stopReason ?? "aborted", "portal entry was cancelled while moving", {
          entered: false, transition: null, position: current, onGround: null,
          supportBlock: null, exitFeetBlock: null, bodyInPortal: bodyInPortal(),
        }, null);
      }
      if (actionIsUnknown(press)) {
        return finish("unknown", "movement_unknown", "the portal entry movement result is unknown", {
          entered: false, transition: null, position: current, onGround: null,
          supportBlock: null, exitFeetBlock: null, bodyInPortal: null,
        }, null);
      }
      entered = bodyInPortal() === true;
    }

    if (!entered) {
      const last = deps.body.captureSnapshot();
      const finalPos = feetOf(last);
      const geometryDetail =
        finalPos === null
          ? ""
          : (() => {
              const finalDy = entrance.y - finalPos.y;
              const finalHoriz = Math.hypot(entranceCenter.x - finalPos.x, entranceCenter.z - finalPos.z);
              const dyText = `${finalDy > 0 ? "+" : ""}${finalDy.toFixed(2)}`;
              const heightNote =
                finalDy > PORTAL_STEP_UP_MAX_DY ? "; exceeds single-block step-up" : "";
              return ` (position=(${finalPos.x.toFixed(2)},${finalPos.y.toFixed(2)},${finalPos.z.toFixed(2)}), dy=${dyText}, horiz=${finalHoriz.toFixed(2)}${heightNote})`;
            })();
      return finish(
        "blocked",
        "portal_entry_not_reached",
        `the body did not enter the portal block (${entrance.x},${entrance.y},${entrance.z}) within the bounded entry window${geometryDetail}${openingSuffix}`,
        {
          entered: false, transition: null, position: finalPos, onGround: onGroundOf(last),
          supportBlock: supportBlockOf(last), exitFeetBlock: null,
          bodyInPortal: bodyInPortal(),
        },
        last
      );
    }

    const deadline = context.now() + maxWaitMs;
    // Pre-wait evidence from the same owned world; used if the world/owner
    // changes while waiting, so no new-world fact completes this delegation.
    let last: MinecraftObservationSnapshot | null = deps.body.captureSnapshot();
    while (context.now() < deadline) {
      // The dimension transition is the expected outcome here, so the frozen
      // scope is not re-checked; a real change is confirmed below.
      if (request.signal?.aborted) {
        return finish("cancelled", "aborted", "portal traversal was cancelled while waiting", {
          entered: true, transition: null,
          position: last === null ? null : feetOf(last),
          onGround: last === null ? null : onGroundOf(last),
          supportBlock: last === null ? null : supportBlockOf(last),
          exitFeetBlock: null, bodyInPortal: null,
        }, last);
      }
      await sleep(PORTAL_POLL_MS, request.signal);
      const identity = deps.body.readEnvironmentIdentity();
      // A traversal must remain in the same owned world. A reconnect into a
      // different world is not evidence for this portal delegation.
      if (!sameCapabilityWorld(context, identity)) {
        return finish("unknown", "scope_changed", "the world or owner changed while waiting; this is not a portal traversal", {
          entered: true, transition: null,
          position: last === null ? null : feetOf(last),
          onGround: last === null ? null : onGroundOf(last),
          supportBlock: last === null ? null : supportBlockOf(last),
          exitFeetBlock: null, bodyInPortal: null,
        }, last);
      }
      // A traversal is a dimension change. An epoch rotation alone (for
      // example a reconnect) is not a portal transition, so it keeps waiting.
      if (identity.dimension === fromDimension) {
        if (identity.sourceEpoch !== fromEpoch) {
          diagnostics.push(
            "source epoch changed without a dimension change; not treated as traversal"
          );
        }
        continue;
      }
      // Dimension transition observed (packet_respawn). Destination chunks and
      // settled exit coordinates frequently arrive 150-1000ms after the game
      // event, so poll within a bounded settle window capped by `deadline`.
      const transitionObservedAt = context.now();
      const exitDeadline = Math.min(deadline, transitionObservedAt + PORTAL_EXIT_MEASURE_SETTLE_MS);
      let exitIdentity = identity;
      for (;;) {
        last = deps.body.captureSnapshot();
        const transition: MinecraftPortalTransition = Object.freeze({
          fromDimension,
          toDimension: exitIdentity.dimension,
          fromSourceEpoch: fromEpoch,
          toSourceEpoch: exitIdentity.sourceEpoch,
          observedAt: last.capturedAt,
        });
        const position = feetOf(last);
        const feetCell =
          position === null
            ? null
            : { x: Math.floor(position.x), y: Math.floor(position.y + 0.15), z: Math.floor(position.z) };
        const support =
          position === null
            ? null
            : {
                x: Math.floor(position.x),
                y: Math.floor(position.y - 0.05),
                z: Math.floor(position.z),
              };
        const exitRead =
          feetCell === null || support === null
            ? []
            : deps.body.readBlocks([feetCell, support]).facts;
        const exitFeet = exitRead[0]?.block ?? null;
        const exitSupport = exitRead[1] ?? null;
        const exitInPortal =
          exitFeet === null
            ? null
            : portalKindOf(exitFeet) !== null;
        const measured =
          position !== null &&
          exitRead.length === 2 &&
          exitRead[0]?.status === "observed" &&
          exitSupport !== null &&
          exitSupport.status === "observed" &&
          isSupportBlock(exitSupport);
        if (measured) {
          await ingestExit(last);
          return finish(
            "completed",
            null,
            `portal transition confirmed ${transition.fromDimension} -> ${transition.toDimension}; exit measured`,
            {
              entered: true, transition, position, onGround: onGroundOf(last),
              supportBlock: exitSupport?.block ?? null, exitFeetBlock: exitFeet,
              bodyInPortal: exitInPortal,
            },
            last
          );
        }
        if (request.signal?.aborted) {
          return finish("cancelled", "aborted", "portal traversal was cancelled while measuring exit", {
            entered: true, transition, position, onGround: onGroundOf(last),
            supportBlock: exitSupport?.block ?? null, exitFeetBlock: exitFeet,
            bodyInPortal: exitInPortal,
          }, last);
        }
        const remainingExitMs = exitDeadline - context.now();
        if (remainingExitMs <= 0) {
          diagnostics.push("the exit position or support could not be measured after the transition");
          await ingestExit(last);
          return finish(
            "partial",
            "exit_not_measured",
            "the dimension changed but the new feet/support could not be read back",
            {
              entered: true, transition, position, onGround: onGroundOf(last),
              supportBlock: exitSupport?.block ?? null, exitFeetBlock: exitFeet,
              bodyInPortal: exitInPortal,
            },
            last
          );
        }
        await sleep(Math.min(PORTAL_POLL_MS, remainingExitMs), request.signal);
        if (request.signal?.aborted) {
          return finish("cancelled", "aborted", "portal traversal was cancelled while measuring exit", {
            entered: true, transition, position, onGround: onGroundOf(last),
            supportBlock: exitSupport?.block ?? null, exitFeetBlock: exitFeet,
            bodyInPortal: exitInPortal,
          }, last);
        }
        exitIdentity = deps.body.readEnvironmentIdentity();
        if (!sameCapabilityWorld(context, exitIdentity)) {
          return finish("unknown", "scope_changed", "the world or owner changed while measuring exit; this is not a portal traversal", {
            entered: true, transition: null,
            position: feetOf(last),
            onGround: onGroundOf(last),
            supportBlock: supportBlockOf(last),
            exitFeetBlock: null, bodyInPortal: null,
          }, last);
        }
      }
    }

    last = deps.body.captureSnapshot();
    const alreadyInPortalHint =
      actions.length === 0
        ? "; body was already inside the portal before waiting (Minecraft requires stepping out of a portal block before re-entering to trigger another crossing)"
        : "";
    if (actions.length === 0) {
      diagnostics.push("body was already inside the portal before waiting; stepping out and re-entering may be required");
    }
    return finish(
      "partial",
      "transition_not_observed",
      `the body entered the portal but no dimension/source-epoch change was observed${alreadyInPortalHint}`,
      {
        entered: true, transition: null, position: feetOf(last), onGround: onGroundOf(last),
        supportBlock: supportBlockOf(last), exitFeetBlock: null,
        bodyInPortal: bodyInPortal(),
      },
      last
    );
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      {
        entered: false, transition: null, position: before === null ? null : feetOf(before),
        onGround: null, supportBlock: null, exitFeetBlock: null, bodyInPortal: null,
      },
      before
    );
  }
}
