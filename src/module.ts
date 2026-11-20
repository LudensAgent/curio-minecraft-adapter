/**
 * `GameAdapterModule` for the Minecraft reference adapter.
 *
 * The module owns one Host per composition deployment. The Host owns the
 * connection and the shared ledger, and hands each Session a lease over the
 * same owner. A disconnect is repaired by the Host: it builds a new owner,
 * keeps the same event-source object, and advances the source epoch so the
 * composition layer can fence old callbacks.
 *
 * The module never registers L6 skills, never chooses a target or a strategy,
 * and never loads code from a manifest path. It binds the trusted L6 catalog
 * supplied by composition to the adapter's builtin Base templates.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type {
  AdapterEnvironmentFacts,
  AdapterHealth,
  AdapterHostInput,
  AdapterLease,
  GameAdapterHost,
  GameAdapterModule,
} from "@ludens/composition/adapter-module";
import type { WorldObservationBatch } from "@ludens/cognitive-resources/world";
import type { SpatialFactsPort } from "@ludens/cognitive-resources/spatial";
import type { AdapterSpatialOptions } from "@ludens/composition/adapter-module";
import type { GameAdapterPort } from "@ludens/core/extensions";
import type {
  GameEventNormalizer,
  GameEventSource,
  GameEventSourceCapabilities,
} from "@ludens/core/events";
import type {
  AdapterEffectDeclaration,
  BaseSkillImplementation,
  ExecutionBindingRef,
  SkillAdapterPort,
} from "@ludens/execution";

import {
  createMinecraftAdapter,
  minecraftAdapterManifest,
  type MinecraftAdapter,
  type MinecraftBotFactory,
} from "./index.ts";
import {
  createMinecraftBaseTemplates,
  type MinecraftBaseTemplate,
} from "./base/templates.ts";
import type { MinecraftActionPort } from "./actions/types.ts";
import type { MinecraftBaseActionImplementation } from "./operations/port.ts";
import { mapMinecraftSnapshotToBatches } from "./observations/intake.ts";
import {
  createMinecraftSpatialMemory,
  MINECRAFT_SPATIAL_FRAME_ID,
  MINECRAFT_SPATIAL_FRAME_REVISION,
  MINECRAFT_SPATIAL_PROVIDER_ID,
  type MinecraftSpatialMemory,
} from "./spatial/index.ts";
import { createMinecraftNavigation } from "./navigation/index.ts";
import type { MinecraftNavigation } from "./navigation/types.ts";
import { createMinecraftCapabilities } from "./capabilities/index.ts";
import type { MinecraftCapabilities } from "./capabilities/types.ts";

export const MINECRAFT_MODULE_ID = "@ludens/minecraft-adapter";
export const MINECRAFT_RUNTIME_VERSION = minecraftAdapterManifest.extensionVersion;
export const MINECRAFT_ADAPTER_ID = minecraftAdapterManifest.adapterId;
export const MINECRAFT_GAME_ID = minecraftAdapterManifest.gameId;

export interface MinecraftModuleConnection {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly version: string;
}

const CONNECTION_KEYS = new Set(["host", "port", "username", "version"]);

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`minecraft connection.${field} must be a non-empty string`);
  }
  return value;
}

/** Validates operator connection input once at the module boundary. */
export function readMinecraftModuleConnection(
  value: unknown
): MinecraftModuleConnection {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("minecraft connection must be an object");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!CONNECTION_KEYS.has(key)) {
      throw new TypeError(`minecraft connection has an unknown field: ${key}`);
    }
  }
  const port = record.port;
  if (
    typeof port !== "number" ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65_535
  ) {
    throw new TypeError("minecraft connection.port must be an integer 1..65535");
  }
  return {
    host: nonEmptyString(record.host, "host"),
    port,
    username: nonEmptyString(record.username, "username"),
    version: nonEmptyString(record.version, "version"),
  };
}

