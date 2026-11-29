package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

type config struct {
	Directories struct {
		ChromeSourceDir string `json:"chromeSourceDir,omitempty"`
		CacheDir        string `json:"cacheDir,omitempty"`
		ArtifactDir     string `json:"artifactDir,omitempty"`
	} `json:"directories"`
	Browser struct {
		ChromeBin   string `json:"chromeBin,omitempty"`
		MaxSessions int    `json:"maxSessions,omitempty"`
	} `json:"browser"`
	Limits struct {
		IdleHeadless      string `json:"idleHeadless,omitempty"`
		IdleWindowed      string `json:"idleWindowed,omitempty"`
		Lifetime          string `json:"lifetime,omitempty"`
		CloneRetention    string `json:"cloneRetention,omitempty"`
		ArtifactRetention string `json:"artifactRetention,omitempty"`
		ArtifactBudget    int64  `json:"artifactBudget,omitempty"`
	} `json:"limits"`
	Aliases        map[string]string `json:"aliases,omitempty"`
	TaskProfiles   map[string]string `json:"taskProfiles,omitempty"`
	DefaultProfile string            `json:"defaultProfile,omitempty"`
}

func home() string { h, _ := os.UserHomeDir(); return h }

func expand(p string) string {
	if strings.HasPrefix(p, "~/") {
		return filepath.Join(home(), p[2:])
	}
	return p
}

func first(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

func configFile() string {
	if d := os.Getenv("BROWSER2_CONFIG_DIR"); d != "" {
		return filepath.Join(expand(d), "config.json")
	}
	return filepath.Join(expand(first(os.Getenv("AGENT_CONFIG_DIR"), "~/.agents")), "browser2", "config.json")
}

func loadConfig() config {
	var c config
	b, err := os.ReadFile(configFile())
	if err == nil {
		// A broken config must stop the command, never be silently replaced.
		if err := json.Unmarshal(b, &c); err != nil {
			fatal("", fmt.Sprintf("config %s is not valid JSON: %v", configFile(), err))
		}
	}
	return c
}

func saveConfig(c config) {
	b, _ := json.MarshalIndent(c, "", "  ")
	must(os.MkdirAll(filepath.Dir(configFile()), 0o700))
	must(os.WriteFile(configFile(), append(b, '\n'), 0o600))
}

func cacheDir() string {
	return filepath.Clean(expand(first(os.Getenv("BROWSER2_CACHE_DIR"), loadConfig().Directories.CacheDir, "~/.cache/browser2")))
}

func artifactDir() string {
	d := expand(first(os.Getenv("BROWSER2_ARTIFACT_DIR"), loadConfig().Directories.ArtifactDir))
	if d == "" {
		d = filepath.Join(cacheDir(), "artifacts")
	}
	os.MkdirAll(d, 0o700)
	return d
}

func maxSessions() int {
	if n, _ := strconv.Atoi(os.Getenv("BROWSER2_MAX_SESSIONS")); n > 0 {
		return n
	}
	if n := loadConfig().Browser.MaxSessions; n > 0 {
		return n
	}
	return 5
}

func limit(configured, fallback string) time.Duration {
	d, err := time.ParseDuration(first(configured, fallback))
	if err != nil {
		fatal("", "invalid duration "+configured)
	}
	return d
}

var linuxNames = []string{"google-chrome", "google-chrome-stable", "google-chrome-beta", "google-chrome-unstable", "chromium", "chromium-browser"}

func chromeBin() (string, error) {
	if b := first(os.Getenv("BROWSER2_CHROME_BIN"), loadConfig().Browser.ChromeBin); b != "" {
		return expand(b), nil
	}
	if runtime.GOOS == "darwin" {
		return "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", nil
	}
	var tried []string
	for _, n := range linuxNames {
		if p, err := exec.LookPath(n); err == nil {
			return p, nil
		}
	}
	for _, dir := range []string{"/usr/bin", "/usr/local/bin", "/opt/bin"} {
		for _, n := range linuxNames {
			tried = append(tried, filepath.Join(dir, n))
		}
	}
	// The snap launcher, never the binary inside the snap.
	tried = append(tried, "/snap/bin/chromium", "/opt/google/chrome/chrome", "/opt/google/chrome-beta/chrome", "/opt/google/chrome-unstable/chrome",
		"/usr/lib/chromium/chromium", "/usr/lib64/chromium-browser/chromium-browser", "/usr/lib/chromium-browser/chromium-browser", "/usr/lib64/chromium/chromium")
	for _, p := range tried {
		if st, err := os.Stat(p); err == nil && !st.IsDir() && st.Mode()&0o111 != 0 {
			return p, nil
		}
	}
	return "", fmt.Errorf("no Chrome or Chromium found on PATH (%s) or in %s; set BROWSER2_CHROME_BIN", strings.Join(linuxNames, ", "), strings.Join(tried, ", "))
}

func chromeSourceDir() string {
	if d := first(os.Getenv("BROWSER2_CHROME_SOURCE_DIR"), loadConfig().Directories.ChromeSourceDir); d != "" {
		return expand(d)
	}
	if runtime.GOOS == "darwin" {
		return filepath.Join(home(), "Library/Application Support/Google/Chrome")
	}
	bin, _ := chromeBin()
	root := os.Getenv("XDG_CONFIG_HOME")
	if !filepath.IsAbs(root) {
		root = filepath.Join(home(), ".config")
	}
	real, _ := filepath.EvalSymlinks(bin)
	if strings.Contains(filepath.Base(bin), "chromium") || strings.Contains(real, "/snap/") {
		snap := filepath.Join(home(), "snap/chromium/common/chromium")
		native := filepath.Join(root, "chromium")
		// Stay inside the Chromium family; never borrow Google Chrome's profile.
		if strings.HasPrefix(bin, "/snap/") || strings.Contains(real, "/snap/") || (!isDir(native) && isDir(snap)) {
			return snap
		}
		return native
	}
	switch {
	case strings.Contains(bin, "beta"):
		return filepath.Join(root, "google-chrome-beta")
	case strings.Contains(bin, "unstable"):
		return filepath.Join(root, "google-chrome-unstable")
	}
	return filepath.Join(root, "google-chrome")
}

func isDir(p string) bool { st, err := os.Stat(p); return err == nil && st.IsDir() }
