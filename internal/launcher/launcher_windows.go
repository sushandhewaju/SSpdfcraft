//go:build windows

package launcher

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"unsafe"
)

var (
	user32DLL   = syscall.NewLazyDLL("user32.dll")
	messageBoxW = user32DLL.NewProc("MessageBoxW")
)

const (
	mbOK            = 0x00000000
	mbIconWarning   = 0x00000030
	mbSetForeground = 0x00010000
)

// ShowMessageBox displays a native Windows dialog box using user32.dll without CGO.
func ShowMessageBox(title, message string) error {
	titlePtr, err := syscall.UTF16PtrFromString(title)
	if err != nil {
		return err
	}
	msgPtr, err := syscall.UTF16PtrFromString(message)
	if err != nil {
		return err
	}
	ret, _, callErr := messageBoxW.Call(
		0,
		uintptr(unsafe.Pointer(msgPtr)),
		uintptr(unsafe.Pointer(titlePtr)),
		uintptr(mbOK|mbIconWarning|mbSetForeground),
	)
	if ret == 0 && callErr != nil && callErr != syscall.Errno(0) {
		return callErr
	}
	return nil
}

// OpenAppWindow launches the local UI in a standalone Chromium/Edge desktop app window on Windows,
// falling back to the system default browser if none are installed.
func OpenAppWindow(url string) error {
	candidates := browserCandidates()
	profileDir := filepath.Join(AppDataDir(), "AppProfile")
	_ = os.MkdirAll(profileDir, 0o755)

	for _, bin := range candidates {
		if _, err := os.Stat(bin); err == nil {
			cmd := exec.Command(
				bin,
				"--app="+url,
				"--window-size=1380,880",
				"--user-data-dir="+profileDir,
				"--no-first-run",
				"--no-default-browser-check",
				"--disable-features=Translate",
			)
			cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: false}
			if err := cmd.Start(); err == nil {
				return nil
			}
		}
	}

	// Fallback: open in default browser
	cmd := exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd.Start()
}

func browserCandidates() []string {
	pf := os.Getenv("ProgramFiles")
	pf86 := os.Getenv("ProgramFiles(x86)")
	local := os.Getenv("LOCALAPPDATA")

	paths := []string{}
	add := func(base string, rel ...string) {
		if base == "" {
			return
		}
		parts := append([]string{base}, rel...)
		paths = append(paths, filepath.Join(parts...))
	}

	// Prefer Microsoft Edge (preinstalled on Windows 10/11), then Chrome, then Brave
	add(pf86, "Microsoft", "Edge", "Application", "msedge.exe")
	add(pf, "Microsoft", "Edge", "Application", "msedge.exe")
	add(local, "Microsoft", "Edge", "Application", "msedge.exe")

	add(pf, "Google", "Chrome", "Application", "chrome.exe")
	add(pf86, "Google", "Chrome", "Application", "chrome.exe")
	add(local, "Google", "Chrome", "Application", "chrome.exe")

	add(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")
	add(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")

	return paths
}
