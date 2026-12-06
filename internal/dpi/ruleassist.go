package dpi

import (
	"encoding/json"
	"sort"
	"strings"
	"time"
)

// 未识别域名的归类助手：匹配范围、应用推荐、忽略列表。
// 匹配范围：默认按主域名（含所有子域名）建规则；公共 CDN、云托管、动态域名这类大家共用的后缀，
// 按主域名会把整个 CDN 都归给一个应用，所以主域名往下多取一段、默认改用完整域名。

const ignoreKey = "unknown_ignore"
const suggestMax = 3

var sharedSuffixes = []string{
	"cloudfront.net", "akamaized.net", "akamaihd.net", "akamai.net", "edgekey.net", "edgesuite.net",
	"fastly.net", "fastlylb.net", "azureedge.net", "azurefd.net", "azurewebsites.net", "trafficmanager.net",
	"cloudflare.net", "workers.dev", "pages.dev", "r2.dev", "b-cdn.net", "cdn77.org", "llnwd.net",
	"amazonaws.com", "elb.amazonaws.com", "appspot.com", "googleusercontent.com", "web.app", "firebaseapp.com",
	"github.io", "vercel.app", "netlify.app", "herokuapp.com", "onrender.com", "fly.dev",
	"myqcloud.com", "tencent-cloud.net", "dnsv1.com", "cdntip.com", "aliyuncs.com", "alikunlun.com",
	"kunlunca.com", "kunlunsl.com", "alicdn.com", "ksyuncdn.com", "qiniucdn.com", "qiniudns.com",
	"bdydns.com", "bcebos.com", "wscdns.com", "chinacache.net", "cdn20.com", "ourwebcdn.com",
	"cdnhwc1.com", "cdnhwc2.com", "hwcdn.net", "volcfcdn.com", "bytecdn.cn", "jomodns.com",
	"dpdns.org", "duckdns.org", "ddns.net", "no-ip.org", "noip.me", "synology.me", "myds.me",
	"quickconnect.to", "dynv6.net", "dyndns.org", "3322.org", "oray.net", "vicp.net", "f3322.net",
}

func init() {
	// 长的先比：elb.amazonaws.com 先于 amazonaws.com
	sort.SliceStable(sharedSuffixes, func(i, j int) bool { return len(sharedSuffixes[i]) > len(sharedSuffixes[j]) })
}

func sharedSuffix(domain string) string {
	d := strings.ToLower(strings.Trim(domain, "."))
	for _, s := range sharedSuffixes {
		if d == s || strings.HasSuffix(d, "."+s) {
			return s
		}
	}
	return ""
}

// Scope 匹配范围：base = 主域名（共用后缀往下多取一段），default = 默认选哪个
func Scope(domain string) map[string]interface{} {
	d := strings.ToLower(strings.Trim(domain, "."))
	sfx := sharedSuffix(d)
	base := ""
	if sfx != "" {
		extra := ""
		if d != sfx {
			parts := strings.Split(strings.TrimSuffix(d, "."+sfx), ".")
			extra = parts[len(parts)-1]
		}
		if extra != "" {
			base = extra + "." + sfx
		} else {
			base = d
		}
	} else {
		base = baseDomain(d)
	}
	def := "base"
	var shared interface{}
	if sfx != "" {
		def = "full"
		shared = sfx
	}
	return map[string]interface{}{"domain": d, "base": base, "default": def, "shared": shared}
}

// Suggest 给一个未识别域名推荐最多 3 个应用，每个带来源说明（sibling / keyword）
func (e *Engine) Suggest(domain string) []map[string]interface{} {
	cl := e.svc.Classifier()
	d := strings.ToLower(strings.Trim(domain, "."))
	var out []map[string]interface{}
	add := func(app, source string) {
		if app == "" {
			return
		}
		if !cl.HasApp(app) || cl.Vague(app) {
			return
		}
		for _, x := range out {
			if x["app"] == app {
				return
			}
		}
		out = append(out, map[string]interface{}{"app": app, "source": source})
	}
	base, _ := Scope(d)["base"].(string)
	rows, err := e.svc.DB.DB().Query(`SELECT app, SUM(bytes) FROM host_domain_day WHERE base=? AND domain<>?
		GROUP BY app ORDER BY SUM(bytes) DESC LIMIT 10`, base, d)
	if err == nil {
		for rows.Next() {
			var app string
			var b int64
			if rows.Scan(&app, &b) == nil {
				add(app, "sibling")
			}
		}
		rows.Close()
	}
	var labels []string
	for _, x := range strings.Split(d, ".") {
		if len(x) >= 4 {
			labels = append(labels, x)
		}
	}
	if len(labels) > 0 && len(out) < suggestMax {
		type hit struct {
			negLen int
			id     string
		}
		var hits []hit
		for _, a := range cl.Apps() {
			k := strings.ToLower(a.ID)
			if len(k) < 4 || !isAlnum(k) {
				continue
			}
			for _, x := range labels {
				if strings.Contains(x, k) {
					hits = append(hits, hit{-len(k), a.ID})
					break
				}
			}
		}
		sort.Slice(hits, func(i, j int) bool {
			if hits[i].negLen != hits[j].negLen {
				return hits[i].negLen < hits[j].negLen
			}
			return hits[i].id < hits[j].id
		})
		for i, h := range hits {
			if i >= suggestMax {
				break
			}
			add(h.id, "keyword")
		}
	}
	if len(out) > suggestMax {
		out = out[:suggestMax]
	}
	return out
}

func isAlnum(s string) bool {
	for _, r := range s {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9') {
			return false
		}
	}
	return true
}

// ---------------------------------------------------------------- 忽略列表

type ignoreEntry struct {
	Pattern string `json:"pattern"`
	Created int64  `json:"created"`
}

func (s *Store) Ignored() []ignoreEntry {
	raw, ok := s.GetSetting(ignoreKey)
	if !ok || raw == "" {
		return nil
	}
	var items []ignoreEntry
	if json.Unmarshal([]byte(raw), &items) != nil {
		return nil
	}
	out := items[:0]
	for _, x := range items {
		if x.Pattern != "" {
			out = append(out, x)
		}
	}
	return out
}

func (s *Store) saveIgnored(items []ignoreEntry) error {
	raw, _ := json.Marshal(items)
	return s.PutSetting(ignoreKey, string(raw))
}

func (s *Store) Ignore(patterns []string) error {
	items := s.Ignored()
	have := map[string]bool{}
	for _, x := range items {
		have[x.Pattern] = true
	}
	now := time.Now().Unix()
	for _, p := range patterns {
		if p != "" && !have[p] {
			items = append(items, ignoreEntry{p, now})
			have[p] = true
		}
	}
	return s.saveIgnored(items)
}

func (s *Store) Unignore(pattern string) (bool, error) {
	items := s.Ignored()
	var left []ignoreEntry
	for _, x := range items {
		if x.Pattern != pattern {
			left = append(left, x)
		}
	}
	err := s.saveIgnored(left)
	return len(left) != len(items), err
}

func ignoreMatches(pattern, domain string) bool {
	return domain == pattern || strings.HasSuffix(domain, "."+pattern)
}

func (s *Store) ignoredFn() func(string) bool {
	items := s.Ignored()
	return func(domain string) bool {
		for _, x := range items {
			if ignoreMatches(x.Pattern, domain) {
				return true
			}
		}
		return false
	}
}
