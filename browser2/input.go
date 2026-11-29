package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"math/rand"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

type action struct {
	Do     string   `json:"do"`
	Target string   `json:"target,omitempty"`
	Text   string   `json:"text,omitempty"`
	Key    string   `json:"key,omitempty"`
	Option string   `json:"option,omitempty"`
	Files  []string `json:"files,omitempty"`
	Clear  bool     `json:"clear,omitempty"`
	Submit bool     `json:"submit,omitempty"`
}

// input is one act call's pacing: shaped like a person by default, immediate with --fast (spec 6).
type input struct {
	h    *host
	ctx  context.Context
	t    *tab
	fast bool
}

func (in *input) pause(lo, hi int) {
	if !in.fast {
		time.Sleep(time.Duration(lo+rand.Intn(hi-lo+1)) * time.Millisecond)
	}
}

func (in *input) mouse(typ string, x, y float64, extra M) error {
	p := M{"type": typ, "x": x, "y": y, "button": "none"}
	for k, v := range extra {
		p[k] = v
	}
	return in.h.c.call(in.ctx, in.t.session, "Input.dispatchMouseEvent", p, nil)
}

// move takes the pointer from where it was left to x,y along a curved path with uneven steps.
func (in *input) move(x, y float64) {
	x0, y0 := in.t.px, in.t.py
	steps := 1
	if !in.fast {
		steps = 16 + rand.Intn(12) + int(math.Hypot(x-x0, y-y0)/120)
	}
	bend := (rand.Float64() - 0.5) * math.Min(120, math.Hypot(x-x0, y-y0)/3)
	for i := 1; i <= steps; i++ {
		f := float64(i) / float64(steps)
		e := f * f * (3 - 2*f) // slow, fast, slow
		in.mouse("mouseMoved", x0+(x-x0)*e+bend*math.Sin(math.Pi*f), y0+(y-y0)*e+bend*0.4*math.Sin(math.Pi*f), nil)
		in.pause(5, 18)
	}
	in.t.px, in.t.py = x, y
}

func (in *input) click(x, y float64) error {
	in.move(x, y)
	in.pause(40, 140)
	if err := in.mouse("mousePressed", x, y, M{"button": "left", "buttons": 1, "clickCount": 1}); err != nil {
		return err
	}
	in.pause(50, 150)
	return in.mouse("mouseReleased", x, y, M{"button": "left", "clickCount": 1})
}

// wheel scrolls by dy in bursts of small notches, as a wheel or trackpad does.
func (in *input) wheel(dy float64) {
	for left := dy; math.Abs(left) > 1; {
		d := math.Copysign(math.Min(math.Abs(left), 60+rand.Float64()*80), left)
		in.mouse("mouseWheel", in.t.px, in.t.py, M{"deltaX": 0, "deltaY": d})
		left -= d
		in.pause(8, 30)
	}
	time.Sleep(120 * time.Millisecond) // let the scroll land before measuring
	in.pause(60, 200)
}

type keyDef struct {
	key, code, text string
	vk              int
	shift           bool
}

var namedKeys = map[string]keyDef{"Enter": {"Enter", "Enter", "\r", 13, false}, "Tab": {"Tab", "Tab", "", 9, false}, "Escape": {"Escape", "Escape", "", 27, false},
	"Backspace": {"Backspace", "Backspace", "", 8, false}, "Delete": {"Delete", "Delete", "", 46, false}, "Space": {" ", "Space", " ", 32, false},
	"ArrowLeft": {"ArrowLeft", "ArrowLeft", "", 37, false}, "ArrowUp": {"ArrowUp", "ArrowUp", "", 38, false}, "ArrowRight": {"ArrowRight", "ArrowRight", "", 39, false},
	"ArrowDown": {"ArrowDown", "ArrowDown", "", 40, false}, "Home": {"Home", "Home", "", 36, false}, "End": {"End", "End", "", 35, false},
	"PageUp": {"PageUp", "PageUp", "", 33, false}, "PageDown": {"PageDown", "PageDown", "", 34, false},
	"Shift": {"Shift", "ShiftLeft", "", 16, false}, "Control": {"Control", "ControlLeft", "", 17, false}, "Alt": {"Alt", "AltLeft", "", 18, false}, "Meta": {"Meta", "MetaLeft", "", 91, false}}

