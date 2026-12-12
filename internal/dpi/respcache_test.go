package dpi

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// TestRespCacheFreshness 固化响应缓存的新鲜度契约：
//   - 相同 GET 在版本不变、TTL 内命中缓存（build 只执行一次）
//   - 落库使版本递增后，快照立即失效并重新构建
//   - 写操作（InvalidateRespCache）立即清空，不受 TTL 影响
//   - 带不同 query 的请求各用独立快照，互不串味
func TestRespCacheFreshness(t *testing.T) {
	InvalidateRespCache()
	dataVersion.Store(0)
	defer func() { InvalidateRespCache(); dataVersion.Store(0) }()

	s := &Service{}
	h := func(name string) func(http.ResponseWriter, *http.Request) {
		return func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = fmt.Fprintf(w, `{"v":%q}`, name)
		}
	}
	call := func(rng string) string {
		r := httptest.NewRequest(http.MethodGet, "/api/dpi/stats/apps?range="+rng, nil)
		w := httptest.NewRecorder()
		s.cached(w, r, "/stats/apps", h(rng))
		return w.Body.String()
	}

	// 1) 首次构建 + 同 key 命中
	first := call("today")
	second := call("today")
	if first != second {
		t.Fatalf("同 key 应命中缓存：%q != %q", first, second)
	}

	// 2) 落库递增版本 → 缓存失效。把 build 换个输出，验证确实重新构建。
	BumpDataVersion()
	// 用一个新的 handler 输出不同值，确认不会返回旧字节
	r := httptest.NewRequest(http.MethodGet, "/api/dpi/stats/apps?range=today", nil)
	w := httptest.NewRecorder()
	s.cached(w, r, "/stats/apps", h("fresh-after-flush"))
	if w.Body.String() == first {
		t.Fatalf("落库后缓存应失效，但仍返回旧快照：%s", w.Body.String())
	}

	// 3) 写操作立即失效（TTL 还远未到）
	beforeWrite := call("today") // 缓存 "fresh-after-flush"
	InvalidateRespCache()
	r = httptest.NewRequest(http.MethodGet, "/api/dpi/stats/apps?range=today", nil)
	w = httptest.NewRecorder()
	s.cached(w, r, "/stats/apps", h("after-write"))
	if w.Body.String() == beforeWrite {
		t.Fatalf("写操作后缓存应立即失效，但仍返回旧快照：%s", w.Body.String())
	}

	// 4) 不同 query 各自独立
	week := call("week")
	today := call("today")
	if week == today {
		t.Fatalf("不同 query 不应共用快照：week=%s today=%s", week, today)
	}
}

// TestRespCacheTTLExpiry 验证即使版本未变，超过 TTL 也会过期（防止陈旧数据长期停留）。
func TestRespCacheTTLExpiry(t *testing.T) {
	InvalidateRespCache()
	dataVersion.Store(0)
	defer func() { InvalidateRespCache(); dataVersion.Store(0) }()

	oldTTL := respTTL
	respTTL = 30 * time.Millisecond
	defer func() { respTTL = oldTTL }()

	s := &Service{}
	var n atomic.Int32
	build := func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = fmt.Fprintf(w, `{"n":%d}`, n.Add(1))
	}
	call := func() string {
		r := httptest.NewRequest(http.MethodGet, "/api/dpi/stats/hosts", nil)
		w := httptest.NewRecorder()
		s.cached(w, r, "/stats/hosts", build)
		return w.Body.String()
	}

	a := call()
	b := call()
	if a != b {
		t.Fatalf("TTL 内应命中：%q != %q", a, b)
	}
	time.Sleep(50 * time.Millisecond)
	c := call()
	if c == a {
		t.Fatalf("超过 TTL 应过期重建，但仍返回 %s", c)
	}
}
