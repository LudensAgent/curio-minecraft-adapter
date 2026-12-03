# 工具、护甲、盾、弓与桶

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-10-28 |

## Search terms
工具、护甲、盾、弓与桶 · 装备准备 · 装备材料 · 铁套 · 钻石镐 · 铁镐 · 盾牌 · 弓箭 · 水桶 · 远行补给 · equipment · supplies · iron armor · diamond pickaxe · shield · bow · bucket · 钻石套 · 钻石甲 · 钻石护甲 · 下界合金套 · 铁甲 · 金靴 · 护甲值 · 护甲韧性 · 装备耐久 · diamond armor · netherite armor · golden boots · armor points · armor toughness · diamond_helmet · diamond_chestplate · diamond_leggings · diamond_boots · 工具 · 护甲 · 盾 · 弓与 · 与桶 · 装备 · 备准 · 准备 · 备材 · 材料 · 钻石 · 石镐 · 远行 · 行补 · 补给 · 石套 · 石甲 · 石护 · 下界 · 界合 · 合金 · 金套 · 甲值 · 甲韧 · 韧性 · 备耐 · 耐久

## tools-and-armor | 工具等级与防护的材料成本

铁镐由铁锭和木棍制成，能采收钻石矿石；钻石镐需要三颗钻石和两根木棍，能采收黑曜石。铁镐破坏黑曜石不会得到黑曜石物品，金镐的挖掘速度也不改变其采收等级。黑曜石还可由水接触熔岩源形成，这一液体反应不需要镐，见[黑曜石与下界门](knowledge:obsidian-and-portal-building)。整套铁甲的合成原料合计二十四铁锭，整套钻石甲合计二十四钻石；头、胸、腿、脚部装备分别提供防护，单件护甲的效果不依赖集齐整套。工具和护甲使用时会损耗耐久。装备也可能作为结构战利品或合适村民的交易商品出现。

