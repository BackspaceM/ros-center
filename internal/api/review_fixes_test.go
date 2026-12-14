package api

import (
	"net/http/httptest"
	"testing"
)

func TestLeaseTypeFromNameBoundaries(t *testing.T) {
	cases := map[string]string{
		"laptop":     "client",
		"Laptop-01":  "client",
		"MyLaptop":   "client",
		"capacity":   "client",
		"capture":    "client",
		"AP-Living":  "ap",
		"ap1":        "ap",
		"Office-AP":  "ap",
		"cAP-2":      "ap",
		"ap_xl":      "ap",
		"GrooveA-52": "ap",
		"wlan1":      "ap",
		"HomeWifi":   "ap",
		"NAS":        "nas",
		"iPhone":     "client",
		"dns-1":      "dns",
		"clash":      "proxy",
	}
	for name, want := range cases {
		if got := leaseTypeFromName(name); got != want {
			t.Errorf("leaseTypeFromName(%q) = %q, want %q", name, got, want)
		}
	}
}

func TestCountVisibleNeighbors(t *testing.T) {
	neighbors := []map[string]string{
		{"mac-address": "02:00:00:00:00:10", "address": "10.0.0.10"}, // 命中 bound 租约（按 MAC）
		{"mac-address": "02:00:00:00:00:99", "address": "10.0.0.99"}, // 无租约，应隐藏
		{"mac-address": "", "address": "10.0.0.30"},                  // 命中 waiting 租约（按 IP）
		{"mac-address": "02:00:00:00:00:20", "address": "10.0.0.20"}, // 只有 expired 租约，不算
	}
	leases := []map[string]string{
		{"mac-address": "02:00:00:00:00:10", "address": "10.0.0.10", "status": "bound"},
		{"mac-address": "02:00:00:00:00:20", "address": "10.0.0.20", "status": "expired"},
		{"mac-address": "", "address": "10.0.0.30", "status": "waiting"},
	}
	if got := countVisibleNeighbors(neighbors, leases); got != 2 {
		t.Fatalf("countVisibleNeighbors = %d, want 2", got)
	}
	if got := countVisibleNeighbors(neighbors, nil); got != 0 {
		t.Fatalf("no leases should hide all neighbors, got %d", got)
	}
}

func TestRequestIsHTTPS(t *testing.T) {
	plain := httptest.NewRequest("GET", "http://example.test/", nil)
	if requestIsHTTPS(plain) {
		t.Fatal("plain http must not be treated as https")
	}
	proxied := httptest.NewRequest("GET", "http://example.test/", nil)
	proxied.Header.Set("X-Forwarded-Proto", "https")
	if !requestIsHTTPS(proxied) {
		t.Fatal("X-Forwarded-Proto: https should be treated as https")
	}
	multi := httptest.NewRequest("GET", "http://example.test/", nil)
	multi.Header.Set("X-Forwarded-Proto", "https, http")
	if !requestIsHTTPS(multi) {
		t.Fatal("first X-Forwarded-Proto entry wins")
	}
	tlsReq := httptest.NewRequest("GET", "https://example.test/", nil)
	if !requestIsHTTPS(tlsReq) {
		t.Fatal("direct TLS should be treated as https")
	}
	if requestIsHTTPS(nil) {
		t.Fatal("nil request must be false")
	}
}
