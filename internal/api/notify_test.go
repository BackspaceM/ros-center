package api

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
)

func TestSealChannelNoDoubleEncrypt(t *testing.T) {
	s := newLoginTestServer(t)
	c := notifyChannel{
		ID: "ch-1", Type: "wecom", CorpID: "ww1234567890", Secret: "s3cret-value",
		AgentID: "1000002", ToUser: "@all", WeComAPI: "https://wecom-proxy.example.com/cgi-bin",
	}
	sealed := s.sealChannel(c)
	if !strings.HasPrefix(sealed.CorpID, "enc:v1:") || !strings.HasPrefix(sealed.Secret, "enc:v1:") {
		t.Fatalf("凭据应加密落盘: %+v", sealed)
	}
	if sealed.CorpID == c.CorpID || sealed.Secret == c.Secret {
		t.Fatal("密文不应等于明文")
	}
	// 再次 seal（编辑/保存规则沿用旧密文）不应套第二层
	again := s.sealChannel(sealed)
	if again.CorpID != sealed.CorpID || again.Secret != sealed.Secret {
		t.Fatalf("重复 seal 改变了密文: %q -> %q", sealed.CorpID, again.CorpID)
	}
	got := s.unsealChannel(again)
	if got.CorpID != c.CorpID || got.Secret != c.Secret {
		t.Fatalf("unseal = %q/%q, want %q/%q", got.CorpID, got.Secret, c.CorpID, c.Secret)
	}
}

func TestMergeChannelsKeepsSingleEncryption(t *testing.T) {
	s := newLoginTestServer(t)
	old := s.sealChannel(notifyChannel{
		ID: "ch-1", Type: "wecom", Name: "wx", Enabled: true,
		CorpID: "ww-keep", Secret: "sec-keep", AgentID: "1000002", ToUser: "@all",
		WeComAPI: "https://wecom-proxy.example.com/cgi-bin",
	})
	for _, tc := range []struct{ name, corp, secret string }{
		{"空凭据（开关/规则保存）", "", ""},
		{"掩码凭据（编辑后保存）", notifyMask, notifyMask},
	} {
		arr := []any{map[string]any{
			"id": "ch-1", "type": "wecom", "name": "wx", "enabled": true,
			"corpId": tc.corp, "secret": tc.secret, "agentId": "1000002", "toUser": "@all",
			"wecomApi": "https://wecom-proxy.example.com/cgi-bin",
		}}
		merged, err := s.mergeChannelsChecked([]notifyChannel{old}, arr)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if len(merged) != 1 {
			t.Fatalf("%s: merged len=%d", tc.name, len(merged))
		}
		if merged[0].CorpID != old.CorpID || merged[0].Secret != old.Secret {
			t.Fatalf("%s: 沿用的密文被二次加密", tc.name)
		}
		got := s.unsealChannel(merged[0])
		if got.CorpID != "ww-keep" || got.Secret != "sec-keep" {
			t.Fatalf("%s: unseal = %q/%q", tc.name, got.CorpID, got.Secret)
		}
	}
}

func TestUnsealLegacyDoubleEncrypted(t *testing.T) {
	s := newLoginTestServer(t)
	e1, err := s.cfg.DB.EncryptSecret("ww-legacy")
	if err != nil {
		t.Fatal(err)
	}
	e2, err := s.cfg.DB.EncryptSecret(e1)
	if err != nil {
		t.Fatal(err)
	}
	got := s.unsealChannel(notifyChannel{CorpID: e2, Secret: "plain-secret"})
	if got.CorpID != "ww-legacy" || got.Secret != "plain-secret" {
		t.Fatalf("历史双层密文应能还原: %q/%q", got.CorpID, got.Secret)
	}
	bad := s.unsealChannel(notifyChannel{CorpID: "enc:v1:not-a-valid-cipher", Secret: e2})
	if bad.CorpID != "" {
		t.Fatalf("解不开的密文不应原样当凭据: %q", bad.CorpID)
	}
	if bad.Secret != "ww-legacy" {
		t.Fatalf("Secret 应正常还原: %q", bad.Secret)
	}
}

func TestRedactNotifyErr(t *testing.T) {
	raw := `Get "https://ros.example/cgi-bin/gettoken?corpid=ww123&corpsecret=SEC&x=1": tls: failed; ` +
		`Post "https://api.telegram.org/bot123:ABC/sendMessage": x; ` +
		`Post "https://hook.example/push?key=K1&a=2": y; blob enc:v1:AbCd-_`
	out := redactNotifyErr(raw)
	for _, secret := range []string{"ww123", "SEC", "123:ABC", "K1", "AbCd"} {
		if strings.Contains(out, secret) {
			t.Errorf("未脱敏 %q: %s", secret, out)
		}
	}
	if !strings.Contains(out, "gettoken") || !strings.Contains(out, "tls: failed") {
		t.Errorf("脱敏不应丢失排查信息: %s", out)
	}
}

func TestMemberTagDedupKey(t *testing.T) {
	// 天数类：同一成员同一档位 key 稳定，档位跃升产生新 key（触发"刚达标再推一次"）。
	k2 := memberTagDedupKey("family:late_night", "Backspace", 2, "days")
	k2again := memberTagDedupKey("family:late_night", "Backspace", 2, "days")
	k3 := memberTagDedupKey("family:late_night", "Backspace", 3, "days")
	if k2 != k2again {
		t.Fatalf("同一档位 key 应稳定: %q != %q", k2, k2again)
	}
	if k2 == k3 {
		t.Fatalf("档位跃升应产生新 key: %q == %q", k2, k3)
	}
	// 不同成员互不干扰。
	if memberTagDedupKey("family:late_night", "Alice", 2, "days") == k2 {
		t.Fatal("不同成员的 key 不应相同")
	}
	// 秒数类：按自然日聚合，同一天不同数值 key 相同（避免每轮微增重复推）。
	s1 := memberTagDedupKey("enterprise:stock_work", "张三", 120, "seconds")
	s2 := memberTagDedupKey("enterprise:stock_work", "张三", 480, "seconds")
	if s1 != s2 {
		t.Fatalf("秒数类同一天应聚合为同一 key: %q != %q", s1, s2)
	}
}

// TestSaveNotifyConcurrent 验证并发保存不会因共用临时文件而在 rename 时报
// "no such file or directory"（对应线上速点导致的写入失败）。
func TestSaveNotifyConcurrent(t *testing.T) {
	dir := t.TempDir()
	s := &Server{cfg: Config{DataDir: dir}, auditAttempted: map[string]bool{}}
	const n = 24
	errs := make(chan error, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			d := notifyDoc{Rules: defaultNotifyRules()}
			d.Channels = []notifyChannel{{ID: "c", Type: "bark", Name: "bark", Enabled: true, URL: "https://example.com/" + strconv.Itoa(i)}}
			errs <- s.saveNotify(d)
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("并发写入不应失败: %v", err)
		}
	}
	// 最终文件必须是可解析的完整 JSON，且没有残留 .tmp 文件。
	b, err := os.ReadFile(s.notifyFile())
	if err != nil {
		t.Fatalf("读取 notify.json 失败: %v", err)
	}
	var got notifyDoc
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatalf("notify.json 不是合法 JSON: %v", err)
	}
	matches, _ := filepath.Glob(filepath.Join(dir, ".notify-*.tmp"))
	if len(matches) != 0 {
		t.Fatalf("不应残留临时文件: %v", matches)
	}
}
