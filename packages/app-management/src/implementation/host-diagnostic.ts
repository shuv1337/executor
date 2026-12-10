import { Option, Schema } from "effect";

export const diagnosticLength = 500;
export const answerLimit = 65_536;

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

const htmlTitle = (body: string) => {
  const open = /<title\b/giu;
  if (open.exec(body) === null) return undefined;
  const start = body.indexOf(">", open.lastIndex);
  if (start < 0) return undefined;
  const close = /<\/title\b/giu;
  close.lastIndex = start;
  const end = close.exec(body);
  return end === null ? undefined : body.slice(start + 1, end.index);
};

const statedIn = (body: string, contentType: string) => {
  if (/json/iu.test(contentType) || /^\s*[[{]/u.test(body)) {
    const json = decodeJson(body);
    if (Option.isNone(json)) return undefined;
    for (const shape of shapes) {
      const found = shape(json.value);
      if (Option.isSome(found)) return found.value;
    }
    return undefined;
  }
  if (/html/iu.test(contentType) || /^\s*</u.test(body)) return htmlTitle(body);
  return body;
};

const terminalEscapes =
  // eslint-disable-next-line no-control-regex -- matches terminal control bytes on purpose
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/gu;
const unprintable = /[\p{Cc}\p{Cf}]/gu;
const headerLines =
  /\b(Set-Cookie|Cookie|Proxy-Authorization|Authorization|X-Api-Key)([ \t]*:)(?![ \t]*<redacted>)[^\r\n]*/giu;
const tokenFields =
  /\b(access_token|refresh_token|id_token|client_secret|api[_-]?key|password)("?[ \t]*[:=][ \t]*"?)[^\s"&,;}]+/giu;
const credentials = /\b(Bearer|Basic)\s+[\w.~+/=-]+/giu;
const jwt = /\beyJ[\w-]*\.[\w-]*\.[\w-]*/gu;

const withoutSecrets = (text: string, secrets: ReadonlyArray<string>) =>
  secrets
    .filter((secret) => secret !== "")
    .reduce((redacted, secret) => redacted.replaceAll(secret, "<redacted>"), text);

const redact = (text: string, secrets: ReadonlyArray<string>) =>
  withoutSecrets(text, secrets)
    .replace(headerLines, "$1$2 <redacted>")
    .replace(tokenFields, "$1$2<redacted>")
    .replace(credentials, "$1 <redacted>")
    .replace(jwt, "<redacted>");

export const cleanHostText = (
  text: string,
  secrets: ReadonlyArray<string>,
  limit = diagnosticLength,
): string | undefined => {
  const printable = redact(text, secrets)
    .replace(terminalEscapes, "")
    .replace(/\s+/gu, " ")
    .replace(unprintable, "")
    .replace(/ {2,}/gu, " ")
    .trim();
  const redacted = redact(printable, secrets);
  if (redacted === "") return undefined;
  const characters = Array.from(redacted);
  return characters.length <= limit ? redacted : `${characters.slice(0, limit - 1).join("")}…`;
};

export const hostDiagnostic = (
  body: string,
  options: { readonly contentType?: string; readonly secrets?: ReadonlyArray<string> } = {},
): string | undefined => {
  const secrets = options.secrets ?? [];
  const stated = statedIn(withoutSecrets(body, secrets), options.contentType ?? "");
  return stated === undefined ? undefined : cleanHostText(stated, secrets);
};

const readWithin = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  chunks: Array<Uint8Array>,
  size: number,
): Promise<Uint8Array<ArrayBuffer> | undefined> => {
  const { done, value } = await reader.read();
  if (done) return Buffer.concat(chunks);
  if (size + value.byteLength > answerLimit) {
    await reader.cancel();
    return undefined;
  }
  chunks.push(value);
  return readWithin(reader, chunks, size + value.byteLength);
};

export const readAnswer = (body: ReadableStream<Uint8Array> | null) =>
  body === null
    ? Promise.resolve(new Uint8Array())
    : readWithin(body.getReader(), [], 0).catch(() => undefined);
