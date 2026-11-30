// ros-center-desktop is the graphical desktop entry point.
//
// It runs the exact same HTTP server as the Docker build, then opens the
// system browser. On Windows it is linked with -H=windowsgui, so there is
// no console window and no persistent CMD / terminal black box at all.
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
	"github.com/backspacem/ros-center-go/internal/metrics"
	"github.com/backspacem/ros-center-go/internal/routeros"
)

func main() {
	exe, err := os.Executable()
	if err != nil {
		exe, _ = os.Getwd()
	}
	appDir := filepath.Dir(exe)

	// Logs go to a file: in windowsgui mode there is no console to print to.
	if f, err := os.OpenFile(filepath.Join(appDir, "desktop.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644); err == nil {
		log.SetOutput(io.Writer(f))
		defer f.Close()
	}

	dataDir := os.Getenv("DATA_DIR")
	if dataDir == "" {
		dataDir = filepath.Join(appDir, "data")
	}
	// A .app inside /Applications is read-only: fall back to a writable location
	// so first-run registration and stats can still be saved.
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

	db, err := authdb.Open(authdb.Config{DataDir: dataDir})
	if err != nil {
		log.Fatalf("[authdb] %v", err)
	}
	defer db.Close()

	pool := routeros.NewPool()
	defer pool.CloseAll()

	var store *metrics.Store
	if st, err := metrics.Open(dataDir); err == nil {
		store = st
		defer store.Close()
	}

	srv := api.NewServer(api.Config{
		DB: db, Pool: pool, Metrics: store, DataDir: dataDir,
		PublicDir: filepath.Join(appDir, "public"),
		Version:   "v2.0.0",
	})

	httpServer := &http.Server{
		Addr:              "127.0.0.1:" + port,
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		time.Sleep(700 * time.Millisecond)
		openBrowser("http://127.0.0.1:" + port + "/")
	}()
	log.Printf("[desktop] ROS Center running at http://127.0.0.1:%s", port)
	if err := httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Printf("[server] %v", err)
	}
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
