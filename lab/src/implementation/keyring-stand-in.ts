import { writeSync } from "node:fs";
import { registerHooks } from "node:module";
import net from "node:net";

const fd = process.env.LAB_KEYRING_FD === "5" ? 5 : undefined;
let holding = process.env.LAB_KEYRING_MODE === "held";
delete process.env.LAB_KEYRING_FD;
delete process.env.LAB_KEYRING_MODE;

const held = new Map<string, () => void>();
let calls = 0;
let answered = 0;
const parentGone = (error: unknown) =>
  error instanceof Error && "code" in error && (error.code === "EPIPE" || error.code === "EBADF");
const send = (line: string) => {
  try {
    if (fd !== undefined) writeSync(fd, `${line}\n`);
  } catch (error) {
    if (!parentGone(error)) throw error;
  }
};

if (fd !== undefined) {
  registerHooks({
    resolve: (specifier, context, next) =>
      specifier === "@napi-rs/keyring"
        ? { url: import.meta.url, shortCircuit: true }
        : next(specifier, context),
  });
  const control = new net.Socket({ fd, readable: true, writable: true });
  let partial = "";
  control.setEncoding("utf8");
  control.on("data", (chunk: string) => {
    const lines = (partial + chunk).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) {
      const release = /^release (\d+)$/u.exec(line)?.[1];
      if (line === "hold") {
        holding = true;
        send("holding");
      } else if (line === "answers") {
        holding = false;
        send("answering");
      } else if (release !== undefined) {
        held.get(release)?.();
        held.delete(release);
        setImmediate(() => send(`released ${release}`));
      }
    }
  });
  control.on("error", () => {});
  control.unref();
  // external: execve replaces the process without Node's exit event, so this stays silent then.
  process.on("exit", (code) => {
    if (held.size > 0) send(`node-exit ${code} pending ${[...held.keys()].join(",")}`);
  });
}

const call = <A>(method: string, answer: () => A): Promise<A> => {
  if (!holding) {
    send(`answered ${++answered}`);
    return Promise.resolve().then(answer);
  }
  const id = String(++calls);
  send(`pending ${id} ${method}`);
  // external: a native @napi-rs/keyring call ignores its AbortSignal once it is running.
  return new Promise<void>((resolve) => held.set(id, resolve)).then(answer);
};

export class AsyncEntry {
  getPassword(_signal?: AbortSignal) {
    return call("getPassword", () => null);
  }
  setPassword(_value: string, _signal?: AbortSignal) {
    return call("setPassword", () => {
      throw new Error("The lab's keyring stand-in stores nothing.");
    });
  }
  deletePassword(_signal?: AbortSignal) {
    return call("deletePassword", () => false);
  }
}
