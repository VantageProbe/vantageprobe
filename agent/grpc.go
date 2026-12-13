package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"strconv"
	"strings"
	"time"
)

// gRPC health checking (grpc.health.v1). The call is an HTTP/2 POST with a length-prefixed
// protobuf message, so it needs nothing beyond the standard library: the request carries the
// optional service name, the reply carries one enum, and the outcome of the call itself arrives
// in the grpc-status trailer.

const grpcHealthPath = "/grpc.health.v1.Health/Check"

var grpcHealthNames = map[uint64]string{0: "UNKNOWN", 1: "SERVING", 2: "NOT_SERVING", 3: "SERVICE_UNKNOWN"}

var grpcCodeNames = []string{
	"OK", "CANCELLED", "UNKNOWN", "INVALID_ARGUMENT", "DEADLINE_EXCEEDED", "NOT_FOUND",
	"ALREADY_EXISTS", "PERMISSION_DENIED", "RESOURCE_EXHAUSTED", "FAILED_PRECONDITION", "ABORTED",
	"OUT_OF_RANGE", "UNIMPLEMENTED", "INTERNAL", "UNAVAILABLE", "DATA_LOSS", "UNAUTHENTICATED",
}

// grpcFrame wraps a protobuf message in the five-byte gRPC header (uncompressed flag and length).
func grpcFrame(msg []byte) []byte {
	out := make([]byte, 5, 5+len(msg))
	binary.BigEndian.PutUint32(out[1:], uint32(len(msg)))
	return append(out, msg...)
}

// healthRequest is HealthCheckRequest{service}: field 1, length-delimited, omitted when empty.
func healthRequest(service string) []byte {
	if service == "" {
		return nil
	}
	b := []byte{0x0a}
	b = binary.AppendUvarint(b, uint64(len(service)))
	return append(b, service...)
}

// parseHealthReply reads the serving status from a framed HealthCheckResponse. An empty message
// is valid protobuf for status 0 (UNKNOWN).
func parseHealthReply(body []byte) (uint64, error) {
	if len(body) < 5 {
		return 0, fmt.Errorf("the reply is too short to be a gRPC message (%d bytes)", len(body))
	}
	if body[0] != 0 {
		return 0, fmt.Errorf("the reply is compressed, which a health reply never is")
	}
	n := binary.BigEndian.Uint32(body[1:5])
	if int(n) != len(body)-5 {
		return 0, fmt.Errorf("the reply's length prefix says %d bytes and %d follow", n, len(body)-5)
	}
	msg := body[5:]
	for len(msg) > 0 {
		tag, k := binary.Uvarint(msg)
		if k <= 0 {
			return 0, fmt.Errorf("the reply is not valid protobuf")
		}
		msg = msg[k:]
		switch tag & 7 {
		case 0: // varint
			v, k := binary.Uvarint(msg)
			if k <= 0 {
				return 0, fmt.Errorf("the reply is not valid protobuf")
			}
			if tag>>3 == 1 {
				return v, nil
			}
			msg = msg[k:]
		case 2: // length-delimited field we do not use
			l, k := binary.Uvarint(msg)
			if k <= 0 || uint64(len(msg)-k) < l {
				return 0, fmt.Errorf("the reply is not valid protobuf")
			}
			msg = msg[k+int(l):]
		default:
			return 0, fmt.Errorf("the reply is not a health check response")
		}
	}
	return 0, nil
}

// grpcOutcome reads grpc-status and grpc-message, which a server sends as trailers, or as
// ordinary headers when it answers without a body.
func grpcOutcome(resp *http.Response) (code int, message string, ok bool) {
	get := func(k string) string {
		if v := resp.Trailer.Get(k); v != "" {
			return v
		}
		return resp.Header.Get(k)
	}
	s := get("Grpc-Status")
	if s == "" {
		return 0, "", false
	}
	code, err := strconv.Atoi(s)
	if err != nil {
		return 0, "", false
	}
	return code, get("Grpc-Message"), true
}

func grpcCodeName(code int) string {
	if code >= 0 && code < len(grpcCodeNames) {
		return grpcCodeNames[code]
	}
	return "code " + strconv.Itoa(code)
}

