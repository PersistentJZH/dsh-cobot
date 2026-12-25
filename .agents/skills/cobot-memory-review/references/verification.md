# 仓库验证命令

在仓库根目录核对当前版本、未提交改动和相关未跟踪源码。以下路径均相对仓库根目录。使用包含当前改动的临时副本构建和复现，新增的实验用例只放在副本中，不导入日常记忆、会话或配置。

## 默认离线

按 `docs/development/README.zh-CN.md` 检查依赖。`npm test` 会清理并重建 `dist/`。构建成功后按审查范围选择宿主、安装或界面验证。

```sh
npm test
npm run verify:dsh
npm run verify:cobot
npm run verify:cobot -- --ptc
npm run verify:install
npm run verify:web
npm run verify:desktop
```

宿主验证使用隔离配置和脚本模型。可核对注入、工具行为、项目隔离和遗忘等机制，无法据此判断真实模型是否答得更好。未授权实测时不要读取凭据或运行 `scripts/run-prefeval.py`，在报告中标明证据边界。

## 本次明确授权后才可使用真实模型

由主 Agent 统一安排实测，避免并行重复消费。先核对 `docs/benchmark.zh-CN.md`、题集与预算。仅使用合成对话。让运行器处理临时授权副本，不自行读取或打印凭据。`env -u DEEPSEEK_API_KEY` 仅对当前命令取消 API key 的优先级。登录失败时继续离线检查，不切换付费凭据。

同项目题集对每题分别运行开启与关闭插件两组，每组可能发出多次请求。下例用一题检查流程，按验证目标和预算调整题数，运行与评分使用相同的数量。

```sh
n=1
out=$(mktemp -d) &&
env -u DEEPSEEK_API_KEY python3 scripts/run-prefeval.py docs/benchmarks/cobot-memory "$out" --jobs 1 --limit "$n" &&
python3 scripts/score-prefeval.py docs/benchmarks/cobot-memory "$out" "$out/score.json" --limit "$n"
```

核对 `paired.offOnly` 和对应题目的两组记录，优先分析开启后答错的样本。结合 `writes`、`firstRequestBody`、`bodyDelivered` 与答案，区分保存、正文送达和正确使用。统计延迟、工具调用、输入输出 Token、缓存命中及失败重试。单题结果不能证明长期收益。

若需验证跨项目个人记忆，按评测文档在另一结果目录运行 `project-memory` 题集。该题集只跑开启组，`scripts/score-project-memory.py` 需完整五题。分别报告答对数 `answersCorrect` 和同时通过来源、采纳、注入等检查的数量 `passed`。
