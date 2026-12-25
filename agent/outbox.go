package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"math/rand/v2"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// How results get to the control plane.
//
// A result goes out as soon as its check has finished, together with the others that finished meanwhile. One that cannot be sent waits on
// disk, where it survives a restart, and goes out once sending works again: the newest first, because they say how things are now. A check is
// not scheduled again before its last run has been answered, so nothing here waits longer than it has to.
//
// Sending a result twice does no harm: the control plane knows it by its job and takes it once. So when an answer gets lost on the way, the
// results it was about are simply sent again.
//
// When a request fails, the reason can be the way to the control plane, or something in the request: a proxy has a size limit, a firewall
// dislikes what a page said, the control plane stumbles over one result. An empty request tells the two apart. While that does not get through
// either, everything waits. Once it does, requests become smaller until the result that was the reason is alone, and from then on that one
// goes separately, so that no other waits for it.
//
// The network path of a run takes longer to measure than most runs take. A result does not wait for it: the path follows as an addition, which
// goes the same way, after the result it belongs to. Additions go in requests of their own, one at a time, because looking up the names of
// routers can keep the control plane busy, and no result is to wait for that.
//
// Evidence goes after its result, and holds up no result at all (see evidence.go).

const (
	resultsPath = "/api/v1/agent/results/batch"
	sendGap     = 250 * time.Millisecond // the least time between two requests: the results that finish in it go together
	maxTogether = 100                    // the most results in one request
	maxRequest  = 1 << 20                // and the most JSON, unless a single result is larger. (Many proxies take no more)
	maxSending  = 2                      // how many requests may be under way
	maxWaiting  = 50_000                 // the most results that wait
	maxUnkept   = 32 << 20               // the most bytes of them in memory, when the disk does not take them
	maxRefused  = 24 * time.Hour         // how long a result is kept that does not get through while others can
	maxApart    = 10 * time.Minute       // the longest pause between two requests with such results
	stopGrace   = 5 * time.Second        // how long a stopping agent goes on sending
	addition    = ".adds"                // the end of the name (before .json) of one with an addition
	halfExt     = ".part"                // the end of a file's name while it is being written
)

// parcel is a result on its way, with the evidence that goes after it, or an addition to one. While it is flying it belongs to whoever carries it. Where it is and
// what it has been through change only under the lock of the outbox, which looks at them meanwhile.
type parcel struct {
	job      int64
	at       time.Time       // when the run was over
	body     json.RawMessage // the result; nil once it is on disk
	size     int64
	file     string    // its place on disk, without the extension; empty while it has none
	evidence string    // the archive with its video, trace and screenshots, if there is one
	adds     bool      // it is an addition
	to       *parcel   // to this result, which has to be over first; nil when it has been for long
	settled  chan bool // hears whether the control plane has it (true) or not (false); nil once that was said

	flying  bool      // a request that holds it is under way, or it is being written down
	kept    bool      // it had to wait
	over    bool      // the control plane has it, or never will
	refused int       // how often it did not get through by itself
	since   time.Time // when that was the case for the first time. (The time in which no other can get through either does not count)
}

// track is one of the two kinds of requests: those with results that are new, and those with results that did not get through by themselves.
type track struct {
	together int // the most results in the next one
	pace
}

// outbox holds the results the control plane does not have yet.
type outbox struct {
	dir  string
	max  int64 // the most bytes that may wait on disk
	work *work // hears whose results wait, because those jobs are not for others to run
	news chan struct{}

	mu      sync.Mutex
	parcels []*parcel // the oldest first
	closed  bool      // nothing is sent any more
	sending int       // requests under way
	begun   time.Time // when the last one began
	fresh   track     // the new ones. While these wait after a failure, so does everything
	apart   track     // the ones that did not get through by themselves
	adds    track     // the additions
	adding  bool      // one with additions is under way
	last    *track    // whose request was the last
	taken   time.Time // when the control plane last took a result
	alone   time.Time // when a new one last did not get through by itself
	stopped time.Time // when results stopped going out; zero while they do

	// After a request that failed, until it is clear why:
	lost  bool            // it may have been the way, so the next one is empty
	doubt [][]*parcel     // or something in what these requests held
	why   string          // what was wrong with the last of them
	way   pace            // how long to wait before the next empty one
	again <-chan struct{} // closed when somebody else in the agent has reached the control plane

	late      int       // how many had to wait and have been delivered
	lateSince time.Time // when the first of them had to
	dropped   int       // how many had to make room for others since then

	refusing, stuck, dropping, diskless trouble
}

