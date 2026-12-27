<h1 align="center">
  <img src="./client/cobot-icon.svg" width="108" alt=""><br>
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

## 总介绍

DSH CoBot 是一款为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 开发的**个人助手插件**，支持长期记忆、多 Bot 协作、任务编排与调度、任务主动跟进、移动端控制等能力。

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
- **[技能学习](#长期记忆与技能)** — 将重复操作整理成技能草稿，经你审核后可跨项目复用。
- **[自定义子 Bot](#子-bot-和群聊)** — 按职责为每个子 Bot 配置模型、技能和权限，私聊记忆彼此独立。
- **[群聊协作](#子-bot-和群聊)** — 模型根据话题选择发言人。你也可以点名一位成员交办任务，在群里接收结果。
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

</details>

## 架构原理

<p align="center">
  <a href="./docs/media/readme/zh-CN/architecture.drawio.svg">
    <img src="./docs/media/readme/zh-CN/architecture.drawio.svg" width="850" alt="DSH CoBot 总架构。个人助手结合长期记忆和已授权的外部信息，将任务委派给各工作区的 DSH 项目会话，跟进进度并汇总结果。">
  </a>
</p>

### 调度架构

**CoBot 以 DSH 原生项目会话为调度单位。** 同一项任务可以跨工作区并行推进。自动分配时，助手根据接单 Bot 的[调度偏好](#调度偏好)和具体任务，分别为每个新会话选择模型。续接已有会话时沿用原模型。

<p align="center">
  <a href="./docs/media/readme/zh-CN/native-scheduling.svg">
    <img src="./docs/media/readme/zh-CN/native-scheduling.svg" width="850" alt="每个 Bot 可选节省、智能或质量。CoBot 按偏好为新会话选模型，按任务依赖调度不同工作区的 DSH 原生项目会话。会话可按需使用多轮目标、智能体团队和 Git 工作树，并将执行结果回传给 CoBot。">
  </a>
</p>

**按需组合 DSH 原生能力。** 大模型拆分任务、分析依赖，CoBot 在委派前核对权限、工作目录和剩余轮数。需要多轮推进时可设置目标，在会话内分工可启用智能体团队，并行改动可用 Git 工作树隔离。每个会话都沿用 DSH 的工具、沙箱和审批机制，你可以随时查看进度或接手。

**每个会话都有独立的执行回执。** CoBot 对照验收标准检查结果，按需续接原会话或追加任务。即使汇总失败，你也能分别查看各会话的改动和测试结果。

CoBot 用 SQLite 保存任务进度，重启后会核对原会话，避免重复派发。项目会话结束时会触发检查，插件也会每 10 秒核对一次状态。主助手默认每小时例行检查一次，没有待跟进事项且未开启应用自动检查时，不调用模型。

### 记忆架构

**常用结论自动带入，细节按需回查。** CoBot 将新增对话整理成本地 Markdown，无需部署向量数据库。新会话自动带入的个人总摘要和项目总摘要各限约 2,500 Token。摘要更新前，助手就能使用新便签和近期会话引用。

<p align="center">
  <a href="./docs/media/readme/zh-CN/memory-flow.drawio.svg">
    <img src="./docs/media/readme/zh-CN/memory-flow.drawio.svg" width="820" alt="便签和会话摘要汇入总摘要，新会话也能使用待整理便签和近期记录引用。本机 MCP 客户端只能查询已授权的摘要和便签。">
  </a>
</p>

[任务唤醒流程](./docs/media/readme/zh-CN/cobot-scheduling.drawio.svg) · [架构文档](./docs/architecture.zh-CN.md)

## 功能列表

### 跨工作区任务调度

- **按条件执行。** 在 Bot 私聊里说「先检查后端的报名接口。只有返回字段变了，才去前端更新类型和测试」。Bot 会先读检查结果，再决定是否向你指定并授权的前端工作区派发任务。
- **独立工作树。** 在 DSH 启用工作树服务，将 Git 仓库根目录作为工作区打开。工作树默认从已提交的代码开始，也可从前一项工作的提交继续。选择原目录时，项目会话可以直接改写当前文件。
- **选择性集成。** 同一任务、同一工作区的多份提交，可放进新的工作树一起验证。你可以在聊天里要求「只把排序和筛选一起测试，搜索先保留」。审阅差异后，由你确认是否合回本地原分支。[查看工作树示例](./docs/media/readme/zh-CN/worktree-integration.drawio.svg)

### 调度偏好

在主助手或子 Bot 的私聊中，打开 **会话概览**，点击 **调度树** 旁的齿轮。默认使用 **自动分配**，助手会根据这个 Bot 的偏好为新项目会话选择模型。

- **节省**。在满足任务要求的前提下，优先选择费用较低的模型。
- **智能（默认）**。根据任务和已有结果选择合适的模型。
- **质量**。优先考虑执行效果，可能会选用费用更高的模型。

展开 **可用模型** 可以缩小选择范围，默认全选。要让新会话始终使用同一个模型，切换到 **指定模型**。指定的模型不可用时会提示错误。点击 **恢复默认** 可回到「智能」并重新全选。

助手根据任务选择推理强度。群聊沿用接单 Bot 的设置。聊天模型和已有会话保持不变。

### 子 Bot 和群聊

点 **CoBot 小助手** 旁的 **＋** 创建 Bot 或群聊。每个 Bot 可单独设置职责、模型、推理强度、技能和权限。私聊与群聊分别保存记忆，群成员看不到彼此的私聊记录。

群里直接发消息，模型会按话题选择发言人。要派发项目任务，请只点名一位成员，例如「@小测 在网站工作区检查名单为空时导出按钮的状态，补上测试」。结果留在这个群里。

### 任务中心

主助手顶部的 **任务中心** 汇总各个对话的任务，按 **待我处理、进行中、跟进中** 分类。点来源回到原消息。展开**调度树**，可以按「任务 → 工作区 → 会话」查看分支、依赖和执行结果。

- **任务交接。** 在 DSH 会话右上角点 **… → 任务交接**。模型会把目标、已尝试的方法、结果和下一步整理到小助手的 **待我处理**。点击 **查看任务** 核对摘要，随时可以打开原会话。交接只保存待办，等你委派后才执行。
- **委派任务。** 交接时默认沿用原工作区，也可以换到所选助手已授权的工作区，或让助手自动选择。换工作区只传递任务说明，未提交的文件改动留在原处。指定子 Bot 后，在它的私聊中查看进度和结果。
- **先记下来。** 新建任务时选择 **仅保存**。想先编辑或补充附件，可以点 **去工作区编辑**，在新会话中确认后再发送。
- **接着做。** 在 Bot 私聊里使用 **引用任务** 或 **引用会话** 补充要求。Bot 正在回复时，新消息会排队，也可以撤回。
- **重试汇总。** Bot 私聊里若项目已结束但汇报失败，点 **仅重试汇总** 即可复用已有结果，无需重跑项目。
- **停止工作。** 停止回复只中断当前回答。要结束整项工作，请选择 **取消任务**。已产生的改动会保留。DSH 原生审批仍需在对应项目会话处理。

### 外部系统集成

在 **连接与访问 → 应用连接** 启用飞书或 GitHub。飞书使用 DSH 官方连接器，GitHub 使用本机已登录的 GitHub CLI（`gh`）。

CoBot 可以把飞书里 @ 你的消息与 GitHub Issue、PR 对照，核实进展并提出待办。你确认交办后才开始执行。**后台跟进只读。** 回复飞书、关闭 Issue、发布版本或触发工作流，均需为主助手单独开启写入权限，并逐项确认。

### 主动跟进与定时提醒

在 **会话概览 → 权限与能力 → 自动化** 管理计划，群聊从 **群详情** 进入。

- **原文提醒**适合「周五下午四点提醒我检查报名名单」。单独投递提醒无需调用模型。
- **定时简报**适合「每天上午九点查一下等我评审的 PR，附上链接和测试状态」。主助手和子 Bot 私聊可按执行时的授权查阅资料并汇报。

在 **助手设置 → 任务限额** 调整预算。默认每天可自动唤醒 24 次、自主委派 24 次，分别计数。每个任务下的所有项目会话默认共享 12 轮执行额度。

### 长期记忆与技能

- **个人记忆**跨项目保留偏好，**项目记忆**记录技术决策与验证结果。同一仓库的关联工作树共享项目记忆。
- **记忆库**支持从回执追溯来源、更正内容、恢复摘要和遗忘指定记录。自动整理可在 **记忆设置 → 记忆服务** 关闭。
- **技能学习**可从重复工作中起草流程，例如发布前检查清单。你审核后，才能作为项目技能或个人技能复用，也可指定给子 Bot。[查看草稿示例](./docs/media/readme/zh-CN/skill-suggestion.png)
- **MCP 只读访问**允许其他本机 AI 客户端查询授权范围内的摘要和便签。到 **连接与访问 → MCP 只读访问** 逐项授权并复制配置。配置包含凭证，请勿公开。[接入说明](./docs/architecture.zh-CN.md#本机只读-mcp)

### 聊天头像与桌面宠物

点击桌宠打开迷你聊天窗，点击子 Bot 或群聊的任务气泡回到原对话。共享屏幕时，可在 **助手设置 → 外观与桌宠** 关闭气泡摘要。Windows 和 Linux 的桌宠支持仍在实验阶段，需[配置 PySide6](./README.en.md#chat-avatars-and-desktop-pet)。

### 手机访问

CoBot 支持 **局域网 HTTPS**、[**自建中继**](./relay/README.md) 和 **临时公网（仅 macOS）** 三种连接方式。使用自建中继时，手机与电脑之间的消息采用**端到端加密**，中继服务器看不到消息内容。

<p align="center">
  <a href="./docs/media/readme/zh-CN/mobile-access.svg">
    <img src="./docs/media/readme/zh-CN/mobile-access.svg" width="850" alt="同一可信网络内用局域网 HTTPS 直连，跨网可用自建中继，消息端到端加密。还可通过 Cloudflare 临时连接。手机扫码申请，电脑核对六位码与权限后授权。">
  </a>
</p>

**一键部署自建中继**。在 DSH 本地工作区会话输入 [`/cobot-relay-deploy`](./skills/cobot-relay-deploy/SKILL.md)，按提示提供服务器的 SSH 别名和公网地址。内置技能会检查环境、部署并验证连接。原生 App 只需一台中继服务器，网页版还需一台独立可信的网页服务器。

保持电脑和 DSH Desktop 运行，在 **连接与访问 → 手机访问** 选择连接方式，按提示扫码授权。默认仅可查看 CoBot，用完请在电脑上关闭入口。

首次使用局域网请核对证书指纹。自建中继的网页版请使用可信站点。使用临时公网时，Cloudflare 会处理网页、会话凭据和聊天内容。

[手机端指南](./mobile/README.md) · [连接方式与权限](./docs/mobile-architecture.zh-CN.md) · [安全说明](./SECURITY.md#mobile-access)

### 日志与用量

在 **运行记录** 按助手、任务或会话查看模型用量，从趋势图跳到对应活动，核对委派、外部查询和记忆整理的耗时与失败原因。[查看用量示例](./docs/media/readme/zh-CN/token-usage.png)

### 数据与隐私

桌面版数据默认保存在 `~/.dsh/profiles/desktop/cobot/`，记忆文件和备份未加密。对话、相关记忆和外部查询结果可能发送给所选模型。遗忘只清理插件管理的内容，DSH 原始日志和外部副本需另行管理。[安全与隐私说明](./SECURITY.md)

## 开发贡献

欢迎提交问题、改进记忆与任务调度，或开发新的应用连接器。使用 Node.js 22.18 或更高版本，在仓库根目录运行以下命令。

```sh
npm ci
npm test
```

[开发指引](./docs/development/README.zh-CN.md) · [评测方法](./docs/benchmark.zh-CN.md) · [提交 Issue](https://github.com/PersistentJZH/dsh-cobot/issues)

项目代码采用 [MIT 许可证](./LICENSE)。欢迎按[角色包制作指南](./skills/cobot-avatar-creator/SKILL.md)贡献原创或获准分发的头像和桌宠，可参考[「墨点」](./avatars/inkdot/)。默认角色[「蓝色大肥鱼」](./NOTICE.md)采用 CC BY-NC-SA 4.0，仅限非商业使用。
