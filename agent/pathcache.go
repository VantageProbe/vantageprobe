package main

import (
	"encoding/json"
	"sync"
	"time"
)

// The network path is part of every check by default. Tracing it takes seconds and a few packets, so it is not done on every run of a check that
// runs every minute: a path measured in the last few minutes is reused (and says when it was measured), and a failing run takes one from the last
// minute, since that is when the path is wanted. No run waits for it: a result goes out without what is still being measured, and that follows
// (see late below).

const (
	defaultPathEvery = 5 * time.Minute
	pathOfFailure    = time.Minute      // how old the measurements of a failing run may be
	traceQueue       = time.Minute      // how long a trace waits for others to finish before it is given up
	unusedAfter      = 2 * time.Hour    // what no run has asked for in this time is forgotten
	tidyEvery        = 10 * time.Minute // how often that is looked for
)

// pathReuse is how long a measured path is reused (network_path_every_s on the check, one to sixty minutes).
func pathReuse(c Check) time.Duration {
	return time.Duration(clampInt(cfgInt(c.Config, "network_path_every_s", int(defaultPathEvery/time.Second)), 60, 3600)) * time.Second
}

// measurement is one measurement of something runs share. Its result may be read once done is closed.
type measurement[T any] struct {
	done chan struct{}
	at   time.Time // when it began
	val  T
	good bool // worth keeping for as long as the runs like. (One that found nothing serves for a minute)
}

func (m *measurement[T]) ready() bool {
	select {
	case <-m.done:
		return true
	default:
		return false
	}
}

// serves is whether a run that takes nothing older than window can use it. One that is under way always does.
func (m *measurement[T]) serves(window time.Duration) bool {
	if !m.ready() {
		return true
	}
	if !m.good {
		window = min(window, pathOfFailure)
	}
	return time.Since(m.at) < window
}

// keeper holds the last measurement of each thing, and makes one at a time of each.
type keeper[T any] struct {
	slots   chan struct{} // as many as may be made at once; nil for any number
	crowded T             // what comes of one that waited too long for a slot

	mu    sync.Mutex
	known map[string]*kept[T]
	tidy  time.Time
}

type kept[T any] struct {
	last *measurement[T] // finished
	next *measurement[T] // under way
	used time.Time
}

// get returns a measurement that is not older than window, or one that is under way: it begins one when there is neither. It never waits. A
// measurement that would be too old for the next run is made again meanwhile, so that a run that comes often always finds one.
func (k *keeper[T]) get(key string, window time.Duration, measure func() (T, bool)) *measurement[T] {
	now := time.Now()
	k.mu.Lock()
	defer k.mu.Unlock()
	if now.Sub(k.tidy) > tidyEvery {
		k.tidy = now
		for name, e := range k.known {
			if e.next == nil && now.Sub(e.used) > unusedAfter {
				delete(k.known, name)
			}
		}
	}
	e := k.known[key]
	if e == nil {
		if k.known == nil {
			k.known = map[string]*kept[T]{}
		}
		e = &kept[T]{}
		k.known[key] = e
	}
	gap := now.Sub(e.used) // how often it is asked for
	e.used = now
	if e.last != nil && e.last.serves(window) {
		if e.next == nil && gap < window && !e.last.serves(window-gap-gap/2) {
			k.begin(e, measure)
		}
		return e.last
	}
	if e.next == nil {
		k.begin(e, measure)
	}
	return e.next
}

// begin starts a measurement. The caller holds the lock.
func (k *keeper[T]) begin(e *kept[T], measure func() (T, bool)) {
	m := &measurement[T]{done: make(chan struct{})}
	e.next = m
	go func() {
		began, val, good := time.Now(), k.crowded, false
		if k.enter() {
			began = time.Now()
			val, good = measure()
			k.leave()
		}
		k.mu.Lock()
		defer k.mu.Unlock()
		m.at, m.val, m.good = began, val, good
		e.last, e.next = m, nil
		close(m.done)
	}()
}

func (k *keeper[T]) enter() bool {
	if k.slots == nil {
		return true
	}
	t := time.NewTimer(traceQueue)
	defer t.Stop()
	select {
	case k.slots <- struct{}{}:
		return true
	case <-t.C:
		return false
	}
}

func (k *keeper[T]) leave() {
	if k.slots != nil {
		<-k.slots
	}
}

// late is what is still being measured for a run that is over.
type late struct {
	waits []<-chan struct{}
	facts func() map[string]any                 // once they are all closed
	clean func(json.RawMessage) json.RawMessage // takes out what nobody may read; nil for nothing
}

func (l *late) ready() bool {
	for _, w := range l.waits {
		select {
		case <-w:
		default:
			return false
		}
	}
	return true
}

// wait returns when everything is there. False when stop came first.
func (l *late) wait(stop <-chan struct{}) bool {
	for _, w := range l.waits {
		select {
		case <-w:
		case <-stop:
			return l.ready()
		}
	}
	return true
}

// adds is what was missing. All of it has to be there.
func (l *late) adds() json.RawMessage {
	raw := mustJSON(l.facts())
	if l.clean != nil {
		raw = l.clean(raw)
	}
	return raw
}

// into puts it into the data of a result that has not been sent.
func (l *late) into(data json.RawMessage) json.RawMessage {
	all, adds := map[string]any{}, map[string]any{}
	if len(data) > 0 && json.Unmarshal(data, &all) != nil || json.Unmarshal(l.adds(), &adds) != nil {
		return data
	}
	for k, v := range adds {
		all[k] = v
	}
	return mustJSON(all)
}
