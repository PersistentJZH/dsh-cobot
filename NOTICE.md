# 素材许可

## 手机网页

离线网页包含 React、React DOM、React Native Web、用于本地扫码的 [jsQR](https://github.com/cozmo/jsQR) 及其运行依赖。构建时为随包分发的代码汇集许可文本，见 `dist/mobile/web-licenses.txt`。

## 手机端加密通信

自托管中继的电脑端使用 [ws](https://github.com/websockets/ws) 和 [TweetNaCl.js](https://github.com/dchest/tweetnacl-js)。离线发行包在 `dist/mobile/ws/LICENSE` 和 `dist/mobile/nacl/LICENSE` 中保留上游许可文本。

## 「蓝色大肥鱼」聊天头像和桌面宠物

本说明适用于[「蓝色大肥鱼」角色包](./avatars/whale-girl/)，以及[中文架构图](./docs/media/readme/zh-CN/architecture.drawio.svg)和[英文架构图](./docs/media/readme/en/architecture.drawio.svg)中使用的同款头像。[中文界面预览](./docs/media/readme/zh-CN/cobot-overview.png)和[英文界面预览](./docs/media/readme/en/cobot-overview.png)中的头像和桌宠也来自该角色包。

[上善无形](https://www.bilibili.com/opus/1231977657712771073)创作了原角色「鲸鱼娘」，[ZipZipPipe](https://www.bilibili.com/video/BV1tE9XBbErS/) 在此基础上设计了女仆版形象。Memory Bond 贡献者使用 ImageGen 参照女仆版截图绘制了六个全身姿势和六个头像表情，再在本地加入动作和手绘特效，合成聊天头像及桌宠动画。

该角色包按 [CC BY-NC-SA 4.0（署名—非商业性使用—相同方式共享）](https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans) 共享，详见[角色包许可](./avatars/whale-girl/LICENSE)。项目代码和[「墨点」角色包](./avatars/inkdot/LICENSE)继续使用 MIT 许可。

「蓝色大肥鱼」素材仅限非商业使用。分享时请保留作者署名、来源和许可链接。如有改编，请注明修改内容，并按相同协议共享改编版本。

## Forge

局域网自动证书由电脑端使用 [node-forge](https://github.com/digitalbazaar/forge) 创建。发布包中 `dist/mobile/forge/` 的代码按 BSD 3-Clause 许可分发，完整版权声明和许可见该目录下的 `LICENSE`。

## QR Code Generator for JavaScript

配对二维码由 [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) 在电脑本地生成。发布包中的 `dist/mobile/qrcode.mjs` 采用 MIT 许可。

Copyright (c) 2009 Kazuhiko Arase

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
