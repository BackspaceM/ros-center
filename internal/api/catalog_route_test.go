package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

// /api/catalog 是 Node 版遗留路径，应与 /api/schema 同源返回版本化目录，而非 501。
func TestCatalogRouteAlias(t *testing.T) {
	s := newLoginTestServer(t)
	addUser(t, s, "cataloger", "password123", "")
	catalog, err := os.ReadFile("../../data/catalog.json")
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile("../../data/ros-schema/capabilities.json")
	if err != nil {
		t.Fatal(err)
	}
	var caps capabilitiesDoc
	if err := json.Unmarshal(b, &caps); err != nil {
		t.Fatal(err)
	}
	s.catalog = catalog
	s.caps = &caps
	s.initSchemaCompat()

	login := httptest.NewRequest("POST", "/api/login", strings.NewReader(`{"user":"cataloger","password":"password123"}`))
	login.Header.Set("Content-Type", "application/json")
	lw := httptest.NewRecorder()
	s.ServeHTTP(lw, login)
	cookie := strings.Split(lw.Header().Get("Set-Cookie"), ";")[0]
	if cookie == "" {
		t.Fatal("登录未返回会话 Cookie")
	}

	for _, suffix := range []string{"", "?version=6.49.22"} {
		bodies := map[string]string{}
		for _, path := range []string{"/api/schema", "/api/catalog"} {
			req := httptest.NewRequest("GET", path+suffix, nil)
			req.Header.Set("Cookie", cookie)
			rr := httptest.NewRecorder()
			s.ServeHTTP(rr, req)
			if rr.Code != http.StatusOK {
				t.Fatalf("%s%s: status=%d body=%s", path, suffix, rr.Code, rr.Body.String())
			}
			var doc map[string]any
			if err := json.Unmarshal(rr.Body.Bytes(), &doc); err != nil {
				t.Fatalf("%s%s: invalid json: %v", path, suffix, err)
			}
			_, hasCompat := doc["_compat"]
			if suffix == "" && hasCompat {
				t.Fatalf("%s: 未指定版本时不应带 _compat", path)
			}
			if suffix != "" && !hasCompat {
				t.Fatalf("%s: 指定版本后应带 _compat", path)
			}
			bodies[path] = rr.Body.String()
		}
		if bodies["/api/schema"] != bodies["/api/catalog"] {
			t.Fatalf("suffix=%s: /api/catalog 与 /api/schema 返回不一致", suffix)
		}
	}
}
