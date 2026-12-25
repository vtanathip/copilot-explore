// Checks done by code, not by the model: are quotes real, which errors did nobody explain, and did a bug come back.
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isInside } from "./agent.ts";

export type Finding = {
  id: number;
  kind: string;
  severity: string;
  title: string;
  where: string;
  observed: string;
  oracle: string;
  source: string;
  file?: string;
  quote?: string;
  steps: string[];
  screenshot?: string;
  status?: string;
  evidence?: string;
  /** What the first check saw, when it could not reproduce the finding and a second check was made. */
  firstTry?: string;
};

// Quote marks, markdown emphasis and line breaks may differ from the file. The words may not.
const plain = (text: string) =>
  text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[`*_]/g, "").replace(/\s+/g, " ").trim().toLowerCase();

/** Returns what is wrong with a quote, or null when the file really contains it. */
export function quoteProblem(file: string, quote: string, contextDirs: string[]): string | null {
  const candidates = contextDirs.flatMap((dir) => [path.resolve(dir, file), path.resolve(path.dirname(dir), file)]);
  const found = candidates.find(
    (candidate) => isInside(contextDirs, candidate) && statSync(candidate, { throwIfNoEntry: false })?.isFile(),
  );
  if (!found) return `there is no file "${file}" in the context folders`;
  const words = plain(quote);
  if (words.length < 12) return "the quote is too short to prove anything";
  if (!plain(readFileSync(found, "utf8")).includes(words)) {
    return `"${file}" does not contain those words. Open it and copy them exactly, without shortening`;
  }
  return null;
}

export type AppError = { text: string; url?: string; status?: string; count: number };

const LOG_ENTRY = /^\[\s*\d+ms\] (.*)$/;
const LEVEL = /^\[([A-Z]+)\] /;

/** Reads the console logs the browser saved anywhere under dir. Requests stopped by our own limits are left out. */
export function appErrors(dir: string): AppError[] {
  const errors = new Map<string, AppError>();
  const logs = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) => /(^|[\\/])console-[^\\/]*\.log$/.test(name));
  for (const log of logs) {
    for (const line of readFileSync(path.join(dir, log), "utf8").split("\n")) {
      const entry = LOG_ENTRY.exec(line)?.[1];
      // An uncaught exception is logged without a level; its stack follows on lines of their own.
      const level = entry && (LEVEL.exec(entry)?.[1] ?? "ERROR");
      if (!entry || level !== "ERROR" || entry.includes("ERR_BLOCKED_BY_CLIENT")) continue;
      const [, text, url] = /^(.*?)(?: @ (\S*?)(?::\d+)*)?$/.exec(entry.replace(LEVEL, "")) ?? [];
      const key = `${text} ${url ?? ""}`;
      const known = errors.get(key);
      if (known) known.count++;
      else errors.set(key, { text, url: url || undefined, status: /status of (\d{3})/.exec(text)?.[1], count: 1 });
    }
  }
  return [...errors.values()];
}

/** Errors that no finding mentions: by path and status for a failed request, by message for anything else. */
export function unexplained(errors: AppError[], findings: Finding[]): AppError[] {
  const texts = findings.map((f) => plain([f.title, f.where, f.observed, f.source, ...f.steps].join(" ")));
  return errors.filter((error) => {
    const needles = error.status && error.url
      ? [new URL(error.url).pathname, error.status]
      : [error.text.replace(/^(Uncaught )?(\(in promise\) )?\w*Error: /, "")];
    return !texts.some((text) => needles.every((needle) => text.includes(plain(needle))));
  });
}

export const describeError = (e: AppError) => `${e.text}${e.url ? ` (${e.url})` : ""}${e.count > 1 ? `, ${e.count} times` : ""}`;

export type SavedBug = Omit<Finding, "id" | "status" | "firstTry" | "screenshot"> & {
  state: "open" | "fixed";
  firstSeen: string;
  lastChecked: string;
};

export function loadBugs(file: string): SavedBug[] {
  if (!existsSync(file)) return [];
  // A damaged file stops the run here, before it could be overwritten.
  const bugs = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(bugs)) throw new Error(`${file} is not a list of bugs`);
  return bugs;
}

export const saveBugs = (file: string, bugs: SavedBug[]) => writeFileSync(file, JSON.stringify(bugs, null, 2) + "\n");

export const isBug = (f: Finding) => f.kind === "bug" && f.status === "confirmed";

/** Adds this run's confirmed bugs. A bug saved as fixed that was found again is open again. */
export function rememberBugs(bugs: SavedBug[], findings: Finding[], now: string): SavedBug[] {
  const result = bugs.map((bug) => ({ ...bug }));
  for (const finding of findings.filter(isBug)) {
    const same = result.find((bug) => bug.title.toLowerCase() === finding.title.toLowerCase());
    if (same) {
      Object.assign(same, { state: "open", lastChecked: now });
      continue;
    }
    const { id, status, firstTry, screenshot, ...facts } = finding;
    result.push({ ...facts, state: "open", firstSeen: now, lastChecked: now });
  }
  return result;
}

/** What a re-check says about a saved bug. "fixed" needs two checks that both failed to reproduce it. */
export function recheckResult(before: SavedBug["state"], check: { status?: string; firstTry?: string }): string {
  if (check.status === "confirmed") return before === "fixed" ? "back" : "still there";
  if (check.status === "not-reproduced" && check.firstTry) return "fixed";
  return check.status === "intended" ? "needs a human" : "not checked";
}
