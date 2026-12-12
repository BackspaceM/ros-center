package metrics

import (
	"testing"
	"time"
)

// TestPolicyCutoffRolling 固化滚动保留语义：各档位按 N×24h 回溯，
// 覆盖任意自然周期窗口（月末 31 天、闰年 366 天），永久不清理。
func TestPolicyCutoffRolling(t *testing.T) {
	now := time.Date(2026, 12, 12, 15, 30, 0, 0, time.Local)
	cases := map[string]time.Duration{
		"day": 24 * time.Hour, "week": 7 * 24 * time.Hour, "month": 31 * 24 * time.Hour,
		"year": 366 * 24 * time.Hour, "twoyear": 731 * 24 * time.Hour,
	}
	for p, d := range cases {
		if got, want := PolicyCutoff(p, now), now.Add(-d); !got.Equal(want) {
			t.Fatalf("%s: cutoff=%v, want %v", p, got, want)
		}
	}
	if got, want := PolicyCutoff("forever", now), time.Unix(0, 0).In(now.Location()); !got.Equal(want) {
		t.Fatalf("forever: cutoff=%v, want %v", got, want)
	}

	// 31 天档位在 31 日清晨仍覆盖本月 1 号
	monthEnd := time.Date(2026, 7, 31, 0, 1, 0, 0, time.Local)
	if cut := PolicyCutoff("month", monthEnd); cut.After(time.Date(2026, 7, 1, 0, 0, 0, 0, time.Local)) {
		t.Fatalf("month 档位未覆盖本月：cutoff=%v", cut)
	}
	// 366 天档位在闰年 12 月 31 日仍覆盖 1 月 1 日
	leapEnd := time.Date(2028, 12, 31, 23, 59, 0, 0, time.Local)
	if cut := PolicyCutoff("year", leapEnd); cut.After(time.Date(2028, 1, 1, 0, 0, 0, 0, time.Local)) {
		t.Fatalf("year 档位在闰年末未覆盖年初：cutoff=%v", cut)
	}
}
