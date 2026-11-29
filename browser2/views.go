package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	xdraw "golang.org/x/image/draw"
	"golang.org/x/image/font"
	"golang.org/x/image/font/basicfont"
	"golang.org/x/image/math/fixed"
)

type reqView struct {
	id, method, url, mime, fail string
	step, seq, status           int
	size                        int64
	ms                          float64
	e                           M
}

func (r reqView) failed() bool { return r.fail != "" || r.status >= 400 }

type recData struct {
	dir     string
	meta    recMeta
	steps   []stepInfo
	console []M
	reqs    []reqView
	origin  string
}

func dig(m any, path ...string) any {
	for _, k := range path {
		mm, _ := m.(map[string]any)
		m = mm[k]
	}
	return m
}

func numOf(v any) float64 { f, _ := v.(float64); return f }

func loadRec(dir string) (*recData, error) {
	d := &recData{dir: dir}
	if err := readJSON(filepath.Join(dir, "meta.json"), &d.meta); err != nil {
		return nil, fmt.Errorf("%s is not a recording (no meta.json)", dir)
	}
	if f, err := os.Open(filepath.Join(dir, "events.jsonl")); err == nil {
		sc := bufio.NewScanner(f)
		sc.Buffer(nil, 4<<20)
		for sc.Scan() {
			var st stepInfo
			var raw M
			json.Unmarshal(sc.Bytes(), &raw)
			if raw["console"] != nil {
				d.console = append(d.console, raw)
			} else if json.Unmarshal(sc.Bytes(), &st) == nil {
				d.steps = append(d.steps, st)
			}
		}
		f.Close()
	}
	var entries []any
	var har M
	if readJSON(filepath.Join(dir, "network.har"), &har) == nil {
		entries, _ = dig(har, "log", "entries").([]any)
	} else if f, err := os.Open(filepath.Join(dir, "network.jsonl")); err == nil {
		// A recording that is still running has its requests one per line.
		sc := bufio.NewScanner(f)
		sc.Buffer(nil, 64<<20)
		for sc.Scan() {
			var e any
			if json.Unmarshal(sc.Bytes(), &e) == nil {
				entries = append(entries, e)
			}
		}
		f.Close()
	}
	for _, e := range entries {
		m, _ := e.(map[string]any)
		r := reqView{e: m, step: int(numOf(m["_step"])), seq: int(numOf(m["_seq"])), status: int(numOf(dig(m, "response", "status"))), ms: numOf(m["time"]),
			size: int64(numOf(dig(m, "response", "content", "size")))}
		r.id = fmt.Sprintf("%d.%d", r.step, r.seq)
		r.method, _ = dig(m, "request", "method").(string)
		r.url, _ = dig(m, "request", "url").(string)
		r.mime, _ = dig(m, "response", "content", "mimeType").(string)
		if f := m["_failure"]; f != nil {
			r.fail = first(str(dig(f, "blockedReason")), str(dig(f, "errorText")), "failed")
		}
		d.reqs = append(d.reqs, r)
	}
	if u, err := url.Parse(first(d.meta.TabURL, func() string {
		if len(d.steps) > 0 {
			return d.steps[len(d.steps)-1].URLAfter
		}
		return ""
	}())); err == nil && u.Host != "" {
		d.origin = u.Scheme + "://" + u.Host
	}
	if len(d.steps) > 0 && (d.origin == "" || strings.HasPrefix(d.origin, "about")) {
		if u, err := url.Parse(d.steps[len(d.steps)-1].URLAfter); err == nil && u.Host != "" {
			d.origin = u.Scheme + "://" + u.Host
		}
	}
	return d, nil
}

// shortURL prints a URL as its path when it is on the page's origin, with a long query cut (rule O5).
func shortURL(u, origin string) string {
	if origin != "" && strings.HasPrefix(u, origin) {
		u = first(u[len(origin):], "/")
	}
	if p, q, ok := strings.Cut(u, "?"); ok && len(q) > 60 {
		u = p + "?" + q[:60] + "..."
	}
	return u
}

