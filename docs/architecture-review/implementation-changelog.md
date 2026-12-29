# 整改变更日志

记录各阶段实际修改的仓库、模块和文件。

## 阶段 0：建立基线（2026-12-29）

- 核对三仓 Git 状态与基线测试。
- 新增 `implementation-progress.md`、`implementation-decisions.md`、`implementation-changelog.md`、`regression-results.md`。

## 阶段 1：恢复核心业务流程（R01～R04、R13）

- `syremote/syremote/mobile/shared-web/app.js`
  - 新增 `nativeBridge` 统一对齐 Android / iOS 原生方法与参数（`openRemoteViewer`、`openTailscaleApp`、`requestDevicesAsync`、`waitAssistTargetAsync`、`setExitNode(1 arg)`）。
  - 注册 `window.__syremoteRefresh`。
  - 新增 `parseAuthResponse` 严格解析 `{token, expiresAt, account}`。
  - 引入 `contextEpoch` 阻止退出/切号后的旧异步响应回写；退出后允许新代次刷新立即启动。
  - 最近伙伴存储键按服务+账号隔离；旧版 Headscale API Key 同步需显式启用。
  - Android 协助请求附带 `helperNodeId` / `helperNodeKey`，获准后调用 `waitAssistTargetAsync` 等待真实探测。
  - iOS / PWA 协助获准后真实探测 `target.urls`。
  - Android 账号页同步按钮调用 `POST /devices/enroll` 并触发原生 `enroll`。
- `syremote/syremote/package-lock.json`：主包版本更新至 `0.4.0`。
- `syremote/syremote/src-tauri/Cargo.lock`：主包 `syremote` 版本更新至 `0.4.0`。
- `syremote/syremote/mobile/ios/project.yml`：更新为 `MARKETING_VERSION: "0.4.0"`、`CURRENT_PROJECT_VERSION: "400"`。
- `syremote/syremote/.github/workflows/ios.yml`：增加构建前版本一致性校验。
- 新增 `syremote/syremote/mobile/shared-web/tests/contracts.test.mjs`。

## 阶段 2：权限、连接与会话一致性（R05～R08、R11）

- `headscale/headscale/hscontrol/state/assist_policy.go` & `assist_policy_test.go`：收窄为定向 TCP 443/7443 + UDP 1..65535，移除 `PortRangeAny` 与反向 TCP 授权。
- `headscale/headscale/hscontrol/syremote/service.go`：`RevokeAssistGrant` 已撤销分支幂等补刷缓存与策略；`DeleteDevice` 检查 DB 与重载错误。
- `syremote/syremote/src-tauri/src/lib.rs`：`toggle_host_internal` 启动失败回滚偏好和托盘并返回错误；`assist_update_config` 不再忽略联动错误；`assist_connect` 未探测可达时不再回退首个候选 URL。
- `syremote/syremote/frontend/app.js`：协助面板就绪检查纳入 `hostHealthy` 和 `serveHint`；过滤过期协助授权；协助打开提示文案区分窗口与会话；列表签名纳入 `d.probe.url`；`connectToDevice` 按 ID 从最新 `state.devices` 重解析目标。
- 新增 `syremote/syremote/frontend/tests/contracts.test.mjs`。

## 阶段 3：核心领域模型与服务端重构（R09、R10）

- `headscale/headscale/hscontrol/syremote/models.go`：追加 `ProductDevice` 与 `DeviceNodeBinding` 模型。
- `headscale/headscale/hscontrol/db/db.go`：白名单新增 `syremote_product_devices`、`syremote_device_bindings`。
- `headscale/headscale/hscontrol/syremote/service.go`：追加迁移并在 `ListDevices` 返回可选 `deviceId` / `bindingGeneration`（非标签节点，零自动合并）。
- `syremote/syremote/src-tauri/src/lib.rs`：额度耗尽提示动态使用 `limit_bytes` 而非硬编码 200 MB。
- `syremote/syremote/frontend/app.js` & `mobile/shared-web/app.js`：路由通道显示区分直连、中转（估算）、通道未知。

## 阶段 4 & 5：代码清理与 UI 核对（R12、L9）

- 移除 `frontend/app.js` 中的 `openedDeviceIds` 与 `mobile/shared-web/app.js` 中的 `vpnActive` 死状态。
- 更新 `syremote/syremote/README.md` 过时的「入网」导航指引。
- 移除 `syremote/syremote/mobile/shared-web/index.html` 中预置的硬编码 `200 MB` 文案。
