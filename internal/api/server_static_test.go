package api

import (
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func gunzipBody(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	gz, err := gzip.NewReader(rec.Body)
	if err != nil {
		t.Fatalf("gzip reader: %v", err)
	}
	defer gz.Close()
	b, err := io.ReadAll(gz)
	if err != nil {
		t.Fatalf("gzip read: %v", err)
	}
	return string(b)
}

func TestServeStaticGzipAndCache(t *testing.T) {
	dir := t.TempDir()
	html := strings.Repeat("<!-- ros center static entry -->\n", 40) +
		"<script src=\"/app.js?v=__ROS_ASSETS__\"></script><title>__ROS_VERSION__</title>\n"
	js := strings.Repeat("window.__AssetTest = '0123456789abcdef';\n", 60)
	png := append([]byte("\x89PNG\r\n\x1a\n"), []byte(strings.Repeat("binarydata", 200))...)
	for name, content := range map[string]string{"index.html": html, "app.js": js} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "logo.png"), png, 0644); err != nil {
		t.Fatal(err)
	}
	srv := &Server{cfg: Config{PublicDir: dir, Version: "v2.0.42"}, assetStamp: "abc123"}
	ver := srv.assetVersion()

	// 入口 HTML：gzip 压缩 + 指纹注入 + no-store（不协商 304）
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Accept-Encoding", "gzip, br")
	rec := httptest.NewRecorder()
	srv.serveStatic(rec, req, "/")
	if rec.Code != 200 || rec.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("html gzip: code=%d enc=%q", rec.Code, rec.Header().Get("Content-Encoding"))
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("html cache: %q", rec.Header().Get("Cache-Control"))
	}
	if !strings.Contains(rec.Header().Get("Vary"), "Accept-Encoding") {
		t.Fatalf("missing Vary: %q", rec.Header().Get("Vary"))
	}
	body := gunzipBody(t, rec)
	if strings.Contains(body, "__ROS_ASSETS__") || !strings.Contains(body, ver) || !strings.Contains(body, "v2.0.42") {
		t.Fatalf("html injection failed: %q", body[len(body)-160:])
	}

	// 带指纹的 JS：gzip + immutable 长缓存
	req = httptest.NewRequest(http.MethodGet, "/app.js?v="+ver, nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rec = httptest.NewRecorder()
	srv.serveStatic(rec, req, "/app.js")
	if rec.Code != 200 || rec.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("js gzip: code=%d enc=%q", rec.Code, rec.Header().Get("Content-Encoding"))
	}
	if rec.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" {
		t.Fatalf("js cache: %q", rec.Header().Get("Cache-Control"))
	}
	if gunzipBody(t, rec) != js {
		t.Fatal("js gzip content mismatch")
	}

	// 无指纹、无 gzip：保持 no-cache 且内容一致
	req = httptest.NewRequest(http.MethodGet, "/app.js", nil)
	rec = httptest.NewRecorder()
	srv.serveStatic(rec, req, "/app.js")
	if rec.Code != 200 || rec.Header().Get("Content-Encoding") != "" || rec.Header().Get("Cache-Control") != "no-cache" {
		t.Fatalf("js plain: code=%d enc=%q cache=%q", rec.Code, rec.Header().Get("Content-Encoding"), rec.Header().Get("Cache-Control"))
	}
	if rec.Body.String() != js {
		t.Fatal("js plain content mismatch")
	}

	// 旧指纹 / 任意 ?v= 参数不得触发 immutable 长缓存
	req = httptest.NewRequest(http.MethodGet, "/app.js?v=stale", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rec = httptest.NewRecorder()
	srv.serveStatic(rec, req, "/app.js")
	if rec.Header().Get("Cache-Control") != "no-cache" {
		t.Fatalf("stale fingerprint cache: %q", rec.Header().Get("Cache-Control"))
	}

	// gzip 响应忽略 Range：不允许对压缩流做 206 部分响应
	req = httptest.NewRequest(http.MethodGet, "/app.js?v="+ver, nil)
	req.Header.Set("Accept-Encoding", "gzip")
	req.Header.Set("Range", "bytes=0-99")
	rec = httptest.NewRecorder()
	srv.serveStatic(rec, req, "/app.js")
	if rec.Code != 200 || rec.Header().Get("Content-Encoding") != "gzip" || rec.Header().Get("Content-Range") != "" {
		t.Fatalf("gzip range: code=%d enc=%q range=%q", rec.Code, rec.Header().Get("Content-Encoding"), rec.Header().Get("Content-Range"))
	}
	if got := staticContentType("/app.js"); got != "text/javascript; charset=utf-8" {
		t.Fatalf("js content type: %q", got)
	}
	if gunzipBody(t, rec) != js {
		t.Fatal("gzip range body mismatch")
	}

	// 二进制图片不压缩
	req = httptest.NewRequest(http.MethodGet, "/logo.png?v="+ver, nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rec = httptest.NewRecorder()
	srv.serveStatic(rec, req, "/logo.png")
	if rec.Code != 200 || rec.Header().Get("Content-Encoding") != "" {
		t.Fatalf("png should not gzip: code=%d enc=%q", rec.Code, rec.Header().Get("Content-Encoding"))
	}

	// SPA 回落同样返回注入后的 index.html
	req = httptest.NewRequest(http.MethodGet, "/dashboard", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rec = httptest.NewRecorder()
	srv.serveStatic(rec, req, "/dashboard")
	if rec.Code != 200 || rec.Header().Get("Cache-Control") != "no-store" || !strings.Contains(gunzipBody(t, rec), ver) {
		t.Fatalf("spa fallback: code=%d cache=%q", rec.Code, rec.Header().Get("Cache-Control"))
	}

	// 路径穿越防护
	req = httptest.NewRequest(http.MethodGet, "/../secret", nil)
	rec = httptest.NewRecorder()
	srv.serveStatic(rec, req, "/../secret")
	if rec.Code != 404 {
		t.Fatalf("path traversal should 404, got %d", rec.Code)
	}
}

func TestAcceptsGzip(t *testing.T) {
	cases := []struct {
		header string
		want   bool
	}{
		{"", false},
		{"gzip", true},
		{"gzip, deflate, br", true},
		{"br, gzip;q=0.8", true},
		{"gzip;q=0", false},
		{"gzip;q=0.000", false},
		{"br", false},
		{"GZIP", true},
	}
	for _, c := range cases {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.Header.Set("Accept-Encoding", c.header)
		if got := acceptsGzip(req); got != c.want {
			t.Errorf("Accept-Encoding %q: got %v, want %v", c.header, got, c.want)
		}
	}
}
