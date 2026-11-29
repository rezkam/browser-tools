package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

var usage = map[string]string{
	"": `browser2: a real Chrome for agents. One session host per browser; it ends itself when idle.

  start    start a session (headless unless --windowed)
  stop     stop a session, or --all
  ps       list sessions; --events shows the timeline
  nav      go to a URL, back, forward, reload, tabs
  read     the page as an outline with refs, or as text, article, links
  act      click, type, press, scroll, select, hover, upload, wait; --steps for several at once
  shot     screenshot of the page, the full page or one element
  record   record steps, frames and requests together; then summary, show, find, sheet
  eval     evaluate JavaScript, or send one raw protocol call
  config   Chrome profiles and task defaults
  mcp      serve these commands as MCP tools on stdio

Every command takes --session <name> (default $BROWSER2_SESSION, or the only running session), --json and --help.
Errors start with a code: not_running timeout stale_ref ambiguous_target not_actionable denied challenge at_capacity version_mismatch.
On "challenge", stop and ask the person; do not retry.`,
	"start": `browser2 start [options]
  --profile <name>     run on a copy of a Chrome profile (folder, display name or alias). Default: a fresh profile
  --task <name>        use the profile configured for a task
  --windowed           open a window. Default is headless
  --sync               copy the profile again instead of reusing the cached copy
  --include-google     keep the Google session in the copy (off by default: it can sign the source Chrome out)
  --extension <dir>    load a trusted unpacked extension; repeatable
  --name <name>        session name. Default: random
  --purpose <text>     shown by ps
  --idle <duration>    idle limit. Default 30m headless, 4h windowed
  --lifetime <duration> maximum lifetime. Default 12h
  --keep               no idle limit (the lifetime still applies)
  --keep-last <n>      remember the last n steps in memory for: record save-last
  --keep-last-network  also remember their requests (keeps network tracking on)
  --json               print session and browserUrl, for a script that drives Chrome itself (give it --idle: the host cannot see its activity)`,
	"stop": `browser2 stop [--session <name>] [--all] [--clean]
  --clean also removes the cached profile copy.`,
	"ps": `browser2 ps [--events]
  Sessions with mode, profile, age, idle time, time to expiry, memory and disk. --events prints the last lifecycle events.`,
	"nav": `browser2 nav <url> [--new]     go to a URL; --new opens it in a new background tab
browser2 nav back | forward | reload
browser2 nav tabs               list tabs
browser2 nav tab <n>            switch to a tab`,
	"read": `browser2 read [--as outline|text|article|links] [--within <ref or locator>] [--chars <n>]
  outline (default) is the accessibility tree; actionable elements carry a ref such as [e12].
  Output is cut at 60 lines or 4000 characters unless --chars is given.`,
	"act": `browser2 act click <target>
browser2 act type <target> <text> [--clear] [--submit]
browser2 act press <key>            Enter, Tab, Escape, ArrowDown, Control+A, or a character
browser2 act scroll down|up [px] | top | bottom | <target>
browser2 act select <target> <option>
browser2 act hover <target>
browser2 act upload <target> <file>...
browser2 act wait <ms> | <target> | url=<glob>   [--timeout <ms>]
browser2 act --steps '<json array or file>'   e.g. [{"do":"type","target":"label=Email","text":"a@b.c"},{"do":"click","target":"button \"Sign in\""}]

A target is a ref from read (e12), or a locator: role "name" as printed by read, text=<text>, label=<text>, css=<selector>.
Input goes through the browser's own input pipeline and is paced like a person. --fast removes the pacing. --dry-run checks without acting.
The result lists what changed on the page.`,
	"shot": `browser2 shot [<target>] [--full] [--selector <css>] [--viewport <w>x<h> [--scale <n>] [--mobile]] [--output <file.png>]
  Prints the path of the image.`,
	"eval": `browser2 eval <expression> [--main]      runs in an isolated world; --main runs in the page's own world
browser2 eval --file <path>
browser2 eval --protocol <Domain.method> [--params <json> | --params-file <path>]   one raw protocol call on the current tab`,
	"config": `browser2 config profiles | active-profiles
browser2 config task-profile list | get <task> | set <task> --profile <name>
Config file: ~/.agents/browser2/config.json (aliases, taskProfiles, defaultProfile, directories, browser, limits).
Environment: AGENT_CONFIG_DIR BROWSER2_CONFIG_DIR BROWSER2_CACHE_DIR BROWSER2_ARTIFACT_DIR BROWSER2_CHROME_SOURCE_DIR BROWSER2_CHROME_BIN BROWSER2_SESSION BROWSER2_MAX_SESSIONS`,
	"mcp": `browser2 mcp
  Serves session, nav, read, act, shot, eval and record as MCP tools on stdio (protocol 2026-07-28). Sessions it starts are stopped when the connection ends.`,
	"record": `browser2 record start --output <dir> [--frames step|off] [--network full|meta|off] [--video <fps>] [--console] [--events <Domain>]... [--redact] [--max-duration <s>] [--overwrite]
browser2 record stop | status
browser2 record save-last --output <dir>        write the steps kept by start --keep-last

Reading a recording (uses the last recording unless a directory is given):
browser2 record summary [--step <range>]        one line per step; start here
browser2 record show <step>                      what one step did: changes, frames, requests
browser2 record show <step>.<n> [--chars <n>] [--headers] [--values]   one request
browser2 record find [--failed] [--status <code|range>] [--url <glob>] [--method <m>] [--body-contains <text>] [--step <range>]
browser2 record sheet <range> [--changed]        one labelled image of the step frames
browser2 record review [<file.gif>]              contact sheet and report for the video
browser2 record extract [<dir or file.har>] [--step <range>] [--preset api|page|all] [--redact] [--output <file.json>]
browser2 record export --har <file.har> | --gif <file.gif> [--redact]

Ids: 16 is a step, 16a and 16b its frames before and after, 16.2 its second request.
Network selection for start and extract: --preset --resource-type --url-pattern --method --status --mime-type (each with --exclude-), --min-size --max-size --capture headers,bodies,timing --max-body-bytes.
Video options: --colors --scale --pre-roll-ms --post-roll-ms. Raw events: --event --exclude-event --skip-enable --setup --post-wait-ms --max-events.`,
}

