package main

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
)

// The deployed half of the recorder conformance suite (recorder/test/conformance.mjs). It runs every spec the suite saved and deployed, through the
// agent's own browser runner, and writes what the agent would report (status, error, step timings, which target found each element, groups, the files of
// the evidence) for the suite to inspect. Opt in: AGENT_CONFORMANCE_DIR is the tests folder the suite deployed into, AGENT_CONFORMANCE_MANIFEST lists
// what to run: [{"id","spec","target","env","config"}].
func TestConformanceDeployed(t *testing.T) {
	dir := os.Getenv("AGENT_CONFORMANCE_DIR")
	manifest := os.Getenv("AGENT_CONFORMANCE_MANIFEST")
	if dir == "" || manifest == "" {
		t.Skip("set AGENT_CONFORMANCE_DIR and AGENT_CONFORMANCE_MANIFEST to run the deployed specs of the conformance suite")
	}
	raw, err := os.ReadFile(manifest)
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		ID     string            `json:"id"`
		Spec   string            `json:"spec"`
		Target string            `json:"target"`
		Env    map[string]string `json:"env"`
		Config map[string]any    `json:"config"`
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	a := newTestAgent(t, "http://unused")
	a.testsDir = dir
	type report struct {
		Status string           `json:"status"`
		Error  string           `json:"error"`
		Steps  map[string]int64 `json:"steps"`
		Data   json.RawMessage  `json:"data"`
		Files  []string         `json:"files"`
	}
	out := map[string]report{}
	for i, c := range cases {
		cfg := map[string]any{"spec": c.Spec}
		for k, v := range c.Config {
			cfg[k] = v
		}
		ro := a.runBrowser(context.Background(), Job{JobID: int64(1000 + i), Check: Check{Slug: c.ID, Type: "browser", Target: c.Target, Config: cfg, Env: c.Env}})
		r := report{Status: ro.Result.Status, Error: ro.Result.Error, Steps: ro.Result.Steps, Data: ro.Result.Data}
		if ro.ArtifactPath != "" {
			r.Files = listTarGz(ro.ArtifactPath)
			_ = os.Remove(ro.ArtifactPath)
		}
		out[c.ID] = r
		t.Logf("%s: %s %s", c.ID, r.Status, r.Error)
	}
	b, _ := json.MarshalIndent(out, "", "  ")
	if err := os.WriteFile(filepath.Join(filepath.Dir(manifest), "results.json"), b, 0o644); err != nil {
		t.Fatal(err)
	}
}

func listTarGz(path string) []string {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return nil
	}
	tr := tar.NewReader(gz)
	var names []string
	for {
		h, err := tr.Next()
		if err == io.EOF || err != nil {
			return names
		}
		names = append(names, h.Name)
	}
}
