import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect } from "@effect/vitest";
import { property, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import { resolveCargoGateCommand } from "../../packages/telemetry/scripts/cargo-gate.ts";
import declarations from "./cargo-gate.verifies.ts";

tests(declarations, {
  "wraps-when-on-path": property(
    {
      wait: Schema.Int.check(Schema.isBetween({ minimum: 60, maximum: 3600 })),
      timeout: Schema.Int.check(Schema.isBetween({ minimum: 30, maximum: 1800 })),
      slots: Schema.Literals(["1", "2"]),
      autoToken: Schema.Literals(["", "1", "true", "auto", "yes", "on", "YES", "ON"]),
    },
    ({ wait, timeout, slots, autoToken }) =>
      Effect.sync(() => {
        const childEnv = { CARGO_HOME: "/home/user/.cargo", RUSTUP_AUTO_INSTALL: "0" };
        const wrapped = resolveCargoGateCommand("cargo", ["build", "--release"], childEnv, {
          platform: "linux",
          cwd: "/repo/root",
          hostEnv: {
            PATH: "/home/user/.local/bin:/usr/bin",
            XDG_RUNTIME_DIR: "/run/user/1000",
            EXECUTOR_CARGO_GATE: autoToken,
            SHUVDEV_CARGO_SLOTS: slots,
            SHUVDEV_CARGO_NO_SCCACHE: "1",
            UNRELATED_SECRET: "must-not-leak",
          },
          findOnPath: (bin) =>
            bin === "shuvdev-cargo-gate" ? "./bin/shuvdev-cargo-gate" : undefined,
          activeLockTargets: () => new Set(),
        });
        expect(wrapped.wrapped).toBe(true);
        expect(wrapped.command).toBe("/repo/root/bin/shuvdev-cargo-gate");
        expect(wrapped.args).toEqual([
          "--wait",
          "1800",
          "--timeout",
          "900",
          "--",
          "cargo",
          "build",
          "--release",
        ]);
        expect(wrapped.env.EXECUTOR_CARGO_GATE_ACTIVE).toBe("1");
        expect(wrapped.env.XDG_RUNTIME_DIR).toBe("/run/user/1000");
        expect(wrapped.env.SHUVDEV_CARGO_SLOTS).toBe(slots);
        expect(wrapped.env.SHUVDEV_CARGO_NO_SCCACHE).toBe("1");
        expect(wrapped.env.UNRELATED_SECRET).toBeUndefined();

        const customTimers = resolveCargoGateCommand("cargo", ["build", "--locked"], childEnv, {
          platform: "linux",
          hostEnv: {
            PATH: "/home/user/.local/bin",
            SHUVDEV_CARGO_WAIT: String(wait),
            SHUVDEV_CARGO_TIMEOUT: String(timeout),
          },
          findOnPath: () => "/home/user/.local/bin/shuvdev-cargo-gate",
          activeLockTargets: () => new Set(),
        });
        expect(customTimers.args).toEqual([
          "--wait",
          String(wait),
          "--timeout",
          String(timeout),
          "--",
          "cargo",
          "build",
          "--locked",
        ]);
      }),
  ),
  "skips-when-absent-disabled-or-nested": property(
    {
      disableValue: Schema.Literals(["0", "false", "off", "no", "FALSE"]),
      exitCode: Schema.Literals([75, 124]),
    },
    ({ disableValue, exitCode }) =>
      Effect.sync(() => {
        const childEnv = { CARGO_HOME: "/home/user/.cargo" };
        const baseArgs = ["build", "--release"];

        const absent = resolveCargoGateCommand("cargo", baseArgs, childEnv, {
          platform: "linux",
          hostEnv: { PATH: "/usr/bin" },
          findOnPath: () => undefined,
          activeLockTargets: () => new Set(),
        });
        expect(absent).toEqual({
          command: "cargo",
          args: baseArgs,
          env: childEnv,
          wrapped: false,
        });

        const disabled = resolveCargoGateCommand("cargo", baseArgs, childEnv, {
          platform: "linux",
          hostEnv: { PATH: "/home/user/.local/bin", EXECUTOR_CARGO_GATE: disableValue },
          findOnPath: () => "/home/user/.local/bin/shuvdev-cargo-gate",
          activeLockTargets: () => new Set(),
        });
        expect(disabled.wrapped).toBe(false);
        expect(disabled.command).toBe("cargo");

        const nestedByEnv = resolveCargoGateCommand("cargo", baseArgs, childEnv, {
          platform: "linux",
          hostEnv: { PATH: "/home/user/.local/bin", EXECUTOR_CARGO_GATE_ACTIVE: "1" },
          findOnPath: () => "/home/user/.local/bin/shuvdev-cargo-gate",
          activeLockTargets: () => new Set(),
        });
        expect(nestedByEnv.wrapped).toBe(false);

        const nestedByLock = resolveCargoGateCommand("cargo", baseArgs, childEnv, {
          platform: "linux",
          hostEnv: { PATH: "/home/user/.local/bin" },
          findOnPath: () => "/home/user/.local/bin/shuvdev-cargo-gate",
          activeLockTargets: () => new Set(["/tmp/shuvdev-cargo.lock"]),
        });
        expect(nestedByLock.wrapped).toBe(false);

        const overridden = resolveCargoGateCommand("cargo", baseArgs, childEnv, {
          platform: "linux",
          cwd: "/work/dir",
          hostEnv: { PATH: "/usr/bin", EXECUTOR_CARGO_GATE: "./scripts/custom-cargo-wrapper" },
          findOnPath: () => undefined,
          activeLockTargets: () => new Set(),
        });
        expect(overridden.wrapped).toBe(true);
        expect(overridden.command).toBe("/work/dir/scripts/custom-cargo-wrapper");
        expect(overridden.args).toEqual(["--", "cargo", "build", "--release"]);

        const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cargo-gate-test-"));
        try {
          const fakeGate = path.join(scratch, "fake-gate.sh");
          const otherCwd = path.join(scratch, "crate");
          fs.mkdirSync(otherCwd, { recursive: true });
          fs.writeFileSync(
            fakeGate,
            `#!/bin/sh\nprintf 'ACTIVE=%s\\n' "$EXECUTOR_CARGO_GATE_ACTIVE"\nexit ${exitCode}\n`,
            { mode: 0o755 },
          );
          const resolvedRelative = resolveCargoGateCommand("cargo", baseArgs, childEnv, {
            cwd: scratch,
            hostEnv: { PATH: process.env.PATH, EXECUTOR_CARGO_GATE: "./fake-gate.sh" },
            activeLockTargets: () => new Set(),
          });
          expect(resolvedRelative.wrapped).toBe(true);
          expect(resolvedRelative.command).toBe(fakeGate);
          const run = spawnSync(resolvedRelative.command, resolvedRelative.args, {
            cwd: otherCwd,
            env: resolvedRelative.env,
            encoding: "utf8",
          });
          expect(run.status).toBe(exitCode);
          expect(run.stdout.trim()).toBe("ACTIVE=1");

          const childDisabled = spawnSync(
            process.execPath,
            [
              "-e",
              `import { resolveCargoGateCommand } from ${JSON.stringify(path.resolve("packages/telemetry/scripts/cargo-gate.ts"))};
               const r = resolveCargoGateCommand("cargo", ["build"], {});
               console.log(JSON.stringify({ wrapped: r.wrapped, command: r.command }));`,
            ],
            {
              env: {
                ...process.env,
                EXECUTOR_CARGO_GATE: disableValue,
              },
              encoding: "utf8",
            },
          );
          expect(childDisabled.status).toBe(0);
          expect(JSON.parse(childDisabled.stdout.trim())).toEqual({
            wrapped: false,
            command: "cargo",
          });

          const childNested = spawnSync(
            process.execPath,
            [
              "-e",
              `import { resolveCargoGateCommand } from ${JSON.stringify(path.resolve("packages/telemetry/scripts/cargo-gate.ts"))};
               const r = resolveCargoGateCommand("cargo", ["build"], {});
               console.log(JSON.stringify({ wrapped: r.wrapped, command: r.command }));`,
            ],
            {
              env: {
                ...process.env,
                EXECUTOR_CARGO_GATE: fakeGate,
                EXECUTOR_CARGO_GATE_ACTIVE: "1",
              },
              encoding: "utf8",
            },
          );
          expect(childNested.status).toBe(0);
          expect(JSON.parse(childNested.stdout.trim())).toEqual({
            wrapped: false,
            command: "cargo",
          });
        } finally {
          fs.rmSync(scratch, { recursive: true, force: true });
        }
      }),
  ),
});
