package syremotets

import (
	"net/netip"
	"testing"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/types/key"
	"tailscale.com/types/views"
	"tailscale.com/wgengine/router"
)

func TestExitSelection(t *testing.T) {
	k := key.NewNode().Public()
	peer := &ipnstate.PeerStatus{ID: "17", PublicKey: k, Online: true}
	st := &ipnstate.Status{BackendState: "Running", Self: &ipnstate.PeerStatus{ID: "5"}, Peer: map[key.NodePublic]*ipnstate.PeerStatus{k: peer}}
	if _, err := exitPrefs(st, "17", k.String(), true); err == nil {
		t.Fatal("accepted non-exit")
	}
	routes := views.SliceOf([]netip.Prefix{netip.MustParsePrefix("0.0.0.0/0"), netip.MustParsePrefix("::/0")})
	peer.AllowedIPs = &routes
	if !peerToDTO(peer).ExitNodeOption {
		t.Fatal("missing exit option")
	}
	mp, err := exitPrefs(st, "17", k.String(), true)
	if err != nil || mp.ExitNodeID != "17" || !mp.ExitNodeAllowLANAccess {
		t.Fatalf("exit: %+v %v", mp, err)
	}
	if _, err = exitPrefs(st, "17", "stale", true); err == nil {
		t.Fatal("accepted stale key")
	}
	peer.Online = false
	if _, err = exitPrefs(st, "17", k.String(), true); err == nil {
		t.Fatal("accepted offline peer")
	}
	clear, err := exitPrefs(nil, "", "", true)
	if err != nil || clear.ExitNodeID != "" || clear.ExitNodeIP.IsValid() || clear.ExitNodeAllowLANAccess || !clear.ExitNodeIDSet || !clear.ExitNodeIPSet || !clear.ExitNodeAllowLANAccessSet {
		t.Fatal("did not clear exit settings")
	}
}

func TestExitRoutesKeepLANLocal(t *testing.T) {
	p := netip.MustParsePrefix
	f := newVPNFacade(1280, nil)
	f.rcfg = &router.Config{LocalAddrs: []netip.Prefix{p("100.64.0.2/32")}, Routes: []netip.Prefix{p("0.0.0.0/0"), p("::/0"), p("192.168.2.10/32")}, LocalRoutes: []netip.Prefix{p("192.168.2.0/24")}}
	cfg, ok := f.buildConfigLocked()
	if !ok {
		t.Fatal("missing routes")
	}
	for addr, want := range map[string]bool{"192.168.2.9": false, "192.168.2.10": true, "1.1.1.1": true, "2001:db8::1": true} {
		got := false
		for _, r := range cfg.Routes {
			got = got || p(r).Contains(netip.MustParseAddr(addr))
		}
		if got != want {
			t.Fatalf("vpn route for %s: got %t", addr, got)
		}
	}
}
