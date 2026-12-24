package dpi

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"
)

// 上网时长、工作时间效率、行为标签（参照深信服 AC 的“效率分析 / 风险洞察”，只用访问日志能看到的信息）。
// 时长按访问日志的时段计算：同一应用的重叠时段先合并，再和“工作时间”“深夜”窗口求交集；单次访问不足 1 分钟按 1 分钟算。

type Scenario struct {
	WorkDays string         `json:"work_days"`
	Work     [][2]string    `json:"work"`
	Leisure  []string       `json:"leisure"`
	Night    [2]string      `json:"night"`
	Limits   map[string]int `json:"limits"`
}

var scenarios = map[string]Scenario{
	"enterprise": {
		WorkDays: "12345",
		Work:     [][2]string{{"09:00", "12:00"}, {"13:30", "18:00"}},
		Leisure:  []string{"tv", "music", "short_video", "game", "mobile_game", "game_tool", "shopping"},
		Night:    [2]string{"00:00", "05:00"},
		Limits:   map[string]int{"screen": 0, "game": 0, "short_video": 0},
	},
	"home": {
		WorkDays: "12345",
		Work:     [][2]string{{"19:00", "21:00"}},
		Leisure:  []string{"tv", "music", "short_video", "game", "mobile_game", "game_tool", "shopping", "social"},
		Night:    [2]string{"22:00", "06:00"},
		Limits:   map[string]int{"screen": 3 * 3600, "game": 3600, "short_video": 3600},
	},
}

var jobApps = map[string]bool{"jobs": true, "linkedin": true, "maimai": true}

// 指标用的“键”：大类或小类 ID；这两个跨了维盟的大类，单独列出包含哪些小类
var keyCats = map[string]map[string]bool{
	"game":  {"game": true, "console_game": true, "mobile_game": true, "game_tool": true},
	"media": {"video": true, "live": true, "short_video": true, "music": true},
}

type tagRule struct {
	id, basis string
	mid, high int64
}

// 行为标签：
//
//	work:<大类或分类>  工作 / 学习时间内的时长（秒）；work:leisure 为所有娱乐应用
//	study_leisure 仅对用途设为「学习」的成员组生效，按独立学习时段 study_by_day 计算
//	days:<指标>        超过当日上限的天数（screen 屏幕时间、game 游戏、short_video 短视频）
//	job / night / adult 为访问招聘网站 / 深夜上网超过 15 分钟 / 访问成人内容的天数
var tagRules = map[string][]tagRule{
	"enterprise": {
		{"job", "job", 2, 3},
		{"stock_work", "work:stock", 1800, 7200},
		{"game_work", "work:game", 1800, 7200},
		{"video_work", "work:media", 3600, 4 * 3600},
		{"shop_work", "work:shopping", 1800, 7200},
		{"late_night", "night", 3, 5},
	},
	"home": {
		{"adult", "adult", 1, 1},
		{"screen_over", "days:screen", 2, 4},
		{"game_over", "days:game", 2, 4},
		{"short_video_over", "days:short_video", 2, 4},
		{"late_night", "night", 1, 3},
		{"study_leisure", "work:leisure", 1800, 7200},
	},
}

// InsightConfig 分析设置（场景、工作 / 学习时间、上限、行为标签阈值）
type InsightConfig struct {
	Scenario   string                 `json:"scenario"`
	WorkDays   string                 `json:"work_days"`   // 兼容旧版：启用的星期（1=周一…7=周日），新界面用 WorkByDay
	Work       [][2]string            `json:"work"`        // 兼容旧版：所有启用日共用的时段
	WorkByDay  map[string][][2]string `json:"work_by_day"`  // 每天独立的多段时间；key 为 1-7，空数组表示该天不启用
	StudyByDay map[string][][2]string `json:"study_by_day"` // 学习时段（按天多段）；仅用途为「学习」的成员组参与 study_leisure 判定
	Leisure    []string               `json:"leisure"`
	Night      [2]string              `json:"night"`
	Limits     map[string]int         `json:"limits"`
	Thresholds map[string][2]int64    `json:"thresholds"` // 行为标签的中危/高危阈值：[mid, high]；天数类单位为天，秒数类单位为秒
}

// defaultWorkByDay 生成按天时段的默认值：工作日使用场景默认时段，周末留空。
func defaultWorkByDay(scn string) map[string][][2]string {
	s := scenarios[scn]
	out := map[string][][2]string{}
	for wd := 1; wd <= 7; wd++ {
		if strings.ContainsRune(s.WorkDays, rune('0'+wd)) {
			out[strconv.Itoa(wd)] = append([][2]string{}, s.Work...)
		} else {
			out[strconv.Itoa(wd)] = [][2]string{}
		}
	}
	return out
}

