# SyRemote

把组网和远程桌面合并成一个应用：**便携版为主**，一个 exe 双击即用，不装软件、只看一个界面、只更新一套。

- 内置 Tailscale 守护进程（tailscaled，未改动，BSD-3），便携模式下随应用以子进程运行（需管理员权限建虚拟网卡，启动时一次 UAC），连接自建 Headscale 控制面；数据在 exe 旁的 `SyRemoteData` 目录，拷走 exe 带上这个目录即迁移
- 内置 tailremote host（AGPL-3.0，见 LICENSE 与 NOTICE），被控端开箱即用
- 设备列表、远程控制、出口节点都在同一个界面里，viewer 内嵌，不用开浏览器输地址和端口
- Windows 先行，macOS / Linux 随后

## 为什么合并

tailremote + Tailscale 分开装的痛点：两个安装包、两次登录、两套更新、排障分不清是哪一层、地址带端口、设备发现依赖官方控制面假设。SyRemote 把这些收进一个产品：

| | 分开装 | SyRemote |
|---|---|---|
| 安装 | Tailscale + tailremote 两个包 | 一个便携 exe，启动时一次 UAC；另有可选 NSIS 安装包（注册系统服务） |
| 入网 | 手动 `tailscale up --login-server …` | 界面里填控制服务器 + 预授权 key |
| 入口 | `https://机器:7443` | 设备列表点一下，内嵌 viewer |
| 发现 | 依赖 CertDomains，Headscale 下常失效 | 内置守护进程状态 + 双端口探活（443 优先，7443 兼容） |
| 更新 | 两套，fork 版还会被官方更新覆盖 | 一套自己的更新通道 |

## 架构一句话

合并的是分发、界面、账号和更新，不是进程：便携模式下组网守护进程是外壳的子进程（独立 state 与 socket，不碰已有官方 Tailscale，退出应用即停），可选安装包模式下以 Windows 服务 `SyRemoteNet` 常驻；tailremote host 在用户会话运行（采集与注入需要），外壳负责入网、设备发现和内嵌 viewer。详见 [docs/architecture.md](docs/architecture.md)。

## 状态

Windows MVP 已落地：核心逻辑（状态解析、入网参数、双端口 serve、设备探活、服务定义、host 生命周期）有单元测试，vendor 二进制锁定版本+哈希自动拉取，CI 打包便携 exe（主）与 NSIS 安装包（辅）。下一步里程碑见 [docs/windows-mvp.md](docs/windows-mvp.md)，第一件事是在真 Windows 机器上验证内置守护进程服务与 Wintun 适配器。

## 开发与运行

```bash
npm install          # 安装 Electron 与打包依赖
npm run fetch-vendor # 自动下载并校验锁定的 Tailscale & TailRemote 依赖二进制
npm test             # 运行单元测试
npm run check        # 代码语法检查与测试套件校验
npm start            # 启动 Electron 应用外壳
npm run dist:win     # 打包便携 exe + zip（主形态）
npm run dist:installer # 打包 NSIS 安装包（可选，注册系统服务）
```

vendor 二进制（`tailscaled.exe` / `tailscale.exe` / `wintun.dll` / `TailRemote.exe`）按固定版本与 SHA-256 哈希校验下载，由 `scripts/fetch-vendor.js`（跨平台 Node.js）及 `scripts/fetch-vendor.ps1`（Windows PowerShell）负责提取和放置。

SyRemote 0.1.1 使用我们 fork 的 **TailRemote v2.5.0-syremote.1**，保留内置 Tailscale 连接、443/7443 入口和关闭官方自动更新的适配。下载源为 [xiaoguan521/tailremote](https://github.com/xiaoguan521/tailremote/releases/tag/v2.5.0-syremote.1)；两个下载脚本同步固定同一发布包的 SHA-256。内置 Tailscale 使用官方 1.106.6 二进制。

## 许可证

SyRemote 以 AGPL-3.0 发布（源于 tailremote）。内置 tailscaled 为 BSD-3-Clause，未改动分发。归属说明见 [NOTICE.md](NOTICE.md)。
