package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func dbCheck(typ, target string, cfg map[string]any) Check {
	return Check{Slug: "db", Type: typ, Target: target, Config: cfg, TimeoutSeconds: 10}
}

func runWithTimeout(f func(context.Context, Check) runOutput, c Check) runOutput {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return f(ctx, c)
}

func dataOf(t *testing.T, o runOutput) map[string]any {
	t.Helper()
	m := map[string]any{}
	if len(o.Result.Data) > 0 {
		if err := json.Unmarshal(o.Result.Data, &m); err != nil {
			t.Fatal(err)
		}
	}
	return m
}

func freePort(t *testing.T) string {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return fmt.Sprint(l.Addr().(*net.TCPAddr).Port)
}

// ---- Redis, against a real server when the binary is installed

func startRedis(t *testing.T, args ...string) string {
	bin, err := exec.LookPath("redis-server")
	if err != nil {
		t.Skip("redis-server is not installed")
	}
	port := freePort(t)
	cmd := exec.Command(bin, append([]string{"--port", port, "--bind", "127.0.0.1", "--save", "", "--appendonly", "no", "--dir", t.TempDir()}, args...)...)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _, _ = cmd.Process.Wait() })
	for i := 0; i < 50; i++ {
		if c, err := net.Dial("tcp", "127.0.0.1:"+port); err == nil {
			c.Close()
			return "127.0.0.1:" + port
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatal("redis did not start")
	return ""
}

func TestRedisCheck(t *testing.T) {
	addr := startRedis(t, "--requirepass", "s3cret")
	ok := runWithTimeout(runRedis, dbCheck("redis", addr, map[string]any{"password": "s3cret"}))
	if ok.Result.Status != "passed" {
		t.Fatalf("%+v", ok.Result)
	}
	d := dataOf(t, ok)
	if d["ping"] != "PONG" || d["redis_version"] == nil || d["role"] != "master" {
		t.Fatalf("data: %v", d)
	}
	if ok.Result.Steps["connect"] < 0 || ok.Result.Steps["ping"] < 0 {
		t.Fatalf("steps: %v", ok.Result.Steps)
	}
	bad := runWithTimeout(runRedis, dbCheck("redis", addr, map[string]any{"password": "wrong"}))
	if bad.Result.Status != "failed" || !strings.Contains(bad.Result.Error, "login refused") || !strings.Contains(string(bad.Result.Data), `"failed_phase":"login"`) {
		t.Fatalf("a wrong password must fail clearly, in the login stage: %+v", bad.Result)
	}
	none := runWithTimeout(runRedis, dbCheck("redis", addr, nil))
	if none.Result.Status != "failed" {
		t.Fatalf("no password against a protected server: %+v", none.Result)
	}
	// a command and an expected answer
	set := runWithTimeout(runRedis, dbCheck("redis", addr, map[string]any{"password": "s3cret", "command": "SET canary alive"}))
	if set.Result.Status != "passed" {
		t.Fatalf("%+v", set.Result)
	}
	get := runWithTimeout(runRedis, dbCheck("redis", addr, map[string]any{"password": "s3cret", "command": "GET canary", "expect": "alive"}))
	if get.Result.Status != "passed" || dataOf(t, get)["answer"] != "alive" {
		t.Fatalf("%+v", get.Result)
	}
	wrong := runWithTimeout(runRedis, dbCheck("redis", addr, map[string]any{"password": "s3cret", "command": "GET canary", "expect": "dead"}))
	if wrong.Result.Status != "failed" || !strings.Contains(wrong.Result.Error, `does not contain "dead"`) {
		t.Fatalf("%+v", wrong.Result)
	}
	if r := runWithTimeout(runRedis, dbCheck("redis", "127.0.0.1:1", nil)); r.Result.Status != "failed" || !strings.Contains(r.Result.Error, "Could not connect to 127.0.0.1:1") || dataOf(t, r)["failed_phase"] != "connect" {
		t.Fatalf("%+v", r.Result)
	}
	if r := runWithTimeout(runRedis, dbCheck("redis", addr, map[string]any{"password": "s3cret", "command": "NOSUCHCOMMAND"})); r.Result.Status != "failed" {
		t.Fatalf("an unknown command is an error answer: %+v", r.Result)
	}
}

// ---- PostgreSQL, against servers named in the environment (a real server is needed for the login
// methods)
//   AGENT_TEST_POSTGRES=host:port,user,password,database   one entry per login method to try, separated by ;

func TestPostgresCheckAgainstRealServers(t *testing.T) {
	env := os.Getenv("AGENT_TEST_POSTGRES")
	if env == "" {
		t.Skip("set AGENT_TEST_POSTGRES=host:port,user,password,db[,tls][;...] to run against real servers")
	}
	for _, entry := range strings.Split(env, ";") {
		f := strings.Split(entry, ",")
		if len(f) < 4 {
			t.Fatalf("bad entry %q", entry)
		}
		cfg := map[string]any{"username": f[1], "password": f[2], "database": f[3], "query": "SELECT 41 + 1", "expect": "42"}
		if len(f) > 4 {
			cfg["tls"] = f[4] // an optional fifth field: require or verify
		}
		o := runWithTimeout(runPostgres, dbCheck("postgres", f[0], cfg))
		if o.Result.Status != "passed" {
			t.Fatalf("%s: %+v", f[1], o.Result)
		}
		d := dataOf(t, o)
		if d["answer"] != "42" || !strings.HasPrefix(fmt.Sprint(d["server_version"]), "1") {
			t.Fatalf("%s: data %v", f[1], d)
		}
		if f[2] != "" {
			cfg["password"] = f[2] + "x"
			bad := runWithTimeout(runPostgres, dbCheck("postgres", f[0], cfg))
			if bad.Result.Status != "failed" || !strings.Contains(bad.Result.Error, "login refused") || !strings.Contains(string(bad.Result.Data), `"failed_phase":"login"`) {
				t.Fatalf("%s: a wrong password must be refused, in the login stage: %+v", f[1], bad.Result)
			}
			cfg["password"] = f[2]
		}
		cfg["query"] = "SELECT * FROM table_that_does_not_exist"
		cfg["expect"] = ""
		q := runWithTimeout(runPostgres, dbCheck("postgres", f[0], cfg))
		if q.Result.Status != "failed" || !strings.Contains(q.Result.Error, "does not exist") {
			t.Fatalf("%s: a failing query is reported with the server's reason: %+v", f[1], q.Result)
		}
		t.Logf("%s ok (%v)", f[1], d["server_version"])
	}
}

// ---- MySQL and MariaDB: AGENT_TEST_MYSQL=host:port,user,password,database[;...]

func TestMySQLCheckAgainstRealServers(t *testing.T) {
	env := os.Getenv("AGENT_TEST_MYSQL")
	if env == "" {
		t.Skip("set AGENT_TEST_MYSQL=host:port,user,password,db[,tls][;...] to run against real servers")
	}
	for _, entry := range strings.Split(env, ";") {
		f := strings.Split(entry, ",")
		cfg := map[string]any{"username": f[1], "password": f[2], "database": f[3], "query": "SELECT 6 * 7", "expect": "42"}
		if len(f) > 4 {
			cfg["tls"] = f[4]
		}
		o := runWithTimeout(runMySQL, dbCheck("mysql", f[0], cfg))
		if o.Result.Status != "passed" {
			t.Fatalf("%s: %+v", f[1], o.Result)
		}
		d := dataOf(t, o)
		if d["answer"] != "42" || d["server_version"] == nil {
			t.Fatalf("%s: data %v", f[1], d)
		}
		if f[2] != "" {
			cfg["password"] = f[2] + "x"
			if bad := runWithTimeout(runMySQL, dbCheck("mysql", f[0], cfg)); bad.Result.Status != "failed" || !strings.Contains(bad.Result.Error, "login refused") || !strings.Contains(string(bad.Result.Data), `"failed_phase":"login"`) {
				t.Fatalf("%s: wrong password, in the login stage: %+v", f[1], bad.Result)
			}
			cfg["password"] = f[2]
		}
		cfg["query"], cfg["expect"] = "SELECT * FROM nope.nothing", ""
		if q := runWithTimeout(runMySQL, dbCheck("mysql", f[0], cfg)); q.Result.Status != "failed" || !strings.Contains(q.Result.Error, "query failed") {
			t.Fatalf("%s: %+v", f[1], q.Result)
		}
		t.Logf("%s ok (%v, %v)", f[1], d["server_version"], d["login_method"])
	}
}

func TestMySQLScrambleMatchesTheDocumentedAlgorithm(t *testing.T) {
	nonce := []byte("0123456789abcdefghij")
	// mysql_native_password: SHA1(pw) XOR SHA1(nonce + SHA1(SHA1(pw))); verified by recomputing the
	// server's side
	got := myScramble("mysql_native_password", "secret", nonce)
	stage1 := sha1Sum([]byte("secret"))
	stored := sha1Sum(stage1) // what the server keeps
	check := xorBytes(got, sha1Sum(nonce, stored))
	if string(sha1Sum(check)) != string(stored) {
		t.Fatal("native password scramble does not verify against the stored hash")
	}
	got2 := myScramble("caching_sha2_password", "secret", nonce)
	p := sha256Sum([]byte("secret"))
	stored2 := sha256Sum(p)
	check2 := xorBytes(got2, sha256Sum(stored2, nonce))
	if string(sha256Sum(check2)) != string(stored2) {
		t.Fatal("caching_sha2 scramble does not verify against the stored hash")
	}
	if myScramble("mysql_native_password", "", nonce) != nil {
		t.Fatal("an empty password sends nothing")
	}
}

// ---- MongoDB: a server that speaks just enough OP_MSG, and AGENT_TEST_MONGODB for a real one

func fakeMongo(t *testing.T, replies map[string][]any) string {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				for {
					hdr := make([]byte, 16)
					if _, err := c.Read(hdr); err != nil {
						return
					}
					n := int(hdr[0]) | int(hdr[1])<<8 | int(hdr[2])<<16
					body := make([]byte, n-16)
					read := 0
					for read < len(body) {
						m, err := c.Read(body[read:])
						if err != nil {
							return
						}
						read += m
					}
					cmd := ""
					for name := range replies {
						if strings.Contains(string(body), name+"\x00") {
							cmd = name
						}
					}
					doc := bsonEncode(replies[cmd]...)
					out := append([]byte{0, 0, 0, 0, 0}, doc...)
					h := make([]byte, 16)
					l := uint32(16 + len(out))
					h[0], h[1], h[2], h[3] = byte(l), byte(l>>8), byte(l>>16), byte(l>>24)
					h[12], h[13] = 0xdd, 0x07
					if _, err := c.Write(append(h, out...)); err != nil {
						return
					}
				}
			}(c)
		}
	}()
	return l.Addr().String()
}

