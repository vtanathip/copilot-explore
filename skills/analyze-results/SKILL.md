---
name: analyze-results
description: Analyse the results of one or more exploratory testing runs (report.json files) and say where the product is weak and what to test next. Use when asked to analyse, summarise or triage exploration results.
---

# Analyse exploration results

You get one or more run folders in the context directories. Each holds a `report.json` with the goal, the steps, the findings and an assessment, and the same as `report.md`. Read every run before you write anything. You may also read product docs, tickets and code if they are in the context directories.

Work from what the files say. Do not re-test the app, and do not invent findings. Nobody has checked the findings, so a finding is a claim, not a proven bug. Severity runs from 5 (critical) to 1 (trivial).

Your reply is the analysis, in markdown, with these headings:

- `## Runs read`: each run folder, its goal, how it ended, and how many issues and warnings it has.
- `## Distinct problems`: merge findings that describe the same problem, within a run or across runs. For each: a title, the findings merged into it (run and number), the worst severity, and the likely shared cause if the evidence points to one.
- `## Where problems cluster`: the screens, features or code areas with the most distinct problems. Bugs gather in the same places, so these areas deserve the next runs.
- `## Doubtful findings`: findings that a doc or ticket contradicts, or whose evidence does not support them, and why.
- `## Gaps`: what the assessments say was not reached, steps that failed or ended at their limit, and remarks in step summaries that no finding covers.
- `## Next goals`: three to five one-sentence goals, aimed at the clusters and gaps above.
- `## Worth a scripted test`: problems precise enough to pin down with an automated regression test, each with the single fact that test would check.

Keep every claim traceable: name the run folder and the finding number it comes from.
