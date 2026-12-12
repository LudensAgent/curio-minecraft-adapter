# 下界合金与 1.20.1 锻造台升级机制

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-12-06 |

## Search terms
下界合金与 1.20.1 锻造台升级机制 · 下界合金 · 远古残骸 · 下界合金碎片 · 下界合金锭 · 锻造台 · 锻造模板 · 下界合金升级 · 堡垒遗迹 · 钻石装备 · 熔岩抗性 · 击退抗性 · netherite · ancient_debris · netherite_scrap · netherite_ingot · smithing_table · smithing_template · netherite_upgrade_smithing_template · bastion_remnant

## ancient-debris | 远古残骸的分布、采收与冶炼

- **生成范围**：远古残骸（`ancient_debris`）仅生成于下界（`the_nether`），范围覆盖 `y=8..119`，其中 `y=8..22`（峰值约 `y=15`）分布密度最高。原版生成规则使远古残骸绝不直接暴露在空气中（至少被周围方块完全包裹）。
- **采收与抗爆属性**：开采远古残骸至少需要**钻石镐（`diamond_pickaxe`）或下界合金镐**；铁镐及更低等级工具破坏不掉落物品。远古残骸爆炸抗性为 `1200`（与黑曜石相同），不会被床或 TNT 的爆炸摧毁。
- **合成下界合金锭**：`1` 块 `ancient_debris` 在熔炉或高炉中烧制产出 `1` 个 `netherite_scrap`（下界合金碎片）；`4` 个 `netherite_scrap` + `4` 个 `gold_ingot` 在工作台任意格无序合成 `1` 个 `netherite_ingot`（下界合金锭）。[远古残骸](https://minecraft.wiki/w/Ancient_Debris)、[下界合金锭](https://minecraft.wiki/w/Netherite_Ingot)。

## smithing-template-1201 | Java 1.20.1 锻造模板要求与复制配方

- **Java 1.20.1 强制三槽锻造**：自 Java 1.20 起，在锻造台（`smithing_table`）将钻石工具或钻石护甲升级为下界合金品质时，必须同时放入三项材料：
  1. 模板槽：`1` 个 `netherite_upgrade_smithing_template`（下界合金升级锻造模板）；
  2. 装备槽：`1` 件钻石工具或钻石护甲；
  3. 材料槽：`1` 个 `netherite_ingot`。
  缺少模板槽物品时锻造台不会生成输出，且每次升级会**消耗** `1` 个模板与 `1` 个下界合金锭。升级会保留原钻石装备的全部附魔、当前耐久损耗比例（按新上限换算）与铁砧累积惩罚。
- **模板获取与复制**：`netherite_upgrade_smithing_template` 仅自然出现于下界**堡垒遗迹（`bastion_remnant`）**的战利品箱中（宝藏室箱子必含至少 `1` 个，其他类型堡垒箱子约 `10%` 概率）。已拥有的模板可在工作台按以下配方复制为 `2` 个（净增 `1` 个）：`7` 颗 `diamond` + `1` 个 `netherrack` + `1` 个 `netherite_upgrade_smithing_template`。[锻造模板](https://minecraft.wiki/w/Smithing_Template)、[锻造台](https://minecraft.wiki/w/Smithing_Table)。

## netherite-properties | 下界合金装备的客观属性差异

- 下界合金物品实体掉入火焰或熔岩中**不会燃烧销毁**，会在熔岩表面漂浮（但仍会被仙人掌、虚空或爆炸销毁，且穿戴下界合金护甲本身不赋予玩家抗火免疫）。
- 相比钻石品质：下界合金工具与武器拥有更高的耐久（`2031` vs `1561`）、更高的挖掘速度与基础伤害；下界合金护甲每件额外提供 `+1` 点护甲韧性（单件 `3`）与 `+10%` 击退抗性（四件共 `40%` 击退抗性）。[下界合金](https://minecraft.wiki/w/Netherite)。

## limits | 适用边界

- 仅描述 Java 1.20.1 的三槽锻造台规则；Java 1.19 及更早版本的双槽免模板升级不适用于当前版本。

## Sources
- Minecraft Wiki: Ancient Debris — https://minecraft.wiki/w/Ancient_Debris
- Minecraft Wiki: Netherite Ingot — https://minecraft.wiki/w/Netherite_Ingot
- Minecraft Wiki: Smithing Template — https://minecraft.wiki/w/Smithing_Template
- Minecraft Wiki: Smithing Table — https://minecraft.wiki/w/Smithing_Table

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
