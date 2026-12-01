<<<<<<< HEAD
/** Self-host storage configuration shared by the database, retained builds and diagnostics. */
import { AppUiBaseUrl, AppUiHostFormat } from "@executor-js/hosted-server/app-ui/contracts";
import { OrganizationSlug } from "@executor-js/hosted-server/organization";
=======
import { AppUiBaseUrl } from "@executor-js/hosted-server/app-ui/contracts";
>>>>>>> 3cecd7141d0a84a485ef2ea5db8eebeabc8c4a53
import { Config, Effect, Option, Schema } from "effect";

export const dataDirectory = Config.NonEmptyString("EXECUTOR_DATA_DIR").pipe(
  Config.withDefault(".local/hosted"),
);

export const appUiBaseUrl = (dashboardOrigin: string) =>
  Effect.gen(function* () {
    const configured = yield* Config.String("EXECUTOR_APP_UI_BASE_URL").pipe(Config.option);
    if (Option.isSome(configured))
      return yield* Schema.decodeUnknownEffect(AppUiBaseUrl)(configured.value);
    const dashboard = new URL(dashboardOrigin);
    if (dashboard.hostname !== "localhost" && dashboard.hostname !== "127.0.0.1") return undefined;
    dashboard.hostname = "localhost";
    return yield* Schema.decodeUnknownEffect(AppUiBaseUrl)(dashboard.origin);
  });

<<<<<<< HEAD
/** `nested` (default) needs a two-level wildcard certificate; `flat` fits a single `*.<base>` certificate. */
export const appUiHostFormat = Config.schema(AppUiHostFormat, "EXECUTOR_APP_UI_HOST_FORMAT").pipe(
  Config.withDefault("nested" as const),
);

/** Apps of this one organization live directly under the base as `<app>.<base>`; others keep the format's shape. */
export const appUiDefaultOrganization = Config.schema(
  OrganizationSlug,
  "EXECUTOR_APP_UI_DEFAULT_ORGANIZATION",
).pipe(Config.option);

/**
 * App isolates reach only public addresses, the same as Executor Cloud. Requests for the
 * dashboard origin reach the product without the network, so the bundled Executor app does not
 * need this. Operators opt in to let app code reach other private destinations.
 */
=======
>>>>>>> 3cecd7141d0a84a485ef2ea5db8eebeabc8c4a53
export const allowPrivateAppFetch = Config.Boolean("EXECUTOR_APPS_ALLOW_PRIVATE_FETCH").pipe(
  Config.withDefault(false),
);

export const npmRegistry = Config.String("EXECUTOR_NPM_REGISTRY").pipe(Config.option);

export class SelfHostSettingInvalid extends Schema.TaggedError<SelfHostSettingInvalid>()(
  "SelfHostSettingInvalid",
  { message: Schema.String },
) {}

const clientCount = (name: string, fallback: number) =>
  Effect.flatMap(Config.String(name).pipe(Config.option), (value) =>
    Option.isNone(value)
      ? Effect.succeed(fallback)
      : /^[1-9][0-9]*$/.test(value.value.trim())
        ? Effect.succeed(Number(value.value.trim()))
        : Effect.fail(
            new SelfHostSettingInvalid({
              message: `${name} must be a whole number of at least 1.`,
            }),
          ),
  );

export interface McpClientLimits {
  readonly total: number;
  readonly perUser: number;
}
export const defaultMcpClientLimits: McpClientLimits = { total: 512, perUser: 256 };
export const mcpClientLimits = Effect.gen(function* () {
  const limits: McpClientLimits = {
    total: yield* clientCount("EXECUTOR_MCP_CLIENTS", defaultMcpClientLimits.total),
    perUser: yield* clientCount("EXECUTOR_MCP_CLIENTS_PER_USER", defaultMcpClientLimits.perUser),
  };
  return limits;
});
