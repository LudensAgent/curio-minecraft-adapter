# 光照、防刷怪规则与细雪冻伤（Java 1.20.1）

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-12-06 |

## Search terms
光照、防刷怪规则与细雪冻伤 · 光照 · 亮度 · 火把 · 灯笼 · 萤石 · 刷怪 · 防刷怪 · 半砖 · 台阶 · 地毯 · 玻璃 · 树叶 · 细雪 · 冻伤 · 皮革靴 · light · block_light · sky_light · torch · lantern · glowstone · spawn_proofing · slab · carpet · powder_snow · freezing · leather_boots

## block-light-and-spawning | Java 1.20.1 的方块光照与怪物生成门槛

- Java 1.20.1 中，普通主世界敌对生物的自然生成要求生成格的**方块光照（`block_light`）严格等于 `0`**（且天空光照在夜间或封闭室内不足以阻止刷怪）。只要某格的方块光照 ≥ `1`，普通主世界敌对生物即无法在该格自然生成（刷怪笼、袭击或史莱姆区块等特殊来源除外）。
- 光源的方块光照按曼哈顿距离每移动 `1` 格衰减 `1` 级：火把（`torch`）为 `14`、灵魂火把（`soul_torch`）为 `10`、灯笼（`lantern`）、萤石（`glowstone`）、菌光体（`shroomlight`）、海晶灯（`sea_lantern`）与南瓜灯（`jack_o_lantern`）均为 `15`，红石火把为 `7`。
- 因此，一枝插在平地上的普通火把可使水平曼哈顿距离 `13` 格内的地面方块光照 ≥ `1`；沿轴向直线放置火把时，相邻火把中心间距超过 `26` 格、或存在高差与墙体遮挡时，中间会出现方块光照为 `0` 的暗格。屋顶上方若为完整不透明方块且未照明，夜间同样满足方块光照 `0` 的刷怪条件。[光照](https://minecraft.wiki/w/Light)、[生物生成](https://minecraft.wiki/w/Spawn)。

## non-spawnable-surfaces | 不可自然刷怪的方块表面

- 常规陆地敌对生物需要下方为**上表面完整的实心不透明方块**（如泥土、石头、木板、上半砖、倒置楼梯）且上方空间满足碰撞箱高度。
- 以下表面在原版 Java 1.20.1 中**不会**自然生成普通敌对生物：下半砖（`bottom` slab）、正放的完整地毯（`*_carpet`）、玻璃（`glass` / `*_stained_glass`）、树叶（`*_leaves`）、基岩（`bedrock`）、按钮/压力板/红石粉/铁轨覆盖格，以及非固体方块。
- 敌对生物的自然生成球面距离规则为：以玩家为中心，距离小于 `24` 格的区域不会自然刷怪，距离超过 `128` 格的普通敌对生物会立即消失。[生物生成](https://minecraft.wiki/w/Spawn)。

## powder-snow | 细雪（powder_snow）与冻伤机制

- **分布与外观**：细雪（`powder_snow`）自然成片生成于积雪山坡（`snowy_slopes`）与雪林（`grove`）等寒冷山地群系，外观接近雪块但纹理略显柔和，且**没有常规碰撞箱**。
- **陷入与冻伤**：未穿戴任何皮革护甲的生物踏入细雪会下陷并大幅减速，无法正常跳跃；在细雪中停留约 `7` 秒（`140` 游戏刻）后开始进入冻伤状态，此后每 `2` 秒受到 `1` 点（半颗心）无视普通护甲的冻伤伤害。
- **皮革护甲与工具交互**：穿戴任意一件皮革护甲即可阻止冻伤伤害累积；穿戴**皮革靴子（`leather_boots`）**时可在细雪表面正常行走与上下攀爬而不会下陷。使用空桶（`bucket`）右键细雪可直接将其装入桶中变为 `powder_snow_bucket` 并清除该格；普通工具或徒手破坏细雪不会掉落细雪方块。[细雪](https://minecraft.wiki/w/Powder_Snow)。

## limits | 适用边界

- 刷怪笼（`spawner`）、下界/末地部分生物以及史莱姆区块拥有独立于普通主世界光照 `0` 规则的特殊生成条件。
- 细雪在积雪平原（`snowy_plains`）平地上通常不自然成片生成，但相邻的积雪山坡或雪林边缘可能存在细雪带。

## Sources
- Minecraft Wiki: Light — https://minecraft.wiki/w/Light
- Minecraft Wiki: Spawn — https://minecraft.wiki/w/Spawn
- Minecraft Wiki: Powder Snow — https://minecraft.wiki/w/Powder_Snow

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
