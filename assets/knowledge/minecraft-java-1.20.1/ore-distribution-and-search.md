# 铁、煤、钻石与金矿的生成分布

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-10-28 |

## Search terms
铁、煤、钻石与金矿的生成分布 · 矿层 · 矿物分布 · 找铁 · 找煤 · 找钻石 · 找金矿 · iron ore · coal ore · diamond ore · gold ore · 岩浆 · 熔岩 · 岩浆湖 · 熔岩湖 · 熔岩含水层 · lava · 深板岩 · deepslate · 1.20.1 · 铁 · 煤 · 钻石 · 石与 · 与金 · 金矿 · 矿的 · 的生 · 生成 · 成分 · 分布 · 矿物 · 物分 · 找钻 · 找金 · 浆湖 · 岩湖 · 岩含 · 含水 · 水层 · 深板 · 板岩

## iron-and-coal | 铁矿和煤矿在哪里生成

铁矿有多个生成批次：地下批次在 Y=16 附近较集中，另有小矿团分布于 Y=-64 至 72；山地高处也有一批，在 Y=232 附近达到其高度分布峰值。矿石只能替换符合条件的岩石，高处的空气不会因处在该高度而生成矿石。煤矿主要生成于 Y=0 以上，其中一批偏向 Y=96，另一批在更高处；煤和深层钻石的高度分布不同。高度分布描述生成概率，不保证某个区块或坐标存在矿石。[铁矿石](https://minecraft.wiki/w/Iron_ore)、[煤矿石](https://minecraft.wiki/w/Coal_ore)。

## diamond-and-gold | 钻石矿石与金矿石的生成范围

Java 1.20.1 钻石生成于 Y=16 以下，整体越低越多；部分生成尝试会跳过暴露于空气的位置。基岩占据的空间、岩石种类与地形也会影响实际可见的矿石分布。1.20.2 增加了深层钻石的生成批次，该变化不属于 1.20.1。普通金矿的主要高度分布偏向 Y=-16，恶地另有高处金矿。[钻石矿石及历史](https://minecraft.wiki/w/Diamond_ore)、[1.18 矿层说明](https://feedback.minecraft.net/hc/en-us/articles/4415128577293-Minecraft-Java-Edition-1-18)。

## search-and-harvest | 矿石采收等级与冶炼产物

矿石掉落受[工具采收等级](knowledge:mining-and-drops#tools)限制：铁矿用石镐或更高等级的镐采收，钻石矿和主世界金矿需要铁镐或更高等级的镐。金镐的挖掘速度较快，但其采收等级不足以采收这些矿石。通常情况下，铁矿和金矿分别掉落粗铁、粗金；二者经[冶炼](knowledge:crafting-and-smelting#furnaces)分别产生铁锭和金锭。矿石被破坏、产生掉落物与掉落物进入玩家背包是不同的游戏事件。[铁矿石](https://minecraft.wiki/w/Iron_ore)、[金矿石](https://minecraft.wiki/w/Gold_Ore)。
## additional-ore-distributions | 其他矿物分布与深层参数

以下同样是 Java 1.20.1 的生成参数，不是当前世界实测：Java 1.20.1 主世界高度范围为 Y=-64~319（区别于 1.17 及更早版本的 Y=0~255），Y=0 以下主要为深板岩（`deepslate`），Y=-64 为基岩底界，Y=-60 以下基岩占比快速上升。钻石（`diamond_ore` / `deepslate_diamond_ore`）生成范围为 Y=-64~16，呈三角形分布且越深越密，峰值在 Y=-59~-53 附近的深板岩层，远高于 Y=5~16 的浅层石头带；深层洞穴熔岩含水层的液面位于 Y=-54（熔岩源填满 Y=-55 至洞底/基岩，详见[熔岩生成分布、含水层与流体机制](knowledge:lava-generation-and-mechanics)）。红石在 Y=-64~15，Y=-32 以下有一批随深度增加；青金石在 Y=-64~64，最多接近 Y=0；铜在 Y=-16~112，分布偏向 Y=48，溶洞中的矿团较大；绿宝石只在山地生物群系生成，Y=-16 以上。高度分布描述生成概率，不保证某个区块或坐标存在矿石。

来源：[Java 1.18 矿层说明](https://feedback.minecraft.net/hc/en-us/articles/4415128577293-Minecraft-Java-Edition-1-18)；旧模块 `src/knowledge/ore-layers.ts`（MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f）。

## natural-caves-and-mineshafts | 天然洞穴、含水层与废弃矿井

主世界的噪声洞穴包括形成宽阔空腔的奶酪洞穴、形成曲折通道的意大利面洞穴，以及更窄的面条洞穴。大型洞腔的墙面、地面和顶面天然露出大片石头或深板岩；深层洞穴可延伸至 Y=-59 附近的基岩层上方。含水层有独立于海平面的局部液面，可形成地下水池或淹没洞段；深处也会形成熔岩池。[Java 洞穴与含水层说明](https://feedback.minecraft.net/hc/en-us/articles/4415128577293-Minecraft-Java-Edition-1-18)。

废弃矿井是可与天然洞穴相交的隧道结构。普通矿井使用橡木木板和栅栏，恶地变种使用深色橡木；隧道中可生成铁轨、蜘蛛网、洞穴蜘蛛刷怪笼和运输矿车（带箱子的矿车）。[Mojang：废弃矿井](https://www.minecraft.net/en-us/article/mineshaft)。

煤、铜、铁、金、红石、青金石和钻石都可在各自适用的生成范围内出现在主世界洞壁上。部分煤、金和钻石矿团会按各批次设定的概率跳过与空气相邻的候选矿石方块；埋藏型青金石批次会跳过所有此类方块，另一批次仍可暴露。水不触发这项空气暴露判定。大洞腔有更多可暴露矿石的岩面，实际露出量随高度和矿物生成批次而变。远古残骸在下界生成，其两个原版批次均跳过与空气相邻的候选方块。[Java 矿层说明](https://feedback.minecraft.net/hc/en-us/articles/4415128577293-Minecraft-Java-Edition-1-18)、[Java 1.20.1 原版配置](https://github.com/misode/mcmeta/tree/1.20.1-data/data/minecraft/worldgen/configured_feature)。

## Version Notes
采用 1.18 后、Java 1.20.1 的原版矿层规则；不套用 1.20.2 新增的深层钻石生成批次或后续新增结构矿物来源。生成高度只说明概率条件，不保证当前区块存在矿石。旧区块与自定义世界生成另论。

## Sources
- Mojang: Minecraft Java Edition 1.18 — https://feedback.minecraft.net/hc/en-us/articles/4415128577293-Minecraft-Java-Edition-1-18
- Minecraft Wiki: Iron Ore — https://minecraft.wiki/w/Iron_ore
- Minecraft Wiki: Coal Ore — https://minecraft.wiki/w/Coal_ore
- Minecraft Wiki: Diamond Ore — https://minecraft.wiki/w/Diamond_ore
- Minecraft Wiki: Gold Ore — https://minecraft.wiki/w/Gold_Ore

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
