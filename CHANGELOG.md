# Changelog

## Unreleased

- `pair diff` shows what changed since the last review. Each `pair send request` and
  `pair send response` of a review now keeps a copy of the files Git shows, so a later round can be
  compared with the previous one even after a commit, amend or rebase. The last line of the
  reviewer's `pair wait` says how many files changed and names the command. A managed Claude
  reviewer, which can't run git, may run it. `--stat` lists the files, and `-- PATH...` narrows it.
  A diff over 32 KiB is only listed, to save the reader's tokens, unless you pass `--full`.
- `pair status` shows the latest approval and whether the checkout still has the files it was given
  for (`lastApproval` in `--json`). Committing them keeps it matching. The author sees the same when
  the approval arrives. Nothing is blocked.
- The copies hold the content of changed and untracked files that aren't ignored. They stay in the
  channel for open threads and the latest approval only. Set `PAIR_NO_SNAPSHOT` to turn them off. With
  a submodule, or when an unstaged change needs a Git filter such as LFS, the message is sent without
  one, and `pair send` says why.
- Two `pair send` commands at once can no longer open two threads in one lane or overwrite each other's
  message: the later one is refused. If a killed one leaves its lane locked, `pair status` names the file
  to delete.

## 0.13.3 (2026-12-18)

- Claude authors now keep the right conversation after `/clear` or `/resume`, even if
  you exit before the next review. Changing reviewer settings preserves that ID.
  Pair adds a `SessionStart` hook for the current launch only.
- Pair rechecks cached updates before showing a notice or attempting an automatic
  upgrade. A failed check skips both. A verified install or confirmation that the
  CLI is current refreshes the cache.
- `pair status` shows the CLI and Node versions and paths so you can identify which
  global installation your shell uses.

If a previous launch saved the wrong conversation or Claude hooks are disabled,
use `pair start claude -- --resume <id>` with the ID Claude printed on exit.

## 0.13.2 (2026-12-18)

- `pair stop` now warns if it cannot confirm that all managed process groups exited or
  if it detects that another app or terminal still has the Codex conversation open.
- When resuming a busy Codex conversation, pair waits briefly for it to close. If it
  stays busy, pair exits before launching the author and keeps the previous restart
  command. Close the conversation in the other app or terminal, then retry the same
  command.

These checks are best effort. Pair leaves shared Codex services and lock files untouched.

## 0.13.1 (2026-12-18)

- Fix `pair upgrade` reporting success when npm reinstalled a cached older release. Pair now
  requests the version returned by `npm view` and verifies the installed version before
  refreshing the worktree or reporting success. If the lookup fails, it tries `@latest` and
  verifies that the installed version is newer.
- Both `pair upgrade` and `PAIR_AUTO_UPGRADE=1` now ask npm to revalidate cached metadata
  with `--prefer-online` during installation.

If an older CLI keeps reporting the same upgrade, run
`npm install --global --prefer-online claude-codex-pair@0.13.1` in your terminal.
Check the version with `pair status`, then restart Claude Code and Codex.

## 0.13.0 (2026-12-18)

- Continue a task in another author conversation in the same worktree. When a handoff is
  available, `pair start` shows the source, checkout changes and open threads. Choose `Y` to
  reuse a saved note or ask the previous author for one, `r` to use existing records only, or
  `n` to skip the handoff. Without a transcript, pair offers the records only. Use
  `--handoff turn` or `--handoff records` to choose in advance. With `-y` or without a terminal,
  pair skips the handoff unless you specify `--handoff`.
- Generating a handoff note takes one visible turn. Claude runs without tools or session
  persistence. Codex uses a read-only, ephemeral fork. Pair shows the note and reports token
  usage when available. Press Ctrl-C to skip the turn. If it fails or reaches the five-minute
  limit, pair continues from the records without retrying.
- The author runs `pair brief` at launch to report its conversation ID and receive instructions,
  including any handoff and the next action for each open thread. An idle launch no longer hides
  the last run that worked. Resuming a conversation that already received the same handoff skips
  the question. On exit, pair prints the restart command when the session ID is known.