export interface MinecraftAdapterModuleOptions {
  /** Transport seam; production uses the locked Mineflayer factory. */
  readonly createBot?: MinecraftBotFactory;
  readonly initializeTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
  readonly now?: () => number;
  /** Effect keys the adapter can strictly reserve and settle. */
  readonly effectLimits?: readonly AdapterEffectDeclaration[];
  readonly progressHistoryLimit?: number;
  readonly maxProgressSummaryBytes?: number;
  readonly containerFactStaleMs?: number;
  /**
   * Enables the optional L5.4 spatial backend. Disabling it moves `spatial`
   * to the unsupported list instead of fabricating the capability.
   */
  readonly spatial?: boolean;
  /**
   * Static spatial read window for the L5 spatial resource provider. The
   * provider is configured per Session and the current L5.4 provider has no
   * dynamic recenter, so a deployment should choose a window covering the
   * area it intends to expose. Defaults to a bounded window around the world
   * origin.
   */
  readonly spatialReadWindow?: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
}

const DEFAULT_SPATIAL_READ_WINDOW = {
  min: [-16, -64, -16] as const,
  max: [16, 128, 16] as const,
};

function spatialFrameRef() {
  return {
    providerId: MINECRAFT_SPATIAL_PROVIDER_ID,
    resourceType: "spatial-frame",
    resourceId: MINECRAFT_SPATIAL_FRAME_ID,
    revision: MINECRAFT_SPATIAL_FRAME_REVISION,
  };
}

function templateFor(
  templates: readonly MinecraftBaseTemplate[],
  identity: BaseSkillImplementation["identity"]
): MinecraftBaseTemplate {
  const template = templates.find(
    (candidate) =>
      candidate.bindingKey === identity.bindingKey &&
      candidate.implementationId === identity.implementationId &&
      candidate.implementationVersion === identity.implementationVersion
  );
  if (template === undefined) {
    throw new TypeError(
      `no builtin template matches base implementation ${identity.bindingKey}`
    );
  }
  return template;
}

/**
 * Binds the trusted L6 catalog to the adapter's builtin behavior. The
 * catalog's five identity fields are preserved verbatim; only behavior is
 * supplied locally.
 */
function bindImplementations(
  entries: readonly BaseSkillImplementation[],
  templates: readonly MinecraftBaseTemplate[]
): readonly MinecraftBaseActionImplementation[] {
  return entries.map((entry) => {
    const template = templateFor(templates, entry.identity);
    return {
      identity: entry.identity,
      ...(template.declareEffects === undefined
        ? {}
        : { declareEffects: template.declareEffects }),
      ...(template.validateInputs === undefined
        ? {}
        : { validateInputs: template.validateInputs }),
      invoke: template.invoke,
    };
  });
}

/** Builds a stable action view that follows the current owner. */
function lazyActionPort(read: () => MinecraftActionPort): MinecraftActionPort {
  return new Proxy({} as MinecraftActionPort, {
    get(_target, property) {
      const port = read();
      const value = Reflect.get(port, property) as unknown;
      return typeof value === "function" ? value.bind(port) : value;
    },
  });
}

function rawEventType(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const facts = (raw as { facts?: unknown }).facts;
  if (typeof facts !== "object" || facts === null) return null;
  const type = (facts as { type?: unknown }).type;
  return typeof type === "string" ? type : null;
}

export interface MinecraftAdapterHost extends GameAdapterHost {
  /** Replaces a terminal owner; the source object and its listeners persist. */
  reconnect(): Promise<void>;
  readonly hostEpoch: number;
}

class Host implements MinecraftAdapterHost {
  readonly eventSource: {
    readonly source: GameEventSource;
    createNormalizer(sessionId: string): GameEventNormalizer;
  };
  private readonly input: AdapterHostInput;
  private readonly connection: MinecraftModuleConnection;
  private readonly options: MinecraftAdapterModuleOptions;
  private readonly clock: () => number;
  private spatial: MinecraftSpatialMemory | undefined;
  private readonly source: GameEventSource;
  private readonly listeners = new Set<(raw: unknown) => void>();
  private readonly observationListeners = new Set<
    (batch: WorldObservationBatch) => void
  >();
  private owner: MinecraftAdapter;
  private unsubscribeOwner: (() => void) | null = null;
  private initializeAttempt: Promise<void> | null = null;
  private health: AdapterHealth;
  private closed = false;
  private connected = false;
  private leaseCount = 0;
  private spatialReady = false;
  private snapshotScheduled = false;
  private currentEpoch = 0;

