import type { SpatialAnchorFact } from "@ludensagent/cognitive-resources/spatial/contracts";

export interface MinecraftSpatialAnchorCount {
  readonly category: SpatialAnchorFact["category"];
  readonly label: string;
  readonly count: number;
}

export function compareAnchorLabelCounts(left: MinecraftSpatialAnchorCount, right: MinecraftSpatialAnchorCount): number {
  return right.count - left.count || left.label.localeCompare(right.label) || left.category.localeCompare(right.category);
}

export function countAnchorLabels(anchors: Iterable<Pick<SpatialAnchorFact, "category" | "label">>): MinecraftSpatialAnchorCount[] {
  const counts = new Map<string, { category: SpatialAnchorFact["category"]; label: string; count: number }>();
  for (const { category, label } of anchors) {
    const key = `${category}:${label}`;
    const entry = counts.get(key);
    if (entry === undefined) counts.set(key, { category, label, count: 1 });
    else entry.count += 1;
  }
  return [...counts.values()].sort(compareAnchorLabelCounts);
}
