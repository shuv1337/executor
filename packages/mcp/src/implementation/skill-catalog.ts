import { Cause, Clock, Effect, Exit, Option, Predicate, Schema, Semaphore } from "effect";
import { McpSchema, McpServer } from "effect/ai";
import {
  AccountRequired,
  AppSkillName,
  AppSlug,
  makeHandoff,
  SourceFilePath,
  type App,
  type AppId,
  type AppSkillBundle,
  type Handoff,
} from "@executor-js/sdk/core";
import type { McpBackend, SkillBundleOptions } from "../contracts/backend.ts";
import { defaultMcpRuntimeLimits } from "../contracts/execute.ts";
import { diagnosticSummary, failureReference, reportFailure } from "./diagnostics.ts";
import { skillAccounts } from "./skills.ts";

const scheme = "skill://";

export const skillListingMillis = 5_000;
const skillLoadMillis = 60_000;
const listingLoads = defaultMcpRuntimeLimits.discoveryConcurrency;

type ListedApp = Pick<App, "id" | "name" | "slug" | "activeVersion">;
type Skill = AppSkillBundle["skills"][number];

const skillUri = (app: ListedApp, skill: Skill) => `${scheme}${app.slug}/${skill.name}/SKILL.md`;
const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
const toOptions = (app: ListedApp, skill: Skill): McpServer.SkillOptions => ({
  uri: skillUri(app, skill),
  files: Object.fromEntries(skill.files.map((file) => [encodePath(file.path), file.content])) as {
    "SKILL.md": string;
  } & Record<string, string>,
});

const parse = (uri: string) => {
  if (!uri.startsWith(scheme)) return undefined;
  const [slug, name, ...rest] = uri.slice(scheme.length).split("/");
  const segments = Option.liftThrowable(() => rest.map(decodeURIComponent))();
  if (Option.isNone(segments)) return undefined;
  const file = segments.value.join("/");
  if (segments.value.some((segment) => segment.includes("/"))) return undefined;
  if (!Schema.is(AppSlug)(slug) || !Schema.is(AppSkillName)(name)) return undefined;
  if (!Schema.is(SourceFilePath)(file)) return undefined;
  return { slug, name, file };
};

const bySlug = (apps: ReadonlyArray<ListedApp>) => {
  const counts = new Map<string, number>();
  for (const app of apps) counts.set(app.slug, (counts.get(app.slug) ?? 0) + 1);
  return apps.filter((app) => counts.get(app.slug) === 1);
};

const leftOut = (error: Error) =>
  Effect.logWarning("Left an app's skills out of the MCP Skills extension").pipe(
    Effect.annotateLogs({ error: error.name }),
  );

export interface SkillLoads {
  readonly turns: Semaphore.Semaphore;
  readonly missed: Set<string>;
  running: number;
}
export const makeSkillLoads = Effect.map(Semaphore.make(listingLoads), (turns): SkillLoads => ({
  turns,
  missed: new Set<string>(),
  running: 0,
}));
export const runningSkillLoads = (loads: SkillLoads) => loads.running;

const loadKey = (app: ListedApp) => JSON.stringify([app.id, app.activeVersion]);

interface ListingLoad {
  readonly until: number;
  readonly permissions: string;
  readonly listed: Handoff<ReadonlyArray<McpServer.CheckedSkill>>;
}

