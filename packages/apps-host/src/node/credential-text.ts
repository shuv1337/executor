const shortest = 6;

export const credentialPlaceholder = "[credential]";

const withoutHandles = (text: string) =>
  text.replace(/exsec2?_[0-9a-f]+_/gu, credentialPlaceholder);

export const withoutCredentials = (text: string, values: ReadonlyArray<string>) =>
  withoutHandles(
    [...new Set(values.filter((value) => value.length >= shortest))]
      .sort((a, b) => b.length - a.length)
      .reduce((current, value) => current.split(value).join(credentialPlaceholder), text),
  );
