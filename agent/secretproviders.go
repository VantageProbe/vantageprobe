package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// Secrets kept outside VantageProbe. A team secret can name a provider and a reference instead of
// holding a value: the control plane hands the agent that pair, the agent fetches the value at run
// time with credentials of its own, uses it for the run, and removes it from the result. VantageProbe
// never stores or sees the value.
//
// Where a request goes is decided by the agent's environment, never by the reference: a reference
// names a secret, not a server, so a person who can edit references cannot point the agent's
// credentials at a host of their choosing.

// ExternalSecret is what the control plane sends for one {{secret.NAME}}.
type ExternalSecret struct {
	Provider  string         `json:"provider"`
	Reference map[string]any `json:"reference"`
}

var secretRef = regexp.MustCompile(`\{\{\s*secret\.([A-Za-z][A-Za-z0-9_]{0,63})\s*\}\}`)

// providerFetch returns the secret's value.
type providerFetch func(ctx context.Context, ref map[string]any) (string, error)

var secretProviders = map[string]providerFetch{
	"file":         fetchFile,
	"env":          fetchEnv,
	"vault":        fetchVault,
	"conjur":       fetchConjur,
	"cyberark_ccp": fetchCCP,
	"aws":          fetchAWS,
	"azure":        fetchAzure,
	"gcp":          fetchGCP,
}

// resolveExternalSecrets fetches every secret the run needs. A failure names the secret and the
// provider, never a value.
func resolveExternalSecrets(ctx context.Context, want map[string]ExternalSecret) (map[string]string, error) {
	names := make([]string, 0, len(want))
	for n := range want {
		names = append(names, n)
	}
	sort.Strings(names)
	out := map[string]string{}
	for _, n := range names {
		s := want[n]
		fetch, ok := secretProviders[s.Provider]
		if !ok {
			return nil, fmt.Errorf("secret %s uses the provider %q, which this agent does not know (update the agent)", n, s.Provider)
		}
		v, err := fetch(ctx, s.Reference)
		if err != nil {
			return nil, fmt.Errorf("secret %s could not be fetched from %s: %w", n, providerLabel(s.Provider), err)
		}
		if v == "" {
			return nil, fmt.Errorf("secret %s is empty in %s", n, providerLabel(s.Provider))
		}
		out[strings.ToUpper(n)] = v
	}
	return out, nil
}

func providerLabel(p string) string {
	switch p {
	case "vault":
		return "HashiCorp Vault"
	case "conjur":
		return "CyberArk Conjur"
	case "cyberark_ccp":
		return "CyberArk Central Credential Provider"
	case "aws":
		return "AWS Secrets Manager"
	case "azure":
		return "Azure Key Vault"
	case "gcp":
		return "Google Secret Manager"
	case "file":
		return "a file"
	case "env":
		return "the agent's environment"
	}
	return p
}

// withSecretValues puts fetched values into the check: {{secret.NAME}} in the target and config,
// and VANTAGEPROBE_SECRET_NAME in the environment for browser tests.
func withSecretValues(c Check, vals map[string]string) Check {
	sub := func(s string) string {
		return secretRef.ReplaceAllStringFunc(s, func(m string) string {
			name := strings.ToUpper(secretRef.FindStringSubmatch(m)[1])
			if v, ok := vals[name]; ok {
				return v
			}
			return m
		})
	}
	var walk func(v any) any
	walk = func(v any) any {
		switch x := v.(type) {
		case string:
			return sub(x)
		case []any:
			o := make([]any, len(x))
			for i, e := range x {
				o[i] = walk(e)
			}
			return o
		case map[string]any:
			o := make(map[string]any, len(x))
			for k, e := range x {
				o[k] = walk(e)
			}
			return o
		}
		return v
	}
	c.Target = sub(c.Target)
	if c.Config != nil {
		c.Config = walk(c.Config).(map[string]any)
	}
	env := make(map[string]string, len(c.Env)+len(vals))
	for k, v := range c.Env {
		env[k] = v
	}
	for n, v := range vals {
		env["VANTAGEPROBE_SECRET_"+n] = v
	}
	c.Env = env
	return c
}

