# 冶炼产物与燃料燃烧值

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-11-19 |

## Search terms
冶炼 · 烧炼 · 熔炉 · 燃料 · 燃烧值 · 木炭 · 煤炭 · 粗铁 · 铁锭 · smelting · smelt · fuel · burn time · furnace · charcoal · coal · raw_iron · iron_ingot

## smeltable | 常见冶炼转换（Java 1.20.1）

普通熔炉用输入物、燃料和输出槽完成转换。下表是常见输入的产物；转换需要燃料和冶炼时间，输入物不会自行变成产物。

| 输入 | 输出 |
| --- | --- |
| raw_iron | iron_ingot |
| raw_gold | gold_ingot |
| raw_copper | copper_ingot |
| sand | glass |
| red_sand | glass |
| cobblestone | stone |
| clay_ball | brick |
| kelp | dried_kelp |
| cactus | green_dye |
| beef | cooked_beef |
| porkchop | cooked_porkchop |
| chicken | cooked_chicken |
| mutton | cooked_mutton |
| rabbit | cooked_rabbit |
| cod | cooked_cod |
| salmon | cooked_salmon |
| potato | baked_potato |
| oak_log / birch_log / spruce_log / jungle_log / acacia_log / dark_oak_log / mangrove_log / cherry_log | charcoal |

熔炉、高炉与烟熏炉不可互相替代处理任意输入：高炉只处理其支持的矿物与金属配方，烟熏炉只处理可烹饪食物；它们速度较快，但配方范围不同。

## fuel | 燃料燃烧值（默认原版）

燃烧值表示一份燃料能让普通熔炉完成多少次物品冶炼。下表是固定的默认假设；数据包或模组可以修改。

| 燃料 | 可烧炼物品数（份） |
| --- | --- |
| coal_block | 80 |
| coal | 8 |
| charcoal | 8 |
| 任意木板（*_planks） | 1.5 |
| 任意原木（*_log） | 1.5 |
| 诡异/绯红菌柄（*_stem）与菌核（*_hyphae） | 1.5 |
| stick | 0.5 |

## limits | 条件与限制

- 燃烧值是普通熔炉的默认值；高炉与烟熏炉的速度和配方范围不同。
- 一份燃料开始燃烧后不会因暂时移走输入而退回；尚未燃烧的剩余燃料仍是物品。
- 物品能作为燃料不等于它适合作为某个具体冶炼输入；冶炼启动不等于成品已经完成。
- 成品留在输出槽不等于已经进入背包；输出槽放不下产物会阻止继续处理。
- 木炭与煤炭是不同物品；虽然燃烧值相同，并非所有配方都接受两者互换。
- 世界若用数据包或模组修改燃烧值/冶炼配方，本表不适用。

## Sources
- Minecraft Wiki: Smelting — https://minecraft.wiki/w/Smelting
- Minecraft Wiki: Fuel — https://minecraft.wiki/w/Fuel
- 旧模块 src/methods/fuel.ts — https://github.com/LudensAgent/MinecraftLLM/blob/1d5ded5464d6713103a57a053972053d6c58576f/src/methods/fuel.ts
- 旧模块 src/methods/knowledge.ts — https://github.com/LudensAgent/MinecraftLLM/blob/1d5ded5464d6713103a57a053972053d6c58576f/src/methods/knowledge.ts

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. The tables were transcribed from the fixed old modules; the wiki page revisions were not recorded and the values were not independently re-fetched, so `verification` stays `unverified`.
