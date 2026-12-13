package api

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/backspacem/ros-center-go/internal/metrics"
	"github.com/backspacem/ros-center-go/internal/routeros"
)

const (
	fastInterval   = time.Second
	slowInterval   = 2 * time.Second
	resourceEvery  = 4 * time.Second
	connEvery      = 3 * time.Second
	ipRateEvery    = 1500 * time.Millisecond
	ifaceMetaEvery = 60 * time.Second // 接口不变元数据（type/comment/speed/mac）刷新周期
	historyCap     = 720
	resourceCap    = 900
	/* 高频（每秒）只取计数器与易变状态；不变字段走 ifaceMetaProplist 每 60 秒一次，降低传输量。 */
	ifaceProplist     = "name,disabled,running,rx-byte,tx-byte,rx-packet,tx-packet,rx-error,tx-error,rx-drop,tx-drop"
	ifaceMetaProplist = "name,type,comment,speed,mac-address,mtu"
	connProplist      = ".id,protocol,src-address,src-port,dst-address,dst-port,orig-bytes,repl-bytes,orig-rate,repl-rate,orig-fasttrack-bytes,repl-fasttrack-bytes"
)

type ifaceMeta struct {
	Type     string
	Comment  string
	Running  string
	Disabled string
	Mac      string
	LinkBps  float64
	RxErr    float64
	TxErr    float64
	RxDrop   float64
	TxDrop   float64
}

type ifaceRates struct {
	Rx, Tx, RxPps, TxPps float64
}

type ifaceCounters struct {
	Rx, Tx, RxP, TxP float64
}

type ipTarget struct {
	ID   string
	Name string
	Mac  string
	IPs  []string
}

type ipRateRec struct {
	RxBps, TxBps     float64
	Rx4Bps, Tx4Bps   float64
	Rx6Bps, Tx6Bps   float64
	RxBytes, TxBytes float64
	Connections      float64
	Ts               int64
	Name, ID         string
}

type connOwner struct {
	ID string
	V6 bool
}

type connPrev struct {
	Up, Down float64
	Owners   []connOwner
}

type ipHistEntry struct {
	Up, Down   float64
	Up4, Down4 float64
	Up6, Down6 float64
	T          int64
}

// devRuntime 是 poller 为每台设备维护的运行时缓存（内存态）。
type devRuntime struct {
	mu              sync.Mutex
	mode            string
	lastError       string
	meta            map[string]*ifaceMeta
	metaAt          time.Time // 上次拉取不变元数据的时间，60 秒一次
	rates           map[string]ifaceRates
	counters        map[string]ifaceCounters
	countersAt      time.Time
	lastResource    map[string]string
	lastResourceAt  time.Time
	history         []any
	resourceHistory []any
	connections     map[string]any
	connectionsReal bool
	connectionsAt   int64
	lastConnPoll    time.Time
	packet          map[string]any
	ipRates         map[string]ipRateRec
	ipRateErr       string
	ipRateTargets   []ipTarget
	connBytes       map[string]connPrev
	ipRateHist      map[string][]ipHistEntry
	ipRateAt        time.Time
	lastIpRate      time.Time
	hasRate         bool
	macIP           map[string][]string
	macIPAt         time.Time
	demoTotal       map[string][2]float64
	demoStarted     time.Time
	metricsLoaded   bool
	latencyEWMA     float64
	cpuLoad         float64
	pollDelay       time.Duration
}

func newDevRuntime() *devRuntime {
	return &devRuntime{
		mode:        "connecting",
		meta:        map[string]*ifaceMeta{},
		rates:       map[string]ifaceRates{},
		counters:    map[string]ifaceCounters{},
		history:     []any{},
		connections: map[string]any{"v4": 0, "v6": 0, "total": 0, "tcp": 0, "udp": 0},
		ipRates:     map[string]ipRateRec{},
		connBytes:   map[string]connPrev{},
		ipRateHist:  map[string][]ipHistEntry{},
		macIP:       map[string][]string{},
		demoTotal:   map[string][2]float64{},
		demoStarted: time.Now(),
		pollDelay:   fastInterval,
	}
}

type poller struct {
	s     *Server
	mu    sync.Mutex
	stops map[string]chan struct{}
	wake  chan struct{}
}

func newPoller(s *Server) *poller {
	return &poller{s: s, stops: map[string]chan struct{}{}, wake: make(chan struct{}, 1)}
}

func (p *poller) start() { go p.manage() }

func (p *poller) wakeNow() {
	select {
	case p.wake <- struct{}{}:
	default:
	}
}

func (p *poller) manage() {
	p.sync()
	t := time.NewTicker(3 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-p.wake:
		case <-t.C:
		}
		p.sync()
	}
}

func (p *poller) sync() {
	reg := p.s.loadDevices()
	devs := reg.list()
	live := map[string]bool{}
	for _, d := range devs {
		if !d.Enabled {
			if st := p.s.mon.get(d.ID); st == nil || st.Mode != "disabled" {
				p.s.mon.setState(d.ID, &devState{Mode: "disabled"})
			}
			continue
		}
		live[d.ID] = true
		p.ensure(d.ID)
	}
	p.mu.Lock()
	for id, ch := range p.stops {
		if !live[id] {
			close(ch)
			delete(p.stops, id)
			p.s.mon.drop(id)
		}
	}
	p.mu.Unlock()
}

func (p *poller) ensure(id string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, ok := p.stops[id]; ok {
		return
	}
	ch := make(chan struct{})
	p.stops[id] = ch
	go p.run(id, ch)
}

