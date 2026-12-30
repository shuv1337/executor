/** Find an account's secret values and replace them wherever text a service stated contains them. */
import { Predicate } from "effect";

/** Account field values of at least this length are replaced wherever a message contains them. */
const minimumSecretLength = 6;

/** Every text value inside an account's fields that is long enough to be a secret. */
export const secretValues = (
  value: unknown,
  found: Set<string>,
  minimum = minimumSecretLength,
): Set<string> => {
  if (typeof value === "string") {
    if (value.length >= minimum) found.add(value);
  } else if (Array.isArray(value)) for (const item of value) secretValues(item, found, minimum);
  else if (Predicate.isObject(value))
    for (const item of Object.values(value)) secretValues(item, found, minimum);
  return found;
};

/**
 * The spellings a secret can have in text: as is, inside a JSON string, and URL-encoded, longest
 * first. A text with a lone surrogate has no URL encoding.
 */
export const secretSpellings = (secrets: readonly string[]) =>
  [
    ...new Set(
      secrets.flatMap((secret) => [
        secret,
        JSON.stringify(secret).slice(1, -1),
        ...(/\p{Cs}/u.test(secret)
          ? []
          : (() => {
              const encoded = encodeURIComponent(secret);
              return [
                encoded,
                encoded.replace(/%[0-9A-F]{2}/g, (part) => part.toLowerCase()),
                encoded.replaceAll("%20", "+"),
              ];
            })()),
      ]),
    ),
  ].sort((a, b) => b.length - a.length);

/** Replace every whole account secret in the text, in each of its spellings. */
export const replaceSecrets = (text: string, secrets: readonly string[]) => {
  let redacted = text;
  for (const secret of secretSpellings(secrets))
    redacted = redacted.split(secret).join("[redacted]");
  return redacted;
};
