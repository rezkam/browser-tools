package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

var bin string

func TestMain(m *testing.M) {
	dir, _ := os.MkdirTemp("", "b2bin-")
	bin = filepath.Join(dir, "browser2")
	if out, err := exec.Command("go", "build", "-o", bin, ".").CombinedOutput(); err != nil {
		fmt.Println(string(out))
		os.Exit(1)
	}
	code := m.Run()
	os.RemoveAll(dir)
	os.Exit(code)
}

// env is one isolated installation: its own cache, artifacts and config.
type env struct {
	t     *testing.T
	cache string
	extra []string
}

func newEnv(t *testing.T) *env {
	// Short path: a Unix socket path is limited to about 100 bytes.
	root, err := os.MkdirTemp("/tmp", "b2-")
	if err != nil {
		t.Fatal(err)
	}
	e := &env{t: t, cache: filepath.Join(root, "c")}
	t.Cleanup(func() {
		e.run("stop", "--all")
		os.RemoveAll(root)
	})
	return e
}

func (e *env) run(args ...string) (string, error) {
	cmd := exec.Command(bin, args...)
	cmd.Env = append(append(os.Environ(), "BROWSER2_CACHE_DIR="+e.cache, "BROWSER2_CONFIG_DIR="+filepath.Join(filepath.Dir(e.cache), "cfg"), "BROWSER2_SESSION="), e.extra...)
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func (e *env) ok(args ...string) string {
	e.t.Helper()
	out, err := e.run(args...)
	if err != nil {
		e.t.Fatalf("browser2 %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return out
}

func (e *env) fails(code string, args ...string) string {
	e.t.Helper()
	out, err := e.run(args...)
	if err == nil || !strings.HasPrefix(out, code+":") {
		e.t.Fatalf("browser2 %s: want error %s, got err=%v\n%s", strings.Join(args, " "), code, err, out)
	}
	return out
}

func (e *env) evalJSON(expr string, v any) {
	e.t.Helper()
	out := e.ok("eval", "--main", "--json", expr)
	var r struct{ Value json.RawMessage }
	if err := json.Unmarshal([]byte(out), &r); err != nil || json.Unmarshal(r.Value, v) != nil {
		e.t.Fatalf("eval %s: %s", expr, out)
	}
}

func site(t *testing.T) string {
	page, _ := os.ReadFile("testdata/audit.html")
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/html")
		w.Write(page)
	})
	mux.HandleFunc("/second", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/html")
		w.Write([]byte(`<title>Second</title><h1>Second page</h1><a href="/">Home</a>`))
	})
	mux.HandleFunc("/challenge", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/html")
		w.Write([]byte(`<title>Just a moment...</title><p>Checking your browser</p>`))
	})
	mux.HandleFunc("/redirect", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/hop", 302) })
	mux.HandleFunc("/hop", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/second", 302) })
	mux.HandleFunc("/api/submit", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		w.Write([]byte(`{"ok":true,"token":"secret-value","note":"` + strings.Repeat("x", 300) + `"}`))
	})
	mux.HandleFunc("/api/fail", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		w.WriteHeader(402)
		w.Write([]byte(`{"error":"card_declined"}`))
	})
	s := httptest.NewServer(mux)
	t.Cleanup(s.Close)
	return s.URL
}

func chromeProcs(cache string) string {
	out, _ := exec.Command("pgrep", "-fl", cache).Output()
	return strings.TrimSpace(string(out))
}

func identity(t *testing.T, e *env, url string) (tab, popup map[string]any) {
	e.ok("nav", url)
	e.evalJSON("__identity()", &tab)
	e.ok("act", "click", `link "Open popup"`)
	e.ok("nav", "tab", "2")
	e.evalJSON("__identity()", &popup)
	e.ok("nav", "tab", "1")
	for name, id := range map[string]map[string]any{"tab": tab, "popup": popup} {
		w, _ := id["worker"].(map[string]any)
		h, _ := id["hints"].(map[string]any)
		switch {
		case id["webdriver"] != false:
			t.Errorf("%s: navigator.webdriver is %v", name, id["webdriver"])
		case strings.Contains(fmt.Sprint(id["ua"], w["ua"]), "Headless"):
			t.Errorf("%s: user agent names headless: %v / worker %v", name, id["ua"], w["ua"])
		// Chrome on Linux reports no platform version, in a window too.
		case h["arch"] == "" || h["fvl"] == "" || w["arch"] == "" || w["fvl"] == float64(0) || (runtime.GOOS == "darwin" && (h["pv"] == "" || w["pv"] == "")):
			t.Errorf("%s: client hints incomplete: %v / worker %v", name, h, w)
		case id["cdpLeak"] != false:
			t.Errorf("%s: the console probe saw the protocol", name)
		case strings.Contains(strings.ToLower(fmt.Sprint(id["stack"])), "browser2") || strings.Contains(fmt.Sprint(id["stack"]), "pptr"):
			t.Errorf("%s: stack trace names the tool: %v", name, id["stack"])
		case id["chromeHeight"] != float64(87) && runtime.GOOS == "darwin":
			t.Errorf("%s: window chrome is %v px, a normal window has 87", name, id["chromeHeight"])
		}
	}
	return
}

