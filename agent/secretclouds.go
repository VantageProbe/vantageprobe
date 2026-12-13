package main

import (
	"bytes"
	"context"
	"crypto"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strings"
	"time"
)

// The three cloud secret stores. Each takes its credentials from the place the platform provides
// them (environment, workload identity, instance metadata), as that platform's own tools do.

// ---- AWS Secrets Manager ----

type awsCreds struct{ key, secret, token string }

var awsRegion = regexp.MustCompile(`^[a-z]{2}(-[a-z]+)+-[0-9]{1,2}$`)
var awsSecretID = regexp.MustCompile(`^[A-Za-z0-9/_+=.@:-]+$`)

func sha256hex(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func hmacSHA256(key []byte, s string) []byte {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(s))
	return m.Sum(nil)
}

// signV4 adds an AWS Signature Version 4 Authorization header. The signed headers are the ones
// present on the request (host and x-amz-*, plus content-type when set).
func signV4(req *http.Request, body []byte, c awsCreds, region, service string, now time.Time) {
	amz := now.UTC().Format("20060102T150405Z")
	day := amz[:8]
	req.Header.Set("X-Amz-Date", amz)
	if c.token != "" {
		req.Header.Set("X-Amz-Security-Token", c.token)
	}
	host := req.URL.Host
	hdrs := map[string]string{"host": host}
	for k, v := range req.Header {
		lk := strings.ToLower(k)
		if lk == "content-type" || strings.HasPrefix(lk, "x-amz-") {
			hdrs[lk] = strings.TrimSpace(v[0])
		}
	}
	names := make([]string, 0, len(hdrs))
	for k := range hdrs {
		names = append(names, k)
	}
	sort.Strings(names)
	var canon strings.Builder
	for _, k := range names {
		canon.WriteString(k + ":" + hdrs[k] + "\n")
	}
	signed := strings.Join(names, ";")
	uri := req.URL.EscapedPath()
	if uri == "" {
		uri = "/"
	}
	creq := strings.Join([]string{req.Method, uri, req.URL.RawQuery, canon.String(), signed, sha256hex(body)}, "\n")
	scope := day + "/" + region + "/" + service + "/aws4_request"
	sts := "AWS4-HMAC-SHA256\n" + amz + "\n" + scope + "\n" + sha256hex([]byte(creq))
	k := hmacSHA256([]byte("AWS4"+c.secret), day)
	k = hmacSHA256(k, region)
	k = hmacSHA256(k, service)
	k = hmacSHA256(k, "aws4_request")
	sig := hex.EncodeToString(hmacSHA256(k, sts))
	req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+c.key+"/"+scope+", SignedHeaders="+signed+", Signature="+sig)
}

