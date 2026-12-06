package dpi

import (
	"encoding/binary"
	"net/netip"
	"sync"
)

// IPFIX (v10) 与 NetFlow v9 解码。RouterOS 的 /ip traffic-flow 两种都支持。
const (
	fOctets      = 1
	fPackets     = 2
	fProto       = 4
	fSrcPort     = 7
	fSrcV4       = 8
	fInIf        = 10
	fDstPort     = 11
	fDstV4       = 12
	fOutIf       = 14
	fSrcV6       = 27
	fDstV6       = 28
	fSrcMAC      = 56
	fDstMAC      = 80
	fPostSrcV4   = 225
	fPostDstV4   = 226
	fPostSrcPort = 227
	fPostDstPort = 228
)

const (
	maxFields    = 256
	maxTemplates = 1024
)

// FlowRecord 一条能用于统计的流记录
type FlowRecord struct {
	Src, Dst                     string
	PostSrc, PostDst             string
	SrcMAC, DstMAC               string
	Proto                        int
	SrcPort, DstPort             int
	PostSrcPort, PostDstPort     int
	Bytes, Packets               int64
	InIf, OutIf                  int
}

type templateField struct {
	fid   int
	len   int
	enterprise bool
}

type templateKey struct {
	exporter string
	version  int
	domain   uint32
	tid      uint16
}

type decoderStats struct {
	Packets    int64
	Records    int64
	NoTemplate int64
	Errors     int64
}

// FlowDecoder 解析 IPFIX / v9 数据包
type FlowDecoder struct {
	mu        sync.Mutex
	templates map[templateKey][]templateField
	order     []templateKey
	Stats     decoderStats
}

func NewFlowDecoder() *FlowDecoder {
	return &FlowDecoder{templates: map[templateKey][]templateField{}}
}

func (d *FlowDecoder) TemplateCount() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.templates)
}

func (d *FlowDecoder) Decode(data []byte, exporter string) []FlowRecord {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.Stats.Packets++
	if len(data) < 4 {
		d.Stats.Errors++
		return nil
	}
	ver := binary.BigEndian.Uint16(data)
	var out []FlowRecord
	switch ver {
	case 10:
		out = d.ipfix(data, exporter)
	case 9:
		out = d.v9(data, exporter)
	default:
		d.Stats.Errors++
	}
	return out
}

func (d *FlowDecoder) store(key templateKey, fields []templateField) bool {
	if len(fields) > maxFields {
		d.Stats.Errors++
		return false
	}
	if _, exists := d.templates[key]; !exists {
		if len(d.templates) >= maxTemplates {
			old := d.order[0]
			d.order = d.order[1:]
			delete(d.templates, old)
		}
		d.order = append(d.order, key)
	}
	d.templates[key] = fields
	return true
}

func (d *FlowDecoder) ipfix(data []byte, exporter string) []FlowRecord {
	if len(data) < 16 {
		d.Stats.Errors++
		return nil
	}
	length := int(binary.BigEndian.Uint16(data[2:4]))
	domain := binary.BigEndian.Uint32(data[12:16])
	end := len(data)
	if length < end {
		end = length
	}
	var out []FlowRecord
	off := 16
	for off+4 <= end {
		setID := binary.BigEndian.Uint16(data[off:])
		setLen := int(binary.BigEndian.Uint16(data[off+2:]))
		if setLen < 4 || off+setLen > len(data) {
			d.Stats.Errors++
			return out
		}
		body := data[off+4 : off+setLen]
		key := templateKey{exporter, 10, domain, setID}
		switch {
		case setID == 2:
			d.ipfixTemplates(body, templateKey{exporter, 10, domain, 0}, false)
		case setID == 3:
			d.ipfixTemplates(body, templateKey{exporter, 10, domain, 0}, true)
		case setID >= 256:
			out = append(out, d.records(body, key)...)
		}
		off += setLen
	}
	return out
}

func (d *FlowDecoder) ipfixTemplates(body []byte, base templateKey, options bool) {
	off := 0
	for off+4 <= len(body) {
		tid := binary.BigEndian.Uint16(body[off:])
		count := int(binary.BigEndian.Uint16(body[off+2:]))
		off += 4
		if tid < 256 {
			break
		}
		if options {
			off += 2
		}
		fields := make([]templateField, 0, count)
		bad := false
		for i := 0; i < count; i++ {
			if off+4 > len(body) {
				bad = true
				break
			}
			fid := binary.BigEndian.Uint16(body[off:])
			flen := int(binary.BigEndian.Uint16(body[off+2:]))
			off += 4
			ent := false
			if fid&0x8000 != 0 {
				fid &= 0x7FFF
				if off+4 > len(body) {
					bad = true
					break
				}
				off += 4
				ent = true
			}
			fields = append(fields, templateField{int(fid), flen, ent})
		}
		if bad {
			return
		}
		if options {
			for i := range fields {
				fields[i].fid = -1
			}
		}
		key := base
		key.tid = tid
		if !d.store(key, fields) {
			return
		}
	}
}

