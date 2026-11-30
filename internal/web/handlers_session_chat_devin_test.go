package web

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"testing"
)

// devinChatStore writes a Devin sessions.db under XDG_DATA_HOME with one
// session of n user/assistant turns on its main chain, and returns a func
// that appends a message and moves the chain head to it.
func devinChatStore(t *testing.T, sessionID string, turns int) func(id, role, text string) {
	t.Helper()
	data := t.TempDir()
	t.Setenv("XDG_DATA_HOME", data)
	path := filepath.Join(data, "devin", "cli", "sessions.db")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	exec := func(stmt string, args ...any) {
		t.Helper()
		if _, err := db.Exec(stmt, args...); err != nil {
			t.Fatalf("%s: %v", stmt, err)
		}
	}
	exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT NOT NULL, created_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL, title TEXT, main_chain_id INTEGER)`)
	exec(`CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, node_id INTEGER NOT NULL, parent_node_id INTEGER, chat_message TEXT NOT NULL, created_at INTEGER NOT NULL, metadata TEXT, UNIQUE(session_id, node_id))`)
	exec(`CREATE TABLE tool_call_state (session_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, tool_call_json TEXT, tool_call_update_json TEXT, source_node_ids TEXT, PRIMARY KEY (session_id, tool_call_id))`)
	exec(`INSERT INTO sessions (id, working_directory, created_at, last_activity_at) VALUES (?, '/w', 1796000000, 1796000000)`, sessionID)
	var head int64
	add := func(id, role, text string) {
		msg, _ := json.Marshal(map[string]any{"message_id": id, "role": role, "content": text, "metadata": map[string]any{"is_user_input": role == "user"}})
		var parent any
		if head > 0 {
			parent = head
		}
		head++
		exec(`INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at) VALUES (?, ?, ?, ?, 1796000000)`, sessionID, head, parent, string(msg))
		exec(`UPDATE sessions SET main_chain_id = ?, last_activity_at = last_activity_at + 1 WHERE id = ?`, head, sessionID)
	}
	for i := 0; i < turns; i++ {
		for _, role := range []string{"user", "assistant"} {
			add(fmt.Sprintf("%s-%d", role, i), role, fmt.Sprintf("%s turn %d", role, i))
		}
	}
	return add
}

// TestSessionChatHistoryDevin pages and polls a Devin session's chat
// history from Devin's own store, as the Claude, Codex and Pi histories do
// from their transcripts.
func TestSessionChatHistoryDevin(t *testing.T) {
	srv := newChatTestServer(t)
	inst, _, _, _ := srv.loadChatSession("chat-session")
	inst.Tool, inst.DevinSessionID = "devin", "devin-conversation"
	add := devinChatStore(t, inst.DevinSessionID, 40)

	var body struct {
		Messages []struct{ ID, Role, Content string }
		Before   string `json:"before_cursor"`
		Through  string `json:"through_cursor"`
		Version  string `json:"content_version"`
	}
	get := func(query string) *httptestResponse {
		t.Helper()
		rr := chatRequest(srv, "GET", "/api/sessions/chat-session/output?history=1"+query, "")
		if rr.Code == http.StatusOK {
			body.Messages = nil
			if err := json.Unmarshal(rr.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
		}
		return &httptestResponse{rr.Code, rr.Body.String()}
	}
	if rr := get(""); rr.code != 200 {
		t.Fatalf("status=%d body=%s", rr.code, rr.body)
	}
	if len(body.Messages) != 60 || body.Messages[0].Content != "user turn 10" || body.Messages[59].Content != "assistant turn 39" || body.Messages[0].Role != "user" || body.Before == "" || body.Through == "" || body.Version == "" {
		t.Fatalf("unexpected page: %+v", body)
	}
	through, version, before := body.Through, body.Version, body.Before
	if rr := get("&if-version=" + url.QueryEscape(version) + "&since=" + url.QueryEscape(through)); rr.code != 204 || rr.body != "" {
		t.Fatalf("unchanged: %d %s", rr.code, rr.body)
	}
	if rr := get("&before=" + url.QueryEscape(before)); rr.code != 200 {
		t.Fatalf("older: %d %s", rr.code, rr.body)
	}
	if len(body.Messages) != 20 || body.Messages[0].Content != "user turn 0" || body.Messages[19].Content != "assistant turn 9" {
		t.Fatalf("unexpected earlier page: %+v", body.Messages)
	}
	add("new-user", "user", "Appended question")
	if rr := get("&if-version=" + url.QueryEscape(version) + "&since=" + url.QueryEscape(through)); rr.code != 200 {
		t.Fatalf("after append: %d %s", rr.code, rr.body)
	}
	if len(body.Messages) != 1 || body.Messages[0].ID != "new-user" || body.Messages[0].Content != "Appended question" || body.Version == version {
		t.Fatalf("appended message: %+v (version %q)", body.Messages, body.Version)
	}
}

type httptestResponse struct {
	code int
	body string
}