func awsCredentials(ctx context.Context) (awsCreds, error) {
	if k, s := os.Getenv("AWS_ACCESS_KEY_ID"), os.Getenv("AWS_SECRET_ACCESS_KEY"); k != "" && s != "" {
		return awsCreds{k, s, os.Getenv("AWS_SESSION_TOKEN")}, nil
	}
	hc := &http.Client{Timeout: 5 * time.Second}
	type temp struct {
		AccessKeyID, SecretAccessKey, Token string
	}
	read := func(req *http.Request) (awsCreds, error) {
		b, err := doJSON(hc, req)
		if err != nil {
			return awsCreds{}, err
		}
		var t temp
		if json.Unmarshal(b, &t) != nil || t.AccessKeyID == "" {
			return awsCreds{}, errors.New("the credentials endpoint gave no keys")
		}
		return awsCreds{t.AccessKeyID, t.SecretAccessKey, t.Token}, nil
	}
	// containers (ECS, EKS Pod Identity)
	if rel := os.Getenv("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI"); rel != "" {
		req, _ := http.NewRequestWithContext(ctx, "GET", "http://169.254.170.2"+rel, nil)
		return read(req)
	}
	if full := os.Getenv("AWS_CONTAINER_CREDENTIALS_FULL_URI"); full != "" {
		req, _ := http.NewRequestWithContext(ctx, "GET", full, nil)
		if t := envOrFile("AWS_CONTAINER_AUTHORIZATION_TOKEN"); t != "" {
			req.Header.Set("Authorization", t)
		}
		return read(req)
	}
	// a Kubernetes service account exchanged for a role (IRSA)
	if f, role := os.Getenv("AWS_WEB_IDENTITY_TOKEN_FILE"), os.Getenv("AWS_ROLE_ARN"); f != "" && role != "" {
		tok, err := os.ReadFile(f)
		if err != nil {
			return awsCreds{}, fmt.Errorf("cannot read the web identity token: %w", err)
		}
		endpoint := getenv("AWS_STS_ENDPOINT", "https://sts.amazonaws.com")
		q := url.Values{"Action": {"AssumeRoleWithWebIdentity"}, "Version": {"2011-06-15"}, "RoleArn": {role}, "RoleSessionName": {"vantageprobe"}, "WebIdentityToken": {strings.TrimSpace(string(tok))}}
		req, _ := http.NewRequestWithContext(ctx, "POST", endpoint, strings.NewReader(q.Encode()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.Header.Set("Accept", "application/json")
		b, err := doJSON(hc, req)
		if err != nil {
			return awsCreds{}, fmt.Errorf("assuming the role: %w", err)
		}
		var r struct {
			Response struct {
				Result struct {
					Credentials struct{ AccessKeyId, SecretAccessKey, SessionToken string }
				} `json:"AssumeRoleWithWebIdentityResult"`
			} `json:"AssumeRoleWithWebIdentityResponse"`
		}
		if json.Unmarshal(b, &r) != nil || r.Response.Result.Credentials.AccessKeyId == "" {
			return awsCreds{}, errors.New("the security token service gave no keys")
		}
		c := r.Response.Result.Credentials
		return awsCreds{c.AccessKeyId, c.SecretAccessKey, c.SessionToken}, nil
	}
	// an EC2 instance role (IMDSv2)
	imds := getenv("AWS_EC2_METADATA_SERVICE_ENDPOINT", "http://169.254.169.254")
	treq, _ := http.NewRequestWithContext(ctx, "PUT", imds+"/latest/api/token", nil)
	treq.Header.Set("X-aws-ec2-metadata-token-ttl-seconds", "60")
	tok, err := doJSON(hc, treq)
	if err != nil {
		return awsCreds{}, errors.New("the agent has no AWS credentials (set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or run it with an instance role, an ECS task role or IRSA)")
	}
	lreq, _ := http.NewRequestWithContext(ctx, "GET", imds+"/latest/meta-data/iam/security-credentials/", nil)
	lreq.Header.Set("X-aws-ec2-metadata-token", string(tok))
	role, err := doJSON(hc, lreq)
	if err != nil {
		return awsCreds{}, errors.New("the instance has no IAM role")
	}
	creq, _ := http.NewRequestWithContext(ctx, "GET", imds+"/latest/meta-data/iam/security-credentials/"+strings.TrimSpace(strings.Split(string(role), "\n")[0]), nil)
	creq.Header.Set("X-aws-ec2-metadata-token", string(tok))
	return read(creq)
}

func fetchAWS(ctx context.Context, ref map[string]any) (string, error) {
	id := refStr(ref, "secret_id")
	if len(id) > 2048 || !awsSecretID.MatchString(id) {
		return "", errors.New("the reference needs a secret_id (a name or an ARN)")
	}
	region := refStr(ref, "region")
	if region == "" {
		region = getenv("AWS_REGION", os.Getenv("AWS_DEFAULT_REGION"))
	}
	if !awsRegion.MatchString(region) {
		return "", errors.New("no AWS region: put one in the reference or set AWS_REGION on the agent")
	}
	endpoint := getenv("AWS_ENDPOINT_URL_SECRETS_MANAGER", getenv("AWS_ENDPOINT_URL", ""))
	if endpoint == "" {
		suffix := "amazonaws.com"
		if strings.HasPrefix(region, "cn-") {
			suffix = "amazonaws.com.cn"
		}
		endpoint = "https://secretsmanager." + region + "." + suffix
	}
	creds, err := awsCredentials(ctx)
	if err != nil {
		return "", err
	}
	payload := map[string]string{"SecretId": id}
	if v := refStr(ref, "version_stage"); v != "" {
		payload["VersionStage"] = v
	}
	if v := refStr(ref, "version_id"); v != "" {
		payload["VersionId"] = v
	}
	body, _ := json.Marshal(payload)
	req, _ := http.NewRequestWithContext(ctx, "POST", endpoint+"/", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/x-amz-json-1.1")
	req.Header.Set("X-Amz-Target", "secretsmanager.GetSecretValue")
	signV4(req, body, creds, region, "secretsmanager", time.Now())
	c, err := providerHTTP(nil, "", "")
	if err != nil {
		return "", err
	}
	out, err := doJSON(c, req)
	if err != nil {
		return "", err
	}
	var r struct {
		SecretString string
		SecretBinary string
	}
	if json.Unmarshal(out, &r) != nil {
		return "", errors.New("AWS answered with something that is not JSON")
	}
	v := r.SecretString
	if v == "" && r.SecretBinary != "" {
		b, err := base64.StdEncoding.DecodeString(r.SecretBinary)
		if err != nil {
			return "", errors.New("the binary secret is not valid base64")
		}
		v = string(b)
	}
	if f := refStr(ref, "json_key"); f != "" {
		return jsonField(v, f)
	}
	return v, nil
}

// ---- Azure Key Vault ----

var azureVault = regexp.MustCompile(`^[A-Za-z0-9-]{3,24}$`)
var azureName = regexp.MustCompile(`^[A-Za-z0-9-]{1,127}$`)

func azureToken(ctx context.Context, c *http.Client) (string, error) {
	scope := "https://vault.azure.net/.default"
	authority := strings.TrimRight(getenv("AZURE_AUTHORITY_HOST", "https://login.microsoftonline.com"), "/")
	tenant, client := os.Getenv("AZURE_TENANT_ID"), os.Getenv("AZURE_CLIENT_ID")
	form := url.Values{"grant_type": {"client_credentials"}, "client_id": {client}, "scope": {scope}}
	switch {
	case tenant != "" && client != "" && os.Getenv("AZURE_CLIENT_SECRET") != "":
		form.Set("client_secret", os.Getenv("AZURE_CLIENT_SECRET"))
	case tenant != "" && client != "" && os.Getenv("AZURE_FEDERATED_TOKEN_FILE") != "":
		jwt, err := os.ReadFile(os.Getenv("AZURE_FEDERATED_TOKEN_FILE"))
		if err != nil {
			return "", fmt.Errorf("cannot read the federated token: %w", err)
		}
		form.Set("client_assertion_type", "urn:ietf:params:oauth:client-assertion-type:jwt-bearer")
		form.Set("client_assertion", strings.TrimSpace(string(jwt)))
	default:
		// a managed identity on the VM or container
		q := url.Values{"api-version": {"2018-02-01"}, "resource": {"https://vault.azure.net"}}
		if client != "" {
			q.Set("client_id", client)
		}
		req, _ := http.NewRequestWithContext(ctx, "GET", getenv("AZURE_IMDS_ENDPOINT", "http://169.254.169.254/metadata/identity/oauth2/token")+"?"+q.Encode(), nil)
		req.Header.Set("Metadata", "true")
		b, err := doJSON(&http.Client{Timeout: 5 * time.Second}, req)
		if err != nil {
			return "", errors.New("the agent has no Azure credentials (set AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_CLIENT_SECRET, use workload identity, or run it with a managed identity)")
		}
		return azureAccessToken(b)
	}
	req, _ := http.NewRequestWithContext(ctx, "POST", authority+"/"+url.PathEscape(tenant)+"/oauth2/v2.0/token", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	b, err := doJSON(c, req)
	if err != nil {
		return "", fmt.Errorf("azure sign-in: %w", err)
	}
	return azureAccessToken(b)
}

func azureAccessToken(b []byte) (string, error) {
	var r struct {
		AccessToken string `json:"access_token"`
	}
	if json.Unmarshal(b, &r) != nil || r.AccessToken == "" {
		return "", errors.New("azure gave no access token")
	}
	return r.AccessToken, nil
}

func fetchAzure(ctx context.Context, ref map[string]any) (string, error) {
	name, version := refStr(ref, "name"), refStr(ref, "version")
	if !azureName.MatchString(name) || (version != "" && !azureName.MatchString(version)) {
		return "", errors.New("the reference needs the secret's name (letters, digits, dashes) and optionally its version")
	}
	base := strings.TrimRight(os.Getenv("AZURE_KEYVAULT_ENDPOINT"), "/") // for tests and private clouds with one vault
	if base == "" {
		vault := refStr(ref, "vault")
		if !azureVault.MatchString(vault) {
			return "", errors.New("the reference needs the vault's name")
		}
		base = "https://" + vault + "." + getenv("AZURE_KEYVAULT_DNS_SUFFIX", "vault.azure.net")
	}
	c, err := providerHTTP(nil, "", "")
	if err != nil {
		return "", err
	}
	tok, err := azureToken(ctx, c)
	if err != nil {
		return "", err
	}
	u := base + "/secrets/" + name
	if version != "" {
		u += "/" + version
	}
	req, _ := http.NewRequestWithContext(ctx, "GET", u+"?api-version=7.4", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	b, err := doJSON(c, req)
	if err != nil {
		return "", err
	}
	var r struct {
		Value string `json:"value"`
	}
	if json.Unmarshal(b, &r) != nil {
		return "", errors.New("key vault answered with something that is not JSON")
	}
	if f := refStr(ref, "json_key"); f != "" {
		return jsonField(r.Value, f)
	}
	return r.Value, nil
}

// ---- Google Secret Manager ----

var gcpID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,255}$`)

func gcpToken(ctx context.Context, c *http.Client) (string, error) {
	if p := os.Getenv("GOOGLE_APPLICATION_CREDENTIALS"); p != "" {
		raw, err := os.ReadFile(p)
		if err != nil {
			return "", fmt.Errorf("cannot read GOOGLE_APPLICATION_CREDENTIALS: %w", err)
		}
		var key struct {
			Type, ClientEmail, PrivateKey, TokenURI string `json:"-"`
		}
		var k map[string]string
		if json.Unmarshal(raw, &k) != nil || k["type"] != "service_account" {
			return "", errors.New("GOOGLE_APPLICATION_CREDENTIALS is not a service account key file (other kinds are not supported; use the metadata server)")
		}
		key.ClientEmail, key.PrivateKey, key.TokenURI = k["client_email"], k["private_key"], getenv("GOOGLE_TOKEN_URI", k["token_uri"])
		blk, _ := pem.Decode([]byte(key.PrivateKey))
		if blk == nil {
			return "", errors.New("the service account key has no private key")
		}
		pk, err := x509.ParsePKCS8PrivateKey(blk.Bytes)
		if err != nil {
			return "", errors.New("the service account's private key cannot be read")
		}
		rk, ok := pk.(*rsa.PrivateKey)
		if !ok {
			return "", errors.New("the service account's private key is not RSA")
		}
		b64 := func(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }
		now := time.Now().Unix()
		head := b64([]byte(`{"alg":"RS256","typ":"JWT"}`))
		claims, _ := json.Marshal(map[string]any{"iss": key.ClientEmail, "scope": "https://www.googleapis.com/auth/cloud-platform", "aud": key.TokenURI, "iat": now, "exp": now + 3600})
		signing := head + "." + b64(claims)
		h := sha256.Sum256([]byte(signing))
		sig, err := rsa.SignPKCS1v15(rand.Reader, rk, crypto.SHA256, h[:])
		if err != nil {
			return "", err
		}
		form := url.Values{"grant_type": {"urn:ietf:params:oauth:grant-type:jwt-bearer"}, "assertion": {signing + "." + b64(sig)}}
		req, _ := http.NewRequestWithContext(ctx, "POST", key.TokenURI, strings.NewReader(form.Encode()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		b, err := doJSON(c, req)
		if err != nil {
			return "", fmt.Errorf("sign-in with Google failed: %w", err)
		}
		var r struct {
			AccessToken string `json:"access_token"`
		}
		if json.Unmarshal(b, &r) != nil || r.AccessToken == "" {
			return "", errors.New("no access token came back from Google")
		}
		return r.AccessToken, nil
	}
	host := getenv("GCE_METADATA_HOST", "metadata.google.internal")
	req, _ := http.NewRequestWithContext(ctx, "GET", "http://"+host+"/computeMetadata/v1/instance/service-accounts/default/token", nil)
	req.Header.Set("Metadata-Flavor", "Google")
	b, err := doJSON(&http.Client{Timeout: 5 * time.Second}, req)
	if err != nil {
		return "", errors.New("the agent has no Google credentials (set GOOGLE_APPLICATION_CREDENTIALS to a service account key, or run it on Google Cloud with a service account)")
	}
	var r struct {
		AccessToken string `json:"access_token"`
	}
	if json.Unmarshal(b, &r) != nil || r.AccessToken == "" {
		return "", errors.New("the metadata server gave no token")
	}
	return r.AccessToken, nil
}

func fetchGCP(ctx context.Context, ref map[string]any) (string, error) {
	project, secret, version := refStr(ref, "project"), refStr(ref, "secret"), refStr(ref, "version")
	if version == "" {
		version = "latest"
	}
	if !gcpID.MatchString(project) || !gcpID.MatchString(secret) || !gcpID.MatchString(version) {
		return "", errors.New("the reference needs project and secret (and optionally version)")
	}
	c, err := providerHTTP(nil, "", "")
	if err != nil {
		return "", err
	}
	tok, err := gcpToken(ctx, c)
	if err != nil {
		return "", err
	}
	base := strings.TrimRight(getenv("GCP_SECRETMANAGER_ENDPOINT", "https://secretmanager.googleapis.com"), "/")
	req, _ := http.NewRequestWithContext(ctx, "GET", base+"/v1/projects/"+project+"/secrets/"+secret+"/versions/"+version+":access", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	b, err := doJSON(c, req)
	if err != nil {
		return "", err
	}
	var r struct {
		Payload struct {
			Data string `json:"data"`
		} `json:"payload"`
	}
	if json.Unmarshal(b, &r) != nil {
		return "", errors.New("the Secret Manager answered with something that is not JSON")
	}
	raw, err := base64.StdEncoding.DecodeString(r.Payload.Data)
	if err != nil {
		return "", errors.New("the secret's payload is not valid base64")
	}
	if f := refStr(ref, "json_key"); f != "" {
		return jsonField(string(raw), f)
	}
	return string(raw), nil
}
