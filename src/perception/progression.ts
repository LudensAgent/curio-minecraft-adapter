/**
 * Factual Minecraft progression and advancement tracker.
 *
 * Observes inventory/equipment items from snapshots, dimension changes, and
 * vanilla server advancement announcements for the connected player. Produces
 * the game-agnostic `AdapterProgressionSummary` shape so Ludens can project
 * objective progression facts into the ephemeral per-call context tail without
 * prescribing goals, strategies, or walkthroughs.
 */

import type { MinecraftObservationSnapshot } from "../perception/snapshot.ts";

/** Structurally matches Ludens `AdapterProgressionTrack`. */
export interface MinecraftProgressionTrack {
  readonly id: string;
  readonly label: string;
  readonly reached: number;
  readonly total: number;
  readonly nextUnreached?: readonly string[];
}

/** Structurally matches Ludens `AdapterProgressionSummary`. */
export interface MinecraftProgressionSummary {
  readonly status: "available" | "partial" | "unsupported" | "unknown";
  readonly reached: number;
  readonly total: number;
  readonly tracks: readonly MinecraftProgressionTrack[];
  readonly recentUnlocks?: readonly string[];
  readonly observedAt: number;
}

interface MinecraftMilestoneSpec {
  readonly key: string;
  readonly label: string;
  readonly trackId: string;
  readonly trackLabel: string;
  readonly itemPattern?: RegExp;
  readonly advancements?: readonly string[];
  readonly dimension?: string;
}

const MINECRAFT_MILESTONES: readonly MinecraftMilestoneSpec[] = Object.freeze([
  // Starter track
  { key: "log", label: "log", trackId: "starter", trackLabel: "starter", itemPattern: /_(log|stem)$/ },
  { key: "crafting_table", label: "crafting_table", trackId: "starter", trackLabel: "starter", itemPattern: /^crafting_table$/, advancements: ["Minecraft"] },
  { key: "wooden_pickaxe", label: "wooden_pickaxe", trackId: "starter", trackLabel: "starter", itemPattern: /^wooden_pickaxe$/ },
  { key: "cobblestone", label: "cobblestone", trackId: "starter", trackLabel: "starter", itemPattern: /^(cobblestone|cobbled_deepslate|blackstone)$/, advancements: ["Stone Age"] },
  { key: "stone_pickaxe", label: "stone_pickaxe", trackId: "starter", trackLabel: "starter", itemPattern: /^stone_pickaxe$/, advancements: ["Getting an Upgrade"] },
  { key: "furnace", label: "furnace", trackId: "starter", trackLabel: "starter", itemPattern: /^furnace$/ },
  { key: "coal", label: "coal/charcoal", trackId: "starter", trackLabel: "starter", itemPattern: /^(coal|charcoal)$/ },
  { key: "torch", label: "torch", trackId: "starter", trackLabel: "starter", itemPattern: /^torch$/ },

  // Survival track
  { key: "cooked_food", label: "cooked_food", trackId: "survival", trackLabel: "survival", itemPattern: /^(cooked_|baked_potato$|bread$)/ },
  { key: "bed", label: "bed", trackId: "survival", trackLabel: "survival", itemPattern: /_bed$/ },
  { key: "slept", label: "slept", trackId: "survival", trackLabel: "survival", advancements: ["Sweet Dreams"] },
  { key: "kill_hostile", label: "monster_hunter", trackId: "survival", trackLabel: "survival", advancements: ["Monster Hunter"] },
  { key: "chest", label: "chest", trackId: "survival", trackLabel: "survival", itemPattern: /^chest$/ },

  // Iron track
  { key: "raw_iron", label: "raw_iron", trackId: "iron", trackLabel: "iron", itemPattern: /^raw_iron$/ },
  { key: "iron_ingot", label: "iron_ingot", trackId: "iron", trackLabel: "iron", itemPattern: /^iron_ingot$/, advancements: ["Acquire Hardware"] },
  { key: "iron_pickaxe", label: "iron_pickaxe", trackId: "iron", trackLabel: "iron", itemPattern: /^iron_pickaxe$/, advancements: ["Isn't It Iron Pick"] },
  { key: "iron_armor", label: "iron_armor", trackId: "iron", trackLabel: "iron", itemPattern: /^iron_(helmet|chestplate|leggings|boots)$/, advancements: ["Suit Up"] },
  { key: "shield", label: "shield", trackId: "iron", trackLabel: "iron", itemPattern: /^shield$/, advancements: ["Not Today, Thank You"] },
  { key: "bucket", label: "bucket", trackId: "iron", trackLabel: "iron", itemPattern: /^(bucket|water_bucket|lava_bucket)$/ },
  { key: "obsidian", label: "obsidian", trackId: "iron", trackLabel: "iron", itemPattern: /^obsidian$/, advancements: ["Ice Bucket Challenge"] },

  // Diamond & enchanting track
  { key: "diamond", label: "diamond", trackId: "diamond", trackLabel: "diamond", itemPattern: /^diamond$/, advancements: ["Diamonds!"] },
  { key: "diamond_pickaxe", label: "diamond_pickaxe", trackId: "diamond", trackLabel: "diamond", itemPattern: /^diamond_pickaxe$/ },
  { key: "diamond_armor", label: "diamond_armor", trackId: "diamond", trackLabel: "diamond", itemPattern: /^diamond_(helmet|chestplate|leggings|boots)$/, advancements: ["Cover Me with Diamonds"] },
  { key: "enchanting_table", label: "enchanting_table", trackId: "diamond", trackLabel: "diamond", itemPattern: /^enchanting_table$/, advancements: ["Enchanter"] },
  { key: "netherite", label: "netherite", trackId: "diamond", trackLabel: "diamond", itemPattern: /^(netherite_ingot|netherite_scrap|ancient_debris)$/, advancements: ["Hidden in the Depths"] },

  // Nether & End track
  { key: "nether", label: "nether", trackId: "nether_end", trackLabel: "nether_end", dimension: "the_nether", advancements: ["We Need to Go Deeper"] },
  { key: "blaze_rod", label: "blaze_rod", trackId: "nether_end", trackLabel: "nether_end", itemPattern: /^blaze_rod$/, advancements: ["Into Fire"] },
  { key: "ender_eye", label: "ender_eye", trackId: "nether_end", trackLabel: "nether_end", itemPattern: /^ender_eye$/ },
  { key: "stronghold", label: "stronghold", trackId: "nether_end", trackLabel: "nether_end", advancements: ["Eye Spy"] },
  { key: "end", label: "the_end", trackId: "nether_end", trackLabel: "nether_end", dimension: "the_end", advancements: ["The End?"] },
  { key: "dragon", label: "free_the_end", trackId: "nether_end", trackLabel: "nether_end", advancements: ["Free the End"] },
  { key: "elytra", label: "elytra", trackId: "nether_end", trackLabel: "nether_end", itemPattern: /^elytra$/, advancements: ["Sky's the Limit"] },
]);

