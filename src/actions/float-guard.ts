import { MinecraftActionInterruption, MinecraftActionRejection, type MinecraftActionExecution, type MinecraftActionOutcome } from "./execution.ts";
import { blockNameOf, isRecord, readBlock, selfPosition } from "./targets.ts";
import type { MinecraftFloatGuardActionRequest } from "./types.ts";

type ReleaseReason = "explicit" | "dry_ground" | "mounted" | "superseded" | "timeout" | "aborted";

/** Owns one bounded, sustained jump control on the current connection. */
export function createFloatGuard(onReleaseError: (actionId: string, error: unknown) => void) {
  let guard: { release: (reason: ReleaseReason) => number; cancel: () => void } | undefined;
  let floating: boolean | null = false;
  // An idle release can report why the previous hold ended.
  let releaseReason: ReleaseReason | undefined;

  async function execute(
    execution: MinecraftActionExecution, request: MinecraftFloatGuardActionRequest
  ): Promise<MinecraftActionOutcome> {
    const { state, maxDurationMs = 60_000 } = request;
    if ((state !== "hold" && state !== "release") ||
        !Number.isInteger(maxDurationMs) || maxDurationMs < 1_000 || maxDurationMs > 120_000) {
      throw new MinecraftActionRejection("invalid_input", "Invalid float state or duration ceiling");
    }
    const { bot } = execution;
    const setControl = bot.setControlState?.bind(bot);
    if (setControl === undefined) {
      throw new MinecraftActionRejection("unsupported", "The transport cannot control sustained jump");
    }
    const feetInWater = () => {
      const feet = selfPosition(bot);
      if (feet === null) return false;
      const read = readBlock(bot, { x: Math.floor(feet.x), y: Math.floor(feet.y), z: Math.floor(feet.z) });
      return read.status === "observed" && blockNameOf(read.block) === "water";
    };
    if (state === "hold" && !(isRecord(bot.entity) && bot.entity.isInWater === true) && !feetInWater()) {
      throw new MinecraftActionRejection("not_in_water", "Sustained float requires the body to be in water");
    }
    execution.checkContext();
    if (execution.signal.aborted) {
      throw new MinecraftActionInterruption(execution.abortCause() ?? "aborted", "Float guard interrupted");
    }

    const releaseJump = () => {
      floating = null;
      try {
        // Mineflayer's jump control is local and requires no cleanup packet.
        setControl("jump", false);
        floating = false;
      } catch (error) {
        onReleaseError(execution.actionId, error);
        throw error;
      }
    };

    execution.markStarted();
    const facts = execution.runSdk(() => {
      if (state === "release") {
        const heldDurationMs = guard?.release("explicit");
        if (heldDurationMs === undefined) releaseJump();
        return {
          floating: false,
          wasFloating: heldDurationMs !== undefined,
          heldDurationMs: heldDurationMs ?? 0,
          releaseReason: releaseReason ?? "explicit",
        };
      }
      try {
        setControl("jump", true);
      } catch (error) {
        try { releaseJump(); }
        catch { /* The release failure was recorded separately. */ }
        throw error;
      }

      const startedAt = execution.now();
      floating = true;
      releaseReason = undefined;
      const removeTick = bot.removeListener?.bind(bot);
      const listenForTicks = bot.on !== undefined && removeTick !== undefined;
      const release = (reason: ReleaseReason) => {
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", cancel);
        if (listenForTicks) removeTick("physicsTick", tick);
        guard = undefined;
        releaseReason = reason;
        releaseJump();
        return Math.max(0, execution.now() - startedAt);
      };
      const autoRelease = (reason: ReleaseReason) => {
        try { release(reason); }
        catch { /* The release failure was recorded separately. */ }
      };
      const cancel = () => autoRelease("aborted");
      const tick = () => {
        const entity = bot.entity;
        if (bot.vehicle != null) autoRelease("mounted");
        else if (isRecord(entity) && entity.onGround === true && entity.isInWater !== true && !feetInWater()) {
          autoRelease("dry_ground");
        }
      };
      const timer = setTimeout(() => autoRelease("timeout"), maxDurationMs);
      timer.unref();
      guard = { release, cancel };
      if (listenForTicks) bot.on?.("physicsTick", tick);
      request.signal?.addEventListener("abort", cancel, { once: true });
      if (execution.signal.aborted) {
        cancel();
        throw new MinecraftActionInterruption(execution.abortCause() ?? "aborted", "Float guard interrupted");
      }
      return { floating: true };
    });

    return {
      status: "completed", sdkOutcome: "returned", observedOutcome: "confirmed", stopReason: null,
      expectedEffects: [{ kind: "self.float_guard", target: "self", expected: state === "hold" }],
      observedEffects: [
        { kind: "self.float_guard", target: "self", observed: facts, source: "control_state", observedAt: execution.now() },
      ],
      effectsKnown: true, attribution: "exact_target_effect",
      evidenceRefs: [`control:${execution.actionId}:float_guard`],
      summary: state === "hold" ? `Sustained jump held for up to ${maxDurationMs} ms` :
        facts.wasFloating ? `Sustained jump released after ${facts.heldDurationMs} ms` : "Sustained jump was already released",
    };
  }

  return {
    execute,
    get floating() { return floating; },
    supersede: () => guard?.release("superseded"),
    cancel: () => guard?.cancel(),
  };
}