// defaultThresholds 取当前场景 tagRules 的中危/高危阈值，作为可编辑配置的默认值。
func defaultThresholds(scn string) map[string][2]int64 {
	out := map[string][2]int64{}
	rules := tagRules[scn]
	if rules == nil {
		rules = tagRules["home"]
	}
	for _, r := range rules {
		out[r.id] = [2]int64{r.mid, r.high}
	}
	return out
}

// hasStudyWindows 判断用户是否设置了至少一段学习时段。
func hasStudyWindows(cfg InsightConfig) bool {
	for _, rs := range cfg.StudyByDay {
		if len(rs) > 0 {
			return true
		}
	}
	return false
}

// studyConfig 生成「用途设为学习的成员组」所用分析配置：
// 用独立学习时段替代通用时段，并保留 study_leisure 标签；若未设置学习时段则不判定该标签。
func studyConfig(cfg InsightConfig) InsightConfig {
	out := cfg
	out.Thresholds = copyThresholds(cfg.Thresholds)
	if !hasStudyWindows(cfg) {
		delete(out.Thresholds, "study_leisure")
		return out
	}
	out.WorkByDay = cfg.StudyByDay
	out.WorkDays = ""
	out.Work = nil
	return out
}

// normalConfig 生成普通成员组所用分析配置：使用通用时段，且不判定 study_leisure。
func normalConfig(cfg InsightConfig) InsightConfig {
	out := cfg
	out.Thresholds = copyThresholds(cfg.Thresholds)
	delete(out.Thresholds, "study_leisure")
	return out
}

func defaultInsightConfig() InsightConfig {
	s := scenarios["home"]
	return InsightConfig{Scenario: "home", WorkDays: s.WorkDays, Work: s.Work, WorkByDay: defaultWorkByDay("home"),
		Leisure: s.Leisure, Night: s.Night, Limits: copyLimits(s.Limits), Thresholds: defaultThresholds("home")}
}

func copyLimits(m map[string]int) map[string]int {
	out := map[string]int{}
	for k, v := range m {
		out[k] = v
	}
	return out
}

func copyThresholds(m map[string][2]int64) map[string][2]int64 {
	out := map[string][2]int64{}
	for k, v := range m {
		out[k] = v
	}
	return out
}

// GetInsightConfig 读取并合并保存的分析设置
func (s *Service) GetInsightConfig() InsightConfig {
	cfg := defaultInsightConfig()
	raw, ok := s.DB.GetSetting("analysis")
	if !ok || raw == "" {
		return cfg
	}
	var saved InsightConfig
	if json.Unmarshal([]byte(raw), &saved) != nil {
		return cfg
	}
	scn := saved.Scenario
	if _, ok := scenarios[scn]; !ok {
		scn = "home"
	}
	base := scenarios[scn]
	cfg = InsightConfig{Scenario: scn, WorkDays: base.WorkDays, Work: base.Work, WorkByDay: defaultWorkByDay(scn),
		Leisure: base.Leisure, Night: base.Night, Limits: copyLimits(base.Limits), Thresholds: defaultThresholds(scn)}
	if saved.WorkDays != "" {
		cfg.WorkDays = saved.WorkDays
	}
	if saved.Work != nil {
		cfg.Work = saved.Work
	}
	if saved.WorkByDay != nil {
		cfg.WorkByDay = saved.WorkByDay
	}
	if saved.StudyByDay != nil {
		cfg.StudyByDay = saved.StudyByDay
	}
	if saved.Leisure != nil {
		cfg.Leisure = saved.Leisure
	}
	if saved.Night[0] != "" && saved.Night[1] != "" {
		cfg.Night = saved.Night
	}
	for k, v := range saved.Limits {
		if _, ok := cfg.Limits[k]; ok {
			cfg.Limits[k] = v
		}
	}
	for k, v := range saved.Thresholds {
		if _, ok := cfg.Thresholds[k]; ok {
			cfg.Thresholds[k] = v
		}
	}
	return cfg
}

