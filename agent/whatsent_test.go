package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

func TestWhatSentIsTheJSONOfASampleAndHonoursTheUserSwitch(t *testing.T) {
	parse := func() map[string]any {
		var body []string
		for _, l := range strings.Split(runWhatSent(context.Background()), "\n") {
			if !strings.HasPrefix(l, "#") {
				body = append(body, l)
			}
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(strings.Join(body, "\n")), &m); err != nil {
			t.Fatalf("not JSON: %v", err)
		}
		return m
	}
	m := parse()
	if m["sample"] == nil || m["enrollment_device"] == nil {
		t.Fatalf("missing parts: %v", m)
	}
	t.Setenv("ENDPOINT_REPORT_USER", "false")
	dev := parse()["enrollment_device"].(map[string]any)
	if _, ok := dev["username"]; ok {
		t.Errorf("the user name is sent although ENDPOINT_REPORT_USER=false: %v", dev)
	}
}
