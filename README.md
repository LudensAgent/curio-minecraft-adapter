# curio-minecraft-adapter

Minecraft Java 1.20.1 game adapter for Ludens L3, implemented with
Mineflayer 4.39.0.

## Scope

The committed runtime exposes the B03 single-owner connection lifecycle and
environment identity plus the B04 observation surface:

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
  Viewer, periodic repair, tools, Base Skills, or gameplay actions exist.
  A terminal connection cannot be re-initialized; the composition must
  create a new owner for a new source.
- The manifest declares `observation.snapshot`, `observation.event_source`
  and `observation.game_clock`, plus the normalized event types. It remains
  a declaration, not a grant.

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

const unsubscribe = await adapter.eventSource.subscribe((raw) => {
  // Raw Minecraft facts; normalize with a trusted Session id.
});
const normalizer = adapter.createEventNormalizer("session-id");
// Composition stamps environmentBindingId itself.

unsubscribe();
await adapter.shutdown();
```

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

Coverage: `src/index.ts` line 100%, branch 95.17%, function 98.46% (the
`defaultCreateBot` exception recorded in the migration ledger still applies);
`src/perception/snapshot.ts` 100/98.33/100; `src/events/source.ts`
100/98.92/100; `src/time/clock.ts` 100/100/100; the preflight sample line
100%, function 100%, branch 95.90%; the L5 intake sample 100/98.44/100.

The B04 L5 intake tests require the fixed `@ludens/cognitive-resources`
artifact from commit `d433b7a`. When it is not installed, those tests skip
with an explicit diagnostic; the adapter runtime still has only
`mineflayer@4.39.0` as a dependency.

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
provider (E2). The unloaded chunk boundary is recorded as Not Run because the
harness cannot force it deterministically.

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
