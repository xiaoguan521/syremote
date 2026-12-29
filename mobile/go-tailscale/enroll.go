package syremotets

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const defaultRelayLimitBytes int64 = 200 * 1024 * 1024

var (
	reAuthKey    = regexp.MustCompile(`(?i)\b(hskey-auth-[a-z0-9_-]+|tskey-auth-[a-z0-9_-]+)\b`)
	reControlURL = regexp.MustCompile(`https?://[^\s"'<>]+`)
	reFlagServer = regexp.MustCompile(`(?i)--login-server(?:=|\s+)(https?://[^\s"'<>]+)`)
	reFlagKey    = regexp.MustCompile(`(?i)--auth-?key(?:=|\s+)([^\s"'<>]+)`)
	reFlagHost   = regexp.MustCompile(`(?i)--hostname(?:=|\s+)([a-zA-Z0-9._-]+)`)
)

// ParsedEnroll holds parsed Headscale control URL, pre-auth key, and optional hostname.
type ParsedEnroll struct {
	LoginServer string `json:"loginServer"`
	AuthKey     string `json:"authKey"`
	Hostname    string `json:"hostname"`
}

func parseEnrollString(raw string) ParsedEnroll {
	text := strings.TrimSpace(raw)
	if text == "" {
		return ParsedEnroll{}
	}

	var out ParsedEnroll

	// 1. Try URL with query parameters (?key=...&server=...&hostname=...)
	for _, match := range reControlURL.FindAllString(text, -1) {
		cleaned := strings.TrimRight(match, ".,;:!?)]}\"'")
		u, err := url.Parse(cleaned)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			continue
		}
		q := u.Query()
		key := firstNonEmpty(q.Get("key"), q.Get("authkey"), q.Get("auth_key"), q.Get("authKey"))
		srv := firstNonEmpty(q.Get("server"), q.Get("login_server"), q.Get("loginServer"), q.Get("control"))
		host := firstNonEmpty(q.Get("hostname"), q.Get("host"), q.Get("name"))

		if key != "" && out.AuthKey == "" {
			out.AuthKey = strings.TrimSpace(key)
		}
		if host != "" && out.Hostname == "" {
			out.Hostname = strings.TrimSpace(host)
		}
		if srv != "" && out.LoginServer == "" {
			out.LoginServer = strings.TrimRight(strings.TrimSpace(srv), "/")
		} else if out.LoginServer == "" {
			// Use origin of the invite/server URL
			out.LoginServer = fmt.Sprintf("%s://%s", u.Scheme, u.Host)
		}
	}

	// 2. Try CLI flags (--login-server, --authkey, --hostname)
	if m := reFlagServer.FindStringSubmatch(text); len(m) == 2 && out.LoginServer == "" {
		out.LoginServer = strings.TrimRight(strings.TrimSpace(m[1]), "/")
	}
	if m := reFlagKey.FindStringSubmatch(text); len(m) == 2 && out.AuthKey == "" {
		out.AuthKey = strings.TrimSpace(m[1])
	}
	if m := reFlagHost.FindStringSubmatch(text); len(m) == 2 && out.Hostname == "" {
		out.Hostname = strings.TrimSpace(m[1])
	}

	// 3. Fallback: extract bare hskey-auth-* / tskey-auth-* anywhere in text
	if out.AuthKey == "" {
		if m := reAuthKey.FindStringSubmatch(text); len(m) == 2 {
			out.AuthKey = m[1]
		}
	}

	// 4. Bare raw key pasted directly
	if out.AuthKey == "" && !strings.ContainsAny(text, " \t\r\n") && !strings.Contains(text, "://") && len(text) >= 16 {
		out.AuthKey = text
	}

	return out
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

// RelayQuotaSnapshot matches the desktop frontend JSON contract.
type RelayQuotaSnapshot struct {
	ServerManaged   bool         `json:"serverManaged"`
	ServerStatus    *ServerQuota `json:"serverStatus,omitempty"`
	RelayBytesUsed  int64        `json:"relayBytesUsed"`
	DirectBytesUsed int64        `json:"directBytesUsed"`
	LimitBytes      int64        `json:"limitBytes"`
	RemainingBytes  int64        `json:"remainingBytes"`
	Percent         int          `json:"percent"`
	Expired         bool         `json:"expired"`
}

type peerCounter struct {
	Rx int64 `json:"rx"`
	Tx int64 `json:"tx"`
}

type ServerQuota struct {
	UsedBytes  int64  `json:"usedBytes"`
	LimitBytes int64  `json:"limitBytes"`
	Metered    bool   `json:"metered"`
	Blocked    bool   `json:"blocked"`
	Generation int64  `json:"generation"`
	Action     string `json:"action"`
}

