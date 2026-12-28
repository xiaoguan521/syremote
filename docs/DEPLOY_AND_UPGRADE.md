# SyRemote 多用户与远程协助 — 部署与升级手册

本手册面向已部署（或全新部署）自建 Headscale + SyRemote 的管理员，提供从旧版单用户模式**平滑无损升级**到 **v0.3.x 多用户隔离 + 跨账号远程协助（9 位伙伴 ID + 6 位验证码）** 的完整步骤。

---

## 一、架构总览

| 组件 | 仓库 | 作用 |
| --- | --- | --- |
| **Headscale 控制面** | `xiaoguan521/headscale` | 私有组网协调器 + 内嵌 DERP 中转 + `/syremote/api/*` 多用户账号/设备/跨账号远程协助 API + 动态节点对 ACL 穿透层 |
| **SyRemote 桌面端** | `xiaoguan521/syremote` (`v0.3.1+`) | Windows / macOS 一体化客户端（账号登录自动入网、被控确认开关、UU 风格「远程协助」页面） |
| **SyRemote 移动端** | `xiaoguan521/syremote` (`v0.3.1+`) | Android 独立 VPN App / iOS 轻量远控 App（账号登录、设备重命名/移除、伙伴 ID + 验证码远程协助、横竖屏切换） |

**核心安全模型**：
1. 每个注册账号在 Headscale 中拥有**独立 1:1 对应的 User 分组**。
2. 配合 `autogroup:self` ACL，不同账号的设备**默认互相不可见、无法通信**。
3. 发起跨账号远程协助时，仅当对方开启「允许他人远程协助」且验证码校验通过（连续 5 次输错自动锁定 2 分钟），Headscale 才在内存中动态叠加一条 **仅针对该 `(协助者节点, 被控节点)` 单台设备对** 的临时双向放行规则（默认 2 小时自动失效，任一方随时可一键断开，立即恢复隔离）。

---

## 二、Headscale 服务端升级步骤

### 第 1 步：备份现有数据（强烈建议）

登录你的 Headscale 服务器，先备份 SQLite 数据库与配置文件：

```bash
mkdir -p /root/headscale-backup-$(date +%Y%m%d)
cp -a /etc/headscale/* /root/headscale-backup-$(date +%Y%m%d)/
cp -a /var/lib/headscale/* /root/headscale-backup-$(date +%Y%m%d)/
```

> 如你的目录路径不同（如 Docker Compose 挂载在 `./config` 与 `./data`），请对应替换路径。

---

### 第 2 步：更新 `config.yaml` 启用 `syremote` 扩展

在你的 Headscale `config.yaml` 中新增 `syremote` 配置段，并确认已启用 ACL 策略文件：

```yaml
# 1. 确保开启 ACL 策略（用于多用户分组隔离）
policy:
  mode: file
  path: "/etc/headscale/acl.json"

# 2. 开启 SyRemote 多用户与远程协助 API（挂载在 /syremote/api/*）
syremote:
  enabled: true

  # 是否开启注册邀请码限制：
  #   false = 开放注册（任何拿到服务器地址的人都能注册自己的独立账号）
  #   true  = 邀请制（必须凭管理员签发的 SYR-XXXX-XXXX 邀请码注册，推荐公网环境开启）
  require_invite_code: false

  # 管理员密钥（用于绑定已有用户、签发注册邀请码），建议用 openssl rand -hex 24 生成
  admin_token: "请替换为你的32位以上随机密钥"

  # 可选：签名 JWT 与加密存储 6 位验证码的密钥。
  # 留空时 Headscale 会自动基于 noise.private_key_path 派生稳定密钥，无需额外维护。
  # jwt_secret: "file:/etc/headscale/syremote_jwt.key"

  # 每次跨账号远程协助临时放行时长（支持 5m ~ 24h，默认 2h）
  assist_grant_ttl: 2h

  # 新注册账号的默认套餐（"free" 或 "pro"）
  # free 账号默认隐藏「全部组网 / 出口路由 / 中转流量」等高级项；pro 账号自动解锁
  default_plan: "free"

  # 可选：为登录自动入网的新设备附加 ACL 标签（例如接入中转限额）
  # enroll_tags:
  #   - "tag:relay-metered"
```

