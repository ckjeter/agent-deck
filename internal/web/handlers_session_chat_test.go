package web

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/asheshgoplani/agent-deck/internal/sendqueue"
	"github.com/asheshgoplani/agent-deck/internal/session"
)

type chatSendFixture struct {
	srv     *Server
	started []string
	running bool
}

// newChatSendFixture serves two local sessions from a fake store whose
// profile is _test, under a HOME of its own so every test starts with an
// empty send queue. The worker start and the pane check are stubbed: no
// test spawns a process or needs tmux.
func newChatSendFixture(t *testing.T, cfg Config) *chatSendFixture {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	inst := session.NewInstanceWithTool("chat", t.TempDir(), "claude")
	inst.ID = "chat-session"
	inst.ClaudeSessionID = "conversation-1"
	other := session.NewInstanceWithTool("other", t.TempDir(), "codex")
	other.ID = "other-session"
	cfg.ListenAddr = "127.0.0.1:0"
	f := &chatSendFixture{srv: NewServer(cfg), running: true}
	service := NewSessionDataService("")
	service.openStorage = func(string) (storageLoader, error) {
		return &fakeStorage{instances: []*session.Instance{inst, other}, profile: "_test"}, nil
	}
	f.srv.menuData = service
	f.srv.sendTargetRunning = func(*session.Instance) bool { return f.running }
	f.srv.startSendWorker = func(profile, id string) error {
		f.started = append(f.started, profile+"/"+id)
		return nil
	}
	return f
}

func (f *chatSendFixture) do(t *testing.T, method, path, body string, header map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req := newLocalRequest(method, path, reader)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", "http://localhost")
	for k, v := range header {
		if v == "" {
			req.Header.Del(k)
		} else {
			req.Header.Set(k, v)
		}
	}
	rr := httptest.NewRecorder()
	f.srv.Handler().ServeHTTP(rr, req)
	return rr
}

func (f *chatSendFixture) records(t *testing.T, sessionID string) []*sendqueue.Record {
	t.Helper()
	dir, err := session.GetProfileDir("_test")
	if err != nil {
		t.Fatal(err)
	}
	recs, err := sendqueue.List(sendqueue.Dir(dir), sessionID)
	if err != nil {
		t.Fatal(err)
	}
	return recs
}

func chatSendBody(text, clientID string) string {
	b, _ := json.Marshal(map[string]string{"text": text, "client_id": clientID})
	return string(b)
}