// SetScenario 切换家庭/企业场景。只写 Scenario，清空其余自定义字段，
// 使 GetInsightConfig 回落到新场景的默认时段、休闲应用、时长上限与行为标签规则。
func (s *Service) SetScenario(scn string) error {
	if _, ok := scenarios[scn]; !ok {
		return fmt.Errorf("未知场景 %q", scn)
	}
	cfg := InsightConfig{Scenario: scn}
	b, err := json.Marshal(cfg)
	if err != nil {
		return err
	}
	return s.DB.PutSetting("analysis", string(b))
}

func hm(s string) (int, error) {
	parts := strings.SplitN(s, ":", 2)
	if len(parts) != 2 {
		return 0, fmt.Errorf("时间格式不正确：%s", s)
	}
	h, err1 := strconv.Atoi(parts[0])
	m, err2 := strconv.Atoi(parts[1])
	if err1 != nil || err2 != nil || h < 0 || h > 24 || m < 0 || m > 59 {
		return 0, fmt.Errorf("时间格式不正确：%s", s)
	}
	return h*3600 + m*60, nil
}

// CheckInsightConfig 校验并规范化分析设置，出错返回 error。只给了场景时，其余用该场景的默认值
func (s *Service) CheckInsightConfig(cfg InsightConfig) (InsightConfig, error) {
	scn := cfg.Scenario
	if _, ok := scenarios[scn]; !ok {
		scn = "home"
	}
	base := scenarios[scn]
	out := InsightConfig{Scenario: scn, Limits: copyLimits(base.Limits), Thresholds: defaultThresholds(scn), WorkByDay: defaultWorkByDay(scn)}
	// 行为标签中危/高危阈值：只接受当前场景已有的标签，mid <= high，上限防误填。
	for id, pair := range cfg.Thresholds {
		if _, ok := out.Thresholds[id]; !ok {
			continue
		}
		if pair[0] < 0 || pair[1] < pair[0] || pair[1] > 1000000 {
			return out, fmt.Errorf("标签 %s 的阈值无效：中危需不大于高危，且不超过 1000000", id)
		}
		out.Thresholds[id] = pair
	}
	lim := base.Limits
	for k, v := range cfg.Limits {
		if v < 0 {
			v = 0
		}
		out.Limits[k] = v
		if _, ok := lim[k]; !ok {
			delete(out.Limits, k)
		}
	}
	workDays := cfg.WorkDays
	if workDays == "" {
		workDays = base.WorkDays
	}
	seen := map[rune]bool{}
	var days []rune
	for _, r := range workDays {
		if r >= '1' && r <= '7' && !seen[r] {
			seen[r] = true
			days = append(days, r)
		}
	}
	sortRunes(days)
	out.WorkDays = string(days)
	work := cfg.Work
	if work == nil {
		work = base.Work
	}
	out.Work = nil
	for _, rng := range work {
		a, err1 := hm(rng[0])
		b, err2 := hm(rng[1])
		if err1 != nil || err2 != nil {
			return out, fmt.Errorf("工作时间段 %s–%s 无效", rng[0], rng[1])
		}
		if a >= b && rng[1] != "24:00" {
			return out, fmt.Errorf("工作时间段 %s–%s 无效", rng[0], rng[1])
		}
		out.Work = append(out.Work, rng)
	}
	// 按天多时段：校验 1-7 每天的多段时间；有值时反推兼容字段 work_days / work。
	if cfg.WorkByDay != nil {
		out.WorkByDay = map[string][][2]string{}
		var enabled []rune
		for wd := 1; wd <= 7; wd++ {
			key := strconv.Itoa(wd)
			ranges := cfg.WorkByDay[key]
			var clean [][2]string
			for _, rng := range ranges {
				a, err1 := hm(rng[0])
				b, err2 := hm(rng[1])
				if err1 != nil || err2 != nil || (a >= b && rng[1] != "24:00") {
					return out, fmt.Errorf("星期%d 时段 %s–%s 无效", wd, rng[0], rng[1])
				}
				clean = append(clean, rng)
			}
			out.WorkByDay[key] = clean
			if len(clean) > 0 {
				enabled = append(enabled, rune('0'+wd))
			}
		}
		sortRunes(enabled)
		out.WorkDays = string(enabled)
		// 兼容字段 work 取第一个启用日的时段，供旧逻辑使用。
		for _, r := range enabled {
			if len(out.WorkByDay[string(r)]) > 0 {
				out.Work = out.WorkByDay[string(r)]
				break
			}
		}
	}
	// 学习时段：与通用时段同格式，按天多段；仅用途设为「学习」的成员组使用。
	// 未设置（nil 或全空）时，学习组也不判定 study_leisure，避免误用通用时段产生假告警。
	if cfg.StudyByDay != nil {
		out.StudyByDay = map[string][][2]string{}
		for wd := 1; wd <= 7; wd++ {
			key := strconv.Itoa(wd)
			var clean [][2]string
			for _, rng := range cfg.StudyByDay[key] {
				a, err1 := hm(rng[0])
				b, err2 := hm(rng[1])
				if err1 != nil || err2 != nil || (a >= b && rng[1] != "24:00") {
					return out, fmt.Errorf("星期%d 学习时段 %s–%s 无效", wd, rng[0], rng[1])
				}
				clean = append(clean, rng)
			}
			out.StudyByDay[key] = clean
		}
	}
	cl := s.Classifier()
	leisure := cfg.Leisure
	if leisure == nil {
		leisure = base.Leisure
	}
	out.Leisure = nil
	for _, x := range leisure {
		if _, ok := cl.Groups()[x]; ok {
			out.Leisure = append(out.Leisure, x)
		} else if _, ok := cl.Categories()[x]; ok {
			out.Leisure = append(out.Leisure, x)
		}
	}
	out.Night = cfg.Night
	if out.Night[0] == "" || out.Night[1] == "" {
		out.Night = base.Night
	}
	if _, err := hm(out.Night[0]); err != nil {
		return out, err
	}
	if _, err := hm(out.Night[1]); err != nil {
		return out, err
	}
	return out, nil
}

