import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

import type { AnySchema } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import formatsPlugin from "ajv-formats";

import { createMinecraftAdapter, minecraftAdapterManifest } from "../src/index.ts";
import type { GameAdapterManifest } from "@ludensagent/core/extensions";

interface KnowledgeDomainView {
  domainId: string;
  title?: string;
  description?: string;
  authority: string;
}

interface KnowledgeAssetView {
  assetId: string;
  domainId: string;
  path: string;
  mediaType: string;
  title?: string;
  canonicalId: string;
  sourceRevision: string;
  authority: string;
  verification?: string;
  applicability?: Record<string, string>;
}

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
    knowledgeDomains: KnowledgeDomainView[];
    knowledge: KnowledgeAssetView[];
    contracts: Array<{ id: string; version: string; path: string }>;
    skills: {
      base: Array<{
        path: string;
        skillId: string;
        version: string;
        bindingKey: string;
        implementationId: string;
        implementationVersion: string;
      }>;
      derived: unknown[];
    };
    observationContracts: unknown[];
    eventContracts: unknown[];
  };
  integrity: { algorithm: string; files: Array<{ path: string; sha256: string; bytes: number }> };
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
  assert.equal(manifest.packageVersion, "0.1.1");
  assert.equal(manifest.game.gameId, "minecraft");
  assert.deepEqual(manifest.game.supportedVersions, {
    type: "exact",
    scheme: "minecraft-java",
    value: "1.20.1",
  });
  assert.equal(manifest.skillNamespace, "minecraft.java");
  assert.equal(manifest.adapter.adapterId, "minecraft-mineflayer");
  assert.equal(manifest.adapter.runtimeVersion, "0.1.1");
  assert.deepEqual(manifest.adapter.runtime, {
    language: "typescript",
    moduleId: "@ludensagent/minecraft-adapter",
  });
  assert.deepEqual(manifest.assets.knowledgeDomains, [
    {
      domainId: "minecraft-java-1.20.1",
      title: "Minecraft Java 1.20.1 mechanics",
      description:
        "Version-scoped vanilla Java mechanics facts curated from MinecraftLLM knowledge documents; strategy and personal experience are excluded.",
      authority: "community",
    },
  ]);
  assert.equal(manifest.assets.contracts.length, 112);
  assert.equal(manifest.assets.skills.base.length, 56);
  assert.deepEqual(manifest.assets.skills.derived, []);
  assert.deepEqual(manifest.assets.observationContracts, []);
  assert.deepEqual(manifest.assets.eventContracts, [
    {
      id: "ludens.minecraft.java.contract.player.death",
      version: "1",
      path: "contracts/minecraft-java-1.20.1/player-death.event.schema.json",
    },
  ]);
  assert.equal(manifest.integrity.algorithm, "sha256");

  assert.equal(sameCoreIdentity(minecraftAdapterManifest, manifest), true);
  assert.deepEqual(minecraftAdapterManifest.capabilities, [
    "observation.snapshot",
    "observation.event_source",
    "observation.game_clock",
    "observation.blocks",
    "action.look",
    "action.press_keys",
    "action.move_step",
    "action.walk_waypoints",
    "action.mine_cell",
    "action.place_cell",
    "action.interact",
    "action.use_item",
    "action.use_item_hold",
    "action.hit_entity",
    "action.equip",
    "action.dismount",
    "action.steer_vehicle",
    "action.respawn",
    "action.chat_send",
    "action.window_click",
    "action.inventory_transfer",
    "action.inventory_toss",
    "action.inventory_merge",
    "action.craft_recipe",
    "action.furnace_operate",
    "action.brewing_operate",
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
    "entity.approached",
    "entity.fuse",
    "world.explosion",
    "world.hazard_exposed",
    "player.health_changed",
    "player.hurt",
    "player.equipment_broken",
    "player.death",
    "player.respawned",
    "chat.message",
  ]);
});