// newOutbox returns the outbox of an agent, with the results an earlier process of it left in dir.
func newOutbox(dir string, w *work) *outbox {
	o := &outbox{dir: dir, max: int64(envInt("SPOOL_MAX_MB", 256)) << 20, work: w, news: make(chan struct{}, 1), parcels: leftBehind(dir)}
	o.fresh.together, o.apart.together, o.adds.together = maxTogether, maxTogether, maxTogether
	if len(o.parcels) > 0 {
		o.lateSince = o.parcels[0].at
	}
	return o
}

// leftBehind finds the results on disk.
func leftBehind(dir string) (found []*parcel) {
	for _, f := range glob(dir, "*"+halfExt) {
		_ = os.Remove(f) // the agent was killed while it wrote this
	}
	known, results := map[string]bool{}, map[int64]*parcel{}
	for _, f := range glob(dir, "*.json") {
		p := &parcel{file: strings.TrimSuffix(f, ".json"), kept: true}
		p.job, p.at = whose(f)
		if st, err := os.Stat(f); err == nil {
			p.size = st.Size()
		}
		if archive := p.file + ".tar.gz"; fileExists(archive) {
			p.evidence = archive
			known[archive] = true
		}
		if p.adds = strings.HasSuffix(p.file, addition); !p.adds {
			results[p.job] = p
		}
		found = append(found, p)
	}
	for _, p := range found {
		if p.adds {
			p.to = results[p.job]
		}
	}
	for _, f := range glob(dir, "*.tar.gz") {
		if !known[f] { // its result was delivered, and then the agent was stopped
			_ = os.Rename(f, strings.TrimSuffix(f, ".tar.gz")+evidenceExt)
		}
	}
	slices.SortStableFunc(found, func(a, b *parcel) int { return a.at.Compare(b.at) })
	return found
}

func glob(dir, pattern string) []string {
	files, _ := filepath.Glob(filepath.Join(dir, pattern))
	return files
}

// whose reads from the name of a file in the spool which job it belongs to, and from when it is: <job>-<nanoseconds>.<extension>
func whose(file string) (job int64, at time.Time) {
	name, _, _ := strings.Cut(filepath.Base(file), ".")
	id, nanos, _ := strings.Cut(name, "-")
	job, _ = strconv.ParseInt(id, 10, 64)
	n, _ := strconv.ParseInt(nanos, 10, 64)
	return job, time.Unix(0, n)
}

// deliver sends a result and the evidence that belongs to it. It returns when the control plane has them, or they wait for later. What is still
// being measured follows; only for a control plane from before additions the result waits for it.
func (a *Agent) deliver(ctx context.Context, res Result, evidence string) {
	rest := res.late
	if rest != nil && (rest.ready() || !a.feat.additions.Load()) {
		if rest.wait(ctx.Done()) {
			res.Data = rest.into(res.Data)
		}
		rest = nil
	}
	res.PathPending = rest != nil
	body, err := json.Marshal(res)
	if err != nil {
		log.Printf("job %d: the details of its result cannot be sent: %v", res.JobID, err)
		res.Navigation, res.Network, res.Console, res.Requests, res.Data = nil, nil, nil, nil, nil
		body, _ = json.Marshal(res)
	}
	p := &parcel{job: res.JobID, body: body, evidence: evidence}
	settled := a.out.add(p)
	if rest != nil {
		go func() {
			if rest.wait(ctx.Done()) {
				body, _ := json.Marshal(Addition{JobID: res.JobID, Adds: rest.adds()})
				a.out.add(&parcel{job: res.JobID, body: body, adds: true, to: p})
			}
		}()
	}
	if <-settled && evidence != "" {
		a.sendEvidence(ctx, res.JobID, evidence)
	}
}

