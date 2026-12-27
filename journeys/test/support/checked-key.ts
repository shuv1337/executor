const index = `import { Accounts, Provider } from "apps"
import { Effect, Layer, Redacted, Schema } from "effect"
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai"

const Notes = Provider.apiKey({
  name: "Notes service",
  label: "API key",
  hosts: ["notes.example.com"],
  check: (account) =>
    Effect.flatMap(account.credential, (credential) =>
      // The check before saving has no account yet: only a saved account is refused.
      account.id === undefined
        ? Effect.succeed({ displayName: "Notes member" })
        : Provider.fail("unauthorized", "The service says " + Redacted.value(credential.token) + " is revoked."),
    ),
})

export const accounts = Accounts.declare({ user: { notes: Notes } })

const Noop = Tool.make("noop", { success: Schema.String }).annotate(Tool.Readonly, true)
const Tools = Toolkit.make(Noop)

export const app = McpServer.toolkit(Tools).pipe(
  Layer.provide(Tools.toLayer({ noop: () => Effect.succeed("ok") })),
  Layer.provide(McpServer.layerHttpRequestScoped({
    name: "checked-key",
    version: "1.0.0",
    path: "/mcp",
    protocols: [McpProtocol.v2026_07_28],
  })),
)
`;

export const checkedKeyFiles = {
  "index.ts": index,
  "package.json": `${JSON.stringify(
    {
      name: "checked-key",
      private: true,
      type: "module",
      dependencies: { apps: "2.0.0-next.4", effect: "4.1.6" },
    },
    null,
    2,
  )}\n`,
};

export const revokedMessage = "The service refused the account's credential.";