func runGRPC(ctx context.Context, c Check) runOutput {
	host, port := hostPort(c.Target, "443")
	secure := cfgBool(c.Config, "tls", true)
	if _, err := strconv.Atoi(port); err != nil {
		return failed(fmt.Errorf("the target must be host or host:port"))
	}
	verify := cfgBool(c.Config, "verify", true)
	service := cfgString(c.Config, "service", "")
	want := strings.ToUpper(cfgString(c.Config, "expect_status", "SERVING"))
	steps := map[string]int64{}
	data := map[string]any{"service": service}
	finish := func(status, msg string) runOutput {
		return runOutput{Result: Result{Status: status, Error: msg, Steps: steps, Data: mustJSON(data)}}
	}

	tr := &http.Transport{
		DisableKeepAlives: true,
		TLSClientConfig:   &tls.Config{ServerName: host, InsecureSkipVerify: !verify, RootCAs: trustPool()},
	}
	tr.Protocols = new(http.Protocols)
	if secure {
		tr.Protocols.SetHTTP2(true)
		tr.TLSClientConfig.NextProtos = []string{"h2"}
	} else {
		tr.Protocols.SetUnencryptedHTTP2(true)
	}
	defer tr.CloseIdleConnections()

	var connectAt, tlsAt time.Time
	trace := &httptrace.ClientTrace{
		ConnectStart: func(string, string) { connectAt = time.Now() },
		ConnectDone: func(_, addr string, err error) {
			steps["connect"] = ms(time.Since(connectAt))
			if err == nil {
				noteAddr(ctx, addr)
			}
		},
		TLSHandshakeStart: func() { tlsAt = time.Now() },
		TLSHandshakeDone:  func(_ tls.ConnectionState, _ error) { steps["tls"] = ms(time.Since(tlsAt)) },
	}
	scheme := map[bool]string{true: "https", false: "http"}[secure]
	url := scheme + "://" + net.JoinHostPort(host, port) + grpcHealthPath
	req, err := http.NewRequestWithContext(httptrace.WithClientTrace(ctx, trace), http.MethodPost, url,
		bytes.NewReader(grpcFrame(healthRequest(service))))
	if err != nil {
		return failed(err)
	}
	req.Header.Set("Content-Type", "application/grpc")
	req.Header.Set("TE", "trailers")
	req.Header.Set("User-Agent", "vantageprobe-agent")

	start := time.Now()
	resp, err := tr.RoundTrip(req)
	if err != nil {
		if st := failStage(err, stageWait); st == stageDNS || st == stageConnect {
			return dialFailure(err, net.JoinHostPort(host, port), time.Since(start))
		} else {
			return failedIn(st, fmt.Errorf("the call did not complete: %w", err))
		}
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
	if err != nil {
		return failed(fmt.Errorf("reading the reply: %w", err))
	}
	call := ms(time.Since(start)) - steps["connect"] - steps["tls"] // the connection is set up inside the call: its own steps are not counted again
	if call < 0 {
		call = 0
	}
	steps["call"] = call
	data["protocol"] = resp.Proto
	if resp.TLS != nil {
		for k, v := range certFacts(*resp.TLS) {
			data[k] = v
		}
	}
	if resp.ProtoMajor != 2 {
		return finish("failed", "the server answered with "+resp.Proto+"; gRPC needs HTTP/2")
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/grpc") {
		return finish("failed", fmt.Sprintf("the server answered HTTP %d without a gRPC content type: this does not look like a gRPC server", resp.StatusCode))
	}
	code, message, ok := grpcOutcome(resp)
	if !ok {
		return finish("failed", "the reply carried no grpc-status")
	}
	data["grpc_status"] = grpcCodeName(code)
	if code != 0 {
		msg := "the call returned " + grpcCodeName(code)
		if code == 12 {
			msg += ": the server does not implement grpc.health.v1.Health"
		}
		if message != "" {
			msg += " (" + message + ")"
		}
		return finish("failed", msg)
	}
	serving, err := parseHealthReply(body)
	if err != nil {
		return finish("failed", err.Error())
	}
	name, known := grpcHealthNames[serving]
	if !known {
		name = "status " + strconv.FormatUint(serving, 10)
	}
	data["serving"] = name
	if name != want {
		return finish("failed", fmt.Sprintf("the service reports %s, expected %s", name, want))
	}
	return finish("passed", "")
}
