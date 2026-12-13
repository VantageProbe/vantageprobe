package main

import (
	"crypto/tls"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// What an API check keeps of each step for the run page: the request, the response and the phase timings. Credential headers and
// query values are replaced here; secret values inside bodies are removed by the control plane.
const (
	maxRequestBodyKept  = 4 << 10
	maxResponseBodyKept = 16 << 10
	redacted            = "[redacted]"
)

var sensitiveName = regexp.MustCompile(`(?i)^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|apikey|x-auth-token|x-csrf-token|x-xsrf-token|x-amz-security-token)$|token|secret|passw|session|credential|signature|bearer|api[-_]?key`)

type apiMessage struct {
	Headers     map[string]string `json:"headers,omitempty"`
	Body        string            `json:"body,omitempty"`
	BodyBytes   int               `json:"body_bytes,omitempty"`
	Truncated   bool              `json:"truncated,omitempty"`
	ContentType string            `json:"content_type,omitempty"`
	Note        string            `json:"note,omitempty"`
}

// redactHeaders flattens headers (several values of one name joined by ", ") and hides the values of the ones that carry credentials.
func redactHeaders(h http.Header) map[string]string {
	if len(h) == 0 {
		return nil
	}
	out := make(map[string]string, len(h))
	for k, v := range h {
		if sensitiveName.MatchString(k) {
			out[k] = redacted
		} else {
			out[k] = strings.Join(v, ", ")
		}
	}
	return out
}

// redactQuery keeps the address but hides the value of a query parameter that looks like a credential (?api_key=..., ?token=...).
func redactQuery(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.RawQuery == "" {
		return raw
	}
	q := u.Query()
	changed := false
	for k := range q {
		if sensitiveName.MatchString(k) {
			q.Set(k, redacted)
			changed = true
		}
	}
	if !changed {
		return raw
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// textual says whether a body is worth showing: text, JSON, XML, forms and HTML, not images or archives.
func textual(contentType string, body []byte) bool {
	ct := strings.ToLower(contentType)
	switch {
	case ct == "":
		return utf8.Valid(body)
	case strings.HasPrefix(ct, "text/"), strings.Contains(ct, "json"), strings.Contains(ct, "xml"), strings.Contains(ct, "x-www-form-urlencoded"), strings.Contains(ct, "javascript"), strings.Contains(ct, "graphql"):
		return true
	}
	return false
}

// keepBody trims a body to what is kept and says so when it was cut or left out.
func keepBody(contentType string, body []byte, limit int) (text string, truncated bool, note string) {
	if len(body) == 0 {
		return "", false, ""
	}
	if !textual(contentType, body) {
		return "", false, "not shown: " + firstNonEmpty(contentType, "binary content")
	}
	body = []byte(redactBody(string(body))) // credentials are hidden before the body is cut to size, so JSON is still read as JSON
	if len(body) > limit {
		cut := body[:limit]
		for len(cut) > 0 && !utf8.Valid(cut) { // never cut a character in half
			cut = cut[:len(cut)-1]
		}
		return string(cut), true, ""
	}
	return string(body), false, ""
}

func firstNonEmpty(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

// apiPhases splits a step's time by phase, in fractional milliseconds.
type apiPhases struct {
	DNS      float64 `json:"dns_ms,omitempty"`
	Connect  float64 `json:"connect_ms,omitempty"`
	Proxy    float64 `json:"proxy_ms,omitempty"`
	TLS      float64 `json:"tls_ms,omitempty"`
	Wait     float64 `json:"wait_ms"`
	Download float64 `json:"download_ms"`
}

type phaseTimer struct {
	mu                   sync.Mutex // net/http dials in a goroutine of its own, which can outlive a request that timed out
	start                time.Time
	dnsAt, connAt, tlsAt time.Time
	dns, conn, tls       time.Duration
	firstByte            time.Time
}

func (p *phaseTimer) trace() *httptrace.ClientTrace {
	locked := func(f func()) {
		p.mu.Lock()
		defer p.mu.Unlock()
		f()
	}
	return &httptrace.ClientTrace{
		DNSStart: func(httptrace.DNSStartInfo) { locked(func() { p.dnsAt = time.Now() }) },
		DNSDone:  func(httptrace.DNSDoneInfo) { locked(func() { p.dns += time.Since(p.dnsAt) }) },
		ConnectStart: func(_, _ string) {
			locked(func() {
				if p.connAt.IsZero() { // several addresses may be tried together: the connect runs from the first try to the one that worked
					p.connAt = time.Now()
				}
			})
		},
		ConnectDone: func(_, _ string, err error) {
			locked(func() {
				if err == nil && !p.connAt.IsZero() {
					p.conn += time.Since(p.connAt)
					p.connAt = time.Time{}
				}
			})
		},
		TLSHandshakeStart: func() { locked(func() { p.tlsAt = time.Now() }) },
		TLSHandshakeDone: func(_ tls.ConnectionState, err error) {
			locked(func() {
				if err == nil {
					p.tls += time.Since(p.tlsAt)
				}
			})
		},
		GotFirstResponseByte: func() { locked(func() { p.firstByte = time.Now() }) },
	}
}

func tenth(d time.Duration) float64 { return float64(d.Microseconds()/100) / 10 }

// phases splits the step into DNS, connect, the proxy's tunnel (through a proxy, to an https server), TLS, waiting for the first byte and downloading the body.
func (p *phaseTimer) phases(done time.Time, rc *reach) apiPhases {
	p.mu.Lock()
	defer p.mu.Unlock()
	tunnel, _ := rc.tunnelTime()
	out := apiPhases{DNS: tenth(p.dns), Connect: tenth(p.conn), Proxy: tenth(tunnel), TLS: tenth(p.tls)}
	if !p.firstByte.IsZero() {
		wait := p.firstByte.Sub(p.start) - p.dns - p.conn - tunnel - p.tls
		if wait < 0 {
			wait = 0
		}
		out.Wait = tenth(wait)
		out.Download = tenth(done.Sub(p.firstByte))
	}
	return out
}

// spend gives the time of a step that stopped, which no completed phase accounts for, to the phase it stopped in.
func (a *apiPhases) spend(stage string, total time.Duration) {
	rest := tenth(total) - (a.DNS + a.Connect + a.Proxy + a.TLS + a.Wait + a.Download)
	if rest <= 0 {
		return
	}
	switch stepFor(stage) {
	case stageDNS:
		a.DNS += rest
	case stageConnect:
		a.Connect += rest
	case "proxy":
		a.Proxy += rest
	case stageTLS:
		a.TLS += rest
	case stageWait:
		a.Wait += rest
	case stageDownload:
		a.Download += rest
	}
}
