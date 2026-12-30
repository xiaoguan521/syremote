# SyRemote — 跨平台极速组网与远程桌面

> [架构评审最终方案](docs/architecture-review/final-plan.md)汇总产品定位、系统边界与实施顺序。详见[逐层决策和代码核验记录](docs/architecture-review/README.md)。

把私有组网（Tailscale / Headscale）与低延迟远程桌面（TailRemote）整合为一套**统一 UU 暗黑风格的四端客户端**（Windows · macOS Apple Silicon · Android · iOS）：所有要参与的电脑装同一份桌面端，手机装移动端，**谁控制谁由本机开关和 Headscale ACL 决定**。

## 四端架构与核心特性

| 平台 | 技术栈 | 产物形态 | 核心能力 |
| --- | --- | --- | --- |
| **Windows (x64)** | Rust + Tauri v2 + WebView2 | `SyRemote-<ver>-portable.exe` / `.zip` / `setup.exe` | 内置独立 `tailscaled` + 自维护 `TailRemote` Host，Direct LocalAPI 零进程轮询、Windows Job Object、退出自动恢复 DNS、SHA-256 校验便携原地自更新 |
| **macOS (Apple Silicon)** | Rust + Tauri v2 + WKWebView | `SyRemote-<ver>-macos-arm64.dmg` / `.app.zip` | 内置独立 `tailscaled`（`/tmp/syremote-tailscaled.sock`）+ `TailRemote.app`，不干扰官方 Tailscale，主控/被控自由切换 |
| **Android (arm64 / armv7)** | Go (`tailscale v1.84.3` + `wireguard-go`) + Kotlin `VpnService` | `SyRemote-<ver>-android.apk` | **单 App 独立内置 VPN（免装官方 Tailscale）**、异步设备探测不卡顿、Wi-Fi/5G 切换自动重绑 WireGuard、全屏三态横竖屏切换 + 悬浮快捷键条 |
| **iOS (iPhone / iPad)** | SwiftUI + `WKWebView` + XcodeGen | `SyRemote-<ver>-ios-unsigned.ipa` | 无需 \$99 付费开发者账号，配合免费官方 Tailscale 入网；支持粘贴电脑控制链接、Headscale 自动同步（带 MagicDNS 后缀补全）与三态横竖屏切换 |

### 统一设计 & 安全与流量策略
- **多用户隔离 + 跨账号远程协助（v0.3.x 新增）**：支持账号注册/登录（可选邀请码）、一账号一独立 Headscale 分组（`autogroup:self`）、自助设备重命名与移除；支持 UU 远程风格 **9 位伙伴 ID + 6 位设备验证码** 跨账号临时点对点远程协助（默认 2 小时自动失效，可随时一键断开）。完整服务端升级与配置步骤见 **[部署与升级手册（docs/DEPLOY_AND_UPGRADE.md）](docs/DEPLOY_AND_UPGRADE.md)**。
- **UU 远程精致现代 UI**：桌面端采用 860×580 紧凑主从布局与「被控中」状态提示，移动端支持独立内置 VPN（Android）与横竖屏三态切换。
- **严格安全隔离**：桌面端主窗口与远控 Viewer 窗口权限严格隔离（Viewer 无任何 Tauri IPC）；四端均强制仅允许 `https`（`443`/`7443`）且不绕过 TLS 证书校验；前端零不安全 `innerHTML` 拼接；AuthKey 仅用于一次性注册，绝不写入本地配置。
- **直连免流量 + 200 MB 中转额度**：P2P 直连完全免费，仅经 DERP 中转时累计达到 200 MB 自动注销节点（客户端本地计费属于软约束，建议同步部署 Headscale 服务端 `derp.quota` 实现强校验）。

---

## 快速上手

> 📘 **Headscale 服务端部署、多用户 `acl.json` 配置与旧版平滑升级步骤**，请直接阅读：[部署与升级手册](docs/DEPLOY_AND_UPGRADE.md)。

### 1. Windows（单文件便携版）
1. 下载 `SyRemote-<version>-portable.exe`（首次启动一次 UAC 用于创建 Wintun 虚拟网卡，配置与日志保存在同级 `SyRemoteData/` 目录；若本机同时装了官方 Tailscale 服务，请先退出或停止官方服务以避免 Wintun GUID 冲突）。
2. 在「设置 → 高级」粘贴 Headscale 一次性邀请链接（支持电报机器人 / 微信龙虾格式自动解析），点击「立即加入网络」，或直接在「设置 → 账号」登录同步。
3. 通过左下角快捷开关或托盘菜单控制是否 **`允许被控`**，ACL 角色配置详见 [docs/acl-roles.md](docs/acl-roles.md)。
4. 检查到新版本后，Windows 便携版支持下载并校验 `SHA256SUMS.txt` 后原地替换重启；NSIS 安装版与 macOS 版点击更新会自动打开 GitHub Release 页面。

