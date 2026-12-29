package syremotets

import "github.com/tailscale/wireguard-go/tun"

// Android also sets the linux build tag.
var wrapTunFD = tun.CreateUnmonitoredTUNFromFD
