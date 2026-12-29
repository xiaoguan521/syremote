# 实施决策记录

## 决策列表

| 编号 | 日期 | 决策 | 理由 | 影响范围 |
| --- | --- | --- | --- | --- |
| D-001 | 2026-12-29 | 保留 `syremote/syremote` 原有评审文档 | 避免覆盖基线 | `syremote/syremote` |
| D-002 | 2026-12-29 | 使用零依赖 `node --test` 契约测试并接入 `package.json` 与四端 GitHub Actions | 保证每次构建真实锁住前端与桥接契约 | `syremote/syremote` |
| D-003 | 2026-12-29 | `assist_policy.go` 收窄 TCP 为 `helper -> target` `443/7443`；保留 UDP `1..65535` 兼容 WebRTC 动态端口 | 在 TailRemote 支持固定 UDP 端口范围前平衡安全与可用性 | `headscale` |
| D-004 | 2026-12-29 | `DeleteDevice` 与 `UpdateAssistConfig` 的产品侧写入统一走 DB 事务，且无论更新行数或先前开关状态均刷新授权缓存与策略 | 消除 G01/G03 状态不一致与缓存残留 | `headscale` |
| D-005 | 2026-12-29 | `toggle_host_internal` 关闭失败绝不写回 `host_enabled = true` | 保护用户明确关闭意愿（G04），避免重启后自动重新开启被控 | `syremote/src-tauri` |
| D-006 | 2026-12-29 | 本轮复审修复严格保持在本地，不执行 git push 或发布 | 遵循 `GEMINI_REVIEW.md` 交付约束 | 三仓 |
