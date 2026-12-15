import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  linkSync,
  lstatSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

export const DEFAULT_FORK_CLI_IDENTIFIER = "dev.shuv.executor.v2.cli";
export const SIGN_IDENTITY_ENV = "EXECUTOR_MACOS_SIGN_IDENTITY";
export const SIGN_IDENTIFIER_ENV = "EXECUTOR_MACOS_SIGN_IDENTIFIER";

const security = "/usr/bin/security";
const codesign = "/usr/bin/codesign";
const sha1Pattern = /^[0-9A-Fa-f]{40}$/u;
const developerIdPrefix = "Developer ID Application:";

type SigningIdentity = { readonly sha1: string; readonly name: string };
type SigningConfig = { readonly identity: SigningIdentity; readonly identifier: string };
type CommandRunner = (
  command: string,
  args: ReadonlyArray<string>,
) => { stdout: string; stderr: string };

const runCommand: CommandRunner = (command, args) => {
  const result = spawnSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.error) throw new Error(`Could not run ${command}: ${result.error.message}`);
  if (result.status !== 0) {
    const reason = `${result.stdout}\n${result.stderr}`.trim();
    throw new Error(
      `${command} ${args[0]} failed (${result.signal ?? `exit ${result.status}`}): ${reason}`,
    );
  }
  return result;
};

const uniqueIdentities = (identities: ReadonlyArray<SigningIdentity>) =>
  Array.from(
    new Map(
      identities.map(({ sha1, name }) => [sha1.toUpperCase(), { sha1: sha1.toUpperCase(), name }]),
    ).values(),
  );

export const parseCodesignIdentities = (output: string): SigningIdentity[] =>
  uniqueIdentities(
    Array.from(
      output.matchAll(/^[ \t]*\d+\)[ \t]+([0-9A-Fa-f]{40})[ \t]+"([^"\r\n]+)"/gmu),
      ([, sha1, name]) => ({ sha1: sha1!, name: name! }),
    ),
  );

const developerIds = (identities: ReadonlyArray<SigningIdentity>) =>
  identities.filter(({ name }) => name.startsWith(developerIdPrefix));

const requireNonBlankIdentity = (requested: string | undefined) => {
  if (requested?.trim() === "")
    throw new Error(
      `--identity and ${SIGN_IDENTITY_ENV} cannot be empty; use "auto" for automatic selection.`,
    );
};

