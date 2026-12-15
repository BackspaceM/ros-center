package dpi

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// respcache 缓存「统计类」GET 接口的最终 JSON 字节。
//
// 为什么缓存在响应层而不是 Engine 聚合函数层：
//   - apiApps 会把 mihomo 的流量合并进 TopApps 返回的 map，若缓存 Engine 返回值会被
//     调用方就地修改而污染；缓存已编码的字节天然不可变，无此风险。
//   - 一次命中同时省掉 SQLite 聚合查询、Go 端分组排序和 JSON 编码三段开销。
//
// 失效策略（双保险）：
//   - 数据版本 dataVersion：每次落库成功后自增，版本变化即整批失效；
//   - TTL 上限：防止某些未自增版本的路径导致陈旧数据长期停留；
//   - 强制失效：规则/识别库/人员等写操作后调用 InvalidateRespCache 立即清空。
//
// 只缓存结果不依赖调用者身份的统计读接口，且仅 GET。

type respEntry struct {
	body []byte
	ver  uint64
	at   time.Time
}

var (
	respCacheMu sync.RWMutex
	respCache   = map[string]respEntry{}
	dataVersion atomic.Uint64
	// TTL 只作为“版本未递增”时的兜底：正常路径由落库递增版本 / 写操作立即失效，
	// 取 30s 让前端 3s 轮询与多标签页共享同一份快照，重查询不重复打库；
	// 空闲期无落库、版本不变，快照自然复用，也避免缓存永远命中不了。
	respTTL = 30 * time.Second
	// respCacheMax 限制快照条目上限，防止带随机 query 的请求无限撑大 map。
	respCacheMax = 256
)

// cacheableGET 判断某个 /api/dpi 子路径是否可缓存。p 已去掉 /api/dpi 前缀。
// 只放统计聚合类读接口；元数据/配置/进度/规则列表类不缓存。
func cacheableGET(p string) bool {
	switch p {
	case "/stats/apps", "/stats/hosts", "/stats/destinations",
		"/stats/destinations/hosts", "/stats/proxy/routes",
		// 洞察下三页首次打开慢：这几条此前既不在白名单也没走 cached 包装，
		// 每次进入都全量重算（LoadInsightRowsMulti + AnalyzeMany）。纳入快照缓存。
		"/people", "/admin/rules/stats", "/admin/rules/unknown-domains",
		// 识别规则页每次进入都要 ListRules + 逐条 ruleDict，规则量较大时是慢源；
		// 规则写操作已走 InvalidateRespCache 立即失效，缓存安全。
		"/admin/rules":
		return true
	}
	// 应用详情 /stats/apps/<id>/detail、人员详情 /people/<id>/detail
	if strings.HasPrefix(p, "/stats/apps/") && strings.HasSuffix(p, "/detail") {
		return true
	}
	if strings.HasPrefix(p, "/people/") && strings.HasSuffix(p, "/detail") {
		return true
	}
	return false
}

// respCacheKey 把路径 + query 编成稳定 key（query 做哈希，避免超长/特殊字符）。
func respCacheKey(p, rawQuery string) string {
	if rawQuery == "" {
		return p
	}
	s := sha256.Sum256([]byte(rawQuery))
	return p + "?" + hex.EncodeToString(s[:8])
}

// getRespCache 命中且未过期时返回字节。命中后调用方只写不修改。
// 过期/旧版本的条目在此顺手删除，避免失效快照长期占内存。
func getRespCache(key string) ([]byte, bool) {
	respCacheMu.Lock()
	e, ok := respCache[key]
	if !ok {
		respCacheMu.Unlock()
		return nil, false
	}
	if e.ver != dataVersion.Load() || time.Since(e.at) > respTTL {
		delete(respCache, key)
		respCacheMu.Unlock()
		return nil, false
	}
	body := e.body
	respCacheMu.Unlock()
	return body, true
}

func putRespCache(key string, body []byte) {
	ver := dataVersion.Load()
	respCacheMu.Lock()
	defer respCacheMu.Unlock()
	// 编码期间版本已变（发生落库），丢弃这次的旧快照
	if e, ok := respCache[key]; ok && e.ver != ver {
		delete(respCache, key)
		return
	}
	if len(respCache) >= respCacheMax {
		// 先淘汰过期/旧版本条目；仍超限说明都是新鲜快照，整体清空重建，
		// 统计快照重建成本低，远小于无上限增长的内存风险。
		for k, ent := range respCache {
			if ent.ver != ver || time.Since(ent.at) > respTTL {
				delete(respCache, k)
			}
		}
		if len(respCache) >= respCacheMax {
			respCache = map[string]respEntry{}
		}
	}
	respCache[key] = respEntry{body: body, ver: ver, at: time.Now()}
}

// BumpDataVersion 落库成功后调用：让所有统计快照失效。
func BumpDataVersion() { dataVersion.Add(1) }

// bumpMinInterval 是落库驱动的版本递增最小间隔。生产端每约 5s 落库一次，若每次都递增，
// 30s TTL 的响应快照几乎命中不了——用户首次打开洞察页必然撞上冷查询（最慢 1.27s）。
// 统计聚合类页面对 10s 级新鲜度不敏感，节流让快照稳定复用；管理类写操作仍走
// InvalidateRespCache 立即清空，保存后 UI 立刻更新，不受影响。
const bumpMinInterval = 10 * time.Second

var lastBump atomic.Int64 // UnixNano

// BumpDataVersionThrottled 落库成功后调用，最多每 bumpMinInterval 递增一次版本。
// 相比 BumpDataVersion，它避免高频落库把整批响应快照反复打散。
func BumpDataVersionThrottled() {
	now := time.Now().UnixNano()
	last := lastBump.Load()
	if now-last < int64(bumpMinInterval) {
		return
	}
	if lastBump.CompareAndSwap(last, now) {
		dataVersion.Add(1)
	}
}

// InvalidateRespCache 规则/识别库/人员/设置等写操作后调用，立即清空全部统计快照。
func InvalidateRespCache() {
	respCacheMu.Lock()
	respCache = map[string]respEntry{}
	respCacheMu.Unlock()
}

// cached 是带响应层缓存的 handler 包装：可缓存的 GET 先查缓存，未命中则经
// captureWriter 编码一次、存字节、再回放给真实 ResponseWriter。
func (s *Service) cached(w http.ResponseWriter, r *http.Request, p string, build func(http.ResponseWriter, *http.Request)) {
	key := respCacheKey(p, r.URL.RawQuery)
	if body, ok := getRespCache(key); ok {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(body)
		return
	}
	cw := &captureWriter{header: make(http.Header), code: http.StatusOK}
	build(cw, r)
	body := cw.buf.Bytes()
	// 只缓存 200 成功响应，错误不缓存
	if cw.code == http.StatusOK {
		putRespCache(key, append([]byte(nil), body...))
	}
	for k, vals := range cw.header {
		for _, v := range vals {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(cw.code)
	_, _ = w.Write(body)
}

// captureWriter 把一次响应完整编码到内存，回放阶段由 cached 写给真实 writer。
type captureWriter struct {
	header http.Header
	code   int
	buf    bytes.Buffer
}

func (c *captureWriter) Header() http.Header         { return c.header }
func (c *captureWriter) WriteHeader(code int)        { c.code = code }
func (c *captureWriter) Write(b []byte) (int, error) { return c.buf.Write(b) }
