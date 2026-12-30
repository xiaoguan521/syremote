package syremotets

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"tailscale.com/hostinfo"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnauth"
	"tailscale.com/ipn/ipnlocal"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/ipn/store"
	"tailscale.com/net/netmon"
	"tailscale.com/net/tsaddr"
	"tailscale.com/net/tsdial"
	"tailscale.com/tailcfg"
	"tailscale.com/tsd"
	"tailscale.com/types/logger"
	"tailscale.com/types/logid"
	"tailscale.com/wgengine"
	"tailscale.com/wgengine/netstack"
)

// PlatformCallback bridges Go Tailscale engine events to Android Kotlin VpnService.
type PlatformCallback interface {
	ProtectFD(fd int) bool
	ConfigureVPN(configJSON string) (int, error)
	CloseVPN()
	OnLog(line string)
}

// NodeInfoDTO matches the desktop SyRemote frontend NodeInfo contract.
type NodeInfoDTO struct {
	ID             string   `json:"id"`
	PublicKey      string   `json:"publicKey"`
	HostName       string   `json:"hostName"`
	DNSName        string   `json:"dnsName"`
	OS             string   `json:"os"`
	Online         bool     `json:"online"`
	Active         bool     `json:"active"`
	IPs            []string `json:"ips"`
	IPv4           string   `json:"ipv4"`
	IPv6           string   `json:"ipv6"`
	Relay          string   `json:"relay"`
	CurAddr        string   `json:"curAddr"`
	IsDirect       *bool    `json:"isDirect"`
	RxBytes        int64    `json:"rxBytes"`
	TxBytes        int64    `json:"txBytes"`
	LastSeen       string   `json:"lastSeen"`
	ExitNodeOption bool     `json:"exitNodeOption"`
	ExitNode       bool     `json:"exitNode"`
	Tags           []string `json:"tags"`
}

// DeviceEntryDTO combines a NodeInfoDTO with its TailRemote reachability probe.
type DeviceEntryDTO struct {
	NodeInfoDTO
	Probe ProbeResultDTO `json:"probe"`
}

// StatusDTO holds the Tailscale backend status snapshot.
type StatusDTO struct {
	BackendState string        `json:"backendState"`
	SelfNode     *NodeInfoDTO  `json:"selfNode"`
	Peers        []NodeInfoDTO `json:"peers"`
	Health       []string      `json:"health"`
}

// MobileConfigDTO holds user preferences exposed to the mobile web UI.
type MobileConfigDTO struct {
	LoginServer  string `json:"loginServer"`
	Hostname     string `json:"hostname"`
	ExitNode     string `json:"exitNode"`
	ExitAllowLAN bool   `json:"exitAllowLan"`
}

// DevicesResponseDTO is returned by GetDevicesJSON to the mobile web UI.
type DevicesResponseDTO struct {
	OK        bool               `json:"ok"`
	Status    *StatusDTO         `json:"status,omitempty"`
	Devices   []DeviceEntryDTO   `json:"devices"`
	Error     string             `json:"error,omitempty"`
	Quota     RelayQuotaSnapshot `json:"quota"`
	Config    MobileConfigDTO    `json:"config"`
	VPNActive bool               `json:"vpnActive"`
}

type engineRuntime struct {
	mu           sync.Mutex
	dataDir      string
	callback     PlatformCallback
	multiTUN     *multiTUN
	facade       *vpnFacade
	netMon       *netmon.Monitor
	engine       wgengine.Engine
	backend      *ipnlocal.LocalBackend
	dialer       *tsdial.Dialer
	httpClient   *http.Client
	quota        *relayQuotaTracker
	vpnActive    bool
	initialized  bool
	loginServer  string
	hostname     string
	quotaTripped bool
}

var rt engineRuntime

// Serialize lifecycle transitions separately. Engine construction calls back
// synchronously into logging, hostname and VPN hooks that acquire rt.mu.
var lifecycleMu sync.Mutex

