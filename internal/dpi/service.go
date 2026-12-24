package dpi

import (
	"encoding/json"
	"fmt"
	"log"
	"net"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Service 把 DPI 的存储、识别器、采集引擎、旁路代理和定时任务组装在一起，
// 由 ros-center 主程序在 DATA_DIR 下创建并随进程启停（单容器内的原生实现）。

const (
	ipfixPort = 2055
	tzspPort  = 37008

	defaultLAN    = "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fd00::/8"
	defaultFakeIP = "198.18.0.0/15,fc00::/18"
)

type Service struct {
	DataDir string
	DB      *Store
	TU      *TimeUtil
	Asn     *AsnDB
	Eng     *Engine
	Proxy   *ProxyPoller

	cls atomic.Pointer[Classifier]

	// EnsureRouter 由 api.Server 注入：把 RouterOS 侧流量采集配置（traffic-flow +
	// IPFIX 目标 + DNS/SNI 嗅探规则）按目标地址幂等地创建好，返回本次实际执行的变更列表。
	EnsureRouter func(dst string) ([]string, error)

	// LANIP 由桌面版注入：返回本机局域网 IPv4。浏览器用 127.0.0.1 访问本机服务时，
	// 不能把回环地址当成采集端写进 RouterOS，改用此地址作为实际采集目标。
	LANIP func() string

	// OnMemberTag 由 api.Server 注入：洞察算出成员/员工的高风险行为标签后回调，
	// 直推到外部通知渠道（不依赖前端铃铛在线）。scene=home|enterprise，level=mid|high。
	// 回调应自行异步处理，避免拖慢 people 接口。
	OnMemberTag func(scene, member, subType, level string, value int64, unit string)

	routerSetupMu      sync.Mutex
	routerSetupDoneDst string

	started    atomic.Bool
	stop       chan struct{}
	stopOnce   sync.Once
	wg         sync.WaitGroup
	compactReq chan struct{} // 压缩请求信号（容量 1，合并重复请求），由 flushLoop 串行处理
	cleanReq   chan struct{} // 保留期修改后的立即清理请求，同样由 flushLoop 串行处理
}

func Open(dataDir string) (*Service, error) {
	// 历史版本把 ASN 文件直接放在数据根目录，升级时平滑移入 libraries/asn/。
	migrateAsnFile(dataDir)
	st, err := OpenStore(dataDir)
	if err != nil {
		return nil, err
	}
	// 旧库（auto_vacuum=none）启动时一次性转成 incremental 并完整 VACUUM 回收历史空闲页。
	// 此时服务尚未对外、无并发请求，VACUUM 拿独占锁安全；转换失败不阻断启动，下次再试。
	if converted, cerr := st.ConvertAutoVacuum(); cerr != nil {
		log.Printf("[dpi] auto_vacuum 转换失败（稍后重试）：%v", cerr)
	} else if converted {
		log.Printf("[dpi] 数据库已转为 auto_vacuum=INCREMENTAL 并完成一次完整 VACUUM")
	}
	s := &Service{DataDir: dataDir, DB: st, TU: NewTimeUtil("Asia/Shanghai"), Asn: NewAsnDB(),
		compactReq: make(chan struct{}, 1), cleanReq: make(chan struct{}, 1)}
	// 识别库源目录从数字 ID 改为「作者-仓库名-ID」，升级时搬迁旧目录。
	s.migrateLibDirs()
	s.Asn.Load(asnPath(dataDir))
	SetAsnLookup(s.Asn.Lookup)
	rules, err := st.ListRules()
	if err != nil {
		st.Close()
		return nil, err
	}
	libs, err := st.EnabledLibEntries()
	if err != nil {
		st.Close()
		return nil, err
	}
	order, libNames := s.libPriorityOrder()
	cl, err := NewClassifier(rules, libs, s.Asn, order, libNames)
	if err != nil {
		st.Close()
		return nil, err
	}
	s.applyAppAliases(cl)
	s.cls.Store(cl)
	// 与 ros-dpi 对齐：默认补齐 bm7 / hagezi / UT1；已有同仓库来源时不重复添加。
	s.seedDefaultLibs()
	s.Eng = NewEngine(s)
	s.Proxy = NewProxyPoller(s.Eng)
	s.Eng.SetLAN(s.settingOr("lan_cidrs", defaultLAN), s.settingOr("fakeip_cidrs", defaultFakeIP),
		s.settingOr("collector_allowed", ""))
	s.Eng.SetWANExclude(splitList(s.settingOr("wan_exclude", "")))
	s.applyProxy()
	return s, nil
}

func (s *Service) settingOr(key, def string) string {
	if v, ok := s.DB.GetSetting(key); ok && v != "" {
		return v
	}
	return def
}

// SetWANExclude 持久化 RouterOS 侧检测到的 WAN 口地址，并交给引擎从终端统计中排除
func (s *Service) SetWANExclude(ips []string) {
	var clean []string
	seen := map[string]bool{}
	for _, ip := range ips {
		if ip = strings.TrimSpace(ip); ip != "" && !seen[ip] {
			seen[ip] = true
			clean = append(clean, ip)
		}
	}
	sort.Strings(clean)
	cur := splitList(s.settingOr("wan_exclude", ""))
	sort.Strings(cur)
	if strings.Join(clean, ",") != strings.Join(cur, ",") {
		if err := s.DB.PutSetting("wan_exclude", strings.Join(clean, ",")); err != nil {
			log.Printf("[dpi] 保存 WAN 地址排除表失败：%v", err)
		}
	}
	s.Eng.SetWANExclude(clean)
}

func (s *Service) Classifier() *Classifier { return s.cls.Load() }

// applyAppAliases 应用用户自定义应用名（app_aliases: {"app_id":"显示名"}），
// 直接覆盖识别器内应用的 Name，支持中文改名；为空则跳过。
func (s *Service) applyAppAliases(cl *Classifier) {
	raw := s.settingOr("app_aliases", "")
	if raw == "" || cl == nil {
		return
	}
	var aliases map[string]string
	if err := json.Unmarshal([]byte(raw), &aliases); err != nil || len(aliases) == 0 {
		return
	}
	for id, name := range aliases {
		name = strings.TrimSpace(name)
		if name == "" {
			continue
		}
		if a, ok := cl.apps[id]; ok {
			a.Name = name
		}
	}
}

// Bounds 返回统计区间 [start, end)；未知区间按今天处理
func (s *Service) Bounds(rng string) (int64, int64) {
	if !s.TU.ValidRange(rng) {
		rng = "today"
	}
	return s.TU.RangeBounds(rng, time.Now().Unix())
}

// ReloadClassifier 规则 / 识别库变化后重建识别器（原子换指针，进行中的请求不受影响）
func (s *Service) ReloadClassifier() error {
	rules, err := s.DB.ListRules()
	if err != nil {
		return err
	}
	libs, err := s.DB.EnabledLibEntries()
	if err != nil {
		return err
	}
	order, libNames := s.libPriorityOrder()
	cl, err := NewClassifier(rules, libs, s.Asn, order, libNames)
	if err != nil {
		return err
	}
	s.applyAppAliases(cl)
	s.cls.Store(cl)
	ClearInsightCache()
	return nil
}

// libPriorityOrder 读取并规范化识别库优先级（token：custom / lib:<id>），
// 同时返回 token → 库名称映射，用于应用来源标注。
func (s *Service) libPriorityOrder() ([]string, map[string]string) {
	list, err := s.DB.ListLibSources()
	if err != nil {
		list = nil
	}
	ids := make([]int64, 0, len(list))
	names := map[string]string{}
	for _, r := range list {
		ids = append(ids, r.ID)
		names["lib:"+strconv.FormatInt(r.ID, 10)] = r.Name
	}
	return normalizeLibPriority(s.settingOr("lib_priority", ""), ids), names
}

// normalizeLibPriority 规范化优先级列表：custom / 各识别库都参与排序，
// 全部可自由调整。保留已保存顺序中合法的 token；缺失的按默认补齐：
// 自定义规则第 1、其余识别库按下载先后（id 升序 = 先下载的在前）。
func normalizeLibPriority(raw string, ids []int64) []string {
	valid := map[string]bool{"custom": true}
	for _, id := range ids {
		valid["lib:"+strconv.FormatInt(id, 10)] = true
	}
	seen := map[string]bool{}
	var out []string
	for _, tok := range strings.Split(raw, ",") {
		tok = strings.TrimSpace(tok)
		if tok == "" || seen[tok] || !valid[tok] {
			continue
		}
		seen[tok] = true
		out = append(out, tok)
	}
	// 默认：custom → 识别库（按下载先后，id 升序）
	defaults := []string{"custom"}
	sorted := append([]int64(nil), ids...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i] < sorted[j] })
	for _, id := range sorted {
		defaults = append(defaults, "lib:"+strconv.FormatInt(id, 10))
	}
	for _, tok := range defaults {
		if !seen[tok] {
			seen[tok] = true
			out = append(out, tok)
		}
	}
	// 已停用/删除的历史 token 已在 valid 过滤时丢弃，这里 out 即最终顺序
	return out
}

