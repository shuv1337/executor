import type { Feature } from "../../contracts/feature.ts";
import { hostedApi, http, orgApi, reach } from "../../implementation/build.ts";

export const feature: Feature = {
  id: "publishing.signed-packages",
  title: "Signed package API availability",
  summary:
    "Signed package operations report that the registry is unavailable. Cloud keeps serving existing app listings through its legacy registry.",
  reaches: [
    ...hostedApi(
      ["Call the organization's HTTP API with a token"],
      [
        orgApi("POST", "/apps/:app/package-versions"),
        orgApi("POST", "/app-packages/labels"),
        orgApi("GET", "/app-packages"),
        orgApi("GET", "/app-packages/resolve"),
        orgApi("GET", "/app-packages/bundle"),
        orgApi("GET", "/app-packages/publisher"),
        orgApi("POST", "/app-packages/publisher/domain"),
        orgApi("DELETE", "/app-packages/publisher/domain"),
      ],
    ),
    reach(
      "local-api",
      ["Call the local HTTP API with the server's API key"],
      [
        http("POST", "/api/apps/:app/package-versions"),
        http("POST", "/api/app-packages/labels"),
        http("GET", "/api/app-packages"),
        http("GET", "/api/app-packages/resolve"),
        http("GET", "/api/app-packages/bundle"),
        http("GET", "/api/app-packages/publisher"),
        http("POST", "/api/app-packages/publisher/domain"),
        http("DELETE", "/api/app-packages/publisher/domain"),
      ],
    ),
  ],
  behaviors: [
    {
      id: "no-package-registry",
      outcome: "refuses",
      observed: "Signed package operations say this Executor does not host a package registry.",
      proof: "The organization API refuses package listing and publisher identity requests.",
      surfaces: ["cloud-api", "local-api", "self-host-api"],
    },
  ],
};
