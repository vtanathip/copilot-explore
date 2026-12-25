// An exploration, built like e2e explore: a planner picks one flow at a time, a new conversation carries it out in
// the same browser, and the loop ends when the goal is covered or a budget runs out.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { defineTool } from "@microsoft/copilot-sdk";
import type { CopilotClient, CopilotSession, Tool } from "@microsoft/copilot-sdk";
import { decide, loadSkill, takeTurns } from "./agent.ts";
import { AppLog, BROWSER, currentPath, describeLog, startBrowser } from "./browser.ts";
import type { CallBrowser } from "./browser.ts";
import { CONTINUE, PLANNER_SYSTEM, SURVEY, planPrompt, planTool } from "./plan.ts";
import type { Decision, PlanRequest } from "./plan.ts";
import { renderReport } from "./report.ts";

export type StepStatus = "passed" | "failed" | "blocked" | "exhausted";
export type Step = { index: number; title: string; instruction: string; status: StepStatus; summary?: string; durationMs: number };
export type Finding = {
  id: number; step?: number; kind: "issue" | "warning"; severity: 1 | 2 | 3 | 4 | 5; title: string;
  expected: string; actual: string; reproduction: string[]; path?: string; screenshot?: string;
};
export type Ended = "finished" | "step-limit" | "time" | "stuck" | "aborted";
export type Run = {
  goal: string; url: string;
  /** The models that answered. With "auto", Copilot may pick another one for every session. */
  models: string[];
  started: string; maxSteps: number; timeoutMs: number;
  steps: Step[]; findings: Finding[]; ended: Ended; summary?: string; error?: string;
  durationMs: number; modelCalls: number; credits: number;
};

type Hooks = NonNullable<NonNullable<Parameters<CopilotClient["createSession"]>[0]>["hooks"]>["handlers"];

const STEP_MS = 240_000;
const FINISH_RESERVE_MS = 60_000; // kept back for the closing assessment
const MIN_STEP_MS = 45_000;
const PLAN_MS = 90_000;
const MIN_PLAN_MS = 30_000;
const FAILURES_IN_A_ROW = 3;

/** The planner finished without a usable decision. */
export class NoDecision extends Error {}

type Loop = {
  plan: (request: Omit<PlanRequest, "screen"> & { timeoutMs: number }) => Promise<Decision>;
  act: (step: Pick<Step, "index" | "title" | "instruction">, timeoutMs: number) => Promise<Pick<Step, "status" | "summary">>;
  now?: () => number;
};

/** Plans and runs steps until the run ends, and records them in `run`. */
export async function runSteps(run: Run, { plan, act, now = Date.now }: Loop): Promise<void> {
  const deadline = now() + run.timeoutMs;
  let planFailures = 0;
  const end = (ended: Ended, summary?: string) => void Object.assign(run, { ended, summary });
  for (;;) {
    const remainingMs = deadline - now();
    const stop = mustEnd(run, remainingMs);
    if (stop && remainingMs < MIN_PLAN_MS) return end(stop.ended);
    let decision: Decision;
    try {
      const timeoutMs = Math.max(MIN_PLAN_MS, Math.min(PLAN_MS, remainingMs));
      decision = await plan({ mustFinish: stop?.reason, remainingMs, timeoutMs });
      planFailures = 0;
    } catch (error) {
      if (!(error instanceof NoDecision)) throw error;
      if (stop) return end(stop.ended);
      if (++planFailures > 1) return end("aborted");
      decision = run.steps.length ? CONTINUE : SURVEY;
    }
    if (decision.kind === "finish") return end(stop?.ended ?? "finished", decision.summary);
    if (stop) return end(stop.ended);

    const room = deadline - now() - FINISH_RESERVE_MS;
    if (room < MIN_STEP_MS) return end("time");
    const step = { index: run.steps.length + 1, title: decision.title, instruction: decision.instruction };
    const started = now();
    const result = await act(step, Math.min(STEP_MS, room));
    run.steps.push({ ...step, ...result, durationMs: now() - started });
  }
}

