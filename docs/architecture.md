# SyRemote 架构

> 本文保留早期架构设计背景。当前目标架构见[评审最终方案](architecture-review/final-plan.md)，与现有实现的差异见[三仓对照](architecture-review/L11-implementation-map.md)。

## 目标形态

一个便携 exe、一个托盘图标、一个窗口。用户不需要知道 Tailscale 和 tailremote 的存在。NSIS 安装包为可选形态（系统服务常驻），不是主线。

```
┌─────────────────────────────────────────────────┐
│ SyRemote 外壳（用户会话，Electron）               │
│  设备列表 · 入网表单 · 内嵌 viewer · 托盘        │
│  管理 host 进程，调用内置 CLI（专用 socket）      │
├──────────────────┬──────────────────────────────┤
│ tailremote host  │ tailscaled（系统服务）        │
│ 用户会话进程      │ SyRemoteNet 服务，独立 state  │
│ 采集/编码/注入    │ WireGuard + MagicDNS + Serve │
│ 127.0.0.1:17581  │ TUN 适配器 SyRemote           │
└──────────────────┴──────────────────────────────┘
          │                        │
          └──── Headscale 控制面 ───┘
               （自建，0.30+ 节点证书）
```

合并的是分发、界面、账号、更新；进程分开是操作系统要求：守护进程要管理员权限建 TUN（便携版启动时一次 UAC，退出即停，不注册服务、不留系统痕迹；数据在 exe 旁 SyRemoteData），采集注入要在用户会话。强行单进程做不到，也不该做。

## 关键决策

### 1. 内置守护进程与官方 Tailscale 隔离

- 服务名 `SyRemoteNet`，state 在 `%ProgramData%\SyRemote\state`，LocalAPI socket 为专用命名管道，外壳所有 CLI 调用都带 `--socket=`。
- 检测到已有官方 Tailscale 时不接管、不冲突：两套 TUN/DNS 同时跑会互相吞流量（已有实测教训），MVP 策略是内置守护进程独立运行并在界面提示，迁移/复用官方实例作为后续里程碑单独验证。
- tailscaled 未改动分发（BSD-3），版本锁定，随 SyRemote 更新通道升级；不跟随官方自动更新。

### 2. 入口双端口

host 后端在 `127.0.0.1:17581`，通过 `tailscale serve` 暴露：

- **443**：主入口，裸域名 `https://<机器>.<base_domain>`，内嵌 viewer 和分享链接用它
- **7443**：兼容入口，官方 tailremote 客户端和第三方安卓客户端探活写死这个端口

设备探活先 443 后 7443，混合舰队互通。443 被其他应用占用时降级 7443，不阻断 host 启动。证书由 Headscale 0.30+ 节点证书（ACME DNS-01）签发，CertDomains 下发后 Serve HTTPS 可用，这条链路已在自建 Headscale 上验证。

### 3. 鉴权分层

- 入网：预授权 key 一次性使用，只经 CLI 参数传递，永不落盘（配置模块强制剥离，日志脱敏）。
- 远程访问：MVP 靠 tailnet 成员身份 + Serve 身份头；后续接 OA 短时一次性 token，按人撤销与审计。
- ACL：Headscale grants 只放行需要的 `tcp:443,7443` 与 WebRTC `udp:*`，默认拒绝。

### 4. 更新

自己的更新通道，tailremote 官方更新源必须切断（否则 fork 改造会被官方版覆盖）。安装包签名与更新签名在公司分发里程碑统一做。

## 平台路线

| 平台 | 守护进程形态 | 主要风险 |
|---|---|---|
| Windows（先行） | Windows 服务 + Wintun | 服务注册、驱动、与官方版共存 |
| macOS | 特权 helper（SMAppService）+ utun，避开 Network Extension 授权 | 公证、helper 升级、DNS 冲突 |
| Linux | systemd unit | 发行版差异小，最容易 |
| Android / iOS | VpnService / Network Extension | 授权与上架门槛，单独评估 |

## 不做什么

- 不改 tailscaled 源码（保持未改动分发，升级成本最低）
- 不做公网中继的零安装浏览器控制（控制端需装 SyRemote 或先入网；公网中继是另一个量级）
- 不在 MVP 里做 plugNMeet 内嵌（先把独立应用跑通，会议集成复用同一套入网与 host）