func (p *poller) run(id string, stop chan struct{}) {
	defer func() {
		p.mu.Lock()
		if p.stops[id] == stop {
			delete(p.stops, id)
		}
		p.mu.Unlock()
	}()
	rt := p.s.getRuntime(id)
	for {
		d := p.deviceByID(id)
		if d == nil || !d.Enabled {
			p.s.mon.setState(id, &devState{Mode: "disabled"})
			if p.sleep(stop, slowInterval) {
				return
			}
			continue
		}
		delay := fastInterval
		if d.Demo {
			p.demoCycle(*d, rt)
			delay = fastInterval
		} else {
			delay = p.liveCycle(*d, rt)
		}
		if p.sleep(stop, delay) {
			return
		}
	}
}

func (p *poller) sleep(stop chan struct{}, d time.Duration) bool {
	if d < 200*time.Millisecond {
		d = 200 * time.Millisecond
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-stop:
		return true
	case <-t.C:
		return false
	}
}

func (p *poller) deviceByID(id string) *device {
	devs := p.s.loadDevices().list()
	for i := range devs {
		if devs[i].ID == id {
			return &devs[i]
		}
	}
	return nil
}

func routerosCfg(d device) routeros.Config {
	return routeros.Config{
		Host: d.Host, Port: d.Port, User: d.User, Password: d.Password, TLS: d.TLS,
		Timeout: 2500 * time.Millisecond, CmdTimeout: 4 * time.Second,
	}
}

