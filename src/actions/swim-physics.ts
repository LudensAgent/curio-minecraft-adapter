/**
 * Minecraft 1.20.1 sprint-swim physics at the Mineflayer SDK boundary.
 *
 * `prismarine-physics` still models pre-1.13 water movement: a fixed
 * `waterInertia = 0.8` and no vertical look thrust. Vanilla 1.13+ adds
 * `Entity.updateSwimming()` plus the look-direction thrust in
 * `Player.travel()`, so a player holding sprint + forward underwater sinks or
 * rises much faster than prismarine covers.
 *
 * This module wraps the SDK-owned `bot.physics.simulatePlayer` without
 * mutating `node_modules`. It only adjusts ticks where the Agent itself holds
 * sprint + forward underwater; it never chooses a direction, a destination or
 * an extra stroke.
 */

type SimulatePlayer = (entity: unknown, world: unknown) => unknown;

type SwimVec3 = {
  x: number;
  y: number;
  z: number;
  offset?: (dx: number, dy: number, dz: number) => SwimVec3;
  floored?: () => SwimVec3;
};

type SwimControl = {
  sprint?: unknown;
  forward?: unknown;
  sneak?: unknown;
  jump?: unknown;
};

type SwimEntity = {
  pos?: unknown;
  vel?: SwimVec3;
  control?: SwimControl;
  pitch?: unknown;
  isInWater?: unknown;
  isInLava?: unknown;
  elytraFlying?: unknown;
};

type SwimBlock = {
  name?: unknown;
  getProperties?: () => unknown;
  _properties?: unknown;
};

type SwimWorld = {
  getBlock?: (pos: SwimVec3) => unknown;
};

type SwimPhysics = {
  simulatePlayer?: SimulatePlayer;
  waterInertia?: number;
};

type InstalledPhysics = {
  simulatePlayer: SimulatePlayer;
  waterInertia: number;
};

const SPRINT_SWIM_HORIZONTAL_INERTIA = 0.9;
const SPRINT_SWIM_THRUST_DIVE = 0.085;
const SPRINT_SWIM_THRUST_RISE = 0.06;
const SPRINT_FOOD_FLOOR = 6;

const WATER_BLOCK_NAMES = new Set([
  "water",
  "bubble_column",
  "kelp",
  "kelp_plant",
  "seagrass",
  "tall_seagrass",
]);

/** Physics objects this module has already wrapped (one per bot connection). */
const installed = new WeakSet<object>();

function isWaterBlock(block: unknown): boolean {
  if (typeof block !== "object" || block === null) return false;
  const candidate = block as SwimBlock;
  if (typeof candidate.name === "string" && WATER_BLOCK_NAMES.has(candidate.name)) {
    return true;
  }
  const properties = typeof candidate.getProperties === "function"
    ? candidate.getProperties()
    : candidate._properties;
  return typeof properties === "object" && properties !== null &&
    (properties as { waterlogged?: unknown }).waterlogged === true;
}

function blockNameOf(block: unknown): string | undefined {
  if (typeof block !== "object" || block === null) return undefined;
  const name = (block as SwimBlock).name;
  return typeof name === "string" ? name : undefined;
}

function canSprint(bot: object): boolean {
  const game = (bot as { game?: { gameMode?: unknown } }).game;
  if (game?.gameMode === "creative") return true;
  const food = (bot as { food?: unknown }).food;
  return typeof food === "number" ? food > SPRINT_FOOD_FLOOR : true;
}

/**
 * Block coordinate for the vertical offset `dy` from the entity position.
 * Mineflayer's `world.getBlock` expects a `Vec3` with `floored()`, so the
 * `pos.offset(...).floored()` path is used whenever the SDK provides it.
 */
function floorPos(pos: SwimVec3, dy: number): SwimVec3 {
  if (typeof pos.offset === "function") {
    const offset = pos.offset(0, dy, 0);
    if (typeof offset.floored === "function") return offset.floored();
  }
  return { x: Math.floor(pos.x), y: Math.floor(pos.y + dy), z: Math.floor(pos.z) };
}

function readBlock(world: SwimWorld, pos: SwimVec3): unknown {
  return world.getBlock?.(pos);
}

function isFiniteVec3(value: unknown): value is SwimVec3 {
  if (typeof value !== "object" || value === null) return false;
  const vector = value as SwimVec3;
  return Number.isFinite(vector.x) && Number.isFinite(vector.y) && Number.isFinite(vector.z);
}

