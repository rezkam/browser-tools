package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const version = "3.0.0"

// cmdErr is an error with one of the stable codes of spec 9.3.
type cmdErr struct{ Code, Msg string }

func (e *cmdErr) Error() string { return e.Msg }

func errf(code, format string, a ...any) error { return &cmdErr{code, fmt.Sprintf(format, a...)} }

func errCode(err error) string {
	if e, ok := err.(*cmdErr); ok {
		return e.Code
	}
	return "error"
}

func must(err error) {
	if err != nil {
		fatal("", err.Error())
	}
}

func fatal(code, msg string) {
	if code == "" {
		code = "error"
	}
	fmt.Fprintf(os.Stderr, "%s: %s\n", code, msg)
	os.Exit(1)
}

type flags map[string][]string

func (f flags) has(n string) bool { return len(f[n]) > 0 }
func (f flags) get(n, def string) string {
	if v := f[n]; len(v) > 0 {
		return v[len(v)-1]
	}
	return def
}

// num reads a bounded number; out of range is an error, never clamped.
func (f flags) num(n string, def, lo, hi float64) (float64, error) {
	if !f.has(n) {
		return def, nil
	}
	v, err := strconv.ParseFloat(f.get(n, ""), 64)
	if err != nil || v < lo || v > hi {
		return 0, fmt.Errorf("invalid --%s: expected a number from %v to %v, got %q", n, lo, hi, f.get(n, ""))
	}
	return v, nil
}

// parse splits args into positionals and flags; bools take no value, vals take one.
func parse(args []string, bools, vals string) ([]string, flags, error) {
	isBool, isVal := map[string]bool{}, map[string]bool{}
	for _, b := range strings.Fields(bools + " json") {
		isBool[b] = true
	}
	for _, v := range strings.Fields(vals + " session") {
		isVal[v] = true
	}
	var pos []string
	f := flags{}
	for i := 0; i < len(args); i++ {
		a := args[i]
		if !strings.HasPrefix(a, "--") || a == "--" {
			pos = append(pos, a)
			continue
		}
		n := a[2:]
		switch {
		case isBool[n]:
			f[n] = append(f[n], "true")
		case isVal[n]:
			if i+1 >= len(args) {
				return nil, nil, fmt.Errorf("missing value after %s", a)
			}
			i++
			f[n] = append(f[n], args[i])
		default:
			return nil, nil, fmt.Errorf("unknown option %s", a)
		}
	}
	return pos, f, nil
}

// procStart is half of a process identity: with it a recycled PID never matches.
func procStart(pid int) string {
	cmd := exec.Command("ps", "-o", "lstart=", "-p", strconv.Itoa(pid))
	cmd.Env = append(os.Environ(), "LC_ALL=C", "TZ=UTC")
	out, _ := cmd.Output()
	return strings.TrimSpace(string(out))
}

func alive(pid int, start string) bool {
	return pid > 0 && start != "" && procStart(pid) == start
}

// killProc kills a process we started, and its group when it leads one. It reports whether it is gone.
func killProc(pid int, start string) bool {
	if !alive(pid, start) {
		return true
	}
	if pgid, err := syscall.Getpgid(pid); err == nil && pgid == pid {
		syscall.Kill(-pid, syscall.SIGKILL)
	}
	syscall.Kill(pid, syscall.SIGKILL)
	for i := 0; i < 40; i++ {
		// A killed child stays a zombie until reaped; ps shows it with state Z.
		st, _ := exec.Command("ps", "-o", "stat=", "-p", strconv.Itoa(pid)).Output()
		if !alive(pid, start) || strings.HasPrefix(strings.TrimSpace(string(st)), "Z") {
			return true
		}
		time.Sleep(50 * time.Millisecond)
	}
	return false
}

func writeJSON(path string, v any) error {
	b, _ := json.MarshalIndent(v, "", " ")
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func readJSON(path string, v any) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, v)
}

func appendLine(path string, v any) {
	b, _ := json.Marshal(v)
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	f.Write(append(b, '\n'))
	f.Close()
}

// logEvent appends to the cache-wide timeline, rotated at 5 MB.
func logEvent(kind, session string, extra M) {
	p := filepath.Join(cacheDir(), "events.jsonl")
	if st, err := os.Stat(p); err == nil && st.Size() > 5<<20 {
		os.Rename(p, p+".1")
	}
	e := M{"at": time.Now().UTC().Format(time.RFC3339), "event": kind, "session": session}
	for k, v := range extra {
		e[k] = v
	}
	appendLine(p, e)
}

// bound applies output rule O1; hint names the flag that lifts or narrows the limit.
func bound(s string, chars int, hint string) string {
	lines := 60
	if chars <= 0 {
		chars = 4000
	} else {
		lines = 1 << 30
	}
	parts := strings.Split(strings.TrimRight(s, "\n"), "\n")
	cut := len(parts) > lines
	if cut {
		parts = parts[:lines]
	}
	out := strings.Join(parts, "\n")
	if len(out) > chars {
		out, cut = out[:chars], true
	}
	if cut {
		out += fmt.Sprintf("\n... cut, %d more characters; %s", len(s)-len(out), hint)
	}
	return out
}

// compact is JSON on one line, without escaping < and > as HTML.
func compact(v any) string {
	var b strings.Builder
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	e.Encode(v)
	return strings.TrimSpace(b.String())
}

func dur(d time.Duration) string {
	switch {
	case d < 0:
		return "-"
	case d < time.Minute:
		return fmt.Sprintf("%ds", int(d.Seconds()))
	case d < time.Hour:
		return fmt.Sprintf("%dm", int(d.Minutes()))
	}
	return fmt.Sprintf("%dh%02dm", int(d.Hours()), int(d.Minutes())%60)
}

func dirSize(root string) (n int64) {
	filepath.Walk(root, func(_ string, st os.FileInfo, err error) error {
		if err == nil && !st.IsDir() {
			n += st.Size()
		}
		return nil
	})
	return
}

func size(n int64) string {
	switch {
	case n < 1000:
		return fmt.Sprintf("%d B", n)
	case n < 1000_000:
		return fmt.Sprintf("%.1f kB", float64(n)/1e3)
	}
	return fmt.Sprintf("%.1f MB", float64(n)/1e6)
}
