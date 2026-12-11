package api

import (
	"net"
	"net/http"
	"sync"
	"time"
)

// ipLoginLimiter 按来源 IP 限制登录失败次数，防止有人针对已知用户名反复输错密码把账号锁死。
// 与 authdb 的用户名锁定叠加：这里挡的是"同一来源的暴力尝试"，不影响其他 IP 的正常登录。
// 纯内存、进程重启即重置，避免为限流改动数据库 schema。
type ipLoginLimiter struct {
	mu      sync.Mutex
	fails   map[string]*ipFailState
	window  time.Duration // 失败计数的滑动窗口
	banFor  time.Duration // 超限后的封禁时长
	maxFail int           // 窗口内允许的失败次数
}

type ipFailState struct {
	count    int
	firstAt  time.Time
	banUntil time.Time
}

func newIPLoginLimiter() *ipLoginLimiter {
	return &ipLoginLimiter{
		fails:   map[string]*ipFailState{},
		window:  60 * time.Second,
		banFor:  5 * time.Minute,
		maxFail: 10,
	}
}

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	return host
}

// blocked 判断该 IP 当前是否处于封禁期。
func (l *ipLoginLimiter) blocked(r *http.Request) bool {
	ip := clientIP(r)
	l.mu.Lock()
	defer l.mu.Unlock()
	st := l.fails[ip]
	if st == nil {
		return false
	}
	if st.banUntil.After(time.Now()) {
		return true
	}
	if !st.banUntil.IsZero() {
		// 封禁已过期，清空重新计数
		delete(l.fails, ip)
	}
	return false
}

// recordFail 记录一次登录失败；超过阈值则封禁该 IP。
func (l *ipLoginLimiter) recordFail(r *http.Request) {
	ip := clientIP(r)
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	st := l.fails[ip]
	if st == nil || now.Sub(st.firstAt) > l.window {
		st = &ipFailState{firstAt: now}
		l.fails[ip] = st
	}
	st.count++
	if st.count > l.maxFail {
		st.banUntil = now.Add(l.banFor)
	}
}

// reset 登录成功后清除该 IP 的失败记录。
func (l *ipLoginLimiter) reset(r *http.Request) {
	ip := clientIP(r)
	l.mu.Lock()
	delete(l.fails, ip)
	l.mu.Unlock()
}
