import { createBot as createMineflayerBot } from "mineflayer";

import type { GameAdapterManifest, GameAdapterPort } from "@ludens/core/extensions";
import type {
  AdapterEnvironmentSnapshot,
  BaseImplementationIdentity,
  BaseSkillImplementation,
  ExecutionBindingRef,
  SkillAdapterPort,
} from "@ludens/execution/contracts";

const ADAPTER_ID = "minecraft-mineflayer";
const GAME_ID = "minecraft";
const EXTENSION_VERSION = "0.1.0";
const GAME_VERSION_SCHEME = "minecraft-java";
const SUPPORTED_GAME_VERSION = "1.20.1";
const DEFAULT_INITIALIZE_TIMEOUT_MS = 30_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 10_000;
const UNKNOWN_DIMENSION = "unknown";
const EMPTY_CAPABILITIES: readonly string[] = Object.freeze([]);

/**
 * Core view of this adapter. It intentionally declares no capabilities and no
 * event types: B03 exposes only the connection lifecycle and environment.
 */
export const minecraftAdapterManifest: GameAdapterManifest = Object.freeze({
  adapterId: ADAPTER_ID,
  gameId: GAME_ID,
  extensionVersion: EXTENSION_VERSION,
  capabilities: [],
  eventTypes: [],
});

export interface MinecraftAdapterConfig {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly version: string;
}

export interface MinecraftCreateBotOptions extends MinecraftAdapterConfig {
  readonly auth: "offline";
  readonly viewDistance: 32;
  readonly respawn: false;
}

/**
 * The subset of the Mineflayer bot used by the lifecycle and environment
 * projection. The SDK client and the full bot object are never exposed by this
 * package.
 */
export interface MinecraftBot {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  end(reason?: string): void;
  quit?(reason?: string): void;
  /** Observed by Mineflayer after the protocol handshake. */
  readonly version?: string;
  /** Mineflayer's login/respawn world view. */
  readonly game?: { readonly dimension?: unknown };
}

export type MinecraftBotFactory = (options: MinecraftCreateBotOptions) => MinecraftBot;

interface MinecraftClientWrite {
  write?: (name: string, params?: unknown) => unknown;
  readonly socket?: { destroy?: () => void };
}

type MinecraftBotWithClient = MinecraftBot & { readonly _client?: MinecraftClientWrite };

export interface MinecraftAdapterOptions {
  /**
   * Transport seam. Production uses the locked Mineflayer SDK; tests may
   * replace only the connection factory.
   */
  readonly createBot?: MinecraftBotFactory;
  /** Bound on waiting for the first spawn. Defaults to 30 seconds. */
  readonly initializeTimeoutMs?: number;
  /** Bound on waiting for the SDK to confirm disconnect. Defaults to 10 seconds. */
  readonly closeTimeoutMs?: number;
  /**
   * Trusted world identity from the composition layer. L3-D separates server,
   * world and dimension identity; when absent this falls back to the legacy
   * `host:port` value rather than inventing a server UUID.
   */
  readonly worldIdentity?: string;
}

export type MinecraftAdapterErrorCode =
  | "invalid_config"
  | "create_failed"
  | "kicked"
  | "ended_before_spawn"
  | "initialize_timeout"
  | "closed_during_initialize"
  | "closed"
  | "close_unconfirmed";

export class MinecraftAdapterError extends Error {
  readonly code: MinecraftAdapterErrorCode;
  override readonly cause?: unknown;

  constructor(
    code: MinecraftAdapterErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message);
    this.name = "MinecraftAdapterError";
    this.code = code;
    this.cause = options?.cause;
  }
}

/** Minecraft-specific identity. It is not the game-agnostic L4 snapshot. */
export interface MinecraftEnvironmentIdentity {
  readonly gameVersion: {
    readonly scheme: typeof GAME_VERSION_SCHEME;
    readonly value: string;
  };
  readonly serverIdentity: string;
  readonly worldIdentity: string;
  readonly dimension: string;
  readonly sourceEpoch: number;
  readonly environmentRevision: string;
}

