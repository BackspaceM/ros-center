package dpi

import (
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// 旁路代理（mihomo / Clash API）轮询：每隔几秒读一次 /connections，按连接 id 计算新增字节，
// 交给引擎按“终端 + 域名”记账。地址与密钥在“识别规则 → 代理分流”里填写。

var userinfoRe = regexp.MustCompile(`://[^/@]*@`)
var ruleSetRe = regexp.MustCompile(`^\s*rule_set=\[?([^\]=]*?)\]?\s*=>`)

// 轮询共用同一个客户端，复用 TCP/TLS 连接；每 5s 新建 Transport 会不断丢弃
// 空闲连接并堆积 TIME_WAIT。与源码一致：轮询允许自签证书。
var proxyHTTP = &http.Client{
	Timeout: 8 * time.Second,
	Transport: &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
		MaxIdleConns:    4,
		IdleConnTimeout: 90 * time.Second,
	},
}

type ProxyPoller struct {
	eng *Engine

	mu      sync.Mutex
	URL     string
	Secret  string
	OK      bool
	Err     string
	Last    int64
	Conns   int
	Bytes   int64
	Version string
	prev    map[string][2]int64
}

func NewProxyPoller(eng *Engine) *ProxyPoller {
	return &ProxyPoller{eng: eng, prev: map[string][2]int64{}}
}

func (p *ProxyPoller) Enabled() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.URL != ""
}

func (p *ProxyPoller) Configure(rawURL, secret string) {
	u := strings.TrimRight(strings.TrimSpace(rawURL), "/")
	p.mu.Lock()
	defer p.mu.Unlock()
	if u != p.URL || secret != p.Secret {
		p.prev = map[string][2]int64{}
		p.OK, p.Err, p.Version = false, "", ""
	}
	p.URL, p.Secret = u, secret
}

func (p *ProxyPoller) HostIP() string {
	p.mu.Lock()
	u := p.URL
	p.mu.Unlock()
	parsed, err := url.Parse(u)
	if err != nil {
		return ""
	}
	h := parsed.Hostname()
	if _, err := netip.ParseAddr(h); err != nil {
		return ""
	}
	return h
}

// routeInfo (出口节点, 策略组, 规则, 可用来认应用的名字)。chains 是 [节点, …, 策略组]；
// rule 形如 "rule_set=Telegram0 => route(✈️ Telegram)"、"rule_set=[A0 B0] => route(X)"、final
func routeInfo(c proxyConn) (string, string, string, []string) {
	var chains []string
	for _, x := range c.Chains {
		if x != "" {
			chains = append(chains, x)
		}
	}
	node, group := "", ""
	if len(chains) > 0 {
		node, group = chains[0], chains[len(chains)-1]
	}
	rule := strings.TrimSpace(c.Rule)
	var names []string
	if m := ruleSetRe.FindStringSubmatch(rule); m != nil {
		names = append(names, strings.Fields(m[1])...)
	}
	if len(chains) > 1 {
		names = append(names, chains[1:]...)
	}
	if len(rule) > 120 {
		rule = rule[:120]
	}
	return node, group, rule, names
}

// mihomo 的 /connections 把端口序列化成字符串（"sourcePort": "52216"），
// 部分兼容实现又给数字，两种都接受。
type flexPort int

func (f *flexPort) UnmarshalJSON(b []byte) error {
	s := strings.Trim(strings.TrimSpace(string(b)), `"`)
	if s == "" || s == "null" {
		*f = 0
		return nil
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		*f = 0
		return nil
	}
	*f = flexPort(n)
	return nil
}

func (f flexPort) Int() int { return int(f) }

type proxyConn struct {
	ID       string   `json:"id"`
	Upload   int64    `json:"upload"`
	Download int64    `json:"download"`
	Chains   []string `json:"chains"`
	Rule     string   `json:"rule"`
	Metadata struct {
		SourceIP        string   `json:"sourceIP"`
		SourcePort      flexPort `json:"sourcePort"`
		Host            string   `json:"host"`
		SniffHost       string   `json:"sniffHost"`
		DestinationIP   string   `json:"destinationIP"`
		DestinationPort flexPort `json:"destinationPort"`
		Network         string   `json:"network"`
	} `json:"metadata"`
}

