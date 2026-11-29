package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

type refTarget struct {
	session string // session that owns the node
	backend int
	frame   string // set when the node lives in an out-of-process frame
}

type node struct {
	role, name, value, state string
	depth                    int
	ref                      string
	at                       refTarget
}

func (n node) String() string {
	s := n.role
	if n.name != "" {
		s += " " + strconv.Quote(n.name)
	}
	return s
}

var actionable = map[string]bool{"button": true, "link": true, "textbox": true, "searchbox": true, "checkbox": true, "radio": true, "combobox": true,
	"listbox": true, "option": true, "menuitem": true, "menuitemcheckbox": true, "menuitemradio": true, "tab": true, "switch": true, "slider": true,
	"spinbutton": true, "treeitem": true}

func str(v any) string {
	switch x := v.(type) {
	case string:
		return strings.Join(strings.Fields(x), " ")
	case nil:
		return ""
	}
	return fmt.Sprint(v)
}

// tree reads the accessibility tree of the tab, its frames included, and gives actionable nodes a ref.
func (h *host) tree(ctx context.Context, t *tab) ([]node, error) {
	h.mu.Lock()
	if t.refLoader != t.loader || t.refs == nil {
		// A new document: old refs must answer stale_ref, so they are dropped and numbers are not reused.
		t.refs, t.refOf, t.refLoader = map[string]refTarget{}, map[string]string{}, t.loader
	}
	sources := []refTarget{{session: t.session}}
	for s, frame := range h.frames {
		sources = append(sources, refTarget{session: s, frame: frame})
	}
	h.mu.Unlock()
	var ft struct {
		FrameTree struct {
			ChildFrames []struct{ Frame struct{ ID string } }
		}
	}
	h.c.call(ctx, t.session, "Page.getFrameTree", nil, &ft)
	frames := []string{""}
	for _, c := range ft.FrameTree.ChildFrames {
		frames = append(frames, c.Frame.ID)
	}
	var out []node
	for si, src := range sources {
		for fi, frame := range frames {
			if si > 0 && fi > 0 {
				break
			}
			var r struct {
				Nodes []struct {
					NodeID, ParentID  string
					Ignored           bool
					Role, Name, Value struct{ Value any }
					Properties        []struct {
						Name  string
						Value struct{ Value any }
					}
					ChildIDs         []string
					BackendDOMNodeID int
				}
			}
			p := M{}
			if frame != "" {
				p["frameId"] = frame
			}
			if err := h.c.call(ctx, src.session, "Accessibility.getFullAXTree", p, &r); err != nil {
				if si == 0 && fi == 0 {
					return nil, err
				}
				continue // a frame that went away, or one that lives in another process
			}
			byID := map[string]int{}
			for i, n := range r.Nodes {
				byID[n.NodeID] = i
			}
			base := 0
			if si+fi > 0 {
				out = append(out, node{role: "frame"})
				base = 1
			}
			var walk func(id string, depth int, parentName string)
			walk = func(id string, depth int, parentName string) {
				i, ok := byID[id]
				if !ok {
					return
				}
				n := r.Nodes[i]
				role, name := str(n.Role.Value), str(n.Name.Value)
				show := !n.Ignored && role != "InlineTextBox" && role != "LineBreak" && !(name == "" && (role == "generic" || role == "none" || role == "LabelText" || role == "MenuListPopup" || role == ""))
				if role == "StaticText" {
					role = "text"
					show = show && !strings.Contains(parentName, name)
				}
				if role == "RootWebArea" {
					role = "page"
				}
				if show {
					nd := node{role: role, name: name, value: str(n.Value.Value), depth: depth, at: refTarget{src.session, n.BackendDOMNodeID, src.frame}}
					focusable := false
					for _, p := range n.Properties {
						v := str(p.Value.Value)
						switch {
						case p.Name == "focusable":
							focusable = v == "true"
						case (p.Name == "disabled" || p.Name == "focused" || p.Name == "expanded" || p.Name == "selected" || p.Name == "required") && v == "true":
							nd.state += " " + p.Name
						case p.Name == "checked" && v != "false":
							nd.state += " checked"
						}
					}
					if actionable[role] || (focusable && role != "page") {
						key := src.session + ":" + strconv.Itoa(n.BackendDOMNodeID)
						h.mu.Lock()
						if t.refOf[key] == "" {
							h.refN++
							t.refOf[key] = "e" + strconv.Itoa(h.refN)
							t.refs[t.refOf[key]] = nd.at
						}
						nd.ref = t.refOf[key]
						h.mu.Unlock()
					}
					out = append(out, nd)
					depth++
					parentName = name
				}
				for _, c := range n.ChildIDs {
					walk(c, depth, parentName)
				}
			}
			for _, n := range r.Nodes {
				if n.ParentID == "" {
					walk(n.NodeID, base, "")
					break
				}
			}
		}
	}
	return out, nil
}

