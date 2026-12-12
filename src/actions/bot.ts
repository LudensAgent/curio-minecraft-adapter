/**
 * Narrow SDK surface used by B05 actions.
 *
 * Only the methods and fields an action actually needs are referenced. The
 * Mineflayer bot, its client and its world implementation never leave the
 * package.
 */

import type { Vec3 } from "vec3";

import type { MinecraftBlockPosition } from "../perception/snapshot.ts";
import type { MinecraftControlKey } from "./types.ts";

export interface MinecraftActionBotItem {
  readonly name?: unknown;
  readonly count?: unknown;
  readonly slot?: unknown;
  readonly type?: unknown;
  readonly metadata?: unknown;
  readonly nbt?: unknown;
  readonly durabilityUsed?: unknown;
  readonly maxDurability?: unknown;
  readonly stackSize?: unknown;
}

export interface MinecraftActionBotBlock {
  readonly name?: unknown;
  readonly stateId?: unknown;
  readonly diggable?: unknown;
  readonly boundingBox?: unknown;
  getProperties?(): unknown;
}

export interface MinecraftActionBotEntity {
  readonly name?: unknown;
  readonly isValid?: unknown;
  readonly position?: unknown;
  readonly height?: unknown;
  readonly width?: unknown;
}

export interface MinecraftActionBotInventory {
  items?(): unknown;
  readonly slots?: unknown;
}

export interface MinecraftActionVec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface MinecraftActionBotView {
  readonly entity?: unknown;
  readonly entities?: unknown;
  readonly health?: unknown;
  readonly food?: unknown;
  readonly isAlive?: unknown;
  readonly inventory?: unknown;
  readonly heldItem?: unknown;
  readonly quickBarSlot?: unknown;
  readonly vehicle?: unknown;
  readonly currentWindow?: unknown;
  readonly experience?: unknown;
  /** Item registry seam used only to resolve a name to its numeric id. */
  readonly registry?: unknown;
  blockAt?(position: MinecraftBlockPosition): unknown;
  blockAtCursor?(maxDistance?: number): unknown;
  look?(yaw: number, pitch: number, force?: boolean): Promise<void> | void;
  lookAt?(point: Vec3, force?: boolean): Promise<void> | void;
  waitForTicks?(ticks: number): Promise<void>;
  setControlState?(key: MinecraftControlKey, state: boolean): void;
  on?(event: "physicsTick" | "end" | "death", listener: () => void): unknown;
  removeListener?(event: "physicsTick" | "end" | "death", listener: () => void): unknown;
  getControlState?(key: MinecraftControlKey): boolean | undefined;
  setQuickBarSlot?(slot: number): void;
  updateHeldItem?(): void;
  dig?(block: unknown, forceLook?: boolean): Promise<void> | void;
  stopDigging?(): void;
  placeBlock?(reference: unknown, face: MinecraftActionVec3): Promise<void> | void;
  _placeBlockWithOptions?(
    referenceBlock: unknown,
    faceVector: Vec3,
    options: Record<string, unknown>
  ): Promise<void> | void;
  activateBlock?(block: unknown, direction?: Vec3, cursorPos?: Vec3): Promise<void> | void;
  activateEntity?(entity: unknown): Promise<void> | void;
  activateItem?(offHand?: boolean): void;
  deactivateItem?(): void;
  attack?(entity: unknown): void;
  equip?(item: unknown, destination: string): Promise<void> | void;
  unequip?(destination: string): Promise<void> | void;
  moveVehicle?(left: number, forward: number): void;
  readonly _client?: {
    write?(name: string, params: Record<string, unknown>): void;
    on?(event: string, listener: (packet: unknown) => void): unknown;
    removeListener?(event: string, listener: (packet: unknown) => void): unknown;
  };
  dismount?(): void;
  respawn?(): void;
  chat?(message: string): void;
  canDigBlock?(block: unknown): boolean;
  /** Window transaction seams. Only the bounded Adapter actions use them. */
  clickWindow?(
    slot: number,
    mouseButton: number,
    mode: number
  ): Promise<void> | void;
  closeWindow?(window?: unknown): Promise<void> | void;
  syncWindow?(window: unknown): Promise<void>;
  /** Opens an exact block or entity; the returned value is the SDK window. */
  openBlock?(block: unknown): Promise<unknown>;
  openEntity?(entity: unknown): Promise<unknown>;
  openFurnace?(block: unknown): Promise<unknown>;
  openAnvil?(block: unknown): Promise<unknown>;
  openEnchantmentTable?(block: unknown): Promise<unknown>;
  openVillager?(entity: unknown): Promise<unknown>;
  recipesFor?(
    itemType: number,
    metadata: number | null,
    minResultCount: number,
    craftingTable?: unknown
  ): readonly unknown[];
  recipesAll?(
    itemType: number,
    metadata: number | null,
    craftingTable?: unknown
  ): readonly unknown[];
  trade?(window: unknown, index: number, count: number): Promise<void>;
  /** Protocol-level write seam for exact anvil/enchant packets. */
  write?(name: string, params?: unknown): unknown;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  once?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}
