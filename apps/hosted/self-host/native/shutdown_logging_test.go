package main

import (
	"bufio"
	"bytes"
	"errors"
	"io"
	"net/http"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"testing/synctest"
	"time"
)

type scriptedClock struct {
	mu    sync.Mutex
	times []time.Time
	calls int
}

func (c *scriptedClock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.calls >= len(c.times) {
		c.calls++
		return c.times[len(c.times)-1]
	}
	value := c.times[c.calls]
	c.calls++
	return value
}

func (c *scriptedClock) assertConsumed(t *testing.T) {
	t.Helper()
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.calls != len(c.times) {
		t.Fatalf("shutdown read the clock %d times; scripted %d phase boundaries", c.calls, len(c.times))
	}
}

func assertLogContains(t *testing.T, log string, wants ...string) {
	t.Helper()
	for _, want := range wants {
		if !strings.Contains(log, want) {
			t.Errorf("shutdown log missing %q:\n%s", want, log)
		}
	}
}

func TestShutdownLogsPhaseTimingsAndCleanChildExits(t *testing.T) {
	f := newShutdownFixture(t)
	f.child("quick", "product")
	f.child("quick", "apps")
	f.child("quick", "collector")
	t0 := time.Unix(0, 0)
	clock := &scriptedClock{times: []time.Time{
		t0, t0.Add(2 * time.Second), t0.Add(3 * time.Second), t0.Add(6 * time.Second), t0.Add(7 * time.Second),
	}}
	f.now = clock.now

	result := f.start()
	f.signals <- syscall.SIGTERM
	f.clean(result)
	clock.assertConsumed(t)

	log := f.log.String()
	assertLogContains(t, log,
		"Executor shutdown: child product exited cleanly\n",
		"Executor shutdown: child apps exited cleanly\n",
		"Executor shutdown: child collector exited cleanly\n",
		"Executor shutdown: phases: draining=2s cut=1s stoppingWorkerd=3s stoppingCollector=1s total=7s\n",
	)
}

func TestShutdownLogsDrainCutPhaseTimingsAndOpenRequests(t *testing.T) {
	f := newShutdownFixture(t)
	f.child("drains", "product")
	f.child("quick", "apps")
	f.child("quick", "collector")
	t0 := time.Unix(0, 0)
	clock := &scriptedClock{times: []time.Time{
		t0, t0.Add(10 * time.Second), t0.Add(11 * time.Second), t0.Add(12 * time.Second), t0.Add(13 * time.Second),
	}}
	f.now = clock.now
	response := f.request(http.MethodPost, "/private?secret=not-logged")
	stream := bufio.NewReader(response.Body)
	if line, err := stream.ReadString('\n'); err != nil || line != "data: open\n" {
		t.Fatalf("stream during drain: %q, %v", line, err)
	}

	result := f.start()
	f.signals <- syscall.SIGTERM
	await(t, f.draining)
	f.timers.timer(testDrain) <- time.Now()
	if _, err := io.ReadAll(stream); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("cut response should be incomplete, got %v", err)
	}
	f.clean(result)
	clock.assertConsumed(t)

	log := f.log.String()
	assertLogContains(t, log,
		"Executor shutdown: requests at cut: map[POST text/event-stream:1]\n",
		"Executor shutdown: child product exited cleanly\n",
		"Executor shutdown: child apps exited cleanly\n",
		"Executor shutdown: child collector exited cleanly\n",
		"Executor shutdown: phases: draining=10s cut=1s stoppingWorkerd=1s stoppingCollector=1s total=13s\n",
	)
	if strings.Contains(log, "secret") || strings.Contains(log, "private") {
		t.Fatalf("shutdown log leaked request path or query: %s", log)
	}
}

