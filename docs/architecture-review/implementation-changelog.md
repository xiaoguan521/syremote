# 整改变更日志

## 第二轮复审修复（2026-12-29，依据 `GEMINI_REVIEW_2.md`）

### `headscale/headscale`
- `hscontrol/syremote/service.go`
  - **A03**：`DeleteDevice` 通过现存绑定定位并持久化 `ProductDevice.RemovedAt` 墓碑（含未建档节点）；`ListDevices` 预查已移除墓碑阻止重新建档。
  - **A04**：`DeleteDevice` 改为事务提交后先 `reloadActiveGrants()`，失败即返回，不再用旧快照刷新策略或删节点；`NODE_NOT_FOUND` 重试也执行幂等缓存收尾。
  - **A05**：`AutoMigrate` 增加部分唯一索引 `idx_syremote_active_node_binding`；`ListDevices` 遇查询失败/归属冲突/已移除均置 `skipBindNodeIDs` 禁回退；`ensureProductBinding` 命中现存绑定时复核产品归属与移除态。
- `hscontrol/syremote/service_test.go`
  - 新增 `TestService_A03_DeleteUnboundNodeFailureNeverRebinds`、`TestService_A04_ReloadFailureOnDeleteCanRecoverByRetry`、`TestService_A05_OwnershipConflictNeverReturnsBinding`。
  - 修正 `TestService_MultiUserAndRemoteAssistFlow` 中 `refreshCount` 断言为相对增量。

### `syremote/syremote`
- `mobile/shared-web/app.js`
  - **A01**：新增 `findVerifiedOwnedAccountDevice()` 严格核验 `id` + 服务器 + 公钥/`nodeKey`；详情页及 `DELETE`/`PATCH` 提交前均二次核验。
  - **A07**：iOS 探测分支保留真实 `pr.activeSessions`，不再丢弃占用信息。
  - **B01**：Android 入网优先调用 `enrollWithOp(opId, ...)`。
- `mobile/android/app/src/main/java/com/xiaoguan521/syremote/MainActivity.kt`
  - **B01**：新增 `enrollWithOp` 与 `@Volatile activeEnrollOpId`，在权限回调和后台队列执行前二次核对。
- `frontend/app.js`
  - **A02**：`connectToDevice` 在确认前固定 `expectedPubKey` 与 `contextEpoch`，确认等待期纳入 `connectingIds`，返回后复核存在性、可达性与身份。
  - **A06**：新增 `contextEpoch`、`assistSelfSeq` 与 `bumpDesktopContextEpoch()`，防旧账号/乱序 `assist_get_self` 覆盖当前账号。
- `src-tauri/src/lib.rs` & `src-tauri/src/core/host.rs`
  - **B02**：`stop_serve()` 返回 `Result` 并透传错误；`assist_update_config` 本机启动失败时尽力补偿回退服务端开关；`host.rs` `stop()` 改为 3s 有界轮询等待。
- `frontend/tests/contracts.test.mjs` & `mobile/shared-web/tests/contracts.test.mjs`
  - 新增 A01、A02、A06、A07 永久回归测试（共 21 项）。
