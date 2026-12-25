// Command line: `explore` hunts for bugs from a charter, `recheck` repeats the saved ones, `skill` runs any skill folder on its own.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { CopilotClient, defineTool } from "@microsoft/copilot-sdk";
import type { Tool } from "@microsoft/copilot-sdk";
import { listSkills, loadSkill, runSkill } from "./agent.ts";
import type { Limits } from "./agent.ts";
import { checkRule, isLocal } from "./limits.js";
import { appErrors, describeError, isBug, loadBugs, quoteProblem, recheckResult, rememberBugs, saveBugs, unexplained } from "./protect.ts";
import type { AppError, Finding, SavedBug } from "./protect.ts";

const SEVERITIES = ["critical", "high", "medium", "low"];
const KINDS = ["bug", "question"];
const ORACLES = ["claims", "consistency", "history", "app-log", "user", "input"];
const STATUSES = ["confirmed", "not-reproduced", "intended"];
const CHECK_ACTIONS = 20; // browser actions for checking one finding

type Common = {
  url?: string; contextDirs: string[]; model: string; maxActions: number; minutes: number; headed: boolean; out: string;
  limits: Limits; rounds: number; bugs: string;
};

const failure = (text: string) => ({ textResultForLlm: text, resultType: "failure" as const });
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Records findings. The file is rewritten on every call, so an aborted run keeps what it found. */
export function reportFindingTool(findings: Finding[], runDir: string, sessionDir: string, contextDirs: string[]): Tool<any> {
  return defineTool("report_finding", {
    description: "Record one problem you observed in the running app. Call it as soon as you have evidence.",
    skipPermission: true,
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: KINDS, description: "bug: you can say why it is wrong. question: surprising, and a human must rule on it." },
        severity: { type: "string", enum: SEVERITIES, description: "How much it would hurt a real user or the business." },
        title: { type: "string", description: "One line that names the problem." },
        where: { type: "string", description: "The screen or URL." },
        observed: { type: "string", description: "What the app did, with the exact values you saw. For a failed request, its path and status." },
        oracle: { type: "string", enum: ORACLES, description: "The oracle this finding rests on." },
        source: { type: "string", description: "Why that makes it wrong: your hand calculation, the console or network line, the other place the value appears, or what the file you quote says." },
        file: { type: "string", description: "The doc, ticket or code file you rely on. Leave it out when you rely on none." },
        quote: { type: "string", description: "The words in that file you rely on, copied exactly. They are checked against the file." },
        steps: { type: "array", items: { type: "string" }, description: "Repro steps a stranger can follow from a fresh browser." },
        screenshot: { type: "string", description: "File name of a screenshot you took, when the problem is visible." },
      },
      required: ["kind", "severity", "title", "where", "observed", "oracle", "source", "steps"],
    },
    handler: (args: Omit<Finding, "id">) => {
      if (!KINDS.includes(args.kind) || !SEVERITIES.includes(args.severity) || !ORACLES.includes(args.oracle) || !Array.isArray(args.steps)) {
        return failure(`Not recorded. kind: ${KINDS.join("|")}. severity: ${SEVERITIES.join("|")}. oracle: ${ORACLES.join("|")}. steps: a list.`);
      }
      const same = findings.find((f) => f.title.toLowerCase() === args.title.toLowerCase());
      if (same) return failure(`Not recorded: already reported as #${same.id}.`);
      const problem = args.file ? quoteProblem(args.file, args.quote ?? "", contextDirs) : null;
      if (problem) return failure(`Not recorded: ${problem}. Then report it again.`);
      const screenshot = args.screenshot && path.relative(runDir, path.resolve(sessionDir, args.screenshot));
      const finding = { ...args, screenshot, id: findings.length + 1 };
      findings.push(finding);
      saveFindings(findings, runDir);
      console.log(`FINDING #${finding.id} [${finding.severity} ${finding.kind}, ${finding.oracle}] ${finding.title}`);
      return `Recorded as #${finding.id}. Reported so far: ${findings.map((f) => `#${f.id} ${f.title}`).join("; ")}`;
    },
  });
}

const saveFindings = (findings: Finding[], runDir: string) =>
  writeFileSync(path.join(runDir, "findings.json"), JSON.stringify(findings, null, 2));

type Check = Pick<Finding, "status" | "evidence" | "firstTry">;