export const skillCatalog = <E extends Error>(
  backend: McpBackend<E>,
  caller: Effect.Effect<string>,
  permissions: Effect.Effect<string>,
  loads: SkillLoads,
): McpServer.SkillCatalog => {
  const loading = new Map<string, ListingLoad>();
  const apps = backend
    .listApps()
    .pipe(Effect.map((apps) => bySlug(apps).filter((app) => app.activeVersion !== null)));
  const bundle = (app: ListedApp, options?: SkillBundleOptions) =>
    skillAccounts(backend, app, app.activeVersion, options?.listedTogether !== undefined).pipe(
      Effect.flatMap((accounts) =>
        backend.bundleSkills(
          {
            app: app.id,
            accounts,
            ...(app.activeVersion === null ? {} : { version: app.activeVersion }),
          },
          options,
        ),
      ),
    );
  const listingLoad = (
    caller: string,
    permissions: string,
    app: ListedApp,
    listedTogether: Array<AppId>,
    starts: Array<() => void>,
  ) =>
    Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const appKey = loadKey(app);
      const key = JSON.stringify([caller, app.id, app.activeVersion]);
      const now = yield* Clock.currentTimeMillis;
      const running = loading.get(key);
      if (running?.permissions === permissions && now < running.until) return running.listed;
      // external: a Workers request resumed by another request's fiber runs in that request's I/O
      // context, so listings share a running load through a native promise.
      const mark: ListingLoad = {
        until: now + skillLoadMillis,
        permissions,
        listed: makeHandoff(),
      };
      let admittedAt: number | undefined;
      const load = loads.turns
        .withPermits(1)(
          Effect.flatMap(Clock.currentTimeMillis, (startedAt) => {
            admittedAt = startedAt;
            loads.missed.delete(appKey);
            return bundle(app, { refreshStale: false, listedTogether }).pipe(
              Effect.flatMap(({ skills }) =>
                Effect.forEach(skills, (skill) => McpServer.checkSkill(toOptions(app, skill))),
              ),
              Effect.map((checked) => checked.filter(Predicate.isNotUndefined)),
            );
          }),
        )
        .pipe(
          Effect.timeoutOption(skillLoadMillis),
          Effect.flatMap((listed) => {
            if (listed._tag === "Some") return Effect.succeed(listed.value);
            return Effect.map(Clock.currentTimeMillis, (endedAt) => {
              const hadFullTurn =
                admittedAt !== undefined && endedAt - admittedAt >= skillLoadMillis / 2;
              if (!hadFullTurn) loads.missed.add(appKey);
              return [];
            });
          }),
          Effect.catchIf(Schema.is(AccountRequired), () => Effect.succeed([])),
          Effect.catch((error) => leftOut(error).pipe(Effect.as([]))),
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              if (admittedAt === undefined) loads.missed.add(appKey);
              if (loading.get(key) === mark) loading.delete(key);
              yield* mark.listed.settle(Exit.isSuccess(exit) ? exit.value : []);
              if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause))
                yield* Effect.logWarning("An MCP skill listing load failed unexpectedly");
            }),
          ),
        );
      loading.set(key, mark);
      listedTogether.push(app.id);
      starts.push(() => {
        loads.running += 1;
        Effect.runForkWith(context)(
          load.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                loads.running -= 1;
              }),
            ),
          ),
        );
      });
      return mark.listed;
    });
  const admissionOrder = (apps: ReadonlyArray<ListedApp>) => {
    const current = new Set(apps.map(loadKey));
    for (const key of loads.missed) if (!current.has(key)) loads.missed.delete(key);
    const missed = new Map([...loads.missed].map((key, index) => [key, index]));
    return apps
      .map((app, index) => ({ app, index, rank: missed.get(loadKey(app)) ?? missed.size }))
      .sort((a, b) => a.rank - b.rank);
  };
  const appBySlug = (slug: string) =>
    apps.pipe(Effect.map((apps) => apps.find((app) => app.slug === slug)));
  const skillAt = (uri: string) =>
    Effect.gen(function* () {
      const address = parse(uri);
      if (address === undefined) return undefined;
      const app = yield* appBySlug(address.slug);
      if (app === undefined) return undefined;
      const { skills } = yield* bundle(app);
      const skill = skills.find((skill) => skill.name === address.name);
      return skill === undefined ? undefined : { app, skill, file: address.file };
    });
  return {
    list: Effect.all([
      caller,
      permissions,
      apps,
      backend.discoveryAuthority?.() ?? Effect.succeed(undefined),
    ]).pipe(
      Effect.flatMap(([caller, permissions, apps, authority]) => {
        const listedTogether: Array<AppId> = [];
        const starts: Array<() => void> = [];
        return Effect.forEach(admissionOrder(apps), ({ app, index }) =>
          Effect.map(
            listingLoad(
              caller,
              JSON.stringify([permissions, authority]),
              app,
              listedTogether,
              starts,
            ),
            (load) => ({ load, index }),
          ),
        ).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              for (const start of starts) start();
            }),
          ),
          Effect.map((started) =>
            started.sort((a, b) => a.index - b.index).map(({ load }) => load),
          ),
          Effect.uninterruptible,
        );
      }),
      Effect.flatMap((loads) =>
        Effect.forEach(loads, (load) => load.await.pipe(Effect.timeoutOption(skillListingMillis)), {
          concurrency: "unbounded",
        }),
      ),
      Effect.tap((answers) =>
        Effect.annotateCurrentSpan({
          "executor.skills.apps": answers.length,
          "executor.skills.apps.still_loading": answers.filter(Option.isNone).length,
        }),
      ),
      Effect.map((answers) => answers.flatMap(Option.getOrElse(() => []))),
      Effect.catch((error) => leftOut(error).pipe(Effect.as([]))),
      Effect.withSpan("mcp.skills.extension.list"),
    ),
    get: (uri) =>
      (parse(uri)?.file === "SKILL.md" ? skillAt(uri) : Effect.succeed(undefined)).pipe(
        Effect.map((found) =>
          found === undefined || found.file !== "SKILL.md"
            ? undefined
            : toOptions(found.app, found.skill),
        ),
        Effect.catchIf(Schema.is(AccountRequired), () => Effect.succeed(undefined)),
        Effect.catch((error) => leftOut(error).pipe(Effect.as(undefined))),
        Effect.withSpan("mcp.skills.extension.get"),
      ),
    read: (uri) =>
      skillAt(uri).pipe(
        Effect.map((found) => found?.skill.files.find((file) => file.path === found.file)?.content),
        Effect.catchIf(Schema.is(AccountRequired), () => Effect.succeed(undefined)),
        Effect.catch((error) =>
          reportFailure(error).pipe(
            Effect.andThen(failureReference),
            Effect.flatMap((reference) =>
              Effect.fail(
                new McpSchema.InternalError({
                  message: diagnosticSummary(error, { operation: "discover", reference }),
                }),
              ),
            ),
          ),
        ),
        Effect.withSpan("mcp.skills.extension.read"),
      ),
  };
};
