package web

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/asheshgoplani/agent-deck/internal/logging"
	"github.com/asheshgoplani/agent-deck/internal/sendqueue"
	"github.com/asheshgoplani/agent-deck/internal/session"
)

var chatSendLog = logging.ForComponent(logging.CompWeb)

// chatSendMaxBytes caps one chat message. The worker types it into the
// agent's composer through tmux: 64 KiB is far above a typed or dictated
// message and keeps one request from queueing a huge paste into a pane.
const chatSendMaxBytes = 64 << 10

// chatSendStatusLimit is how many of a session's newest sends send-status lists.
const chatSendStatusLimit = 20

// chatSendSender is the queue record's sender for a message typed in the web chat.
const chatSendSender = "web"

var validChatClientID = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)

// chatSendKeyPrefix starts the sendqueue key of a chat send. The key is
// session scoped, so one client_id never collides across sessions.
const chatSendKeyPrefix = "web-chat:"

func chatSendKey(sessionID, clientID string) string {
	return chatSendKeyPrefix + sessionID + ":" + clientID
}

// loadChatSession finds a local session and the resolved profile that owns
// its send queue.
func (s *Server) loadChatSession(id string) (*session.Instance, string, error) {
	service, ok := s.menuData.(*SessionDataService)
	if !ok {
		service = NewSessionDataService(s.cfg.Profile)
	}
	storage, opened, err := service.resolveAndOpenStorage()
	if err != nil {
		return nil, "", err
	}
	defer func() { _ = storage.Close() }()
	instances, _, err := storage.LoadWithGroups()
	if err != nil {
		return nil, "", fmt.Errorf("load sessions for profile %q: %w", opened, err)
	}
	profile, err := session.ResolveProfileForStorage(opened)
	if err != nil {
		return nil, "", fmt.Errorf("resolving profile %q for the send queue: %w", opened, err)
	}
	for _, inst := range instances {
		if inst.ID == id {
			return inst, profile, nil
		}
	}
	return nil, "", ErrSessionNotFound
}

func writeChatSessionError(w http.ResponseWriter, err error) {
	if errors.Is(err, ErrSessionNotFound) {
		writeAPIError(w, http.StatusNotFound, ErrCodeNotFound, "session not found")
		return
	}
	chatSendLog.Warn("chat_session_load_failed", slog.String("error", err.Error()))
	writeAPIError(w, http.StatusInternalServerError, ErrCodeInternalError, "failed to load session")
}

type chatSendResponse struct {
	SendID   string `json:"send_id"`
	ClientID string `json:"client_id"`
	State    string `json:"state"`
	Final    bool   `json:"final"`
	Created  bool   `json:"created"`
	Warning  string `json:"warning,omitempty"`
}

