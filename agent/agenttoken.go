package main

import (
	"fmt"
	"os"
	"strings"
	"time"
)

// agentTokenWait is how long an agent that is given a token file waits for it to appear. In the compose file the control plane makes the token
// the first time it starts, and the agent starts alongside it.
const agentTokenWait = 3 * time.Minute

// agentToken is the token this agent signs in with: AGENT_TOKEN, or the first line of the file AGENT_TOKEN_FILE names. A file that is not there yet is
// waited for, up to wait. AGENT_TOKEN wins when both are set.
func agentToken(env func(string) string, wait time.Duration) (string, error) {
	if t := strings.TrimSpace(env("AGENT_TOKEN")); t != "" {
		return t, nil
	}
	path := strings.TrimSpace(env("AGENT_TOKEN_FILE"))
	if path == "" {
		return "", nil
	}
	deadline := time.Now().Add(wait)
	for {
		b, err := os.ReadFile(path)
		if err == nil {
			if t := strings.TrimSpace(strings.SplitN(string(b), "\n", 2)[0]); t != "" {
				return t, nil
			}
		}
		if time.Now().After(deadline) {
			if err != nil {
				return "", fmt.Errorf("AGENT_TOKEN_FILE %s: %w", path, err)
			}
			return "", fmt.Errorf("AGENT_TOKEN_FILE %s is empty", path)
		}
		time.Sleep(time.Second)
	}
}
