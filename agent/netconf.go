package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Proxy and certificate settings for everything the agent does over HTTPS.
//
//	HTTP_PROXY, HTTPS_PROXY, NO_PROXY   the usual variables. Used to reach the control plane, by http and api checks,
//	                                    by BGP lookups, git and npm, and by Chrome for browser checks.
//	EXTRA_CA_CERTS                      a PEM file, or a folder of .pem/.crt/.cer files, with your own or your
//	                                    proxy's certificate authority. Trusted by all of the above, including the
//	                                    ssl check's chain verdict. Chrome gets them through its NSS store (certutil).
//
// A check can override the proxy ("direct", or a proxy URL) and can skip certificate verification
// (insecure_tls).

var (
	caOnce   sync.Once
	trustMu  sync.RWMutex
	caPool   *x509.CertPool // system roots plus the extra CAs; nil when nothing was added
	caCount  int
	caExtra  []byte   // the extra certificates only, PEM: EXTRA_CA_CERTS's, then the control plane's
	envCAs   []byte   // from EXTRA_CA_CERTS, read once
	cpCAs    []byte   // from the team's certificate store in the control plane, kept up to date
	caSystem []string // where the system bundle may live, for building a combined file
	trustDir string   // where the files for subprocesses are written, once setupTrust has run
	// how many certificates the last import put in Chrome's store, so slots no longer used are removed
	chromeSlots int
)

func init() {
	caSystem = []string{"/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"}
}

// certFiles lists the certificate files under EXTRA_CA_CERTS (a file, or a folder of *.pem, *.crt,
// *.cer).
func certFiles(path string) []string {
	if path == "" {
		return nil
	}
	st, err := os.Stat(path)
	if err != nil {
		log.Printf("EXTRA_CA_CERTS %q: %v", path, err)
		return nil
	}
	if !st.IsDir() {
		return []string{path}
	}
	var out []string
	for _, pat := range []string{"*.pem", "*.crt", "*.cer"} {
		m, _ := filepath.Glob(filepath.Join(path, pat))
		out = append(out, m...)
	}
	return out
}

// splitPEM returns each CERTIFICATE block in data as its own PEM.
func splitPEM(data []byte) [][]byte {
	var out [][]byte
	for {
		var b *pem.Block
		b, data = pem.Decode(data)
		if b == nil {
			return out
		}
		if b.Type == "CERTIFICATE" {
			out = append(out, pem.EncodeToMemory(b))
		}
	}
}

// loadTrust reads EXTRA_CA_CERTS once. It never fails the agent: unreadable files are logged and
// skipped.
func loadTrust() {
	caOnce.Do(func() {
		for _, f := range certFiles(os.Getenv("EXTRA_CA_CERTS")) {
			data, err := os.ReadFile(f)
			if err != nil {
				log.Printf("EXTRA_CA_CERTS: cannot read %s: %v", f, err)
				continue
			}
			certs := splitPEM(data)
			if len(certs) == 0 {
				log.Printf("EXTRA_CA_CERTS: %s holds no PEM certificate (is it DER? convert with: openssl x509 -inform der -in file.cer -out file.pem)", f)
			}
			for _, c := range certs {
				envCAs = append(envCAs, c...)
			}
		}
		trustMu.Lock()
		rebuildTrust()
		trustMu.Unlock()
	})
}

// rebuildTrust puts the pool together from the system's roots and both sets of extra certificates, each once. Called with trustMu held.
func rebuildTrust() {
	pool, err := x509.SystemCertPool()
	if err != nil || pool == nil {
		pool = x509.NewCertPool()
	}
	seen := map[string]bool{}
	var extra []byte
	n := 0
	for _, c := range append(splitPEM(envCAs), splitPEM(cpCAs)...) {
		if seen[string(c)] {
			continue
		}
		seen[string(c)] = true
		if pool.AppendCertsFromPEM(c) {
			extra = append(extra, c...)
			n++
		}
	}
	caExtra, caCount = extra, n
	if n > 0 {
		caPool = pool
	} else {
		caPool = nil
	}
}

// trustPool is the CA set to verify servers against. nil means "the system default". It follows the
// control plane's certificate store as it changes, so every check made after a change uses it.
func trustPool() *x509.CertPool {
	loadTrust()
	trustMu.RLock()
	defer trustMu.RUnlock()
	return caPool
}

