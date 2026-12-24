// ros-center-desktop runs the same HTTP server as the Docker build in the
// background and opens the system browser.
//
// Windows:
//   - double-click: no console window (-H=windowsgui), no tray icon, the
//     server runs quietly in the background and the browser opens once.
//   - run install-service.bat as Administrator to register it as a Windows
//     service (auto-start, no console). The service entry point is "-service".
//
// macOS / Linux:
//   - launch: background server + browser, no terminal UI after launch.
//
// Logs always go to desktop.log next to the executable (no console needed).
package main

import (
	"context"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"time"

	"github.com/backspacem/ros-center-go/internal/api"
	"github.com/backspacem/ros-center-go/internal/authdb"
	"github.com/backspacem/ros-center-go/internal/datapath"
	"github.com/backspacem/ros-center-go/internal/dpi"
	"github.com/backspacem/ros-center-go/internal/license"
	"github.com/backspacem/ros-center-go/internal/metrics"
	"github.com/backspacem/ros-center-go/internal/routeros"
)

var httpServer *http.Server

func appDir() string {
	exe, err := os.Executable()
	if err != nil {
		exe, _ = os.Getwd()
	}
	return filepath.Dir(exe)
}

func initLog(dir string) {
	// There is no console in windowsgui / service mode, so log to a file.
	if f, err := os.OpenFile(filepath.Join(dir, "desktop.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644); err == nil {
		log.SetOutput(io.Writer(f))
	}
}

// lanIPv4 返回本机局域网 IPv4，供 DPI 自动接入使用（避免浏览器用 127.0.0.1
// 打开桌面版时把 RouterOS 的 IPFIX/TZSP 目标误配成回环地址）。
func lanIPv4() string {
	// UDP dial 只查路由表取源 IP，不会真正发出数据包。
	if c, err := net.Dial("udp4", "10.0.0.1:1"); err == nil {
		defer c.Close()
		if a, ok := c.LocalAddr().(*net.UDPAddr); ok {
			if ip := a.IP.To4(); ip != nil && !ip.IsLoopback() && !ip.IsUnspecified() {
				return ip.String()
			}
		}
	}
	ifaces, err := net.Interfaces()
	if err != nil {
		return ""
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			var ip net.IP
			switch v := a.(type) {
			case *net.IPNet:
				ip = v.IP.To4()
			case *net.IPAddr:
				ip = v.IP.To4()
			}
			if ip != nil && !ip.IsLoopback() && !ip.IsLinkLocalUnicast() && !ip.IsUnspecified() {
				return ip.String()
			}
		}
	}
	return ""
}

