import { maxInputProblems } from "apps/contracts";
import type { Json, JsonObject } from "../contracts/shared.ts";

const maxRecoverySchemaBytes = 64 * 1024;
const maxRecoveryInputBytes = 64 * 1024;
const maxRecoverySchemaDepth = 24;
const maxRecoveryInputDepth = 24;
const maxRecoverySchemaNodes = 2_048;
const maxRecoverySchemaRefs = 128;
const maxEvalSteps = 4_096;
const maxOutlineSteps = 512;
const maxProblemChars = 512;
const maxListedValues = 10;
const maxValuesText = 200;
const maxShapeKeys = 24;
const maxAlternativeKeys = 8;
const maxAlternativesText = 360;

const strippedKeywords = new Set(["format", "pattern", "patternProperties", "uniqueItems"]);
const patternClosureKeywords = new Set(["additionalProperties", "unevaluatedProperties"]);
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
const nonNegativeIntKeywords = new Set([
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
  "minContains",
  "maxContains",
]);
const finiteNumberKeywords = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
]);
const validJsonTypes = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
  "null",
]);

const budgetExceeded = Symbol("BudgetExceeded");
const utf8Encoder = new TextEncoder();

type SchemaNode = Readonly<Record<string, unknown>> | boolean;

interface Problem {
  readonly path: ReadonlyArray<string | number>;
  readonly issue: string;
}

interface SanitizeBudget {
  nodes: number;
  refs: number;
}

interface RuntimeBudget {
  evalSteps: number;
  outlineSteps: number;
}

const consumeEvalStep = (budget: RuntimeBudget): void => {
  budget.evalSteps -= 1;
  if (budget.evalSteps < 0) throw budgetExceeded;
};

const consumeOutlineStep = (budget: RuntimeBudget): void => {
  budget.outlineSteps -= 1;
  if (budget.outlineSteps < 0) throw budgetExceeded;
};

const utf8ByteLength = (text: string): number => utf8Encoder.encode(text).byteLength;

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

const jsonType = (value: unknown): string =>
  value === null
    ? "null"
    : Array.isArray(value)
      ? "array"
      : typeof value === "object"
        ? "object"
        : typeof value;

const deepEqual = (a: unknown, b: unknown, budget: RuntimeBudget): boolean => {
  consumeEvalStep(budget);
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => deepEqual(item, b[index], budget))
    );
  }
  if (isRecord(a) && isRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return (
      keysA.length === keysB.length &&
      keysA.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key], budget))
    );
  }
  return false;
};

const checkInputDepth = (value: unknown, depth: number, budget: RuntimeBudget): boolean => {
  if (depth > maxRecoveryInputDepth) return false;
  consumeEvalStep(budget);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!checkInputDepth(item, depth + 1, budget)) return false;
    }
    return true;
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) {
      if (!checkInputDepth(item, depth + 1, budget)) return false;
    }
  }
  return true;
};

const pointerSegments = (pointer: string): string[] =>
  pointer === "#" || pointer === ""
    ? []
    : pointer
        .replace(/^#?\//, "")
        .split("/")
        .map((part) => decodeURIComponent(part).replace(/~1/g, "/").replace(/~0/g, "~"));

const resolvePointer = (
  root: Readonly<Record<string, unknown>>,
  ref: string,
): SchemaNode | undefined => {
  let current: unknown = root;
  for (const part of pointerSegments(ref)) {
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(part)) return undefined;
      current = current[Number(part)];
    } else if (isRecord(current) && Object.hasOwn(current, part)) {
      current = current[part];
    } else {
      return undefined;
    }
  }
  return typeof current === "boolean" || isRecord(current) ? current : undefined;
};