func sortRunes(rs []rune) {
	for i := 1; i < len(rs); i++ {
		for j := i; j > 0 && rs[j] < rs[j-1]; j-- {
			rs[j], rs[j-1] = rs[j-1], rs[j]
		}
	}
}

// ---------------------------------------------------------------- 区间工具

type interval [2]int64

func mergeIntervals(iv []interval) []interval {
	if len(iv) == 0 {
		return nil
	}
	sorted := append([]interval{}, iv...)
	sortIntervals(sorted)
	out := []interval{}
	for _, x := range sorted {
		if len(out) > 0 && x[0] <= out[len(out)-1][1] {
			if x[1] > out[len(out)-1][1] {
				out[len(out)-1][1] = x[1]
			}
		} else {
			out = append(out, x)
		}
	}
	return out
}

func sortIntervals(iv []interval) {
	for i := 1; i < len(iv); i++ {
		for j := i; j > 0 && iv[j][0] < iv[j-1][0]; j-- {
			iv[j], iv[j-1] = iv[j-1], iv[j]
		}
	}
}

// overlap 两组各自不重叠、已排序的时段的交集长度
func overlap(merged, windows []interval) int64 {
	if len(merged) == 0 || len(windows) == 0 {
		return 0
	}
	var n int64
	j := 0
	for _, m := range merged {
		for j < len(windows) && windows[j][1] <= m[0] {
			j++
		}
		k := j
		for k < len(windows) && windows[k][0] < m[1] {
			lo := m[0]
			if windows[k][0] > lo {
				lo = windows[k][0]
			}
			hi := m[1]
			if windows[k][1] < hi {
				hi = windows[k][1]
			}
			n += hi - lo
			k++
		}
	}
	return n
}

func clipIntervals(w []interval, start, end int64) []interval {
	out := []interval{}
	for _, x := range w {
		s, e := x[0], x[1]
		if s < start {
			s = start
		}
		if e > end {
			e = end
		}
		if e > start && s < end {
			out = append(out, interval{s, e})
		}
	}
	return out
}

// dayList [start,end) 里每一天的 (零点, 次日零点, 星期 1-7)
func (e *Engine) dayList(start, end int64) [][3]int64 {
	var out [][3]int64
	d := e.svc.TU.DayBucket(start)
	for d < end {
		day, next, wd := e.svc.TU.DayInfo(d)
		out = append(out, [3]int64{day, next, int64(wd)})
		d = next
	}
	return out
}

