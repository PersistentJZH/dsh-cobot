# DSH CoBot 手机远程控制调研

2026-12-21 · DeepSeek Harness（DSH）社区 · 本地工作区版本 2.0.1，含开发中的改动。文中采用现名，实测截图保留当时的界面。

**建议先让用户用手机接着操作电脑上的 CoBot。** 首选验证 `dsh-mobile` 与现有 DSH Desktop 实例共用，保留原会话、工作区授权和任务记录。已使用 DSH Web 的用户可以先验证宿主自带的浏览器配对。需要在飞书里直接发指令时，再接 `dsh-im` 的专用机器人。首版可复用现有客户端、网络通道和会话存储。离开局域网后，仍需用户选择可达的远程通道，电脑要保持在线。

这个选择有一个前提。整页访问适合愿意让自己的手机操作整套 DSH 的用户。若产品要承诺**手机只控制 CoBot**，应先设计有独立身份和操作范围的入口。两种模式的权限差别比界面差别更大。

## 同一台电脑上已经能做到什么

用 DSH Web 0.3.0-rc.4、当前插件构建和[仓库的离线测试模型](../scripts/ui-verification/fixture.cjs)，在临时用户目录启动一个只监听本机回环地址的实例。两个独立 Chromium 浏览器上下文分别为 1440 × 900 和 390 × 844，窄屏启用触控模拟。

- 侧栏的「CoBot」打开概览，「CoBot 小助手」进入聊天。窄屏首页、聊天和消息列表均未出现横向溢出。
- 窄屏先发中文问题，宽屏看到同一条预设回复。刷新窄屏，从侧栏重新进入后历史仍在。宽屏再追问，两端都收到回复。三次读取的 CoBot 会话 ID 相同。
- **刷新后没有自动回到 CoBot。** 通知点击、重新登录、从后台恢复都要单测。这里没有测试真机键盘、跨网配对、第三方网关、锁屏通知或真实模型执行。

<p>
  <img src="./media/mobile-control-research/sidebar-zh.png" width="226" alt="390 像素宽的 DSH Web 侧栏，显示小助手与插件主页两个入口">
  <img src="./media/mobile-control-research/reply-zh.png" width="226" alt="同一 CoBot 会话在窄屏显示两轮问答">
</p>

[对照宽屏上的同一段对话](./media/mobile-control-research/desktop-zh.png)

## 六个高星项目怎么做

在 GitHub 用 DeepSeek Harness、DSH、remote、mobile、远程、手机、IM 等关键词筛选。下表为调查时约千星以上、有插件实现且能从手机操作电脑端 DSH 的代表项目。Star 取整个仓库的快照，包含同仓客户端等功能。各项目的接入条件需单独验证。

