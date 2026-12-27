//go:build android

package syremotets

import (
	"log"

	"tailscale.com/net/netns"
)

func setPlatformProtect(fn func(fd int) bool) {
	if fn == nil {
		netns.SetAndroidProtectFunc(nil)
		return
	}
	netns.SetAndroidProtectFunc(func(fd int) error {
		if !fn(fd) {
			log.Printf("[syremotets] VpnService.protect(%d) returned false", fd)
		}
		return nil
	})
}
