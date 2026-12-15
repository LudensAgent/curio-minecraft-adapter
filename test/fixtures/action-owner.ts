/**
 * Controlled action transport for B05 tests.
 *
 * This fixture replaces only the connection factory and the SDK-level world
 * operations. The owner lifecycle, admission, write guard, control lease,
 * snapshots and receipts all run in production code.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { createMinecraftAdapter } from "../../src/index.ts";
import type {
  MinecraftAdapter,
  MinecraftAdapterOptions,
  MinecraftBot,
  MinecraftBotFactory,
  MinecraftCreateBotOptions,
} from "../../src/index.ts";
import { CONFIG } from "./fake-transport.ts";

export interface FakeItem {
  name: string;
  count: number;
  slot: number;
  type?: number;
  metadata?: number;
  nbt?: unknown;
  durabilityUsed?: number;
  maxDurability?: number;
  customName?: string;
  enchants?: readonly (string | { readonly name: string; readonly lvl: number })[];
}

export interface FakeWindow {
  id: number;
  type: string;
  title: string;
  slots: (FakeItem | null)[];
  selectedItem: FakeItem | null;
  inventoryStart: number;
  inventoryEnd: number;
  hotbarStart: number;
  craftingResultSlot: number;
  close: () => void;
  trades?: unknown[];
  enchantments?: { level: number; expected?: { enchant: number; level: number } }[];
  progress?: number;
  brewTime?: number;
  fuel?: number;
}

export interface FakeRecipe {
  readonly inShape?: readonly (readonly { id: number; metadata?: number | null; count?: number }[])[];
  readonly ingredients?: readonly { id: number; metadata?: number | null; count?: number }[];
  readonly result: { id: number; count: number; metadata?: number | null };
  readonly requiresTable?: boolean;
}

export interface FakeBlock {
  name: string;
  position: { x: number; y: number; z: number };
  stateId: number;
  diggable: boolean;
  boundingBox: "block" | "empty";
  props: Record<string, string | number | boolean>;
  shapes?: readonly (readonly number[])[];
  getProperties?: () => Record<string, string | number | boolean>;
}

export interface FakeEntity {
  id: number;
  name: string;
  type: string;
  isValid: boolean;
  entityType?: number;
  position: { x: number; y: number; z: number };
  width?: number;
  height?: number;
}

export interface FakeWrite {
  readonly name: string;
  readonly params: unknown;
}

export class FakeActionClient {
  readonly writes: FakeWrite[] = [];
  readonly socket = { destroyed: 0, destroy: () => { this.socket.destroyed += 1; } };
  private readonly handlers = new Map<string, ((...args: unknown[]) => void)[]>();
  write(name: string, params?: unknown): boolean {
    this.writes.push({ name, params });
    return true;
  }
  on(event: string, listener: (...args: unknown[]) => void): void {
    const existing = this.handlers.get(event) ?? [];
    existing.push(listener);
    this.handlers.set(event, existing);
  }
  removeListener(event: string, listener: (...args: unknown[]) => void): void {
    const existing = this.handlers.get(event) ?? [];
    this.handlers.set(event, existing.filter((handler) => handler !== listener));
  }
  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.handlers.get(event) ?? []) listener(...args);
  }
}

export interface ActionFakeBotOptions {
  readonly version?: string;
  readonly dimension?: string;
  readonly username?: string;
  readonly position?: { x: number; y: number; z: number };
  readonly minY?: number;
  readonly height?: number;
  readonly items?: readonly FakeItem[];
  readonly blocks?: readonly FakeBlock[];
  readonly entities?: readonly FakeEntity[];
  readonly onGround?: boolean;
  /** Container contents keyed by `x,y,z`, copied into an opened window. */
  readonly containers?: Readonly<Record<string, readonly (FakeItem | null)[]>>;
  readonly recipes?: readonly FakeRecipe[];
  readonly xpLevel?: number;
  readonly tradeOffers?: readonly Record<string, unknown>[];
  /** Make every server sync throw. */
  readonly failSync?: boolean;
  /** Server rollback/readback hook run at the start of syncWindow. */
  readonly beforeSync?: (bot: ActionFakeBot) => void;
}

export class ActionFakeBot extends EventEmitter implements MinecraftBot {
  readonly _client = new FakeActionClient();
  readonly calls: { method: string; args: readonly unknown[] }[] = [];
  readonly controls: Record<string, boolean> = {
    forward: false,
    back: false,
    left: false,
    right: false,
    jump: false,
    sprint: false,
    sneak: false,
  };
  version: string;
  game: { dimension: string; minY?: number; height?: number };
  username: string;
  entity: Record<string, unknown>;
  health = 20;
  food = 20;
  foodSaturation = 5;
  oxygenLevel = 20;
  isAlive = true;
  heldItem: FakeItem | null = null;
  vehicle: FakeEntity | null = null;
  quickBarSlot = 0;
  currentWindow: FakeWindow | null = null;
  experience: { level: number };
  registry: {
    itemsByName: Record<string, { id: number }>;
    items: Record<number, { name: string }>;
    entitiesByName?: Record<string, { id?: number; width?: number; height?: number }>;
  };
  readonly inventory: FakeWindow & { items(): FakeItem[] };
  entities: Record<number, FakeEntity> = {};
  readonly blocks = new Map<string, FakeBlock>();
  readonly items: FakeItem[];
  readonly recipes: readonly FakeRecipe[];
  readonly tradeOffers: readonly Record<string, unknown>[];
  private readonly containerContents: Record<string, readonly (FakeItem | null)[]>;
  private windowSequence = 0;
  /** Number of server sync requests. */
  syncCount = 0;

