package main

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// line is a slow one: every 64 KB of an archive take as long as pause says, given how many bytes went before them.
type line struct {
	*office
	pause func(sent int) time.Duration
}

func (l line) RoundTrip(r *http.Request) (*http.Response, error) {
	if strings.HasSuffix(r.URL.Path, "/artifacts") {
		r.Body = &slowBody{ReadCloser: r.Body, ctx: r.Context(), pause: l.pause}
	}
	return l.office.RoundTrip(r)
}

type slowBody struct {
	io.ReadCloser
	ctx       context.Context
	pause     func(int) time.Duration
	sent, may int
}

func (b *slowBody) Read(p []byte) (int, error) {
	if b.may == b.sent {
		if !sleepCtx(b.ctx, b.pause(b.sent)) {
			return 0, b.ctx.Err()
		}
		b.may += 64 << 10
	}
	n, err := b.ReadCloser.Read(p[:min(len(p), b.may-b.sent)])
	b.sent += n
	return n, err
}

func TestResultsDoNotWaitForEvidence(t *testing.T) {
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		a.api.Transport = line{cp, func(int) time.Duration { return 10 * time.Second }} // 64 KB in ten seconds
		video := strings.Repeat("v", 5<<20)
		go a.deliver(t.Context(), Result{JobID: 1, Status: "failed"}, archive(t, video))
		time.Sleep(time.Second)
		for job := range int64(60) {
			handedIn := time.Since(cp.began)
			a.finished(t, 2+job)
			time.Sleep(10 * time.Second)
			if at, here := cp.has()[2+job]; !here || at != handedIn {
				t.Fatalf("job %d arrived %s after it had finished (%v)", 2+job, at-handedIn, here)
			}
		}
		if len(cp.archives()) != 0 {
			t.Fatal("the video should still be on its way")
		}
		time.Sleep(5 * time.Minute)
		if cp.archives()[1] != video { // it took more than ten minutes, and something moved all the time
			t.Error("the video did not arrive")
		}
	})
}

func TestAnUploadThatStandsStillIsGivenUp(t *testing.T) {
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		tries := 0
		a.api.Transport = line{cp, func(sent int) time.Duration {
			if sent == 0 {
				tries++
			}
			if sent > 0 && tries == 1 {
				return time.Hour
			}
			return time.Second
		}}
		began := time.Now()
		a.deliver(t.Context(), Result{JobID: 1, Status: "failed"}, archive(t, strings.Repeat("v", 200<<10)))
		if d := time.Since(began); d != maxStill+time.Second {
			t.Errorf("it was given up after %s, want %s", d, maxStill+time.Second)
		}
		if n := len(a.inSpool(".evidence")); n != 1 {
			t.Fatalf("%d archives wait, want 1", n)
		}
		time.Sleep(time.Minute)
		if len(cp.archives()) != 1 || len(a.inSpool("*")) != 0 {
			t.Errorf("the second try should have been the last: %v", a.inSpool("*"))
		}
	})
}

func TestWhatBecomesOfEvidenceThatIsRefused(t *testing.T) {
	for name, tc := range map[string]struct {
		code int
		body string
		kept bool
	}{
		"too large for the control plane":      {413, `{"error":"evidence is larger than 200 MB"}`, false},
		"too large for a proxy":                {413, "<h1>Request Entity Too Large</h1>", false},
		"its run is not there any more":        {404, `{"error":"run not found (post the result first)"}`, false},
		"it is damaged":                        {400, `{"error":"not a gzip archive"}`, false},
		"nothing behind the proxy":             {404, "default backend - 404", true},
		"the object store does not take it":    {502, `{"error":"the evidence store is not reachable"}`, true},
		"the control plane is being restarted": {503, "<h1>Service Unavailable</h1>", true},
		"the token has just been replaced":     {401, `{"error":"unauthorized"}`, true},
	} {
		t.Run(name, func(t *testing.T) {
			withOffice(t, func(t *testing.T, a *Agent, cp *office) {
				cp.set(func(l letter) (*http.Response, error) {
					if strings.HasSuffix(l.path, "/artifacts") {
						return says(tc.code, tc.body)
					}
					return nil, nil
				})
				a.deliver(t.Context(), Result{JobID: 5, Status: "failed"}, archive(t, "video"))
				time.Sleep(12 * time.Hour)
				if n := len(a.inSpool(".evidence")); (n == 1) != tc.kept {
					t.Fatalf("%d archives wait", n)
				}
				tries := len(cp.letters("/results/5/artifacts"))
				if !tc.kept {
					if tries != 1 {
						t.Errorf("it was tried %d times", tries)
					}
					return
				}
				if tries < 20 || tries > 60 {
					t.Errorf("%d tries in half a day", tries)
				}
				cp.set(nil)
				time.Sleep(45 * time.Minute)
				if cp.archives()[5] != "video" || len(a.inSpool("*")) != 0 {
					t.Errorf("it has not arrived; still here: %v", a.inSpool("*"))
				}
			})
		})
	}
}

func TestEvidenceNobodyTakesIsGivenUpAfterADay(t *testing.T) {
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		cp.set(func(l letter) (*http.Response, error) {
			if strings.HasSuffix(l.path, "/artifacts") {
				return says(502, "")
			}
			return nil, nil
		})
		a.deliver(t.Context(), Result{JobID: 5, Status: "failed"}, archive(t, "video"))
		time.Sleep(23 * time.Hour)
		if n := len(a.inSpool(".evidence")); n != 1 {
			t.Errorf("%d archives wait after 23 hours, want 1", n)
		}
		time.Sleep(2 * time.Hour)
		if n := len(a.inSpool("*")); n != 0 {
			t.Errorf("%d archives wait after 25 hours, want none", n)
		}
	})
}

