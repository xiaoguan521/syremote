# 中转流量 200 MB 限额策略：客户端实现 + 服务端防绕过方案

## 策略目标

- **P2P 直连（Direct UDP）**：不经过自建中转服务器，**不计流量、永不失效**。
- **DERP 中转（Relayed）**：累计转发流量达到 **200 MB（209,715,200 B）** 时，该节点自动**失效并注销**，必须向管理员重新申请新的预授权 Key 才能再次入网。

---

## 一、客户端侧（已在 SyRemote 内置生效）

客户端实现位于 [`src/core/quota.js`](../src/core/quota.js) 与 [`src/main/main.js`](../src/main/main.js)：

1. **精准区分直连与中转**：在 `tailscale status --json` 中，只要 peer 的 `CurAddr` 非空即判定为 P2P 直连（忽略代表主区域的 `Relay` 字段），直连流量仅记入 `directBytesUsed`（免费展示），不扣减中转额度；`CurAddr` 为空时新增的 `RxBytes + TxBytes` 差值才计入 `relayBytesUsed`。
2. **后台持续计费（最小化托盘也生效）**：主进程每 3 秒静默轮询一次 `status --json`，流量累加持久化到 `SyRemoteData/quota.json`（安装版在 `%ProgramData%\SyRemote\quota.json`）。
3. **满 200 MB 自动失效**：
   - 立即关闭所有内嵌远程桌面 Viewer 窗口；
   - 关闭 `tailscale serve` 并停止本地 `TailRemote.exe`；
   - 执行 `tailscale logout` 彻底注销本机节点；
   - 弹出顶部红色提示并引导重新申请预授权 Key 入网（重新入网成功后额度自动清零至 `0 / 200 MB`）。
4. **本地真机快速验收**：启动前可设置环境变量 `SYREMOTE_RELAY_LIMIT_MB=1`（1 MB 上限），无需消耗 200 MB 即可验证自动注销流程。

---

## 二、服务端防绕过方案（自建 DERP + Headscale 强制限流）

> **为什么需要服务端兜底？**
> 客户端统计体验好、零改服务端，但懂技术的用户如果手动删除 `quota.json` 或改用官方 `tailscale.exe` 连你的 Headscale，就能绕过客户端限制。要在协议层彻底防绕过，只需在**自建 DERP 服务器**加一层按节点公钥（`NodePublic`）计费，满 200 MB 直接断流并调用 Headscale API 过期该节点。

### 架构原理

```mermaid
flowchart LR
    A[节点 A] -- "P2P 直连 UDP (天然不经过 DERP)" --> B[节点 B]
    A -- "无法打洞 -> 走自建 DERP" --> D["自建 derper (含 200MB 计数器)"]
    D --> B
    D -- "单节点累计 >= 200MB" --> K["1. 断开 DERP 连接"]
    D -- "POST /api/v1/node/{id}/expire" --> H[Headscale 控制面]
    H -- "下发节点过期" --> A
```

因为 **P2P 直连流量根本不经过 DERP 服务器**，在 `derper` 上按 `NodePublic` 统计字节数天然满足「**直连零计费、只有中转才计费**」，且客户端完全无法篡改。

### 第 1 步：Headscale 禁用公共 DERP，只保留自建 DERP

在 Headscale 的 `config.yaml` 中关闭官方 DERP 列表，防止客户端绕去 Tailscale 公共中转：

```yaml
derp:
  server:
    enabled: false
  urls: []                       # 关键：不拉取 Tailscale 公共 DERPMap
  paths:
    - /etc/headscale/derp.yaml   # 只下发你自己的自建 DERP
  auto_update_enabled: false
```

### 第 2 步：在自建 `derper` 增加按 `NodePublic` 的 200 MB 限额拦截

Tailscale 开源的 `derper`（`tailscale.com/derp/derp_server.go`）在 `sendPacket(dst, src, contents)` 中转发每一帧加密数据包，直接持有源公钥 `src key.NodePublic` 和目标公钥 `dst key.NodePublic` 以及负载长度 `len(contents)`。

核心 Go 模块示例（可直接编入自建 `derper`）：

