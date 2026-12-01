/**
 * A product npm registry reached through a URL that carries synthetic credentials in its userinfo
 * and a token in its query, as an operator's private registry URL can. It forwards every request
 * to the suite's registry, except the given path, which redirects there instead so the product
 * sees the response on a different origin.
 *
 * The package installer appends each package's path to the configured URL, so with a query in
 * that URL the path arrives after the token: `/mirror?token=<token>/<package>`. The server reads
 * the package path back from there.
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Config, Effect } from "effect";

export const credentialedRegistry = (redirectPath: string) =>
  Effect.gen(function* () {
    const upstream = (yield* Config.String("E2E_NPM_REGISTRY").pipe(
      Config.withDefault("https://registry.npmjs.org"),
    )).replace(/\/$/, "");
    const user = `synthetic-user-${randomUUID().slice(0, 8)}`;
    const password = `synthetic-password-${randomUUID().slice(0, 8)}`;
    const token = `synthetic-token-${randomUUID().slice(0, 8)}`;
    const tokenPrefix = `/mirror?token=${token}`;
    const server = yield* Effect.acquireRelease(
      Effect.callback<ReturnType<typeof createServer>>((resume) => {
        const server = createServer((request, response) => {
          const url = request.url ?? "/";
          const path = url.startsWith(tokenPrefix) ? url.slice(tokenPrefix.length) || "/" : url;
          if (path === redirectPath) {
            response.writeHead(302, { location: `${upstream}${path}` });
            response.end();
            return;
          }
          fetch(`${upstream}${path}`).then(
            (reply) =>
              reply.arrayBuffer().then((bytes) => {
                response.writeHead(reply.status, {
                  "content-type": reply.headers.get("content-type") ?? "application/octet-stream",
                });
                response.end(Buffer.from(bytes));
              }),
            () => {
              response.writeHead(502);
              response.end();
            },
          );
        });
        server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
      }),
<<<<<<< HEAD
      (server) =>
        Effect.callback<void>((resume) => {
          server.close(() => resume(Effect.void));
        }),
    );
    const address = server.address();
    if (address === null || typeof address === "string")
      return yield* Effect.die("The credentialed registry has no port");
    const host = `127.0.0.1:${address.port}`;
    return {
      url: `http://${user}:${password}@${host}/mirror?token=${token}`,
      /** The registry's host and path, which a failure may show. */
      location: `http://${host}/mirror`,
      secrets: [user, password, token],
    };
  });
=======
  );
  const address = server.address();
  if (address === null || typeof address === "string")
    return yield* Effect.die("The credentialed registry has no port");
  const host = `127.0.0.1:${address.port}`;
  return {
    url: `http://${user}:${password}@${host}/mirror?token=${token}`,
    location: `http://${host}/mirror`,
    secrets: [user, password, token],
  };
});
>>>>>>> 3cecd7141d0a84a485ef2ea5db8eebeabc8c4a53
