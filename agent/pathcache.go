package main

import (
	"sync"
	"time"
)

// The network path is part of every check by default. Tracing it takes seconds and a few packets, so it is not done on every run of a check that
// runs every minute: a path measured in the last few minutes is reused (and says when it was measured), and a failing run measures afresh, since
// that is when the path is wanted.

const defaultPathEvery = 5 * time.Minute

type cachedPath struct {
	hops []Hop
	note string
	mp   *MultiPath
	at   time.Time
}

var (
	pathMu    sync.Mutex
	pathCache = map[string]cachedPath{}
	pathBusy  = map[string]*sync.Mutex{} // one measurement of a path at a time: a second caller waits and then reads what the first found
)

func busyFor(key string) *sync.Mutex {
	pathMu.Lock()
	defer pathMu.Unlock()
	m := pathBusy[key]
	if m == nil {
		m = &sync.Mutex{}
		pathBusy[key] = m
	}
	return m
}

// pathReuse is how long a measured path is reused (network_path_every_s on the check, one to sixty minutes).
func pathReuse(c Check) time.Duration {
	return time.Duration(clampInt(cfgInt(c.Config, "network_path_every_s", int(defaultPathEvery/time.Second)), 60, 3600)) * time.Second
}

// pathFor returns the path under key: the one measured within ttl, or a fresh one (measure is called, and its result kept). fresh forces a new one.
// The time it was measured is returned so the run can say it. mp is what several flows found, when more than one was traced.
func pathFor(key string, ttl time.Duration, fresh bool, now time.Time, measure func() ([]Hop, string, *MultiPath)) (hops []Hop, note string, mp *MultiPath, at time.Time) {
	busy := busyFor(key)
	busy.Lock()
	defer busy.Unlock()
	pathMu.Lock()
	c, ok := pathCache[key]
	pathMu.Unlock()
	if ok && now.Sub(c.at) < ttl && len(c.hops) > 0 && (!fresh || now.Sub(c.at) < 2*time.Second) {
		return c.hops, c.note, c.mp, c.at // measured within the reuse time, or just now by the call that held the lock
	}
	hops, note, mp = measure()
	if len(hops) > 0 {
		pathMu.Lock()
		pathCache[key] = cachedPath{hops: hops, note: note, mp: mp, at: now}
		pathMu.Unlock()
	}
	return hops, note, mp, now
}