// insightWindows (每天的时段, 工作时间时段, 深夜时段)，都裁剪到 [start, end)
func (e *Engine) insightWindows(start, end int64, cfg InsightConfig) ([][2]int64, []interval, []interval) {
	var days [][2]int64
	var work, night []interval
	ns, _ := hm(cfg.Night[0])
	ne, _ := hm(cfg.Night[1])
	for _, d := range e.dayList(start, end) {
		d0, d1, wd := d[0], d[1], d[2]
		days = append(days, [2]int64{max64(d0, start), min64(d1, end)})
		if len(cfg.WorkByDay) > 0 {
			// 每天独立的多段时间；key 为 1-7（周一…周日）。
			for _, rng := range cfg.WorkByDay[strconv.Itoa(int(wd))] {
				a, _ := hm(rng[0])
				b, _ := hm(rng[1])
				work = append(work, interval{d0 + int64(a), d0 + int64(b)})
			}
		} else if strings.ContainsRune(cfg.WorkDays, rune('0'+wd)) {
			for _, rng := range cfg.Work {
				a, _ := hm(rng[0])
				b, _ := hm(rng[1])
				work = append(work, interval{d0 + int64(a), d0 + int64(b)})
			}
		}
		if ns < ne {
			night = append(night, interval{d0 + int64(ns), d0 + int64(ne)})
		} else { // 跨午夜，例如 23:00–05:00
			night = append(night, interval{d0, d0 + int64(ne)}, interval{d0 + int64(ns), d1})
		}
	}
	return days, mergeIntervals(clipIntervals(work, start, end)), mergeIntervals(clipIntervals(night, start, end))
}

func max64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

func min64(a, b int64) int64 {
	if a < b {
		return a
	}
	return b
}

// InsightRow 一条访问日志（人员 / 终端洞察用）
type InsightRow struct {
	Host    string
	App     string
	TSStart int64
	TSEnd   int64
	Dest    string
}

// LoadInsightRows 访问日志：给 ts_start 加下界，走索引不扫全部保留期
func (e *Engine) LoadInsightRows(hosts []string, start, end int64) []InsightRow {
	return e.loadInsightRowsCtx(context.Background(), hosts, start, end)
}

// loadInsightRowsCtx 与 LoadInsightRows 相同，但使用请求上下文：
// 前端超时/取消后 SQLite 查询立即中断，不再占着连接排队。
func (e *Engine) loadInsightRowsCtx(ctx context.Context, hosts []string, start, end int64) []InsightRow {
	if hosts != nil && len(hosts) == 0 {
		return nil
	}
	q := `SELECT host, app, ts_start, ts_end, dest FROM access_log WHERE ts_start < ? AND ts_start >= ? AND ts_end >= ?`
	args := []interface{}{end, start - VisitMaxSpan, start}
	if hosts != nil {
		ph := strings.TrimSuffix(strings.Repeat("?,", len(hosts)), ",")
		q += " AND host IN (" + ph + ")"
		for _, h := range hosts {
			args = append(args, h)
		}
	}
	rows, err := e.svc.DB.DB().QueryContext(ctx, q, args...)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []InsightRow
	for rows.Next() {
		var r InsightRow
		if rows.Scan(&r.Host, &r.App, &r.TSStart, &r.TSEnd, &r.Dest) == nil {
			out = append(out, r)
		}
	}
	return out
}

func (e *Engine) isLeisure(app string, cfg InsightConfig) bool {
	cl := e.svc.Classifier()
	c := cl.AppInfo(app).Category
	for _, x := range cfg.Leisure {
		if x == c {
			return true
		}
	}
	g := cl.CategoryInfo(c).Group
	for _, x := range cfg.Leisure {
		if x == g {
			return true
		}
	}
	return false
}

func (e *Engine) inKey(app, key string) bool {
	cl := e.svc.Classifier()
	c := cl.AppInfo(app).Category
	if set, ok := keyCats[key]; ok {
		if set[c] {
			return true
		}
	}
	return cl.CategoryInfo(c).Group == key
}