  /** Tests set this to simulate an SDK call that never settles. */
  hangDig = false;
  /** Milliseconds before a fake dig completes. */
  digDelayMs = 5;
  /** When false, dig resolves but the block stays. */
  digChangesBlock = true;
  /** When false, placeBlock resolves but the target stays unchanged. */
  placeChangesBlock = true;
  /** Delay before the placed item leaves the inventory. */
  placeInventoryDelayMs = 0;
  /** When true, placeBlock never settles until aborted. */
  hangPlace = false;
  /** When true, activateBlock/activateEntity never settle until aborted. */
  hangActivate = false;
  /** When false, activateItem does not consume the held item. */
  useItemConsumes = true;
  activateBlockConsumes = false;
  /** When true, a melee attack leaves the target valid. */
  attackHasNoEffect = false;
  /** When true, attack throws instead of sending. */
  attackThrows = false;
  /** SDK-level failures used by the error-path tests. */
  lookThrows = false;
  blockAtThrows = false;
  digThrows = false;
  placeThrows = false;
  activateThrows = false;
  equipThrows = false;
  unequipThrows = false;
  dismountThrows = false;
  /** When true, dismount clears the vehicle and then throws. */
  dismountClearsThenThrows = false;
  hideWaitForTicks = false;
  lookYawOffset = 0;
  hangEquip = false;
  removeEntityOnActivate = false;
  /** Test hook invoked after a successful equip. */
  afterEquip: (() => void) | null = null;
  /** Optional test hooks for protocol/server simulation. */
  onActivateItem: (() => void) | null = null;
  onClickWindow: ((slot: number, button: number, mode: number, target: FakeWindow) => void) | null = null;
  onOpenBlock: ((block: FakeBlock, window: FakeWindow) => void) | null = null;
  private placeReject: ((error: Error) => void) | null = null;
  private activateReject: ((error: Error) => void) | null = null;
  /** When true, setControlState throws while releasing. */
  failControlRelease = false;
  /** When set, pressing this control throws. */
  failControlPress: string | null = null;
  /** When true, getControlState is unavailable. */
  hideControlState = false;
  /** When true, equip leaves the held item unchanged. */
  failEquip = false;
  /** When true, equip applies the item and then throws. */
  equipAppliesThenThrows = false;
  /** When true, equip applies the item and then never settles. */
  equipAppliesThenHangs = false;
  /** Delay before the destination slot reflects the equipped item. */
  equipUpdateDelayMs = 0;
  /** When true, dismount leaves the vehicle in place. */
  failDismount = false;
  /** Blocks per 50ms while forward/back/left/right is held. */
  moveSpeed = 0.05;
  /** When false, control keys never move the body (simulates a wall). */
  autoMove = true;
  /** Shift applied when movement stops, after the landing wait begins. */
  landingDrift: { x: number; y: number; z: number } | null = null;
  /** When set, the block left by a completed dig instead of air. */
  digResultBlock = "air";
  /** Unrelated inventory change applied by activateItem. */
  unrelatedItemOnUse: { name: string; delta: number } | null = null;
  /** When true, the inventory cannot be read at all. */
  hideInventory = false;
  /**
   * When set, activateEntity on this entity id waits for
   * `releaseActivateWrite()` and then writes use_entity, mirroring the locked
   * SDK's await lookAt + write shape.
   */
  lateActivateEntityId: number | null = null;

  private digReject: ((error: Error) => void) | null = null;
  private digCompleted = false;
  private moveTimer: NodeJS.Timeout | null = null;
  private activateWriteGate: (() => void) | null = null;

  readonly options: ActionFakeBotOptions;

  constructor(options: ActionFakeBotOptions = {}) {
    super();
    this.options = options;
    this.version = options.version ?? "1.20.1";
    this.game = {
      dimension: options.dimension ?? "overworld",
      ...(options.minY === undefined ? {} : { minY: options.minY }),
      ...(options.height === undefined ? {} : { height: options.height }),
    };
    this.username = options.username ?? "Ludens";
    const position = options.position ?? { x: 0.5, y: 64, z: 0.5 };
    this.entity = {
      id: 1,
      position: { ...position },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: options.onGround ?? true,
      eyeHeight: 1.62,
    };
    this.items = (options.items ?? []).map((item) => ({ ...item }));
    this.heldItem = this.items.find((item) => item.slot === this.quickBarSlot) ?? null;
    for (const block of options.blocks ?? []) this.setBlock(block);
    for (const entity of options.entities ?? []) this.entities[entity.id] = { ...entity };
    const slots: (FakeItem | null)[] = Array.from({ length: 46 }, () => null);
    for (const item of this.items) {
      if (Number.isInteger(item.slot) && item.slot >= 0 && item.slot < slots.length) {
        slots[item.slot] = { ...item };
      }
    }
    this.inventory = {
      items: () => {
        if (this.hideInventory) throw new Error("inventory unavailable");
        return this.items.map((item) => ({ ...item }));
      },
      slots,
      selectedItem: null,
      id: 0,
      type: "minecraft:inventory",
      title: "Inventory",
      inventoryStart: 9,
      inventoryEnd: 45,
      hotbarStart: 36,
      craftingResultSlot: 0,
      close: () => {
        this.currentWindow = null;
      },
    };
    this.experience = { level: options.xpLevel ?? 30 };
    this.registry = {
      entitiesByName: { villager: { id: 108 }, wandering_trader: { id: 110 } },
      itemsByName: {
        oak_planks: { id: 100 },
        stick: { id: 101 },
        snowball: { id: 102 },
        stone: { id: 103 },
        lapis_lazuli: { id: 104 },
      },
      items: {
        100: { name: "oak_planks" },
        101: { name: "stick" },
        102: { name: "snowball" },
        103: { name: "stone" },
        104: { name: "lapis_lazuli" },
      },
    };
    this.recipes = options.recipes ?? [];
    this.tradeOffers = options.tradeOffers ?? [];
    this.containerContents = options.containers ?? {};
  }

