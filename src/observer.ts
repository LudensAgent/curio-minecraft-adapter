/**
 * Read-only Mineflayer observer seam for `@ludensagent/minecraft-adapter`.
 *
 * Exposes a narrow lifecycle bridge contract (`onBotLifecycle` /
 * `MinecraftObserverBridgeFactory`) and a zero-dependency helper for
 * `@curio-observer/mineflayer` (`createCurioObserverMineflayerBridgeFactory`)
 * so deployment catalogs can attach CurioObserver without coupling Ludens
 * Core, Composition, or Control Plane to Mineflayer or Minecraft.
 *
 * Safety invariants:
 * - Opt-in per Session via `connection.observerEnabled`.
 * - Loopback-only host validation (`127.0.0.1`, `localhost`, `::1`).
 * - Observer failures are isolated and never affect gameplay or connection
 *   lifecycle.
 */

import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

export const DEFAULT_OBSERVER_HOST = "127.0.0.1";
export const DEFAULT_OBSERVER_PORT = 3002;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

export interface MinecraftObserverConfig {
  readonly enabled: boolean;
  readonly host: string;
  readonly port?: number;
}

export interface MinecraftBotLifecycleEvent {
  /**
   * - `attached`: fired immediately after `createBot` and write-guard setup,
   *   before the first `spawn` (for observers that listen to pre-spawn events).
   * - `ready`: fired once the bot reaches `ready` (first `spawn` / login ready,
   *   when `bot.username` and `bot.inventory.slots` exist — the exact point
   *   `@curio-observer/mineflayer`'s `installMineflayerObserver` expects).
   * - `detached`: fired at most once per attached bot on disconnect, kick,
   *   timeout, reconnect, or shutdown.
   */
  readonly kind: "attached" | "ready" | "detached";
  /** Live Mineflayer bot instance for read-only observation (e.g. CurioObserver). */
  readonly bot: unknown;
  readonly connection: {
    readonly host: string;
    readonly port: number;
    readonly username: string;
    readonly version: string;
  };
  readonly ownerId: string;
  readonly sourceEpoch: number;
}

export interface MinecraftObserverBridgeContext {
  readonly observer: MinecraftObserverConfig;
  readonly connection: {
    readonly host: string;
    readonly port: number;
    readonly username: string;
    readonly version: string;
  };
  readonly worldIdentity: {
    readonly worldKey: string;
    readonly worldId: string;
    readonly generation: string;
  };
  readonly dataDir: string;
}

/**
 * Per-Host read-only observer bridge created when a Session sets
 * `connection.observerEnabled: true`.
 */
export interface MinecraftObserverBridge {
  onBotLifecycle(event: MinecraftBotLifecycleEvent): void;
  close(): Promise<void> | void;
  /** Optional bound HTTP address for bridges that open a local server. */
  readonly address?: { readonly host: string; readonly port: number };
}

export type MinecraftObserverBridgeFactory = (
  context: MinecraftObserverBridgeContext
) => MinecraftObserverBridge | Promise<MinecraftObserverBridge>;

/** Structural subset of `@curio-observer/mineflayer`'s ObserverBridge. */
export interface CurioMineflayerObserverLike {
  handler(request: IncomingMessage, response: ServerResponse): boolean;
  dispose(): Promise<void> | void;
}

/** Structural subset of the `@curio-observer/mineflayer` package exports. */
export interface CurioMineflayerModuleLike {
  installMineflayerObserver(
    bot: unknown,
    options?: {
      readonly heartbeatMs?: number;
      readonly stateIntervalMs?: number;
      readonly actionPacing?: boolean | { readonly intervalMs?: number };
    }
  ): CurioMineflayerObserverLike;
}

export interface CurioObserverMineflayerBridgeOptions {
  /** Fallback local port when Session `connection.observerPort` is omitted. Defaults to 3002. */
  readonly defaultPort?: number;
  readonly heartbeatMs?: number;
  readonly stateIntervalMs?: number;
  /** Defaults to false so observation never adds artificial click delays. */
  readonly actionPacing?: boolean | { readonly intervalMs?: number };
  /** Optional diagnostic callback when observer install/dispose fails. */
  readonly onError?: (error: unknown) => void;
}

function writeJson(
  response: ServerResponse,
  status: number,
  body: unknown
): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(body));
}