const sanitizeNode = (
  value: unknown,
  depth: number,
  budget: SanitizeBudget,
  refs: Set<string>,
): SchemaNode | undefined => {
  if (depth > maxRecoverySchemaDepth) return undefined;
  budget.nodes += 1;
  if (budget.nodes > maxRecoverySchemaNodes) return undefined;
  if (typeof value === "boolean") return value;
  if (!isRecord(value)) return undefined;

  const hasPatternProperties = Object.hasOwn(value, "patternProperties");
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (rejectedKeywords.has(key)) return undefined;
    if (strippedKeywords.has(key)) continue;
    if (hasPatternProperties && patternClosureKeywords.has(key)) continue;

    if (key === "$ref") {
      if (typeof item !== "string" || !item.startsWith("#")) return undefined;
      budget.refs += 1;
      if (budget.refs > maxRecoverySchemaRefs) return undefined;
      refs.add(item);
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
          const nested = sanitizeNode(dep, depth + 1, budget, refs);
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
    if (nonNegativeIntKeywords.has(key)) {
      if (typeof item !== "number" || !Number.isInteger(item) || item < 0) return undefined;
      out[key] = item;
      continue;
    }
    if (key === "multipleOf") {
      if (typeof item !== "number" || !Number.isFinite(item) || item <= 0) return undefined;
      out[key] = item;
      continue;
    }
    if (finiteNumberKeywords.has(key)) {
      if (typeof item !== "number" || !Number.isFinite(item)) return undefined;
      out[key] = item;
      continue;
    }
    if (schemaMaps.has(key)) {
      if (!isRecord(item)) return undefined;
      const mapped: Record<string, SchemaNode> = {};
      for (const [name, child] of Object.entries(item)) {
        const nested = sanitizeNode(child, depth + 1, budget, refs);
        if (nested === undefined) return undefined;
        mapped[name] = nested;
      }
      out[key] = mapped;
      continue;
    }
    if (schemaArrays.has(key) || (key === "items" && Array.isArray(item))) {
      if (!Array.isArray(item)) return undefined;
      const mapped: SchemaNode[] = [];
      for (const child of item) {
        const nested = sanitizeNode(child, depth + 1, budget, refs);
        if (nested === undefined) return undefined;
        mapped.push(nested);
      }
      out[key] = mapped;
      continue;
    }
    if (schemaNodes.has(key)) {
      const nested = sanitizeNode(item, depth + 1, budget, refs);
      if (nested === undefined) return undefined;
      out[key] = nested;
      continue;
    }
    out[key] = item;
  }
  return out;
};

