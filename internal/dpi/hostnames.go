package dpi

import (
	"net/netip"
	"regexp"
	"strings"
)

// 终端命名：用户按 MAC 或 IP 给终端起名。
// - 按 MAC：设备换了 IP 名字也跟着走，适合大多数设备。
// - 按 IP：适合固定 IP、但 MAC 会变的设备（手机的随机 MAC），或拿不到 MAC 的终端。

var macRe = regexp.MustCompile(`^[0-9A-F]{12}$`)
var macStripRe = regexp.MustCompile(`[:\-.\s]`)

func NormMAC(s string) (string, bool) {
	h := strings.ToUpper(macStripRe.ReplaceAllString(s, ""))
	if !macRe.MatchString(h) {
		return "", false
	}
	parts := make([]string, 6)
	for i := 0; i < 6; i++ {
		parts[i] = h[i*2 : i*2+2]
	}
	return strings.Join(parts, ":"), true
}

func NormIP(s string) (string, bool) {
	a, err := netip.ParseAddr(strings.TrimSpace(s))
	if err != nil {
		return "", false
	}
	return a.String(), true
}

// NormalizeName 按 kind 规范化 value；格式不对返回 false
func NormalizeName(kind, value string) (string, bool) {
	switch kind {
	case "mac":
		return NormMAC(value)
	case "ip":
		return NormIP(value)
	}
	return "", false
}
