package main

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func fetch(t *testing.T, provider string, ref map[string]any) (string, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	v, err := resolveExternalSecrets(ctx, map[string]ExternalSecret{"X": {Provider: provider, Reference: ref}})
	return v["X"], err
}

func TestSecretFromFileStaysInTheSecretsDirectory(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("VANTAGEPROBE_SECRETS_DIR", dir)
	os.WriteFile(filepath.Join(dir, "db"), []byte("hunter2\n"), 0o600)
	os.WriteFile(filepath.Join(dir, "creds.json"), []byte(`{"user":"u","password":"p4ss"}`), 0o600)
	outside := t.TempDir()
	os.WriteFile(filepath.Join(outside, "other"), []byte("nope"), 0o600)
	os.Symlink(outside, filepath.Join(dir, "link"))
	if v, err := fetch(t, "file", map[string]any{"path": "db"}); err != nil || v != "hunter2" {
		t.Fatalf("%q %v", v, err)
	}
	if v, err := fetch(t, "file", map[string]any{"path": "creds.json", "json_key": "password"}); err != nil || v != "p4ss" {
		t.Fatalf("%q %v", v, err)
	}
	for _, bad := range []string{"../etc/passwd", "/etc/passwd", "link/other", "missing"} {
		if v, err := fetch(t, "file", map[string]any{"path": bad}); err == nil || v != "" {
			t.Errorf("%s: %q %v", bad, v, err)
		}
	}
}

func TestSecretFromEnvironmentOnlyReadsItsOwnPrefix(t *testing.T) {
	t.Setenv("VANTAGEPROBE_EXT_DB_PASSWORD", "s3")
	t.Setenv("AGENT_TOKEN", "agent-token-value")
	if v, err := fetch(t, "env", map[string]any{"variable": "db_password"}); err != nil || v != "s3" {
		t.Fatalf("%q %v", v, err)
	}
	if v, err := fetch(t, "env", map[string]any{"variable": "AGENT_TOKEN"}); err == nil || v != "" {
		t.Fatalf("the agent's own token must not be readable: %q %v", v, err)
	}
}

func TestSecretFromVault(t *testing.T) {
	var logins int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/auth/approle/login":
			logins++
			var b map[string]string
			json.NewDecoder(r.Body).Decode(&b)
			if b["role_id"] != "role" || b["secret_id"] != "sid" {
				w.WriteHeader(403)
				return
			}
			w.Write([]byte(`{"auth":{"client_token":"tok-1","lease_duration":3600}}`))
		case r.URL.Path == "/v1/secret/data/app/db" && r.Header.Get("X-Vault-Token") == "tok-1":
			w.Write([]byte(`{"data":{"data":{"password":"vault-pass","user":"u"},"metadata":{"version":3}}}`))
		case r.URL.Path == "/v1/kv1/app/key" && r.Header.Get("X-Vault-Token") == "tok-1":
			w.Write([]byte(`{"data":{"value":"old-style"}}`))
		default:
			w.WriteHeader(404)
			w.Write([]byte(`{"errors":[]}`))
		}
	}))
	defer srv.Close()
	t.Setenv("VAULT_ADDR", srv.URL)
	t.Setenv("VAULT_ROLE_ID", "role")
	t.Setenv("VAULT_SECRET_ID", "sid")
	if v, err := fetch(t, "vault", map[string]any{"path": "app/db", "field": "password"}); err != nil || v != "vault-pass" {
		t.Fatalf("%q %v", v, err)
	}
	if v, err := fetch(t, "vault", map[string]any{"mount": "kv1", "path": "app/key", "kv_version": float64(1)}); err != nil || v != "old-style" {
		t.Fatalf("%q %v", v, err)
	}
	if logins != 1 {
		t.Fatalf("the login token should be reused: %d logins", logins)
	}
	if _, err := fetch(t, "vault", map[string]any{"path": "app/db"}); err == nil || !strings.Contains(err.Error(), "several fields") {
		t.Fatalf("%v", err)
	}
	if _, err := fetch(t, "vault", map[string]any{"path": "missing", "field": "x"}); err == nil || !strings.Contains(err.Error(), "not found") {
		t.Fatalf("%v", err)
	}
	if _, err := fetch(t, "vault", map[string]any{"path": "../sys/seal-status"}); err == nil {
		t.Fatal("a path that climbs out must be refused")
	}
}

