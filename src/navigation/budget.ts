/**
 * Cumulative navigation budget. A segment, replan, search retry or continuation
 * never resets a spent field; only an explicit continuation extension raises a
 * limit.
 */

import type {
  MinecraftNavigationBudget,
  MinecraftNavigationBudgetReport,
  MinecraftNavigationLimits,
  MinecraftNavigationUsage,
} from "./types.ts";

export const DEFAULT_NAVIGATION_LIMITS: MinecraftNavigationLimits = Object.freeze({
  maxWallTimeMs: 120_000,
  maxDistance: 4096,
  maxSegments: 256,
  maxActions: 1024,
  maxSearchRuns: 128,
  maxSearchNodes: 32_768,
  maxSearchEdges: 262_144,
  maxSurfaceReads: 2_097_152,
  maxSections: 384,
  maxVerifications: 2048,
  maxFrontierProbes: 128,
  maxReplans: 96,
  perSegmentTimeoutMs: 12_000,
});

export const EMPTY_NAVIGATION_USAGE: MinecraftNavigationUsage = Object.freeze({
  wallTimeMs: 0,
  distance: 0,
  segments: 0,
  actions: 0,
  searchRuns: 0,
  searchNodes: 0,
  searchEdges: 0,
  surfaceReads: 0,
  sectionsPrepared: 0,
  verifications: 0,
  frontierProbes: 0,
  replans: 0,
});

const BUDGET_FIELDS = Object.freeze([
  "maxWallTimeMs",
  "maxDistance",
  "maxSegments",
  "maxActions",
  "maxSearchRuns",
  "maxSearchNodes",
  "maxSearchEdges",
  "maxSurfaceReads",
  "maxSections",
  "maxVerifications",
  "maxFrontierProbes",
  "maxReplans",
  "perSegmentTimeoutMs",
] as const);

function limitValue(value: unknown, field: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${field} must be a positive finite number`);
  }
  if (field !== "maxDistance" && field !== "maxWallTimeMs") {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`${field} must be a safe integer`);
    }
  }
  return value;
}

export function resolveNavigationLimits(
  partial: MinecraftNavigationBudget | undefined,
  defaults: MinecraftNavigationLimits = DEFAULT_NAVIGATION_LIMITS
): MinecraftNavigationLimits {
  const budget = partial ?? {};
  return Object.freeze({
    maxWallTimeMs: limitValue(
      budget.maxWallTimeMs,
      "maxWallTimeMs",
      defaults.maxWallTimeMs
    ),
    maxDistance: limitValue(budget.maxDistance, "maxDistance", defaults.maxDistance),
    maxSegments: limitValue(budget.maxSegments, "maxSegments", defaults.maxSegments),
    maxActions: limitValue(budget.maxActions, "maxActions", defaults.maxActions),
    maxSearchRuns: limitValue(
      budget.maxSearchRuns,
      "maxSearchRuns",
      defaults.maxSearchRuns
    ),
    maxSearchNodes: limitValue(
      budget.maxSearchNodes,
      "maxSearchNodes",
      defaults.maxSearchNodes
    ),
    maxSearchEdges: limitValue(
      budget.maxSearchEdges,
      "maxSearchEdges",
      defaults.maxSearchEdges
    ),
    maxSurfaceReads: limitValue(
      budget.maxSurfaceReads,
      "maxSurfaceReads",
      defaults.maxSurfaceReads
    ),
    maxSections: limitValue(
      budget.maxSections,
      "maxSections",
      defaults.maxSections
    ),
    maxVerifications: limitValue(
      budget.maxVerifications,
      "maxVerifications",
      defaults.maxVerifications
    ),
    maxFrontierProbes: limitValue(
      budget.maxFrontierProbes,
      "maxFrontierProbes",
      defaults.maxFrontierProbes
    ),
    maxReplans: limitValue(budget.maxReplans, "maxReplans", defaults.maxReplans),
    perSegmentTimeoutMs: limitValue(
      budget.perSegmentTimeoutMs,
      "perSegmentTimeoutMs",
      defaults.perSegmentTimeoutMs
    ),
  });
}

/** Raises only named limits; a value below the current limit is rejected. */
export function extendNavigationLimits(
  limits: MinecraftNavigationLimits,
  extension: MinecraftNavigationBudget | undefined
): MinecraftNavigationLimits {
  if (extension === undefined) return limits;
  const next: Record<string, number> = { ...limits };
  for (const field of BUDGET_FIELDS) {
    const value = extension[field];
    if (value === undefined) continue;
    const resolved = limitValue(value, field, limits[field]);
    if (resolved < limits[field]) {
      throw new Error(`${field} cannot be reduced by a continuation`);
    }
    next[field] = resolved;
  }
  return Object.freeze(next as unknown as MinecraftNavigationLimits);
}

export function addNavigationUsage(
  used: MinecraftNavigationUsage,
  delta: Partial<MinecraftNavigationUsage>
): MinecraftNavigationUsage {
  return Object.freeze({
    wallTimeMs: used.wallTimeMs + (delta.wallTimeMs ?? 0),
    distance: used.distance + (delta.distance ?? 0),
    segments: used.segments + (delta.segments ?? 0),
    actions: used.actions + (delta.actions ?? 0),
    searchRuns: used.searchRuns + (delta.searchRuns ?? 0),
    searchNodes: used.searchNodes + (delta.searchNodes ?? 0),
    searchEdges: used.searchEdges + (delta.searchEdges ?? 0),
    surfaceReads: used.surfaceReads + (delta.surfaceReads ?? 0),
    sectionsPrepared: used.sectionsPrepared + (delta.sectionsPrepared ?? 0),
    verifications: used.verifications + (delta.verifications ?? 0),
    frontierProbes: used.frontierProbes + (delta.frontierProbes ?? 0),
    replans: used.replans + (delta.replans ?? 0),
  });
}

/**
 * Returns the first exhausted search resource, or null. Search gating is
 * separate from execution gating: an exhausted search resource blocks the next
 * search but not the verification/execution of a retained candidate. Section
 * preparation is a shared read resource, not a search attempt; an exhausted
 * preparation budget still lets a search start with a positive per-search cap,
 * though a multi-section search may then end as budget-exhausted.
 */
export function exhaustedSearchField(
  limits: MinecraftNavigationLimits,
  used: MinecraftNavigationUsage
): string | null {
  if (used.searchRuns >= limits.maxSearchRuns) return "maxSearchRuns";
  if (used.searchNodes >= limits.maxSearchNodes) return "maxSearchNodes";
  if (used.searchEdges >= limits.maxSearchEdges) return "maxSearchEdges";
  if (used.surfaceReads >= limits.maxSurfaceReads) return "maxSurfaceReads";
  if (used.replans >= limits.maxReplans) return "maxReplans";
  return null;
}

export function budgetReport(
  limits: MinecraftNavigationLimits,
  used: MinecraftNavigationUsage
): MinecraftNavigationBudgetReport {
  return Object.freeze({
    limits,
    used,
    remaining: Object.freeze({
      wallTimeMs: Math.max(0, limits.maxWallTimeMs - used.wallTimeMs),
      distance: Math.max(0, limits.maxDistance - used.distance),
      segments: Math.max(0, limits.maxSegments - used.segments),
      actions: Math.max(0, limits.maxActions - used.actions),
      searchRuns: Math.max(0, limits.maxSearchRuns - used.searchRuns),
      verifications: Math.max(
        0,
        limits.maxVerifications - used.verifications
      ),
      frontierProbes: Math.max(
        0,
        limits.maxFrontierProbes - used.frontierProbes
      ),
    }),
  });
}
