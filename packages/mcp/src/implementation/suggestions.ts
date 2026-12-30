import { searchWords } from "@executor-js/sdk/core";

const distance = (left: string, right: string) => {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    const current = [i];
    for (let j = 1; j <= right.length; j++)
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
    previous = current;
  }
  return previous[right.length]!;
};

const closest = (
  candidates: ReadonlyArray<string>,
  limit: number,
  editsTo: (candidate: string) => number | undefined,
) => {
  const kept: Array<{ readonly candidate: string; readonly edits: number }> = [];
  for (const candidate of candidates) {
    const edits = editsTo(candidate);
    if (edits === undefined) continue;
    let at = kept.length;
    while (at > 0 && kept[at - 1]!.edits > edits) at--;
    if (at >= limit) continue;
    kept.splice(at, 0, { candidate, edits });
    if (kept.length > limit) kept.pop();
  }
  return kept.map(({ candidate }) => candidate);
};

export const nearest = (name: string, candidates: ReadonlyArray<string>, limit: number) =>
  closest(candidates, limit, (candidate) => distance(name, candidate));

const mostCandidates = 500;
const longestName = 256;

const compared = (name: string, candidates: ReadonlyArray<string>) =>
  name.length <= longestName && candidates.length <= mostCandidates;

export const nearestOfFew = (name: string, candidates: ReadonlyArray<string>, limit: number) =>
  compared(name, candidates)
    ? closest(candidates, limit, (candidate) =>
        candidate.length > longestName ? undefined : distance(name, candidate),
      )
    : [];

const folded = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

export const alike = (name: string, candidates: ReadonlyArray<string>, limit: number) => {
  const wanted = folded(name);
  if (wanted === "" || !compared(name, candidates)) return [];
  return closest(candidates, limit, (candidate) => {
    if (candidate.length > longestName) return undefined;
    const known = folded(candidate);
    const longer = Math.max(wanted.length, known.length);
    const edits = distance(wanted, known);
    return edits <= (longer <= 3 ? 1 : Math.max(2, Math.floor(longer / 3))) ? edits : undefined;
  });
};

export const bestNamed = <A>(
  query: string,
  candidates: ReadonlyArray<A>,
  names: (candidate: A) => ReadonlyArray<string>,
): ReadonlyArray<A> => {
  const asked = new Set(searchWords(query));
  const scored = candidates.map((candidate) => ({
    candidate,
    share: Math.max(
      0,
      ...names(candidate).map((name) => {
        const own = new Set(searchWords(name));
        return own.size === 0 ? 0 : [...own].filter((word) => asked.has(word)).length / own.size;
      }),
    ),
  }));
  const best = Math.max(0, ...scored.map(({ share }) => share));
  return best === 0
    ? []
    : scored.filter(({ share }) => share === best).map(({ candidate }) => candidate);
};
