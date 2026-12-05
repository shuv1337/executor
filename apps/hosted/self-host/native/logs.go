package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// EXECUTOR_LOG_DIR opts in to a persistent copy of everything the host and its children
// (the product and app workerd processes and the telemetry collector) write to stderr.
// Unset, logs go to stderr only. Set, they still go to stderr unchanged, so `docker logs`
// keeps working, and are also appended to rotated files in that directory, so replacing the
// container keeps the history a deploy or rollback is checked against.
const logDirectorySetting = "EXECUTOR_LOG_DIR"

const (
	// logFileName is the file being written; older output is in logFileName.1 (newest)
	// through logFileName.<logFiles-1> (oldest).
	logFileName = "server.log"
	// logFileBytes is the most one file holds. Together with logFiles it caps the
	// directory at 100 MiB, about a day of a busy instance's logs.
	logFileBytes = 20 << 20
	// logFiles counts server.log and its rotated copies.
	logFiles = 5
	// logQueueChunks bounds the output waiting for the log file: at most this many reads
	// of logChunkBytes each. Past it, output still reaches stderr and the file records how
	// many bytes it missed.
	logQueueChunks = 256
	logChunkBytes  = 32 << 10
	// logCloseGrace bounds how long shutdown waits for the last output to reach the file.
	logCloseGrace = 5 * time.Second
)

// productDataDirectories are the directories inside EXECUTOR_DATA_DIR that the product
// owns. A log directory may live elsewhere in the data directory, never in one of these.
var productDataDirectories = []string{"product", "hosted.pglite", "workerd", "builds", "repositories", "apps-host"}

func within(path, directory string) bool {
	return path == directory || strings.HasPrefix(path, strings.TrimSuffix(directory, string(os.PathSeparator))+string(os.PathSeparator))
}

// logPathConflict says why logs must not be written to directory, or nil. All three paths
// are absolute and clean.
func logPathConflict(directory, product, telemetry string) error {
	if directory == product {
		return errors.New(logDirectorySetting + " must be separate from the product data directory; use a subdirectory such as " + filepath.Join(product, "logs") + " or its own volume")
	}
	if within(product, directory) {
		return errors.New(logDirectorySetting + " must not contain the product data directory")
	}
	if within(directory, telemetry) || within(telemetry, directory) {
		return errors.New(logDirectorySetting + " must be separate from the telemetry collector's data directory")
	}
	for _, name := range productDataDirectories {
		if within(directory, filepath.Join(product, name)) {
			return fmt.Errorf("%s must not be inside the product's %s directory", logDirectorySetting, name)
		}
	}
	return nil
}

// resolve follows the symbolic links in the part of path that exists, keeping the rest.
func resolve(path string) (string, error) {
	resolved, err := filepath.EvalSymlinks(path)
	if err == nil {
		return resolved, nil
	}
	parent := filepath.Dir(path)
	if !errors.Is(err, os.ErrNotExist) || parent == path {
		return "", err
	}
	resolvedParent, err := resolve(parent)
	if err != nil {
		return "", err
	}
	return filepath.Join(resolvedParent, filepath.Base(path)), nil
}

// prepareLogDirectory validates raw, the value of EXECUTOR_LOG_DIR, against the product
// and telemetry data directories and creates it. An empty value turns persistent logs off
// and returns an empty path.
func prepareLogDirectory(raw, product, telemetry string) (string, error) {
	if raw == "" {
		return "", nil
	}
	if !filepath.IsAbs(raw) || filepath.Clean(raw) != raw {
		return "", errors.New(logDirectorySetting + " must be a clean absolute path")
	}
	if err := logPathConflict(raw, product, telemetry); err != nil {
		return "", err
	}
	if info, err := os.Lstat(raw); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return "", errors.New(logDirectorySetting + " must not be a symbolic link")
		}
		if !info.IsDir() {
			return "", errors.New(logDirectorySetting + " must be a directory")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	// A parent directory may still be a link into a data directory: check where the path
	// really leads before creating anything there.
	resolved, err := resolve(raw)
	if err != nil {
		return "", err
	}
	productRoot, err := resolve(product)
	if err != nil {
		return "", err
	}
	telemetryRoot, err := resolve(telemetry)
	if err != nil {
		return "", err
	}
	if err := logPathConflict(resolved, productRoot, telemetryRoot); err != nil {
		return "", err
	}
	if err := os.MkdirAll(raw, 0700); err != nil {
		return "", err
	}
	info, err := os.Lstat(raw)
	if err != nil {
		return "", err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return "", errors.New(logDirectorySetting + " must be a directory, not a symbolic link")
	}
	for _, other := range []string{productRoot, telemetryRoot} {
		if otherInfo, err := os.Stat(other); err == nil && os.SameFile(info, otherInfo) {
			return "", errors.New(logDirectorySetting + " must be separate from the product and telemetry data directories")
		}
	}
	return raw, nil
}

