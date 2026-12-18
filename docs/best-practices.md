# cc-pair best practices

English | [中文](best-practices.zh-CN.md) · [Command reference](../README.md#8-commands)

This guide assumes cc-pair 0.13.0 or later. See the [changelog](../CHANGELOG.md) for details.

Start with the smallest workflow that addresses the risk. A pagination bug with a failing test
can go straight to a fix. An upload that might create two files after a timeout needs a decision
about what a retry means before anyone writes code.

| What do you know? | Start here | What to verify |
|---|---|---|
| You can reproduce the bug and know the expected result. | [Small fix](#small-fix) | A regression test fails before the fix and passes after it. |
| You know the behavior, but several components must agree. | [Planned feature](#planned-feature) | The implementation matches the reviewed spec. |
| Different designs would change what users see. | [Open design](#open-design) | You choose the behavior before the author writes the spec. |

## From a request to a merge

You set acceptance criteria and decide unresolved trade-offs. The author investigates, writes
and tests the change. The reviewer challenges the design or checks the implementation. Pair
delivers their messages and keeps the review history.

```mermaid
flowchart TD
    A["Describe the desired outcome"] --> B{"What is still open?"}
    B -->|Design choices| C["Brainstorm and decide"]
    B -->|Acceptance criteria| D["Write and review a spec"]
    C --> D
    D -->|Approved| E["Implement and test"]
    B -->|Reproducible fix| E
    E -->|Checks pass| F["Review code with test evidence"]
    F -->|Changes requested| E
    D -->|Escalated| G["You resolve the disagreement"]
    F -->|Escalated| G
    G --> B
    F -->|Approved| H["Open a pull request"]
    H --> I{"CI and acceptance pass?"}
    I -->|No| E
    I -->|Yes| J["Merge"]
```

The diagram shows one possible project workflow. Pair manages the review rounds. Your team
controls commits, pull requests, CI and merges. If a PR already exists, update it after a fix.

## Start a session

Follow [setup](../README.md#2-installation-and-setup) first. On macOS or Linux, run **one** of
these commands in your own terminal in the repository. On Windows, use
[manual mode](../README.md#5-manual-mode) with the same task prompts.

```sh
pair start codex    # Codex writes, Claude reviews
pair start claude   # Claude writes, Codex reviews
```

Confirm the worktree and roles. Talk to the author in that terminal. In auto mode the author
runs `pair brief` first and receives reviews inline. You can leave the review commands to it.

### Choose a reviewer

Start with the CLI defaults. For a concrete setup, try Codex as author and Claude Opus at
`high` effort for a feature that spans several components. For a difficult compatibility or
concurrency review, try `xhigh` if your model supports it. These are starting points. Compare
useful findings, elapsed time and reported tokens on your own tasks.

```sh
# At launch
pair start codex --reviewer-model opus --reviewer-effort high
```

```sh
# From a second terminal in the same worktree, before opening the next thread
pair reviewer --reviewer-effort xhigh
pair status
```

An existing thread keeps its model and effort. Use [reviewer settings](../README.md#35-changing-the-reviewer)
to change a failed thread or restore defaults. `PAIR_MAX_ROUNDS` limits rounds per thread
(default 3). `--max-reviews` limits reviewer launches across a session, including retries and
served worktrees (default 0, unlimited).

## Prompts to give the author

Replace the example behavior and commands with your own. State any limits on commits, pushes
and merges in the request.

### Small fix

> For 21 items at 10 per page, the UI shows two pages instead of three. Reproduce this with a
> failing test. Fix the count and check that 20 items still give two pages. Run the relevant
> checks with `pair test` and ask your partner to review the fix with evidence. Resolve the
> findings and report the result. Leave the changes uncommitted.

### Planned feature

> A retry with the same upload ID and content must return the original file. Reusing the ID
> with different content must fail. Write a short spec in `docs/upload-retry.md` covering
> concurrent requests, failure recovery and testable acceptance criteria. Get the spec reviewed
> before implementing it. Then add tests, update the docs and request a separate code review
> with test evidence. Cite the approved spec and call out any deviations. Stop before pushing.

### Open design

> A server can save a file and then lose the response. Users retry and get duplicates. Ask
> your partner to brainstorm independent options before sharing your proposal. Compare how
> each handles concurrent retries, storage cost and existing clients. Recommend one and bring
> me any decisions that change user-visible behavior. Wait for my decision before coding.

A brainstorm ends with `complete`. Once you decide, adapt the planned feature prompt. Record
the decision in the spec, including an observable example such as “drop the first response,
retry twice, then verify that only one file exists.” The spec approval applies to that version
of the document. The implementation review should cite its thread ID, path and approved commit
(or identify an uncommitted version) under `## Spec`.

## What happens during review

```mermaid
sequenceDiagram
    participant U as You
    participant A as Author
    participant R as Reviewer
    U->>A: Define success and limits
    A->>A: Implement and run checks
    A->>R: Request review with evidence
    opt Changes requested before the round limit
        R-->>A: F1 duplicate write, F2 ambiguous error
        A->>A: Verify findings, edit and retest
        A->>R: Respond to each finding with evidence
    end
    alt Approved
        R-->>A: approve
        A-->>U: Report checks and remaining risks
    else Final round still requests changes
        R-->>A: changes
        A-->>U: Escalated for your decision
    end
```

Keep the checkout stable while a review is queued or running. Between rounds, the author can
fix a finding and name the covering test, reject it with a reproducible reason, or explain
why it is deferred and where it is tracked. Reviewers approve when no high or medium findings
remain. On escalation, read `pair history <id>`, decide the disputed behavior and give the
author a concrete next step. Further review needs a new thread.

### Make the checks reusable

For a Node project, the author might run the following in its shell after the final edits
and any planned commit. In auto mode `"$PAIR_BIN"` selects the CLI for this launch.

```sh
"$PAIR_BIN" test 'npm run build'
"$PAIR_BIN" test 'npm test'
```

The author adds `--evidence` to `pair send request` or `pair send response`. Evidence follows
HEAD and Git-visible files. Rerun relevant checks after edits or a commit. Avoid pipelines,
`|| true` and secrets in recorded commands.

```mermaid
flowchart TD
    A["Read the evidence attached by pair"] --> B{"Passing run and matching checkout?"}
    B -->|No| C["Investigate the failure or rerun the check"]
    B -->|Yes| D{"Does the result depend on unverified inputs?"}
    D -->|Yes| E["Verify the environment or rerun independently"]
    D -->|No| F["Reviewer may credit the check"]
```

For example, a reviewer can credit a passing pagination test on the same checkout. If the
upload test depends on an ignored local configuration file, verify that file or repeat the
test in a known environment. Pair checks the fingerprint. The author reports the result.
See [test evidence](../README.md#64-test-evidence) for the limits.

## Pause, resume or switch authors

Run these commands in your own terminal in the session's worktree.

| Goal | Action |
|---|---|
| See progress or inspect a decision | `pair status` shows the current and last round. Use `pair history` and then `pair history <id>` for the discussion. |
| Continue tomorrow | Exit the author. Run `pair start` and accept the saved conversation and reviewer settings, or use the printed restart command. |
| Resume only the recorded Codex conversation | `pair start codex --resume` uses this command's options and defaults for the other settings. |
| Hand a Codex task to Claude | Exit Codex or run `pair stop`, then run `pair start claude` in the same worktree. |
| Recover from a failed review | The request stays on disk. The author normally retries once. If the error calls for your help, address it before asking the author to retry. |

At the handoff prompt, choose **Y** for a saved note or one visible, token-consuming turn,
**r** for records only, or **n** to skip the handoff. Without a transcript, choose between
using the available records and skipping the handoff. Check the new author's summary of
completed and pending operations before repeating a push or merge. See [handoff](../README.md#36-changing-the-author)
and [Codex resume limits](../README.md#33-author-conversations).

## Parallel work

For independent PRs, use one session per worktree. Run each line in a separate terminal from
the same repository. `--worktree` can create a branch and checkout, so check the start summary.

```sh
pair start codex --worktree fix/page-count
pair start claude --worktree feature/upload-retry
```

```mermaid
flowchart TD
    U["You"] --> W1["Worktree A · page count"]
    U --> W2["Worktree B · upload retries"]
    W1 --> A1["Codex author"]
    W2 --> A2["Claude author"]
    A1 <--> R1["Claude reviewer"]
    A2 <--> R2["Codex reviewer"]
    A1 --> P1["PR A"]
    A2 --> P2["PR B"]
```

For one change in a shared checkout, have subagents return their changes and checks to the
author for one combined review. For subagents reviewing separate PRs in their own worktrees,
start the parent with `pair start codex --serve-worktrees --reviewers 2`. This allows two reviews
at a time and gives the author write access to all of pair's home. Review any later combined
change as well. [Worktree details](../README.md#63-parallel-work)

## Before merging

- [ ] Compare the final diff with the reviewed change. If code changed, rerun the affected
      checks and review the updated implementation.
- [ ] Open or update the PR with the reason for the change, validation results and any gaps.
      Confirm the target branch and wait for CI on the latest commit.
- [ ] Run the acceptance example. For upload retries, lose the response after the save, retry
      the same ID twice and verify one file. Try different content with that ID and expect an error.
- [ ] Merge when authorized. Verify the merge commit or resulting changes on the target branch.
      Keep branches and worktrees until their owners are done with them.
