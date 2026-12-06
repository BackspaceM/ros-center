package dpi

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"net/netip"
	"sort"
	"strings"
	"time"
)

// 从镜像过来的连接首包里取 SNI（TLS ClientHello 里明文的目标域名）。
// TCP 按序号重组多条记录；QUIC Initial 用 RFC 9001/9369 的公开算法解密。

// ipTTL 以太网帧里 IP 包的 TTL（IPv6 为 hop limit）
func ipTTL(frame []byte) int {
	if len(frame) < 14 {
		return 0
	}
	off := 12
	etype := binary.BigEndian.Uint16(frame[off:])
	off += 2
	for etype == 0x8100 || etype == 0x88A8 {
		if len(frame) < off+4 {
			return 0
		}
		etype = binary.BigEndian.Uint16(frame[off+2:])
		off += 4
	}
	if etype == 0x0800 && len(frame) > off+8 {
		return int(frame[off+8])
	}
	if etype == 0x86DD && len(frame) > off+7 {
		return int(frame[off+7])
	}
	return 0
}

// skipV6Ext 跳过 IPv6 扩展头，返回 (上层协议, 上层头偏移)；非首个分片返回 false
func skipV6Ext(frame []byte, off int, nxt int) (int, int, bool) {
	for i := 0; i < 8; i++ {
		switch nxt {
		case 0, 43, 60:
			if len(frame) < off+2 {
				return 0, 0, false
			}
			nxt = int(frame[off])
			off += (int(frame[off+1]) + 1) * 8
		case 44:
			if len(frame) < off+8 {
				return 0, 0, false
			}
			if binary.BigEndian.Uint16(frame[off+2:])&0xFFF8 != 0 {
				return 0, 0, false
			}
			nxt = int(frame[off])
			off += 8
		default:
			return nxt, off, true
		}
	}
	return 0, 0, false
}

// ethernetIP 以太网帧 → (src_ip, dst_ip, ip_proto, l4_bytes)
func ethernetIP(frame []byte) (string, string, int, []byte, bool) {
	if len(frame) < 14 {
		return "", "", 0, nil, false
	}
	off := 12
	etype := binary.BigEndian.Uint16(frame[off:])
	off += 2
	for etype == 0x8100 || etype == 0x88A8 {
		if len(frame) < off+4 {
			return "", "", 0, nil, false
		}
		etype = binary.BigEndian.Uint16(frame[off+2:])
		off += 4
	}
	switch etype {
	case 0x0800:
		if len(frame) < off+20 {
			return "", "", 0, nil, false
		}
		ihl := int(frame[off]&0x0F) * 4
		if ihl < 20 {
			return "", "", 0, nil, false
		}
		total := int(binary.BigEndian.Uint16(frame[off+2:]))
		if binary.BigEndian.Uint16(frame[off+6:])&0x1FFF != 0 {
			return "", "", 0, nil, false
		}
		proto := int(frame[off+9])
		src := ipString(frame[off+12 : off+16])
		dst := ipString(frame[off+16 : off+20])
		end := len(frame)
		if total >= ihl && off+total <= len(frame) {
			end = off + total
		}
		if off+ihl > end {
			return "", "", 0, nil, false
		}
		return src, dst, proto, frame[off+ihl : end], true
	case 0x86DD:
		if len(frame) < off+40 {
			return "", "", 0, nil, false
		}
		plen := int(binary.BigEndian.Uint16(frame[off+4:]))
		src := ipString(frame[off+8 : off+24])
		dst := ipString(frame[off+24 : off+40])
		proto, l4, ok := skipV6Ext(frame, off+40, int(frame[off+6]))
		if !ok {
			return "", "", 0, nil, false
		}
		end := off + 40 + plen
		if end > len(frame) {
			end = len(frame)
		}
		if l4 > end {
			return "", "", 0, nil, false
		}
		return src, dst, proto, frame[l4:end], true
	}
	return "", "", 0, nil, false
}

// ---------------------------------------------------------------- TLS ClientHello

func helloNeed(buf []byte, end int) bool { return end <= len(buf) }

