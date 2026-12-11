package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestEncodedGitUploadPackRefused(t *testing.T) {
	request := httptest.NewRequest("POST", "/git/http-backend", strings.NewReader("body"))
	request.Header.Set("executor-git-environment", `{"PATH_INFO":"/app.git/git-upload-pack","HTTP_CONTENT_ENCODING":"gzip"}`)
	response := httptest.NewRecorder()
	(&bridge{gitPushBytes: 4096}).ServeHTTP(response, request)
	if response.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("encoded Git upload status: %d", response.Code)
	}
}

func TestGitPushLimitOnExistingRepository(t *testing.T) {
	root := t.TempDir()
	git := func(input string, args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + root, "GIT_CONFIG_NOSYSTEM=1"}
		cmd.Stdin = strings.NewReader(input)
		out, err := cmd.Output()
		if err != nil {
			t.Fatalf("git %s: %v", args[0], err)
		}
		return string(out)
	}
	git("", "init", "--bare", "app.git")
	git("", "init", "client")
	git("", "--git-dir=app.git", "config", "receive.maxInputSize", "0")
	server := httptest.NewServer(&bridge{temporary: root, repositories: root, gitPushBytes: 4096})
	defer server.Close()
	env, err := json.Marshal(map[string]string{
		"GIT_PROJECT_ROOT": root, "GIT_HTTP_EXPORT_ALL": "1", "REMOTE_USER": "executor",
		"PATH_INFO": "/app.git/git-receive-pack", "REQUEST_METHOD": "POST",
		"CONTENT_TYPE": "application/x-git-receive-pack-request", "SERVER_PROTOCOL": "HTTP/1.1",
	})
	if err != nil {
		t.Fatal(err)
	}
	push := func(old, content string) (string, string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, "client", "index.ts"), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		git("", "-C", "client", "add", "index.ts")
		git("", "-C", "client", "-c", "user.name=Lab", "-c", "user.email=lab@example.test", "commit", "-m", "Update")
		head := strings.TrimSpace(git("", "-C", "client", "rev-parse", "HEAD"))
		pack := git(head+"\n", "-C", "client", "pack-objects", "--compression=0", "--stdout", "--revs")
		command := old + " " + head + " refs/heads/main\x00report-status side-band-64k\n"
		request, err := http.NewRequest("POST", server.URL+"/git/http-backend",
			strings.NewReader(fmt.Sprintf("%04x%s0000", len(command)+4, command)+pack))
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("executor-git-environment", string(env))
		response, err := server.Client().Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		reply, err := io.ReadAll(response.Body)
		if err != nil || response.StatusCode != 200 {
			t.Fatalf("push: %d %v", response.StatusCode, err)
		}
		return head, string(reply)
	}
	accepted, result := push(strings.Repeat("0", 40), "export default 1;")
	if !strings.Contains(result, "ok refs/heads/main") {
		t.Fatal(result)
	}
	refused, result := push(accepted, strings.Repeat("x", 8192))
	if !strings.Contains(result, "pack exceeds maximum allowed size") {
		t.Fatal(result)
	}
	if strings.TrimSpace(git("", "--git-dir=app.git", "rev-parse", "refs/heads/main")) != accepted {
		t.Fatal("oversized push changed main")
	}
	if !strings.Contains(git(refused+"\n", "--git-dir=app.git", "cat-file", "--batch-check"), " missing") {
		t.Fatal("refused commit was retained")
	}
}
