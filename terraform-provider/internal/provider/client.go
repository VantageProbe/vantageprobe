package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Client talks to the VantageProbe control plane's team API (/api/v1/org) with a team API token.
type Client struct {
	base  string
	token string
	http  *http.Client
}

// NotFound is returned when the control plane answers 404, so a resource deleted outside Terraform can be dropped from state.
type NotFound struct{ What string }

func (e NotFound) Error() string { return e.What + " not found" }

func NewClient(base, token string) *Client {
	return &Client{base: strings.TrimRight(base, "/") + "/api/v1/org", token: token, http: &http.Client{Timeout: 30 * time.Second}}
}

func (c *Client) do(ctx context.Context, method, path string, in, out any) error {
	var body io.Reader
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/json")
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	switch {
	case res.StatusCode == http.StatusNotFound:
		return NotFound{What: method + " " + path}
	case res.StatusCode >= 400:
		var e struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(data, &e)
		if e.Error == "" {
			e.Error = strings.TrimSpace(string(data))
			if len(e.Error) > 200 {
				e.Error = e.Error[:200]
			}
		}
		return fmt.Errorf("%s %s: HTTP %d: %s", method, path, res.StatusCode, e.Error)
	}
	if out != nil && len(data) > 0 {
		return json.Unmarshal(data, out)
	}
	return nil
}

// ---- checks ----

type Check struct {
	ID              string         `json:"id,omitempty"`
	Name            string         `json:"name"`
	Slug            string         `json:"slug,omitempty"`
	Type            string         `json:"type"`
	Target          string         `json:"target"`
	IntervalSeconds int64          `json:"interval_seconds"`
	TimeoutSeconds  int64          `json:"timeout_seconds"`
	Enabled         bool           `json:"enabled"`
	Group           string         `json:"group"`
	Tags            []string       `json:"tags"`
	Environment     *string        `json:"environment,omitempty"`
	AllAgents       *bool          `json:"all_agents,omitempty"`
	Config          map[string]any `json:"config,omitempty"`
}

func (c *Client) CreateCheck(ctx context.Context, in Check) (string, error) {
	var out struct {
		ID string `json:"id"`
	}
	err := c.do(ctx, "POST", "/checks", in, &out)
	return out.ID, err
}
func (c *Client) UpdateCheck(ctx context.Context, id string, in Check) error {
	return c.do(ctx, "PUT", "/checks/"+url.PathEscape(id), in, nil)
}
func (c *Client) GetCheck(ctx context.Context, id string) (*Check, error) {
	var out Check
	if err := c.do(ctx, "GET", "/checks/"+url.PathEscape(id), nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}
func (c *Client) DeleteCheck(ctx context.Context, id string) error {
	return c.do(ctx, "DELETE", "/checks/"+url.PathEscape(id), nil, nil)
}
func (c *Client) ListChecks(ctx context.Context, tag string) ([]Check, error) {
	var out struct {
		Checks []Check `json:"checks"`
	}
	p := "/checks"
	if tag != "" {
		p += "?tag=" + url.QueryEscape(tag)
	}
	return out.Checks, c.do(ctx, "GET", p, nil, &out)
}

// ---- variables and environments ----

type variablesDoc struct {
	Environments []struct {
		Name string `json:"name"`
	} `json:"environments"`
	Variables []struct {
		Name      string            `json:"name"`
		Default   *string           `json:"default"`
		Overrides map[string]string `json:"overrides"`
	} `json:"variables"`
}

func (c *Client) variables(ctx context.Context) (*variablesDoc, error) {
	var d variablesDoc
	return &d, c.do(ctx, "GET", "/variables", nil, &d)
}

// GetVariable returns the value of a variable in an environment ("" = the default value).
func (c *Client) GetVariable(ctx context.Context, name, env string) (string, error) {
	d, err := c.variables(ctx)
	if err != nil {
		return "", err
	}
	for _, v := range d.Variables {
		if v.Name != name {
			continue
		}
		if env == "" && v.Default != nil {
			return *v.Default, nil
		}
		if val, ok := v.Overrides[env]; ok && env != "" {
			return val, nil
		}
	}
	return "", NotFound{What: "variable " + name}
}
func (c *Client) SetVariable(ctx context.Context, name, env, value string) error {
	body := map[string]any{"value": value}
	if env != "" {
		body["environment"] = env
	}
	return c.do(ctx, "PUT", "/variables/"+url.PathEscape(name), body, nil)
}
func (c *Client) DeleteVariable(ctx context.Context, name, env string) error {
	p := "/variables/" + url.PathEscape(name)
	if env != "" {
		p += "?environment=" + url.QueryEscape(env)
	}
	return c.do(ctx, "DELETE", p, nil, nil)
}
func (c *Client) EnvironmentExists(ctx context.Context, name string) (bool, error) {
	d, err := c.variables(ctx)
	if err != nil {
		return false, err
	}
	for _, e := range d.Environments {
		if e.Name == name {
			return true, nil
		}
	}
	return false, nil
}
func (c *Client) CreateEnvironment(ctx context.Context, name string) error {
	return c.do(ctx, "POST", "/environments", map[string]string{"name": name}, nil)
}
func (c *Client) DeleteEnvironment(ctx context.Context, name string) error {
	return c.do(ctx, "DELETE", "/environments/"+url.PathEscape(name), nil, nil)
}

// ---- endpoint tests ----

type EndpointTest struct {
	ID              string  `json:"id,omitempty"`
	Name            string  `json:"name"`
	Type            string  `json:"type"`
	Target          string  `json:"target"`
	IntervalSeconds int64   `json:"interval_seconds"`
	AlertPct        float64 `json:"alert_pct"`
}

func (c *Client) CreateEndpointTest(ctx context.Context, in EndpointTest) (string, error) {
	var out struct {
		ID string `json:"id"`
	}
	err := c.do(ctx, "POST", "/endpoint-tests", in, &out)
	return out.ID, err
}
func (c *Client) GetEndpointTest(ctx context.Context, id string) (*EndpointTest, error) {
	var out struct {
		Tests []EndpointTest `json:"tests"`
	}
	if err := c.do(ctx, "GET", "/endpoint-tests", nil, &out); err != nil {
		return nil, err
	}
	for i := range out.Tests {
		if out.Tests[i].ID == id {
			return &out.Tests[i], nil
		}
	}
	return nil, NotFound{What: "endpoint test " + id}
}
func (c *Client) DeleteEndpointTest(ctx context.Context, id string) error {
	return c.do(ctx, "DELETE", "/endpoint-tests/"+url.PathEscape(id), nil, nil)
}

// ---- generic helpers for the resources that are plain JSON documents ----

func (c *Client) create(ctx context.Context, path string, in any) (string, error) {
	var out struct {
		ID string `json:"id"`
	}
	err := c.do(ctx, "POST", path, in, &out)
	return out.ID, err
}
func (c *Client) put(ctx context.Context, path string, in any) error {
	return c.do(ctx, "PUT", path, in, nil)
}
func (c *Client) get(ctx context.Context, path string, out any) error {
	return c.do(ctx, "GET", path, nil, out)
}
func (c *Client) remove(ctx context.Context, path string) error {
	err := c.do(ctx, "DELETE", path, nil, nil)
	var nf NotFound
	if errors.As(err, &nf) {
		return nil
	}
	return err
}
func isNotFound(err error) bool { var nf NotFound; return errors.As(err, &nf) }
