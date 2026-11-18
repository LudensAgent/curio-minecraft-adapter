# curio-minecraft-adapter

Minecraft Java 1.20.1 game adapter for Ludens L3, implemented with
Mineflayer 4.39.0.

## Scope

The committed runtime still exposes only the B01 single-owner connection
lifecycle:

- `createMinecraftAdapter(config, options)` constructs an owner without I/O.
- `initialize()` opens one connection, waits for the first `spawn`, and
  rejects on create failure, kick, pre-spawn end, timeout, or shutdown.
- `shutdown()` requests one termination, waits for the SDK to confirm
  disconnect, and reports an unconfirmed close instead of claiming success.
- `respawn: false` is explicit; no automatic respawn, reconnect, Viewer,
  periodic repair, tools, Base Skills, events, or gameplay actions exist.

B02 adds the migration inventory, a consumer-side static preflight sample, a
controlled Core/L4 dual-view fixture, and an installable package artifact. It
does not connect to Minecraft, write L5/L6 stores, grant permissions, or
execute Skills.

## Usage

```ts
import { createMinecraftAdapter } from "@ludens/minecraft-adapter";

const adapter = createMinecraftAdapter({
  host: "127.0.0.1",
  port: 25565,
  username: "Curio",
  version: "1.20.1",
});

// The owner is ready after its first spawn.
await adapter.initialize();
await adapter.shutdown();
```

`options.createBot` is the transport seam used by tests. Production callers
should omit it so the locked Mineflayer SDK is used.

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

Ludens is not published yet. `@ludens/core` supplies public TypeScript types
only and remains an optional peer dependency. To build the package without a
Ludens workspace alias:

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

Coverage: `src/index.ts` line 100%, branch 98.96%, function 96.43% (the B01
exception in the migration ledger still applies); the preflight sample line
100%, function 100%, branch 95.99%.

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