func TestSessionChatSendQueuesOneRecord(t *testing.T) {
	f := newChatSendFixture(t, Config{WebMutations: true})
	message := "你好\nrun `echo $HOME` please"
	before := time.Now()
	rr := f.do(t, "POST", "/api/sessions/chat-session/send", chatSendBody(message, "client-0001"), nil)
	if rr.Code != http.StatusAccepted {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var resp chatSendResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	recs := f.records(t, "chat-session")
	if len(recs) != 1 {
		t.Fatalf("want 1 record, got %d", len(recs))
	}
	rec := recs[0]
	if resp.SendID != rec.SendID || resp.State != sendqueue.StateQueued || resp.ClientID != "client-0001" || !resp.Created || resp.Final {
		t.Fatalf("response %+v does not describe record %+v", resp, rec)
	}
	if rec.Message != message || rec.Sender != "web" || rec.SessionTitle != "chat" || rec.Tool != "claude" ||
		rec.ClaudeSessionID != "conversation-1" || !rec.RequireInputPrompt || !rec.IgnoreBudget ||
		rec.Key != "web-chat:chat-session:client-0001" || rec.State != sendqueue.StateQueued {
		t.Fatalf("unexpected record: %+v", rec)
	}
	deadline, err := time.Parse(time.RFC3339Nano, rec.Deadline)
	if err != nil || deadline.Before(before.Add(sendqueue.DefaultRetryBudget-time.Minute)) {
		t.Fatalf("deadline %q is not the default retry budget", rec.Deadline)
	}
	if len(f.started) != 1 || f.started[0] != "_test/chat-session" {
		t.Fatalf("worker starts: %v", f.started)
	}
}

func TestSessionChatSendWorkerStartFailureStillQueues(t *testing.T) {
	f := newChatSendFixture(t, Config{WebMutations: true})
	f.srv.startSendWorker = func(string, string) error { return fmt.Errorf("no worker") }
	rr := f.do(t, "POST", "/api/sessions/chat-session/send", chatSendBody("hello", "client-0001"), nil)
	if rr.Code != http.StatusAccepted || !strings.Contains(rr.Body.String(), `"warning"`) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if n := len(f.records(t, "chat-session")); n != 1 {
		t.Fatalf("want 1 record, got %d", n)
	}
}

// A browser retries a POST whose answer it never saw with the same
// client_id. The retry must return the first record and queue nothing.
func TestSessionChatSendIsIdempotentPerClientID(t *testing.T) {
	f := newChatSendFixture(t, Config{WebMutations: true})
	send := func(body string, want int) chatSendResponse {
		t.Helper()
		rr := f.do(t, "POST", "/api/sessions/chat-session/send", body, nil)
		if rr.Code != want {
			t.Fatalf("status=%d want %d body=%s", rr.Code, want, rr.Body.String())
		}
		var resp chatSendResponse
		_ = json.Unmarshal(rr.Body.Bytes(), &resp)
		return resp
	}
	first := send(chatSendBody("only once", "client-0001"), http.StatusAccepted)
	retry := send(chatSendBody("only once", "client-0001"), http.StatusAccepted)
	if retry.SendID != first.SendID || retry.Created || !first.Created {
		t.Fatalf("retry queued again: first=%+v retry=%+v", first, retry)
	}
	send(chatSendBody("something else", "client-0001"), http.StatusConflict)
	if n := len(f.records(t, "chat-session")); n != 1 {
		t.Fatalf("want 1 record after retries, got %d", n)
	}
	other := send(chatSendBody("only once", "client-0002"), http.StatusAccepted)
	if other.SendID == first.SendID {
		t.Fatalf("a new client_id reused the old send: %+v", other)
	}
	if n := len(f.records(t, "chat-session")); n != 2 {
		t.Fatalf("want 2 records, got %d", n)
	}
}

func TestSessionChatSendRefusals(t *testing.T) {
	good := chatSendBody("hello", "client-0001")
	for _, tc := range []struct {
		name    string
		cfg     Config
		method  string
		path    string
		body    string
		header  map[string]string
		stopped bool
		want    int
		code    string
	}{
		{name: "read-only as agent-deck web serves it", cfg: Config{ReadOnly: true}, body: good, want: 403, code: ErrCodeForbidden},
		{name: "read-only with mutations flag", cfg: Config{ReadOnly: true, WebMutations: true}, body: good, want: 403, code: ErrCodeReadOnly},
		{name: "mutations off", cfg: Config{}, body: good, want: 403, code: ErrCodeForbidden},
		{name: "missing token", cfg: Config{WebMutations: true, Token: "secret"}, body: good, want: 401, code: ErrCodeUnauthorized},
		{name: "wrong token", cfg: Config{WebMutations: true, Token: "secret"}, body: good, header: map[string]string{"Authorization": "Bearer nope"}, want: 401, code: ErrCodeUnauthorized},
		{name: "cross origin", cfg: Config{WebMutations: true}, body: good, header: map[string]string{"Origin": "https://evil.example"}, want: 403, code: ErrCodeCSRF},
		{name: "no origin with token", cfg: Config{WebMutations: true, Token: "secret"}, body: good, header: map[string]string{"Origin": "", "Authorization": "Bearer secret"}, want: 403, code: ErrCodeCSRF},
		{name: "unknown session", cfg: Config{WebMutations: true}, path: "/api/sessions/missing/send", body: good, want: 404, code: ErrCodeNotFound},
		{name: "not running", cfg: Config{WebMutations: true}, body: good, stopped: true, want: 409},
		{name: "get", cfg: Config{WebMutations: true}, method: "GET", want: 405},
		{name: "bad json", cfg: Config{WebMutations: true}, body: `{"text":`, want: 400},
		{name: "empty text", cfg: Config{WebMutations: true}, body: chatSendBody("", "client-0001"), want: 400},
		{name: "blank text", cfg: Config{WebMutations: true}, body: chatSendBody(" \n\t", "client-0001"), want: 400},
		{name: "oversized text", cfg: Config{WebMutations: true}, body: chatSendBody(strings.Repeat("a", chatSendMaxBytes+1), "client-0001"), want: 400},
		{name: "missing client_id", cfg: Config{WebMutations: true}, body: `{"text":"hello"}`, want: 400},
		{name: "short client_id", cfg: Config{WebMutations: true}, body: chatSendBody("hello", "abc"), want: 400},
		{name: "client_id with a path", cfg: Config{WebMutations: true}, body: chatSendBody("hello", "../bad id"), want: 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newChatSendFixture(t, tc.cfg)
			f.running = !tc.stopped
			method, path := tc.method, tc.path
			if method == "" {
				method = "POST"
			}
			if path == "" {
				path = "/api/sessions/chat-session/send"
			}
			rr := f.do(t, method, path, tc.body, tc.header)
			if rr.Code != tc.want {
				t.Fatalf("status=%d want %d body=%s", rr.Code, tc.want, rr.Body.String())
			}
			if tc.code != "" && !strings.Contains(rr.Body.String(), `"code":"`+tc.code+`"`) {
				t.Fatalf("want code %s, body=%s", tc.code, rr.Body.String())
			}
			if n := len(f.records(t, "chat-session")) + len(f.records(t, "missing")); n != 0 {
				t.Fatalf("a refused send queued %d record(s)", n)
			}
			if len(f.started) != 0 {
				t.Fatalf("a refused send started a worker: %v", f.started)
			}
		})
	}
}

