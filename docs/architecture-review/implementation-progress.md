# 整改实施进度跟踪

更新时间：2026-12-29（含 `GEMINI_REVIEW.md` 复审修复）

## G01～G10 复审整改追踪表

| 编号 | 级别 | 主题 | 状态 | 修改位置 | 回归测试 |
| --- | --- | --- | --- | --- | --- |
| G01 | P0 | 删除失败后已移除设备被重新绑定、重试仍残留授权缓存 | 已修复 | `headscale/hscontrol/syremote/service.go`（`DeleteDevice` 同事务写入、无论更新行数均刷新授权缓存、`ensureProductBinding` 拒绝重绑已移除产品行） | `TestService_DeleteDeviceFailureAndRetryConsistency` |
| G02 | P0 | Android 退出账号后旧 `/devices/enroll` 仍调用原生入网 | 已修复 | `syremote/mobile/shared-web/app.js`（响应后复核 `contextEpoch` + `loggedIn`、退出调 `cancelPendingEnroll()`）、`MainActivity.kt`（新增 `cancelPendingEnroll()`） | `G02: late /devices/enroll response after logout must not invoke Android enroll` |
| G03 | P0 | 关闭接收协助批量撤销忽略错误、已关闭重试跳过同步 | 已修复 | `headscale/hscontrol/syremote/service.go`（`UpdateAssistConfig` 同事务保存+撤销、检查 `res.Error`、关闭分支无论之前状态均同步缓存并透传错误） | `TestService_UpdateAssistConfigDisableRetriesPolicySync` |
| G04 | P0 | Host 停止失败恢复被控偏好、`stop()` 判断失真 | 已修复 | `syremote/src-tauri/src/core/host.rs`（`try_wait`/`kill`/`wait`、检查 `status.success()`、无子进程且缺 exe 返回 true）、`src-tauri/src/lib.rs`（关闭失败不再写回 `host_enabled = true` 或恢复托盘勾选） | `stop_without_child_or_exe_reports_stopped` + `cargo test --locked` |
| G05 | P1 | 桌面连接在目标移除与确认弹窗期间使用旧地址 | 已修复 | `syremote/frontend/app.js`（`connectToDevice` 按 ID 找不到则停止，占用确认返回后二次校验目标存在与可达 URL） | `G05: connectToDevice stops when target was removed before click`、`G05: connectToDevice re-checks target after occupied confirmAction` |
| G06 | P1 | Android 登录后 `accountDevices` 为空，设备管理不可用 | 已修复 | `syremote/mobile/shared-web/app.js`（`refreshAndroid` 登录后同步 `/devices` 填充 `accountDevices`） | `G06: Android refresh populates accountDevices from /devices API` |
| G07 | P1 | 协助探测丢弃占用信息、失败不刷新授权、重复申请延期 | 已修复（基础语义） | `headscale/hscontrol/syremote/service.go`（`ConnectAssist` 复用有效授权不延长期限）；`mobile/go-tailscale/account.go`（透传 `activeSessions`）；`mobile/shared-web/app.js`（使用真实 `activeSessions`）；`frontend/app.js`（失败分支刷新授权列表） | `TestService_DeleteDeviceFailureAndRetryConsistency` + 契约测试 |
| G08 | P1 | 过期授权过滤仅在重绘时生效、缺少/无效时间被算作有效 | 已修复 | `frontend/app.js` & `mobile/shared-web/app.js`（`getActiveAssistGrants` 排除缺失/无法解析期限，新增按最近到期时间触发的定时重绘与核对） | `G08: getActiveAssistGrants excludes grants with missing or unparseable expiresAt` |
| G09 | P1 | 新绑定列表逐节点建档、缺归属与移除态复核 | 部分完成（读路径批量只读+复核） | `headscale/hscontrol/syremote/service.go`（`ListDevices` 批量查询绑定并校验 `AccountID` 与 `RemovedAt`，拒绝重绑已移除产品）；SQLite/PostgreSQL 唯一索引与换绑代次递增待后续专项迁移 | `TestService_DeleteDeviceFailureAndRetryConsistency` |
| G10 | P1 | 构建 CI 未执行新增契约测试 | 已修复 | `package.json`（新增 `test:contracts`，接入 `test`/`check`）、`.github/workflows/{android,ios,macos,windows}.yml` | `npm run test:contracts`（17 / 17） |

## R01～R13 总体状态

- **已完成（本地代码+自动化验证通过）**：R01、R02、R03、R04、R05、R06、R08、R11、R12（已确认死状态）、R13。
- **部分实现**：
  - **R07 跨账号协助**：Headscale 已收窄 TCP 方向与端口（443/7443），但 UDP 仍为 `1..65535`，且 TailRemote 宿主尚未完成“授权 ID → 活动会话 → 终止回执”端到端联调。
  - **R09 设备身份与换绑**：已具备 `ProductDevice`、`DeviceNodeBinding`、批量只读校验与防重绑；仍缺唯一索引约束、显式换绑流程与 PostgreSQL 迁移测试。
  - **R10 额度与通道**：文案与动态限额已修；桌面 `core/tailscale.rs` 与 Android `bridge.go` 底层仍用 `bool` 表达 `isDirect`，尚未改为三态（direct/relay/unknown）。
- **待真机验证**：Windows / macOS / Android / iOS 真机安装包、VPN 授权取消与切网、双会话撤销终止时延、PostgreSQL 迁移测试。
