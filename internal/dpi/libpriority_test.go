package dpi

import (
	"testing"
)

// 多识别库优先级回归测试（用户核心诉求）：
//  1. A 库没命中 → 继续问 B 库，B 有定义就以 B 为准（"其他"只在全部库问完后兜底）。
//  2. A、B 都定义了同一域名/IP → 按优先级，排在前面的库赢。
//  3. 域名与 CIDR 都要满足上述两条。

func mkLibEntries(libID int64, domainApp, cidrApp string, domains, cidrs []string) []LibEntry {
	var out []LibEntry
	for _, d := range domains {
		out = append(out, LibEntry{LibID: libID, LibName: "lib", AppID: domainApp, AppName: domainApp,
			Category: "site", Kind: "domain", Pattern: d})
	}
	for _, c := range cidrs {
		out = append(out, LibEntry{LibID: libID, LibName: "lib", AppID: cidrApp, AppName: cidrApp,
			Category: "site", Kind: "cidr", Pattern: c})
	}
	return out
}

func TestLibPriority_DomainFallbackToB(t *testing.T) {
	// A 库(lib:1)只有 aaa.com；B 库(lib:2)有 bbb.com。查 bbb.com 应落到 B，不是"其他"。
	libs := append(
		mkLibEntries(1, "app_a", "app_a", []string{"aaa.com"}, nil),
		mkLibEntries(2, "app_b", "app_b", []string{"bbb.com"}, nil)...,
	)
	cl, err := NewClassifier(nil, libs, nil, []string{"lib:1", "lib:2"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := cl.MatchDomain("www.bbb.com"); got != "app_b" {
		t.Errorf("A 未命中应回落到 B：期望 app_b，实际 %q", got)
	}
	if got := cl.Classify("1.2.3.4", 6, 443, "www.bbb.com", ""); got != "app_b" {
		t.Errorf("端到端 Classify 应得 app_b，实际 %q", got)
	}
	if got := cl.MatchDomain("ccc.com"); got != "" {
		t.Errorf("A、B 都没有应返回空（由 Classify 兜底为其他），实际 %q", got)
	}
	if got := cl.Classify("1.2.3.4", 6, 443, "ccc.com", ""); got != unknownApp {
		t.Errorf("全未命中应兜底为 other，实际 %q", got)
	}
}

func TestLibPriority_DomainBothWinByOrder(t *testing.T) {
	// A、B 都定义 same.com：order=[1,2] 时 A 赢；order=[2,1] 时 B 赢。
	libs := append(
		mkLibEntries(1, "app_a", "app_a", []string{"same.com"}, nil),
		mkLibEntries(2, "app_b", "app_b", []string{"same.com"}, nil)...,
	)
	clA, _ := NewClassifier(nil, libs, nil, []string{"lib:1", "lib:2"}, nil)
	if got := clA.MatchDomain("same.com"); got != "app_a" {
		t.Errorf("order=[1,2] 期望 app_a，实际 %q", got)
	}
	clB, _ := NewClassifier(nil, libs, nil, []string{"lib:2", "lib:1"}, nil)
	if got := clB.MatchDomain("same.com"); got != "app_b" {
		t.Errorf("order=[2,1] 期望 app_b，实际 %q", got)
	}
}

func TestLibPriority_CIDRFallbackAndOrder(t *testing.T) {
	// A 库只有 10.0.0.0/8，B 库有 10.1.0.0/16 和 192.168.0.0/16。
	libs := append(
		mkLibEntries(1, "cidr_a", "cidr_a", nil, []string{"10.0.0.0/8"}),
		mkLibEntries(2, "cidr_b", "cidr_b", nil, []string{"10.1.0.0/16", "192.168.0.0/16"})...,
	)
	cl, _ := NewClassifier(nil, libs, nil, []string{"lib:1", "lib:2"}, nil)

	// 192.168.1.1 只有 B 有 → 用 B。
	if got := cl.Classify("192.168.1.1", 6, 443, "", ""); got != "cidr_b" {
		t.Errorf("A 无、B 有的 CIDR 应用取 B：期望 cidr_b，实际 %q", got)
	}
	// 10.1.1.1 两库都覆盖 → 按优先级 A 赢（A 的 /8 在前）。
	if got := cl.Classify("10.1.1.1", 6, 443, "", ""); got != "cidr_a" {
		t.Errorf("CIDR 两库都命中应按优先级取 A：期望 cidr_a，实际 %q", got)
	}

	// 反序：B 在前，则 10.1.1.1 归 B。
	cl2, _ := NewClassifier(nil, libs, nil, []string{"lib:2", "lib:1"}, nil)
	if got := cl2.Classify("10.1.1.1", 6, 443, "", ""); got != "cidr_b" {
		t.Errorf("反序后 CIDR 应取 B：期望 cidr_b，实际 %q", got)
	}
}

func TestLibPriority_DomainBeatsCIDR(t *testing.T) {
	// 高优先级库的域名命中，应优先于低优先级库的 CIDR（Classify 先域名后 IP）。
	libs := append(
		mkLibEntries(1, "cidr_a", "cidr_a", nil, []string{"10.0.0.0/8"}),
		mkLibEntries(2, "dom_b", "dom_b", []string{"example.com"}, nil)...,
	)
	cl, _ := NewClassifier(nil, libs, nil, []string{"lib:1", "lib:2"}, nil)
	if got := cl.Classify("10.1.1.1", 6, 443, "example.com", ""); got != "dom_b" {
		t.Errorf("域名命中应优先于 IP 段：期望 dom_b，实际 %q", got)
	}
}
