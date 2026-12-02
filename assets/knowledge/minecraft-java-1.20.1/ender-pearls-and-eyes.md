# 末影珍珠、末影之眼与定位消耗

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-10-28 |

## Search terms
末影珍珠、末影之眼与定位消耗 · 末影珍珠 · 末影之眼 · 末影人 · 找要塞 · 猪灵交易 · 以物易物 · 金锭 · 牧师 · 烈焰粉 · ender pearl · eye of ender · ender_pearl · ender_eye · enderman · piglin · bartering · cleric · barter · gold_ingot · piglin_brute · zombified_piglin · 幼年猪灵 · baby piglin · 猪灵交换 · 末影 · 影珍 · 珍珠 · 影之 · 之眼 · 眼与 · 与定 · 定位 · 位消 · 消耗 · 影人 · 找要 · 要塞 · 猪灵 · 灵交 · 交易 · 以物 · 物易 · 易物 · 烈焰 · 焰粉 · 幼年 · 年猪 · 交换

## pearl-sources | 末影珍珠的掉落与交易来源

末影人死亡有机会掉落末影珍珠；普通成年猪灵的金锭交换产物中可能有珍珠；牧师村民升级到专家级时也可能开放珍珠交易。专家级是职业的第四级，Java 版并非每个专家级牧师都有该商品，已开放的商品遵循[村民交易与补货规则](knowledge:villagers-and-trading)。末影人在主世界、下界和末地都可能出现，下界诡异森林也有末影人生成。末影人会躲避多数投射物，受攻击或被玩家直视其脸可能转为敌对。[珍珠来源](https://minecraft.wiki/w/Ender_Pearls)、[牧师交易](https://minecraft.wiki/w/Trade)、[末影人](https://minecraft.wiki/w/Endermen)。

## piglin-bartering | 谁能交换、给什么以及金甲的边界

Java 1.20.1 的猪灵（`piglin`）以物易物（猪灵交换，`barter` / `bartering`）没有交易窗口或商品列表，不开启 `minecraft:merchant` 界面。空手交互不开窗口，也不触发交换。成年猪灵接受右键交付时会消耗 1 个 `gold_ingot` 放入副手。可拾取时，捡起地面掉落的 `gold_ingot` 也会触发交换。手持 `gold_ingot` 不会引猪灵跟随，地面可拾取的金制品掉落物会吸引它靠近。金粒（`gold_nugget`）、金矿石等都不触发交换。幼年猪灵（`baby` `piglin`）不接受右键交付的 `gold_ingot`，金锭不消耗。捡起地面金锭后会检视并保留，不返还物品。`piglin_brute` 和 `zombified_piglin` 均不交换。

成年猪灵正在检视物品，或受玩家攻击后处于约 400 游戏刻的冷却时，会拒绝右键交付。副手已有喜爱的物品，或冷却期内仍有攻击目标时，不捡地上的金锭。激怒或逃离 `zombified_piglin`、`zoglin`、灵魂火时，右键交付仍按检视与冷却条件判定。成年猪灵把金锭放在副手检视约 6 秒（120 游戏刻），随后从战利品表随机抽取一项，以掉落物实体（`item`）掷出，不直接存入玩家背包。固定次数内不保证出现 `ender_pearl`，其他产物也消耗金锭。至少穿一件金甲能避免普通猪灵因未穿金甲而主动攻击。攻击猪灵、打开受其看守的容器或破坏金相关方块仍可激怒它们，金甲不使猪灵蛮兵保持中立。[交换机制](https://minecraft.wiki/w/Barter)、[普通猪灵](https://minecraft.wiki/w/Piglin)、[蛮兵与金甲例外](https://minecraft.wiki/w/Tutorial%3ALooting_a_bastion_remnant)。

## eye-crafting-and-use | 末影之眼合成、烈焰粉与抛出定位

一根烈焰棒可合成两份烈焰粉，一颗末影珍珠与一份烈焰粉可合成一颗末影之眼。投掷末影珍珠会消耗该物品，并使玩家传送到落点，同时造成伤害。抛出的末影之眼用于主世界要塞定位，不传送玩家。它向附近要塞的入口区域飞行，不直接指向末地传送门房间；接近目标时会向地下移动。飞行方向不包含门房高度或可通行路线的信息。之眼在下界和末地不执行主世界要塞定位功能。[烈焰粉配方](https://minecraft.wiki/w/Blaze_Powder)、[之眼定位](https://minecraft.wiki/w/Eye_of_ender)、[珍珠使用](https://minecraft.wiki/w/Ender_Pearls)。

## supply-and-diagnosis | 末影之眼破碎、掉落与门框消耗

每次抛出末影之眼都有 20% 概率破碎；未破碎的眼会掉落成物品实体，被拾取后回到背包。抛眼破碎与填入门框均会消耗眼，但属于不同机制。末地门环有十二个框架，天然生成时可能已有部分框架带眼；每个空框消耗一颗末影之眼，已嵌入的眼无法取回。全部有效框架带眼时，门环内部生成传送门方块。定位目标是要塞入口区域，传送门房是要塞内的另一个结构部分。[破碎与框架](https://minecraft.wiki/w/Eye_of_ender)、[定位机制](https://www.minecraft.net/tr-tr/article/stronghold)、[传送门](knowledge:portals-and-dimensions)。

## Version Notes
限定 Java 1.20.1 的常规获取与定位机制；不包含后续试炼密室珍珠来源、猪灵新物品及交易重平衡。来源当前猪灵交换表包含后续新增项，本篇未收录 1.20.1 的精确交换概率。专家级牧师的珍珠商品存在个体差异。未取得来源修订号。

## Sources
- Minecraft Wiki: Ender Pearl — https://minecraft.wiki/w/Ender_Pearls
- Minecraft Wiki: Enderman — https://minecraft.wiki/w/Endermen
- Minecraft Wiki: Trading / Cleric — https://minecraft.wiki/w/Trade
- Minecraft Wiki: Bartering — https://minecraft.wiki/w/Barter
- Minecraft Wiki: Piglin — https://minecraft.wiki/w/Piglin
- Minecraft Wiki: Tutorial:Looting a bastion remnant — https://minecraft.wiki/w/Tutorial%3ALooting_a_bastion_remnant
- Minecraft Wiki: Blaze Powder — https://minecraft.wiki/w/Blaze_Powder
- Minecraft Wiki: Eye of Ender — https://minecraft.wiki/w/Eye_of_ender
- Minecraft.net: Stronghold — https://www.minecraft.net/tr-tr/article/stronghold
- Mojang Java 1.20.1 server: `Piglin`, `PiglinAi` and `gameplay/piglin_bartering` — https://piston-data.mojang.com/v1/objects/84194a2f286ef7c14ed7ce0090dba59902951553/server.jar

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
