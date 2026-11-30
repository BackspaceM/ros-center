package api

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// 极简 FTP 客户端：只用于从 RouterOS 取回 /export 生成的 .rsc 与 .backup 文件。
// RouterOS 的 FTP 只支持 USER/PASS、TYPE I、PASV、RETR、DELE 这几个命令。

type ftpSession struct {
	ctrl net.Conn
	r    *bufio.Reader
}

var ftpPasvRe = regexp.MustCompile(`(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)`)

func ftpOpen(host string, port int, timeout time.Duration) (*ftpSession, error) {
	addr := net.JoinHostPort(host, strconv.Itoa(port))
	conn, err := net.DialTimeout("tcp", addr, timeout)
	if err != nil {
		return nil, err
	}
	_ = conn.SetDeadline(time.Now().Add(timeout))
	f := &ftpSession{ctrl: conn, r: bufio.NewReader(conn)}
	code, msg, err := f.readReply()
	if err != nil {
		conn.Close()
		return nil, err
	}
	if code != 220 {
		conn.Close()
		return nil, fmt.Errorf("FTP %d: %s", code, msg)
	}
	return f, nil
}

func (f *ftpSession) close() {
	if f == nil || f.ctrl == nil {
		return
	}
	_, _ = f.ctrl.Write([]byte("QUIT\r\n"))
	f.ctrl.Close()
}

// readReply 读取一行或多行响应（123-... 直到 123 空格 结束），返回三位状态码与文本。
func (f *ftpSession) readReply() (int, string, error) {
	line, err := f.r.ReadString('\n')
	if err != nil {
		return 0, "", err
	}
	line = strings.TrimRight(line, "\r\n")
	if len(line) < 3 {
		return 0, "", fmt.Errorf("FTP 响应不完整: %q", line)
	}
	code, err := strconv.Atoi(line[:3])
	if err != nil {
		return 0, "", fmt.Errorf("FTP 响应无法解析: %q", line)
	}
	text := line
	if len(line) > 3 && line[3] == '-' {
		prefix := line[:3] + " "
		for {
			next, err := f.r.ReadString('\n')
			if err != nil {
				return 0, "", err
			}
			next = strings.TrimRight(next, "\r\n")
			text = next
			if strings.HasPrefix(next, prefix) {
				break
			}
		}
	}
	return code, text[4:], nil
}

func (f *ftpSession) cmd(format string, args ...any) (int, string, error) {
	line := fmt.Sprintf(format, args...)
	if _, err := f.ctrl.Write([]byte(line + "\r\n")); err != nil {
		return 0, "", err
	}
	return f.readReply()
}

func ftpRetrieveBuffer(host string, port int, user, pass, remote string, timeout time.Duration, keepRemote bool) ([]byte, error) {
	f, err := ftpOpen(host, port, timeout)
	if err != nil {
		return nil, err
	}
	defer f.close()

	code, msg, err := f.cmd("USER %s", user)
	if err != nil {
		return nil, err
	}
	if code == 331 {
		if code, msg, err = f.cmd("PASS %s", pass); err != nil {
			return nil, err
		}
	}
	if code != 230 && code != 202 {
		return nil, fmt.Errorf("FTP 登录失败 %d: %s", code, msg)
	}
	if code, msg, err = f.cmd("TYPE I"); err != nil {
		return nil, err
	}
	if code != 200 {
		return nil, fmt.Errorf("FTP %d: %s", code, msg)
	}
	code, msg, err = f.cmd("PASV")
	if err != nil {
		return nil, err
	}
	m := ftpPasvRe.FindStringSubmatch(msg)
	if code != 227 || m == nil {
		return nil, fmt.Errorf("FTP PASV 响应无法解析: %s", msg)
	}
	p1, _ := strconv.Atoi(m[5])
	p2, _ := strconv.Atoi(m[6])
	// RouterOS 在 NAT 后可能返回不可达地址，回退到控制连接的对端地址。
	dataHost := strings.Join(m[1:5], ".")
	dataPort := p1<<8 | p2
	dataAddr := net.JoinHostPort(dataHost, strconv.Itoa(dataPort))
	dataConn, err := net.DialTimeout("tcp", dataAddr, timeout)
	if err != nil {
		if host, _, splitErr := net.SplitHostPort(f.ctrl.RemoteAddr().String()); splitErr == nil && host != dataHost {
			dataAddr = net.JoinHostPort(host, strconv.Itoa(dataPort))
			dataConn, err = net.DialTimeout("tcp", dataAddr, timeout)
		}
		if err != nil {
			return nil, err
		}
	}
	defer dataConn.Close()
	_ = dataConn.SetDeadline(time.Now().Add(timeout))

	code, msg, err = f.cmd("RETR %s", remote)
	if err != nil {
		return nil, err
	}
	if code != 150 && code != 125 {
		return nil, fmt.Errorf("FTP %d: %s", code, msg)
	}
	buf, err := io.ReadAll(io.LimitReader(dataConn, 16<<20))
	if err != nil {
		return nil, err
	}
	dataConn.Close()
	code, msg, err = f.readReply()
	if err != nil {
		return nil, err
	}
	if code != 226 && code != 250 {
		return nil, fmt.Errorf("FTP 传输失败 %d: %s", code, msg)
	}
	if !keepRemote {
		_, _, _ = f.cmd("DELE %s", remote)
	}
	return buf, nil
}
