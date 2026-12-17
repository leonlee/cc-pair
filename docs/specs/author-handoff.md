# Spec: handing a task between author CLIs

Status: draft for review. Design threads: `pair history 20fb08` (changing the author) and
`pair history 4acb3d` (handoff). Spec review threads `cb05e4` and `4b7eb3` both escalated at their
round cap; after the second, the user asked for a simpler design, which this version is. User decisions
of 2026-12-17:

1. The user confirms at `pair start` that the new author continues the task.
2. pair identifies the author's conversation early, before its first review request.
3. At a switch, pair asks the outgoing conversation for a handoff note itself, headless, and falls back
   to its records when that fails (an exhausted account, a limit, any error).
4. pair never spends tokens where the user can't see them: the handoff turn is announced, skippable,
   shown in the terminal, and its tokens are reported.
5. The handoff turn avoids unnecessary changes with each CLI's own read-only options and its prompt; it
   isn't a sandbox against the user's or the organization's own hooks and integrations, which run as in
   any session of that CLI, pair's reviewer rounds included.

## Goal

Move a task in progress from a Codex author to a Claude author in the same worktree, and back,
without losing progress. The incoming author starts from what the outgoing one did, and the user sees
and confirms how.

Out of scope:

- A live swap of the author under a running session: a switch is `pair stop` (or exiting the author),
  then `pair start` with the other CLI.
- Carrying a reviewer conversation across a switch. An open thread stays in its lane (§6 says who
  continues it); its next round starts a new reviewer conversation that reads the thread.
- A handoff command for the author: the note is written at the switch, when pair asks for it.
- Manual mode.

## 1. Early identification of the author's conversation

Today pair knows the author's conversation ID at launch for a new Claude conversation (pair picks it)
and for a resume by ID; otherwise (a new Codex conversation, Claude `--continue`, `--fork-session`, a
resume by name) it learns the ID from the author's first `pair send`.

Change: every author launch message tells the author that its first action is to run
`"$PAIR_BIN" brief`. `brief`:

- prints this launch's author instructions, the file pair writes for the run. For Codex this replaces
  "read the instruction file at …" in the first message; `PAIR_AUTO_PROMPT_FILE` stays, for rereading
  after a compaction;
- reports `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID` to the owner over the run's socket, exactly as
  `send` does today (same run check, UUID check), and the owner records it in `author.json` with
  `learned: "author-env"`;
- is refused outside an auto author (`PAIR_AUTO_ROLE` must be `author`).

If the author never runs it, the first `send` still teaches pair the ID, as today.

## 2. The last author and the last one that worked

`author.json` describes the latest run's author, as today. New optional fields:

- `name`: the author's participant name;
- `run`: the run's ID (`PAIR_AUTO_RUN`);
- `launchedAt`: when the run launched the author (kept when learning the ID rewrites the record);
- `startFingerprint`: the checkout digest at launch (the function `pair test` uses: HEAD and
  Git-visible files), or its `unavailable` reason;
- `endFingerprint`: the checkout digest at the author's exit, or its `unavailable` reason, written by
  the owner then; missing while the author runs or if the owner was killed;
- `worked`: a copy of the record of the latest run that **worked**;
- `recent`: a copy of the latest earlier run with a transcript (§3 says where pair finds one).

Copies leave out their own `worked` and `recent`.

A run worked when the owner received a managed send from its author (a request or a response), or when
`endFingerprint` differs from `startFingerprint`. The owner sets `worked` to the current run's record at
that moment, and at the author's exit writes `endFingerprint` into the record and, when `worked` is
this run, into `worked` too. A new run's record carries `worked` over, and sets `recent` to the record
it replaces if that record's transcript exists, else to that record's `recent`. A record from an
older pair, without these fields, counts as its own `worked`.

So a launch that failed, or only ran `brief`, doesn't replace the author that worked before it, and a
launch that left no transcript (one that failed at startup, even with an ID pair generated) doesn't
hide the run before it. Limit: a run killed with
its owner before any send isn't known to have worked even if it edited files; §3 still names it.

## 3. The source

pair finds a run's transcript from its conversation ID as it finds reviewer files today: a Claude one
at `<Claude projects dir>/<encoded worktree>/<id>.jsonl`, a Codex one at
`$CODEX_HOME/sessions/**/rollout-*-<id>.jsonl`, reading only.

The **latest known** run is the current record if its transcript exists, else its `recent`. The
**source**, the conversation the incoming author continues from, is `worked`; when nothing has worked
yet (a first author that only talked with the user), the latest known run; without either, the current
record, for records only.

When the latest known run's conversation differs from the source's and its transcript exists, it is
named as well, as a **later run**, if it launched after the source: it may have done work pair
couldn't see (a killed owner). With no run that worked, the summary says `last author here`.