type quotaStateFile struct {
	ServerManaged   bool                   `json:"serverManaged"`
	NodeID          string                 `json:"nodeId"`
	RelayBytesUsed  int64                  `json:"relayBytesUsed"`
	DirectBytesUsed int64                  `json:"directBytesUsed"`
	LastPeerTotals  map[string]peerCounter `json:"lastPeerTotals"`
}

type relayQuotaTracker struct {
	report     *ServerQuota
	mu         sync.Mutex
	filePath   string
	limitBytes int64
	state      quotaStateFile
}

func newRelayQuotaTracker(filePath string, limitBytes int64) *relayQuotaTracker {
	if limitBytes <= 0 {
		limitBytes = defaultRelayLimitBytes
	}
	t := &relayQuotaTracker{
		filePath:   filePath,
		limitBytes: limitBytes,
		state: quotaStateFile{
			LastPeerTotals: make(map[string]peerCounter),
		},
	}
	t.load()
	return t
}

func (t *relayQuotaTracker) load() {
	if t.filePath == "" {
		return
	}
	data, err := os.ReadFile(t.filePath)
	if err != nil {
		return
	}
	var st quotaStateFile
	if err := json.Unmarshal(data, &st); err == nil {
		if st.LastPeerTotals == nil {
			st.LastPeerTotals = make(map[string]peerCounter)
		}
		t.state = st
	}
}

func (t *relayQuotaTracker) saveLocked() {
	if t.filePath == "" {
		return
	}
	_ = os.MkdirAll(filepath.Dir(t.filePath), 0o700)
	data, err := json.MarshalIndent(t.state, "", "  ")
	if err != nil {
		return
	}
	_ = os.WriteFile(t.filePath, data, 0o600)
}

func (t *relayQuotaTracker) setAuthority(nodeID, source string, report *ServerQuota) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if nodeID == "" || t.state.NodeID != nodeID || (source != "local" && source != "server") {
		return
	}
	managed := source == "server"
	if managed != t.state.ServerManaged {
		t.state.ServerManaged = managed
		t.state.LastPeerTotals = make(map[string]peerCounter)
		t.saveLocked()
	}
	t.report = report
}

func (t *relayQuotaTracker) Record(nodeID string, peers []NodeInfoDTO) RelayQuotaSnapshot {
	t.mu.Lock()
	defer t.mu.Unlock()

	if nodeID != "" && t.state.NodeID != nodeID {
		t.report = nil
		t.state = quotaStateFile{
			NodeID:         nodeID,
			LastPeerTotals: make(map[string]peerCounter),
		}
	}

	changed := false
	for _, p := range peers {
		prev, ok := t.state.LastPeerTotals[p.ID]
		var deltaRx, deltaTx int64
		if ok {
			if p.RxBytes >= prev.Rx {
				deltaRx = p.RxBytes - prev.Rx
			} else {
				deltaRx = p.RxBytes
			}
			if p.TxBytes >= prev.Tx {
				deltaTx = p.TxBytes - prev.Tx
			} else {
				deltaTx = p.TxBytes
			}
		}
		t.state.LastPeerTotals[p.ID] = peerCounter{Rx: p.RxBytes, Tx: p.TxBytes}
		delta := deltaRx + deltaTx
		if delta > 0 {
			changed = true
			if p.IsDirect != nil && *p.IsDirect {
				t.state.DirectBytesUsed += delta
			} else if p.IsDirect != nil && !t.state.ServerManaged {
				t.state.RelayBytesUsed += delta
			}
		}
	}

	if changed {
		t.saveLocked()
	}
	return t.snapshotLocked()
}

func (t *relayQuotaTracker) Snapshot() RelayQuotaSnapshot {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.snapshotLocked()
}

func (t *relayQuotaTracker) snapshotLocked() RelayQuotaSnapshot {
	used, limit := t.state.RelayBytesUsed, t.limitBytes
	if t.state.ServerManaged {
		used, limit = 0, 0
		if t.report != nil {
			used, limit = t.report.UsedBytes, t.report.LimitBytes
		}
	}
	rem := limit - used
	if rem < 0 {
		rem = 0
	}
	pct := 0
	if limit > 0 {
		pct = int((used * 100) / limit)
		if pct > 100 {
			pct = 100
		}
	}
	return RelayQuotaSnapshot{
		ServerManaged: t.state.ServerManaged, ServerStatus: t.report,
		RelayBytesUsed:  used,
		DirectBytesUsed: t.state.DirectBytesUsed,
		LimitBytes:      limit,
		RemainingBytes:  rem,
		Percent:         pct,
		Expired:         !t.state.ServerManaged && used >= limit,
	}
}

