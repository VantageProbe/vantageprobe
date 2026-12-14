package main

import (
	"context"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"time"
)

// The team's certificate store: CA certificates an administrator added under Settings, Certificates
// in the control plane. The agent fetches them every minute (the set's fingerprint is the ETag, so an
// unchanged poll costs nothing) and trusts them in checks, browser tests, git and npm, beside
// EXTRA_CA_CERTS. EXTRA_CA_CERTS stays for what must be trusted before the control plane can be
// reached: the control plane's own certificate.
//
//	TRUST_SYNC=off           do not fetch the team's certificates
//	TRUST_SYNC_INTERVAL=60   seconds between fetches

const maxTrustBytes = 4 << 20

// trustSyncOnce fetches the team's certificates when they changed. It returns the ETag to send next.
func (a *Agent) trustSyncOnce(ctx context.Context, etag string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", a.controlURL+"/api/v1/agent/trust", nil)
	if err != nil {
		return etag, err
	}
	req.Header.Set("Authorization", "Bearer "+a.token)
	if etag != "" {
		req.Header.Set("If-None-Match", etag)
	}
	resp, err := (&http.Client{Timeout: 30 * time.Second}).Do(req)
	if err != nil {
		return etag, err
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusNotModified:
		return etag, nil
	case http.StatusNotFound:
		return etag, errOldControlPlane // a control plane from before the certificate store
	case http.StatusOK:
	default:
		return etag, fmt.Errorf("control plane answered %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxTrustBytes))
	if err != nil {
		return etag, err
	}
	changed, err := setControlPlaneCAs(body)
	if err != nil {
		return etag, err
	}
	if changed {
		log.Printf("trust: the team's certificates changed in the control plane; checks from now on use them")
	}
	return resp.Header.Get("ETag"), nil
}

var errOldControlPlane = fmt.Errorf("the control plane has no certificate store")

func (a *Agent) trustSyncLoop(ctx context.Context) {
	if os.Getenv("TRUST_SYNC") == "off" {
		return
	}
	every := time.Duration(envInt("TRUST_SYNC_INTERVAL", 60)) * time.Second
	etag, quiet := "", false
	for {
		sctx, cancel := context.WithTimeout(ctx, time.Minute)
		next, err := a.trustSyncOnce(sctx, etag)
		cancel()
		switch {
		case err == errOldControlPlane:
			if !quiet {
				log.Printf("trust: %v; using EXTRA_CA_CERTS only", err)
			}
			quiet = true
		case err != nil:
			log.Printf("trust sync: %v", err)
		default:
			etag, quiet = next, false
		}
		var kick chan struct{}
		if a.ch != nil {
			kick = a.ch.trust // the control plane says the set changed
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(every):
		case <-kick:
		}
	}
}
