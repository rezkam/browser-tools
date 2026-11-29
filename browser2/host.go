package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"math/rand"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

type tab struct {
	session, target string
	frame, loader   string // main frame and its current document
	loading         bool
	changed         time.Time // last load state change
	world           int       // isolated world of the current document
	worldLoader     string
	refs            map[string]refTarget
	refOf           map[string]string
	refLoader       string
	px, py          float64 // where the pointer was left
}

type host struct {
	l       *lease
	dir     string
	c       *cdp
	mu      sync.Mutex // guards the fields below
	tabs    map[string]*tab
	order   []string
	cur     string
	frames  map[string]string // out-of-process frame session -> frame id
	ua      M                 // headless: user agent override applied to every target
	dialogs []string
	last    time.Time
	busy    int
	cmd     sync.Mutex // one page command at a time
	step    int
	refN    int
	rec     *recording
	ring    []ringStep
	net     *netLayer // always-on network memory for --keep-last-network
	quit    chan string
}

func runHost(name string) {
	h := &host{dir: sessionDir(name), l: &lease{}, tabs: map[string]*tab{}, frames: map[string]string{}, last: time.Now(), quit: make(chan string, 4)}
	must(readJSON(filepath.Join(h.dir, "lease.json"), h.l))
	h.l.HostPid, h.l.HostStart = os.Getpid(), procStart(os.Getpid())
	_, ws, err := launchChrome(h.l)
	writeJSON(filepath.Join(h.dir, "lease.json"), h.l)
	must(err)
	if h.c, err = dialCDP(ws, h.onEvent); err != nil {
		h.shutdown("start-failed")
		must(err)
	}
	ctx := context.Background()
	if h.l.Mode == "headless" {
		var v struct{ UserAgent string }
		h.c.call(ctx, "", "Browser.getVersion", nil, &v)
		h.ua = M{"userAgent": strings.Replace(v.UserAgent, "HeadlessChrome", "Chrome", 1)}
	}
	if h.l.KeepLastNet {
		o, _ := parseNetOpts(flags{}, "all")
		h.net = newNetLayer(o, "")
	}
	// Every target is attached paused, so setup runs before any of its scripts.
	auto := M{"autoAttach": true, "waitForDebuggerOnStart": true, "flatten": true}
	if err := h.c.call(ctx, "", "Target.setAutoAttach", auto, nil); err != nil {
		h.shutdown("start-failed")
		must(err)
	}
	if err := h.firstTab(ctx); err != nil {
		h.shutdown("start-failed")
		must(err)
	}
	for _, dir := range h.l.Extensions {
		if err := h.loadExtension(ctx, dir); err != nil {
			h.shutdown("start-failed")
			must(err)
		}
	}
	sock := filepath.Join(h.dir, "sock")
	os.Remove(sock)
	ln, err := net.Listen("unix", sock)
	if err != nil {
		h.shutdown("start-failed")
		must(err)
	}
	os.Chmod(sock, 0o600)
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go h.serve(conn)
		}
	}()
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT)
	tick := time.NewTicker(2 * time.Second)
	why := ""
	for why == "" {
		select {
		case why = <-h.quit:
		case <-sig:
			why = "stopped"
		case <-h.c.closed:
			why = "browser-exited"
		case <-tick.C:
			h.mu.Lock()
			idle, busy := time.Since(h.last), h.busy > 0 || h.rec != nil
			h.mu.Unlock()
			switch {
			case time.Since(h.l.StartedAt) > time.Duration(h.l.LifetimeMs)*time.Millisecond:
				why = "expired-lifetime"
			case h.l.IdleLimitMs > 0 && !busy && idle > time.Duration(h.l.IdleLimitMs)*time.Millisecond:
				why = "expired-idle"
			case !alive(h.l.ChromePid, h.l.ChromeStart):
				why = "browser-exited"
			}
		}
	}
	ln.Close()
	h.shutdown(why)
}

