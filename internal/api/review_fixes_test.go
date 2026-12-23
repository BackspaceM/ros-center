package api

import (
	"net/http/httptest"
	"strings"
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

// 设备 ID 生成时保留中文，删除采集数据的校验必须与生成规则一致，
// 否则中文名设备（如「测试路由1」）点删除会误报"设备 ID 不合法"。
func TestValidDeviceID(t *testing.T) {
	good := []string{
		"测试路由1", "主路由", "Office-Router-1", "rtr_01", "NAS-2", "dev-1700000000000",
	}
	for _, id := range good {
		if !validDeviceID(id) {
			t.Errorf("validDeviceID(%q) = false, want true", id)
		}
	}
	bad := []string{
		"", "   ", "a/b", "a.b", "a b", "设备 ID", "bad\nid", "a=b",
	}
	for _, id := range bad {
		if validDeviceID(id) {
			t.Errorf("validDeviceID(%q) = true, want false", id)
		}
	}
	// 生成规则与校验规则必须对齐：凡是 deviceIDFromName 产出的 ID 都应通过校验。
	for _, name := range []string{"测试路由1", "Office Router #1", "主路由", "  NAS_1  ", "监控-摄像头 2"} {
		id := deviceIDFromName(name)
		if !validDeviceID(id) {
			t.Errorf("generated id %q from name %q must pass validation", id, name)
		}
	}
}

// 端到端校验 clear-data 分支：中文 ID 不再被判为"设备 ID 不合法"。
// metrics 为 nil 时会走到"采样库未初始化"，说明已通过 ID 校验。
func TestClearDataAcceptsUnicodeDeviceID(t *testing.T) {
	s := &Server{cfg: Config{DataDir: t.TempDir()}}
	cases := []struct {
		id       string
		wantBody string
	}{
		{`测试路由1`, "采样库未初始化"},
		{`bad/id`, "设备 ID 不合法"},
	}
	for _, tc := range cases {
		r := httptest.NewRequest("POST", "/api/data-policy", strings.NewReader(`{"action":"clear-data","deviceId":"`+tc.id+`"}`))
		w := httptest.NewRecorder()
		s.handleDataPolicy(w, r)
		if !strings.Contains(w.Body.String(), tc.wantBody) {
			t.Errorf("deviceId=%q: got %q, want containing %q", tc.id, w.Body.String(), tc.wantBody)
		}
	}
}

func TestParseFwStatus(t *testing.T) {
	cases := []struct {
		status     string
		phase      string
		pct        int
		downloaded string
	}{
		{"Downloaded 14% (6.8MiB)", "downloading", 14, "6.8MiB"},
		{"Downloading 87% (42.1MiB)", "downloading", 87, "42.1MiB"},
		{"Downloading...", "downloading", -1, ""},
		{"installing", "installing", -1, ""},
		{"rebooting", "rebooting", -1, ""},
		{"New version is available", "starting", -1, ""},
		{"failed to download", "error", -1, ""},
	}
	for _, tc := range cases {
		phase, pct, dl := parseFwStatus(tc.status)
		if phase != tc.phase || pct != tc.pct || dl != tc.downloaded {
			t.Errorf("parseFwStatus(%q) = (%q,%d,%q), want (%q,%d,%q)",
				tc.status, phase, pct, dl, tc.phase, tc.pct, tc.downloaded)
		}
	}
}

func TestFwProgressSharedSource(t *testing.T) {
	s := &Server{}
	d := &device{ID: "dev-test"}
	if !s.fwStartInstallJob(d) {
		t.Fatal("first start should succeed")
	}
	if s.fwStartInstallJob(d) {
		t.Fatal("duplicate start should be rejected")
	}
	s.fwUpdateProgress(d.ID, func(j *fwInstallJob) {
		j.Phase = "downloading"
		j.Pct = 14
		j.Downloaded = "6.8MiB"
	})
	snap := s.fwProgressSnapshot(d.ID)
	if snap["active"] != true || snap["phase"] != "downloading" || snap["pct"] != 14 || snap["downloaded"] != "6.8MiB" {
		t.Fatalf("unexpected snapshot: %#v", snap)
	}
	s.fwFinishProgress(d.ID, "error", "", "failed", "")
	s.fwUpdateProgress(d.ID, func(j *fwInstallJob) { j.Phase = "downloading"; j.Pct = 99 })
	snap = s.fwProgressSnapshot(d.ID)
	if snap["active"] != false || snap["phase"] != "error" || snap["pct"] != 14 {
		t.Fatalf("terminal state must not be overwritten: %#v", snap)
	}
	s.fwFinishProgress(d.ID, "done", "ok", "", "7.25.3")
	snap = s.fwProgressSnapshot(d.ID)
	if snap["phase"] != "error" {
		t.Fatalf("error must not be replaced by done: %#v", snap)
	}
	/* 终态后必须允许立即重试，不能被 10 分钟快照窗口误判为「已在后台进行」 */
	if !s.fwStartInstallJob(d) {
		t.Fatal("terminal job must allow immediate retry")
	}
}

func TestFwProgressRebootingIsNotDone(t *testing.T) {
	s := &Server{}
	d := &device{ID: "dev-reboot"}
	s.fwStartInstallJob(d)
	s.fwUpdateProgress(d.ID, func(j *fwInstallJob) {
		j.Phase = "rebooting"
		j.Pct = fwPendingPct
		j.Status = "固件已安装，等待设备重启完成"
	})
	snap := s.fwProgressSnapshot(d.ID)
	if snap["active"] != true || snap["phase"] != "rebooting" || snap["pct"] != 95 {
		t.Fatalf("rebooting must stay pending below 100%%: %#v", snap)
	}
	s.fwFinishProgress(d.ID, "done", "已更新到 7.25.3", "", "7.25.3")
	snap = s.fwProgressSnapshot(d.ID)
	if snap["active"] != false || snap["phase"] != "done" || snap["pct"] != 100 || snap["installedVersion"] != "7.25.3" {
		t.Fatalf("verified upgrade must finish at 100%%: %#v", snap)
	}
}

func TestFwInstallStatusInProgress(t *testing.T) {
	cases := map[string]bool{
		"Downloaded 14% (6.8MiB)": true,
		"Downloading...":          true,
		"downloading 7.25.3":      true,
		"installing":              true,
		"rebooting":               true,
		"up to date":              false,
		"failed to download":      false,
		"error":                   false,
		"":                        false,
	}
	for status, want := range cases {
		if got := fwInstallStatusInProgress(status); got != want {
			t.Errorf("fwInstallStatusInProgress(%q) = %v, want %v", status, got, want)
		}
	}
}
