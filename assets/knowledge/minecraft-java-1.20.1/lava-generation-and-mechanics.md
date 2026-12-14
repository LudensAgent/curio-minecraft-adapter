# 熔岩生成分布、含水层与流体机制（Java 1.20.1）

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-12-08 |

## Search terms
熔岩生成分布、含水层与流体机制 · 岩浆 · 熔岩 · 岩浆湖 · 熔岩湖 · 岩浆池 · 熔岩池 · 熔岩源 · 含水层 · 熔岩含水层 · 岩浆高度 · 岩浆层 · 找岩浆 · 找熔岩 · 熔岩泉 · 地表岩浆 · 地下岩浆 · lava · lava lake · lava pool · lava aquifer · lava source · lava spring · lake_lava_surface · lake_lava_underground · spring_lava · lavaSourceConversion · 熔岩 · 岩生 · 生成 · 成分 · 分布 · 含水 · 水层 · 流体 · 机制 · 岩浆 · 浆湖 · 浆池 · 浆高 · 高度 · 浆层 · 找岩 · 找熔 · 浆泉 · 地表 · 地下

## deep-lava-aquifers | 深层洞穴熔岩含水层（深层岩浆湖）与液面高度（Java 1.20.1）

- Java 1.18 及之后版本（含 Java 1.20.1）将主世界生成下限扩展至 `Y=-64`。在主世界噪声洞穴与含水层中，低于 `Y=-54` 的天然空腔默认由熔岩（`lava`，俗称岩浆）替代水填充，形成深层熔岩含水层（深层岩浆湖 / 岩浆池）。
- **液面与池体的高度区分**：深层熔岩含水层（岩浆湖）的**液面位于 `Y=-54`**——即最顶层熔岩源（岩浆源）方块位于 `Y=-55`，紧邻其上的 `Y=-54` 为空气（及相邻固体岸面高度）；岩浆池体从 `Y=-55` 向下连续填充直至洞腔底部或基岩层（`Y=-60` 至 `Y=-64` 基岩占比快速上升）。
- **不同高度切入的几何差异**：
  - 在 `Y=-54` 附近遇及深层熔岩含水层时，岩浆位于脚下方格（`Y=-55` 及以下），液面上方存在洞穴空气空间。
  - 在 `Y=-55` 至 `Y=-63` 区间（如 `Y=-60`）水平掘进若触及深层岩浆湖，接触面是岩浆池的**侧壁或池底**，其同层及上方直至 `Y=-55` 均为熔岩源；破除阻挡岩浆的方块后，上方岩浆会垂直下落、侧方岩浆会涌入开口，且破坏池底方块不会降低上方液面位置。