// remote forwards a page command to the session host.
func remote(cmd string, args []string) (M, error) {
	f := flags{}
	args = append([]string{}, args...)
	for i, a := range args {
		if a == "--session" && i+1 < len(args) {
			f["session"] = []string{args[i+1]}
		}
		// The host has its own working directory, so paths are made absolute here.
		isPath := (a == "--output" || a == "--file" || a == "--params-file") && i+1 < len(args)
		if _, err := os.Stat(a); cmd == "act" && err == nil && i > 0 && (args[i-1] == "--steps" || (len(args) > 0 && args[0] == "upload" && i >= 2)) {
			args[i], _ = filepath.Abs(a)
		}
		if isPath {
			args[i+1], _ = filepath.Abs(expand(args[i+1]))
		}
	}
	name, err := pickSession(f)
	if err != nil {
		return nil, err
	}
	wait := 45 * time.Second
	if cmd == "act" || cmd == "record" {
		wait = 180 * time.Second
	}
	return request(name, cmd, args, wait)
}

// run executes one command line. The CLI and the MCP adapter both go through it.
func run(args []string) (M, error) {
	if len(args) == 0 {
		return M{"text": usage[""]}, nil
	}
	cmd, rest := args[0], args[1:]
	for _, a := range rest {
		if a == "--help" || a == "-h" {
			cmd, rest = "help", []string{cmd}
		}
	}
	if cmd != "help" && cmd != "--help" && cmd != "-h" && cmd != "version" {
		sweep(false)
	}
	switch cmd {
	case "help", "--help", "-h":
		topic := strings.Join(rest, "")
		if usage[topic] == "" {
			topic = ""
		}
		return M{"text": usage[topic]}, nil
	case "version":
		return M{"text": version}, nil
	case "start":
		return cmdStart(rest)
	case "stop":
		return cmdStop(rest)
	case "ps":
		_, f, err := parse(rest, "events", "")
		if err != nil {
			return nil, err
		}
		return M{"text": psText(f.has("events"))}, nil
	case "config":
		return cmdConfig(rest)
	case "record":
		if len(rest) == 0 {
			return nil, fmt.Errorf("%s", usage["record"])
		}
		if !in([]string{"start", "stop", "status", "save-last"}, rest[0]) {
			return cmdRecordView(rest)
		}
		return remote(cmd, rest)
	case "nav", "read", "act", "shot", "eval":
		return remote(cmd, rest)
	}
	return nil, fmt.Errorf("unknown command %q\n%s", cmd, usage[""])
}

func main() {
	args := os.Args[1:]
	if len(args) == 2 && args[0] == "host" {
		runHost(args[1])
		return
	}
	if len(args) >= 1 && args[0] == "mcp" && !in(args, "--help") {
		runMCP()
		return
	}
	res, err := run(args)
	asJSON := in(args, "--json")
	if err != nil {
		if asJSON {
			b, _ := json.Marshal(M{"ok": false, "code": errCode(err), "message": err.Error()})
			fmt.Println(string(b))
		}
		fatal(errCode(err), err.Error())
	}
	if asJSON {
		b, _ := json.MarshalIndent(res, "", " ")
		fmt.Println(string(b))
	} else if t, _ := res["text"].(string); t != "" {
		fmt.Println(t)
	}
}
