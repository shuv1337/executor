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

const withoutComments = (body: string) => {
  const [head = "", ...rest] = body.split("<!--");
  return (
    head +
    rest
      .map((part) => {
        const end = part.indexOf("-->");
        return end < 0 ? "" : part.slice(end + 3);
      })
      .join("")
  );
};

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
  const json = decodeJson(body);
  if (Option.isSome(json)) {
    for (const shape of shapes) {
      const found = shape(json.value);
      if (Option.isSome(found)) return found.value;
    }
    return undefined;
  }
  if (/html/iu.test(contentType) || /^\s*</u.test(body)) return htmlTitle(withoutComments(body));
  return body;
};

const terminalEscapes =
  // eslint-disable-next-line no-control-regex -- matches terminal control bytes on purpose
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/gu;
const unprintable = /[\p{Cc}\p{Cf}]/gu;
const headerLines =
  /\b(Set-Cookie|Cookie|Proxy-Authorization|Authorization|X-Api-Key)[^\S\r\n]*:[^\r\n]*/giu;
const quoted = String.raw`"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'`;
const tokenFields = new RegExp(
  String.raw`\b(access_token|refresh_token|id_token|client_secret|api[_-]?key|password)("?[^\S\r\n]*[:=][^\S\r\n]*)(${quoted}|[^\r\n]*)`,
  "giu",
);
const wholeQuote = new RegExp(`^(?:${quoted})$`, "u");
const unredactable = "<unredactable>";
const credentials = /\b(Bearer|Basic)\s+[\w.~+/=-]+/giu;
const jwt = /\beyJ[\w-]*\.[\w-]*\.[\w-]*/gu;

const withoutSecrets = (text: string, secrets: ReadonlyArray<string>) =>
  secrets
    .filter((secret) => secret !== "")
    .reduce((redacted, secret) => redacted.replaceAll(secret, "<redacted>"), text);

const redact = (text: string, secrets: ReadonlyArray<string>) =>
  withoutSecrets(text, secrets)
    .replace(headerLines, "$1: <redacted>")
    .replace(tokenFields, (_, name: string, separator: string, value: string) =>
      /^["']/u.test(value) && !wholeQuote.test(value)
        ? unredactable
        : `${name}${separator}<redacted>`,
    )
    .replace(credentials, "$1 <redacted>")
    .replace(jwt, "<redacted>");

const entities: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

const percentEncoded =
  /%[0-7][0-9a-f]|%c[2-9a-f]%[89ab][0-9a-f]|%d[0-9a-f]%[89ab][0-9a-f]|%e[0-9a-f](?:%[89ab][0-9a-f]){2}|%f[0-4](?:%[89ab][0-9a-f]){3}/giu;

const decodePercent = (encoded: string) => {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
};

const probe = (text: string) => {
  const decoded = text.replace(percentEncoded, decodePercent);
  let ambiguous = /%[0-9a-f]{2}|\\u[0-9a-f]{4}/iu.test(decoded);
  const form = decoded
    .replace(
      /&(?:#(\d+);?|#x([0-9a-f]+);?|([a-z][a-z0-9]*);)/giu,
      (_whole: string, ...found: Array<string>) => {
        const [decimal, hex, name] = found;
        const code =
          decimal !== undefined
            ? Number.parseInt(decimal, 10)
            : hex !== undefined
              ? Number.parseInt(hex, 16)
              : undefined;
        const named = name?.toLowerCase() ?? "";
        if (code === undefined) {
          if (Object.hasOwn(entities, named)) return entities[named] ?? "";
          ambiguous = true;
          return "";
        }
        return code <= 0x10ffff ? String.fromCodePoint(code) : "";
      },
    )
    .replace(/[\s\p{Cc}\p{Cf}\p{Z}\p{Mn}]/gu, "");
  return { form, ambiguous };
};

const recoverable = (text: string, secrets: ReadonlyArray<string>) => {
  const probed = probe(text);
  return secrets.some((secret) => {
    if (secret === "") return false;
    if (probed.ambiguous) return true;
    const { form } = probe(secret);
    if (form !== "" && probed.form.includes(form)) return true;
    const bytes = Buffer.from(secret);
    return (
      probed.form.includes(bytes.toString("base64url")) ||
      probed.form.includes(bytes.toString("base64").replace(/=+$/u, ""))
    );
  });
};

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
  if (redacted === "" || redacted.includes(unredactable) || recoverable(redacted, secrets))
    return undefined;
  const characters = Array.from(redacted);
  return characters.length <= limit ? redacted : `${characters.slice(0, limit - 1).join("")}…`;
};

export const hostDiagnostic = (
  body: string,
  options: { readonly contentType?: string; readonly secrets?: ReadonlyArray<string> } = {},
): string | undefined => {
  const secrets = options.secrets ?? [];
  const stated = statedIn(body, options.contentType ?? "");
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

const presentationKeys = new Set(["_tag", "message", "recovery"]);

const isJsonArray = (value: Schema.Json): value is ReadonlyArray<Schema.Json> =>
  Array.isArray(value);

export const cleanHostJson = (
  value: Schema.Json,
  secrets: ReadonlyArray<string>,
  limit = 4096,
): Schema.Json | undefined => {
  if (typeof value === "string") return value === "" ? "" : cleanHostText(value, secrets, limit);
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (isJsonArray(value)) {
    const cleaned: Array<Schema.Json> = [];
    for (const item of value) {
      const next = cleanHostJson(item, secrets, limit);
      if (next === undefined) return undefined;
      cleaned.push(next);
    }
    return cleaned;
  }
  return cleanHostRecord(value, secrets, limit);
};

export const cleanHostRecord = (
  record: Readonly<Record<string, Schema.Json>>,
  secrets: ReadonlyArray<string>,
  limit = 4096,
): Record<string, Schema.Json> | undefined => {
  const cleaned: Record<string, Schema.Json> = {};
  for (const [key, entry] of Object.entries(record)) {
    const nextKey = key === "" ? "" : cleanHostText(key, secrets, limit);
    if (nextKey === undefined) return undefined;
    const nextValue = cleanHostJson(entry, secrets, limit);
    if (nextValue === undefined) return undefined;
    cleaned[nextKey] = nextValue;
  }
  return cleaned;
};

const TaggedAnswer = Schema.fromJsonString(
  Schema.Struct({
    _tag: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
    message: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
    recovery: Schema.optional(
      Schema.Struct({
        action: Schema.String,
        instructions: Schema.String,
      }),
    ),
  }),
);
const JsonRecordBody = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));