// secretForms are the ways a secret can appear in a file: as is, escaped for JSON, a query string or a path, and as base64 (four alphabets).
func secretForms(v string) []string {
	j, _ := json.Marshal(v)
	b := []byte(v)
	return []string{v, string(j[1 : len(j)-1]), url.QueryEscape(v), url.PathEscape(v),
		base64.StdEncoding.EncodeToString(b), base64.RawStdEncoding.EncodeToString(b),
		base64.URLEncoding.EncodeToString(b), base64.RawURLEncoding.EncodeToString(b)}
}

// scrubOutput replaces every fetched value in a result with ***, in each of its forms (plain, JSON
// escaped, URL escaped), so a response that echoes a token never leaves the agent.
func scrubOutput(out runOutput, vals map[string]string) runOutput {
	var vs []string
	for _, v := range vals {
		if len(v) >= 4 {
			vs = append(vs, v)
		}
	}
	if len(vs) == 0 {
		return out
	}
	sort.Slice(vs, func(i, j int) bool { return len(vs[i]) > len(vs[j]) })
	forms := secretForms
	text := func(s string) string {
		for _, v := range vs {
			for _, f := range forms(v) {
				s = strings.ReplaceAll(s, f, "***")
			}
		}
		return s
	}
	raw := func(b json.RawMessage) json.RawMessage {
		if len(b) == 0 {
			return b
		}
		return json.RawMessage(text(string(b)))
	}
	r := &out.Result
	r.Error = text(r.Error)
	r.Navigation, r.Network, r.Console = raw(r.Navigation), raw(r.Network), raw(r.Console)
	r.Requests, r.Data = raw(r.Requests), raw(r.Data)
	if len(r.Steps) > 0 {
		steps := make(map[string]int64, len(r.Steps))
		for k, v := range r.Steps {
			steps[text(k)] = v
		}
		r.Steps = steps
	}
	if r.late != nil {
		r.late.clean = raw
	}
	return out
}

// ---- helpers shared by the providers ----

func refStr(ref map[string]any, key string) string {
	s, _ := ref[key].(string)
	return strings.TrimSpace(s)
}

var (
	providerClientMu sync.Mutex
	providerClients  = map[string]*http.Client{}
)

// providerHTTP is the client for talking to a secret store: it trusts the extra CA files named in
// the environment and, for stores that ask for it, presents a client certificate.
func providerHTTP(caVars []string, certVar, keyVar string) (*http.Client, error) {
	key := strings.Join(caVars, ",") + "|" + certVar + "|" + keyVar
	providerClientMu.Lock()
	defer providerClientMu.Unlock()
	if c, ok := providerClients[key]; ok {
		return c, nil
	}
	tc := &tls.Config{MinVersion: tls.VersionTLS12}
	pool, _ := x509.SystemCertPool()
	if pool == nil {
		pool = x509.NewCertPool()
	}
	for _, v := range append([]string{"VANTAGEPROBE_SECRETS_CA_FILE"}, caVars...) {
		if p := os.Getenv(v); p != "" {
			pem, err := os.ReadFile(p)
			if err != nil {
				return nil, fmt.Errorf("cannot read %s: %w", v, err)
			}
			pool.AppendCertsFromPEM(pem)
		}
	}
	tc.RootCAs = pool
	if certVar != "" && os.Getenv(certVar) != "" {
		cert, err := tls.LoadX509KeyPair(os.Getenv(certVar), os.Getenv(keyVar))
		if err != nil {
			return nil, fmt.Errorf("cannot load the client certificate: %w", err)
		}
		tc.Certificates = []tls.Certificate{cert}
	}
	c := &http.Client{Timeout: 15 * time.Second, Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, TLSClientConfig: tc}}
	providerClients[key] = c
	return c, nil
}