export interface MinecraftAdapter extends GameAdapterPort {
  readonly manifest: GameAdapterManifest;
  /** Narrow Core view backed by the same owner state. */
  readonly coreView: GameAdapterPort;
  initialize(): Promise<void>;
  shutdown(): Promise<void>;
  /** Adapter-specific environment facts; not an L4 public contract. */
  readEnvironmentIdentity(): MinecraftEnvironmentIdentity;
  /**
   * Builds the L4 view for composition-supplied `portId`/`scopeId`. The view
   * reads the same connection and environment state as the Core view.
   */
  getSkillAdapterPort(binding: ExecutionBindingRef): SkillAdapterPort;
}

const defaultCreateBot: MinecraftBotFactory = (options) =>
  createMineflayerBot(options) as unknown as MinecraftBot;

type ConnectionState = "idle" | "starting" | "ready" | "closing" | "ended";
type ClosedBy = "owner" | "connection" | "initialize";

interface ConnectionHandlers {
  readonly spawn: () => void;
  readonly game: () => void;
  readonly kicked: (reason?: unknown) => void;
  readonly error: (error?: unknown) => void;
  readonly end: (reason?: unknown) => void;
}

interface Connection {
  readonly token: object;
  readonly bot: MinecraftBot;
  readonly handlers: ConnectionHandlers;
}