---

### 第 3 步：配置多用户隔离策略 `acl.json`

编辑 `/etc/headscale/acl.json`（如原先是所有节点互通的 `* -> *:*`，改为 `autogroup:self` 即可实现“一个账号一个隔离组”）：

```json
{
  "acls": [
    {
      "action": "accept",
      "src": ["autogroup:member"],
      "dst": ["autogroup:self:*"]
    }
  ]
}
```

> **说明**：
> - `autogroup:member -> autogroup:self:*` 保证每个用户只能看到并访问**自己账号下**的设备。
> - 跨账号远程协助**不需要**修改 `acl.json`，Headscale 会在校验通过后通过内存 Overlay 临时放行那一对节点，断开或过期后自动收回。
> - 若你之前还配置了 `tagOwners`（如 `tag:relay-metered`）或特定出口节点规则，可保留在同一份 `acl.json` 中共存。

---

### 第 4 步：拉取新版镜像并重启容器

#### 方式 A：使用 GHCR 自动构建镜像（推荐）

`xiaoguan521/headscale` 的 GitHub Actions（`Build Headscale DERP container`）会自动构建 `linux/amd64` 与 `linux/arm64` 双架构镜像并推送至 `ghcr.io/xiaoguan521/headscale-derp:relay-quota`（同时提供离线 `.tar.gz` 镜像包下载）：

```bash
# 拉取最新镜像（已内置 DERP 中转限额 + SyRemote 多用户与远程协助 API）
docker pull ghcr.io/xiaoguan521/headscale-derp:relay-quota

# 若使用 docker compose（确认 compose 文件中的 image 为 ghcr.io/xiaoguan521/headscale-derp:relay-quota）：
docker compose pull headscale
docker compose up -d headscale

# 若使用 docker run，请按你原有卷挂载与端口映射重建容器后查看日志：
docker logs -f --tail 50 headscale
```

看到如下日志即表示多用户与远程协助 API 启动成功：

```text
INF SyRemote multi-user and remote assistance API enabled at /syremote/api assist_grant_ttl=2h0m0s require_invite_code=false
```

#### 方式 B：服务器本地源码编译（若网络拉取 GHCR 较慢）

```bash
git clone https://github.com/xiaoguan521/headscale.git
cd headscale
CGO_ENABLED=0 go build -o /usr/local/bin/headscale ./cmd/headscale
systemctl restart headscale
```

---

### 第 5 步：验证接口 & 无损绑定你原有的用户分组

1. **检查健康状态**：
   ```bash
   curl -s https://hs.201807.xyz/syremote/api/health
   # 预期返回：{"enabled":true,"requireInviteCode":false,"version":"1"}
   ```

2. **将你原有的 `xiaochen` 分组绑定为管理员 + Pro 账号**（保留原有全部已入网设备，无需重新注册！）：
   ```bash
   curl -X POST https://hs.201807.xyz/syremote/api/admin/bind-account \
     -H "X-SyRemote-Admin-Token: 你的admin_token" \
     -H "Content-Type: application/json" \
     -d '{
       "username": "xiaochen",
       "password": "设置一个6位以上的强密码",
       "displayName": "小陈",
       "headscaleUserName": "xiaochen",
       "plan": "pro",
       "isAdmin": true
     }'
   ```

3. **（可选）当开启 `require_invite_code: true` 时签发注册邀请码**：
   ```bash
   # 生成一个可用 5 次、有效期 7 天（168 小时）的邀请码
   curl -X POST https://hs.201807.xyz/syremote/api/admin/invite-codes \
     -H "X-SyRemote-Admin-Token: 你的admin_token" \
     -H "Content-Type: application/json" \
     -d '{"maxUses": 5, "ttlHours": 168}'
   # 返回示例：{"id":1,"code":"SYR-7K9P-M4QX","maxUses":5,"usedCount":0,...}
   ```

---

## 三、客户端安装与升级（四端统一流程）

