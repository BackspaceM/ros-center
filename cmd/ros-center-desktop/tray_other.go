//go:build !windows

package main

// runAsService is only meaningful on Windows. On other platforms the
// "-service" argument simply uses the normal background path.
func runAsService() {
	runInteractive()
}
