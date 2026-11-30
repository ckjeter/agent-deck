package web

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/asheshgoplani/agent-deck/internal/sendqueue"
	"github.com/asheshgoplani/agent-deck/internal/session"
	"golang.org/x/time/rate"
)

const chatTestPath = "/api/sessions/chat-session/"
const chatTestPayload = `{"text":"你好\nKeep this text verbatim ","client_id":"client-123"}`

func newChatSendTestServer(t *testing.T, cfg Config) (*Server, *session.Instance, string) {
	t.Helper()
	t.Setenv("AGENTDECK_EVENTS_BUS", "off")
	inst := session.NewInstanceWithTool("chat", t.TempDir(), "claude")
	inst.ID = "chat-session"
	inst.ClaudeSessionID = "conversation"
	service := NewSessionDataService("requested-profile")
	profile := session.GetEffectiveProfile("")
	service.openStorage = func(string) (storageLoader, error) {
		return &fakeStorage{instances: []*session.Instance{inst}, profile: profile}, nil
	}
	cfg.MenuData = service
	srv := NewServer(cfg)
	srv.startChatWorker = func(string, string) error {
		t.Error("unexpected worker start")
		return nil
	}
	dir, err := session.GetProfileDir(profile)
	if err != nil {
		t.Fatal(err)
	}
	return srv, inst, sendqueue.Dir(dir)
}

func chatSendRequest(srv *Server, method, path, payload, token, origin string) *httptest.ResponseRecorder {
	req := newLocalRequest(method, path, strings.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", origin)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	rr := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rr, req)
	return rr
}

func TestSessionChatSendQueuesOnce(t *testing.T) {
	for _, workerFails := range []bool{false, true} {
		name := "starts worker"
		if workerFails {
			name = "worker unavailable"
		}
		t.Run(name, func(t *testing.T) {
			t.Setenv("AGENTDECK_PROFILE", "chat-"+strings.ReplaceAll(name, " ", "-"))
			srv, inst, dir := newChatSendTestServer(t, Config{WebMutations: true, Token: "secret"})
			tmuxSession := inst.GetTmuxSession()
			if err := tmuxSession.Start("sleep 60"); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = tmuxSession.Kill() })
			starts := 0
			srv.startChatWorker = func(profile, id string) error {
				starts++
				if profile != session.GetEffectiveProfile("") || id != inst.ID {
					t.Fatalf("unexpected worker target %q in %q", id, profile)
				}
				if workerFails {
					return errors.New("worker unavailable")
				}
				return nil
			}
			var sendID string
			for range 2 {
				rr := chatSendRequest(srv, http.MethodPost, chatTestPath+"send", chatTestPayload, "secret", "http://localhost")
				var reply struct {
					SendID  string `json:"send_id"`
					State   string `json:"state"`
					Warning string `json:"warning"`
				}
				if err := json.Unmarshal(rr.Body.Bytes(), &reply); err != nil || rr.Code != http.StatusAccepted ||
					reply.SendID == "" || reply.State != sendqueue.StateQueued || (reply.Warning != "") != workerFails {
					t.Fatalf("send returned %d: %s (decode error %v)", rr.Code, rr.Body, err)
				}
				if sendID != "" && sendID != reply.SendID {
					t.Fatalf("retry returned %q, first send was %q", reply.SendID, sendID)
				}
				sendID = reply.SendID
			}
			records, err := sendqueue.List(dir, "")
			if err != nil || len(records) != 1 {
				t.Fatalf("queue has %d records: %v", len(records), err)
			}
			rec := records[0]
			if starts != 2 || rec.SendID != sendID || rec.SessionID != inst.ID || rec.SessionTitle != inst.Title ||
				rec.Tool != inst.Tool || rec.ClaudeSessionID != inst.ClaudeSessionID || rec.Sender != "web" ||
				rec.Message != "你好\nKeep this text verbatim " || rec.Key != "web-send:chat-session:client-123" ||
				!rec.RequireInputPrompt || !rec.IgnoreBudget || rec.Attempts != 0 {
				t.Fatalf("worker starts %d, queue record %+v", starts, rec)
			}
			created, err := time.Parse(time.RFC3339Nano, rec.CreatedAt)
			if err != nil || rec.Deadline != created.Add(sendqueue.DefaultRetryBudget).Format(time.RFC3339Nano) {
				t.Fatalf("unexpected retry deadline %q for record created %q", rec.Deadline, rec.CreatedAt)
			}
			if _, err := sendqueue.Update(dir, sendID, time.Now(), func(r *sendqueue.Record) {
				r.State, r.Settled = sendqueue.StateUncertain, true
			}); err != nil {
				t.Fatal(err)
			}
			rr := chatSendRequest(srv, http.MethodPost, chatTestPath+"send", chatTestPayload, "secret", "http://localhost")
			var settled map[string]string
			if err := json.Unmarshal(rr.Body.Bytes(), &settled); err != nil || rr.Code != http.StatusAccepted ||
				settled["send_id"] != sendID || settled["state"] != sendqueue.StateUncertain || starts != 2 {
				t.Fatalf("settled retry returned %d: %s, worker starts %d", rr.Code, rr.Body, starts)
			}
		})
	}
}

