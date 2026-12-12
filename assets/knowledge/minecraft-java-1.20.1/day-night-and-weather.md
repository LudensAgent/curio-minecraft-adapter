# 昼夜时间刻度与天气机制（Java 1.20.1）

## Applicability
| Field | Value |
| --- | --- |
| Edition | Java |
| Game version | 1.20.1 |
| Mod / loader | none (vanilla) |
| Source revision | MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f |
| Reviewed | 2026-12-06 |

## Search terms
昼夜时间刻度与天气机制 · 时间 · 游戏刻 · 昼夜 · 白天 · 夜晚 · 日出 · 日落 · 午夜 · 天亮 · 天气 · 下雨 · 下雪 · 雷暴 · 闪电 · 避雷针 · 月相 · day · night · tick · time_of_day · sunrise · sunset · rain · snow · thunderstorm · lightning · lightning_rod · moon_phase

## day-night-cycle | 昼夜周期与精确时间刻度

Java 1.20.1 默认游戏速率为每秒 `20` 游戏刻（`1000` 游戏刻 = `50` 秒真实时间）。一个完整主世界昼夜周期为 `24000` 游戏刻（`20` 分钟真实时间）：

| 刻度（`timeOfDay`） | 阶段与客观特征 |
| --- | --- |
| `0` | 日出后清晨开始（晴天 `0..12000` 为白天，共 `10` 分钟） |
| `6000` | 正午（太阳位于天顶） |
| `12000` | 日落开始（`12000..13000` 为黄昏，约 `50` 秒） |
| `12542` | 晴天起允许在床上入睡（雨天为 `12010`） |
| `13000` | 夜晚开始（天空光照降至允许露天刷怪水平） |
| `18000` | 午夜（距离 `23000` 天亮剩 `5000` 刻，约 `4.2` 分钟） |
| `22300` | 黎明曙光开始 |
| `23000` | 黎明转昼（`23460` 起晴天不可再入睡；露天无头盔亡灵怪开始自燃） |
| `24000`（归 `0`） | 下一游戏日开始 |

从 `13000` 到 `23000` 共 `10000` 游戏刻，折合真实时间约 **`8.3` 分钟**（含黄昏与黎明转换期，夜间敌对怪活跃期约 `7`–`8.5` 分钟）。下界与末地不存在昼夜循环，时钟在这两个维度会随机旋转。[昼夜更替](https://minecraft.wiki/w/Daylight_cycle)。

## weather | 降雨、降雪与雷暴规则

- **群系表现差异**：天气为全局状态，但在不同群系表现不同：温和群系下雨（`rain`），寒冷群系（如 `snowy_plains`、`snowy_taiga`）下雪并可在露天表面堆积雪层，干旱群系（如沙漠、热带草原、恶地）不降水。
- **雨天对环境的影响**：降雨会扑灭露天火焰、湿润露天耕地、缩短露天钓鱼的咬钩等待时间，并**阻止露天亡灵生物（僵尸、骷髅、流浪者、幻翼等）在白天自燃**。
- **雷暴（`thunderstorm`）**：雷暴期间天空亮度显著降低，即便在白天的露天环境下也可能生成敌对生物；雷暴期间无论白天还是夜晚都允许在床上入睡，入睡跳过后同时清除雷暴。
- **闪电与避雷针（`lightning_rod`）**：雷暴中随机落雷可引燃可燃方块并转化特定生物（如苦力怕变为高压苦力怕、猪变为僵尸猪灵、村民变为女巫）。铜制避雷针（`lightning_rod`）可将 Java 1.20.1 中水平半径 `128` 格内的落雷吸引至自身并输出红石信号（周围易燃方块仍可能被雷击点着）。[天气](https://minecraft.wiki/w/Weather)、[雷暴](https://minecraft.wiki/w/Thunderstorm)。

## limits | 适用边界

- 若服务器修改了 `doDaylightCycle` 或 `doWeatherCycle` 游戏规则，或因卡顿导致 TPS 低于 `20`，上述真实秒数换算与自然天气切换不适用。

## Sources
- Minecraft Wiki: Daylight cycle — https://minecraft.wiki/w/Daylight_cycle
- Minecraft Wiki: Weather — https://minecraft.wiki/w/Weather
- Minecraft Wiki: Thunderstorm — https://minecraft.wiki/w/Thunderstorm

Source revision: MinecraftLLM@1d5ded5464d6713103a57a053972053d6c58576f. Individual wiki page revisions were not recorded by the source documents; `verification` stays `unverified`.
