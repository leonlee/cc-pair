# cc-pair design

Claude Code and Codex review each other's work, or their own, talking through a shared directory
that works like a chat channel. In manual mode, each runs as a live session in its own terminal. In
auto mode, `pair start` runs the author interactively and starts the reviewer for each round.

## Decisions

| Topic | Choice |
|---|---|
| Topology | Manual mode uses two live sessions. Opt-in `pair start <author-cli> [<reviewer-cli>]` owns an interactive author and starts a headless reviewer for each round. |
| Roles | Symmetric. Either agent can author or review. |
| Participants | A participant is a name (`^[a-z][a-z0-9_]{0,31}$`, no dashes, so lane names parse); the CLI that runs it is a property of the session, never stored in a message or lane. `claude` and `codex` are the default names and each other's default partner, so existing channels and commands are unchanged. Self comes from `--as`/`PAIR_AGENT`; a new request's partner from `--to`, `PAIR_PARTNER` or the default partner; a reply's from `--to`, as the `== next:` line names it, never guessed. Specified in [docs/specs/participants.md](https://github.com/leonlee/cc-pair/blob/main/docs/specs/participants.md). |
| Interface | One `pair` CLI (Node/TS). The agents learn it from a thin prompt: a Claude skill and an AGENTS.md section for Codex. |
| Waiting | Manual mode. `pair wait` checks the files every second and returns as soon as a message arrives. By default it gives up after 540s, printing `no message … yet` and exiting 0 (agent UIs show any non-zero exit as a failure), which keeps a foreground run under Claude Code's 10-minute Bash cap. Interactive Claude Code sessions run `pair wait --timeout 3600` as a background command and spend no model turns until it exits. Codex can't do the same, because a finished background command doesn't resume it. Instead, pair's MCP server queues a fixed note into the Codex session when a message is pending (see Notifications), so an idle Codex makes no model calls. Codex never polls, because each check of a running command is a model call: without the MCP server it checks once and the user asks it to check again. Headless runs wait in the foreground. |
| Pickup | Manual mode: the reviewer waits in a loop ("be my reviewer"), Claude on a background `pair wait`, Codex woken by `pair mcp`. Auto mode: the launcher starts a reviewer for each round. |
| Request | The author's summary plus a list of files. The reviewer reads the files from the shared repo. |
| Review | Numbered findings with severity, and a verdict of `approve` or `changes`. Multiple rounds. |
| Specs | A spec or plan, in any format, is reviewed in an ordinary thread: the request names its paths and commit, and the instructions give the reviewer a spec checklist. An implementation's request can cite the approved thread under `## Spec`; the reviewer reads it with `pair history` and reports departures. Pair parses neither, so no message field or version boundary is needed, and the Claude reviewer's allowlist includes `pair history`. |
| Brainstorms | `pair send request --brainstorm` opens a thread for ideas in the author's lane. The reviewer replies `continue` or `complete` instead of `approve` or `changes`. Its statuses are `brainstorming` and `completed`, and the kind comes from the status, so pair ≤ 0.7.4 rejects the request as corrupt and can't review it as code; both agents need 0.8.0. The request stores `budget:`, `PAIR_MAX_ROUNDS` when it opened, so the agents' shells can't disagree on it; on the last round `continue` is refused. It never escalates. |
| Disputes | Cap of 3 rounds (`PAIR_MAX_ROUNDS`). A review that still says `changes` at the cap marks the thread `escalated`, and both agents stop to ask the user. |
| Concurrency | At most one open thread per lane, so a participant has at most one with each partner. |
| Delegation | A subagent inherits the author's pair environment, so the instructions make the parent own the pair loop: subagents return changes without running pair, the parent integrates them (or reviews separate PRs one at a time) in the session's worktree and keeps it stable during each round. Several threads per lane wouldn't stop files moving under a reviewer. With `pair start --serve-worktrees`, one owner also serves subagents' own worktrees (see Served worktrees). |
| Storage | `~/.pair/<repo>-<hash>/` (or `$PAIR_HOME`). The hash comes from `git rev-parse --show-toplevel`, so each worktree gets its own channel. A reviewer reads the author's files, so both agents must run in the same worktree, and parallel pairs in different worktrees stay isolated. |
| Format | Markdown files with flat YAML frontmatter that the CLI writes. Findings go in the body. |

## Layout

```
~/.pair/<repo>-<hash>/
  claude-to-codex/                    # lane <author>-to-<reviewer>: here claude authors, codex reviews
    <iso-ts>-<rand>/                  # one directory per thread; a path is never reused
      001-request.md
      001.pack                        # the files it was sent with, against its base tree (see Snapshots)
      002-review.md                   # round 1, verdict changes
      003-response.md                 # round 2
      004-review.md                   # round 2, verdict approve, status approved
  codex-to-claude/
  alice-to-bob/                       # any two other participants
  archive/<iso-ts>-<rand>-<lane>-<approved|escalated|completed>/
  codex.session                       # Codex session that pair_listen may notify for codex (pair register)
  sessions/<name>.json                # the same, for any other participant (pair register --as NAME)

${XDG_STATE_HOME:-~/.local/state}/pair/<repo>-<hash>/   # written by pair mcp and pair start, outside agent sandboxes
  codex.listen.log                    # what the MCP listener did, newest last; .1 holds the previous 256 KB
  claims/<thread>.<message file>.<session id>
  listeners/<name>.<session id>.<generation>.json  # pair_listen's record, for a replacement server
  auto.json                           # the live auto session's state; removed when it ends
  auto.log                            # reviewer output, rotated at 256 KB
  author.json                         # the author's last known conversation; survives pair stop
  auto-<run>/bin/pair                 # the run's CLI wrapper ($PAIR_BIN); removed when it ends
```

