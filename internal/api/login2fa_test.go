package api

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/backspacem/ros-center-go/internal/authdb"
)

func newLoginTestServer(t *testing.T) *Server {
	t.Helper()
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "db"), 0700); err != nil {
		t.Fatal(err)
	}
	db, err := authdb.Open(authdb.Config{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return &Server{cfg: Config{DB: db}, secret: []byte("test-secret-for-2fa-flow")}
}

func addUser(t *testing.T, s *Server, user, pass string, totpSecret string) {
	t.Helper()
	params := authdb.DefaultPwdParams()
	salt := "0123456789abcdef0123456789abcdef"
	if _, err := s.cfg.DB.CreateUser(user, authdb.HashPasswordWithSalt(pass, salt, params), salt, params, []string{"admin"}, totpSecret); err != nil {
		t.Fatal(err)
	}
}

func loginResp(t *testing.T, s *Server, user, pass string) map[string]any {
	t.Helper()
	body := `{"user":"` + user + `","password":"` + pass + `"}`
	req := httptest.NewRequest("POST", "/api/login", strings.NewReader(body))
	w := httptest.NewRecorder()
	s.handleLogin(w, req)
	var out map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("bad json: %v body=%s", err, w.Body.String())
	}
	return out
}

func TestLogin2FAOnlyWhenEnabled(t *testing.T) {
	t.Run("开通2FA要求验证码", func(t *testing.T) {
		s := newLoginTestServer(t)
		// 用一个合法的 base32 密钥，确保 TotpEnabled=true
		addUser(t, s, "alice", "password123", "JBSWY3DPEHPK3PXP")
		out := loginResp(t, s, "alice", "password123")
		if need, _ := out["need2fa"].(bool); !need {
			t.Fatalf("开通2FA的用户应要求二次验证，实际响应=%v", out)
		}
		if _, ok := out["pending"]; !ok {
			t.Fatal("2FA 响应必须带 pending 令牌")
		}
	})

	t.Run("未开通2FA直接登录", func(t *testing.T) {
		s := newLoginTestServer(t)
		addUser(t, s, "bob", "password123", "")
		out := loginResp(t, s, "bob", "password123")
		if ok, _ := out["ok"].(bool); !ok {
			t.Fatalf("未开通2FA的用户应直接登录成功，实际响应=%v", out)
		}
		if need, _ := out["need2fa"].(bool); need {
			t.Fatal("未开通2FA的用户不应被要求二次验证")
		}
	})
}
