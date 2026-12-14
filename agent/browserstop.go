package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"os/exec"
	"strings"
	"time"
)

// browserGrace is the time a browser test is given, after its check's time limit, to end cleanly: Playwright stops the test, the fixture
// takes the failure screenshot and writes the step times, and the trace is saved. The job's own deadline is this much later than the limit,
// so stopping at the limit leaves room for it (see execute).
const browserGrace = 15 * time.Second

// runUntilLimit runs a browser test and, when the check's time limit is reached (the context's deadline less browserGrace) or the run is
// cancelled, interrupts it the way Ctrl-C would instead of killing it, so what the run did is kept. Whatever is still running browserGrace
// later is killed. It reports whether the test was stopped at the limit.
func runUntilLimit(ctx context.Context, cmd *exec.Cmd) (error, bool) {
	ownGroup(cmd)
	if err := cmd.Start(); err != nil {
		return err, false
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	var limit <-chan time.Time
	if dl, ok := ctx.Deadline(); ok {
		t := time.NewTimer(time.Until(dl.Add(-browserGrace)))
		defer t.Stop()
		limit = t.C
	}
	atLimit := false
	select {
	case err := <-done:
		return err, false
	case <-limit:
		atLimit = true
	case <-ctx.Done():
	}
	interruptGroup(cmd)
	select {
	case err := <-done:
		killGroup(cmd) // a browser or worker that outlived Playwright
		return err, atLimit
	case <-time.After(browserGrace - time.Second):
		killGroup(cmd)
		return <-done, atLimit
	}
}

// stoppedAtLimit says why a browser test that was stopped at its check's time limit failed, and where.
func stoppedAtLimit(timeoutS int, step string) string {
	if timeoutS <= 0 {
		timeoutS = 60 // the limit execute uses when the check has none
	}
	s := fmt.Sprintf("stopped at the check's time limit of %ds", timeoutS)
	if step != "" {
		s += fmt.Sprintf(", in step %q", step)
	}
	return s
}

// certFailure finds a request of the run that failed on its certificate and says so in a few words: a page that loads but whose API calls are
// refused for their certificate would otherwise wait for an element that never comes, and fail only on time.
func certFailure(network json.RawMessage) string {
	var n struct {
		Failed []struct {
			URL     string `json:"url"`
			Failure string `json:"failure"`
		} `json:"failed"`
	}
	if len(network) == 0 || json.Unmarshal(network, &n) != nil {
		return ""
	}
	for _, f := range n.Failed {
		up := strings.ToUpper(f.Failure)
		if !strings.Contains(up, "CERT") && !strings.Contains(up, "SSL") && !strings.Contains(up, "TLS") {
			continue
		}
		host := f.URL
		if u, err := url.Parse(f.URL); err == nil && u.Host != "" {
			host = u.Host
		}
		return fmt.Sprintf("a request to %s failed its certificate check (%s)%s", host, strings.TrimSpace(f.Failure), certHint(up))
	}
	return ""
}

func certHint(failure string) string {
	switch {
	case strings.Contains(failure, "AUTHORITY_INVALID"), strings.Contains(failure, "UNKNOWN_ISSUER"), strings.Contains(failure, "UNABLE_TO_GET_ISSUER"):
		return ": the agent does not trust the certificate's issuer; add your CA under Settings, Certificates"
	case strings.Contains(failure, "DATE_INVALID"), strings.Contains(failure, "EXPIRED"):
		return ": the certificate has expired or is not valid yet"
	case strings.Contains(failure, "COMMON_NAME_INVALID"), strings.Contains(failure, "NAME"):
		return ": the certificate is for another name"
	}
	return ""
}
