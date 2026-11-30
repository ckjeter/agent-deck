package web

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/asheshgoplani/agent-deck/internal/sendqueue"
	"github.com/asheshgoplani/agent-deck/internal/session"
)

func newChatSendTestServer(t *testing.T) (*Server, *session.Instance) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", "")
	inst := session.NewInstanceWithTool("chat", t.TempDir(), "codex")
	inst.ID = "chat-session"
	srv := NewServer(Config{ListenAddr: "127.0.0.1:0", WebMutations: true})
	service := NewSessionDataService("")
	service.openStorage = func(string) (storageLoader, error) {
		return &fakeStorage{instances: []*session.Instance{inst}, profile: "_test"}, nil
	}
	srv.menuData = service
	srv.startChatWorker = func(string, string) error { return nil }
	return srv, inst
}

func chatSendRequest(srv *Server, method, path, body string) *httptest.ResponseRecorder {
	rr := httptest.NewRecorder()
	req := newLocalRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", "http://localhost")
	srv.Handler().ServeHTTP(rr, req)
	return rr
}

func chatSendRecords(t *testing.T, sessionID string) []*sendqueue.Record {
	t.Helper()
	dir, err := session.GetProfileDir("_test")
	if err != nil {
		t.Fatal(err)
	}
	records, err := sendqueue.List(sendqueue.Dir(dir), sessionID)
	if err != nil {
		t.Fatal(err)
	}
	return records
}

func startChatTarget(t *testing.T, inst *session.Instance) {
	t.Helper()
	tmuxSession := inst.GetTmuxSession()
	if err := tmuxSession.Start("sleep 60"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tmuxSession.Kill() })
}

