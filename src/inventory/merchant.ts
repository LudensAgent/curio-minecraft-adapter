import { createRequire } from "node:module";

import {
  MinecraftActionInterruption,
  MinecraftActionRejection,
  type MinecraftActionExecution,
} from "../actions/execution.ts";
import { finiteNumber, isRecord } from "../actions/targets.ts";
import type { MinecraftObservedItem } from "./types.ts";
import { observedItemOf } from "./window.ts";

export const SUPPORTED_MERCHANT_ENTITIES: ReadonlySet<string> = new Set([
  "villager",
  "wandering_trader",
]);

export function isSupportedMerchantEntityName(name: string | null | undefined): boolean {
  return SUPPORTED_MERCHANT_ENTITIES.has(name?.trim().toLowerCase().replace(/^minecraft:/, "") ?? "");
}

export interface MinecraftObservedMerchantOffer {
  readonly offerIndex: number;
  readonly input: MinecraftObservedItem;
  readonly second: MinecraftObservedItem | null;
  readonly output: MinecraftObservedItem;
  /** Effective first-input count charged per trade. */
  readonly price: number;
  /** Base first-input count before demand and reputation adjustments. */
  readonly basePrice: number;
  readonly uses: number | null;
  readonly maxUses: number | null;
  readonly disabled: boolean;
  /** Enchantment labels with levels when the output exposes them. */
  readonly outputEnchantLabels: readonly string[] | null;
}

// Resolve the same item decoder as Mineflayer, including when npm nests it.
const require = createRequire(import.meta.url);
const requireMineflayerDependency = createRequire(require.resolve("mineflayer"));

type LoadPacketItem = (registry: object) => {
  fromNotch(slot: unknown): {
    readonly count?: number;
    readonly stackSize?: number;
    readonly name?: string;
  } | null;
};

function decodePacketTrade(raw: Record<string, unknown>, Item: ReturnType<LoadPacketItem>): Record<string, unknown> {
  const emptySlot = { present: false, blockId: -1 };
  const inputItem1 = Item.fromNotch(raw.inputItem1 ?? emptySlot);
  const outputItem = Item.fromNotch(raw.outputItem ?? emptySlot);
  const secondSlot = raw.inputItem2;
  const inputItem2 = isRecord(secondSlot) && (
    secondSlot.present === true ||
    typeof secondSlot.itemCount === "number" ||
    typeof secondSlot.blockId === "number"
  ) ? Item.fromNotch(secondSlot) : null;
  const hasItem2 = typeof inputItem2?.name === "string" && inputItem2.name.length > 0 &&
    (inputItem2.count ?? 0) > 0;

  const count = finiteNumber(inputItem1?.count);
  const demand = finiteNumber(raw.demand);
  const specialPrice = finiteNumber(raw.specialPrice);
  let realPrice = count;
  if (count !== null && demand !== null && specialPrice !== null) {
    const multiplier = finiteNumber(raw.priceMultiplier) ?? 0;
    const demandDiff = Math.max(0, Math.floor(count * demand * multiplier));
    const stackSize = inputItem1?.stackSize;
    const stackCap = typeof stackSize === "number" && stackSize > 0 ? stackSize : 64;
    realPrice = Math.min(Math.max(count + specialPrice + demandDiff, 1), stackCap);
  }
  return { ...raw, inputItem1, inputItem2, outputItem, hasItem2, realPrice };
}

