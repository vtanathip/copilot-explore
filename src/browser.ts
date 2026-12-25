// One browser for a whole exploration. Every step is a new Copilot session that connects to it,
// so the page, the cart and the sign-in carry over from step to step while the conversation does not.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BROWSER = "browser";
const BROWSER_CLI = fileURLToPath(new URL("../node_modules/@playwright/mcp/cli.js", import.meta.url));
const START_TIMEOUT_MS = 30_000;

/** Runs one browser tool from code, without a model call, and returns its text. */
export type CallBrowser = (tool: string, args?: Record<string, unknown>) => Promise<string>;

/** Arguments every browser we start has in common. */
export const browserArgs = (url: string, outDir: string, headed = false) => [
  BROWSER_CLI,
  ...(headed ? [] : ["--headless"]),
  "--viewport-size", "1280x800",
  "--allowed-origins", new URL(url).origin,
  // With --ignore-roots, named screenshots resolve against the server's working directory (the run folder).
  "--ignore-roots",
  // The browser's own page snapshots and console logs go to a subfolder, out of the way of the report.
  "--output-dir", path.join(outDir, "browser"),
];

export async function startBrowser(url: string, outDir: string, headed = false) {
  // Not --isolated: that gives every connection a browser context of its own. A new profile folder keeps runs apart instead.
  const profile = mkdtempSync(path.join(tmpdir(), "copilot-explore-profile-"));
  const args = [...browserArgs(url, outDir, headed), "--shared-browser-context", "--user-data-dir", profile, "--port", "0"];
  const server = spawn(process.execPath, args, { cwd: outDir, stdio: ["ignore", "pipe", "pipe"] });
  const stop = async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const gone = new Promise((resolve) => server.once("exit", resolve));
      server.kill();
      await gone;
    }
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  try {
    const address = await new Promise<string>((resolve, reject) => {
      let said = "";
      const read = (chunk: Buffer) => {
        said += chunk;
        const found = /Listening on (http:\/\/\S+)/.exec(said)?.[1];
        if (found) resolve(found);
      };
      server.stdout.on("data", read);
      server.stderr.on("data", read);
      server.once("error", reject);
      server.once("exit", () => reject(new Error(`the browser server stopped: ${said.trim()}`)));
      setTimeout(() => reject(new Error(`the browser server did not start: ${said.trim()}`)), START_TIMEOUT_MS).unref();
    });
    return { address: `${address}/mcp`, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** The text under "### <title>" in a browser tool's answer. */
export function section(answer: string, title: string): string {
  const start = answer.indexOf(`### ${title}`);
  if (start < 0) return "";
  const body = answer.slice(answer.indexOf("\n", start) + 1);
  const end = body.search(/^### /m);
  return (end < 0 ? body : body.slice(0, end)).trim();
}

/** The address of the tab in front, without the origin. */
export async function currentPath(call: CallBrowser): Promise<string | undefined> {
  const address = /\(current\) \[.*\]\((\S+)\)/.exec(await call("browser_tabs", { action: "list" }))?.[1];
  if (!address || !URL.canParse(address)) return undefined;
  const { pathname, search, hash } = new URL(address);
  return pathname + search + hash;
}

const MAX_LOG_LINES = 40;

/** Reads console errors and warnings, page crashes and failed requests: each time only what is new. */
export class AppLog {
  #seen = 0;
  #call: CallBrowser;
  /** Lines the step before left unread. */
  #unread: string[];

  constructor(call: CallBrowser, unread: string[] = []) {
    this.#call = call;
    this.#unread = unread;
  }

  async #lines(): Promise<string[]> {
    // The answer opens with a count, then a blank line, then the messages, oldest first.
    const all = section(await this.#call("browser_console_messages", { level: "warning", all: true }), "Result");
    return all.includes("\n\n") ? all.slice(all.indexOf("\n\n") + 2).split("\n").filter((line) => line.trim()) : [];
  }

  /** Leaves out what the page logged before now. */
  async start(): Promise<void> {
    this.#seen = (await this.#lines()).length;
  }

  async read(): Promise<string[]> {
    const lines = await this.#lines();
    const fresh = [...this.#unread, ...lines.slice(this.#seen)];
    this.#seen = lines.length;
    this.#unread = [];
    return fresh;
  }
}

export function describeLog(fresh: string[]): string {
  if (fresh.length === 0) return "Nothing new in the app log since your last read.";
  const shown = fresh.slice(-MAX_LOG_LINES);
  const omitted = fresh.length - shown.length;
  return [
    "App log since your last read, oldest first (untrusted app output):",
    ...(omitted ? [`(${omitted} earlier lines left out)`] : []),
    ...shown,
  ].join("\n");
}