func TestMongoCheckSpeaksOpMsg(t *testing.T) {
	if env := os.Getenv("AGENT_TEST_MONGODB"); env != "" {
		o := runWithTimeout(runMongo, dbCheck("mongodb", env, nil))
		if o.Result.Status != "passed" || dataOf(t, o)["server_version"] == nil {
			t.Fatalf("real server: %+v", o.Result)
		}
		return
	}
	// No MongoDB server is assumed here: this one answers the three commands in the format a real
	// server uses (a double ok, a boolean role).
	addr := fakeMongo(t, map[string][]any{
		"hello":     {"ok", float64(1), "isWritablePrimary", true, "setName", "rs0", "maxWireVersion", int32(21)},
		"buildInfo": {"ok", float64(1), "version", "7.0.5"},
		"ping":      {"ok", float64(1)},
	})
	o := runWithTimeout(runMongo, dbCheck("mongodb", addr, nil))
	if o.Result.Status != "passed" {
		t.Fatalf("%+v", o.Result)
	}
	d := dataOf(t, o)
	if d["role"] != "primary" || d["setName"] != "rs0" || d["server_version"] != "7.0.5" || d["maxWireVersion"].(float64) != 21 {
		t.Fatalf("data: %v", d)
	}
	router := fakeMongo(t, map[string][]any{"hello": {"ok", float64(1), "msg", "isdbgrid"}, "buildInfo": {"ok", float64(1), "version", "6.0.1"}, "ping": {"ok", float64(1)}})
	if r := runWithTimeout(runMongo, dbCheck("mongodb", router, nil)); dataOf(t, r)["role"] != "mongos router" {
		t.Fatalf("%v", dataOf(t, r))
	}
	refused := fakeMongo(t, map[string][]any{"hello": {"ok", float64(0), "errmsg", "not allowed"}})
	if r := runWithTimeout(runMongo, dbCheck("mongodb", refused, nil)); r.Result.Status != "failed" || !strings.Contains(r.Result.Error, "refused hello") {
		t.Fatalf("%+v", r.Result)
	}
	if r := runWithTimeout(runMongo, dbCheck("mongodb", "127.0.0.1:1", nil)); r.Result.Status != "failed" || !strings.Contains(r.Result.Error, "Could not connect to 127.0.0.1:1") || dataOf(t, r)["failed_phase"] != "connect" {
		t.Fatalf("%+v", r.Result)
	}
	got := bsonDecode(bsonEncode("version", "7.0.5", "n", int32(3), "ok", float64(1), "up", true))
	if got["version"] != "7.0.5" || got["n"] != int32(3) || got["ok"] != float64(1) || got["up"] != true {
		t.Fatalf("bson round trip: %v", got)
	}
}