Each message has this frontmatter, written by the CLI: `from`, `type`, `round`, `verdict` (reviews only), and `status` (`open`/`approved`/`escalated`, or `brainstorming`/`completed` in a brainstorm). A brainstorm request also has `budget`, and a review's request or response `snapshot` when pair could take one.
The CLI writes to a dotfile first and then renames it, so readers never see a partial message.
When the CLI reads a message, it checks every field and fails with `corrupt message <path>: …` if anything is invalid. It doesn't guess.

## Protocol

The thread state comes from the last message, so there is no separate state file:

| Last message | State | Whose turn |
|---|---|---|
| none | idle | author may `send request` |
| request / response | awaiting-review | reviewer: `send review --verdict …` |
| review, status open/brainstorming | awaiting-response | author: `send response` |
| review, approved/escalated/completed | closed | author reads it with `wait`, then it's archived |

`pair wait --as X` returns the first message where it is X's turn, in any lane: X's author duties
(reviews in `X-to-*`) first, then its reviewer duties (requests and responses in `*-to-X`), oldest
first within each. It prints the message and a `next:` line telling the agent what to do, with
`--to` naming the delivered lane's counterpart, so a reply never goes to a configured partner by
mistake. Calling `wait` again before
acting returns the same message, because X still owes a reply. If the thread already has earlier
messages, `wait` also lists their files. An agent that lost its context, for example after a
restart, can then read the history instead of seeing only "F1 fixed".

Finished threads go to `archive/`. Whenever a thread finishes, `pair` deletes all but the `PAIR_KEEP`
most recently finished ones (100 by default; `all` keeps everything; `0` keeps none). "Most recently
finished" means by when the thread's last message landed, not when it started, so a thread that just
finished always survives when `PAIR_KEEP` is at least 1. An invalid `PAIR_KEEP` makes `send` and `wait`
fail before they touch any thread. If automatic cleanup itself fails (for example, an undeletable
directory), `pair` prints a warning and still delivers the result or writes the request.
If `wait` delivers a closed thread but can't archive it, for example from a sandbox that can read
the channel but not write it, it warns and still exits 0; the thread stays closed in its lane, so
the next `wait` delivers it again and the first one that can write archives it.
Archiving is safe against concurrent readers and stale `wait`s. A thread disappearing mid-read
counts as closed, and a stale archive can only target its own, already-archived directory, so it
never touches a newer thread.
`pair history` lists finished threads, most recently finished first, and
`pair history <id>` prints one transcript, also of a thread still open in this worktree, whose ID
`pair status` shows. It reads this worktree's channel and, read-only, those of
the repository's other existing worktrees from `git worktree list`, found with the caller's
PAIR_HOME, so a spec reviewed in one worktree can be cited from another. Their threads are marked
with their worktree, and an unreadable one is skipped with a warning. Archiving and cleanup stay
per worktree. `pair clean --keep N` deletes all but the N newest right
away. The flag is required, so a bare `clean` deletes nothing. Neither kind of cleanup touches
active threads.

`pair status` adds the canonical worktree root, installed package version, and instruction
freshness to the channel and lane states. Freshness compares the marked pair section in
`AGENTS.md` and the generated Claude skill against the same templates used by `init`. It is
read-only and describes files on disk, not instructions already loaded into a running session.
The comparison ignores the `<!-- pair x.y.z -->` stamp that records which version wrote a file.

`send`, `wait`, `history`, `clean`, `register` and `unregister` run the same check once at startup,
not on each poll, and rewrite stale files. They skip files stamped by a newer pair, so worktrees
shared by two versions don't flip back and forth. A write failure is a warning on stderr, so a
read-only sandbox still delivers messages. `status` stays read-only, and `mcp` never refreshes:
it runs unsandboxed and only reads. Text `status`, `init` and `start` check public npm for a newer
version unless `PAIR_NO_UPDATE_CHECK` is set. Node installations share `latest.json` under the state
directory. A CLI at or ahead of the cached version reuses the result for up to 24 hours.
An older CLI rechecks before displaying a notice or attempting an automatic upgrade because a
release can be superseded or withdrawn. A failed check skips both. A single start shares the
lookup between the automatic upgrade and the notice.
`init` also keeps files a newer pair wrote; deleting them is the way to downgrade. The refresh note goes
to stderr after the command's own output, so `pair wait`'s first line is still the delivery or
timeout line agents read.

`pair upgrade` asks `npm view` for the configured registry's latest version. If already current,
it updates the cache and refreshes instructions in-process. Otherwise it installs the exact
version because npm can resolve `@latest` differently for a lookup and an install. If the lookup fails, it installs
`@latest`. The automatic upgrade at startup also uses `@latest` because the configured registry
can differ from public npm. Both paths ask npm to revalidate cached metadata with `--prefer-online`.

After npm exits successfully, pair reads the installed package version under `npm root --global`.
It must be newer than the running CLI and match any explicit install target. Pair then caches
the verified version before the installed CLI refreshes instructions with `init` or takes
over a start. This also avoids running an unrelated `pair` earlier on PATH.

Channel operations report `EACCES` and `EPERM` with the affected path and the sandbox
configuration printed by `init`. Either ordinary permissions or sandbox restrictions can
cause these failures. Input message files, instruction files, and installed assets are handled
separately. Automatic pruning still warns and continues; its diagnostics follow the delivered
message so `wait` keeps its protocol header first even when stdout and stderr are merged.

## Notifications

`codex queue --thread <id> --message <text>` starts a turn in an idle Codex session, and queues
behind a busy one. It works only outside both sandboxes, because it opens Codex's state databases
under `~/.codex` read-write. Claude's sandbox can't run it unless it's given write access to
`~/.codex`, which holds Codex's own config. So `send` doesn't call it. Instead, `pair mcp` runs as
a stdio MCP server that Codex starts outside its shell sandbox.

