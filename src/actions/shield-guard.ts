import {
  MinecraftActionInterruption, MinecraftActionRejection,
  type MinecraftActionExecution, type MinecraftActionOutcome,
} from "./execution.ts";
import { executeEquip } from "./primitives.ts";
import { finiteNumber, isRecord, readEquipmentSlot } from "./targets.ts";
import type { MinecraftShieldGuardActionRequest, MinecraftUseHand } from "./types.ts";

interface GuardFacts {
  readonly blocking: boolean;
  readonly hand?: MinecraftUseHand;
  readonly wasRaised?: boolean;
  readonly heldDurationMs?: number;
  readonly shieldWearBefore?: number;
  readonly shieldWearDelta?: number;
}

/** Owns one sustained item use and its bounded release on this connection. */
export function createShieldGuard(onReleaseError: (actionId: string, error: unknown) => void) {
  let guard: { hand: MinecraftUseHand; lower: () => GuardFacts; cancel: () => void; sync: () => void } | undefined;
  let blocking: boolean | null = false;

  async function execute(
    execution: MinecraftActionExecution, request: MinecraftShieldGuardActionRequest
  ): Promise<MinecraftActionOutcome> {
    const { state, hand = "off-hand", inventorySlot, maxDurationMs = 60_000 } = request;
    if ((state !== "raise" && state !== "lower") || (hand !== "main" && hand !== "off-hand") ||
        (inventorySlot !== undefined && (!Number.isInteger(inventorySlot) || inventorySlot < 0 || inventorySlot > 45)) ||
        !Number.isInteger(maxDurationMs) || maxDurationMs < 1_000 || maxDurationMs > 120_000) {
      throw new MinecraftActionRejection("invalid_input", "Invalid shield state, hand, inventory slot or duration ceiling");
    }
    const { bot } = execution;
    const deactivate = bot.deactivateItem?.bind(bot);
    if (!deactivate) {
      throw new MinecraftActionRejection("unsupported", "The transport cannot control sustained shield use");
    }
    const checkActive = () => {
      execution.checkContext();
      if (execution.signal.aborted) throw new MinecraftActionInterruption(execution.abortCause() ?? "aborted", "Shield guard interrupted");
    };
    const releaseItem = () => {
      blocking = null;
      execution.runCleanup(["block_dig"], deactivate);
      blocking = false;
    };
    checkActive();
    let facts: GuardFacts;
    let equipment: MinecraftActionOutcome | undefined;
    if (state === "lower") {
      execution.markStarted();
      facts = execution.runSdk(() => {
        if (guard) return guard.lower();
        releaseItem();
        return { blocking: false, wasRaised: false, heldDurationMs: 0 };
      });
    } else {
      const activate = bot.activateItem?.bind(bot);
      if (!activate) throw new MinecraftActionRejection("unsupported", "The transport cannot activate a shield");
      const equipped = () => hand === "off-hand" ? readEquipmentSlot(bot, "off-hand") : bot.heldItem;
      const shieldWear = () => {
        const stack = equipped();
        return isRecord(stack) && stack.name === "shield" ? finiteNumber(stack.durabilityUsed) : null;
      };
      const stack = equipped();
      const equippedSlot = hand === "off-hand" ? 45 : isRecord(stack) ? stack.slot : undefined;
      if (!isRecord(stack) || stack.name !== "shield" || (inventorySlot !== undefined && inventorySlot !== equippedSlot)) {
        const offHand = readEquipmentSlot(bot, "off-hand");
        const source = inventorySlot ?? (hand === "main" && isRecord(offHand) && offHand.name === "shield" ? 45 : undefined);
        equipment = await executeEquip(execution, {
          item: "shield", destination: hand === "main" ? "hand" : "off-hand", inventorySlot: source,
        });
        if (equipment.status !== "completed") return equipment;
      }
      checkActive();
      const shieldWearBefore = shieldWear();
      execution.markStarted();
      try {
        execution.runSdk(() => activate(hand === "off-hand"));
      } catch (error) {
        // Mineflayer starts using the item before it writes the activation packet.
        try { releaseItem(); }
        catch (cleanupError) { onReleaseError(execution.actionId, cleanupError); }
        throw error;
      }
      blocking = true;
      const startedAt = execution.now();
      const client = bot._client;
      const on = client?.on;
      const removeListener = client?.removeListener;
      const canListen = typeof on === "function" && typeof removeListener === "function";
      const clear = () => {
        if (canListen) {
          removeListener.call(client, "set_cooldown", onCooldown);
          removeListener.call(client, "entity_status", onEntityStatus);
        }
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", cancel);
        guard = undefined;
      };
      // Server evidence and readback can invalidate posture without an SDK write.
      const invalidate = () => {
        clear();
        blocking = false;
      };
      const onCooldown = (packet: unknown) => {
        if (!isRecord(packet) || typeof packet.cooldownTicks !== "number" || !(packet.cooldownTicks > 0)) return;
        const item = equipped();
        let shieldId = isRecord(item) && item.name === "shield" ? item.type : undefined;
        if (!Number.isInteger(shieldId)) {
          const registry = bot.registry;
          const itemsByName = isRecord(registry) ? registry.itemsByName : undefined;
          const shield = isRecord(itemsByName) ? itemsByName.shield : undefined;
          shieldId = isRecord(shield) ? shield.id : undefined;
        }
        if (Number.isInteger(shieldId) && packet.itemID === shieldId) invalidate();
      };
      const onEntityStatus = (packet: unknown) => {
        const entity = bot.entity;
        // Status 30 means the entity's shield was disabled in Java 1.20.1.
        if (isRecord(packet) && isRecord(entity) && typeof entity.id === "number" &&
            packet.entityId === entity.id && packet.entityStatus === 30) invalidate();
      };
      const lower = (): GuardFacts => {
        clear();
        releaseItem();
        const after = shieldWear();
        return { blocking: false, wasRaised: true, hand, heldDurationMs: Math.max(0, execution.now() - startedAt),
          ...(shieldWearBefore !== null && after !== null && { shieldWearDelta: after - shieldWearBefore }) };
      };
      const cancel = () => {
        try { lower(); }
        catch (error) { onReleaseError(execution.actionId, error); }
      };
      const timer = setTimeout(cancel, maxDurationMs);
      timer.unref();
      guard = {
        hand,
        lower,
        cancel,
        sync: () => {
          const current = equipped();
          if (bot.isAlive === false || !isRecord(current) || current.name !== "shield") {
            invalidate();
          }
        },
      };
      if (canListen) {
        on.call(client, "set_cooldown", onCooldown);
        on.call(client, "entity_status", onEntityStatus);
      }
      request.signal?.addEventListener("abort", cancel, { once: true });
      if (execution.signal.aborted) {
        cancel();
        checkActive();
      }
      facts = { blocking: true, hand, ...(shieldWearBefore !== null && { shieldWearBefore }) };
    }
    return {
      status: "completed", sdkOutcome: "returned", observedOutcome: "confirmed", stopReason: null,
      expectedEffects: [
        ...(equipment?.expectedEffects ?? []),
        { kind: "self.shield_guard", target: "self", expected: state === "raise" },
      ],
      observedEffects: [
        ...(equipment?.observedEffects ?? []),
        { kind: "self.shield_guard", target: "self", observed: facts, source: "control_state", observedAt: execution.now() },
      ],
      effectsKnown: true, attribution: "exact_target_effect",
      evidenceRefs: [...(equipment?.evidenceRefs ?? []), `control:${execution.actionId}:shield_guard`],
      diagnostics: equipment?.diagnostics,
      summary: state === "raise" ? `Shield raised in ${hand} for up to ${maxDurationMs} ms` :
        facts.wasRaised ? `Shield lowered after ${facts.heldDurationMs} ms` : "Shield was already lowered",
    };
  }

  return {
    execute,
    get blocking() {
      guard?.sync();
      return blocking;
    },
    get hand() {
      guard?.sync();
      return guard?.hand;
    },
    release: () => guard?.lower(),
    cancel: () => guard?.cancel(),
  };
}
