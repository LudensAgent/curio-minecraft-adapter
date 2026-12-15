/**
 * Java 1.20.1 protocol helpers for workstations (enchanting table, anvil,
 * and brewing stand): typed packet builders, canonical enchantment decoding,
 * and fresh `craft_progress_bar` property trackers.
 */

import { createRequire } from "node:module";

import type { MinecraftActionBotView } from "../actions/bot.ts";
import { finiteNumber, isRecord } from "../actions/targets.ts";

const require = createRequire(import.meta.url);
const requireMineflayerDependency = createRequire(require.resolve("mineflayer"));

const ENCHANT_CLUE_SETTLE_MS = 150;
const ANVIL_COST_SETTLE_MS = 150;

export const ANVIL_SURVIVAL_EXPENSIVE_LEVELS = 40;

export interface MinecraftEnchantItemPacket {
  readonly windowId: number;
  readonly enchantment: 0 | 1 | 2;
}

export interface MinecraftAnvilNameItemPacket {
  readonly name: string;
}

/**
 * Builds the Java 1.20.1 `enchant_item` serverbound packet payload.
 * The protocol schema requires field `enchantment` (i8), not `enchant`.
 */
export function buildEnchantItemPacket(
  windowId: number,
  option: 0 | 1 | 2
): MinecraftEnchantItemPacket {
  return Object.freeze({ windowId, enchantment: option });
}

/** Builds the Java 1.20.1 `name_item` serverbound packet payload for anvils. */
export function buildAnvilNameItemPacket(name: string): MinecraftAnvilNameItemPacket {
  return Object.freeze({ name });
}

let cachedEnchantmentNamesById: ReadonlyMap<number, string> | null = null;

function loadDefaultEnchantmentMap(): ReadonlyMap<number, string> {
  if (cachedEnchantmentNamesById !== null) return cachedEnchantmentNamesById;
  const map = new Map<number, string>();
  try {
    const mcDataFactory = requireMineflayerDependency("minecraft-data") as (
      version: string
    ) => { readonly enchantments?: Readonly<Record<string, { readonly name?: unknown }>> };
    const data = mcDataFactory("1.20.1");
    if (isRecord(data.enchantments)) {
      for (const [key, entry] of Object.entries(data.enchantments)) {
        const id = Number(key);
        if (
          Number.isInteger(id) &&
          id >= 0 &&
          isRecord(entry) &&
          typeof entry.name === "string" &&
          entry.name.length > 0
        ) {
          map.set(id, entry.name.replace(/^minecraft:/, ""));
        }
      }
    }
  } catch {
    // Missing registry metadata leaves numeric ids undecoded rather than failing.
  }
  cachedEnchantmentNamesById = map;
  return map;
}

/**
 * Decodes a Java 1.20.1 numeric enchantment registry id into its canonical bare
 * name (e.g. `13 -> "sharpness"`, `20 -> "efficiency"`), or `null` when unknown.
 */
export function enchantmentNameById(
  id: number,
  botRegistry?: unknown
): string | null {
  if (!Number.isInteger(id) || id < 0) return null;
  if (isRecord(botRegistry) && isRecord(botRegistry.enchantments)) {
    const entry = botRegistry.enchantments[String(id)];
    if (isRecord(entry) && typeof entry.name === "string" && entry.name.length > 0) {
      return entry.name.replace(/^minecraft:/, "");
    }
  }
  return loadDefaultEnchantmentMap().get(id) ?? null;
}

/**
 * Formats an SDK item's `enchants` array into canonical `"<name> <lvl>"` labels
 * (or `"<name>"` when no level is exposed). Returns `null` when the input is
 * not an array.
 */
