package main

import (
	"context"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
)

// A virtual machine can ask its cloud provider where it is: every large provider answers on a
// link-local address that only that machine can reach. The agent
// asks once at start, quickly, and reports the provider and region so the control plane can place
// it on the map without anyone typing coordinates. Off the
// cloud nothing answers, the question times out in under a second, and the agent says nothing about
// it. The request never goes through a proxy.

// CloudPlace is where the provider says this machine runs.
type CloudPlace struct {
	Provider string `json:"provider"`
	Region   string `json:"region"`
	Zone     string `json:"zone,omitempty"`
}

var regionRE = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{1,40}$`)

func metadataBase() string {
	return strings.TrimRight(getenv("CLOUD_METADATA_URL", "http://169.254.169.254"), "/")
}

// metaGet fetches one metadata path, giving up after a short time. The first line of the body is
// the answer.
func metaGet(ctx context.Context, method, path string, headers map[string]string) (string, bool) {
	ctx, cancel := context.WithTimeout(ctx, 700*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, metadataBase()+path, nil)
	if err != nil {
		return "", false
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	client := &http.Client{Transport: &http.Transport{Proxy: nil, DisableKeepAlives: true}}
	resp, err := client.Do(req)
	if err != nil {
		return "", false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024))
		return "", false
	}
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	return strings.TrimSpace(strings.SplitN(string(b), "\n", 2)[0]), true
}

func lastPart(s string) string { return s[strings.LastIndex(s, "/")+1:] }

func clean(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if regionRE.MatchString(s) {
		return s
	}
	return ""
}

// detectCloud asks each provider in parallel and returns the first that answers sensibly, or nil.
func detectCloud(ctx context.Context) *CloudPlace {
	if !cfgEnvBool("AGENT_DETECT_CLOUD", true) {
		return nil
	}
	type probe struct {
		provider string
		run      func() (region, zone string)
	}
	probes := []probe{
		{"aws", func() (string, string) {
			h := map[string]string{}
			if tok, ok := metaGet(ctx, "PUT", "/latest/api/token", map[string]string{"X-aws-ec2-metadata-token-ttl-seconds": "60"}); ok {
				h["X-aws-ec2-metadata-token"] = tok
			}
			r, ok := metaGet(ctx, "GET", "/latest/meta-data/placement/region", h)
			if !ok {
				return "", ""
			}
			z, _ := metaGet(ctx, "GET", "/latest/meta-data/placement/availability-zone", h)
			return r, z
		}},
		{"gcp", func() (string, string) {
			z, ok := metaGet(ctx, "GET", "/computeMetadata/v1/instance/zone", map[string]string{"Metadata-Flavor": "Google"})
			if !ok {
				return "", ""
			}
			z = lastPart(z) // projects/123/zones/us-central1-a
			if i := strings.LastIndex(z, "-"); i > 0 {
				return z[:i], z
			}
			return "", ""
		}},
		{"azure", func() (string, string) {
			r, ok := metaGet(ctx, "GET", "/metadata/instance/compute/location?api-version=2021-02-01&format=text", map[string]string{"Metadata": "true"})
			if !ok {
				return "", ""
			}
			z, _ := metaGet(ctx, "GET", "/metadata/instance/compute/zone?api-version=2021-02-01&format=text", map[string]string{"Metadata": "true"})
			return r, z
		}},
		{"digitalocean", func() (string, string) { r, _ := metaGet(ctx, "GET", "/metadata/v1/region", nil); return r, "" }},
		{"hetzner", func() (string, string) {
			z, ok := metaGet(ctx, "GET", "/hetzner/v1/metadata/availability-zone", nil) // fsn1-dc14
			if !ok {
				return "", ""
			}
			return strings.SplitN(z, "-", 2)[0], z
		}},
	}
	var mu sync.Mutex
	var found *CloudPlace
	var wg sync.WaitGroup
	for _, p := range probes {
		wg.Add(1)
		go func(p probe) {
			defer wg.Done()
			region, zone := p.run()
			if r := clean(region); r != "" {
				mu.Lock()
				if found == nil { // a server that answers every path (a stand-in, a proxy) is believed once
					found = &CloudPlace{Provider: p.provider, Region: r, Zone: clean(zone)}
				}
				mu.Unlock()
			}
		}(p)
	}
	wg.Wait()
	return found
}

func cfgEnvBool(key string, def bool) bool {
	switch strings.ToLower(getenv(key, "")) {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	}
	return def
}

// declaredLocation is what the operator said: AGENT_LOCATION as coordinates ("52.52,13.40") or as a place in words ("Berlin", which the
// control plane turns into coordinates), for machines that are not in a cloud region. AGENT_LOCATION_LABEL is optional and only renames it.
func declaredLocation() map[string]any {
	raw := strings.TrimSpace(getenv("AGENT_LOCATION", ""))
	if raw == "" {
		return nil
	}
	loc := map[string]any{}
	parts := strings.Split(raw, ",")
	lat, lon, ok := 0.0, 0.0, false
	if len(parts) == 2 {
		var e1, e2 error
		lat, e1 = strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
		lon, e2 = strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
		ok = e1 == nil && e2 == nil
	}
	switch {
	case ok && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180:
		loc["lat"], loc["lon"] = lat, lon
	case ok:
		return nil // numbers, but not coordinates
	default:
		if len(raw) > 80 || !strings.ContainsFunc(raw, unicode.IsLetter) {
			return nil // numbers that are not a pair of coordinates are not a place either
		}
		loc["text"] = raw
	}
	if l := strings.TrimSpace(getenv("AGENT_LOCATION_LABEL", "")); l != "" {
		loc["label"] = l
	}
	return loc
}

// whereAmI is what the heartbeat adds: the provider and region (AGENT_PROVIDER and AGENT_REGION
// override what was detected), and declared coordinates.
func whereAmI(ctx context.Context) map[string]any {
	out := map[string]any{}
	place := detectCloud(ctx)
	if p, r := clean(getenv("AGENT_PROVIDER", "")), clean(getenv("AGENT_REGION", "")); p != "" || r != "" {
		if place == nil {
			place = &CloudPlace{}
		}
		if p != "" {
			place.Provider = p
		}
		if r != "" {
			place.Region = r
		}
	}
	if place != nil && place.Provider != "" && place.Region != "" {
		out["cloud"] = place
	}
	if loc := declaredLocation(); loc != nil {
		out["location"] = loc
	}
	return out
}
