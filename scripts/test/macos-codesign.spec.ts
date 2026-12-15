import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  DEFAULT_FORK_CLI_IDENTIFIER as identifier,
  SIGN_IDENTITY_ENV,
  SIGN_IDENTIFIER_ENV,
  assertValidForkSignature,
  parseCodesignDetails,
  parseCodesignIdentities,
  resolveForkSigningConfig,
  resolveSigningIdentity,
  signMacosBinary,
  validateIdentifier,
  verifyMacosBinary,
} from "../fork/macos-codesign.ts";

const developer = {
  sha1: "C658F5235A812522B8CBCBCE42D21D50C341EC8D",
  name: "Developer ID Application: Kevin Crommett (7H54B326YZ)",
};
const secondDeveloper = {
  sha1: "A".repeat(40),
  name: "Developer ID Application: Other Team (0123456789)",
};
const development = { sha1: "B".repeat(40), name: "Apple Development: Kevin Crommett" };
const distribution = { sha1: "D".repeat(40), name: "Apple Distribution: Kevin Crommett" };

const listed = (...identities: ReadonlyArray<typeof developer>) =>
  [
    ...identities.map(({ sha1, name }, index) => `  ${index + 1}) ${sha1} "${name}"`),
    `     ${identities.length} valid identities found`,
  ].join("\n");

it("deduplicates repeated Keychain entries by normalized SHA-1", () => {
  const repeated = listed(
    developer,
    { ...developer, sha1: developer.sha1.toLowerCase() },
    developer,
  );
  expect(parseCodesignIdentities(repeated)).toEqual([developer]);
  expect(
    parseCodesignIdentities(`\n 1) short "ignore this"\n${listed(developer, development)}`),
  ).toEqual([developer, development]);
});

it("automatically selects a single distinct Developer ID Application identity", () => {
  const identities = [development, developer, developer];
  expect(resolveSigningIdentity({ identities })).toEqual(developer);
  expect(resolveSigningIdentity({ identities, requested: "auto" })).toEqual(developer);
  expect(() => resolveSigningIdentity({ identities, requested: " auto " })).toThrow(
    /No signing identity/u,
  );
});

it("refuses automatic signing if there are zero or multiple Developer ID Application identities", () => {
  expect(() => resolveSigningIdentity({ identities: [development] })).toThrow(
    /No signing identity.*Developer ID Application.*EXECUTOR_MACOS_SIGN_IDENTITY/u,
  );
  expect(() => resolveSigningIdentity({ identities: [developer, secondDeveloper] })).toThrow(
    /Ambiguous.*EXECUTOR_MACOS_SIGN_IDENTITY/u,
  );
});

it("resolves explicit fingerprints case-insensitively and refuses unknown ones", () => {
  const identities = [developer, secondDeveloper];
  expect(
    resolveSigningIdentity({ identities, requested: ` ${developer.sha1.toLowerCase()} ` }),
  ).toEqual(developer);
  expect(() => resolveSigningIdentity({ identities, requested: "F".repeat(40) })).toThrow(
    /No signing identity/u,
  );
});

it("resolves unique names and substrings, refusing missing or ambiguous ones", () => {
  const identities = [development, developer, developer, secondDeveloper];
  expect(resolveSigningIdentity({ identities, requested: developer.name })).toEqual(developer);
  expect(resolveSigningIdentity({ identities, requested: "Kevin Crommett" })).toEqual(developer);
  expect(() =>
    resolveSigningIdentity({ identities, requested: "Developer ID Application:" }),
  ).toThrow(/Ambiguous signing identity/u);
  expect(() => resolveSigningIdentity({ identities, requested: "Unknown" })).toThrow(
    /No signing identity/u,
  );
});

it.each([development, distribution])(
  "refuses explicit $name identities by fingerprint or name",
  (rejected) => {
    const identities = [developer, rejected];
    for (const requested of [rejected.sha1, rejected.name])
      expect(() => resolveSigningIdentity({ identities, requested })).toThrow(
        /No signing identity.*Developer ID Application/u,
      );
  },
);