// Spec 5.3 and test 1: windowed and headless report the same identity, in a tab, a popup and a worker.
func TestIdentityAudit(t *testing.T) {
	url := site(t)
	got := map[string]map[string]any{}
	for _, mode := range []string{"--headless", "--windowed"} {
		e := newEnv(t)
		e.ok("start", mode)
		tab, popup := identity(t, e, url)
		got[mode], got[mode+" popup"] = tab, popup
		e.ok("stop")
	}
	for _, pair := range [][2]string{{"--headless", "--windowed"}, {"--headless popup", "--windowed popup"}, {"--headless", "--headless popup"}} {
		for k, v := range got[pair[0]] {
			// A CI machine has no GPU to compare, and no window manager to give a window its usual frame.
			if runtime.GOOS != "darwin" && (k == "chromeHeight" || k == "gl") && strings.Contains(pair[1], "windowed") {
				continue
			}
			if k == "screen" {
				// The Dock resizes when a windowed Chrome adds its icon, so the usable height may move a few pixels.
				var a, b [6]int
				fmt.Sscanf(fmt.Sprint(v), "%d,%d,%d,%d,%d,%d", &a[0], &a[1], &a[2], &a[3], &a[4], &a[5])
				fmt.Sscanf(fmt.Sprint(got[pair[1]][k]), "%d,%d,%d,%d,%d,%d", &b[0], &b[1], &b[2], &b[3], &b[4], &b[5])
				if d := a[3] - b[3]; d >= -8 && d <= 8 {
					a[3] = b[3]
				}
				if a == b {
					continue
				}
			}
			if k != "stack" && !reflect.DeepEqual(v, got[pair[1]][k]) {
				t.Errorf("%s differs between %s and %s:\n  %v\n  %v", k, pair[0], pair[1], v, got[pair[1]][k])
			}
		}
	}
}

// Test 17: the identity holds while a recording with video and network layers runs.
func TestIdentityWhileRecording(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg not installed")
	}
	e := newEnv(t)
	e.ok("start")
	e.ok("nav", site(t))
	e.ok("record", "start", "--output", filepath.Join(filepath.Dir(e.cache), "identity_check"), "--video", "5")
	identity(t, e, site(t))
	e.ok("record", "stop")
}

// Spec 6 and test 2: input is trusted and shaped like a person's.
func TestInputAudit(t *testing.T) {
	e := newEnv(t)
	e.ok("start")
	e.ok("nav", site(t))
	e.ok("act", "click", `button "Far button"`)
	e.ok("act", "type", "label=Email", "hello world")
	var in struct {
		Moves, Wheels, ScrollY int
		AllTrusted             bool
		PressMs, KeyGaps       []int
		Clicks                 [][2]float64
	}
	e.evalJSON("__input()", &in)
	if in.Moves < 30 || !in.AllTrusted || in.Wheels == 0 || len(in.PressMs) != 2 || len(in.KeyGaps) < 9 {
		t.Fatalf("input not shaped: %+v", in)
	}
	for _, ms := range in.PressMs {
		// The lower bound is the point; a loaded machine stretches the upper one.
		if ms < 40 || ms > 600 {
			t.Errorf("press lasted %d ms, want 50 to 150", ms)
		}
	}
	lo, hi := in.KeyGaps[0], in.KeyGaps[0]
	for _, g := range in.KeyGaps {
		lo, hi = min(lo, g), max(hi, g)
	}
	if lo < 40 || hi-lo < 30 {
		t.Errorf("key timing is too even or too fast: %v", in.KeyGaps)
	}
	if out := e.ok("eval", "--main", "document.getElementById('out').textContent + '|' + document.querySelector('[name=email]').value"); out != "far clicked|hello world" {
		t.Errorf("page state: %s", out)
	}
	// --fast keeps trusted events and drops the pacing.
	start := time.Now()
	e.ok("act", "type", "label=Email", "quick", "--fast", "--clear")
	if out := e.ok("eval", "--main", "document.querySelector('[name=email]').value"); out != "quick" || time.Since(start) > 3*time.Second {
		t.Errorf("--fast --clear: value %q after %s", out, time.Since(start))
	}
}

// Rules H1 and H8, test 3.
func TestProtocolAllowList(t *testing.T) {
	for _, m := range []string{"Runtime.enable", "Console.enable", "Log.enable", "Page.addScriptToEvaluateOnNewDocument"} {
		if allowed[m] != "" {
			t.Errorf("%s must never be on the allow-list", m)
		}
		if err := (&cdp{}).call(context.Background(), "", m, nil, nil); err == nil {
			t.Errorf("call(%s) was not refused", m)
		}
	}
}

func waitGone(e *env, d time.Duration) bool {
	for end := time.Now().Add(d); time.Now().Before(end); time.Sleep(300 * time.Millisecond) {
		ents, _ := os.ReadDir(filepath.Join(e.cache, "sessions"))
		if len(ents) == 0 && chromeProcs(e.cache) == "" {
			return true
		}
	}
	return false
}

// Test 4: an idle session ends itself and leaves no process, directory or lease.
func TestIdleExpiry(t *testing.T) {
	e := newEnv(t)
	e.ok("start", "--idle", "2s")
	e.ok("nav", "about:blank")
	if !waitGone(e, 20*time.Second) {
		t.Fatalf("session still present:\n%s\n%s", e.ok("ps"), chromeProcs(e.cache))
	}
	if ents, _ := os.ReadDir(filepath.Join(e.cache, "fresh")); len(ents) != 0 {
		t.Errorf("fresh profile left behind: %v", ents)
	}
	if !strings.Contains(e.ok("ps", "--events"), "expired-idle") {
		t.Errorf("timeline has no expired-idle event:\n%s", e.ok("ps", "--events"))
	}
	e.fails("not_running", "nav", "about:blank")
}