export const resolveSigningIdentity = ({
  requested,
  identities,
}: {
  readonly requested?: string | undefined;
  readonly identities: ReadonlyArray<SigningIdentity>;
}): SigningIdentity => {
  requireNonBlankIdentity(requested);
  const selection = requested?.trim();
  const automatic = selection === undefined || requested === "auto";
  const candidates = developerIds(identities);
  const matches = uniqueIdentities(
    automatic
      ? candidates
      : sha1Pattern.test(selection)
        ? candidates.filter(({ sha1 }) => sha1.toUpperCase() === selection.toUpperCase())
        : candidates.filter(({ name }) => name.includes(selection)),
  );
  const label = automatic ? "Developer ID Application identities" : JSON.stringify(selection);
  const [match] = matches;
  if (!match)
    throw new Error(
      `No signing identity found for ${label}; set ${SIGN_IDENTITY_ENV} to a Developer ID Application identity.`,
    );
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous signing identity for ${label}: ${matches.map(({ sha1, name }) => `${sha1} (${name})`).join(", ")}. Set ${SIGN_IDENTITY_ENV} to the desired SHA-1.`,
    );
  }
  if (!sha1Pattern.test(match.sha1))
    throw new Error(`Invalid signing identity SHA-1: ${match.sha1}`);
  return match;
};

export const validateIdentifier = (identifier: string): string => {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9][A-Za-z0-9-]*)+$/u.test(identifier))
    throw new Error(
      `Expected a reverse-DNS signing identifier, got ${JSON.stringify(identifier)}.`,
    );
  return identifier;
};

const listIdentities = (run: CommandRunner) =>
  parseCodesignIdentities(run(security, ["find-identity", "-v", "-p", "codesigning"]).stdout);

export const resolveForkSigningConfig = (
  env: NodeJS.ProcessEnv = process.env,
  run: CommandRunner = runCommand,
): SigningConfig | undefined => {
  const requested = env[SIGN_IDENTITY_ENV];
  const selection = requested?.trim();
  if (selection === "none" || selection === "unsigned") return undefined;
  requireNonBlankIdentity(requested);
  const identities = listIdentities(run);
  if (requested === undefined && developerIds(identities).length === 0) return undefined;
  return {
    identity: resolveSigningIdentity({ requested, identities }),
    identifier: validateIdentifier(env[SIGN_IDENTIFIER_ENV] ?? DEFAULT_FORK_CLI_IDENTIFIER),
  };
};

export const parseCodesignDetails = (output: string) => {
  const field = (name: string) =>
    output
      .split(/\r?\n/u)
      .find((line) => line.startsWith(`${name}=`))
      ?.slice(name.length + 1)
      .trim();
  return {
    identifier: field("Identifier"),
    signature: field("Signature"),
    flags: /^\s*CodeDirectory[^\r\n]*\bflags=0x[0-9a-f]+\(([^)\r\n]*)\)/imu.exec(output)?.[1],
    teamIdentifier: field("TeamIdentifier"),
    authority: field("Authority"),
    cdhash: field("CDHash"),
  };
};

type CodesignDetails = ReturnType<typeof parseCodesignDetails>;

export const assertValidForkSignature = (
  details: CodesignDetails,
  {
    expectedIdentifier,
    expectedIdentity,
  }: {
    readonly expectedIdentifier: string;
    readonly expectedIdentity?: SigningIdentity | undefined;
  },
): void => {
  if (details.identifier !== expectedIdentifier)
    throw new Error(
      `Expected signing identifier ${expectedIdentifier}, got ${details.identifier}.`,
    );
  if (details.signature === "adhoc" || /\badhoc\b/u.test(details.flags ?? ""))
    throw new Error("The binary has an ad-hoc signature.");
  if (!details.teamIdentifier || details.teamIdentifier === "not set")
    throw new Error("The signature does not have a TeamIdentifier.");
  if (!details.authority?.startsWith(developerIdPrefix))
    throw new Error("The signature Authority must be a Developer ID Application identity.");
  if (expectedIdentity !== undefined) {
    if (details.authority !== expectedIdentity.name)
      throw new Error(
        `Expected signature Authority ${expectedIdentity.name}, got ${details.authority}.`,
      );
    const team = /\(([A-Z0-9]{10})\)$/u.exec(expectedIdentity.name)?.[1];
    if (team !== undefined && details.teamIdentifier !== team)
      throw new Error(`Expected signature TeamIdentifier ${team}, got ${details.teamIdentifier}.`);
  }
};

type BinaryOptions = {
  readonly platform?: NodeJS.Platform;
  readonly run?: CommandRunner;
  readonly identifier?: string;
};

const requireDarwin = (platform = process.platform) => {
  if (platform !== "darwin") throw new Error("macOS code signing requires a Darwin host.");
};

const regularFile = (file: string) => {
  const stats = lstatSync(file, { throwIfNoEntry: false });
  if (!stats?.isFile()) throw new Error(`Expected a regular file: ${file}`);
  return stats;
};

const verify = (
  file: string,
  identifier: string,
  run: CommandRunner,
  expectedIdentity?: SigningIdentity,
) => {
  run(codesign, ["--verify", "--strict", "--verbose=2", "--", file]);
  const { stdout, stderr } = run(codesign, ["-dv", "--verbose=2", "--", file]);
  const details = parseCodesignDetails(`${stdout}\n${stderr}`);
  assertValidForkSignature(details, { expectedIdentifier: identifier, expectedIdentity });
  return {
    identifier,
    authority: details.authority,
    teamIdentifier: details.teamIdentifier,
    cdhash: details.cdhash,
  };
};

const withStagedCopy = <T>(
  source: string,
  destination: string,
  mode: number,
  useCopy: (staged: string) => T,
): T => {
  const staged = join(dirname(destination), `.executor-codesign-${randomUUID()}`);
  copyFileSync(source, staged, constants.COPYFILE_EXCL);
  try {
    chmodSync(staged, mode & 0o7777);
    return useCopy(staged);
  } finally {
    rmSync(staged, { force: true });
  }
};

export const signMacosBinary = (
  targetPath: string,
  {
    identity,
    identifier = DEFAULT_FORK_CLI_IDENTIFIER,
    backupPath,
    platform,
    run = runCommand,
  }: BinaryOptions & {
    readonly identity: SigningIdentity;
    readonly backupPath?: string | undefined;
  },
) => {
  requireDarwin(platform);
  const target = resolve(targetPath);
  const { mode } = regularFile(target);
  const backup = backupPath === undefined ? undefined : resolve(backupPath);
  if (backup !== undefined && lstatSync(backup, { throwIfNoEntry: false }))
    throw new Error(`Backup already exists: ${backup}`);
  const sha1 = identity.sha1.toUpperCase();
  if (!sha1Pattern.test(sha1)) throw new Error(`Invalid signing identity SHA-1: ${identity.sha1}`);
  validateIdentifier(identifier);

  return withStagedCopy(target, target, mode | 0o200, (staged) => {
    // external: Stock Bun needs JIT; leave the hardened runtime off.
    run(codesign, ["--force", "--sign", sha1, "--identifier", identifier, "--", staged]);
    const details = verify(staged, identifier, run, identity);
    chmodSync(staged, mode & 0o7777);
    if (backup !== undefined)
      withStagedCopy(target, backup, mode, (copy) => linkSync(copy, backup));
    renameSync(staged, target);
    return { targetPath: target, sha1, ...details };
  });
};

export const verifyMacosBinary = (
  targetPath: string,
  { identifier = DEFAULT_FORK_CLI_IDENTIFIER, platform, run = runCommand }: BinaryOptions = {},
) => {
  requireDarwin(platform);
  const target = resolve(targetPath);
  regularFile(target);
  return { targetPath: target, sha1: null, ...verify(target, validateIdentifier(identifier), run) };
};

const main = () => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      identity: { type: "string" },
      identifier: { type: "string" },
      backup: { type: "string" },
      "verify-only": { type: "boolean" },
    },
  });
  const [target] = positionals;
  if (target === undefined || positionals.length !== 1)
    throw new Error(
      "Usage: fork:sign-cli <binary-path> [--identity <sha1|name|auto>] [--identifier <id>] [--backup <path>] [--verify-only]",
    );
  const requested = values.identity ?? process.env[SIGN_IDENTITY_ENV];
  requireNonBlankIdentity(requested);
  requireDarwin();
  const identifier =
    values.identifier ?? process.env[SIGN_IDENTIFIER_ENV] ?? DEFAULT_FORK_CLI_IDENTIFIER;
  const summary = values["verify-only"]
    ? verifyMacosBinary(target, { identifier })
    : signMacosBinary(target, {
        identity: resolveSigningIdentity({
          requested,
          identities: listIdentities(runCommand),
        }),
        identifier,
        backupPath: values.backup,
      });
  console.log(JSON.stringify(summary));
};

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
