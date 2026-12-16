export const STATION_BLOCKS: ReadonlySet<string> = new Set([
  "crafting_table",
  "furnace",
  "blast_furnace",
  "smoker",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "enchanting_table",
  "brewing_stand",
  "smithing_table",
  "stonecutter",
  "grindstone",
  "loom",
  "cartography_table",
  "nether_portal",
  "end_portal",
  "end_portal_frame",
  "end_gateway",
  "bell",
  "lectern",
  "composter",
  "fletching_table",
  "cauldron",
  "water_cauldron",
  "lava_cauldron",
  "powder_snow_cauldron",
  "beacon",
  "lodestone",
]);

export const CONTAINER_BLOCKS: ReadonlySet<string> = new Set([
  "chest",
  "trapped_chest",
  "barrel",
  "furnace",
  "blast_furnace",
  "smoker",
  "hopper",
  "dropper",
  "dispenser",
  "ender_chest",
]);

export type ResourceMergeRadius = 0 | 6 | 16;

const NETHER_BRICK_MASONRY = [
  "nether_bricks", "red_nether_bricks", "cracked_nether_bricks", "chiseled_nether_bricks",
  "nether_brick_fence", "nether_brick_slab", "nether_brick_wall",
];

export const STRUCTURAL_BULK_RESOURCE_BLOCKS: ReadonlySet<string> = new Set([
  ...NETHER_BRICK_MASONRY,
  "prismarine", "prismarine_bricks", "dark_prismarine", "end_stone_bricks", "purpur_block",
]);

const EXACT_RESOURCE_BLOCKS: ReadonlySet<string> = new Set([
  "diamond_ore", "deepslate_diamond_ore", "emerald_ore", "deepslate_emerald_ore",
  "ancient_debris", "spawner",
  "bee_nest", "beehive", "tnt",
  "coal_block", "iron_block", "copper_block", "gold_block", "redstone_block",
  "lapis_block", "diamond_block", "emerald_block", "netherite_block",
  "raw_iron_block", "raw_copper_block", "raw_gold_block",
  "dried_kelp_block", "slime_block", "honey_block",
]);

const BULK_RESOURCE_BLOCKS: ReadonlySet<string> = new Set([
  "crimson_stem", "warped_stem", "stripped_crimson_stem", "stripped_warped_stem",
  "bamboo", "sugar_cane", "cactus", "kelp", "kelp_plant", "sweet_berry_bush",
  "cave_vines", "cave_vines_plant",
  "brown_mushroom_block", "red_mushroom_block",
  "rail", "packed_ice", "blue_ice",
  "wheat", "carrots", "potatoes", "beetroots", "melon", "pumpkin", "nether_wart",
  "soul_sand", "soul_soil", ...NETHER_BRICK_MASONRY, "nether_brick_stairs",
]);

const RESOURCE_DEPOSIT_BLOCKS: ReadonlySet<string> = new Set([
  "obsidian", "crying_obsidian", "glowstone", "magma_block", "clay", "gravel",
  "cobweb", "bookshelf", "chiseled_bookshelf",
  "powered_rail", "detector_rail", "activator_rail",
  "brown_mushroom", "red_mushroom", "warped_fungus", "crimson_fungus",
  "powder_snow",
  "amethyst_cluster", "budding_amethyst", "amethyst_block", "quartz_block", "pointed_dripstone",
  "bamboo_block", "cocoa", "carved_pumpkin", "hay_block", "chorus_plant", "chorus_flower",
  "shroomlight", "gilded_blackstone", "dripstone_block", "sponge", "wet_sponge", "moss_block",
  "prismarine", "prismarine_bricks", "dark_prismarine", "sea_lantern", "end_stone_bricks",
  "purpur_block", "bone_block",
]);

function isBulkResourceBlock(name: string): boolean {
  return name.endsWith("_log") || name.endsWith("_wood") || name.endsWith("_hyphae") ||
    BULK_RESOURCE_BLOCKS.has(name);
}

