import { formatLeashHolderTarget } from "../perception/leash.ts";
import type { MinecraftActionExecution } from "./execution.ts";
import { entityNameOf, findEntity, isRecord } from "./targets.ts";

export type MinecraftObservedEntityLeashChange =
  | { readonly kind: "attached"; readonly holderEntityId: number; readonly leashedTo: string }
  | { readonly kind: "detached"; readonly holderEntityId: null };

export function observeEntityInteractionLeash(
  execution: MinecraftActionExecution,
  targetEntityId: number
): { readChange(): MinecraftObservedEntityLeashChange | null; dispose(): void } {
  const { bot, signal } = execution;
  const client = (bot as {
    readonly _client?: {
      on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
      removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    };
  })._client;
  const addListener = client?.on;
  const removeListener = client?.removeListener;
  if (typeof addListener !== "function" || typeof removeListener !== "function" || signal.aborted) {
    return { readChange: () => null, dispose() {} };
  }

  let change: MinecraftObservedEntityLeashChange | null = null;
  let active = true;
  const onAttachEntity = (packet: unknown) => {
    if (
      !active ||
      !isRecord(packet) ||
      !Number.isInteger(packet.entityId) ||
      packet.entityId !== targetEntityId
    ) return;
    const { vehicleId } = packet;
    if (vehicleId === -1) {
      change = { kind: "detached", holderEntityId: null };
    } else if (
      typeof vehicleId === "number" &&
      Number.isInteger(vehicleId) &&
      vehicleId > 0 &&
      vehicleId !== targetEntityId
    ) {
      const selfId = isRecord(bot.entity) ? bot.entity.id : null;
      const leashedTo = formatLeashHolderTarget(
        vehicleId,
        typeof selfId === "number" && Number.isInteger(selfId) ? selfId : null,
        (id) => ({ name: entityNameOf(findEntity(bot, id)) })
      );
      change = { kind: "attached", holderEntityId: vehicleId, leashedTo };
    }
  };
  const dispose = () => {
    if (!active) return;
    active = false;
    removeListener.call(client, "attach_entity", onAttachEntity);
    signal.removeEventListener("abort", dispose);
  };

  addListener.call(client, "attach_entity", onAttachEntity);
  signal.addEventListener("abort", dispose, { once: true });
  return { readChange: () => change, dispose };
}
