// Package routeros 实现 RouterOS API 协议（TCP 8728 / TLS 8729）。
// 零外部依赖：纯 Go 标准库实现长度编码字 + 挑战响应登录。
package routeros

import (
	"bufio"
	"crypto/md5"
	"crypto/tls"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Client 是一条到 RouterOS 的连接。
type Client struct {
	conn       net.Conn
	reader     *bufio.Reader
	mu         sync.Mutex
	closed     bool
	cmdTimeout time.Duration
	onDead     func(*Client) // 记录层错误时通知连接池摘除本连接
}

// markDead 在连接不可用时异步通知连接池（不能在持有 c.mu 时直接 Close）。
func (c *Client) markDead() {
	if c.onDead == nil {
		return
	}
	go c.onDead(c)
}

// Config 连接参数。Timeout 控制拨号+登录，CmdTimeout 控制单条命令执行。
type Config struct {
	Host       string
	Port       int
	User       string
	Password   string
	TLS        bool
	Timeout    time.Duration
	CmdTimeout time.Duration
}

// Reply 是一条 API 响应。Attrs 保存状态字（!done/!trap）携带的属性，
// 例如登录挑战 =ret=xxxx；Items 保存 !re 记录行。
type Reply struct {
	Type    string
	Message string
	Items   []map[string]string
	Attrs   map[string]string
}

// Dial 建立连接并登录。
func Dial(cfg Config) (*Client, error) {
	if cfg.Port == 0 {
		if cfg.TLS {
			cfg.Port = 8729
		} else {
			cfg.Port = 8728
		}
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 10 * time.Second
	}
	addr := net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port))
	var conn net.Conn
	var err error
	if cfg.TLS {
		conn, err = tls.DialWithDialer(&net.Dialer{Timeout: cfg.Timeout}, "tcp", addr,
			&tls.Config{InsecureSkipVerify: true})
	} else {
		conn, err = net.DialTimeout("tcp", addr, cfg.Timeout)
	}
	if err != nil {
		return nil, err
	}
	cmdTO := cfg.CmdTimeout
	if cmdTO == 0 {
		cmdTO = 15 * time.Second
	}
	c := &Client{conn: conn, reader: bufio.NewReader(conn), cmdTimeout: cmdTO}
	conn.SetDeadline(time.Now().Add(cfg.Timeout))

	// RouterOS API 登录：先主动发明文 /login（不等待服务端 hello —— 很多
	// RouterOS v7 版本不会主动发送挑战字）。若响应带 =ret= 挑战码，则按
	// MD5(response) 方式二次登录；否则明文登录已成功。
	if err := c.writeWords([]string{"/login", "=name=" + cfg.User, "=password=" + cfg.Password}); err != nil {
		conn.Close()
		return nil, err
	}
	login, err := c.readReply()
	if err != nil {
		conn.Close()
		return nil, fmt.Errorf("login: %w", err)
	}
	if login.Type == "trap" {
		conn.Close()
		return nil, fmt.Errorf("login failed: %s", login.Message)
	}
	challenge := login.Attrs["ret"]
	if challenge != "" {
		// 挑战-响应：MD5(0x00 || password || ret_bytes)
		retBytes, decErr := hex.DecodeString(challenge)
		if decErr != nil {
			conn.Close()
			return nil, fmt.Errorf("bad login challenge: %w", decErr)
		}
		buf := append([]byte{0}, []byte(cfg.Password)...)
		buf = append(buf, retBytes...)
		h := md5.Sum(buf)
		if err := c.writeWords([]string{"/login", "=name=" + cfg.User, "=response=00" + hex.EncodeToString(h[:])}); err != nil {
			conn.Close()
			return nil, err
		}
		r2, err := c.readReply()
		if err != nil {
			conn.Close()
			return nil, fmt.Errorf("login response: %w", err)
		}
		if r2.Type == "trap" {
			conn.Close()
			return nil, fmt.Errorf("login failed: %s", r2.Message)
		}
	}
	conn.SetDeadline(time.Time{})
	return c, nil
}

// Exec 执行一条命令并返回结果。
func (c *Client) Exec(words ...string) (Reply, error) {
	return c.execLocked(words, nil, 0)
}

// ExecWithTimeout 用指定超时执行一条命令，覆盖连接的默认命令超时。
// 用于 /system/package/update/check-for-updates 这类会阻塞等待外部
// 更新服务器的命令（慢速网络下可能超过默认 15 秒）。超时为 0 时用默认值。
func (c *Client) ExecWithTimeout(timeout time.Duration, words ...string) (Reply, error) {
	return c.execLocked(words, nil, timeout)
}

