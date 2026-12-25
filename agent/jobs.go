package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"maps"
	"net/http"
	"slices"
	"sync"
	"time"
)

// How the agent gets its work.
//
// It tells the control plane how much it could start right now, and is handed up to that many jobs as soon as there are any. Checks and
// browser tests are asked for in two separate questions, so that neither waits for the other: a browser test may hold the only browser slot
// for a minute, while checks come and go many times a second.
//
// A question can fail on the way: a connection breaks, a proxy gives up on it. The control plane may have handed out jobs by then, in an
// answer that never arrived. So the next question says which jobs the agent does have, and any others wait for it again.
//
// Questions are POST requests for the same reason. Go, like many proxies, sends a GET once more by itself when the connection breaks before
// the answer, and nobody would learn that the first one may have been handed jobs.

// The lanes a job can wait in, as the control plane calls them.
const (
	laneCheck   = "check"   // a scheduled check, other than a browser test
	laneManual  = "manual"  // a check a person started with Run now
	laneBrowser = "browser" // a browser test, whoever started it
)

const (
	nextJobs = "/api/v1/agent/jobs/next"
	longWait = 25 * time.Second       // how long the control plane holds a question it has no job for
	askGap   = 100 * time.Millisecond // the least time between two questions: the slots that become free in it are asked for together
	maxHeld  = 10_000                 // the most jobs a question names. With more, the lost ones wait until their leases run out
)

func (j Job) lane() string {
	switch {
	case j.Check.Type == "browser":
		return laneBrowser
	case j.Manual:
		return laneManual
	}
	return laneCheck
}

// slots are the places for a lane's jobs: as many run at the same time.
func (a *Agent) slots(lane string) chan struct{} {
	switch lane {
	case laneBrowser:
		return a.browserSem
	case laneManual:
		return a.manualSem
	}
	return a.otherSem
}

// leave gives a slot back.
func (a *Agent) leave(lane string) {
	<-a.slots(lane)
	poke(a.work.left[lane])
}

// room is how many more jobs of a lane could start right now.
func (a *Agent) room(lane string) int {
	s := a.slots(lane)
	return max(0, cap(s)-len(s)-a.work.waitingFor(lane))
}

// waitForRoom returns when a slot of the lane becomes free, or after d.
func (a *Agent) waitForRoom(ctx context.Context, lane string, d time.Duration) {
	if a.room(lane) > 0 {
		return
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-a.work.left[lane]:
	case <-t.C:
	case <-ctx.Done():
	}
}

// work is what the agent has been handed and has not answered yet.
type work struct {
	left map[string]chan struct{} // by lane: hears of every slot that becomes free

	mu         sync.Mutex
	jobs       map[int64]heldJob
	recordings map[string]bool
	waiting    map[string]int // by lane: jobs that wait here for a slot

	running sync.WaitGroup
}

type heldJob struct {
	lane    string
	spooled bool // it has run, and its result waits on disk for the control plane
}

func newWork() *work {
	w := &work{left: map[string]chan struct{}{}, jobs: map[int64]heldJob{}, recordings: map[string]bool{}, waiting: map[string]int{}}
	for _, lane := range []string{laneCheck, laneManual, laneBrowser} {
		w.left[lane] = make(chan struct{}, 1)
	}
	return w
}

// take notes a job that has arrived. False when it is here already.
func (w *work) take(id int64, lane string) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	if h, here := w.jobs[id]; here && !h.spooled {
		return false
	}
	w.jobs[id] = heldJob{lane: lane}
	return true
}

// ran forgets a job that has been answered, unless its result is still on disk.
func (w *work) ran(id int64) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.jobs[id].spooled {
		delete(w.jobs, id)
	}
}

// spooled notes that the result of a job waits on disk; sent that it no longer does.
func (w *work) spooled(id int64) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if h, here := w.jobs[id]; here {
		h.spooled = true
		w.jobs[id] = h
	}
}

func (w *work) sent(id int64) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.jobs[id].spooled {
		delete(w.jobs, id)
	}
}

func (w *work) waitingFor(lane string) int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.waiting[lane]
}

func (w *work) wait(lane string, n int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.waiting[lane] += n
}

func (w *work) record(id string, on bool) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	if on && w.recordings[id] {
		return false
	}
	if on {
		w.recordings[id] = true
	} else {
		delete(w.recordings, id)
	}
	return true
}

// wanted is what a question says: how many jobs of each lane could start now.
type wanted struct {
	Wait int            `json:"wait"` // for how many seconds it may be held while there are none
	Room map[string]int `json:"room"`

	// After a question that failed on the way: the lanes that one asked for, and what the agent does have of them.
	Lost       []string `json:"lost,omitempty"`
	Held       []int64  `json:"held,omitempty"`
	Recordings []string `json:"recordings,omitempty"`
}

