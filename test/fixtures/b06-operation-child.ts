/**
 * Independent process used by the B06 E3 crash-recovery evidence.
 *
 * Usage: node b06-operation-child.ts <mode> <ledgerDir> <counterFile> <generation> <operationId>
 *
 * The counter file is deliberately outside the operation ledger. Every
 * permitted `use_entity` packet appends one line; dropped writes never reach
 * the inner sink, so the counter records actual action writes.
 */

import { EventEmitter } from "node:events";
import { appendFileSync } from "node:fs";

import {
  ActionFakeBot,
  type FakeItem,
} from "./action-owner.ts";
import { createMinecraftAdapter } from "../../src/index.ts";
import type {
  MinecraftAdapter,
  MinecraftBot,
  MinecraftBotFactory,
} from "../../src/index.ts";
import type { BaseImplementationIdentity } from "@ludensagent/execution/contracts";

const mode = process.argv[2];
const ledgerDirectory = process.argv[3];
const counterFile = process.argv[4];
const generation = process.argv[5] ?? "gen-1";
const operationId = process.argv[6] ?? "op-e3";

const CONFIG = {
  host: "127.0.0.1",
  port: 25565,
  username: "Ludens",
  version: "1.20.1",
} as const;

const BINDING = { portId: "port.e3", scopeId: "scope.e3" };
const IDENTITY: BaseImplementationIdentity = {
  registrationId: "reg.e3",
  providerRegistrationRevision: "rev.e3",
  bindingKey: "binding.e3",
  implementationId: "impl.minecraft.e3.interact",
  implementationVersion: "1.0.0",
};
const DECLARED_EFFECTS = [{ effectKey: "item:snowball", amount: 1 }] as const;
const INPUTS = {};

const items: FakeItem[] = [{ name: "snowball", count: 9, slot: 0 }];
const entities = [
  {
    id: 7,
    name: "cow",
    type: "mob",
    isValid: true,
    position: { x: 1.5, y: 64, z: 0.5 },
  },
];

let bot: ActionFakeBot | null = null;
let adapter: MinecraftAdapter | null = null;

const createBot: MinecraftBotFactory = () => {
  const created = new ActionFakeBot({ items, entities });
  const innerWrite = created._client.write.bind(created._client);
  created._client.write = (name: string, params?: unknown): boolean => {
    if (name === "use_entity") appendFileSync(counterFile, "use_entity\n");
    return innerWrite(name, params);
  };
  bot = created;
  return created as unknown as MinecraftBot;
};

const base = {
  identity: IDENTITY,
  declareEffects: () => DECLARED_EFFECTS,
  async invoke(_request: { operationId: string }) {
    if (mode === "dispatch-exit") {
      // The dispatcher mark is durable before this call. Exiting here proves
      // the crash window between the mark and the first SDK write.
      process.exit(0);
    }
    const result = await adapter!.actions.interact({
      target: { kind: "entity", entityId: 7 },
      item: "snowball",
      inventorySlot: 0,
    });
    if (mode === "write-exit") {
      // The game write happened; the terminal receipt is not durable yet.
      process.exit(0);
    }
    return result;
  },
};

adapter = createMinecraftAdapter(CONFIG, {
  createBot,
  worldIdentity: "world.e3",
  worldGeneration: generation,
  operationLedger: {
    directory: ledgerDirectory,
    effectLimits: [{ effectKey: "item:snowball", amount: 10 }],
  },
  baseImplementations: [base],
});

function writeAndExit(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`, () => process.exit(0));
}

async function main(): Promise<void> {
  const initialized = adapter!.initialize();
  (bot as unknown as EventEmitter).emit("spawn");
  await initialized;
  const port = adapter!.getSkillAdapterPort(BINDING);

  if (mode === "reserve") {
    const reply = await port.reserveEffect?.({
      operationId,
      implementation: IDENTITY,
      effects: DECLARED_EFFECTS,
    });
    writeAndExit(reply);
    return;
  }

  const implementation = await port.getBaseImplementation(IDENTITY);
  if (implementation === null) {
    writeAndExit({ error: "implementation_missing" });
    return;
  }

  if (mode === "lookup") {
    const lookup = await port.getOperationStatus?.(operationId);
    writeAndExit({
      status: lookup?.status ?? null,
      reason: lookup?.reason ?? null,
      resultOperationId: lookup?.result?.operationId ?? null,
      resultStatus: lookup?.result?.status ?? null,
      effectsKnown: lookup?.result?.effectsKnown ?? null,
    });
    return;
  }

  if (mode === "settle") {
    const lookupBefore = await port.getOperationStatus?.(operationId);
    await port.settleEffect?.({
      operationId,
      reserved: DECLARED_EFFECTS,
      consumed: lookupBefore?.result?.consumedEffects ?? [],
      outcome: lookupBefore?.result?.status ?? "unknown",
    });
    await port.settleEffect?.({
      operationId,
      reserved: DECLARED_EFFECTS,
      consumed: lookupBefore?.result?.consumedEffects ?? [],
      outcome: lookupBefore?.result?.status ?? "unknown",
    });
    const after = await port.getOperationStatus?.(operationId);
    writeAndExit({
      status: after?.status ?? null,
      resultOperationId: after?.result?.operationId ?? null,
      resultStatus: after?.result?.status ?? null,
    });
    return;
  }

  const result = await implementation.invoke({
    operationId,
    implementation: IDENTITY,
    inputs: INPUTS,
    reservedEffects: DECLARED_EFFECTS,
  });
  writeAndExit({
    operationId: result.operationId,
    status: result.status,
    effectsKnown: result.effectsKnown,
    observedAt: result.observedAt,
    consumedEffects: result.consumedEffects,
  });
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