func TestEvidenceWaitsForTheControlPlane(t *testing.T) {
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		cp.set(func(l letter) (*http.Response, error) {
			if strings.HasSuffix(l.path, "/artifacts") {
				return nil, errCut
			}
			return nil, nil
		})
		for job := range int64(5) {
			a.deliver(t.Context(), Result{JobID: 1 + job, Status: "failed"}, archive(t, fmt.Sprint("video ", 1+job)))
		}
		cp.set(func(letter) (*http.Response, error) { return nil, errNoWay })
		a.finished(t, 6)
		time.Sleep(time.Hour)
		before := len(cp.all())
		time.Sleep(6 * time.Hour)
		for _, l := range cp.all()[before:] {
			if l.path != "/results/batch" {
				t.Fatalf("%s: while there is no way to the control plane, the results look for one", l.path)
			}
		}
		cp.set(nil)
		time.Sleep(2 * time.Minute)
		if n := len(cp.archives()); n != 5 {
			t.Errorf("%d of 5 archives have arrived two minutes after the outage", n)
		}
		var order []string
		for _, l := range cp.all() {
			if strings.HasSuffix(l.path, "/artifacts") && l.at > time.Hour {
				order = append(order, l.body)
			}
		}
		if want := []string{"video 5", "video 4", "video 3", "video 2", "video 1"}; !slices.Equal(order, want) {
			t.Errorf("they arrived as %v, want the newest first", order)
		}
	})
}

func TestTheOldestEvidenceMakesRoom(t *testing.T) {
	dir := t.TempDir()
	put := func(name string, size int) string {
		f := filepath.Join(dir, name)
		if err := os.WriteFile(f, make([]byte, size), 0o600); err != nil {
			t.Fatal(err)
		}
		return f
	}
	put("1-300.evidence", 40)
	put("2-100.evidence", 40)
	put("3-200.tar.gz", 40) // whose result waits, too
	put("3-200.json", 40)
	put("4-50.json", 40)
	left := func() string {
		var names []string
		for _, f := range glob(dir, "*") {
			names = append(names, filepath.Base(f))
		}
		return strings.Join(names, " ")
	}
	fresh := put("5-400.evidence", 40)
	for _, step := range []struct {
		max  int64
		want string
	}{
		{160, "1-300.evidence 2-100.evidence 3-200.json 3-200.tar.gz 4-50.json 5-400.evidence"},
		{130, "1-300.evidence 3-200.json 3-200.tar.gz 4-50.json 5-400.evidence"},
		{80, "1-300.evidence 3-200.json 4-50.json 5-400.evidence"},
		{40, "3-200.json 4-50.json 5-400.evidence"},
	} {
		if err := makeRoomForEvidence(dir, fresh, step.max); err != nil {
			t.Fatal(err)
		}
		if got := left(); got != step.want {
			t.Errorf("with %d bytes there are %s, want %s", step.max, got, step.want)
		}
	}
	if err := makeRoomForEvidence(dir, fresh, 39); err == nil || left() != "3-200.json 4-50.json 5-400.evidence" {
		t.Errorf("one that is larger than all that may wait has no room to make: %v, %s", err, left())
	}
}

func TestOnlyAControlPlaneWithoutDirectUploadsIsNotAskedAgain(t *testing.T) {
	for name, tc := range map[string]struct {
		code int
		body string
		asks int
	}{
		"it does not know the question":    {404, `{"message":"Route POST:/x not found","error":"Not Found","statusCode":404}`, 1},
		"it has no object store":           {200, `{"direct":false}`, 1},
		"its run is not there":             {404, `{"error":"run not found (post the result first)"}`, 3},
		"a proxy with nothing behind it":   {404, "default backend - 404", 3},
		"the object store cannot be asked": {502, `{"error":"the evidence store is not reachable"}`, 3},
		"the files are too large unpacked": {413, `{"error":"evidence is larger than 200 MB"}`, 3},
		"something else has gone wrong":    {500, `{"error":"internal error"}`, 3},
	} {
		t.Run(name, func(t *testing.T) {
			withOffice(t, func(t *testing.T, a *Agent, cp *office) {
				a.noDirectUntil.Store(0)
				cp.set(func(l letter) (*http.Response, error) {
					if strings.HasSuffix(l.path, "/plan") {
						return says(tc.code, tc.body)
					}
					return nil, nil
				})
				asks := func() (n int) {
					for job := range 9 {
						n += len(cp.letters(fmt.Sprintf("/results/%d/artifacts/plan", job)))
					}
					return n
				}
				for job := range int64(3) {
					a.deliver(t.Context(), Result{JobID: 1 + job, Status: "failed"}, realArchive(t))
				}
				if n := asks(); n != tc.asks || len(cp.archives()) != 3 {
					t.Errorf("it asked %d times for 3 archives, want %d; %d arrived", n, tc.asks, len(cp.archives()))
				}
				time.Sleep(11 * time.Minute)
				a.deliver(t.Context(), Result{JobID: 4, Status: "failed"}, realArchive(t))
				if n := asks(); n != tc.asks+1 {
					t.Errorf("later it did not ask again: %d", n)
				}
			})
		})
	}
}

// realArchive is one with a file in it.
func realArchive(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "video.webm"), []byte("video"), 0o644); err != nil {
		t.Fatal(err)
	}
	f, err := tarGzDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	return f
}
