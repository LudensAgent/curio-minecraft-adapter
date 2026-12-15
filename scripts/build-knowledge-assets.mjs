#!/usr/bin/env node
/**
 * Normalizes the fixed MinecraftLLM knowledge documents into package assets
 * and writes the matching manifest declarations and integrity digests.
 *
 * Source: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f
 *         knowledge/minecraft-java-1.20.1/*.md
 *
 * The source frontmatter is metadata for the old local library, not L5
 * content. This script keeps the mechanism text, adds explicit applicability
 * and search terms, and records the source pages/revision in a Sources
 * section. Two hand-authored fact tables (food values and smelting/fuel
 * values) live beside the generated documents and are declared here.
 *
 * Usage:
 *   node scripts/build-knowledge-assets.mjs [--source <MinecraftLLM>] [--check]
 *
 * `--check` writes nothing and exits non-zero when the generated files or the
 * manifest differ from the committed ones.
 */

import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { digestFile, replaceIntegrityOwnedBy } from "./lib/package-integrity.mjs";

const SOURCE_REVISION = "1d5ded5464d6713103a57a053972053d6c58576f";
const GAME_VERSION = "1.20.1";
const PACKAGE_ID = "ludens.minecraft.java";
const DOMAIN_ID = "minecraft-java-1.20.1";
const ASSET_ROOT = "assets";
const ASSET_DIRECTORY = "assets/knowledge/minecraft-java-1.20.1";
/** Manifest paths are relative to the declaration package root (`assets/`). */
const manifestPathFor = (file) =>
  `${ASSET_DIRECTORY.slice(ASSET_ROOT.length + 1)}/${file}`;

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceArg = process.argv.indexOf("--source");
const sourceRoot = resolve(
  sourceArg === -1 ? "E:/Repos/MinecraftLLM" : process.argv[sourceArg + 1]
);
const checkOnly = process.argv.includes("--check");
const sourceDirectory = join(sourceRoot, "knowledge", "minecraft-java-1.20.1");
const outputDirectory = join(repoRoot, ASSET_DIRECTORY);

function readFrontmatter(text, file) {
  const match = text.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (match === null) throw new Error(`${file}: missing frontmatter`);
  const metadata = {};
  for (const line of match[1].split("\n")) {
    if (line.trim().length === 0) continue;
    const colon = line.indexOf(":");
    if (colon < 1) throw new Error(`${file}: frontmatter is not key: JSON`);
    const key = line.slice(0, colon).trim();
    metadata[key] = JSON.parse(line.slice(colon + 1));
  }
  return { metadata, body: match[2] };
}

function requireString(value, label, file) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${file}: ${label} must be a non-empty string`);
  }
  return value;
}

function requireStringArray(value, label, file) {
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== "string" || item.trim().length === 0)) {
    throw new Error(`${file}: ${label} must be a non-empty string array`);
  }
  return value;
}

const ELYTRA_LIMITATION = [
  "滑翔巡航速度接近 30 格/秒，接近或超过区块加载速度；前方尚未加载的地形无法在到达前确认。",
  "这是观察与加载条件的限制，不代表前方地形为空、不可通行或不存在危险。",
].join("");

/** The old document mixed this program limitation with a flight tactic. */
function normalizeElytra(body) {
  const lines = body.split("\n");
  const start = lines.findIndex((line) => line.startsWith("## chunk-and-perception"));
  if (start === -1) throw new Error("elytra-flight: chunk-and-perception section missing");
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith("## ")) {
      end = index;
      break;
    }
  }
  return [
    ...lines.slice(0, start),
    lines[start],
    "",
    ELYTRA_LIMITATION,
    "",
    ...lines.slice(end),
  ].join("\n");
}

function overlaySection(body, heading, render) {
  const lines = body.split("\n");
  const start = lines.indexOf(heading);
  if (start === -1) throw new Error(`Expected source heading: ${heading}`);
  const next = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  const end = next === -1 ? lines.length : next;
  return [
    ...lines.slice(0, start + 1),
    "",
    render(lines.slice(start + 1, end).join("\n").trim()),
    "",
    ...lines.slice(end),
  ].join("\n").trimEnd();
}

const LEAF_DROPS = `树叶自然凋落、被徒手破坏或被既非剪刀也无精准采集附魔的物品破坏时，掉落按各自概率判定。会掉落对应树苗的树叶基础概率通常为 5%，丛林树叶（\`jungle_leaves\`）为 2.5%。杜鹃树叶和盛开的杜鹃树叶则有机会掉落对应的 \`azalea\` 和 \`flowering_azalea\`。木棍（\`stick\`）的基础掉落概率为 2%，触发时掉落 1–2 根。橡树树叶（\`oak_leaves\`）和深色橡树树叶（\`dark_oak_leaves\`）还可能掉落 \`apple\`（苹果），基础概率为 0.5%（1/200）。时运提高这些概率。剪刀（\`shears\`）或带精准采集附魔的工具破坏 \`*_leaves\` 时，只掉落树叶方块本身，不掉落树苗、木棍或苹果。

树苗方块被破坏时掉落自身。掉落的树苗是可拾取的物品实体。[树叶](https://minecraft.wiki/w/Leaves)、[树苗](https://minecraft.wiki/w/Sapling)。`;

