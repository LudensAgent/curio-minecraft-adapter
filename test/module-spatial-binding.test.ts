/**
 * E0: the module declares the exact spatial binding composition should use for
 * its trusted spatial facts. It never lets composition guess the space or
 * frame from package data; the composition-side resolver is tested in Ludens.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftAdapterModule } from "../src/module.ts";

const ENVIRONMENT = {
  packageId: "ludens.minecraft.java",
  adapterId: "minecraft-mineflayer",
  gameId: "minecraft",
  worldKey: "minecraft-main",
  worldId: "minecraft-main",
  generation: "generation-1",
  environmentBindingId: "env-binding-1",
  sourceId: "minecraft-mineflayer",
  sourceEpoch: "1",
};

const WORLD = {
  worldKey: "minecraft-main",
  worldId: "minecraft-main",
  generation: "generation-1",
};

test("the module binds its dimension and frame without guessing", () => {
  const module = createMinecraftAdapterModule();
  assert.ok(module.spatialFor);
  const options = module.spatialFor({
    environment: ENVIRONMENT,
    world: WORLD,
    dimension: "overworld",
  });
  assert.ok(options);
  assert.equal(options.sourceProviderId, "minecraft-spatial-facts");
  assert.equal(options.space.spaceId, "overworld");
  assert.equal(options.space.representation, "voxel-3d");
  assert.equal(
    options.space.frameRef.providerId,
    "minecraft-spatial-facts"
  );
  assert.equal(options.space.frameRef.resourceId, "minecraft:voxel-grid/v1");
  assert.equal(options.space.frameRef.revision, "voxel-grid/v1");
  assert.equal(options.target.kind, "metric-window");
  assert.deepEqual(options.target, {
    kind: "metric-window",
    bounds: {
      kind: "bounds-3d",
      frameRef: options.space.frameRef,
      min: [-16, -64, -16],
      max: [16, 128, 16],
    },
  });

  assert.equal(
    module.spatialFor({
      environment: ENVIRONMENT,
      world: WORLD,
    }),
    undefined
  );

  const disabled = createMinecraftAdapterModule({ spatial: false });
  assert.equal(disabled.spatialFor, undefined);
});

test("a deployment can narrow the read window", () => {
  const module = createMinecraftAdapterModule({
    spatialReadWindow: { min: [0, 60, 0], max: [8, 80, 8] },
  });
  assert.ok(module.spatialFor);
  const options = module.spatialFor({
    environment: ENVIRONMENT,
    world: WORLD,
    dimension: "the_nether",
  });
  assert.ok(options);
  assert.equal(options.space.spaceId, "the_nether");
  assert.deepEqual(
    options.target.kind === "metric-window"
      ? options.target.bounds
      : undefined,
    {
      kind: "bounds-3d",
      frameRef: options.space.frameRef,
      min: [0, 60, 0],
      max: [8, 80, 8],
    }
  );
});