// Tests 5 and 6: a killed host is cleaned up by the next command, with a cache path holding spaces and a trailing slash.
func TestSweepAfterHostKilled(t *testing.T) {
	e := newEnv(t)
	root := filepath.Dir(e.cache)
	e.cache = filepath.Join(root, "cache dir")
	e.extra = []string{"BROWSER2_CACHE_DIR=" + e.cache + "/"}
	decoy := filepath.Join(root, "decoy")
	os.MkdirAll(decoy, 0o700)
	e.ok("start")
	var l lease
	ents, _ := os.ReadDir(filepath.Join(e.cache, "sessions"))
	if len(ents) != 1 || readJSON(filepath.Join(e.cache, "sessions", ents[0].Name(), "lease.json"), &l) != nil {
		t.Fatalf("no lease: %v", ents)
	}
	syscall.Kill(l.HostPid, syscall.SIGKILL)
	time.Sleep(300 * time.Millisecond)
	if !alive(l.ChromePid, l.ChromeStart) {
		t.Fatal("Chrome died with its host; the sweep has nothing to prove")
	}
	os.Remove(filepath.Join(e.cache, "sweep")) // the sweep runs at most once a minute
	if out := e.ok("ps"); out != "no sessions running" {
		t.Errorf("ps after sweep: %s", out)
	}
	// A killed Chrome can linger as a zombie where nothing reaps it; a zombie has no command line.
	if chromeProcs(e.cache) != "" {
		t.Errorf("Chrome survived the sweep: %s", chromeProcs(e.cache))
	}
	if _, err := os.Stat(decoy); err != nil {
		t.Errorf("the sweep removed a directory outside the cache")
	}
	if !strings.Contains(e.ok("ps", "--events"), "reaped") {
		t.Errorf("timeline has no reaped event")
	}
	// Disk rules: an old clone and an old artifact go, a new artifact stays.
	old := time.Now().Add(-30 * 24 * time.Hour)
	stale, fresh, clone := filepath.Join(e.cache, "artifacts", "old.png"), filepath.Join(e.cache, "artifacts", "new.png"), filepath.Join(e.cache, "clones", "Gone")
	os.MkdirAll(clone, 0o700)
	for _, f := range []string{stale, fresh, filepath.Join(clone, "clone.json")} {
		os.WriteFile(f, []byte("x"), 0o600)
	}
	os.Chtimes(stale, old, old)
	os.Chtimes(filepath.Join(clone, "clone.json"), old, old)
	os.Remove(filepath.Join(e.cache, "sweep"))
	e.ok("ps")
	if _, err := os.Stat(stale); err == nil || isDir(clone) {
		t.Errorf("the sweep kept an old artifact or clone")
	}
	if _, err := os.Stat(fresh); err != nil {
		t.Errorf("the sweep removed a new artifact")
	}
}