it.each(["", " \t "])("rejects an explicitly blank signing identity (%#)", (requested) => {
  expect(() => resolveSigningIdentity({ identities: [developer], requested })).toThrow(
    /--identity and EXECUTOR_MACOS_SIGN_IDENTITY cannot be empty/u,
  );
  expect(() =>
    resolveForkSigningConfig({ [SIGN_IDENTITY_ENV]: requested }, () => {
      throw new Error("Must not query Keychain for an invalid setting");
    }),
  ).toThrow(/--identity and EXECUTOR_MACOS_SIGN_IDENTITY cannot be empty/u);
});

it("keeps fork builds unsigned when opted out or no Developer ID is installed", () => {
  const neverRun = () => {
    throw new Error("Must not query Keychain when signing is disabled");
  };
  for (const optOut of ["none", "unsigned"])
    expect(resolveForkSigningConfig({ [SIGN_IDENTITY_ENV]: optOut }, neverRun)).toBeUndefined();
  const noDeveloperId = () => ({ stdout: listed(development), stderr: "" });
  expect(resolveForkSigningConfig({}, noDeveloperId)).toBeUndefined();
  expect(() => resolveForkSigningConfig({ [SIGN_IDENTITY_ENV]: "auto" }, noDeveloperId)).toThrow(
    /No signing identity/u,
  );
  expect(() =>
    resolveForkSigningConfig({ [SIGN_IDENTITY_ENV]: developer.sha1 }, noDeveloperId),
  ).toThrow(/No signing identity/u);
});

it("resolves the build identifier and the signing fingerprint together", () => {
  const run = (command: string, args: ReadonlyArray<string>) => {
    expect(command).toBe("/usr/bin/security");
    expect(args).toEqual(["find-identity", "-v", "-p", "codesigning"]);
    return { stdout: listed(developer, developer, developer), stderr: "" };
  };
  expect(resolveForkSigningConfig({}, run)).toEqual({ identity: developer, identifier });
  expect(resolveForkSigningConfig({ [SIGN_IDENTIFIER_ENV]: "dev.example.cli" }, run)).toEqual({
    identity: developer,
    identifier: "dev.example.cli",
  });
  expect(() =>
    resolveForkSigningConfig({}, () => ({
      stdout: listed(developer, secondDeveloper),
      stderr: "",
    })),
  ).toThrow(/Ambiguous signing identity/u);
  expect(() =>
    resolveForkSigningConfig({}, () => {
      throw new Error("Keychain unavailable");
    }),
  ).toThrow("Keychain unavailable");
});

it("accepts reverse-DNS signing identifiers and rejects malformed identifiers", () => {
  for (const value of [identifier, "com.example.my-cli", "org.example.cli2"])
    expect(validateIdentifier(value)).toBe(value);
  for (const value of [
    "",
    "-",
    "-com.example",
    ".com.example",
    "com..example",
    "example",
    "com.example ",
    "com.example\n",
    "com.exam\tple",
    "com.exa\u0000mple",
    "com.example/cli",
  ])
    expect(() => validateIdentifier(value)).toThrow(/reverse-DNS signing identifier/u);
});

const display = [
  "Executable=/path/to/executor",
  `Identifier=${identifier}`,
  "Format=Mach-O thin (arm64)",
  "CodeDirectory v=20400 size=100 flags=0x0(none) hashes=2+2 location=embedded",
  "Signature size=9001",
  `Authority=${developer.name}`,
  "Authority=Developer ID Certification Authority",
  "Authority=Apple Root CA",
  "TeamIdentifier=7H54B326YZ",
  "CDHash=0123456789abcdef0123456789abcdef01234567",
].join("\n");

it("accepts a Developer ID signature and reads its leaf authority", () => {
  const details = parseCodesignDetails(display);
  expect(details).toEqual({
    identifier,
    signature: undefined,
    flags: "none",
    teamIdentifier: "7H54B326YZ",
    authority: developer.name,
    cdhash: "0123456789abcdef0123456789abcdef01234567",
  });
  expect(() => assertValidForkSignature(details, { expectedIdentifier: identifier })).not.toThrow();
});