func (p *ProxyPoller) get(path string) ([]byte, error) {
	p.mu.Lock()
	base, secret := p.URL, p.Secret
	p.mu.Unlock()
	req, err := http.NewRequest("GET", base+path, nil)
	if err != nil {
		return nil, err
	}
	if secret != "" {
		req.Header.Set("Authorization", "Bearer "+secret)
	}
	resp, err := proxyHTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, &httpStatusError{code: resp.StatusCode, path: req.URL.Path}
	}
	return io.ReadAll(io.LimitReader(resp.Body, 8<<20))
}

type httpStatusError struct {
	code int
	path string
}

func (e *httpStatusError) Error() string { return fmt.Sprintf("HTTP %d", e.code) }

func proxyErr(err error) string {
	if err == nil {
		return ""
	}
	if hs, ok := err.(*httpStatusError); ok {
		if hs.code == 401 {
			return "认证失败（401）：检查密钥（Clash API 的 secret）"
		}
		return fmt.Sprintf("HTTP %d：%s", hs.code, hs.path)
	}
	msg := err.Error()
	switch {
	case strings.Contains(msg, "connection refused") || strings.Contains(msg, "no such host") ||
		strings.Contains(msg, "connect:") || strings.Contains(msg, "dial"):
		return "连不上：检查地址和端口，以及对方是否允许本机访问"
	case strings.Contains(msg, "timeout") || strings.Contains(msg, "deadline"):
		return "连接超时"
	}
	if len(msg) > 160 {
		msg = msg[:160]
	}
	return msg
}

// Poll 读一次 /connections（首次顺带读 /version）
func (p *ProxyPoller) Poll() {
	if !p.Enabled() {
		return
	}
	body, err := p.get("/connections")
	if err != nil {
		p.mu.Lock()
		p.OK, p.Err, p.Last = false, proxyErr(err), time.Now().Unix()
		p.mu.Unlock()
		return
	}
	var data struct {
		Connections []proxyConn `json:"connections"`
	}
	if err := json.Unmarshal(body, &data); err != nil {
		p.mu.Lock()
		p.OK, p.Err, p.Last = false, proxyErr(err), time.Now().Unix()
		p.mu.Unlock()
		return
	}
	now := float64(time.Now().UnixNano()) / 1e9
	seen := map[string][2]int64{}
	var totalUpDown int64
	p.mu.Lock()
	prev := p.prev
	version := p.Version
	p.mu.Unlock()
	for _, c := range data.Connections {
		up, down := c.Upload, c.Download
		seen[c.ID] = [2]int64{up, down}
		pu, pd := prev[c.ID][0], prev[c.ID][1]
		du, dd := up-pu, down-pd
		if du < 0 {
			du = 0
		}
		if dd < 0 {
			dd = 0
		}
		if du != 0 || dd != 0 {
			host := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(firstNonEmpty(c.Metadata.Host, c.Metadata.SniffHost))), ".")
			node, group, rule, names := routeInfo(c)
			_, isNew := prev[c.ID]
			p.eng.AddProxyConn(c.Metadata.SourceIP, c.Metadata.SourcePort.Int(), host, c.Metadata.DestinationIP,
				c.Metadata.DestinationPort.Int(), firstNonEmpty(c.Metadata.Network, "tcp"), du, dd, now,
				RouteInfo{Node: node, Group: group, Rule: rule, Names: names}, !isNew)
			totalUpDown += du + dd
		}
	}
	if version == "" {
		if body, err := p.get("/version"); err == nil {
			var v struct {
				Version string `json:"version"`
			}
			if json.Unmarshal(body, &v) == nil {
				version = v.Version
			}
		}
	}
	p.mu.Lock()
	p.prev = seen
	p.Conns = len(seen)
	p.Bytes += totalUpDown
	p.OK, p.Err, p.Version, p.Last = true, "", version, time.Now().Unix()
	p.mu.Unlock()
}

func (p *ProxyPoller) Status() map[string]interface{} {
	p.mu.Lock()
	defer p.mu.Unlock()
	return map[string]interface{}{
		"enabled": p.URL != "", "url": userinfoRe.ReplaceAllString(p.URL, "://"), "has_secret": p.Secret != "",
		"ok": p.OK, "error": p.Err, "last": p.Last, "conns": p.Conns, "bytes": p.Bytes,
		"version": p.Version, "proxy_ip": hostIPOf(p.URL),
	}
}

func hostIPOf(rawURL string) string {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return ""
	}
	h := parsed.Hostname()
	if _, err := netip.ParseAddr(h); err != nil {
		return ""
	}
	return h
}
