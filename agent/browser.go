package main

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// metricRow mirrors what tests/monitor-fixture.ts appends to metrics/runs.jsonl.
type metricRow struct {
	Status     string           `json:"status"`
	RawStatus  string           `json:"rawStatus"`
	DurationMs int64            `json:"durationMs"`
	Steps      map[string]int64 `json:"steps"`
	Network    json.RawMessage  `json:"network"`
	Console    json.RawMessage  `json:"console"`
	Navigation json.RawMessage  `json:"navigation"`
	Requests   json.RawMessage  `json:"requests"`
	Fallbacks  json.RawMessage  `json:"fallbacks"`
	StepSpans  json.RawMessage  `json:"stepSpans"` // when each step started and how long it took, for the run timeline
	Selectors  json.RawMessage  `json:"selectors"` // which target found each no-code step's element
	Groups     json.RawMessage  `json:"groups"`    // no-code steps that were timed together
	Error      string           `json:"error"`
	Failure    *browserFailure  `json:"failure"` // where a failed test stopped and Playwright's whole message
	Quality    json.RawMessage  `json:"quality"` // accessibility problems, performance score, page weight and budgets (tests/quality.ts)
}

// qualityOver is the part of a run's quality the agent acts on: the budgets it went over, in words.
type qualityOver struct {
	Over []string `json:"over"`
}

// budgetsEnv is the check's budgets as the fixture reads them (MONITOR_BUDGETS): numbers only, under the names quality.ts knows.
func budgetsEnv(c map[string]any) string {
	b, ok := c["budgets"].(map[string]any)
	if !ok {
		return ""
	}
	out := map[string]float64{}
	for _, k := range []string{"page_kb", "js_kb", "css_kb", "image_kb", "font_kb", "third_party_kb", "requests", "perf_score", "a11y_issues"} {
		switch v := b[k].(type) {
		case float64:
			if v >= 0 {
				out[k] = v
			}
		case int:
			if v >= 0 {
				out[k] = float64(v)
			}
		case json.Number:
			if f, err := v.Float64(); err == nil && f >= 0 {
				out[k] = f
			}
		case string:
			if f, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil && f >= 0 {
				out[k] = f
			}
		}
	}
	if len(out) == 0 {
		return ""
	}
	return string(mustJSON(out))
}

// browserFailure is where a failed browser test stopped: the step, the page and Playwright's message, which names the element it
// waited for and what it expected and found. The control plane turns it into a plain sentence.
type browserFailure struct {
	Step   string `json:"step,omitempty"`
	Detail string `json:"detail,omitempty"`
	URL    string `json:"url,omitempty"`
}

// cleanFailure keeps a failure fit to store: no colour codes, no credentials, none of the run's secret values, and a bounded size.
func cleanFailure(f *browserFailure, secrets []string) *browserFailure {
	if f == nil {
		return nil
	}
	clean := func(s string, maxRunes int) string {
		s = scrubText(ansiCodes.ReplaceAllString(s, ""))
		for _, v := range secrets {
			if len(v) >= 4 {
				s = strings.ReplaceAll(s, v, redacted)
			}
		}
		lines := strings.Split(s, "\n")
		if len(lines) > 30 {
			lines = lines[:30]
		}
		s = strings.TrimSpace(strings.Join(lines, "\n"))
		if r := []rune(s); len(r) > maxRunes {
			s = string(r[:maxRunes-1]) + "…"
		}
		return s
	}
	out := &browserFailure{Step: clean(f.Step, 200), Detail: clean(f.Detail, 1500), URL: clean(f.URL, 500)}
	if out.Step == "" && out.Detail == "" && out.URL == "" {
		return nil
	}
	return out
}

// runBrowser runs one Playwright spec from TESTS_DIR in a scratch directory,
// converts the fixture's metric row into a Result, and bundles the Playwright
// report (trace, video, screenshots) when the run failed.
func (a *Agent) runBrowser(ctx context.Context, j Job) runOutput {
	devices := cfgStringList(j.Check.Config, "devices")
	if len(devices) == 0 {
		return a.runBrowserOnce(ctx, j)
	}
	return a.runBrowserMatrix(ctx, j, devices)
}