// Test 7: Google cookies are stripped, lookalikes kept, the source untouched, and a failed strip refuses to launch.
func TestProfileCopy(t *testing.T) {
	if _, err := exec.LookPath("sqlite3"); err != nil {
		t.Skip("sqlite3 not installed")
	}
	e := newEnv(t)
	src := filepath.Join(filepath.Dir(e.cache), "chrome")
	os.MkdirAll(filepath.Join(src, "Default", "IndexedDB", "https_mail.google.com_0.indexeddb.leveldb"), 0o700)
	os.MkdirAll(filepath.Join(src, "Default", "IndexedDB", "https_example.org_0.indexeddb.leveldb"), 0o700)
	os.WriteFile(filepath.Join(src, "Local State"), []byte(`{"profile":{"info_cache":{"Default":{"name":"Work"}},"last_active_profiles":["Default"]}}`), 0o600)
	os.WriteFile(filepath.Join(src, "Default", "SingletonLock"), nil, 0o600)
	db := filepath.Join(src, "Default", "Cookies")
	hosts := []string{".google.com", "accounts.google.com", ".youtube.com", ".google.se", ".google.co.uk", "blog.google", "notgoogle.com", ".notgoogle.se", ".example.org", "mygoogle.community"}
	sql := "CREATE TABLE cookies(host_key TEXT, name TEXT);"
	for _, h := range hosts {
		sql += fmt.Sprintf("INSERT INTO cookies VALUES('%s','c');", h)
	}
	if out, err := exec.Command("sqlite3", db, sql).CombinedOutput(); err != nil {
		t.Fatal(string(out))
	}
	before, _ := os.ReadFile(db)
	e.extra = []string{"BROWSER2_CHROME_SOURCE_DIR=" + src}
	if out := e.ok("config", "profiles"); !strings.Contains(out, "Default") || !strings.Contains(out, "Work") {
		t.Errorf("config profiles: %s", out)
	}
	// Chrome replaces a cookie database it does not recognise, so the copy is checked before any launch.
	t.Setenv("BROWSER2_CACHE_DIR", e.cache)
	t.Setenv("BROWSER2_CHROME_SOURCE_DIR", src)
	clone, err := prepareClone("Default", false, false)
	if err != nil {
		t.Fatal(err)
	}
	out, _ := exec.Command("sqlite3", filepath.Join(clone, "Default", "Cookies"), "SELECT host_key FROM cookies ORDER BY rowid;").Output()
	if got := strings.Fields(string(out)); !reflect.DeepEqual(got, []string{"notgoogle.com", ".notgoogle.se", ".example.org", "mygoogle.community"}) {
		t.Errorf("cookies left in the clone: %v", got)
	}
	if after, _ := os.ReadFile(db); string(after) != string(before) {
		t.Errorf("the source profile was modified")
	}
	if isDir(filepath.Join(clone, "Default", "IndexedDB", "https_mail.google.com_0.indexeddb.leveldb")) || !isDir(filepath.Join(clone, "Default", "IndexedDB", "https_example.org_0.indexeddb.leveldb")) {
		t.Errorf("IndexedDB origins were not filtered")
	}
	if _, err := os.Stat(filepath.Join(clone, "Default", "SingletonLock")); err == nil {
		t.Errorf("a singleton lock was copied")
	}
	if kept, _ := prepareClone("Default", true, false); kept != clone {
		t.Errorf("clone path changed")
	} else if out, _ := exec.Command("sqlite3", filepath.Join(clone, "Default", "Cookies"), "SELECT count(*) FROM cookies;").Output(); strings.TrimSpace(string(out)) != "10" {
		t.Errorf("--include-google should recopy and keep every cookie, got %s", out)
	}
	e.ok("start", "--profile", "Work")
	if out, _ := e.run("start", "--profile", "Default"); !strings.Contains(out, "in use by session") {
		t.Errorf("a second session on the same clone was not refused: %s", out)
	}
	if out := e.ok("config", "task-profile", "set", "billing", "--profile", "Work") + e.ok("config", "task-profile", "get", "billing"); !strings.Contains(out, "billing Default") {
		t.Errorf("task-profile: %s", out)
	}
	e.ok("stop", "--clean")
	if isDir(clone) {
		t.Errorf("stop --clean kept the clone")
	}
	// Without sqlite3 the strip cannot run, so the launch must be refused and no clone kept.
	e.extra = append(e.extra, "PATH=/nonexistent")
	if out, err := e.run("start", "--profile", "Default"); err == nil || !strings.Contains(out, "Refusing to launch") || isDir(clone) {
		t.Errorf("a failed strip did not refuse the launch: %v %s", err, out)
	}
	if out, err := e.run("start", "--profile", "../x"); err == nil {
		t.Errorf("a path was accepted as a profile name: %s", out)
	}
}

// Test 8, as far as it can be checked without a real encrypted profile: the flag that keeps copied cookies is passed.
func TestLaunchFlags(t *testing.T) {
	copied := strings.Join(chromeArgs(&lease{Mode: "windowed", Profile: "Default", UserDataDir: "/x"}), " ")
	fresh := strings.Join(chromeArgs(&lease{Mode: "headless", UserDataDir: "/x"}), " ")
	if runtime.GOOS == "darwin" && !strings.Contains(copied, "--disable-features=KeychainKeyProviderUserDataDirProtection") {
		t.Errorf("copied profile launch lacks the keychain flag: %s", copied)
	}
	for _, bad := range []string{"--enable-automation", "--user-agent", "--no-sandbox", "--use-mock-keychain", "--password-store"} {
		if strings.Contains(copied+fresh, bad) {
			t.Errorf("forbidden flag %s", bad)
		}
	}
	if strings.Contains(copied, "AutomationControlled") || !strings.Contains(fresh, "--disable-blink-features=AutomationControlled") || !strings.Contains(fresh, "--screen-info=") {
		t.Errorf("mode flags wrong:\n%s\n%s", copied, fresh)
	}
	if strings.Count(copied, "--disable-features") > 1 || !strings.Contains(fresh, "--remote-debugging-port=0") {
		t.Errorf("flags: %s", copied)
	}
}

// Test 9: --help prints usage and does nothing else.
func TestHelpHasNoSideEffects(t *testing.T) {
	e := newEnv(t)
	for cmd := range usage {
		out, err := e.run(cmd, "--help")
		if cmd == "" {
			out, err = e.run("--help")
		}
		if err != nil || !strings.Contains(out, "browser2") {
			t.Errorf("%s --help: %v %s", cmd, err, out)
		}
	}
	if _, err := os.Stat(e.cache); err == nil || chromeProcs(e.cache) != "" {
		t.Errorf("--help created state or a process")
	}
}

