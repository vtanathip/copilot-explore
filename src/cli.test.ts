import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { decide, listSkills, loadSkill, runSkill } from "./agent.ts";
import { handover, renderReport, reportFindingTool, verdictTool } from "./cli.ts";
import { checkRule, isBlocked, isLocal } from "./limits.js";
import { appErrors, loadBugs, quoteProblem, recheckResult, rememberBugs, saveBugs, unexplained } from "./protect.ts";
import type { Finding } from "./protect.ts";

const tmp = mkdtempSync(path.join(tmpdir(), "copilot-explore-"));
const context = path.join(tmp, "context");
const secret = path.join(tmp, "secret");
mkdirSync(context);
mkdirSync(secret);
writeFileSync(path.join(context, "doc.md"), "doc");
writeFileSync(path.join(secret, "key.txt"), "key");
symlinkSync(secret, path.join(context, "link"));

const kindOf = (request: object) => decide(request as any, [context], context).kind;

test("reads are allowed inside the context directory only", () => {
  assert.equal(kindOf({ kind: "read", path: "doc.md" }), "approve-once");
  assert.equal(kindOf({ kind: "read", path: context }), "approve-once");
  assert.equal(kindOf({ kind: "read", path: path.join(secret, "key.txt") }), "reject");
  assert.equal(kindOf({ kind: "read", path: "../secret/key.txt" }), "reject");
  assert.equal(kindOf({ kind: "read", path: "doc.md", resolvedPath: path.join(secret, "key.txt") }), "reject");
  assert.equal(kindOf({ kind: "read", path: "link/key.txt" }), "reject", "a symlink must not lead out");
  assert.equal(kindOf({ kind: "read", path: context + "-sibling/doc.md" }), "reject");
});

test("only the browser server and custom tools are approved; everything else is rejected", () => {
  assert.equal(kindOf({ kind: "mcp", serverName: "browser" }), "approve-once");
  assert.equal(kindOf({ kind: "mcp", serverName: "github" }), "reject");
  assert.equal(kindOf({ kind: "custom-tool" }), "approve-once");
  for (const kind of ["shell", "write", "url", "memory", "hook", "something-new"]) {
    assert.equal(kindOf({ kind }), "reject", kind);
  }
});

test("browser calls take turns, and a refused call to another server holds nobody up", async () => {
  const order: string[] = [];
  const client = {
    createSession: async ({ hooks: { handlers: h } }: any) => ({
      on() {},
      disconnect: async () => {},
      sendAndWait: async () => {
        const call = (toolCallId: string, serverName = "browser") =>
          h.onPreMcpToolCall({ toolCallId, serverName }).then(() => order.push(toolCallId));
        await call("other", "playwright"); // refused, so it never reports that it is done
        const calls = [call("click"), call("read log"), call("after a failure")];
        await calls[0];
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push("click done");
        h.onPostToolUse({ toolCallId: "click" });
        await calls[1];
        h.onPostToolUseFailure({ toolCallId: "read log" });
        await calls[2];
      },
    }),
  };
  await runSkill(client as any, {
    skill: "exploratory-testing", prompt: "", outDir: path.join(tmp, "turns"), contextDirs: [context], url: "http://localhost:1",
    model: "auto", maxActions: 1, minutes: 1, limits: { block: [], allowChanges: true },
  });
  assert.deepEqual(order, ["other", "click", "click done", "read log", "after a failure"]);
});

test("a skill loads without its front matter, and odd names are refused", () => {
  assert.ok(listSkills().includes("exploratory-testing"));
  const body = loadSkill("exploratory-testing");
  assert.ok(body.startsWith("# Exploratory testing"));
  assert.ok(!body.includes("description:"));
  assert.throws(() => loadSkill("../src"), /Unknown skill/);
  assert.throws(() => loadSkill("no-such-skill"), /Unknown skill/);
});

const finding = (over: Partial<Finding>): any => ({
  kind: "bug", severity: "low", title: "t", where: "/", observed: "o", oracle: "consistency", source: "s", steps: ["open"], ...over,
});
const call = (tool: any, args: object) => tool.handler(args, {});
writeFileSync(path.join(context, "rules.md"), "# Rules\n\nOrders of $50.00 or more, after any\ndiscount, **ship free**.\n");

