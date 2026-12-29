package syremotets

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const maxAccountResponseBytes = 1 << 20 // 1 MiB

type accountAPIEnvelope struct {
	OK        bool            `json:"ok"`
	Status    int             `json:"status"`
	Data      json.RawMessage `json:"data,omitempty"`
	Error     string          `json:"error,omitempty"`
	ErrorCode string          `json:"errorCode,omitempty"`
}

func normalizeAccountServerURL(raw string) (string, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	if trimmed == "" {
		return "", errors.New("请先填写控制服务器地址")
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" {
		return "", errors.New("控制服务器地址格式无效")
	}
	host := strings.ToLower(u.Hostname())
	isLoopback := host == "localhost" || host == "127.0.0.1" || host == "::1"
	if u.Scheme != "https" && !(u.Scheme == "http" && isLoopback) {
		return "", errors.New("控制服务器地址必须使用 https://")
	}
	return trimmed, nil
}

// AccountAPIRequest proxies an authenticated or unauthenticated JSON request to
// <serverURL>/syremote/api<path> and returns a structured JSON envelope so the
// Android WebView never hits CORS restrictions on file:// origins.
func AccountAPIRequest(
	method string,
	serverURL string,
	apiPath string,
	token string,
	bodyJSON string,
) (string, error) {
	base, err := normalizeAccountServerURL(serverURL)
	if err != nil {
		b, _ := json.Marshal(accountAPIEnvelope{
			OK:        false,
			Status:    400,
			Error:     err.Error(),
			ErrorCode: "INVALID_SERVER",
		})
		return string(b), nil
	}

	m := strings.ToUpper(strings.TrimSpace(method))
	switch m {
	case http.MethodGet, http.MethodPost, http.MethodPatch, http.MethodDelete:
	default:
		b, _ := json.Marshal(accountAPIEnvelope{
			OK:        false,
			Status:    400,
			Error:     "unsupported HTTP method",
			ErrorCode: "INVALID_METHOD",
		})
		return string(b), nil
	}

	cleanPath := strings.TrimSpace(apiPath)
	if !strings.HasPrefix(cleanPath, "/") {
		cleanPath = "/" + cleanPath
	}

	fullURL := base + "/syremote/api" + cleanPath
	var bodyReader io.Reader
	if strings.TrimSpace(bodyJSON) != "" && m != http.MethodGet {
		bodyReader = bytes.NewBufferString(bodyJSON)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, m, fullURL, bodyReader)
	if err != nil {
		return "", fmt.Errorf("create request: %w", err)
	}
	req.Header.Set("Accept", "application/json")
	if bodyReader != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if tok := strings.TrimSpace(token); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}

	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		b, _ := json.Marshal(accountAPIEnvelope{
			OK:        false,
			Status:    0,
			Error:     "无法连接服务器: " + err.Error(),
			ErrorCode: "NETWORK_ERROR",
		})
		return string(b), nil
	}
	defer resp.Body.Close()

	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, maxAccountResponseBytes))
	if err != nil {
		b, _ := json.Marshal(accountAPIEnvelope{
			OK:        false,
			Status:    resp.StatusCode,
			Error:     "读取服务器响应失败: " + err.Error(),
			ErrorCode: "READ_ERROR",
		})
		return string(b), nil
	}

	env := accountAPIEnvelope{
		OK:     resp.StatusCode >= 200 && resp.StatusCode < 300,
		Status: resp.StatusCode,
	}

	trimmedBody := bytes.TrimSpace(rawBody)
	if env.OK {
		if len(trimmedBody) > 0 && json.Valid(trimmedBody) {
			env.Data = json.RawMessage(trimmedBody)
			if m == http.MethodGet && cleanPath == "/devices" && token != "" && resp.Request.URL.String() == fullURL {
				syncRelayAuthority(base, trimmedBody)
			}
		} else {
			env.Data = json.RawMessage(`{}`)
		}
	} else {
		var errObj struct {
			Error     string `json:"error"`
			ErrorCode string `json:"errorCode"`
		}
		if json.Unmarshal(trimmedBody, &errObj) == nil && strings.TrimSpace(errObj.Error) != "" {
			env.Error = errObj.Error
			env.ErrorCode = errObj.ErrorCode
		} else if resp.StatusCode == http.StatusNotFound {
			env.Error = "服务器尚未启用 SyRemote 多用户服务（请在 Headscale 配置中开启 syremote.enabled: true）"
			env.ErrorCode = "NOT_ENABLED"
		} else {
			env.Error = fmt.Sprintf("服务器返回错误 (%d)", resp.StatusCode)
			env.ErrorCode = "HTTP_ERROR"
		}
	}

	out, err := json.Marshal(env)
	if err != nil {
		return "", err
	}
	return string(out), nil
}

