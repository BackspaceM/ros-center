package dpi

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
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

// TestRespCacheSingleflight 验证同 key 并发 GET 只构建一次，且所有等待者拿到同一份响应。
func TestRespCacheSingleflight(t *testing.T) {
	InvalidateRespCache()
	dataVersion.Store(0)
	defer func() { InvalidateRespCache(); dataVersion.Store(0) }()

	s := &Service{}
	var builds atomic.Int32
	entered := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	build := func(w http.ResponseWriter, _ *http.Request) {
		builds.Add(1)
		once.Do(func() { close(entered) })
		<-release
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = fmt.Fprint(w, `{"ok":true}`)
	}
	const n = 6
	var wg sync.WaitGroup
	results := make([]string, n)
	start := make(chan struct{})
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			r := httptest.NewRequest(http.MethodGet, "/api/dpi/stats/destinations?range=today", nil)
			w := httptest.NewRecorder()
			<-start
			s.cached(w, r, "/stats/destinations", build)
			results[i] = w.Body.String()
		}(i)
	}
	close(start)
	<-entered
	close(release)
	wg.Wait()
	if builds.Load() != 1 {
		t.Fatalf("并发同 key 应只构建一次，实际 %d 次", builds.Load())
	}
	for i, b := range results {
		if b != `{"ok":true}` {
			t.Fatalf("等待者 %d 未收到共享响应：%q", i, b)
		}
	}
}

// TestRespCacheInvalidateDuringBuild 验证构建期间发生写操作失效时，旧结果不回写缓存。
func TestRespCacheInvalidateDuringBuild(t *testing.T) {
	InvalidateRespCache()
	dataVersion.Store(0)
	defer func() { InvalidateRespCache(); dataVersion.Store(0) }()

	s := &Service{}
	entered := make(chan struct{})
	release := make(chan struct{})
	once := sync.Once{}
	build := func(w http.ResponseWriter, _ *http.Request) {
		once.Do(func() { close(entered) })
		<-release
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = fmt.Fprint(w, `{"v":"stale"}`)
	}
	done := make(chan struct{})
	go func() {
		r := httptest.NewRequest(http.MethodGet, "/api/dpi/stats/apps?range=today", nil)
		s.cached(httptest.NewRecorder(), r, "/stats/apps", build)
		close(done)
	}()
	<-entered
	InvalidateRespCache()
	close(release)
	<-done

	r := httptest.NewRequest(http.MethodGet, "/api/dpi/stats/apps?range=today", nil)
	w := httptest.NewRecorder()
	s.cached(w, r, "/stats/apps", func(ww http.ResponseWriter, _ *http.Request) {
		_, _ = fmt.Fprint(ww, `{"v":"fresh"}`)
	})
	if w.Body.String() != `{"v":"fresh"}` {
		t.Fatalf("失效期间的旧构建不应回写缓存，实际 %s", w.Body.String())
	}
}