function mustEnd(run: Run, remainingMs: number): { ended: Ended; reason: string } | undefined {
  if (run.steps.length >= run.maxSteps) return { ended: "step-limit", reason: `the step limit of ${run.maxSteps} is reached` };
  if (failuresInARow(run) >= FAILURES_IN_A_ROW) return { ended: "stuck", reason: `${FAILURES_IN_A_ROW} steps failed in a row without a finding` };
  if (remainingMs < FINISH_RESERVE_MS + MIN_STEP_MS) return { ended: "time", reason: "the time budget is nearly spent" };
}

/** A step that hit its limit or found something does not count as a failure, and does not break the row either. */
function failuresInARow({ steps, findings }: Run): number {
  let count = 0;
  for (const step of steps.toReversed()) {
    if (step.status === "passed") break;
    if (step.status !== "exhausted" && !findings.some((f) => f.step === step.index)) count++;
  }
  return count;
}

/** An agent that runs out of budget tends to call itself blocked. That is our limit at work, not a failure of the step. */
export const verdictStatus = (said: StepStatus, budget: "left" | "low" | "spent"): StepStatus =>
  said !== "passed" && (budget === "spent" || (budget === "low" && said === "blocked")) ? "exhausted" : said;

/** 1: the app has an issue. 2: the run says nothing about the app, because of an error or because no step got anywhere. */
export function exitCode({ error, steps, findings }: Run): 0 | 1 | 2 {
  if (error) return 2;
  if (findings.some((f) => f.kind === "issue")) return 1;
  return steps.every((step) => step.status === "blocked") ? 2 : 0;
}

const failure = (text: string) => ({ textResultForLlm: text, resultType: "failure" as const });
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Checks a reported finding. Returns what is wrong with it, or null. */
export function findingProblem(input: any): string | null {
  if (input.kind !== "issue" && input.kind !== "warning") return 'kind must be "issue" or "warning"';
  if (![1, 2, 3, 4, 5].includes(input.severity)) return "severity must be a number from 1 to 5";
  for (const field of ["title", "expected", "actual"]) if (typeof input[field] !== "string" || !input[field].trim()) return `${field} is missing`;
  if (!Array.isArray(input.reproduction) || input.reproduction.length === 0) return "reproduction must list the actions";
  return null;
}

const findingTool = (record: (input: any) => Promise<string>): Tool<any> =>
  defineTool("report_finding", {
    description: "Report one product defect you have evidence of: what you expected, what happened instead, and how to reach it. Call it the moment you have the evidence, once per distinct defect. Not for tool errors or refused actions. A screenshot of the current screen is added for you.",
    skipPermission: true,
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: 'A specific headline under 80 characters, for example "Checkout total shows $0.00 with two items in the cart".' },
        kind: { type: "string", enum: ["issue", "warning"], description: "issue: a defect a user would hit, such as a broken flow, wrong data or a dead control. warning: cosmetic or polish that blocks no task." },
        severity: { type: "integer", enum: [1, 2, 3, 4, 5], description: "5: a core journey is impossible, data is lost, or money or security is wrong. 4: a core feature is broken but has a workaround, or wrong money or quantities are shown. 3: a secondary feature is broken, or other content is wrong. 2: a cosmetic defect that blocks nothing. 1: trivial polish." },
        expected: { type: "string", description: "What a user would expect here, in one sentence." },
        actual: { type: "string", description: "What happens instead, in one sentence, quoting the evidence: the text on screen or the logged line." },
        reproduction: { type: "array", items: { type: "string" }, description: 'The actions that reach the defect from the start of the app, one short instruction each, for example "Open the cart".' },
      },
      required: ["title", "kind", "severity", "expected", "actual", "reproduction"],
    },
    handler: record,
  });

const completeTool = (complete: (status: StepStatus, summary: string) => void): Tool<any> =>
  defineTool("complete_step", {
    description: "End the step with your verdict. passed: you carried the charter out, however many defects you reported. failed: the app would not let you carry it out at all. blocked: something outside the app stopped you.",
    skipPermission: true,
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["passed", "failed", "blocked"] },
        summary: { type: "string", description: "One to three sentences for the planner of the next step: what was covered, what was found, and what looks worth exploring next." },
      },
      required: ["status", "summary"],
    },
    handler: ({ status, summary }: { status: StepStatus; summary: string }) => {
      if (!["passed", "failed", "blocked"].includes(status) || !summary) return failure("Not accepted: give a status (passed, failed or blocked) and a summary.");
      complete(status, summary.trim());
      return "Accepted. Stop here.";
    },
  });

