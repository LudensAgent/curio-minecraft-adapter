/**
 * Package knowledge assets -> explicit L5.2 ingestion inputs.
 *
 * The package declares domains, source identity and applicability. A trusted
 * composition supplies the domain-provider source id and a fetch time, then
 * calls `ingest` or `update` explicitly. Planning is pure: importing this
 * module, creating a plan, or reading a manifest never writes a store and
 * never triggers ingestion.
 *
 * The package never declares SQLite, FTS5, a vector index or a Provider
 * registry. Those choices stay with the composition that constructs the
 * L5.2 backend/provider.
 */

import type { DomainCallContext } from "@ludensagent/cognitive-resources/contracts/provider";
import type {
  KnowledgeApplicability,
  KnowledgeSourceAuthority,
  KnowledgeVerification,
} from "@ludensagent/cognitive-resources/knowledge/contracts";
import type {
  KnowledgeDomainDescriptor,
  KnowledgeIngestionInput,
  KnowledgeIngestionProvider,
  KnowledgeIngestionResult,
} from "@ludensagent/cognitive-resources/knowledge/ingestion";
import {
  APPLICABILITY_KEYS,
  AUTHORITIES,
  VERIFICATIONS,
  isOneOf,
} from "@ludensagent/cognitive-resources/knowledge/validation";

import {
  DeclarationError,
  asRecord,
  nonEmptyString,
} from "./validation.ts";

export interface KnowledgeDomainDeclaration {
  readonly domainId: string;
  readonly title?: string;
  readonly description?: string;
  readonly authority: KnowledgeSourceAuthority;
}

export interface KnowledgeApplicabilityDeclaration {
  readonly gameVersion?: string;
  readonly edition?: string;
  readonly modVersion?: string;
  readonly loader?: string;
  readonly environmentRevision?: string;
}

/** A file-backed asset declaration. `path` is package-relative when present. */
export interface KnowledgeAssetDeclaration {
  readonly assetId: string;
  readonly domainId: string;
  readonly path?: string;
  readonly mediaType: "text/markdown" | "text/plain";
  readonly title?: string;
  readonly canonicalId: string;
  readonly sourceRevision: string;
  readonly authority: KnowledgeSourceAuthority;
  readonly verification?: KnowledgeVerification;
  readonly applicability?: KnowledgeApplicabilityDeclaration;
}

/** A declaration plus the exact text that will be parsed and hashed. */
export interface KnowledgeAssetInput extends KnowledgeAssetDeclaration {
  readonly content: string;
}

export interface KnowledgeAssetPlanInput {
  readonly packageId: string;
  readonly sourceProviderId: string;
  readonly fetchedAt: number;
  readonly domains: readonly KnowledgeDomainDeclaration[];
  readonly assets: readonly KnowledgeAssetInput[];
}

export interface KnowledgeAssetIngestionEntry {
  readonly assetId: string;
  readonly path?: string;
  readonly canonicalId: string;
  readonly input: KnowledgeIngestionInput;
}

export interface KnowledgeAssetPlan {
  readonly packageId: string;
  readonly sourceProviderId: string;
  readonly fetchedAt: number;
  readonly domains: readonly KnowledgeDomainDescriptor[];
  readonly entries: readonly KnowledgeAssetIngestionEntry[];
}

export type KnowledgeAssetDeclarationErrorCode =
  | "invalid_package_id"
  | "invalid_source_provider_id"
  | "invalid_fetched_at"
  | "invalid_domains"
  | "invalid_domain_id"
  | "invalid_domain_title"
  | "invalid_domain_description"
  | "duplicate_domain"
  | "invalid_assets"
  | "invalid_asset_id"
  | "duplicate_asset"
  | "unknown_domain"
  | "missing_canonical_id"
  | "invalid_canonical_id"
  | "duplicate_canonical_id"
  | "missing_source_revision"
  | "invalid_authority"
  | "invalid_verification"
  | "invalid_media_type"
  | "invalid_path"
  | "invalid_title"
  | "invalid_applicability"
  | "empty_content";

export class KnowledgeAssetDeclarationError extends DeclarationError<KnowledgeAssetDeclarationErrorCode> {
  constructor(
    code: KnowledgeAssetDeclarationErrorCode,
    field: string,
    message: string,
    assetId?: string
  ) {
    super("KnowledgeAssetDeclarationError", code, field, message, assetId);
  }
}

function fail(
  code: KnowledgeAssetDeclarationErrorCode,
  field: string,
  message: string,
  assetId?: string
): never {
  throw new KnowledgeAssetDeclarationError(code, field, message, assetId);
}