func TestShutdownLogsWorkerdGraceDeadlineKills(t *testing.T) {
	f := newShutdownFixture(t)
	product := f.child("stubborn", "product")
	apps := f.child("stubborn", "apps")
	f.child("quick", "collector")
	t0 := time.Unix(0, 0)
	clock := &scriptedClock{times: []time.Time{
		t0, t0, t0.Add(time.Second), t0.Add(11 * time.Second), t0.Add(12 * time.Second),
	}}
	f.now = clock.now

	result := f.start()
	f.signals <- syscall.SIGTERM
	for _, child := range []*observedChild{product, apps} {
		if got := await(t, child.events); got != "term" {
			t.Fatalf("%s got %q; want SIGTERM", child.name, got)
		}
	}
	f.timers.timer(workerdGrace) <- time.Now()
	err := await(t, result)
	clock.assertConsumed(t)

	if err == nil || !strings.Contains(err.Error(), "product did not stop within 10s; killed") ||
		!strings.Contains(err.Error(), "apps did not stop within 10s; killed") {
		t.Fatalf("want both workerd grace deadline kills, got %v", err)
	}
	log := f.log.String()
	assertLogContains(t, log,
		"Executor shutdown: child product did not stop within 10s; killed\n",
		"Executor shutdown: child apps did not stop within 10s; killed\n",
		"Executor shutdown: child collector exited cleanly\n",
		"Executor shutdown: phases: draining=0s cut=1s stoppingWorkerd=10s stoppingCollector=1s total=12s\n",
	)
}

func TestShutdownLogsNonDeadlineChildExitError(t *testing.T) {
	f := newShutdownFixture(t)
	product := f.child("dead", "product")
	f.child("quick", "apps")
	f.child("quick", "collector")
	await(t, product.exited)

	err := await(t, f.start())
	var exited *exec.ExitError
	if !errors.As(err, &exited) || exited.ExitCode() != 42 {
		t.Fatalf("want product exit 42, got %v", err)
	}
	assertLogContains(t, f.log.String(),
		"Executor shutdown: child product exited with error: exit status 42\n",
		"Executor shutdown: child apps exited cleanly\n",
		"Executor shutdown: child collector exited cleanly\n",
	)
}

func TestSupervisorStopLogsNotRunning(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "missing-child")
	backoff := make(chan struct{})
	var once sync.Once
	after := func(delay time.Duration) <-chan time.Time {
		if delay == time.Second {
			once.Do(func() { close(backoff) })
		}
		return make(chan time.Time)
	}
	s := startSupervisor("Aux process", func() *exec.Cmd { return exec.Command(missing) }, time.Second, time.Second, after)
	await(t, backoff)

	var log bytes.Buffer
	never := func(time.Duration) <-chan time.Time { return make(chan time.Time) }
	if err := stopChildrenLogged(&log, workerdGrace, never, s); err != nil {
		t.Fatalf("stopping a supervisor with no current child must not fail: %v", err)
	}
	if got, want := log.String(), "Executor shutdown: child Aux process not running\n"; got != want {
		t.Fatalf("stop log = %q; want %q", got, want)
	}
}

func TestSupervisorStopLogsNonZeroExitWithoutFailingHost(t *testing.T) {
	journal := filepath.Join(t.TempDir(), "journal")
	ready := make(chan struct{}, 1)
	s := startSupervisor("Aux process", func() *exec.Cmd {
		cmd := testChildCommand("fails", "Aux", journal, "", "")
		cmd.Stdout = readyWriter{ready}
		return cmd
	}, time.Second, time.Second, time.After)
	t.Cleanup(func() { _ = stopChildren(time.Second, time.After, s) })
	await(t, ready)

	var log bytes.Buffer
	if err := stopChildrenLogged(&log, workerdGrace, time.After, s); err != nil {
		t.Fatalf("a supervisor child's non-zero exit must not fail shutdown: %v", err)
	}
	if got, want := log.String(), "Executor shutdown: child Aux process exited with error: exit status 7\n"; got != want {
		t.Fatalf("stop log = %q; want %q", got, want)
	}
}

type logWriterFunc func([]byte) (int, error)

func (f logWriterFunc) Write(p []byte) (int, error) { return f(p) }

type testStopper struct {
	name   string
	stopFn func() error
}

func (s *testStopper) hold() {}

