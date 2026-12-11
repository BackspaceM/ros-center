package api

import (
	"net/http/httptest"
	"testing"
	"time"
)

func TestSameOriginCSRF(t *testing.T) {
	cases := []struct {
		name    string
		origin  string
		referer string
		host    string
		allow   bool
	}{
		{"无 Origin 放行", "", "", "10.0.0.5:10086", true},
		{"同源 Origin", "http://10.0.0.5:10086", "", "10.0.0.5:10086", true},
		{"同源 Referer 带路径", "", "http://10.0.0.5:10086/dashboard", "10.0.0.5:10086", true},
		{"跨站 Origin 拒绝", "http://evil.example", "", "10.0.0.5:10086", false},
		{"跨站 Referer 拒绝", "", "https://evil.example/x", "10.0.0.5:10086", false},
		{"同源不同协议放行", "https://10.0.0.5:10086", "", "10.0.0.5:10086", true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := httptest.NewRequest("POST", "/api/config", nil)
			r.Host = c.host
			if c.origin != "" {
				r.Header.Set("Origin", c.origin)
			}
			if c.referer != "" {
				r.Header.Set("Referer", c.referer)
			}
			if got := sameOriginCSRF(r); got != c.allow {
				t.Fatalf("sameOriginCSRF=%v, want %v", got, c.allow)
			}
		})
	}
}

func TestIPLoginLimiter(t *testing.T) {
	l := newIPLoginLimiter()
	req := httptest.NewRequest("POST", "/api/login", nil)
	req.RemoteAddr = "192.168.1.9:54321"
	if l.blocked(req) {
		t.Fatal("初始不应封禁")
	}
	for i := 0; i < l.maxFail; i++ {
		l.recordFail(req)
	}
	if l.blocked(req) {
		t.Fatalf("%d 次失败不应封禁（阈值 %d）", l.maxFail, l.maxFail)
	}
	l.recordFail(req)
	if !l.blocked(req) {
		t.Fatal("超过阈值应封禁")
	}
	// 其他 IP 不受影响
	other := httptest.NewRequest("POST", "/api/login", nil)
	other.RemoteAddr = "192.168.1.10:12345"
	if l.blocked(other) {
		t.Fatal("其他 IP 不应被封禁")
	}
	// 成功后清除
	l.reset(req)
	if l.blocked(req) {
		t.Fatal("重置后不应封禁")
	}
}

func TestIPLoginLimiterBanExpiry(t *testing.T) {
	l := newIPLoginLimiter()
	l.banFor = 20 * time.Millisecond
	req := httptest.NewRequest("POST", "/api/login", nil)
	req.RemoteAddr = "10.0.0.99:1"
	for i := 0; i <= l.maxFail; i++ {
		l.recordFail(req)
	}
	if !l.blocked(req) {
		t.Fatal("应处于封禁")
	}
	time.Sleep(30 * time.Millisecond)
	if l.blocked(req) {
		t.Fatal("封禁过期后应解除")
	}
}
