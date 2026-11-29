package main

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// NSWorkspace launch keeps a headless Chrome out of the Dock and its recents; a plain exec does not.
const macLaunch = `ObjC.import('AppKit');
function run(argv) {
  const o = Number($.NSWorkspaceLaunchWithoutAddingToRecents) | Number($.NSWorkspaceLaunchWithoutActivation) | Number($.NSWorkspaceLaunchNewInstance) | Number($.NSWorkspaceLaunchAndHide);
  const c = $.NSMutableDictionary.dictionary;
  c.setObjectForKey($(argv.slice(1)), $.NSWorkspaceLaunchConfigurationArguments);
  c.setObjectForKey($.NSProcessInfo.processInfo.environment, $.NSWorkspaceLaunchConfigurationEnvironment);
  const e = Ref();
  const a = $.NSWorkspace.sharedWorkspace.launchApplicationAtURLOptionsConfigurationError($.NSURL.fileURLWithPath($(argv[0])), o, c, e);
  if (!a || a.isNil()) throw new Error(e[0] ? e[0].localizedDescription.js : 'launch failed');
  return Number(a.processIdentifier);
}`

// Physical pixels of the real display, for --screen-info: width height scale depth insetTop insetBottom insetLeft insetRight.
const macScreen = `ObjC.import('AppKit');
var s = $.NSScreen.mainScreen, f = s.frame, v = s.visibleFrame, k = s.backingScaleFactor;
[f.size.width*k, f.size.height*k, k, (s.canRepresentDisplayGamut($.NSDisplayGamutP3) ? 30 : 24), (f.size.height-v.origin.y-v.size.height)*k, v.origin.y*k, v.origin.x*k, (f.size.width-v.origin.x-v.size.width)*k].join(' ')`

// screenFlags makes a headless browser report the machine's real display instead of 800x600.
func screenFlags() []string {
	n := []float64{1920, 1080, 1, 24, 0, 40, 0, 0}
	if runtime.GOOS == "darwin" {
		out, _ := exec.Command("osascript", "-l", "JavaScript", "-e", macScreen).Output()
		if f := strings.Fields(string(out)); len(f) == 8 {
			for i := range n {
				n[i], _ = strconv.ParseFloat(f[i], 64)
			}
		}
	}
	if out, err := exec.Command("xrandr", "--current").Output(); runtime.GOOS == "linux" && err == nil {
		// "Screen 0: minimum 8 x 8, current 1280 x 1024, ..." Panels are not known here, so no insets.
		var w, h float64
		if _, cur, ok := strings.Cut(string(out), "current "); ok {
			if c, _ := fmt.Sscanf(cur, "%f x %f", &w, &h); c == 2 {
				n = []float64{w, h, 1, 24, 0, 0, 0, 0}
			}
		}
	}
	k := n[2]
	return []string{
		fmt.Sprintf("--screen-info={%vx%v devicePixelRatio=%v colorDepth=%v workAreaTop=%v workAreaBottom=%v workAreaLeft=%v workAreaRight=%v}", n[0], n[1], k, n[3], n[4], n[5], n[6], n[7]),
		fmt.Sprintf("--window-size=%d,%d", int((n[0]-n[6]-n[7])/k), int((n[1]-n[4]-n[5])/k)),
	}
}

func chromeArgs(l *lease) []string {
	a := []string{"--remote-debugging-port=" + strconv.Itoa(l.Port), "--remote-debugging-address=127.0.0.1", "--user-data-dir=" + l.UserDataDir,
		"--no-first-run", "--no-default-browser-check", "--disable-sync"}
	if l.Profile != "" {
		a = append(a, "--profile-directory="+l.Profile)
		if runtime.GOOS == "darwin" {
			// Chrome 158+ otherwise wipes cookies copied from another user data dir.
			a = append(a, "--disable-features=KeychainKeyProviderUserDataDirProtection")
		}
	}
	if l.Mode == "headless" {
		a = append(a, "--headless=new", "--disable-blink-features=AutomationControlled")
		a = append(a, screenFlags()...)
		if runtime.GOOS == "linux" {
			// Headless Linux has no input device, so pages would see no mouse. 4 is a fine pointer, 2 is hover.
			a = append(a, "--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2")
		}
	}
	if len(l.Extensions) > 0 {
		a = append(a, "--enable-unsafe-extension-debugging")
	}
	return append(a, "about:blank")
}

// launchChrome starts Chrome and returns its pid and DevTools websocket URL.
func launchChrome(l *lease) (int, string, error) {
	bin, err := chromeBin()
	if err != nil {
		return 0, "", err
	}
	if _, err := os.Stat(bin); err != nil {
		return 0, "", fmt.Errorf("Chrome not found at %s; set BROWSER2_CHROME_BIN", bin)
	}
	// A free port chosen here, not --remote-debugging-port=0: with 0 Chrome sets navigator.webdriver.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, "", err
	}
	l.Port = ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	args := chromeArgs(l)
	env := os.Environ()
	if runtime.GOOS != "darwin" {
		// Chrome never removes what it puts in TMPDIR. On macOS a nested dir would push its socket past the path limit.
		if l.TempDir, err = os.MkdirTemp("", "browser2-chrome-"); err != nil {
			return 0, "", err
		}
		env = append(env, "TMPDIR="+l.TempDir)
	}
	pid := 0
	app, _, isApp := strings.Cut(bin, ".app/Contents/MacOS/")
	if runtime.GOOS == "darwin" && l.Mode == "headless" && isApp {
		cmd := exec.Command("osascript", append([]string{"-l", "JavaScript", "-e", macLaunch, app + ".app"}, args...)...)
		cmd.Env = env
		out, err := cmd.CombinedOutput()
		if pid, _ = strconv.Atoi(strings.TrimSpace(string(out))); err != nil || pid == 0 {
			return 0, "", fmt.Errorf("Chrome launch through NSWorkspace failed: %s", strings.TrimSpace(string(out)))
		}
	} else {
		cmd := exec.Command(bin, args...)
		cmd.Env = env
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if err := cmd.Start(); err != nil {
			return 0, "", err
		}
		pid = cmd.Process.Pid
		go cmd.Wait()
	}
	l.ChromePid, l.ChromeStart = pid, procStart(pid)
	for deadline := time.Now().Add(15 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/json/version", l.Port))
		if err != nil {
			continue
		}
		var v struct{ WebSocketDebuggerURL string }
		json.NewDecoder(resp.Body).Decode(&v)
		resp.Body.Close()
		// The answer must come from the Chrome we started, not from something else that took the port.
		if v.WebSocketDebuggerURL != "" && ours(l) {
			return pid, v.WebSocketDebuggerURL, nil
		}
	}
	killProc(pid, l.ChromeStart)
	return 0, "", fmt.Errorf("Chrome did not become ready in 15s. Check the executable, the Linux sandbox or user-namespace policy, and the display. The sandbox is never disabled automatically")
}
