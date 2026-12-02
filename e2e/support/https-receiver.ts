import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { Effect, FileSystem, Layer } from "effect";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { createServer } from "node:https";

export interface DeliveredRequest {
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export const httpsReceiver = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "executor-https-receiver-" });
    const certificate = `${directory}/cert.pem`;
    const key = `${directory}/key.pem`;
    yield* processes.string(
      ChildProcess.make(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          key,
          "-out",
          certificate,
          "-days",
          "1",
          "-subj",
          `/CN=${name}`,
          "-addext",
          `subjectAltName=DNS:${name}`,
        ],
        { stderr: "pipe" },
      ),
    );
    const tls = { key: yield* fs.readFileString(key), cert: yield* fs.readFileString(certificate) };
    const delivered: DeliveredRequest[] = [];
    const routes = HttpRouter.add(
      "*",
      "/*",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
        const headers: Record<string, string> = { ...request.headers };
        delivered.push({ path: request.url, headers, body });
        return yield* HttpServerResponse.json({ headers });
      }),
    );
    const listener = yield* Effect.sync(() => createServer(tls));
    const services = yield* Layer.build(
      HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
        Layer.provideMerge(NodeHttpServer.layer(() => listener, { host: "0.0.0.0", port: 0 })),
      ),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => listener.closeAllConnections()));
    const server = yield* HttpServer.HttpServer.pipe(Effect.provideContext(services));
    if (!("port" in server.address)) return yield* Effect.die("The receiver needs a TCP listener");
    return {
      certificate,
      port: server.address.port,
      delivered: Effect.sync(() => [...delivered]),
    };
  });