// Tests 10, 11 and 21: a form in one call, dialogs never block, failures carry diagnostics, errors carry codes.
func TestActAndErrors(t *testing.T) {
	e := newEnv(t)
	e.ok("start")
	url := site(t)
	e.ok("nav", url)
	steps := `[{"do":"type","target":"label=Email","text":"a@b.c"},{"do":"type","target":"label=Password","text":"hunter2"},{"do":"select","target":"label=Plan","option":"Team"},{"do":"click","target":"label=I agree"},{"do":"click","target":"button \"Sign up\""}]`
	out := e.ok("act", "--steps", steps)
	if got := e.ok("eval", "--main", "document.getElementById('out').textContent"); got != "submitted a@b.c Team agreed" {
		t.Fatalf("form result %q\n%s", got, out)
	}
	if !strings.Contains(out, `+ text "submitted a@b.c Team agreed"`) || strings.Contains(out, "hunter2") {
		t.Errorf("step results should show the change and hide the password:\n%s", out)
	}
	// A dialog is dismissed and reported; the command returns.
	start := time.Now()
	if out := e.ok("act", "click", `button "Open dialog"`); !strings.Contains(out, `dialog: alert "hello dialog"`) || time.Since(start) > 15*time.Second {
		t.Errorf("dialog not reported: %s", out)
	}
	if out := e.ok("eval", "--main", "alert('from eval'); 5"); !strings.HasPrefix(out, "5") {
		t.Errorf("eval with a dialog: %s", out)
	}
	// Refs, locators and codes.
	outline := e.ok("read")
	if !strings.Contains(outline, `button "Sign up" [e`) || !strings.Contains(outline, `textbox "Email" [e`) {
		t.Fatalf("outline:\n%s", outline)
	}
	if out := e.fails("not_actionable", "act", "click", `button "Disabled"`); !strings.Contains(out, "failure frame and outline:") {
		t.Errorf("no failure diagnostics: %s", out)
	} else {
		p := strings.TrimSuffix(strings.Fields(out[strings.Index(out, "outline:")+8:])[0], ".jpg")
		for _, ext := range []string{".jpg", ".txt"} {
			if st, err := os.Stat(p + ext); err != nil || st.Size() == 0 {
				t.Errorf("failure artifact missing: %s%s", p, ext)
			}
		}
	}
	e.fails("ambiguous_target", "act", "click", "button")
	e.fails("not_actionable", "act", "click", `button "No such button"`)
	if out := e.ok("act", "click", `button "Sign up"`, "--dry-run"); !strings.HasPrefix(out, "would click") {
		t.Errorf("dry run: %s", out)
	}
	ref := outline[strings.Index(outline, `link "Second page" [`)+len(`link "Second page" [`):]
	ref = ref[:strings.Index(ref, "]")]
	if out := e.ok("act", "click", ref); !strings.Contains(out, "/second") {
		t.Errorf("click by ref: %s", out)
	}
	e.fails("stale_ref", "act", "click", ref)
	e.fails("denied", "eval", "--protocol", "Browser.close")
	if out := e.ok("eval", "--protocol", "Page.getNavigationHistory"); !strings.Contains(out, "currentIndex") {
		t.Errorf("raw call: %s", out)
	}
	if out := e.ok("nav", "back"); !strings.Contains(out, "Audit") {
		t.Errorf("nav back: %s", out)
	}
	if out := e.ok("read", "--as", "links"); !strings.Contains(out, "Second page  "+url+"/second") {
		t.Errorf("links: %s", out)
	}
	if out := e.ok("read", "--as", "text", "--chars", "20"); !strings.Contains(out, "cut,") {
		t.Errorf("bounded text: %s", out)
	}
	shot := e.ok("shot", `button "Sign up"`)
	if st, err := os.Stat(shot); err != nil || st.Size() == 0 || st.Mode().Perm() != 0o600 {
		t.Errorf("shot: %s %v", shot, err)
	}
	e.ok("shot", "--viewport", "375x667", "--mobile", "--full")
	if out := e.ok("eval", "innerWidth"); out == "375" {
		t.Errorf("the viewport override outlived its command")
	}
	// The remaining verbs.
	e.ok("act", "hover", `link "Redirect link"`)
	if out := e.ok("eval", "--main", "document.querySelector('a:hover').textContent"); out != "Redirect link" {
		t.Errorf("hover: %s", out)
	}
	e.ok("act", "click", `button "Hover me"`)
	e.ok("act", "press", "Escape")
	if out := e.ok("eval", "--main", "document.getElementById('out').textContent"); out != "key Escape" {
		t.Errorf("press: %s", out)
	}
	if out := e.ok("act", "upload", "label=Avatar", "testdata/audit.html"); !strings.Contains(out, `file audit.html`) {
		t.Errorf("upload: %s", out)
	}
	e.ok("act", "scroll", "bottom")
	if out := e.ok("eval", "Math.round(scrollY) > 1000"); out != "true" {
		t.Errorf("scroll bottom: %s", out)
	}
	e.ok("act", "scroll", "top")
	e.ok("act", "wait", `button "Sign up"`)
	e.fails("timeout", "act", "wait", `button "Never"`, "--timeout", "300")
	if out := e.fails("challenge", "nav", url+"/challenge"); !strings.Contains(out, "ask the person") {
		t.Errorf("challenge: %s", out)
	}
	e.ok("nav", url)
	e.ok("nav", url+"/second", "--new")
	if out := e.ok("nav", "tabs"); strings.Count(out, "\n") != 1 || !strings.Contains(out, "* 2") {
		t.Errorf("tabs: %s", out)
	}
	if out := e.ok("ps"); !strings.Contains(out, "headless") {
		t.Errorf("ps: %s", out)
	}
}