var modBit = map[string]int{"Alt": 1, "Control": 2, "Meta": 4, "Shift": 8}

// US keyboard punctuation: unshifted, shifted, code, virtual key.
var punct = []struct {
	plain, shifted rune
	code           string
	vk             int
}{{'-', '_', "Minus", 189}, {'=', '+', "Equal", 187}, {'[', '{', "BracketLeft", 219}, {']', '}', "BracketRight", 221}, {'\\', '|', "Backslash", 220},
	{';', ':', "Semicolon", 186}, {'\'', '"', "Quote", 222}, {',', '<', "Comma", 188}, {'.', '>', "Period", 190}, {'/', '?', "Slash", 191}, {'`', '~', "Backquote", 192}}

func keyOf(r rune) (keyDef, bool) {
	s := string(r)
	switch {
	case r >= 'a' && r <= 'z':
		return keyDef{s, "Key" + strings.ToUpper(s), s, int(r - 32), false}, true
	case r >= 'A' && r <= 'Z':
		return keyDef{s, "Key" + s, s, int(r), true}, true
	case r >= '0' && r <= '9':
		return keyDef{s, "Digit" + s, s, int(r), false}, true
	case r == ' ':
		return namedKeys["Space"], true
	case r == '\n':
		return namedKeys["Enter"], true
	}
	if i := strings.IndexRune(")!@#$%^&*(", r); i >= 0 {
		return keyDef{s, "Digit" + strconv.Itoa(i), s, '0' + i, true}, true
	}
	for _, p := range punct {
		if r == p.plain || r == p.shifted {
			return keyDef{s, p.code, s, p.vk, r == p.shifted}, true
		}
	}
	return keyDef{}, false
}

func (in *input) key(typ string, k keyDef, mods int) error {
	p := M{"type": typ, "key": k.key, "code": k.code, "windowsVirtualKeyCode": k.vk, "modifiers": mods}
	if typ == "keyDown" {
		if k.text != "" && mods&7 == 0 {
			p["text"] = k.text
		} else {
			p["type"] = "rawKeyDown"
		}
		if strings.EqualFold(k.key, "a") && mods&6 != 0 {
			p["commands"] = []string{"selectAll"} // a protocol key event alone does not run the editing command
		}
	}
	return in.h.c.call(in.ctx, in.t.session, "Input.dispatchKeyEvent", p, nil)
}

// press sends one key or a combination such as Control+A.
func (in *input) press(combo string) error {
	parts := strings.Split(combo, "+")
	if combo == "+" {
		parts = []string{"+"}
	}
	last := parts[len(parts)-1]
	k, ok := namedKeys[last]
	if r := []rune(last); !ok && len(r) == 1 {
		k, ok = keyOf(r[0])
	}
	if !ok {
		return fmt.Errorf("unknown key %q. Use a character or a name such as Enter, Tab, Escape, ArrowDown, Control+A", combo)
	}
	mods := 0
	held := parts[:len(parts)-1]
	if k.shift {
		held = append(held, "Shift")
	}
	for _, m := range held {
		if modBit[m] == 0 {
			return fmt.Errorf("unknown modifier %q. Use Shift, Control, Alt or Meta", m)
		}
		mods |= modBit[m]
		in.key("keyDown", namedKeys[m], mods)
		in.pause(20, 60)
	}
	if err := in.key("keyDown", k, mods); err != nil {
		return err
	}
	in.pause(35, 110)
	in.key("keyUp", k, mods)
	for i := len(held) - 1; i >= 0; i-- {
		mods &^= modBit[held[i]]
		in.key("keyUp", namedKeys[held[i]], mods)
	}
	return nil
}

func (in *input) typeText(text string) error {
	for _, r := range text {
		if _, ok := keyOf(r); ok {
			if err := in.press(string(r)); err != nil {
				return err
			}
		} else if err := in.h.c.call(in.ctx, in.t.session, "Input.insertText", M{"text": string(r)}, nil); err != nil {
			return err
		}
		in.pause(60, 220)
		if rand.Intn(14) == 0 {
			in.pause(250, 600) // people hesitate
		}
	}
	return nil
}

