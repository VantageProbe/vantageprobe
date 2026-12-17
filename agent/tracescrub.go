package main

import (
	"archive/zip"
	"bytes"
	"html"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"
)

// maxTraceEntry is the largest entry read into memory to be scrubbed; a bigger one is dropped (it is a recording, not text).
const maxTraceEntry = 64 << 20

// scrubTraceZip writes src to dst with every value in secrets replaced by *** (in every form secretForms knows, and HTML-escaped, since
// the trace keeps page snapshots as HTML). What is kept is the trace's text: its actions, network log, console and page snapshots. An
// entry that is not text (a screenshot of the page, a recorded body that is not text) is left out, because the secret cannot be found in
// a picture; the trace viewer shows those parts blank. It returns how many entries were left out.
func scrubTraceZip(src, dst string, secrets []string) (dropped int, err error) {
	zr, err := zip.OpenReader(src)
	if err != nil {
		return 0, err
	}
	defer zr.Close()
	var vs []string
	for _, s := range secrets {
		if len(s) >= 4 {
			vs = append(vs, s)
		}
	}
	sort.Slice(vs, func(i, j int) bool { return len(vs[i]) > len(vs[j]) })
	var needles []string
	for _, v := range vs {
		needles = append(needles, secretForms(v)...)
		needles = append(needles, html.EscapeString(v))
	}
	out, err := os.Create(dst)
	if err != nil {
		return 0, err
	}
	zw := zip.NewWriter(out)
	fail := func(e error) (int, error) {
		zw.Close()
		out.Close()
		os.Remove(dst)
		return 0, e
	}
	for _, f := range zr.File {
		if f.FileInfo().IsDir() || f.UncompressedSize64 > maxTraceEntry {
			if !f.FileInfo().IsDir() {
				dropped++
			}
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return fail(err)
		}
		b, err := io.ReadAll(io.LimitReader(rc, maxTraceEntry+1))
		rc.Close()
		if err != nil {
			return fail(err)
		}
		if len(b) > maxTraceEntry || !utf8.Valid(b) || bytes.IndexByte(b, 0) >= 0 {
			dropped++
			continue
		}
		s := string(b)
		for _, n := range needles {
			if n != "" {
				s = strings.ReplaceAll(s, n, "***")
			}
		}
		w, err := zw.CreateHeader(&zip.FileHeader{Name: f.Name, Method: zip.Deflate, Modified: f.Modified})
		if err != nil {
			return fail(err)
		}
		if _, err := io.WriteString(w, s); err != nil {
			return fail(err)
		}
	}
	if err := zw.Close(); err != nil {
		out.Close()
		os.Remove(dst)
		return 0, err
	}
	return dropped, out.Close()
}

// scrubRunTraces replaces every .zip under dir (the traces, and the copies the HTML report keeps) with a scrubbed one. A zip that cannot be
// scrubbed is deleted: nothing unchecked leaves the agent.
func scrubRunTraces(dir string, secrets []string) {
	_ = filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err != nil || !info.Mode().IsRegular() || !strings.HasSuffix(strings.ToLower(p), ".zip") {
			return nil //nolint:nilerr // an unreadable entry is skipped; only zips are scrubbed
		}
		tmp := p + ".scrubbing"
		if _, err := scrubTraceZip(p, tmp, secrets); err != nil {
			os.Remove(tmp)
			os.Remove(p)
			return nil //nolint:nilerr // the unchecked zip is gone; carry on with the others
		}
		if err := os.Rename(tmp, p); err != nil {
			os.Remove(tmp)
			os.Remove(p)
		}
		return nil
	})
}
