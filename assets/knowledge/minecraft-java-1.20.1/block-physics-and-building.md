# 方块物理、重力与建造边界（Java 1.20.1）

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-12-06 |

## Search terms
方块物理、重力与建造边界 · 重力方块 · 沙子 · 沙砾 · 砂砾 · 火把 · 铁砧 · 混凝土粉 · 掉落 · 精准采集 · 玻璃 · 冰 · 萤石 · 栅栏 · 墙 · 地毯 · 门 · 铁门 · 活板门 · 树叶 · 含水 · gravity · falling_block · sand · gravel · torch · concrete_powder · silk_touch · glass · ice · glowstone · fence · wall · carpet · door · iron_door · trapdoor · leaves · persistent · waterlogged

## gravity-blocks | 重力方块与窒息/破除规则

- Java 1.20.1 中受重力影响、下方失去支撑后会转化为下落方块实体的常见方块包括：沙子（`sand`）、红沙（`red_sand`）、沙砾（`gravel`）、各色混凝土粉末（`*_concrete_powder`）、铁砧（`anvil`）、龙蛋（`dragon_egg`）与悬垂的滴水石锥（`pointed_dripstone`）。
- 下落中的沙子或沙砾落到玩家头部所在格后若转为完整方块会造成持续窒息伤害；下落中的铁砧与滴水石锥命中实体会造成随下落高度增加的砸伤。
- 当下落中的沙子或沙砾落到非完整支撑方块（如火把、下半砖、压力板、铁轨）上时，不会固化为方块，而是直接破碎为可拾取的物品实体。[下落方块](https://minecraft.wiki/w/Falling_Block)。

## fragile-and-silk-touch-blocks | 玻璃、冰、书架与萤石的破坏掉落差异

- **玻璃（`glass` / `*_stained_glass` / `*_glass_pane`）与冰（`ice` / `packed_ice` / `blue_ice`）**：无精准采集（`silk_touch`）附魔破坏时**不掉落任何物品**；普通 `ice` 在主世界下方有实心方块或水时被普通工具破坏还会融化生成水源（`packed_ice` 与 `blue_ice` 不融化，但无精准采集仍无掉落）。
- **书架（`bookshelf`）**：无精准采集破坏时掉落 `3` 本书（`book`），木板不返还；有精准采集掉落书架本身。
- **萤石（`glowstone`）与海晶灯（`sea_lantern`）**：无精准采集破坏时分别掉落 `2–4` 个萤石粉（`glowstone_dust`，受时运影响上限仍为 `4`）与 `2–3` 个海晶砂粒（`prismarine_crystals`，受时运影响上限为 `5`）；无精准采集无法完整回收原方块。
- **草方块（`grass_block`）与菌丝（`mycelium`）**：无精准采集破坏掉落普通泥土（`dirt`）。[精准采集](https://minecraft.wiki/w/Silk_Touch)。

## collision-and-building-constraints | 栅栏、门、树叶与含水方块特性

- **栅栏（`*_fence`）、栅栏门（`*_fence_gate`）与墙（`*_wall`）**：碰撞箱高度为 **`1.5` 格**，常规玩家与多数陆地生物无法直接跳越；在栅栏上方铺放地毯（`*_carpet`）可使玩家站在地毯高度跨越，而多数寻路生物不会把带地毯的栅栏识别为可通行路径。
- **门（`*_door`）与铁门（`iron_door`）**：木门可由玩家直接右键开关（村民也可开关木门）；铁门与铁活板门**不能**由玩家徒手右键开关，必须由红石信号（如按钮、拉杆、压力板）驱动。
- **树叶（`*_leaves`）的 `persistent` 属性**：自然生成的树叶在水平/曼哈顿距离 `6` 格内无原木连接时会随机凋落；**玩家手动放置的树叶自带 `persistent=true`**，不会因附近没有原木而自然消失。
- **含水方块（`waterlogged`）**：台阶、楼梯、栅栏、墙、活板门、牌子、海草等非完整方块可与水源共存（`waterlogged=true`）；在其内部直接放置实心完整方块会覆盖清除该水源，但破坏普通含水非完整方块本身不会自动消除水源。[含水](https://minecraft.wiki/w/Waterlogging)、[栅栏](https://minecraft.wiki/w/Fence)、[树叶](https://minecraft.wiki/w/Leaves)。

## limits | 适用边界

- 混凝土粉末（`*_concrete_powder`）接触水或流水后会立即硬化为对应颜色的混凝土（`*_concrete`），硬化后不再受重力影响。
- 以上碰撞与掉落行为均为 Java 1.20.1 原版规则，若存在建筑或物理类模组则以当前服务器为准。

## Sources
- Minecraft Wiki: Falling Block — https://minecraft.wiki/w/Falling_Block
- Minecraft Wiki: Silk Touch — https://minecraft.wiki/w/Silk_Touch
- Minecraft Wiki: Fence — https://minecraft.wiki/w/Fence
- Minecraft Wiki: Waterlogging — https://minecraft.wiki/w/Waterlogging
- Minecraft Wiki: Leaves — https://minecraft.wiki/w/Leaves

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
