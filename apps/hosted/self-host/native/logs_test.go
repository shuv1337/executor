package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"testing/synctest"
	"time"
)

// lockedBuffer stands in for the container's stderr.
type lockedBuffer struct {
	mu     sync.Mutex
	buffer bytes.Buffer
}

func (b *lockedBuffer) Write(data []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.Write(data)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.String()
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(content)
}

func logEntries(t *testing.T, directory string) []string {
	t.Helper()
	entries, err := os.ReadDir(directory)
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	return names
}

func TestPersistentLogIsOffWithoutLogDirectory(t *testing.T) {
	root := t.TempDir()
	t.Setenv(logDirectorySetting, "")
	t.Setenv("EXECUTOR_DATA_DIR", filepath.Join(root, "data"))
	t.Setenv("EXECUTOR_MOTEL_DATA_DIR", filepath.Join(root, "motel"))
	stderr := os.Stderr
	logs, err := startPersistentLog()
	if err != nil || logs != nil {
		t.Fatalf("startPersistentLog() = %v, %v; want nil, nil", logs, err)
	}
	if os.Stderr != stderr {
		t.Fatal("stderr was replaced although EXECUTOR_LOG_DIR is unset")
	}
	if names := logEntries(t, root); len(names) != 0 {
		t.Fatalf("files were created without EXECUTOR_LOG_DIR: %v", names)
	}
}

