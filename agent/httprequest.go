package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// What an HTTP check sends beyond its address, as the check chose it: headers, a body, how it signs in. Credentials come from secrets, filled in before
// the run; one still in its {{secret.NAME}} form was not available to the run and fails it, rather than being sent as it is.

// requestBody is the check's body and the content type its kind implies (nil when it has none).
func requestBody(cfg map[string]any) (io.Reader, string) {
	body := cfgString(cfg, "body", "")
	if body == "" {
		return nil, ""
	}
	ct := map[string]string{
		"json": "application/json",
		"form": "application/x-www-form-urlencoded",
		"text": "text/plain; charset=utf-8",
		"xml":  "application/xml",
	}[cfgString(cfg, "body_type", "json")]
	return strings.NewReader(body), ct
}

// requestHeaders are the headers the check adds, in its own words; they win over the agent's own (User-Agent, Accept-Encoding, the body's type).
func requestHeaders(cfg map[string]any) map[string]string {
	raw, _ := cfg["headers"].(map[string]any)
	out := make(map[string]string, len(raw))
	for k, v := range raw {
		if s, ok := v.(string); ok && k != "" {
			out[k] = s
		}
	}
	return out
}

// unfilled says which setting still holds a {{secret.NAME}}: its secret was not given to the run.
func unfilled(vals map[string]string) error {
	for what, v := range vals {
		if secretRef.MatchString(v) {
			return fmt.Errorf("%s names a secret this run was not given (%s)", what, secretRef.FindString(v))
		}
	}
	return nil
}

// signRequest puts the check's sign-in on the request: basic, a bearer token, or an OAuth 2.0 token fetched with the client-credentials grant (and
// reused until shortly before it expires, as a client of that API would).
func signRequest(ctx context.Context, req *http.Request, c Check, tr http.RoundTripper) error {
	hdr := requestHeaders(c.Config)
	if err := unfilled(hdr); err != nil {
		return err
	}
	return applySignIn(ctx, req, c, tr)
}

// applySignIn adds the check's sign-in (http_auth: basic, bearer or an OAuth 2.0 client-credentials token) to a request. An HTTP check signs
// its one request; an API check signs every step that does not send its own Authorization header.
func applySignIn(ctx context.Context, req *http.Request, c Check, tr http.RoundTripper) error {
	switch cfgString(c.Config, "http_auth", "") {
	case "basic":
		user, pass := cfgString(c.Config, "http_user", ""), cfgString(c.Config, "http_password", "")
		if err := unfilled(map[string]string{"the password": pass}); err != nil {
			return err
		}
		req.SetBasicAuth(user, pass)
	case "bearer":
		tok := cfgString(c.Config, "http_token", "")
		if err := unfilled(map[string]string{"the token": tok}); err != nil {
			return err
		}
		req.Header.Set("Authorization", "Bearer "+tok)
	case "oauth2":
		tok, err := oauthToken(ctx, tr, cfgString(c.Config, "oauth_token_url", ""), cfgString(c.Config, "oauth_client_id", ""), cfgString(c.Config, "oauth_client_secret", ""), cfgString(c.Config, "oauth_scope", ""))
		if err != nil {
			return err
		}
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	return nil
}

type cachedToken struct {
	token   string
	expires time.Time
}

var (
	tokenMu    sync.Mutex
	tokenCache = map[string]cachedToken{}
)

// oauthToken returns an access token for the client, from the cache while it has more than a minute left, else from the token endpoint.
func oauthToken(ctx context.Context, tr http.RoundTripper, tokenURL, clientID, secret, scope string) (string, error) {
	if err := unfilled(map[string]string{"the client secret": secret}); err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(tokenURL + "\x00" + clientID + "\x00" + secret + "\x00" + scope))
	key := hex.EncodeToString(sum[:])
	tokenMu.Lock()
	if t, ok := tokenCache[key]; ok && time.Until(t.expires) > time.Minute {
		tokenMu.Unlock()
		return t.token, nil
	}
	tokenMu.Unlock()

	form := url.Values{"grant_type": {"client_credentials"}}
	if scope != "" {
		form.Set("scope", scope)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, tokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return "", fmt.Errorf("the OAuth token endpoint address is not valid: %v", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "vantageprobe-agent/"+version)
	req.SetBasicAuth(url.QueryEscape(clientID), url.QueryEscape(secret)) // RFC 6749 section 2.3.1
	resp, err := (&http.Client{Transport: tr, Timeout: 20 * time.Second}).Do(req)
	if err != nil {
		return "", fmt.Errorf("could not get an OAuth token from %s: %v", redactQuery(tokenURL), err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	var out struct {
		AccessToken string          `json:"access_token"`
		ExpiresIn   json.RawMessage `json:"expires_in"`
		Error       string          `json:"error"`
		Description string          `json:"error_description"`
	}
	_ = json.Unmarshal(raw, &out)
	if resp.StatusCode >= 400 || out.AccessToken == "" {
		why := out.Error
		if out.Description != "" {
			why += ": " + out.Description
		}
		if why == "" {
			why = "no access_token in the answer"
		}
		return "", fmt.Errorf("the OAuth token endpoint answered HTTP %d (%s)", resp.StatusCode, why)
	}
	life := 3600 * time.Second
	if n, err := strconv.ParseFloat(strings.Trim(string(out.ExpiresIn), `"`), 64); err == nil && n > 0 {
		life = time.Duration(n) * time.Second
	}
	tokenMu.Lock()
	tokenCache[key] = cachedToken{token: out.AccessToken, expires: time.Now().Add(life)}
	tokenMu.Unlock()
	return out.AccessToken, nil
}

// statusRule reads the status a check expects: one (200), or a list and ranges ("200-299, 301"). No rule (nil) means anything below 400.
func statusRule(v any) (func(int) bool, string, error) {
	var text string
	switch x := v.(type) {
	case nil:
		return nil, "", nil
	case float64:
		if x == 0 {
			return nil, "", nil
		}
		text = strconv.Itoa(int(x))
	case int:
		if x == 0 {
			return nil, "", nil
		}
		text = strconv.Itoa(x)
	case string:
		text = strings.ReplaceAll(x, " ", "")
		if text == "" {
			return nil, "", nil
		}
	default:
		return nil, "", errors.New("the expected status is not a status")
	}
	type span struct{ lo, hi int }
	var spans []span
	for _, part := range strings.Split(text, ",") {
		lo, hi, isRange := strings.Cut(part, "-")
		a, err := strconv.Atoi(lo)
		if err != nil {
			return nil, "", fmt.Errorf("%q is not a status", part)
		}
		b := a
		if isRange {
			if b, err = strconv.Atoi(hi); err != nil || b < a {
				return nil, "", fmt.Errorf("%q is not a range of statuses", part)
			}
		}
		spans = append(spans, span{a, b})
	}
	return func(code int) bool {
		for _, s := range spans {
			if code >= s.lo && code <= s.hi {
				return true
			}
		}
		return false
	}, strings.ReplaceAll(text, ",", ", "), nil
}