func TestSecretFromConjurAndCCP(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/authn/acct/host%2Fmonitor/authenticate" || r.URL.EscapedPath() == "/authn/acct/host%2Fmonitor/authenticate":
			b, _ := io.ReadAll(r.Body)
			if string(b) != "the-api-key" {
				w.WriteHeader(401)
				return
			}
			w.Write([]byte(base64.StdEncoding.EncodeToString([]byte(`{"payload":"x"}`))))
		case strings.HasPrefix(r.URL.EscapedPath(), "/secrets/acct/variable/prod%2Fdb%2Fpassword"):
			if r.Header.Get("Authorization") != `Token token="`+base64.StdEncoding.EncodeToString([]byte(`{"payload":"x"}`))+`"` {
				w.WriteHeader(401)
				return
			}
			w.Write([]byte("conjur-pass"))
		case r.URL.Path == "/AIMWebService/api/Accounts":
			q := r.URL.Query()
			if q.Get("AppID") != "vantageprobe" || q.Get("Safe") != "Monitoring" || q.Get("Object") != "svc-db" {
				w.WriteHeader(404)
				return
			}
			w.Write([]byte(`{"Content":"ccp-pass","UserName":"svc","Address":"db.example.com"}`))
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	t.Setenv("CONJUR_URL", srv.URL)
	t.Setenv("CONJUR_ACCOUNT", "acct")
	t.Setenv("CONJUR_AUTHN_LOGIN", "host/monitor")
	t.Setenv("CONJUR_AUTHN_API_KEY", "the-api-key")
	if v, err := fetch(t, "conjur", map[string]any{"variable_id": "prod/db/password"}); err != nil || v != "conjur-pass" {
		t.Fatalf("%q %v", v, err)
	}
	t.Setenv("CCP_URL", srv.URL)
	ref := map[string]any{"app_id": "vantageprobe", "safe": "Monitoring", "object": "svc-db"}
	if v, err := fetch(t, "cyberark_ccp", ref); err != nil || v != "ccp-pass" {
		t.Fatalf("%q %v", v, err)
	}
	ref["field"] = "UserName"
	if v, err := fetch(t, "cyberark_ccp", ref); err != nil || v != "svc" {
		t.Fatalf("%q %v", v, err)
	}
}

// The worked example from the AWS Signature Version 4 test suite ("get-vanilla").
func TestSigV4KnownAnswer(t *testing.T) {
	req, _ := http.NewRequest("GET", "https://example.amazonaws.com/", nil)
	signV4(req, nil, awsCreds{key: "AKIDEXAMPLE", secret: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY"}, "us-east-1", "service", time.Date(2015, 8, 30, 12, 36, 0, 0, time.UTC))
	want := "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"
	if got := req.Header.Get("Authorization"); got != want {
		t.Fatalf("\n got %s\nwant %s", got, want)
	}
}

func TestSecretFromAWS(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		if r.Header.Get("X-Amz-Target") != "secretsmanager.GetSecretValue" || !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 Credential=AKIATEST/") ||
			!strings.Contains(r.Header.Get("Authorization"), "/eu-west-1/secretsmanager/aws4_request") || r.Header.Get("X-Amz-Security-Token") != "session" {
			w.WriteHeader(403)
			return
		}
		var q map[string]string
		json.Unmarshal(b, &q)
		if q["SecretId"] != "prod/db" {
			w.WriteHeader(400)
			w.Write([]byte(`{"__type":"ResourceNotFoundException"}`))
			return
		}
		w.Write([]byte(`{"SecretString":"{\"password\":\"aws-pass\"}"}`))
	}))
	defer srv.Close()
	t.Setenv("AWS_ENDPOINT_URL_SECRETS_MANAGER", srv.URL)
	t.Setenv("AWS_ACCESS_KEY_ID", "AKIATEST")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "secret")
	t.Setenv("AWS_SESSION_TOKEN", "session")
	if v, err := fetch(t, "aws", map[string]any{"secret_id": "prod/db", "region": "eu-west-1", "json_key": "password"}); err != nil || v != "aws-pass" {
		t.Fatalf("%q %v", v, err)
	}
	if _, err := fetch(t, "aws", map[string]any{"secret_id": "nope", "region": "eu-west-1"}); err == nil {
		t.Fatal("an unknown secret must fail")
	}
	if _, err := fetch(t, "aws", map[string]any{"secret_id": "prod/db", "region": "evil.example.com/"}); err == nil {
		t.Fatal("a region is not a place to put a host")
	}
}

func TestSecretFromAzure(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/tenant-1/oauth2/v2.0/token":
			r.ParseForm()
			if r.Form.Get("client_id") != "client" || r.Form.Get("client_secret") != "shh" || r.Form.Get("scope") != "https://vault.azure.net/.default" {
				w.WriteHeader(401)
				return
			}
			w.Write([]byte(`{"access_token":"az-token"}`))
		case r.URL.Path == "/secrets/db-password/v2" && r.Header.Get("Authorization") == "Bearer az-token":
			w.Write([]byte(`{"value":"azure-pass"}`))
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	t.Setenv("AZURE_AUTHORITY_HOST", srv.URL)
	t.Setenv("AZURE_KEYVAULT_ENDPOINT", srv.URL)
	t.Setenv("AZURE_TENANT_ID", "tenant-1")
	t.Setenv("AZURE_CLIENT_ID", "client")
	t.Setenv("AZURE_CLIENT_SECRET", "shh")
	if v, err := fetch(t, "azure", map[string]any{"vault": "myvault", "name": "db-password", "version": "v2"}); err != nil || v != "azure-pass" {
		t.Fatalf("%q %v", v, err)
	}
	t.Setenv("AZURE_KEYVAULT_ENDPOINT", "")
	if _, err := fetch(t, "azure", map[string]any{"vault": "evil.example.com#", "name": "x"}); err == nil {
		t.Fatal("a vault is a name, not a host")
	}
}

