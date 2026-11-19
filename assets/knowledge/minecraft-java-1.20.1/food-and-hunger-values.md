# 食物恢复值与饥饿机制

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-11-19 |

## Search terms
食物 · 饥饿 · 饥饿值 · 饱和度 · 回复 · 消耗度 · food · hunger · saturation · exhaustion · golden_carrot · cooked_beef · bread · rotten_flesh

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
| golden_carrot | 6 | 14.4 |
| golden_apple | 4 | 9.6 |
| rotten_flesh | 4 | 0.8 |

## cooked | 生食与熟食的对应关系

以下生食可在熔炉中变为对应熟食（粗制食物与熟食是不同物品，恢复值也不同）：beef→cooked_beef、porkchop→cooked_porkchop、mutton→cooked_mutton、chicken→cooked_chicken、rabbit→cooked_rabbit、cod→cooked_cod、salmon→cooked_salmon、potato→baked_potato、kelp→dried_kelp。冶炼需要燃料与时间，生食放入背包不会自动变成熟食。

## limits | 数值边界

- 食物数值是物品属性；拥有配方或看到食物不等于背包里已有该物品。
- 饱和度先被消耗，之后才体现为饥饿值下降；恢复数值不等于应何时进食。
- 饥饿值至少 18 时可自然回血；自然回血的消耗与难度、饥饿值有关（见战斗与生存文档）。
- 腐烂的肉（rotten_flesh）有概率使食用者获得饥饿效果；概率与效果不属于本表的恢复数值。
- 世界若用数据包或模组修改食物属性，本表不适用；以当前游戏数据为准。

## Sources
- Minecraft Wiki: Food — https://minecraft.wiki/w/Food
- 旧模块 src/skills/food.ts — https://github.com/LudensAgent/MinecraftLLM/blob/1d5ded5464d6713103a57a053972053d6c58576f/src/skills/food.ts

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. The values were transcribed from the fixed old module; the wiki page revision was not recorded and the values were not independently re-fetched, so `verification` stays `unverified`.
