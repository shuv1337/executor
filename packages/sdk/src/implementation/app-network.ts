import { networkRefusalHeader, networkRefusalStatus } from "apps/contracts";
import { transportMessages } from "./check-diagnostic.ts";
import { Schema } from "effect";
import { RecordedMessage } from "@executor-js/utils/recorded-message";
import { hostApiChangingCode } from "../contracts/host-api.ts";

export const NetworkFailure = Schema.Literals([
  "connection_lost",
  "internal",
  "subrequest_limit",
  "other",
]);
export type NetworkFailure = typeof NetworkFailure.Type;

const reference = /^internal error; reference = ([0-9a-z]{1,64})$/i;

export const networkFailure = (
  error: unknown,
): { readonly failure: NetworkFailure; readonly reference?: string } => {
  const message = error instanceof Error ? error.message : "";
  if (/^network connection lost/i.test(message)) return { failure: "connection_lost" };
  if (/^internal error/i.test(message)) {
    const found = reference.exec(message)?.[1];
    return found === undefined
      ? { failure: "internal" }
      : { failure: "internal", reference: found.toLowerCase() };
  }
  if (/too many subrequests/i.test(message)) return { failure: "subrequest_limit" };
  return { failure: "other" };
};

export class NetworkUnreachable extends Schema.TaggedError<NetworkUnreachable>()(
  "NetworkUnreachable",
  {
    failure: Schema.optional(NetworkFailure),
    reference: Schema.optional(Schema.String.check(Schema.isPattern(/^[0-9a-z]{1,64}$/u))),
  },
) {
  override get message() {
    const maybe = "The request may have reached the service.";
    switch (this.failure) {
      case "connection_lost":
        return `Executor's connection to the service was lost before it answered: the connection was refused, reset or closed. ${maybe}`;
      case "internal":
        return `Executor's connection to the service failed before it answered: a DNS lookup, TLS handshake, connection or network address policy failed${this.reference === undefined ? "" : ` (workerd error reference ${this.reference})`}. ${maybe}`;
      case "subrequest_limit":
        return `Executor's connection to the service failed before it answered: the call reached its limit on outbound requests (subrequests). ${maybe}`;
      default:
        return `Executor's connection to the service failed before it answered. ${maybe}`;
    }
  }

  get [RecordedMessage]() {
    return this.message;
  }
}

export const networkUnreachableStatus = 502;
export const networkUnreachableHeader = "x-executor-unreachable";

const failureHeader = "x-executor-network-failure";

const subrequestLimitMessage =
  "Cloudflare refused this request: the call reached its limit on outbound requests (subrequests). " +
  "Calls that run at the same time in an app with a database share one limit. Make fewer requests " +
  "in one call, for example by caching or batching them, or spread the work over several calls.";

export const networkUnreachableResponse = (unreachable: NetworkUnreachable) =>
  new Response(null, {
    status: networkUnreachableStatus,
    statusText: "Not answered",
    headers: {
      [networkUnreachableHeader]: encodeURIComponent(unreachable.message),
      [failureHeader]: unreachable.failure ?? "other",
    },
  });

export const hostApiChangingStatus = 503;
export const hostApiChangingHeader = "x-executor-api-changing";
export const hostApiChangingMessage =
  "Executor's API is changing (a deploy is in progress). Retry shortly.";

export const hostApiChangingResponse = () =>
  new Response(null, {
    status: hostApiChangingStatus,
    statusText: "API changing",
    headers: { [hostApiChangingHeader]: "1", "retry-after": "1" },
  });

export const outboundGroupHeader = "x-executor-outbound-group";

