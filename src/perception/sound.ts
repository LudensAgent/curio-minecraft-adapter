/**
 * Short-lived protocol sound clues.
 *
 * The owner reduces Mineflayer sound events and the two verified 1.20.1
 * ghast world events to a small signal. This buffer keeps only the current
 * session's clues: duplicates in the same scope and compass sector merge for a
 * short window, entries expire, and the capacity is bounded. A clue means the
 * connection received the signal; it does not claim the client's audio
 * experience or the exact source entity.
 */

export type MinecraftSoundWorldEvent = "ghast_warns" | "ghast_shoots";

export const MINECRAFT_SOUND_MAPPING_VERSION = "minecraft-1.20.1.named/v1";

export type MinecraftSoundCategory =
  | "ambient"
  | "block"
  | "enchant"
  | "entity"
  | "event"
  | "intentionally_empty"
  | "item"
  | "music"
  | "music_disc"
  | "particle"
  | "ui"
  | "weather"
  | "world_event"
  | "unknown";

const SOUND_CATEGORIES: ReadonlySet<string> = new Set([
  "ambient",
  "block",
  "enchant",
  "entity",
  "event",
  "intentionally_empty",
  "item",
  "music",
  "music_disc",
  "particle",
  "ui",
  "weather",
]);

/**
 * Prefix mapping for the locked 1.20.1 sound registry. The registry has these
 * twelve prefixes; a name outside them is reported as unknown rather than
 * guessed.
 */
export function soundCategoryOf(
  signal: MinecraftSoundSignal
): MinecraftSoundCategory {
  if (signal.kind === "world_event") return "world_event";
  const name = signal.name.startsWith("minecraft:")
    ? signal.name.slice("minecraft:".length)
    : signal.name;
  const prefix = name.split(".")[0];
  return SOUND_CATEGORIES.has(prefix)
    ? (prefix as MinecraftSoundCategory)
    : "unknown";
}

const SECTOR_LABELS = [
  "N",
  "NE",
  "E",
  "SE",
  "S",
  "SW",
  "W",
  "NW",
] as const;

/** Clockwise compass label from a Mineflayer-convention bearing. */
export function compassLabelFromBearing(
  bearingRadians: number | null
): string | null {
  if (bearingRadians === null || !Number.isFinite(bearingRadians)) return null;
  const compass = ((-bearingRadians * 180) / Math.PI + 360) % 360;
  return SECTOR_LABELS[Math.round(compass / 45) % 8] ?? null;
}

export type MinecraftSoundSignal =
  | {
      readonly kind: "named_sound";
      readonly name: string;
      readonly position: { readonly x: number; readonly y: number; readonly z: number } | null;
      readonly volume: number | null;
      readonly pitch: number | null;
      readonly receivedAt: number;
    }
  | {
      readonly kind: "world_event";
      readonly event: MinecraftSoundWorldEvent;
      readonly position: { readonly x: number; readonly y: number; readonly z: number } | null;
      readonly receivedAt: number;
    };

export interface MinecraftSoundBufferConfig {
  readonly capacity: number;
  readonly validForMs: number;
  readonly dedupeWindowMs: number;
}

export const DEFAULT_SOUND_BUFFER_CONFIG: MinecraftSoundBufferConfig =
  Object.freeze({
    capacity: 16,
    validForMs: 3_000,
    dedupeWindowMs: 250,
  });

export type MinecraftSoundDistanceBand =
  | "0-16"
  | "16-32"
  | "32-48"
  | "48-64"
  | "64-80"
  | ">80"
  | "unknown";

export interface MinecraftSoundClue {
  readonly id: string;
  readonly kind: "named_sound" | "world_event";
  readonly source: "protocol_named_sound" | "protocol_world_event";
  readonly label: string;
  readonly category: MinecraftSoundCategory;
  readonly mappingVersion: string;
  /** Trusted scope key retained with the received clue. */
  readonly scope: string | null;
  readonly position: { readonly x: number; readonly y: number; readonly z: number } | null;
  readonly distance: number | null;
  /** Signed vertical offset (source.y - eye.y); null when unknown. */
  readonly verticalDelta: number | null;
  readonly distanceBand: MinecraftSoundDistanceBand;
  /** Mineflayer yaw convention for the source direction. */
  readonly bearingRadians: number | null;
  /** Clockwise compass sector from north, 0..7; null when unknown. */
  readonly sector: number | null;
  readonly sectorLabel: string | null;
  readonly receivedAt: number;
  readonly count: number;
  readonly volume?: number | null;
  readonly pitch?: number | null;
}

