# 回归验证结果

## 2026-12-29 · SyRemote v0.4.5

| 范围 | 已完成的本地检查 |
| --- | --- |
| SyRemote | `npm run check`，60 项前端测试、34 项 Rust 测试及严格 Clippy |
| Android | Go 真后端空配置冷启动、重复初始化、状态查询、重连测试，`go test -race` 和 `go vet`。关闭 CGO 交叉编译 Android arm、arm64。使用当前 gobind 接口在隔离工程中编译 Kotlin 和 Java |
| macOS | AppleScript 编译、plist 转换和路径引号测试。模拟 launchctl 和 CLI，覆盖成功、启动失败、套接字失败、用户授权失败 |
| iOS | iOS 16 目标 Swift 类型检查、Info.plist 校验和前端桥接测试 |
| Headscale | 全仓 golangci-lint 零问题，账号、发码和额度竞态测试，协助策略测试，隔离 PostgreSQL 迁移与备份恢复检查 |

### 真机验收步骤

1. Android 清空测试账号的入网状态后登录，首次授权时选择拒绝，确认不会循环弹窗。点击「授权并接入网络」后允许连接，拒绝通知仍应能连接。撤销 VPN 后检查状态，再接入相同网络。
2. macOS 在应用程序目录启动，先取消管理员弹窗再重试。确认 `launchctl print system/com.xiaoguan521.syremote.tailscaled` 显示运行，设备页恢复。若失败，核对界面提示和 `/var/log/syremote-tailscaled.log`。开启本机访问后分别测试屏幕录制与辅助功能。
3. iOS 在设备页打开官方 Tailscale，连接同一网络并完成系统授权，切回后确认自动检测。连接局域网主机时测试本地网络拒绝、设置恢复和重连。

本地未生成完整 Android AAR 或签名安装包，未执行真实提权、系统授权、VPN 接管或跨设备媒体测试。以下为历史记录。

## 本地自动化验证结果

| 仓库 / 范围 | 命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| SyRemote JS 语法 | `node --check frontend/app.js && node --check mobile/shared-web/app.js` | **通过** | 桌面 + 移动 |
| SyRemote 契约测试 | `npm run test:contracts` | **通过（31 / 31）** | 桌面 17 项 + 移动 14 项（含新增 D01/D03 回归） |
| SyRemote Rust 测试 | `cargo test --locked --offline --manifest-path src-tauri/Cargo.toml` | **通过** | 含 D01/D03/D04 改动 |
| SyRemote Rust Clippy | `cargo clippy --locked --offline --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` | **通过** | exit code 0（1.92s） |
| Headscale 产品与额度 | `go test -mod=readonly -count=1 ./hscontrol/syremote ./hscontrol/derp/quota` | **通过** | `syremote` 1.486s、`derp/quota` 0.540s（含 D02/D03/D05） |
| Headscale 策略测试 | `go test -mod=readonly -count=1 ./hscontrol/state -run TestAssistPolicyOverlay` | **通过** | 0.717s |
| TailRemote Node 测试 | `node --test tests/*.test.mjs` | 通过（55 / 55） | 未改动 |

## 未验证范围与残留限制

1. **D04 原生进程故障注入**：尚未在真实进程上验证托管子进程/备用 `stop` 命令超时与 `ensure_serve` 全部失败分支。
2. **D05 PostgreSQL 升级实测**：本机无 `postgres` 服务端二进制，冲突库恢复步骤仅在 SQLite 验证。
3. **D06**：Android 授权回调并发槽位、桌面 `assist_connect` 直接打开前占用确认、R07 TailRemote 端到端会话终止回执与 UDP 收窄、R10 底层三态通道与统一额度源仍待后续完成。
4. **未推送远端**：当前修复保留在本地。