func validHost(name string) bool {
	if name == "" || len(name) > 253 || !strings.Contains(name, ".") {
		return false
	}
	if _, err := netip.ParseAddr(name); err == nil {
		return false
	}
	for _, c := range name {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '.' || c == '_') {
			return false
		}
	}
	return true
}

// clientHelloSNI 返回 (SNI, ok, truncated)。ok=false 表示不是 ClientHello；truncated=true 等后续数据。
func clientHelloSNI(hs []byte) (string, bool, bool) {
	if !helloNeed(hs, 4) {
		return "", false, true
	}
	if hs[0] != 1 {
		return "", false, false
	}
	off := 4 + 2 + 32
	if !helloNeed(hs, off+1) {
		return "", false, true
	}
	off += 1 + int(hs[off])
	if !helloNeed(hs, off+2) {
		return "", false, true
	}
	off += 2 + int(binary.BigEndian.Uint16(hs[off:]))
	if !helloNeed(hs, off+1) {
		return "", false, true
	}
	off += 1 + int(hs[off])
	if !helloNeed(hs, off+2) {
		return "", false, true
	}
	extEnd := off + 2 + int(binary.BigEndian.Uint16(hs[off:]))
	off += 2
	for off+4 <= extEnd {
		if !helloNeed(hs, off+4) {
			return "", false, true
		}
		etype := binary.BigEndian.Uint16(hs[off:])
		elen := int(binary.BigEndian.Uint16(hs[off+2:]))
		off += 4
		if etype == 0 {
			if !helloNeed(hs, off+elen) {
				return "", false, true
			}
			p := off + 2
			for p+3 <= off+elen {
				ntype := hs[p]
				nlen := int(binary.BigEndian.Uint16(hs[p+1:]))
				if ntype == 0 {
					if p+3+nlen > len(hs) {
						return "", false, true
					}
					name := strings.ToLower(strings.TrimRight(string(hs[p+3:p+3+nlen]), "."))
					if validHost(name) {
						return name, true, false
					}
					return "", false, false
				}
				p += 3 + nlen
			}
			return "", false, false
		}
		off += elen
	}
	if extEnd > len(hs) {
		return "", false, true
	}
	return "", false, false
}

// tlsRecordsSNI TCP 字节流开头的 TLS 记录 → SNI
func tlsRecordsSNI(stream []byte) (string, bool, bool) {
	if !helloNeed(stream, 5) {
		return "", false, true
	}
	if stream[0] != 0x16 || stream[1] != 0x03 {
		return "", false, false
	}
	var hs []byte
	off := 0
	for off+5 <= len(stream) && stream[off] == 0x16 {
		rlen := int(binary.BigEndian.Uint16(stream[off+3:]))
		end := off + 5 + rlen
		if end > len(stream) {
			hs = append(hs, stream[off+5:]...)
			break
		}
		hs = append(hs, stream[off+5:end]...)
		off = end
		if sni, ok, trunc := clientHelloSNI(hs); !trunc {
			if ok {
				return sni, true, false
			}
			// 记录已完整但没认出 SNI：继续拼后续记录通常也没用
			if len(hs) >= 4 && int(hs[1])<<16|int(hs[2])<<8|int(hs[3])+4 <= len(hs) {
				return "", false, false
			}
		}
	}
	sni, ok, trunc := clientHelloSNI(hs)
	return sni, ok, trunc
}

// ---------------------------------------------------------------- QUIC Initial

type quicVersion struct {
	salt []byte
	lbl  string
	ptype byte
}

var quicVersions = map[uint32]quicVersion{
	0x00000001: {[]byte{0x38, 0x76, 0x2c, 0xf7, 0xf5, 0x59, 0x34, 0xb3, 0x4d, 0x17, 0x9a, 0xe6, 0xa4, 0xc8, 0x0c, 0xad, 0xcc, 0xbb, 0x7f, 0x0a}, "quic", 0},
	0x6B3343CF: {[]byte{0x0d, 0xed, 0xe3, 0xde, 0xf7, 0x00, 0xa6, 0xdb, 0x81, 0x93, 0x81, 0xbe, 0x6e, 0x26, 0x9d, 0xcb, 0xf9, 0xbd, 0x2e, 0xd9}, "quicv2", 1},
	0xFF00001D: {[]byte{0xaf, 0xbf, 0xec, 0x28, 0x99, 0x93, 0xd2, 0x4c, 0x9e, 0x97, 0x86, 0xf1, 0x9c, 0x61, 0x11, 0xe0, 0x43, 0x90, 0xa8, 0x99}, "quic", 0},
}