// failing is whether all results have to wait at the moment. The caller holds the lock, here and in all that follows without taking it.
func (o *outbox) failing() bool { return o.lost || o.way.pause > 0 || o.fresh.pause > 0 }

// add takes a result or an addition in. What it returns hears once whether the control plane has it, or not (yet).
func (o *outbox) add(p *parcel) <-chan bool {
	settled := make(chan bool, 1)
	p.at, p.size, p.settled = time.Now(), int64(len(p.body)), settled
	o.mu.Lock()
	wait := o.closed || o.failing()
	p.flying = wait
	o.parcels = append(o.parcels, p)
	o.mu.Unlock()
	if wait { // it does not go out now, so it is written down first
		o.keep(p)
		o.land(p)
	}
	poke(o.news)
	return settled
}

// sendLoop sends what is in the outbox until ctx is done. What is left then is on disk.
func (a *Agent) sendLoop(ctx context.Context) {
	o := a.out
	var requests sync.WaitGroup
	for ctx.Err() == nil {
		a.makeRoom()
		if batch, now, wait := o.next(time.Now()); now {
			requests.Go(func() { a.send(ctx, batch) })
		} else {
			o.rest(ctx, wait)
		}
	}
	requests.Wait()
	o.mu.Lock()
	o.closed = true
	o.mu.Unlock()
	o.keepAll()
}

// next says whether there is something to send now, and what: these results, or none in a request that is to find out whether there is a way
// to the control plane. Otherwise it says how long to wait, where 0 is until there is news.
func (o *outbox) next(at time.Time) (batch []*parcel, now bool, wait time.Duration) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if len(o.parcels) == 0 || o.sending == maxSending || o.failing() && o.sending > 0 {
		return nil, false, 0
	}
	if d := max(o.way.until.Sub(at), o.fresh.until.Sub(at)); d > 0 {
		return nil, false, d
	}
	full := false
	if !o.lost {
		if batch, full, wait = o.pick(at); len(batch) == 0 {
			return nil, false, wait
		}
	}
	if d := sendGap - at.Sub(o.begun); d > 0 && !full {
		return nil, false, d
	}
	for _, p := range batch {
		p.flying = true
	}
	if len(batch) > 0 {
		o.last = o.trackOf(batch)
		o.adding = o.adding || o.last == &o.adds
	}
	o.sending++
	o.begun = at
	return batch, true, 0
}

// pick chooses the results for the next request: new ones, additions, or some that did not get through before, taking turns. It says
// whether they fill the request. Without any it says how long until there may be some.
func (o *outbox) pick(at time.Time) (batch []*parcel, full bool, wait time.Duration) {
	var fresh, adds, apart []*parcel
	for _, p := range slices.Backward(o.parcels) {
		switch {
		case p.flying, p.to != nil && !p.to.over:
		case p.refused > 0:
			apart = append(apart, p)
		case p.adds:
			if !o.adding && len(adds) < maxTogether {
				adds = append(adds, p)
			}
		case len(fresh) < maxTogether:
			fresh = append(fresh, p)
		}
	}
	if len(apart) > 0 {
		wait = max(0, o.apart.until.Sub(at))
	}
	switch {
	case len(apart) > 0 && wait == 0 && (len(fresh)+len(adds) == 0 || o.last != &o.apart):
		slices.SortStableFunc(apart, func(a, b *parcel) int { return cmp.Compare(a.refused, b.refused) })
		batch, full = fill(apart, o.apart.together)
	case len(adds) > 0 && (len(fresh) == 0 || o.last != &o.adds):
		batch, full = fill(adds, o.adds.together)
	case len(fresh) > 0:
		batch, full = fill(fresh, o.fresh.together)
	}
	return batch, full, wait
}

