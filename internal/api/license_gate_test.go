package api

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/backspacem/ros-center-go/internal/authdb"
	"github.com/backspacem/ros-center-go/internal/license"
)

// newLicenseGateServer 构造带授权门禁的测试服务器。
func newLicenseGateServer(t *testing.T) (*Server, ed25519.PrivateKey, string) {
	t.Helper()
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "db"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "secret"), 0o700); err != nil {
		t.Fatal(err)
	}
	db, err := authdb.Open(authdb.Config{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	lm, err := license.New(dir, pub)
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{cfg: Config{DB: db, License: lm, PublicDir: "../../data/public"}, lic: lm, secret: []byte("test-secret")}
	return s, priv, dir
}

func signTestLicense(t *testing.T, priv ed25519.PrivateKey, mid, tier string) string {
	t.Helper()
	p := license.Payload{
		V: 1, MID: mid, Tier: tier,
		Exp: time.Now().AddDate(1, 0, 0).Format("2006-01-02"),
		Iat: time.Now().Unix(),
	}
	b, _ := json.Marshal(p)
	sig := ed25519.Sign(priv, b)
	return base64.RawURLEncoding.EncodeToString(b) + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func TestLicenseGateBlocksAPI(t *testing.T) {
	s, _, _ := newLicenseGateServer(t)
	addUser(t, s, "gateuser", "password123", "")

	// 未授权：登录接口应被门禁拦截（403 + licenseRequired），不能登录
	login := httptest.NewRequest("POST", "/api/login", strings.NewReader(`{"user":"gateuser","password":"password123"}`))
	login.Header.Set("Content-Type", "application/json")
	lw := httptest.NewRecorder()
	s.ServeHTTP(lw, login)
	if lw.Code != http.StatusForbidden {
		t.Fatalf("login should be blocked: status=%d body=%s", lw.Code, lw.Body.String())
	}
	var body map[string]any
	json.Unmarshal(lw.Body.Bytes(), &body)
	if body["licenseRequired"] != true {
		t.Fatalf("expected licenseRequired=true: %s", lw.Body.String())
	}

	// 未授权：任意 API 也应被拦
	apiReq := httptest.NewRequest("GET", "/api/dashboard", nil)
	aw := httptest.NewRecorder()
	s.ServeHTTP(aw, apiReq)
	if aw.Code != http.StatusForbidden {
		t.Fatalf("api should be blocked: status=%d", aw.Code)
	}
}

func TestLicenseGateHealthAndStatusAllowed(t *testing.T) {
	s, _, _ := newLicenseGateServer(t)
	for _, path := range []string{"/api/health", "/api/license/status", "/api/license/machine"} {
		req := httptest.NewRequest("GET", path, nil)
		w := httptest.NewRecorder()
		s.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("%s should be allowed: status=%d body=%s", path, w.Code, w.Body.String())
		}
	}
	// status 应返回未授权 + 机器码
	req := httptest.NewRequest("GET", "/api/license/status", nil)
	w := httptest.NewRecorder()
	s.ServeHTTP(w, req)
	var st license.Status
	json.Unmarshal(w.Body.Bytes(), &st)
	if st.Licensed || st.Reason != license.ReasonMissing || !strings.HasPrefix(st.MachineID, "RC-") {
		t.Fatalf("unexpected status: %+v", st)
	}
}

func TestLicenseGateActivateThenLogin(t *testing.T) {
	s, priv, _ := newLicenseGateServer(t)
	addUser(t, s, "gateuser", "password123", "")
	mid := s.lic.MachineID()

	// 机器码不匹配的 license 应拒绝
	bad := signTestLicense(t, priv, "RC-WRONG", license.TierPro)
	req := httptest.NewRequest("POST", "/api/license/activate", strings.NewReader(`{"license":"`+bad+`"}`))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	s.ServeHTTP(w, req)
	if w.Code != http.StatusForbidden {
		t.Fatalf("mismatched license should be rejected: status=%d body=%s", w.Code, w.Body.String())
	}

	// 正确 license 应激活成功
	good := signTestLicense(t, priv, mid, license.TierPro)
	req = httptest.NewRequest("POST", "/api/license/activate", strings.NewReader(`{"license":"`+good+`"}`))
	req.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	s.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("activate should succeed: status=%d body=%s", w.Code, w.Body.String())
	}

	// 激活后登录应可通行
	login := httptest.NewRequest("POST", "/api/login", strings.NewReader(`{"user":"gateuser","password":"password123"}`))
	login.Header.Set("Content-Type", "application/json")
	lw := httptest.NewRecorder()
	s.ServeHTTP(lw, login)
	if lw.Code != http.StatusOK {
		t.Fatalf("login should pass after activation: status=%d body=%s", lw.Code, lw.Body.String())
	}
}

func TestLicenseGatePageRedirectToLogin(t *testing.T) {
	s, _, _ := newLicenseGateServer(t)
	// 未授权访问页面应返回登录页（含门禁界面）
	req := httptest.NewRequest("GET", "/dashboard", nil)
	w := httptest.NewRecorder()
	s.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("page redirect status=%d", w.Code)
	}
	body := w.Body.String()
	if !strings.Contains(body, "licenseGate") {
		t.Fatalf("login page should contain license gate UI: %d bytes", len(body))
	}
}

func TestLicenseGateAllowsPublicAssets(t *testing.T) {
	s, _, _ := newLicenseGateServer(t)
	// 门禁页自身引用的 logo/favicon 必须返回真实静态资源，不能被导回登录页 HTML。
	for _, path := range []string{"/logo.svg", "/favicon.svg", "/favicon.png"} {
		req := httptest.NewRequest("GET", path, nil)
		w := httptest.NewRecorder()
		s.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("%s should be allowed: status=%d", path, w.Code)
		}
		ct := w.Header().Get("Content-Type")
		if strings.Contains(ct, "text/html") {
			t.Fatalf("%s returned login page HTML instead of asset: content-type=%s", path, ct)
		}
		body := w.Body.String()
		if strings.Contains(body, "licenseGate") || strings.Contains(body, "<!doctype html>") {
			t.Fatalf("%s returned HTML body: %d bytes", path, len(body))
		}
	}
}

func TestLicenseGateDisabledWhenNoManager(t *testing.T) {
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "db"), 0o700)
	db, err := authdb.Open(authdb.Config{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := &Server{cfg: Config{DB: db}, secret: []byte("test")} // lic == nil
	if !s.licenseOK() {
		t.Fatal("server without license manager should be unrestricted")
	}
	req := httptest.NewRequest("GET", "/api/license/status", nil)
	w := httptest.NewRecorder()
	s.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status with no manager: status=%d", w.Code)
	}
}