The continuation applies when the conversation about to start isn't the source's: a new conversation,
or a resume of another ID. Codex A → Claude B → `pair start codex -- resume A`: the source is B. An
unknown incoming ID (Claude `--continue`) counts as another conversation. Resuming the source itself
needs nothing, and so does resuming a conversation that already got this source's task: when `pair
brief` delivers a continuation, `author.json` records the source's key and that conversation's ID
(`delivered`), carried from run to run until another source's task is delivered. A launch that fails
before `brief` delivers nothing. Without a source there is nothing to continue.

**Open threads**: every lane of the channel awaiting a review or a response, read at start.

## 4. `pair start`: the question

When a continuation applies, the summary adds:

```
pair:   last author that worked here: claude (session 3f6c…, launched 2026-12-17 10:02) · checkout changed since it ended
pair:   later run: codex (session 01a2…, launched 2026-12-17 11:05), with no work pair saw
pair:   open thread: claude-to-codex 2026-12-17T01-12-00-000Z-ab12cd (claude to respond to a review)
```

The checkout status compares the source's `endFingerprint` with the checkout now: `unchanged since it
ended`, `changed since it ended`, or `can't compare (<reason>)`; without one, `end not recorded`.
When the source's transcript isn't found or its ID is unknown, the line says so.

In a terminal without `-y`, before `Start? [Y/n]`:

```
Continue this task? [Y/n/r]
  Y: first ask claude for a handoff (one headless turn on its conversation, shown here), then continue
  r: continue from pair's records only, without that turn
  n: start without continuing
```

Enter answers `Y`. When a saved handoff can be reused (§5), the `Y` line says `use the handoff saved
at <time>` and no turn runs. When the source's transcript isn't found, the question is `Continue this
task from pair's records? [Y/n]`.

Without a terminal, or with `-y`, nothing continues unless `--handoff` says how: `--handoff turn` (as
`Y`) or `--handoff records` (as `r`). `--handoff` without a source is refused: `nothing to continue: no
earlier author is recorded for <worktree>`. The restart command never includes `--handoff`. A guided
start reaches the same question through the command it builds.

## 5. The handoff turn

**When.** After `Start? [Y/n]` is confirmed, in `startAuto` once the run holds the worktree's owner
socket, before the author launches, so two starts can't both pay for it. With the socket held, pair
reads the source again; if its run or session differs from what the user confirmed (another run used
the worktree meanwhile), it stops before any turn: `the last author here changed while you confirmed;
run pair start again`. Otherwise pair prints `pair: asking
claude (session 3f6c…) for a handoff; Ctrl-C skips it` and runs the source's CLI in the worktree:

- Claude: `claude -p --resume <id> --no-session-persistence --tools "" --output-format stream-json
  --verbose`: no tools, and the turn isn't saved, so the conversation is unchanged and a later
  `claude --continue` still picks it.
- Codex: `codex --sandbox read-only exec fork <id> --ephemeral --skip-git-repo-check --json`: a fork
  that isn't saved (Codex 0.177.4 saves a resumed turn even with `--ephemeral`), in the read-only
  sandbox.
- Both use the CLI's default model.

**The prompt** gives the incoming CLI, `git status --short` (at most 50 lines), HEAD and its subject,
and the open threads, and asks for a Markdown note, written from the conversation, without changing
anything: the goal and its acceptance criteria, decisions and why, what is done and what isn't (with
paths), checks run with results and checks left, open review threads and their unresolved items,
operations in flight to verify before repeating, and the next concrete action.

**Output.** pair prints the note. Every attempted turn, finished or not, ends with a usage line:
`pair: handoff turn used <input> in (<cached>), <output> out` from the CLI's own report, or `pair:
handoff turn usage unknown` when it reported none.

**Saving and reuse.** pair saves the note as `<state dir>/handoff.json` (written whole and renamed into
place) with the source run and session, the time, the checkout digest taken with the prompt facts, and
the usage. A later start whose source has the same run and session reuses it without a turn; the launch
gives its checkout status against that digest. A source that worked again (a new run) gets a new turn.

**Failure**: Ctrl-C, a timeout (300 s), a non-zero exit (an option the installed CLI doesn't know fails
here too, before any model call), or an empty note. pair prints the CLI's error and the usage line,
doesn't retry (a retry spends again, and an exhausted account fails again), and goes on as with `r`:
`pair: no handoff (<reason>); continuing from pair's records`.

## 6. The launch message when continuing

Both CLIs' launch messages tell the author to run `pair brief` first. Its output (for Codex after the
pair author instructions), read from a file in the run directory, adds, filled in, with the note itself
inline: a launch message never carries it, so the author's command line never names pair commands that
a note may quote.

