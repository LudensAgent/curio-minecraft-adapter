/**
 * B11 E1: package knowledge declarations map to explicit L5.2 ingestion
 * inputs. The plan is pure; only `applyKnowledgeAssetPlan` calls a provider,
 * and it selects `ingest` or `update` explicitly.
 */

import assert from "node:assert/strict";
import test from "node:test";

import type { DomainCallContext } from "@ludensagent/cognitive-resources/contracts/provider";
import type {
  KnowledgeIngestionInput,
  KnowledgeIngestionResult,
} from "@ludensagent/cognitive-resources/knowledge";

import {
  KnowledgeAssetApplyCancelledError,
  KnowledgeAssetApplyError,
  KnowledgeAssetDeclarationError,
  applyKnowledgeAssetPlan,
  createKnowledgeAssetPlan,
  type KnowledgeAssetPlanInput,
  type KnowledgeDomainDeclaration,
} from "../src/knowledge/index.ts";

import { loadKnowledgePlan } from "./fixtures/knowledge-package-plan.ts";

const PACKAGE_ID = "ludens.minecraft.java";
const SOURCE_PROVIDER = "minecraft-adapter.knowledge";
const FETCHED_AT = 1_700_000_000_000;
const CONTEXT: DomainCallContext = { scope: { type: "global" } };

const DOMAIN: KnowledgeDomainDeclaration = {
  domainId: "minecraft-java-1.20.1",
  title: "Minecraft Java 1.20.1 mechanics",
  authority: "community",
};

function asset(overrides: Record<string, unknown> = {}) {
  return {
    assetId: "animal-husbandry",
    domainId: DOMAIN.domainId,
    path: "knowledge/minecraft-java-1.20.1/animal-husbandry.md",
    mediaType: "text/markdown" as const,
    title: "Animal husbandry",
    canonicalId: `package:${PACKAGE_ID}/knowledge/minecraft-java-1.20.1/animal-husbandry`,
    sourceRevision: "1d5ded5464d6713103a57a053972053d6c58576f",
    authority: "community" as const,
    verification: "unverified" as const,
    applicability: { gameVersion: "1.20.1", edition: "java" },
    content: "# Animal husbandry\n\nCows eat wheat.\n",
    ...overrides,
  };
}

function planInput(overrides: Record<string, unknown> = {}): KnowledgeAssetPlanInput {
  return {
    packageId: PACKAGE_ID,
    sourceProviderId: SOURCE_PROVIDER,
    fetchedAt: FETCHED_AT,
    domains: [DOMAIN],
    assets: [asset()],
    ...overrides,
  } as KnowledgeAssetPlanInput;
}

function ingestionResult(input: KnowledgeIngestionInput): KnowledgeIngestionResult {
  const contentHash = "content-hash";
  const revision = "revision-1";
  return {
    document: {
      ref: {
        providerId: "minecraft-knowledge",
        resourceType: "document",
        resourceId: "document-key",
        revision,
        contentHash,
      },
      documentKey: "document-key",
      domainId: input.domain.domainId,
      title: input.title ?? "Untitled document",
      source: input.source,
      contentHash,
      revision,
      parserVersion: 1,
      structureSummary: { sectionCount: 1, chunkCount: 1 },
      updatedAt: FETCHED_AT,
      ...(input.applicability === undefined ? {} : { applicability: input.applicability }),
      ...(input.verification === undefined ? {} : { verification: input.verification }),
    },
    status: "created",
    accepted: true,
    persisted: true,
    indexed: true,
    sectionCount: 1,
    chunkCount: 1,
    changedSectionCount: 1,
    changedChunkCount: 1,
    diagnostics: {
      completeness: "complete",
      failedProviderIds: [],
      notQueriedProviderIds: [],
      truncated: false,
      issues: [],
    },
  };
}

function fakeProvider(failOnCall?: number) {
  const calls: {
    mode: "ingest" | "update";
    input: KnowledgeIngestionInput;
    context: DomainCallContext;
  }[] = [];
  const provider = {
    async ingest(
      input: KnowledgeIngestionInput,
      context: DomainCallContext
    ): Promise<KnowledgeIngestionResult> {
      calls.push({ mode: "ingest", input, context });
      if (calls.length === failOnCall) throw new Error("provider unavailable");
      return ingestionResult(input);
    },
    async update(
      input: KnowledgeIngestionInput,
      context: DomainCallContext
    ): Promise<KnowledgeIngestionResult> {
      calls.push({ mode: "update", input, context });
      if (calls.length === failOnCall) throw new Error("provider unavailable");
      return ingestionResult(input);
    },
  };
  return { provider, calls };
}

test("plan maps package declarations to L5 inputs and trusted composition values", () => {
  const plan = createKnowledgeAssetPlan(planInput());

  assert.equal(plan.domains.length, 1);
  assert.deepEqual(plan.domains[0], {
    domainId: DOMAIN.domainId,
    title: DOMAIN.title,
    authority: "community",
    sourceProviderIds: [SOURCE_PROVIDER],
  });
  const entry = plan.entries[0];
  assert.equal(entry.assetId, "animal-husbandry");
  assert.equal(entry.path, "knowledge/minecraft-java-1.20.1/animal-husbandry.md");
  assert.equal(entry.input.domain.domainId, DOMAIN.domainId);
  assert.equal(entry.input.domain.authority, "community");
  assert.deepEqual(entry.input.domain.sourceProviderIds, [SOURCE_PROVIDER]);
  assert.deepEqual(entry.input.source, {
    canonicalId: `package:${PACKAGE_ID}/knowledge/minecraft-java-1.20.1/animal-husbandry`,
    sourceProviderId: SOURCE_PROVIDER,
    sourceRevision: "1d5ded5464d6713103a57a053972053d6c58576f",
    fetchedAt: FETCHED_AT,
    authority: "community",
  });
  assert.deepEqual(entry.input.applicability, { gameVersion: "1.20.1", edition: "java" });
  assert.equal(entry.input.verification, "unverified");
  assert.equal(entry.input.title, "Animal husbandry");
  assert.equal(entry.input.contentMediaType, "text/markdown");
  assert.equal(entry.input.content, "# Animal husbandry\n\nCows eat wheat.\n");
});