  private activeWindow(): FakeWindow {
    return this.currentWindow ?? this.inventory;
  }

  private openWindow(
    type: string,
    prefix: readonly (FakeItem | null)[],
    extra: Partial<FakeWindow> = {}
  ): FakeWindow {
    const player = this.inventory.slots
      .slice(9, 45)
      .map((item) => (item === null ? null : { ...item }));
    const slots = [...prefix.map((item) => (item === null ? null : { ...item })), ...player];
    const window: FakeWindow = {
      id: ++this.windowSequence,
      type,
      title: type,
      slots,
      selectedItem: null,
      inventoryStart: prefix.length,
      inventoryEnd: prefix.length + 36,
      hotbarStart: prefix.length + 27,
      craftingResultSlot: -1,
      close: () => {
        this.closeWindow(window);
      },
      ...extra,
    };
    this.currentWindow = window;
    return window;
  }

  async openBlock(block: FakeBlock): Promise<FakeWindow> {
    this.calls.push({ method: "openBlock", args: [block] });
    const name = block.name;
    if (
      name === "chest" ||
      name === "barrel" ||
      name === "trapped_chest" ||
      name === "ender_chest"
    ) {
      const contents =
        this.containerContents[key(block.position)] ??
        Array.from({ length: 27 }, () => null);
      return this.openWindow("minecraft:chest", contents);
    }
    if (name === "crafting_table") {
      return this.openWindow(
        "minecraft:crafting",
        Array.from({ length: 10 }, () => null),
        { craftingResultSlot: 0 }
      );
    }
    if (name === "furnace" || name === "blast_furnace" || name === "smoker") {
      return this.openWindow(
        `minecraft:${name}`,
        Array.from({ length: 3 }, () => null),
        { craftingResultSlot: 2, progress: 0 }
      );
    }
    if (name === "anvil" || name === "chipped_anvil" || name === "damaged_anvil") {
      return this.openWindow(
        "minecraft:anvil",
        Array.from({ length: 3 }, () => null),
        { craftingResultSlot: 2 }
      );
    }
    if (name === "enchanting_table") {
      const win = this.openWindow(
        "minecraft:enchanting_table",
        Array.from({ length: 2 }, () => null),
        {
          enchantments: [{ level: 1 }, { level: 5 }, { level: 15 }],
        }
      );
      this.onOpenBlock?.(block, win);
      return win;
    }
    if (name === "brewing_stand") {
      const contents =
        this.containerContents[key(block.position)] ??
        Array.from({ length: 5 }, () => null);
      const win = this.openWindow("minecraft:brewing_stand", contents, {
        brewTime: 0,
        fuel: 0,
      });
      this.onOpenBlock?.(block, win);
      return win;
    }
    throw new Error(`unsupported block window: ${name}`);
  }

  async openEntity(entity: FakeEntity): Promise<FakeWindow> {
    this.calls.push({ method: "openEntity", args: [entity] });
    return this.openWindow(
      "minecraft:merchant",
      Array.from({ length: 3 }, () => null),
      { craftingResultSlot: 2, trades: this.tradeOffers.map((offer) => structuredClone(offer)) }
    );
  }

  async openVillager(entity: FakeEntity): Promise<FakeWindow> {
    const villagerType = this.registry.entitiesByName?.villager?.id;
    if (typeof entity.entityType === "number" && villagerType !== undefined) {
      assert.strictEqual(entity.entityType, villagerType);
    }
    this.calls.push({ method: "openVillager", args: [entity] });
    return this.openEntity(entity);
  }

  async openFurnace(block: FakeBlock): Promise<FakeWindow> {
    this.calls.push({ method: "openFurnace", args: [block] });
    return this.openBlock(block);
  }

  async openAnvil(block: FakeBlock): Promise<FakeWindow> {
    this.calls.push({ method: "openAnvil", args: [block] });
    return this.openBlock(block);
  }

  async openEnchantmentTable(block: FakeBlock): Promise<FakeWindow> {
    this.calls.push({ method: "openEnchantmentTable", args: [block] });
    return this.openBlock(block);
  }

  closeWindow(window?: unknown): void {
    const target = this.currentWindow;
    if (target === null) return;
    if (window !== undefined && window !== target) return;
    this._client.write("close_window", { windowId: target.id });
    // Copy the live player region back into the player inventory window.
    const playerStart = target.inventoryStart;
    for (let index = 0; index < 36; index += 1) {
      this.inventory.slots[9 + index] = target.slots[playerStart + index] ?? null;
    }
    this.currentWindow = null;
  }

