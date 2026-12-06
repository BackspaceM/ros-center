package dpi

import (
	"encoding/binary"
	"net/netip"
	"strings"
)

// TZSP 解包：TZSP → 以太网 → IPv4/IPv6 → UDP → DNS 响应。
const (
	qtypeA     = 1
	qtypeCNAME = 5
	qtypeAAAA  = 28
)

// TZSPPayload 返回 TZSP 里封装的以太网帧
func TZSPPayload(data []byte) []byte {
	if len(data) < 4 || data[0] != 1 {
		return nil
	}
	encap := binary.BigEndian.Uint16(data[2:4])
	if encap != 1 {
		return nil
	}
	off := 4
	for off < len(data) {
		tag := data[off]
		if tag == 1 {
			return data[off+1:]
		}
		if tag == 0 {
			off++
			continue
		}
		if off+1 >= len(data) {
			return nil
		}
		off += 2 + int(data[off+1])
	}
	return nil
}

// ethernetUDP 以太网帧 → (src_ip, dst_ip, sport, dport, udp_payload)
func ethernetUDP(frame []byte) (string, string, int, int, []byte) {
	if len(frame) < 14 {
		return "", "", 0, 0, nil
	}
	off := 12
	etype := binary.BigEndian.Uint16(frame[off:])
	off += 2
	for etype == 0x8100 || etype == 0x88A8 {
		if len(frame) < off+4 {
			return "", "", 0, 0, nil
		}
		etype = binary.BigEndian.Uint16(frame[off+2:])
		off += 4
	}
	var src, dst string
	switch etype {
	case 0x0800:
		if len(frame) < off+20 {
			return "", "", 0, 0, nil
		}
		ihl := int(frame[off]&0x0F) * 4
		if ihl < 20 || frame[off+9] != 17 || len(frame) < off+ihl {
			return "", "", 0, 0, nil
		}
		src = ipString(frame[off+12 : off+16])
		dst = ipString(frame[off+16 : off+20])
		off += ihl
	case 0x86DD:
		if len(frame) < off+40 {
			return "", "", 0, 0, nil
		}
		nxt, l4off, ok := skipV6Ext(frame, off+40, int(frame[off+6]))
		if !ok || nxt != 17 {
			return "", "", 0, 0, nil
		}
		src = ipString(frame[off+8 : off+24])
		dst = ipString(frame[off+24 : off+40])
		off = l4off
	default:
		return "", "", 0, 0, nil
	}
	if len(frame) < off+8 {
		return "", "", 0, 0, nil
	}
	sport := int(binary.BigEndian.Uint16(frame[off:]))
	dport := int(binary.BigEndian.Uint16(frame[off+2:]))
	ulen := int(binary.BigEndian.Uint16(frame[off+4:]))
	end := off + ulen
	if end > len(frame) {
		end = len(frame)
	}
	if end < off+8 {
		end = off + 8
	}
	return src, dst, sport, dport, frame[off+8 : end]
}

func ipString(b []byte) string {
	if len(b) != 4 && len(b) != 16 {
		return ""
	}
	var ab [16]byte
	copy(ab[:], b)
	addr, ok := netip.AddrFromSlice(ab[:len(b)])
	if !ok {
		return ""
	}
	return addr.String()
}

func readDNSName(msg []byte, off int) (string, int, bool) {
	var labels []string
	jumped := false
	end := off
	hops := 0
	for {
		if off >= len(msg) {
			return "", 0, false
		}
		ln := int(msg[off])
		if ln&0xC0 == 0xC0 {
			if off+1 >= len(msg) {
				return "", 0, false
			}
			ptr := (ln&0x3F)<<8 | int(msg[off+1])
			if !jumped {
				end = off + 2
			}
			jumped = true
			off = ptr
			hops++
			if hops > 20 {
				return "", 0, false
			}
			continue
		}
		if ln == 0 {
			if !jumped {
				end = off + 1
			}
			break
		}
		if off+1+ln > len(msg) {
			return "", 0, false
		}
		labels = append(labels, strings.ToLower(string(msg[off+1:off+1+ln])))
		off += 1 + ln
	}
	return strings.Join(labels, "."), end, true
}

type dnsIP struct {
	IP  string
	TTL int
}

// ParseDNSResponse 返回 (qname, [(ip, ttl)], [cname...])；不是响应或没有 A/AAAA 时返回 false
func ParseDNSResponse(msg []byte) (string, []dnsIP, []string, bool) {
	if len(msg) < 12 {
		return "", nil, nil, false
	}
	flags := binary.BigEndian.Uint16(msg[2:4])
	qd := binary.BigEndian.Uint16(msg[4:6])
	an := binary.BigEndian.Uint16(msg[6:8])
	if flags&0x8000 == 0 || flags&0x000F != 0 || qd != 1 || an == 0 {
		return "", nil, nil, false
	}
	qname, off, ok := readDNSName(msg, 12)
	if !ok {
		return "", nil, nil, false
	}
	off += 4
	var ips []dnsIP
	var cnames []string
	for i := 0; i < int(an); i++ {
		_, o, ok := readDNSName(msg, off)
		if !ok {
			break
		}
		off = o
		if off+10 > len(msg) {
			break
		}
		rtype := binary.BigEndian.Uint16(msg[off:])
		ttl := int(binary.BigEndian.Uint32(msg[off+4:]))
		rdlen := int(binary.BigEndian.Uint16(msg[off+8:]))
		off += 10
		if off+rdlen > len(msg) {
			break
		}
		switch {
		case rtype == qtypeA && rdlen == 4:
			ips = append(ips, dnsIP{ipString(msg[off : off+4]), ttl})
		case rtype == qtypeAAAA && rdlen == 16:
			ips = append(ips, dnsIP{ipString(msg[off : off+16]), ttl})
		case rtype == qtypeCNAME:
			if name, _, ok := readDNSName(msg, off); ok {
				cnames = append(cnames, name)
			}
		}
		off += rdlen
	}
	if len(ips) == 0 || qname == "" {
		return "", nil, nil, false
	}
	return qname, ips, cnames, true
}

// DnsAnswer 一条嗅探到的 DNS 应答
type DnsAnswer struct {
	Client string
	Server string
	QName  string
	IPs    []dnsIP
	CNames []string
}

// ParseTZSPDNS 解析 TZSP 镜像里的 DNS 应答
func ParseTZSPDNS(data []byte) *DnsAnswer {
	frame := TZSPPayload(data)
	if frame == nil {
		return nil
	}
	src, dst, sport, _, payload := ethernetUDP(frame)
	if sport != 53 {
		return nil
	}
	qname, ips, cnames, ok := ParseDNSResponse(payload)
	if !ok {
		return nil
	}
	return &DnsAnswer{Client: dst, Server: src, QName: qname, IPs: ips, CNames: cnames}
}