test("a quote must really be in a file inside the context folders", () => {
  const problem = (file: string, quote: string) => quoteProblem(file, quote, [context]);
  assert.equal(problem("rules.md", "Orders of $50.00 or more, after any discount, ship free."), null, "line breaks and emphasis may differ");
  assert.equal(problem("context/rules.md", "orders of $50.00 or more"), null, "the folder's own name may be part of the path");
  assert.match(problem("rules.md", "Orders of $50.00 ... ship free")!, /does not contain/);
  assert.match(problem("rules.md", "ship free")!, /too short/);
  assert.match(problem("nope.md", "Orders of $50.00 or more")!, /no file/);
  assert.match(problem("../secret/key.txt", "key key key key")!, /no file/);
  assert.match(problem(path.join(secret, "key.txt"), "key key key key")!, /no file/);
  assert.match(problem("link/key.txt", "key key key key")!, /no file/, "a symlink must not lead out");
});

test("findings are saved at once; duplicates, bad values and false quotes are refused", () => {
  const run = path.join(tmp, "run");
  mkdirSync(run);
  const findings: Finding[] = [];
  const report = reportFindingTool(findings, run, path.join(run, "round-1"), [context]);
  assert.match(call(report, finding({ title: "Total is wrong", screenshot: "a.png" })), /Recorded as #1/);
  assert.equal(JSON.parse(readFileSync(path.join(run, "findings.json"), "utf8"))[0].screenshot, path.join("round-1", "a.png"));
  assert.equal(call(report, finding({ title: "total is WRONG" })).resultType, "failure");
  assert.equal(call(report, finding({ title: "Other", severity: "huge" })).resultType, "failure");
  assert.equal(call(report, finding({ title: "Other", file: "rules.md", quote: "Orders of $75.00 or more" })).resultType, "failure");
  assert.equal(call(report, finding({ title: "Other", file: "rules.md" })).resultType, "failure", "a file without a quote");
  assert.equal(findings.length, 1);
  assert.match(call(report, finding({ title: "Other", file: "rules.md", quote: "Orders of $50.00 or more" })), /Recorded as #2/);
});

test("a finding is only called intended when a real quote says so", () => {
  const result: any = {};
  const verdict = verdictTool(result, [context]);
  assert.equal(call(verdict, { status: "intended", evidence: "looks fine" }).resultType, "failure");
  assert.equal(call(verdict, { status: "intended", evidence: "e", file: "rules.md", quote: "shipping is never free" }).resultType, "failure");
  assert.equal(Object.keys(result).length, 0);
  call(verdict, { status: "intended", evidence: "e", file: "rules.md", quote: "Orders of $50.00 or more" });
  assert.equal(result.status, "intended");
});

test("errors in the browser logs are collected, and only those a finding mentions count as explained", () => {
  const run = path.join(tmp, "errors");
  mkdirSync(path.join(run, "round-1", "browser"), { recursive: true });
  writeFileSync(path.join(run, "round-1", "browser", "console-1.log"), [
    "[   10ms] [ERROR] Failed to load resource: the server responded with a status of 500 (Internal Server Error) @ http://localhost:4173/api/note:1",
    "[   20ms] [ERROR] Failed to load resource: the server responded with a status of 500 (Internal Server Error) @ http://localhost:4173/api/note:1",
    "[   30ms] [WARNING] slow @ http://localhost:4173/:1",
    "[   40ms] TypeError: Cannot read properties of null (reading 'focus')",
    "    at button.onclick (http://localhost:4173/:155:50)",
    "[   50ms] [ERROR] Failed to load resource: net::ERR_BLOCKED_BY_CLIENT @ http://localhost:4173/api/item/1:0",
  ].join("\n"));
  const errors = appErrors(run);
  assert.deepEqual(errors.map((e) => [e.url ?? e.text, e.status, e.count]), [
    ["http://localhost:4173/api/note", "500", 2],
    ["TypeError: Cannot read properties of null (reading 'focus')", undefined, 1],
  ]);
  const left = (observed: string) => unexplained(errors, [finding({ observed })]).length;
  assert.equal(left("nothing about errors"), 2);
  assert.equal(left("POST /api/note answered 500 but the page said saved"), 1);
  assert.equal(left("POST /api/note answered 400"), 2, "same address, other failure");
  assert.equal(left("the console shows Cannot read properties of null (reading 'focus')"), 1);
});

test("limits: rules match by method and path, and disguises do not help", () => {
  const blocked = (method: string, url: string, allowChanges = true) => isBlocked(method, "http://shop.test" + url, { block: ["DELETE *", "* /api/pay*", "POST /a.b"], allowChanges });
  for (const url of ["/api/pay", "/api/payments/1?x=1", "/API/Pay", "/api/%70ay", "/x/../api/pay", "/api//pay"]) assert.ok(blocked("POST", url), url);
  assert.ok(blocked("delete", "/anything"));
  assert.ok(!blocked("POST", "/api/cart"));
  assert.ok(!blocked("POST", "/aXb"), "a dot is a dot");
  assert.ok(!blocked("GET", "/api/cart", false));
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "PURGE"]) assert.ok(blocked(method, "/api/cart", false), method);
  assert.throws(() => checkRule("/api/payments"), /--block needs/);
  for (const url of ["http://localhost:3000", "http://127.0.0.1", "http://[::1]:80", "http://shop.localhost"]) assert.ok(isLocal(url), url);
  for (const url of ["https://shop.test", "https://localhost.evil.test", "http://10.0.0.5"]) assert.ok(!isLocal(url), url);
});

