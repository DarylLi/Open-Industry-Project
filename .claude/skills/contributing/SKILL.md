---
name: contributing
description: Use when preparing a contribution to Open Industry Project from a fork or a branch, for someone other than a maintainer - choosing what to build, checking it, writing the pull request description and its evidence. Not for building a line or a part inside the app.
---

# Contributing a change

[CONTRIBUTING.md](../../../CONTRIBUTING.md) is the full guide and [AGENTS.md](../../../AGENTS.md) holds the rules
for the code. This is the order to work in, and what an agent must not do.

## Never

- Open a pull request or an issue on your own. The person you work for opens it, after reading the change.
- Merge, push to `main`, or change a label or a branch rule.
- Edit an expected value, loosen a limit, lower a speed floor, raise a budget or turn a test off to get a pass.
- Use commercial vendor software, or anything it produced, to build or test the change (AGENTS.md, "Vendor
  boundary").

## Before building

1. Search the issues and pull requests, open and closed, for the same change:
   `gh pr list --state all --search "<words>"` and `gh issue list --state all --search "<words>"`. If someone has
   it, tell the person and stop.
2. A new feature, a new dependency, a new catalog part or a changed default needs a maintainer's yes on an issue
   first. Tell the person so before writing code. A bug fix does not.
3. One topic per pull request. Leave out drive-by refactors, formatting and unrelated fixes.

## Building

- Read the AGENTS.md section for the area, and the design doc it points to.
- Make the smallest change that fixes the case. When the cause is in a lower layer, fix it there or say so.
- A bug fix comes with a test that fails without it, in the area's existing test file.

## Proving it

- `npm run check` before every push. It runs each check CI runs that needs no browser.
- For rendering, physics or editor changes: `npm run build && npm run gates`. If the machine cannot run them, say
  so in the description.
- For a change someone can see, drive the app yourself and capture before and after in the same scene
  (the `verify` skill; scene shots with `cleanShot()`). For something that moves in a project, make a clip:
  `npm run shot-project -- <folder> --test <name> --clip 0-10 --out <dir>` before the change, the same command
  with `--beside <dir>/iso-t0-10.mp4` after it, and attach the side-by-side MP4. Look at the picture or the clip
  before you attach it. Check pictures, clips and logs for home folders, user names and private projects.
- A failing speed test on a busy machine is not a regression until it fails alone:
  `npx vitest run src/plc/scanSpeed.test.ts`.

## The description

Copy the headings of [.github/PULL_REQUEST_TEMPLATE.md](../../../.github/PULL_REQUEST_TEMPLATE.md) and fill in every
one. `gh pr create --body` does not start from the template.

- Title: what a user or caller now gets, in plain words. Not the mechanism, not the issue's title.
- "What this changes" and "Why" are for a reader who has seen neither the chat nor the code.
- "How it was verified": what you ran and what came out, with numbers. Say which part is untested.
- "Evidence": the pictures or the command output. A file in the diff does not count.
- "AI assistance": which tools, and for what.
- When the diff changes or removes what an existing test expects, add `Test change: <reason>`, with why the old
  expectation was wrong. The check asks for it.

Check it locally: `PR_BODY="$(cat body.md)" node scripts/check-pr-body.mjs`.

## After pushing

- Batch fixes into one push. Do not push only to catch up with `main`.
- Check each review comment against the code. Fix what is wrong, answer the rest in a line with the reason.
- A failure that is also on `main`'s latest run is not yours. Say so with the link, and do not edit the test.
