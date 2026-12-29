# tmux-web 的 iOS App（测试版）

和安卓 App 一样是个「壳」：App 自己通过 **SSH 端口转发**连到服务器，在 App 里打开 tmux-web 网页。不需要另开 EasyTier，也不用开浏览器。网页内容由服务器提供，服务器更新后点顶部的刷新就是新版。

## 安装（侧载）

安装包没有苹果签名，需要用侧载工具安装，安装时用**你自己的 Apple ID** 签名：

1. 下载 [tmux-web-ios.ipa](https://github.com/ZHEQIUSHUI/tmux-web/releases/download/ios/tmux-web-ios.ipa)（iOS 17 起）。
2. 用爱思助手（3uTools）：「工具箱 → IPA 签名」，用 Apple ID 签名后安装到手机；或者直接用它的「应用 → 导入安装」（会提示用 Apple ID 签名）。
3. 第一次打开前，在手机「设置 → 通用 → VPN 与设备管理」里信任你的 Apple ID；iOS 16 起还要在「设置 → 隐私与安全性」里打开「开发者模式」（会要求重启）。

免费 Apple ID 签的 App **7 天后打不开**，用爱思助手重新签一次再装即可（数据保留）；同一个免费 Apple ID 最多同时装 3 个自签 App。付费开发者账号签的可以用一年。

## 使用

- 首页每台服务器一张卡片，点卡片就连接；左滑或长按可以编辑、复制一份、删除。
- 首页列表下方有一棵树和三颗太阳，按真实的日期和时间变化；手机上它的上面三分之一压在列表末尾，列表渐渐消失、画面渐渐出现；下面一排小字可以切换季节和时间。点右下角的 × 可以关掉，右上角的外观菜单里能再打开。
- **SSH 转发**：
  - **SSH 目标**：`用户名@地址`，比如 `user@203.0.113.10`
  - **SSH 端口**、**tmux-web 端口**（服务器上 tmux-web 的端口，默认 8080）
  - **SSH 密码**、**SSH 私钥**：至少填一个；服务器要求「先私钥、再密码」两步验证时两个都填。私钥可以粘贴，也可以「从文件导入」；支持 ed25519 和 RSA（OpenSSH 格式），有口令的私钥要填口令
  - 「高级」里有远端地址（一般不用改）、本地端口（每台服务器固定一个，网页的登录状态才能保留）、已记住的主机密钥
- **直接访问**：手机已经能直接访问服务器时用（局域网里、开着 EasyTier），只填网址。
- 页面顶栏：‹ 回首页（连接保留）；中间是服务器名，点它切换到别的服务器；⟳ 刷新；⋯ 里有重新连接、断开。
- App 切到后台一会儿后 iOS 会断开网络连接，回到 App 时自动检查并重连，页面不用重新登录。后台时网页的「等待确认 / 任务完成」提醒会变成系统通知（App 被系统挂起后就收不到了）。
- 下载的文件会弹出分享面板，可以存到「文件」、相册，或者发给别的 App。
- 服务器的主机密钥第一次连接时记住，之后变了会拒绝连接（防冒充）；服务器重装过的话，在连接失败页点「忘记主机密钥并重试」。
- 配置（包括密码和私钥）保存在只有这个 App 能读的文件里，手机锁屏时由 iOS 加密。

## 编译

`Core/` 是 SSH 端口转发（Swift 包，基于 SwiftNIO SSH，私钥解析用 Citadel），在 Linux 上也能编译和测试：

```sh
cd ios/Core
HOST=服务器 PORT=22 SSH_USER=用户名 KEY_FILE=~/.ssh/id_ed25519 PASSWORD=… REMOTE_PORT=8080 LOCAL_PORT=18080 swift run tunnel-check
```

App 本身在 Mac 上用 Xcode 编译（需要 [XcodeGen](https://github.com/yonaskolb/XcodeGen)）：

```sh
cd ios
xcodegen generate
open TmuxWeb.xcodeproj
```

推送到 main 时，`ios/` 有改动会由 `.github/workflows/ios.yml` 在 GitHub 的 Mac 上编译出不签名的 `tmux-web-ios.ipa`，发布到 Release「ios」（每次替换，下载链接不变）。
