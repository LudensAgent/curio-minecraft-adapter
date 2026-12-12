# 水源、流水、桶与摔落伤害

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-11-04 |

## Search terms
水源、流水、桶与摔落伤害 · 水 · 水源 · 流水 · 水桶 · 桶 · 摔落伤害 · 坠落 · 落地水 · water · water bucket · fall damage · source block · flowing water · lava · 无限水 · 孤立水源 · 水渠 · 水槽 · 池塘 · 河流 · infinite water · 岩浆湖 · 熔岩湖 · 桶与 · 与摔 · 摔落 · 落伤 · 伤害 · 落地 · 地水 · 无限 · 限水 · 孤立 · 立水 · 水下 · 氧气 · 溺水 · 水下挖掘 · 气囊 · 木门 · 气泡柱 · underwater · drowning · air pocket · bubble_column · aqua affinity · 浆湖 · 熔岩 · 岩湖

## source-and-flow | 水源与流水

独立水方块 water 的方块状态 level=0 表示水源；level 1–7 表示不同高度的水平流水，level 8–15 表示下落流水。下落流水也不是水源，空桶无法从流水方块装水。水在平坦的同一高度上最多向源外延伸 7 格，并受地形阻挡，不会无限填满所有相邻空间；移除水源后，残留流水需要一段时间才会退去。

当 waterSourceConversion 为 true（Java 1.20.1 默认值），流水格在同一高度的四个相邻格中至少有两个水源，且正下方为实心方块或水源时，可以形成新的水源。关闭该规则不阻止已有水向空格流入。

空桶取走孤立的单格水源后，原格立即变为空气，且不会自动再生为水源。原先仅由该水源供给的下游流水会陆续退去。一格宽的水渠中，取水格在同一高度邻接的剩余水源少于两个时，同样无法自动恢复为水源；若仍有邻近的水流入，原格可以变为流水。

在 2×2 或更大的连片水体中（如河流、池塘、湖泊或 2×2 水池），若取水格仍水平邻接至少两个水源，且正下方为实心方块或水源，新水源会自动生成，水体的水源数量随之恢复。

