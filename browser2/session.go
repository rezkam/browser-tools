package main

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type lease struct {
	Name        string    `json:"name"`
	Purpose     string    `json:"purpose,omitempty"`
	Mode        string    `json:"mode"`
	Profile     string    `json:"profile,omitempty"`
	Clone       string    `json:"clone,omitempty"`
	HostPid     int       `json:"hostPid"`
	HostStart   string    `json:"hostStartIdentity"`
	ChromePid   int       `json:"chromePid"`
	ChromeStart string    `json:"chromeStartIdentity"`
	UserDataDir string    `json:"userDataDir"`
	TempDir     string    `json:"tempDir,omitempty"`
	StartedAt   time.Time `json:"startedAt"`
	IdleLimitMs int64     `json:"idleLimitMs"`
	LifetimeMs  int64     `json:"lifetimeMs"`
	Extensions  []string  `json:"extensions,omitempty"`
	KeepLast    int       `json:"keepLast,omitempty"`
	KeepLastNet bool      `json:"keepLastNetwork,omitempty"`
	Version     string    `json:"version"`
	Port        int       `json:"port"`
}

func sessionsDir() string           { return filepath.Join(cacheDir(), "sessions") }
func sessionDir(name string) string { return filepath.Join(sessionsDir(), name) }

func leases() []*lease {
	var out []*lease
	ents, _ := os.ReadDir(sessionsDir())
	for _, e := range ents {
		var l lease
		if readJSON(filepath.Join(sessionsDir(), e.Name(), "lease.json"), &l) == nil && l.Name == e.Name() {
			out = append(out, &l)
		}
	}
	return out
}

// lock serialises start and sweep across processes.
func lock() func() {
	os.MkdirAll(cacheDir(), 0o700)
	f, err := os.OpenFile(filepath.Join(cacheDir(), "lock"), os.O_CREATE|os.O_RDWR, 0o600)
	must(err)
	syscall.Flock(int(f.Fd()), syscall.LOCK_EX)
	return func() { f.Close() }
}