- **版本差异**：Java 1.18 之前的“地下 `Y=11` 岩浆湖液面”属于旧世界高度（`Y=0..255`）规则，不适用于原版 Java 1.20.1。[Java 1.18 洞穴与含水层说明](https://feedback.minecraft.net/hc/en-us/articles/4415128577293-Minecraft-Java-Edition-1-18)、[含水层](https://minecraft.wiki/w/Aquifer)。

## other-lava-sources | 地表/地下独立熔岩湖、熔岩泉与结构伴生

- **地表独立熔岩湖（`lake_lava_surface`）**：可在主世界任意陆地生物群系地表生成小型露天椭圆形熔岩池，池体深约 `1–3` 格，边缘常伴生石头（`stone`）环带；附近可燃方块（如木头、树叶）可能被熔岩引燃。
- **地下独立熔岩湖（`lake_lava_underground`）**：可在主世界地下多个高度层（包括 `Y=0` 以上石层与 `Y<0` 深板岩层）随机生成独立小型椭圆形熔岩池，池面上方通常带有小型空气穹顶；属于离散小概率地物，并不限定于 `Y=11`。
- **熔岩泉（`spring_lava`）**：主世界地下洞壁、洞顶及地表山崖壁均可生成单格熔岩源，该源方块通常嵌于实心岩壁内 1 格并从开口向外流出熔岩流。
- **结构伴生与维度差异**：主世界废弃传送门（`ruined_portal`）周围可伴生少量熔岩格与黑曜石；部分村庄武器匠建筑内含 `2` 格熔岩源；下界主熔岩海的液面位于 `Y=31`（仅适用于下界维度）。[熔岩](https://minecraft.wiki/w/Lava)、[熔岩湖](https://minecraft.wiki/w/Lava_lake)。

## lava-flow-and-source | 熔岩流动性与不可再生源规则

- 独立熔岩方块 `lava` 的方块状态 `level=0` 表示熔岩源，`level=1–7` 表示水平流动熔岩，`level=8–15` 表示下落熔岩；空桶仅能从 `level=0` 的熔岩源装取熔岩桶（`lava_bucket`）。
- **主世界与下界的水平衰减步长与液面高度差异**：
  - 在主世界平坦表面上，熔岩源水平每延伸 `1` 格 `level` 递增 `2`（依次为 `0 → 2 → 4 → 6`，主世界平坦水平流不会出现奇数 `level=1/3/5/7`），最远延伸 `3` 格（含源格跨度 `4` 格），每 `30` 游戏刻（约 `1.5` 秒）蔓延 `1` 格；
  - 在下界平坦表面上，水平每延伸 `1` 格 `level` 递增 `1`（`0 → 1 → 2 → … → 7`），最远水平延伸 `7` 格，每 `10` 游戏刻（约 `0.5` 秒）蔓延 `1` 格；
  - 顶部未被熔岩覆盖时，`level=0..7` 熔岩的液面高度随 `level` 增大而降低（约为 `(8 - level) / 9` 格：`level=0` 约 `8/9` 格，`level=2` 约 `6/9` 格，`level=4` 约 `4/9` 格，`level=6` 约 `2/9` 格），而 `level=8–15` 下落熔岩充满整格高度（`1` 格）。
- **下落熔岩落地的 `level` 重置机制**：任何高度的水平流动熔岩（包括 `level=4`、`level=6` 末端）越过边缘向下跌落时，垂直下落段状态为 `level=8–15`；当该下落熔岩柱触及下方实心表面时，会在新台阶面重新从 `level=2 → 4 → 6`（主世界）或 `level=1–7`（下界）向四周水平铺开，且不会在下方台阶生成新的 `level=0` 熔岩源。因此，较低台阶上观测到 `level=2` 并不说明该高度存在 `level=0` 熔岩源，该流层可能仅由上方下落熔岩柱补给。
- Java 1.20.1 默认游戏规则 `lavaSourceConversion` 为 `false`：与水不同，相邻多个熔岩源不会自动形成新熔岩源；空桶取走一个熔岩源后，该源即被消耗且不会自动再生。
- 熔岩与水的反应（黑曜石、圆石、石头）见[黑曜石形成、采收与下界门结构](knowledge:obsidian-and-portal-building)与[水源、流水、桶与摔落伤害](knowledge:water-and-fluids)；熔岩与着火伤害机制见[火焰、着火与灭火](knowledge:fire-and-burning)。[熔岩](https://minecraft.wiki/w/Lava)。

## limits | 适用边界

- 高度与地物分布描述原版 Java 1.20.1 的世界生成条件与概率，不保证任意坐标或区块一定存在熔岩湖或天然洞穴。
- 若世界使用自定义维度数据包、修改了 `lavaSourceConversion` 游戏规则或由旧版本升级保留了旧区块，实际分布与流体行为以当前世界为准。

## Sources
- Minecraft Wiki: Lava — https://minecraft.wiki/w/Lava
- Minecraft Wiki: Aquifer — https://minecraft.wiki/w/Aquifer
- Minecraft Wiki: Lava lake — https://minecraft.wiki/w/Lava_lake
- Mojang: Minecraft Java Edition 1.18 — https://feedback.minecraft.net/hc/en-us/articles/4415128577293-Minecraft-Java-Edition-1-18
- Vanilla Java 1.20.1 worldgen features (`lake_lava_surface`, `lake_lava_underground`, `spring_lava`) — https://github.com/misode/mcmeta/tree/1.20.1-data/data/minecraft/worldgen/configured_feature

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