// liveCycle 采集一次真实设备数据，返回下次轮询间隔。
func (p *poller) liveCycle(d device, rt *devRuntime) time.Duration {
	start := time.Now()
	/* 独立连接：轮询与 WebUI 读写互不排队，也避免互相阻塞导致页面变慢 */
	c, err := p.s.cfg.Pool.Get(d.ID+"#poller", routerosCfg(d))
	if err != nil {
		p.markOffline(d, rt, err)
		return slowInterval
	}
	reply, err := c.Exec("/interface/print", "=.proplist="+ifaceProplist)
	if err != nil || reply.Type == "trap" {
		msg := "读取接口失败"
		if err != nil {
			msg = err.Error()
		} else if reply.Message != "" {
			msg = reply.Message
		}
		p.markOffline(d, rt, fmt.Errorf("%s", msg))
		return slowInterval
	}
	elapsed := time.Since(start).Seconds() * 1000
	rows := reply.Items

	/* 接口不变元数据（type/comment/speed/mac/mtu）每 60 秒单独拉一次并缓存；
	   高频帧只读缓存，避免每秒传输这些几乎不变的字段。首次或上次失败时立即补拉。 */
	now := time.Now()
	var metaRows []map[string]string
	needMeta := rt.metaAt.IsZero() || now.Sub(rt.metaAt) >= ifaceMetaEvery
	if needMeta {
		if mr, me := c.Exec("/interface/print", "=.proplist="+ifaceMetaProplist); me == nil && mr.Type == "done" {
			metaRows = mr.Items
			rt.metaAt = now
		}
	}

	rt.mu.Lock()
	/* type/comment/mac/linkBps 只在元数据拉取成功时整体替换，失败则沿用缓存，帧里不出现空值 */
	if len(metaRows) > 0 {
		fresh := map[string]*ifaceMeta{}
		for _, row := range metaRows {
			name := strV(row, "name")
			if name == "" {
				continue
			}
			fresh[name] = &ifaceMeta{
				Type: strV(row, "type"), Comment: strV(row, "comment"),
				Mac: strV(row, "mac-address"), LinkBps: linkSpeedBps(strV(row, "speed")),
			}
		}
		for name, m := range fresh {
			old := rt.meta[name]
			if old == nil {
				old = &ifaceMeta{}
				rt.meta[name] = old
			}
			old.Type, old.Comment, old.Mac, old.LinkBps = m.Type, m.Comment, m.Mac, m.LinkBps
		}
	}
	if rt.latencyEWMA == 0 {
		rt.latencyEWMA = elapsed
	} else {
		rt.latencyEWMA = rt.latencyEWMA*0.8 + elapsed*0.2
	}
	secs := now.Sub(rt.countersAt).Seconds()
	gapOK := secs > 0.2 && secs < 600
	nextCounters := map[string]ifaceCounters{}
	ifaces := make([]any, 0, len(rows))
	totalRx, totalTx := 0.0, 0.0
	for _, row := range rows {
		name := strV(row, "name")
		if name == "" || strings.Contains(name, "|") {
			continue
		}
		meta := rt.meta[name]
		if meta == nil {
			meta = &ifaceMeta{}
			rt.meta[name] = meta
		}
		/* type/comment/mac/linkBps 由 60 秒任务写入缓存，这里只读；running/disabled/错误计数仍高频更新 */
		meta.Running = strV(row, "running")
		meta.Disabled = strV(row, "disabled")
		meta.RxErr = numF(row["rx-error"])
		meta.TxErr = numF(row["tx-error"])
		meta.RxDrop = numF(row["rx-drop"])
		meta.TxDrop = numF(row["tx-drop"])
		if meta.Disabled == "true" {
			continue
		}
		cur := ifaceCounters{
			Rx: numF(row["rx-byte"]), Tx: numF(row["tx-byte"]),
			RxP: numF(row["rx-packet"]), TxP: numF(row["tx-packet"]),
		}
		nextCounters[name] = cur
		rate := ifaceRates{}
		var dRx, dTx, dRxP, dTxP float64
		if gapOK {
			if prev, ok := rt.counters[name]; ok {
				if cur.Rx >= prev.Rx {
					dRx = cur.Rx - prev.Rx
					rate.Rx = dRx / secs * 8
				}
				if cur.Tx >= prev.Tx {
					dTx = cur.Tx - prev.Tx
					rate.Tx = dTx / secs * 8
				}
				if cur.RxP >= prev.RxP {
					dRxP = cur.RxP - prev.RxP
					rate.RxPps = dRxP / secs
				}
				if cur.TxP >= prev.TxP {
					dTxP = cur.TxP - prev.TxP
					rate.TxPps = dTxP / secs
				}
			}
		}
		rt.rates[name] = rate
		if p.s.metrics != nil && gapOK {
			p.s.metrics.RecordTraffic(d.ID, name, now, dRx, dTx, rate.Rx, rate.Tx)
		}
		totalRx += rate.Rx
		totalTx += rate.Tx
		ifaces = append(ifaces, map[string]any{
			"name": name, "type": meta.Type, "comment": meta.Comment,
			"running": meta.Running, "disabled": "false", "mac-address": meta.Mac,
			"linkBps": meta.LinkBps,
			"rxBps":   rate.Rx, "txBps": rate.Tx, "rxPps": rate.RxPps, "txPps": rate.TxPps,
			"rxBytes": cur.Rx, "txBytes": cur.Tx, "countersReal": true,
			"rxErrors": meta.RxErr, "txErrors": meta.TxErr, "rxDrops": meta.RxDrop, "txDrops": meta.TxDrop,
		})
	}
	rt.counters = nextCounters
	rt.countersAt = now
	rt.mode = "live"
	rt.lastError = ""

	// 资源信息（低频）
	var resource map[string]string
	if rt.lastResource == nil || now.Sub(rt.lastResourceAt) >= resourceEvery {
		if r, e := c.Exec("/system/resource/print"); e == nil && r.Type == "done" && len(r.Items) > 0 {
			rt.lastResource = cloneStringMap(r.Items[0])
			rt.lastResourceAt = now
			if p.s.metrics != nil {
				p.s.metrics.RecordResource(d.ID, now, numF(r.Items[0]["cpu-load"]),
					numF(r.Items[0]["free-memory"]), numF(r.Items[0]["total-memory"]))
			}
		}
	}
	if rt.lastResource != nil {
		resource = rt.lastResource
		rt.cpuLoad = numF(resource["cpu-load"])
	}
	rt.mu.Unlock()

	// 连接表：一次拉取、连接数与按 IP 测速共用。
	// 有测速节点时按 1.5s 拉完整表，连接数同步从 3s 提速到 1.5s；
	// 无测速节点时维持 3s 精简拉取，不额外增加路由负担。
	rateDue := now.Sub(rt.lastIpRate) >= ipRateEvery
	connDue := now.Sub(rt.lastConnPoll) >= connEvery
	var targets []ipTarget
	if rateDue {
		targets = p.ipRateTargets(d, rt, c, now)
		rt.lastIpRate = now
		rt.hasRate = len(targets) > 0
		if !rt.hasRate {
			rt.mu.Lock()
			rt.ipRates = map[string]ipRateRec{}
			rt.ipRateErr = ""
			rt.connBytes = map[string]connPrev{}
			rt.ipRateHist = map[string][]ipHistEntry{}
			rt.mu.Unlock()
		}
	}
	if rt.hasRate {
		if rateDue {
			rows4, rows6 := fetchConnTables(c, true)
			conn := countConnectionsFromRows(rows4, rows6)
			rt.mu.Lock()
			rt.connections = conn
			rt.connectionsReal = true
			rt.connectionsAt = now.UnixMilli()
			rt.lastConnPoll = now
			rt.mu.Unlock()
			rows := append(rows4, rows6...)
			p.ipRateCycle(rt, targets, rows, now)
		}
	} else if connDue {
		rt.lastConnPoll = now
		rows4, rows6 := fetchConnTables(c, false)
		conn := countConnectionsFromRows(rows4, rows6)
		rt.mu.Lock()
		rt.connections = conn
		rt.connectionsReal = true
		rt.connectionsAt = now.UnixMilli()
		rt.mu.Unlock()
	}

	// 组装实时帧
	uptime := parseRosUptime(strV(resource, "uptime"))
	resAny := map[string]any{}
	for k, v := range resource {
		resAny[k] = v
	}

	rt.mu.Lock()
	p.seedHistory(d, rt)
	ts := now.UnixMilli()
	per := map[string]any{}
	for _, x := range ifaces {
		m := x.(map[string]any)
		per[m["name"].(string)] = map[string]any{"rx": m["rxBps"], "tx": m["txBps"]}
	}
	history := map[string]any{"ts": ts, "rx": totalRx, "tx": totalTx, "per": per}
	rt.history = append(rt.history, history)
	if len(rt.history) > historyCap {
		rt.history = rt.history[len(rt.history)-historyCap:]
	}
	if resource != nil {
		rt.resourceHistory = append(rt.resourceHistory, map[string]any{
			"ts": ts, "cpu": numF(resource["cpu-load"]),
			"free": numF(resource["free-memory"]), "total": numF(resource["total-memory"]),
		})
		if len(rt.resourceHistory) > resourceCap {
			rt.resourceHistory = rt.resourceHistory[len(rt.resourceHistory)-resourceCap:]
		}
	}
	if rt.mode == "offline" {
		rt.mode = "live"
	}
	packet := map[string]any{
		"deviceId": d.ID, "deviceName": d.Name, "ts": ts, "mode": "live", "host": d.Host,
		"interval": 1000, "streaming": true, "uptime": uptime, "error": "",
		"dataReal": true, "totalRx": totalRx, "totalTx": totalTx, "ifaces": ifaces,
		"resource": resAny, "connections": rt.connections,
		"connectionsReal": rt.connectionsReal, "connectionsAt": rt.connectionsAt,
		"ipRates": p.ipRatesSnapshot(rt),
	}
	rt.packet = packet
	delay := rt.pollDelay
	lat := rt.latencyEWMA
	cpu := rt.cpuLoad
	rt.mu.Unlock()

	p.s.mon.setState(d.ID, &devState{
		Mode: "live", Connected: true,
		Version: versionStrip.ReplaceAllString(strV(resource, "version"), ""),
		Board:   strV(resource, "board-name"), Uptime: strV(resource, "uptime"),
		CheckedAt: ts, Resource: cloneStringMap(resource),
	})
	p.s.hub.broadcast(d.ID, packet)

	// 自适应节奏：API 延迟或 CPU 高时降到 2 秒
	want := fastInterval
	if lat > 1200 || cpu >= 85 {
		want = slowInterval
	}
	if want != delay {
		rt.mu.Lock()
		rt.pollDelay = want
		rt.mu.Unlock()
	}
	return want
}