  async syncWindow(_window: unknown): Promise<void> {
    if (this.options.failSync === true) {
      throw new Error("window sync failed");
    }
    this.options.beforeSync?.(this);
    this.syncCount += 1;
  }

  recipesFor(
    itemType: number,
    metadata: number | null | undefined,
    _minResultCount?: number,
    craftingTable?: unknown
  ): readonly FakeRecipe[] {
    return this.recipes.filter((recipe) => {
      if (recipe.result.id !== itemType) return false;
      if (metadata !== null && metadata !== undefined && recipe.result.metadata !== metadata) return false;
      if (recipe.requiresTable === true && craftingTable === undefined) return false;
      return true;
    });
  }

  async trade(window: unknown, index: number, count: number): Promise<void> {
    const target = window as FakeWindow;
    const offer = (target.trades ?? [])[index] as
      | {
          inputItem1?: FakeItem;
          inputItem2?: FakeItem;
          outputItem?: FakeItem;
          hasItem2?: boolean;
          realPrice?: number;
          nbTradeUses?: number;
          maximumNbTradeUses?: number;
          tradeDisabled?: boolean;
        }
      | undefined;
    if (offer === undefined) throw new Error("missing trade");
    const take = (name: string, needed: number): void => {
      let remaining = needed;
      for (let slot = target.inventoryStart; slot < target.inventoryEnd && remaining > 0; slot += 1) {
        const item = target.slots[slot];
        if (item === null || item.name !== name) continue;
        const remove = Math.min(item.count, remaining);
        item.count -= remove;
        remaining -= remove;
        if (item.count === 0) target.slots[slot] = null;
      }
      if (remaining > 0) throw new Error(`missing ${name}`);
    };
    const price = offer.realPrice ?? offer.inputItem1?.count ?? 0;
    take(offer.inputItem1?.name ?? "", price * count);
    if (offer.hasItem2 && offer.inputItem2) {
      take(offer.inputItem2.name, offer.inputItem2.count * count);
    }
    const output = offer.outputItem;
    if (output !== undefined) {
      const produced = (output.count ?? 1) * count;
      let remaining = produced;
      for (let slot = target.inventoryStart; slot < target.inventoryEnd && remaining > 0; slot += 1) {
        const item = target.slots[slot];
        if (item !== null && item.name === output.name && item.count < 64) {
          const add = Math.min(64 - item.count, remaining);
          item.count += add;
          remaining -= add;
        } else if (item === null) {
          const add = Math.min(64, remaining);
          target.slots[slot] = { ...output, count: add, slot };
          remaining -= add;
        }
      }
    }
    offer.nbTradeUses = (offer.nbTradeUses ?? 0) + count;
    this._client.write("select_trade", { slot: index });
  }

  write(name: string, params?: unknown): boolean {
    this._client.write(name, params);
    const target = this.activeWindow();
    if (name === "name_item") {
      const nameValue = isRecordLike(params) && typeof params.name === "string" ? params.name : null;
      const input = target.slots[0];
      if (input !== null && input !== undefined) {
        target.slots[2] = { ...input, customName: nameValue ?? undefined };
      }
    } else if (name === "enchant_item") {
      // Java 1.20.1 packet_enchant_item uses field `enchantment` (missing serializes as 0).
      const option =
        isRecordLike(params) && typeof params.enchantment === "number" ? params.enchantment : 0;
      const item = target.slots[0];
      if (item !== null && item !== undefined) {
        target.slots[0] = {
          ...item,
          name: item.name === "book" ? "enchanted_book" : item.name,
          enchants: [{ name: "sharpness", lvl: option + 1 }],
          nbt: { enchanted: true, option },
        };
      }
      const lapis = target.slots[1];
      if (lapis !== null && lapis !== undefined) {
        lapis.count -= option + 1;
        if (lapis.count <= 0) target.slots[1] = null;
      }
      this.experience.level = Math.max(0, this.experience.level - (option + 1));
    }
    return true;
  }

  private recomputeCrafting(target: FakeWindow): void {
    const table = target.type === "minecraft:crafting";
    const isCrafting = table || target.type === "minecraft:inventory";
    if (!isCrafting) return;
    const width = table ? 3 : 2;
    const gridSlots: number[] = [];
    for (let index = 0; index < width * width; index += 1) gridSlots.push(1 + index);
    const inGrid = gridSlots
      .map((slot) => target.slots[slot])
      .filter((item): item is FakeItem => item !== null && item !== undefined);
    const result = this.recipes.find((recipe) => {
      if (recipe.inShape !== undefined) {
        const height = recipe.inShape.length;
        const shapeWidth = Math.max(...recipe.inShape.map((row) => row.length));
        if (shapeWidth > width || height > width) return false;
        for (let y = 0; y < height; y += 1) {
          for (let x = 0; x < shapeWidth; x += 1) {
            const cell = recipe.inShape[y]?.[x];
            const expected = cell === undefined || cell.id === -1 ? null : cell;
            const actual = target.slots[1 + x + width * y] ?? null;
            if (expected === null) {
              if (actual !== null) return false;
            } else if (
              actual === null ||
              actual.type !== expected.id ||
              (expected.metadata !== undefined &&
                expected.metadata !== null &&
                actual.metadata !== expected.metadata)
            ) {
              return false;
            }
          }
        }
        for (let y = height; y < width; y += 1) {
          for (let x = 0; x < width; x += 1) {
            if ((target.slots[1 + x + width * y] ?? null) !== null) return false;
          }
        }
        return true;
      }
      if (recipe.ingredients !== undefined) {
        if (inGrid.length !== recipe.ingredients.length) return false;
        const pool = inGrid.map((item) => item.type);
        for (const ingredient of recipe.ingredients) {
          const index = pool.indexOf(ingredient.id);
          if (index < 0) return false;
          pool.splice(index, 1);
        }
        return true;
      }
      return false;
    });
    if (result === undefined) {
      target.slots[0] = null;
      return;
    }
    const name = this.registry.items[result.result.id]?.name ?? "unknown";
    target.slots[0] = {
      name,
      type: result.result.id,
      count: result.result.count,
      slot: 0,
      metadata: result.result.metadata ?? undefined,
    };
  }

