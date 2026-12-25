import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { decide, listSkills, loadSkill, takeTurns } from "./agent.ts";
import { AppLog, currentPath, describeLog, section } from "./browser.ts";
import { readContext, readGoal } from "./cli.ts";
import { NoDecision, exitCode, findingProblem, runSteps, stepPrompt, verdictStatus } from "./explore.ts";
import type { Finding, Run, Step, StepStatus } from "./explore.ts";
import { planPrompt, readDecision } from "./plan.ts";
import type { Decision } from "./plan.ts";
import { ordered, renderReport } from "./report.ts";

const tmp = mkdtempSync(path.join(tmpdir(), "copilot-explore-"));
const context = path.join(tmp, "context");
const secret = path.join(tmp, "secret");
mkdirSync(context);
mkdirSync(secret);
writeFileSync(path.join(context, "doc.md"), "Codes are not case-sensitive.");
writeFileSync(path.join(context, "server.js"), "const KEY = 1;");
writeFileSync(path.join(secret, "key.txt"), "key");
symlinkSync(secret, path.join(context, "link"));

const newRun = (over: Partial<Run> = {}): Run => ({
  goal: "Explore checkout", url: "http://localhost:1", models: ["m"], started: "now", maxSteps: 8, timeoutMs: 600_000,
  steps: [], findings: [], ended: "aborted", durationMs: 0, modelCalls: 0, credits: 0, ...over,
});
const finding = (over: Partial<Finding> = {}): Finding => ({
  id: 1, step: 1, kind: "issue", severity: 4, title: "Total is wrong", expected: "$10", actual: "$12", reproduction: ["Open the cart"], ...over,
});
const step: Decision = { kind: "step", title: "Cart", instruction: "Change a quantity" };

/** Runs the loop with a scripted planner and explorer, and a clock that only moves when a step says so. */
async function play(run: Run, plans: (Decision | Error)[], results: { status: StepStatus; takes?: number; finds?: boolean }[] = []) {
  let clock = 0;
  const asked: { mustFinish?: string }[] = [];
  const acted: string[] = [];
  const limits: number[] = [];
  await runSteps(run, {
    now: () => clock,
    plan: async (request) => {
      asked.push(request);
      const next = plans.length > 1 ? plans.shift()! : plans[0];
      if (next instanceof Error) throw next;
      return next;
    },
    act: async ({ index, title }, timeoutMs) => {
      acted.push(title);
      limits.push(timeoutMs);
      const result = (results.length > 1 ? results.shift() : results[0]) ?? { status: "passed" as const };
      clock += result.takes ?? 1_000;
      if (result.finds) run.findings.push(finding({ id: index, step: index }));
      return { status: result.status, summary: "did it" };
    },
  });
  return { asked, acted, limits };
}

test("the run ends when the planner finishes, and keeps its assessment", async () => {
  const run = newRun();
  await play(run, [step, step, { kind: "finish", summary: "Checkout works." }]);
  assert.deepEqual([run.ended, run.summary, run.steps.length], ["finished", "Checkout works.", 2]);
});

test("the run ends at the step limit, and the planner is told to finish", async () => {
  const run = newRun({ maxSteps: 2 });
  const { asked } = await play(run, [step, step, { kind: "finish", summary: "Out of steps." }]);
  assert.deepEqual([run.ended, run.summary, run.steps.length], ["step-limit", "Out of steps.", 2]);
  assert.match(asked.at(-1)!.mustFinish!, /step limit of 2/);
});

test("the run ends when time is nearly spent, with a minute kept for the assessment", async () => {
  const run = newRun();
  const { limits } = await play(run, [step], [{ status: "passed", takes: 240_000 }]);
  assert.equal(run.ended, "time");
  assert.deepEqual(limits, [240_000, 240_000, 60_000], "a step gets four minutes at most, the last one what is left");
  const short = newRun({ timeoutMs: 180_000 });
  assert.deepEqual((await play(short, [step], [{ status: "passed", takes: 100_000 }])).limits, [120_000], "and never the last minute");
});

test("three failed steps in a row without a finding end the run as stuck", async () => {
  const stuck = newRun();
  await play(stuck, [step], [{ status: "failed" }, { status: "exhausted" }, { status: "blocked" }, { status: "failed" }]);
  assert.deepEqual([stuck.ended, stuck.steps.length], ["stuck", 4], "a step at its limit neither counts nor resets");
  const productive = newRun({ maxSteps: 5 });
  await play(productive, [step], [{ status: "failed", finds: true }]);
  assert.equal(productive.ended, "step-limit", "a failed step that found something does not count");
});

test("a step stopped by its budget ended at its limit; it did not fail", () => {
  assert.equal(verdictStatus("blocked", "spent"), "exhausted");
  assert.equal(verdictStatus("failed", "spent"), "exhausted");
  assert.equal(verdictStatus("blocked", "low"), "exhausted");
  assert.equal(verdictStatus("failed", "low"), "failed", "the app really refused");
  assert.equal(verdictStatus("blocked", "left"), "blocked");
  assert.equal(verdictStatus("passed", "spent"), "passed");
});