it.each([
  [display.replace("Signature size=9001", "Signature=adhoc"), "ad-hoc"],
  [display.replace("0x0(none)", "0x20002(adhoc,linker-signed)"), "ad-hoc"],
  [display.replace("TeamIdentifier=7H54B326YZ", "TeamIdentifier=not set"), "TeamIdentifier"],
  [display.replace("TeamIdentifier=7H54B326YZ", ""), "TeamIdentifier"],
  [display.replace(`Identifier=${identifier}`, "Identifier=a.out"), "Expected signing identifier"],
  [display.replace(/^Authority=.*\n/gmu, ""), "Authority"],
])("rejects bad signature metadata (%#)", (output, message) => {
  expect(() =>
    assertValidForkSignature(parseCodesignDetails(output), { expectedIdentifier: identifier }),
  ).toThrow(message);
});

const fixture = (onTestFinished: (cleanup: () => void) => void) => {
  const directory = mkdtempSync(join(tmpdir(), "executor-codesign-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const target = join(directory, "executor");
  writeFileSync(target, "unsigned", { mode: 0o751 });
  const original = lstatSync(target);
  const assertOriginal = () => {
    expect(lstatSync(target).ino).toBe(original.ino);
    expect(readFileSync(target, "utf8")).toBe("unsigned");
  };
  return { directory, target, original, assertOriginal };
};

const options = { platform: "darwin", identity: developer } as const;
const success = { stdout: "", stderr: "" };
const signedOutput = { stdout: "", stderr: display };

it("signs and verifies a sibling copy before atomically replacing the original", ({
  onTestFinished,
}) => {
  const { directory, target, original, assertOriginal } = fixture(onTestFinished);
  const calls: ReadonlyArray<string>[] = [];
  const summary = signMacosBinary(target, {
    ...options,
    run: (command, args) => {
      const file = args.at(-1)!;
      expect(command).toBe("/usr/bin/codesign");
      expect(dirname(file)).toBe(directory);
      expect(file).not.toBe(target);
      expect(lstatSync(file).ino).not.toBe(original.ino);
      expect(lstatSync(file).mode).toBe(original.mode);
      assertOriginal();
      calls.push(args);
      if (args[0] === "--force") writeFileSync(file, "signed");
      else expect(readFileSync(file, "utf8")).toBe("signed");
      return args[0] === "-dv" ? signedOutput : success;
    },
  });
  const staged = calls[0]?.at(-1);
  expect(calls).toEqual([
    ["--force", "--sign", developer.sha1, "--identifier", identifier, "--", staged],
    ["--verify", "--strict", "--verbose=2", "--", staged],
    ["-dv", "--verbose=2", "--", staged],
  ]);
  expect(summary).toEqual({
    targetPath: target,
    sha1: developer.sha1,
    identifier,
    authority: developer.name,
    teamIdentifier: "7H54B326YZ",
    cdhash: "0123456789abcdef0123456789abcdef01234567",
  });
  expect(lstatSync(target).ino).not.toBe(original.ino);
  expect(lstatSync(target).mode).toBe(original.mode);
  expect(readFileSync(target, "utf8")).toBe("signed");
  expect(readdirSync(directory)).toEqual([basename(target)]);
});

it.each([0o555, 0o444])(
  "preserves read-only permissions on the signed binary and backup (%#)",
  (mode) => {
    const { directory, target, original } = fixture(onTestFinished);
    chmodSync(target, mode);
    const backupPath = join(directory, "backup");
    signMacosBinary(target, {
      ...options,
      backupPath,
      run: (_command, args) => {
        const staged = args.at(-1)!;
        expect(lstatSync(target).mode & 0o7777).toBe(mode);
        if (args[0] === "--force") {
          expect(lstatSync(staged).mode & 0o7777).toBe(mode | 0o200);
          writeFileSync(staged, "signed");
        }
        return args[0] === "-dv" ? signedOutput : success;
      },
    });
    expect(lstatSync(target).ino).not.toBe(original.ino);
    expect(lstatSync(target).mode & 0o7777).toBe(mode);
    expect(readFileSync(target, "utf8")).toBe("signed");
    expect(lstatSync(backupPath).mode & 0o7777).toBe(mode);
    expect(readFileSync(backupPath, "utf8")).toBe("unsigned");
  },
);

it.each([
  [
    display.replace(developer.name, development.name),
    /Authority must be a Developer ID Application/u,
  ],
  [display.replace(developer.name, secondDeveloper.name), /Expected signature Authority/u],
  [
    display.replace("TeamIdentifier=7H54B326YZ", "TeamIdentifier=0123456789"),
    /Expected signature TeamIdentifier/u,
  ],
])("refuses invalid signer metadata before replacing the original (%#)", (stderr, message) => {
  const { directory, target, assertOriginal } = fixture(onTestFinished);
  expect(() =>
    signMacosBinary(target, {
      ...options,
      run: (_command, args) => (args[0] === "-dv" ? { stdout: "", stderr } : success),
    }),
  ).toThrow(message);
  assertOriginal();
  expect(readdirSync(directory)).toEqual([basename(target)]);
});

it.each(["--force", "--verify", "-dv"])(
  "leaves the original and no backup or staging file if %s fails",
  (step) => {
    const { directory, target, assertOriginal } = fixture(onTestFinished);
    expect(() =>
      signMacosBinary(target, {
        ...options,
        backupPath: join(directory, "backup"),
        run: (_command, args) => {
          if (args[0] === "--force") writeFileSync(args.at(-1)!, "signed");
          if (args[0] === step && step !== "-dv") throw new Error("codesign failed");
          if (args[0] === "-dv") return { stdout: "", stderr: "Signature=adhoc" };
          return success;
        },
      }),
    ).toThrow(step === "-dv" ? /Expected signing identifier/u : "codesign failed");
    assertOriginal();
    expect(readdirSync(directory)).toEqual([basename(target)]);
  },
);

it("refuses symlinks, missing files, directories and non-Darwin hosts", ({ onTestFinished }) => {
  const { directory, target, assertOriginal } = fixture(onTestFinished);
  const symlink = join(directory, "link");
  symlinkSync(target, symlink);
  const run = () => {
    throw new Error("Must not reach codesign");
  };
  for (const invalid of [symlink, directory, join(directory, "missing")])
    expect(() => signMacosBinary(invalid, { ...options, run })).toThrow(/regular file/u);
  expect(() => signMacosBinary(target, { ...options, platform: "linux", run })).toThrow(
    /Darwin host/u,
  );
  assertOriginal();
});

it("retains the original bytes and mode in a backup and refuses to overwrite it", ({
  onTestFinished,
}) => {
  const { directory, target, original } = fixture(onTestFinished);
  const backupPath = join(directory, "backup");
  const run = (_command: string, args: ReadonlyArray<string>) => {
    if (args[0] === "--force") writeFileSync(args.at(-1)!, "signed");
    return args[0] === "-dv" ? signedOutput : success;
  };
  signMacosBinary(target, { ...options, backupPath, run });
  expect(readFileSync(target, "utf8")).toBe("signed");
  expect(readFileSync(backupPath, "utf8")).toBe("unsigned");
  const backup = lstatSync(backupPath);
  expect(backup.mode).toBe(original.mode);
  expect(() => signMacosBinary(target, { ...options, backupPath, run })).toThrow(
    /Backup already exists/u,
  );
  expect(lstatSync(backupPath).ino).toBe(backup.ino);
  expect(readFileSync(backupPath, "utf8")).toBe("unsigned");
  expect(readdirSync(directory).toSorted()).toEqual(["backup", "executor"]);
});

it("can verify an existing binary without modifying it", ({ onTestFinished }) => {
  const { target, assertOriginal } = fixture(onTestFinished);
  const summary = verifyMacosBinary(target, {
    platform: "darwin",
    run: (command, args) => {
      expect(command).toBe("/usr/bin/codesign");
      expect(args[0]).toMatch(/^(--verify|-dv)$/u);
      expect(args.slice(-2)).toEqual(["--", target]);
      return args[0] === "-dv" ? signedOutput : success;
    },
  });
  expect(summary).toMatchObject({ targetPath: target, identifier, authority: developer.name });
  assertOriginal();
});

it("rejects a non-Developer-ID signature in verify-only mode", ({ onTestFinished }) => {
  const { target, assertOriginal } = fixture(onTestFinished);
  expect(() =>
    verifyMacosBinary(target, {
      platform: "darwin",
      run: (_command, args) =>
        args[0] === "-dv"
          ? { stdout: "", stderr: display.replace(developer.name, development.name) }
          : success,
    }),
  ).toThrow(/Authority must be a Developer ID Application/u);
  assertOriginal();
});
