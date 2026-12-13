# 常用功能方块、容器与工具设施（Java 1.20.1）

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-12-06 |

## Search terms
常用功能方块、容器与工具设施 · 营火 · 切石机 · 堆肥桶 · 末影箱 · 潜影盒 · 木桶 · 漏斗 · 讲台 · 脚手架 · 梯子 · 指南针 · 时钟 · 磁石 · 骨粉 · 燃料 · 熟食 · campfire · soul_campfire · stonecutter · composter · ender_chest · shulker_box · barrel · hopper · lectern · scaffolding · ladder · compass · clock · lodestone

## processing-stations | 营火、切石机与堆肥桶

- **营火（`campfire` / `soul_campfire`）**：由 `3` 根原木/去皮原木、`3` 根木棍与 `1` 块煤炭/木炭（灵魂营火改用灵魂沙/灵魂土）合成。点燃状态下的营火可同时放置最多 `4` 份生食（如生牛肉、生猪排、生羊肉、生鸡肉、生兔肉、生鳕鱼、生鲑鱼、马铃薯、海带），**无需消耗额外燃料**，每份约 `30` 秒（`600` 游戏刻）烤熟后自动弹出为掉落物实体。用普通工具破坏营火掉落 `2` 个木炭（灵魂营火掉落 `1` 个灵魂土），仅精准采集回收营火本身。
- **切石机（`stonecutter`）**：由 `1` 个铁锭 + `3` 个石头合成。用于加工石质、铜质、黑石、下界砖、海晶石等方块，其中楼梯（`*_stairs`）与墙类支持 **`1:1`** 转换（工作台合成楼梯为 `6` 方块产 `4` 楼梯），台阶为 `1:2`；不处理木质方块。
- **堆肥桶（`composter`）**：由 `7` 个木台阶合成。对 `level=0–6` 的堆肥桶手持植物性物品右键会消耗 `1` 个物品，并按物品概率档位将 `level` 增加 `1`（未触发升层时物品同样消耗而 `level` 不变）：`30%`（各类种子、树苗、树叶、矮草、海带、甜浆果等）、`50%`（藤蔓、高草、西瓜片、干海带、甘蔗等）、`65%`（小麦、胡萝卜、马铃薯、甜菜根、苹果、仙人掌、南瓜、蘑菇等）、`85%`（面包、烤马铃薯、干草块、曲奇等）、`100%`（蛋糕、南瓜派）。达到 `level=7` 后约 `1` 秒（`20` 游戏刻）自动转为可采收的 `level=8`，右键清空回 `level=0` 并在桶顶弹出 `1` 个骨粉（`bone_meal`）掉落物实体。[营火](https://minecraft.wiki/w/Campfire)、[切石机](https://minecraft.wiki/w/Stonecutter)、[堆肥桶](https://minecraft.wiki/w/Composter)。

## storage-containers | 木桶、末影箱、潜影盒与漏斗

- **木桶（`barrel`）与箱子（`chest`）**：单个木桶容量与单个普通箱子相同（均为 `27` 格），区别在于木桶顶部被完整不透明方块压住时**仍可直接打开**，而普通箱子上方若为实心完整方块则无法开启；两个相邻箱子可合为 `54` 格大箱子，木桶不合并。
- **末影箱（`ender_chest`）**：由 `8` 块黑曜石 + `1` 个末影之眼合成，提供 `27` 格**绑定玩家个人、跨世界与跨维度共享**的存储空间。普通镐挖掘末影箱只掉落 `8` 块黑曜石（不掉落末影之眼，且箱内物品仍保留在个人末影存储中不会掉落）；仅带精准采集（`silk_touch`）的镐可回收末影箱方块本身。
- **潜影盒（`shulker_box`）**：由 `2` 个潜影壳（末地城潜影贝掉落）+ `1` 个箱子合成，容量 `27` 格；被破坏后以保留全部内部物品的形态掉落并可随身携带（不可嵌套放入另一潜影盒）。
- **漏斗（`hopper`）**：由 `5` 个铁锭 + `1` 个箱子合成，自身带 `5` 格存储，可吸取上方掉落物或容器内物品并向指向的容器传输（每秒 `2.5` 个物品），接收红石信号时锁定停止传输。[木桶](https://minecraft.wiki/w/Barrel)、[末影箱](https://minecraft.wiki/w/Ender_Chest)、[潜影盒](https://minecraft.wiki/w/Shulker_Box)、[漏斗](https://minecraft.wiki/w/Hopper)。

## navigation-and-utility | 脚手架、指南针、磁石与讲台

- **梯子（`ladder`）**：由 `7` 根木棍（`stick`）在工作台合成 `3` 个，需附着在完整实心方块侧面，用于垂直攀爬与可控下降，接触梯子可重置下落距离。[梯子](https://minecraft.wiki/w/Ladder)。
- **脚手架（`scaffolding`）**：由 `6` 个竹子 + `1` 个线合成 `6` 个。支持垂直快速攀爬/下降与水平最多悬挑 `6` 格；破坏底部脚手架会导致上方整列连锁掉落回收。
- **指南针（`compass`）与磁石（`lodestone`）**：普通指南针指向主世界默认出生点（非个人床重生点），在下界与末地会随机旋转；手持指南针对已放置的磁石右键可将其绑定到该磁石坐标（在任意对应维度生效，破坏磁石后指针失效）。
- **讲台（`lectern`）**：由 `4` 个木台阶 + `1` 个书架合成，是图书管理员村民（`librarian`）的工作站方块。[脚手架](https://minecraft.wiki/w/Scaffolding)、[指南针](https://minecraft.wiki/w/Compass)、[磁石](https://minecraft.wiki/w/Lodestone)。

## limits | 适用边界

- 营火上方若直接放置完整方块会阻挡烟雾但不阻止烹饪；玩家或生物站在点燃的营火上会受到持续火焰伤害。
- 切石机仅接受石材、铜块等指定标签内的方块，原木与木板仍需通过工作台合成。

## Sources
- Minecraft Wiki: Campfire — https://minecraft.wiki/w/Campfire
- Minecraft Wiki: Stonecutter — https://minecraft.wiki/w/Stonecutter
- Minecraft Wiki: Composter — https://minecraft.wiki/w/Composter
- Minecraft Wiki: Barrel — https://minecraft.wiki/w/Barrel
- Minecraft Wiki: Ender Chest — https://minecraft.wiki/w/Ender_Chest
- Minecraft Wiki: Shulker Box — https://minecraft.wiki/w/Shulker_Box
- Minecraft Wiki: Scaffolding — https://minecraft.wiki/w/Scaffolding

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
