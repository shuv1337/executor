import type { Feature } from "../../contracts/feature.ts";
import { reach } from "../../implementation/build.ts";

export const feature: Feature = {
  id: "install.self-host-telemetry",
  title: "Set self-host telemetry limits",
  summary: "Choose how much telemetry a self-hosted server keeps and for how long.",
  reaches: [
    reach("cli", [
      "Set EXECUTOR_TELEMETRY_MAX_STORE_MB and EXECUTOR_TELEMETRY_RETENTION_HOURS in the server environment",
      "Start the self-hosted server",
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
  ],
};
