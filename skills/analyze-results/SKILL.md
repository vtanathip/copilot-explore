---
name: analyze-results
description: Analyse the results of one or more exploratory testing runs (findings.json and report.md files) and say where the product is weak and what to test next. Use when asked to analyse, summarise or triage exploration results.
---

# Analyse exploration results

You get one or more run folders in the context directories. Each holds a `findings.json` and a `report.md` from an exploratory testing run. A finding is a proven bug only when its `status` is `confirmed` and its `kind` is `bug`. Read every run before you write anything. You may also read product docs, tickets and code if they are in the context directories.

Work from what the files say. Do not re-test the app, and do not invent findings.

Your reply is the analysis, in markdown, with these headings:

- `## Runs read`: each run folder, its charter, and how many findings it has by status.
- `## Distinct problems`: merge findings that describe the same problem, within a run or across runs. For each: a title, the findings merged into it (run and number), the worst severity, and the likely shared cause if the evidence points to one.
- `## Where problems cluster`: the screens, features or code areas with the most distinct problems. Bugs gather in the same places, so these areas deserve the next sessions.
- `## How reliable the findings were`: counts of `confirmed`, `not-reproduced`, `intended` and not checked (no `status`), and what the wrong ones have in common.
- `## Which oracles paid off`: distinct problems per oracle, and oracles that were barely used.
- `## Gaps`: areas the debriefs list as not covered, errors the reports list as explained by nobody, and open questions no one has answered.
- `## Next charters`: three to five one-sentence charters, aimed at the clusters and gaps above.
- `## Worth a scripted test`: confirmed problems precise enough to pin down with an automated regression test once fixed, each with the single fact that test would check.

Keep every claim traceable: name the run folder and the finding number it comes from.
