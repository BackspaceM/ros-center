package dpi

import (
	"context"
	"sort"
	"strconv"
	"time"
)

// 成员行为标签的后端定时推送扫描。
//
// 背景：high 级行为标签（深夜上网 / 屏幕超时 / 求职倾向等）此前只在
// apiPeopleList（上网行为 → 人员页）被打开时才计算并回调推送，导致不打开页面
// 就永远没有通知。本文件把这套计算搬到后端定时执行，无需任何页面在线。
//
// 与页面即时推送共存：两边都走 emitHighMemberTags，同一标签的 key 稳定
// （kind|成员名），由通知侧的 notify_sent 表跨进程去重，不会重复刷屏。
// 渠道暂时不可用时由通知侧 attempt/dedup 机制抑制刷屏，配置修好后下一轮自动补推。

const (
	// memberTagScanFirstDelay 启动后首次扫描的延迟。给洞察数据/人员快照留出加载时间，
	// 避免刚启动数据未采够就推一批不准确的标签。
	memberTagScanFirstDelay = 2 * time.Minute
	// memberTagScanInterval 定时扫描间隔。行为标签是近 7 天累计的慢变指标，
	// 10 分钟足以覆盖，又不会因频繁全量计算拖累资源（承接此前的内存/CPU 治理）。
	memberTagScanInterval = 10 * time.Minute
)

// memberTagLoop 在后端周期性地重算成员行为标签并推送，完全脱离前端页面访问。
func (s *Service) memberTagLoop() {
	defer s.wg.Done()
	select {
	case <-s.stop:
		return
	case <-time.After(memberTagScanFirstDelay):
	}
	s.emitHighMemberTags()

	t := time.NewTicker(memberTagScanInterval)
	defer t.Stop()
	for {
		select {
		case <-s.stop:
			return
		case <-t.C:
			s.emitHighMemberTags()
		}
	}
}

// emitHighMemberTags 计算 last7 窗口内所有成员/员工的高等级行为标签，
// 逐个通过 OnMemberTag 回调推送。页面 handler 与后端定时器共用此入口，
// 保证计算口径（窗口、等级阈值、文案单位）完全一致。
//
// 计算逻辑与 apiPeopleList 中的 week 分析保持一致：按人员分组设备 →
// LoadInsightRowsMulti → AnalyzeMany(last7) → 取 tags 中 level=high 的项。
func (s *Service) emitHighMemberTags() {
	if s.OnMemberTag == nil {
		return
	}
	cfg := s.GetInsightConfig()
	sc := normScene(cfg.Scenario)
	snap, err := s.DB.LoadPeople(sc)
	if err != nil || len(snap.People) == 0 {
		return
	}

	groups := make(map[string][]string, len(snap.People))
	for pid := range snap.People {
		groups[strconv.FormatInt(pid, 10)] = []string{}
	}
	for host, pid := range snap.Dev {
		k := strconv.FormatInt(pid, 10)
		groups[k] = append(groups[k], host)
	}
	allHosts := make([]string, 0)
	for _, hs := range groups {
		sort.Strings(hs)
		allHosts = append(allHosts, hs...)
	}
	sort.Strings(allHosts)

	w0, w1 := s.Bounds("last7")
	var insRows []InsightRow
	if len(allHosts) > 0 {
		insRows = s.Eng.LoadInsightRowsMulti(context.Background(), allHosts, [][2]int64{{w0, w1}})
	}
	/* 与 apiPeopleList 一致：仅家庭场景且用途设为「学习」的成员组按独立学习时段判定 study_leisure。 */
	studyGroups, normalGroups := map[string][]string{}, map[string][]string{}
	for pid, p := range snap.People {
		k := strconv.FormatInt(pid, 10)
		if sc == "home" && snap.DeptKinds[p.DeptID] == "study" {
			studyGroups[k] = groups[k]
		} else {
			normalGroups[k] = groups[k]
		}
	}
	week := map[string]map[string]interface{}{}
	if len(normalGroups) > 0 {
		nc := normalConfig(cfg)
		for k, v := range s.Eng.AnalyzeMany(normalGroups, w0, w1, &nc, insRows) {
			week[k] = v
		}
	}
	if len(studyGroups) > 0 {
		scfg := studyConfig(cfg)
		for k, v := range s.Eng.AnalyzeMany(studyGroups, w0, w1, &scfg, insRows) {
			week[k] = v
		}
	}

	for pid, p := range snap.People {
		wk := week[strconv.FormatInt(pid, 10)]
		tags, ok := wk["tags"].([]map[string]interface{})
		if !ok {
			continue
		}
		for _, tag := range tags {
			if tag["level"] != "high" {
				continue
			}
			sub, _ := tag["id"].(string)
			if sub == "" {
				continue
			}
			var val int64
			switch v := tag["value"].(type) {
			case int64:
				val = v
			case int:
				val = int64(v)
			case float64:
				val = int64(v)
			}
			unit, _ := tag["unit"].(string)
			s.OnMemberTag(cfg.Scenario, p.Name, sub, "high", val, unit)
		}
	}
}