function swimEntityOf(value: unknown): SwimEntity | null {
  if (typeof value !== "object" || value === null) return null;
  const entity = value as SwimEntity;
  if (!isFiniteVec3(entity.pos) || !isFiniteVec3(entity.vel)) return null;
  if (typeof entity.control !== "object" || entity.control === null) return null;
  if (typeof entity.pitch !== "number" || !Number.isFinite(entity.pitch)) return null;
  return entity;
}

/**
 * Installs vanilla 1.13+ sprint-swim movement on one bot's physics object.
 *
 * Returns `true` when this call wrapped `simulatePlayer`, `false` when the
 * transport has no compatible physics object or it was already wrapped. The
 * guard is idempotent: calling twice never double-wraps `simulatePlayer`.
 */
export function installSprintSwimPhysics(bot: unknown): boolean {
  if (typeof bot !== "object" || bot === null) return false;
  const candidate = (bot as { physics?: unknown }).physics;
  if (typeof candidate !== "object" || candidate === null) return false;
  const physics = candidate as SwimPhysics;
  const originalSimulatePlayer = physics.simulatePlayer;
  const baseWaterInertia = physics.waterInertia;
  if (typeof originalSimulatePlayer !== "function" ||
      typeof baseWaterInertia !== "number" ||
      !Number.isFinite(baseWaterInertia)) {
    return false;
  }
  const key = candidate as object;
  if (installed.has(key)) return false;
  const target = physics as InstalledPhysics;
  let swimming = false;

  target.simulatePlayer = (rawEntity: unknown, rawWorld: unknown) => {
    const entity = swimEntityOf(rawEntity);
    const world = typeof rawWorld === "object" && rawWorld !== null
      ? rawWorld as SwimWorld
      : null;
    if (entity === null || world === null || typeof world.getBlock !== "function") {
      return originalSimulatePlayer(rawEntity, rawWorld);
    }

    const pos = entity.pos as SwimVec3;
    const vel = entity.vel as SwimVec3;
    const control = entity.control as SwimControl;
    const pitch = entity.pitch as number;
    // Cheap control gate first: ordinary walk ticks pay no block reads.
    const wantsSprintControls = Boolean(
      control.sprint === true &&
      control.forward === true &&
      control.sneak !== true &&
      entity.elytraFlying !== true &&
      canSprint(bot)
    );
    if (!wantsSprintControls) {
      swimming = false;
      return originalSimulatePlayer(rawEntity, rawWorld);
    }

    const feet = readBlock(world, floorPos(pos, 0));
    const inWater = isWaterBlock(feet) || entity.isInWater === true;
    const inLava = entity.isInLava === true || blockNameOf(feet) === "lava";
    if (inLava || !inWater) {
      swimming = false;
      return originalSimulatePlayer(rawEntity, rawWorld);
    }

    // Vanilla `Entity.updateSwimming()`: eyes in water start swimming; an
    // active swim persists until sprint or water contact ends.
    swimming = swimming
      ? true
      : isWaterBlock(readBlock(world, floorPos(pos, 1.4)));
    if (!swimming) return originalSimulatePlayer(rawEntity, rawWorld);

    // Vanilla `Player.travel()`: the vertical look thrust is applied before
    // movement so block collisions resolve against the thrust velocity.
    const lookY = Math.sin(pitch);
    const thrust = lookY < -0.2 ? SPRINT_SWIM_THRUST_DIVE : SPRINT_SWIM_THRUST_RISE;
    const fluidAbove = isWaterBlock(readBlock(world, floorPos(pos, 0.9)));
    if (lookY <= 0 || control.jump === true || fluidAbove) {
      vel.y += (lookY - vel.y) * thrust;
    }

    // Vanilla 1.13+ sprint-swim keeps the horizontal inertia at 0.9 while the
    // vertical drag stays at the classic 0.8. prismarine-physics exposes one
    // inertia for both axes, so raise it for this tick and rescale the
    // vertical result back to the vanilla drag below.
    const savedInertia = target.waterInertia;
    let result: unknown;
    target.waterInertia = Math.max(savedInertia, SPRINT_SWIM_HORIZONTAL_INERTIA);
    try {
      result = originalSimulatePlayer(rawEntity, rawWorld);
    } finally {
      target.waterInertia = savedInertia;
    }
    if (savedInertia < SPRINT_SWIM_HORIZONTAL_INERTIA &&
        entity.isInWater === true &&
        typeof vel.y === "number" &&
        Number.isFinite(vel.y)) {
      vel.y *= savedInertia / SPRINT_SWIM_HORIZONTAL_INERTIA;
    }
    return result;
  };
  installed.add(key);
  return true;
}
