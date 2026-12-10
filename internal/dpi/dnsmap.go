package dpi

import (
	"sync"
)

// IP → 域名 映射（从嗅探到的 DNS 响应建立）。DNS TTL 往往只有几十秒，
// 但连接会持续很久，所以保留时间取 max(TTL, 6h)；同一 IP 保留最近一次结果。

const (
	dnsMinKeep    = 6 * 3600
	dnsMaxKeep    = 48 * 3600
	dnsMaxEntries = 300000
	connKeep      = 6 * 3600
	pairKeep      = 12 * 3600
	connMax       = 65536
	pairMax       = 108544
)

// pickCname CNAME 链里第一个能被识别规则认出的名字；都认不出时用最后一跳
func pickCname(cnames []string, match func(string) string) string {
	if len(cnames) == 0 {
		return ""
	}
	if match != nil {
		for _, c := range cnames {
			if match(c) != "" {
				return c
			}
		}
	}
	return cnames[len(cnames)-1]
}

type dnsEntry struct {
	Name   string
	CName  string
	Expire int64
}

// DnsMap 写方是嗅探线程和集成轮询线程，读方是 API：全部加锁
type DnsMap struct {
	mu         sync.Mutex
	d          map[string]dnsEntry
	dirty      map[string]dnsEntry
	MaxEntries int
	Answers    int64
}

func NewDnsMap() *DnsMap {
	return &DnsMap{d: map[string]dnsEntry{}, dirty: map[string]dnsEntry{}, MaxEntries: dnsMaxEntries}
}

func (m *DnsMap) Add(qname string, ips []dnsIP, cnames []string, match func(string) string, now int64) {
	if qname == "" || len(qname) > 253 {
		return
	}
	cname := pickCname(cnames, match)
	m.mu.Lock()
	m.Answers++
	for _, x := range ips {
		ttl := int64(x.TTL)
		keep := ttl
		if keep < dnsMinKeep {
			keep = dnsMinKeep
		}
		if keep > dnsMaxKeep {
			keep = dnsMaxKeep
		}
		e := dnsEntry{qname, cname, now + keep}
		m.d[x.IP] = e
		m.dirty[x.IP] = e
	}
	if len(m.d) > m.MaxEntries {
		for ip := range m.d {
			delete(m.d, ip)
			if len(m.d) <= m.MaxEntries {
				break
			}
		}
	}
	m.mu.Unlock()
}

// Lookup 过期条目也照常返回（比没有强），由 Purge 定期清理
func (m *DnsMap) Lookup(ip string) (string, string, bool) {
	m.mu.Lock()
	e, ok := m.d[ip]
	m.mu.Unlock()
	return e.Name, e.CName, ok
}

// NameIndex 域名 → 最近解析到的一个 IP（访问目标排行给域名查国家用）
func (m *DnsMap) NameIndex() map[string]string {
	m.mu.Lock()
	out := make(map[string]string, len(m.d))
	for ip, e := range m.d {
		out[e.Name] = ip
	}
	m.mu.Unlock()
	return out
}

// Load 启动时从数据库恢复
func (m *DnsMap) Load(rows []dnsEntry, ips []string) {
	m.mu.Lock()
	for i, e := range rows {
		m.d[ips[i]] = e
	}
	m.mu.Unlock()
}

func (m *DnsMap) Purge(now int64) int {
	m.mu.Lock()
	n := 0
	for ip, e := range m.d {
		if e.Expire < now {
			delete(m.d, ip)
			n++
		}
	}
	m.mu.Unlock()
	return n
}

func (m *DnsMap) TakeDirty() map[string]dnsEntry {
	m.mu.Lock()
	d := m.dirty
	m.dirty = map[string]dnsEntry{}
	m.mu.Unlock()
	return d
}

func (m *DnsMap) Len() int {
	m.mu.Lock()
	n := len(m.d)
	m.mu.Unlock()
	return n
}

// ---------------------------------------------------------------- 连接级域名

type connKey struct {
	client string
	cport  int
	server string
}

type pairKey struct {
	client string
	server string
}

type connVal struct {
	name  string
	cname string
	ts    int64
}

// ConnNames 更精确的 域名 对应关系（只在内存里）：
// conn：(终端 IP, 终端端口, 远端 IP) → SNI，就是这条连接本身访问的域名，最准；
// pair：(终端 IP, 远端 IP) → 这台终端最近一次对该 IP 解析 / 握手用的域名。
type ConnNames struct {
	mu     sync.Mutex
	conn   map[connKey]connVal
	pair   map[pairKey]connVal
	Hits   int64
	Misses int64
}

func NewConnNames() *ConnNames {
	return &ConnNames{conn: map[connKey]connVal{}, pair: map[pairKey]connVal{}}
}

func (c *ConnNames) putConn(k connKey, v connVal) {
	c.conn[k] = v
	if len(c.conn) > connMax {
		for k2 := range c.conn {
			delete(c.conn, k2)
			if len(c.conn) <= connMax {
				break
			}
		}
	}
}

func (c *ConnNames) putPair(k pairKey, v connVal) {
	c.pair[k] = v
	if len(c.pair) > pairMax {
		for k2 := range c.pair {
			delete(c.pair, k2)
			if len(c.pair) <= pairMax {
				break
			}
		}
	}
}

func (c *ConnNames) AddConn(client string, cport int, server, name string, now int64) {
	c.mu.Lock()
	v := connVal{name, "", now}
	c.putConn(connKey{client, cport, server}, v)
	c.putPair(pairKey{client, server}, v)
	c.mu.Unlock()
}

func (c *ConnNames) AddConnOnly(client string, cport int, server, name string, now int64) {
	c.mu.Lock()
	c.putConn(connKey{client, cport, server}, connVal{name, "", now})
	c.mu.Unlock()
}

func (c *ConnNames) AddPair(client, server, name, cname string, now int64) {
	c.mu.Lock()
	c.putPair(pairKey{client, server}, connVal{name, cname, now})
	c.mu.Unlock()
}

// Lookup 返回 (域名, CNAME, 来源 conn|pair)
func (c *ConnNames) Lookup(client string, cport int, server string) (string, string, string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if v, ok := c.conn[connKey{client, cport, server}]; ok {
		c.Hits++
		return v.name, v.cname, "conn", true
	}
	if v, ok := c.pair[pairKey{client, server}]; ok {
		c.Hits++
		return v.name, v.cname, "pair", true
	}
	c.Misses++
	return "", "", "", false
}

func (c *ConnNames) Purge(now int64) {
	c.mu.Lock()
	for k, v := range c.conn {
		if now-v.ts > connKeep {
			delete(c.conn, k)
		}
	}
	for k, v := range c.pair {
		if now-v.ts > pairKeep {
			delete(c.pair, k)
		}
	}
	c.mu.Unlock()
}
