# curio-minecraft-adapter

Minecraft Java 1.20.1 game adapter for Ludens L3, implemented with
Mineflayer 4.39.0.

## Scope

The committed runtime exposes the B03 single-owner connection lifecycle and
environment identity, the B04 observation surface, the B05 bounded action
surface, and the B06 durable operation ledger:

- `createMinecraftAdapter(config, options)` constructs one owner without I/O.
- `initialize()` opens one connection, waits for the first `spawn`, and
  rejects on create failure, kick, pre-spawn end, timeout, or shutdown.
  A kicked-before-spawn connection fails immediately and requests one
  bounded close instead of waiting forever for `end`.
- `shutdown()` requests one termination, waits for the SDK to confirm
  disconnect, and reports an unconfirmed close instead of claiming success.
- The same owner exposes `coreView` (`GameAdapterPort`) and
  `getSkillAdapterPort(binding)` (`SkillAdapterPort`); both read the same
  connection, environment identity, source epoch, and lifecycle state.
  `portId`/`scopeId` are supplied by the composition layer.
- `readEnvironmentIdentity()` reports the Minecraft-specific identity:
  `gameVersion`, `serverIdentity`, `worldIdentity`, `ownerId`, `dimension`,
  `sourceEpoch`, and `environmentRevision`. `ownerId` is the per-instance owner
  token composition can bind to spatial action evidence. L4 reads the game-agnostic
  `AdapterEnvironmentSnapshot` from `getEnvironment()`.
- `captureSnapshot(options?)` returns a bounded, read-only Minecraft
  observation snapshot: environment, self pose/eye/vitals, inventory,
  nearby entities, cursor/body blocks and explicit `unknown`/`not_loaded`
  states. `current_view`, `local_sensor`, `reported` and rule-derived
  origins stay separate; unavailable values never become `false`/`0`.
  B10 adds self `in_water`/`in_lava`/`elytra_flying`/`vehicle`/`held_item`
  facts and a dropped-item identity on item entities. A missing vehicle view
  is `unknown`, `null` is a confirmed "not riding", and a dropped item is
  reported only when the SDK exposes its stack. `sampleCells` (at most 16
  exact cells) adds bounded `local_sensor` samples outside the proximity
  radius for edit and portal evidence. The five fixed self facts reduce the
  per-capture entity budget by five (the snapshot remains bounded).
- `readBlocks(positions)` reads 1-32 exact integer cells as a bounded
  `local_sensor` fact: block name, state id, properties and observation time.
  An unloaded cell is `not_loaded`; an unreadable block or transport is
  `unknown`. It performs no scan and never treats an unread cell as air.
- `eventSource` is a Core `GameEventSource` with live
  `capabilities.sourceEpoch`; `createEventNormalizer(sessionId)` binds the
  trusted Session id chosen by composition. Events cover connection
  spawn/end/kick/dimension, entity spawn/remove, player health/hurt/death/
  respawn and chat. The source id is stable and each owner instance gets a
  distinct instance token inside `sourceEpoch`/`sourceEventId`.
- `sampleGameClock()` separates wall-clock `sampledAt`, server
  `worldAgeTicks`, `dayTime`, world day and `onlineState`. Offline/paused/
  gap intervals never become experienced game ticks; uncertain server pause
  stays `unknown`.
- `respawn: false` is explicit and the adapter also drops the SDK's
  creative `win_game` respawn write; no automatic respawn, reconnect,
  Viewer, periodic repair, tool selection or implicit Base Skill exists.
  Declared Base Skills run only when L4 dispatches an exact registered
  operation. After a terminal disconnect, the composition creates a new
  owner for a new source.
- `actions` exposes twelve bounded B05 body primitives:
  `look`, `pressKeys`, `moveStep`, `walkWaypoints`, `mineCell`, `placeCell`,
  `interact`, `useItem`, `useItemHold`, `hitEntity`, `equip` and `dismount`.
  Every call takes an exact target and bounded parameters, returns a
  short-lived receipt, and is never queued or replayed. `useItemHold` is one
  explicit continuous use (shield block, bow draw, fishing cast) with a
  bounded duration; it is not a combat or survival loop. `walkWaypoints`
  holds forward across up to 16 same-height absolute waypoints in one call,
  re-aims at each, and reports the measured number reached; it is the bounded
  surface a navigation window can use, not a pathfinder or destination
  chooser. The adapter does not choose a target, tool, item, route, tool
  upgrade, material, mount or attack follow-up.
- Each receipt separates request admission (`acceptedAt`), the first SDK
  side effect (`startedAt`), the SDK outcome (`returned`/`threw`/`unknown`),
  the observed target effect and `effectsKnown`. For actions with game
  readback, `completed` means the target effect was observed. Chat
  completion covers SDK dispatch. Receipts carry the
  action id, source epoch, environment revision, trusted world identity,
  generation and owner id, exact target, expected and
  observed effects, before/after B04 capture ids, window event ids and
  bounded diagnostics. `actionId` is not an L4 `operationId` and is never
  persisted.
- The same owner serializes actions. A concurrent request is rejected with
  `action_in_progress`; it is never queued. Control keys are released on
  every completion, cancellation, timeout, error, disconnect and shutdown
  path. An unconfirmed release is reported as `unknown`, not success.
- Gameplay client packets are admitted only when the connection is `ready`
  and its owner token is current. The login-physics writes needed by the
  locked SDK (`position`, `position_look`, `flying`) pass during `starting`;
  application packets are dropped with a diagnostic. `closing`/`ended`
  drops all gameplay writes, and B03's implicit respawn guard remains.
  Latent action callbacks cannot write on a retired connection.
- `readActionDiagnostics()` returns the bounded ring of dropped writes,
  rejected concurrent actions, unconfirmed control releases and environment
  changes during an action. It never exposes the SDK bot or client.
- `look` only turns the body. `pressKeys` uses a fixed control allowlist and
  a 50–10000 ms bound. `moveStep` is one horizontal segment (0.25–8 blocks,
  ≤5 s) with a hazard/edge stop; it is not navigation. `walkWaypoints` follows
  one bounded same-height waypoint window (1–16 waypoints, ≤5 s), keeping
  forward held and re-aiming at each waypoint; it returns the measured
  `waypointProgress` and the reached waypoint positions, and stops on hazard,
  edge or unreadable terrain (unreadable cells are `terrain_unknown`, never
  air). `mineCell` and
  `placeCell` use exact integer cells and read the target back before and
  after. For an adjacent horizontal floor placement, `sneak: true` lets a
  grounded player turn and creep toward the edge of the supporting block for
  up to 900 ms to expose its outward face. The player stops moving forward
  and holds sneak through placement. Loss of footing, excessive drift, an
  obstructed face, or cancellation stops the attempt. A visible attachment
  already in reach takes priority when the caller omits the support and face.
  `interact` uses an exact block position or entity id. `useItem`
  requires the exact item and an explicit target. `hitEntity` sends one
  attack and reports the attack without claiming its causal effect.
- `actions.chatSend({ message, signal })` and the `chat.send` Base Skill
  dispatch one caller-supplied public message. The adapter trims the text,
  rejects slash commands and disallowed characters, and enforces a limit of
  1–256 Unicode code points. Each owner enforces 2,500 ms between successful
  dispatches and waits 15,000 ms before dispatching the same last message.
  Cancellation before dispatch prevents the write. A completed chat receipt
  records the submitted text and SDK dispatch. Server acceptance and peer
  reception remain unconfirmed. The owner drops its own public-chat echoes
  and sanitizes peer text before recording `chat.message` facts.
- The manifest declares `observation.snapshot`, `observation.event_source`,
  `observation.game_clock`, `observation.blocks`, the B05 body actions
  (including `action.use_item_hold`), the B07 window/inventory actions and
  `observation.window_inventory`, plus the normalized event types. It remains
  a declaration, not a grant.
- With `operationLedger` configured, `getSkillAdapterPort(binding)` is the real
  B06 port: it resolves only exact five-field identities from
  `baseImplementations`, and the returned implementation's `invoke` is wrapped
  by a durable ledger. An `operationId` is bound to one implementation,
  normalized-input fingerprint, effect declaration and trusted world context.
  Before any call that may write the game, the ledger persists `dispatching`;
  a repeated request returns the stored result or an explicit `unknown` and
  never enters a primitive again. `getOperationStatus` reads only persisted
  state, so recovery queries issue no game command.
- Every operation records the trusted `worldIdentity`, `worldGeneration`,
  character (`username`), dimension, source epoch, environment revision and
  owner as evidence context. Persistent dispatch requires an explicit
  `worldIdentity` and `worldGeneration`; without them the L4 path fails closed
  while local `actions.*` calls keep working. Another binding cannot read the
  record, and a world/character change isolates the old evidence and blocks a
  new dispatch for that id.
- `reserveEffect`/`settleEffect` are idempotent per `operationId`. Strict
  reservation is a binding-scoped dispatch budget configured with
  `effectLimits`; it is not an inventory lock. Supported consumption keys are
  `block:edit` and `item:<name>`; any other declaration returns
  `unsupported` (L4 records `estimated`). Repeating a settlement does not
  double-charge, a conflicting settlement keeps the original and leaves a
  diagnostic, and an unknown effect boundary is never settled to zero.
- The storage backend is a minimal file ledger under the composition-owned
  `operationLedger.directory`: exclusive hard-link creation, conditional
  versioned updates under a namespace lock, and no I/O during construction
  or port lookup. Corrupt or unreadable records fail closed without
  dispatching.