// shutdown is the one way a session ends (spec 7.3).
func (h *host) shutdown(why string) {
	// A hung command must not keep the session alive.
	for i := 0; i < 60 && !h.cmd.TryLock(); i++ {
		time.Sleep(50 * time.Millisecond)
	}
	if h.rec != nil {
		h.rec.stop(h, "session-ended")
	}
	if h.c != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		h.c.call(ctx, "", "Browser.close", nil, nil)
		cancel()
		for i := 0; i < 100 && alive(h.l.ChromePid, h.l.ChromeStart); i++ {
			time.Sleep(50 * time.Millisecond)
		}
	}
	if ours(h.l) && !killProc(h.l.ChromePid, h.l.ChromeStart) {
		fmt.Fprintln(os.Stderr, "Chrome did not exit; leaving the lease for the next sweep")
		os.Exit(1)
	}
	cleanup(h.l, why)
	os.Exit(0)
}

func (h *host) tab() *tab {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.tabs[h.cur]
}

func (h *host) onEvent(e cdpEvent) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	// A recording sees every event, including the ones the host also acts on.
	if r := h.rec; r != nil {
		r.event(h, e)
	} else if h.net != nil {
		h.net.event(e, func(session, id string, out any) error {
			return h.c.call(ctx, session, "Network.getResponseBody", M{"requestId": id}, out)
		})
	}
	switch e.Method {
	case "Target.attachedToTarget":
		var p struct {
			SessionID  string
			TargetInfo struct{ TargetID, Type, URL string }
		}
		json.Unmarshal(e.Params, &p)
		s := p.SessionID
		if h.ua != nil && h.ua["userAgentMetadata"] != nil {
			// Workers have no Emulation domain; their own override is the Network one.
			h.c.post(s, "Emulation.setUserAgentOverride", h.ua)
			h.c.post(s, "Network.setUserAgentOverride", h.ua)
		}
		auto := M{"autoAttach": true, "waitForDebuggerOnStart": true, "flatten": true}
		switch p.TargetInfo.Type {
		case "page":
			// A page's main frame id is its target id.
			t := &tab{session: s, target: p.TargetInfo.TargetID, frame: p.TargetInfo.TargetID, changed: time.Now(), px: 200 + rand.Float64()*400, py: 150 + rand.Float64()*300}
			h.mu.Lock()
			h.tabs[s] = t
			h.order = append(h.order, s)
			if h.cur == "" {
				h.cur = s
			}
			h.mu.Unlock()
			h.c.post(s, "Page.enable", nil)
			h.c.post(s, "Target.setAutoAttach", auto)
			if r := h.rec; r != nil && r.net != nil {
				h.c.post(s, "Network.enable", r.net.enableParams())
			} else if h.net != nil {
				h.c.post(s, "Network.enable", h.net.enableParams())
			}
		case "iframe":
			h.mu.Lock()
			h.frames[s] = p.TargetInfo.TargetID
			h.mu.Unlock()
			h.c.post(s, "Target.setAutoAttach", auto)
		}
		h.c.post(s, "Runtime.runIfWaitingForDebugger", nil)
	case "Target.detachedFromTarget":
		var p struct{ SessionID string }
		json.Unmarshal(e.Params, &p)
		h.mu.Lock()
		delete(h.frames, p.SessionID)
		if h.tabs[p.SessionID] != nil {
			delete(h.tabs, p.SessionID)
			for i, s := range h.order {
				if s == p.SessionID {
					h.order = append(h.order[:i], h.order[i+1:]...)
					break
				}
			}
			if h.cur == p.SessionID {
				h.cur = ""
				if len(h.order) > 0 {
					h.cur = h.order[len(h.order)-1]
				}
			}
		}
		h.mu.Unlock()
	case "Page.frameNavigated":
		var p struct {
			Frame struct{ ID, ParentID, LoaderID string }
		}
		json.Unmarshal(e.Params, &p)
		h.mu.Lock()
		if t := h.tabs[e.Session]; t != nil && p.Frame.ParentID == "" {
			t.frame, t.loader = p.Frame.ID, p.Frame.LoaderID
		}
		h.mu.Unlock()
	case "Page.frameStartedLoading", "Page.frameStoppedLoading":
		var p struct{ FrameID string }
		json.Unmarshal(e.Params, &p)
		h.mu.Lock()
		if t := h.tabs[e.Session]; t != nil && p.FrameID == t.frame {
			t.loading, t.changed = e.Method == "Page.frameStartedLoading", time.Now()
		}
		h.mu.Unlock()
	case "Page.javascriptDialogOpening":
		var p struct{ Type, Message string }
		json.Unmarshal(e.Params, &p)
		h.mu.Lock()
		h.dialogs = append(h.dialogs, fmt.Sprintf("%s %q", p.Type, p.Message))
		h.mu.Unlock()
		// Dismiss so the page never blocks a command; a leave-page prompt is accepted or navigation would hang.
		h.c.call(ctx, e.Session, "Page.handleJavaScriptDialog", M{"accept": p.Type == "beforeunload"}, nil)
	}
}