// cfgStringList reads a list of strings from config: a JSON array, or one string with commas or
// newlines.
func cfgStringList(c map[string]any, key string) []string {
	var out []string
	switch v := c[key].(type) {
	case []any:
		for _, x := range v {
			if s, ok := x.(string); ok && strings.TrimSpace(s) != "" {
				out = append(out, strings.TrimSpace(s))
			}
		}
	case string:
		for _, s := range strings.FieldsFunc(v, func(r rune) bool { return r == ',' || r == '\n' }) {
			if s = strings.TrimSpace(s); s != "" {
				out = append(out, s)
			}
		}
	}
	return out
}

type deviceRun struct {
	Device     string `json:"device"`
	Status     string `json:"status"`
	DurationMs int64  `json:"duration_ms"`
	Error      string `json:"error,omitempty"`
}

// runBrowserMatrix runs the same test once per device ("Desktop" means no emulation) and reports
// one result:
// failed if any device failed, with each device's outcome in data.devices and its steps prefixed by
// the device name.
func (a *Agent) runBrowserMatrix(ctx context.Context, j Job, devices []string) runOutput {
	merged := Result{Status: "passed", Steps: map[string]int64{}}
	var runs []deviceRun
	var artifact string
	var fbs []json.RawMessage
	var quality json.RawMessage
	for _, d := range devices {
		cfg := map[string]any{}
		for k, v := range j.Check.Config {
			cfg[k] = v
		}
		delete(cfg, "devices")
		if strings.EqualFold(d, "desktop") {
			delete(cfg, "device")
		} else {
			cfg["device"] = d
		}
		jj := j
		jj.Check.Config = cfg
		out := a.runBrowserOnce(ctx, jj)
		r := out.Result
		runs = append(runs, deviceRun{Device: d, Status: r.Status, DurationMs: r.DurationMs, Error: r.Error})
		merged.DurationMs += r.DurationMs
		for k, v := range r.Steps {
			merged.Steps[d+": "+k] = v
		}
		if merged.Navigation == nil && len(r.Navigation) > 0 {
			merged.Navigation = r.Navigation
		}
		if r.Status != "passed" {
			if merged.Status == "passed" {
				merged.Status, merged.RawStatus, merged.Error = "failed", r.RawStatus, d+": "+r.Error
				merged.Network, merged.Console, merged.Requests = r.Network, r.Console, r.Requests
			}
			if out.ArtifactPath != "" {
				if artifact != "" {
					os.Remove(artifact)
				}
				artifact = out.ArtifactPath // evidence of the last failing device
			}
		} else if out.ArtifactPath != "" {
			os.Remove(out.ArtifactPath)
		}
		var dd struct {
			F json.RawMessage `json:"locator_fallbacks"`
			Q json.RawMessage `json:"quality"`
		}
		if json.Unmarshal(r.Data, &dd) == nil && len(dd.F) > 2 {
			fbs = append(fbs, dd.F)
		}
		if quality == nil && len(dd.Q) > 2 { // the first device's: a matrix shows one set of quality results
			quality = dd.Q
		}
		if ctx.Err() != nil {
			break
		}
	}
	data := map[string]any{"devices": runs}
	if quality != nil {
		data["quality"] = quality
	}
	if fb := fallbackData(fbs); fb != nil {
		var m map[string]any
		_ = json.Unmarshal(fb, &m)
		data["locator_fallbacks"] = m["locator_fallbacks"]
	}
	merged.Data = mustJSON(data)
	return runOutput{Result: merged, ArtifactPath: artifact}
}

