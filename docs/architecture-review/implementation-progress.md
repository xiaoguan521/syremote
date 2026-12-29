# 整改实施进度跟踪

更新时间：2026-12-29（含 `GEMINI_REVIEW_2.md` 第二轮复审修复）

## A01～A07 & B01～B03 整改追踪表

| 编号 | 级别 | 主题 | 状态 | 修改位置 | 永久回归用例 |
| --- | --- | --- | --- | --- | --- |
| A01 | P0 | Android 在不同身份设备上显示删除/重命名入口 | 已修复 | `mobile/shared-web/app.js`：`findVerifiedOwnedAccountDevice()` 严格校验 ID + 服务器 + 公钥/nodeKey；提交 DELETE/PATCH 前再次核对 | `A01: Android hides delete/rename when local node publicKey conflicts with account nodeKey` |
| A02 | P0 | 桌面确认弹窗期间同 ID 替换成不同公钥的节点 | 已修复 | `frontend/app.js`：`connectToDevice` 确认前固定 `expectedPubKey` + `contextEpoch`，确认期纳入 `connectingIds`，返回后二次核对身份 | `A02: connectToDevice stops if same ID is replaced by a different node publicKey during confirmAction` |
| A03 | P0 | 删除从未建档的节点失败，首次读列表又创建绑定 | 已修复 | `headscale/hscontrol/syremote/service.go`：`DeleteDevice` 通过现存绑定定位并写入已移除墓碑 `ProductDevice.RemovedAt`；`ListDevices` 预查已移除墓碑阻止建档 | `TestService_A03_DeleteUnboundNodeFailureNeverRebinds` |
| A04 | P0 | 缓存重载失败后节点已删除，重试无法清除旧授权对 | 已修复 | `headscale/hscontrol/syremote/service.go`：`DeleteDevice` 先重载授权缓存，失败立即返回（不发旧快照/不删节点）；`NODE_NOT_FOUND` 重试也执行幂等缓存收尾 | `TestService_A04_ReloadFailureOnDeleteCanRecoverByRetry` |
| A05 | P0 | 批量查询判定归属不符，回退函数又返回同一绑定 | 已修复 | `headscale/hscontrol/syremote/service.go`：`AutoMigrate` 加部分唯一索引 `idx_syremote_active_node_binding`；`ListDevices` 冲突/失败进 `skipBindNodeIDs` 禁回退；`ensureProductBinding` 复核归属与移除态 | `TestService_A05_OwnershipConflictNeverReturnsBinding` |
| A06 | P0 | 桌面旧账号的 `assist_get_self` 响应覆盖当前账号 | 已修复 | `frontend/app.js`：引入 `contextEpoch`、`assistSelfSeq` 与 `bumpDesktopContextEpoch()`，登录/退出递增并丢弃过期响应 | `A06: stale assist_get_self response from account A must not overwrite account B` |
| A07 | P1 | iOS 协助探测丢弃 `activeSessions`，有人使用时取消仍打开 | 已修复（移动端）；桌面协助弹窗待原生确认 | `mobile/shared-web/app.js`：保留探测返回的 `pr.activeSessions` 真实值 | `A07: iOS assist probe preserves activeSessions and respects cancel confirmation` |
| B01 | P1 | Android 取消只清掉待授权回调，后台排队仍可能入网 | 已修复（代码层，真机待验） | `MainActivity.kt`：新增 `enrollWithOp` 与 `@Volatile activeEnrollOpId`，权限回调与后台执行前二次核对；`mobile/shared-web/app.js` 接入 | 需真机/Android 编译验证 |
| B02 | P0 | `stop_serve` 吞错误、开启失败无补偿、停止无超时 | 已修复（代码层，故障注入待验） | `src-tauri/src/lib.rs`：`stop_serve` 返回 `Result` 并透传失败；`assist_update_config` 本地启动失败时尽力补偿回退服务端开关；`host.rs` `stop()` 3s 有界等待 | `cargo test --locked --offline` |
| B03 | - | R07 端到端会话终止回执、R09 换绑 UI/PostgreSQL、R10 三态通道与统一额度 | 保留待后续迭代 | 延续 `final-plan.md` 与 `GEMINI_REVIEW_2.md` 说明 | - |

## 总体状态分层

- **代码已完成 + 自动化测试通过**：A01～A06、A07（iOS/共享页）、G01～G06、G08、G10、R01～R06、R08、R11～R13。
- **代码已完成 + 待真机/故障注入验证**：B01（Android `enrollWithOp`）、B02（`stop_serve`/补偿/有界等待）、A07 桌面端直接协助占用确认。
- **未交付架构范围**：R07（TailRemote 会话终止回执与 UDP 收窄）、R09（PostgreSQL 迁移与换绑 UI）、R10（Rust/Go 底层 `isDirect` 三态与单一额度执行源）。
