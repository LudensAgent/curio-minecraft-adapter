# 下界群系、环境规则与传送门连接

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-10-28 |

## Search terms
下界群系、环境规则与传送门连接 · 下界探索 · 下界生存 · 下界群系 · 下界地形 · 生物群系 · 群系分布 · 群系尺度 · 回程 · 回主世界 · 诡异森林 · 绯红森林 · 灵魂沙峡谷 · 玄武岩三角洲 · nether · biome · nether_wastes · nether wastes · warped_forest · warped forest · warped_nylium · warped_stem · crimson_forest · crimson forest · soul_sand_valley · soul sand valley · basalt_deltas · basalt deltas · 下界 · 界群 · 群系 · 环境 · 境规 · 规则 · 则与 · 与传 · 传送 · 送门 · 门连 · 连接 · 界探 · 探索 · 界生 · 生存 · 界地 · 地形 · 回主 · 主世 · 世界 · 诡异 · 异森 · 森林 · 绯红 · 红森 · 灵魂 · 魂沙 · 沙峡 · 峡谷 · 玄武 · 武岩 · 岩三 · 三角 · 角洲

## terrain-and-biomes | 下界群系、空间尺度与地形特征

Java 1.20.1 的下界由多噪声参数（温度、湿度等）在水平面上连续划分出 5 种群系，没有固定方位或围绕传送门原点必出的分布保证：

- **下界荒地（`nether_wastes`）**：大片 `netherrack`、熔岩海与裸露的下界石英/下界金矿。
- **诡异森林（`warped_forest`）**：青蓝色地表 `warped_nylium`、巨大诡异菌（`warped_stem`、`warped_wart_block`、`shroomlight`），大型菌类可能遮挡视线；其敌对生物生成池中仅含末影人（权重详见[末影珍珠与末影人生成](knowledge:ender-pearls-and-eyes)）。
- **绯红森林（`crimson_forest`）**：暗红色地表 `crimson_nylium`、巨大绯红菌（`crimson_stem`、`nether_wart_block`、`shroomlight`）。
- **灵魂沙峡谷（`soul_sand_valley`）**：同时存在 `soul_sand` 与 `soul_soil`、玄武岩柱与化石骨块；`soul_soil` 没有 `soul_sand` 的减速效果。
- **玄武岩三角洲（`basalt_deltas`）**：地势破碎，`basalt`、`blackstone`、`magma_block` 与密集小熔岩池交错。

**群系空间尺度与边界**：在 Java 1.20.1 默认多噪声参数下，单个下界生物群系的典型水平跨度通常在**约 100 至数百格**量级（部分连续区域可达数百格以上），因此沿单一方向行进数十格仍处于同一群系内属于正常分布。地形常被熔岩海、深谷或陡峭落差隔断；生物群系与[下界要塞](knowledge:blazes-and-fortresses)、堡垒遗迹属于彼此独立的生成机制。[官方群系介绍](https://www.minecraft.net/en-us/article/around-block--nether-wastes)、[下界群系分布](https://minecraft.wiki/w/The_Nether#Biomes)、[玄武岩三角洲](https://minecraft.wiki/w/Basalt_delta)、[灵魂土](https://minecraft.wiki/w/Soul_soil)。

## dimension-rules | 下界水桶放水蒸发、床爆炸与重生条件

在下界用普通水桶放水时，水会蒸发，无法形成地面水源；炼药锅里的水属于例外。在下界尝试用床睡眠会引发爆炸，床不能设置下界重生点。有足够充能且已被设为个人重生点的重生锚可供下界重生。下界岩内部可能存在熔岩，方块被挖开后熔岩会流入空出的空间；熔岩在下界的流动速度比主世界快。火焰、熔岩、摔落和生物攻击具有不同的伤害机制。[下界规则](https://minecraft.wiki/w/The_Nether)、[床与重生](knowledge:beds-and-sleep)。

## navigation-and-return | 坐标比例与传送门配对

主世界与下界的水平坐标按八比一换算：从主世界进入下界时 X、Z 除以八，反向时乘八；Y 不按该比例缩放。换算结果是出口搜索的目标位置。游戏会搜索目标附近已有的有效门，找不到才尝试生成新门；高度、相邻传送门和可放置地形都可能改变实际配对，因此往返不一定连接同一对门。火球等影响可能让门内传送区域熄灭，保留下界门框架；只有框架、没有有效门面时无法通过该门传送。[配对与生成](https://minecraft.wiki/w/Nether_Portal)、[传送门概览](knowledge:portals-and-dimensions)。

## Version Notes
只收录 Java 1.20.1 已有的下界群系与维度规则；排除后续干恶魂等内容和 1.20.3 才加入的传送门延迟游戏规则。未取得来源修订号。

## Sources
- Minecraft.net: Around the Block: Nether Wastes — https://www.minecraft.net/en-us/article/around-block--nether-wastes
- Minecraft Wiki: The Nether — https://minecraft.wiki/w/The_Nether
- Minecraft Wiki: Basalt Deltas — https://minecraft.wiki/w/Basalt_delta
- Minecraft Wiki: Soul Soil — https://minecraft.wiki/w/Soul_soil
- Minecraft Wiki: Nether Portal — https://minecraft.wiki/w/Nether_Portal

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