test("a planner without a decision is replaced once by a standard step, and twice in a row ends the run", async () => {
  const once = newRun();
  const first = await play(once, [new NoDecision(), step, new NoDecision(), { kind: "finish", summary: "Done with it." }]);
  assert.deepEqual(first.acted, ["Survey the app", "Cart", "Continue exploring"]);
  assert.equal(once.ended, "finished");
  const twice = newRun();
  await play(twice, [new NoDecision()]);
  assert.deepEqual([twice.ended, twice.steps.length], ["aborted", 1]);
  await assert.rejects(play(newRun(), [new Error("no credits left")]), /no credits left/, "a real error is not hidden");
});

test("exit code: 1 for an issue, 2 when the app was not tested, otherwise 0", () => {
  const steps = (...statuses: StepStatus[]) => statuses.map((status, i): Step => ({ index: i + 1, title: "t", instruction: "i", status, durationMs: 1 }));
  assert.equal(exitCode(newRun({ ended: "finished", steps: steps("passed") })), 0);
  assert.equal(exitCode(newRun({ ended: "finished", steps: steps("passed"), findings: [finding({ kind: "warning" })] })), 0);
  assert.equal(exitCode(newRun({ ended: "time", steps: steps("passed"), findings: [finding()] })), 1);
  assert.equal(exitCode(newRun({ ended: "stuck", steps: steps("blocked", "blocked", "blocked") })), 2);
  assert.equal(exitCode(newRun({ ended: "finished" })), 2, "nothing was tested");
  assert.equal(exitCode(newRun({ ended: "aborted", steps: steps("passed") })), 0, "only the planner gave up; the steps still count");
  assert.equal(exitCode(newRun({ ended: "aborted", steps: steps("passed"), findings: [finding()], error: "no credits" })), 2);
});

test("the planner's answer is repaired where possible and refused otherwise", () => {
  assert.deepEqual(readDecision({ decision: "step", instruction: "Check totals. Then more." }), { kind: "step", title: "Check totals", instruction: "Check totals. Then more." });
  assert.deepEqual(readDecision({ decision: "step", title: "Cart" }), { kind: "step", title: "Cart", instruction: "Cart" });
  assert.equal(typeof readDecision({ decision: "step" }), "string");
  assert.equal(typeof readDecision({ decision: "finish", summary: "ok" }), "string");
  assert.equal(typeof readDecision({}), "string");
});

test("planner and explorer hear about earlier steps and findings", () => {
  const run = newRun({ findings: [finding()], steps: [{ index: 1, title: "Cart", instruction: "i", status: "exhausted", summary: "The badge looked odd", durationMs: 1 }] });
  const plan = planPrompt(run, { remainingMs: 300_000, screen: "SCREEN" });
  for (const part of ["Goal: Explore checkout", "1 of 8 steps used, about 5 minute", "1. [ended at its limit] Cart: The badge looked odd", "[issue, severity 4] Total is wrong", "<screen>\nSCREEN"]) assert.ok(plan.includes(part), part);
  assert.match(planPrompt(run, { mustFinish: "time is up", remainingMs: 0, screen: "" }), /must end now: time is up/);
  const prompt = stepPrompt(run, "Pay twice", "SCREEN");
  for (const part of ["Test: Explore checkout", '{"reportedFindings":["Total is wrong"]}', "1. Cart, exhausted: The badge looked odd", "Execute this test step: Pay twice"]) assert.ok(prompt.includes(part), part);
});

test("a finding needs every field", () => {
  const { id, step: _, ...input } = finding();
  assert.equal(findingProblem(input), null);
  for (const bad of [{ kind: "bug" }, { severity: 6 }, { severity: "4" }, { actual: " " }, { reproduction: [] }]) assert.ok(findingProblem({ ...input, ...bad }), JSON.stringify(bad));
});

test("the app log gives each line once, and a new step starts with what the last one left unread", async () => {
  let lines: string[] = ["[ERROR] old @ http://x/a:1"];
  const call = async () => `### Result\nTotal messages: ${lines.length} (Errors: 1, Warnings: 0)\n\n${lines.join("\n")}\n### Page\n- Page URL: http://x/`;
  const log = new AppLog(call, ["[ERROR] left over"]);
  await log.start();
  lines = [...lines, "TypeError: x is null", "    at f (http://x/a:2)"];
  assert.deepEqual(await log.read(), ["[ERROR] left over", "TypeError: x is null", "    at f (http://x/a:2)"]);
  assert.deepEqual(await log.read(), []);
  assert.match(describeLog([]), /Nothing new/);
  assert.match(describeLog(Array.from({ length: 50 }, (_, i) => `line ${i}`)), /10 earlier lines left out[\s\S]*line 49$/);
  lines = [];
  assert.deepEqual(await new AppLog(async () => "### Result\nTotal messages: 0 (Errors: 0, Warnings: 0)").read(), []);
});