// setupTrust makes every default HTTP client in the agent trust the extra CAs, writes the files
// subprocesses use, and imports the certificates into Chrome's store. Called once at startup with a
// folder it may write to; the control plane's certificates from the last run are taken from there, so
// they are trusted before the control plane answers again.
func setupTrust(dir string) {
	loadTrust()
	trustMu.Lock()
	trustDir = dir
	if b, err := os.ReadFile(filepath.Join(dir, "ca-controlplane.pem")); err == nil {
		cpCAs = b
		rebuildTrust()
	}
	pool := caPool
	trustMu.Unlock()
	if pool != nil {
		if t, ok := http.DefaultTransport.(*http.Transport); ok {
			if t.TLSClientConfig == nil {
				t.TLSClientConfig = &tls.Config{}
			}
			t.TLSClientConfig.RootCAs = pool
		}
	}
	writeTrustFiles()
}

// setControlPlaneCAs takes the team's certificates from the control plane. It reports whether they
// changed; when they did, the files for subprocesses and Chrome's store are brought up to date and the
// certificates are kept for the next start.
func setControlPlaneCAs(pemData []byte) (bool, error) {
	loadTrust()
	certs := splitPEM(pemData)
	if len(strings.TrimSpace(string(pemData))) > 0 && len(certs) == 0 {
		return false, errors.New("the control plane sent no PEM certificate")
	}
	var clean []byte
	for _, c := range certs {
		clean = append(clean, c...)
	}
	trustMu.Lock()
	if string(clean) == string(cpCAs) {
		trustMu.Unlock()
		return false, nil
	}
	cpCAs = clean
	rebuildTrust()
	dir := trustDir
	trustMu.Unlock()
	if dir != "" {
		f := filepath.Join(dir, "ca-controlplane.pem")
		if len(clean) == 0 {
			_ = os.Remove(f)
		} else if err := os.WriteFile(f, clean, 0o644); err != nil {
			log.Printf("trust: cannot keep the control plane's certificates in %s: %v", f, err)
		}
	}
	writeTrustFiles()
	return true, nil
}

// writeTrustFiles writes ca-extra.pem and ca-bundle.pem for git, npm and the browser tests, and imports
// the certificates into Chrome's store.
func writeTrustFiles() {
	trustMu.RLock()
	dir, extra, n, fromEnv := trustDir, caExtra, caCount, len(splitPEM(envCAs))
	trustMu.RUnlock()
	if dir == "" {
		return
	}
	if n == 0 {
		trustMu.Lock()
		subprocessEnvVars = nil
		trustMu.Unlock()
		if chromeSlots > 0 {
			importIntoChrome(nil)
		}
		return
	}
	_ = os.MkdirAll(dir, 0o755)
	extraFile := filepath.Join(dir, "ca-extra.pem")
	if err := os.WriteFile(extraFile, extra, 0o644); err != nil {
		log.Printf("trust: cannot write %s: %v", extraFile, err)
	} else {
		combined := append([]byte{}, extra...)
		for _, sys := range caSystem {
			if b, err := os.ReadFile(sys); err == nil {
				combined = append(append([]byte{}, b...), extra...)
				break
			}
		}
		bundle := filepath.Join(dir, "ca-bundle.pem")
		_ = os.WriteFile(bundle, combined, 0o644)
		trustMu.Lock()
		subprocessEnvVars = []string{"NODE_EXTRA_CA_CERTS=" + extraFile, "GIT_SSL_CAINFO=" + bundle, "SSL_CERT_FILE=" + bundle}
		trustMu.Unlock()
	}
	chrome := importIntoChrome(extra)
	log.Printf("trust: %d extra CA certificate(s), %d from EXTRA_CA_CERTS and the rest from the control plane; Chrome: %s", n, fromEnv, chrome)
}

// subprocessEnvVars is added to the environment of git, npm and Playwright so they trust the extra
// CAs too.
var subprocessEnvVars []string

// subprocessEnv returns the environment for a child process.
func subprocessEnv(extra ...string) []string {
	trustMu.RLock()
	ca := append([]string{}, subprocessEnvVars...)
	trustMu.RUnlock()
	return append(append(withoutCredentials(os.Environ()), ca...), extra...)
}

