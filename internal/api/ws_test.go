package api

import "testing"

func TestWSClientDeviceScope(t *testing.T) {
	unrestricted := &wsClient{deviceV: "*"}
	if !unrestricted.matches("dev-a") || !unrestricted.matches("dev-b") {
		t.Fatal("unrestricted client should match every device")
	}
	starRestricted := &wsClient{deviceV: "*", allowed: []string{"dev-a"}}
	if !starRestricted.matches("dev-a") || starRestricted.matches("dev-b") {
		t.Fatal("restricted '*' subscription must only match allowed devices")
	}
	scoped := &wsClient{deviceV: "dev-b", allowed: []string{"dev-a"}}
	if scoped.matches("dev-b") || scoped.canDevice("dev-b") {
		t.Fatal("out-of-scope device must be rejected")
	}
	same := &wsClient{deviceV: "dev-a", allowed: []string{"dev-a"}}
	if !same.matches("dev-a") || same.matches("dev-b") {
		t.Fatal("allowed device should match exact id only")
	}
}

func TestWSHubBroadcastRespectsScope(t *testing.T) {
	h := newWSHub()
	c := &wsClient{hub: h, deviceV: "*", allowed: []string{"dev-a"}, send: make(chan []byte, 4), done: make(chan struct{})}
	h.add(c)
	h.broadcast("dev-b", map[string]any{"x": 1})
	select {
	case <-c.send:
		t.Fatal("out-of-scope broadcast leaked")
	default:
	}
	h.broadcast("dev-a", map[string]any{"x": 1})
	select {
	case <-c.send:
	default:
		t.Fatal("in-scope broadcast dropped")
	}
}