func hmacSHA256(key, data []byte) []byte {
	h := hmac.New(sha256.New, key)
	h.Write(data)
	return h.Sum(nil)
}

func hkdfExpandLabel(secret []byte, label string, length int) []byte {
	full := append([]byte("tls13 "), label...)
	info := make([]byte, 0, 4+len(full)+1)
	info = append(info, byte(length>>8), byte(length), byte(len(full)))
	info = append(info, full...)
	info = append(info, 0)
	var out, t []byte
	for i := 1; len(out) < length; i++ {
		t = hmacSHA256(secret, append(append(append([]byte{}, t...), info...), byte(i)))
		out = append(out, t...)
	}
	return out[:length]
}

func initialKeys(dcid []byte, version uint32) (key, iv, hp []byte) {
	v := quicVersions[version]
	initialSecret := hmacSHA256(v.salt, dcid)
	client := hkdfExpandLabel(initialSecret, "client in", 32)
	return hkdfExpandLabel(client, v.lbl+" key", 16),
		hkdfExpandLabel(client, v.lbl+" iv", 12),
		hkdfExpandLabel(client, v.lbl+" hp", 16)
}

func quicVarint(b []byte, off int) (int, int, bool) {
	if off >= len(b) {
		return 0, 0, false
	}
	n := 1 << (b[off] >> 6)
	if off+n > len(b) {
		return 0, 0, false
	}
	v := int(b[off] & 0x3F)
	for i := 1; i < n; i++ {
		v = v<<8 | int(b[off+i])
	}
	return v, off + n, true
}

type cryptoFrame struct {
	off  int
	data []byte
}

// quicInitialCrypto 解开 UDP 报文里客户端的 QUIC Initial 包。
func quicInitialCrypto(dgram []byte) ([]byte, []cryptoFrame, bool) {
	var frames []cryptoFrame
	var dcid0 []byte
	pos := 0
	for pos < len(dgram) {
		b0 := dgram[pos]
		if b0&0x80 == 0 || pos+7 > len(dgram) {
			break
		}
		version := binary.BigEndian.Uint32(dgram[pos+1:])
		qv, known := quicVersions[version]
		if !known {
			break
		}
		if (b0&0x30)>>4 != qv.ptype {
			break
		}
		off := pos + 5
		dlen := int(dgram[off])
		if dlen > 20 {
			return nil, nil, false
		}
		if off+1+dlen > len(dgram) {
			break
		}
		dcid := dgram[off+1 : off+1+dlen]
		off += 1 + dlen
		if off >= len(dgram) {
			break
		}
		off += 1 + int(dgram[off])
		tlen, o2, ok := quicVarint(dgram, off)
		if !ok {
			return nil, nil, false
		}
		off = o2 + tlen
		plen, o3, ok := quicVarint(dgram, off)
		if !ok {
			return nil, nil, false
		}
		off = o3
		pnOff, end := off, off+plen
		if end > len(dgram) || plen < 20 || pnOff+20 > len(dgram) {
			break
		}
		key, iv, hp := initialKeys(dcid, version)
		block, err := aes.NewCipher(hp)
		if err != nil {
			return nil, nil, false
		}
		var mask [16]byte
		block.Encrypt(mask[:], dgram[pnOff+4:pnOff+20])
		first := b0 ^ (mask[0] & 0x0F)
		pnLen := int(first&0x03) + 1
		if pnOff+pnLen > end {
			break
		}
		pnBytes := make([]byte, pnLen)
		for i := 0; i < pnLen; i++ {
			pnBytes[i] = dgram[pnOff+i] ^ mask[1+i]
		}
		header := make([]byte, 0, 1+(pnOff-pos)+pnLen)
		header = append(header, first)
		header = append(header, dgram[pos+1:pnOff]...)
		header = append(header, pnBytes...)
		nonce := make([]byte, 12)
		copy(nonce, iv[:12-pnLen])
		for i := 0; i < pnLen; i++ {
			nonce[12-pnLen+i] = iv[12-pnLen+i] ^ pnBytes[i]
		}
		kb, err := aes.NewCipher(key)
		if err != nil {
			return nil, nil, false
		}
		gcm, err := cipher.NewGCM(kb)
		if err != nil {
			return nil, nil, false
		}
		plain, err := gcm.Open(nil, nonce, dgram[pnOff+pnLen:end], header)
		if err != nil {
			return nil, nil, false
		}
		if dcid0 == nil {
			dcid0 = append([]byte{}, dcid...)
		}
		frames = append(frames, cryptoFrames(plain)...)
		pos = end
	}
	if dcid0 == nil {
		return nil, nil, false
	}
	return dcid0, frames, true
}