- Fix Codex author resume on Codex 0.178.0 and later. Pair omits `--add-dir` on resume because
  Codex keeps the conversation's saved workspace roots. Start a new conversation if you need
  different channel permissions, for example when adding `--serve-worktrees`.
- New best practices guides in English and Chinese cover review workflows, reusable prompts,
  test evidence, parallel worktrees and pre-merge checks.

## 0.12.0 (2026-12-10)

- `pair test <command>` runs a check, such as a build or tests, and records its exit status with a
  fingerprint of the files Git shows: HEAD, plus every changed or untracked file that isn't ignored.
  `pair send request` or `pair send response` with `--evidence` attaches, per command and directory,
  the latest run that started from the checkout as it is now, at most 10, runs that don't count as a
  pass first. When the reviewer's `pair wait` delivers the message, pair marks its header
  `with evidence`, shows the runs under it, before the message, checks the checkout again and says
  whether it still matches. The instructions let a reviewer credit a matching check instead of
  re-running it, unless it depends on what the fingerprint doesn't cover (ignored files, changes Git
  doesn't show, dependencies, the toolchain or the sandbox), or a pipe or `||` decides its status.
  pair checks the files, not the results, which the author reports: evidence saves re-running checks
  between partners that trust each other, and doesn't prove them. Without `--evidence`, nothing
  changes.
- In manual mode, `pair send request` warns when the reviewer neither waits nor has a Codex
  registration on this worktree's channel but does on another worktree's of the same repository,
  naming it: an author working in its own worktree sent from there by mistake, so the request never
  reached its reviewer. `pair wait` now marks its channel while it runs (refreshed every 30 seconds;
  a mark older than 90 seconds doesn't count), and `pair status` shows who is waiting (`waiting:`,
  and `waiting` in `--json`).
- In manual mode, `pair send` warns when the recipient registered a Codex session for notifications,
  doesn't wait on the channel, and has no listener on record for that session, so pair likely can't
  wake it and the message may wait until it checks pair: `pair_listen` hasn't run since it
  registered (under `approval_policy = "never"`, Codex refuses it unless the tool is already
  approved), or pair let go of it after Codex closed the session. `pair status` says the same of
  that session in place of "listener recovery not armed".
- A Codex session that runs `pair register` again keeps its listener's recovery: the listener's
  record moves to the new registration. Before, the record stayed with the old one, so pair status
  said recovery wasn't armed, and a restarted `pair mcp` couldn't take the listener over.
- `pair uninit` says when git tracks the pair instructions it removed, so git status shows changes
  to those files afterwards, naming each file as git does (through a link such as `AGENTS.md` ->
  `CLAUDE.md`, the file linked to). Check the diff and stage only the changes you mean to commit;
  `pair init` puts pair back.

## 0.11.0 (2026-11-20)

- `pair prune` deletes the channel and auto state of each worktree that no longer exists, for
  worktrees removed without `pair uninit --purge`. It asks first (`--yes` skips the question,
  `--dry-run` only lists them), takes name patterns to delete only some (`pair prune 'old-*'`),
  and keeps any an auto session still holds. Pair now records a channel's worktree when `init` or
  `send` runs there; prune also reads auto mode's state, Codex registrations and resets, and lists
  the channels it can't place.
- With `--serve-worktrees`, an owner killed just as it claimed a subagent worktree's socket could
  leave that socket behind, blocking later starts there: its guardian learned of the claim only
  after the claim's checks. The owner now binds a claim only once its guardian confirms it recorded
  it, and after the owner dies, the guardian probes the claimed sockets and removes only those that
  refuse connections.
- `send` and `wait` refresh each stale instruction file on its own: a `SKILL.md` they can't write,
  for example from a sandboxed Claude Code command, which may not write `.claude/skills`, no longer
  keeps `AGENTS.md` stale. The note names each file and its error.

## 0.10.0 (2026-11-18)

