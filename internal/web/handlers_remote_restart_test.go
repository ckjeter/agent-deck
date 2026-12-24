package web

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/asheshgoplani/agent-deck/internal/session"
)

type fakeRemoteRestarter struct {
	ids []string
	err error
}

func (f *fakeRemoteRestarter) RestartStoppedSession(_ context.Context, id string, fresh bool) error {
	if fresh {
		return errors.New("fresh is not expected")
	}
	f.ids = append(f.ids, id)
	return f.err
}

func newRemoteRestartServer(t *testing.T, runner *fakeRemoteRestarter, mutations, online bool) *Server {
	t.Helper()
	srv := NewServer(Config{WebMutations: mutations, RemoteFleet: &fakeRemoteFleetLoader{snapshot: session.RemoteFleetSnapshot{
		ObservedAt: time.Now(),
		Remotes: []session.RemoteFleetRemote{{Name: "ally", Online: online, Sessions: []session.RemoteSessionInfo{
			{ID: "dead-1", Status: "error"},
			{ID: "stopped-1", Status: "stopped"},
			{ID: "live-1", Status: "running"},
		}}},
	}}})
	srv.remoteRestarter = func(name string) (remoteRestarter, error) {
		if name != "ally" {
			return nil, errRemoteNotConfigured
		}
		return runner, nil
	}
	return srv
}

func postRemoteRestart(srv *Server, path string) *httptest.ResponseRecorder {
	rr := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rr, newLocalRequest(http.MethodPost, path, nil))
	return rr
}

func TestRemoteRestartRestartsDeadSessions(t *testing.T) {
	runner := &fakeRemoteRestarter{}
	srv := newRemoteRestartServer(t, runner, true, true)
	for _, id := range []string{"dead-1", "stopped-1"} {
		rr := postRemoteRestart(srv, "/api/remotes/ally/sessions/"+id+"/restart")
		if rr.Code != http.StatusOK {
			t.Fatalf("%s: status %d body %s", id, rr.Code, rr.Body.String())
		}
	}
	if len(runner.ids) != 2 || runner.ids[0] != "dead-1" || runner.ids[1] != "stopped-1" {
		t.Fatalf("restarted %v", runner.ids)
	}
}

func TestRemoteRestartRefusals(t *testing.T) {
	cases := []struct {
		name      string
		path      string
		method    string
		mutations bool
		online    bool
		want      int
	}{
		{"mutations off", "/api/remotes/ally/sessions/dead-1/restart", http.MethodPost, false, true, http.StatusForbidden},
		{"live session", "/api/remotes/ally/sessions/live-1/restart", http.MethodPost, true, true, http.StatusConflict},
		{"unknown session", "/api/remotes/ally/sessions/nope/restart", http.MethodPost, true, true, http.StatusNotFound},
		{"unknown remote", "/api/remotes/other/sessions/dead-1/restart", http.MethodPost, true, true, http.StatusNotFound},
		{"offline remote", "/api/remotes/ally/sessions/dead-1/restart", http.MethodPost, true, false, http.StatusServiceUnavailable},
		{"get", "/api/remotes/ally/sessions/dead-1/restart", http.MethodGet, true, true, http.StatusMethodNotAllowed},
		{"unknown action", "/api/remotes/ally/sessions/dead-1/stop", http.MethodPost, true, true, http.StatusNotFound},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			runner := &fakeRemoteRestarter{}
			srv := newRemoteRestartServer(t, runner, tc.mutations, tc.online)
			rr := httptest.NewRecorder()
			srv.Handler().ServeHTTP(rr, newLocalRequest(tc.method, tc.path, nil))
			if rr.Code != tc.want {
				t.Fatalf("status %d want %d body %s", rr.Code, tc.want, rr.Body.String())
			}
			if len(runner.ids) != 0 {
				t.Fatalf("restarted %v", runner.ids)
			}
		})
	}
}

func TestRemoteRestartReportsRemoteFailure(t *testing.T) {
	runner := &fakeRemoteRestarter{err: errors.New("remote skipped restart: session is running")}
	srv := newRemoteRestartServer(t, runner, true, true)
	rr := postRemoteRestart(srv, "/api/remotes/ally/sessions/dead-1/restart")
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("status %d body %s", rr.Code, rr.Body.String())
	}
}
