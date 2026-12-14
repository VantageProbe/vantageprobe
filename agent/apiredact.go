package main

import (
	"bytes"
	"encoding/json"
	"net/url"
	"regexp"
	"strings"
)

// Credentials in an API check's requests and responses are never kept: values under credential-like names
// (access_token, password, api_key, ...) and anything shaped like a JWT are replaced. Keep in step with controlplane/src/redact.ts.

var (
	credentialName = regexp.MustCompile(`(?i)^(authorization|proxy-authorization|cookie|set-cookie|code|jwt|assertion|otp|pin|pwd|client[-_]?assertion)$|token|secret|passw|session|credential|signature|bearer|api[-_]?key|private[-_]?key|x-amz-security`)
	notCredential  = regexp.MustCompile(`(?i)^(token[-_]?type|token[-_]?(endpoint|uri|url)|expires?[-_]?in|session[-_]?(id[-_]?)?count)$`)
	jwtRe          = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*`)
	bearerRe       = regexp.MustCompile(`\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}`)
	jsonPairRe     = regexp.MustCompile(`("([^"\\]{1,60})"\s*:\s*)("(?:[^"\\]|\\.)*"|[^\s,}\]]+)`)
	formPairRe     = regexp.MustCompile(`(^|[&\s?])([A-Za-z0-9_.\[\]-]{1,60})=([^&\s]*)`)
	xmlPairRe      = regexp.MustCompile(`(<([A-Za-z0-9_.:-]{1,60})(?:\s[^>]*)?>)([^<]+)(</([A-Za-z0-9_.:-]{1,60})>)`)
)

func isCredentialName(name string) bool {
	return credentialName.MatchString(name) && !notCredential.MatchString(name)
}

func scrubText(s string) string {
	s = jwtRe.ReplaceAllString(s, redacted)
	return bearerRe.ReplaceAllString(s, "$1 "+redacted)
}

func redactJSONValue(v any, n *int) any {
	switch x := v.(type) {
	case []any:
		for i := range x {
			x[i] = redactJSONValue(x[i], n)
		}
		return x
	case map[string]any:
		for k, val := range x {
			if _, isBool := val.(bool); isCredentialName(k) && val != nil && !isBool {
				x[k] = redacted
				*n++
			} else {
				x[k] = redactJSONValue(val, n)
			}
		}
		return x
	case string:
		if c := scrubText(x); c != x {
			*n++
			return c
		}
	}
	return v
}

// redactBody hides credentials in a body: JSON is parsed, other formats are matched by shape.
func redactBody(text string) string {
	t := strings.TrimSpace(text)
	if t == "" {
		return text
	}
	if t[0] == '{' || t[0] == '[' {
		dec := json.NewDecoder(strings.NewReader(t))
		dec.UseNumber()
		var v any
		if err := dec.Decode(&v); err == nil {
			changed := 0
			v = redactJSONValue(v, &changed)
			if changed == 0 {
				return text // nothing to hide: the body is kept as it was sent
			}
			var buf bytes.Buffer
			enc := json.NewEncoder(&buf)
			enc.SetEscapeHTML(false)
			enc.SetIndent("", "  ")
			if enc.Encode(v) == nil {
				return strings.TrimRight(buf.String(), "\n")
			}
		}
	}
	text = jsonPairRe.ReplaceAllStringFunc(text, func(m string) string {
		p := jsonPairRe.FindStringSubmatch(m)
		if isCredentialName(p[2]) {
			return p[1] + `"` + redacted + `"`
		}
		return m
	})
	text = formPairRe.ReplaceAllStringFunc(text, func(m string) string {
		p := formPairRe.FindStringSubmatch(m)
		if isCredentialName(p[2]) {
			return p[1] + p[2] + "=" + redacted
		}
		return m
	})
	text = xmlPairRe.ReplaceAllStringFunc(text, func(m string) string {
		p := xmlPairRe.FindStringSubmatch(m)
		if p[2] == p[5] && isCredentialName(p[2]) {
			return p[1] + redacted + p[4]
		}
		return m
	})
	return scrubText(text)
}

// redactStepURL hides the values of credential-looking query parameters, and a signed token anywhere in the address.
func redactStepURL(raw string) string {
	return scrubText(redactQuery(raw))
}

// scrubSecrets replaces captured credential values wherever a later step reused them in a body or address.
func scrubSecrets(results []apiStepResult, values []string) {
	var vs []string
	for _, v := range values {
		if len(v) >= 4 {
			vs = append(vs, v)
		}
	}
	if len(vs) == 0 {
		return
	}
	hide := func(s string) string {
		for _, v := range vs {
			for _, form := range []string{v, url.QueryEscape(v), url.PathEscape(v)} {
				s = strings.ReplaceAll(s, form, redacted)
			}
			if b, err := json.Marshal(v); err == nil && len(b) > 2 {
				s = strings.ReplaceAll(s, string(b[1:len(b)-1]), redacted)
			}
		}
		return s
	}
	for i := range results {
		r := &results[i]
		r.URL, r.Error = hide(r.URL), hide(r.Error)
		for j := range r.Assertions {
			r.Assertions[j].Got = hide(r.Assertions[j].Got)
			r.Assertions[j].Text = hide(r.Assertions[j].Text)
		}
		for _, m := range []*apiMessage{r.Request, r.Response} {
			if m == nil {
				continue
			}
			m.Body = hide(m.Body)
			for k, h := range m.Headers {
				m.Headers[k] = hide(h)
			}
		}
	}
}

// assertionAboutCredential: an assertion on a credential's field reads the credential itself, so what it read is not kept.
func assertionAboutCredential(text string) bool {
	return credentialName.MatchString(text) && !notCredential.MatchString(text)
}
