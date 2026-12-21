# Memory Bond 手机远程控制技术方案

**状态**　V1 已在 `8a1e722` 基线上实现，完成本地验证。手机真机和真实公网联调仍待验收。下文调研于 2026-12-21 完成，原始代码引用固定在 Memory Bond 2.0.1 开发分支（`3dacdef4`）。使用步骤见[手机访问](../README.md#手机访问)。

[前期调研](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/docs/mobile-control-research.zh-CN.md)比较了复用现有 DSH 网页和自建入口的权限差异。本方案选择自建，只向手机开放 Bond 的有限操作。

## 1. 决策摘要

**一份手机网页，两个独立入口，一个 Bond 实例。** 插件随包提供手机网页和受限 API。局域网使用手机信任的 HTTPS 证书，临时公网由插件启动 Cloudflare Quick Tunnel。手机浏览器负责显示和提交操作，当前电脑上的 DSH 运行模型、工具和项目任务。电脑休眠或 DSH 退出后无法继续远控。

| 决策 | 首版做法 |
| --- | --- |
| 用户流程 | 在电脑上选择入口，扫码，在电脑核对本次设备并授权。默认只读，显式开启控制后可续聊、停止当前回复或取消任务 |
| 默认状态 | 安装、升级、DSH 重启后两个入口都关闭。仅允许手动开启公网，不自动从局域网切到公网 |
| 对外范围 | 只开放手机静态资源和 `/mobile/v1/` 中列出的操作。DSH Web、管理接口、通用 RPC 和调试端口保持原有边界 |
| 临时公网 | 适合本人临时试用。每次开启告知第三方可见范围和到期时间。停止、过期、重建后旧授权失效 |
| 运行依赖 | 局域网需要手机信任的证书。公网需要电脑安装 `cloudflared`。无需自建中继、注册 Cloudflare 账号或购买域名 |
| 暂缓 | 命名隧道、frp、自建中继、独立服务器部署、原生 App、长期免扫、推送、文件上传和远程审批 |

**公网开启提示建议直接展示给用户。**

> 开启后，互联网上知道地址的人都能打开配对页。只有你在电脑上确认的设备才能查看 Bond。Cloudflare 会处理网页、会话凭据和聊天内容。请勿用于要求第三方不可见的工作区。公网将在 {本次开放时长} 后关闭，你可以随时提前关闭。

控制权限单独确认，显示当前已授权的工作区数量和已连接应用。提醒用户，手机消息可触发模型计费、记忆更新、工具调用和项目委派。关闭入口后，已经交给 DSH 的任务仍可能继续。

## 2. GitHub 同类方案调研

选取 6 个主仓有 Quick Tunnel 启动代码的项目，按 GitHub 页面当日约数排列。逐项核对了实现和文档，链接固定到调研时的提交。星数用于筛选样本，不代表安全性。没有运行这些项目或建立真实隧道。

| 项目 | 调研到的实现 | 对 Bond 的取舍 |
| --- | --- | --- |
| [Paseo](https://github.com/getpaseo/paseo) · 28.5k ★ | [通用 HTTP 隧道插件](https://github.com/getpaseo/paseo/blob/b9b114aef8b21682735a2fba78aa8e2e283d1109/plugins/cloudflared-tunnel/server/cloudflared.ts#L97-L161)按行处理两路子进程输出，标记临时地址，响应取消信号 | 借鉴隧道生命周期。这里只考察它的分享插件，未将它当作默认手机控制链路 |
| [dsh-desktop](https://github.com/dataelement/dsh-desktop) · 20.9k ★ | [独立配对服务](https://github.com/dataelement/dsh-desktop/blob/8f5c53ca1c08bd3d4050b6700115b132663fd8d3/README.md#L69-L76)隔离 Harness。[就绪判断](https://github.com/dataelement/dsh-desktop/blob/8f5c53ca1c08bd3d4050b6700115b132663fd8d3/src/main/mobile/cloudflared-tunnel.ts#L55-L71)要求已取得地址且边缘连接已注册 | 采用专用服务，保留主机隔离。首版不自动切换到其他公网供应商 |
| [cc-haha](https://github.com/NanmiCoder/cc-haha) · 15.9k ★ | [桌面端启动逻辑](https://github.com/NanmiCoder/cc-haha/blob/8666b854d13c96765fa4eac7458fe2555644325a/desktop/electron/services/cloudflareTunnel.ts#L378-L448)将隧道指向回环端口，分开处理注册、地址和启动错误 | 将“启动中”“可扫码”“连接丢失”分开，诊断信息只保留阶段和原因码 |
| [OpenChamber](https://github.com/openchamber/openchamber) · 13.9k ★ | [临时配置与超时清理](https://github.com/openchamber/openchamber/blob/bb5c782e42f42449daf458f0217c661e4083684f/packages/web/server/lib/cloudflare-tunnel.ts#L352-L435)，[切换时作废旧授权](https://github.com/openchamber/openchamber/blob/bb5c782e42f42449daf458f0217c661e4083684f/packages/web/server/lib/tunnels/routes.ts#L626-L653)，[停止时撤销会话](https://github.com/openchamber/openchamber/blob/bb5c782e42f42449daf458f0217c661e4083684f/packages/web/server/lib/tunnels/routes.ts#L698-L716) | 每次启动分配新入口实例，凭据随该实例撤销。避免在查询串中携带邀请 |
| [VibeTunnel](https://github.com/amantus-ai/vibetunnel) · 4.7k ★ | [Cloudflare 服务](https://github.com/amantus-ai/vibetunnel/blob/f78324f5a6f5617711581cf5b119651094b2d9bc/web/src/server/services/cloudflare-service.ts#L9-L74)封装二进制检查、启动参数和 URL 解析 | 供应商逻辑集中在适配器中。Bond 只允许它发布运行时指定的手机端口 |
| [dsh-pocket](https://github.com/shaobeichen/dsh-pocket) · 3.4k ★ | [排除 API 域名并检查本机就绪状态](https://github.com/shaobeichen/dsh-pocket/blob/28b910e1e7a392a5412eb937481d4f1a7a47bfa8/lib/tunnel.mjs#L18-L41)，[持续检查健康度](https://github.com/shaobeichen/dsh-pocket/blob/28b910e1e7a392a5412eb937481d4f1a7a47bfa8/lib/service.mjs#L329-L353) | 进程存活不能证明隧道可用。首版在失效时收回授权，由主人手动重开，避免无人值守反复公开 |

### Cloudflare 给首版带来的约束

- [Quick Tunnel 官方说明](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)将其定位于开发和测试。每次创建取得随机 `*.trycloudflare.com` 地址，无可用性承诺，最多 200 个在途请求，不支持 SSE。公网入口标注“临时试用”，页面用可取消的 HTTP 长轮询。不要把 200 当作每秒请求数。
- [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/)由电脑主动建立出站连接。[浏览器到边缘和边缘到源站](https://developers.cloudflare.com/ssl/concepts/)是不同连接。Cloudflare 处在信任边界内，可以处理内容和下发的前端代码。**这条路径没有手机到 Bond 的端到端加密保证**。要求连代理也不可见时关闭此模式，使用可信局域网，或另行设计有可信客户端的加密中继。
- 随机网址只解决寻址。即便某个版本支持额外的邮箱访问限制，也要独立完成 Bond 配对、授权和撤销。首版不依赖 Cloudflare Access、邮箱登录或固定域名。

## 3. 架构与模块

```mermaid
flowchart TB
    Owner["本机 DSH 主人界面"] --> Admin["入口管理、设备审批、紧急关闭"]
    Admin --> Runtime["MobileRuntime"]
    Admin --> Auth["配对与设备会话"]
    Runtime --> LAN["指定网卡的 HTTPS 监听器"]
    Runtime --> Tunnel["Quick Tunnel 适配器"]
    Tunnel --> CF["本机 cloudflared"]
    Phone["手机浏览器"] -->|同一局域网| LAN
    Phone -->|临时公网 HTTPS| Edge["Cloudflare 边缘"]
    Edge <-->|电脑主动建连| CF
    CF --> Loop["专用 127.0.0.1 回环监听器"]
    Runtime --> Loop
    LAN --> HTTP["同一套手机 HTTP 路由"]
    Loop --> HTTP
    HTTP --> Assets["静态资源清单"]
    HTTP --> Auth
    Auth --> Service["MobileService 权限检查与字段筛选"]
    Service --> Bond["当前 memory.bond"]
    Bond --> DSH["DSH 会话、工具、项目任务"]
```

**管理和业务走不同入口。** 生成二维码、批准设备、撤销、启停隧道只在原有 DSH 侧执行。两条手机路径都不能请求这些管理操作。两个监听器可同时工作，共享业务代码、分别持有入口身份、配对窗口和设备会话。入口身份来自服务端创建监听器时绑定的上下文，不能由请求体、Host 或转发头选择。

| 模块 | 单一职责 | 依赖边界 |
| --- | --- | --- |
| `client/` 下的手机访问设置 | 选择入口、显示有效期和正在访问的设备、审批、关闭 | 仅调用本机管理接口 |
| `mobile-web/` → `dist/mobile-web/` | 独立手机页面、聊天和任务状态、断线提示 | 使用相对路径和版本化协议，无 DSH 加载器、供应商 SDK 或外部 CDN |
| `src/mobile/runtime.ts` | 每个 DSH 配置创建一个运行时，管理入口实例、超时和关闭 | 持有监听器、适配器和取消信号 |
| `src/mobile/access/lan.ts`、`quick-tunnel.ts` | 选定地址、提供 HTTPS 或托管隧道进程 | 只报告地址、就绪状态、错误和退出，不接触会话正文 |
| `src/mobile/http.ts`、`contracts.ts` | 静态资源清单、路由、运行时校验、大小限制、响应头 | 只构造协议中声明的操作 |
| `src/mobile/devices.ts` | 邀请、手机待确认状态、会话、到期、撤销 | 只保存当前进程的临时授权，不接收 DSH owner 密钥 |
| `src/mobile/gateway.ts`、`service.ts`、`projection.ts` | 逐次鉴权、动作去重、调用 Bond、筛选返回字段 | 持有受限操作接口，无法调用任意 DSH RPC |

手机网页可带 manifest 和图标，扫码即可打开。首版不注册 Service Worker，不做离线会话、后台推送或跨入口登录。根据[浏览器同源规则](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Same-origin_policy)，地址变化后按新站点处理。临时地址不引导添加到主屏幕，原页面也不自动跳转到新域名。

## 4. 从开启到关闭

### 4.1 两个入口的建立方式

| 项目 | 局域网 | 临时 Cloudflare Tunnel |
| --- | --- | --- |
| 手机地址 | 证书覆盖、手机能解析的专用 HTTPS 主机名，或证书包含的局域网 IP | 本次分配的精确 HTTPS 域名 |
| 监听 | 只绑定主人选定的私网网卡地址，禁止默认监听 `0.0.0.0` 或 `::` | 另开 `127.0.0.1` 随机端口，明文 HTTP 仅走本机回环。绝不转发 DSH 端口或局域网监听器 |
| 前置条件 | 桌面显示推荐的私网地址，主人点击开启。默认由电脑管理证书，可选已有证书。手机验证证书链 | 主人确认第三方处理内容。检测受支持的本机 `cloudflared`，验证就绪后生成二维码 |
| 失败处理 | 网卡变动、证书失效时停止对应入口。证书不受信时给出配置说明，不引导忽略警告或回退明文 | 缺少程序时指向[官方安装说明](https://developers.cloudflare.com/tunnel/downloads/)。启动失败给出原因，局域网仍可独立使用 |

手机访问电脑私网 IP 时无法沿用电脑上 `localhost` 的[安全上下文例外](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts)。局域网默认推荐 Wi-Fi 或以太网的私网地址。高级设置可改选网卡，或提供手机已经信任的 PEM 证书链、私钥和可选主机名。两种模式都核对证书有效期、地址和私钥，始终使用 HTTPS。

**首次信任。** 自动模式首次开启时，为此 DSH 配置生成独立根证书。主人在电脑点击显示证书，文件管理器打开只含公开根证书的临时目录。请通过隔空投送或 USB 等可信渠道传输 `.cer`，核对 SHA-256 指纹后再按[系统说明](https://support.apple.com/zh-cn/102390)信任。插件不提供网络证书下载，不改动系统信任库。手机信任范围可能超出 Bond。停用、配置变更、证书更换或怀疑私钥泄露时，请在每台手机上移除旧根证书。

**密钥管理。** 根证书有效期约三年，根私钥只用于签发中间证书，不写入磁盘。电脑只在 `memory-bond/mobile-lan/issuer.json` 中保存公开证书和未加密的中间签发私钥。中间证书禁止继续签发下级 CA，使用关键名称约束限制在三个 RFC 1918 地址段和保留的 `bond.invalid` 域下。请保护本机配置和备份。开启时重新生成服务器私钥和仅含所选 IP 的服务器证书，最长有效 30 天。更换 IP 后重新开启即可，不需要再次信任同一个根。根证书到期后重新生成，需重新核验和信任。

**配对。** 自动开启局域网的桌面面板在本次监听就绪后申请一次配对码。后台核对监听实例且要求没有现有配对码、待确认申请或已连接设备。轮询和重新打开面板不会替换配对码。码过期后可手动生成新码，审批流程保持一致。

### 4.2 公网状态与进程托管

每次启动创建独立的 `instanceId`、取消信号和截止时间。对同一入口串行处理启停，过期实例的回调不能修改新实例。

| 状态 | 进入条件和处理 |
| --- | --- |
| 关闭 | 无手机监听、无托管进程、无可用邀请。启动必须来自受信的本机主人操作 |
| 启动中 | 先创建默认拒绝请求的回环监听器，再启动子进程。限时 30 秒，用户可取消 |
| 等待就绪 | 分别缓冲 stdout 和 stderr，按行解析完整 URL，限制单行与缓存长度。仅接受 HTTPS 下的单级随机 `trycloudflare.com` 主机，排除 `api`、额外端口、用户信息、非根路径、查询串和片段 |
| 可扫码 | 确认本次进程给出有效地址且连接已注册，本机 `/ready` 返回 200 并有活跃连接。把精确域名写入实例白名单后才开放手机路由并签发邀请 |
| 连接异常 | 每 10 秒检查一次本机就绪状态。首次失败暂停新配对和业务读写、终止等待中的请求。相同进程和域名恢复后重新验权并全量拉取，连续 3 次失败则关闭 |
| 关闭中 | 手动停止、超时、主机策略不再允许、进程退出或域名变化时，先原子作废该实例及授权，再中止请求、断开连接、停止子进程并释放端口。重开需重新扫码 |

**就绪只表示隧道已连接边缘。** 电脑不能据此保证手机网络可达。第一条成功的手机配对请求才证明整条链路可用。健康探针只绑定独立回环端口，检查的是 [cloudflared 就绪接口](https://github.com/cloudflare/cloudflared/blob/73fc76dfd2d2af8e9714d0b31fbb81b95e4f40df/metrics/readiness.go#L36-L60)，不把指标端点暴露在手机路由上。

实施约束如下。

- 使用可信安装目录下已核实版本的绝对路径和固定参数数组。适配器只接受运行时分配的回环端口，不接受手机输入的目标 URL、可执行文件路径或额外参数。`shell: false`，禁用自动更新，首版不静默下载二进制。
- 采用权限受限的临时工作目录、独立配置及最少环境变量。不得继承 DSH 凭据、模型密钥、隧道 Token 或用户现有隧道配置。持续消费两路输出，提取状态后丢弃原文。
- 停止逻辑可重复调用，只处理该实例持有的进程。停止期间保持端口拒绝服务，确认子进程退出后再释放端口。优雅退出超时才终止自己的子进程，无法确认退出时明确告警，不显示成功。
- 插件卸载、配置关闭和正常退出走同一清理流程。宿主意外退出时需要父进程存活监护或平台进程组回收能力，防止遗留隧道继续指向被复用的端口。在尚未验证进程回收的平台上只开放局域网。

### 4.3 扫码配对和会话签发

二维码只发起一次审批。即使别人获得完整二维码，也不能自行取得已授权的会话。

1. **主人发起。** 本机生成 32 字节随机邀请，绑定 DSH 配置、入口实例和精确来源，内存只留摘要。二维码形如 `https://<本次主机>/#invite=<一次性随机值>`。同一入口同时仅一张有效邀请，重新生成时取消前一张以及未完成的审批。
2. **手机申请。** 浏览器先获取公开页面，读取片段后立即用 `history.replaceState` 清除，再由用户点“申请连接”，向同源 `pair/start` 提交。根据 [MDN 对 URL 片段的说明](https://developer.mozilla.org/en-US/docs/Web/URI/Reference/Fragment)，初次获取页面时片段不会进入 HTTP 请求。扫码器、截图和后续提交仍可能接触它，因此邀请短期有效，不能替代审批。
3. **锁定本次请求。** 服务端原子消费有效邀请，只创建一条待确认记录。返回短期 HttpOnly 待配对 Cookie、页面内存中的随机领取凭证和六位核对码。同一张码并发申请最多一个成功。拒绝、超时或刷新丢失领取凭证后重新扫码。
4. **电脑确认。** 手机显示六位核对码，主人在本机输入手机显示的数字，核对入口、时间和授权范围，再选择“查看”或“控制”。核对码不能在公网兑换登录，设备名称只作提示。未知申请一律拒绝。
5. **本人领取。** 只有同时持有对应待配对 Cookie 和领取凭证的页面能从 `pair/finish` 领取一次结果。再次核对实例、授权、时限后消费待确认记录，清除临时 Cookie，换发全新会话和独立的防跨站请求令牌。不能凭邀请、核对码或申请 ID 单独领取。未审批的申请不允许发起任何会话查询。
6. **撤销。** 手机上的“退出”只注销自己。电脑可撤销单台设备、关闭某一入口或一键关闭全部。新请求立即拒绝，正在等待的请求中止，已发到手机的内容无法远程收回。

| 参数 | V1 建议初值 | 约束 |
| --- | --- | --- |
| 二维码 / 待审批 | 90 秒 / 60 秒 | 只能消费一次，授权结果也必须在待审批期限内领取 |
| 公网开放时长 | 默认 60 分钟，可在电脑上配置 | 从隧道就绪起计时，到期前 5 分钟提示。到期关闭隧道并撤销全部公网会话，局域网不受影响 |
| 设备空闲时限 | 默认 15 分钟，可在电脑上独立配置 | 每台设备分别计时。只有用户主动操作重置计时，后台轮询不续期。到期只注销该设备，再次访问须重新扫码审批 |
| 并发 | 每入口最多 3 台设备，1 条待审批 | 首版每台设备只允许一条正在等待的视图请求 |

**两个时限由 Bond 管理。** 本机主人在开启前设置公网开放时长，在批准设备前设置空闲时限。界面显示本次实际时长和截止时间。设置变更用于下次开启或配对，不自动延长已发出的授权。手机无权延长时限。公网会话最晚随入口一起失效，局域网会话保留每次授权最长 60 分钟的上限。两种超时都不会停止已受理的任务。

例如，主人选择开放公网 4 小时、设备空闲时限 30 分钟。隧道上午 9 点就绪，手机在 9 点 10 分最后一次操作，随后闲置。9 点 40 分该设备需要重新配对，其他已授权设备仍可继续使用。下午 1 点公网入口关闭，即使有人正使用手机也不会自动延长。

以上时间与容量是本方案的起始值，需用实际手机体验校准。服务端逐请求检查截止时间并定时回收过期状态，休眠恢复后先核对时钟和有效期，再恢复业务。所有手机配对、设备会话和授权状态保留在服务端内存，重启无需从磁盘恢复登录。

## 5. 公网安全边界

假设公网地址可以被转发，同一 Wi-Fi 上有不可信设备，手机可能丢失，聊天文本和模型输出可能包含恶意内容。信任本机 DSH 主人、操作系统及其运行环境，公网模式另需信任 Cloudflare。无法防止已被接管的主人设备、恶意浏览器扩展或上游服务读取其可见内容。若这些假设不成立，应停用对应入口。

### 5.1 权限和数据范围

| 能力 | 未配对 | 查看 | 控制 | 本机主人 |
| --- | --- | --- | --- | --- |
| 加载公共页面、持有效邀请申请配对 | 允许 | 允许 | 允许 | 允许 |
| 查看当前 Bond 最近消息、可见任务状态 | 拒绝 | 允许 | 允许 | 依现有策略 |
| 发送纯文本、停止目标回复、取消可完整操作的任务 | 拒绝 | 拒绝 | 允许 | 依现有策略 |
| 新增设备、升权、修改接入方式、续开公网 | 拒绝 | 拒绝 | 拒绝 | 独立管理入口 |
| 操作文件、审批外部写入、合并、发布、配置 MCP 或连接器 | 拒绝 | 拒绝 | 拒绝 | 由原有 DSH 界面与权限流程处理 |

表中限制的是**手机能够直接调用的接口**。当前 Bond 共享一条可能混合多个项目、记忆和已授权应用内容的会话。[默认工作区范围](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/src/service.ts#L106-L119)还可包含后来新增的工作区。即使只开“查看”，正文也可能包含私密信息。对控制设备，应按能向完整 Bond 会话下达任务来评估风险，详见[现有执行和授权边界](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/SECURITY.md#L49-L61)。

- 不能用按钮隐藏、关键词过滤或截断文本保证单项目隔离。首版只允许本人授权当前 Bond，禁止手机选择任意会话、工作区或工具。只想分享项目 A 时，需先提供隔离会话并贯穿上下文、工具、委派、结果的范围检查。
- 每次配对记录当前 Bond 实例、会话标识和可访问来源版本。工作区或连接器授权扩大、切换配置、切换 Bond 会话时，停止沿用旧授权并要求重新确认。范围缩小或发生遗忘时立即中断旧视图，按新范围重取，无法判断时撤销。未有会话时，由桌面先初始化并确认目标。
- 调用前、跨异步等待后、提交副作用前和发送响应前都复核授权。依据[宿主策略](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/src/service.ts#L166-L188)、[Bond 的可用性和身份判断](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/src/bond.ts#L271-L303)、设备角色与操作对象取交集。无法确认目标或权限时拒绝请求。只读策略禁止写，原有沙箱和人工审批照常执行。手机不能替主人批准工具请求，也不能把聊天中的“同意”直接转换成执行批准。参见 [OWASP 逐请求授权原则](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)。
- **手机权限不能反过来管理自己。** 现有 [DSH 接口](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/src/ui.ts#L389-L425)允许多种交互设备持有 owner 身份。手机管理操作另验本机可信来源，优先复用桌宠的私有桌面渲染器判定。普通 DSH Web 只有在宿主能证明本机主人身份后才可审批。不得仅凭 `owner`、请求头或回环地址放行。

### 5.2 HTTP 与浏览器防护

| 风险 | 服务端和浏览器要求 |
| --- | --- |
| URL 泄漏、误信回环来源 | 未授权只提供不含实例信息的静态页面和配对协议。逐请求匹配本入口预期的精确 Host 及端口。公网只接受本次已登记域名，并在专属回环入口核对 [Cloudflare 转发的 HTTPS 协议](https://developers.cloudflare.com/fundamentals/reference/http-headers/#x-forwarded-proto)。不信任泛域名、转发 Host、IP 或回环来源来证明身份 |
| 跨站请求 | 业务与配对接口均为同源 JSON POST，精确校验 `Origin`，拒绝缺失、`null` 或不匹配的来源。禁用跨域授权，拒绝简单表单和非预期内容类型。所有已配对请求要求自定义防跨站请求头，登录前领取需独立凭证。[OWASP CSRF 指引](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html) |
| 会话被复用 | 使用服务端生成的 32 字节随机会话凭据，设置 `__Host-BondSession`，指定 `Secure`、`HttpOnly`、`SameSite=Strict`、`Path=/`，不设 Domain。服务端存摘要，绑定本次实例、设备、角色和时限。配对 Cookie 同样受限。拒绝把登录凭据放入 URL 或前端持久存储。[OWASP 会话指引](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html) |
| 同主机不同端口 | [Cookie 不按端口隔离](https://www.rfc-editor.org/rfc/rfc6265.html#section-8.5)。局域网优先使用专用主机名。除 Cookie 外必须有签发时单独返回的随机 `X-Bond-CSRF` 值，绑定该会话，仅在当前标签页的 `sessionStorage` 中保留。它不能单独登录，也不能仅凭 Cookie 重领。丢失时重新配对 |
| 消息脚本、页面嵌入和外部资源 | 首版纯文本渲染用户、模型与任务内容，不插入 HTML、不加载消息内远程图片或执行链接。CSP 默认拒绝，只允许同源脚本、样式、图标、manifest 和请求，禁止内联脚本、动态求值、嵌入、表单提交及 base 标签。增加 `X-Content-Type-Options: nosniff`，页面默认 `Referrer-Policy: no-referrer`。仅同源 API 请求显式使用 `same-origin` 策略和不含凭据的根地址，避免 WebKit 将 POST 的 Origin 设为 null。服务端仍拒绝缺失、null 或不匹配的 Origin。[OWASP CSP 指引](https://cheatsheetseries.owasp.org/cheatsheets/Content_Security_Policy_Cheat_Sheet.html) |
| 缓存残留 | 页面、配对、API 和错误响应使用 `Cache-Control: no-store`。只缓存无敏感数据的带版本静态资源。页面切到后台隐藏正文，恢复前先重新验权。撤销、退出或鉴权失败时清空前端状态与防跨站令牌。手机不持久化聊天记录 |
| 资源耗尽和费用 | 先判请求大小、来源和速率，再分配状态或调用模型。拒绝压缩请求体、未知字段、超限正文和非白名单路由。每个入口独立限制并发，同时有整个插件的总上限。拒绝请求不得触发模型调用 |

**建议初始限额。** 每个入口最多 32 条 HTTP 连接，两个入口合计最多 48 条。请求头和 JSON 正文各限 16 KiB，读头和正文各限 5 秒。每个入口每分钟最多接受 10 次 `pair/start`，拒绝无效邀请时不新建记录。每设备每分钟最多发送 6 次消息、每秒最多 4 次视图刷新，同一设备只允许 1 个提交中的写操作。超限返回 `429` 和 `Retry-After`，过大返回 `413`。已授权会话保留独立处理配额。代理 IP 只可辅助限流，不能作为唯一维度。应用限流无法保证公网抗拒绝服务能力。

### 5.3 记录与应急关闭

记录入口类型、随机审计编号、时间、动作类别、允许或拒绝、错误码和耗时。使用独立的匿名审计编号关联事件，避免直接记录凭据或其摘要。首版在内存保存最近 200 条，退出清空。日志、指标、诊断导出和错误页都排除公网完整 URL、二维码、Cookie、请求头、正文、文件路径、隧道原始输出和异常堆栈。参见 [OWASP 日志脱敏建议](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html)。DSH 原有会话与模型日志仍按[本地数据策略](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/SECURITY.md#L3-L9)保存。

桌面持续显示公网状态、剩余时间、设备和最近操作。发现异常时先点“关闭全部手机访问”，再检查 Bond 会话、委派任务和计划，必要时逐项停止或撤销已授权应用。停止访问不能回滚已完成操作，也不能清除手机截图或已发送给模型的内容。

## 6. 手机协议与 Bond 接入

### 6.1 请求与响应

公开的 GET 只匹配 `/` 和预生成资源清单。下面的路径都相对 `/mobile/v1/`，均用 POST。每条路由单独解析严格的输入类型，拒绝多余字段，不允许手机提交通用 `op`、`sessionId`、文件引用、设备权限或任意转发地址。

| 路径 | 输入 | 必须满足的条件与结果 |
| --- | --- | --- |
| `pair/start` | 邀请值 | 只在配对窗口内消费，返回临时凭证、核对码与剩余时间 |
| `pair/finish` | 领取凭证 | 校验待配对 Cookie。等待中返回 `202`，按退避提示轮询。批准仅一次签发会话、角色、到期时间和支持的操作 |
| `view` | 可选不透明游标、是否等待 | 查看权限。返回受限快照或文本增量，不返回内部游标、来源标识或原始日志 |
| `send` | 请求 ID、纯文本 | 控制权限。文本最多 4,000 字符并受正文总大小约束。固定投递到已绑定会话，返回已受理、被拒绝或结果待确认 |
| `cancelReply` | 请求 ID、回复轮次标识 | 控制权限。仅可停止仍在前台运行、由用户发起的目标轮次。目标变化返回 `409` |
| `cancelTask` | 请求 ID、任务标识 | 控制权限。任务仍活跃且所有关联项目均可操作。只报告实际状态，区分停止中和已停止 |
| `result` | 请求 ID | 仅查询当前设备在当前授权下已提交的操作状态，不返回其他设备的记录 |
| `logout` | 空对象 | 撤销当前设备并清除 Cookie，无权撤销别人或关闭入口 |

错误响应只含稳定错误码和随机关联编号。`401` 清理登录状态，`403` 表示权限不足，`409` 刷新目标后由用户重新决定，`429` 退避，`503` 暂时不可用。不存在或不可见的对象采用同一响应。页面能力列表只用于控制显示，后端始终独立校验。

### 6.2 会话同步和写入一致性

- **快照。** 从[现有精简视图](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/src/bond.ts#L1362-L1380)和[桌宠字段筛选](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/src/pet-assistant.ts#L28-L50)提取共享逻辑。最多展示 24 条最近的用户和助手文本、30 个任务的状态和必要的显示名。只传手机操作所需的不透明标识。过滤控制字符，按长度限制并脱敏。不返回工具参数、思考过程、绝对路径字段、连接器草稿、技能建议、工作树信息或内部错误。自然语言中的敏感信息无法保证全部识别。
- **增量。** 复用 [`view/watch`](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/src/bond.ts#L1409-L1456) 和[约 2.2 秒的等待机制](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/src/bond-stream.ts#L39-L54)。手机游标引用服务端的会话和授权版本，不接受客户端任意提供的内部游标。草稿先按完整可见文本脱敏再计算差异，授权或已显示前缀改变就重置。工具准备阶段只显示“处理中”，不转发内部进度事件或工具详情。增量不含任务状态，活跃页面至少每 10 秒重取完整视图。断网退避、后台暂停，重连先校验再拉快照。
- **发送。** [现有发送分支](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/src/bond.ts#L1502-L1532)会按运行状态选择插话或排队，`accepted` 只说明是否受理。提交前显示发送目标，绑定当前会话版本。切换目标时拒绝发送，不能悄悄投递到新的 Bond。
- **取消。** 现有 `cancel` 没有目标轮次参数。需在 Bond 内部增加条件取消，在最后一次异步等待后同步核对用户轮次标识再执行，禁止停止后台心跳。任务取消沿用[完整可见条件](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/src/bond-projects.ts#L218-L232)与[提交时的项目复核](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/src/bond-projects.ts#L360-L372)。手机按钮的旧状态不能作为授权依据。
- **断线重试。** 服务端按“入口实例、设备授权、请求 ID”在首次等待前占位，绑定动作和规范化参数摘要。同一请求复用结果，同 ID 不同内容返回 `409`。提交后未收到确认标记为 `uncertain`，先查 `result` 和会话，禁止自动重发。可复用[连接器保留提交状态的做法](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/src/bond-connectors.ts#L191-L243)。记录保留至授权结束，设容量上限，满时拒绝新写入，不能提前淘汰仍有效的去重记录。重启后旧授权失效，不承诺跨进程恰好执行一次。
- **撤销与提交竞争。** 如果撤销先于最终提交检查，禁止调用 Bond。如果 DSH 已受理，停止继续回传数据，主人可在电脑核实并另行取消。设备断线、退出或关闭入口均不可直接调用 `bond.close()`。

## 7. 与现有仓库的衔接和后续扩展

### 7.1 代码落点

1. **初始化。** 在[插件初始化](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/src/index.ts#L143-L158)中注入已有的 `memory.bond`，注册管理接口，保持按需启动。入口授权与普通 `Preferences` 分开，不让[设置展开逻辑](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/src/service.ts#L106-L119)返回临时密钥。禁止向手机复用桌面 owner 身份。
2. **打包。** [桌面客户端构建](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/scripts/build-client.mjs#L1-L34)依赖宿主环境。新增独立手机构建，接入 [`build` 与 `prepack`](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/package.json#L72-L82)，确保清空 `dist/` 后可重新生成。`src/mobile/` 的服务端代码将编译到 `dist/mobile/`，**手机服务只允许返回 `dist/mobile-web/` 静态清单内的文件**。禁止目录枚举、源码映射、跨目录符号链接和任意磁盘路径解析。检查 [TypeScript 编译范围](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/tsconfig.json#L7-L14)和[发布清单](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/package.json#L29-L55)。
3. **关闭。** 在[现有关闭流程](https://github.com/PersistentJZH/dsh-memory-bond/blob/3dacdef4b749868114924c9389756406c885f728/src/service.ts#L347-L351)中先令全部手机授权失效，终止请求和长轮询，回收托管子进程、临时目录和监听器，再释放 Bond、流水线与数据库。插件关闭和单个入口关闭分开实现，清理失败也不能重新开放访问。

### 7.2 保持扩展性

稳定两处边界。`MobileService` 只理解可信设备上下文和有限业务操作。网络模块只负责把具体入口交给运行时。下面的类型用于说明[发布接口](../src/mobile/access/quick-tunnel.ts)的依赖方向。

```ts
type PublishedEndpoint = {
  publicOrigin: URL
  stability: 'temporary' | 'stable'
  closed: Promise<{ reason: string }>
  stop(): Promise<void>
}

interface HttpPublisher {
  start(
    target: { host: '127.0.0.1', port: number },
    lifecycle: { signal: AbortSignal, onHealth: (ready: boolean) => void }
  ): Promise<PublishedEndpoint>
}
```

- **首版**由局域网监听器直接提供 HTTPS。只有 Quick Tunnel 实现 `HttpPublisher`，`start` 在就绪后返回。管理器绑定实例身份、限制生存期并处理 `closed`。适配器无权签发设备凭据。
- **frp、命名隧道、VPS 转发**可复用同一 HTTP 协议。用户自管时提供固定回环端口与精确外部来源配置，插件只撤销自己的访问。托管模式再实现进程适配器，逐个验证 HTTPS 终止点和可信代理头。保持页面、业务权限和任务逻辑不变。
- **服务器常驻运行**需要在服务器上部署 DSH、Bond、项目、凭据和运行环境，另行解决无桌面审批与恢复。仅部署转发服务器不能让已关机电脑上的任务继续执行。
- **加密消息中继**需要独立的双端通信、可信前端分发和设备身份协议。复用业务操作和授权逻辑，单独设计传输与密钥管理。当前 Cookie 和 HTTP 代理接口只适用于网页直连。

## 8. 实施次序和上线验收

先完成受限接口与本机审批，再接局域网 HTTPS，最后启用临时公网。默认自动化使用模拟时钟、模拟宿主和可控的隧道子进程。公网联调仅使用隔离测试配置和合成内容，日常测试及 CI 不自动发布公网服务。

| 阶段 | 必验场景 | 通过标准 |
| --- | --- | --- |
| 1 · 构建与隔离 | 安装、升级、离线安装、重启、普通 DSH owner 客户端 | 默认无新增监听或外联，手机产物在发布包中，手机路由表不含管理接口，未获本机身份不能审批 |
| 1 · 授权 | 只拿到网址、邀请过期、并发扫码、拒绝、凭据跨入口使用 | 无会话数据泄露，一张邀请只产生一个申请，只有获批的原申请可领取，其他请求不调用 Bond |
| 1 · 时限 | 模拟时钟验证默认和自定义时长，两台设备分别持续操作和仅后台轮询 | 空闲只注销对应设备，公网到期断开全部公网设备，局域网和已受理任务不受影响。修改设置不会延长既有授权 |
| 1 · 权限 | 只读设备、宿主只读、来源撤销、遗忘、授权扩大、切换会话、任务仅部分可见 | 写入按权限拒绝，等待中的旧视图不再交付，范围扩大需重新批准，不能整单取消部分可见任务 |
| 1 · 一致性 | 电脑和手机同时操作、回复换轮、提交后断网、同 ID 重复提交 | 只停指定轮次，一次有效请求最多提交一次，结果未知时页面引导核实 |
| 2 · 局域网 | iOS Safari 和 Android Chrome 真机、证书不受信、网卡变化、前后台切换 | 可信 HTTPS 下可扫码续聊，失信不降级，切换后重新验权，不在未授权页面闪现旧消息 |
| 2 · 浏览器与负载 | 来源校验、Cookie 属性、文本渲染、缓存、日志、限流、慢连接 | 不跨来源授权，不执行消息内容，秘密不进日志或缓存，拒绝超限请求时桌面可用且可关闭入口 |
| 3 · 隧道 | 缺少程序、日志分片、仅收到地址、注册超时、健康丢失、启动中关闭 | 未就绪不显示二维码，失败不切到其他服务，超时无遗留监听或子进程，日志不含完整地址 |
| 3 · 公网真机 | 隔离环境中手机走蜂窝网络，局域网同时运行，核验实际 Host、HTTPS 转发头、Cookie、轮询和到期 | 两个入口访问同一会话，分别授权。停公网后旧手机失效，局域网和已受理任务继续 |
| 3 · 故障恢复 | 撤销时有在途请求、插件重载、宿主异常退出、临时域名变化 | 旧授权立即失效，业务请求无法跨实例继续，子进程和端口可回收，重启后公网保持关闭 |

**发布条件。** 每个支持平台需记录实际验证过的 DSH 版本、`cloudflared` 版本、浏览器及测试结果。若无法确认本机审批、授权撤销、来源校验或异常退出清理，不在对应平台开放公网选项。

### 8.1 实现范围与本地验收记录

- 局域网选择本机 RFC 1918 IPv4 地址。自动模式通过 macOS 本地 TLS 信任检查和回环 HTTPS 配对测试，覆盖更换 IP、过期换证、权限校验和重启后复用。手动模式的证书链和未加密私钥须为 PEM 文件，可选主机名使用证书 SAN 中的 DNS 名。运行时不保存手动文件路径设置。
- 临时公网目前仅支持 macOS。适配器检查 `/opt/homebrew/bin/cloudflared` 和 `/usr/local/bin/cloudflared`，允许同一前缀下的 Homebrew Cellar 链接。版本号须为 2026.1.0 起、含当月在内最近 12 个自然月的版本。该检查不能替代实际版本联调。公网开放可设 1–1,440 分钟，设备空闲可设 1–60 分钟。
- 会话、授权来源或遗忘记录变化时，保守撤销原授权。无法核实 Bond 时关闭对应入口。宿主切换到只读后，原控制设备降为查看，恢复写权限需要重新配对。项目会话未加载且无法检查权限时，手机不能取消整个任务。每次授权最多保留 512 个写入回执，达到上限需重新配对。
- `npm test` 重建独立手机资源并运行权限、时限、撤销、取消、写入去重、浏览器与接入层测试。Chrome 测试可用 `CHROME_BIN` 指定浏览器。证书测试使用临时证书和回环地址，隧道测试使用可控子进程和模拟的本机就绪端点，均不向公网发布服务。
- 2026-12-21 在 macOS 上用 DSH Desktop 和 Web `0.3.0-rc.4` 离线安装打包产物，验证桌面设置中两个入口默认关闭、普通 Web 没有管理入口。Chrome `159.0.8154.108` 在手机尺寸下通过本机 HTTPS 回环和合成 Bond 数据验证二维码解析、申请、授权、发送、刷新和撤销。模拟进程通过宿主异常退出回收测试。
- 在 macOS 上使用 `cloudflared 2026.12.2` 和本机模拟的申请接口验证启动参数及 429、403、5xx 响应。使用隔离空白服务进行一次真实申请时收到限流响应，未建立公网隧道，子进程已回收。桌面只显示错误类别和处理建议，不记录进程原始输出。失败后需要手动重新确认，不自动重试。
- Playwright WebKit 26.0 在回环 HTTPS 测试中复现了 `pair/start` 的 `Origin: null` 和 403。调整同源请求策略后，配对、批准、发消息、刷新和撤销均已通过。测试使用隔离的临时证书，未验证 iPhone 系统信任。安装 Playwright WebKit 后运行 `npm test` 可检查浏览器发出的实际来源请求头。
- **仍需验证**　真实 iOS Safari、Android Chrome 对局域网证书链和前后台切换的处理，以及实际公网隧道下手机蜂窝网络的 Host、转发协议、Cookie、长轮询、并行入口和到期回收。
