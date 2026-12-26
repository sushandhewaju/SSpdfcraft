//go:build !windows

package launcher

import (
	"os/exec"
	"runtime"
)

// OpenAppWindow opens the local SSpdfcraft UI in the default browser on macOS or Linux.
func OpenAppWindow(url string) error {
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", url).Start()
	default:
		return exec.Command("xdg-open", url).Start()
	}
}

// ShowMessageBox is a no-op on non-Windows platforms where stderr/logs are available.
func ShowMessageBox(title, message string) error {
	return nil
}