/** Records the verdict of one check into `result`. */
export function verdictTool(result: Check, contextDirs: string[]): Tool<any> {
  return defineTool("verdict", {
    description: "Record your verdict on the finding after you tried to reproduce it.",
    skipPermission: true,
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: STATUSES },
        evidence: { type: "string", description: "What you did and saw, with the exact values." },
        file: { type: "string", description: "For intended: the file that says the behaviour is by design." },
        quote: { type: "string", description: "For intended: the words in that file, copied exactly. They are checked against the file." },
      },
      required: ["status", "evidence"],
    },
    handler: (args: { status: string; evidence: string; file?: string; quote?: string }) => {
      if (!STATUSES.includes(args.status) || !args.evidence) return failure(`Not recorded. status: ${STATUSES.join("|")}, with evidence.`);
      if (args.status === "intended") {
        const problem = args.file ? quoteProblem(args.file, args.quote ?? "", contextDirs) : "intended needs a file and a quote that say so";
        if (problem) return failure(`Not recorded: ${problem}. Without such a source the behaviour is not intended.`);
      }
      result.status = args.status;
      result.evidence = args.status === "intended" ? `${args.evidence} (${args.file}: "${args.quote}")` : args.evidence;
      console.log(`VERDICT ${args.status}`);
      return "Recorded.";
    },
  });
}

/** Checks one finding in a fresh session. One that cannot be reproduced gets a second try, because a step done wrong looks the same as a problem that is gone. */
async function check(client: CopilotClient, claim: object, o: Common, outDir: string, failures: string[]): Promise<Check> {
  const once = async (dir: string, firstTry?: string) => {
    const result: Check = {};
    const earlier = firstTry ? `\n\n# First try\n\nAnother tester could not reproduce it. What they did and saw:\n\n${firstTry}` : "";
    await runSkill(client, {
      ...o,
      outDir: dir,
      skill: "confirm-findings",
      prompt: `# Finding to check\n\n\`\`\`json\n${JSON.stringify(claim, null, 2)}\n\`\`\`${earlier}\n\n${sessionFacts({ ...o, maxActions: CHECK_ACTIONS }, dir)}`,
      tools: [verdictTool(result, o.contextDirs)],
      maxActions: CHECK_ACTIONS,
    });
    return result;
  };
  let result: Check = {};
  try {
    result = await once(outDir);
    if (result.status === "not-reproduced") {
      const second = await once(`${outDir}-again`, result.evidence);
      if (second.status) result = { ...second, firstTry: result.evidence };
    }
  } catch (error) {
    failures.push(`A check stopped (${path.basename(outDir)}): ${message(error)}`);
  }
  return result;
}

type Run = {
  title: string; url: string; model: string; started: string; actions: number;
  findings: Finding[]; errors: AppError[]; blocked: string[]; failures: string[]; debriefs: string[];
};

