import fs from "node:fs";
import path from "node:path";

const defaultGateBinary = "shuvdev-cargo-gate";
const defaultWaitSeconds = "1800";
const defaultTimeoutSeconds = "900";
const activeEnvKey = "EXECUTOR_CARGO_GATE_ACTIVE";
const gateEnvKey = "EXECUTOR_CARGO_GATE";
const gateLockDescriptors = [7, 8, 9] as const;

export interface CargoGateCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly wrapped: boolean;
}

export interface CargoGateOptions {
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly cwd?: string;
  readonly findOnPath?: (binary: string, pathVar: string | undefined) => string | undefined;
  readonly activeLockTargets?: () => ReadonlySet<string>;
}

const isExecutableFile = (candidate: string): boolean => {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const hasPathSeparator = (value: string): boolean =>
  value.includes("/") || value.includes(path.sep);

export const findExecutableOnPath = (
  binary: string,
  pathVar: string | undefined = process.env.PATH,
  cwd: string = process.cwd(),
): string | undefined => {
  if (binary === "") return undefined;
  if (hasPathSeparator(binary)) {
    const resolved = path.resolve(cwd, binary);
    return isExecutableFile(resolved) ? resolved : undefined;
  }
  if (pathVar === undefined || pathVar === "") return undefined;
  for (const directory of pathVar.split(path.delimiter)) {
    if (directory === "") continue;
    const candidate = path.resolve(cwd, directory, binary);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
};

const readLinuxLockTargets = (): ReadonlySet<string> => {
  const targets = new Set<string>();
  for (const fd of gateLockDescriptors) {
    try {
      targets.add(fs.readlinkSync(`/proc/self/fd/${fd}`));
    } catch {}
  }
  return targets;
};

const gateLockPaths = (hostEnv: NodeJS.ProcessEnv): ReadonlySet<string> =>
  new Set([
    hostEnv.SHUVDEV_CARGO_LOCK || "/tmp/shuvdev-cargo.lock",
    hostEnv.SHUVDEV_CARGO_GC_LOCK || "/tmp/shuvdev-cargo-gc.lock",
    hostEnv.SHUVDEV_CARGO_SLOT_1_LOCK || "/tmp/shuvdev-cargo-slot-1.lock",
  ]);

const alreadyInsideGate = (
  hostEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  activeLockTargets: () => ReadonlySet<string>,
): boolean => {
  if (hostEnv[activeEnvKey] === "1") return true;
  if (platform !== "linux") return false;
  const locks = gateLockPaths(hostEnv);
  for (const target of activeLockTargets()) {
    if (locks.has(target)) return true;
  }
  return false;
};

const gateForwardedEnv = (hostEnv: NodeJS.ProcessEnv): Record<string, string> => {
  const forwarded: Record<string, string> = { [activeEnvKey]: "1" };
  if (hostEnv.XDG_RUNTIME_DIR !== undefined && hostEnv.XDG_RUNTIME_DIR !== "")
    forwarded.XDG_RUNTIME_DIR = hostEnv.XDG_RUNTIME_DIR;
  for (const [name, value] of Object.entries(hostEnv)) {
    if (value !== undefined && name.startsWith("SHUVDEV_CARGO_")) forwarded[name] = value;
  }
  return forwarded;
};

const isDisabled = (value: string | undefined): boolean => {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return (
    normalized === "0" || normalized === "false" || normalized === "off" || normalized === "no"
  );
};

const isDefaultAuto = (value: string | undefined): boolean => {
  if (value === undefined) return true;
  const normalized = value.trim().toLowerCase();
  return (
    normalized === "" ||
    normalized === "1" ||
    normalized === "true" ||
    normalized === "auto" ||
    normalized === "yes" ||
    normalized === "on"
  );
};

const isShuvdevGateBinary = (wrapper: string): boolean =>
  path.basename(wrapper) === defaultGateBinary;

export const resolveCargoGateCommand = (
  command: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  options: CargoGateOptions = {},
): CargoGateCommand => {
  const hostEnv = options.hostEnv ?? process.env;
  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? process.cwd();
  const findOnPath =
    options.findOnPath ??
    ((binary: string, pathVar: string | undefined) => findExecutableOnPath(binary, pathVar, cwd));
  const activeLockTargets = options.activeLockTargets ?? readLinuxLockTargets;
  const configured = hostEnv[gateEnvKey];

  if (isDisabled(configured) || alreadyInsideGate(hostEnv, platform, activeLockTargets))
    return { command, args, env, wrapped: false };

  let wrapper: string | undefined;
  if (isDefaultAuto(configured)) {
    if (platform === "win32") return { command, args, env, wrapped: false };
    const found = findOnPath(defaultGateBinary, hostEnv.PATH);
    wrapper =
      found === undefined ? undefined : hasPathSeparator(found) ? path.resolve(cwd, found) : found;
  } else if (configured !== undefined) {
    const trimmed = configured.trim();
    const found = findOnPath(trimmed, hostEnv.PATH);
    const chosen = found ?? trimmed;
    wrapper = hasPathSeparator(chosen) ? path.resolve(cwd, chosen) : chosen;
  }

  if (wrapper === undefined) return { command, args, env, wrapped: false };

  const waitSeconds = hostEnv.SHUVDEV_CARGO_WAIT || defaultWaitSeconds;
  const timeoutSeconds = hostEnv.SHUVDEV_CARGO_TIMEOUT || defaultTimeoutSeconds;
  const wrappedArgs = isShuvdevGateBinary(wrapper)
    ? ["--wait", waitSeconds, "--timeout", timeoutSeconds, "--", command, ...args]
    : ["--", command, ...args];

  return {
    command: wrapper,
    args: wrappedArgs,
    env: { ...env, ...gateForwardedEnv(hostEnv) },
    wrapped: true,
  };
};
