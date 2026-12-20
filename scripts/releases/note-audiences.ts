import { createHash } from "node:crypto";
import type { NoteProduct } from "@executor-js/utils/release-notes";

export const noteHash = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);

export const noteAudiences: ReadonlyArray<{
  readonly hash: string;
  readonly audience: readonly [NoteProduct, ...ReadonlyArray<NoteProduct>];
}> = [
  { hash: "0bf5ac833d9ddaeb", audience: ["local"] },
  { hash: "06b7b864f5cafaae", audience: ["local"] },
  { hash: "d0bed9f33b9ab745", audience: ["cloud", "local", "self-host"] },
  { hash: "515bd50755e1224c", audience: ["cloud", "self-host"] },
  { hash: "8cd64056d38f192d", audience: ["cloud", "local", "self-host"] },
  { hash: "c3f687aa706af026", audience: ["cloud", "local", "self-host"] },
  { hash: "b1351d33fd9236de", audience: ["local"] },
  { hash: "e393b4780407fa27", audience: ["local"] },
  { hash: "075671771080f073", audience: ["local"] },
  { hash: "478e3aa2454aff5b", audience: ["local"] },
  { hash: "42d1d579cab1bc54", audience: ["local"] },
  { hash: "eb4a5f03db0aaee7", audience: ["self-host"] },
  { hash: "52c46d6a68e1b6f0", audience: ["self-host"] },
  { hash: "61b05eb27750dc2b", audience: ["self-host"] },
  { hash: "ecccbb357e502770", audience: ["self-host"] },
  { hash: "3a8ee64e2161d591", audience: ["self-host"] },
  { hash: "f7d3d7584615832c", audience: ["self-host"] },
  { hash: "85bb09f6cf5f8cef", audience: ["self-host"] },
  { hash: "fff9469ea898b5fc", audience: ["local"] },
  { hash: "b90e879d5cea4179", audience: ["local"] },
  { hash: "966908651694cc43", audience: ["local"] },
  { hash: "1c270e1f24b795c5", audience: ["local"] },
  { hash: "db729314eefb75fc", audience: ["local"] },
  { hash: "dc137ee21be2143a", audience: ["cloud", "self-host"] },
  { hash: "496eb542d55c88a5", audience: ["local"] },
  { hash: "519edb0c12b49916", audience: ["local"] },
  { hash: "b6ff742ea584fd0d", audience: ["local"] },
  { hash: "89a35f2a70527dac", audience: ["cloud"] },
  { hash: "6a9e7c2904aaa556", audience: ["cloud"] },
  { hash: "950c94834e927557", audience: ["local"] },
  { hash: "dd86c1002a566282", audience: ["local"] },
  { hash: "65dd5046c77c2755", audience: ["local"] },
];

export const noteAudience = (text: string): ReadonlyArray<NoteProduct> | undefined => {
  const hash = noteHash(text);
  return noteAudiences.find((entry) => entry.hash === hash)?.audience;
};