func (p *poller) markOffline(d device, rt *devRuntime, err error) {
	msg := cleanErr(err.Error())
	rt.mu.Lock()
	rt.mode = "offline"
	rt.lastError = msg
	var packet map[string]any
	ts := time.Now().UnixMilli()
	if rt.packet != nil {
		packet = map[string]any{}
		for k, v := range rt.packet {
			packet[k] = v
		}
		packet["ts"] = ts
		packet["mode"] = "offline"
		packet["error"] = msg
		packet["dataReal"] = false
		packet["streaming"] = false
		packet["totalRx"] = 0.0
		packet["totalTx"] = 0.0
		if ifs, ok := packet["ifaces"].([]any); ok {
			zeroed := make([]any, 0, len(ifs))
			for _, x := range ifs {
				if m, ok := x.(map[string]any); ok {
					cp := map[string]any{}
					for k, v := range m {
						cp[k] = v
					}
					cp["rxBps"], cp["txBps"], cp["rxPps"], cp["txPps"] = 0.0, 0.0, 0.0, 0.0
					zeroed = append(zeroed, cp)
				}
			}
			packet["ifaces"] = zeroed
		}
	} else {
		packet = map[string]any{
			"deviceId": d.ID, "deviceName": d.Name, "ts": ts, "mode": "offline", "host": d.Host,
			"interval": 1000, "streaming": false, "uptime": nil, "error": msg,
			"dataReal": false, "totalRx": 0.0, "totalTx": 0.0, "ifaces": []any{},
			"resource": map[string]any{}, "connections": rt.connections,
			"connectionsReal": false, "connectionsAt": rt.connectionsAt,
		}
	}
	rt.packet = packet
	rt.mu.Unlock()
	p.s.mon.setState(d.ID, &devState{Mode: "offline", CheckedAt: ts, Error: msg})
	p.s.hub.broadcast(d.ID, packet)
}

func (p *poller) seedHistory(d device, rt *devRuntime) {
	if rt.metricsLoaded || p.s.metrics == nil {
		rt.metricsLoaded = true
		return
	}
	rt.metricsLoaded = true
	now := time.Now()
	rows, err := p.s.metrics.History(d.ID, now.Add(-30*time.Minute).Unix(), now.Unix(), metrics.Step10)
	if err == nil && len(rows) > 0 {
		byTS := map[int64]map[string]any{}
		order := []int64{}
		for _, r := range rows {
			pt := byTS[r.Ts]
			if pt == nil {
				pt = map[string]any{"ts": r.Ts * 1000, "rx": 0.0, "tx": 0.0, "per": map[string]any{}}
				byTS[r.Ts] = pt
				order = append(order, r.Ts)
			}
			pt["rx"] = numF(pt["rx"]) + r.RxBps
			pt["tx"] = numF(pt["tx"]) + r.TxBps
			pt["per"].(map[string]any)[r.Iface] = map[string]any{"rx": r.RxBps, "tx": r.TxBps}
		}
		if len(rt.history) == 0 {
			for _, k := range order {
				rt.history = append(rt.history, byTS[k])
			}
		}
	}
	res, err := p.s.metrics.ResourceHistory(d.ID, now.Add(-30*time.Minute).Unix(), now.Unix())
	if err == nil && len(res) > 0 && len(rt.resourceHistory) == 0 {
		for _, r := range res {
			rt.resourceHistory = append(rt.resourceHistory, map[string]any{
				"ts": r.Ts * 1000, "cpu": r.Cpu, "free": r.Free, "total": r.Total,
			})
		}
	}
}

func (p *poller) ipRatesSnapshot(rt *devRuntime) any {
	if len(rt.ipRates) == 0 {
		return nil
	}
	out := map[string]any{}
	for ip, r := range rt.ipRates {
		out[ip] = map[string]any{
			"rxBps": r.RxBps, "txBps": r.TxBps,
			"rx4Bps": r.Rx4Bps, "tx4Bps": r.Tx4Bps,
			"rx6Bps": r.Rx6Bps, "tx6Bps": r.Tx6Bps,
			"rxBytes": r.RxBytes, "txBytes": r.TxBytes,
			"ts": r.Ts, "name": r.Name, "id": r.ID, "connections": r.Connections,
		}
	}
	return out
}

// ---- 连接表：一次拉取，连接数统计与按 IP 测速共用 ----

/*
RouterOS 7.25.x 下 count-only 经 API 查询返回 0，改用普通 /print 拉行本地统计。
fetchConnTables 拉一次 v4/v6 连接表；full=true 取完整字段供按 IP 测速算字节差分，
full=false 只取 protocol 供连接数统计，省流量。字段缺失时回退到普通 /print。
*/
func fetchConnTables(c *routeros.Client, full bool) ([]map[string]string, []map[string]string) {
	pl := "protocol"
	if full {
		pl = connProplist
	}
	grab := func(path string) []map[string]string {
		r, err := c.Exec(path, "=.proplist="+pl)
		if err == nil && r.Type != "trap" && len(r.Items) > 0 {
			valid := false
			for _, row := range r.Items {
				if _, ok := row["protocol"]; !ok {
					continue
				}
				if !full {
					valid = true
					break
				}
				if _, ok := row["orig-bytes"]; ok {
					valid = true
					break
				}
				if _, ok := row["repl-bytes"]; ok {
					valid = true
					break
				}
			}
			if valid {
				return r.Items
			}
		}
		r2, err := c.Exec(path)
		if err != nil || r2.Type == "trap" {
			return nil
		}
		return r2.Items
	}
	return grab("/ip/firewall/connection/print"), grab("/ipv6/firewall/connection/print")
}