function describeReason(reason: unknown): string {
  if (typeof reason === "string") return reason;
  if (reason instanceof Error) return `${reason.name}: ${reason.message}`;
  try {
    return JSON.stringify(reason) ?? String(reason);
  } catch {
    return String(reason);
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function configError(config: MinecraftAdapterConfig): MinecraftAdapterError | null {
  if (!isNonEmptyString(config.host)) {
    return new MinecraftAdapterError("invalid_config", "host must be a non-empty string");
  }
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    return new MinecraftAdapterError(
      "invalid_config",
      `port must be an integer between 1 and 65535, got ${String(config.port)}`
    );
  }
  if (!isNonEmptyString(config.username)) {
    return new MinecraftAdapterError("invalid_config", "username must be a non-empty string");
  }
  if (config.version !== SUPPORTED_GAME_VERSION) {
    return new MinecraftAdapterError(
      "invalid_config",
      `unsupported game version ${String(config.version)}; this package supports ${SUPPORTED_GAME_VERSION}`
    );
  }
  return null;
}

function observedDimensionOf(bot: MinecraftBot): string {
  const raw = bot.game?.dimension;
  if (typeof raw !== "string") return UNKNOWN_DIMENSION;
  const value = raw.replace(/^minecraft:/, "").trim();
  return value.length > 0 ? value : UNKNOWN_DIMENSION;
}

function isImplicitRespawnWrite(name: string, params: unknown): boolean {
  if (name !== "client_command") return false;
  if (typeof params !== "object" || params === null) return false;
  const record = params as {
    readonly actionId?: unknown;
    readonly payload?: unknown;
    readonly action?: unknown;
  };
  // Mineflayer 4.39.0 writes `{ action: 0 }` for the creative win_game
  // notification. The 1.20.1 protocol serializer only reads `actionId`
  // (or `payload` on older paths), so an unknown `action` field — or an
  // empty object — still serializes as actionId 0, i.e. a respawn request.
  if (record.actionId === undefined && record.payload === undefined) return true;
  return (record.actionId ?? record.payload) === 0;
}

/**
 * Mineflayer's `respawn` option covers its health plugin, but the locked
 * 4.39.0 game plugin still writes a respawn client command for the creative
 * win_game notification. The adapter owns the connection and never exposes
 * the bot, so it drops that SDK-originated packet at the per-bot write seam.
 * The bot's public API is unchanged.
 */
function suppressImplicitRespawn(bot: MinecraftBot): void {
  const client = (bot as MinecraftBotWithClient)._client;
  if (!client || typeof client.write !== "function") return;
  const write = client.write.bind(client);
  client.write = (name: string, params?: unknown) => {
    if (isImplicitRespawnWrite(name, params)) return false;
    return write(name, params);
  };
}

/**
 * Mineflayer's protocol client schedules its own 30s socket destroy after
 * `end()`, which can exceed this adapter's close bound and leave a stalled
 * login socket open. The adapter owns the connection, so a failed or
 * unconfirmed close destroys the socket directly.
 */
function forceCloseTransport(bot: MinecraftBot | null): void {
  const socket = (bot as MinecraftBotWithClient | null)?._client?.socket;
  if (socket && typeof socket.destroy === "function") socket.destroy();
}

/**
 * Creates one owner with at most one live connection. Construction performs no
 * I/O: the connection is opened only by an explicit `initialize()` call. The
 * same owner backs the Core and L4 views and owns the current environment
 * identity and source epoch.
 */
export function createMinecraftAdapter(
  config: MinecraftAdapterConfig,
  options: MinecraftAdapterOptions = {}
): MinecraftAdapter {
  const settings: MinecraftAdapterConfig = {
    host: config.host,
    port: config.port,
    username: config.username,
    version: config.version,
  };
  const createBot = options.createBot ?? defaultCreateBot;
  const initializeTimeoutMs = options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;
  const closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  const serverIdentity = `${settings.host}:${settings.port}`;
  const worldIdentity = options.worldIdentity ?? serverIdentity;

  let state: ConnectionState = "idle";
  let active: Connection | null = null;
  let retiredToken: object | null = null;
  let ownedBot: MinecraftBot | null = null;
  let terminationRequested = false;
  let terminationError: unknown = null;
  let connectionEnded = false;
  let closedBy: ClosedBy | null = null;
  let terminalReason: string | null = null;
  let lastTerminationReason: string | null = null;
  let lastError: unknown = null;
  let initializeAttempt: Promise<void> | null = null;
  let initializeTimer: NodeJS.Timeout | null = null;
  let settleInitialize: ((error: MinecraftAdapterError | null) => void) | null = null;
  let shutdownAttempt: Promise<void> | null = null;
  let sourceEpoch = 0;
  let observedDimension = UNKNOWN_DIMENSION;
  let observedVersion: string | null = null;
  const endWaiters = new Set<() => void>();

  function clearInitializeTimer(): void {
    if (initializeTimer) {
      clearTimeout(initializeTimer);
      initializeTimer = null;
    }
  }

  function settle(error: MinecraftAdapterError | null): void {
    const pending = settleInitialize;
    settleInitialize = null;
    clearInitializeTimer();
    pending?.(error);
  }

  function failInitialize(error: MinecraftAdapterError): void {
    state = "ended";
    closedBy = "initialize";
    terminalReason = error.message;
    settle(error);
  }

  function retireConnection(connection: Connection): void {
    active = null;
    retiredToken = connection.token;
    sourceEpoch += 1;
  }

  function isActive(connection: Connection): boolean {
    return active === connection;
  }

  function markTerminalFromConnection(message?: string): void {
    if (state !== "ready" && state !== "closing") return;
    state = "ended";
    if (closedBy === null) closedBy = "connection";
    if (message !== undefined) lastTerminationReason ??= message;
  }

  function refreshObservedDimension(connection: Connection, rotateOnChange: boolean): void {
    const dimension = observedDimensionOf(connection.bot);
    if (dimension === UNKNOWN_DIMENSION) return;
    if (observedDimension === UNKNOWN_DIMENSION) {
      observedDimension = dimension;
      return;
    }
    if (dimension !== observedDimension) {
      observedDimension = dimension;
      if (rotateOnChange) sourceEpoch += 1;
    }
  }

  function resolveEndWaiters(): void {
    const waiters = [...endWaiters];
    endWaiters.clear();
    for (const waiter of waiters) waiter();
  }

  function handleEnd(connection: Connection, reason?: unknown): void {
    const wasActive = isActive(connection);
    if (!wasActive && retiredToken !== connection.token) return;

    connectionEnded = true;

    if (wasActive) {
      lastTerminationReason ??= describeReason(reason);
      retireConnection(connection);
      if (state === "starting") {
        const message = `connection ended before the first spawn: ${lastTerminationReason}`;
        failInitialize(
          new MinecraftAdapterError("ended_before_spawn", message, { cause: lastError })
        );
      } else {
        markTerminalFromConnection();
      }
    } else {
      retiredToken = null;
      // A late end confirms cleanup only. It never reclassifies the first
      // termination fact or revives the owner.
    }

    // Listeners stay attached and are guarded by connection identity. A late
    // error therefore cannot crash the host and a late spawn/kick/end cannot
    // mutate the owner; removal alone would be a weaker proof.
    if (ownedBot === connection.bot) ownedBot = null;
    resolveEndWaiters();
  }

  function createConnection(bot: MinecraftBot): Connection {
    const token = {};
    const connection: Connection = {
      token,
      bot,
      handlers: {
        spawn: () => {
          if (!isActive(connection) || state !== "starting") return;
          refreshObservedDimension(connection, false);
          if (isNonEmptyString(bot.version)) observedVersion = bot.version;
          state = "ready";
          settle(null);
        },
        game: () => {
          if (!isActive(connection)) return;
          if (state !== "starting" && state !== "ready") return;
          refreshObservedDimension(connection, state === "ready");
        },
        kicked: (reason?: unknown) => {
          if (!isActive(connection)) return;
          const message = `connection was kicked: ${describeReason(reason)}`;
          if (state === "starting") {
            failInitialize(new MinecraftAdapterError("kicked", message));
            retireConnection(connection);
            requestTermination("ludens.kicked");
            forceCloseTransport(connection.bot);
            return;
          }
          markTerminalFromConnection(message);
          retireConnection(connection);
          forceCloseTransport(connection.bot);
        },
        error: (error?: unknown) => {
          if (!isActive(connection)) return;
          lastError = error;
        },
        end: (reason?: unknown) => handleEnd(connection, reason),
      },
    };
    return connection;
  }

  function attach(connection: Connection): void {
    connection.bot.on("spawn", connection.handlers.spawn);
    connection.bot.on("game", connection.handlers.game);
    connection.bot.on("kicked", connection.handlers.kicked);
    connection.bot.on("error", connection.handlers.error);
    connection.bot.on("end", connection.handlers.end);
  }

  function requestTermination(reason: string): void {
    if (terminationRequested) return;
    const target = ownedBot;
    if (!target) return;
    terminationRequested = true;
    try {
      if (typeof target.quit === "function") target.quit(reason);
      else target.end(reason);
    } catch (error) {
      terminationError = error;
    }
  }

  function waitForEnd(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      const waiter = () => {
        if (timer) clearTimeout(timer);
        resolve();
      };
      // Deliberately ref'd: the bounded failure must still be delivered when
      // the SDK has no remaining handles.
      timer = setTimeout(() => {
        endWaiters.delete(waiter);
        forceCloseTransport(ownedBot);
        reject(
          new MinecraftAdapterError(
            "close_unconfirmed",
            `close was not confirmed within ${closeTimeoutMs}ms`,
            { cause: terminationError ?? lastError }
          )
        );
      }, closeTimeoutMs);
      endWaiters.add(waiter);
    });
  }

  function closedDetail(): string {
    // Every terminal path sets a cause before the state becomes closing/ended.
    const cause = closedBy as ClosedBy;
    if (cause === "owner") return "this adapter owner was closed by shutdown";
    if (cause === "connection") {
      return `the connection ended: ${lastTerminationReason as string}`;
    }
    return `initialization failed: ${terminalReason as string}`;
  }

  function environmentDimension(): string {
    if (state === "starting" || state === "ready") return observedDimension;
    return UNKNOWN_DIMENSION;
  }

  function environmentRevision(): string {
    return `minecraft-env:${sourceEpoch}:${state}:${environmentDimension()}:${worldIdentity}`;
  }

  function readEnvironmentIdentity(): MinecraftEnvironmentIdentity {
    return Object.freeze({
      gameVersion: Object.freeze({
        scheme: GAME_VERSION_SCHEME,
        value: observedVersion ?? settings.version,
      }),
      serverIdentity,
      worldIdentity,
      dimension: environmentDimension(),
      sourceEpoch,
      environmentRevision: environmentRevision(),
    });
  }

  function environmentSnapshot(): AdapterEnvironmentSnapshot {
    const identity = readEnvironmentIdentity();
    return Object.freeze({
      adapterId: ADAPTER_ID,
      gameId: GAME_ID,
      gameVersion: identity.gameVersion,
      environmentRevision: identity.environmentRevision,
      capabilities: EMPTY_CAPABILITIES,
    });
  }

  function getSkillAdapterPort(binding: ExecutionBindingRef): SkillAdapterPort {
    if (!isNonEmptyString(binding.portId) || !isNonEmptyString(binding.scopeId)) {
      throw new TypeError("binding.portId and binding.scopeId must be non-empty strings");
    }
    const frozenBinding = Object.freeze({
      portId: binding.portId,
      scopeId: binding.scopeId,
    });
    return Object.freeze({
      binding: frozenBinding,
      getEnvironment: async (signal?: AbortSignal): Promise<AdapterEnvironmentSnapshot> => {
        signal?.throwIfAborted();
        return environmentSnapshot();
      },
      // B03 has no production Base implementation. A missing entry returns
      // null; the adapter never fabricates a Skill.
      getBaseImplementation: async (
        _identity: BaseImplementationIdentity
      ): Promise<BaseSkillImplementation | null> => null,
    });
  }

  function initialize(): Promise<void> {
    if (state === "ready") return Promise.resolve();
    if (state === "starting" && initializeAttempt) return initializeAttempt;
    if (state === "closing" || state === "ended") {
      return Promise.reject(new MinecraftAdapterError("closed", closedDetail()));
    }

    const invalid = configError(settings);
    if (invalid) {
      failInitialize(invalid);
      return Promise.reject(invalid);
    }

    state = "starting";
    initializeAttempt = new Promise<void>((resolve, reject) => {
      settleInitialize = (error) => {
        if (error) reject(error);
        else resolve();
      };

      let created: MinecraftBot;
      try {
        created = createBot({
          host: settings.host,
          port: settings.port,
          username: settings.username,
          version: settings.version,
          auth: "offline",
          viewDistance: 32,
          respawn: false,
        });
      } catch (error) {
        const message = `createBot failed: ${describeReason(error)}`;
        failInitialize(new MinecraftAdapterError("create_failed", message, { cause: error }));
        return;
      }

      suppressImplicitRespawn(created);
      sourceEpoch += 1;
      observedDimension = UNKNOWN_DIMENSION;
      observedVersion = isNonEmptyString(created.version) ? created.version : null;
      ownedBot = created;
      const connection = createConnection(created);
      active = connection;
      attach(connection);

      // A transport that spawns synchronously during attach may have settled
      // this attempt already; do not leave a ref'd timer behind in that case.
      if (state === "starting" && active === connection) {
        initializeTimer = setTimeout(() => {
          initializeTimer = null;
          if (state !== "starting" || active !== connection) return;
          const message = `the first spawn was not observed within ${initializeTimeoutMs}ms`;
          failInitialize(
            new MinecraftAdapterError("initialize_timeout", message, { cause: lastError })
          );
          retireConnection(connection);
          requestTermination("ludens.initialize_timeout");
          forceCloseTransport(connection.bot);
        }, initializeTimeoutMs);
      }
    });
    return initializeAttempt;
  }

  function shutdown(): Promise<void> {
    if (shutdownAttempt) return shutdownAttempt;
    if (closedBy === null) closedBy = "owner";
    if (state === "idle") {
      state = "ended";
      return Promise.resolve();
    }
    if (connectionEnded || !ownedBot) {
      state = "ended";
      return Promise.resolve();
    }

    if (state === "starting") {
      state = "closing";
      settle(
        new MinecraftAdapterError(
          "closed_during_initialize",
          "shutdown was requested before the first spawn"
        )
      );
    } else if (state === "ready") {
      state = "closing";
    }

    const wait = waitForEnd();
    requestTermination("disconnect.quitting");
    shutdownAttempt = wait.finally(() => {
      shutdownAttempt = null;
    });
    return shutdownAttempt;
  }

  const coreView: GameAdapterPort = Object.freeze({
    manifest: minecraftAdapterManifest,
    initialize,
    shutdown,
  });

  return {
    manifest: minecraftAdapterManifest,
    coreView,
    initialize,
    shutdown,
    readEnvironmentIdentity,
    getSkillAdapterPort,
  };
}
