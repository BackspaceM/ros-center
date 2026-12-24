package dpi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// TestRouterAutoSetupToggle 固化多实例场景下的实例级采集下发开关契约：
// 默认开启；关闭后 /admin/router/setup 静默跳过且不写 router_setup_dst；重新开启后恢复。
func TestRouterAutoSetupToggle(t *testing.T) {
	svc, err := Open(newTestDataDir(t))
	if err != nil {
		t.Fatal(err)
	}
	defer svc.DB.Close()

	if !svc.RouterAutoSetupEnabled() {
		t.Fatal("自动下发采集配置默认应开启")
	}
	view := svc.SettingsView()
	if on, ok := view["routerAutoSetup"].(bool); !ok || !on {
		t.Fatalf("SettingsView 默认 routerAutoSetup = %v, want true", view["routerAutoSetup"])
	}

	view, err = svc.SaveSettings(map[string]interface{}{"routerAutoSetup": false})
	if err != nil {
		t.Fatal(err)
	}
	if svc.RouterAutoSetupEnabled() || view["routerAutoSetup"] != false {
		t.Fatal("保存关闭后开关应为 false")
	}

	req := httptest.NewRequest(http.MethodPost, "/api/dpi/admin/router/setup",
		strings.NewReader(`{"host":"10.0.0.13"}`))
	rec := httptest.NewRecorder()
	svc.apiRouterSetup(rec, req)
	if rec.Code != 200 {
		t.Fatalf("禁用时 router/setup 返回 %d", rec.Code)
	}
	var out map[string]interface{}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out["ok"] != true || out["disabled"] != true {
		t.Fatalf("禁用时 router/setup 应静默跳过: %v", out)
	}
	if _, ok := svc.DB.GetSetting("router_setup_dst"); ok {
		t.Fatal("禁用时不应写入 router_setup_dst")
	}

	view, err = svc.SaveSettings(map[string]interface{}{"routerAutoSetup": true})
	if err != nil {
		t.Fatal(err)
	}
	if !svc.RouterAutoSetupEnabled() || view["routerAutoSetup"] != true {
		t.Fatal("重新开启后开关应为 true")
	}
}
