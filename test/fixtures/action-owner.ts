/**
 * Controlled action transport for B05 tests.
 *
 * This fixture replaces only the connection factory and the SDK-level world
 * operations. The owner lifecycle, admission, write guard, control lease,
 * snapshots and receipts all run in production code.
 */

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
  durabilityUsed?: number;
}

export interface FakeBlock {
  name: string;
  position: { x: number; y: number; z: number };
  stateId: number;
  diggable: boolean;
  boundingBox: "block" | "empty";
  props: Record<string, string | number | boolean>;
  getProperties?: () => Record<string, string | number | boolean>;
}

export interface FakeEntity {
  id: number;
  name: string;
  type: string;
  isValid: boolean;
  position: { x: number; y: number; z: number };
  height?: number;
}

export interface FakeWrite {
  readonly name: string;
  readonly params: unknown;
}

export class FakeActionClient {
  readonly writes: FakeWrite[] = [];
  readonly socket = { destroyed: 0, destroy: () => { this.socket.destroyed += 1; } };
  write(name: string, params?: unknown): boolean {
    this.writes.push({ name, params });
    return true;
  }
}

export interface ActionFakeBotOptions {
  readonly version?: string;
  readonly dimension?: string;
  readonly username?: string;
  readonly position?: { x: number; y: number; z: number };
  readonly items?: readonly FakeItem[];
  readonly blocks?: readonly FakeBlock[];
  readonly entities?: readonly FakeEntity[];
  readonly onGround?: boolean;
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
  game: { dimension: string };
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
  readonly inventory: { items(): FakeItem[]; slots: (FakeItem | null)[] };
  entities: Record<number, FakeEntity> = {};
  readonly blocks = new Map<string, FakeBlock>();
  readonly items: FakeItem[];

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

  constructor(options: ActionFakeBotOptions = {}) {
    super();
    this.version = options.version ?? "1.20.1";
    this.game = { dimension: options.dimension ?? "overworld" };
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
    this.inventory = {
      items: () => {
        if (this.hideInventory) throw new Error("inventory unavailable");
        return this.items.map((item) => ({ ...item }));
      },
      slots: Array.from({ length: 46 }, () => null),
    };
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

  blockAt(position: { x: number; y: number; z: number }): unknown {
    this.calls.push({ method: "blockAt", args: [position] });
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
      name: heldItemBlockName(held.name),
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