func logLine(format string, args ...any) {
	msg := fmt.Sprintf(format, args...)
	log.Printf("[syremotets] %s", msg)
	rt.mu.Lock()
	cb := rt.callback
	rt.mu.Unlock()
	if cb != nil {
		cb.OnLog(msg)
	}
}

// Init starts the embedded Tailscale LocalBackend in the given private dataDir.
func Init(dataDir string, hostname string, cb PlatformCallback) error {
	lifecycleMu.Lock()
	defer lifecycleMu.Unlock()

	rt.mu.Lock()
	if rt.initialized {
		// An Activity may have captured nil just before the service bound.
		if cb != nil {
			rt.callback = cb
		}
		rt.mu.Unlock()
		if cb != nil {
			setPlatformProtect(cb.ProtectFD)
		}
		return nil
	}

	rt.mu.Unlock()
	if strings.TrimSpace(dataDir) == "" {
		return errors.New("dataDir is required")
	}

	// Ensure Android-safe directories for Tailscale logpolicy and caches.
	_ = os.MkdirAll(dataDir, 0o700)
	logsDir := filepath.Join(dataDir, "logs")
	cacheDir := filepath.Join(dataDir, "cache")
	tmpDir := filepath.Join(dataDir, "tmp")
	_ = os.MkdirAll(logsDir, 0o700)
	_ = os.MkdirAll(cacheDir, 0o700)
	_ = os.MkdirAll(tmpDir, 0o700)

	_ = os.Setenv("HOME", dataDir)
	_ = os.Setenv("XDG_CACHE_HOME", cacheDir)
	_ = os.Setenv("XDG_CONFIG_HOME", dataDir)
	_ = os.Setenv("TS_LOGS_DIR", logsDir)
	_ = os.Setenv("TMPDIR", tmpDir)

	registerAndroidInterfaceGetter()

	cleanHost := strings.TrimSpace(hostname)
	if cleanHost == "" {
		cleanHost = "syremote-android"
	}
	hostinfo.SetHostnameFn(func() (string, error) {
		rt.mu.Lock()
		h := rt.hostname
		rt.mu.Unlock()
		if h != "" {
			return h, nil
		}
		return cleanHost, nil
	})
	hostinfo.SetApp("syremote-android")

	rt.mu.Lock()
	rt.dataDir = dataDir
	rt.callback = cb
	rt.hostname = cleanHost
	rt.quota = newRelayQuotaTracker(filepath.Join(dataDir, "relay-quota.json"), defaultRelayLimitBytes)
	rt.mu.Unlock()

	if cb != nil {
		setPlatformProtect(cb.ProtectFD)
	}

	logf := logger.Logf(func(format string, args ...any) {
		logLine(format, args...)
	})

	sys := tsd.NewSystem()
	stateFile := filepath.Join(dataDir, "tailscaled.state")
	st, err := store.New(logf, stateFile)
	if err != nil {
		return fmt.Errorf("create state store: %w", err)
	}
	sys.Set(st)

	netMon, err := netmon.New(sys.Bus.Get(), logf)
	if err != nil {
		return fmt.Errorf("create netmon: %w", err)
	}

	mtun := newMultiTUN()
	dialer := new(tsdial.Dialer)

	facade := newVPNFacade(defaultAndroidMTU, func(cfg VPNRouteConfig) error {
		rt.mu.Lock()
		callback := rt.callback
		rt.mu.Unlock()
		if callback == nil {
			return errors.New("VPN service unavailable")
		}
		raw, err := json.Marshal(cfg)
		if err != nil {
			return err
		}
		fd, err := callback.ConfigureVPN(string(raw))
		if err != nil {
			return err
		}
		if fd < 0 {
			return errors.New("VPN interface unavailable")
		}
		dev, _, err := wrapTunFD(fd)
		if err != nil {
			return fmt.Errorf("wrap android tun fd %d: %w", fd, err)
		}
		mtun.replace(dev)
		rt.mu.Lock()
		rt.vpnActive = true
		rt.mu.Unlock()
		logLine("Android TUN established (fd=%d, addrs=%v, routes=%d)", fd, cfg.Addresses, len(cfg.Routes))
		return nil
	})

	facade.suspend()
	eng, err := wgengine.NewUserspaceEngine(logf, wgengine.Config{
		Tun:            mtun,
		Router:         facade,
		DNS:            facade,
		ReconfigureVPN: facade.ReconfigureVPN,
		Dialer:         dialer,
		SetSubsystem:   sys.Set,
		NetMon:         netMon,
		HealthTracker:  sys.HealthTracker.Get(),
		Metrics:        sys.UserMetricsRegistry(),
		EventBus:       sys.Bus.Get(),
	})
	if err != nil {
		_ = mtun.Close()
		return fmt.Errorf("create userspace wgengine: %w", err)
	}
	sys.Set(eng)
	sys.HealthTracker.Get().SetMetricsRegistry(sys.UserMetricsRegistry())

	ns, err := netstack.Create(logf, sys.Tun.Get(), eng, sys.MagicSock.Get(), dialer, sys.DNSManager.Get(), sys.ProxyMapper())
	if err != nil {
		eng.Close()
		return fmt.Errorf("create netstack: %w", err)
	}
	sys.Set(ns)
	ns.ProcessLocalIPs = false
	ns.ProcessSubnets = true

	if w, ok := sys.Tun.GetOK(); ok {
		w.Start()
	}

	var privID logid.PrivateID
	_ = privID.UnmarshalText([]byte("dead0000dead0000dead0000dead0000dead0000dead0000dead0000dead0000"))

	lb, err := ipnlocal.NewLocalBackend(logf, privID.Public(), sys, 0)
	if err != nil {
		eng.Close()
		return fmt.Errorf("create local backend: %w", err)
	}
	if err := ns.Start(lb); err != nil {
		eng.Close()
		return fmt.Errorf("start netstack: %w", err)
	}
	if err := lb.Start(ipn.Options{}); err != nil {
		eng.Close()
		return fmt.Errorf("start local backend: %w", err)
	}

	// Build an HTTP client that routes TailRemote /api/info probes directly via tsdial.
	transport := &http.Transport{
		DialContext:         dialer.UserDial,
		MaxIdleConnsPerHost: 4,
		IdleConnTimeout:     30 * time.Second,
	}

	prefs := lb.Prefs()
	rt.mu.Lock()
	rt.multiTUN = mtun
	rt.facade = facade
	rt.netMon = netMon
	rt.engine = eng
	rt.backend = lb
	rt.dialer = dialer
	rt.httpClient = &http.Client{
		Transport: transport,
		Timeout:   3 * time.Second,
	}
	rt.initialized = true

	// Hydrate cached prefs into runtime DTO fields.
	if prefs.Valid() {
		rt.loginServer = prefs.ControlURL()
		if prefs.Hostname() != "" {
			rt.hostname = prefs.Hostname()
		}
	}

	rt.mu.Unlock()
	logLine("Embedded Tailscale backend initialized (capability=%d)", tailcfg.CurrentCapabilityVersion)
	return nil
}

