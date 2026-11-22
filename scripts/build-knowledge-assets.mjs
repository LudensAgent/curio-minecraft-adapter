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

const ORE_ADDITIONS = `
## additional-ore-distributions | 其他矿物分布与深层参数

以下同样是 Java 1.20.1 的生成参数，不是当前世界实测：钻石（\`diamond_ore\` / \`deepslate_diamond_ore\`）生成范围为 Y=-64~16，呈三角形分布且越深越密，峰值在 Y=-59~-53 附近的深板岩层（Y=0 以下主要为深板岩），远高于 Y=5~16 的浅层石头带，Y=-54 及以下常出现岩浆湖，Y=-60 以下基岩占比快速上升；红石在 Y=-64~15，Y=-32 以下有一批随深度增加；青金石在 Y=-64~64，最多接近 Y=0；铜在 Y=-16~112，分布偏向 Y=48，溶洞中的矿团较大；绿宝石只在山地生物群系生成，Y=-16 以上。高度分布描述生成概率，不保证某个区块或坐标存在矿石。

来源：[Java 1.18 矿层说明](https://feedback.minecraft.net/hc/en-us/articles/4415128577293-Minecraft-Java-Edition-1-18)；旧模块 \`src/knowledge/ore-layers.ts\`（MinecraftLLM@${SOURCE_REVISION}）。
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
  const aliases = requireStringArray(metadata.aliases, "aliases", file);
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
    if (checkOnly) {
      if (!existsSync(target) || readFileSync(target, "utf8") !== entry.content) {
        throw new Error(`${file}: generated asset is out of date`);
      }
    } else {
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