export function isResourceAnchorBlock(name: string, dim?: string): boolean {
  const bare = name.toLowerCase().replace(/^minecraft:/, "");
  if (bare === "lava" || bare === "open_water") return dim !== "the_nether";
  return EXACT_RESOURCE_BLOCKS.has(bare) || bare.endsWith("_ore") ||
    bare.endsWith("_stairs") || bare.endsWith("_fence_gate") || bare.endsWith("_wool") ||
    isBulkResourceBlock(bare) || RESOURCE_DEPOSIT_BLOCKS.has(bare);
}

export function resourceMergeRadius(rawName: string): ResourceMergeRadius {
  const name = rawName.toLowerCase().replace(/^minecraft:/, "");
  if (EXACT_RESOURCE_BLOCKS.has(name)) return 0;
  return isBulkResourceBlock(name) || name === "lava" || name === "open_water" ? 16 : 6;
}

export function isContainerAnchorBlock(name: string): boolean {
  return CONTAINER_BLOCKS.has(name) || name.endsWith("shulker_box");
}

export function isPlaceFixtureBlock(name: string): boolean {
  return name.endsWith("_bed") || name === "respawn_anchor";
}

/**
 * Persistent friendly animals and village utility mobs tracked by permanent
 * Minecraft entity UUID in spatial memory (last-seen coordinates refreshed on
 * observation and removed once confirmed absent in clear line of sight).
 */
export const TRACKED_MOB_SPECIES: ReadonlySet<string> = new Set([
  "sheep",
  "cow",
  "mooshroom",
  "pig",
  "chicken",
  "rabbit",
  "horse",
  "donkey",
  "mule",
  "llama",
  "trader_llama",
  "wolf",
  "cat",
  "fox",
  "goat",
  "bee",
  "turtle",
  "panda",
  "camel",
  "sniffer",
  "frog",
  "axolotl",
  "strider",
  "villager",
  "iron_golem",
]);

export function isTrackedMobSpecies(rawName: string): boolean {
  const bare = rawName.trim().toLowerCase().replace(/^minecraft:/, "");
  return TRACKED_MOB_SPECIES.has(bare);
}

export function hasExplicitTrackedMobToken(tokens: readonly string[]): boolean {
  return tokens.some((token) => isTrackedMobSpecies(token));
}

const MOB_OVERVIEW_WORDS = /\b(?:animals?|livestock|fauna|passive(?:\s+mobs?)?|mobs?|village\s+mobs?)\b/i;
const MOB_OVERVIEW_CJK = /动物|家畜|牲畜|被动生物|友好生物|村庄生物/u;

export function matchesSpatialMobOverviewQuery(rawQuery: string): boolean {
  return MOB_OVERVIEW_WORDS.test(rawQuery) || MOB_OVERVIEW_CJK.test(rawQuery);
}