func (a *Agent) runBrowserOnce(ctx context.Context, j Job) runOutput {
	spec := cfgString(j.Check.Config, "spec", "")
	if spec == "" {
		return failed(fmt.Errorf("browser check %q has no config.spec", j.Check.Slug))
	}
	if err := safeArg("spec", spec); err != nil {
		return failed(err)
	}
	specPath := filepath.Join(a.testsDir, filepath.Clean("/"+spec)) // no path escape
	a.testsMu.RLock()
	if _, err := os.Stat(specPath); err != nil {
		// Probably deployed since the last sync: sync now and look again before failing the check.
		a.testsMu.RUnlock()
		a.refreshTests(ctx)
		a.testsMu.RLock()
		if _, err := os.Stat(specPath); err != nil {
			a.testsMu.RUnlock()
			return failed(fmt.Errorf("spec %q not found on this agent: it has not received the deployed tests yet (the agent fetches them from the control plane every minute; look for \"tests sync\" in its log)", spec))
		}
	}
	defer a.testsMu.RUnlock()

	runID := fmt.Sprintf("job-%d", j.JobID)
	outDir, err := os.MkdirTemp("", "vantageprobe-"+runID+"-")
	if err != nil {
		return failed(err)
	}
	defer os.RemoveAll(outDir)

	args := []string{"playwright", "test", spec}
	traceID := ""
	if cfgBool(j.Check.Config, "traceparent", false) {
		traceID = newTraceID()
		cfg := map[string]any{}
		for k, v := range j.Check.Config {
			cfg[k] = v
		}
		cfg["_traceparent"] = traceparent(traceID) // read by writeNetConfig
		j.Check.Config = cfg
	}
	netCfg, nerr := writeNetConfig(a.testsDir, j.JobID, j.Check)
	if nerr != nil {
		return failed(nerr)
	}
	if netCfg != "" {
		defer os.Remove(netCfg)
		args = append(args, "--config", netCfg)
	}
	cmd := exec.Command("npx", args...) // stopped by runUntilLimit, which lets Playwright end the test cleanly
	cmd.Dir = a.testsDir
	cmd.Env = subprocessEnv()
	for k, v := range j.Check.Env {
		if strings.HasPrefix(k, "VANTAGEPROBE_SECRET_") || strings.HasPrefix(k, "VANTAGEPROBE_VAR_") || k == "VANTAGEPROBE_ENV" {
			cmd.Env = append(cmd.Env, k+"="+v)
		}
	}
	cmd.Env = append(cmd.Env,
		"MONITOR_RUN_ID="+runID,
		"MONITOR_OUT_DIR="+outDir,
		"MONITOR_AGENT_ID="+getenv("AGENT_NAME", a.hostname),
		"MONITOR_AGENT_SITE="+getenv("AGENT_SITE", "unknown"),
		"MONITOR_SCREENSHOTS="+screenshotMode(j.Check.Config),
		"MONITOR_BASE_URL="+j.Check.Target,
		"CI=1",
	)
	if j.InboxKey != "" { // the step "Type a code from a message" reads the team's inboxes on the control plane with it
		cmd.Env = append(cmd.Env, "VANTAGEPROBE_INBOX_URL="+strings.TrimRight(a.controlURL, "/")+"/inbox", "VANTAGEPROBE_INBOX_KEY="+j.InboxKey)
	}
	if b := blockedHosts(j.Check.Config); b != "" { // Firefox and WebKit: the runtime stops these requests in the browser
		cmd.Env = append(cmd.Env, "VANTAGEPROBE_BLOCK="+b)
	}
	if p := networkProfile(j.Check.Config); p != "" { // the browser is slowed to a mobile connection (see runSteps)
		cmd.Env = append(cmd.Env, "VANTAGEPROBE_NETWORK="+p)
	}
	keepFilm := filmstripOn(j.Check.Config, j.Live) // only when the check or team chose it: these are not screenshots the test asked for
	if keepFilm {
		cmd.Env = append(cmd.Env, "MONITOR_FILM=1")
	}
	if cfgBool(j.Check.Config, "visual", false) { // keep every screenshot the test takes; the control plane compares them with the check's baselines
		cmd.Env = append(cmd.Env, "MONITOR_VISUAL=1")
	}
	if !cfgBool(j.Check.Config, "quality", true) { // accessibility, score and weight are measured unless the check turns them off
		cmd.Env = append(cmd.Env, "MONITOR_QUALITY=0")
	} else if b := budgetsEnv(j.Check.Config); b != "" {
		cmd.Env = append(cmd.Env, "MONITOR_BUDGETS="+b)
	}
	if j.Live || cfgBool(j.Check.Config, "capture_headers", false) { // request and response headers (credentials redacted here) for the request detail panel
		cmd.Env = append(cmd.Env, "MONITOR_HEADERS=1")
	}
	// The steps are written for every run (a small file); pictures are taken, and anything sent, only for a run someone watches: an
	// on-demand run from the start, a scheduled one from the moment its page is opened (see watchViewer).
	liveDir := filepath.Join(outDir, "live")
	if os.MkdirAll(liveDir, 0o755) == nil {
		cmd.Env = append(cmd.Env, "MONITOR_LIVE_DIR="+liveDir)
		if j.Live {
			_ = os.WriteFile(filepath.Join(liveDir, "watch"), nil, 0o644)
			stop := a.streamLive(ctx, j.JobID, liveDir, "Starting the browser", time.Second)
			defer stop()
		} else if j.JobID > 0 {
			stop := a.watchViewer(ctx, j.JobID, liveDir, "Starting the browser", 3*time.Second)
			defer stop()
		}
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	runErr, atLimit := runUntilLimit(ctx, cmd)

	rows := readMetricRows(filepath.Join(outDir, "metrics", "runs.jsonl"))
	res := Result{Status: "passed"}
	if len(rows) == 0 {
		// Playwright died before the fixture could write anything (config error, timeout...).
		res.Status = "failed"
		res.Error = "no metrics produced: " + firstLine(stdout.String()+"\n"+stderr.String(), runErr)
		if atLimit {
			res.Error = stoppedAtLimit(j.Check.TimeoutSeconds, "") + " before the test reported anything"
		}
		if ctx.Err() != nil || atLimit {
			res.RawStatus = "timedOut"
		}
	}
	var secretVals []string // the team secrets this run was given: never kept in what it reports
	for k, v := range j.Check.Env {
		if strings.HasPrefix(k, "VANTAGEPROBE_SECRET_") {
			secretVals = append(secretVals, v)
		}
	}
	var failure *browserFailure
	var fallbacks []json.RawMessage
	var spans []json.RawMessage
	var selectors, groups, quality json.RawMessage
	for _, r := range rows { // a spec may contain several tests: merge them
		if quality == nil && len(r.Quality) > 2 && string(r.Quality) != "null" {
			quality = r.Quality
		}
		if r.Status != "passed" {
			res.Status, res.RawStatus = "failed", r.RawStatus
			if res.Error == "" {
				res.Error = r.Error
			}
			if failure == nil {
				failure = cleanFailure(r.Failure, secretVals)
			}
		}
		res.DurationMs += r.DurationMs
		if res.Steps == nil {
			res.Steps = map[string]int64{}
		}
		for k, v := range r.Steps {
			res.Steps[k] += v
		}
		if len(r.Network) > 0 {
			res.Network = r.Network
		}
		if len(r.Console) > 0 {
			res.Console = r.Console
		}
		if len(r.Navigation) > 0 {
			res.Navigation = r.Navigation
		}
		if len(r.Requests) > 2 { // more than "[]"
			res.Requests = r.Requests
		}
		if len(r.Fallbacks) > 2 {
			fallbacks = append(fallbacks, r.Fallbacks)
		}
		if len(r.StepSpans) > 2 {
			spans = append(spans, r.StepSpans)
		}
		if len(r.Selectors) > 2 && selectors == nil {
			selectors = r.Selectors
		}
		if len(r.Groups) > 2 && groups == nil {
			groups = r.Groups
		}
	}
	if atLimit && res.Status == "failed" && len(rows) > 0 {
		step := ""
		if failure != nil {
			step = failure.Step
		}
		if res.Error == "" || res.RawStatus == "interrupted" {
			res.Error = stoppedAtLimit(j.Check.TimeoutSeconds, step)
		}
		res.RawStatus = "timedOut"
	}
	if res.Status == "failed" && !strings.Contains(strings.ToUpper(res.Error), "ERR_CERT") {
		if c := certFailure(res.Network); c != "" {
			if res.Error == "" {
				res.Error = c
			} else {
				res.Error += "; " + c
			}
		}
	}
	res.Data = fallbackData(fallbacks)
	if selectors != nil || groups != nil { // the first test's, like the spans
		m := map[string]any{}
		_ = json.Unmarshal(res.Data, &m)
		if selectors != nil {
			m["selectors"] = selectors
		}
		if groups != nil {
			m["groups"] = groups
		}
		res.Data = mustJSON(m)
	}
	if len(spans) > 0 { // the first test's spans: a spec with several tests is rare, and their clocks restart
		m := map[string]any{}
		_ = json.Unmarshal(res.Data, &m)
		m["step_spans"] = spans[0]
		res.Data = mustJSON(m)
	}
	if quality != nil {
		m := map[string]any{}
		_ = json.Unmarshal(res.Data, &m)
		m["quality"] = quality
		res.Data = mustJSON(m)
		// Over budget: a warning on the run page, or a failed run when the check says budgets are a requirement.
		var q qualityOver
		if json.Unmarshal(quality, &q) == nil && len(q.Over) > 0 && res.Status == "passed" && cfgString(j.Check.Config, "budget_enforce", "warn") == "fail" {
			res.Status = "failed"
			res.Error = "Over budget: " + strings.Join(q.Over, "; ")
		}
	}
	if failure != nil {
		m := map[string]any{}
		_ = json.Unmarshal(res.Data, &m)
		m["failure"] = failure
		res.Data = mustJSON(m)
	}
	if traceID != "" {
		m := map[string]any{}
		_ = json.Unmarshal(res.Data, &m)
		m["trace_id"] = traceID
		res.Data = mustJSON(m)
	}
	if res.Status == "failed" && res.Error == "" {
		res.Error = firstLine(tail(stdout.String(), 1500), runErr)
	}
	if lg := testOutput(stdout.String(), stderr.String()); lg != "" {
		m := map[string]any{}
		_ = json.Unmarshal(res.Data, &m)
		m["log"] = lg // what the test printed, for the run page: a console.log in the spec, Playwright's own messages
		res.Data = mustJSON(m)
	}

	// The team secrets the test was given never leave in what it reports: Playwright prints the values an assertion compared, and the
	// test's own output is kept for the run page.
	vals := make(map[string]string, len(secretVals))
	for i, v := range secretVals {
		vals[strconv.Itoa(i)] = v
	}
	out := scrubOutput(runOutput{Result: res}, vals)
	runDir := filepath.Join(outDir, runID)
	switch {
	case res.Status == "failed" || keepFilm:
		// A run that was given secrets keeps its Playwright traces, rewritten: every value is replaced in the trace's text and what is not
		// text (pictures of the page) is left out, because a secret cannot be found in a picture. A trace that cannot be rewritten is deleted.
		if len(secretVals) > 0 {
			scrubRunTraces(runDir, secretVals)
		}
		keep := func(string) bool { return true }
		if p, err := tarGzFiltered(runDir, keep); err == nil {
			out.ArtifactPath = p
		}
	case cfgBool(j.Check.Config, "visual", false) || screenshotMode(j.Check.Config) == "all":
		// A passing run keeps the pictures its test took on purpose (a step's "Screenshot after this step", a Screenshot step, shot() in code), and
		// only those: the report and the rest of the run's files are not worth carrying for a run that went well. Without this a screenshot the test
		// asked for was taken and then thrown away unless the check also kept a picture after every step.
		if hasTestPicture(runDir) {
			if p, err := tarGzFiltered(runDir, isTestPicture); err == nil {
				out.ArtifactPath = p
			}
		}
	}
	return out
}

// isTestPicture is a screenshot the test took itself: a picture in the test's output folder, not a copy in the report and not the filmstrip.
// Playwright also copies every picture a test attaches into an attachments folder (named with a hash), so each would be kept, and shown, twice.
func isTestPicture(rel string) bool {
	return strings.HasPrefix(rel, "test-results/") && strings.HasSuffix(strings.ToLower(rel), ".png") && !strings.Contains(rel, "/attachments/")
}

func hasTestPicture(dir string) bool {
	found := false
	_ = filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err == nil && !found && info.Mode().IsRegular() {
			if rel, e := filepath.Rel(dir, p); e == nil && isTestPicture(filepath.ToSlash(rel)) {
				found = true
			}
		}
		return nil
	})
	return found
}