func (s *testStopper) stop(time.Duration, <-chan struct{}) error { return s.stopFn() }

func (s *testStopper) stopName() string { return s.name }

func TestStopChildrenCollectsAllOutcomesBeforeLogging(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var mu sync.Mutex
		var completed []string
		var writeSnapshots []int
		writer := logWriterFunc(func(p []byte) (int, error) {
			mu.Lock()
			writeSnapshots = append(writeSnapshots, len(completed))
			mu.Unlock()
			return len(p), nil
		})
		releaseSlow := make(chan struct{})
		fast := &testStopper{name: "fast", stopFn: func() error {
			mu.Lock()
			completed = append(completed, "fast")
			mu.Unlock()
			return nil
		}}
		slow := &testStopper{name: "slow", stopFn: func() error {
			<-releaseSlow
			mu.Lock()
			completed = append(completed, "slow")
			mu.Unlock()
			return nil
		}}
		never := func(time.Duration) <-chan time.Time { return make(chan time.Time) }
		done := make(chan error, 1)
		go func() { done <- stopChildrenLogged(writer, workerdGrace, never, fast, slow) }()

		synctest.Wait()
		mu.Lock()
		if len(writeSnapshots) != 0 {
			mu.Unlock()
			t.Fatalf("logged %d outcomes before every child stopped", len(writeSnapshots))
		}
		mu.Unlock()

		close(releaseSlow)
		synctest.Wait()
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		mu.Lock()
		defer mu.Unlock()
		if !slices.Equal(writeSnapshots, []int{2, 2}) {
			t.Fatalf("write snapshots = %v; want [2 2]", writeSnapshots)
		}
	})
}

func TestShutdownLogsChildOutcomesOnlyAfterCollectorStops(t *testing.T) {
	f := newShutdownFixture(t)
	f.child("quick", "product")
	f.child("quick", "apps")
	collectorStopped := make(chan struct{})
	f.parts.collector = &testStopper{name: "collector", stopFn: func() error {
		close(collectorStopped)
		return nil
	}}
	var buf bytes.Buffer
	premature := false
	f.logWriter = logWriterFunc(func(p []byte) (int, error) {
		if bytes.HasPrefix(p, []byte("Executor shutdown: child ")) {
			select {
			case <-collectorStopped:
			default:
				premature = true
			}
		}
		return buf.Write(p)
	})
	result := f.start()
	f.signals <- syscall.SIGTERM
	f.clean(result)
	if premature {
		t.Fatal("logged a child outcome before the collector stopped")
	}
	assertLogContains(t, buf.String(),
		"Executor shutdown: child product exited cleanly\n",
		"Executor shutdown: child apps exited cleanly\n",
		"Executor shutdown: child collector exited cleanly\n",
	)
}

func TestSupervisorStopLogsHeldChildExitStatus(t *testing.T) {
	for _, tc := range []struct{ code, want string }{
		{"0", "Executor shutdown: child Held process exited cleanly\n"},
		{"7", "Executor shutdown: child Held process exited with error: exit status 7\n"},
	} {
		t.Run("exit="+tc.code, func(t *testing.T) {
			ready := make(chan struct{}, 1)
			cmd := exec.Command("sh", "-c", "echo ready; cat >/dev/null; exit "+tc.code)
			stdin, err := cmd.StdinPipe()
			if err != nil {
				t.Fatal(err)
			}
			cmd.Stdout = readyWriter{ready}
			s := startSupervisor("Held process", func() *exec.Cmd { return cmd }, time.Second, time.Second, time.After)
			await(t, ready)
			s.hold()
			if err := stdin.Close(); err != nil {
				t.Fatal(err)
			}
			await(t, s.finished)
			var log bytes.Buffer
			if err := stopChildrenLogged(&log, workerdGrace, time.After, s); err != nil {
				t.Fatalf("held child exit must not fail shutdown: %v", err)
			}
			if got := log.String(); got != tc.want {
				t.Fatalf("stop log = %q; want %q", got, tc.want)
			}
		})
	}
}