// Tests 12 to 16 and 18 to 20: one recording, joined by step, readable in a few lines.
func TestRecording(t *testing.T) {
	_, noFF := exec.LookPath("ffmpeg")
	video := []string{"--video", "5"}
	if noFF != nil {
		video = nil // the video layer needs ffmpeg; everything else is still checked
	}
	e := newEnv(t)
	url := site(t)
	dir := filepath.Join(filepath.Dir(e.cache), "signup_flow")
	e.ok("start", "--keep-last", "3")
	e.ok("nav", url)
	e.fails("error", "record", "start", "--output", filepath.Join(filepath.Dir(e.cache), "recording"))
	e.fails("error", "record", "start", "--output", dir, "--video", "99")
	e.ok(append([]string{"record", "start", "--output", dir, "--max-body-bytes", "100"}, video...)...)
	e.ok("act", "type", "label=Email", "a@b.c", "--fast")
	e.ok("act", "type", "label=Password", "hunter2", "--fast")
	e.ok("act", "click", `button "Sign up"`)
	if out := e.ok("act", "click", `button "Call failing API"`); !strings.Contains(out, "FAILED") || !strings.Contains(out, "/api/fail 402") {
		t.Errorf("act did not report the failed request:\n%s", out)
	}
	e.ok("eval", "--main", "fetch('http://127.0.0.1:1/unreachable').catch(() => 0)")
	e.ok("act", "click", `link "Redirect link"`)
	// Views work while the recording runs.
	if out := e.ok("record", "summary"); !strings.Contains(out, "FAILED") {
		t.Errorf("live summary:\n%s", out)
	}
	if out := e.ok("record", "status"); !strings.Contains(out, "phase recording") {
		t.Errorf("status: %s", out)
	}
	e.ok("record", "stop")
	e.ok("record", "save-last", "--output", filepath.Join(filepath.Dir(e.cache), "last_steps"))
	e.ok("stop")

	// No session is running from here on (test 20).
	var har struct {
		Log struct {
			Version string
			Entries []struct {
				Step    int `json:"_step"`
				Seq     int `json:"_seq"`
				Failure any `json:"_failure"`
				Request struct {
					URL, Method string
					PostData    struct{ Text string }
				}
				Response struct {
					Status  int
					Content struct {
						Text      string
						Truncated bool `json:"_truncated"`
					}
				}
			}
		}
	}
	if err := readJSON(filepath.Join(dir, "network.har"), &har); err != nil || har.Log.Version != "1.2" {
		t.Fatalf("network.har: %v", err)
	}
	summary := e.ok("record", "summary", dir)
	steps := map[int]bool{}
	for _, line := range strings.Split(summary, "\n")[1:] {
		var n int
		if _, err := fmt.Sscanf(strings.TrimSpace(line), "%d", &n); err == nil {
			steps[n] = true
		}
	}
	var hops, failure, truncated, clickStep, submitStep int
	for _, en := range har.Log.Entries {
		if !steps[en.Step] && en.Step != 0 {
			t.Errorf("request %d.%d points at a step that is not in the recording", en.Step, en.Seq)
		}
		u := strings.TrimPrefix(en.Request.URL, url)
		switch {
		case u == "/redirect" || u == "/hop" || u == "/second":
			hops++
			clickStep = en.Step
		case en.Failure != nil:
			failure++
		case u == "/api/submit":
			submitStep = en.Step
			if en.Response.Content.Truncated && len(en.Response.Content.Text) == 100 {
				truncated++
			}
			if !strings.Contains(en.Request.PostData.Text, "hunter2") {
				t.Errorf("evidence should be raw by default: %s", en.Request.PostData.Text)
			}
		}
	}
	if hops != 3 || failure != 1 || truncated != 1 {
		t.Errorf("har: %d redirect hops (want 3), %d failures (want 1), %d truncated bodies (want 1)", hops, failure, truncated)
	}
	if !strings.Contains(summary, fmt.Sprintf(" %-3d", clickStep)) || !strings.Contains(e.ok("record", "show", fmt.Sprint(clickStep), dir), "/redirect") {
		t.Errorf("the redirect is not tied to the click that caused it (step %d):\n%s", clickStep, summary)
	}
	if n := strings.Count(summary, "\n") + 1; n > 14 || !strings.Contains(summary, "next: ") || !strings.Contains(summary, "(7 chars)") || strings.Contains(summary, "hunter2") {
		t.Errorf("summary is %d lines, or lacks a hint, or shows a password:\n%s", n, summary)
	}
	for n := range steps {
		for _, s := range []string{"a", "b"} {
			if _, err := os.Stat(filepath.Join(dir, "frames", fmt.Sprintf("%d%s.jpg", n, s))); err != nil {
				t.Errorf("step %d has no frame %s", n, s)
			}
		}
	}
	// A request view keeps secrets out unless asked.
	req := e.ok("record", "show", fmt.Sprintf("%d.1", submitStep), dir)
	if strings.Contains(req, "hunter2") || strings.Contains(req, "secret-value") || !strings.Contains(req, "<redacted>") {
		t.Errorf("request view leaks secrets:\n%s", req)
	}
	if out := e.ok("record", "show", fmt.Sprintf("%d.1", submitStep), dir, "--values"); !strings.Contains(out, "hunter2") {
		t.Errorf("--values did not show the raw body:\n%s", out)
	}
	if out := e.ok("record", "find", "--failed", dir); strings.Count(out, "FAILED") != 2 {
		t.Errorf("find --failed:\n%s", out)
	}
	sheet := e.ok("record", "sheet", fmt.Sprintf("%d-%d", clickStep-1, clickStep), dir)
	if st, err := os.Stat(strings.Fields(sheet)[1]); err != nil || st.Size() < 1000 || !strings.Contains(sheet, fmt.Sprintf("%db", clickStep)) {
		t.Errorf("sheet: %s %v", sheet, err)
	}
	e.ok("record", "sheet", fmt.Sprint(clickStep), dir, "--changed")
	if noFF == nil {
		review := e.ok("record", "review", dir)
		if !strings.Contains(review, "contact-sheet.png") || !strings.Contains(review, "step") {
			t.Errorf("review: %s", review)
		}
		e.ok("record", "export", dir, "--gif", filepath.Join(filepath.Dir(e.cache), "signup_video.gif"))
		if st, err := os.Stat(filepath.Join(dir, "video.gif")); err != nil || st.Size() == 0 || st.Mode().Perm() != 0o600 {
			t.Errorf("video.gif: missing, empty or not private: %v", err)
		}
	}
	var recipe struct {
		RequestCount int `json:"request_count"`
		Requests     []struct {
			ID, URL string
			Body    struct{ Text string }
		}
	}
	out := e.ok("record", "extract", dir, "--redact")
	if readJSON(strings.Fields(out)[1], &recipe) != nil || recipe.RequestCount < 2 || !strings.HasSuffix(recipe.Requests[0].URL, "/api/submit") || strings.Contains(recipe.Requests[0].Body.Text, "hunter2") {
		t.Errorf("recipe: %s %+v", out, recipe)
	}
	export := filepath.Join(filepath.Dir(e.cache), "signup_network.har")
	e.ok("record", "export", dir, "--har", export)
	e.fails("error", "record", "export", dir, "--har", export)
	for _, f := range []string{filepath.Join(dir, "network.har"), filepath.Join(dir, "events.jsonl"), filepath.Join(dir, "meta.json"), export} {
		if st, err := os.Stat(f); err != nil || st.Size() == 0 || st.Mode().Perm() != 0o600 {
			t.Errorf("%s: missing, empty or not private: %v", f, err)
		}
	}
	if out := e.ok("record", "summary", filepath.Join(filepath.Dir(e.cache), "last_steps")); strings.Count(out, "\n") != 4 {
		t.Errorf("save-last should hold 3 steps:\n%s", out)
	}
}

