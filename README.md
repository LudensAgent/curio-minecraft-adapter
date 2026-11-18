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
  `gameVersion`, `serverIdentity`, `worldIdentity`, `dimension`,
  `sourceEpoch`, and `environmentRevision`. L4 reads the game-agnostic
  `AdapterEnvironmentSnapshot` from `getEnvironment()`.
- `captureSnapshot(options?)` returns a bounded, read-only Minecraft
  observation snapshot: environment, self pose/eye/vitals, inventory,
  nearby entities, cursor/body blocks and explicit `unknown`/`not_loaded`
  states. `current_view`, `local_sensor`, `reported` and rule-derived
  origins stay separate; unavailable values never become `false`/`0`.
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
  Viewer, periodic repair, tools, or Base Skills exist. A terminal connection
  cannot be re-initialized; the composition must create a new owner for a new
  source.
- `actions` exposes ten bounded B05 body primitives:
  `look`, `pressKeys`, `moveStep`, `mineCell`, `placeCell`, `interact`,
  `useItem`, `hitEntity`, `equip` and `dismount`. Every call takes an exact
  target and bounded parameters, returns a short-lived receipt, and is never
  queued or replayed. The adapter does not choose a target, tool, item,
  route, tool upgrade, material, mount or attack follow-up.
- Each receipt separates request admission (`acceptedAt`), the first SDK
  side effect (`startedAt`), the SDK outcome (`returned`/`threw`/`unknown`),
  the observed target effect and `effectsKnown`. `status` is `completed`
  only when the target effect was read back; otherwise it stays `partial`,
  `cancelled`, `failed`, `rejected` or `unknown`. Receipts carry the
  action id, source epoch, environment revision, exact target, expected and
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
  ≤5 s) with a hazard/edge stop; it is not navigation. `mineCell` and
  `placeCell` use exact integer cells and read the target back before and
  after. `interact` uses an exact block position or entity id. `useItem`
  requires the exact item and an explicit target. `hitEntity` sends one
  attack and reports the attack without claiming its causal effect.
- The manifest declares `observation.snapshot`, `observation.event_source`,
  `observation.game_clock` and the ten `action.*` capabilities, plus the
  normalized event types. It remains a declaration, not a grant.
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

Mineflayer 4.39.0 returns `null` from `blockAtCursor`/`entityAtCursor` when
pitch or yaw is exactly zero or the entity height is missing. The snapshot
therefore marks those cursor samples `unknown` with a diagnostic instead of
claiming "nothing in sight".

B02 adds the migration inventory, a consumer-side static preflight sample,
and an installable package artifact. B03 hardens that preflight for
transitive dependency resolution, deterministic trusted-builtin approvals,
and package-local knowledge identity. Neither batch writes L5/L6 stores,
grants permissions, or executes Skills.

## Usage

```ts
import { createMinecraftAdapter } from "@ludens/minecraft-adapter";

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

### Durable L4 operations

```ts
import {
  createMinecraftAdapter,
  type MinecraftAdapter,
} from "@ludens/minecraft-adapter";
import type { BaseImplementationIdentity } from "@ludens/execution/contracts";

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
  // B06 accepts explicitly injected trusted bases. B15 owns the formal
  // catalog; an unregistered identity still returns null.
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

## Package artifact

The package builds ESM JavaScript and declarations into `dist/`:

- `.`: `dist/index.js` (`types`: `dist/index.d.ts`)
- `./assets/ludens.game.json`: the declaration asset, usable with
  `import.meta.resolve` and `fs.readFile`
- `./schema/ludens-game-manifest.schema.json`: the frozen draft 2020-12
  manifest schema
- `./package.json`: package metadata for tooling

`assets/ludens.game.json` declares the L3 package identity:

- `packageId`: `ludens.minecraft.java`
- `adapter.adapterId`: `minecraft-mineflayer`
- `adapter.runtime.moduleId`: `@ludens/minecraft-adapter`
- supported game version: `1.20.1` only

The manifest is a declaration, not a grant. It contains no assets and does not
authorize execution.

### Building from fixed contract artifacts

Ludens is not published yet. `@ludens/core` and `@ludens/execution` supply
public TypeScript types only and remain optional peer dependencies. To build
the package without a Ludens workspace alias:

```bash
# 1. Build installable @ludens/* contract artifacts from the fixed commit.
node scripts/build-contract-artifacts.mjs

# 2. Compile the adapter against the generated artifacts.
npm run build
```

`scripts/build-contract-artifacts.mjs` reads a `git archive` of the fixed
Ludens commit, never modifies the Ludens checkout, and writes the artifact
directory outside either repository (default `../_b02-contracts-build`). The
build script installs those artifacts into `node_modules/@ludens/` so module
resolution is the same as a consumer's. Set `LUDENS_CONTRACTS_DIR` to use a
different artifact directory. The generated `tsconfig.build.generated.json` is
ignored.

`npm run typecheck` still maps the public `@ludens/*` types to a sibling
Ludens checkout (`../Ludens/packages/*/src`) through `tsconfig.json` `paths`.
That bridge is development-only. `npm test` does not need it.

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

The production manifest has zero assets, so it produces a valid empty plan.
`test/fixtures/package/` is a non-empty fixture used only by tests and by the
clean consumer sample; it is not packaged.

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
```

Coverage after B07 (536+13 tests, one sampled run — async branch counts vary
slightly): total 94.64/87.36/95.18. The B07 window layer is still below the
repository target: `src/inventory/operations.ts` 75.95/43.92/81.63 and
`src/inventory/window.ts` 80.38/62.43/82.22. The uncovered ranges are the
defensive and not-yet-exercised error branches (unavailable SDK seams,
interrupted transactions, alternative-item capacity paths, anvil/enchant
failure paths, merge and read-uncertainty branches). This is recorded as a
B07 coverage gap in the migration ledger, not as a closed target. The
existing modules regressed only where new defensive branches were added:
`primitives.ts` 98.22/94.27/98.00, `runtime.ts` 97.51/97.89/97.40,
`file-store.ts` 91.32/90.76/96.30, `ledger.ts` 96.42/96.54/97.78,
`targets.ts` 96.47/91.38/97.14.

The B04 L5 intake tests require the fixed `@ludens/cognitive-resources`
artifact from commit `d433b7a`. When it is not installed, those tests skip
with an explicit diagnostic; the adapter runtime depends on the locked
`mineflayer@4.39.0` and its `vec3@0.1.10` vector type.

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
