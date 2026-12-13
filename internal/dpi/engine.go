package dpi

import (
	"encoding/binary"
	"log"
	"net/netip"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// 流量处理核心：流记录 → 判断终端与方向 → 查域名 → 识别应用 → 内存累加 → 定时落库。

const (
	OnlineSeconds   = 300 // 最近 5 分钟有流量算在线
	SessionIdle     = 300 // 实时连接：5 分钟没有新流量就从列表里去掉
	MaxSessions     = 50000
	VisitGap        = 300  // 访问日志：同一目标间隔不超过 5 分钟的连接合成一次访问
	VisitSplit      = 3600 // 持续超过 1 小时的访问分段写入
	VisitMaxSpan    = VisitSplit + 3600
	MaxVisits       = 100000
	IPDestPerHost   = 30    // 没有域名的访问目标（只有 IP），每台终端每分钟只记流量最大的 30 个
	PendingMaxAge   = 7200  // 落库失败的数据在内存里最多保留 2 小时
	HighPort        = 65536 // 未匹配诊断里 1024 以上的非常用端口合成一档
	DiagPortDefault = HighPort
)

// ECH（加密 ClientHello）的外层公共名：真实域名看不到，这个名字不能当成终端访问的网站记下来
var echPublicNames = map[string]bool{"cloudflare-ech.com": true, "public.cloudflare-ech.com": true, "encryptedsni.com": true}

var diagPorts = map[int]bool{1080: true, 1194: true, 1701: true, 1723: true, 1935: true, 3389: true,
	3478: true, 4500: true, 5060: true, 8000: true, 8080: true, 8388: true, 8443: true, 8888: true, 9000: true}

var zeroAddrs = map[string]bool{"0.0.0.0": true, "::": true}

type bufKey struct{ Host, App string }
type domKey struct{ Host, Domain, App string }
type ipdstKey struct{ Host, IP, App string }
type unmKey struct {
	Host  string
	Proto int
	Port  int
	Kind  string
	App   string
}

type sessKey struct {
	Host   string
	Remote string
	RPort  int
	Proto  int
	HPort  int
}

type RouteInfo struct {
	Node, Group, Rule string
	Names             []string
}

type Session struct {
	HostIP   string
	App      string
	QName    string
	SrcKind  string
	Up, Down int64
	Start    float64
	Last     float64
	WinUp    int64
	WinDown  int64
	RateUp   float64
	RateDown float64
	Route    *RouteInfo
}

type vkey struct{ Host, Dest, App string }

type visit struct {
	hostIP  string
	remote  string
	rport   int
	proto   int
	start   float64
	last    float64
	conns   int64
	up      int64
	down    int64
	source  string
	id      int64
	written bool
	dirty   bool
}

func (v *visit) row(k vkey) VisitRow {
	return VisitRow{ID: v.id, Host: k.Host, HostIP: v.hostIP, Dest: k.Dest, Remote: v.remote, Port: v.rport,
		Proto: v.proto, TSStart: int64(v.start), TSEnd: int64(v.last), Conns: v.conns, Up: v.up, Down: v.down,
		Source: v.source, App: k.App}
}

type VisitRow struct {
	ID      int64
	Host    string
	HostIP  string
	Dest    string
	Remote  string
	Port    int
	Proto   int
	TSStart int64
	TSEnd   int64
	Conns   int64
	Up      int64
	Down    int64
	Source  string
	App     string
}

type closedVisit struct {
	k vkey
	v *visit
}

type proxyKey struct{ Group, Node string }

type proxyStat struct {
	Up, Down int64
	Conns    int64
	Apps     map[string]int64
	Hosts    map[string]int64
	Last     int64
}

// Payload 一次（或合并后的多次）分钟窗口的落库数据
type Payload struct {
	TS       [3]int64
	Buf      map[bufKey][3]int64
	Dom      map[domKey]int64
	DomIP    map[string]string
	Seen     map[string]seenRow
	IPDest   map[ipdstKey]int64
	Unm      map[unmKey][3]int64
	Visits   []VisitRow
	VisitUpd []VisitRow
	DNS      map[string]dnsEntry
	FailTS   int64
}

// Engine 采集与统计引擎（只有一个站点）
type Engine struct {
	svc *Service

	Decoder *FlowDecoder
	DNS     *DnsMap
	Names   *ConnNames
	Sni     *SniExtractor

	mu      sync.Mutex
	flushMu sync.Mutex

	lanNets    []netip.Prefix
	fakeipNets []netip.Prefix
	allowed    []netip.Prefix
	lanCache   map[string]bool
	wanExclude map[string]bool

	ip2mac   map[string]string
	mac2name map[string]string

	buf    map[bufKey][3]int64
	dom    map[domKey]int64
	domIP  map[string]string
	seen   map[string]seenRow
	ipdest map[ipdstKey]int64
	unm    map[unmKey][3]int64

	sessions  map[sessKey]*Session
	sessOrder []sessKey
	visits    map[vkey]*visit
	visitOrd  []vkey
	closed    []closedVisit

	lastFlush float64
	hostRate  map[string][2]float64
	hostConns map[string]int64
	appRate   map[string][2]float64
	totalRate [2]float64

	pending []*Payload

	proxyRoutes map[proxyKey]*proxyStat
	proxyDay    int64
	proxyIPs    map[string]bool
	proxyActive bool

	vidLast int64
	vidMu   sync.Mutex

	dnsServers map[string][2]int64
}

func NewEngine(svc *Service) *Engine {
	e := &Engine{
		svc: svc, Decoder: NewFlowDecoder(), DNS: NewDnsMap(), Names: NewConnNames(), Sni: NewSniExtractor(),
		lanCache: map[string]bool{}, ip2mac: map[string]string{}, mac2name: map[string]string{},
		buf: map[bufKey][3]int64{}, dom: map[domKey]int64{}, domIP: map[string]string{},
		seen: map[string]seenRow{}, ipdest: map[ipdstKey]int64{}, unm: map[unmKey][3]int64{},
		sessions: map[sessKey]*Session{}, visits: map[vkey]*visit{}, lastFlush: float64(time.Now().UnixNano()) / 1e9,
		hostRate: map[string][2]float64{}, hostConns: map[string]int64{}, appRate: map[string][2]float64{},
		proxyRoutes: map[proxyKey]*proxyStat{}, proxyIPs: map[string]bool{}, dnsServers: map[string][2]int64{},
		wanExclude: map[string]bool{},
	}
	return e
}

func (e *Engine) nextVid() int64 {
	e.vidMu.Lock()
	defer e.vidMu.Unlock()
	ms := time.Now().UnixMilli() << 10
	if ms > e.vidLast {
		e.vidLast = ms
	}
	e.vidLast++
	return e.vidLast
}

// ---------------------------------------------------------------- 配置

func parseCIDRs(text string) []netip.Prefix {
	var out []netip.Prefix
	for _, part := range strings.FieldsFunc(text, func(r rune) bool { return r == ',' || r == '\n' || r == ' ' }) {
		if part == "" {
			continue
		}
		if p, err := netip.ParsePrefix(strings.TrimSpace(part)); err == nil {
			out = append(out, p.Masked())
		}
	}
	return out
}

func (e *Engine) SetLAN(text string, fakeip string, allowed string) {
	e.mu.Lock()
	e.lanNets = parseCIDRs(text)
	e.fakeipNets = parseCIDRs(fakeip)
	e.allowed = parseCIDRs(allowed)
	e.lanCache = map[string]bool{}
	e.mu.Unlock()
}

func (e *Engine) SetProxy(ips []string, active bool) {
	e.mu.Lock()
	e.proxyIPs = map[string]bool{}
	for _, ip := range ips {
		if ip = strings.TrimSpace(ip); ip != "" {
			e.proxyIPs[ip] = true
		}
	}
	e.proxyActive = active
	e.mu.Unlock()
}

func (e *Engine) isLAN(ip string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.isLANLocked(ip)
}

// SetWANExclude 更新 WAN 口地址排除表（由 RouterOS 同步检测）。
// 新加入的地址会立即清掉引擎与数据库里已把它当终端累积的数据。
func (e *Engine) SetWANExclude(ips []string) {
	next := make(map[string]bool, len(ips))
	for _, ip := range ips {
		if ip = strings.TrimSpace(ip); ip != "" {
			next[ip] = true
		}
	}
	e.mu.Lock()
	if e.wanExclude == nil {
		e.wanExclude = map[string]bool{}
	}
	var added []string
	for ip := range next {
		if !e.wanExclude[ip] {
			added = append(added, ip)
		}
	}
	e.wanExclude = next
	for _, ip := range added {
		e.dropHostLocked("IP:" + ip)
	}
	e.mu.Unlock()
	for _, ip := range added {
		e.purgeHostDB("IP:" + ip)
		log.Printf("[dpi] WAN 地址 %s 已从终端统计中排除", ip)
	}
}

// dropHostLocked 清掉某终端在内存里的全部计数与连接（调用方持 e.mu）
func (e *Engine) dropHostLocked(key string) {
	for k := range e.buf {
		if k.Host == key {
			delete(e.buf, k)
		}
	}
	for k := range e.dom {
		if k.Host == key {
			delete(e.dom, k)
		}
	}
	for k := range e.ipdest {
		if k.Host == key {
			delete(e.ipdest, k)
		}
	}
	for k := range e.unm {
		if k.Host == key {
			delete(e.unm, k)
		}
	}
	for k := range e.sessions {
		if k.Host == key {
			delete(e.sessions, k)
		}
	}
	for k := range e.visits {
		if k.Host == key {
			delete(e.visits, k)
		}
	}
	delete(e.seen, key)
	delete(e.hostRate, key)
	delete(e.hostConns, key)
	if len(e.closed) > 0 {
		out := e.closed[:0]
		for _, cv := range e.closed {
			if cv.k.Host != key {
				out = append(out, cv)
			}
		}
		e.closed = out
	}
	for _, p := range e.pending {
		for k := range p.Buf {
			if k.Host == key {
				delete(p.Buf, k)
			}
		}
		for k := range p.Dom {
			if k.Host == key {
				delete(p.Dom, k)
			}
		}
		for k := range p.IPDest {
			if k.Host == key {
				delete(p.IPDest, k)
			}
		}
		for k := range p.Unm {
			if k.Host == key {
				delete(p.Unm, k)
			}
		}
		delete(p.Seen, key)
		p.Visits = dropVisitRows(p.Visits, key)
		p.VisitUpd = dropVisitRows(p.VisitUpd, key)
	}
}

func dropVisitRows(rows []VisitRow, key string) []VisitRow {
	if len(rows) == 0 {
		return rows
	}
	out := rows[:0]
	for _, r := range rows {
		if r.Host != key {
			out = append(out, r)
		}
	}
	return out
}

// purgeHostDB 删除某终端在数据库里的历史记录
func (e *Engine) purgeHostDB(key string) {
	db := e.svc.DB.DB()
	for _, table := range []string{"traffic_hour", "traffic_day", "host_domain_day", "unmatched_day", "access_log"} {
		if _, err := db.Exec("DELETE FROM "+table+" WHERE host=?", key); err != nil {
			log.Printf("[dpi] 清理 %s 的 %s 失败：%v", key, table, err)
		}
	}
	if _, err := db.Exec("DELETE FROM hosts WHERE key=?", key); err != nil {
		log.Printf("[dpi] 清理 %s 的主机记录失败：%v", key, err)
	}
}

// isLANLocked 供已持锁的调用方（addFlow/OnIPFIX）使用，避免自锁。
func (e *Engine) isLANLocked(ip string) bool {
	if ip == "" || zeroAddrs[ip] {
		return false
	}
	// WAN 口自身的地址即使落在私网段（光猫下发 / 运营商 CGNAT）也不算终端
	if e.wanExclude[ip] {
		return false
	}
	if e.lanCache[ip] {
		return true
	}
	a, err := netip.ParseAddr(ip)
	if err != nil {
		return false
	}
	hit := a.Is6() && a.IsLinkLocalUnicast()
	if !hit {
		for _, n := range e.lanNets {
			if n.Contains(a) {
				hit = true
				break
			}
		}
	}
	if hit {
		if len(e.lanCache) > 200000 {
			e.lanCache = map[string]bool{}
		}
		e.lanCache[ip] = true
	}
	return hit
}

func (e *Engine) isFakeIP(ip string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.isFakeIPLocked(ip)
}

func (e *Engine) isFakeIPLocked(ip string) bool {
	a, err := netip.ParseAddr(ip)
	if err != nil {
		return false
	}
	for _, n := range e.fakeipNets {
		if n.Contains(a) {
			return true
		}
	}
	return false
}

func (e *Engine) sourceAllowed(addr string) bool {
	e.mu.Lock()
	allowed := e.allowed
	e.mu.Unlock()
	if len(allowed) == 0 {
		return true
	}
	a, err := netip.ParseAddr(addr)
	if err != nil {
		return false
	}
	for _, n := range allowed {
		if n.Contains(a) {
			return true
		}
	}
	return false
}

// ---------------------------------------------------------------- 输入

func (e *Engine) OnIPFIX(data []byte, exporter string) {
	if !e.sourceAllowed(exporter) {
		return
	}
	recs := e.Decoder.Decode(data, exporter)
	now := float64(time.Now().UnixNano()) / 1e9
	e.mu.Lock()
	for _, r := range recs {
		e.addFlow(r, now)
	}
	e.mu.Unlock()
}

// OnTZSP TZSP 镜像包：DNS 应答（udp 源端口 53）或连接首包（TLS / QUIC 握手，取 SNI）。
func (e *Engine) OnTZSP(data []byte, addr string) {
	if addr != "" && !e.sourceAllowed(addr) {
		return
	}
	frame := TZSPPayload(data)
	if frame == nil {
		return
	}
	src, dst, proto, l4, ok := ethernetIP(frame)
	if !ok {
		return
	}
	if proto == 17 && len(l4) >= 8 && binary.BigEndian.Uint16(l4) == 53 {
		e.onDNS(src, dst, l4[8:])
		return
	}
	hit := e.Sni.Feed(src, dst, proto, l4, time.Now())
	if hit == nil {
		return
	}
	now := float64(time.Now().UnixNano()) / 1e9
	if echPublicNames[hit.Name] {
		// ECH 的外层公共名：只记这一条连接，不能覆盖这台终端的 DNS 记录和全网 IP 表
		e.mu.Lock()
		e.Names.AddConnOnly(hit.Client, hit.ClientPort, hit.Server, hit.Name, int64(now))
		e.mu.Unlock()
		return
	}
	e.mu.Lock()
	e.Names.AddConn(hit.Client, hit.ClientPort, hit.Server, hit.Name, int64(now))
	e.mu.Unlock()
	e.DNS.Add(hit.Name, []dnsIP{{hit.Server, 0}}, nil, e.svc.Classifier().MatchDomain, int64(now))
}

func (e *Engine) onDNS(server, client string, payload []byte) {
	qname, ips, cnames, ok := ParseDNSResponse(payload)
	if !ok {
		return
	}
	now := int64(time.Now().UnixNano() / 1e9)
	e.addDNSAnswer(client, qname, ips, cnames, "sniff")
	e.mu.Lock()
	srv := e.dnsServers[server]
	if srv[0] == 0 && len(e.dnsServers) >= 64 {
		var oldest string
		oldestTs := int64(1 << 62)
		for k, v := range e.dnsServers {
			if v[1] < oldestTs {
				oldest, oldestTs = k, v[1]
			}
		}
		delete(e.dnsServers, oldest)
		srv = [2]int64{}
	}
	srv[0]++
	srv[1] = now
	e.dnsServers[server] = srv
	e.mu.Unlock()
}

func (e *Engine) addDNSAnswer(client, qname string, ips []dnsIP, cnames []string, source string) {
	if qname == "" || len(qname) > 253 {
		return
	}
	now := int64(time.Now().UnixNano() / 1e9)
	cl := e.svc.Classifier()
	e.DNS.Add(qname, ips, cnames, cl.MatchDomain, now)
	if e.isLAN(client) {
		cname := pickCname(cnames, cl.MatchDomain)
		e.mu.Lock()
		for _, ip := range ips {
			e.Names.AddPair(client, ip.IP, qname, cname, now)
		}
		e.mu.Unlock()
	}
}

func (e *Engine) AddDNSAnswer(client, qname string, ips []dnsIP, cnames []string) {
	e.addDNSAnswer(client, qname, ips, cnames, "sniff")
}

// ---------------------------------------------------------------- 流记录

func (e *Engine) addFlow(r FlowRecord, now float64) (string, string, string) {
	src, dst := r.Src, r.Dst
	nbytes := r.Bytes
	if src == "" || dst == "" || nbytes <= 0 {
		return "", "", ""
	}
	if a, err := netip.ParseAddr(dst); err == nil && a.IsMulticast() {
		return "", "", ""
	}
	if a, err := netip.ParseAddr(src); err == nil && a.IsMulticast() {
		return "", "", ""
	}
	if src == "255.255.255.255" || dst == "255.255.255.255" {
		return "", "", ""
	}
	srcLAN, dstLAN := e.isLANLocked(src), e.isLANLocked(dst)
	var direction, hostIP, remote string
	var rport, hport int
	var mac string
	switch {
	case srcLAN && !dstLAN:
		direction, hostIP, remote, rport, hport = "up", src, dst, r.DstPort, r.SrcPort
		mac = r.SrcMAC
	case dstLAN && !srcLAN:
		direction, hostIP, remote, rport, hport = "down", dst, src, r.SrcPort, r.DstPort
	case !srcLAN && !dstLAN && e.isLANLocked(r.PostDst):
		direction, hostIP, remote, rport, hport = "down", r.PostDst, src, r.SrcPort, r.PostDstPort
	default:
		return "", "", ""
	}

	// 旁路代理：接了 Clash API 时，代理自己的出口隧道和终端发往 FakeIP 的流量都由 API 数据代替
	if len(e.proxyIPs) > 0 && (e.proxyIPs[hostIP] || e.isFakeIPLocked(remote)) {
		if e.proxyActive {
			return "", "", ""
		}
		if e.proxyIPs[hostIP] {
			return e.count(hostIP, mac, remote, rport, hport, r.Proto, "proxy_tunnel", "", "none", direction, nbytes, now)
		}
	}

	// 域名来源由准到粗：这条连接的 SNI → 这台终端对该 IP 的 DNS/SNI → 全网 IP→域名 表
	var qname, cname, srcKind string
	if n, cn, kind, ok := e.Names.Lookup(hostIP, hport, remote); ok {
		qname, cname, srcKind = n, cn, kind
	} else if n, cn, ok := e.DNS.Lookup(remote); ok {
		qname, cname, srcKind = n, cn, "ip"
	} else {
		srcKind = "none"
	}
	app := e.svc.Classifier().Classify(remote, r.Proto, rport, qname, cname)
	return e.count(hostIP, mac, remote, rport, hport, r.Proto, app, qname, srcKind, direction, nbytes, now)
}

func (e *Engine) count(hostIP, mac, remote string, rport, hport, proto int, app, qname, srcKind, direction string, nbytes int64, now float64) (string, string, string) {
	key, mac := e.hostKey(hostIP, mac)
	b := e.buf[bufKey{key, app}]
	if direction == "up" {
		b[0] += nbytes
	} else {
		b[1] += nbytes
	}
	b[2]++
	e.buf[bufKey{key, app}] = b
	if qname != "" {
		e.dom[domKey{key, qname, app}] += nbytes
		if len(e.domIP) < 50000 {
			e.domIP[qname] = remote
		}
	} else {
		e.ipdest[ipdstKey{key, remote, app}] += nbytes
	}
	if srcKind == "none" && app != "proxy_tunnel" {
		cl := e.svc.Classifier()
		kind, cc := cl.AsnKind(remote)
		asnLabel := "nodb"
		if cc != "" {
			if cc != "CN" {
				asnLabel = "foreign"
			} else if kind != "" {
				asnLabel = kind
			} else {
				asnLabel = "other"
			}
		}
		k := unmKey{key, proto, portBucket(proto, rport), asnLabel, app}
		u := e.unm[k]
		if direction == "up" {
			u[0] += nbytes
		} else {
			u[1] += nbytes
		}
		u[2]++
		e.unm[k] = u
	}
	e.trackSession(key, hostIP, hport, remote, rport, proto, app, qname, srcKind, direction, nbytes, now)
	e.seen[key] = seenRow{IP: hostIP, MAC: mac, TS: int64(now)}
	return key, app, direction
}

func portBucket(proto, port int) int {
	if proto != 6 && proto != 17 {
		return 0
	}
	if port < 1024 || diagPorts[port] {
		return port
	}
	return HighPort
}

// TeachHostAddrs 把同一台设备的 MAC 与其全部内网地址（IPv4 + ULA/GUA IPv6）关联起来。
// IPFIX/TZSP 不一定带源 MAC（尤其 IPv6 流量），有了这张映射，hostKey 就能把
// fdac::/2408:: 等地址归一到该 MAC，避免同一设备被拆成多台、流量重复计数。
func (e *Engine) TeachHostAddrs(mac string, addrs []string) {
	if mac == "" || isFakeMAC(mac) {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, a := range addrs {
		if len(e.ip2mac) >= 200000 {
			break
		}
		ip := strings.TrimSpace(a)
		if ip == "" || isIP(ip) == false {
			continue
		}
		// link-local 地址每台设备都有且会变化，不作为设备锚点，避免误归属。
		if x, err := netip.ParseAddr(strings.Split(ip, "%")[0]); err == nil && x.IsLinkLocalUnicast() {
			continue
		}
		e.ip2mac[ip] = mac
	}
}

// isFakeMAC 识别邻居发现里常见的伪 MAC（全 0 / 全 F / 组播位），这类不能当设备身份。
func isFakeMAC(mac string) bool {
	h := strings.ToUpper(strings.ReplaceAll(strings.ReplaceAll(mac, ":", ""), "-", ""))
	if h == "" || h == "000000000000" || h == "FFFFFFFFFFFF" {
		return true
	}
	// 第一个字节最低位为 1 表示组播 MAC，不是单播设备
	b, err := strconv.ParseUint(h[:2], 16, 8)
	return err == nil && b&1 == 1
}

func (e *Engine) hostKey(ip, mac string) (string, string) {
	if isFakeMAC(mac) {
		mac = ""
	}
	m := e.ip2mac[ip]
	if mac != "" && m != mac {
		if m == "" && len(e.ip2mac) >= 200000 {
			for k := range e.ip2mac {
				delete(e.ip2mac, k)
				break
			}
		}
		e.ip2mac[ip] = mac
		m = mac
	}
	if m != "" {
		return m, m
	}
	return "IP:" + ip, ""
}

func (e *Engine) trackSession(key, hostIP string, hport int, remote string, rport, proto int, app, qname, srcKind, direction string, nbytes int64, now float64) {
	sk := sessKey{key, remote, rport, proto, hport}
	s := e.sessions[sk]
	newConn := s == nil
	if s == nil {
		if len(e.sessions) >= MaxSessions {
			e.evictOldestSession()
		}
		s = &Session{HostIP: hostIP, App: app, QName: qname, SrcKind: srcKind, Start: now, Last: now}
		e.sessions[sk] = s
		e.sessOrder = append(e.sessOrder, sk)
	} else if qname != "" && s.QName == "" {
		s.QName, s.SrcKind, s.App = qname, srcKind, app // 后到的 SNI / DNS 让这条连接认得更准
	}
	if direction == "up" {
		s.Up += nbytes
		s.WinUp += nbytes
	} else {
		s.Down += nbytes
		s.WinDown += nbytes
	}
	s.Last = now

	vk := vkey{key, s.QName, s.App}
	if s.QName == "" {
		vk.Dest = remote
	}
	v := e.visits[vk]
	if v == nil {
		if len(e.visits) >= MaxVisits {
			e.closeOldestVisit()
		}
		v = &visit{hostIP: hostIP, remote: remote, rport: rport, proto: proto, start: now, last: now,
			source: srcKind, id: e.nextVid(), dirty: true}
		e.visits[vk] = v
		e.visitOrd = append(e.visitOrd, vk)
	}
	v.remote, v.last, v.dirty = remote, now, true
	if newConn {
		v.conns++
	}
	if direction == "up" {
		v.up += nbytes
	} else {
		v.down += nbytes
	}
}

func (e *Engine) evictOldestSession() {
	for len(e.sessOrder) > 0 {
		k := e.sessOrder[0]
		e.sessOrder = e.sessOrder[1:]
		if _, ok := e.sessions[k]; ok {
			delete(e.sessions, k)
			return
		}
	}
}

func (e *Engine) closeOldestVisit() {
	for len(e.visitOrd) > 0 {
		k := e.visitOrd[0]
		e.visitOrd = e.visitOrd[1:]
		if v, ok := e.visits[k]; ok {
			e.closed = append(e.closed, closedVisit{k, v})
			delete(e.visits, k)
			return
		}
	}
}

// ---------------------------------------------------------------- 访问日志

type visitOut struct {
	row     VisitRow
	written bool
	dirty   bool
}

// takeVisits 调用方持有 e.mu。返回 (要插入的行, 要更新的行)
func (e *Engine) takeVisits(now float64, final bool) ([]VisitRow, []VisitRow) {
	var outs []visitOut
	for _, c := range e.closed {
		outs = append(outs, visitOut{c.v.row(c.k), c.v.written, c.v.dirty})
	}
	e.closed = nil
	for _, k := range e.visitOrd {
		v, ok := e.visits[k]
		if !ok {
			continue
		}
		switch {
		case final || now-v.last > VisitGap:
			outs = append(outs, visitOut{v.row(k), v.written, v.dirty})
			delete(e.visits, k)
		case v.last-v.start > VisitSplit:
			outs = append(outs, visitOut{v.row(k), v.written, v.dirty})
			v.start, v.conns, v.up, v.down = v.last, 0, 0, 0
			v.id = e.nextVid()
			v.written, v.dirty = false, false
		case v.dirty && (v.up != 0 || v.down != 0):
			outs = append(outs, visitOut{v.row(k), v.written, v.dirty})
			v.written, v.dirty = true, false
		}
	}
	if len(e.visitOrd) > len(e.visits)*3+1024 {
		ord := make([]vkey, 0, len(e.visits))
		for _, k := range e.visitOrd {
			if _, ok := e.visits[k]; ok {
				ord = append(ord, k)
			}
		}
		e.visitOrd = ord
	}
	var ins, upd []VisitRow
	for _, o := range outs {
		if !o.dirty || (o.row.Up == 0 && o.row.Down == 0) {
			continue
		}
		if o.written {
			upd = append(upd, o.row)
		} else {
			ins = append(ins, o.row)
		}
	}
	return ins, upd
}

func (e *Engine) SessionList() []map[string]interface{} {
	now := float64(time.Now().UnixNano()) / 1e9
	e.mu.Lock()
	items := make([]struct {
		k sessKey
		s *Session
	}, 0, len(e.sessions))
	for k, s := range e.sessions {
		items = append(items, struct {
			k sessKey
			s *Session
		}{k, s})
	}
	e.mu.Unlock()
	out := make([]map[string]interface{}, 0, len(items))
	for _, it := range items {
		k, s := it.k, it.s
		if now-s.Last > SessionIdle {
			continue
		}
		var route interface{}
		if s.Route != nil {
			route = map[string]string{"node": s.Route.Node, "group": s.Route.Group, "rule": s.Route.Rule}
		}
		var hport interface{}
		if k.HPort >= 0 {
			hport = k.HPort
		}
		out = append(out, map[string]interface{}{
			"host": k.Host, "host_ip": s.HostIP, "host_port": hport, "remote": k.Remote, "port": k.RPort,
			"proto": k.Proto, "app": s.App, "domain": nullIfEmpty(s.QName), "source": s.SrcKind,
			"up": s.Up, "down": s.Down, "start": int64(s.Start), "last": int64(s.Last),
			"rate_up": s.RateUp, "rate_down": s.RateDown, "route": route,
		})
	}
	return out
}

func nullIfEmpty(s string) interface{} {
	if s == "" {
		return nil
	}
	return s
}

// ---------------------------------------------------------------- 代理分流

func (e *Engine) AddProxyConn(src string, sport int, host, dst string, dport int, network string, up, down int64, now float64, route RouteInfo, isNew bool) {
	hostIP := src
	if !e.isLAN(src) {
		hostIP = ""
		var ips []string
		for ip := range e.proxyIPs {
			ips = append(ips, ip)
		}
		sort.Strings(ips)
		if len(ips) > 0 {
			hostIP = ips[0]
		} else {
			hostIP = src
		}
	}
	if hostIP == "" {
		return
	}
	proto := 6
	if network == "udp" {
		proto = 17
	}
	var qname string
	if host != "" && !isIP(host) {
		qname = host
	}
	remote := ""
	if dst != "" && isIP(dst) {
		remote = dst
	} else if host != "" && isIP(host) {
		remote = host
	}
	cl := e.svc.Classifier()
	e.mu.Lock()
	app := cl.Classify(dst, proto, dport, qname, "")
	if cl.IsGeneric(app) {
		for _, n := range route.Names {
			if a := cl.AppByLabel(n); a != "" {
				app = a
				break
			}
		}
	}
	e.proxyStat(hostIP, route.Node, route.Group, app, up, down, isNew, int64(now))
	key, mac := e.hostKey(hostIP, "")
	b := e.buf[bufKey{key, app}]
	b[0] += up
	b[1] += down
	b[2]++
	e.buf[bufKey{key, app}] = b
	if qname != "" {
		e.dom[domKey{key, qname, app}] += up + down
		/* mihomo 代理连接的 DNS 由 mihomo 自己解析（可能是 fake-ip / sniff），
		   RouterOS 的 TZSP 抓不到应答，导致访问目标排行里这些域名没有 IP、没有国家。
		   这里用 /connections 上报的 host → destinationIP 补一条域名→公网 IP：
		   落库进 domain_geo，并让访问目标按域名查 IP / 国家时命中。 */
		if isGlobalIP(remote) && len(e.domIP) < 50000 {
			e.domIP[qname] = remote
		}
	} else if dst != "" {
		e.ipdest[ipdstKey{key, dst, app}] += up + down
	}
	if up != 0 {
		e.trackSession(key, hostIP, sport, remote, dport, proto, app, qname, "proxy", "up", up, now)
	}
	if down != 0 {
		e.trackSession(key, hostIP, sport, remote, dport, proto, app, qname, "proxy", "down", down, now)
	}
	if s := e.sessions[sessKey{key, remote, dport, proto, sport}]; s != nil {
		s.Route = &route
	}
	e.seen[key] = seenRow{IP: hostIP, MAC: mac, TS: int64(now)}
	e.mu.Unlock()
}

func (e *Engine) proxyStat(host, node, group, app string, up, down int64, isNew bool, now int64) {
	day := e.svc.TU.DayBucket(now)
	if e.proxyDay != day {
		e.proxyDay, e.proxyRoutes = day, map[proxyKey]*proxyStat{}
	}
	if group == "" {
		group = "-"
	}
	if node == "" {
		node = "-"
	}
	r := e.proxyRoutes[proxyKey{group, node}]
	if r == nil {
		r = &proxyStat{Apps: map[string]int64{}, Hosts: map[string]int64{}}
		e.proxyRoutes[proxyKey{group, node}] = r
	}
	if r.Hosts == nil {
		r.Hosts = map[string]int64{}
	}
	r.Up += up
	r.Down += down
	if isNew {
		r.Conns++
	}
	r.Apps[app] += up + down
	if host != "" {
		r.Hosts[host] += up + down
	}
	r.Last = now
}

// ProxyRouteList 调用方不能持有 e.mu
func (e *Engine) ProxyRouteList() []map[string]interface{} {
	type item struct {
		group, node string
		up, down    int64
		conns       int64
		apps        map[string]int64
		last        int64
	}
	var items []item
	e.mu.Lock()
	for k, r := range e.proxyRoutes {
		apps := make(map[string]int64, len(r.Apps))
		for a, b := range r.Apps {
			apps[a] = b
		}
		items = append(items, item{k.Group, k.Node, r.Up, r.Down, r.Conns, apps, r.Last})
	}
	e.mu.Unlock()
	out := make([]map[string]interface{}, 0, len(items))
	for _, it := range items {
		type ab struct {
			id string
			b  int64
		}
		sorted := make([]ab, 0, len(it.apps))
		for a, b := range it.apps {
			sorted = append(sorted, ab{a, b})
		}
		sort.Slice(sorted, func(i, j int) bool { return sorted[i].b > sorted[j].b })
		top := sorted
		if len(top) > 6 {
			top = top[:6]
		}
		apps := make([]map[string]interface{}, 0, len(top))
		for _, x := range top {
			apps = append(apps, map[string]interface{}{"id": x.id, "bytes": x.b})
		}
		out = append(out, map[string]interface{}{
			"group": it.group, "node": it.node, "up": it.up, "down": it.down, "total": it.up + it.down,
			"conns": it.conns, "last": it.last, "apps": apps, "apps_count": len(it.apps),
		})
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i]["total"].(int64) > out[j]["total"].(int64)
	})
	return out
}