// fill returns the first of these results that fit into a request of n at most, and whether no request could hold more.
func fill(ps []*parcel, n int) (batch []*parcel, full bool) {
	ps = ps[:min(n, len(ps))]
	var size int64
	for i, p := range ps {
		if size += p.size; i > 0 && size > maxRequest {
			return ps[:i], true
		}
	}
	return ps, len(ps) == maxTogether
}

func (o *outbox) trackOf(batch []*parcel) *track {
	switch {
	case len(batch) == 0:
	case batch[0].refused > 0:
		return &o.apart
	case batch[0].adds:
		return &o.adds
	}
	return &o.fresh
}

// rest waits for news, and no longer than d if that is more than 0.
func (o *outbox) rest(ctx context.Context, d time.Duration) {
	if d <= 0 {
		d = time.Hour
	}
	o.mu.Lock()
	again := o.again
	o.mu.Unlock()
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-o.news:
	case <-t.C:
	case <-again: // the control plane is back. Not every agent at the same moment, though
		o.mu.Lock()
		defer o.mu.Unlock()
		if o.again == again {
			o.again = nil
		}
		if soon := time.Now().Add(rand.N(time.Second)); soon.Before(o.way.until) {
			o.way.until = soon
		}
	}
}

// verdict is what becomes of one result, in the words of the control plane: ok, invalid (it will never take it), or anything else for later.
type verdict struct {
	Status string `json:"status"`
	Error  string `json:"error"`
}

func (v verdict) final() bool { return v.Status == "ok" || v.Status == "invalid" }

// send makes one request, with these results or none, and sees to what becomes of them.
func (a *Agent) send(ctx context.Context, batch []*parcel) {
	o, empty := a.out, len(batch) == 0
	adding := !empty && batch[0].adds && batch[0].refused == 0
	batch, bodies := a.load(batch)
	if empty || len(batch) > 0 {
		verdicts, f := a.post(ctx, bodies)
		switch {
		case f == nil:
			o.worked(batch, verdicts)
		case ctx.Err() != nil: // the agent is stopping. It sends them again when it is started the next time
			verdicts = make([]verdict, len(batch))
		default:
			verdicts = o.failed(batch, f)
		}
		a.settle(batch, verdicts)
	}
	o.mu.Lock()
	o.sending--
	o.adding = o.adding && !adding
	failing := o.failing()
	o.mu.Unlock()
	if failing {
		o.keepAll() // should the agent be killed before they go out, they are not lost
	}
	poke(o.news)
}

var errDamaged = errors.New("the file is damaged")

// load reads the results, and returns those that can be read.
func (a *Agent) load(batch []*parcel) (here []*parcel, bodies []json.RawMessage) {
	bodies = make([]json.RawMessage, 0, len(batch))
	for _, p := range batch {
		body, err := p.body, error(nil)
		if p.file != "" {
			if body, err = os.ReadFile(p.file + ".json"); err == nil && !json.Valid(body) {
				err = errDamaged
			}
		}
		switch {
		case err == nil:
			here, bodies = append(here, p), append(bodies, body)
			continue
		case errors.Is(err, fs.ErrNotExist), errors.Is(err, errDamaged):
			log.Printf("job %d: its result is lost: %v", p.job, err)
			a.finish(p, false)
		default: // too many open files, for one
			a.out.mu.Lock()
			a.out.why = shortErr(err)
			a.out.refuse(p)
			a.out.mu.Unlock()
		}
		a.out.land(p)
	}
	return here, bodies
}

// post makes one request with results. It returns what the control plane says about each, or why the request did not get through. Go may
// repeat this one by itself, which is what the key allows: a connection that has been idle can turn out to be dead.
func (a *Agent) post(ctx context.Context, bodies []json.RawMessage) ([]verdict, *failure) {
	var answer struct {
		Results []verdict `json:"results"`
	}
	r, err := a.request(ctx, a.api, "POST", resultsPath, map[string]any{"results": bodies}, &answer,
		"Idempotency-Key", strconv.FormatUint(rand.Uint64(), 36))
	if err != nil || r.code != http.StatusOK {
		return nil, failureOf(r, err)
	}
	if len(answer.Results) != len(bodies) {
		return nil, &failure{why: fmt.Sprintf("it answered for %d of %d results", len(answer.Results), len(bodies))}
	}
	for i, v := range answer.Results {
		if v.Error == "job already completed" { // older control planes turn a result down that they have taken before
			answer.Results[i] = verdict{Status: "ok"}
		}
	}
	return answer.Results, nil
}