const FARMLAND_PLANTING = `这些作物需要耕地，小麦用小麦种子种植，甜菜用甜菜种子；胡萝卜与马铃薯直接以自身种植。收获的小麦不能当种子种回去，烤马铃薯与毒马铃薯也不能代替普通马铃薯种植。锄头对泥土、草方块、土径右键可把它们直接变成耕地；目标格上方必须是空气，上方有草、蕨、雪等时不生效。粗泥和缠根泥土被锄头右键后先变成泥土，再一次右键才成为耕地。种子只能点在耕地上，且种下的位置（耕地上方一格）必须是空气；对泥土、草方块或已有作物的耕地点种子不生效。

耕地同层或高一层的水，只要在水平两个坐标轴上与耕地各相距至多四格，就能湿润耕地；耕地淋到雨也会湿润。如果范围内的水源被空桶取走或被实心方块替代，且范围内已没有任何水（包括流水），耕地也未淋到雨，湿度会在随机刻逐步降至 \`moisture=0\`。干燥会降低作物的自然生长速度；没有种作物的干燥耕地可在之后的随机刻变回泥土。湿润影响生长条件，不等于作物已经成熟。[耕地](https://minecraft.wiki/w/Farmland)、[作物材料](https://minecraft.wiki/w/Tutorial%3ACrop_farming)。`;

const WATER_SOURCE_AND_FLOW = `独立水方块 water 的方块状态 level=0 表示水源；level 1–7 表示不同高度的水平流水，level 8–15 表示下落流水。下落流水也不是水源，空桶无法从流水方块装水。水在平坦的同一高度上最多向源外延伸 7 格，并受地形阻挡，不会无限填满所有相邻空间；移除水源后，残留流水需要一段时间才会退去。

当 waterSourceConversion 为 true（Java 1.20.1 默认值），流水格在同一高度的四个相邻格中至少有两个水源，且正下方为实心方块或水源时，可以形成新的水源。关闭该规则不阻止已有水向空格流入。

空桶取走孤立的单格水源后，原格立即变为空气，且不会自动再生为水源。原先仅由该水源供给的下游流水会陆续退去。一格宽的水渠中，取水格在同一高度邻接的剩余水源少于两个时，同样无法自动恢复为水源；若仍有邻近的水流入，原格可以变为流水。

在 2×2 或更大的连片水体中（如河流、池塘、湖泊或 2×2 水池），若取水格仍水平邻接至少两个水源，且正下方为实心方块或水源，新水源会自动生成，水体的水源数量随之恢复。

来源：[水](https://minecraft.wiki/w/Water)、[流体](https://minecraft.wiki/w/Fluid)、[22w44a 游戏规则](https://feedback.minecraft.net/hc/en-us/articles/10330191964941-Minecraft-Java-Edition-Snapshot-22w44a)。`;

const PIGLIN_BARTER_ALIASES = [
  "barter", "gold_ingot", "piglin_brute", "zombified_piglin", "幼年猪灵", "baby piglin",
];
const PIGLIN_BARTER_SOURCE = "- Mojang Java 1.20.1 server: `Piglin`, `PiglinAi` and `gameplay/piglin_bartering` — https://piston-data.mojang.com/v1/objects/84194a2f286ef7c14ed7ce0090dba59902951553/server.jar";

const PIGLIN_BARTERING = `Java 1.20.1 的猪灵（\`piglin\`）以物易物（猪灵交换，\`barter\` / \`bartering\`）没有交易窗口或商品列表，不开启 \`minecraft:merchant\` 界面。空手交互不开窗口，也不触发交换。成年猪灵接受右键交付时会消耗 1 个 \`gold_ingot\` 放入副手。可拾取时，捡起地面掉落的 \`gold_ingot\` 也会触发交换。手持 \`gold_ingot\` 不会引猪灵跟随，地面可拾取的金制品掉落物会吸引它靠近。金粒（\`gold_nugget\`）、金矿石等都不触发交换。幼年猪灵（\`baby\` \`piglin\`）不接受右键交付的 \`gold_ingot\`，金锭不消耗。捡起地面金锭后会检视并保留，不返还物品。\`piglin_brute\` 和 \`zombified_piglin\` 均不交换。

成年猪灵正在检视物品，或受玩家攻击后处于约 400 游戏刻的冷却时，会拒绝右键交付。副手已有喜爱的物品，或冷却期内仍有攻击目标时，不捡地上的金锭。激怒或逃离 \`zombified_piglin\`、\`zoglin\`、灵魂火时，右键交付仍按检视与冷却条件判定。成年猪灵把金锭放在副手检视约 6 秒（120 游戏刻），随后从战利品表随机抽取一项，以掉落物实体（\`item\`）掷出，不直接存入玩家背包。固定次数内不保证出现 \`ender_pearl\`，其他产物也消耗金锭。至少穿一件金甲能避免普通猪灵因未穿金甲而主动攻击。攻击猪灵、打开受其看守的容器或破坏金相关方块仍可激怒它们，金甲不使猪灵蛮兵保持中立。[交换机制](https://minecraft.wiki/w/Barter)、[普通猪灵](https://minecraft.wiki/w/Piglin)、[蛮兵与金甲例外](https://minecraft.wiki/w/Tutorial%3ALooting_a_bastion_remnant)。`;

