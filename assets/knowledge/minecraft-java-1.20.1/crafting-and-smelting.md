# 合成、冶炼与燃料

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-10-28 |

## Search terms
合成、冶炼与燃料 · 合成 · 工作台 · 配方 · 冶炼 · 烧炼 · 熔炉 · 高炉 · 烟熏炉 · 燃料 · 木炭 · 深板岩圆石 · 黑石 · crafting · smelting · crafting_table · furnace · blast_furnace · smoker · charcoal · cobbled_deepslate · blackstone · 炼与 · 与燃 · 工作 · 作台 · 烟熏 · 熏炉

## crafting-grid | 合成网格与配方条件

随身物品栏提供 2×2 合成网格，工作台提供 3×3 网格；较大的配方无法放进随身网格。有序配方需要匹配形状，无序配方不依赖摆放顺序。一次配方可能产出多个物品，合成次数不一定等于成品数量。配方书是否显示一种配方，与物理上能否按正确材料合成并不完全相同；服务器可改变配方或限制未解锁配方。材料是否允许混用由具体配方决定，木材、石材或颜色并非在所有配方中都可互换：例如 Java 1.20.1 中 `cobblestone`、`cobbled_deepslate` 与 `blackstone` 同属石质工具与基础石材标签，可互换或混用于合成石质工具（镐/斧/锹/锄/剑）、熔炉（`furnace`）与酿造台（`brewing_stand`）；但发射器、投掷器、活塞、拉杆、观察者等红石方块配方仅接受 `cobblestone`。[随身网格](https://minecraft.wiki/w/2%C3%972_grid)、[Java 配方](https://minecraft.wiki/w/Recipe_%28Java_Edition%29)。

## furnaces | 熔炉、高炉与烟熏炉

冶炼用输入物、燃料和输出槽完成物品转换，不属于工作台合成。普通熔炉可处理多类材料和食物，例如粗铁到铁锭、圆石到石头、原木到木炭，以及部分生食到熟食。高炉处理其支持的矿物与金属装备配方，烟熏炉处理可烹饪食物；它们速度较快，但都不能代替普通熔炉处理任意输入。某个东西能燃烧，也不等于它适合作为冶炼输入；同样，名字像食物也不保证烟熏炉支持它。[冶炼](https://minecraft.wiki/w/Smelting)、[烟熏炉](https://minecraft.wiki/w/Smokers)。

## fuel-and-output | 燃料、处理中与取出结果

燃料有各自的燃烧时间；煤、木炭和可燃木制品并非等量等效，物品是否可作燃料由游戏规则决定。一份燃料开始燃烧后，不会因暂时移走输入而退回，尚未燃烧的剩余燃料则仍是物品。冶炼启动不等于成品已经完成，成品留在输出槽也不等于已经拿进背包；输出槽放不下产物会阻止继续处理。睡眠跳到早晨不会替熔炉补算整夜进度。[冶炼过程](https://minecraft.wiki/w/Smelting)、[燃料与手动冶炼](https://minecraft.wiki/w/Tutorial%3ASmelting)。

## Version Notes
限 Java 1.20.1 的手动合成和既有熔炉机制；不包含后续合成器、配方文件格式或新增木材。材料替代性与产量按 1.20.1 的具体配方判断。未取得来源修订号。

## Sources
- Minecraft Wiki: 2×2 grid — https://minecraft.wiki/w/2%C3%972_grid
- Minecraft Wiki: Recipe (Java Edition) — https://minecraft.wiki/w/Recipe_%28Java_Edition%29
- Minecraft Wiki: Smelting — https://minecraft.wiki/w/Smelting
- Minecraft Wiki: Smoker — https://minecraft.wiki/w/Smokers
- Minecraft Wiki: Tutorial:Smelting — https://minecraft.wiki/w/Tutorial%3ASmelting

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
