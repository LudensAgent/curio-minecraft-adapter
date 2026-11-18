# curio-minecraft-adapter

Minecraft Java 1.20.1 game adapter for Ludens L3, implemented with
Mineflayer 4.39.0.

## B01 scope

This release exposes only a single-owner connection lifecycle:

- `createMinecraftAdapter(config, options)` constructs an owner without I/O.
- `initialize()` opens one connection, waits for the first `spawn`, and
  rejects on create failure, kick, pre-spawn end, timeout, or shutdown.
- `shutdown()` requests one termination, waits for the SDK to confirm
  disconnect, and reports an unconfirmed close instead of claiming success.
- `respawn: false` is explicit; no automatic respawn, reconnect, Viewer,
  periodic repair, tools, Base Skills, events, or gameplay actions exist.

The Core view is a `GameAdapterPort` with an actual manifest. It declares no
capabilities and no event types. Observation, events, actions, spatial memory,
and L4/L5/L6 wiring belong to later batches.

## Usage

```ts
import { createMinecraftAdapter } from "@ludens/minecraft-adapter";

const adapter = createMinecraftAdapter({
  host: "127.0.0.1",
  port: 25565,
  username: "Curio",
  version: "1.20.1",
});

await adapter.initialize();
// ... the owner is ready after its first spawn ...
await adapter.shutdown();
```

`options.createBot` is the transport seam used by tests. Production callers
should omit it so the locked Mineflayer SDK is used.

## Manifest

`assets/ludens.game.json` declares the L3 package identity:

- `packageId`: `ludens.minecraft.java`
- `adapter.adapterId`: `minecraft-mineflayer`
- `adapter.runtime.moduleId`: `@ludens/minecraft-adapter`
- supported game version: `1.20.1` only

The manifest is a declaration, not a grant. It contains no assets yet and
does not authorize execution.

## Development

```bash
npm install
npm run typecheck
npm test
```

`@ludens/core` supplies public TypeScript types only; no Core code is imported
at runtime. It is declared as an optional peer dependency because it is not yet
published:

- `npm install` and `npm test` work without a Ludens checkout.
- `npm run typecheck` maps the public `@ludens/core` types to a sibling Ludens
  checkout (`../Ludens/packages/*/src`) through `tsconfig.json` `paths`. That
  bridge is development-only and is not part of the production dependency
  graph.
- Consumers must provide the exact `@ludens/core` version.
- The frozen manifest schema is vendored under `schema/` so manifest checks do
  not depend on the Ludens checkout. Re-sync it when the L3 schema version
  changes.

The repository is not fully independent of the Ludens checkout for typecheck
until `@ludens/core` and its workspace dependencies are published. The package
exports TypeScript source; a build/distribution entry point is deferred to B17
(release and packaging).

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
