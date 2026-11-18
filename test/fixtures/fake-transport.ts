/**
 * Controlled transport used by the lifecycle, environment and epoch tests.
 * It replaces only the connection factory; the owner lifecycle and
 * environment projection run unchanged.
 */

import { EventEmitter } from "node:events";

import { createMinecraftAdapter } from "../../src/index.ts";
import type {
  MinecraftAdapter,
  MinecraftAdapterConfig,
  MinecraftAdapterOptions,
  MinecraftBot,
  MinecraftBotFactory,
  MinecraftCreateBotOptions,
} from "../../src/index.ts";

export const CONFIG: MinecraftAdapterConfig = {
  host: "127.0.0.1",
  port: 25565,
  username: "Ludens",
  version: "1.20.1",
};

export interface FakeBotOptions {
  readonly version?: string;
  readonly dimension?: unknown;
  readonly username?: string;
  readonly onDestroy?: () => void;
}

export class FakeBot extends EventEmitter implements MinecraftBot {
  readonly terminations: string[] = [];
  version?: string;
  game?: { dimension?: unknown };
  entity?: unknown;
  time?: Record<string, unknown> | null;
  username?: string;

  constructor(options: FakeBotOptions = {}) {
    super();
    if (options.version !== undefined) this.version = options.version;
    if (options.dimension !== undefined) this.game = { dimension: options.dimension };
    if (options.username !== undefined) this.username = options.username;
    if (options.onDestroy) {
      (this as FakeBot & { _client?: { socket?: { destroy?: () => void } } })._client = {
        socket: { destroy: options.onDestroy },
      };
    }
  }

  end(reason?: string): void {
    this.terminations.push(`end:${reason ?? ""}`);
  }
}

export class InjectedFakeBot extends FakeBot {
  quit(reason?: string): void {
    this.terminations.push(`quit:${reason ?? ""}`);
  }
}

export interface Transport {
  readonly createBot: MinecraftBotFactory;
  readonly calls: MinecraftCreateBotOptions[];
  readonly bots: FakeBot[];
}

export function createTransport(
  kind: "end-only" | "injected" = "injected",
  overrides: FakeBotOptions = {}
): Transport {
  const botOptions: FakeBotOptions = {
    version: "1.20.1",
    dimension: "overworld",
    ...overrides,
  };
  const calls: MinecraftCreateBotOptions[] = [];
  const bots: FakeBot[] = [];
  const createBot: MinecraftBotFactory = (options) => {
    calls.push(options);
    const bot = kind === "injected" ? new InjectedFakeBot(botOptions) : new FakeBot(botOptions);
    bots.push(bot);
    return bot;
  };
  return { createBot, calls, bots };
}

export function createAdapter(
  transport: Transport,
  options: MinecraftAdapterOptions = {}
): MinecraftAdapter {
  return createMinecraftAdapter(CONFIG, {
    createBot: transport.createBot,
    ...options,
  });
}

export async function start(adapter: MinecraftAdapter, transport: Transport): Promise<void> {
  const initialized = adapter.initialize();
  transport.bots[0].emit("spawn");
  await initialized;
}