1. Codex runs `pair register --as NAME` in its shell. The CLI writes the registration with
   `CODEX_THREAD_ID`, which Codex sets in its shell environment, into the channel of that shell's
   worktree: `codex.session` for `codex`, `sessions/NAME.json` for any other name. One Codex
   session registers as one participant; `sessions` must be a real directory, never a symlink, so
   `register`, `unregister` and `uninit` can't write or delete through it.
2. Codex calls `pair_listen`, which takes no arguments. The server reads the session id from the
   call's `_meta.threadId`, which Codex sets, and requires exactly one registration, across channels
   and names, that names that id. A corrupt or refused registration is skipped, not fatal to the
   others. The model supplies no id or path, and the server's own cwd is never used.
3. Every second, the server reads `pendingFor(channel, NAME)`. It never calls `wait`, so it
   never archives anything. When the newest pending message file differs from the last one it
   announced, it runs `codex queue` with a fixed note telling Codex to run
   `pair wait --as NAME --timeout 5`. The name is validated and message text never goes into the
   note, so the partner's words never arrive as user input. Before every dispatch it checks that the
   registration still names its session. `pair unregister` or a
   newer `pair register` stops it.

Before sending, a server creates a claim file for the message and session, using an exclusive
create, and writes `sending` in it. Only the server that creates it sends the note, so
two Codex processes attached to one session, or a repeated `pair_listen`, don't send it twice. After
`codex queue` succeeds, the claim says `sent`. Other servers then treat the message as notified.
While it says `sending`, they wait. If `codex queue` fails, the claim is removed, so the retry can
claim it again. If a claim still says `sending` after 60s, twice the queue timeout, its sender died
mid-send, and the next server takes it over. Two servers taking over at the same moment can both
send, which costs one extra short turn. A queue call that accepted the note but timed out before
exiting can also be retried and send one extra note. Claims older than 7 days are deleted when a
session starts listening.

The server runs outside both sandboxes, and agents can write the channel. An agent could replace a
file there, or a whole directory on the path to it, with a symlink, and could do it between any
check and the write that follows. So `pair mcp` never writes in a channel. Its log and claims live
in `${XDG_STATE_HOME:-~/.local/state}/pair/`; relative `XDG_STATE_HOME` values are ignored. Agent
sandboxes cannot write there by default. The server still reads the channel, opening those files
with `O_NOFOLLOW`. It runs `PAIR_CODEX`, an absolute path set when the server is registered, never
`codex` from `PATH`, because an agent-writable `PATH` entry would turn the fixed call into
unsandboxed code execution.

