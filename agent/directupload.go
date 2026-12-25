package main

import (
	"archive/tar"
	"cmp"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

// Evidence straight to the object store. The control plane hands out one link per file (the plan), the agent sends each file to its link,
// then tells the control plane it is done. Any problem (a control plane or store that does not support it, a link that fails) returns an
// error and the caller sends the whole archive through the control plane instead, so evidence is never lost to this path.

type plannedFile struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
}

type planReply struct {
	Direct  bool `json:"direct"`
	Uploads []struct {
		Name string `json:"name"`
		Gzip bool   `json:"gzip"`
		URL  string `json:"url"`
	} `json:"uploads"`
}

var errNoDirect = errors.New("the control plane does not take evidence directly")

// unpackEvidence writes the regular files of a tar.gz into dir and returns them sorted by name. Names that could escape dir, or that start
// with a dot (the control plane ignores those too), are skipped.
func unpackEvidence(archive, dir string) ([]plannedFile, error) {
	f, err := os.Open(archive)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return nil, err
	}
	tr := tar.NewReader(gz)
	var out []plannedFile
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		if h.Typeflag != tar.TypeReg {
			continue
		}
		name := path.Clean("/" + filepath.ToSlash(h.Name))[1:]
		hidden := false
		for _, p := range strings.Split(name, "/") {
			if strings.HasPrefix(p, ".") {
				hidden = true
			}
		}
		if name == "" || hidden {
			continue
		}
		dest := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return nil, err
		}
		w, err := os.Create(dest)
		if err != nil {
			return nil, err
		}
		n, err := io.Copy(w, tr)
		w.Close()
		if err != nil {
			return nil, err
		}
		out = append(out, plannedFile{Name: name, Size: n})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// putFile sends one file to its link; text the control plane asked to have compressed is compressed first (to a temporary file, so the
// request has a length, which stores require).
func putFile(ctx context.Context, via http.RoundTripper, url, src string, compress bool) error {
	if compress {
		packed, err := packFile(src)
		if err != nil {
			return err
		}
		defer os.Remove(packed)
		src = packed
	}
	r, err := sendFile(ctx, via, http.MethodPut, url, src)
	if err == nil && r.code >= 300 {
		err = fmt.Errorf("the store answered HTTP %d", r.code)
	}
	return err
}

// packFile compresses a file into a temporary one.
func packFile(src string) (string, error) {
	in, err := os.Open(src)
	if err != nil {
		return "", err
	}
	defer in.Close()
	tmp, err := os.CreateTemp("", "vantageprobe-put-*.gz")
	if err != nil {
		return "", err
	}
	gz := gzip.NewWriter(tmp)
	_, err = io.Copy(gz, in)
	if err = cmp.Or(err, gz.Close(), tmp.Close()); err != nil {
		_ = os.Remove(tmp.Name())
		return "", err
	}
	return tmp.Name(), nil
}

// uploadDirect sends the evidence archive file by file. It returns errNoDirect when the control plane does not do this (so the caller can
// stop asking), and any other error when this attempt failed.
func (a *Agent) uploadDirect(ctx context.Context, jobID int64, archive string) error {
	dir, err := os.MkdirTemp("", "vantageprobe-evidence-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	files, err := unpackEvidence(archive, dir)
	if err != nil {
		return err
	}
	if len(files) == 0 {
		return errors.New("no files in the evidence")
	}
	base := fmt.Sprintf("/api/v1/agent/results/%d/artifacts", jobID)
	body := map[string]any{"files": files}
	var plan planReply
	r, err := a.request(ctx, a.api, "POST", base+"/plan", body, &plan)
	switch {
	case err != nil:
		return err
	case r.problem == noSuchRoute, r.code == http.StatusOK && !plan.Direct:
		return errNoDirect
	case r.code != http.StatusOK:
		return errors.New(r.String())
	}
	var (
		wg   sync.WaitGroup
		mu   sync.Mutex
		fail error
	)
	sem := make(chan struct{}, 8)
	for _, u := range plan.Uploads {
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			mu.Lock()
			stop := fail != nil
			mu.Unlock()
			if stop {
				return
			}
			if err := putFile(ctx, a.api.Transport, u.URL, filepath.Join(dir, filepath.FromSlash(u.Name)), u.Gzip); err != nil {
				mu.Lock()
				if fail == nil {
					fail = fmt.Errorf("%s: %w", u.Name, err)
				}
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if fail != nil {
		return fail
	}
	patient := *a.api
	patient.Timeout = maxStoring
	r, err = a.request(ctx, &patient, "POST", base+"/done", body, nil)
	if err == nil && r.code >= 300 {
		err = errors.New(r.String())
	}
	return err
}
