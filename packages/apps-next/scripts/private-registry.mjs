export const normalizePrivateRegistry = (value) => {
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /(^|\.)(npmjs\.(org|com)|yarnpkg\.com)\.?$/u.test(url.hostname)
  )
    throw new Error(
      "Fork apps 2 releases need a private http(s) registry URL with no credentials, query or hash, never public npm.",
    );
  return url.href.replace(/\/+$/u, "");
};
