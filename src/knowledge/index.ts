/**
 * B11 knowledge seam.
 *
 * Package assets become explicit L5.2 ingestion inputs; operation manuals are
 * deterministic projections of real Base contract descriptors. Nothing in
 * this entry constructs a backend, registers a provider, performs IO, or runs
 * a game action.
 */

export {
  KnowledgeAssetApplyCancelledError,
  KnowledgeAssetApplyError,
  KnowledgeAssetDeclarationError,
  applyKnowledgeAssetPlan,
  createKnowledgeAssetPlan,
} from "./assets.ts";
export type {
  KnowledgeApplicabilityDeclaration,
  KnowledgeAssetApplyCancellationState,
  KnowledgeAssetApplyInput,
  KnowledgeAssetApplyItem,
  KnowledgeAssetApplyMode,
  KnowledgeAssetApplyReport,
  KnowledgeAssetDeclaration,
  KnowledgeAssetDeclarationErrorCode,
  KnowledgeAssetIngestionEntry,
  KnowledgeAssetInput,
  KnowledgeAssetPlan,
  KnowledgeAssetPlanInput,
  KnowledgeDomainDeclaration,
} from "./assets.ts";
export { DeclarationError } from "./validation.ts";
export {
  BLOCKED_BY_B12_CONTRACT,
  OperationManualError,
  generateOperationManual,
  operationManualCanonicalId,
  operationManualFreshness,
  operationManualSourceRevision,
  planOperationManuals,
} from "./manual.ts";
export type {
  BaseOperationEffectKey,
  BaseOperationInputField,
  BaseOperationManualDescriptor,
  BaseOperationStatusSemantic,
  DeferredOperationManual,
  GeneratedOperationManual,
  OperationManualCatalogEntry,
  OperationManualPlan,
  OperationManualPlanInput,
} from "./manual.ts";
