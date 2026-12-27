import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "apps-openapi-untagged-errors",
  kind: "surface",
  surfaces: ["local-api"],
  tests: {
    "off-by-default": {
      title:
        "an untagged 422 that matches its declared schema stays the generic failure, with none of its text, when the app does not opt in",
      verifies: ["tools.find-and-call/openapi-untagged-error", "http local POST /v1/tools/call"],
    },
    "selected-fields": {
      title:
        "an opted-in 422 declared through a local response reference returns its message and the selected declared field, without the fields the schema does not declare",
      verifies: ["tools.find-and-call/openapi-untagged-error", "http local POST /v1/tools/call"],
    },
    "schema-mismatch": {
      title:
        "an opted-in 422 whose body does not match its declared schema stays the generic failure, with none of its text",
      verifies: ["tools.find-and-call/openapi-untagged-error", "http local POST /v1/tools/call"],
    },
    "account-secrets": {
      title:
        "an opted-in 422 that repeats the calling account's credentials, one of them five characters long, returns its message and selected field with both replaced",
      verifies: ["tools.find-and-call/openapi-untagged-error", "http local POST /v1/tools/call"],
    },
    "media-type": {
      title:
        "an opted-in 422 is read only against the schema declared for its own media type, and stays the generic failure when it does not match that one",
      verifies: ["tools.find-and-call/openapi-untagged-error", "http local POST /v1/tools/call"],
    },
    "refused-detail": {
      title:
        "an opted-in 403 whose body does not match its declared schema is refused with none of its text",
      verifies: ["tools.find-and-call/openapi-untagged-error", "http local POST /v1/tools/call"],
    },
    "status-mismatch": {
      title:
        "a 400 with the same declared schema stays the generic failure when the app opted in to 422 only",
      verifies: ["tools.find-and-call/openapi-untagged-error", "http local POST /v1/tools/call"],
    },
  },
} as const satisfies TestFile;