test("browser answers are read by section, and the path comes from the tab in front", async () => {
  assert.equal(section("### Result\n42\n### Page\n- x", "Result"), "42");
  assert.equal(section("### Page\n- x", "Result"), "");
  assert.equal(await currentPath(async () => "### Result\n- 0: [A](http://x/a)\n- 1: (current) [Shop (new)](http://x/b?c=1#/cart)"), "/b?c=1#/cart");
  assert.equal(await currentPath(async () => "### Error"), undefined);
});

test("calls of one turn take turns, also after a failure", async () => {
  const turns = takeTurns();
  const order: string[] = [];
  const call = (id: string) => turns.begin(id).then(() => order.push(id));
  const calls = [call("click"), call("read log"), call("report")];
  await calls[0];
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(order, ["click"]);
  turns.end("click");
  turns.end("click"); // the hook and the tool may both say it is done
  await calls[1];
  turns.end("read log");
  await calls[2];
  assert.deepEqual(order, ["click", "read log", "report"]);
});

test("the goal is text or a file, and has a limit", () => {
  assert.equal(readGoal(undefined), "Explore the app and find bugs");
  assert.equal(readGoal("Check the cart"), "Check the cart");
  assert.equal(readGoal("Check the cart. ".repeat(40)).length, 639, "a long text is not taken for a file name");
  assert.equal(readGoal(path.join(context, "doc.md")), "Codes are not case-sensitive.");
  assert.throws(() => readGoal("x".repeat(2_001)), /at most 2000 characters/);
});

test("the context is documents only, and too much of it is an error", () => {
  const text = readContext([context]);
  assert.match(text, /--- doc\.md ---\nCodes are not case-sensitive\./);
  assert.ok(!text.includes("KEY"), "code in the folder is not sent");
  assert.equal(readContext([]), "");
  assert.throws(() => readContext([mkdtempSync(path.join(tmp, "empty-"))]), /no documents/);
  const big = path.join(tmp, "big.md");
  writeFileSync(big, "x".repeat(20_000));
  assert.throws(() => readContext([big]), /limit is 16384[\s\S]*20000 .*big\.md/);
});

test("the report lists issues before warnings, worst first, and says when a run broke off", () => {
  const findings = [finding({ id: 1, kind: "warning", severity: 5 }), finding({ id: 2, severity: 2 }), finding({ id: 3, severity: 5, title: "Paid | twice" })];
  assert.deepEqual(ordered(findings).map((f) => f.id), [3, 2, 1]);
  const report = renderReport(newRun({ findings, error: "no credits left", steps: [{ index: 1, title: "A | B", instruction: "i", status: "passed", summary: "ok", durationMs: 1 }] }));
  assert.match(report, /broke off.\*\* no credits left/);
  assert.match(report, /2 issues, 1 warnings/);
  assert.ok(report.includes("| 1 | A \\| B | passed | 1, 2, 3 | ok |"));
});

const kindOf = (request: object, roots = [context]) => decide(request as any, roots, context).kind;

test("a skill may read inside its context folders only, and an exploration may read nothing", () => {
  assert.equal(kindOf({ kind: "read", path: "doc.md" }), "approve-once");
  assert.equal(kindOf({ kind: "read", path: path.join(secret, "key.txt") }), "reject");
  assert.equal(kindOf({ kind: "read", path: "../secret/key.txt" }), "reject");
  assert.equal(kindOf({ kind: "read", path: "doc.md", resolvedPath: path.join(secret, "key.txt") }), "reject");
  assert.equal(kindOf({ kind: "read", path: "link/key.txt" }), "reject", "a symlink must not lead out");
  assert.equal(kindOf({ kind: "read", path: context + "-sibling/doc.md" }), "reject");
  assert.equal(kindOf({ kind: "read", path: "doc.md" }, []), "reject");
});

test("only the browser server and custom tools are approved; everything else is rejected", () => {
  assert.equal(kindOf({ kind: "mcp", serverName: "browser" }), "approve-once");
  assert.equal(kindOf({ kind: "mcp", serverName: "github" }), "reject");
  assert.equal(kindOf({ kind: "custom-tool" }), "approve-once");
  for (const kind of ["shell", "write", "url", "memory", "hook", "something-new"]) assert.equal(kindOf({ kind }), "reject", kind);
});

test("a skill loads without its front matter, and odd names are refused", () => {
  assert.ok(listSkills().includes("exploratory-testing"));
  assert.doesNotMatch(loadSkill("exploratory-testing"), /^---/);
  for (const name of ["../src", "nope", ""]) assert.throws(() => loadSkill(name), /Unknown skill/);
});
