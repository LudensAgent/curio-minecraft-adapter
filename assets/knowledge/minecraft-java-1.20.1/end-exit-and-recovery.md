# 末影龙死亡、退出传送门与死亡掉落物

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-10-28 |

## Search terms
末影龙死亡、退出传送门与死亡掉落物 · 解放末地 · 击败末影龙 · 末地返回 · 退出传送门 · 返回主世界 · 终末之诗 · 末地折跃门 · 末地外岛 · 外岛 · 末地城 · 末地船 · 末地高地 · 末地中型岛屿 · 鞘翅 · 潜影贝 · 紫珀块 · 末地死亡 · 捡回装备 · 掉落物消失 · exit_portal · end_gateway · end_city · end_highlands · end_midlands · small_end_islands · end_barrens · elytra · shulker · purpur_block · end_stone_bricks · credits · item_despawn · 末影 · 影龙 · 龙死 · 死亡 · 退出 · 出传 · 传送 · 送门 · 门与 · 与死 · 亡掉 · 掉落 · 落物 · 解放 · 放末 · 末地 · 击败 · 败末 · 地返 · 返回 · 回主 · 主世 · 世界 · 终末 · 末之 · 之诗 · 地折 · 折跃 · 跃门 · 外岛 · 地城 · 地船 · 高地 · 鞘翅 · 潜影 · 紫珀 · 地死 · 捡回 · 回装 · 装备 · 物消 · 消失

## victory-evidence | 末影龙死亡与解放末地进度

末影龙正常死亡时会出现升空分解动画和经验球，战斗结束后中央退出门面激活。Java 版“解放末地”进度与击杀归属相关，多人参与同一场战斗不保证每位玩家都会获得该进度。龙飞离可见范围或 Boss 血条暂时消失与龙死亡属于不同状态；水晶被破坏也不会直接结束战斗。首次击败末影龙后会生成龙蛋，之后复战不会每次再生成一枚。