// countConnectionsFromRows 从已拉取的连接表行统计 v4/v6 总数与 TCP/UDP 分布。
func countConnectionsFromRows(v4, v6 []map[string]string) map[string]any {
	stat := func(rows []map[string]string) (total, tcp, udp int) {
		for _, item := range rows {
			total++
			switch strings.ToLower(strings.TrimSpace(item["protocol"])) {
			case "tcp":
				tcp++
			case "udp":
				udp++
			}
		}
		return
	}
	a, tcp4, udp4 := stat(v4)
	b, tcp6, udp6 := stat(v6)
	return map[string]any{
		"v4": a, "v6": b, "total": a + b,
		"tcp4": tcp4, "udp4": udp4, "tcp6": tcp6, "udp6": udp6,
		"tcp": tcp4 + tcp6, "udp": udp4 + udp6,
	}
}

// ---- 按 IP 测速：五元组字节差分 + 1.8 秒滑动窗口 ----

func (p *poller) ipRateCycle(rt *devRuntime, targets []ipTarget, rows []map[string]string, now time.Time) {
	rt.mu.Lock()
	rt.ipRateTargets = targets
	rt.mu.Unlock()
	byIP := map[string][]string{}
	for _, t := range targets {
		for _, ip := range t.IPs {
			if !containsStr(byIP[ip], t.ID) {
				byIP[ip] = append(byIP[ip], t.ID)
			}
		}
	}
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if len(rows) == 0 {
		rt.ipRateErr = "连接表为空或读取失败，请检查路由权限与 FastTrack/连接计数"
		zeros := map[string]ipRateRec{}
		for _, t := range targets {
			for _, ip := range t.IPs {
				zeros[ip] = ipRateRec{Ts: now.UnixMilli(), Name: t.Name, ID: t.ID}
			}
		}
		rt.ipRates = zeros
		return
	}
	dt := 1.0
	if !rt.ipRateAt.IsZero() {
		dt = math.Max(0.5, now.Sub(rt.ipRateAt).Seconds())
	}
	rt.ipRateAt = now
	nowConn := map[string]connPrev{}
	hitCount := map[string]int{}
	ownersOf := func(addr string) []connOwner {
		ids := byIP[addr]
		out := make([]connOwner, 0, len(ids))
		for _, id := range ids {
			out = append(out, connOwner{ID: id, V6: strings.Contains(addr, ":")})
		}
		return out
	}
	for _, r := range rows {
		if dp := strings.TrimSpace(r["dst-port"]); dp == "8728" || dp == "8729" {
			continue
		}
		src := ipOnly(r["src-address"])
		dst := ipOnly(r["dst-address"])
		owners := []connOwner{}
		seen := map[string]bool{}
		addOwner := func(addr string) {
			for _, o := range ownersOf(addr) {
				if !seen[o.ID] {
					seen[o.ID] = true
					owners = append(owners, o)
				}
			}
		}
		addOwner(src)
		if dst != src {
			addOwner(dst)
		}
		if len(owners) == 0 {
			continue
		}
		key := strings.Join([]string{r["protocol"], src, r["src-port"], dst, r["dst-port"]}, "|")
		orig := numBytesROS(r["orig-bytes"]) + numBytesROS(r["orig-fasttrack-bytes"])
		repl := numBytesROS(r["repl-bytes"]) + numBytesROS(r["repl-fasttrack-bytes"])
		plain := numBytesROS(r["bytes"])
		if orig == 0 && repl == 0 {
			orig, repl = plain, 0
		}
		up, down := 0.0, 0.0
		if _, srcIsTarget := byIP[src]; srcIsTarget {
			up, down = orig, repl
		} else {
			up, down = repl, orig
		}
		nowConn[key] = connPrev{Up: up, Down: down, Owners: owners}
		for _, o := range owners {
			hitCount[o.ID]++
		}
	}
	delta := map[string][2]float64{}
	famKey := func(v6 bool) string {
		if v6 {
			return "6"
		}
		return "4"
	}
	for k, cur := range nowConn {
		prev, ok := rt.connBytes[k]
		if !ok {
			continue
		}
		dUp := math.Max(0, cur.Up-prev.Up)
		dDown := math.Max(0, cur.Down-prev.Down)
		if dUp == 0 && dDown == 0 {
			continue
		}
		for _, o := range cur.Owners {
			key := o.ID + "|" + famKey(o.V6)
			v := delta[key]
			v[0] += dUp
			v[1] += dDown
			delta[key] = v
		}
	}
	rt.connBytes = nowConn
	if len(nowConn) == 0 {
		rt.ipRateErr = fmt.Sprintf("连接表有 %d 条记录，但匹配目标 IP 的连接为 0（可能全是自读 API 流量）", len(rows))
	} else {
		rt.ipRateErr = ""
	}
	next := map[string]ipRateRec{}
	for _, t := range targets {
		d4 := delta[t.ID+"|4"]
		d6 := delta[t.ID+"|6"]
		upBytes, downBytes := d4[0]+d6[0], d4[1]+d6[1]
		conns := hitCount[t.ID]
		h := rt.ipRateHist[t.ID]
		h = append(h, ipHistEntry{
			T: now.UnixMilli(), Up: upBytes, Down: downBytes,
			Up4: d4[0], Down4: d4[1], Up6: d6[0], Down6: d6[1],
		})
		cutoff := now.Add(-1800 * time.Millisecond).UnixMilli()
		for len(h) > 1 && h[0].T < cutoff {
			h = h[1:]
		}
		rt.ipRateHist[t.ID] = h
		rateOf := func(pick func(ipHistEntry) (float64, float64), fbUp, fbDown float64) (float64, float64) {
			var sumUp, sumDown, span float64
			for i := range h {
				if i == 0 && len(h) > 1 {
					continue
				}
				u, d := pick(h[i])
				sumUp += u
				sumDown += d
				if i > 0 {
					span += float64(h[i].T-h[i-1].T) / 1000
				}
			}
			if span < 0.4 {
				sumUp, sumDown, span = fbUp, fbDown, dt
			}
			if span <= 0 {
				span = dt
			}
			return math.Round(sumDown / span * 8), math.Round(sumUp / span * 8)
		}
		rxBps, txBps := rateOf(func(x ipHistEntry) (float64, float64) { return x.Up, x.Down }, upBytes, downBytes)
		rx4Bps, tx4Bps := rateOf(func(x ipHistEntry) (float64, float64) { return x.Up4, x.Down4 }, d4[0], d4[1])
		rx6Bps, tx6Bps := rateOf(func(x ipHistEntry) (float64, float64) { return x.Up6, x.Down6 }, d6[0], d6[1])
		rec := ipRateRec{
			RxBps: rxBps, TxBps: txBps,
			Rx4Bps: rx4Bps, Tx4Bps: tx4Bps,
			Rx6Bps: rx6Bps, Tx6Bps: tx6Bps,
			Ts: now.UnixMilli(), Name: t.Name, ID: t.ID, Connections: float64(conns),
		}
		if len(t.IPs) > 0 {
			next[t.IPs[0]] = rec
		}
		for _, ip := range t.IPs {
			next[ip] = rec
		}
	}
	rt.ipRates = next
}

