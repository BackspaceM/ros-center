//go:build windows

package main

import (
	"log"
	"time"

	"golang.org/x/sys/windows/svc"
)

// runAsService is invoked with the "-service" argument by install-service.bat
// (or by the Service Control Manager directly). It blocks until the service is
// stopped. If the process is not actually running in a service context it
// falls back to the interactive path.
func runAsService() {
	inService, err := svc.IsWindowsService()
	if err != nil || !inService {
		// Not launched by the SCM (e.g. user ran "-service" by hand):
		// behave like the normal double-click path.
		runInteractive()
		return
	}
	if err := svc.Run("ROSCenter", &rosCenterService{}); err != nil {
		log.Printf("[service] run failed: %v", err)
	}
}

type rosCenterService struct{}

func (s *rosCenterService) Execute(args []string, req <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	const accepted = svc.AcceptStop | svc.AcceptShutdown
	status <- svc.Status{State: svc.StartPending}

	// Start the HTTP server. No browser is opened in service mode.
	ready := make(chan string, 1)
	go startServer(func(u string) { ready <- u })
	select {
	case u := <-ready:
		if u == "" {
			log.Printf("[service] server failed to start")
			status <- svc.Status{State: svc.Stopped}
			return true, 1
		}
	case <-time.After(20 * time.Second):
		log.Printf("[service] server start timed out")
		status <- svc.Status{State: svc.Stopped}
		return true, 1
	}

	status <- svc.Status{State: svc.Running, Accepts: accepted}
	for {
		select {
		case c := <-req:
			switch c.Cmd {
			case svc.Interrogate:
				status <- c.CurrentStatus
			case svc.Stop, svc.Shutdown:
				status <- svc.Status{State: svc.StopPending}
				shutdownServer()
				return false, 0
			default:
			}
		}
	}
}