// WaitAndProbeAssistTarget polls the embedded Tailscale NetMap until the
// dynamically granted cross-user peer appears and probes its TailRemote HTTPS
// endpoint, returning JSON `{reachable, url}`.
func WaitAndProbeAssistTarget(
	targetNodeID string,
	targetDNSName string,
	fallbackURL string,
	timeoutSec int,
) (string, error) {
	if timeoutSec <= 0 || timeoutSec > 20 {
		timeoutSec = 10
	}

	rt.mu.Lock()
	lb := rt.backend
	client := rt.httpClient
	rt.mu.Unlock()

	cleanID := strings.TrimSpace(targetNodeID)
	cleanDNS := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(targetDNSName), "."))

	deadline := time.Now().Add(time.Duration(timeoutSec) * time.Second)
	for time.Now().Before(deadline) {
		if lb != nil && client != nil {
			if st := lb.Status(); st != nil {
				for _, p := range st.Peer {
					if p == nil {
						continue
					}
					dto := peerToDTO(p)
					matched := (cleanID != "" && dto.ID == cleanID) ||
						(cleanDNS != "" && strings.EqualFold(dto.DNSName, cleanDNS))
					if !matched {
						continue
					}
					probeHost := dto.DNSName
					if probeHost == "" {
						probeHost = cleanDNS
					}
					ctx, cancel := context.WithTimeout(context.Background(), 2500*time.Millisecond)
					pr := probeDeviceURLs(ctx, client, probeHost)
					cancel()
					if pr.Reachable && pr.URL != "" {
						b, _ := json.Marshal(map[string]any{
							"reachable":      true,
							"url":            pr.URL,
							"activeSessions": pr.ActiveSessions,
						})
						return string(b), nil
					}
				}
			}
		}
		time.Sleep(700 * time.Millisecond)
	}

	finalURL := strings.TrimSpace(fallbackURL)
	if finalURL == "" && cleanDNS != "" {
		finalURL = "https://" + cleanDNS + "/"
	}
	b, _ := json.Marshal(map[string]any{
		"reachable": false,
		"url":       finalURL,
	})
	return string(b), nil
}

// Do not apply a directory response to a different network or local device.
func syncRelayAuthority(base string, body []byte) {
	var data struct {
		Devices []struct {
			ID       uint64       `json:"id"`
			NodeKey  string       `json:"nodeKey"`
			DeviceID string       `json:"deviceId"`
			Source   string       `json:"quotaSource"`
			Report   *ServerQuota `json:"relayQuota"`
		} `json:"devices"`
	}
	if json.Unmarshal(body, &data) != nil {
		return
	}
	rt.mu.Lock()
	lb, tracker, server := rt.backend, rt.quota, rt.loginServer
	rt.mu.Unlock()
	if lb == nil || tracker == nil || strings.TrimRight(server, "/") != base {
		return
	}
	st := lb.Status()
	if st == nil || st.Self == nil {
		return
	}
	for _, d := range data.Devices {
		id := strconv.FormatUint(d.ID, 10)
		if id == string(st.Self.ID) && d.DeviceID != "" && d.NodeKey == st.Self.PublicKey.String() {
			tracker.setAuthority(id, d.Source, d.Report)
			return
		}
	}
}
