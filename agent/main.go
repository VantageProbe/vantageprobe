// Synthetic-monitoring agent. Outbound-only: it long-polls the control plane for
// checks, runs them, and posts results. Standard library only.
//
// Env:
//
//	CONTROL_URL   e.g. http://controlplane:8080            (required)
//	AGENT_TOKEN   token shown once when the agent is created (required, unless AGENT_TOKEN_FILE names a file that holds it)
//	TESTS_DIR     directory holding Playwright specs        (default /app/tests)
//	HOST_NAME     the name of the server this runs on, which an unnamed agent takes as its name (default: the machine's hostname)
//	SPOOL_DIR     where results wait if the control plane is unreachable (default ./spool)
//	SPOOL_MAX_MB  how much of them may wait there; the oldest are dropped first (default 256)
//	SPOOL_EVIDENCE_MAX_MB the same for their videos, traces and screenshots (default 256)
//	BROWSER_SLOTS concurrent browser checks                 (default 1: two browsers at once slow each other down)
//	MAX_CONCURRENT concurrent non-browser checks            (default 20)
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// version is set at release time (-ldflags "-X main.version=1.2.3"); the default marks a build from
// source.
var version = "0.3.0-dev"

type Check struct {
	ID             string         `json:"id"`
	Slug           string         `json:"slug"`
	Type           string         `json:"type"` // http | tcp | dns | browser
	Target         string         `json:"target"`
	TimeoutSeconds int            `json:"timeout_seconds"`
	Config         map[string]any `json:"config"`
	// Env holds team secrets the control plane filled in for this run (VANTAGEPROBE_SECRET_<NAME>);
	// browser checks get them as environment variables.
	Env            map[string]string `json:"env,omitempty"`
	MissingSecrets []string          `json:"missing_secrets,omitempty"`
	// ExternalSecrets are team secrets kept in another system: the agent fetches them for the run.
	ExternalSecrets map[string]ExternalSecret `json:"external_secrets,omitempty"`
	MissingVars     []string                  `json:"missing_vars,omitempty"`
}

type Job struct {
	JobID int64 `json:"job_id"`
	Check Check `json:"check"`
	Live  bool  `json:"live,omitempty"` // a person is watching this run: stream its steps and a picture of the page
	// Manual: a person started this test with Run now. They can cancel it, so the agent asks whether they did while it runs, and it has
	// slots of its own so it never waits behind scheduled checks.
	Manual bool `json:"manual,omitempty"`
	// Record: not a check at all. A person asked this agent to open a browser for them to record a test in (see record.go).
	Record *recordReq `json:"record,omitempty"`
	// InboxKey: a browser test may type a code sent by text or email; this key reads its team's message inboxes for the length of the run.
	InboxKey string `json:"inbox_key,omitempty"`
}

type Result struct {
	JobID        int64            `json:"job_id"`
	Status       string           `json:"status"` // passed | failed
	RawStatus    string           `json:"raw_status,omitempty"`
	StartedAt    time.Time        `json:"started_at"`
	DurationMs   int64            `json:"duration_ms"`
	Error        string           `json:"error,omitempty"`
	Steps        map[string]int64 `json:"steps,omitempty"`
	Navigation   json.RawMessage  `json:"navigation,omitempty"`
	Network      json.RawMessage  `json:"network,omitempty"`
	Console      json.RawMessage  `json:"console,omitempty"`
	Requests     json.RawMessage  `json:"requests,omitempty"`
	Data         json.RawMessage  `json:"data,omitempty"`
	Retries      int              `json:"retries,omitempty"` // attempts that failed before this result
	HasArtifacts bool             `json:"has_artifacts,omitempty"`
	// ClockOffsetMs is how far the control plane's clock was ahead of this one when the result was made (its clock minus
	// ours), so the control plane can place the run on its own clock; absent until the agent has heard from it once.
	ClockOffsetMs *int64 `json:"clock_offset_ms,omitempty"`
	// PathPending says that the network path of this run is still being measured, and follows as an Addition.
	PathPending bool `json:"path_pending,omitempty"`

	late *late // what is still being measured (see pathcache.go); nil when nothing is
}

// Addition is what follows a result that said path_pending: the data it lacked. It is sent in the same list as results.
type Addition struct {
	JobID int64           `json:"job_id"`
	Adds  json.RawMessage `json:"adds"`
}

// runOutput is what a runner returns; artifactPath (a .tar.gz) is optional.
type runOutput struct {
	Result       Result
	ArtifactPath string
}