const checkNetworkModule = `
import { AsyncLocalStorage } from "node:async_hooks";
const checks = new AsyncLocalStorage();
const invokeFetch = Reflect.apply;
const reasons = ${JSON.stringify(transportMessages)};
export const observeCheck = async (send, explain) => {
  const check = { message: undefined };
  const result = await checks.run(check, send);
  return check.message === undefined ? result : explain(result, check.message);
};
const observeFetch = (send) => function(input, init) {
  const check = checks.getStore();
  if (check === undefined) return invokeFetch(send, globalThis, [input, init]);
  return invokeFetch(send, globalThis, [input, init]).then(response => {
    const {status, headers} = response;
    if (status === ${networkRefusalStatus} && headers.has("${networkRefusalHeader}")) {
      check.message = reasons.egress_blocked;
    } else if (status === ${networkUnreachableStatus} && headers.has("${networkUnreachableHeader}")) {
      const reason = headers.get("${failureHeader}");
      check.message = Object.hasOwn(reasons, reason) ? reasons[reason] : reasons.other;
    } else {
      check.message = status >= 400 && status <= 599 ? "The service answered HTTP " + status + "." : undefined;
    }
    return response;
  }, error => {
    check.message = error?.name === "TimeoutError" ? reasons.timeout
      : /^Too many subrequests/.test(error?.message) ? reasons.subrequest_limit
      : /^Executor refused this request/.test(error?.message) ? reasons.egress_blocked
      : reasons.other;
    throw error;
  });
};
`;

export const profileNetworkModule =
  checkNetworkModule +
  `
globalThis.fetch = observeFetch(globalThis.fetch);
export const checkedProfile = send => observeCheck(send, (reply, message) =>
  reply.ok && reply.value.status === "failed" ? { ...reply, value: { ...reply.value, message } } : reply);
`;

export const appNetworkModule =
  checkNetworkModule +
  `
const { apply, defineProperty, getOwnPropertyDescriptor, getPrototypeOf } = Reflect;
/** The group of the call running; see \`outboundGroupHeader\`. */
export const outboundGroup = new AsyncLocalStorage();
const accessor = (type, name) => {
  for (let scope = type.prototype; ; scope = getPrototypeOf(scope)) {
    const own = getOwnPropertyDescriptor(scope, name);
    if (own !== undefined) return own.get;
  }
};
const status = accessor(Response, "status");
const headers = accessor(Response, "headers");
const body = accessor(Response, "body");
const header = Headers.prototype.get;
const setHeader = Headers.prototype.set;
const Outgoing = Request;
const outgoingHeaders = accessor(Request, "headers");
const groupStore = outboundGroup.getStore;
/** The arguments \`fetch(input, init)\` sends with, its request named for the call's group. */
const grouped = (input, init) => {
  const group = apply(groupStore, outboundGroup, []);
  if (typeof group !== "string") return [input, init];
  const request = new Outgoing(input, init);
  apply(setHeader, apply(outgoingHeaders, request, []), [${JSON.stringify(outboundGroupHeader)}, group]);
  return [request];
};
const cancel = ReadableStream.prototype.cancel;
const decode = decodeURIComponent;
const Rejection = TypeError;
const PlatformError = Error;
const test = RegExp.prototype.test;
const limited = /^Too many subrequests\\b/;
class SubrequestLimitReached extends PlatformError {
  constructor(cause) {
    super(${JSON.stringify(subrequestLimitMessage)}, { cause });
    this.name = "SubrequestLimitReached";
  }
}
const platformFetch = observeFetch(globalThis.fetch);
async function fetch(input, init) {
  let response;
  try {
    response = await apply(platformFetch, globalThis, grouped(input, init));
  } catch (error) {
    if (error instanceof PlatformError && apply(test, limited, [error.message])) throw new SubrequestLimitReached(error);
    throw error;
  }
  const code = apply(status, response, []);
  const message = code === ${networkUnreachableStatus} ? apply(header, apply(headers, response, []), [${JSON.stringify(networkUnreachableHeader)}]) : null;
  const changing = code === ${hostApiChangingStatus} && apply(header, apply(headers, response, []), [${JSON.stringify(hostApiChangingHeader)}]) !== null;
  if (message === null && !changing) return response;
  const stream = apply(body, response, []);
  if (stream !== null) await apply(cancel, stream, []);
  if (message !== null) throw new Rejection(decode(message));
  const rejection = new Rejection(${JSON.stringify(hostApiChangingMessage)});
  defineProperty(rejection, "code", { value: ${JSON.stringify(hostApiChangingCode)}, enumerable: true, writable: true, configurable: true });
  throw rejection;
}
for (let scope = globalThis; scope !== null; scope = getPrototypeOf(scope)) {
  const own = getOwnPropertyDescriptor(scope, "fetch");
  if (own !== undefined) defineProperty(scope, "fetch", { ...own, value: fetch });
}`;
