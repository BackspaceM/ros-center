package api

import (
	"fmt"
	"os"
	"regexp"
	"strings"
	"time"
)

/*
审计事件后端推送扫描器。
审计事件落盘在 SQLite(auth_events)，后端可独立读取，因此即使没有任何前端页面在线，
也能把新增的高等级审计事件按「通知 → 规则」推送到外部渠道。

与前端铃铛的分工：
- 前端仍负责铃铛展示与其他系统类事件（日志/链路/固件）的上报；
- 本扫描器独占 audit 类的外部推送，前端 dispatch 不再上报 audit:*，避免双重推送；
- 去重复用 notify.json 的 Sent 表，key 用稳定的 audit:<event_id>，重启后仍不重复。
*/

var (
	auditCriticalRe = regexp.MustCompile(`fail|error|deny|revoke|delete|disable|drop`)
	auditWarnRe     = regexp.MustCompile(`change|update|write|config|import|export|create|save`)
)

// startAuditNotifyScanner 启动审计推送扫描器：每 30 秒扫描一次，启动后立即扫一次。
// attempted 记录本进程内已尝试推送的 key（无论成败），避免渠道不可用时每轮刷屏重试；
// 成功推送由 SQLite 的 notify_sent 表跨进程去重。
// 配置发生变更（UI 保存）时 resetAuditAttempted 会清空该集合，使修好的渠道能立即重推。
func (s *Server) startAuditNotifyScanner() {
	go func() {
		s.scanAuditNotify()
		t := time.NewTicker(30 * time.Second)
		defer t.Stop()
		for range t.C {
			s.scanAuditNotify()
		}
	}()
}

// resetAuditAttempted 清空"已尝试"记忆，供配置保存后调用。
func (s *Server) resetAuditAttempted() {
	s.auditMu.Lock()
	s.auditAttempted = map[string]bool{}
	s.auditMu.Unlock()
}

func (s *Server) scanAuditNotify() {
	if s.cfg.DB == nil {
		return
	}
	d := s.loadNotify()
	// 没有任何启用渠道时不做无谓扫描
	enabled := 0
	for _, c := range d.Channels {
		if c.Enabled {
			enabled++
		}
	}
	if enabled == 0 {
		return
	}
	events, err := s.cfg.DB.ListEvents(100, 0)
	if err != nil || len(events) == 0 {
		return
	}
	out := make([]notifyEvent, 0)
	for _, e := range events {
		name := strings.ToLower(fmt.Sprint(e["event"]))
		var level string
		switch {
		case auditCriticalRe.MatchString(name):
			level = "critical"
		case auditWarnRe.MatchString(name):
			level = "warn"
		default:
			level = "info"
		}
		// 与铃铛口径一致：正常（info）审计事件不进入推送
		if level == "info" {
			continue
		}
		key := "audit:" + fmt.Sprint(e["id"])
		if s.cfg.DB != nil {
			if _, ok := s.cfg.DB.NotifySentHas(key); ok {
				continue
			}
		}
		s.auditMu.RLock()
		wasAttempted := s.auditAttempted[key]
		s.auditMu.RUnlock()
		if wasAttempted {
			continue
		}
		var ts int64
		switch n := e["ts"].(type) {
		case int64:
			ts = n
		case float64:
			ts = int64(n)
		}
		title := "审计事件 · " + fmt.Sprint(e["event"])
		text := strings.TrimSpace(fmt.Sprint(e["username"]) + " · " + fmt.Sprint(e["ip"]))
		if detail := strings.TrimSpace(fmt.Sprint(e["detail"])); detail != "" && detail != "<nil>" {
			text += " · " + detail
		}
		out = append(out, notifyEvent{Key: key, Kind: "audit", Level: level, Title: title, Text: text, TS: ts})
	}
	if len(out) == 0 {
		return
	}
	// 本进程内标记为已尝试：渠道不可用导致推送失败时，不再每轮重试刷屏
	s.auditMu.Lock()
	for _, ev := range out {
		s.auditAttempted[ev.Key] = true
	}
	s.auditMu.Unlock()
	pushed := s.dispatchNotifyEvents(&d, out)
	if pushed > 0 {
		fmt.Fprintf(os.Stderr, "[notify] audit scanner pushed %d event(s)\n", pushed)
	}
}
