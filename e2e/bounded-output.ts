import { Stream } from "effect";

export const drainOutput = <E>(stream: Stream.Stream<Uint8Array, E>, limit: number) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => ({ text: "", truncated: false }),
      (output, chunk) => {
        if (output.truncated) return output;
        const remaining = limit - output.text.length;
        return {
          text: output.text + chunk.slice(0, remaining),
          truncated: chunk.length > remaining,
        };
      },
    ),
  );
