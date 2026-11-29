package main

import (
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

var resourceTypes = []string{"Document", "Stylesheet", "Image", "Media", "Font", "Script", "TextTrack", "XHR", "Fetch", "Prefetch", "EventSource",
	"Manifest", "SignedExchange", "Ping", "CSPViolationReport", "Preflight", "FedCM", "Other"}

var presets = map[string][]string{"api": {"XHR", "Fetch", "Preflight", "EventSource"}, "page": {"Document", "Script", "Stylesheet", "XHR", "Fetch"}, "all": resourceTypes}

const netFlags = "preset resource-type exclude-resource-type url-pattern exclude-url-pattern method exclude-method status exclude-status mime-type exclude-mime-type min-size max-size capture max-body-bytes idle-ms drain-timeout-ms"

// netOpts is the selection of spec 10.6, shared by recording and by extract.
type netOpts struct {
	Preset                  string   `json:"preset"`
	Types, XTypes           []string `json:"-"`
	ResourceTypes           []string `json:"resourceTypes"`
	URLs, XURLs             []string `json:"-"`
	Methods, XMethods       []string `json:"-"`
	Statuses, XStatuses     [][2]int `json:"-"`
	Mimes, XMimes           []string `json:"-"`
	MinSize, MaxSize        float64  `json:"-"`
	Headers, Bodies, Timing bool     `json:"-"`
	MaxBody                 int      `json:"-"`
	IdleMs, DrainMs         int      `json:"-"`
	Redact                  bool     `json:"redacted"`
	Filters                 flags    `json:"filters"`
}

func list(f flags, n string) (out []string) {
	for _, v := range f[n] {
		for _, p := range strings.Split(v, ",") {
			if p = strings.TrimSpace(p); p != "" {
				out = append(out, p)
			}
		}
	}
	return
}

func parseNetOpts(f flags, defPreset string) (*netOpts, error) {
	o := &netOpts{Preset: strings.ToLower(f.get("preset", defPreset)), URLs: f["url-pattern"], XURLs: f["exclude-url-pattern"],
		Mimes: list(f, "mime-type"), XMimes: list(f, "exclude-mime-type"), Redact: f.has("redact"), Filters: flags{}}
	for _, n := range strings.Fields(netFlags) {
		if f.has(n) {
			o.Filters[n] = f[n]
		}
	}
	types := func(n string) ([]string, error) {
		var out []string
		for _, v := range list(f, n) {
			ok := false
			for _, t := range resourceTypes {
				if strings.EqualFold(t, v) {
					out, ok = append(out, t), true
				}
			}
			if !ok {
				return nil, fmt.Errorf("unsupported resource type %q. Expected one of: %s", v, strings.Join(resourceTypes, ", "))
			}
		}
		return out, nil
	}
	var err error
	if o.Types, err = types("resource-type"); err != nil {
		return nil, err
	}
	if o.XTypes, err = types("exclude-resource-type"); err != nil {
		return nil, err
	}
	if presets[o.Preset] == nil {
		return nil, fmt.Errorf("unknown preset %q. Expected api, page or all", o.Preset)
	}
	// Explicit types replace the preset unless a preset was also asked for.
	if len(o.Types) == 0 || f.has("preset") {
		o.Types = append(append([]string{}, presets[o.Preset]...), o.Types...)
	}
	o.ResourceTypes = o.Types
	for _, m := range list(f, "method") {
		o.Methods = append(o.Methods, strings.ToUpper(m))
	}
	for _, m := range list(f, "exclude-method") {
		o.XMethods = append(o.XMethods, strings.ToUpper(m))
	}
	status := func(n string) (out [][2]int, err error) {
		for _, v := range list(f, n) {
			m := regexp.MustCompile(`^(\d{3})(?:-(\d{3}))?$`).FindStringSubmatch(v)
			if m == nil {
				return nil, fmt.Errorf("invalid status %q. Use a code or a range such as 200-299", v)
			}
			a, _ := strconv.Atoi(m[1])
			b, _ := strconv.Atoi(first(m[2], m[1]))
			out = append(out, [2]int{a, b})
		}
		return
	}
	if o.Statuses, err = status("status"); err != nil {
		return nil, err
	}
	if o.XStatuses, err = status("exclude-status"); err != nil {
		return nil, err
	}
	if o.MinSize, err = f.num("min-size", 0, 0, 1e15); err != nil {
		return nil, err
	}
	if o.MaxSize, err = f.num("max-size", 1e15, o.MinSize, 1e15); err != nil {
		return nil, err
	}
	for _, c := range append(list(f, "capture"), map[bool][]string{false: {"headers", "bodies", "timing"}}[f.has("capture")]...) {
		switch c {
		case "headers":
			o.Headers = true
		case "bodies":
			o.Bodies = true
		case "timing":
			o.Timing = true
		default:
			return nil, fmt.Errorf("unknown --capture component %q. Expected headers, bodies, timing", c)
		}
	}
	n := func(name string, def float64) int {
		v, e := f.num(name, def, 1, 1e12)
		err = first2(err, e)
		return int(v)
	}
	o.MaxBody, o.IdleMs, o.DrainMs = n("max-body-bytes", 1<<20), n("idle-ms", 500), n("drain-timeout-ms", 5000)
	return o, err
}

func first2(a, b error) error {
	if a != nil {
		return a
	}
	return b
}

// globMatch matches the whole value, case-insensitive: * is any run, ? is one character.
func globMatch(pattern, s string) bool {
	re := "(?is)^" + strings.NewReplacer(`\*`, ".*", `\?`, ".").Replace(regexp.QuoteMeta(pattern)) + "$"
	ok, _ := regexp.MatchString(re, s)
	return ok
}

func anyGlob(v string, inc, exc []string) bool {
	for _, p := range exc {
		if globMatch(p, v) {
			return false
		}
	}
	for _, p := range inc {
		if globMatch(p, v) {
			return true
		}
	}
	return len(inc) == 0
}

func in(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

func inRange(r [][2]int, v int) bool {
	for _, x := range r {
		if v >= x[0] && v <= x[1] {
			return true
		}
	}
	return false
}

func (o *netOpts) reqMatch(typ, method, u string) bool {
	return in(o.Types, typ) && !in(o.XTypes, typ) && (len(o.Methods) == 0 || in(o.Methods, method)) && !in(o.XMethods, method) && anyGlob(u, o.URLs, o.XURLs)
}

func (o *netOpts) respMatch(status int, mime string, size float64) bool {
	return !inRange(o.XStatuses, status) && (len(o.Statuses) == 0 || inRange(o.Statuses, status)) && anyGlob(mime, o.Mimes, o.XMimes) && size >= o.MinSize && size <= o.MaxSize
}

type netResp struct {
	Status                          float64
	StatusText, MimeType, Protocol  string
	RemoteIPAddress                 string
	ConnectionID, EncodedDataLength float64
	Headers                         map[string]any
	Timing                          *struct{ RequestTime, DNSStart, DNSEnd, ConnectStart, ConnectEnd, SSLStart, SSLEnd, SendStart, SendEnd, ReceiveHeadersEnd float64 }
}

type netEntry struct {
	id, session, typ, state string
	req                     struct {
		URL, Method string
		Headers     map[string]any
		PostData    *string
	}
	ts, wall, respTs, finTs, encoded float64
	initiator                        any
	resp                             *netResp
	body                             *struct {
		Body          string
		Base64Encoded bool
	}
	bodyErr             string
	failed              M
	cached              bool
	reqExtra, respExtra M
	step, seq           int
	stepOff             int64
}

// netLayer assembles protocol network events into HAR entries tied to steps.
type netLayer struct {
	o        *netOpts
	mu       sync.Mutex
	cur      map[string]*netEntry
	byReq    map[string][]*netEntry
	nReq     map[string]int
	nExtra   [2]map[string]int
	pending  [2]map[string]map[int]M
	done     []M // finished HAR entries
	file     string
	step     int
	stepAt   time.Time
	seq      map[int]int
	activity time.Time
}

func newNetLayer(o *netOpts, file string) *netLayer {
	return &netLayer{o: o, file: file, cur: map[string]*netEntry{}, byReq: map[string][]*netEntry{}, nReq: map[string]int{},
		nExtra: [2]map[string]int{{}, {}}, pending: [2]map[string]map[int]M{{}, {}}, seq: map[int]int{}, stepAt: time.Now(), activity: time.Now()}
}

func (n *netLayer) enableParams() M {
	// Chrome drops a body larger than the per-resource buffer instead of cutting it, so the buffer is larger than the limit.
	per := max(4*n.o.MaxBody, 4<<20)
	return M{"maxResourceBufferSize": per, "maxPostDataSize": n.o.MaxBody, "maxTotalBufferSize": 4 * per}
}

var settleTypes = map[string]bool{"Document": true, "XHR": true, "Fetch": true, "Script": true, "Stylesheet": true}

// quiet reports that no page-shaping request is in flight and nothing has happened for d.
func (n *netLayer) quiet(d time.Duration) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	for _, e := range n.cur {
		if (e.state == "requesting" || e.state == "responding") && settleTypes[e.typ] {
			return false
		}
	}
	return time.Since(n.activity) >= d
}

func (n *netLayer) setStep(step int) {
	n.mu.Lock()
	n.step, n.stepAt = step, time.Now()
	n.mu.Unlock()
}

// event handles one Network event. fetchBody reads a response body from the browser.
func (n *netLayer) event(e cdpEvent, fetchBody func(session, id string, out any) error) {
	var p struct {
		RequestID         string
		Timestamp         float64
		WallTime          float64
		Type              string
		Initiator         any
		RedirectResponse  *netResp
		Response          *netResp
		EncodedDataLength float64
		ErrorText         string
		Canceled          bool
		BlockedReason     string
		Request           json.RawMessage
	}
	if !strings.HasPrefix(e.Method, "Network.") || json.Unmarshal(e.Params, &p) != nil {
		return
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	n.activity = time.Now()
	c := n.cur[p.RequestID]
	live := c != nil && (c.state == "requesting" || c.state == "responding")
	switch e.Method {
	case "Network.requestWillBeSent":
		idx := n.nReq[p.RequestID]
		n.nReq[p.RequestID]++
		if p.RedirectResponse != nil && live {
			// A redirect closes the earlier entry with the redirect response and opens a new one under the same id.
			c.state, c.resp, c.respTs, c.finTs, c.encoded = "redirected", p.RedirectResponse, p.Timestamp, p.Timestamp, p.RedirectResponse.EncodedDataLength
			n.finish(c)
		}
		ne := &netEntry{id: p.RequestID, session: e.Session, typ: first(p.Type, "Other"), state: "requesting", ts: p.Timestamp, wall: p.WallTime, initiator: p.Initiator}
		json.Unmarshal(p.Request, &ne.req)
		if !n.o.reqMatch(ne.typ, strings.ToUpper(ne.req.Method), ne.req.URL) {
			delete(n.cur, p.RequestID)
			n.byReq[p.RequestID] = append(n.byReq[p.RequestID], nil)
			return
		}
		ne.reqExtra, ne.respExtra = n.pending[0][p.RequestID][idx], n.pending[1][p.RequestID][idx]
		n.seq[n.step]++
		ne.step, ne.seq, ne.stepOff = n.step, n.seq[n.step], time.Since(n.stepAt).Milliseconds()
		n.byReq[p.RequestID] = append(n.byReq[p.RequestID], ne)
		n.cur[p.RequestID] = ne
	case "Network.requestWillBeSentExtraInfo", "Network.responseReceivedExtraInfo":
		k := map[string]int{"Network.requestWillBeSentExtraInfo": 0, "Network.responseReceivedExtraInfo": 1}[e.Method]
		var extra M
		json.Unmarshal(e.Params, &extra)
		idx := n.nExtra[k][p.RequestID]
		n.nExtra[k][p.RequestID]++
		if es := n.byReq[p.RequestID]; idx < len(es) {
			if es[idx] != nil && k == 0 {
				es[idx].reqExtra = extra
			} else if es[idx] != nil {
				es[idx].respExtra = extra
			}
			return
		}
		// Extra info can arrive before its request; hold it until the request appears.
		if n.pending[k][p.RequestID] == nil {
			n.pending[k][p.RequestID] = map[int]M{}
		}
		n.pending[k][p.RequestID][idx] = extra
	case "Network.responseReceived":
		if live {
			c.state, c.resp, c.respTs = "responding", p.Response, p.Timestamp
			if p.Type != "" {
				c.typ = p.Type
			}
		}
	case "Network.requestServedFromCache":
		if c != nil {
			c.cached = true
		}
	case "Network.loadingFinished":
		if !live {
			return
		}
		c.state, c.finTs, c.encoded = "completed", p.Timestamp, p.EncodedDataLength
		if n.o.Bodies && c.resp != nil && n.o.respMatch(c.status(), c.resp.MimeType, c.encoded) {
			n.mu.Unlock()
			if err := fetchBody(c.session, c.id, &c.body); err != nil {
				c.bodyErr = err.Error()
			}
			n.mu.Lock()
		}
		n.finish(c)
	case "Network.loadingFailed":
		if live {
			c.state, c.finTs = "failed", p.Timestamp
			c.failed = M{"errorText": p.ErrorText, "canceled": p.Canceled, "blockedReason": p.BlockedReason}
			n.finish(c)
		}
	}
}

func (e *netEntry) status() int {
	if v, ok := e.respExtra["statusCode"].(float64); ok {
		return int(v)
	}
	if e.resp != nil {
		return int(e.resp.Status)
	}
	return 0
}

// finish turns a closed entry into its HAR form, if it passes the response selection.
func (n *netLayer) finish(e *netEntry) {
	mime := ""
	if e.resp != nil {
		mime = e.resp.MimeType
	}
	if (e.resp == nil && e.failed == nil) || !n.o.respMatch(e.status(), mime, e.encoded) {
		return
	}
	h := n.harEntry(e)
	n.done = append(n.done, h)
	if n.file != "" {
		appendLine(n.file, h)
	}
}

func headerList(base map[string]any, extra M, o *netOpts) []M {
	out := []M{}
	if !o.Headers {
		return out
	}
	merged := map[string]any{}
	for k, v := range base {
		merged[k] = v
	}
	if eh, ok := extra["headers"].(map[string]any); ok {
		for k, v := range eh { // the extra-info headers are the ones actually on the wire
			merged[k] = v
		}
	}
	for k, v := range merged {
		val := fmt.Sprint(v)
		if o.Redact {
			val = redactHeader(k, val)
		}
		out = append(out, M{"name": k, "value": val})
	}
	return out
}

func headerValue(base map[string]any, extra M, name string) string {
	for _, src := range []map[string]any{base, func() map[string]any { m, _ := extra["headers"].(map[string]any); return m }()} {
		for k, v := range src {
			if strings.EqualFold(k, name) {
				return fmt.Sprint(v)
			}
		}
	}
	return ""
}

func httpVersion(p string) string {
	switch l := strings.ToLower(p); {
	case l == "h2":
		return "HTTP/2"
	case l == "h3":
		return "HTTP/3"
	case strings.HasPrefix(l, "http/"):
		return strings.ToUpper(p)
	}
	return first(p, "HTTP/1.1")
}

func cutBody(s string, max int) (string, bool) {
	if len(s) <= max {
		return s, false
	}
	return s[:max], true
}

func (n *netLayer) harEntry(e *netEntry) M {
	o := n.o
	resp := e.resp
	if resp == nil {
		resp = &netResp{}
	}
	ru := e.req.URL
	if o.Redact {
		ru = redactURL(ru)
	}
	query := []M{}
	if u, err := url.Parse(e.req.URL); err == nil {
		for k, vs := range u.Query() {
			for _, v := range vs {
				if o.Redact && sensitive(k) {
					v = "<redacted>"
				}
				query = append(query, M{"name": k, "value": v})
			}
		}
	}
	cookies := []M{}
	if ac, ok := e.reqExtra["associatedCookies"].([]any); ok && o.Headers {
		for _, a := range ac {
			am, _ := a.(map[string]any)
			c, _ := am["cookie"].(map[string]any)
			if br, _ := am["blockedReasons"].([]any); len(br) > 0 || c == nil {
				continue
			}
			if o.Redact {
				c["value"] = "<redacted>"
			}
			hc := M{"name": c["name"], "value": c["value"], "path": c["path"], "domain": c["domain"], "httpOnly": c["httpOnly"], "secure": c["secure"]}
			if exp, _ := c["expires"].(float64); exp > 0 {
				hc["expires"] = time.Unix(int64(exp), 0).UTC().Format(time.RFC3339)
			}
			if c["sameSite"] != nil {
				hc["sameSite"] = c["sameSite"]
			}
			cookies = append(cookies, hc)
		}
	}
	req := M{"method": e.req.Method, "url": ru, "httpVersion": httpVersion(resp.Protocol), "headers": headerList(e.req.Headers, e.reqExtra, o),
		"queryString": query, "cookies": cookies, "headersSize": -1, "bodySize": 0}
	if e.req.PostData != nil {
		req["bodySize"] = len(*e.req.PostData)
		if o.Bodies {
			mime := first(strings.TrimSpace(strings.Split(headerValue(e.req.Headers, e.reqExtra, "content-type"), ";")[0]), "application/octet-stream")
			text := *e.req.PostData
			if o.Redact {
				text = redactBody(text, mime)
			}
			text, cut := cutBody(text, o.MaxBody)
			pd := M{"mimeType": mime, "text": text}
			if cut {
				pd["_truncated"] = true
			}
			req["postData"] = pd
		}
	}
	content := M{"size": e.encoded, "mimeType": first(resp.MimeType, "application/octet-stream")}
	if e.body != nil {
		content["size"] = len(e.body.Body)
		text := e.body.Body
		if e.body.Base64Encoded {
			content["encoding"] = "base64"
		} else if o.Redact {
			text = redactBody(text, resp.MimeType)
		}
		text, cut := cutBody(text, o.MaxBody)
		content["text"] = text
		if cut {
			content["_truncated"] = true
		}
	}
	statusText := resp.StatusText
	if statusText == "" && e.failed != nil {
		statusText, _ = e.failed["errorText"].(string)
	}
	loc := headerValue(resp.Headers, e.respExtra, "location")
	if o.Redact {
		loc = redactURL(loc)
	}
	// Timings in ms, -1 when unknown.
	t := M{"blocked": -1, "dns": -1, "connect": -1, "ssl": -1, "send": -1, "wait": -1, "receive": -1}
	total := 0.0
	if o.Timing {
		span := func(a, b float64) float64 {
			if a < 0 || b < a {
				return -1
			}
			return b - a
		}
		headersAt := e.respTs
		if tm := resp.Timing; tm != nil && tm.ReceiveHeadersEnd >= 0 && tm.RequestTime > 0 {
			t["dns"], t["connect"], t["ssl"], t["send"] = span(tm.DNSStart, tm.DNSEnd), span(tm.ConnectStart, tm.ConnectEnd), span(tm.SSLStart, tm.SSLEnd), span(tm.SendStart, tm.SendEnd)
			t["wait"] = span(tm.SendEnd, tm.ReceiveHeadersEnd)
			headersAt = tm.RequestTime + tm.ReceiveHeadersEnd/1000
		} else if e.respTs > 0 {
			t["wait"] = (e.respTs - e.ts) * 1000
		}
		if e.finTs > 0 && headersAt > 0 {
			t["receive"] = max(0, (e.finTs-headersAt)*1000)
		}
		for _, v := range t {
			if f, ok := v.(float64); ok && f > 0 {
				total += f
			}
		}
	}
	wall := time.Now()
	if e.wall > 0 {
		wall = time.UnixMilli(int64(e.wall * 1000))
	}
	h := M{"pageref": "page_0", "startedDateTime": wall.UTC().Format("2006-01-02T15:04:05.000Z"), "time": total, "request": req,
		"response": M{"status": e.status(), "statusText": statusText, "httpVersion": httpVersion(resp.Protocol), "headers": headerList(resp.Headers, e.respExtra, o),
			"cookies": []M{}, "content": content, "redirectURL": loc, "headersSize": -1, "bodySize": e.encoded},
		"cache": M{}, "timings": t, "serverIPAddress": resp.RemoteIPAddress, "connection": "",
		"_resourceType": e.typ, "_requestId": e.id, "_initiator": e.initiator, "_step": e.step, "_seq": e.seq, "_stepOffsetMs": e.stepOff}
	if resp.ConnectionID != 0 {
		h["connection"] = strconv.Itoa(int(resp.ConnectionID))
	}
	if e.cached {
		h["cache"] = M{"_servedFromCache": true}
	}
	if e.failed != nil {
		h["_failure"] = e.failed
	}
	if e.bodyErr != "" {
		h["_responseBodyError"] = e.bodyErr
	}
	if o.Redact {
		h["_initiator"] = redactValue(e.initiator, "")
		h["_redacted"] = true
	}
	return h
}

func harLog(entries []M, o *netOpts, title, pageURL string) M {
	started := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	if len(entries) > 0 {
		started, _ = entries[0]["startedDateTime"].(string)
	}
	if o.Redact {
		pageURL = redactURL(pageURL)
	}
	if entries == nil {
		entries = []M{}
	}
	return M{"log": M{"version": "1.2", "creator": M{"name": "browser2", "version": version},
		"pages":   []M{{"startedDateTime": started, "id": "page_0", "title": title, "pageTimings": M{}, "_url": pageURL}},
		"entries": entries, "_capture": o}}
}

// --- redaction (spec 10.7) ---

var sensitiveRe = regexp.MustCompile(`(^|[-_])(authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|secret|password|passwd|session|csrf|xsrf)($|[-_])`)
var camelRe = regexp.MustCompile(`([a-z0-9])([A-Z])`)
var urlHeaderRe = regexp.MustCompile(`(?i)^(content-location|location|origin|referer|referrer)$`)

func sensitive(name string) bool {
	return sensitiveRe.MatchString(strings.ToLower(camelRe.ReplaceAllString(name, "$1-$2")))
}

func redactURL(s string) string {
	u, err := url.Parse(s)
	if err != nil || u.RawQuery == "" {
		return s
	}
	q := u.Query()
	changed := false
	for k := range q {
		if sensitive(k) {
			q.Set(k, "<redacted>")
			changed = true
		}
	}
	if !changed {
		return s
	}
	u.RawQuery = q.Encode()
	return u.String()
}

func redactHeader(name, value string) string {
	switch {
	case sensitive(name):
		return "<redacted>"
	case urlHeaderRe.MatchString(name):
		return redactURL(value)
	}
	return value
}

func redactBody(text, mime string) string {
	trim := strings.TrimSpace(text)
	if strings.Contains(strings.ToLower(mime), "json") || strings.HasPrefix(trim, "{") || strings.HasPrefix(trim, "[") {
		var v any
		if json.Unmarshal([]byte(text), &v) != nil {
			return "<redacted: malformed JSON>"
		}
		return compact(redactValue(v, ""))
	}
	if strings.Contains(strings.ToLower(mime), "x-www-form-urlencoded") || regexp.MustCompile(`^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$`).MatchString(text) {
		if q, err := url.ParseQuery(text); err == nil {
			changed := false
			for k := range q {
				if sensitive(k) {
					q.Set(k, "<redacted>")
					changed = true
				}
			}
			if changed {
				return q.Encode()
			}
		}
	}
	return text
}

func redactValue(v any, parent string) any {
	switch x := v.(type) {
	case []any:
		out := make([]any, len(x))
		for i, c := range x {
			out[i] = redactValue(c, parent)
		}
		return out
	case []M:
		out := make([]any, len(x))
		for i, c := range x {
			out[i] = redactValue(map[string]any(c), parent)
		}
		return out
	case map[string]any:
		out := map[string]any{}
		name, _ := x["name"].(string)
		for k, c := range x {
			s, isStr := c.(string)
			lk := strings.ToLower(k)
			_, isObj := c.(map[string]any)
			_, isArr := c.([]any)
			switch {
			case strings.HasSuffix(lk, "headerstext") && isStr:
				out[k] = "<redacted>"
			case (lk == "url" || lk == "documenturl" || lk == "redirecturl") && isStr:
				out[k] = redactURL(s)
			case strings.Contains(lk, "cookie") && (isObj || isArr):
				out[k] = redactValue(c, "cookies")
			case sensitive(k):
				out[k] = "<redacted>"
			case urlHeaderRe.MatchString(k) && isStr:
				out[k] = redactURL(s)
			case k == "value" && sensitive(name):
				out[k] = "<redacted>"
			case k == "value" && urlHeaderRe.MatchString(name) && isStr:
				out[k] = redactURL(s)
			case k == "value" && strings.Contains(strings.ToLower(parent), "cookie"):
				out[k] = "<redacted>"
			case k == "payloadData" && strings.Contains(strings.ToLower(parent), "websocket"):
				out[k] = "<redacted>"
			default:
				out[k] = redactValue(c, k)
			}
		}
		return out
	}
	return v
}