// settle ends the way of the results that were taken or never will be, and has the others wait.
func (a *Agent) settle(batch []*parcel, verdicts []verdict) {
	for i, p := range batch {
		switch v := verdicts[i]; v.Status {
		case "ok":
			a.finish(p, true)
		case "invalid":
			log.Printf("job %d: the control plane will not take its %s: %s", p.job, p.what(), v.Error)
			a.finish(p, false)
		default:
			a.out.keep(p)
		}
	}
	a.out.land(batch...)
}

func (p *parcel) what() string {
	if p.adds {
		return "network path"
	}
	return "result"
}

// finish ends the way of a result: the control plane has it, or never will.
func (a *Agent) finish(p *parcel, delivered bool) {
	switch {
	case p.evidence == "":
	case !delivered:
		_ = os.Remove(p.evidence)
	case p.settled == nil: // nobody waits for this moment to send it, so it gets its turn
		a.keepEvidence(p.job, p.evidence)
	}
	if p.file != "" {
		_ = os.Remove(p.file + ".json")
	}
	if p.kept && !p.adds {
		a.work.sent(p.job)
	}
	o := a.out
	o.mu.Lock()
	p.over = true
	if p.kept && delivered && !p.adds {
		o.late++
	}
	o.mu.Unlock()
	p.settle(delivered)
}

// settle tells whoever waits for it what became of a result.
func (p *parcel) settle(delivered bool) {
	if p.settled != nil {
		p.settled <- delivered
		p.settled = nil
	}
}

// keep has a result wait, on disk if that takes it.
func (o *outbox) keep(p *parcel) {
	file := p.file
	if file == "" {
		file = filepath.Join(o.dir, fmt.Sprintf("%d-%d", p.job, p.at.UnixNano()))
		if p.adds {
			file += addition
		}
		if err := p.write(file); err != nil {
			file = ""
			o.diskless.is("the results the control plane does not have yet cannot be written to %s: %v. They are lost if the agent stops", o.dir, shortErr(err))
		} else {
			o.diskless.over("results can be written to %s again", o.dir)
		}
	}
	o.mu.Lock()
	if p.file = file; file != "" {
		p.body = nil
	}
	p.kept = true
	if o.lateSince.IsZero() {
		o.lateSince = time.Now()
	}
	o.mu.Unlock()
	if !p.adds {
		o.work.spooled(p.job)
	}
	p.settle(false)
}

// write puts a result and its evidence on disk. The result gets its name last: with it, everything is there.
func (p *parcel) write(file string) error {
	err := os.WriteFile(file+halfExt, p.body, 0o600)
	if err == nil {
		if p.evidence != "" {
			p.evidence = moveEvidence(p.evidence, file+".tar.gz")
		}
		err = os.Rename(file+halfExt, file+".json")
	}
	if err != nil {
		_ = os.Remove(file + halfExt)
	}
	return err
}

// keepAll writes down everything that waits only in memory.
func (o *outbox) keepAll() {
	o.mu.Lock()
	var some []*parcel
	for _, p := range o.parcels {
		if !p.flying && p.file == "" {
			p.flying = true
			some = append(some, p)
		}
	}
	o.mu.Unlock()
	for _, p := range some {
		o.keep(p)
	}
	o.land(some...)
}

