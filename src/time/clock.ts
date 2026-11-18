/**
 * Minecraft game-time facts.
 *
 * Wall-clock sample time, server world age, day-time phase and connection
 * state stay separate. Nothing here derives game ticks from wall-clock
 * durations, from a paused/offline interval, or from a day-time wrap. When the
 * server age is unavailable the reading is `unknown`; when the server may be
 * paused, the pause state stays `unknown` because no reliable signal exists.
 */

export type MinecraftClockOnlineState = "online" | "offline" | "unknown";

export type MinecraftClockContinuity =
  | "baseline"
  | "continuous"
  | "gap"
  | "reset"
  | "rollback"
  | "jump"
  | "unavailable";

export interface MinecraftClockReading {
  readonly onlineState: MinecraftClockOnlineState;
  readonly sourceEpoch: number;
  readonly dimension: string;
  /** Server world age in ticks (`bot.time.age`). */
  readonly worldAgeTicks: unknown;
  /** Day-time phase in ticks (`bot.time.timeOfDay`), 0..23999. */
  readonly dayTime: unknown;
  /** Server world day (`bot.time.day`). */
  readonly worldDay: unknown;
  readonly isDay: unknown;
  readonly doDaylightCycle: unknown;
}

export interface MinecraftGameClockSample {
  readonly sampledAt: number;
  readonly onlineState: MinecraftClockOnlineState;
  readonly sourceEpoch: number;
  readonly dimension: string;
  readonly worldAgeTicks: number | null;
  readonly dayTime: number | null;
  readonly worldDay: number | null;
  readonly isDay: boolean | null;
  readonly doDaylightCycle: boolean | null;
  /** Continuity of the observed server tick counter. */
  readonly continuity: MinecraftClockContinuity;
  /** Wall-clock time since the previous sample, when it progressed. */
  readonly gapMs: number | null;
  /** Observed world-age delta for a continuous sample; never wall time. */
  readonly tickDelta: number | null;
  /** Sum of continuous forward tick deltas since the current baseline. */
  readonly observedTicksSinceBaseline: number | null;
  /** No reliable pause signal exists; this is always `unknown`. */
  readonly serverPause: "unknown";
}

export interface MinecraftGameClock {
  sample(reading: MinecraftClockReading, sampledAt: number): MinecraftGameClockSample;
  /** Drops the continuity baseline and resets the observed-tick total. */
  reset(): void;
}

const MAX_CONTINUITY_GAP_MS = 5_000;
const MAX_CONTINUITY_TICKS = 1_200;
const GAME_DAY_TICKS = 24_000;

interface Baseline {
  readonly sampledAt: number;
  readonly worldAgeTicks: number;
  readonly sourceEpoch: number;
  readonly dimension: string;
}

function ticksOrNull(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
    ? value
    : null;
}

function dayTimeOrNull(value: unknown): number | null {
  const ticks = ticksOrNull(value);
  return ticks !== null && ticks < GAME_DAY_TICKS ? ticks : null;
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/**
 * Creates one per-owner sampler. The owner supplies the current reading; the
 * sampler owns only the continuity baseline and the observed-tick total.
 */
export function createMinecraftGameClock(): MinecraftGameClock {
  let baseline: Baseline | null = null;
  let observedTicks = 0;

  function reset(): void {
    baseline = null;
    observedTicks = 0;
  }

  function sample(
    reading: MinecraftClockReading,
    sampledAt: number
  ): MinecraftGameClockSample {
    if (typeof sampledAt !== "number" || !Number.isFinite(sampledAt)) {
      throw new TypeError("sampledAt must be a finite Unix millisecond value");
    }
    const worldAgeTicks = ticksOrNull(reading.worldAgeTicks);
    const dayTime = dayTimeOrNull(reading.dayTime);
    const worldDay = ticksOrNull(reading.worldDay);
    const isDay = booleanOrNull(reading.isDay);
    const doDaylightCycle = booleanOrNull(reading.doDaylightCycle);
    const common = {
      sampledAt,
      onlineState: reading.onlineState,
      sourceEpoch: reading.sourceEpoch,
      dimension: reading.dimension,
      dayTime,
      worldDay,
      isDay,
      doDaylightCycle,
      serverPause: "unknown" as const,
    };

    if (reading.onlineState !== "online" || worldAgeTicks === null) {
      reset();
      return {
        ...common,
        ...(reading.onlineState === "online" ? {} : { dayTime: null, worldDay: null, isDay: null, doDaylightCycle: null }),
        worldAgeTicks: null,
        continuity: "unavailable",
        gapMs: null,
        tickDelta: null,
        observedTicksSinceBaseline: null,
      };
    }

    const previous = baseline;
    const gapMs = previous === null ? null : sampledAt - previous.sampledAt;
    if (previous === null) {
      baseline = {
        sampledAt,
        worldAgeTicks,
        sourceEpoch: reading.sourceEpoch,
        dimension: reading.dimension,
      };
      observedTicks = 0;
      return {
        ...common,
        worldAgeTicks,
        continuity: "baseline",
        gapMs: null,
        tickDelta: null,
        observedTicksSinceBaseline: observedTicks,
      };
    }

    const resetToCurrent = (continuity: MinecraftClockContinuity) => {
      baseline = {
        sampledAt,
        worldAgeTicks,
        sourceEpoch: reading.sourceEpoch,
        dimension: reading.dimension,
      };
      observedTicks = 0;
      return {
        ...common,
        worldAgeTicks,
        continuity,
        gapMs: gapMs !== null && gapMs >= 0 ? gapMs : null,
        tickDelta: null,
        observedTicksSinceBaseline: observedTicks,
      };
    };

    if (gapMs === null || gapMs < 0) {
      return resetToCurrent("reset");
    }
    if (
      reading.sourceEpoch !== previous.sourceEpoch ||
      reading.dimension !== previous.dimension
    ) {
      return resetToCurrent("reset");
    }
    if (worldAgeTicks < previous.worldAgeTicks) {
      return resetToCurrent("rollback");
    }
    if (gapMs > MAX_CONTINUITY_GAP_MS) {
      return resetToCurrent("gap");
    }
    const tickDelta = worldAgeTicks - previous.worldAgeTicks;
    if (tickDelta > MAX_CONTINUITY_TICKS) {
      return resetToCurrent("jump");
    }
    observedTicks += tickDelta;
    baseline = {
      sampledAt,
      worldAgeTicks,
      sourceEpoch: reading.sourceEpoch,
      dimension: reading.dimension,
    };
    return {
      ...common,
      worldAgeTicks,
      continuity: "continuous",
      gapMs,
      tickDelta,
      observedTicksSinceBaseline: observedTicks,
    };
  }

  return { sample, reset };
}