func readMetricRows(path string) []metricRow {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	var rows []metricRow
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 8<<20)
	for sc.Scan() {
		var r metricRow
		if json.Unmarshal(sc.Bytes(), &r) == nil && r.Status != "" {
			rows = append(rows, r)
		}
	}
	return rows
}

func tail(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) > n {
		return "..." + s[len(s)-n:]
	}
	return s
}

func firstLine(s string, err error) string {
	for _, l := range strings.Split(s, "\n") {
		if l = strings.TrimSpace(l); strings.HasPrefix(l, "Error:") {
			return l
		}
	}
	if err != nil {
		return err.Error()
	}
	return "check failed"
}

// tarGzDir writes dir as a .tar.gz in a temp file (entries are relative paths).
func tarGzDir(dir string) (string, error) { return tarGzFiltered(dir, nil) }

// tarGzFiltered is tarGzDir for the files keep accepts (every file when keep is nil); a folder is written only when it holds one of them.
func tarGzFiltered(dir string, keep func(rel string) bool) (string, error) {
	if _, err := os.Stat(dir); err != nil {
		return "", err
	}
	f, err := os.CreateTemp("", "vantageprobe-artifacts-*.tar.gz")
	if err != nil {
		return "", err
	}
	gz := gzip.NewWriter(f)
	tw := tar.NewWriter(gz)
	wrote := map[string]bool{}
	walkErr := filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err != nil || (!info.Mode().IsRegular() && !info.IsDir()) {
			return err
		}
		rel, _ := filepath.Rel(dir, p)
		if rel == "." {
			return nil
		}
		if keep != nil && info.IsDir() {
			return nil // folders come with the files that need them (below)
		}
		if keep != nil && !keep(filepath.ToSlash(rel)) {
			return nil
		}
		if keep != nil { // the folders this file sits in, once each
			for d := filepath.Dir(rel); d != "." && !wrote[d]; d = filepath.Dir(d) {
				wrote[d] = true
				if di, err := os.Stat(filepath.Join(dir, d)); err == nil {
					if dh, err := tar.FileInfoHeader(di, ""); err == nil {
						dh.Name = filepath.ToSlash(d) + "/"
						_ = tw.WriteHeader(dh)
					}
				}
			}
		}
		h, err := tar.FileInfoHeader(info, "")
		if err != nil {
			return err
		}
		h.Name = filepath.ToSlash(rel)
		if err := tw.WriteHeader(h); err != nil || info.IsDir() {
			return err
		}
		src, err := os.Open(p)
		if err != nil {
			return err
		}
		defer src.Close()
		_, err = io.Copy(tw, src)
		return err
	})
	if err := tw.Close(); walkErr == nil {
		walkErr = err
	}
	if err := gz.Close(); walkErr == nil {
		walkErr = err
	}
	if err := f.Close(); walkErr == nil {
		walkErr = err
	}
	if walkErr != nil {
		os.Remove(f.Name())
		return "", walkErr
	}
	return f.Name(), nil
}