  constructor(
    input: AdapterHostInput,
    connection: MinecraftModuleConnection,
    options: MinecraftAdapterModuleOptions
  ) {
    this.input = input;
    this.connection = connection;
    this.options = options;
    this.clock = input.clock ?? options.now ?? Date.now;
    this.health = { state: "connecting", since: this.clock() };
    const host = this;
    this.source = {
      // Must match the adapter's own source id: normalized signals carry it.
      id: MINECRAFT_ADAPTER_ID,
      get capabilities(): GameEventSourceCapabilities {
        return {
          // Must equal the epoch stamped on the owner's raw signals; Core
          // drops any signal whose epoch differs from this advertised value.
          sourceEpoch:
            host.owner.eventSource.capabilities?.sourceEpoch ??
            String(host.currentEpoch),
          supportsReplay: false,
        };
      },
      async subscribe(listener) {
        host.listeners.add(listener);
        return () => {
          host.listeners.delete(listener);
        };
      },
    };
    this.eventSource = {
      source: this.source,
      createNormalizer(sessionId) {
        const normalizer: GameEventNormalizer = {
          normalize(raw) {
            return host.owner.createEventNormalizer(sessionId).normalize(raw);
          },
        };
        return normalizer;
      },
    };
    this.owner = this.buildOwner();
    this.spatial = this.createSpatial(this.owner);
  }

  get hostEpoch(): number {
    return this.currentEpoch;
  }

  get spatialFacts(): SpatialFactsPort | undefined {
    return this.spatial;
  }

  private createSpatial(
    owner: MinecraftAdapter
  ): MinecraftSpatialMemory | undefined {
    if (this.options.spatial === false) return undefined;
    const identity = owner.readEnvironmentIdentity();
    return createMinecraftSpatialMemory({
      databasePath: join(this.input.dataDir, "spatial.sqlite"),
      world: {
        worldId: this.input.worldIdentity.worldId,
        generation: this.input.worldIdentity.generation,
        adapterWorldIdentity: identity.worldIdentity,
      },
      sourceEpoch: identity.sourceEpoch,
      environmentRevision: identity.environmentRevision,
      adapterOwnerId: identity.ownerId,
    });
  }

