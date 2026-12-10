import { Option, Schema } from "effect";

export const diagnosticLength = 500;

const JsonRpcFailure = Schema.Struct({
  error: Schema.Struct({ code: Schema.Number, message: Schema.String }),
});
const TaggedFailure = Schema.Struct({ _tag: Schema.String, message: Schema.String });
const NamedFailure = Schema.Struct({
  error: Schema.Union([Schema.String, Schema.Struct({ message: Schema.String })]),
});
const ProblemDetails = Schema.Struct({
  title: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
});
const MessageOnly = Schema.Struct({ message: Schema.String });

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const shapes: ReadonlyArray<(body: unknown) => Option.Option<string>> = [
  (body) =>
    Option.map(
      Schema.decodeUnknownOption(JsonRpcFailure)(body),
      ({ error }) => `JSON-RPC error ${error.code}: ${error.message}`,
    ),
  (body) =>
    Option.map(
      Schema.decodeUnknownOption(TaggedFailure)(body),
      ({ _tag, message }) => `${_tag}: ${message}`,
    ),
  (body) =>
    Option.map(Schema.decodeUnknownOption(NamedFailure)(body), ({ error }) =>
      typeof error === "string" ? error : error.message,
    ),
  (body) =>
    Option.flatMap(Schema.decodeUnknownOption(ProblemDetails)(body), ({ title, detail }) => {
      const stated = [title, detail].filter((part) => part !== undefined && part.trim() !== "");
      return stated.length === 0 ? Option.none() : Option.some(stated.join(": "));
    }),
  (body) => Option.map(Schema.decodeUnknownOption(MessageOnly)(body), ({ message }) => message),
];

const statedIn = (body: string, contentType: string) => {
  const json = decodeJson(body);
  if (Option.isSome(json)) {
    for (const shape of shapes) {
      const found = shape(json.value);
      if (Option.isSome(found)) return found.value;
    }
    return body;
  }
  if (/html/iu.test(contentType) || /^\s*</u.test(body)) {
    const title = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(body)?.[1];
    return (
      title ?? body.replace(/<(script|style)\b[\s\S]*?<\/\1>/giu, " ").replace(/<[^>]*>/gu, " ")
    );
  }
  return body;
};

const terminalEscapes =
  // eslint-disable-next-line no-control-regex
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/gu;
const unprintable = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
const credentials = /\b(Bearer|Basic)\s+[\w.~+/=-]+/giu;
const jwt = /\beyJ[\w-]*\.[\w-]*\.[\w-]*/gu;

export const hostDiagnostic = (
  body: string,
  options: { readonly contentType?: string; readonly secrets?: ReadonlyArray<string> } = {},
): string | undefined => {
  const printable = statedIn(body, options.contentType ?? "")
    .replace(terminalEscapes, "")
    .replace(unprintable, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const redacted = (options.secrets ?? [])
    .filter((secret) => secret.length >= 8)
    .reduce((text, secret) => text.replaceAll(secret, "<redacted>"), printable)
    .replace(credentials, "$1 <redacted>")
    .replace(jwt, "<redacted>");
  if (redacted === "") return undefined;
  const characters = Array.from(redacted);
  return characters.length <= diagnosticLength
    ? redacted
    : `${characters.slice(0, diagnosticLength - 1).join("")}…`;
};