// UpdateInterfaces injects Android NetworkInterface JSON into Tailscale netmon.
func UpdateInterfaces(interfacesJSON string) error {
	ifaces, err := parseAndroidInterfacesJSON(interfacesJSON)
	if err != nil {
		return err
	}
	androidIfacesMu.Lock()
	androidIfacesList = ifaces
	androidIfacesMu.Unlock()

	rt.mu.Lock()
	nm := rt.netMon
	rt.mu.Unlock()
	if nm != nil {
		nm.InjectEvent()
	}
	return nil
}

// OnNetworkChanged updates Android interfaces and rebinds WireGuard sockets on Wi-Fi/5G switches.
func OnNetworkChanged(interfacesJSON string) error {
	if err := UpdateInterfaces(interfacesJSON); err != nil {
		return err
	}
	rt.mu.Lock()
	lb := rt.backend
	rt.mu.Unlock()
	if lb != nil {
		lb.DebugRebind()
	}
	logLine("Network link changed; rebinding WireGuard sockets")
	return nil
}

// ValidateViewerURL returns true only for strict https TailRemote URLs on port 443 or 7443.
func ValidateViewerURL(raw string) bool {
	return validateViewerURL(raw) == nil
}

// NotifyVPNGranted triggers VPN reconfiguration after Android VpnService permission is granted.
func NotifyVPNGranted() error {
	rt.mu.Lock()
	facade := rt.facade
	lb := rt.backend
	rt.mu.Unlock()
	if lb != nil {
		lb.DebugRebind()
	}
	if facade != nil {
		return facade.resume()
	}
	return nil
}