export function enchantmentLabelsOf(enchants: unknown): readonly string[] | null {
  if (!Array.isArray(enchants)) return null;
  const labels: string[] = [];
  for (const entry of enchants) {
    if (typeof entry === "string") {
      const bare = entry.trim().replace(/^minecraft:/, "");
      if (bare.length > 0) labels.push(bare);
      continue;
    }
    if (!isRecord(entry)) continue;
    const rawName =
      typeof entry.name === "string" && entry.name.trim().length > 0
        ? entry.name
        : typeof entry.id === "string" && entry.id.trim().length > 0
          ? entry.id
          : null;
    if (rawName === null) continue;
    const bare = rawName.trim().replace(/^minecraft:/, "");
    if (bare.length === 0) continue;
    const lvl = finiteNumber(entry.lvl);
    labels.push(lvl !== null && Number.isInteger(lvl) && lvl >= 1 ? `${bare} ${lvl}` : bare);
  }
  return Object.freeze(labels);
}

/** Formats non-empty enchantment labels as a compact bracket suffix, e.g. ` [fortune 2]`. */
export function formatEnchantmentBracket(
  labels: readonly string[] | null | undefined
): string {
  if (labels === null || labels === undefined || labels.length === 0) return "";
  return ` [${labels.join(", ")}]`;
}

export interface MinecraftEnchantingOption {
  readonly option: 0 | 1 | 2;
  /** Required XP level threshold shown by the table (`0` = disabled/unavailable, `null` = unobserved). */
  readonly requiredLevel: number | null;
  readonly lapisCost: 1 | 2 | 3;
  readonly clueEnchantment: string | null;
  readonly clueLevel: number | null;
}

export function formatEnchantingOption(opt: MinecraftEnchantingOption): string {
  if (opt.requiredLevel === null) return `#${opt.option} unknown`;
  if (opt.requiredLevel <= 0) return `#${opt.option} unavailable`;
  const clue =
    opt.clueEnchantment !== null
      ? opt.clueLevel !== null && opt.clueLevel > 0
        ? `, clue: ${opt.clueEnchantment} ${opt.clueLevel}`
        : `, clue: ${opt.clueEnchantment}`
      : "";
  return `#${opt.option} lvl ${opt.requiredLevel} (${opt.lapisCost} lapis${clue})`;
}

export function formatEnchantingOptionsSummary(
  options: readonly MinecraftEnchantingOption[]
): string {
  return options.map(formatEnchantingOption).join("; ");
}

function subscribeCraftProgressBar(
  bot: MinecraftActionBotView,
  onProperty: (packet: unknown) => void
): { readonly active: boolean; readonly dispose: () => void } {
  const client = bot._client;
  const active =
    client !== undefined &&
    typeof client.on === "function" &&
    typeof client.removeListener === "function";
  if (active) {
    client.on?.("craft_progress_bar", onProperty);
  }
  return {
    active,
    dispose: () => {
      if (active) {
        client.removeListener?.("craft_progress_bar", onProperty);
      }
    },
  };
}

export interface EnchantingTablePropertyTracker {
  /** Resets tracked post-placement state right before placing the target item into slot 0. */
  resetForPlacement(): void;
  /** True when fresh post-placement options have settled (or window does not expose options). */
  isSettled(): boolean;
  /** True when the enchanting table exposes an `enchantments` array or live property packets. */
  hasOptionChannel(): boolean;
  /** Reads the 3 current enchanting options from fresh packets or window fallback. */
  readOptions(): readonly MinecraftEnchantingOption[];
  dispose(): void;
}

/**
 * Tracks fresh Java 1.20.1 `craft_progress_bar` properties (0..9) for an open
 * enchanting table window without relying on stale initial `level = 0` values.
 */
