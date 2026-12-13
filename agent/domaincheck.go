package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

// A domain check reads the registration of a domain over RDAP (the registries' own JSON service,
// which replaced WHOIS) and fails when it
// expires within warn_days or has already expired. RDAP servers are found through the IANA
// bootstrap file (cached for a day); `rdap_server`
// points at one directly, for a private registry or a lab. Public registry data is the only thing
// it reads, and it goes through the agent's
// own proxy settings like every other web request.

const ianaDNSBootstrap = "https://data.iana.org/rdap/dns.json"

var (
	bootMu    sync.Mutex
	bootCache map[string]string // tld -> RDAP base URL
	bootAt    time.Time
	bootURL   = ianaDNSBootstrap
)

type rdapBootstrap struct {
	Services [][][]string `json:"services"`
}

func rdapBase(ctx context.Context, client *http.Client, domain string) (string, error) {
	tld := domain[strings.LastIndex(domain, ".")+1:]
	bootMu.Lock()
	defer bootMu.Unlock()
	if bootCache == nil || time.Since(bootAt) > 24*time.Hour {
		req, _ := http.NewRequestWithContext(ctx, "GET", bootURL, nil)
		resp, err := client.Do(req)
		if err != nil {
			return "", fmt.Errorf("could not read the RDAP service list: %w", err)
		}
		defer resp.Body.Close()
		var b rdapBootstrap
		if resp.StatusCode != 200 || json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&b) != nil {
			return "", fmt.Errorf("could not read the RDAP service list (HTTP %d)", resp.StatusCode)
		}
		m := map[string]string{}
		for _, s := range b.Services {
			if len(s) != 2 || len(s[1]) == 0 {
				continue
			}
			for _, t := range s[0] {
				m[strings.ToLower(t)] = s[1][0]
			}
		}
		bootCache, bootAt = m, time.Now()
	}
	base, ok := bootCache[strings.ToLower(tld)]
	if !ok {
		return "", fmt.Errorf("the .%s registry does not offer RDAP, so its expiry date cannot be read", tld)
	}
	return base, nil
}

type rdapDomain struct {
	Events []struct {
		Action string `json:"eventAction"`
		Date   string `json:"eventDate"`
	} `json:"events"`
	Status      []string `json:"status"`
	Nameservers []struct {
		Name string `json:"ldhName"`
	} `json:"nameservers"`
	Entities []struct {
		Roles      []string `json:"roles"`
		VCardArray []any    `json:"vcardArray"`
	} `json:"entities"`
}

func registrarName(d rdapDomain) string {
	for _, e := range d.Entities {
		for _, r := range e.Roles {
			if r != "registrar" || len(e.VCardArray) < 2 {
				continue
			}
			props, _ := e.VCardArray[1].([]any)
			for _, p := range props {
				if a, _ := p.([]any); len(a) >= 4 && a[0] == "fn" {
					if s, ok := a[3].(string); ok {
						return s
					}
				}
			}
		}
	}
	return ""
}

func runDomain(ctx context.Context, c Check) runOutput {
	domain := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(c.Target), "."))
	if domain == "" || !strings.Contains(domain, ".") || strings.ContainsAny(domain, "/ :") {
		return failed(fmt.Errorf("the target must be a domain name such as example.com"))
	}
	warn := clampInt(cfgInt(c.Config, "warn_days", 30), 0, 3650)
	steps := map[string]int64{}
	client := &http.Client{Timeout: 20 * time.Second}
	base := strings.TrimRight(cfgString(c.Config, "rdap_server", ""), "/")
	t0 := time.Now()
	if base == "" {
		var err error
		if base, err = rdapBase(ctx, client, domain); err != nil {
			return failed(err)
		}
	}
	base = strings.TrimRight(base, "/")
	steps["find the registry"] = ms(time.Since(t0))
	t1 := time.Now()
	req, _ := http.NewRequestWithContext(ctx, "GET", base+"/domain/"+domain, nil)
	req.Header.Set("Accept", "application/rdap+json, application/json")
	resp, err := client.Do(req)
	if err != nil {
		return failed(fmt.Errorf("the registry's RDAP service did not answer: %w", err))
	}
	defer resp.Body.Close()
	steps["ask the registry"] = ms(time.Since(t1))
	if resp.StatusCode == 404 {
		return failed(fmt.Errorf("%s is not registered (the registry has no record of it)", domain))
	}
	if resp.StatusCode != 200 {
		return failed(fmt.Errorf("the registry's RDAP service answered HTTP %d", resp.StatusCode))
	}
	var d rdapDomain
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&d); err != nil {
		return failed(fmt.Errorf("could not read the registry's answer: %w", err))
	}
	data := map[string]any{"domain": domain, "warn_days": warn, "registrar": registrarName(d), "status": d.Status}
	var ns []string
	for _, n := range d.Nameservers {
		ns = append(ns, strings.ToLower(n.Name))
	}
	data["nameservers"] = ns
	var expires time.Time
	for _, e := range d.Events {
		t, err := time.Parse(time.RFC3339, e.Date)
		if err != nil {
			continue
		}
		switch e.Action {
		case "expiration":
			expires = t
		case "registration":
			data["registered_at"] = t.UTC().Format(time.RFC3339)
		case "last changed":
			data["last_changed"] = t.UTC().Format(time.RFC3339)
		}
	}
	out := func(status, msg string) runOutput {
		return runOutput{Result: Result{Status: status, Error: msg, Steps: steps, Data: mustJSON(data)}}
	}
	if expires.IsZero() {
		return out("failed", "the registry does not publish an expiration date for "+domain+" over RDAP")
	}
	days := int(time.Until(expires).Hours() / 24)
	if time.Until(expires) < 0 {
		days = -int(time.Since(expires).Hours()/24) - 1
	}
	data["expires_at"] = expires.UTC().Format(time.RFC3339)
	data["days_left"] = days
	switch {
	case time.Until(expires) < 0:
		return out("failed", fmt.Sprintf("%s expired on %s", domain, expires.UTC().Format("2006-01-02")))
	case days < warn:
		return out("failed", fmt.Sprintf("%s expires in %d day%s (%s), inside the %d-day warning", domain, days, plural(days), expires.UTC().Format("2006-01-02"), warn))
	}
	for _, s := range d.Status {
		if strings.Contains(strings.ToLower(s), "pending delete") || strings.Contains(strings.ToLower(s), "redemption") {
			return out("failed", fmt.Sprintf("%s is in a deletion state (%s)", domain, s))
		}
	}
	return out("passed", "")
}

func plural(n int) string {
	if n == 1 {
		return ""
	}
	return "s"
}