func line(n node) string {
	s := strings.Repeat(" ", n.depth) + n.String()
	if n.ref != "" {
		s += " [" + n.ref + "]"
	}
	if n.value != "" && n.value != n.name {
		s += " value=" + strconv.Quote(n.value)
	}
	return s + n.state
}

// outline renders the tree, or the part under one element, as indented text (spec 9.1).
func (h *host) outline(ctx context.Context, t *tab, within string) (string, error) {
	nodes, err := h.tree(ctx, t)
	if err != nil {
		return "", err
	}
	from, until := 0, len(nodes)
	if within != "" {
		at, _, err := h.resolve(ctx, t, within, nodes)
		if err != nil {
			return "", err
		}
		for i, n := range nodes {
			if n.at == at {
				from = i
				for until = i + 1; until < len(nodes) && nodes[until].depth > n.depth; until++ {
				}
				break
			}
		}
	}
	var b strings.Builder
	for _, n := range nodes[from:until] {
		b.WriteString(line(n) + "\n")
	}
	return b.String(), nil
}

var refRe = regexp.MustCompile(`^e\d+$`)
var roleRe = regexp.MustCompile(`^([A-Za-z]+)(?:\s+"(.*)")?$`)

// resolve turns a ref or a locator into one element. Locators: css=, text=, label=, or `role "name"` as printed by read.
func (h *host) resolve(ctx context.Context, t *tab, target string, nodes []node) (refTarget, string, error) {
	if refRe.MatchString(target) {
		h.mu.Lock()
		at, ok := t.refs[target]
		stale := t.refLoader != t.loader
		h.mu.Unlock()
		if !ok || stale {
			return at, "", errf("stale_ref", "ref %s is from an earlier page. Read the page again", target)
		}
		return at, "[" + target + "]", nil
	}
	if sel, ok := strings.CutPrefix(target, "css="); ok {
		var doc struct{ Root struct{ NodeID int } }
		var q struct{ NodeIDs []int }
		if err := h.c.call(ctx, t.session, "DOM.getDocument", M{"depth": 0}, &doc); err != nil {
			return refTarget{}, "", err
		}
		if err := h.c.call(ctx, t.session, "DOM.querySelectorAll", M{"nodeId": doc.Root.NodeID, "selector": sel}, &q); err != nil {
			return refTarget{}, "", err
		}
		if len(q.NodeIDs) != 1 {
			code := map[bool]string{true: "not_actionable", false: "ambiguous_target"}[len(q.NodeIDs) == 0]
			return refTarget{}, "", errf(code, "%d elements match %s", len(q.NodeIDs), target)
		}
		var d struct{ Node struct{ BackendNodeID int } }
		err := h.c.call(ctx, t.session, "DOM.describeNode", M{"nodeId": q.NodeIDs[0]}, &d)
		return refTarget{session: t.session, backend: d.Node.BackendNodeID}, target, err
	}
	if nodes == nil {
		var err error
		if nodes, err = h.tree(ctx, t); err != nil {
			return refTarget{}, "", err
		}
	}
	role, name := "", target
	if v, ok := strings.CutPrefix(target, "text="); ok {
		name = v
	} else if v, ok := strings.CutPrefix(target, "label="); ok {
		role, name = "label", v
	} else if m := roleRe.FindStringSubmatch(target); m != nil {
		role, name = m[1], m[2]
	} else {
		return refTarget{}, "", fmt.Errorf(`cannot read target %q. Use a ref (e12), css=<selector>, text=<text>, label=<text>, or role "name"`, target)
	}
	var exact, partial []node
	for _, n := range nodes {
		if role == "label" && !map[string]bool{"textbox": true, "searchbox": true, "checkbox": true, "radio": true, "combobox": true, "listbox": true, "switch": true, "slider": true, "spinbutton": true, "button": true}[n.role] {
			continue
		}
		if role != "" && role != "label" && !strings.EqualFold(role, n.role) {
			continue
		}
		switch {
		case name == "" || strings.EqualFold(n.name, name):
			exact = append(exact, n)
		case strings.Contains(strings.ToLower(n.name), strings.ToLower(name)):
			partial = append(partial, n)
		}
	}
	hits := exact
	if len(hits) == 0 {
		hits = partial
	}
	if role == "" {
		// text= matches a link and the text inside it alike; the element a person would click wins.
		var withRef []node
		for _, n := range hits {
			if n.ref != "" {
				withRef = append(withRef, n)
			}
		}
		if len(withRef) > 0 {
			hits = withRef
		}
	}
	switch len(hits) {
	case 0:
		return refTarget{}, "", errf("not_actionable", "nothing on the page matches %s", target)
	case 1:
		return hits[0].at, strings.TrimSpace(line(hits[0])), nil
	}
	var c []string
	for i, n := range hits {
		if i == 8 {
			c = append(c, fmt.Sprintf("... %d more", len(hits)-8))
			break
		}
		c = append(c, strings.TrimSpace(line(n)))
	}
	return refTarget{}, "", errf("ambiguous_target", "%d elements match %s. Use a ref:\n%s", len(hits), target, strings.Join(c, "\n"))
}