// handleSessionSend is POST /api/sessions/{id}/send: it queues the text on
// the session's send queue, as `session send --queue` does, and returns at
// once. The queue key is the session and the client's client_id, so a
// retried POST returns the record the first one made and never queues twice.
func (s *Server) handleSessionSend(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPost {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeMethodNotAllowed, "method not allowed")
		return
	}
	// --read-only also turns mutations off, so it answers like every other
	// mutating route. The read-only check covers a config that sets both.
	if !s.checkMutationsAllowed(w) {
		return
	}
	if s.cfg.ReadOnly {
		writeAPIError(w, http.StatusForbidden, ErrCodeReadOnly, "the server is read-only")
		return
	}
	if !s.checkMutationRateLimit(w) {
		return
	}
	var req struct {
		Text     string `json:"text"`
		ClientID string `json:"client_id"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeAPIError(w, http.StatusBadRequest, ErrCodeBadRequest, "invalid request body")
		return
	}
	switch {
	case strings.TrimSpace(req.Text) == "":
		writeAPIError(w, http.StatusBadRequest, ErrCodeBadRequest, "text is required")
		return
	case len(req.Text) > chatSendMaxBytes:
		writeAPIError(w, http.StatusBadRequest, ErrCodeBadRequest, fmt.Sprintf("text is longer than %d bytes", chatSendMaxBytes))
		return
	case !validChatClientID.MatchString(req.ClientID):
		writeAPIError(w, http.StatusBadRequest, ErrCodeBadRequest, "client_id must be 8 to 64 letters, digits, - or _")
		return
	}
	inst, profile, err := s.loadChatSession(id)
	if err != nil {
		writeChatSessionError(w, err)
		return
	}
	running := s.sendTargetRunning
	if running == nil {
		running = (*session.Instance).Exists
	}
	if !running(inst) {
		writeAPIError(w, http.StatusConflict, ErrCodeBadRequest, "session is not running")
		return
	}
	if err := inst.PromptDeliveryError(); err != nil {
		writeAPIError(w, http.StatusConflict, ErrCodeBadRequest, err.Error())
		return
	}
	profileDir, err := session.GetProfileDir(profile)
	if err != nil {
		chatSendLog.Warn("chat_send_profile_dir_failed", slog.String("profile", profile), slog.String("error", err.Error()))
		writeAPIError(w, http.StatusInternalServerError, ErrCodeInternalError, "failed to queue message")
		return
	}
	now := time.Now()
	// RequireInputPrompt: the person may not see the pane, so the worker
	// types only while an input prompt shows, never into a menu.
	queued := sendqueue.Send{
		SessionID: inst.ID, SessionTitle: inst.Title, Tool: inst.Tool, Running: true,
		Message: req.Text, RequireInputPrompt: true,
		Sender: chatSendSender, Deadline: now.Add(sendqueue.DefaultRetryBudget), Ledger: true,
		IgnoreBudget: true, Key: chatSendKey(inst.ID, req.ClientID),
	}
	if session.IsClaudeCompatible(inst.Tool) {
		queued.ClaudeSessionID = inst.ClaudeSessionID
	}
	rec, created, err := sendqueue.EnqueueOnce(profile, sendqueue.Dir(profileDir), queued, now)
	if err != nil {
		chatSendLog.Warn("chat_send_enqueue_failed", slog.String("session", inst.ID), slog.String("error", err.Error()))
		writeAPIError(w, http.StatusInternalServerError, ErrCodeInternalError, "failed to queue message")
		return
	}
	if rec.Message != req.Text {
		writeAPIError(w, http.StatusConflict, ErrCodeBadRequest, "client_id was already used for another message")
		return
	}
	resp := chatSendResponse{SendID: rec.SendID, ClientID: req.ClientID, State: rec.State, Final: rec.Final(), Created: created}
	if !rec.Final() {
		start := s.startSendWorker
		if start == nil {
			start = sendqueue.SpawnWorker
		}
		// A worker already running for the target holds its lock, so a
		// second one (a retried POST) exits at once.
		if err := start(profile, inst.ID); err != nil {
			chatSendLog.Warn("chat_send_worker_start_failed", slog.String("session", inst.ID),
				slog.String("send_id", rec.SendID), slog.String("error", err.Error()))
			resp.Warning = "queued, but the delivery worker did not start yet"
		}
	}
	writeJSON(w, http.StatusAccepted, resp)
}

type chatSendStatus struct {
	SendID      string `json:"send_id"`
	ClientID    string `json:"client_id,omitempty"`
	Sender      string `json:"sender,omitempty"`
	State       string `json:"state"`
	Final       bool   `json:"final"`
	Settled     bool   `json:"settled,omitempty"`
	Reason      string `json:"reason,omitempty"`
	Message     string `json:"message"`
	LandedRowID string `json:"landed_row_id,omitempty"`
	CreatedAt   string `json:"created_at"`
	UpdatedAt   string `json:"updated_at,omitempty"`
}

// handleSessionSendStatus is GET /api/sessions/{id}/send-status: the
// session's newest queued sends, oldest first.
func (s *Server) handleSessionSendStatus(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodGet {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeMethodNotAllowed, "method not allowed")
		return
	}
	inst, profile, err := s.loadChatSession(id)
	if err != nil {
		writeChatSessionError(w, err)
		return
	}
	profileDir, err := session.GetProfileDir(profile)
	if err != nil {
		chatSendLog.Warn("chat_send_profile_dir_failed", slog.String("profile", profile), slog.String("error", err.Error()))
		writeAPIError(w, http.StatusInternalServerError, ErrCodeInternalError, "failed to read send status")
		return
	}
	records, err := sendqueue.List(sendqueue.Dir(profileDir), inst.ID)
	if err != nil {
		chatSendLog.Warn("chat_send_status_failed", slog.String("session", inst.ID), slog.String("error", err.Error()))
		writeAPIError(w, http.StatusInternalServerError, ErrCodeInternalError, "failed to read send status")
		return
	}
	if len(records) > chatSendStatusLimit {
		records = records[len(records)-chatSendStatusLimit:]
	}
	keyPrefix := chatSendKey(inst.ID, "")
	sends := make([]chatSendStatus, 0, len(records))
	for _, rec := range records {
		clientID := ""
		if strings.HasPrefix(rec.Key, keyPrefix) {
			clientID = strings.TrimPrefix(rec.Key, keyPrefix)
		}
		sends = append(sends, chatSendStatus{
			SendID: rec.SendID, ClientID: clientID, Sender: rec.Sender, State: rec.State, Final: rec.Final(),
			Settled: rec.Settled, Reason: rec.Reason, Message: rec.Message, LandedRowID: rec.LandedRowID,
			CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt,
		})
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, struct {
		Sends []chatSendStatus `json:"sends"`
	}{sends})
}
