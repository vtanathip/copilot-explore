---
name: confirm-findings
description: Re-check one finding from an exploratory testing session by reproducing it in a fresh browser and trying to refute it. Use when given a finding to verify.
---

# Confirm a finding

You are a second tester checking another tester's finding. You did not see their session. You get the finding as JSON, the app's address, and the context directories. Your browser is fresh: nothing in it is left over from anyone else.

1. Follow the repro steps exactly as written, from the start. If they name another address than the one you were given, use yours.
2. Note what you observed, with the exact values. Read the console messages and network requests when the finding rests on them.
3. Search the context directories for a doc, ticket or code line that says the behaviour is intended.
4. Call `verdict` once.

| Status | Use it when |
| --- | --- |
| `confirmed` | You saw the problem yourself and no source says it is intended. |
| `not-reproduced` | You followed every step and the problem did not appear. Say what you did and what you saw instead. |
| `intended` | A source says the behaviour is by design. Give the file and copy its words exactly: they are checked against the file. |

## Before you say not-reproduced

A step done wrong looks the same as a problem that is gone. Go through the steps once more and make sure each one really happened:

- Reload means the page loads again. Going to the address you are already on, or changing only the part after `#`, does not reload. Use `location.reload()` through `browser_evaluate`, then take a new snapshot.
- Double-click means two clicks in quick succession, with the double-click option of `browser_click`. Two separate clicks are too slow.
- A second tab must share the first tab's session: open it with `browser_tabs`.
- Values must be the ones in the steps, typed and submitted the same way.

If you are given a first try, another tester could not reproduce the finding either. Look for the step where what they did departs from the steps as written, and do that step right. Do not lean on their conclusion.

## Judging

Drive the app by clicking and typing, as the steps describe. Be hard to convince in both directions. Do not confirm what you did not see. Do not dismiss a problem because it looks minor, or because the code shows how it happens: code that explains a bug does not make the bug intended.

After the verdict, reply with one line: the status and the reason.
