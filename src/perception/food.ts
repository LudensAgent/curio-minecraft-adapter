/**
 * Factual Minecraft food nutrition helpers and game-agnostic metric catalog.
 *
 * Live observations always read per-item nutrition from the active Mineflayer
 * registry (`bot.registry.foodsByName`) and never fabricate missing values.
 * Adverse-effect foods are explicitly labeled and excluded from reliable pool
 * totals while still reported truthfully so the Agent can weigh trade-offs.
 */

export interface MinecraftCarriedEdibleItem {
  readonly slot: number;
  readonly name: string;
  readonly count: number;
  readonly foodPoints?: number;
  readonly saturation?: number;
  readonly totalFoodPoints?: number;
  readonly totalSaturation?: number;
  readonly adverseEffect?: string;
}

export interface MinecraftCarriedFoodTotals {
  readonly foodPoints: number;
  readonly saturation: number;
  readonly effectiveQuality: number;
  readonly itemCount: number;
  readonly excludedAdverseCount: number;
}

export interface AdapterResourceMetricDefinition {
  readonly unit?: string;
  readonly companionMetric?: string;
  readonly perUnit: Readonly<Record<string, number>>;
  readonly excludedItems?: readonly string[];
}

export type AdapterResourceMetricCatalog = Readonly<Record<string, AdapterResourceMetricDefinition>>;

/** Known Java 1.20.1 edible items with adverse or unpredictable side effects. */
export const ADVERSE_FOOD_EFFECTS: Readonly<Record<string, string>> = Object.freeze({
  chicken: "hunger",
  chorus_fruit: "random_teleport",
  poisonous_potato: "poison",
  pufferfish: "poison+hunger+nausea",
  rotten_flesh: "hunger",
  spider_eye: "poison",
  suspicious_stew: "unknown_effect",
});

/** Exact vanilla Java 1.20.1 foodPoints & saturation values (from minecraft-data 1.20.1). */
export const MINECRAFT_1_20_1_VANILLA_FOODS: Readonly<
  Record<string, { readonly foodPoints: number; readonly saturation: number }>
> = Object.freeze({
  apple: { foodPoints: 4, saturation: 2.4 },
  baked_potato: { foodPoints: 5, saturation: 6 },
  beef: { foodPoints: 3, saturation: 1.8 },
  beetroot: { foodPoints: 1, saturation: 1.2 },
  beetroot_soup: { foodPoints: 6, saturation: 7.2 },
  bread: { foodPoints: 5, saturation: 6 },
  carrot: { foodPoints: 3, saturation: 3.6 },
  chicken: { foodPoints: 2, saturation: 1.2 },
  chorus_fruit: { foodPoints: 4, saturation: 2.4 },
  cod: { foodPoints: 2, saturation: 0.4 },
  cooked_beef: { foodPoints: 8, saturation: 12.8 },
  cooked_chicken: { foodPoints: 6, saturation: 7.2 },
  cooked_cod: { foodPoints: 5, saturation: 6 },
  cooked_mutton: { foodPoints: 6, saturation: 9.6 },
  cooked_porkchop: { foodPoints: 8, saturation: 12.8 },
  cooked_rabbit: { foodPoints: 5, saturation: 6 },
  cooked_salmon: { foodPoints: 6, saturation: 9.6 },
  cookie: { foodPoints: 2, saturation: 0.4 },
  dried_kelp: { foodPoints: 1, saturation: 0.6 },
  enchanted_golden_apple: { foodPoints: 4, saturation: 9.6 },
  glow_berries: { foodPoints: 2, saturation: 0.4 },
  golden_apple: { foodPoints: 4, saturation: 9.6 },
  golden_carrot: { foodPoints: 6, saturation: 14.4 },
  honey_bottle: { foodPoints: 6, saturation: 1.2 },
  melon_slice: { foodPoints: 2, saturation: 1.2 },
  mushroom_stew: { foodPoints: 6, saturation: 7.2 },
  mutton: { foodPoints: 2, saturation: 1.2 },
  poisonous_potato: { foodPoints: 2, saturation: 1.2 },
  porkchop: { foodPoints: 3, saturation: 1.8 },
  potato: { foodPoints: 1, saturation: 0.6 },
  pufferfish: { foodPoints: 1, saturation: 0.2 },
  pumpkin_pie: { foodPoints: 8, saturation: 4.8 },
  rabbit: { foodPoints: 3, saturation: 1.8 },
  rabbit_stew: { foodPoints: 10, saturation: 12 },
  rotten_flesh: { foodPoints: 4, saturation: 0.8 },
  salmon: { foodPoints: 2, saturation: 0.4 },
  spider_eye: { foodPoints: 2, saturation: 3.2 },
  suspicious_stew: { foodPoints: 6, saturation: 7.2 },
  sweet_berries: { foodPoints: 2, saturation: 0.4 },
  tropical_fish: { foodPoints: 1, saturation: 0.2 },
});