// ProbeResultDTO holds TailRemote host reachability probe status.
type ProbeResultDTO struct {
	Reachable         bool            `json:"reachable"`
	URL               string          `json:"url,omitempty"`
	Status            int             `json:"status"`
	Info              json.RawMessage `json:"info,omitempty"`
	ActiveSessions    int             `json:"activeSessions,omitempty"`
	ControllerPeerIDs []string        `json:"controllerPeerIds,omitempty"`
}

func candidateDeviceURLs(dnsName string) []string {
	clean := strings.TrimSuffix(strings.TrimSpace(dnsName), ".")
	if clean == "" {
		return nil
	}
	return []string{
		fmt.Sprintf("https://%s:7443/", clean),
		fmt.Sprintf("https://%s/", clean),
	}
}

func validateViewerURL(raw string) error {
	trimmed := strings.TrimSpace(raw)
	u, err := url.Parse(trimmed)
	if err != nil {
		return fmt.Errorf("invalid url: %w", err)
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return fmt.Errorf("viewer url must use https")
	}
	if u.User != nil {
		return fmt.Errorf("viewer url must not contain credentials")
	}
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if host == "" || host == "localhost" || host == "127.0.0.1" || host == "::1" {
		return fmt.Errorf("viewer url host is invalid")
	}
	port := u.Port()
	if port != "" && port != "443" && port != "7443" {
		return fmt.Errorf("viewer url port %s is not allowed", port)
	}
	return nil
}

type tailremoteStatusSummary struct {
	Connections int `json:"connections"`
	Sessions    []struct {
		ConnectionState string `json:"connectionState"`
		PeerID          string `json:"peerId"`
	} `json:"sessions"`
}

func fetchActiveSessions(ctx context.Context, client *http.Client, base string) (int, []string) {
	statusURL := strings.TrimRight(base, "/") + "/api/status"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, statusURL, nil)
	if err != nil {
		return 0, nil
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return 0, nil
	}
	var st tailremoteStatusSummary
	if err := json.NewDecoder(resp.Body).Decode(&st); err != nil {
		return 0, nil
	}
	active := 0
	seen := make(map[string]struct{})
	var peerIDs []string
	for _, s := range st.Sessions {
		state := strings.ToLower(strings.TrimSpace(s.ConnectionState))
		if state == "closed" || state == "failed" {
			continue
		}
		active++
		if pid := strings.TrimSpace(s.PeerID); pid != "" {
			if _, ok := seen[pid]; !ok {
				seen[pid] = struct{}{}
				peerIDs = append(peerIDs, pid)
			}
		}
	}
	if active == 0 && st.Connections > 0 {
		active = st.Connections
	}
	return active, peerIDs
}

func probeDeviceURLs(ctx context.Context, client *http.Client, dnsName string) ProbeResultDTO {
	urls := candidateDeviceURLs(dnsName)
	for _, base := range urls {
		infoURL := strings.TrimRight(base, "/") + "/api/device"
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, infoURL, nil)
		if err != nil {
			continue
		}
		resp, err := client.Do(req)
		if err != nil {
			continue
		}
		if resp.StatusCode == http.StatusUnauthorized {
			_ = resp.Body.Close()
			return ProbeResultDTO{
				Reachable: true,
				URL:       base,
				Status:    resp.StatusCode,
			}
		}
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			var obj map[string]any
			var raw json.RawMessage
			decErr := json.NewDecoder(resp.Body).Decode(&raw)
			_ = resp.Body.Close()
			if decErr == nil && json.Unmarshal(raw, &obj) == nil && obj != nil {
				active, peerIDs := fetchActiveSessions(ctx, client, base)
				return ProbeResultDTO{
					Reachable:         true,
					URL:               base,
					Status:            resp.StatusCode,
					Info:              raw,
					ActiveSessions:    active,
					ControllerPeerIDs: peerIDs,
				}
			}
			continue
		}
		_ = resp.Body.Close()
	}
	return ProbeResultDTO{Reachable: false}
}

func probeAllPeers(ctx context.Context, client *http.Client, peers []NodeInfoDTO) []DeviceEntryDTO {
	out := make([]DeviceEntryDTO, len(peers))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 8)

	for i, peer := range peers {
		out[i] = DeviceEntryDTO{NodeInfoDTO: peer}
		if !peer.Online || peer.DNSName == "" {
			continue
		}
		wg.Add(1)
		go func(idx int, p NodeInfoDTO) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			probeCtx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
			defer cancel()
			out[idx].Probe = probeDeviceURLs(probeCtx, client, p.DNSName)
		}(i, peer)
	}
	wg.Wait()
	return out
}