const PIGLIN_OTHER = `Java 1.20.1 中，自然生成的猪灵（\`piglin\`）约 20% 为幼年（\`baby\`），性情被动且不会长大。以物易物（\`barter\` / \`bartering\`）不开启交易窗口。手持 \`gold_ingot\` 不会引猪灵跟随，地面可拾取的金制品掉落物会吸引它靠近。幼年猪灵不接受右键交付的 \`gold_ingot\`，金锭不消耗。捡起地面的金锭后会检视并保留，不返还物品。成年猪灵用副手检视收到的 \`gold_ingot\` 约 6 秒（120 游戏刻），随后从战利品表随机抽取一项，以掉落物实体（\`item\`）掷出。检视中或受玩家攻击后的冷却期内会拒绝右键交付。副手持有喜爱的物品或冷却期内仍有攻击目标时，不捡地上的金锭。激怒或逃离 \`zombified_piglin\`、\`zoglin\`、灵魂火时，右键交付仍按检视与冷却条件判定。检视中被玩家击伤但存活时，成年猪灵会没收金锭并中断交换，之后死亡也不会掉落这枚金锭。一击致死时，仍在副手的金锭会掉落。`;

const GRASS_SEED_DROPS = `## seeds | 小麦种子的草丛掉落与剪刀规则

在 Java 1.20.1 中，矮草（\`grass\`）是可长在泥土或草方块（\`grass_block\`）上的独立植物方块。徒手或用剪刀以外的物品破坏 \`grass\`、\`tall_grass\`、\`fern\` 或 \`large_fern\` 时，有 12.5%（1/8）的基础概率掉落 \`wheat_seeds\`（小麦种子），基础数量为 1 个。高草和大型蕨的掉落判定要求另一半仍存在。时运只提高 \`grass\` 和 \`fern\` 触发掉落时的种子数量上限。剪刀（\`shears\`）破坏这四种植物时，\`grass\` 和 \`fern\` 各掉落 1 个自身物品，\`tall_grass\` 掉落 2 个 \`grass\`，\`large_fern\` 掉落 2 个 \`fern\`，均不掉落小麦种子。`;

const SHEAR_DROPS = `剪刀（\`shears\`）改变 \`*_leaves\`、\`grass\`、\`tall_grass\`、\`fern\`、\`large_fern\`、\`dead_bush\`、\`vine\`、\`seagrass\` 和 \`glow_lichen\` 的破坏掉落规则，掉落物为方块本身或对应的植物物品。其中 \`tall_grass\` 掉落 2 个 \`grass\`，\`large_fern\` 掉落 2 个 \`fern\`。剪刀的掉落规则取代徒手或普通工具下的结果，例如树苗、苹果（\`apple\`）、木棍或小麦种子（\`wheat_seeds\`）。`;

const TOOL_CLASS_SPEED_AND_DURABILITY = `原木（\`*_log\`）、菌柄（\`*_stem\`）、木板（\`*_planks\`）、工作台（\`crafting_table\`）、箱子（\`chest\`）没有最低工具采收等级要求，徒手或手持任意物品破坏均可产生常规掉落物。斧（\`*_axe\`）加速破坏这些木质方块。锹（\`*_shovel\`）加速破坏泥土（\`dirt\`）、草方块（\`grass_block\`）、沙子（\`sand\`）和沙砾（\`gravel\`）。Java 1.20.1 中，无相关附魔或状态效果、站在地面且未在水下时，对应工具的基础速度倍率为木质 \`2\`、石质 \`4\`、铁质 \`6\`、钻石 \`8\`、下界合金 \`9\`、金质 \`12\`。徒手或使用非对应类别的物品破坏上述方块时，基础速度倍率为 \`1\`。以原木（砍树）为例，硬度 \`2.0\` 的 \`oak_log\` 和 \`acacia_log\`，徒手或持镐破坏约 \`3.0\` 秒/格，石斧（\`stone_axe\`）约 \`0.75\` 秒/格，铁斧（\`iron_axe\`）约 \`0.5\` 秒/格，钻石斧（\`diamond_axe\`）约 \`0.4\` 秒/格。[斧](https://minecraft.wiki/w/Axe)、[破坏与挖掘速度](https://minecraft.wiki/w/Breaking)。

**耐久损耗**（durability）取决于方块硬度和所用物品。Java 1.20.1 生存模式中，镐（\`*_pickaxe\`）、斧（\`*_axe\`）、锹（\`*_shovel\`）或锄（\`*_hoe\`）在无耐久附魔（\`unbreaking\`）时，成功破坏硬度大于 \`0\` 的方块均消耗 \`1\` 点耐久，工具是否匹配或提供加速不影响损耗。相同条件下，剑（\`*_sword\`）或三叉戟（\`trident\`）破坏此类方块消耗 \`2\` 点耐久。徒手或手持无耐久属性的物品（如普通方块、木棍）破坏方块时没有耐久损耗。破坏硬度为 \`0\` 的方块（如 \`grass\`、\`tall_grass\`、\`torch\`、\`*_sapling\`）时，镐、斧、锹、锄、剑和三叉戟均不消耗耐久。剪刀（\`shears\`）破坏草丛等零硬度植物时仍消耗耐久。[物品耐久](https://minecraft.wiki/w/Item_durability)。`;

