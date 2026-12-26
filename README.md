# SyRemote (Rust + Tauri v2)

把组网与远程桌面合并成**一个单文件便携包**：所有要参与的电脑都装这一个 `SyRemote-<version>-portable.exe`，双击入网，**谁控制谁靠本机开关和 Headscale ACL 定**。

- **Rust + Tauri v2 原生外壳**：摆脱 Electron 臃肿运行时，体积大幅缩小、内存占用极低，使用系统原生 WebView2。
- **内置独立组网守护进程**：打包锁定版本的 `tailscaled`（BSD-3-Clause）与 `tailscale` CLI，使用独立 Named Pipe（`\\.\pipe\SyRemote\tailscaled`）和 `SyRemoteData` 数据目录，不干扰系统已有官方 Tailscale。
- **内置 TailRemote Host**：集成自维护的 [`xiaoguan521/tailremote`](https://github.com/xiaoguan521/tailremote)（已移除官方自动更新），通过本机开关与系统托盘随时一键启停被控服务。
- **安全隔离的内嵌 Viewer**：远程桌面在独立 Tauri WebView 窗口打开，严格限制为已知 tailnet 设备的 `https`（443/7443）源，不开放任何 Tauri IPC 权限，不绕过 TLS 证书校验。
- **系统托盘 + 自动更新**：常驻托盘快捷切换被控开关、刷新设备与检查更新；支持便携单文件版 SHA-256 校验原地自更新，以及 NSIS 安装版 Tauri Updater 自动更新。
- **直连免流量 + 200 MB 中转额度**：P2P 直连不计费，DERP 中转累计达 200 MB 自动关闭远控并注销节点（可配合 Headscale `derp.quota` 服务端强制执行）。

## 使用流程

1. 所有参与电脑下载并运行同一份 `SyRemote-<version>-portable.exe`（首次启动一次 UAC 用于创建 `SyRemote` Wintun 虚拟网卡，数据保存在 exe 同级 `SyRemoteData` 目录）。
2. 在「入网与更新」中粘贴 Headscale 电报机器人或微信龙虾生成的一次性邀请链接（自动解析服务器、Key、设备名），点击「加入网络」。
3. 在每台电脑上通过顶栏胶囊或托盘菜单决定是否开启 **`允许被控`**，并结合 Headscale ACL 标签精细控制谁能控制谁（详见 [docs/acl-roles.md](docs/acl-roles.md)）。

## 开发与构建

```bash
# 1. 下载并校验锁定的 vendor 二进制（Tailscale 1.106.6 + TailRemote v2.5.0-syremote.2）
npm run fetch-vendor

# 2. 运行 Rust 单元测试与 Clippy 静态检查
npm run check

# 3. 安装 Tauri CLI 并打包（Windows）
npm ci
npm run build
pwsh ./scripts/build-portable.ps1
```

构建产物位于 `dist/`：
- `SyRemote-<version>-portable.exe`（单文件便携版，主形态）
- `SyRemote-<version>-windows-x64-portable.zip`（绿色解压版）
- `SyRemote_<version>_x64-setup.exe`（可选 NSIS 安装版）
- `SHA256SUMS.txt`（便携版自动更新校验清单）

## 许可证

SyRemote 以 AGPL-3.0-only 发布（源于 tailremote）。内置 tailscaled 为 BSD-3-Clause，未改动分发。归属说明见 [NOTICE.md](NOTICE.md)。
