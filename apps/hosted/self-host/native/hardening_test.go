package main

import (
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func TestOperatorSetupFile(t *testing.T) {
	t.Setenv("EXECUTOR_SETUP_TOKEN", "")
	dir := t.TempDir()
	load := func() string {
		config, err := configuration(dir, false)
		if err != nil {
			t.Fatal(err)
		}
		return config["EXECUTOR_SETUP_TOKEN"]
	}
	token := load()
	path := filepath.Join(dir, "setup-token")
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("setup token is not private")
	}
	data, err := os.ReadFile(path)
	if err != nil || len(token) != 64 || token != string(data) || token != load() {
		t.Fatal("operator cannot use the same token after a restart")
	}
	// A volume from a previous release has its original keys but no setup file.
	if err := os.Mkdir(filepath.Join(dir, "product"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if replacement := load(); replacement == token || replacement == "" {
		t.Fatal("expected a fresh setup token on upgrade")
	}
}

func TestInvalidOperatorSetupToken(t *testing.T) {
	dir := t.TempDir()
	for _, invalid := range []string{"short", strings.Repeat("z", 64)} {
		t.Setenv("EXECUTOR_SETUP_TOKEN", invalid)
		_, err := configuration(dir, false)
		if err == nil || !strings.Contains(err.Error(), "EXECUTOR_SETUP_TOKEN") || strings.Contains(err.Error(), invalid) {
			t.Fatal("expected a startup error naming the invalid setting without its value")
		}
		if exists(filepath.Join(dir, "setup-token")) {
			t.Fatal("unexpected generated fallback")
		}
	}
}

func TestWorkerCredentials(t *testing.T) {
	for _, platform := range []bool{true, false} {
		product := &exec.Cmd{}
		apps := workerCredentials(product, platform)
		bindings := map[string]string{}
		for _, pair := range product.Env {
			name, secret, _ := strings.Cut(pair, "=")
			if len(secret) != 64 {
				t.Fatal("worker bearer missing")
			}
			bindings[name] = secret
		}
		if platform && bindings["EXECUTOR_APPS_AUTH"] == bindings["EXECUTOR_APPS_HOST_AUTH"] {
			t.Fatal("two bindings share a bearer")
		}
		if apps != "EXECUTOR_APPS_AUTH="+bindings["EXECUTOR_APPS_AUTH"] ||
			(bindings["EXECUTOR_APPS_HOST_AUTH"] != "") != platform {
			t.Fatal("product and separate worker have inconsistent bindings")
		}
	}
}

type deadlineRecorder struct {
	*httptest.ResponseRecorder
	conn     net.Conn
	deadline time.Time
}

func (w *deadlineRecorder) SetReadDeadline(deadline time.Time) error {
	w.deadline = deadline
	return w.conn.SetReadDeadline(deadline)
}

func TestGitPackReadDeadline(t *testing.T) {
	for _, service := range []string{"git-receive-pack", "git-upload-pack"} {
		t.Run(service, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				reader, sender := net.Pipe()
				defer reader.Close()
				defer sender.Close()
				response := &deadlineRecorder{ResponseRecorder: httptest.NewRecorder(), conn: reader}
				req := httptest.NewRequest("POST", "/git/team/app.git/"+service, reader)
				// Virtual time: one byte per minute for longer than the normal read timeout.
				go func() {
					tick := time.NewTicker(time.Minute)
					defer tick.Stop()
					for range 32 {
						<-tick.C
						if _, err := sender.Write([]byte{1}); err != nil {
							return
						}
					}
				}()
				publicHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					for range 32 {
						before := response.deadline
						if before.IsZero() || before != time.Now().Add(2*time.Minute) {
							t.Fatalf("expected a two-minute idle deadline, got %v", before)
						}
						if _, err := io.ReadFull(r.Body, make([]byte, 1)); err != nil {
							t.Fatal(err)
						}
						if !response.deadline.After(before) {
							t.Fatal("read progress did not advance the deadline")
						}
					}
				})).ServeHTTP(response, req)
			})
		})
	}
}

func TestStalledGitPackTimesOut(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		reader, sender := net.Pipe()
		defer reader.Close()
		defer sender.Close()
		response := &deadlineRecorder{ResponseRecorder: httptest.NewRecorder(), conn: reader}
		start := time.Now()
		response.SetReadDeadline(start.Add(30 * time.Minute))
		req := httptest.NewRequest("POST", "/git/org/project/git-receive-pack", reader)
		publicHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if response.deadline.IsZero() {
				t.Fatal("Git upload has no read deadline")
			}
			_, err := r.Body.Read(make([]byte, 1))
			if !errors.Is(err, os.ErrDeadlineExceeded) || time.Since(start) != 2*time.Minute {
				t.Fatalf("stalled Git read ended after %s with %v", time.Since(start), err)
			}
		})).ServeHTTP(response, req)
	})
}

func TestNormalRequestKeepsDeadline(t *testing.T) {
	for _, test := range []struct{ method, path string }{
		{"GET", "/git/org/project/git-receive-pack"},
		{"PUT", "/git/org/project/git-upload-pack"},
		{"POST", "/api/auth/oauth2/register"},
		{"POST", "/mcp"},
		{"POST", "/other/org/project/git-upload-pack"},
		{"POST", "/git/project/git-receive-pack"},
		{"POST", "/git/org/project/extra/git-receive-pack"},
		{"POST", "/git/org/../git-receive-pack"},
	} {
		reader, sender := net.Pipe()
		response := &deadlineRecorder{ResponseRecorder: httptest.NewRecorder(), conn: reader}
		deadline := time.Now().Add(30 * time.Minute)
		response.SetReadDeadline(deadline)
		req := httptest.NewRequest(test.method, test.path, strings.NewReader("data"))
		publicHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			io.Copy(io.Discard, r.Body)
		})).ServeHTTP(response, req)
		reader.Close()
		sender.Close()
		if response.deadline != deadline {
			t.Errorf("%s %s changed the normal read deadline", test.method, test.path)
		}
	}
}

func TestPublicListenerBounds(t *testing.T) {
	server := newPublicServer(publicHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusAccepted)
	})))
	if server.ReadHeaderTimeout <= 0 || server.ReadTimeout < 10*time.Minute ||
		server.IdleTimeout <= 120*time.Second || server.MaxHeaderBytes <= 0 || server.WriteTimeout != 0 {
		t.Fatal("public listener must bound reads and idle connections but allow streaming replies")
	}
	for _, test := range []struct {
		path string
		size int64
		want int
	}{
		{"/api/auth/self-host/setup", 3 << 30, 413},
		{"/api/organizations/test/apps/deploy", 1500 << 20, 202},
		{"/git/org/test.git/git-receive-pack", 3 << 30, 202},
		{"/test.git/git-receive-pack", 3 << 30, 413},
		{"/mcp", 1024, 202},
	} {
		req := httptest.NewRequest("POST", test.path, nil)
		req.ContentLength = test.size
		reply := httptest.NewRecorder()
		server.Handler.ServeHTTP(reply, req)
		if reply.Code != test.want {
			t.Errorf("%s: got %d, want %d", test.path, reply.Code, test.want)
		}
	}
}