func (d *FlowDecoder) v9(data []byte, exporter string) []FlowRecord {
	if len(data) < 20 {
		d.Stats.Errors++
		return nil
	}
	sourceID := binary.BigEndian.Uint32(data[16:20])
	var out []FlowRecord
	off := 20
	for off+4 <= len(data) {
		setID := binary.BigEndian.Uint16(data[off:])
		setLen := int(binary.BigEndian.Uint16(data[off+2:]))
		if setLen < 4 || off+setLen > len(data) {
			d.Stats.Errors++
			return out
		}
		body := data[off+4 : off+setLen]
		base := templateKey{exporter, 9, sourceID, 0}
		switch {
		case setID == 0:
			d.v9Templates(body, base)
		case setID == 1:
			d.v9Options(body, base)
		case setID >= 256:
			key := base
			key.tid = setID
			out = append(out, d.records(body, key)...)
		}
		off += setLen
	}
	return out
}

func (d *FlowDecoder) v9Templates(body []byte, base templateKey) {
	off := 0
	for off+4 <= len(body) {
		tid := binary.BigEndian.Uint16(body[off:])
		count := int(binary.BigEndian.Uint16(body[off+2:]))
		off += 4
		if tid < 256 {
			break
		}
		fields := make([]templateField, 0, count)
		bad := false
		for i := 0; i < count; i++ {
			if off+4 > len(body) {
				bad = true
				break
			}
			fid := binary.BigEndian.Uint16(body[off:])
			flen := int(binary.BigEndian.Uint16(body[off+2:]))
			off += 4
			fields = append(fields, templateField{int(fid), flen, false})
		}
		if bad {
			return
		}
		key := base
		key.tid = tid
		if !d.store(key, fields) {
			return
		}
	}
}

func (d *FlowDecoder) v9Options(body []byte, base templateKey) {
	off := 0
	for off+6 <= len(body) {
		tid := binary.BigEndian.Uint16(body[off:])
		scopeLen := int(binary.BigEndian.Uint16(body[off+2:]))
		optLen := int(binary.BigEndian.Uint16(body[off+4:]))
		off += 6
		if tid < 256 {
			break
		}
		fields := make([]templateField, 0, (scopeLen+optLen)/4)
		bad := false
		for i := 0; i < (scopeLen+optLen)/4; i++ {
			if off+4 > len(body) {
				bad = true
				break
			}
			flen := int(binary.BigEndian.Uint16(body[off+2:]))
			off += 4
			fields = append(fields, templateField{-1, flen, false})
		}
		if bad {
			return
		}
		key := base
		key.tid = tid
		if !d.store(key, fields) {
			return
		}
	}
}

func (d *FlowDecoder) records(body []byte, key templateKey) []FlowRecord {
	fields, ok := d.templates[key]
	if !ok || len(fields) == 0 {
		if !ok {
			d.Stats.NoTemplate++
		}
		return nil
	}
	minLen := 0
	for _, f := range fields {
		if f.len == 65535 {
			minLen++
		} else {
			minLen += f.len
		}
	}
	if minLen == 0 {
		d.Stats.Errors++
		return nil
	}
	var out []FlowRecord
	off := 0
	for len(body)-off >= minLen {
		var rec FlowRecord
		var haveBytes bool
		bad := false
		for _, f := range fields {
			flen := f.len
			if flen == 65535 {
				if off >= len(body) {
					bad = true
					break
				}
				flen = int(body[off])
				off++
				if flen == 255 {
					if off+2 > len(body) {
						bad = true
						break
					}
					flen = int(binary.BigEndian.Uint16(body[off:]))
					off += 2
				}
			}
			if off+flen > len(body) {
				bad = true
				break
			}
			raw := body[off : off+flen]
			off += flen
			if f.enterprise || f.fid < 0 {
				continue
			}
			switch f.fid {
			case fOctets:
				rec.Bytes = beInt(raw)
				haveBytes = true
			case fPackets:
				rec.Packets = beInt(raw)
			case fProto:
				rec.Proto = int(beInt(raw))
			case fSrcPort:
				rec.SrcPort = int(beInt(raw))
			case fDstPort:
				rec.DstPort = int(beInt(raw))
			case fInIf:
				rec.InIf = int(beInt(raw))
			case fOutIf:
				rec.OutIf = int(beInt(raw))
			case fSrcV4, fSrcV6:
				rec.Src = rawIP(raw)
			case fDstV4, fDstV6:
				rec.Dst = rawIP(raw)
			case fPostSrcV4:
				rec.PostSrc = rawIP(raw)
			case fPostDstV4:
				rec.PostDst = rawIP(raw)
			case fPostSrcPort:
				rec.PostSrcPort = int(beInt(raw))
			case fPostDstPort:
				rec.PostDstPort = int(beInt(raw))
			case fSrcMAC:
				rec.SrcMAC = rawMAC(raw)
			case fDstMAC:
				rec.DstMAC = rawMAC(raw)
			}
		}
		if bad {
			break
		}
		if haveBytes {
			out = append(out, rec)
		}
	}
	d.Stats.Records += int64(len(out))
	return out
}

func beInt(b []byte) int64 {
	var v int64
	for _, c := range b {
		v = v<<8 | int64(c)
	}
	return v
}

func rawIP(b []byte) string {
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

func rawMAC(b []byte) string {
	if len(b) != 6 {
		return ""
	}
	const hexd = "0123456789ABCDEF"
	out := make([]byte, 17)
	j := 0
	for i, c := range b {
		if i > 0 {
			out[j] = ':'
			j++
		}
		out[j] = hexd[c>>4]
		out[j+1] = hexd[c&0xF]
		j += 2
	}
	return string(out)
}