func shortMime(m string) string {
	for _, k := range []string{"json", "html", "javascript", "css", "image", "font", "xml", "text"} {
		if strings.Contains(m, k) {
			return map[string]string{"javascript": "js"}[k] + map[bool]string{true: k}[k != "javascript"]
		}
	}
	return first(m, "-")
}

func (d *recData) reqLine(r reqView) string {
	s := fmt.Sprintf(" %-6s %-5s %-34s %3d  %-5s %8s %5.0f ms", r.id, r.method, shortURL(r.url, d.origin), r.status, shortMime(r.mime), size(r.size), r.ms)
	if r.failed() {
		s += "   FAILED " + r.fail
	}
	return strings.TrimRight(s, " ")
}

func (d *recData) what(st stepInfo) string {
	name := str(st.Target["desc"])
	if i := strings.Index(name, " ["); i > 0 && st.Cmd == "act" {
		name = name[:i]
	}
	switch {
	case st.Cmd == "nav" && st.Target["url"] != nil:
		return "nav " + shortURL(str(st.Target["url"]), d.origin)
	case st.Verb == "type":
		return fmt.Sprintf("type %s %s", name, st.Typed)
	case st.Verb == "press":
		return "press " + str(st.Target["key"])
	}
	return strings.TrimSpace(st.Cmd + " " + st.Verb + " " + name)
}

func parseRange(s string) (int, int, error) {
	a, b, isRange := strings.Cut(s, "-")
	lo, err := strconv.Atoi(a)
	hi := lo
	if isRange && err == nil {
		hi, err = strconv.Atoi(b)
	}
	if err != nil || hi < lo {
		return 0, 0, fmt.Errorf("invalid step range %q. Use a step such as 16 or a range such as 15-18", s)
	}
	return lo, hi, nil
}

func (d *recData) summary(lo, hi int) string {
	failed := 0
	for _, r := range d.reqs {
		if r.failed() {
			failed++
		}
	}
	end := d.meta.EndedAt
	if end.IsZero() {
		end = time.Now()
	}
	out := []string{fmt.Sprintf("recording %s   steps %d-%d   %.1f s   %d requests, %d failed   %d frames   origin %s   %s", d.meta.Name, d.meta.FirstStep, d.meta.LastStep,
		end.Sub(d.meta.StartedAt).Seconds(), len(d.reqs), failed, d.meta.Frames, d.origin, d.meta.Phase)}
	var hints []string
	for _, st := range d.steps {
		if st.N < lo || st.N > hi {
			continue
		}
		where := shortURL(st.URLAfter, d.origin)
		if st.URLAfter != st.URLBefore {
			where = "-> " + where
		}
		n, bad := 0, ""
		for _, r := range d.reqs {
			if r.step == st.N {
				n++
				if r.failed() && bad == "" {
					bad = fmt.Sprintf(", FAILED %s %s %s %d", r.id, r.method, shortURL(r.url, d.origin), r.status)
					hints = append(hints, "record show "+r.id)
				}
			}
		}
		net := "-"
		if n > 0 {
			net = fmt.Sprintf("%d req%s", n, bad)
		}
		line := fmt.Sprintf(" %-3d +%-6s %-34s %-14s %-22s %s", st.N, fmt.Sprintf("%.1fs", float64(st.AtMs)/1000), d.what(st), st.Result, where, net)
		if len(st.Dialogs) > 0 {
			line += "   dialog: " + strings.Join(st.Dialogs, "; ")
		}
		if st.Result != "ok" {
			hints = append([]string{fmt.Sprintf("record show %d", st.N)}, hints...)
		}
		out = append(out, strings.TrimRight(line, " "))
	}
	if n := len(d.console); n > 0 {
		out = append(out, fmt.Sprintf("console: %d lines (record show <step>)", n))
	}
	if len(hints) > 3 {
		hints = hints[:3]
	}
	if d.meta.Frames > 0 {
		hints = append(hints, fmt.Sprintf("record sheet %d-%d", max(d.meta.FirstStep, d.meta.LastStep-3), d.meta.LastStep))
	}
	return bound(strings.Join(out, "\n"), 0, "narrow with --step <range>") + "\nnext: " + strings.Join(hints, " | ")
}