export type StructuredHostAnswerResult =
  | { readonly _tag: "none" }
  | { readonly _tag: "withheld" }
  | {
      readonly _tag: "answer";
      readonly answer: {
        readonly code: string;
        readonly message: string;
        readonly recovery?: { readonly action: string; readonly instructions: string };
        readonly details?: Record<string, Schema.Json>;
      };
    };

export const structuredHostAnswer = (
  body: string,
  secrets: ReadonlyArray<string>,
): StructuredHostAnswerResult => {
  const decoded = Schema.decodeUnknownOption(TaggedAnswer)(body);
  if (Option.isNone(decoded)) return { _tag: "none" };
  const { _tag, message, recovery } = decoded.value;
  const clean = (text: string) => cleanHostText(text, secrets, 4096);
  const code = clean(_tag);
  const stated = clean(message);
  if (code === undefined || stated === undefined) return { _tag: "withheld" };
  let cleanedRecovery: { readonly action: string; readonly instructions: string } | undefined;
  if (recovery !== undefined) {
    const action = recovery.action === "" ? "" : clean(recovery.action);
    const instructions = recovery.instructions === "" ? "" : clean(recovery.instructions);
    if (action === undefined || instructions === undefined) return { _tag: "withheld" };
    cleanedRecovery = { action, instructions };
  }
  const rawRecord = Schema.decodeUnknownOption(JsonRecordBody)(body);
  let cleanedDetails: Record<string, Schema.Json> | undefined;
  if (Option.isSome(rawRecord)) {
    const extra = Object.entries(rawRecord.value).filter(([key]) => !presentationKeys.has(key));
    if (extra.length > 0) {
      const cleaned = cleanHostRecord(Object.fromEntries(extra), secrets, 4096);
      if (cleaned === undefined) return { _tag: "withheld" };
      cleanedDetails = cleaned;
    }
  }
  return {
    _tag: "answer",
    answer: {
      code,
      message: stated,
      ...(cleanedRecovery === undefined ? {} : { recovery: cleanedRecovery }),
      ...(cleanedDetails === undefined ? {} : { details: cleanedDetails }),
    },
  };
};
