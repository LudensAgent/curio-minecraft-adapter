import { createBot as createMineflayerBot } from "mineflayer";

import type { GameAdapterManifest, GameAdapterPort } from "@ludens/core/extensions";

const ADAPTER_ID = "minecraft-mineflayer";
const GAME_ID = "minecraft";
const EXTENSION_VERSION = "0.1.0";
const SUPPORTED_GAME_VERSION = "1.20.1";
const DEFAULT_INITIALIZE_TIMEOUT_MS = 30_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 10_000;

/**
 * Core view of this adapter. It intentionally declares no capabilities and no
 * event types: B01 exposes only the connection lifecycle.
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
 * The subset of the Mineflayer bot used by the lifecycle. The SDK client and
 * the full bot object are never exposed by this package.
 */
export interface MinecraftBot {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
  end(reason?: string): void;
  quit?(reason?: string): void;
}

export type MinecraftBotFactory = (options: MinecraftCreateBotOptions) => MinecraftBot;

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

export interface MinecraftAdapter extends GameAdapterPort {
  readonly manifest: GameAdapterManifest;
  initialize(): Promise<void>;
  shutdown(): Promise<void>;
}

const defaultCreateBot: MinecraftBotFactory = (options) =>
  createMineflayerBot(options) as unknown as MinecraftBot;

type ConnectionState = "idle" | "starting" | "ready" | "closing" | "ended";
type ClosedBy = "owner" | "connection" | "initialize";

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

/**
 * Creates one owner with at most one live connection. Construction performs no
 * I/O: the connection is opened only by an explicit `initialize()` call.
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

  let state: ConnectionState = "idle";
  let bot: MinecraftBot | null = null;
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
  const endWaiters = new Set<() => void>();

  function clearInitializeTimer(): void {
    if (initializeTimer) {
      clearTimeout(initializeTimer);
      initializeTimer = null;
    }
  }

  function detach(): void {
    // onEnd is the only caller, and the bot reference is cleared after detaching.
    const target = bot as MinecraftBot;
    target.removeListener("spawn", onSpawn);
    target.removeListener("kicked", onKicked);
    target.removeListener("error", onError);
    target.removeListener("end", onEnd);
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

  function onSpawn(): void {
    if (state !== "starting") return;
    state = "ready";
    settle(null);
  }

  function onKicked(reason?: unknown): void {
    const message = `connection was kicked: ${describeReason(reason)}`;
    if (state === "starting") {
      failInitialize(new MinecraftAdapterError("kicked", message));
      return;
    }
    if (state === "ready") {
      state = "ended";
      closedBy = "connection";
      lastTerminationReason = message;
    }
  }

  function onError(error?: unknown): void {
    lastError = error;
  }

  function onEnd(reason?: unknown): void {
    connectionEnded = true;
    lastTerminationReason ??= describeReason(reason);
    if (state === "starting") {
      const message = `connection ended before the first spawn: ${lastTerminationReason}`;
      failInitialize(
        new MinecraftAdapterError("ended_before_spawn", message, { cause: lastError })
      );
    } else if (state === "ready" || state === "closing") {
      state = "ended";
      if (closedBy === null) closedBy = "connection";
    }
    detach();
    bot = null;
    const waiters = [...endWaiters];
    endWaiters.clear();
    for (const waiter of waiters) waiter();
  }

  function attach(target: MinecraftBot): void {
    target.on("spawn", onSpawn);
    target.on("kicked", onKicked);
    target.on("error", onError);
    target.on("end", onEnd);
  }

  function requestTermination(reason: string): void {
    if (terminationRequested) return;
    terminationRequested = true;
    // Callers only request termination while a live bot is owned.
    const target = bot as MinecraftBot;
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
      timer = setTimeout(() => {
        endWaiters.delete(waiter);
        reject(
          new MinecraftAdapterError(
            "close_unconfirmed",
            `close was not confirmed within ${closeTimeoutMs}ms`,
            { cause: terminationError ?? lastError }
          )
        );
      }, closeTimeoutMs);
      timer.unref?.();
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

      try {
        bot = createBot({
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

      attach(bot);
      initializeTimer = setTimeout(() => {
        if (state !== "starting") return;
        const message = `the first spawn was not observed within ${initializeTimeoutMs}ms`;
        failInitialize(
          new MinecraftAdapterError("initialize_timeout", message, { cause: lastError })
        );
        requestTermination("ludens.initialize_timeout");
      }, initializeTimeoutMs);
      initializeTimer.unref?.();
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
    if (connectionEnded || !bot) {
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

  return {
    manifest: minecraftAdapterManifest,
    initialize,
    shutdown,
  };
}