// ---------------------------------------------------------------- 设置

func (s *Service) applyProxy() {
	url := s.settingOr("singbox_url", "")
	secret := s.settingOr("singbox_secret", "")
	s.Proxy.Configure(url, secret)
	ips := splitList(s.settingOr("proxy_ips", ""))
	if len(ips) == 0 {
		if h := s.Proxy.HostIP(); h != "" {
			ips = []string{h}
		}
	}
	s.Eng.SetProxy(ips, s.Proxy.Enabled())
}

func splitList(text string) []string {
	var out []string
	for _, part := range strings.FieldsFunc(text, func(r rune) bool {
		return r == ',' || r == '\n' || r == ' ' || r == '\t'
	}) {
		if part = strings.TrimSpace(part); part != "" {
			out = append(out, part)
		}
	}
	return out
}

// RouterAutoSetupEnabled 控制本实例是否自动向 RouterOS 下发 IPFIX/TZSP 采集配置。
// 默认开启；多 ros-center 实例共存时只应保留主采集实例开启，避免嗅探规则互相覆盖。
func (s *Service) RouterAutoSetupEnabled() bool {
	v := strings.ToLower(strings.TrimSpace(s.settingOr("router_auto_setup", "1")))
	return v != "0" && v != "false" && v != "off"
}