type elemInfo struct {
	Hit, Disabled, Password bool
	Tag, Covering           string
}

const checkFn = `function(hit) { const me = this.nodeType === 1 ? this : this.parentElement, e = !hit ? null : hit.nodeType === 1 ? hit : hit.parentElement,
 l = e && e.closest('label'), ml = me.closest('label');
 return { hit: !e || me.contains(e) || !!(l && l.control === me) || !!(ml && ml.contains(e)), disabled: !!me.disabled || me.getAttribute('aria-disabled') === 'true',
  password: me.type === 'password', tag: me.tagName, covering: e ? e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') : '' } }`

// aim brings an element into view and picks the point to act on, or says why it cannot be acted on.
func (in *input) aim(at refTarget, desc string, dry bool) (x, y float64, info elemInfo, err error) {
	h, t := in.h, in.t
	if _, err = h.world(in.ctx, t); err != nil {
		return
	}
	vw, vh := h.viewport(in.ctx, t)
	var bx, by, bw, bh float64
	for i := 0; ; i++ {
		var ok bool
		if bx, by, bw, bh, ok = h.box(in.ctx, t, at); !ok {
			err = errf("not_actionable", "%s is not visible (no size on the page). If it is a styled control, act on its label", desc)
			return
		}
		cy := by + bh/2
		if (cy > vh*0.08 && cy < vh*0.92) || dry {
			break
		}
		if i == 10 {
			// Wheel scrolling could not reach it (a nested scroller); let Chrome place it.
			h.c.call(in.ctx, at.session, "DOM.scrollIntoViewIfNeeded", M{"backendNodeId": at.backend}, nil)
		} else if i > 10 {
			break
		} else {
			in.wheel(cy - vh/2)
		}
	}
	// A point in the middle half of the box, not its exact centre.
	x = math.Min(math.Max(bx+bw*(0.25+rand.Float64()*0.5), 1), vw-1)
	y = math.Min(math.Max(by+bh*(0.25+rand.Float64()*0.5), 1), vh-1)
	hit := 0
	if at.frame == "" {
		var loc struct{ BackendNodeID int }
		h.c.call(in.ctx, t.session, "DOM.getNodeForLocation", M{"x": int(x), "y": int(y)}, &loc)
		hit = loc.BackendNodeID
	}
	if err = h.callOn(in.ctx, at, checkFn, hit, &info); err != nil {
		return
	}
	switch {
	case info.Disabled:
		err = errf("not_actionable", "%s is disabled", desc)
	case !info.Hit:
		err = errf("not_actionable", "%s is covered by <%s> at the point it would be clicked", desc, info.Covering)
	}
	return
}

func (h *host) cmdAct(ctx context.Context, args []string) (M, error) {
	pos, f, err := parse(args, "fast dry-run clear submit", "steps timeout")
	if err != nil {
		return nil, err
	}
	var acts []action
	if s := f.get("steps", ""); s != "" {
		if b, err := os.ReadFile(s); err == nil {
			s = string(b)
		}
		if err := json.Unmarshal([]byte(s), &acts); err != nil || len(acts) == 0 {
			return nil, fmt.Errorf(`--steps must be a JSON array or a file holding one, for example [{"do":"type","target":"label=Email","text":"a@b.c"},{"do":"click","target":"button \"Sign in\""}]: %v`, err)
		}
	} else {
		if len(pos) == 0 {
			return nil, fmt.Errorf("usage: act <click|type|press|scroll|select|hover|upload|wait> [target] [value] | --steps <json or file>")
		}
		a := action{Do: pos[0], Clear: f.has("clear"), Submit: f.has("submit")}
		rest := pos[1:]
		arg := func(i int) string {
			if i < len(rest) {
				return rest[i]
			}
			return ""
		}
		switch a.Do {
		case "press":
			a.Key = arg(0)
		case "type":
			a.Target, a.Text = arg(0), strings.Join(rest[min(1, len(rest)):], " ")
		case "select":
			a.Target, a.Option = arg(0), strings.Join(rest[min(1, len(rest)):], " ")
		case "upload":
			a.Target, a.Files = arg(0), rest[min(1, len(rest)):]
		default:
			a.Target = strings.Join(rest, " ")
		}
		acts = []action{a}
	}
	timeout, _ := strconv.Atoi(f.get("timeout", "10000"))
	var texts []string
	var last M
	for i, a := range acts {
		t := h.tab()
		if t == nil {
			return nil, errf("not_running", "the session has no open tab")
		}
		in := &input{h, ctx, t, f.has("fast")}
		if i > 0 {
			in.pause(200, 800)
		}
		res, err := h.runStep(ctx, t, "act", func(st *stepInfo) (M, error) { return in.act(a, f.has("dry-run"), timeout, st) })
		if err != nil {
			if len(acts) > 1 {
				err = &cmdErr{errCode(err), fmt.Sprintf("%sstep %d of %d failed (%s): %s", strings.Join(append(texts, ""), "\n"), i+1, len(acts), a.Do, err.Error())}
			}
			return nil, err
		}
		texts, last = append(texts, res["text"].(string)), res
	}
	last["text"] = strings.Join(texts, "\n")
	return last, nil
}

