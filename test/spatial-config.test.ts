import assert from "node:assert/strict";
import test from "node:test";

import {
  MinecraftSpatialError,
  type MinecraftSpatialMemoryConfig,
} from "../src/spatial/index.ts";
import {
  assertSupportedRuntime,
  createSpatialScope,
  createSpatialWorldBinding,
  defaultSessionId,
  deriveBackendWorldId,
  resolveSpatialConfig,
  scopeMatches,
  spatialFrame,
} from "../src/spatial/scope.ts";

const VALID: MinecraftSpatialMemoryConfig = {
  databasePath: "C:\\spatial\\world.sqlite",
  sourceEpoch: 2,
  world: {
    worldId: "save",
    generation: "gen",
    adapterWorldIdentity: "adapter-world",
  },
};

function config(overrides: Record<string, unknown>): MinecraftSpatialMemoryConfig {
  return { ...VALID, ...overrides } as MinecraftSpatialMemoryConfig;
}

test("trusted config defaults and scope identity are derived explicitly", () => {
  const resolved = resolveSpatialConfig(VALID);
  assert.equal(resolved.gameVersion, "1.20.1");
  assert.equal(resolved.providerId, "minecraft-spatial-facts");
  assert.equal(resolved.timeoutMs, 30_000);
  assert.equal(resolved.staleRestoredEvidence, true);
  assert.equal(resolved.environmentRevision, undefined);
  assert.equal(
    resolved.backendWorldId,
    deriveBackendWorldId("save", "gen")
  );

  const explicit = resolveSpatialConfig(
    config({
      gameVersion: "1.20.2",
      providerId: "custom-provider",
      environmentRevision: "env-r1",
      timeoutMs: 250,
      staleRestoredEvidence: false,
    })
  );
  assert.equal(explicit.gameVersion, "1.20.2");
  assert.equal(explicit.providerId, "custom-provider");
  assert.equal(explicit.environmentRevision, "env-r1");
  assert.equal(explicit.timeoutMs, 250);
  assert.equal(explicit.staleRestoredEvidence, false);

  const scope = createSpatialScope(explicit, "overworld", 7, "session-7");
  assert.equal(scope.worldId, "save");
  assert.equal(scope.generation, "gen");
  assert.equal(scope.spaceId, "overworld");
  assert.equal(scope.representation, "voxel-3d");
  assert.equal(scope.sourceEpoch, "7");
  assert.equal(scope.gameVersion, "1.20.2");
  assert.equal(scope.environmentRevision, "env-r1");
  assert.equal(scope.environmentBindingId, "session-7");
  assert.equal(scope.frameRef.providerId, "custom-provider");
  assert.equal(scopeMatches(scope, explicit, 7), true);
  assert.equal(scopeMatches(scope, explicit, 8), false);
  assert.equal(
    scopeMatches({ ...scope, generation: "another" }, explicit, 7),
    false
  );
  assert.equal(
    scopeMatches({ ...scope, representation: "topology" }, explicit, 7),
    false
  );

  const binding = createSpatialWorldBinding(explicit, 7, "session-7");
  assert.equal(binding.sourceProviderId, "custom-provider");
  assert.equal(binding.sourceEpoch, "7");
  assert.equal(binding.environmentBindingId, "session-7");

  assert.equal(deriveBackendWorldId("a b/c", "g:1"), "minecraft:a%20b%2Fc@g%3A1");
  assert.equal(defaultSessionId("g:1", 4), "minecraft-spatial:g%3A1:4");
  assert.equal(scope.frameRef.resourceId, "minecraft:voxel-grid/v1");
  assert.equal(spatialFrame().resolution, 1);
  assert.doesNotThrow(() => assertSupportedRuntime());
  for (const spaceId of ["", null]) {
    assert.throws(
      () => createSpatialScope(explicit, spaceId as never, 7, "session-7"),
      (error: unknown) =>
        error instanceof MinecraftSpatialError && error.code === "scope_mismatch"
    );
  }
  assert.equal(
    scopeMatches(
      { ...scope, sourceProviderId: "another-provider" },
      explicit,
      7
    ),
    false
  );
});

test("invalid trusted config fails closed with a typed error", () => {
  const cases: readonly [string, MinecraftSpatialMemoryConfig][] = [
    ["null config", null as unknown as MinecraftSpatialMemoryConfig],
    ["empty database path", config({ databasePath: "" })],
    ["relative database path", config({ databasePath: "spatial.sqlite" })],
    ["null world", config({ world: null })],
    ["undefined world", config({ world: undefined })],
    ["non-string database path", config({ databasePath: 7 })],
    ["string epoch", config({ sourceEpoch: "2" })],
    [
      "empty world id",
      config({
        world: { worldId: "", generation: "g", adapterWorldIdentity: "a" },
      }),
    ],
    [
      "empty generation",
      config({
        world: { worldId: "w", generation: "", adapterWorldIdentity: "a" },
      }),
    ],
    [
      "empty adapter world identity",
      config({
        world: { worldId: "w", generation: "g", adapterWorldIdentity: "" },
      }),
    ],
    ["negative epoch", config({ sourceEpoch: -1 })],
    ["fractional epoch", config({ sourceEpoch: 1.5 })],
    ["empty game version", config({ gameVersion: "" })],
    ["empty provider id", config({ providerId: "" })],
    ["empty environment revision", config({ environmentRevision: "" })],
    ["zero timeout", config({ timeoutMs: 0 })],
    ["infinite timeout", config({ timeoutMs: Number.POSITIVE_INFINITY })],
  ];
  for (const [name, value] of cases) {
    assert.throws(
      () => resolveSpatialConfig(value),
      (error: unknown) =>
        error instanceof MinecraftSpatialError && error.code === "invalid_config",
      name
    );
  }
});