function roundTenth(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonnegativeFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? roundTenth(value) : undefined;
}

export function buildCarriedEdibleEntry(
  slot: number,
  name: string,
  count: number,
  foodsByName: Readonly<Record<string, unknown>>,
): MinecraftCarriedEdibleItem {
  const raw = foodsByName[name];
  const record = isPlainRecord(raw) ? raw : undefined;
  const foodPoints = nonnegativeFinite(record?.foodPoints);
  const saturation = nonnegativeFinite(record?.saturation);
  const adverseEffect = Object.hasOwn(ADVERSE_FOOD_EFFECTS, name) ? ADVERSE_FOOD_EFFECTS[name] : undefined;
  return {
    slot,
    name,
    count,
    ...(foodPoints !== undefined ? { foodPoints, totalFoodPoints: roundTenth(foodPoints * count) } : {}),
    ...(saturation !== undefined ? { saturation, totalSaturation: roundTenth(saturation * count) } : {}),
    ...(adverseEffect !== undefined ? { adverseEffect } : {}),
  };
}

export function isCarriedEdibleItem(value: unknown): value is MinecraftCarriedEdibleItem {
  if (!isPlainRecord(value)) return false;
  if (typeof value.slot !== "number" || typeof value.name !== "string" || typeof value.count !== "number") {
    return false;
  }
  const optionalNumber = (v: unknown) => v === undefined || (typeof v === "number" && Number.isFinite(v));
  return (
    optionalNumber(value.foodPoints) &&
    optionalNumber(value.saturation) &&
    optionalNumber(value.totalFoodPoints) &&
    optionalNumber(value.totalSaturation) &&
    (value.adverseEffect === undefined || typeof value.adverseEffect === "string")
  );
}

export function summarizeCarriedEdibleItems(
  items: readonly MinecraftCarriedEdibleItem[],
): {
  readonly totals: MinecraftCarriedFoodTotals;
  readonly summaryFragment: string;
} {
  interface FoodGroup {
    name: string;
    count: number;
    foodPoints?: number;
    saturation?: number;
    totalFoodPoints: number;
    totalSaturation: number;
    adverseEffect?: string;
  }
  const safeGroups = new Map<string, FoodGroup>();
  const adverseGroups = new Map<string, FoodGroup>();
  let safeFoodPoints = 0;
  let safeSaturation = 0;
  let safeItemCount = 0;
  let excludedAdverseCount = 0;

  for (const item of items) {
    if (!Number.isFinite(item.count) || item.count <= 0) continue;
    const isAdverse = item.adverseEffect !== undefined;
    const itemFoodPoints = item.totalFoodPoints ?? (item.foodPoints !== undefined ? item.foodPoints * item.count : 0);
    const itemSaturation = item.totalSaturation ?? (item.saturation !== undefined ? item.saturation * item.count : 0);
    if (isAdverse) {
      excludedAdverseCount += item.count;
    } else {
      safeItemCount += item.count;
      safeFoodPoints += itemFoodPoints;
      safeSaturation += itemSaturation;
    }
    const map = isAdverse ? adverseGroups : safeGroups;
    const prev = map.get(item.name);
    if (prev === undefined) {
      map.set(item.name, {
        name: item.name,
        count: item.count,
        foodPoints: item.foodPoints,
        saturation: item.saturation,
        totalFoodPoints: itemFoodPoints,
        totalSaturation: itemSaturation,
        adverseEffect: item.adverseEffect,
      });
    } else {
      prev.count += item.count;
      prev.totalFoodPoints += itemFoodPoints;
      prev.totalSaturation += itemSaturation;
    }
  }

  const roundedFoodPoints = roundTenth(safeFoodPoints);
  const roundedSaturation = roundTenth(safeSaturation);
  const totals: MinecraftCarriedFoodTotals = {
    foodPoints: roundedFoodPoints,
    saturation: roundedSaturation,
    effectiveQuality: roundTenth(roundedFoodPoints + roundedSaturation),
    itemCount: safeItemCount,
    excludedAdverseCount,
  };

  const formatUnitTag = (g: FoodGroup) => {
    if (g.foodPoints !== undefined && g.saturation !== undefined) return `+${g.foodPoints}/+${g.saturation}`;
    if (g.foodPoints !== undefined) return `+${g.foodPoints}`;
    return undefined;
  };
  const safeSorted = [...safeGroups.values()].sort(
    (a, b) =>
      (b.totalFoodPoints + b.totalSaturation) - (a.totalFoodPoints + a.totalSaturation) ||
      b.count - a.count ||
      a.name.localeCompare(b.name),
  );
  const safeParts = safeSorted.slice(0, 5).map((g) => {
    const tag = formatUnitTag(g);
    return tag ? `${g.name} x${g.count} (${tag})` : `${g.name} x${g.count}`;
  });
  if (safeSorted.length > 5) safeParts.push(`+${safeSorted.length - 5} more`);

  const adverseSorted = [...adverseGroups.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name),
  );
  const adverseParts = adverseSorted.slice(0, 3).map((g) => {
    const tag = formatUnitTag(g);
    const meta = [g.adverseEffect, tag].filter(Boolean).join(", ");
    return meta ? `${g.name} x${g.count} [${meta}]` : `${g.name} x${g.count}`;
  });
  if (adverseSorted.length > 3) adverseParts.push(`+${adverseSorted.length - 3} more`);

  const safeBreakdown = safeParts.length > 0 ? ` [${safeParts.join(", ")}]` : "";
  const adverseNote = adverseParts.length > 0 ? ` (risky: ${adverseParts.join(", ")})` : "";
  const summaryFragment = `carried_food=${roundedFoodPoints} foodPts/${roundedSaturation} sat${safeBreakdown}${adverseNote}`;
  return { totals, summaryFragment };
}