// land notes that a request, or the writing down of a result, is over.
func (o *outbox) land(ps ...*parcel) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, p := range ps {
		p.flying = false
	}
	waits, stuck := false, false
	o.parcels = slices.DeleteFunc(o.parcels, func(p *parcel) bool {
		waits, stuck = waits || p.kept && !p.over, stuck || p.refused > 0 && !p.over
		return p.over
	})
	if !stuck {
		o.stuck.over("every result gets through again")
	}
	if !waits {
		if o.late > 0 && time.Since(o.lateSince) >= sayAfter {
			log.Printf("%d result(s) that had to wait have been delivered", o.late)
		}
		o.dropping.over("results no longer have to be dropped (%d were)", o.dropped)
		o.late, o.lateSince, o.dropped = 0, time.Time{}, 0
	}
}

// makeRoom drops the oldest results when too many wait, and those that did not get through for a day while others could.
func (a *Agent) makeRoom() {
	o := a.out
	o.mu.Lock()
	var n, disk, memory int64
	count := func(p *parcel, by int64) {
		n += by
		if p.file != "" {
			disk += by * p.size
		} else {
			memory += by * p.size
		}
	}
	for _, p := range o.parcels {
		if p.kept {
			count(p, 1)
		}
	}
	var drop []*parcel
	hopeless := 0
	for _, p := range o.parcels {
		tooMany := n > maxWaiting || disk > o.max || memory > maxUnkept
		never := p.refused > 0 && o.stopped.IsZero() && time.Since(p.since) > maxRefused
		if !p.kept || p.flying || !tooMany && !never {
			continue
		}
		if !tooMany {
			hopeless++
		}
		p.flying = true
		count(p, -1)
		drop = append(drop, p)
	}
	if o.dropped += len(drop) - hopeless; len(drop) > hopeless {
		o.dropping.atOnce()
		o.dropping.is("too many results wait for the control plane, so the oldest are dropped: %d so far", o.dropped)
	}
	o.mu.Unlock()
	if len(drop) == 0 {
		return
	}
	if hopeless > 0 {
		log.Printf("%d result(s) did not get through for a day while others could, and are dropped", hopeless)
	}
	for _, p := range drop {
		a.finish(p, false)
	}
	o.land(drop...)
}

// status is how many results had to wait and still do, and for how many seconds the oldest of them has.
func (o *outbox) status() (n int, oldest int64) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, p := range o.parcels {
		if p.kept && !p.adds {
			if n++; n == 1 {
				oldest = int64(time.Since(p.at).Seconds())
			}
		}
	}
	return n, oldest
}

// failure is why a request did not get through as a whole.
type failure struct {
	why   string
	blame blame
	again <-chan struct{} // the control plane was not reached: closed when it is
	after time.Duration   // it asked to be left alone for this long
}

// blame is what a request failed for.
type blame int

const (
	unclear  blame = iota // the way to the control plane, or a result
	noResult              // there is no way, or the control plane takes no results at the moment
	aResult               // the control plane says that it cannot take what is in the request
)

func failureOf(r cpAnswer, err error) *failure {
	f := &failure{why: r.String(), again: r.again, after: r.retryAfter}
	var op *net.OpError
	ours := r.problem != ""
	switch {
	case err != nil:
		f.why = err.Error()
		if errors.As(err, &op) && (op.Op == "dial" || op.Op == "proxyconnect") {
			f.blame = noResult
		}
	case r.code == http.StatusTooManyRequests,
		ours && (r.code == http.StatusUnauthorized || r.code == http.StatusForbidden || r.code == http.StatusServiceUnavailable):
		f.blame = noResult
	case ours && (r.code == http.StatusBadRequest || r.code == http.StatusRequestEntityTooLarge || r.code == http.StatusUnprocessableEntity):
		f.blame = aResult
	}
	return f
}

// failed works out what the failure of a request means, and what becomes of the results in it.
func (o *outbox) failed(batch []*parcel, f *failure) []verdict {
	o.mu.Lock()
	defer o.mu.Unlock()
	defer o.count()
	o.why = f.why
	switch {
	case f.blame == aResult:
		o.answered()
		if len(batch) == 1 {
			o.took()
			return []verdict{{Status: "invalid", Error: f.why}}
		}
		if len(batch) > 1 {
			o.takeApart(batch)
		}
	case len(batch) == 0 || f.blame == noResult && f.again != nil: // there is no way
		o.doubt, o.lost, o.again = nil, true, f.again
		o.way.slower(minBackoff, maxBackoff, f.after)
		if f.again == nil {
			o.sayRefusing()
		}
	case f.blame == noResult: // there is one, and what answers takes no results
		o.doubt, o.lost, o.again, o.way = nil, false, nil, pace{}
		o.notNow(f.after)
	default:
		o.doubt = append(o.doubt, batch)
		o.lost, o.again = true, f.again
	}
	return make([]verdict, len(batch))
}

