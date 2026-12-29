# 整改实施进度跟踪

## 2026-12-29 · SyRemote v0.4.5

SyRemote v0.4.5 修复了 Android 启动死锁、VPN 重建、macOS 网络启动与设备页错误提示，并补充 iOS 外部 VPN 和本地网络权限入口。Headscale 配套整理见 `1b645d49`。本机验证已完成，系统弹窗、建立真实隧道和跨设备远控仍待实机验收。详见 [回归验证结果](regression-results.md)。

历史复审中的策略撤销与媒体断开分别验收。现有测试验证授权与策略变化，既有媒体流断开和生产环境中转额度仍需独立验证。

## D01～D06 第四轮复审整改追踪表

| 编号 | 级别 | 主题 | 状态 | 修改位置 | 永久回归用例 / 验证 |
| --- | --- | --- | --- | --- | --- |
| D01 | P0 | `account_logout` IPC 拒绝误退 UI、`assist_update_config` 晚到回写、`clear_session` 忽略磁盘错误 | 已修复 | `frontend/app.js`（仅正常返回或含「已退出账号」才清空 UI，新增 `updateAssistConfigWithGuard` 覆盖 5 处写请求）；`src-tauri/src/core/account.rs`（`clear_session` 返回 `Result` 区分 `NotFound`）；`src-tauri/src/lib.rs` | 桌面 2 例 D01 契约测试 + `cargo test --locked --offline` + `clippy` |
| D02 | P0 | 移除中的发起设备仍可发起协助、`GetAssistSelf` 重建协助行、`ConnectAssist` 吞目标账号查询错误 | 已修复 | `headscale/hscontrol/syremote/service.go`（`GetAssistSelf` 拒绝移除中节点重建；`ConnectAssist` 校验发起端和目标端移除状态，区分 `ErrRecordNotFound` 与 DB 故障） | `TestService_D02_RemovingHelperCannotConnectAndGetAssistSelfDoesNotRecreate` |
| D03 | P0 | 空 `node_key` 仍返回绑定、桌面缺本地公钥仍匹配、确认期间身份/绑定消失仍发 DELETE | 已修复 | `service.go`（`isBindingKeyValid` 要求双方非空且一致）；`account.rs`（`AccountDeviceInfo` 补齐 `device_id`/`binding_generation`）；`frontend/app.js`（缺失本地公钥拒匹配、DELETE 确认后复核）；`mobile/shared-web/app.js`（撤去 `deviceId`/`bindingGeneration` 拒 DELETE） | `TestService_D03_EmptyStoredNodeKeyDoesNotReturnBinding` + 桌面 2 例 + iOS 1 例契约测试 |
| D04 | P0 | `ensure_serve()` 不返回结果、前态读取 `.ok()` 吞错、`stop()` 超时丢失进程句柄 | 已修复（代码层，故障注入待验） | `src-tauri/src/lib.rs`（`ensure_serve` 返回 `Result`；开启前读取前态失败即中止）；`src-tauri/src/core/host.rs`（`stop()` 超时后放回 `self.child = Some(child)` 保留重试句柄） | `cargo test --locked --offline` + `clippy` |
| D05 | P0 | 存量重复绑定升级冲突日志限长与恢复步骤 | 已收口（SQLite；PostgreSQL 待验） | `service.go`（冲突错误明细限制最多展示前 10 个节点 ID）；文档补齐备份/核对/只撤销旧绑定/重试步骤 | `TestService_C02_AutoMigrateDetectsDuplicateActiveBindings` |
| D06 | P1 | Android 授权回调并发槽位、桌面 `assist_connect` 占用确认、R07/R09/R10 跨仓验收 | 保留待后续真机/跨仓阶段 | 如实标记，不虚报完成 | - |

### D05 冲突库受控升级步骤（SQLite / PostgreSQL 通用）
1. 升级前停止 Headscale 服务并完整备份数据库与配置。
2. 只读预检重复有效绑定：
   ```sql
   SELECT node_id, COUNT(*) AS cnt
   FROM syremote_device_bindings
   WHERE revoked_at IS NULL
   GROUP BY node_id
   HAVING COUNT(*) > 1;
   ```
3. 人工核对每组重复行的 `device_id`、`node_key`、`bound_at` 及对应 `syremote_product_devices.account_id`；无法判定归属时停止升级并保留原数据。
4. 仅将已确认作废的历史旧绑定置为 `revoked_at = CURRENT_TIMESTAMP`（**禁止**删除历史记录或撤掉唯一索引）。
5. 重新启动 Headscale 执行 `AutoMigrate`，确认创建 `idx_syremote_active_node_binding` 成功。
6. 回退时保留已撤销记录，切回旧二进制并验证历史数据完整。
