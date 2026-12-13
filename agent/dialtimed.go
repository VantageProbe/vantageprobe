package main

import (
	"context"
	"net"
	"time"
)

// A TCP connection by name has two parts that can fail and be slow on their own: finding the addresses, and connecting to one. dialTimed makes them
// separately so a slow resolver is not reported as a slow connection (an HTTP check already tells them apart). The connection follows what the
// standard library's dialer does for a name with both IPv4 and IPv6 addresses (RFC 8305): the first family is tried address by address, and if it
// has not answered after the fallback delay, or has failed, the other family is tried at the same time; the first connection wins.

// fallbackDelay is how long the first address family has before the other one starts.
const fallbackDelay = 300 * time.Millisecond

// dialInfo says how long the name lookup took, and whether there was one (an address given as numbers has none).
type dialInfo struct {
	DNS    time.Duration
	Looked bool
}

// record puts the parts of a dial that began at start into the steps of a run: "dns" when a name was looked up, and "connect" as the rest.
func (di dialInfo) record(steps map[string]int64, start time.Time) {
	if di.Looked {
		steps["dns"] = ms(di.DNS)
	}
	steps["connect"] = ms(time.Since(start) - di.DNS)
}

// remoteKey holds, in a run's context, where the address its connection reached is noted (see withRemote).
type remoteKey struct{}

// withRemote returns a context in which dialTimed notes the address a check's connection reached, so a run can say which server answered
// (a name can stand for several), whatever kind of check it is.
func withRemote(ctx context.Context) (context.Context, *string) {
	at := new(string)
	return context.WithValue(ctx, remoteKey{}, at), at
}

func noteRemote(ctx context.Context, c net.Conn) {
	if c != nil {
		noteAddr(ctx, c.RemoteAddr().String())
	}
}

func noteAddr(ctx context.Context, addr string) {
	if at, ok := ctx.Value(remoteKey{}).(*string); ok && *at == "" {
		*at = addr
	}
}

func dialTimed(ctx context.Context, d *net.Dialer, network, addr string) (net.Conn, dialInfo, error) {
	c, di, err := dialTimedRaw(ctx, d, network, addr)
	if err == nil {
		noteRemote(ctx, c)
	}
	return c, di, err
}

func dialTimedRaw(ctx context.Context, d *net.Dialer, network, addr string) (net.Conn, dialInfo, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil || host == "" || net.ParseIP(host) != nil || network != "tcp" {
		c, derr := d.DialContext(ctx, network, addr)
		return c, dialInfo{}, derr
	}
	resolver := d.Resolver
	if resolver == nil {
		resolver = net.DefaultResolver
	}
	t0 := time.Now()
	addrs, err := resolver.LookupIPAddr(ctx, host)
	info := dialInfo{DNS: time.Since(t0), Looked: true}
	if err != nil {
		return nil, info, err
	}
	conn, err := dialAddrs(ctx, d, port, addrs)
	return conn, info, err
}

type dialResult struct {
	conn net.Conn
	err  error
}

// dialAddrs connects to one of the addresses: the first family in the list one address after another, the other family joining after fallbackDelay or as
// soon as the first has failed.
func dialAddrs(ctx context.Context, d *net.Dialer, port string, addrs []net.IPAddr) (net.Conn, error) {
	return dialAddrsWith(ctx, addrs, func(ctx context.Context, a net.IPAddr) (net.Conn, error) {
		return d.DialContext(ctx, "tcp", net.JoinHostPort(a.String(), port))
	})
}

// dialAddrsWith is dialAddrs with the connection to one address given as a function.
func dialAddrsWith(ctx context.Context, addrs []net.IPAddr, dial func(context.Context, net.IPAddr) (net.Conn, error)) (net.Conn, error) {
	var first, second []net.IPAddr
	for _, a := range addrs {
		if (a.IP.To4() == nil) == (addrs[0].IP.To4() == nil) {
			first = append(first, a)
		} else {
			second = append(second, a)
		}
	}
	try := func(ctx context.Context, list []net.IPAddr) dialResult {
		var last error
		for _, a := range list {
			c, err := dial(ctx, a)
			if err == nil {
				return dialResult{conn: c}
			}
			last = err
			if ctx.Err() != nil {
				break
			}
		}
		return dialResult{err: last}
	}
	if len(second) == 0 {
		r := try(ctx, first)
		return r.conn, r.err
	}
	raceCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	results := make(chan dialResult, 2)
	start := func(list []net.IPAddr) { go func() { results <- try(raceCtx, list) }() }
	start(first)
	pending, fallbackStarted := 1, false
	timer := time.NewTimer(fallbackDelay)
	defer timer.Stop()
	var firstErr error
	closeStragglers := func() {
		go func() {
			for ; pending > 0; pending-- {
				if r := <-results; r.conn != nil {
					r.conn.Close()
				}
			}
		}()
	}
	for pending > 0 {
		select {
		case r := <-results:
			pending--
			if r.err == nil {
				closeStragglers()
				return r.conn, nil
			}
			if firstErr == nil {
				firstErr = r.err
			}
			if !fallbackStarted {
				fallbackStarted = true
				pending++
				start(second)
			}
		case <-timer.C:
			if !fallbackStarted {
				fallbackStarted = true
				pending++
				start(second)
			}
		case <-ctx.Done():
			closeStragglers()
			return nil, ctx.Err()
		}
	}
	return nil, firstErr
}
