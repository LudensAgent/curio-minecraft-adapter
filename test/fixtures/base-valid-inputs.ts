/**
 * One valid input per Base template, used to probe contract constraints against
 * the reader that actually executes. Optional fields are included where the
 * contract declares a constraint, so the probe reaches them. Values are chosen
 * to pass the reader; the consistency test asserts that before probing.
 */

const CELL = { x: 1, y: 64, z: 0 } as const;
const FEET = { x: 0.5, y: 64, z: 0.25 } as const;
const SLOT = { namespace: "player", slot: 9 } as const;
const CONTAINER = { position: CELL, expectedBlock: "chest" } as const;
const ITEM = {
  name: "stone",
  count: 1,
  metadata: 0,
  durabilityUsed: 0,
  enchants: ["minecraft:sharpness"],
} as const;
const item = (name: string) => ({ ...ITEM, name });
const BUDGET = {
  maxWallTimeMs: 1_000,
  maxDistance: 2,
  maxSegments: 2,
  maxActions: 2,
  maxSearchRuns: 2,
  maxSearchNodes: 2,
  maxSearchEdges: 2,
  maxSurfaceReads: 2,
  maxSections: 2,
  maxVerifications: 2,
  maxFrontierProbes: 2,
  maxReplans: 2,
  perSegmentTimeoutMs: 100,
} as const;

export const BASE_VALID_INPUTS: Readonly<
  Record<string, Record<string, unknown>>