const CROPS = ["wheat", "carrots", "potatoes", "beetroots", "melon", "pumpkin", "hay_block", "sugar_cane"];
const FORTRESS_CJK = /(?<!末地)要塞|堡垒/u;
const FORTRESS_WORD = /\bfortress\b/i;
const NETHER_BRICKS_CJK = /(?:下界砖|地狱砖)/u;
const FORTRESS = [
  ...NETHER_BRICK_MASONRY, "nether_brick_stairs", "spawner", "nether_wart",
  "chest", "container", "waypoint", "place",
];
const STRONGHOLD = ["end_portal_frame", "end_portal", "bookshelf", "spawner"];
const ENGLISH_ALIASES: ReadonlyMap<string, readonly string[]> = new Map([
  ["ores", ["ore"]],
  ["logs", ["log"]],
  ["wood", ["log"]],
  ["woods", ["log"]],
  ["netherite", ["ancient_debris", "netherite_block"]],
  ["debris", ["ancient_debris"]],
  ["reeds", ["sugar_cane"]],
  ["web", ["cobweb"]],
  ["webs", ["cobweb"]],
  ["cobwebs", ["cobweb"]],
  ["book", ["bookshelf", "chiseled_bookshelf"]],
  ["books", ["bookshelf", "chiseled_bookshelf"]],
  ["bookshelves", ["bookshelf", "chiseled_bookshelf"]],
  ["rails", ["rail"]],
  ["mushrooms", ["mushroom"]],
  ["fungi", ["fungus"]],
  ["beehives", ["bee_nest", "beehive"]],
  ["hive", ["bee_nest", "beehive"]],
  ["hives", ["bee_nest", "beehive"]],
  ["honeycomb", ["bee_nest", "beehive"]],
  ["berries", ["sweet_berry_bush", "cave_vines"]],
  ["glow_berries", ["cave_vines"]],
  ["crops", CROPS],
  ["fortress", FORTRESS],
  ["stronghold", STRONGHOLD],
  ["strongholds", STRONGHOLD],
  ["cows", ["cow", "mooshroom"]],
  ["pigs", ["pig"]],
  ["chickens", ["chicken"]],
  ["rabbits", ["rabbit"]],
  ["horses", ["horse"]],
  ["donkeys", ["donkey"]],
  ["mules", ["mule"]],
  ["llamas", ["llama", "trader_llama"]],
  ["wolves", ["wolf"]],
  ["cats", ["cat"]],
  ["foxes", ["fox"]],
  ["goats", ["goat"]],
  ["bees", ["bee"]],
  ["turtles", ["turtle"]],
  ["pandas", ["panda"]],
  ["camels", ["camel"]],
  ["frogs", ["frog"]],
  ["axolotls", ["axolotl"]],
  ["striders", ["strider"]],
  ["villagers", ["villager"]],
  ["golem", ["iron_golem"]],
  ["golems", ["iron_golem"]],
  ["iron_golems", ["iron_golem"]],
  ["water", ["open_water"]],
  ["pond", ["open_water"]],
  ["ponds", ["open_water"]],
  ["river", ["open_water"]],
  ["rivers", ["open_water"]],
  ["ocean", ["open_water"]],
  ["oceans", ["open_water"]],
  ["sea", ["open_water"]],
  ["swamp", ["open_water"]],
]);

