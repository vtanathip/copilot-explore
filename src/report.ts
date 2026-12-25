// The report of an exploration, as markdown. Findings come first, worst first.
import { SEVERITY } from "./explore.ts";
import type { Finding, Run } from "./explore.ts";

const ENDED: Record<Run["ended"], string> = {
  finished: "the planner had covered the goal",
  "step-limit": "the step limit was reached",
  time: "the time budget ran out",
  stuck: "steps kept failing",
  aborted: "the run was cut short",
};

/** Issues before warnings, then by severity, then in the order they were found. */
export const ordered = (findings: Finding[]) =>
  findings.toSorted((a, b) => Number(a.kind === "warning") - Number(b.kind === "warning") || b.severity - a.severity || a.id - b.id);

export function renderReport(run: Run): string {
  const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\s+/g, " ");
  const issues = run.findings.filter((f) => f.kind === "issue").length;
  const lines = [
    "# Exploration report",
    "",
    `**Goal:** ${run.goal.replace(/\s+/g, " ")}`,
    "",
    `App: ${run.url} · Model: ${run.models.join(", ") || "none"} · Started: ${run.started} · ${Math.round(run.durationMs / 1000)} s · ${run.modelCalls} model calls · ${run.credits.toFixed(2)} credits`,
    "",
    ...(run.error ? [`**Warning: this run broke off.** ${run.error}`, ""] : []),
    `Ended after ${run.steps.length} of ${run.maxSteps} steps: ${ENDED[run.ended]}.`,
    "",
    "## Assessment",
    "",
    run.summary ?? "_The run ended without one._",
    "",
    `## Findings (${issues} issues, ${run.findings.length - issues} warnings)`,
    "",
    "Nobody has checked these yet. Compare each one with its evidence before you act on it.",
    "",
  ];
  for (const f of ordered(run.findings)) {
    lines.push(
      `### ${f.id}. ${f.title}`,
      "",
      `- **Severity:** ${SEVERITY[f.severity]} ${f.kind}`,
      `- **Where:** ${f.path ?? "unknown"}${f.step ? `, step ${f.step}` : ""}`,
      `- **Expected:** ${f.expected}`,
      `- **Actual:** ${f.actual}`,
      "- **Steps:**",
      ...f.reproduction.map((action, i) => `  ${i + 1}. ${action}`),
      ...(f.screenshot ? ["", `![Screenshot for finding ${f.id}](${f.screenshot})`] : []),
      "",
    );
  }
  if (run.steps.length) {
    lines.push("## Steps", "", "| # | Step | Result | Findings | Summary |", "| --- | --- | --- | --- | --- |");
    for (const step of run.steps) {
      const found = run.findings.filter((f) => f.step === step.index).map((f) => f.id).join(", ");
      lines.push(`| ${step.index} | ${cell(step.title)} | ${step.status} | ${found} | ${cell(step.summary ?? "")} |`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