function isSafeRelativePath(value: string): boolean {
  if (value.length === 0 || value.startsWith("/") || value.includes("\\")) {
    return false;
  }
  if (!/^[A-Za-z0-9._/-]+$/.test(value)) return false;
  return value.split("/").every((segment) => segment.length > 0 && segment !== "..");
}

function parseApplicability(
  value: unknown,
  assetId: string
): KnowledgeApplicability | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail("invalid_applicability", "applicability", "must be an object", assetId);
  }
  const raw = value as Record<string, unknown>;
  const parsed: Record<string, string> = {};
  for (const key of Object.keys(raw)) {
    if (!(APPLICABILITY_KEYS as readonly string[]).includes(key)) {
      fail(
        "invalid_applicability",
        "applicability",
        `unknown key ${key}`,
        assetId
      );
    }
    const text = nonEmptyString(raw[key]);
    if (text === null) {
      fail(
        "invalid_applicability",
        "applicability",
        `${key} must be a non-empty string`,
        assetId
      );
    }
    parsed[key] = text;
  }
  return parsed as KnowledgeApplicability;
}

function parseDomainDeclaration(value: unknown): KnowledgeDomainDeclaration {
  const domain = asRecord(value, "domain");
  const domainId = nonEmptyString(domain.domainId);
  if (domainId === null) {
    fail("invalid_domain_id", "domainId", "must be a non-empty string");
  }
  if (!isOneOf(domain.authority, AUTHORITIES)) {
    fail("invalid_authority", "authority", "must be official, community or unknown");
  }
  const title = domain.title === undefined ? undefined : nonEmptyString(domain.title);
  if (domain.title !== undefined && title === null) {
    fail("invalid_domain_title", "title", "must be a non-empty string");
  }
  const description =
    domain.description === undefined ? undefined : nonEmptyString(domain.description);
  if (domain.description !== undefined && description === null) {
    fail("invalid_domain_description", "description", "must be a non-empty string");
  }
  return {
    domainId,
    ...(title === null || title === undefined ? {} : { title }),
    ...(description === null || description === undefined ? {} : { description }),
    authority: domain.authority,
  };
}

interface PlanContext {
  readonly packageId: string;
  readonly sourceProviderId: string;
  readonly fetchedAt: number;
  readonly domains: ReadonlyMap<string, KnowledgeDomainDeclaration>;
  readonly assetIds: Set<string>;
  readonly canonicalIds: Set<string>;
}

function buildEntry(
  value: unknown,
  context: PlanContext
): KnowledgeAssetIngestionEntry {
  const {
    packageId,
    sourceProviderId,
    fetchedAt,
    domains,
    assetIds,
    canonicalIds,
  } = context;
  const asset = asRecord(value, "asset");
  const assetId = nonEmptyString(asset.assetId);
  if (assetId === null) {
    fail("invalid_asset_id", "assetId", "must be a non-empty string");
  }
  if (assetIds.has(assetId)) {
    fail("duplicate_asset", "assetId", `duplicate assetId ${assetId}`, assetId);
  }

  const domainId = nonEmptyString(asset.domainId);
  const domain = domainId === null ? undefined : domains.get(domainId);
  if (domainId === null || domain === undefined) {
    fail("unknown_domain", "domainId", `unknown domain ${String(asset.domainId)}`, assetId);
  }

  const canonicalId = nonEmptyString(asset.canonicalId);
  if (canonicalId === null) {
    fail("missing_canonical_id", "canonicalId", "is required", assetId);
  }
  if (!canonicalId.startsWith(`package:${packageId}/`)) {
    fail(
      "invalid_canonical_id",
      "canonicalId",
      `must start with package:${packageId}/`,
      assetId
    );
  }
  if (canonicalIds.has(canonicalId)) {
    fail(
      "duplicate_canonical_id",
      "canonicalId",
      `duplicate canonicalId ${canonicalId}`,
      assetId
    );
  }

  const sourceRevision = nonEmptyString(asset.sourceRevision);
  if (sourceRevision === null) {
    fail("missing_source_revision", "sourceRevision", "is required", assetId);
  }
  if (!isOneOf(asset.authority, AUTHORITIES)) {
    fail("invalid_authority", "authority", "must be official, community or unknown", assetId);
  }
  if (asset.verification !== undefined && !isOneOf(asset.verification, VERIFICATIONS)) {
    fail(
      "invalid_verification",
      "verification",
      "must be verified, unverified or disputed",
      assetId
    );
  }
  const mediaType = asset.mediaType;
  if (mediaType !== "text/markdown" && mediaType !== "text/plain") {
    fail("invalid_media_type", "mediaType", "must be text/markdown or text/plain", assetId);
  }
  const path = asset.path === undefined ? undefined : nonEmptyString(asset.path);
  if (
    asset.path !== undefined &&
    (path === null || path === undefined || !isSafeRelativePath(path))
  ) {
    fail("invalid_path", "path", "must be a safe package-relative path", assetId);
  }
  const title = asset.title === undefined ? undefined : nonEmptyString(asset.title);
  if (asset.title !== undefined && title === null) {
    fail("invalid_title", "title", "must be a non-empty string", assetId);
  }
  const applicability = parseApplicability(asset.applicability, assetId);

  const content = typeof asset.content === "string" ? asset.content : null;
  if (content === null || content.trim().length === 0) {
    fail("empty_content", "content", "must be non-empty text", assetId);
  }

  assetIds.add(assetId);
  canonicalIds.add(canonicalId);

  const input: KnowledgeIngestionInput = {
    domain: {
      domainId: domain.domainId,
      ...(domain.title === undefined ? {} : { title: domain.title }),
      ...(domain.description === undefined ? {} : { description: domain.description }),
      authority: domain.authority,
      sourceProviderIds: [sourceProviderId],
    },
    source: {
      canonicalId,
      sourceProviderId,
      sourceRevision,
      fetchedAt,
      authority: asset.authority,
    },
    ...(title === null || title === undefined ? {} : { title }),
    content,
    contentMediaType: mediaType,
    ...(applicability === undefined ? {} : { applicability }),
    ...(asset.verification === undefined ? {} : { verification: asset.verification }),
  };
  return {
    assetId,
    ...(path === null || path === undefined ? {} : { path }),
    canonicalId,
    input,
  };
}