Every pair command reads channel files the same way: `O_NOFOLLOW | O_NONBLOCK`, then `fstat` for a
regular file of at most 16 MiB, counted while reading as well, so a planted FIFO or a growing file
can't block a server or the auto owner, and no single file can exhaust one (a thread's files
together aren't bounded); `send` refuses a message that would exceed it. The auto owner reads a
served worktree's `.git` file the same way. The
channel itself, a lane and the archive must be real directories (`pair uninit --purge` only unlinks
a symlinked channel): renaming a thread through a symlinked one would carry
agent-written files out of the channel, or pull an outside directory in. A message's temporary file
has a random name opened with `O_EXCL`. Instruction files are resolved through any links and must
stay inside the worktree and outside `.git`, ending at a Markdown file (`AGENTS.md -> CLAUDE.md` is
fine, `-> .env` isn't), are read only as single-link regular files of at most 1 MiB, and are
replaced by an exclusive temporary file and a rename. A `SKILL.md` counts as pair's only with pair's
header, stamp or a released copy's hash; any other is reported and left alone. These checks
don't hold against an agent swapping a parent directory between check and use; that needs pinned
directories, still to come.

A message is announced once. A failed `codex queue` is retried with backoff up to 60s. If a message
is still pending 10 minutes after its note, the server logs a stall warning and doesn't announce it
again: the turn may have failed or been cancelled, may be waiting for an approval, or the review may
just be long. Watches live in the MCP process. Codex's app-server daemon starts it and ends it when it unloads
the session, which took 1–2 minutes after the last TUI on that session quit. Until then, a new
message still starts a turn with no TUI attached. `pair unregister` stops notifications right away.
A note already accepted by the daemon still runs either way, so the prompt tells Codex to ignore a
note that arrives after the user said stop. A repeated note costs one short
turn: `pair wait --timeout 5` prints `no message` and Codex ends its turn.

Codex can also replace a server under a session that stays open: its daemon updater restarts the
daemon, and with it every MCP server, without the session calling `pair_listen` again. The new server
can't tell which session it serves (`initialize` carries no thread id). So `pair_listen` also writes a
listener record, `listeners/<name>.<thread>.<generation>.json` beside the claims, where the generation
hashes the registration's time: a newer `pair register` of the same session gets a new file, and an
old server removing its own can't remove the new one. Records survive the server; they are removed
when the registration they name is gone or replaced, never on a server's exit, which looks the same
whether the user closed Codex or Codex restarted the server.

A listening server refreshes its record's mtime every 30 seconds: the listener's heartbeat. Every
30 seconds each server also checks the records it doesn't watch itself. A record whose heartbeat is
more than 90 seconds old has lost its listener. If that happened less than 10 minutes ago, the server
asks the running daemon, over its control socket (`$CODEX_HOME/app-server-control/
app-server-control.sock`, JSON-RPC over WebSocket), for `thread/loaded/list`. If the session is
loaded, the server adopts the record: it refreshes the heartbeat itself, and for an undelivered
message (no claim, or one not yet `sent`) claims and queues the note as a watch would. It asks again
on every pass. As soon as the daemon stops listing the session, it removes the record, so the
session must call `pair_listen` again however soon it is reopened. An adopted record whose heartbeat
reaches 10 minutes, because the daemon couldn't be asked, expires too. If the session isn't loaded, or the daemon can't be asked, it logs why and sends nothing.

The 10 minutes keep recovery to what it is for, a server Codex replaced under a session that stayed
open, which takes a minute or two. A session that was closed and is opened again later, perhaps
only to read it, isn't notified: it must call `pair_listen` itself, as the instructions say after a
resume, so opening an old session never starts a turn the user didn't ask for. pair never starts a
daemon or resumes a session, and `codex queue` would accept a note for a closed session, so the
daemon's answer is the only liveness check. A session that doesn't run on the shared daemon isn't
recovered. With no recently lost listener, recovery reads files only.

## Auto sessions

`pair start` runs in the user's terminal outside agent sandboxes. The launcher owns a private Unix
control socket for the worktree and forks an IPC guardian, which owns the interactive author and
each bounded reviewer.

The session's pairing is fixed at startup: the author's name and CLI, and the reviewer's name and
CLI. The words after `start` choose the CLIs (the reviewer's defaults to the other one), and `--as`
and `--reviewer` the names. Each name defaults to its CLI's, or to `<cli>_reviewer` for a reviewer
that would get the author's. Names never choose CLIs, except in the 0.9 form without CLIs, where
`--as claude|codex` (or `PAIR_AGENT`) is also the author's CLI; with a CLI, `PAIR_AGENT` is
ignored. Each agent gets its own name as `PAIR_AGENT`, the other's as `PAIR_PARTNER`, and its CLI
as `PAIR_AUTO_CLI`, which picks the session-ID variable it reports. Launch arguments, tool allowlist, output parsing and effort names
follow each side's CLI, so a same-CLI reviewer is launched like any other, with its own
conversation per thread. Only the CLIs the pairing uses are resolved. The restart command starts
with the author's CLI and adds only what the defaults wouldn't give back, so it reproduces the
pairing in any shell.

### Startup

When the command doesn't name the author's CLI and stdin and stdout are terminals (no `--yes`),
pair asks first: a resume when this checkout (or the given `--worktree`) has a usable record. The
record keeps its session's pair start arguments (`start`, as in its restart command, with the reviewer
settings it last had). Resuming reuses those arguments with `--resume`. Unless the command line
specifies a reviewer model or effort, pair asks whether to keep the recorded reviewer settings.
Declining reopens the model and effort questions. An added option
that the command line also gives, on either side of `start`, is left out, so the command line's
wins. Those arguments may name a CLI's path, so such a record is offered even when its CLI isn't on
PATH. A record written by an older pair fixes only the author's CLI and the location. Otherwise pair asks for the CLIs, the location with a resume for that
worktree's record, and the reviewer's model and effort, skipping whatever the command line gave. Its answers become ordinary
arguments inserted after the `start` word. Pair prints the resulting command and runs `main` again
with it, so a guided start is parsed, validated, summarized and confirmed exactly like a typed one.
The questions use only read-only facts (installed CLIs, `planWorktree`, the author record, the
models to offer), and cancelling one stops before anything else runs. The models are Claude's aliases,
or the ones Codex's picker lists in its `$CODEX_HOME/models_cache.json`. That file is Codex's internals, so
pair uses it only to offer choices and to question a typed Codex model that it doesn't list,
hidden ones included: any model ID can still be used, and without the file the question is free
text.

The checks run first: options and the pairing, the forwarded argument allowlists, the executables, the
`--worktree` name and target, and the `--resume` record. The only thing prepared before
confirmation is the private socket directory, which is created if missing so its ownership and
mode can be checked. Pair then prints the plan: the worktree, the author's
conversation and the reviewer's settings. With a terminal on stdin and stdout and no `--yes`, it
offers a handoff when eligible (see [Changing the author](#changing-the-author)), then accepts
Enter, `y` or `yes` at the final confirmation. Readline releases stdin before the guardian
launches the author.

A new `--worktree` is created on branch `NAME`, and pair verifies `refs/heads/NAME` afterwards, so
a tag named `NAME` can't win. A reused one only has to belong to the repository (same top level and
`--git-common-dir`); its HEAD, the full ref or the commit when detached, is shown in the summary and
compared again after Enter, so pair never starts on a target other than the one confirmed. The
agents follow pair's instructions for findings, severity and verdicts, so pair runs `pair init` in
the session's checkout when either instruction file is missing there. The launcher then changes to
that checkout, so `pair ps` groups it there, and binds the socket. A second launcher can't bind it;
`pair status` and `pair stop` contact the live owner, and persisted PIDs are diagnostic only.

The socket lives under a private `/tmp/pair-auto-<uid>/` (or `PAIR_AUTO_SOCKET_DIR`) because macOS
limits Unix socket path length. The path is canonicalized, and a Claude author receives an exact,
per-session `sandbox.network.allowUnixSockets` entry through `--settings`; no settings file is
edited. A Codex author always gets `--cd <worktree>`, because a resumed Codex session otherwise uses,
or offers, the directory it was recorded in. If the author can't be spawned at all, pair says why.

### Snapshots

A review's request and response record the files they were sent with, so rounds can be compared and
an approval checked against the checkout. Designed in brainstorm thread
2026-12-28T13-11-16-712Z-88dad2.

- **Content.** The tree `git add -A` would leave to commit, so committing those files gives the same
  tree. A digest with HEAD in it, or one of raw bytes under a clean filter, wouldn't have that
  property. It's built in a copy of the user's index, which holds what the worktree can't show: a
  mode with `core.fileMode` off, a renormalized file, a file staged through a filter. Only the paths
  where the worktree differs from that index, or that are untracked and not ignored, are updated. A
  path Git counts as deleted is removed without looking at the worktree, where something may still
  be: a file behind a link that replaced its directory. Known difference: on a case-insensitive disk,
  new files in a directory renamed only in case keep the new spelling, where `git add` keeps the old.
- **Listing.** `git diff` saves refreshed file times, whatever `GIT_OPTIONAL_LOCKS` says, and its lock
  could fail a Git command the user runs meanwhile: the copy avoids that too. It is dated just
  before the original, since with a newer copy Git misses a same-size edit made in the tick the
  original was written. Git exits with 0 after skipping a directory it can't open, or a name it refuses
  to store (`git~1/x`, which `git add` rejects), so a warning fails the listing and the update.
- **Storage.** `snapshot: {"tree","base"}` in the message and `NNN.pack` beside it, written first.
  The pack holds what the tree adds to `base`, HEAD's tree. Excluding HEAD's commit instead would
  pack every unchanged file. Nothing is added to `.git` (a Codex author can't write it), so the
  base's objects can be garbage collected after a rebase; the comparison is then unavailable.
- **Reading.** The channel is agent-writable, so a pack is read as a bounded regular file and
  imported by `git index-pack` into a scratch object directory. The tree ID in the message is
  the check that it's the right one. A missing or wrong pack is an error, never "no changes".
- **Git runs nothing of the user's.** Hooks, fsmonitor, external diffs, textconv and lazy fetches are
  off. Filter drivers are blanked but marked required, so Git fails wherever it would run one, and
  the snapshot is unavailable: `git add` would run a command on files that no `git status` had passed
  to it. That includes a file that was only touched, or written in the same second as the index,
  until Git next refreshes the index: without the filter, nobody can tell whether it changed.
- **Endpoints** follow the thread's state, not who asks, and `pair diff` prints both. An approval is
  of the submission. A checkout that changed during the review is reported beside it, without a
  lasting mark: the statement is about content, and comparing endpoints can't see an undone edit.
- **Reporting.** `pair wait` puts counts on the `== next:` line, the only one after the message that a
  message can't imitate, and leaves the diff to a command. That's one tool call for the reviewer
  instead of a diff of unknown size in every delivery. What a tool prints stays in an agent's context
  for the rest of its turn, so a diff over 32 KiB (about 8,000 tokens) becomes a list of its files. Error text stays off that line, since it can
  name a file, and a file's name can say anything; `pair diff` prints it.
- **Races.** A send holds its lane, with an exclusively created `.sending` file, from its look at
  whose turn it is until the message is in place. Of two sends at once, the later one is refused
  instead of opening a second thread or replacing the reply. The snapshot, which can last seconds, is
  taken before that, so a response is also refused if another round passed meanwhile. A send that
  waits 5 seconds for the lane fails, sending nothing, and names the file. It never takes the lock
  over: a stopped or slow send looks like a killed one, and would go on to overwrite a message. A
  killed one's lock has to be deleted by hand; `pair status` shows it.
- **Retention.** Archiving a thread empties every archived pack but the last submission's of the latest
  approval. Deleting one would change its directory's modification time, by which history and cleanup
  order threads, and a concurrent cleanup could take an old thread for the latest approval. What a
  killed send stored is emptied too: with its thread, or by the lane's next request if it never
  wrote the message.
- **Best effort.** Any failure to take or store a snapshot sends the message without one. Each capture or
  comparison has 30 seconds. A killed one leaves its scratch directory, which only the user can
  read, to the system's cleanup of temporary files.

Not covered: work committed before the first request (round 1 compares with HEAD, and pair doesn't
guess a base branch), submodules and Git filters.

### Review rounds

Each request or response from the author asks the owner, over the socket, to run one review round,
and waits for its result. The owner checks that the message is pending in the session's lane,
`<author>-to-<reviewer>`; the author's inline result and retry `wait` read only that lane, so
pending or unread threads in other lanes are left for manual use;
duplicate requests for the same running message share the job. The reviewer is told to read one
message, send one verdict and exit, and `pair send`/`wait` also check its role and expected message,
so an unrelated author duty in the opposite lane can't be picked up. The verdict on disk decides
success, not the exit code. A successful verdict returns through the author's original `send`, with
the usual formatting and archiving; this replaces idle waits and MCP notifications. Interactive
Claude runs these blocking commands as background Bash tasks, avoiding the foreground tool timeout.

Reviewers stream JSON events into the launcher, which records their session IDs. A saved session is
resumed only within the same review thread; no `--last` lookup is used. `--reviewer-model` and
`--reviewer-effort` apply to every launch, including resume: Codex receives `--model` and
`--config model_reasoning_effort="LEVEL"`, Claude `--model` and `--effort`. They never reach the
author or either CLI's config. Status shows the requested values, with `CLI default` for omitted
ones, since the launcher does not resolve inherited settings. After each round it reads what the
reviewer actually ran with from the CLI's own session file and shows it where it differs:
Codex's last `turn_context` in `$CODEX_HOME/sessions/…/rollout-…-<id>.jsonl`, and Claude's last
main-thread assistant entry in `$CLAUDE_CONFIG_DIR/projects/<cwd>/<id>.jsonl`. These files are
the CLIs' internals, so this is display only: nothing depends on it, and a missing or changed file
just leaves the requested values. The line for new threads shows the latest round's values only
when that round was given the same settings. Effort names are checked per backend
before startup and on every change; each CLI decides whether it supports the combination.

`pair reviewer` changes the settings on the live owner, over the control socket, without a restart.
A reviewer never loads the reviewed worktree's own agent configuration, which a branch or an agent
can write. Claude gets `--setting-sources user --strict-mcp-config` and is told to read `CLAUDE.md`.
`codex exec` loads `.codex/config.toml` from its start directory and that directory's ancestors (MCP
servers, `notify`, providers, writable roots) unless the user's own config marks the path untrusted,
and a command-line `-c` can't mark it. So each Codex round starts in a fresh, empty `reviewer-*`
directory in the run directory, which agents can't write by default (unlike `TMPDIR`), removed when
the round ends, with `--add-dir` for the worktree and the channel and `--skip-git-repo-check`; its
prompt names the worktree and its `AGENTS.md`. Before the launch, pair refuses the round if any
directory on that start directory's path holds a `.codex`, other than the user's own Codex home: the
state directory may be inside a repository, the session's or a served worktree's. This checks before
use; an agent racing it is the documented limit.
`PAIR_AUTO_ROOT` tells the reviewer's pair commands which worktree they act on.

Each auto-mode agent gets write access to its own channel only: Claude through `--settings`
(`sandbox.filesystem.allowWrite`, which still applies under `--setting-sources user`), Codex through
`--add-dir`. A serving author's grant is pair's home, where its subagents' channels are. Codex 0.178.0
keeps a resumed conversation's saved workspace roots and refuses an `--add-dir` it can't confirm
there before resuming, so pair checks `codex --version` and leaves `--add-dir` out of a resumed Codex
author's arguments for those versions: a conversation pair started has the channel among its roots.
The probe runs first, before the socket, any state and the guardian (whose heartbeat it must not hold
up), so a Ctrl-C while it waits leaves nothing behind, and counts only a successful `codex-cli X.Y.Z`
line. A resume doesn't narrow the saved roots either: a conversation started with
`--serve-worktrees` keeps pair's home writable when resumed without it. A Claude
reviewer's `--allowedTools` names the run's wrapper path inside comma-joined rules, so pair start
refuses a path with a comma or a parenthesis rather than let it end a rule early.

The time limit (`--timeout`) isn't part of a thread's snapshot: each launch reads the current value.
The launch limit (`--max-reviews`) is the owner's: it counts every reviewer process it launches this
run, retries and served worktrees included, and checks the count just before a launch, so a review
past it is refused without spending anything and keeps its request. A launch is reserved when the
owner asks the guardian to spawn it, so concurrent rounds can't pass the limit, and returned if the
spawn fails. It isn't a cost estimate: a
launch's cost depends on the reviewer. A restart counts from zero.
A thread takes a snapshot of the settings at its first launch and keeps it for its follow-up rounds
and retries, so by default a change applies to new threads; the restart command `pair stop` prints
uses the current ones. `--thread current|ID` changes one thread instead, and only the pending one
whose last round failed: the owner checks that no round is reserved (a launch reserves the round
before its process exists, so a missing PID doesn't count), that the failed message is still the one
waiting, and that it has no verdict, then changes the snapshot in the same synchronous step, so a
concurrent retry either launches first, making the change fail, or uses the new settings. The
change drops the thread's saved reviewer session, since a conversation may not resume under another
model; the next round starts a new one, which reads the earlier messages. The change doesn't retry
by itself, and a failed attempt doesn't count as a round. The CLI refuses `pair reviewer` from the
author or a reviewer (`PAIR_AUTO_ROLE`), so an author can't choose the reviewer that judges it. This
is workflow discipline, not a security boundary: the author can reach the socket.

A failed round keeps the request, and an explicit author `wait` retries it. Its error includes the
last error the reviewer reported in its JSON stream (Codex `error` or `turn.failed`; Claude's failed
`result`, from `errors[]` and `result`), capped at 4000 characters, with control characters escaped
and labeled as reviewer output. When a model or effort override is set, the error names it, says
that a retry keeps it, and names `pair reviewer --thread current` to change it first.

The owner also reads that message for retry advice, matching only failures the CLIs were seen to
print: a provider's content refusal, a missing sign-in or a used-up account means a retry is unlikely
to help, so the error tells the author to ask the user instead of retrying; a rate limit or a timeout
keeps the usual retry. Anything else is unknown and keeps the one-retry rule. A match is advice, not
proof, and a verdict on disk still decides a round. The owner records the running round (queued and
launch times) and the last finished one (verdict, or failure and its advice, with its finish time)
for `pair status` and `pair status --json`; times there are wall-clock, so a sleep counts, unlike
for the time limit. Both, and the bell `PAIR_BELL` rings when a round finishes, cover the session's
own worktree, like its last error. The bell is best effort: a closed terminal doesn't stop the owner.
An error the reviewer printed before a later turn succeeded is still shown but doesn't decide the
advice, and a timeout is judged as a timeout whatever the reviewer printed before it.

### Author conversations

Pair records the author's conversation so a restart can resume it. The ID is known before launch
when pair can set or read it: pair passes `--session-id` to a new Claude conversation, and keeps the
ID of Claude's `--resume <uuid>` or Codex's `resume <uuid>`. Codex is resumed only by ID, since a
name, a search or `--last` could pick another directory's conversation. In every other case (a new
Codex conversation, `--continue`, `--fork-session`, a `--resume` name or search term), the CLI
picks the conversation. Both `pair brief` and review requests carry the ID the CLI sets for
commands it runs, `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID`. The launcher removes both
variables from the author's inherited environment. `--continue` together with `--resume` is refused.

The Claude author also gets a synchronous `SessionStart` command hook through `--settings`.
On `clear` and `resume`, the hook passes the event's `session_id` to the owner even if no
further pair command runs. A fork could be a background copy, so it is excluded. The owner
checks the root worktree, run ID and conversation UUID. An identity update alone doesn't
mark work or claim a handoff was delivered. If hooks are unavailable, `brief` and review
requests still report the ID.

`author.json` (written atomically, mode 0600, validated on read) keeps the last known ID, how it was
learned, and a restart command that starts with `cd` to the worktree and drops `--worktree`. It
survives `pair stop` and is presented as recovery data, never as proof that the conversation still
exists. `pair start --resume` is the explicit way to use it: it adds the recorded ID as the author's
selector only when the record is valid, is for the same CLI and has a known ID, and it refuses
author arguments that already select a conversation. In a terminal without a CLI word, guided start
also reuses the record's saved start arguments (typed options still win); with a CLI word or without
a terminal, only the conversation is. A plain `pair start`, or one with `--continue`, never resumes
the record by itself.

An author's prompt lives in a file in the run directory, not on its command line: the prompt names
pair commands, and there `pkill -f "pair wait …"` matched every auto-mode author. Claude takes it
with `--append-system-prompt-file`. Codex has no append-from-file option (its instructions file
replaces Codex's own), so its first message tells it to run `pair brief`, which prints them, and
names the file as the fallback; `PAIR_AUTO_PROMPT_FILE` lets the instructions reread it after
compaction. Claude's first message tells it to run `pair brief` too. `brief` goes through the
owner's socket with the run's ID: it reports the conversation and gets the path of this launch's
text, a file in the run directory (the Codex fallback names it too), so anything a launch adds (the
handoff below) never reaches a command line and no socket limit applies to it.

### Changing the author

`docs/specs/author-handoff.md` is the spec. `author.json` also keeps the run's ID, its launch time,
the checkout's fingerprint at launch and at exit (the one `pair test` takes), `worked`, a copy of the
latest run that worked (a managed send from the run, a subagent's included, or a fingerprint that
changed from launch to exit), and `recent`, the latest earlier run whose transcript exists. A run
that did neither keeps the previous `worked`, so a failed launch or a talk-only run can't hide the
run that worked; a record from before these fields counts as its own `worked`.

Work is tracked per launch. If a Claude author requests a review, then runs `/clear` and
exits, the launch's final conversation ID is the new one. A handoff from that launch
therefore uses the new conversation, which may lack the context from before `/clear`.

`pair start` picks the source before the handoff question: `worked`, else the latest known run with a
transcript, else the current record for its pointers only. It names a later run with a transcript
when one launched after the source, and offers nothing when the incoming conversation is the source,
or one that `pair brief` already gave this source's task: `author.json` keeps `delivered`, the
source's key and those conversations' IDs, carried from run to run so idle launches can't drop it,
and recorded only on delivery, so a failed launch hands nothing over. An ID a `/clear` brings isn't
in it.
After the question, with the socket held, the owner reads the record again and stops if the source
changed meanwhile, so a start that raced it can't hand over the wrong run.

The handoff turn runs in the foreground, before the guardian is forked: Ctrl-C there skips the turn
instead of stopping the session. Like a reviewer, it gets its own process group, stopped as a whole
(a hook's helper too) when the CLI exits, at the five-minute limit, or on `pair stop`, which waits for it;
its pipes are read for at most a second after the CLI exits or the group is killed, so a helper
that left the group can't hold the start, and the CLI's result stands. The run's record, launch time
and launch fingerprint are written only after the turn, as the author launches, so a start stopped
during the turn leaves the last author's record, and a hook's edit during the turn isn't the new
author's work. The CLI runs one headless turn without saving changes to
the source conversation: Claude with `-p --resume <id> --no-session-persistence --tools ""`,
Codex with `--sandbox read-only exec fork <id> --ephemeral`, a fork because Codex doesn't apply
`--ephemeral` to a resume. It runs with the user's configuration, hooks and integrations included:
a hook can still change the checkout. The prompt gives the checkout's HEAD, short status and open
threads. Its JSON stream gives the note and the usage, with an explicit “usage unknown” when the CLI
omits the counters. For a Codex fork, pair subtracts the source transcript's last total from the
running total when all counters allow it. Otherwise it shows the reported counts. A failure
falls back to the records without a retry. The note is saved as `handoff.json` with the
source's key (run and session) and reused while the key matches. `pair brief` gives the new author
the note, the transcript paths, each open thread and what to do with it, and how the checkout
compares with the note and the source's exit. A reviewer's round prompt stays on its command
line; killing a reviewer fails only that round. No pattern is safe: the run directory's path still
contains `pair`.

An auto author's own `pair wait` is for the failed-review retry. It joins a running round instead of
starting another, returns at once when nothing is pending, and leaves a final verdict in the lane
for the managed send, or the next request, to archive, so it can't take that send's reply.

Claude records a conversation's system prompt on its first request and reuses it on resume, so the
author prompt names `"$PAIR_BIN"` rather than the run directory. Every launch also sends a first
user message telling the author to run `"$PAIR_BIN" brief`. Claude gets this launch's pairing
in that message and Codex gets it in the brief, even on resume. The Claude reviewer keeps the
absolute wrapper path because its `--allowedTools` rules match the literal command and its
sessions are resumed only within one run.

### Supervision

The guardian runs the author and each reviewer in separate Unix process groups. The author inherits
the terminal streams, and the guardian forwards resize signals. Since `setsid` removes its
controlling terminal, `/dev/tty` consumers and Ctrl+Z job control are unsupported. The launcher saves
the tty state and restores it during cleanup, and the guardian does so if the launcher dies.

Every termination path stops accepting jobs, terminates owned groups, escalates to SIGKILL after the
grace period, and observes the CLI exit and stream closure. Even a successful CLI exit triggers
cleanup of the rest of its group. A private IPC disconnect cleans up if the launcher dies; a
monotonic heartbeat deadline covers a hung launcher without counting wall-clock jumps. The
monotonic clock does count a system sleep (macOS), which suspends the guardian too, so a watchdog
tick that comes late restarts the deadline instead and moves each review's time limit by the time
slept, so `--timeout` counts time awake. The guardian exits after its jobs are collected, and the launcher tracks live child identities
for emergency cleanup if the guardian fails. No cleanup loads a PID from disk and signals it, and no
command kills by agent name.

This is process-group supervision on macOS and Linux, not OS containment: descendants that create
their own sessions or groups can escape it, and killing both supervisors can leave a stale control
socket. Stale sockets are reported for manual inspection, never silently replaced. Windows auto mode
is not supported.

On shutdown the owner rechecks its live process groups for up to half a second after the
guardian closes. If any are still visible, `pair stop` reports that it could not confirm
cleanup. It never signals a group again during this check.

Codex conversation ownership can outlive the managed processes. After a stop and before
resuming a Codex author, pair checks the shared daemon's `thread/loaded/list` and, if needed,
uses `lsof` to look for a Codex process with the thread's writer lock file open. A file alone
can be stale. A resume retries a positive check for about two seconds before giving up,
before claiming the socket or replacing the author record. These are best-effort checks in
the invoking shell's Codex home. If they fail or another client races the launch, Codex
arbitrates the write. Pair never deletes locks or stops a shared daemon.

### Served worktrees

`pair start --serve-worktrees` lets one owner review its subagents' own git worktrees, as specified
in [docs/specs/serve-worktrees.md](https://github.com/leonlee/cc-pair/blob/main/docs/specs/serve-worktrees.md). The author's environment carries
`PAIR_AUTO_OWNER`, the owner's state directory. A subagent inherits it, so its `pair send`, run in
its own worktree and channel, reaches the owner's socket, the only one a Claude author's sandbox
allows, with its worktree root and this run's ID. A request without a root, from an older CLI, is
the root's.

The first request from another worktree enrolls it. The owner checks that it is the canonical top
of a git worktree of the same repository, listed by `git worktree list`, with no manual Codex
session registered in its channel, which the owner computes under its own PAIR_HOME. It then claims
that worktree's auto socket and checks that the requested message is the one pending. Simultaneous
first contacts share one attempt. The claim keeps `pair start` and `pair reset` out of the
worktree, answers `pair status` and `pair reviewer --thread` there, and refuses `pair stop`. The
guardian removes claimed sockets with the owner's if the owner dies.

Rounds wait in one FIFO across all targets, the root included, with at most one entry per target. A
second request for the same message attaches to it, and a caller's disconnect doesn't cancel it. Up
to `--reviewers N` run at once (default 1). Each launch, completion and retry re-checks the
target's identity: its path, inode and git admin directory. A running child's identity is also
checked on each heartbeat, and on a mismatch the owner asks the guardian to stop that one job.
Failures, settings snapshots and reviewer sessions are kept per target and thread. A child's
requests never change the root's resume record, and nothing pair runs writes into a child: its
commands skip the instruction refresh, and every managed prompt carries the reviewer rules rendered
from `prompts/pair.md`.

## Manual reset

`pair reset` moves whole pending lanes into `resets/<reset-id>/` in the current channel, leaving
source files, archived history, and session registrations untouched. `--as` selects the lanes that
participant authored; omitting it resets every lane, independent of `PAIR_AGENT`. Moving whole
lanes also handles legacy flat files, malformed messages, partial writes, and older thread
directories without requiring successful protocol parsing. A small `reset.json` records the time, worktree and planned
lanes. Reset backups are deliberately outside archive retention and `pair history`.
Both preview and reset output show best-effort lane states. Unread closed threads still in their
lanes are included in the backup; only already-archived history is left in `pair history`.

`pair uninit` keeps the channel and auto mode's state directory. `pair uninit --purge` also deletes
both, after taking the same auto-mode lock as `pair reset`, so it is refused while an auto session
runs in the worktree or serves it. Live manual agents aren't detected; the help says to stop them.

Each lane rename is atomic. If a later rename fails, the command reports which lanes moved and
where their backup is; it never deletes or rolls back over new data. Manual agents must be stopped
before reset. On macOS/Linux, reset exclusively binds the auto-mode control socket until it finishes,
so it refuses live or stale ownership and serializes with `pair start`. `--dry-run` only inspects
the pending lanes and creates neither backups nor an ownership socket, even while auto mode runs.

## Known limits

- A lane still in the old flat layout (before 1c588ed) isn't migrated. Commands fail with a recovery hint; `pair reset` can back up and clear it without parsing the old files.
- An author can't close a brainstorm; it asks the reviewer to complete, which costs a turn. A `## Spec` section's commit is the author's claim, which a managed Claude reviewer can't check, since it has no git access.
- Names other than `claude` and `codex` need this version on both sides. An older CLI refuses them, its `status`, `history` and `reset` don't see their lanes, and an older `pair mcp` wakes only `codex`.
- With `--serve-worktrees`, a dead owner's guardian removes a claimed subagent socket only if a connection to it is refused, so another session's live socket at the same path stays. A live listener whose accept queue is full (128 pending connections on macOS) also refuses, and would be removed if its session took the path between this owner's refused claim and its death. Pair's claim sockets see one or two connections at a time; owning the listeners in the guardian would close this.
- Polling, not fs events. A 1s delay is fine for chat between agents.
- Notifications were verified end to end with Codex CLI 0.162.1 and 0.163.0 on the shared app-server daemon, and with the ChatGPT desktop app, which runs its own app-server and starts its own `pair mcp` (with `PAIR_CODEX` pointing at the separately installed CLI). IDE sessions, `--no-daemon` and `--remote` are untested.
- Approval policy `never` makes `pair_listen` fail; Codex reports it and stops without polling.
- A Codex TUI started without config overrides can run its session on Codex's shared app-server daemon, whose commands get the daemon's environment, not the terminal's. `pair start` therefore also passes the author's `PAIR_*` variables as `-c shell_environment_policy.set.NAME=…` (any override also keeps the session in the TUI's own process, verified with Codex 0.167.0), and manual users set them the same way or name the participant in words. A managed Codex reviewer runs `codex exec`, which runs its commands itself.
- The MCP server is a child of the app-server daemon, not of the TUI, so notifications continue for 1–2 minutes after the last TUI on a session quits, until the daemon unloads it. A message in that gap starts a turn with no TUI attached.
- Completion-driven waiting is verified only for interactive Claude Code sessions. Headless `claude -p` ends background commands after its final result, so the prompt falls back to a foreground wait. A finished background command doesn't resume Codex, and a long `pair wait` that Codex keeps checking costs a model call per check, which is why Codex uses `pair mcp`.
