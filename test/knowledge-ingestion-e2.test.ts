/**
 * B11 E2: the package asset declarations and the real fixed L5.2 SQLite
 * provider compose in one process.
 *
 * This test installs the committed knowledge assets with an explicit ingest,
 * then uses the provider's own discover/search/read. It does not copy the
 * provider's test suite or reimplement FTS: it checks the adapter seam and
 * the observable contract (bounded snippets, anchored refs, exact reads,
 * idempotence, revisions, applicability filters and honest failures).
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { DomainCallContext } from "@ludensagent/cognitive-resources/contracts/provider";
import type { KnowledgeExactRef } from "@ludensagent/cognitive-resources/knowledge/contracts";
import type { KnowledgeIngestionResult } from "@ludensagent/cognitive-resources/knowledge/ingestion";
import {
  createSqliteKnowledgeProvider,
  type SqliteKnowledgeProvider,
} from "@ludensagent/cognitive-resources/knowledge-sqlite";
import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";

import { applyKnowledgeAssetPlan } from "../src/knowledge/index.ts";
import {
  FETCHED_AT,
  SOURCE_PROVIDER,
  loadKnowledgePlan as packagePlan,
} from "./fixtures/knowledge-package-plan.ts";

const DOMAIN_ID = "minecraft-java-1.20.1";
const CONTEXT: DomainCallContext = { scope: { type: "global" } };

function resultByAsset(
  results: readonly { assetId: string; result: KnowledgeIngestionResult }[],
  assetId: string
): KnowledgeIngestionResult {
  const item = results.find((candidate) => candidate.assetId === assetId);
  assert.ok(item, `missing result for ${assetId}`);
  return item.result;
}

test("E2: explicit ingestion, discovery, search and exact reads over real L5.2", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "b11-knowledge-e2-"));
  const filePath = join(directory, "knowledge.sqlite");
  let activeProvider: SqliteKnowledgeProvider | null = null;
  try {
    const provider = await createSqliteKnowledgeProvider({
      filePath,
      providerId: "minecraft-knowledge",
    });

    activeProvider = provider;

    const plan = await packagePlan();
    assert.equal(plan.entries.length, 34);
    assert.deepEqual(plan.domains[0].sourceProviderIds, [SOURCE_PROVIDER]);

    const installed = await applyKnowledgeAssetPlan({
      provider,
      plan,
      mode: "ingest",
      context: CONTEXT,
    });
    assert.equal(installed.items.length, 34);
    for (const item of installed.items) {
      assert.equal(item.result.status, "created", item.assetId);
      assert.equal(item.result.accepted, true, item.assetId);
      assert.equal(item.result.persisted, true, item.assetId);
      assert.equal(item.result.indexed, true, item.assetId);
      assert.ok(item.result.chunkCount > 0, item.assetId);
      assert.equal(item.result.diagnostics.completeness, "complete");
    }

    const diamond = resultByAsset(installed.items, "ore-distribution-and-search");
    assert.equal(diamond.document.domainId, DOMAIN_ID);
    assert.equal(diamond.document.source.authority, "community");
    assert.equal(diamond.document.source.sourceRevision, "1d5ded5464d6713103a57a053972053d6c58576f");
    assert.deepEqual(diamond.document.applicability, {
      gameVersion: "1.20.1",
      edition: "java",
    });
    assert.equal(diamond.document.verification, "unverified");

    const discovered = await provider.discover(
      { domainId: DOMAIN_ID, documentTypes: ["document"], limit: 100 },
      CONTEXT
    );
    assert.equal(discovered.items.length, 34);
    assert.equal(discovered.diagnostics.completeness, "complete");
    const discoveredDomains = await provider.discover(
      { documentTypes: ["domain"], limit: 10 },
      CONTEXT
    );
    assert.equal(
      discoveredDomains.items.some((item) => item.ref.resourceType === "domain"),
      true
    );

    // English identifiers come from the asset's search-terms section; a
    // standalone Chinese alias is also a token.
    const english = await provider.search({ query: "diamond_ore", limit: 10 }, CONTEXT);
    assert.ok(english.items.length > 0);
    const chinese = await provider.search({ query: "钻石", limit: 10 }, CONTEXT);
    assert.ok(chinese.items.length > 0);

    const hit = english.items[0];
    assert.equal(hit.ref.providerId, "minecraft-knowledge");
    assert.equal(hit.ref.resourceType, "chunk");
    assert.equal(typeof hit.ref.contentHash, "string");
    assert.ok((hit.ref.contentHash ?? "").length > 0);
    assert.equal(typeof hit.ref.revision, "string");
    assert.ok(hit.snippet.length <= 320, `snippet was ${hit.snippet.length} chars`);
    assert.equal(hit.sourceAuthority, "community");
    assert.equal(hit.verification, "unverified");
    assert.deepEqual(hit.applicability, { gameVersion: "1.20.1", edition: "java" });
    assert.equal(hit.provenance.kind, "external_source");
    assert.equal(hit.provenance.sourceRef?.revision, "1d5ded5464d6713103a57a053972053d6c58576f");

    const chunkRead = await provider.read({ ref: hit.ref }, CONTEXT);
    assert.ok(chunkRead !== null);
    assert.equal(chunkRead.ref.contentHash, hit.ref.contentHash);
    assert.ok(chunkRead.content.includes("diamond_ore") || chunkRead.content.includes("钻石"));

    const documentRead = await provider.read({ ref: diamond.document.ref }, CONTEXT);
    assert.ok(documentRead !== null);
    assert.equal(documentRead.ref.contentHash, diamond.document.contentHash);
    assert.ok(documentRead.content.includes("## Applicability"));
    assert.ok(documentRead.content.length > chunkRead.content.length);
    assert.ok(hit.snippet.length < documentRead.content.length, "snippet must not be the full document");

    const leafDrops = {
      heading: "obtain | 树叶掉落树苗与拾取",
      mechanics: [
        /`oak_leaves`.*`dark_oak_leaves`.*`apple`.*0\.5%/,
        /剪刀.*精准采集.*掉落树叶方块本身.*不掉落树苗、木棍或苹果/,
      ],
    };
    const seedDrops = {
      heading: "seeds | 小麦种子的草丛掉落与剪刀规则",
      mechanics: [
        /`grass`.*`tall_grass`.*`fern`.*`large_fern`.*12\.5%.*`wheat_seeds`/,
        /时运只提高 `grass` 和 `fern` .*种子数量上限/,
        /剪刀.*`tall_grass` 掉落 2 个 `grass`.*`large_fern` 掉落 2 个 `fern`.*不掉落小麦种子/,
      ],
    };
    const shearDrops = {
      heading: "results | 方块变化、掉落物与物资取得",
      mechanics: [/剪刀.*`dead_bush`.*`vine`.*`seagrass`.*`glow_lichen`.*掉落.*本身/],
    };
    const toolSpeed = {
      heading: "tools | 挖得掉、挖得快与采得到",
      mechanics: [
        /原木.*没有最低工具采收等级要求.*斧（`\*_axe`）/,
        /锹（`\*_shovel`）.*泥土（`dirt`）/,
        /木质 `2`、石质 `4`、铁质 `6`、钻石 `8`、下界合金 `9`、金质 `12`/,
        /徒手或使用非对应类别的物品.*基础速度倍率为 `1`/,
        /`oak_log`.*`acacia_log`.*`3\.0` 秒.*`stone_axe`.*`0\.75` 秒.*`iron_axe`.*`0\.5` 秒.*`diamond_axe`.*`0\.4` 秒/,
      ],
    };
    const toolDurability = {
      heading: toolSpeed.heading,
      mechanics: [
        /`\*_pickaxe`.*`\*_axe`.*`\*_shovel`.*`\*_hoe`.*硬度大于 `0`.*消耗 `1` 点耐久.*工具是否匹配或提供加速不影响损耗/,
        /`\*_sword`.*`trident`.*消耗 `2` 点耐久/,
        /徒手或手持无耐久属性的物品.*没有耐久损耗/,
        /硬度为 `0`.*镐、斧、锹、锄、剑和三叉戟均不消耗耐久.*`shears`.*仍消耗耐久/,
      ],
    };
    const queries = [
      { query: "石斧", expected: [toolSpeed] },
      { query: "stone_axe", expected: [toolSpeed] },
      { query: "砍树", expected: [toolSpeed] },
      { query: "acacia_log", expected: [toolSpeed] },
      { query: "锹", expected: [toolSpeed] },
      { query: "shovel", expected: [toolSpeed] },
      { query: "耐久损耗", expected: [toolDurability] },
      { query: "durability", expected: [toolDurability] },
      { query: "苹果", expected: [leafDrops] },
      { query: "apple", expected: [leafDrops] },
      { query: "oak_leaves", expected: [leafDrops] },
      { query: "wheat_seeds", expected: [seedDrops] },
      { query: "tall_grass", expected: [seedDrops] },
      { query: "小麦种子", expected: [seedDrops] },
      { query: "shears", expected: [leafDrops, seedDrops, shearDrops] },
      { query: "剪刀", expected: [leafDrops, seedDrops, shearDrops] },
    ];
    for (const { query, expected } of queries) {
      await t.test(`FTS query ${query}`, async () => {
        const result = await provider.search({ query, limit: 20 }, CONTEXT);
        assert.equal(result.diagnostics.completeness, "complete");
        for (const { heading, mechanics } of expected) {
          const hits = result.items.filter((item) => item.headingPath?.at(-1) === heading);
          assert.ok(hits.length > 0, `missing mechanics chunk for ${heading}`);
          const chunks = await Promise.all(hits.map(async (hit) => {
            const chunk = await provider.read({ ref: hit.ref }, CONTEXT);
            assert.ok(chunk, heading);
            assert.equal(chunk.ref.resourceType, "chunk");
            assert.deepEqual(chunk.ref, hit.ref);
            return chunk.content;
          }));
          assert.ok(
            chunks.some((content) => mechanics.every((pattern) => pattern.test(content))),
            `no chunk for ${heading} matched ${mechanics.join(", ")}`
          );
        }
      });
    }

    // A table block is kept whole and the heading hierarchy is preserved.
    const tableHit = (
      await provider.search({ query: "12.8", limit: 20 }, CONTEXT)
    ).items.find((item) =>
      item.headingPath?.includes("values | 常见食物恢复值（Java 1.20.1）")
    );
    assert.ok(tableHit, "expected the food-values table chunk");
    assert.deepEqual(tableHit.headingPath, [
      "食物恢复值与饥饿机制",
      "values | 常见食物恢复值（Java 1.20.1）",
    ]);
    const tableRead = await provider.read({ ref: tableHit.ref }, CONTEXT);
    assert.ok(tableRead !== null);
    assert.ok(tableRead.content.includes("| 物品 ID | 饥饿值 | 饱和度 |"));
    assert.ok(tableRead.content.includes("| rotten_flesh | 4 | 0.8 |"));

    // List blocks (the Sources section) remain lists in the read chunk.
    const sourceHit = (
      await provider.search({ query: "minecraft.wiki", limit: 20 }, CONTEXT)
    ).items.find((item) => item.headingPath?.includes("Sources"));
    assert.ok(sourceHit, "expected a Sources chunk");
    const sourceRead = await provider.read({ ref: sourceHit.ref }, CONTEXT);
    assert.ok(sourceRead !== null);
    assert.ok(
      sourceRead.content.split("\n").filter((line) => line.startsWith("- ")).length >= 2
    );

    const missingExact: KnowledgeExactRef = {
      providerId: diamond.document.ref.providerId,
      resourceType: "document",
      resourceId: diamond.document.ref.resourceId,
      contentHash: "0".repeat(64),
    };
    await assert.rejects(
      provider.read({ ref: missingExact }, CONTEXT),
      (error: unknown) =>
        error instanceof DomainProviderError && error.code === "stale_reference"
    );

    // Applicability is a hard filter: a different game version is not
    // silently returned as though it applied.
    const oldVersion = await provider.search(
      { query: "diamond_ore", limit: 10, applicability: { gameVersion: "1.19.4" } },
      CONTEXT
    );
    assert.equal(oldVersion.items.length, 0);
    const sameVersion = await provider.search(
      { query: "diamond_ore", limit: 10, applicability: { gameVersion: "1.20.1" } },
      CONTEXT
    );
    assert.ok(sameVersion.items.length > 0);

    // Repeating the same content and metadata is idempotent.
    const again = await applyKnowledgeAssetPlan({
      provider,
      plan,
      mode: "ingest",
      context: CONTEXT,
    });
    for (const item of again.items) {
      assert.equal(item.result.status, "unchanged", item.assetId);
      assert.equal(item.result.persisted, false, item.assetId);
      assert.equal(item.result.indexed, false, item.assetId);
    }
    assert.equal(
      resultByAsset(again.items, "ore-distribution-and-search").document.revision,
      diamond.document.revision
    );

    // A content change creates a new revision; the old anchored ref still
    // reads the old revision exactly.
    const changed = await packagePlan({
      onlyAssetId: "ore-distribution-and-search",
      replaceContent: {
        assetId: "ore-distribution-and-search",
        content: `${(await readFile(
          new URL(
            "../assets/knowledge/minecraft-java-1.20.1/ore-distribution-and-search.md",
            import.meta.url
          ),
          "utf8"
        ))}\n## revision-check | 修订检查\n\n这是用于验证修订身份的文本。\n`,
      },
    });
    const updated = await applyKnowledgeAssetPlan({
      provider,
      plan: changed,
      mode: "update",
      context: CONTEXT,
    });
    const updatedResult = resultByAsset(updated.items, "ore-distribution-and-search");
    assert.equal(updatedResult.status, "updated");
    assert.equal(updatedResult.persisted, true);
    assert.notEqual(updatedResult.document.revision, diamond.document.revision);

    const oldRead = await provider.read({ ref: diamond.document.ref }, CONTEXT);
    assert.ok(oldRead !== null);
    assert.equal(oldRead.ref.revision, diamond.document.revision);
    assert.equal(oldRead.content.includes("revision-check"), false);
    const newRead = await provider.read({ ref: updatedResult.document.ref }, CONTEXT);
    assert.ok(newRead !== null);
    assert.equal(newRead.content.includes("revision-check"), true);
    await assert.rejects(
      provider.read(
        { ref: { ...diamond.document.ref, revision: "missing" } },
        CONTEXT
      ),
      (error: unknown) =>
        error instanceof DomainProviderError && error.code === "stale_reference"
    );

    // A metadata-only change also creates a new revision.
    const verified = await packagePlan({
      onlyAssetId: "ore-distribution-and-search",
      verification: "verified",
    });
    const metadataUpdate = await applyKnowledgeAssetPlan({
      provider,
      plan: verified,
      mode: "update",
      context: CONTEXT,
    });
    const verifiedResult = resultByAsset(metadataUpdate.items, "ore-distribution-and-search");
    assert.equal(verifiedResult.status, "updated");
    assert.notEqual(verifiedResult.document.revision, updatedResult.document.revision);
    assert.equal(verifiedResult.document.verification, "verified");

    // A parser failure is not stored as an empty document.
    await assert.rejects(
      provider.ingest(
        {
          domain: plan.domains[0],
          source: {
            canonicalId: "package:ludens.minecraft.java/knowledge/empty",
            sourceProviderId: SOURCE_PROVIDER,
            sourceRevision: "rev",
            fetchedAt: FETCHED_AT,
            authority: "community",
          },
          content: "   \n",
        },
        CONTEXT
      ),
      (error: unknown) =>
        error instanceof DomainProviderError && error.code === "invalid_input"
    );
    const afterFailure = await provider.discover(
      { domainId: DOMAIN_ID, documentTypes: ["document"], limit: 100 },
      CONTEXT
    );
    assert.equal(afterFailure.items.length, 34);
  } finally {
    await activeProvider?.close?.();
    await rm(directory, { recursive: true, force: true });
  }
});

test("E2: stronghold and ender_eye English depth/Y-range query retrieves starter-chunk y=0 and underground generation mechanics", async () => {
  const directory = await mkdtemp(join(tmpdir(), "b11-knowledge-stronghold-"));
  const filePath = join(directory, "knowledge.sqlite");
  let activeProvider: SqliteKnowledgeProvider | null = null;
  try {
    const provider = await createSqliteKnowledgeProvider({
      filePath,
      providerId: "minecraft-knowledge",
    });
    activeProvider = provider;

    const plan = await packagePlan();
    await applyKnowledgeAssetPlan({
      provider,
      plan,
      mode: "ingest",
      context: CONTEXT,
    });

    const result = await provider.search(
      {
        query: "stronghold generation vertical y range end portal room depth overworld 1.20",
        limit: 5,
      },
      CONTEXT
    );
    const strongholdItems = result.items.filter(
      (item) => item.headingPath?.[0] === "要塞结构、末影之眼定位与末地门"
    );
    assert.ok(strongholdItems.length >= 2, JSON.stringify(result.items.map((i) => i.headingPath)));
    const combinedText = (
      await Promise.all(
        strongholdItems.map(async (item) => (await provider.read({ ref: item.ref }, CONTEXT))?.content ?? "")
      )
    ).join("\n");
    assert.match(combinedText, /y\s*=\s*0/i, combinedText);
    assert.match(combinedText, /\+8/, combinedText);
    assert.match(combinedText, /-40/, combinedText);
  } finally {
    await activeProvider?.close?.();
    await rm(directory, { recursive: true, force: true });
  }
});