func cryptoFrames(p []byte) []cryptoFrame {
	var out []cryptoFrame
	off := 0
	for off < len(p) {
		ft := p[off]
		off++
		switch {
		case ft == 0x00 || ft == 0x01:
			continue
		case ft == 0x06:
			o, o2, ok := quicVarint(p, off)
			if !ok {
				return out
			}
			n, o3, ok := quicVarint(p, o2)
			if !ok {
				return out
			}
			if o3+n > len(p) {
				return out
			}
			out = append(out, cryptoFrame{o, p[o3 : o3+n]})
			off = o3 + n
		case ft == 0x02 || ft == 0x03:
			var ok bool
			if _, off, ok = quicVarint(p, off); !ok {
				return out
			}
			if _, off, ok = quicVarint(p, off); !ok {
				return out
			}
			var cnt int
			if cnt, off, ok = quicVarint(p, off); !ok {
				return out
			}
			if _, off, ok = quicVarint(p, off); !ok {
				return out
			}
			for i := 0; i < cnt*2; i++ {
				if _, off, ok = quicVarint(p, off); !ok {
					return out
				}
			}
			if ft == 0x03 {
				for i := 0; i < 3; i++ {
					if _, off, ok = quicVarint(p, off); !ok {
						return out
					}
				}
			}
		default:
			return out
		}
	}
	return out
}

// ---------------------------------------------------------------- 重组

const (
	sniTTL       = 10 * time.Second
	maxHello     = 16384
	maxParts     = 16
	maxPending   = 20000
)

type tcpPending struct {
	seq0  uint32
	parts map[uint32][]byte
	ts    time.Time
}

type quicPending struct {
	parts map[int][]byte
	ts    time.Time
}

// SniHit 一条凑齐了 ClientHello 的连接
type SniHit struct {
	Client, Server         string
	ClientPort, ServerPort int
	Name                   string
	Kind                   string // tls | quic
}

// SniExtractor 处理镜像过来的包，凑齐 ClientHello 后返回 SNI
type SniExtractor struct {
	tcp  map[string]*tcpPending
	quic map[string]*quicPending

	Stats struct {
		TLS   int64
		QUIC  int64
		NoSNI int64
	}
}

func NewSniExtractor() *SniExtractor {
	return &SniExtractor{tcp: map[string]*tcpPending{}, quic: map[string]*quicPending{}}
}

func sniKey(parts ...string) string {
	return strings.Join(parts, "\x00")
}

func (s *SniExtractor) gc(now time.Time) {
	if len(s.tcp) > maxPending {
		for k, v := range s.tcp {
			if now.Sub(v.ts) > sniTTL || len(s.tcp) > maxPending {
				delete(s.tcp, k)
			}
			if len(s.tcp) <= maxPending {
				break
			}
		}
	}
	for k, v := range s.tcp {
		if now.Sub(v.ts) > sniTTL {
			delete(s.tcp, k)
		}
	}
	for k, v := range s.quic {
		if now.Sub(v.ts) > sniTTL {
			delete(s.quic, k)
		}
	}
}

