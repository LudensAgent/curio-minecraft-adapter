/**
 * B12 Base Skill entry.
 *
 * Package declarations are parsed into exact L6 inputs, the builtin templates
 * implement bounded B05 operations, the trusted plan binds them to exact L6
 * registrations, and the manual projection feeds B11. Nothing in this entry
 * constructs a Registry, connects to Minecraft, performs I/O, ingests a
 * manual, publishes a release or executes a Skill at import time.
 */

export {
  assertMinecraftBaseManifestConsistency,
  parseMinecraftBaseDeclaration,
} from "./declaration.ts";
export type {
  MinecraftBaseDeclarationAsset,
  MinecraftBaseDeclarationContext,
  MinecraftBaseManifestBaseSkillEntry,
  MinecraftBaseManifestView,
  ParsedMinecraftBaseDeclaration,
} from "./declaration.ts";
export { MinecraftBaseDeclarationError } from "./validation.ts";
export type { MinecraftBaseDeclarationErrorCode } from "./validation.ts";

export {
  MinecraftBaseRevisionError,
  minecraftBaseDefinitionIdentity,
  minecraftBaseProviderRegistrationRevision,
} from "./revision.ts";
export type {
  MinecraftBaseDefinitionIdentity,
  MinecraftBaseRegistrationRevisionInput,
  MinecraftBaseRevisionErrorCode,
} from "./revision.ts";

export {
  MinecraftBaseContractError,
  createMinecraftBaseContractResolver,
} from "./contracts.ts";
export type { MinecraftBaseContractErrorCode } from "./contracts.ts";

export {
  MinecraftBaseTemplateInputError,
  createMinecraftBaseTemplates,
} from "./templates.ts";
export type {
  MinecraftBaseEffectSemantic,
  MinecraftBaseStatusSemantic,
  MinecraftBaseTemplate,
  MinecraftBaseTemplateBody,
  MinecraftBaseTemplateSemantics,
} from "./templates.ts";

export {
  MinecraftBaseBindingError,
  createMinecraftBaseImplementations,
  planMinecraftBaseBindings,
} from "./binding.ts";
export type {
  MinecraftBaseBinding,
  MinecraftBaseBindingErrorCode,
  MinecraftBaseBindingPlanInput,
} from "./binding.ts";

export {
  MinecraftBaseRegistrationError,
  applyMinecraftBaseRegistrations,
  planMinecraftBaseRegistrations,
  recordMinecraftBaseValidation,
} from "./registration.ts";
export type {
  MinecraftBaseRegisteredEntry,
  MinecraftBaseRegistrationApplyInput,
  MinecraftBaseRegistrationApplyReport,
  MinecraftBaseRegistrationDecision,
  MinecraftBaseRegistrationErrorCode,
  MinecraftBaseRegistrationPlanInput,
  MinecraftBaseRegistrationPlanItem,
  MinecraftBaseSatisfiedEntry,
  MinecraftBaseValidationInput,
  MinecraftBaseValidationReport,
} from "./registration.ts";

export {
  MinecraftBaseManualError,
  planMinecraftBaseManuals,
  projectMinecraftBaseManualDescriptor,
} from "./manual.ts";
export type {
  MinecraftBaseManualEntryInput,
  MinecraftBaseManualErrorCode,
  MinecraftBaseManualPlan,
  MinecraftBaseManualPlanInput,
} from "./manual.ts";