func TestSecretFromGCP(t *testing.T) {
	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	der, _ := x509.MarshalPKCS8PrivateKey(key)
	pemKey := string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/token":
			r.ParseForm()
			parts := strings.Split(r.Form.Get("assertion"), ".")
			if len(parts) != 3 {
				w.WriteHeader(400)
				return
			}
			sig, _ := base64.RawURLEncoding.DecodeString(parts[2])
			h := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
			if rsa.VerifyPKCS1v15(&key.PublicKey, crypto.SHA256, h[:], sig) != nil {
				w.WriteHeader(401)
				return
			}
			w.Write([]byte(`{"access_token":"g-token"}`))
		case r.URL.Path == "/v1/projects/p1/secrets/db/versions/latest:access" && r.Header.Get("Authorization") == "Bearer g-token":
			w.Write([]byte(`{"payload":{"data":"` + base64.StdEncoding.EncodeToString([]byte("gcp-pass")) + `"}}`))
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	f := filepath.Join(t.TempDir(), "key.json")
	kj, _ := json.Marshal(map[string]string{"type": "service_account", "client_email": "svc@p1.iam.gserviceaccount.com", "private_key": pemKey, "token_uri": srv.URL + "/token"})
	os.WriteFile(f, kj, 0o600)
	t.Setenv("GOOGLE_APPLICATION_CREDENTIALS", f)
	t.Setenv("GCP_SECRETMANAGER_ENDPOINT", srv.URL)
	if v, err := fetch(t, "gcp", map[string]any{"project": "p1", "secret": "db"}); err != nil || v != "gcp-pass" {
		t.Fatalf("%q %v", v, err)
	}
	if _, err := fetch(t, "gcp", map[string]any{"project": "p1/../x", "secret": "db"}); err == nil {
		t.Fatal("ids are plain names")
	}
}

func TestExternalSecretsReachTheCheckAndLeaveNoTrace(t *testing.T) {
	t.Setenv("VANTAGEPROBE_EXT_API_TOKEN", "tok-9f8e7d6c")
	var seen string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = strings.TrimPrefix(r.URL.Path, "/")
		w.WriteHeader(500)
		io.WriteString(w, "bad token "+seen+" for "+url.QueryEscape(seen))
	}))
	defer srv.Close()
	a := &Agent{}
	j := Job{JobID: 1, Check: Check{
		Type: "http", Target: srv.URL + "/{{secret.API_TOKEN}}", Slug: "x",
		Config:          map[string]any{"note": "token {{secret.API_TOKEN}}"},
		ExternalSecrets: map[string]ExternalSecret{"API_TOKEN": {Provider: "env", Reference: map[string]any{"variable": "API_TOKEN"}}},
	}}
	out := a.runOnce(context.Background(), j)
	if seen != "tok-9f8e7d6c" {
		t.Fatalf("the check did not use the fetched value: %q", seen)
	}
	all := out.Result.Error + string(out.Result.Data) + string(out.Result.Requests)
	if strings.Contains(all, "tok-9f8e7d6c") {
		t.Fatalf("the secret leaked into the result: %s", all)
	}
	if !strings.Contains(all, "***") {
		t.Fatalf("expected the echoed token to be replaced: %s", all)
	}
	// the config the control plane sent still holds the placeholder
	if j.Check.Config["note"] != "token {{secret.API_TOKEN}}" || !strings.Contains(j.Check.Target, "{{secret.API_TOKEN}}") {
		t.Fatal("the original config was changed")
	}
	// an unreachable store fails the run and names the secret, not a value
	j.Check.ExternalSecrets = map[string]ExternalSecret{"API_TOKEN": {Provider: "env", Reference: map[string]any{"variable": "NOPE"}}}
	out = a.runOnce(context.Background(), j)
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "API_TOKEN") || !strings.Contains(out.Result.Error, "NOPE") {
		t.Fatalf("%+v", out.Result)
	}
}

func TestBrowserTestsDoNotInheritTheAgentsCredentials(t *testing.T) {
	t.Setenv("AGENT_TOKEN", "a")
	t.Setenv("VAULT_TOKEN", "v")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "k")
	t.Setenv("PATH_KEEP_ME", "yes")
	env := strings.Join(subprocessEnv(), "\n")
	for _, bad := range []string{"AGENT_TOKEN=", "VAULT_TOKEN=", "AWS_SECRET_ACCESS_KEY="} {
		if strings.Contains(env, bad) {
			t.Errorf("%s is passed to subprocesses", bad)
		}
	}
	if !strings.Contains(env, "PATH_KEEP_ME=yes") {
		t.Error("ordinary variables must still pass")
	}
}