func (p *poller) ipRateTargets(d device, rt *devRuntime, c *routeros.Client, now time.Time) []ipTarget {
	nodes := p.s.customTopoNodes(d.ID)
	out := []ipTarget{}
	needMac := false
	for _, n := range nodes {
		if !toBool(n["ipRate"]) {
			continue
		}
		ip := ipOnly(strings.TrimSpace(fmt.Sprint(n["ip"])))
		mac := macKey(fmt.Sprint(n["mac"]))
		if ip == "" && mac == "" {
			continue
		}
		if mac != "" {
			needMac = true
		}
		out = append(out, ipTarget{
			ID: fmt.Sprint(n["id"]), Name: fmt.Sprint(n["name"]), Mac: mac,
			IPs: []string{},
		})
		if ip != "" {
			out[len(out)-1].IPs = append(out[len(out)-1].IPs, ip)
		}
	}
	if len(out) == 0 {
		return out
	}
	if needMac && (rt.macIPAt.IsZero() || now.Sub(rt.macIPAt) > 10*time.Second) {
		rt.macIPAt = now
		m := map[string][]string{}
		if rows, err := execRows(c, "/ip/dhcp-server/lease"); err == nil {
			for _, row := range rows {
				mk := macKey(row["mac-address"])
				ip := ipOnly(row["address"])
				if mk != "" && ip != "" && !containsStr(m[mk], ip) {
					m[mk] = append(m[mk], ip)
				}
			}
		}
		if r, err := c.Exec("/ipv6/neighbor/print"); err == nil && r.Type == "done" {
			for _, row := range r.Items {
				mk := macKey(row["mac-address"])
				for _, ip := range []string{ipOnly(row["address"]), ipOnly(row["ip"])} {
					if mk != "" && ip != "" && !containsStr(m[mk], ip) {
						m[mk] = append(m[mk], ip)
					}
				}
			}
		}
		rt.macIP = m
	}
	for i := range out {
		if out[i].Mac == "" {
			continue
		}
		for _, ip := range rt.macIP[out[i].Mac] {
			if !containsStr(out[i].IPs, ip) {
				out[i].IPs = append(out[i].IPs, ip)
			}
		}
	}
	kept := out[:0]
	for _, t := range out {
		if len(t.IPs) > 0 {
			kept = append(kept, t)
		}
	}
	return kept
}

// ---- 演示模式 ----

var demoIfaceDefs = []struct {
	Name, Type, Comment string
	Enabled             bool
	Base                float64
}{
	{"ether1", "ether", "WAN 上行", true, 3.2e6},
	{"ether2", "ether", "LAN 主网", true, 1.4e6},
	{"ether3", "ether", "NAS", true, 8.5e5},
	{"ether4", "ether", "AP 桥接", true, 6.0e5},
	{"ether5", "ether", "备用", false, 0},
	{"bridge-lan", "bridge", "LAN 桥", true, 4.0e5},
	{"docker-br", "bridge", "容器网", true, 2.2e5},
	{"wg1", "wireguard", "VPN", true, 1.1e5},
}

