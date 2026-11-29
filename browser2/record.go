package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

// stepInfo is one line of a recording's events.jsonl (spec 10.1).
type stepInfo struct {
	N         int      `json:"step"`
	AtMs      int64    `json:"at_ms"`
	TookMs    int64    `json:"took_ms"`
	Cmd       string   `json:"cmd"`
	Verb      string   `json:"verb,omitempty"`
	Target    M        `json:"target,omitempty"`
	Typed     string   `json:"typed,omitempty"`
	Result    string   `json:"result"`
	Error     string   `json:"error,omitempty"`
	URLBefore string   `json:"url_before"`
	URLAfter  string   `json:"url_after"`
	Title     string   `json:"title,omitempty"`
	Added     []string `json:"added,omitempty"`
	Removed   []string `json:"removed,omitempty"`
	Dialogs   []string `json:"dialogs,omitempty"`
	Frames    []string `json:"frames,omitempty"`
	Shot      string   `json:"shot,omitempty"`
	Requests  int      `json:"requests"`
	Failed    []string `json:"failed_requests,omitempty"`
	started   time.Time
	net       string
}

type ringStep struct {
	line  stepInfo
	frame []byte
}

type recMeta struct {
	Name      string    `json:"name"`
	Session   string    `json:"session"`
	Purpose   string    `json:"purpose,omitempty"`
	TabURL    string    `json:"tab_url"`
	TabTitle  string    `json:"tab_title"`
	StartedAt time.Time `json:"started_at"`
	EndedAt   time.Time `json:"ended_at"`
	FirstStep int       `json:"first_step"`
	LastStep  int       `json:"last_step"`
	Layers    M         `json:"layers"`
	Phase     string    `json:"phase"`
	Reason    string    `json:"reason,omitempty"`
	Error     string    `json:"error,omitempty"`
	Redacted  bool      `json:"redacted"`
	Frames    int       `json:"frames"`
	Requests  int       `json:"requests"`
}

type recording struct {
	dir       string
	meta      recMeta
	mu        sync.Mutex
	frames    bool
	lastFrame []byte
	lastPath  string
	net       *netLayer
	domains   []string // raw protocol event layer
	evInc     []string
	evExc     []string
	evCount   int
	maxEvents int
	postWait  time.Duration
	console   bool
	video     *video
	timer     *time.Timer
}

type video struct {
	cmd      *exec.Cmd
	in       io.WriteCloser
	stderr   bytes.Buffer
	stop     chan struct{}
	done     chan struct{}
	postRoll time.Duration
	err      error
}

var genericNames = map[string]bool{"animation": true, "browser": true, "browsercapture": true, "browsergif": true, "browserrecording": true, "capture": true,
	"demo": true, "gif": true, "output": true, "page": true, "recording": true, "test": true, "untitled": true, "website": true, "network": true, "trace": true}

// outputPath applies the naming rules of spec 10.9: a meaningful name, the right extension, no silent overwrite.
func outputPath(p, ext string, overwrite bool) (string, error) {
	if p == "" {
		return "", fmt.Errorf("missing --output. Use a name that describes the interaction, for example checkout_flow%s", ext)
	}
	abs, _ := filepath.Abs(expand(p))
	base := filepath.Base(abs)
	if ext != "" && !strings.EqualFold(filepath.Ext(base), ext) {
		return "", fmt.Errorf("output must end in %s: %s", ext, p)
	}
	stem := regexp.MustCompile(`[^a-z0-9]`).ReplaceAllString(strings.ToLower(strings.TrimSuffix(base, filepath.Ext(base))), "")
	if genericNames[stem] {
		return "", fmt.Errorf("output name %q is too generic. Describe the interaction, for example checkout_flow%s", base, ext)
	}
	if _, err := os.Stat(abs); err == nil && !overwrite {
		return "", fmt.Errorf("output already exists: %s. Choose another name or pass --overwrite", abs)
	}
	return abs, os.MkdirAll(filepath.Dir(abs), 0o700)
}

const recordStartFlags = "output frames video colors scale pre-roll-ms post-roll-ms network events domain event exclude-event skip-enable setup post-wait-ms max-events max-duration " + netFlags