/**
 * Validates package declarations and maps them to L5.2 ingestion inputs.
 * Throws `KnowledgeAssetDeclarationError` on the first invalid declaration.
 * No IO and no provider call happen here.
 */
export function createKnowledgeAssetPlan(
  input: KnowledgeAssetPlanInput
): KnowledgeAssetPlan {
  const raw = asRecord(input, "input");
  const packageId = nonEmptyString(raw.packageId);
  if (packageId === null) {
    fail("invalid_package_id", "packageId", "must be a non-empty string");
  }
  const sourceProviderId = nonEmptyString(raw.sourceProviderId);
  if (sourceProviderId === null) {
    fail(
      "invalid_source_provider_id",
      "sourceProviderId",
      "must be a non-empty string"
    );
  }
  const fetchedAt = raw.fetchedAt;
  if (
    typeof fetchedAt !== "number" ||
    !Number.isSafeInteger(fetchedAt) ||
    fetchedAt < 0
  ) {
    fail("invalid_fetched_at", "fetchedAt", "must be a non-negative safe integer");
  }
  if (!Array.isArray(raw.domains)) {
    fail("invalid_domains", "domains", "must be an array");
  }
  if (!Array.isArray(raw.assets)) {
    fail("invalid_assets", "assets", "must be an array");
  }

  const domains = new Map<string, KnowledgeDomainDeclaration>();
  const domainDescriptors: KnowledgeDomainDescriptor[] = [];
  for (const value of raw.domains as readonly unknown[]) {
    const parsed = parseDomainDeclaration(value);
    if (domains.has(parsed.domainId)) {
      fail("duplicate_domain", "domainId", `duplicate domainId ${parsed.domainId}`);
    }
    const declaration: KnowledgeDomainDeclaration = {
      domainId: parsed.domainId,
      ...(parsed.title === undefined ? {} : { title: parsed.title }),
      ...(parsed.description === undefined ? {} : { description: parsed.description }),
      authority: parsed.authority,
    };
    domains.set(parsed.domainId, declaration);
    domainDescriptors.push({
      ...declaration,
      sourceProviderIds: [sourceProviderId],
    });
  }

  const assetIds = new Set<string>();
  const canonicalIds = new Set<string>();
  const context: PlanContext = {
    packageId,
    sourceProviderId,
    fetchedAt,
    domains,
    assetIds,
    canonicalIds,
  };
  const entries = (raw.assets as readonly unknown[]).map((value) =>
    buildEntry(value, context)
  );

  return {
    packageId,
    sourceProviderId,
    fetchedAt,
    domains: domainDescriptors,
    entries,
  };
}

export type KnowledgeAssetApplyMode = "ingest" | "update";

export interface KnowledgeAssetApplyInput {
  readonly provider: KnowledgeIngestionProvider;
  readonly plan: KnowledgeAssetPlan;
  readonly mode: KnowledgeAssetApplyMode;
  readonly context: DomainCallContext;
}

export interface KnowledgeAssetApplyItem {
  readonly assetId: string;
  readonly result: KnowledgeIngestionResult;
}

