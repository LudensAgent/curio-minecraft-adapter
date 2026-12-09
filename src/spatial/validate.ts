/**
 * Dependency validation for L5.4 projections.
 *
 * Validation compares the exact opaque version tokens returned by the read.
 * It never reads a latest value and relabels an old reference as valid, and it
 * reports an evicted/unavailable section as unavailable rather than unchanged.
 */

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts/errors";
import type { ResourceDiagnostics } from "@ludensagent/cognitive-resources/contracts";
import type {
  SpatialDependencyRef,
  SpatialRefValidation,
  SpatialScope,
  SpatialValidateRefsResult,
} from "@ludensagent/cognitive-resources/spatial/contracts";

import {
  elementVersionOf as elementVersionOfRead,
  sectionVersionOf,
  type SpatialReadRuntime,
} from "./read.ts";

const SECTION_SIZE = 16;

function parsePartitionId(
  id: string
): { cx: number; cz: number; sy: number } | null {
  const match = /^section:(-?\d+),(-?\d+),(-?\d+)$/.exec(id);
  if (match === null) return null;
  return {
    cx: Number(match[1]),
    cz: Number(match[2]),
    sy: Number(match[3]),
  };
}

function parseCellId(
  id: string
): { dim: string; x: number; y: number; z: number } | null {
  const match = /^cell:(.+):(-?\d+),(-?\d+),(-?\d+)$/.exec(id);
  if (match === null) return null;
  const x = Number(match[2]);
  const y = Number(match[3]);
  const z = Number(match[4]);
  if (
    !Number.isSafeInteger(x) ||
    !Number.isSafeInteger(y) ||
    !Number.isSafeInteger(z)
  ) {
    return null;
  }
  return { dim: match[1]!, x, y, z };
}

function sectionKey(
  runtime: SpatialReadRuntime,
  dim: string,
  cx: number,
  cz: number,
  sy: number
) {
  return { worldId: runtime.map.worldId, dim, cx, cz, sy };
}

interface PartitionVersion {
  readonly version: string | null;
  readonly detail?: string;
}

function currentPartitionVersion(
  runtime: SpatialReadRuntime,
  scope: SpatialScope,
  cx: number,
  cz: number,
  sy: number
): PartitionVersion {
  const key = sectionKey(runtime, scope.spaceId, cx, cz, sy);
  const info = runtime.map.sectionResidency(key);
  if (info.residency === "no_record") {
    return { version: "absent" };
  }
  if (info.residency !== "resident") {
    return {
      version: null,
      detail:
        info.residency === "load_failed"
          ? "section load failed and cannot be validated"
          : "section is not resident and cannot be validated now",
    };
  }
  const section = runtime.map.sectionAt(
    scope.spaceId,
    cx * SECTION_SIZE,
    sy * SECTION_SIZE,
    cz * SECTION_SIZE
  );
  if (section === null) {
    return { version: null, detail: "resident section disappeared" };
  }
  return { version: sectionVersionOf(section, runtime.sessionId) };
}

function validation(
  dependency: SpatialDependencyRef,
  status: SpatialRefValidation["status"],
  observedVersion?: string,
  detail?: string
): SpatialRefValidation {
  return Object.freeze({
    dependency,
    status,
    ...(observedVersion === undefined ? {} : { observedVersion }),
    ...(detail === undefined ? {} : { detail }),
  });
}

