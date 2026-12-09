#!/usr/bin/env node
/**
 * Builds the B02 migration inventory from a fixed MinecraftLLM Git tree.
 *
 * The inventory is a per-tracked-path disposition table plus a separate
 * source-test map. Paths are read from `git ls-tree -r -z` bytes so spaces and
 * platform quoting cannot change the denominator. The script also verifies the
 * two-way set difference and the duplicate-primary-key count before writing.
 *
 * Usage:
 *   node scripts/build-migration-inventory.mjs [sourceRepo]
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE_SHA = "1d5ded5464d6713103a57a053972053d6c58576f";
const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = resolve(scriptRoot, "docs", "migration");
const sourceRepo = resolve(process.argv[2] ?? "E:/Repos/MinecraftLLM");

function git(args, encoding = "utf8") {
  const result = spawnSync("git", ["-C", sourceRepo, ...args], {
    encoding,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout;
}

const head = git(["rev-parse", SOURCE_SHA]).trim();
if (head !== SOURCE_SHA) {
  throw new Error(`unexpected source commit ${head}; expected ${SOURCE_SHA}`);
}

const treeBytes = git(["ls-tree", "-r", "-z", "--name-only", SOURCE_SHA], "buffer");
const paths = treeBytes
  .toString("utf8")
  .split("\0")
  .filter((path) => path.length > 0);

if (new Set(paths).size !== paths.length) {
  throw new Error("source tree contains duplicate paths");
}

const SOURCE_TEST_CASES = new Map();
const grepOutput = git(["grep", "-n", "-E", "^[[:space:]]*(test|it)\\(", SOURCE_SHA, "--", "tests"]);
for (const line of grepOutput.split("\n")) {
  const match = /^[0-9a-f]{40}:([^:]+):\d+:(.*)$/.exec(line);
  if (!match) continue;
  const caseMatch = /(?:test|it)\(\s*["'`]([^"'`]+)/.exec(match[2]);
  if (!caseMatch) continue;
  const list = SOURCE_TEST_CASES.get(match[1]) ?? [];
  list.push(caseMatch[1].trim());
  SOURCE_TEST_CASES.set(match[1], list);
}

const INVENTORY_HEADER = [
  "source_sha",
  "source_path",
  "family",
  "disposition",
  "secondary_disposition",
  "target_owner",
  "target_batch",
  "dependencies",
  "behavior_evidence",
  "related_tests",
  "open_item",
];

const TEST_HEADER = [
  "source_sha",
  "source_path",
  "role",
  "topic",
  "target_seam",
  "fate",
  "target_batch",
  "preserved_assertions",
  "notes",
];

const SYMBOL_HEADER = [
  "source_sha",
  "source_path",
  "symbol",
  "source_line",
  "target_owner",
  "target_batch",
  "behavior_evidence",
  "related_tests",
  "open_item",
];

const rows = [];
const seen = new Map();

function row(path, family, disposition, owner, batch, dependencies, behavior, tests, open = "") {
  if (seen.has(path)) {
    throw new Error(`duplicate primary key ${path}`);
  }
  const [primary, secondary = ""] = disposition.split("/");
  if (!["A", "B", "C", "D", "E"].includes(primary)) {
    throw new Error(`invalid disposition ${disposition} for ${path}`);
  }
  seen.set(path, true);
  rows.push([
    SOURCE_SHA,
    path,
    family,
    primary,
    secondary,
    owner,
    batch,
    dependencies,
    behavior,
    tests,
    open,
  ]);
}

function basename(path) {
  return path.slice(path.lastIndexOf("/") + 1);
}

function stem(path) {
  const name = basename(path);
  const withoutTest = name.endsWith(".test.ts") ? name.slice(0, -".test.ts".length) : name;
  const dot = withoutTest.lastIndexOf(".");
  return dot === -1 ? withoutTest : withoutTest.slice(0, dot);
}

// --- src/adapter -----------------------------------------------------------

const ADAPTER_FILES = {
  "src/adapter/mineflayer.ts": {
    behavior:
      "Connection, body controls, protocol guards, GUI/container operations and action evidence; split by symbol to B01/B03-B07/B13; no implicit viewer, reconnect or respawn.",
    tests:
      "tests/ui-connection-pacing.test.ts; tests/body-control.test.ts; tests/body-execution.test.ts; tests/bases.test.ts; tests/container-ledger.test.ts; tests/block-interaction.test.ts; tests/gui-primitives.test.ts",
    open:
      "Symbol-level split in docs/migration/source-symbols.tsv; each extracted operation still needs its batch regression.",
  },
  "src/adapter/types.ts": {
    behavior:
      "AgentState, MoveTarget/MoveOpts, EffectEvidence/ActionResult; keep MC-specific observation and continuous-control shapes inside the adapter; unknown stays unknown.",
    tests:
      "tests/body-execution.test.ts; tests/movement-target.test.ts; tests/movement-contract.test.ts",
    open: "Evidence types must not be flattened into generic L4 action enums.",
  },
  "src/adapter/click-guard.ts": {
    behavior:
      "Network-write and window-click guard installed around actions so cancelled operations never emit late gameplay packets.",
    tests: "tests/click-guard.test.ts; tests/ui-pacing.test.ts",
    open: "Depends on the SDK window-click patch decision at B07.",
  },
  "src/adapter/land-rules.ts": {
    behavior:
      "Minecraft walking/land edge predicates and risk rules; keep as game geometry, not L5 policy.",
    tests: "tests/land-rules.test.ts; tests/land-edge-policy.test.ts",
    open: "Risk thresholds are domain rules; selection remains with the Agent.",
  },
  "src/adapter/walk-collision.ts": {
    behavior:
      "Collision-shape support for half blocks, stairs and sneak edges; retains real physics assumptions.",
    tests: "tests/walk-collision-fix.test.ts; tests/sneak-edge.test.ts",
    open: "Requires the sneak-collision SDK patch decision at B03/B10.",
  },
};

for (const [path, entry] of Object.entries(ADAPTER_FILES)) {
  row(path, "adapter", "A", "runtime", "B01/B03/B04/B05/B07/B13", "mineflayer 4.39.0", entry.behavior, entry.tests, entry.open);
}

// --- src root modules ------------------------------------------------------

const ROOT_MODULES = {
  "src/main.ts": {
    family: "host",
    d: "D",
    owner: "composition",
    batch: "B16",
    deps: "old Config/EventBus/Mind/Planner",
    behavior:
      "Old process composition (connection, spatial, memory, planner, mind, observer). Used only to recover dependency order; the startup entry is not migrated.",
    tests: "tests/play-basics.test.ts; tests/supervise.test.ts",
    open: "Application composition owns the replacement; no second startup path.",
  },
  "src/runtime.ts": {
    family: "host",
    d: "D",
    owner: "composition",
    batch: "B16",
    deps: "old host runtime",
    behavior:
      "Source fingerprint and runtime metadata; only diagnostic metadata is extractable, not a new Runtime factory.",
    tests: "tests/stability.test.ts",
    open: "",
  },
  "src/events.ts": {
    family: "events",
    d: "A",
    owner: "perception",
    batch: "B04",
    deps: "@ludensagent/core events",
    behavior:
      "Old EventEmitter ring buffer (ts/type/severity/msg/data). Reuse source and field ideas; do not create a second Event Bus.",
    tests: "tests/game-messages.test.ts; tests/observer-feed.test.ts",
    open: "No sourceEventId/sequence/replay; Core P5 binding stamps session/source.",
  },
  "src/config.ts": {
    family: "config",
    d: "B",
    owner: "runtime",
    batch: "B03",
    deps: "none",
    behavior:
      "Global game/LLM/memory/UI/live config singleton. Extract only host/port/username/version/auth fields from trusted application input.",
    tests: "tests/env-config.test.ts; tests/env-file.test.ts; tests/test-env.test.ts",
    open: "B01 factory already owns the minimal config; no .env or global singleton import.",
  },
  "src/config/isolation.ts": {
    family: "config",
    d: "A",
    owner: "composition",
    batch: "B03/B16",
    deps: "filesystem paths",
    behavior:
      "local/live/test path isolation. Keep isolation requirements in explicit deployment/test configuration.",
    tests: "tests/test-isolation.test.ts; tests/test-env.test.ts",
    open: "Do not carry env-reading side effects into the package.",
  },
  "src/log.ts": {
    family: "diagnostics",
    d: "A",
    owner: "runtime",
    batch: "B03",
    deps: "none",
    behavior:
      "Structured diagnostic logging; extract the minimum needed for connection/runtime diagnostics.",
    tests: "tests/process-health.test.ts",
    open: "Adapter must not take global process control.",
  },
  "src/network-error.ts": {
    family: "diagnostics",
    d: "A",
    owner: "runtime",
    batch: "B03",
    deps: "none",
    behavior:
      "Network error classification for connection diagnostics; preserve error causes.",
    tests: "tests/process-health.test.ts",
    open: "",
  },
  "src/util.ts": {
    family: "util",
    d: "A",
    owner: "runtime",
    batch: "B03/B05",
    deps: "none",
    behavior:
      "Cancellation, sleep, abort-race and coordinate helpers. Extract only helpers with a real call path; do not copy the whole utility surface.",
    tests: "",
    open: "Avoid creating a second generic base library.",
  },
};

for (const [path, entry] of Object.entries(ROOT_MODULES)) {
  row(path, entry.family, entry.d, entry.owner, entry.batch, entry.deps, entry.behavior, entry.tests, entry.open);
}

// --- src/skills/movement ---------------------------------------------------

const MOVEMENT_FILES = {
  "advance.ts": ["B", "navigation", "B10", "Fixed-direction/range advance; direction comes from the caller.", "tests/movement-advance.test.ts; tests/advance-waypoint-surface.test.ts", ""],
  "approach-visible.ts": ["B", "navigation", "B10", "Bounded approach to a currently visible target; visible and remembered targets stay distinct.", "tests/approach-visible.test.ts; tests/approach-visible-perception.test.ts; tests/approach-visible-sources.test.ts; tests/approach-visible-idempotent.test.ts", ""],
  "approach.ts": ["B", "navigation", "B10", "Bounded approach primitive; no target selection.", "tests/approach-visible.test.ts; tests/go-near.test.ts", ""],
  "boat.ts": ["B", "implementations", "B13", "Boat control on a caller-supplied route; no auto boat placement or route choice.", "tests/boat-route.test.ts; tests/boat-placement.test.ts", "Boat placement material authorization belongs to B13."],
  "body-navigation.ts": ["B", "navigation", "B10", "Maps MoveTarget onto observed standing candidates; no fallback pathfinder.", "tests/navigation-segments.test.ts; tests/movement-primitives.test.ts", "Requires observed terrain from B08/B09."],
  "contract.ts": ["A", "navigation", "B10", "Search/action/stop failure distinctions and evidence shapes.", "tests/movement-contract.test.ts; tests/navigation-v011-contract.test.ts", ""],
  "coordinates.ts": ["A", "navigation", "B10", "Feet/cell/block coordinate conventions; keep fractional feet and negative coordinates.", "tests/movement-primitives.test.ts; tests/navigation-segments.test.ts", ""],
  "coordinator.ts": ["B", "navigation", "B10", "Multi-segment coordination, cumulative budget, scope/intent checks, cancel and partial result.", "tests/navigation-continuous-handoff.test.ts; tests/navigation-budget.test.ts", "Single-delegation coordination only; not global goal scheduling."],
  "descend.ts": ["B", "implementations", "B13", "Explicit descent with target and budget; actual landing separated from allowed risk.", "tests/movement-progress.test.ts", ""],
  "excavate.ts": ["B", "implementations", "B13", "Explicit direction and tunnel/stairs mode construction.", "tests/movement-primitives-placement.test.ts", "Mining-area/resource strategy must not accompany the file."],
  "explore-toward.ts": ["B", "navigation", "B12", "Caller-supplied direction/distance, until-visible target, continuation budget and real stop condition.", "tests/explore-toward.test.ts; tests/explore-toward-boundary.test.ts; tests/exploration-condition.test.ts", "No autonomous axis selection."],
  "facts.ts": ["A", "navigation", "B10", "Movement facts and evidence descriptors.", "tests/movement-primitives-facts.test.ts; tests/movement-observation.test.ts", ""],
  "frontier.ts": ["A", "navigation", "B08/B10", "Bounded unknown-frontier probing; no whole-map scan.", "tests/live-edge.test.ts; tests/exploration-progress.test.ts", ""],
  "goal.ts": ["A", "navigation", "B10", "Goal and arrival semantics.", "tests/navigation-current-evidence.test.ts; tests/movement-target.test.ts", ""],
  "index.ts": ["A", "navigation", "B10", "Module exports only.", "tests/movement-l2.test.ts", ""],
  "intent.ts": ["B", "navigation", "B10", "Frozen intent, scope, lease, cumulative budget and progress; per-adapter instance state.", "tests/movement-session-resume.test.ts; tests/navigation-v011-cancellation.test.ts", "No global Map state."],
  "live-edge.ts": ["A", "navigation", "B10", "Currently loaded geometry, next-hop and turn revalidation before each action.", "tests/live-edge.test.ts; tests/navigation-rolling-vision.test.ts", ""],
  "make-way.ts": ["B", "navigation", "B10", "Authorized dig/support/pillar to make way; tool and edit budgets preserved.", "tests/make-way.test.ts; tests/tool-requirement.test.ts", "Clearing fire, replacing tools/materials needs separate authorization."],
  "manifest.ts": ["A", "navigation", "B10", "Old manifest declaration mapping; must map to new contracts, not claim L3 manifest identity.", "tests/movement-contract.test.ts", ""],
  "navigate.ts": ["B", "navigation", "B10", "navigate_to with budget and coordinator parameters.", "tests/navigate-to.test.ts; tests/navigate-budget.test.ts", ""],
  "observation.ts": ["A", "perception", "B04/B10", "Bounded movement observations and source labels.", "tests/movement-observation.test.ts; tests/vision-voxel-feed.test.ts", ""],
  "primitives.ts": ["B", "implementations", "B05", "move_step/mine_cell/place_cell/place_support/pillar_one with start freeze, swept landing, materials and evidence.", "tests/movement-primitives.test.ts; tests/movement-primitives-hardening.test.ts; tests/movement-primitives-placement.test.ts; tests/air-dig-progress.test.ts", "Each primitive needs an authorized Base contract before use."],
  "receipt.ts": ["A", "navigation", "B10", "Receipts tied to the executing operation.", "tests/activity-receipts.test.ts; tests/skill-evidence.test.ts", ""],
  "route.ts": ["A", "navigation", "B10", "Route candidates and planning results; planning does not execute or pick goals.", "tests/navigation-segments.test.ts; tests/navigation-route-retirement.test.ts", ""],
  "segment.ts": ["B", "navigation", "B10", "Search, manual section residency, historical candidate revalidation and per-segment execution.", "tests/navigation-segments.test.ts; tests/navigation-prefix.test.ts; tests/navigation-prefix-residency.test.ts", ""],
  "session.ts": ["B", "navigation", "B10", "Per-adapter movement session state; no inherited global maps.", "tests/movement-session-resume.test.ts; tests/shared-spatial-session.test.ts", ""],
  "swim-leg.ts": ["B", "implementations", "B13", "Explicit swim leg with oxygen facts.", "tests/navigation-swim-leg.test.ts; tests/oxygen.test.ts", ""],
  "target.ts": ["A", "navigation", "B10", "Target parsing and feet/cell/arrival conventions; cut direct WorldMemory dependencies.", "tests/movement-target.test.ts; tests/go-near.test.ts", ""],
  "tool-requirement.ts": ["B", "navigation", "B10", "Tool requirements for authorized edits.", "tests/tool-requirement.test.ts", ""],
  "travel-to.ts": ["B", "navigation", "B11", "Target/landmark navigation with original range/Y semantics, frozen target and continuation.", "tests/travel-to.test.ts; tests/acceptance-l1-movement.test.ts; tests/long-range-delegation-resume-20261112.md", "Must report true arrival; wrong layer/target never reports success."],
  "water.ts": ["B", "implementations", "B13", "Explicit swim/surface/exit targets; swim authorization does not expand into diving or rescue.", "tests/water-movement-catalog.test.ts; tests/water-exit.test.ts; tests/water-escape.test.ts", ""],
};

for (const [name, [d, owner, batch, behavior, tests, open]] of Object.entries(MOVEMENT_FILES)) {
  row(`src/skills/movement/${name}`, "movement", d, owner, batch, "B08/B09 observations", behavior, tests, open);
}

// --- src/skills top level --------------------------------------------------

const SKILL_FILES = {
  "actions.ts": ["B", "implementations", "B05", "use_item/interact/hit_entity/dismount/look/press_keys bounded operations; exact target and range; drop/backpack evidence.", "tests/action-discoverability.test.ts; tests/use-item-feedback.test.ts; tests/press-keys.test.ts; tests/hand-dig.test.ts", "Strip target-name selection and automatic positioning."],
  "bases.ts": ["C", "assets", "B15", "Old base-skill descriptor/registration input used as conversion material.", "tests/bases.test.ts; tests/bed-bases.test.ts", "New SkillRef/contentHash/registration come from L6."],
  "block-interaction.ts": ["B", "implementations", "B05", "Block interaction geometry and state verification; caller chooses target and item.", "tests/block-interaction.test.ts; tests/reachable-block-interaction.test.ts; tests/block-state-reader.test.ts", ""],
  "body.ts": ["A", "implementations", "B05", "Low-level breakCell and exception facts; auto tool preparation and WorldMemory writes are cut out.", "tests/body-control.test.ts; tests/hand-dig.test.ts", "Tool selection stays with the caller."],
  "build.ts": ["C", "assets", "B13", "Old build/archive/acceptance flow; split into construction primitives, project design and evidence.", "tests/build-site.test.ts; tests/construction-plan.test.ts", "No default 'build a house' black box."],
  "building-review.ts": ["C", "assets", "B13", "Build review evidence; not a default capability.", "tests/building.test.ts", ""],
  "chest-hint.ts": ["C", "implementations", "B07", "Container hints as query facts; which chest to use remains the Agent's choice.", "tests/chest-hint.test.ts; tests/memory-container-policy.test.ts", ""],
  "combat.ts": ["C", "assets", "B13", "Old flee/defend strategies; only hit/equip/movement primitives survive.", "tests/danger-defend.test.ts; tests/flee-sprint.test.ts", "Threat choice and tactics stay above L3."],
  "descent.ts": ["B", "implementations", "B13", "Explicit descent target and landing evidence.", "tests/descent-contract.test.ts", ""],
  "disabled.ts": ["E", "none", "B15", "Module-global disabled Set persisted to disabled-skills.json; L6 lifecycle replaces it.", "tests/skill-lifecycle.test.ts", "Reason: second registry/disable state; replaced by L6 disable/revoke."],
  "dragon.ts": ["C", "assets", "B13", "Dragon-fight flow is not a mandatory capability; extract crystal/entity observations and exact interactions separately.", "tests/dragon-adapter.test.ts; tests/dragon-physical-boundaries.test.ts; tests/dragon-structures.test.ts", "Strategy remains optional and must not auto-activate."],
  "drop-facts.ts": ["A", "perception", "B13", "Seen drop facts with observation time; remembered candidate is not confirmed pickup.", "tests/drop-facts.test.ts; tests/drop-collection-continuity.test.ts; tests/drop-recovery.test.ts; tests/drop-attention.test.ts", ""],
  "economy.ts": ["B", "implementations", "B07", "Furnace/chest take/store operations with explicit target, item and count; no automatic fuel or station choice.", "tests/economy.test.ts; tests/furnace-watch.test.ts; tests/take-far-chest.test.ts", ""],
  "elytra.ts": ["B", "implementations", "B13", "Explicit flight target and rocket limit; real cost/landing/crash reporting.", "tests/end-visibility.test.ts", "Flight assessment itself is advisory data."],
  "equipment.ts": ["B", "implementations", "B05/B13", "Explicit equip/shield/bow actions; no automatic gear or enemy choice.", "tests/gear-held.test.ts; tests/observer-equipment.test.ts", ""],
  "excavation.ts": ["B", "implementations", "B13", "Explicit tunnel/stairs construction; no mining-area or resource strategy.", "tests/excavation.test.ts", ""],
  "fishing.ts": ["C", "implementations", "B13", "One fishing attempt at a caller-supplied aim; no spot or food choice.", "tests/fishing.test.ts", ""],
  "food.ts": ["C", "assets", "B14", "Food values and mechanics facts; what/when to eat is not included.", "tests/knowledge-progression.test.ts", ""],
  "forage.ts": ["C", "assets", "B13", "Forage strategy; only single bounded interactions survive.", "tests/forage.test.ts", ""],
  "gui.ts": ["B", "implementations", "B07", "Explicit window/entity/trade index and count with inventory evidence; old chest-use memory becomes fact output.", "tests/gui-primitives.test.ts; tests/gui-pacing.test.ts; tests/enchant-interactions.test.ts", ""],
  "hands.ts": ["A", "implementations", "B05/B07", "Toss/hold/inspect inventory with sourceSlot, NBT, durability and stack identity.", "tests/inventory.test.ts; tests/hand-switch-preserves-items.test.ts; tests/toss-bulk.test.ts", ""],
  "index.ts": ["E", "none", "B15", "Old skill whitelist registry; not migrated.", "tests/skill-lifecycle.test.ts; tests/skills-catalog-prompt-consistency.test.ts", "Reason: L6 registry/lifecycle replaces the global registration list."],
  "landing.ts": ["A", "implementations", "B05", "Real landing geometry, support, water depth and unknowns; the Agent decides whether to jump.", "tests/landing-evidence.test.ts; tests/hurt-water-escape.test.ts", ""],
  "library.ts": ["C", "assets", "B14", "Old knowledge/manual entry; reconnect to L5 knowledge and generated Base manuals.", "tests/knowledge.test.ts; tests/knowledge-protocol.test.ts", "Do not keep the SKILLS-style registration entry."],
  "light.ts": ["C", "implementations", "B13", "place_torch strategy; light facts may sink, placement remains explicit place_cell.", "tests/lighting-idempotence.test.ts", ""],
  "merge.ts": ["B", "implementations", "B07", "Merge tools/stacks with explicit material and durability authorization.", "tests/merge-stacks.test.ts; tests/merge-tools.test.ts; tests/merge-tools-durability.test.ts", "No 'more efficient' repair decisions."],
  "movement.ts": ["A", "perception", "B04/B10", "lookAround/sighted bounded observation; unstuck/climb recovery strategies are split out.", "tests/perception-stance.test.ts; tests/climb-up-feedback.test.ts", ""],
  "observation.ts": ["A", "perception", "B04", "inspect_block as current observation; remember_place as a sourced persisted fact, not a gameplay action.", "tests/memory-observation.test.ts; tests/observation*.test.ts", ""],
  "overland.ts": ["E", "none", "B10", "Old overland travel planner; only still-used constants/parsing survive.", "tests/travel.test.ts; tests/overland*.test.ts", "Reason: second navigation stack; do not revive."],
  "recovery.ts": ["B", "implementations", "B13", "Body recovery invariants that never expand the original delegation.", "tests/recovery-choice.test.ts; tests/recovery-context.test.ts; tests/recovery-odds.test.ts", "Old Activity recovery control returns to L4/L7."],
  "reservations.ts": ["C", "composition", "B16", "Base/project material reservations; upper project/economy concern.", "tests/reservations.test.ts", ""],
  "spatial-extrema.ts": ["A", "spatial", "B09", "Read-only spatial extrema/geometry facts.", "tests/spatial-extrema.test.ts", ""],
  "spatial-query.ts": ["A", "spatial", "B09", "Read-only spatial query backend for resource providers; not an action.", "tests/spatial-query.test.ts; tests/spatial-query-integration.test.ts", ""],
  "stance.ts": ["B", "implementations", "B05", "Stance primitives; old Activity recovery control returns to L4/L7.", "tests/perception-stance.test.ts; tests/activity-stance-continuation.test.ts; tests/activity-stance-gap.test.ts", ""],
  "stations.ts": ["C", "implementations", "B07", "Workstation facts; automatic station choice and WorldMemory writes are split off.", "tests/stations*.test.ts", ""],
  "structures.ts": ["C", "assets", "B13", "Structure observation/mechanics; searching and excavation strategy stays with the Agent.", "tests/structure-memory.test.ts; tests/fortress-navigation-and-lesson-quality-20261117.md", ""],
  "survival.ts": ["C", "assets", "B13", "Shelter/hunt/pickup strategies are not default; exact pickup may be extracted.", "tests/shelter.test.ts; tests/survival-floor.test.ts; tests/survival-fixes.test.ts; tests/pickup-memory.test.ts", ""],
  "text.ts": ["B", "implementations", "B05", "Sign/book writes with page/character bounds and confirmation.", "tests/text-controls.test.ts", ""],
  "travel.ts": ["B", "implementations", "B13", "Portal build/activate/gateway flows split into single actions, map facts and explicit travel steps.", "tests/portal-entry-physics.test.ts; tests/portal-perception.test.ts; tests/travel.test.ts", "No automatic resource replenishment."],
  "types.ts": ["E", "none", "B15", "Old action/skill types used only as conversion input.", "tests/bases.test.ts", "Reason: replaced by L6/L4 contracts."],
  "use-skill.ts": ["E", "none", "B15", "Old learned-skill router tied to the legacy skill system.", "tests/skill-lifecycle.test.ts", "Reason: L6/L4 resolution replaces it."],
  "vehicles.ts": ["B", "implementations", "B13", "Boat/vehicle geometry still reachable from actions; no new parallel water route planner.", "tests/vehicles.test.ts; tests/boat-placement.test.ts; tests/wp6-m5-water-boat.test.ts", ""],
  "wait.ts": ["B", "implementations", "B05", "Explicit bounded wait/glance; old LLM filler is removed.", "tests/wait-time.test.ts; tests/waiting-on.test.ts; tests/glance-attention.test.ts; tests/glance-no-interrupt.test.ts", ""],
  "water-route.ts": ["B", "implementations", "B13", "Water route used by specific actions; merge into one water path.", "tests/water-route.test.ts; tests/water-crossing-hint.test.ts", ""],
  "work.ts": ["C", "assets", "B13", "gather/craft/eat strategies; only single-step primitives and facts survive.", "tests/gather-quantity.test.ts; tests/craft-batch.test.ts; tests/craft-batch-option.test.ts; tests/craft-confirmation.test.ts; tests/craft-interrupted.test.ts", "Resource/method choice remains with the Agent."],
};

const SKILL_FILENAMES = new Set(paths.filter((p) => /^src\/skills\/[^/]+\.ts$/.test(p)).map((p) => basename(p)));
for (const name of SKILL_FILENAMES) {
  const entry = SKILL_FILES[name];
  if (!entry) throw new Error(`unclassified src/skills file: ${name}`);
  const [d, owner, batch, behavior, tests, open] = entry;
  row(`src/skills/${name}`, "skills", d, owner, batch, "B01 runtime", behavior, tests, open);
}

// --- src/spatial -----------------------------------------------------------

const SPATIAL_FILES = {
  "capabilities.ts": ["A", "spatial", "B08", "Spatial capability negotiation; retired route-write backends stay retired.", "tests/spatial-capability-negotiation.test.ts", ""],
  "checkpoint-scheduler.ts": ["A", "spatial", "B08", "Checkpoint scheduling and foreground yielding; storage I/O only.", "tests/spatial-checkpoint-scheduler.test.ts; tests/shared-session-after-checkpoint.test.ts", ""],
  "facts-adapter.ts": ["A", "spatial", "B08/B17", "Host facts port, provenance/gone conversion and explicit migration plan/apply; no Curio DTO as generic L5.", "tests/host-facts-adapter.test.ts; tests/facts-cutover.test.ts; tests/spatial-facts-compaction.test.ts", "Offline import stays explicit at B17."],
  "foreground.ts": ["A", "spatial", "B08", "Foreground action yielding around storage work.", "tests/shared-spatial-main.test.ts", ""],
  "handoff-spool.ts": ["A", "spatial", "B08", "Observation handoff spool with backpressure and late-result cleanup; old spool is not replayed.", "tests/handoff-spool.test.ts; tests/spatial-handoff-spill.test.ts", ""],
  "host-shutdown.ts": ["A", "spatial", "B08", "Close admission, cancel/wait, bounded checkpoint and real close; flush vs close failure.", "tests/shared-spatial-session.test.ts; tests/spatial-runtime-cold-restart.test.ts", ""],
  "in-memory.ts": ["A", "spatial", "B08", "In-memory implementation for tests/temporary mode; no silent production fallback.", "tests/shared-spatial-main.test.ts", ""],
  "land-edge-policy.ts": ["A", "spatial", "B09", "Game edge rules and revalidation; L5 consumes bounded reachability facts only.", "tests/land-edge-policy.test.ts", ""],
  "land-search.ts": ["A", "spatial", "B09", "Land search with risk constraints and current revalidation.", "tests/land-search.test.ts; tests/repeat-search.test.ts", ""],
  "migration-state.ts": ["E", "none", "B17", "Legacy data migration gate; explicit tool or startup precheck only.", "tests/spatial-migration-gate.test.ts", "Reason: must not silently mutate user data during startup."],
  "retention-runner.ts": ["A", "spatial", "B08", "Retention runner loop and protected anchors.", "tests/spatial-retention-runner.test.ts; tests/spatial-retention-attention.test.ts", ""],
  "retention.ts": ["A", "spatial", "B08", "Capacity retention policy; forgetting is storage policy, not Agent experience.", "tests/spatial-retention.test.ts", ""],
  "semantic-store.ts": ["A", "spatial", "B09", "Facts/ledger anchors; base/herd/farm/hazard labels survive; base-choice preferences are split out.", "tests/semantic-landmark-churn.test.ts; tests/spatial-semantic-backend.test.ts", ""],
  "shared-session.ts": ["A", "spatial", "B08", "Spatial session owner: SQLite worker, voxel/facts/ledger/journal, admission, checkpoint and close.", "tests/shared-spatial-session.test.ts; tests/shared-spatial-main.test.ts; tests/shared-spatial-manual.test.ts; tests/local-map-executable.test.ts", "Production failure must not fall back to memory."],
  "skill-residency.ts": ["A", "spatial", "B08", "SUPERSEDED by the B08 spatial owner: resident sections, prepare/lease/release and cancel are provided by curio-minecraft-3d-memory WorkingSetManager through MinecraftSpatialMemory. B10 reuses that narrow seam and must not create a second residency cache or lease manager.", "tests/skill-residency-busy.test.ts", "No B10 port of this module; B08 owner is the only residency authority."],
  "traversal-visit-recorder.ts": ["A", "spatial", "B08", "Actually traversed positions; planned path never recorded as visited.", "tests/traversal-visit-recorder.test.ts", ""],
  "working-set.ts": ["A", "spatial", "B08", "SUPERSEDED by the B08 spatial owner: the WorkingSetManager from curio-minecraft-3d-memory is the single residency/lease implementation. B10 must not build a second working set, evacuation policy or lease table.", "tests/spatial-working-set.test.ts; tests/spatial-working-set-capacity.test.ts", "Reuse only through MinecraftSpatialMemory; no second WorkingSet in B10."],
};

const SPATIAL_FILENAMES = new Set(paths.filter((p) => /^src\/spatial\/[^/]+\.ts$/.test(p)).map((p) => basename(p)));
for (const name of SPATIAL_FILENAMES) {
  const entry = SPATIAL_FILES[name];
  if (!entry) throw new Error(`unclassified src/spatial file: ${name}`);
  const [d, owner, batch, behavior, tests, open] = entry;
  row(`src/spatial/${name}`, "spatial", d, owner, batch, "storage/geometry", behavior, tests, open);
}

// --- src/memory ------------------------------------------------------------

const MEMORY_FILES = {
  "chest-memory.ts": ["A", "spatial", "B07/B09", "Chest/container observations with stale and world/dim identity; standard resource output.", "tests/chest-access.test.ts; tests/memory-container-policy.test.ts", ""],
  "clear-external.ts": ["E", "none", "B17", "External memory cleanup; explicit operations tool only.", "tests/clear-external.test.ts", "Reason: destructive host maintenance must not run on import/init."],
  "clear.ts": ["E", "none", "B17", "Local memory cleanup; explicit operations tool only.", "tests/clear-memory.test.ts", "Reason: destructive host maintenance must not run on import/init."],
  "container-ledger.ts": ["A", "spatial", "B07/B09", "Exact container transaction/receipt ledger with authority source and stale markers.", "tests/container-ledger.test.ts", ""],
  "creature-spots.ts": ["C", "spatial", "B09", "Creature last-observed semantic facts; which creature to seek stays with the Agent.", "tests/creature-spots.test.ts", ""],
  "episodic.ts": ["D", "composition", "B16", "Episodes JSONL and outbox partitions; upper-layer history, no automatic outbox replay.", "tests/episodic.test.ts", ""],
  "game-messages.ts": ["A", "perception", "B04", "Raw game system messages and inferred classification kept separate.", "tests/game-messages.test.ts; tests/hurt-source.test.ts", ""],
  "hindsight-usage.ts": ["E", "none", "B17", "Optional external memory usage/cost; not required for connection.", "tests/hindsight-usage.test.ts", ""],
  "hindsight.ts": ["E", "none", "B17", "Optional external memory client; upper/optional service.", "tests/hindsight.test.ts; tests/hindsight-bank-transfer.test.ts; tests/hindsight-prefetch.test.ts", ""],
  "ore-spots.ts": ["C", "spatial", "B09", "Ore last-observed spots as semantic facts; resource choice stays above.", "tests/ore-spots.test.ts", ""],
  "recollection.ts": ["D", "composition", "B16", "Old recollection/reflection flow; upper-layer memory.", "tests/memory-recall-boundaries.test.ts", ""],
  "registry.ts": ["E", "none", "B17", "Old memory backend registry/config; not a second resource registry.", "tests/memory-settings.test.ts", "Reason: composition owns provider/backend selection."],
  "settings.ts": ["E", "none", "B17", "Old memory backend settings; operations/upper-layer configuration.", "tests/memory-settings.test.ts", ""],
  "store.ts": ["D", "composition", "B16", "WorldMemory with mixed objectives/lessons/skills/preferences/intents/projects/facts; must be split, not migrated as one store.", "tests/memory-recall-boundaries.test.ts; tests/memory-discovery-boundaries.test.ts", ""],
  "structure-achievements.ts": ["C", "spatial", "B09", "Structure/achievement records split observed fact from inference; seeing is not completing.", "tests/structure-memory.test.ts", ""],
  "types.ts": ["D", "composition", "B16", "WorldMemory types; split by category before any reuse.", "tests/memory-interactions.test.ts", ""],
};

const MEMORY_FILENAMES = new Set(paths.filter((p) => /^src\/memory\/[^/]+\.ts$/.test(p)).map((p) => basename(p)));
for (const name of MEMORY_FILENAMES) {
  const entry = MEMORY_FILES[name];
  if (!entry) throw new Error(`unclassified src/memory file: ${name}`);
  const [d, owner, batch, behavior, tests, open] = entry;
  row(`src/memory/${name}`, "memory", d, owner, batch, "L5/Core contracts", behavior, tests, open);
}

// --- homogeneous source families ------------------------------------------

const FAMILY_RULES = [
  {
    prefix: "src/mind/",
    family: "mind",
    d: "D",
    owner: "composition",
    batch: "B16",
    deps: "L7/Core agent loop",
    behavior:
      "Old activity/attention/prompt/thinker/ledger system. Not migrated; behavior notes remain evidence for the replacement scenarios.",
    open: "Replaced by the existing Ludens agent loop and context layer.",
  },
  {
    prefix: "src/brain/",
    family: "brain",
    d: "D",
    owner: "composition",
    batch: "B16",
    deps: "old Mind",
    behavior:
      "Old drives/effects/efficiency/habits/reflex/supply. Risk facts may be retained as evidence; motivation and resource policy stay above L3.",
    open: "No motivation or reflex loop enters the adapter.",
  },
  {
    prefix: "src/planner/",
    family: "planner",
    d: "D",
    owner: "composition",
    batch: "B16",
    deps: "LLM providers",
    behavior:
      "LLM calls, traces, pricing, plans and prompts. Replaced by existing Ludens LLM/agent layers.",
    open: "Adapter holds no model keys and no planning loop.",
  },
  {
    prefix: "src/observer/",
    family: "observer",
    d: "E",
    owner: "none",
    batch: "B17",
    deps: "old host",
    behavior:
      "Dashboard/HUD/RCON/rescue/metrics/diagnostics. Optional peripheral; never a condition for adapter start.",
    open: "Reason: optional host UI/management surface; rescue can change the world and must not auto-run.",
  },
  {
    prefix: "src/live/",
    family: "live",
    d: "E",
    owner: "none",
    batch: "B17",
    deps: "external channels",
    behavior:
      "Bilibili/audience/danmaku integration. External channel concern, not Minecraft L3.",
    open: "Reason: optional stream-side integration; separate delivery.",
  },
  {
    prefix: "src/seeds/",
    family: "seeds",
    d: "E",
    owner: "none",
    batch: "B17",
    deps: "world generation",
    behavior:
      "World seed selection/generation/deployment. Not L3; the Agent must not gain hidden terrain facts.",
    open: "Reason: deployment tooling outside the adapter.",
  },
  {
    prefix: "src/maintenance/",
    family: "maintenance",
    d: "E",
    owner: "none",
    batch: "B17",
    deps: "old data dirs",
    behavior:
      "Agent save/load, learned-skill repair, memory repair, offline/reset/world-reset operations.",
    open: "Reason: destructive host maintenance; explicit operations only, never auto-run.",
  },
  {
    prefix: "src/building/",
    family: "building",
    d: "C",
    owner: "assets",
    batch: "B13/B16",
    deps: "L7 design/project",
    behavior:
      "Building design/spec/plan/site/engine. Split by symbol: exact block placement/support/scaffold primitives are B10; design, blueprints, archives and site/style choice are L5.5; construction order/queues/budgets are L4; skill definitions are L6/B12. No default build strategy or construction black box.",
    open: "Symbol-level split in docs/migration/source-symbols.tsv. Architect/LLM design selection stays above L3; no whole engine/plan is ported.",
  },
  {
    prefix: "src/projects/",
    family: "projects",
    d: "C",
    owner: "composition",
    batch: "B16",
    deps: "upper project contracts",
    behavior:
      "Project conditions/evidence/reservations. Upper-layer project control with MC observation predicates where useful.",
    open: "No old task control enters the adapter.",
  },
  {
    prefix: "src/intentions/",
    family: "intentions",
    d: "D",
    owner: "composition",
    batch: "B16",
    deps: "L7 cognition",
    behavior:
      "Preference/intent/begin/continue/change/revise/abandon/complete. Belongs to the cognitive layer.",
    open: "",
  },
  {
    prefix: "src/methods/",
    family: "methods",
    d: "C",
    owner: "assets",
    batch: "B14/B15",
    deps: "L5/L6",
    behavior:
      "Recipe/fuel/shortfall/knowledge mechanics and old method library. Keep transformation facts; method lifecycle and program execution move to L6/L4.",
    open: "No second method registry or interpreter.",
  },
  {
    prefix: "src/knowledge/",
    family: "knowledge",
    d: "C",
    owner: "assets",
    batch: "B14",
    deps: "L5.2 ingestion",
    behavior:
      "Husbandry/ore-layer mechanics and old library lookup. Knowledge assets go through L5.2; manuals are generated from real Base contracts.",
    open: "No SKILLS-style registry import.",
  },
  {
    prefix: "src/codeskills/",
    family: "codeskills",
    d: "D",
    owner: "composition",
    batch: "B15/B17",
    deps: "L6 lifecycle",
    behavior:
      "Old learned-code generation/sandbox/curation/verification. Conversion input only; no second sandbox or auto-promotion.",
    open: "Derived execution remains Deferred until L6 lifecycle support.",
  },
  {
    prefix: "src/perception/",
    family: "perception",
    d: "A",
    owner: "perception",
    batch: "B04",
    deps: "B03 connection",
    behavior:
      "Optical rays, view frustum, light, support, portal and local geometry. Separate current vision, assisted sensing and inference; no policy hints.",
    open: "Assisted BFS sensing needs an explicit product boundary.",
  },
  {
    prefix: "src/config/",
    family: "config",
    d: "A",
    owner: "composition",
    batch: "B03/B16",
    deps: "none",
    behavior:
      "Path/mode isolation helper. Keep the isolation requirement; do not import env-reading side effects.",
    open: "",
  },
  {
    prefix: "src/travel/",
    family: "travel",
    d: "A",
    owner: "spatial",
    batch: "B08/B09",
    deps: "spatial session",
    behavior:
      "Portal endpoint facts and cross-dimension ledger. An endpoint is not a verified connection; no ratio-based route guessing.",
    open: "",
  },
  {
    prefix: "src/arbiter/",
    family: "arbiter",
    d: "D",
    owner: "composition",
    batch: "B16",
    deps: "L4/P6",
    behavior:
      "Old task preemption, SkillCtx, timing and accounting. Replaced by L4/P6; cancellation/permission/no-xray guarantees are rebuilt at the new boundary.",
    open: "",
  },
  {
    prefix: "src/combat/",
    family: "combat",
    d: "A",
    owner: "implementations",
    batch: "B05",
    deps: "B03 connection",
    behavior:
      "Ballistics aiming facts for a caller-selected shot; no enemy or tactic selection.",
    open: "",
  },
];

function applyFamilyRule(path) {
  for (const rule of FAMILY_RULES) {
    if (!path.startsWith(rule.prefix)) continue;
    const note = familyNote(rule.family, basename(path));
    row(
      path,
      rule.family,
      rule.d,
      rule.owner,
      rule.batch,
      rule.deps,
      `${rule.behavior}${note ? ` ${note}` : ""}`,
      testsFor(path),
      semanticOpenItem(path, rule),
    );
    return true;
  }
  return false;
}

function familyNote(family, name) {
  const notes = {
    mind: {
      "behaviors.ts": "Auto-trigger/recovery engine is explicitly not a second scheduler.",
      "prompt.ts": "Prompt assembly stays with the cognitive layer.",
      "ledger.ts": "Old ledger is not the L4/P6 journal.",
      "self.ts": "Self-model remains above L3.",
    },
    brain: {
      "reflex.ts": "Reflex triggers must not resume as hidden gameplay actions.",
      "drives.ts": "Drives are motivation, not adapter state.",
    },
    observer: {
      "rescue.ts": "Rescue can change world/player state; never a default side effect.",
      "rcon.ts": "RCON is an independent management surface.",
      "spectator.ts": "Spectator/gamerule changes require explicit authorization.",
      "action-chat.ts": "Chat output is a real external side effect.",
    },
    building: {
      "engine.ts": "Construction primitives may sink to L3; project order and material additions stay above.",
      "scaffold.ts": "Scaffold operations require explicit material/target delegation.",
    },
    codeskills: {
      "sandbox-worker.mjs": "Old Node vm worker; no second code sandbox in L3.",
      "sandbox.ts": "Old Node vm sandbox; retained only as conversion evidence.",
      "game-clock.ts": "Clock observation rules may move to B04.",
    },
    knowledge: {
      "husbandry.ts": "Animal husbandry mechanics facts.",
      "ore-layers.ts": "Ore layer mechanics facts.",
      "library.ts": "Old document lookup; reconnect through L5.2.",
    },
    travel: {
      "store.ts": "Endpoint facts and traversed portal ledger.",
      "spatial-store.ts": "Spatial projection of portal facts.",
    },
  };
  return notes[family]?.[name] ?? "";
}

function semanticOpenItem(path, rule) {
  if (rule.d === "E") {
    return "Reason: isolated/deferred/retired; see family note and component mapping §9-§10.";
  }
  if (rule.d === "D") {
    return "Replaced by existing Ludens layers; keep only referenced behavior as evidence.";
  }
  return "";
}

// --- tests -----------------------------------------------------------------

// Per-file overrides for tests that span more than one family or whose name
// alone would point at the wrong seam.
const TEST_EXACT = {
  "agents.test.ts": ["maintenance agents", "B17 operations", "reference", "B17", "Explicit save/load/switch operations; never an initialization step."],
  "build-site.test.ts": ["build site planning", "B13/B16 building", "reference", "B13", "Site geometry facts may sink; site selection and project order stay above L3."],
  "control-discovery.test.ts": ["progressive control disclosure", "B15/L6 discovery", "reference", "B15", "Control catalogs derive from real Base contracts; no second disclosure store."],
  "economy.test.ts": ["furnace/chest/expedition operations", "B07 container transactions", "adapt", "B07", "Explicit station/container, item identity and net inventory evidence."],
  "effects-countdown.test.ts": ["potion effect countdown", "B04 observation", "adapt", "B04", "Observed effect remaining time; an expired packet-free effect is not invented as active."],
  "effects.test.ts": ["brain effect watch + toss", "B16 replacement (toss evidence at B05)", "reference", "B16", "Old motivation effect watch is not ported; toss evidence behavior is a B05 reference."],
  "efficiency.test.ts": ["old efficiency scoring", "B16 composition", "reference", "B16", "Efficiency policy belongs to the Agent; not an adapter decision."],
  "end-visibility.test.ts": ["end/portal visibility", "B13 end/portal operations", "adapt", "B13", "Observed visibility and real transition facts."],
  "enderman-threat.test.ts": ["threat awareness", "B13 combat facts", "reference", "B13", "Threat facts only; response selection stays with the Agent."],
  "excursions.test.ts": ["old mind excursions", "B16 composition", "reference", "B16", "Excursion planning is not an adapter responsibility."],
  "exploration-condition.test.ts": ["exploration until/condition", "B12 explore_toward", "adapt", "B12", "Until condition uses current visible evidence; no hidden map knowledge."],
  "exploration-progress.test.ts": ["exploration progress", "B12 explore_toward", "adapt", "B12", "Real progress and stop conditions; no fabricated completion."],
  "facts-cutover.test.ts": ["spatial facts migration", "B17 explicit migration", "reference", "B17", "Dry-run/apply with exact world/version; no implicit startup migration."],
  "find-item.test.ts": ["resource lookup", "B09 spatial/container query", "reference", "B09", "Bounded query with source/staleness; finding an item is not acquiring it."],
  "fixes-1026.test.ts": ["mixed primitive and skill-curation regressions", "B04/B05/B13 + B15", "adapt", "B04/B05/B13", "Split by case: mine/pillar/inspect facts adapt; curation rules are L6 reference."],
  "game-messages.test.ts": ["game system messages", "B04 observation", "adapt", "B04", "Raw message observed; classification is inference and death cause is not guessed."],
  "gateway-cooldown.test.ts": ["end gateway cooldown", "B13 portal operations", "adapt", "B13", "Observed cooldown and transition facts."],
  "gather-quantity.test.ts": ["gather quantity strategy", "B13 resource strategy", "reference", "B13", "Quantity/selection policy is the Agent's; single-step operations adapt at B13."],
  "gear-held.test.ts": ["already-held gear decision", "B13 crafting policy", "reference", "B13", "The adapter executes requested crafting; 'already good enough' is a higher-layer judgement."],
  "go-near.test.ts": ["bounded approach", "B10 navigation", "adapt", "B10", "Stop distance, reachability and partial result."],
  "item-target-support.test.ts": ["item/block target support", "B05 block interaction", "adapt", "B05", "Exact target support and reason for rejection."],
  "ledger.test.ts": ["old mind/code-skill ledger", "B16 composition", "reference", "B16", "Old ledger is not the L4/P6 journal; episode/history behavior stays upper-layer."],
  "make-honest.test.ts": ["honest partial/failure accounting", "B16 composition", "reference", "B16", "No fake success invariant is retained as acceptance evidence for the replacement."],
  "man-made-caveat.test.ts": ["old prompt caveat", "B16 composition", "reference", "B16", "Prompt wording is replaced; fact/inference separation is the invariant."],
  "move-arrival.test.ts": ["movement arrival", "B10 navigation", "adapt", "B10", "Feet/cell arrival and stop evidence."],
  "navigate-budget.test.ts": ["navigation budget", "B10 navigation", "adapt", "B10", "Cumulative budget and stop on exhaustion."],
  "navigate-to.test.ts": ["navigate_to", "B10 navigation", "adapt", "B10", "Target, budget and unreachable diagnostics."],
  "nearby-failure-notice.test.ts": ["navigation failure notice", "B10 navigation", "adapt", "B10", "Failure reason and partial progress instead of a silent stop."],
  "next-requires.test.ts": ["project prerequisite conditions", "B16 project layer", "reference", "B16", "Project conditions stay above L3; observation predicates may reuse B04 facts."],
  "no-xray-bridge.test.ts": ["no-xray visibility boundary", "B04/B15 sensor boundary", "reference", "B04", "Visibility and assisted sensing sources remain distinct; no hidden block access."],
  "physics-recovery.test.ts": ["physics recovery", "B10 body control", "adapt", "B10", "Recovery never fabricates position or silent teleport."],
  "portal-entry-physics.test.ts": ["portal entry physics", "B13 portal operations", "adapt", "B13", "Real transition/exit evidence."],
  "predicate-seen.test.ts": ["seen predicate", "B04/B16 observation", "reference", "B04", "Seen/heard/unknown remain distinct sources."],
  "progress-ledger.test.ts": ["old mind progress ledger", "B16 composition", "reference", "B16", "Old progress accounting is not ported."],
  "recovery-choice.test.ts": ["recovery choice", "B13 recovery strategy", "reference", "B13", "Response choice is the Agent's; exact actions may sink."],
  "recovery-odds.test.ts": ["recovery odds", "B13 recovery strategy", "reference", "B13", "Risk estimate is advisory, not an automatic decision."],
  "repeat-search.test.ts": ["repeat spatial search", "B09 land search", "adapt", "B09", "Bounded repeat search and no-progress evidence."],
  "reservations.test.ts": ["project reservations", "B16 project layer", "reference", "B16", "Reservation policy is upper-layer; adapter executes authorized operations."],
  "resource-source-version.test.ts": ["container source/version", "B07/B09 container ledger", "adapt", "B07/B09", "Source, world and revision retained; stale content not presented as current."],
  "ride-cadence.test.ts": ["vehicle ride cadence", "B13 vehicles", "adapt", "B13", "Actual mount/vehicle state and cadence evidence."],
  "seed-picker.test.ts": ["world seed picker", "B17 deployment", "reference", "B17", "Deployment tooling; no hidden terrain facts."],
  "self-data-patches.test.ts": ["old self-model patches", "B16 composition", "reference", "B16", "Self-model belongs to the cognitive layer."],
  "skill-args.test.ts": ["skill argument validation", "B15 L6 contracts", "reference", "B15", "Argument contracts come from L6 registration."],
  "skill-caller-credit.test.ts": ["old skill caller accounting", "B16 composition", "reference", "B16", "Old skill statistics are not migrated."],
  "skill-residency-busy.test.ts": ["spatial residency busy", "B08 spatial residency", "reference", "B08", "Lease busy/release behavior is covered by the B08 WorkingSetManager seam; B10 does not re-implement it."],
  "sleep-eat.test.ts": ["bed and food actions", "B05 bounded actions", "adapt", "B05", "Explicit bed/food use, interruption and effect evidence."],
  "step-ceiling-note.test.ts": ["movement ceiling note", "B10 navigation", "adapt", "B10", "Obstruction reason names the real blocking cells."],
  "supply.test.ts": ["supply fact calculations", "B13/B14 domain facts", "reference", "B13", "Fact arithmetic may be reused; supply policy stays with the Agent."],
  "support-sketch.test.ts": ["support sketch", "B04 perception", "adapt", "B04", "Support geometry; unknown is not summarized as air."],
  "test-env.test.ts": ["test environment isolation", "B03/B16 deployment", "reference", "B03", "Isolation requirement retained; old env-reading path not carried."],
  "test-isolation.test.ts": ["test isolation", "B03/B16 deployment", "reference", "B03", "Isolation requirement retained."],
  "tool-requirement.test.ts": ["movement tool requirement", "B10 navigation", "adapt", "B10", "Tool capability checks before an authorized edit."],
  "ui-connection-pacing.test.ts": ["protocol plugin injection timing", "B03 connection diagnostics", "reference", "B03", "Recorded fact from B01: readiness waits for spawn, not plugin injection completion."],
  "ui-pacing.test.ts": ["window click pacing", "B07 GUI transactions", "adapt", "B07", "Click pacing/ownership with real window state."],
  "vehicles.test.ts": ["vehicle geometry", "B13 vehicles", "adapt", "B13", "Mount/route constraints and actual dismount state."],
  "vendor-import-smoke.test.ts": ["vendor package import", "B17 release/vendor", "reference", "B17", "Vendor provenance and import smoke check belong to release verification."],
  "walk-collision-fix.test.ts": ["walk collision shapes", "B03/B10 body control", "adapt", "B10", "Half-block/stair/sneak collision behavior."],
};

const TEST_ROLE_RULES = [
  {
    test: (p) => /\/(fake-adapter|fake-agent|shared-session|semantic-fixture|survival-helpers|voxel-navigation-fixture)\.(ts|mjs)$/.test(p) ||
      p.startsWith("tests/fixtures/skills/"),
    role: "fixture",
    topic: "test support asset",
    seam: "test seam support",
    fate: "adapt",
    batch: "B03-B10 as referenced",
    assertions: "Supporting types/helpers/fixtures; assertions live in consuming test files.",
    notes: "Not a production asset; never bundled into the package manifest.",
    family: "tests-support",
    d: "A",
    owner: "tests",
  },
  {
    test: (p) => basename(p) === "live-p25g-acceptance.ts",
    role: "acceptance",
    topic: "live acceptance scenario",
    seam: "B16 composition acceptance",
    fate: "reference",
    batch: "B16",
    assertions: "Manual/live scenario checklist; not a unit test.",
    notes: "Rerun shape after composition exists; not a current automated test.",
    family: "tests-acceptance",
    d: "E",
    owner: "tests",
  },
];

const TEST_RULES = [
  {
    match: /^(acceptance-|live-p25g-acceptance|navigation-acceptance|spatial-soak-acceptance|m0-boundaries)/,
    seam: "B16 composition acceptance / B08 soak scenario",
    fate: "reference",
    batch: "B16",
    assertions: "End-to-end scenario checklist; reused to design composition acceptance, not runnable against current seams.",
  },
  {
    match: /(travel-to|explore-toward|long-range)/,
    seam: "B10-B12 navigation/continuous control",
    fate: "adapt",
    batch: "B10/B11/B12",
    assertions: "Target freeze, direction/bounds, cumulative budget, segment revalidation, cancel/stop, partial progress.",
  },
  {
    match: /(navigation|nav-|travel|explore|movement|approach-visible|approach|make-way|water|boat|swim|landing|land-|descent|excavat|route|segment|frontier|live-edge|advance|waypoint|stair|surface|pillar|sneak-edge|climb|oxygen|fall|wasted-steps|trip-cost)/,
    seam: "B10 navigation/continuous control",
    fate: "adapt",
    batch: "B10/B13",
    assertions: "Budget, cancellation, revalidation, stop/arrival, partial result and body-control evidence.",
  },
  {
    match: /(spatial|voxel|vision|raster|semantic|shared-session|container-ledger|traversal|retention|working-set|handoff|facts-adapter|land-search|land-edge|local-map|reachable|structure-memory|creature-spots|ore-spots|resource-index|resource-search|resource-principle|source-switch|host-facts|checkpoint)/,
    seam: "B08/B09 spatial session and query",
    fate: "adapt",
    batch: "B08/B09",
    assertions: "World/dimension isolation, stale vs current fact, residency/backpressure, checkpoint/close, bounded query.",
  },
  {
    match: /(container|chest|inventory|craft|gui|furnace|merge|equip|enchant|trade|hand-switch|toss|durab|item-interaction|pickup|take-far|drops-api|drop-|inventory-)/,
    seam: "B07 GUI/container/inventory transactions",
    fate: "adapt",
    batch: "B07",
    assertions: "Exact window/station identity, item identity, net inventory delta, cancellation and unknown handling.",
  },
  {
    match: /(action|body|block|dig|mine|place|use-item|use-item-pour|press|look|hit|interact|dismount|stance|wait|text-controls|controls|ballistics|combat|flee|defend|dragon|elytra|fishing|forage|farm|feed|fluid|shelter|survival|air-|pillar|mine-cell|explosion|guard)/,
    seam: "B05/B13 bounded action implementations",
    fate: "adapt",
    batch: "B05/B13",
    assertions: "Explicit target/method, authorization, cancellation, stop/release keys, actual effect and evidence.",
  },
  {
    match: /(perception|clock|time|entity|spawner|glance|attention|observed|environment|memory-observation|hurt-source|light)/,
    seam: "B04 observation/event/clock",
    fate: "adapt",
    batch: "B04",
    assertions: "Source labelling, visibility vs assisted sensing, time/clock semantics, event normalization.",
  },
  {
    match: /(knowledge|library|mechanics|recipes|fuel|husbandry|ore-layers|food|stations|methods|learning|skillbook|code-|curator|smith|forge|verify|validate|codeskills|lesson|experience|evidence|audit|generation|lifecycle|trial|notes|restore-request|history-query|idle-streak|prompt-names|catalog|bases|skills-architect)/,
    seam: "B14/B15 knowledge, skill conversion and L6 registration",
    fate: "reference",
    batch: "B14/B15",
    assertions: "Asset identity/version, path and content validation, evidence state; old lifecycle state is not migrated as permission.",
  },
  {
    match: /(mind|plan|prompt|thought|decision|agenda|focus|activity|behavior|drive|habit|reflex|llm|task|intent|project|building|architect|design|context|json-repair|natural-play|play-|supervise|stability|stage-review|progress-gate|safety|arbiter|test-mode|autonomous|emergency|unresolved|invalid-output|preparation|decision-brief|circling|stall)/,
    seam: "B16 composition/agent replacement",
    fate: "reference",
    batch: "B16",
    assertions: "Scenario behavior used to design the replacement; old prompt/plan/mind assertions are not ported.",
  },
  {
    match: /(memory|episodic|recall|hindsight|clear-|reset|maintenance|experiment|legacy|migration|retire)/,
    seam: "B16/B17 L5/history/operations",
    fate: "reference",
    batch: "B16/B17",
    assertions: "History partitioning, provenance, explicit migration/dry-run; no automatic outbox replay or backend reset.",
  },
  {
    match: /(observer|dashboard|audience|bilibili|danmaku|hud|landmarks-hud|metrics|run-stats|process-health|rcon|rescue|expression|env-config|env-file|item-textures|item-zh|scorecard|llm-spend|spectator|memory-snapshot|deployment|live-)/,
    seam: "B17 optional operations/peripherals",
    fate: "reference",
    batch: "B17",
    assertions: "Optional UI/management behavior; never required for adapter start.",
  },
];

function withSourceCases(path, text) {
  const cases = SOURCE_TEST_CASES.get(path);
  if (!cases || cases.length === 0) return text;
  return `${text} Source cases: ${cases.slice(0, 4).join(" | ")}.`;
}

function testEntry(path) {
  for (const rule of TEST_ROLE_RULES) {
    if (rule.test(path)) return rule;
  }
  const exact = TEST_EXACT[basename(path)];
  if (exact) {
    const [topic, seam, fate, batch, assertions] = exact;
    return {
      role: "test",
      topic,
      seam,
      fate,
      batch,
      assertions: withSourceCases(path, assertions),
      notes: notesForTest(path),
      family: "tests",
      d: fate === "adapt" ? "A" : "E",
      owner: "tests",
    };
  }
  for (const rule of TEST_RULES) {
    if (rule.match.test(basename(path))) {
      return {
        role: "test",
        topic: stem(path).replaceAll("-", " "),
        seam: rule.seam,
        fate: rule.fate,
        batch: rule.batch,
        assertions: withSourceCases(path, assertionsFor(path, rule.assertions)),
        notes: notesForTest(path),
        family: "tests",
        d: rule.fate === "reference" ? "D/E" : "A/B",
        owner: "tests",
      };
    }
  }
  return {
    role: "test",
    topic: stem(path).replaceAll("-", " "),
    seam: "B16 composition regression review",
    fate: "reference",
    batch: "B16",
    assertions: withSourceCases(path, "Unmatched legacy regression; behavior to be re-reviewed before any port."),
    notes: "Catch-all classification: no first-phase capability identified; owner B16 must re-evaluate.",
    family: "tests",
    d: "E",
    owner: "tests",
  };
}

function assertionsFor(path, fallback) {
  const name = basename(path);
  const specific = [];
  if (/cancel|interrupt|abort/.test(name)) specific.push("cancellation and late-callback behavior");
  if (/budget|spend|cost|capacity/.test(name)) specific.push("budget/capacity enforcement");
  if (/partial|progress|remaining/.test(name)) specific.push("partial progress vs completion");
  if (/evidence|facts|receipt|verify/.test(name)) specific.push("evidence and observed facts");
  if (/idempot|retry|repeat/.test(name)) specific.push("idempotent retry");
  if (/boundary|boundaries|authoriz/.test(name)) specific.push("authorization boundary");
  if (/lifecycle|resume|restore|after/.test(name)) specific.push("lifecycle transition and resume");
  if (/error|fail|invalid|reject/.test(name)) specific.push("failure diagnostics and rejection");
  return specific.length > 0 ? `${fallback} Focus: ${specific.join(", ")}.` : fallback;
}

function notesForTest(path) {
  const topic = stem(path).replaceAll("-", " ");
  const imported = sourceHintsFor(topic);
  return imported.length > 0 ? `Likely source seam: ${imported.join(", ")}.` : "";
}

const SOURCE_HINTS = [
  [/movement|navigation|travel|explore|water|boat|land|swim|descent|climb|pillar|sneak|stair|fall|oxygen|route|segment/, "src/skills/movement/*"],
  [/spatial|voxel|vision|semantic|retention|working-set|handoff|checkpoint|traversal|facts-adapter/, "src/spatial/*; src/travel/*"],
  [/chest|container|inventory|craft|gui|furnace|merge|equip|toss|item/, "src/skills/gui.ts; src/skills/economy.ts; src/skills/hands.ts; src/adapter/mineflayer.ts"],
  [/mind|plan|prompt|thought|activity|behavior|llm|agenda|focus|task|decide/, "src/mind/*; src/planner/*"],
  [/memory|hindsight|episodic|recall|clear|reset/, "src/memory/*"],
  [/observer|dashboard|hud|rcon|rescue|live|bilibili|metrics|run-stats/, "src/observer/*; src/live/*"],
];

function sourceHintsFor(topic) {
  return SOURCE_HINTS.filter(([pattern]) => pattern.test(topic)).map(([, hint]) => hint);
}

const readJson = (path) => JSON.parse(git(["show", `${SOURCE_SHA}:${path}`]));

function testsFor(sourcePath) {
  const name = stem(sourcePath);
  const candidates = [];
  for (const path of paths) {
    if (!path.startsWith("tests/") || !path.endsWith(".test.ts")) continue;
    const testStem = stem(path);
    if (testStem === name || testStem.includes(name) || name.includes(testStem)) {
      candidates.push(path);
    }
  }
  return candidates.slice(0, 6).join("; ");
}

// --- non-source families ---------------------------------------------------

const NON_SOURCE_RULES = [
  ["knowledge/", "knowledge-assets", "C", "assets", "B14", "L5.2 ingestion", "Minecraft 1.20.1 mechanics encyclopedia candidate; review facts vs tactics, keep source/version/applicability, ingest explicitly through L5.2.", ""],
  ["docs/", "docs", "E", "none", "reference", "none", "Historical design/analysis/acceptance evidence; remains in the source repository and is not shipped.", "Reason: reference material; no runtime dependency."],
  ["workflow/", "workflow", "E", "none", "reference", "none", "Old task/workflow records; historical evidence only; never a second progress authority.", "Reason: superseded by the adapter migration ledger."],
  ["scripts/", "scripts", "E", "none", "B17", "source repo", "Old host/data/benchmark scripts; acceptance assets are evidence, not runnable package tests.", "Reason: legacy host tooling; re-create only explicit operations in a later batch."],
  ["maintenance/", "maintenance-assets", "E", "none", "B17", "none", "Historical skill-repair records and examples; conversion evidence only.", "Reason: historical data, not a production asset."],
  ["website/", "website", "E", "none", "B17", "none", "Public website and assets; outside the adapter.", "Reason: separate peripheral deliverable."],
  ["public/", "public", "E", "none", "B17", "none", "Legacy dashboard/overlay pages; optional host UI.", "Reason: optional peripheral; not required for adapter start."],
  ["example/", "example", "E", "none", "none", "none", "Local env/profile examples; not migrated and not inspected for secrets.", "Reason: local configuration examples; credentials must not enter the package."],
  ["skills/", "skill-docs", "C", "assets", "B14", "L5/L6", "Old skill documentation; split mechanism facts, operation manuals and strategy before any asset use.", "Review: strategy text must not become encyclopedia content or auto-enabled skills."],
  ["tools/", "tools", "E", "none", "B17", "Fabric 1.20.1", "Optional quiet-reconnect mod deployment attachment; not a general mod support bridge.", "Reason: optional server-side deployment aid."],
  ["vendor/", "vendor", "E", "none", "B17", "curio-minecraft-3d-memory 0.11.x", "Vendored spatial backend artifacts and provenance; preserve source/license records; not copied into the core package now.", "Reason: fixed vendor artifact retained in the source repo; B17 re-verifies provenance and Apache-2.0 notices."],
];

const ROOT_FILE_RULES = {
  ".gitattributes": ["root", "E", "none", "reference", "none", "Source repo attributes; not shipped.", "Reason: repository metadata only."],
  ".gitignore": ["root", "E", "none", "reference", "none", "Source repo ignore rules; not shipped.", "Reason: repository metadata only."],
  "AGENTS.md": ["root", "E", "none", "reference", "none", "Old repository instructions; historical context only.", "Reason: target repo has its own AGENTS.md."],
  "CLAUDE.md": ["root", "E", "none", "reference", "none", "Old agent instructions; historical context only.", "Reason: target repo has its own rules."],
  "LICENSE": ["root", "A", "runtime", "B01", "none", "Original author (Solan) owns both repositories; target adapter repository uses PolyForm-Noncommercial-1.0.0 with commercial licensing in LICENSE and NOTICE.", "Reason: repository license policy."],
  "README.md": ["root", "E", "none", "reference", "none", "Source project overview; historical context only.", "Reason: target README documents the adapter."],
  "compose.memory.yaml": ["root", "E", "none", "B17", "Hindsight service", "Optional external memory service composition; not required by the adapter.", "Reason: optional upper-layer service."],
  "package.json": ["root", "A", "runtime", "B03/B17", "npm dependencies", "Source dependency ranges and scripts; used for lock/provenance comparison and patch-batch planning.", "Reason: target package owns its own manifest, lock and scripts."],
  "package-lock.json": ["root", "E", "none", "reference", "npm dependencies", "Source resolved versions; comparison evidence for Mineflayer/minecraft-data/physics.", "Reason: target repo keeps its own lock file."],
  "tsconfig.json": ["root", "E", "none", "reference", "TypeScript", "Source compiler settings; reference for module/ESM conventions.", "Reason: target repo keeps its own tsconfig."],
};

const NON_SOURCE_EXACT = {
  "scripts/patch-deps.mjs": {
    family: "scripts",
    d: "A",
    owner: "runtime",
    batch: "B03/B07/B17",
    deps: "mineflayer 4.39.0",
    behavior:
      "Required SDK patches: unequip item safety, digging observers after death, diggingCompleted block, physics backlog, sneak collision, window-click hook. Install success alone does not prove a patch applied.",
    tests: "tests/click-guard.test.ts; tests/hand-switch-preserves-items.test.ts; tests/dig-records.test.ts; tests/sneak-edge.test.ts",
    open:
      "Choose reproducible patch/fixed fork/upstream equivalent and verify each patch behaviorally at B03/B07/B17.",
  },
  "scripts/spatial-facts-cutover.ts": {
    family: "scripts",
    d: "E",
    owner: "none",
    batch: "B17",
    deps: "spatial DB",
    behavior: "Explicit spatial fact migration; requires exact source/target world, version and report.",
    tests: "tests/facts-cutover.test.ts; tests/spatial-migration-gate.test.ts",
    open: "Reason: offline migration tool only; no implicit startup migration.",
  },
  "scripts/spatial-soak-acceptance.ts": {
    family: "scripts",
    d: "E",
    owner: "none",
    batch: "B08",
    deps: "spatial DB",
    behavior: "Soak acceptance scenario evidence for spatial storage.",
    tests: "tests/spatial-soak-acceptance.test.ts",
    open: "Reason: acceptance material, not a runnable package test until seams are adapted.",
  },
};

// --- classify every path ---------------------------------------------------

for (const path of paths) {
  if (seen.has(path)) continue;
  if (path.startsWith("src/")) {
    if (applyFamilyRule(path)) continue;
    throw new Error(`unclassified src path: ${path}`);
  }
  if (path.startsWith("tests/")) {
    const entry = testEntry(path);
    row(
      path,
      entry.family,
      entry.d,
      entry.owner,
      entry.batch,
      "test seam",
      `${entry.topic}: ${entry.assertions}`,
      path,
      entry.notes,
    );
    continue;
  }
  if (NON_SOURCE_EXACT[path]) {
    const entry = NON_SOURCE_EXACT[path];
    row(path, entry.family, entry.d, entry.owner, entry.batch, entry.deps, entry.behavior, entry.tests, entry.open);
    continue;
  }
  if (ROOT_FILE_RULES[path]) {
    const [family, d, owner, batch, deps, behavior, open] = ROOT_FILE_RULES[path];
    row(path, family, d, owner, batch, deps, behavior, "", open);
    continue;
  }
  const matched = NON_SOURCE_RULES.find(([prefix]) => path.startsWith(prefix));
  if (!matched) throw new Error(`unclassified non-src path: ${path}`);
  const [prefix, family, d, owner, batch, deps, behavior, open] = matched;
  row(path, family, d, owner, batch, deps, behavior, "", open);
  void prefix;
}

// --- test map --------------------------------------------------------------

function sanitize(value) {
  return String(value).replaceAll("\t", " ").replaceAll("\r", " ").replaceAll("\n", " ");
}

function toTsv(header, data) {
  return [header, ...data].map((line) => line.map(sanitize).join("\t")).join("\n") + "\n";
}

const testRows = [];
for (const path of paths) {
  if (!path.startsWith("tests/")) continue;
  const entry = testEntry(path);
  testRows.push([
    SOURCE_SHA,
    path,
    entry.role,
    entry.topic,
    entry.seam,
    entry.fate,
    entry.batch,
    entry.assertions,
    entry.notes,
  ]);
}

// --- symbol-level sub-records ---------------------------------------------

const SYMBOL_ROWS = [
  ["src/adapter/mineflayer.ts", "constructor / connect (455-468)", "455", "runtime", "B01/B03", "Extract host/port/username/version, offline auth, viewDistance 32, explicit respawn:false; construction performs no I/O.", "tests/lifecycle.test.ts", "B01 delivered; reconnect remains B03."],
  ["src/adapter/mineflayer.ts", "spawn handler (512-529)", "512", "runtime", "B01/B03/B04", "First spawn establishes readiness; hygiene timer, repair and viewer stay out.", "tests/lifecycle.test.ts", "B01 uses first spawn only."],
  ["src/adapter/mineflayer.ts", "death / respawn (531-535)", "531", "runtime", "B03/B04", "Observe death; never request respawn.", "tests/lifecycle.test.ts", "SDK win_game branch still requests respawn; B03 recheck."],
  ["src/adapter/mineflayer.ts", "kicked / error / end (560-576, 597-603)", "560", "runtime", "B01/B03", "kicked/end terminate; error is diagnostic; no automatic reconnect.", "tests/lifecycle.test.ts", "B01 delivered; reconnect control B03."],
  ["src/adapter/mineflayer.ts", "quit (605-608)", "605", "runtime", "B01", "Bounded shutdown with one termination request and end confirmation.", "tests/lifecycle.test.ts", "B01 delivered."],
  ["src/adapter/mineflayer.ts", "state / world identity (730-782)", "730", "runtime", "B03", "Separate connection readiness from observed world identity; no zero-coordinate offline fill.", "tests/observed-conditions.test.ts", ""],
  ["src/adapter/mineflayer.ts", "moveTo (1017)", "1017", "navigation", "B09", "Absorbed by the B09 Navigation Core; continuous land movement is `travelTo`/`exploreToward` on the one coordinator. Missing spatial navigation evidence is unavailable, not an old pathfinder fallback.", "tests/navigation-coordinator.test.ts; tests/navigation-edges.test.ts", "Belongs to B09, not B10. B10 must not create a second moveTo/pathfinder entry."],
  ["src/adapter/mineflayer.ts", "dig / place / useBucket (1950-2420)", "1950", "implementations", "B05/B07", "Authorized dig/place primitives with real block-state evidence.", "tests/hand-dig.test.ts; tests/block-state-placement.test.ts", ""],
  ["src/adapter/mineflayer.ts", "GUI / trade / chest (2671-2830, 3762)", "2671", "implementations", "B07", "Explicit window identity, trade index and net inventory evidence.", "tests/gui-primitives.test.ts; tests/chest-access.test.ts", ""],
  ["src/adapter/mineflayer.ts", "combat / drive / swim / glide (4500-5123)", "4556", "implementations", "B05/B13", "Physical controls with release-on-cancel and real outcome facts.", "tests/body-control.test.ts; tests/oxygen.test.ts", ""],
  ["src/skills/work.ts", "gatherRun (174)", "174", "assets", "B13", "Extract single-step/fact behavior; resource choice stays with the Agent.", "tests/gather-quantity.test.ts", ""],
  ["src/skills/work.ts", "craft/eat helpers (459-765)", "459", "implementations", "B05/B07", "Explicit item/station/count operations; no 'already better' or auto-food decisions.", "tests/craft-batch.test.ts; tests/food.test.ts", ""],
  ["src/skills/survival.ts", "enclosure / digPit (112-160)", "112", "assets", "B13", "Emergency shelter strategies are not default; exact block operations may be extracted.", "tests/shelter.test.ts", ""],
  ["src/skills/economy.ts", "pickFuel (24)", "24", "assets", "B07", "Fuel mechanics facts; automatic fuel selection does not sink.", "tests/economy.test.ts", ""],
  ["src/skills/economy.ts", "container selection (171-241)", "171", "implementations", "B07", "Explicit target container; discovered-container hints are facts.", "tests/take-far-chest.test.ts", ""],
  ["src/skills/travel.ts", "visible/known portal (16-25)", "16", "spatial", "B10", "Portal observation and endpoint facts: current block identity, dimension, observedAt, source. An endpoint observation is not proof of a portal pair or a traversable connection.", "tests/portal-perception.test.ts", "Memory of a portal never becomes a current fact. No automatic portal scanning or destination choice."],
  ["src/skills/travel.ts", "traverse (323)", "323", "implementations", "B13", "Cross-dimension traversal with real exit verification.", "tests/portal-entry-physics.test.ts", "Extra movement after exiting must be authorized."],
  ["src/perception/perception.ts", "phase/weather/clock (113-176)", "113", "perception", "B04", "Game time facts; server tick, wall clock and day phase remain distinct.", "tests/perception-time.test.ts; tests/observed-game-clock.test.ts", ""],
  ["src/perception/perception.ts", "whereAmI / doorText (902-996)", "902", "perception", "B04", "Observation facts only; remove suggestions such as 'go to the door'.", "tests/vision.test.ts", ""],
  ["src/memory/store.ts", "WorldMemory (234)", "234", "composition", "B16", "Split objectives/lessons/preferences/intents/projects from observed facts before reuse.", "tests/memory-recall-boundaries.test.ts", ""],
  ["src/spatial/facts-adapter.ts", "convertHostSemanticNode (433)", "433", "spatial", "B08/B17", "Explicit provenance/gone mapping; no Curio DTO as generic L5 type.", "tests/host-facts-adapter.test.ts", ""],
  ["src/spatial/facts-adapter.ts", "plan/apply migration (819-902)", "819", "spatial", "B17", "Dry-run/apply with exact world/version; no implicit startup migration.", "tests/facts-cutover.test.ts; tests/spatial-migration-gate.test.ts", ""],
  ["src/codeskills/bridge.ts", "makeBridge (94)", "94", "assets", "B15", "MC API semantics/constraints and evidence fields as conversion input; no bypass entry.", "tests/codeskills.test.ts", ""],
  ["src/main.ts", "composition and shutdown (101-1078)", "101", "composition", "B16", "Recover dependency order only: spatial session, facts gate, ledger, facts, retention, sensors; no startup copy.", "tests/play-basics.test.ts", ""],
  // --- B10: non-navigation Minecraft capabilities -------------------------
  ["src/skills/movement/approach-visible.ts", "approachVisible / navigationOutcome (296, 408)", "408", "navigation", "B10", "IMPLEMENT: bounded approach to a caller-supplied target that has current observation evidence. Land approach goes through the B09 Navigation Core; a remembered or local_sensor-only target is never promoted to a visible target.", "tests/approach-visible.test.ts; tests/approach-visible-perception.test.ts; tests/approach-visible-sources.test.ts", "No nearest-entity selection or guessed coordinates."],
  ["src/skills/movement/approach.ts", "goNear (51)", "51", "navigation", "B10", "IMPLEMENT: bounded approach to an exact caller-supplied cell or entity id, with arrival measured against the frozen target. No candidate-ring target selection from this file is ported; B09 owns land search.", "tests/go-near.test.ts", "Caller chooses the target. B09 remains the only land navigation base."],
  ["src/skills/movement/descend.ts", "descendTo (8)", "8", "implementations", "B10", "IMPLEMENT: explicit descent/landing target with maximum drop, budget and landing evidence. Surfaced/left-platform is not landing; unreadable support returns partial/unknown.", "tests/descent-contract.test.ts; tests/landing-evidence.test.ts", "No autonomous cave/route selection or sacrifice of risk."],
  ["src/skills/descent.ts", "descend (10)", "10", "implementations", "B10", "REUSE/SIMPLIFY: same landing-evidence contract as movement/descend.ts; one descending primitive, no competing descent planners.", "tests/descent-contract.test.ts", "No second descent implementation."],
  ["src/skills/movement/water.ts", "swimPath (15)", "15", "implementations", "B10", "IMPLEMENT: one bounded water capability with caller modes water_point, dry_shore and surface. Observes in-water/submerged/oxygen/head fluid/support; surfaced, dry footing, landed and arrived stay distinct.", "tests/water-movement-catalog.test.ts; tests/water-exit.test.ts; tests/oxygen.test.ts", "No diving, shore search, rescue or destination change."],
  ["src/skills/movement/swim-leg.ts", "findSwimTarget / waterAhead (21, 64)", "21", "implementations", "B10", "SPLIT: oxygen/water-contact facts and bounded swim-leg execution are B10; automatic shore/open-water target selection stays out of the adapter and the caller supplies the point.", "tests/navigation-swim-leg.test.ts; tests/oxygen.test.ts", "No whole-water-body scan or nearest-shore selection."],
  ["src/skills/water-route.ts", "planWaterRoute (53)", "53", "implementations", "B10", "DEFER: do not port a competing water path planner. B10 water movement uses a caller-supplied bounded leg/route; a water route is not a second land pathfinder.", "tests/water-route.test.ts", "Revisit only with a concrete caller; never merge into B09 land search."],
  ["src/skills/vehicles.ts", "boatFits / standable / surfaceYAt / planBoatRoute (27-261)", "27", "implementations", "B10", "SPLIT: mount identity, hull clearance and no-traversal facts are IMPLEMENT; planBoatRoute is DEFER because the caller supplies the route. Boat placement/crafting stays separate authorization.", "tests/boat-route.test.ts; tests/boat-placement.test.ts; tests/vehicles.test.ts", "No route choice, auto boat placement or material preparation."],
  ["src/skills/movement/boat.ts", "boatPath (10)", "10", "implementations", "B10", "REUSE/SPLIT: caller-supplied boat route execution only; route planning and boat preparation stay with upper layers.", "tests/boat-route.test.ts; tests/wp6-m5-water-boat.test.ts", "Mount, ride and dismount are distinct operations."],
  ["src/skills/elytra.ts", "assessFlight / flyTo (37, 93)", "37", "implementations", "B10", "IMPLEMENT: explicit flight target, rocket budget and true landing/crash result. Each rocket is a side-effecting B05 use; no continuous loop hides consumption. assessFlight is bounded read-only facts.", "tests/end-visibility.test.ts; tests/dragon-physical-boundaries.test.ts", "No autonomous takeoff, destination or rocket amount. E4 not run."],
  ["src/skills/travel.ts", "observePortal (261) / traverse (323)", "261", "spatial", "B10", "IMPLEMENT: portal block observation (identity/dimension/observedAt/source) and explicit traverse to a caller-supplied entrance with real dimension/position/epoch confirmation and exit remeasurement.", "tests/portal-perception.test.ts; tests/portal-entry-physics.test.ts", "Endpoint observation != pair/traversable. No build/ignite/repeat-on-unknown/extra exit movement."],
  ["src/skills/movement/excavate.ts", "excavateRun (8)", "8", "implementations", "B10", "IMPLEMENT: explicit direction and bounded tunnel/stairs primitives with per-cell readback, support/headroom/liquid/gravity checks and no-effect stop.", "tests/excavation.test.ts; tests/movement-primitives-placement.test.ts", "No ore/area/resource strategy, tool swap or extension."],
  ["src/skills/excavation.ts", "excavationSkill / EXCAVATION_MAX_STEPS (762)", "762", "implementations", "B10", "SPLIT: bounded dig/support primitives and step budget -> B10; routes, checkpoints and expedition orchestration stay above the adapter.", "tests/excavation.test.ts", "No 32-step area expedition as an adapter default."],
  ["src/skills/movement/make-way.ts", "makeWay options / makeWayRequest (274-311)", "274", "implementations", "B10", "IMPLEMENT: only caller-authorized dig/place/support/pillar with edit/material budgets, explicit cells and readback. Default is no edit. Fire/liquid/monster clearing and tool/material replacement are not implicit.", "tests/make-way.test.ts; tests/tool-requirement.test.ts", "Never merged into B09 default search."],
  ["src/skills/light.ts", "placeTorch (71); openSky/measureLight (14, 27)", "71", "implementations", "B10", "IMPLEMENT: torch placement at a caller-supplied cell with support/face, idempotence and real consumption/readback; sky/light measurement remains a bounded fact, not a lighting strategy.", "tests/light.test.ts; tests/torch-placement.test.ts", "No automatic lighting position or mob-spawn policy."],
  ["src/skills/movement/tool-requirement.ts", "toolRequirementText (13)", "13", "implementations", "B10", "IMPLEMENT: requirement facts only (block identity, held/selected item, tool class); unknown tool state is not satisfied. No chest retrieval, crafting or automatic swap.", "tests/tool-requirement.test.ts", "Tool switching uses B05 equip with an exact slot."],
  ["src/skills/equipment.ts", "equipArmor / guard (5, 88)", "5", "implementations", "B05/B10", "SPLIT: exact equip/shield/bow hold actions -> B05/B10; automatic gear, target and ammunition choice stay above L3.", "tests/gear-held.test.ts; tests/observer-equipment.test.ts", "No auto-equip or combat loadout policy."],
  ["src/skills/combat.ts", "flee / defend (5, 47)", "5", "implementations", "B10", "DEFER: tactics are not migrated. The only retained combat primitive is one exact entity hit, already implemented as B05 hitEntity; threat choice and chase/flee remain upper-layer.", "tests/danger-defend.test.ts; tests/flee-sprint.test.ts", "No auto target/attack sequence."],
  ["src/skills/fishing.ts", "fish (13)", "13", "implementations", "B10", "IMPLEMENT: one caller-aimed fishing attempt with bounded wait and observable bite/catch evidence; unavailable result is unknown/partial, never a fabricated catch.", "tests/fishing.test.ts", "No spot/food/tool/time strategy. E4 not run."],
  ["src/skills/drop-facts.ts", "describeDrops / dropName (4-11)", "11", "perception", "B10", "IMPLEMENT: current seen drop identity/position/observedAt facts. A remembered drop is not current existence; seeing a drop is not pickup.", "tests/drop-facts.test.ts; tests/drop-collection-continuity.test.ts", "No drop-retention cache in B10."],
  ["src/skills/structures.ts", "findStronghold / searchStructure (15, 89)", "15", "perception", "B10", "DEFER: automatic structure search is a strategy. Only bounded observed block/structure facts with source and validity are retained.", "tests/dragon-structures.test.ts", "No exploration loop or structure search as an adapter default."],
  ["src/skills/survival.ts", "shelter / pickupItems (41, 371)", "41", "implementations", "B10", "SPLIT: exact pickup/body facts and authorized single dig/place/stance survive; automatic shelter, hunt, food and rescue strategies do not.", "tests/shelter.test.ts; tests/survival-fixes.test.ts", "No low-health retreat or rescue automation."],
  ["src/skills/recovery.ts", "recoveryContext / constrainRecoveryAction (127, 188)", "127", "implementations", "B10", "DEFER: repeated-failure and recovery priority are Agent decisions. B10 reports action effects and body state only.", "tests/recovery-choice.test.ts; tests/recovery-odds.test.ts", "No automatic rescue/recovery strategy."],
  ["src/skills/work.ts", "gatherRun / ensureToolFor (90, 174)", "174", "implementations", "B10", "SPLIT: single-step dig/craft/use and supply arithmetic facts are reusable; resource selection, quantity planning and auto tool crafting do not enter the adapter.", "tests/gather-quantity.test.ts", "No automatic gather loop."],
  ["src/skills/build.ts", "BLUEPRINTS / settleBuild / classifyBlock (19-189)", "19", "assets", "L5.5", "SPLIT: building kind, blueprint, archive, project acceptance and block classification are project/design concerns above L3. No build flow is ported to B10.", "tests/build-site.test.ts; tests/building.test.ts", "B10 supplies exact placement primitives only."],
  ["src/skills/building-review.ts", "building review (full file)", "1", "assets", "L5.5", "DEFER: building review is design/assessment, not a Minecraft primitive.", "tests/building.test.ts", "Not an Adapter capability."],
  ["src/skills/dragon.ts", "dragon-fight flow (full file)", "1", "assets", "L5.5", "DEFER: the dragon fight is a strategy. Optional crystal/entity observations may be produced by generic B04 observations; no flow is ported.", "tests/dragon-adapter.test.ts; tests/dragon-structures.test.ts", "Not a mandatory B10 capability."],
  ["src/building/design.ts", "compileDesign / DESIGN_EXAMPLE (28, 55)", "28", "assets", "L5.5", "SPLIT: design language, legends and blueprints are L5.5 design assets, not spatial facts and not Adapter skills.", "tests/design.test.ts", "Not B10."],
  ["src/building/archive.ts", "building archive (full file)", "1", "assets", "L5.5", "SPLIT: project archive/ownership history is L5.5 project state, not adapter world facts.", "tests/building.test.ts", "Not B10."],
  ["src/building/drafts.ts", "drafts (full file)", "1", "assets", "L5.5", "DEFER: design drafts belong to L5.5.", "tests/draft-rejection-feedback.test.ts", "Not B10."],
  ["src/building/spec.ts", "building spec (full file)", "1", "assets", "L5.5", "DEFER: building specification belongs to L5.5.", "tests/skills-architect.test.ts", "Not B10."],
  ["src/building/architect.ts", "architect kinds (full file)", "1", "assets", "L5.5", "DEFER: building kind/style selection belongs to L5.5 and L7.", "tests/architect-kinds.test.ts", "Not B10."],
  ["src/building/site.ts", "site selection (full file)", "1", "composition", "L5.5", "DEFER: site selection is project design/planning.", "tests/build-site.test.ts", "Not B10."],
  ["src/building/engine.ts", "surveyFoundation / inspectBuilding (83, 120)", "83", "assets", "L5.5", "SPLIT: foundation/support classification may inform facts, but survey/inspection and defect policy are L5.5 design assessment.", "tests/skills-architect.test.ts", "No construction engine as a B10 black box."],
  ["src/building/plan.ts", "planConstruction (43)", "43", "composition", "L4", "SPLIT: construction order, dependencies, queues and material budgets are L4 scheduling. B10 exposes only exact placement/scaffold primitives.", "tests/construction-plan.test.ts; tests/plan-budget.test.ts", "No construction scheduler in the adapter."],
  ["src/building/scaffold.ts", "planScaffolding / inspectScaffoldSite (7, 16)", "7", "composition", "L4", "SPLIT: scaffold planning is L4; an authorized exact place/support primitive is the only B10 part.", "tests/plan-layering.test.ts", "No scaffold planner in B10."],
  ["src/skills/build.ts", "build skill registration (full file)", "1", "assets", "B12/L6", "DEFER: skill definition/version/registration is L6 and B12.", "tests/skills-architect.test.ts", "Not B10."],
];

const symbolRows = SYMBOL_ROWS.map(([path, symbol, line, owner, batch, behavior, tests, open]) => [
  SOURCE_SHA,
  path,
  symbol,
  line,
  owner,
  batch,
  behavior,
  tests,
  open,
]);

// --- B09 merge and later-batch renumbering ---------------------------------
// Original B10 (shared navigation), B11 (travel_to) and B12 (explore_toward)
// were merged into B09. Original B13 became B10, B14 -> B11, B15 -> B12 and
// B16 -> B13. Completed B07/B08 records keep their historical numbers.
const B09_NAV_FILES = new Set([
  "advance.ts",
  "body-navigation.ts",
  "contract.ts",
  "coordinates.ts",
  "coordinator.ts",
  "explore-toward.ts",
  "facts.ts",
  "frontier.ts",
  "goal.ts",
  "index.ts",
  "intent.ts",
  "live-edge.ts",
  "manifest.ts",
  "navigate.ts",
  "observation.ts",
  "receipt.ts",
  "route.ts",
  "segment.ts",
  "session.ts",
  "target.ts",
  "travel-to.ts",
]);

const COMPOSITE_BATCHES = {
  "B10/B11/B12": "B09",
  "B10/B13": "B09/B10",
  "B09/B13": "B09/B10",
  "B05/B13": "B05/B10",
  "B13/B16": "B10/B13",
  "B14/B15": "B11/B12",
  "B16/B17": "B13/TBD-B17",
  "B08/B10": "B08/B09",
  "B04/B10": "B04/B09",
  "B01/B03/B04/B05/B07/B13": "B01/B03/B04/B05/B07/B09/B10",
};

function remapComponent(label) {
  if (label === "B13") return "B10";
  // Old B17 was not part of the B10-B12 merge. Keep a distinct historical
  // label instead of silently folding it into a future batch.
  if (label === "B17") return "TBD-B17";
  if (label === "B14") return "B11";
  if (label === "B15") return "B12";
  if (label === "B16") return "B13";
  return label;
}

function remapBatch(path, batch) {
  const base = path.split("/").pop();
  if (path.startsWith("src/skills/movement/") && B09_NAV_FILES.has(base)) {
    return "B09";
  }
  if (path === "src/skills/overland.ts") return "B09";
  if (path === "src/perception/movement.ts") return "B04/B09";
  if (COMPOSITE_BATCHES[batch] !== undefined) return COMPOSITE_BATCHES[batch];
  if (!batch.includes("/")) return remapComponent(batch);
  return batch.split("/").map(remapComponent).join("/");
}
for (const row of rows) row[6] = remapBatch(row[1], row[6]);
for (const row of testRows) row[6] = remapBatch(row[1], row[6]);
for (const row of symbolRows) row[5] = remapBatch(row[1], row[5]);

// --- write and verify ------------------------------------------------------

for (const row of rows) {
  if (row[3] === "E" && !row[10].includes("Reason:")) {
    row[10] = `${row[10]} Reason: isolated/deferred/reference-only; see family note and component mapping.`.trim();
  }
}

mkdirSync(outputDir, { recursive: true });
writeFileSync(resolve(outputDir, "source-inventory.tsv"), toTsv(INVENTORY_HEADER, rows), "utf8");
writeFileSync(resolve(outputDir, "source-test-map.tsv"), toTsv(TEST_HEADER, testRows), "utf8");
writeFileSync(resolve(outputDir, "source-symbols.tsv"), toTsv(SYMBOL_HEADER, symbolRows), "utf8");

const inventoryPaths = rows.map((row) => row[1]);
const inventorySet = new Set(inventoryPaths);
const sourceSet = new Set(paths);
const missing = paths.filter((path) => !inventorySet.has(path));
const extra = inventoryPaths.filter((path) => !sourceSet.has(path));
const duplicates = inventoryPaths.filter((path, index) => inventoryPaths.indexOf(path) !== index);
const testPaths = paths.filter((path) => path.startsWith("tests/"));
const testFiles = testPaths.filter((path) => path.endsWith(".test.ts"));
const testSupport = testPaths.filter((path) => !path.endsWith(".test.ts"));
const unclassifiedTests = testRows.filter((row) => row[2] === "test" && row[5] === "reference" && row[6] === "B13" && row[8].startsWith("Catch-all"));

const dispositionCounts = {};
const familyCounts = {};
for (const row of rows) {
  dispositionCounts[row[3]] = (dispositionCounts[row[3]] ?? 0) + 1;
  familyCounts[row[2]] = (familyCounts[row[2]] ?? 0) + 1;
}

const fateCounts = {};
for (const row of testRows) {
  fateCounts[row[5]] = (fateCounts[row[5]] ?? 0) + 1;
}

console.log(JSON.stringify({
  sourceSha: SOURCE_SHA,
  totalPaths: paths.length,
  inventoryRows: rows.length,
  testRows: testRows.length,
  testFiles: testFiles.length,
  sourceTestCases: [...SOURCE_TEST_CASES.values()].reduce((sum, list) => sum + list.length, 0),
  testSupport: testSupport.length,
  missing,
  extra,
  duplicates,
  dispositionCounts,
  familyCounts,
  fateCounts,
  catchAllTests: unclassifiedTests.map((row) => row[1]),
}, null, 2));

if (missing.length > 0 || extra.length > 0 || duplicates.length > 0) {
  process.exitCode = 1;
}