test("knowledge assets are declared, present, hashed and reviewable", async () => {
  const manifest = (await readJson("../assets/ludens.game.json")) as PackageManifest;
  const domainIds = new Set(manifest.assets.knowledgeDomains.map((domain) => domain.domainId));
  const assetIds = new Set<string>();
  const canonicalIds = new Set<string>();
  const integrity = new Map(manifest.integrity.files.map((entry) => [entry.path, entry]));

  assert.equal(manifest.assets.knowledge.length, 44);
  assert.equal(
    manifest.integrity.files.length,
    manifest.assets.knowledge.length +
      manifest.assets.contracts.length +
      manifest.assets.skills.base.length +
      manifest.assets.eventContracts.length
  );
  assert.equal(integrity.size, manifest.integrity.files.length);

  for (const asset of manifest.assets.knowledge) {
    assert.equal(assetIds.has(asset.assetId), false, `duplicate ${asset.assetId}`);
    assetIds.add(asset.assetId);
    assert.equal(canonicalIds.has(asset.canonicalId), false, `duplicate ${asset.canonicalId}`);
    canonicalIds.add(asset.canonicalId);
    assert.equal(domainIds.has(asset.domainId), true, asset.assetId);
    assert.equal(asset.mediaType, "text/markdown", asset.assetId);
    assert.equal(asset.authority, "community", asset.assetId);
    assert.equal(asset.verification, "unverified", asset.assetId);
    assert.deepEqual(
      asset.applicability,
      { gameVersion: "1.20.1", edition: "java" },
      asset.assetId
    );
    assert.equal(asset.sourceRevision, "1d5ded5464d6713103a57a053972053d6c58576f");
    assert.equal(asset.canonicalId.startsWith(`package:${manifest.packageId}/`), true);
    assert.equal(asset.path.startsWith("knowledge/minecraft-java-1.20.1/"), true);
    assert.ok((asset.title ?? "").length > 0, asset.assetId);

    const bytes = await readFile(
      new URL(`../assets/${asset.path}`, import.meta.url)
    );
    const entry = integrity.get(asset.path);
    assert.ok(entry, `missing integrity entry for ${asset.path}`);
    assert.equal(
      entry.sha256,
      `sha256:${createHash("sha256").update(bytes).digest("hex")}`
    );
    assert.equal(entry.bytes, bytes.length);

    const text = bytes.toString("utf8");
    assert.ok(text.startsWith("# "), asset.assetId);
    assert.equal(text.startsWith("---"), false, asset.assetId);
    assert.equal(text.includes("\r"), false, asset.assetId);
    assert.match(text, /^## Applicability$/m, asset.assetId);
    assert.match(text, /^## Search terms$/m, asset.assetId);
    assert.match(text, /^## Sources$/m, asset.assetId);
    assert.match(text, /\| Game version \| 1\.20\.1 \|/, asset.assetId);
  }

  const elytra = await readFile(
    new URL("../assets/knowledge/minecraft-java-1.20.1/elytra-flight.md", import.meta.url),
    "utf8"
  );
  assert.equal(elytra.includes("不代表前方地形为空"), true);
  assert.equal(elytra.includes("爬升到安全高度"), false, "flight tactic must not be an encyclopedia fact");

  const ore = await readFile(
    new URL(
      "../assets/knowledge/minecraft-java-1.20.1/ore-distribution-and-search.md",
      import.meta.url
    ),
    "utf8"
  );
  assert.match(ore, /^## additional-ore-distributions \|/m);

  const equipment = await readFile(
    new URL("../assets/knowledge/minecraft-java-1.20.1/equipment-and-supplies.md", import.meta.url),
    "utf8"
  );
  const searchTerms = equipment.match(/^## Search terms\n(.+)$/m)?.[1].split(" · ") ?? [];
  assert.match(equipment, /铁甲[^。]*铁锭[^。]*钻石甲[^。]*钻石[^。]*头盔 5 \/ 胸甲 8 \/ 护腿 7 \/ 靴子 4，合计 24/);
  for (const alias of ["钻石套", "护甲韧性", "diamond armor", "diamond_chestplate"]) {
    assert.ok(searchTerms.includes(alias), `missing equipment search term: ${alias}`);
  }
  const rows = equipment.split("\n").filter((line) => line.startsWith("|"));
  for (const { material, stats } of [
    { material: "iron_*", stats: ["2 / 6 / 5 / 2（15）", "0 / 0", "0 / 0", "165 / 240 / 225 / 195（825）"] },
    { material: "diamond_*", stats: ["3 / 8 / 6 / 3（20）", "2 / 8", "0 / 0", "363 / 528 / 495 / 429（1815）"] },
    { material: "netherite_*", stats: ["3 / 8 / 6 / 3（20）", "3 / 12", "1 / 4", "407 / 592 / 555 / 481（2035）"] },
  ]) {
    const row = rows.find((line) => line.includes(`\`${material}\``));
    assert.ok(row, `missing armor stats for ${material}`);
    assert.deepEqual(row.split("|").slice(2, -1).map((cell) => cell.trim()), stats, material);
  }
  assert.doesNotMatch(equipment, /应该优先|建议先做/, "equipment facts must omit tactical advice");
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
