package syremotets

import (
	"encoding/json"
	"sync"

	"go4.org/netipx"
	"tailscale.com/net/dns"
	"tailscale.com/wgengine/router"
)

var (
	_ router.Router      = (*vpnFacade)(nil)
	_ dns.OSConfigurator = (*vpnFacade)(nil)
)

// VPNRouteConfig is serialized as JSON and sent to Android VpnService.Builder.
type VPNRouteConfig struct {
	MTU           int      `json:"mtu"`
	Addresses     []string `json:"addresses"`
	Routes        []string `json:"routes"`
	DNSServers    []string `json:"dnsServers"`
	SearchDomains []string `json:"searchDomains"`
}

type vpnFacade struct {
	onApply func(cfg VPNRouteConfig) error

	applyMu    sync.Mutex
	suspended  bool
	mu         sync.Mutex
	rcfg       *router.Config
	dcfg       *dns.OSConfig
	lastJSON   string
	initialMTU int
}

func newVPNFacade(initialMTU int, onApply func(cfg VPNRouteConfig) error) *vpnFacade {
	if initialMTU <= 0 {
		initialMTU = defaultAndroidMTU
	}
	return &vpnFacade{
		onApply:    onApply,
		initialMTU: initialMTU,
	}
}

func (v *vpnFacade) Up() error {
	return nil
}

func (v *vpnFacade) Set(rcfg *router.Config) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.rcfg.Equal(rcfg) {
		return nil
	}
	v.rcfg = rcfg
	return nil
}

func (v *vpnFacade) UpdateMagicsockPort(_ uint16, _ string) error {
	return nil
}

func (v *vpnFacade) SetDNS(dcfg dns.OSConfig) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.dcfg != nil && v.dcfg.Equal(dcfg) {
		return nil
	}
	cp := dcfg
	v.dcfg = &cp
	return nil
}

func (v *vpnFacade) SupportsSplitDNS() bool {
	return false
}

func (v *vpnFacade) GetBaseConfig() (dns.OSConfig, error) {
	return dns.OSConfig{}, dns.ErrGetBaseConfigNotSupported
}

func (v *vpnFacade) Close() error {
	v.suspend()
	v.mu.Lock()
	v.rcfg = nil
	v.dcfg = nil
	v.mu.Unlock()
	return nil
}

func (v *vpnFacade) buildConfigLocked() (VPNRouteConfig, bool) {
	if v.rcfg == nil || len(v.rcfg.LocalAddrs) == 0 {
		return VPNRouteConfig{}, false
	}

	mtu := v.rcfg.NewMTU
	if mtu <= 0 {
		mtu = v.initialMTU
	}
	out := VPNRouteConfig{
		MTU:           mtu,
		Addresses:     make([]string, 0, len(v.rcfg.LocalAddrs)),
		Routes:        make([]string, 0, len(v.rcfg.Routes)),
		DNSServers:    []string{},
		SearchDomains: []string{},
	}

	for _, addr := range v.rcfg.LocalAddrs {
		out.Addresses = append(out.Addresses, addr.String())
	}
	// Android supports positive routes on every supported API level. Subtract
	// LAN exceptions from the default routes only, preserving explicit VPN routes.
	var defaults netipx.IPSetBuilder
	for _, route := range v.rcfg.Routes {
		if route.Bits() == 0 && len(v.rcfg.LocalRoutes) > 0 {
			defaults.AddPrefix(route)
		} else {
			out.Routes = append(out.Routes, route.String())
		}
	}
	for _, local := range v.rcfg.LocalRoutes {
		if local.IsValid() && local.Bits() > 0 {
			defaults.RemovePrefix(local.Masked())
		}
	}
	if set, err := defaults.IPSet(); err == nil {
		for _, p := range set.Prefixes() {
			out.Routes = append(out.Routes, p.String())
		}
	}
	if v.dcfg != nil {
		for _, ns := range v.dcfg.Nameservers {
			out.DNSServers = append(out.DNSServers, ns.String())
		}
		for _, sd := range v.dcfg.SearchDomains {
			out.SearchDomains = append(out.SearchDomains, sd.WithoutTrailingDot())
		}
	}
	return out, true
}

// A profile can be loaded before Android grants VPN consent. Never reuse
// the previous interface's route cache after a revoke or disconnect.
func (v *vpnFacade) suspend() {
	v.applyMu.Lock()
	defer v.applyMu.Unlock()
	v.suspended = true
	v.lastJSON = ""
}

func (v *vpnFacade) resume() error {
	v.applyMu.Lock()
	defer v.applyMu.Unlock()
	v.suspended = false
	return v.applyCurrent()
}

func (v *vpnFacade) ReconfigureVPN() error {
	v.applyMu.Lock()
	defer v.applyMu.Unlock()
	return v.applyCurrent()
}

func (v *vpnFacade) applyCurrent() error {
	if v.suspended {
		return nil
	}
	v.mu.Lock()
	cfg, ok := v.buildConfigLocked()
	if !ok {
		v.mu.Unlock()
		return nil
	}
	raw, _ := json.Marshal(cfg)
	serialized := string(raw)
	if serialized == v.lastJSON {
		v.mu.Unlock()
		return nil
	}
	apply := v.onApply
	v.mu.Unlock()

	if apply != nil {
		if err := apply(cfg); err != nil {
			return err
		}
		v.lastJSON = serialized
	}
	return nil
}