/**
 * Zero-dependency bridge factory that connects `@curio-observer/mineflayer`
 * to a Ludens Minecraft Host when a Session opts in via
 * `connection.observerEnabled: true`.
 *
 * Exposes a loopback-only HTTP server with:
 * - `GET /api/observer/stream` (delegated directly to `@curio-observer/mineflayer`)
 * - `GET /api/observer/surface-spot` (read-only nearest open-sky surface scan)
 * - `GET /api/observer/health` (observer readiness fact)
 */
export function createCurioObserverMineflayerBridgeFactory(
  curioMineflayer: CurioMineflayerModuleLike,
  options: CurioObserverMineflayerBridgeOptions = {}
): MinecraftObserverBridgeFactory {
  return async (context) => {
    const host = isLoopbackHost(context.observer.host)
      ? context.observer.host
      : DEFAULT_OBSERVER_HOST;
    const requestedPort =
      context.observer.port ?? options.defaultPort ?? DEFAULT_OBSERVER_PORT;

    let currentBot: unknown = null;
    let activeObserver: CurioMineflayerObserverLike | null = null;
    let closed = false;

    const disposeActive = (): void => {
      const prev = activeObserver;
      activeObserver = null;
      if (prev !== null) {
        void Promise.resolve(prev.dispose()).catch((error) => {
          options.onError?.(error);
        });
      }
    };

    const server: Server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/observer/health") {
        if (request.method !== "GET") {
          response.writeHead(405, { allow: "GET" }).end();
          return;
        }
        writeJson(response, 200, {
          ok: true,
          attached: currentBot !== null,
          ready: activeObserver !== null,
        });
        return;
      }
      if (url.pathname === "/api/observer/surface-spot") {
        if (request.method !== "GET") {
          response.writeHead(405, { allow: "GET" }).end();
          return;
        }
        const rawRadius = url.searchParams.get("maxRadius");
        const parsedRadius = rawRadius === null ? undefined : Number(rawRadius);
        const spot = findSafeSurfaceSpot(currentBot, {
          ...(parsedRadius !== undefined && Number.isFinite(parsedRadius)
            ? { maxRadius: parsedRadius }
            : {}),
        });
        writeJson(
          response,
          200,
          spot === null
            ? { spot: null }
            : {
                x: spot.x,
                y: spot.y,
                z: spot.z,
                dist: spot.distance,
                distance: spot.distance,
                dimension: spot.dimension,
                spot,
              }
        );
        return;
      }
      if (activeObserver !== null && activeObserver.handler(request, response)) {
        return;
      }
      if (url.pathname === "/api/observer/stream") {
        writeJson(response, 503, {
          error: "observer_not_ready",
          message: "bot has not reached ready state yet",
        });
        return;
      }
      writeJson(response, 404, { error: "not_found" });
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(requestedPort, host);
    });
    const bound = server.address() as AddressInfo | null;
    const boundPort = bound?.port ?? requestedPort;

    return {
      address: { host, port: boundPort },
      onBotLifecycle(event) {
        if (closed) {
          return;
        }
        if (event.kind === "attached") {
          currentBot = event.bot;
          return;
        }
        if (event.kind === "ready") {
          currentBot = event.bot;
          disposeActive();
          try {
            activeObserver = curioMineflayer.installMineflayerObserver(
              event.bot,
              {
                ...(options.heartbeatMs === undefined
                  ? {}
                  : { heartbeatMs: options.heartbeatMs }),
                ...(options.stateIntervalMs === undefined
                  ? {}
                  : { stateIntervalMs: options.stateIntervalMs }),
                actionPacing: options.actionPacing ?? false,
              }
            );
          } catch (error) {
            activeObserver = null;
            options.onError?.(error);
          }
          return;
        }
        if (event.kind === "detached") {
          if (currentBot === event.bot) {
            currentBot = null;
          }
          disposeActive();
        }
      },
      async close() {
        if (closed) {
          return;
        }
        closed = true;
        currentBot = null;
        const prev = activeObserver;
        activeObserver = null;
        if (prev !== null) {
          try {
            await prev.dispose();
          } catch (error) {
            options.onError?.(error);
          }
        }
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      },
    };
  };
}

export interface MinecraftSurfaceSpot {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly distance: number;
  readonly dimension: string;
}

