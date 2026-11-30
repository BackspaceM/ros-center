//go:build !windows

package main

func main() {
	ready := make(chan string, 1)
	go startServer(func(u string) { ready <- u })
	// Wait for the server to bind, then open the browser.
	url := <-ready
	openBrowser(url)
	// Block forever; the server goroutine runs until the process is killed.
	select {}
}