test("confirmed bugs are kept, and a re-check tells still there, fixed and back apart", () => {
  const file = path.join(tmp, "bugs.json");
  assert.deepEqual(loadBugs(file), []);
  const found = [finding({ id: 1, title: "A", status: "confirmed" }), finding({ id: 2, title: "B", status: "not-reproduced" }), finding({ id: 3, title: "C", kind: "question", status: "confirmed" })];
  saveBugs(file, rememberBugs([], found, "monday"));
  const saved = loadBugs(file);
  assert.deepEqual(saved.map((b) => [b.title, b.state, b.firstSeen]), [["A", "open", "monday"]]);
  const again = rememberBugs([{ ...saved[0], state: "fixed" }], found, "friday");
  assert.deepEqual(again.map((b) => [b.title, b.state, b.firstSeen, b.lastChecked]), [["A", "open", "monday", "friday"]]);
  writeFileSync(file, "not json");
  assert.throws(() => loadBugs(file), "a damaged file must stop the run, not be overwritten");

  assert.equal(recheckResult("open", { status: "confirmed" }), "still there");
  assert.equal(recheckResult("fixed", { status: "confirmed" }), "back");
  assert.equal(recheckResult("open", { status: "not-reproduced", firstTry: "x" }), "fixed");
  assert.equal(recheckResult("open", { status: "not-reproduced" }), "not checked", "one failed try is not proof");
  assert.equal(recheckResult("fixed", {}), "not checked");
});

test("the next round hears about known bugs, open errors and the last debrief", () => {
  const text = handover([{ ...finding({ title: "Old" }), state: "open" }, { ...finding({ title: "Gone" }), state: "fixed" }], [finding({ title: "New" })], "## Not covered\nreload", [{ text: "boom", count: 3 }]);
  for (const part of ["Old", "New", "boom, 3 times", "### Not covered"]) assert.ok(text.includes(part), part);
  assert.ok(!text.includes("Gone"), "a bug saved as fixed may be reported again");
  assert.equal(handover([], [], undefined, []), "");
});

test("the report calls only confirmed bugs bugs, and is written even when a session failed", () => {
  const run = { title: "T", url: "http://localhost", model: "m", started: "now", actions: 3, errors: [], blocked: [], failures: [], debriefs: ["## Covered\nx"] };
  const report = renderReport({
    ...run,
    findings: [
      finding({ id: 1, severity: "low", title: "Low one", status: "confirmed" }),
      finding({ id: 2, severity: "critical", title: "Critical | one", status: "confirmed", screenshot: "round-1/a b.png" }),
      finding({ id: 3, severity: "high", title: "Gone one", status: "not-reproduced", evidence: "second", firstTry: "first" }),
      finding({ id: 4, severity: "high", title: "Odd one", kind: "question", status: "confirmed" }),
    ],
    errors: [{ text: "boom", count: 2 }],
    blocked: ["DELETE http://localhost/x"],
  });
  const order = ["## Bugs (2)", "| 2 | critical", "| 1 | low", "## Needs a human (2)", "not-reproduced | high", "open question | high", "boom, 2 times", "DELETE http://localhost/x", "### #2", "### #1", "First try, not reproduced:** first", "### Covered"].map((part) => report.indexOf(part));
  assert.ok(order.every((position) => position >= 0), String(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(report.includes("Critical \\| one"), "pipes in table cells are escaped");
  assert.ok(report.includes("(round-1/a%20b.png)"));
  assert.ok(!report.includes("incomplete"));
  assert.match(renderReport({ ...run, findings: [], debriefs: [], failures: ["Round 1 stopped: no network"] }), /incomplete[\s\S]*no network/);
});
