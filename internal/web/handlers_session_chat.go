package web

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/asheshgoplani/agent-deck/internal/logging"
	"github.com/asheshgoplani/agent-deck/internal/sendqueue"
	"github.com/asheshgoplani/agent-deck/internal/session"
)

const chatSendMaxText = 64 * 1024
const chatSendHistoryLimit = 20

var validChatClientID = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)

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
	r.Body = http.MaxBytesReader(w, r.Body, 512*1024)
	dec := json.NewDecoder(r.Body)
	if dec.Decode(&req) != nil || dec.Decode(new(json.RawMessage)) != io.EOF {
		writeAPIError(w, http.StatusBadRequest, ErrCodeBadRequest, "invalid request body")
		return
	}
	if strings.TrimSpace(req.Text) == "" || len(req.Text) > chatSendMaxText {
		writeAPIError(w, http.StatusBadRequest, ErrCodeBadRequest, "text must be non-empty and at most 64 KiB")
		return
	}
	if !validChatClientID.MatchString(req.ClientID) {
		writeAPIError(w, http.StatusBadRequest, ErrCodeBadRequest, "client_id must be 8 to 64 letters, digits, underscores or hyphens")
		return
	}

	inst, profile, dir, ok := s.loadChatSendTarget(w, id)
	if !ok {
		return
	}
	now := time.Now()
	queued := sendqueue.Send{
		SessionID: inst.ID, SessionTitle: inst.Title, Tool: inst.Tool, Running: inst.Exists(),
		Message: req.Text, Sender: "web", Deadline: now.Add(sendqueue.DefaultRetryBudget),
		Key: chatSendKeyPrefix(inst.ID) + req.ClientID, RequireInputPrompt: true, IgnoreBudget: true,
	}
	if session.IsClaudeCompatible(inst.Tool) {
		queued.ClaudeSessionID = inst.ClaudeSessionID
	}
	record, _, err := sendqueue.EnqueueOnce(profile, dir, queued, now)
	if err != nil {
		writeAPIError(w, http.StatusInternalServerError, ErrCodeInternalError, "failed to queue message")
		return
	}

	reply := map[string]string{"send_id": record.SendID, "state": record.State}
	if !record.Final() {
		start := s.startChatWorker
		if start == nil {
			start = sendqueue.SpawnWorker
		}
		if err := start(profile, inst.ID); err != nil {
			logging.ForComponent(logging.CompWeb).Warn("chat_send_worker_start_failed",
				slog.String("send_id", record.SendID), slog.String("error", err.Error()))
			reply["warning"] = "queued, but delivery worker could not start"
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusAccepted, reply)
}

func (s *Server) handleSessionSendStatus(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodGet {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeMethodNotAllowed, "method not allowed")
		return
	}
	inst, _, dir, ok := s.loadChatSendTarget(w, id)
	if !ok {
		return
	}
	records, err := sendqueue.List(dir, inst.ID)
	if err != nil {
		writeAPIError(w, http.StatusInternalServerError, ErrCodeInternalError, "failed to read send status")
		return
	}
	if len(records) > chatSendHistoryLimit {
		records = records[len(records)-chatSendHistoryLimit:]
	}
	type status struct {
		SendID      string `json:"send_id"`
		ClientID    string `json:"client_id,omitempty"`
		State       string `json:"state"`
		Final       bool   `json:"final"`
		Message     string `json:"message"`
		Reason      string `json:"reason,omitempty"`
		CreatedAt   string `json:"created_at"`
		UpdatedAt   string `json:"updated_at"`
		SentAt      string `json:"sent_at,omitempty"`
		LandedAt    string `json:"landed_at,omitempty"`
		LandedRowID string `json:"landed_row_id,omitempty"`
	}
	sends := make([]status, 0, len(records))
	for _, record := range records {
		clientID, keyed := strings.CutPrefix(record.Key, chatSendKeyPrefix(inst.ID))
		if !keyed || !validChatClientID.MatchString(clientID) {
			clientID = ""
		}
		sends = append(sends, status{
			SendID: record.SendID, ClientID: clientID, State: record.State, Final: record.Final(),
			Message: record.Message, Reason: record.Reason, CreatedAt: record.CreatedAt, UpdatedAt: record.UpdatedAt,
			SentAt: record.SentAt, LandedAt: record.LandedAt, LandedRowID: record.LandedRowID,
		})
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string][]status{"sends": sends})
}

func chatSendKeyPrefix(id string) string {
	return "web-send:" + id + ":"
}

func (s *Server) loadChatSendTarget(w http.ResponseWriter, id string) (*session.Instance, string, string, bool) {
	inst, profile, err := s.loadChatSession(id)
	if errors.Is(err, ErrSessionNotFound) {
		writeAPIError(w, http.StatusNotFound, ErrCodeNotFound, "session not found")
		return nil, "", "", false
	}
	if err != nil {
		writeAPIError(w, http.StatusInternalServerError, ErrCodeInternalError, "failed to load session")
		return nil, "", "", false
	}
	if inst.IsSSH() {
		writeAPIError(w, http.StatusNotImplemented, ErrCodeNotImplemented, "sending to remote sessions is unavailable")
		return nil, "", "", false
	}
	profileDir, err := session.GetProfileDir(profile)
	if err != nil {
		writeAPIError(w, http.StatusInternalServerError, ErrCodeInternalError, "failed to resolve send queue")
		return nil, "", "", false
	}
	return inst, profile, sendqueue.Dir(profileDir), true
}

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
			return inst, session.GetEffectiveProfile(profile), nil
		}
	}
	return nil, "", ErrSessionNotFound
}