// withoutCredentials drops the agent's own credentials (its token and the logins it uses to reach
// secret stores) from what a test, git or npm inherits: a browser test is code someone wrote, and it
// has no need to read them.
func withoutCredentials(env []string) []string {
	out := make([]string, 0, len(env))
	for _, kv := range env {
		name := strings.ToUpper(kv[:strings.IndexByte(kv+"=", '=')])
		drop := name == "AGENT_TOKEN" || name == "AGENT_TOKEN_FILE" || name == "GOOGLE_APPLICATION_CREDENTIALS"
		for _, p := range []string{"VAULT_", "CONJUR_", "CCP_", "AWS_", "AZURE_", "VANTAGEPROBE_EXT_", "VANTAGEPROBE_SECRETS_"} {
			if strings.HasPrefix(name, p) {
				drop = true
			}
		}
		if !drop {
			out = append(out, kv)
		}
	}
	return out
}

// importIntoChrome adds the certificates to the NSS store Chromium reads (~/.pki/nssdb). It reports
// what happened.
func importIntoChrome(extra []byte) string {
	certutil, err := exec.LookPath(getenv("CERTUTIL_BIN", "certutil"))
	if err != nil {
		return "not imported (certutil is not installed; browser checks will not trust the extra CAs)"
	}
	home := os.Getenv("HOME")
	if home == "" {
		home = "/root"
	}
	db := "sql:" + filepath.Join(home, ".pki", "nssdb")
	if err := os.MkdirAll(filepath.Join(home, ".pki", "nssdb"), 0o755); err != nil {
		return "not imported (" + err.Error() + ")"
	}
	if _, err := os.Stat(filepath.Join(home, ".pki", "nssdb", "cert9.db")); err != nil {
		if out, err := exec.Command(certutil, "-d", db, "-N", "--empty-password").CombinedOutput(); err != nil {
			return "not imported (cannot create the store: " + firstLine(string(out), err) + ")"
		}
	}
	tmp, err := os.MkdirTemp("", "ca-import-")
	if err != nil {
		return "not imported (" + err.Error() + ")"
	}
	defer os.RemoveAll(tmp)
	ok := 0
	certs := splitPEM(extra)
	// slots a smaller set no longer uses: a certificate taken out of the control plane's store stops being trusted by the browser too
	for i := len(certs); i < chromeSlots; i++ {
		_ = exec.Command(certutil, "-d", db, "-D", "-n", fmt.Sprintf("vantageprobe-extra-%d", i)).Run()
	}
	chromeSlots = len(certs)
	for i, c := range certs {
		name := fmt.Sprintf("vantageprobe-extra-%d", i)
		f := filepath.Join(tmp, name+".pem")
		if os.WriteFile(f, c, 0o600) != nil {
			continue
		}
		_ = exec.Command(certutil, "-d", db, "-D", "-n", name).Run() // replace an earlier import of the same slot
		if out, err := exec.Command(certutil, "-d", db, "-A", "-t", "C,,", "-n", name, "-i", f).CombinedOutput(); err != nil {
			log.Printf("trust: certutil could not import certificate %d: %s", i, firstLine(string(out), err))
			continue
		}
		ok++
	}
	return fmt.Sprintf("%d imported", ok)
}

// proxyChoice says how a check reaches the network: "" = the agent's HTTP(S)_PROXY, "direct", or a
// proxy URL.
// A browser check keeps its proxy in the browser settings (pw_proxy) as well as under Connection (proxy); the control plane copies the first into the
// second, and a job that reaches the agent some other way (a test tried from the editor, an older control plane) still means the same by it.
func proxyChoice(c Check) string {
	if v := strings.TrimSpace(cfgString(c.Config, "proxy", "")); v != "" {
		return v
	}
	if c.Type == "browser" {
		return strings.TrimSpace(cfgString(c.Config, "pw_proxy", ""))
	}
	return ""
}

// proxyFunc turns a check's proxy choice into a transport proxy function.
func proxyFunc(choice string) (func(*http.Request) (*url.URL, error), error) {
	switch choice {
	case "":
		return http.ProxyFromEnvironment, nil
	case "direct":
		return nil, nil
	}
	u, err := url.Parse(choice)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https" && u.Scheme != "socks5") {
		return nil, fmt.Errorf("invalid proxy %q: use direct, or http://host:port, https://host:port or socks5://host:port", redactProxy(choice))
	}
	return http.ProxyURL(u), nil
}

// redactProxy hides a password in a proxy URL before it is put in an error message.
func redactProxy(s string) string {
	if u, err := url.Parse(s); err == nil && u.User != nil {
		return u.Redacted()
	}
	return s
}

