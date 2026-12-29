# 实施决策记录

## 决策列表

| 编号 | 日期 | 决策 | 理由 | 影响范围 |
| --- | --- | --- | --- | --- |
| D-001 | 2026-12-29 | 保留 `syremote/syremote` 原有评审文档 | 避免覆盖基线 | `syremote/syremote` |
| D-002 | 2026-12-29 | 使用零依赖 `node --test` 契约测试并接入 `package.json` 与四端 GitHub Actions | 保证每次构建真实锁住前端与桥接契约 | `syremote/syremote` |
| D-003 | 2026-12-29 | `assist_policy.go` 收窄 TCP 为 `helper -> target` `443/7443`；保留 UDP `1..65535` 兼容 WebRTC 动态端口 | 在 TailRemote 支持固定 UDP 端口范围前平衡安全与可用性 | `headscale` |
| D-004 | 2026-12-29 | `DeleteDevice` 在 `AutoMigrate` 之外始终写入已移除墓碑 `ProductDevice.RemovedAt`，并在重载授权缓存成功前绝不发布旧快照或删除网络节点 | 根治 A03（未建档重绑）与 A04（重载失败后残留旧授权对） | `headscale` |
| D-005 | 2026-12-29 | `syremote_device_bindings` 增加跨 SQLite/PostgreSQL 通用的部分唯一索引 `WHERE revoked_at IS NULL` | 保证并发下同一节点最多存在一条有效绑定（A05/R09） | `headscale` |
| D-006 | 2026-12-29 | Android/桌面两端设备身份核验统一要求 `id` + 服务器 + 公钥/nodeKey 一致，缺失或冲突时暂停危险管理/连接动作 | 根治 A01、A02 身份错配风险 | `syremote` |
| D-007 | 2026-12-29 | `assist_update_config` 本地 Host 启动失败时做尽力补偿回退服务端开关；`host.rs` `stop()` 使用 3s 有界轮询避免卡死 | 推进 B02 状态一致性 | `syremote/src-tauri` |