func bodyPreview(text, enc, mime string, chars int, values bool) string {
	if enc == "base64" {
		return fmt.Sprintf("(binary, %s)", size(int64(len(text)*3/4)))
	}
	if !values {
		text = redactBody(text, mime) // rule O6: secrets by name stay out of the context unless asked for
	}
	var v any
	if json.Unmarshal([]byte(text), &v) == nil {
		text = compact(v)
	}
	text = strings.Join(strings.Fields(text), " ")
	if len(text) > chars {
		return fmt.Sprintf("%s... (%d of %d characters; --chars lifts the limit)", text[:chars], chars, len(text))
	}
	return text
}

func (d *recData) show(id string, f flags) (string, error) {
	chars, _ := strconv.Atoi(f.get("chars", "600"))
	if strings.Contains(id, ".") {
		for _, r := range d.reqs {
			if r.id != id {
				continue
			}
			out := []string{fmt.Sprintf("%s  %s %s   %d   %.0f ms   step %d +%.0f ms", r.id, r.method, r.url, r.status, r.ms, r.step, numOf(r.e["_stepOffsetMs"]))}
			if r.fail != "" {
				out = append(out, "failed    "+r.fail)
			}
			if pd, ok := dig(r.e, "request", "postData").(map[string]any); ok {
				out = append(out, fmt.Sprintf("request   %s   %s   %s", str(pd["mimeType"]), size(int64(len(str(pd["text"])))), bodyPreview(fmt.Sprint(pd["text"]), "", str(pd["mimeType"]), chars, f.has("values"))))
			}
			c, _ := dig(r.e, "response", "content").(map[string]any)
			if text, ok := c["text"].(string); ok {
				out = append(out, fmt.Sprintf("response  %s   %s   %s", r.mime, size(r.size), bodyPreview(text, str(c["encoding"]), r.mime, chars, f.has("values"))))
			} else {
				out = append(out, fmt.Sprintf("response  %s   %s   (no body captured)", r.mime, size(r.size)))
			}
			rh, _ := dig(r.e, "request", "headers").([]any)
			sh, _ := dig(r.e, "response", "headers").([]any)
			if !f.has("headers") && !f.has("values") {
				out = append(out, fmt.Sprintf("headers   %d request, %d response   (--headers lists names, --values shows values)", len(rh), len(sh)))
			} else {
				for i, hs := range [][]any{rh, sh} {
					var names []string
					for _, h := range hs {
						n := str(dig(h, "name"))
						if f.has("values") {
							n += ": " + str(dig(h, "value"))
						}
						names = append(names, n)
					}
					sort.Strings(names)
					sep := map[bool]string{true: "\n  ", false: ", "}[f.has("values")]
					out = append(out, []string{"request headers", "response headers"}[i]+sep+strings.Join(names, sep))
				}
			}
			return bound(strings.Join(out, "\n"), chars*4, "--chars lifts the limit"), nil
		}
		return "", fmt.Errorf("no request %s in this recording", id)
	}
	n, err := strconv.Atoi(id)
	if err != nil {
		return "", fmt.Errorf("invalid id %q. Use a step such as 16 or a request such as 16.2", id)
	}
	for _, st := range d.steps {
		if st.N != n {
			continue
		}
		out := []string{fmt.Sprintf("step %d   %s   +%.1fs   took %d ms   %s", st.N, d.what(st), float64(st.AtMs)/1000, st.TookMs, st.Result)}
		if st.Error != "" {
			out = append(out, "error     "+strings.Split(st.Error, "\n")[0])
		}
		if st.URLAfter != st.URLBefore {
			out = append(out, fmt.Sprintf("url       %s -> %s", shortURL(st.URLBefore, d.origin), shortURL(st.URLAfter, d.origin)))
		}
		for _, a := range st.Added {
			out = append(out, "changed   + "+a)
		}
		for _, a := range st.Removed {
			out = append(out, "changed   - "+a)
		}
		for _, a := range st.Dialogs {
			out = append(out, "dialog    "+a)
		}
		if len(st.Frames) > 0 {
			out = append(out, fmt.Sprintf("frames    %s   (record sheet %d)", strings.Join(st.Frames, ", "), st.N))
		}
		if st.Shot != "" {
			out = append(out, "shot      "+st.Shot)
		}
		for _, c := range d.console {
			if int(numOf(c["step"])) == n {
				out = append(out, fmt.Sprintf("console   %s: %s", str(c["console"]), str(c["text"])))
			}
		}
		var ok, bad []string
		for _, r := range d.reqs {
			if r.step == n && r.failed() {
				bad = append(bad, d.reqLine(r))
			} else if r.step == n {
				ok = append(ok, d.reqLine(r))
			}
		}
		if len(ok)+len(bad) > 0 {
			out = append(out, "requests")
			out = append(out, bad...) // problems first; successes may be collapsed
			if len(ok) > 20 {
				out = append(append(out, ok[:20]...), fmt.Sprintf(" ... %d more ok (record find --step %d)", len(ok)-20, n))
			} else {
				out = append(out, ok...)
			}
		}
		return bound(strings.Join(out, "\n"), 0, "use record find to narrow"), nil
	}
	return "", fmt.Errorf("no step %s in this recording (steps %d-%d)", id, d.meta.FirstStep, d.meta.LastStep)
}

