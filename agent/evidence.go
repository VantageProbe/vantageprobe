package main

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"time"
)

// How evidence gets to the control plane.
//
// The video, trace and screenshots of a run travel as one archive, after the result they belong to. An archive whose upload fails waits on
// disk for another try. Uploads can be large and slow, so they have a turn of their own and hold up no result.

const (
	evidenceExt     = ".evidence"      // of an archive whose result has been delivered. (Before that it is a .tar.gz beside the result)
	maxEvidenceWait = 24 * time.Hour   // how long an archive waits before it is given up
	minUploadPause  = 10 * time.Second // the first pause between two tries with one,
	maxUploadPause  = 30 * time.Minute // and the longest
	maxStill        = 2 * time.Minute  // how long an upload may stand still. As long as something moves, it may take its time
	maxStoring      = 5 * time.Minute  // how long the control plane may take to store it and compare its pictures
)

// errUnwanted is that the control plane will never take an archive.
var errUnwanted = errors.New("the control plane does not take it")

// sendEvidence uploads the evidence of a run whose result the control plane has, or has it wait.
func (a *Agent) sendEvidence(ctx context.Context, job int64, archive string) {
	err := a.uploadEvidence(ctx, job, archive)
	switch {
	case err == nil:
		_ = os.Remove(archive)
	case errors.Is(err, errUnwanted):
		log.Printf("job %d: its evidence is dropped: %v", job, err)
		_ = os.Remove(archive)
	default:
		if ctx.Err() == nil {
			log.Printf("job %d: its evidence could not be uploaded, and waits for another try: %v", job, err)
		}
		a.keepEvidence(job, archive)
	}
}

// keepEvidence has an archive wait for its turn.
func (a *Agent) keepEvidence(job int64, archive string) {
	moveEvidence(archive, filepath.Join(a.spoolDir, fmt.Sprintf("%d-%d%s", job, time.Now().UnixNano(), evidenceExt)))
	poke(a.archives)
}

// moveEvidence moves an archive to where it waits, and returns that place. That is empty when it cannot be kept.
func moveEvidence(archive, to string) string {
	err := makeRoomForEvidence(filepath.Dir(to), archive, evidenceSpoolMax())
	if err == nil {
		err = moveFile(archive, to)
	}
	if err != nil {
		log.Printf("the evidence %s cannot be kept: %v", filepath.Base(to), err)
		_ = os.Remove(archive)
		return ""
	}
	return to
}

