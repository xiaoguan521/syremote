# 回归验证结果

更新时间：2026-12-29（`GEMINI_REVIEW_4.md` 第四轮复审修复后）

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
