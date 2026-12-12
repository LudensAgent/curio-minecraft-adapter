# 物品栏、槽位与堆叠

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-10-29 |

## Search terms
物品栏、槽位与堆叠 · 背包 · 物品栏 · 空格 · 空位 · 槽位 · 堆叠 · 叠加 · 叠放 · 一组 · 物品数量 · 矿块 · 储存块 · 压缩 · inventory · slot · stack · stack size · coal_block · iron_block · raw_iron_block · gold_block · diamond_block · redstone_block · lapis_block · hay_block · bone_block · 拾取 · 捡起 · 自动拾取 · 丢弃 · 扔掉 · 掉落物 · pickup · drop · item entity · 物品 · 品栏 · 位与 · 与堆 · 品数 · 数量 · 自动 · 动拾 · 掉落 · 落物

## slots | 物品栏的槽位

玩家物品栏的普通储存区有 27 格，快捷栏有 9 格；盔甲位置和副手位置另有各自的槽位。槽位是容纳一叠物品的位置，并不等于一个物品。一个槽位中一叠可堆叠物品的数量可大于一；四个空槽位并不意味着只能容纳四个物品。[物品栏](https://minecraft.wiki/w/Inventory)。

## stacking | 一格能放多少物品：堆叠上限与剩余空间

同种且数据相同的可堆叠物品可以放在同一槽位，直到达到该物品每叠上限。多数物品上限为 64，例如粗铁和铁锭；空桶和末影珍珠上限为 16，工具、盔甲和装满的桶通常不能堆叠。四个空槽位理论上可容纳 256 个普通粗铁或铁锭；已有未满的兼容物品堆也可能继续容纳物品，因此没有空槽位并不必然意味着同种物品完全放不下。同名物品的数据不同，例如自定义名称或其他物品数据不同时，不能仅凭名称认为它们可以合并。

**储存块（`9↔1` 压缩与还原）**：Java 1.20.1 中，多种常见资源支持在 `3×3` 工作台以 `9` 个合成 `1` 个可堆叠至 `64` 的储存块，并在 `2×2` 网格无损拆回 `9` 个原物品（单格容量等效扩大 `9` 倍至 `576` 个原物品），包括 `coal_block`、`iron_block`、`raw_iron_block`、`gold_block`、`raw_gold_block`、`copper_block`、`raw_copper_block`、`redstone_block`、`lapis_block`、`diamond_block`、`emerald_block`、`bone_block` 与 `hay_block`（其中 `1` 块 `coal_block` 作燃料可烧炼 `80` 件物品，高于 `9` 块散煤合计的 `72` 件；`raw_*_block` 不可直接放进熔炉冶炼，需拆回粗矿后烧炼）。[物品](https://minecraft.wiki/w/Item)、[粗铁](https://minecraft.wiki/w/Raw_Iron)、[铁锭](https://minecraft.wiki/w/Iron_Ingot)。

## pickup | 物品实体的拾取与丢弃

掉在地上的物品以物品实体存在，不属于背包。玩家碰撞箱向水平各方向扩大 1 格、竖直扩大 0.5 格的范围内，物品实体会被自动拾取，不需要任何操作；背包里没有能容纳它的空槽或同类未满的堆叠时无法拾取，这时物品留在地上。物品实体有拾取延迟：玩家用丢弃键扔出的物品约 40 刻（约 2 秒），方块被破坏产生的掉落物约 10 刻；延迟过后，玩家只要经过其附近就会捡回，包括刚由自己扔出的物品。丢弃键沿视线方向把物品抛出，通常落在身前不远处。物品实体在所在区块进行实体运算时累计约 6000 刻后消失，火、岩浆、仙人掌和爆炸会提前损毁它；漏斗、部分生物也会拾取物品实体。[物品实体](https://minecraft.wiki/w/Item_(entity))、[物品栏](https://minecraft.wiki/w/Inventory)。

## Version Notes
仅说明 Java 1.20.1 的常规物品栏与堆叠规则；来源页面可能包含后续版本内容，未取得来源修订号。

## Sources
- Minecraft Wiki: Inventory — https://minecraft.wiki/w/Inventory
- Minecraft Wiki: Item — https://minecraft.wiki/w/Item
- Minecraft Wiki: Iron Ingot — https://minecraft.wiki/w/Iron_Ingot
- Minecraft Wiki: Raw Iron — https://minecraft.wiki/w/Raw_Iron
- Minecraft Wiki: Item (entity) — https://minecraft.wiki/w/Item_(entity)

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