func TestSessionChatSendAcceptsTokenAndMaxText(t *testing.T) {
	f := newChatSendFixture(t, Config{WebMutations: true, Token: "secret"})
	rr := f.do(t, "POST", "/api/sessions/chat-session/send", chatSendBody(strings.Repeat("a", chatSendMaxBytes), "client-0001"),
		map[string]string{"Authorization": "Bearer secret"})
	if rr.Code != http.StatusAccepted {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
}

func TestSessionChatSendStatusListsOnlyThisSession(t *testing.T) {
	f := newChatSendFixture(t, Config{WebMutations: true, Token: "secret"})
	auth := map[string]string{"Authorization": "Bearer secret"}
	for i := 0; i < chatSendStatusLimit+2; i++ {
		rr := f.do(t, "POST", "/api/sessions/chat-session/send", chatSendBody(fmt.Sprintf("message %d", i), fmt.Sprintf("client-%04d", i)), auth)
		if rr.Code != http.StatusAccepted {
			t.Fatalf("send %d: status=%d body=%s", i, rr.Code, rr.Body.String())
		}
	}
	if rr := f.do(t, "POST", "/api/sessions/other-session/send", chatSendBody("for the other one", "client-other"), auth); rr.Code != http.StatusAccepted {
		t.Fatalf("other send: status=%d body=%s", rr.Code, rr.Body.String())
	}
	dir, err := session.GetProfileDir("_test")
	if err != nil {
		t.Fatal(err)
	}
	recs := f.records(t, "chat-session")
	last := recs[len(recs)-1]
	if _, err := sendqueue.Update(sendqueue.Dir(dir), last.SendID, time.Now(), func(r *sendqueue.Record) {
		r.State, r.Reason = sendqueue.StateFailed, "target busy past deadline"
	}); err != nil {
		t.Fatal(err)
	}

	rr := f.do(t, "GET", "/api/sessions/chat-session/send-status", "", auth)
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var body struct {
		Sends []chatSendStatus `json:"sends"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Sends) != chatSendStatusLimit {
		t.Fatalf("want %d sends, got %d", chatSendStatusLimit, len(body.Sends))
	}
	for i, s := range body.Sends {
		want := fmt.Sprintf("message %d", i+2)
		if s.Message != want || s.ClientID != fmt.Sprintf("client-%04d", i+2) || s.Sender != "web" {
			t.Fatalf("send %d: %+v, want %q oldest first", i, s, want)
		}
	}
	newest := body.Sends[len(body.Sends)-1]
	if newest.State != sendqueue.StateFailed || !newest.Final || newest.Reason == "" || body.Sends[0].Final {
		t.Fatalf("states not reported: first=%+v newest=%+v", body.Sends[0], newest)
	}

	for _, tc := range []struct {
		name   string
		method string
		path   string
		header map[string]string
		want   int
	}{
		{name: "missing token", method: "GET", path: "/api/sessions/chat-session/send-status", want: 401},
		{name: "unknown session", method: "GET", path: "/api/sessions/missing/send-status", header: auth, want: 404},
		{name: "post", method: "POST", path: "/api/sessions/chat-session/send-status", header: auth, want: 405},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if rr := f.do(t, tc.method, tc.path, "", tc.header); rr.Code != tc.want {
				t.Fatalf("status=%d want %d body=%s", rr.Code, tc.want, rr.Body.String())
			}
		})
	}
}

func TestSessionChatSendStatusReadableWhenReadOnly(t *testing.T) {
	f := newChatSendFixture(t, Config{ReadOnly: true})
	rr := f.do(t, "GET", "/api/sessions/chat-session/send-status", "", nil)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"sends":[]`) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
}