const ARMOR_VALUES_AND_MITIGATION = `## armor-values-and-mitigation | 护甲数值、韧性与耐久

原版 Java 1.20.1 按穿在对应栏位的部件累加护甲值（armor points）和护甲韧性（armor toughness）。表中的护甲值和基础耐久度按头盔 / 胸甲 / 护腿 / 靴子排列，括号内为四件合计。装备耐久（durability）按部件独立消耗。

铁甲使用铁锭，钻石甲使用钻石，每件所需的合成材料数量为头盔 5 / 胸甲 8 / 护腿 7 / 靴子 4，合计 24。

| 材料（物品 ID 前缀） | 护甲值（头 / 胸 / 腿 / 脚及合计） | 护甲韧性（每件 / 整套） | 击退抗性（每件 / 整套） | 基础耐久度（头 / 胸 / 腿 / 脚及合计） |
| --- | --- | --- | --- | --- |
| 皮革（\`leather_*\`） | 1 / 3 / 2 / 1（7） | 0 / 0 | 0 / 0 | 55 / 80 / 75 / 65（275） |
| 金质（\`golden_*\`） | 2 / 5 / 3 / 1（11） | 0 / 0 | 0 / 0 | 77 / 112 / 105 / 91（385） |
| 锁链（\`chainmail_*\`） | 2 / 5 / 4 / 1（12） | 0 / 0 | 0 / 0 | 165 / 240 / 225 / 195（825） |
| 铁质（铁甲，\`iron_*\`） | 2 / 6 / 5 / 2（15） | 0 / 0 | 0 / 0 | 165 / 240 / 225 / 195（825） |
| 钻石（钻石套，\`diamond_*\`） | 3 / 8 / 6 / 3（20） | 2 / 8 | 0 / 0 | 363 / 528 / 495 / 429（1815） |
| 下界合金（下界合金套，\`netherite_*\`） | 3 / 8 / 6 / 3（20） | 3 / 12 | 1 / 4 | 407 / 592 / 555 / 481（2035） |

击退抗性使用物品提示中的点数。下界合金每件的 1 点对应 0.1 属性值，四件合计 0.4，可使受该属性影响的击退强度降低 40%。

钻石甲（钻石护甲，diamond armor）的四个部件依次为 \`diamond_helmet\`、\`diamond_chestplate\`、\`diamond_leggings\` 和 \`diamond_boots\`。下界合金护甲（netherite armor）各部件的锻造台升级配方使用同部位的钻石护甲、一个下界合金升级锻造模板和一个下界合金锭。工作台没有直接合成下界合金护甲的配方。

海龟壳（\`turtle_helmet\`）占用头部栏，护甲值为 2，基础耐久度为 275。鞘翅（\`elytra\`）占用胸部栏，护甲值为 0，基础耐久度为 432。两者的护甲韧性和击退抗性均为 0。

未附魔护甲可以减免普通近战攻击、箭矢和爆炸等伤害。以下公式中的单次伤害是护甲减免前的伤害点数，2 点等于一颗心。

\`减伤比例 = min(20, max(护甲值 / 5, 护甲值 - 4 × 单次伤害 / (护甲韧性 + 8))) × 4%\`

护甲值相同时，单次伤害越高，减伤比例越低，直到达到公式下限。护甲韧性为 0 时下降最快，较高的韧性会减缓下降。以 10 点伤害为例，整套铁甲减免 40%，整套钻石甲减免 70%。护甲的剩余耐久度大于 0 时，护甲值和韧性保持不变。某件护甲的耐久降至 0 时，该件损坏，其属性加成消失。

摔落、溺水、饥饿和虚空伤害均绕过基础护甲。火焰接触与持续燃烧的伤害类型见[火焰、着火与灭火](knowledge:fire-and-burning)。摔落与附魔的减伤规则分别见[摔落伤害](knowledge:fall-damage)和[附魔、修理与附魔移除](knowledge:enchanting-and-repair)。金靴（golden boots）属于猪灵可识别的金质护甲，相关条件见[下界敌对生物](knowledge:nether-mobs)。`;

const ORE_ADDITIONS = `
## additional-ore-distributions | 其他矿物分布与深层参数

以下同样是 Java 1.20.1 的生成参数，不是当前世界实测：Java 1.20.1 主世界高度范围为 Y=-64~319（区别于 1.17 及更早版本的 Y=0~255），Y=0 以下主要为深板岩（\`deepslate\`），Y=-64 为基岩底界，Y=-60 以下基岩占比快速上升。钻石（\`diamond_ore\` / \`deepslate_diamond_ore\`）生成范围为 Y=-64~16，呈三角形分布且越深越密，峰值在 Y=-59~-53 附近的深板岩层，远高于 Y=5~16 的浅层石头带；深层洞穴熔岩含水层的液面位于 Y=-54（熔岩源填满 Y=-55 至洞底/基岩，详见[熔岩生成分布、含水层与流体机制](knowledge:lava-generation-and-mechanics)）。红石在 Y=-64~15，Y=-32 以下有一批随深度增加；青金石在 Y=-64~64，最多接近 Y=0；铜在 Y=-16~112，分布偏向 Y=48，溶洞中的矿团较大；绿宝石只在山地生物群系生成，Y=-16 以上。高度分布描述生成概率，不保证某个区块或坐标存在矿石。

来源：[Java 1.18 矿层说明](https://feedback.minecraft.net/hc/en-us/articles/4415128577293-Minecraft-Java-Edition-1-18)；旧模块 \`src/knowledge/ore-layers.ts\`（MinecraftLLM@${SOURCE_REVISION}）。

## natural-caves-and-mineshafts | 天然洞穴、含水层与废弃矿井

主世界的噪声洞穴包括形成宽阔空腔的奶酪洞穴、形成曲折通道的意大利面洞穴，以及更窄的面条洞穴。大型洞腔的墙面、地面和顶面天然露出大片石头或深板岩；深层洞穴可延伸至 Y=-59 附近的基岩层上方。含水层有独立于海平面的局部液面，可形成地下水池或淹没洞段；深处也会形成熔岩池。[Java 洞穴与含水层说明](https://feedback.minecraft.net/hc/en-us/articles/4415128577293-Minecraft-Java-Edition-1-18)。

废弃矿井是可与天然洞穴相交的隧道结构。普通矿井使用橡木木板和栅栏，恶地变种使用深色橡木；隧道中可生成铁轨、蜘蛛网、洞穴蜘蛛刷怪笼和运输矿车（带箱子的矿车）。[Mojang：废弃矿井](https://www.minecraft.net/en-us/article/mineshaft)。

煤、铜、铁、金、红石、青金石和钻石都可在各自适用的生成范围内出现在主世界洞壁上。部分煤、金和钻石矿团会按各批次设定的概率跳过与空气相邻的候选矿石方块；埋藏型青金石批次会跳过所有此类方块，另一批次仍可暴露。水不触发这项空气暴露判定。大洞腔有更多可暴露矿石的岩面，实际露出量随高度和矿物生成批次而变。远古残骸在下界生成，其两个原版批次均跳过与空气相邻的候选方块。[Java 矿层说明](https://feedback.minecraft.net/hc/en-us/articles/4415128577293-Minecraft-Java-Edition-1-18)、[Java 1.20.1 原版配置](https://github.com/misode/mcmeta/tree/1.20.1-data/data/minecraft/worldgen/configured_feature)。
`;

