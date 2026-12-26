# 统一便携包权限模型：谁控制谁靠「开关 + ACL」定

SyRemote 的所有参与电脑都只需要分发**同一个便携包（`SyRemote-<version>-portable.exe`）**。入网后，谁能控制谁由两层开关共同决定：

1. **本机主动开关（客户端控制）**
   - 顶栏快捷胶囊 **`允许被控 / 仅主控`** 或系统托盘右键菜单 **`允许其他设备控制本机 (Host)`**。
   - 关闭后，SyRemote 立即停止内置 `TailRemote.exe` 并关闭 `tailscale serve 443/7443`，即便 ACL 允许也绝不会暴露远程桌面；这台电脑此时处于纯粹的**主控端**状态。
2. **Headscale ACL 策略（服务端强控）**
   - 通过预授权 Key 给不同设备打上标签（例如 `tag:admin`、`tag:host`、`tag:relay-metered`），在 Headscale 策略文件中严格规定谁能访问谁的 `443` / `7443` 端口。
   - SyRemote 设备卡片会直接展示每个节点的 ACL 标签；若对端未开启被控开关或被 ACL 拦截，界面会明确标注 `未开启被控或 ACL 限制`。

## Headscale ACL 示例（HuJSON）

下面这份策略实现：
- `tag:admin`（管理员电脑）可以远程控制所有带 `tag:host` 或 `tag:relay-metered` 的电脑；
- `tag:host` / `tag:relay-metered`（普通被控端）**不能互相控制**，也**不能反控管理员**；
- 配合 `derp.quota.tags: ["tag:relay-metered"]`，所有普通入网设备自动受 200 MB DERP 中转额度约束（P2P 直连免计流量）。

```jsonc
{
  "tagOwners": {
    "tag:admin": ["default"],
    "tag:host": ["default"],
    "tag:relay-metered": ["default"]
  },
  "acls": [
    // 管理员可以访问所有主机的 443 / 7443 远程桌面端口
    {
      "action": "accept",
      "src": ["tag:admin"],
      "dst": ["tag:host:443,7443", "tag:relay-metered:443,7443"]
    },
    // 如果希望同一用户下开启被控开关的电脑可以互相控制，可取消下方注释：
    // {
    //   "action": "accept",
    //   "src": ["default"],
    //   "dst": ["default:443,7443"]
    // }
  ]
}
```

## 配合内置发 Key 机器人使用

- **给被控电脑 / 临时协作电脑发 Key**：在 Headscale 的 `key_issuer.tags` 中配置 `["tag:relay-metered"]`，通过 Telegram `/key` 或微信龙虾生成一次性链接，对方复制到 SyRemote 一键入网，默认无法反控你的管理员机器，且中转流量超过 200 MB 自动失效。
- **给自己的主力控制电脑发 Key**：单独签发一条带 `tag:admin` 的 Key（并在本机关掉 `允许被控` 开关），即可单向安全控制所有已开启被控开关的电脑。
