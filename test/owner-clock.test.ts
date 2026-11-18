import assert from "node:assert/strict";
import test from "node:test";

import { createAdapter, createTransport, start } from "./fixtures/fake-transport.ts";

test("the owner samples wall time, world age and day time independently", async () => {
  let now = 1_000;
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => now });

  const offline = adapter.sampleGameClock();
  assert.equal(offline.onlineState, "offline");
  assert.equal(offline.continuity, "unavailable");
  assert.equal(offline.worldAgeTicks, null);
  assert.equal(offline.sampledAt, 1_000);

  await start(adapter, transport);
  const bot = transport.bots[0];
  const time = {
    age: 1_000,
    timeOfDay: 6_000,
    day: 1,
    isDay: true,
    doDaylightCycle: true,
  };
  Object.assign(bot, { time });

  const baseline = adapter.sampleGameClock();
  assert.equal(baseline.continuity, "baseline");
  assert.equal(baseline.worldAgeTicks, 1_000);
  assert.equal(baseline.dayTime, 6_000);
  assert.equal(baseline.sourceEpoch, 1);
  assert.equal(baseline.dimension, "overworld");
  assert.equal(baseline.serverPause, "unknown");

  now = 2_000;
  Object.assign(time, { age: 1_020, timeOfDay: 0, day: 2 });
  const next = adapter.sampleGameClock();
  assert.equal(next.continuity, "continuous");
  assert.equal(next.gapMs, 1_000);
  assert.equal(next.tickDelta, 20);
  assert.equal(next.observedTicksSinceBaseline, 20);
  assert.equal(next.dayTime, 0);

  now = 8_000;
  Object.assign(time, { age: 1_040 });
  const gap = adapter.sampleGameClock();
  assert.equal(gap.continuity, "gap");
  assert.equal(gap.observedTicksSinceBaseline, 0);

  Object.assign(bot, { game: { dimension: "the_nether" } });
  bot.emit("game");
  now = 9_000;
  Object.assign(time, { age: 1_060 });
  const dimension = adapter.sampleGameClock();
  assert.equal(dimension.continuity, "reset");
  assert.equal(dimension.sourceEpoch, 2);
  assert.equal(dimension.dimension, "the_nether");

  const closing = adapter.shutdown();
  bot.emit("end");
  await closing;
  const ended = adapter.sampleGameClock();
  assert.equal(ended.onlineState, "offline");
  assert.equal(ended.worldAgeTicks, null);
  assert.equal(ended.sampledAt, 9_000);
});

test("an online owner without a server age keeps tick facts unavailable", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => 1_000 });
  await start(adapter, transport);
  const bot = transport.bots[0];
  Object.assign(bot, { time: { age: null, timeOfDay: 12_000 } });

  const sample = adapter.sampleGameClock();
  assert.equal(sample.continuity, "unavailable");
  assert.equal(sample.worldAgeTicks, null);
  assert.equal(sample.dayTime, 12_000);
  assert.equal(sample.observedTicksSinceBaseline, null);

  const closing = adapter.shutdown();
  bot.emit("end");
  await closing;
});
