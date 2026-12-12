/**
 * Pure descent-history helpers for authorized local edit assistance.
 *
 * A downward edit leaves a foothold behind. Recording it lets later candidates
 * avoid re-digging the return route. The history is cleared as soon as the body
 * genuinely leaves the shaft, so protection never outlives the geometry.
 */

import type { MinecraftBlockPosition } from "../perception/snapshot.ts";
import type { MinecraftNavigationVec3 } from "./types.ts";

/** One foothold abandoned by a downward local edit. */
export interface DescentTrailEntry {
  /** Block the body stood on before descending. */
  readonly support: MinecraftBlockPosition;
  /**
   * Column the body left. Recorded as return-route evidence; the current
   * layer only consumes `support` through `protectedFootholds`.
   */
  readonly column: { readonly x: number; readonly z: number };
}

/** Keep the four most recent abandoned footholds; older ones are out of reach. */
export const MAX_DESCENT_TRAIL_ENTRIES = 4;
/** A measured non-edit walk this far clears the shaft history. */
export const MIN_NON_EDIT_TRAIL_CLEAR_DISTANCE = 2.5;
const UPWARD_EPSILON = 1e-6;

function supportKey(cell: MinecraftBlockPosition): string {
  return `${cell.x},${cell.y},${cell.z}`;
}

/**
 * Applies one successful edit step to the descent history.
 *
 * `editStepDy` is the integer vertical delta of the edit. An upward edit
 * invalidates the whole trail; a horizontal edit leaves it unchanged; a
 * downward edit records the current foothold last and de-duplicates it.
 */
export function recordDescentStep(
  trail: readonly DescentTrailEntry[],
  feet: MinecraftNavigationVec3,
  editStepDy: number
): readonly DescentTrailEntry[] {
  if (editStepDy > 0) return [];
  if (editStepDy === 0) return trail;
  const support: MinecraftBlockPosition = {
    x: Math.floor(feet.x),
    y: Math.floor(feet.y) - 1,
    z: Math.floor(feet.z),
  };
  const key = supportKey(support);
  const prior = trail.filter((entry) => supportKey(entry.support) !== key);
  return [
    ...prior,
    { support, column: { x: support.x, z: support.z } },
  ].slice(-MAX_DESCENT_TRAIL_ENTRIES);
}

/**
 * Tracks the sign of the most recent non-zero edit step. A horizontal edit
 * does not erase the last vertical direction, so an explicit `+1 -> 0 -> -1`
 * sequence still looks like a reversal to the oscillation guard.
 */
export function nextPreviousStepDy(previous: number, editStepDy: number): number {
  return editStepDy === 0 ? previous : Math.sign(editStepDy);
}

/** Input describing the measured end of a non-edit segment. */
export interface DescentTrailClearInput {
  /** Edit assistance is executing; its centering walks must not clear. */
  readonly editAssistActive: boolean;
  /** Measured horizontal displacement, or null when unmeasured. */
  readonly movedHorizontal: number | null;
  readonly fromY: number;
  /** Measured feet Y, or null when the measurement is unavailable. */
  readonly toY: number | null;
}

/**
 * Clears the trail after substantial horizontal movement or any measured
 * upward movement (a step, ladder or swim out of the shaft).
 */
export function shouldClearDescentTrail(input: DescentTrailClearInput): boolean {
  if (input.editAssistActive) return false;
  if (input.toY !== null && input.toY > input.fromY + UPWARD_EPSILON) return true;
  return (
    input.movedHorizontal !== null &&
    input.movedHorizontal >= MIN_NON_EDIT_TRAIL_CLEAR_DISTANCE
  );
}