来源：[镐与采收](https://minecraft.wiki/w/Pickaxe)、[护甲](https://minecraft.wiki/w/Armor)。

## armor-values-and-mitigation | 护甲数值、韧性与耐久

原版 Java 1.20.1 按穿在对应栏位的部件累加护甲值（armor points）和护甲韧性（armor toughness）。表中的护甲值和基础耐久度按头盔 / 胸甲 / 护腿 / 靴子排列，括号内为四件合计。装备耐久（durability）按部件独立消耗。

铁甲使用铁锭，钻石甲使用钻石，每件所需的合成材料数量为头盔 5 / 胸甲 8 / 护腿 7 / 靴子 4，合计 24。

| 材料（物品 ID 前缀） | 护甲值（头 / 胸 / 腿 / 脚及合计） | 护甲韧性（每件 / 整套） | 击退抗性（每件 / 整套） | 基础耐久度（头 / 胸 / 腿 / 脚及合计） |
| --- | --- | --- | --- | --- |
| 皮革（`leather_*`） | 1 / 3 / 2 / 1（7） | 0 / 0 | 0 / 0 | 55 / 80 / 75 / 65（275） |
| 金质（`golden_*`） | 2 / 5 / 3 / 1（11） | 0 / 0 | 0 / 0 | 77 / 112 / 105 / 91（385） |
| 锁链（`chainmail_*`） | 2 / 5 / 4 / 1（12） | 0 / 0 | 0 / 0 | 165 / 240 / 225 / 195（825） |
| 铁质（铁甲，`iron_*`） | 2 / 6 / 5 / 2（15） | 0 / 0 | 0 / 0 | 165 / 240 / 225 / 195（825） |
| 钻石（钻石套，`diamond_*`） | 3 / 8 / 6 / 3（20） | 2 / 8 | 0 / 0 | 363 / 528 / 495 / 429（1815） |
| 下界合金（下界合金套，`netherite_*`） | 3 / 8 / 6 / 3（20） | 3 / 12 | 1 / 4 | 407 / 592 / 555 / 481（2035） |

击退抗性使用物品提示中的点数。下界合金每件的 1 点对应 0.1 属性值，四件合计 0.4，可使受该属性影响的击退强度降低 40%。

钻石甲（钻石护甲，diamond armor）的四个部件依次为 `diamond_helmet`、`diamond_chestplate`、`diamond_leggings` 和 `diamond_boots`。下界合金护甲（netherite armor）各部件的锻造台升级配方使用同部位的钻石护甲、一个下界合金升级锻造模板和一个下界合金锭。工作台没有直接合成下界合金护甲的配方。

海龟壳（`turtle_helmet`）占用头部栏，护甲值为 2，基础耐久度为 275。鞘翅（`elytra`）占用胸部栏，护甲值为 0，基础耐久度为 432。两者的护甲韧性和击退抗性均为 0。

未附魔护甲可以减免普通近战攻击、箭矢和爆炸等伤害。以下公式中的单次伤害是护甲减免前的伤害点数，2 点等于一颗心。

`减伤比例 = min(20, max(护甲值 / 5, 护甲值 - 4 × 单次伤害 / (护甲韧性 + 8))) × 4%`

护甲值相同时，单次伤害越高，减伤比例越低，直到达到公式下限。护甲韧性为 0 时下降最快，较高的韧性会减缓下降。以 10 点伤害为例，整套铁甲减免 40%，整套钻石甲减免 70%。护甲的剩余耐久度大于 0 时，护甲值和韧性保持不变。某件护甲的耐久降至 0 时，该件损坏，其属性加成消失。

摔落、溺水、饥饿和虚空伤害均绕过基础护甲。火焰接触与持续燃烧的伤害类型见[火焰、着火与灭火](knowledge:fire-and-burning)。摔落与附魔的减伤规则分别见[摔落伤害](knowledge:fall-damage)和[附魔、修理与附魔移除](knowledge:enchanting-and-repair)。金靴（golden boots）属于猪灵可识别的金质护甲，相关条件见[下界敌对生物](knowledge:nether-mobs)。

## combat-loadout | 盾、弓与箭的合成和效果

盾的合成原料是六块木板和一个铁锭；持盾并使用时进入格挡，放在背包中的盾不提供格挡效果。格挡对部分伤害类型有效，时机和朝向也会影响结果。弓使用木棍与线合成，通常以箭为弹药；线可来自蜘蛛等来源，普通箭以燧石、木棍和羽毛合成，也可由骷髅掉落。箭的消耗和弓的耐久损耗是不同机制。拉弓期间移动受限，箭的飞行轨迹有下坠，目标位置与遮挡会影响命中。相关机制：[战斗与生存](knowledge:combat-and-survival)。

来源：[盾](https://minecraft.wiki/w/Shield)、[弓](https://minecraft.wiki/w/Bow)、[箭](https://minecraft.wiki/w/Arrow)。

## travel-supplies | 桶、液体与物品消耗

桶的合成原料是三个铁锭。空桶可取得水源或熔岩源，普通流动格不能像源方块一样装满桶。水在主世界具有灭火、影响下落以及与熔岩反应等效果；放水的位置和接触时机影响实际结果，在下界放置普通水则会蒸发。食物被食用、普通方块物品被放置时，会发生对应的物品消耗；工具和弓还具有独立的耐久损耗。采矿产生的掉落物在拾取后占用背包容量，箱中库存和地面的掉落物不属于玩家当前背包。

来源：[桶](https://www.minecraft.net/fr-fr/article/taking-inventory-bucket)、[弓的使用](https://www.minecraft.net/pl-pl/article/taking-inventory--bow)；另见[维度差异](knowledge:portals-and-dimensions)。

## Version Notes
限定原版 Java 1.20.1 已有装备、采收和配方；排除当前页面中的铜装备、矛、试炼密室及其他后续内容。未取得来源修订号。

## Sources
- Minecraft Wiki: Pickaxe — https://minecraft.wiki/w/Pickaxe
- Minecraft Wiki: Armor — https://minecraft.wiki/w/Armor
- Minecraft Wiki: Shield — https://minecraft.wiki/w/Shield
- Minecraft Wiki: Bow — https://minecraft.wiki/w/Bow
- Minecraft Wiki: Arrow — https://minecraft.wiki/w/Arrow
- Minecraft: Taking Inventory: Bucket — https://www.minecraft.net/fr-fr/article/taking-inventory-bucket
- Minecraft: Taking Inventory: Bow — https://www.minecraft.net/pl-pl/article/taking-inventory--bow
- Minecraft Wiki: Item durability — https://minecraft.wiki/w/Item_durability
- Minecraft Wiki: Smithing — https://minecraft.wiki/w/Smithing
- Vanilla Java 1.20.1: bypasses_armor — https://github.com/misode/mcmeta/blob/1.20.1-data/data/minecraft/tags/damage_type/bypasses_armor.json

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