// Enroll joins a Headscale or Tailscale network using a control URL and pre-auth key.
func Enroll(loginServer string, authKey string, hostname string) error {
	rt.mu.Lock()
	lb := rt.backend
	rt.mu.Unlock()
	if lb == nil {
		return errors.New("backend not initialized")
	}

	prefs := ipn.NewPrefs()
	if cur := lb.Prefs(); cur.Valid() {
		prefs = cur.AsStruct()
	}

	cleanServer := strings.TrimRight(strings.TrimSpace(loginServer), "/")
	cleanKey := strings.TrimSpace(authKey)
	cleanHost := strings.TrimSpace(hostname)

	prefs.ControlURL = cleanServer
	prefs.LoggedOut = false
	prefs.WantRunning = true
	prefs.CorpDNS = true
	prefs.RouteAll = true
	if prefs.ExitNodeID == "" && !prefs.ExitNodeIP.IsValid() {
		prefs.ExitNodeAllowLANAccess = false
	}
	if cleanHost != "" {
		prefs.Hostname = cleanHost
	}

	rt.mu.Lock()
	rt.loginServer = cleanServer
	if cleanHost != "" {
		rt.hostname = cleanHost
	}
	rt.quotaTripped = false
	rt.mu.Unlock()

	if err := lb.Start(ipn.Options{UpdatePrefs: prefs, AuthKey: cleanKey}); err != nil {
		return err
	}
	// Start installs the control client but does not log in a fresh profile.
	// As in tsnet, drive the first login with the supplied pre-auth key.
	if lb.State() == ipn.NeedsLogin {
		return lb.StartLoginInteractive(context.Background())
	}
	return nil
}

// Connect sets WantRunning to true for an already enrolled profile.
func Connect() error {
	rt.mu.Lock()
	lb := rt.backend
	rt.mu.Unlock()
	if lb == nil {
		return errors.New("backend not initialized")
	}
	mp := &ipn.MaskedPrefs{
		Prefs:          ipn.Prefs{WantRunning: true},
		WantRunningSet: true,
	}
	_, err := lb.EditPrefs(mp)
	return err
}

// Disconnect pauses the Tailscale tunnel while keeping credentials intact.
func Disconnect() error {
	rt.mu.Lock()
	lb := rt.backend
	mtun := rt.multiTUN
	cb := rt.callback
	facade := rt.facade
	rt.mu.Unlock()
	if facade != nil {
		facade.suspend()
	}
	rt.mu.Lock()
	rt.vpnActive = false
	rt.mu.Unlock()
	if lb == nil {
		return nil
	}
	mp := &ipn.MaskedPrefs{
		Prefs:          ipn.Prefs{WantRunning: false},
		WantRunningSet: true,
	}
	_, err := lb.EditPrefs(mp)
	if mtun != nil {
		mtun.detach()
	}
	if cb != nil {
		cb.CloseVPN()
	}
	return err
}

// Logout signs out of Headscale/Tailscale and tears down the Android VPN interface.
func Logout() error {
	rt.mu.Lock()
	lb := rt.backend
	mtun := rt.multiTUN
	cb := rt.callback
	facade := rt.facade
	rt.mu.Unlock()
	if facade != nil {
		facade.suspend()
	}
	rt.mu.Lock()
	rt.vpnActive = false
	rt.mu.Unlock()
	if lb == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	err := lb.Logout(ctx, ipnauth.Self)
	if mtun != nil {
		mtun.detach()
	}
	if cb != nil {
		cb.CloseVPN()
	}
	return err
}