export interface MinecraftCraftableStewIngredients {
  readonly redMushroomCount: number;
  readonly brownMushroomCount: number;
  readonly bowlCount: number;
}

/**
 * Formats a strictly factual note for 2x2 inventory-craftable `mushroom_stew`
 * when raw ingredients (`red_mushroom`, `brown_mushroom`, `bowl`) are already
 * carried. Never merges raw ingredients into ready-to-eat `carried_food` totals
 * and never fabricates nutrition when `mushroom_stew` is absent from the active
 * registry.
 */
export function formatCraftableMushroomStewFragment(
  ingredients: MinecraftCraftableStewIngredients,
  foodsByName: Readonly<Record<string, unknown>>,
): string | undefined {
  const bowls = Number.isFinite(ingredients.bowlCount) ? Math.max(0, Math.floor(ingredients.bowlCount)) : 0;
  const reds = Number.isFinite(ingredients.redMushroomCount) ? Math.max(0, Math.floor(ingredients.redMushroomCount)) : 0;
  const browns = Number.isFinite(ingredients.brownMushroomCount) ? Math.max(0, Math.floor(ingredients.brownMushroomCount)) : 0;
  const craftable = bowls > 0 ? Math.min(reds, browns) : 0;
  if (craftable <= 0) return undefined;
  const stew = buildCarriedEdibleEntry(0, "mushroom_stew", craftable, foodsByName);
  const bowlLabel = bowls === 1 ? "1 bowl" : `${bowls} bowls`;
  const nutrition =
    stew.totalFoodPoints !== undefined && stew.totalSaturation !== undefined
      ? `+${stew.totalFoodPoints}/+${stew.totalSaturation}, `
      : stew.totalFoodPoints !== undefined
        ? `+${stew.totalFoodPoints}, `
        : "";
  return `(craftable_2x2: mushroom_stew x${craftable} [${nutrition}${bowlLabel}])`;
}

/**
 * Builds the game-agnostic `ResourceMetricCatalog` for Minecraft hunger and
 * saturation pools, merging live `bot.registry.foodsByName` over the Java 1.20.1
 * vanilla table when available.
 */
export function buildMinecraftResourceMetrics(
  foodsByName?: Readonly<Record<string, unknown>> | null,
): AdapterResourceMetricCatalog {
  const hungerPerUnit: Record<string, number> = {};
  const saturationPerUnit: Record<string, number> = {};
  for (const [name, entry] of Object.entries(MINECRAFT_1_20_1_VANILLA_FOODS)) {
    if (Object.hasOwn(ADVERSE_FOOD_EFFECTS, name)) continue;
    if (entry.foodPoints > 0) hungerPerUnit[name] = entry.foodPoints;
    if (entry.saturation > 0) saturationPerUnit[name] = entry.saturation;
  }
  if (foodsByName !== undefined && foodsByName !== null) {
    for (const [name, raw] of Object.entries(foodsByName)) {
      if (Object.hasOwn(ADVERSE_FOOD_EFFECTS, name) || !isPlainRecord(raw)) continue;
      const fp = nonnegativeFinite(raw.foodPoints);
      const sat = nonnegativeFinite(raw.saturation);
      if (fp !== undefined && fp > 0) hungerPerUnit[name] = fp;
      if (sat !== undefined && sat > 0) saturationPerUnit[name] = sat;
    }
  }
  const excludedItems = Object.keys(ADVERSE_FOOD_EFFECTS);
  return {
    hunger: {
      unit: "foodPts",
      companionMetric: "saturation",
      perUnit: hungerPerUnit,
      excludedItems,
    },
    saturation: {
      unit: "sat",
      perUnit: saturationPerUnit,
      excludedItems,
    },
  };
}
