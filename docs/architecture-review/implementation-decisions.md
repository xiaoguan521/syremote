# 实施决策记录

记录实施过程中新增的技术决策、理由及影响范围。基础架构方向以 `final-plan.md` 与 `L1～L10` 为准。

## 决策列表

| 编号 | 日期 | 决策 | 理由 | 影响范围 |
| --- | --- | --- | --- | --- |
| D-001 | 2026-12-29 | 保留 `syremote/syremote` 工作区已有的 `README.md`、`docs/architecture.md` 和 `docs/architecture-review/` 评审成果 | 遵循基线约束，避免覆盖评审文档 | `syremote/syremote` |
| D-002 | 2026-12-29 | 为移动端 (`mobile/shared-web/tests/contracts.test.mjs`) 与桌面端 (`frontend/tests/contracts.test.mjs`) 建立基于 `node --test` 的零依赖契约回归测试 | 不引入新依赖即可精准复现并锁住 R01～R06、R08、R10、R11 行为 | `syremote/syremote` |
| D-003 | 2026-12-29 | 跨账号协助策略（R07）定向收窄为 `helper -> target` TCP 443/7443 + UDP 1..65535，`target -> helper` 仅放行 UDP 1..65535 | 保留 TailRemote HTTPS 信令与 WebRTC P2P ICE/SRTP 媒体能力，同时去除 `PortRangeAny` 与反向 TCP 暴露面（SSH/SMB/RDP 等） | `headscale/headscale/hscontrol/state/assist_policy.go` |
| D-004 | 2026-12-29 | `ProductDevice` 与 `DeviceNodeBinding` 采用追加式迁移并同步加入 `hscontrol/db/db.go` SQLite schema 校验白名单，仅对明确归属且非标签节点建立代次绑定 | 不破坏现有 `syremote_assist_*` 表和旧客户端，零自动合并同名/歧义设备 | `headscale/headscale` |
| D-005 | 2026-12-29 | `R07` 授权 ID → TailRemote 活动会话关闭回执的端到端强绑定暂未改动 TailRemote 原生宿主协议 | 跨仓协议变更需 Windows/macOS 真机联调验证；在此之前维持 L12 结论，对跨账号协助推广保持审慎 | `tailremote/tailremote` |