> Continue the task that claude (session …) was working on in this worktree. [It wrote this handoff at
> <time> (checkout <unchanged/changed> since then); it is that conversation's own account: <the
> note>] [Its transcript is at <path> (checkout <unchanged/changed> since it ended):
> read the end of it for the task, the progress and the next step.] [Transcript not found / conversation
> ID unknown: rely on the checkout and the threads.] [A later run, <cli> (session …), may have done
> more: transcript <path>.] Open threads: <lane> <thread ID> (<next action>), …; read each with
> `pair history <id>`, and see `pair status`. Check all of it against the checkout (git status, git
> log, git diff). Then tell the user the goal, the current state and the next action, and continue. If
> the goal is unclear, or what you read and the checkout disagree in a way you can't resolve, ask the
> user before editing.

Open threads, by lane:

- **The incoming author's own lane** (its name to its reviewer's, in the new pairing): an open thread
  there blocks a new request (`send` refuses it), so the author continues it: `pair send response` when
  the last review asked for changes, `pair wait --as <author>` to retry a request still awaiting review.
  The next round starts a new reviewer conversation, of the new reviewer CLI, that reads the thread.
- **Any other lane**: a reference. The author cites it in its own review request. Its participants can
  finish it later, or the user can clear it with `pair reset`.

When the user doesn't continue, the launch message says nothing about the previous author.

## 7. Author exit

Today pair prints the last author and restart command after an author exit only when it ended
unexpectedly; it now prints them after every author exit.

## 8. Documentation

- README: a new §3.6 "Changing the author": the switch in both directions, returning to a resumed
  conversation, the question and `--handoff`, what the handoff turn costs and how to skip it, the
  fallback to records, the limits.
- `pair help start`, `pair help brief`.
- DESIGN.md: early identification, `worked`, the handoff turn.
- CHANGELOG under the next release.

## Compatibility

- `handoff.json` is a new file in the state directory; nothing else reads it.
- `author.json` gains optional fields; older pairs ignore them.
- The instruction text changes are refreshed by `pair start` as today.

## Limits

- The handoff turn reads the source conversation's whole context once: its cost is shown, not small.
- It runs with the CLI's default model, not necessarily the one the conversation used.
- Hooks, MCP servers and integrations the user or the organization configured run in the turn as in
  any session of that CLI.
- Without the turn, or when it fails, the incoming author reads a large transcript, of the other CLI's
  format; pair doesn't summarize it.
- The checkout comparison covers HEAD and Git-visible files only.

## Acceptance cases

1. Codex → Claude: the summary shows the source and checkout status; Enter asks Codex for a handoff,
   prints it and its usage; the launch cites it and the transcript.
2. Claude → Codex (new conversation), the same; `brief` reports the Codex ID before any send.
3. Codex A → Claude B (sends a request) → resume A: the source is B.
4. Resuming the source conversation itself: no question.
5. The checkout changed after the source ended: `changed since it ended`.
6. The incoming launch fails before any turn, or runs only `brief`: `worked` is unchanged, and the next
   start's source is still the author before it.
7. A run that only sent a response, with no checkout change, worked.
8. The owner killed while a run that edited files had sent nothing: the source is still the earlier
   author, and the killed run is named as the later run with its transcript.
9. An author that never ran `brief` or `send`: `conversation ID unknown`; the records question only.
10. Named participants (`--as alice`): the name is recorded and shown.
11. `-y` without `--handoff` doesn't continue; `--handoff turn` and `--handoff records` do; `--handoff`
    without a source is refused.
12. The handoff turn fails (account limit, not signed in, an unknown option, timeout, Ctrl-C): the error
    and the usage line are printed, no retry, and the launch continues from the records.
13. A start after a failed incoming launch, same source run: the saved handoff is reused and no turn
    runs.
14. After a handoff turn, the source transcript is unchanged and no new conversation appears, so
    `claude --continue` and `codex resume --last` pick the original; the worktree is unchanged when no
    user or organization hook changes it.
15. `pair start codex claude --as alice --reviewer bob` leaves `alice-to-bob` awaiting alice's
    response; `pair start claude codex --as alice --reviewer bob` continues: the launch names that
    thread, the author answers with `pair send response`, and the round starts a new Codex reviewer
    conversation that reads the thread.
16. A managed reviewer can't run `pair brief`.
17. A turn interrupted after the CLI reported usage prints that usage; one interrupted before any usage
    report prints `usage unknown`.
18. The first author ran `brief` and only talked with the user (no send, no checkout change), then the
    user switches CLI: the source is that conversation, and the handoff turn is offered.
19. Case 8, then an incoming launch that fails without a transcript, either without learning its
    conversation ID or as a new Claude conversation with the ID pair generated: the next start still
    names the killed run, from `recent`. The same failure after a first author that only talked (case
    18) keeps that author as the source.
20. Start 1 shows source A and waits at `Start?`; start 2 runs B, which sends a request and exits; start
    1 is then confirmed and claims the free socket: it stops before any turn.
21. A start right after an editing run exits: `unchanged since it ended`; after a later edit to the
    checkout: `changed since it ended`. The same for a source that worked by a send and then exited.
