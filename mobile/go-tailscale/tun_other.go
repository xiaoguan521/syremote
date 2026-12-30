//go:build !linux

package syremotets

import (
	"errors"

	"github.com/tailscale/wireguard-go/tun"
)

// Desktop test hosts have no Android VpnService file descriptors.
var wrapTunFD = func(_ int) (tun.Device, string, error) {
	return nil, "", errors.New("Android VPN requires a Linux TUN file descriptor")
}
