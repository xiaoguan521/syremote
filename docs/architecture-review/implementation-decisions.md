# 实施决策记录

## 决策列表

| 编号 | 日期 | 决策 | 理由 | 影响范围 |
| --- | --- | --- | --- | --- |
| D-001 | 2026-12-29 | 保留前几轮评审与整改记录 | 保证可追溯 | `syremote/syremote` |
| D-002 | 2026-12-29 | 契约测试统一通过 `npm run test:contracts` 与四端 CI 执行 | 防止回归 | `syremote/syremote` |
| D-003 | 2026-12-29 | `btn-account-logout` 不再在 `finally` 无条件退出，仅在后端成功或明确返回「已退出账号」时清 UI | 修复 D01 IPC 拒绝导致 UI 假退出回归 | `syremote/frontend` |
| D-004 | 2026-12-29 | `updateAssistConfigWithGuard` 统一保护所有 5 处 `assist_update_config` 写请求 | 防止退出/切号后晚到写响应覆盖 `state.assistSelf` | `syremote/frontend` |
| D-005 | 2026-12-29 | `isBindingKeyValid` 要求 `storedKey` 与 `curKey` 均非空且相等 | 防止空 `node_key` 绕过绑定校验（D03） | `headscale` |
| D-006 | 2026-12-29 | `stop()` 超时后放回 `self.child = Some(child)`；`ensure_serve()` 返回 `Result`；开启协助前态未知即中止 | 保证 D04 失败可见、可重试且不盲目补偿 | `syremote/src-tauri` |