type Agent struct {
	controlURL string
	token      string
	testsDir   string
	spoolDir   string
	hostname   string
	nameHint   string       // the name this agent asks for the first time it connects (AGENT_NAME, or the server's name plus AGENT_INSTANCE)
	api        *http.Client // short requests
	poll       *http.Client // long-poll requests
	browserSem chan struct{}
	skew       clockSkew // how far this clock is from the control plane's (the server's Date header, on every request)
	feat       features  // what the control plane said it understands (heartbeat reply)
	otherSem   chan struct{}
	manualSem  chan struct{} // on-demand tests (Run now), of any kind: a person is waiting for them
	testsMu    sync.RWMutex  // browser runs read-lock; git sync write-locks
	// syncKick asks the running tests sync loop for an immediate sync; it closes the sent channel
	// when done.
	syncKick      chan chan struct{}
	noDirectUntil atomic.Int64  // until then, do not offer evidence straight to the object store (the control plane said it does not take it)
	ch            *agentChannel // the open connection to the control plane, when there is one (see channel.go)
	work          *work         // what it has been handed and not answered yet (see jobs.go)
	out           *outbox       // the results on their way to the control plane (see outbox.go)
	archives      chan struct{} // hears of evidence that has to wait (see evidence.go)
	link          link          // whether the control plane can be reached (see link.go)
	noJobs        trouble       // it can, but hands out no jobs
}

// refreshTests asks the sync loop to sync now and waits for it, so a check created right after a
// deploy
// finds its spec instead of failing until the next scheduled sync. It gives up quietly when no loop
// runs.
func (a *Agent) refreshTests(ctx context.Context) {
	if a.syncKick == nil {
		return
	}
	done := make(chan struct{})
	select {
	case a.syncKick <- done:
	case <-ctx.Done():
		return
	case <-time.After(3 * time.Second): // no sync loop is running (TESTS_SYNC=off)
		return
	}
	select {
	case <-done:
	case <-ctx.Done():
	}
}

func envInt(key string, def int) int {
	if v, err := strconv.Atoi(os.Getenv(key)); err == nil && v > 0 {
		return v
	}
	return def
}

var containerID = regexp.MustCompile(`^[0-9a-f]{12}([0-9a-f]{52})?$`)

// agentIdentity works out what to call this agent. Several agents can share one server (containers,
// or one per team), so:
//   - AGENT_NAME is used as written (it is the name you chose);
//   - otherwise the server's name (HOST_NAME, or the machine's hostname), followed by -AGENT_INSTANCE when that is set;
//   - a container's own hostname is only an id, so without HOST_NAME it becomes agent-<first six characters> and a warning says how to fix it.
//
// The name is only a request: the control plane makes it unique, and a name changed in the
// interface is never overwritten.
func agentIdentity(machine, hostName, agentName, instance string) (host, hint, warn string) {
	host = strings.TrimSpace(machine)
	if v := strings.TrimSpace(hostName); v != "" {
		host = v
	} else if containerID.MatchString(host) {
		warn = "this looks like a container (its hostname is an id): set HOST_NAME to the server's name, or AGENT_NAME to the name you want; using agent-" + host[:6]
		host = "agent-" + host[:6]
	}
	if v := strings.TrimSpace(agentName); v != "" {
		return host, v, warn
	}
	if v := strings.TrimSpace(instance); v != "" {
		return host, host + "-" + v, warn
	}
	return host, host, warn
}

