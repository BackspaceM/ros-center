//go:build windows

package main

import (
	_ "embed"
	"log"

	"github.com/getlantern/systray"
)

//go:embed tray-icon.png
var trayIcon []byte

func main() {
	systray.Run(onTrayReady, onTrayExit)
}

func onTrayReady() {
	systray.SetIcon(trayIcon)
	systray.SetTitle("ROS Center")
	systray.SetTooltip("ROS Center - RouterOS Control Center")

	mOpen := systray.AddMenuItem("打开控制面板 / Open Dashboard", "Open ROS Center in browser")
	mQuit := systray.AddMenuItem("退出 / Quit", "Exit ROS Center")

	// Start the HTTP server in the background.
	ready := make(chan string, 1)
	go startServer(func(u string) { ready <- u })
	url := <-ready

	go func() {
		// Open the browser once at startup.
		openBrowser(url)
		for {
			select {
			case <-mOpen.ClickedCh:
				openBrowser(url)
			case <-mQuit.ClickedCh:
				systray.Quit()
				return
			}
		}
	}()
}

func onTrayExit() {
	log.Printf("[desktop] exiting")
}
