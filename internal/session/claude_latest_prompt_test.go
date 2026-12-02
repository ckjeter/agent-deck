package session

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func claudeUserLine(t *testing.T, extra map[string]any, content any) string {
	t.Helper()
	record := map[string]any{"type": "user", "message": map[string]any{"role": "user", "content": content}}
	for k, v := range extra {
		record[k] = v
	}
	b, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	return string(b) + "\n"
}

func claudeToolOutputLine(t *testing.T, size int) string {
	t.Helper()
	b, err := json.Marshal(map[string]any{"type": "user", "message": map[string]any{"role": "user",
		"content": []map[string]any{{"type": "tool_result", "content": strings.Repeat("x", size)}}}})
	if err != nil {
		t.Fatal(err)
	}
	return string(b) + "\n"
}

func TestParseClaudeLatestUserPromptSkipsInjectedText(t *testing.T) {
	data := claudeUserLine(t, nil, "first prompt") +
		claudeUserLine(t, nil, []map[string]any{{"type": "text", "text": "real\nprompt"}, {"type": "text", "text": "<system-reminder>noise</system-reminder>"}}) +
		claudeUserLine(t, map[string]any{"isMeta": true}, "meta text") +
		claudeUserLine(t, map[string]any{"isCompactSummary": true}, "This session is being continued") +
		claudeUserLine(t, nil, "<system-reminder>only a reminder</system-reminder>") +
		claudeUserLine(t, nil, "<local-command-stdout>out</local-command-stdout>") +
		claudeUserLine(t, nil, "<task-notification> <task-id>b1</task-id> </task-notification>") +
		claudeUserLine(t, map[string]any{"type": "api-request-blob"}, "blob text") +
		claudeToolOutputLine(t, 10)
	got, err := parseClaudeLatestUserPrompt([]byte(data))
	if err != nil {
		t.Fatal(err)
	}
	if got != "real prompt" {
		t.Fatalf("got %q, want %q", got, "real prompt")
	}
}

func TestParseClaudeLatestUserPromptSkipsAgentDeckAndHookText(t *testing.T) {
	for _, tc := range []struct {
		name    string
		content any
	}{
		{"stop hook feedback", "Stop hook feedback:\nrun the tests"},
		{"inbox wake", "[INBOX] A child just committed a completion to your inbox"},
		{"pasted inbox wake", "<pasted_content id=\"a1\">\n[INBOX] digest · 2 progress note(s)\n</pasted_content id=\"a1\">"},
		{"skill loading text", []map[string]any{{"type": "text", "text": "Base directory for this skill: /home/u/.claude/skills/x\n\n# Skill"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			data := claudeUserLine(t, nil, "real prompt") + claudeUserLine(t, nil, tc.content)
			got, err := parseClaudeLatestUserPrompt([]byte(data))
			if err != nil {
				t.Fatal(err)
			}
			if got != "real prompt" {
				t.Fatalf("got %q, want %q", got, "real prompt")
			}
		})
	}
}

func TestParseClaudeLatestUserPromptReadsPastAHugeLine(t *testing.T) {
	data := claudeUserLine(t, nil, "old") + claudeToolOutputLine(t, 2*1024*1024) + claudeUserLine(t, nil, "new")
	got, _ := parseClaudeLatestUserPrompt([]byte(data))
	if got != "new" {
		t.Fatalf("got %q, want new", got)
	}
}

func TestReadJSONLTailFindsPromptBehindLargeToolOutput(t *testing.T) {
	path := filepath.Join(t.TempDir(), "t.jsonl")
	write := func(s string) {
		f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteString(s); err != nil {
			t.Fatal(err)
		}
		f.Close()
	}
	write(claudeUserLine(t, nil, "old prompt") + claudeUserLine(t, nil, "latest prompt"))
	for range 20 {
		write(claudeToolOutputLine(t, 10*1024))
	}
	inst := &Instance{}
	if got := inst.readJSONLTail(path); got != "latest prompt" {
		t.Fatalf("first read: got %q, want latest prompt", got)
	}
	// Growth with no new prompt keeps the cached one.
	write(claudeToolOutputLine(t, 100*1024))
	if got := inst.readJSONLTail(path); got != "latest prompt" {
		t.Fatalf("after tool output: got %q", got)
	}
	// A new prompt followed by more output than the first window is found.
	write(claudeUserLine(t, nil, "next prompt") + claudeToolOutputLine(t, 100*1024))
	if got := inst.readJSONLTail(path); got != "next prompt" {
		t.Fatalf("after new prompt: got %q, want next prompt", got)
	}
}

// The hook fast path in updateStatus returns before the metadata sync at its
// end. A fresh hook must still bring the latest prompt up to date. The tool
// output is small, so the old 32KB tail read would find the prompt if it ran:
// this test fails only when the fast path skips the transcript.
func TestUpdateStatusHookFastPathRefreshesLatestPrompt(t *testing.T) {
	skipIfNoTmuxBinary(t)
	base, cleanup := runParitySetup(t, "latest-prompt", "claude")
	defer cleanup()

	config := t.TempDir()
	t.Setenv("CLAUDE_CONFIG_DIR", config)
	id := "11111111-2222-3333-4444-555555555555"
	dir := filepath.Join(config, "projects", "-tmp-repo")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	transcript := claudeUserLine(t, nil, "stored long ago") + claudeUserLine(t, nil, "typed just now") + claudeToolOutputLine(t, 10)
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), []byte(transcript), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(GetHooksDir(), 0o755); err != nil {
		t.Fatal(err)
	}
	hook := fmt.Sprintf(`{"status":"running","session_id":%q,"event":"UserPromptSubmit","ts":%d}`, id, time.Now().Add(-5*time.Second).Unix())
	if err := os.WriteFile(filepath.Join(GetHooksDir(), base.ID+".json"), []byte(hook), 0o644); err != nil {
		t.Fatal(err)
	}

	inst := reloadInstanceForParityTestWithPrev(base, "idle")
	inst.ClaudeSessionID = id
	inst.LatestPrompt = "stored long ago"
	if err := inst.UpdateStatus(); err != nil {
		t.Fatalf("UpdateStatus: %v", err)
	}
	if inst.GetStatusThreadSafe() != StatusRunning || inst.hookStatus != "running" {
		t.Fatalf("harness: status %q hook %q, want the running hook fast path", inst.GetStatusThreadSafe(), inst.hookStatus)
	}
	if inst.LatestPrompt != "typed just now" {
		t.Fatalf("LatestPrompt = %q, want typed just now", inst.LatestPrompt)
	}
}
