import assert from "node:assert/strict";
import test from "node:test";

import {
  createMinecraftGameClock,
  type MinecraftClockReading,
} from "../src/time/clock.ts";

function reading(
  overrides: Partial<MinecraftClockReading> = {}
): MinecraftClockReading {
  return {
    onlineState: "online",
    sourceEpoch: 1,
    dimension: "overworld",
    worldAgeTicks: 1_000,
    dayTime: 6_000,
    worldDay: 1,
    isDay: true,
    doDaylightCycle: true,
    ...overrides,
  };
}

test("wall time, world age and day time stay separate across a day-time wrap", () => {
  const clock = createMinecraftGameClock();
  const baseline = clock.sample(reading(), 1_000);
  assert.deepEqual(baseline, {
    sampledAt: 1_000,
    onlineState: "online",
    sourceEpoch: 1,
    dimension: "overworld",
    worldAgeTicks: 1_000,
    dayTime: 6_000,
    worldDay: 1,
    isDay: true,
    doDaylightCycle: true,
    continuity: "baseline",
    gapMs: null,
    tickDelta: null,
    observedTicksSinceBaseline: 0,
    serverPause: "unknown",
  });

  const next = clock.sample(
    reading({ worldAgeTicks: 1_020, dayTime: 0, worldDay: 2, isDay: true }),
    2_000
  );
  assert.equal(next.continuity, "continuous");
  assert.equal(next.gapMs, 1_000);
  assert.equal(next.tickDelta, 20);
  assert.equal(next.observedTicksSinceBaseline, 20);
  assert.equal(next.worldAgeTicks, 1_020);
  assert.equal(next.dayTime, 0);
  assert.equal(next.worldDay, 2);

  const duplicate = clock.sample(reading({ worldAgeTicks: 1_020, dayTime: 10 }), 3_000);
  assert.equal(duplicate.continuity, "continuous");
  assert.equal(duplicate.tickDelta, 0);
  assert.equal(duplicate.observedTicksSinceBaseline, 20);
  assert.equal(duplicate.dayTime, 10);
});

test("offline and unobserved time never count wall-clock duration as game time", () => {
  const clock = createMinecraftGameClock();
  clock.sample(reading(), 1_000);
  clock.sample(reading({ worldAgeTicks: 1_020 }), 2_000);

  const offline = clock.sample(
    reading({
      onlineState: "offline",
      worldAgeTicks: null,
      dayTime: null,
      worldDay: null,
      isDay: null,
      doDaylightCycle: null,
    }),
    10_000
  );
  assert.equal(offline.continuity, "unavailable");
  assert.equal(offline.worldAgeTicks, null);
  assert.equal(offline.dayTime, null);
  assert.equal(offline.observedTicksSinceBaseline, null);
  assert.equal(offline.sampledAt, 10_000);

  const reconnected = clock.sample(reading({ worldAgeTicks: 9_000 }), 60_000);
  assert.equal(reconnected.continuity, "baseline");
  assert.equal(reconnected.observedTicksSinceBaseline, 0);

  const starting = clock.sample(
    reading({ onlineState: "unknown", worldAgeTicks: null }),
    61_000
  );
  assert.equal(starting.continuity, "unavailable");
  assert.equal(starting.worldAgeTicks, null);
});

test("a missing age keeps the reading unavailable instead of guessing a tick", () => {
  const clock = createMinecraftGameClock();
  const noAge = clock.sample(reading({ worldAgeTicks: null }), 1_000);
  assert.equal(noAge.continuity, "unavailable");
  assert.equal(noAge.worldAgeTicks, null);
  assert.equal(noAge.dayTime, 6_000);
  assert.equal(noAge.observedTicksSinceBaseline, null);

  const recovered = clock.sample(reading({ worldAgeTicks: 1_100 }), 2_000);
  assert.equal(recovered.continuity, "baseline");
  assert.equal(recovered.observedTicksSinceBaseline, 0);
});

test("long gaps, wall-clock rollback, age rollback, epoch and dimension changes re-baseline", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly next: MinecraftClockReading;
    readonly at: number;
    readonly continuity: string;
  }> = [
    {
      name: "long gap",
      next: reading({ worldAgeTicks: 1_100 }),
      at: 6_001,
      continuity: "gap",
    },
    {
      name: "wall clock rollback",
      next: reading({ worldAgeTicks: 1_100 }),
      at: 500,
      continuity: "reset",
    },
    {
      name: "age rollback",
      next: reading({ worldAgeTicks: 900 }),
      at: 2_000,
      continuity: "rollback",
    },
    {
      name: "epoch change",
      next: reading({ sourceEpoch: 2, worldAgeTicks: 1_100 }),
      at: 2_000,
      continuity: "reset",
    },
    {
      name: "dimension change",
      next: reading({ dimension: "the_nether", worldAgeTicks: 1_100 }),
      at: 2_000,
      continuity: "reset",
    },
    {
      name: "implausible tick jump",
      next: reading({ worldAgeTicks: 6_000 }),
      at: 2_000,
      continuity: "jump",
    },
  ];

  for (const entry of cases) {
    const clock = createMinecraftGameClock();
    clock.sample(reading(), 1_000);
    const sample = clock.sample(entry.next, entry.at);
    assert.equal(sample.continuity, entry.continuity, entry.name);
    assert.equal(sample.observedTicksSinceBaseline, 0, entry.name);
    assert.equal(sample.tickDelta, null, entry.name);
    const continued = clock.sample(
      reading({
        ...entry.next,
        worldAgeTicks:
          typeof entry.next.worldAgeTicks === "number"
            ? entry.next.worldAgeTicks + 20
            : 20,
      }),
      entry.at + 1_000
    );
    assert.equal(continued.continuity, "continuous", entry.name);
    assert.equal(continued.tickDelta, 20, entry.name);
    assert.equal(continued.observedTicksSinceBaseline, 20, entry.name);
  }
});

test("invalid numeric and boolean readings stay unknown", () => {
  const clock = createMinecraftGameClock();
  for (const age of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
    const sample = clock.sample(reading({ worldAgeTicks: age }), 1_000);
    assert.equal(sample.worldAgeTicks, null);
    assert.equal(sample.continuity, "unavailable");
  }
  const invalid = clock.sample(
    reading({
      worldAgeTicks: 1_000,
      dayTime: 24_000,
      worldDay: -1,
      isDay: "yes" as unknown as boolean,
      doDaylightCycle: 1 as unknown as boolean,
    }),
    2_000
  );
  assert.equal(invalid.dayTime, null);
  assert.equal(invalid.worldDay, null);
  assert.equal(invalid.isDay, null);
  assert.equal(invalid.doDaylightCycle, null);
  assert.equal(invalid.continuity, "baseline");
});

test("explicit baseline reset and invalid sample times are handled deterministically", () => {
  const clock = createMinecraftGameClock();
  clock.sample(reading(), 1_000);
  clock.sample(reading({ worldAgeTicks: 1_020 }), 2_000);
  clock.reset();
  const afterReset = clock.sample(reading({ worldAgeTicks: 5_000 }), 3_000);
  assert.equal(afterReset.continuity, "baseline");
  assert.equal(afterReset.observedTicksSinceBaseline, 0);
  assert.equal(afterReset.gapMs, null);

  assert.throws(() => clock.sample(reading(), Number.NaN), TypeError);
});