- A trusted base implementation may call `request.reportProgress` after it
  confirms a real sub-step. The ledger assigns `sequence` and `eventId`,
  persists a bounded history (default 32 events, configurable up to 1024) in
  the same operation record before notifying operation-scoped subscribers,
  and stops accepting reports once the operation leaves `dispatching`.
  Progress never changes the final result, effects or budget, and
  `subscribeOperationProgress` is optional for older adapters.
- A cancelled action's write permission is revoked before its receipt is
  returned. Every SDK call that can write a gameplay packet runs in a
  per-action `AsyncLocalStorage` permit, so a late SDK continuation (for
  example Mineflayer's `activateEntity` after `await lookAt`) cannot write
  even after the next action started. Control-state presses and releases are
  governed by the single control lease, not by the packet permit. Bounded
  cancellation cleanup may write only its bound packet: `block_dig` for both
  a dig stop and the locked SDK's `deactivateItem` release. Dropped late
  writes are recorded as `write_blocked_revoked_action`.
- Tool/item slot switching requires an explicit `inventorySlot`; an item
  already held is used directly. Preparation and the main action report
  separate evidence, and an invoked-but-interrupted preparation is never
  reported as `not_invoked` with a known zero effect. An explicit slot binds
  the exact stack identity (type, metadata, NBT hash, durability and count),
  not only the display name.
- B07 adds a bounded window transaction surface: `readWindow()` reports the
  live window session (owner, source epoch, dimension, window type/id,
  revision, every window slot, canonical player slots, cursor and a
  `cursorKnown` flag), and `actions.windowClick`, `actions.transfer`,
  `actions.toss`, `actions.merge`, `actions.craft`, `actions.furnace`,
  `actions.trade`, `actions.anvil` and `actions.enchant` execute one frozen
  plan. A missing slot entry means unknown; `null` is a confirmed empty slot.
  A container transaction may open one exact block, and every click is a
  server-confirmed 1.20.1 transaction followed by `_syncWindow` when the
  locked SDK exposes it.
- Container contents observations are exposed through
  `readContainerFacts()` with the real world/generation, dimension,
  observation time, position, confirmed-empty state and a stale flag. They are
  not an operation ledger and not a WorldMemory replacement.
- B07 window confirmation now requires the server sync and the final slot
  readback. A transfer whose sync throws is `unknown`, not `completed`; a
  fully moved stack is confirmed when the source reads back as a confirmed
  empty slot. A craft is `completed` only after sync plus destination count and
  used-material readback agree; a server rollback reports the observed restored
  materials/empty output and stays `partial`/`unknown` instead of claiming the
  planned consumption. Effect accounting follows the readback, not local click
  counts.
- B07 item effect accounting separates `consumed`, `produced`, `moved`,
  `transformed` and `residual` changes. The ledger maps only `consumed` to the
  existing `item:<name>` effect; a player→chest transfer is a move, not a
  consumption. An unconfirmed consumption keeps the reservation unknown
  rather than settling it to zero.
- Operation binding identifiers are structurally encoded (`portId "a:b"` +
  `scopeId "c"` cannot collide with `"a"` + `"b:c"`). B06 records are read
  from the legacy namespace only when their stored binding matches, migrated
  on the next write, and never redelivered. A stale lock holder cannot commit
  over a newer immutable version.
- Mining completes only when the exact cell reads back as air or fluid (the
  original block was removed); a change to another non-air block is preserved
  as an unattributed world change, not a completion. Self-use completes only
  when the requested item itself was consumed. Placement separates the visible target effect from measurable
  consumption, and an unreadable inventory never becomes zero consumption.
  `moveStep` measures signed progress along the requested heading and reads
  the final position, support and grounded state after the landing wait.
- B08 adds an opt-in `@ludensagent/minecraft-adapter/spatial` entry that owns a
  real `@ludensagent/minecraft-3d-memory` session and implements the frozen L5.4
  `SpatialFactsPort`. Construction performs no I/O; `initialize()` opens the
  configured SQLite path, `checkpoint()` is the only save boundary, and
  `close()` reports dirty or unconfirmed persistence instead of claiming a
  save. `worldId`, generation, dimension and source epoch stay distinct; the
  backend world id is a deterministic generation-scoped encoding of the
  composition-supplied `worldId`.
- Action receipts now carry the trusted adapter `worldIdentity`, composition
  `worldGeneration` and the adapter instance `ownerId`. `ingestActionResult` binds both (and the
  dimension) to the spatial owner before writing any cell; a receipt from
  another world, generation or (when configured) adapter owner instance is
  rejected with `world_mismatch` / `generation_mismatch`. Actions without a
  configured generation fail closed for spatial ingestion, so a consumer that
  ingests action evidence must pass the same `worldGeneration` to
  `createMinecraftAdapter` and to the spatial owner, and may bind
  `adapterOwnerId` to `readEnvironmentIdentity().ownerId`.
- Spatial ingestion accepts only direct B04 `current_view`/`local_sensor`
  block samples and B05 target readbacks. `unknown`, `not_loaded`, reported,
  inferred, historical and unconfirmed action samples never become observed
  cells. One cell sampled twice is reduced deterministically. A confirmed B05
  effect may carry the durable B06 `operationId` for correlation; an
  unconfirmed effect never does, and no `operation.status` alone writes a
  cell. B07 container facts persist only the shell anchor (dimension,
  position, observation time, stable external ref); slot contents and
  `confirmedEmpty` are deliberately dropped because inventory remains
  host-led, and a shell already marked stale by the caller's freshness bound
  is rejected rather than re-asserted as current.
- The spatial port's `readWindow` returns bounded immutable snapshots for a
  3D metric window or a seed/hop neighbourhood. Each read is limited by
  partitions, elements, snapshot bytes, result bytes and wall time; never
  recorded sections count as `unknown` with an `unobserved` gap, while only a
  budget cut returns `truncated`/`unscanned`. A read never returns a positive
  result for an unread range. `describe` reports the real voxel frame, capabilities and
  limitations; `validateRefs` returns `unchanged`, `changed`, `unavailable`
  or `unverifiable` and never compares a latest value against an old ref.
  `subscribeChanges` queues only accepted partition/element changes and does
  not run analysis in the backend callback.
- Restored evidence is reported STALE until the same cell is observed in the
  current source epoch, even though the backend persisted its FRESH bit; each
  owner adds an instance token to the observer session, so a reused configured
  session prefix and epoch still cannot make restored evidence look current.
  This backend contract gap is recorded in the migration ledger. No room, cave,
  fortress or building interpretation is performed here, and no spatial
  query is registered as an L6 Skill or LLM Tool.
- B09 adds an opt-in `@ludensagent/minecraft-adapter/navigation` entry with one
  owner-scoped Navigation Coordinator for `travelTo` and `exploreToward`. Both
  freeze the delegation, scope, start pose, budget, allowed modes and
  cancellation before searching; share bounded current-evidence route search,
  live-edge verification, one B05 segment at a time, measured post-movement
  state, spatial ingestion, cumulative budget and continuation; and keep
  distinct task predicates. `travelTo` reports `ARRIVED` only from a measured
  stance that satisfies the original exact/near/reach predicate. `exploreToward`
  requires a caller-supplied bearing and lateral authorization, treats the
  unknown frontier as a probe target rather than an open path, and never
  changes direction on its own. Before falling back to that probe it re-reads
  the reachable search boundary's unresolved cells (at most 16, including the
  stance beyond the edge) and re-searches only when the read changed evidence;
  these reads share the cumulative frontier-probe and surface-read budgets. Reaching the requested distance is reported as
  a real `STOPPED/distance_met`, not as exploration success; `EXPLORED` is
  reserved for `until-visible`, which currently requires the crosshair target
  (`view.target_entity`, `current_view`). A nearby `local_sensor` entity alone
  never satisfies visibility.
- Cancellation, scope and budget are dispatch guards, not after-the-fact
  classifications: a pre-cancelled signal performs no search or action; a
  world/dimension/epoch/session/environment change during search, verification
  or between `look` and `pressKeys` blocks the write; distance and action
  budgets are checked before each dispatch. A dispatched movement is measured
  on success, cancel, blocked and failure paths, so real partial displacement
  is charged; an unmeasurable displacement is reported as unknown, never as
  zero.
- An action that returns `unknown`, an unconfirmed control release or an
  unknown effect boundary locks body control for this owner. Further
  delegations return `BLOCKED/unknown_recovery_required` and continuation is
  ineligible until composition/L4 explicitly reconciles the exact action id
  through `acknowledgeUnknownAction`, which clears only when its injected
  `reconcileUnknownAction` returns the same action id and resolution. This is
  an owner-scoped recovery gate, not a second ledger, and it does not survive a
  new owner/process. Reusing a `delegationId`
  without a valid continuation is rejected; only continuation may extend a
  budget, never reset it.
- Navigation search runs through a narrow seam on the same B08 spatial owner:
  the owner executes `searchLandRouteAsync` on its existing `VoxelMap`, loads
  at most a bounded set of committed Sections through its own
  `WorkingSetManager`, releases every lease, and returns detached immutable
  candidates with `executable: false` and `needsRevalidation: true`. A route
  whose first transition rests on stale, expired, foreign-session or unobserved
  evidence is downgraded from `FOUND`; every segment also re-verifies its live
  edge, support, hazard and revision before a B05 action. The freshness gate
  covers the full 0.6 x 1.8 body footprint and sweep; observed halo cells must
  also be current, while unobserved halo cells are left to the geometry
  evaluator's neighbour gaps.