const ADVANCEMENT_PATTERN =
  /^([^\s]+)\s+has\s+(?:made the advancement|reached the goal|completed the challenge)\s+\[([^\]]+)\]/i;

const ADVANCEMENT_INDEX = new Map<string, MinecraftMilestoneSpec>();
for (const spec of MINECRAFT_MILESTONES) {
  for (const title of spec.advancements ?? []) {
    ADVANCEMENT_INDEX.set(title.toLowerCase(), spec);
  }
}

const TRACK_ORDER: readonly { readonly id: string; readonly label: string }[] =
  Object.freeze([
    { id: "starter", label: "starter" },
    { id: "survival", label: "survival" },
    { id: "iron", label: "iron" },
    { id: "diamond", label: "diamond" },
    { id: "nether_end", label: "nether_end" },
  ]);

const MAX_RECENT_UNLOCKS = 8;

function normalizeItemName(raw: string): string {
  return raw.replace(/^minecraft:/, "").trim().toLowerCase();
}

export function parseSelfAdvancementMessage(
  text: string,
  selfUsername: string | null
): string | null {
  if (typeof text !== "string" || text.length === 0) return null;
  const match = ADVANCEMENT_PATTERN.exec(text.trim());
  if (match === null) return null;
  const actor = match[1]!;
  const title = match[2]!.trim();
  if (title.length === 0) return null;
  if (
    selfUsername !== null &&
    selfUsername.length > 0 &&
    actor.toLowerCase() !== selfUsername.toLowerCase()
  ) {
    return null;
  }
  return title;
}

export class MinecraftProgressionTracker {
  private readonly reached = new Map<string, number>();
  private readonly recentUnlocks: string[] = [];
  private observedAt = 0;

  private markReached(key: string, label: string, at: number): void {
    if (!this.reached.has(key)) {
      this.reached.set(key, at);
      this.pushRecent(label);
    }
    if (at > this.observedAt) this.observedAt = at;
  }

