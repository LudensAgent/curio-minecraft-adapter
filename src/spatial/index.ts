/**
 * B08 spatial facts entry.
 *
 * This subpath is separate from the core adapter entry so consumers that do
 * not opt into spatial memory do not load the SQLite backend or the L5.4
 * contract artifacts. The exported port is the frozen L5.4 `SpatialFactsPort`.
 */

export {
  COVERAGE_GRID_LEGEND,
  DEFAULT_COVERAGE_CELL_SIZE,
  DEFAULT_COVERAGE_RADIUS_BLOCKS,
  MAX_COVERAGE_SPAN_BLOCKS,
  formatObservedCoverageSummary,
  queryObservedCoverage,
  summarizeObservedBoxCoverage,
  type MinecraftSpatialCoverageBounds,
  type MinecraftSpatialCoverageGap,
  type MinecraftSpatialCoverageResult,
  type ObservedBoxCoverageSummary,
  type QueryObservedCoverageOptions,
} from "./coverage.ts";
export {
  createPartitionSummaryIndex,
  digestResidentSection,
  digestSqliteSectionPayload,
  MINECRAFT_SPATIAL_RECALL_VOCABULARY,
  type MinecraftReadPartitionSummariesQuery,
  type MinecraftReadPartitionSummariesResult,
  type MinecraftSpatialPartitionSummary,
  type MinecraftSpatialRecallConcept,
  type MinecraftSpatialRecallPredicate,
  type PartitionSummaryIndex,
} from "./partition-summaries.ts";
export {
  createMinecraftSpatialMemory,
  type CreateMinecraftSpatialMemoryOptions,
  type MinecraftSpatialActionIngestOptions,
  type MinecraftSpatialAnchorFact,
  type MinecraftSpatialMarkPlaceAction,
  type MinecraftSpatialMarkPlaceWriteRequest,
  type MinecraftSpatialMarkPlaceWriteResult,
  type MinecraftSpatialMemory,
  type MinecraftRecentlyQueriedResource,
  type MinecraftRememberedEndCrystal,
} from "./memory.ts";
export type {
  MinecraftCorridorBlockedReason,
  MinecraftCorridorEntryFact,
  MinecraftCorridorProximityFact,
  MinecraftCorridorRelayPlan,
  MinecraftNavigationSpatialPort,
  MinecraftRouteArrival,
  MinecraftRouteBoundary,
  MinecraftRouteBoundaryStatus,
  MinecraftRouteCorridor,
  MinecraftRouteDependency,
  MinecraftRouteFrontierCandidate,
  MinecraftRouteFrontierRequest,
  MinecraftRouteFrontierResult,
  MinecraftRouteFrontierScan,
  MinecraftRouteHazard,
  MinecraftRouteMovementKind,
  MinecraftRoutePreparation,
  MinecraftRoutePrefix,
  MinecraftRouteSearchBudget,
  MinecraftRouteSearchRequest,
  MinecraftRouteSearchResult,
  MinecraftRouteSearchStats,
  MinecraftRouteSearchStatus,
  MinecraftRouteSectionKey,
  MinecraftRouteTransition,
  MinecraftRouteTransitionReason,
  MinecraftRouteTransitionRequest,
  MinecraftRouteTransitionStatus,
  MinecraftRouteTransitionVerdict,
  MinecraftRouteVec3,
} from "./navigation-types.ts";
export {
  MINECRAFT_SPATIAL_BACKEND,
  MINECRAFT_SPATIAL_FRAME_ID,
  MINECRAFT_SPATIAL_FRAME_REVISION,
  MINECRAFT_SPATIAL_GAME_ID,
  MINECRAFT_SPATIAL_PACKAGE_ID,
  MINECRAFT_SPATIAL_PROVIDER_ID,
  MINECRAFT_SPATIAL_SOURCE_ID,
  MinecraftSpatialError,
  type MinecraftSpatialContainerAnchorPage,
  type MinecraftSpatialContainerAnchorView,
  type MinecraftSpatialContainerIngestReport,
  type MinecraftSpatialDiagnostics,
  type MinecraftSpatialErrorCode,
  type MinecraftSpatialIngestRejection,
  type MinecraftSpatialIngestRejectionCode,
  type MinecraftSpatialIngestReport,
  type MinecraftSpatialMemoryConfig,
  type MinecraftSpatialResidencyConfig,
  type MinecraftSpatialWorldConfig,
} from "./types.ts";

// Contract types consumers need to call the port. They are re-exported rather
// than redefined so the adapter cannot drift from the frozen L5.4 surface.
export type {
  SpatialChangeBatch,
  SpatialChangeListener,
  SpatialDescribeQuery,
  SpatialDescribeResult,
  SpatialFactsContext,
  SpatialFactsPort,
  SpatialReadLimits,
  SpatialReadWindowQuery,
  SpatialReadWindowResult,
  SpatialRefValidation,
  SpatialScope,
  SpatialSubscription,
  SpatialValidateRefsQuery,
  SpatialValidateRefsResult,
  SpatialWorldBinding,
} from "@ludensagent/cognitive-resources/spatial/contracts";
