// Runs one skill in one Copilot session. Every skill gets the same guardrails:
// read-only file access to named directories, an allowlisted browser, limits on what it may send, and a budget.
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type {
  CopilotClient,
  PermissionRequest,
  PermissionRequestResult,
  Tool,
} from "@microsoft/copilot-sdk";

export const SKILLS_DIR = fileURLToPath(new URL("../skills", import.meta.url));
const BROWSER_CLI = fileURLToPath(new URL("../node_modules/@playwright/mcp/cli.js", import.meta.url));
const BROWSER = "browser";
const GRACE_MINUTES = 3; // time left for the final write-up after the budget is spent
const MAX_WAIT_MS = 60_000; // how long a browser call waits for the one before it

// Left out on purpose: browser_run_code_unsafe (runs code outside the page) and browser_file_upload (reads local files).
const BROWSER_TOOLS = [
  "browser_navigate", "browser_navigate_back", "browser_snapshot", "browser_click", "browser_type",
  "browser_fill_form", "browser_select_option", "browser_press_key", "browser_hover",
  "browser_handle_dialog", "browser_wait_for", "browser_tabs", "browser_resize", "browser_evaluate",
  "browser_console_messages", "browser_network_requests", "browser_network_request",
  "browser_take_screenshot",
];
// Looking at the page is free; only calls that can change it count against the budget.
const OBSERVING = /browser_(snapshot|console_messages|network_requests?|take_screenshot|wait_for)$/;

