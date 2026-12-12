# 主世界群系生物分布、食物来源与线/钓鱼条件

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-12-09 |

## Search terms
主世界群系生物分布、食物来源与线/钓鱼条件 · 群系 · 生物群系 · 群系尺度 · 空间尺度 · 村庄 · 村庄间距 · 甘蔗 · sugar_cane · 雪原 · 积雪平原 · 积雪针叶林 · 针叶林 · 平原 · 森林 · 黑森林 · 黑暗森林 · 蘑菇 · 巨型蘑菇 · 蘑菇煲 · 冻河 · 河流 · 动物 · 狩猎 · 兔子 · 北极熊 · 鸡 · 牛 · 羊 · 猪 · 狐狸 · 甜浆果 · 甜浆果丛 · 草丛 · 小麦种子 · 干草块 · 蜘蛛 · 洞穴蜘蛛 · 蜘蛛网 · 线 · 羊毛 · 白羊毛 · white_wool · 钓鱼 · 鱼竿 · 洞穴 · 矿道 · 刷怪 · biome · village · spacing · 544 · snowy_plains · ice_spikes · snowy_taiga · taiga · plains · forest · dark_forest · red_mushroom · brown_mushroom · red_mushroom_block · brown_mushroom_block · mushroom_stew · frozen_river · river · rabbit · polar_bear · cow · sheep · pig · chicken · sweet_berry_bush · sweet_berries · hay_block · spider · cave_spider · cobweb · string · wool · fishing_rod · fishing · mineshaft

## passive-mob-biomes | 常见主世界群系的被动生物与自然食物分布

Java 1.20.1 中，不同主世界生物群系自然生成的被动生物与植物存在固定限制，拥有“动物”这一概念并不等于任意群系都会刷新家畜：