export function attachEnchantingTableTracker(
  bot: MinecraftActionBotView,
  window: unknown,
  windowId: number,
  now: () => number
): EnchantingTablePropertyTracker {
  const levels: [number, number, number] = [-1, -1, -1];
  const levelSeen: [boolean, boolean, boolean] = [false, false, false];
  const clueIds: [number, number, number] = [-1, -1, -1];
  const clueIdSeen: [boolean, boolean, boolean] = [false, false, false];
  const clueLevels: [number, number, number] = [-1, -1, -1];
  const clueLevelSeen: [boolean, boolean, boolean] = [false, false, false];
  let packetCount = 0;
  let lastPacketAt = 0;

  const readWindowArray = (): readonly unknown[] | null => {
    if (!isRecord(window)) return null;
    const raw = (window as { readonly enchantments?: unknown }).enchantments;
    return Array.isArray(raw) ? raw : null;
  };

  const readWindowLevel = (index: 0 | 1 | 2): number | null => {
    const arr = readWindowArray();
    if (arr === null) return null;
    const entry = arr[index];
    return isRecord(entry) ? finiteNumber(entry.level) : null;
  };

  const onProperty = (packet: unknown): void => {
    if (!isRecord(packet)) return;
    if (finiteNumber(packet.windowId) !== windowId) return;
    const prop = finiteNumber(packet.property);
    const val = finiteNumber(packet.value);
    if (prop === null || val === null || !Number.isInteger(prop) || !Number.isInteger(val)) {
      return;
    }
    if (prop >= 0 && prop <= 2) {
      levels[prop] = val;
      levelSeen[prop] = true;
    } else if (prop >= 4 && prop <= 6) {
      clueIds[prop - 4] = val;
      clueIdSeen[prop - 4] = true;
    } else if (prop >= 7 && prop <= 9) {
      clueLevels[prop - 7] = val;
      clueLevelSeen[prop - 7] = true;
    } else if (prop !== 3) {
      return;
    }
    packetCount += 1;
    lastPacketAt = now();
  };

  const subscription = subscribeCraftProgressBar(bot, onProperty);

  return {
    resetForPlacement(): void {
      levels.fill(-1);
      levelSeen.fill(false);
      clueIds.fill(-1);
      clueIdSeen.fill(false);
      clueLevels.fill(-1);
      clueLevelSeen.fill(false);
      packetCount = 0;
      lastPacketAt = 0;
    },

    hasOptionChannel(): boolean {
      return packetCount > 0 || readWindowArray() !== null;
    },

    isSettled(): boolean {
      if (packetCount > 0) {
        const hasPositiveLevel = levels.some((lvl) => lvl > 0);
        if (!hasPositiveLevel) return false;
        const allPositiveHaveClues = ([0, 1, 2] as const).every(
          (idx) =>
            levels[idx] <= 0 || (clueIdSeen[idx] && clueLevelSeen[idx])
        );
        if (allPositiveHaveClues && levelSeen[0] && levelSeen[1] && levelSeen[2]) {
          return true;
        }
        return lastPacketAt > 0 && now() - lastPacketAt >= ENCHANT_CLUE_SETTLE_MS;
      }
      const arr = readWindowArray();
      if (arr === null) return true;
      // Without live craft_progress_bar packets (e.g. fake transport), only accept
      // strictly positive levels so stale initial `level === 0` never triggers early.
      return ([0, 1, 2] as const).some((idx) => {
        const lvl = readWindowLevel(idx);
        return lvl !== null && lvl > 0;
      });
    },

    readOptions(): readonly MinecraftEnchantingOption[] {
      const arr = readWindowArray();
      return Object.freeze(
        ([0, 1, 2] as const).map((index) => {
          const entry = arr !== null && isRecord(arr[index]) ? (arr[index] as Record<string, unknown>) : null;
          const expected = entry !== null && isRecord(entry.expected) ? entry.expected : null;
          const rawLevel = levelSeen[index]
            ? levels[index]
            : entry !== null
              ? finiteNumber(entry.level)
              : null;
          const requiredLevel =
            rawLevel !== null && rawLevel >= 0 ? Math.trunc(rawLevel) : null;
          const rawClueId = clueIdSeen[index]
            ? clueIds[index]
            : expected !== null
              ? finiteNumber(expected.enchant)
              : null;
          const clueEnchantment =
            rawClueId !== null && rawClueId >= 0
              ? enchantmentNameById(Math.trunc(rawClueId), bot.registry)
              : null;
          const rawClueLevel = clueLevelSeen[index]
            ? clueLevels[index]
            : expected !== null
              ? finiteNumber(expected.level)
              : null;
          const clueLevel =
            rawClueLevel !== null && rawClueLevel > 0 ? Math.trunc(rawClueLevel) : null;
          return Object.freeze({
            option: index,
            requiredLevel,
            lapisCost: (index + 1) as 1 | 2 | 3,
            clueEnchantment,
            clueLevel,
          });
        })
      );
    },

    dispose(): void {
      subscription.dispose();
    },
  };
}