- The coordinator ingests its first measured snapshot into the same spatial
  owner and requests a bounded `navigationSampleRadius` block sample
  (`local_sensor`, at most 48 cells) so a cold library can obtain the current
  head, support and next-step cells. It does not scan the world or treat
  unread cells as air.
- Supported segment geometry follows the backend's actual candidates: unit
  walk/step/drop (including diagonal and half-block step), multi-block drops up
  to four blocks, and same-height single-axis (cardinal) jumps of one or two blocks; diagonal jump candidates stop with an explicit capability reason. Ladder candidates
  stop with an explicit capability reason instead of re-searching. Step, jump
  and drop execution still uses bounded `look`/`pressKeys` and measured
  verification; physical reliability is unverified without E4.
- After the asynchronous start/per-loop spatial ingestion, navigation re-checks
  cancellation and scope before evaluating arrival; a cancel or environment
  change during ingest cannot produce `ARRIVED`. An explore continuation that
  omits `origin` recovers the frozen origin from the prior delegation instead
  of re-deriving it from the new position. An exact continuous `feet` target
  with an integral horizontal offset is routed normally; a fractional offset
  within one block at the same height is reached by one verified local
  `walkWaypoints` alignment, bounded to two attempts and subject to the
  distance and allowed-mode budgets. Farther or vertically offset fractional
  targets are still refused as `unsupported_continuous_feet_target` before
  search/action and must use a `cell` or `near` arrival.
- Navigation uses the caller's destination or bearing. Digging and bridging
  require explicit edit authorization. For example,
  `editAuthorization: { place: true, bridgeItems: ["cobblestone"], maxEdits: 4 }`
  allows up to four local floor placements using available cobblestone.
  Excavation can request the same sneaking placement with its `floorBlock` input.
  Each movement segment uses the local B05
  `look`/`moveStep`/`walkWaypoints`/`pressKeys` surface. A formal public navigation Base invoke
  with one L4 `operationId` and B06 persistence is still composition work;
  internal segments carry local action/segment ids and evidence.

Mineflayer 4.39.0 returns `null` from `blockAtCursor`/`entityAtCursor` when
pitch or yaw is exactly zero or the entity height is missing. The snapshot
therefore marks those cursor samples `unknown` with a diagnostic instead of
claiming "nothing in sight".

B02 adds the migration inventory, a consumer-side static preflight sample,
and an installable package artifact. B03 hardens that preflight for
transitive dependency resolution, deterministic trusted-builtin approvals,
and package-local knowledge identity. B11 adds reviewable 1.20.1 knowledge
assets and the explicit L5.2 ingestion seam; the adapter still does not
construct or own a Knowledge backend, register a Skill, grant permissions,
or execute a Skill unless composition explicitly calls it.

## Usage

```ts
import { createMinecraftAdapter } from "@ludensagent/minecraft-adapter";

const adapter = createMinecraftAdapter(
  {
    host: "127.0.0.1",
    port: 25565,
    username: "Curio",
    version: "1.20.1",
  },
  {
    // Trusted composition values; not derived from the package or model.
    worldIdentity: "ludens:world-alpha",
  }
);

// The owner is ready after its first spawn.
await adapter.initialize();

const core = adapter.coreView;
const l4 = adapter.getSkillAdapterPort({
  portId: "ludens-port",
  scopeId: "ludens-scope",
});
const environment = await l4.getEnvironment();
const identity = adapter.readEnvironmentIdentity();

const snapshot = adapter.captureSnapshot();
const clock = adapter.sampleGameClock();

// Exact, bounded operations. The caller supplies every target.
const looked = await adapter.actions.look({ yaw: Math.PI / 2, pitch: 0.2 });
const mined = await adapter.actions.mineCell({
  position: { x: 12, y: 64, z: -3 },
  expectedBlock: "dirt",
});
const placed = await adapter.actions.placeCell({
  position: { x: 14, y: 64, z: -3 },
  item: "dirt",
  support: { x: 13, y: 64, z: -3 },
  face: "east",
});
// `mined.status`/`placed.status` are completed only after a readback.
// Unknown, partial and cancelled outcomes stay distinct.
const diagnostics = adapter.readActionDiagnostics();

// B07: an exact window transaction. The caller supplies the container,
// slots, item identity and count; the adapter never chooses a stack or
// another container.
const window = adapter.readWindow(); // sessionId, slots, playerSlots, cursor
const moved = await adapter.actions.transfer({
  source: { namespace: "player", slot: 36 },
  destination: { namespace: "window", slot: 0 },
  count: 3,
  item: { name: "stone" },
  container: { position: { x: 12, y: 64, z: -3 }, expectedBlock: "chest" },
  closeContainer: true,
});
// moved.effectAccounting.moved records the transfer; it is not a consumed
// item effect. moved.window reports before/after slots, clicks and residue.
const containers = adapter.readContainerFacts();

const unsubscribe = await adapter.eventSource.subscribe((raw) => {
  // Raw Minecraft facts; normalize with a trusted Session id.
});
const normalizer = adapter.createEventNormalizer("session-id");
// Composition stamps environmentBindingId itself.

unsubscribe();
await adapter.shutdown();
```

### Spatial facts and L5.4 integration

The spatial entry is separate so consumers that do not opt in never load the
SQLite backend or the L5.4 contract artifact. `@ludensagent/minecraft-3d-memory`
(`0.11.8`, fixed commit `2fab1c7`) and `better-sqlite3@^12` are optional peers;
composition installs the reproducible backend tarball and supplies the trusted
world scope.

```ts
import { createMinecraftSpatialMemory } from "@ludensagent/minecraft-adapter/spatial";
import {
  createSpatialFactsBridge,
  createSpatialCognitionProvider,
} from "@ludensagent/cognitive-resources/spatial";

const spatial = createMinecraftSpatialMemory({
  databasePath: "/var/lib/ludens/world-alpha-generation-3.sqlite",
  sourceEpoch: adapter.readEnvironmentIdentity().sourceEpoch,
  sessionId: "session-alpha",
  world: {
    worldId: "composition:world-alpha", // trusted save identity, not host:port
    generation: "generation-3",
    adapterWorldIdentity: "ludens:world-alpha", // must equal adapter option
  },
});

await spatial.initialize(); // explicit; construction performs no I/O
const ingested = await spatial.ingestSnapshot(adapter.captureSnapshot());
if (!ingested.ok) {
  // Rejections carry a code and real detail; unknown cells are gaps, not air.
}
for (const fact of adapter.readContainerFacts()) {
  spatial.ingestContainerFact(fact); // shell anchor only
}
const result = await adapter.actions.mineCell({ position: { x: 12, y: 64, z: -3 } });
await spatial.ingestActionResult(result); // only a readback can become a cell

await spatial.checkpoint(); // the only explicit save boundary

// L5.4 consumes the frozen port; it never sees a live Section or the SDK.
const bridge = createSpatialFactsBridge({
  port: spatial,
  binding: spatial.createWorldBinding(),
});
const provider = createSpatialCognitionProvider({ facts: bridge });
const scope = spatial.createScope("overworld");
const context = {
  scope: { type: "world", worldId: "composition:world-alpha" },
  spatialScope: scope,
};
const overview = await provider.query(
  {
    operation: "overview",
    scope,
    limits: { /* bounded SpatialWorkLimits from composition */ },
    evidenceUse: "current-assessment",
    detail: "summary",
    target: {
      kind: "metric-window",
      bounds: {
        kind: "bounds-3d",
        frameRef: scope.frameRef,
        min: [0, 60, 0],
        max: [31, 79, 31],
      },
    },
    views: ["geometry", "topology"],
  },
  context
);
// overview.projection / assessments are L5 cognition, never written back to
// the voxel backend. Validate dependency refs before reusing a projection.

await spatial.close(); // returns dirty/unconfirmed instead of a false success
```

Create the spatial owner after the adapter has reached its first source epoch
(or call `bindSourceEpoch` with the current epoch). `spatial.createScope()` and
`createWorldBinding()` are composition helpers, not a second spatial contract.
A reconnect on the same physical map calls `bindSourceEpoch(newEpoch)`;
old-epoch observations and call sites are rejected, while the persistent cells
remain. A new world generation must use a
new database path or backend world id and must not reuse the old facts.

### Visibility scanner (opt-in)

The module host can run a bounded geometric visibility sampler inside the same
owner. It is off by default; enable it on the module, which requires the
spatial backend:

```ts
const module = createMinecraftAdapterModule({
  spatial: true,
  visibility: {
    // Optional partial overrides; the recorded baseline is 90x60 degrees,
    // 16 blocks, 48x27 rays, 4 ms slices and a 50 ms soft deadline.
    scan: { maxSurfaceEvidence: 512 },
    schedule: {
      coalesceWindowMs: 120,
      minScanIntervalMs: 400,
      idleRescanMs: 2_000,
    },
    writeBatchSize: 512,
    maxAirUpdates: 256,
  },
});
const host = await module.createHost(input);
// host.readVisibilityDiagnostics() reports starts, coalesces, revokes,
// the last scan/ingest, and the checkpoint/close result.
```

The owner exposes only a package-internal read seam (pose, dimension height
bounds, one exact block read, a `move` wakeup). The scanner samples the frozen
eye pose through a perspective FOV grid and traverses each ray with DDA. A
ray records the first supported occluding surface; plain glass is traversed,
fluids and unknown shape models stop conservatively, half slabs and doors use
the exact 1.20.1 state shape, unloaded cells become diagnostics, and an unread
or unknown cell never becomes air. A scan publishes evidence only after a ray
ends. Surface names are normalized, and reads carry the read-time clock.