// transportFor builds the HTTP transport for one check: its proxy choice, the trusted CAs, and
// insecure_tls.
func transportFor(c Check) (*http.Transport, error) {
	pf, err := proxyFunc(proxyChoice(c))
	if err != nil {
		return nil, err
	}
	cfg := &tls.Config{RootCAs: trustPool()}
	if b, _ := c.Config["insecure_tls"].(bool); b {
		cfg.InsecureSkipVerify = true
	}
	switch cfgString(c.Config, "tls_min", "") {
	case "1.2":
		cfg.MinVersion = tls.VersionTLS12
	case "1.3":
		cfg.MinVersion = tls.VersionTLS13
	}
	// mutual TLS: the certificate and key are PEM text the check names as secrets, filled in before the run
	if certPEM, keyPEM := cfgString(c.Config, "client_cert", ""), cfgString(c.Config, "client_key", ""); certPEM != "" || keyPEM != "" {
		if secretRef.MatchString(certPEM) || secretRef.MatchString(keyPEM) {
			return nil, errors.New("the client certificate's secret was not available to this run")
		}
		pair, err := tls.X509KeyPair([]byte(certPEM), []byte(keyPEM))
		if err != nil {
			return nil, fmt.Errorf("the client certificate could not be used: %v", err)
		}
		cfg.Certificates = []tls.Certificate{pair}
	}
	tr := &http.Transport{DisableKeepAlives: true, Proxy: pf, TLSClientConfig: cfg}
	if dial := checkDialer(c); dial != nil {
		tr.DialContext = dial
	}
	return tr, nil
}

// checkDialer is how a check's connections are made when it asks for something the system would not do on its own: only IPv4 or only IPv6, or a fixed
// address for the site's name in place of DNS (one server behind a load balancer; a new server before the DNS change). The fixed address is only used
// for the site's own name: a connection to a proxy, or to a site a redirect points at, is made as usual. nil when the check asks for neither.
func checkDialer(c Check) func(ctx context.Context, network, addr string) (net.Conn, error) {
	network := "tcp"
	switch cfgString(c.Config, "ip_version", "") {
	case "4":
		network = "tcp4"
	case "6":
		network = "tcp6"
	}
	fixed := strings.TrimSpace(cfgString(c.Config, "resolve", ""))
	if fixed != "" && net.ParseIP(fixed) == nil {
		fixed = ""
	}
	if network == "tcp" && fixed == "" {
		return nil
	}
	site := ""
	if u, err := url.Parse(c.Target); err == nil {
		site = u.Hostname()
	}
	d := &net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}
	return func(ctx context.Context, _, addr string) (net.Conn, error) {
		if host, port, err := net.SplitHostPort(addr); err == nil && fixed != "" && strings.EqualFold(host, site) {
			addr = net.JoinHostPort(fixed, port)
		}
		return d.DialContext(ctx, network, addr)
	}
}

// browserNet is what Chrome should use for one browser check: a proxy server (empty = none), the
// hosts that skip it,
// and whether to ignore certificate errors. The check's own choice wins over the agent's
// HTTP(S)_PROXY.
func browserNet(c Check) (proxy, bypass string, insecure bool) {
	own := strings.Join(cfgStringList(c.Config, "pw_proxy_bypass"), ",") // the browser settings' Proxy bypass list, one host per line
	switch choice := proxyChoice(c); choice {
	case "":
		if pacURL(c) != "" { // the PAC file decides, per address (see writeNetConfig)
			break
		}
		for _, k := range []string{"HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"} {
			if v := os.Getenv(k); v != "" {
				proxy = v
				break
			}
		}
		for _, k := range []string{"NO_PROXY", "no_proxy"} {
			if v := os.Getenv(k); v != "" {
				bypass = v
				break
			}
		}
	case "direct":
	default:
		proxy = choice
	}
	if own != "" && proxy != "" {
		bypass = strings.Trim(bypass+","+own, ",")
	}
	insecure, _ = c.Config["insecure_tls"].(bool)
	return
}

// proxySignIn is the browser setting "Proxy sign-in" (user:password, the password filled in from a secret before the run): for a proxy that asks
// for a password and is not named with one in its address, which is the case for a proxy the PAC file picks and the agent's own HTTPS_PROXY.
func proxySignIn(c Check) (user, pass string, ok bool) {
	v := strings.TrimSpace(cfgString(c.Config, "pw_proxy_auth", ""))
	if v == "" || secretRef.MatchString(v) {
		return "", "", false
	}
	user, pass, ok = strings.Cut(v, ":")
	return user, pass, ok && user != ""
}

