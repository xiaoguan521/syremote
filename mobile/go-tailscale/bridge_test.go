package syremotets

import (
	"context"
	"encoding/json"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"tailscale.com/net/dns"
	"tailscale.com/util/dnsname"
	"tailscale.com/wgengine/router"
)

func TestParseEnrollString(t *testing.T) {
	invite := "欢迎入网：https://hs.201807.xyz/invite?key=hskey-auth-abc123456789&hostname=my-pixel"
	got := parseEnrollString(invite)
	if got.LoginServer != "https://hs.201807.xyz" {
		t.Fatalf("unexpected loginServer: %q", got.LoginServer)
	}
	if got.AuthKey != "hskey-auth-abc123456789" {
		t.Fatalf("unexpected authKey: %q", got.AuthKey)
	}
	if got.Hostname != "my-pixel" {
		t.Fatalf("unexpected hostname: %q", got.Hostname)
	}

	bare := parseEnrollString("hskey-auth-fc56f1a13fa4-c57ff8ea29e12e82302a6821671cf4e8")
	if bare.AuthKey != "hskey-auth-fc56f1a13fa4-c57ff8ea29e12e82302a6821671cf4e8" {
		t.Fatalf("unexpected bare key: %q", bare.AuthKey)
	}
}

func TestRelayQuotaDirectFreeAndRelayExpires(t *testing.T) {
	dir := t.TempDir()
	tracker := newRelayQuotaTracker(filepath.Join(dir, "quota.json"), 1000)

	direct, relay := true, false
	// Baseline snapshot
	tracker.Record("node-1", []NodeInfoDTO{
		{ID: "p1", IsDirect: &direct, RxBytes: 100, TxBytes: 100},
		{ID: "p2", IsDirect: &relay, RxBytes: 50, TxBytes: 50},
	})

	// Huge direct traffic must stay free
	snap := tracker.Record("node-1", []NodeInfoDTO{
		{ID: "p1", IsDirect: &direct, RxBytes: 5000, TxBytes: 5000},
		{ID: "p2", IsDirect: &relay, RxBytes: 300, TxBytes: 300},
	})
	if snap.RelayBytesUsed != 500 || snap.DirectBytesUsed != 9800 || snap.Expired {
		t.Fatalf("unexpected mid snapshot: %+v", snap)
	}

	// Exceed relay limit
	snap = tracker.Record("node-1", []NodeInfoDTO{
		{ID: "p2", IsDirect: &relay, RxBytes: 600, TxBytes: 600},
	})
	if !snap.Expired || snap.RemainingBytes != 0 {
		t.Fatalf("expected expired snapshot, got: %+v", snap)
	}
}

func TestVPNFacadeBuildsRouteConfig(t *testing.T) {
	var applied VPNRouteConfig
	f := newVPNFacade(1280, func(cfg VPNRouteConfig) error {
		applied = cfg
		return nil
	})

	rcfg := &router.Config{
		LocalAddrs: []netip.Prefix{netip.MustParsePrefix("100.64.0.10/32")},
		Routes:     []netip.Prefix{netip.MustParsePrefix("100.64.0.0/10")},
	}
	fqdn, _ := dnsname.ToFQDN("tail.201807.xyz")
	dcfg := dns.OSConfig{
		Nameservers:   []netip.Addr{netip.MustParseAddr("100.100.100.100")},
		SearchDomains: []dnsname.FQDN{fqdn},
	}

	if err := f.Set(rcfg); err != nil {
		t.Fatal(err)
	}
	if err := f.SetDNS(dcfg); err != nil {
		t.Fatal(err)
	}
	if err := f.ReconfigureVPN(); err != nil {
		t.Fatal(err)
	}
	if applied.MTU != 1280 || len(applied.Addresses) != 1 || applied.Addresses[0] != "100.64.0.10/32" {
		t.Fatalf("unexpected VPNRouteConfig: %+v", applied)
	}
	if len(applied.DNSServers) != 1 || applied.DNSServers[0] != "100.100.100.100" {
		t.Fatalf("unexpected DNSServers: %+v", applied.DNSServers)
	}
}