func TestPrepareLogDirectory(t *testing.T) {
	root := t.TempDir()
	product := filepath.Join(root, "data")
	telemetry := filepath.Join(root, "motel")
	for _, directory := range []string{product, telemetry} {
		if err := os.MkdirAll(directory, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "file"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "elsewhere"), filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(telemetry, filepath.Join(root, "telemetry-link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(product, filepath.Join(root, "product-link")); err != nil {
		t.Fatal(err)
	}

	for _, accepted := range []string{filepath.Join(product, "logs"), filepath.Join(root, "logs"), filepath.Join(root, "volume", "logs")} {
		directory, err := prepareLogDirectory(accepted, product, telemetry)
		if err != nil || directory != accepted {
			t.Fatalf("prepareLogDirectory(%q) = %q, %v", accepted, directory, err)
		}
		info, err := os.Lstat(accepted)
		if err != nil || !info.IsDir() || info.Mode().Perm() != 0700 {
			t.Fatalf("%s was not created as a 0700 directory: %v, %v", accepted, info, err)
		}
	}

	for _, rejected := range []struct{ path, why string }{
		{"logs", "clean absolute path"},
		{filepath.Join(root, "logs") + "/", "clean absolute path"},
		{root + "/data/../logs", "clean absolute path"},
		{product, "separate from the product data directory"},
		{telemetry, "telemetry collector"},
		{filepath.Join(telemetry, "logs"), "telemetry collector"},
		{root, "must not contain the product data directory"},
		{filepath.Join(product, "product", "logs"), "product's product directory"},
		{filepath.Join(product, "hosted.pglite.lock"), "product's hosted.pglite.lock directory"},
		{filepath.Join(product, "workerd"), "product's workerd directory"},
		{filepath.Join(product, "repositories", "logs"), "product's repositories directory"},
		{filepath.Join(product, "app-data", "logs"), "product's app-data directory"},
		{filepath.Join(product, "workflow-engine", "logs"), "product's workflow-engine directory"},
		{filepath.Join(product, "motel", "logs"), "product's motel directory"},
		{filepath.Join(root, "link"), "symbolic link"},
		{filepath.Join(root, "file"), "must be a directory"},
		{filepath.Join(root, "telemetry-link", "logs"), "telemetry collector"},
		{filepath.Join(root, "product-link", "workerd", "logs"), "product's workerd directory"},
	} {
		_, err := prepareLogDirectory(rejected.path, product, telemetry)
		if err == nil || !strings.Contains(err.Error(), rejected.why) {
			t.Fatalf("prepareLogDirectory(%q) = %v; want an error saying %q", rejected.path, err, rejected.why)
		}
	}
	if _, err := os.Lstat(filepath.Join(root, "elsewhere")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a symbolic link's target was created: %v", err)
	}
}

func TestPrepareLogDirectoryRefusesTheProductDirectoryThroughALink(t *testing.T) {
	root := t.TempDir()
	product := filepath.Join(root, "data")
	if err := os.MkdirAll(product, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(root, filepath.Join(root, "parent")); err != nil {
		t.Fatal(err)
	}
	_, err := prepareLogDirectory(filepath.Join(root, "parent", "data"), product, filepath.Join(root, "motel"))
	if err == nil || !strings.Contains(err.Error(), "separate from the product data directory") {
		t.Fatalf("a link to the product data directory was accepted: %v", err)
	}
}

func TestRotatingFileAppendsAcrossRestarts(t *testing.T) {
	directory := t.TempDir()
	path := filepath.Join(directory, logFileName)
	// A file an earlier release or an operator left readable by others is tightened.
	if err := os.WriteFile(path, []byte("before\n"), 0644); err != nil {
		t.Fatal(err)
	}
	for _, line := range []string{"first run\n", "second run\n"} {
		file, err := openRotatingFile(directory, logFileName, 1<<20, 3)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(file, line); err != nil {
			t.Fatal(err)
		}
		if err := file.Close(); err != nil {
			t.Fatal(err)
		}
	}
	if content := readFile(t, path); content != "before\nfirst run\nsecond run\n" {
		t.Fatalf("server.log = %q", content)
	}
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("server.log mode = %v, %v; want 0600", info, err)
	}

	// The size carries over, so a reopened file rotates where the old one would have.
	file, err := openRotatingFile(directory, logFileName, int64(len("before\nfirst run\nsecond run\n"))+2, 3)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(file, "third\n"); err != nil {
		t.Fatal(err)
	}
	file.Close()
	if content := readFile(t, path+".1"); content != "before\nfirst run\nsecond run\n" {
		t.Fatalf("server.log.1 = %q", content)
	}
	if content := readFile(t, path); content != "third\n" {
		t.Fatalf("server.log = %q", content)
	}
}

func TestRotatingFileKeepsABoundedNumberOfFiles(t *testing.T) {
	directory := t.TempDir()
	const maxBytes, files = 100, 3
	file, err := openRotatingFile(directory, logFileName, maxBytes, files)
	if err != nil {
		t.Fatal(err)
	}
	var all strings.Builder
	for index := range 100 {
		line := fmt.Sprintf("line %03d\n", index) // nine bytes, so eleven lines fit a file
		all.WriteString(line)
		if _, err := io.WriteString(file, line); err != nil {
			t.Fatal(err)
		}
	}
	// One write larger than a whole file is split across files rather than exceeding the bound.
	big := strings.Repeat("x", 250) + "\n"
	all.WriteString(big)
	if _, err := io.WriteString(file, big); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}

	names := logEntries(t, directory)
	if strings.Join(names, ",") != "server.log,server.log.1,server.log.2" {
		t.Fatalf("log files = %v; want server.log, server.log.1 and server.log.2", names)
	}
	kept := ""
	for index := files - 1; index >= 0; index-- {
		name := filepath.Join(directory, logFileName)
		if index > 0 {
			name += fmt.Sprintf(".%d", index)
		}
		content := readFile(t, name)
		if len(content) > maxBytes {
			t.Fatalf("%s holds %d bytes; the bound is %d", name, len(content), maxBytes)
		}
		info, err := os.Stat(name)
		if err != nil || info.Mode().Perm() != 0600 {
			t.Fatalf("%s mode = %v, %v; want 0600", name, info, err)
		}
		kept += content
	}
	// Oldest first, the files hold the newest output in order with nothing in between missing.
	if !strings.HasSuffix(all.String(), kept) || len(kept) < 2*maxBytes {
		t.Fatalf("the kept files are not the newest output:\n%q", kept)
	}
}

func TestRotatingFileRefusesALinkedLogFile(t *testing.T) {
	directory := t.TempDir()
	target := filepath.Join(directory, "target")
	if err := os.Symlink(target, filepath.Join(directory, logFileName)); err != nil {
		t.Fatal(err)
	}
	if _, err := openRotatingFile(directory, logFileName, 100, 2); err == nil {
		t.Fatal("a symbolic link was opened as the log file")
	}
	if _, err := os.Lstat(target); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the link's target was written: %v", err)
	}
}