func canExit(p *ipnstate.PeerStatus) bool {
	return p.ExitNodeOption || (p.AllowedIPs != nil && tsaddr.ContainsExitRoutes(*p.AllowedIPs))
}

// Validate the selected identity against the current network map, independently
// of remote desktop availability. Clearing must also work for vanished peers.
func exitPrefs(st *ipnstate.Status, id, publicKey string, allowLAN bool) (*ipn.MaskedPrefs, error) {
	mp := &ipn.MaskedPrefs{ExitNodeIDSet: true, ExitNodeIPSet: true, ExitNodeAllowLANAccessSet: true}
	if id == "" {
		return mp, nil
	}
	if st == nil || st.BackendState != "Running" || st.Self == nil || string(st.Self.ID) == id {
		return nil, errors.New("请先连接组网并选择其他设备")
	}
	for _, peer := range st.Peer {
		if peer != nil && string(peer.ID) == id && !peer.PublicKey.IsZero() && peer.PublicKey.String() == publicKey && peer.Online && canExit(peer) {
			mp.ExitNodeID = peer.ID
			mp.ExitNodeAllowLANAccess = allowLAN
			return mp, nil
		}
	}
	return nil, errors.New("出口节点离线或状态已变化，请刷新后重试")
}

// SetExitNode applies a verified peer selection or clears both exit settings.
func SetExitNode(id, publicKey string, allowLAN bool) error {
	lifecycleMu.Lock()
	defer lifecycleMu.Unlock()
	rt.mu.Lock()
	lb, active := rt.backend, rt.vpnActive
	rt.mu.Unlock()
	if lb == nil || (id != "" && !active) {
		return errors.New("VPN 尚未连接")
	}
	mp, err := exitPrefs(lb.Status(), id, publicKey, allowLAN)
	if err != nil {
		return err
	}
	updated, err := lb.EditPrefs(mp)
	if err != nil {
		return err
	}
	if !updated.Valid() || updated.ExitNodeID() != mp.ExitNodeID || updated.ExitNodeAllowLANAccess() != mp.ExitNodeAllowLANAccess {
		return errors.New("出口节点设置未生效，请检查网络策略")
	}
	return nil
}

// ParseEnrollJSON parses an invite link, Telegram/WeChat bot message, or bare key into JSON.
func ParseEnrollJSON(raw string) string {
	parsed := parseEnrollString(raw)
	b, _ := json.Marshal(parsed)
	return string(b)
}

// A home DERP alone says nothing about an idle peer's current path.
func routeKind(p *ipnstate.PeerStatus) *bool {
	direct := strings.TrimSpace(p.CurAddr) != ""
	if !direct && (!p.Online || !p.Active || strings.TrimSpace(p.Relay) == "") {
		return nil
	}
	return &direct
}

func peerToDTO(p *ipnstate.PeerStatus) NodeInfoDTO {
	var ips []string
	var ipv4, ipv6 string
	for _, addr := range p.TailscaleIPs {
		s := addr.String()
		ips = append(ips, s)
		if addr.Is4() && ipv4 == "" {
			ipv4 = s
		} else if addr.Is6() && ipv6 == "" {
			ipv6 = s
		}
	}
	var tags []string
	if p.Tags != nil {
		for i := 0; i < p.Tags.Len(); i++ {
			tags = append(tags, p.Tags.At(i))
		}
	}
	lastSeen := ""
	if !p.LastSeen.IsZero() {
		lastSeen = p.LastSeen.UTC().Format(time.RFC3339)
	}
	return NodeInfoDTO{
		ID:             string(p.ID),
		PublicKey:      p.PublicKey.String(),
		HostName:       p.HostName,
		DNSName:        strings.TrimSuffix(p.DNSName, "."),
		OS:             p.OS,
		Online:         p.Online,
		Active:         p.Active,
		IPs:            ips,
		IPv4:           ipv4,
		IPv6:           ipv6,
		Relay:          p.Relay,
		CurAddr:        p.CurAddr,
		IsDirect:       routeKind(p),
		RxBytes:        p.RxBytes,
		TxBytes:        p.TxBytes,
		LastSeen:       lastSeen,
		ExitNodeOption: canExit(p),
		ExitNode:       p.ExitNode,
		Tags:           tags,
	}
}

