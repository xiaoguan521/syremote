# 回归验证结果

更新时间：2026-12-29（`GEMINI_REVIEW_3.md` 第三轮复审修复后）

## 本地自动化验证结果

| 仓库 / 范围 | 命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| SyRemote JS 语法 | `node --check frontend/app.js && node --check mobile/shared-web/app.js` | **通过** | 桌面 + 移动 |
| SyRemote 契约测试 | `npm run test:contracts` | **通过（26 / 26）** | 桌面 13 项 + 移动 13 项（含新增 C05/C06 回归） |
| SyRemote Rust 测试 | `cargo test --locked --offline --manifest-path src-tauri/Cargo.toml` | **通过** | 含 C01/C07 改动 |
| SyRemote Rust Clippy | `cargo clippy --locked --offline --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` | **通过** | exit code 0（C01 修复） |
| Headscale 产品与额度 | `go test -mod=readonly -count=1 ./hscontrol/syremote ./hscontrol/derp/quota` | **通过** | `syremote` 1.383s、`derp/quota` 0.559s（含 C02/C03/C04 回归） |
| Headscale 策略测试 | `go test -mod=readonly -count=1 ./hscontrol/state -run TestAssistPolicyOverlay` | **通过** | 0.738s |
| TailRemote Node 测试 | `node --test tests/*.test.mjs` | 通过（55 / 55） | 未改动 |

## 未验证项与残留限制

1. **C08 Android 真机**：`vpnConsentLauncher` 取消顺序已在代码层修正，仍需真机验证权限框内退出/拒绝与排队取消。
2. **C07 故障注入**：备用 `stop` 命令长期挂起、并发开启/关闭竞争尚未在真实进程上注入验证。
3. **C09 / B03 延续项**：桌面 `assist_connect` 直接打开前的占用确认、R07 TailRemote 端到端会话终止回执与 UDP 范围收窄、R09 PostgreSQL 唯一索引/迁移测试（本机无 `postgres` 服务端二进制）、R10 底层三态通道与统一额度源仍待后续完成。