func (p *poller) demoCycle(d device, rt *devRuntime) {
	now := time.Now()
	t := float64(now.UnixNano()) / 1e9
	rt.mu.Lock()
	ifaces := []any{}
	totalRx, totalTx := 0.0, 0.0
	per := map[string]any{}
	for idx, def := range demoIfaceDefs {
		rxBps, txBps := 0.0, 0.0
		if def.Enabled {
			wave := math.Sin(t/11+float64(idx)*1.7)*0.34 + math.Sin(t/3.3+float64(idx))*0.16
			jitter := (randFloat() - 0.5) * 0.12
			rxBps = math.Round(def.Base * math.Max(0.02, 0.72+wave+jitter) * 3.4)
			txBps = math.Round(def.Base * math.Max(0.01, 0.28+math.Sin(t/7+float64(idx)*2.1)*0.12) * 2.2)
		}
		prev := rt.demoTotal[def.Name]
		if prev[0] == 0 && prev[1] == 0 {
			prev = [2]float64{def.Base * 18, def.Base * 9}
		}
		next := [2]float64{prev[0] + rxBps/8, prev[1] + txBps/8}
		rt.demoTotal[def.Name] = next
		totalRx += rxBps
		totalTx += txBps
		per[def.Name] = map[string]any{"rx": rxBps, "tx": txBps}
		ifaces = append(ifaces, map[string]any{
			"name": def.Name, "type": def.Type, "comment": def.Comment,
			"running": boolStr(def.Enabled), "disabled": boolStr(!def.Enabled), "mac-address": "",
			"linkBps": 1e9,
			"rxBps":   rxBps, "txBps": txBps,
			"rxPps": math.Round(rxBps/8200 + randFloat()*20), "txPps": math.Round(txBps / 9100),
			"rxBytes": math.Round(next[0]), "txBytes": math.Round(next[1]), "countersReal": false,
			"rxErrors": 0, "txErrors": 0, "rxDrops": 0, "txDrops": 0,
		})
	}
	cpu := math.Max(3, math.Min(78, 12+math.Sin(float64(now.UnixMilli())/23000+float64(len(d.ID)))*9+(randFloat()-0.5)*6))
	resource := map[string]any{
		"cpu-load": strconv.Itoa(int(math.Round(cpu))), "cpu-count": "4", "cpu-frequency": "1400",
		"architecture-name": "arm64", "total-memory": "1073741824",
		"free-memory":     strconv.Itoa(int(1073741824 * (0.32 + randFloat()*0.08))),
		"total-hdd-space": "1073741824", "free-hdd-space": "761307136",
		"uptime":     fmtDuration(12*86400 + 7*3600 + 34*60 + int(now.Sub(rt.demoStarted).Seconds())),
		"board-name": "RB5009UG+S+", "version": "7.15.2 (stable)", "build-time": "2024-06-18 12:34:56",
	}
	uptime := float64(12*86400 + 7*3600 + 34*60 + int(now.Sub(rt.demoStarted).Seconds()))
	v4 := 1180 + math.Sin(t/13)*260 + math.Sin(t/4.7)*70 + (randFloat()-0.5)*24
	v6 := 96 + math.Sin(t/19+1)*34 + (randFloat()-0.5)*10
	conn := map[string]any{
		"v4": int(v4), "v6": int(v6), "total": int(v4) + int(v6),
		"tcp4": int(v4 * 0.61), "udp4": int(v4 * 0.33), "tcp6": int(v6 * 0.58), "udp6": int(v6 * 0.36),
		"tcp": int(v4*0.61) + int(v6*0.58), "udp": int(v4*0.33) + int(v6*0.36),
	}
	rt.mode = "demo"
	rt.lastError = ""
	ts := now.UnixMilli()
	rt.history = append(rt.history, map[string]any{"ts": ts, "rx": totalRx, "tx": totalTx, "per": per})
	if len(rt.history) > historyCap {
		rt.history = rt.history[len(rt.history)-historyCap:]
	}
	rt.resourceHistory = append(rt.resourceHistory, map[string]any{
		"ts": ts, "cpu": cpu, "free": numF(resource["free-memory"]), "total": numF(resource["total-memory"]),
	})
	if len(rt.resourceHistory) > resourceCap {
		rt.resourceHistory = rt.resourceHistory[len(rt.resourceHistory)-resourceCap:]
	}
	connRows := p.demoConnRows(d.ID)
	// 演示模式 IP 测速
	targets := p.s.demoIPTargets(d.ID)
	ipRates := map[string]any{}
	rt.ipRateTargets = nil
	for _, tg := range targets {
		rt.ipRateTargets = append(rt.ipRateTargets, tg)
		if len(tg.IPs) == 0 {
			continue
		}
		ip := tg.IPs[0]
		parts := strings.Split(ip, ".")
		last := 1.0
		if n, err := strconv.Atoi(parts[len(parts)-1]); err == nil {
			last = float64(n)
		}
		h := uint32(17)
		for i, p := range parts {
			n, _ := strconv.Atoi(p)
			h = h*31 + uint32(n)*uint32(i+7)
		}
		scale := 0.35 + float64(h%100)/100*2.1
		phase := math.Mod(last*2.399+float64(h%17), 6.283)
		rx := math.Max(0, math.Round(3.2e6*scale*(1+math.Sin(t/5+phase)*0.18)+(randFloat()-0.5)*1e5))
		txB := math.Max(0, math.Round(9e5*scale*(1+math.Sin(t/7+phase*0.6)*0.18)+(randFloat()-0.5)*4e4))
		rec := map[string]any{
			"rxBps": rx, "txBps": txB, "rxBytes": 0, "txBytes": 0,
			"ts": ts, "name": tg.Name, "id": tg.ID, "connections": 0,
		}
		ipRates[ip] = rec
	}
	rt.ipRates = map[string]ipRateRec{}
	for _, tg := range targets {
		if len(tg.IPs) == 0 {
			continue
		}
		r := ipRates[tg.IPs[0]].(map[string]any)
		rx, tx := numF(r["rxBps"]), numF(r["txBps"])
		rec := ipRateRec{RxBps: rx, TxBps: tx, Ts: ts, Name: tg.Name, ID: tg.ID}
		v6 := false
		for _, ip := range tg.IPs {
			if strings.Contains(ip, ":") {
				v6 = true
				break
			}
		}
		if v6 {
			rec.Rx6Bps, rec.Tx6Bps = rx, tx
		} else {
			rec.Rx4Bps, rec.Tx4Bps = rx, tx
		}
		for _, ip := range tg.IPs {
			rt.ipRates[ip] = rec
		}
	}
	packet := map[string]any{
		"deviceId": d.ID, "deviceName": d.Name, "ts": ts, "mode": "demo", "host": d.Host,
		"interval": 1000, "streaming": true, "uptime": uptime, "error": "",
		"dataReal": false, "totalRx": totalRx, "totalTx": totalTx, "ifaces": ifaces,
		"resource": resource, "connections": conn,
		"connectionsReal": false, "connectionsAt": ts, "connRows": connRows,
		"ipRates": p.ipRatesSnapshot(rt),
	}
	rt.packet = packet
	rt.connections = conn
	rt.connectionsAt = ts
	rt.mu.Unlock()
	p.s.mon.setState(d.ID, &devState{
		Mode: "demo", Connected: false, Version: "7.15.2", Board: "RB5009UG+S+",
		Uptime: fmt.Sprint(resource["uptime"]), CheckedAt: ts,
		Resource: mapStringString(resource),
	})
	p.s.hub.broadcast(d.ID, packet)
}

