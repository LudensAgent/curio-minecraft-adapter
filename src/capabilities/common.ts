/**
 * Shared capability bookkeeping: frozen scope, bounded sleeps, action refs and
 * result assembly. It deliberately owns no map, ledger or queue.
 */

import type { MinecraftActionResult } from "../actions/types.ts";
import type { MinecraftTravelStatus } from "../navigation/types.ts";
import type {
  MinecraftCapabilityActionRef,
  MinecraftCapabilityBody,
  MinecraftCapabilityResultBase,
  MinecraftCapabilityScope,
  MinecraftCapabilityStatus,
  MinecraftCapabilityVec3,
} from "./types.ts";

export interface MinecraftCapabilityContext {
  readonly body: MinecraftCapabilityBody;
  readonly now: () => number;
  readonly scope: MinecraftCapabilityScope;
  readonly startedAt: number;
}

export function createCapabilityContext(
  body: MinecraftCapabilityBody,
  options: { readonly worldGeneration?: string; readonly now?: () => number }
): MinecraftCapabilityContext {
  const identity = body.readEnvironmentIdentity();
  const now = options.now ?? Date.now;
  const scope: MinecraftCapabilityScope = Object.freeze({
    worldIdentity: identity.worldIdentity,
    worldGeneration: options.worldGeneration ?? "",
    dimension: identity.dimension,
    sourceEpoch: identity.sourceEpoch,
    environmentRevision: identity.environmentRevision,
    ownerId: identity.ownerId ?? null,
  });
  return Object.freeze({
    body,
    now,
    scope,
    startedAt: now(),
  });
}

/** True when the current identity still belongs to the frozen owned world. */
export function sameCapabilityWorld(
  context: MinecraftCapabilityContext,
  identity: { readonly worldIdentity: string; readonly ownerId?: string }
): boolean {
  return (
    identity.worldIdentity === context.scope.worldIdentity &&
    (context.scope.ownerId === null || (identity.ownerId ?? null) === context.scope.ownerId)
  );
}

/** True when the same owner/world/dimension/epoch still backs the body. */
export function capabilityScopeCurrent(context: MinecraftCapabilityContext): boolean {
  const identity = context.body.readEnvironmentIdentity();
  return (
    sameCapabilityWorld(context, identity) &&
    identity.dimension === context.scope.dimension &&
    identity.sourceEpoch === context.scope.sourceEpoch &&
    identity.environmentRevision === context.scope.environmentRevision
  );
}

export function actionRef(receipt: MinecraftActionResult): MinecraftCapabilityActionRef {
  return Object.freeze({
    actionId: receipt.actionId,
    actionType: receipt.actionType,
    status: receipt.status,
    stopReason: receipt.stopReason,
  });
}

export interface MinecraftDispatchBlocker {
  readonly status: "cancelled" | "unknown" | "blocked";
  readonly stopReason: "aborted" | "scope_changed" | "timeout";
}

/**
 * Re-validates a frozen capability delegation before a side-effecting B05
 * dispatch. It does not replace the B05 write permit; it only prevents a
 * later action from being attributed to a delegation whose environment or
 * budget already changed.
 */
export function dispatchBlocker(
  context: MinecraftCapabilityContext,
  signal: AbortSignal | undefined,
  deadline?: number,
  dispatched = false
): MinecraftDispatchBlocker | null {
  if (signal?.aborted) {
    return { status: "cancelled", stopReason: "aborted" };
  }
  if (deadline !== undefined && context.now() >= deadline) {
    return dispatched
      ? { status: "unknown", stopReason: "timeout" }
      : { status: "blocked", stopReason: "timeout" };
  }
  if (!capabilityScopeCurrent(context)) {
    return dispatched
      ? { status: "unknown", stopReason: "scope_changed" }
      : { status: "blocked", stopReason: "scope_changed" };
  }
  return null;
}

/** A receipt that may have changed the world but could not be read back. */
export function actionIsUnknown(receipt: MinecraftActionResult): boolean {
  return receipt.status === "unknown" || !receipt.effectsKnown;
}

/**
 * Rewrites B09 travel_to hints that reference input fields (`editAuthorization`
 * and optionally `budget.*`) not accepted by the wrapping capability.
 */
export function rewriteNavEditAuthorizationHint(
  detail: string,
  capabilityName: string,
  options?: { readonly stripBudgetCapHint?: boolean }
): string {
  let rewritten = detail.replaceAll(
    /editAuthorization not supplied \(pass editAuthorization: (\{[^()]*?\}) to authorize (bridging gaps|clearing blocking cells)\)/g,
    (_hint, authorization: string, purpose: string) => {
      const alternative = purpose === "bridging gaps" ? "place floor support with block.place" : "clear blocking cells with block.mine";
      return `${capabilityName} does not accept editAuthorization (use move.travel_to with editAuthorization: ${authorization} or ${alternative})`;
    }
  );
  if (options?.stripBudgetCapHint === true) {
    rewritten = rewritten.replaceAll(
      / \(custom cap below default \d+; omit budget\.[A-Za-z0-9_]+ to use default\)/g,
      ""
    );
  }
  return rewritten;
}

