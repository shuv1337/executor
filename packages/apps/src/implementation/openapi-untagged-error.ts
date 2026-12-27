/**
 * The message of an untagged error response its app opted into. Only the properties the app
 * selected and the response schema declares are read from a body that already matched that
 * schema; every other property, the headers and the raw text never enter the message.
 */
import { Option, Schema } from "effect";
import { ApiErrorResponse, maxApiErrorMessageLength } from "../contracts/api-response-error.ts";
import {
  maxOpenapiUntaggedErrorFieldLength,
  type OpenapiErrorResponse,
} from "../contracts/openapi.ts";
import type { JsonObject } from "../contracts/schema.ts";
import { replaceSecrets } from "./secret-text.ts";
import { boundStated } from "./upstream-error.ts";

/** Which properties of a matching body an untagged error's message is made of. */
export type UntaggedErrorSelection = Extract<
  OpenapiErrorResponse["message"],
  { readonly source: "selected" }
>;

const statedMessage = Schema.decodeUnknownOption(ApiErrorResponse.fields.message);
const isObject = (value: Schema.Json): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The body's message, then each selected property that is present as `name: <JSON>` on a line of
 * its own, with the account's secrets replaced. Each property's JSON and the whole message are
 * bounded. Undefined when the body is not an object or its message is not non-empty bounded text,
 * so the call keeps the generic failure.
 */
export const untaggedErrorMessage = (
  body: Schema.Json,
  selection: UntaggedErrorSelection,
  secrets: readonly string[],
): string | undefined => {
  if (!isObject(body)) return undefined;
  const own = (name: string) => (Object.hasOwn(body, name) ? body[name] : undefined);
  const message = statedMessage(own(selection.property));
  if (Option.isNone(message)) return undefined;
  const lines = [replaceSecrets(message.value, secrets)];
  for (const name of selection.fields) {
    const value = own(name);
    if (value === undefined || value === null) continue;
    lines.push(
      `${name}: ${boundStated(
        replaceSecrets(JSON.stringify(value), secrets),
        maxOpenapiUntaggedErrorFieldLength,
      )}`,
    );
  }
  return boundStated(lines.join("\n"), maxApiErrorMessageLength);
};