The Host schedules scans after the connection is online, the spatial owner is
initialized and its source epoch/revision/dimension are bound. Triggers are:
one initial scan, eye displacement or view-angle changes (shortest yaw
difference), one short coalesce window that later signals do not extend, and a
low-frequency idle rescan. Pose and idle triggers share the minimum start
interval. At most one scan plus spatial ingest runs at a time and at most one
request is pending; after completion the latest pose is re-checked. A dimension
or epoch change stops the sampler, rebinds the spatial source context, and
resumes. Reconnect stops the old sampler, checks in and closes the old spatial
owner, builds a new owner, and opens a new spatial owner on the same database.
Shutdown stops new scans, waits for admitted scans/writes, checkpoints, closes
the spatial owner, and reports the confirmed/dirty/unconfirmed result.

The scanner writes through a package-internal seam on the real B08 owner: it
reuses the serialized ingest queue, residency preparation and `observeBatch`.
Surface evidence is written as `vision`/`seen` with the read time. Air
candidates update only already-resident cells that already have occupied
evidence and only when the air read is strictly newer; they never load a
section and never turn an unobserved cell into a confirmed empty one. The batch
is bounded (default 512, air updates first) and gap counts remain diagnostics
only. The public `MinecraftSpatialMemory` and `./spatial` contract are
unchanged.

Evidence is E1 (controlled geometry, budgets, scheduler and real spatial
readback), E2 (a controlled Ludens Session assembled from the real Host, B08
and adapter-owned dimension/scope reads the scanned voxel through the P7
provider) and E3 (a separate process restores a checkpointed surface and a new
observation refreshes it). Real Minecraft 1.20.1 E4 and the performance
comparison against a real server and action load are **Not Run** because no
server/JDK runtime is available in this workspace. The generic sampler
therefore stays opt-in; the Minecraft deployment example enables it explicitly.

### Entity and sound perception (opt-in)

The Host can also produce bounded current entity evidence and short-lived
protocol sound clues. Both are off by default and do not require the spatial
backend:

```ts
const module = createMinecraftAdapterModule({
  spatial: false,
  entities: {
    scan: { maxDistance: 80, horizontalFovDegrees: 105, verticalFovDegrees: 70 },
    schedule: { minScanIntervalMs: 250, idleRescanMs: 500 },
    validityMs: 1_000,
  },
  sound: {
    buffer: { capacity: 16, validForMs: 3_000, dedupeWindowMs: 250 },
  },
});
const host = await module.createHost(input);
const summary = host.readPerceptionSummary(); // bounded, read-only
// { entities: [...<=5], sounds: [...<=3], entityStatus, soundStatus }
```

Entities come only from the SDK's synchronized `bot.entities`. The owner drops
self, invalid, unreadable and unsized entries and returns a bounded nearest
list. The scanner applies an independent 80-block distance and 105x70 FOV,
then casts at most two LOS rays at the 50% and 90% body heights through the
same AVS geometry used by the block scanner. A point must be reported `clear`
to become `seen`; a wall, an unloaded block, an unknown shape, a budget cut or
an unavailable pose leaves the entity unconfirmed. Entity scans have their own
scheduler (pose changes plus a short periodic check), a 1-second summary
validity window, and never write the spatial map.

Sounds use the locked Mineflayer named `soundEffectHeard` path plus the two
verified 1.20.1 ghast world events (1015 warn, 1016 shoot). The compatibility
`hardcodedSoundEffectHeard` callback is deliberately ignored so a named sound
is counted once; world events without a known ID are ignored. A clue records
the receipt time, the compass sector and a coarse distance band computed from
the eye at receipt (or unknown), and the protocol source. Duplicates in the
same direction sector merge within 250 ms, entries expire after 3 s, capacity
is bounded, and all clues are cleared on dimension/owner change, disconnect
and shutdown. A sound clue means the connection received the signal; it does
not claim the source entity or the client's audio experience.

`readPerceptionSummary()` is the composition seam for `fast`/`deliberate`
model input. It returns at most 5 entities and 3 sounds with age and compass
labels, never the raw `bot.entities` map or a stale entity id. Composition
should pass it once as an observation `ContextSignal`; the adapter does not
assemble prompts, choose whether to look, or take any action. The P3
composition wiring and the E2 real-model-request capture are **Not Run** in
this repository, as are real-server E4 (entity sync/LOS at 48/64/80, actual
sounds and ghast charge/fire) and E5. E1 evidence covers the controlled
geometry, body points, budgets, scope clearing and summary bounds.

### Navigation

```ts
import { createMinecraftNavigation } from "@ludensagent/minecraft-adapter/navigation";

// The same spatial owner built above; navigation never opens another session.
const navigation = createMinecraftNavigation({ body: adapter, spatial });

const travelled = await navigation.travelTo({
  delegationId: "delegation:goto-base",
  target: { kind: "cell", position: { x: 120, y: 68, z: -40 } },
  arrival: { kind: "near", radius: 1, metric: "3d" },
  budget: { maxWallTimeMs: 90_000, maxSegments: 64 },
});
// ARRIVED only from a measured stance. PARTIAL/BLOCKED/CANCELLED/... return the
// real last position, trace, segments, B05 receipts and remaining budget.

const explored = await navigation.exploreToward({
  delegationId: "delegation:east",
  direction: "E",
  distance: 48,
  maxLateral: 6,
  stop: { kind: "until-visible", target: "village", maxDistance: 32 },
});
// The caller chooses the bearing; the corridor, distance and stop are frozen.
// Unknown frontier probes never become OPEN segments.

await spatial.checkpoint();
await navigation.cancel(); // aborts the active delegation, not a new one
```

Navigation is an opt-in subpath. It requires the initialized spatial owner and
the same adapter world/epoch; without them every call reports `UNAVAILABLE`
instead of falling back to another pathfinder.

### Non-navigation capabilities (B10)

```ts
import { createMinecraftCapabilities } from "@ludensagent/minecraft-adapter/capabilities";

const capabilities = createMinecraftCapabilities({
  body: adapter,
  navigation, // same B09 coordinator; land approach/pickup never use another pathfinder
  spatial,    // optional: the same B08 owner receives the portal exit capture
  worldGeneration: "gen-2026-11-18",
});

// The caller supplies the target. A remembered entity is never used.
const near = await capabilities.approachVisible({
  delegationId: "approach-cow",
  target: { kind: "entity", entityId: 42, expectedName: "cow" },
});

// One bounded drop with landing evidence; never digs or climbs automatically.
await capabilities.descend({ target: { x: 12, y: 62, z: -3 }, maxDrop: 3 });

// Water movement uses a caller-supplied point or the bounded surface mode.
// maxDistance/minOxygen are caller risk limits; surfaced, dry footing and
// landing are separate measured facts.
await capabilities.swim({
  mode: "water_point",
  target: { x: 8.5, y: 62, z: 0.5 },
  maxDistance: 16,
  minOxygen: 4,
});
await capabilities.swim({ mode: "surface", minOxygen: 4 });
// Lava is never a landing, dry shore or dry footing. When a minimum oxygen
// budget is declared, an unreadable oxygen value stops further swim control
// instead of being treated as sufficient.


// Mount, drive and dismount are distinct operations. The route is frozen by the caller.
await capabilities.mountVehicle({ entityId: 9, expectedName: "oak_boat" });
await capabilities.driveVehicle({ route: [{ x: 20.5, y: 62, z: 3.5 }] });
await adapter.actions.dismount({});

// Elytra: explicit target and rocket budget; every rocket is one B05 receipt.
await capabilities.glide({
  target: { x: 120, y: 70, z: -40 },
  rockets: { allow: true, max: 4 },
});

// Portal facts, an explicit activation and a separate traverse. An endpoint
// is not a paired connection.
const portals = capabilities.observePortal([{ x: 12, y: 64, z: -3 }]);
await capabilities.activatePortal({
  frame: { x: 12, y: 63, z: -3 },
  expectedFrameBlock: "obsidian",
  portalCell: { x: 12, y: 64, z: -3 },
  expectedPortal: "nether_portal",
  item: "flint_and_steel",
  inventorySlot: 36,
});
await capabilities.traversePortal({
  entrance: { x: 12, y: 64, z: -3 },
  expectedBlock: "nether_portal",
});

// Edits are closed by default and require explicit authorization plus readback.
await capabilities.excavate({
  direction: "E",
  mode: "tunnel",
  length: 2,
  authorization: { edit: true },
});
await capabilities.placeTorch({
  position: { x: 13, y: 64, z: -3 },
  support: { x: 12, y: 64, z: -3 },
  face: "east",
  inventorySlot: 36, // B05 needs the exact slot unless the item is already held
  authorization: { edit: true },
});

// Single-step interaction, equipment hold and fact queries.
await capabilities.holdItem({ item: "shield", durationMs: 500 });
await capabilities.fishOnce({ aim: { x: 8, y: 62, z: 0 }, maxWaitMs: 10_000 });
const drops = capabilities.readDropFacts({ maxDistance: 16 });
const supply = capabilities.readSupplyFacts({ needs: [{ item: "torch", count: 4 }] });
```

Every result separates `completed`/`partial`/`blocked`/`rejected`/`cancelled`/
`unknown`/`unavailable`, the frozen owner/world/dimension/epoch scope, the
B05 action receipts, and measured facts. A scope change, cancelled signal or
unconfirmed effect stops the operation; nothing is retried or extended from
memory.

`block.plant@1.0.0` plants up to 16 of the caller's exact inventory item.
Pass bare supports or adjacent empty plant cells in `positions`. A Base skill
sequence can pass the support cells from `block.gather@1.0.3` directly:

