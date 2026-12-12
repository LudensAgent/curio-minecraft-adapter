# 食物恢复值与饥饿机制

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-12-09 |

## Search terms
食物 · 饥饿 · 饥饿值 · 饱和度 · 回复 · 消耗度 · 蘑菇煲 · 蘑菇汤 · 蘑菇 · 红蘑菇 · 棕蘑菇 · 巨型蘑菇 · 碗 · 兔肉煲 · 迷之炖菜 · food · hunger · saturation · exhaustion · golden_carrot · cooked_beef · bread · rotten_flesh · mushroom_stew · red_mushroom · brown_mushroom · red_mushroom_block · brown_mushroom_block · mushroom_stem · bowl · rabbit_stew · suspicious_stew

## values | 常见食物恢复值（Java 1.20.1）

饥饿值以点计，20 点为满饥饿条；饱和度是独立的隐藏量，先于饥饿值被消耗。下表列出原版 Java 1.20.1 的常见食物数值。

| 物品 ID | 饥饿值 | 饱和度 |
| --- | --- | --- |
| beef | 3 | 1.8 |
| cooked_beef | 8 | 12.8 |
| porkchop | 3 | 1.8 |
| cooked_porkchop | 8 | 12.8 |
| mutton | 2 | 1.2 |
| cooked_mutton | 6 | 9.6 |
| chicken | 2 | 1.2 |
| cooked_chicken | 6 | 7.2 |
| rabbit | 3 | 1.8 |
| cooked_rabbit | 5 | 6 |
| cod | 2 | 0.4 |
| cooked_cod | 5 | 6 |
| salmon | 2 | 0.4 |
| cooked_salmon | 6 | 9.6 |
| potato | 1 | 0.6 |
| baked_potato | 5 | 6 |
| apple | 4 | 2.4 |
| bread | 5 | 6 |
| carrot | 3 | 3.6 |
| sweet_berries | 2 | 0.4 |
| glow_berries | 2 | 0.4 |
| melon_slice | 2 | 1.2 |
| beetroot | 1 | 1.2 |
| dried_kelp | 1 | 0.6 |
| cookie | 2 | 0.4 |
| pumpkin_pie | 8 | 4.8 |
| mushroom_stew | 6 | 7.2 |
| rabbit_stew | 10 | 12 |
| suspicious_stew | 6 | 7.2 |
| golden_carrot | 6 | 14.4 |
| golden_apple | 4 | 9.6 |
| rotten_flesh | 4 | 0.8 |

## cooked | 生食与熟食的对应关系

以下生食可在熔炉中变为对应熟食（粗制食物与熟食是不同物品，恢复值也不同）：beef→cooked_beef、porkchop→cooked_porkchop、mutton→cooked_mutton、chicken→cooked_chicken、rabbit→cooked_rabbit、cod→cooked_cod、salmon→cooked_salmon、potato→baked_potato、kelp→dried_kelp。冶炼需要燃料与时间，生食放入背包不会自动变成熟食。

## stews-and-mushrooms | 蘑菇煲、碗与炖菜类食物机制（Java 1.20.1）

- **碗（`bowl`）配方**：在 `3×3` 工作台用 `3` 块任意木板（原版 `#minecraft:planks` 标签允许混用主世界各类 `*_planks` 及下界 `crimson_planks`、`warped_planks`）按 V 形摆放可合成 `4` 个 `bowl`；不可在 `2×2` 随身网格合成。
- **蘑菇煲（`mushroom_stew`）配方与属性**：由 `1` 个 `red_mushroom`、`1` 个 `brown_mushroom` 与 `1` 个 `bowl` 无序合成 `1` 个 `mushroom_stew`。该配方仅需 `3` 格材料，**在 `2×2` 随身网格即可合成，无需工作台**；恢复 `6` 点饥饿值与 `7.2` 饱和度；**食用后返还 `1` 个空 `bowl`**。堆叠上限对比：`mushroom_stew` 成品单格堆叠上限为 `1`，而原料 `red_mushroom`、`brown_mushroom`、`bowl` 单格堆叠上限均为 `64`（因空碗可循环复用，随身携带 `1` 个 `bowl` 与各 `N` 个红/棕蘑菇共占 `3` 格时，可在 `2×2` 网格依次合出 `N` 份 `mushroom_stew`，合计 `6N` 点饥饿值 / `7.2N` 饱和度）。
- **蘑菇的方块掉落与分布**：
  - 地面小蘑菇（`red_mushroom`、`brown_mushroom`）徒手即可瞬挖掉落自身，自然生成于黑暗森林（`dark_forest`）、沼泽、洞穴低光区以及下界各群系。
  - 巨型蘑菇方块（`red_mushroom_block`、`brown_mushroom_block`，常见于 `dark_forest` 与蘑菇岛）被非精准采集工具或徒手破坏时掉落 `0–2` 个对应的 `red_mushroom` 或 `brown_mushroom`（带精准采集附魔时掉落方块本身）：原版战利品表按均匀整数 `[-6, 2]` 截断至 `>= 0` 结算，单格有 **`7/9`（约 `77.8%`）概率为 `0` 掉落**、`1/9`（约 `11.1%`）掉落 `1` 个、`1/9`（约 `11.1%`）掉落 `2` 个（单格期望仅约 `0.33` 个，连续破坏 `3` 格均无掉落的概率约 `47%`）。斧类工具挖掘最快，徒手亦可快速破坏且不消耗镐类耐久。蘑菇柄方块（`mushroom_stem`）非精准采集破坏不掉落小蘑菇。