const FORTRESS_ADDITIONS = `
## layout | 下界要塞各组件的几何结构与高度关系

- **桥墩与支柱**：桥段和路口底部的支柱由实心下界砖（\`nether_bricks\`）构成，从桥体底部向下延伸，遇到不可替换的地形或达到生成下限时停止，可伸入熔岩海。支柱内没有通道，可通行的桥面位于桥体上方。
- **室外桥段与路口**：标准直桥全宽 5 格，中央通行面宽 3 格，两侧各有一排高出桥面 1 格的下界砖矮护墙，部分位置嵌有下界砖栅栏。普通十字路口和带拱形门洞的四向路口均与相接桥段等高。后者以四角砖柱和门洞上方的砖梁、栅栏围出四个开口，中央上方敞开。室外通道可部分埋入下界岩，也可能被下界岩或玄武岩阻隔。
- **室内走廊与窗户**：标准直廊由下界砖围合，内部宽 3 格、净高 4 格。外宽 5 格，含两层地板和一层顶板共高 7 格。两侧墙上间隔排列宽 1 格、高 2 格的下界砖栅栏（\`nether_brick_fence\`）窗格，窗格底边与地板表面之间相隔 1 格。带栅栏装饰的入口房连接室外桥段与室内走廊，楼梯组件连接不同高度的通道。
- **烈焰人刷怪笼平台**：这一室外组件接在桥段或路口出口，入口的三层砖台阶通向高出相接桥面 3 格的露天下界砖平台。两侧和后缘有下界砖栅栏护栏，台阶一端开口。平台中央固定生成一个烈焰人刷怪笼（\`spawner\`）。
- **下界疣楼梯房与熔岩井房**：下界疣楼梯房的下界砖楼梯连接高差 8 格的上下层走廊，楼梯底部两侧各有一块 2×5 格的灵魂沙种植床和其上的下界疣。熔岩井位于连接桥段与走廊的入口房中央，井口为 1×1 格，井口有一格熔岩源，下方为竖井。室内走廊的左转和右转组件各有 1/3 的概率在角落生成战利品箱。

## chest-loot | 下界要塞战利品箱掉落表（\`nether_bridge\`）

Java 1.20.1 下界要塞室内走廊角落箱子使用原版战利品表 \`minecraft:chests/nether_bridge\`：

- **主奖池**（每次开箱随机抽取 \`2–4\` 次）：\`diamond\`（1–3）、\`iron_ingot\`（1–5）、\`gold_ingot\`（1–3）、\`golden_sword\`（1）、\`golden_chestplate\`（1）、\`flint_and_steel\`（1）、\`nether_wart\`（3–7）、\`saddle\`（1）、\`golden_horse_armor\`（1）、\`iron_horse_armor\`（1）、\`diamond_horse_armor\`（1）、\`obsidian\`（2–4）。
- **锻造模板附加池**：\`rib_armor_trim_smithing_template\`（肋骨盔甲纹饰锻造模板，每箱 \`1/15\` 概率产出 1 个）。
- **明确不含的物品**：\`chests/nether_bridge\` 战利品表**不包含** \`ender_pearl\`（末影珍珠）、\`blaze_rod\`（烈焰棒）或 \`ancient_debris\`（远古残骸）。末影珍珠的原版获取渠道见[末影珍珠、末影之眼与定位消耗](knowledge:ender-pearls-and-eyes)。
`;

/**
 * FTS5's unicode61 tokenizer keeps a contiguous Han run as one token. Adding
 * the title/alias bigrams to the searchable text lets a two-character Chinese
 * query match without changing the frozen L5 provider or building a second
 * index. Longer Chinese phrases still need to appear as exact tokens.
 */
function bigramTerms(texts) {
  const terms = new Set();
  for (const text of texts) {
    for (const match of String(text).matchAll(/[\p{Script=Han}]+/gu)) {
      const run = Array.from(match[0]);
      if (run.length === 1) {
        terms.add(run[0]);
        continue;
      }
      for (let index = 0; index < run.length - 1; index += 1) {
        terms.add(`${run[index]}${run[index + 1]}`);
      }
    }
  }
  return [...terms];
}

