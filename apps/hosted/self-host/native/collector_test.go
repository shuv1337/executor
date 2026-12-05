package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestCollectorBounds(t *testing.T) {
	for _, name := range []string{"EXECUTOR_TELEMETRY_MAX_STORE_MB", "EXECUTOR_TELEMETRY_RETENTION_HOURS"} {
		t.Setenv(name, "")
		if err := os.Unsetenv(name); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		name, store, retention, wantStore, wantRetention string
	}{
		{name: "unset", wantStore: "1024", wantRetention: "168"},
		{name: "empty", wantStore: "1024", wantRetention: "168"},
		{"store only", "256", "", "256", "168"},
		{"retention only", "", "24", "1024", "24"},
		{"overrides", "512", "72", "512", "72"},
		{"leading zeroes", "0256", "024", "256", "24"},
		{"minimum", "1", "1", "1", "1"},
		{"maximum", "1073741824", "876000", "1073741824", "876000"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.name != "unset" {
				t.Setenv("EXECUTOR_TELEMETRY_MAX_STORE_MB", tc.store)
				t.Setenv("EXECUTOR_TELEMETRY_RETENTION_HOURS", tc.retention)
			}
			want := []string{"--max-pending=4", "--max-export-bytes=16777216", "--max-store-mb=" + tc.wantStore, "--retention-hours=" + tc.wantRetention}
			got, err := collectorBounds()
			if err != nil || !slices.Equal(got, want) {
				t.Fatalf("collectorBounds() = %q, %v; want %q", got, err, want)
			}
		})
	}
}

func TestCollectorBoundsRejectInvalidSettings(t *testing.T) {
	for _, setting := range []struct {
		name, max, aboveMax string
	}{
		{"EXECUTOR_TELEMETRY_MAX_STORE_MB", "1073741824", "1073741825"},
		{"EXECUTOR_TELEMETRY_RETENTION_HOURS", "876000", "876001"},
	} {
		t.Run(setting.name, func(t *testing.T) {
			t.Setenv("EXECUTOR_TELEMETRY_MAX_STORE_MB", "")
			t.Setenv("EXECUTOR_TELEMETRY_RETENTION_HOURS", "")
			for _, value := range []string{"0", "-1", "+1", " ", " 1", "1 ", "ten", "1.5", "1_000", "２", "18446744073709551616", setting.aboveMax} {
				t.Run(value, func(t *testing.T) {
					t.Setenv(setting.name, value)
					got, err := collectorBounds()
					wantMessage := setting.name + " must be a whole number from 1 to " + setting.max
					if got != nil || err == nil || !strings.Contains(err.Error(), wantMessage) {
						t.Fatalf("collectorBounds() with %q = %q, %v; want an error containing %q", value, got, err, wantMessage)
					}
				})
			}
		})
	}
}

func TestServeRejectsInvalidCollectorBoundsBeforeOpeningLogsOrData(t *testing.T) {
	const storeSetting = "EXECUTOR_TELEMETRY_MAX_STORE_MB"
	const retentionSetting = "EXECUTOR_TELEMETRY_RETENTION_HOURS"
	for _, tc := range []struct {
		name, store, retention string
		wantErrors             []string
	}{
		{"store", "0", "", []string{storeSetting}},
		{"retention", "", "0", []string{retentionSetting}},
		{"both", "0", "-1", []string{storeSetting, retentionSetting}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			data := filepath.Join(root, "data")
			logDir := filepath.Join(data, "logs")
			telemetry := filepath.Join(root, "telemetry")
			child := exec.Command(os.Args[0], "serve")
			child.Env = []string{
				"EXECUTOR_TEST_CHILD=host",
				"EXECUTOR_DATA_DIR=" + data,
				"EXECUTOR_LOG_DIR=" + logDir,
				"EXECUTOR_MOTEL_DATA_DIR=" + telemetry,
				"EXECUTOR_RUNTIME_DIR=" + filepath.Join(root, "no-runtime"),
				storeSetting + "=" + tc.store,
				retentionSetting + "=" + tc.retention,
			}
			output, err := child.CombinedOutput()
			var exit *exec.ExitError
			if !errors.As(err, &exit) || exit.ExitCode() != 1 {
				t.Fatalf("serve exited with %v, output %q; want exit code 1", err, output)
			}
			for _, name := range tc.wantErrors {
				if !strings.Contains(string(output), name+" must be a whole number") {
					t.Errorf("serve output %q; want a validation error for %s", output, name)
				}
			}
			for _, path := range []string{filepath.Join(logDir, "server.log"), data, telemetry} {
				if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
					t.Errorf("stat %s = %v; want path to remain absent", path, err)
				}
			}
		})
	}
}