// firstTab replaces the startup tab with a clean one. In headless it first reads the browser's own client
// hints from a loopback page (they exist only in a secure context), so the user agent override changes
// nothing but the headless name.
func (h *host) firstTab(ctx context.Context) error {
	open := func(url string) (*tab, error) {
		var r struct{ TargetID string }
		if err := h.c.call(ctx, "", "Target.createTarget", M{"url": url, "background": true}, &r); err != nil {
			return nil, err
		}
		for i := 0; i < 200; i++ {
			h.mu.Lock()
			for _, t := range h.tabs {
				if t.target == r.TargetID {
					h.mu.Unlock()
					return t, nil
				}
			}
			h.mu.Unlock()
			time.Sleep(25 * time.Millisecond)
		}
		return nil, fmt.Errorf("the browser did not open a tab")
	}
	if h.ua != nil {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return err
		}
		go http.Serve(ln, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.Header().Set("content-type", "text/html") }))
		probe, err := open("http://" + ln.Addr().String() + "/")
		if err != nil {
			return err
		}
		var v any
		for i := 0; i < 100 && v == nil; i++ {
			time.Sleep(30 * time.Millisecond)
			v, _ = h.eval(ctx, probe, `location.protocol !== 'http:' ? null : navigator.userAgentData.getHighEntropyValues(['architecture','platformVersion','fullVersionList','bitness','model','wow64']).then(h => ({brands: h.brands, fullVersionList: h.fullVersionList, platform: h.platform, platformVersion: h.platformVersion, architecture: h.architecture, model: h.model, mobile: h.mobile, bitness: h.bitness, wow64: h.wow64}))`, true)
		}
		ln.Close()
		if v == nil {
			return fmt.Errorf("could not read the browser's client hints")
		}
		h.mu.Lock()
		h.ua["userAgentMetadata"] = v
		h.mu.Unlock()
	}
	t, err := open("about:blank")
	if err != nil {
		return err
	}
	h.mu.Lock()
	var old []string
	for _, o := range h.tabs {
		if o != t {
			old = append(old, o.target)
		}
	}
	h.cur = t.session
	h.mu.Unlock()
	for _, target := range old {
		h.c.call(ctx, "", "Target.closeTarget", M{"targetId": target}, nil)
	}
	return nil
}

func (h *host) loadExtension(ctx context.Context, dir string) error {
	var r struct{ ID string }
	if err := h.c.call(ctx, "", "Extensions.loadUnpacked", M{"path": dir}, &r); err != nil {
		return fmt.Errorf("extension %s did not load: %w", dir, err)
	}
	var man struct {
		Background struct {
			ServiceWorker string `json:"service_worker"`
		}
	}
	readJSON(filepath.Join(dir, "manifest.json"), &man)
	if man.Background.ServiceWorker == "" {
		return nil
	}
	for deadline := time.Now().Add(30 * time.Second); time.Now().Before(deadline); time.Sleep(200 * time.Millisecond) {
		var ts struct{ TargetInfos []struct{ Type, URL string } }
		h.c.call(ctx, "", "Target.getTargets", nil, &ts)
		for _, t := range ts.TargetInfos {
			if t.Type == "service_worker" && strings.HasPrefix(t.URL, "chrome-extension://"+r.ID+"/") {
				return nil
			}
		}
	}
	return fmt.Errorf("extension %s was loaded, but its service worker did not start within 30s", dir)
}

