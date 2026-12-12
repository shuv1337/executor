import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { startAppsHost } from "../src/node/host-process.ts";

const copyWithoutWorkflowEngine = `
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
export default class extends WorkerEntrypoint {
  async describe() {
    return {
      contractVersion: 1, appsVersion: "2.0.0", effectVersion: "4.1.6", mcp: null, accounts: [],
      settings: [], scheduledJobs: [], unknownReason: null, startFailure: null, publicPaths: [],
      http: { firstResponseMs: null },
    };
  }
}
export class App extends DurableObject {
  async build() { return this.env.EXECUTOR_APP_BUILD; }
  async status() {
    return {
      inFlight: false, openCalls: 0, reasons: [], next: null, askAgainAt: null, failure: null,
      parked: [], databaseBytes: 10, isolate: "cancel-wiring", build: await this.build(),
    };
  }
  async migrate() { return { applied: [], unknown: [] }; }
  async wake() { return { status: await this.status(), batch: null, events: [] }; }
  async settle() { return this.wake(); }
  async cleanup() { return this.wake(); }
  async eventsTaken() {}
  async fetch(request) {
    const accounts = this.env.EXECUTOR.accounts;
    const run = { kind: "workflow", workflow: "Probe", executionId: new URL(request.url).searchParams.get("id") };
    if (request.method === "POST") {
      const { invocation } = JSON.parse(request.headers.get("x-executor-call"));
      return Response.json(await accounts.bindWorkflow(run, invocation));
    }
    const begun = await accounts.beginRun(run, null);
    if (!begun.ok) return Response.json(begun);
    await accounts.endRun(begun.value.invocation);
    return Response.json({ ok: true, value: null });
  }
  async cancelRun(run) {
    return run.executionId === "two"
      ? { ok: false, error: { reason: "RunEnded", message: "Already ended." } }
      : { ok: true, value: null };
  }
  async rerunRun(run, call) {
    return this.env.EXECUTOR.accounts.bindWorkflow(run, call.invocation);
  }
}
`;

it.live(
  "records closes only an accepted workflow cancellation and rerun reopens that binding",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "cancel-wiring-" });
      const host = yield* startAppsHost({ directory }).pipe(Effect.orDie);
      const app = "app_cancel_wiring";
      const build = "bld_cancel_wiring";
      const url = "https://cancel-wiring.invalid";
      yield* host.storeBuild(build, {
        mainModule: "copy.js",
        modules: { "copy.js": copyWithoutWorkflowEngine },
        url,
        vendor: null,
      });
      yield* host.deploy(app, build, "organization:org-cancel-wiring");
      yield* host.deployed(app, build);
      const request = (id: string, method: "POST" | "GET") =>
        host
          .call(app, new Request(`${url}/?id=${id}`, { method }), {
            user: { id: "user" },
            organization: { id: "org-cancel-wiring" },
          })
          .pipe(Effect.flatMap((response) => Effect.promise(() => response.json())));
      const ok = { ok: true, value: null };
      for (const id of ["one", "two"]) {
        expect(yield* request(id, "POST")).toEqual(ok);
        expect(yield* request(id, "GET")).toEqual(ok);
      }
      const run = "workflow:Probe:one";
      expect(yield* host.records(app, { op: "cancel", run })).toEqual(ok);
      expect(yield* request("one", "GET"), "accepted cancel closes the binding").toEqual({
        ok: false,
        error: { reason: "Unavailable", message: "Workflow run has no active host binding." },
      });
      expect(yield* host.records(app, { op: "cancel", run: "workflow:Probe:two" })).toEqual({
        ok: false,
        error: { reason: "RunEnded", message: "Already ended." },
      });
      expect(yield* request("two", "GET"), "refused cancel keeps the binding").toEqual(ok);
      expect(yield* host.records(app, { op: "rerun", run })).toEqual(ok);
      expect(yield* request("one", "GET"), "rerun reopens the binding").toEqual(ok);
    }).pipe(Effect.provide(NodeServices.layer)),
);
