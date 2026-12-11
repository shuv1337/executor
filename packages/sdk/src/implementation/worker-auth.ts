import { Hex } from "effect/encoding";

export const workerAuthorized = (request: Request, secret: string) => {
  const supplied = request.headers.get("authorization");
  if (!supplied || !secret) return false;
  const expected = new TextEncoder().encode(`Bearer ${secret}`);
  const actual = new TextEncoder().encode(supplied);
  // external: workerd exposes timingSafeEqual on Web Crypto, outside the DOM typings.
  const subtle = crypto.subtle;
  return (
    actual.length === expected.length &&
    "timingSafeEqual" in subtle &&
    typeof subtle.timingSafeEqual === "function" &&
    subtle.timingSafeEqual(actual, expected) === true
  );
};

// external: Better Auth groups IPv6 clients by /64, so the app identity must be in the prefix.
export const selfRequest = async (request: Request, app: string) => {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(app));
  const subnet = Hex.encode(new Uint8Array(hash, 0, 6));
  const internal = new Request(request);
  internal.headers.set(
    "x-executor-self-client",
    `fd00:${subnet.slice(0, 4)}:${subnet.slice(4, 8)}:${subnet.slice(8)}::1`,
  );
  return internal;
};
