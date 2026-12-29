# 回归验证结果

更新时间：2026-12-29（`GEMINI_REVIEW.md` 复审修复后）

## 自动化验证结果

| 仓库 / 范围 | 命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| SyRemote JS 语法 | `node --check frontend/app.js && node --check mobile/shared-web/app.js` | 通过 | 桌面与移动共享 JS |
| SyRemote 契约测试 | `npm run test:contracts` | **通过（17 / 17）** | 桌面 7 项 + 移动 10 项，覆盖 R01～R06、R08、R10、R11、G02、G05、G06、G08 |
| SyRemote Rust 锁定测试 | `cargo test --locked --manifest-path src-tauri/Cargo.toml` | **通过（27 / 27）** | 含新增 `stop_without_child_or_exe_reports_stopped` |
| Headscale 产品与额度测试 | `go test -mod=readonly -count=1 ./hscontrol/syremote ./hscontrol/derp/quota` | **通过** | `syremote` 3.118s、`derp/quota` 2.307s（含新增 G01/G03/G07/G09 回归） |
| Headscale 策略测试 | `go test -mod=readonly -count=1 ./hscontrol/state -run TestAssistPolicyOverlay` | **通过** | 0.713s（定向 TCP 443/7443 + UDP） |
| TailRemote Node 测试 | `node --test tests/*.test.mjs` | 通过（55 / 55） | 上轮结果，本轮未改动该仓库 |

## 未验证范围与残留风险

1. **R07 跨账号协助端到端断开**：TailRemote 未改造，授权 ID → 活动会话 → 终止回执未联调；UDP 仍为 `1..65535`。
2. **R09 数据库唯一索引与 PostgreSQL**：尚未添加有效绑定唯一索引与换绑代次递增逻辑；本机无 `postgres` 服务端二进制，无法运行 PostgreSQL 迁移测试。
3. **R10 底层三态通道**：桌面 `core/tailscale.rs` 与 Android `bridge.go` 仍用 `bool` 表达直连。
4. **四端真机验收**：未在真实 Windows / macOS / Android / iOS 设备验证 VPN 授权、切网、媒体会话、外部浏览器窗口关闭及像素渲染。
5. **未推送远端**：按 `GEMINI_REVIEW.md` 要求，本轮所有修改仅保留在本地，未执行 `git push`。