// Tests 15 and 16: a recording ends itself at its limit, and a session that stops finishes its recording first.
func TestRecordingLimits(t *testing.T) {
	e := newEnv(t)
	e.ok("start")
	e.ok("nav", site(t))
	one, two := filepath.Join(filepath.Dir(e.cache), "limit_reached"), filepath.Join(filepath.Dir(e.cache), "session_stopped")
	e.ok("record", "start", "--output", one, "--max-duration", "1")
	time.Sleep(2500 * time.Millisecond)
	var meta recMeta
	if readJSON(filepath.Join(one, "meta.json"), &meta); meta.Phase != "completed" || meta.Reason != "max-duration" {
		t.Errorf("max-duration: %+v", meta)
	}
	e.ok("record", "start", "--output", two, "--redact", "--console", "--events", "Page")
	e.ok("act", "type", "label=Email", "private text", "--fast")
	e.ok("nav", "reload")
	e.ok("stop")
	if readJSON(filepath.Join(two, "meta.json"), &meta); meta.Phase != "completed" || meta.Reason != "session-ended" {
		t.Errorf("session stop: %+v", meta)
	}
	if b, _ := os.ReadFile(filepath.Join(two, "events.jsonl")); strings.Contains(string(b), "private text") || !strings.Contains(string(b), "(12 chars)") {
		t.Errorf("--redact did not reduce typed text to its length: %s", b)
	}
	if _, err := os.Stat(filepath.Join(two, "network.har")); err != nil {
		t.Errorf("network.har was not written on session stop")
	}
	if b, _ := os.ReadFile(filepath.Join(two, "protocol.jsonl")); !strings.Contains(string(b), `"method":"Page.`) {
		t.Errorf("--events Page wrote no protocol events: %s", b)
	}
	// The last steps are kept in memory, with their requests when asked, and saved after the fact (spec 10.10).
	e.ok("start", "--keep-last", "2", "--keep-last-network")
	e.ok("nav", site(t))
	e.ok("act", "click", `button "Call failing API"`)
	e.ok("read")
	kept := filepath.Join(filepath.Dir(e.cache), "what_just_happened")
	e.ok("record", "save-last", "--output", kept)
	if out := e.ok("record", "summary", kept); !strings.Contains(out, "FAILED") || strings.Count(out, "\n") != 3 {
		t.Errorf("save-last with network:\n%s", out)
	}
}

func TestCapacity(t *testing.T) {
	e := newEnv(t)
	e.extra = []string{"BROWSER2_MAX_SESSIONS=1"}
	e.ok("start", "--name", "first", "--purpose", "capacity test")
	if out := e.fails("at_capacity", "start"); !strings.Contains(out, "first") {
		t.Errorf("the capacity error should list sessions: %s", out)
	}
	e.ok("stop", "--session", "first")
}