function renderAsset({ file, metadata, body }) {
  const title = requireString(metadata.title, "title", file);
  const edition = requireString(metadata.edition, "edition", file);
  const versions = requireStringArray(metadata.versions, "versions", file);
  const aliases = [...requireStringArray(metadata.aliases, "aliases", file)];
  const sources = metadata.sources;
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new Error(`${file}: sources must be a non-empty array`);
  }

  let mechanism = body.trim();
  if (metadata.id === "elytra-flight") mechanism = normalizeElytra(mechanism);
  if (metadata.id === "ore-distribution-and-search") {
    aliases.push("岩浆", "熔岩", "岩浆湖", "熔岩湖", "熔岩含水层", "lava", "深板岩", "deepslate", "1.20.1");
    mechanism = `${mechanism}\n${ORE_ADDITIONS.trim()}`;
  }

  const sourceLines = sources.map((source) => {
    if (typeof source.url !== "string" || typeof source.title !== "string") {
      throw new Error(`${file}: invalid source entry`);
    }
    return `- ${source.title} — ${source.url}`;
  });

  if (metadata.id === "blazes-and-fortresses") {
    aliases.push(
      "桥墩", "支柱", "砖栏", "下界砖栅栏", "走廊", "刷怪笼平台", "楼梯", "nether_bricks", "nether_brick_fence",
      "要塞箱子", "要塞宝箱", "战利品箱", "nether_bridge", "fortress chest", "chest loot", "马铠", "鞍", "肋骨纹饰",
      "ender_pearl", "末影珍珠"
    );
    mechanism = `${mechanism}\n${FORTRESS_ADDITIONS.trimEnd()}`;
    sourceLines.push(
      "- Mojang Java 1.20.1 server: `NetherFortressPieces` and `StructurePiece` — https://piston-data.mojang.com/v1/objects/84194a2f286ef7c14ed7ce0090dba59902951553/server.jar",
      "- Vanilla Java 1.20.1: chests/nether_bridge — https://github.com/misode/mcmeta/blob/1.20.1-data/data/minecraft/loot_tables/chests/nether_bridge.json"
    );
  }
  if (metadata.id === "tree-planting") {
    aliases.push("苹果", "木棍", "剪刀", "apple", "stick", "shears", "oak_leaves", "dark_oak_leaves");
    mechanism = overlaySection(mechanism, "## obtain | 树叶掉落树苗与拾取", () => LEAF_DROPS);
  }
  if (metadata.id === "crop-farming") {
    aliases.push("草", "矮草", "高草", "草丛", "蕨", "剪刀", "grass", "tall_grass", "fern", "large_fern", "shears");
    mechanism = overlaySection(mechanism, "## planting | 耕地种植、作物材料与水源位置", () => FARMLAND_PLANTING);
    mechanism = `${mechanism}\n\n${GRASS_SEED_DROPS}`;
    sourceLines.push("- Minecraft Wiki: Wheat Seeds — https://minecraft.wiki/w/Wheat_Seeds");
  }
  if (metadata.id === "mining-and-drops") {
    aliases.push("剪刀", "树叶", "草", "苹果", "小麦种子", "shears", "leaves", "grass", "apple", "wheat_seeds");
    mechanism = overlaySection(
      mechanism,
      "## results | 方块变化、掉落物与物资取得",
      (section) => `${section}\n\n${SHEAR_DROPS}`
    );
    aliases.push(
      "斧", "木斧", "石斧", "铁斧", "钻石斧", "锹", "原木", "砍树", "挖掘速度", "耐久损耗",
      "axe", "wooden_axe", "stone_axe", "iron_axe", "diamond_axe", "shovel", "oak_log", "acacia_log", "durability"
    );
    mechanism = overlaySection(
      mechanism,
      "## tools | 挖得掉、挖得快与采得到",
      (section) => `${section}\n\n${TOOL_CLASS_SPEED_AND_DURABILITY}`
    );
    sourceLines.push(
      "- Minecraft Wiki: Shears — https://minecraft.wiki/w/Shears",
      "- Minecraft Wiki: Axe — https://minecraft.wiki/w/Axe",
      "- Minecraft Wiki: Breaking — https://minecraft.wiki/w/Breaking",
      "- Minecraft Wiki: Item durability — https://minecraft.wiki/w/Item_durability"
    );
  }
  if (metadata.id === "obsidian-and-portal-building") {
    aliases.push("岩浆湖", "熔岩湖", "熔岩含水层", "lava pool", "lava lake");
    mechanism = overlaySection(
      mechanism,
      "## harvesting-or-casting | 黑曜石下界门、钻石镐采收与水熔岩反应",
      (section) =>
        `${section}\n\n原版 Java 1.20.1 主世界自然熔岩的生成分布（包括深层熔岩含水层液面 \`Y=-54\` 与池体 \`Y=-55..-64\`、地表/地下独立熔岩湖及熔岩泉）见[熔岩生成分布、含水层与流体机制](knowledge:lava-generation-and-mechanics)。`
    );
  }
  if (metadata.id === "water-and-fluids") {
    aliases.push("无限水", "孤立水源", "水渠", "水槽", "池塘", "河流", "infinite water", "岩浆湖", "熔岩湖");
    mechanism = overlaySection(mechanism, "## source-and-flow | 水源与流水", () => WATER_SOURCE_AND_FLOW);
    mechanism = overlaySection(
      mechanism,
      "## fluid-reactions | 水与熔岩的反应",
      (section) =>
        `${section}\n\n原版 Java 1.20.1 的熔岩生成高度（深层熔岩含水层液面 \`Y=-54\`、池体 \`Y=-55..-64\`）、流动性与 \`lavaSourceConversion\` 规则见[熔岩生成分布、含水层与流体机制](knowledge:lava-generation-and-mechanics)。`
    );
  }
  if (metadata.id === "ender-pearls-and-eyes") {
    aliases.push(...PIGLIN_BARTER_ALIASES, "猪灵交换", "夜晚刷怪", "刷新时间", "洞穴上限", "生物上限", "诡异菌", "warped_fungus", "crimson_forest", "mob cap");
    mechanism = overlaySection(
      mechanism,
      "## pearl-sources | 末影珍珠的掉落与交易来源",
      (section) =>
        `${section}\n\n- **主世界夜晚生成窗口与洞穴上限**：主世界晴天露天敌对生物自然生成约自游戏刻 \`~13188\` 起至 \`~22812\` 止（每昼夜约 8 分钟）；白天及入夜前的黄昏时段（\`<13188\`）露天光照高于 0，不会自然刷新地表末影人。主世界敌对生物共享 70 只全局上限（半径 128 格内所有黑暗空间共同占用），地表下方未照明的天然洞穴会大量分摊敌对生成上限。\n- **诡异森林群系识别与尺度边界**：\`crimson_forest\`（绯红森林）内会天然零星生成少量孤立的 \`warped_fungus\`（诡异菌），仅见孤立 \`warped_fungus\` 不代表处于 \`warped_forest\`；真正的 \`warped_forest\` 以青蓝色 \`warped_nylium\` 地表与 \`warped_stem\` 巨型菌为特征，且下界单个群系水平跨度通常在约 100 至数百格量级（详见[下界群系与尺度](knowledge:nether-exploration#terrain-and-biomes)）。`
    );
    mechanism = overlaySection(
      mechanism,
      "## piglin-bartering | 谁能交换、给什么以及金甲的边界",
      () => PIGLIN_BARTERING
    );
    sourceLines.push(PIGLIN_BARTER_SOURCE);
  }
  if (metadata.id === "nether-mobs") {
    aliases.push(...PIGLIN_BARTER_ALIASES);
    mechanism = overlaySection(
      mechanism,
      "## piglin-neutrality | 猪灵的中立、激怒与金盔甲",
      (section) => section.replace(
        "重度不能被金锭分散，且处于重度激怒的猪灵不能以物易物。",
        "被玩家击中的个体会暂时拒绝右键交付金锭，详见[以物易物](knowledge:ender-pearls-and-eyes#piglin-bartering)。"
      )
    );
    mechanism = overlaySection(
      mechanism,
      "## piglin-other | 幼年猪灵、僵尸化与以物易物",
      (section) => section.replace(/^[\s\S]+?(?=\n\n)/, PIGLIN_OTHER)
    );
    sourceLines.push(PIGLIN_BARTER_SOURCE);
  }
  if (metadata.id === "villagers-and-trading") {
    mechanism = overlaySection(
      mechanism,
      "## offers-and-version | 商品、价格与版本差异",
      (section) => `${section}\n\n\`merchant\` 交易窗口和固定商品栏位仅适用于 \`villager\` 和 \`wandering_trader\`，\`piglin\` 的[以物易物](knowledge:ender-pearls-and-eyes#piglin-bartering)（\`bartering\`）没有交易窗口或商品列表。`
    );
  }
  if (metadata.id === "equipment-and-supplies") {
    aliases.push(
      "钻石套", "钻石甲", "钻石护甲", "下界合金套", "铁甲", "金靴", "护甲值", "护甲韧性", "装备耐久",
      "diamond armor", "netherite armor", "golden boots", "armor points", "armor toughness",
      "diamond_helmet", "diamond_chestplate", "diamond_leggings", "diamond_boots"
    );
    mechanism = overlaySection(
      mechanism,
      "## tools-and-armor | 工具等级与防护的材料成本",
      (section) => `${section}\n\n${ARMOR_VALUES_AND_MITIGATION}`
    );
    sourceLines.push(
      "- Minecraft Wiki: Item durability — https://minecraft.wiki/w/Item_durability",
      "- Minecraft Wiki: Smithing — https://minecraft.wiki/w/Smithing",
      "- Vanilla Java 1.20.1: bypasses_armor — https://github.com/misode/mcmeta/blob/1.20.1-data/data/minecraft/tags/damage_type/bypasses_armor.json"
    );
  }
  const reviewedAt = metadata.reviewedAt ?? "not recorded";
  const versionNote = typeof metadata.versionNote === "string" ? metadata.versionNote : undefined;
  const searchTerms = [
    ...new Set([
      title,
      ...aliases,
      ...bigramTerms([title, ...aliases]),
    ]),
  ];

  return [
    `# ${title}`,
    "",
    "## Applicability",
    "| Field | Value |",
    "| --- | --- |",
    `| Edition | ${edition === "java" ? "Java" : edition} |`,
    `| Game version | ${versions.join(", ")} |`,
    "| Mod / loader | none (vanilla) |",
    `| Source revision | MinecraftLLM@${SOURCE_REVISION} |`,
    `| Reviewed | ${reviewedAt} |`,
    "",
    "## Search terms",
    searchTerms.join(" · "),
    "",
    mechanism,
    "",
    ...(versionNote === undefined
      ? []
      : ["## Version Notes", versionNote, ""]),
    "## Sources",
    ...sourceLines,
    "",
    `Source revision: MinecraftLLM@${SOURCE_REVISION}. Individual wiki page revisions were not recorded by the source documents; \`verification\` stays \`unverified\`.`,
    "",
  ].join("\n");
}