```json
{ "item": "wheat_seeds", "positions": { "$from": "s1.output.vacatedSupportCells" } }
```

With `{ "item": "oak_sapling", "count": 6, "maxRadius": 12, "minSpacing": 4 }`,
the adapter searches visible loaded substrates and keeps four blocks of horizontal
spacing from measured growth of that family. Omitted `count` defaults to the
number of supplied positions, or one when scanning. Crops, saplings, propagules,
azaleas, bamboo, cane, cactus, berries, cocoa, nether wart, fungi and mushrooms
use their respective substrates. Explicit mushroom sites on opaque solid blocks
remain subject to the server's light check.

`capabilities.plant` takes the same planting parameters plus `authorization: { edit: true }`
and an optional abort signal. Results pair each verified `plantedCells` entry
with its `usedSupportCells` entry. `consumedCount` measures the inventory decrease.
A short supply returns `partial` with `insufficient_items` after planting the
available items. Verified plant cells are sampled into the configured spatial owner.

The capability entry does not own a map, pathfinder, operation ledger or
skill registry. It refuses land approach without B09, refuses water movement
without an observed target, never chooses a drop/shore/portal/route, never
digs or places without `authorization.edit === true`, and never dismounts
after driving. Lava is treated as a hazard, never as a landing, dry shore or
standing surface. Every side-effecting dispatch re-checks the frozen
delegation scope (owner/world/dimension/epoch/environmentRevision) after any
prior awaited action; a change stops the capability as `unknown` instead of
sending a later B05 action under the old delegation. `fishOnce` is one bounded fishing-rod use: it reports
`partial/bite_not_observable` and `usePerformed`, because the adapter has no
bite sensor and never fabricates a cast or catch. A multi-block support or
pillar-up sequence is not an automatic helper: the caller composes exact
`placeBlock`/`placeTorch` cells with B05 movement, and building design,
blueprints, construction order and material budgets stay in L5.5/L4.

`entity.shoot` aims from the current pose at one caller-selected, currently
observed entity within 64 blocks. It can equip the requested bow, crossbow,
snowball or egg, then use it within the caller's shot, time and health limits.
It keeps the selected weapon and target throughout and leaves movement to the
caller. Both arrow weapons require carried arrows. A crossbow fires only when
its held charge can be read as an arrow charge. Turning off the terrain check
still requires a current entity observation through the normal perception rules.

The result reports observed discharge and inventory depletion, including arrows
used to load a crossbow. A target leaving the tracking table is separate
evidence from a hit. Cancellation requests stop later dispatches. The item
hold primitive releases an active bow draw during cleanup, which can fire an
arrow, and a crossbow can remain loaded if execution stops before firing.

`projectile.deflect` (2.0.1) arms or releases a bounded background Ghast-fireball deflection
guard. Set `state` to `"hold"` or `"release"`. While held, you can keep moving,
building, or acting normally. The guard predicts incoming Ghast fireball
positions between server updates and strikes when they are within reach or are
expected to enter reach within a tick, given a clear line of sight.

On hold, `maxDurationMs` is an integer from 1000 to 120000 and defaults to
60000. `maxInterceptDistance` is 2 to 5.5 blocks and defaults to 4.5.
`aimMode` defaults to `"return_to_sender"` and aims at the observed
`returnTargetEntityId` (a non-negative integer or `minecraft:entity:<id>`) when
provided, or against the incoming trajectory. `"away"` aims upward at 30
degrees. Set `maxDeflections` (integer 1 to 16) or `minHealth` (0 to 19) to
release after the confirmed count or at the health floor.

While armed, `self.status_summary` includes `deflecting=true`. The guard can
strike an incoming fireball up to three times on consecutive ticks. It allows
12 ticks after the last attempt for server confirmation and counts each fireball
at most once. Release reports the
held duration, unique incoming fireballs observed, attack attempts, confirmed
deflections, and the release reason. Cancellation stops future strikes.
A strike already sent can still take effect.

Consumption and material checks use the exact B05 receipt readback
(`resourceChanges`) plus the observed inventory; B10 does not open a second
server-sync window transaction and does not bind a durable B06 `operationId`
by itself. A formal L4 Base invoke with one operation id remains composition
work. The same B08 spatial owner receives portal exit captures, sampled edits
and navigation snapshots. `activatePortal` is a separate explicit call; building
or clearing a frame, gathering materials and choosing an entrance stay with
the caller.

The B10 facts and capability results were verified with controlled E1 tests,
the real adapter/B05/B08/B09 composition (E2: approach through the real
coordinator, and a placed block read back through the real spatial owner),
and the packaged consumer. Real 1.20.1 physics for descending, swimming,
boats, elytra, portal activation/traversal and edits is **Not Run** (no E4
scenario in this batch); the results are state-machine evidence, not proof of
real collision, landing, oxygen, vehicle hull/cadence or dimension transition
timing. B10 online performance is also Not Run.

### Durable L4 operations

```ts
import {
  createMinecraftAdapter,
  type MinecraftAdapter,
} from "@ludensagent/minecraft-adapter";
import type { BaseImplementationIdentity } from "@ludensagent/execution/contracts";

const identity: BaseImplementationIdentity = {
  registrationId: "reg.curio.gather",
  providerRegistrationRevision: "rev-1",
  bindingKey: "binding.gather",
  implementationId: "impl.gather.dirt",
  implementationVersion: "1.0.0",
};

let adapter: MinecraftAdapter;
const mineBase = {
  identity,
  declareEffects: () => [{ effectKey: "block:edit", amount: 1 }],
  invoke: (request: { inputs: Readonly<Record<string, unknown>> }) => {
    const { position, expectedBlock } = request.inputs as {
      position: { x: number; y: number; z: number };
      expectedBlock?: string;
    };
    return adapter.actions.mineCell({ position, expectedBlock });
  },
};

adapter = createMinecraftAdapter(config, {
  // Trusted composition values for cross-process recovery.
  worldIdentity: "ludens:world-alpha",
  worldGeneration: "gen-2026-11-18",
  operationLedger: {
    directory: "C:/curio-data/operations",
    effectLimits: [
      { effectKey: "block:edit", amount: 64 },
      { effectKey: "item:dirt", amount: 16 },
    ],
  },
  // B06 accepts explicitly injected trusted bases. B12 ships the formal
  // catalog, exact binding plan and L6 registration seam; an unregistered or
  // non-matching identity still returns null.
  baseImplementations: [mineBase],
});

await adapter.initialize();
const l4 = adapter.getSkillAdapterPort({ portId: "ludens-port", scopeId: "ludens-scope" });
const implementation = await l4.getBaseImplementation(identity);
// L4 calls implementation.invoke with a stable operationId; the ledger binds
// the dispatch boundary and persists the receipt before returning.
const lookup = await l4.getOperationStatus?.("op-...");
```

The ledger directory is created lazily on first ledger use. Queries and
recovery never send a game command. Persistent dispatch without both
`worldIdentity` and `worldGeneration` is rejected with `identity_unverified`;
local `adapter.actions.*` calls remain available.

`options.createBot` is the transport seam used by tests. Production callers
should omit it so the locked Mineflayer SDK is used. `options.worldIdentity`
is optional; without it the adapter keeps the legacy `host:port` world
identity rather than inventing a server UUID.

### Knowledge assets and operation manuals (B11)

The package ships 34 Markdown knowledge assets under
`assets/knowledge/minecraft-java-1.20.1/`, declared in
`assets/ludens.game.json` and covered by `integrity.files`. They are curated
mechanics facts for vanilla Java 1.20.1: crafting/smelting, food and hunger
values, ores, portals, mobs, farming, combat, damage, trading and the other
topics listed in `docs/knowledge/b11-asset-review.md`. The review record keeps
the per-document disposition, rejected strategy text and the one rewritten
flight-limitation section. Every asset is `authority: community`,
`verification: unverified` and records `sourceRevision`
`1d5ded5464d6713103a57a053972053d6c58576f` (the MinecraftLLM commit; the
documents cite it as `MinecraftLLM@...`). The wiki page revisions were not
recorded.

The adapter does not create a Knowledge backend, SQLite database, FTS index,
Provider registry or package loader. A trusted composition runs its preflight,
then passes only validated package-relative paths and trusted source values to
the explicit ingestion seam:

```ts
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createSqliteKnowledgeProvider } from "@ludensagent/cognitive-resources/knowledge-sqlite";
import {
  applyKnowledgeAssetPlan,
  createKnowledgeAssetPlan,
} from "@ludensagent/minecraft-adapter/knowledge";
// Consumer-owned preflight; examples/consumer/preflight.ts is the sample.
import { preflightPackage } from "./preflight.ts";

// Resolve the installed package root, not the process cwd.
const manifestUrl = new URL(
  import.meta.resolve("@ludensagent/minecraft-adapter/assets/ludens.game.json")
);
const assetRootUrl = new URL("./", manifestUrl);
const packageRootUrl = new URL("../", assetRootUrl);
const assetRoot = fileURLToPath(assetRootUrl);
const packageRoot = fileURLToPath(packageRootUrl);
const manifest = JSON.parse(await readFile(manifestUrl, "utf8"));

// 1. Trusted preflight: package identity, path escape, size and SHA-256.
//    The runtime artifact must live inside assetRoot; a deployment stages the
//    built entry beside the assets (for example assets/runtime/index.js).
const preflight = await preflightPackage({
  assetRoot,
  manifestPath: "ludens.game.json",
  manifestSchemaPath: `${packageRoot}/schema/ludens-game-manifest.schema.json`,
  coreView,          // trusted Core adapter view
  allowedBuiltins,   // trusted composition allowlist
  runtimeArtifactPath: "runtime/index.js",
  installedPackages: [],
  installedContracts: [],
});
if (!preflight.ok) throw new Error(JSON.stringify(preflight.diagnostics));
const validatedPaths = new Set(preflight.plan.assets.map((asset) => asset.path));

// 2. Load only paths the preflight accepted, resolved from the asset root
//    (the directory that holds ludens.game.json).
const assets = [];
for (const declaration of manifest.assets.knowledge) {
  if (!validatedPaths.has(declaration.path)) {
    throw new Error(`asset was not validated: ${declaration.path}`);
  }
  assets.push({
    ...declaration,
    content: await readFile(new URL(declaration.path, assetRootUrl), "utf8"),
  });
}

// 3. Explicit ingestion; the composition chooses provider and source id.
const provider = await createSqliteKnowledgeProvider({
  filePath: "C:/curio-data/knowledge.sqlite",
  providerId: "minecraft-knowledge", // any stable provider id
});
const plan = createKnowledgeAssetPlan({
  packageId: manifest.packageId,
  sourceProviderId: "minecraft-adapter.knowledge", // trusted composition value
  fetchedAt: Date.now(),                            // trusted fetch event time
  domains: manifest.assets.knowledgeDomains,
  assets,
});
await applyKnowledgeAssetPlan({
  provider,
  plan,
  mode: "ingest", // "update" for an existing revision
  context: { scope: { type: "global" } },
});
```

Do not feed arbitrary manifest paths directly to `readFile`; the preflight is
the path, identity and integrity gate. `preflightPackage` and the asset
declarations are consumer-side planning inputs, not an Adapter loader.

`createKnowledgeAssetPlan` is pure: importing it, constructing the package or
reading the manifest never touches a store. `applyKnowledgeAssetPlan` calls
`ingest` or `update` explicitly, stops on the first failure, and reports the
assets already completed. On cancellation it throws
`KnowledgeAssetApplyCancelledError` (name `AbortError`) carrying the completed
assets and the current asset id with state `not_dispatched` or `unknown`;
callers can safely resume from the completed set because L5 ingests are
idempotent. The L5 provider remains the only document store and
the only search index; the adapter adds no second library, vector store,
reranker or P7 wrapper. Search uses the provider's bounded snippets and
anchored refs; exact reads must pass the anchored `ref` (a fabricated hash or
revision fails with `stale_reference`, never "latest"). Asset search terms
include title/alias bigrams because the frozen FTS tokenizer treats a
continuous Han run as one token; longer Chinese phrases still need an exact
token, while English item ids are directly searchable.

Operation manuals are generated only from a trusted
`BaseOperationManualDescriptor` supplied by B12's Base catalog. The generator
is pure, deterministic and binds `implementationId`, `implementationVersion`,
`providerRegistrationRevision`, `bindingKey` and `gameVersion`; it never invents inputs,
effects, outputs or recovery text, and it does not register or execute a
Skill. The catalog must supply the manual's `authority` (and optionally
`verification`); the generator has no "official"/"verified" default. Every
manual declaration carries `applicability: { gameVersion, edition: "java" }`
so the L5 version filter applies to manuals exactly as it does to
encyclopedia assets. B12 supplies the trusted catalog projection
(`planMinecraftBaseManuals`); the composition decides when to generate and
ingest a manual. No production manual is declared as a static knowledge asset;
an operation without a real descriptor stays deferred with the pinned reason
`blocked_by_B12_contract` (`planOperationManuals`). When an
implementation version or registration revision changes, the previous manual
is `stale` and must be regenerated and updated with the explicit L5.2
`update`. Each manual also records a `descriptorDigest` of the normalized
descriptor; freshness requires both the identity revision and the digest to
match, so a version-less edit to inputs, effects or recovery text is stale.

The B11 evidence is E0/E1 (asset declarations, validation, controlled
ingestion) and E2 (the real fixed `8e45ea7` SQLite provider ingesting all 34
assets, then discover/search/exact-read/revision/update/applicability
checks). E3 opens the same file-backed store in a separate process and reads
the exact document ref. **E4 and real-model E5 are Not Run**: this batch adds
no game action and no model query loop. Adding a knowledge asset does not
create a task, activity, Skill call or action queue.

### Base Skills and L6 registration (B12)

The package declares 50 bounded Minecraft Base Skills. Each is one exact
caller-supplied operation with a closed input contract and a stable domain
output; operations with a bounded world or item effect also declare an explicit
effect set. No Skill chooses a target, item, slot, route, vehicle, portal,
price or replacement:

| Group | Skills |
| --- | --- |
| Public chat | `chat.send` |
| Blocks | `block.mine`, `block.place`, `block.excavate`, `block.place_torch` |
| View / input / movement | `look`, `press.keys`, `move.step`, `walk.waypoints`, `move.travel_to`, `move.explore_toward`, `move.approach`, `move.descend`, `move.swim`, `move.glide` |
| Interaction / items | `interact`, `item.use`, `item.use_hold`, `item.equip`, `item.pickup`, `item.hold`, `fish.once`, `entity.hit`, `vehicle.dismount` |
| Containers / stations | `window.click`, `item.transfer`, `item.toss`, `item.merge`, `furnace.operate`, `trade.offer`, `anvil.operate`, `enchant.operate`, `craft.recipe` |
| Vehicles / portals | `vehicle.mount`, `vehicle.drive`, `portal.activate`, `portal.traverse` |

The declarations in `assets/skills/base/` are authoritative. The manifest
summary is derived by `scripts/build-base-assets.mjs`; a mismatch between the
summary and a declaration fails closed. `assets/contracts/minecraft-java-1.20.1/`
holds the 100 input/output contracts in L6's closed `SkillDataSchema` DSL.
Nothing in a package declaration supplies `registrationId`, `contentHash`,
`providerRegistrationRevision`, a provider identity or release state.

A trusted composition owns registration. It parses only preflight-accepted
paths, supplies `RegistryContext.providerId`/permissions, reads the exact ref
before registering, records the real L6 validator result, and publishes only
as a separate explicit operation:

```ts
import { readFile } from "node:fs/promises";
import { createSkillRegistry } from "@ludensagent/capabilities/registry";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";
import {
  applyMinecraftBaseRegistrations,
  createMinecraftBaseContractResolver,
  createMinecraftBaseImplementations,
  createMinecraftBaseTemplates,
  minecraftBaseDefinitionIdentity,
  parseMinecraftBaseDeclaration,
  planMinecraftBaseBindings,
  planMinecraftBaseRegistrations,
  recordMinecraftBaseValidation,
} from "@ludensagent/minecraft-adapter/base";
// The consumer's preflight must first accept every path read here.

const context = {
  skillNamespace: manifest.skillNamespace,
  supportedVersions: manifest.game.supportedVersions,
  contracts: manifest.assets.contracts.map(({ id, version }) => ({ id, version })),
};
const declarations = [];
for (const entry of manifest.assets.skills.base) {
  declarations.push(
    parseMinecraftBaseDeclaration(
      JSON.parse(await readFile(new URL(entry.path, packageRootUrl), "utf8")),
      context
    )
  );
}

const contractValues = [];
for (const entry of manifest.assets.contracts) {
  contractValues.push(
    JSON.parse(await readFile(new URL(entry.path, packageRootUrl), "utf8"))
  );
}
const resolver = createMinecraftBaseContractResolver(contractValues);

const registry = createSkillRegistry({ store: createMemoryRegistryStore() });
await registry.open();
// Trusted composition values: never package data or model input.
const installer = {
  actorId: "installer",
  source: "package-install",
  permissions: ["registry.read", "registry.base.register", "registry.evidence.validation"],
  providerId: "provider.minecraft",
};
const plan = await planMinecraftBaseRegistrations({
  registry,
  context: installer,
  declarations,
});
await applyMinecraftBaseRegistrations({
  registry,
  context: installer,
  plan,
  mutationIdFor: (declaration) =>
    `register:${declaration.definition.skillId}@${declaration.definition.version}`,
});
for (const declaration of declarations) {
  await recordMinecraftBaseValidation({
    registry,
    context: installer,
    declaration,
    contractResolver: resolver,
    mutationId: `validate:${declaration.definition.skillId}@${declaration.definition.version}`,
  });
}
// registry.publish({ target: { type: "base", ref }, ... }) is a separate,
// explicit operation. Registration and validation never publish.

// The adapter's action port is the real implementation body. Templates can be
// built before the adapter starts by forwarding to the port the owner exposes
// after initialize(); the five-field identity never depends on the instance.
let actions;
const forward = {
  actions: {
    mineCell: (request) => actions.mineCell(request),
    placeCell: (request) => actions.placeCell(request),
    moveStep: (request) => actions.moveStep(request),
  },
};
const templates = createMinecraftBaseTemplates(forward);
const registrations = [];
for (const declaration of declarations) {
  const identity = minecraftBaseDefinitionIdentity(declaration);
  registrations.push((await registry.getExact(identity.ref, installer)).baseRegistration);
}
const bindings = planMinecraftBaseBindings({
  providerId: installer.providerId, // trusted composition value
  declarations,
  registrations,
  templates,
});
const implementations = createMinecraftBaseImplementations(bindings);
const adapter = createMinecraftAdapter(config, {
  baseImplementations: implementations,
});
await adapter.initialize();
actions = adapter.actions;
```

