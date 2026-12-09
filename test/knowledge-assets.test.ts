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
