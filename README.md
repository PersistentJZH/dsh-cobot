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

DSH CoBot 是一款为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）打造的**开源长期记忆与个人助手插件**。

DSH CoBot 致力于降低项目开发中的协调成本。**即使一项需求涉及多个项目，你也只需说明一次目标和验收标准。** CoBot 会结合项目记忆和现有代码，拆分并分析任务依赖关系，让独立任务并行推进，并根据前置任务的实际结果安排下一步。你无需在多个会话间反复交代背景、转发结果、追问进度。

相比一些以调度智能体为核心的多智能体编排框架，CoBot 更轻量。它[**以 DSH 原生项目会话为调度单位**](#cobot-如何调度-dsh-原生能力)，由大模型拆分任务、梳理依赖，按需调度 DSH 的原生能力。CoBot 可以跨工作区分派任务，用 Git 工作树隔离并行改动，也可以在单个会话内启用智能体团队。

**你可以把精力留给关键决策和代码审阅。** 任务受阻时，小助手会主动提醒你。完成后，它会在原对话汇总各项目的改动、测试结果和遗留问题。你随时可以打开任一项目会话，查看执行过程或直接接手。

CoBot 的记忆系统借鉴了 [Claude Code 的自动记忆设计](https://code.claude.com/docs/en/memory#auto-memory)，用本地 Markdown 分层保存记忆。在此基础上，CoBot 新增了**自动整理、摘要长度控制和来源追溯**三项能力。新会话按需读取细节，力求以尽可能低的 Token 开销提供精准、可追溯的长期记忆。

经授权，小助手还能**主动跟进外部系统（如飞书、GitHub 等）**，核实重要变化，初步拟定方案，提出建议并向你汇报。离开电脑后，你也可以通过[手机端远程控制](#手机访问)查看进度、交办任务或续接 DSH 会话。

<!-- B 站项目演示视频发布后，在此添加封面和播放链接。 -->

## 功能概览

| 功能 | 特色与优势 |
| --- | --- |
| [DSH 原生调度](#cobot-如何调度-dsh-原生能力) | 按依赖调度项目会话，支持[跨工作区并行开发](#跨工作区任务调度)、Git 工作树隔离和会话内智能体团队协作。 |
| [主动汇报](#cobot-如何调度-dsh-原生能力) | 任务受阻时主动提醒你，完成后在原对话汇总改动、测试结果和遗留问题。 |
| [统一任务中心](#任务中心) | 集中查看各助手和群聊中等你处理的任务，点击来源即可回到原消息。 |
| [跨会话记忆](#新会话如何接上上次的工作) | 新会话自动带入个人偏好和项目约定，按需回查原始记录，节省 Token。 |
| [技能学习](#长期记忆与技能) | 将重复操作整理成技能草稿，经你审核后可跨项目复用。 |
| [自定义子 Bot](#子-bot-和群聊) | 按职责为每个子 Bot 配置模型、技能和权限，私聊记忆彼此独立。 |
| [群聊协作](#子-bot-和群聊) | 模型根据话题选择发言人。你也可以点名一位成员交办任务，在群里接收结果。 |
| [外部系统跟进](#外部系统集成) | 对照飞书消息与 GitHub Issue、PR 核实进展，提炼待办并给出处理建议。 |
| [定时提醒与简报](#主动跟进与定时提醒) | 简单提醒无需调用模型。定时简报可查阅授权资料，附上信息来源。 |
| [手机远程控制](#手机访问) | 离开电脑后，仍可在授权范围内查看进度、交办任务或续接 DSH 会话。 |
| [桌面宠物](#聊天头像与桌面宠物) | 点击桌宠随时打开迷你聊天窗，点击任务气泡直达对应的子 Bot 私聊或群聊。 |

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

### CoBot 如何调度 DSH 原生能力

<p align="center">
  <a href="./docs/media/readme/zh-CN/native-scheduling.svg">
    <img src="./docs/media/readme/zh-CN/native-scheduling.svg" width="850" alt="导出报名名单示例。CoBot 为前后端 DSH 会话分别选择模型和推理强度。后端用多轮目标开发接口，前端由智能体团队分工，两边在各自的 Git 工作树中并行开发。CoBot 根据回执追加下载验证，回到原对话汇报，并按约定在次日提醒验收。">
  </a>
</p>

**CoBot 以 DSH 原生项目会话为调度单位。** 大模型拆分任务、分析依赖，CoBot 在委派前核对权限、工作目录和剩余轮数。每个会话都沿用 DSH 的工具、沙箱和审批机制，你可以随时查看进度或接手。

**每个会话都有独立的执行回执。** CoBot 对照验收标准检查结果，按需续接原会话或追加任务。即使汇总失败，你也能分别查看各会话的改动和测试结果。

CoBot 用 SQLite 保存任务进度，重启后会核对原会话，避免重复派发。项目会话结束时会触发检查，插件也会每 10 秒核对一次状态。主助手默认每小时例行检查一次，没有待跟进事项且未开启应用自动检查时，不调用模型。

### 新会话如何接上上次的工作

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

### 子 Bot 和群聊

点 **CoBot 小助手** 旁的 **＋** 创建 Bot 或群聊。每个 Bot 可单独设置职责、模型、推理强度、技能和权限。私聊与群聊分别保存记忆，群成员看不到彼此的私聊记录。

群里直接发消息，模型会按话题选择发言人。要派发项目任务，请只点名一位成员，例如「@小测 在网站工作区检查名单为空时导出按钮的状态，补上测试」。结果留在这个群里。

### 任务中心

主助手顶部的 **任务中心** 汇总各个对话的任务，按 **待我处理、进行中、跟进中** 分类。点来源回到原消息。展开**调度树**，可以按「任务 → 工作区 → 会话」查看分支、依赖和执行结果。

- **先记下来。** 新建任务时选择 **仅保存**。之后可交给小助手，或点 **去工作区**，编辑好任务说明再发送。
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

保持电脑和 DSH Desktop 运行，打开 **连接与访问 → 手机访问**，选择局域网 HTTPS、[自建中继](./relay/README.md)或临时公网试用（macOS）。按图示逐步开启入口，在手机上扫码申请，再在电脑上核对六位码和共享范围，批准连接。

默认选择 **仅查看 CoBot**。要给主助手发消息，选 **与 CoBot 对话**。选择 **Bot 与群聊协作** 会同时共享工作区和任务归属，可查看子 Bot 的任务、跳回会话、发消息、新建 Bot 或群聊。要限定工作区、续接 DSH 会话或共享用量，选 **自定义权限**。向完全访问模式的会话发送消息始终需要单独授权。

配对后，在 **已授权设备** 中点击手机旁的盾牌，查看本次共享的内容和允许的操作。

三种方式都不会因空闲或达到固定时长而自动断开。可随时在手机上点 **我的 → 电脑名称 → 断开连接**，或在电脑上找到该手机，点 **断开连接**。断开手机会结束本次自建中继连接。局域网和临时公网仍会开放，用完请在电脑上点 **关闭入口**。

局域网首次连接请核对证书来源和指纹。临时公网使用 Cloudflare，第三方会处理网页、凭据和聊天内容。[手机端指南](./mobile/README.md) · [连接方式与权限](./docs/mobile-architecture.zh-CN.md) · [安全说明](./SECURITY.md#mobile-access)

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