export interface AnvilCostTracker {
  /** Resets tracked cost before staging inputs or sending `name_item`. */
  resetForUpdate(): void;
  /** True when cost is available or the post-result settle grace window elapsed. */
  isSettledSince(resultFirstSeenAt: number): boolean;
  /** Returns the observed anvil XP level cost, or `null` if unreported. */
  repairCost(): number | null;
  dispose(): void;
}

/**
 * Tracks Java 1.20.1 `craft_progress_bar` (`property === 0`) for an open anvil
 * window so XP authorization and the >=40 survival cap can be enforced before
 * clicking the output slot.
 */
export function attachAnvilCostTracker(
  bot: MinecraftActionBotView,
  window: unknown,
  windowId: number,
  now: () => number
): AnvilCostTracker {
  let freshCost: number | null = null;
  let seen = false;

  const onProperty = (packet: unknown): void => {
    if (!isRecord(packet)) return;
    if (finiteNumber(packet.windowId) !== windowId) return;
    if (finiteNumber(packet.property) !== 0) return;
    const val = finiteNumber(packet.value);
    if (val === null || !Number.isInteger(val) || val < 0) return;
    freshCost = val;
    seen = true;
  };

  const subscription = subscribeCraftProgressBar(bot, onProperty);

  const readWindowFallback = (): number | null => {
    if (!isRecord(window)) return null;
    const raw = finiteNumber((window as { readonly repairCost?: unknown }).repairCost);
    return raw !== null && Number.isInteger(raw) && raw >= 0 ? raw : null;
  };

  return {
    resetForUpdate(): void {
      freshCost = null;
      seen = false;
    },

    isSettledSince(resultFirstSeenAt: number): boolean {
      if (seen || readWindowFallback() !== null) return true;
      if (!subscription.active) return true;
      return now() - resultFirstSeenAt >= ANVIL_COST_SETTLE_MS;
    },

    repairCost(): number | null {
      return seen ? freshCost : readWindowFallback();
    },

    dispose(): void {
      subscription.dispose();
    },
  };
}

export interface BrewingStandPropertyTracker {
  /**
   * Binds the opened brewing stand window and id, adopting any initial
   * `craft_progress_bar` packets buffered during `openBlock`.
   */
  bindWindow(window: unknown, windowId: number): void;
  /** Remaining brew ticks (0 = idle/done, 1..400 = actively brewing), or null if unreported. */
  brewTime(): number | null;
  /** Remaining internal blaze fuel charges (0..20), or null if unreported. */
  fuel(): number | null;
  /** True when live `craft_progress_bar` packets or window properties have been observed. */
  hasTelemetry(): boolean;
  /** True when the transport exposes a live `craft_progress_bar` listener channel. */
  isListening(): boolean;
  /** Count of `craft_progress_bar` packets observed for the bound window. */
  packetCount(): number;
  dispose(): void;
}

interface BufferedBrewingState {
  brewTime: number | null;
  brewTimeSeen: boolean;
  fuel: number | null;
  fuelSeen: boolean;
  packets: number;
}

/**
 * Tracks Java 1.20.1 `craft_progress_bar` properties for a brewing stand window:
 * - property `0`: remaining brew ticks (`0..400`, counting down to `0`)
 * - property `1`: remaining blaze fuel charges (`0..20`)
 *
 * Attach before `openContainer` and call `bindWindow` once opened so initial
 * property packets sent in the same tick as `open_window` are never missed.
 */
