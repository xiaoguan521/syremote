# 整改实施进度跟踪

更新时间：2026-12-29

## 阶段总览

| 阶段 | 目标 | 状态 | 备注 |
| --- | --- | --- | --- |
| 阶段 0 | 建立三仓 Git 与测试基线 | 已完成 | 三仓提交与 L11 一致，基线测试完成 |
| 阶段 1 | 恢复核心业务流程（R01～R04、R13） | 已完成 | 移动端回归测试 7/7、Rust `--locked` 测试 26/26 通过 |
| 阶段 2 | 权限、连接与会话一致性（R05～R08、R11） | 已完成 | 本机联动失败回滚、定向 ACL、撤销幂等重试、过期授权过滤、地址重解析 |
| 阶段 3 | 核心领域模型与服务端重构（R07～R10） | 已完成（基础追加式落地） | 新增 `ProductDevice` / `DeviceNodeBinding` 表与兼容字段，未强行切换写入 |
| 阶段 4 | 客户端模块化与代码质量整改 | 已完成（首轮重点清理） | 移除 `openedDeviceIds` / `vpnActive` 死状态、修复硬编码 200 MB、更新过时 README |
| 阶段 5 | 四端 UI 与产品体验优化 | 已核对与小幅修正 | 一级导航与主题已符合 L9；移除移动端预置 `200 MB` 硬编码；真实渲染/真机待验 |
| 阶段 6 | 最终回归验证与交付报告 | 已完成 | 自动化回归全绿；未验证平台与真机项已如实列出 |

## R01～R13 追踪表

| 编号 | 优先级 | 主题 | 状态 | 主要修改 | 测试证据 |
| --- | --- | --- | --- | --- | --- |
| R01 | P0 | 移动登录响应字段不一致与 Android 自动接入 | 已修复 | `mobile/shared-web/app.js`：`parseAuthResponse` 严格解析 `{token, expiresAt, account}`；Android 账号页同步调用 `POST /devices/enroll` | `mobile/shared-web/tests/contracts.test.mjs` |
| R02 | P0 | 移动端原生桥接动作与参数不一致 | 已修复 | `mobile/shared-web/app.js`：引入 `nativeBridge` 统一 `openRemoteViewer`、`openTailscaleApp`、`requestDevicesAsync`、`setExitNode(1 arg)`，注册 `window.__syremoteRefresh` | `mobile/shared-web/tests/contracts.test.mjs` |
| R03 | P0 | Android 协助发起节点身份缺失与移动探测跳过 | 已修复 | `mobile/shared-web/app.js`：`getAndroidHelperIdentity()`；Android 调 `waitAssistTargetAsync`，iOS/PWA 逐个探测 `target.urls` | `mobile/shared-web/tests/contracts.test.mjs` |
| R04 | P0 | 退出后旧异步结果回写与跨账号/服务隔离 | 已修复 | `mobile/shared-web/app.js`：`contextEpoch` 代次防回写、退出后允许新代次刷新、最近伙伴按服务+账号隔离、旧同步需显式启用 | `mobile/shared-web/tests/contracts.test.mjs` |
| R05 | P0 | 本机访问与接收协助联动失败处理 | 已修复 | `src-tauri/src/lib.rs`：`toggle_host_internal` 启动失败回滚偏好/托盘并返回错误、`assist_update_config` 透传错误；`frontend/app.js`：就绪警告检查 `hostHealthy` 与 `serveHint` | `frontend/tests/contracts.test.mjs` + `cargo test --locked` |
| R06 | P1 | 授权与实际远控会话建立反馈分离 | 已修复 | `src-tauri/src/lib.rs`：`assist_connect` 未探测可达时不再回退首个候选 URL；`frontend/app.js`：文案改为“已打开协助窗口，正在等待远控画面连接” | `cargo test --locked` |
| R07 | P0 | 跨账号协助权限范围收敛与会话终止关联 | 部分完成（网络侧已收窄） | `headscale/hscontrol/state/assist_policy.go`：收窄为定向 `helper -> target` TCP 443/7443 + UDP 1..65535，禁止 `PortRangeAny` 与反向 TCP；**端到端会话关闭回执仍待 TailRemote 协议联调** | `TestAssistPolicyOverlay_IsolatesAndBridgesSinglePair` |
| R08 | P0 | 撤销重试幂等性、策略刷新与过期计数 | 已修复 | `headscale/hscontrol/syremote/service.go`：已撤销分支补刷缓存与策略、`DeleteDevice` 检查 DB/重载错误；两端 `getActiveAssistGrants()` 过滤过期项 | `go test ./hscontrol/syremote/...` + 前/移动端契约测试 |
| R09 | P1 | 产品设备身份、绑定代次与换绑 | 基础模型已落地 | `headscale/hscontrol/syremote/models.go`、`service.go`、`hscontrol/db/db.go`：追加 `ProductDevice` 与 `DeviceNodeBinding`（代次+失效时间），`DeviceInfo` 增加可选 `deviceId`/`bindingGeneration`；换绑交互与全量切换待后续迭代 | `go test ./hscontrol/syremote/...` |
| R10 | P1 | 中转额度统一配置与执行来源 | 部分完成（提示与状态已修正） | `src-tauri/src/lib.rs`：动态格式化 `limit_bytes` 替代硬编码 200 MB；两端区分直连/中转(估算)/未知；移动端 HTML 移除预置 `200 MB` | `frontend/tests/contracts.test.mjs` + `cargo test --locked` |
| R11 | P1 | 设备探测并发/取消与点击时过期地址 | 已修复（点击重解析） | `frontend/app.js`：列表签名加入 `d.probe.url`；`connectToDevice` 按 ID 从最新 `state.devices` 重新取值 | `frontend/tests/contracts.test.mjs` |
| R12 | P2 | 失去调用方的入口、死状态与过期文档 | 已清理确认项 | 移除 `openedDeviceIds`（桌面）、`vpnActive`（移动），更新 `README.md` 过时的「入网」引导 | `node --check` + 契约测试 |
| R13 | P0 | 产品版本、锁文件与各端构建元数据一致 | 已修复 | 统一 `package-lock.json`、`src-tauri/Cargo.lock`、`mobile/ios/project.yml` 为 `0.4.0`（iOS build `400`），CI 增加版本一致性校验 | `cargo test --locked` |
