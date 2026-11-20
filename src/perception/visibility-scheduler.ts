/**
 * Host-side scheduling for the visibility scanner.
 *
 * Scheduling is deliberately separate from scanning: a pose signal only marks
 * a possible change, a coalesce window limits the trigger rate, and one scan
 * plus one spatial ingest runs at a time. A single pending request is retried
 * against the latest pose after the in-flight attempt ends. The scheduler
 * never reads the world itself.
 */

export interface MinecraftVisibilityScheduleConfig {
  /** Eye displacement that counts as a change, in blocks. */
  readonly translationThreshold: number;
  /** Angle between the two view directions that counts as a change. */
  readonly angleThresholdDegrees: number;
  /** Window that merges the first threshold crossing; later signals do not extend it. */
  readonly coalesceWindowMs: number;
  /** Minimum time between two actual scan starts, shared with idle rescans. */
  readonly minScanIntervalMs: number;
  /** Delay after the last scan start before a low-frequency rescan. */
  readonly idleRescanMs: number;
}

export const DEFAULT_VISIBILITY_SCHEDULE: MinecraftVisibilityScheduleConfig =
  Object.freeze({
    translationThreshold: 1,
    angleThresholdDegrees: 12,
    coalesceWindowMs: 120,
    minScanIntervalMs: 400,
    idleRescanMs: 2_000,
  });

export interface MinecraftVisibilityViewPose {
  readonly eye: { readonly x: number; readonly y: number; readonly z: number };
  readonly yaw: number;
  readonly pitch: number;
}

export type MinecraftVisibilityScanTrigger = "initial" | "pose" | "idle";

export interface MinecraftVisibilitySchedulerTimers {
  setTimeout(run: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface MinecraftVisibilitySchedulerDiagnostics {
  readonly started: boolean;
  readonly starts: number;
  readonly completed: number;
  readonly failed: number;
  readonly poseSignals: number;
  readonly poseTriggers: number;
  readonly coalesced: number;
  readonly coalesceWindows: number;
  readonly revoked: number;
  readonly idleTriggers: number;
  readonly skipped: number;
  readonly lastTrigger: MinecraftVisibilityScanTrigger | null;
}

export interface MinecraftVisibilitySchedulerInput {
  readonly config: MinecraftVisibilityScheduleConfig;
  readonly now: () => number;
  readonly timers: MinecraftVisibilitySchedulerTimers;
  readonly readPose: () => MinecraftVisibilityViewPose | null;
  readonly scan: (
    trigger: MinecraftVisibilityScanTrigger,
    signal: AbortSignal
  ) => Promise<void>;
  readonly onError?: (error: unknown) => void;
}

function finite(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`visibility.${field} must be a finite number`);
  }
  return value;
}

function requireRange(
  value: unknown,
  field: string,
  min: number,
  max: number,
  allowMin: boolean
): number {
  const resolved = finite(value, field);
  if ((allowMin ? resolved < min : resolved <= min) || resolved > max) {
    throw new TypeError(
      `visibility.${field} must be ${allowMin ? ">=" : ">"} ${min} and <= ${max}`
    );
  }
  return resolved;
}

export function resolveVisibilitySchedule(
  overrides: Partial<MinecraftVisibilityScheduleConfig> = {}
): MinecraftVisibilityScheduleConfig {
  const value = { ...DEFAULT_VISIBILITY_SCHEDULE, ...overrides };
  return Object.freeze({
    translationThreshold: requireRange(
      value.translationThreshold,
      "translationThreshold",
      0,
      64,
      false
    ),
    angleThresholdDegrees: requireRange(
      value.angleThresholdDegrees,
      "angleThresholdDegrees",
      0,
      180,
      false
    ),
    coalesceWindowMs: requireRange(
      value.coalesceWindowMs,
      "coalesceWindowMs",
      0,
      60_000,
      true
    ),
    minScanIntervalMs: requireRange(
      value.minScanIntervalMs,
      "minScanIntervalMs",
      0,
      60_000,
      true
    ),
    idleRescanMs: requireRange(
      value.idleRescanMs,
      "idleRescanMs",
      0,
      600_000,
      false
    ),
  });
}

function viewDirection(pose: MinecraftVisibilityViewPose) {
  const cosPitch = Math.cos(pose.pitch);
  return {
    x: -Math.sin(pose.yaw) * cosPitch,
    y: Math.sin(pose.pitch),
    z: -Math.cos(pose.yaw) * cosPitch,
  };
}

function poseChanged(
  current: MinecraftVisibilityViewPose,
  baseline: MinecraftVisibilityViewPose,
  config: MinecraftVisibilityScheduleConfig
): boolean {
  const distance = Math.hypot(
    current.eye.x - baseline.eye.x,
    current.eye.y - baseline.eye.y,
    current.eye.z - baseline.eye.z
  );
  if (distance >= config.translationThreshold) return true;
  const left = viewDirection(current);
  const right = viewDirection(baseline);
  const dot = Math.max(-1, Math.min(1, left.x * right.x + left.y * right.y + left.z * right.z));
  return (Math.acos(dot) * 180) / Math.PI >= config.angleThresholdDegrees;
}

/**
 * One owner-scoped scheduler. `start()` is idempotent; `stop()` cancels the
 * active attempt and all timers and waits for the attempt to settle.
 */
