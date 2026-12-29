# 回归验证结果

更新时间：2026-12-29

## 自动化验证汇总

| 仓库 / 范围 | 命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| SyRemote 前端语法 | `node --check frontend/app.js && node --check mobile/shared-web/app.js` | 通过 | 桌面与移动共享 JS |
| SyRemote 契约测试 | `node --test frontend/tests/contracts.test.mjs mobile/shared-web/tests/contracts.test.mjs` | 通过（11 / 11） | 覆盖 R01～R05、R08、R10、R11 |
| SyRemote Rust 锁定测试 | `cargo test --locked --manifest-path src-tauri/Cargo.toml` | 通过（26 / 26） | R13 锁文件修复后通过 |
| Headscale 产品/额度/策略 | `go test ./hscontrol/syremote/... ./hscontrol/derp/quota/... && go test ./hscontrol/state -run 'TestAssistPolicyOverlay'` | 通过 | 覆盖 R07 定向 ACL、R08 幂等撤销、R09 追加式迁移 |
| TailRemote Node 测试 | `node --test tests/*.test.mjs` | 通过（55 / 55） | 无源码改动 |

## 未验证环境与限制（须后续补测）

1. **PostgreSQL 迁移测试**：本机未安装 `postgres` 服务端二进制（`initdb` 报告找不到 `postgres`），`hscontrol/db` 的 PostgreSQL 子用例未能运行。
2. **Android APK / Go AAR 真机**：未构建完整 APK 或在真机验证 VPN 权限拒绝/恢复、内置节点自动入网、浮条与返回键。
3. **iOS 真机 / Xcode 构建**：未在 XcodeGen + 真机验证 `openRemoteViewer`、`openTailscaleApp` 与外部 Tailscale 联动。
4. **Windows 真机**：未验证 Windows Job Object、外部浏览器查看器在退出/额度耗尽时的会话关闭。
5. **端到端媒体会话撤销**：`R07` 已完成网络策略层收窄，但 TailRemote 宿主的授权 ID → 活动会话强制终止回执仍待跨仓协议联调与双会话真机实测。
6. **四端实际像素渲染截图检查**：本次完成 DOM/代码核对与文案/硬编码修正，未在真实桌面/移动设备进行全量视觉回归截图。