const CJK_ALIASES: readonly (readonly [RegExp, readonly string[]])[] = [
  [/铁矿/u, ["iron_ore"]],
  [/煤矿/u, ["coal_ore"]],
  [/铜矿/u, ["copper_ore"]],
  [/金矿/u, ["gold_ore"]],
  [/钻石/u, ["diamond_ore", "diamond_block"]],
  [/青金石/u, ["lapis_ore", "lapis_block"]],
  [/红石/u, ["redstone_ore", "redstone_block"]],
  [/绿宝石/u, ["emerald_ore", "emerald_block"]],
  [/石英/u, ["nether_quartz_ore"]],
  [/下界合金/u, ["ancient_debris", "netherite_block"]],
  [/远古残骸/u, ["ancient_debris"]],
  [/哭泣的黑曜石/u, ["crying_obsidian"]],
  [/黑曜石/u, ["obsidian"]],
  [/金块/u, ["gold_block"]],
  [/铁块/u, ["iron_block"]],
  [/煤炭块/u, ["coal_block"]],
  [/粗铁块/u, ["raw_iron_block"]],
  [/粗金块/u, ["raw_gold_block"]],
  [/粗铜块/u, ["raw_copper_block"]],
  [/骨块/u, ["bone_block"]],
  [/矿石|矿脉|矿点/u, ["ore"]],
  [/原木|木头|树木/u, ["log"]],
  [/橡木/u, ["oak_log"]],
  [/桦木|白桦/u, ["birch_log"]],
  [/云杉/u, ["spruce_log"]],
  [/丛林木/u, ["jungle_log"]],
  [/金合欢/u, ["acacia_log"]],
  [/深色橡木/u, ["dark_oak_log"]],
  [/樱花木/u, ["cherry_log"]],
  [/红树/u, ["mangrove_log"]],
  [/绯红菌柄/u, ["crimson_stem"]],
  [/诡异菌柄/u, ["warped_stem"]],
  [/甘蔗/u, ["sugar_cane"]],
  [/竹子/u, ["bamboo"]],
  [/仙人掌/u, ["cactus"]],
  [/干海带块/u, ["dried_kelp_block"]],
  [/(?<!干)海带(?!块)/u, ["kelp"]],
  [/甜浆果/u, ["sweet_berry_bush"]],
  [/发光浆果|洞穴藤蔓/u, ["cave_vines"]],
  [/蛛网|蜘蛛网/u, ["cobweb"]],
  [/书架|雕纹书架|图书/u, ["bookshelf", "chiseled_bookshelf"]],
  [/羊毛/u, ["_wool"]],
  [/动力铁轨|充能铁轨/u, ["powered_rail"]],
  [/探测铁轨/u, ["detector_rail"]],
  [/激活铁轨/u, ["activator_rail"]],
  [/(?<!动力|充能|探测|激活)铁轨|轨道/u, ["rail"]],
  [/火药桶|炸药/u, ["tnt"]],
  [/棕蘑菇|褐蘑菇/u, ["brown_mushroom", "brown_mushroom_block"]],
  [/红蘑菇/u, ["red_mushroom", "red_mushroom_block"]],
  [/(?<!棕|褐|红)蘑菇/u, ["mushroom"]],
  [/诡异菌(?!柄)/u, ["warped_fungus"]],
  [/绯红菌(?!柄)/u, ["crimson_fungus"]],
  [/蜂巢|蜂箱|蜜脾|蜂蜜(?!块)/u, ["bee_nest", "beehive"]],
  [/蜂蜜块/u, ["honey_block"]],
  [/黏液块|史莱姆块/u, ["slime_block"]],
  [/细雪/u, ["powder_snow"]],
  [/蓝冰/u, ["blue_ice"]],
  [/浮冰/u, ["packed_ice"]],
  [/末地门|传送门框架/u, ["end_portal_frame", "end_portal"]],
  [/折跃门|跃迁门|gateway/iu, ["end_gateway"]],
  [/小麦/u, ["wheat"]],
  [/胡萝卜/u, ["carrots"]],
  [/马铃薯|土豆/u, ["potatoes"]],
  [/甜菜/u, ["beetroots"]],
  [/西瓜/u, ["melon"]],
  [/南瓜/u, ["pumpkin"]],
  [/干草/u, ["hay_block"]],
  [/可可/u, ["cocoa"]],
  [/紫颂/u, ["chorus_plant", "chorus_flower"]],
  [/下界疣|地狱疣/u, ["nether_wart"]],
  [/农作物|庄稼|农田/u, CROPS],
  [/黏土|粘土/u, ["clay"]],
  [/灵魂沙/u, ["soul_sand"]],
  [/灵魂土/u, ["soul_soil"]],
  [/萤石/u, ["glowstone"]],
  [/菌光体/u, ["shroomlight"]],
  [/岩浆块/u, ["magma_block"]],
  [/熔岩|岩浆(?!块)/u, ["lava"]],
  [/(?<!岩浆|熔岩)湖|水面|水域|河(?:流|岸|边)?|池塘|水塘|大水|海洋/u, ["open_water"]],
  [/(?<!岩浆|熔岩|药|泥|墨|滴)水(?!晶|桶|果|肺)/u, ["open_water"]],
  [/镶金黑石/u, ["gilded_blackstone"]],
  [NETHER_BRICKS_CJK, ["nether_bricks"]],
  [FORTRESS_CJK, FORTRESS],
  [/末地要塞/u, STRONGHOLD],
  [/刷怪笼/u, ["spawner"]],
  [/紫水晶/u, ["amethyst_cluster", "budding_amethyst"]],
  [/滴水石|钟乳石/u, ["pointed_dripstone", "dripstone_block"]],
  [/海绵/u, ["sponge", "wet_sponge"]],
  [/苔藓/u, ["moss_block"]],
  [/海晶/u, ["prismarine", "prismarine_bricks", "dark_prismarine", "sea_lantern"]],
  [/传送门|下界门|地狱门/u, ["nether_portal", "end_portal", "end_gateway", "portal"]],
  [/工作台/u, ["crafting_table"]],
  [/高炉/u, ["blast_furnace"]],
  [/烟熏炉/u, ["smoker"]],
  [/熔炉/u, ["furnace"]],
  [/铁砧/u, ["anvil"]],
  [/附魔台/u, ["enchanting_table"]],
  [/酿造台/u, ["brewing_stand"]],
  [/锻造台/u, ["smithing_table"]],
  [/切石机/u, ["stonecutter"]],
  [/砂轮/u, ["grindstone"]],
  [/织布机/u, ["loom"]],
  [/制图台/u, ["cartography_table"]],
  [/讲台/u, ["lectern"]],
  [/堆肥桶/u, ["composter"]],
  [/制箭台/u, ["fletching_table"]],
  [/钟(?!乳石)/u, ["bell"]],
  [/信标/u, ["beacon"]],
  [/磁石/u, ["lodestone"]],
  [/末影箱/u, ["ender_chest"]],
  [/潜影盒/u, ["shulker_box"]],
  [/木桶/u, ["barrel"]],
  [/漏斗/u, ["hopper"]],
  [/箱子|储物箱/u, ["chest", "trapped_chest", "barrel", "shulker_box", "ender_chest"]],
  [/重生锚/u, ["respawn_anchor"]],
  [/容器|仓储|仓库/u, ["container"]],
  [/站点|设施|工坊/u, ["station"]],
  [/绵羊|(?<!山|羊驼)羊(?!毛|驼)/u, ["sheep"]],
  [/山羊/u, ["goat"]],
  [/羊驼/u, ["llama", "trader_llama"]],
  [/哞菇/u, ["mooshroom"]],
  [/奶牛|(?<!蜗)牛/u, ["cow", "mooshroom"]],
  [/猪(?!灵)/u, ["pig"]],
  [/鸡(?!蛋)/u, ["chicken"]],
  [/兔子|兔/u, ["rabbit"]],
  [/(?<!海|河)马(?!铃薯)/u, ["horse"]],
  [/毛驴|驴/u, ["donkey"]],
  [/骡子|骡/u, ["mule"]],
  [/狼/u, ["wolf"]],
  [/(?<!熊)猫/u, ["cat"]],
  [/狐狸/u, ["fox"]],
  [/蜜蜂/u, ["bee"]],
  [/海龟/u, ["turtle"]],
  [/熊猫/u, ["panda"]],
  [/骆驼/u, ["camel"]],
  [/青蛙/u, ["frog"]],
  [/美西螈/u, ["axolotl"]],
  [/炽足兽/u, ["strider"]],
  [/村民/u, ["villager"]],
  [/铁傀儡/u, ["iron_golem"]],
];