来源：[战斗结束的死亡表现](https://minecraft.wiki/w/Tutorial%3ACombat)、[末影龙进度与战斗规则](https://minecraft.wiki/w/Ender_dragon)、[退出门生成](https://minecraft.wiki/w/Exit_portal)。

## exit-portal | 末影龙死亡后的退出门：返回主世界或个人重生点

主岛中央的基岩结构是末地的主要退出门，龙被击败后其中出现有效门面，玩家触碰门面即可离开；基岩框架本身没有同样的传送效果。首次使用通常显示终末之诗与制作人员名单，结束或跳过后回到有效个人重生点，常见情况是主世界的床。若个人重生点是下界的有效重生锚，也可能返回下界；未设置或重生位置失效时，则回到世界出生点附近。退出目标不由原要塞门房的位置决定。离开末地不会自动重置末地。

来源：[退出门](https://minecraft.wiki/w/Exit_portal)、[末地门方块的返回目标](https://minecraft.wiki/w/End_portal_%28block%29)、[制作人员名单](https://minecraft.wiki/w/Credit_sequence)。

## end-gateways | 折跃门与主退出门的区别

每击败一次末影龙，主岛边缘（距中心约 96 格圆周上）才会新增 1 座由小型基岩框包围的末地折跃门，最多累计生成 20 座；首次击杀末影龙后主岛上仅有 1 座折跃门。它在末地内传送，与主世界之间的维度传送无关。主岛折跃门与外岛对应的出口折跃门连通，反复进入同一座主岛折跃门会到达同一处外岛出口；外岛上随机生成的天然折跃门均通向主岛出生黑曜石平台 `(100, 49, 0)` 附近，不会通往其他外岛。折跃门中间门块的开口只有一格高，站立玩家的碰撞体积无法直接通过；末影珍珠命中门块，或玩家以游泳、爬行姿态接触门块，可触发其传送。未命中门块的珍珠不会触发折跃门传送，可能落向旁边地面或虚空。

来源：[末地折跃门](https://minecraft.wiki/w/End_gateway)、[外岛与进入折跃门的方法](https://minecraft.wiki/w/The_End)。

## outer-islands-and-end-cities | 外岛群系、末地城与末地船

末地外岛位于距主岛中心 `(0, 0)` 约 1000 格以外的空域，由离散岛屿与虚空间隙组成，常见生物群系包括末地高地（`end_highlands`）、末地中型岛屿（`end_midlands`）、末地小型岛屿（`small_end_islands`）与末地荒地（`end_barrens`）。末地城仅在 `end_highlands` 与 `end_midlands` 群系中生成（依赖足够宽阔且较高的岛面地形，`small_end_islands` 与 `end_barrens` 不生成末地城），按约 20×20 区块（约 320 格间距）的稀疏网格分布，因此单个落脚外岛上未必存在末地城。末地城主体由末地石砖（`end_stone_bricks`）、紫珀块（`purpur_block` / `purpur_pillar`）与末地烛（`end_rod`）构成，并生成附着在方块表面的潜影贝（`shulker`）；潜影贝发射的追踪潜影弹命中后会造成伤害并附加 10 秒漂浮（Levitation）效果。部分末地城旁会附属生成浮空的末地船（并非每座末地城均有末地船），船舱展示框内固定存放 1 对鞘翅（`elytra`）。

来源：[末地城](https://minecraft.wiki/w/End_City)、[末地生物群系](https://minecraft.wiki/w/The_End#Biomes)、[潜影贝](https://minecraft.wiki/w/Shulker)。

## death-and-items | 死亡掉落与回收边界

默认不保留物品的生存世界中，死亡会使背包物资掉在死亡附近；keepInventory 等规则会改变这一结果。普通掉落物累计经过六千游戏刻的实体运算后消失，相当于游戏钟表的六小时，正常 20 TPS 约五现实分钟，但只在所在区块进行实体运算时计时；区块卸载或停止实体运算会暂停该计时。时间跳过不等于物品经历了相同刻数。其他玩家与区块加载安排可能使死亡位置继续运算，因此离开末地不一定暂停掉落物计时。火、岩浆、爆炸或坠入虚空还能使物品提前损毁。尚在地面存在的物品实体与背包库存属于不同状态，拾取会将物品转入背包。

来源：[掉落物计时与环境损毁](https://minecraft.wiki/w/Item_%28entity%29)、[Mojang 的死亡与重生说明](https://www.minecraft.net/en-us/article/spawning-and-dying)。重生点机制见[传送门与维度](knowledge:portals-and-dimensions)。

## Version Notes
适用于原版 Java 1.20.1；个人重生点、keepInventory 和区块实体运算会影响传送目标与死亡物品状态。不采用后续版本的物品或传送规则。

## Sources
- Minecraft Wiki: Tutorial: Combat — https://minecraft.wiki/w/Tutorial%3ACombat
- Minecraft Wiki: Ender Dragon — https://minecraft.wiki/w/Ender_dragon
- Minecraft Wiki: End Podium / Exit portal — https://minecraft.wiki/w/Exit_portal
- Minecraft Wiki: End Portal (block) — https://minecraft.wiki/w/End_portal_%28block%29
- Minecraft Wiki: Credit sequence — https://minecraft.wiki/w/Credit_sequence
- Minecraft Wiki: End Gateway — https://minecraft.wiki/w/End_gateway
- Minecraft Wiki: The End — https://minecraft.wiki/w/The_End
- Minecraft Wiki: End City — https://minecraft.wiki/w/End_City
- Minecraft Wiki: Shulker — https://minecraft.wiki/w/Shulker
- Minecraft Wiki: Item (entity) — https://minecraft.wiki/w/Item_%28entity%29
- Minecraft: Spawning and dying in Minecraft — https://www.minecraft.net/en-us/article/spawning-and-dying

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
