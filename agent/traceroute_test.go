package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const sampleMTR = `{"report":{"mtr":{"src":"probe","dst":"8.8.8.8"},"hubs":[
 {"count":1,"host":"192.168.1.1","Loss%":0.0,"Snt":10,"Last":1.1,"Avg":1.2,"Best":0.9,"Wrst":2.0,"StDev":0.3},
 {"count":2,"host":"???","Loss%":100.0,"Snt":10,"Last":0.0,"Avg":0.0,"Best":0.0,"Wrst":0.0,"StDev":0.0},
 {"count":3,"host":"12.122.1.5","Loss%":40.0,"Snt":10,"Last":9.5,"Avg":9.1,"Best":8.0,"Wrst":14.2,"StDev":1.8},
 {"count":4,"host":"8.8.8.8","Loss%":0.0,"Snt":10,"Last":15.5,"Avg":15.1,"Best":14.0,"Wrst":19.2,"StDev":1.1}]}}`

func TestParseMTR(t *testing.T) {
	hops, err := parseMTR([]byte(sampleMTR))
	if err != nil {
		t.Fatal(err)
	}
	if len(hops) != 4 || hops[0].IP == nil || *hops[0].IP != "192.168.1.1" {
		t.Fatalf("hops: %+v", hops)
	}
	if hops[1].IP != nil {
		t.Fatalf("a hop that never answered must have no IP, got %v", *hops[1].IP)
	}
	if hops[2].LossPct != 40 || hops[2].AvgMs != 9.1 || hops[2].WorstMs != 14.2 || hops[2].Sent != 10 {
		t.Fatalf("hop 3: %+v", hops[2])
	}
	if _, err := parseMTR([]byte(`{"report":{"hubs":[]}}`)); err == nil {
		t.Fatal("empty hop list should be an error")
	}
	if _, err := parseMTR([]byte(`not json`)); err == nil {
		t.Fatal("garbage should be an error")
	}
}

func fakeMTR(t *testing.T, body string) (bin, argsFile string) {
	t.Helper()
	dir := t.TempDir()
	argsFile = filepath.Join(dir, "args")
	bin = filepath.Join(dir, "mtr")
	script := "#!/bin/sh\nprintf '%s ' \"$@\" > '" + argsFile + "'\ncat <<'EOF'\n" + body + "\nEOF\n"
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return bin, argsFile
}

func TestRunTracerouteWithFakeMTR(t *testing.T) {
	bin, argsFile := fakeMTR(t, sampleMTR)
	t.Setenv("MTR_BIN", bin)

	out := runTraceroute(context.Background(), Check{Type: "traceroute", Target: "8.8.8.8", Config: map[string]any{"cycles": float64(12)}})
	if out.Result.Status != "passed" {
		t.Fatalf("result: %+v", out.Result)
	}
	var data struct {
		Hops []Hop `json:"hops"`
	}
	if err := json.Unmarshal(out.Result.Data, &data); err != nil || len(data.Hops) != 4 {
		t.Fatalf("data: %s (%v)", out.Result.Data, err)
	}
	args, _ := os.ReadFile(argsFile)
	if got := strings.TrimSpace(string(args)); got != "-n -j -c 12 -o LSNBAWVJMXI 8.8.8.8" {
		t.Fatalf("icmp args: %q", got)
	}

	runTraceroute(context.Background(), Check{Type: "traceroute", Target: "db.example", Config: map[string]any{"protocol": "tcp", "port": float64(5432), "flows": float64(1)}})
	args, _ = os.ReadFile(argsFile)
	if got := strings.TrimSpace(string(args)); got != "-n -j -c 10 -o LSNBAWVJMXI -T -P 5432 db.example" {
		t.Fatalf("tcp args: %q", got)
	}

	runTraceroute(context.Background(), Check{Type: "traceroute", Target: "10.0.0.9", Config: map[string]any{"protocol": "sctp", "port": float64(33434), "max_ttl": float64(12)}})
	args, _ = os.ReadFile(argsFile)
	if got := strings.TrimSpace(string(args)); got != "-n -j -c 10 -o LSNBAWVJMXI --sctp -P 33434 -m 12 10.0.0.9" {
		t.Fatalf("sctp args: %q", got)
	}
	out = runTraceroute(context.Background(), Check{Type: "traceroute", Target: "8.8.8.8"})
	var more struct {
		ResolvedIP string `json:"resolved_ip"`
	}
	if err := json.Unmarshal(out.Result.Data, &more); err != nil || more.ResolvedIP != "8.8.8.8" {
		t.Fatalf("an address target is its own resolved address: %s (%v)", out.Result.Data, err)
	}
}

func TestRunTracerouteErrors(t *testing.T) {
	t.Setenv("MTR_BIN", "/nonexistent/mtr")
	if out := runTraceroute(context.Background(), Check{Target: "8.8.8.8"}); out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "not installed") {
		t.Fatalf("missing binary: %+v", out.Result)
	}
	bin, _ := fakeMTR(t, "oops this is not json")
	t.Setenv("MTR_BIN", bin)
	if out := runTraceroute(context.Background(), Check{Target: "8.8.8.8"}); out.Result.Status != "failed" {
		t.Fatalf("garbage output should fail: %+v", out.Result)
	}
	if out := runTraceroute(context.Background(), Check{Target: "x", Config: map[string]any{"protocol": "carrier-pigeon"}}); out.Result.Status != "failed" {
		t.Fatalf("bad protocol should fail: %+v", out.Result)
	}

	// Real mtr 0.95 prints a resolve failure to stderr and exits 0 with empty stdout.
	dir := t.TempDir()
	unresolvable := filepath.Join(dir, "mtr")
	if err := os.WriteFile(unresolvable, []byte("#!/bin/sh\necho 'mtr: Failed to resolve host: nope.invalid: Name or service not known' >&2\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("MTR_BIN", unresolvable)
	if out := runTraceroute(context.Background(), Check{Target: "nope.invalid"}); out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "Failed to resolve host") {
		t.Fatalf("unresolvable host should report mtr's message: %+v", out.Result)
	}
}

func mustGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "user.email=t@t", "-c", "user.name=t", "-c", "init.defaultBranch=main"}, args...)...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %s", args, out)
	}
	return strings.TrimSpace(string(out))
}

func TestSyncTests(t *testing.T) {
	origin := t.TempDir()
	mustGit(t, origin, "init", "-q")
	os.WriteFile(filepath.Join(origin, "a.spec.ts"), []byte("v1"), 0o644)
	mustGit(t, origin, "add", ".")
	mustGit(t, origin, "commit", "-qm", "one")
	url := "file://" + origin

	dest := filepath.Join(t.TempDir(), "tests")
	ctx := context.Background()
	c1, changed, err := syncTests(ctx, dest, url, "main")
	if err != nil || !changed || c1 == "" {
		t.Fatalf("first sync: %q %v %v", c1, changed, err)
	}
	if b, _ := os.ReadFile(filepath.Join(dest, "a.spec.ts")); string(b) != "v1" {
		t.Fatalf("cloned content: %q", b)
	}
	if _, changed, err = syncTests(ctx, dest, url, "main"); err != nil || changed {
		t.Fatalf("no-op sync: changed=%v err=%v", changed, err)
	}

	os.WriteFile(filepath.Join(origin, "a.spec.ts"), []byte("v2"), 0o644)
	os.WriteFile(filepath.Join(origin, "b.spec.ts"), []byte("new"), 0o644)
	mustGit(t, origin, "add", ".")
	mustGit(t, origin, "commit", "-qm", "two")
	c2, changed, err := syncTests(ctx, dest, url, "main")
	if err != nil || !changed || c2 == c1 {
		t.Fatalf("update sync: %q->%q %v %v", c1, c2, changed, err)
	}
	if b, _ := os.ReadFile(filepath.Join(dest, "a.spec.ts")); string(b) != "v2" {
		t.Fatalf("updated content: %q", b)
	}
	// local edits on an agent are overwritten: the repo is the source of truth
	os.WriteFile(filepath.Join(dest, "a.spec.ts"), []byte("hand edit"), 0o644)
	if _, _, err = syncTests(ctx, dest, url, "main"); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(dest, "a.spec.ts")); string(b) != "v2" {
		t.Fatalf("hand edit should be reset, got %q", b)
	}

	stray := t.TempDir()
	os.WriteFile(filepath.Join(stray, "keep.txt"), []byte("x"), 0o644)
	if _, _, err = syncTests(ctx, stray, url, "main"); err == nil || !strings.Contains(err.Error(), "not a git checkout") {
		t.Fatalf("non-empty non-git dir must be refused, got %v", err)
	}
	if _, _, err = syncTests(ctx, filepath.Join(t.TempDir(), "x"), "file:///nonexistent/repo", "main"); err == nil {
		t.Fatal("bad url must error")
	}
}

func TestParseMTRJitterAndDestinationJitter(t *testing.T) {
	raw := `{"report":{"hubs":[
	  {"count":1,"host":"10.0.0.1","Loss%":0,"Snt":10,"Last":1.0,"Avg":1.1,"Best":0.9,"Wrst":2.0,"StDev":0.3,"Javg":0.2,"Jmax":0.9},
	  {"count":2,"host":"???","Loss%":100,"Snt":10,"Last":0,"Avg":0,"Best":0,"Wrst":0,"StDev":0,"Javg":0,"Jmax":0},
	  {"count":3,"host":"203.0.113.9","Loss%":0,"Snt":10,"Last":20,"Avg":21,"Best":19,"Wrst":30,"StDev":3.1,"Javg":4.5,"Jmax":11.2}]}}`
	hops, err := parseMTR([]byte(raw))
	if err != nil || len(hops) != 3 || hops[0].JitterMs != 0.2 || hops[2].JitterMs != 4.5 || hops[2].JitterMaxMs != 11.2 {
		t.Fatalf("%+v %v", hops, err)
	}
	if j := destinationJitter(hops); j == nil || *j != 4.5 {
		t.Fatalf("the destination is the last hop that answered: %v", j)
	}
	if destinationJitter(hops[1:2]) != nil {
		t.Fatal("no answering hop, no jitter")
	}
}

// Against the real mtr, when it is installed: the jitter columns must come back and parse.
func TestMeasurePathWithRealMTR(t *testing.T) {
	if _, err := exec.LookPath("mtr"); err != nil {
		t.Skip("mtr is not installed")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	hops, err := measurePath(ctx, "127.0.0.1", "icmp", -1, 5)
	if err != nil || len(hops) == 0 {
		t.Skipf("mtr could not measure here: %v", err)
	}
	last := hops[len(hops)-1]
	if last.IP == nil || *last.IP != "127.0.0.1" || last.Sent != 5 || last.AvgMs <= 0 || last.JitterMs < 0 || last.JitterMaxMs < last.JitterMs {
		t.Fatalf("%+v", last)
	}
}
