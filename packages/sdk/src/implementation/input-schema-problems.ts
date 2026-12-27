import { dereference, validate, type Schema as ValidatorSchema } from "@cfworker/json-schema";
import { maxInputProblems } from "apps/contracts";
import type { Json, JsonObject } from "../contracts/shared.ts";

const maxRecoverySchemaBytes = 64 * 1024;
const maxRecoverySchemaDepth = 24;
const maxRecoverySchemaNodes = 2_048;
const maxRecoverySchemaRefs = 128;
const maxProblemChars = 512;
const maxListedValues = 10;
const maxValuesText = 200;
const maxShapeKeys = 24;
const maxAlternativeKeys = 8;
const maxAlternativesText = 360;

const strippedKeywords = new Set(["format", "pattern", "patternProperties"]);
const rejectedKeywords = new Set([
  "$dynamicRef",
  "$dynamicAnchor",
  "$recursiveRef",
  "$recursiveAnchor",
]);
const schemaMaps = new Set(["$defs", "definitions", "properties", "dependentSchemas"]);
const schemaArrays = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const schemaNodes = new Set([
  "not",
  "if",
  "then",
  "else",
  "items",
  "additionalItems",
  "contains",
  "additionalProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "propertyNames",
]);
const memberKeywords = new Set([...schemaMaps, ...schemaArrays, "dependencies"]);
const containerKeywords = new Set([
  "$ref",
  "properties",
  "additionalProperties",
  "unevaluatedProperties",
  "propertyNames",
  "items",
  "prefixItems",
  "additionalItems",
  "unevaluatedItems",
  "allOf",
  "if",
  "then",
  "else",
  "dependentSchemas",
]);
const numericKeywords = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
  "minContains",
  "maxContains",
]);
const booleanKeywords = new Set(["uniqueItems"]);
const validJsonTypes = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
  "null",
]);

interface ValidatorError {
  readonly keyword: string;
  readonly instanceLocation: string;
  readonly keywordLocation: string;
  readonly error: string;
}