`planMinecraftBaseBindings` requires exactly one declaration per exact
registration, exactly one template per implementation triple, and the trusted
composition `providerId`. It rejects a registration owned by another provider
and recomputes the L3-C per-registration revision from the declaration and
binding, so a registration cannot be re-used under a different provenance.
`planMinecraftBaseRegistrations` returns frozen plan items; apply treats the
plan as untrusted data and re-derives the ref, contentHash and revision before
the first Registry mutation. The five-field identity is built only from the L6
registration. `createMinecraftAdapter` rejects duplicate identities, and the L4
port returns an implementation only when all five fields match; there is no
`latest` or compatible-version fallback. A malformed input shape (including a throwing `validateInputs`) is
rejected by the port before the durable dispatch boundary; range, reach and
world precondition failures come back as the B05 receipt's rejection, never as
a guessed result. Implementations return a stable `output` object plus the B05
receipt. Every output separates `accepted`, `started`, `status`,
`observedOutcome`, `attribution` and `effectsKnown`, and carries the receipt's
`evidenceRefs`, so request admission, start, completion and the effect boundary
are never conflated. The B05 `status` can be `partial`; the ledger maps a known
partial boundary to `failed` and an unknown boundary to `unknown`, so the
manual's L4 status table has no `partial` row and
`partialEvidenceSemantics` describes that case. The closed L6 schema cannot
express enums or ranges; the template's trusted `inputConstraints` (direction,
face, bounds) are rendered in the manual and enforced by the implementation
reader before dispatch. Extending `SkillDataSchema` with enums/ranges (and an
enumerated output `status`) is an L6 contract change outside B12 and is
recorded as a B13/L6 gap; the adapter does not fork the DSL.

Implementation behavior changes require a new Skill version, a new
contentHash/SkillRef and a new registration. The same exact SkillRef is never
rebound. `disable`/`revokeRegistration` are L6 lifecycle operations; a
reinstall with the same declaration reports the registration as inactive
instead of silently reactivating it, and old registrations stay readable for
old fixed descriptions.

Operation manuals are projected only from the trusted catalog
(`planMinecraftBaseManuals`): the L6 registration identity, the L3 contract
definitions, the template semantics and the composition's effect budget. The
B11 freshness digest makes any semantic edit stale. Generated manuals enter
L5.2 only through the explicit `createKnowledgeAssetPlan` /
`applyKnowledgeAssetPlan` call; importing the Base entry or generating a
manual performs no ingestion, registration or game action.

## Package artifact

The package builds ESM JavaScript and declarations into `dist/`:

- `.`: `dist/index.js` (`types`: `dist/index.d.ts`)
- `./spatial`: `dist/spatial/index.js` (`types`: `dist/spatial/index.d.ts`);
  the L5.4 `SpatialFactsPort` implementation, spatial ingestion and the
  bounded route-search/verification/frontier seam
- `./navigation`: `dist/navigation/index.js` (`types`:
  `dist/navigation/index.d.ts`); the B09 Navigation Coordinator, 1.20.1 land
  rules and task contracts
- `./capabilities`: `dist/capabilities/index.js` (`types`:
  `dist/capabilities/index.d.ts`); the B10 non-navigation coordinator
  (approach, descend, swim, vehicles, elytra, portal, authorized editing,
  single-step interaction and bounded facts)
- `./knowledge`: `dist/knowledge/index.js` (`types`:
  `dist/knowledge/index.d.ts`); the B11 package-asset -> L5.2 ingestion plan
  and the deterministic Base-operation manual generator
- `./base`: `dist/base/index.js` (`types`: `dist/base/index.d.ts`); the B12
  Base declaration parser, L3-C revision formula, real B05 templates, exact
  binding plan and trusted L6 registration/validation seam
- `./assets/ludens.game.json`: the declaration asset, usable with
  `import.meta.resolve` and `fs.readFile`
- `./assets/knowledge/minecraft-java-1.20.1/*`: the packaged knowledge
  documents (manifest paths are relative to the directory holding
  `ludens.game.json`, i.e. `assets/`; the manifest is the index)
- `./assets/contracts/minecraft-java-1.20.1/*`: the six L3 data contracts for
  the Base Skills
- `./assets/skills/base/*`: the three authoritative Base Skill declarations
- `./schema/ludens-game-manifest.schema.json`: the frozen draft 2020-12
  manifest schema
- `./package.json`: package metadata for tooling

`assets/ludens.game.json` declares the L3 package identity:

- `packageId`: `ludens.minecraft.java`
- `adapter.adapterId`: `minecraft-mineflayer`
- `adapter.runtime.moduleId`: `@ludensagent/minecraft-adapter`
- supported game version: `1.20.1` only

The manifest is a declaration, not a grant. It declares one knowledge domain,
34 knowledge assets, 72 L3 contracts and 36 Base Skills, all covered by
integrity digests; it declares no Derived Skills and does not authorize
execution. Knowledge declarations carry source identity, applicability
(`java` / `1.20.1`), `community` authority and `unverified` verification; they
are not proof that a value was re-checked. Base declarations carry the exact
L6 definition/binding only; registration, content hash, registration revision
and release state are never package data.

### Building from fixed contract artifacts

Ludens and the spatial backend are not published. `@ludensagent/core`,
`@ludensagent/execution`, `@ludensagent/cognitive-resources`,
`@ludensagent/minecraft-3d-memory` and `better-sqlite3` are optional peers; only a
consumer that imports the corresponding entry needs them. `prismarine-block`
(`1.23.0`, already locked under Mineflayer) is a direct runtime dependency for
the 1.20.1 block-state collision shapes used by the navigation entry. To build the
package from fixed artifacts:

```bash
# 1. All framework contracts at the pinned integration/framework commit:
#    capabilities, cognitive-resources, execution, core and composition.
#    The L5.4 spatial contracts are already part of cognitive-resources.
node scripts/build-contract-artifacts.mjs

# 2. Compile the adapter against those artifacts.
npm run build
```

`scripts/build-contract-artifacts.mjs` reads a `git archive` of a fixed Ludens
commit, never modifies the Ludens checkout, and writes outside either
repository. One artifact set supplies every package, including the
`GameAdapterModule` contract and the conformance suite; the former
`_b08-contracts` overlay is no longer needed. `scripts/build-package.mjs`
reads `../_b02-contracts-build` by default; set `LUDENS_CONTRACTS_DIR` to
override. It installs the artifacts into `node_modules/@ludensagent/` so module
resolution is the same as a consumer's. The generated
`tsconfig.build.generated.json` is ignored.

`npm run typecheck` maps `@ludensagent/core`, `@ludensagent/execution`,
`@ludensagent/capabilities` and `@ludensagent/composition` to a sibling Ludens checkout
through `tsconfig.json` `paths`; that bridge is development-only and follows
whatever branch `../Ludens` currently checks out (the fixed artifact commit is
recorded in `docs/tasks/minecraft-adapter-migration.md` §27.1). Release builds
resolve artifacts through `LUDENS_CONTRACTS_DIR` and do not use `paths`.
`@ludensagent/cognitive-resources` is resolved from the installed fixed artifact
because the spatial contracts must be the same declarations the runtime
consumes. `npm test` uses installed packages and does not need the sibling
path bridge.

## Consumer-side preflight

`examples/consumer/preflight.ts` is a sample owned by the trusted consuming
application. Given a selected package root, its manifest, the frozen schema,
the trusted builtin allowlist, the actual runtime artifact, and read-only
installed snapshots, it returns either a deterministic data-only install plan
or structured diagnostics. It never imports the runtime module, connects to
Minecraft, downloads dependencies, writes L5/L6, grants permissions, or
executes a Skill.

The preflight validates the full reachable dependency graph (missing or
unsatisfied transitive packages, duplicate snapshots, and cycles fail), keeps
the plan's `dependencies` list to the package's own direct requirements, and
refuses conflicting artifact digests for one trusted builtin identity
regardless of allowlist order. Package-local knowledge identities are checked
for duplicate `assetId`, conflicting `canonicalId`, and duplicate domains; a
failed preflight never returns a partial plan.

The production manifest declares 34 knowledge assets, 72 contracts and 36 Base
Skills, so its plan contains 34 knowledge entries, 72 contract entries, 36 Base
entries and 143 file assets.
`test/fixtures/package/` is a separate synthetically populated fixture used
only by tests and by the clean consumer sample; it is not packaged.

## Migration inventory

`docs/migration/source-inventory.tsv` maps every tracked path in the fixed
MinecraftLLM tree to a disposition, owner, batch, and evidence.
`source-test-map.tsv` maps all test files and test support assets.
`source-symbols.tsv` splits the largest mixed files. Regenerate them with:

```bash
node scripts/build-migration-inventory.mjs
```

## Development

```bash
npm install
npm run typecheck
npm test
node --test --experimental-test-coverage "test/**/*.test.ts"
node scripts/build-knowledge-assets.mjs --check
node scripts/build-base-assets.mjs --check
node scripts/benchmark-b08-spatial.mjs   # offline replay, after npm run build
```

