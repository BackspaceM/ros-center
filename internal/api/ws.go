package api

import (
	"bufio"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

type wsHub struct {
	mu      sync.Mutex
	clients map[*wsClient]bool
}

func newWSHub() *wsHub { return &wsHub{clients: map[*wsClient]bool{}} }

func (h *wsHub) add(c *wsClient) {
	h.mu.Lock()
	h.clients[c] = true
	h.mu.Unlock()
}

func (h *wsHub) remove(c *wsClient) {
	h.mu.Lock()
	delete(h.clients, c)
	h.mu.Unlock()
}

func (h *wsHub) broadcast(deviceID string, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		return
	}
	h.mu.Lock()
	targets := make([]*wsClient, 0, len(h.clients))
	for c := range h.clients {
		if c.device() == deviceID || c.device() == "*" {
			targets = append(targets, c)
		}
	}
	h.mu.Unlock()
	for _, c := range targets {
		c.enqueue(b)
	}
}

type wsClient struct {
	conn    net.Conn
	br      *bufio.Reader
	hub     *wsHub
	send    chan []byte
	done    chan struct{}
	devMu   sync.RWMutex
	deviceV string
	writeMu sync.Mutex
	closeMu sync.Once
}

func (c *wsClient) device() string {
	c.devMu.RLock()
	defer c.devMu.RUnlock()
	return c.deviceV
}

func (c *wsClient) setDevice(v string) {
	c.devMu.Lock()
	c.deviceV = v
	c.devMu.Unlock()
}

func (c *wsClient) enqueue(b []byte) {
	select {
	case <-c.done:
		return
	default:
	}
	select {
	case c.send <- b:
	case <-c.done:
	default:
		// 慢客户端：丢弃本帧，保持连接
	}
}

func (c *wsClient) close() {
	c.closeMu.Do(func() {
		close(c.done)
		c.conn.Close()
	})
}

func isWebSocket(r *http.Request) bool {
	return strings.EqualFold(r.Header.Get("Upgrade"), "websocket") &&
		strings.Contains(strings.ToLower(r.Header.Get("Connection")), "upgrade")
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	if s.authEnabled() && !s.authenticated(r) {
		s.err(w, 401, "Unauthorized")
		return
	}
	key := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	if key == "" {
		s.err(w, 400, "missing websocket key")
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		s.err(w, 500, "hijack unsupported")
		return
	}
	conn, brw, err := hj.Hijack()
	if err != nil {
		return
	}
	sum := sha1.Sum([]byte(key + wsGUID))
	accept := base64.StdEncoding.EncodeToString(sum[:])
	resp := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
	if _, err := conn.Write([]byte(resp)); err != nil {
		conn.Close()
		return
	}
	client := &wsClient{
		conn: conn, br: brw.Reader, hub: s.hub,
		deviceV: strings.TrimSpace(r.URL.Query().Get("device")),
		send:    make(chan []byte, 16),
		done:    make(chan struct{}),
	}
	s.hub.add(client)
	go client.writeLoop()
	if id := client.device(); id != "" && id != "*" {
		if snap := s.snapshotFor(id); snap != nil {
			if b, err := json.Marshal(snap); err == nil {
				client.enqueue(b)
			}
		}
	}
	client.readLoop()
	client.close()
	s.hub.remove(client)
}

func (c *wsClient) writeLoop() {
	for {
		select {
		case <-c.done:
			return
		case b := <-c.send:
			if err := c.writeFrame(b); err != nil {
				c.close()
				return
			}
		}
	}
}

func (c *wsClient) writeFrame(payload []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	defer c.conn.SetWriteDeadline(time.Time{})
	var header []byte
	n := len(payload)
	switch {
	case n < 126:
		header = []byte{0x81, byte(n)}
	case n < 65536:
		header = make([]byte, 4)
		header[0] = 0x81
		header[1] = 126
		binary.BigEndian.PutUint16(header[2:], uint16(n))
	default:
		header = make([]byte, 10)
		header[0] = 0x81
		header[1] = 127
		binary.BigEndian.PutUint64(header[2:], uint64(n))
	}
	if _, err := c.conn.Write(header); err != nil {
		return err
	}
	_, err := c.conn.Write(payload)
	return err
}

// readLoop 读取客户端帧（浏览器帧必带掩码），处理 close/ping/文本。
func (c *wsClient) readLoop() {
	for {
		opcode, payload, err := c.readFrame()
		if err != nil {
			return
		}
		switch opcode {
		case 0x8:
			// close：回一个 close 帧后退出
			c.writeMu.Lock()
			c.conn.Write([]byte{0x88, 0x00})
			c.writeMu.Unlock()
			return
		case 0x9:
			c.writePong(payload)
		case 0x1:
			if len(payload) > 0 && len(payload) < 2048 {
				var msg struct {
					Device string `json:"device"`
				}
				if json.Unmarshal(payload, &msg) == nil && msg.Device != "" {
					c.setDevice(msg.Device)
				}
			}
		}
	}
}

func (c *wsClient) writePong(payload []byte) {
	if len(payload) > 125 {
		return
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	frame := []byte{0x8A, byte(len(payload))}
	c.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	defer c.conn.SetWriteDeadline(time.Time{})
	c.conn.Write(append(frame, payload...))
}

func (c *wsClient) readFrame() (byte, []byte, error) {
	var h [2]byte
	if _, err := io.ReadFull(c.br, h[:]); err != nil {
		return 0, nil, err
	}
	opcode := h[0] & 0x0F
	masked := h[1]&0x80 != 0
	length := int64(h[1] & 0x7F)
	switch length {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return 0, nil, err
		}
		length = int64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return 0, nil, err
		}
		length = int64(binary.BigEndian.Uint64(ext[:]))
	}
	if length < 0 || length > 1<<20 {
		return 0, nil, fmt.Errorf("frame too large")
	}
	var mask [4]byte
	if masked {
		if _, err := io.ReadFull(c.br, mask[:]); err != nil {
			return 0, nil, err
		}
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(c.br, payload); err != nil {
		return 0, nil, err
	}
	if masked {
		for i := range payload {
			payload[i] ^= mask[i%4]
		}
	}
	return opcode, payload, nil
}
