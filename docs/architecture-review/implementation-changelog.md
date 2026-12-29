# 整改变更日志

## 第三轮复审修复（2026-12-29，依据 `GEMINI_REVIEW_3.md`）

### `syremote/syremote`
- `src-tauri/src/lib.rs`
  - **C01**：处理 `enforce_relay_quota_expiry`、`disconnect`、`logout`、`account_logout` 四处 `stop_serve()` 的 `Result`，记录失败但不跳过后续清理。
  - **C07**：`assist_update_config` 开启前先读取服务端原 `assist_enabled`，仅当从 `false` 变为 `true` 且本地启动失败时才补偿回退。
- `src-tauri/src/core/host.rs`
  - **C07**：抽取 `wait_child_bounded(child, timeout, require_success)`，托管子进程与备用 `cmd.arg("stop")` 均采用 3s 有界等待。
- `frontend/app.js`
  - **C05**：`findOwnedAccountDevice` 移除仅凭 DNS 推断归属的回退并校验公钥/`nodeKey`；`connectToDevice` 使用传入详情快照的 `publicKey`/`nodeKey` 校验目标是否被点击前替换。
  - **C06**：`loadAccountSession` 与 `account_list_devices` 增加 `contextEpoch` + 独立请求序号校验，`bumpDesktopContextEpoch()` 同步递增。
- `mobile/shared-web/app.js`
  - **C05**：`refreshIOSOrPWA` 保留 `deviceId`、`bindingGeneration`、`nodeKey`；`findVerifiedOwnedAccountDevice` 核对绑定代次与产品 ID 未变化。
- `mobile/android/app/src/main/java/com/xiaoguan521/syremote/MainActivity.kt`
  - **C08**：`vpnConsentLauncher` 仅在 `pendingAfterVpnPermission != null` 时才启动 `SyRemoteVpnService`。
- `frontend/tests/contracts.test.mjs` & `mobile/shared-web/tests/contracts.test.mjs`
  - 新增 C05（3 例）、C06（2 例）永久回归测试（共 26 项）。

### `headscale/headscale`
- `hscontrol/syremote/service.go`
  - **C02**：`AutoMigrate` 建部分唯一索引前检测存量重复有效绑定并返回 `errDuplicateActiveBinding` 冲突报告。
  - **C03**：新增 `isNodeRemoving()`，`UpdateAssistConfig` 拒绝在删除中节点开启接收协助（409 `DEVICE_REMOVING`）。
  - **C04**：`ListDevices` 与 `ensureProductBinding` 复核 `b.NodeKey` 与当前节点 `NodeKey` 一致性。
- `hscontrol/syremote/service_test.go`
  - 新增 `TestService_C02_AutoMigrateDetectsDuplicateActiveBindings`、`TestService_C03_DeletingNodeRejectsReEnableAssist`、`TestService_C04_NodeKeyMismatchDoesNotReturnBinding`。