#### Windows 安装版的锁屏控制

在被控电脑上将安装版装到默认的 `Program Files\SyRemote` 目录，接入网络并开启「本机访问」。普通远控就绪后，打开「允许锁屏远程控制」，在本机完成管理员授权和确认。切换会断开已有的远控连接。重新连接后仍需在 Windows 登录界面完成身份验证。

- 仅本次有效。暂停网络、关闭本机访问或从托盘退出会停止临时服务。最小化到托盘仍在运行。重启后首次登录前不可用。
- 获授权的远端也可以操作管理员提示，请只向可信设备开放。TailRemote 可能保留防火墙规则和 Ctrl+Alt+Del 策略设置。
- 便携版保留普通远控。若已独立安装 TailRemote 服务，SyRemote 会拒绝覆盖。

### 2. macOS（Apple Silicon M 系列，未签名构建）
1. 下载 `SyRemote-<version>-macos-arm64.dmg`，拖入「应用程序」。
2. 首次打开前在终端执行一次去隔离属性：
   ```bash
   xattr -cr /Applications/SyRemote.app
   ```
3. 如需作为**被控端**，在「系统设置 → 隐私与安全性」中授予 **屏幕录制** 和 **辅助功能** 权限（仅做主控端无需授权）。

### 3. Android（独立单 App）
1. 直接下载安装 `SyRemote-<version>-android.apk`（无需安装官方 Tailscale App）。
2. 在底部「我的 → 连接与网络」粘贴 Headscale 一次性邀请链接并同意系统 VPN 授权，或登录账号自动接入，回到「设备」即可看到在线电脑卡片。
3. 点击电脑进入全屏远控，顶部悬浮条可一键切换 **`方向:横屏 / 竖屏 / 自动`**，并提供 `Esc`、`Tab`、`Win`、`Ctrl+C/V`、`Alt+Tab` 与软键盘。

### 4. iOS（免签侧载）
1. 在 App Store 安装免费的官方 Tailscale App 并连接你的 Headscale 服务器。
2. 使用 AltStore / SideStore / Sideloadly / TrollStore 侧载 `SyRemote-<version>-ios-unsigned.ipa`。
3. 打开 SyRemote，粘贴电脑端「复制控制链接」得到的地址，或在「我的 → 账号」登录同步设备；旧版管理员 API Key 同步位于「我的 → 高级」。

---

## 本地开发与 CI 构建

```bash
# 桌面端检查（前端语法 + Rust 单元测试 + Clippy）
npm run check

# 移动端 Go Tailscale 桥接单测
go -C mobile/go-tailscale test -v ./... && go -C mobile/go-tailscale vet ./...

# 下载锁定版本的桌面端 vendor（Windows）
npm run fetch-vendor
```

### Android 固定签名配置（支持无缝覆盖升级）
从 v0.4.7 起，只有版本标签构建发布 Android 安装包。CI 使用固定的 SyRemote 发布证书，验证 APK 的 v1、v2、v3 签名及证书 SHA-256。缺少密钥、签名失败或证书指纹不符时停止发布。分支和 PR 仅验证构建。

旧版本使用临时调试证书，无法直接覆盖升级到正式签名。若仍安装旧版，请先确认能重新登录，并备份必要的本地数据。卸载会清除应用数据。v0.4.7 起请使用同一发布证书。

- 证书 SHA-256 为 `765ced58a691d13750700a5c7af6b42d04afad31178733c165df82f5bef3bbdd`。
- GitHub Actions Secrets 需要 `ANDROID_KEYSTORE_BASE64`（PKCS12 文件的 Base64）、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS` 和 `ANDROID_KEY_PASSWORD`。
- 请离线备份密钥库和密码，分别保管。不要提交私钥。验证下载文件可用 `apksigner verify --min-sdk-version 23 --verbose --print-certs SyRemote-0.4.7-android.apk`。

---

## 许可证

SyRemote 以 `AGPL-3.0-only` 发布（源于 TailRemote）。内嵌 `tailscaled` / `tailscale.com` 为 `BSD-3-Clause`。第三方归属见 [NOTICE.md](NOTICE.md)。