// fallbackData reports the targets a test found through a fallback locator, as
// {"locator_fallbacks": [...]} (nil when there were none).
func fallbackData(parts []json.RawMessage) json.RawMessage {
	var all []json.RawMessage
	for _, p := range parts {
		var items []json.RawMessage
		if json.Unmarshal(p, &items) == nil {
			all = append(all, items...)
		}
	}
	if len(all) == 0 {
		return nil
	}
	b, _ := json.Marshal(map[string]any{"locator_fallbacks": all})
	return b
}

var ansiCodes = regexp.MustCompile("\x1b\\[[0-9;?]*[A-Za-z]")

// maxTestOutput is how much of a test's output a run keeps: the end of it, which is where a failure is.
const maxTestOutput = 32 * 1024

// testOutput is what a Playwright run printed, without terminal colours, cut to its last 32 KB: the output first and then what went to the
// error stream, which is told apart so the two can be read apart.
func testOutput(stdout, stderr string) string {
	out := strings.TrimSpace(ansiCodes.ReplaceAllString(stdout, ""))
	errs := strings.TrimSpace(ansiCodes.ReplaceAllString(stderr, ""))
	if errs != "" {
		if out != "" {
			out += "\n\n"
		}
		out += "--- errors ---\n" + errs
	}
	if len(out) > maxTestOutput {
		out = "…\n" + out[len(out)-maxTestOutput:]
		out = strings.ToValidUTF8(out, "")
	}
	return out
}