// rotatingFile appends to name in directory and, before a write would take it past
// maxBytes, moves it to name.1, name.1 to name.2 and so on, dropping the oldest so at most
// files files remain. It is safe for concurrent use.
type rotatingFile struct {
	mu       sync.Mutex
	dir      string
	name     string
	maxBytes int64
	files    int
	file     *os.File
	size     int64
}

func openRotatingFile(dir, name string, maxBytes int64, files int) (*rotatingFile, error) {
	if maxBytes < 1 || files < 1 {
		return nil, errors.New("a rotating log needs a positive size and file count")
	}
	r := &rotatingFile{dir: dir, name: name, maxBytes: maxBytes, files: files}
	if err := r.open(); err != nil {
		return nil, err
	}
	return r, nil
}

func (r *rotatingFile) path(index int) string {
	if index == 0 {
		return filepath.Join(r.dir, r.name)
	}
	return filepath.Join(r.dir, r.name+"."+strconv.Itoa(index))
}

// open appends to the current file, refusing a symbolic link, so a restart or a replaced
// container continues the history.
func (r *rotatingFile) open() error {
	file, err := os.OpenFile(r.path(0), os.O_CREATE|os.O_WRONLY|os.O_APPEND|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return err
	}
	info, err := file.Stat()
	if err == nil && !info.Mode().IsRegular() {
		err = errors.New(r.path(0) + " is not a regular file")
	}
	if err == nil {
		err = file.Chmod(0600)
	}
	if err != nil {
		file.Close()
		return err
	}
	r.file, r.size = file, info.Size()
	return nil
}

