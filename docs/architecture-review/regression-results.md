# 回归验证结果

更新时间：2026-12-29（`GEMINI_REVIEW_2.md` 第二轮复审修复后）

## 自动化验证结果

| 仓库 / 范围 | 命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| SyRemote JS 语法 | `node --check frontend/app.js && node --check mobile/shared-web/app.js` | 通过 | 桌面与移动共享 JS |
| SyRemote 契约测试 | `npm run test:contracts` | **通过（21 / 21）** | 桌面 9 项 + 移动 12 项，新增 A01、A02、A06、A07 永久回归 |
| SyRemote Rust 锁定测试 | `cargo test --locked --offline --manifest-path src-tauri/Cargo.toml` | **通过** | 含 B02 `stop_serve` / 补偿 / 有界等待改动 |
| Headscale 产品与额度 | `go test -mod=readonly -count=1 ./hscontrol/syremote ./hscontrol/derp/quota` | **通过** | `syremote` 1.344s、`derp/quota` 0.505s（含 A03/A04/A05 回归） |
| Headscale 策略测试 | `go test -mod=readonly -count=1 ./hscontrol/state -run TestAssistPolicyOverlay` | **通过** | 0.713s |
| TailRemote Node 测试 | `node --test tests/*.test.mjs` | 通过（55 / 55） | 未改动 |

## 未验证范围与限制

1. **Android 原生 `enrollWithOp`（B01）**：需在 Android 构建环境与真机验证权限拒绝、后台排队取消、重复点击。
2. **桌面端原生进程与 `stop_serve` 故障注入（B02）**：未在真实进程上模拟 `kill` 超时与 `tailscale serve off` 非零退出。
3. **PostgreSQL 部分唯一索引与迁移**：本机无 `postgres` 服务端二进制，未在 PostgreSQL 上实测 `idx_syremote_active_node_binding`。
4. **R07 / R10 延续项**：TailRemote 端到端会话终止回执、UDP 范围收窄、Rust/Go 底层三态通道与统一额度执行源仍待后续迭代。
5. **未推送远端**：本轮修改保留在本地。