const BOOLEAN_QUERY_CONNECTORS = new Set(["or", "and", "not"]);
const QUERY_NOISE_TOKENS = new Set([
  "nearest", "nearby", "closest", "near", "around", "at", "between", "overworld",
  "location", "position", "anchor", "anchors", "vein", "veins",
  "patch", "patches", "cluster", "clusters", "ores", "logs", "wood", "woods", "tree", "trees",
  "pool", "pools", "lake", "lakes",
  "or", "and", "not",
]);
const BROAD_MODIFIER_TOKENS = new Set([
  "ore", "log", "block", "blocks", "deepslate", "nether", "raw", "stripped", "resource", "resources",
  "container", "containers", "station", "stations", "place", "places", "observed", "self_placed", "self", "placed",
]);
const ORE_STEMS = new Set(["iron", "coal", "copper", "gold", "diamond", "emerald", "lapis", "redstone"]);
const LOG_SPECIES = new Set(["oak", "birch", "spruce", "jungle", "acacia", "cherry", "mangrove"]);
const BLOCK_STEMS = new Set([
  "iron", "coal", "gold", "diamond", "emerald", "lapis", "redstone", "bone", "hay", "moss", "magma", "netherite",
  "slime", "honey",
]);

const SHAFT_ANCHOR_WORDS = /^(?:shaft|entry|mouth|collar|deepest|mine|mining|tunnel|corridor|stairs|staircase|waypoint|underground|place)$/;
const SHAFT_ANCHOR_CJK = /矿道|竖井|井口|入口|矿井|下矿|最深|深层|走廊|阶梯|通道/u;
const TOPOLOGY_WORDS = /\b(?:bridges?|tunnels?|corridors?|passages?|halls?|hallways?|roads?|paths?|routes?|junctions?|crossings?|intersections?|forks?|safe|entry|entries|entrances?|breach(?:es)?|doors?|doorways?|gates?|stairs?|staircases?|decks?|floors?|levels?|platforms?|relays?|approach(?:es)?|waypoints?|landmarks?|shafts?)\b/i;
const TOPOLOGY_CJK = /桥|隧道|走廊|通道|砖廊|大厅|岔路|岔口|路口|交叉口|路|安全|入口|门洞|楼梯|阶梯|平台|楼层|上层|下层|层|中继|落脚|锚点|竖井/u;
const STAIR_LANDMARK_WORDS = /\b(?:stairs?|staircases?|corridors?|halls?|hallways?)\b/i;
const STAIR_LANDMARK_CJK = /楼梯|阶梯|走廊|砖廊|大厅/u;
const GATE_LANDMARK_TERMS = /\b(?:doors?|doorways?|gates?)\b|门洞/u;
// Strip 3D coordinate triples and axis slice/range bounds while ignoring decimals, 4-tuples, and attached identifiers.
const SPATIAL_COORDINATE_TRIPLE_CLAUSE = new RegExp(
  `(?:(?<![\\w-])(?:near|around|at)\\s+)?(?:` +
    `\\(\\s*-?\\d+\\s*,\\s*-?\\d+\\s*,\\s*-?\\d+\\s*\\)|` +
    `(?<![\\w.,=:~+-]|,\\s*)-?\\d+\\s*,\\s*-?\\d+\\s*,\\s*-?\\d+(?![\\w.,=:~+-]|\\s*,)|` +
    `(?<![\\w.=:~+-])(?<!\\b(?:[xyz]|elevation|slice)\\s*[:=]?\\s+)(?<!\\d\\s*(?:\\.\\.|~|-\\s)\\s*)-?\\d+\\s+-?\\d+\\s+-?\\d+(?![\\w.=:~+-]|\\s*(?:\\.\\.|~|-\\s)\\s*-?\\d)` +
  `)`,
  "gi",
);
const SPATIAL_AXIS_RANGE_CLAUSE =
  /(?:(?<![\w-])(?:near|around|at|between)\s+)?\b(?:[xyz]|elevation(?:\s+slice)?|slice)\s*[:=]?\s*-?\d+(?:\s*(?:\.\.|[-~]|\bto\b|\band\b)\s*-?\d+)?(?![\w.,~+-]|\s*(?:\.\.|[-~]))/gi;