func TestSessionChatSendGuards(t *testing.T) {
	for _, tc := range []struct {
		name, method, path, body                                                string
		readOnly, disabled, noToken, noOrigin, crossOrigin, remote, rateLimited bool
		want                                                                    int
	}{
		{name: "read-only", readOnly: true, want: 403},
		{name: "mutations disabled", disabled: true, want: 403},
		{name: "missing token", noToken: true, want: 401},
		{name: "missing CSRF headers", noOrigin: true, want: 403},
		{name: "cross origin", crossOrigin: true, want: 403},
		{name: "unknown session", path: "/api/sessions/missing/send", want: 404},
		{name: "wrong method", method: http.MethodGet, want: 405},
		{name: "bad JSON", body: "{", want: 400},
		{name: "trailing JSON", body: chatTestPayload + "{}", want: 400},
		{name: "missing client id", body: `{"text":"hello"}`, want: 400},
		{name: "invalid client id", body: `{"text":"hello","client_id":"invalid:id"}`, want: 400},
		{name: "empty text", body: `{"text":"  ","client_id":"client-123"}`, want: 400},
		{name: "oversized text", body: `{"text":"` + strings.Repeat("a", 64*1024+1) + `","client_id":"client-123"}`, want: 400},
		{name: "SSH session", remote: true, want: 501},
		{name: "rate limited", rateLimited: true, want: 429},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, inst, dir := newChatSendTestServer(t, Config{WebMutations: !tc.disabled, ReadOnly: tc.readOnly, Token: "secret"})
			if tc.remote {
				inst.SSHHost = "remote.example"
			}
			if tc.rateLimited {
				srv.mutationLimiter = rate.NewLimiter(0, 0)
			}
			method, path, body, token, origin := http.MethodPost, chatTestPath+"send", chatTestPayload, "secret", "http://localhost"
			if tc.method != "" {
				method = tc.method
			}
			if tc.path != "" {
				path = tc.path
			}
			if tc.body != "" {
				body = tc.body
			}
			if tc.noToken {
				token = ""
			}
			if tc.noOrigin {
				origin = ""
			}
			if tc.crossOrigin {
				origin = "https://other.example"
			}
			rr := chatSendRequest(srv, method, path, body, token, origin)
			if rr.Code != tc.want {
				t.Fatalf("send returned %d, want %d: %s", rr.Code, tc.want, rr.Body)
			}
			if records, err := sendqueue.List(dir, ""); err != nil || len(records) != 0 {
				t.Fatalf("refused send left %d queue records: %v", len(records), err)
			}
		})
	}
}

func TestSessionChatSendStatus(t *testing.T) {
	t.Setenv("AGENTDECK_PROFILE", "chat-send-status")
	srv, inst, dir := newChatSendTestServer(t, Config{ReadOnly: true, Token: "secret"})
	profile := session.GetEffectiveProfile("")
	now := time.Now()
	var ids []string
	for i := range 22 {
		target := inst.ID
		if i == 20 {
			target = "other-session"
		}
		queued := sendqueue.Send{SessionID: target, Message: "hello", Running: i != 21}
		if i == 21 {
			queued.Key = "web-send:" + target + ":client-123"
		}
		rec, err := sendqueue.Enqueue(profile, dir, queued, now)
		if err != nil {
			t.Fatal(err)
		}
		if i != 20 {
			ids = append(ids, rec.SendID)
		}
	}
	rr := chatSendRequest(srv, http.MethodGet, chatTestPath+"send-status", "", "secret", "")
	var reply struct {
		Sends []struct {
			SendID    string `json:"send_id"`
			ClientID  string `json:"client_id"`
			State     string `json:"state"`
			Final     bool   `json:"final"`
			Reason    string `json:"reason"`
			CreatedAt string `json:"created_at"`
			UpdatedAt string `json:"updated_at"`
		} `json:"sends"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &reply); err != nil || rr.Code != http.StatusOK ||
		rr.Header().Get("Cache-Control") != "no-store" || len(reply.Sends) != 20 {
		t.Fatalf("send-status returned %d: %s (decode error %v)", rr.Code, rr.Body, err)
	}
	for i, send := range reply.Sends {
		if send.SendID != ids[i+1] {
			t.Fatalf("send %d: got %q, want %q", i, send.SendID, ids[i+1])
		}
	}
	last := reply.Sends[len(reply.Sends)-1]
	if !last.Final || last.ClientID != "client-123" || last.State != sendqueue.StateFailed ||
		last.Reason != "target not running" || last.CreatedAt == "" || last.UpdatedAt == "" {
		t.Fatalf("unexpected last send: %+v", last)
	}
	for _, tc := range []struct {
		method, path, token string
		want                int
	}{
		{http.MethodGet, chatTestPath + "send-status", "", 401},
		{http.MethodGet, "/api/sessions/missing/send-status", "secret", 404},
		{http.MethodPost, chatTestPath + "send-status", "secret", 405},
	} {
		rr := chatSendRequest(srv, tc.method, tc.path, "", tc.token, "http://localhost")
		if rr.Code != tc.want {
			t.Errorf("%s %s returned %d, want %d", tc.method, tc.path, rr.Code, tc.want)
		}
	}
}