Coverage after the B07/B08/B09 repair (`npm test`: 689/689; one sampled run):
`src/navigation/coordinates.ts` 100.00/100.00/100.00, `index.ts`
100.00/100.00/100.00, `budget.ts` 100.00/91.94/100.00, `observation.ts`
99.52/71.95/100.00, `rules.ts` 97.21/96.15/100.00, `segment.ts`
98.37/86.67/100.00, `coordinator.ts` 94.94/86.93/93.22, the spatial
route seam `navigation.ts` 92.36/87.50/95.65, `perception/snapshot.ts`
99.11/97.74/100.00 and `spatial/ingest.ts` 100.00/94.51/100.00. The B09 coordinator gap is
concentrated in defensive request shapes, rarely used terminal-status branches,
additional public-result fields, and the BUSY fallback result. The spatial
seam gap is malformed-input and backend-failure branches that require fault
injection beyond the real session. The repository total is 95.43/88.07/96.05. The B07 window layer remains below the repository target (`inventory/operations.ts` 77.21/46.77/82.65 and `inventory/window.ts` 82.53/63.28/92.86); these are recorded B07 coverage gaps, not newly introduced.
The B08 memory gap
is confined to defensive persistence/race paths: a session disappearing
between admission and execution, an unexpected backend observe rejection, a
failing `markModified`, a container-store exception, change-queue overflow,
the map subscriber's error hook, and a throwing unsubscribe release. They
require a backend fault or a private-session fault injection that the real
session does not expose. The remaining `scope.ts` gap is the Node<20 runtime
guard, which cannot be exercised on the supported test runtime. This is recorded as a B08
coverage exception, not a closed target. The B07 window layer remains below
the repository target: `src/inventory/operations.ts` 75.95/43.92/81.63 and
`src/inventory/window.ts` 80.38/62.43/82.22; B08 did not modify those files.

B10 coverage after the capability batch and safety increment (`npm test`:
819/819; one sampled run): `src/capabilities/common.ts` 100.00/97.14/100.00,
`editing.ts` 97.61/87.75/100.00, `facts.ts` 100.00/97.67/100.00,
`interaction.ts` 98.21/87.38/100.00, `index.ts` 100.00/97.92/100.00,
`vehicle.ts` 97.81/94.81/100.00, `movement.ts` 96.18/94.03/100.00,
`portal.ts` 98.45/89.07/100.00, `flight.ts` 95.95/93.33/100.00,
`observe.ts` 99.54/91.77/100.00 and `perception/blocks.ts`
100.00/100.00/100.00. The repository total is 95.78/88.79/96.66. The remaining uncovered lines are the
loop-head abort checks in `swim`/`glide`/`driveVehicle` (a controlled signal
aborts through the next bounded action or poll instead of between a completed
action and the loop head), one held-item shape branch, activation precheck
branches (not-alive/in-lava/unknown frame adjacency), edit support guards, and
a few defensive status/JSON-shape branches in the capability error mappers. They are recorded
as exceptions rather than padded with tests that only reproduce the
implementation. The branch target (>=95%) is met by `common.ts` and `blocks.ts`; the other
new modules remain below it on defensive/malformed shapes, first-dispatch
guards and impossible synchronous interleavings. The identified safety paths (lava landing/shore/hull, oxygen-unknown, post-wait
scope revalidation, portal world identity, flight budget) now have targeted
tests. Remaining low-branch modules are defensive/malformed-shape paths and a
synchronous excavation guard that cannot be interleaved in the controlled body;
that residual gap is recorded rather than claimed as covered.
The B07 window coverage gap is unchanged and not closed by B10.

B11 coverage (`node --test --experimental-test-coverage "test/**/*.test.ts"`;
842/842 passing, one sampled run): `src/knowledge/assets.ts`
100.00/100.00/100.00, `src/knowledge/manual.ts` 100.00/96.00/100.00,
`src/knowledge/validation.ts` 100.00/100.00/100.00 and
`src/knowledge/index.ts` 100.00/100.00/100.00. The repository total is
95.92/89.02/96.79. The remaining B11 branch gaps are defensive malformed-shape
and cancellation branches; the asset and manual validation tables exercise
every declared rejection path. B11 adds no game action and does not change the
recorded B07/B10 gaps.

B12 coverage (`node --test --experimental-test-coverage "test/**/*.test.ts"`;
897/897 passing, one sampled run): `src/base/binding.ts` 98.31/98.15/100.00,
`comparison.ts` 100.00/100.00/100.00, `contracts.ts` 100.00/100.00/100.00,
`declaration.ts` 100.00/100.00/100.00, `index.ts` 100.00/100.00/100.00,
`manual.ts` 100.00/97.83/100.00, `registration.ts` 99.36/98.28/100.00,
`revision.ts` 100.00/100.00/100.00, `templates.ts` 100.00/95.60/100.00 and
`validation.ts` 100.00/100.00/100.00. The repository total is
96.28/89.74/97.08. Two defensive B12 branches are recorded exceptions:
`registration.ts` 747-751 (a valid L6 validator result must carry the exact
registered content hash; the frozen validator always does) and
`binding.ts` 237-241 (duplicate five-field identity, normally impossible once
the L3-C revision is verified and L6 derives the registrationId; the adapter
constructor is the final guard). Both are kept to fail closed rather than
exercised with a fake validator or corrupted L6 record.

The B04 L5 intake and B08 spatial tests require the fixed
`@ludensagent/cognitive-resources` artifact. B04 uses the `d433b7a` world contracts;
B08 additionally needs the L5.4 spatial contracts from `8e45ea7` and the
`@ludensagent/minecraft-3d-memory@0.11.8` backend tarball. When an artifact is not
installed, the affected tests fail with an explicit module error rather than a
silent skip; the adapter runtime depends on the locked `mineflayer@4.39.0` and
its `vec3@0.1.10` vector type.

### Real Minecraft 1.20.1 check

`npm run test:e4` runs `scripts/e4-minecraft-1.20.1.mjs` against a real
vanilla Java 1.20.1 server with Mineflayer 4.39.0 (offline auth,
`respawn:false`, no viewer). B03 verifies first spawn, kicked-before-spawn and
the SDK's late `end`, a bounded initialize timeout against a stalled real
socket, unexpected end with no automatic reconnect, shutdown, death without a
respawn request, dimension-change epoch rotation, and Core/L4 same-owner
observations across a replacement connection. B04 adds a real first snapshot
and clock, occlusion/raycast and entity events, health/death events,
dimension event/epoch handover, disconnect/new-source isolation (13 E4
scenarios), and a real snapshot ingested through the controlled in-memory L5
provider (E2). B05 adds thirteen real action scenarios: login write rejection, look, key
hold/release, key cancellation, a bounded move step, exact-cell mining and
placement, exact lever interaction, exact item use, exact equipment, a
single entity hit, disconnect during control, and shutdown during control.
B06 adds a real `operationId` scenario: one snowball self-use through the
persisted ledger and an injected Base, reserved strictly, invoked twice with
the same id, consumed exactly once (4→3), the second call returning the same
`observedAt`, and an offline lookup reporting `known`. All 28 scenarios pass.
The unloaded chunk boundary and a real dismount (B05 has no mount primitive)
remain Not Run. B07 window scenarios (real chest transfer, fixed-recipe craft
and villager trade) are **Not Run**: the controlled E1 window transport and
the real L4 port test cover the adapter logic, but this batch did not add a
real-server GUI scenario. The E4 harness has no B07 window scenario yet, so
none of those window families should be read as real-game verified.
B08 real-server observation/restart/query acceptance is also **Not Run**: the
offline E1/E2/E3 evidence covers synthetic B04-shaped snapshots, the real
backend SQLite session and a separate-process restore, but no B08 scenario was
added to the live-server harness. The same limitation applies to B08 online
performance; `scripts/benchmark-b08-spatial.mjs` reports offline replay only.

B10 non-navigation capability acceptance on a real server is **Not Run**. No
descend, swim, boat/vehicle, elytra, portal traversal, excavation/torch or
fishing scenario was added to the live harness. The E1/E2 tests use a
controlled body, so real collision, landing, oxygen, hull/dismount cadence,
glide physics and dimension-transition timing remain unverified. B10 also
performs no online performance measurement; its result facts are produced by
the same bounded snapshots and action receipts, not by an offline benchmark.

B05 also fixes a B04 snapshot defect exposed by the real SDK:
`bot.blockAt` expects a `vec3` instance with `floored()`, so the previous
plain-object body/support block samples were reported `unknown`. The snapshot
now passes `vec3`, and a regression test asserts the SDK receives it.

The harness expects a server directory and a Java 17 runtime outside this
repository. Defaults: `../_b03-runtime/server` and
`../_b03-runtime/jdk/jdk-17.0.21+9`; override with `B03_RUNTIME`,
`B03_SERVER_DIR`, `B03_JAVA`, `B03_SERVER_JAR`, `B03_PORT`,
`B03_EVIDENCE_DIR`, or `B03_EVIDENCE`. Each run uses fresh offline usernames
because a player who disconnects while dead is intentionally not respawned.

## License

Source-available dual license — **Copyright (c) 2026 Solan**:

- **Scope**: Applies to the adapter software implementation (runtime integration,
  navigation and pathfinding algorithms, observation/spatial/action/window
  adaptation, and Base Skill implementations).
- **Noncommercial use** (personal study, hobby projects, academic research, and
  noncommercial organizations): licensed under the
  **PolyForm Noncommercial License 1.0.0** ([LICENSE](LICENSE), [NOTICE](NOTICE)).
- **Commercial use**: requires a separate commercial license from **Solan**.
  For commercial licensing inquiries, contact `personal@decision01.com` or visit
  <https://www.ludensagent.com>.

### Exclusions & Third-Party Notices

- `assets/knowledge/` contains factual reference notes describing vanilla
  Minecraft mechanics and is excluded from the commercial license claim; no
  ownership is claimed over Minecraft names, mechanics, or Mojang AB / Microsoft
  intellectual property.
- Third-party dependencies (such as `mineflayer`, `prismarine-block`, `vec3`, and
  `@ludensagent/*` packages) remain under their own respective licenses.

Not an official Minecraft product. Not approved by or associated with Mojang or
Microsoft.