function validateOne(
  runtime: SpatialReadRuntime,
  scope: SpatialScope,
  dependency: SpatialDependencyRef
): SpatialRefValidation {
  switch (dependency.kind) {
    case "space": {
      if (dependency.id !== scope.spaceId || dependency.spaceId !== undefined && dependency.spaceId !== scope.spaceId) {
        return validation(
          dependency,
          "unverifiable",
          scope.sourceEpoch,
          "dependency names another space"
        );
      }
      if (dependency.version === undefined) {
        return validation(dependency, "unverifiable", scope.sourceEpoch);
      }
      return dependency.version === scope.sourceEpoch
        ? validation(dependency, "unchanged", scope.sourceEpoch)
        : validation(dependency, "changed", scope.sourceEpoch);
    }
    case "frame": {
      if (dependency.id !== scope.frameRef.resourceId) {
        return validation(dependency, "unverifiable", undefined, "dependency names another frame");
      }
      const revision = scope.frameRef.revision;
      if (dependency.version === undefined || revision === undefined) {
        return validation(dependency, "unverifiable", revision);
      }
      return dependency.version === revision
        ? validation(dependency, "unchanged", revision)
        : validation(dependency, "changed", revision);
    }
    case "partition": {
      if (dependency.spaceId !== undefined && dependency.spaceId !== scope.spaceId) {
        return validation(dependency, "unverifiable", undefined, "dependency names another space");
      }
      const parsed = parsePartitionId(dependency.id);
      if (parsed === null) {
        return validation(dependency, "unverifiable", undefined, "partition id is not a voxel section");
      }
      const current = currentPartitionVersion(runtime, scope, parsed.cx, parsed.cz, parsed.sy);
      if (current.version === null) {
        return validation(dependency, "unavailable", undefined, current.detail);
      }
      if (dependency.version === undefined) {
        return validation(dependency, "unverifiable", current.version);
      }
      return dependency.version === current.version
        ? validation(dependency, "unchanged", current.version)
        : validation(dependency, "changed", current.version);
    }
    case "element": {
      if (dependency.spaceId !== undefined && dependency.spaceId !== scope.spaceId) {
        return validation(dependency, "unverifiable", undefined, "dependency names another space");
      }
      const parsed = parseCellId(dependency.id);
      if (parsed === null || parsed.dim !== scope.spaceId) {
        return validation(dependency, "unverifiable", undefined, "cell id is not addressable in this space");
      }
      const cx = Math.floor(parsed.x / SECTION_SIZE);
      const cz = Math.floor(parsed.z / SECTION_SIZE);
      const sy = Math.floor(parsed.y / SECTION_SIZE);
      const info = runtime.map.sectionResidency(
        sectionKey(runtime, parsed.dim, cx, cz, sy)
      );
      if (info.residency !== "resident") {
        return validation(
          dependency,
          "unavailable",
          undefined,
          "cell section is not resident"
        );
      }
      const view = runtime.map.cellAt(parsed.dim, parsed.x, parsed.y, parsed.z);
      if (!view.observed) {
        return validation(
          dependency,
          "changed",
          undefined,
          "cell has no recorded evidence now"
        );
      }
      const version = elementVersionOfRead(view.evidence, runtime);
      if (dependency.version === undefined) {
        return validation(dependency, "unverifiable", version);
      }
      return dependency.version === version
        ? validation(dependency, "unchanged", version)
        : validation(dependency, "changed", version);
    }
    case "unknown-range": {
      if (dependency.version === undefined) {
        return validation(dependency, "unverifiable");
      }
      const marker = dependency.id.lastIndexOf(":");
      if (!dependency.id.startsWith("unknown:") || marker <= "unknown:".length) {
        return validation(dependency, "unverifiable", undefined, "unknown-range id is not backend-addressable");
      }
      const partitionId = dependency.id.slice("unknown:".length, marker);
      const parsed = parsePartitionId(partitionId);
      if (parsed === null) {
        return validation(dependency, "unverifiable", undefined, "unknown-range does not name a voxel section");
      }
      const current = currentPartitionVersion(runtime, scope, parsed.cx, parsed.cz, parsed.sy);
      if (current.version === null) {
        return validation(dependency, "unavailable", undefined, current.detail);
      }
      return dependency.version === current.version
        ? validation(dependency, "unchanged", current.version)
        : validation(dependency, "changed", current.version);
    }
    case "algorithm":
    case "knowledge":
    case "actor-model":
      return validation(
        dependency,
        "unverifiable",
        undefined,
        `${dependency.kind} dependencies are local to L5 and not backend-verifiable`
      );
  }
}

export async function validateSpatialRefs(
  runtime: SpatialReadRuntime,
  scope: SpatialScope,
  dependencies: readonly SpatialDependencyRef[],
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<SpatialValidateRefsResult> {
  const deadline = Date.now() + timeoutMs;
  const results: SpatialRefValidation[] = [];
  for (const dependency of dependencies) {
    if (Date.now() > deadline) {
      throw new DomainProviderError(
        "timeout",
        "spatial reference validation exceeded its deadline",
        { retryable: true }
      );
    }
    signal?.throwIfAborted();
    results.push(validateOne(runtime, scope, dependency));
  }
  const partial = results.some((entry) => entry.status !== "unchanged");
  const diagnostics: ResourceDiagnostics = Object.freeze({
    completeness: partial ? "partial" : "complete",
    failedProviderIds: Object.freeze([]) as readonly string[],
    notQueriedProviderIds: Object.freeze([]) as readonly string[],
    truncated: false,
    issues: Object.freeze([]),
  });
  return Object.freeze({
    referenceEpoch: String(runtime.sourceEpoch),
    results: Object.freeze(results),
    diagnostics,
  });
}