// call runs a function on an element in an isolated world and returns its value.
func (h *host) callOn(ctx context.Context, at refTarget, fn string, arg any, out any) error {
	p := M{"backendNodeId": at.backend, "objectGroup": "b2"}
	h.mu.Lock()
	for _, t := range h.tabs {
		if t.session == at.session && t.world != 0 && t.worldLoader == t.loader {
			p["executionContextId"] = t.world
		}
	}
	h.mu.Unlock()
	defer h.c.call(ctx, at.session, "Runtime.releaseObjectGroup", M{"objectGroup": "b2"}, nil)
	var o struct{ Object struct{ ObjectID string } }
	if err := h.c.call(ctx, at.session, "DOM.resolveNode", p, &o); err != nil {
		return errf("stale_ref", "the element is no longer on the page. Read the page again")
	}
	args := []M{}
	switch a := arg.(type) {
	case string:
		args = append(args, M{"value": a})
	case int: // another element, by backend node id
		p["backendNodeId"] = a
		var ho struct{ Object struct{ ObjectID string } }
		if a != 0 && h.c.call(ctx, at.session, "DOM.resolveNode", p, &ho) == nil {
			args = append(args, M{"objectId": ho.Object.ObjectID})
		}
	}
	var r struct {
		Result           struct{ Value json.RawMessage }
		ExceptionDetails *struct{ Text string }
	}
	if err := h.c.call(ctx, at.session, "Runtime.callFunctionOn", M{"objectId": o.Object.ObjectID, "functionDeclaration": fn, "arguments": args, "returnByValue": true}, &r); err != nil {
		return err
	}
	if r.ExceptionDetails != nil {
		return fmt.Errorf("%s", r.ExceptionDetails.Text)
	}
	if out != nil && len(r.Result.Value) > 0 {
		return json.Unmarshal(r.Result.Value, out)
	}
	return nil
}

// box returns the element's first visible rectangle in main-viewport CSS pixels.
func (h *host) box(ctx context.Context, t *tab, at refTarget) (x, y, w, hgt float64, ok bool) {
	quad := func(session string, backend int) []float64 {
		var r struct{ Quads [][]float64 }
		h.c.call(ctx, session, "DOM.getContentQuads", M{"backendNodeId": backend}, &r)
		if len(r.Quads) == 0 || len(r.Quads[0]) != 8 {
			return nil
		}
		return r.Quads[0]
	}
	q := quad(at.session, at.backend)
	if q == nil {
		return
	}
	x, y, w, hgt = q[0], q[1], q[2]-q[0], q[5]-q[1]
	if at.frame != "" {
		var o struct{ BackendNodeID int }
		h.c.call(ctx, t.session, "DOM.getFrameOwner", M{"frameId": at.frame}, &o)
		if f := quad(t.session, o.BackendNodeID); f != nil {
			x, y = x+f[0], y+f[1]
		}
	}
	return x, y, w, hgt, w > 0 && hgt > 0
}