  private buildOwner(): MinecraftAdapter {
    this.currentEpoch += 1;
    // The templates are created once over a lazy action view: behavior is
    // shared, while the owner that executes it may be replaced on reconnect.
    const actions = lazyActionPort(() => this.owner.actions);
    // Navigation and capabilities are owner-scoped and may depend on the
    // spatial backend created right after the owner; keep them lazy. This
    // closure is recreated with every owner, so its cache is owner-scoped.
    let navigationValue: MinecraftNavigation | undefined;
    const navigation = (): MinecraftNavigation | undefined => {
      if (navigationValue !== undefined) return navigationValue;
      const spatial = this.spatial;
      if (spatial === undefined) return undefined;
      navigationValue = createMinecraftNavigation({
        body: this.owner,
        spatial,
        now: this.clock,
      });
      return navigationValue;
    };
    let capabilityValue: MinecraftCapabilities | undefined;
    const capabilities = (): MinecraftCapabilities | undefined => {
      if (capabilityValue !== undefined) return capabilityValue;
      const nav = navigation();
      capabilityValue = createMinecraftCapabilities({
        body: this.owner,
        ...(nav === undefined ? {} : { navigation: nav }),
        ...(this.spatial === undefined ? {} : { spatial: this.spatial }),
        now: this.clock,
      });
      return capabilityValue;
    };
    const templates = createMinecraftBaseTemplates({
      actions,
      navigation,
      capabilities,
      environment: () => {
        const identity = this.owner.readEnvironmentIdentity();
        return {
          worldIdentity: identity.worldIdentity,
          worldGeneration: this.input.worldIdentity.generation,
          dimension: identity.dimension,
          sourceEpoch: identity.sourceEpoch,
          environmentRevision: identity.environmentRevision,
          ownerId: identity.ownerId,
        };
      },
      now: this.clock,
    });
    const implementations = bindImplementations(
      this.input.baseImplementations.entries,
      templates
    );
    const adapter = createMinecraftAdapter(
      {
        host: this.connection.host,
        port: this.connection.port,
        username: this.connection.username,
        version: this.connection.version,
      },
      {
        ...(this.options.createBot === undefined
          ? {}
          : { createBot: this.options.createBot }),
        ...(this.options.initializeTimeoutMs === undefined
          ? {}
          : { initializeTimeoutMs: this.options.initializeTimeoutMs }),
        ...(this.options.closeTimeoutMs === undefined
          ? {}
          : { closeTimeoutMs: this.options.closeTimeoutMs }),
        now: this.clock,
        worldIdentity: this.input.worldIdentity.worldId,
        worldGeneration: this.input.worldIdentity.generation,
        operationLedger: {
          directory: join(this.input.dataDir, "operations"),
          ...(this.options.effectLimits === undefined
            ? {}
            : { effectLimits: this.options.effectLimits }),
          ...(this.options.progressHistoryLimit === undefined
            ? {}
            : { progressHistoryLimit: this.options.progressHistoryLimit }),
          ...(this.options.maxProgressSummaryBytes === undefined
            ? {}
            : {
                maxProgressSummaryBytes: this.options.maxProgressSummaryBytes,
              }),
        },
        baseImplementations: implementations,
        ...(this.options.containerFactStaleMs === undefined
          ? {}
          : { containerFactStaleMs: this.options.containerFactStaleMs }),
      }
    );
    this.owner = adapter;
    return adapter;
  }

  private async attachOwnerEvents(): Promise<void> {
    this.unsubscribeOwner?.();
    const owner = this.owner;
    this.unsubscribeOwner = await owner.eventSource.subscribe((raw) => {
      const type = rawEventType(raw);
      if (type === "connection.ended" || type === "connection.kicked") {
        this.connected = false;
        this.markHealth("disconnected");
      }
      for (const listener of this.listeners) {
        listener(raw);
      }
      this.scheduleSnapshot();
    });
  }

  /**
   * Refreshes the observation stream once per event-loop turn. Mapping is
   * diagnostic: a malformed snapshot must not break event delivery.
   */
  private scheduleSnapshot(): void {
    if (this.snapshotScheduled) return;
    this.snapshotScheduled = true;
    queueMicrotask(() => {
      this.snapshotScheduled = false;
      try {
        this.publishSnapshot(this.owner.captureSnapshot());
      } catch {
        // Keep the event path and lifecycle intact; the next snapshot may
        // succeed once the connection state is readable again.
      }
    });
  }

  private markHealth(state: AdapterHealth["state"], detail?: string): void {
    this.health = {
      state,
      since: this.clock(),
      ...(detail === undefined ? {} : { detail }),
    };
  }

  async initialize(): Promise<void> {
    if (this.connected) return;
    if (this.initializeAttempt !== null) return this.initializeAttempt;
    this.initializeAttempt = (async () => {
      const owner = this.owner;
      try {
        // Construction never writes host data. The host owns this private
        // directory; composition passes the path but does not create it, and
        // the ledger/spatial backend need it before their first write.
        mkdirSync(this.input.dataDir, { recursive: true });
        await owner.initialize();
        if (this.spatial !== undefined) {
          if (!this.spatialReady) {
            await this.spatial.initialize();
            this.spatialReady = true;
          }
          this.spatial.bindSourceEpoch(
            owner.readEnvironmentIdentity().sourceEpoch
          );
        }
        await this.attachOwnerEvents();
        this.connected = true;
        this.markHealth("ready");
        const snapshot = owner.captureSnapshot();
        if (this.spatial !== undefined && this.spatialReady) {
          await this.spatial.ingestSnapshot(snapshot);
        }
        this.publishSnapshot(snapshot);
      } catch (error) {
        this.connected = false;
        this.markHealth(
          "failed",
          error instanceof Error ? error.message : String(error)
        );
        throw error;
      }
    })();
    try {
      await this.initializeAttempt;
    } finally {
      this.initializeAttempt = null;
    }
  }