// SettingsView 管理页读的配置：端口 + 数据保留期 + mihomo 集成（不含密钥本身）+ 上网行为分析与标签阈值
func (s *Service) SettingsView() map[string]interface{} {
	url := s.settingOr("singbox_url", "")
	rt := s.DB.Retention()
	insight := s.GetInsightConfig()
	return map[string]interface{}{
		"ports":           map[string]interface{}{"http": 0, "ipfix": ipfixPort, "tzsp": tzspPort},
		"routerAutoSetup": s.RouterAutoSetupEnabled(),
		"scenario":        insight.Scenario,
		"insight":         insight,
		"retention": map[string]int{
			"hour": rt.Hour, "day": rt.Day,
			"domain": rt.Domain, "log": rt.Log, "unmatched": rt.Unmatched,
		},
		"integrations": map[string]interface{}{
			"singbox_url": url,
			"has_secret":  s.settingOr("singbox_secret", "") != "",
			"proxy_ips":   s.settingOr("proxy_ips", ""),
			"proxy_auto":  hostIPOf(url),
		},
	}
}

// SaveSettings 更新数据保留期、mihomo 集成（地址 / 密钥 / 代理主机 IP）、上网行为设置和可选 LAN 网段，返回最新视图
func (s *Service) SaveSettings(body map[string]interface{}) (map[string]interface{}, error) {
	if v, ok := body["routerAutoSetup"]; ok {
		on := true
		switch x := v.(type) {
		case bool:
			on = x
		case string:
			t := strings.ToLower(strings.TrimSpace(x))
			on = t == "" || t == "1" || t == "true" || t == "on"
		case nil:
		default:
			on = fmt.Sprint(v) != "0" && !strings.EqualFold(fmt.Sprint(v), "false")
		}
		val := "0"
		if on {
			val = "1"
		}
		if err := s.DB.PutSetting("router_auto_setup", val); err != nil {
			return nil, err
		}
	}
	// 上网行为设置（时段 / 上限 / 标签阈值）整包提交时，只写 analysis；
	// 顶部场景切换按钮仍提交单独的 scenario，此时回落到新场景默认值。
	insightHandled := false
	if raw, ok := body["insight"]; ok {
		b, err := json.Marshal(raw)
		if err != nil {
			return nil, fmt.Errorf("上网行为设置格式不正确")
		}
		var cfg InsightConfig
		if json.Unmarshal(b, &cfg) != nil {
			return nil, fmt.Errorf("上网行为设置格式不正确")
		}
		checked, err := s.CheckInsightConfig(cfg)
		if err != nil {
			return nil, err
		}
		out, err := json.Marshal(checked)
		if err != nil {
			return nil, err
		}
		if err := s.DB.PutSetting("analysis", string(out)); err != nil {
			return nil, err
		}
		insightHandled = true
	}
	if !insightHandled {
		if scn, ok := body["scenario"].(string); ok && scn != "" {
			if err := s.SetScenario(scn); err != nil {
				return nil, err
			}
		}
	}
	if raw, ok := body["retention"]; ok {
		m, ok := raw.(map[string]interface{})
		if !ok {
			return nil, fmt.Errorf("保留期格式不正确")
		}
		rt := s.DB.Retention()
		fields := map[string]*int{
			"hour": &rt.Hour, "day": &rt.Day,
			"domain": &rt.Domain, "log": &rt.Log, "unmatched": &rt.Unmatched,
		}
		for k, dst := range fields {
			v, exists := m[k]
			if !exists {
				continue
			}
			n, isNum := v.(float64)
			if !isNum || n != float64(int(n)) || int(n) < 1 || int(n) > 3650 {
				return nil, fmt.Errorf("保留天数需为 1-3650 的整数")
			}
			*dst = int(n)
		}
		if err := s.DB.SaveRetention(rt); err != nil {
			return nil, err
		}
		s.requestCleanup()
	}
	proxyChanged := false
	if v, ok := body["singbox_url"].(string); ok {
		v = strings.TrimSpace(v)
		if v != "" && !strings.HasPrefix(v, "http://") && !strings.HasPrefix(v, "https://") {
			return nil, fmt.Errorf("地址要以 http:// 或 https:// 开头，例如 http://192.168.1.2:9090")
		}
		if err := s.DB.PutSetting("singbox_url", v); err != nil {
			return nil, err
		}
		proxyChanged = true
	}
	if v, ok := body["singbox_secret"].(string); ok {
		if v = strings.TrimSpace(v); v != "" {
			if err := s.DB.PutSetting("singbox_secret", v); err != nil {
				return nil, err
			}
			proxyChanged = true
		}
	}
	if v, ok := body["proxy_ips"].(string); ok {
		text := strings.Join(splitList(v), ",")
		if err := s.DB.PutSetting("proxy_ips", text); err != nil {
			return nil, err
		}
		proxyChanged = true
	}
	if v, ok := body["lan_cidrs"].(string); ok {
		text := strings.Join(splitList(v), ",")
		if text != "" {
			bad := 0
			for _, part := range strings.Split(text, ",") {
				if part == "" {
					continue
				}
				if len(parseCIDRs(part)) == 0 {
					bad++
				}
			}
			if bad > 0 {
				return nil, fmt.Errorf("无效网段：%s", text)
			}
		}
		if err := s.DB.PutSetting("lan_cidrs", text); err != nil {
			return nil, err
		}
		if text == "" {
			text = defaultLAN
		}
		s.Eng.SetLAN(text, s.settingOr("fakeip_cidrs", defaultFakeIP), s.settingOr("collector_allowed", ""))
	}
	if proxyChanged {
		s.applyProxy()
	}
	return s.SettingsView(), nil
}

