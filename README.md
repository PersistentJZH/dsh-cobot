<h1 align="center">
  <img src="./client/cobot-icon.svg" width="80" alt=""><br>
  DSH CoBot
</h1>

<p align="center">跨会话记忆 · 主动跟进 · 跨工作区任务编排</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-cobot"><img src="https://img.shields.io/npm/v/dsh-cobot.svg" alt="npm 版本"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT 许可证"></a>
  <a href="https://github.com/PersistentJZH/dsh-cobot/actions/workflows/test.yml"><img src="https://github.com/PersistentJZH/dsh-cobot/actions/workflows/test.yml/badge.svg" alt="构建与测试状态"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX%20DO-community-1c1c1e.svg" alt="LINUX DO 社区"></a>
</p>

<p align="center">
  <a href="./README.en.md">English</a> ·
  <a href="#功能概览">概览</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#架构原理">架构</a> ·
  <a href="#功能列表">功能</a> ·
  <a href="#开发贡献">贡献</a>
</p>

DSH CoBot 是一款为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 开发的**个人助手插件**，支持长期记忆、多 Bot 协作、任务编排与调度、任务主动跟进、移动端控制等能力。

<p align="center">
  <a href="./docs/media/readme/zh-CN/cobot-overview.png">
    <img src="./docs/media/readme/zh-CN/cobot-overview.png" width="960" alt="开发助手在两个工作区并行开发订单 CSV 导出功能，桌宠提示任务完成。手机会话列表与电脑侧栏一致，展示导出规则、开发进度、权限检查和文档更新。">
  </a>
</p>

DSH 提供了 Git 工作树、跨工作区并行开发、智能体团队协作和连接器等原生能力。面对一项具体需求，人往往很难迅速判断该用哪些能力、怎么组合。简单任务用昂贵的模型会增加成本，复杂任务用能力不足的模型可能导致返工，没理清依赖还会让本可并行的任务互相等待。

