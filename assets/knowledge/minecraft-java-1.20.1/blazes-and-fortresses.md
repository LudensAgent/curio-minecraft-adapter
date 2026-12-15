# 下界要塞、烈焰人和烈焰棒

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-11-11 |

## Search terms
下界要塞、烈焰人和烈焰棒 · 下界要塞 · 找下界要塞 · 下界要塞位置 · 下界要塞分布 · 下界要塞生成 · 结构区域 · nether_complexes · 下界堡垒 · 要塞 · 猪灵堡垒 · 堡垒遗迹 · 烈焰人 · 烈焰棒 · 烈焰粉 · 烈焰人刷怪笼 · 抗火 · nether fortress · bastion remnant · blaze · blaze_rod · blaze_powder · spawner · 桥墩 · 支柱 · 砖栏 · 下界砖栅栏 · 走廊 · 刷怪笼平台 · 楼梯 · nether_bricks · nether_brick_fence · 要塞箱子 · 要塞宝箱 · 战利品箱 · nether_bridge · fortress chest · chest loot · 马铠 · 鞍 · 肋骨纹饰 · ender_pearl · 末影珍珠 · 下界 · 界要 · 烈焰 · 焰人 · 人和 · 和烈 · 焰棒 · 找下 · 塞位 · 位置 · 塞分 · 分布 · 塞生 · 生成 · 结构 · 构区 · 区域 · 界堡 · 堡垒 · 猪灵 · 灵堡 · 垒遗 · 遗迹 · 焰粉 · 人刷 · 刷怪 · 怪笼 · 界砖 · 砖栅 · 栅栏 · 笼平 · 平台 · 塞箱 · 箱子 · 塞宝 · 宝箱 · 战利 · 利品 · 品箱 · 肋骨 · 骨纹 · 纹饰 · 末影 · 影珍 · 珍珠

## structures | 下界要塞与堡垒遗迹不同

