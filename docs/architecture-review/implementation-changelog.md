# 整改变更日志

## 第四轮复审修复（2026-12-29，依据 `GEMINI_REVIEW_4.md`）

### `headscale/headscale`
- `hscontrol/syremote/service.go`
  - **D02**：`GetAssistSelf` 拒绝移除中节点重建 `AssistDevice`；`ConnectAssist` 检查发起端和目标端移除状态，区分 `gorm.ErrRecordNotFound` 与数据库错误。
  - **D03**：新增 `isBindingKeyValid(storedKey, curKey)` 要求双方均非空且一致，统一用于 `ListDevices` 与 `ensureProductBinding`。
  - **D05**：`AutoMigrate` 重复绑定冲突报告限制最多展示前 10 个节点 ID。
- `hscontrol/syremote/service_test.go`
  - 新增 `TestService_D02_RemovingHelperCannotConnectAndGetAssistSelfDoesNotRecreate`、`TestService_D03_EmptyStoredNodeKeyDoesNotReturnBinding`。

### `syremote/syremote`
- `frontend/app.js`
  - **D01**：`btn-account-logout` 移除 `finally` 无条件退出，仅在正常返回或明确包含「已退出账号」时清空登录态，否则保留状态并重查会话。
  - **D01**：新增 `updateAssistConfigWithGuard()` 保护全部 5 处 `assist_update_config` 写请求，丢弃过期响应。
  - **D03**：`findOwnedAccountDevice` 在服务端有 `nodeKey` 而本地缺密钥时返回 `null`；`detail-delete-btn` 在确认后复核上下文代次、公钥、`deviceId`、`bindingGeneration`。
- `mobile/shared-web/app.js`
  - **D03**：`findVerifiedOwnedAccountDevice` 在确认期间 `deviceId` 或 `bindingGeneration` 消失/改变时返回 `null` 中止删除/重命名。
- `src-tauri/src/core/account.rs`
  - **D01**：`clear_session()` 返回 `Result<(), String>`，`NotFound` 视为已清理，其余错误透传。
  - **D03**：`AccountDeviceInfo` 补齐可选字段 `device_id`、`binding_generation`。
- `src-tauri/src/core/host.rs`
  - **D04**：`stop()` 中托管子进程 3s 超时后放回 `self.child = Some(child)` 保留重试句柄。
- `src-tauri/src/lib.rs`
  - **D04**：`ensure_serve()` 返回 `Result<(), String>`；`assist_update_config` 前态读取失败时中止开启。
  - **D01**：`account_logout` 检查 `clear_session()` 返回值。
- `frontend/tests/contracts.test.mjs` & `mobile/shared-web/tests/contracts.test.mjs`
  - 新增 D01（2 例）、D03（3 例）永久回归测试（共 31 项）。