// worked notes that a request got through, and which results the control plane could not take at the moment.
func (o *outbox) worked(batch []*parcel, verdicts []verdict) {
	o.mu.Lock()
	defer o.mu.Unlock()
	defer o.count()
	o.answered()
	if len(batch) == 0 {
		return
	}
	var later []*parcel
	for i, p := range batch {
		if v := verdicts[i]; !v.final() {
			later, o.why = append(later, p), v.Error
		}
	}
	t := o.trackOf(batch)
	switch {
	case len(later) < len(batch):
		o.took()
		t.pace = pace{}
		if len(batch) >= t.together {
			t.together = min(maxTogether, 2*t.together)
		}
	case t == &o.fresh: // it can store nothing at the moment
		o.notNow(0)
		if len(batch) > 1 {
			return
		}
	}
	o.refuse(later...) // so that no other waits for them, should it be only these
}

// notNow has everything wait, because the control plane takes no results at the moment.
func (o *outbox) notNow(asked time.Duration) {
	o.fresh.slower(minBackoff, maxBackoff, asked)
	o.sayRefusing()
}

func (o *outbox) sayRefusing() {
	o.refusing.is("the control plane takes no results at the moment: %s. They wait until it does", o.why)
}

// took notes that the control plane took a result.
func (o *outbox) took() {
	if o.fresh.pause > 0 { // until now it took none, so those that did not get through may be as good as any
		o.apart = track{together: maxTogether}
		for _, p := range o.parcels {
			p.refused = min(1, p.refused)
		}
	}
	o.taken, o.fresh.pace = time.Now(), pace{}
	o.refusing.over("the control plane takes results again")
}

// answered notes that there is a way to the control plane. So what failed a moment ago failed for something in it.
func (o *outbox) answered() {
	for _, batch := range o.doubt {
		o.takeApart(batch)
	}
	o.doubt, o.lost, o.again, o.way = nil, false, nil, pace{}
}

// takeApart has results go in smaller requests, until the one that something stumbles over is alone.
func (o *outbox) takeApart(batch []*parcel) {
	switch t := o.trackOf(batch); {
	case len(batch) > 1:
		t.together = max(1, len(batch)/2)
		return
	case t == &o.fresh && o.alone.After(o.taken): // the last new one did not get through either, and none has since
		o.notNow(0)
	case t == &o.fresh:
		o.alone = time.Now()
	}
	o.refuse(batch...)
}

// refuse has results of one request go apart from the others: soon the first time, and less and less often after that.
func (o *outbox) refuse(ps ...*parcel) {
	if len(ps) == 0 {
		return
	}
	if o.fresh.pause == 0 {
		o.stuck.is("job %d: its result does not get through: %s. It is tried again for a day, and holds up no other", ps[0].job, o.why)
	}
	if ps[0].refused > 0 {
		o.apart.slower(minBackoff, maxApart, 0)
	} else {
		o.apart.until = time.Now().Add(jitter(minBackoff))
	}
	for _, p := range ps {
		if p.refused++; p.refused == 1 {
			p.since = time.Now()
		}
	}
}

// count sees to it that the day after which a result is given up holds no time in which none could get through.
func (o *outbox) count() {
	switch now := time.Now(); {
	case o.failing() == !o.stopped.IsZero():
	case o.failing():
		o.stopped = now
	default:
		for _, p := range o.parcels {
			if p.since.Before(o.stopped) {
				p.since = p.since.Add(now.Sub(o.stopped))
			} else {
				p.since = now
			}
		}
		o.stopped = time.Time{}
	}
}