- **兔肉煲（`rabbit_stew`）与迷之炖菜（`suspicious_stew`）**：
  - `rabbit_stew` 由 `cooked_rabbit`、`baked_potato`、`carrot`、`bowl` 与 `red_mushroom` 或 `brown_mushroom` 在 `3×3` 工作台无序合成 `1` 个，恢复 `10` 点饥饿值与 `12` 饱和度，单格上限 `1`，食用后返还空 `bowl`。
  - `suspicious_stew` 在原版 Java 1.20.1 中由 `red_mushroom`、`brown_mushroom`、`bowl` 与 `1` 朵对应小型花在 `2×2` 随身网格无序合成，恢复 `6` 点饥饿值与 `7.2` 饱和度并附带与花朵对应的状态效果，单格上限 `1`，食后返还空 `bowl`；其原版配方属于特殊动态配方（`crafting_special_suspiciousstew`），在固定静态配方表中无对应条目。

## limits | 数值边界

- 食物数值是物品属性；拥有配方或看到食物不等于背包里已有该物品。
- 饥饿值上限固定为 `20` 点，饱和度上限不超过当前饥饿值（`saturation <= food`）；饱和度先被消耗，之后才体现为饥饿值下降。
- **溢出截断**：食用恢复值超过当前饥饿缺口（`20 - food`）的食物时，超出 `20` 的饥饿值直接截断丢弃、不会结转（例如 `food=18` 时吃 `+6` 饥饿值的 `mushroom_stew` 或 `+8` 的 `cooked_beef`，仅实际恢复 `2` 点饥饿值，其余 `4` 或 `6` 点永久浪费）。
- **满饥饿值限制**：`food=20` 时常规食物（含 `mushroom_stew`、熟肉、面包等）在原版无法食用；仅 `golden_apple`、`enchanted_golden_apple`、`chorus_fruit`、`honey_bottle` 等特例物品可在 `food=20` 时使用。
- **自然回血阈值**：开启自然生命恢复时，`food >= 18`（含 `18`、`19`）即已处于慢速自然回血（约 4 秒回复 1 点生命，消耗 `1.5` 饥饿/饱和度）；仅 `food = 20` 且 `saturation > 0` 时处于快速自然回血（约 0.5 秒回复 1 点生命，优先消耗饱和度；见战斗与生存文档）。
- 腐烂的肉（rotten_flesh）有概率使食用者获得饥饿效果；概率与效果不属于本表的恢复数值。
- 世界若用数据包或模组修改食物属性，本表不适用；以当前游戏数据为准。

## Sources
- Minecraft Wiki: Food — https://minecraft.wiki/w/Food
- Minecraft Wiki: Mushroom Stew — https://minecraft.wiki/w/Mushroom_Stew
- Minecraft Wiki: Bowl — https://minecraft.wiki/w/Bowl
- Minecraft Wiki: Mushroom — https://minecraft.wiki/w/Mushroom
- Minecraft Wiki: Mushroom Block — https://minecraft.wiki/w/Mushroom_Block
- Minecraft Wiki: Rabbit Stew — https://minecraft.wiki/w/Rabbit_Stew
- Minecraft Wiki: Suspicious Stew — https://minecraft.wiki/w/Suspicious_Stew
- 旧模块 src/skills/food.ts — https://github.com/LudensAgent/MinecraftLLM/blob/1d5ded5464d6713103a57a053972053d6c58576f/src/skills/food.ts

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. The values were transcribed from the fixed old module; the wiki page revision was not recorded and the values were not independently re-fetched, so `verification` stays `unverified`.
