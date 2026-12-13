package main

import (
	"bytes"
	"context"
	"encoding/hex"
	"fmt"
	"net"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

// udpPreviewBytes is how much of a reply a run keeps, so the page can show what came back without storing a large datagram.
const udpPreviewBytes = 512

// udpBytes is a message written in a check's settings: plain text, or hex when hexed is set (spaces and colons between bytes are allowed).
func udpBytes(s string, hexed bool) ([]byte, error) {
	if !hexed {
		return []byte(s), nil
	}
	clean := strings.NewReplacer(" ", "", ":", "", "\n", "", "\t", "").Replace(s)
	b, err := hex.DecodeString(clean)
	if err != nil {
		return nil, fmt.Errorf("the message is not valid hex: %v", err)
	}
	return b, nil
}

// udpPreview is a reply as a person can read it: the text when it is text, else hex.
func udpPreview(b []byte) (string, string) {
	if len(b) > udpPreviewBytes {
		b = b[:udpPreviewBytes]
	}
	if utf8.Valid(b) && !bytes.ContainsFunc(b, func(r rune) bool { return r < 0x20 && r != '\n' && r != '\r' && r != '\t' }) {
		return string(b), "text"
	}
	return hex.EncodeToString(b), "hex"
}

// runUDP sends one datagram to host:port and waits for an answer. It passes when an answer comes back in time and, when the check asks for
// one, the answer holds the text (or bytes, or pattern) expected.
func runUDP(ctx context.Context, c Check) runOutput {
	host, port, err := net.SplitHostPort(c.Target)
	if err != nil || port == "" {
		return failedIn(stageConnect, fmt.Errorf("the target needs a port, as host:port"))
	}
	hexed := cfgBool(c.Config, "payload_hex", false)
	payload, err := udpBytes(cfgString(c.Config, "payload", ""), hexed)
	if err != nil {
		return failedIn(stageSend, err)
	}
	if len(payload) == 0 {
		return failedIn(stageSend, fmt.Errorf("there is no message to send"))
	}
	expect := cfgString(c.Config, "expect", "")
	match := cfgString(c.Config, "match", "contains") // contains, equals, regex
	maxRTT := cfgInt(c.Config, "max_rtt_ms", 0)

	steps := map[string]int64{}
	data := map[string]any{"bytes_sent": len(payload)}
	finish := func(status string, stage string, msg string, took time.Duration) runOutput {
		if stage != "" {
			data["failed_phase"] = stage
		}
		return runOutput{Result: Result{Status: status, Error: msg, Steps: steps, DurationMs: ms(took), Data: mustJSON(data)}}
	}

	start := time.Now()
	addr := net.JoinHostPort(host, port)
	if net.ParseIP(host) == nil {
		ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
		steps["dns"] = ms(time.Since(start))
		if err != nil {
			return dialFailure(err, c.Target, time.Since(start))
		}
		addr = net.JoinHostPort(ips[0].IP.String(), port)
	}
	var d net.Dialer
	conn, err := d.DialContext(ctx, "udp", addr)
	if err != nil {
		return dialFailure(err, c.Target, time.Since(start))
	}
	defer conn.Close()
	remote := conn.RemoteAddr().String()
	noteRemote(ctx, conn)
	data["remote_addr"] = remote
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}

	sent := time.Now()
	if _, err := conn.Write(payload); err != nil {
		return finish("failed", failStage(err, stageSend), fmt.Sprintf("Could not send to %s: %s", remote, cleanError(err)), time.Since(start))
	}
	buf := make([]byte, 65535)
	n, err := conn.Read(buf)
	rtt := time.Since(sent)
	if err != nil {
		o := noAnswer("UDP", remote, err)
		return finish("failed", failStage(err, stageReply), o.Result.Error, time.Since(start))
	}
	reply := buf[:n]
	steps["rtt"] = ms(rtt)
	data["bytes_received"] = n
	data["rtt_ms"] = float64(rtt.Microseconds()) / 1000
	preview, format := udpPreview(reply)
	data["reply"], data["reply_format"] = preview, format
	if n > udpPreviewBytes {
		data["reply_truncated"] = true
	}
	took := time.Since(start)

	if expect != "" {
		ok, why := udpMatches(reply, expect, match, cfgBool(c.Config, "expect_hex", false))
		if why != "" {
			return finish("failed", "", why, took)
		}
		if !ok {
			return finish("failed", "", fmt.Sprintf("The answer from %s does not %s the expected %s", remote, udpVerb(match), udpQuote(expect)), took)
		}
	}
	if maxRTT > 0 && rtt > time.Duration(maxRTT)*time.Millisecond {
		return finish("failed", "", fmt.Sprintf("The answer took %.1f ms, above the allowed %d ms", float64(rtt.Microseconds())/1000, maxRTT), took)
	}
	return finish("passed", "", "", took)
}

func udpVerb(match string) string {
	switch match {
	case "equals":
		return "equal"
	case "regex":
		return "match"
	}
	return "contain"
}

func udpQuote(s string) string {
	if len(s) > 80 {
		s = s[:80] + "…"
	}
	return fmt.Sprintf("%q", s)
}

// udpMatches says whether a reply is what the check expects; the second value is set when the expectation itself cannot be used.
func udpMatches(reply []byte, expect, match string, hexed bool) (bool, string) {
	if match == "regex" {
		re, err := regexp.Compile(expect)
		if err != nil {
			return false, fmt.Sprintf("The expected pattern is not a valid regular expression: %v", err)
		}
		return re.Match(reply), ""
	}
	want, err := udpBytes(expect, hexed)
	if err != nil {
		return false, "The expected answer is not valid hex"
	}
	if match == "equals" {
		return bytes.Equal(bytes.TrimRight(reply, "\r\n"), bytes.TrimRight(want, "\r\n")), ""
	}
	return bytes.Contains(reply, want), ""
}