func startServer(onStarted func(string)) {
	dir := appDir()
	initLog(dir)

	dataDir := os.Getenv("DATA_DIR")
	if dataDir == "" {
		dataDir = filepath.Join(dir, "data")
	}
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		if cache, e := os.UserConfigDir(); e == nil {
			dataDir = filepath.Join(cache, "ROS Center", "data")
			_ = os.MkdirAll(dataDir, 0700)
			log.Printf("[desktop] app dir not writable; using %s", dataDir)
		}
	}

	port := os.Getenv("PORT")
	if port == "" {
		port = "10086"
	}

	// 全新数据目录首次启动：先建好全部分类子目录（含 db/），
	// 否则 SQLite 直接写 db/ros-center.db 会因父目录缺失报
	// "unable to open database file" (SQLITE_CANTOPEN, 14)。
	if err := datapath.EnsureDirs(dataDir); err != nil {
		log.Printf("[datapath] fatal: cannot create data directories: %v", err)
		if onStarted != nil {
			onStarted("")
		}
		return
	}

	/* 把历史散放在数据目录根目录的 JSON / 密钥归入分类子目录（幂等、不覆盖）。 */
	if moved := datapath.Migrate(dataDir); len(moved) > 0 {
		log.Printf("[datapath] organized %d file(s) into subfolders: %v", len(moved), moved)
	}
	if moved := datapath.MigrateDBFiles(dataDir); len(moved) > 0 {
		log.Printf("[datapath] organized %d database file(s) into db/: %v", len(moved), moved)
	}
	if moved := datapath.MigrateArchives(dataDir); len(moved) > 0 {
		log.Printf("[datapath] archived %d legacy file(s): %v", len(moved), moved)
	}

	db, err := authdb.Open(authdb.Config{DataDir: dataDir})
	if err != nil {
		log.Printf("[authdb] fatal: %v", err)
		// Notify so interactive launch does not hang silently with no console.
		if onStarted != nil {
			onStarted("")
		}
		return
	}
	pool := routeros.NewPool()
	var store *metrics.Store
	if st, err := metrics.Open(dataDir); err == nil {
		store = st
	}

	var dpiSvc *dpi.Service
	if svc, err := dpi.Open(dataDir); err == nil {
		dpiSvc = svc
		svc.Start()
	} else {
		log.Printf("[dpi] disabled: %v", err)
	}

	licMgr, err := license.New(dataDir, license.PublicKey())
	if err != nil {
		log.Printf("[license] init failed: %v (授权门禁将不可用)", err)
		licMgr = nil
	} else if licSt := licMgr.Status(); licSt.Required {
		log.Printf("[license] machine=%s licensed=%v tier=%s reason=%s",
			licSt.MachineID, licSt.Licensed, licSt.Tier, licSt.Reason)
	} else {
		log.Printf("[license] gate disabled (ROS_LICENSE_OFF=1 + secret/license-off.allow) — emergency bypass active")
	}

	srv := api.NewServer(api.Config{
		DB: db, Pool: pool, Metrics: store, DPI: dpiSvc, DataDir: dataDir,
		PublicDir: filepath.Join(dir, "public"),
		Version:   api.Version,
		License:   licMgr,
		LANIP:     lanIPv4,
	})
	// 默认监听所有网卡，与 Docker 版一致，便于局域网其它设备访问；
	// 如需仅本机访问，可设置 HOST=127.0.0.1。
	host := os.Getenv("HOST")
	if host == "" {
		host = "0.0.0.0"
	}
	httpServer = &http.Server{
		Addr:              net.JoinHostPort(host, port),
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
	}
	url := "http://127.0.0.1:" + port + "/"
	if onStarted != nil {
		onStarted(url)
	}
	log.Printf("[desktop] ROS Center running at %s (bind=%s, lan=%s)", url, httpServer.Addr, lanIPv4())
	if err := httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Printf("[server] %v", err)
	}
	if dpiSvc != nil {
		dpiSvc.Close()
	}
	pool.CloseAll()
	if store != nil {
		store.Close()
	}
	db.Close()
}

func shutdownServer() {
	if httpServer != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = httpServer.Shutdown(ctx)
	}
}

// runInteractive is the double-click / command-line path: start the server in
// the background, open the browser once, then stay alive without any UI.
func runInteractive() {
	ready := make(chan string, 1)
	go startServer(func(u string) { ready <- u })
	select {
	case url := <-ready:
		if url != "" {
			openBrowser(url)
		}
	case <-time.After(20 * time.Second):
		log.Printf("[desktop] server did not report ready in 20s; see desktop.log")
	}
	// Keep the process alive; the server goroutine runs until stopped.
	select {}
}

func openBrowser(url string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		// rundll32 does not create a visible cmd.exe window.
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	case "darwin":
		cmd = exec.Command("open", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	if err := cmd.Start(); err != nil {
		log.Printf("[desktop] open browser: %v", err)
	}
}

func printUsage() {
	log.Printf("ROS Center desktop\n" +
		"  (no arguments)  start in background and open the browser\n" +
		"  -service        run as a Windows service (used by install-service.bat)\n" +
		"  -h, --help      show this help")
}

func main() {
	for _, a := range os.Args[1:] {
		switch a {
		case "-h", "--help", "/?":
			printUsage()
			return
		case "-service", "--service":
			runAsService()
			return
		}
	}
	runInteractive()
}
