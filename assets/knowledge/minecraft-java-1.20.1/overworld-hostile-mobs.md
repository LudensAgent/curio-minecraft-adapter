# 主世界常见敌对生物机制（Java 1.20.1）

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-12-06 |

## Search terms
主世界常见敌对生物机制 · 敌对生物 · 怪物 · 苦力怕 · 爬行者 · 骷髅 · 流浪者 · 僵尸 · 尸壳 · 溺尸 · 女巫 · 幻翼 · 史莱姆 · 爆炸 · 缓慢箭 · 三叉戟 · 中毒 · 失眠 · creeper · skeleton · stray · zombie · husk · drowned · witch · phantom · slime · fuse · explosion · slowness · trident · insomnia · cat · ocelot

## creeper | 苦力怕（creeper）的引爆、取消与驱赶规则

- 苦力怕（`creeper`）在距离目标约 `3` 格内开始引爆计时（嘶嘶声与膨胀闪烁），标准引信时长为 `30` 游戏刻（`1.5` 秒）。在引信结束前，若目标离开超过约 `7` 格或失去视线，引爆计时会回退取消，苦力怕不会爆炸。
- 普通苦力怕爆炸威力为 `3`（高压苦力怕为 `6`），可破坏附近抗爆较低的方块并造成高额近距离伤害；在水中爆炸时不会破坏方块，但仍造成实体伤害。盾牌格挡可大幅减免或吸收正面的爆炸伤害。
- 苦力怕不会在日光下自燃；会主动避开猫（`cat`）与豹猫（`ocelot`）。死亡通常掉落 `0–2` 个火药（`gunpowder`）。[苦力怕](https://minecraft.wiki/w/Creeper)。

## undead-and-ranged | 僵尸、骷髅、流浪者与溺尸

- **僵尸（`zombie`）与尸壳（`husk`）**：僵尸为近战亡灵生物，在露天无遮挡的日光下且非雨天时会自燃（戴头盔时先消耗头盔耐久）；普通僵尸受伤时有概率触发增援生成，困难难度下部分僵尸可破坏木门。尸壳（沙漠变种）在日光下不自燃，近战命中会附加饥饿效果。两者死亡掉落 `rotten_flesh`（极低概率掉落铁锭、胡萝卜或马铃薯）。
- **骷髅（`skeleton`）与流浪者（`stray`）**：两者均使用弓进行远程射击，在露天晴朗日光下无头盔时会自燃。流浪者（`stray`）生成于积雪平原（`snowy_plains`）、冰刺平原、冻河等寒冷群系的露天暗处，其射出的箭矢命中后会附加 `30` 秒缓慢 I（`slowness`）效果。盾牌可完全格挡普通箭矢与缓慢箭。死亡掉落骨头（`bone`）与箭（`arrow`），流浪者另有概率掉落缓慢之箭。
- **溺尸（`drowned`）**：生成于河流、海洋、水下洞穴或由僵尸长期浸水转化；部分溺尸手持三叉戟（`trident`）进行高伤害远程投掷，且在水中移动灵活，日光下若浸在水中不会自燃。[僵尸](https://minecraft.wiki/w/Zombie)、[骷髅](https://minecraft.wiki/w/Skeleton)、[流浪者](https://minecraft.wiki/w/Stray)、[溺尸](https://minecraft.wiki/w/Drowned)。

## witch-phantom-slime | 女巫、幻翼与史莱姆

- **女巫（`witch`）**：远程投掷喷溅药水（缓慢、剧毒、虚弱、瞬间伤害），自身对魔法伤害有 `85%` 抗性，并会在着火、溺水或残血时自行饮用抗火、水肺或治疗药水。女巫在日光下不自燃，死亡掉落红石粉、萤石粉、糖、火药、蜘蛛眼、玻璃瓶、木棍等。
- **幻翼（`phantom`）**：当玩家连续至少 `3` 个游戏日（`72000` 游戏刻，约 `1` 小时真实时间）未在床上入睡，且处于露天、海平面以上、头顶无阻光方块时，夜间或雷暴期间高空会生成幻翼并俯冲攻击。躺在床上（不必等跳过整夜）即可重置失眠计时；幻翼在日光下会自燃，死亡掉落 `phantom_membrane`（用于酿造缓降药水与修复鞘翅）。
- **史莱姆（`slime`）**：自然生成于沼泽群系（`y=51..69`，亮度 ≤ 7，生成率随月相变化，满月最高、新月为 `0`）以及世界种子决定的史莱姆区块（`y < 40`，任意光照均可生成）。大型与中型史莱姆被击杀时会分裂为更小体型，仅小型史莱姆死亡掉落 `slime_ball`。[女巫](https://minecraft.wiki/w/Witch)、[幻翼](https://minecraft.wiki/w/Phantom)、[史莱姆](https://minecraft.wiki/w/Slime)。

## limits | 适用边界

- 生物伤害、装备生成概率与破门能力随世界难度（和平、简单、普通、困难）变化；和平难度下除极少数特殊机制外上述敌对生物不自然存在。
- 已知某敌对生物的机制不代表当前周围存在该生物；具体威胁以实时感知与实体观测为准。

## Sources
- Minecraft Wiki: Creeper — https://minecraft.wiki/w/Creeper
- Minecraft Wiki: Zombie — https://minecraft.wiki/w/Zombie
- Minecraft Wiki: Skeleton — https://minecraft.wiki/w/Skeleton
- Minecraft Wiki: Stray — https://minecraft.wiki/w/Stray
- Minecraft Wiki: Drowned — https://minecraft.wiki/w/Drowned
- Minecraft Wiki: Witch — https://minecraft.wiki/w/Witch
- Minecraft Wiki: Phantom — https://minecraft.wiki/w/Phantom
- Minecraft Wiki: Slime — https://minecraft.wiki/w/Slime

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