  async clickWindow(slot: number, button: number, mode: number): Promise<void> {
    const target = this.activeWindow();
    this.calls.push({ method: "clickWindow", args: [slot, button, mode] });
    const table = target.type === "minecraft:crafting";
    if (
      (table || target.type === "minecraft:inventory") &&
      slot === target.craftingResultSlot &&
      mode === 0 &&
      (target.slots[slot] ?? null) !== null
    ) {
      const result = target.slots[slot] as FakeItem;
      target.selectedItem =
        target.selectedItem === null
          ? { ...result }
          : { ...target.selectedItem, count: target.selectedItem.count + result.count };
      target.slots[slot] = null;
      // Taking the result consumes the placed ingredients for one execution.
      const width = table ? 3 : 2;
      for (let index = 0; index < width * width; index += 1) target.slots[1 + index] = null;
      this.recomputeCrafting(target);
      this._client.write("window_click", { slot, button, mode });
      return;
    }
    if (
      /^minecraft:(?:chipped_|damaged_)?anvil$/.test(target.type) &&
      slot === 2 &&
      mode === 0 &&
      (target.slots[2] ?? null) !== null
    ) {
      const result = target.slots[2] as FakeItem;
      target.selectedItem = { ...result };
      target.slots[2] = null;
      target.slots[0] = null;
      if (target.slots[1] !== null && target.slots[1] !== undefined) {
        target.slots[1].count -= 1;
        if (target.slots[1].count <= 0) target.slots[1] = null;
      }
      this._client.write("window_click", { slot, button, mode });
      return;
    }
    if (slot === -999) {
      const cursor = target.selectedItem;
      if (cursor !== null) {
        if (button === 0 || cursor.count <= 1) target.selectedItem = null;
        else cursor.count -= 1;
      }
    } else if (mode === 1) {
      const item = target.slots[slot] ?? null;
      if (item !== null) {
        const destStart = target.inventoryStart;
        const destEnd = target.inventoryEnd;
        const emptySlot = Array.from(
          { length: Math.max(0, destEnd - destStart) },
          (_, offset) => destStart + offset
        ).find((candidate) => candidate !== slot && (target.slots[candidate] ?? null) === null);
        if (emptySlot !== undefined) {
          target.slots[emptySlot] = { ...item, slot: emptySlot };
          target.slots[slot] = null;
        }
      }
    } else if (mode === 4) {
      const item = target.slots[slot];
      if (item !== null && item !== undefined) {
        const remove = button === 1 ? item.count : 1;
        item.count -= remove;
        if (item.count <= 0) target.slots[slot] = null;
      }
    } else {
      const item = target.slots[slot] ?? null;
      const cursor = target.selectedItem;
      if (button === 0) {
        if (cursor === null) {
          target.selectedItem = item === null ? null : { ...item };
          target.slots[slot] = null;
        } else if (item === null) {
          target.slots[slot] = { ...cursor };
          target.selectedItem = null;
        } else if (sameFakeItem(cursor, item)) {
          const move = Math.min(cursor.count, 64 - item.count);
          item.count += move;
          cursor.count -= move;
          if (cursor.count === 0) target.selectedItem = null;
        } else {
          target.slots[slot] = { ...cursor };
          target.selectedItem = { ...item };
        }
      } else if (cursor === null) {
        if (item !== null) {
          const half = Math.ceil(item.count / 2);
          target.selectedItem = { ...item, count: half };
          item.count -= half;
          if (item.count === 0) target.slots[slot] = null;
        }
      } else if (item === null) {
        target.slots[slot] = { ...cursor, count: 1 };
        cursor.count -= 1;
        if (cursor.count === 0) target.selectedItem = null;
      } else if (sameFakeItem(cursor, item) && item.count < 64) {
        item.count += 1;
        cursor.count -= 1;
        if (cursor.count === 0) target.selectedItem = null;
      } else if (!sameFakeItem(cursor, item)) {
        target.slots[slot] = { ...cursor };
        target.selectedItem = { ...item };
      }
    }
    this._client.write("window_click", { slot, button, mode });
    this.heldItem = this.inventory.slots[36 + this.quickBarSlot] ?? null;
    if (target.type === "minecraft:crafting" || target.type === "minecraft:inventory") {
      this.recomputeCrafting(target);
    }
    this.onClickWindow?.(slot, button, mode, target);
  }