export function attachBrewingStandTracker(
  bot: MinecraftActionBotView
): BrewingStandPropertyTracker {
  const buffered = new Map<number, BufferedBrewingState>();
  let boundWindow: unknown = null;
  let boundWindowId: number | null = null;
  let freshBrewTime: number | null = null;
  let brewTimeSeen = false;
  let freshFuel: number | null = null;
  let fuelSeen = false;
  let packets = 0;

  const onProperty = (packet: unknown): void => {
    if (!isRecord(packet)) return;
    const windowId = finiteNumber(packet.windowId);
    const prop = finiteNumber(packet.property);
    const val = finiteNumber(packet.value);
    if (
      windowId === null ||
      !Number.isInteger(windowId) ||
      windowId <= 0 ||
      prop === null ||
      val === null ||
      !Number.isInteger(prop) ||
      !Number.isInteger(val) ||
      val < 0 ||
      (prop !== 0 && prop !== 1)
    ) {
      return;
    }
    if (boundWindowId === null) {
      const entry = buffered.get(windowId) ?? {
        brewTime: null,
        brewTimeSeen: false,
        fuel: null,
        fuelSeen: false,
        packets: 0,
      };
      if (prop === 0) {
        entry.brewTime = val;
        entry.brewTimeSeen = true;
      } else {
        entry.fuel = val;
        entry.fuelSeen = true;
      }
      entry.packets += 1;
      buffered.set(windowId, entry);
      return;
    }
    if (windowId !== boundWindowId) return;
    if (prop === 0) {
      freshBrewTime = val;
      brewTimeSeen = true;
    } else {
      freshFuel = val;
      fuelSeen = true;
    }
    packets += 1;
  };

  const subscription = subscribeCraftProgressBar(bot, onProperty);

  const readWindowInt = (field: "brewTime" | "fuel"): number | null => {
    if (!isRecord(boundWindow)) return null;
    const raw = finiteNumber((boundWindow as Record<string, unknown>)[field]);
    return raw !== null && Number.isInteger(raw) && raw >= 0 ? raw : null;
  };

  return {
    bindWindow(window: unknown, windowId: number): void {
      boundWindow = window;
      boundWindowId = windowId;
      const prior = buffered.get(windowId);
      if (prior !== undefined) {
        if (prior.brewTimeSeen) {
          freshBrewTime = prior.brewTime;
          brewTimeSeen = true;
        }
        if (prior.fuelSeen) {
          freshFuel = prior.fuel;
          fuelSeen = true;
        }
        packets += prior.packets;
      }
      buffered.clear();
    },

    brewTime(): number | null {
      return brewTimeSeen ? freshBrewTime : readWindowInt("brewTime");
    },

    fuel(): number | null {
      return fuelSeen ? freshFuel : readWindowInt("fuel");
    },

    hasTelemetry(): boolean {
      return (
        brewTimeSeen ||
        fuelSeen ||
        readWindowInt("brewTime") !== null ||
        readWindowInt("fuel") !== null
      );
    },

    isListening(): boolean {
      return subscription.active;
    },

    packetCount(): number {
      return packets;
    },

    dispose(): void {
      buffered.clear();
      subscription.dispose();
    },
  };
}

export interface FurnacePropertyTracker {
  bindWindow(window: unknown, windowId: number): void;
  readTelemetry(): {
    readonly hasTelemetry: boolean;
    readonly fuel: number | null;
    readonly progress: number | null;
  };
  dispose(): void;
}

/**
 * Tracks Java 1.20.1 furnace `craft_progress_bar` properties (0=fuelTicks,
 * 1=totalFuelTicks, 2=progressTicks, 3=totalProgressTicks) starting BEFORE
 * `openFurnace` resolves so initial totals sent alongside `open_window` are
 * never lost to Mineflayer's post-open listener race.
 */
