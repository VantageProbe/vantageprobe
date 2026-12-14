package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestFallbackData(t *testing.T) {
	if fallbackData(nil) != nil || fallbackData([]json.RawMessage{json.RawMessage(`[]`)}) != nil {
		t.Fatal("no fallbacks should give no data")
	}
	got := fallbackData([]json.RawMessage{
		json.RawMessage(`[{"step":"0010 click","primary":"text=Buy","used":"css=#buy","index":1}]`),
		json.RawMessage(`[{"step":"0020 fill","primary":"label=Email","used":"placeholder=Email","index":1}]`),
	})
	var out struct {
		Items []map[string]any `json:"locator_fallbacks"`
	}
	if err := json.Unmarshal(got, &out); err != nil || len(out.Items) != 2 || out.Items[1]["used"] != "placeholder=Email" {
		t.Fatalf("%s %v", got, err)
	}
}

func TestTestOutputKeepsTheEndAndDropsTerminalColours(t *testing.T) {
	if got := testOutput("\x1b[32m✓\x1b[0m passed\n", ""); got != "✓ passed" {
		t.Fatalf("colours should go: %q", got)
	}
	if got := testOutput("", ""); got != "" {
		t.Fatalf("nothing printed, nothing kept: %q", got)
	}
	both := testOutput("printed", "complained")
	if both != "printed\n\n--- errors ---\ncomplained" {
		t.Fatalf("the error stream is told apart: %q", both)
	}
	long := strings.Repeat("a", maxTestOutput) + "THE END"
	got := testOutput(long, "")
	if !strings.HasSuffix(got, "THE END") || len(got) > maxTestOutput+8 || !strings.HasPrefix(got, "…") {
		t.Fatalf("the last part is kept, marked as cut: len %d", len(got))
	}
}
