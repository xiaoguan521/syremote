# 实施决策记录

## 决策列表

| 编号 | 日期 | 决策 | 理由 | 影响范围 |
| --- | --- | --- | --- | --- |
| D-001 | 2026-12-29 | 保留 `syremote/syremote` 原有评审文档与前两轮记录 | 避免覆盖历史基线 | `syremote/syremote` |
| D-002 | 2026-12-29 | 零依赖 `node --test` 契约测试接入 `package.json` 与四端 GitHub Actions | 锁住跨端契约 | `syremote/syremote` |
| D-003 | 2026-12-29 | `assist_policy.go` 收窄 TCP 为 `443/7443`，UDP 暂保留 `1..65535` 兼容 WebRTC 动态端口 | 平衡安全与可用性 | `headscale` |
| D-004 | 2026-12-29 | `DeleteDevice` 写入墓碑 `ProductDevice.RemovedAt` 并在重载缓存成功前不发布旧快照/不删节点 | 根治 A03/A04 | `headscale` |
| D-005 | 2026-12-29 | `AutoMigrate` 创建部分唯一索引前先检测存量重复有效绑定，发现冲突直接返回脱敏报告 | 绝不静默删记录、不任意选一条、不忽略索引错误（C02） | `headscale` |
| D-006 | 2026-12-29 | `stop_serve()` 失败在四个调用点均不中断后续必要清理，也不静默吞错 | 解决 C01 Clippy `-D warnings` 且保证清理完整执行 | `syremote/src-tauri` |
| D-007 | 2026-12-29 | `wait_child_bounded` 通过 `require_success` 区分托管子进程（`kill` 后退出即算停止）与备用 `stop` 命令（必须退出码 0） | 解决 C07 有界等待同时避免误判 | `syremote/src-tauri` |