// ProxySummary 汇总当前 mihomo 采集到的流量，供应用排行把代理流量作为 mihomo 一项展示。
// 代理流量原本被排除在 IPFIX 统计外，避免与 Clash API 数据重复计数。
func (e *Engine) ProxySummary() (up, down, conns, hosts int64) {
	e.mu.Lock()
	defer e.mu.Unlock()
	hostSet := map[string]bool{}
	for _, r := range e.proxyRoutes {
		up += r.Up
		down += r.Down
		conns += r.Conns
		for h := range r.Hosts {
			hostSet[h] = true
		}
	}
	hosts = int64(len(hostSet))
	return
}

// ProxyHostList 按终端汇总 mihomo 代理流量，用于 mihomo 应用详情的“主要终端”。
func (e *Engine) ProxyHostList() []map[string]interface{} {
	agg := map[string]int64{}
	e.mu.Lock()
	for _, r := range e.proxyRoutes {
		for h, b := range r.Hosts {
			if h != "" {
				agg[h] += b
			}
		}
	}
	e.mu.Unlock()
	if len(agg) == 0 {
		return []map[string]interface{}{}
	}
	keys := make([]string, 0, len(agg))
	dpiKeys := make([]string, 0, len(agg))
	for h := range agg {
		keys = append(keys, h)
		dpiKeys = append(dpiKeys, "IP:"+h)
	}
	meta := e.HostMeta(dpiKeys)
	strVal := func(v interface{}) string { s, _ := v.(string); return s }
	out := make([]map[string]interface{}, 0, len(keys))
	for i, h := range keys {
		row := map[string]interface{}{"key": h, "ip": h, "name": h, "total": agg[h]}
		if m := meta[dpiKeys[i]]; m != nil {
			row["key"] = m["key"]
			row["ip"] = firstNonEmpty(strVal(m["ip"]), h)
			row["name"] = firstNonEmpty(strVal(m["name"]), h)
		}
		out = append(out, row)
	}
	sort.Slice(out, func(i, j int) bool { return out[i]["total"].(int64) > out[j]["total"].(int64) })
	return out
}