下界要塞主要由暗红色下界砖组成，常有长桥、走廊、支柱、下界疣区域和烈焰人刷怪笼；可以生成在所有下界群系，部分结构可能埋在下界岩中。堡垒遗迹俗称猪灵堡垒，主要是黑石建筑，关联猪灵、猪灵蛮兵和不同类型的战利品，不是烈焰人的生成结构。宝箱和下界疣并非下界要塞独有的特征。下界要塞的桥面与走廊存在高低差，内部还可能出现凋灵骷髅等生物。[下界要塞](https://minecraft.wiki/w/Nether_fortress)、[结构区别](https://minecraft.wiki/w/Generated_structure)。

## generation | 下界要塞的生成位置、区域间距与埋藏

Java 版把下界划分成 432×432 格（27×27 区块）的区域，每个区域里最多生成下界要塞或堡垒遗迹中的一个，两种结构不会出现在同一区域。结构集 `nether_complexes` 的间距为 27 区块、间隔为 4 区块：每个区域南侧和东侧边缘各有 4 区块不放置生成尝试，可用范围为 368×368 格（23×23 区块），因此相邻两次生成尝试之间的距离不固定，平均间隔为 27 区块。每次尝试生成下界要塞的概率是 2/5，其余为堡垒遗迹；自 1.18.2 起，落在玄武岩三角洲的堡垒遗迹尝试会改为生成下界要塞，所以下界要塞在玄武岩三角洲相对更常见。下界要塞可以出现在所有下界群系。

生成从所选区块内区块坐标 (11, ~, 11) 处的一个四向十字路口开始，向外接出桥、走廊、楼梯、房间和刷怪笼平台等组件：室外部分最多包含五个普通四向十字路口、四个拱形四向十字路口、四个小房间和两个烈焰人刷怪笼平台；室内部分最多包含五个四向十字路口、二十个转角、三段向下的楼梯、两个三向路口和两个通往下界疣花园的楼梯房间。桥由支柱支撑，支柱向下延伸到地面，常伸进熔岩海。下界要塞可以整体或部分埋在下界岩中：内部通道是空的，外部桥段穿过岩体时看起来像隧道；结构被截断处不会清除地形，隧道可能止于一面下界岩墙。末影之眼指向的是主世界的要塞（stronghold），与下界要塞的位置无关，见[末影之眼](knowledge:ender-pearls-and-eyes)。[下界要塞](https://minecraft.wiki/w/Nether_fortress)、[结构集](https://minecraft.wiki/w/Structure_set)。

## spawning | 烈焰人自然生成与刷怪笼条件

烈焰人既能按下界要塞结构的规则自然生成，也能由要塞里的烈焰人刷怪笼生成。Java 1.20.1 中烈焰人生成允许的光照上限是 11。普通刷怪笼要求玩家位于附近的激活范围内，通常为 16 格，还要有符合对应生物条件的空间。距离、光照、空间、附近已有生物数量和难度都会影响生成。和平难度不会正常生成烈焰人；刷怪笼内部的旋转动画不代表生成条件全部满足。刷怪笼被破坏后，该笼不再生成生物，但不改变下界要塞中的自然生成规则。[烈焰人生成](https://minecraft.wiki/w/Blazes)、[刷怪笼条件](https://minecraft.wiki/w/Mob_spawner)。

## combat-and-drops | 烈焰人火球、防护与烈焰棒掉落

烈焰人会发射小火球，也能近身攻击。举起且朝向来袭方向的盾牌能挡住小火球，不能抵消脚下的火或熔岩。烈焰人免疫火焰伤害，但弓箭的直接命中仍可造成伤害。抗火效果抵御火焰和熔岩伤害，不消除近战或摔落伤害。烈焰棒只在玩家或驯服的狼击杀时有机会掉落；一次击杀可能没有掉落，抢夺会影响掉落数量。掉落的烈焰棒以物品实体存在，被拾取后才进入背包。烈焰棒可加工成烈焰粉，后者用于[末影之眼](knowledge:ender-pearls-and-eyes)和酿造。[盾牌](https://minecraft.wiki/w/Shield)、[抗火](https://minecraft.wiki/w/Fire_Resistance)、[棒的掉落](https://minecraft.wiki/w/Blaze_rod)、[官方用途说明](https://www.minecraft.net/en-us/article/meet-blaze)。

## layout | 下界要塞各组件的几何结构与高度关系

- **桥墩与支柱**：桥段和路口底部的支柱由实心下界砖（`nether_bricks`）构成，从桥体底部向下延伸，遇到不可替换的地形或达到生成下限时停止，可伸入熔岩海。支柱内没有通道，可通行的桥面位于桥体上方。
- **室外桥段与路口**：标准直桥全宽 5 格，中央通行面宽 3 格，两侧各有一排高出桥面 1 格的下界砖矮护墙，部分位置嵌有下界砖栅栏。普通十字路口和带拱形门洞的四向路口均与相接桥段等高。后者以四角砖柱和门洞上方的砖梁、栅栏围出四个开口，中央上方敞开。室外通道可部分埋入下界岩，也可能被下界岩或玄武岩阻隔。
- **室内走廊与窗户**：标准直廊由下界砖围合，内部宽 3 格、净高 4 格。外宽 5 格，含两层地板和一层顶板共高 7 格。两侧墙上间隔排列宽 1 格、高 2 格的下界砖栅栏（`nether_brick_fence`）窗格，窗格底边与地板表面之间相隔 1 格。带栅栏装饰的入口房连接室外桥段与室内走廊，楼梯组件连接不同高度的通道。
- **烈焰人刷怪笼平台**：这一室外组件接在桥段或路口出口，入口的三层砖台阶通向高出相接桥面 3 格的露天下界砖平台。两侧和后缘有下界砖栅栏护栏，台阶一端开口。平台中央固定生成一个烈焰人刷怪笼（`spawner`）。
- **下界疣楼梯房与熔岩井房**：下界疣楼梯房的下界砖楼梯连接高差 8 格的上下层走廊，楼梯底部两侧各有一块 2×5 格的灵魂沙种植床和其上的下界疣。熔岩井位于连接桥段与走廊的入口房中央，井口为 1×1 格，井口有一格熔岩源，下方为竖井。室内走廊的左转和右转组件各有 1/3 的概率在角落生成战利品箱。

## chest-loot | 下界要塞战利品箱掉落表（`nether_bridge`）

Java 1.20.1 下界要塞室内走廊角落箱子使用原版战利品表 `minecraft:chests/nether_bridge`：

- **主奖池**（每次开箱随机抽取 `2–4` 次）：`diamond`（1–3）、`iron_ingot`（1–5）、`gold_ingot`（1–3）、`golden_sword`（1）、`golden_chestplate`（1）、`flint_and_steel`（1）、`nether_wart`（3–7）、`saddle`（1）、`golden_horse_armor`（1）、`iron_horse_armor`（1）、`diamond_horse_armor`（1）、`obsidian`（2–4）。
- **锻造模板附加池**：`rib_armor_trim_smithing_template`（肋骨盔甲纹饰锻造模板，每箱 `1/15` 概率产出 1 个）。
- **明确不含的物品**：`chests/nether_bridge` 战利品表**不包含** `ender_pearl`（末影珍珠）、`blaze_rod`（烈焰棒）或 `ancient_debris`（远古残骸）。末影珍珠的原版获取渠道见[末影珍珠、末影之眼与定位消耗](knowledge:ender-pearls-and-eyes)。

## Version Notes
限定 Java 1.20.1 的常规要塞、烈焰人、刷怪笼与掉落规则；不引入试炼刷怪笼或后续新增生物。要塞可出现在所有下界群系，不能混同于堡垒遗迹的群系限制。未取得来源修订号。

## Sources
- Minecraft Wiki: Nether Fortress — https://minecraft.wiki/w/Nether_fortress
- Minecraft Wiki: Structure — https://minecraft.wiki/w/Generated_structure
- Minecraft Wiki: Blaze — https://minecraft.wiki/w/Blazes
- Minecraft Wiki: Monster Spawner — https://minecraft.wiki/w/Mob_spawner
- Minecraft Wiki: Shield — https://minecraft.wiki/w/Shield
- Minecraft Wiki: Fire Resistance — https://minecraft.wiki/w/Fire_Resistance
- Minecraft Wiki: Blaze Rod — https://minecraft.wiki/w/Blaze_rod
- Minecraft.net: Meet the Blaze — https://www.minecraft.net/en-us/article/meet-blaze
- Minecraft Wiki: Structure set — https://minecraft.wiki/w/Structure_set
- Mojang Java 1.20.1 server: `NetherFortressPieces` and `StructurePiece` — https://piston-data.mojang.com/v1/objects/84194a2f286ef7c14ed7ce0090dba59902951553/server.jar
- Vanilla Java 1.20.1: chests/nether_bridge — https://github.com/misode/mcmeta/blob/1.20.1-data/data/minecraft/loot_tables/chests/nether_bridge.json

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