export interface MinecraftSoundBufferDiagnostics {
  readonly size: number;
  readonly added: number;
  readonly merged: number;
  readonly dropped: number;
  readonly expired: number;
  readonly cleared: number;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function range(
  value: unknown,
  field: string,
  min: number,
  max: number,
  integer: boolean
): number {
  if (!finite(value)) {
    throw new TypeError(`sound.${field} must be a finite number`);
  }
  if (integer && !Number.isSafeInteger(value)) {
    throw new TypeError(`sound.${field} must be a safe integer`);
  }
  if (value < min || value > max) {
    throw new TypeError(`sound.${field} must be between ${min} and ${max}`);
  }
  return value;
}

export function resolveSoundBufferConfig(
  overrides: Partial<MinecraftSoundBufferConfig> = {}
): MinecraftSoundBufferConfig {
  const value = { ...DEFAULT_SOUND_BUFFER_CONFIG, ...overrides };
  return Object.freeze({
    capacity: range(value.capacity, "capacity", 1, 64, true),
    validForMs: range(value.validForMs, "validForMs", 1, 60_000, true),
    dedupeWindowMs: range(
      value.dedupeWindowMs,
      "dedupeWindowMs",
      0,
      5_000,
      true
    ),
  });
}

export function soundDistanceBand(distance: number | null): MinecraftSoundDistanceBand {
  if (distance === null || !Number.isFinite(distance) || distance < 0) {
    return "unknown";
  }
  if (distance < 16) return "0-16";
  if (distance < 32) return "16-32";
  if (distance < 48) return "32-48";
  if (distance < 64) return "48-64";
  if (distance <= 80) return "64-80";
  return ">80";
}

function sourceLabel(signal: MinecraftSoundSignal): string {
  return signal.kind === "world_event" ? signal.event : signal.name;
}

function compassSector(
  eye: { readonly x: number; readonly y: number; readonly z: number } | null,
  position: { readonly x: number; readonly y: number; readonly z: number } | null
): {
  readonly bearingRadians: number | null;
  readonly distance: number | null;
  readonly verticalDelta: number | null;
  readonly sector: number | null;
  readonly sectorLabel: string | null;
} {
  if (eye === null || position === null) {
    return {
      bearingRadians: null,
      distance: null,
      verticalDelta: null,
      sector: null,
      sectorLabel: null,
    };
  }
  const dx = position.x - eye.x;
  const dy = position.y - eye.y;
  const dz = position.z - eye.z;
  const distance = Math.hypot(dx, dy, dz);
  if (!Number.isFinite(distance) || distance === 0) {
    return {
      bearingRadians: null,
      distance: null,
      verticalDelta: null,
      sector: null,
      sectorLabel: null,
    };
  }
  const bearingRadians = Math.atan2(-dx, -dz);
  const compass =
    ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
  const sector = Math.round(compass / 45) % 8;
  return {
    bearingRadians,
    distance,
    verticalDelta: dy,
    sector,
    sectorLabel: SECTOR_LABELS[sector],
  };
}

/**
 * One session-scoped bounded sound buffer. The caller supplies the receipt
 * time on each signal and the current eye (or null when direction is unknown).
 */
export class MinecraftSoundBuffer {
  private readonly config: MinecraftSoundBufferConfig;
  private readonly now: () => number;
  private readonly clues = new Map<string, MinecraftSoundClue>();
  private sequence = 0;
  private added = 0;
  private merged = 0;
  private dropped = 0;
  private expired = 0;
  private cleared = 0;

  constructor(input: {
    readonly config: MinecraftSoundBufferConfig;
    readonly now: () => number;
  }) {
    this.config = input.config;
    this.now = input.now;
  }

