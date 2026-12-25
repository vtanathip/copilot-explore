// Command line: `explore` hunts for bugs from a goal, `skill` runs any skill folder on its own.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { CopilotClient } from "@microsoft/copilot-sdk";
import { listSkills, loadSkill, runSkill } from "./agent.ts";
import { exitCode, explore } from "./explore.ts";

const DEFAULT_GOAL = "Explore the app and find bugs";
const MAX_GOAL = 2_000;
const MAX_CONTEXT_BYTES = 16_384;
const DOCUMENTS = /\.(md|mdx|txt|rst|adoc)$/i;

/** The goal: free text, or the text of a file. */
export function readGoal(given: string | undefined): string {
  // existsSync first: it says no to a text too long for a file name, where statSync throws.
  const isFile = given && existsSync(given) && statSync(given).isFile();
  const goal = (isFile ? readFileSync(given, "utf8") : given ?? "").trim() || DEFAULT_GOAL;
  if (goal.length > MAX_GOAL) throw new Error(`the goal must be at most ${MAX_GOAL} characters, got ${goal.length}`);
  return goal;
}

/** Joins documents into one text for the model. From a folder it takes documents only, so code and settings files are never sent by accident. */
export function readContext(places: string[]): string {
  const files = places.flatMap((place) =>
    statSync(place).isDirectory()
      ? readdirSync(place, { recursive: true, encoding: "utf8" }).filter((name) => DOCUMENTS.test(name)).sort().map((name) => path.join(place, name))
      : [place],
  );
  if (places.length && files.length === 0) throw new Error(`no documents (.md, .mdx, .txt, .rst, .adoc) in ${places.join(", ")}`);
  const text = files.map((file) => `--- ${path.basename(file)} ---\n${readFileSync(file, "utf8").trim()}`).join("\n\n");
  const size = Buffer.byteLength(text);
  if (size > MAX_CONTEXT_BYTES) {
    throw new Error(`the context is ${size} bytes and the limit is ${MAX_CONTEXT_BYTES}. Pass fewer or shorter documents:\n${files.map((file) => `  ${statSync(file).size} ${file}`).join("\n")}`);
  }
  return text;
}

function runDir(out: string, name: string): string {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  const dir = path.resolve(out, `${name}-${stamp}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const USAGE = `Usage:
  node src/cli.ts explore ["<goal>" or goal file] --url <app url> [--context <file or folder>...]
  node src/cli.ts skill <name> [task text or file] [--url <app url>] [--context <dir>...]

Options for explore:
  --context <path>   documents about the app, given to the agent as text (at most 16 KB in all); repeat it for more
  --max-steps <n>    steps, 1 to 100 (default 8)
  --minutes <n>      minutes for the whole run, 3 to 120 (default 10)
  --max-actions <n>  browser actions in one step (default 40)

Options for skill:
  --context <dir>    a folder the agent may read
  --minutes <n>      minutes for the session (default 10)
  --max-actions <n>  browser actions in the session (default 40)

Options for both:
  --model <id>       Copilot model (default auto)
  --headed           show the browser
  --out <dir>        where run folders go (default runs)

explore exits with 1 when it found an issue, 2 when it could not test the app, 130 when you stopped it, otherwise 0.

Skills: ${listSkills().join(", ")}`;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      url: { type: "string" },
      context: { type: "string", multiple: true, default: [] },
      "max-steps": { type: "string", default: "8" },
      "max-actions": { type: "string", default: "40" },
      minutes: { type: "string", default: "10" },
      model: { type: "string", default: "auto" },
      headed: { type: "boolean", default: false },
      out: { type: "string", default: "runs" },
    },
  });
  const [command, first, second] = positionals;
  if (command !== "explore" && !(command === "skill" && first)) {
    console.log(USAGE);
    return command ? 2 : 0;
  }

  const number = (name: "max-steps" | "max-actions" | "minutes", min: number, max: number) => {
    const value = Number(values[name]);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`--${name} must be a whole number from ${min} to ${max}`);
    return value;
  };
  const { url, model, headed } = values;
  if (url && (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol))) throw new Error("--url must be an http or https address");
  const contextPaths = values.context.map((place) => path.resolve(place));
  for (const place of contextPaths) if (!existsSync(place)) throw new Error(`--context does not exist: ${place}`);
  const maxActions = number("max-actions", 1, 1000);

  if (command === "explore") {
    if (!url) throw new Error("explore needs --url <address of the running app>");
    const options = { goal: readGoal(first), context: readContext(contextPaths), url, model, headed, maxActions, maxSteps: number("max-steps", 1, 100), minutes: number("minutes", 3, 120) };
    const outDir = runDir(values.out, "explore");
    console.log(`Exploring ${url}\nGoal: ${options.goal.replace(/\s+/g, " ")}\nRun folder: ${outDir}`);
    const run = await withClient((client) => explore(client, { ...options, outDir }));
    const issues = run.findings.filter((f) => f.kind === "issue").length;
    console.log(`\nEnded: ${run.ended}${run.error ? ` (${run.error})` : ""}. ${issues} issue(s), ${run.findings.length - issues} warning(s) in ${run.steps.length} step(s).`);
    console.log(`${run.modelCalls} model calls, ${run.credits.toFixed(2)} credits, ${Math.round(run.durationMs / 1000)} s.\n\n${run.summary ?? ""}\n\nReport: ${path.join(outDir, "report.md")}`);
    return run.error === "interrupted" ? 130 : exitCode(run);
  }

  loadSkill(first); // fail on an unknown name before a run folder is made
  for (const place of contextPaths) if (!statSync(place).isDirectory()) throw new Error(`--context must be a folder: ${place}`);
  const minutes = number("minutes", 1, 120);
  const outDir = runDir(values.out, first);
  const task = second && existsSync(second) ? readFileSync(second, "utf8") : second ?? "Carry out the skill on the context directories.";
  const facts = [
    "# Session",
    "",
    ...(url ? [`- App under test: ${url}`, `- Budget: ${maxActions} browser actions and ${minutes} minutes. You will be told when it is nearly spent.`] : []),
    `- Context directories (read-only): ${contextPaths.join(", ") || "none"}`,
  ];
  console.log(`Skill: ${first}\nRun folder: ${outDir}\n`);
  const text = await withClient((client) =>
    runSkill(client, { skill: first, prompt: `${task.trim()}\n\n${facts.join("\n")}`, outDir, contextDirs: contextPaths, url, model, maxActions, minutes, headed }),
  );
  const output = path.join(outDir, "output.md");
  writeFileSync(output, text + "\n");
  console.log(`\nOutput: ${output}`);
  return 0;
}

async function withClient<T>(work: (client: CopilotClient) => Promise<T>): Promise<T> {
  const client = new CopilotClient({ mode: "coding-agent" });
  await client.start();
  try {
    return await work(client);
  } finally {
    await client.stop();
  }
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(`Error: ${error instanceof Error ? error.message : error}`);
      process.exit(2);
    },
  );
}
