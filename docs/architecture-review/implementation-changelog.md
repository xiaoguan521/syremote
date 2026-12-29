# 整改变更日志

## 复审修复轮（2026-12-29，依据 `GEMINI_REVIEW.md`）

### `headscale/headscale`
- `hscontrol/syremote/service.go`
  - **G01**：`DeleteDevice` 改为单事务撤销授权/删协助记录/作废绑定/标记 `ProductDevice.RemovedAt`，并在 `backend.DeleteNode` 前后无条件同步缓存与策略。
  - **G03**：`UpdateAssistConfig` 改为单事务撤销入向授权并保存开关，检查 `res.Error`，关闭时无论先前状态均执行 `reloadActiveGrants()` 并返回错误。
  - **G07**：`ConnectAssist` 命中现有有效授权时直接复用，不再静默延长 `ExpiresAt`。
  - **G09**：`ListDevices` 批量查询绑定并校验 `AccountID` 与 `RemovedAt`；`ensureProductBinding` 禁止重绑已移除或非当前账号的产品设备。
- `hscontrol/syremote/service_test.go`
  - 新增 `TestService_DeleteDeviceFailureAndRetryConsistency` 与 `TestService_UpdateAssistConfigDisableRetriesPolicySync`。

### `syremote/syremote`
- `mobile/shared-web/app.js`
  - **G02**：`/devices/enroll` 返回后复核 `contextEpoch` 和 `loggedIn`，防重复点击，退出时调用 `cancelPendingEnroll()`。
  - **G06**：`refreshAndroid` 登录后同步 `/devices` 填充 `accountDevices`。
  - **G07**：协助连接透传真实 `activeSessions`。
  - **G08**：`getActiveAssistGrants` 排除缺失/无法解析 `expiresAt` 的条目，并增加到期定时器。
- `mobile/android/app/src/main/java/com/xiaoguan521/syremote/MainActivity.kt`
  - **G02**：新增 `cancelPendingEnroll()` 清除待执行的 VPN 权限回调。
- `mobile/go-tailscale/account.go`
  - **G07**：`WaitAndProbeAssistTarget` 返回体透传 `activeSessions`。
- `src-tauri/src/core/host.rs`
  - **G04**：`stop()` 检查 `try_wait`/`kill`/`wait` 及备用命令 `status.success()`，无子进程且可执行文件缺失时返回 `true`。
  - 新增单元测试 `stop_without_child_or_exe_reports_stopped`。
- `src-tauri/src/lib.rs`
  - **G04**：`toggle_host_internal` 关闭失败时保留 `host_enabled = false` 与托盘取消勾选，避免重启后违反用户意愿自动开启。
- `frontend/app.js`
  - **G05**：`connectToDevice` 在绑定设备不存在时停止，并在占用确认弹窗返回后二次校验最新目标。
  - **G07**：`submitAssistConnect` 失败分支刷新授权列表。
  - **G08**：`getActiveAssistGrants` 排除缺失/无效期限，并增加到期定时器。
- `package.json` & `.github/workflows/{android,ios,macos,windows}.yml`
  - **G10**：将两份契约回归测试接入 `npm test`、`npm run check` 及四端 CI。
- `frontend/tests/contracts.test.mjs` & `mobile/shared-web/tests/contracts.test.mjs`
  - 新增 G02、G05（两例）、G06、G08 永久回归测试（总计 17 项）。
