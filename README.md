# copilot-explore

An exploratory testing agent built on the Copilot SDK. You give it a charter, a running web app, and folders of context (code, product docs, exported Jira tickets). It explores the app in a real browser and reports what looks wrong. Nobody writes expected results: the agent works out what "wrong" means from the context and from the app itself.

It is modelled on `e2e explore` ([docs](https://e2e.com/docs/explore)) and on the lessons in [Scripted tests vs AI exploration](https://www.awesome-testing.com/2026/12/scripted-tests-vs-ai-exploration).

## Quick start

You need Node 24 or newer, Google Chrome, and a GitHub account with Copilot. Sign in once with `gh auth login` or `copilot login`; the SDK picks the credentials up.

```sh
npm install
npm run shop                # terminal 1: the demo shop on http://localhost:4173
npm run example:checkout    # terminal 2: example 1
npm run example:change      #             example 2
npm run example:analyze     #             analyse every run so far
```

Each run writes a folder under `runs/` and prints the path of its report. Confirmed bugs are also saved in `bugs.json`.

To explore your own app:

```sh
node src/cli.ts explore my-charter.md --url http://localhost:3000 \
  --context path/to/app/src --context path/to/docs --context path/to/jira-export
```

Later, to see whether the saved bugs are still there on a new build:

```sh
npm run recheck -- --url http://localhost:3000 --context path/to/docs
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--url` | none | The running app. Required for `explore` and `recheck`. |
| `--context` | none | A folder the agent may read. Repeat it for code, docs and tickets. |
| `--rounds` | 2 | Exploring sessions. Each starts where the last one stopped. A run ends early when a round finds nothing new. |
| `--max-actions` | 60 | Browser actions per exploring session. Looking at the page is free. |
| `--minutes` | 15 | Minutes per session. |
| `--bugs` | `bugs.json` | Where confirmed bugs are kept between runs. Commit it if your team shares it. |
| `--block` | none | A kind of request the browser must refuse, for example `"DELETE *"`. Repeat it for more. |
| `--allow-changes` | off | On an app that is not on this machine, allow requests that can change data. |
| `--model` | `auto` | Copilot model. A strong model matters: a weak one explains bugs away. |
| `--headed` | off | Show the browser. |
| `--out` | `runs` | Where run folders go. |

## How a run works

```text
charter.md + --url + --context folders + bugs already in bugs.json
        │
        ▼
 Explore, up to --rounds sessions: skill "exploratory-testing"
   Learn    read the charter, docs, tickets and code; list test ideas
   Explore  tour the area, then chase the most suspicious idea
   Check    console and network after every save, submit or load
   Report   report_finding(...) as soon as there is evidence
   Debrief  ideas, covered, not covered, odd but not reported, next charters
        │
        │   The next round gets: the bugs found so far, that debrief,
        │   and the browser errors no finding explains.
        ▼
 Check, one fresh session per finding: skill "confirm-findings"
   Reproduce it, and look for a source that says it is intended.
   Not reproduced? A second session tries again.
        │
        ▼
 report.md, findings.json, bugs.json
```

The Copilot SDK supplies the agent loop and the file tools. [Playwright MCP](https://github.com/microsoft/playwright-mcp) supplies the browser. This project adds the skills, two small tools, the guardrails and the report.

## Charters

A charter is a markdown file that aims a session. It holds a mission, a persona, what to lean on, what to read first, and limits. It holds no steps and no expected results. The two examples:

| Charter | What it explores |
| --- | --- |
| [charters/checkout-money.md](charters/checkout-money.md) | Whether a buyer can trust the numbers in the cart, coupons and shipping. Leans on hand calculation and the limits the product doc states. |
| [charters/shop-142-order-notes.md](charters/shop-142-order-notes.md) | What a Jira story changed and what it may have broken. Leans on edge input, reloads and the app log. |

Narrow charters aimed at risky areas find more than "explore the app and find bugs".

## How it tells a bug from a feature

With no expected results, every finding must name the oracle it rests on.

| Oracle | The problem it detects |
| --- | --- |
| `claims` | A doc, ticket, code comment or the app's own text says X, and the app does Y. |
| `consistency` | The app disagrees with itself: a hand-calculated total, the same value in two places. |
| `history` | State is lost or kept wrongly across reload, back, repeat or double submit. |
| `app-log` | A console error or failed request that the screen does not own up to. |
| `user` | The persona would be misled, blocked or harmed. |
| `input` | Boundary, empty, huge, negative or markup input is accepted or breaks something. |

A finding that names a file must quote it. Code looks the quote up in that file and refuses the finding when the words are not there.

This is why context matters. A product doc or a ticket gives the agent a claim to hold the app to, so it has less room to decide that odd behaviour is "probably intended". When it cannot tell, it reports a `question` for a human to rule on.

## Context: code, Jira, product docs

`--context` is one mechanism for all three. Point it at any folder: the app's source, a folder of product docs, a folder of tickets exported as markdown or text. The agent reads them with Copilot's built-in file tools. The demo keeps all three under [demo-shop/](demo-shop/): `src/`, `docs/` and `jira/`.

Code is for forming suspicions and explaining causes. A finding still has to be observed in the running app.

A live Jira or Confluence connection is not built. It would be one more entry under `mcp.servers` in [src/agent.ts](src/agent.ts), plus one more approved server name in `decide`.

## How it protects you

| Risk | What the tool does |
| --- | --- |
| **A real bug is dismissed** | Code, not the model, collects page crashes, failed requests and console errors from the browser's own logs. Any that no finding mentions go to the next round, and what is left is listed in the report as "Errors nobody explained". A finding that cannot be reproduced gets a second try, and both results are shown. If a session fails, the report is still written, with a warning on top. |
| **A false alarm** | Every finding is checked in its own fresh browser. Only confirmed ones are listed as bugs. The rest go under "Needs a human". Calling something `intended` takes a quote that code can find. |
| **A bug comes back** | `recheck` repeats the steps of every saved bug on the current build. |
| **Damage to the app** | Requests you do not allow are stopped in the browser. |

### Re-check saved bugs

`recheck` gives each bug in `bugs.json` one of these results:

| Result | Meaning |
| --- | --- |
| still there | Known, not fixed yet. |
| fixed | Two tries could not reproduce it. |
| **back** | It was fixed, and now it is there again. |
| needs a human | The checker found a source that says the behaviour is intended. |
| **not checked** | The check failed or gave no verdict. |

The command exits with 1 when any bug is **back** or **not checked**, so a pipeline can stop on it. A model repeats the steps, so it can be wrong. The second try lowers that risk and does not remove it.

### Limit what a run may change

```sh
# never delete, never pay, on any app
--block "DELETE *" --block "POST /api/payments*"
```

A rule is a method (or `*`) and a path, where `*` matches anything. On an app that is not on this machine, **every** request that could change data is refused unless you pass `--allow-changes`. The browser itself applies the limits in every tab ([src/limits.js](src/limits.js)), so nothing the model does or reads can switch them off. Refused requests are listed in the report and never count as bugs.

The limits do not cover:

- changes sent over a WebSocket,
- an app that changes data when a page is merely opened (a `GET`),
- a request you allow that the server then redirects to a path you block,
- whose data it is. Use a test account.

## Skills

Each capability is a skill: a folder `skills/<name>/SKILL.md` in Copilot's native skill format. One runner, [src/agent.ts](src/agent.ts), runs any of them with the same guardrails.

| Skill | What it does | Tools it uses |
| --- | --- | --- |
| [exploratory-testing](skills/exploratory-testing/SKILL.md) | Explores the app from a charter. | browser, file reading, `report_finding` |
| [confirm-findings](skills/confirm-findings/SKILL.md) | Reproduces one finding and tries to refute it. Used by `explore` and `recheck`. | browser, file reading, `verdict` |
| [analyze-results](skills/analyze-results/SKILL.md) | Reads run folders, merges duplicates, shows where problems cluster, proposes next charters. | file reading |

The design has three layers, so each kind of change lands in one place:

| Layer | Where | Change it when |
| --- | --- | --- |
| Instructions | `skills/<name>/SKILL.md` | You want a new capability, or better behaviour from an existing one. |
| Tools | `reportFindingTool` and `verdictTool` in [src/cli.ts](src/cli.ts) | A skill must produce structured output that code reads. |
| Pipeline | `explore` and `recheck` in [src/cli.ts](src/cli.ts) | Skills must run in a fixed order and pass results on. |
| Checks by code | [src/protect.ts](src/protect.ts), [src/limits.js](src/limits.js) | Something must hold whatever the model says. |

The runner puts the chosen skill into the system message, so it is in force from the first turn. It also registers the whole `skills/` folder as the session's skill catalog, so an agent can load another skill on demand.

### Add a skill

1. Create `skills/<name>/SKILL.md`. Start it with front matter (`name`, `description`), then write the instructions and say what the final message should contain.
2. Run it. No code change is needed:

   ```sh
   npm run skill -- <name> "what to do, or a path to a task file" --context <dir> [--url <app url>]
   ```

   The final message is saved to `runs/<name>-<time>/output.md`. With `--url` the skill gets the browser; without it, file reading only.
3. Only if the skill needs structured output or must chain with another skill: add a tool with `defineTool`, and a function next to `explore` in [src/cli.ts](src/cli.ts).

## Guardrails

The same for every skill, enforced in code whatever the skill or a web page says:

- File reads are approved only under the `--context` folders, the run folder and `skills/`. Symlinks are resolved first.
- Shell commands, file writes, web fetches and memory are refused.
- The browser is the only MCP server approved. It runs isolated, with a tool allowlist that leaves out file upload and unsandboxed code, and is restricted to the app's origin.
- Browser calls take turns, so the log is never read before the click it should tell about has finished.
- When the action or time budget is spent, further browser calls are denied and the agent is told to write up.

The demo shop's planted bugs are listed in [demo-shop-answer-key.md](demo-shop-answer-key.md), outside every context folder, so the agent cannot read the answers.

## Output

| File | Contents |
| --- | --- |
| `report.md` | Bugs, then "Needs a human", "Errors nobody explained" and "Blocked by your limits". Then the details of every finding, and the debrief of each round. |
| `findings.json` | The same findings as data. |
| `round-1/`, `round-2/` | One folder per exploring session: screenshots, page snapshots, console logs. |
| `check-1/`, `check-1-again/` | The same for the check of finding 1, and for its second try. |

`explore` exits with 1 only when a session failed, not when it finds bugs. Exploration always finds something, so its report is for a person to read. To stop a pipeline, use `recheck`.

## What the example runs found

One run of each example on 2026-12-25, with `--model auto` and the default budgets, scored by hand against [demo-shop-answer-key.md](demo-shop-answer-key.md).

| | checkout-money | shop-142-order-notes |
| --- | --- | --- |
| Planted bugs in reach | 6 | 3 |
| Planted bugs found | 6 | 3 |
| Other findings | 0 | 1, a real defect that was not planted: line breaks in a note are collapsed on the confirmation page |
| False alarms | 0 | 0 |
| Browser actions used | 28 of 60 | 43 of 60 |
| Model that `auto` chose | `mai-code-2-flash` | `gpt-6-luna` |
| Wall time, both sessions | 5 min 57 s | 6 min 26 s |
| Input tokens, explore session | 2.1 million | 3.7 million |

Read these numbers with care:

- It is one run of each, on a small app whose product doc states its rules plainly. Every finding rested on the `claims` oracle. A real app with thinner docs will give a lower hit rate; the article measured 20 of 49 planted bugs for a strong model.
- The confirm pass made one wrong call. It marked the "note is lost on reload" bug `not-reproduced`, because it went to the same `#/checkout` address and took that for a reload. The confirm skill now says how to reload properly, and a re-check of the same four findings confirmed all four. So `not-reproduced` means "look again", not "not a bug".
- Input tokens are high because the page snapshot is sent again on every turn. How much of that was served from cache was not measured. Check your Copilot plan before running many charters.

## What was borrowed, and what is different

| From `e2e explore` | Here |
| --- | --- |
| A free-text goal, a persona, budgets, and an assessment at the end | The charter file, `--max-actions` and `--minutes`, the debrief |
| Findings with severity, repro steps and a screenshot | The same, plus the oracle and its source |
| Bug bash: a finding counts only once a repro confirms it | A fresh session per finding, and a second try |
| `--changed-since`: plan from a diff | Not built. Example 2 does it by hand from a ticket. |

The article's main warning is that the model "is far too willing to assume the application is right". The answers here are the oracle rule, the docs and tickets as context, the `question` kind, the errors that code collects, and the separate sessions that re-check.

## Not built

Live Jira or Confluence, charters generated from a git diff, parallel runs of many charters, turning confirmed findings into scripted tests, mobile and desktop apps, an HTML report, and a CI job.

## Tests

```sh
npm test
```

They cover the permission policy, skill loading, quote checks, unexplained errors, the limits, saved bugs and the report. They do not call Copilot.
