package main

import (
	"fmt"
	"strings"
	"unicode"
)

// safeArg refuses a value that a command-line tool would read as an option, or that cannot be a
// host name or a file name at all. Targets
// and spec names come from checks, which people with only the right to edit checks create, and they
// are passed to mtr, ping and
// Playwright as arguments (never through a shell). A target such as "--filename=/etc/passwd" is not
// a host to mtr, it is an instruction to
// read a file, so it is refused before any tool is started.
func safeArg(what, v string) error {
	if v == "" {
		return fmt.Errorf("%s is empty", what)
	}
	if strings.HasPrefix(v, "-") {
		return fmt.Errorf("%s %q starts with \"-\", which a command-line tool would read as an option", what, v)
	}
	for _, r := range v {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			return fmt.Errorf("%s %q contains a space or a control character", what, v)
		}
	}
	return nil
}