/**
 * One mapping from a B09 travel status to a B10 capability outcome. ARRIVED is
 * reached only when the caller already required a measured stance; callers that
 * handle ARRIVED specially still classify every other terminal status here.
 */
export function mapNavigationStatus(status: MinecraftTravelStatus): MinecraftCapabilityStatus {
  switch (status) {
    case "ARRIVED":
      return "completed";
    case "CANCELLED":
      return "cancelled";
    case "PARTIAL":
    case "TIMEOUT":
    case "BUDGET_EXHAUSTED":
      return "partial";
    case "BLOCKED":
    case "NO_PATH":
    case "INSUFFICIENT_EVIDENCE":
      return "blocked";
    case "BUSY":
      return "rejected";
    case "UNAVAILABLE":
      return "unavailable";
    case "FAILED":
      return "unknown";
  }
}

/** One mapping from a B05 receipt to a capability outcome and stop reason. */
export function mapActionReceiptStatus(receipt: MinecraftActionResult): {
  readonly status: MinecraftCapabilityStatus;
  readonly stopReason: string | null;
} {
  if (receipt.status === "completed") return { status: "completed", stopReason: null };
  if (receipt.status === "cancelled") {
    return { status: "cancelled", stopReason: receipt.stopReason ?? "aborted" };
  }
  if (actionIsUnknown(receipt)) {
    return { status: "unknown", stopReason: receipt.stopReason ?? "effect_unknown" };
  }
  if (receipt.status === "rejected") {
    return { status: "rejected", stopReason: receipt.stopReason ?? "rejected" };
  }
  return { status: "partial", stopReason: receipt.stopReason ?? receipt.status };
}

/** Abortable delay; resolves `false` when the signal fires first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(signal === undefined || !signal.aborted);
  return new Promise<boolean>((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function finiteVec3(value: unknown): MinecraftCapabilityVec3 | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.x !== "number" ||
    !Number.isFinite(record.x) ||
    typeof record.y !== "number" ||
    !Number.isFinite(record.y) ||
    typeof record.z !== "number" ||
    !Number.isFinite(record.z)
  ) {
    return null;
  }
  return Object.freeze({ x: record.x, y: record.y, z: record.z });
}

export function horizontalDistance(
  left: MinecraftCapabilityVec3,
  right: MinecraftCapabilityVec3
): number {
  return Math.hypot(left.x - right.x, left.z - right.z);
}

export function distance(
  left: MinecraftCapabilityVec3,
  right: MinecraftCapabilityVec3
): number {
  return Math.hypot(left.x - right.x, left.y - right.y, left.z - right.z);
}

export function yawToward(
  from: MinecraftCapabilityVec3,
  to: MinecraftCapabilityVec3
): number {
  return Math.atan2(-(to.x - from.x), -(to.z - from.z));
}

export function assertFiniteVec3(value: unknown, name: string): void {
  if (finiteVec3(value) === null) {
    throw new TypeError(`${name} must be a finite {x,y,z} vector`);
  }
}

export function assertBlockPosition(value: unknown, name: string): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${name} must be an integer block position`);
  }
  const record = value as Record<string, unknown>;
  if (
    !Number.isInteger(record.x) ||
    !Number.isInteger(record.y) ||
    !Number.isInteger(record.z)
  ) {
    throw new TypeError(`${name} must be an integer block position`);
  }
}

export function boundedNumber(
  value: unknown,
  name: string,
  min: number,
  max: number,
  fallback: number
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new TypeError(`${name} must be a finite number between ${min} and ${max}`);
  }
  return value;
}

export function nonEmptyString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

export function boundedInteger(
  value: unknown,
  name: string,
  min: number,
  max: number,
  fallback: number
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    throw new TypeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value as number;
}

export function capabilityResultBase(
  context: MinecraftCapabilityContext,
  fields: {
    readonly status: MinecraftCapabilityStatus;
    readonly stopReason: string | null;
    readonly summary: string;
    readonly beforeCaptureId: string | null;
    readonly afterCaptureId: string | null;
    readonly actions: readonly MinecraftCapabilityActionRef[];
    readonly diagnostics?: readonly string[];
  }
): MinecraftCapabilityResultBase {
  return Object.freeze({
    status: fields.status,
    stopReason: fields.stopReason,
    summary: fields.summary,
    startedAt: context.startedAt,
    returnedAt: context.now(),
    scope: context.scope,
    beforeCaptureId: fields.beforeCaptureId,
    afterCaptureId: fields.afterCaptureId,
    actions: Object.freeze([...fields.actions]),
    diagnostics: Object.freeze([...(fields.diagnostics ?? [])]),
  });
}