func TestParseAndroidInterfacesJSON(t *testing.T) {
	raw := `[{"name":"wlan0","index":5,"mtu":1500,"up":true,"multicast":true,"addrs":["192.168.1.22/24"]}]`
	ifaces, err := parseAndroidInterfacesJSON(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(ifaces) != 1 || ifaces[0].Name != "wlan0" || len(ifaces[0].AltAddrs) != 1 {
		t.Fatalf("unexpected parsed interfaces: %+v", ifaces)
	}
}

func TestValidateViewerURL(t *testing.T) {
	valid := []string{
		"https://studio-rtx4090.tail.201807.xyz:7443/",
		"https://macbook.tail.201807.xyz/",
		"https://100.64.0.8:7443/",
	}
	for _, u := range valid {
		if !ValidateViewerURL(u) {
			t.Fatalf("expected valid viewer URL: %s", u)
		}
	}

	invalid := []string{
		"http://studio-rtx4090.tail.201807.xyz:7443/",
		"javascript:alert(1)",
		"file:///etc/passwd",
		"https://user:pass@studio.tail.201807.xyz:7443/",
		"https://127.0.0.1:7443/",
		"https://studio.tail.201807.xyz:8080/",
	}
	for _, u := range invalid {
		if ValidateViewerURL(u) {
			t.Fatalf("expected invalid viewer URL to be rejected: %s", u)
		}
	}
}

func TestQuotaUnknownAndServerManaged(t *testing.T) {
	path := filepath.Join(t.TempDir(), "quota.json")
	q := newRelayQuotaTracker(path, 100)
	q.Record("me", []NodeInfoDTO{{ID: "p"}})
	if q.Record("me", []NodeInfoDTO{{ID: "p", RxBytes: 300}}).RelayBytesUsed != 0 {
		t.Fatal("unknown charged as relay")
	}
	q.setAuthority("me", "server", &ServerQuota{UsedBytes: 500, LimitBytes: 500, Blocked: true, Metered: true})
	if s := q.Snapshot(); s.Expired || s.LimitBytes != 500 {
		t.Fatal(s)
	}
	q = newRelayQuotaTracker(path, 100)
	relay := false
	q.Record("me", []NodeInfoDTO{{ID: "p", IsDirect: &relay}})
	if s := q.Record("me", []NodeInfoDTO{{ID: "p", IsDirect: &relay, RxBytes: 900}}); s.Expired || !s.ServerManaged || s.RelayBytesUsed != 0 {
		t.Fatal(s)
	}
	q.setAuthority("me", "server", &ServerQuota{Metered: false, LimitBytes: 500})
	if q.Snapshot().ServerStatus.Metered {
		t.Fatal("exemption not applied")
	}
}

// Exercise the real backend with a fresh profile and no platform VPN.
// Run in a child so the engine's global hooks never leak into other tests.
func TestColdStart(t *testing.T) {
	if os.Getenv("SYREMOTE_TEST_COLD_START") == "1" {
		dir := t.TempDir()
		if err := Init(dir, "test-phone", nil); err != nil {
			t.Fatal(err)
		}
		defer Shutdown()
		if err := Init(dir, "test-phone", nil); err != nil {
			t.Fatal(err)
		}
		raw, err := GetDevicesJSON()
		var result DevicesResponseDTO
		if err != nil || json.Unmarshal([]byte(raw), &result) != nil || result.Status == nil || result.VPNActive {
			t.Fatalf("invalid cold start status: %v / %s", err, raw)
		}
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestColdStart$")
	cmd.Env = append(os.Environ(), "SYREMOTE_TEST_COLD_START=1")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("cold start failed: %v (%v) %s", err, ctx.Err(), out)
	}
}

func TestRegrantRebuildsSameRoutesAndRetriesFailure(t *testing.T) {
	attempts := 0
	f := newVPNFacade(1280, func(VPNRouteConfig) error {
		attempts++
		if attempts == 1 {
			return os.ErrPermission
		}
		return nil
	})
	f.suspend()
	if err := f.Set(&router.Config{LocalAddrs: []netip.Prefix{netip.MustParsePrefix("100.64.0.2/32")}}); err != nil {
		t.Fatal(err)
	}
	if f.ReconfigureVPN() != nil || attempts != 0 {
		t.Fatal("attempted VPN before consent")
	}
	if f.resume() != os.ErrPermission {
		t.Fatal("lost establishment failure")
	}
	if f.resume() != nil || f.ReconfigureVPN() != nil || attempts != 2 {
		t.Fatal("failed to retry or duplicated interface")
	}
	f.suspend()
	if f.resume() != nil || attempts != 3 {
		t.Fatal("did not restore VPN with unchanged routes")
	}
}