> = {
  "minecraft-mineflayer/base/anvil": {
    position: CELL,
    expectedBlock: "anvil",
    input: SLOT,
    second: { namespace: "player", slot: 11 },
    destination: { namespace: "player", slot: 10 },
    expectedResult: item("renamed"),
    rename: "renamed",
    maxXpLevels: 3,
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/excavate": {
    direction: "E",
    mode: "tunnel",
    length: 2,
    authorization: { edit: true, maxActions: 4 },
    tool: { item: "iron_pickaxe", inventorySlot: 0 },
    floorBlock: { item: "cobblestone", inventorySlot: 1 },
    stopOnBlocks: ["iron_ore"],
  },
  "minecraft-mineflayer/base/dig_block": {
    position: CELL,
    expectedBlock: "stone",
    expectedStateId: 1,
    tool: { item: "iron_pickaxe", inventorySlot: 0 },
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/place_torch": {
    position: CELL,
    support: { x: 1, y: 64, z: 1 },
    face: "north",
    authorization: { edit: true, maxActions: 4 },
    inventorySlot: 0,
  },
  "minecraft-mineflayer/base/place_block": {
    position: CELL,
    item: "stone",
    inventorySlot: 0,
    support: { x: 1, y: 64, z: 1 },
    face: "north",
    expectedPlacedBlock: "stone",
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/craft": {
    result: item("crafting_table"),
    executions: 1,
    table: { position: CELL, expectedBlock: "crafting_table" },
    materials: [item("oak_planks")],
    sourceSlots: [SLOT],
    destination: { namespace: "player", slot: 10 },
    recipeFingerprint: "fingerprint",
    closeContainer: false,
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/enchant": {
    position: CELL,
    expectedBlock: "enchanting_table",
    item: SLOT,
    lapis: { namespace: "player", slot: 10 },
    option: 0,
    expectedEnchantment: "minecraft:sharpness",
    maxXpLevels: 3,
    destination: { namespace: "player", slot: 11 },
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/hit_entity": {
    entityId: "minecraft:entity:7",
    expectedName: "zombie",
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/fish_once": {
    aim: CELL,
    maxWaitMs: 2_000,
    inventorySlot: 0,
  },
  "minecraft-mineflayer/base/furnace": {
    position: CELL,
    expectedBlock: "furnace",
    steps: [
      {
        kind: "wait_output",
        item: item("iron_ingot"),
        count: 1,
        timeoutMs: 1_000,
        // wait_output ignores these two fields; they are present only so the
        // declared slot constraints are probed against the reader.
        source: SLOT,
        destination: SLOT,
      },
    ],
    closeContainer: false,
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/interact": {
    target: { kind: "block", position: CELL },
    item: "bread",
    inventorySlot: 0,
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/equip": {
    item: "shield",
    destination: "off-hand",
    inventorySlot: 9,
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/hold_item": {
    item: "bow",
    inventorySlot: 9,
    durationMs: 500,
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/merge": {
    sources: [SLOT],
    destination: { namespace: "player", slot: 10 },
    item: ITEM,
    container: CONTAINER,
    closeContainer: false,
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/pickup": {
    entityId: "minecraft:entity:4",
    confirmMs: 1_000,
    budget: BUDGET,
  },
  "minecraft-mineflayer/base/toss": {
    slot: SLOT,
    count: 1,
    item: item("stone"),
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/transfer": {
    source: SLOT,
    destination: { namespace: "window", slot: 0 },
    count: 2,
    item: item("stone"),
    container: CONTAINER,
    cursorReturnSlot: { namespace: "player", slot: 11 },
    closeContainer: false,
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/use_item_hold": {
    item: "bow",
    inventorySlot: 9,
    durationMs: 500,
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/use_item": {
    item: "bread",
    // A self target ignores position; it is present only so the declared cell
    // constraints are probed against the reader.
    target: { kind: "self", position: CELL },
    inventorySlot: 9,
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/look": {
    yaw: 0.5,
    pitch: 0.1,
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/approach": {
    target: { kind: "cell", position: CELL },
    arrival: { kind: "near", radius: 2, metric: "horizontal" },
    budget: BUDGET,
  },
  "minecraft-mineflayer/base/descend": {
    target: { x: 0, y: 63, z: 0 },
    maxDrop: 4,
    maxDurationMs: 500,
  },
  "minecraft-mineflayer/base/explore_toward": {
    direction: "E",
    distance: 8,
    origin: FEET,
    maxLateral: 2,
    maxDescent: 1,
    stop: { kind: "until-visible", target: "stone", maxDistance: 8 },
    allowedModes: ["walk"],
    unknownFrontierPolicy: "probe",
    budget: BUDGET,
  },
  "minecraft-mineflayer/base/glide": {
    target: FEET,
    arrivalRadius: 2,
    rockets: { allow: true, max: 2 },
    maxDurationMs: 2_000,
  },
  "minecraft-mineflayer/base/step": {
    direction: "N",
    distance: 1,
    maxDurationMs: 1_000,
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/swim": {
    mode: "surface",
    maxDurationMs: 2_000,
    maxActions: 4,
    maxDistance: 2,
    minOxygen: 1,
  },
  "minecraft-mineflayer/base/travel_to": {
    target: { kind: "cell", position: CELL },
    arrival: { kind: "near", radius: 2, metric: "horizontal" },
    allowedModes: ["walk"],
    targetSource: { kind: "agent", ref: "target-1", revision: "1" },
    budget: BUDGET,
  },
  "minecraft-mineflayer/base/activate_portal": {
    frame: CELL,
    expectedFrameBlock: "obsidian",
    portalCell: { x: 1, y: 65, z: 2 },
    expectedPortal: "nether_portal",
    item: "flint_and_steel",
    inventorySlot: 0,
  },
  "minecraft-mineflayer/base/pillar": {
    item: "cobblestone",
    inventorySlot: 36,
    steps: 2,
  },
  "minecraft-mineflayer/base/gather": {
    block: "oak_log",
    count: 3,
    maxRadius: 10,
    tool: { item: "stone_axe", inventorySlot: 36 },
    collectDrops: true,
  },
  "minecraft-mineflayer/base/traverse_portal": {
    entrance: CELL,
    expectedBlock: "nether_portal",
    maxWaitMs: 1_000,
  },
  "minecraft-mineflayer/base/press_keys": {
    keys: { forward: true },
    durationMs: 100,
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/trade": {
    entityId: "minecraft:entity:3",
    expectedName: "villager",
    offerIndex: 0,
    times: 1,
    expectedOffer: {
      input: item("emerald"),
      second: item("emerald"),
      output: item("bread"),
      price: 1,
    },
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/dismount": {
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/respawn": {
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/drive_vehicle": {
    route: [FEET],
    arrivalRadius: 1,
    maxDurationMs: 2_000,
    maxActions: 4,
  },
  "minecraft-mineflayer/base/mount_vehicle": {
    entityId: "minecraft:entity:3",
    expectedName: "horse",
    maxDistance: 2,
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/walk_waypoints": {
    waypoints: [FEET],
    maxDurationMs: 1_000,
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/window_click": {
    slot: SLOT,
    button: 0,
    mode: 0,
    expectedItem: ITEM,
    timeoutMs: 1_000,
  },
  "minecraft-mineflayer/base/find_item": {
    item: "iron_ingot",
    count: 3,
    maxContainers: 10,
  },
  "minecraft-mineflayer/base/spatial_query": {
    category: "station",
    query: "crafting_table",
    maxDistance: 128,
    limit: 16,
  },
  "minecraft-mineflayer/base/inspect_box": {
    min: { x: 0, y: 63, z: 0 },
    max: { x: 2, y: 65, z: 2 },
    includeEmpty: true,
    includeProperties: true,
  },
  "minecraft-mineflayer/base/engage_entity": {
    entityId: "minecraft:entity:7",
    expectedName: "skeleton",
    tool: { item: "iron_sword", inventorySlot: 36 },
    maxSwings: 4,
    maxDurationMs: 6_000,
    minHealth: 8,
  },
  "minecraft-mineflayer/base/build_apply_batch": {
    steps: [
      {
        kind: "place",
        position: CELL,
        item: "cobblestone",
        inventorySlot: 36,
        support: { x: 1, y: 63, z: 0 },
        face: "up",
        expectedPlacedBlock: "cobblestone",
        sneak: true,
        // place ignores tool; included here only so the shared step schema probe covers tool.inventorySlot.
        tool: { item: "iron_shovel", inventorySlot: 37 },
      },
      {
        kind: "mine",
        position: { x: 2, y: 64, z: 0 },
        expectedBlock: "dirt",
        tool: { item: "iron_shovel", inventorySlot: 37 },
      },
      {
        kind: "use_item",
        position: { x: 0, y: 64, z: 0 },
        item: "wooden_hoe",
        inventorySlot: 38,
        expectedBlock: "dirt",
        face: "up",
      },
    ],
    maxDurationMs: 5_000,
  },
  "minecraft-mineflayer/base/retreat": {
    fromEntityId: "minecraft:entity:7",
    fromPosition: FEET,
    distance: 6,
    maxDurationMs: 4_000,
    sprint: true,
  },
};
