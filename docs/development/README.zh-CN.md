# DSH CoBot 开发指引

[项目首页](../../README.md) · [English](./README.md)

## 构建与测试

使用 Node.js 22.18 或更高版本，在仓库根目录运行以下命令。

```sh
npm ci
npm test
```

`npm test` 会重建 `dist/` 并运行本地测试。浏览器组件在 `client/`，中英文文案在 `locale/`。构建时会把它们打包成一份 DSH 客户端脚本。

- `src/files.ts` 负责 Markdown 文件、快照恢复与遗忘。 `src/state.ts` 保存本机设置和运行进度。
- `src/pipeline.ts` 处理会话并更新总摘要。`src/jobs.ts` 管理重试，`src/material.ts` 按服务商准备材料并限制输入大小。
- `src/memory-tools.ts` 和 `src/conversation-search.ts` 在读取时核对访问范围。搜索返回 `nextOffset` 时，即使当前页为空也可继续翻页。
- `src/cobot*.ts` 对接宿主的调度服务和项目会话。 `src/ui.ts` 校验设置与聊天请求的访问权限。
- `client/index.js` 注册侧栏的「CoBot」和独立的「CoBot 小助手」入口。`client/library.js` 渲染记忆目录、文件详情和会话预览，回执也会打开对应的文件详情。`client/settings.js` 渲染统一的设置页。`client/chat.js` 渲染小助手对话。

## 用 DSH 验证

CoBot 支持 DSH `^0.3.0-rc.4` 和 [package.json](../../package.json) 中 `engines.dsh` 列出的 0.4 预发布版本。CI 用 `0.3.0-rc.4`、`0.4.0-rc.2` 和 npm 的 `latest` 验证插件安装、会话、连接器和 Git worktree。[DSH 0.4.0-rc.2 独立 CLI](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/apps/cli/package.json) 要求 Node.js `^24.22.3 || >=26.13.1`。DSH 桌面版自带运行时。

以下检查使用临时配置和本地脚本模型，验证宿主集成与权限边界。判断模型实际效果需要另做[评测](../benchmark.zh-CN.md)。

```sh
npm run build
npm run verify:dsh
npm run verify:dsh -- --skills
npm run verify:cobot
npm run verify:cobot -- --ptc
npm run verify:cobot -- --connectors
npm run verify:cobot -- --followup
npm run verify:cobot -- --context
npm run verify:cobot -- --compression
npm run verify:cobot -- --worktrees
npm run verify:install
npm run verify:web
npm run verify:desktop
```

- 无界面测试覆盖记忆注入、项目隔离、本轮不记与遗忘。安装测试还会安装和卸载打包后的插件。
- `--followup` 在临时工作区对比长会话例行检查的完整输入、精简输入与按需回读。检查工具声明稳定性、续步压缩、前台恢复、撤权和事件回放。输出按字符估算的输入量。
- `--skills` 验证草稿审核、原生加载、项目隔离、手动调用和关闭开关，并输出[技能输入开销](../benchmark.zh-CN.md#技能输入开销)。
- 默认的 CoBot 检查覆盖委托、Goal、调度和工作区撤权。加上 `--ptc` 会让宿主启用 PTC，检查 CoBot 仍可直接调用原生任务工具，且无法使用 `run_code`。
- `--worktrees` 验证为指定项目会话开启 DSH 团队任务板并写入任务，拦截重复建分支的命令。在临时 Git 仓库中验证并行写入、原目录保护、回执、依赖派单、续改、按需集成、过期结果拦截、确认合并、快照、清理和撤权。检查包括测试不适用时的审阅，以及明确要求测试时的合并限制。Web 测试覆盖从原聊天要求联合验证、检查失败时禁止合并、单项审阅和确认合并。
- `--connectors` 使用模拟的飞书和 GitHub 命令行，验证开启两个连接器后仍共用一个 DSH 心跳，检查只读查询和通知去重，并确认撤权后隐藏相关发现、保留手动添加的关注。还会验证关闭 Issue 的请求只有在对话中确认后才会执行，重复确认也只执行一次。 另有一轮让模型不调用任何工具，验证自动发现、精确读取已确认的工作流运行、结果通知及写入去重。
- Web 和 macOS 桌面测试在临时配置中验证记忆目录、会话预览、编辑与恢复、搜索与来源跳转、候选丢弃和遗忘，也覆盖项目范围、工作区授权、高级设置、运行中插话和心跳静默投递。默认使用本机安装的 macOS 应用。使用独立 CLI 验证时，将 `DSH_CLI` 和 `DSH_INSTALL_DIR` 分别设为可执行文件和 DSH 包目录。Web 测试可用 `CHROME_BIN` 指定 Chrome。
- 普通会话和 CoBot 的回执测试覆盖自动注入保持安静、搜索与正文读取去重、明确保存与更正、跳转来源，以及遗忘后隐藏相应记录。
- 安装、Web 或桌面测试命令后可加 `-- /path/to/plugin.tgz` 复用已有安装包。将 `DSH_COBOT_UI_SCREENSHOTS` 设为截图目录，使用 `DSH_COBOT_SETTINGS_DEMO=zh` 验证中文界面。

## 打包

运行 `npm pack` 会重新构建插件并生成安装包。先用临时配置验证，再安装到日常使用的配置中。测试样本中不要放入真实的个人记忆目录或会话日志。发布工作流会在发布前验证安装包。