// doJSON sends a request and returns the body. A non-2xx answer becomes an error that carries the
// store's own message, never the request.
func doJSON(c *http.Client, req *http.Request) ([]byte, error) {
	resp, err := c.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		msg := strings.TrimSpace(string(body))
		if len(msg) > 200 {
			msg = msg[:200]
		}
		switch resp.StatusCode {
		case 401, 403:
			return nil, fmt.Errorf("access refused (HTTP %d): the agent's credentials are wrong or may not read it: %s", resp.StatusCode, msg)
		case 404:
			return nil, fmt.Errorf("not found (HTTP 404): check the reference: %s", msg)
		}
		return nil, fmt.Errorf("HTTP %d: %s", resp.StatusCode, msg)
	}
	return body, nil
}

func envOrFile(name string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	if p := os.Getenv(name + "_FILE"); p != "" {
		if b, err := os.ReadFile(p); err == nil {
			return strings.TrimSpace(string(b))
		}
	}
	return ""
}

// jsonField picks one field out of a secret stored as a JSON object.
func jsonField(value, field string) (string, error) {
	var m map[string]any
	if err := json.Unmarshal([]byte(value), &m); err != nil {
		return "", errors.New("the secret is not a JSON object, so a field cannot be picked")
	}
	v, ok := m[field]
	if !ok {
		return "", fmt.Errorf("the secret has no field %q", field)
	}
	if s, ok := v.(string); ok {
		return s, nil
	}
	b, _ := json.Marshal(v)
	return string(b), nil
}

var safeSegment = regexp.MustCompile(`^[A-Za-z0-9_.@=+:/ -]{1,512}$`)

func safePath(p string) error {
	if !safeSegment.MatchString(p) || strings.Contains(p, "..") || strings.HasPrefix(p, "/") {
		return fmt.Errorf("the reference %q is not a plain path", p)
	}
	return nil
}

// ---- file and environment ----

func fetchFile(_ context.Context, ref map[string]any) (string, error) {
	dir := getenv("VANTAGEPROBE_SECRETS_DIR", "/run/secrets")
	rel := refStr(ref, "path")
	if rel == "" {
		return "", errors.New("the reference has no path")
	}
	if err := safePath(rel); err != nil {
		return "", err
	}
	base, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return "", fmt.Errorf("the agent's secrets directory %s is not available", dir)
	}
	p, err := filepath.EvalSymlinks(filepath.Join(base, rel))
	if err != nil {
		return "", fmt.Errorf("no file %s in the agent's secrets directory", rel)
	}
	if p != base && !strings.HasPrefix(p, base+string(filepath.Separator)) {
		return "", errors.New("the file is outside the agent's secrets directory")
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return "", err
	}
	v := strings.TrimRight(string(b), "\r\n")
	if f := refStr(ref, "json_key"); f != "" {
		return jsonField(v, f)
	}
	return v, nil
}