// afterLost has w say that the answer to a question about these lanes was lost.
func (w *wanted) afterLost(lanes []string, has *work) {
	has.mu.Lock()
	defer has.mu.Unlock()
	var held []int64
	for id, h := range has.jobs {
		if slices.Contains(lanes, h.lane) {
			held = append(held, id)
		}
	}
	if len(held) > maxHeld {
		return
	}
	slices.Sort(held)
	w.Lost, w.Held, w.Recordings = lanes, held, slices.Sorted(maps.Keys(has.recordings))
}

// question is one of the two questions the agent keeps asking.
type question struct {
	lanes   []string // what it asks for
	older   string   // how that is put to a control plane from before lanes
	put     time.Time
	pause   time.Duration // how long to leave the control plane alone before it is put again
	backoff time.Duration
	lost    bool            // it failed on the way: its answer may have held jobs that never arrived
	again   <-chan struct{} // because the control plane was not reached: closed when it is again
}

// ready waits until the question may be put. False when the agent is stopping.
func (q *question) ready(ctx context.Context) bool {
	pause, again := max(q.pause, askGap-time.Since(q.put)), q.again
	q.pause, q.again = 0, nil
	if pause > 0 {
		return sleepUnless(ctx, pause, again)
	}
	return ctx.Err() == nil
}

// failed makes the question wait longer each time it fails in a row, and at least as long as the control plane asked for.
func (q *question) failed(r cpAnswer) {
	if time.Since(q.put) > 5*time.Second {
		q.backoff = 0 // it was heard, and cut off while it waited
	}
	q.backoff = backoff(q.backoff)
	q.pause = max(jitter(q.backoff), noSooner(r.retryAfter))
	q.lost, q.again = true, r.again
}

// takeChecks keeps the check slots filled. It also starts the tests people run by hand, which have slots of their own so that they never wait
// behind scheduled checks.
func (a *Agent) takeChecks(ctx context.Context) {
	q := &question{lanes: []string{laneCheck, laneManual}, older: "browser=0"}
	for q.ready(ctx) {
		a.waitForRoom(ctx, laneCheck, time.Second)
		checks, manual := a.room(laneCheck), a.room(laneManual)
		wait := longWait
		switch {
		case checks == 0 && (manual == 0 || a.feat.older.Load()):
			continue // nothing could start. (A control plane from before lanes would hand out a check all the same.)
		case checks == 0:
			wait = 0 // a quick look for a test somebody waits for, since a check slot may be free any moment
		case manual == 0:
			wait = time.Second // the other way around
		}
		a.ask(ctx, q, wait, map[string]int{laneCheck: checks, laneManual: manual})
	}
}

// takeBrowserTests keeps the browser slots filled.
func (a *Agent) takeBrowserTests(ctx context.Context) {
	q := &question{lanes: []string{laneBrowser}, older: "only=browser"}
	for q.ready(ctx) {
		if !dirExists(a.testsDir) {
			q.pause = 10 * time.Second // this agent has no browser tests, and says so with every heartbeat
			continue
		}
		a.waitForRoom(ctx, laneBrowser, 5*time.Second)
		if free := a.room(laneBrowser); free > 0 {
			a.ask(ctx, q, longWait, map[string]int{laneBrowser: free})
		}
	}
}

// ask puts a question and starts what it is answered with.
func (a *Agent) ask(ctx context.Context, q *question, wait time.Duration, room map[string]int) {
	q.put = time.Now()
	var r cpAnswer
	var body json.RawMessage
	var err error
	older := a.feat.older.Load()
	if older {
		r, err = a.request(ctx, a.poll, "GET", fmt.Sprintf("%s?wait=%d&%s", nextJobs, int(wait.Seconds()), q.older), nil, &body)
	} else {
		w := wanted{Wait: int(wait.Seconds()), Room: room}
		if q.lost {
			w.afterLost(q.lanes, a.work)
		}
		r, err = a.request(ctx, a.poll, "POST", nextJobs, w, &body)
	}
	why := r.String()
	if err == nil && r.code == http.StatusOK {
		if err = a.start(ctx, body); err != nil {
			why = err.Error()
		}
	}
	switch {
	case ctx.Err() != nil:
	case r.again != nil: // (the log has heard of it)
		q.failed(r)
	case err != nil:
		q.failed(r)
		a.noJobs.is("no jobs from the control plane: %s", why)
	case r.code == http.StatusOK, r.code == http.StatusNoContent:
		if r.code == http.StatusNoContent && wait > time.Second && time.Since(q.put) < time.Second {
			q.pause = jitter(time.Second) // sent away before the time was up: that control plane is stopping
		}
		q.lost, q.backoff = false, 0
		a.noJobs.over("the control plane hands out jobs again")
	case !older && (r.code == http.StatusNotFound || r.code == http.StatusMethodNotAllowed):
		a.feat.older.Store(true) // and it is asked again at once, the way those know
	case r.code == http.StatusUnauthorized || r.code == http.StatusForbidden:
		q.pause = maxBackoff
		a.noJobs.atOnce()
		a.noJobs.is("the control plane turns this agent away: %s", why)
	default:
		q.failed(r)
		a.noJobs.is("no jobs from the control plane: %s", why)
	}
}