func (h *host) cmdRecord(ctx context.Context, args []string) (M, error) {
	if len(args) == 0 {
		return nil, fmt.Errorf("usage: record start|stop|status|save-last")
	}
	switch args[0] {
	case "status":
		if h.rec == nil {
			return M{"text": "no recording is running", "phase": "none"}, nil
		}
		m := h.rec.meta
		n := 0
		if h.rec.net != nil {
			n = len(h.rec.net.done)
		}
		return M{"text": fmt.Sprintf("%s  phase %s  steps %d-%d  %d frames  %d requests  %s", m.Name, m.Phase, m.FirstStep, h.step, m.Frames, n, h.rec.dir), "phase": m.Phase, "dir": h.rec.dir}, nil
	case "stop":
		if h.rec == nil {
			return nil, fmt.Errorf("no recording is running")
		}
		r := h.rec
		r.stop(h, "requested")
		if r.meta.Phase == "failed" {
			return nil, fmt.Errorf("recording failed: %s. What was captured is in %s", r.meta.Error, r.dir)
		}
		return M{"text": fmt.Sprintf("recording %s saved: steps %d-%d, %d frames, %d requests\n%s\nnext: browser2 record summary", r.meta.Name, r.meta.FirstStep, r.meta.LastStep, r.meta.Frames, r.meta.Requests, r.dir), "dir": r.dir}, nil
	case "save-last":
		return h.saveLast(args[1:])
	case "start":
	default:
		return nil, fmt.Errorf("unknown record command %q", args[0])
	}
	_, f, err := parse(args[1:], "overwrite console redact", recordStartFlags)
	if err != nil {
		return nil, err
	}
	if h.rec != nil {
		return nil, fmt.Errorf("a recording is already running in %s. Stop it first", h.rec.dir)
	}
	t := h.tab()
	if t == nil {
		return nil, errf("not_running", "the session has no open tab")
	}
	// Every option is checked before the output is claimed, so a refused start never damages an earlier recording.
	fps, e1 := f.num("video", 0, 1, 30)
	colors, e2 := f.num("colors", 128, 2, 256)
	scale, e3 := f.num("scale", 1, 0.1, 2)
	pre, e4 := f.num("pre-roll-ms", 1000, 100, 10000)
	post, e5 := f.num("post-roll-ms", 1000, 100, 10000)
	maxDur, e6 := f.num("max-duration", 300, 1, 3600)
	maxEvents, e7 := f.num("max-events", 100000, 1, 1e9)
	postWait, e8 := f.num("post-wait-ms", 500, 0, 60000)
	for _, e := range []error{e1, e2, e3, e4, e5, e6, e7, e8} {
		if e != nil {
			return nil, e
		}
	}
	netMode := f.get("network", "full")
	frames := f.get("frames", "step")
	if !in([]string{"full", "meta", "off"}, netMode) || !in([]string{"step", "off"}, frames) {
		return nil, fmt.Errorf("--network takes full, meta or off; --frames takes step or off")
	}
	o, err := parseNetOpts(f, "all")
	if err != nil {
		return nil, err
	}
	if netMode == "meta" {
		o.Bodies = false
	}
	if f.has("video") {
		if _, err := exec.LookPath("ffmpeg"); err != nil {
			return nil, fmt.Errorf("--video needs ffmpeg on PATH")
		}
	}
	dir, err := outputPath(f.get("output", ""), "", f.has("overwrite"))
	if err != nil {
		return nil, err
	}
	os.RemoveAll(dir)
	if err := os.MkdirAll(filepath.Join(dir, "frames"), 0o700); err != nil {
		return nil, err
	}
	url, title := h.location(ctx, t)
	r := &recording{dir: dir, frames: frames == "step", console: f.has("console"), maxEvents: int(maxEvents), postWait: time.Duration(postWait) * time.Millisecond,
		domains: append(f["events"], f["domain"]...), evInc: f["event"], evExc: f["exclude-event"]}
	r.meta = recMeta{Name: filepath.Base(dir), Session: h.l.Name, Purpose: h.l.Purpose, TabURL: url, TabTitle: title, StartedAt: time.Now(), FirstStep: h.step + 1, LastStep: h.step,
		Phase: "starting", Redacted: f.has("redact"), Layers: M{"frames": frames, "network": netMode, "video": fps, "events": r.domains, "console": r.console, "filters": o.Filters}}
	if o.Redact {
		r.meta.TabURL = redactURL(url)
	}
	var warn []string
	if netMode != "off" {
		r.net = newNetLayer(o, filepath.Join(dir, "network.jsonl"))
		r.net.step = h.step
	}
	h.rec = r
	h.mu.Lock()
	sessions := append([]string{}, h.order...)
	h.mu.Unlock()
	for _, s := range sessions {
		if r.net != nil {
			h.c.call(ctx, s, "Network.enable", r.net.enableParams(), nil)
		}
	}
	skip := f["skip-enable"]
	for _, d := range r.domains {
		if !in(skip, d) {
			// Asked for by the user, so it is exempt from the allow-list (rules H1, H7).
			if err := h.c.raw(ctx, t.session, d+".enable", nil, nil); err != nil {
				warn = append(warn, fmt.Sprintf("could not enable %s: %v", d, err))
			}
		}
	}
	for _, s := range f["setup"] {
		var call struct {
			Method string
			Params M
		}
		if json.Unmarshal([]byte(s), &call) != nil {
			call.Method = s
		}
		h.c.raw(ctx, t.session, call.Method, call.Params, nil)
	}
	if r.console {
		h.c.raw(ctx, t.session, "Runtime.enable", nil, nil)
	}
	if len(r.domains) > 0 || r.console {
		warn = append(warn, "warning: --events and --console enable protocol domains a page can notice; the session may be detectable while this recording runs")
	}
	r.frame(h, t, "0b")
	if f.has("video") {
		if err := r.startVideo(h, int(fps), int(colors), scale, time.Duration(pre)*time.Millisecond, time.Duration(post)*time.Millisecond); err != nil {
			r.fail(err)
		}
	}
	r.timer = time.AfterFunc(time.Duration(maxDur)*time.Second, func() {
		h.cmd.Lock()
		defer h.cmd.Unlock()
		if h.rec == r {
			r.stop(h, "max-duration")
		}
	})
	if r.meta.Phase != "failed" {
		r.meta.Phase = "recording"
	}
	writeJSON(filepath.Join(dir, "meta.json"), r.meta)
	os.WriteFile(filepath.Join(cacheDir(), "last-recording"), []byte(dir), 0o600)
	return M{"text": strings.Join(append([]string{"recording to " + dir}, warn...), "\n"), "dir": dir}, nil
}