export function readMerchantOffers(
  window: unknown,
  options?: { readonly packetTrades?: readonly unknown[] | null; readonly registry?: unknown },
): readonly MinecraftObservedMerchantOffer[] | null {
  try {
    let trades: readonly unknown[];
    let Item: ReturnType<LoadPacketItem> | undefined;
    if (isRecord(window) && Array.isArray(window.trades)) {
      trades = window.trades;
    } else if (Array.isArray(options?.packetTrades) && isRecord(options.registry)) {
      trades = options.packetTrades;
      const loadItem = requireMineflayerDependency("prismarine-item") as LoadPacketItem;
      Item = loadItem(options.registry);
    } else {
      return null;
    }

    const offers: MinecraftObservedMerchantOffer[] = [];
    for (const [offerIndex, raw] of trades.entries()) {
      if (!isRecord(raw)) return null;
      const entry = Item === undefined ? raw : decodePacketTrade(raw, Item);
      const input = observedItemOf(entry.inputItem1);
      const output = observedItemOf(entry.outputItem);
      if (input === null || output === null) return null;

      const second = entry.hasItem2 === true || entry.hasItem2 === undefined
        ? observedItemOf(entry.inputItem2)
        : null;
      if (entry.hasItem2 === true && second === null) return null;

      const basePrice = input.count;
      const price = finiteNumber(entry.realPrice) ?? basePrice;
      if (price <= 0) return null;
      const uses = finiteNumber(entry.nbTradeUses);
      const maxUses = finiteNumber(entry.maximumNbTradeUses);
      const disabled = entry.tradeDisabled === true || (uses !== null && maxUses !== null && uses >= maxUses);

      const rawEnchants = (entry.outputItem as Record<string, unknown>).enchants;
      const labels = Array.isArray(rawEnchants) ? rawEnchants.flatMap((enchant: unknown) => {
        if (typeof enchant === "string") return [enchant];
        if (!isRecord(enchant) || typeof enchant.name !== "string") return [];
        const level = finiteNumber(enchant.lvl);
        return [level === null ? enchant.name : `${enchant.name} ${level}`];
      }) : [];
      const outputEnchantLabels = labels.length > 0 ? Object.freeze(labels) : output.enchants;

      offers.push(Object.freeze({
        offerIndex, input, second, output, price, basePrice, uses, maxUses, disabled,
        outputEnchantLabels: outputEnchantLabels?.length ? outputEnchantLabels : null,
      }));
    }
    return Object.freeze(offers);
  } catch {
    // The SDK item decoder and NBT accessors can throw on unreadable data.
    return null;
  }
}

export function summarizeMerchantOffers(
  offers: readonly MinecraftObservedMerchantOffer[] | null,
  maxOffers = 12,
): string {
  if (offers === null) return "offers: unreadable";
  if (offers.length === 0) return "offers: none";
  const shown = offers.slice(0, Math.max(0, maxOffers));
  const summary = shown.map((offer) => {
    const base = offer.price !== offer.basePrice ? ` (base ${offer.basePrice})` : "";
    const second = offer.second === null ? "" : ` + ${offer.second.name} x${offer.second.count}`;
    const enchants = offer.outputEnchantLabels?.length ? `[${offer.outputEnchantLabels.join(", ")}]` : "";
    const uses = offer.uses !== null && offer.maxUses !== null
      ? `${offer.uses}/${offer.maxUses} uses`
      : "uses unknown";
    const disabled = offer.disabled ? ", disabled" : "";
    return `#${offer.offerIndex} ${offer.input.name} x${offer.price}${base}${second} -> ` +
      `${offer.output.name}${enchants} x${offer.output.count} (${uses}${disabled})`;
  }).join("; ");
  const remaining = offers.length - shown.length;
  return remaining > 0 ? `${summary}; +${remaining} more` : summary;
}

interface MerchantEmitter {
  on?(event: string, listener: MerchantListener): unknown;
  removeListener?(event: string, listener: MerchantListener): unknown;
  rawListeners?(event: string): readonly MerchantListener[];
  listeners?(event: string): readonly MerchantListener[];
}

type MerchantListener = (...args: unknown[]) => void;
type MerchantBot = MinecraftActionExecution["bot"] & MerchantEmitter & { readonly _client?: MerchantEmitter };

function listenersFor(emitter: MerchantEmitter | undefined, event: string): readonly MerchantListener[] {
  return emitter?.rawListeners?.(event) ?? emitter?.listeners?.(event) ?? [];
}

function merchantInterruption(execution: MinecraftActionExecution) {
  return new MinecraftActionInterruption(execution.abortCause() ?? "aborted", "the action was interrupted");
}