| 项目 | Star | 手机如何操作电脑 | 对 CoBot 的意义 |
| --- | ---: | --- | --- |
| [DS Bot](https://github.com/Fei-Craft/DS-Bot) | 10,839 | 长期助手自带手机入口。电脑显示一次性配对码，App 或浏览器可直连，也可走端到端加密中继。模型和工具留在电脑上。[连接设计](https://github.com/Fei-Craft/DS-Bot/blob/e818174f1d48b06150989ee21239c2ed5bf05e66/link/README.md#L3-L10) | 产品最接近。电脑端按设备限制操作，手机不能选择永久批准，浏览器还有额外限制。[权限代码](https://github.com/Fei-Craft/DS-Bot/blob/e818174f1d48b06150989ee21239c2ed5bf05e66/ds-bot/src/host/phone.js#L746-L788) |
| [ds-harness-remote](https://github.com/liguobao/ds-harness-remote) | 4,932 | 两端主动连接协调服务，按局域网、P2P、TURN、WebSocket 中继依次选路。重连恢复订阅，结果未知的写操作不重发。[网络与重连](https://github.com/liguobao/ds-harness-remote/blob/096652af0d512f91312bc4cae1c5815a314aafe0/docs/network.md) | 适合跨网接入。第三方 JSON 接口已有示例，客户端仍需支持相应界面和方法。[授权示例](https://github.com/liguobao/ds-harness-remote/blob/096652af0d512f91312bc4cae1c5815a314aafe0/examples/dsh-rpc-demo/README.md#L16-L28) |
| [dsh-im](https://github.com/xmanrui/dsh-im) | 4,161 | 微信、飞书等聊天绑定 DSH 会话。Web 发起的审批只投递给唯一符合条件的双向同步私聊，首个有效决定生效。[会话与审批](https://github.com/xmanrui/dsh-im/blob/608e46cfd8706754b518f9452ab912c60b88abae/README.md#L300-L367) | 可直接对接同一宿主的通知服务。飞书还开放专用文本收件，能由 CoBot 自己决定如何处理。[收件契约](https://github.com/xmanrui/dsh-im/blob/608e46cfd8706754b518f9452ab912c60b88abae/PROACTIVE_DELIVERY.md#L463-L473) |
| [dsh-pocket](https://github.com/shaobeichen/dsh-pocket) | 3,388 | 局域网扫码，可选 Cloudflare Tunnel。代理转发原网页、HTTP 和 WebSocket，网页适配抽屉与触控。[代理源码](https://github.com/shaobeichen/dsh-pocket/blob/28b910e1e7a392a5412eb937481d4f1a7a47bfa8/lib/proxy.mjs#L1347-L1410) | 可以保留现有插件 UI。项目文档明确提示 Desktop 的 advanced 模式暂不支持。[桌面限制](https://github.com/shaobeichen/dsh-pocket/blob/28b910e1e7a392a5412eb937481d4f1a7a47bfa8/README.md#L128-L131) |
| [dsh-mobile](https://github.com/saya-ch/dsh-mobile) | 1,131 | HTTPS 网关，限时配对，电脑可逐台撤销。Android WebView、iPhone 主屏幕 Web App 复用 DSH 页面，第三方插件仍由 DSH 加载。[插件适配](https://github.com/saya-ch/dsh-mobile/blob/d1f01de75c7f6a7b0879bcb0d864c62e61312a80/README.md#L404-L418) | 最适合先试。提供插件可调用的网页推送，但配对设备拥有电脑操作者级权限。[权限说明](https://github.com/saya-ch/dsh-mobile/blob/d1f01de75c7f6a7b0879bcb0d864c62e61312a80/SECURITY.md#L74-L76) |
| [AI-HUB / dsh-mobile-plugin](https://github.com/WNLUO/dsh-mobile-plugin) | 1,057 | App 通过局域网或中继访问移动 API。插件还能提供独立网页扩展，由 App 根据已登记的服务和路径前缀取数。[扩展接口](https://github.com/WNLUO/dsh-mobile-plugin/blob/bc78ed487035dd3d62b8bce1a061bb4ffb327bd9/docs/extension-authoring.md#L542-L565) | 如需专属任务页，可用 `dshMobileExtensions` 与 `dshMobileDataServices`。新配对按完整权限授权，扩展路径仍需裁剪。[配对权限](https://github.com/WNLUO/dsh-mobile-plugin/blob/bc78ed487035dd3d62b8bce1a061bb4ffb327bd9/README.md#L80-L90) |

**版本会影响选型。** 调查时 ds-harness-remote 的 [GitHub 正式版为 0.6.11](https://github.com/liguobao/ds-harness-remote/releases/tag/v0.6.11)，[按插件授权 HTTP 接口列在待发布的 0.6.12](https://github.com/liguobao/ds-harness-remote/blob/096652af0d512f91312bc4cae1c5815a314aafe0/docs/CHANGELOG.md#L5-L22)。其[实现](https://github.com/liguobao/ds-harness-remote/blob/096652af0d512f91312bc4cae1c5815a314aafe0/packages/plugin/src/plugin-http.ts#L77-L100)可发现精确注册的缓冲式 JSON POST，形态与 CoBot 一致。浏览器自动转发还要求客户端加载同名插件并注册相同接口。不能据此承诺现版扫码即可用 CoBot。

另看两个客户端。独立的 [DSH Go](https://github.com/ccch1mneyyy/dsh-Go/blob/9e3c1e2ef990824d5272cf49e04a2ae84faefa9b/docs/plugins/web-panels.md#L78-L86) 需要主机能提供 Web 页面才会展示纯 Web 面板。跨生态的 [cc-haha，约 1.59 万星](https://github.com/NanmiCoder/cc-haha) 把[机器人接入和本人配对](https://github.com/NanmiCoder/cc-haha/blob/212fe8fc5777df0f3a05ba79b8975931907311a6/docs/im/index.md#L16-L79)分成两步，这一点特别适合 CoBot 的飞书入口。

## CoBot 的接入建议

### 1. 先让手机打开电脑上的 CoBot

[DSH Web 官方配对](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/client/remote-connection/README.zh.md#L26-L43)支持一次性二维码，默认有效期两分钟，登录后为 owner 浏览器，可逐台退出。前提是已有手机可达、受信任的地址。该功能不负责穿透，Desktop 窗口隐藏此入口。Desktop 用户优先在原实例上试 `dsh-mobile`，另开 Web 配置可能进入另一套会话。

CoBot 的[客户端](../client/index.js#L35-L111)已通过 DSH 调用插件接口。[服务端](../src/ui.ts#L388-L436)接受通过认证的 owner 浏览器、桌面和手机，原生桌宠控制保留给桌面私有窗口。[聊天接口](../src/cobot.ts#L1409-L1533)已有游标、增量回复、忙时插话、停止回复和取消任务。联调时优先验证以下三项。

1. 从手机能否在同一 Desktop 实例打开聊天和任务。首页与聊天的[侧栏入口注册方式不同](../client/index.js#L286-L300)，应分别验收。可在概览保留明显的聊天入口，作为移动端侧栏缺失时的备用路径。
2. 真实手机优先用可信 HTTPS 验证发送。当前[发送按钮](../client/chat.js#L792-L800)依赖 [`crypto.randomUUID()`](https://developer.mozilla.org/zh-CN/docs/Web/API/Crypto/randomUUID)。本机回环可以用的浏览器能力，在普通局域网 HTTP 地址上可能缺失。[Pocket 补了兼容处理](https://github.com/shaobeichen/dsh-pocket/blob/28b910e1e7a392a5412eb937481d4f1a7a47bfa8/lib/proxy.mjs#L22-L30)。
3. 手机切后台再回来时先同步当前状态。参考 DS Bot 的[按序号补提醒、重启后重取状态](https://github.com/Fei-Craft/DS-Bot/blob/e818174f1d48b06150989ee21239c2ed5bf05e66/docs/plans/2026-10-24-mobile-api.md#L74-L89)。对已发出但结果未知的请求先核对回执，避免重新派活或重复审批。

### 2. 让 CoBot 主动通知手机，按需接入飞书

[现有通知](../client/index.js#L217-L230)只走桌面。建议由宿主根据[当前有权查看的任务状态](../src/cobot.ts)产生完成、失败、待处理三类提醒。默认只发「CoBot 有任务需要你处理」一类文案，手机解锁并重新鉴权后再取正文。按任务、状态版本和接收端去重，避免开多个页面就发多次。

- **网页通知**可选调用 [`ctx.mobilePush.notify`](https://github.com/saya-ch/dsh-mobile/blob/d1f01de75c7f6a7b0879bcb0d864c62e61312a80/docs/WEB_PUSH.md#L88-L101)。它检查会话和接收端开关。iPhone 需满足[主屏幕 Web App、可信 HTTPS 和用户主动授权等条件](https://github.com/saya-ch/dsh-mobile/blob/d1f01de75c7f6a7b0879bcb0d864c62e61312a80/docs/WEB_PUSH.md#L15-L29)。通知点击以 DSH 会话为目标，能否直接回到 CoBot 自定义面板仍需实测。
- **微信或飞书提醒**可选用 [`ctx.dshIm.send`](https://github.com/xmanrui/dsh-im/blob/608e46cfd8706754b518f9452ab912c60b88abae/PROACTIVE_DELIVERY.md#L210-L236) 向用户明确选择的私聊发送。微信主动发送受平台上下文和额度影响，[平台接受也不代表已经送达](https://github.com/xmanrui/dsh-im/blob/608e46cfd8706754b518f9452ab912c60b88abae/PROACTIVE_DELIVERY.md#L393-L405)。
- **飞书直接控制**可用专用机器人接 [`consumeInbound` 与 `replyChecked`](https://github.com/xmanrui/dsh-im/blob/608e46cfd8706754b518f9452ab912c60b88abae/PROACTIVE_DELIVERY.md#L463-L473)。仅飞书/Lark 支持这条独占文本通道。启用后该机器人停止默认会话处理和原生命令，重启后需要重新注册。建议桌面确认绑定本人私聊，核对账号指纹和发件人 ID，按消息 ID 去重，保存接收记录后再确认收件，交给 CoBot 异步执行。普通飞书查询、群里 @ 我的消息和引用文字都不能作为主人授权。

### 3. 需要限制在 CoBot 内时，单独控制权限

**先分清手机通过哪条通道获得权限。** DSH 的[设备类型仅供显示](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/host/device-hub/README.zh.md#L49-L57)。整页网关还可能使用自己的 DSH 身份转发。手机页面隐藏按钮，无法阻止同一身份调用其他接口。若要限制权限，应让受限入口只持有 CoBot 范围内的授权，同时避免给它完整 DSH 登录凭据。

- 参考[桌宠的紧凑视图与操作复核](../src/pet-assistant.ts#L28-L78)。默认提供任务状态和提醒。另行授权后才能发消息、插话、停止回复或取消指定任务。发消息可能触发跨工作区委派，也属于控制权限。
- 不能只放行 `POST /api/cobot/cobot`。同一路径内有 `view`、`send`、`connectorDecision`、`merge` 等操作。服务端应检查操作、目标、当前授权与返回字段。配置变更、扩大授权、合并、清理、发布留在电脑端。
- 分开处理两类确认。[CoBot 外部写入卡](../src/cobot-connectors.ts#L185-L238)由本机按 ID 取回，十分钟过期，执行前锁定并复验授权。[DSH 项目审批](../src/cobot-projects.ts#L74-L85)由原项目会话处理。首版引导用户回到正确界面，不能把聊天中的「同意」直接映射成批准。

## 首次联调的验收条件

| 场景 | 可观察的通过条件 |
| --- | --- |
| 原 Desktop 实例 + 手机 | 同一 CoBot 会话 ID，历史和任务一致。用户能分清「停止回复」和「取消任务」 |
| Wi-Fi 切到蜂窝网络、锁屏再回来 | 重新同步状态，离线期间的结果可以补看，消息和任务都没有重复 |
| 提醒点击和撤权 | 点击后回到正确任务或明确显示重新进入路径。撤销设备、工作区或机器人绑定后不能再读取新内容或提交操作 |
| 两端同时处理、请求超时 | 结果只有一份。状态不确定时先查证，已失效的操作会被拒绝 |

本次验证覆盖本机 Web 双端续聊。表中的跨网、推送、撤权和审批属于后续验收项。未安装社区远控插件，未开放局域网或公网服务。