export class MinecraftVisibilityScheduler {
  private readonly input: MinecraftVisibilitySchedulerInput;
  private started = false;
  private baseline: MinecraftVisibilityViewPose | null = null;
  private running: Promise<void> | null = null;
  private controller: AbortController | null = null;
  private pending: MinecraftVisibilityScanTrigger | null = null;
  private lastStartAt: number | null = null;
  private coalesceHandle: unknown = null;
  private intervalHandle: unknown = null;
  private idleHandle: unknown = null;
  private lastTrigger: MinecraftVisibilityScanTrigger | null = null;
  private starts = 0;
  private completed = 0;
  private failed = 0;
  private poseSignals = 0;
  private poseTriggers = 0;
  private coalesced = 0;
  private coalesceWindows = 0;
  private revoked = 0;
  private idleTriggers = 0;
  private skipped = 0;

  constructor(input: MinecraftVisibilitySchedulerInput) {
    this.input = input;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    // A restarted sampler starts a new interval window.
    this.lastStartAt = null;
    this.baseline = this.input.readPose();
    this.request("initial");
  }

  notifyPose(): void {
    if (!this.started) return;
    this.poseSignals += 1;
    const current = this.input.readPose();
    if (current === null) return;
    if (this.baseline === null) {
      this.request("pose");
      return;
    }
    if (!poseChanged(current, this.baseline, this.input.config)) return;
    if (this.coalesceHandle !== null) {
      this.coalesced += 1;
      return;
    }
    this.coalesceWindows += 1;
    this.coalesceHandle = this.input.timers.setTimeout(() => {
      this.coalesceHandle = null;
      this.flushPose();
    }, this.input.config.coalesceWindowMs);
  }

  async stop(): Promise<void> {
    this.started = false;
    this.pending = null;
    this.clearTimers();
    this.controller?.abort();
    const active = this.running;
    if (active !== null) {
      await active;
    }
  }

  readDiagnostics(): MinecraftVisibilitySchedulerDiagnostics {
    return Object.freeze({
      started: this.started,
      starts: this.starts,
      completed: this.completed,
      failed: this.failed,
      poseSignals: this.poseSignals,
      poseTriggers: this.poseTriggers,
      coalesced: this.coalesced,
      coalesceWindows: this.coalesceWindows,
      revoked: this.revoked,
      idleTriggers: this.idleTriggers,
      skipped: this.skipped,
      lastTrigger: this.lastTrigger,
    });
  }

  private flushPose(): void {
    const current = this.input.readPose();
    if (
      current === null ||
      this.baseline === null ||
      !poseChanged(current, this.baseline, this.input.config)
    ) {
      this.revoked += 1;
      return;
    }
    this.poseTriggers += 1;
    this.request("pose");
  }

  private request(trigger: MinecraftVisibilityScanTrigger): void {
    if (this.running !== null) {
      this.pending = trigger;
      return;
    }
    const interval = this.input.config.minScanIntervalMs;
    if (this.lastStartAt !== null) {
      const elapsed = this.input.now() - this.lastStartAt;
      if (elapsed < interval) {
        this.pending = trigger;
        this.scheduleInterval(interval - elapsed);
        return;
      }
    }
    this.begin(trigger);
  }

  private begin(trigger: MinecraftVisibilityScanTrigger): void {
    const current = this.input.readPose();
    if (current === null) {
      this.skipped += 1;
      this.scheduleIdleAt(this.input.config.idleRescanMs);
      return;
    }
    if (
      trigger === "pose" &&
      this.baseline !== null &&
      !poseChanged(current, this.baseline, this.input.config)
    ) {
      // The pose returned within the thresholds while this request waited in
      // the interval queue or behind an in-flight scan.
      this.revoked += 1;
      const due =
        this.lastStartAt === null
          ? this.input.config.idleRescanMs
          : this.lastStartAt + this.input.config.idleRescanMs - this.input.now();
      this.scheduleIdleAt(Math.max(0, due));
      return;
    }
    this.baseline = current;
    this.lastStartAt = this.input.now();
    this.scheduleIdleAt(this.input.config.idleRescanMs);
    this.lastTrigger = trigger;
    this.starts += 1;
    if (trigger === "idle") this.idleTriggers += 1;
    const controller = new AbortController();
    this.controller = controller;
    const attempt = this.input
      .scan(trigger, controller.signal)
      .then(() => {
        this.completed += 1;
      })
      .catch((error: unknown) => {
        this.failed += 1;
        this.input.onError?.(error);
      })
      .finally(() => {
        this.running = null;
        this.controller = null;
        if (!this.started) return;
        if (this.pending !== null) {
          const next = this.pending;
          this.pending = null;
          this.request(next);
        }
      });
    this.running = attempt;
  }

  private scheduleIdleAt(delayMs: number): void {
    if (!this.started) return;
    if (this.idleHandle !== null) {
      this.input.timers.clearTimeout(this.idleHandle);
      this.idleHandle = null;
    }
    this.idleHandle = this.input.timers.setTimeout(() => {
      this.idleHandle = null;
      if (this.running !== null) {
        this.pending = this.pending ?? "idle";
        return;
      }
      this.request("idle");
    }, delayMs);
  }

  private scheduleInterval(delayMs: number): void {
    if (this.intervalHandle !== null) return;
    this.intervalHandle = this.input.timers.setTimeout(() => {
      this.intervalHandle = null;
      if (this.pending === null) return;
      const next = this.pending;
      this.pending = null;
      this.request(next);
    }, delayMs);
  }

  private clearTimers(): void {
    if (this.coalesceHandle !== null) {
      this.input.timers.clearTimeout(this.coalesceHandle);
      this.coalesceHandle = null;
    }
    if (this.intervalHandle !== null) {
      this.input.timers.clearTimeout(this.intervalHandle);
      this.intervalHandle = null;
    }
    if (this.idleHandle !== null) {
      this.input.timers.clearTimeout(this.idleHandle);
      this.idleHandle = null;
    }
  }
}