// What the agent may do in the browser. No JavaScript in the page, no file upload, and the log only through read_app_log.
const STEP_BROWSER_TOOLS = [
  "browser_snapshot", "browser_click", "browser_type", "browser_fill_form", "browser_select_option", "browser_press_key",
  "browser_hover", "browser_drag", "browser_navigate", "browser_navigate_back", "browser_tabs", "browser_resize",
  "browser_wait_for", "browser_handle_dialog", "browser_take_screenshot",
];
const LOOKING = /browser_(snapshot|take_screenshot|wait_for)$/;
const MAX_SCREEN = 262_144;
const SAME_CALL_WARN = 3;
const SAME_CALL_STOP = 5;

export type ExploreOptions = {
  goal: string; url: string; outDir: string; model: string; maxSteps: number; minutes: number; maxActions: number; headed: boolean;
  /** Text about the app, for the planner and every step. */
  context: string;
};

export async function explore(client: CopilotClient, o: ExploreOptions): Promise<Run> {
  const started = Date.now();
  const run: Run = {
    goal: o.goal, url: o.url, models: [], started: new Date(started).toISOString(), maxSteps: o.maxSteps, timeoutMs: o.minutes * 60_000,
    steps: [], findings: [], ended: "aborted", durationMs: 0, modelCalls: 0, credits: 0,
  };
  mkdirSync(o.outDir, { recursive: true });
  // Written after every finding and step, so a run that is cut short keeps what it has.
  const save = () => {
    run.durationMs = Date.now() - started;
    writeFileSync(path.join(o.outDir, "report.json"), JSON.stringify(run, null, 2) + "\n");
    writeFileSync(path.join(o.outDir, "report.md"), renderReport(run));
  };

  let interrupt = () => {};
  const interrupted = new Promise<never>((_, reject) => {
    interrupt = () => reject(new Error("interrupted"));
  });
  process.once("SIGINT", interrupt);
  const browser = await startBrowser(o.url, o.outDir, o.headed);
  try {
    await Promise.race([exploreIn(client, o, run, browser.address, save), interrupted]);
  } catch (error) {
    run.ended = "aborted";
    run.error = message(error);
  } finally {
    process.off("SIGINT", interrupt);
    await browser.stop();
    save();
  }
  return run;
}

