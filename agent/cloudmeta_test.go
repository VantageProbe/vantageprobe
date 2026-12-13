package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// metadata stands in for one provider's metadata service: it answers only the paths and headers
// that provider uses, as the real ones do.
func metadata(t *testing.T, provider string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch provider {
		case "aws":
			switch {
			case r.Method == "PUT" && r.URL.Path == "/latest/api/token" && r.Header.Get("X-aws-ec2-metadata-token-ttl-seconds") != "":
				w.Write([]byte("TOKEN123"))
			case r.URL.Path == "/latest/meta-data/placement/region" && r.Header.Get("X-aws-ec2-metadata-token") == "TOKEN123":
				w.Write([]byte("eu-central-1"))
			case r.URL.Path == "/latest/meta-data/placement/availability-zone" && r.Header.Get("X-aws-ec2-metadata-token") == "TOKEN123":
				w.Write([]byte("eu-central-1b"))
			default:
				http.NotFound(w, r)
			}
		case "gcp":
			if r.URL.Path == "/computeMetadata/v1/instance/zone" && r.Header.Get("Metadata-Flavor") == "Google" {
				w.Write([]byte("projects/1234567890/zones/us-central1-a"))
				return
			}
			http.NotFound(w, r)
		case "azure":
			if r.URL.Path == "/metadata/instance/compute/location" && r.Header.Get("Metadata") == "true" && r.URL.Query().Get("api-version") != "" {
				w.Write([]byte("westeurope"))
				return
			}
			if r.URL.Path == "/metadata/instance/compute/zone" && r.Header.Get("Metadata") == "true" {
				w.Write([]byte("2"))
				return
			}
			http.NotFound(w, r)
		case "digitalocean":
			if r.URL.Path == "/metadata/v1/region" {
				w.Write([]byte("nyc3\n"))
				return
			}
			http.NotFound(w, r)
		case "hetzner":
			if r.URL.Path == "/hetzner/v1/metadata/availability-zone" {
				w.Write([]byte("fsn1-dc14"))
				return
			}
			http.NotFound(w, r)
		case "junk":
			w.Write([]byte("<html>A page that answers everything</html>"))
		}
	}))
	t.Cleanup(srv.Close)
	t.Setenv("CLOUD_METADATA_URL", srv.URL)
	return srv
}

func TestDetectCloudKnowsEachProvider(t *testing.T) {
	cases := []struct{ provider, region, zone string }{
		{"aws", "eu-central-1", "eu-central-1b"}, {"gcp", "us-central1", "us-central1-a"}, {"azure", "westeurope", ""},
		{"digitalocean", "nyc3", ""}, {"hetzner", "fsn1", "fsn1-dc14"},
	}
	for _, c := range cases {
		metadata(t, c.provider)
		got := detectCloud(context.Background())
		if got == nil || got.Provider != c.provider || got.Region != c.region || got.Zone != c.zone {
			t.Errorf("%s: %+v", c.provider, got)
		}
	}
}

func TestDetectCloudSaysNothingOffTheCloud(t *testing.T) {
	t.Setenv("CLOUD_METADATA_URL", "http://127.0.0.1:1") // nothing listens
	start := time.Now()
	if got := detectCloud(context.Background()); got != nil {
		t.Fatalf("%+v", got)
	}
	if time.Since(start) > 2*time.Second {
		t.Fatalf("took %v", time.Since(start))
	}
	metadata(t, "junk")
	if got := detectCloud(context.Background()); got != nil {
		t.Fatalf("a page that answers everything is not a region: %+v", got)
	}
}

func TestDetectCloudGivesUpOnASlowService(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { time.Sleep(3 * time.Second) }))
	defer srv.Close()
	t.Setenv("CLOUD_METADATA_URL", srv.URL)
	start := time.Now()
	if got := detectCloud(context.Background()); got != nil || time.Since(start) > 2500*time.Millisecond {
		t.Fatalf("%+v after %v", got, time.Since(start))
	}
}

func TestDetectCloudCanBeSwitchedOff(t *testing.T) {
	metadata(t, "aws")
	t.Setenv("AGENT_DETECT_CLOUD", "false")
	if got := detectCloud(context.Background()); got != nil {
		t.Fatalf("%+v", got)
	}
}

func TestWhereAmIFollowsTheOperator(t *testing.T) {
	t.Setenv("AGENT_DETECT_CLOUD", "false")
	if got := whereAmI(context.Background()); len(got) != 0 {
		t.Fatalf("nothing known, nothing sent: %+v", got)
	}
	t.Setenv("AGENT_PROVIDER", "aws")
	t.Setenv("AGENT_REGION", "ap-southeast-2")
	t.Setenv("AGENT_LOCATION", "52.52, 13.40")
	t.Setenv("AGENT_LOCATION_LABEL", "Berlin office")
	got := whereAmI(context.Background())
	cloud, _ := got["cloud"].(*CloudPlace)
	loc, _ := got["location"].(map[string]any)
	if cloud == nil || cloud.Provider != "aws" || cloud.Region != "ap-southeast-2" || loc["lat"] != 52.52 || loc["lon"] != 13.40 || loc["label"] != "Berlin office" {
		t.Fatalf("%+v", got)
	}
	// the operator's words win over what the machine found
	metadata(t, "gcp")
	t.Setenv("AGENT_DETECT_CLOUD", "true")
	t.Setenv("AGENT_PROVIDER", "")
	t.Setenv("AGENT_REGION", "europe-west3")
	if c, _ := whereAmI(context.Background())["cloud"].(*CloudPlace); c == nil || c.Provider != "gcp" || c.Region != "europe-west3" {
		t.Fatalf("a region without a provider keeps the detected provider: %+v", c)
	}
	for _, bad := range []string{"", "52.52", "95,10", "10,200", "1,2,3"} {
		t.Setenv("AGENT_LOCATION", bad)
		if declaredLocation() != nil {
			t.Errorf("%q should not be a location", bad)
		}
	}
	// a place in words goes to the control plane as it is, which knows the cities; the label stays optional
	t.Setenv("AGENT_LOCATION", " Berlin ")
	t.Setenv("AGENT_LOCATION_LABEL", "")
	if loc := declaredLocation(); loc["text"] != "Berlin" || loc["lat"] != nil || loc["label"] != nil {
		t.Errorf("a city is sent as text: %+v", loc)
	}
	t.Setenv("AGENT_REGION", "not a region!")
	t.Setenv("AGENT_PROVIDER", "")
	if strings.Contains(strings.ToLower(clean("Not A Region!")), " ") {
		t.Fatal("clean keeps spaces")
	}
}
