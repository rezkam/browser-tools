package main

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type M = map[string]any

// allowed is every protocol method the host sends on its own (spec H8), with the reason.
// Runtime.enable, Console.enable and Log.enable must never appear here (H1).
var allowed = map[string]string{
	"Target.setAutoAttach":                 "set up every tab, frame and worker before its scripts run",
	"Target.createTarget":                  "open a tab",
	"Target.closeTarget":                   "close a probe tab",
	"Target.getTargets":                    "list tabs and extension workers",
	"Target.activateTarget":                "bring a tab to front when asked",
	"Runtime.runIfWaitingForDebugger":      "resume a target after setup",
	"Runtime.evaluate":                     "eval and read",
	"Runtime.callFunctionOn":               "act on a resolved element",
	"Runtime.releaseObjectGroup":           "drop element handles",
	"Emulation.setUserAgentOverride":       "headless: normal user agent with full client hints",
	"Emulation.setDeviceMetricsOverride":   "shot --viewport, undone after the command (H6)",
	"Emulation.clearDeviceMetricsOverride": "undo shot --viewport",
	"Emulation.setTouchEmulationEnabled":   "shot --mobile, undone after the command",
	"Page.enable":                          "dialogs and navigation events; without it a dialog hangs the page",
	"Page.navigate":                        "nav",
	"Page.reload":                          "nav reload",
	"Page.getNavigationHistory":            "nav back and forward",
	"Page.navigateToHistoryEntry":          "nav back and forward",
	"Page.getFrameTree":                    "main frame id and frame urls",
	"Page.createIsolatedWorld":             "evaluate outside the page's own world (H2)",
	"Page.handleJavaScriptDialog":          "dismiss dialogs so commands never block",
	"Page.getLayoutMetrics":                "viewport size for input and screenshots",
	"Page.captureScreenshot":               "shot and recording frames",
	"Accessibility.getFullAXTree":          "read outline and locators",
	"DOM.getDocument":                      "css locators",
	"DOM.querySelectorAll":                 "css locators",
	"DOM.describeNode":                     "css locators and frames",
	"DOM.resolveNode":                      "element handle for checks",
	"DOM.getContentQuads":                  "element position",
	"DOM.getFrameOwner":                    "position of an out-of-process frame",
	"Network.setUserAgentOverride":         "headless workers: the same user agent as their page",
	"DOM.getNodeForLocation":               "hit test before clicking",
	"DOM.scrollIntoViewIfNeeded":           "fallback when wheel scrolling cannot reach an element",
	"DOM.setFileInputFiles":                "upload",
	"DOM.focus":                            "select",
	"Input.dispatchMouseEvent":             "pointer input",
	"Input.dispatchKeyEvent":               "keyboard input",
	"Input.insertText":                     "text outside the US keyboard",
	"Network.enable":                       "only while a recording with the network layer runs (H7)",
	"Network.disable":                      "end of the network layer",
	"Network.getResponseBody":              "recording bodies",
	"Extensions.loadUnpacked":              "start --extension",
	"Browser.getVersion":                   "version for the user agent",
	"Browser.close":                        "shutdown",
}

type cdpReply struct {
	Result json.RawMessage
	Error  *struct {
		Code    int
		Message string
	}
}

type cdpEvent struct {
	Session, Method string
	Params          json.RawMessage
}

type cdp struct {
	ws     *websocket.Conn
	wmu    sync.Mutex
	mu     sync.Mutex
	id     int
	wait   map[int]chan cdpReply
	q      []cdpEvent
	qc     *sync.Cond
	closed chan struct{}
}

func dialCDP(url string, onEvent func(cdpEvent)) (*cdp, error) {
	ws, _, err := websocket.DefaultDialer.Dial(url, nil)
	if err != nil {
		return nil, err
	}
	c := &cdp{ws: ws, wait: map[int]chan cdpReply{}, closed: make(chan struct{})}
	c.qc = sync.NewCond(&c.mu)
	go c.read()
	// Events run on their own goroutine so a handler can call back into the protocol.
	go func() {
		for {
			c.mu.Lock()
			for len(c.q) == 0 {
				select {
				case <-c.closed:
					c.mu.Unlock()
					return
				default:
				}
				c.qc.Wait()
			}
			e := c.q[0]
			c.q = c.q[1:]
			c.mu.Unlock()
			onEvent(e)
		}
	}()
	return c, nil
}

func (c *cdp) read() {
	for {
		_, data, err := c.ws.ReadMessage()
		if err != nil {
			close(c.closed)
			c.mu.Lock()
			for _, ch := range c.wait {
				ch <- cdpReply{Error: &struct {
					Code    int
					Message string
				}{0, "browser connection closed"}}
			}
			c.wait = map[int]chan cdpReply{}
			c.qc.Broadcast()
			c.mu.Unlock()
			return
		}
		var m struct {
			ID        int
			SessionID string
			Method    string
			Params    json.RawMessage
			cdpReply
		}
		if json.Unmarshal(data, &m) != nil {
			continue
		}
		c.mu.Lock()
		if m.ID != 0 {
			if ch := c.wait[m.ID]; ch != nil {
				delete(c.wait, m.ID)
				ch <- m.cdpReply
			}
		} else {
			c.q = append(c.q, cdpEvent{m.SessionID, m.Method, m.Params})
			c.qc.Signal()
		}
		c.mu.Unlock()
	}
}

// raw sends any method; call is the checked form the host uses for itself.
func (c *cdp) raw(ctx context.Context, session, method string, params any, out any) error {
	c.mu.Lock()
	c.id++
	id := c.id
	ch := make(chan cdpReply, 1)
	c.wait[id] = ch
	c.mu.Unlock()
	msg := M{"id": id, "method": method}
	if params != nil {
		msg["params"] = params
	}
	if session != "" {
		msg["sessionId"] = session
	}
	c.wmu.Lock()
	err := c.ws.WriteJSON(msg)
	c.wmu.Unlock()
	if err != nil {
		return err
	}
	if _, ok := ctx.Deadline(); !ok {
		var cancel func()
		ctx, cancel = context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
	}
	select {
	case r := <-ch:
		if r.Error != nil {
			return fmt.Errorf("%s: %s", method, r.Error.Message)
		}
		if out != nil {
			return json.Unmarshal(r.Result, out)
		}
		return nil
	case <-ctx.Done():
		c.mu.Lock()
		delete(c.wait, id)
		c.mu.Unlock()
		return fmt.Errorf("%s: %w", method, ctx.Err())
	}
}

func (c *cdp) call(ctx context.Context, session, method string, params any, out any) error {
	if allowed[method] == "" {
		return fmt.Errorf("protocol method %s is not on the allow-list", method)
	}
	return c.raw(ctx, session, method, params, out)
}

// post sends an allowed method without waiting for its reply. A target that is paused before its first
// script answers some commands only after it is resumed, so its setup must not wait.
func (c *cdp) post(session, method string, params any) {
	if allowed[method] == "" {
		return
	}
	c.mu.Lock()
	c.id++
	msg := M{"id": c.id, "method": method, "sessionId": session}
	c.mu.Unlock()
	if params != nil {
		msg["params"] = params
	}
	c.wmu.Lock()
	c.ws.WriteJSON(msg)
	c.wmu.Unlock()
}