export function attachFurnaceTracker(
  bot: MinecraftActionBotView
): FurnacePropertyTracker {
  let boundWindow: unknown = null;
  let boundWindowId: number | null = null;
  let fuelTicks: number | null = null;
  let totalFuelTicks: number | null = null;
  let progressTicks: number | null = null;
  let totalProgressTicks: number | null = null;

  interface BufferedFurnaceProps {
    fuelTicks: number | null;
    totalFuelTicks: number | null;
    progressTicks: number | null;
    totalProgressTicks: number | null;
  }
  const buffered = new Map<number, BufferedFurnaceProps>();

  const applyProperty = (target: BufferedFurnaceProps, prop: number, val: number): void => {
    if (prop === 0) target.fuelTicks = val;
    else if (prop === 1) target.totalFuelTicks = val;
    else if (prop === 2) target.progressTicks = val;
    else if (prop === 3) target.totalProgressTicks = val;
  };

  const onProperty = (packet: unknown): void => {
    if (!isRecord(packet)) return;
    const windowId = finiteNumber(packet.windowId);
    const prop = finiteNumber(packet.property);
    const val = finiteNumber(packet.value);
    if (
      windowId === null ||
      !Number.isInteger(windowId) ||
      windowId <= 0 ||
      prop === null ||
      val === null ||
      !Number.isInteger(prop) ||
      !Number.isInteger(val) ||
      prop < 0 ||
      prop > 3 ||
      val < 0
    ) {
      return;
    }
    if (boundWindowId === null) {
      const entry = buffered.get(windowId) ?? {
        fuelTicks: null,
        totalFuelTicks: null,
        progressTicks: null,
        totalProgressTicks: null,
      };
      applyProperty(entry, prop, val);
      buffered.set(windowId, entry);
      return;
    }
    if (windowId !== boundWindowId) return;
    if (prop === 0) fuelTicks = val;
    else if (prop === 1) totalFuelTicks = val;
    else if (prop === 2) progressTicks = val;
    else if (prop === 3) totalProgressTicks = val;
  };

  const subscription = subscribeCraftProgressBar(bot, onProperty);

  const readWindowRatio = (field: "fuel" | "progress"): number | null => {
    if (!isRecord(boundWindow)) return null;
    const raw = (boundWindow as Record<string, unknown>)[field];
    return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
  };

  const ratioOf = (current: number, total: number | null, fallbackTotal: number): number => {
    if (current <= 0) return 0;
    const denom = total !== null && total > 0 ? total : fallbackTotal;
    return Math.min(1, current / denom);
  };

  return {
    bindWindow(window: unknown, windowId: number): void {
      boundWindow = window;
      boundWindowId = windowId;
      const prior = buffered.get(windowId);
      if (prior !== undefined) {
        if (prior.fuelTicks !== null) fuelTicks = prior.fuelTicks;
        if (prior.totalFuelTicks !== null) totalFuelTicks = prior.totalFuelTicks;
        if (prior.progressTicks !== null) progressTicks = prior.progressTicks;
        if (prior.totalProgressTicks !== null) totalProgressTicks = prior.totalProgressTicks;
      }
      buffered.clear();
    },

    readTelemetry() {
      const hasWindowFields =
        isRecord(boundWindow) && "fuel" in boundWindow && "progress" in boundWindow;
      const hasPacketTelemetry = fuelTicks !== null || progressTicks !== null;
      const fuel =
        fuelTicks !== null
          ? ratioOf(fuelTicks, totalFuelTicks, 200)
          : readWindowRatio("fuel");
      const progress =
        progressTicks !== null
          ? ratioOf(progressTicks, totalProgressTicks, 200)
          : readWindowRatio("progress");
      return {
        hasTelemetry: hasPacketTelemetry || hasWindowFields,
        fuel,
        progress,
      };
    },

    dispose(): void {
      buffered.clear();
      subscription.dispose();
    },
  };
}