func (p *poller) demoConnRows(devID string) map[string]any {
	return map[string]any{
		"connections":  p.s.demoConnectionRows(devID, "connections"),
		"connections6": p.s.demoConnectionRows(devID, "connections6"),
	}
}

// ---- 小工具 ----

func boolStr(b bool) string {
	if b {
		return "true"
	}
	return "false"
}

func containsStr(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

func ipOnly(v string) string {
	v = strings.TrimSpace(v)
	if i := strings.IndexAny(v, "/"); i > 0 {
		v = v[:i]
	}
	return v
}

func macKey(v string) string {
	var b strings.Builder
	for _, c := range strings.ToLower(v) {
		if (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') {
			b.WriteRune(c)
		}
	}
	return b.String()
}

func linkSpeedBps(v string) float64 {
	s := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(v), " ", ""))
	if s == "" || s == "auto" {
		return 0
	}
	idx := strings.Index(s, "bps")
	if idx <= 0 {
		return 0
	}
	numPart := strings.TrimSuffix(s[:idx], "b")
	mult := 1.0
	switch {
	case strings.HasSuffix(numPart, "k"):
		mult, numPart = 1e3, strings.TrimSuffix(numPart, "k")
	case strings.HasSuffix(numPart, "m"):
		mult, numPart = 1e6, strings.TrimSuffix(numPart, "m")
	case strings.HasSuffix(numPart, "g"):
		mult, numPart = 1e9, strings.TrimSuffix(numPart, "g")
	case strings.HasSuffix(numPart, "t"):
		mult, numPart = 1e12, strings.TrimSuffix(numPart, "t")
	}
	f, err := strconv.ParseFloat(numPart, 64)
	if err != nil {
		return 0
	}
	return math.Round(f * mult)
}

func numBytesROS(v string) float64 {
	s := strings.TrimSpace(v)
	if s == "" {
		return 0
	}
	// RouterOS 可能返回 "1.2MiB" / "12 345" / "1,234"
	s = strings.ReplaceAll(strings.ReplaceAll(s, ",", ""), " ", "")
	lower := strings.ToLower(s)
	mult := 1.0
	for _, suf := range []string{"kib", "mib", "gib", "tib"} {
		if strings.HasSuffix(lower, suf) {
			s = s[:len(s)-len(suf)]
			switch suf {
			case "kib":
				mult = 1024
			case "mib":
				mult = 1048576
			case "gib":
				mult = 1073741824
			case "tib":
				mult = 1099511627776
			}
			break
		}
	}
	f, err := strconv.ParseFloat(strings.TrimSpace(s), 64)
	if err != nil {
		return 0
	}
	return f * mult
}

/* parseRosUptime 把 RouterOS 时长转成秒数，兼容 7.x 的 1d13h30m17s 与 6.x 的 1w2d03:04:05 */
func parseRosUptime(v string) any {
	v = strings.TrimSpace(v)
	if v == "" {
		return nil
	}
	var total int64
	found := false
	num := ""
	flush := func(unit byte) {
		if num == "" {
			return
		}
		n, err := strconv.ParseInt(num, 10, 64)
		if err != nil {
			n = 0
		}
		switch unit {
		case 'w':
			total += n * 7 * 86400
		case 'd':
			total += n * 86400
		case 'h':
			total += n * 3600
		case 'm':
			total += n * 60
		case 's':
			total += n
		}
		found = true
		num = ""
	}
	for i := 0; i < len(v); i++ {
		c := v[i]
		if c >= '0' && c <= '9' {
			num += string(c)
			continue
		}
		if c == ':' && num != "" {
			n, _ := strconv.ParseInt(num, 10, 64)
			total += n * 3600
			num = ""
			parts := strings.Split(v[i+1:], ":")
			units := []int64{60, 1}
			for j := 0; j < len(parts) && j < 2; j++ {
				if x, err := strconv.ParseInt(strings.TrimSpace(parts[j]), 10, 64); err == nil {
					total += x * units[j]
				}
			}
			return total
		}
		flush(c)
	}
	if num != "" {
		flush('s')
	}
	if !found {
		return nil
	}
	return total
}

func fmtDuration(sec int) string {
	d := sec / 86400
	h := (sec % 86400) / 3600
	m := (sec % 3600) / 60
	s := sec % 60
	if d > 0 {
		return fmt.Sprintf("%dw%dd%02d:%02d:%02d", d/7, d%7, h, m, s)
	}
	return fmt.Sprintf("%02d:%02d:%02d", h, m, s)
}

func randFloat() float64 {
	return float64(time.Now().UnixNano()%1e6) / 1e6
}

func mapStringString(src map[string]any) map[string]string {
	out := make(map[string]string, len(src))
	for k, v := range src {
		out[k] = fmt.Sprint(v)
	}
	return out
}