  private pushRecent(label: string): void {
    if (this.recentUnlocks.includes(label)) return;
    this.recentUnlocks.push(label);
    if (this.recentUnlocks.length > MAX_RECENT_UNLOCKS) {
      this.recentUnlocks.shift();
    }
  }

  observeItemName(rawName: string, at: number): void {
    const name = normalizeItemName(rawName);
    if (name.length === 0) return;
    for (const spec of MINECRAFT_MILESTONES) {
      if (spec.itemPattern !== undefined && spec.itemPattern.test(name)) {
        this.markReached(spec.key, spec.label, at);
      }
    }
  }

  observeDimension(dimension: string, at: number): void {
    const normalized = dimension.replace(/^minecraft:/, "").trim().toLowerCase();
    if (normalized.length === 0) return;
    if (at > this.observedAt) this.observedAt = at;
    for (const spec of MINECRAFT_MILESTONES) {
      if (spec.dimension !== undefined && spec.dimension === normalized) {
        this.markReached(spec.key, spec.label, at);
      }
    }
  }

  observeSnapshot(snapshot: MinecraftObservationSnapshot): void {
    const at = snapshot.capturedAt;
    if (at > this.observedAt) this.observedAt = at;
    if (typeof snapshot.dimension === "string") {
      this.observeDimension(snapshot.dimension, at);
    }
    for (const obs of snapshot.observations) {
      if (obs.status !== "observed" || obs.value?.type !== "json") continue;
      const prop = obs.property.name;
      if (
        !prop.startsWith("inventory.slot.") &&
        prop !== "self.held_item" &&
        prop !== "inventory.summary"
      ) {
        continue;
      }
      const raw = obs.value.value;
      if (typeof raw !== "object" || raw === null) continue;
      if (Array.isArray(raw)) {
        for (const entry of raw) {
          if (
            typeof entry === "object" &&
            entry !== null &&
            typeof (entry as { name?: unknown }).name === "string" &&
            typeof (entry as { count?: unknown }).count === "number" &&
            (entry as { count: number }).count > 0
          ) {
            this.observeItemName((entry as { name: string }).name, at);
          }
        }
        continue;
      }
      const rec = raw as { name?: unknown; count?: unknown; items?: unknown };
      if (
        typeof rec.name === "string" &&
        (rec.count === undefined ||
          (typeof rec.count === "number" && rec.count > 0))
      ) {
        this.observeItemName(rec.name, at);
      } else if (typeof rec.items === "object" && rec.items !== null && !Array.isArray(rec.items)) {
        for (const [name, count] of Object.entries(rec.items as Record<string, unknown>)) {
          if (typeof count === "number" && count > 0) {
            this.observeItemName(name, at);
          }
        }
      }
    }
  }

  observeSystemMessage(
    text: string,
    selfUsername: string | null,
    at: number
  ): string | null {
    const title = parseSelfAdvancementMessage(text, selfUsername);
    if (title === null) return null;
    if (at > this.observedAt) this.observedAt = at;
    const spec = ADVANCEMENT_INDEX.get(title.toLowerCase());
    if (spec !== undefined) {
      this.markReached(spec.key, title, at);
    } else {
      this.pushRecent(title);
    }
    return title;
  }

  readSummary(now: number): MinecraftProgressionSummary {
    if (this.observedAt === 0) {
      return Object.freeze({
        status: "unknown" as const,
        reached: 0,
        total: MINECRAFT_MILESTONES.length,
        tracks: Object.freeze([]),
        observedAt: now,
      });
    }
    const tracks: MinecraftProgressionTrack[] = [];
    for (const track of TRACK_ORDER) {
      const members = MINECRAFT_MILESTONES.filter((m) => m.trackId === track.id);
      const reachedCount = members.filter((m) => this.reached.has(m.key)).length;
      const nextUnreached = members
        .filter((m) => !this.reached.has(m.key))
        .slice(0, 3)
        .map((m) => m.label);
      tracks.push(
        Object.freeze({
          id: track.id,
          label: track.label,
          reached: reachedCount,
          total: members.length,
          ...(nextUnreached.length > 0
            ? { nextUnreached: Object.freeze(nextUnreached) }
            : {}),
        })
      );
    }
    return Object.freeze({
      status: "available" as const,
      reached: this.reached.size,
      total: MINECRAFT_MILESTONES.length,
      tracks: Object.freeze(tracks),
      ...(this.recentUnlocks.length > 0
        ? { recentUnlocks: Object.freeze([...this.recentUnlocks]) }
        : {}),
      observedAt: this.observedAt,
    });
  }
}