func (r *recording) fail(err error) {
	if r.meta.Phase != "failed" {
		r.meta.Phase, r.meta.Error = "failed", err.Error()
	}
}

func (r *recording) at() int64 { return time.Since(r.meta.StartedAt).Milliseconds() }

// event receives every protocol event the host does not consume itself.
func (r *recording) event(h *host, e cdpEvent) {
	if r.net != nil {
		r.net.event(e, func(session, id string, out any) error {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			return h.c.call(ctx, session, "Network.getResponseBody", M{"requestId": id}, out)
		})
	}
	domain, _, _ := strings.Cut(e.Method, ".")
	if r.console && (e.Method == "Runtime.consoleAPICalled" || e.Method == "Runtime.exceptionThrown") {
		var p struct {
			Type string
			Args []struct {
				Value       any
				Description string
			}
			ExceptionDetails struct {
				Text      string
				Exception struct{ Description string }
			}
		}
		json.Unmarshal(e.Params, &p)
		var parts []string
		for _, a := range p.Args {
			parts = append(parts, first(a.Description, str(a.Value)))
		}
		kind, text := first(p.Type, "error"), strings.Join(parts, " ")
		if e.Method == "Runtime.exceptionThrown" {
			kind, text = "pageerror", first(p.ExceptionDetails.Exception.Description, p.ExceptionDetails.Text)
		}
		appendLine(filepath.Join(r.dir, "events.jsonl"), M{"console": kind, "text": text, "step": h.step, "at_ms": r.at()})
	}
	if in(r.domains, domain) && anyGlob(e.Method, r.evInc, r.evExc) && r.evCount < r.maxEvents {
		r.evCount++
		var params any
		json.Unmarshal(e.Params, &params)
		if r.meta.Redacted {
			params = redactValue(params, e.Method)
		}
		appendLine(filepath.Join(r.dir, "protocol.jsonl"), M{"at": time.Now().UTC().Format(time.RFC3339Nano), "elapsed_ms": r.at(), "step": h.step, "method": e.Method, "params": params})
	}
}