var envName = regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,63}$`)

// The environment provider reads only VANTAGEPROBE_EXT_<name>, so a reference cannot read the agent's
// own credentials.
func fetchEnv(_ context.Context, ref map[string]any) (string, error) {
	name := strings.ToUpper(refStr(ref, "variable"))
	if !envName.MatchString(name) {
		return "", errors.New("the reference needs a variable name (letters, digits, underscores)")
	}
	v, ok := os.LookupEnv("VANTAGEPROBE_EXT_" + name)
	if !ok {
		return "", fmt.Errorf("the agent has no VANTAGEPROBE_EXT_%s variable", name)
	}
	if f := refStr(ref, "json_key"); f != "" {
		return jsonField(v, f)
	}
	return v, nil
}

// ---- HashiCorp Vault ----

var (
	vaultMu    sync.Mutex
	vaultToken string
	vaultUntil time.Time
)

func vaultAuth(ctx context.Context, c *http.Client, addr string) (string, error) {
	if t := envOrFile("VAULT_TOKEN"); t != "" {
		return t, nil
	}
	vaultMu.Lock()
	defer vaultMu.Unlock()
	if vaultToken != "" && time.Now().Before(vaultUntil) {
		return vaultToken, nil
	}
	var path string
	var body map[string]any
	switch {
	case os.Getenv("VAULT_ROLE_ID") != "":
		mount := getenv("VAULT_APPROLE_MOUNT", "approle")
		path, body = "/v1/auth/"+mount+"/login", map[string]any{"role_id": os.Getenv("VAULT_ROLE_ID"), "secret_id": envOrFile("VAULT_SECRET_ID")}
	case os.Getenv("VAULT_K8S_ROLE") != "":
		jwt, err := os.ReadFile(getenv("VAULT_K8S_TOKEN_FILE", "/var/run/secrets/kubernetes.io/serviceaccount/token"))
		if err != nil {
			return "", fmt.Errorf("cannot read the Kubernetes service account token: %w", err)
		}
		mount := getenv("VAULT_K8S_MOUNT", "kubernetes")
		path, body = "/v1/auth/"+mount+"/login", map[string]any{"role": os.Getenv("VAULT_K8S_ROLE"), "jwt": strings.TrimSpace(string(jwt))}
	default:
		return "", errors.New("the agent has no Vault credentials (set VAULT_TOKEN, or VAULT_ROLE_ID and VAULT_SECRET_ID, or VAULT_K8S_ROLE)")
	}
	b, _ := json.Marshal(body)
	req, _ := http.NewRequestWithContext(ctx, "POST", addr+path, bytes.NewReader(b))
	if ns := os.Getenv("VAULT_NAMESPACE"); ns != "" {
		req.Header.Set("X-Vault-Namespace", ns)
	}
	out, err := doJSON(c, req)
	if err != nil {
		return "", fmt.Errorf("sign-in to Vault failed: %w", err)
	}
	var r struct {
		Auth struct {
			ClientToken string `json:"client_token"`
			Lease       int    `json:"lease_duration"`
		} `json:"auth"`
	}
	if json.Unmarshal(out, &r) != nil || r.Auth.ClientToken == "" {
		return "", errors.New("no token came back from Vault")
	}
	vaultToken = r.Auth.ClientToken
	lease := time.Duration(r.Auth.Lease) * time.Second
	vaultUntil = time.Now().Add(lease - lease/10)
	return vaultToken, nil
}

func fetchVault(ctx context.Context, ref map[string]any) (string, error) {
	addr := strings.TrimRight(os.Getenv("VAULT_ADDR"), "/")
	if addr == "" {
		return "", errors.New("the agent has no VAULT_ADDR")
	}
	path := refStr(ref, "path")
	mount := strings.Trim(refStr(ref, "mount"), "/")
	if mount == "" {
		mount = "secret"
	}
	if err := safePath(path); err != nil {
		return "", err
	}
	if err := safePath(mount); err != nil {
		return "", err
	}
	c, err := providerHTTP([]string{"VAULT_CACERT"}, "VAULT_CLIENT_CERT", "VAULT_CLIENT_KEY")
	if err != nil {
		return "", err
	}
	tok, err := vaultAuth(ctx, c, addr)
	if err != nil {
		return "", err
	}
	kv2 := true
	u := addr + "/v1/" + mount + "/data/" + path
	if v, _ := ref["kv_version"].(float64); v == 1 {
		kv2 = false
		u = addr + "/v1/" + mount + "/" + path
	}
	if ver := refStr(ref, "version"); ver != "" {
		u += "?version=" + url.QueryEscape(ver)
	}
	req, _ := http.NewRequestWithContext(ctx, "GET", u, nil)
	req.Header.Set("X-Vault-Token", tok)
	if ns := os.Getenv("VAULT_NAMESPACE"); ns != "" {
		req.Header.Set("X-Vault-Namespace", ns)
	}
	body, err := doJSON(c, req)
	if err != nil {
		return "", err
	}
	var r struct {
		Data map[string]any `json:"data"`
	}
	if json.Unmarshal(body, &r) != nil {
		return "", errors.New("the Vault answered with something that is not JSON")
	}
	data := r.Data
	if kv2 {
		inner, ok := data["data"].(map[string]any)
		if !ok {
			return "", errors.New("the secret has been deleted or has no data at that version")
		}
		data = inner
	}
	field := refStr(ref, "field")
	if field == "" {
		if len(data) != 1 {
			return "", errors.New("the secret has several fields: name one in the reference")
		}
		for k := range data {
			field = k
		}
	}
	v, ok := data[field]
	if !ok {
		return "", fmt.Errorf("the secret has no field %q", field)
	}
	if s, ok := v.(string); ok {
		return s, nil
	}
	b, _ := json.Marshal(v)
	return string(b), nil
}

// ---- CyberArk Conjur ----

func fetchConjur(ctx context.Context, ref map[string]any) (string, error) {
	base := strings.TrimRight(os.Getenv("CONJUR_URL"), "/")
	account, login := os.Getenv("CONJUR_ACCOUNT"), os.Getenv("CONJUR_AUTHN_LOGIN")
	apiKey := envOrFile("CONJUR_AUTHN_API_KEY")
	if base == "" || account == "" || login == "" || apiKey == "" {
		return "", errors.New("the agent needs CONJUR_URL, CONJUR_ACCOUNT, CONJUR_AUTHN_LOGIN and CONJUR_AUTHN_API_KEY")
	}
	id := refStr(ref, "variable_id")
	if err := safePath(id); err != nil {
		return "", err
	}
	c, err := providerHTTP([]string{"CONJUR_SSL_CERTIFICATE", "CONJUR_CA_FILE"}, "", "")
	if err != nil {
		return "", err
	}
	req, _ := http.NewRequestWithContext(ctx, "POST", base+"/authn/"+url.PathEscape(account)+"/"+url.PathEscape(login)+"/authenticate", strings.NewReader(apiKey))
	req.Header.Set("Accept-Encoding", "base64")
	req.Header.Set("Content-Type", "text/plain")
	tok, err := doJSON(c, req)
	if err != nil {
		return "", fmt.Errorf("sign-in to Conjur failed: %w", err)
	}
	t := strings.TrimSpace(string(tok))
	if strings.HasPrefix(t, "{") { // the server ignored base64: encode it ourselves
		t = base64.StdEncoding.EncodeToString([]byte(t))
	}
	req, _ = http.NewRequestWithContext(ctx, "GET", base+"/secrets/"+url.PathEscape(account)+"/variable/"+url.PathEscape(id), nil)
	req.Header.Set("Authorization", `Token token="`+t+`"`)
	v, err := doJSON(c, req)
	if err != nil {
		return "", err
	}
	return string(v), nil
}

// ---- CyberArk Central Credential Provider ----

func fetchCCP(ctx context.Context, ref map[string]any) (string, error) {
	base := strings.TrimRight(os.Getenv("CCP_URL"), "/")
	if base == "" {
		return "", errors.New("the agent has no CCP_URL")
	}
	appID, safe, object := refStr(ref, "app_id"), refStr(ref, "safe"), refStr(ref, "object")
	if appID == "" || safe == "" || object == "" {
		return "", errors.New("the reference needs app_id, safe and object")
	}
	c, err := providerHTTP([]string{"CCP_CA_FILE"}, "CCP_CLIENT_CERT", "CCP_CLIENT_KEY")
	if err != nil {
		return "", err
	}
	q := url.Values{"AppID": {appID}, "Safe": {safe}, "Object": {object}}
	if f := refStr(ref, "folder"); f != "" {
		q.Set("Folder", f)
	}
	req, _ := http.NewRequestWithContext(ctx, "GET", base+"/"+getenv("CCP_PATH", "AIMWebService")+"/api/Accounts?"+q.Encode(), nil)
	req.Header.Set("Accept", "application/json")
	body, err := doJSON(c, req)
	if err != nil {
		return "", err
	}
	var r map[string]any
	if json.Unmarshal(body, &r) != nil {
		return "", errors.New("the Central Credential Provider answered with something that is not JSON")
	}
	field := refStr(ref, "field")
	if field == "" {
		field = "Content"
	}
	v, ok := r[field].(string)
	if !ok {
		return "", fmt.Errorf("the account has no field %q", field)
	}
	return v, nil
}
