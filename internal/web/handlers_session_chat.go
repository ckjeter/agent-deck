package web

import (
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/asheshgoplani/agent-deck/internal/sendqueue"
	"github.com/asheshgoplani/agent-deck/internal/session"
)

const (
	maxChatMessageBytes = 64 << 10
	chatSendStatusLimit = 20
	chatSendKeyPrefix   = "web-send:"
)

var validChatClientID = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)

func (s *Server) loadChatSession(id string) (*session.Instance, string, error) {
	service, ok := s.menuData.(*SessionDataService)
	if !ok {
		service = NewSessionDataService(s.cfg.Profile)
	}
	storage, profile, err := service.resolveAndOpenStorage()
	if err != nil {
		return nil, "", err
	}
	defer func() { _ = storage.Close() }()
	instances, _, err := storage.LoadWithGroups()
	if err != nil {
		return nil, "", err
	}
	for _, inst := range instances {
		if inst.ID == id {
			return inst, profile, nil
		}
	}
	return nil, "", ErrSessionNotFound
}

func (s *Server) handleSessionSend(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPost {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeMethodNotAllowed, "method not allowed")
		return
	}
	if !s.checkMutationsAllowed(w) {
		return
	}
	if s.cfg.ReadOnly {
		writeAPIError(w, http.StatusForbidden, ErrCodeForbidden, "web server is read-only")
		return
	}
	if !s.checkMutationRateLimit(w) {
		return
	}
	var req struct {
		Text     string `json:"text"`
		ClientID string `json:"client_id"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxChatMessageBytes+4096)
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeAPIError(w, http.StatusBadRequest, ErrCodeBadRequest, "invalid request body")
		return
	}
	if strings.TrimSpace(req.Text) == "" {
		writeAPIError(w, http.StatusBadRequest, ErrCodeBadRequest, "text is required")
		return
	}
	if len(req.Text) > maxChatMessageBytes {
		writeAPIError(w, http.StatusBadRequest, ErrCodeBadRequest, "text exceeds the 64 KiB limit")
		return
	}
	if req.ClientID == "" {
		writeAPIError(w, http.StatusBadRequest, ErrCodeBadRequest, "client_id is required")
		return
	}
	if !validChatClientID.MatchString(req.ClientID) {
		writeAPIError(w, http.StatusBadRequest, ErrCodeBadRequest, "invalid client_id")
		return
	}
	inst, profile, err := s.loadChatSession(id)
	if err != nil {
		writeChatSessionError(w, err)
		return
	}
	if !inst.Exists() {
		writeAPIError(w, http.StatusConflict, ErrCodeBadRequest, "session is not running")
		return
	}
	profileDir, err := session.GetProfileDir(profile)
	if err != nil {
		writeChatSessionError(w, err)
		return
	}
	now := time.Now()
	queued := sendqueue.Send{
		SessionID: inst.ID, SessionTitle: inst.Title, Tool: inst.Tool,
		ClaudeSessionID: inst.ClaudeSessionID, Running: true,
		Message: req.Text, Sender: "web", Deadline: now.Add(sendqueue.DefaultRetryBudget),
		RequireInputPrompt: true, IgnoreBudget: true,
		Key: chatSendKeyPrefix + inst.ID + ":" + req.ClientID,
	}
	record, _, err := sendqueue.EnqueueOnce(profile, sendqueue.Dir(profileDir), queued, now)
	if err != nil {
		writeAPIError(w, http.StatusInternalServerError, ErrCodeInternalError, "failed to queue message")
		return
	}
	start := s.startChatWorker
	if start == nil {
		start = sendqueue.SpawnWorker
	}
	result := map[string]string{"send_id": record.SendID, "state": record.State}
	if err := start(profile, inst.ID); err != nil {
		result["warning"] = "queued, but delivery worker could not start"
	}
	writeJSON(w, http.StatusAccepted, result)
}

func writeChatSessionError(w http.ResponseWriter, err error) {
	if errors.Is(err, ErrSessionNotFound) {
		writeAPIError(w, http.StatusNotFound, ErrCodeNotFound, "session not found")
		return
	}
	writeAPIError(w, http.StatusInternalServerError, ErrCodeInternalError, "failed to load session")
}

type chatSendStatus struct {
	SendID      string `json:"send_id"`
	ClientID    string `json:"client_id,omitempty"`
	State       string `json:"state"`
	Final       bool   `json:"final"`
	Error       string `json:"error,omitempty"`
	Message     string `json:"message"`
	CreatedAt   string `json:"created_at"`
	UpdatedAt   string `json:"updated_at"`
	Deadline    string `json:"deadline,omitempty"`
	SentAt      string `json:"sent_at,omitempty"`
	LandedAt    string `json:"landed_at,omitempty"`
	LandedRowID string `json:"landed_row_id,omitempty"`
	Settled     bool   `json:"settled,omitempty"`
}

func (s *Server) handleSessionSendStatus(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodGet {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeMethodNotAllowed, "method not allowed")
		return
	}
	_, profile, err := s.loadChatSession(id)
	if err != nil {
		writeChatSessionError(w, err)
		return
	}
	profileDir, err := session.GetProfileDir(profile)
	if err != nil {
		writeChatSessionError(w, err)
		return
	}
	records, err := sendqueue.List(sendqueue.Dir(profileDir), id)
	if err != nil {
		writeAPIError(w, http.StatusInternalServerError, ErrCodeInternalError, "failed to read send status")
		return
	}
	chosen := make([]bool, len(records))
	remaining := chatSendStatusLimit
	for unfinishedOnly := 0; unfinishedOnly < 2; unfinishedOnly++ {
		for i := len(records) - 1; i >= 0 && remaining > 0; i-- {
			if chosen[i] || (unfinishedOnly == 0 && records[i].Final()) {
				continue
			}
			chosen[i] = true
			remaining--
		}
	}
	sends := make([]chatSendStatus, 0, chatSendStatusLimit)
	clientPrefix := chatSendKeyPrefix + id + ":"
	for i, record := range records {
		if !chosen[i] {
			continue
		}
		clientID := ""
		if strings.HasPrefix(record.Key, clientPrefix) {
			clientID = strings.TrimPrefix(record.Key, clientPrefix)
		}
		sends = append(sends, chatSendStatus{
			SendID: record.SendID, ClientID: clientID,
			State: record.State, Final: record.Final(), Error: record.Reason, Message: record.Message,
			CreatedAt: record.CreatedAt, UpdatedAt: record.UpdatedAt, Deadline: record.Deadline,
			SentAt: record.SentAt, LandedAt: record.LandedAt, LandedRowID: record.LandedRowID, Settled: record.Settled,
		})
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, struct {
		Sends []chatSendStatus `json:"sends"`
	}{sends})
}
