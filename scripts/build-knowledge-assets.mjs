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

const GRASS_SEED_DROPS = `## seeds | 小麦种子的草丛掉落与剪刀规则

在 Java 1.20.1 中，矮草（\`grass\`）是可长在泥土或草方块（\`grass_block\`）上的独立植物方块。徒手或用剪刀以外的物品破坏 \`grass\`、\`tall_grass\`、\`fern\` 或 \`large_fern\` 时，有 12.5%（1/8）的基础概率掉落 \`wheat_seeds\`（小麦种子），基础数量为 1 个。高草和大型蕨的掉落判定要求另一半仍存在。时运只提高 \`grass\` 和 \`fern\` 触发掉落时的种子数量上限。剪刀（\`shears\`）破坏这四种植物时，\`grass\` 和 \`fern\` 各掉落 1 个自身物品，\`tall_grass\` 掉落 2 个 \`grass\`，\`large_fern\` 掉落 2 个 \`fern\`，均不掉落小麦种子。`;

const SHEAR_DROPS = `剪刀（\`shears\`）改变 \`*_leaves\`、\`grass\`、\`tall_grass\`、\`fern\`、\`large_fern\`、\`dead_bush\`、\`vine\`、\`seagrass\` 和 \`glow_lichen\` 的破坏掉落规则，掉落物为方块本身或对应的植物物品。其中 \`tall_grass\` 掉落 2 个 \`grass\`，\`large_fern\` 掉落 2 个 \`fern\`。剪刀的掉落规则取代徒手或普通工具下的结果，例如树苗、苹果（\`apple\`）、木棍或小麦种子（\`wheat_seeds\`）。`;

const TOOL_CLASS_SPEED_AND_DURABILITY = `原木（\`*_log\`）、菌柄（\`*_stem\`）、木板（\`*_planks\`）、工作台（\`crafting_table\`）、箱子（\`chest\`）没有最低工具采收等级要求，徒手或手持任意物品破坏均可产生常规掉落物。斧（\`*_axe\`）加速破坏这些木质方块。锹（\`*_shovel\`）加速破坏泥土（\`dirt\`）、草方块（\`grass_block\`）、沙子（\`sand\`）和沙砾（\`gravel\`）。Java 1.20.1 中，无相关附魔或状态效果、站在地面且未在水下时，对应工具的基础速度倍率为木质 \`2\`、石质 \`4\`、铁质 \`6\`、钻石 \`8\`、下界合金 \`9\`、金质 \`12\`。徒手或使用非对应类别的物品破坏上述方块时，基础速度倍率为 \`1\`。以原木（砍树）为例，硬度 \`2.0\` 的 \`oak_log\` 和 \`acacia_log\`，徒手或持镐破坏约 \`3.0\` 秒/格，石斧（\`stone_axe\`）约 \`0.75\` 秒/格，铁斧（\`iron_axe\`）约 \`0.5\` 秒/格，钻石斧（\`diamond_axe\`）约 \`0.4\` 秒/格。[斧](https://minecraft.wiki/w/Axe)、[破坏与挖掘速度](https://minecraft.wiki/w/Breaking)。

**耐久损耗**（durability）取决于方块硬度和所用物品。Java 1.20.1 生存模式中，镐（\`*_pickaxe\`）、斧（\`*_axe\`）、锹（\`*_shovel\`）或锄（\`*_hoe\`）在无耐久附魔（\`unbreaking\`）时，成功破坏硬度大于 \`0\` 的方块均消耗 \`1\` 点耐久，工具是否匹配或提供加速不影响损耗。相同条件下，剑（\`*_sword\`）或三叉戟（\`trident\`）破坏此类方块消耗 \`2\` 点耐久。徒手或手持无耐久属性的物品（如普通方块、木棍）破坏方块时没有耐久损耗。破坏硬度为 \`0\` 的方块（如 \`grass\`、\`tall_grass\`、\`torch\`、\`*_sapling\`）时，镐、斧、锹、锄、剑和三叉戟均不消耗耐久。剪刀（\`shears\`）破坏草丛等零硬度植物时仍消耗耐久。[物品耐久](https://minecraft.wiki/w/Item_durability)。`;

