/**
 * P2: short-lived protocol sound clues.
 *
 * The buffer receives normalized signals and the receipt-time eye; dedupe,
 * direction sectors, distance bands, expiry and capacity are exact.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  compassLabelFromBearing,
  DEFAULT_SOUND_BUFFER_CONFIG,
  MinecraftSoundBuffer,
  resolveSoundBufferConfig,
  soundCategoryOf,
  soundDistanceBand,
  type MinecraftSoundBufferConfig,
  type MinecraftSoundSignal,
} from "../src/perception/sound.ts";

const EYE = { x: 0, y: 64, z: 0 } as const;

function named(
  name: string,
  position: { x: number; y: number; z: number } | null,
  receivedAt: number
): MinecraftSoundSignal {
  return {
    kind: "named_sound",
    name,
    position,
    volume: 1,
    pitch: 1,
    receivedAt,
  };
}

function world(
  event: "ghast_warns" | "ghast_shoots",
  position: { x: number; y: number; z: number } | null,
  receivedAt: number
): MinecraftSoundSignal {
  return { kind: "world_event", event, position, receivedAt };
}

function buffer(
  overrides: Partial<MinecraftSoundBufferConfig> = {},
  now = 1_000
) {
  let clock = now;
  const instance = new MinecraftSoundBuffer({
    config: resolveSoundBufferConfig(overrides),
    now: () => clock,
  });
  return {
    instance,
    setNow(value: number) {
      clock = value;
    },
  };
}

test("sound defaults validate and distance bands are explicit", () => {
  assert.deepEqual(resolveSoundBufferConfig(), DEFAULT_SOUND_BUFFER_CONFIG);
  for (const bad of [
    { capacity: 0 },
    { capacity: 1.5 },
    { validForMs: 0 },
    { dedupeWindowMs: -1 },
    { dedupeWindowMs: 5001 },
    { capacity: "16" as unknown as number },
  ] satisfies Partial<MinecraftSoundBufferConfig>[]) {
    assert.throws(() => resolveSoundBufferConfig(bad), JSON.stringify(bad));
  }
  assert.equal(soundDistanceBand(null), "unknown");
  assert.equal(soundDistanceBand(0), "0-16");
  assert.equal(soundDistanceBand(15.99), "0-16");
  assert.equal(soundDistanceBand(16), "16-32");
  assert.equal(soundDistanceBand(47.9), "32-48");
  assert.equal(soundDistanceBand(50), "48-64");
  assert.equal(soundDistanceBand(64), "64-80");
  assert.equal(soundDistanceBand(80), "64-80");
  assert.equal(soundDistanceBand(80.1), ">80");
});

test("compass labels and the locked sound-prefix categories are explicit", () => {
  assert.equal(compassLabelFromBearing(0), "N");
  assert.equal(compassLabelFromBearing(-Math.PI / 4), "NE");
  assert.equal(compassLabelFromBearing(-Math.PI / 2), "E");
  assert.equal(compassLabelFromBearing(Math.PI), "S");
  assert.equal(compassLabelFromBearing(null), null);
  assert.equal(compassLabelFromBearing(Number.NaN), null);

  for (const [name, category] of [
    ["minecraft:ambient.cave", "ambient"],
    ["minecraft:block.note_block.harp", "block"],
    ["minecraft:enchant.anvil.use", "enchant"],
    ["minecraft:entity.ghast.scream", "entity"],
    ["minecraft:event.raid.horn", "event"],
    ["minecraft:intentionally_empty", "intentionally_empty"],
    ["minecraft:item.trident.throw", "item"],
    ["minecraft:music.game", "music"],
    ["minecraft:music_disc.cat", "music_disc"],
    ["minecraft:particle.soul_escape", "particle"],
    ["minecraft:ui.button.click", "ui"],
    ["minecraft:weather.rain", "weather"],
    ["minecraft:unknown.prefix", "unknown"],
  ] as const) {
    assert.equal(
      soundCategoryOf({
        kind: "named_sound",
        name,
        position: null,
        volume: null,
        pitch: null,
        receivedAt: 1,
      }),
      category,
      name
    );
  }
  assert.equal(
    soundCategoryOf({
      kind: "world_event",
      event: "ghast_warns",
      position: null,
      receivedAt: 1,
    }),
    "world_event"
  );
});

test("a named sound keeps its label, distance band and compass sector", () => {
  const run = buffer();
  const clue = run.instance.push(
    named("minecraft:entity.ghast.scream", { x: 15, y: 64, z: -15 }, 1_000),
    EYE
  );
  assert.equal(clue.label, "minecraft:entity.ghast.scream");
  assert.equal(clue.kind, "named_sound");
  assert.equal(clue.source, "protocol_named_sound");
  assert.equal(clue.category, "entity");
  assert.equal(clue.mappingVersion, "minecraft-1.20.1.named/v1");
  assert.equal(clue.scope, null);
  assert.equal(clue.distanceBand, "16-32");
  assert.ok(Math.abs((clue.distance ?? 0) - Math.hypot(15, 15)) < 1e-9);
  assert.equal(clue.sectorLabel, "NE");
  assert.equal(clue.sector, 1);
  assert.ok(Math.abs((clue.bearingRadians ?? 0) + Math.PI / 4) < 1e-9);
  assert.equal(clue.count, 1);
});

test("duplicates in the same sector merge inside the dedupe window only", () => {
  const run = buffer();
  run.instance.push(named("minecraft:entity.cow.ambient", { x: 10, y: 64, z: -10 }, 1_000), EYE);
  const merged = run.instance.push(
    named("minecraft:entity.cow.ambient", { x: 11, y: 64, z: -11 }, 1_100),
    EYE
  );
  assert.equal(merged.count, 2);
  assert.equal(merged.receivedAt, 1_100);
  const later = run.instance.push(
    named("minecraft:entity.cow.ambient", { x: 12, y: 64, z: -12 }, 2_000),
    EYE
  );
  assert.equal(later.count, 1);
  assert.equal(run.instance.read().length, 1);
  assert.equal(run.instance.readDiagnostics().merged, 1);
});

test("a different direction sector is a separate clue", () => {
  const run = buffer({ capacity: 8 });
  run.instance.push(named("minecraft:entity.cow.ambient", { x: 10, y: 64, z: -10 }, 1_000), EYE);
  run.instance.push(named("minecraft:entity.cow.ambient", { x: -10, y: 64, z: -10 }, 1_050), EYE);
  const clues = run.instance.read();
  assert.equal(clues.length, 2);
  assert.deepEqual(
    clues.map((clue) => clue.sectorLabel).sort(),
    ["NE", "NW"]
  );
});

test("ghast charge and shot stay distinct; unknown positions stay unknown", () => {
  const run = buffer({ capacity: 8 });
  run.instance.push(world("ghast_warns", { x: 40, y: 64, z: 0 }, 1_000), EYE);
  run.instance.push(world("ghast_shoots", { x: 40, y: 64, z: 0 }, 1_010), EYE);
  const unknown = run.instance.push(named("minecraft:block.note_block.harp", null, 1_020), null);
  const clues = run.instance.read();
  assert.deepEqual(
    clues.map((clue) => [clue.label, clue.count, clue.distanceBand]).sort(),
    [
      ["ghast_shoots", "1", "32-48"],
      ["ghast_warns", "1", "32-48"],
      ["minecraft:block.note_block.harp", "1", "unknown"],
    ].map(([label, count, band]) => [label, Number(count), band])
  );
  assert.equal(unknown.distance, null);
  assert.equal(unknown.bearingRadians, null);
  assert.equal(unknown.sector, null);
  assert.equal(unknown.source, "protocol_named_sound");
  assert.equal(unknown.category, "block");
  assert.equal(clues.find((clue) => clue.label === "ghast_warns")?.category, "world_event");
});

test("entries expire, capacity drops the oldest and clear resets", () => {
  const run = buffer({ capacity: 2, validForMs: 3_000 }, 1_000);
  run.instance.push(named("a", { x: 1, y: 64, z: -1 }, 1_000), EYE);
  run.instance.push(named("b", { x: 1, y: 64, z: 1 }, 1_001), EYE);
  run.instance.push(named("c", { x: -1, y: 64, z: 1 }, 1_002), EYE);
  assert.equal(run.instance.read().length, 2);
  assert.equal(run.instance.readDiagnostics().dropped, 1);
  assert.deepEqual(
    run.instance.read().map((clue) => clue.label),
    ["c", "b"]
  );

  run.setNow(5_000);
  assert.equal(run.instance.read().length, 0);
  assert.equal(run.instance.readDiagnostics().expired, 2);

  run.instance.push(named("a", { x: 1, y: 64, z: -1 }, 5_000), EYE);
  run.instance.clear();
  assert.equal(run.instance.read().length, 0);
  assert.equal(run.instance.readDiagnostics().cleared, 1);
});

test("a caller scope is retained with the clue", () => {
  const run = buffer();
  const clue = run.instance.push(
    named("minecraft:entity.cow.ambient", { x: 1, y: 64, z: -1 }, 1_000),
    EYE,
    "world:overworld"
  );
  assert.equal(clue.scope, "world:overworld");
});

test("a sound at the eye position keeps its time but not a direction", () => {
  const run = buffer();
  const clue = run.instance.push(named("minecraft:test", { x: 0, y: 64, z: 0 }, 1_000), EYE);
  assert.equal(clue.distance, null);
  assert.equal(clue.bearingRadians, null);
  assert.equal(clue.sector, null);
  assert.equal(clue.distanceBand, "unknown");
  assert.equal(clue.receivedAt, 1_000);
});

test("a malformed position stays unknown and a bad receipt time is rejected", () => {
  const run = buffer();
  const clue = run.instance.push(
    named("minecraft:test", { x: Number.NaN, y: 64, z: 0 }, 1_000),
    EYE
  );
  assert.equal(clue.position, null);
  assert.equal(clue.distanceBand, "unknown");
  assert.throws(() =>
    run.instance.push(named("minecraft:test", null, Number.NaN), EYE)
  );
});

test("duplicate world events merge in the same sector and bad positions keep one key", () => {
  const run = buffer({ capacity: 8 });
  run.instance.push(world("ghast_warns", { x: 40, y: 64, z: 0 }, 1_000), EYE);
  const merged = run.instance.push(
    world("ghast_warns", { x: 41, y: 64, z: 0 }, 1_050),
    EYE
  );
  assert.equal(merged.count, 2);
  assert.equal(merged.category, "world_event");

  const bad = named("minecraft:test", { x: Number.NaN, y: 64, z: 0 }, 2_000);
  const first = run.instance.push(bad, EYE);
  const second = run.instance.push(
    named("minecraft:test", { x: Number.NaN, y: 64, z: 0 }, 2_050),
    EYE
  );
  assert.equal(first.count, 1);
  assert.equal(second.count, 2);
});

test("verticalDelta records signed vertical offset from eye and stays null when unknown", () => {
  const run = buffer({ capacity: 8 });
  const cases = [
    { name: "below eye", pos: { x: 3, y: 58, z: 0 }, eye: EYE, expected: -6 },
    { name: "above eye", pos: { x: 0, y: 69, z: -2 }, eye: EYE, expected: 5 },
    { name: "same height", pos: { x: 4, y: 64, z: 0 }, eye: EYE, expected: 0 },
    { name: "unknown pos", pos: null, eye: EYE, expected: null },
    { name: "at eye", pos: { x: 0, y: 64, z: 0 }, eye: EYE, expected: null },
  ] as const;
  for (let i = 0; i < cases.length; i += 1) {
    const entry = cases[i]!;
    const clue = run.instance.push(
      named(`minecraft:test.${i}`, entry.pos ? { ...entry.pos } : null, 1_000 + i),
      entry.eye
    );
    assert.equal(clue.verticalDelta, entry.expected, entry.name);
  }
});