async function exploreIn(client: CopilotClient, o: ExploreOptions, run: Run, address: string, save: () => void) {
  // Servers from the user's own Copilot settings have no part in this, and starting them for every step is slow.
  const { servers } = await client.rpc.mcp.config.list();
  const disabledServers = Object.keys(servers).filter((name) => name !== BROWSER);
  const context = o.context && `\n\n<project-context>\n${o.context}\n</project-context>`;

  const open = async (system: string, tools: Tool<any>[], browserTools: string[] | null, hooks?: Hooks) => {
    const session = await client.createSession({
      model: o.model,
      workingDirectory: o.outDir,
      systemMessage: { mode: "replace", content: system + context },
      tools: {
        definitions: tools,
        // The whole list of what the agent can do: no files, no shell, no web.
        availableTools: [...tools.map((tool) => `custom:${tool.name}`), ...(browserTools ?? []).map((name) => `mcp:${BROWSER}-${name}`)],
      },
      mcp: { servers: browserTools ? { [BROWSER]: { type: "http", url: address, tools: ["*"] } } : {}, disabledServers },
      permissions: { onRequest: (request) => decide(request, [], o.outDir) },
      ...(hooks ? { hooks: { handlers: hooks } } : {}),
    });
    session.on("assistant.usage", ({ data }) => {
      if (!run.models.includes(data.model)) run.models.push(data.model);
      run.modelCalls++;
      run.credits += (data.copilotUsage?.totalNanoAiu ?? 0) / 1e9;
    });
    return session;
  };
  const caller = (session: CopilotSession): CallBrowser => async (toolName, args = {}) => {
    const result = await session.rpc.mcp.callTool({ serverName: BROWSER, toolName, arguments: args as any });
    return ((result?.content ?? []) as { text?: string }[]).map((part) => part.text ?? "").join("\n");
  };

  // This session never talks to a model. It keeps the browser open between steps.
  const keeper = await open("", [], []);
  const callKeeper = caller(keeper);
  await callKeeper("browser_navigate", { url: o.url });
  let screen = (await callKeeper("browser_snapshot")).slice(0, MAX_SCREEN);
  let unread: string[] = [];

  const plan: Loop["plan"] = async ({ timeoutMs, ...request }) => {
    save();
    const { promise: answered, resolve } = Promise.withResolvers<void>();
    let decision: Decision | undefined;
    const session = await open(PLANNER_SYSTEM, [planTool((made) => { decision = made; resolve(); })], null);
    try {
      await converse(session, planPrompt(run, { ...request, screen }), timeoutMs, answered);
    } finally {
      await session.disconnect().catch(() => {});
    }
    if (!decision) throw new NoDecision("the planner gave no decision");
    if (decision.kind === "step") console.log(`\n${run.steps.length + 1}. ${decision.title}\n   ${decision.instruction.replace(/\s+/g, " ")}`);
    return decision;
  };

  const act: Loop["act"] = async (step, timeoutMs) => {
    const { promise: answered, resolve } = Promise.withResolvers<void>();
    const began = Date.now();
    let verdict: Pick<Step, "status" | "summary"> | undefined;
    let call: CallBrowser = callKeeper;
    let log = new AppLog(call);

    const record = async (input: any) => {
      const problem = findingProblem(input);
      if (problem) return failure(`Not recorded: ${problem}.`);
      const id = run.findings.length + 1;
      const { kind, severity, title, expected, actual, reproduction } = input;
      const finding: Finding = { id, step: step.index, kind, severity, title: title.trim(), expected, actual, reproduction: reproduction.map(String) };
      run.findings.push(finding);
      const screenshot = `finding-${id}.png`;
      finding.path = await currentPath(call).catch(() => undefined);
      if (await call("browser_take_screenshot", { filename: screenshot }).then((text) => !text.includes("### Error"), () => false)) finding.screenshot = screenshot;
      save();
      console.log(`   ⚑ ${SEVERITY[finding.severity]} ${finding.kind}: ${finding.title}${finding.path ? ` (${finding.path})` : ""}`);
      return `Finding ${id} recorded. Do not report it again. Continue the charter or complete the step.`;
    };
    const reload = async () => {
      await call("browser_evaluate", { function: "() => location.reload()" });
      await call("browser_wait_for", { time: 1 });
      return call("browser_snapshot");
    };
    let budget: "left" | "low" | "spent" = "left";
    const turns = takeTurns();
    const tools = [
      findingTool(record as any),
      defineTool("read_app_log", {
        description: "Read what the app logged since your last read: console errors and warnings, uncaught exceptions, failed requests and HTTP error responses. Use it after a submit, a save, or a screen that loads data, and when something looks off.",
        skipPermission: true,
        parameters: { type: "object", properties: {} },
        handler: async () => describeLog(await log.read()),
      }),
      defineTool("reload_page", {
        description: "Really reload the current page, as the browser's reload button does. Going to the address you are already on may not.",
        skipPermission: true,
        parameters: { type: "object", properties: {} },
        handler: reload,
      }),
      completeTool((status, summary) => { verdict = { status: verdictStatus(status, budget), summary }; resolve(); }),
    ].map((tool): Tool<any> => ({
      ...tool,
      // Our own tools take turns with the browser calls, so a screenshot never shows the moment before the click.
      handler: async (args: any, invocation: any) => {
        await turns.begin(invocation.toolCallId);
        try {
          return await (tool.handler as any)(args, invocation);
        } finally {
          turns.end(invocation.toolCallId);
        }
      },
    }));

    const callsBefore = run.modelCalls;
    let actions = 0;
    let last = "";
    let repeats = 0;
    const session = await open(loadSkill("exploratory-testing"), tools, STEP_BROWSER_TOOLS, {
      onPreMcpToolCall: async ({ toolCallId, serverName }) => {
        if (toolCallId && serverName === BROWSER) await turns.begin(toolCallId);
      },
      onPostToolUse: ({ toolCallId }) => turns.end(toolCallId),
      onPostToolUseFailure: ({ toolCallId }) => turns.end(toolCallId),
      onPreToolUse: ({ toolName, toolArgs }) => {
        const args = JSON.stringify(toolArgs ?? {});
        console.log(`   · ${toolName.replace(`${BROWSER}-browser_`, "")} ${args.slice(0, 110)}`);
        if (toolName === "complete_step" || toolName === "report_finding") return;
        repeats = last === toolName + args ? repeats + 1 : 1;
        last = toolName + args;
        const deny = (reason: string) => ({ permissionDecision: "deny" as const, permissionDecisionReason: `${reason} Call complete_step now with your best verdict.` });
        if (repeats >= SAME_CALL_STOP) return deny(`You made this same call ${repeats} times in a row, and repeating it will not make progress.`);
        const spent = Math.max(actions / o.maxActions, (run.modelCalls - callsBefore) / o.maxActions, (Date.now() - began) / (timeoutMs - 30_000));
        if (spent >= 1) {
          budget = "spent";
          return deny("The budget of this step is spent.");
        }
        if (!LOOKING.test(toolName)) actions++;
        if (spent >= 0.85 && budget === "left") {
          budget = "low";
          return { additionalContext: "This step is nearly out of budget. Report what you have, then call complete_step." };
        }
        if (repeats >= SAME_CALL_WARN) return { additionalContext: "You keep making the same call. Change your approach, or call complete_step." };
      },
    });
    try {
      call = caller(session);
      log = new AppLog(call, unread);
      await log.start();
      screen = (await call("browser_snapshot")).slice(0, MAX_SCREEN);
      const prompt = stepPrompt(run, step.instruction, screen);
      let how = await converse(session, prompt, timeoutMs, answered);
      if (how === "silent") {
        const left = timeoutMs - (Date.now() - began);
        if (left > 10_000) how = await converse(session, "Your last reply had no tool call, so nothing happened. Continue with a tool call, or call complete_step with your verdict.", left, answered);
      }
      verdict ??= { status: "exhausted", summary: how === "timeout" ? "The step ran out of time before it was completed." : "The step ended without a verdict." };
      screen = (await call("browser_snapshot").catch(() => screen)).slice(0, MAX_SCREEN);
      unread = await log.read().catch(() => []);
    } catch (error) {
      verdict ??= { status: "blocked", summary: `The step broke off: ${message(error)}` };
    } finally {
      await session.disconnect().catch(() => {});
    }
    console.log(`   ${verdict.status === "passed" ? "✓" : "×"} ${verdict.status}, ${actions} actions, ${Math.round((Date.now() - began) / 1000)} s: ${verdict.summary}`);
    return verdict;
  };

  await runSteps(run, { plan, act });
}