const HAND_AUTHORED_ASSETS = [
  {
    assetId: "block-physics-and-building",
    file: "block-physics-and-building.md",
    title: "方块物理、重力与建造边界（Java 1.20.1）",
  },
  {
    assetId: "day-night-and-weather",
    file: "day-night-and-weather.md",
    title: "昼夜时间刻度与天气机制（Java 1.20.1）",
  },
  {
    assetId: "enchantments-catalog",
    file: "enchantments-catalog.md",
    title: "附魔效果、最高等级与互斥关系（Java 1.20.1）",
  },
  {
    assetId: "food-and-hunger-values",
    file: "food-and-hunger-values.md",
    title: "食物恢复值与饥饿机制",
  },
  {
    assetId: "lava-generation-and-mechanics",
    file: "lava-generation-and-mechanics.md",
    title: "熔岩生成分布、含水层与流体机制（Java 1.20.1）",
  },
  {
    assetId: "lighting-and-mob-proofing",
    file: "lighting-and-mob-proofing.md",
    title: "光照、防刷怪规则与细雪冻伤（Java 1.20.1）",
  },
  {
    assetId: "netherite-and-smithing",
    file: "netherite-and-smithing.md",
    title: "下界合金与 1.20.1 锻造台升级机制",
  },
  {
    assetId: "overworld-biomes-mobs-and-food",
    file: "overworld-biomes-mobs-and-food.md",
    title: "主世界群系生物分布、食物来源与线/钓鱼条件",
  },
  {
    assetId: "overworld-hostile-mobs",
    file: "overworld-hostile-mobs.md",
    title: "主世界常见敌对生物机制（Java 1.20.1）",
  },
  {
    assetId: "overworld-structures",
    file: "overworld-structures.md",
    title: "主世界常见结构与战利品特征（Java 1.20.1）",
  },
  {
    assetId: "smelting-and-fuel-values",
    file: "smelting-and-fuel-values.md",
    title: "冶炼产物与燃料燃烧值",
  },
  {
    assetId: "utility-blocks-and-containers",
    file: "utility-blocks-and-containers.md",
    title: "常用功能方块、容器与工具设施（Java 1.20.1）",
  },
];

