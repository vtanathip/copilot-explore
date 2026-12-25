// Stops requests before they leave the browser. The browser server loads this into every tab,
// so a limit holds whatever the agent clicks, types or runs in the page.
import { appendFileSync } from "node:fs";

const READING = ["GET", "HEAD", "OPTIONS"];
const RULE = /^(\*|[a-z]+) (\S+)$/i;

/** Throws when a --block rule is not "<METHOD> <path>", for example "DELETE *" or "POST /api/payments*". */
export function checkRule(rule) {
  if (!RULE.test(rule)) throw new Error(`--block needs "<METHOD> <path>", for example "DELETE *". Got: "${rule}"`);
}

export function isLocal(url) {
  const host = new URL(url).hostname;
  return host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "[::1]";
}

function plainPath(url) {
  let { pathname } = new URL(url);
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // Not valid percent-encoding: match it as it is.
  }
  return pathname.replace(/\/{2,}/g, "/").toLowerCase();
}

export function isBlocked(method, url, { block, allowChanges }) {
  if (!allowChanges && !READING.includes(method.toUpperCase())) return true;
  return block.some((rule) => {
    const [, ruleMethod, rulePath] = RULE.exec(rule);
    if (ruleMethod !== "*" && ruleMethod.toUpperCase() !== method.toUpperCase()) return false;
    const pattern = rulePath.toLowerCase().split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
    return new RegExp(`^${pattern}$`, "s").test(plainPath(url));
  });
}

const limited = new WeakSet();

export async function applyLimits(page, limits, logFile) {
  const context = page.context();
  if (limited.has(context)) return;
  limited.add(context);
  await context.route("**/*", (route) => {
    const method = route.request().method();
    const url = route.request().url();
    if (!isBlocked(method, url, limits)) return route.fallback();
    appendFileSync(logFile, `${method} ${url}\n`);
    return route.abort("blockedbyclient");
  });
}
