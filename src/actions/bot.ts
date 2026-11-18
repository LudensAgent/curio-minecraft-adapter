/**
 * Narrow SDK surface used by B05 actions.
 *
 * Only the methods and fields an action actually needs are referenced. The
 * Mineflayer bot, its client and its world implementation never leave the
 * package.
 */

import type { MinecraftBlockPosition } from "../perception/snapshot.ts";
import type { MinecraftControlKey } from "./types.ts";

export interface MinecraftActionBotItem {
  readonly name?: unknown;
  readonly count?: unknown;
  readonly slot?: unknown;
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
  readonly inventory?: unknown;
  readonly heldItem?: unknown;
  readonly vehicle?: unknown;
  blockAt?(position: MinecraftBlockPosition): unknown;
  look?(yaw: number, pitch: number, force?: boolean): Promise<void> | void;
  waitForTicks?(ticks: number): Promise<void>;
  setControlState?(key: MinecraftControlKey, state: boolean): void;
  getControlState?(key: MinecraftControlKey): boolean | undefined;
  dig?(block: unknown, forceLook?: boolean): Promise<void> | void;
  stopDigging?(): void;
  placeBlock?(reference: unknown, face: MinecraftActionVec3): Promise<void> | void;
  activateBlock?(block: unknown): Promise<void> | void;
  activateEntity?(entity: unknown): Promise<void> | void;
  activateItem?(): void;
  deactivateItem?(): void;
  attack?(entity: unknown): void;
  equip?(item: unknown, destination: string): Promise<void> | void;
  unequip?(destination: string): Promise<void> | void;
  dismount?(): void;
  canDigBlock?(block: unknown): boolean;
}
