import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { SurfaceFile } from "../../contracts/surface.ts";

const listFiles = (directory: string): Array<string> =>
  existsSync(directory)
    ? readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? listFiles(join(directory, entry.name))
          : [join(directory, entry.name)],
      )
    : [];

export const textFile = (
  path: string,
  header: ReadonlyArray<string>,
  lines: ReadonlyArray<string>,
): SurfaceFile => ({
  path,
  contents: `${[...header.map((line) => `# ${line}`), ...lines].join("\n")}\n`,
});

const maxDiffLines = 20;

const lineDiff = (saved: string, served: string): ReadonlyArray<string> => {
  const savedLines = saved.split("\n");
  const servedLines = served.split("\n");
  const savedCounts = new Map<string, number>();
  for (const line of savedLines) savedCounts.set(line, (savedCounts.get(line) ?? 0) + 1);
  const servedCounts = new Map<string, number>();
  for (const line of servedLines) servedCounts.set(line, (servedCounts.get(line) ?? 0) + 1);
  const removed: Array<string> = [];
  for (const line of savedLines) {
    const kept = servedCounts.get(line) ?? 0;
    if (kept > 0) servedCounts.set(line, kept - 1);
    else removed.push(`- ${line}`);
  }
  const added: Array<string> = [];
  for (const line of servedLines) {
    const kept = savedCounts.get(line) ?? 0;
    if (kept > 0) savedCounts.set(line, kept - 1);
    else added.push(`+ ${line}`);
  }
  const changes = [...removed, ...added];
  if (changes.length === 0) return ["(line order or formatting differs)"];
  return changes.length <= maxDiffLines
    ? changes
    : [...changes.slice(0, maxDiffLines), `... and ${changes.length - maxDiffLines} more line(s)`];
};

export interface SurfaceDifference {
  readonly label: string;
  readonly lines: ReadonlyArray<string>;
}

export const describeSurfaceDifferences = (
  root: string,
  files: ReadonlyArray<SurfaceFile>,
): ReadonlyArray<SurfaceDifference> => {
  const directory = join(root, "surface");
  const expected = new Map(files.map((file) => [file.path, file.contents]));
  const differences: Array<SurfaceDifference> = [];
  for (const [path, contents] of expected) {
    const absolute = join(directory, path);
    if (!existsSync(absolute)) {
      differences.push({ label: `surface/${path} (missing)`, lines: [] });
      continue;
    }
    const saved = readFileSync(absolute, "utf8");
    if (saved !== contents)
      differences.push({ label: `surface/${path}`, lines: lineDiff(saved, contents) });
  }
  for (const absolute of listFiles(directory)) {
    const path = relative(directory, absolute);
    if (!expected.has(path))
      differences.push({ label: `surface/${path} (no longer generated)`, lines: [] });
  }
  return differences.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
};

export const compareSurface = (root: string, files: ReadonlyArray<SurfaceFile>) =>
  describeSurfaceDifferences(root, files).map((difference) => difference.label);

export const writeSurface = (root: string, files: ReadonlyArray<SurfaceFile>) => {
  const directory = join(root, "surface");
  const expected = new Set(files.map((file) => file.path));
  for (const absolute of listFiles(directory))
    if (!expected.has(relative(directory, absolute))) rmSync(absolute);
  for (const file of files) {
    const absolute = join(directory, file.path);
    mkdirSync(dirname(absolute), { recursive: true });
    if (!existsSync(absolute) || readFileSync(absolute, "utf8") !== file.contents)
      writeFileSync(absolute, file.contents);
  }
};
