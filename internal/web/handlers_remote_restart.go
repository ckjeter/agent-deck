package web

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/asheshgoplani/agent-deck/internal/session"
)

// remoteRestarter restarts one dead session on a remote: the SSH runner's
// RestartStoppedSession, which the TUI's Enter on a dead remote row uses.
type remoteRestarter interface {
	RestartStoppedSession(ctx context.Context, sessionID string, fresh bool) error
}

func configuredRemoteRestarter(name string) (remoteRestarter, error) {
	cfg, err := session.LoadUserConfig()
	if err != nil {
		return nil, err
	}
	remote, ok := cfg.Remotes[name]
	if !ok {
		return nil, errRemoteNotConfigured
	}
	return session.NewSSHRunner(name, remote), nil
}

// remoteRestartTimeout bounds one remote restart (a var so tests can shorten it).
var remoteRestartTimeout = 60 * time.Second

// handleRemoteSessionRestart is POST /api/remotes/{name}/sessions/{id}/restart.
// It restarts a remote session the fleet scan lists as stopped or error, the
// same as Enter on that row in the TUI. The remote's --if-stopped guard
// refuses a session that came back to life in the meantime.
func (s *Server) handleRemoteSessionRestart(w http.ResponseWriter, r *http.Request, name, id string) {
	if r.Method != http.MethodPost {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeMethodNotAllowed, "method not allowed")
		return
	}
	if !s.checkMutationsAllowed(w) || !s.checkMutationRateLimit(w) {
		return
	}
	if !remoteTimelineID.MatchString(id) {
		writeAPIError(w, http.StatusNotFound, ErrCodeNotFound, "remote session not found")
		return
	}
	if s.remoteFleet == nil {
		writeAPIError(w, http.StatusServiceUnavailable, ErrCodeNotImplemented, "remote fleet is unavailable")
		return
	}
	fleet := s.remoteFleet.Snapshot()
	listed, online, status := false, false, ""
	for _, remote := range fleet.Remotes {
		if remote.Name != name {
			continue
		}
		listed, online = true, remote.Online
		for _, inst := range remote.Sessions {
			if inst.ID == id {
				status = strings.ToLower(inst.Status)
			}
		}
	}
	if listed && !online {
		writeAPIError(w, http.StatusServiceUnavailable, ErrCodeRemoteOffline, "remote is offline")
		return
	}
	if status == "" {
		writeAPIError(w, http.StatusNotFound, ErrCodeNotFound, "remote session not found")
		return
	}
	if status != string(session.StatusStopped) && status != string(session.StatusError) {
		writeAPIError(w, http.StatusConflict, ErrCodeBadRequest, "session is "+status+", only a stopped or errored session restarts here")
		return
	}
	newRestarter := s.remoteRestarter
	if newRestarter == nil {
		newRestarter = configuredRemoteRestarter
	}
	runner, err := newRestarter(name)
	if errors.Is(err, errRemoteNotConfigured) {
		writeAPIError(w, http.StatusNotFound, ErrCodeNotFound, "remote not found")
		return
	}
	if err != nil {
		writeAPIError(w, http.StatusInternalServerError, ErrCodeInternalError, "failed to open the remote")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), remoteRestartTimeout)
	defer cancel()
	if err := runner.RestartStoppedSession(ctx, id, false); err != nil {
		writeAPIError(w, http.StatusBadGateway, ErrCodeInternalError, "restart on "+name+" failed: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, SessionActionResponse{SessionID: id})
}