export function listSkills(): string[] {
  return readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/** Returns the skill's instructions, without the YAML front matter. */
export function loadSkill(name: string): string {
  // The name comes from the command line and becomes a path, so only plain names get through.
  if (!/^[a-z0-9-]+$/.test(name) || !listSkills().includes(name)) {
    throw new Error(`Unknown skill "${name}". Available: ${listSkills().join(", ")}`);
  }
  const text = readFileSync(path.join(SKILLS_DIR, name, "SKILL.md"), "utf8");
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
}

function real(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/** True when target is one of the roots or lies under one, after symlinks are resolved. */
export function isInside(roots: string[], target: string): boolean {
  const resolved = real(target);
  return roots.some((root) => {
    const relative = path.relative(real(root), resolved);
    return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
  });
}

const APPROVE: PermissionRequestResult = { kind: "approve-once" };
const reject = (feedback: string): PermissionRequestResult => ({ kind: "reject", feedback });

/** The trust boundary: what the agent may do, whatever the skill or the page tells it. */
export function decide(request: PermissionRequest, readRoots: string[], cwd: string): PermissionRequestResult {
  switch (request.kind) {
    case "read":
      return isInside(readRoots, path.resolve(cwd, request.resolvedPath ?? request.path))
        ? APPROVE
        : reject(`You may only read files under: ${readRoots.join(", ")}`);
    case "mcp":
      return request.serverName === BROWSER ? APPROVE : reject(`Only the "${BROWSER}" server is available: use the tools whose names start with ${BROWSER}-browser_.`);
    case "custom-tool":
      return APPROVE;
    default:
      return reject("This agent is read-only: no shell commands, file writes, web fetches or memory.");
  }
}

/** What the browser may send: see limits.js. */
export type Limits = { block: string[]; allowChanges: boolean };

/** Writes the setup file the browser server runs in every tab. A file, because the server passes it nothing but the page. */
function limitsFile(outDir: string, limits: Limits): string {
  const file = path.join(outDir, "browser-limits.mjs");
  const [module, rules, log] = [new URL("./limits.js", import.meta.url).href, limits, path.join(outDir, "blocked.log")].map((v) => JSON.stringify(v));
  writeFileSync(file, `import { applyLimits } from ${module};\nexport default ({ page }) => applyLimits(page, ${rules}, ${log});\n`);
  return file;
}

export function browserServer(url: string, outDir: string, limits: Limits, headed = false) {
  return {
    type: "local" as const,
    command: process.execPath,
    args: [
      BROWSER_CLI,
      "--isolated",
      ...(headed ? [] : ["--headless"]),
      "--viewport-size", "1280x800",
      "--allowed-origins", new URL(url).origin,
      "--init-page", limitsFile(outDir, limits),
      // A service worker could send requests that the limits never see.
      "--block-service-workers",
      // With --ignore-roots, named screenshots resolve against the server's working directory (the session's folder).
      "--ignore-roots",
      // The browser's own page snapshots and console logs go to a subfolder, out of the way of the report.
      "--output-dir", path.join(outDir, "browser"),
    ],
    workingDirectory: outDir,
    tools: BROWSER_TOOLS,
  };
}

export type RunOptions = {
  skill: string;
  prompt: string;
  /** This session's own folder. Screenshots and browser logs land here; the agent may read it. */
  outDir: string;
  /** Directories of code, docs and tickets the agent may read. */
  contextDirs: string[];
  /** App under test. Without it the session gets no browser. */
  url?: string;
  tools?: Tool<any>[];
  model: string;
  maxActions: number;
  minutes: number;
  headed?: boolean;
  limits: Limits;
};

export type RunResult = { text: string; actions: number; model: string; inputTokens: number; outputTokens: number };

export async function runSkill(client: CopilotClient, options: RunOptions): Promise<RunResult> {
  const cwd = options.contextDirs[0] ?? options.outDir;
  const readRoots = [...options.contextDirs, options.outDir, SKILLS_DIR];
  const deadline = Date.now() + options.minutes * 60_000;
  let actions = 0;
  let warned = false;

  mkdirSync(options.outDir, { recursive: true });
  const browser = options.url && browserServer(options.url, options.outDir, options.limits, options.headed);

  // The SDK runs the tool calls of one turn at the same time. Browser calls must take turns,
  // or the log is read before the click it should tell about has finished.
  const finish = new Map<string, () => void>();
  let previous: Promise<unknown> = Promise.resolve();
  const done = ({ toolCallId }: { toolCallId?: string }) => {
    finish.get(toolCallId ?? "")?.();
    finish.delete(toolCallId ?? "");
  };

  const session = await client.createSession({
    model: options.model,
    workingDirectory: cwd,
    // The chosen skill goes into the system message, so it is in force from the first turn.
    systemMessage: { content: loadSkill(options.skill) },
    // The other skills stay in the native catalog, where the agent can load one on demand.
    skills: { directories: [SKILLS_DIR], disabledSkills: [options.skill] },
    tools: { definitions: options.tools ?? [] },
    mcp: { servers: browser ? { [BROWSER]: browser } : {} },
    permissions: {
      onRequest: (request) => {
        const decision = decide(request, readRoots, cwd);
        if (decision.kind === "reject") console.log(`  ✗ refused ${request.kind} ${JSON.stringify(request).slice(0, 120)}`);
        return decision;
      },
    },
    hooks: {
      handlers: {
        onPreMcpToolCall: async ({ toolCallId, serverName }) => {
          // Calls to other servers are refused after this hook, and a refused call never reports that it is done.
          if (!toolCallId || serverName !== BROWSER) return;
          const before = previous;
          previous = new Promise<void>((resolve) => finish.set(toolCallId, resolve));
          await Promise.race([before, sleep(MAX_WAIT_MS, undefined, { ref: false })]);
        },
        onPostToolUse: done,
        onPostToolUseFailure: done,
        onPreToolUse: ({ toolName, toolArgs }) => {
          console.log(`  · ${toolName} ${JSON.stringify(toolArgs ?? {}).slice(0, 100)}`);
          if (!toolName.includes("browser_")) return;
          const spent = Math.max(actions / options.maxActions, 1 - (deadline - Date.now()) / (options.minutes * 60_000));
          if (spent >= 1) {
            return {
              permissionDecision: "deny",
              permissionDecisionReason: "The session budget is spent. Stop using the browser and write your final message now.",
            };
          }
          if (!OBSERVING.test(toolName)) actions++;
          if (spent >= 0.8 && !warned) {
            warned = true;
            return { additionalContext: "About a fifth of the session budget is left. Finish what you are on, report what you have, then write your final message." };
          }
        },
      },
    },
  });

  const usage = { model: options.model, inputTokens: 0, outputTokens: 0 };
  session.on("assistant.usage", ({ data }) => {
    usage.model = data.model;
    usage.inputTokens += data.inputTokens ?? 0;
    usage.outputTokens += data.outputTokens ?? 0;
  });

  try {
    const reply = await session.sendAndWait({ prompt: options.prompt }, (options.minutes + GRACE_MINUTES) * 60_000);
    return { text: reply?.data.content ?? "", actions, ...usage };
  } catch (error) {
    // sendAndWait's timeout only stops waiting, so the turn has to be aborted by hand.
    if (!(error instanceof Error) || !error.message.startsWith("Timeout after")) throw error;
    await session.abort().catch(() => {});
    return { text: "_The session hit its hard time limit before it wrote a final message._", actions, ...usage };
  } finally {
    await session.disconnect().catch(() => {});
  }
}