interface SanitizeBudget {
  nodes: number;
  refs: number;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStringArray = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const echoableKey = (key: string): boolean => /^[A-Za-z_$][\w$-]{0,63}$/.test(key);
const schemaKey = (name: string): string =>
  echoableKey(name) ? name : JSON.stringify(name.slice(0, 64));

const segment = (key: string | number): string =>
  typeof key === "number" ? `[${key}]` : echoableKey(key) ? `.${key}` : "[key]";

const renderedPath = (path: ReadonlyArray<string | number>): string =>
  `input${path.map(segment).join("")}`;

const pointerSegments = (pointer: string): string[] =>
  pointer === "#" || pointer === ""
    ? []
    : pointer
        .replace(/^#?\//, "")
        .split("/")
        .map((part) => decodeURIComponent(part).replace(/~1/g, "/").replace(/~0/g, "~"));

const pathOf = (location: ReadonlyArray<string>): ReadonlyArray<string | number> =>
  location.map((part) => (/^\d+$/.test(part) ? Number(part) : part));

const locationKey = (segments: ReadonlyArray<string>): string => JSON.stringify(segments);

const sanitizeSchemaNode = (
  value: unknown,
  depth: number,
  budget: SanitizeBudget,
): ValidatorSchema | boolean | undefined => {
  if (depth > maxRecoverySchemaDepth) return undefined;
  budget.nodes += 1;
  if (budget.nodes > maxRecoverySchemaNodes) return undefined;
  if (typeof value === "boolean") return value;
  if (!isRecord(value)) return undefined;

  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (rejectedKeywords.has(key)) return undefined;
    if (strippedKeywords.has(key)) continue;

    if (key === "$ref") {
      if (typeof item !== "string" || !item.startsWith("#")) return undefined;
      budget.refs += 1;
      if (budget.refs > maxRecoverySchemaRefs) return undefined;
      out[key] = item;
      continue;
    }
    if (key === "required") {
      if (!isStringArray(item)) return undefined;
      out[key] = [...item];
      continue;
    }
    if (key === "dependentRequired") {
      if (!isRecord(item)) return undefined;
      const mapped: Record<string, ReadonlyArray<string>> = {};
      for (const [prop, deps] of Object.entries(item)) {
        if (!isStringArray(deps)) return undefined;
        mapped[prop] = [...deps];
      }
      out[key] = mapped;
      continue;
    }
    if (key === "dependencies") {
      if (!isRecord(item)) return undefined;
      const mapped: Record<string, unknown> = {};
      for (const [prop, dep] of Object.entries(item)) {
        if (isStringArray(dep)) {
          mapped[prop] = [...dep];
        } else {
          const nested = sanitizeSchemaNode(dep, depth + 1, budget);
          if (nested === undefined) return undefined;
          mapped[prop] = nested;
        }
      }
      out[key] = mapped;
      continue;
    }
    if (key === "type") {
      if (typeof item === "string") {
        if (!validJsonTypes.has(item)) return undefined;
        out[key] = item;
      } else if (
        isStringArray(item) &&
        item.length > 0 &&
        item.every((t) => validJsonTypes.has(t))
      ) {
        out[key] = [...item];
      } else {
        return undefined;
      }
      continue;
    }
    if (key === "enum") {
      if (!Array.isArray(item)) return undefined;
      out[key] = item;
      continue;
    }
    if (numericKeywords.has(key)) {
      if (typeof item !== "number" || !Number.isFinite(item)) return undefined;
      out[key] = item;
      continue;
    }
    if (booleanKeywords.has(key)) {
      if (typeof item !== "boolean") return undefined;
      out[key] = item;
      continue;
    }
    if (schemaMaps.has(key)) {
      if (!isRecord(item)) return undefined;
      const mapped: Record<string, unknown> = {};
      for (const [name, child] of Object.entries(item)) {
        const nested = sanitizeSchemaNode(child, depth + 1, budget);
        if (nested === undefined) return undefined;
        mapped[name] = nested;
      }
      out[key] = mapped;
      continue;
    }
    if (schemaArrays.has(key) || (key === "items" && Array.isArray(item))) {
      if (!Array.isArray(item)) return undefined;
      const mapped: unknown[] = [];
      for (const child of item) {
        const nested = sanitizeSchemaNode(child, depth + 1, budget);
        if (nested === undefined) return undefined;
        mapped.push(nested);
      }
      out[key] = mapped;
      continue;
    }
    if (schemaNodes.has(key)) {
      const nested = sanitizeSchemaNode(item, depth + 1, budget);
      if (nested === undefined) return undefined;
      out[key] = nested;
      continue;
    }
    out[key] = item;
  }
  return out as ValidatorSchema;
};

const referenced = (lookup: Readonly<Record<string, unknown>>, node: unknown): unknown => {
  if (!isRecord(node)) return undefined;
  const target = Reflect.get(node, "__absolute_ref__") ?? node.$ref;
  return typeof target === "string" && Object.hasOwn(lookup, target) ? lookup[target] : undefined;
};

const schemaAt = (
  root: ValidatorSchema,
  lookup: Readonly<Record<string, unknown>>,
  segments: ReadonlyArray<string>,
): unknown => {
  const pending = [...segments];
  let node: unknown = root;
  for (let keyword = pending.shift(); keyword !== undefined; keyword = pending.shift()) {
    if (!isRecord(node)) return undefined;
    if (keyword === "$ref") {
      node = referenced(lookup, node);
      continue;
    }
    const value = Object.hasOwn(node, keyword) ? node[keyword] : undefined;
    if (memberKeywords.has(keyword) || (keyword === "items" && Array.isArray(value))) {
      const member = pending.shift();
      if (member === undefined) return value;
      node = Array.isArray(value)
        ? /^\d+$/.test(member)
          ? value[Number(member)]
          : undefined
        : isRecord(value) && Object.hasOwn(value, member)
          ? value[member]
          : undefined;
    } else {
      node = value;
    }
  }
  return node;
};

const verifyEvaluatedRefs = (
  root: ValidatorSchema,
  lookup: Readonly<Record<string, ValidatorSchema | boolean>>,
): boolean => {
  const seen = new Set<ValidatorSchema>();
  const pending: unknown[] = [root];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (!isRecord(node) || seen.has(node as ValidatorSchema)) continue;
    seen.add(node as ValidatorSchema);
    const refTarget = Reflect.get(node, "__absolute_ref__");
    if (typeof refTarget === "string") {
      const resolved = lookup[refTarget];
      if (resolved === undefined) return false;
      pending.push(resolved);
    }
    for (const [key, item] of Object.entries(node)) {
      if (Array.isArray(item)) {
        if (schemaArrays.has(key) || key === "items") pending.push(...item);
      } else if (schemaMaps.has(key) || key === "dependencies") {
        if (isRecord(item)) pending.push(...Object.values(item));
      } else if (schemaNodes.has(key)) {
        pending.push(item);
      }
    }
  }
  return true;
};