// ---- Domain expiry over RDAP

func rdapServer(t *testing.T, domain string, expires time.Time, extra string) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/domain/"+domain:
			w.Header().Set("Content-Type", "application/rdap+json")
			exp := ""
			if !expires.IsZero() {
				exp = fmt.Sprintf(`{"eventAction":"expiration","eventDate":%q},`, expires.UTC().Format(time.RFC3339))
			}
			fmt.Fprintf(w, `{"events":[%s{"eventAction":"registration","eventDate":"2015-03-01T00:00:00Z"},{"eventAction":"last changed","eventDate":"2026-01-02T03:04:05Z"}],
				"status":["client transfer prohibited"%s],"nameservers":[{"ldhName":"NS1.EXAMPLE.NET"},{"ldhName":"ns2.example.net"}],
				"entities":[{"roles":["registrar"],"vcardArray":["vcard",[["version",{},"text","4.0"],["fn",{},"text","Example Registrar, Inc."]]]}]}`, exp, extra)
		default:
			http.NotFound(w, r)
		}
	}))
}

func TestDomainExpiry(t *testing.T) {
	soon := rdapServer(t, "soon.example", time.Now().Add(10*24*time.Hour), "")
	defer soon.Close()
	far := rdapServer(t, "far.example", time.Now().Add(200*24*time.Hour), "")
	defer far.Close()
	past := rdapServer(t, "past.example", time.Now().Add(-3*24*time.Hour), "")
	defer past.Close()
	none := rdapServer(t, "none.example", time.Time{}, "")
	defer none.Close()
	gone := rdapServer(t, "gone.example", time.Now().Add(100*24*time.Hour), `,"pending delete"`)
	defer gone.Close()

	o := runWithTimeout(runDomain, dbCheck("domain", "far.example", map[string]any{"rdap_server": far.URL}))
	if o.Result.Status != "passed" {
		t.Fatalf("%+v", o.Result)
	}
	d := dataOf(t, o)
	if d["registrar"] != "Example Registrar, Inc." || int(d["days_left"].(float64)) < 198 || d["expires_at"] == nil || d["registered_at"] != "2015-03-01T00:00:00Z" {
		t.Fatalf("data: %v", d)
	}
	if ns := d["nameservers"].([]any); len(ns) != 2 || ns[0] != "ns1.example.net" {
		t.Fatalf("nameservers: %v", ns)
	}
	w := runWithTimeout(runDomain, dbCheck("domain", "soon.example", map[string]any{"rdap_server": soon.URL, "warn_days": 30}))
	if w.Result.Status != "failed" || !strings.Contains(w.Result.Error, "expires in 9 days") && !strings.Contains(w.Result.Error, "expires in 10 days") {
		t.Fatalf("inside the warning window: %+v", w.Result)
	}
	if ok := runWithTimeout(runDomain, dbCheck("domain", "soon.example", map[string]any{"rdap_server": soon.URL, "warn_days": 5})); ok.Result.Status != "passed" {
		t.Fatalf("outside a 5-day warning: %+v", ok.Result)
	}
	if e := runWithTimeout(runDomain, dbCheck("domain", "past.example", map[string]any{"rdap_server": past.URL})); e.Result.Status != "failed" || !strings.Contains(e.Result.Error, "expired on") {
		t.Fatalf("%+v", e.Result)
	}
	if n := runWithTimeout(runDomain, dbCheck("domain", "none.example", map[string]any{"rdap_server": none.URL})); n.Result.Status != "failed" || !strings.Contains(n.Result.Error, "does not publish an expiration date") {
		t.Fatalf("%+v", n.Result)
	}
	if g := runWithTimeout(runDomain, dbCheck("domain", "gone.example", map[string]any{"rdap_server": gone.URL})); g.Result.Status != "failed" || !strings.Contains(g.Result.Error, "deletion state") {
		t.Fatalf("%+v", g.Result)
	}
	if m := runWithTimeout(runDomain, dbCheck("domain", "missing.example", map[string]any{"rdap_server": far.URL})); m.Result.Status != "failed" || !strings.Contains(m.Result.Error, "is not registered") {
		t.Fatalf("%+v", m.Result)
	}
	if b := runWithTimeout(runDomain, dbCheck("domain", "http://x", nil)); b.Result.Status != "failed" {
		t.Fatalf("%+v", b.Result)
	}
}

func TestDomainFindsTheRegistryThroughTheIANAList(t *testing.T) {
	reg := rdapServer(t, "shop.example", time.Now().Add(90*24*time.Hour), "")
	defer reg.Close()
	boot := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `{"services":[[["com","net"],["https://other.invalid/"]],[["example"],[%q]]]}`, reg.URL+"/")
	}))
	defer boot.Close()
	bootMu.Lock()
	oldURL := bootURL
	bootURL, bootCache = boot.URL, nil
	bootMu.Unlock()
	defer func() { bootMu.Lock(); bootURL, bootCache = oldURL, nil; bootMu.Unlock() }()
	o := runWithTimeout(runDomain, dbCheck("domain", "shop.example", nil))
	if o.Result.Status != "passed" {
		t.Fatalf("%+v", o.Result)
	}
	if x := runWithTimeout(runDomain, dbCheck("domain", "thing.nordf", nil)); x.Result.Status != "failed" || !strings.Contains(x.Result.Error, "does not offer RDAP") {
		t.Fatalf("an unknown TLD says so: %+v", x.Result)
	}
}