func (h *host) viewport(ctx context.Context, t *tab) (w, hgt float64) {
	var m struct {
		CSSVisualViewport struct{ ClientWidth, ClientHeight float64 }
	}
	h.c.call(ctx, t.session, "Page.getLayoutMetrics", nil, &m)
	return m.CSSVisualViewport.ClientWidth, m.CSSVisualViewport.ClientHeight
}

func (h *host) capture(ctx context.Context, t *tab, format string, clip M, beyond bool) ([]byte, error) {
	p := M{"format": format, "captureBeyondViewport": beyond, "optimizeForSpeed": true}
	if format == "jpeg" {
		p["quality"] = 80
	}
	if clip != nil {
		p["clip"] = clip
	}
	var r struct{ Data string }
	if err := h.c.call(ctx, t.session, "Page.captureScreenshot", p, &r); err != nil {
		return nil, err
	}
	return base64.StdEncoding.DecodeString(r.Data)
}

func (h *host) cmdNav(ctx context.Context, t *tab, args []string, st *stepInfo) (M, error) {
	pos, f, err := parse(args, "new", "")
	if err != nil || len(pos) == 0 {
		return nil, fmt.Errorf("usage: nav <url> [--new] | back | forward | reload | tabs | tab <n>")
	}
	st.Verb = pos[0]
	switch pos[0] {
	case "tabs", "tab":
		var ts struct {
			TargetInfos []struct{ TargetID, Type, URL, Title string }
		}
		h.c.call(ctx, "", "Target.getTargets", nil, &ts)
		h.mu.Lock()
		defer h.mu.Unlock()
		if pos[0] == "tab" {
			n, _ := strconv.Atoi(strings.Join(pos[1:], ""))
			if n < 1 || n > len(h.order) {
				return nil, fmt.Errorf("no tab %s. List them with: nav tabs", strings.Join(pos[1:], ""))
			}
			h.cur = h.order[n-1]
		}
		var out []string
		for i, s := range h.order {
			for _, ti := range ts.TargetInfos {
				if ti.TargetID == h.tabs[s].target {
					out = append(out, fmt.Sprintf("%s%d  %s  %q", map[bool]string{true: "* ", false: "  "}[s == h.cur], i+1, ti.URL, ti.Title))
				}
			}
		}
		return M{"text": strings.Join(out, "\n")}, nil
	case "back", "forward":
		var hist struct {
			CurrentIndex int
			Entries      []struct{ ID int }
		}
		h.c.call(ctx, t.session, "Page.getNavigationHistory", nil, &hist)
		i := hist.CurrentIndex + map[string]int{"back": -1, "forward": 1}[pos[0]]
		if i < 0 || i >= len(hist.Entries) {
			return nil, fmt.Errorf("no page to go %s to", pos[0])
		}
		err = h.c.call(ctx, t.session, "Page.navigateToHistoryEntry", M{"entryId": hist.Entries[i].ID}, nil)
	case "reload":
		err = h.c.call(ctx, t.session, "Page.reload", nil, nil)
	default:
		url := pos[0]
		if !strings.Contains(url, ":") {
			url = "https://" + url
		}
		st.Verb, st.Target = "", M{"url": url}
		if f.has("new") {
			// A new tab opens in the background and never takes focus.
			var r struct{ TargetID string }
			if err := h.c.call(ctx, "", "Target.createTarget", M{"url": "about:blank", "background": true}, &r); err != nil {
				return nil, err
			}
			for i := 0; i < 100; i++ {
				h.mu.Lock()
				for s, nt := range h.tabs {
					if nt.target == r.TargetID {
						h.cur, t = s, nt
					}
				}
				h.mu.Unlock()
				if t.target == r.TargetID {
					break
				}
				time.Sleep(30 * time.Millisecond)
			}
		}
		var r struct{ ErrorText string }
		err = h.c.call(ctx, t.session, "Page.navigate", M{"url": url}, &r)
		if err == nil && r.ErrorText != "" && r.ErrorText != "net::ERR_ABORTED" {
			err = fmt.Errorf("could not load %s: %s", url, r.ErrorText)
		}
	}
	if err != nil {
		return nil, err
	}
	time.Sleep(50 * time.Millisecond)
	h.settle(ctx, t, 30*time.Second)
	url, title := h.location(ctx, t)
	return M{"text": fmt.Sprintf("%s  %q", url, title), "url": url, "title": title}, nil
}

