package main

import (
	"context"
	"crypto/md5"
	"crypto/sha1"
	"encoding/hex"
	"os"
	"strings"
	"testing"
	"time"
)

// RFC 3414 appendix A.3: the password "maplesyrup" localized to engine 000000000000000000000002.
func TestUSMKeyLocalization(t *testing.T) {
	engine, _ := hex.DecodeString("000000000000000000000002")
	if got := hex.EncodeToString(usmLocalKey(md5.New, "maplesyrup", engine)); got != "526f5eed9fcce26f8964c2930787d82b" {
		t.Fatalf("md5 key %s", got)
	}
	if got := hex.EncodeToString(usmLocalKey(sha1.New, "maplesyrup", engine)); got != "6695febc9288e36282235fc7151f128497b38f3f" {
		t.Fatalf("sha1 key %s", got)
	}
}

func TestUSMConfigErrors(t *testing.T) {
	for name, tc := range map[string]struct {
		cfg  map[string]any
		want string
	}{
		"no user":      {map[string]any{}, "user name"},
		"short auth":   {map[string]any{"user": "u", "auth_password": "short"}, "at least 8"},
		"priv no auth": {map[string]any{"user": "u", "priv_password": "privpass1234"}, "authentication password too"},
		"bad auth":     {map[string]any{"user": "u", "auth_password": "authpass1234", "auth_protocol": "rot13"}, "not supported"},
		"bad priv":     {map[string]any{"user": "u", "auth_password": "authpass1234", "priv_password": "privpass1234", "priv_protocol": "aes256"}, "not supported"},
	} {
		if _, err := newUSM(tc.cfg); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// With VANTAGEPROBE_TEST_SNMPD=host:port set to a real net-snmp agent that has the users created in
// agent/testdata/snmpd.conf, check every security level against it.
func TestSNMPv3AgainstNetSNMP(t *testing.T) {
	addr := os.Getenv("VANTAGEPROBE_TEST_SNMPD")
	if addr == "" {
		t.Skip("VANTAGEPROBE_TEST_SNMPD not set")
	}
	run := func(cfg map[string]any) runOutput {
		cfg["version"] = "3"
		cfg["oids"] = []any{map[string]any{"oid": oidSysName, "name": "sysName"}}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		return runSNMP(ctx, Check{Target: addr, Config: cfg})
	}
	pw := "authpass1234"
	pr := "privpass1234"
	good := map[string]map[string]any{
		"md5/des":         {"user": "mdes", "auth_protocol": "md5", "auth_password": pw, "priv_protocol": "des", "priv_password": pr},
		"sha/aes":         {"user": "msha", "auth_protocol": "sha", "auth_password": pw, "priv_protocol": "aes", "priv_password": pr},
		"sha256/aes":      {"user": "s256", "auth_protocol": "sha256", "auth_password": pw, "priv_protocol": "aes", "priv_password": pr},
		"auth only":       {"user": "authonly", "auth_protocol": "sha", "auth_password": pw},
		"no auth no priv": {"user": "anon"},
	}
	for name, cfg := range good {
		out := run(cfg)
		if out.Result.Status != "passed" {
			t.Errorf("%s: %s", name, out.Result.Error)
			continue
		}
		if !strings.Contains(string(out.Result.Data), "test-device") {
			t.Errorf("%s: data %s", name, out.Result.Data)
		}
	}
	bad := map[string]struct {
		cfg  map[string]any
		want string
	}{
		"wrong auth password": {map[string]any{"user": "msha", "auth_protocol": "sha", "auth_password": "wrongpass1234", "priv_protocol": "aes", "priv_password": pr}, "authentication"},
		"wrong user":          {map[string]any{"user": "nobody", "auth_protocol": "sha", "auth_password": pw}, "user name"},
		"too little security": {map[string]any{"user": "msha", "auth_protocol": "sha", "auth_password": pw}, "authorizationError"},
	}
	for name, tc := range bad {
		out := run(tc.cfg)
		if out.Result.Status == "passed" || !strings.Contains(out.Result.Error, tc.want) {
			t.Errorf("%s: %s %q", name, out.Result.Status, out.Result.Error)
		}
	}
}

// The privacy ciphers must change the data and give it back: a cipher that returns its input, or nothing, would
// still "work" against itself while no real device could read it.
func TestUSMPrivacyRoundTrip(t *testing.T) {
	key := make([]byte, 20)
	for i := range key {
		key[i] = byte(i + 1)
	}
	salt := []byte{1, 2, 3, 4, 5, 6, 7, 8}
	plain := []byte("a scoped PDU that is longer than one cipher block")
	enc := aesCrypt(key, 3, 12345, salt, plain, true)
	if len(enc) != len(plain) || string(enc) == string(plain) || strings.Count(string(enc), "\x00") == len(enc) {
		t.Fatalf("aes did not encrypt: %x", enc)
	}
	if got := aesCrypt(key, 3, 12345, salt, enc, false); string(got) != string(plain) {
		t.Fatalf("aes round trip gave %q", got)
	}
	padded := append([]byte(nil), plain[:48]...) // DES works on whole 8-byte blocks
	enc = desCrypt(key, salt, padded, true)
	if string(enc) == string(padded) {
		t.Fatal("des did not encrypt")
	}
	if got := desCrypt(key, salt, enc, false); string(got) != string(padded) {
		t.Fatalf("des round trip gave %q", got)
	}
}