func (r *rotatingFile) rotate() error {
	if r.file != nil {
		r.file.Close()
		r.file = nil
	}
	if err := os.Remove(r.path(r.files - 1)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	for index := r.files - 1; index >= 1; index-- {
		if err := os.Rename(r.path(index-1), r.path(index)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return r.open()
}

// Write keeps a write that fits in one file together, starting a new file for it when the
// current one is too full, and splits only a write larger than a whole file.
func (r *rotatingFile) Write(data []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	written := 0
	for written < len(data) {
		rest := data[written:]
		if r.file == nil {
			// A write that failed closed the file; try again from scratch.
			if err := r.open(); err != nil {
				return written, err
			}
		}
		if r.size > 0 && r.size+int64(len(rest)) > r.maxBytes {
			if err := r.rotate(); err != nil {
				return written, err
			}
		}
		if int64(len(rest)) > r.maxBytes-r.size {
			rest = rest[:r.maxBytes-r.size]
		}
		n, err := r.file.Write(rest)
		written += n
		r.size += int64(n)
		if err != nil {
			r.file.Close()
			r.file = nil
			return written, err
		}
	}
	return written, nil
}

// Close syncs and closes the current file.
func (r *rotatingFile) Close() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.file == nil {
		return nil
	}
	err := r.file.Sync()
	if closeErr := r.file.Close(); err == nil {
		err = closeErr
	}
	r.file = nil
	return err
}

// persistentLog copies what is written to its pipe to stderr and to a log file. Stderr
// gets every byte in order, exactly as before, and holds up writers only as stderr itself
// does. The file is fed through a bounded queue: when it falls behind (a slow or full
// volume) its share is dropped and counted rather than stalling workerd's stdio, and a
// failing file is reported once on stderr while stderr carries on.
type persistentLog struct {
	// writer is the pipe's write end, which the host installs as its stderr and hands to
	// its children.
	writer   *os.File
	reader   *os.File
	original io.Writer
	sink     io.WriteCloser
	queue    chan []byte
	dropped  atomic.Int64
	copied   chan struct{}
	written  chan struct{}
	close    sync.Once
}

func newPersistentLog(original io.Writer, sink io.WriteCloser, queue int) (*persistentLog, error) {
	reader, writer, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	l := &persistentLog{writer: writer, reader: reader, original: original, sink: sink, queue: make(chan []byte, queue), copied: make(chan struct{}), written: make(chan struct{})}
	go l.copy()
	go l.persist()
	return l, nil
}

func (l *persistentLog) copy() {
	defer close(l.copied)
	defer close(l.queue)
	buffer := make([]byte, logChunkBytes)
	for {
		n, err := l.reader.Read(buffer)
		if n > 0 {
			// A stderr that went away loses nothing the file could not still keep.
			l.original.Write(buffer[:n])
			chunk := append([]byte(nil), buffer[:n]...)
			select {
			case l.queue <- chunk:
			default:
				l.dropped.Add(int64(n))
			}
		}
		if err != nil {
			return
		}
	}
}

func (l *persistentLog) persist() {
	defer close(l.written)
	failed := false
	write := func(data []byte) {
		if _, err := l.sink.Write(data); err != nil {
			if !failed {
				failed = true
				fmt.Fprintf(l.original, "Executor: writing the persistent log failed, logs continue on stderr only: %v\n", err)
			}
		} else if failed {
			failed = false
			fmt.Fprintln(l.original, "Executor: the persistent log is being written again")
		}
	}
	noteDropped := func() {
		if missed := l.dropped.Swap(0); missed > 0 {
			write([]byte(fmt.Sprintf("Executor: the persistent log fell behind and missed %d bytes that went to stderr only\n", missed)))
		}
	}
	for chunk := range l.queue {
		noteDropped()
		write(chunk)
	}
	noteDropped()
	if err := l.sink.Close(); err != nil {
		fmt.Fprintf(l.original, "Executor: closing the persistent log failed: %v\n", err)
	}
}

// Close closes the host's end of the pipe, waits up to grace for the rest of the output,
// including the last lines of shutdown, to reach stderr and the file, then closes the file.
// Children must have exited first; a process still holding the pipe is cut off at grace.
func (l *persistentLog) Close(grace time.Duration) {
	l.close.Do(func() {
		l.writer.Close()
		timer := time.NewTimer(grace)
		defer timer.Stop()
		expired := false
		select {
		case <-l.copied:
		case <-timer.C:
			// Closing the read end ends the copy even while a write end stays open.
			expired = true
			l.reader.Close()
			<-l.copied
		}
		if expired {
			select {
			case <-l.written:
			default:
				fmt.Fprintln(l.original, "Executor: the persistent log did not finish writing before shutdown")
			}
		} else {
			select {
			case <-l.written:
			case <-timer.C:
				fmt.Fprintln(l.original, "Executor: the persistent log did not finish writing before shutdown")
			}
		}
		l.reader.Close()
	})
}

// startPersistentLog turns persistent logs on for this process when EXECUTOR_LOG_DIR is
// set, returning nil when it is not. From then on os.Stderr, which the host and every
// child it starts write to, is the log's pipe. A Go runtime crash still writes to the
// original stderr only.
func startPersistentLog() (*persistentLog, error) {
	raw := os.Getenv(logDirectorySetting)
	if raw == "" {
		return nil, nil
	}
	product, err := filepath.Abs(setting("EXECUTOR_DATA_DIR", "/app/data"))
	if err != nil {
		return nil, err
	}
	telemetry, err := filepath.Abs(setting("EXECUTOR_MOTEL_DATA_DIR", "/app/motel-data"))
	if err != nil {
		return nil, err
	}
	directory, err := prepareLogDirectory(raw, product, telemetry)
	if err != nil {
		return nil, err
	}
	file, err := openRotatingFile(directory, logFileName, logFileBytes, logFiles)
	if err != nil {
		return nil, fmt.Errorf("cannot open the persistent log in %s: %w", logDirectorySetting, err)
	}
	logs, err := newPersistentLog(os.Stderr, file, logQueueChunks)
	if err != nil {
		file.Close()
		return nil, err
	}
	os.Stderr = logs.writer
	return logs, nil
}