// ExecStream 与 Exec 相同，但每条 !re 记录到达时立即回调（用于 ping 逐条推送）。
func (c *Client) ExecStream(onItem func(map[string]string), words ...string) (Reply, error) {
	return c.execLocked(words, onItem, 0)
}

func (c *Client) execLocked(words []string, onItem func(map[string]string), override time.Duration) (Reply, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return Reply{}, fmt.Errorf("connection closed")
	}
	cmdTO := c.cmdTimeout
	if override > 0 {
		cmdTO = override
	}
	if cmdTO == 0 {
		cmdTO = 15 * time.Second
	}
	c.conn.SetDeadline(time.Now().Add(cmdTO))
	defer c.conn.SetDeadline(time.Time{})
	if err := c.writeWords(words); err != nil {
		c.markDead()
		return Reply{}, err
	}
	var out Reply
	trapMsg := ""
	for {
		reply, err := c.readReply()
		if err != nil {
			c.markDead()
			return out, err
		}
		if reply.Type == "trap" {
			/* RouterOS 在 !trap 后仍会发送 !done；必须读完这条 !done，
			   否则残留帧会让下一条命令收到本条回复（数据错位）。 */
			if trapMsg == "" {
				trapMsg = reply.Message
			}
			continue
		}
		if reply.Type == "fatal" {
			c.markDead()
			return out, fmt.Errorf("connection fatal")
		}
		if len(reply.Items) > 0 {
			if onItem != nil {
				for _, it := range reply.Items {
					onItem(it)
				}
			}
			out.Items = append(out.Items, reply.Items...)
		}
		if reply.Type == "done" {
			break
		}
	}
	out.Type = "done"
	if trapMsg != "" {
		out.Type = "trap"
		out.Message = trapMsg
	}
	return out, nil
}

// Close 关闭连接。
func (c *Client) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil
	}
	c.closed = true
	return c.conn.Close()
}

// writeWords 发送一条命令：每个 word 编码为 [length][data]，最后补一个 0 字节表示句子结束。
func (c *Client) writeWords(words []string) error {
	for _, w := range words {
		if err := writeWord(c.conn, w); err != nil {
			return err
		}
	}
	_, err := c.conn.Write([]byte{0})
	return err
}

// writeWord 写一个 [length][data]（无逐词终止符）。
func writeWord(w io.Writer, s string) error {
	b := []byte(s)
	l, err := encodeLength(len(b))
	if err != nil {
		return err
	}
	_, err = w.Write(append(l, b...))
	return err
}

// readReply 读取一条完整响应（以空字结尾）。
// RouterOS API 的响应由若干 word 组成，word 之间是 [length][data]，
// 句子以单个 0 字节（空字）结束。!re 开一条记录，后续 =k=v 归入该记录；
// 状态字（!done/!trap/!fatal）的属性归入 Attrs（如登录挑战 =ret=）。
func (c *Client) readReply() (Reply, error) {
	var out Reply
	attrs := map[string]string{}
	var cur map[string]string // 当前 !re 记录
	for {
		word, err := readWord(c.reader)
		if err != nil {
			return out, err
		}
		if word == "" {
			break
		}
		if strings.HasPrefix(word, "=") {
			kv := strings.SplitN(word[1:], "=", 2)
			if len(kv) != 2 {
				continue
			}
			if cur != nil {
				cur[kv[0]] = kv[1]
			} else {
				attrs[kv[0]] = kv[1]
			}
			continue
		}
		switch {
		case word == "!done":
			out.Type = "done"
			cur = nil
		case word == "!trap":
			out.Type = "trap"
			cur = nil
		case word == "!fatal":
			out.Type = "fatal"
			cur = nil
		case strings.HasPrefix(word, "!re"):
			out.Type = "re"
			cur = map[string]string{}
			out.Items = append(out.Items, cur)
		default:
			// 其他标签（如带 tag 的响应），忽略
		}
	}
	if v, ok := attrs["message"]; ok {
		out.Message = v
	}
	out.Attrs = attrs
	return out, nil
}

// ---- 长度编码字（RouterOS API 协议） ----

func encodeLength(n int) ([]byte, error) {
	switch {
	case n < 128:
		return []byte{byte(n)}, nil
	case n < 16384:
		return []byte{byte(n>>8) | 0x80, byte(n)}, nil
	case n < 2097152:
		return []byte{byte(n>>16) | 0xC0, byte(n >> 8), byte(n)}, nil
	case n < 268435456:
		return []byte{byte(n>>24) | 0xE0, byte(n >> 16), byte(n >> 8), byte(n)}, nil
	default:
		return nil, fmt.Errorf("word too long: %d", n)
	}
}

