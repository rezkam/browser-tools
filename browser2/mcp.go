package main

import (
	"context"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type toolIn struct {
	Args    []string `json:"args" jsonschema:"the command's arguments, exactly as on the command line"`
	Session string   `json:"session,omitempty" jsonschema:"session name; omit when only one session is running"`
	Inline  bool     `json:"inline,omitempty" jsonschema:"return the image itself instead of its path (shot, record sheet)"`
}

// runMCP serves the CLI's commands as tools. It holds no browser state: each call is one request to a session host.
func runMCP() {
	// Only the 2026-07-28 protocol. Widen this list to serve older clients.
	s := mcp.NewServer(&mcp.Implementation{Name: "browser2", Version: version}, &mcp.ServerOptions{SupportedProtocolVersions: []string{"2026-07-28"}})
	started := map[string]bool{}
	for _, name := range []string{"session", "nav", "read", "act", "shot", "eval", "record"} {
		desc := usage[name]
		if name == "session" {
			desc = "Manage browser sessions. args[0] is start, stop or list.\n" + usage["start"] + "\n" + usage["stop"]
		}
		mcp.AddTool(s, &mcp.Tool{Name: name, Description: strings.ReplaceAll(desc, "browser2 "+name+" ", "")}, func(ctx context.Context, _ *mcp.CallToolRequest, in toolIn) (*mcp.CallToolResult, any, error) {
			args := append([]string{name}, in.Args...)
			if name == "session" && len(in.Args) > 0 {
				args = append([]string{map[string]string{"list": "ps"}[in.Args[0]] + map[bool]string{true: in.Args[0]}[in.Args[0] != "list"]}, in.Args[1:]...)
			}
			if in.Session != "" {
				args = append(args, "--session", in.Session)
			}
			res, err := run(args)
			if err != nil {
				return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: errCode(err) + ": " + err.Error()}}}, nil, nil
			}
			if n, ok := res["session"].(string); ok && args[0] == "start" {
				started[n] = true
			}
			text, _ := res["text"].(string)
			if in.Inline {
				for _, w := range strings.Fields(text) {
					if strings.HasSuffix(w, ".png") {
						if img, err := os.ReadFile(w); err == nil {
							return &mcp.CallToolResult{Content: []mcp.Content{&mcp.ImageContent{Data: img, MIMEType: "image/png"}, &mcp.TextContent{Text: text}}}, nil, nil
						}
					}
				}
			}
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: text}}}, nil, nil
		})
	}
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()
	err := s.Run(ctx, &mcp.StdioTransport{})
	// The connection is the owner: what it started ends with it.
	for n := range started {
		run([]string{"stop", "--session", n})
	}
	if err != nil && ctx.Err() == nil {
		fatal("", err.Error())
	}
}