// ---------------------------------------------------------------- 启停

func (s *Service) Start() {
	if s.started.Swap(true) {
		return
	}
	s.stop = make(chan struct{})
	s.Eng.LoadState()
	s.Proxy.Configure(s.settingOr("singbox_url", ""), s.settingOr("singbox_secret", ""))
	s.listenUDP(ipfixPort, s.Eng.OnIPFIX)
	s.listenUDP(tzspPort, s.Eng.OnTZSP)

	s.wg.Add(1)
	go s.flushLoop()
	s.wg.Add(1)
	go s.asnLoop()
	s.wg.Add(1)
	go s.reclassLoop()
	s.wg.Add(1)
	go s.libAutoLoop()
	s.wg.Add(1)
	go s.memberTagLoop()
}

func (s *Service) listenUDP(port int, handle func([]byte, string)) {
	conn, err := net.ListenPacket("udp", fmt.Sprintf(":%d", port))
	if err != nil {
		conn, err = net.ListenPacket("udp4", fmt.Sprintf("0.0.0.0:%d", port))
	}
	if err != nil {
		log.Printf("[dpi] 监听 udp/%d 失败：%v", port, err)
		return
	}
	udp, ok := conn.(*net.UDPConn)
	if !ok {
		conn.Close()
		return
	}
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		<-s.stop
		udp.Close()
	}()
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		buf := make([]byte, 65535)
		for {
			n, addr, err := udp.ReadFromUDP(buf)
			if err != nil {
				select {
				case <-s.stop:
					return
				default:
					continue
				}
			}
			ip := ""
			if addr != nil {
				ip = addr.IP.String()
			}
			handle(buf[:n], ip)
		}
	}()
}