func (h *host) cmdEval(ctx context.Context, t *tab, args []string, st *stepInfo) (M, error) {
	pos, f, err := parse(args, "main", "protocol params params-file file")
	if err != nil {
		return nil, err
	}
	if m := f.get("protocol", ""); m != "" {
		return h.rawCall(ctx, t, m, f)
	}
	expr := strings.Join(pos, " ")
	if p := f.get("file", ""); p != "" {
		b, err := os.ReadFile(p)
		if err != nil {
			return nil, err
		}
		expr = string(b)
	}
	if expr == "" {
		return nil, fmt.Errorf("usage: eval <expression> | --file <path> [--main]")
	}
	v, err := h.eval(ctx, t, expr, f.has("main"))
	if err != nil {
		return nil, err
	}
	text, ok := v.(string)
	if !ok {
		b, _ := json.MarshalIndent(v, "", "  ")
		text = string(b)
	}
	return M{"text": bound(text, 0, "narrow the expression"), "value": v}, nil
}

// These bypass the session lifecycle, so a raw call may not send them.
var blocked = map[string]bool{"Browser.close": true, "Browser.crash": true, "Page.close": true, "Page.crash": true, "Target.attachToBrowserTarget": true,
	"Target.closeTarget": true, "Target.detachFromTarget": true, "Target.disposeBrowserContext": true, "Target.sendMessageToTarget": true}

func (h *host) rawCall(ctx context.Context, t *tab, method string, f flags) (M, error) {
	if !regexp.MustCompile(`^[A-Z][A-Za-z0-9]*\.[a-zA-Z][A-Za-z0-9]*$`).MatchString(method) {
		return nil, fmt.Errorf("invalid protocol method %q, expected Domain.method", method)
	}
	if blocked[method] {
		return nil, errf("denied", "%s is blocked because it bypasses the session lifecycle", method)
	}
	raw := f.get("params", "{}")
	if p := f.get("params-file", ""); p != "" {
		b, err := os.ReadFile(p)
		if err != nil {
			return nil, err
		}
		raw = string(b)
	}
	var params M
	if err := json.Unmarshal([]byte(raw), &params); err != nil {
		return nil, fmt.Errorf("--params is not a JSON object: %v", err)
	}
	var out any
	if err := h.c.raw(ctx, t.session, method, params, &out); err != nil {
		return nil, err
	}
	b, _ := json.MarshalIndent(out, "", "  ")
	text := bound(string(b), 0, "narrow the call")
	if method == "Runtime.enable" || method == "Console.enable" || method == "Log.enable" {
		text = "warning: " + method + " can make this session detectable by the page until it ends\n" + text
	}
	return M{"text": text, "value": out}, nil
}

func (h *host) cmdRead(ctx context.Context, t *tab, args []string, st *stepInfo) (M, error) {
	_, f, err := parse(args, "", "as within chars")
	if err != nil {
		return nil, err
	}
	chars, _ := strconv.Atoi(f.get("chars", "0"))
	within := f.get("within", "")
	as := f.get("as", "outline")
	st.Verb = as
	if as == "outline" {
		text, err := h.outline(ctx, t, within)
		return M{"text": bound(text, chars, "use --within <ref> to narrow or --chars <n> to lift the limit")}, err
	}
	js := map[string]string{
		"text": `function() { return this.innerText }`,
		"links": `function() { const seen = new Set(), out = []; for (const a of this.querySelectorAll('a[href]')) { const t = (a.innerText || '').trim().replace(/\s+/g, ' ');
			if (t.length < 3 || seen.has(a.href) || !a.getClientRects().length) continue; seen.add(a.href); out.push(t.slice(0, 120) + '  ' + a.href) } return out.join('\n') }`,
		"article": `function() { for (const s of ["article","[class*='article-body']","[class*='articleBody']","[class*='story-body']","[class*='StoryBody']","[class*='body-content']","[class*='article__body']","[class*='post-body']","[data-module='ArticleBody']","[data-testid='article-body']","main"]) {
			const e = this.querySelector(s), t = e ? e.innerText.trim() : ''; if (t.length > 300) return t }
			return [...this.querySelectorAll('p')].map(p => p.innerText.trim()).filter(t => t.length > 50).join('\n\n') }`,
	}[as]
	if js == "" {
		return nil, fmt.Errorf("unknown --as %s. Use outline, text, article or links", as)
	}
	if _, err := h.world(ctx, t); err != nil {
		return nil, err
	}
	at, _, err := h.resolve(ctx, t, first(within, "css=body"), nil)
	if err != nil {
		return nil, err
	}
	var text string
	if err := h.callOn(ctx, at, js, nil, &text); err != nil {
		return nil, err
	}
	url, title := h.location(ctx, t)
	if as == "article" {
		text = title + "\n" + url + "\n\n" + text
	}
	return M{"text": bound(text, chars, "use --within <ref> to narrow or --chars <n> to lift the limit")}, nil
}

