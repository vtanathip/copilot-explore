# copilot-explore

Exploratory testing on the Copilot SDK. You give it a goal and a running web app. It explores the app in a real browser and reports what looks broken. Nobody writes test steps or expected results.

It follows the design of [`e2e explore`](https://e2e.com/docs/explore), rebuilt on the Copilot SDK and [Playwright MCP](https://github.com/microsoft/playwright-mcp).

## Quick start

You need Node 24 or newer, Google Chrome, and a GitHub account with Copilot. Sign in once with `gh auth login` or `copilot login`.

```sh
npm install
npm run shop                # terminal 1: the demo shop on http://localhost:4173
npm run example:checkout    # terminal 2: example 1
npm run example:change      #             example 2
```

For your own app:

```sh
node src/cli.ts explore "Explore the checkout flow like a first-time buyer and report anything off" \
  --url http://localhost:3000 --context docs/checkout.md --context jira/SHOP-142.md
```

> **Use a test app and a test account.** The agent clicks, submits and orders for real, and no code stops it from changing data. Put limits in the goal, for example "stop before placing the order".

| Option | Default | Meaning |
| --- | --- | --- |
| goal | "Explore the app and find bugs" | Free text, or a path to a text file. At most 2,000 characters. |
| `--url` | none | The running app. Required. |
| `--context` | none | A document or a folder of documents about the app, at most 16 KB in all. Repeat it for more. |
| `--max-steps` | 8 | Steps in the run, 1 to 100. |
| `--minutes` | 10 | Minutes for the whole run, 3 to 120. |
| `--max-actions` | 40 | Browser actions in one step. |
| `--model` | `auto` | Copilot model. Some accounts accept only `auto`. |
| `--headed` | off | Show the browser. |
| `--out` | `runs` | Where run folders go. |

## How a run works

```text
goal + documents
   │
   ▼
PLANNER   sees the goal, the budget, the steps and findings so far, and the current screen
          picks the next flow, or ends the run with an assessment
   │
   ▼
EXPLORER  a new conversation in the same browser; carries out that one flow
          report_finding   the moment it sees a defect
          read_app_log     after a submit, a save or a load
          complete_step    a short summary for the planner
   │
   └──► back to the planner
```

- **The planner goes wide first.** Every main flow in the goal gets a step. Then it returns to each one with something new: edge-case input, combined filters, or a reload.
- **The browser stays, the conversation does not.** The cart and the sign-in carry over from step to step. Each step starts with a clear head and a summary of the earlier ones.
- **The run ends** when the goal is covered, at the step limit, when time is up, or after three failed steps in a row without a finding. The last minute is kept for the assessment.

### How it knows something is a bug

The explorer looks for things the app breaks or contradicts: totals that do not add up, the same value shown differently on two screens, a "Saved" message over a failed request, or input that gets lost or mangled. Its rules are e2e's own, nearly word for word: [skills/exploratory-testing/SKILL.md](skills/exploratory-testing/SKILL.md).

Documents matter. Without them it finds only what is visibly wrong. With a pricing page, it can also see that `welcome10` should have worked like `WELCOME10`.

## Reading the results

Each run writes a folder under `runs/`:

| File | Contents |
| --- | --- |
| `report.md` | The assessment, the findings with the worst first, and the steps. |
| `report.json` | The same as data. |
| `finding-1.png`, … | The screen when each finding was reported. |
| `browser/` | Page snapshots and console logs the browser saved. |

An **issue** is a defect a user would hit. A **warning** is cosmetic.

**Nobody has checked the findings.** Compare each one with its steps and screenshot before you act on it.

| Exit code | Meaning |
| --- | --- |
| 0 | No issues. |
| 1 | At least one issue. |
| 2 | The app was not tested properly: wrong options, a model error, or nothing could be done. |
| 130 | You stopped it. The report keeps what was found. |

Exploring nearly always finds something, so do not let it block a merge.

## Results so far

Scored by hand against [demo-shop-answer-key.md](demo-shop-answer-key.md), which the agent never sees. Every finding in these runs was a real defect.

| Goal | Rules | Known bugs found | Findings | Copilot credits | Time |
| --- | --- | --- | --- | --- | --- |
| checkout-money | **more planner lenses, as they are now** | 8 of 10 (1, 2, 3, 4, 5, 6, 11, 12) | 14 | 3.24 | 9.1 min |
| checkout-money | **more planner lenses, as they are now** | 7 of 10 (1, 2, 3, 4, 5, 6, 12) | 8 | 3.51 | 9.7 min |
| checkout-money | e2e's only | 5 of 10 (3, 4, 5, 6, 12) | 6 | 2.43 | 8.8 min |
| checkout-money | with four extra rules | 6 of 10 (2, 3, 4, 5, 6, 12) | 7 | 1.98 | 6.5 min |
| checkout-money | with four extra rules | 7 of 10 (1, 2, 3, 4, 5, 6, 12) | 8 | 2.17 | 7.4 min |
| shop-142-order-notes | with four extra rules | 3 of 5 (7, 8, 9) | 4 | 2.32 | 7.8 min |

The aim set before the two runs with more lenses was that both find a bug no earlier e2e-style run had found. Only the first did (11), so that aim was missed. The lenses were written by a model that had not seen the answer key, but it had read logs of earlier runs in which bugs 1 and 2 were found.

The four extra rules are gone, because e2e does not have them and some of them pointed at bugs planted in this shop. They were: test every limit the documents name, on it and one step past it; count breaking a rule in the documents as a defect; do the same thing again and remove the last item; and check that a value reads the same on every screen.

No run found these two:

- **10:** a double click on "Place order" places two orders.
- **13:** the cart changes in another tab, and checkout charges a different total from the one on screen.

A few runs on one small shop are a sign, not proof. Runs of the same goal differ, so run an important goal more than once. The real e2e has not been run on this shop, so there is no direct comparison.

## Where things are

| File | What it does |
| --- | --- |
| [src/explore.ts](src/explore.ts) | The loop, the explorer's session and its tools |
| [src/plan.ts](src/plan.ts) | The planner and its rules |
| [src/browser.ts](src/browser.ts) | The shared browser and the app log |
| [src/report.ts](src/report.ts) | The report |
| [src/agent.ts](src/agent.ts) | What the agent is allowed to do, and the runner for other skills |
| [src/cli.ts](src/cli.ts) | The command line |
| [skills/](skills/) | One folder per skill |
| [goals/](goals/) | The two example goals |
| [demo-shop/](demo-shop/) | A small shop with planted bugs, listed in [demo-shop-answer-key.md](demo-shop-answer-key.md) |

While exploring, the agent has the browser and four tools of its own, and nothing else: no files, no shell, no web, and no JavaScript in the page. The browser is meant to stay on the app's own address, but Playwright does not promise that as a security boundary.

### Other skills

Explore is one skill. Any folder `skills/<name>/SKILL.md` can be run on its own:

```sh
npm run skill -- analyze-results --context runs     # what the runs so far have in common, and what to test next
```

To add one, create the folder with a `SKILL.md` (front matter with `name` and `description`, then the instructions). No code change is needed. A skill run this way may read the `--context` folders, and gets a browser when you pass `--url`.

## What differs from e2e

The loop, the limits and the explorer's rules are e2e's. Only the wording about browser tools is changed. These parts differ:

| e2e | Here |
| --- | --- |
| Its own browser engine | Playwright MCP |
| The planner has three ways to test a flow again: edge-case input, combined filters, and reload | Six more, such as values exactly on a limit, the same action twice, and carrying a wrong state to the end. They are under "More lenses" in [src/plan.ts](src/plan.ts). |
| Works with many model providers | Copilot only. With `auto`, the model can change from step to step. |
| Signs in with accounts from its config, without showing the password to the model | Only made-up accounts, or one you write into the goal, which the model then sees |
| `--changed-since`, bug bash, saved logins, video, mobile and desktop apps | Not built |
| Detects longer loops of repeated actions | Stops only the same call made five times in a row |
| Exits 1 when no step ran at all | Exits 2 |

e2e's `explore` does not check its findings either. Its bug bash does, by writing a failing test for each one.

## Tests

```sh
npm test
```

They cover every way a run can end, what the planner and explorer are told, the app log, the limits on goal and documents, exit codes, permissions and the report. They do not call Copilot.

## Credits

The planner and explorer rules are adapted from e2e, Apache License 2.0. See [NOTICE](NOTICE).