// ---------------------------------------------------------------- 落库

func (e *Engine) Flush(final bool) {
	e.flushMu.Lock()
	defer e.flushMu.Unlock()
	now := float64(time.Now().UnixNano()) / 1e9

	e.mu.Lock()
	visits, visitUpd := e.takeVisits(now, final)
	buf := e.buf
	e.buf = map[bufKey][3]int64{}
	dom := e.dom
	e.dom = map[domKey]int64{}
	domIP := e.domIP
	e.domIP = map[string]string{}
	seen := e.seen
	e.seen = map[string]seenRow{}
	ipdest := e.ipdest
	e.ipdest = map[ipdstKey]int64{}
	unm := e.unm
	e.unm = map[unmKey][3]int64{}
	win := now - e.lastFlush
	if win < 1 {
		win = 1
	}
	for sk, s := range e.sessions {
		if now-s.Last > SessionIdle {
			delete(e.sessions, sk)
		}
	}
	for _, s := range e.sessions {
		s.RateUp, s.RateDown = float64(s.WinUp)/win, float64(s.WinDown)/win
		s.WinUp, s.WinDown = 0, 0
	}
	e.mu.Unlock()

	elapsed := now - e.lastFlush
	if elapsed < 1 {
		elapsed = 1
	}
	e.lastFlush = now

	hr := map[string][2]float64{}
	ar := map[string][2]float64{}
	hc := map[string]int64{}
	for k, v := range buf {
		h := hr[k.Host]
		h[0] += float64(v[0])
		h[1] += float64(v[1])
		hr[k.Host] = h
		hc[k.Host] += v[2]
		a := ar[k.App]
		a[0] += float64(v[0])
		a[1] += float64(v[1])
		ar[k.App] = a
	}
	hostRate := make(map[string][2]float64, len(hr))
	var totUp, totDown float64
	for h, v := range hr {
		hostRate[h] = [2]float64{v[0] / elapsed, v[1] / elapsed}
		totUp += v[0]
		totDown += v[1]
	}
	appRate := make(map[string][2]float64, len(ar))
	for a, v := range ar {
		appRate[a] = [2]float64{v[0] / elapsed, v[1] / elapsed}
	}
	e.mu.Lock()
	e.hostRate, e.hostConns, e.appRate = hostRate, hc, appRate
	e.totalRate = [2]float64{totUp / elapsed, totDown / elapsed}
	e.mu.Unlock()

	// 第 0 秒执行的 flush 装的是上一分钟的数据：按 now - 1 分桶
	ref := int64(now) - 1
	p := &Payload{
		TS:  [3]int64{e.svc.TU.MinuteBucket(ref), e.svc.TU.HourBucket(ref), e.svc.TU.DayBucket(ref)},
		Buf: buf, Dom: dom, DomIP: domIP, Seen: seen, IPDest: ipdest, Unm: unm,
		Visits: visits, VisitUpd: visitUpd, DNS: e.DNS.TakeDirty(),
	}

	// 空窗口不排队：没有流量/DNS/访问变化时，写空事务并递增数据版本只会让统计响应
	// 缓存全部失效，空闲期白白重算。遗留待写队列非空时仍照常合并写入。
	queue := make([]*Payload, 0, len(e.pending)+1)
	all := append([]*Payload{}, e.pending...)
	if !payloadEmpty(p) {
		all = append(all, p)
	}
	// 上次落库失败遗留的数据按各自的时间桶排队、依次写入；数据库故障超过 2 小时的部分放弃
	for _, old := range all {
		if old.FailTS > 0 && now-float64(old.FailTS) > PendingMaxAge {
			log.Printf("[dpi] 数据库长时间写不进去，放弃遗留的 %d 条访问、%d 组流量", len(old.Visits), len(old.Buf))
			continue
		}
		if n := len(queue); n > 0 && queue[n-1].TS == old.TS {
			failTS := queue[n-1].FailTS
			merged := mergePayload(queue[n-1], old)
			merged.FailTS = failTS
			queue[n-1] = merged
		} else {
			queue = append(queue, old)
		}
	}
	e.pending = nil
	for i, payload := range queue {
		if err := e.svc.DB.WritePayload(payload); err != nil {
			log.Printf("[dpi] 落库失败（%v），数据保留在内存，下次一起写入", err)
			for _, q := range queue[i:] {
				if q.FailTS == 0 {
					q.FailTS = int64(now)
				}
			}
			e.pending = queue[i:]
			return
		}
	}
	// 落库成功后递增数据版本：让统计响应快照失效。改为节流版——生产端每 ~5s 落库，
	// 若每次都递增，30s TTL 快照几乎命中不了，首次打开洞察页必撞冷查询。
	// 统计聚合对 10s 级新鲜度不敏感，管理类写操作仍走 InvalidateRespCache 立即失效。
	if len(queue) > 0 {
		BumpDataVersionThrottled()
	}
}