  async reconnect(): Promise<void> {
    this.unsubscribeOwner?.();
    this.unsubscribeOwner = null;
    this.connected = false;
    this.markHealth("connecting");
    const previous = this.owner;
    if (previous !== null) {
      await previous.shutdown();
    }
    this.buildOwner();
    await this.initialize();
  }

  /** Releases one lease; the host closes only when the last one is gone. */
  private async releaseLease(): Promise<void> {
    if (this.leaseCount > 0) {
      this.leaseCount -= 1;
    }
    if (this.leaseCount === 0) {
      await this.shutdown();
    }
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.leaseCount = 0;
    this.connected = false;
    this.unsubscribeOwner?.();
    this.unsubscribeOwner = null;
    try {
      await this.owner.shutdown();
    } finally {
      if (this.spatial !== undefined && this.spatialReady) {
        await this.spatial.close();
        this.spatialReady = false;
      }
      this.spatial = undefined;
      this.markHealth("disconnected");
    }
  }

  openLease(binding: ExecutionBindingRef): AdapterLease {
    if (this.closed) {
      this.closed = false;
      this.buildOwner();
      if (this.spatial === undefined) {
        this.spatial = this.createSpatial(this.owner);
      }
      this.markHealth("connecting");
    }
    this.leaseCount += 1;
    let released = false;
    const host = this;
    const gameAdapterPort: GameAdapterPort = {
      manifest: minecraftAdapterManifest,
      initialize() {
        return host.initialize();
      },
      async shutdown() {
        if (released) return;
        released = true;
        await host.releaseLease();
      },
    };
    return {
      gameAdapterPort,
      skillAdapterPort: this.skillPort(binding),
    };
  }

  private skillPort(binding: ExecutionBindingRef): SkillAdapterPort {
    const host = this;
    const current = (): SkillAdapterPort =>
      host.owner.getSkillAdapterPort(binding);
    const initial = current();
    return {
      binding: { ...binding },
      getEnvironment: (signal) => current().getEnvironment(signal),
      getBaseImplementation: (identity) =>
        current().getBaseImplementation(identity),
      ...(initial.validate === undefined
        ? {}
        : { validate: (request) => current().validate!(request) }),
      ...(initial.getOperationStatus === undefined
        ? {}
        : {
            getOperationStatus: (operationId, signal) =>
              current().getOperationStatus!(operationId, signal),
          }),
      ...(initial.subscribeOperationProgress === undefined
        ? {}
        : {
            subscribeOperationProgress: (operationId, listener) =>
              current().subscribeOperationProgress!(operationId, listener),
          }),
      ...(initial.readOperationProgress === undefined
        ? {}
        : {
            readOperationProgress: (request, signal) =>
              current().readOperationProgress!(request, signal),
          }),
      ...(initial.reserveEffect === undefined
        ? {}
        : {
            reserveEffect: (request) => current().reserveEffect!(request),
          }),
      ...(initial.settleEffect === undefined
        ? {}
        : {
            settleEffect: (request) => current().settleEffect!(request),
          }),
    };
  }

  subscribeObservations(
    listener: (batch: WorldObservationBatch) => void
  ): () => void {
    this.observationListeners.add(listener);
    this.publishSnapshot(this.owner.captureSnapshot());
    return () => {
      this.observationListeners.delete(listener);
    };
  }