func newAgent() (*Agent, error) {
	cu := strings.TrimRight(os.Getenv("CONTROL_URL"), "/")
	tok, err := agentToken(os.Getenv, agentTokenWait)
	if err != nil {
		return nil, err
	}
	if cu == "" || tok == "" {
		return nil, errors.New("CONTROL_URL and AGENT_TOKEN (or AGENT_TOKEN_FILE) are required")
	}
	host, _ := os.Hostname()
	host, nameHint, warn := agentIdentity(host, os.Getenv("HOST_NAME"), os.Getenv("AGENT_NAME"), os.Getenv("AGENT_INSTANCE"))
	if warn != "" {
		log.Print(warn)
	}
	a := &Agent{
		nameHint:   nameHint,
		syncKick:   make(chan chan struct{}),
		controlURL: cu, token: tok, hostname: host,
		testsDir:   getenv("TESTS_DIR", "/app/tests"),
		spoolDir:   getenv("SPOOL_DIR", "spool"),
		api:        &http.Client{Timeout: 30 * time.Second},
		poll:       &http.Client{Timeout: 45 * time.Second},
		browserSem: make(chan struct{}, envInt("BROWSER_SLOTS", 1)),
		otherSem:   make(chan struct{}, envInt("MAX_CONCURRENT", 20)),
		manualSem:  make(chan struct{}, envInt("MANUAL_SLOTS", 2)),
		ch:         newAgentChannel(),
		work:       newWork(),
		archives:   make(chan struct{}, 1),
	}
	// The spool holds results before the control plane has scrubbed them (and, on a laptop, other people can log in): only this user may read it.
	if err := os.MkdirAll(a.spoolDir, 0o700); err != nil {
		return a, err
	}
	_ = os.Chmod(a.spoolDir, 0o700) // a folder made by an older version was 0755
	if err := spoolWritable(a.spoolDir); err != nil {
		// Most often a volume made when the image still ran as root. The agent runs anyway: only results that cannot be
		// sent at once are lost, and the container's health check fails until the folder is fixed.
		log.Printf("the spool folder %s cannot be written by %s (%v), so results are lost while the control plane is out of reach. A volume made by an older image belongs to root: run once  docker run --rm -u 0 -v <volume>:/spool --entrypoint chown <image> -R 1001:1001 /spool", a.spoolDir, currentUser(), shortErr(err))
	}
	a.out = newOutbox(a.spoolDir, a.work)
	return a, nil
}

// spoolWritable creates and removes a file in dir.
func spoolWritable(dir string) error {
	f, err := os.CreateTemp(dir, ".probe-*")
	if err != nil {
		return err
	}
	f.Close()
	return os.Remove(f.Name())
}