func assemble(parts map[uint32][]byte) []byte {
	keys := make([]uint32, 0, len(parts))
	for k := range parts {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })
	var stream []byte
	for _, off := range keys {
		if int(off) > len(stream) {
			break
		}
		chunk := parts[off]
		start := len(stream) - int(off)
		if start >= len(chunk) {
			continue
		}
		stream = append(stream, chunk[start:]...)
	}
	return stream
}

// Feed 处理一个镜像包；命中时返回 SNI
func (s *SniExtractor) Feed(src, dst string, proto int, l4 []byte, now time.Time) *SniHit {
	if proto == 6 {
		return s.feedTCP(src, dst, l4, now)
	}
	if proto == 17 && len(l4) >= 8 {
		sport := int(binary.BigEndian.Uint16(l4))
		dport := int(binary.BigEndian.Uint16(l4[2:]))
		payload := l4[8:]
		if len(payload) > 0 && payload[0]&0xC0 == 0xC0 {
			return s.feedQUIC(src, dst, sport, dport, payload, now)
		}
	}
	return nil
}

func (s *SniExtractor) feedTCP(src, dst string, seg []byte, now time.Time) *SniHit {
	if len(seg) < 20 {
		return nil
	}
	sport := int(binary.BigEndian.Uint16(seg))
	dport := int(binary.BigEndian.Uint16(seg[2:]))
	seq := binary.BigEndian.Uint32(seg[4:])
	dataOff := int(seg[12]>>4) * 4
	if dataOff < 20 || dataOff > len(seg) {
		return nil
	}
	data := seg[dataOff:]
	if len(data) == 0 {
		return nil
	}
	key := sniKey(src, itoa(sport), dst, itoa(dport))
	st := s.tcp[key]
	if st == nil {
		if data[0] != 0x16 || len(data) < 2 || data[1] != 0x03 {
			return nil
		}
		st = &tcpPending{seq0: seq, parts: map[uint32][]byte{}, ts: now}
		s.tcp[key] = st
		s.gc(now)
	}
	off := seq - st.seq0
	if off > maxHello || len(st.parts) >= maxParts {
		delete(s.tcp, key)
		return nil
	}
	st.parts[off] = append([]byte{}, data...)
	stream := assemble(st.parts)
	sni, ok, trunc := tlsRecordsSNI(stream)
	if trunc {
		if len(stream) > 16384 {
			delete(s.tcp, key)
		}
		return nil
	}
	delete(s.tcp, key)
	if !ok || sni == "" {
		s.Stats.NoSNI++
		return nil
	}
	s.Stats.TLS++
	return &SniHit{src, dst, sport, dport, sni, "tls"}
}

func (s *SniExtractor) feedQUIC(src, dst string, sport, dport int, payload []byte, now time.Time) *SniHit {
	dcid, frames, ok := quicInitialCrypto(payload)
	if !ok {
		return nil
	}
	key := sniKey(src, itoa(sport), dst, itoa(dport), string(dcid))
	st := s.quic[key]
	if st == nil {
		st = &quicPending{parts: map[int][]byte{}, ts: now}
		s.quic[key] = st
		s.gc(now)
	}
	for _, f := range frames {
		if f.off > maxHello || len(st.parts) >= maxParts {
			delete(s.quic, key)
			return nil
		}
		st.parts[f.off] = append([]byte{}, f.data...)
	}
	keys := make([]int, 0, len(st.parts))
	for k := range st.parts {
		keys = append(keys, k)
	}
	sort.Ints(keys)
	var stream []byte
	for _, off := range keys {
		if off > len(stream) {
			break
		}
		chunk := st.parts[off]
		start := len(stream) - off
		if start >= len(chunk) {
			continue
		}
		stream = append(stream, chunk[start:]...)
	}
	sni, ok2, trunc := clientHelloSNI(stream)
	if trunc {
		if len(stream) > maxHello {
			delete(s.quic, key)
		}
		return nil
	}
	delete(s.quic, key)
	if !ok2 || sni == "" {
		s.Stats.NoSNI++
		return nil
	}
	s.Stats.QUIC++
	return &SniHit{src, dst, sport, dport, sni, "quic"}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b [12]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}
