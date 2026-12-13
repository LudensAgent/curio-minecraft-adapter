# 耕地、作物生长与收获

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-11-15 |

## Search terms
耕地、作物生长与收获 · 种植 · 农田 · 耕地 · 麦田 · 灌溉 · 成熟 · 小麦种子 · 胡萝卜 · 马铃薯 · 甜菜 · 骨粉 · 骨头 · 骨块 · 堆肥桶 · 锄头 · 踩踏 · 干燥 · 变回 · 泥土 · farmland · wheat_seeds · carrot · potato · beetroot_seeds · bone_meal · bone · bone_block · composter · hoe · till · grass_block · trample · 草 · 矮草 · 高草 · 草丛 · 蕨 · 剪刀 · grass · tall_grass · fern · large_fern · shears · 作物 · 物生 · 生长 · 长与 · 与收 · 收获 · 小麦 · 麦种 · 种子 · 胡萝 · 萝卜 · 马铃 · 铃薯

## planting | 耕地种植、作物材料与水源位置

这些作物需要耕地，小麦用小麦种子种植，甜菜用甜菜种子；胡萝卜与马铃薯直接以自身种植。收获的小麦不能当种子种回去，烤马铃薯与毒马铃薯也不能代替普通马铃薯种植。锄头对泥土、草方块、土径右键可把它们直接变成耕地；目标格上方必须是空气，上方有草、蕨、雪等时不生效。粗泥和缠根泥土被锄头右键后先变成泥土，再一次右键才成为耕地。种子只能点在耕地上，且种下的位置（耕地上方一格）必须是空气；对泥土、草方块或已有作物的耕地点种子不生效。