func (in *input) act(a action, dry bool, timeout int, st *stepInfo) (M, error) {
	h, t, ctx := in.h, in.t, in.ctx
	st.Verb = a.Do
	before, err := h.tree(ctx, t)
	if err != nil {
		return nil, err
	}
	loader := t.loader
	var at refTarget
	desc := ""
	needs := map[string]bool{"click": true, "type": true, "hover": true, "select": true, "upload": true}[a.Do] ||
		(a.Do == "scroll" && !map[string]bool{"up": true, "down": true, "top": true, "bottom": true, "": true}[strings.Fields(a.Target + " x")[0]])
	if needs {
		if a.Target == "" {
			return nil, fmt.Errorf("%s needs a target: a ref (e12), css=, text=, label= or role \"name\"", a.Do)
		}
		if at, desc, err = h.resolve(ctx, t, a.Target, before); err != nil {
			return nil, err
		}
		st.Target = M{"target": a.Target, "desc": desc}
	}
	done := a.Do + " " + desc
	hide := "" // typed text that must not come back through the change summary
	switch a.Do {
	case "click", "hover", "type":
		x, y, info, err := in.aim(at, desc, dry)
		if err != nil {
			return nil, err
		}
		if dry {
			break
		}
		if a.Do == "hover" {
			in.move(x, y)
			break
		}
		if err := in.click(x, y); err != nil {
			return nil, err
		}
		if a.Do == "type" {
			in.pause(80, 250)
			if a.Clear {
				in.press(map[bool]string{true: "Meta+a", false: "Control+a"}[runtime.GOOS == "darwin"])
				in.press("Backspace")
			}
			if err := in.typeText(a.Text); err != nil {
				return nil, err
			}
			// A password is recorded as its length only.
			st.Typed = a.Text
			if info.Password || (h.rec != nil && h.rec.meta.Redacted) {
				st.Typed = fmt.Sprintf("(%d chars)", len([]rune(a.Text)))
				hide = a.Text
			}
			done += " " + strconv.Quote(st.Typed)
			if a.Submit {
				in.pause(150, 400)
				in.press("Enter")
			}
		}
	case "press":
		st.Target = M{"key": a.Key}
		done = "press " + a.Key
		if !dry {
			if err := in.press(a.Key); err != nil {
				return nil, err
			}
		}
	case "scroll":
		_, vh := h.viewport(ctx, t)
		word := strings.Fields(a.Target + " x")
		amount, _ := strconv.ParseFloat(word[1], 64)
		if amount == 0 {
			amount = vh * 0.8
		}
		done = "scroll " + a.Target
		switch {
		case dry:
		case needs:
			if _, _, _, err := in.aim(at, desc, false); err != nil && errCode(err) != "not_actionable" {
				return nil, err
			}
		case word[0] == "up":
			in.wheel(-amount)
		case word[0] == "top" || word[0] == "bottom":
			for i := 0; i < 40; i++ {
				y0, _ := h.eval(ctx, t, "scrollY", false)
				in.wheel(map[bool]float64{true: -vh, false: vh}[word[0] == "top"])
				if y1, _ := h.eval(ctx, t, "scrollY", false); y0 == y1 {
					break
				}
			}
		default:
			in.wheel(amount)
		}
	case "select":
		if dry {
			break
		}
		// Typing the option's label selects it through the browser's own type-ahead, with trusted events and no popup.
		if err := h.c.call(ctx, at.session, "DOM.focus", M{"backendNodeId": at.backend}, nil); err != nil {
			return nil, errf("not_actionable", "%s cannot take focus", desc)
		}
		var label string
		if err := h.callOn(ctx, at, `function(want) { const all = [...(this.options || [])]; const o = all.find(o => o.text.trim() === want || o.value === want) || all.find(o => o.text.toLowerCase().includes(want.toLowerCase())); return o ? o.text.trim() : '' }`, a.Option, &label); err != nil || label == "" {
			return nil, errf("not_actionable", "%s has no option %q", desc, a.Option)
		}
		quick := &input{h, ctx, t, true}
		for _, r := range label {
			quick.press(string(r))
			time.Sleep(time.Duration(25+rand.Intn(40)) * time.Millisecond)
		}
		var got string
		h.callOn(ctx, at, `function() { return this.selectedOptions && this.selectedOptions[0] ? this.selectedOptions[0].text.trim() : '' }`, nil, &got)
		if got != label {
			return nil, errf("not_actionable", "%s shows %q after typing %q; it is not a native list. Click it and then click the option", desc, got, label)
		}
		done += " " + strconv.Quote(label)
	case "upload":
		var files []string
		for _, p := range a.Files {
			abs, _ := filepath.Abs(expand(p))
			if _, err := os.Stat(abs); err != nil {
				return nil, fmt.Errorf("file not found: %s", abs)
			}
			files = append(files, abs)
		}
		if len(files) == 0 {
			return nil, fmt.Errorf("upload needs at least one file")
		}
		if !dry {
			if err := h.c.call(ctx, at.session, "DOM.setFileInputFiles", M{"files": files, "backendNodeId": at.backend}, nil); err != nil {
				return nil, errf("not_actionable", "%s does not take files: %v", desc, err)
			}
		}
		done += fmt.Sprintf(" %d file(s)", len(files))
	case "wait":
		done = "wait " + a.Target
		if ms, err := strconv.Atoi(a.Target); err == nil {
			time.Sleep(time.Duration(ms) * time.Millisecond)
			break
		}
		found := false
		for deadline := time.Now().Add(time.Duration(timeout) * time.Millisecond); !found && time.Now().Before(deadline) && ctx.Err() == nil; {
			if glob, ok := strings.CutPrefix(a.Target, "url="); ok {
				u, _ := h.location(ctx, t)
				found = globMatch(glob, u)
			} else {
				_, _, err := h.resolve(ctx, t, a.Target, nil)
				found = err == nil || errCode(err) == "ambiguous_target"
			}
			if !found {
				time.Sleep(150 * time.Millisecond)
			}
		}
		if !found {
			return nil, errf("timeout", "%s did not appear within %d ms", a.Target, timeout)
		}
	default:
		return nil, fmt.Errorf("unknown action %q. Use click, type, press, scroll, select, hover, upload or wait", a.Do)
	}
	if dry {
		return M{"text": "would " + strings.TrimSpace(done)}, nil
	}
	h.settle(ctx, t, 3*time.Second)
	out := []string{"ok " + strings.TrimSpace(done)}
	if nt := h.tab(); nt != nil && nt == t && t.loader != loader {
		url, title := h.location(ctx, t)
		out = append(out, fmt.Sprintf("-> %s  %q", url, title))
	} else if after, err := h.tree(ctx, t); err == nil {
		st.Added, st.Removed = diff(names(before), names(after)), diff(names(after), names(before))
		if hide != "" {
			keep := func(l []string) (out []string) {
				for _, s := range l {
					if !strings.Contains(s, hide) {
						out = append(out, s)
					}
				}
				return
			}
			st.Added, st.Removed = keep(st.Added), keep(st.Removed)
		}
		for _, s := range st.Added {
			out = append(out, "+ "+s)
		}
		for _, s := range st.Removed {
			out = append(out, "- "+s)
		}
	}
	return M{"text": strings.Join(out, "\n")}, nil
}
