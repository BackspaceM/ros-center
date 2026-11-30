package api

import (
	"regexp"
	"sync"
)

// devState 是单台设备的实时运行状态（由 poller 写入，内存态，不落盘）。
type devState struct {
	Mode      string            `json:"mode"`
	Connected bool              `json:"connected"`
	Version   string            `json:"version"`
	Board     string            `json:"board"`
	Uptime    string            `json:"uptime"`
	Error     string            `json:"error"`
	CheckedAt int64             `json:"checkedAt"`
	Resource  map[string]string `json:"resource"`
}

// monitor 只是状态表的容器；真实采集在 poller.go 中完成。
type monitor struct {
	mu     sync.RWMutex
	states map[string]*devState
	onWake func()
}

var versionStrip = regexp.MustCompile(`\s*\(.*?\)\s*$`)

func newMonitor() *monitor {
	return &monitor{states: map[string]*devState{}}
}

// signal 供设备增删改调用，让 poller 立即同步一轮。
func (m *monitor) signal() {
	if m.onWake != nil {
		m.onWake()
	}
}

func (m *monitor) get(id string) *devState {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if st, ok := m.states[id]; ok {
		cp := *st
		return &cp
	}
	return nil
}

func (m *monitor) setState(id string, st *devState) {
	if id == "" || st == nil {
		return
	}
	m.mu.Lock()
	m.states[id] = st
	m.mu.Unlock()
}

func (m *monitor) drop(id string) {
	m.mu.Lock()
	delete(m.states, id)
	m.mu.Unlock()
}

func cleanErr(s string) string {
	if len(s) > 180 {
		return s[:180]
	}
	return s
}

func cloneStringMap(src map[string]string) map[string]string {
	out := make(map[string]string, len(src))
	for k, v := range src {
		out[k] = v
	}
	return out
}