const hasCyclicRef = (
  node: SchemaNode,
  root: Readonly<Record<string, unknown>>,
  active: Set<object>,
  cleared: Set<object>,
  budget: RuntimeBudget,
): boolean => {
  consumeEvalStep(budget);
  if (typeof node === "boolean") return false;
  if (active.has(node)) return true;
  if (cleared.has(node)) return false;
  active.add(node);
  if (typeof node.$ref === "string") {
    const target = resolvePointer(root, node.$ref);
    if (target === undefined || hasCyclicRef(target, root, active, cleared, budget)) return true;
  }
  for (const [key, item] of Object.entries(node)) {
    if (key === "$defs" || key === "definitions") continue;
    if (Array.isArray(item) && (schemaArrays.has(key) || key === "items")) {
      for (const child of item) {
        if (hasCyclicRef(child as SchemaNode, root, active, cleared, budget)) return true;
      }
    } else if (isRecord(item) && (schemaMaps.has(key) || key === "dependencies")) {
      for (const child of Object.values(item)) {
        if (
          !Array.isArray(child) &&
          hasCyclicRef(child as SchemaNode, root, active, cleared, budget)
        )
          return true;
      }
    } else if (schemaNodes.has(key)) {
      if (hasCyclicRef(item as SchemaNode, root, active, cleared, budget)) return true;
    }
  }
  active.delete(node);
  cleared.add(node);
  return false;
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
  readonly properties: ReadonlyMap<string, SchemaNode>;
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
  node: SchemaNode | undefined,
  root: Readonly<Record<string, unknown>>,
  budget: RuntimeBudget,
  seen: ReadonlySet<unknown> = new Set(),
): Outline => {
  consumeOutlineStep(budget);
  if (node === undefined || typeof node === "boolean" || seen.has(node)) return emptyOutline;
  const within = new Set([...seen, node]);
  const own: Outline = {
    types:
      typeof node.type === "string"
        ? new Set([node.type])
        : isStringArray(node.type)
          ? new Set(node.type)
          : undefined,
    properties: new Map(
      isRecord(node.properties) ? (Object.entries(node.properties) as [string, SchemaNode][]) : [],
    ),
    required: new Set(isStringArray(node.required) ? node.required : []),
    closed: node.additionalProperties === false || node.unevaluatedProperties === false,
    values: Object.hasOwn(node, "const")
      ? [node.const]
      : Array.isArray(node.enum)
        ? node.enum
        : undefined,
  };
  const extras: Array<SchemaNode | undefined> = [
    typeof node.$ref === "string" ? resolvePointer(root, node.$ref) : undefined,
    ...(Array.isArray(node.allOf) ? (node.allOf as SchemaNode[]) : []),
  ];
  return extras.reduce<Outline>((acc, member) => {
    if (member === undefined) return acc;
    const next = outlineOf(member, root, budget, within);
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
  node: SchemaNode | undefined,
  root: Readonly<Record<string, unknown>>,
  budget: RuntimeBudget,
): string | undefined => {
  const target =
    node !== undefined && typeof node !== "boolean" && typeof node.$ref === "string"
      ? (resolvePointer(root, node.$ref) ?? node)
      : node;
  if (target !== undefined && typeof target !== "boolean" && Object.hasOwn(target, "oneOf"))
    return undefined;
  const outline = outlineOf(node, root, budget);
  if (outline.values !== undefined || outline.types !== undefined)
    return outlineText(outline, maxShapeKeys);
  if (target !== undefined && typeof target !== "boolean" && Array.isArray(target.anyOf)) {
    const outlines = (target.anyOf as SchemaNode[])
      .filter((member) => member !== false)
      .map((member) => outlineOf(member, root, budget));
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

const closedShape = (
  node: Readonly<Record<string, unknown>>,
  root: Readonly<Record<string, unknown>>,
  budget: RuntimeBudget,
): string => {
  const outline = outlineOf(node, root, budget);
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

const matchesType = (expected: string, value: unknown): boolean => {
  const actual = jsonType(value);
  return (
    actual === expected ||
    (expected === "integer" && actual === "number" && Number.isInteger(value))
  );
};

const pushProblem = (problems: Problem[], problem: Problem, limit: number): boolean => {
  if (problems.length >= limit) return true;
  problems.push(problem);
  return problems.length >= limit;
};

const checkNode = (
  node: SchemaNode,
  value: unknown,
  path: ReadonlyArray<string | number>,
  root: Readonly<Record<string, unknown>>,
  depth: number,
  evaluatedProps: Set<string>,
  problems: Problem[],
  limit: number,
  budget: RuntimeBudget,
): void => {
  if (problems.length >= limit) return;
  if (depth > maxRecoverySchemaDepth) throw budgetExceeded;
  consumeEvalStep(budget);
  if (node === true) return;
  if (node === false) {
    pushProblem(problems, { path, issue: "No value is allowed here" }, limit);
    return;
  }

  if (typeof node.$ref === "string") {
    consumeEvalStep(budget);
    const target = resolvePointer(root, node.$ref);
    if (target === undefined) throw budgetExceeded;
    checkNode(target, value, path, root, depth + 1, evaluatedProps, problems, limit, budget);
    if (problems.length >= limit) return;
  }

  if (node.type !== undefined) {
    const types =
      typeof node.type === "string" ? [node.type] : (node.type as ReadonlyArray<string>);
    if (!types.some((expected) => matchesType(expected, value))) {
      const expectedText = types
        .map((type) => (type === "object" ? closedShape(node, root, budget) : type))
        .join(" or ");
      pushProblem(problems, { path, issue: `Expected ${expectedText}` }, limit);
      return;
    }
  }

  if (Object.hasOwn(node, "const") && !deepEqual(value, node.const, budget)) {
    if (pushProblem(problems, { path, issue: `Expected ${allowedValues([node.const])}` }, limit))
      return;
  }
  if (Array.isArray(node.enum) && !node.enum.some((allowed) => deepEqual(value, allowed, budget))) {
    if (pushProblem(problems, { path, issue: `Expected ${allowedValues(node.enum)}` }, limit))
      return;
  }

  if (typeof value === "string") {
    if (typeof node.minLength === "number" || typeof node.maxLength === "number") {
      const length = [...value].length;
      if (typeof node.minLength === "number" && length < node.minLength) {
        if (
          pushProblem(
            problems,
            { path, issue: `Expected a string of at least ${count(node.minLength, "character")}` },
            limit,
          )
        )
          return;
      }
      if (typeof node.maxLength === "number" && length > node.maxLength) {
        if (
          pushProblem(
            problems,
            { path, issue: `Expected a string of at most ${count(node.maxLength, "character")}` },
            limit,
          )
        )
          return;
      }
    }
  }

  if (typeof value === "number") {
    if (typeof node.minimum === "number" && value < node.minimum) {
      if (
        pushProblem(
          problems,
          { path, issue: `Expected a number of at least ${node.minimum}` },
          limit,
        )
      )
        return;
    }
    if (typeof node.maximum === "number" && value > node.maximum) {
      if (
        pushProblem(
          problems,
          { path, issue: `Expected a number of at most ${node.maximum}` },
          limit,
        )
      )
        return;
    }
    if (typeof node.exclusiveMinimum === "number" && value <= node.exclusiveMinimum) {
      if (
        pushProblem(
          problems,
          { path, issue: `Expected a number greater than ${node.exclusiveMinimum}` },
          limit,
        )
      )
        return;
    }
    if (typeof node.exclusiveMaximum === "number" && value >= node.exclusiveMaximum) {
      if (
        pushProblem(
          problems,
          { path, issue: `Expected a number less than ${node.exclusiveMaximum}` },
          limit,
        )
      )
        return;
    }
    if (typeof node.multipleOf === "number" && node.multipleOf > 0) {
      const ratio = value / node.multipleOf;
      if (Math.abs(ratio - Math.round(ratio)) > 1e-9) {
        if (
          pushProblem(problems, { path, issue: `Expected a multiple of ${node.multipleOf}` }, limit)
        )
          return;
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof node.minItems === "number" && value.length < node.minItems) {
      if (
        pushProblem(
          problems,
          { path, issue: `Expected an array of at least ${count(node.minItems, "item")}` },
          limit,
        )
      )
        return;
    }
    if (typeof node.maxItems === "number" && value.length > node.maxItems) {
      if (
        pushProblem(
          problems,
          { path, issue: `Expected an array of at most ${count(node.maxItems, "item")}` },
          limit,
        )
      )
        return;
    }
    let prefixLength = 0;
    if (Array.isArray(node.prefixItems)) {
      prefixLength = node.prefixItems.length;
      for (let i = 0; i < Math.min(value.length, prefixLength); i++) {
        consumeEvalStep(budget);
        checkNode(
          node.prefixItems[i] as SchemaNode,
          value[i],
          [...path, i],
          root,
          depth + 1,
          new Set(),
          problems,
          limit,
          budget,
        );
        if (problems.length >= limit) return;
      }
    } else if (Array.isArray(node.items)) {
      prefixLength = node.items.length;
      for (let i = 0; i < Math.min(value.length, prefixLength); i++) {
        consumeEvalStep(budget);
        checkNode(
          node.items[i] as SchemaNode,
          value[i],
          [...path, i],
          root,
          depth + 1,
          new Set(),
          problems,
          limit,
          budget,
        );
        if (problems.length >= limit) return;
      }
    }
    const restItemSchema =
      node.items !== undefined && !Array.isArray(node.items)
        ? (node.items as SchemaNode)
        : node.additionalItems !== undefined
          ? (node.additionalItems as SchemaNode)
          : undefined;
    if (restItemSchema !== undefined) {
      for (let i = prefixLength; i < value.length; i++) {
        consumeEvalStep(budget);
        checkNode(
          restItemSchema,
          value[i],
          [...path, i],
          root,
          depth + 1,
          new Set(),
          problems,
          limit,
          budget,
        );
        if (problems.length >= limit) return;
      }
    }
    if (node.contains !== undefined) {
      let matched = 0;
      for (const item of value) {
        consumeEvalStep(budget);
        const itemProblems: Problem[] = [];
        checkNode(
          node.contains as SchemaNode,
          item,
          path,
          root,
          depth + 1,
          new Set(),
          itemProblems,
          1,
          budget,
        );
        if (itemProblems.length === 0) matched += 1;
      }
      const minContains = typeof node.minContains === "number" ? node.minContains : 1;
      if (matched < minContains) {
        if (
          pushProblem(
            problems,
            { path, issue: "Expected an array containing at least one matching item" },
            limit,
          )
        )
          return;
      }
      if (typeof node.maxContains === "number" && matched > node.maxContains) {
        if (pushProblem(problems, { path, issue: 'Failed the "maxContains" constraint' }, limit))
          return;
      }
    }
  }

  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (typeof node.minProperties === "number" && keys.length < node.minProperties) {
      if (
        pushProblem(
          problems,
          { path, issue: `Expected an object with at least ${count(node.minProperties, "key")}` },
          limit,
        )
      )
        return;
    }
    if (typeof node.maxProperties === "number" && keys.length > node.maxProperties) {
      if (
        pushProblem(
          problems,
          { path, issue: `Expected an object with at most ${count(node.maxProperties, "key")}` },
          limit,
        )
      )
        return;
    }
    let cachedOutline: Outline | undefined;
    const nodeOutline = () => (cachedOutline ??= outlineOf(node, root, budget));
    if (isStringArray(node.required)) {
      for (const name of node.required) {
        consumeEvalStep(budget);
        if (!Object.hasOwn(value, name)) {
          const property = nodeOutline().properties.get(name);
          if (
            pushProblem(
              problems,
              {
                path: [...path, name],
                issue: missingKeyMessage(
                  property === undefined ? undefined : describeProperty(property, root, budget),
                ),
              },
              limit,
            )
          )
            return;
        }
      }
    }
    if (isRecord(node.dependentRequired)) {
      for (const [prop, deps] of Object.entries(node.dependentRequired)) {
        consumeEvalStep(budget);
        if (!Object.hasOwn(value, prop) || !isStringArray(deps)) continue;
        for (const name of deps) {
          consumeEvalStep(budget);
          if (!Object.hasOwn(value, name)) {
            const property = nodeOutline().properties.get(name);
            if (
              pushProblem(
                problems,
                {
                  path: [...path, name],
                  issue: missingKeyMessage(
                    property === undefined ? undefined : describeProperty(property, root, budget),
                  ),
                },
                limit,
              )
            )
              return;
          }
        }
      }
    }
    if (isRecord(node.dependencies)) {
      for (const [prop, dep] of Object.entries(node.dependencies)) {
        consumeEvalStep(budget);
        if (!Object.hasOwn(value, prop)) continue;
        if (isStringArray(dep)) {
          for (const name of dep) {
            consumeEvalStep(budget);
            if (!Object.hasOwn(value, name)) {
              const property = nodeOutline().properties.get(name);
              if (
                pushProblem(
                  problems,
                  {
                    path: [...path, name],
                    issue: missingKeyMessage(
                      property === undefined ? undefined : describeProperty(property, root, budget),
                    ),
                  },
                  limit,
                )
              )
                return;
            }
          }
        } else {
          checkNode(
            dep as SchemaNode,
            value,
            path,
            root,
            depth + 1,
            evaluatedProps,
            problems,
            limit,
            budget,
          );
          if (problems.length >= limit) return;
        }
      }
    }
    const declared = isRecord(node.properties) ? node.properties : undefined;
    if (declared !== undefined) {
      for (const [name, child] of Object.entries(declared)) {
        if (!Object.hasOwn(value, name)) continue;
        consumeEvalStep(budget);
        evaluatedProps.add(name);
        checkNode(
          child as SchemaNode,
          value[name],
          [...path, name],
          root,
          depth + 1,
          new Set(),
          problems,
          limit,
          budget,
        );
        if (problems.length >= limit) return;
      }
    }
    if (node.additionalProperties !== undefined) {
      for (const key of keys) {
        if (declared !== undefined && Object.hasOwn(declared, key)) continue;
        consumeEvalStep(budget);
        evaluatedProps.add(key);
        if (node.additionalProperties === false) {
          if (
            pushProblem(
              problems,
              {
                path,
                issue: `Unexpected key${echoableKey(key) ? ` "${key}"` : ""}. Expected ${closedShape(node, root, budget)}`,
              },
              limit,
            )
          )
            return;
        } else {
          checkNode(
            node.additionalProperties as SchemaNode,
            value[key],
            [...path, key],
            root,
            depth + 1,
            new Set(),
            problems,
            limit,
            budget,
          );
          if (problems.length >= limit) return;
        }
      }
    }
  }

  if (Array.isArray(node.allOf)) {
    for (const member of node.allOf as SchemaNode[]) {
      consumeEvalStep(budget);
      checkNode(member, value, path, root, depth + 1, evaluatedProps, problems, limit, budget);
      if (problems.length >= limit) return;
    }
  }

  for (const combinator of ["anyOf", "oneOf"] as const) {
    if (!Array.isArray(node[combinator])) continue;
    const schemas = (node[combinator] as SchemaNode[]).filter((schema) => schema !== false);
    if (schemas.length === 0) {
      if (pushProblem(problems, { path, issue: "No value is allowed here" }, limit)) return;
      continue;
    }
    const outcomes = schemas.map((schema, index) => {
      consumeEvalStep(budget);
      const branchProps = new Set<string>();
      const branchProblems: Problem[] = [];
      checkNode(
        schema,
        value,
        path,
        root,
        depth + 1,
        branchProps,
        branchProblems,
        maxInputProblems,
        budget,
      );
      return {
        index,
        branchProps,
        problems: branchProblems,
        outline: outlineOf(schema, root, budget),
      };
    });
    const matched = outcomes.filter((outcome) => outcome.problems.length === 0);
    if (combinator === "anyOf" && matched.length > 0) {
      for (const outcome of matched) for (const key of outcome.branchProps) evaluatedProps.add(key);
      continue;
    }
    if (combinator === "oneOf" && matched.length === 1) {
      for (const key of matched[0]!.branchProps) evaluatedProps.add(key);
      continue;
    }
    const expected = `Expected ${unionShape(
      outcomes.map((outcome) => outlineText(outcome.outline, maxAlternativeKeys)),
    )}`;
    if (combinator === "oneOf" && matched.length > 1) {
      if (
        pushProblem(
          problems,
          { path, issue: `${expected}. Exactly one may match, but ${matched.length} do` },
          limit,
        )
      )
        return;
      continue;
    }
    const closest = outcomes
      .map((outcome) => ({
        ...outcome,
        typed: acceptedType(outcome.outline, value),
        overlap: keyOverlap(outcome.outline, value),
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
      if (
        pushProblem(
          problems,
          {
            path,
            issue: `${expected}. Closest is alternative ${closest.index + 1}, whose problems follow`,
          },
          limit,
        )
      )
        return;
      for (const problem of closest.problems) {
        if (pushProblem(problems, problem, limit)) return;
      }
    } else if (pushProblem(problems, { path, issue: expected }, limit)) {
      return;
    }
  }

  if (node.if !== undefined) {
    consumeEvalStep(budget);
    const condProps = new Set<string>();
    const condProblems: Problem[] = [];
    checkNode(
      node.if as SchemaNode,
      value,
      path,
      root,
      depth + 1,
      condProps,
      condProblems,
      1,
      budget,
    );
    if (condProblems.length === 0) {
      for (const key of condProps) evaluatedProps.add(key);
      if (node.then !== undefined) {
        checkNode(
          node.then as SchemaNode,
          value,
          path,
          root,
          depth + 1,
          evaluatedProps,
          problems,
          limit,
          budget,
        );
        if (problems.length >= limit) return;
      }
    } else if (node.else !== undefined) {
      checkNode(
        node.else as SchemaNode,
        value,
        path,
        root,
        depth + 1,
        evaluatedProps,
        problems,
        limit,
        budget,
      );
      if (problems.length >= limit) return;
    }
  }

  if (node.not !== undefined) {
    consumeEvalStep(budget);
    const notProblems: Problem[] = [];
    checkNode(
      node.not as SchemaNode,
      value,
      path,
      root,
      depth + 1,
      new Set(),
      notProblems,
      1,
      budget,
    );
    if (notProblems.length === 0) {
      if (pushProblem(problems, { path, issue: 'Failed the "not" constraint' }, limit)) return;
    }
  }

  if (isRecord(value) && node.unevaluatedProperties !== undefined && problems.length === 0) {
    for (const key of Object.keys(value)) {
      if (evaluatedProps.has(key)) continue;
      consumeEvalStep(budget);
      if (node.unevaluatedProperties === false) {
        if (
          pushProblem(
            problems,
            {
              path,
              issue: `Unexpected key${echoableKey(key) ? ` "${key}"` : ""}. Expected ${closedShape(node, root, budget)}`,
            },
            limit,
          )
        )
          return;
      } else {
        checkNode(
          node.unevaluatedProperties as SchemaNode,
          value[key],
          [...path, key],
          root,
          depth + 1,
          new Set(),
          problems,
          limit,
          budget,
        );
        if (problems.length >= limit) return;
      }
    }
  }
};

export const recoverInputSchemaProblems = (
  document: JsonObject,
  input: Json,
): ReadonlyArray<string> => {
  try {
    const serializedSchema = JSON.stringify(document);
    if (utf8ByteLength(serializedSchema) > maxRecoverySchemaBytes) return [];
    const serializedInput = JSON.stringify(input);
    if (serializedInput === undefined || utf8ByteLength(serializedInput) > maxRecoveryInputBytes)
      return [];
    const refs = new Set<string>();
    const sanitized = sanitizeNode(document, 0, { nodes: 0, refs: 0 }, refs);
    if (sanitized === undefined || typeof sanitized === "boolean") return [];
    for (const ref of refs) {
      if (resolvePointer(sanitized, ref) === undefined) return [];
    }
    const budget: RuntimeBudget = {
      evalSteps: maxEvalSteps,
      outlineSteps: maxOutlineSteps,
    };
    if (!checkInputDepth(input, 0, budget)) return [];
    if (hasCyclicRef(sanitized, sanitized, new Set(), new Set(), budget)) return [];
    const problems: Problem[] = [];
    checkNode(sanitized, input, [], sanitized, 0, new Set(), problems, maxInputProblems, budget);
    return problems.map(({ path, issue }) =>
      `${renderedPath(path)}: ${issue}`.slice(0, maxProblemChars),
    );
  } catch {
    return [];
  }
};