test("Java 1.20.1 knowledge describes piglin bartering and merchant trading boundaries", async () => {
  const piglinAliases = [
    "barter", "gold_ingot", "piglin_brute", "zombified_piglin", "幼年猪灵", "baby piglin",
  ];
  const piglinFacts = [
    ["no trade window", /(?:没有|不开启)交易窗口/],
    ["holding an ingot does not lure piglins", /手持 `gold_ingot` 不会[^。]*跟随/],
    ["babies reject offered ingots", /幼年猪灵[^。]*不接受右键[^。]*`gold_ingot`[^。]*不消耗/],
    ["babies keep ground ingots with no barter result", /捡起地面[^。]*保留[^。]*不返还/],
    ["inspection ends in a dropped item", /6 秒（120 游戏刻）[^。]*战利品表[^。]*掉落物实体（`item`）/],
  ] as const;
  const cases = [
    {
      assetId: "ender-pearls-and-eyes",
      sectionId: "piglin-bartering",
      aliases: [...piglinAliases, "猪灵交换"],
      facts: [
        ...piglinFacts,
        ["bartering alias is searchable in this section", /[（，]猪灵交换[，）]/],
        ["no merchant offer list", /没有交易窗口[^。]*商品列表[^。]*`minecraft:merchant`/],
        ["empty-handed interaction does not barter", /空手[^。]*不触发交换/],
        ["direct use consumes one gold ingot into the off-hand", /成年[^。]*右键[^。]*消耗 1 个[^。]*副手/],
        ["ground pickup also starts a barter", /可拾取[^。]*捡起地面[^。]*`gold_ingot`[^。]*触发交换/],
      ] as const,
    },
    {
      assetId: "nether-mobs",
      sectionId: "piglin-other",
      aliases: piglinAliases,
      facts: [
        ...piglinFacts,
        ["anger or retreat alone does not block handoff", /激怒或逃离[^。]*右键交付仍按检视与冷却条件判定/],
        ["a surviving piglin confiscates the ingot", /被玩家击伤但存活[^。]*没收金锭[^。]*中断交换/],
        ["a lethal first hit drops the off-hand ingot", /一击致死[^。]*副手的金锭会掉落/],
      ] as const,
    },
    {
      assetId: "villagers-and-trading",
      sectionId: "offers-and-version",
      aliases: [],
      facts: [
        ["fixed merchant offers apply to villagers and wandering traders", /`merchant`[^。]*固定商品栏位[^。]*仅适用于 `villager` 和 `wandering_trader`/],
        ["piglin barter has neither a window nor an offer list", /`piglin`[^。]*\[以物易物\]\(knowledge:ender-pearls-and-eyes#piglin-bartering\)[^。]*没有交易窗口或商品列表/],
      ] as const,
    },
  ];

  for (const { assetId, sectionId, aliases, facts } of cases) {
    const plan = await loadKnowledgePlan({ onlyAssetId: assetId });
    const entry = plan.entries[0];
    assert.ok(entry, assetId);
    assert.deepEqual(entry.input.applicability, { gameVersion: "1.20.1", edition: "java" }, assetId);

    const sections = entry.input.content.split(/\n(?=## )/);
    const section = sections.find((part) => part.startsWith(`## ${sectionId} |`));
    assert.ok(section, `${assetId}#${sectionId}`);
    for (const [label, pattern] of facts) {
      assert.match(section, pattern, `${assetId}#${sectionId}: ${label}`);
    }
    assert.doesNotMatch(section, /建议|推荐|优先选择|最佳路线|攻略|战术|准备清单/, `${assetId}: strategy text`);

    const searchTerms = sections.find((part) => part.startsWith("## Search terms\n"));
    const terms = searchTerms?.split("\n")[1]?.split(" · ");
    for (const alias of aliases) {
      assert.ok(terms?.includes(alias), `${assetId}: missing search alias ${alias}`);
    }
  }
});

test("Java 1.20.1 knowledge documents wool/bed re-dyeing and white_dye crafting without strategy text", async () => {
  const cases = [
    {
      assetId: "animal-husbandry",
      sectionId: "wool",
      aliases: ["染料", "染色", "白色染料", "white_dye", "dye", "bone_meal"],
      facts: [
        [
          "any colored wool can be re-dyed in 2x2 grid including back to white_wool",
          /Java 1\.20\.1[\s\S]*任意颜色羊毛（`\*_wool`）[\s\S]*`2×2`[\s\S]*`white_dye`[\s\S]*`white_wool`/,
        ],
        [
          "white_dye comes from bone_meal or lily_of_the_valley",
          /`white_dye`[\s\S]*`bone_meal`[\s\S]*`bone`[\s\S]*`lily_of_the_valley`/,
        ],
        [
          "carpets and beds also support re-dyeing in 1.20.1",
          /`\*_carpet`[\s\S]*`\*_bed`[\s\S]*重新染色/,
        ],
      ] as const,
    },
    {
      assetId: "crop-farming",
      sectionId: "planting",
      aliases: ["耕地", "灌溉", "农田"],
      facts: [
        ["single water source hydrates up to 80 farmland cells in 9x9 area", /`9×9`[\s\S]*`80` 格/],
      ] as const,
    },
    {
      assetId: "crop-farming",
      sectionId: "harvest",
      aliases: ["收获", "小麦", "成熟"],
      facts: [
        ["immature wheat/beetroots drop only 1 seed and 0 crop", /未成熟小麦与甜菜只掉落 `1` 颗对应种子且 `0` 成品/],
        ["mature wheat drops 1 wheat and 0-3 seeds with 80-cell vs 14-cell bread math", /成熟小麦（`age=7`）掉落 `1` 个小麦[\s\S]*`80` 格整轮约产 `26` 个面包/],
      ] as const,
    },
    {
      assetId: "beds-and-sleep",
      sectionId: "sleep-conditions",
      aliases: ["染料", "染色", "白色染料", "white_dye", "dye", "bone_meal"],
      facts: [
        [
          "any colored wool can be re-dyed with a different dye including white_dye",
          /任意颜色羊毛[\s\S]*`2×2`[\s\S]*`white_dye`[\s\S]*`white_wool`/,
        ],
        [
          "white_dye crafted from bone_meal or lily_of_the_valley",
          /`white_dye`[\s\S]*`bone_meal`[\s\S]*`lily_of_the_valley`/,
        ],
      ] as const,
    },
  ];

  for (const { assetId, sectionId, aliases, facts } of cases) {
    const plan = await loadKnowledgePlan({ onlyAssetId: assetId });
    const entry = plan.entries[0];
    assert.ok(entry, assetId);
    assert.deepEqual(entry.input.applicability, { gameVersion: "1.20.1", edition: "java" }, assetId);

    const sections = entry.input.content.split(/\n(?=## )/);
    const section = sections.find((part) => part.startsWith(`## ${sectionId} |`));
    assert.ok(section, `${assetId}#${sectionId}`);
    for (const [label, pattern] of facts) {
      assert.match(section, pattern, `${assetId}#${sectionId}: ${label}`);
    }
    assert.doesNotMatch(section, /建议|推荐|优先选择|最佳路线|攻略|战术|准备清单/, `${assetId}: strategy text`);

    const searchTerms = sections.find((part) => part.startsWith("## Search terms\n"));
    const terms = searchTerms?.split("\n")[1]?.split(" · ");
    for (const alias of aliases) {
      assert.ok(terms?.includes(alias), `${assetId}: missing search alias ${alias}`);
    }
  }
});

test("Java 1.20.1 knowledge documents objective biome passive-mob, spider/string, and fishing rules without strategy text", async () => {
  const plan = await loadKnowledgePlan({ onlyAssetId: "overworld-biomes-mobs-and-food" });
  const entry = plan.entries[0];
  assert.ok(entry);
  assert.deepEqual(entry.input.applicability, { gameVersion: "1.20.1", edition: "java" });

  const sections = entry.input.content.split(/\n(?=## )/);
  const checks: readonly {
    readonly sectionId: string;
    readonly facts: ReadonlyArray<readonly [string, RegExp]>;
  }[] = [
    {
      sectionId: "passive-mob-biomes",
      facts: [
        ["snowy_plains lacks farm livestock", /snowy_plains[\s\S]*不自然生成[^。]*cow[^。]*sheep[^。]*pig[^。]*chicken/],
        ["snowy_taiga has sweet_berry_bush", /snowy_taiga[\s\S]*sweet_berry_bush/],
        ["dark_forest giant and ground mushrooms drop stew ingredients", /dark_forest[\s\S]*red_mushroom_block[\s\S]*brown_mushroom_block[\s\S]*mushroom_stem[\s\S]*0–2[\s\S]*mushroom_stew[\s\S]*knowledge:food-and-hunger-values#stews-and-mushrooms/],
        ["passive mob cap", /passive mob cap = 10/],
      ],
    },
    {
      sectionId: "hostile-mob-spawning-and-string",
      facts: [
        ["spider width/light rules exclude 1x2 tunnels", /1×2[^。]*不满足[^。]*蜘蛛/],
        ["cobweb yields string with sword", /cobweb[\s\S]*\*_sword[\s\S]*string/],
      ],
    },
    {
      sectionId: "fishing-basics",
      facts: [
        ["fishing rod recipe and frozen_river open water", /fishing_rod[\s\S]*3[^。]*stick[\s\S]*2[^。]*string[\s\S]*frozen_river/],
      ],
    },
  ];
  for (const { sectionId, facts } of checks) {
    const section = sections.find((part) => part.startsWith(`## ${sectionId} |`));
    assert.ok(section, sectionId);
    for (const [label, pattern] of facts) {
      assert.match(section, pattern, `${sectionId}: ${label}`);
    }
    assert.doesNotMatch(section, /建议|推荐|优先选择|最佳路线|攻略|战术|准备清单/, `${sectionId}: strategy text`);
  }
  const searchTerms = sections.find((part) => part.startsWith("## Search terms\n"));
  const terms = searchTerms?.split("\n")[1]?.split(" · ");
  for (const alias of [
    "snowy_plains",
    "snowy_taiga",
    "sweet_berry_bush",
    "dark_forest",
    "red_mushroom_block",
    "brown_mushroom_block",
    "mushroom_stew",
    "spider",
    "cobweb",
    "string",
    "fishing_rod",
  ]) {
    assert.ok(terms?.includes(alias), `missing search alias ${alias}`);
  }
});

test("Java 1.20.1 knowledge documents objective mushroom stew, bowl, giant mushroom drop, and stew food rules without strategy text", async () => {
  const plan = await loadKnowledgePlan({ onlyAssetId: "food-and-hunger-values" });
  const entry = plan.entries[0];
  assert.ok(entry);
  assert.deepEqual(entry.input.applicability, { gameVersion: "1.20.1", edition: "java" });

  const sections = entry.input.content.split(/\n(?=## )/);
  const checks: readonly {
    readonly sectionId: string;
    readonly facts: ReadonlyArray<readonly [string, RegExp]>;
  }[] = [
    {
      sectionId: "values",
      facts: [
        ["mushroom_stew hunger and saturation", /\| mushroom_stew \| 6 \| 7\.2 \|/],
        ["rabbit_stew hunger and saturation", /\| rabbit_stew \| 10 \| 12 \|/],
        ["suspicious_stew hunger and saturation", /\| suspicious_stew \| 6 \| 7\.2 \|/],
      ],
    },
    {
      sectionId: "stews-and-mushrooms",
      facts: [
        ["bowl recipe uses 3 planks on 3x3 table including nether planks", /`bowl`[\s\S]*3×3[\s\S]*`3`[^。]*crimson_planks[\s\S]*warped_planks[\s\S]*`4` 个 `bowl`/],
        ["mushroom_stew crafts in 2x2 inventory and returns empty bowl", /`mushroom_stew`[\s\S]*`red_mushroom`[\s\S]*`brown_mushroom`[\s\S]*`bowl`[\s\S]*2×2[\s\S]*返还 `1` 个空 `bowl`/],
        ["giant mushroom blocks drop 0-2 mushrooms while mushroom_stem drops none", /`red_mushroom_block`[\s\S]*`brown_mushroom_block`[\s\S]*0–2[\s\S]*`mushroom_stem`[^。]*不掉落小蘑菇/],
        ["rabbit_stew and suspicious_stew dynamic recipe boundary", /`rabbit_stew`[\s\S]*`cooked_rabbit`[\s\S]*`suspicious_stew`[\s\S]*crafting_special_suspiciousstew/],
      ],
    },
    {
      sectionId: "limits",
      facts: [
        ["hunger cap 20 clips overflow without carryover", /上限固定为 `20`[\s\S]*溢出截断[\s\S]*20 - food[\s\S]*永久浪费/],
        ["full hunger blocks regular food except special items", /`food=20`[\s\S]*无法食用[\s\S]*golden_apple[\s\S]*honey_bottle/],
        ["two-tier natural regeneration thresholds 18+ vs 20+sat", /`food >= 18`[\s\S]*慢速自然回血[\s\S]*`food = 20`[\s\S]*`saturation > 0`[\s\S]*快速自然回血/],
      ],
    },
  ];
  for (const { sectionId, facts } of checks) {
    const section = sections.find((part) => part.startsWith(`## ${sectionId} |`));
    assert.ok(section, sectionId);
    for (const [label, pattern] of facts) {
      assert.match(section, pattern, `${sectionId}: ${label}`);
    }
    assert.doesNotMatch(section, /建议|推荐|优先选择|最佳路线|攻略|战术|准备清单/, `${sectionId}: strategy text`);
  }
  const searchTerms = sections.find((part) => part.startsWith("## Search terms\n"));
  const terms = searchTerms?.split("\n")[1]?.split(" · ");
  for (const alias of [
    "蘑菇煲",
    "蘑菇",
    "巨型蘑菇",
    "碗",
    "mushroom_stew",
    "red_mushroom",
    "brown_mushroom",
    "red_mushroom_block",
    "brown_mushroom_block",
    "bowl",
    "rabbit_stew",
    "suspicious_stew",
  ]) {
    assert.ok(terms?.includes(alias), `missing search alias ${alias}`);
  }
});

test("Java 1.20.1 P0 and P1 wiki knowledge assets are factual, version-scoped, and free of strategy text", async () => {
  const specs: readonly {
    readonly assetId: string;
    readonly sectionId: string;
    readonly facts: ReadonlyArray<readonly [string, RegExp]>;
    readonly aliases: readonly string[];
  }[] = [
    {
      assetId: "overworld-hostile-mobs",
      sectionId: "creeper",
      facts: [["creeper fuse and cancel distance", /30[\s\S]*1\.5[\s\S]*7/]],
      aliases: ["creeper", "stray", "phantom", "slime"],
    },
    {
      assetId: "lighting-and-mob-proofing",
      sectionId: "powder-snow",
      facts: [["leather_boots prevents sinking", /leather_boots[\s\S]*不会下陷/]],
      aliases: ["block_light", "torch", "powder_snow", "leather_boots"],
    },
    {
      assetId: "day-night-and-weather",
      sectionId: "day-night-cycle",
      facts: [["24000 ticks = 20 minutes", /24000[^。]*20/]],
      aliases: ["time_of_day", "thunderstorm", "lightning_rod"],
    },
    {
      assetId: "overworld-structures",
      sectionId: "underground-structures",
      facts: [["mineshaft cobweb and warden shrieker", /mineshaft[\s\S]*cobweb[\s\S]*sculk_shrieker[\s\S]*warden/]],
      aliases: ["village", "mineshaft", "ruined_portal", "deep_dark"],
    },
    {
      assetId: "netherite-and-smithing",
      sectionId: "smithing-template-1201",
      facts: [["1.20.1 smithing template and 7 diamond duplication", /netherite_upgrade_smithing_template[\s\S]*7[^。]*diamond/]],
      aliases: ["ancient_debris", "netherite_upgrade_smithing_template", "smithing_table"],
    },
    {
      assetId: "enchantments-catalog",
      sectionId: "durability-and-treasure",
      facts: [["mending is treasure-only", /mending[\s\S]*绝不会[^。]*附魔台/]],
      aliases: ["protection", "silk_touch", "fortune", "mending", "looting"],
    },
    {
      assetId: "utility-blocks-and-containers",
      sectionId: "processing-stations",
      facts: [
        ["campfire cooks 4 items without fuel and stonecutter 1:1", /campfire[\s\S]*4[\s\S]*无需消耗额外燃料[\s\S]*stonecutter[\s\S]*1:1/],
        ["composter chance tiers 30/50/65/85/100 and level=8 bone_meal drop", /composter[\s\S]*30%[\s\S]*50%[\s\S]*65%[\s\S]*85%[\s\S]*100%[\s\S]*level=8[\s\S]*bone_meal/],
      ],
      aliases: ["campfire", "stonecutter", "composter", "ender_chest", "shulker_box"],
    },
    {
      assetId: "crop-farming",
      sectionId: "growth",
      facts: [
        ["natural growth 10-35 min, 128-block random-tick radius, sleep does not advance crops", /10–35 分钟[\s\S]*128 格[\s\S]*睡觉跳过黑夜[\s\S]*不会/],
      ],
      aliases: ["farmland", "wheat_seeds", "bone_meal", "composter"],
    },
    {
      assetId: "block-physics-and-building",
      sectionId: "collision-and-building-constraints",
      facts: [["fence height 1.5 and player leaves persistent", /1\.5[\s\S]*persistent=true/]],
      aliases: ["falling_block", "silk_touch", "waterlogged", "iron_door"],
    },
    {
      assetId: "lava-generation-and-mechanics",
      sectionId: "deep-lava-aquifers",
      facts: [
        ["deep lava aquifer surface at Y=-54 and pool body Y=-55..bedrock", /Y=-54[\s\S]*Y=-55[\s\S]*基岩/],
        ["digging at Y=-55..-63 breaches sidewall or floor from below", /Y=-55[\s\S]*Y=-63[\s\S]*侧壁或池底/],
        ["pre-1.18 Y=11 rule does not apply to Java 1.20.1", /Y=11[\s\S]*不适用于原版 Java 1\.20\.1/],
      ],
      aliases: ["岩浆", "熔岩", "岩浆湖", "熔岩含水层", "lava", "lava aquifer", "lavaSourceConversion"],
    },
    {
      assetId: "lava-generation-and-mechanics",
      sectionId: "lava-flow-and-source",
      facts: [
        ["overworld flow 3 blocks / 30 ticks and non-renewable lavaSourceConversion=false", /3[\s\S]*30[\s\S]*lavaSourceConversion[\s\S]*false/],
        ["overworld horizontal level step is 2 (0 -> 2 -> 4 -> 6) without odd levels", /0.*2.*4.*6/],
        ["falling lava level 8..15 resets horizontal spread to level 2 on landing ledges", /8[–-]15[\s\S]*level=2/],
      ],
      aliases: ["lava source", "lake_lava_surface", "lake_lava_underground", "spring_lava"],
    },
    {
      assetId: "ore-distribution-and-search",
      sectionId: "additional-ore-distributions",
      facts: [
        ["distinguishes Y=-54 surface from Y=-55 pool body and cross-links lava doc", /Y=-54[\s\S]*Y=-55[\s\S]*knowledge:lava-generation-and-mechanics/],
      ],
      aliases: ["岩浆", "熔岩", "岩浆湖", "熔岩含水层", "lava"],
    },
    {
      assetId: "obsidian-and-portal-building",
      sectionId: "harvesting-or-casting",
      facts: [
        ["cross-links lava generation mechanics", /knowledge:lava-generation-and-mechanics/],
      ],
      aliases: ["岩浆湖", "熔岩湖", "lava pool"],
    },
    {
      assetId: "water-and-fluids",
      sectionId: "fluid-reactions",
      facts: [
        ["cross-links lava generation mechanics", /knowledge:lava-generation-and-mechanics/],
      ],
      aliases: ["岩浆湖", "熔岩湖", "lava"],
    },
    {
      assetId: "blazes-and-fortresses",
      sectionId: "chest-loot",
      facts: [
        [
          "Java 1.20.1 chests/nether_bridge pool items",
          /minecraft:chests\/nether_bridge[\s\S]*diamond[\s\S]*nether_wart[\s\S]*saddle[\s\S]*rib_armor_trim_smithing_template/,
        ],
        [
          "explicitly excludes ender_pearl from nether_bridge fortress chest loot",
          /不包含[\s\S]*ender_pearl/,
        ],
      ],
      aliases: ["要塞箱子", "nether_bridge", "fortress chest", "ender_pearl"],
    },
  ];

  for (const { assetId, sectionId, facts, aliases } of specs) {
    const plan = await loadKnowledgePlan({ onlyAssetId: assetId });
    const entry = plan.entries[0];
    assert.ok(entry, assetId);
    assert.deepEqual(entry.input.applicability, { gameVersion: "1.20.1", edition: "java" }, assetId);

    const sections = entry.input.content.split(/\n(?=## )/);
    const section = sections.find((part) => part.startsWith(`## ${sectionId} |`));
    assert.ok(section, `${assetId}#${sectionId}`);
    for (const [label, pattern] of facts) {
      assert.match(section, pattern, `${assetId}#${sectionId}: ${label}`);
    }
    assert.doesNotMatch(entry.input.content, /建议|推荐|优先选择|最佳路线|攻略|战术|准备清单/, `${assetId}: strategy text`);

    const searchTerms = sections.find((part) => part.startsWith("## Search terms\n"));
    const terms = searchTerms?.split("\n")[1]?.split(" · ");
    for (const alias of aliases) {
      assert.ok(terms?.includes(alias), `${assetId}: missing search alias ${alias}`);
    }
  }
});

test("plan accepts optional declaration fields without inventing them", () => {
  const plan = createKnowledgeAssetPlan(
    planInput({
      assets: [
        asset({
          path: undefined,
          assetId: "base-manual",
          title: undefined,
          verification: undefined,
          applicability: undefined,
        }),
      ],
    })
  );
  assert.equal(plan.entries[0].path, undefined);
  assert.equal(plan.entries[0].input.title, undefined);
  assert.equal(plan.entries[0].input.verification, undefined);
  assert.equal(plan.entries[0].input.applicability, undefined);
  assert.equal(plan.entries[0].input.source.canonicalId.includes("/knowledge/"), true);
});

test("declaration errors are typed and name the field", () => {
  const cases: Array<{
    name: string;
    input: KnowledgeAssetPlanInput;
    code: string;
    field?: string;
  }> = [
    {
      name: "missing canonical id",
      input: planInput({ assets: [asset({ canonicalId: undefined })] }),
      code: "missing_canonical_id",
      field: "canonicalId",
    },
    {
      name: "foreign canonical id",
      input: planInput({ assets: [asset({ canonicalId: "package:other/knowledge/a" })] }),
      code: "invalid_canonical_id",
      field: "canonicalId",
    },
    {
      name: "missing source revision",
      input: planInput({ assets: [asset({ sourceRevision: undefined })] }),
      code: "missing_source_revision",
      field: "sourceRevision",
    },
    {
      name: "unknown domain",
      input: planInput({ assets: [asset({ domainId: "missing-domain" })] }),
      code: "unknown_domain",
      field: "domainId",
    },
    {
      name: "duplicate asset id",
      input: planInput({ assets: [asset(), asset({ canonicalId: `package:${PACKAGE_ID}/knowledge/x` })] }),
      code: "duplicate_asset",
      field: "assetId",
    },
    {
      name: "duplicate canonical id",
      input: planInput({
        assets: [asset(), asset({ assetId: "other-asset" })],
      }),
      code: "duplicate_canonical_id",
      field: "canonicalId",
    },
    {
      name: "unknown authority",
      input: planInput({ assets: [asset({ authority: "reviewed" })] }),
      code: "invalid_authority",
      field: "authority",
    },
    {
      name: "unknown verification",
      input: planInput({ assets: [asset({ verification: "trusted" })] }),
      code: "invalid_verification",
      field: "verification",
    },
    {
      name: "unsupported media type",
      input: planInput({ assets: [asset({ mediaType: "text/html" })] }),
      code: "invalid_media_type",
      field: "mediaType",
    },
    {
      name: "unknown applicability key",
      input: planInput({ assets: [asset({ applicability: { gameVersion: "1.20.1", platform: "pc" } })] }),
      code: "invalid_applicability",
      field: "applicability",
    },
    {
      name: "empty applicability value",
      input: planInput({ assets: [asset({ applicability: { gameVersion: "" } })] }),
      code: "invalid_applicability",
      field: "applicability",
    },
    {
      name: "empty content",
      input: planInput({ assets: [asset({ content: "  \n" })] }),
      code: "empty_content",
      field: "content",
    },
    {
      name: "duplicate domain",
      input: planInput({ domains: [DOMAIN, { ...DOMAIN }] }),
      code: "duplicate_domain",
      field: "domainId",
    },
    {
      name: "unsafe asset path",
      input: planInput({ assets: [asset({ path: "../escape.md" })] }),
      code: "invalid_path",
      field: "path",
    },
    {
      name: "invalid fetchedAt",
      input: planInput({ fetchedAt: 1.5 }),
      code: "invalid_fetched_at",
      field: "fetchedAt",
    },
    {
      name: "missing source provider",
      input: planInput({ sourceProviderId: "" }),
      code: "invalid_source_provider_id",
      field: "sourceProviderId",
    },
    {
      name: "missing package id",
      input: planInput({ packageId: "" }),
      code: "invalid_package_id",
      field: "packageId",
    },
    {
      name: "empty asset id",
      input: planInput({ assets: [asset({ assetId: "" })] }),
      code: "invalid_asset_id",
      field: "assetId",
    },
    {
      name: "empty domain authority",
      input: planInput({ domains: [{ domainId: "d", authority: "wiki" }] }),
      code: "invalid_authority",
      field: "authority",
    },
    {
      name: "missing domain id",
      input: planInput({ domains: [{ authority: "community" }] }),
      code: "invalid_domain_id",
      field: "domainId",
    },
    {
      name: "empty domain title",
      input: planInput({ domains: [{ ...DOMAIN, title: " " }] }),
      code: "invalid_domain_title",
      field: "title",
    },
    {
      name: "empty domain description",
      input: planInput({ domains: [{ ...DOMAIN, description: "" }] }),
      code: "invalid_domain_description",
      field: "description",
    },
    {
      name: "empty asset title",
      input: planInput({ assets: [asset({ title: "" })] }),
      code: "invalid_title",
      field: "title",
    },
    {
      name: "absolute asset path",
      input: planInput({ assets: [asset({ path: "/absolute.md" })] }),
      code: "invalid_path",
      field: "path",
    },
    {
      name: "backslash asset path",
      input: planInput({ assets: [asset({ path: "knowledge\\asset.md" })] }),
      code: "invalid_path",
      field: "path",
    },
    {
      name: "applicability is not an object",
      input: planInput({ assets: [asset({ applicability: ["1.20.1"] })] }),
      code: "invalid_applicability",
      field: "applicability",
    },
    {
      name: "domains is not an array",
      input: planInput({ domains: DOMAIN }),
      code: "invalid_domains",
      field: "domains",
    },
    {
      name: "assets is not an array",
      input: planInput({ assets: asset() }),
      code: "invalid_assets",
      field: "assets",
    },
    {
      name: "missing domain reference",
      input: planInput({ assets: [asset({ domainId: undefined })] }),
      code: "unknown_domain",
      field: "domainId",
    },
    {
      name: "empty path",
      input: planInput({ assets: [asset({ path: "" })] }),
      code: "invalid_path",
      field: "path",
    },
    {
      name: "path with a space",
      input: planInput({ assets: [asset({ path: "knowledge/with space.md" })] }),
      code: "invalid_path",
      field: "path",
    },
    {
      name: "non-string content",
      input: planInput({ assets: [asset({ content: 42 })] }),
      code: "empty_content",
      field: "content",
    },
    {
      name: "negative fetchedAt",
      input: planInput({ fetchedAt: -1 }),
      code: "invalid_fetched_at",
      field: "fetchedAt",
    },
    {
      name: "non-numeric fetchedAt",
      input: planInput({ fetchedAt: "now" }),
      code: "invalid_fetched_at",
      field: "fetchedAt",
    },
  ];

  for (const item of cases) {
    assert.throws(
      () => createKnowledgeAssetPlan(item.input),
      (error: unknown) => {
        assert.ok(error instanceof KnowledgeAssetDeclarationError, item.name);
        assert.equal(error.code, item.code, item.name);
        assert.equal(error.field, item.field, item.name);
        return true;
      },
      item.name
    );
  }
});

test("apply is explicit: planning performs no provider call", async () => {
  const { provider, calls } = fakeProvider();
  const plan = createKnowledgeAssetPlan(planInput());
  assert.equal(calls.length, 0);

  const report = await applyKnowledgeAssetPlan({ provider, plan, mode: "ingest", context: CONTEXT });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mode, "ingest");
  assert.equal(calls[0].context, CONTEXT);
  assert.equal(report.mode, "ingest");
  assert.equal(report.items[0].result.status, "created");

  await applyKnowledgeAssetPlan({ provider, plan, mode: "update", context: CONTEXT });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].mode, "update");
});

test("apply reports partial progress and never marks an unrun asset complete", async () => {
  const { provider, calls } = fakeProvider(2);
  const plan = createKnowledgeAssetPlan(
    planInput({
      assets: [asset(), asset({ assetId: "boats", canonicalId: `package:${PACKAGE_ID}/knowledge/boats` })],
    })
  );

  await assert.rejects(
    applyKnowledgeAssetPlan({ provider, plan, mode: "ingest", context: CONTEXT }),
    (error: unknown) => {
      assert.ok(error instanceof KnowledgeAssetApplyError);
      assert.equal(error.assetId, "boats");
      assert.equal(error.mode, "ingest");
      assert.equal(error.completed.length, 1);
      assert.equal(error.completed[0].assetId, "animal-husbandry");
      assert.equal((error.cause as Error).message, "provider unavailable");
      return true;
    }
  );
  assert.equal(calls.length, 2);
});

test("apply checks cancellation before every dispatch", async () => {
  const { provider, calls } = fakeProvider();
  const plan = createKnowledgeAssetPlan(
    planInput({
      assets: [asset(), asset({ assetId: "boats", canonicalId: `package:${PACKAGE_ID}/knowledge/boats` })],
    })
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    applyKnowledgeAssetPlan({
      provider,
      plan,
      mode: "ingest",
      context: { ...CONTEXT, signal: controller.signal },
    }),
    (error: unknown) => {
      assert.ok(error instanceof KnowledgeAssetApplyCancelledError);
      assert.equal(error.name, "AbortError");
      assert.equal(error.completed.length, 0);
      assert.equal(error.currentAssetId, "animal-husbandry");
      assert.equal(error.currentState, "not_dispatched");
      return true;
    }
  );
  assert.equal(calls.length, 0);

  const midway = new AbortController();
  const abortingProvider = {
    async ingest(
      input: KnowledgeIngestionInput,
      context: DomainCallContext
    ): Promise<KnowledgeIngestionResult> {
      calls.push({ mode: "ingest", input, context });
      midway.abort();
      return ingestionResult(input);
    },
    async update(
      input: KnowledgeIngestionInput,
      context: DomainCallContext
    ): Promise<KnowledgeIngestionResult> {
      calls.push({ mode: "update", input, context });
      return ingestionResult(input);
    },
  };
  await assert.rejects(
    applyKnowledgeAssetPlan({
      provider: abortingProvider,
      plan,
      mode: "ingest",
      context: { ...CONTEXT, signal: midway.signal },
    }),
    (error: unknown) => {
      assert.ok(error instanceof KnowledgeAssetApplyCancelledError);
      assert.equal(error.name, "AbortError");
      // The first call returned a trusted result; the next asset was never
      // dispatched.
      assert.equal(error.completed.length, 1);
      assert.equal(error.completed[0].assetId, "animal-husbandry");
      assert.equal(error.currentAssetId, "boats");
      assert.equal(error.currentState, "not_dispatched");
      return true;
    }
  );
  assert.equal(calls.length, 1, "the second asset must not be dispatched");
});

test("a non-object plan input and an invalid apply mode are rejected", async () => {
  assert.throws(
    () => createKnowledgeAssetPlan(null as unknown as KnowledgeAssetPlanInput),
    TypeError
  );
  assert.throws(
    () =>
      createKnowledgeAssetPlan(
        planInput({ domains: [null], assets: [asset()] })
      ),
    TypeError
  );

  const plan = createKnowledgeAssetPlan(planInput());
  const { provider } = fakeProvider();
  await assert.rejects(
    applyKnowledgeAssetPlan({
      provider,
      plan,
      mode: "replace" as unknown as "ingest",
      context: CONTEXT,
    }),
    TypeError
  );
  await assert.rejects(
    applyKnowledgeAssetPlan({
      provider: {} as never,
      plan,
      mode: "ingest",
      context: CONTEXT,
    }),
    TypeError
  );
  await assert.rejects(
    applyKnowledgeAssetPlan({
      provider: null as never,
      plan,
      mode: "ingest",
      context: CONTEXT,
    }),
    TypeError
  );
  await assert.rejects(
    applyKnowledgeAssetPlan({
      provider: { ingest: async () => ({}) } as never,
      plan,
      mode: "ingest",
      context: CONTEXT,
    }),
    TypeError
  );
});

test("an abort without an Error reason keeps the reason as its cause", async () => {
  const controller = new AbortController();
  controller.abort("stop");
  const { provider, calls } = fakeProvider();
  const plan = createKnowledgeAssetPlan(planInput());
  await assert.rejects(
    applyKnowledgeAssetPlan({
      provider,
      plan,
      mode: "ingest",
      context: { ...CONTEXT, signal: controller.signal },
    }),
    (error: unknown) => {
      assert.ok(error instanceof KnowledgeAssetApplyCancelledError);
      assert.equal(error.name, "AbortError");
      assert.equal(error.cause, "stop");
      assert.equal(error.completed.length, 0);
      return true;
    }
  );
  assert.equal(calls.length, 0);
});

test("a cancellation raised inside a provider call surfaces as AbortError", async () => {
  const controller = new AbortController();
  const plan = createKnowledgeAssetPlan(planInput());
  const provider = {
    async ingest(): Promise<KnowledgeIngestionResult> {
      controller.abort("stopped internally");
      throw new Error("provider saw the abort");
    },
    async update(): Promise<KnowledgeIngestionResult> {
      throw new Error("unused");
    },
  };
  await assert.rejects(
    applyKnowledgeAssetPlan({
      provider,
      plan,
      mode: "ingest",
      context: { ...CONTEXT, signal: controller.signal },
    }),
    (error: unknown) => {
      assert.ok(error instanceof KnowledgeAssetApplyCancelledError);
      assert.equal(error.name, "AbortError");
      assert.equal(error.cause, "stopped internally");
      assert.equal(error.completed.length, 0);
      assert.equal(error.currentAssetId, "animal-husbandry");
      assert.equal(error.currentState, "unknown");
      return true;
    }
  );
});

test("cancellation preserves every confirmed asset and marks the next one", async () => {
  const controller = new AbortController();
  let calls = 0;
  const provider = {
    async ingest(input: KnowledgeIngestionInput): Promise<KnowledgeIngestionResult> {
      calls += 1;
      const result = ingestionResult(input);
      if (calls === 2) controller.abort("after the second asset");
      return result;
    },
    async update(input: KnowledgeIngestionInput): Promise<KnowledgeIngestionResult> {
      return ingestionResult(input);
    },
  };
  const plan = createKnowledgeAssetPlan(
    planInput({
      assets: [
        asset(),
        asset({
          assetId: "boats",
          canonicalId: `package:${PACKAGE_ID}/knowledge/boats`,
        }),
        asset({
          assetId: "brewing-and-potions",
          canonicalId: `package:${PACKAGE_ID}/knowledge/brewing-and-potions`,
        }),
      ],
    })
  );
  await assert.rejects(
    applyKnowledgeAssetPlan({
      provider,
      plan,
      mode: "ingest",
      context: { ...CONTEXT, signal: controller.signal },
    }),
    (error: unknown) => {
      assert.ok(error instanceof KnowledgeAssetApplyCancelledError);
      assert.deepEqual(
        error.completed.map((item) => item.assetId),
        ["animal-husbandry", "boats"]
      );
      assert.equal(error.currentAssetId, "brewing-and-potions");
      assert.equal(error.currentState, "not_dispatched");
      assert.equal(error.cause, "after the second asset");
      return true;
    }
  );
  assert.equal(calls, 2);
});

test("Java 1.20.1 ender-pearls-and-eyes documents nighttime spawn window, 70 mob cap, and warped_forest vs isolated warped_fungus without strategy text", async () => {
  const plan = await loadKnowledgePlan({ onlyAssetId: "ender-pearls-and-eyes" });
  const entry = plan.entries[0];
  assert.ok(entry);
  assert.deepEqual(entry.input.applicability, { gameVersion: "1.20.1", edition: "java" });

  const sections = entry.input.content.split(/\n(?=## )/);
  const section = sections.find((part) => part.startsWith("## pearl-sources |"));
  assert.ok(section, "ender-pearls-and-eyes#pearl-sources");

  const facts: readonly (readonly [string, RegExp])[] = [
    [
      "overworld clear-sky hostile spawn window is ~13188 to ~22812 ticks",
      /~13188[\s\S]*~22812[\s\S]*<13188/,
    ],
    [
      "overworld hostile mob cap is 70 shared within 128 blocks with unlit caves",
      /70 只全局上限[\s\S]*128 格[\s\S]*洞穴/,
    ],
    [
      "crimson_forest spawns isolated warped_fungus while warped_forest has warped_nylium, warped_stem, and 100+ block scale",
      /`crimson_forest`[\s\S]*`warped_fungus`[\s\S]*不代表处于 `warped_forest`[\s\S]*`warped_nylium`[\s\S]*`warped_stem`[\s\S]*100 至数百格/,
    ],
  ];
  for (const [label, pattern] of facts) {
    assert.match(section, pattern, `ender-pearls-and-eyes#pearl-sources: ${label}`);
  }
  assert.doesNotMatch(
    section,
    /建议|推荐|优先选择|最佳路线|攻略|战术|准备清单/,
    "ender-pearls-and-eyes#pearl-sources: strategy text"
  );

  const searchTerms = sections.find((part) => part.startsWith("## Search terms\n"));
  const terms = searchTerms?.split("\n")[1]?.split(" · ");
  for (const alias of ["夜晚刷怪", "洞穴上限", "诡异菌", "warped_fungus", "crimson_forest", "mob cap"]) {
    assert.ok(terms?.includes(alias), `ender-pearls-and-eyes: missing search alias ${alias}`);
  }
});
