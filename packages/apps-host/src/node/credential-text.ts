export const credentialPlaceholder = "[credential]";

export const withoutCredentials = (text: string, values: ReadonlyArray<string>) =>
  [...new Set(values.filter((value) => value.length > 0))]
    .sort((a, b) => b.length - a.length)
    .reduce(
      (parts, value) => parts.flatMap((part) => part.split(value)),
      text.split(/exsec2?_[0-9a-f]+_/gu),
    )
    .join(credentialPlaceholder);