// frame stores one step frame. An unchanged page is stored once and linked.
func (r *recording) frame(h *host, t *tab, id string) {
	if !r.frames {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	img, err := h.capture(ctx, t, "jpeg", nil, false)
	if err != nil {
		return
	}
	p := filepath.Join(r.dir, "frames", id+".jpg")
	if bytes.Equal(img, r.lastFrame) && os.Link(r.lastPath, p) == nil {
		r.meta.Frames++
		return
	}
	if os.WriteFile(p, img, 0o600) == nil {
		r.lastFrame, r.lastPath = img, p
		r.meta.Frames++
	}
}

func (r *recording) stop(h *host, reason string) {
	if r.timer != nil {
		r.timer.Stop()
	}
	h.rec = nil
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	r.meta.Phase = "draining"
	if r.net != nil {
		// Wait for requests in flight and a quiet period, then stop listening so the set cannot grow.
		for deadline := time.Now().Add(time.Duration(r.net.o.DrainMs) * time.Millisecond); time.Now().Before(deadline) && !r.net.quiet(time.Duration(r.net.o.IdleMs)*time.Millisecond); {
			time.Sleep(50 * time.Millisecond)
		}
	}
	if len(r.domains) > 0 {
		time.Sleep(r.postWait)
	}
	h.mu.Lock()
	sessions := append([]string{}, h.order...)
	h.mu.Unlock()
	for _, s := range sessions {
		if r.net != nil {
			h.c.call(ctx, s, "Network.disable", nil, nil)
		}
		for _, d := range r.domains {
			h.c.raw(ctx, s, d+".disable", nil, nil)
		}
		if r.console {
			h.c.raw(ctx, s, "Runtime.disable", nil, nil)
		}
	}
	if r.video != nil {
		r.meta.Phase = "post-roll"
		close(r.video.stop)
		<-r.video.done
		if r.video.err != nil {
			r.fail(r.video.err)
		}
	}
	if r.net != nil {
		r.net.mu.Lock()
		r.meta.Requests = len(r.net.done)
		if err := writeJSON(filepath.Join(r.dir, "network.har"), harLog(r.net.done, r.net.o, r.meta.TabTitle, r.meta.TabURL)); err != nil {
			r.fail(err)
		} else {
			os.Remove(filepath.Join(r.dir, "network.jsonl"))
		}
		r.net.mu.Unlock()
	}
	r.meta.EndedAt, r.meta.Reason = time.Now(), reason
	if r.meta.Phase != "failed" {
		r.meta.Phase = "completed"
	}
	writeJSON(filepath.Join(r.dir, "meta.json"), r.meta)
}

// startVideo streams viewport frames to ffmpeg on a fixed schedule and returns after the pre-roll (spec 10.5).
func (r *recording) startVideo(h *host, fps, colors int, scale float64, pre, post time.Duration) error {
	vf := fmt.Sprintf("split[s0][s1];[s0]palettegen=stats_mode=diff:max_colors=%d[p];[s1][p]paletteuse=dither=bayer", colors)
	if scale != 1 {
		vf = fmt.Sprintf("scale=iw*%v:-1:flags=lanczos,", scale) + vf
	}
	out := filepath.Join(r.dir, "video.gif")
	v := &video{stop: make(chan struct{}), done: make(chan struct{}), postRoll: post}
	v.cmd = exec.Command("ffmpeg", "-loglevel", "error", "-f", "image2pipe", "-framerate", fmt.Sprint(fps), "-vcodec", "png", "-i", "pipe:0", "-an", "-threads", "1",
		"-vf", vf, "-loop", "0", "-f", "gif", "-y", out)
	v.cmd.Stderr = &v.stderr
	v.in, _ = v.cmd.StdinPipe()
	if err := v.cmd.Start(); err != nil {
		return err
	}
	r.video = v
	r.meta.Phase = "pre-roll"
	interval := time.Second / time.Duration(fps)
	next := time.Now()
	shot := func() bool {
		if d := time.Until(next); d > 0 {
			time.Sleep(d)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if t := h.tab(); t != nil {
			if img, err := h.capture(ctx, t, "png", nil, false); err == nil {
				if _, err := v.in.Write(img); err != nil {
					v.err = fmt.Errorf("ffmpeg stopped: %s", strings.TrimSpace(v.stderr.String()))
					return false
				}
			}
		}
		// When capture falls behind, restart the schedule from now; never burst to catch up.
		if next = next.Add(interval); next.Before(time.Now()) {
			next = time.Now()
		}
		return true
	}
	period := func(d time.Duration) {
		for end := time.Now().Add(d); ; {
			if !shot() || !time.Now().Before(end) {
				return
			}
		}
	}
	period(pre)
	go func() {
		defer close(v.done)
		for v.err == nil {
			select {
			case <-v.stop:
				period(v.postRoll)
				v.in.Close()
				if err := v.cmd.Wait(); err != nil && v.err == nil {
					v.err = fmt.Errorf("ffmpeg failed to encode the GIF: %s", strings.TrimSpace(v.stderr.String()))
				}
				os.Chmod(out, 0o600)
				return
			default:
				shot()
			}
		}
		v.in.Close()
		v.cmd.Wait()
	}()
	return v.err
}

// runStep gives one page command its place on the session timeline.
func (h *host) runStep(ctx context.Context, t *tab, cmd string, fn func(st *stepInfo) (M, error)) (M, error) {
	h.step++
	h.mu.Lock()
	h.dialogs = nil
	h.mu.Unlock()
	st := &stepInfo{N: h.step, Cmd: cmd, started: time.Now(), Result: "ok"}
	st.URLBefore, _ = h.location(ctx, t)
	framed := cmd == "nav" || cmd == "act" || cmd == "eval"
	if r := h.rec; r != nil {
		st.AtMs = r.at()
		if r.net != nil {
			r.net.setStep(st.N)
		}
		if framed && r.frames {
			r.frame(h, t, fmt.Sprintf("%da", st.N))
			st.Frames = append(st.Frames, fmt.Sprintf("%da", st.N))
		}
	} else if h.net != nil {
		h.net.setStep(st.N)
	}
	res, err := fn(st)
	if nt := h.tab(); nt != nil {
		t = nt
	}
	if err == nil && (cmd == "nav" || cmd == "act") {
		err = h.challenge(ctx, t)
	}
	bg, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	st.URLAfter, st.Title = h.location(bg, t)
	st.TookMs = time.Since(st.started).Milliseconds()
	h.mu.Lock()
	st.Dialogs = h.dialogs
	h.mu.Unlock()
	if err != nil {
		st.Result, st.Error = errCode(err), err.Error()
	}
	layer := h.net
	if r := h.rec; r != nil {
		layer = r.net
		if framed && r.frames {
			r.frame(h, t, fmt.Sprintf("%db", st.N))
			st.Frames = append(st.Frames, fmt.Sprintf("%db", st.N))
		}
		r.meta.LastStep = st.N
	}
	if layer != nil {
		layer.mu.Lock()
		for _, e := range layer.done {
			if e["_step"] == st.N {
				st.Requests++
				resp := e["response"].(M)
				if status, _ := resp["status"].(int); status >= 400 || e["_failure"] != nil {
					id := fmt.Sprintf("%d.%d", st.N, e["_seq"])
					st.Failed = append(st.Failed, id)
					req := e["request"].(M)
					st.net += fmt.Sprintf(", FAILED %s %s %s %d", id, req["method"], shortURL(fmt.Sprint(req["url"]), ""), status)
				}
			}
		}
		layer.mu.Unlock()
		st.net = fmt.Sprintf("%d req", st.Requests) + st.net
	}
	if h.rec != nil {
		appendLine(filepath.Join(h.rec.dir, "events.jsonl"), st)
	}
	if h.l.KeepLast > 0 {
		rs := ringStep{line: *st}
		rs.frame, _ = h.capture(bg, t, "jpeg", nil, false)
		h.ring = append(h.ring, rs)
		if len(h.ring) > h.l.KeepLast {
			h.ring = h.ring[1:]
		}
		if h.net != nil {
			// Keep only the requests of steps still in the buffer.
			h.net.mu.Lock()
			keep := h.net.done[:0]
			for _, e := range h.net.done {
				if e["_step"].(int) >= h.ring[0].line.N {
					keep = append(keep, e)
				}
			}
			h.net.done = keep
			h.net.mu.Unlock()
		}
	}
	if err != nil {
		// The failure is the moment diagnostics are needed, and it is too late to start recording then.
		if p := h.saveFailure(t, st.N); p != "" {
			err = &cmdErr{errCode(err), err.Error() + "\nfailure frame and outline: " + p}
		}
		return nil, err
	}
	if res == nil {
		res = M{}
	}
	res["step"] = st.N
	text, _ := res["text"].(string)
	if len(st.Dialogs) > 0 {
		text += "\ndialog: " + strings.Join(st.Dialogs, "; ")
		res["dialogs"] = st.Dialogs
	}
	if h.rec != nil && h.rec.net != nil && cmd == "act" {
		text += "\nnet " + st.net
	}
	res["text"] = strings.TrimSpace(text)
	return res, nil
}

// saveLast writes the steps kept in memory as a recording (spec 10.10).
func (h *host) saveLast(args []string) (M, error) {
	_, f, err := parse(args, "overwrite", "output")
	if err != nil {
		return nil, err
	}
	if h.l.KeepLast == 0 {
		return nil, fmt.Errorf("this session keeps no steps. Start it with --keep-last <n>")
	}
	if len(h.ring) == 0 {
		return nil, fmt.Errorf("no steps have run yet")
	}
	dir, err := outputPath(f.get("output", ""), "", f.has("overwrite"))
	if err != nil {
		return nil, err
	}
	os.RemoveAll(dir)
	must(os.MkdirAll(filepath.Join(dir, "frames"), 0o700))
	firstStep := h.ring[0].line
	meta := recMeta{Name: filepath.Base(dir), Session: h.l.Name, Purpose: h.l.Purpose, TabURL: firstStep.URLBefore, StartedAt: firstStep.started, EndedAt: time.Now(),
		FirstStep: firstStep.N, LastStep: h.ring[len(h.ring)-1].line.N, Phase: "completed", Reason: "save-last", Layers: M{"frames": "step", "network": h.net != nil}}
	for _, rs := range h.ring {
		line := rs.line
		line.AtMs = line.started.Sub(firstStep.started).Milliseconds()
		line.Frames = nil
		if rs.frame != nil {
			id := fmt.Sprintf("%db", line.N)
			os.WriteFile(filepath.Join(dir, "frames", id+".jpg"), rs.frame, 0o600)
			line.Frames = []string{id}
			meta.Frames++
		}
		appendLine(filepath.Join(dir, "events.jsonl"), line)
	}
	if h.net != nil {
		h.net.mu.Lock()
		meta.Requests = len(h.net.done)
		writeJSON(filepath.Join(dir, "network.har"), harLog(h.net.done, h.net.o, "", meta.TabURL))
		h.net.mu.Unlock()
	}
	writeJSON(filepath.Join(dir, "meta.json"), meta)
	os.WriteFile(filepath.Join(cacheDir(), "last-recording"), []byte(dir), 0o600)
	return M{"text": fmt.Sprintf("saved steps %d-%d to %s\nnext: browser2 record summary", meta.FirstStep, meta.LastStep, dir), "dir": dir}, nil
}
