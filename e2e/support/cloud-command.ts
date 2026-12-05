import { ChildProcess } from "effect/process";

export const cloudCommand = (
  command: string,
  args: ReadonlyArray<string>,
  options: Omit<ChildProcess.CommandOptions, "stdin"> = {},
) => ChildProcess.make(command, args, { ...options, stdin: "ignore" });
