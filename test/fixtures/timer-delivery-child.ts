/**
 * Child process used to prove that bounded lifecycle timers keep the event
 * loop alive. With an unref'd timer and no socket handles the process would
 * exit before the bounded failure could be delivered.
 */

import { EventEmitter } from "node:events";

import { createMinecraftAdapter } from "../../src/index.ts";

class SilentBot extends EventEmitter {
  end(_reason?: string): void {}
}

const CONFIG = {
  host: "127.0.0.1",
  port: 25565,
  username: "Ludens",
  version: "1.20.1",
} as const;

const mode = process.argv[2];

if (mode === "initialize-timeout") {
  const adapter = createMinecraftAdapter(CONFIG, {
    createBot: () => new SilentBot(),
    initializeTimeoutMs: 40,
  });
  adapter.initialize().then(
    () => {
      console.log("RESOLVED");
    },
    (error: { code?: string }) => {
      console.log(`REJECTED:${String(error.code)}`);
    }
  );
} else if (mode === "close-timeout") {
  const bot = new SilentBot();
  const adapter = createMinecraftAdapter(CONFIG, {
    createBot: () => bot,
    closeTimeoutMs: 40,
  });
  const initialized = adapter.initialize();
  bot.emit("spawn");
  await initialized;
  adapter.shutdown().then(
    () => {
      console.log("RESOLVED");
    },
    (error: { code?: string }) => {
      console.log(`REJECTED:${String(error.code)}`);
    }
  );
} else {
  throw new Error(`unknown mode ${String(mode)}`);
}