**拆解任务、梳理依赖、判断每项工作适合用哪个模型，恰好是大模型擅长的事。** 因此，CoBot 在 DSH 原生能力之上增加了一层[智能调度](#调度架构)。你只需说明目标和验收标准，CoBot 就会结合你的[调度偏好](#调度偏好)选择模型，安排独立任务并行推进，并根据执行结果决定下一步，力求在保证交付质量的同时减少 Token 消耗、缩短开发时间。

CoBot 的[长期记忆](#长期记忆与技能)系统借鉴了 [Claude Code 的自动记忆设计](https://code.claude.com/docs/en/memory#auto-memory)，用本地 Markdown 文件分层保存项目约定和历史决策。在此基础上，CoBot 新增了**自动整理、摘要长度控制和来源追溯**三项能力。新会话按需读取细节，力求以尽可能低的 Token 开销提供精准、可追溯的长期记忆。

CoBot 还会借助经你授权的连接器等工具[感知外部变化](#外部系统集成)（如飞书消息、GitHub 动态等）。无论是开启新会话，还是[用手机远程接手](#手机访问)，你都能继续推进任务，不必反复交代项目背景和最新进展。

从提出需求到上线，CoBot 会持续跟进、主动汇报，在需要你做决定时提醒你。

<!-- B 站项目演示视频发布后，在此添加封面和播放链接。 -->

## 功能概览

- **[DSH 原生调度](#调度架构)** — 按依赖调度项目会话，支持[跨工作区并行开发](#跨工作区任务调度)、Git 工作树隔离和会话内智能体团队协作。
- **[调度偏好](#调度偏好)** — 为每个 Bot 选择「节省」「智能」或「质量」，也可限定新项目会话的可用模型范围或指定模型。
- **[主动汇报](#调度架构)** — 任务受阻时主动提醒你，完成后在原对话汇总改动、测试结果和遗留问题。
- **[统一任务中心](#任务中心)** — 集中查看各助手和群聊中等你处理的任务，点击来源即可回到原消息。
- **[任务交接](#任务中心)** — 将 DSH 会话整理成待办，保留目标、尝试过的方法和下一步，随时换助手或工作区接着做。
- **[跨会话记忆](#记忆架构)** — 新会话自动带入个人偏好和项目约定，按需回查原始记录，节省 Token。
- **[技能库](#技能库)** — 搜索、添加或学习工作流程，分别为主助手和子 Bot 选择技能。
- **[自定义子 Bot](#子-bot-和群聊)** — 按职责为每个子 Bot 配置模型、技能和权限，私聊记忆彼此独立。
- **[群聊协作](#子-bot-和群聊)** — 群成员各自决定是否发言。你也可以点名一位成员交办任务，在群里接收结果。
- **[外部系统跟进](#外部系统集成)** — 对照飞书消息与 GitHub Issue、PR 核实进展，提炼待办并给出处理建议。
- **[定时提醒与简报](#主动跟进与定时提醒)** — 简单提醒无需调用模型。定时简报可查阅授权资料，附上信息来源。
- **[手机远程控制](#手机访问)** — 离开电脑后，仍可在授权范围内查看进度、交办任务或续接 DSH 会话。
- **[桌面宠物](#聊天头像与桌面宠物)** — 点击桌宠随时打开迷你聊天窗，点击任务气泡直达对应的子 Bot 私聊或群聊。

## 快速开始

1. 在 DSH Desktop 中打开 **插件 → 添加插件**。
2. 输入 `dsh-cobot`，选择 **npm 官方源** 并安装。
3. 安装完成后，点击 **立即启用**，按提示重启 DSH Desktop。

<details>
<summary>用命令行安装到 DSH Desktop</summary>

首次使用时，先启动一次 DSH Desktop，再完全退出。用[桌面版自带的命令行工具](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.zh.md)运行以下命令，完成后重新打开 DSH。

```sh
dsh plugin --profile desktop add dsh-cobot --registry=https://registry.npmjs.org
```

如果 macOS 终端找不到桌面版的 `dsh`，先在当前终端运行以下命令，再执行安装命令。

```sh
export PATH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin:$PATH"
```

</details>

<details>
<summary>从源码安装当前分支（部分新功能可能尚未发布到 npm）</summary>

准备 **Node.js 22.18+**，确认桌面版已完成首次启动并完全退出。在仓库根目录用 Bash 或 Zsh 运行以下命令，使用桌面版自带的 `dsh` 安装到 `desktop` 配置。

```sh
dir="${DSH_HOME:-$HOME/.dsh}/local-packages/$(date +%Y%m%d-%H%M%S)"
npm ci &&
  mkdir -p "$dir" &&
  archive=$(npm pack --silent --foreground-scripts=false --pack-destination "$dir") &&
  dsh plugin --profile desktop add --offline "$dir/$archive"
```

重新打开 DSH。桌面版会引用生成的 `.tgz` 文件，请保留安装包。更多环境说明见[开发指引](./docs/development/README.zh-CN.md)。

如果正在 DSH 内开发插件，请按宿主指引使用插件管理器。安装后核对目标配置引用的包，重新加载后再检查改动是否生效。只替换已安装的前端文件属于临时预览，重新安装时可能会被覆盖。

</details>

## 架构原理

<p align="center">
  <a href="./docs/media/readme/zh-CN/architecture.drawio.svg">
    <img src="./docs/media/readme/zh-CN/architecture.drawio.svg" width="680" alt="DSH CoBot 总架构。个人助手结合长期记忆和已授权的外部信息，将任务委派给各工作区的 DSH 项目会话，跟进进度并汇总结果。">
  </a>
</p>

### 调度架构

**CoBot 以 DSH 原生项目会话为调度单位。** 同一项任务可以跨工作区并行推进。自动分配时，助手根据接单 Bot 的[调度偏好](#调度偏好)和具体任务，分别为每个新会话选择模型。续接已有会话时沿用原模型。

<p align="center">
  <a href="./docs/media/readme/zh-CN/native-scheduling.svg">
    <img src="./docs/media/readme/zh-CN/native-scheduling.svg" width="680" alt="每个 Bot 可选节省、智能或质量。CoBot 按偏好为新会话选模型，按任务依赖调度不同工作区的 DSH 原生项目会话。会话可按需使用多轮目标、智能体团队和 Git 工作树，并将执行结果回传给 CoBot。">
  </a>
</p>

**按需组合 DSH 原生能力。** 大模型拆分任务、分析依赖，CoBot 在委派前核对权限、工作目录和剩余轮数。需要多轮推进时可设置目标，在会话内分工可启用智能体团队，并行改动可用 Git 工作树隔离。每个会话都沿用 DSH 的工具、沙箱和审批机制，你可以随时查看进度或接手。

**每个会话都有独立的执行回执。** CoBot 对照验收标准检查结果，按需续接原会话或追加任务。即使汇总失败，你也能分别查看各会话的改动和测试结果。

CoBot 用 SQLite 保存任务进度，重启后会核对原会话，避免重复派发。项目会话结束时会触发检查，插件也会每 10 秒核对一次状态。主助手默认每小时例行检查一次，没有待跟进事项且未开启应用自动检查时，不调用模型。

### 记忆架构

**常用结论自动带入，细节按需回查。** CoBot 将新增对话整理成本地 Markdown，无需部署向量数据库。新会话自动带入的个人总摘要和项目总摘要各限约 2,500 Token。摘要更新前，助手就能使用新便签和近期会话引用。明确更改已有默认规则时，助手可立即写入更正便签。「仅这一次」的例外不会替换长期默认值。

<p align="center">
  <a href="./docs/media/readme/zh-CN/memory-flow.drawio.svg">
    <img src="./docs/media/readme/zh-CN/memory-flow.drawio.svg" width="680" alt="便签和会话摘要汇入总摘要，新会话也能使用待整理便签和近期记录引用。本机 MCP 客户端只能查询已授权的摘要和便签。">
  </a>
</p>

[任务唤醒流程](./docs/media/readme/zh-CN/cobot-scheduling.drawio.svg) · [架构文档](./docs/architecture.zh-CN.md)

## 功能列表

以下 DSH Web 截图使用演示数据，点击可放大。

### 跨工作区任务调度

给订单页加 CSV 导出时，CoBot 可以在 `shop-api` 开发接口、补充测试，同时在 `shop-web` 添加导出按钮。打开 **调度树** 可查看各会话进度。

<p align="center">
  <a href="./docs/media/readme/zh-CN/dispatch-tree.png">
    <img src="./docs/media/readme/zh-CN/dispatch-tree.png" width="960" alt="调度树中，接口和测试分别在 shop-api 的两个工作树中执行，导出按钮在 shop-web 原目录中开发。">
  </a>
</p>

用独立的 Git 工作树隔离并行改动，挑选需要的提交一起测试，确认后再合并。[查看工作树示例](./docs/media/readme/zh-CN/worktree-integration.drawio.svg)

### 调度偏好

默认用 **智能** 模式为新项目会话自动选模型。点 **调度树** 旁的齿轮，可为每个 Bot 切换到 **节省** 或 **质量**，也可以限定模型范围或指定模型。

<details>
<summary>查看调度模型设置截图</summary>

<p align="center">
  <a href="./docs/media/readme/zh-CN/dispatch-preferences.png">
    <img src="./docs/media/readme/zh-CN/dispatch-preferences.png" width="960" alt="开发助手的调度模型设置中已选中自动分配，调度偏好为智能，可用模型为 Demo 和 Demo Pro。">
  </a>
</p>

</details>

### 子 Bot 和群聊

点 **CoBot 小助手** 旁的 **＋** 创建 Bot 或群聊。每个 Bot 可单独设置职责、模型、技能和权限。在群里交办项目任务时，**只 @ 一位负责人**。它可以请其他成员协助，再把结论发回群里。

<p align="center">
  <a href="./docs/media/readme/zh-CN/group-chat.png">
    <img src="./docs/media/readme/zh-CN/group-chat.png" width="960" alt="上线评审群里，小数确认 CSV 和页面的订单笔数与总金额一致，小测汇报 12 项测试全部通过。右侧列出群成员及各自职责。">
  </a>
</p>

普通群消息即使无人回复也会消耗 Token。只想同步信息时，选 **仅公告** 可跳过模型调用。[群聊与 Bot 管理](./docs/architecture.zh-CN.md#子-bot-与群聊)

### 任务中心

主助手的 **任务中心** 汇总所有对话中的任务。点 **查看原对话** 可回到最初的请求。

<p align="center">
  <a href="./docs/media/readme/zh-CN/task-center.png">
    <img src="./docs/media/readme/zh-CN/task-center.png" width="960" alt="CoBot 在中间的聊天区询问是否导出退款订单。右侧看板显示这项待办、订单导出进度（2/3）和正在跟进的评审。">
  </a>
</p>

- 在 DSH 会话中点 **… → 任务交接**，把进展和下一步存为待办。委派后才执行，可换助手或工作区，未提交的改动留在原处。
- 停止回复只中断当前回答。选择 **取消任务** 可结束整项工作，保留已有改动。

### 外部系统集成

在 **Bot → 应用连接** 授权后，CoBot 可对照飞书里 @ 你的消息和 GitHub 上的 Issue、PR，找出待办。**后台跟进只读**，写入需单独授权并逐项确认。

### 主动跟进与定时提醒

- **原文提醒**无需调用模型，例如「周五下午四点提醒我检查订单导出」。
- **定时简报**可查阅已授权的资料，例如「每天早上九点列出等我评审的 PR，附上链接和测试结果」。

### 长期记忆与技能

你说「格式和上次一样」，CoBot 就能从 **项目记忆** 中找回 CSV 列顺序和金额格式。在 **记忆库** 里可以回看原会话、更正或遗忘记录。

<p align="center">
  <a href="./docs/media/readme/zh-CN/memory-library.png">
    <img src="./docs/media/readme/zh-CN/memory-library.png" width="960" alt="记忆库中，shop-api 的项目摘要记录了订单筛选规则、CSV 列顺序和金额保留两位小数的约定，并链接到确认格式和核对范围的两次会话。">
  </a>
</p>

启用记忆后，主助手和子 Bot 的私聊可共享 **个人偏好**，群聊无法读取个人记忆。本机其他 AI 客户端可通过 [MCP 只读访问](./docs/architecture.zh-CN.md#本机只读-mcp) 查询你授权的摘要和便签。

#### 技能库

在 **Bot → 技能库** 导入或创建技能，再分配给需要的助手。开启 **技能学习** 后，试着说「把刚才的发布检查流程学成技能」，CoBot 会起草步骤供你审核。[查看草稿](./docs/media/readme/zh-CN/skill-suggestion.png) · [技能使用说明](./docs/architecture.zh-CN.md#技能学习与调用)

### 聊天头像与桌面宠物

在 DSH 本地会话中输入 `/cobot-avatar-creator` 制作头像和桌宠。点桌宠打开迷你聊天窗，点任务气泡回到原对话。Windows 和 Linux 版桌宠为实验功能，需[配置 PySide6](./README.en.md#chat-avatars-and-desktop-pet)。

### 手机访问

电脑和 DSH Desktop 保持运行时，你可以用手机看进度、交办任务或继续对话。打开 **连接与访问 → 手机访问**，用手机扫码，在电脑输入六位码，**核对权限后再批准**。只看进度可选 **改为仅查看**。

<p align="center">
  <a href="./docs/media/readme/zh-CN/mobile-access.svg">
    <img src="./docs/media/readme/zh-CN/mobile-access.svg" width="680" alt="同一可信网络内用局域网 HTTPS 直连，跨网可用自建中继，消息端到端加密。还可通过 Cloudflare 临时连接。手机扫码申请，电脑核对六位码与权限后授权。">
  </a>
</p>

在可信局域网内用 HTTPS 直连，跨网可用[自建中继](./relay/README.md)传输端到端加密的消息。macOS 还支持临时公网，Cloudflare 会处理会话凭据和聊天内容。

[手机配对指南](./mobile/README.md) · [用 `/cobot-relay-deploy` 部署中继](./skills/cobot-relay-deploy/SKILL.md) · [连接与权限](./docs/mobile-architecture.zh-CN.md) · [安全说明](./SECURITY.md#mobile-access)

### 日志与用量

在 **运行记录** 中按助手、任务或会话查看 Token 用量。点击趋势图可核对耗时、排查失败原因。[查看用量示例](./docs/media/readme/zh-CN/token-usage.png)

### 数据与隐私

桌面版数据默认保存在 `~/.dsh/profiles/desktop/cobot/`，**记忆文件和备份未加密**。对话、相关记忆和外部查询结果可能发送给所选模型。遗忘只清理插件管理的内容，DSH 原始日志和外部副本需另行管理。[安全与隐私说明](./SECURITY.md)

## 开发贡献

欢迎提交问题、改进记忆与任务调度，或开发新的应用连接器。使用 Node.js 22.18 或更高版本，在仓库根目录运行以下命令。

```sh
npm ci
npm test
```

[开发指引](./docs/development/README.zh-CN.md) · [评测方法](./docs/benchmark.zh-CN.md) · [提交 Issue](https://github.com/PersistentJZH/dsh-cobot/issues)

项目代码采用 [MIT 许可证](./LICENSE)。欢迎按[角色包制作指南](./skills/cobot-avatar-creator/SKILL.md)贡献原创或获准分发的头像和桌宠，可参考[「墨点」](./avatars/inkdot/)。默认角色[「蓝色大肥鱼」](./NOTICE.md)采用 CC BY-NC-SA 4.0，仅限非商业使用。