export function renderReport(run: Run): string {
  const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\s+/g, " ");
  const sorted = [...run.findings].sort(
    (a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || a.id - b.id,
  );
  const why = (f: Finding) => (f.status === "confirmed" ? "open question" : f.status ?? "not checked");
  const bugs = sorted.filter(isBug);
  const others = sorted.filter((f) => !isBug(f));
  const lines = [
    `# Exploration report: ${run.title}`,
    "",
    `App: ${run.url} · Model: ${run.model} · Started: ${run.started} · Rounds: ${run.debriefs.length} · Browser actions: ${run.actions}`,
    "",
  ];
  if (run.failures.length) lines.push("**Warning: this run is incomplete.**", "", ...run.failures.map((f) => `- ${f}`), "");

  lines.push(`## Bugs (${bugs.length})`, "", "Each was reproduced a second time in a fresh browser.", "");
  if (bugs.length) lines.push("| # | Severity | Oracle | Title |", "| --- | --- | --- | --- |", ...bugs.map((f) => `| ${f.id} | ${f.severity} | ${f.oracle} | ${cell(f.title)} |`), "");
  if (others.length) {
    lines.push(`## Needs a human (${others.length})`, "", "| # | Why | Severity | Title |", "| --- | --- | --- | --- |", ...others.map((f) => `| ${f.id} | ${why(f)} | ${f.severity} | ${cell(f.title)} |`), "");
  }
  if (run.errors.length) {
    lines.push(`## Errors nobody explained (${run.errors.length})`, "", "The browser logged these and no finding mentions them.", "", ...run.errors.map((e) => `- ${describeError(e)}`), "");
  }
  if (run.blocked.length) lines.push("## Blocked by your limits", "", ...run.blocked.map((b) => `- ${b}`), "");

  if (sorted.length) lines.push("## Details", "");
  for (const f of [...bugs, ...others]) {
    lines.push(
      `### #${f.id} ${f.title}`,
      "",
      `- **Severity:** ${f.severity} (${f.kind})`,
      `- **Where:** ${f.where}`,
      `- **Observed:** ${f.observed}`,
      `- **Why it is wrong:** ${f.oracle}. ${f.source}`,
      ...(f.file ? [`- **Quote, found in ${f.file}:** "${f.quote}"`] : []),
      `- **Check:** ${f.status ?? "not checked"}${f.evidence ? `. ${f.evidence}` : ""}`,
      ...(f.firstTry ? [`- **First try, not reproduced:** ${f.firstTry}`] : []),
      "- **Steps:**",
      ...f.steps.map((step, i) => `  ${i + 1}. ${step}`),
    );
    if (f.screenshot) lines.push("", `![Screenshot for finding ${f.id}](${encodeURI(f.screenshot)})`);
    lines.push("");
  }
  // The skill writes its debrief with "##" headings; nest them under ours.
  run.debriefs.forEach((text, i) => lines.push(`## Debrief, round ${i + 1}`, "", text.trim().replace(/^## /gm, "### "), ""));
  return lines.join("\n");
}

/** Requests our own limits stopped, from every session under dir. */
function blockedRequests(dir: string): string[] {
  const logs = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) => path.basename(name) === "blocked.log");
  return [...new Set(logs.flatMap((log) => readFileSync(path.join(dir, log), "utf8").trim().split("\n")))];
}

function runDir(out: string, name: string): string {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  const dir = path.resolve(out, `${name}-${stamp}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function sessionFacts(o: Common, outDir: string): string {
  return [
    "# Session",
    "",
    ...(o.url ? [`- App under test: ${o.url}`] : []),
    `- Context directories (read-only): ${o.contextDirs.join(", ") || "none"}`,
    ...(o.url ? [`- Budget: ${o.maxActions} browser actions and ${o.minutes} minutes. You will be told when it is nearly spent.`] : []),
    ...(o.url ? [`- Screenshots: pass a plain file name such as \`finding-1.png\`. It is saved in ${outDir}.`] : []),
    ...(o.url && limitText(o.limits) ? [`- Limits: the browser refuses ${limitText(o.limits)}. Such a request fails with ERR_BLOCKED_BY_CLIENT. That is the limit at work, not a bug.`] : []),
  ].join("\n");
}

const limitText = ({ block, allowChanges }: Limits) =>
  [...(allowChanges ? [] : ["every request that could change data"]), ...block].join(", ");