从 [GitHub Releases](https://github.com/xiaoguan521/syremote/releases) 下载 `v0.3.1`（或最新版）对应安装包：

### 1. Windows 桌面端（`SyRemote-0.3.1-portable.exe`）
- **升级**：老版本在「设置 → 检查更新」可直接校验 SHA-256 后原地替换重启；也可直接下载新版覆盖旧版 `.exe`，同级 `SyRemoteData/` 目录中的配置与入网状态会自动保留。
- **登录与自动入网**：点击左侧栏底部 **「登录 / 注册账号」** → 输入服务器地址（如 `https://hs.201807.xyz`）、用户名、密码 → 自动完成本机入网并同步所属分组。
- **使用远程协助**：
  - **被协助方**：进入左侧 **「远程协助」** → 打开右上角 **「允许他人远程协助」** 开关（弹窗确认后自动启动本地被控服务）→ 点击 **「复制并分享」** 将 9 位伙伴 ID 与 6 位验证码发给对方。
  - **协助方**：在 **「远程协助他人」** 输入对方 9 位伙伴 ID → 点击 **「连接」** → 在弹窗输入 6 位验证码即可直连对方桌面；协助结束后点击 **「断开协助」** 立即恢复隔离。

### 2. macOS 桌面端（`SyRemote-0.3.1-macos-arm64.dmg`）
- 拖入 `应用程序` 替换旧版；首次启动若系统提示未签名，执行 `xattr -cr /Applications/SyRemote.app`。
- 作为被控端需在「系统设置 → 隐私与安全性」授予 **屏幕录制** 与 **辅助功能** 权限。

### 3. Android 移动端（`SyRemote-0.3.1-android.apk`）
- 覆盖安装 APK 后，点击底部 **「账号」** 登录或注册账号 → App 自动签发一次性 Key 并拉起内置 VPN（无需安装官方 Tailscale App）。
- 点击底部 **「协助」** 即可输入电脑端 9 位伙伴 ID + 6 位验证码跨账号远控对方电脑，全屏画面顶部工具条支持一键切换横竖屏。

### 4. iOS 移动端（`SyRemote-0.3.1-ios-unsigned.ipa`）
- 侧载安装后，保持官方 Tailscale App 已连接至你的 Headscale 账号。
- 打开 SyRemote 底部 **「账号」** 登录 → **自动同步该账号下的所有设备**（不再需要手动填写管理员 API Key）。
- 使用底部 **「协助」** 时，先在顶部下拉框确认本台 iPhone / iPad 对应的节点名，随后输入对方 9 位伙伴 ID 与 6 位验证码即可跨账号连接并支持横竖屏切换。

---

## 四、常见问题排查

| 现象 | 排查与解决方法 |
| --- | --- |
| 登录时提示 `服务器尚未启用 SyRemote 多用户服务`（HTTP 404） | 检查服务器是否已重启为新版 Headscale 镜像，并确认 `config.yaml` 中 `syremote.enabled: true`。 |
| A 账号还能看到 B 账号的设备 | 检查 `config.yaml` 中 `policy.path` 是否生效，且 `acl.json` 已改为 `autogroup:member -> autogroup:self:*` 并重启/重载了 Headscale。 |
| 远程协助输入验证码提示 `对方设备未开启“允许他人远程协助”` | 请被协助方在桌面端「远程协助」页面确认右上角 **允许他人远程协助** 开关已处于开启状态。 |
| 验证码输错多次提示锁定 | 防爆破机制：连续输错 5 次后锁定 2 分钟；被协助方可点刷新图标生成新验证码以立即重置计数。 |
| 协助连接建立后画面一直加载或打不开 | 确认被协助方电脑上的 `tailscale serve` 状态正常（桌面端设置页无橙色告警），且防火墙未拦截 TailRemote 本地端口 `17581`。 |
| 协助结束后仍能 ping 通对方 | 协助默认 2 小时自动过期；如需立即隔离，任一方在「远程协助 → 当前协助连接」点击 **断开协助**，或被控端关闭 **允许他人远程协助** 开关。 |
