// ros-center-desktop is the graphical desktop entry point.
//
// It runs the exact same HTTP server as the Docker build, then opens the
// system browser. On Windows it is linked with -H=windowsgui and shows a
// system-tray icon (right-click -> Open / Quit); there is no console window.
package main

import (
	"io"
	"log"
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
	// In windowsgui mode there is no console to print to.
	if f, err := os.OpenFile(filepath.Join(dir, "desktop.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644); err == nil {
		log.SetOutput(io.Writer(f))
	}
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
		log.Printf("[authdb] %v", err)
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

	srv := api.NewServer(api.Config{
		DB: db, Pool: pool, Metrics: store, DPI: dpiSvc, DataDir: dataDir,
		PublicDir: filepath.Join(dir, "public"),
		Version:   api.Version,
	})
	httpServer = &http.Server{
		Addr:              "127.0.0.1:" + port,
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
	}
	url := "http://127.0.0.1:" + port + "/"
	if onStarted != nil {
		onStarted(url)
	}
	log.Printf("[desktop] ROS Center running at %s", url)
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