/** Opens the delegated merchant through the SDK and bounds its wait for offers. */
export async function openMerchantWindow(
  execution: MinecraftActionExecution,
  entity: unknown,
  options?: { readonly timeoutMs?: number },
): Promise<unknown | null> {
  const bot = execution.bot as MerchantBot;
  const { openVillager } = bot;
  if (typeof openVillager !== "function") {
    throw new MinecraftActionRejection("unsupported", "the transport cannot open a merchant window");
  }
  const { signal } = execution;
  if (signal.aborted) throw merchantInterruption(execution);

  const entityTypes = isRecord(bot.registry) ? bot.registry.entitiesByName : undefined;
  let villagerTypeId: unknown;
  if (isRecord(entityTypes)) {
    const { villager, Villager } = entityTypes;
    villagerTypeId = (isRecord(villager) ? villager.id : undefined) ??
      (isRecord(Villager) ? Villager.id : undefined);
  }
  // Mineflayer asserts the type before opening the entity by id.
  const target = typeof villagerTypeId === "number" && isRecord(entity) &&
    entity.entityType !== undefined && entity.entityType !== villagerTypeId
    ? Object.create(entity, { entityType: { value: villagerTypeId, enumerable: true, configurable: true } })
    : entity;

  const previousWindow = bot.currentWindow;
  const snapshots = [
    { emitter: bot, event: "windowOpen" },
    { emitter: bot._client, event: "trade_list" },
  ].map(({ emitter, event }) => ({ emitter, event, before: new Set(listenersFor(emitter, event)) }));
  const waitMs = Math.min(options?.timeoutMs ?? 2_500, Math.max(1, execution.deadline - execution.now()));
  const stopped = Symbol("merchant open stopped");
  let stop!: () => void;
  const interrupted = new Promise<typeof stopped>((resolve) => {
    stop = () => resolve(stopped);
  });
  const timer = setTimeout(stop, waitMs);
  timer.unref();
  signal.addEventListener("abort", stop, { once: true });

  let completed = false;
  try {
    const opening = Promise.resolve(execution.runSdk(() => openVillager.call(bot, target), "open_window"));
    // The race handles SDK rejections even if they arrive after the wait ends.
    const opened = await Promise.race([opening, interrupted]);
    if (signal.aborted) throw merchantInterruption(execution);
    if (opened === stopped) {
      const currentWindow = bot.currentWindow;
      return currentWindow === previousWindow ? null : currentWindow ?? null;
    }
    completed = true;
    return opened ?? bot.currentWindow ?? null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    if (!completed) {
      for (const { emitter, event, before } of snapshots) {
        for (const listener of listenersFor(emitter, event)) {
          if (!before.has(listener)) emitter?.removeListener?.(event, listener);
        }
      }
    }
  }
}

/** Captures offers during a plain entity interaction, scoped to its window id. */
export function observeEntityInteractionOffers(
  execution: MinecraftActionExecution,
  options?: { readonly waitMs?: number },
): {
  readOffers(openedWindow: unknown): Promise<readonly MinecraftObservedMerchantOffer[] | null>;
  dispose(): void;
} {
  const { _client: client, registry } = execution.bot as MerchantBot;
  const { signal } = execution;
  const addListener = client?.on;
  const removeListener = client?.removeListener;
  if (typeof addListener !== "function" || typeof removeListener !== "function") {
    return {
      readOffers: async (window) => readMerchantOffers(window),
      dispose() {},
    };
  }

  const packets = new Map<number, readonly unknown[]>();
  const waiters = new Set<(windowId?: number) => void>();
  let active = true;
  const onTradeList = (packet: unknown) => {
    if (!isRecord(packet) || typeof packet.windowId !== "number" || !Array.isArray(packet.trades)) return;
    packets.set(packet.windowId, packet.trades);
    for (const finish of waiters) finish(packet.windowId);
  };
  addListener.call(client, "trade_list", onTradeList);

  return {
    async readOffers(openedWindow) {
      const offers = readMerchantOffers(openedWindow);
      if (offers !== null) return offers;
      if (!active || !isRecord(openedWindow) || typeof openedWindow.id !== "number") return null;
      const windowId = openedWindow.id;
      if (!packets.has(windowId)) {
        if (signal.aborted) throw merchantInterruption(execution);
        await new Promise<void>((resolve) => {
          const finish = (packetWindowId?: number) => {
            if (packetWindowId !== undefined && packetWindowId !== windowId) return;
            clearTimeout(timer);
            clearInterval(sdkTradesPoll);
            signal.removeEventListener("abort", finishWaiting);
            waiters.delete(finish);
            resolve();
          };
          const finishWaiting = () => finish();
          const timer = setTimeout(finishWaiting, options?.waitMs ?? 250);
          timer.unref();
          // Some transports populate trades on the window without emitting a packet.
          const sdkTradesPoll = setInterval(() => {
            if (Array.isArray(openedWindow.trades)) finish();
          }, 25);
          sdkTradesPoll.unref();
          waiters.add(finish);
          signal.addEventListener("abort", finishWaiting, { once: true });
        });
        if (signal.aborted) throw merchantInterruption(execution);
      }
      if (!active) return null;
      return readMerchantOffers(openedWindow, { packetTrades: packets.get(windowId), registry });
    },
    dispose() {
      if (!active) return;
      active = false;
      removeListener.call(client, "trade_list", onTradeList);
      for (const finish of waiters) finish();
      packets.clear();
    },
  };
}