// moveFile also moves a file to another file system, which a rename cannot do. (In a container the spool is a volume.) Only this user may read
// it there.
func moveFile(from, to string) error {
	if os.Rename(from, to) == nil {
		return os.Chmod(to, 0o600)
	}
	in, err := os.Open(from)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(to+halfExt, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	if err = cmp.Or(err, out.Close()); err == nil {
		err = os.Rename(to+halfExt, to)
	}
	if err != nil {
		_ = os.Remove(to + halfExt)
		return err
	}
	return os.Remove(from)
}

// evidenceSpoolMax is how many bytes of evidence may wait.
func evidenceSpoolMax() int64 { return int64(envInt("SPOOL_EVIDENCE_MAX_MB", 256)) << 20 }

// makeRoomForEvidence removes the oldest archives that wait until this one fits in with them.
func makeRoomForEvidence(dir, archive string, max int64) error {
	in, err := os.Stat(archive)
	if err != nil {
		return err
	}
	if in.Size() > max {
		return fmt.Errorf("it is %d MB, and SPOOL_EVIDENCE_MAX_MB allows %d", in.Size()>>20, max>>20)
	}
	total := in.Size()
	sizes := map[string]int64{}
	for _, f := range append(glob(dir, "*"+evidenceExt), glob(dir, "*.tar.gz")...) {
		if st, err := os.Stat(f); err == nil && !os.SameFile(st, in) {
			sizes[f] = st.Size()
			total += st.Size()
		}
	}
	for _, f := range slices.SortedFunc(maps.Keys(sizes), older) {
		if total <= max {
			break
		}
		if err := os.Remove(f); err != nil {
			return err
		}
		total -= sizes[f]
		log.Printf("too much evidence waits for the control plane, so the oldest is dropped: %s", filepath.Base(f))
	}
	return nil
}

// older orders files in the spool by age, the oldest first.
func older(a, b string) int {
	_, x := whose(a)
	_, y := whose(b)
	return x.Compare(y)
}

// evidenceLoop uploads the archives that wait: the newest first, one at a time.
func (a *Agent) evidenceLoop(ctx context.Context) {
	tries := map[string]pace{}
	for ctx.Err() == nil {
		if again := a.link.lostNow(); again != nil {
			sleepUnless(ctx, time.Hour, again)
			continue
		}
		archive, wait := nextArchive(a.spoolDir, tries)
		if archive == "" {
			t := time.NewTimer(wait)
			select {
			case <-ctx.Done():
			case <-a.archives:
			case <-t.C:
			}
			t.Stop()
		} else if !a.uploadKept(ctx, archive) {
			p := tries[archive]
			p.slower(minUploadPause, maxUploadPause, 0)
			tries[archive] = p
		}
	}
}

// nextArchive is the newest archive whose turn has come. Without one it says how long to wait. It forgets the tries with those that are gone.
func nextArchive(dir string, tries map[string]pace) (archive string, wait time.Duration) {
	files := slices.SortedFunc(slices.Values(glob(dir, "*"+evidenceExt)), older)
	maps.DeleteFunc(tries, func(f string, _ pace) bool { return !fileExists(f) })
	wait = maxUploadPause
	for _, f := range slices.Backward(files) {
		d := time.Until(tries[f].until)
		if d <= 0 {
			return f, 0
		}
		wait = min(wait, d)
	}
	return "", wait
}

// uploadKept makes a try with an archive that waits. False when there has to be another.
func (a *Agent) uploadKept(ctx context.Context, archive string) bool {
	job, at := whose(archive)
	err := a.uploadEvidence(ctx, job, archive)
	switch {
	case !fileExists(archive): // it had to make room for others meanwhile
	case err == nil:
		log.Printf("job %d: its evidence has been uploaded", job)
	case errors.Is(err, errUnwanted):
		log.Printf("job %d: its evidence is dropped: %v", job, err)
	case ctx.Err() == nil && time.Since(at) > maxEvidenceWait:
		log.Printf("job %d: its evidence could not be uploaded for a day, and is dropped: %v", job, err)
	default:
		return false
	}
	_ = os.Remove(archive)
	return true
}

// uploadEvidence makes one try to upload an archive: file by file straight to the object store, if the control plane offers that, or whole to
// the control plane.
func (a *Agent) uploadEvidence(ctx context.Context, job int64, archive string) error {
	if time.Now().Unix() >= a.noDirectUntil.Load() {
		err := a.uploadDirect(ctx, job, archive)
		switch {
		case err == nil || ctx.Err() != nil:
			return err
		case errors.Is(err, errNoDirect):
			a.noDirectUntil.Store(time.Now().Add(10 * time.Minute).Unix()) // it takes the archive; ask again later in case that changed
		default:
			log.Printf("job %d: its evidence could not go straight to the object store (%v), so it goes through the control plane", job, err)
		}
	}
	r, err := sendFile(ctx, a.api.Transport, http.MethodPost, fmt.Sprintf("%s/api/v1/agent/results/%d/artifacts", a.controlURL, job), archive,
		"Authorization", "Bearer "+a.token, "Content-Type", "application/gzip")
	switch {
	case errors.Is(err, os.ErrNotExist):
		return fmt.Errorf("%w: %v", errUnwanted, err)
	case err != nil:
		return err
	case r.code < 300:
		return nil
	case r.code == http.StatusRequestEntityTooLarge:
		return fmt.Errorf("%w: it is too large for the control plane (MAX_ARTIFACT_MB) or a proxy in front of it: %s", errUnwanted, r)
	case r.problem != "" && (r.code == http.StatusBadRequest || r.code == http.StatusNotFound || r.code == http.StatusUnprocessableEntity):
		return fmt.Errorf("%w: %s", errUnwanted, r)
	}
	return errors.New(r.String())
}

// sendFile makes a request with a file as its body, and these headers (names and values in turn). It may take as long as the line needs, but is
// given up when nothing moves any more.
func sendFile(ctx context.Context, via http.RoundTripper, method, url, file string, headers ...string) (cpAnswer, error) {
	f, err := os.Open(file)
	if err != nil {
		return cpAnswer{}, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return cpAnswer{}, err
	}
	ctx, giveUp := context.WithCancelCause(ctx)
	defer giveUp(nil)
	still := time.AfterFunc(maxStill, func() { giveUp(errors.New("nothing has moved for minutes")) })
	defer still.Stop()
	req, err := http.NewRequestWithContext(ctx, method, url, moving{f, still})
	if err != nil {
		return cpAnswer{}, err
	}
	req.ContentLength = st.Size()
	for pair := range slices.Chunk(headers, 2) {
		req.Header.Set(pair[0], pair[1])
	}
	resp, err := (&http.Client{Transport: via}).Do(req)
	if err != nil {
		return cpAnswer{}, cmp.Or(context.Cause(ctx), err)
	}
	defer resp.Body.Close()
	return readAnswer(resp), nil
}

// moving puts off the moment a request is given up whenever something of its body is read.
type moving struct {
	io.Reader
	still *time.Timer
}

func (m moving) Read(b []byte) (int, error) {
	n, err := m.Reader.Read(b)
	if err == io.EOF { // that was all of it, and now it is stored
		m.still.Reset(maxStoring)
	} else {
		m.still.Reset(maxStill)
	}
	return n, err
}