  private publishSnapshot(snapshot: ReturnType<MinecraftAdapter["captureSnapshot"]>): void {
    const batches = mapMinecraftSnapshotToBatches(snapshot, {
      world: {
        worldId: this.input.worldIdentity.worldId,
        generation: this.input.worldIdentity.generation,
        adapterId: snapshot.sourceId,
      },
      recordedAt: this.clock(),
    });
    for (const batch of batches) {
      for (const listener of this.observationListeners) {
        listener(batch);
      }
    }
  }

  async readEnvironmentIdentity(): Promise<AdapterEnvironmentFacts> {
    const identity = this.owner.readEnvironmentIdentity();
    return {
      world: { ...this.input.worldIdentity },
      adapterId: MINECRAFT_ADAPTER_ID,
      gameId: MINECRAFT_GAME_ID,
      gameVersion: identity.gameVersion.value,
      environmentRevision: identity.environmentRevision,
      // The fencing token is the owner's compound source epoch (it includes
      // the owner token), matching what the event source advertises.
      sourceEpoch:
        this.owner.eventSource.capabilities?.sourceEpoch ??
        String(identity.sourceEpoch),
    };
  }

  readHealth(): AdapterHealth {
    return { ...this.health };
  }
}

function connectionSchema(): Readonly<Record<string, unknown>> {
  return {
    type: "object",
    properties: {
      host: { type: "string", minLength: 1 },
      port: { type: "integer", minimum: 1, maximum: 65_535 },
      username: { type: "string", minLength: 1 },
      version: { type: "string", minLength: 1 },
    },
    required: ["host", "port", "username", "version"],
    additionalProperties: false,
  };
}

/**
 * Builds the statically linked Minecraft module. `options` is for deployment
 * wiring and tests; it never changes the contract or the asset identity.
 */
export function createMinecraftAdapterModule(
  options: MinecraftAdapterModuleOptions = {}
): GameAdapterModule {
  const spatial = options.spatial !== false;
  return {
    descriptor: {
      moduleId: MINECRAFT_MODULE_ID,
      runtimeVersion: MINECRAFT_RUNTIME_VERSION,
      adapterId: MINECRAFT_ADAPTER_ID,
      gameId: MINECRAFT_GAME_ID,
    },
    // The loader reads `packageRoot/ludens.game.json`, hashes the parent
    // package.json, and resolves every declared asset path under packageRoot.
    // The declaration asset therefore lives in `assets/` with paths relative
    // to it.
    packageRoot: new URL("../assets/", import.meta.url),
    capabilities: {
      supported: [
        "skill",
        "observation",
        "event",
        ...(spatial ? ["spatial"] : []),
      ],
      unsupported: ["clock", ...(spatial ? [] : ["spatial"])],
    },
    connectionSchema: connectionSchema(),
    // Data-only F3a signal: a death is a severe setback. It supplies no
    // lesson, no skill, and no next action.
    learningSignals: [
      {
        eventType: "player.death",
        category: "setback",
        severity: "severe",
      },
    ],
    ...(spatial
      ? {
          spatialFor: ({
            dimension,
          }: {
            readonly dimension?: string;
          }): AdapterSpatialOptions | undefined => {
            if (dimension === undefined) return undefined;
            const frameRef = spatialFrameRef();
            const window =
              options.spatialReadWindow ?? DEFAULT_SPATIAL_READ_WINDOW;
            return {
              space: {
                spaceId: dimension,
                representation: "voxel-3d",
                frameRef,
              },
              target: {
                kind: "metric-window",
                bounds: {
                  kind: "bounds-3d",
                  frameRef,
                  min: [...window.min] as [number, number, number],
                  max: [...window.max] as [number, number, number],
                },
              },
              sourceProviderId: MINECRAFT_SPATIAL_PROVIDER_ID,
            };
          },
        }
      : {}),
    async createHost(input: AdapterHostInput): Promise<GameAdapterHost> {
      return new Host(
        input,
        readMinecraftModuleConnection(input.connection),
        options
      );
    },
  };
}

/** The production module used by a static deployment catalog. */
export const minecraftAdapterModule: GameAdapterModule =
  createMinecraftAdapterModule();
