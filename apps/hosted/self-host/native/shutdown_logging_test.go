package main

import (
	"bufio"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"syscall"
	"testing"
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
