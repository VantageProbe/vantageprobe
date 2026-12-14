package main

import (
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// healthServer answers grpc.health.v1.Health/Check the way a gRPC server does: a framed reply and
// the outcome in trailers. Over plain TCP it speaks HTTP/2 without TLS.
func healthServer(t *testing.T, tlsOn bool, h http.HandlerFunc) (host string) {
	t.Helper()
	s := httptest.NewUnstartedServer(h)
	s.Config.Protocols = new(http.Protocols)
	if tlsOn {
		s.Config.Protocols.SetHTTP1(true)
		s.Config.Protocols.SetHTTP2(true)
		s.EnableHTTP2 = true
		s.StartTLS()
	} else {
		s.Config.Protocols.SetUnencryptedHTTP2(true)
		s.Start()
	}
	t.Cleanup(s.Close)
	return strings.TrimPrefix(strings.TrimPrefix(s.URL, "https://"), "http://")
}

func healthHandler(status byte, code string, message string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/grpc")
		w.Header().Set("Trailer", "Grpc-Status, Grpc-Message")
		if code == "0" {
			_, _ = w.Write(grpcFrame([]byte{0x08, status}))
		}
		w.Header().Set("Grpc-Status", code)
		if message != "" {
			w.Header().Set("Grpc-Message", message)
		}
	}
}

func grpcCheck(target string, cfg map[string]any) runOutput {
	return runWithTimeout(runGRPC, Check{Target: target, Config: cfg})
}

func TestGRPCHealth(t *testing.T) {
	t.Run("serving over plain HTTP/2", func(t *testing.T) {
		host := healthServer(t, false, healthHandler(1, "0", ""))
		o := grpcCheck(host, map[string]any{"tls": false})
		if o.Result.Status != "passed" {
			t.Fatalf("got %s: %s", o.Result.Status, o.Result.Error)
		}
		if d := dataOf(t, o); d["serving"] != "SERVING" || d["protocol"] != "HTTP/2.0" {
			t.Fatalf("data %v", d)
		}
	})
	t.Run("serving over TLS, with the certificate details", func(t *testing.T) {
		host := healthServer(t, true, healthHandler(1, "0", ""))
		o := grpcCheck(host, map[string]any{"verify": false})
		if o.Result.Status != "passed" {
			t.Fatalf("got %s: %s", o.Result.Status, o.Result.Error)
		}
		if d := dataOf(t, o); d["tls_version"] == nil || o.Result.Steps["tls"] < 0 {
			t.Fatalf("data %v steps %v", d, o.Result.Steps)
		}
	})
	t.Run("an untrusted certificate fails unless verification is off", func(t *testing.T) {
		host := healthServer(t, true, healthHandler(1, "0", ""))
		o := grpcCheck(host, nil)
		if o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "certificate") {
			t.Fatalf("a self-signed certificate was not refused for its certificate: %+v", o.Result)
		}
	})
	t.Run("not serving fails, and can be expected", func(t *testing.T) {
		host := healthServer(t, false, healthHandler(2, "0", ""))
		o := grpcCheck(host, map[string]any{"tls": false})
		if o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "NOT_SERVING") {
			t.Fatalf("%+v", o.Result)
		}
		if o := grpcCheck(host, map[string]any{"tls": false, "expect_status": "not_serving"}); o.Result.Status != "passed" {
			t.Fatalf("expecting NOT_SERVING: %+v", o.Result)
		}
	})
	t.Run("the service name is sent", func(t *testing.T) {
		var got []byte
		host := healthServer(t, false, func(w http.ResponseWriter, r *http.Request) {
			buf := make([]byte, 256)
			n, _ := r.Body.Read(buf)
			got = buf[:n]
			healthHandler(1, "0", "")(w, r)
		})
		grpcCheck(host, map[string]any{"tls": false, "service": "payments"})
		want := append([]byte{0, 0, 0, 0, 10, 0x0a, 8}, "payments"...)
		if string(got) != string(want) {
			t.Fatalf("request body % x, want % x", got, want)
		}
	})
	t.Run("a server without the health service is named as such", func(t *testing.T) {
		host := healthServer(t, false, healthHandler(0, "12", "unknown service"))
		o := grpcCheck(host, map[string]any{"tls": false})
		if o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "UNIMPLEMENTED") || !strings.Contains(o.Result.Error, "does not implement") {
			t.Fatalf("%+v", o.Result)
		}
	})
	t.Run("an unknown service is reported with its message", func(t *testing.T) {
		host := healthServer(t, false, healthHandler(0, "5", "unknown service: payments"))
		o := grpcCheck(host, map[string]any{"tls": false, "service": "payments"})
		if !strings.Contains(o.Result.Error, "NOT_FOUND") || !strings.Contains(o.Result.Error, "unknown service: payments") {
			t.Fatalf("%+v", o.Result)
		}
	})
	t.Run("a plain web server is not mistaken for gRPC", func(t *testing.T) {
		host := healthServer(t, false, func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("hello")) })
		o := grpcCheck(host, map[string]any{"tls": false})
		if o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "does not look like a gRPC server") {
			t.Fatalf("%+v", o.Result)
		}
	})
	t.Run("a closed port fails quickly", func(t *testing.T) {
		l, _ := net.Listen("tcp", "127.0.0.1:0")
		addr := l.Addr().String()
		l.Close()
		if o := grpcCheck(addr, map[string]any{"tls": false}); o.Result.Status != "failed" {
			t.Fatalf("%+v", o.Result)
		}
	})
}

func TestParseHealthReply(t *testing.T) {
	cases := []struct {
		name string
		in   []byte
		want uint64
		err  bool
	}{
		{"serving", grpcFrame([]byte{0x08, 1}), 1, false},
		{"empty message is UNKNOWN", grpcFrame(nil), 0, false},
		{"unused field before the status", grpcFrame([]byte{0x12, 2, 'h', 'i', 0x08, 2}), 2, false},
		{"too short", []byte{0, 0}, 0, true},
		{"compressed", []byte{1, 0, 0, 0, 0}, 0, true},
		{"length does not match", []byte{0, 0, 0, 0, 9, 0x08, 1}, 0, true},
		{"truncated varint", grpcFrame([]byte{0x08}), 0, true},
		{"truncated field", grpcFrame([]byte{0x12, 9, 'h'}), 0, true},
		{"unsupported wire type", grpcFrame([]byte{0x0d, 1, 2, 3, 4}), 0, true},
	}
	for _, c := range cases {
		got, err := parseHealthReply(c.in)
		if (err != nil) != c.err || got != c.want {
			t.Errorf("%s: got %d, %v", c.name, got, err)
		}
	}
}

func FuzzParseHealthReply(f *testing.F) {
	f.Add(grpcFrame([]byte{0x08, 1}))
	f.Add([]byte{})
	f.Add([]byte{0, 0, 0, 0, 3, 0x12, 0xff, 0xff})
	f.Fuzz(func(t *testing.T, b []byte) { _, _ = parseHealthReply(b) })
}
