---
name: cobot-relay-deploy
description: 一键部署 CoBot 手机访问的自建中继，在用户指定的 Linux 服务器上安装并验证 WSS 服务，可选独立的手机网页和桌面端令牌导入。适用于自建中继部署或验收，普通扫码配对无需使用。
---

# CoBot 自建中继部署

在本地工作区执行，使用随技能提供的同版本部署包。若用户只要求说明或检查，只做相应的说明或检查。部署不包含购买主机、修改 DNS 或防火墙、替换现有服务或批准手机访问。

## 确认部署目标

从用户已给的信息中确定客户端和目标，只补问缺少的项。

- 原生 App 只需中继服务器的 SSH 别名或 user@host，以及该服务器的公网域名或固定公网 IPv4。
- 手机浏览器或主屏幕 PWA 还需一台独立可信网页服务器的 SSH 目标和公网地址。确认是两台独立主机，不能只换同一台机器的别名。网页主机不能拿到部署令牌。
- 本地需要 Node.js 22.18+、OpenSSH 和已核验主机身份的非交互 SSH 访问。远端需要 Linux、Docker Compose v2（支持 --wait）、tar，中继还需要 OpenSSL。地址只填主机名或公网 IPv4，DNS 应指向对应主机，TCP 80 和 443 应可达且未占用。不要要求用户在聊天中粘贴密码、私钥或令牌。

## 执行

将 `$SKILL_DIR` 替换为此技能所在的绝对目录。使用实际地址，按参数数组传值。下例为网页方式，原生 App 省略最后两个参数。

```sh
node "$SKILL_DIR/scripts/deploy.mjs" --check "$RELAY_SSH" "$RELAY_HOST" "$WEB_SSH" "$WEB_HOST"
node "$SKILL_DIR/scripts/deploy.mjs" --deploy "$RELAY_SSH" "$RELAY_HOST" "$WEB_SSH" "$WEB_HOST"
```

- 先检查目标。仅在用户授权在这些主机上发布服务时执行 `--deploy`。已明确指定目标并要求部署时无需重复询问。该命令在中继机的 `~/cobot-relay/relay` 和可选网页机的 `~/cobot-web/phone` 完成首次部署，使用 Caddy 提供 HTTPS。仅传对应的部署包。
- 如果使用源码且缺少技能的 `dist/`，在同版本 dsh-cobot 完整源码根目录安装缺失的构建依赖并执行 `npm run build`。插件内置版本已包含部署包。
- 遇到已有目录、服务冲突或部分失败时停在失败步骤，保留已有配置和证书卷。只需重验时，把 `--deploy` 换成 `--verify`。核查容器可用 `docker compose ps`，不要打印 .env、完整 compose 配置或跳过 TLS 校验。已有部署迁移参阅插件或仓库根目录的 `relay/README.md`。

## 交付

报告实际通过的 HTTPS 健康检查、WSS 握手和可选网页绑定检查，提供桌面地址 `wss://中继地址/v1/link` 和可选手机网址。未完成配对时明确标明。不要把中继首页的 404 当作故障。

用户授权将部署令牌保存在本机 DSH Desktop 时，在已启用 CoBot 的 macOS 或 Linux 电脑执行以下命令。令牌经 SSH 和标准输入导入私有文件，不会覆盖旧配置。

```sh
node "$SKILL_DIR/scripts/deploy.mjs" --import "$RELAY_SSH" "$RELAY_HOST"
```

不要在聊天、日志或命令参数中显示部署令牌。未导入时让用户在本机桌面自行填写中继服务器私有 .env 中的部署令牌。手机无需此令牌。引导用户打开 **连接与访问 → 手机访问 → 连接管理 → 自建中继**，核对地址后连接，手机扫码申请，由本人在电脑核对六位码与授权范围。