耕地同层或高一层的水，只要在水平两个坐标轴上与耕地各相距至多四格（切比雪夫距离 `<= 4`），就能湿润耕地——因此单格中心水源可湿润周围 `9×9` 区域内至多 **`80` 格**耕地；耕地淋到雨也会湿润。如果范围内的水源被空桶取走或被实心方块替代，且范围内已没有任何水（包括流水），耕地也未淋到雨，湿度会在随机刻逐步降至 `moisture=0`。干燥会降低作物的自然生长速度；没有种作物的干燥耕地可在之后的随机刻变回泥土。湿润影响生长条件，不等于作物已经成熟。[耕地](https://minecraft.wiki/w/Farmland)、[作物材料](https://minecraft.wiki/w/Tutorial%3ACrop_farming)。

## growth | 光照、随机生长与骨粉

小麦、胡萝卜、马铃薯和甜菜的自然生长需要作物所在格有足够光照，Java 1.20.1 的生长门槛是光照等级 9；光照值取自作物格，而非更高的空气格。小麦（`wheat`）、胡萝卜（`carrots`）和马铃薯（`potatoes`）共有 `0–7` 八个生长阶段（甜菜 `beetroots` 为 `0–3` 四个阶段）。在默认 `randomTickSpeed=3` 且光照达标、耕地湿润的条件下，单株作物从 `age=0` 自然成熟到 `age=7` 通常需要约 **10–35 分钟**现实时间（间隔行最优布局多在 10–20 分钟量级，同种连片耕地较慢；即使已至 `age=5/7`，剩余阶段仍受随机刻方差影响，常需数分钟而非固定 1–2 分钟）。Java 1.20.1 的随机刻作用于**玩家水平距离 128 格以内**的所有已加载区块；在此半径内，作物生长速度与玩家离田地 5 格或 100 格无关。通过床睡觉跳过黑夜只推进世界昼夜时间，**不会**推进或加速作物的随机刻生长。骨粉（`bone_meal`）可由 `1` 根骨头（`bone`，骷髅/流浪者/凋灵骷髅与鱼类掉落）在 `2×2` 网格分解为 `3` 个、由 `1` 个骨块（`bone_block`）分解为 `9` 个，或通过堆肥桶（`composter`）填满 `7` 层产出 `1` 个（见[堆肥桶](knowledge:utility-blocks-and-containers#processing-stations)）。骨粉可以推进这些作物的生长，但单次未必使未成熟作物直接成熟。骨粉也不是对所有植物通用：Java 版甘蔗不能用骨粉催长，南瓜和西瓜的成熟茎也不会因此立即结出果实。[光照](https://minecraft.wiki/w/Block_light)、[骨粉](https://minecraft.wiki/w/Bonemeal)。

## harvest | 成熟状态、掉落与再次种植

作物可以提前打掉，但未成熟时（`age < maxAge`）不产生成熟收获：未成熟小麦与甜菜只掉落 `1` 颗对应种子且 `0` 成品；未成熟胡萝卜与马铃薯只掉落 `1` 个自身（净增 `0`）。无时运附魔时，Java 1.20.1 单格成熟作物的原版掉落量为：成熟小麦（`age=7`）掉落 `1` 个小麦 + `0–3` 颗小麦种子（`3` 个小麦合成 `1` 个面包，恢复 `5` 饱食度/`6.0` 饱和度，故每格小麦对应 `1/3` 个面包；例如 `14` 格整轮约产 `4` 个面包/`20` 食物点，而单格水源满配 `80` 格整轮约产 `26` 个面包/`130` 食物点）；成熟马铃薯（`age=7`）与胡萝卜（`age=7`）各掉落 `2–5` 个（平均约 `3.7` 个，扣除 `1` 个复种净增约 `2.7` 个，马铃薯有 `2%` 概率额外掉落毒马铃薯）；成熟甜菜（`age=3`）掉落 `1` 个甜菜 + `0–3` 颗甜菜种子。耕地会在这些情况下变回泥土并破坏上方作物：没有水且没有种作物时随机刻回退；上方被放置完整方块；玩家或生物从上方落到耕地上（下落超过半格即踩踏）。收下成品不会自动补种；不同作物还可用于[动物繁殖](knowledge:animal-husbandry#food-and-following)、烹饪或交易。[耕地](https://minecraft.wiki/w/Farmland)、[种植与收获](https://minecraft.wiki/w/Tutorial%3ACrop_farming)、[马铃薯](https://minecraft.wiki/w/Potatoes)。

## seeds | 小麦种子的草丛掉落与剪刀规则

在 Java 1.20.1 中，矮草（`grass`）是可长在泥土或草方块（`grass_block`）上的独立植物方块。徒手或用剪刀以外的物品破坏 `grass`、`tall_grass`、`fern` 或 `large_fern` 时，有 12.5%（1/8）的基础概率掉落 `wheat_seeds`（小麦种子），基础数量为 1 个。高草和大型蕨的掉落判定要求另一半仍存在。时运只提高 `grass` 和 `fern` 触发掉落时的种子数量上限。剪刀（`shears`）破坏这四种植物时，`grass` 和 `fern` 各掉落 1 个自身物品，`tall_grass` 掉落 2 个 `grass`，`large_fern` 掉落 2 个 `fern`，均不掉落小麦种子。

## Version Notes
只说明 Java 1.20.1 已有的小麦、胡萝卜、马铃薯与甜菜；当前来源含后续植物，本篇未纳入。作物数量与等待时长不作为保证。未取得来源修订号。

## Sources
- Minecraft Wiki: Farmland — https://minecraft.wiki/w/Farmland
- Minecraft Wiki: Light — https://minecraft.wiki/w/Block_light
- Minecraft Wiki: Tutorial:Crop farming — https://minecraft.wiki/w/Tutorial%3ACrop_farming
- Minecraft Wiki: Bone Meal — https://minecraft.wiki/w/Bonemeal
- Minecraft Wiki: Potato — https://minecraft.wiki/w/Potatoes
- Minecraft Wiki: Wheat Seeds — https://minecraft.wiki/w/Wheat_Seeds

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
