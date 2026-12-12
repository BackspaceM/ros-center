package dpi

import (
	"strings"
	"testing"
)

// matchDomainLegacy 是改写前的候选构造逻辑，作为 oracle 逐例比对新实现，
// 确保零分配改写对任意域名形态都产生完全一致的候选序列与匹配结果。
func matchDomainLegacy(name string, suffixMaps []map[string]string) string {
	name = strings.Trim(strings.ToLower(name), ".")
	if name == "" {
		return ""
	}
	parts := strings.Split(name, ".")
	if len(parts) < 1 {
		return ""
	}
	cands := make([]string, 0, len(parts)-1)
	for i := 0; i < len(parts)-1; i++ {
		cands = append(cands, strings.Join(parts[i:], "."))
	}
	for _, m := range suffixMaps {
		if len(m) == 0 {
			continue
		}
		for _, cand := range cands {
			if hit, ok := m[cand]; ok {
				return hit
			}
		}
	}
	return ""
}

func TestMatchDomainEquivalentToLegacy(t *testing.T) {
	// 构造一个分类器：自定义规则作为高优先级来源，一个库作为低优先级来源。
	custom := []CustomRule{
		{Kind: "domain", Pattern: "com", AppID: "custom_tld"},           // 高优先级只有 TLD
		{Kind: "domain", Pattern: "example.com", AppID: "custom_exact"}, // 高优先级有二级
		{Kind: "domain", Pattern: "deep.a.example.com", AppID: "custom_deep"},
	}
	libs := mkLibEntries(1, "lib_app", "lib_app", []string{"example.com", "a.example.com", "other.net"}, nil)

	c, err := NewClassifier(custom, libs, nil, []string{"custom", "lib:1"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	// oracle 用同样的两张来源 map（顺序：custom 优先）
	legacyMaps := []map[string]string{c.srcSuffix["custom"], c.srcSuffix["lib:1"]}

	names := []string{
		"", "com", ".", "EXAMPLE.COM", "www.example.com", "a.example.com",
		"deep.a.example.com", "x.deep.a.example.com", "other.net", "www.other.net",
		"unknown.org", "example.com.", "..example.com..", "a.b.c.d.e.f.g.h.example.com",
		"localhost", "192.168.1.1",
	}
	for _, name := range names {
		got := c.MatchDomain(name)
		want := matchDomainLegacy(name, legacyMaps)
		if got != want {
			t.Errorf("MatchDomain(%q) = %q, legacy = %q", name, got, want)
		}
	}
}
