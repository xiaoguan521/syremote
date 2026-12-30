package syremotets

import (
	"context"
	"net"
	"net/http/httptest"
	"os"
	"os/exec"
	"testing"
	"time"

	"github.com/tailscale/wireguard-go/tun"
	"tailscale.com/derp"
	"tailscale.com/derp/derphttp"
	"tailscale.com/net/tstun"
	"tailscale.com/tailcfg"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
)

type testVPN struct{}

func (testVPN) ProtectFD(int) bool               { return true }
func (testVPN) ConfigureVPN(string) (int, error) { return 42, nil }
func (testVPN) CloseVPN()                        {}
func (testVPN) OnLog(string)                     {}

// Exercise first registration with the real embedded backend. Only the control
// server and the OS file descriptor are replaced; no external account is used.
func TestFirstVPNEnrollment(t *testing.T) {
	if os.Getenv("SYREMOTE_TEST_ENROLL") != "1" {
		ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestFirstVPNEnrollment$")
		cmd.Env = append(os.Environ(), "SYREMOTE_TEST_ENROLL=1")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("enrollment failed: %v (%v) %s", err, ctx.Err(), out)
		}
		return
	}
	wrapTunFD = func(int) (tun.Device, string, error) { return tstun.NewFake(), "test", nil }
	relay := derp.NewServer(key.NewNode(), logger.Discard)
	defer relay.Close()
	local := httptest.NewTLSServer(derphttp.Handler(relay))
	defer local.Close()
	node := &tailcfg.DERPNode{Name: "local1", RegionID: 1, HostName: "127.0.0.1", IPv4: "127.0.0.1", IPv6: "none", STUNPort: -1, DERPPort: local.Listener.Addr().(*net.TCPAddr).Port, InsecureForTests: true}
	dm := &tailcfg.DERPMap{Regions: map[int]*tailcfg.DERPRegion{1: {RegionID: 1, RegionCode: "local", Nodes: []*tailcfg.DERPNode{node}}}}
	control := &testcontrol.Server{RequireAuthKey: "test-enrollment", DERPMap: dm}
	control.HTTPTestServer = httptest.NewServer(control)
	defer control.HTTPTestServer.Close()
	if err := UpdateInterfaces(`[{"name":"wlan0","index":5,"mtu":1500,"up":true,"multicast":true,"addrs":["192.0.2.2/24"]}]`); err != nil {
		t.Fatal(err)
	}
	if err := Init(t.TempDir(), "test-phone", testVPN{}); err != nil {
		t.Fatal(err)
	}
	defer Shutdown()
	if err := Enroll(control.HTTPTestServer.URL, control.RequireAuthKey, "test-phone"); err != nil {
		t.Fatal(err)
	}
	if err := NotifyVPNGranted(); err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(8 * time.Second); time.Now().Before(deadline); {
		rt.mu.Lock()
		active := rt.vpnActive
		lb := rt.backend
		rt.mu.Unlock()
		if active && control.NumNodes() == 1 && lb.State().String() == "Running" {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("nodes=%d backend=%s", control.NumNodes(), rt.backend.State())
}
