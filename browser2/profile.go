package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

// What a clone needs to carry a profile's logins (spec 8.1). Nothing else is copied.
var profileItems = []string{"Cookies", "Cookies-journal", "Network/Cookies", "Network/Cookies-journal", "Network/Network Persistent State",
	"Account Web Data", "Account Web Data-journal", "Web Data", "Web Data-journal", "Safe Browsing Cookies", "Safe Browsing Cookies-journal",
	"Preferences", "Secure Preferences", "Local Storage", "Session Storage", "Storage", "TransportSecurity", "Trust Tokens",
	"Extension Cookies", "Extension Cookies-journal", "Extensions", "Extension State", "IndexedDB"}

var googleDomains = []string{"google.com", "google.dev", "youtube.com", "youtu.be", "ytimg.com", "googlevideo.com", "googleusercontent.com",
	"gstatic.com", "googleapis.com", "gmail.com", "googlemail.com", "blogger.com", "blogspot.com", "doubleclick.net", "google-analytics.com",
	"googletagmanager.com", "googlesyndication.com", "googleadservices.com", "withgoogle.com", "google.org", "android.com", "goo.gl"}

var googleCountry = regexp.MustCompile(`\.google\.((co|com)\.)?..$|\.google$`)

func isGoogleHost(h string) bool {
	h = strings.ToLower(h)
	for _, d := range googleDomains {
		if h == d || strings.HasSuffix(h, "."+d) {
			return true
		}
	}
	return googleCountry.MatchString(h)
}

// googleCookieSQL deletes Google cookies by plain-text host, so nothing needs decrypting.
func googleCookieSQL() string {
	var c []string
	for _, d := range googleDomains {
		c = append(c, "host_key='"+d+"'", "host_key LIKE '%."+d+"'")
	}
	// Country search domains and the .google top-level domain. The leading dot keeps lookalikes out.
	c = append(c, "host_key LIKE '%.google.__'", "host_key LIKE '%.google.co.__'", "host_key LIKE '%.google.com.__'", "host_key LIKE '%.google'")
	return "DELETE FROM cookies WHERE " + strings.Join(c, " OR ") + ";"
}