// payloadEmpty 判断一次 flush 是否没有任何可落库的数据。
func payloadEmpty(p *Payload) bool {
	return len(p.Buf) == 0 && len(p.Dom) == 0 && len(p.DomIP) == 0 && len(p.Seen) == 0 &&
		len(p.IPDest) == 0 && len(p.Unm) == 0 && len(p.DNS) == 0 && len(p.Visits) == 0 &&
		len(p.VisitUpd) == 0
}

// mergePayload 把两次分钟窗口的落库数据合并成一份（a 较早）：数值累加、seen/DNS 取较新的，访问行拼接
func mergePayload(a, b *Payload) *Payload {
	out := &Payload{TS: b.TS, DomIP: map[string]string{}, Buf: map[bufKey][3]int64{}, Dom: map[domKey]int64{},
		IPDest: map[ipdstKey]int64{}, Unm: map[unmKey][3]int64{}, Seen: map[string]seenRow{},
		DNS: map[string]dnsEntry{}, VisitUpd: nil, Visits: nil}
	for k, v := range b.Buf {
		out.Buf[k] = v
	}
	for k, v := range a.Buf {
		cur := out.Buf[k]
		cur[0] += v[0]
		cur[1] += v[1]
		cur[2] += v[2]
		out.Buf[k] = cur
	}
	for k, v := range b.Dom {
		out.Dom[k] = v
	}
	for k, v := range a.Dom {
		out.Dom[k] += v
	}
	for k, v := range b.IPDest {
		out.IPDest[k] = v
	}
	for k, v := range a.IPDest {
		out.IPDest[k] += v
	}
	for k, v := range b.Unm {
		out.Unm[k] = v
	}
	for k, v := range a.Unm {
		cur := out.Unm[k]
		cur[0] += v[0]
		cur[1] += v[1]
		cur[2] += v[2]
		out.Unm[k] = cur
	}
	for k, v := range a.DomIP {
		out.DomIP[k] = v
	}
	for k, v := range b.DomIP {
		out.DomIP[k] = v
	}
	for k, v := range a.Seen {
		out.Seen[k] = v
	}
	for k, v := range b.Seen {
		if old, ok := out.Seen[k]; !ok || v.TS >= old.TS {
			out.Seen[k] = v
		}
	}
	out.Visits = append(append([]VisitRow{}, a.Visits...), b.Visits...)
	upd := map[int64]VisitRow{}
	for _, r := range a.VisitUpd {
		upd[r.ID] = r
	}
	for _, r := range b.VisitUpd {
		upd[r.ID] = r
	}
	for _, r := range upd {
		out.VisitUpd = append(out.VisitUpd, r)
	}
	for k, v := range a.DNS {
		out.DNS[k] = v
	}
	for k, v := range b.DNS {
		out.DNS[k] = v
	}
	return out
}

// ---------------------------------------------------------------- 启动状态 / 清理

func (e *Engine) LoadState() {
	rows, err := e.svc.DB.LoadDNS(time.Now().Unix())
	if err != nil {
		log.Printf("[dpi] 恢复 DNS 缓存失败：%v", err)
		return
	}
	if len(rows) > 0 {
		entries := make([]dnsEntry, len(rows))
		ips := make([]string, len(rows))
		for i, r := range rows {
			entries[i] = dnsEntry{r.Name, r.CName, r.Expire}
			ips[i] = r.IP
		}
		e.DNS.Load(entries, ips)
	}
}

func (e *Engine) CleanupMemory() {
	e.DNS.Purge(time.Now().Unix())
	e.mu.Lock()
	e.Names.Purge(time.Now().Unix())
	e.mu.Unlock()
}

func (e *Engine) Rates() (map[string][2]float64, map[string]int64, map[string][2]float64, [2]float64) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.hostRate, e.hostConns, e.appRate, e.totalRate
}