func getenv(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func (a *Agent) heartbeatLoop(ctx context.Context) {
	where := whereAmI(ctx) // once, at start: the cloud region it runs in, and any location it was given
	var systemSent time.Time
	var refused trouble
	for {
		var reply struct {
			Features []string `json:"features"`
			EchoKey  string   `json:"echo_key"` // the team key for agent-to-agent tests
		}
		body := map[string]any{
			"version": version, "hostname": a.hostname, "name": a.nameHint,
			"browser": dirExists(a.testsDir),
		}
		for k, v := range where {
			body[k] = v
		}
		body["health"] = a.healthReport()
		// what the machine is (hardware, system, addresses): with the first check-in and again every few hours, since a disk fills and an address changes
		if systemSent.IsZero() || time.Since(systemSent) >= sysInfoRefreshing {
			body["system"] = collectSystem(ctx, a.hostname)
		}
		if e := echoReport(); e != nil {
			body["echo"] = e
		}
		r, err := a.request(ctx, a.api, "POST", "/api/v1/agent/heartbeat", body, &reply)
		switch {
		case err == nil && r.code == http.StatusOK:
			a.markAlive()
			if _, sent := body["system"]; sent {
				systemSent = time.Now()
			}
			a.feat.set(reply.Features)
			adoptTeamKey(reply.EchoKey)
			refused.over("the control plane takes heartbeats again")
		case r.again == nil && ctx.Err() == nil: // (otherwise the log has heard of it)
			refused.is("the control plane takes no heartbeats, so it may show this agent as offline: %s", r)
		}
		if !sleepUnless(ctx, 30*time.Second, r.again) {
			return
		}
	}
}

func dirExists(p string) bool { st, err := os.Stat(p); return err == nil && st.IsDir() }

func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

// Run takes jobs from the control plane and runs them until ctx is cancelled. It returns when the control plane has every result, or it is on
// disk.
func (a *Agent) Run(ctx context.Context) {
	go a.heartbeatLoop(ctx)
	go a.gitSyncLoop(ctx)
	go a.trustSyncLoop(ctx)
	go a.evidenceLoop(ctx)
	sending, stopSending := context.WithCancel(context.WithoutCancel(ctx))
	defer stopSending()
	context.AfterFunc(ctx, func() { time.AfterFunc(stopGrace, stopSending) }) // what is finished by then still goes out
	var sender sync.WaitGroup
	sender.Go(func() { a.sendLoop(sending) })
	if a.ch != nil {
		a.ch.tests = func() { a.refreshTests(ctx) }
		go a.channelLoop(ctx)
	}
	a.releaseAll(ctx)
	var asking sync.WaitGroup
	asking.Go(func() { a.takeChecks(ctx) })
	asking.Go(func() { a.takeBrowserTests(ctx) })
	asking.Wait()
	a.work.running.Wait()
	stopSending()
	sender.Wait()
}

// killedByTimeout reports whether an error is only the way a check stopped when its time ran out:
// no message at all, or the text of a child
// process (mtr, ping, a browser) that was killed, or the context's own error. Anything more
// specific is kept, since it says what went wrong.
func killedByTimeout(msg string) bool {
	switch {
	case msg == "":
		return true
	case strings.Contains(msg, "signal: killed"), strings.Contains(msg, "context deadline exceeded"):
		return true
	}
	return false
}

// perform runs a job. It is false when there is nothing to report: a person cancelled it, or the agent is stopping and cut it short.
func (a *Agent) perform(ctx context.Context, j Job) (res Result, artifact string, ok bool) {
	timeout := time.Duration(j.Check.TimeoutSeconds) * time.Second
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	hard := timeout
	if j.Check.Type == "browser" {
		hard += browserGrace // the test is stopped cleanly at the limit itself, and given this long to keep what it did (runUntilLimit)
	}
	// A loss- or jitter-sensitive check waits for running browsers before its own time starts (see quiet.go).
	quiet := a.beginQuiet(ctx, j.Check.Type, quietWait())
	jctx, cancel := context.WithTimeout(ctx, hard)
	defer cancel()
	// A person can cancel an on-demand test from the live page: stop it, and report nothing for it.
	var cancelled atomic.Bool
	if j.Manual {
		stopWatch := a.watchCancel(jctx, j.JobID, func() {
			cancelled.Store(true)
			cancel()
		})
		defer stopWatch()
	}

	start := time.Now()
	jobsRunning.Add(1)
	probeBefore := takeProbeSnap()
	capRun := beginCapture(j.Check)
	out, used := a.runWithRetries(jctx, j)
	probe := quiet.end(a, currentProbe(probeBefore))
	jobsRunning.Add(-1)
	if cancelled.Load() {
		log.Printf("job %d %s %s cancelled by the person who started it; not reported", j.JobID, j.Check.Type, j.Check.Slug)
		if out.ArtifactPath != "" {
			os.Remove(out.ArtifactPath)
		}
		return res, "", false
	}
	res = out.Result
	res.Retries = used
	res.JobID, res.StartedAt = j.JobID, start.UTC()
	if ms, ok := a.skew.get(); ok {
		res.ClockOffsetMs = &ms
	}
	if res.DurationMs == 0 {
		res.DurationMs = time.Since(start).Milliseconds()
	}
	if res.RawStatus == "" {
		res.RawStatus = res.Status
	}
	if jctx.Err() == context.DeadlineExceeded && res.Status != "passed" && killedByTimeout(res.Error) {
		res.Error = fmt.Sprintf("check timed out after %s", timeout)
		res.RawStatus = "timedOut"
	}
	res.Data = withProbe(res.Data, probe)
	out.ArtifactPath = capRun.finish(&res, out.ArtifactPath)
	res.HasArtifacts = out.ArtifactPath != ""
	if ctx.Err() != nil && res.Status != "passed" {
		// The agent is stopping and cut this check short. What it measured is not a result:
		// reporting it would record a failure that never
		// happened. The control plane re-queues a leased job that is never answered, so another run
		// takes its place.
		log.Printf("job %d %s %s interrupted by shutdown; not reported", j.JobID, j.Check.Type, j.Check.Slug)
		a.release(j.JobID)
		return res, "", false
	}
	log.Printf("job %d %s %s -> %s (%dms)", j.JobID, j.Check.Type, j.Check.Slug, res.Status, res.DurationMs)
	return res, out.ArtifactPath, true
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == jailCommand {
		os.Exit(runJailed(os.Args[2:])) // starts a browser test; see testjail.go
	}
	netRawHeld := raiseNetRaw() // before anything opens a socket, and for the subcommands too
	hideProcess()
	ceiling = applyResourceCeiling(os.Getenv, int(parseCgroupLimit(readFile("/sys/fs/cgroup/memory.max"))))
	if len(os.Args) > 1 && os.Args[1] == "probe" {
		// One run of the endpoint collectors on this machine, printed as JSON: what an endpoint
		// agent would report. For support and CI.
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer cancel()
		s := osCollectors().sample(ctx, getenv("ENDPOINT_DNS_PROBE", "example.com"))
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(s)
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "doctor" {
		// Checks everything an agent needs and says what to fix. Exit status 1 when something
		// failed. Reads the same settings the agent does.
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		if os.Getenv("CONTROL_URL") == "" && len(os.Args) > 2 {
			os.Setenv("CONTROL_URL", os.Args[2])
		}
		os.Exit(printDoctor(func(l string) { fmt.Println(l) }, doctor(ctx, os.Getenv)))
	}
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		// For the container's HEALTHCHECK: succeeds when the running agent has reached the control
		// plane in the last three minutes.
		if err := healthcheck(getenv("SPOOL_DIR", "spool"), 3*time.Minute); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) > 1 && (os.Args[1] == "--version" || os.Args[1] == "version") {
		fmt.Println("vantageprobe-agent", version, runtime.GOOS+"/"+runtime.GOARCH)
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "trace" {
		// vantageprobe-agent trace <target>: the built-in prober and mtr side by side, from the network this process runs in.
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		code := runTraceCommand(ctx, os.Args[2:], os.Stdout)
		cancel()
		os.Exit(code)
	}
	if len(os.Args) > 1 && os.Args[1] == "diagnose" {
		// vantageprobe-agent diagnose: what this machine's connection looks like to the endpoint agent. Reads and prints, sends nothing.
		fmt.Print(runDiagnose(context.Background()))
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "whatsent" {
		// vantageprobe-agent whatsent: one sample, as it would be sent. Sends nothing.
		fmt.Print(runWhatSent(context.Background()))
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "endpoint" {
		// vantageprobe-agent endpoint --control-url https://... --enroll-token enr_...   (the same as
		// AGENT_MODE=endpoint with the two variables)
		if err := applyEndpointArgs(os.Args[2:]); err != nil {
			fmt.Fprintln(os.Stderr, "vantageprobe-agent endpoint:", err)
			os.Exit(2)
		}
		os.Setenv("AGENT_MODE", "endpoint")
	}
	if getenv("AGENT_MODE", "") == "endpoint" {
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		setupTrust(filepath.Join(os.TempDir(), "vantageprobe-endpoint"))
		logProxy()
		if err := runEndpointMode(ctx); err != nil {
			log.Fatal(err)
		}
		return
	}
	a, err := newAgent()
	if err != nil {
		log.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	log.Printf("agent %s starting; control plane %s", version, a.controlURL)
	setupIsolation(getenv, netRawHeld)
	if t, ok := http.DefaultTransport.(*http.Transport); ok {
		t.MaxIdleConnsPerHost = 8            // it talks to the control plane on several at once; Go keeps two, and would open the others anew every time
		t.IdleConnTimeout = 50 * time.Second // before a load balancer or the control plane closes them (often after 60), just when one is used
	}
	setupTrust(a.spoolDir)
	logProxy()
	startEcho(ctx)
	a.Run(ctx)
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

// runOnce runs one attempt of a check. Secrets kept in another system are fetched first and removed
// from the result afterwards.
func (a *Agent) runOnce(ctx context.Context, j Job) runOutput {
	if len(j.Check.ExternalSecrets) == 0 {
		ctx, stop := a.liveSteps(ctx, j, nil)
		defer stop()
		return a.runAttempt(ctx, j)
	}
	vals, err := resolveExternalSecrets(ctx, j.Check.ExternalSecrets)
	if err != nil {
		return failed(err)
	}
	j.Check = withSecretValues(j.Check, vals)
	secrets := make([]string, 0, len(vals))
	for _, v := range vals {
		secrets = append(secrets, v)
	}
	ctx, stop := a.liveSteps(ctx, j, secrets)
	defer stop()
	return scrubOutput(a.runAttempt(ctx, j), vals)
}

// liveSteps streams the steps of an API check to the person watching it (from the start for an on-demand run, once the page is opened for a scheduled one), as the browser check does from its fixture.
// Other runs get the context back unchanged and a stop that does nothing.
func (a *Agent) liveSteps(ctx context.Context, j Job, secrets []string) (context.Context, func()) {
	if j.Check.Type != "api" {
		return ctx, func() {}
	}
	dir, err := os.MkdirTemp("", "vantageprobe-live-")
	if err != nil {
		return ctx, func() {}
	}
	var stop func()
	if j.Live {
		stop = a.streamLive(ctx, j.JobID, dir, "Getting ready", time.Second)
	} else {
		stop = a.watchViewer(ctx, j.JobID, dir, "Getting ready", 3*time.Second)
	}
	return withLiveBoard(ctx, &liveBoard{dir: dir, secrets: secrets}), func() {
		stop()
		_ = os.RemoveAll(dir)
	}
}

func (a *Agent) runAttempt(ctx context.Context, j Job) runOutput {
	var out runOutput
	if len(j.Check.MissingVars) > 0 {
		return failed(fmt.Errorf("variable %s is not defined for this team (add it under Variables)", strings.Join(j.Check.MissingVars, ", ")))
	}
	if len(j.Check.MissingSecrets) > 0 {
		return failed(fmt.Errorf("secret %s is not defined for this team (add it in Settings, Secrets)", strings.Join(j.Check.MissingSecrets, ", ")))
	}
	if err := refuseLoopback(ctx, j.Check, realNetProbe()); err != nil {
		return failed(err)
	}
	if err := refuseNotAllowed(ctx, j.Check, realNetProbe()); err != nil {
		return failed(err)
	}
	if err := refuseDenied(ctx, j.Check, realNetProbe()); err != nil {
		return failed(err)
	}
	network := startNetwork(j.Check) // measured while the check runs
	ctx, reached := withRemote(ctx)
	switch j.Check.Type {
	case "http":
		out = runHTTP(ctx, j.Check)
	case "tcp":
		out = runTCP(ctx, j.Check)
	case "dns":
		out = runDNS(ctx, j.Check)
	case "ssl":
		out = runSSL(ctx, j.Check)
	case "bgp":
		out = runBGP(ctx, j.Check)
	case "api":
		out = runAPI(ctx, j.Check)
	case "ping":
		out = runPing(ctx, j.Check)
	case "traceroute":
		out = runTraceroute(ctx, j.Check)
	case "smtp":
		out = runSMTP(ctx, j.Check)
	case "ftp":
		out = runFTP(ctx, j.Check)
	case "sip":
		out = runSIP(ctx, j.Check)
	case "snmp":
		out = runSNMP(ctx, j.Check)
	case "perf":
		out = runPerf(ctx, j.Check)
	case "a2a":
		out = runA2A(ctx, j.Check)
	case "ssh":
		out = runSSH(ctx, j.Check)
	case "ntp":
		out = runNTP(ctx, j.Check)
	case "udp":
		out = runUDP(ctx, j.Check)
	case "websocket":
		out = runWebSocket(ctx, j.Check)
	case "grpc":
		out = runGRPC(ctx, j.Check)
	case "domain":
		out = runDomain(ctx, j.Check)
	case "postgres":
		out = runPostgres(ctx, j.Check)
	case "mysql":
		out = runMySQL(ctx, j.Check)
	case "redis":
		out = runRedis(ctx, j.Check)
	case "mongodb":
		out = runMongo(ctx, j.Check)
	case "browser":
		out = a.runBrowser(ctx, j)
	default:
		out.Result = Result{Status: "failed", Error: fmt.Sprintf("unsupported check type %q", j.Check.Type)}
	}
	return network.finish(withRemoteAddr(out, *reached))
}

// withRemoteAddr adds the address the check's connection reached to its result as remote_addr, unless the check said it itself.
func withRemoteAddr(out runOutput, at string) runOutput {
	if at == "" {
		return out
	}
	data := map[string]any{}
	if len(out.Result.Data) > 0 && json.Unmarshal(out.Result.Data, &data) != nil {
		return out // not an object: leave it alone
	}
	if _, ok := data["remote_addr"]; ok {
		return out
	}
	data["remote_addr"] = at
	out.Result.Data = mustJSON(data)
	return out
}

// runWithRetries re-runs a failed check up to `retries` more times so a single blip is not reported
// as an outage.
// It returns the last result and how many attempts failed before it.
func (a *Agent) runWithRetries(ctx context.Context, j Job) (runOutput, int) {
	attempts := 1 + clampInt(cfgInt(j.Check.Config, "retries", 0), 0, 5)
	delay := time.Duration(clampInt(cfgInt(j.Check.Config, "retry_delay_seconds", 5), 0, 120)) * time.Second
	var out runOutput
	used := 0
	for i := 0; i < attempts; i++ {
		used = i
		out = a.runOnce(ctx, j)
		// a run that used up the whole time limit leaves none for another try
		if out.Result.Status == "passed" || ctx.Err() != nil || out.Result.RawStatus == "timedOut" || i == attempts-1 {
			break
		}
		log.Printf("job %d %s failed (%s); retrying %d/%d", j.JobID, j.Check.Slug, out.Result.Error, i+1, attempts-1)
		select {
		case <-ctx.Done():
		case <-time.After(delay):
		}
	}
	return out, used
}
