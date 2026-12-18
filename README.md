# Ludens Minecraft Adapter

<p>
  <a href="https://www.npmjs.com/package/@ludensagent/minecraft-adapter"><img src="https://img.shields.io/npm/v/%40ludensagent%2Fminecraft-adapter.svg" alt="npm @ludensagent/minecraft-adapter"></a>
  <img src="https://img.shields.io/badge/minecraft-Java%201.20.1-62B47A.svg" alt="Minecraft Java 1.20.1">
  <img src="https://img.shields.io/badge/node-%3E%3D24-339933.svg" alt="Node.js 24+">
  <img src="https://img.shields.io/badge/typescript-5.9-3178C6.svg" alt="TypeScript 5.9">
  <img src="https://img.shields.io/badge/license-PolyForm--Noncommercial--1.0.0-4B5563.svg" alt="PolyForm Noncommercial 1.0.0">
</p>

English | [简体中文](README.zh-CN.md) | [npm (`@ludensagent/minecraft-adapter`)](https://www.npmjs.com/package/@ludensagent/minecraft-adapter)

The Minecraft Java Edition **1.20.1** game adapter (L1) for [Ludens](https://github.com/LudensAgent/Ludens), built on Mineflayer `4.39.0` and `@ludensagent/minecraft-3d-memory@0.12.5`.

Following Ludens' autonomy principles, this adapter provides bounded, verifiable observations, spatial memory, navigation assistance, body/window primitives, durable operation accounting, and version-scoped vanilla mechanics references — without encoding autonomous survival loops, goals, walkthroughs, or implicit rescue strategies. Every action separates request acceptance, execution start, SDK outcome, and observed world readback.

## Features

- **Single-Owner Connection & Environment Lifecycle (`src/index.ts`, `src/module.ts`, `src/events/`, `src/time/`)**: single-owner Mineflayer lifecycle (`initialize`, `shutdown`), explicit `respawn: false` (no silent auto-respawn or reconnect), normalized game events with per-instance `sourceEpoch`, real vs. game clock separation (`sampleGameClock`), and `GameAdapterModule` integration (`ludens.minecraft.java`).
- **Bounded Perception & Observation (`src/perception/`, `src/observations/`)**: read-only snapshots (`captureSnapshot`, `readBlocks`) covering pose, vitals, inventory, nearby entities, cursor/body blocks, fluid/vehicle/elytra state, and explicit `unknown` / `not_loaded` provenance separation without x-ray scans.
- **3D Spatial Memory & Voxel Navigation (`src/spatial/`, `src/navigation/`)**: persistent SQLite voxel observations and resource/portal anchors backed by `@ludensagent/minecraft-3d-memory@0.12.5`, paired with bounded 3D navigation (`move.travel_to`, `move.explore_toward`, `move.walk_waypoints`) supporting jump/step/drop physics, water/lava hazard guards, and optional caller-authorized edit assistance.
- **Bounded Body, Window & Combat Primitives (`src/actions/`, `src/inventory/`, `src/capabilities/`)**: serialized body primitives (`look`, `pressKeys`, `moveStep`, `walkWaypoints`, `mineCell`, `placeCell`, `interact`, `useItem`, `useItemHold`, `hitEntity`, `equip`, `dismount`, `chatSend`), server-confirmed container/craft/furnace/trade/anvil/enchant window transactions, and bounded execution capabilities (excavation, swimming, boating, fishing, ranged combat, shield guard, blueprint placement).
- **Durable Operation Ledger & Cancellation Fencing (`src/operations/`)**: idempotent file-backed `operationId` ledger, `AsyncLocalStorage` per-action write permits that block late SDK writes after cancellation, effect reservation/settlement accounting, and bounded progress event replay.
- **Base Skill Catalog & Mechanics Knowledge (`src/base/`, `src/knowledge/`, `assets/`)**: `ludens.game.json` package manifest (`packageId: "ludens.minecraft.java"`, `skillNamespace: "minecraft.java"`), 54 declarative Base Skill manifests with input/output JSON contracts, and 34 vanilla Minecraft Java 1.20.1 factual reference documents.
- **Read-Only Observer Endpoint (`src/observer.ts`)**: optional loopback TCP/HTTP read-only observer bridge for external inspection and diagnostics.

## Repository layout

| Path | Role |
|---|---|
| [`src/module.ts`](src/module.ts) | `createMinecraftAdapterModule()` entry point implementing Ludens `GameAdapterModule`. |
| [`src/index.ts`](src/index.ts) | Single-owner adapter factory (`createMinecraftAdapter`), lifecycle, and `coreView` / `SkillAdapterPort` exports. |
| [`src/perception`](src/perception) & [`src/observations`](src/observations) | Bounded snapshots, occlusion/raycast sampling, and normalized observation intake. |
| [`src/spatial`](src/spatial) & [`src/navigation`](src/navigation) | 3D voxel spatial memory integration (`@ludensagent/minecraft-3d-memory@0.12.5`) and bounded navigation coordinator. |
| [`src/actions`](src/actions), [`src/inventory`](src/inventory), [`src/capabilities`](src/capabilities) | Serialized body primitives, server-confirmed window transactions, and bounded execution capabilities. |
| [`src/operations`](src/operations) | Durable `operationId` ledger, effect reservation/settlement, progress replay, and cancellation fencing. |
| [`src/base`](src/base) & [`src/knowledge`](src/knowledge) | Base Skill catalog registration helpers and package knowledge ingestion/manual seams. |
| [`src/blueprint-design.ts`](src/blueprint-design.ts) & [`src/blueprint-codec.ts`](src/blueprint-codec.ts) | Minecraft-specific blueprint domain spec and block codec helpers. |
| [`assets`](assets) | `ludens.game.json` manifest, 54 Base Skill contracts/manifests (`assets/skills`, `assets/contracts`), and 34 vanilla 1.20.1 knowledge docs (`assets/knowledge`). |
| [`schema`](schema) | JSON Schema for `ludens.game.json` (`ludens-game-manifest.schema.json`). |
| [`examples`](examples) & [`scripts`](scripts) | Consumer integration examples, package build scripts, and live-server E4 harness. |
| [`test`](test) | Offline unit, contract, navigation, window-transaction, operation-ledger, and spatial test suites. |

## Install and consume

Requires **Node.js 24+** and **npm 10+**, running inside [Ludens](https://github.com/LudensAgent/Ludens) (`@ludensagent/*`).

> **Note:** [`@ludensagent/minecraft-adapter`](https://www.npmjs.com/package/@ludensagent/minecraft-adapter) (v`0.1.1`) is a **Ludens game adapter plugin**, not a standalone CLI or runnable bot. Running `npm install @ludensagent/minecraft-adapter` on its own will not start an agent — install and enable it visually inside **Ludens**, or wire it into a Ludens operator catalog.

### Option 1: Visual install in Ludens Web UI (Recommended)

1. Start [Ludens](https://github.com/LudensAgent/Ludens) with `npm start` (or `start.bat` / `start.command` / `start.sh`) and open `http://127.0.0.1:7777`.
2. In **Step 1 of the Setup Wizard** (or on the **Adapters** page), install **Minecraft Java 1.20.1** (`@ludensagent/minecraft-adapter`) directly from npm — or choose **Local Path** to install from a local checkout / extracted release tarball.
3. Enable the adapter and create a Minecraft Session with your Java 1.20.1 server connection details.

### Option 2: Link into a custom Ludens catalog (Advanced)

If you maintain a custom Ludens catalog instead of using the Setup Wizard, install the package (plus optional 3D spatial memory peers) into your Ludens environment:

```bash
npm install @ludensagent/minecraft-adapter @ludensagent/minecraft-3d-memory@0.12.5 better-sqlite3
```

Or build a local tarball from source:

```bash
git clone https://github.com/LudensAgent/curio-minecraft-adapter.git
cd curio-minecraft-adapter
npm install --no-audit --no-fund
node scripts/build-contract-artifacts.mjs --ludens ../Ludens --sha <ludens-full-sha> --out ../_ludens-contracts-build
npm run build
npm pack
# produces ludensagent-minecraft-adapter-0.1.1.tgz
```

Then declare the module in a Ludens operator catalog (see `examples/control-plane/adapters.catalog.minecraft.ts` in the Ludens repository):

```ts
import { defineAdapterCatalog } from "@ludensagent/composition/packages";
import { createMinecraftAdapterModule } from "@ludensagent/minecraft-adapter/module";

export default defineAdapterCatalog([createMinecraftAdapterModule()]);
```

### Package subpath exports

| Export | Purpose |
|---|---|
| `@ludensagent/minecraft-adapter` | Core adapter factory (`createMinecraftAdapter`) and types. |
| `@ludensagent/minecraft-adapter/module` | Ludens `GameAdapterModule` integration (`createMinecraftAdapterModule`). |
| `@ludensagent/minecraft-adapter/spatial` | 3D spatial memory store, ingestion, and read port helpers. |
| `@ludensagent/minecraft-adapter/navigation` | Bounded navigation coordinator and movement rule primitives. |
| `@ludensagent/minecraft-adapter/capabilities` | Bounded non-navigation execution capabilities. |
| `@ludensagent/minecraft-adapter/base` | Base Skill catalog, binding provenance, and registration helpers. |
| `@ludensagent/minecraft-adapter/knowledge` | Package knowledge asset loader and manual seam. |
| `@ludensagent/minecraft-adapter/observer` | Optional read-only loopback observer endpoint. |
| `@ludensagent/minecraft-adapter/assets/ludens.game.json` | Declarative Ludens game package manifest. |

## Connection configuration

When creating a Minecraft Session in Ludens, supply the following connection fields:

| Field | Required | Description |
|---|---|---|
| `host` | Yes | Minecraft Java 1.20.1 server host (e.g. `127.0.0.1`). |
| `port` | Yes | Server TCP port (e.g. `25565` or LAN world port). |
| `username` | Yes | Offline-mode player username for the bot connection. |
| `version` | Yes | Exact game version: `1.20.1`. |
| `observerEnabled` | No | Enable the optional read-only loopback observer endpoint. |
| `observerHost` | No | Loopback bind host (`127.0.0.1`, `localhost`, or `::1`). |
| `observerPort` | No | Loopback TCP port (`1..65535`) for the observer endpoint. |

## Testing and verification

All offline checks run locally without a live Minecraft server:

```sh
# Typecheck
npm run typecheck

# Build dist/ package outputs
npm run build

# Run offline unit and contract tests
npm test
```

To run the optional real-server harness against a local offline Minecraft Java 1.20.1 server (requires external server JAR and Java 17):

```sh
B03_SERVER_JAR="/path/to/server-1.20.1.jar" \
B03_JAVA="/path/to/java" \
npm run test:e4
```

## Known limitations

- Targets **Minecraft Java Edition 1.20.1** (offline-mode / LAN or local servers via Mineflayer `4.39.0`); other Minecraft versions and Bedrock Edition are unsupported.
- Optional peer dependency `@ludensagent/minecraft-3d-memory@0.12.5` and `better-sqlite3@^12` are required for persistent 3D spatial memory and voxel navigation.
- Offline tests verify adapter contracts, cancellation fencing, operation ledger recovery, window transactions, and navigation logic; real-server physics and modded server behavior require live testing.

## License

Source-available dual license — **Copyright (c) 2026 Solan**:

- **Scope**: Applies to the adapter software implementation (runtime integration, navigation and pathfinding algorithms, observation/spatial/action/window adaptation, and Base Skill implementations).
- **Noncommercial use** (personal study, hobby projects, academic research, and noncommercial organizations): licensed under the **PolyForm Noncommercial License 1.0.0** ([LICENSE](LICENSE), [NOTICE](NOTICE)).
- **Commercial use**: requires a separate commercial license from **Solan**. For commercial licensing inquiries, contact `personal@decision01.com` or visit <https://www.ludensagent.com>.

### Exclusions & Third-Party Notices

- `assets/knowledge/` contains factual reference notes describing vanilla Minecraft mechanics and is excluded from the commercial license claim; no ownership is claimed over Minecraft names, mechanics, or Mojang AB / Microsoft intellectual property.
- Third-party dependencies (such as `mineflayer`, `prismarine-block`, `vec3`, and `@ludensagent/*` packages) remain under their own respective licenses.

Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft.
