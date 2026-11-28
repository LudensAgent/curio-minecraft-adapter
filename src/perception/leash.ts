export interface MinecraftLeashTracker {
  handleAttachEntityPacket(packet: unknown): boolean;
  handleEntityGone(entityId: unknown): boolean;
  clear(): void;
  holderOf(entityId: number): number | null;
  entitiesHeldBy(holderEntityId: number): readonly number[];
  snapshot(): ReadonlyMap<number, number>;
}

function isPositiveEntityId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function createMinecraftLeashTracker(): MinecraftLeashTracker {
  const holders = new Map<number, number>();
  return {
    handleAttachEntityPacket(packet) {
      if (typeof packet !== "object" || packet === null || Array.isArray(packet)) return false;
      const { entityId, vehicleId } = packet as Record<string, unknown>;
      if (!isPositiveEntityId(entityId)) return false;
      if (vehicleId === -1) return holders.delete(entityId);
      if (!isPositiveEntityId(vehicleId) || vehicleId === entityId) return false;
      if (holders.get(entityId) === vehicleId) return false;
      holders.set(entityId, vehicleId);
      return true;
    },
    handleEntityGone(entityId) {
      if (!isPositiveEntityId(entityId)) return false;
      let changed = holders.delete(entityId);
      for (const [mob, holder] of holders) {
        if (holder === entityId) {
          holders.delete(mob);
          changed = true;
        }
      }
      return changed;
    },
    clear() {
      holders.clear();
    },
    holderOf(entityId) {
      return holders.get(entityId) ?? null;
    },
    entitiesHeldBy(holderEntityId) {
      return [...holders]
        .flatMap(([entityId, holder]) => holder === holderEntityId ? [entityId] : [])
        .sort((left, right) => left - right);
    },
    snapshot() {
      return new Map(holders);
    },
  };
}

export function formatLeashHolderTarget(
  holderEntityId: number,
  selfEntityId: number | null,
  resolveEntity?: (entityId: number) => {
    readonly name?: string | null;
    readonly type?: string | null;
  } | null
): string {
  if (selfEntityId !== null && holderEntityId === selfEntityId) return "self";
  const name = resolveEntity?.(holderEntityId)?.name;
  if (name === "leash_knot" || name === "leash_hitch") return "fence";
  return `entity#${holderEntityId}`;
}