// compactDB 压缩数据库回收空闲页，失败只记日志、不影响主流程。
func (s *Service) compactDB() {
	if compacted, err := s.DB.Compact(); err != nil {
		log.Printf("[dpi] 压缩数据库失败：%v", err)
	} else if compacted {
		log.Printf("[dpi] 数据库压缩完成，已回收空闲页")
	}
}

// cleanupAndCompact 删除过期数据并回收磁盘：清理 → 截断 WAL →（空闲页足够时）VACUUM。
func (s *Service) cleanupAndCompact() {
	if err := s.DB.Cleanup(nil); err != nil {
		log.Printf("[dpi] 清理过期数据失败：%v", err)
	}
	// 删除释放的页即使不足压缩阈值，也要截断 WAL，避免 -wal 只增不减。
	s.DB.CheckpointWAL()
	s.compactDB()
}

// requestCleanup 请求后台立即清理一次过期数据（容量 1，合并重复请求）。
func (s *Service) requestCleanup() {
	select {
	case s.cleanReq <- struct{}{}:
	default:
	}
}

func (s *Service) flushLoop() {
	defer s.wg.Done()
	flush := time.NewTicker(5 * time.Second)
	mem := time.NewTicker(5 * time.Minute)
	clean := time.NewTicker(time.Hour)
	proxy := time.NewTicker(5 * time.Second)
	defer flush.Stop()
	defer mem.Stop()
	defer clean.Stop()
	defer proxy.Stop()
	for {
		select {
		case <-s.stop:
			return
		case <-flush.C:
			s.Eng.Flush(false)
		case <-proxy.C:
			s.Proxy.Poll()
		case <-mem.C:
			s.Eng.CleanupMemory()
			s.Eng.DNS.Purge(time.Now().Unix())
			s.Eng.Names.Purge(time.Now().Unix())
		case <-clean.C:
			s.cleanupAndCompact()
		case <-s.cleanReq:
			// 网页修改保留期后立即执行一次，无需等到下一个整点。
			s.cleanupAndCompact()
		case <-s.compactReq:
			// 删库 / 刷新库 / 重新识别后延迟触发的压缩请求，与小时任务共用同一 goroutine 串行执行。
			s.compactDB()
			// 大批量 UPDATE 提交后 -wal 常涨到峰值，压缩后顺手截断。
			s.DB.CheckpointWAL()
		}
	}
}

func (s *Service) asnLoop() {
	defer s.wg.Done()
	select {
	case <-s.stop:
		return
	case <-time.After(time.Minute):
	}
	s.Asn.UpdateFrom(s.DataDir, false, s.settingOr("asn_url", ""))
	t := time.NewTicker(6 * time.Hour)
	defer t.Stop()
	for {
		select {
		case <-s.stop:
			return
		case <-t.C:
			s.Asn.UpdateFrom(s.DataDir, false, s.settingOr("asn_url", ""))
		}
	}
}

func (s *Service) reclassLoop() {
	defer s.wg.Done()
	select {
	case <-s.stop:
		return
	case <-time.After(15 * time.Minute):
	}
	s.AutoReclassify()
	t := time.NewTicker(time.Hour)
	defer t.Stop()
	for {
		select {
		case <-s.stop:
			return
		case <-t.C:
			s.AutoReclassify()
		}
	}
}

func (s *Service) Close() {
	s.stopOnce.Do(func() {
		if s.stop != nil {
			close(s.stop)
		}
	})
	s.wg.Wait()
	if s.started.Load() {
		s.Eng.Flush(true)
	}
	s.DB.Close()
}