- **积雪平原（`snowy_plains`）与冰刺平原（`ice_spikes`）**：地表多覆盖雪层，**不自然生成**牛（`cow`）、羊（`sheep`）、猪（`pig`）或鸡（`chicken`），仅以较低权重生成兔子（`rabbit`）与北极熊（`polar_bear`），地表矮草（`grass`）也较稀少。若生成了雪原村庄，村庄建筑可能含干草块（`hay_block`）与农田，但并非每片雪原都有村庄。
- **积雪针叶林（`snowy_taiga`）与针叶林（`taiga`）**：自然生成甜浆果丛（`sweet_berry_bush`，处于第 2 或第 3 生长阶段时右键可采摘 `sweet_berries` 且保留植株，穿过浆果丛会受到接触伤害并减速），地表常见蕨（`fern` / `large_fern`，非剪刀破坏有 12.5% 基础概率掉落 `wheat_seeds`），并可自然生成狼（`wolf`）、狐狸（`fox`）、兔子及部分家畜（如针叶林中的猪、羊、鸡、牛，积雪针叶林权重偏低）。
- **平原（`plains` / `sunflower_plains`）、森林（`forest` / `birch_forest` / `dark_forest`）、热带草原（`savanna`）与草甸（`meadow`）**：自然生成常见家畜（`sheep`、`pig`、`chicken`、`cow`）与成片矮草/高草（破坏可掉落 `wheat_seeds`，见[作物生长与种子](knowledge:crop-farming#seeds)）；橡树（`oak_leaves`）与深色橡树（`dark_oak_leaves`）树叶凋落或非剪刀/非精准采集破坏有 0.5% 基础概率掉落 `apple`；村庄建筑常含干草块（`hay_block`，1 块可分解为 9 个 `wheat`）及农田作物。
- **黑暗森林（`dark_forest`）**：树冠密集导致林下局部光照较低，除上述橡树/深色橡树与被动生物外，自然生成巨型蘑菇（由 `red_mushroom_block`、`brown_mushroom_block` 与 `mushroom_stem` 构成）及林下地面蘑菇（`red_mushroom`、`brown_mushroom`）。非精准采集破坏 `red_mushroom_block` / `brown_mushroom_block` 每格有概率掉落 `0–2` 个对应小蘑菇（`mushroom_stem` 不掉落小蘑菇），两种小蘑菇与 `bowl` 可在 `2×2` 网格合成为 `mushroom_stew`（详见[蘑菇煲与炖菜机制](knowledge:food-and-hunger-values#stews-and-mushrooms)）。
- **河流（`river`）、冻河（`frozen_river`）与海洋（`ocean`）**：水体中自然生成鲑鱼（`salmon`）或鳕鱼（`cod`），水中与水底可见海带（`kelp`，熔炉烧制为 `dried_kelp`）。
- **被动生物上限与刷怪机制**：Java 1.20.1 中，被动生物周期性自然刷新受全局上限（`passive mob cap = 10`）与群系刷怪表共同限制；当已加载区块中已有足够数量的被动生物时，原地等待或反复在已探索的低刷怪群系（如 `snowy_plains`）内绕行不会持续补刷家畜，更多被动生物主要随新区块初次生成出现。[生物生成](https://minecraft.wiki/w/Spawn)、[积雪平原](https://minecraft.wiki/w/Snowy_Plains)、[甜浆果丛](https://minecraft.wiki/w/Sweet_Berry_Bush)。

## hostile-mob-spawning-and-string | 蜘蛛、线（string）的来源与刷怪空间条件

- **蜘蛛（`spider`）的刷怪空间与光照条件**：Java 1.20.1 中，普通敌对生物自然生成要求生成点方块光照为 `0`（夜间露天或未照明封闭区域）、距玩家球面距离至少 `24` 格且不超过 `128` 格；蜘蛛额外需要更宽的水平无遮挡空间（`3×1×3` 区域的中心格及四周至少 `2` 格净宽，高度 ≥ 1 格）。人工挖掘的 `1×2` 窄矿道、狭小避难坑或已插火把（方块光照 > 0）的通道**不满足**蜘蛛的生成条件。
- **自然洞穴与人工矿道的差异**：大型自然洞穴（如滴水石洞、繁茂洞穴、地下空腔）与废弃矿井（`mineshaft`）具有连续的暗区与宽阔地面，能够满足蜘蛛等敌对生物的空间与距离要求；在狭长、已照明的自挖矿道内折返不会触发洞内蜘蛛刷新。
- **线（`string`）的多种原版来源**：
  - 击杀蜘蛛（`spider`）或洞穴蜘蛛（`cave_spider`），掉落 `0–2` 个 `string`；
  - 破坏废弃矿井、要塞图书馆或林地府邸中的蜘蛛网（`cobweb`）：使用剑（`*_sword`）破坏掉落 `1` 个 `string`（剪刀破坏掉落 `cobweb` 方块本身）；
  - 丛林神庙绊线、地牢（刷怪笼房）箱子、废弃矿井矿车箱、沙漠神殿箱子等结构战利品中可出现 `string`；
  - 猫（`cat`，常见于村庄）死亡掉落 `0–2` 个 `string`。[蜘蛛](https://minecraft.wiki/w/Spider)、[线](https://minecraft.wiki/w/String)、[蜘蛛网](https://minecraft.wiki/w/Cobweb)。
- **线合成白色羊毛（`white_wool`）**：`4` 根 `string` 可在 `2×2` 随身合成网格（无需工作台）直接合成为 `1` 块 `white_wool`。该白色羊毛与羊剪毛/击杀得到的 `white_wool` 物品相同，可用于合成床（`3` 块同色羊毛 + `3` 块任意木板，见[床与睡眠](knowledge:beds-and-sleep#sleep-conditions)）。[羊毛](https://minecraft.wiki/w/Wool)。

## fishing-basics | 钓鱼的基本环境条件（Java 1.20.1）

- 鱼竿（`fishing_rod`）由 `3` 根木棍（`stick`）与 `2` 根线（`string`）合成。
- 浮漂落入水方块（包括在 `frozen_river` 破冰露出的水源格或人造水池）即可进入垂钓等待；不需要特定海洋群系即可钓出鳕鱼、鲑鱼、热带鱼、河豚及垃圾/宝藏表物品。
- 咬钩等待时间受露天与天气条件影响：Java 1.20.1 中，浮漂上方不直接受天空光照照射时，等待刻数增加（平均约翻倍）；露天且浮漂所在格正在下雨时，等待刻数缩短。宝藏类战利品还要求浮漂周围 `5×4×5` 区域满足开阔水域条件。[钓鱼](https://minecraft.wiki/w/Fishing)。

## spatial-scale | 主世界群系、村庄与沿岸植物的客观空间尺度（Java 1.20.1）

- **主世界群系水平跨度**：在 Java 1.20.1 默认多噪声参数下，单个主世界生物群系（如 `savanna`、`plains`、`forest`、`taiga`、`snowy_plains`）的典型水平跨度常在**数百格至上千格**量级；沿单一方向行进 `100–200` 格仍处于同一群系内属于正常分布。
- **村庄结构集间距（`villages`）**：原版 Java 1.20.1 中，村庄结构集网格参数为 `spacing = 34` 区块（`544` 格）、`separation = 8` 区块（`128` 格），且仅在允许生成村庄的群系（`plains`、`meadow`、`desert`、`savanna`、`snowy_plains`、`taiga`）内通过地形校验时才会实际生成。每个 `544×544` 格网格内最多尝试放置一次，且可能因群系不符或地形条件不满足而空缺，因此仅探索 `150–200` 格半径未遇到村庄属于常见现象。[村庄](https://minecraft.wiki/w/Village)、[结构集](https://minecraft.wiki/w/Structure_set)。
- **甘蔗（`sugar_cane`）的生成条件与稀疏性**：自然甘蔗仅在水平相邻四格存在水方块、含水方块或霜冰，且下方底座为泥土、草方块、沙子、红沙、灰化土、砂土、缠根泥土或泥巴的格点按区块随机生成；沙漠与沼泽的生成权重高于普通群系，普通河流与草原岸线呈稀疏点状分布，单段百米河岸未见自然甘蔗属于正常情况。[甘蔗](https://minecraft.wiki/w/Sugar_Cane)。
- **重生点距离与远距离探索的回退机制**：死亡后会返回最后一次有效设置的个人重生点（未设置、床被破坏或受阻时回到世界出生点），不会保留未设置重生点的远端探索前沿，见[床与重生点](knowledge:beds-and-sleep#respawn)。

## limits | 适用边界

- 以上描述的是原版 Java 1.20.1 的生成规则与物品来源条件，不代表当前已探索区域必定存在某群系、村庄、废弃矿井或实体；具体位置需以实际观测或空间记忆查询为准。
- 世界若采用自定义数据包、超平坦预设或模组修改刷怪表与群系生成，实际结果以当前服务器规则为准。

## Sources
- Minecraft Wiki: Spawn — https://minecraft.wiki/w/Spawn
- Minecraft Wiki: Snowy Plains — https://minecraft.wiki/w/Snowy_Plains
- Minecraft Wiki: Sweet Berry Bush — https://minecraft.wiki/w/Sweet_Berry_Bush
- Minecraft Wiki: Spider — https://minecraft.wiki/w/Spider
- Minecraft Wiki: String — https://minecraft.wiki/w/String
- Minecraft Wiki: Cobweb — https://minecraft.wiki/w/Cobweb
- Minecraft Wiki: Fishing — https://minecraft.wiki/w/Fishing

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