func TestRotatingFileRefusesAFIFOWithoutWaitingForAReader(t *testing.T) {
	directory := t.TempDir()
	if err := syscall.Mkfifo(filepath.Join(directory, logFileName), 0644); err != nil {
		t.Fatal(err)
	}
	result := make(chan error, 1)
	go func() {
		file, err := openRotatingFile(directory, logFileName, 100, 2)
		if file != nil {
			file.Close()
		}
		result <- err
	}()
	select {
	case err := <-result:
		if err == nil {
			t.Fatal("a FIFO was opened as the log file")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("opening a FIFO waited for a reader")
	}
}

func TestRotatingFileConcurrentWrites(t *testing.T) {
	directory := t.TempDir()
	file, err := openRotatingFile(directory, logFileName, 4<<10, 1000)
	if err != nil {
		t.Fatal(err)
	}
	const writers, lines = 16, 200
	var group sync.WaitGroup
	for writer := range writers {
		group.Go(func() {
			for line := range lines {
				fmt.Fprintf(file, "writer %02d line %03d\n", writer, line)
			}
		})
	}
	group.Wait()
	file.Close()
	seen := map[string]int{}
	for _, name := range logEntries(t, directory) {
		for _, line := range strings.Split(strings.TrimSuffix(readFile(t, filepath.Join(directory, name)), "\n"), "\n") {
			seen[line]++
		}
	}
	for writer := range writers {
		for line := range lines {
			if text := fmt.Sprintf("writer %02d line %03d", writer, line); seen[text] != 1 {
				t.Fatalf("%q appears %d times", text, seen[text])
			}
		}
	}
	if len(seen) != writers*lines {
		t.Fatalf("found %d distinct lines; want %d", len(seen), writers*lines)
	}
}

func TestPersistentLogCopiesHostAndChildOutputToStderrAndTheFile(t *testing.T) {
	directory := t.TempDir()
	file, err := openRotatingFile(directory, logFileName, 1<<20, 3)
	if err != nil {
		t.Fatal(err)
	}
	stderr := &lockedBuffer{}
	// More queue than writes, so nothing can be dropped however the goroutines are scheduled.
	logs, err := newPersistentLog(stderr, file, 4096)
	if err != nil {
		t.Fatal(err)
	}
	const writers, lines = 8, 100
	var group sync.WaitGroup
	for writer := range writers {
		group.Go(func() {
			for line := range lines {
				fmt.Fprintf(logs.writer, "host %d line %03d\n", writer, line)
			}
		})
	}
	// A child gets the pipe as its stderr, as workerd and the collector do.
	child := exec.Command("sh", "-c", "echo 'child stdout'; echo 'child stderr' >&2")
	child.Stdout = logs.writer
	child.Stderr = logs.writer
	if err := child.Run(); err != nil {
		t.Fatal(err)
	}
	group.Wait()
	fmt.Fprintln(logs.writer, "Executor stopped")
	logs.Close(time.Minute)

	persisted := readFile(t, filepath.Join(directory, logFileName))
	if persisted != stderr.String() {
		t.Fatalf("the file and stderr differ:\nfile:   %q\nstderr: %q", persisted, stderr.String())
	}
	for _, line := range []string{"child stdout\n", "child stderr\n", "host 7 line 099\n"} {
		if !strings.Contains(persisted, line) {
			t.Fatalf("the log is missing %q", line)
		}
	}
	if !strings.HasSuffix(persisted, "Executor stopped\n") {
		t.Fatalf("the last shutdown line was not persisted: %q", persisted)
	}
	if count := strings.Count(persisted, "\n"); count != writers*lines+3 {
		t.Fatalf("the log holds %d lines; want %d", count, writers*lines+3)
	}
}

// blockedSink is a log file on a volume that stopped answering, then failed.
type blockedSink struct {
	release chan struct{}
	mu      sync.Mutex
	written strings.Builder
	fail    bool
	closed  bool
}

func (s *blockedSink) Write(data []byte) (int, error) {
	<-s.release
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.fail {
		return 0, errors.New("no space left on device")
	}
	return s.written.Write(data)
}

func (s *blockedSink) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed = true
	return nil
}

func TestPersistentLogNeverHoldsUpStderrForAStuckFile(t *testing.T) {
	sink := &blockedSink{release: make(chan struct{})}
	stderr := &lockedBuffer{}
	logs, err := newPersistentLog(stderr, sink, 2)
	if err != nil {
		t.Fatal(err)
	}
	var sent strings.Builder
	line := strings.Repeat("y", 1000) + "\n"
	// Far more than the pipe, the queue and the stuck write can hold together.
	for range 1000 {
		sent.WriteString(line)
		if _, err := io.WriteString(logs.writer, line); err != nil {
			t.Fatal(err)
		}
	}
	close(sink.release)
	logs.Close(time.Minute)

	if !strings.HasPrefix(stderr.String(), sent.String()) {
		t.Fatal("stderr did not get every byte in order while the file was stuck")
	}
	sink.mu.Lock()
	defer sink.mu.Unlock()
	if !strings.Contains(sink.written.String(), "the persistent log fell behind and missed") {
		t.Fatal("the file does not record the output it missed")
	}
	if !sink.closed {
		t.Fatal("the file was not closed")
	}
}