// pacURL is the proxy auto-configuration file a browser check uses (the browser setting PAC file), when the check names no proxy of its own:
// a proxy the check names, or "direct", is a more specific choice than the team's PAC file.
func pacURL(c Check) string {
	if proxyChoice(c) != "" {
		return ""
	}
	return strings.TrimSpace(cfgString(c.Config, "pw_proxy_pac", ""))
}

// writeNetConfig writes a Playwright config next to the deployed one that imports it and adds the
// proxy and
// certificate settings, so they apply whatever config the tests project already has (including
// copies deployed
// before this feature existed). It returns "" when there is nothing to add.
func writeNetConfig(testsDir string, jobID int64, c Check) (path string, err error) {
	proxy, bypass, insecure := browserNet(c)
	device := cfgString(c.Config, "device", "")
	tp := cfgString(c.Config, "_traceparent", "")
	top, pwUse := pwOverrides(c.Config)
	rules := hostRules(c.Config)
	certLine, cerr := clientCertLine(c)
	if cerr != nil {
		return "", cerr
	}
	pac := pacURL(c)
	if proxy == "" && pac == "" && proxyChoice(c) != "direct" && !insecure && device == "" && tp == "" && len(top) == 0 && len(pwUse) == 0 && rules == "" && certLine == "" && os.Getenv("MONITOR_CHROMIUM_SANDBOX") != "1" {
		return "", nil
	}
	net := map[string]any{}
	for k, v := range pwUse { // what the check and the team chose for the browser (see pwOverrides); the network settings below win where they overlap
		net[k] = v
	}
	if tp != "" {
		h := map[string]string{}
		if own, ok := net["extraHTTPHeaders"].(map[string]string); ok {
			for k, v := range own {
				h[k] = v
			}
		}
		h["traceparent"] = tp
		net["extraHTTPHeaders"] = h
	}
	if insecure {
		net["ignoreHTTPSErrors"] = true
	}
	if proxy != "" {
		u, perr := url.Parse(proxy)
		if perr != nil || u.Host == "" {
			return "", fmt.Errorf("invalid proxy %q", redactProxy(proxy))
		}
		p := map[string]any{"server": u.Scheme + "://" + u.Host}
		if u.User != nil {
			p["username"] = u.User.Username()
			if pw, ok := u.User.Password(); ok {
				p["password"] = pw
			}
		} else if user, pass, ok := proxySignIn(c); ok {
			p["username"], p["password"] = user, pass
		}
		if bypass != "" {
			p["bypass"] = bypass
		}
		net["proxy"] = p
	}
	b, _ := json.Marshal(net)
	src := "import base from './playwright.config';\n"
	if device != "" {
		// A device profile sets viewport, user agent, touch and scale. Its own browser is dropped:
		// the check chooses the engine (pw_browser).
		dj, _ := json.Marshal(device)
		src += "import { devices } from '@playwright/test';\n" +
			"const dev: any = { ...((devices as any)[" + string(dj) + "] || (() => { throw new Error('unknown device ' + " + string(dj) + "); })()) };\n" +
			"delete dev.defaultBrowserType;\n" +
			"const net: any = { ...dev, ..." + string(b) + " };\n" +
			"if (net.browserName === 'firefox') delete net.isMobile; // Firefox has no mobile mode; the size, touch and user agent still apply\n"
	} else {
		src += "const net: any = " + string(b) + ";\n"
	}
	src += certLine
	tj, _ := json.Marshal(top)
	args := []string{} // never nil: a nil slice is written as null
	if rules != "" {
		args = append(args, "--host-resolver-rules="+rules)
	}
	ff := map[string]any{} // Firefox reads its proxy from preferences
	var signIn map[string]string
	if proxyChoice(c) == "direct" {
		// "direct" means no proxy, whatever the machine says: Chromium on Linux would otherwise read http_proxy and https_proxy from the environment
		args = append(args, "--no-proxy-server")
	}
	if pac != "" {
		args = append(args, "--proxy-pac-url="+pac)
		ff["network.proxy.type"] = 2
		ff["network.proxy.autoconfig_url"] = pac
		// Playwright answers a proxy's request for a password only with the credentials of a proxy it was launched with. Chromium lets the PAC file
		// win over a launch proxy, so a placeholder that nothing connects to carries the credentials, and the proxy the PAC file picks gets them.
		if user, pass, ok := proxySignIn(c); ok {
			signIn = map[string]string{"server": "http://127.0.0.1:9", "username": user, "password": pass}
		}
	}
	aj, _ := json.Marshal(args)
	sj, _ := json.Marshal(signIn)
	fj, _ := json.Marshal(ff)
	// launch arguments are added to the ones the repository's configuration has (its Chrome, its flags), never put in their place
	src += "const cfg: any = base;\n" +
		"const top: any = " + string(tj) + ";\n" +
		"const args: string[] = " + string(aj) + ";\n" +
		"const ff: any = " + string(fj) + ";\n" +
		"const signIn: any = " + string(sj) + ";\n" +
		// where the agent turned Chromium's sandbox on, a repository's configuration cannot turn it off again
		"const sb = process.env.MONITOR_CHROMIUM_SANDBOX === '1';\n" +
		"const keep = (a: string[]) => (sb ? a.filter((x) => x !== '--no-sandbox') : a);\n" +
		"const lo = (...us: any[]) => { const all: any = Object.assign({}, ...us.map((u) => (u && u.launchOptions) || {})); const own: string[] = us.flatMap((u) => (u && u.launchOptions && u.launchOptions.args) || []); if (!args.length) return sb ? { launchOptions: { ...all, chromiumSandbox: true, args: keep(own) } } : {}; return { launchOptions: { ...all, ...(sb ? { chromiumSandbox: true } : {}), ...(signIn ? { proxy: signIn } : {}), args: keep([...own, ...args]) } }; };\n" +
		// another engine than Chromium: the repository's Chrome (executablePath, channel) and its Chromium flags would not start it
		"const other = !!net.browserName && net.browserName !== 'chromium';\n" +
		"const eng = (u: any) => (other ? { launchOptions: net.browserName === 'firefox' && Object.keys(ff).length ? { firefoxUserPrefs: ff } : {}, channel: undefined } : lo(...u));\n" +
		"export default { ...cfg, ...top, expect: { ...(cfg.expect || {}), ...(top.expect || {}) }, use: { ...(cfg.use || {}), ...net, ...eng([cfg.use]) }, projects: (cfg.projects || []).map((p: any) => ({ ...p, use: { ...(p.use || {}), ...net, ...eng([cfg.use, p.use]) } })) };\n"
	path = filepath.Join(testsDir, fmt.Sprintf(".vantageprobe-net-%d.config.ts", jobID))
	return path, os.WriteFile(path, []byte(src), 0o600) // 0600: it can hold proxy credentials
}