func (h *host) serve(conn net.Conn) {
	defer conn.Close()
	fmt.Fprintf(conn, `{"version":%q}`+"\n", version)
	var req struct {
		ID         int
		Cmd        string
		Args       []string
		DeadlineMs int64
	}
	line, err := bufio.NewReaderSize(conn, 1<<20).ReadBytes('\n')
	if err != nil || json.Unmarshal(line, &req) != nil {
		return
	}
	rep := reply{ID: req.ID, OK: true}
	if req.DeadlineMs <= 0 {
		req.DeadlineMs = 30000
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(req.DeadlineMs)*time.Millisecond)
	defer cancel()
	res, err := h.dispatch(ctx, req.Cmd, req.Args)
	if err != nil {
		rep.OK, rep.Code, rep.Message = false, errCode(err), err.Error()
		if ctx.Err() != nil {
			rep.Code = "timeout"
		}
	}
	rep.Result = res
	b, _ := json.Marshal(rep)
	conn.Write(append(b, '\n'))
	if req.Cmd == "stop" {
		h.quit <- "stopped"
	}
}

func (h *host) dispatch(ctx context.Context, cmd string, args []string) (M, error) {
	h.mu.Lock()
	idle := time.Since(h.last)
	h.mu.Unlock()
	switch cmd {
	case "status":
		left := time.Duration(h.l.LifetimeMs)*time.Millisecond - time.Since(h.l.StartedAt)
		if il := time.Duration(h.l.IdleLimitMs)*time.Millisecond - idle; h.l.IdleLimitMs > 0 && il < left && h.rec == nil {
			left = il
		}
		return M{"idleMs": idle.Milliseconds(), "expiresMs": left.Milliseconds()}, nil
	case "stop":
		return M{"text": "stopping"}, nil
	}
	h.mu.Lock()
	h.busy++
	h.mu.Unlock()
	h.cmd.Lock()
	defer func() {
		h.cmd.Unlock()
		h.mu.Lock()
		h.busy--
		h.last = time.Now()
		h.mu.Unlock()
	}()
	if cmd == "record" {
		return h.cmdRecord(ctx, args)
	}
	if cmd == "act" {
		return h.cmdAct(ctx, args)
	}
	t := h.tab()
	if t == nil {
		return nil, errf("not_running", "the session has no open tab")
	}
	return h.runStep(ctx, t, cmd, func(st *stepInfo) (M, error) {
		switch cmd {
		case "nav":
			return h.cmdNav(ctx, t, args, st)
		case "eval":
			return h.cmdEval(ctx, t, args, st)
		case "read":
			return h.cmdRead(ctx, t, args, st)
		case "shot":
			return h.cmdShot(ctx, t, args, st)
		}
		return nil, fmt.Errorf("unknown command %s", cmd)
	})
}

// settle waits until the page has stopped loading, and with the network layer until requests are quiet (spec 10.1).
func (h *host) settle(ctx context.Context, t *tab, max time.Duration) {
	began := time.Now()
	for deadline := began.Add(max); time.Now().Before(deadline) && ctx.Err() == nil; time.Sleep(25 * time.Millisecond) {
		// The quiet period is counted from the action: what it starts may not have been reported yet.
		layer := h.net
		if h.rec != nil {
			layer = h.rec.net
		}
		need := 250 * time.Millisecond
		if layer != nil {
			need = 300 * time.Millisecond
		}
		h.mu.Lock()
		quiet := !t.loading && time.Since(t.changed) >= need && time.Since(began) >= need
		h.mu.Unlock()
		if quiet && (layer == nil || layer.quiet(need)) {
			return
		}
	}
}