function assetDeclaration({ assetId, file, title }) {
  return {
    assetId,
    domainId: DOMAIN_ID,
    path: manifestPathFor(file),
    mediaType: "text/markdown",
    title,
    canonicalId: `package:${PACKAGE_ID}/knowledge/${DOMAIN_ID}/${assetId}`,
    sourceRevision: SOURCE_REVISION,
    authority: "community",
    verification: "unverified",
    applicability: { gameVersion: GAME_VERSION, edition: "java" },
  };
}


function main() {
  if (!existsSync(sourceDirectory)) {
    throw new Error(`source knowledge directory not found: ${sourceDirectory}`);
  }
  const sourceFiles = readdirSync(sourceDirectory)
    .filter((name) => name.endsWith(".md"))
    .sort();
  if (sourceFiles.length !== 32) {
    throw new Error(`expected 32 source documents, found ${sourceFiles.length}`);
  }

  const generated = new Map();
  for (const file of sourceFiles) {
    const text = readFileSync(join(sourceDirectory, file), "utf8");
    const { metadata, body } = readFrontmatter(text, file);
    const id = requireString(metadata.id, "id", file);
    if (`${id}.md` !== file) throw new Error(`${file}: id must match the file name`);
    const content = renderAsset({ file, metadata, body });
    generated.set(file, { assetId: id, title: metadata.title, content });
  }

  if (!checkOnly) mkdirSync(outputDirectory, { recursive: true });
  const declarations = [];
  for (const [file, entry] of generated) {
    const target = join(outputDirectory, file);
    const isCurrent = existsSync(target) && readFileSync(target, "utf8") === entry.content;
    if (checkOnly && !isCurrent) {
      throw new Error(`${file}: generated asset is out of date`);
    }
    if (!checkOnly && !isCurrent) {
      writeFileSync(target, entry.content);
    }
    declarations.push(assetDeclaration({ assetId: entry.assetId, file, title: entry.title }));
  }

  for (const extra of HAND_AUTHORED_ASSETS) {
    const target = join(outputDirectory, extra.file);
    if (!existsSync(target)) throw new Error(`hand-authored asset is missing: ${target}`);
    declarations.push(assetDeclaration(extra));
  }

  declarations.sort((left, right) => left.assetId.localeCompare(right.assetId));

  const manifestPath = join(repoRoot, "assets", "ludens.game.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.assets.knowledgeDomains = [
    {
      domainId: DOMAIN_ID,
      title: "Minecraft Java 1.20.1 mechanics",
      description:
        "Version-scoped vanilla Java mechanics facts curated from MinecraftLLM knowledge documents; strategy and personal experience are excluded.",
      authority: "community",
    },
  ];
  manifest.assets.knowledge = declarations;
  // Base/contract integrity entries are owned by build-base-assets.mjs.
  manifest.integrity = {
    algorithm: "sha256",
    files: replaceIntegrityOwnedBy(
      manifest.integrity.files,
      "knowledge/",
      declarations.map((declaration) =>
        digestFile(join(repoRoot, ASSET_ROOT), declaration.path)
      )
    ),
  };

  if (checkOnly) {
    const committed = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (JSON.stringify(committed) !== JSON.stringify(manifest)) {
      throw new Error("assets/ludens.game.json is out of date");
    }
  } else {
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  console.log(
    `${checkOnly ? "verified" : "wrote"} ${declarations.length} knowledge assets ` +
      `(${generated.size} generated, ${HAND_AUTHORED_ASSETS.length} hand-authored)`
  );
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