func TestPersistentLogReportsAFailingFileOnceAndCarriesOn(t *testing.T) {
	sink := &blockedSink{release: make(chan struct{}), fail: true}
	close(sink.release)
	stderr := &lockedBuffer{}
	logs, err := newPersistentLog(stderr, sink, logQueueChunks)
	if err != nil {
		t.Fatal(err)
	}
	for index := range 50 {
		fmt.Fprintf(logs.writer, "line %d\n", index)
	}
	logs.Close(time.Minute)
	output := stderr.String()
	if count := strings.Count(output, "writing the persistent log failed"); count != 1 {
		t.Fatalf("the failure was reported %d times; want once:\n%s", count, output)
	}
	if !strings.Contains(output, "line 49\n") {
		t.Fatal("stderr stopped with the file")
	}
}

type failOnceSink struct {
	content strings.Builder
	failed  bool
}

func (s *failOnceSink) Write(data []byte) (int, error) {
	if !s.failed {
		s.failed = true
		return 0, errors.New("no space left on device")
	}
	return s.content.Write(data)
}

func (s *failOnceSink) Close() error { return nil }

func TestPersistentLogKeepsDroppedCountWhenTheNoticeFails(t *testing.T) {
	sink := &failOnceSink{}
	logs := &persistentLog{
		original: io.Discard,
		sink:     sink,
		queue:    make(chan []byte, 1),
		written:  make(chan struct{}),
	}
	logs.dropped.Store(42)
	logs.queue <- []byte("file recovered\n")
	close(logs.queue)
	logs.persist()
	if got := sink.content.String(); !strings.Contains(got, "missed 42 bytes") {
		t.Fatalf("the recovered log is missing the dropped-byte notice: %q", got)
	}
}

type blockedStderr struct {
	started chan struct{}
	release chan struct{}
}

func (w *blockedStderr) Write(data []byte) (int, error) {
	select {
	case w.started <- struct{}{}:
	default:
	}
	<-w.release
	return len(data), nil
}

func TestPersistentLogCloseReturnsWhenOriginalStderrIsStalled(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		stderr := &blockedStderr{started: make(chan struct{}, 1), release: make(chan struct{})}
		defer close(stderr.release)
		sink := &blockedSink{release: make(chan struct{})}
		close(sink.release)
		logs, err := newPersistentLog(stderr, sink, logQueueChunks)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := fmt.Fprintln(logs.writer, "before shutdown"); err != nil {
			t.Fatal(err)
		}
		<-stderr.started

		start := time.Now()
		done := make(chan struct{})
		go func() {
			logs.Close(logCloseGrace)
			close(done)
		}()
		select {
		case <-done:
			if elapsed := time.Since(start); elapsed > logCloseGrace {
				t.Fatalf("Close took %v; want at most %v", elapsed, logCloseGrace)
			}
		case <-time.After(logCloseGrace + time.Second):
			t.Fatal("Close did not return while original stderr was stalled")
		}
	})
}

func TestPersistentLogCloseCutsOffAProcessStillHoldingThePipe(t *testing.T) {
	directory := t.TempDir()
	file, err := openRotatingFile(directory, logFileName, 1<<20, 2)
	if err != nil {
		t.Fatal(err)
	}
	stderr := &lockedBuffer{}
	logs, err := newPersistentLog(stderr, file, logQueueChunks)
	if err != nil {
		t.Fatal(err)
	}
	// A second write end that is never closed, as an orphaned process would hold.
	raw, err := logs.writer.SyscallConn()
	if err != nil {
		t.Fatal(err)
	}
	heldFd, dupErr := -1, error(nil)
	if err := raw.Control(func(fd uintptr) { heldFd, dupErr = syscall.Dup(int(fd)) }); err != nil || dupErr != nil {
		t.Fatal(err, dupErr)
	}
	held := os.NewFile(uintptr(heldFd), "held")
	defer held.Close()
	fmt.Fprintln(logs.writer, "before shutdown")
	logs.Close(0)
	if _, err := held.Write([]byte("after\n")); err == nil {
		// The read end is closed, so a further write cannot reach anyone.
		t.Fatal("a write after Close reached the pipe")
	}
}