const STRUCTURAL_BULK_NAMES = new RegExp(
  `(?<![a-z0-9_])(?:${[...STRUCTURAL_BULK_RESOURCE_BLOCKS]
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replaceAll("_", "[_\\s]+")).join("|")})(?![a-z0-9_])`,
  "g",
);

export function stripSpatialCoordinateClauses(rawQuery: string): string {
  return rawQuery
    .replace(SPATIAL_COORDINATE_TRIPLE_CLAUSE, " ")
    .replace(SPATIAL_AXIS_RANGE_CLAUSE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(text: string): string[] {
  return text.split(/[^\p{L}\p{N}_]+/u).filter((token) => token.length >= 2);
}

export function isExplicitStructuralBulkQuery(rawQuery: string | undefined, blockName: string): boolean {
  if (rawQuery === undefined || !STRUCTURAL_BULK_RESOURCE_BLOCKS.has(blockName)) return false;
  const text = rawQuery.toLowerCase();
  return [...text.matchAll(STRUCTURAL_BULK_NAMES)].some(([name]) => name.replace(/[_\s]+/g, "_") === blockName) ||
    (blockName === "nether_bricks" && NETHER_BRICKS_CJK.test(text)) ||
    (blockName === "purpur_block" && /\bpurpur\b/.test(text));
}

export function matchesSpatialTopologyOrWaypointQuery(rawQuery: string): boolean {
  return TOPOLOGY_WORDS.test(rawQuery) || TOPOLOGY_CJK.test(rawQuery);
}

export function matchesSpatialStairLandmarkQuery(rawQuery: string): boolean {
  return STAIR_LANDMARK_WORDS.test(rawQuery) || STAIR_LANDMARK_CJK.test(rawQuery) ||
    matchesSpatialFortressQuery(rawQuery);
}

export function matchesSpatialFortressQuery(rawQuery: string): boolean {
  return FORTRESS_WORD.test(rawQuery) || FORTRESS_CJK.test(rawQuery);
}

export function expandSpatialAnchorTokens(rawQuery: string | undefined): readonly string[] {
  if (rawQuery === undefined) return [];
  const text = stripSpatialCoordinateClauses(rawQuery.toLowerCase());
  if (text.length === 0) return [];
  const rawTokens = tokenize(
    text.replace(STRUCTURAL_BULK_NAMES, (name) => name.replace(/[_\s]+/g, "_"))
  ).filter((token) => !BOOLEAN_QUERY_CONNECTORS.has(token));
  const ore = rawTokens.some((token) => /^(ore|ores|vein|veins)$/.test(token)) || /矿/u.test(text);
  const wood = rawTokens.some((token) => /^(log|logs|wood|woods|tree|trees)$/.test(token)) || /原木|木头|树木/u.test(text);
  const darkOak = wood && rawTokens.includes("dark") && rawTokens.includes("oak");
  const block = !ore && (rawTokens.includes("block") || rawTokens.includes("blocks"));
  const driedKelp = block && rawTokens.includes("dried") && rawTokens.includes("kelp");
  const hasLava = rawTokens.includes("lava") || /熔岩|岩浆(?!块)/u.test(text);
  const hasStandaloneWaterBodyWord =
    !hasLava && rawTokens.some((token) => /^(?:lake|lakes|pool|pools)$/.test(token));
  const expanded = [...new Set([
    ...rawTokens.flatMap((token) => {
      if (ore && ORE_STEMS.has(token)) return [`${token}_ore`];
      if (ore && token === "quartz") return ["nether_quartz_ore"];
      if (darkOak && (token === "dark" || token === "oak")) return ["dark_oak_log"];
      if (driedKelp && (token === "dried" || token === "kelp")) return ["dried_kelp_block"];
      if (wood && LOG_SPECIES.has(token)) return [`${token}_log`];
      if (block && BLOCK_STEMS.has(token)) return [`${token}_block`];
      return [token, ...(ENGLISH_ALIASES.get(token) ?? [])];
    }),
    ...(hasStandaloneWaterBodyWord ? ["open_water"] : []),
    ...CJK_ALIASES.flatMap(([pattern, aliases]) => pattern.test(text) ? aliases : []),
    ...(GATE_LANDMARK_TERMS.test(text) ? ["fence_gate"] : []),
    ...(text.replace(/矿床|河床|岩床|海床|机床|苗床/gu, "").includes("床") ? ["bed"] : []),
    ...(/(?:^|[^a-z0-9_])(?:end_?crystal|ender_crystal|crystal)(?![a-z0-9_])/i.test(text) ||
        /末地水晶|水晶/u.test(text)
      ? ["end_crystal"] : []),
  ])];
  const meaningful = expanded.filter((token) => !QUERY_NOISE_TOKENS.has(token));
  if (meaningful.length === 0) return expanded;
  const hasSpecificTarget = meaningful.some((token) => /[a-z0-9]/i.test(token) && !BROAD_MODIFIER_TOKENS.has(token));
  const fortress = matchesSpatialFortressQuery(text);
  return hasSpecificTarget
    ? meaningful.filter((token) => !BROAD_MODIFIER_TOKENS.has(token) ||
        (fortress && (token === "container" || token === "place")))
    : meaningful;
}

export function findUnmatchedExplicitQueryTargets(
  rawQuery: string,
  anchors: readonly { readonly label: string; readonly note?: string }[],
  labelCounts: readonly { readonly label: string; readonly count: number }[] = [],
): readonly string[] {
  const text = stripSpatialCoordinateClauses(rawQuery.toLowerCase());
  const rawTokens = tokenize(
    text.replace(STRUCTURAL_BULK_NAMES, (name) => name.replace(/[_\s]+/g, "_"))
  ).filter((token) => !BOOLEAN_QUERY_CONNECTORS.has(token));
  const explicitTargets = new Set<string>();
  for (const token of rawTokens) {
    if (
      token === "lava" ||
      token === "water" ||
      token === "open_water" ||
      EXACT_RESOURCE_BLOCKS.has(token) ||
      STATION_BLOCKS.has(token) ||
      CONTAINER_BLOCKS.has(token) ||
      TRACKED_MOB_SPECIES.has(token)
    ) {
      explicitTargets.add(token);
    }
  }
  for (const [pattern, aliases] of CJK_ALIASES) {
    // A structure name can match any of its block observations.
    if (aliases === FORTRESS || aliases === STRONGHOLD || !pattern.test(text)) continue;
    for (const alias of aliases) {
      if (
        alias === "lava" ||
        alias === "open_water" ||
        EXACT_RESOURCE_BLOCKS.has(alias) ||
        STATION_BLOCKS.has(alias) ||
        CONTAINER_BLOCKS.has(alias) ||
        TRACKED_MOB_SPECIES.has(alias)
      ) {
        explicitTargets.add(alias);
      }
    }
  }
  if (explicitTargets.size === 0) return [];
  const presentLabels = new Set<string>(labelCounts.filter((entry) => entry.count > 0).map((entry) => entry.label.toLowerCase()));
  const haystacks = anchors.map((anchor) => `${anchor.label} ${anchor.note ?? ""}`.toLowerCase());
  const unmatched: string[] = [];
  for (const target of explicitTargets) {
    if (presentLabels.has(target)) continue;
    if (haystacks.some((haystack) => haystack.includes(target))) continue;
    unmatched.push(target);
    if (unmatched.length >= 3) break;
  }
  return unmatched;
}

const COMPASS_DIRECTIONS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;

export function formatRelativeBlockOffset(dx: number, dz: number, dy: number): string {
  const bearing = Math.hypot(dx, dz) < 0.5
    ? ""
    : COMPASS_DIRECTIONS[Math.round((Math.atan2(dx, -dz) * 4) / Math.PI + 8) % 8]!;
  const elevation = dy === 0 ? "" : `${dy > 0 ? "+" : ""}${dy}y`;
  return [bearing, elevation].filter(Boolean).join(" ");
}

export function matchesSpatialShaftQuery(rawQuery: string): boolean {
  // Block aliases such as nether_brick_stairs should only match blocks.
  return tokenize(rawQuery.toLowerCase()).some((token) =>
    token.split("_").some((word) => SHAFT_ANCHOR_WORDS.test(word)) || SHAFT_ANCHOR_CJK.test(token)
  );
}