type reply struct {
	ID      int    `json:"id"`
	OK      bool   `json:"ok"`
	Result  M      `json:"result,omitempty"`
	Code    string `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
}

// request sends one command to a session host. wait bounds the whole exchange.
func request(name, cmd string, args []string, wait time.Duration) (M, error) {
	conn, err := net.DialTimeout("unix", filepath.Join(sessionDir(name), "sock"), 2*time.Second)
	if err != nil {
		return nil, errf("not_running", "session %s is not running. Start one with: browser2 start", name)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(wait + 5*time.Second))
	r := bufio.NewReaderSize(conn, 1<<20)
	var hello struct{ Version string }
	line, err := r.ReadBytes('\n')
	if err != nil || json.Unmarshal(line, &hello) != nil {
		return nil, errf("timeout", "session %s did not answer", name)
	}
	if hello.Version != version {
		return nil, errf("version_mismatch", "session %s runs version %s, this is %s. Restart it: browser2 stop --session %s", name, hello.Version, version, name)
	}
	b, _ := json.Marshal(M{"id": 1, "cmd": cmd, "args": args, "deadlineMs": wait.Milliseconds()})
	conn.Write(append(b, '\n'))
	var rep reply
	if err := json.NewDecoder(r).Decode(&rep); err != nil {
		return nil, errf("timeout", "session %s did not answer %s within %s", name, cmd, wait)
	}
	if !rep.OK {
		return nil, &cmdErr{rep.Code, rep.Message}
	}
	return rep.Result, nil
}

// pickSession resolves --session, then BROWSER2_SESSION, then the only running session.
func pickSession(f flags) (string, error) {
	if n := f.get("session", os.Getenv("BROWSER2_SESSION")); n != "" {
		return n, nil
	}
	ls := leases()
	if len(ls) == 1 {
		return ls[0].Name, nil
	}
	if len(ls) == 0 {
		return "", errf("not_running", "no session is running. Start one with: browser2 start")
	}
	return "", errf("not_running", "%d sessions are running; pass --session <name> or set BROWSER2_SESSION\n%s", len(ls), psText(false))
}

func cmdStart(args []string) (M, error) {
	_, f, err := parse(args, "headless windowed sync include-google keep keep-last-network", "profile task extension name purpose idle lifetime keep-last")
	if err != nil {
		return nil, err
	}
	cfg := loadConfig()
	unlock := lock()
	defer unlock()
	sweep(true)
	if ls := leases(); len(ls) >= maxSessions() {
		return nil, errf("at_capacity", "%d of %d sessions are running. Stop one first:\n%s", len(ls), maxSessions(), psText(false))
	}
	b := make([]byte, 6)
	rand.Read(b)
	l := &lease{Name: f.get("name", "s-"+hex.EncodeToString(b)), Purpose: f.get("purpose", ""), Mode: "headless", StartedAt: time.Now(), Version: version}
	if strings.ContainsAny(l.Name, "/. ") || isDir(sessionDir(l.Name)) {
		return nil, fmt.Errorf("session name %q is in use or not a plain name", l.Name)
	}
	idle := cfg.Limits.IdleHeadless
	if f.has("windowed") {
		l.Mode, idle = "windowed", first(cfg.Limits.IdleWindowed, "4h")
		if runtime.GOOS == "linux" && os.Getenv("DISPLAY")+os.Getenv("WAYLAND_DISPLAY") == "" {
			return nil, fmt.Errorf("no display found for --windowed; start without it to run headless")
		}
	}
	l.IdleLimitMs = limit(f.get("idle", idle), "30m").Milliseconds()
	l.LifetimeMs = limit(f.get("lifetime", cfg.Limits.Lifetime), "12h").Milliseconds()
	if f.has("keep") {
		l.IdleLimitMs = 0
	}
	l.KeepLast, _ = strconv.Atoi(f.get("keep-last", "0"))
	l.KeepLastNet = f.has("keep-last-network")
	for _, e := range f["extension"] {
		abs, _ := filepath.Abs(expand(e))
		if _, err := os.Stat(filepath.Join(abs, "manifest.json")); err != nil {
			return nil, fmt.Errorf("extension directory %s has no manifest.json", abs)
		}
		l.Extensions = append(l.Extensions, abs)
	}
	profile := first(f.get("profile", ""), cfg.TaskProfiles[f.get("task", "")], cfg.DefaultProfile)
	if profile != "" {
		if l.Profile, err = resolveProfile(cfg, profile); err != nil {
			return nil, err
		}
		if l.Clone, err = prepareClone(l.Profile, f.has("include-google"), f.has("sync")); err != nil {
			return nil, err
		}
		l.UserDataDir = l.Clone
	} else {
		l.UserDataDir = filepath.Join(cacheDir(), "fresh", l.Name)
	}
	dir := sessionDir(l.Name)
	must(os.MkdirAll(dir, 0o700))
	must(os.MkdirAll(l.UserDataDir, 0o700))
	must(writeJSON(filepath.Join(dir, "lease.json"), l))
	log, err := os.OpenFile(filepath.Join(dir, "host.log"), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	must(err)
	self, _ := os.Executable()
	host := exec.Command(self, "host", l.Name)
	host.Stdout, host.Stderr = log, log
	host.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := host.Start(); err != nil {
		os.RemoveAll(dir)
		return nil, err
	}
	log.Close()
	exited := make(chan struct{})
	go func() { host.Wait(); close(exited) }()
	for deadline := time.Now().Add(25 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		if _, err := request(l.Name, "status", nil, 2*time.Second); err == nil {
			logEvent("started", l.Name, M{"mode": l.Mode, "profile": l.Profile, "purpose": l.Purpose})
			text := fmt.Sprintf("session %s started (%s%s)\nexport BROWSER2_SESSION=%s", l.Name, l.Mode, map[bool]string{true: ", profile " + l.Profile}[l.Profile != ""], l.Name)
			// For scripts that bring their own protocol client. The host does not see their activity, so they should set --idle.
			readJSON(filepath.Join(dir, "lease.json"), l)
			return M{"text": text, "session": l.Name, "mode": l.Mode, "browserUrl": fmt.Sprintf("http://127.0.0.1:%d", l.Port)}, nil
		}
		select {
		case <-exited:
			deadline = time.Now()
		default:
		}
	}
	out, _ := os.ReadFile(filepath.Join(dir, "host.log"))
	readJSON(filepath.Join(dir, "lease.json"), l)
	reap(l, "start-failed")
	return nil, fmt.Errorf("session did not start: %s", strings.TrimSpace(string(out)))
}

// ours is the last check before killing a browser: it must still be the Chrome we launched on our directory.
func ours(l *lease) bool {
	if !alive(l.ChromePid, l.ChromeStart) || !strings.HasPrefix(l.UserDataDir, cacheDir()+string(filepath.Separator)) {
		return false
	}
	out, _ := exec.Command("ps", "-o", "command=", "-p", strconv.Itoa(l.ChromePid)).Output()
	return strings.Contains(string(out), "--user-data-dir="+l.UserDataDir)
}

// reap ends a session whose host cannot do it, then removes what the session owned (spec 7.3).
func reap(l *lease, why string) bool {
	if l.HostPid > 0 && l.HostPid != os.Getpid() {
		killProc(l.HostPid, l.HostStart)
	}
	if ours(l) && !killProc(l.ChromePid, l.ChromeStart) {
		return false // never delete the files of a browser that is still running
	}
	cleanup(l, why)
	return true
}

func cleanup(l *lease, why string) {
	inCache := func(p string) bool { return strings.HasPrefix(p, cacheDir()+string(filepath.Separator)) }
	if l.TempDir != "" && strings.HasPrefix(filepath.Base(l.TempDir), "browser2-chrome-") {
		os.RemoveAll(l.TempDir)
	}
	if l.Clone == "" && inCache(l.UserDataDir) {
		os.RemoveAll(l.UserDataDir)
	} else if l.Clone != "" {
		now := time.Now()
		os.Chtimes(filepath.Join(l.Clone, "clone.json"), now, now)
	}
	logEvent(why, l.Name, M{"ageSeconds": int(time.Since(l.StartedAt).Seconds())})
	os.RemoveAll(sessionDir(l.Name))
}

func stopOne(l *lease, clean bool) string {
	_, err := request(l.Name, "stop", nil, 2*time.Second)
	// The host answers first and then shuts down; give it time to finish recordings and close Chrome.
	for i := 0; err == nil && i < 300 && isDir(sessionDir(l.Name)); i++ {
		time.Sleep(100 * time.Millisecond)
	}
	if isDir(sessionDir(l.Name)) {
		// The host is hung or gone: end the session from its lease.
		readJSON(filepath.Join(sessionDir(l.Name), "lease.json"), l)
		if !reap(l, "stopped") {
			return fmt.Sprintf("FAILED to stop %s: Chrome pid %d is still running", l.Name, l.ChromePid)
		}
	}
	if clean && l.Clone != "" {
		os.RemoveAll(l.Clone)
	}
	return "stopped " + l.Name
}

func cmdStop(args []string) (M, error) {
	_, f, err := parse(args, "all clean", "")
	if err != nil {
		return nil, err
	}
	var out []string
	if f.has("all") {
		for _, l := range leases() {
			out = append(out, stopOne(l, f.has("clean")))
		}
		if len(out) == 0 {
			out = []string{"no sessions running"}
		}
	} else {
		name, err := pickSession(f)
		if err != nil {
			return nil, err
		}
		var l lease
		if readJSON(filepath.Join(sessionDir(name), "lease.json"), &l) != nil {
			return nil, errf("not_running", "session %s is not running", name)
		}
		out = append(out, stopOne(&l, f.has("clean")))
	}
	text := strings.Join(out, "\n")
	if strings.Contains(text, "FAILED") {
		return nil, fmt.Errorf("%s", text)
	}
	return M{"text": text}, nil
}

func psText(events bool) string {
	if events {
		b, _ := os.ReadFile(filepath.Join(cacheDir(), "events.jsonl"))
		lines := strings.Split(strings.TrimSpace(string(b)), "\n")
		if len(lines) > 40 {
			lines = lines[len(lines)-40:]
		}
		return strings.Join(lines, "\n")
	}
	ls := leases()
	if len(ls) == 0 {
		return "no sessions running"
	}
	rss := map[int]int64{}
	out, _ := exec.Command("ps", "-axo", "pgid=,rss=").Output()
	for _, line := range strings.Split(string(out), "\n") {
		if p := strings.Fields(line); len(p) == 2 {
			g, _ := strconv.Atoi(p[0])
			kb, _ := strconv.ParseInt(p[1], 10, 64)
			rss[g] += kb * 1024
		}
	}
	rows := []string{fmt.Sprintf("%-16s %-9s %-14s %6s %6s %8s %9s %9s  %s", "SESSION", "MODE", "PROFILE", "AGE", "IDLE", "EXPIRES", "MEMORY", "DISK", "PURPOSE")}
	for _, l := range ls {
		idle, expires := "?", "?"
		if r, err := request(l.Name, "status", nil, 2*time.Second); err == nil {
			idle = dur(time.Duration(r["idleMs"].(float64)) * time.Millisecond)
			expires = dur(time.Duration(r["expiresMs"].(float64)) * time.Millisecond)
		}
		rows = append(rows, fmt.Sprintf("%-16s %-9s %-14s %6s %6s %8s %9s %9s  %s", l.Name, l.Mode, first(l.Profile, "(fresh)"), dur(time.Since(l.StartedAt)), idle, expires, size(rss[l.ChromePid]), size(dirSize(l.UserDataDir)), l.Purpose))
	}
	return strings.Join(rows, "\n")
}

// sweep reclaims what dead or stuck hosts left behind, and applies the disk rules (spec 7.4).
func sweep(locked bool) {
	stamp := filepath.Join(cacheDir(), "sweep")
	if st, err := os.Stat(stamp); err == nil && time.Since(st.ModTime()) < time.Minute && !locked {
		return
	}
	if !locked {
		defer lock()()
	}
	os.WriteFile(stamp, nil, 0o600)
	// If the process table cannot be read, every process looks dead. Remove nothing.
	if procStart(os.Getpid()) == "" {
		return
	}
	cfg := loadConfig()
	inUse := map[string]bool{}
	for _, l := range leases() {
		over := time.Since(l.StartedAt) > time.Duration(l.LifetimeMs)*time.Millisecond+time.Minute
		if !alive(l.HostPid, l.HostStart) {
			reap(l, "reaped")
		} else if _, err := request(l.Name, "status", nil, 2*time.Second); err != nil && over {
			reap(l, "reaped")
		} else {
			inUse[l.Clone] = true
		}
	}
	// Session directories with no readable lease are half-written starts; start holds the lock, so they are dead.
	ents, _ := os.ReadDir(sessionsDir())
	for _, e := range ents {
		if _, err := os.Stat(filepath.Join(sessionsDir(), e.Name(), "lease.json")); err != nil {
			os.RemoveAll(filepath.Join(sessionsDir(), e.Name()))
		}
	}
	keep := limit(cfg.Limits.CloneRetention, "24h")
	clones, _ := os.ReadDir(filepath.Join(cacheDir(), "clones"))
	for _, e := range clones {
		p := filepath.Join(cacheDir(), "clones", e.Name())
		if st, err := os.Stat(filepath.Join(p, "clone.json")); !inUse[p] && (err != nil || time.Since(st.ModTime()) > keep) {
			os.RemoveAll(p)
			logEvent("pruned", "", M{"clone": e.Name()})
		}
	}
	// Artifacts: by age, then oldest first over the size budget.
	type art struct {
		path string
		mod  time.Time
		size int64
	}
	var arts []art
	var total int64
	root := artifactDir()
	keep = limit(cfg.Limits.ArtifactRetention, "168h")
	top, _ := os.ReadDir(root)
	for _, e := range top {
		p := filepath.Join(root, e.Name())
		st, err := os.Stat(p)
		if err != nil {
			continue
		}
		a := art{p, st.ModTime(), st.Size()}
		if st.IsDir() {
			a.size = dirSize(p)
		}
		if time.Since(a.mod) > keep {
			os.RemoveAll(p)
			continue
		}
		arts = append(arts, a)
		total += a.size
	}
	budget := cfg.Limits.ArtifactBudget
	if budget == 0 {
		budget = 1 << 30
	}
	sort.Slice(arts, func(i, j int) bool { return arts[i].mod.Before(arts[j].mod) })
	for _, a := range arts {
		if total <= budget {
			break
		}
		os.RemoveAll(a.path)
		total -= a.size
	}
}