func (d *recData) find(f flags) (string, error) {
	lo, hi := 0, 1<<30
	if s := f.get("step", ""); s != "" {
		var err error
		if lo, hi, err = parseRange(s); err != nil {
			return "", err
		}
	}
	o, err := parseNetOpts(flags{"status": f["status"], "method": f["method"]}, "all")
	if err != nil {
		return "", err
	}
	var out []string
	for _, r := range d.reqs {
		body := str(dig(r.e, "response", "content", "text")) + str(dig(r.e, "request", "postData", "text"))
		if r.step < lo || r.step > hi || (f.has("failed") && !r.failed()) || (len(o.Statuses) > 0 && !inRange(o.Statuses, r.status)) ||
			(len(o.Methods) > 0 && !in(o.Methods, strings.ToUpper(r.method))) || (f.has("url") && !globMatch(f.get("url", ""), r.url) && !globMatch(f.get("url", ""), shortURL(r.url, d.origin))) ||
			(f.has("body-contains") && !strings.Contains(body, f.get("body-contains", ""))) {
			continue
		}
		out = append(out, d.reqLine(r))
	}
	if len(out) == 0 {
		return "no requests match", nil
	}
	return bound(strings.Join(out, "\n"), 0, "narrow with --step, --url, --status or --method") + "\nnext: record show <id>", nil
}