func (h *host) location(ctx context.Context, t *tab) (string, string) {
	v, _ := h.eval(ctx, t, "[location.href, document.title]", false)
	if a, ok := v.([]any); ok && len(a) == 2 {
		u, _ := a[0].(string)
		title, _ := a[1].(string)
		return u, title
	}
	return "", ""
}

// world returns an isolated execution context for the tab's current document (rule H2).
func (h *host) world(ctx context.Context, t *tab) (int, error) {
	h.mu.Lock()
	frame, loader := t.frame, t.loader
	if t.world != 0 && t.worldLoader == loader {
		defer h.mu.Unlock()
		return t.world, nil
	}
	h.mu.Unlock()
	var r struct{ ExecutionContextID int }
	if err := h.c.call(ctx, t.session, "Page.createIsolatedWorld", M{"frameId": frame}, &r); err != nil {
		return 0, err
	}
	h.mu.Lock()
	t.world, t.worldLoader = r.ExecutionContextID, loader
	h.mu.Unlock()
	return r.ExecutionContextID, nil
}

func (h *host) eval(ctx context.Context, t *tab, expr string, mainWorld bool) (any, error) {
	for try := 0; ; try++ {
		p := M{"expression": expr, "awaitPromise": true, "returnByValue": true}
		if !mainWorld {
			w, err := h.world(ctx, t)
			if err != nil {
				return nil, err
			}
			p["contextId"] = w
		}
		var r struct {
			Result struct {
				Value       any
				Description string
			}
			ExceptionDetails *struct {
				Text      string
				Exception struct{ Description string }
			}
		}
		err := h.c.call(ctx, t.session, "Runtime.evaluate", p, &r)
		if err != nil && try == 0 && !mainWorld && strings.Contains(err.Error(), "context") {
			// The document changed under us; the cached world went with it.
			h.mu.Lock()
			t.world = 0
			h.mu.Unlock()
			continue
		}
		if err != nil {
			return nil, err
		}
		if r.ExceptionDetails != nil {
			return nil, fmt.Errorf("%s", first(r.ExceptionDetails.Exception.Description, r.ExceptionDetails.Text))
		}
		if r.Result.Value == nil && r.Result.Description != "" {
			return r.Result.Description, nil
		}
		return r.Result.Value, nil
	}
}

var challengeFrames = []string{"challenges.cloudflare.com", "hcaptcha.com/captcha", "captcha-delivery.com", "recaptcha/api2/bframe", "recaptcha/enterprise/bframe", "arkoselabs.com", "px-captcha"}

// challenge reports a verification step so the agent stops and asks the person (spec 9.3).
func (h *host) challenge(ctx context.Context, t *tab) error {
	v, _ := h.eval(ctx, t, `document.title + "\n" + [...document.querySelectorAll('iframe')].filter(f => f.offsetWidth > 40 && f.offsetHeight > 40).map(f => f.src).join("\n")`, false)
	s, _ := v.(string)
	title, frames, _ := strings.Cut(strings.ToLower(s), "\n")
	hit := ""
	for _, w := range []string{"just a moment", "attention required", "verify you are human", "are you a robot"} {
		if strings.Contains(title, w) {
			hit = "page title " + w
		}
	}
	for _, f := range challengeFrames {
		if strings.Contains(frames, f) {
			hit = "frame " + f
		}
	}
	if hit == "" {
		return nil
	}
	return errf("challenge", "the page is showing a verification step (%s). The session is kept. Stop and ask the person to solve it; do not retry", hit)
}

func (h *host) saveFailure(t *tab, step int) string {
	base := filepath.Join(artifactDir(), fmt.Sprintf("failure-%s-step%d", h.l.Name, step))
	c, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if img, err := h.capture(c, t, "jpeg", nil, false); err == nil {
		os.WriteFile(base+".jpg", img, 0o600)
	}
	if text, err := h.outline(c, t, ""); err == nil {
		os.WriteFile(base+".txt", []byte(text), 0o600)
		return base + ".jpg and .txt"
	}
	return ""
}
