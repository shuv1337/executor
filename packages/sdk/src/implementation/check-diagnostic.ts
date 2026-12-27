import { Context } from "effect";

export const CheckNetwork = Context.Reference<((message: string) => void) | undefined>(
  "executor/CheckNetwork",
  { defaultValue: () => undefined },
);

export const checkHttpMessage = (status: number) => `The service answered HTTP ${status}.`;

export const transportMessages = {
  egress_blocked: "Executor blocked the request (egress_blocked).",
  connection_lost: "The connection was refused, reset or closed (connection_lost).",
  internal: "DNS, TLS, connection or network policy failed (internal).",
  subrequest_limit: "The outbound request limit was reached (subrequest_limit).",
  other: "The request failed before a response arrived (transport_failed).",
  timeout: "The request timed out (timeout).",
};

const anonymous =
  "The MCP server accepted the credentials, but the same check without them failed, so Executor can't tell whether it requires them. ";
const messages = new Set([
  "This MCP server answers without credentials, so Executor can't check this account. A refused key will show up when a tool is called.",
  "The MCP server returned a response Executor could not use while connecting, such as an unreadable message or an address on another origin.",
  "The request to the MCP server failed while listing its tools.",
  anonymous + "The MCP server did not respond in time while connecting.",
  "The service refused the check.",
  "The service limited the request rate.",
  ...Object.values(transportMessages),
  "The check failed.",
  "The check did not finish within 10 s.",
  "The check did not finish within 15 seconds.",
  "The service refused the token Executor had just renewed for it.",
  "The service refused to renew the account.",
  "The service refused the account's credential.",
]);

export const checkDiagnostic = (message: unknown, kind?: unknown): string => {
  if (typeof message === "string") {
    if (messages.has(message)) return message;
    if (/^The MCP server answered HTTP [45][0-9]{2} while connecting\.$/u.test(message))
      return message;
    if (
      message.startsWith(anonymous) &&
      /^The MCP server answered HTTP [45][0-9]{2}\.$/u.test(message.slice(anonymous.length))
    )
      return message;
    const status = /^The service answered HTTP ([45][0-9]{2})\.$/u.exec(message);
    if (status !== null) return checkHttpMessage(Number(status[1]));
  }
  if (kind === "unauthorized") return "The service refused the account's credential.";
  if (kind === "rate_limited") return "The service limited the request rate.";
  if (kind === "rejected") return "The service refused the check.";
  return "The check failed.";
};