Any two participants can pair, whatever CLI runs them: Claude can review Claude, Codex can review
Codex, or you can name participants such as `alice` and `bob`, in manual and auto mode. A
participant is a name; the CLI that runs it belongs to the session. Without new names nothing
changes: `claude` and `codex` are the defaults and each other's partner, and existing channels,
history and registrations work as they are.

- **Auto mode.** `pair start [AUTHOR_CLI [REVIEWER_CLI]] [--as NAME] [--reviewer NAME]`: the
  words choose the CLIs, the flags the names. `pair start claude claude` pairs Claude with
  `claude_reviewer`, and `pair start claude claude --as alice --reviewer bob` names both. Only the
  CLIs a pairing uses must be installed. `pair start --as claude|codex` works as before. The restart
  command keeps the pairing, and every launch restates it to a resumed Claude author.
- **Shorter `pair help start`**: everyday options first, the rest under advanced options, with the
  details in the README.
- **Guided `pair start`.** In a terminal, `pair start` without a CLI asks whether to resume the
  recorded conversation (first, and only when there is one; Enter resumes it, and resuming reuses
  that session's settings, asking only whether to keep its reviewer model and effort), then
  for the CLIs, where to run, and the reviewer's model and effort. The model menu lists Claude's
  aliases or the models in Codex's own picker, and any other model ID can be typed; one that Codex
  doesn't list for your account asks for confirmation. For a Codex model, the effort menu lists
  only that model's efforts. Enter takes each default. It then prints the equivalent command and
  runs it, with the usual summary and `Start? [Y/n]`. Options given on the command line are kept and not
  asked again; scripts and `-y` see no change.
- **`pair status` shows what the reviewer actually ran with**, such as
  `model CLI default (ran gpt-6.1-sol) · effort CLI default (ran xhigh)`, read after each round from
  the reviewer CLI's own session file.
- **`pair uninit --purge`** also deletes the worktree's channel and auto mode's state (the resume
  record and log), so the next start begins fresh. It is refused while auto mode runs there.
- **`pair history <ID>` also shows a thread that is still open** in this worktree, such as the one
  `pair status` names, with where it stands.
- **Manual mode.** Give each agent its name and partner with `PAIR_AGENT` and `PAIR_PARTNER` (for
  Codex, as `-c 'shell_environment_policy.set.PAIR_AGENT="alice"'`), or in words. `send` takes
  `--to`, and a reply goes to whoever sent the message, as the `== next:` line says. `wait` covers
  every lane, replies owed first. `pair register --as NAME` wakes a named Codex participant.
- **Lanes** are `<author>-to-<reviewer>/`; `status`, `history`, `reset` and `clean` cover them all.
- **Retry advice.** When a reviewer's own error shows a retry won't help (its provider refused the
  content, it isn't signed in, or its account is used up), the failed round says so and the author
  asks you instead of spending another launch. A rate limit or a timeout keeps the usual retry.
- **`pair start` after an upgrade.** With `PAIR_AUTO_UPGRADE=1`, `pair start` installs a newer
  release from npm first and runs the same command with it; without it, `pair start` shows the update
  notice. It refreshes instruction files an older pair wrote before the agents start. Where auto mode
  already runs on other pair code (an older version, or another build of this one), `pair start` in
  a terminal offers to stop that session first, so it can be resumed with this pair; `pair status`
  and `pair ps` show each session's pair version.
- **`pair reviewer` without a running session** saves the change in the record of the worktree's
  last conversation, so resuming it with a bare `pair start` or the restart command starts with it.
- **`pair status` shows the running round and the last finished one**, with its verdict or failure,
  when it finished and the tokens its reviewer used (a resumed round counts only its own model
  calls). `pair status --json` gives the lanes, instruction states and the
  session's state to scripts. `PAIR_BELL=1` rings the terminal bell when a round finishes.
- **Review requests carry their validation**: each command and its result in a line, and what wasn't
  checked; reviewers say which checks they ran themselves.
- **Review launch limit.** `pair start --max-reviews N` caps the reviewer launches of a run,
  retries and served worktrees included; past it, pair launches nothing, keeps the request and
  tells the author to ask you. `pair reviewer --max-reviews N` changes it live, and `pair status`
  shows how many are used.
- **Review time limit.** The default limit per review round is now 30 minutes (was 15).
  `pair reviewer --timeout SECONDS` changes it in a running session from the next round, a failed
  thread's retry included, and a timed-out round's error names it. `pair status` shows the limit.

Fixes found while testing with the real CLIs:

- `pair reviewer` with the values already set says `unchanged`. `--thread` on a thread that ended
  (approved, completed or escalated) says so and names the new-thread settings, and `pair status`
  marks that thread finished. In a served worktree the advice points at the serving session.
- Upgrading a CLI with Homebrew during a session made every later review fail with
  `spawn …/Caskroom/codex/<old version>/bin/codex ENOENT`: pair kept the versioned path behind the
  `codex` link, and the upgrade removes that directory. pair now keeps the path it found on `PATH`
  (or the `--codex`/`--claude` path you gave), so each round launches the version installed then.
- Security: a Claude reviewer loaded the worktree's own `.claude` settings, so a branch's hooks ran
  with your permissions when a review started. It now loads only your user settings and no MCP
  servers, and reads the worktree's `CLAUDE.md` as instructions. A Codex reviewer likewise loaded the
  worktree's `.codex/config.toml`, MCP servers included; each round now starts in a fresh empty
  directory in pair's state, with the worktree added as writable, and reads its `AGENTS.md`. pair
  refuses a round when a `.codex` other than your own Codex home is on that directory's path.
- Security: pair wrote `AGENTS.md` and `.claude/skills/pair/SKILL.md` through symlinks and hard
  links, so a cloned branch or an agent could point `pair init`, a refresh or `pair uninit` at any
  file you can write. It now refuses paths that lead outside the worktree, into `.git` or to a
  non-Markdown file, never refreshes or overwrites a `SKILL.md` it didn't write, and replaces the
  files by rename. `pair status`, `pair init` and `pair start` say which path they refused.
- Security: in the channel, a symlinked channel, `archive` or lane let a thread's files move outside it (or
  an outside directory in), a predictable temporary file let a message overwrite another file, and a
  FIFO could block `pair mcp`, the auto owner or `pair status`. Pair now refuses them and reads only
  bounded regular files there.

- A Codex author in auto mode got none of pair's variables, so its review requests failed. A Codex
  TUI started without config overrides can run its session on Codex's shared app-server, whose
  commands don't see the launcher's environment. `pair start` now also passes them as
  `-c shell_environment_policy.set.NAME=…`. Earlier versions were affected too.
- The instructions tell agents to read their names with `echo`: macOS `printenv` shows only its
  first argument, which led agents to the default name.
- A Codex reviewer in manual mode stayed silent after Codex restarted `pair mcp` under it, for
  example when Codex's background service updated itself: the session's listener lived only in the
  old server, and nothing showed it was gone. Another server now takes over a listener lost in the
  last 10 minutes while Codex's background service lists the session as open, and logs why when it
  doesn't. A session closed and opened again later isn't notified until it listens again.
  `pair status` says whether a registration's listener can be recovered.
- Auto mode no longer ends when a Mac wakes from sleep. Node's monotonic clock counts the sleep, so
  the guardian took the owner for hung and stopped the session, author included. It now gives the
  owner a fresh deadline when its own watchdog woke late. Earlier versions were affected too.
- A review round's `--timeout` counts only time awake. A Mac that slept through a review used to
  time it out on waking, and the author had to rerun it with `pair wait`.
- `pkill -f "pair wait --as claude"`, meant for one stray wait, ended every auto-mode Claude
  author: pair passed the author's prompt, which names pair commands, on its command line. It now
  passes it in a file, to Claude with `--append-system-prompt-file`; a Codex author's first message
  points at the file. The instructions say to stop a background pair command by its task or exact
  PID, never by pattern; never to append `&` to a pair command or start a separate wait after a
  managed send; and to resume an interrupted auto session with the restart command `pair status`
  prints, not a bare `claude --resume`.
- An auto author's extra `pair wait` returns at once when nothing is pending, and no longer
  archives the final verdict that its managed send was about to print.
- When the author ends unexpectedly, `pair start` prints the restart command before it stops, and
  `pair status` shows it next to a stale owner socket too.
- Security: in auto mode each agent may write only its own channel (pair's home for a serving
  author), so you can drop a user-wide grant to `~/.pair` if you don't use manual mode. `pair init`
  says how to grant manual sessions one channel each. Control characters in agent-written text are
  escaped when `pair wait`, `pair history` or `pair status` print to a terminal, and pair start
  refuses a state path that would break a Claude reviewer's tool rules.
- A corrupt registration no longer stops others from registering, and when registrations block
  `pair start`, it names each one with `pair unregister --as NAME`.

Names other than `claude` and `codex` need 0.10.0 on both sides. An older pair refuses them, its
`status`, `history` and `reset` don't see their lanes, and an older `pair mcp` wakes only `codex`,
so restart Codex after upgrading.

## 0.9.2 (2026-11-09)

`pair history` now covers the repository's other existing worktrees, so a spec reviewed in one
worktree can be cited from another. Before, a reviewer's `pair history` saw only its own worktree,
which broke the natural flow with `--serve-worktrees`: the spec is reviewed in the session's
worktree, and a subagent's reviewer runs in the subagent's. Threads from other worktrees are read
only, marked with their worktree's path, and found with the caller's `PAIR_HOME`; an unreadable one
is skipped with a warning. Archiving, `pair clean` and `PAIR_KEEP` pruning stay per worktree.

## 0.9.1 (2026-11-08)

An auto session no longer hangs when its terminal goes away. On macOS, a write to a terminal whose
window has closed blocks forever, and the session wrote to its terminal while restoring it on exit:
the owner in its own cleanup, and the guardian after the owner died. Either could then keep running
indefinitely; one guardian left by a test ran for nine days. The restore now runs in a child process
with a one-second timeout, and the exact terminal settings are still restored while the terminal is
alive.

The README opens with a feature list, each item linking to its section.

## 0.9.0 (2026-11-06)

`pair start --serve-worktrees` lets an auto author delegate separate PRs to subagents that each work
in their own git worktree of the repository, such as Claude Code's isolated subagent worktrees. Each
subagent runs its own review loop there, through the session's reviewer, while the others keep
working. `--reviewers N` runs up to N reviews at once (default 1, max 8); the rest wait in one
first-come-first-served queue with the session's own reviews.

```sh
pair start --as claude --serve-worktrees --reviewers 2
```

A worktree's first request enrolls it after pair checks that it is a worktree of the same
repository, that the request comes from this session, and that no other session or reset owns it.
The session then holds that worktree's auto-mode socket until it stops. A worktree that is removed
or replaced, including a replaced `.git`, fails alone, and its reviewer is stopped. Failures and
reviewer settings are kept per worktree: in a served worktree, `pair status` names the session that
serves it, and `pair reviewer --thread current` fixes its failed round. A subagent never changes
the conversation `pair start --resume` reopens. Pair writes nothing in a served worktree: the
reviewer's rules come in its prompt, instruction files there aren't refreshed, and status there
doesn't suggest `pair init`.

The author prompt gives the author the rules to pass to each subagent. Without the flag, nothing
changes. The message format is unchanged, and a review request from an older CLI is treated as the
session's own. The README's Parallel work section and DESIGN.md's Served worktrees section describe
it; the spec is in `docs/specs/serve-worktrees.md`.

## 0.8.1 (2026-11-06)

The agents' instructions now cover parallel work with subagents. A subagent inherits the author's
pair environment, so following "when you finish a task, request a review" it could open a review
thread in a checkout other subagents were still editing, or in its own worktree, where no auto
session serves the request. A new Delegating work section tells the author that it owns the review
loop: subagents return their changes and validation results without running pair commands, the
author integrates them and keeps the checkout stable while the reviewer runs, and separate PRs are
reviewed one at a time in the session's worktree. A subagent is told not to run pair commands even
with the author's role in its environment.

The auto author prompt says the same, and the README gains a Parallel work section. For PRs
reviewed in parallel, run one `pair start --worktree` session per PR. Instructions refresh in each
worktree on the next `send` or `wait`.

## 0.8.0 (2026-11-06)

Pair now covers more than code review: brainstorm a design, review the spec, then review the code
that implements it, and change the reviewer's model while a session runs. Ask the author in your
own words; the README's new Workflows section shows what to say.

`pair send request --brainstorm` opens a thread for ideas before there's a design. The reviewer
answers with options, trade-offs and questions and `--verdict continue` or `complete`, and the
author replies with `pair send response`. The reviewer gets `PAIR_MAX_ROUNDS` turns (default 3),
stored when the brainstorm opens; on the last one `continue` is refused, and the reviewer completes
it with the options, a recommendation and the open decisions. A brainstorm never escalates and is
archived as `completed`. Both agents need 0.8.0: an older pair rejects a brainstorm as a corrupt
message instead of reviewing it as code.

A spec, plan or design doc in any format, such as a Markdown plan, an OpenSpec change or an ADR,
can be reviewed in an ordinary thread: the request names its paths and commit, and the reviewer
checks it for ambiguity, missing cases, untestable acceptance criteria and scope. A later code
review can cite that thread under `## Spec`; the reviewer reads it with `pair history` and reports
where the code departs from it. The managed Claude reviewer may now run `pair history`.

`pair reviewer` changes a running auto session's reviewer model or effort without a restart. Run
it in your own terminal: the author and its reviewer can't. A thread keeps the settings of its
first round, so a change applies to new threads and to the restart command `pair stop` prints.
After a round fails, for example on a mistyped model, `pair reviewer --thread current` changes that
thread before the author retries. `pair status` shows `reviewer for new threads` and the current
thread's settings in place of the override lines.

The README is reorganized around these workflows, with one section on changing the reviewer;
later sections are renumbered, and old links still work. Instructions refresh in each worktree on
the next `send` or `wait`; restart the agents afterwards.

## 0.7.4 (2026-10-31)

When a managed review fails, the author now shows you the error as printed, retries once, and if
the same failure comes back, stops and asks you, naming any reviewer model or effort a retry keeps.
The failure text states facts instead of telling the author to stop whenever an override is set.
The agents' instructions and the author's system prompt share this rule. Instructions refresh in
each worktree on the next `send` or `wait`.

If `pair wait` delivers a finished thread but can't archive it, for example in the Codex desktop
app, whose sandbox may not apply `writable_roots`, it warns and exits 0 instead of failing; the
next `wait` that can write the channel archives it. Inside Codex, the channel access error now
says to run the pair command outside the sandbox or grant the session write access.

## 0.7.3 (2026-10-30)

The documentation is restructured. The README now covers auto mode first. Resuming an author
conversation is described in one place (Author conversations), and worktrees in one section for
both modes. Out-of-date examples and old upgrade notes are gone; links to the old sections still
work. DESIGN.md's auto-session design is split into startup, review rounds, author conversations
and supervision. `pair help start` is shorter and shows `--resume`, and `pair help stop` covers
Codex authors too. No behavior changes.

## 0.7.2 (2026-10-30)

`pair start --resume` resumes the author conversation pair last recorded for the checkout the
session runs in, so a restart no longer means copying the ID that `pair stop` prints:
`pair start --as claude --worktree at-1810 --resume`. It uses the record only when it's for the
same CLI and has a known ID. It refuses a worktree that doesn't exist yet, and author arguments
that already select a conversation. The summary names the conversation and when it was recorded.
Only the conversation is reused; the other options come from the command line. A plain
`pair start` still starts a new conversation.

## 0.7.1 (2026-10-30)

`pair start` runs `pair init` wherever the session runs if pair's instructions are missing there,
and its summary says so. Before, `--worktree` initialized the new worktree only when the checkout it
was started from had pair set up, so sessions started from an uninitialized checkout ran without
the review rules.

`pair start --worktree NAME` reuses `../<repo>-NAME` whatever it has checked out, so renaming the
branch no longer breaks the next start. The summary shows the branch, or the commit of a detached
HEAD, and pair refuses to start if it changes while the prompt waits. A new worktree is still
created on branch `NAME`.

The author's review request now reports its own conversation ID. So `pair status` and `pair stop`
can show a restart command after `--continue`, `--fork-session`, a resume by name, a `/clear`, or
a new Codex conversation. A Codex author resumes with `-- resume <UUID> [options]`, and it always
gets `--cd <worktree>`, so a resumed session stays in the session's worktree.

If the author can't be started at all, `pair start` now says why instead of exiting 1 silently.

## 0.7.0 (2026-10-30)

`pair start` first prints where the session will run, the author's conversation and the
reviewer's settings, and in a terminal waits for Enter. `n`, Ctrl-C or end of input cancels before
anything is created. Use `-y` to start without waiting, for example in scripts that run in a
terminal. A reused `--worktree` is checked again after you press Enter, in case it was switched
while pair waited.

A failed review round now includes the reviewer's own error, shortened and with control
characters escaped. It also names any `--reviewer-model` or `--reviewer-effort` that a `pair wait`
retry keeps; to change them, stop the session and start it again.

A new Claude author gets a conversation ID that pair picks, and `--resume <UUID>` keeps its ID.
`pair status` and `pair stop` show the last known ID with a command that starts the session again
in its worktree and resumes that conversation. `--continue`, `--fork-session` and resuming by name
leave the ID unknown, and `--continue` together with `--resume` is refused. The author's
instructions name `"$PAIR_BIN"` rather than a path that changes on every run, so a resumed
conversation keeps working. Each launch also tells conversations from older versions to use
`"$PAIR_BIN"`.

`pair ps` lists a `--worktree` session's launcher under the worktree it runs in.

## 0.6.1 (2026-10-29)

`pair` with no arguments now lists `pair help [command]` in its usage, so per-command help is
discoverable without knowing about `--help`.

## 0.6.0 (2026-10-29)

`pair help <command>` and `pair <command> --help` explain each command and its options, and
`pair --help` also lists the environment variables.

`pair start --as claude|codex -- ARGS...` passes the arguments after `--` to the interactive
author, for example `-- --model opus`, and `--reviewer-args="ARGS"` passes options to every
reviewer round. Each accepts a listed set of options with at most one value each. The author's
list excludes print, background, subcommand and directory-switching options; the reviewer's
excludes anything that changes its tools, permissions or sandbox.

`pair start --worktree NAME` runs the auto session in the git worktree `../<repo>-NAME` on branch
`NAME`, creating both on first use and running `pair init` there, and reuses it later while it still
has `NAME` checked out. A branch that exists only on a remote is tracked (with
`checkout.defaultRemote` choosing among several), never replaced by a same-name tag. Options,
executables and the socket directory are checked before anything is created.

The README is rewritten as a shorter, RFC-style reference with numbered sections and a security
considerations section.

## 0.5.2 (2026-10-27)

Auto mode hardening. In a managed reviewer, pair refuses every command except `wait`, `send`,
`status` and `history`, and the Claude reviewer's tool allowlist permits only `wait` and
`send review`. This guards against mistakes and casual prompt injection in review material; it is
not a security boundary, since the Codex reviewer's sandbox can still write the channel and
worktree. A managed reviewer no longer refreshes instruction files in the worktree. A corrupt or unreadable verdict, or an
unwritable state directory, now fails only that review round instead of crashing the launcher
and its author. An existing Codex registration blocks `pair start --as codex` as well as
`--as claude`, and a managed `send` reports a review that another `pair wait` took. `pair init`
reports an invalid `PAIR_AUTO_SOCKET_DIR` instead of crashing after writing its files.
A reviewer's session is recorded for the review it started, even if its lane can't be read or its
verdict lands first, and a failed kill during emergency cleanup is reported on stderr and in
`auto.log` instead of crashing the launcher.

## 0.5.1 (2026-10-26)

Version 0.5.0 was briefly published and then unpublished. This release uses a new version number
because npm does not allow a published version to be reused.

Opt-in auto mode: `pair start --as claude|codex` opens an interactive author and manages its
reviewer automatically. Reviewers run one bounded round, resume their saved session for follow-ups,
and return verdicts inline to the author's `send`. `pair stop`, `status`, and `ps` expose lifecycle
control and diagnostics. A guardian cleans up owned process groups on exit, timeout, interruption,
or launcher failure; cleanup never kills processes from persisted PIDs. Auto mode currently
supports macOS and Linux.

`pair start` accepts `--reviewer-model` and `--reviewer-effort` to override the automatic reviewer's
settings on fresh and resumed rounds. Status and process listings show the requested overrides;
omitted values continue to inherit the CLI defaults. Author settings and CLI config files are
left alone.

`pair reset` clears stale pending requests in this worktree by moving the selected lanes into a
timestamped backup, preserving source files and finished history. `--as claude|codex` selects the
request author; `--dry-run` previews the reset. Reset refuses an active auto session and handles
malformed or legacy requests without parsing them.

## 0.4.1 (2026-10-22)

`pair upgrade` asks npm for the latest version first. When you're already on it, it installs
nothing and prints `already up to date`. After an install it shows only the files the new
`pair init` wrote or kept, not the sandbox and `codex mcp add` setup, and names the version it
upgraded to.

## 0.4.0 (2026-10-22)

`pair upgrade` installs the latest version from npm, then runs the new `pair init` in the current
worktree. `pair send`, `wait`, `history`, `clean`, `register` and `unregister` refresh stale
instructions on their own and say so on stderr. `pair status` stays read-only. Instructions now
carry the pair version that wrote them, so an older pair never rolls back a newer one's, and status
reports those as `newer`. `pair status` and `pair init` print a line when npm has a newer version.
They check at most once a day, and `PAIR_NO_UPDATE_CHECK` turns the check off.

From 0.3.x, upgrade this once with `npm install -g claude-codex-pair`. After that, use `pair upgrade`;
worktrees refresh their instructions on the next `pair send` or `wait`.

## 0.3.1 (2026-10-21)

`pair ps` groups processes by worktree: each block shows the worktree's registered Codex session (when found) and
when pair last woke it, then one line per process with its age and a short host name (`Codex CLI 0.163.0`,
`ChatGPT app`, `Claude Code (worktree leak)`). A session whose worktree was deleted shows as `(deleted)`, and
one whose parent exited as `⚠ parent gone`. `pair ps -v` adds each host's full command. `lsof` warnings no
longer leak into the output. The README no longer lists the ChatGPT desktop app as untested: waking Codex there works.

## 0.3.0 (2026-10-20)

`pair ps` lists every running `pair mcp` and `pair wait` on the machine, with its directory and the
process that started it (the Codex daemon, the ChatGPT app, or a Claude Code session). It needs `ps`,
which agent sandboxes often block, so run it in your own terminal.

## 0.2.0 (2026-10-14)

Codex now uses `pair mcp` to wake an idle session when a review message arrives. It no longer keeps
a long `pair wait` running. Claude Code's background wait remains available.
The release adds `pair register`, `pair unregister`, `pair mcp`, and `pair uninit` (which undoes
`pair init` in a worktree, including files written by 0.1.x, and keeps history); `pair status` shows Codex
notification state, and `pair init` prints the `codex mcp add` command.

If you are upgrading from 0.1.x, run `npm install -g claude-codex-pair`, run `pair init` in each
worktree, run the printed `codex mcp add` command once, and restart Codex with an approval policy
that permits MCP tools. With the `never` policy, `pair_listen` fails; `-a on-request` worked in the
live test. Without the MCP server, Codex checks once and then only checks again when asked to
"check pair".

The timeout line from `pair wait` no longer tells every agent to run it again. Each agent's generated
instructions now decide whether to wait again.

A relative `PAIR_HOME` now resolves against the worktree root instead of the current directory, so
every subdirectory of a worktree uses one channel. An empty `PAIR_HOME` now means the default.
