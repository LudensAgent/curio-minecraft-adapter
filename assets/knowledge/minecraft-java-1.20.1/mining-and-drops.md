# 采矿、工具等级与掉落

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-10-28 |

## Search terms
采矿、工具等级与掉落 · 采矿 · 挖矿 · 掉落 · 采收 · 镐 · 工具等级 · 精准采集 · 时运 · pickaxe · harvest · silk touch · fortune · raw_iron · diamond_ore · 剪刀 · 树叶 · 草 · 苹果 · 小麦种子 · shears · leaves · grass · apple · wheat_seeds · 工具 · 具等 · 等级 · 级与 · 与掉 · 精准 · 准采 · 采集 · 小麦 · 麦种 · 种子

## tools | 挖得掉、挖得快与采得到

方块被破坏不等于会产生目标掉落物。工具种类、采收等级和挖掘速度是不同条件；更快的金镐不能代替铁镐采收钻石矿石。Java 1.20.1 中，石头可由木镐等镐类采收；铁矿石和深层铁矿石需要石镐或更高采收等级，通常得到粗铁；钻石矿石需要铁镐、钻石镐或下界合金镐，通常得到钻石。[工具与采收](https://minecraft.wiki/w/Pickaxe)、[粗铁](https://minecraft.wiki/w/Raw_Iron)、[钻石矿石](https://minecraft.wiki/w/Diamond_ore)。

## enchantments | 精准采集与时运改变什么

精准采集能让部分方块以本体掉落，例如合适的镐挖石头得到石头，而非圆石。它不取消方块原有的工具要求，也不能让所有方块都可回收。时运影响特定掉落的数量或概率，不是对任意方块都增产；普通矿石掉落和精准采集取得矿石本体也不是同一结果。两种附魔在正常附魔过程中互斥。[精准采集](https://minecraft.wiki/w/Silk_Touch)、[掉落规则](https://minecraft.wiki/w/Drops)。

## results | 方块变化、掉落物与物资取得

掉落类型由具体方块决定，掉落物可能不同于方块本体：玻璃通常破坏后无掉落，草方块通常得到泥土，石头通常得到圆石。产生物品实体与拾取入包是不同过程。工具不合适、附魔不同或掉落未拾取，都可能造成方块已被破坏但背包中没有对应物资。粗铁变成铁锭涉及[冶炼](knowledge:crafting-and-smelting#furnaces)。[掉落规则](https://minecraft.wiki/w/Drops)。

剪刀（`shears`）改变 `*_leaves`、`grass`、`tall_grass`、`fern`、`large_fern`、`dead_bush`、`vine`、`seagrass` 和 `glow_lichen` 的破坏掉落规则，掉落物为方块本身或对应的植物物品。其中 `tall_grass` 掉落 2 个 `grass`，`large_fern` 掉落 2 个 `fern`。剪刀的掉落规则取代徒手或普通工具下的结果，例如树苗、苹果（`apple`）、木棍或小麦种子（`wheat_seeds`）。

## Version Notes
只收录 Java 1.20.1 已有的采收与附魔规则；来源当前页面包含铜工具等后续内容，本篇不采用其新增物品、矿物分布或时间表。未取得来源修订号。

## Sources
- Minecraft Wiki: Pickaxe — https://minecraft.wiki/w/Pickaxe
- Minecraft Wiki: Raw Iron — https://minecraft.wiki/w/Raw_Iron
- Minecraft Wiki: Diamond Ore — https://minecraft.wiki/w/Diamond_ore
- Minecraft Wiki: Silk Touch — https://minecraft.wiki/w/Silk_Touch
- Minecraft Wiki: Drops — https://minecraft.wiki/w/Drops
- Minecraft Wiki: Shears — https://minecraft.wiki/w/Shears

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