```go
package derp

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"sync"
	"time"

	"tailscale.com/types/key"
)

const DefaultRelayLimitBytes int64 = 200 * 1024 * 1024 // 200 MiB

type RelayQuotaGuard struct {
	mu           sync.Mutex
	limitBytes   int64
	used         map[key.NodePublic]int64
	expired      map[key.NodePublic]bool
	headscaleURL string // e.g. "http://127.0.0.1:8080"
	headscaleKey string // Headscale API key
	httpClient   *http.Client
}

func NewRelayQuotaGuard(headscaleURL, apiKey string, limitBytes int64) *RelayQuotaGuard {
	if limitBytes <= 0 {
		limitBytes = DefaultRelayLimitBytes
	}
	return &RelayQuotaGuard{
		limitBytes:   limitBytes,
		used:         make(map[key.NodePublic]int64),
		expired:      make(map[key.NodePublic]bool),
		headscaleURL: headscaleURL,
		headscaleKey: apiKey,
		httpClient:   &http.Client{Timeout: 5 * time.Second},
	}
}

// AllowAndRecord 在 derp_server.go 的 sendPacket 中调用。
// 返回 false 时立即丢弃该帧并踢掉对应客户端连接。
func (g *RelayQuotaGuard) AllowAndRecord(src, dst key.NodePublic, n int64) (srcOK, dstOK bool) {
	g.mu.Lock()
	defer g.mu.Unlock()

	check := func(k key.NodePublic) bool {
		if g.expired[k] {
			return false
		}
		g.used[k] += n
		if g.used[k] >= g.limitBytes {
			g.expired[k] = true
			go g.expireNodeInHeadscale(k.String())
			return false
		}
		return true
	}

	return check(src), check(dst)
}

func (g *RelayQuotaGuard) expireNodeInHeadscale(nodePublicKey string) {
	// 1. 查询 Headscale 节点列表匹配 node_key（可用内存缓存加速）
	req, _ := http.NewRequest("GET", g.headscaleURL+"/api/v1/node", nil)
	req.Header.Set("Authorization", "Bearer "+g.headscaleKey)
	resp, err := g.httpClient.Do(req)
	if err != nil {
		fmt.Fprintf(os.Stderr, "headscale list nodes error: %v\n", err)
		return
	}
	defer resp.Body.Close()

	var payload struct {
		Nodes []struct {
			ID      string `json:"id"`
			NodeKey string `json:"nodeKey"`
		} `json:"nodes"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return
	}

	for _, n := range payload.Nodes {
		if n.NodeKey == nodePublicKey {
			// 2. 立即过期该节点（客户端需重新申请 Pre-Auth Key 入网）
			expReq, _ := http.NewRequest("POST",
				fmt.Sprintf("%s/api/v1/node/%s/expire", g.headscaleURL, n.ID),
				bytes.NewReader(nil))
			expReq.Header.Set("Authorization", "Bearer "+g.headscaleKey)
			if expResp, err := g.httpClient.Do(expReq); err == nil {
				expResp.Body.Close()
			}
			return
		}
	}
}
```

### 第 3 步：在 `derp_server.go` 挂接两行

在 `derp_server.go` 的转发路径（`Server.sendPacket`）中调用：

```go
srcOK, dstOK := s.quotaGuard.AllowAndRecord(srcKey, dstKey, int64(len(contents)))
if !srcOK {
    // 源节点已超 200MB：立即关闭源客户端 DERP 连接
    s.closeClientLocked(srcKey)
    return nil
}
if !dstOK {
    s.closeClientLocked(dstKey)
    return nil
}
```

### 第 4 步：与客户端的协同体验

- **正常用户**：客户端 SyRemote 实时展示 `中转 XX.X MB / 200.0 MB` 进度条，到达 200 MB 时客户端自动关停远程会话并优雅退出；
- **试图绕过者**：即便修改了本地 `quota.json` 或换用官方 Tailscale 客户端，只要继续走你的自建 DERP 满 200 MB，服务端立刻在 DERP 层断流并通过 Headscale API 使该节点彻底过期，客户端重连会收到 `NeedsLogin`，必须重新向你申请新 Key 才能入网。