// clientCertLine is the overlay's line that offers the check's client certificate (mutual TLS) to its own site, in every engine. The PEM goes into
// the overlay file, which is private (0600) and removed after the run, as proxy credentials are. A certificate whose secret was not provided fails
// the run and says so, rather than reaching a site that will refuse the browser.
func clientCertLine(c Check) (string, error) {
	cert, key := strings.TrimSpace(cfgString(c.Config, "pw_client_cert", "")), strings.TrimSpace(cfgString(c.Config, "pw_client_key", ""))
	if cert == "" && key == "" {
		return "", nil
	}
	if err := unfilled(map[string]string{"the client certificate": cert, "its private key": key}); err != nil {
		return "", err
	}
	if cert == "" || key == "" {
		return "", errors.New("a client certificate needs both the certificate and its private key")
	}
	if _, err := tls.X509KeyPair([]byte(cert), []byte(key)); err != nil {
		return "", fmt.Errorf("the client certificate could not be used: %v", err)
	}
	u, err := url.Parse(c.Target)
	if err != nil || u.Host == "" {
		return "", fmt.Errorf("a client certificate is offered to the check's own site, and %q is not an address", c.Target)
	}
	origin, _ := json.Marshal(u.Scheme + "://" + u.Host)
	cj, _ := json.Marshal(cert)
	kj, _ := json.Marshal(key)
	return "net.clientCertificates = [{ origin: " + string(origin) + ", cert: Buffer.from(" + string(cj) + "), key: Buffer.from(" + string(kj) + ") }];\n", nil
}

// logProxy says at startup which proxy the agent will use, so a misconfiguration is visible in the
// first log lines.
func logProxy() {
	pick := func(keys ...string) string {
		for _, k := range keys {
			if v := os.Getenv(k); v != "" {
				return redactProxy(v)
			}
		}
		return "(none)"
	}
	log.Printf("proxy: HTTPS_PROXY=%s HTTP_PROXY=%s NO_PROXY=%s", pick("HTTPS_PROXY", "https_proxy"), pick("HTTP_PROXY", "http_proxy"), pick("NO_PROXY", "no_proxy"))
}