interface ReadableBotForSurface {
  readonly entity?: {
    readonly position?: {
      readonly x?: unknown;
      readonly y?: unknown;
      readonly z?: unknown;
    };
  };
  readonly game?: {
    readonly dimension?: unknown;
  };
  blockAt?(position: { readonly x: number; readonly y: number; readonly z: number }): unknown;
}

const PASSABLE_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "large_fern",
  "snow",
  "torch",
  "wall_torch",
  "dandelion",
  "poppy",
  "dead_bush",
]);

const HAZARDOUS_GROUND_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "water",
  "flowing_water",
  "lava",
  "flowing_lava",
  "fire",
  "soul_fire",
  "cactus",
  "magma_block",
  "campfire",
  "soul_campfire",
  "sweet_berry_bush",
  "powder_snow",
  "cobweb",
]);

function blockNameAt(
  bot: ReadableBotForSurface,
  x: number,
  y: number,
  z: number
): string | null {
  if (typeof bot.blockAt !== "function") {
    return null;
  }
  try {
    const block = bot.blockAt({ x, y, z }) as { readonly name?: unknown } | null | undefined;
    return typeof block?.name === "string" ? block.name : null;
  } catch {
    return null;
  }
}

function isPassable(name: string | null): boolean {
  return name !== null && PASSABLE_BLOCKS.has(name);
}

function isSafeStandableGround(name: string | null): boolean {
  return name !== null && !HAZARDOUS_GROUND_BLOCKS.has(name) && !PASSABLE_BLOCKS.has(name);
}

/**
 * Pure read-only scan of already-loaded chunks around the bot to find the
 * nearest safe open-sky surface position (e.g. for an external operator rescue
 * console). Never moves the bot, never loads chunks, and returns `null` if
 * outside the overworld or if no safe spot is loaded.
 */
export function findSafeSurfaceSpot(
  bot: unknown,
  options: { readonly maxRadius?: number; readonly maxSkyY?: number } = {}
): MinecraftSurfaceSpot | null {
  if (typeof bot !== "object" || bot === null) {
    return null;
  }
  const view = bot as ReadableBotForSurface;
  const rawDim = view.game?.dimension;
  const dimension =
    typeof rawDim === "string" ? rawDim.replace(/^minecraft:/, "").trim() : "unknown";
  if (dimension !== "overworld") {
    return null;
  }
  const pos = view.entity?.position;
  if (
    typeof pos?.x !== "number" ||
    !Number.isFinite(pos.x) ||
    typeof pos?.y !== "number" ||
    !Number.isFinite(pos.y) ||
    typeof pos?.z !== "number" ||
    !Number.isFinite(pos.z)
  ) {
    return null;
  }
  const cx = Math.floor(pos.x);
  const cy = Math.floor(pos.y);
  const cz = Math.floor(pos.z);
  const maxRadius = Math.max(0, Math.min(32, Math.floor(options.maxRadius ?? 16)));
  const maxSkyY = Math.max(cy + 2, Math.min(320, Math.floor(options.maxSkyY ?? 256)));
  const minY = Math.max(-64, cy - 16);

  const searchState: { best: MinecraftSurfaceSpot | null } = { best: null };
  for (let radius = 0; radius <= maxRadius; radius += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      for (let dz = -radius; dz <= radius; dz += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) {
          continue;
        }
        const x = cx + dx;
        const z = cz + dz;
        for (let y = maxSkyY; y >= minY; y -= 1) {
          const ground = blockNameAt(view, x, y - 1, z);
          if (ground === null) {
            break;
          }
          if (isPassable(ground)) {
            continue;
          }
          if (!isSafeStandableGround(ground)) {
            break;
          }
          const feet = blockNameAt(view, x, y, z);
          const head = blockNameAt(view, x, y + 1, z);
          if (!isPassable(feet) || !isPassable(head)) {
            break;
          }
          const distance = Math.hypot(x + 0.5 - pos.x, y - pos.y, z + 0.5 - pos.z);
          if (searchState.best === null || distance < searchState.best.distance) {
            searchState.best = { x, y, z, distance, dimension };
          }
          break;
        }
      }
    }
    if (searchState.best !== null && searchState.best.distance <= radius + 1) {
      return searchState.best;
    }
  }
  return searchState.best;
}
