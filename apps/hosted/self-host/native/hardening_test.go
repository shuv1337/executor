package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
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
	cleared bool
}

func (w *deadlineRecorder) SetReadDeadline(deadline time.Time) error {
	w.cleared = deadline.IsZero()
	return nil
}

func TestGitPackReadDeadline(t *testing.T) {
	handler := publicHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	for path, exempt := range map[string]bool{
		"/app.git/git-receive-pack": true,
		"/app.git/git-upload-pack":  true,
		"/mcp":                      false,
		"/api/auth/oauth2/register": false,
	} {
		response := &deadlineRecorder{ResponseRecorder: httptest.NewRecorder()}
		handler.ServeHTTP(response, httptest.NewRequest("POST", path, strings.NewReader("body")))
		if response.cleared != exempt {
			t.Errorf("%s: cleared request deadline = %t, want %t", path, response.cleared, exempt)
		}
	}
}

func TestPublicListenerBounds(t *testing.T) {
	server := newPublicServer(publicHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusAccepted)
	})))
	if server.ReadHeaderTimeout <= 0 || server.ReadTimeout < 10*time.Minute ||
		server.IdleTimeout <= 0 || server.MaxHeaderBytes <= 0 || server.WriteTimeout != 0 {
		t.Fatal("public listener must bound reads and idle connections but allow streaming replies")
	}
	for _, test := range []struct {
		path string
		size int64
		want int
	}{
		{"/api/auth/self-host/setup", 3 << 30, 413},
		{"/api/organizations/test/apps/deploy", 1500 << 20, 202},
		{"/test.git/git-receive-pack", 3 << 30, 202},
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
