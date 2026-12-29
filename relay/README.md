# 自己部署 CoBot 中继

电脑与手机分别向你指定的中继建立出站 WSS 连接。每个中继实例同时服务一台电脑和一部手机。电脑管理授权、对话和任务，使用时需要保持 DSH 运行。**项目不运营官方中继，没有公共节点或自动回退。**

| 你在手机上使用的客户端 | 部署内容 | 手机访问入口 |
| --- | --- | --- |
| [原生 App](../mobile/README.md) | 仅部署纯转发中继 | 使用独立安装的 App 扫码 |
| 网页或主屏幕 PWA | 纯转发中继 + 独立可信网页 | 打开网页服务器的 HTTPS 地址，在页面内扫码 |

## 使用内置技能一键部署

在 DSH 本地工作区会话输入 `/cobot-relay-deploy`，说明用原生 App 还是手机浏览器，提供每台主机的 SSH 别名和公网域名或固定公网 IPv4。使用下文的 Linux 和 Docker Compose 环境，先确认本机能通过 SSH 连接。不要在聊天里发送密码、私钥或部署令牌。

技能使用随插件提供的同版本部署包，检查环境后在中继机的 `~/cobot-relay/relay` 和可选网页机的 `~/cobot-web/phone` 首次安装，验证 HTTPS、WSS 和网页的中继地址。已有部署不会被覆盖。macOS 和 Linux 用户可授权技能把令牌直接导入本机。完成后按[配对步骤](#4-配对授权与撤销)在电脑上批准手机访问。

**原来的同源部署需要迁移。** 新版中继仅提供 `/v1/link` 和 `/healthz`，打开首页返回 404 是预期行为。已有用户请先阅读[从旧版同源部署迁移](#从旧版同源部署迁移)。

## 1. 构建两个独立部署包

在开发电脑的仓库根目录使用 Node.js 22.18 或更高版本构建。桌面插件、App、手机网页和中继应来自同一版源码。

```sh
npm ci
npm run pack:relay
```

- `cobot-relay-0.1.0.tgz` 解压为 `relay/`，含中继程序、Docker 配置、许可和联调脚本。镜像内没有网页或桌面插件。
- `cobot-web-0.1.0.tgz` 解压为 `phone/`，含 PWA 静态资源、网页模板、许可和独立的 Caddy 配置。网页服务器不需要中继令牌。

使用独立的空目录部署。请勿上传本机 DSH 配置、项目、密钥或记忆目录。只用原生 App 时无需上传网页包。使用 PWA 时，应让中继管理员无法修改网页部署、构建、DNS 或发布凭据。**同一服务器上的两个域名仍然共享整机失陷的风险。**

每台服务器需要 Linux、Docker、Docker Compose 和自己控制的域名或固定公网 IPv4。中继另需 OpenSSL。域名的 A 记录应指向对应服务器，若有 AAAA 记录也需确保 IPv6 可达。默认 Compose 需要入站 TCP 80 和 443。电脑无需开放端口，中继的 8787 只供容器内部访问。

以下命令中的 `relay_host` 和 `web_host` 都只填域名或公网 IPv4，省略协议、端口和路径。初始化脚本不接受示例域名和私网 IP。

## 2. 部署纯转发中继

在中继服务器执行。若只用原生 App，第二次回车留空即可。

```sh
tar -xzf cobot-relay-0.1.0.tgz
cd relay
printf '中继域名或公网 IPv4 > '
read -r relay_host
printf '可信网页域名或公网 IPv4，原生 App 专用时留空 > '
read -r web_host
if [ -n "$web_host" ]; then
  sh setup.sh "$relay_host" "$web_host"
else
  sh setup.sh "$relay_host"
fi
sh token.sh status
```

脚本生成权限为 600 的 `.env`，不会覆盖已有配置。文件包含中继地址、证书模式、随机生成的部署令牌和可选的 `COBOT_WEB_ORIGIN`。设置后仅允许这一精确 HTTPS 网页来源，留空时拒绝浏览器连接。桌面与原生客户端仍需完成各自的认证和配对。请勿分享 `.env`、容器环境变量、完整的 Compose 输出或配对文本。

若无法访问 Docker Hub，可在中继 `.env` 追加下面两行，使用 Docker Official Images 在 ECR Public 的镜像。

```dotenv
COBOT_NODE_IMAGE=public.ecr.aws/docker/library/node:24-alpine
COBOT_CADDY_IMAGE=public.ecr.aws/docker/library/caddy:2-alpine
```

### 使用预先构建的纯转发镜像

默认从源码构建。若中继服务器无法访问构建依赖，可在可信构建机的源码根目录生成镜像归档。Linux x86-64 选 `amd64`，Linux ARM64 选 `arm64`。镜像只含 Node.js、中继程序和运行依赖。还需部署包中的 Compose、Caddy 配置与本机生成的私有环境文件。

```sh
arch=amd64
docker build --platform "linux/$arch" -t "cobot-relay:0.1.0-$arch" relay/
docker image save "cobot-relay:0.1.0-$arch" | gzip > "cobot-relay-image-0.1.0-$arch.tgz"
```

把与服务器架构匹配的归档传到中继部署目录的上级目录，在 `relay/` 中导入。首次安装时只追加一次 `COBOT_RELAY_IMAGE`，升级时替换原值。下文中所有的 `up --build` 换成 `up --no-build`，避免本机构建覆盖导入的镜像。Caddy 仍需单独准备。

```sh
arch=amd64
docker image load -i "../cobot-relay-image-0.1.0-$arch.tgz"
printf 'COBOT_RELAY_IMAGE=cobot-relay:0.1.0-%s\n' "$arch" >> .env
docker compose config --quiet
```

### 可选的服务器内部测试

需要 Compose 2.24.4 或更高版本。在空闲实例上执行，切换到内部网络会中断当前配对。

```sh
docker compose -f compose.yaml -f compose.internal.yaml up -d --build --wait
sh test-internal.sh
```

内部配置不发布端口，只在隔离网络使用临时测试 CA。测试会校验公网 Caddy 配置，并使用合成数据验证 HTTPS、静态页面 404、WSS、配对、审批、快照、流式更新、会话收发、手机恢复、电脑断线重连、回执和撤销。测试不检查外部防火墙、公共 CA 签发或手机网络。无需向手机或主机安装测试证书。

### 发布中继

```sh
docker compose config --quiet
docker compose up -d --build --wait
docker compose ps
relay_host=$(sed -n 's/^COBOT_DOMAIN=//p' .env)
curl --fail --show-error "https://$relay_host/healthz"
```

健康检查应返回 `ok`。首次启动 Caddy 需要时间获得证书。域名使用 [Caddy 自动 HTTPS](https://caddyserver.com/docs/automatic-https)，公网 IPv4 使用 [Let’s Encrypt 短期 IP 证书](https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability)，通过 HTTP-01 验证和续期。请在使用期保持 80 可达。不要跳过证书校验。

要验证实际 WSS，可在外部电脑使用同版本中继包，设置仅含 WSS 地址的 `COBOT_RELAY_URL`，运行 `node verify.mjs` 并通过标准输入管道传入单行部署令牌。测试会临时占用实例，请在空闲时执行。

## 3. 在独立可信主机部署 PWA

只用原生 App 时跳过本节。在**网页服务器**使用网页包，参数顺序是本机网页地址在前、中继地址在后。两个地址应与中继配置相互对应。

```sh
tar -xzf cobot-web-0.1.0.tgz
cd phone
printf '可信网页域名或公网 IPv4 > '
read -r web_host
printf '中继域名或公网 IPv4 > '
read -r relay_host
sh setup.sh "$web_host" "$relay_host"
docker compose config --quiet
docker compose up -d --wait
curl --fail --show-error --silent "https://$web_host/" | grep 'name="cobot-relay"'
```

检查输出中的地址是否为预期的 `wss://中继地址/v1/link`。脚本生成 `web/index.html`，将目标写在可信网页中。网页 CSP 也只允许此 WSS 主机。二维码、粘贴文本、查询参数和标签页的恢复信息无法把客户端切换到其他中继。手机从此访问 `https://网页地址/`。

同一对地址更新网页时，在新包解压后重新执行 `sh setup.sh "$web_host" "$relay_host"` 生成首页，再执行 `docker compose up -d --force-recreate --wait`。若需修改绑定地址，请在新目录初始化，更新中继允许的网页来源并重新配对。

**已有个人同主机部署**默认关闭设备信任。仅当网页与中继已使用同一主机名或公网 IP，且你完全信任这台服务器及其发布权限时，才考虑在**网页包**中运行 `COBOT_DEVICE_TRUST=personal sh setup.sh WEB_HOST RELAY_HOST`，将两个参数替换成原有的同一地址并重新发布页面。此选项只开放申请，仍需电脑批准。能修改网页的人可调用手机的签名密钥并读取对话。独立部署请继续保持隔离。

### 已有 HTTPS 基础设施

- **网页**可以使用自己的静态托管。先在可信环境运行网页包的 `setup.sh`，只发布生成的 `phone/web/` 目录，按网页包中的 `Caddyfile` 设置资源白名单、CSP、缓存与相机权限。不要发布整个部署目录。
- **中继**可以在 `relay/` 执行 `docker build -t cobot-relay:local .` 构建单独的纯转发镜像。若单独运行容器，请通过 `--env-file .env` 注入配置，将 8787 仅映射到反向代理所在的内部网络或本机回环地址。不要映射到公网。
- **无需 Docker 的中继**可在 `relay/` 运行 `npm ci --omit=dev --ignore-scripts`，再执行 `node --env-file=.env main.js`。默认监听 `127.0.0.1:8787`，需要 Node.js 22.18 或更高版本。

代理应保留 `/v1/link`、`/healthz`、浏览器的 Origin 和 WebSocket Upgrade，长连接空闲超时建议至少 90 秒。请勿把代理指向 DSH 管理端口。可参考 [Caddy 反向代理文档](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)。

## 从旧版同源部署迁移

原来在同一个公网 IP 或域名上同时提供网页和中继的用户，可保留旧 WSS 地址和证书卷。使用 PWA 时需要另一个可信的 HTTPS 网页来源，可以用独立静态站点。只有一台服务器时也可选择原生 App，直接省略网页。

1. 按第 1 节重新构建。在新网页主机按第 3 节上线，目标填旧中继地址。确认静态网页可打开。只用 App 时跳过这个步骤。
2. 在桌面端关闭自建中继入口，确认无需继续当前连接。保留旧服务器的私有 `.env` 和 Caddy 证书卷。使用同一 Compose 项目名和目录，避免丢失对原证书卷的引用。
3. 在旧 `relay/` 的上级目录解压新的中继包，核对 `compose.yaml` 与 `Caddyfile` 已更新。部署包不含 `.env`。旧部署**不要重跑**中继的 `setup.sh`，也不要把旧的 `web/` 复制到新网页服务器。
4. 在中继的 `.env` 中设置唯一一行 `COBOT_WEB_ORIGIN=https://你的新网页域名或公网IPv4`，末尾不带斜线。只用原生 App 时留空或删除此项。检查文件权限为 600，保留原 `COBOT_DOMAIN`、`COBOT_TLS_MODE` 和令牌。若使用自定义代理，一并移除旧网页的静态路由和缓存。
5. 在旧 `relay/` 执行以下命令，强制重建服务以重新加载 Caddy 配置和来源限制。不要执行 `down -v`。

```sh
docker compose config --quiet
docker compose up -d --build --force-recreate --wait
relay_host=$(sed -n 's/^COBOT_DOMAIN=//p' .env)
curl --fail --show-error "https://$relay_host/healthz"
curl --silent --show-error -o /dev/null -w '%{http_code}\n' "https://$relay_host/"
curl --silent --show-error -o /dev/null -w '%{http_code}\n' "https://$relay_host/app.js"
```

6. 核对结果依次为 `ok`、`404`、`404`。确认旧网页已不再对外提供。若旧服务器可能失陷，请在可信环境重建中继，按下文轮换令牌，在桌面撤销旧设备，并检查已提交的任务。
7. 更新桌面插件和原生 App。电脑仍填原 WSS 地址。iPhone 请在 Safari 打开**新网页地址**，重新添加到主屏幕，从新图标打开后重新配对。旧图标仍指向旧地址，可移除。不同来源不共享原有授权、设备密钥和标签页数据。

## 4. 配对、授权与撤销

1. 在 DSH Desktop 打开一次 CoBot 对话，进入 **CoBot → 连接与访问 → 手机访问 → 连接管理**。已在本机配置中继时，桌面优先选中「自建中继」并显示已绑定的 WSS 地址。
2. 核对已绑定的地址，点「连接并配对」，即确认向该地址发送部署令牌。若使用手动输入，先选择「自建中继」，填写 `wss://中继地址/v1/link` 和中继服务器 `.env` 中的部署令牌，单独勾选同意发送令牌后再连接。
3. 连接成功后，电脑显示一次性二维码，最长有效 90 秒。在手机打开可信的独立网页或原生 App 扫码。也可在网页拍照识别，或通过可信渠道粘贴电脑显示的配对文本。**手机无需部署令牌。**
4. 在手机核对目标中继地址，点「确认并申请连接」。在 60 秒内将手机显示的六位数字输入电脑，核对权限并批准。手机只有在批准后才能访问。

桌面预选当前中继和电脑允许的全部常规权限，包括共享 CoBot、工作区和任务归属、Bot 和群聊、普通 DSH 会话、用量统计，以及向 CoBot 和普通会话发送消息。中继不开放停止回复和取消任务。发送消息可能触发工具调用并产生费用。点「改为仅查看」可关闭写入权限，保留已选的共享范围。只需操作个别项目时，点「调整权限」并勾选「仅限指定工作区」，选择要共享的项目和普通 DSH 会话，避免共享全局 CoBot 上下文。向完全访问模式的会话发送消息和记住设备都需单独勾选。

中继连接默认没有空闲或固定时限。手机锁屏或短暂断网后，只要原授权仍有效且电脑保持连接，手机就会尝试重连。系统不会自动重发结果未知的请求，请先查询回执并核对对话。

**电脑锁屏和断网**。出门前让电脑保持接电、开盖，开启入口后在「手机访问 → 连接管理」确认防休眠已生效。点击防休眠状态，或打开 **连接与访问 → 手机访问 → 电源与休眠**，即可调整防休眠策略。默认接电时在手机访问开启期间阻止空闲睡眠，允许锁屏和熄屏。合盖或手动睡眠仍可能导致断线。

**断网后自动重连**。请同步更新桌面插件、中继和手机网页或 App。桌面已授权设备下方会显示是否支持自动重连。电脑发现已批准的连接意外中断后，最多重试 10 分钟。电脑只向原地址重新注册，手机以原授权重新验证并获取完整快照。证书错误、令牌失效或重试超时后，请在电脑重新连接并配对。

**记住设备**。首次配对时手机可申请记住设备。电脑批准普通记忆后保存身份，最长 30 天。再次连接时在电脑和手机上选择对方，仍需核对六位码并批准访问范围。超过期限、清除设备存储或变更中继地址后需要重新扫码。

**网页自动授权**。macOS 和 Linux 桌面使用[已保存的中继配置](#在电脑上导入)、未另设入口或空闲时限，且中继支持恢复时，支持 Ed25519 WebCrypto 和 IndexedDB 的 PWA 可申请记住设备。在电脑勾选「信任这台手机，30 天内自动授权」并批准后，重开网页可按本次权限重连。DSH 重启后仅在授权有效、配置和授权策略仍匹配时恢复。普通记住的设备不会自动升级。

用完请在手机上点 **我的 → 电脑名称 → 断开连接**，或在电脑 **已授权设备** 中找到该手机，点 **断开连接**。在线断开、关闭入口和撤销都会取消自动授权，普通记忆仍保留。离线退出或只移除手机记录后，也应在电脑上撤销信任。已经提交的操作可能继续执行，请单独检查任务、会话和自动化。

## 5. 部署令牌的导入、核对和轮换

部署令牌用于向中继注册电脑。轮换会中断当前连接，原自动授权无法用于新令牌，普通设备身份仍保留。请保护服务器、容器管理权限和配置信息，不要在命令行参数、网页或日志中传递明文令牌。

### 在电脑上导入

macOS 和 Linux 用户可预配置一个中继。先在 DSH Desktop 启用一次 CoBot，再在本机源码仓库根目录执行。将 SSH 主机、部署路径和 WSS 地址替换为自己的。确认 SSH 主机身份，保持管道完整，令牌仅通过标准输入传入。

```sh
ssh my-relay "sed -n 's/^COBOT_RELAY_TOKEN=//p' /opt/cobot-relay/.env" |
  node scripts/configure-mobile-relay.mjs wss://relay.example.org/v1/link
node scripts/configure-mobile-relay.mjs --status
```

首次导入不会覆盖已有配置。地址和**明文令牌**保存在 `${DSH_HOME:-$HOME/.dsh}/profiles/desktop/cobot/mobile-relay.json`，文件权限为 600。共享电脑或不希望保存令牌时可使用手动输入。桌面只显示绑定地址，手动开启入口时仍需核对并确认。

### 核对与轮换

1. 在中继服务器的 `relay/` 执行 `sh token.sh status`，与电脑上 `--status` 显示的 12 位令牌 ID 对照。ID 仅核对磁盘配置，不代表运行中的服务已加载新配置。
2. 在桌面关闭中继入口。在服务器端执行 `sh token.sh rotate`，脚本检查文件权限和 Compose 配置，原子更新令牌并重建中继容器。若重启失败，磁盘上已保存新令牌，先停止旧服务，执行 `docker compose up -d --no-deps --force-recreate --wait relay` 并确认成功。独立运行 Node.js 或自管容器时改用 `sh token.sh rotate --config-only`，随后用新配置重启服务，旧令牌才会失效。
3. 使用本机预配置时，在电脑上运行下列命令。更新仅允许原绑定地址。使用手动输入时，改在桌面表单填入新令牌。

```sh
ssh my-relay "sed -n 's/^COBOT_RELAY_TOKEN=//p' /opt/cobot-relay/.env" |
  node scripts/configure-mobile-relay.mjs --rotate wss://relay.example.org/v1/link
```

4. 再次核对两端令牌 ID，然后重新连接。网页主机不参与轮换。更换中继地址或取消预配置时，先关闭入口，在电脑执行 `node scripts/configure-mobile-relay.mjs --remove wss://relay.example.org/v1/link`，需要时再重新导入。

## 运行与维护

| 现象或操作 | 处理方法 |
| --- | --- |
| 健康检查失败 | 核对 DNS、端口和防火墙，检查 `docker compose ps` 与 Caddy 日志。不要跳过证书校验 |
| 健康检查正常但电脑无法连接 | 核对 WSS 地址、令牌 ID、代理的 Upgrade 支持。一个实例只接受一台电脑，请先关闭已有连接 |
| 网页可打开但手机无法加入 | 核对网页显示的目标中继、网页 CSP、服务器 `COBOT_WEB_ORIGIN` 和实际网页来源。更改来源配置后需要重建中继容器。若旧授权仍占用入口，请在桌面撤销授权并重新配对 |
| 手机主屏幕图标出现 404 | 检查是否仍指向旧中继首页，请从独立网页地址重新添加 |
| 停用 | 关闭桌面入口，在相关部署目录执行 `docker compose down`。如需保留证书，不要加 `-v` |

## 数据边界

两端使用 [TweetNaCl.js](https://github.com/dchest/tweetnacl-js) 的认证加密保护业务帧。首次配对的邀请和桌面临时公钥通过可信扫码等方式传递。中继可见连接地址、房间号、时间、流量大小和设备角色，也可以延迟或中断通信。中继不存储聊天记录，手机暂时离线时不缓存业务消息。

普通网页连接在标签页 `sessionStorage` 暂存恢复信息和待核对的请求 ID。自动授权通过 IndexedDB 中不可导出的设备密钥签名，不保存会话令牌。网页不持久化聊天正文、草稿或配对码。原生 App 在内存中保留恢复信息。网页服务器仍能决定手机运行的程序，请独立保护其部署和发布权限。协议尚未经过独立安全审计。

重连时手机可只读显示上次的会话列表。普通网页连接和原生 App 只在本次连接的内存中保留列表。启用自动授权的中继网页会在本地加密保存列表，最长 24 小时，授权到期时提前失效。手机离线时无法及时得知电脑撤销了授权，同源页面仍能调用密钥读取会话名和工作区名。手动退出或在手机上移除已记住的电脑可清空列表缓存。