  end(reason?: string): void {
    this.stopMovement();
    this.calls.push({ method: "end", args: [reason] });
    this.emit("end", reason);
  }

  quit(reason?: string): void {
    this.stopMovement();
    this.calls.push({ method: "quit", args: [reason] });
    this.emit("end", reason);
  }

  getPosition(): { x: number; y: number; z: number } {
    return this.entity.position as { x: number; y: number; z: number };
  }

  setPosition(x: number, y: number, z: number): void {
    this.entity.position = { x, y, z };
  }

  setBlock(block: FakeBlock): void {
    const props = { ...block.props };
    this.blocks.set(key(block.position), {
      ...block,
      position: { ...block.position },
      props,
      getProperties: () => ({ ...props }),
    });
  }

  removeBlock(position: { x: number; y: number; z: number }): void {
    this.blocks.delete(key(position));
  }

  getBlock(position: { x: number; y: number; z: number }): FakeBlock | null {
    return this.blocks.get(key(position)) ?? null;
  }

  blockAt(position: { x: number; y: number; z: number }, extraInfos?: boolean): unknown {
    this.calls.push({ method: "blockAt", args: [position, extraInfos] });
    if (this.blockAtThrows) throw new Error("blockAt failed");
    return this.blocks.get(key(position)) ?? null;
  }

  async look(yaw: number, pitch: number, force?: boolean): Promise<void> {
    this.calls.push({ method: "look", args: [yaw, pitch, force] });
    if (this.lookThrows) throw new Error("look failed");
    this.entity.yaw = yaw + this.lookYawOffset;
    this.entity.pitch = pitch;
  }

  async waitForTicks(ticks: number): Promise<void> {
    this.calls.push({ method: "waitForTicks", args: [ticks] });
    if (this.hideWaitForTicks) throw new Error("waitForTicks unavailable");
    await new Promise((resolve) => setImmediate(resolve));
  }

  setControlState(key: string, state: boolean): void {
    if (state && this.failControlPress === key) throw new Error(`cannot press ${key}`);
    if (!state && this.failControlRelease) throw new Error(`cannot release ${key}`);
    this.calls.push({ method: "setControlState", args: [key, state] });
    this.controls[key] = state;
    if (state && (key === "forward" || key === "back" || key === "left" || key === "right")) {
      this.startMovement();
    } else if (!state && !this.anyHorizontalControl()) {
      this.stopMovement();
    }
  }

  private anyHorizontalControl(): boolean {
    return ["forward", "back", "left", "right"].some((key) => this.controls[key]);
  }

  private startMovement(): void {
    if (!this.autoMove || this.moveTimer !== null) return;
    if (this.landingDrift !== null) this.entity.onGround = false;
    this.moveTimer = setInterval(() => {
      const position = vec3OrNull(this.entity.position);
      if (position === null) return;
      const yaw = finiteYaw(this.entity.yaw);
      const forwardX = -Math.sin(yaw);
      const forwardZ = -Math.cos(yaw);
      const rightX = Math.cos(yaw);
      const rightZ = -Math.sin(yaw);
      const f = (this.controls.forward ? 1 : 0) - (this.controls.back ? 1 : 0);
      const r = (this.controls.right ? 1 : 0) - (this.controls.left ? 1 : 0);
      const length = Math.hypot(f, r);
      if (length === 0) return;
      this.setPosition(
        position.x + ((forwardX * f + rightX * r) / length) * this.moveSpeed,
        position.y,
        position.z + ((forwardZ * f + rightZ * r) / length) * this.moveSpeed
      );
    }, 50);
  }

  private stopMovement(): void {
    if (this.moveTimer !== null) {
      clearInterval(this.moveTimer);
      this.moveTimer = null;
      if (this.landingDrift !== null) {
        const drift = { ...this.landingDrift };
        this.landingDrift = null;
        setTimeout(() => {
          const position = vec3OrNull(this.entity.position);
          if (position !== null) {
            this.setPosition(position.x + drift.x, position.y + drift.y, position.z + drift.z);
          }
          this.entity.onGround = true;
        }, 10);
      }
    }
  }

  getControlState(key: string): boolean | undefined {
    if (this.hideControlState) return undefined;
    return this.controls[key];
  }

  setQuickBarSlot(slot: number): void {
    this.calls.push({ method: "setQuickBarSlot", args: [slot] });
    this._client.write("held_item_slot", { slotId: slot });
    this.quickBarSlot = slot;
    this.heldItem =
      this.items.find((item) => item.slot === 36 + slot) ?? null;
  }

  clearControlStates(): void {
    this.calls.push({ method: "clearControlStates", args: [] });
    for (const key of Object.keys(this.controls)) this.controls[key] = false;
    this.stopMovement();
  }

  canDigBlock(block: unknown): boolean {
    this.calls.push({ method: "canDigBlock", args: [block] });
    return true;
  }