export interface KnowledgeAssetApplyReport {
  readonly mode: KnowledgeAssetApplyMode;
  readonly items: readonly KnowledgeAssetApplyItem[];
}

export class KnowledgeAssetApplyError extends Error {
  readonly assetId: string;
  readonly mode: KnowledgeAssetApplyMode;
  readonly completed: readonly KnowledgeAssetApplyItem[];

  constructor(
    assetId: string,
    mode: KnowledgeAssetApplyMode,
    completed: readonly KnowledgeAssetApplyItem[],
    cause: unknown
  ) {
    super(`knowledge asset ${assetId} could not be applied with ${mode}`, {
      cause,
    });
    this.name = "KnowledgeAssetApplyError";
    this.assetId = assetId;
    this.mode = mode;
    this.completed = completed;
  }
}

/**
 * How far the current entry got when cancellation was observed.
 * `unknown` means the provider call started and may have committed a change;
 * `not_dispatched` means no call was made for that entry.
 */
export type KnowledgeAssetApplyCancellationState = "not_dispatched" | "unknown";

export class KnowledgeAssetApplyCancelledError extends Error {
  readonly mode: KnowledgeAssetApplyMode;
  readonly completed: readonly KnowledgeAssetApplyItem[];
  readonly currentAssetId: string;
  readonly currentState: KnowledgeAssetApplyCancellationState;

  constructor(input: {
    readonly mode: KnowledgeAssetApplyMode;
    readonly completed: readonly KnowledgeAssetApplyItem[];
    readonly currentAssetId: string;
    readonly currentState: KnowledgeAssetApplyCancellationState;
    readonly cause: unknown;
  }) {
    super(
      `knowledge asset apply cancelled at ${input.currentAssetId} (${input.currentState})`,
      { cause: input.cause }
    );
    // Keep the platform's cancellation name so existing abort handling still
    // recognizes this as a cancellation, while `instanceof` exposes progress.
    this.name = "AbortError";
    this.mode = input.mode;
    this.completed = input.completed;
    this.currentAssetId = input.currentAssetId;
    this.currentState = input.currentState;
  }
}

function isAborted(signal: AbortSignal | undefined): signal is AbortSignal {
  return signal?.aborted === true;
}

function cancellationError(input: {
  readonly signal: AbortSignal;
  readonly mode: KnowledgeAssetApplyMode;
  readonly completed: readonly KnowledgeAssetApplyItem[];
  readonly currentAssetId: string;
  readonly currentState: KnowledgeAssetApplyCancellationState;
}): KnowledgeAssetApplyCancelledError {
  return new KnowledgeAssetApplyCancelledError({
    mode: input.mode,
    completed: input.completed,
    currentAssetId: input.currentAssetId,
    currentState: input.currentState,
    cause: input.signal.reason,
  });
}

/**
 * Applies every planned entry with the explicitly selected L5.2 operation.
 * Stops at the first failure (or cancellation) and reports the already
 * completed entries; an entry that was not dispatched is never reported as
 * complete.
 */
export async function applyKnowledgeAssetPlan(
  input: KnowledgeAssetApplyInput
): Promise<KnowledgeAssetApplyReport> {
  const mode = input.mode;
  if (mode !== "ingest" && mode !== "update") {
    throw new TypeError("mode must be ingest or update");
  }
  const provider = input.provider;
  if (
    typeof provider !== "object" ||
    provider === null ||
    typeof provider.ingest !== "function" ||
    typeof provider.update !== "function"
  ) {
    throw new TypeError("provider must implement ingest and update");
  }
  const signal = input.context.signal;
  const items: KnowledgeAssetApplyItem[] = [];
  for (const entry of input.plan.entries) {
    if (isAborted(signal)) {
      throw cancellationError({
        signal,
        mode,
        completed: items.slice(),
        currentAssetId: entry.assetId,
        currentState: "not_dispatched",
      });
    }
    let result: KnowledgeIngestionResult;
    try {
      result =
        mode === "ingest"
          ? await provider.ingest(entry.input, input.context)
          : await provider.update(entry.input, input.context);
    } catch (error) {
      // A caller cancellation is a cancellation, not a provider failure. The
      // current entry may have committed before the provider observed the
      // abort, so it is reported as unknown rather than as not dispatched.
      if (isAborted(signal)) {
        throw cancellationError({
          signal,
          mode,
          completed: items.slice(),
          currentAssetId: entry.assetId,
          currentState: "unknown",
        });
      }
      throw new KnowledgeAssetApplyError(entry.assetId, mode, items.slice(), error);
    }
    items.push({ assetId: entry.assetId, result });
  }
  return { mode, items };
}
