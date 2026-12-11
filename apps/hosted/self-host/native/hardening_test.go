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

func TestWorkerCredentials(t *testing.T) {
	seen := make(map[string]bool)
	for _, platform := range []bool{true, true, false} {
		product := &exec.Cmd{}
		apps := workerCredentials(product, platform)
		bindings := map[string]string{}
		for _, pair := range product.Env {
			name, secret, _ := strings.Cut(pair, "=")
			if len(secret) != 64 || seen[secret] {
				t.Fatal("worker bearer missing or shared between bindings or boots")
			}
			bindings[name] = secret
			seen[secret] = true
		}
		if apps != "EXECUTOR_APPS_AUTH="+bindings["EXECUTOR_APPS_AUTH"] ||
			(bindings["EXECUTOR_APPS_HOST_AUTH"] != "") != platform {
			t.Fatal("product and separate worker have inconsistent bindings")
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
