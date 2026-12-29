# 整改实施进度跟踪

更新时间：2026-12-29（含 `GEMINI_REVIEW_3.md` 第三轮复审修复）

## C01～C09 第三轮复审整改追踪表

| 编号 | 级别 | 主题 | 状态 | 修改位置 | 永久回归用例 |
| --- | --- | --- | --- | --- | --- |
| C01 | P0 | `stop_serve()` 返回 `Result` 后 4 个调用点未处理导致 Clippy/Windows CI 失败 | 已修复 | `src-tauri/src/lib.rs`（额度耗尽、暂停网络、退出网络、退出账号并断开网络均继续执行全部必要清理并记录/返回错误） | `cargo clippy --locked --offline --all-targets -- -D warnings` |
| C02 | P0 | 存量重复有效绑定导致 `AutoMigrate` 创建部分唯一索引失败（SQLite 2067） | 已修复 | `headscale/hscontrol/syremote/service.go`（建索引前先只读检测重复有效绑定，输出脱敏冲突报告并返回 `errDuplicateActiveBinding`，绝不静默删除或忽略错误） | `TestService_C02_AutoMigrateDetectsDuplicateActiveBindings` |
| C03 | P0 | 删除失败后已标记移除的节点仍能重新开启接收协助 | 已修复 | `headscale/hscontrol/syremote/service.go`（新增 `isNodeRemoving()`，`UpdateAssistConfig` 开启协助时返回 409 `DEVICE_REMOVING`） | `TestService_C03_DeletingNodeRejectsReEnableAssist` |
| C04 | P0 | 绑定行 `node_key` 与当前节点不一致仍返回原设备身份和代次 | 已修复 | `headscale/hscontrol/syremote/service.go`（`ListDevices` 与 `ensureProductBinding` 复核 `b.NodeKey` 与 `n.NodeKey()` 一致性） | `TestService_C04_NodeKeyMismatchDoesNotReturnBinding` |
| C05 | P0 | 桌面点击前替换、桌面管理身份错配、iOS 确认期间换绑 | 已修复 | `frontend/app.js`（`connectToDevice` 使用详情快照身份、`findOwnedAccountDevice` 去掉 DNS 回退并校验公钥）；`mobile/shared-web/app.js`（保留并核对 `deviceId`/`bindingGeneration`） | 桌面 2 例 + iOS 1 例永久契约测试 |
| C06 | P0 | 桌面退出/切换后旧 `account_get_session` 或 `account_list_devices` 回写 | 已修复 | `frontend/app.js`（`loadAccountSession` 与 `account_list_devices` 绑定 `contextEpoch` + 独立请求序号，`bumpDesktopContextEpoch()` 一并递增） | 桌面 2 例永久契约测试 |
| C07 | P0 | 补偿范围与备用停止命令超时 | 已修复（代码层，故障注入待验） | `src-tauri/src/lib.rs`（`assist_update_config` 仅当 `prev_assist_enabled == Some(false)` 时补偿回退）；`src-tauri/src/core/host.rs`（`wait_child_bounded` 同时覆盖托管子进程与备用 `cmd.arg("stop")` 3s 超时） | `cargo test --locked --offline` + `clippy` |
| C08 | P1 | Android 取消后权限回调仍先 `startVpnService()` | 已修复（代码层，真机待验） | `MainActivity.kt`（先检查 `pendingAfterVpnPermission != null`，仅在有效操作时才启动 VPN 服务） | 待 Android 真机验证 |
| C09 | P1 | 桌面 `assist_connect` 占用确认与 B03（R07/R09/R10） | 待后续跨仓/真机阶段 | 维持记录，不虚报完成 | 待联调 |

## 前两轮历史保留

- 第一轮（G01～G10）与第二轮（A01～A07、B01～B03）改动均已保留在主线，并纳入上述永久回归测试。
