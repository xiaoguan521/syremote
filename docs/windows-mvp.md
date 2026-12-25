# Windows MVP 里程碑

## 已落地（骨架）

- [x] 核心逻辑与单元测试：`tailscale status --json` 解析、入网参数构建与 auth key 脱敏、双端口 serve 参数、设备探活 443→7443 fallback、配置存取（强制剥离密钥）、Windows 服务定义、host 进程生命周期
- [x] Electron 外壳：托盘、主窗口、入网表单、设备列表、内嵌 viewer 窗口、IPC 桥
- [x] NSIS 打包配置（perMachine）与安装器服务注册钩子（vendor 二进制就位时生效）
- [x] CI：Windows runner 上跑单元测试并打包安装包

## M1：真机验证内置守护进程（下一步，先做这个）

在 e490 上逐项验证，任何一项不过先停下来改设计：

- [ ] `scripts/fetch-vendor.ps1` 锁定 tailscale 版本、下载地址与 SHA-256（从官方发布渠道核对后填入，脚本默认 fail-closed）
- [ ] 以管理员权限注册 `SyRemoteNet` 服务：tailscaled 带独立 `--state`、`--socket`、`--tun=SyRemote` 能否正常起 Wintun 适配器
- [ ] 内置 CLI 带 `--socket=` 能否 `up --login-server <Headscale> --auth-key …` 入网，`status --json` 正常
- [ ] 与已装官方 Tailscale 共存时路由/DNS 是否冲突；冲突则定策略（提示卸载官方版 / 复用官方实例 / 互斥启动）
- [ ] `serve --https=443` 与 `--https=7443` 双入口同时生效，证书签发正常
- [ ] tailremote host（fork 构建）随包启动，另一台机器从设备列表点开能控制

## M2：可用版

- [ ] tailremote fork 构建流水线（Windows host 产物进 vendor，关官方更新源）
- [ ] 入网体验：二维码/链接导入预授权 key、入网状态机与错误提示、开机自启
- [ ] 设备列表：在线状态轮询、路径（直连/DERP/peer relay）显示、出口节点开关
- [ ] 卸载干净：停服务、删 serve 配置、清 state（保留可选）
- [ ] 安装包签名（自签起步，公司分发前换正式证书）

## M3：公司分发

- [ ] 静默安装与预置配置（login-server、hostname 规则、tag）
- [ ] OA 短时 token 鉴权、连接审计、按人撤销
- [ ] ACL/grants 模板与 Headscale 侧配套（DERP、节点过期、preauth 流程）
- [ ] 自动更新通道（签名校验、灰度、回滚）

## 验证纪律

- 每个里程碑在真 Windows 机器上端到端验证：装包 → 入网 → 另一台设备列表可见 → 点开控制 → 重启后自恢复 → 卸载干净。
- CI 绿只证明能编译打包，不证明服务、驱动、路由在真机上成立。
