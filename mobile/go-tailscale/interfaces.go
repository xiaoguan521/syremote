package syremotets

import (
	"encoding/json"
	"net"
	"sync"

	"tailscale.com/net/netmon"
)

type androidInterfaceDTO struct {
	Name       string   `json:"name"`
	Index      int      `json:"index"`
	MTU        int      `json:"mtu"`
	Up         bool     `json:"up"`
	Loopback   bool     `json:"loopback"`
	Multicast  bool     `json:"multicast"`
	PointToPt  bool     `json:"pointToPoint"`
	Broadcast  bool     `json:"broadcast"`
	Addrs      []string `json:"addrs"`
}

var (
	androidIfacesMu   sync.RWMutex
	androidIfacesList []netmon.Interface
	ifaceGetterOnce   sync.Once
)

func registerAndroidInterfaceGetter() {
	ifaceGetterOnce.Do(func() {
		netmon.RegisterInterfaceGetter(func() ([]netmon.Interface, error) {
			androidIfacesMu.RLock()
			defer androidIfacesMu.RUnlock()
			if len(androidIfacesList) == 0 {
				return nil, nil
			}
			out := make([]netmon.Interface, len(androidIfacesList))
			copy(out, androidIfacesList)
			return out, nil
		})
	})
}

func parseAndroidInterfacesJSON(raw string) ([]netmon.Interface, error) {
	var dtos []androidInterfaceDTO
	if err := json.Unmarshal([]byte(raw), &dtos); err != nil {
		return nil, err
	}
	result := make([]netmon.Interface, 0, len(dtos))
	for _, dto := range dtos {
		var flags net.Flags
		if dto.Up {
			flags |= net.FlagUp | net.FlagRunning
		}
		if dto.Loopback {
			flags |= net.FlagLoopback
		}
		if dto.Multicast {
			flags |= net.FlagMulticast
		}
		if dto.PointToPt {
			flags |= net.FlagPointToPoint
		}
		if dto.Broadcast {
			flags |= net.FlagBroadcast
		}
		mtu := dto.MTU
		if mtu <= 0 {
			mtu = 1500
		}
		altAddrs := make([]net.Addr, 0, len(dto.Addrs))
		for _, cidr := range dto.Addrs {
			ip, ipNet, err := net.ParseCIDR(cidr)
			if err == nil && ipNet != nil {
				ipNet.IP = ip
				altAddrs = append(altAddrs, ipNet)
				continue
			}
			if parsed := net.ParseIP(cidr); parsed != nil {
				mask := net.CIDRMask(32, 32)
				if parsed.To4() == nil {
					mask = net.CIDRMask(128, 128)
				}
				altAddrs = append(altAddrs, &net.IPNet{IP: parsed, Mask: mask})
			}
		}
		result = append(result, netmon.Interface{
			Interface: &net.Interface{
				Index: dto.Index,
				MTU:   mtu,
				Name:  dto.Name,
				Flags: flags,
			},
			AltAddrs: altAddrs,
		})
	}
	return result, nil
}