  async dig(block: unknown): Promise<void> {
    this.calls.push({ method: "dig", args: [block] });
    this.digBlock = block as FakeBlock;
    if (this.digThrows) throw new Error("dig failed");
    if (this.hangDig) {
      await new Promise<void>((_resolve, reject) => {
        this.digReject = reject;
      });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, this.digDelayMs));
    if (this.digChangesBlock) {
      const position = (block as FakeBlock).position;
      this.removeBlock(position);
      this.setBlock({
        ...(block as FakeBlock),
        name: this.digResultBlock,
        boundingBox: this.digResultBlock === "air" ? "empty" : "block",
        diggable: this.digResultBlock === "air" ? false : true,
      });
    }
    this.digCompleted = true;
  }

  stopDiggingThrows = false;
  /** When true, cancelling a hanging dig still completes the target break. */
  digCompletesOnStop = false;
  /** Packet a cancellation cleanup writes, if any. */
  stopDiggingWritePacket: string | null = null;
  /** Packet deactivateItem writes, if any. */
  deactivateItemWritePacket: string | null = null;
  private digBlock: FakeBlock | null = null;

  stopDigging(): void {
    this.calls.push({ method: "stopDigging", args: [] });
    if (this.stopDiggingThrows) throw new Error("stopDigging failed");
    if (this.stopDiggingWritePacket !== null) {
      this._client.write(this.stopDiggingWritePacket, { status: 1 });
    }
    if (this.digCompletesOnStop && this.digBlock) {
      const block = this.digBlock;
      this.removeBlock(block.position);
      this.setBlock({ ...block, name: "air", boundingBox: "empty", diggable: false });
    }
    this.digReject?.(new Error("digging aborted"));
    this.digReject = null;
  }

  didDigComplete(): boolean {
    return this.digCompleted;
  }

  async placeBlock(
    reference: FakeBlock,
    face: { x: number; y: number; z: number }
  ): Promise<void> {
    this.calls.push({ method: "placeBlock", args: [reference, face] });
    if (this.placeThrows) throw new Error("place failed");
    if (this.hangPlace) {
      await new Promise<void>((_resolve, reject) => {
        this.placeReject = reject;
      });
      return;
    }
    if (!this.placeChangesBlock) return;
    const position = {
      x: reference.position.x + face.x,
      y: reference.position.y + face.y,
      z: reference.position.z + face.z,
    };
    const held = this.heldItem;
    if (!held) throw new Error("no held item");
    this.setBlock({
      name: held.name === "torch" && face.y === 0 ? "wall_torch" : heldItemBlockName(held.name),
      position,
      stateId: 1,
      diggable: true,
      boundingBox: "block",
      props: {},
    });
    if (this.placeInventoryDelayMs > 0) {
      setTimeout(() => {
        held.count -= 1;
      }, this.placeInventoryDelayMs);
    } else {
      held.count -= 1;
    }
  }

  abortPlace(): void {
    this.placeReject?.(new Error("placement aborted"));
    this.placeReject = null;
  }

  async activateBlock(block: FakeBlock): Promise<void> {
    this.calls.push({ method: "activateBlock", args: [block] });
    if (this.activateThrows) throw new Error("activate failed");
    if (this.hangActivate) {
      await new Promise<void>((_resolve, reject) => {
        this.activateReject = reject;
      });
      return;
    }
    const open = block.props.open === true;
    const next = this.getBlock(block.position);
    if (next && "open" in next.props) next.props.open = !open;
    if (this.activateBlockConsumes && this.heldItem) this.heldItem.count -= 1;
  }

  async activateEntity(entity: FakeEntity): Promise<void> {
    this.calls.push({ method: "activateEntity", args: [entity] });
    if (this.activateThrows) throw new Error("activate failed");
    if (this.lateActivateEntityId === entity.id) {
      // Shape of Mineflayer 4.39.0 activateEntity: await lookAt, then write.
      await new Promise<void>((resolve) => {
        this.activateWriteGate = resolve;
      });
      this._client.write("use_entity", { target: entity.id, mouse: 0 });
      return;
    }
    if (this.hangActivate) {
      await new Promise<void>((_resolve, reject) => {
        this.activateReject = reject;
      });
      return;
    }
    this._client.write("use_entity", { target: entity.id, mouse: 0 });
    if (this.removeEntityOnActivate) delete this.entities[entity.id];
    if (this.heldItem && this.useItemConsumes) this.heldItem.count -= 1;
  }

  /** Releases the deferred use_entity write of a late activateEntity call. */
  releaseActivateWrite(): void {
    const gate = this.activateWriteGate;
    this.activateWriteGate = null;
    gate?.();
  }

  abortActivate(): void {
    this.activateReject?.(new Error("activation aborted"));
    this.activateReject = null;
  }

  activateItem(): void {
    this.calls.push({ method: "activateItem", args: [] });
    if (this.onActivateItem !== null) {
      this.onActivateItem();
      return;
    }
    if (this.heldItem && this.useItemConsumes) this.heldItem.count -= 1;
    if (this.unrelatedItemOnUse !== null) {
      const change = this.unrelatedItemOnUse;
      const item = this.items.find((entry) => entry.name === change.name);
      if (item) item.count += change.delta;
      else this.items.push({ name: change.name, count: change.delta, slot: 40 });
    }
  }

  deactivateItem(): void {
    this.calls.push({ method: "deactivateItem", args: [] });
    // Locked Mineflayer 4.39.0 writes block_dig (status 5) here.
    if (this.deactivateItemWritePacket !== null) {
      this._client.write(this.deactivateItemWritePacket, { status: 5 });
    }
  }

  attack(entity: FakeEntity): void {
    this.calls.push({ method: "attack", args: [entity] });
    if (this.attackThrows) throw new Error("attack failed");
    if (!this.attackHasNoEffect) entity.isValid = false;
  }

  async equip(item: FakeItem, destination: string): Promise<void> {
    this.calls.push({ method: "equip", args: [item, destination] });
    if (this.hangEquip) await new Promise(() => undefined);
    if (this.equipAppliesThenThrows) {
      this.heldItem = this.items.find((entry) => entry.slot === item.slot) ?? this.heldItem;
      throw new Error("equip threw after applying");
    }
    if (this.equipThrows) throw new Error("equip failed");
    if (this.failEquip) return;
    const apply = () => {
      if (destination === "hand") {
        const index = this.items.findIndex((entry) => entry.slot === item.slot);
        if (index >= 0) {
          this.quickBarSlot = item.slot >= 36 && item.slot <= 44 ? item.slot - 36 : this.quickBarSlot;
          this.heldItem = this.items[index];
        }
      } else {
        const slots: Record<string, number> = { head: 5, torso: 6, legs: 7, feet: 8, "off-hand": 45 };
        const slot = slots[destination];
        if (slot !== undefined) this.inventory.slots[slot] = item;
      }
      this.afterEquip?.();
    };
    if (this.equipUpdateDelayMs > 0) setTimeout(apply, this.equipUpdateDelayMs);
    else apply();
    if (this.equipAppliesThenHangs) await new Promise(() => undefined);
  }

  async unequip(destination: string): Promise<void> {
    this.calls.push({ method: "unequip", args: [destination] });
    if (this.unequipThrows) throw new Error("unequip failed");
    if (destination === "hand") this.heldItem = null;
  }

  dismount(): void {
    this.calls.push({ method: "dismount", args: [] });
    if (this.dismountClearsThenThrows) {
      this.vehicle = null;
      throw new Error("dismount threw after clearing");
    }
    if (this.dismountThrows) throw new Error("dismount failed");
    if (!this.failDismount) this.vehicle = null;
  }

  chatThrows = false;

  chat(message: string): void {
    this.calls.push({ method: "chat", args: [message] });
    if (this.chatThrows) throw new Error("chat failed");
    this._client.write("chat_message", { message });
  }

  failRespawn = false;

  respawn(): void {
    this.calls.push({ method: "respawn", args: [] });
    this._client.write("client_command", { actionId: 0 });
    if (!this.failRespawn) {
      this.isAlive = true;
      this.health = 20;
      this.emit("respawn");
      this.emit("spawn");
    }
  }

  mount(entity: FakeEntity): void {
    this.calls.push({ method: "mount", args: [entity] });
    this.vehicle = entity;
  }
}