func copyTree(src, dst string, skip func(rel string) bool) error {
	return filepath.Walk(src, func(p string, st os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(src, p)
		name := filepath.Base(p)
		if strings.HasPrefix(name, "Singleton") || (skip != nil && skip(rel)) {
			if st.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		to := filepath.Join(dst, rel)
		if st.IsDir() {
			return os.MkdirAll(to, 0o700)
		}
		if !st.Mode().IsRegular() {
			return nil
		}
		in, err := os.Open(p)
		if err != nil {
			return err
		}
		defer in.Close()
		os.MkdirAll(filepath.Dir(to), 0o700)
		out, err := os.OpenFile(to, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
		if err != nil {
			return err
		}
		defer out.Close()
		_, err = io.Copy(out, in)
		return err
	})
}

type cloneState struct {
	SourceDir     string    `json:"sourceDir"`
	Profile       string    `json:"profile"`
	IncludeGoogle bool      `json:"includeGoogle"`
	StripOK       bool      `json:"stripOk"`
	SyncedAt      time.Time `json:"syncedAt"`
}

// prepareClone returns a user data dir holding a copy of the profile. The source is only read.
func prepareClone(profile string, includeGoogle, sync bool) (string, error) {
	src := chromeSourceDir()
	if !isDir(filepath.Join(src, profile)) {
		return "", fmt.Errorf("Chrome profile folder not found: %s", filepath.Join(src, profile))
	}
	clone := filepath.Join(cacheDir(), "clones", strings.ReplaceAll(profile, " ", "_"))
	for _, l := range leases() {
		if l.Clone == clone {
			return "", fmt.Errorf("profile %s is in use by session %s; one session per profile. Use that session or stop it", profile, l.Name)
		}
	}
	var st cloneState
	ready := func(p string) bool { _, err := os.Stat(filepath.Join(clone, profile, p)); return err == nil }
	if !sync && readJSON(filepath.Join(clone, "clone.json"), &st) == nil && st.SourceDir == src && st.IncludeGoogle == includeGoogle && st.StripOK &&
		(ready("Cookies") || ready("Network/Cookies") || ready("Local Storage")) {
		return clone, nil
	}
	os.RemoveAll(clone)
	fail := func(err error) (string, error) { os.RemoveAll(clone); return "", err }
	must(os.MkdirAll(filepath.Join(clone, profile), 0o700))
	if err := copyTree(filepath.Join(src, "Local State"), filepath.Join(clone, "Local State"), nil); err != nil && !os.IsNotExist(err) {
		return fail(err)
	}
	for _, item := range profileItems {
		from := filepath.Join(src, profile, item)
		if _, err := os.Stat(from); err != nil {
			continue
		}
		var skip func(string) bool
		if item == "IndexedDB" && !includeGoogle {
			// Entries are named <scheme>_<host>_<port>.indexeddb.*; leave Google origins out with the cookies.
			skip = func(rel string) bool {
				p := strings.Split(strings.SplitN(rel, string(filepath.Separator), 2)[0], "_")
				return len(p) >= 3 && isGoogleHost(p[1])
			}
		}
		if err := copyTree(from, filepath.Join(clone, profile, item), skip); err != nil {
			return fail(fmt.Errorf("copying %s: %w", item, err))
		}
	}
	if !includeGoogle {
		// A clone that still carries the Google session can fork its rotating token and sign the source Chrome out.
		sql := map[string]string{"Cookies": googleCookieSQL(), "Network/Cookies": googleCookieSQL(), "Web Data": "DELETE FROM token_service;"}
		for db, q := range sql {
			path := filepath.Join(clone, profile, db)
			if _, err := os.Stat(path); err != nil {
				continue
			}
			out, err := exec.Command("sqlite3", path, q).CombinedOutput()
			if err != nil && !strings.Contains(string(out), "no such table") {
				return fail(fmt.Errorf("could not strip the Google identity from the clone (%s: %s %v). Refusing to launch, because the source Google session would be at risk. Install sqlite3, or pass --include-google if you intend to use Google", db, strings.TrimSpace(string(out)), err))
			}
		}
	}
	return clone, writeJSON(filepath.Join(clone, "clone.json"), cloneState{src, profile, includeGoogle, true, time.Now()})
}

type profileInfo struct{ Folder, Name string }

func listProfiles() ([]profileInfo, []string) {
	var ls struct {
		Profile struct {
			InfoCache          map[string]struct{ Name string } `json:"info_cache"`
			LastActiveProfiles []string                         `json:"last_active_profiles"`
		}
	}
	readJSON(filepath.Join(chromeSourceDir(), "Local State"), &ls)
	var out []profileInfo
	for folder, info := range ls.Profile.InfoCache {
		out = append(out, profileInfo{folder, info.Name})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Folder < out[j].Folder })
	return out, ls.Profile.LastActiveProfiles
}

// resolveProfile maps an alias, a folder name or a display name to a profile folder.
func resolveProfile(cfg config, ref string) (string, error) {
	if a := cfg.Aliases[ref]; a != "" {
		ref = a
	}
	// The name becomes a path segment; it must be a single folder name.
	if ref != filepath.Base(ref) || ref == "." || ref == ".." {
		return "", fmt.Errorf("invalid profile name %q", ref)
	}
	if isDir(filepath.Join(chromeSourceDir(), ref)) {
		return ref, nil
	}
	ps, _ := listProfiles()
	var hit []string
	for _, p := range ps {
		if strings.EqualFold(p.Name, ref) {
			hit = append(hit, p.Folder)
		}
	}
	if len(hit) == 1 {
		return hit[0], nil
	}
	return "", fmt.Errorf("no Chrome profile matches %q. List them with: browser2 config profiles", ref)
}

func cmdConfig(args []string) (M, error) {
	pos, f, err := parse(args, "", "profile")
	if err != nil {
		return nil, err
	}
	cfg := loadConfig()
	alias := map[string]string{}
	for a, folder := range cfg.Aliases {
		alias[folder] = a
	}
	row := func(p profileInfo) string {
		return strings.TrimRight(fmt.Sprintf("%-14s %-24s %s", p.Folder, p.Name, alias[p.Folder]), " ")
	}
	ps, active := listProfiles()
	var out []string
	switch strings.Join(pos, " ") {
	case "profiles":
		for _, p := range ps {
			out = append(out, row(p))
		}
	case "active-profiles":
		for _, p := range ps {
			for _, a := range active {
				if a == p.Folder {
					out = append(out, row(p))
				}
			}
		}
	case "task-profile list":
		for t, p := range cfg.TaskProfiles {
			out = append(out, t+" "+p)
		}
		sort.Strings(out)
	default:
		switch {
		case len(pos) == 3 && pos[0] == "task-profile" && pos[1] == "get":
			out = append(out, cfg.TaskProfiles[pos[2]])
		case len(pos) == 3 && pos[0] == "task-profile" && pos[1] == "set" && f.has("profile"):
			folder, err := resolveProfile(cfg, f.get("profile", ""))
			if err != nil {
				return nil, err
			}
			if cfg.TaskProfiles == nil {
				cfg.TaskProfiles = map[string]string{}
			}
			cfg.TaskProfiles[pos[2]] = folder
			saveConfig(cfg)
			out = append(out, pos[2]+" "+folder)
		default:
			return nil, fmt.Errorf("unknown config command. See: browser2 config --help")
		}
	}
	return M{"text": strings.Join(out, "\n")}, nil
}