来源：[水](https://minecraft.wiki/w/Water)、[流体](https://minecraft.wiki/w/Fluid)、[22w44a 游戏规则](https://feedback.minecraft.net/hc/en-us/articles/10330191964941-Minecraft-Java-Edition-Snapshot-22w44a)。

## bucket-use | 桶的采集与放置

空桶从独立水源方块取水时移除该源并变为水桶；从熔岩源取熔岩时同理，变为熔岩桶。被取走的源格可以随后被邻近流水填入，或在满足水源生成条件时重新成为水源。因此，成功装满水桶不意味着原格会一直保持空气。

满水桶对普通实心方块使用时，在命中面的相邻可放置格生成水源，水桶变为空桶；目标被不可替换方块占据时不能按这种方式放置。含水方块另有机制：对可含水方块使用水桶可使其含水，空桶取出其中的水后保留原方块。放置的水源与自然水源一样参与后续流动与反应；桶放置的熔岩源同样参与液体反应。

来源：[水桶](https://minecraft.wiki/w/Water_Bucket)、[桶](https://minecraft.wiki/w/Bucket)、[水源生成](knowledge:water-and-fluids#source-and-flow)。

## underwater-mechanics | 水下呼吸、挖掘惩罚与非含水方块

玩家头部浸没在水中时会持续消耗氧气，氧气上限为 20 单位（约 15 秒）；氧气耗尽后生命值会持续下降，直到重新获得空气或离开水体。浮出水面、进入气泡柱或头部处于非含水空间都会恢复氧气。

头部浸没且没有水下速掘（Aqua Affinity）附魔时，挖掘速度降至正常值的 1/5；如果此时玩家还没有站在实心方块上，还会再乘以 1/5，合计降至 1/25。水下速掘只取消头部浸没带来的 1/5 惩罚，不改变未着地的额外惩罚。

Java 版 1.20.1 中，门（如 oak_door）不能被含水化。对水下的实心方块表面放置门时，门占据的 1×2 空间会替换原来的水方块，形成不含水的空间；玩家头部位于该空间内时可以恢复氧气，也不受水下挖掘惩罚影响。

沙、沙砾等受重力影响的方块落入水中会下沉，并在落地时替换所在位置的水方块。灵魂沙在其上方生成向上升的气泡柱，岩浆块在其上方生成向下沉的气泡柱；玩家处于气泡柱内时会恢复氧气。

来源：[水](https://minecraft.wiki/w/Water)、[伤害](https://minecraft.wiki/w/Damage)、[水下速掘](https://minecraft.wiki/w/Aqua_Affinity)、[气泡柱](https://minecraft.wiki/w/Bubble_Column)、[门](https://minecraft.wiki/w/Door)。

## water-and-fall-damage | 水与摔落伤害

从高处坠落落入水（水源或流水）会重置摔落距离，从而免除摔落伤害；在 Java 版这与水深无关，前提是落地前实际进入了水。落入熔岩则是每个游戏 tick 将累计摔落距离减半，并非像水一样立即清零。它可以降低或免除摔落伤害，但不能保证免伤：接触浅层熔岩后很快撞到下方实心方块时，仍可能摔伤，并可能受到熔岩与燃烧伤害。未接触流体的坠落仍按正常摔落距离计算。盾牌格挡不能免除摔落伤害，缓降等状态效果可以降低或消除摔落伤害。

来源：[伤害](https://minecraft.wiki/w/Damage)、[水](https://minecraft.wiki/w/Water)、[熔岩](https://minecraft.wiki/w/Lava)。

## fluid-reactions | 水与熔岩的反应

水接触熔岩源时，在熔岩源所在格生成黑曜石；水接触流动熔岩通常生成圆石，熔岩从上方流入水则可生成石头。反应产物取决于源方块、流动状态与接触方向，详见[黑曜石形成](knowledge:obsidian-and-portal-building)。

来源：[流体](https://minecraft.wiki/w/Fluid)。

原版 Java 1.20.1 的熔岩生成高度（深层熔岩含水层液面 `Y=-54`、池体 `Y=-55..-64`）、流动性与 `lavaSourceConversion` 规则见[熔岩生成分布、含水层与流体机制](knowledge:lava-generation-and-mechanics)。

## nether-restriction | 下界的水

下界中的普通水会蒸发：使用水桶无法在下界生成水源，主世界的水与熔岩反应条件不能直接套用于下界。详见[下界探索](knowledge:nether-exploration)。

来源：[水](https://minecraft.wiki/w/Water)、[下界浇筑限制](https://minecraft.wiki/w/Tutorial%3AObsidian_farming)。

## Version Notes
适用于原版 Java 1.20.1 的水与熔岩机制；水源生成规则沿用 22w44a 引入的 waterSourceConversion 名称与默认值，不采用后续版本的命名或基岩版的摔落差异。未取得 Wiki 来源修订号。

## Sources
- Minecraft Wiki: Water — https://minecraft.wiki/w/Water
- Minecraft Wiki: Water Bucket — https://minecraft.wiki/w/Water_Bucket
- Minecraft Wiki: Bucket — https://minecraft.wiki/w/Bucket
- Minecraft Wiki: Damage — https://minecraft.wiki/w/Damage
- Minecraft Wiki: Fluid — https://minecraft.wiki/w/Fluid
- Minecraft Wiki: Lava — https://minecraft.wiki/w/Lava
- Minecraft Wiki: Aqua Affinity — https://minecraft.wiki/w/Aqua_Affinity
- Minecraft Wiki: Bubble Column — https://minecraft.wiki/w/Bubble_Column
- Minecraft Wiki: Door — https://minecraft.wiki/w/Door
- Minecraft Wiki: Sand — https://minecraft.wiki/w/Sand
- Minecraft Wiki: Gravel — https://minecraft.wiki/w/Gravel
- Minecraft Java Edition Snapshot 22w44a: game rules — https://feedback.minecraft.net/hc/en-us/articles/10330191964941-Minecraft-Java-Edition-Snapshot-22w44a

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