/** What the next session should know, so that it looks somewhere new. */
export function handover(bugs: SavedBug[], findings: Finding[], debrief: string | undefined, errors: AppError[]): string {
  const known = [...bugs.filter((bug) => bug.state === "open"), ...findings];
  return [
    ...(known.length ? ["# Already known", "", "Do not report these again or spend time on them. A different problem in the same place is worth reporting.", "", ...known.map((k) => `- ${k.title} (${k.where})`), ""] : []),
    ...(errors.length ? ["# Errors to investigate", "", "The browser logged these and no finding explains them. Find out what causes each one and what it does to the user.", "", ...errors.map((e) => `- ${describeError(e)}`), ""] : []),
    ...(debrief ? ["# The round before yours", "", "Another tester explored this charter and wrote the debrief below. Start with what they did not cover and with oracles they did not use. Do not repeat their ideas.", "", debrief.trim().replace(/^## /gm, "### "), ""] : []),
  ].join("\n");
}

async function explore(client: CopilotClient, charterPath: string, o: Common) {
  if (!o.url) throw new Error("explore needs --url <address of the running app>");
  if (o.contextDirs.length === 0) throw new Error("explore needs at least one --context <dir> of docs, tickets or code");
  const charter = readFileSync(charterPath, "utf8");
  const title = /^#\s+(.+)$/m.exec(charter)?.[1] ?? path.basename(charterPath);
  const bugs = loadBugs(o.bugs);
  const outDir = runDir(o.out, path.basename(charterPath, path.extname(charterPath)));
  const run: Run = { title, url: o.url, model: o.model, started: new Date().toISOString(), actions: 0, findings: [], errors: [], blocked: [], failures: [], debriefs: [] };
  const { findings, failures, debriefs } = run;

  console.log(`Exploring: ${title}\nRun folder: ${outDir}\nThe browser refuses: ${limitText(o.limits) || "nothing"}`);
  for (let round = 1; round <= o.rounds; round++) {
    const before = findings.length;
    const sessionDir = path.join(outDir, `round-${round}`);
    console.log(`\nRound ${round} of at most ${o.rounds}\n`);
    try {
      const session = await runSkill(client, {
        ...o,
        outDir: sessionDir,
        skill: "exploratory-testing",
        prompt: [`# Charter\n\n${charter.trim()}`, sessionFacts(o, sessionDir), handover(bugs, findings, debriefs.at(-1), run.errors)].join("\n\n").trim(),
        tools: [reportFindingTool(findings, outDir, sessionDir, o.contextDirs)],
      });
      debriefs.push(session.text);
      run.actions += session.actions;
      run.model = session.model;
    } catch (error) {
      failures.push(`Round ${round} stopped: ${message(error)}`);
      break;
    }
    run.errors = unexplained(appErrors(outDir), findings);
    if (findings.length === before && run.errors.length === 0) break;
  }

  for (const finding of findings) {
    console.log(`\nChecking #${finding.id} ${finding.title}\n`);
    const { id, screenshot, ...claim } = finding;
    Object.assign(finding, await check(client, claim, o, path.join(outDir, `check-${id}`), failures));
    saveFindings(findings, outDir);
  }

  run.errors = unexplained(appErrors(outDir), findings);
  run.blocked = blockedRequests(outDir);
  const report = path.join(outDir, "report.md");
  writeFileSync(report, renderReport(run));
  const confirmed = findings.filter(isBug).length;
  if (confirmed) saveBugs(o.bugs, rememberBugs(bugs, findings, new Date().toISOString()));
  if (failures.length) process.exitCode = 1;
  console.log(`\n${confirmed} bug(s), ${findings.length - confirmed} for a human, ${run.errors.length} unexplained error(s). Report: ${report}`);
}

async function recheck(client: CopilotClient, o: Common) {
  if (!o.url) throw new Error("recheck needs --url <address of the running app>");
  const bugs = loadBugs(o.bugs);
  if (bugs.length === 0) throw new Error(`no saved bugs in ${o.bugs}`);
  const outDir = runDir(o.out, "recheck");
  const failures: string[] = [];
  const results: { result: string; bug: SavedBug; check: Check }[] = [];
  for (const [i, bug] of bugs.entries()) {
    console.log(`\nRe-checking ${i + 1} of ${bugs.length}: ${bug.title}\n`);
    const { state, firstSeen, lastChecked, evidence, ...claim } = bug;
    const checked = await check(client, claim, o, path.join(outDir, `bug-${i + 1}`), failures);
    const result = recheckResult(state, checked);
    console.log(`RESULT ${result}`);
    if (result === "fixed") bug.state = "fixed";
    if (result === "back") bug.state = "open";
    if (result !== "not checked") bug.lastChecked = new Date().toISOString();
    saveBugs(o.bugs, bugs);
    results.push({ result, bug, check: checked });
  }
  const order = ["back", "not checked", "needs a human", "still there", "fixed"];
  results.sort((a, b) => order.indexOf(a.result) - order.indexOf(b.result));
  const report = path.join(outDir, "report.md");
  writeFileSync(report, [
    "# Re-check of saved bugs",
    "",
    `App: ${o.url} · Bugs: ${o.bugs}`,
    "",
    ...failures.map((f) => `- **Warning:** ${f}`),
    ...results.flatMap(({ result, bug, check: c }) => [
      `## ${result}: ${bug.title}`,
      "",
      `- **Severity:** ${bug.severity}`,
      `- **Check:** ${c.status ?? "no verdict"}${c.evidence ? `. ${c.evidence}` : ""}`,
      ...(c.firstTry ? [`- **First try, not reproduced:** ${c.firstTry}`] : []),
      "",
    ]),
  ].join("\n"));
  // A bug that came back, or one nobody could check, must not pass quietly in a pipeline.
  if (results.some(({ result }) => result === "back" || result === "not checked")) process.exitCode = 1;
  console.log(`\n${order.map((r) => `${r}: ${results.filter((x) => x.result === r).length}`).join(", ")}. Report: ${report}`);
}

async function skill(client: CopilotClient, name: string, task: string | undefined, o: Common) {
  loadSkill(name); // fail on an unknown name before a run folder is made
  const outDir = runDir(o.out, name);
  const taskText = task && existsSync(task) ? readFileSync(task, "utf8") : task ?? "Carry out the skill on the context directories.";
  console.log(`Skill: ${name}\nRun folder: ${outDir}\n`);
  const { text } = await runSkill(client, { ...o, outDir, skill: name, prompt: `${taskText.trim()}\n\n${sessionFacts(o, outDir)}` });
  const output = path.join(outDir, "output.md");
  writeFileSync(output, text + "\n");
  console.log(`\nOutput: ${output}`);
}

const USAGE = `Usage:
  node src/cli.ts explore <charter.md> --url <app url> --context <dir> [--context <dir>...]
  node src/cli.ts recheck --url <app url> [--bugs <file>] [--context <dir>...]
  node src/cli.ts skill <name> [task text or file] [--url <app url>] [--context <dir>...]

Options:
  --max-actions <n>  browser actions per session (default 60)
  --minutes <n>      minutes per session (default 15)
  --rounds <n>       exploring sessions, each starting where the last one stopped (default 2)
  --bugs <file>      where confirmed bugs are kept between runs (default bugs.json)
  --block <rule>     refuse matching requests, for example "DELETE *" or "POST /api/payments*"; repeat it for more
  --allow-changes    on an app that is not on this machine, allow requests that can change data
  --model <id>       Copilot model (default auto)
  --headed           show the browser
  --out <dir>        where run folders go (default runs)

Skills: ${listSkills().join(", ")}`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      url: { type: "string" },
      context: { type: "string", multiple: true, default: [] },
      "max-actions": { type: "string", default: "60" },
      minutes: { type: "string", default: "15" },
      model: { type: "string", default: "auto" },
      headed: { type: "boolean", default: false },
      out: { type: "string", default: "runs" },
      rounds: { type: "string", default: "2" },
      bugs: { type: "string", default: "bugs.json" },
      block: { type: "string", multiple: true, default: [] },
      "allow-changes": { type: "boolean", default: false },
    },
  });
  const [command, first, second] = positionals;
  if (command !== "recheck" && (!first || (command !== "explore" && command !== "skill"))) {
    console.log(USAGE);
    process.exitCode = command ? 1 : 0;
    return;
  }

  const maxActions = Number(values["max-actions"]);
  const minutes = Number(values.minutes);
  if (!(maxActions > 0) || !(minutes > 0)) throw new Error("--max-actions and --minutes must be positive numbers");
  const rounds = Number(values.rounds);
  if (!Number.isInteger(rounds) || rounds < 1) throw new Error("--rounds must be a whole number, 1 or more");
  values.block.forEach(checkRule);
  if (values.url && !/^https?:$/.test(new URL(values.url).protocol)) throw new Error("--url must be an http or https address");
  const contextDirs = values.context.map((dir) => path.resolve(dir));
  for (const dir of contextDirs) {
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`--context is not a directory: ${dir}`);
  }
  const limits = { block: values.block, allowChanges: values["allow-changes"] || !values.url || isLocal(values.url) };
  const common: Common = { url: values.url, contextDirs, model: values.model, maxActions, minutes, headed: values.headed, out: values.out, limits, rounds, bugs: values.bugs };

  const client = new CopilotClient({ mode: "coding-agent" });
  await client.start();
  try {
    if (command === "explore") await explore(client, first, common);
    else if (command === "recheck") await recheck(client, common);
    else await skill(client, first, second, common);
  } finally {
    await client.stop();
  }
}

if (import.meta.main) {
  main().then(
    () => process.exit(process.exitCode ?? 0),
    (error) => {
      console.error(`Error: ${error instanceof Error ? error.message : error}`);
      process.exit(1);
    },
  );
}
