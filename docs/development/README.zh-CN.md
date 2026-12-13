# 开发与发布规范

[返回项目首页](../../README.zh-CN.md) · [English](./README.md)

## 本地开发与验证

使用 **Node.js 22.18 或更高版本**。在仓库根目录运行以下命令，安装锁定版本的依赖、构建插件并运行测试。本文的终端命令适用于 Bash 和 Zsh。

```sh
npm ci
npm test
```

根据改动范围，可进一步运行以下检查。

- `npm run verify:models` 检查仅使用关键词检索、安装单个向量模型及同时安装中英文模型时的行为。
- `npm run verify:dsh -- --worktrees` 使用临时 DeepSeek Harness 配置、Git 和 Make 检查项目约定的适用范围。例如，同一条 `make integration` 约定在包含该目标的工作树生效，在缺少该目标的工作树中标记为待复核。

### 验证 DSH 0.2 和 0.3

宿主检查默认使用 macOS 版 DeepSeek Harness 桌面应用。使用独立安装的 DSH 时，将 `DSH_CLI` 设为其可执行文件路径，`DSH_INSTALL_DIR` 设为宿主包的根目录。以下命令使用 Node.js 24.22.3，在临时目录中分别安装两个版本的宿主，并用同一个插件安装包进行验证。功能测试使用预设对话和本地中英文向量模型。

```sh
(
  set -e
  hosts=$(mktemp -d)
  trap 'rm -rf "$hosts"' EXIT
  bundle="$hosts/$(npm pack --silent --pack-destination "$hosts")"
  for version in 0.2.2-rc.5 0.3.0-rc.1; do
    prefix="$hosts/$version"
    npm install --global --prefix "$prefix" pnpm@11.28.5 "@deepseek-ai/dsh@$version"
    export DSH_CLI="$prefix/bin/dsh"
    export DSH_INSTALL_DIR="$prefix/lib/node_modules/@deepseek-ai/dsh"
    export DSH_EXPECT_VERSION="$version"
    npm run verify:install -- "$bundle"
    npm run verify:features
  done
  npm run verify:host-upgrade -- "$hosts/0.2.2-rc.5/lib/node_modules/@deepseek-ai/dsh" "$bundle"
)
```

最后一项检查会在 DSH 0.2 上安装插件、保存并更正一条记忆，然后用 0.3 打开同一份配置。检查内容包括会话续接、修订历史、原文引证和项目隔离，最后还会在空库中恢复 0.2 创建的快照。

如需验证浏览器里的引文跳转，将 `CHROME_BIN` 设为 Chrome 的可执行文件路径，并在循环内加入 `DSH_MEMORY_VERIFY_CHAT_SOURCE=1 npm run verify:web -- "$bundle"`。每次推送和提交 PR 时，CI 都会对固定版本运行上述检查，并在最低支持版本 `0.2.2-rc.3` 和 npm `latest` 上验证安装。定时和手动触发的任务还会检查 `next` 和 `alpha`。

## 从源码安装

完成 `npm ci` 后，完全退出 DeepSeek Harness 桌面应用。在仓库根目录打包当前源码，并将生成的安装包安装到桌面配置。

```sh
bundle=$(npm pack --silent)
dsh plugin --profile desktop add --offline "$PWD/$bundle"
```

重新打开应用，在项目对话中运行 `/project-memory status` 检查插件状态。

## 发布主插件

合入 `main` 的 PR 使用 Conventional Commits 标题，如 `feat: 添加快照记录`、`fix(backup): 修正快照恢复计数` 或 `docs: 补充快照设置说明`。作用域可选。CI 检查 PR 标题，分支上的中间提交可自由命名。Squash 合并时保留 PR 标题作为提交标题，供 Release Please 识别可发布的改动。

1. Release Please 将可发布的改动汇总为发布 PR。核对建议版本号和更新日志，若 GitHub 提示则批准运行 CI，准备发布时合并该 PR。
2. **Release Memory Bond** 工作流创建版本标签和 GitHub Release，从对应提交构建并测试安装包。工作流验证插件能在全新的 DeepSeek Harness 配置中安装，也能读取当前 npm 稳定版保存的记忆并恢复其快照。
3. 工作流将通过验证的同一份安装包发布到 npm，并比对 npm 返回的完整性校验值。可选向量模型包独立维护版本。

主插件把英文和中文模型包声明为可选依赖，正常安装时会一并获取。模型包独立维护版本，只有固定下来的上游模型、量化方式或 ONNX runtime 变化时才需要重发。

按依赖顺序发布（`runtime → en → zh`）：

**首次：** 每个 workspace 手动发布一次（新包需要先有 token 和 2FA，之后才能配置 npm Trusted Publishing）：

```sh
npm publish --workspace ./native/embeddings/runtime --access public --ignore-scripts
npm publish --workspace ./native/embeddings/en --access public --ignore-scripts
npm publish --workspace ./native/embeddings/zh --access public --ignore-scripts
```

**之后：** 运行 **Actions → Publish Memory Bond models**，选择 target 和 `dry_run`；也可以在本地运行同一个脚本：`npm run publish:models -- --target all --dry-run`。脚本会校验 tarball 内容、跳过 npm 上已有的版本、按顺序发布，并在第一次失败时停止。在 GitHub Actions 之外只允许 `--dry-run`，本地不能真实上传。请为三个包分别配置 npm Trusted Publishing，绑定这个 workflow，避免保存长期 token。

请让 `optionalDependencies` 中的版本与已发布的包保持一致。主插件发布前，**Release Memory Bond** 工作流会运行 `scripts/verify-published-models.mjs` 检查打包清单中声明的模型版本及其 ONNX runtime；npm 上不存在就直接失败。发布 job 还会对下载到的 tarball 再检查一次，补发旧产物也无法绕过。先发模型，再发主包，否则用户安装后会静默退回关键词搜索。使用 `--omit=optional` 安装仍会跳过模型，关键词搜索和插件的其余功能不受影响。

验证或发布失败时，在 **Actions → Release Memory Bond** 打开原运行，选择 **Re-run failed jobs**。如果修复了发布工作流，且原运行已有通过验证的安装包，合并修复后在 `main` 上选择 **Run workflow**，将原运行上传步骤给出的产物 ID 填入 `retry_artifact_id`，即可补发同一份安装包。