// Analyze 一个人（或一台终端）的访问日志
func (e *Engine) Analyze(rows []InsightRow, start, end int64, cfg InsightConfig) map[string]interface{} {
	perApp := map[string][]interval{}
	jobDays := map[int64]bool{}
	for _, r := range rows {
		s := max64(r.TSStart, start)
		e2 := r.TSEnd
		if e2 < s+60 {
			e2 = s + 60
		}
		if e2 > end {
			e2 = end
		}
		if e2 > s {
			perApp[r.App] = append(perApp[r.App], interval{s, e2})
		}
	}
	days, work, night := e.insightWindows(start, end, cfg)
	dayStarts := make([]int64, len(days))
	for i, d := range days {
		dayStarts[i] = d[0]
	}
	merged := map[string][]interval{}
	var allIV, leisureIV []interval
	for a, iv := range perApp {
		m := mergeIntervals(iv)
		merged[a] = m
		allIV = append(allIV, m...)
		if e.isLeisure(a, cfg) {
			leisureIV = append(leisureIV, m...)
		}
	}
	allm := mergeIntervals(allIV)
	leisure := mergeIntervals(leisureIV)

	unionOf := func(pred func(string) bool) []interval {
		var iv []interval
		for a, m := range merged {
			if pred(a) {
				iv = append(iv, m...)
			}
		}
		return mergeIntervals(iv)
	}

	for a := range merged {
		if jobApps[a] {
			for _, iv := range merged[a] {
				idx := lowerBound(dayStarts, iv[0]+1) - 1
				jobDays[int64(idx)] = true
			}
		}
	}

	gameU := unionOf(func(a string) bool { return e.inKey(a, "game") })
	svU := unionOf(func(a string) bool { return e.inKey(a, "short_video") })
	adultU := unionOf(func(a string) bool { return e.inKey(a, "adult") })

	var outDays []map[string]interface{}
	var lateDays, adultDays int64
	over := map[string]int64{"screen": 0, "game": 0, "short_video": 0}
	for _, d := range days {
		d0, d1 := d[0], d[1]
		var w, n []interval
		for _, x := range work {
			if x[0] < d1 && x[1] > d0 {
				w = append(w, interval{max64(x[0], d0), min64(x[1], d1)})
			}
		}
		for _, x := range night {
			if x[0] < d1 && x[1] > d0 {
				n = append(n, interval{max64(x[0], d0), min64(x[1], d1)})
			}
		}
		nsec := overlap(allm, n)
		if nsec >= 900 {
			lateDays++
		}
		day := map[string]interface{}{"ts": d0, "online": overlap(allm, []interval{{d0, d1}}),
			"work": overlap(allm, w), "leisure_work": overlap(leisure, w), "night": nsec,
			"game": overlap(gameU, []interval{{d0, d1}}), "short_video": overlap(svU, []interval{{d0, d1}})}
		if overlap(adultU, []interval{{d0, d1}}) > 0 {
			adultDays++
		}
		for _, f := range []struct{ key, field string }{{"screen", "online"}, {"game", "game"}, {"short_video", "short_video"}} {
			if lim := cfg.Limits[f.key]; lim > 0 && day[f.field].(int64) > int64(lim) {
				over[f.key]++
			}
		}
		outDays = append(outDays, day)
	}

	type appRow struct {
		meta    map[string]interface{}
		seconds int64
		workSec int64
		leisure bool
	}
	var apps []*appRow
	for a, m := range merged {
		var sec, workSec int64
		for _, iv := range m {
			sec += iv[1] - iv[0]
		}
		workSec = overlap(m, work)
		apps = append(apps, &appRow{e.AppMeta(a), sec, workSec, e.isLeisure(a, cfg)})
	}
	sortApps := func(rows []*appRow) {
		for i := 1; i < len(rows); i++ {
			for j := i; j > 0 && rows[j].seconds > rows[j-1].seconds; j-- {
				rows[j], rows[j-1] = rows[j-1], rows[j]
			}
		}
	}
	sortApps(apps)
	limit := len(apps)
	if limit > 40 {
		limit = 40
	}
	appsOut := make([]map[string]interface{}, 0, limit)
	for _, a := range apps[:limit] {
		m := map[string]interface{}{}
		for k, v := range a.meta {
			m[k] = v
		}
		m["seconds"], m["work_seconds"], m["leisure"] = a.seconds, a.workSec, a.leisure
		appsOut = append(appsOut, m)
	}

	workOnline := overlap(allm, work)
	leisureWork := overlap(leisure, work)

	workSecs := func(key string) int64 {
		if key == "leisure" {
			return leisureWork
		}
		return overlap(unionOf(func(a string) bool { return e.inKey(a, key) }), work)
	}
	topApps := func(key string, n int, field string) []*appRow {
		var hit []*appRow
		for _, a := range apps {
			if key == "leisure" {
				if a.leisure {
					hit = append(hit, a)
				}
			} else if set, ok := keyCats[key]; ok {
				if set[a.meta["category"].(string)] || a.meta["group"].(string) == key {
					hit = append(hit, a)
				}
			} else if a.meta["category"].(string) == key || a.meta["group"].(string) == key {
				hit = append(hit, a)
			}
		}
		for i := 1; i < len(hit); i++ {
			for j := i; j > 0; j-- {
				a, b := hit[j-1], hit[j]
				va, vb := a.seconds, b.seconds
				if field == "work_seconds" {
					va, vb = a.workSec, b.workSec
				}
				if vb > va {
					hit[j], hit[j-1] = hit[j-1], hit[j]
				}
			}
		}
		if len(hit) > n {
			hit = hit[:n]
		}
		return hit
	}

	var tags []map[string]interface{}
	rules := tagRules[cfg.Scenario]
	if rules == nil {
		rules = tagRules["home"]
	}
	for _, rule := range rules {
		// 自定义阈值覆盖代码默认值（rule 为值拷贝，不影响全局 tagRules）。
		if pair, ok := cfg.Thresholds[rule.id]; ok {
			rule.mid, rule.high = pair[0], pair[1]
		}
		var v int64
		var unit string
		var ev []*appRow
		switch {
		case rule.basis == "job":
			unit = "days"
			v = int64(len(jobDays))
			for _, a := range apps {
				if jobApps[a.meta["id"].(string)] && len(ev) < 3 {
					ev = append(ev, a)
				}
			}
		case rule.basis == "night":
			unit, v = "days", lateDays
		case rule.basis == "adult":
			unit, v = "days", adultDays
			ev = topApps("adult", 3, "seconds")
		case strings.HasPrefix(rule.basis, "days:"):
			k := rule.basis[5:]
			lim := cfg.Limits[k]
			if lim <= 0 {
				continue
			}
			unit, v = "days", over[k]
			appsKey := map[string]string{"screen": "leisure", "game": "game", "short_video": "short_video"}[k]
			ev = topApps(appsKey, 3, "seconds")
		default:
			key := rule.basis
			if i := strings.IndexByte(key, ':'); i >= 0 {
				key = key[i+1:]
			}
			unit, v = "seconds", workSecs(key)
			ev = topApps(key, 3, "work_seconds")
		}
		if v < rule.mid {
			continue
		}
		level := "mid"
		if v >= rule.high {
			level = "high"
		}
		evOut := make([]map[string]interface{}, 0, len(ev))
		for _, a := range ev {
			sec := a.seconds
			if unit == "seconds" {
				sec = a.workSec
			}
			evOut = append(evOut, map[string]interface{}{"id": a.meta["id"], "name": a.meta["name"],
				"name_en": a.meta["name_en"], "category": a.meta["category"], "seconds": sec})
		}
		var lim interface{}
		if strings.HasPrefix(rule.basis, "days:") {
			lim = cfg.Limits[rule.basis[5:]]
		}
		tags = append(tags, map[string]interface{}{"id": rule.id, "level": level, "value": v, "unit": unit,
			"apps": evOut, "limit": lim})
	}

	var online int64
	for _, iv := range allm {
		online += iv[1] - iv[0]
	}
	var eff interface{}
	if workOnline > 0 {
		eff = 1 - float64(leisureWork)/float64(workOnline)
	}
	var gameTotal, svTotal int64
	for _, d := range outDays {
		gameTotal += d["game"].(int64)
		svTotal += d["short_video"].(int64)
	}
	if appsOut == nil {
		appsOut = []map[string]interface{}{}
	}
	if outDays == nil {
		outDays = []map[string]interface{}{}
	}
	if tags == nil {
		tags = []map[string]interface{}{}
	}
	return map[string]interface{}{
		"start": start, "end": end, "online": online, "work_online": workOnline, "leisure_work": leisureWork,
		"night": overlap(allm, night), "efficiency": eff, "game": gameTotal, "short_video": svTotal,
		"days": outDays, "apps": appsOut, "tags": tags,
	}
}

