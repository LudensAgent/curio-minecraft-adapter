# Ludens Minecraft 适配器

<p>
  <a href="https://www.npmjs.com/package/@ludensagent/minecraft-adapter"><img src="https://img.shields.io/npm/v/%40ludensagent%2Fminecraft-adapter.svg" alt="npm @ludensagent/minecraft-adapter"></a>
  <img src="https://img.shields.io/badge/minecraft-Java%201.20.1-62B47A.svg" alt="Minecraft Java 1.20.1">
  <img src="https://img.shields.io/badge/node-%3E%3D24-339933.svg" alt="Node.js 24+">
  <img src="https://img.shields.io/badge/typescript-5.9-3178C6.svg" alt="TypeScript 5.9">
  <img src="https://img.shields.io/badge/license-PolyForm--Noncommercial--1.0.0-4B5563.svg" alt="PolyForm Noncommercial 1.0.0">
</p>

[English](README.md) | 简体中文 | [npm (`@ludensagent/minecraft-adapter`)](https://www.npmjs.com/package/@ludensagent/minecraft-adapter)

面向 [Ludens](https://github.com/LudensAgent/Ludens) 的 **Minecraft Java 版 1.20.1** 游戏适配器（L1），基于 Mineflayer `4.39.0` 与 `@ludensagent/minecraft-3d-memory@0.12.5` 实现。

本适配器严格遵循 Ludens 自主权边界：只提供有界、可验证的环境观测、3D 空间记忆、寻路与导航辅助、身体/窗口原语、持久化操作台账以及面向版本的原版机制参考文档；不内置自主生存循环、目标决策、攻略流程或隐式自动救援策略。每次动作均明确区分请求受理、执行开始、SDK 返回结果与真实世界状态回读。

## 核心能力

- **单主连接与环境生命周期（`src/index.ts`、`src/module.ts`、`src/events/`、`src/time/`）**：单主 Mineflayer 连接管理（`initialize` / `shutdown`），显式 `respawn: false`（不自动重生、不隐式重连），带实例级 `sourceEpoch` 的标准化事件源、真实时间与游戏时钟分离（`sampleGameClock`），以及完整 `GameAdapterModule` 接入（`ludens.minecraft.java`）。
- **有界感知与观测快照（`src/perception/`、`src/observations/`）**：只读快照（`captureSnapshot`、`readBlocks`），覆盖姿态、生命/饥饿、物品栏、周边实体、准星与身体周围方块、流体/载具/鞘翅状态，严格区分 `unknown` 与 `not_loaded`，不做透视扫描。
- **3D 空间记忆与体素导航（`src/spatial/`、`src/navigation/`）**：基于 `@ludensagent/minecraft-3d-memory@0.12.5` 的 SQLite 3D 体素观测与资源/传送门锚点持久化，配套有界 3D 导航（`move.travel_to`、`move.explore_toward`、`move.walk_waypoints`），支持跳跃/台阶/下落物理建模、水/岩浆危险停机与调用方显式授权的通路编辑辅助。
- **有界身体原语、窗口事务与执行能力（`src/actions/`、`src/inventory/`、`src/capabilities/`）**：串行化身体原语（`look`、`pressKeys`、`moveStep`、`walkWaypoints`、`mineCell`、`placeCell`、`interact`、`useItem`、`useItemHold`、`hitEntity`、`equip`、`dismount`、`chatSend`）、服务端确认的容器/合成/熔炉/交易/铁砧/附魔窗口事务，以及有界执行能力（挖掘、游泳、乘船、钓鱼、远程射击、举盾格挡、蓝图批量放置）。
- **持久化操作台账与取消围栏（`src/operations/`）**：幂等文件台账（`operationId`）、基于 `AsyncLocalStorage` 的逐动作写包许可（取消后阻断滞后 SDK 写入）、副作用预留/结算核算与有界进度事件回放。
- **基础技能目录与机制知识资产（`src/base/`、`src/knowledge/`、`assets/`）**：包含 `ludens.game.json` 清单（`packageId: "ludens.minecraft.java"`、`skillNamespace: "minecraft.java"`）、54 个声明式 Base Skill 及输入/输出 JSON 契约，以及 34 份原版 Minecraft Java 1.20.1 客观机制参考文档。
- **只读观测端点（`src/observer.ts`）**：可选的本机回环只读观测端点，便于外部检查与诊断。

## 仓库结构

| 路径 | 职责 |
|---|---|
| [`src/module.ts`](src/module.ts) | `createMinecraftAdapterModule()` 入口，实现 Ludens `GameAdapterModule` 契约。 |
| [`src/index.ts`](src/index.ts) | 单主适配器工厂（`createMinecraftAdapter`）、连接生命周期与 `coreView` / `SkillAdapterPort` 导出。 |
| [`src/perception`](src/perception) 与 [`src/observations`](src/observations) | 有界快照、遮挡/射线采样与标准化观测摄入。 |
| [`src/spatial`](src/spatial) 与 [`src/navigation`](src/navigation) | 3D 体素空间记忆接入（`@ludensagent/minecraft-3d-memory@0.12.5`）与有界导航协调器。 |
| [`src/actions`](src/actions)、[`src/inventory`](src/inventory)、[`src/capabilities`](src/capabilities) | 串行身体原语、服务端确认的窗口事务与有界执行能力。 |
| [`src/operations`](src/operations) | 持久化 `operationId` 台账、副作用预留/结算、进度回放与取消围栏。 |
| [`src/base`](src/base) 与 [`src/knowledge`](src/knowledge) | Base Skill 目录注册与包内知识资产加载/操作手册接缝。 |
| [`src/blueprint-design.ts`](src/blueprint-design.ts) 与 [`src/blueprint-codec.ts`](src/blueprint-codec.ts) | Minecraft 蓝图领域规范与方块编解码辅助。 |
| [`assets`](assets) | `ludens.game.json` 清单、54 个 Base Skill 契约与清单（`assets/skills`、`assets/contracts`）及 34 份原版 1.20.1 知识文档（`assets/knowledge`）。 |
| [`schema`](schema) | `ludens.game.json` JSON Schema（`ludens-game-manifest.schema.json`）。 |
| [`examples`](examples) 与 [`scripts`](scripts) | 消费端集成示例、包构建脚本与真实服务端 E4 验证脚本。 |
| [`test`](test) | 离线单元测试、契约校验、导航、窗口事务、操作台账与空间记忆测试集。 |

## 安装与接入

需要 **Node.js 24+** 与 **npm 10+**，并运行在 [Ludens](https://github.com/LudensAgent/Ludens)（`@ludensagent/*`）之中。

> **注意**：[`@ludensagent/minecraft-adapter`](https://www.npmjs.com/package/@ludensagent/minecraft-adapter)（`0.1.1`）是 **Ludens 的游戏适配器插件**，不是独立可运行的机器人程序。单独执行 `npm install @ludensagent/minecraft-adapter` 无法直接启动使用，请在 **Ludens Web 界面中可视化安装并启用**，或将其接入 Ludens 静态目录。

### 方式一：在 Ludens Web 界面可视化安装（推荐）

1. 启动 [Ludens](https://github.com/LudensAgent/Ludens)（运行 `npm start`，或双击 `start.bat` / `start.command` / `start.sh`），在浏览器打开 `http://127.0.0.1:7777`。
2. 在**安装向导第 1 步**（或**适配器管理页**）选择 **Minecraft Java 1.20.1**（`@ludensagent/minecraft-adapter`）直接从 npm 安装；如需离线安装，也可选择**本地路径**指向本地源码目录或解压后的 Release 包。
3. 启用适配器后，即可在 Ludens 中新建 Minecraft Session 并连接你的 Java 1.20.1 服务器。

### 方式二：接入自定义 Ludens 静态目录（进阶）

如果你通过自定义静态目录而非安装向导管理适配器，可在 Ludens 环境中安装该包及可选的 3D 空间记忆 peer 依赖：

```bash
npm install @ludensagent/minecraft-adapter @ludensagent/minecraft-3d-memory@0.12.5 better-sqlite3
```

或从源码本地构建打包：

```bash
git clone https://github.com/LudensAgent/curio-minecraft-adapter.git
cd curio-minecraft-adapter
npm install --no-audit --no-fund
node scripts/build-contract-artifacts.mjs --ludens ../Ludens --sha <ludens-full-sha> --out ../_ludens-contracts-build
npm run build
npm pack
# 生成 ludensagent-minecraft-adapter-0.1.1.tgz
```

随后在 Ludens 操作者目录文件中声明模块（参考 Ludens 仓库中的 `examples/control-plane/adapters.catalog.minecraft.ts`）：

```ts
import { defineAdapterCatalog } from "@ludensagent/composition/packages";
import { createMinecraftAdapterModule } from "@ludensagent/minecraft-adapter/module";

export default defineAdapterCatalog([createMinecraftAdapterModule()]);
```

### 子路径导出

| 导出路径 | 用途 |
|---|---|
| `@ludensagent/minecraft-adapter` | 核心适配器工厂（`createMinecraftAdapter`）与类型定义。 |
| `@ludensagent/minecraft-adapter/module` | Ludens `GameAdapterModule` 集成入口（`createMinecraftAdapterModule`）。 |
| `@ludensagent/minecraft-adapter/spatial` | 3D 空间记忆存储、摄入与读取端口。 |
| `@ludensagent/minecraft-adapter/navigation` | 有界导航协调器与移动规则原语。 |
| `@ludensagent/minecraft-adapter/capabilities` | 有界非导航执行能力集合。 |
| `@ludensagent/minecraft-adapter/base` | Base Skill 目录、绑定溯源与注册辅助。 |
| `@ludensagent/minecraft-adapter/knowledge` | 包内知识资产加载与操作手册接缝。 |
| `@ludensagent/minecraft-adapter/observer` | 可选本机回环只读观测端点。 |
| `@ludensagent/minecraft-adapter/assets/ludens.game.json` | Ludens 声明式游戏包清单。 |

## 连接参数

在 Ludens 中新建 Minecraft Session 时需填写以下连接参数：

| 参数 | 必填 | 说明 |
|---|---|---|
| `host` | 是 | Minecraft Java 1.20.1 服务器地址（如 `127.0.0.1`）。 |
| `port` | 是 | 服务器 TCP 端口（如 `25565` 或局域网开放端口）。 |
| `username` | 是 | 离线模式下的机器人玩家名。 |
| `version` | 是 | 精确游戏版本：`1.20.1`。 |
| `observerEnabled` | 否 | 是否开启只读本机回环观测端点。 |
| `observerHost` | 否 | 观测端点监听地址（`127.0.0.1`、`localhost` 或 `::1`）。 |
| `observerPort` | 否 | 观测端点 TCP 端口（`1..65535`）。 |

## 测试与验证

以下检查均可在本地离线运行，无需启动真实 Minecraft 服务器：

```sh
# 类型检查
npm run typecheck

# 构建 dist/ 发布产物
npm run build

# 运行离线单元测试与契约测试
npm test
```

如需针对本地离线 Minecraft Java 1.20.1 服务器运行可选 E4 实测脚本（需额外准备服务端 JAR 与 Java 17）：

```sh
B03_SERVER_JAR="/path/to/server-1.20.1.jar" \
B03_JAVA="/path/to/java" \
npm run test:e4
```

## 已知限制

- 仅面向 **Minecraft Java 版 1.20.1**（基于 Mineflayer `4.39.0` 的离线模式 / 局域网 / 本地服务器），暂不支持其他版本或基岩版。
- 持久化 3D 空间记忆与体素导航需安装可选 peer 依赖 `@ludensagent/minecraft-3d-memory@0.12.5` 与 `better-sqlite3@^12`。
- 离线测试覆盖适配器契约、取消围栏、操作台账恢复、窗口事务与导航逻辑；真实服务端物理细节与模组服行为需结合实机测试验证。

## 许可证

源码可用双协议授权（Source-Available Dual License）—— **Copyright (c) 2026 Solan**：

- **授权范围**：覆盖本适配器软件实现本身（运行时接入、寻路与导航算法、观测/空间/动作/窗口适配以及 Base Skill 实现）。
- **非商业用途**（个人学习、爱好项目、学术研究与非商业组织）：按 **PolyForm Noncommercial License 1.0.0** 免费使用（详见 [LICENSE](LICENSE)、[NOTICE](NOTICE)）。
- **商业用途**：需向版权人 **Solan** 单独获取商业授权。商业授权咨询请联系 `personal@decision01.com` 或访问 <https://www.ludensagent.com>。

### 排除项与第三方声明

- `assets/knowledge/` 目录包含描述原版 Minecraft 游戏机制的客观参考资料，不纳入商业授权主张范围；本仓库不对 Minecraft 名称、游戏机制或 Mojang AB / Microsoft 的知识产权主张任何所有权。
- 第三方依赖（包括 `mineflayer`、`prismarine-block`、`vec3` 及 `@ludensagent/*` 等）各自受其原有开源协议约束。

Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft.
