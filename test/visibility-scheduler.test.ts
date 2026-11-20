/**
 * P3: the visibility scan scheduler, verified with a controlled clock.
 *
 * The scheduler owns thresholds, coalescing, the minimum start interval,
 * one pending request, idle rescans and cancellation. The scanner, spatial
 * writer and Host lifecycle are injected so each timing rule is exact.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_VISIBILITY_SCHEDULE,
  MinecraftVisibilityScheduler,
  resolveVisibilitySchedule,
  type MinecraftVisibilityScheduleConfig,
  type MinecraftVisibilitySchedulerTimers,
  type MinecraftVisibilityViewPose,
} from "../src/perception/visibility-scheduler.ts";

interface Task {
  readonly at: number;
  readonly sequence: number;
  readonly run: () => void;
}

class ManualTimers implements MinecraftVisibilitySchedulerTimers {
  now = 0;
  private sequence = 0;
  readonly tasks = new Map<number, Task>();

  setTimeout = (run: () => void, delayMs: number): unknown => {
    this.sequence += 1;
    const id = this.sequence;
    this.tasks.set(id, { at: this.now + delayMs, sequence: id, run });
    return id;
  };

  clearTimeout = (handle: unknown): void => {
    this.tasks.delete(handle as number);
  };

  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let nextId: number | null = null;
      let next: Task | null = null;
      for (const [id, task] of this.tasks) {
        if (task.at > target) continue;
        if (
          next === null ||
          task.at < next.at ||
          (task.at === next.at && task.sequence < next.sequence)
        ) {
          next = task;
          nextId = id;
        }
      }
      if (next === null || nextId === null) break;
      this.tasks.delete(nextId);
      this.now = Math.max(this.now, next.at);
      next.run();
    }
    this.now = target;
  }
}

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function pose(overrides: Partial<MinecraftVisibilityViewPose> = {}): MinecraftVisibilityViewPose {
  return {
    eye: overrides.eye ?? { x: 0, y: 0, z: 0 },
    yaw: overrides.yaw ?? 0,
    pitch: overrides.pitch ?? 0,
  };
}

interface HarnessOptions {
  readonly schedule?: Partial<MinecraftVisibilityScheduleConfig>;
  readonly holdScan?: boolean;
}

async function harness(options: HarnessOptions = {}) {
  const timers = new ManualTimers();
  let current: MinecraftVisibilityViewPose | null = pose();
  const starts: string[] = [];
  const signals: AbortSignal[] = [];
  const errors: unknown[] = [];
  let releaseScan: (() => void) | null = null;
  let held = false;

  const scheduler = new MinecraftVisibilityScheduler({
    config: resolveVisibilitySchedule(options.schedule),
    now: () => timers.now,
    timers,
    readPose: () => current,
    scan: async (trigger, signal) => {
      starts.push(trigger);
      signals.push(signal);
      if (options.holdScan === true && !held) {
        held = true;
        await new Promise<void>((resolve) => {
          releaseScan = resolve;
        });
      }
    },
    onError: (error) => {
      errors.push(error);
    },
  });

  return {
    timers,
    scheduler,
    starts,
    signals,
    errors,
    setPose(next: MinecraftVisibilityViewPose | null) {
      current = next;
    },
    release(): void {
      releaseScan?.();
      releaseScan = null;
    },
  };
}

test("the default schedule validates and exposes the recorded baseline", () => {
  assert.deepEqual(resolveVisibilitySchedule(), DEFAULT_VISIBILITY_SCHEDULE);
  for (const invalid of [
    { translationThreshold: 0 },
    { translationThreshold: Number.NaN },
    { angleThresholdDegrees: 0 },
    { angleThresholdDegrees: 181 },
    { coalesceWindowMs: -1 },
    { minScanIntervalMs: -1 },
    { idleRescanMs: 0 },
    { idleRescanMs: Number.POSITIVE_INFINITY },
    { minScanIntervalMs: "0" as unknown as number },
  ] satisfies Partial<MinecraftVisibilityScheduleConfig>[]) {
    assert.throws(() => resolveVisibilitySchedule(invalid), JSON.stringify(invalid));
  }
});

test("start performs one initial scan and is idempotent", async () => {
  const run = await harness();
  run.scheduler.start();
  run.scheduler.start();
  await flush();
  assert.deepEqual(run.starts, ["initial"]);
  const diagnostics = run.scheduler.readDiagnostics();
  assert.equal(diagnostics.starts, 1);
  assert.equal(diagnostics.lastTrigger, "initial");
  await run.scheduler.stop();
});

test("a pose change opens one coalesce window that is not extended by later signals", async () => {
  const run = await harness({
    schedule: { coalesceWindowMs: 120, minScanIntervalMs: 0, idleRescanMs: 10_000 },
  });
  run.scheduler.start();
  await flush();
  run.setPose(pose({ eye: { x: 2, y: 0, z: 0 } }));
  run.scheduler.notifyPose();
  run.timers.advance(60);
  run.scheduler.notifyPose();
  run.timers.advance(59);
  assert.deepEqual(run.starts, ["initial"]);
  run.timers.advance(1);
  await flush();
  assert.deepEqual(run.starts, ["initial", "pose"]);
  const diagnostics = run.scheduler.readDiagnostics();
  assert.equal(diagnostics.poseSignals, 2);
  assert.equal(diagnostics.coalesced, 1);
  await run.scheduler.stop();
});

test("a pose that returns within the threshold revokes the pending trigger", async () => {
  const run = await harness({
    schedule: { coalesceWindowMs: 100, minScanIntervalMs: 0, idleRescanMs: 10_000 },
  });
  run.scheduler.start();
  await flush();
  run.setPose(pose({ eye: { x: 2, y: 0, z: 0 } }));
  run.scheduler.notifyPose();
  run.setPose(pose({ eye: { x: 0.2, y: 0, z: 0 } }));
  run.timers.advance(100);
  await flush();
  assert.deepEqual(run.starts, ["initial"]);
  assert.equal(run.scheduler.readDiagnostics().revoked, 1);
  await run.scheduler.stop();
});

test("the angle threshold uses the shortest yaw difference", async () => {
  const run = await harness({
    schedule: {
      angleThresholdDegrees: 12,
      coalesceWindowMs: 0,
      minScanIntervalMs: 0,
      idleRescanMs: 10_000,
    },
  });
  run.setPose(pose({ yaw: (179 * Math.PI) / 180 }));
  run.scheduler.start();
  await flush();
  run.setPose(pose({ yaw: (-179 * Math.PI) / 180 }));
  run.scheduler.notifyPose();
  run.timers.advance(0);
  await flush();
  assert.deepEqual(run.starts, ["initial"]);
  run.setPose(pose({ yaw: (-160 * Math.PI) / 180 }));
  run.scheduler.notifyPose();
  run.timers.advance(0);
  await flush();
  assert.deepEqual(run.starts, ["initial", "pose"]);
  await run.scheduler.stop();
});

test("pose and idle triggers share the minimum start interval", async () => {
  const run = await harness({
    schedule: {
      coalesceWindowMs: 10,
      minScanIntervalMs: 400,
      idleRescanMs: 10_000,
    },
  });
  run.scheduler.start();
  await flush();
  assert.deepEqual(run.starts, ["initial"]);
  run.setPose(pose({ eye: { x: 2, y: 0, z: 0 } }));
  run.scheduler.notifyPose();
  run.timers.advance(10);
  await flush();
  assert.deepEqual(run.starts, ["initial"]);
  run.timers.advance(379);
  await flush();
  assert.deepEqual(run.starts, ["initial"]);
  run.timers.advance(1);
  await flush();
  assert.deepEqual(run.starts, ["initial"]);
  run.timers.advance(10);
  await flush();
  assert.deepEqual(run.starts, ["initial", "pose"]);
  await run.scheduler.stop();
});

test("a scan in flight keeps only one pending request and rechecks at completion", async () => {
  const run = await harness({
    holdScan: true,
    schedule: {
      coalesceWindowMs: 0,
      minScanIntervalMs: 10,
      idleRescanMs: 10_000,
    },
  });
  run.scheduler.start();
  await flush();
  assert.deepEqual(run.starts, ["initial"]);
  run.setPose(pose({ eye: { x: 2, y: 0, z: 0 } }));
  run.scheduler.notifyPose();
  run.timers.advance(0);
  await flush();
  run.setPose(pose({ eye: { x: 4, y: 0, z: 0 } }));
  run.scheduler.notifyPose();
  run.timers.advance(0);
  await flush();
  run.setPose(pose({ eye: { x: 6, y: 0, z: 0 } }));
  run.scheduler.notifyPose();
  await flush();
  assert.deepEqual(run.starts, ["initial"]);
  run.timers.advance(10);
  run.release();
  await flush();
  assert.deepEqual(run.starts, ["initial", "pose"]);
  await run.scheduler.stop();
});

test("an idle rescan runs when no pose change arrives", async () => {
  const run = await harness({
    schedule: { idleRescanMs: 50, minScanIntervalMs: 0, coalesceWindowMs: 10 },
  });
  run.scheduler.start();
  await flush();
  assert.deepEqual(run.starts, ["initial"]);
  run.timers.advance(50);
  await flush();
  assert.deepEqual(run.starts, ["initial", "idle"]);
  await run.scheduler.stop();
});

test("a null pose skips the attempt and stop clears all timers", async () => {
  const run = await harness();
  run.setPose(null);
  run.scheduler.start();
  await flush();
  run.scheduler.notifyPose();
  await flush();
  assert.deepEqual(run.starts, []);
  assert.equal(run.scheduler.readDiagnostics().skipped, 1);

  run.setPose(pose());
  run.scheduler.notifyPose();
  await flush();
  assert.deepEqual(run.starts, ["pose"]);

  const held = await harness({
    holdScan: true,
    schedule: { idleRescanMs: 10_000, minScanIntervalMs: 0, coalesceWindowMs: 0 },
  });
  held.scheduler.start();
  await flush();
  assert.deepEqual(held.starts, ["initial"]);
  const stopping = held.scheduler.stop();
  assert.equal(held.signals[0]?.aborted, true);
  held.release();
  await stopping;
  assert.equal(held.timers.tasks.size, 0);
  held.setPose(pose({ eye: { x: 9, y: 0, z: 0 } }));
  held.scheduler.notifyPose();
  held.timers.advance(10_000);
  await flush();
  assert.deepEqual(held.starts, ["initial"]);
});

test("a failed scan is counted and reported, with or without an error handler", async () => {
  const timers = new ManualTimers();
  const errors: unknown[] = [];
  const failing = new MinecraftVisibilityScheduler({
    config: resolveVisibilitySchedule({ minScanIntervalMs: 0 }),
    now: () => timers.now,
    timers,
    readPose: () => pose(),
    scan: async () => {
      throw new Error("scan failed");
    },
    onError: (error) => {
      errors.push(error);
    },
  });
  failing.start();
  await flush();
  assert.equal(failing.readDiagnostics().failed, 1);
  assert.equal(failing.readDiagnostics().completed, 0);
  assert.match(String(errors[0]), /scan failed/);
  await failing.stop();

  const silent = new MinecraftVisibilityScheduler({
    config: resolveVisibilitySchedule({ minScanIntervalMs: 0 }),
    now: () => timers.now,
    timers,
    readPose: () => pose(),
    scan: async () => {
      throw new Error("silent failure");
    },
  });
  silent.start();
  await flush();
  assert.equal(silent.readDiagnostics().failed, 1);
  await silent.stop();
});

test("an idle timer that fires during a scan is kept as the pending request", async () => {
  const timers = new ManualTimers();
  let current = pose();
  const control: { release?: () => void } = {};
  let poseHolds = 0;
  const starts: string[] = [];
  const scheduler = new MinecraftVisibilityScheduler({
    config: resolveVisibilitySchedule({
      idleRescanMs: 50,
      minScanIntervalMs: 0,
      coalesceWindowMs: 0,
    }),
    now: () => timers.now,
    timers,
    readPose: () => current,
    scan: async (trigger) => {
      starts.push(trigger);
      if (trigger === "pose" && poseHolds === 0) {
        poseHolds += 1;
        await new Promise<void>((resolve) => {
          control.release = resolve;
        });
      }
    },
  });
  scheduler.start();
  await flush();
  current = pose({ eye: { x: 2, y: 0, z: 0 } });
  scheduler.notifyPose();
  timers.advance(0);
  await flush();
  assert.deepEqual(starts, ["initial", "pose"]);
  timers.advance(50);
  control.release?.();
  await flush();
  assert.deepEqual(starts, ["initial", "pose", "idle"]);
  await scheduler.stop();
});
test("stop clears an open coalesce window and a pending interval timer", async () => {
  const coalescing = await harness({
    schedule: { coalesceWindowMs: 100, minScanIntervalMs: 400, idleRescanMs: 10_000 },
  });
  coalescing.scheduler.start();
  await flush();
  coalescing.setPose(pose({ eye: { x: 2, y: 0, z: 0 } }));
  coalescing.scheduler.notifyPose();
  assert.equal(coalescing.timers.tasks.size > 0, true);
  await coalescing.scheduler.stop();
  assert.equal(coalescing.timers.tasks.size, 0);

  const intervals = await harness({
    schedule: { coalesceWindowMs: 10, minScanIntervalMs: 400, idleRescanMs: 10_000 },
  });
  intervals.scheduler.start();
  await flush();
  intervals.setPose(pose({ eye: { x: 2, y: 0, z: 0 } }));
  intervals.scheduler.notifyPose();
  intervals.timers.advance(10);
  await flush();
  assert.equal(intervals.timers.tasks.size > 0, true);
  intervals.setPose(pose({ eye: { x: 4, y: 0, z: 0 } }));
  intervals.scheduler.notifyPose();
  intervals.timers.advance(10);
  await flush();
  await intervals.scheduler.stop();
  assert.equal(intervals.timers.tasks.size, 0);
});

test("stop without an active attempt and after completion leaves no timers", async () => {
  const idle = await harness();
  await idle.scheduler.stop();
  assert.equal(idle.scheduler.readDiagnostics().starts, 0);

  const completed = await harness();
  completed.scheduler.start();
  await flush();
  assert.equal(completed.scheduler.readDiagnostics().completed, 1);
  await completed.scheduler.stop();
  assert.equal(completed.timers.tasks.size, 0);
});

test("a pose that becomes null inside the coalesce window revokes the trigger", async () => {
  const run = await harness({
    schedule: { coalesceWindowMs: 50, minScanIntervalMs: 0, idleRescanMs: 10_000 },
  });
  run.scheduler.start();
  await flush();
  run.setPose(pose({ eye: { x: 3, y: 0, z: 0 } }));
  run.scheduler.notifyPose();
  run.setPose(null);
  run.timers.advance(50);
  await flush();
  assert.deepEqual(run.starts, ["initial"]);
  assert.equal(run.scheduler.readDiagnostics().revoked, 1);
  await run.scheduler.stop();
});

test("an idle timer keeps an existing pending pose request", async () => {
  const timers = new ManualTimers();
  let current = pose();
  const control: { release?: () => void } = {};
  let firstPose = true;
  const starts: string[] = [];
  const scheduler = new MinecraftVisibilityScheduler({
    config: resolveVisibilitySchedule({
      idleRescanMs: 50,
      minScanIntervalMs: 0,
      coalesceWindowMs: 0,
    }),
    now: () => timers.now,
    timers,
    readPose: () => current,
    scan: async (trigger) => {
      starts.push(trigger);
      if (trigger === "pose" && firstPose) {
        firstPose = false;
        await new Promise<void>((resolve) => {
          control.release = resolve;
        });
      }
    },
  });
  scheduler.start();
  await flush();
  current = pose({ eye: { x: 2, y: 0, z: 0 } });
  scheduler.notifyPose();
  timers.advance(0);
  await flush();
  assert.deepEqual(starts, ["initial", "pose"]);
  current = pose({ eye: { x: 4, y: 0, z: 0 } });
  scheduler.notifyPose();
  timers.advance(0);
  await flush();
  timers.advance(50);
  control.release?.();
  await flush();
  assert.deepEqual(starts, ["initial", "pose", "pose"]);
  await scheduler.stop();
});

test("a pending pose request is re-checked at start and revoked after reverting", async () => {
  const run = await harness({
    holdScan: true,
    schedule: {
      coalesceWindowMs: 0,
      minScanIntervalMs: 0,
      idleRescanMs: 10_000,
    },
  });
  run.scheduler.start();
  await flush();
  run.setPose(pose({ eye: { x: 2, y: 0, z: 0 } }));
  run.scheduler.notifyPose();
  run.timers.advance(0);
  await flush();
  run.setPose(pose());
  run.release();
  await flush();
  assert.deepEqual(run.starts, ["initial"]);
  assert.equal(run.scheduler.readDiagnostics().revoked, 1);
  await run.scheduler.stop();
});

test("static sync signals do nothing and small moves accumulate to the threshold", async () => {
  const run = await harness({
    schedule: {
      translationThreshold: 1,
      coalesceWindowMs: 10,
      minScanIntervalMs: 0,
      idleRescanMs: 10_000,
    },
  });
  run.scheduler.start();
  await flush();
  run.scheduler.notifyPose();
  run.timers.advance(10);
  await flush();
  assert.deepEqual(run.starts, ["initial"]);

  run.setPose(pose({ eye: { x: 0.4, y: 0, z: 0 } }));
  run.scheduler.notifyPose();
  run.setPose(pose({ eye: { x: 0.8, y: 0, z: 0 } }));
  run.scheduler.notifyPose();
  run.timers.advance(10);
  await flush();
  assert.deepEqual(run.starts, ["initial"]);

  run.setPose(pose({ eye: { x: 1.1, y: 0, z: 0 } }));
  run.scheduler.notifyPose();
  run.timers.advance(10);
  await flush();
  assert.deepEqual(run.starts, ["initial", "pose"]);
  await run.scheduler.stop();
});

test("a failed scan is followed by the idle rescan", async () => {
  const timers = new ManualTimers();
  const starts: string[] = [];
  let fail = true;
  const scheduler = new MinecraftVisibilityScheduler({
    config: resolveVisibilitySchedule({
      idleRescanMs: 50,
      minScanIntervalMs: 0,
      coalesceWindowMs: 0,
    }),
    now: () => timers.now,
    timers,
    readPose: () => pose(),
    scan: async (trigger) => {
      starts.push(trigger);
      if (fail) {
        fail = false;
        throw new Error("first scan failed");
      }
    },
  });
  scheduler.start();
  await flush();
  assert.deepEqual(starts, ["initial"]);
  assert.equal(scheduler.readDiagnostics().failed, 1);
  timers.advance(50);
  await flush();
  assert.deepEqual(starts, ["initial", "idle"]);
  await scheduler.stop();
});
