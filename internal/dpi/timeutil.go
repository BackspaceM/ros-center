// Package dpi 是原 ros-dpi 后端在 ros-center 内的原生 Go 移植：
// IPFIX/NetFlow 与 TZSP 采集、TLS/QUIC SNI、应用识别、SQLite 落库、人员洞察与 mihomo 分流统计。
package dpi

import (
	"time"
	_ "time/tzdata"
)

// TimeUtil 提供分钟/小时/天分桶与统计区间（周从周一开始，按配置时区）。
type TimeUtil struct{ loc *time.Location }

func NewTimeUtil(tz string) *TimeUtil {
	loc, err := time.LoadLocation(tz)
	if err != nil || loc == nil {
		loc = time.FixedZone("CST", 8*3600)
	}
	return &TimeUtil{loc: loc}
}

func (t *TimeUtil) MinuteBucket(ts int64) int64 { return ts / 60 * 60 }

// HourBucket 小时按 UTC 对齐；整小时偏移的时区（如 Asia/Shanghai）与本地整点一致
func (t *TimeUtil) HourBucket(ts int64) int64 { return ts / 3600 * 3600 }

func (t *TimeUtil) DayBucket(ts int64) int64 {
	d := time.Unix(ts, 0).In(t.loc)
	return time.Date(d.Year(), d.Month(), d.Day(), 0, 0, 0, 0, t.loc).Unix()
}

// DayInfo 返回 ts 所在天的零点、次日零点、星期（1=周一）
func (t *TimeUtil) DayInfo(ts int64) (int64, int64, int) {
	d := time.Unix(ts, 0).In(t.loc)
	day := time.Date(d.Year(), d.Month(), d.Day(), 0, 0, 0, 0, t.loc)
	next := day.AddDate(0, 0, 1)
	wd := int(d.Weekday())
	if wd == 0 {
		wd = 7
	}
	return day.Unix(), next.Unix(), wd
}

// RangeBounds 返回 [start, end) 的 epoch 秒。rng: today | yesterday | week | month | last7 | last30
func (t *TimeUtil) RangeBounds(rng string, now int64) (int64, int64) {
	d := time.Unix(t.DayBucket(now), 0).In(t.loc)
	end := now + 1
	var start time.Time
	switch rng {
	case "today":
		start = d
	case "yesterday":
		start = d.AddDate(0, 0, -1)
		end = d.Unix()
	case "week":
		wd := int(d.Weekday())
		if wd == 0 {
			wd = 7
		}
		start = d.AddDate(0, 0, -(wd - 1))
	case "month":
		start = time.Date(d.Year(), d.Month(), 1, 0, 0, 0, 0, t.loc)
	case "last7":
		start = d.AddDate(0, 0, -6)
	case "last30":
		start = d.AddDate(0, 0, -29)
	default:
		start = d
	}
	return start.Unix(), end
}

func (t *TimeUtil) ValidRange(rng string) bool {
	switch rng {
	case "today", "yesterday", "week", "month", "last7", "last30":
		return true
	}
	return false
}

// TrendGran today/yesterday 用小时，其余用天
func TrendGran(rng string) string {
	if rng == "today" || rng == "yesterday" {
		return "hour"
	}
	return "day"
}