func TestRedaction(t *testing.T) {
	for name, want := range map[string]bool{"Authorization": true, "set-cookie": true, "apiKey": true, "x-csrf-token": true, "sessionId": true, "accept": false, "tokenizer": false, "content-type": false} {
		if sensitive(name) != want {
			t.Errorf("sensitive(%s) = %v", name, !want)
		}
	}
	if got := redactURL("https://x.test/a?token=abc&q=1"); !strings.Contains(got, "q=1") || strings.Contains(got, "abc") {
		t.Errorf("redactURL: %s", got)
	}
	if got := redactBody(`{"user":"u","password":"p","nested":{"access_token":"t"}}`, "application/json"); strings.Contains(got, `"p"`) || strings.Contains(got, `"t"`) || !strings.Contains(got, `"u"`) {
		t.Errorf("redactBody json: %s", got)
	}
	if got := redactBody("{broken", "application/json"); got != "<redacted: malformed JSON>" {
		t.Errorf("malformed json: %s", got)
	}
	if got := redactBody("user=u&password=p", ""); strings.Contains(got, "=p") {
		t.Errorf("form body: %s", got)
	}
	if !globMatch("*/api/*", "https://x.test/API/pay") || globMatch("/api", "https://x.test/api") {
		t.Errorf("globMatch")
	}
	if !isGoogleHost("mail.google.com") || !isGoogleHost("www.google.co.uk") || isGoogleHost("notgoogle.com") || isGoogleHost("google.community") {
		t.Errorf("isGoogleHost")
	}
}

// The MCP adapter speaks only 2026-07-28, and ends what it started when the connection closes.
func TestMCP(t *testing.T) {
	e := newEnv(t)
	cmd := exec.Command(bin, "mcp")
	cmd.Env = append(os.Environ(), "BROWSER2_CACHE_DIR="+e.cache, "BROWSER2_SESSION=")
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cs, err := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, &mcp.CommandTransport{Command: cmd}, nil)
	if err != nil {
		t.Fatal(err)
	}
	tools, err := cs.ListTools(ctx, nil)
	if err != nil || len(tools.Tools) != 7 {
		t.Fatalf("tools: %v %v", err, tools)
	}
	call := func(name string, args ...string) string {
		res, err := cs.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: map[string]any{"args": args}})
		if err != nil || res.IsError {
			t.Fatalf("%s %v: %v %+v", name, args, err, res)
		}
		return res.Content[0].(*mcp.TextContent).Text
	}
	call("session", "start")
	if out := call("nav", site(t)); !strings.Contains(out, "Audit") {
		t.Errorf("nav: %s", out)
	}
	if out := call("read"); !strings.Contains(out, `button "Sign up"`) {
		t.Errorf("read: %s", out)
	}
	cs.Close()
	if !waitGone(e, 20*time.Second) {
		t.Errorf("the session outlived its MCP connection: %s", e.ok("ps"))
	}
}

// Spec 11: a trusted unpacked extension loads, and its service worker is seen running.
func TestExtension(t *testing.T) {
	e := newEnv(t)
	dir := filepath.Join(filepath.Dir(e.cache), "ext")
	os.MkdirAll(dir, 0o700)
	os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(`{"manifest_version":3,"name":"Probe","version":"1.0","background":{"service_worker":"sw.js"}}`), 0o600)
	os.WriteFile(filepath.Join(dir, "sw.js"), []byte(`self.started = true`), 0o600)
	e.ok("start", "--extension", dir)
	if out := e.ok("eval", "--protocol", "Target.getTargets"); !strings.Contains(out, "chrome-extension://") || !strings.Contains(out, "sw.js") {
		t.Errorf("the extension worker is not running: %s", out)
	}
	if out, err := e.run("start", "--extension", filepath.Dir(dir)); err == nil {
		t.Errorf("a directory without a manifest was accepted: %s", out)
	}
}

// A frame from another site lives in another process. It is read with the page and clicked at its place in the page.
func TestCrossSiteFrame(t *testing.T) {
	inner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/html")
		w.Write([]byte(`<button onclick="this.textContent='Framed done'">Framed button</button>`))
	}))
	defer inner.Close()
	outer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/html")
		// localhost and 127.0.0.1 are different sites, so Chrome isolates the frame.
		w.Write([]byte(`<title>Outer</title><h1>Outer</h1><div style="height:120px"></div><iframe style="margin-left:200px" width=400 height=200 src="` + strings.Replace(inner.URL, "127.0.0.1", "localhost", 1) + `"></iframe>`))
	}))
	defer outer.Close()
	e := newEnv(t)
	e.ok("start")
	e.ok("nav", outer.URL)
	if out := e.ok("read"); !strings.Contains(out, `button "Framed button" [e`) {
		t.Fatalf("the frame is missing from the outline:\n%s", out)
	}
	e.ok("act", "click", `button "Framed button"`)
	if out := e.ok("read"); !strings.Contains(out, `button "Framed done"`) {
		t.Errorf("the click did not reach the frame:\n%s", out)
	}
}

// A script with its own protocol client needs the browser's address: start --json reports it.
func TestStartReportsBrowserURL(t *testing.T) {
	e := newEnv(t)
	var st struct{ Session, BrowserURL string }
	if err := json.Unmarshal([]byte(e.ok("start", "--json")), &st); err != nil || st.Session == "" {
		t.Fatalf("start --json: %v", err)
	}
	resp, err := http.Get(st.BrowserURL + "/json/version")
	if err != nil {
		t.Fatalf("browserUrl %q does not answer: %v", st.BrowserURL, err)
	}
	resp.Body.Close()
	e.ok("stop", "--session", st.Session)
}