// start starts everything an answer holds.
func (a *Agent) start(ctx context.Context, body []byte) error {
	var answer struct {
		Jobs   []json.RawMessage `json:"jobs"`
		Record *recordReq        `json:"record"`
	}
	if err := json.Unmarshal(body, &answer); err != nil {
		return fmt.Errorf("the answer is not one of a control plane: %w", err)
	}
	if answer.Jobs == nil && answer.Record == nil {
		answer.Jobs = []json.RawMessage{body} // a control plane from before lanes: the answer is the job
	}
	if r := answer.Record; r != nil && a.work.record(r.ID, true) {
		a.work.running.Add(1)
		go func() {
			defer a.work.running.Done()
			defer a.work.record(r.ID, false)
			a.runRecording(ctx, *r)
		}()
	}
	for _, raw := range answer.Jobs {
		var j Job
		if err := json.Unmarshal(raw, &j); err != nil {
			a.refuse(ctx, j, err)
		} else if j.JobID > 0 {
			a.startJob(ctx, j)
		}
	}
	return nil
}

// refuse answers a job this agent cannot read, so that somebody learns of it and the others in the same answer run.
func (a *Agent) refuse(ctx context.Context, j Job, err error) {
	log.Printf("job %d cannot be read: %v", j.JobID, err)
	if j.JobID == 0 {
		return
	}
	a.work.running.Add(1)
	go func() {
		defer a.work.running.Done()
		a.deliver(ctx, Result{JobID: j.JobID, Status: "failed", RawStatus: "failed", StartedAt: time.Now().UTC(),
			Error: fmt.Sprintf("this agent (version %s) cannot read the check: %v. Is it older than the control plane?", version, err)}, "")
	}()
}

// startJob runs a job in a slot of its lane. There is one, since it was asked for. Only a control plane from before lanes hands out others, and
// such a job waits here until a slot is free.
func (a *Agent) startJob(ctx context.Context, j Job) {
	lane := j.lane()
	if !a.work.take(j.JobID, lane) {
		return
	}
	run := func() {
		res, evidence, ok := a.perform(ctx, j)
		if lane != laneBrowser {
			a.leave(lane) // the next check need not wait until this one's result has been sent
		}
		if ok {
			a.deliver(ctx, res, evidence)
		}
		if lane == laneBrowser {
			a.leave(lane) // the next test does need to: sending the evidence of this one would slow its pages down
		}
	}
	a.work.running.Add(1)
	select {
	case a.slots(lane) <- struct{}{}:
		go func() {
			defer a.work.running.Done()
			defer a.work.ran(j.JobID)
			run()
		}()
		return
	default:
	}
	a.work.wait(lane, 1)
	go func() {
		defer a.work.running.Done()
		defer a.work.ran(j.JobID)
		select {
		case a.slots(lane) <- struct{}{}:
			a.work.wait(lane, -1)
			run()
		case <-ctx.Done():
			a.work.wait(lane, -1)
			a.release(j.JobID)
		}
	}()
}

// release tells the control plane this agent will not answer a job it holds, so the check is scheduled again now rather than when the
// lease runs out. It is a courtesy: on any failure the lease expiry does the same later. It does not use the stopping context.
func (a *Agent) release(jobID int64) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if _, err := a.call(ctx, a.api, "POST", "/api/v1/agent/jobs/"+itoa(jobID)+"/release", struct{}{}, nil); err != nil {
		log.Printf("job %d: could not give the job back: %v", jobID, err)
	}
}

// releaseAll tells the control plane that this agent has just started and holds no jobs: anything still leased to it is from a process that
// died, and its checks can run again when they are next due instead of when each lease runs out. Nothing is asked for before this is said, or
// a job of this process could be taken for one of the last.
func (a *Agent) releaseAll(ctx context.Context) {
	pause := time.Duration(0)
	for try := 1; ctx.Err() == nil; try++ {
		var r struct {
			Released int `json:"released"`
		}
		cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		answer, err := a.request(cctx, a.api, "POST", "/api/v1/agent/jobs/release-all", struct{}{}, &r)
		cancel()
		if r.Released > 0 {
			log.Printf("gave back %d job(s) a previous run of this agent left leased", r.Released)
		}
		refused := err == nil && answer.code < 500 // by something in front of the control plane. If it always does, the leases have to run out
		if err == nil && answer.again == nil || refused && try > 8 {
			return
		}
		pause = backoff(pause)
		sleepUnless(ctx, jitter(pause), answer.again)
	}
}