const allowedValues = (values: ReadonlyArray<unknown>): string => {
  const texts = [...new Set(values.map((value) => JSON.stringify(value)))];
  const listed: string[] = [];
  for (const text of texts) {
    if (listed.length === maxListedValues || [...listed, text].join(", ").length > maxValuesText)
      break;
    listed.push(text);
  }
  const [only] = listed;
  if (texts.length === 0) return "no value, since the schema allows none";
  if (only === undefined)
    return texts.length === 1
      ? "a fixed value too long to list"
      : `one of ${texts.length} values too long to list`;
  if (texts.length === 1) return only;
  const rest = texts.length - listed.length;
  return `one of ${listed.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
};

const objectShape = (
  keys: ReadonlyArray<{ readonly name: string; readonly optional: boolean }>,
  open: boolean,
  limit = maxShapeKeys,
): string => {
  const listed = keys
    .slice(0, limit)
    .map(({ name, optional }) => `${schemaKey(name)}${optional ? "?" : ""}`);
  const parts = [
    ...listed,
    ...(keys.length > limit ? [`${keys.length - limit} more`] : []),
    ...(open ? ["..."] : []),
  ];
  return parts.length === 0 ? "object {} with no keys" : `object {${parts.join(", ")}}`;
};

const unionShape = (alternatives: ReadonlyArray<string>): string => {
  const listed: string[] = [];
  for (const alt of alternatives) {
    if (listed.length > 0 && [...listed, alt].join(" or ").length > maxAlternativesText) break;
    listed.push(alt);
  }
  const rest = alternatives.length - listed.length;
  return [...listed, ...(rest > 0 ? [`${rest} more`] : [])].join(" or ");
};

interface Outline {
  readonly types: ReadonlySet<string> | undefined;
  readonly properties: ReadonlyMap<string, unknown>;
  readonly required: ReadonlySet<string>;
  readonly closed: boolean;
  readonly values: ReadonlyArray<unknown> | undefined;
}

const emptyOutline: Outline = {
  types: undefined,
  properties: new Map(),
  required: new Set(),
  closed: false,
  values: undefined,
};

const outlineOf = (
  node: unknown,
  lookup: Readonly<Record<string, unknown>>,
  seen: ReadonlySet<unknown> = new Set(),
): Outline => {
  if (!isRecord(node) || seen.has(node)) return emptyOutline;
  const within = new Set([...seen, node]);
  const own: Outline = {
    types:
      typeof node.type === "string"
        ? new Set([node.type])
        : isStringArray(node.type)
          ? new Set(node.type)
          : undefined,
    properties: new Map(isRecord(node.properties) ? Object.entries(node.properties) : []),
    required: new Set(isStringArray(node.required) ? node.required : []),
    closed: node.additionalProperties === false || node.unevaluatedProperties === false,
    values: Object.hasOwn(node, "const")
      ? [node.const]
      : Array.isArray(node.enum)
        ? node.enum
        : undefined,
  };
  const extras = [referenced(lookup, node), ...(Array.isArray(node.allOf) ? node.allOf : [])];
  return extras.reduce<Outline>((acc, member) => {
    const next = outlineOf(member, lookup, within);
    return {
      types: acc.types ?? next.types,
      properties: new Map([...acc.properties, ...next.properties]),
      required: new Set([...acc.required, ...next.required]),
      closed: acc.closed || next.closed,
      values: acc.values ?? next.values,
    };
  }, own);
};

const outlineText = (outline: Outline, limit: number): string => {
  if (outline.values !== undefined) return allowedValues(outline.values);
  const names = [
    ...outline.properties.keys(),
    ...[...outline.required].filter((name) => !outline.properties.has(name)),
  ];
  const shape =
    names.length === 0 && !outline.closed
      ? "object"
      : objectShape(
          names.map((name) => ({ name, optional: !outline.required.has(name) })),
          !outline.closed,
          limit,
        );
  if (outline.types === undefined)
    return names.length > 0 ? shape : "a value with other constraints";
  return [...outline.types].map((type) => (type === "object" ? shape : type)).join(" or ");
};

const describeProperty = (
  node: unknown,
  lookup: Readonly<Record<string, unknown>>,
): string | undefined => {
  const target = referenced(lookup, node) ?? node;
  if (isRecord(target) && Object.hasOwn(target, "oneOf")) return undefined;
  const outline = outlineOf(node, lookup);
  if (outline.values !== undefined || outline.types !== undefined)
    return outlineText(outline, maxShapeKeys);
  if (isRecord(target) && Array.isArray(target.anyOf)) {
    const outlines = target.anyOf
      .filter((member) => member !== false)
      .map((member) => outlineOf(member, lookup));
    if (
      outlines.length > 0 &&
      outlines.every((o) => o.values !== undefined || o.types !== undefined)
    )
      return unionShape([...new Set(outlines.map((o) => outlineText(o, maxAlternativeKeys)))]);
  }
  return undefined;
};

const missingKeyMessage = (expected: string | undefined): string =>
  expected === undefined ? "Missing key" : `Missing key. Expected ${expected}`;

const jsonType = (value: unknown): string =>
  value === null
    ? "null"
    : Array.isArray(value)
      ? "array"
      : typeof value === "object"
        ? "object"
        : typeof value;

const valueAt = (input: unknown, location: ReadonlyArray<string>): unknown =>
  location.reduce<unknown>(
    (value, part) =>
      Array.isArray(value)
        ? value[Number(part)]
        : isRecord(value) && Object.hasOwn(value, part)
          ? value[part]
          : undefined,
    input,
  );

const acceptedType = (outline: Outline, value: unknown): boolean => {
  const type = jsonType(value);
  if (outline.values !== undefined)
    return outline.values.some((allowed) => jsonType(allowed) === type);
  if (outline.types === undefined) return true;
  return (
    outline.types.has(type) ||
    (type === "number" && outline.types.has("integer") && Number.isInteger(value))
  );
};

const keyOverlap = (outline: Outline, value: unknown): number => {
  if (!isRecord(value)) return 0;
  let score = 0;
  for (const key of Object.keys(value)) {
    if (outline.properties.has(key)) score += 1;
  }
  return score;
};

const count = (amount: number, noun: string): string =>
  `${amount} ${noun}${amount === 1 ? "" : "s"}`;

const constraintProblem = (keyword: string, node: unknown): string | undefined => {
  if (!isRecord(node)) return undefined;
  if (keyword === "contains") return "Expected an array containing at least one matching item";
  if (keyword === "uniqueItems") return "Expected an array without repeated items";
  const value = node[keyword];
  if (typeof value !== "number") return undefined;
  switch (keyword) {
    case "minimum":
      return `Expected a number of at least ${value}`;
    case "maximum":
      return `Expected a number of at most ${value}`;
    case "exclusiveMinimum":
      return `Expected a number greater than ${value}`;
    case "exclusiveMaximum":
      return `Expected a number less than ${value}`;
    case "multipleOf":
      return `Expected a multiple of ${value}`;
    case "minLength":
      return `Expected a string of at least ${count(value, "character")}`;
    case "maxLength":
      return `Expected a string of at most ${count(value, "character")}`;
    case "minItems":
      return `Expected an array of at least ${count(value, "item")}`;
    case "maxItems":
      return `Expected an array of at most ${count(value, "item")}`;
    case "minProperties":
      return `Expected an object with at least ${count(value, "key")}`;
    case "maxProperties":
      return `Expected an object with at most ${count(value, "key")}`;
    default:
      return undefined;
  }
};

const jsonObjectShape = (node: unknown, lookup: Readonly<Record<string, unknown>>): string => {
  if (!isRecord(node)) return "object";
  const outline = outlineOf(node, lookup);
  const names = [
    ...outline.properties.keys(),
    ...[...outline.required].filter((name) => !outline.properties.has(name)),
  ];
  const composedClosed =
    outline.closed &&
    names.length === 0 &&
    (node.unevaluatedProperties === false ||
      Object.hasOwn(node, "allOf") ||
      Object.hasOwn(node, "anyOf") ||
      Object.hasOwn(node, "oneOf") ||
      Object.hasOwn(node, "$ref") ||
      Object.hasOwn(node, "if"));
  if (composedClosed || (names.length === 0 && !outline.closed)) return "object";
  return objectShape(
    names.map((name) => ({ name, optional: !outline.required.has(name) })),
    !outline.closed,
  );
};

interface Problem {
  readonly path: ReadonlyArray<string | number>;
  readonly issue: string;
}

const alternativeErrors = (
  errors: ReadonlyArray<ValidatorError>,
  head: number,
  schemas: unknown,
) => {
  const prefix = `${errors[head]?.keywordLocation}/`;
  const alternatives = new Map<number, ValidatorError[]>();
  const settle = (current: number, next: number) => {
    const collected = alternatives.get(current);
    const rejected = Array.isArray(schemas)
      ? schemas.slice(current + 1, next).filter((schema) => schema === false).length
      : 0;
    if (collected !== undefined) collected.splice(collected.length - rejected, rejected);
  };
  let index = head + 1;
  let current = -1;
  for (; index < errors.length; index++) {
    const error = errors[index];
    if (error === undefined) break;
    if (error.keywordLocation.startsWith(prefix)) {
      const alternative = Number(error.keywordLocation.slice(prefix.length).split("/")[0]);
      if (alternative !== current) settle(current, alternative);
      current = alternative;
    } else if (error.keyword !== "false") {
      break;
    }
    if (current >= 0) alternatives.set(current, [...(alternatives.get(current) ?? []), error]);
  }
  settle(current, Array.isArray(schemas) ? schemas.length : current);
  return { alternatives, end: index };
};

const formatErrors = (
  errors: ReadonlyArray<ValidatorError>,
  root: ValidatorSchema,
  lookup: Readonly<Record<string, unknown>>,
  input: Json,
): Problem[] => {
  const closed = new Map<string, unknown>();
  const problems: Problem[] = [];
  for (let index = 0; index < errors.length; index++) {
    const error = errors[index];
    if (error === undefined) break;
    const { keyword, instanceLocation, keywordLocation } = error;
    const location = pointerSegments(instanceLocation);
    const path = pathOf(location);

    if (keyword === "anyOf" || keyword === "oneOf") {
      const schemas = schemaAt(root, lookup, pointerSegments(keywordLocation));
      const { alternatives, end } = alternativeErrors(errors, index, schemas);
      index = end - 1;
      if (!Array.isArray(schemas)) {
        problems.push({ path, issue: `Failed the "${keyword}" constraint` });
        continue;
      }
      const candidates = schemas.flatMap((schema, altIndex) =>
        schema === false
          ? []
          : [
              {
                index: altIndex,
                outline: outlineOf(schema, lookup),
                errors: alternatives.get(altIndex) ?? [],
              },
            ],
      );
      if (candidates.length === 0) {
        problems.push({ path, issue: "No value is allowed here" });
        continue;
      }
      const expected = `Expected ${unionShape(
        candidates.map((candidate) => outlineText(candidate.outline, maxAlternativeKeys)),
      )}`;
      const value = valueAt(input, location);
      const closest = candidates
        .map((candidate) => ({
          ...candidate,
          typed: acceptedType(candidate.outline, value),
          overlap: keyOverlap(candidate.outline, value),
          problems: formatErrors(candidate.errors, root, lookup, input),
        }))
        .reduce((best, candidate) =>
          ([
            Number(candidate.typed) - Number(best.typed),
            candidate.overlap - best.overlap,
            best.problems.length - candidate.problems.length,
          ].find((diff) => diff !== 0) ?? 0) > 0
            ? candidate
            : best,
        );
      if (closest.typed && closest.problems.length > 0) {
        problems.push(
          {
            path,
            issue: `${expected}. Closest is alternative ${closest.index + 1}, whose problems follow`,
          },
          ...closest.problems,
        );
      } else {
        problems.push({ path, issue: expected });
      }
      continue;
    }

    const node = () => schemaAt(root, lookup, pointerSegments(keywordLocation).slice(0, -1));
    if (keyword === "additionalProperties" || keyword === "unevaluatedProperties") {
      closed.set(locationKey(location), node());
      continue;
    }
    if (containerKeywords.has(keyword)) continue;
    if (keyword === "false") {
      const key = location.at(-1);
      const parent = locationKey(location.slice(0, -1));
      if (key === undefined || !closed.has(parent)) {
        problems.push({ path, issue: "No value is allowed here" });
      } else {
        problems.push({
          path: path.slice(0, -1),
          issue: `Unexpected key${echoableKey(key) ? ` "${key}"` : ""}. Expected ${jsonObjectShape(closed.get(parent), lookup)}`,
        });
      }
      continue;
    }
    const required =
      keyword === "required" ? /required property "([^"]*)"/.exec(error.error) : null;
    if (required !== null) {
      const name = required[1] ?? "";
      const property = outlineOf(node(), lookup).properties.get(name);
      problems.push({
        path: [...path, name],
        issue: missingKeyMessage(
          property === undefined ? undefined : describeProperty(property, lookup),
        ),
      });
      continue;
    }
    const dependent =
      keyword === "dependentRequired" || keyword === "dependencies"
        ? /^Instance has "([^"]*)" but does not have "([^"]*)"\.$/.exec(error.error)
        : null;
    if (dependent !== null) {
      const name = dependent[2] ?? "";
      const property = outlineOf(node(), lookup).properties.get(name);
      problems.push({
        path: [...path, name],
        issue: missingKeyMessage(
          property === undefined ? undefined : describeProperty(property, lookup),
        ),
      });
      continue;
    }
    const expected = keyword === "type" ? /Expected "([^.]*)"\.?$/.exec(error.error) : null;
    if (expected !== null) {
      const types = (expected[1] ?? "")
        .split('", "')
        .map((type) => (type === "object" ? jsonObjectShape(node(), lookup) : type));
      problems.push({ path, issue: `Expected ${types.join(" or ")}` });
      continue;
    }
    if (keyword === "const" || keyword === "enum") {
      const schema = node();
      const values = !isRecord(schema)
        ? undefined
        : keyword === "const"
          ? Object.hasOwn(schema, "const")
            ? [schema.const]
            : undefined
          : Array.isArray(schema.enum)
            ? schema.enum
            : undefined;
      problems.push({
        path,
        issue:
          values === undefined
            ? "Expected one of the allowed values"
            : `Expected ${allowedValues(values)}`,
      });
      continue;
    }
    problems.push({
      path,
      issue: constraintProblem(keyword, node()) ?? `Failed the "${keyword}" constraint`,
    });
  }
  return problems;
};

const draftOf = (document: JsonObject): "7" | "2020-12" =>
  document.$schema === "http://json-schema.org/draft-07/schema#" ||
  document.$schema === "http://json-schema.org/draft-07/schema" ||
  document.$schema === "https://json-schema.org/draft-07/schema#" ||
  document.$schema === "https://json-schema.org/draft-07/schema"
    ? "7"
    : "2020-12";

export const recoverInputSchemaProblems = (
  document: JsonObject,
  input: Json,
): ReadonlyArray<string> => {
  try {
    const serialized = JSON.stringify(document);
    if (serialized.length > maxRecoverySchemaBytes) return [];
    const sanitized = sanitizeSchemaNode(document, 0, { nodes: 0, refs: 0 });
    if (sanitized === undefined || typeof sanitized === "boolean") return [];
    const lookup = dereference(sanitized);
    if (!verifyEvaluatedRefs(sanitized, lookup)) return [];
    const result = validate(input, sanitized, draftOf(document), lookup);
    if (result.valid) return [];
    return formatErrors(result.errors, sanitized, lookup, input)
      .slice(0, maxInputProblems)
      .map(({ path, issue }) => `${renderedPath(path)}: ${issue}`.slice(0, maxProblemChars));
  } catch {
    return [];
  }
};