// readWord 读一个 [length][data] word；length=0 返回空串表示句子结束。
func readWord(r *bufio.Reader) (string, error) {
	first, err := r.ReadByte()
	if err != nil {
		return "", err
	}
	var length int
	switch {
	case first&0x80 == 0:
		length = int(first)
	case first&0xC0 == 0x80:
		second, err := r.ReadByte()
		if err != nil {
			return "", err
		}
		length = (int(first&0x3F) << 8) | int(second)
	case first&0xE0 == 0xC0:
		b, err := r.ReadByte()
		if err != nil {
			return "", err
		}
		second, err := r.ReadByte()
		if err != nil {
			return "", err
		}
		length = (int(first&0x1F) << 16) | (int(b) << 8) | int(second)
	case first&0xF0 == 0xE0:
		b1, err := r.ReadByte()
		if err != nil {
			return "", err
		}
		b2, err := r.ReadByte()
		if err != nil {
			return "", err
		}
		b3, err := r.ReadByte()
		if err != nil {
			return "", err
		}
		length = (int(first&0x0F) << 24) | (int(b1) << 16) | (int(b2) << 8) | int(b3)
	default:
		return "", fmt.Errorf("invalid word length byte: %x", first)
	}
	if length == 0 {
		return "", nil
	}
	buf := make([]byte, length)
	if _, err := io.ReadFull(r, buf); err != nil {
		return "", err
	}
	return string(buf), nil
}

// Pool 管理多设备长连接：同设备复用一条连接，失败后指数退避重拨，
// 记录层错误自动摘除，避免死连接被永久复用。
type Pool struct {
	mu      sync.Mutex
	entries map[string]*poolEntry
}

type poolEntry struct {
	mu        sync.Mutex
	client    *Client
	failUntil time.Time
	backoff   time.Duration
}

func NewPool() *Pool {
	return &Pool{entries: map[string]*poolEntry{}}
}

func (p *Pool) entry(id string, create bool) *poolEntry {
	p.mu.Lock()
	defer p.mu.Unlock()
	e := p.entries[id]
	if e == nil && create {
		e = &poolEntry{}
		p.entries[id] = e
	}
	return e
}

func (p *Pool) Get(id string, cfg Config) (*Client, error) {
	e := p.entry(id, true)
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.client != nil {
		return e.client, nil
	}
	if wait := time.Until(e.failUntil); wait > 0 {
		return nil, fmt.Errorf("设备暂不可用，%.0f 秒后自动重试", wait.Seconds())
	}
	c, err := Dial(cfg)
	if err != nil {
		if e.backoff < time.Second {
			e.backoff = time.Second
		} else if e.backoff < 30*time.Second {
			e.backoff *= 2
		}
		e.failUntil = time.Now().Add(e.backoff)
		return nil, err
	}
	e.backoff = 0
	e.client = c
	c.onDead = func(cl *Client) { p.drop(id, cl) }
	return c, nil
}

// drop 把失效连接从池中摘除（调用方随后可重拨）。
func (p *Pool) drop(id string, cl *Client) {
	p.mu.Lock()
	e := p.entries[id]
	p.mu.Unlock()
	if e == nil {
		return
	}
	e.mu.Lock()
	if e.client == cl {
		e.client = nil
	}
	e.mu.Unlock()
	_ = cl.Close()
}

func (p *Pool) Remove(id string) {
	for _, key := range []string{id, id + "#poller", id + "#fwInstall", id + "#fwStatus"} {
		p.removeOne(key)
	}
}

func (p *Pool) removeOne(id string) {
	p.mu.Lock()
	e := p.entries[id]
	delete(p.entries, id)
	p.mu.Unlock()
	if e == nil {
		return
	}
	e.mu.Lock()
	c := e.client
	e.client = nil
	e.mu.Unlock()
	if c != nil {
		_ = c.Close()
	}
}

// Reconnect 强制丢弃当前连接，下次 Get 重新登录。
func (p *Pool) Reconnect(id string) { p.Remove(id) }

func (p *Pool) CloseAll() {
	p.mu.Lock()
	entries := p.entries
	p.entries = map[string]*poolEntry{}
	p.mu.Unlock()
	for _, e := range entries {
		e.mu.Lock()
		c := e.client
		e.client = nil
		e.mu.Unlock()
		if c != nil {
			_ = c.Close()
		}
	}
}