export function key(position: { x: number; y: number; z: number }): string {
  return `${position.x},${position.y},${position.z}`;
}

export function block(
  name: string,
  position: { x: number; y: number; z: number },
  options: Partial<Omit<FakeBlock, "name" | "position">> = {}
): FakeBlock {
  return {
    name,
    position,
    stateId: options.stateId ?? 1,
    diggable: options.diggable ?? true,
    boundingBox: options.boundingBox ?? (name === "air" ? "empty" : "block"),
    props: options.props ?? {},
  };
}

function heldItemBlockName(item: string): string {
  if (item.endsWith("_planks")) return "oak_planks";
  return item;
}

function sameFakeItem(left: FakeItem, right: FakeItem): boolean {
  return (
    left.name === right.name &&
    (left.metadata ?? null) === (right.metadata ?? null) &&
    (left.durabilityUsed ?? null) === (right.durabilityUsed ?? null) &&
    JSON.stringify(left.nbt ?? null) === JSON.stringify(right.nbt ?? null)
  );
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteYaw(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function vec3OrNull(value: unknown): { x: number; y: number; z: number } | null {
  if (typeof value !== "object" || value === null) return null;
  const position = value as { x?: unknown; y?: unknown; z?: unknown };
  return typeof position.x === "number" &&
    Number.isFinite(position.x) &&
    typeof position.y === "number" &&
    Number.isFinite(position.y) &&
    typeof position.z === "number" &&
    Number.isFinite(position.z)
    ? { x: position.x, y: position.y, z: position.z }
    : null;
}

export interface ActionTransport {
  readonly createBot: MinecraftBotFactory;
  readonly calls: MinecraftCreateBotOptions[];
  readonly bots: ActionFakeBot[];
}

export function createActionTransport(options: ActionFakeBotOptions = {}): ActionTransport {
  const calls: MinecraftCreateBotOptions[] = [];
  const bots: ActionFakeBot[] = [];
  const createBot: MinecraftBotFactory = (createOptions) => {
    calls.push(createOptions);
    const bot = new ActionFakeBot(options);
    bots.push(bot);
    return bot;
  };
  return { createBot, calls, bots };
}

export function createActionAdapter(
  transport: ActionTransport,
  options: MinecraftAdapterOptions = {}
): MinecraftAdapter {
  return createMinecraftAdapter(CONFIG, {
    createBot: transport.createBot,
    ...options,
  });
}

export async function startActionAdapter(
  adapter: MinecraftAdapter,
  transport: ActionTransport
): Promise<ActionFakeBot> {
  const initialized = adapter.initialize();
  const bot = transport.bots[transport.bots.length - 1];
  bot.emit("spawn");
  await initialized;
  return bot;
}

export function methods(bot: ActionFakeBot): string[] {
  return bot.calls.map((call) => call.method);
}
