/**
 * E0/E1: committed Base assets, closed declaration parsing and the frozen
 * L3-C per-registration revision.
 *
 * The test reads the real package files and uses L6's canonicalization as the
 * only oracle for the revision formula; a second normalizer is never added to
 * the adapter or the test.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

import type { GameVersionRequirement } from "@ludensagent/capabilities/contracts";
import { createSkillDiscovery } from "@ludensagent/capabilities/discovery";
import { createSkillRegistry, type RegistryContext } from "@ludensagent/capabilities/registry";
import { canonicalizeJson } from "@ludensagent/capabilities/registry/content-hash";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";
import { assertSchemaAssignable, dataSchemaAtPath, readContractDefinition, validateDataValue } from "@ludensagent/capabilities/validation/contracts";

import {
  applyMinecraftBaseRegistrations,
  assertMinecraftBaseManifestConsistency,
  createMinecraftBaseTemplates,
  minecraftBaseDefinitionIdentity,
  minecraftBaseProviderRegistrationRevision,
  parseMinecraftBaseDeclaration,
  planMinecraftBaseRegistrations,
  type ParsedMinecraftBaseDeclaration,
} from "../src/base/index.ts";
import {
  BASE_PROVIDER_ID,
  readBaseAssets,
  readJson,
  type BaseAssetManifest,
} from "./fixtures/base-assets.ts";

type ContractManifestEntry = BaseAssetManifest["assets"]["contracts"][number];
type BaseManifestEntry =
  BaseAssetManifest["assets"]["skills"]["base"][number];

function validDeclaration(): unknown {
  return {
    definition: {
      kind: "base",
      namespace: "minecraft.java",
      skillId: "block.mine",
      version: "1.0.0",
      gameVersionRequirement: {
        type: "exact",
        scheme: "minecraft-java",
        value: "1.20.1",
      },
      description: "Break one block.",
      inputContract: {
        id: "ludens.minecraft.java.contract.block.mine.input",
        version: "1",
      },
      outputContract: {
        id: "ludens.minecraft.java.contract.block.mine.output",
        version: "1",
      },
      dependencyRefs: [],
      execution: {
        type: "base",
        contract: {
          id: "ludens.minecraft.java.contract.base.dig_block",
          version: "1",
        },
      },
      lineage: null,
    },
    implementation: {
      bindingKey: "minecraft-mineflayer/base/dig_block",
      implementationId: "minecraft.base.dig_block",
      implementationVersion: "1.0.0",
    },
  };
}

const CONTEXT = {
  skillNamespace: "minecraft.java",
  supportedVersions: {
    type: "exact",
    scheme: "minecraft-java",
    value: "1.20.1",
  } satisfies GameVersionRequirement,
  contracts: [
    {
      id: "ludens.minecraft.java.contract.block.mine.input",
      version: "1",
    },
    {
      id: "ludens.minecraft.java.contract.block.mine.output",
      version: "1",
    },
  ],
};

test("committed Base declarations parse and match the manifest summary", async () => {
  const { manifest, assets } = await readBaseAssets();

  assert.equal(manifest.assets.contracts.length, 112);
  assert.equal(manifest.assets.skills.base.length, 56);
  assert.deepEqual(manifest.assets.skills.derived, []);
  assert.equal(
    new Set(assets.map((asset) => asset.declaration.definition.skillId)).size,
    56
  );
  const upgradedTo101 = new Set([
    "block.place_torch",
    "entity.observe",
    "furnace.operate",
    "item.equip",
    "item.hold",
    "item.repair",
    "look",
    "move.travel_to",
    "item.use_hold",
    "player.status",
    "trade.offer",
    "vehicle.dismount",
    "vehicle.drive",
    "vehicle.mount",
    "world.inspect_box",
  ]);
  const upgradedTo102 = new Set([
    "anvil.operate",
    "block.mine",
    "enchant.operate",
    "fish.once",
    "interact",
    "item.toss",
    "move.retreat",
    "move.swim",
    "shield.guard",
  ]);
  const upgradedTo103 = new Set(["block.gather", "move.explore_toward", "item.use"]);
  const upgradedTo104 = new Set(["build.apply_batch"]);
  const upgradedTo105 = new Set<string>([]);
  const upgradedTo106 = new Set(["spatial.query"]);
  const upgradedTo107 = new Set(["block.excavate", "entity.engage"]);
  for (const asset of assets) {
    assert.equal(asset.declaration.definition.kind, "base");
    assert.equal(asset.declaration.definition.namespace, "minecraft.java");
    assert.equal(
      asset.declaration.definition.version,
      asset.declaration.definition.skillId === "projectile.deflect" ? "2.0.1"
        : upgradedTo107.has(asset.declaration.definition.skillId) ? "1.0.7"
        : upgradedTo106.has(asset.declaration.definition.skillId) ? "1.0.6"
        : upgradedTo105.has(asset.declaration.definition.skillId) ? "1.0.5"
        : upgradedTo104.has(asset.declaration.definition.skillId) ? "1.0.4"
        : upgradedTo103.has(asset.declaration.definition.skillId) ? "1.0.3"
        : upgradedTo102.has(asset.declaration.definition.skillId) ? "1.0.2"
        : upgradedTo101.has(asset.declaration.definition.skillId) ? "1.0.1" : "1.0.0",
      asset.declaration.definition.skillId
    );
    assert.equal(asset.declaration.definition.lineage, null);
    assert.deepEqual(asset.declaration.definition.dependencyRefs, []);
    assert.equal(
      asset.declaration.definition.inputContract.id ===
        asset.declaration.definition.outputContract.id,
      false
    );
  }
  assert.match(manifest.assets.skills.base[0]!.bindingKey, /^minecraft-mineflayer\/base\//);

  assert.doesNotThrow(() =>
    assertMinecraftBaseManifestConsistency(manifest, assets)
  );
  for (const [contractFile, prefixFields] of [
    ["assets/contracts/minecraft-java-1.20.1/explore-toward.input.contract.json", ["direction", "distance", "editAuthorization"]],
    ["assets/contracts/minecraft-java-1.20.1/travel-to.input.contract.json", ["target", "arrival", "editAuthorization"]],
  ] as const) {
    const contractJson = (await readJson(contractFile)) as {
      input: { fields: Record<string, { fields?: Record<string, unknown> }> };
    };
    assert.deepEqual(Object.keys(contractJson.input.fields).slice(0, 3), prefixFields, contractFile);
    assert.deepEqual(
      Object.keys(contractJson.input.fields.editAuthorization?.fields ?? {}).slice(0, 4),
      ["place", "bridgeItems", "maxEdits", "dig"],
      contractFile
    );
  }

  const templates = createMinecraftBaseTemplates({
    actions: {
      mineCell: () => assert.fail("templates must not execute during planning"),
      placeCell: () => assert.fail("templates must not execute during planning"),
      moveStep: () => assert.fail("templates must not execute during planning"),
    },
  });
  const identityOf = (entry: {
    readonly bindingKey: string;
    readonly implementationId: string;
    readonly implementationVersion: string;
  }): string =>
    `${entry.bindingKey}|${entry.implementationId}|${entry.implementationVersion}`;
  assert.deepEqual(
    templates.map(identityOf).sort(),
    manifest.assets.skills.base.map(identityOf).sort()
  );
});

test("interact exposes its targets in the capability preview", async () => {
  const { declarations } = await readBaseAssets();
  const interact = declarations.find(({ definition }) => definition.skillId === "interact");
  assert.ok(interact);
  const description = interact.definition.description.toLowerCase();
  const preview = description.slice(0, 95);
  for (const token of ["right-click", "use", "placed", "block", "bed", "sleep", "door", "fence_gate", "trapdoor", "lever", "button", "entity"]) {
    assert.match(preview, new RegExp(`\\b${token}\\b`), `preview is missing ${token}`);
  }
  for (const token of ["activate", "held item", "empty hand"]) {
    assert.ok(description.includes(token), `description is missing ${token}`);
  }
});

test("trade, interact and toss declarations expose their capability boundaries", async (t) => {
  const { declarations } = await readBaseAssets();
  const cases = [
    {
      skillId: "trade.offer",
      version: "1.0.1",
      boundaries: [
        /check the observed offer.*execute the caller-specified offer.*requested number of times/i,
        /villager or wandering_trader.*minecraft:merchant/i,
        /piglin bartering has no merchant window or offer list.*does not support trade\.offer/i,
        /no offer or price is chosen/i,
      ],
    },
    {
      skillId: "interact",
      version: "1.0.2",
      boundaries: [
        /immediate window, leash, or inventory changes/i,
        /opening and reading a villager or wandering_trader merchant window/i,
        /consumption of 1 gold_ingot.*eligible adult piglin.*without opening a window or waiting for delayed ground drops/i,
      ],
    },
    {
      skillId: "item.toss",
      version: "1.0.2",
      boundaries: [
        /exact item count from the caller-specified slot.*dropped item entity/i,
        /does not right-click or throw usable projectiles.*item\.use/i,
        /no item or count is inferred/i,
      ],
    },
  ];
  for (const { skillId, version, boundaries } of cases) {
    await t.test(skillId, () => {
      const declaration = declarations.find(({ definition }) => definition.skillId === skillId);
      assert.ok(declaration, skillId);
      assert.equal(declaration.definition.version, version);
      for (const boundary of boundaries) assert.match(declaration.definition.description, boundary);
    });
  }
});

test("entity.engage and shield.guard expose shield contracts and 95-char capability previews", async () => {
  const engageContract = (await readJson(
    "assets/contracts/minecraft-java-1.20.1/engage-entity.input.contract.json"
  )) as { input: { fields: Record<string, unknown> } };
  assert.deepEqual(
    Object.keys(engageContract.input.fields).slice(0, 7),
    ["entityId", "expectedName", "tool", "useOffHandShield", "maxSwings", "maxDurationMs", "targets"],
    "entity.engage compact preview fields"
  );

  for (const [file, tokens] of [
    ["assets/skills/base/engage-entity.skill.json", ["(or held item)", "useOffHandShield:true", /\btool\b/]],
    ["assets/skills/base/shield-guard.skill.json", ["frontal", "slows movement", "attacks release"]],
  ] as const) {
    const { definition: { description } } = await readJson<{ definition: { description: string } }>(file);
    const sentenceEnd = description.indexOf(". ");
    assert.ok(sentenceEnd > 0, file);
    const firstSentence = description.slice(0, sentenceEnd + 1);
    assert.ok(firstSentence.length <= 95, `${file}: first sentence is ${firstSentence.length} chars`);
    for (const token of tokens) {
      if (typeof token === "string") {
        assert.ok(firstSentence.includes(token), `${file}: first sentence is missing ${token}`);
      } else {
        assert.match(firstSentence, token, `${file}: first sentence is missing ${token}`);
      }
    }
    if (file === "assets/skills/base/shield-guard.skill.json") {
      assert.ok(description.includes("Raising returns immediately"), `${file}: missing "Raising returns immediately"`);
    }
  }
});

test("mining skills explain tool omission and bare hands in the capability preview", async (t) => {
  for (const [skillId, file] of [
    ["block.mine", "block-mine"],
    ["block.gather", "gather"],
    ["block.excavate", "excavate"],
  ] as const) {
    await t.test(skillId, async () => {
      const { definition } = await readJson<{ definition: { description: string } }>(
        `assets/skills/base/${file}.skill.json`
      );
      const preview = definition.description.slice(0, 95);
      assert.ok(preview.includes("held item"), preview);
      assert.ok(preview.includes('{item:"empty"}'), preview);
    });
  }
});

test("block.excavate and furnace.operate surface key ergonomics in the 96-char capability preview", async () => {
  const { definition: excavate } = await readJson<Pick<ParsedMinecraftBaseDeclaration, "definition">>(
    "assets/skills/base/excavate.skill.json"
  );
  const excavatePreview = excavate.description.slice(0, 96);
  assert.ok(excavatePreview.includes("floorBlock"), excavatePreview);
  assert.ok(excavatePreview.includes("support_missing"), excavatePreview);

  const { definition: furnace } = await readJson<Pick<ParsedMinecraftBaseDeclaration, "definition">>(
    "assets/skills/base/furnace.skill.json"
  );
  const furnacePreview = furnace.description.slice(0, 96);
  for (const token of [
    "kind",
    "item:{name}",
    "count",
    "put_input",
    "put_fuel",
    "wait_output",
    "take_output",
    "take_input",
    "take_fuel",
  ]) {
    assert.ok(furnacePreview.includes(token), `furnace preview missing ${token}: ${furnacePreview}`);
  }
});

test("block.excavate describes cardinal axis signs and 3D clearing cross-sections without hard-guard strategy text", async () => {
  const { definition: { description } } = await readJson<Pick<ParsedMinecraftBaseDeclaration, "definition">>(
    "assets/skills/base/excavate.skill.json"
  );
  assert.ok(description.includes("N(-z)/E(+x)/S(+z)/W(-x)"), description);
  assert.match(description, /level tunnel clears \(y, y\+1\)/i);
  assert.match(description, /stairs_down \(-1 Y\/step\) clears \(y\+1, y, y-1\)/i);
  assert.match(description, /stairs_up \(\+1 Y\/step\) clears y\+2 overhead on step 1 and \(y\+1, y\+2, y\+3\)/i);
  assert.match(description, /toward an existing ascending staircase removes its lower tread support/i);
  assert.doesNotMatch(description, /90° turn|stops before cutting/i);
});

test("Base skill discovery returns block activation and boat skills", async (t) => {
  const { declarations } = await readBaseAssets();
  const registry = createSkillRegistry({ store: createMemoryRegistryStore() });
  await registry.open();
  t.after(() => registry.close());
  const context: RegistryContext = {
    actorId: "installer",
    source: "test",
    permissions: ["registry.read", "registry.base.register"],
    providerId: BASE_PROVIDER_ID,
  };
  const plan = await planMinecraftBaseRegistrations({ registry, context, declarations });
  await applyMinecraftBaseRegistrations({
    registry, context, plan,
    mutationIdFor: ({ definition }) => `register:${definition.skillId}@${definition.version}`,
  });
  const discovery = createSkillDiscovery({ registry, context: { registryContext: context } });
  for (const query of ["sleep bed night", "player sleep bed use", "bed sleep", "open door", "fence gate", "lever button"]) {
    await t.test(query, async () => {
      const { items } = await discovery.search({ query });
      const ids = items.map(({ ref }) => ref.skillId);
      assert.ok(ids.includes("interact"), `returned skills: ${ids.join(", ")}`);
      if (query === "player sleep bed use") {
        assert.ok(ids.indexOf("interact") < ids.indexOf("item.use"), `ranked skills: ${ids.join(", ")}`);
      }
    });
  }
  for (const [query, expected] of [
    ["boat 船 place entity spawn 放置载具", ["item.use"]],
    ["boat 船 乘坐 划船 mount", ["vehicle.mount", "vehicle.drive"]],
    ["raft rowing steer across water", ["vehicle.drive"]],
  ] as const) {
    await t.test(query, async () => {
      const { items } = await discovery.search({ query });
      const ids = items.map(({ ref }) => ref.skillId);
      for (const skill of expected) {
        assert.ok(ids.includes(skill), `missing ${skill}; returned skills: ${ids.join(", ")}`);
      }
    });
  }
});

test("committed contracts satisfy L6 readContractDefinition schema and description bounds", async () => {
  const manifest = await readJson<BaseAssetManifest>("assets/ludens.game.json");
  for (const { id, version, path } of manifest.assets.contracts) {
    const value = await readJson(`assets/${path}`);
    assert.doesNotThrow(() => readContractDefinition(value, { id, version }), path);
  }

  const contract = manifest.assets.contracts.find(
    ({ id }) => id === "ludens.minecraft.java.contract.entity.engage.input"
  );
  assert.ok(contract, "missing entity.engage input contract");
  const { id, version, path } = contract;
  const value = await readJson<{
    input: { fields: { useOffHandShield: { description: string } } };
  }>(`assets/${path}`);
  value.input.fields.useOffHandShield.description = "x".repeat(201);
  assert.throws(
    () => readContractDefinition(value, { id, version }),
    /must be a bounded non-empty string/
  );
});

test("build.apply_batch exposes tool in the compact step field prefix", async () => {
  const directory = "assets/contracts/minecraft-java-1.20.1";
  const batchInputContract = readContractDefinition(
    await readJson(`${directory}/build-apply-batch.input.contract.json`),
    { id: "ludens.minecraft.java.contract.build.apply_batch.input", version: "1" }
  );
  const steps = dataSchemaAtPath(batchInputContract.input, ["steps"]);
  assert.ok(steps && steps.type === "array");
  const stepItem = steps.items;
  assert.ok(stepItem.type === "object");
  assert.ok(
    Object.keys(stepItem.fields).slice(0, 6).includes("tool"),
    "tool must appear within the first six compact step fields"
  );
  const { definition } = await readJson<{ definition: { description: string } }>(
    "assets/skills/base/build-apply-batch.skill.json"
  );
  assert.match(definition.description, /tool: \{ item, inventorySlot\? \}/);
});

test("gather support evidence is assignable to build batch positions", async () => {
  const directory = "assets/contracts/minecraft-java-1.20.1";
  const gather = readContractDefinition(await readJson(`${directory}/gather.output.contract.json`), {
    id: "ludens.minecraft.java.contract.block.gather.output", version: "1",
  });
  const batch = readContractDefinition(await readJson(`${directory}/build-apply-batch.input.contract.json`), {
    id: "ludens.minecraft.java.contract.build.apply_batch.input", version: "1",
  });
  const vacated = dataSchemaAtPath(gather.output, ["vacatedSupportCells"]);
  const steps = dataSchemaAtPath(batch.input, ["steps"]);
  assert.ok(vacated);
  assert.equal(vacated.type, "array");
  assert.equal(steps?.type, "array");
  const positions = dataSchemaAtPath(steps.items, ["positions"]);
  assert.ok(positions);
  assertSchemaAssignable(vacated, positions, "inputs.steps[0].positions");
  validateDataValue(batch.input, {
    steps: [{ kind: "use_item", item: "wheat_seeds", positions: [{ x: 64, y: 64, z: -229 }] }],
  }, "inputs");
});

test("block.plant accepts harvest evidence and standalone crop or sapling requests", async () => {
  const directory = "assets/contracts/minecraft-java-1.20.1";
  const read = async (skill: string, kind: "input" | "output") => readContractDefinition(
    await readJson(`${directory}/${skill}.${kind}.contract.json`),
    { id: `ludens.minecraft.java.contract.block.${skill}.${kind}`, version: "1" }
  );
  const vacated = dataSchemaAtPath((await read("gather", "output")).output, ["vacatedSupportCells"]);
  const input = (await read("plant", "input")).input;
  const positions = dataSchemaAtPath(input, ["positions"]);
  assert.ok(vacated && positions);
  assertSchemaAssignable(vacated, positions, "inputs.positions");
  for (const request of [
    { item: "wheat_seeds", positions: [{ x: 68, y: 64, z: -234 }] },
    { item: "wheat_seeds", count: 16, maxRadius: 16 },
    { item: "oak_sapling", count: 6, maxRadius: 12, minSpacing: 4 },
  ]) validateDataValue(input, request, "inputs");
  const { definition } = await readJson<{ definition: { description: string } }>("assets/skills/base/plant.skill.json");
  assert.ok(definition.description.length <= 200);
});

test("mining tool descriptions explain sword wear within the L6 schema limits", async (t) => {
  const manifest = await readJson<BaseAssetManifest>("assets/ludens.game.json");

  for (const [file, authorization] of [
    ["block-mine", undefined],
    ["gather", undefined],
    ["excavate", undefined],
    ["travel-to", "editAuthorization"],
    ["explore-toward", "editAuthorization"],
  ] as const) {
    await t.test(file, async () => {
      const path = `contracts/minecraft-java-1.20.1/${file}.input.contract.json`;
      const entry = manifest.assets.contracts.find((contract) => contract.path === path);
      assert.ok(entry, path);
      const { input } = readContractDefinition(await readJson(`assets/${path}`), entry);
      const toolPath = authorization === undefined ? ["tool"] : [authorization, "tool"];
      const description = dataSchemaAtPath(input, toolPath)?.description;
      assert.ok(description, `missing tool description in ${path}`);
      assert.match(description, /"empty"/);
      assert.match(description, /2[- ]durability\/block/);
    });
  }
});

test("integrity covers every Base declaration and contract exactly", async () => {
  const { manifest } = await readBaseAssets();
  const integrity = new Map(
    manifest.integrity.files.map((entry) => [entry.path, entry])
  );
  assert.equal(integrity.size, manifest.integrity.files.length);

  const referenced = [
    ...manifest.assets.contracts.map((entry) => entry.path),
    ...manifest.assets.skills.base.map((entry) => entry.path),
    ...manifest.assets.eventContracts.map((entry) => entry.path),
  ];
  for (const path of referenced) {
    const entry = integrity.get(path);
    assert.ok(entry, `missing integrity entry for ${path}`);
    const bytes = await readFile(
      new URL(`../assets/${path}`, import.meta.url)
    );
    assert.equal(
      entry.sha256,
      `sha256:${createHash("sha256").update(bytes).digest("hex")}`
    );
    assert.equal(entry.bytes, bytes.length);
  }
  for (const path of integrity.keys()) {
    if (
      path.startsWith("contracts/") || path.startsWith("skills/")
    ) {
      assert.equal(referenced.includes(path), true, `unreferenced ${path}`);
    }
  }
  for (const contract of manifest.assets.contracts) {
    const value = await readJson<Record<string, unknown>>(`assets/${contract.path}`);
    assert.deepEqual(value.ref, {
      id: contract.id,
      version: contract.version,
    });
  }
});

function expectedRevision(input: {
  providerId: string;
  declaration: ParsedMinecraftBaseDeclaration;
  contentHash: string;
  implementation: ParsedMinecraftBaseDeclaration["implementation"];
}): string {
  const canonical = canonicalizeJson({
    format: "ludens.base-registration-declaration",
    schemaVersion: 1,
    canonicalizationVersion: 1,
    providerId: input.providerId,
    ref: {
      namespace: input.declaration.definition.namespace,
      skillId: input.declaration.definition.skillId,
      version: input.declaration.definition.version,
      contentHash: input.contentHash,
    },
    implementation: {
      bindingKey: input.implementation.bindingKey,
      implementationId: input.implementation.implementationId,
      implementationVersion: input.implementation.implementationVersion,
    },
  });
  return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

test("providerRegistrationRevision follows L3-C and changes only with its inputs", () => {
  const declaration = parseMinecraftBaseDeclaration(
    validDeclaration(),
    CONTEXT
  );
  const identity = minecraftBaseDefinitionIdentity(declaration);
  assert.match(identity.contentHash, /^sha256:[0-9a-f]{64}$/);

  const stable = minecraftBaseProviderRegistrationRevision({
    providerId: "provider.minecraft",
    definition: declaration.definition,
    implementation: declaration.implementation,
    contentHash: identity.contentHash,
  });
  assert.equal(
    stable,
    expectedRevision({
      providerId: "provider.minecraft",
      declaration,
      contentHash: identity.contentHash,
      implementation: declaration.implementation,
    })
  );
  assert.equal(
    minecraftBaseProviderRegistrationRevision({
      providerId: "provider.minecraft",
      definition: declaration.definition,
      implementation: declaration.implementation,
      contentHash: identity.contentHash,
    }),
    stable
  );

  const variants = {
    provider: minecraftBaseProviderRegistrationRevision({
      providerId: "provider.other",
      definition: declaration.definition,
      implementation: declaration.implementation,
      contentHash: identity.contentHash,
    }),
    binding: minecraftBaseProviderRegistrationRevision({
      providerId: "provider.minecraft",
      definition: declaration.definition,
      implementation: { ...declaration.implementation, bindingKey: "other" },
      contentHash: identity.contentHash,
    }),
    implementationVersion: minecraftBaseProviderRegistrationRevision({
      providerId: "provider.minecraft",
      definition: declaration.definition,
      implementation: { ...declaration.implementation, implementationVersion: "1.0.1" },
      contentHash: identity.contentHash,
    }),
    content: minecraftBaseProviderRegistrationRevision({
      providerId: "provider.minecraft",
      definition: {
        ...declaration.definition,
        description: `${declaration.definition.description} Changed.`,
      },
      implementation: declaration.implementation,
    }),
  };
  for (const [label, value] of Object.entries(variants)) {
    assert.notEqual(value, stable, label);
    assert.match(value, /^sha256:[0-9a-f]{64}$/, label);
  }

  assert.equal(
    minecraftBaseProviderRegistrationRevision({
      providerId: "provider.minecraft",
      definition: declaration.definition,
      implementation: declaration.implementation,
    }),
    stable,
    "omitting contentHash computes the same L6 hash"
  );

  assert.throws(
    () =>
      minecraftBaseProviderRegistrationRevision({
        providerId: "   ",
        definition: declaration.definition,
        implementation: declaration.implementation,
      }),
    (error: unknown) =>
      (error as { code?: string }).code === "invalid_provider_id"
  );
  assert.throws(
    () =>
      minecraftBaseProviderRegistrationRevision({
        providerId: "provider.minecraft",
        definition: declaration.definition,
        implementation: declaration.implementation,
        contentHash: `sha256:${"a".repeat(64)}`,
      }),
    (error: unknown) =>
      (error as { code?: string }).code === "content_hash_mismatch"
  );
});

interface MutableDeclaration {
  definition: {
    kind?: unknown;
    namespace?: unknown;
    skillId?: unknown;
    version?: unknown;
    effects?: unknown;
    providerRegistrationRevision?: unknown;
    inputContract: { id: string; version: string };
    outputContract: { id: string; version: string };
    dependencyRefs?: unknown;
    gameVersionRequirement: { value?: string; scheme?: string };
    lineage?: unknown;
    description?: unknown;
    execution?: unknown;
  };
  implementation: {
    implementationVersion?: string;
    contentHash?: string;
    providerId?: string;
  };
}

function mutate(edit: (declaration: MutableDeclaration) => void): unknown {
  const value = structuredClone(validDeclaration()) as MutableDeclaration;
  edit(value);
  return value;
}

test("declaration parsing rejects unknown, foreign and loader-owned content", () => {
  const cases: Array<{ label: string; value: unknown; code: string }> = [
    {
      label: "derived kind",
      value: mutate((value) => (value.definition.kind = "derived")),
      code: "invalid_definition",
    },
    {
      label: "foreign namespace",
      value: mutate((value) => (value.definition.namespace = "other.game")),
      code: "namespace_mismatch",
    },
    {
      label: "unknown definition field",
      value: mutate((value) => (value.definition.effects = ["block:edit"])),
      code: "invalid_definition",
    },
    {
      label: "loader-owned revision",
      value: mutate(
        (value) => (value.definition.providerRegistrationRevision = "rev-1")
      ),
      code: "forbidden_field",
    },
    {
      label: "registry-owned contentHash",
      value: mutate((value) => (value.implementation.contentHash = "sha256:0")),
      code: "forbidden_field",
    },
    {
      label: "latest version",
      value: mutate((value) => (value.definition.version = "latest")),
      code: "invalid_version",
    },
    {
      label: "missing contract",
      value: mutate(
        (value) =>
          (value.definition.outputContract.id =
            "ludens.minecraft.java.contract.block.mine.missing")
      ),
      code: "missing_contract",
    },
    {
      label: "shared input/output contract",
      value: mutate(
        (value) =>
          (value.definition.outputContract.id =
            value.definition.inputContract.id)
      ),
      code: "invalid_contract_ref",
    },
    {
      label: "non-empty dependencyRefs",
      value: mutate(
        (value) =>
          (value.definition.dependencyRefs = [
            {
              namespace: "minecraft.java",
              skillId: "other",
              version: "1",
              contentHash: `sha256:${"b".repeat(64)}`,
            },
          ])
      ),
      code: "invalid_dependency_refs",
    },
    {
      label: "unsupported game version",
      value: mutate(
        (value) =>
          (value.definition.gameVersionRequirement.value = "1.19.4")
      ),
      code: "game_version_incompatible",
    },
    {
      label: "missing implementation version",
      value: mutate(
        (value) => delete value.implementation.implementationVersion
      ),
      code: "invalid_version",
    },
    {
      label: "lineage on a Base",
      value: mutate((value) => (value.definition.lineage = { relation: "x" })),
      code: "invalid_lineage",
    },
    {
      label: "extra implementation field",
      value: mutate((value) => (value.implementation.providerId = "p")),
      code: "forbidden_field",
    },
  ];

  for (const testCase of cases) {
    assert.throws(
      () => parseMinecraftBaseDeclaration(testCase.value, CONTEXT),
      (error: unknown) =>
        (error as { code?: string }).code === testCase.code,
      testCase.label
    );
  }

  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(
    () =>
      parseMinecraftBaseDeclaration(
        { ...(validDeclaration() as object), circular: cyclic },
        CONTEXT
      ),
    (error: unknown) => (error as { code?: string }).code === "invalid_declaration"
  );
});

test("manifest consistency fails closed on summary drift", async () => {
  const { manifest, assets } = await readBaseAssets();

  const wrongVersion = structuredClone(manifest) as BaseAssetManifest;
  (
    wrongVersion.assets.skills.base[0] as unknown as { implementationVersion: string }
  ).implementationVersion = "9.9.9";
  assert.throws(
    () => assertMinecraftBaseManifestConsistency(wrongVersion, assets),
    (error: unknown) => (error as { code?: string }).code === "invalid_declaration"
  );

  const missingEntry = structuredClone(manifest) as BaseAssetManifest;
  (missingEntry.assets.skills as unknown as { base: BaseManifestEntry[] }).base =
    missingEntry.assets.skills.base.slice(1);
  assert.throws(
    () => assertMinecraftBaseManifestConsistency(missingEntry, assets),
    (error: unknown) => (error as { code?: string }).code === "invalid_declaration"
  );

  const missingContract = structuredClone(manifest) as BaseAssetManifest;
  (missingContract.assets as unknown as { contracts: ContractManifestEntry[] }).contracts =
    missingContract.assets.contracts.slice(1);
  assert.throws(
    () => assertMinecraftBaseManifestConsistency(missingContract, assets),
    (error: unknown) => (error as { code?: string }).code === "missing_contract"
  );

  const derived = structuredClone(manifest) as BaseAssetManifest;
  (derived.assets.skills.derived as unknown[]).push({});
  assert.throws(
    () => assertMinecraftBaseManifestConsistency(derived, assets),
    (error: unknown) => (error as { code?: string }).code === "invalid_declaration"
  );
});

test("game version requirements accept contained exact/one_of sets and reject the rest", () => {
  const oneOf = (values: unknown): unknown =>
    mutate((value) => {
      value.definition.gameVersionRequirement = {
        type: "one_of",
        scheme: "minecraft-java",
        values,
      } as never;
    });

  const parsed = parseMinecraftBaseDeclaration(oneOf(["1.20.1"]), CONTEXT);
  assert.deepEqual(parsed.definition.gameVersionRequirement, {
    type: "one_of",
    scheme: "minecraft-java",
    values: ["1.20.1"],
  });

  const cases: Array<{ label: string; value: unknown; code: string }> = [
    {
      label: "outside the package",
      value: oneOf(["1.20.1", "1.19.4"]),
      code: "game_version_incompatible",
    },
    {
      label: "empty values",
      value: oneOf([]),
      code: "invalid_game_version",
    },
    {
      label: "duplicate values",
      value: oneOf(["1.20.1", "1.20.1"]),
      code: "invalid_game_version",
    },
    {
      label: "values not an array",
      value: oneOf("1.20.1"),
      code: "invalid_game_version",
    },
    {
      label: "unknown type",
      value: mutate(
        (value) =>
          (value.definition.gameVersionRequirement = {
            type: "range",
            scheme: "minecraft-java",
          } as never)
      ),
      code: "invalid_game_version",
    },
    {
      label: "scheme mismatch",
      value: mutate(
        (value) =>
          (value.definition.gameVersionRequirement.scheme = "bedrock")
      ),
      code: "game_version_incompatible",
    },
    {
      label: "requirement not an object",
      value: mutate(
        (value) => (value.definition.gameVersionRequirement = "1.20.1" as never)
      ),
      code: "invalid_game_version",
    },
    {
      label: "invalid namespace characters",
      value: mutate((value) => (value.definition.namespace = "Minecraft.Java")),
      code: "invalid_namespace",
    },
    {
      label: "invalid skill id",
      value: mutate((value) => (value.definition.skillId = "Block Mine")),
      code: "invalid_skill_id",
    },
    {
      label: "control character in version",
      value: mutate((value) => (value.definition.version = "1.0.0\u0001")),
      code: "invalid_version",
    },
    {
      label: "empty description",
      value: mutate((value) => (value.definition.description = " ")),
      code: "invalid_description",
    },
    {
      label: "root is not an object",
      value: "declaration",
      code: "invalid_declaration",
    },
    {
      label: "definition is not an object",
      value: mutate((value) => (value.definition = [] as never)),
      code: "invalid_definition",
    },
    {
      label: "implementation is not an object",
      value: mutate((value) => (value.implementation = null as never)),
      code: "invalid_implementation",
    },
    {
      label: "execution is not a base",
      value: mutate(
        (value) => (value.definition.execution = { type: "derived" } as never)
      ),
      code: "invalid_execution",
    },
    {
      label: "input contract is not an object",
      value: mutate(
        (value) => (value.definition.inputContract = "contract" as never)
      ),
      code: "invalid_contract_ref",
    },
  ];
  for (const testCase of cases) {
    assert.throws(
      () => parseMinecraftBaseDeclaration(testCase.value, CONTEXT),
      (error: unknown) => (error as { code?: string }).code === testCase.code,
      testCase.label
    );
  }

  const oneOfSupported = {
    ...CONTEXT,
    supportedVersions: {
      type: "one_of" as const,
      scheme: "minecraft-java",
      values: ["1.20.1", "1.20.2"],
    },
  };
  assert.doesNotThrow(() =>
    parseMinecraftBaseDeclaration(validDeclaration(), oneOfSupported)
  );
  assert.doesNotThrow(() =>
    parseMinecraftBaseDeclaration(oneOf(["1.20.1"]), oneOfSupported)
  );
  assert.throws(
    () =>
      parseMinecraftBaseDeclaration(
        mutate(
          (value) =>
            (value.definition.gameVersionRequirement.value = "1.19.4")
        ),
        oneOfSupported
      ),
    (error: unknown) =>
      (error as { code?: string }).code === "game_version_incompatible"
  );

  const noLineage = validateWithoutLineage();
  assert.equal(noLineage.definition.lineage, null);
});

function validateWithoutLineage(): ParsedMinecraftBaseDeclaration {
  const value = structuredClone(validDeclaration()) as Record<string, unknown>;
  delete (value.definition as Record<string, unknown>).lineage;
  return parseMinecraftBaseDeclaration(value, CONTEXT);
}

test("manifest consistency validates its own untrusted view", async () => {
  const { manifest, assets } = await readBaseAssets();
  const cases: Array<{ label: string; value: unknown; code: string }> = [
    { label: "not an object", value: null, code: "invalid_declaration" },
    {
      label: "missing assets",
      value: {},
      code: "invalid_declaration",
    },
    {
      label: "missing skills",
      value: { assets: { contracts: [] } },
      code: "invalid_declaration",
    },
    {
      label: "contracts not an array",
      value: { assets: { contracts: "x", skills: { base: [], derived: [] } } },
      code: "invalid_declaration",
    },
    {
      label: "contract id is not a string",
      value: {
        assets: {
          contracts: [{ id: 1, version: "1", path: "p" }],
          skills: { base: [], derived: [] },
        },
      },
      code: "invalid_contract_ref",
    },
    {
      label: "contract version is latest",
      value: {
        assets: {
          contracts: [{ id: "c", version: "latest", path: "p" }],
          skills: { base: [], derived: [] },
        },
      },
      code: "invalid_contract_ref",
    },
    {
      label: "base is not an array",
      value: {
        assets: { contracts: [], skills: { base: "x", derived: [] } },
      },
      code: "invalid_declaration",
    },
    {
      label: "derived is not an array",
      value: {
        assets: { contracts: [], skills: { base: [], derived: "x" } },
      },
      code: "invalid_declaration",
    },
    {
      label: "base path missing",
      value: {
        assets: {
          contracts: [],
          skills: { base: [{ skillId: "s" }], derived: [] },
        },
      },
      code: "invalid_declaration",
    },
    {
      label: "base skillId not a string",
      value: {
        assets: {
          contracts: [],
          skills: {
            base: [
              {
                path: "p",
                skillId: 1,
                version: "1",
                bindingKey: "b",
                implementationId: "i",
                implementationVersion: "1",
              },
            ],
            derived: [],
          },
        },
      },
      code: "invalid_skill_id",
    },
    {
      label: "base version is latest",
      value: {
        assets: {
          contracts: [],
          skills: {
            base: [
              {
                path: "p",
                skillId: "s",
                version: "latest",
                bindingKey: "b",
                implementationId: "i",
                implementationVersion: "1",
              },
            ],
            derived: [],
          },
        },
      },
      code: "invalid_version",
    },
    {
      label: "base binding is empty",
      value: {
        assets: {
          contracts: [],
          skills: {
            base: [
              {
                path: "p",
                skillId: "s",
                version: "1",
                bindingKey: "",
                implementationId: "i",
                implementationVersion: "1",
              },
            ],
            derived: [],
          },
        },
      },
      code: "invalid_implementation",
    },
  ];
  for (const testCase of cases) {
    assert.throws(
      () =>
        assertMinecraftBaseManifestConsistency(
          testCase.value as never,
          assets
        ),
      (error: unknown) => (error as { code?: string }).code === testCase.code,
      testCase.label
    );
  }
});

test("manifest consistency rejects duplicate and orphan entries", async () => {
  const { manifest, assets } = await readBaseAssets();

  const duplicatePath = structuredClone(manifest) as BaseAssetManifest;
  (duplicatePath.assets.skills as unknown as { base: BaseManifestEntry[] }).base.push(
    duplicatePath.assets.skills.base[0]!
  );
  assert.throws(
    () => assertMinecraftBaseManifestConsistency(duplicatePath, assets),
    (error: unknown) => (error as { code?: string }).code === "invalid_declaration"
  );

  const orphanEntry = structuredClone(manifest) as BaseAssetManifest;
  (orphanEntry.assets.skills as unknown as { base: BaseManifestEntry[] }).base.push({
    path: "assets/skills/base/orphan.skill.json",
    skillId: "orphan",
    version: "1.0.0",
    bindingKey: "orphan",
    implementationId: "orphan",
    implementationVersion: "1.0.0",
  });
  assert.throws(
    () => assertMinecraftBaseManifestConsistency(orphanEntry, assets),
    (error: unknown) => (error as { code?: string }).code === "invalid_declaration"
  );

  const duplicateAsset = [...assets, assets[0]!];
  assert.throws(
    () => assertMinecraftBaseManifestConsistency(manifest, duplicateAsset),
    (error: unknown) => (error as { code?: string }).code === "invalid_declaration"
  );

  const wrongBinding = structuredClone(manifest) as BaseAssetManifest;
  (
    wrongBinding.assets.skills.base[0] as unknown as { bindingKey: string }
  ).bindingKey = "wrong/binding";
  assert.throws(
    () => assertMinecraftBaseManifestConsistency(wrongBinding, assets),
    (error: unknown) => (error as { code?: string }).code === "invalid_declaration"
  );
});

test("empty-hand Base inputs retain their contract and declare only operation effects", async (t) => {
  const { declarations } = await readBaseAssets();
  const templates = createMinecraftBaseTemplates({ actions: {} as never });
  const cases = [
    { skillId: "block.mine", version: "1.0.2", inputs: { position: { x: 1, y: 64, z: 0 }, tool: { item: "empty", inventorySlot: 36 } },
      invalid: { position: { x: 1, y: 64, z: 0 }, tool: { item: "empty", inventorySlot: 35 } },
      effects: [{ effectKey: "block:edit", amount: 1 }] },
    { skillId: "block.gather", version: "1.0.3", inputs: { block: "grass", count: 2, tool: { item: "empty" } },
      invalid: { block: "grass", tool: { item: "empty", inventorySlot: 45 } },
      effects: [{ effectKey: "block:edit", amount: 2 }] },
    { skillId: "item.equip", version: "1.0.1", inputs: { item: "empty", destination: "hand", inventorySlot: 44 },
      invalid: { item: "empty", destination: "off-hand", inventorySlot: 36 }, effects: [] },
    { skillId: "item.equip", version: "1.0.1", inputs: { item: "empty", destination: "head" },
      invalid: { item: "empty", destination: "hand", inventorySlot: 10 }, effects: [] },
  ];
  for (const scenario of cases) {
    await t.test(JSON.stringify(scenario.inputs), () => {
      const declaration = declarations.find(({ definition }) => definition.skillId === scenario.skillId);
      assert.ok(declaration);
      const template = templates.find(({ bindingKey }) => bindingKey === declaration.implementation.bindingKey);
      assert.ok(template);
      assert.deepEqual(template.validateInputs?.(scenario.inputs), { ok: true });
      assert.equal(template.validateInputs?.(scenario.invalid).ok, false);
      assert.deepEqual(template.declareEffects?.(scenario.inputs), scenario.effects);
      assert.equal(declaration.definition.version, scenario.version);
      assert.equal(declaration.definition.inputContract.version, "1");
      assert.equal(declaration.implementation.implementationVersion, "1.0.0");
    });
  }
});

test("excavate validates tool slots for bare-handed and inventory-item digging", async (t) => {
  const template = createMinecraftBaseTemplates({ actions: {} as never })
    .find(({ bindingKey }) => bindingKey === "minecraft-mineflayer/base/excavate");
  const validateInputs = template?.validateInputs;
  assert.ok(validateInputs);

  for (const [label, tool, ok] of [
    ["bare hand", { item: "empty" }, true],
    ["bare hand with hotbar slot", { item: "empty", inventorySlot: 36 }, true],
    ["inventory tool with non-hotbar slot", { item: "stone_pickaxe", inventorySlot: 12 }, true],
    ["bare hand with non-hotbar slot", { item: "empty", inventorySlot: 12 }, false],
  ] as const) {
    await t.test(label, () => {
      const result = validateInputs({ direction: "N", mode: "tunnel", length: 1, tool });
      assert.equal(result.ok, ok, JSON.stringify(result));
    });
  }
});

test("block.place_torch surfaces feet-cell placement and support/face omission within the first-sentence 95-char catalog preview", async () => {
  const skill = (await readJson("assets/skills/base/place-torch.skill.json")) as {
    definition: { version: string; description: string };
    implementation: { implementationVersion: string };
  };

  assert.equal(skill.definition.version, "1.0.1");
  assert.equal(skill.implementation.implementationVersion, "1.0.0");
  const firstSentence = skill.definition.description.split(/\.\s+/)[0] ?? "";
  assert.ok(firstSentence.length <= 95, `first sentence too long (${firstSentence.length} chars): ${firstSentence}`);
  const preview = firstSentence.slice(0, 95);
  assert.match(preview, /feet cell/i, `preview was: ${preview}`);
  assert.match(preview, /omit support\/face to auto-attach/i, `preview was: ${preview}`);
});
