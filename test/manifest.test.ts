import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import type { AnySchema } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import formatsPlugin from "ajv-formats";

import { createMinecraftAdapter, minecraftAdapterManifest } from "../src/index.ts";
import type { GameAdapterManifest } from "@ludens/core/extensions";

interface PackageManifest {
  format: string;
  manifestSchemaVersion: number;
  packageId: string;
  packageVersion: string;
  game: {
    gameId: string;
    supportedVersions: { type: string; scheme: string; value?: string; values?: string[] };
  };
  skillNamespace: string;
  adapter: {
    adapterId: string;
    runtimeVersion: string;
    runtime: { language: string; moduleId: string };
  };
  assets: {
    knowledgeDomains: unknown[];
    knowledge: unknown[];
    contracts: unknown[];
    skills: { base: unknown[]; derived: unknown[] };
    observationContracts: unknown[];
    eventContracts: unknown[];
  };
  integrity: { algorithm: string; files: unknown[] };
}

async function readJson(relative: string): Promise<unknown> {
  return JSON.parse(await readFile(new URL(relative, import.meta.url), "utf8"));
}

async function schemaValidator(): Promise<(value: unknown) => boolean> {
  const schema = await readJson("../schema/ludens-game-manifest.schema.json");
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const addFormats = formatsPlugin as unknown as (instance: unknown) => unknown;
  addFormats(ajv);
  return ajv.compile(schema as AnySchema) as (value: unknown) => boolean;
}

function coreIdentity(manifest: PackageManifest) {
  return {
    adapterId: manifest.adapter.adapterId,
    gameId: manifest.game.gameId,
    extensionVersion: manifest.adapter.runtimeVersion,
  };
}

function sameCoreIdentity(view: GameAdapterManifest, manifest: PackageManifest): boolean {
  const expected = coreIdentity(manifest);
  return (
    view.adapterId === expected.adapterId &&
    view.gameId === expected.gameId &&
    view.extensionVersion === expected.extensionVersion
  );
}

test("manifest matches the frozen schema and the Core view", async () => {
  const manifest = (await readJson("../assets/ludens.game.json")) as PackageManifest;
  const validate = await schemaValidator();

  assert.equal(
    validate(manifest),
    true,
    `schema errors: ${JSON.stringify((validate as { errors?: unknown }).errors)}`
  );

  assert.equal(manifest.format, "ludens.game");
  assert.equal(manifest.manifestSchemaVersion, 1);
  assert.equal(manifest.packageId, "ludens.minecraft.java");
  assert.equal(manifest.packageVersion, "0.1.0");
  assert.equal(manifest.game.gameId, "minecraft");
  assert.deepEqual(manifest.game.supportedVersions, {
    type: "exact",
    scheme: "minecraft-java",
    value: "1.20.1",
  });
  assert.equal(manifest.skillNamespace, "minecraft.java");
  assert.equal(manifest.adapter.adapterId, "minecraft-mineflayer");
  assert.equal(manifest.adapter.runtimeVersion, "0.1.0");
  assert.deepEqual(manifest.adapter.runtime, {
    language: "typescript",
    moduleId: "@ludens/minecraft-adapter",
  });
  assert.deepEqual(manifest.assets, {
    knowledgeDomains: [],
    knowledge: [],
    contracts: [],
    skills: { base: [], derived: [] },
    observationContracts: [],
    eventContracts: [],
  });
  assert.deepEqual(manifest.integrity, { algorithm: "sha256", files: [] });

  assert.equal(sameCoreIdentity(minecraftAdapterManifest, manifest), true);
  assert.deepEqual(minecraftAdapterManifest.capabilities, [
    "observation.snapshot",
    "observation.event_source",
    "observation.game_clock",
    "observation.blocks",
    "action.look",
    "action.press_keys",
    "action.move_step",
    "action.mine_cell",
    "action.place_cell",
    "action.interact",
    "action.use_item",
    "action.use_item_hold",
    "action.hit_entity",
    "action.equip",
    "action.dismount",
    "action.window_click",
    "action.inventory_transfer",
    "action.inventory_toss",
    "action.inventory_merge",
    "action.craft_recipe",
    "action.furnace_operate",
    "action.trade_offer",
    "action.anvil_operate",
    "action.enchant_operate",
    "observation.window_inventory",
  ]);
  assert.deepEqual(minecraftAdapterManifest.eventTypes, [
    "connection.spawned",
    "connection.ended",
    "connection.kicked",
    "connection.dimension_changed",
    "entity.spawned",
    "entity.removed",
    "player.health_changed",
    "player.hurt",
    "player.death",
    "player.respawned",
    "chat.message",
  ]);
});

test("schema failures and identity mismatches fail at their own layer", async () => {
  const manifest = (await readJson("../assets/ludens.game.json")) as PackageManifest;
  const validate = await schemaValidator();

  const invalid = structuredClone(manifest);
  invalid.packageId = "Bad Id";
  assert.equal(validate(invalid), false);
  const errors = (validate as { errors?: Array<{ instancePath: string }> }).errors ?? [];
  assert.ok(
    errors.some((error) => error.instancePath === "/packageId"),
    `expected /packageId schema error, got ${JSON.stringify(errors)}`
  );

  const mismatched = structuredClone(manifest);
  mismatched.adapter.adapterId = "other-adapter";
  assert.equal(validate(mismatched), true, "identity mismatch must not be hidden as schema failure");
  assert.equal(sameCoreIdentity(minecraftAdapterManifest, mismatched), false);

  const adapter = createMinecraftAdapter({
    host: "127.0.0.1",
    port: 25565,
    username: "Ludens",
    version: "1.20.1",
  });
  assert.equal(adapter.manifest.adapterId, manifest.adapter.adapterId);
});
