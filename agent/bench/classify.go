//go:build linux

package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
)

// classify applies the rule the control plane uses to a trace's per-hop loss: loss that is still there further down the path is real, loss
// that goes away is a router limiting the replies it generates. It is here so both probers can be judged by the same rule.
func cmdClassify(args []string) {
	fs := flag.NewFlagSet("classify", flag.ExitOnError)
	file := fs.String("f", "", "trace output: mtr -j, or this tool's trace")
	fs.Parse(args)
	b, err := os.ReadFile(*file)
	if err != nil {
		die("%v", err)
	}
	var doc struct {
		Report struct{ Hubs []hub } `json:"report"`
		Hubs   []hub                `json:"hubs"`
	}
	if json.Unmarshal(b, &doc) != nil {
		die("not a trace")
	}
	hubs := doc.Hubs
	if len(doc.Report.Hubs) > 0 {
		hubs = doc.Report.Hubs
	}
	for i, h := range hubs {
		real := h.Loss
		for _, l := range hubs[i+1:] {
			if l.Loss < real {
				real = l.Loss
			}
		}
		note := ""
		if h.Loss-real >= 10 {
			note = "  <- not real: later hops answer, so this router is limiting its replies"
		}
		fmt.Printf("  hop %d %-12s shows %5.1f%% loss, real %5.1f%%%s\n", h.Count, h.Host, h.Loss, real, note)
	}
}
