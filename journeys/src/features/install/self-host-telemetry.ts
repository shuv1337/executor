import type { Feature } from "../../contracts/feature.ts";
import { reach } from "../../implementation/build.ts";

export const feature: Feature = {
  id: "install.self-host-telemetry",
  title: "Manage self-host telemetry",
  summary: "Set retention limits and inspect app worker retirement attempts in the server log.",
  reaches: [
    reach("cli", [
      "Set EXECUTOR_TELEMETRY_MAX_STORE_MB and EXECUTOR_TELEMETRY_RETENTION_HOURS in the server environment",
      "Start the self-hosted server",
      "Inspect the server log with docker logs",
    ]),
  ],
  behaviors: [
    {
      id: "uses-configured-limits",
      outcome: "works",
      observed:
        "The collector uses the configured size and retention limits, with defaults for unset or empty values.",
      proof: "The collector reports those limits in its ingest status.",
    },
    {
      id: "invalid-limits-refused",
      outcome: "refuses",
      observed: "The server refuses to start with an invalid limit and names the setting to fix.",
      proof:
        "The host exits with the validation error before opening the product volume or persistent log.",
    },
    {
      id: "worker-retirement",
      outcome: "works",
      observed:
        "The server logs how many app workers it tried to retire for idle expiry or capacity, naming each by app and kind with its idle time.",
      proof:
        "Each retirement entry reports the reason, a positive attempt count and up to 64 retired workers by app id, kind and idle seconds, without account or connection ids or a claim of successful shutdown.",
    },
  ],
};