// GetDevicesJSON returns Tailscale status, probed TailRemote peers, and relay quota as JSON.
func GetDevicesJSON() (string, error) {
	rt.mu.Lock()
	lb := rt.backend
	client := rt.httpClient
	quota := rt.quota
	vpnActive := rt.vpnActive
	cfg := MobileConfigDTO{
		LoginServer: rt.loginServer,
		Hostname:    rt.hostname,
	}
	rt.mu.Unlock()

	resp := DevicesResponseDTO{
		OK:        false,
		Devices:   []DeviceEntryDTO{},
		Config:    cfg,
		VPNActive: vpnActive,
	}
	if quota != nil {
		resp.Quota = quota.Snapshot()
	}
	if lb == nil {
		resp.Error = "backend not initialized"
		b, _ := json.Marshal(resp)
		return string(b), nil
	}

	st := lb.Status()
	if st == nil {
		resp.Error = "status unavailable"
		b, _ := json.Marshal(resp)
		return string(b), nil
	}

	if prefs := lb.Prefs(); prefs.Valid() {
		resp.Config.ExitNode = string(prefs.ExitNodeID())
		if resp.Config.ExitNode == "" && prefs.ExitNodeIP().IsValid() {
			resp.Config.ExitNode = prefs.ExitNodeIP().String()
		}
		resp.Config.ExitAllowLAN = prefs.ExitNodeAllowLANAccess()
	}

	var selfDTO *NodeInfoDTO
	selfID := ""
	if st.Self != nil {
		d := peerToDTO(st.Self)
		selfDTO = &d
		selfID = d.ID
	}

	peers := make([]NodeInfoDTO, 0, len(st.Peer))
	for _, p := range st.Peer {
		if p == nil {
			continue
		}
		dto := peerToDTO(p)
		if dto.ID == selfID {
			continue
		}
		peers = append(peers, dto)
	}

	if quota != nil {
		snap := quota.Record(selfID, peers)
		resp.Quota = snap
		if snap.Expired {
			rt.mu.Lock()
			already := rt.quotaTripped
			rt.quotaTripped = true
			rt.mu.Unlock()
			if !already {
				go func() {
					logLine("Local relay quota reached (%d bytes)", snap.LimitBytes)
					_ = Logout()
				}()
			}
		}
	}

	statusDTO := &StatusDTO{
		BackendState: st.BackendState,
		SelfNode:     selfDTO,
		Peers:        peers,
		Health:       st.Health,
	}

	resp.Status = statusDTO
	if st.BackendState == "Running" {
		resp.OK = true
	}
	if resp.OK && vpnActive {
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		resp.Devices = probeAllPeers(ctx, client, peers)
		cancel()
	} else {
		for _, p := range peers {
			resp.Devices = append(resp.Devices, DeviceEntryDTO{NodeInfoDTO: p})
		}
	}

	b, err := json.Marshal(resp)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// Shutdown cleanly closes the embedded Tailscale engine and TUN device.
func Shutdown() {
	lifecycleMu.Lock()
	defer lifecycleMu.Unlock()
	rt.mu.Lock()
	eng := rt.engine
	mtun := rt.multiTUN
	cb := rt.callback
	rt.initialized = false
	rt.vpnActive = false
	rt.callback = nil
	rt.netMon = nil
	rt.facade = nil
	rt.backend = nil
	rt.engine = nil
	rt.multiTUN = nil
	rt.mu.Unlock()

	setPlatformProtect(nil)
	if eng != nil {
		eng.Close()
	}
	if mtun != nil {
		_ = mtun.Close()
	}
	if cb != nil {
		cb.CloseVPN()
	}
}