func lowerBound(xs []int64, x int64) int {
	lo, hi := 0, len(xs)
	for lo < hi {
		mid := (lo + hi) / 2
		if xs[mid] < x {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	return lo
}

// ---------------------------------------------------------------- 缓存

type insightKey struct {
	hosts string
	start int64
	end   int64
	cfg   string
}

type insightCacheEntry struct {
	t time.Time
	v map[string]interface{}
}

var insightCacheMu sync.Mutex
var insightCache = map[string]insightCacheEntry{}

func insightCacheKey(e *Engine, hosts []string, start, end int64, cfg InsightConfig) string {
	cfgJSON, _ := json.Marshal(cfg)
	hs := append([]string{}, hosts...)
	sortStrings(hs)
	return fmt.Sprintf("%s|%d|%d|%s", strings.Join(hs, ","), start, end, string(cfgJSON))
}

func sortStrings(xs []string) {
	for i := 1; i < len(xs); i++ {
		for j := i; j > 0 && xs[j] < xs[j-1]; j-- {
			xs[j], xs[j-1] = xs[j-1], xs[j]
		}
	}
}

// AnalyzeHosts 带缓存（2 分钟）的 Analyze
func (e *Engine) AnalyzeHosts(hosts []string, start, end int64, cfg *InsightConfig) map[string]interface{} {
	c := cfg
	if c == nil {
		cc := e.svc.GetInsightConfig()
		c = &cc
	}
	key := insightCacheKey(e, hosts, start, end, *c)
	insightCacheMu.Lock()
	if hit, ok := insightCache[key]; ok && time.Since(hit.t) < 120*time.Second {
		insightCacheMu.Unlock()
		return hit.v
	}
	insightCacheMu.Unlock()
	res := e.Analyze(e.LoadInsightRows(hosts, start, end), start, end, *c)
	insightCacheMu.Lock()
	if len(insightCache) > 500 {
		insightCache = map[string]insightCacheEntry{}
	}
	insightCache[key] = insightCacheEntry{time.Now(), res}
	insightCacheMu.Unlock()
	return res
}

// AnalyzeMany groups: {主体 id: [host...]}，一次查出所有访问日志再分组计算（人员列表用）。
// rows：调用方已经查出的更大区间的访问日志（如 today + last7 共用一次查询），这里裁到本区间
func (e *Engine) AnalyzeMany(groups map[string][]string, start, end int64, cfg *InsightConfig, rows []InsightRow) map[string]map[string]interface{} {
	var all []string
	for _, hs := range groups {
		all = append(all, hs...)
	}
	sortStrings(all)
	c := cfg
	if c == nil {
		cc := e.svc.GetInsightConfig()
		c = &cc
	}
	keyParts := []string{}
	for _, k := range sortedKeys(groups) {
		hs := append([]string{}, groups[k]...)
		sortStrings(hs)
		keyParts = append(keyParts, k+":"+strings.Join(hs, ","))
	}
	cfgJSON, _ := json.Marshal(c)
	key := "many|" + strings.Join(keyParts, "|") + fmt.Sprintf("|%d|%d|", start, end) + string(cfgJSON)
	insightCacheMu.Lock()
	if hit, ok := insightCache[key]; ok && time.Since(hit.t) < 120*time.Second {
		insightCacheMu.Unlock()
		out := map[string]map[string]interface{}{}
		for k, v := range hit.v {
			out[k] = v.(map[string]interface{})
		}
		return out
	}
	insightCacheMu.Unlock()
	if rows == nil {
		rows = e.LoadInsightRows(all, start, end)
	} else {
		var filtered []InsightRow
		for _, r := range rows {
			if r.TSStart < end && r.TSEnd >= start {
				filtered = append(filtered, r)
			}
		}
		rows = filtered
	}
	byHost := map[string][]InsightRow{}
	for _, r := range rows {
		byHost[r.Host] = append(byHost[r.Host], r)
	}
	res := map[string]map[string]interface{}{}
	for k, hs := range groups {
		var rr []InsightRow
		for _, h := range hs {
			rr = append(rr, byHost[h]...)
		}
		res[k] = e.Analyze(rr, start, end, *c)
	}
	insightCacheMu.Lock()
	insightCache[key] = insightCacheEntry{time.Now(), toIfaceMap(res)}
	insightCacheMu.Unlock()
	return res
}

func toIfaceMap(m map[string]map[string]interface{}) map[string]interface{} {
	out := map[string]interface{}{}
	for k, v := range m {
		out[k] = v
	}
	return out
}

func sortedKeys(m map[string][]string) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sortStrings(out)
	return out
}

// LoadInsightRowsMulti 多个统计区间共用一次查询（人员列表 today + last7 两个区间嵌套）
func (e *Engine) LoadInsightRowsMulti(ctx context.Context, hosts []string, ranges [][2]int64) []InsightRow {
	start := ranges[0][0]
	end := ranges[0][1]
	for _, r := range ranges[1:] {
		if r[0] < start {
			start = r[0]
		}
		if r[1] > end {
			end = r[1]
		}
	}
	return e.loadInsightRowsCtx(ctx, hosts, start, end)
}

// ClearInsightCache 规则 / 设置变动时清空
func ClearInsightCache() {
	insightCacheMu.Lock()
	insightCache = map[string]insightCacheEntry{}
	insightCacheMu.Unlock()
	clearRulesStatsCache()
	clearLibUnionCache()
	// 后台重算 / 识别库自动更新走这里（不经 HTTP 写操作），同步清空统计响应快照
	InvalidateRespCache()
}