const ORE_ADDITIONS = `
## additional-ore-distributions | 其他矿物分布与深层参数

以下同样是 Java 1.20.1 的生成参数，不是当前世界实测：钻石（\`diamond_ore\` / \`deepslate_diamond_ore\`）生成范围为 Y=-64~16，呈三角形分布且越深越密，峰值在 Y=-59~-53 附近的深板岩层（Y=0 以下主要为深板岩），远高于 Y=5~16 的浅层石头带，Y=-54 及以下常出现岩浆湖，Y=-60 以下基岩占比快速上升；红石在 Y=-64~15，Y=-32 以下有一批随深度增加；青金石在 Y=-64~64，最多接近 Y=0；铜在 Y=-16~112，分布偏向 Y=48，溶洞中的矿团较大；绿宝石只在山地生物群系生成，Y=-16 以上。高度分布描述生成概率，不保证某个区块或坐标存在矿石。

来源：[Java 1.18 矿层说明](https://feedback.minecraft.net/hc/en-us/articles/4415128577293-Minecraft-Java-Edition-1-18)；旧模块 \`src/knowledge/ore-layers.ts\`（MinecraftLLM@${SOURCE_REVISION}）。

## natural-caves-and-mineshafts | 天然洞穴、含水层与废弃矿井

主世界的噪声洞穴包括形成宽阔空腔的奶酪洞穴、形成曲折通道的意大利面洞穴，以及更窄的面条洞穴。大型洞腔的墙面、地面和顶面天然露出大片石头或深板岩；深层洞穴可延伸至 Y=-59 附近的基岩层上方。含水层有独立于海平面的局部液面，可形成地下水池或淹没洞段；深处也会形成熔岩池。[Java 洞穴与含水层说明](https://feedback.minecraft.net/hc/en-us/articles/4415128577293-Minecraft-Java-Edition-1-18)。

废弃矿井是可与天然洞穴相交的隧道结构。普通矿井使用橡木木板和栅栏，恶地变种使用深色橡木；隧道中可生成铁轨、蜘蛛网、洞穴蜘蛛刷怪笼和运输矿车（带箱子的矿车）。[Mojang：废弃矿井](https://www.minecraft.net/en-us/article/mineshaft)。

煤、铜、铁、金、红石、青金石和钻石都可在各自适用的生成范围内出现在主世界洞壁上。部分煤、金和钻石矿团会按各批次设定的概率跳过与空气相邻的候选矿石方块；埋藏型青金石批次会跳过所有此类方块，另一批次仍可暴露。水不触发这项空气暴露判定。大洞腔有更多可暴露矿石的岩面，实际露出量随高度和矿物生成批次而变。远古残骸在下界生成，其两个原版批次均跳过与空气相邻的候选方块。[Java 矿层说明](https://feedback.minecraft.net/hc/en-us/articles/4415128577293-Minecraft-Java-Edition-1-18)、[Java 1.20.1 原版配置](https://github.com/misode/mcmeta/tree/1.20.1-data/data/minecraft/worldgen/configured_feature)。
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
  if (metadata.id === "ore-distribution-and-search") mechanism = `${mechanism}\n${ORE_ADDITIONS.trim()}`;

  const sourceLines = sources.map((source) => {
    if (typeof source.url !== "string" || typeof source.title !== "string") {
      throw new Error(`${file}: invalid source entry`);
    }
    return `- ${source.title} — ${source.url}`;
  });

  if (metadata.id === "tree-planting") {
    aliases.push("苹果", "木棍", "剪刀", "apple", "stick", "shears", "oak_leaves", "dark_oak_leaves");
    mechanism = overlaySection(mechanism, "## obtain | 树叶掉落树苗与拾取", () => LEAF_DROPS);
  }
  if (metadata.id === "crop-farming") {
    aliases.push("草", "矮草", "高草", "草丛", "蕨", "剪刀", "grass", "tall_grass", "fern", "large_fern", "shears");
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
    assetId: "food-and-hunger-values",
    file: "food-and-hunger-values.md",
    title: "食物恢复值与饥饿机制",
  },
  {
    assetId: "smelting-and-fuel-values",
    file: "smelting-and-fuel-values.md",
    title: "冶炼产物与燃料燃烧值",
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
