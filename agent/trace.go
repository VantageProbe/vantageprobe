package main

import (
	"crypto/rand"
	"encoding/hex"
)

// W3C Trace Context (traceparent): "00-<trace id>-<parent span id>-01". With it on a check, the
// services that receive its requests
// continue the same trace, so a slow or failed run can be opened in the team's tracing tool by its
// trace id.
func randHex(n int) string {
	b := make([]byte, n)
	for {
		_, _ = rand.Read(b)
		for _, x := range b {
			if x != 0 { // an all-zero id is invalid
				return hex.EncodeToString(b)
			}
		}
	}
}

func newTraceID() string { return randHex(16) }

// traceparent for one request of the run: the same trace, a new span.
func traceparent(traceID string) string { return "00-" + traceID + "-" + randHex(8) + "-01" }
