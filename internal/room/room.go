// Package room maps a request to the room it belongs to (its network).
package room

import (
	"net"
	"net/http"
	"net/netip"
	"strings"
)

// ClientIP returns the caller's address. With trustProxy it uses the last
// X-Forwarded-For entry over all header lines, the one our own proxy
// appended; earlier entries are client-controlled.
func ClientIP(r *http.Request, trustProxy bool) netip.Addr {
	if trustProxy {
		if xff := strings.Join(r.Header.Values("X-Forwarded-For"), ","); xff != "" {
			parts := strings.Split(xff, ",")
			last := strings.TrimSpace(parts[len(parts)-1])
			if ip, err := netip.ParseAddr(last); err == nil {
				return ip
			}
		}
	}
	return remoteAddr(r.RemoteAddr)
}

func remoteAddr(s string) netip.Addr {
	if host, _, err := net.SplitHostPort(s); err == nil {
		s = host
	}
	ip, err := netip.ParseAddr(s)
	if err != nil {
		return netip.Addr{}
	}
	return ip
}

// Key returns the room key for an address. IPv6 devices on one network share a
// /64 but not a full address, so v6 is keyed by its /64.
func Key(ip netip.Addr) string {
	ip = ip.Unmap().WithZone("")
	if !ip.IsValid() {
		return "ip:invalid"
	}
	if ip.Is4() {
		return "ip:" + ip.String()
	}
	p, err := ip.Prefix(64)
	if err != nil {
		return "ip:invalid"
	}
	return "ip:" + p.Addr().String()
}