func (h *host) cmdShot(ctx context.Context, t *tab, args []string, st *stepInfo) (M, error) {
	pos, f, err := parse(args, "full mobile", "selector viewport scale output")
	if err != nil {
		return nil, err
	}
	target := strings.Join(pos, " ")
	if s := f.get("selector", ""); s != "" {
		target = "css=" + s
	}
	if f.has("full") && target != "" {
		return nil, fmt.Errorf("use only one of --full or an element")
	}
	scale, err := f.num("scale", 1, 0.01, 8)
	if err != nil {
		return nil, err
	}
	if vp := f.get("viewport", ""); vp != "" {
		var w, hgt int
		if n, _ := fmt.Sscanf(vp, "%dx%d", &w, &hgt); n != 2 || w < 1 || hgt < 1 {
			return nil, fmt.Errorf("invalid --viewport %q, expected <width>x<height>", vp)
		}
		before, _ := h.eval(ctx, t, "innerWidth+'x'+innerHeight", false)
		if err := h.c.call(ctx, t.session, "Emulation.setDeviceMetricsOverride", M{"width": w, "height": hgt, "deviceScaleFactor": scale, "mobile": f.has("mobile")}, nil); err != nil {
			return nil, err
		}
		if f.has("mobile") {
			h.c.call(ctx, t.session, "Emulation.setTouchEmulationEnabled", M{"enabled": true}, nil)
		}
		// The size must not outlive the command (rule H6). A hidden tab keeps it until Chrome draws, so make it draw.
		defer func() {
			h.c.call(ctx, t.session, "Emulation.setTouchEmulationEnabled", M{"enabled": false}, nil)
			h.c.call(ctx, t.session, "Emulation.clearDeviceMetricsOverride", nil, nil)
			for i := 0; i < 20; i++ {
				if now, _ := h.eval(ctx, t, "innerWidth+'x'+innerHeight", false); now == before {
					return
				}
				h.capture(ctx, t, "jpeg", M{"x": 0, "y": 0, "width": 1, "height": 1, "scale": 1}, false)
				time.Sleep(50 * time.Millisecond)
			}
		}()
	} else if f.has("scale") || f.has("mobile") {
		return nil, fmt.Errorf("--scale and --mobile need --viewport <width>x<height>")
	}
	var clip M
	if target != "" {
		at, _, err := h.resolve(ctx, t, target, nil)
		if err != nil {
			return nil, err
		}
		x, y, w, hgt, ok := h.box(ctx, t, at)
		if !ok {
			return nil, errf("not_actionable", "%s has no visible size", target)
		}
		sc, _ := h.eval(ctx, t, "[scrollX, scrollY]", false)
		if a, ok := sc.([]any); ok && len(a) == 2 {
			x, y = x+a[0].(float64), y+a[1].(float64)
		}
		clip = M{"x": x, "y": y, "width": w, "height": hgt, "scale": 1}
	}
	img, err := h.capture(ctx, t, "png", clip, clip != nil || f.has("full"))
	if err != nil {
		return nil, err
	}
	out := f.get("output", filepath.Join(artifactDir(), "shot-"+time.Now().Format("20060102-150405.000")+".png"))
	if err := os.WriteFile(out, img, 0o600); err != nil {
		return nil, err
	}
	st.Shot = out
	return M{"text": out, "path": out}, nil
}

// names lists the named nodes of a page, for the change summary of a step.
func names(nodes []node) map[string]int {
	m := map[string]int{}
	for _, n := range nodes {
		if n.name != "" && n.role != "page" {
			m[n.String()]++
		}
	}
	return m
}

func diff(a, b map[string]int) []string {
	var out []string
	for k, n := range b {
		if n > a[k] {
			out = append(out, k)
		}
	}
	sort.Strings(out)
	if len(out) > 8 {
		out = append(out[:8], fmt.Sprintf("(%d more)", len(out)-8))
	}
	return out
}
