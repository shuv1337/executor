import { expect } from "@effect/vitest";
import { tests } from "@executor-js/lab";
import { Effect } from "effect";
import { resolveCargoGateCommand } from "../../packages/telemetry/scripts/cargo-gate.ts";
import declarations from "./cargo-gate.verifies.ts";

tests(declarations, {
  "wraps-when-on-path": () =>
    Effect.sync(() => {
      const childEnv = { CARGO_HOME: "/home/user/.cargo", RUSTUP_AUTO_INSTALL: "0" };
      const wrapped = resolveCargoGateCommand("cargo", ["build", "--release"], childEnv, {
        platform: "linux",
        hostEnv: {
          PATH: "/home/user/.local/bin:/usr/bin",
          SHUVDEV_CARGO_SLOTS: "1",
          SHUVDEV_CARGO_NO_SCCACHE: "1",
          UNRELATED_SECRET: "must-not-leak",
        },
        findOnPath: (bin) =>
          bin === "shuvdev-cargo-gate" ? "/home/user/.local/bin/shuvdev-cargo-gate" : undefined,
        activeLockTargets: () => new Set(),
      });
      expect(wrapped.wrapped).toBe(true);
      expect(wrapped.command).toBe("/home/user/.local/bin/shuvdev-cargo-gate");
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
      expect(wrapped.env.SHUVDEV_CARGO_SLOTS).toBe("1");
      expect(wrapped.env.SHUVDEV_CARGO_NO_SCCACHE).toBe("1");
      expect(wrapped.env.UNRELATED_SECRET).toBeUndefined();

      const customTimers = resolveCargoGateCommand("cargo", ["fetch", "--locked"], childEnv, {
        platform: "linux",
        hostEnv: {
          PATH: "/home/user/.local/bin",
          SHUVDEV_CARGO_WAIT: "600",
          SHUVDEV_CARGO_TIMEOUT: "300",
        },
        findOnPath: () => "/home/user/.local/bin/shuvdev-cargo-gate",
        activeLockTargets: () => new Set(),
      });
      expect(customTimers.args).toEqual([
        "--wait",
        "600",
        "--timeout",
        "300",
        "--",
        "cargo",
        "fetch",
        "--locked",
      ]);
    }),
  "skips-when-absent-disabled-or-nested": () =>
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
        hostEnv: { PATH: "/home/user/.local/bin", EXECUTOR_CARGO_GATE: "0" },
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
        hostEnv: { PATH: "/usr/bin", EXECUTOR_CARGO_GATE: "/opt/bin/custom-cargo-wrapper" },
        findOnPath: (bin) => (bin === "/opt/bin/custom-cargo-wrapper" ? bin : undefined),
        activeLockTargets: () => new Set(),
      });
      expect(overridden.wrapped).toBe(true);
      expect(overridden.command).toBe("/opt/bin/custom-cargo-wrapper");
      expect(overridden.args).toEqual(["--", "cargo", "build", "--release"]);
    }),
});