func loadImage(p string) (image.Image, error) {
	f, err := os.Open(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	img, _, err := image.Decode(f)
	return img, err
}

// changedRegion is the bounding box of the pixels that differ, padded.
func changedRegion(a, b image.Image) image.Rectangle {
	r := image.Rectangle{}
	bb := b.Bounds()
	for y := bb.Min.Y; y < bb.Max.Y; y += 2 {
		for x := bb.Min.X; x < bb.Max.X; x += 2 {
			r1, g1, b1, _ := a.At(x, y).RGBA()
			r2, g2, b2, _ := b.At(x, y).RGBA()
			if d := int(r1>>8) - int(r2>>8) + int(g1>>8) - int(g2>>8) + int(b1>>8) - int(b2>>8); d > 40 || d < -40 {
				r = r.Union(image.Rect(x, y, x+1, y+1))
			}
		}
	}
	if r.Empty() {
		return bb
	}
	return r.Inset(-60).Intersect(bb)
}

// sheet builds one labelled contact sheet of step frames, so the agent opens one image instead of many.
func (d *recData) sheet(rng string, changed bool) (string, error) {
	if d.meta.Frames == 0 {
		return "", fmt.Errorf("this recording has no frames (it was started with --frames off)")
	}
	lo, hi, err := parseRange(rng)
	if err != nil {
		return "", err
	}
	var ids []string
	for n := lo; n <= hi; n++ {
		for _, s := range []string{"a", "b"} {
			id := strconv.Itoa(n) + s
			if _, err := os.Stat(filepath.Join(d.dir, "frames", id+".jpg")); err == nil && !(changed && s == "a") {
				ids = append(ids, id)
			}
		}
	}
	if len(ids) == 0 {
		return "", fmt.Errorf("no frames for steps %s. Steps that only read the page have none", rng)
	}
	note := ""
	if len(ids) > 16 {
		var pick []string
		for i := 0; i < 16; i++ {
			pick = append(pick, ids[i*(len(ids)-1)/15])
		}
		note = fmt.Sprintf("\nsampled 16 of %d frames; narrow the range to see all", len(ids))
		ids = pick
	}
	cols := min(4, len(ids))
	rows := (len(ids) + cols - 1) / cols
	const cw, pad = 480, 6
	var cells []image.Image
	ch := 0
	for _, id := range ids {
		img, err := loadImage(filepath.Join(d.dir, "frames", id+".jpg"))
		if err != nil {
			return "", err
		}
		crop := img.Bounds()
		if changed {
			if before, err := loadImage(filepath.Join(d.dir, "frames", strings.TrimSuffix(id, "b")+"a.jpg")); err == nil && before.Bounds() == img.Bounds() {
				crop = changedRegion(before, img)
			}
		}
		h := cw * crop.Dy() / crop.Dx()
		cell := image.NewRGBA(image.Rect(0, 0, cw, h))
		xdraw.ApproxBiLinear.Scale(cell, cell.Bounds(), img, crop, xdraw.Src, nil)
		// The label is drawn on the image because the agent sees only the image.
		xdraw.Draw(cell, image.Rect(0, 0, 9*len(id)+10, 20), image.NewUniform(color.Black), image.Point{}, xdraw.Src)
		(&font.Drawer{Dst: cell, Src: image.NewUniform(color.White), Face: basicfont.Face7x13, Dot: fixed.P(5, 15)}).DrawString(id)
		cells = append(cells, cell)
		ch = max(ch, h)
	}
	sheet := image.NewRGBA(image.Rect(0, 0, cols*(cw+pad)+pad, rows*(ch+pad)+pad))
	xdraw.Draw(sheet, sheet.Bounds(), image.NewUniform(color.RGBA{40, 40, 40, 255}), image.Point{}, xdraw.Src)
	legend := ""
	for i, c := range cells {
		x, y := pad+(i%cols)*(cw+pad), pad+(i/cols)*(ch+pad)
		xdraw.Draw(sheet, c.Bounds().Add(image.Pt(x, y)), c, image.Point{}, xdraw.Src)
		legend += map[bool]string{true: "\n ", false: " "}[i%cols == 0] + ids[i]
	}
	os.MkdirAll(filepath.Join(d.dir, "sheets"), 0o700)
	out := filepath.Join(d.dir, "sheets", rng+map[bool]string{true: "-changed"}[changed]+".png")
	f, err := os.OpenFile(out, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return "", err
	}
	defer f.Close()
	if err := png.Encode(f, sheet); err != nil {
		return "", err
	}
	return fmt.Sprintf("sheet %s   %d cells, %d x %d%s%s", out, len(ids), cols, rows, legend, note), nil
}

// review samples a GIF into a contact sheet and a JSON report, without Chrome (spec 10.5).
func review(gif string, f flags, d *recData) (M, error) {
	fps, e1 := f.num("fps", 2, 0.1, 30)
	width, e2 := f.num("width", 480, 64, 1920)
	cols, e3 := f.num("columns", 4, 1, 10)
	rows, e4 := f.num("rows", 4, 1, 10)
	for _, e := range []error{e1, e2, e3, e4} {
		if e != nil {
			return nil, e
		}
	}
	if !strings.EqualFold(filepath.Ext(gif), ".gif") {
		return nil, fmt.Errorf("review needs a .gif file: %s", gif)
	}
	raw, err := exec.Command("ffprobe", "-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries",
		"stream=codec_name,width,height,nb_read_frames,duration,r_frame_rate:format=duration", "-of", "json", gif).Output()
	if err != nil {
		return nil, fmt.Errorf("ffprobe could not read %s (is ffmpeg installed?): %v", gif, err)
	}
	var probe struct {
		Streams []struct {
			Codec    string `json:"codec_name"`
			Frames   string `json:"nb_read_frames"`
			Rate     string `json:"r_frame_rate"`
			Duration string
			Width    int
			Height   int
		}
		Format struct{ Duration string }
	}
	json.Unmarshal(raw, &probe)
	if len(probe.Streams) == 0 || probe.Streams[0].Codec != "gif" {
		return nil, fmt.Errorf("not a readable GIF: %s", gif)
	}
	s := probe.Streams[0]
	frames, _ := strconv.Atoi(s.Frames)
	duration, _ := strconv.ParseFloat(first(s.Duration, probe.Format.Duration), 64)
	if frames < 1 || duration <= 0 {
		return nil, fmt.Errorf("could not read the frame count or duration of %s", gif)
	}
	// Lower the rate when needed so the sheet covers the whole recording.
	rate := min(fps, cols*rows/duration)
	outDir := expand(f.get("out-dir", filepath.Join(filepath.Dir(gif), ".gif-review")))
	os.MkdirAll(outDir, 0o700)
	stem := strings.TrimSuffix(filepath.Base(gif), filepath.Ext(gif))
	sheet, meta := filepath.Join(outDir, stem+"-contact-sheet.png"), filepath.Join(outDir, stem+"-review.json")
	if out, err := exec.Command("ffmpeg", "-v", "error", "-i", gif, "-vf", fmt.Sprintf("fps=%v,scale=%d:-1:flags=lanczos,tile=%dx%d", rate, int(width), int(cols), int(rows)),
		"-frames:v", "1", "-y", sheet).CombinedOutput(); err != nil {
		return nil, fmt.Errorf("ffmpeg could not build the sheet: %s", strings.TrimSpace(string(out)))
	}
	os.Chmod(sheet, 0o600)
	// Each cell is labelled with the step that was current, when the GIF belongs to a recording.
	var cells []M
	legend := ""
	for i := 0; d != nil && i < int(cols*rows) && float64(i)/rate < duration; i++ {
		atMs, step := int64(float64(i)/rate*1000), 0
		for _, st := range d.steps {
			if st.AtMs <= atMs {
				step = st.N
			}
		}
		cells = append(cells, M{"cell": i + 1, "at_ms": atMs, "step": step})
		legend += fmt.Sprintf("%s%d:step %d", map[bool]string{true: "\n ", false: "  "}[i%int(cols) == 0], i+1, step)
	}
	report := M{"input": gif, "frame_count": frames, "duration_seconds": duration, "frame_rate": s.Rate, "dimensions": M{"width": s.Width, "height": s.Height},
		"review": M{"sample_fps": rate, "frame_width": int(width), "columns": int(cols), "rows": int(rows), "contact_sheet": sheet, "metadata": meta, "cells": cells}}
	writeJSON(meta, report)
	report["text"] = fmt.Sprintf("sheet %s   %d frames, %.1f s, sampled at %.2f fps, %d x %d%s\nreport %s", sheet, frames, duration, rate, int(cols), int(rows), legend, meta)
	return report, nil
}

// extract writes the chronological, non-executable request recipe of spec 10.8.
func extract(src string, d *recData, f flags) (M, error) {
	o, err := parseNetOpts(f, "api")
	if err != nil {
		return nil, err
	}
	lo, hi := 0, 1<<30
	if s := f.get("step", ""); s != "" {
		if lo, hi, err = parseRange(s); err != nil {
			return nil, err
		}
	}
	body := func(text any, mime, enc any) any {
		s, ok := text.(string)
		if !ok {
			return nil
		}
		m := first(str(mime), "application/octet-stream")
		if o.Redact && enc == nil {
			s = redactBody(s, m)
		}
		b := M{"mime_type": m, "text": s}
		if enc != nil {
			b["encoding"] = enc
		} else {
			var v any
			if json.Unmarshal([]byte(s), &v) == nil && (strings.Contains(m, "json") || strings.HasPrefix(strings.TrimSpace(s), "{") || strings.HasPrefix(strings.TrimSpace(s), "[")) {
				b["json"] = v
			}
		}
		return b
	}
	headers := func(v any) M {
		out := M{}
		hs, _ := v.([]any)
		for _, h := range hs {
			out[strings.ToLower(str(dig(h, "name")))] = dig(h, "value")
		}
		return out
	}
	reqs := []M{}
	for _, r := range d.reqs {
		typ := first(str(r.e["_resourceType"]), "Other")
		if !o.reqMatch(typ, strings.ToUpper(r.method), r.url) || !o.respMatch(r.status, r.mime, 0) || o.MinSize > float64(r.size) || r.step < lo || r.step > hi {
			continue
		}
		q := dig(r.e, "request", "queryString")
		if o.Redact {
			q = redactValue(q, "")
		}
		t := M{"total_ms": r.e["time"]}
		tm, _ := r.e["timings"].(map[string]any)
		for k, v := range tm {
			t[k] = v
		}
		rq := M{"sequence": len(reqs) + 1, "started_at": r.e["startedDateTime"], "resource_type": typ, "method": r.method, "url": r.url,
			"headers": headers(dig(r.e, "request", "headers")), "query": q, "body": body(dig(r.e, "request", "postData", "text"), dig(r.e, "request", "postData", "mimeType"), nil),
			"response": M{"status": r.status, "status_text": dig(r.e, "response", "statusText"), "headers": headers(dig(r.e, "response", "headers")), "mime_type": r.mime,
				"body": body(dig(r.e, "response", "content", "text"), r.mime, dig(r.e, "response", "content", "encoding"))},
			"timing": t, "failure": r.e["_failure"]}
		if r.e["_step"] != nil {
			rq["id"] = r.id
		}
		reqs = append(reqs, rq)
	}
	var recipe any = M{"version": 1, "kind": "browser-tools-network-recipe", "source_har": src, "generated_at": time.Now().UTC().Format(time.RFC3339), "filters": o,
		"request_count": len(reqs), "requests": reqs, "notes": []string{"This file describes captured requests but does not execute them.",
			"Validate dynamic tokens, cookies, ordering dependencies, and side effects before writing or running a replay script."}}
	if o.Redact {
		b, _ := json.Marshal(recipe)
		json.Unmarshal(b, &recipe)
		recipe = redactValue(recipe, "")
	}
	def := strings.TrimSuffix(src, filepath.Ext(src)) + "-recipe.json"
	if isDir(src) {
		def = filepath.Join(src, "requests-recipe.json")
	}
	out, err := outputPath(f.get("output", def), ".json", f.has("overwrite") || !f.has("output"))
	if err != nil {
		return nil, err
	}
	if err := writeJSON(out, recipe); err != nil {
		return nil, err
	}
	return M{"text": fmt.Sprintf("recipe %s   %d requests", out, len(reqs)), "path": out, "request_count": len(reqs)}, nil
}

// cmdRecordView serves every record command that only reads files.
func cmdRecordView(args []string) (M, error) {
	pos, f, err := parse(args[1:], "failed headers values changed redact overwrite", "dir step status url method body-contains chars har gif output fps width columns rows out-dir "+netFlags)
	if err != nil {
		return nil, err
	}
	dir := expand(f.get("dir", ""))
	file := ""
	var rest []string
	for _, p := range pos {
		switch ext := strings.ToLower(filepath.Ext(p)); {
		case isDir(expand(p)):
			dir = expand(p)
		case ext == ".gif" || ext == ".har":
			file = expand(p)
		default:
			rest = append(rest, p)
		}
	}
	if dir == "" && file == "" {
		b, _ := os.ReadFile(filepath.Join(cacheDir(), "last-recording"))
		if dir = string(b); dir == "" {
			return nil, fmt.Errorf("no recording found. Pass its directory, or start one with: browser2 record start --output <dir>")
		}
	}
	var d *recData
	if dir != "" {
		if d, err = loadRec(dir); err != nil {
			return nil, err
		}
	}
	text := ""
	switch args[0] {
	case "review":
		if file == "" {
			file = filepath.Join(dir, "video.gif")
		} else if d, err = loadRec(filepath.Dir(file)); err != nil {
			d = nil
		}
		return review(file, f, d)
	case "extract":
		src := first(file, dir)
		if file != "" {
			var har M
			if err := readJSON(file, &har); err != nil || dig(har, "log", "entries") == nil {
				return nil, fmt.Errorf("not a HAR 1.2 file: %s", file)
			}
			tmp, _ := os.MkdirTemp("", "browser2-har-")
			defer os.RemoveAll(tmp)
			writeJSON(filepath.Join(tmp, "meta.json"), recMeta{})
			writeJSON(filepath.Join(tmp, "network.har"), har)
			d, _ = loadRec(tmp)
		}
		return extract(src, d, f)
	case "export":
		if d == nil {
			return nil, fmt.Errorf("export needs a recording directory")
		}
		for kind, ext := range map[string]string{"har": ".har", "gif": ".gif"} {
			if !f.has(kind) {
				continue
			}
			out, err := outputPath(f.get(kind, ""), ext, f.has("overwrite"))
			if err != nil {
				return nil, err
			}
			if kind == "gif" {
				in, err := os.Open(filepath.Join(dir, "video.gif"))
				if err != nil {
					return nil, fmt.Errorf("this recording has no video. Record with --video <fps>")
				}
				w, _ := os.OpenFile(out, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
				io.Copy(w, in)
				w.Close()
				in.Close()
			} else {
				var entries []M
				for _, r := range d.reqs {
					entries = append(entries, r.e)
				}
				var har any = harLog(entries, &netOpts{Redact: d.meta.Redacted || f.has("redact"), Filters: flags{}}, d.meta.TabTitle, d.meta.TabURL)
				if f.has("redact") {
					b, _ := json.Marshal(har)
					json.Unmarshal(b, &har)
					har = redactValue(har, "")
				}
				if err := writeJSON(out, har); err != nil {
					return nil, err
				}
			}
			text += "wrote " + out + "\n"
		}
		if text == "" {
			return nil, fmt.Errorf("usage: record export --har <file.har> | --gif <file.gif>")
		}
	case "summary":
		lo, hi := 0, 1<<30
		if s := f.get("step", ""); s != "" {
			if lo, hi, err = parseRange(s); err != nil {
				return nil, err
			}
		}
		text = d.summary(lo, hi)
	case "show":
		if len(rest) != 1 {
			return nil, fmt.Errorf("usage: record show <step> | <step>.<request> [--chars n] [--headers] [--values]")
		}
		text, err = d.show(rest[0], f)
	case "find":
		text, err = d.find(f)
	case "sheet":
		if len(rest) != 1 {
			rest = []string{fmt.Sprintf("%d-%d", d.meta.FirstStep, d.meta.LastStep)}
		}
		text, err = d.sheet(rest[0], f.has("changed"))
	default:
		return nil, fmt.Errorf("unknown record command %q. See: browser2 record --help", args[0])
	}
	if err != nil {
		return nil, err
	}
	return M{"text": strings.TrimSpace(text)}, nil
}

var _ = jpeg.Decode // frames are JPEG; the import registers the decoder
