# 附魔效果、最高等级与互斥关系（Java 1.20.1）

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-12-06 |

## Search terms
附魔效果、最高等级与互斥关系 · 附魔 · 保护 · 火焰保护 · 爆炸保护 · 弹射物保护 · 摔落保护 · 锋利 · 亡灵杀手 · 节肢杀手 · 抢夺 · 效率 · 精准采集 · 时运 · 耐久 · 经验修补 · 无限 · 力量 · 深海探索者 · 水下速掘 · 水下呼吸 · 迅捷潜行 · 宝藏附魔 · 互斥 · enchantment · protection · fire_protection · blast_protection · feather_falling · sharpness · smite · looting · efficiency · silk_touch · fortune · unbreaking · mending · infinity · power · depth_strider · respiration · aqua_affinity · swift_sneak

## armor-enchantments | 护甲附魔与互斥组

- **四大保护类（彼此互斥，单件护甲只能拥有其一）**：
  - `protection`（保护 I–IV）：通用伤害减免，每级提供 `4%` 附魔保护系数（EPF = 1/级），覆盖近战、箭矢、火焰、爆炸、摔落等多数伤害。
  - `fire_protection`（火焰保护 I–IV）：针对火焰/熔岩伤害提供双倍 EPF，并缩短着火持续时间。
  - `blast_protection`（爆炸保护 I–IV）：针对爆炸伤害提供双倍 EPF，并减少爆炸击退。
  - `projectile_protection`（弹射物保护 I–IV）：针对箭矢、火球等弹射物提供双倍 EPF。
  - 四件护甲的总 EPF 上限为 `20`（即附魔最高额外减免 `80%` 穿透护甲后的剩余伤害）。
- **部位专属护甲附魔**：
  - 靴子：`feather_falling`（摔落保护 I–IV，可与保护共存，按级大幅降低摔落与末影珍珠传送伤害）、`depth_strider`（深海探索者 I–III，提升水下移动速度，与冰霜行者 `frost_walker` 互斥）、`soul_speed`（灵魂疾行 I–III，宝藏附魔，仅产自猪灵交换或堡垒箱子）。
  - 头盔：`respiration`（水下呼吸 I–III，延长氧气条消耗间隔并减少溺水扣血频率）、`aqua_affinity`（水下速掘 I，消除水下站立挖掘速度惩罚）。
  - 护腿：`swift_sneak`（迅捷潜行 I–III，宝藏附魔，仅产自远古城市箱子，提升潜行移动速度）。[附魔](https://minecraft.wiki/w/Enchanting)。

## weapon-and-tool-enchantments | 武器、弓与工具附魔及互斥组

- **近战武器伤害类（彼此互斥）**：`sharpness`（锋利 I–V，对所有生物增伤）、`smite`（亡灵杀手 I–V，对僵尸/骷髅/凋灵骷髅等亡灵生物高额增伤）、`bane_of_arthropods`（节肢杀手 I–V，对蜘蛛/洞穴蜘蛛/蠹虫增伤并附带短暂缓慢）。
- **剑类其他常用附魔**：`looting`（抢夺 I–III，提高常见生物掉落上限与稀有掉落概率，适用于末影人珍珠与烈焰人烈焰棒）、`fire_aspect`（火焰附加 I–II，点燃目标，击杀家畜直接掉落熟肉）、`sweeping`（横扫之刃 I–III，提高横扫攻击伤害）、`knockback`（击退 I–II）。
- **弓类附魔**：`power`（力量 I–V，提高箭矢伤害）、`punch`（冲击 I–II）、`flame`（火矢 I）；**`infinity`（无限 I）与 `mending`（经验修补 I）互斥**，带无限的弓只需背包内有 `1` 支普通箭即可不消耗发射（药箭与光灵箭仍消耗）。
- **采集工具附魔**：`efficiency`（效率 I–V，提升匹配方块的挖掘速度）；**`silk_touch`（精准采集 I）与 `fortune`（时运 I–III）互斥**——精准采集获取方块原体（如玻璃、冰、草方块、矿石原矿、末影箱），时运提高煤/铁/铜/金/钻石/青金石/红石/下界石英等掉落数量（不增加远古残骸等完整方块矿石数量）。[附魔列表](https://minecraft.wiki/w/Enchanting#Summary_of_enchantments)。

## durability-and-treasure | 耐久、经验修补与宝藏附魔来源限制

- **`unbreaking`（耐久 I–III）**：使每次耐久损耗判定有概率不扣减耐久（工具与武器平均寿命约提升至 `(等级 + 1)` 倍；护甲折算公式不同，每级减少约 `20%–30%` 损耗概率）。可与 `mending` 共存。
- **宝藏附魔（Treasure Enchantments）无法从附魔台直接获得**：`mending`（经验修补）、`frost_walker`（冰霜行者）、`soul_speed`（灵魂疾行）、`swift_sneak`（迅捷潜行）以及诅咒类附魔**绝不会**出现在附魔台选项中，只能通过图书管理员村民交易、钓鱼宝藏、结构战利品箱或特定掉落获取。
- **`mending`（经验修补）机制**：当玩家拾取经验球时，所有穿在身上或拿在主/副手且带有 `mending` 的装备中随机选中一件受损装备，按每 `1` 点经验恢复 `2` 点耐久的比例自动修复，多余经验才计入经验条。[经验修补](https://minecraft.wiki/w/Mending)。

## limits | 适用边界

- 附魔台选项受书架数量（最高 15 个有效书架对应 30 级）与随机种子影响，不保证单次刷新出现指定附魔；铁砧合并受累计操作惩罚与 `39` 级上限限制（见[附魔与修理](knowledge:enchanting-and-repair#anvil)）。

## Sources
- Minecraft Wiki: Enchanting — https://minecraft.wiki/w/Enchanting
- Minecraft Wiki: Mending — https://minecraft.wiki/w/Mending
- Minecraft Wiki: Armor — https://minecraft.wiki/w/Armor

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