func TestSessionChatSendQueuesOneRecord(t *testing.T) {
	srv, inst := newChatSendTestServer(t)
	startChatTarget(t, inst)
	var workerProfile, workerID string
	srv.startChatWorker = func(profile, id string) error {
		workerProfile, workerID = profile, id
		return nil
	}
	message := "你好\nPaste this verbatim: `echo $HOME`"
	body, _ := json.Marshal(map[string]string{"text": message, "client_id": "browser-message-1"})
	rr := chatSendRequest(srv, http.MethodPost, "/api/sessions/chat-session/send", string(body))
	if rr.Code != http.StatusAccepted {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var response struct {
		SendID string `json:"send_id"`
		State  string `json:"state"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if response.SendID == "" || response.State != sendqueue.StateQueued {
		t.Fatalf("unexpected response: %s", rr.Body.String())
	}
	if workerProfile != "_test" || workerID != inst.ID {
		t.Fatalf("worker got profile=%q session=%q", workerProfile, workerID)
	}
	records := chatSendRecords(t, inst.ID)
	if len(records) != 1 {
		t.Fatalf("got %d records, want 1", len(records))
	}
	record := records[0]
	if record.SendID != response.SendID || record.Message != message || record.SessionID != inst.ID || record.SessionTitle != inst.Title || record.Tool != inst.Tool {
		t.Fatalf("unexpected record: %+v", record)
	}
	if record.Key != "web-send:chat-session:browser-message-1" || record.Sender != "web" || !record.RequireInputPrompt || !record.IgnoreBudget {
		t.Fatalf("unexpected queue options: %+v", record)
	}
	created, err := time.Parse(time.RFC3339Nano, record.CreatedAt)
	if err != nil {
		t.Fatal(err)
	}
	deadline, err := time.Parse(time.RFC3339Nano, record.Deadline)
	if err != nil {
		t.Fatal(err)
	}
	if got := deadline.Sub(created); got != sendqueue.DefaultRetryBudget {
		t.Fatalf("retry budget=%s, want %s", got, sendqueue.DefaultRetryBudget)
	}
}

func TestSessionChatSendIsIdempotentPerClientID(t *testing.T) {
	srv, inst := newChatSendTestServer(t)
	startChatTarget(t, inst)
	send := func(clientID string) string {
		t.Helper()
		body := fmt.Sprintf(`{"text":"only once","client_id":%q}`, clientID)
		rr := chatSendRequest(srv, http.MethodPost, "/api/sessions/chat-session/send", body)
		if rr.Code != http.StatusAccepted {
			t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
		}
		var response struct {
			SendID string `json:"send_id"`
		}
		if err := json.Unmarshal(rr.Body.Bytes(), &response); err != nil {
			t.Fatal(err)
		}
		return response.SendID
	}
	first := send("browser-message-1")
	retry := send("browser-message-1")
	if first == "" || retry != first {
		t.Fatalf("retry returned a different record: first=%q retry=%q", first, retry)
	}
	records := chatSendRecords(t, inst.ID)
	if len(records) != 1 || records[0].Message != "only once" {
		t.Fatalf("retry queued another record: %+v", records)
	}
}

func TestSessionChatSendRefusalsQueueNothing(t *testing.T) {
	validBody := `{"text":"hello","client_id":"browser-message-1"}`
	for _, tc := range []struct {
		name       string
		method     string
		path       string
		body       string
		readOnly   bool
		mutations  bool
		token      bool
		authorize  bool
		origin     bool
		wantStatus int
	}{
		{name: "read only", body: validBody, readOnly: true, mutations: true, origin: true, wantStatus: http.StatusForbidden},
		{name: "mutations off", body: validBody, origin: true, wantStatus: http.StatusForbidden},
		{name: "missing token", body: validBody, mutations: true, token: true, origin: true, wantStatus: http.StatusUnauthorized},
		{name: "missing csrf", body: validBody, mutations: true, token: true, authorize: true, wantStatus: http.StatusForbidden},
		{name: "unknown session", path: "missing", body: validBody, mutations: true, origin: true, wantStatus: http.StatusNotFound},
		{name: "bad json", body: `{`, mutations: true, origin: true, wantStatus: http.StatusBadRequest},
		{name: "empty text", body: `{"text":" ","client_id":"browser-message-1"}`, mutations: true, origin: true, wantStatus: http.StatusBadRequest},
		{name: "missing client id", body: `{"text":"hello"}`, mutations: true, origin: true, wantStatus: http.StatusBadRequest},
		{name: "invalid client id", body: `{"text":"hello","client_id":"../bad"}`, mutations: true, origin: true, wantStatus: http.StatusBadRequest},
		{name: "wrong method", method: http.MethodGet, mutations: true, origin: true, wantStatus: http.StatusMethodNotAllowed},
		{name: "stopped session", body: validBody, mutations: true, origin: true, wantStatus: http.StatusConflict},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, inst := newChatSendTestServer(t)
			srv.cfg.ReadOnly = tc.readOnly
			srv.cfg.WebMutations = tc.mutations
			if tc.token {
				srv.cfg.Token = "secret"
			}
			method := tc.method
			if method == "" {
				method = http.MethodPost
			}
			id := tc.path
			if id == "" {
				id = inst.ID
			}
			req := newLocalRequest(method, "/api/sessions/"+id+"/send", strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			if tc.origin {
				req.Header.Set("Origin", "http://localhost")
			}
			if tc.authorize {
				req.Header.Set("Authorization", "Bearer secret")
			}
			workerCalls := 0
			srv.startChatWorker = func(string, string) error {
				workerCalls++
				return nil
			}
			rr := httptest.NewRecorder()
			srv.Handler().ServeHTTP(rr, req)
			if rr.Code != tc.wantStatus {
				t.Fatalf("status=%d want=%d body=%s", rr.Code, tc.wantStatus, rr.Body.String())
			}
			if records := chatSendRecords(t, ""); len(records) != 0 || workerCalls != 0 {
				t.Fatalf("refusal queued records=%d worker calls=%d", len(records), workerCalls)
			}
		})
	}
}

func TestSessionChatSendRejectsOversizedText(t *testing.T) {
	srv, inst := newChatSendTestServer(t)
	body, _ := json.Marshal(map[string]string{"text": strings.Repeat("x", maxChatMessageBytes+1), "client_id": "browser-message-1"})
	rr := chatSendRequest(srv, http.MethodPost, "/api/sessions/chat-session/send", string(body))
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if records := chatSendRecords(t, inst.ID); len(records) != 0 {
		t.Fatalf("oversized text queued %d records", len(records))
	}
}

func TestSessionChatSendStatusListsOnlyTargetSession(t *testing.T) {
	srv, inst := newChatSendTestServer(t)
	dir, err := session.GetProfileDir("_test")
	if err != nil {
		t.Fatal(err)
	}
	queueDir := sendqueue.Dir(dir)
	now := time.Now()
	active, err := sendqueue.EnqueueOnce("_test", queueDir, sendqueue.Send{
		SessionID: inst.ID, Message: "waiting", Running: true, Key: "web-send:chat-session:browser-message-1",
	}, now)
	if err != nil {
		t.Fatal(err)
	}
	failed, err := sendqueue.Enqueue("_test", queueDir, sendqueue.Send{SessionID: inst.ID, Message: "failed", Running: true}, now.Add(time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := sendqueue.Update(queueDir, failed.SendID, now.Add(time.Second), func(r *sendqueue.Record) {
		r.State, r.Reason = sendqueue.StateFailed, "target busy"
	}); err != nil {
		t.Fatal(err)
	}
	landed, err := sendqueue.Enqueue("_test", queueDir, sendqueue.Send{SessionID: inst.ID, Message: "landed", Running: true}, now.Add(2*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := sendqueue.Update(queueDir, landed.SendID, now.Add(2*time.Second), func(r *sendqueue.Record) { r.State = sendqueue.StateLanded }); err != nil {
		t.Fatal(err)
	}
	if _, err := sendqueue.Enqueue("_test", queueDir, sendqueue.Send{SessionID: "other-session", Message: "other", Running: true}, now.Add(3*time.Second)); err != nil {
		t.Fatal(err)
	}
	rr := chatSendRequest(srv, http.MethodGet, "/api/sessions/chat-session/send-status", "")
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var response struct {
		Sends []chatSendStatus `json:"sends"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if len(response.Sends) != 3 {
		t.Fatalf("got %d sends, want 3: %s", len(response.Sends), rr.Body.String())
	}
	if response.Sends[0].SendID != active.SendID || response.Sends[1].SendID != failed.SendID || response.Sends[2].SendID != landed.SendID {
		t.Fatalf("wrong order or session: %+v", response.Sends)
	}
	if response.Sends[0].ClientID != "browser-message-1" || response.Sends[0].Final || response.Sends[0].CreatedAt == "" || response.Sends[0].UpdatedAt == "" {
		t.Fatalf("unexpected active send: %+v", response.Sends[0])
	}
	if !response.Sends[1].Final || response.Sends[1].Error != "target busy" {
		t.Fatalf("unexpected failed send: %+v", response.Sends[1])
	}
	if !response.Sends[2].Final || response.Sends[2].State != sendqueue.StateLanded {
		t.Fatalf("unexpected landed send: %+v", response.Sends[2])
	}
	if got := rr.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control=%q", got)
	}
}

func TestSessionChatSendStatusCapsRecentRecords(t *testing.T) {
	srv, inst := newChatSendTestServer(t)
	dir, err := session.GetProfileDir("_test")
	if err != nil {
		t.Fatal(err)
	}
	queueDir := sendqueue.Dir(dir)
	now := time.Now()
	for i := 0; i < chatSendStatusLimit+5; i++ {
		record, err := sendqueue.Enqueue("_test", queueDir, sendqueue.Send{SessionID: inst.ID, Message: fmt.Sprint(i), Running: true}, now.Add(time.Duration(i)*time.Second))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := sendqueue.Update(queueDir, record.SendID, now.Add(time.Duration(i)*time.Second), func(r *sendqueue.Record) { r.State = sendqueue.StateFailed }); err != nil {
			t.Fatal(err)
		}
	}
	rr := chatSendRequest(srv, http.MethodGet, "/api/sessions/chat-session/send-status", "")
	var response struct {
		Sends []chatSendStatus `json:"sends"`
	}
	if rr.Code != http.StatusOK || json.Unmarshal(rr.Body.Bytes(), &response) != nil {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if len(response.Sends) != chatSendStatusLimit || response.Sends[0].Message != "5" || response.Sends[len(response.Sends)-1].Message != fmt.Sprint(chatSendStatusLimit+4) {
		t.Fatalf("unexpected capped page: %+v", response.Sends)
	}
}
