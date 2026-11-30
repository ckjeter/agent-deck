package session

import (
	"errors"
	"testing"

	"github.com/asheshgoplani/agent-deck/internal/recall/query"
)

// TestLiveRowsSource_Devin: a local Devin instance reads its conversation
// from Devin's store under the session id it recorded, and only that id.
func TestLiveRowsSource_Devin(t *testing.T) {
	dbPath := withDevinFixtureDB(t)
	tests := []struct {
		name    string
		inst    *Instance
		wantErr bool
	}{
		{name: "recorded id", inst: &Instance{ID: "deck-1", Title: "d", Tool: "devin", ProjectPath: "/tmp/p", DevinSessionID: "sess-1"}},
		// No discovery fallback: the newest same-directory session could be
		// another instance's conversation.
		{name: "no id recorded", inst: &Instance{ID: "deck-1", Title: "d", Tool: "devin", ProjectPath: "/tmp/p"}, wantErr: true},
		{name: "remote", inst: &Instance{ID: "deck-1", Title: "d", Tool: "devin", ProjectPath: "/tmp/p", DevinSessionID: "sess-1", SSHHost: "box"}, wantErr: true},
		{name: "sandboxed", inst: &Instance{ID: "deck-1", Title: "d", Tool: "devin", ProjectPath: "/tmp/p", DevinSessionID: "sess-1", Sandbox: &SandboxConfig{Enabled: true}}, wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			src, sess, err := LiveRowsSource(tt.inst, nil)
			if tt.wantErr {
				if !errors.Is(err, ErrNoNativeTranscript) {
					t.Fatalf("err = %v, want ErrNoNativeTranscript", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if src.Harness != query.DevinHarness || src.Path != dbPath || src.NativeID != "sess-1" {
				t.Errorf("source = %+v", src)
			}
			if sess.ID != "deck-1" || sess.Harness != query.DevinHarness || sess.NativeID != "sess-1" || sess.Path != dbPath || sess.Cwd != "/tmp/p" {
				t.Errorf("session = %+v", sess)
			}
		})
	}
}

func TestDevinChatTranscript_Version(t *testing.T) {
	dbPath := withDevinFixtureDB(t)
	inst := &Instance{ID: "deck-1", Tool: "devin", ProjectPath: "/tmp/p", DevinSessionID: "sess-1"}
	// The sessions table without main_chain_id cannot be read for a
	// version: the chat history falls back to the latest response.
	path, sid, version, err := DevinChatTranscript(inst)
	if err != nil || path != dbPath || sid != "sess-1" || version != "" {
		t.Fatalf("DevinChatTranscript = %q %q %q %v", path, sid, version, err)
	}
	if _, _, _, err := DevinChatTranscript(&Instance{Tool: "claude", DevinSessionID: "sess-1"}); err == nil {
		t.Fatal("a non-Devin instance resolved a Devin transcript")
	}
}
