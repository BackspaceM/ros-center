package dpi

import (
	"net/netip"
	"strings"
)

// 路由器同步的终端信息：DHCP 租约主机名 + ARP / IPv6 邻居里的内网地址。
// 由 main API 服务定时拉取后调用 IngestRouterHosts 写入。

func (s *Service) IngestRouterHosts(list []RouterHost) error {
	merged := map[string]*RouterHost{}
	var order []string
	for _, h := range list {
		mac, ok := NormMAC(h.Host)
		if !ok {
			continue
		}
		m := merged[mac]
		if m == nil {
			m = &RouterHost{Host: mac}
			merged[mac] = m
			order = append(order, mac)
		}
		if h.Hostname != "" {
			m.Hostname = h.Hostname
		}
		for _, a := range h.Addrs {
			if addr, ok := NormIP(a); ok {
				m.Addrs = append(m.Addrs, addr)
			}
		}
	}
	out := make([]RouterHost, 0, len(order))
	for _, mac := range order {
		m := merged[mac]
		seen := map[string]bool{}
		addrs := make([]string, 0, len(m.Addrs))
		for _, a := range m.Addrs {
			if seen[a] || len(addrs) >= 24 {
				continue
			}
			seen[a] = true
			addrs = append(addrs, a)
		}
		m.Addrs = addrs
		out = append(out, *m)
	}
	return s.DB.ReplaceRouterHosts(out)
}

// lanDisplayAddrs 展示用的本机内网地址：IPv4 + ULA IPv6（fc00::/7），
// 排除 fe80 链路本地 / 组播 / 未指定地址。
func lanDisplayAddrs(addrs []string) []string {
	var v4, v6 []string
	for _, s := range addrs {
		a, err := netip.ParseAddr(strings.TrimSpace(s))
		if err != nil {
			continue
		}
		switch {
		case a.Is4():
			if a.IsLinkLocalUnicast() || a.IsMulticast() || a.IsUnspecified() {
				continue
			}
			v4 = append(v4, a.String())
		case a.Is6():
			if !a.IsPrivate() { // IsPrivate 对 IPv6 即 fc00::/7 ULA
				continue
			}
			v6 = append(v6, a.String())
		}
	}
	return append(v4, v6...)
}