export const SEVERITY = { 5: "critical", 4: "high", 3: "medium", 2: "low", 1: "trivial" };

export function stepPrompt(run: Run, instruction: string, screen: string): string {
  const reported = run.findings.map((f) => f.title);
  return [
    `Test: ${run.goal}`,
    ...(reported.length ? [`Step parameters:\n${JSON.stringify({ reportedFindings: reported })}`] : []),
    ...(run.steps.length ? [`Previously completed steps:\n${run.steps.map((s) => `${s.index}. ${s.title}, ${s.status}${s.summary ? `: ${s.summary.slice(0, 700)}` : ""}`).join("\n")}`] : []),
    `Execute this test step: ${instruction}`,
    `<screen>\n${screen}\n</screen>`,
  ].join("\n\n");
}

/** Sends a prompt and waits until the agent answered through a tool, went silent, or ran out of time. */
async function converse(session: CopilotSession, prompt: string, timeoutMs: number, answered: Promise<void>): Promise<"answered" | "silent" | "timeout"> {
  const turn = session.sendAndWait({ prompt }, timeoutMs).then(
    () => "silent" as const,
    (error) => {
      if (message(error).startsWith("Timeout after")) return "timeout" as const;
      throw error;
    },
  );
  const how = await Promise.race([answered.then(() => "answered" as const), turn]);
  // The answer is in, or time is up: do not pay for another turn.
  if (how !== "silent") await session.abort().catch(() => {});
  return how;
}