  push(
    signal: MinecraftSoundSignal,
    eye: { readonly x: number; readonly y: number; readonly z: number } | null,
    scope: string | null = null
  ): MinecraftSoundClue {
    const receivedAt = signal.receivedAt;
    if (!Number.isFinite(receivedAt) || receivedAt < 0) {
      throw new TypeError("sound signal receivedAt must be a non-negative number");
    }
    this.prune(receivedAt);
    const position =
      signal.position === null
        ? null
        : {
            x: signal.position.x,
            y: signal.position.y,
            z: signal.position.z,
          };
    if (
      position !== null &&
      (!finite(position.x) || !finite(position.y) || !finite(position.z))
    ) {
      const label = sourceLabel(signal);
      const unknownKey = `${scope ?? "no-scope"}|${signal.kind}:${label}:unknown`;
      const existing = this.clues.get(unknownKey);
      if (
        existing !== undefined &&
        receivedAt - existing.receivedAt <= this.config.dedupeWindowMs
      ) {
        const mergedClue: MinecraftSoundClue = {
          ...existing,
          position: null,
          distance: null,
          verticalDelta: null,
          distanceBand: "unknown",
          bearingRadians: null,
          sector: null,
          sectorLabel: null,
          receivedAt,
          scope: scope ?? existing.scope,
          count: existing.count + 1,
          ...(signal.kind === "named_sound"
            ? { volume: signal.volume, pitch: signal.pitch }
            : {}),
        };
        this.clues.set(unknownKey, mergedClue);
        this.merged += 1;
        return mergedClue;
      }
      return this.add(
        signal,
        label,
        null,
        null,
        unknownKey,
        receivedAt,
        scope
      );
    }
    const geometry = compassSector(eye, position);
    const label = sourceLabel(signal);
    const key = `${scope ?? "no-scope"}|${signal.kind}:${label}:${geometry.sector ?? "unknown"}`;
    const existing = this.clues.get(key);
    if (
      existing !== undefined &&
      receivedAt - existing.receivedAt <= this.config.dedupeWindowMs
    ) {
      const mergedClue: MinecraftSoundClue = {
        ...existing,
        position,
        distance: geometry.distance,
        verticalDelta: geometry.verticalDelta,
        distanceBand: soundDistanceBand(geometry.distance),
        bearingRadians: geometry.bearingRadians,
        sector: geometry.sector,
        sectorLabel: geometry.sectorLabel,
        receivedAt,
        scope: scope ?? existing.scope,
        count: existing.count + 1,
        ...(signal.kind === "named_sound"
          ? { volume: signal.volume, pitch: signal.pitch }
          : {}),
      };
      this.clues.set(key, mergedClue);
      this.merged += 1;
      return mergedClue;
    }
    return this.add(signal, label, position, geometry, key, receivedAt, scope);
  }

  read(): readonly MinecraftSoundClue[] {
    this.prune(this.now());
    return Object.freeze(
      // Equal receipt times keep the buffer's insertion order.
      [...this.clues.values()].sort(
        (left, right) => right.receivedAt - left.receivedAt
      )
    );
  }

  clear(): void {
    if (this.clues.size > 0) this.cleared += 1;
    this.clues.clear();
  }

  readDiagnostics(): MinecraftSoundBufferDiagnostics {
    this.prune(this.now());
    return Object.freeze({
      size: this.clues.size,
      added: this.added,
      merged: this.merged,
      dropped: this.dropped,
      expired: this.expired,
      cleared: this.cleared,
    });
  }

  private add(
    signal: MinecraftSoundSignal,
    label: string,
    position: MinecraftSoundClue["position"],
    geometry: {
      readonly bearingRadians: number | null;
      readonly distance: number | null;
      readonly verticalDelta: number | null;
      readonly sector: number | null;
      readonly sectorLabel: string | null;
    } | null,
    key: string | null,
    receivedAt: number,
    scope: string | null
  ): MinecraftSoundClue {
    this.sequence += 1;
    const clue: MinecraftSoundClue = {
      id: `sound:${this.sequence}`,
      kind: signal.kind,
      source:
        signal.kind === "named_sound"
          ? "protocol_named_sound"
          : "protocol_world_event",
      label,
      category: soundCategoryOf(signal),
      mappingVersion: MINECRAFT_SOUND_MAPPING_VERSION,
      scope,
      position,
      distance: geometry?.distance ?? null,
      verticalDelta: geometry?.verticalDelta ?? null,
      distanceBand: soundDistanceBand(geometry?.distance ?? null),
      bearingRadians: geometry?.bearingRadians ?? null,
      sector: geometry?.sector ?? null,
      sectorLabel: geometry?.sectorLabel ?? null,
      receivedAt,
      count: 1,
      ...(signal.kind === "named_sound"
        ? { volume: signal.volume, pitch: signal.pitch }
        : {}),
    };
    const dedupeKey =
      key ?? `${signal.kind}:${label}:${geometry?.sector ?? "unknown"}`;
    this.clues.set(dedupeKey, clue);
    this.added += 1;
    if (this.clues.size > this.config.capacity) {
      let oldestKey: string | null = null;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [candidateKey, candidate] of this.clues) {
        if (candidate.receivedAt < oldestAt) {
          oldestAt = candidate.receivedAt;
          oldestKey = candidateKey;
        }
      }
      if (oldestKey !== null) {
        this.clues.delete(oldestKey);
        this.dropped += 1;
      }
    }
    return clue;
  }

  private prune(at: number): void {
    const cutoff = at - this.config.validForMs;
    for (const [key, clue] of this.clues) {
      if (clue.receivedAt < cutoff) {
        this.clues.delete(key);
        this.expired += 1;
      }
    }
  }
}
