package provider

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestClientAuthErrorsAndNotFound(t *testing.T) {
	var gotAuth, gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		switch {
		case r.URL.Path == "/api/v1/org/checks" && r.Method == "POST":
			var b map[string]any
			_ = json.NewDecoder(r.Body).Decode(&b)
			j, _ := json.Marshal(b)
			gotBody = string(j)
			w.WriteHeader(201)
			_, _ = w.Write([]byte(`{"id":"abc"}`))
		case r.URL.Path == "/api/v1/org/checks/missing":
			w.WriteHeader(404)
			_, _ = w.Write([]byte(`{"error":"not found"}`))
		case r.URL.Path == "/api/v1/org/checks/bad":
			w.WriteHeader(400)
			_, _ = w.Write([]byte(`{"error":"interval too short"}`))
		default:
			w.WriteHeader(500)
		}
	}))
	defer srv.Close()
	c := NewClient(srv.URL+"/", "cs_token")
	ctx := context.Background()

	id, err := c.CreateCheck(ctx, Check{Name: "x", Type: "http", Target: "https://e.com", IntervalSeconds: 60, TimeoutSeconds: 30, Enabled: true, Tags: []string{"a"}, Config: map[string]any{"expected_status": 200}})
	if err != nil || id != "abc" {
		t.Fatalf("create: %v %q", err, id)
	}
	if gotAuth != "Bearer cs_token" {
		t.Fatalf("auth header %q", gotAuth)
	}
	var sent map[string]any
	_ = json.Unmarshal([]byte(gotBody), &sent)
	if sent["interval_seconds"].(float64) != 60 || sent["config"].(map[string]any)["expected_status"].(float64) != 200 || sent["enabled"] != true {
		t.Fatalf("body %s", gotBody)
	}
	var nf NotFound
	if _, err := c.GetCheck(ctx, "missing"); !errors.As(err, &nf) {
		t.Fatalf("404 should be NotFound, got %v", err)
	}
	if err := c.UpdateCheck(ctx, "bad", Check{}); err == nil || !contains(err.Error(), "interval too short") {
		t.Fatalf("server message should surface, got %v", err)
	}
}

func TestVariablesAndEnvironments(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"environments":[{"name":"staging"}],"variables":[{"name":"base","default":"https://a","overrides":{"staging":"https://s"}},{"name":"onlystaging","default":null,"overrides":{"staging":"x"}}]}`))
	}))
	defer srv.Close()
	c := NewClient(srv.URL, "t")
	ctx := context.Background()
	for _, tc := range []struct {
		name, env, want string
		missing         bool
	}{
		{"base", "", "https://a", false}, {"base", "staging", "https://s", false}, {"onlystaging", "staging", "x", false}, {"onlystaging", "", "", true}, {"base", "prod", "", true}, {"nope", "", "", true},
	} {
		got, err := c.GetVariable(ctx, tc.name, tc.env)
		var nf NotFound
		if tc.missing != errors.As(err, &nf) || got != tc.want {
			t.Errorf("%s/%s: got %q err %v", tc.env, tc.name, got, err)
		}
	}
	if ok, _ := c.EnvironmentExists(ctx, "staging"); !ok {
		t.Error("staging should exist")
	}
	if ok, _ := c.EnvironmentExists(ctx, "prod"); ok {
		t.Error("prod should not exist")
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
