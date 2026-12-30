#!/usr/bin/env node
import { execFile, execFileSync, spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, type Dirent, existsSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { constants as osConstants, homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { authorSession, withRecordedSession, autoCall, autoSocketPath, autoState, checkOwnTerminal, checkoutSince, checkSettings, checkStart, DEFAULT_REVIEW_SECONDS, describeOpenThread, describeSession, duration, MAX_REVIEW_LAUNCHES, EFFORTS, errorMessage, executable, autoStatus, handoffSource, hasCode, knownModels, MAX_REVIEW_SECONDS, runGuardian, savedHandoff, setReviewer, shellWord, startAuto, stopAuto, withAutoStopped, type OpenThread } from "./auto.js";
import { codexControlSocket, loadedThreads } from "./daemon.js";
import { guideStart, guidedArgv, linePrompter, type StartFacts } from "./guide.js";
import { gitVisible, inRoot, isUncovered, NO_COMMIT, NotCovered, PACK_BYTES, parseSnapshot, type Snapshot, type Snapshots, statInRoot, TooLong, withSnapshots } from "./snapshot.js";

// The two CLIs pair runs, and the two default participants, named after them.
const BACKENDS = ["claude", "codex"] as const;
type Backend = (typeof BACKENDS)[number];
/** A participant: any name; claude and codex are the defaults. No dashes, so `<a>-to-<b>` lanes parse. */
type Agent = string;
const NAME = /^[a-z][a-z0-9_]{0,31}$/;
const LANE = /^([a-z][a-z0-9_]{0,31})-to-([a-z][a-z0-9_]{0,31})$/;
const MESSAGE_TYPES = ["request", "review", "response"] as const;
type MessageType = (typeof MESSAGE_TYPES)[number];
const VERDICTS = ["approve", "changes", "continue", "complete"] as const;
type Verdict = (typeof VERDICTS)[number];
const THREAD_STATUSES = ["open", "approved", "escalated", "brainstorming", "completed"] as const;
type ThreadStatus = (typeof THREAD_STATUSES)[number];
type ThreadKind = "review" | "brainstorm";
// A brainstorm has its own statuses, so a pair that predates it rejects the request as corrupt
// instead of reviewing it as code.
const KINDS = {
  review: { active: "open", verdicts: ["approve", "changes"] },
  brainstorm: { active: "brainstorming", verdicts: ["continue", "complete"] },
} as const satisfies Record<ThreadKind, { active: ThreadStatus; verdicts: readonly Verdict[] }>;
// The statuses a review message with each verdict may carry.
const VERDICT_STATUSES: Record<Verdict, readonly ThreadStatus[]> = {
  approve: ["approved"],
  changes: ["open", "escalated"],
  continue: ["brainstorming"],
  complete: ["completed"],
};

const DEFAULT_MAX_ROUNDS = 3;
const DEFAULT_KEEP = 100; // finished threads kept by auto-pruning
const DEFAULT_WAIT_SECONDS = 540; // stays under Claude Code's 10-minute Bash cap
const POLL_MS = 1000;
const MESSAGE_FILE = /^(\d{3})-(request|review|response)\.md$/;
const PACK_FILE = /^(?:\d{3}\.pack|\.\d{3}\.pack\.[0-9a-f]{12}\.tmp)$/; // the files message NNN was sent with, or what a killed send wrote of them
// archive/<thread id>-<author>-to-<reviewer>-<outcome>; the id starts with a timestamp
const ARCHIVED_THREAD = /^(.+)-([a-z][a-z0-9_]{0,31})-to-([a-z][a-z0-9_]{0,31})-(approved|escalated|completed)$/;
const PAIR_SECTION = /<!-- pair:start -->[\s\S]*?<!-- pair:end -->\n?/;
const PAIR_SECTIONS = /<!-- pair:start -->[\s\S]*?<!-- pair:end -->(?:\r?\n)?/g; // for removal, CRLF too
// SKILL.md as released versions wrote it (0.1.0 and 0.1.1), so `uninit` can tell it from an edited one.
const RELEASED_SKILL_SHA256 = ["e9afb64c53d5e90f935bcb66406601a31a91b37758467cf867713e245f8af288"];
const CLI_PATH = fileURLToPath(import.meta.url);
const PACKAGE_ROOT = join(dirname(CLI_PATH), "..");
const PACKAGE: { name: string; version: string } = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8"));
// Which pair wrote an instruction file, so an older pair never rolls back what a newer one wrote.
const STAMP = /<!-- pair (\S+) -->\n/;
// Commands that refresh stale instructions. Not status (a read-only diagnosis) or mcp (unsandboxed, so it only reads).
const REFRESHING_COMMANDS = ["send", "wait", "history", "clean", "register", "unregister", "test"];
// A managed reviewer handles one round. Cleanup, setup and lifecycle commands stay the user's.
const REVIEWER_COMMANDS = ["wait", "send", "status", "history", "diff"];
const UPDATE_CHECK_MS = 24 * 60 * 60 * 1000;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i; // any UUID version; Codex uses v7
const SESSION_FILE = "codex.session"; // the Codex session that pair_listen may notify, per channel
const WORKTREE_FILE = "worktree"; // the worktree a channel serves, so pair prune can tell when it's gone
const WAITING_DIR = "waiting"; // a mark per manual pair wait in progress, so send and status can tell who listens
const WAITER_HEARTBEAT_MS = 30_000;
const WAITER_STALE_MS = 90_000; // a mark not rewritten for this long is a wait that was killed, or a machine asleep
const LISTEN_LOG = "codex.listen.log";
const LISTEN_LOG_MAX_BYTES = 256 * 1024; // then it becomes codex.listen.log.1, replacing the previous one
const CLAIM_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const STALL_MS = 10 * 60 * 1000;
// How often a listener refreshes its record, and each pair mcp may ask Codex's daemon about lost
// listeners (PAIR_RECOVER_MS is for tests).
const RECOVER_MS = Number(process.env.PAIR_RECOVER_MS) || 30_000;
const LISTENER_STALE_MS = 3 * RECOVER_MS; // older: its listener is gone
// Older: lost too long ago to be a server Codex just replaced. A session closed and reopened later
// must call pair_listen itself, so opening an old session never starts a turn the user didn't ask for.
const RECOVERY_GRACE_MS = 10 * 60 * 1000;
const QUEUE_TIMEOUT_MS = 30_000;
const CLAIM_LEASE_MS = 2 * QUEUE_TIMEOUT_MS; // longer than any live `codex queue` call can hold a claim
// Fixed text on purpose: nothing from the channel may reach Codex as user input.
/** The note queued into a Codex session: fixed text plus the validated participant name it registered as. */
function nudge(name: Agent): string {
  return `pair: a message is waiting for you. Run \`pair wait --as ${name} --timeout 5\`, act on what it prints as the pair instructions in AGENTS.md describe, send your reply if one is due, then end your turn. Don't start another pair wait.`;
}

interface Message {
  file: string;
  from: Agent;
  type: MessageType;
  round: number;
  verdict?: Verdict;
  status: ThreadStatus;
  budget?: number; // a brainstorm request only: the partner's turns, fixed when it opens
  evidence?: AttachedEvidence; // a request or response sent with --evidence
  snapshot?: Snapshot; // the files a review's request or response was sent with; their pack is beside the message
  body: string;
}

type ThreadState =
  | { kind: "idle" }
  | { kind: "awaiting-review"; last: Message }
  | { kind: "awaiting-response"; last: Message }
  | { kind: "closed"; last: Message };
type ActiveState = Exclude<ThreadState, { kind: "idle" }>;

interface Thread {
  lane: string; // <author>-to-<reviewer>/, holding one subdirectory per review thread
  author: Agent;
  reviewer: Agent;
}

class PairError extends Error {}

function isMissing(error: unknown): boolean {
  return hasCode(error, "ENOENT");
}

function sandboxConfig(channel: string): string {
  const pairHome = JSON.stringify(dirname(channel));
  return [
    "Both agents need read and write access to the channel. Auto mode (pair start) grants each session its",
    "own channel; manual mode needs a grant in each agent's sandbox configuration:",
    "",
    "  ~/.codex/config.toml",
    "    [sandbox_workspace_write]",
    `    writable_roots = [${pairHome}]`,
    "",
    "  ~/.claude/settings.json",
    `    "sandbox": { "filesystem": { "allowWrite": [${pairHome}] } }`,
    "",
    `That covers every repository's channel. To keep an agent in one repository from writing another's, grant`,
    `only this channel instead: ${JSON.stringify(channel)}`,
  ].join("\n");
}

/** Only call this for channel operations; input files and installed assets have other remedies. */
function channelError(channel: string, error: unknown): unknown {
  if (error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM")) {
    const path = "path" in error ? String(error.path) : channel;
    // A Codex session's own sandbox, such as the desktop app's, may not apply writable_roots at all.
    const codex = process.env.CODEX_THREAD_ID
      ? `\nIn Codex, if writable_roots is already set, this session's sandbox (the desktop app's, for one) may not apply it: run this pair command outside the sandbox, or give the session write access to ${dirname(channel)}.`
      : "";
    return new PairError(
      `cannot access channel path ${path} (${error.code}). Check filesystem permissions and sandbox restrictions.\n${sandboxConfig(channel)}${codex}`,
    );
  }
  return error;
}

/** `checked`: the channel itself must be a real directory, so a link there can't send every lane and the archive elsewhere. */
function channelAccess<T>(channel: string, operation: () => T, checked = true): T {
  try {
    if (checked) realDirectory(channel);
    return operation();
  } catch (error) {
    throw channelError(channel, error);
  }
}

/** --max-reviews: a whole number of reviewer launches, 0 for no limit. */
function launchLimit(value: string): number {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || parsed > MAX_REVIEW_LAUNCHES) {
    throw new PairError(`--max-reviews must be a whole number from 0 (no limit) to ${MAX_REVIEW_LAUNCHES} (got "${value}")`);
  }
  return parsed;
}

/**
 * Agent-written text for a terminal: control characters other than newline and tab are shown escaped, so a message
 * can't move the cursor, retitle the window or write the clipboard. Piped output, which agents read, is unchanged.
 * Each stream is judged on its own: stdout may be piped while stderr is a terminal.
 */
function forTerminal(text: string, stream: NodeJS.WriteStream = process.stdout): string {
  return stream.isTTY ? text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`) : text;
}

function positiveNumber(value: string, what: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new PairError(`${what} must be a positive number (got "${value}")`);
  }
  return parsed;
}

function maxRounds(): number {
  return positiveNumber(process.env.PAIR_MAX_ROUNDS ?? String(DEFAULT_MAX_ROUNDS), "PAIR_MAX_ROUNDS");
}

function kindOf(status: ThreadStatus): ThreadKind {
  return status === "brainstorming" || status === "completed" ? "brainstorm" : "review";
}

function partnerOf(backend: Backend): Backend {
  return backend === "claude" ? "codex" : "claude";
}

/** Only the two default participants have a default partner: each other. */
function defaultPartner(agent: Agent): Agent | undefined {
  return agent === "claude" ? "codex" : agent === "codex" ? "claude" : undefined;
}

function isBackend(name: string): name is Backend {
  return (BACKENDS as readonly string[]).includes(name);
}

function threadFor(channel: string, author: Agent, reviewer: Agent): Thread {
  return { lane: join(channel, `${author}-to-${reviewer}`), author, reviewer };
}

/**
 * Every lane in the channel, `<author>-to-<reviewer>`, whoever the participants are. Reset asks for
 * `anyType` too, so it can back up a lane path that became a regular file.
 */
function lanesOf(channel: string, anyType = false): Thread[] {
  return readdirOrEmpty(channel)
    .filter((entry) => anyType || entry.isDirectory() || entry.isSymbolicLink())
    .flatMap((entry) => {
      const match = LANE.exec(entry.name);
      return match && match[1] !== match[2] ? [threadFor(channel, match[1], match[2])] : [];
    })
    .sort((a, b) => a.lane.localeCompare(b.lane));
}

function readdirOrEmpty(path: string): Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch (error) {
    // No lane dir yet means no thread has been started in it.
    if (isMissing(error)) {
      return [];
    }
    throw error;
  }
}

/** Each thread gets a fresh directory, so a stale archive can never move a newer thread. */
function currentThreadDir(thread: Thread): string | undefined {
  // A symlinked lane, or channel, would let pair read, write and archive outside the channel.
  realDirectory(dirname(thread.lane));
  const entries = readdirOrEmpty(realDirectory(thread.lane));
  const legacy = entries.find((entry) => entry.isFile() && MESSAGE_FILE.test(entry.name));
  if (legacy) {
    throw new PairError(
      `${thread.lane} still uses the old flat layout (${legacy.name}). Move its NNN-*.md files into a new subdirectory of it, or stop the agents and run pair reset --as ${thread.author} to back it up and clear the lane.`,
    );
  }
  const latest = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort()
    .at(-1);
  return latest === undefined ? undefined : join(thread.lane, latest);
}

function newThreadId(): string {
  return `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
}

function gitPath(flag: string, cwd?: string): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "--path-format=absolute", flag], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // Not inside a git repo; callers fall back to the current directory.
    return undefined;
  }
}

function worktreeRoot(): string {
  // A managed reviewer's owner names its worktree: a Codex reviewer starts outside it, so the worktree's .codex config isn't loaded.
  const managed = process.env.PAIR_AUTO_ROLE === "reviewer" ? process.env.PAIR_AUTO_ROOT : undefined;
  if (managed && isAbsolute(managed)) return realpathSync(managed);
  return realpathSync(gitPath("--show-toplevel") ?? process.cwd());
}

/** A relative PAIR_HOME resolves against the worktree root, not cwd, so every subdirectory finds one channel. */
function pairHome(root: string): string {
  const configured = process.env.PAIR_HOME;
  return configured ? resolve(root, configured) : join(homedir(), ".pair"); // empty means unset
}

/** pair start --worktree NAME: where it runs, and the git worktree add arguments when it doesn't exist yet. */
interface WorktreePlan {
  name: string;
  path: string;
  add?: string[];
  /** A reused worktree's HEAD as the summary showed it: refs/heads/BRANCH, or the commit when detached. */
  head?: string;
}

function git(args: string[], cwd: string): SpawnSyncReturns<string> {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.error) {
    throw new PairError(`couldn't run git: ${result.error.message}`);
  }
  return result;
}

// The full ref, since --short abbreviates a branch to heads/NAME when a tag is also NAME. A detached HEAD
// has no branch to name, so its commit is its identity.
function headOf(path: string): string {
  return git(["symbolic-ref", "--quiet", "HEAD"], path).stdout.trim() || git(["rev-parse", "--verify", "--quiet", "HEAD"], path).stdout.trim();
}

function describeHead(head: string): string {
  return head.startsWith("refs/heads/") ? `branch ${head.slice("refs/heads/".length)}` : `a detached HEAD at ${head.slice(0, 12)}`;
}

/**
 * An existing path must be a worktree of this repository; it runs on whatever it has checked out
 * (people rename a ticket's branch), which the summary shows. Pair never switches it. Returns its HEAD.
 */
function checkReused(root: string, path: string): string {
  const top = gitPath("--show-toplevel", path);
  if (!top || realpathSync(top) !== realpathSync(path) || gitPath("--git-common-dir", path) !== gitPath("--git-common-dir", root)) {
    throw new PairError(`${path} already exists and isn't a worktree of this repository`);
  }
  return headOf(path);
}

/** ../<repo>-NAME, created on branch NAME on first use and reused after. Checks only; changes nothing. */
function planWorktree(root: string, name: string): WorktreePlan {
  if (!gitPath("--show-toplevel")) {
    throw new PairError("--worktree needs a git repository");
  }
  // The regex keeps the name usable as a path and out of git's option and @{-N} syntax; git checks the rest.
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name) || git(["check-ref-format", "--branch", name], root).status !== 0) {
    throw new PairError(`--worktree ${JSON.stringify(name)} is not a usable branch name`);
  }
  const path = join(dirname(root), `${basename(root)}-${name.replaceAll("/", "-")}`);
  if (existsSync(path)) {
    return { name, path, head: checkReused(root, path) };
  }
  const ok = (ref: string) => git(["rev-parse", "--verify", "--quiet", ref], root).status === 0;
  if (ok(`refs/heads/${name}`)) {
    return { name, path, add: [path, name] };
  }
  // Name the remote ref outright: given a bare NAME, git prefers a tag of that name over tracking a remote branch.
  const remotes = git(["remote"], root).stdout.split("\n").filter((remote) => remote && ok(`refs/remotes/${remote}/${name}`));
  const preferred = git(["config", "checkout.defaultRemote"], root).stdout.trim();
  const remote = remotes.length === 1 ? remotes[0] : remotes.find((candidate) => candidate === preferred);
  if (remotes.length > 1 && !remote) {
    throw new PairError(`branch ${name} exists on several remotes (${remotes.join(", ")}); set checkout.defaultRemote, or create the local branch yourself`);
  }
  return { name, path, add: remote ? ["--track", "-b", name, path, `refs/remotes/${remote}/${name}`] : ["-b", name, path] };
}

/** Creates the planned worktree if needed, or checks the reused one again; returns its real path. */
function openWorktree(root: string, plan: WorktreePlan): string {
  const { name, path } = plan;
  if (plan.add) {
    const add = spawnSync("git", ["worktree", "add", ...plan.add], { cwd: root, stdio: ["ignore", "inherit", "inherit"] });
    if (add.error || add.status !== 0) {
      throw new PairError(`git worktree add ${path} failed`);
    }
    // A tag named NAME can win over a branch.
    const head = headOf(path);
    if (head !== `refs/heads/${name}`) {
      throw new PairError(`${path} was created with ${describeHead(head)} checked out, not ${name}; switch it there yourself, or pick another --worktree name`);
    }
  } else {
    // Again: it may have been switched or replaced while pair start waited for Enter.
    const head = checkReused(root, path);
    if (head !== plan.head) {
      throw new PairError(`${path} changed while pair start waited: it has ${describeHead(head)} checked out now, not ${describeHead(plan.head ?? "")}; run pair start again`);
    }
  }
  const worktree = realpathSync(path);
  console.error(`pair: this session runs in worktree ${worktree}; run pair status and pair stop there`);
  return worktree;
}

/** Whether the agents in root lack pair's instructions; a new branch has only what was committed. */
function needsInit(root: string): boolean {
  return instructionState(root, join(root, ".claude", "skills", "pair", "SKILL.md"), claudeSkill()) === "missing"
    || instructionState(root, join(root, "AGENTS.md"), codexSection(), true) === "missing";
}

/** The trimmed answer, or undefined on Ctrl-C or end of input. Releases stdin before the author takes the terminal. */
async function ask(question: string): Promise<string | undefined> {
  const prompt = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  try {
    return await new Promise<string | undefined>((resolve) => {
      const cancel = () => {
        process.stdout.write("\n");
        resolve(undefined);
      };
      prompt.once("SIGINT", cancel);
      prompt.once("close", cancel);
      prompt.question(question, (answer) => resolve(answer.trim()));
    });
  } finally {
    prompt.removeAllListeners();
    prompt.close();
    process.stdin.pause();
  }
}

/** Enter or y accepts; anything else, Ctrl-C or end of input cancels. */
async function confirm(question: string, emptyMeans = true): Promise<boolean> {
  const answer = await ask(question);
  return answer === undefined ? false : answer === "" ? emptyMeans : /^(y|yes)$/i.test(answer);
}

/** Every thread in the channel awaiting a review or a response, whichever lane it's in. */
function openThreads(channel: string): OpenThread[] {
  return lanesOf(channel).flatMap((thread) => {
    const state = stateOf(listMessages(thread));
    if (state.kind !== "awaiting-review" && state.kind !== "awaiting-response") { return []; }
    return [{ author: thread.author, reviewer: thread.reviewer, thread: basename(dirname(state.last.file)), awaiting: state.kind === "awaiting-review" ? "review" as const : "response" as const }];
  });
}

function channelDir(root: string): string {
  // One channel per worktree: a reviewer reads the author's files, so both must share a checkout.
  // realpath so /tmp/x and /private/tmp/x (or any symlinked checkout) share one channel.
  return join(pairHome(root), channelName(root));
}

function channelName(root: string): string {
  return `${basename(root)}-${createHash("sha1").update(root).digest("hex").slice(0, 8)}`;
}

/** Best effort: without the record, pair prune only can't tell when this worktree is gone. An existing one stays. */
function recordWorktree(channel: string, root: string): void {
  try { writeChannelFile(join(channel, WORKTREE_FILE), `${root}\n`, constants.O_EXCL); } catch { /* exists, or not writable */ }
}

function parseFrontmatter(text: string): { fields: Record<string, string>; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!match) {
    return { fields: {}, body: text };
  }
  const fields: Record<string, string> = {};
  for (const line of match[1].split("\n")) {
    const colon = line.indexOf(":");
    if (colon > 0) {
      fields[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
    }
  }
  return { fields, body: text.slice(match[0].length) };
}

/** Parses a stored message and rejects anything the CLI would not have written. */
function readMessage(path: string, thread: Thread): Message {
  const { fields, body } = parseFrontmatter(readChannelFile(path));
  const corrupt = `corrupt message ${path}:`;
  const type = oneOf(fields.type, MESSAGE_TYPES, `${corrupt} type`);
  if (!basename(path).endsWith(`-${type}.md`)) {
    throw new PairError(`${corrupt} type "${type}" does not match the file name`);
  }
  const from = oneOf(fields.from, [type === "review" ? thread.reviewer : thread.author], `${corrupt} from`);
  const round = Number(fields.round);
  if (!Number.isInteger(round) || round < 1) {
    throw new PairError(`${corrupt} round must be a positive integer (got "${fields.round}")`);
  }
  const status = oneOf(fields.status, THREAD_STATUSES, `${corrupt} status`);
  const kind = KINDS[kindOf(status)];
  const verdict = type === "review" ? oneOf(fields.verdict, kind.verdicts, `${corrupt} verdict`) : undefined;
  const consistent = verdict ? VERDICT_STATUSES[verdict].includes(status) : status === kind.active;
  if (!consistent) {
    throw new PairError(`${corrupt} status "${status}" does not fit verdict "${verdict ?? "none"}"`);
  }
  const budget = fields.budget === undefined ? undefined : Number(fields.budget);
  const wantsBudget = type === "request" && kindOf(status) === "brainstorm";
  if (wantsBudget !== (budget !== undefined) || (budget !== undefined && !(Number.isInteger(budget) && budget >= 1))) {
    throw new PairError(`${corrupt} a brainstorm request needs a positive whole budget, and no other message has one (got "${fields.budget ?? "none"}")`);
  }
  // Never fatal: a message with evidence pair can't read is still delivered, its evidence shown as unavailable.
  const evidence = fields.evidence === undefined || type === "review" ? undefined : parseEvidence(fields.evidence);
  const snapshot = type === "review" ? undefined : parseSnapshot(fields.snapshot);
  return { file: path, from, type, round, verdict, status, budget, evidence, snapshot, body };
}

function readThread(dir: string, thread: Thread): Message[] {
  const messages = readdirSync(dir)
    .filter((name) => MESSAGE_FILE.test(name))
    .sort()
    .map((name) => readMessage(join(dir, name), thread));
  const mixed = messages.find((message) => kindOf(message.status) !== kindOf(messages[0].status));
  if (mixed) {
    throw new PairError(`corrupt message ${mixed.file}: a review and a brainstorm can't share a thread`);
  }
  return messages;
}

function listMessages(thread: Thread): Message[] {
  const dir = currentThreadDir(thread);
  if (!dir) {
    return [];
  }
  try {
    return readThread(dir, thread);
  } catch (error) {
    // The author's wait archived this thread mid-read, so it is closed and gone.
    if (isMissing(error)) {
      return [];
    }
    throw error;
  }
}

function stateOf(messages: Message[]): ThreadState {
  const last = messages.at(-1);
  if (!last) {
    return { kind: "idle" };
  }
  if (last.type !== "review") {
    return { kind: "awaiting-review", last };
  }
  return last.status === KINDS[kindOf(last.status)].active ? { kind: "awaiting-response", last } : { kind: "closed", last };
}

/** Digits only: Number("") is 0, so an empty value must never reach the conversion. */
function parseKeep(value: string, what: string): number {
  if (!/^\d+$/.test(value)) {
    throw new PairError(`${what} must be a whole number of finished threads to keep (got "${value}")`);
  }
  return Number(value);
}

/** How many finished threads auto-pruning keeps. Undefined means keep them all. */
function autoKeep(): number | undefined {
  const value = process.env.PAIR_KEEP;
  if (value === undefined) {
    return DEFAULT_KEEP;
  }
  return value === "all" ? undefined : parseKeep(value, "PAIR_KEEP");
}

/** Deletes all but the `keep` newest finished threads. Returns how many were removed. */
function prune(channel: string, keep: number): number {
  const doomed = listArchived(channel).slice(keep);
  for (const entry of doomed) {
    rmSync(entry.dir, { recursive: true, force: true });
  }
  return doomed.length;
}

/** Empties a file pair wrote; a link, or another kind of file planted under its name, is left alone. */
function emptyFile(path: string): void {
  const stats = lstatSync(path);
  if (!stats.isFile() || stats.size === 0) {
    return;
  }
  const fd = openChannelFile(path, constants.O_WRONLY | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd); // may not be what was there a moment ago
    if (opened.isFile() && opened.nlink === 1) {
      ftruncateSync(fd);
    }
  } finally {
    closeSync(fd);
  }
}

/** Whether a file name is a request's or a response's, the messages sent with files. */
function isSubmission(name: string): boolean {
  return MESSAGE_FILE.test(name) && !name.endsWith("-review.md");
}

/**
 * Empties the stored files of every archived thread except the latest approval's last submission, which pair status
 * and pair diff compare the checkout with. Open threads keep theirs. Emptied, not deleted: a directory's time
 * changes with its entries, and says when its thread finished, so a concurrent cleanup would take an old thread for
 * the latest approval.
 */
function dropSnapshots(channel: string): void {
  let kept = false;
  for (const entry of listArchived(channel)) {
    try {
      const names = readdirSync(entry.dir);
      let keep: string | undefined;
      if (!kept && entry.outcome === "approved") {
        const last = names.filter(isSubmission).sort().at(-1); // none in what a killed cleanup left of a thread
        kept = last !== undefined;
        keep = last && `${last.slice(0, 3)}.pack`;
      }
      for (const name of names.filter((each) => PACK_FILE.test(each) && each !== keep)) {
        emptyFile(join(entry.dir, name));
      }
    } catch (error) {
      if (!isMissing(error)) { // removed by a concurrent clean
        throw error;
      }
    }
  }
}

/** Empties the files a killed send stored for a request it never wrote. The caller holds the lane, so no send is storing any now. */
function dropUnsent(lane: string): void {
  try {
    for (const entry of readdirSync(lane, { withFileTypes: true }).filter((each) => each.isDirectory())) {
      const dir = join(lane, entry.name);
      const names = readdirSync(dir);
      if (!names.some((name) => MESSAGE_FILE.test(name))) {
        names.filter((name) => PACK_FILE.test(name)).forEach((name) => emptyFile(join(dir, name)));
      }
    }
  } catch {
    // Housekeeping: it never blocks a request, and the next one tries again.
  }
}

function archive(channel: string, last: Message): void {
  const dir = dirname(last.file);
  // Never through a symlink: renaming a thread through one would carry its files out of the channel.
  realDirectory(channel);
  const archiveDir = realDirectory(join(channel, "archive"));
  try { mkdirSync(archiveDir); } catch (error) { if (!hasCode(error, "EEXIST")) throw error; }
  realDirectory(archiveDir); // in case one appeared since
  try {
    renameSync(dir, join(archiveDir, `${basename(dir)}-${basename(dirname(dir))}-${last.status}`));
  } catch (error) {
    // Another wait for the same agent already archived this exact thread.
    if (!isMissing(error)) {
      throw error;
    }
  }
  const keep = autoKeep();
  try {
    try {
      if (keep !== undefined) {
        prune(channel, keep);
      }
    } finally {
      dropSnapshots(channel); // even if a thread couldn't be deleted
    }
  } catch (error) {
    // Cleanup is housekeeping. It must never block delivering a result or starting a thread.
    const failure = channelError(channel, error);
    const reason = errorMessage(failure);
    console.error(forTerminal(`pair: warning: automatic cleanup failed: ${reason}${keep === undefined ? "" : `\nFix it, then run \`pair clean --keep ${keep}\`.`}`, process.stderr));
  }
}

function writeMessage(dir: string, seq: number, message: Omit<Message, "file" | "body" | "snapshot">, body: string, captured?: Captured, note: (reason: string) => void = () => {}): string {
  realDirectory(dirname(dirname(dir))); // the channel
  realDirectory(dirname(dir)); // the lane
  const name = `${String(seq).padStart(3, "0")}-${message.type}.md`;
  const compose = (snapshot?: Snapshot): string => [
    "---",
    `from: ${message.from}`,
    `type: ${message.type}`,
    `round: ${message.round}`,
    ...(message.verdict ? [`verdict: ${message.verdict}`] : []),
    `status: ${message.status}`,
    ...(message.budget ? [`budget: ${message.budget}`] : []),
    ...(message.evidence?.kind === "records" ? [`evidence: ${JSON.stringify({ fingerprint: message.evidence.fingerprint, records: message.evidence.records })}`] : []),
    ...(snapshot ? [`snapshot: ${JSON.stringify(snapshot)}`] : []),
    "---",
    body.trimEnd(),
    "",
  ].join("\n");
  // Every reader refuses a larger file, so it is never written: the lane would be stuck on it.
  let text = compose();
  if (Buffer.byteLength(text) > MAX_CHANNEL_FILE_BYTES) throw new PairError(`message too large: at most ${MAX_CHANNEL_FILE_BYTES} bytes with its header`);
  mkdirSync(dir, { recursive: true });
  const place = (as: string, content: string | Buffer): string => {
    const finalPath = join(dir, as);
    // A new, unguessable name: one planted in the channel can't redirect the write.
    const tmpPath = join(dir, `.${as}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      writeChannelFile(tmpPath, content, constants.O_EXCL);
      renameSync(tmpPath, finalPath); // atomic: readers never see a half-written message
    } catch (error) {
      try { rmSync(tmpPath, { force: true }); } catch { /* the first error says more */ }
      throw error;
    }
    return finalPath;
  };
  if (captured) {
    // A copy is optional: whatever keeps it from being stored, the message goes out without it.
    try {
      const withSnapshot = compose(captured.snapshot);
      if (Buffer.byteLength(withSnapshot) > MAX_CHANNEL_FILE_BYTES) {
        throw new PairError("the message is too large to name one in its header");
      }
      place(packName(seq), captured.pack); // first, so a message that names a snapshot has it
      text = withSnapshot;
    } catch (error) {
      note(errorMessage(error));
    }
  }
  return place(name, text);
}

function packName(seq: number): string {
  return `${String(seq).padStart(3, "0")}.pack`;
}

function send(channel: string, me: Agent, partner: Agent, type: MessageType, body: string, verdict?: Verdict, brainstorm = false, evidence?: AttachedEvidence, capture?: Capture): string {
  if (type === "review") {
    const answered = threadFor(channel, partner, me);
    const publish = (): string => sendReview(channel, me, partner, body, verdict);
    return existsSync(answered.lane) ? holdingLane(answered, publish) : publish(); // no lane: it says nothing waits
  }
  const thread = threadFor(channel, me, partner);
  // Taking a snapshot can last seconds, and another send may get in meanwhile: the thread is read again after it.
  const before = readyToSend(thread, me, type);
  const reviewed = type === "request" ? !brainstorm : before[0] !== undefined && kindOf(before[0].status) === "review";
  const captured = reviewed ? capture?.take() : undefined;
  mkdirSync(realDirectory(thread.lane), { recursive: true });
  return holdingLane(thread, () => {
    const messages = readyToSend(thread, me, type);
    const state = stateOf(messages);
    if (type === "request") {
      if (state.kind === "closed") {
        archive(channel, state.last);
      }
      dropUnsent(thread.lane);
      // Fixed now, so the budget can't differ between the agents' shells or change after a restart. Rounds are whole.
      const opening = brainstorm ? { status: "brainstorming" as const, budget: Math.ceil(maxRounds()) } : { status: "open" as const };
      return writeMessage(join(thread.lane, newThreadId()), 1, { from: me, type, round: 1, ...opening, evidence }, body, captured, capture?.note);
    }
    const last = messages[messages.length - 1]; // the review to answer
    if (last.file !== before[before.length - 1].file) {
      throw new PairError(`another response was sent and reviewed while this one was prepared; read that review first: pair history ${basename(dirname(last.file))}`);
    }
    const status = KINDS[kindOf(last.status)].active;
    return writeMessage(dirname(last.file), messages.length + 1, { from: me, type, round: last.round + 1, status, evidence }, body, captured, capture?.note);
  });
}

const LANE_WAIT_MS = 5000; // a send holds its lane for milliseconds

function lockOf(thread: Thread): string {
  return join(realDirectory(thread.lane), ".sending");
}

/**
 * Runs `publish`, from its look at whose turn it is to the message in place, while no other send writes to the lane.
 * A lock is never taken over: a stopped or slow send looks like a killed one, and would go on to overwrite a message.
 */
function holdingLane<T>(thread: Thread, publish: () => T): T {
  const lock = lockOf(thread);
  for (const deadline = Date.now() + LANE_WAIT_MS; ;) {
    try {
      writeChannelFile(lock, "", constants.O_EXCL);
      break;
    } catch (error) {
      if (!hasCode(error, "EEXIST")) {
        throw error;
      }
    }
    if (Date.now() > deadline) {
      const since = lstatSync(lock, { throwIfNoEntry: false })?.mtime.toISOString() ?? "just now";
      throw new PairError(`nothing was sent: another pair send has held this lane since ${since}. Try again. If no pair send is running here, a killed one left ${lock}: delete it first`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); // send is synchronous
  }
  try {
    return publish();
  } finally {
    rmSync(lock, { force: true });
  }
}

/** The thread's messages, if a request or response can be sent there now. */
function readyToSend(thread: Thread, me: Agent, type: "request" | "response"): Message[] {
  const messages = listMessages(thread);
  const state = stateOf(messages);
  if (type === "response" && state.kind !== "awaiting-response") {
    throw new PairError(`cannot send response: no open review from ${thread.reviewer} (thread is ${state.kind})`);
  }
  if (type === "request" && (state.kind === "awaiting-review" || state.kind === "awaiting-response")) {
    throw new PairError(`a review thread to ${thread.reviewer} is already open (${state.kind}); finish it first, or stop the agents and manually run pair reset --as ${me} to back up and clear this lane`);
  }
  return messages;
}

function sendReview(channel: string, me: Agent, partner: Agent, body: string, verdict?: Verdict): string {
  if (!verdict) {
    throw new PairError("review needs --verdict approve|changes, or continue|complete in a brainstorm");
  }
  const thread = threadFor(channel, partner, me);
  const messages = listMessages(thread);
  const state = stateOf(messages);
  if (state.kind !== "awaiting-review") {
    throw new PairError(`cannot send review: nothing from ${thread.author} is waiting for review (thread is ${state.kind})`);
  }
  if (process.env.PAIR_AUTO_ROLE === "reviewer" && state.last.file !== process.env.PAIR_AUTO_MESSAGE) {
    throw new PairError("managed reviewer cannot reply to a different message");
  }
  const round = state.last.round;
  const kind = kindOf(state.last.status);
  const allowed: readonly Verdict[] = KINDS[kind].verdicts;
  if (!allowed.includes(verdict)) {
    throw new PairError(`this thread is a ${kind}; reply with --verdict ${allowed.join("|")}`);
  }
  if (verdict === "continue" && round >= budgetOf(messages)) {
    throw new PairError(`this is the brainstorm's last round (budget ${budgetOf(messages)}); send --verdict complete with the options, your recommendation and open decisions`);
  }
  const status: ThreadStatus = kind === "brainstorm"
    ? (verdict === "complete" ? "completed" : "brainstorming")
    : verdict === "approve" ? "approved" : round >= maxRounds() ? "escalated" : "open";
  const review = { from: me, type: "review" as const, round, verdict, status };
  const path = writeMessage(dirname(state.last.file), messages.length + 1, review, body);
  return status === "escalated" ? `${path}\n${escalationNotice()}` : path;
}

/** A brainstorm's budget, from its request. */
function budgetOf(messages: Message[]): number {
  return messages[0]?.budget ?? 1;
}

function escalationNotice(): string {
  return `ESCALATED: round cap (${maxRounds()}) reached with open findings. STOP and ask the user how to proceed.`;
}

/** Returns a thread where it is `me`'s turn to act, if any. Author duties come first. */
interface Pending {
  thread: Thread;
  state: ActiveState;
  earlier: Message[]; // from the same snapshot as state, so output never rereads the disk
}

/** The lane a managed reviewer's assigned message (PAIR_AUTO_MESSAGE) is in, if it names one of this channel's lanes. */
function assignedLane(channel: string): Thread | undefined {
  const file = process.env.PAIR_AUTO_MESSAGE;
  const match = file && dirname(dirname(dirname(file))) === channel ? LANE.exec(basename(dirname(dirname(file)))) : null;
  return match ? threadFor(channel, match[1], match[2]) : undefined;
}

/** When the last message landed: duties are taken oldest first. */
function landedAt(message: Message): number {
  return statSync(message.file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
}

/**
 * `me`'s next duty. Author duties come first, then reviewer duties, each oldest first, across every
 * lane, unless `scope` limits it to one (a managed author's own lane). A managed reviewer only ever
 * sees its assigned message.
 */
function pendingFor(channel: string, me: Agent, scope?: Thread): Pending | undefined {
  if (process.env.PAIR_AUTO_ROLE === "reviewer") {
    const thread = assignedLane(channel);
    if (!thread || thread.reviewer !== me) return undefined;
    const messages = listMessages(thread);
    const state = stateOf(messages);
    return state.kind === "awaiting-review" && state.last.file === process.env.PAIR_AUTO_MESSAGE
      ? { thread, state, earlier: messages.slice(0, -1) } : undefined;
  }
  const authorDuties: Pending[] = [];
  const reviewerDuties: Pending[] = [];
  for (const thread of scope ? [scope] : lanesOf(channel)) {
    if (thread.author !== me && thread.reviewer !== me) continue;
    const messages = listMessages(thread);
    const state = stateOf(messages);
    if (state.kind === "idle") continue;
    const pending = { thread, state, earlier: messages.slice(0, -1) };
    if (thread.author === me && (state.kind === "awaiting-response" || state.kind === "closed")) authorDuties.push(pending);
    else if (thread.reviewer === me && state.kind === "awaiting-review") reviewerDuties.push(pending);
  }
  const oldest = (duties: Pending[]) => duties.sort((x, y) => landedAt(x.state.last) - landedAt(y.state.last))[0];
  return oldest(authorDuties) ?? oldest(reviewerDuties);
}

/** `to`: the delivered lane's counterpart, whom the reply goes to. */
function nextStep(me: Agent, to: Agent, state: ActiveState, budget: number): string {
  if (kindOf(state.last.status) === "brainstorm") {
    switch (state.kind) {
      case "awaiting-review":
        return state.last.round >= budget
          ? `this is the brainstorm's last round (budget ${budget}): add your ideas and close it with the options, your recommendation and open decisions: pair send review --verdict complete --as ${me} --to ${to} <file|->`
          : `add your ideas, then: pair send review --verdict continue|complete --as ${me} --to ${to} <file|->`;
      case "awaiting-response":
        return `reply with your answers, objections or your own proposal: pair send response --as ${me} --to ${to} <file|->`;
      case "closed":
        return "brainstorm completed and closed. Nothing to send.";
    }
  }
  switch (state.kind) {
    case "awaiting-review":
      return `review it, then: pair send review --verdict approve|changes --as ${me} --to ${to} <file|->`;
    case "awaiting-response":
      return `verify each finding yourself, fix or reject it, then: pair send response --as ${me} --to ${to} <file|->`;
    case "closed":
      return state.last.status === "approved"
        ? "thread approved and closed. Nothing to send."
        : escalationNotice();
  }
}

/** Points an agent that lost its context (e.g. after a restart) at the rest of the thread. */
function historyLine({ state, earlier }: Pending): string | undefined {
  // A closed thread is archived as soon as it's read and needs no further action.
  if (state.kind === "closed" || earlier.length === 0) {
    return undefined;
  }
  const names = earlier.map((message) => basename(message.file)).join(" ");
  return `== earlier in this thread (read them first if they're not in your context): ${dirname(state.last.file)}/ ${names} ==`;
}

/** withEvidence marks a delivery that shows the message's evidence: only pair writes this line. */
function messageHeader(message: Message, laneName: string, withEvidence = false): string {
  const verdict = message.verdict ? ` · verdict ${message.verdict}` : "";
  const kind = kindOf(message.status) === "brainstorm" ? "brainstorm " : "";
  return `== pair: ${kind}${message.type} from ${message.from} · ${laneName} · round ${message.round}${verdict}${withEvidence ? " · with evidence" : ""} ==`;
}

function formatMessage(me: Agent, pending: Pending, root: string): string {
  const { thread, state } = pending;
  const { last } = state;
  const header = messageHeader(last, basename(thread.lane), last.evidence !== undefined);
  const history = historyLine(pending);
  const budget = budgetOf([...pending.earlier, last]);
  const to = state.kind === "awaiting-review" ? thread.author : thread.reviewer;
  // Evidence goes above the body, announced by the header and closed by pair: the body is the sender's text, and
  // could imitate a block, or rows of one, anywhere else.
  // What pair compared goes on the last line, which only pair writes, for the same reason.
  return [header, ...(history ? [history] : []), ...evidenceLines(last.evidence, root), last.body.trimEnd(), `== next: ${changesNote(pending, root)}${nextStep(me, to, state, budget)} ==`].join("\n");
}

/** A snapshot with the pack that holds its files, as a send stores them. */
interface Captured {
  snapshot: Snapshot;
  pack: Buffer;
}

/** How a send takes its snapshot, best effort: `note` gets the reason when the message goes out without one. */
interface Capture {
  take(): Captured | undefined;
  note(reason: string): void;
}

function captureForSend(root: string, note: (reason: string) => void): Capture {
  return {
    note,
    take: () => {
      if (process.env.PAIR_NO_SNAPSHOT) {
        return undefined;
      }
      try {
        return withSnapshots(root, ownDirs(root), (snapshots) => {
          const snapshot = snapshots.live();
          return { snapshot, pack: snapshots.pack(snapshot) };
        });
      } catch (error) {
        if (!(error instanceof NotCovered && error.message === NO_COMMIT)) { // without a commit there's nothing to compare
          note(errorMessage(error));
        }
        return undefined;
      }
    },
  };
}

/** Makes the files a message was sent with readable, and returns their tree. */
function storedTree(message: Message, snapshots: Snapshots): Snapshot {
  if (!message.snapshot) {
    throw new NotCovered(`no files were recorded with round ${message.round}`);
  }
  const noLongerKept = new NotCovered(`the files round ${message.round} was sent with are no longer kept: pair keeps them for open threads and the latest approval`);
  let pack: Buffer;
  try {
    pack = readRegularBytes(join(dirname(message.file), packName(Number(basename(message.file).slice(0, 3)))), { max: PACK_BYTES });
  } catch (error) {
    throw isMissing(error) ? noLongerKept : error;
  }
  if (pack.length === 0) {
    throw noLongerKept;
  }
  snapshots.load(pack);
  return message.snapshot;
}

function countFiles(count: number): string {
  return `${count} ${count === 1 ? "file" : "files"}`;
}

/**
 * What changed, for the == next: line: since the last review, for a reviewer; since the approved files were sent, for
 * the author. Only pair writes that line, so no error's text goes there: it may name a file, and a name can say anything.
 */
function changesNote({ state, earlier }: Pending, root: string): string {
  const { last } = state;
  const submissions = [...earlier, last].filter((message) => message.type !== "review");
  const current = submissions.at(-1);
  if (kindOf(last.status) !== "review" || !current || state.kind === "awaiting-response" || last.status === "escalated") {
    return "";
  }
  if (!current.snapshot) {
    // Nothing was ever recorded, as without Git or from an older pair: say nothing rather than guess.
    return !submissions.some((message) => message.snapshot) ? ""
      : state.kind === "closed" ? `pair has no copy of the files sent in round ${current.round} to compare the checkout with; `
      : "pair has no copy of the files sent in this round, so it can't show what changed; ";
  }
  const id = basename(dirname(last.file));
  try {
    return withSnapshots(root, ownDirs(root), (snapshots) => {
      const { tree, base } = storedTree(current, snapshots);
      if (state.kind === "closed") {
        const differ = snapshots.changed(tree, snapshots.live().tree);
        return differ === 0
          ? `the checkout matches the files sent in round ${current.round}; `
          : `the checkout differs from the files sent in round ${current.round} in ${countFiles(differ)} (pair diff ${id}); `;
      }
      const previous = submissions.at(-2);
      const count = snapshots.changed(previous ? storedTree(previous, snapshots).tree : base, tree);
      const seen = count > 0 ? ` (pair diff ${id})` : "";
      const changed = previous ? `${count === 0 ? "no files" : countFiles(count)} changed since round ${previous.round}${seen}; `
        : count > 0 ? `${countFiles(count)} not committed when this was sent${seen}; ` : "";
      let drift: string;
      try {
        const since = snapshots.changed(tree, snapshots.live().tree);
        drift = since === 0 ? "" : `the checkout has changed since this was sent, in ${countFiles(since)}; `;
      } catch {
        drift = "pair can't check whether the checkout changed since this was sent; ";
      }
      return `${changed}${drift}`;
    });
  } catch {
    return `pair can't show what changed (pair diff ${id} says why); `;
  }
}

/** The latest approval in this channel, and whether the checkout still has the files it was given for. */
interface LastApproval {
  thread: string;
  lane: string;
  finishedAt: string;
  round?: number; // the approved one; missing if pair can't read the thread
  checkout: "matches" | "differs" | "unknown";
  files?: number; // how many differ
  reason?: string; // why it's unknown
}

/** Passes over what a killed cleanup left of a thread, with nothing in it to compare. */
function latestApproval(finished: ArchivedThread[]): ArchivedThread | undefined {
  return finished.find((each) => each.outcome === "approved" && readdirOrEmpty(each.dir).some(({ name }) => isSubmission(name)));
}

/** For pair status, so nothing wrong with the archive or the thread stops it: pair history reports that. */
function lastApproval(channel: string, root: string): LastApproval | undefined {
  let entry: ArchivedThread | undefined;
  try {
    entry = latestApproval(finishedThreads(channel));
  } catch {
    return undefined;
  }
  if (!entry) {
    return undefined;
  }
  const found: Pick<LastApproval, "thread" | "lane" | "finishedAt" | "round"> = { thread: entry.id, lane: entry.laneName, finishedAt: new Date(entry.finishedAt).toISOString() };
  try {
    const sent = readArchived(entry)?.filter((message) => message.type !== "review").at(-1);
    if (!sent) {
      return undefined; // removed by a concurrent clean
    }
    found.round = sent.round;
    const files = withSnapshots(root, ownDirs(root), (snapshots) => snapshots.changed(storedTree(sent, snapshots).tree, snapshots.live().tree));
    return { ...found, checkout: files === 0 ? "matches" : "differs", files };
  } catch (error) {
    return { ...found, checkout: "unknown", reason: oneLine(errorMessage(error)) };
  }
}

function approvalStatus(approval: LastApproval | undefined): string[] {
  if (!approval) {
    return [];
  }
  const { thread, lane, round, finishedAt, checkout, files = 0, reason } = approval;
  const state = checkout === "matches" ? `the checkout matches the files sent in round ${round}`
    : checkout === "differs" ? `the checkout differs from the files sent in round ${round} in ${countFiles(files)} (pair diff ${thread})`
    : `can't compare the checkout with it: ${reason}`;
  return [`last approval: ${thread} · ${lane} · ${finishedAt} · ${state}`];
}

/** The ID of a lane's current thread, if the lane can be listed. */
function currentThreadId(thread: Thread): string | undefined {
  try {
    return basename(currentThreadDir(thread) ?? "");
  } catch {
    return undefined;
  }
}

/** The thread pair diff compares: the one named, else this session's or the only open review, else the latest approval. */
function threadToDiff(channel: string, query: string | undefined, scope: Thread | undefined): { id: string; messages: Message[] } {
  let unreadable: unknown;
  const open = lanesOf(channel).flatMap((thread) => {
    if (query === undefined && scope && scope.lane !== thread.lane) {
      return [];
    }
    let messages: Message[];
    try {
      messages = listMessages(thread);
    } catch (error) {
      const id = currentThreadId(thread);
      if (query === undefined || id?.includes(query)) {
        throw error; // it is, or may be, the thread asked for
      }
      if (id === undefined) {
        unreadable ??= error;
      }
      return [];
    }
    const state = stateOf(messages);
    return state.kind === "idle" || state.kind === "closed" ? [] : [{ id: basename(dirname(state.last.file)), messages }];
  });
  const finished = finishedThreads(channel);
  const named = query === undefined ? [] : finished.filter((entry) => entry.id.includes(query));
  const found = query === undefined
    ? open.filter(({ messages }) => kindOf(messages[0].status) === "review")
    : open.filter(({ id }) => id.includes(query));
  if (unreadable !== undefined && found.length + named.length === 0) {
    throw unreadable;
  }
  if (found.length + named.length > 1) {
    const ids = [...found, ...named].map(({ id }) => `\n  ${id}`).join("");
    throw new PairError(query === undefined ? `more than one review is open; name one, as in pair diff ID:${ids}` : `${found.length + named.length} threads match "${query}"${ids}`);
  }
  if (found[0]) {
    return found[0];
  }
  const entry = query === undefined ? latestApproval(finished) : named[0];
  const messages = entry && readArchived(entry);
  if (!entry || !messages) {
    throw new PairError(query === undefined ? "nothing to compare: no review is open here, and none was approved" : `no thread here matches "${query}"`);
  }
  return { id: entry.id, messages };
}

/** pair diff: between the last two submissions while the reviewer has the turn, else from the last one to the checkout. */
function diffThread(channel: string, root: string, options: { query?: string; scope?: Thread; stat: boolean; full: boolean; paths: string[] }): string {
  const { id, messages } = channelAccess(channel, () => threadToDiff(channel, options.query, options.scope));
  const submissions = messages.filter((message) => message.type !== "review");
  const current = submissions.at(-1);
  if (!current) {
    throw new PairError(`thread ${id} has no request or response left to compare`);
  }
  if (kindOf(current.status) !== "review") {
    throw new PairError(`thread ${id} is a brainstorm: it has no files to compare`);
  }
  const previous = submissions.at(-2);
  const sent = (message: Message): string => `files sent in round ${message.round}`;
  try {
    return withSnapshots(root, ownDirs(root), (snapshots) => {
      const { tree, base } = storedTree(current, snapshots);
      const [from, to, title] = stateOf(messages).kind !== "awaiting-review" ? [tree, snapshots.live().tree, `${sent(current)} → the checkout now`]
        : previous ? [storedTree(previous, snapshots).tree, tree, `${sent(previous)} → ${sent(current)}`]
        : [base, tree, `the last commit when round ${current.round} was sent → ${sent(current)} (not in it: changes already committed)`];
      const count = snapshots.changed(from, to);
      const header = `== pair diff ${id} · ${title} · ${count === 0 ? "no files differ" : `${countFiles(count)} ${count === 1 ? "differs" : "differ"}`} ==`;
      if (count === 0) {
        return header;
      }
      const read = (stat: boolean): string => snapshots.diff(from, to, { ...options, stat }).toString("utf8").replace(/\n$/, "");
      try {
        return `${header}\n${read(options.stat) || "(none of them under the given paths)"}`;
      } catch (error) {
        if (!(error instanceof TooLong)) {
          throw error;
        }
        if (options.stat || options.full) {
          throw new TooLong(`${error.message}; name paths after -- to see some of it`);
        }
        return `${header}\n(over 32 KiB, so this only lists the files: pair diff ${id} -- PATH shows some of them, and --full everything)\n${read(true)}`;
      }
    });
  } catch (error) {
    throw new PairError(`can't show the diff of thread ${id}: ${oneLine(errorMessage(error))}`);
  }
}

/**
 * Prints the message, then archives a closed thread. Archiving last keeps the `== pair:` header on
 * the first line even when cleanup warns on stderr, since agents read stdout and stderr merged.
 */
async function wait(channel: string, root: string, me: Agent, timeoutSeconds: number, scope?: Thread, archiveClosed = true): Promise<boolean> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (true) {
    const pending = channelAccess(channel, () => pendingFor(channel, me, scope));
    if (pending) {
      console.log(forTerminal(formatMessage(me, pending, root)));
      if (pending.state.kind === "closed" && archiveClosed) {
        try {
          channelAccess(channel, () => archive(channel, pending.state.last));
        } catch (error) {
          // The result is delivered; a failed archive must not look like a failed wait. The thread stays
          // closed in its lane, and the next wait or send request that can write the channel archives it.
          console.error(forTerminal(`pair: warning: delivered, but couldn't archive the finished thread: ${errorMessage(error)}`, process.stderr));
        }
      }
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await sleep(POLL_MS);
  }
}

const EVIDENCE_DIR = "evidence"; // pair test's records, which pair send --evidence attaches
const EVIDENCE_FILE = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[0-9a-f]{6}\.json$/;
const EVIDENCE_KEEP = 50; // records kept per channel, newest
const EVIDENCE_ROWS = 10; // runs one message carries at most
const RUN_RECORD_BYTES = 64 * 1024; // one run's record at most, written and read
const EVIDENCE_END = "== end of evidence =="; // closes the block on delivery: the message's own text follows
const FINGERPRINT_BYTES = 256 * 1024 * 1024; // changed and untracked bytes a fingerprint hashes at most

/** A worktree's Git-visible inputs, or why pair can't fingerprint them. */
type Fingerprint = { kind: "ok"; digest: string } | { kind: "unavailable"; reason: string };

/** One pair test run. before and after are fingerprint digests; after is "" when it couldn't be taken. */
interface RunRecord {
  command: string;
  cwd: string; // relative to the worktree, with /, "" for its root
  exit: number;
  startedAt: string;
  durationMs: number;
  before: string;
  after: string;
}

/** What a request or response sent with --evidence carries: the fingerprint at send time and the runs that started from it. */
type AttachedEvidence = { kind: "records"; fingerprint: string; records: RunRecord[] } | { kind: "unreadable" };

/**
 * A digest of what Git shows of a worktree: HEAD, and the kind, exec bit and bytes of every path that differs from
 * HEAD or is untracked and not ignored, paths and link targets as raw bytes. Not covered: ignored files, changes Git
 * doesn't show (line endings it normalizes, modes with core.fileMode off, filtered files), the index, dependencies
 * and the environment, nor pair's own untracked files, which a PAIR_HOME or XDG_STATE_HOME inside the worktree
 * puts there. Unavailable without a commit, with a submodule, with assume-unchanged or skip-worktree files, with a
 * nested repository, or past FINGERPRINT_BYTES.
 */
function fingerprint(root: string): Fingerprint {
  const unavailable = (reason: string): Fingerprint => ({ kind: "unavailable", reason });
  let head: string;
  let paths: Buffer[];
  try {
    ({ head, paths } = gitVisible((args) => execFileSync("git", ["--literal-pathspecs", ...args], { cwd: root, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1024 * 1024 * 1024 }), root, ownDirs(root)));
  } catch (error) {
    return unavailable(error instanceof NotCovered ? error.message : `git failed: ${errorMessage(error)}`);
  }
  const hash = createHash("sha256").update(`pair fingerprint 1\0${head}\0`);
  let budget = FINGERPRINT_BYTES;
  for (const path of paths) {
    const full = inRoot(root, path);
    hash.update(path).update("\0");
    try {
      const stats = statInRoot(root, path);
      if (!stats) {
        hash.update("missing");
      } else if (isUncovered(root, path, stats)) {
        return unavailable(`${path.toString()} is a nested repository or another kind of file pair can't cover`);
      } else if (stats.isSymbolicLink()) {
        hash.update("link ").update(readlinkSync(full, { encoding: "buffer" }));
      } else if (stats.isFile()) {
        budget -= stats.size;
        if (budget < 0) {
          return unavailable(`the changed and untracked files hold more than ${FINGERPRINT_BYTES} bytes`);
        }
        hash.update(`${stats.mode & 0o111 ? "exec" : "file"} ${createHash("sha256").update(readFileSync(full)).digest("hex")}`);
      } else {
        hash.update("dir"); // a deleted file's path that holds a directory now: Git lists the files in it on their own
      }
    } catch (error) {
      return unavailable(`can't read ${path.toString()}: ${errorMessage(error)}`);
    }
    hash.update("\0");
  }
  return { kind: "ok", digest: `v1:${hash.digest("hex")}` };
}

/**
 * Where pair writes for this worktree as it runs, the auto session's state too: their untracked files are never the
 * user's work.
 * ponytail: this worktree's directories only; another worktree's in a shared PAIR_HOME or XDG_STATE_HOME here, and
 * the state home's latest.json and .pruning, still count. Add them if anyone keeps those homes in a checkout.
 */
function ownDirs(root: string): string[] {
  return [channelDir(root), stateDir(channelDir(root))];
}

const DIGEST = /^v1:[0-9a-f]{64}$/;

function isRunRecord(value: unknown): value is RunRecord {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.command === "string" && typeof record.cwd === "string" && Number.isInteger(record.exit)
    && typeof record.startedAt === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(record.startedAt)
    && typeof record.durationMs === "number" && Number.isFinite(record.durationMs)
    && typeof record.before === "string" && DIGEST.test(record.before)
    && typeof record.after === "string" && (record.after === "" || DIGEST.test(record.after));
}

function evidenceFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => EVIDENCE_FILE.test(name)).sort();
  } catch {
    return [];
  }
}

/** Written whole, then renamed into place; only the newest EVIDENCE_KEEP records stay. */
function recordRun(channel: string, record: RunRecord): void {
  const dir = join(channel, EVIDENCE_DIR);
  realDirectory(channel);
  realDirectory(dir);
  mkdirSync(dir, { recursive: true });
  const text = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(text) > RUN_RECORD_BYTES) {
    throw new PairError(`its record would be over ${RUN_RECORD_BYTES} bytes, more than pair reads back; shorten the command`);
  }
  const name = `${record.startedAt.replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}.json`;
  const temp = join(dir, `.${name}.${randomBytes(6).toString("hex")}.tmp`);
  writeChannelFile(temp, text, constants.O_EXCL);
  try {
    renameSync(temp, join(dir, name));
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  for (const old of evidenceFiles(dir).slice(0, -EVIDENCE_KEEP)) {
    rmSync(join(dir, old), { force: true });
  }
}

/** The channel's run records, oldest first. One pair can't read is skipped. */
function readRuns(channel: string): RunRecord[] {
  const dir = join(channel, EVIDENCE_DIR);
  if (!isRealDirectory(dir)) {
    return [];
  }
  return evidenceFiles(dir).flatMap((name) => {
    try {
      const record: unknown = JSON.parse(readRegularFile(join(dir, name), { max: RUN_RECORD_BYTES, single: true }));
      return isRunRecord(record) ? [record] : [];
    } catch {
      return [];
    }
  });
}

/** Runs a command through the platform shell, as the user would, and records its result. Returns its exit status. */
function testAndRecord(channel: string, root: string, command: string): number {
  const note = (text: string): void => console.error(forTerminal(`pair: ${text}`, process.stderr));
  // Taken before the run: the command may remove the directory it runs in.
  const cwd = relative(realpathSync(root), realpathSync(process.cwd())).split(sep).join("/");
  const before = fingerprint(root);
  const started = Date.now();
  const run = spawnSync(command, { shell: true, stdio: "inherit" });
  const durationMs = Date.now() - started;
  if (run.error) {
    throw new PairError(`couldn't run ${command}: ${errorMessage(run.error)}`);
  }
  const exit = run.status ?? 128 + (run.signal ? osConstants.signals[run.signal] : 0);
  if (before.kind !== "ok") {
    note(`not recorded as evidence: ${before.reason}`);
    return exit;
  }
  // From here on, a failure only costs the record: the command's status stands.
  try {
    const after = fingerprint(root);
    const record: RunRecord = {
      command,
      cwd,
      exit,
      startedAt: new Date(started).toISOString(),
      durationMs,
      before: before.digest,
      after: after.kind === "ok" ? after.digest : "",
    };
    channelAccess(channel, () => recordRun(channel, record));
    recordWorktree(channel, root);
    note(after.kind !== "ok" ? `recorded, but pair couldn't check the files after it ran (${after.reason}), so it isn't evidence for them`
      : after.digest === before.digest ? `recorded exit ${exit} for this checkout's Git-visible files; pair send --evidence attaches it`
      : "recorded, but Git-visible files changed while it ran, so it isn't evidence for them: run it again");
  } catch (error) {
    note(`warning: couldn't record the result as evidence: ${errorMessage(error)}`);
  }
  return exit;
}

/**
 * For pair send --evidence: per directory and command, the latest run that started from the checkout as it is now.
 * Past EVIDENCE_ROWS, runs that don't count as a pass go first, then the newest; omitted says how many were left out.
 */
function evidenceToAttach(channel: string, root: string): { evidence: AttachedEvidence; omitted: number } {
  const current = fingerprint(root);
  if (current.kind !== "ok") {
    throw new PairError(`can't attach evidence: ${current.reason}. Send without --evidence`);
  }
  // The latest attempt counts, whether it passed or changed files while it ran: an older pass can't hide it.
  const latest = new Map<string, RunRecord>();
  for (const run of readRuns(channel)) {
    if (run.before === current.digest) {
      latest.set(JSON.stringify([run.cwd, run.command]), run);
    }
  }
  const passed = (run: RunRecord): number => (run.exit === 0 && run.after === run.before ? 1 : 0);
  const runs = [...latest.values()].sort((a, b) => passed(a) - passed(b) || b.startedAt.localeCompare(a.startedAt));
  if (runs.length === 0) {
    throw new PairError("no pair test run started from this checkout's Git-visible files: run your checks with pair test, then send again, or send without --evidence");
  }
  const records = runs.slice(0, EVIDENCE_ROWS);
  return { evidence: { kind: "records", fingerprint: current.digest, records }, omitted: runs.length - records.length };
}

function parseEvidence(text: string): AttachedEvidence {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null) {
      const { fingerprint: digest, records } = value as Record<string, unknown>;
      // Every run must have started from the fingerprint the message was sent with: that's what it's evidence for.
      if (typeof digest === "string" && DIGEST.test(digest) && Array.isArray(records) && records.length > 0 && records.length <= EVIDENCE_ROWS
        && records.every((record) => isRunRecord(record) && record.before === digest)) {
        return { kind: "records", fingerprint: digest, records };
      }
    }
  } catch {
    // unreadable, below
  }
  return { kind: "unreadable" };
}

/**
 * Shown on delivery, under the header, with the checkout checked again now: it may have changed since the send. pair
 * checks the files the runs started from, not their results, which the author's pair wrote where the author can write.
 */
function evidenceLines(evidence: AttachedEvidence | undefined, root: string): string[] {
  if (evidence === undefined) {
    return [];
  }
  if (evidence.kind === "unreadable") {
    return ["== evidence: attached, but pair can't read it; treat it as unavailable ==", EVIDENCE_END];
  }
  const now = fingerprint(root);
  const state = now.kind !== "ok" ? `pair can't check the checkout now (${now.reason}), so treat it as unverified`
    : now.digest === evidence.fingerprint ? "Git-visible files match the checkout now"
    : "the checkout changed since it was sent, so treat it as stale";
  return [`== evidence recorded by the author's pair test · ${state} ==`, ...evidence.records.map((run) => {
    const changed = run.after === run.before ? ""
      : run.after === "" ? " · pair couldn't check the files after it ran, so it doesn't count"
      : " · Git-visible files changed while it ran, so it doesn't count";
    return `- exit ${run.exit}: ${oneLine(run.command)} (in ${run.cwd ? oneLine(run.cwd) : "the worktree root"}, took ${duration(run.durationMs)}, at ${run.startedAt})${changed}`;
  }), EVIDENCE_END];
}

/** A manual pair wait in progress, from its mark in the channel. */
interface Waiter {
  name: Agent;
  pid: number;
  since: string;
}

/**
 * Marks this channel while a manual pair wait runs, rewriting the mark so it stays fresh; returns its removal.
 * Best effort: only send's hint and status read it, so any failure just lets the mark expire. A wait never creates
 * the channel. The mark's path is predictable in a directory agents can write, so pair never opens what is there
 * (a FIFO would block, a hard link would truncate another file): each write is a new file renamed into place.
 */
function markWaiting(channel: string, name: Agent): () => void {
  const dir = join(channel, WAITING_DIR);
  const mark = join(dir, `${name}.${process.pid}`);
  const since = new Date().toISOString();
  const write = (): void => {
    if (!isRealDirectory(channel) || !isRealDirectory(dir)) throw new PairError(`${dir} isn't a real directory`);
    const temp = join(dir, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    writeChannelFile(temp, `${JSON.stringify({ since })}\n`, constants.O_EXCL);
    try {
      renameSync(temp, mark);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
  };
  try {
    if (!isRealDirectory(channel)) return () => {};
    try { mkdirSync(dir); } catch (error) { if (!hasCode(error, "EEXIST")) throw error; }
    write();
  } catch {
    return () => {};
  }
  const beat = setInterval(() => {
    try { write(); } catch { /* gone, swapped or unwritable: the mark expires */ }
  }, WAITER_HEARTBEAT_MS);
  beat.unref();
  return () => {
    clearInterval(beat);
    try {
      if (isRealDirectory(channel) && isRealDirectory(dir)) rmSync(mark, { force: true });
    } catch { /* the mark expires */ }
  };
}

/** The manual waits in progress on a channel: a mark counts while its waiter keeps rewriting it. */
function liveWaiters(channel: string): Waiter[] {
  const dir = join(channel, WAITING_DIR);
  if (!isRealDirectory(dir)) return [];
  return readdirSync(dir).flatMap((entry): Waiter[] => {
    const dot = entry.lastIndexOf(".");
    const name = entry.slice(0, dot);
    const pid = entry.slice(dot + 1);
    if (dot < 0 || !NAME.test(name) || !/^\d{1,10}$/.test(pid)) return [];
    try {
      const stats = lstatSync(join(dir, entry));
      if (!stats.isFile() || Date.now() - stats.mtimeMs > WAITER_STALE_MS) return [];
      const since = (JSON.parse(readRegularFile(join(dir, entry), { max: 4096, single: true })) as { since?: unknown } | null)?.since;
      return [{ name, pid: Number(pid), since: typeof since === "string" ? since : new Date(stats.birthtimeMs).toISOString() }];
    } catch {
      return [];
    }
  }).sort((a, b) => a.name.localeCompare(b.name) || a.pid - b.pid);
}

/**
 * Whether a participant listens on a channel: a manual wait in progress, or a valid Codex registration that pair_listen
 * notifies. Anything unreadable or corrupt counts as not listening.
 */
function listensOn(channel: string, name: Agent): boolean {
  if (!isRealDirectory(channel)) return false;
  try {
    return liveWaiters(channel).some((waiter) => waiter.name === name) || readRegistration(channel, name) !== undefined;
  } catch {
    return false;
  }
}

// A registered Codex session without a listener record. A listener whose record pair couldn't write is the exception.
const NOT_LISTENING = `no listener is on record for it, so pair likely can't wake it: pair_listen hasn't run since it registered (under approval_policy "never", Codex refuses it unless the tool is already approved), or pair let go of it after Codex closed that session`;

/** A message for a participant that registered for notifications, but that pair can't wake, and that doesn't wait. */
function unwokenWarning(channel: string, partner: Agent): string | undefined {
  try {
    if (liveWaiters(channel).some((waiter) => waiter.name === partner)) return undefined;
    const registration = readRegistration(channel, partner);
    if (!registration || existsSync(listenerRecordPath(channel, partner, registration))) return undefined;
    return `pair: warning: ${partner} registered session ${registration.thread} for notifications, but ${NOT_LISTENING}. `
      + `Then this message waits until ${partner} checks pair: ask it to, and to call pair_listen again once that's fixed.`;
  } catch {
    return undefined; // a corrupt registration is status's to report
  }
}

/**
 * A request sent where its reviewer doesn't listen, while it listens in another worktree of this repository, most
 * likely went to the wrong checkout: an agent working in its own worktree sent from there.
 */
function elsewhereWarning(root: string, channel: string, partner: Agent): string | undefined {
  if (listensOn(channel, partner)) return undefined;
  const elsewhere = otherWorktrees(root).filter((worktree) => listensOn(channelDir(worktree), partner));
  if (elsewhere.length === 0) return undefined;
  return `pair: warning: ${partner} doesn't wait or get notified on this worktree's channel, but does on the one for ${elsewhere.join(", ")}. `
    + `If a ${partner} session there is to review this, the request won't reach it: send it from that worktree instead, naming this one in the request.`;
}

interface Registration {
  thread: string; // Codex session id, from CODEX_THREAD_ID in the session's own shell
  worktree: string;
  registeredAt: string;
}

/**
 * `pair mcp` runs outside the agents' sandboxes, but agents can write the channel. So the files it
 * opens there must never be symlinks, or an agent could make it read or write any file.
 */
function openChannelFile(path: string, flags: number, mode = 0o600): number {
  try {
    return openSync(path, flags | constants.O_NOFOLLOW, mode);
  } catch (error) {
    if (hasCode(error, "ELOOP")) {
      throw new PairError(`refusing to follow the symlink at ${path}`);
    }
    throw error;
  }
}

const MAX_CHANNEL_FILE_BYTES = 16 * 1024 * 1024;

/**
 * A regular file's text. Never through a final symlink, never blocked on a FIFO (agents can plant one), and
 * bounded. `single` also refuses a hard link, whose content may be a file the agent couldn't read itself.
 */
function readRegularFile(path: string, options: { max?: number; single?: boolean } = {}): string {
  return readRegularBytes(path, options).toString("utf8");
}

function readRegularBytes(path: string, { max = MAX_CHANNEL_FILE_BYTES, single = false }: { max?: number; single?: boolean } = {}): Buffer {
  const fd = openChannelFile(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new PairError(`refusing to read ${path}: it isn't a regular file`);
    if (stats.size > max) throw new PairError(`refusing to read ${path}: it is larger than ${max} bytes`);
    if (single && stats.nlink > 1) throw new PairError(`refusing to read ${path}: it is a hard link`);
    // Bounded while reading too: the file can grow after fstat.
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.alloc(64 * 1024);
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      total += read;
      if (total > max) throw new PairError(`refusing to read ${path}: it is larger than ${max} bytes`);
      chunks.push(chunk.subarray(0, read));
    }
    return Buffer.concat(chunks);
  } finally {
    closeSync(fd);
  }
}

function readChannelFile(path: string): string {
  return readRegularFile(path);
}

/** Refuses a symlink or a file where pair keeps a directory; an absent one is fine. */
function realDirectory(path: string): string {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats && !stats.isDirectory()) throw new PairError(`refusing to use ${path}: it must be a real directory, not a symlink or a file`);
  return path;
}

function writeChannelFile(path: string, content: string | Buffer, flags: number, mode?: number): void {
  const fd = openChannelFile(path, constants.O_WRONLY | constants.O_CREAT | flags, mode);
  try {
    const bytes = typeof content === "string" ? Buffer.from(content) : content;
    for (let written = 0; written < bytes.length;) {
      written += writeSync(fd, bytes, written);
    }
  } finally {
    closeSync(fd);
  }
}

/** Where a participant's Codex registration lives: codex keeps codex.session, any other name sessions/NAME.json. */
function registrationPath(channel: string, name: Agent): string {
  return name === "codex" ? join(channel, SESSION_FILE) : join(channel, "sessions", `${name}.json`);
}

/**
 * The directory of named registrations, or undefined if there is none. Never used through a symlink
 * or as a file: removing NAME.json through a linked directory could delete someone else's files.
 */
function sessionsDir(channel: string): string | undefined {
  const dir = join(channel, "sessions");
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new PairError(`refusing to use ${dir}: it must be a real directory, not a symlink or a file`);
  }
  return dir;
}

/** Participants registered under sessions/ (not codex, which has codex.session). Throws on a refused sessions directory. */
function namedRegistrations(channel: string): Agent[] {
  const dir = sessionsDir(channel);
  return (dir ? readdirOrEmpty(dir) : [])
    .map((entry) => /^([a-z][a-z0-9_]{0,31})\.json$/.exec(entry.name)?.[1])
    .filter((name): name is Agent => name !== undefined && name !== "codex")
    .sort();
}

/** Every participant registered for Codex wake-ups in this channel. Throws on a refused sessions directory. */
function registeredNames(channel: string): Agent[] {
  return [...(lstatSync(join(channel, SESSION_FILE), { throwIfNoEntry: false }) ? ["codex"] : []), ...namedRegistrations(channel)];
}

/** Like registeredNames, but a refused sessions directory goes to `refused` and codex's own registration stays usable. */
function registeredNamesTolerant(channel: string, refused: (error: unknown) => void): Agent[] {
  const names: Agent[] = lstatSync(join(channel, SESSION_FILE), { throwIfNoEntry: false }) ? ["codex"] : [];
  try { names.push(...namedRegistrations(channel)); } catch (error) { refused(error); }
  return names;
}

function readRegistration(channel: string, name: Agent = "codex"): Registration | undefined {
  if (name !== "codex" && !sessionsDir(channel)) return undefined;
  const path = registrationPath(channel, name);
  let parsed: Partial<Registration>;
  try {
    parsed = JSON.parse(readChannelFile(path)) as Partial<Registration>;
  } catch (error) {
    if (isMissing(error)) {
      return undefined;
    }
    throw error instanceof SyntaxError ? new PairError(`corrupt registration ${path}: ${error.message}`) : error;
  }
  const { thread, worktree, registeredAt } = parsed;
  if (typeof thread !== "string" || !SESSION_ID.test(thread) || typeof worktree !== "string" || typeof registeredAt !== "string") {
    throw new PairError(`corrupt registration ${path}: expected thread, worktree and registeredAt`);
  }
  return { thread, worktree, registeredAt };
}

/** The calling Codex session, or undefined outside Codex. */
function codexThreadId(): string | undefined {
  const id = process.env.CODEX_THREAD_ID;
  if (id === undefined || id === "") {
    return undefined;
  }
  if (!SESSION_ID.test(id)) {
    throw new PairError(`CODEX_THREAD_ID is not a session id (got "${id}")`);
  }
  return id;
}

/** Runs in Codex's shell, so the worktree comes from the session's real cwd, not from a tool argument. */
function register(channel: string, root: string, name: Agent): string {
  const thread = codexThreadId();
  if (!thread) {
    throw new PairError("register must run in a Codex session's shell: CODEX_THREAD_ID is not set");
  }
  // One session is one participant: pair_listen must know whose messages to watch.
  // A corrupt peer is that peer's problem (status reports it), as in pair_listen: it can't block this registration.
  const sameThread = (other: Agent): boolean => {
    try {
      return readRegistration(channel, other)?.thread === thread;
    } catch {
      return false;
    }
  };
  const elsewhere = registeredNames(channel).find((other) => other !== name && sameThread(other));
  if (elsewhere) {
    throw new PairError(`this codex session is registered here as ${elsewhere}; run pair unregister --as ${elsewhere} first`);
  }
  const previous = readRegistration(channel, name);
  const path = registrationPath(channel, name);
  mkdirSync(dirname(path), { recursive: true });
  if (name !== "codex") sessionsDir(channel); // created as a real directory, or refused
  const registration: Registration = { thread, worktree: root, registeredAt: new Date().toISOString() };
  const tmpPath = join(dirname(path), `.${basename(path)}.${randomBytes(3).toString("hex")}.tmp`);
  writeChannelFile(tmpPath, `${JSON.stringify(registration)}\n`, constants.O_EXCL);
  renameSync(tmpPath, path);
  const replaced = previous && previous.thread !== thread ? ` (replaced ${previous.thread})` : "";
  const as = name === "codex" ? "" : ` as ${name}`;
  return `registered codex session ${thread}${as} for ${root}${replaced}. Now call the pair_listen tool.`;
}

/** A refusal naming each manual Codex registration in the channel and the command that clears it. */
function registrationRefusal(channel: string, where: string): string | undefined {
  const names = registeredNames(channel);
  if (names.length === 0) {
    return undefined;
  }
  // Always --as: unregister otherwise defaults to PAIR_AGENT, which may name someone else.
  const commands = names.map((name) => `pair unregister --as ${name}`).join(" and ");
  return `a manual Codex session is registered ${where} as ${names.join(", ")}; stop it and run ${commands}`;
}

function unregister(channel: string, name: Agent): string {
  const current = readRegistration(channel, name);
  if (!current) {
    return name === "codex" ? "no codex session is registered for this worktree" : `no codex session is registered as ${name} for this worktree`;
  }
  const caller = codexThreadId();
  // An old session saying "stop" must not silence a newer one. A shell outside Codex is the user.
  if (caller !== undefined && caller !== current.thread) {
    throw new PairError(`a different codex session (${current.thread}) is registered here; nothing changed`);
  }
  // ponytail: check-then-delete; a re-register in the same instant would be removed too. status shows it.
  rmSync(registrationPath(channel, name), { force: true });
  return `unregistered codex session ${current.thread}: pair stops notifying it`;
}

/** Keeps the log to at most two files, so a long-lived channel doesn't grow without bound. */
function rotateLog(path: string): void {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats && !stats.isFile()) {
    rmSync(path, { force: true }); // a symlink planted here: remove the link itself, never its target
    return;
  }
  if ((stats?.size ?? 0) <= LISTEN_LOG_MAX_BYTES) {
    return;
  }
  try {
    renameSync(path, `${path}.1`);
  } catch (error) {
    if (!isMissing(error)) {
      throw error; // ENOENT: another server rotated it first
    }
  }
}

/**
 * Where `pair mcp` keeps its own files, the log and the claims: outside every agent's writable roots.
 * Agents can write the channel, and could swap a directory on a channel path for a symlink between
 * any check and the write that follows, so the unsandboxed server only ever reads channels.
 */
function stateDir(channel: string): string {
  return join(stateHome(), basename(channel));
}

function stateHome(): string {
  const configured = process.env.XDG_STATE_HOME;
  const root = configured && isAbsolute(configured) ? configured : join(homedir(), ".local", "state");
  return join(resolve(root), "pair");
}

function logListen(channel: string, text: string): void {
  try {
    const path = join(stateDir(channel), LISTEN_LOG);
    mkdirSync(dirname(path), { recursive: true });
    rotateLog(path);
    const singleLine = JSON.stringify(text).slice(1, -1); // escape control characters in agent-chosen paths
    writeChannelFile(path, `${new Date().toISOString()} ${singleLine}\n`, constants.O_APPEND);
  } catch (error) {
    console.error(`pair: cannot write ${LISTEN_LOG}: ${String(error)}\n${text}`); // stderr: stdout is the MCP stream
  }
}

interface Watch {
  channel: string;
  name: Agent; // the participant this Codex session registered as
  codex: string; // pinned executable, see pinnedCodex()
  notified?: string; // the pending message file the last successful nudge was about
  notifiedAt: number;
  stallReported: boolean;
  dispatching: boolean;
  failures: number;
  retryAt: number;
  record?: string; // its listener record, removed when the registration moves on
  refreshedAt?: number; // when tick last refreshed the record, the heartbeat recovery reads
  recovered?: true; // a one-off note from a recovery pass, which also does its retries
}

/**
 * The MCP server runs outside Codex's sandbox, so it must not run whatever `codex` PATH points at:
 * an agent-writable PATH entry would turn the fixed queue call into unsandboxed code execution.
 */
function pinnedCodex(): string {
  const path = process.env.PAIR_CODEX;
  if (!path || !isAbsolute(path)) {
    throw new PairError("PAIR_CODEX must be the absolute path of the codex executable. Re-add the MCP server with the command `pair init` prints.");
  }
  return path;
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path; // doesn't exist (yet); compare it as written
  }
}

/**
 * For `init`: the codex a shell here would run, unless it is, or links to, a file in a place agents
 * can write: the worktree, the channels, or a temporary directory.
 */
function findCodex(root: string): string | undefined {
  const untrusted = [root, pairHome(root), tmpdir(), process.env.TMPDIR, "/tmp", "/var/tmp"]
    .filter((dir): dir is string => Boolean(dir))
    .flatMap((dir) => [resolve(dir), realpathOrSelf(dir)]);
  const agentWritable = (path: string): boolean =>
    untrusted.some((dir) => path === dir || path.startsWith(`${dir}${sep}`));
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) {
      continue;
    }
    const candidate = join(dir, "codex");
    try {
      accessSync(candidate, constants.X_OK);
    } catch {
      continue; // not in this PATH entry
    }
    return agentWritable(candidate) || agentWritable(realpathSync(candidate)) ? undefined : candidate;
  }
  return undefined;
}

/** Finds the one channel where this session ran `pair register`. Thread id comes from trusted call metadata. */
function listen(thread: unknown, watches: Map<string, Watch>): string {
  if (typeof thread !== "string" || !SESSION_ID.test(thread)) {
    throw new PairError("the tool call carried no Codex session id (_meta.threadId), so pair can't notify this session");
  }
  const codex = pinnedCodex();
  const home = pairHome(process.cwd()); // the server has no worktree; `pair init` passes an absolute PAIR_HOME
  const registered = readdirOrEmpty(home)
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(home, entry.name))
    // An unreadable channel, or a corrupt or refused registration, is its own problem (status reports
    // it); it must not hide valid registrations elsewhere or beside it.
    .flatMap((channel) => {
      let names: Agent[];
      try { names = registeredNamesTolerant(channel, () => {}); } catch { return []; }
      return names.flatMap((name) => {
        try {
          const registration = readRegistration(channel, name);
          return registration?.thread === thread ? [{ channel, name, registration }] : [];
        } catch {
          return [];
        }
      });
    });
  if (registered.length === 0) {
    throw new PairError("this session isn't registered: run `pair register --as <your name>` in your shell, then call pair_listen again");
  }
  if (registered.length > 1) {
    const where = registered.map(({ channel, name }) => `${name} in ${channel}`).join(", ");
    throw new PairError(`this session is registered ${registered.length} times (${where}); run \`pair unregister\` where you don't want it`);
  }
  const [{ channel, name, registration }] = registered;
  const current = watches.get(thread);
  if (current?.channel !== channel || current.name !== name) {
    watches.set(thread, { channel, name, codex, notifiedAt: 0, stallReported: false, dispatching: false, failures: 0, retryAt: 0 });
    logListen(channel, `listening for ${thread} as ${name}`);
    pruneClaims(channel);
  }
  const watch = watches.get(thread)!;
  let recovery = "";
  try {
    // Only the registration that named this caller: another session that replaced it since never listened.
    // A replacement after this write leaves a stale generation, which tick or recovery removes.
    watch.record = writeListenerRecord(channel, name, registration);
    watch.refreshedAt = Date.now();
  } catch (error) {
    recovery = ` Pair couldn't record this listener (${errorMessage(error)}), so if Codex restarts pair mcp, call pair_listen again.`;
  }
  return `listening: pair will queue a short "pair:" note into this session when a message for ${name} arrives in ${channel}.${recovery} End your turn now.`;
}

/**
 * One nudge per session and message, even with several MCP processes on one session. It says
 * "sending" while a server holds the right to send, and "sent" once `codex queue` succeeded.
 */
function claimPath(channel: string, thread: string, pending: string): string {
  return join(stateDir(channel), "claims", `${basename(dirname(pending))}.${basename(pending)}.${thread}`);
}

/** Claims outlive their threads, so old ones are dropped. A still-pending message may get one more note. */
function pruneClaims(channel: string): void {
  const dir = join(stateDir(channel), "claims");
  try {
    for (const entry of readdirOrEmpty(dir)) {
      const path = join(dir, entry.name);
      const stats = lstatSync(path, { throwIfNoEntry: false });
      if (stats && Date.now() - stats.mtimeMs > CLAIM_MAX_AGE_MS) {
        rmSync(path, { force: true });
      }
    }
  } catch (error) {
    logListen(channel, `couldn't prune old claims: ${String(error)}`);
  }
}

type Claim = "claimed" | "sent" | "busy";

/** Exclusive create: true if this server now holds the claim. O_EXCL never follows a symlink. */
function createClaim(path: string): boolean {
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeChannelFile(path, "sending\n", constants.O_EXCL);
    return true;
  } catch (error) {
    if (!hasCode(error, "EEXIST")) {
      throw error;
    }
    return false;
  }
}

function claim(path: string): Claim {
  if (createClaim(path)) {
    return "claimed";
  }
  const stats = lstatSync(path);
  if (stats.isFile() && readChannelFile(path).trim() === "sent") {
    return "sent";
  }
  if (stats.isFile() && Date.now() - stats.mtimeMs < CLAIM_LEASE_MS) {
    return "busy"; // another server is sending; if it fails it removes the claim and we try again
  }
  // Its sender died mid-send, or this isn't a plain file (say, a planted symlink). Unlinking removes
  // the entry itself, never a link's target. ponytail: two servers taking over at the same moment
  // may both send, which costs one extra short turn; a lock for the takeover would be the upgrade.
  rmSync(path, { force: true });
  return createClaim(path) ? "claimed" : "busy";
}

/** Replaces the claim's directory entry, so a symlink put there is replaced, not written through. */
function markSent(path: string): void {
  const tmpPath = `${path}.${randomBytes(3).toString("hex")}.tmp`;
  writeChannelFile(tmpPath, "sent\n", constants.O_EXCL);
  renameSync(tmpPath, path);
}

function dispatch(thread: string, watch: Watch, pending: string): void {
  watch.dispatching = true;
  const child = execFile(watch.codex, ["queue", "--thread", thread, "--message", nudge(watch.name)], { timeout: QUEUE_TIMEOUT_MS }, (error, _stdout, stderr) => {
    watch.dispatching = false;
    if (error) {
      rmSync(claimPath(watch.channel, thread, pending), { force: true }); // let the retry, here or in another process, claim it again
      watch.failures += 1;
      const delay = Math.min(60_000, 1000 * 2 ** watch.failures);
      watch.retryAt = Date.now() + delay;
      const retry = watch.recovered ? "the next recovery pass retries it" : `retrying in ${delay / 1000}s`;
      logListen(watch.channel, `codex queue failed for ${pending}, ${retry}: ${stderr.trim() || error.message}`);
      return;
    }
    Object.assign(watch, { notified: pending, notifiedAt: Date.now(), stallReported: false, failures: 0 });
    logListen(watch.channel, `notified ${thread} about ${pending}`);
    try {
      markSent(claimPath(watch.channel, thread, pending));
    } catch (claimError) {
      if (!isMissing(claimError)) {
        logListen(watch.channel, `couldn't mark ${pending} as sent, so another server may send it again: ${String(claimError)}`);
      }
    }
  });
  child.stdin?.end();
}

/** One poll for one session. Never archives: reading a closed thread stays the agent's own `pair wait`. */
function tick(thread: string, watch: Watch, watches: Map<string, Watch>): void {
  if (watch.dispatching || Date.now() < watch.retryAt) {
    return;
  }
  try {
    const registration = readRegistration(watch.channel, watch.name);
    if (registration?.thread !== thread) {
      watches.delete(thread);
      if (watch.record) rmSync(watch.record, { force: true }); // its own generation: never a newer registration's
      logListen(watch.channel, `stopped notifying ${thread}: it is no longer the registered session`);
      return;
    }
    // The same session registered again, and this listener goes on: its record moves to the new registration.
    // Recovery removes the old one, a stale generation now.
    if (watch.record && watch.record !== listenerRecordPath(watch.channel, watch.name, registration)) {
      watch.record = undefined;
      try {
        watch.record = writeListenerRecord(watch.channel, watch.name, registration);
        watch.refreshedAt = Date.now();
      } catch {
        // unrecorded: status and send say pair likely can't wake it
      }
    }
    if (watch.record && Date.now() - (watch.refreshedAt ?? 0) >= RECOVER_MS) {
      watch.refreshedAt = Date.now();
      touchRecord(watch.record);
    }
    const pending = pendingFor(watch.channel, watch.name)?.state.last.file;
    if (pending === undefined) {
      return;
    }
    if (pending !== watch.notified) {
      let claimed: Claim;
      try {
        claimed = claim(claimPath(watch.channel, thread, pending));
      } catch (error) {
        if (isMissing(error)) {
          return; // another server released the claim since we looked: look again next tick
        }
        throw error;
      }
      if (claimed === "sent") {
        // Sent by another MCP process on this session, or by an earlier run of this one.
        Object.assign(watch, { notified: pending, notifiedAt: Date.now(), stallReported: false });
      } else if (claimed === "claimed") {
        dispatch(thread, watch, pending);
      }
      return;
    }
    if (!watch.stallReported && Date.now() - watch.notifiedAt > STALL_MS) {
      watch.stallReported = true;
      logListen(
        watch.channel,
        `no reply to ${pending} after 10 minutes. The review may just be long, or the turn failed, was cancelled, or waits for an approval. Pair won't notify again; ask Codex to check pair.`,
      );
    }
  } catch (error) {
    watch.retryAt = Date.now() + 60_000;
    logListen(watch.channel, `poll failed, retrying in 60s: ${errorMessage(error)}`);
  }
}

/**
 * A listener that pair_listen armed, kept by pair mcp outside the channel so that a replacement
 * server (Codex restarts them, for example when its daemon updates) can take over. One file per
 * registration generation: an old server cleaning up its own can't remove a newer one's.
 */
interface ListenerRecord {
  channel: string;
  name: Agent;
  thread: string;
  registeredAt: string;
  path: string;
  refreshedAt: number; // the record's mtime: its listener's last heartbeat
}

const LISTENER_RECORD = /^([a-z][a-z0-9_]{0,31})\.([0-9a-f-]{36})\.([0-9a-f]{16})\.json$/;

function listenerRecordPath(channel: string, name: Agent, registration: Registration): string {
  const generation = createHash("sha256").update(`${name}\n${registration.thread}\n${registration.registeredAt}`).digest("hex").slice(0, 16);
  return join(stateDir(channel), "listeners", `${name}.${registration.thread}.${generation}.json`);
}

function writeListenerRecord(channel: string, name: Agent, registration: Registration): string {
  const path = listenerRecordPath(channel, name, registration);
  mkdirSync(dirname(path), { recursive: true });
  const tmpPath = `${path}.${randomBytes(3).toString("hex")}.tmp`;
  writeChannelFile(tmpPath, `${JSON.stringify({ name, thread: registration.thread, registeredAt: registration.registeredAt, armedAt: new Date().toISOString() })}\n`, constants.O_EXCL);
  renameSync(tmpPath, path);
  return path;
}

/** Every valid listener record for the channels under this server's PAIR_HOME. A bad one is skipped alone. */
function listenerRecords(): ListenerRecord[] {
  const home = pairHome(process.cwd());
  return readdirOrEmpty(home).filter((entry) => entry.isDirectory()).flatMap((entry) => {
    const channel = join(home, entry.name);
    const dir = join(stateDir(channel), "listeners");
    return readdirOrEmpty(dir).flatMap((file): ListenerRecord[] => {
      const match = LISTENER_RECORD.exec(file.name);
      if (!match || !file.isFile() || !SESSION_ID.test(match[2])) return [];
      try {
        const path = join(dir, file.name);
        const { name, thread, registeredAt } = JSON.parse(readChannelFile(path)) as Partial<ListenerRecord>;
        if (name !== match[1] || thread !== match[2] || typeof registeredAt !== "string") return [];
        if (listenerRecordPath(channel, name, { thread, worktree: "", registeredAt }) !== path) return [];
        return [{ channel, name, thread, registeredAt, path, refreshedAt: lstatSync(path).mtimeMs }];
      } catch {
        return [];
      }
    });
  });
}

/** A listener's heartbeat. A record removed meanwhile stays removed. */
function touchRecord(path: string): void {
  try {
    const now = new Date();
    utimesSync(path, now, now);
  } catch {
    // removed by a server that saw its registration replaced: tick drops the watch next
  }
}

function claimSent(path: string): boolean {
  try {
    return lstatSync(path).isFile() && readChannelFile(path).trim() === "sent";
  } catch {
    return false;
  }
}

/** The record still names the registered session, at the same registration. */
function stillRegistered(record: ListenerRecord): boolean | undefined {
  try {
    const current = readRegistration(record.channel, record.name);
    return current?.thread === record.thread && current.registeredAt === record.registeredAt;
  } catch {
    return undefined; // a corrupt registration: status reports it; keep the record
  }
}

/**
 * Takes over listeners that were lost, such as when Codex restarted their server under an open
 * session. A record whose heartbeat stopped less than RECOVERY_GRACE_MS ago is adopted while Codex's
 * daemon lists its session as loaded; this server then refreshes the heartbeat itself and lets go as
 * soon as the daemon stops listing it. Each note is sent only after that check, never by a standing
 * watch, and nothing is resumed or started. Idle with no lost listener, it reads files only.
 */
async function recover(watches: Map<string, Watch>, adopted: Set<string>, reported: Set<string>): Promise<void> {
  const now = Date.now();
  const report = (channel: string, text: string): void => {
    if (reported.has(text)) return; // the text names the session, the message and the reason
    reported.add(text);
    logListen(channel, text);
  };
  const pendingOf = (record: ListenerRecord): string | undefined => {
    try {
      const pending = pendingFor(record.channel, record.name)?.state.last.file;
      return pending && !claimSent(claimPath(record.channel, record.thread, pending)) ? pending : undefined;
    } catch {
      return undefined;
    }
  };
  const candidates = listenerRecords().flatMap((record) => {
    const registered = stillRegistered(record);
    if (registered === false) rmSync(record.path, { force: true }); // unregistered or replaced: only this generation's file
    if (!registered || watches.has(record.thread)) {
      adopted.delete(record.path);
      return [];
    }
    const age = now - record.refreshedAt;
    if (age > RECOVERY_GRACE_MS) {
      // Adopted too: a heartbeat this old means pair couldn't check the session for that long.
      adopted.delete(record.path);
      const pending = pendingOf(record);
      if (pending) report(record.channel, `no listener for ${record.thread} since ${new Date(record.refreshedAt).toISOString()}; not notifying it about ${pending}. If that session is still running, have it call pair_listen again.`);
      return [];
    }
    if (!adopted.has(record.path) && age <= LISTENER_STALE_MS) return []; // its listener, or another server that adopted it, is alive
    return [{ ...record, pending: pendingOf(record) }];
  });
  if (candidates.length === 0) return;
  let loaded: Set<string>;
  const socket = codexControlSocket();
  try {
    loaded = new Set(await loadedThreads(socket));
  } catch (error) {
    for (const candidate of candidates) {
      if (candidate.pending) report(candidate.channel, `no listener for ${candidate.thread}, and pair can't ask Codex's daemon at ${socket} whether it is open (${errorMessage(error)}); not notifying it about ${candidate.pending}. If that session is still running, have it call pair_listen again.`);
    }
    return;
  }
  const codex = pinnedCodex();
  for (const candidate of candidates) {
    if (!loaded.has(candidate.thread)) {
      if (adopted.delete(candidate.path)) {
        // Seen closed after recovery: reopened, it must listen again, however soon.
        rmSync(candidate.path, { force: true });
        logListen(candidate.channel, `let go of the listener for ${candidate.thread}: Codex's daemon no longer lists it as open, so it must call pair_listen again`);
      }
      if (candidate.pending) report(candidate.channel, `no listener for ${candidate.thread}, and Codex's daemon doesn't list it as open; not notifying it about ${candidate.pending}. If that session is still running, have it call pair_listen again.`);
      continue;
    }
    if (!stillRegistered(candidate) || watches.has(candidate.thread)) continue; // changed while the daemon answered
    if (!adopted.has(candidate.path)) {
      // Another server may have adopted it while the daemon answered: then it's that server's.
      const refreshedAt = lstatSync(candidate.path, { throwIfNoEntry: false })?.mtimeMs;
      if (refreshedAt === undefined || now - refreshedAt <= LISTENER_STALE_MS) continue;
      adopted.add(candidate.path);
      logListen(candidate.channel, `took over the lost listener for ${candidate.thread}: Codex's daemon lists it as open`);
    }
    touchRecord(candidate.path);
    if (!candidate.pending) continue;
    const watch: Watch = { channel: candidate.channel, name: candidate.name, codex, notifiedAt: 0, stallReported: false, dispatching: false, failures: 0, retryAt: 0, recovered: true };
    try {
      if (claim(claimPath(candidate.channel, candidate.thread, candidate.pending)) !== "claimed") continue;
    } catch {
      continue; // released or replaced meanwhile: the next pass looks again
    }
    dispatch(candidate.thread, watch, candidate.pending);
  }
}

interface McpRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { protocolVersion?: string; name?: string; _meta?: { threadId?: unknown } };
}

const LISTEN_TOOL = {
  name: "pair_listen",
  description:
    "Have pair notify this Codex session when a pair message for codex arrives, so you can end your turn instead of polling. Run `pair register` in your shell first. Takes no arguments.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

function mcpResult(request: McpRequest, watches: Map<string, Watch>): unknown {
  switch (request.method) {
    case "initialize": {
      const { version } = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as { version: string };
      return {
        protocolVersion: request.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "pair", version },
      };
    }
    case "ping":
      return {};
    case "tools/list":
      return { tools: [LISTEN_TOOL] };
    case "tools/call": {
      if (request.params?.name !== LISTEN_TOOL.name) {
        return { content: [{ type: "text", text: `unknown tool: ${String(request.params?.name)}` }], isError: true };
      }
      try {
        return { content: [{ type: "text", text: listen(request.params._meta?.threadId, watches) }] };
      } catch (error) {
        if (!(error instanceof PairError)) {
          throw error;
        }
        return { content: [{ type: "text", text: `pair: ${error.message}` }], isError: true };
      }
    }
    default:
      return undefined;
  }
}

/** stdio MCP server. Its watches live and die with this process, which Codex ends with the session. */
async function serveMcp(): Promise<void> {
  const watches = new Map<string, Watch>();
  const reported = new Set<string>();
  const adopted = new Set<string>(); // listener records this server took over
  let recovering = false;
  let nextRecovery = 0;
  const timer = setInterval(() => {
    for (const [thread, watch] of watches) {
      tick(thread, watch, watches);
    }
    if (!recovering && Date.now() >= nextRecovery) {
      recovering = true;
      nextRecovery = Date.now() + RECOVER_MS;
      void recover(watches, adopted, reported).catch((error) => console.error(`pair: listener recovery failed: ${errorMessage(error)}`)).finally(() => { recovering = false; });
    }
  }, POLL_MS);
  const respond = (message: object): void => {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) {
      continue;
    }
    let request: McpRequest;
    try {
      request = JSON.parse(line) as McpRequest;
    } catch {
      respond({ id: null, error: { code: -32700, message: "parse error" } });
      continue;
    }
    if (request.id === undefined || request.id === null) {
      continue; // a notification, such as notifications/initialized
    }
    try {
      const result = mcpResult(request, watches);
      respond(result === undefined ? { id: request.id, error: { code: -32601, message: `method not found: ${request.method}` } } : { id: request.id, result });
    } catch (error) {
      // Report it to Codex instead of dying: a crashed server would silently stop every watch.
      respond({ id: request.id, error: { code: -32603, message: errorMessage(error) } });
    }
  }
  clearInterval(timer); // stdin closed: the session is gone, so stop notifying it
}

function describe(thread: Thread): string {
  const state = `${basename(thread.lane)}: ${openState(thread, listMessages(thread))}`;
  const lock = lockOf(thread);
  const held = lstatSync(lock, { throwIfNoEntry: false });
  return held ? `${state} · a pair send has held this lane since ${held.mtime.toISOString()}; if none is running here, delete ${lock}` : state;
}

/** Where an open thread stands, as pair status shows it. */
function openState(thread: Thread, messages: Message[]): string {
  const state = stateOf(messages);
  if (state.kind === "idle") {
    return "idle";
  }
  const turn = state.kind === "awaiting-review" ? thread.reviewer : thread.author;
  const kind = kindOf(state.last.status) === "brainstorm" ? "brainstorm " : "";
  return `${kind}${state.kind} (round ${state.last.round}, ${turn}'s turn)`;
}

const MAX_INSTRUCTION_BYTES = 1024 * 1024;

/**
 * Where an instruction file really is, through any symlinks, which must stay inside the worktree: a cloned
 * branch or an agent could otherwise point pair's writes at any file the user can write. A link within the
 * worktree, such as AGENTS.md -> CLAUDE.md, is fine. Not proof against an agent swapping paths meanwhile.
 */
function instructionPath(root: string, path: string): string {
  const missing: string[] = [];
  let at = path;
  let real: string;
  for (;;) {
    try {
      real = join(realpathSync(at), ...missing);
      break;
    } catch (error) {
      if (!isMissing(error) || dirname(at) === at) throw error;
      missing.unshift(basename(at));
      at = dirname(at);
    }
  }
  const inside = relative(realpathSync(root), real);
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new PairError(`${path} leads to ${real}, outside this worktree`);
  }
  // Inside the worktree, a link still mustn't aim pair at git's own files or at a non-instruction file such as .env.
  // Any case: on a case-insensitive file system realpath keeps the spelling it was given, such as .GIT.
  if (inside.split(sep).some((part) => part.toLowerCase() === ".git")) throw new PairError(`${path} leads to ${real}, inside .git`);
  if (!/\.md$/i.test(real)) throw new PairError(`${path} leads to ${real}, which isn't a Markdown file`);
  return real;
}

function readInstruction(root: string, path: string): string {
  return readRegularFile(instructionPath(root, path), { max: MAX_INSTRUCTION_BYTES, single: true });
}

/** A new file renamed over the old: never written through a link, and a hard link's other name keeps its content. */
function writeInstruction(root: string, path: string, text: string): void {
  if (Buffer.byteLength(text) > MAX_INSTRUCTION_BYTES) throw new PairError(`${path} would be larger than ${MAX_INSTRUCTION_BYTES} bytes, which pair refuses to read`);
  const real = instructionPath(root, path);
  mkdirSync(dirname(real), { recursive: true });
  const mode = lstatSync(real, { throwIfNoEntry: false })?.mode;
  if (mode !== undefined) accessSync(real, constants.W_OK); // a read-only file stays unwritten, as before
  const tmpPath = join(dirname(real), `.${basename(real)}.${randomBytes(6).toString("hex")}.tmp`);
  // A new file gets the umask's mode, as before; a replacement stays private until it has the old file's mode.
  writeChannelFile(tmpPath, text, constants.O_EXCL, mode === undefined ? 0o666 : 0o600);
  if (mode !== undefined) chmodSync(tmpPath, mode & 0o777);
  renameSync(tmpPath, real);
}

function instructionState(root: string, path: string, expected: string, sectionOnly = false): string {
  try {
    const text = readInstruction(root, path);
    const actual = sectionOnly ? PAIR_SECTION.exec(text)?.[0] : text;
    if (actual === undefined) {
      return "missing"; // AGENTS.md exists but has no complete pair section
    }
    if (unstamped(actual) === unstamped(expected)) {
      return "current";
    }
    // A section is pair's by its markers; a whole file only by pair's own header, stamp or a released copy's hash.
    if (!sectionOnly && !actual.startsWith("---\nname: pair\n") && !STAMP.test(actual) && !RELEASED_SKILL_SHA256.includes(createHash("sha256").update(actual).digest("hex"))) {
      return "not written by pair";
    }
    const writer = STAMP.exec(actual)?.[1];
    return writer && isNewer(writer, PACKAGE.version) ? `newer (pair ${writer})` : "stale";
  } catch (error) {
    if (isMissing(error)) {
      return "missing";
    }
    if (error instanceof PairError) return `refused: ${error.message}`;
    const reason = error instanceof Error && "code" in error ? String(error.code) : String(error);
    return `unreadable (${reason})`;
  }
}

function notificationStatus(channel: string): string[] {
  const registrations: string[] = [];
  const report = (error: unknown) => {
    if (!(error instanceof PairError)) throw error;
    registrations.push(error.message);
  };
  for (const name of registeredNamesTolerant(channel, report)) {
    try {
      const current = readRegistration(channel, name);
      if (!current) continue;
      const armed = existsSync(listenerRecordPath(channel, name, current)) ? "listener recovery armed" : NOT_LISTENING;
      registrations.push(`session ${current.thread}${name === "codex" ? "" : ` as ${name}`}, registered ${current.registeredAt}, ${armed}`);
    } catch (error) {
      report(error);
    }
  }
  if (registrations.length === 0) registrations.push("no session registered");
  let lastEvent: string | undefined;
  try {
    lastEvent = readChannelFile(join(stateDir(channel), LISTEN_LOG)).trimEnd().split("\n").at(-1);
  } catch (error) {
    if (error instanceof PairError) {
      lastEvent = error.message;
    } else if (!isMissing(error)) {
      throw error;
    }
  }
  return [...registrations.map((line) => `codex notifications: ${line}`), ...(lastEvent ? [`  last listener event: ${lastEvent}`] : [])];
}

/** Who runs a manual pair wait on this channel right now. */
function waitingStatus(channel: string): string[] {
  const waiters = liveWaiters(channel);
  return waiters.length === 0 ? ["waiting: nobody"] : waiters.map((waiter) => `waiting: ${waiter.name} since ${waiter.since} (pid ${waiter.pid})`);
}

/** `served`: another worktree's auto session serves this one, so its agents don't need pair's files here. */
/** pair status --json: the same facts as the text, for scripts; `auto.mode` is running, served, stopped or unavailable. */
async function statusJson(channel: string, root: string): Promise<string> {
  const lanes = channelAccess(channel, () => {
    const defaults = [threadFor(channel, "claude", "codex"), threadFor(channel, "codex", "claude")];
    const others = lanesOf(channel).filter((thread) => !defaults.some((each) => each.lane === thread.lane));
    return Object.fromEntries([...defaults, ...others].map((thread) => [basename(thread.lane), openState(thread, listMessages(thread))]));
  });
  return JSON.stringify({
    channel, worktree: root, version: PACKAGE.version, cliPath: CLI_PATH, nodeVersion: process.version, nodePath: process.execPath, lanes,
    lastApproval: channelAccess(channel, () => lastApproval(channel, root)) ?? null,
    instructions: {
      agents: instructionState(root, join(root, "AGENTS.md"), codexSection(), true),
      skill: instructionState(root, join(root, ".claude", "skills", "pair", "SKILL.md"), claudeSkill()),
    },
    waiting: channelAccess(channel, () => liveWaiters(channel)),
    auto: await autoState(stateDir(channel)),
  }, null, 2);
}

function status(channel: string, root: string, served = false): string {
  // The default pair's lanes always show; any other lane once it exists.
  const lanes = channelAccess(channel, () => {
    const defaults = [threadFor(channel, "claude", "codex"), threadFor(channel, "codex", "claude")];
    const others = lanesOf(channel).filter((thread) => !defaults.some((each) => each.lane === thread.lane));
    return [...defaults, ...others].map(describe);
  });
  const agents = instructionState(root, join(root, "AGENTS.md"), codexSection(), true);
  const skill = instructionState(root, join(root, ".claude", "skills", "pair", "SKILL.md"), claudeSkill());
  return [
    `channel: ${channel}`,
    `worktree: ${root}`,
    `version: ${PACKAGE.name} ${PACKAGE.version}`,
    `cli: ${CLI_PATH}`,
    `node: ${process.version} (${process.execPath})`,
    ...lanes,
    ...approvalStatus(channelAccess(channel, () => lastApproval(channel, root))),
    "instructions on disk (does not verify what running agents loaded):",
    `  AGENTS.md (pair section): ${agents}`,
    `  .claude/skills/pair/SKILL.md: ${skill}`,
    ...channelAccess(channel, () => notificationStatus(channel)),
    ...channelAccess(channel, () => waitingStatus(channel)),
    ...(served
      ? ["This worktree is served by another worktree's auto session, which gives its agents pair's rules: don't run pair init here."]
      : agents === "missing" || agents === "stale" || skill === "missing" || skill === "stale"
        ? ["Run `pair init` to refresh missing or stale instructions, then reload agent sessions."] : []),
    ...(agents.startsWith("unreadable") || skill.startsWith("unreadable")
      ? ["Check permissions on the unreadable instruction paths before refreshing them."] : []),
    ...(agents.startsWith("refused") || skill.startsWith("refused")
      ? ["pair reads and writes its instructions only as single-link regular files inside this worktree, outside .git, reached directly or through a link to a Markdown file: point the link at one, or replace it with a regular file."] : []),
    ...(agents.startsWith("newer") || skill.startsWith("newer")
      ? ["A newer pair wrote these instructions: run `pair upgrade` in your own terminal."] : []),
  ].join("\n");
}

/**
 * Rewrites instructions an older pair wrote; leaves missing, unreadable and newer ones for `pair status` to report.
 * Returns a note for after the command's output: agents read `pair wait`'s first line, with stderr merged.
 */
function refreshInstructions(root: string): string | undefined {
  try {
    const { refreshed, failed } = refreshStale(root);
    const notes = [
      refreshedNote(refreshed),
      failed.length ? `pair: couldn't refresh ${failed.join("; ")}. Run \`pair init\` in your own terminal, or restart the session with pair start, which refreshes them` : undefined,
    ].filter((note): note is string => note !== undefined);
    return notes.length ? notes.join("\n") : undefined;
  } catch (error) {
    // A read-only sandbox: message delivery must still work, so report and go on.
    const reason = errorMessage(error);
    return `pair: couldn't refresh instructions (${reason}); run \`pair init\` in your own terminal`;
  }
}

/** The stale instruction files it rewrote, and the ones it couldn't with why: each file is tried on its own. */
function refreshStale(root: string): { refreshed: string[]; failed: string[] } {
  const skillPath = join(root, ".claude", "skills", "pair", "SKILL.md");
  const agentsPath = join(root, "AGENTS.md");
  const refreshed: string[] = [];
  const failed: string[] = [];
  const attempt = (label: string, write: () => void, hint = "") => {
    try {
      write();
      refreshed.push(label);
    } catch (error) {
      failed.push(`${label}: ${errorMessage(error)}${hasCode(error, "EPERM", "EACCES", "EROFS") ? hint : ""}`);
    }
  };
  if (instructionState(root, skillPath, claudeSkill()) === "stale") {
    // A likely cause, not a certainty: Claude Code's sandbox can keep its agents' commands from writing .claude/skills.
    const hint = process.env.CLAUDECODE ? " (in Claude Code, its sandbox may not let agents write .claude/skills)" : "";
    attempt(skillPath, () => writeInstruction(root, skillPath, claudeSkill()), hint);
  }
  if (instructionState(root, agentsPath, codexSection(), true) === "stale") {
    attempt(`${agentsPath} (pair section)`, () => writeInstruction(root, agentsPath, readInstruction(root, agentsPath).replace(PAIR_SECTION, () => codexSection())));
  }
  return { refreshed, failed };
}

function refreshedNote(refreshed: string[]): string | undefined {
  return refreshed.length > 0
    ? `pair: refreshed ${refreshed.join(", ")} to pair ${PACKAGE.version}; reload agent sessions to load them`
    : undefined;
}

function unstamped(text: string): string {
  return text.replace(STAMP, "");
}

function isNewer(version: string, than: string): boolean {
  return version.localeCompare(than, "en", { numeric: true }) > 0;
}

/** Shared across Node installations. Never leave a partial answer for another CLI. */
function cacheLatest(version: string): void {
  const cache = join(stateHome(), "latest.json");
  const tmp = `${cache}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(cache), { recursive: true });
    writeFileSync(tmp, JSON.stringify({ checkedAt: Date.now(), version }), { flag: "wx", mode: 0o600 });
    renameSync(tmp, cache);
  } catch {
    // Cache failures must not turn a verified installation into a failed upgrade.
    try { rmSync(tmp, { force: true }); } catch { /* read-only state directory */ }
  }
}

// A guided start and a failed automatic upgrade can reach the notice in the same process.
let updateCheck: Promise<string | undefined> | undefined;
function latestVersion(): Promise<string | undefined> {
  return updateCheck ??= checkLatestVersion();
}

async function checkLatestVersion(): Promise<string | undefined> {
  if (process.env.PAIR_NO_UPDATE_CHECK) {
    return undefined;
  }
  const cache = join(stateHome(), "latest.json");
  try {
    const cached = JSON.parse(readFileSync(cache, "utf8"));
    // A cached update may have been withdrawn or superseded. Only reuse a quiet result.
    const age = typeof cached.checkedAt === "number" ? Date.now() - cached.checkedAt : NaN;
    if (age >= 0 && age < UPDATE_CHECK_MS && isPackageVersion(cached.version) && !isNewer(cached.version, PACKAGE.version)) {
      return cached.version;
    }
  } catch {
    // no cache yet, or a corrupt one: check again
  }
  let version: unknown;
  try {
    // ponytail: the public registry, not npm's configured one; read `npm config get registry` if mirrors matter
    const response = await fetch(`https://registry.npmjs.org/${PACKAGE.name}/latest`, {
      headers: { "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) {
      return undefined;
    }
    version = ((await response.json()) as { version?: unknown }).version;
  } catch {
    return undefined; // offline or sandboxed: the notice is best-effort
  }
  if (!isPackageVersion(version)) {
    return undefined;
  }
  cacheLatest(version);
  return version;
}

async function updateNotice(): Promise<string[]> {
  const latest = await latestVersion();
  return latest && isNewer(latest, PACKAGE.version)
    ? [`update available: ${PACKAGE.name} ${PACKAGE.version} → ${latest}. Run \`pair upgrade\` in your own terminal.`]
    : [];
}

/** Only use a single version as an install target, never an arbitrary npm specifier. */
function isPackageVersion(value: unknown): value is string {
  return typeof value === "string" && /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(value);
}

/** npm view and install can resolve @latest from different cached registry responses. */
function installPair(target: string = "latest"): number {
  const install = spawnSync("npm", ["install", "--global", "--prefer-online", `${PACKAGE.name}@${target}`], { stdio: "inherit" });
  if (install.error) {
    throw new PairError(`couldn't run npm: ${install.error.message}`);
  }
  return install.status ?? 1;
}

/** Verify npm's copy before refreshing instructions, handing off a start or reporting success. */
function verifiedInstall(expected?: string): { entry: string; version: string } {
  const globalRoot = spawnSync("npm", ["root", "--global"], { encoding: "utf8" });
  if (globalRoot.status !== 0 || !isAbsolute(globalRoot.stdout.trim())) {
    throw new PairError("couldn't verify the install: `npm root --global` failed");
  }
  const root = join(globalRoot.stdout.trim(), PACKAGE.name);
  const manifest = join(root, "package.json");
  let found: unknown;
  try {
    found = (JSON.parse(readFileSync(manifest, "utf8")) as { version?: unknown }).version;
  } catch (error) {
    throw new PairError(`couldn't verify ${manifest}: ${errorMessage(error)}`);
  }
  if (!isPackageVersion(found) || !isNewer(found, PACKAGE.version) || (expected && found !== expected)) {
    const wanted = expected ? `${PACKAGE.name}@${expected}` : `${PACKAGE.name} newer than ${PACKAGE.version}`;
    const actual = typeof found === "string" ? found : "no version";
    throw new PairError(`expected ${wanted}, found ${actual} in ${manifest}. Check \`npm root --global\` and your Node version`);
  }
  cacheLatest(found);
  return { entry: join(root, "dist", "pair.js"), version: found };
}

/**
 * PAIR_AUTO_UPGRADE: a start first installs a newer pair from npm, then hands the same command to it and
 * returns its exit status. Undefined when there is nothing newer, or the install failed and this pair starts.
 */
async function upgradeFirst(argv: string[]): Promise<number | undefined> {
  const latest = await latestVersion();
  if (!latest || !isNewer(latest, PACKAGE.version)) {
    return undefined;
  }
  console.error(`pair: PAIR_AUTO_UPGRADE: installing ${PACKAGE.name}@latest (public npm: ${latest}, running: ${PACKAGE.version})`);
  let installed: string;
  try {
    // npm's configured registry may differ from the public registry used for notices.
    const status = installPair();
    if (status !== 0) {
      throw new PairError(`npm install exited ${status}`);
    }
    installed = verifiedInstall().entry;
  } catch (error) {
    console.error(`pair: couldn't upgrade (${errorMessage(error)}); starting with ${PACKAGE.version}`);
    return undefined;
  }
  const child = spawn(process.execPath, [installed, ...argv], { stdio: "inherit" });
  // Passed on, as the launcher would get them: one the terminal also sent the new pair arrives twice, and
  // its shutdown runs once.
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(name, () => { child.kill(name); });
  }
  return await new Promise<number>((resolve) => {
    child.once("error", (error) => {
      console.error(`pair: couldn't run the new pair: ${error.message}`);
      resolve(1);
    });
    child.once("exit", (code, signal) => resolve(code ?? 128 + (signal ? osConstants.signals[signal] : 0)));
  });
}

/** This install's code, as a short hash: a reinstalled build of the same version still differs. */
function pairBuild(): string {
  const hash = createHash("sha256");
  for (const dir of ["dist", "prompts"]) {
    for (const name of readdirSync(join(PACKAGE_ROOT, dir)).sort()) {
      const path = join(PACKAGE_ROOT, dir, name);
      if (statSync(path).isFile()) {
        hash.update(`${dir}/${name}\0`).update(readFileSync(path));
      }
    }
  }
  return hash.digest("hex").slice(0, 12);
}

/**
 * Auto mode already running where a start would run is refused before the start asks to confirm, except a
 * session on other pair code (an older version, or another build of this one): in a terminal, the user can
 * stop it to start with this pair. Its author then ends in its own terminal.
 */
async function replaceOtherBuild(target: string, yes: boolean, build: string): Promise<boolean> {
  const dir = stateDir(channelDir(target));
  const owner = async (): Promise<{ run?: string; pid?: number; version?: string; build?: string } | undefined> => {
    try {
      const reply = await autoCall(dir, { action: "status" });
      return reply.served ? undefined : reply.state;
    } catch {
      return undefined; // nothing runs here; a stale or unreachable socket is the start's own error to report
    }
  };
  const state = await owner();
  if (!state) {
    return false;
  }
  const running = `auto mode already runs in ${target} (owner ${state.pid})`;
  if (state.build === build) {
    throw new PairError(`${running}; run pair stop there first`);
  }
  const its = state.version ? `pair ${state.version}${state.version === PACKAGE.version ? ", another build" : ""}` : "an older pair";
  if (state.version && isNewer(state.version, PACKAGE.version)) {
    throw new PairError(`${running} with ${its}, newer than this pair ${PACKAGE.version}; run pair stop there first`);
  }
  if (yes || !process.stdin.isTTY || !process.stdout.isTTY) {
    throw new PairError(`${running} with ${its}. To move it to this pair ${PACKAGE.version}, run pair stop there, then pair start --resume`);
  }
  // No by default: Enter typed ahead, say during an upgrade's npm install, mustn't end an author.
  if (!(await confirm(`pair: ${running} with ${its}. Stop it, ending its author in its terminal, to start with this pair ${PACKAGE.version}? [y/N] `, false))) {
    throw new PairError("pair start cancelled; nothing was stopped or started");
  }
  // Only the session the user was shown: another may have taken its place while the question waited. An
  // owner that knows the run refuses a stop meant for another; an older one is checked here just before.
  if ((await owner())?.run !== state.run) {
    throw new PairError(`the auto session in ${target} changed while pair start asked; nothing was stopped or started. Run pair start again`);
  }
  console.error("pair: stopping it…");
  console.error((await stopAuto(dir, target, state.run)).split("\n").map((line) => `pair: ${line}`).join("\n"));
  return true;
}

/** Installs the latest pair, then lets the new version refresh this worktree's instructions. */
function upgrade(root: string): number {
  // npm's own answer, from the registry it installs from; if it fails, the install reports why.
  const view = spawnSync("npm", ["view", `${PACKAGE.name}@latest`, "version", "--prefer-online"], { encoding: "utf8" });
  const answer = view.status === 0 ? view.stdout.trim() : "";
  const latest = isPackageVersion(answer) ? answer : undefined;
  if (latest && !isNewer(latest, PACKAGE.version)) {
    cacheLatest(latest);
    let note: string | undefined;
    try {
      const { refreshed, failed } = refreshStale(root); // refreshing is all that is left to do, so a failure fails upgrade
      if (failed.length) {
        throw new Error(failed.join("; "));
      }
      note = refreshedNote(refreshed);
    } catch (error) {
      const reason = errorMessage(error);
      throw new PairError(`already up to date, but couldn't refresh instructions (${reason})`);
    }
    console.log(`already up to date: ${PACKAGE.name} ${PACKAGE.version}${note ? `\n${note}` : ""}`);
    return 0;
  }
  const status = installPair(latest);
  if (status !== 0) {
    return status;
  }
  const installed = verifiedInstall(latest);
  const states = [
    instructionState(root, join(root, ".claude", "skills", "pair", "SKILL.md"), claudeSkill()),
    instructionState(root, join(root, "AGENTS.md"), codexSection(), true),
  ];
  if (states.some((state) => state !== "missing")) {
    const init = spawnSync(process.execPath, [installed.entry, "init"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
    if (init.error || init.status !== 0) {
      throw new PairError(`installed, but the new \`pair init\` failed${init.error ? `: ${init.error.message}` : ""}; run it yourself`);
    }
    // Only what it did to the files: the sandbox and `codex mcp add` setup it also prints is already done.
    console.log(init.stdout.split("\n").filter((line) => /^(?:wrote|kept|refused): /.test(line)).join("\n"));
  }
  console.log(
    `upgraded: ${PACKAGE.name} ${PACKAGE.version} → ${installed.version}. Restart Claude Code and Codex sessions to load it; other worktrees refresh on their next pair send or wait.`,
  );
  return 0;
}

interface ArchivedThread {
  id: string;
  finishedAt: number; // directory mtime: when its last message landed
  dir: string;
  laneName: string;
  outcome: ThreadStatus;
  thread: Thread;
  worktree?: string; // another worktree of the repository, for history only
}

/** Finished threads, most recently finished first. Entries that aren't archived threads are ignored. */
function listArchived(channel: string): ArchivedThread[] {
  realDirectory(channel);
  const archiveDir = realDirectory(join(channel, "archive")); // prune deletes what this lists
  return readdirOrEmpty(archiveDir)
    .filter((entry) => entry.isDirectory())
    .flatMap((entry): ArchivedThread[] => {
      const match = ARCHIVED_THREAD.exec(entry.name);
      if (!match) {
        return [];
      }
      const [, id, author, reviewer, outcome] = match;
      if (author === reviewer) {
        return [];
      }
      const thread = threadFor(channel, author, reviewer);
      const dir = join(archiveDir, entry.name);
      const stats = statSync(dir, { throwIfNoEntry: false });
      if (!stats) {
        return []; // removed by a concurrent clean
      }
      const laneName = `${author}-to-${reviewer}`;
      return [{ id, finishedAt: stats.mtimeMs, dir, laneName, outcome: outcome as ThreadStatus, thread }];
    })
    .sort((a, b) => b.finishedAt - a.finishedAt || b.id.localeCompare(a.id));
}

/** Undefined when `pair clean` removed the thread after the archive was listed. */
function readArchived(entry: ArchivedThread): Message[] | undefined {
  try {
    return readThread(entry.dir, entry.thread);
  } catch (error) {
    if (isMissing(error)) {
      return undefined;
    }
    throw error;
  }
}

function requestSummary(messages: Message[]): string {
  const first = messages[0]?.body.split("\n").map((line) => line.trim()).find((line) => line && !line.startsWith("#")) ?? "";
  return first.length > 72 ? `${first.slice(0, 71)}…` : first;
}

/** The repository's other existing worktrees, canonical and without `root`; none outside git. */
function otherWorktrees(root: string): string[] {
  let listing: string;
  try {
    listing = execFileSync("git", ["worktree", "list", "--porcelain", "-z"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return [];
  }
  const roots = new Set<string>();
  for (const field of listing.split("\0")) {
    if (!field.startsWith("worktree ")) continue;
    try { roots.add(realpathSync(field.slice("worktree ".length))); } catch { /* removed since */ }
  }
  roots.delete(root);
  return [...roots];
}

/**
 * Archived threads plus a finished thread still in its lane: an auto author's own pair wait leaves the
 * verdict there for its managed send, or the next request, to archive. A lane pair can't read is skipped.
 */
function finishedThreads(channel: string): ArchivedThread[] {
  const live = lanesOf(channel).flatMap((thread): ArchivedThread[] => {
    try {
      const state = stateOf(listMessages(thread));
      if (state.kind !== "closed") return [];
      const dir = dirname(state.last.file);
      const stats = statSync(dir, { throwIfNoEntry: false });
      return stats ? [{ id: basename(dir), finishedAt: stats.mtimeMs, dir, laneName: basename(thread.lane), outcome: state.last.status as ThreadStatus, thread }] : [];
    } catch { return []; }
  });
  return [...listArchived(channel), ...live].sort((a, b) => b.finishedAt - a.finishedAt || b.id.localeCompare(a.id));
}

/**
 * Finished threads of this worktree and, read-only, of the repository's other worktrees, whose
 * channels are found as an agent there would, with this process's PAIR_HOME. Another worktree's
 * unreadable channel is skipped with a warning; this worktree's errors stand as before.
 */
function repositoryArchived(channel: string, root: string, warn: (text: string) => void): ArchivedThread[] {
  const others = otherWorktrees(root).flatMap((worktree) => {
    try { return finishedThreads(channelDir(worktree)).map((entry) => ({ ...entry, worktree })); }
    catch (error) { warn(`skipped the finished threads of ${worktree}: ${errorMessage(error)}`); return []; }
  });
  return [...finishedThreads(channel), ...others].sort((a, b) => b.finishedAt - a.finishedAt || b.id.localeCompare(a.id));
}

function history(channel: string, root: string, query: string | undefined, warn: (text: string) => void): string {
  const archived = repositoryArchived(channel, root, warn);
  const where = (entry: ArchivedThread) => entry.worktree ? `  [${entry.worktree}]` : "";
  if (query === undefined) {
    if (archived.length === 0) {
      return "no finished threads yet";
    }
    return archived
      .flatMap((entry) => {
        let messages: Message[] | undefined;
        try { messages = readArchived(entry); }
        catch (error) {
          if (!entry.worktree) throw error;
          warn(`skipped finished thread ${entry.id} of ${entry.worktree}: ${errorMessage(error)}`);
        }
        return messages ? [`${entry.id}  ${entry.laneName}  ${entry.outcome}  ${messages.length} messages  ${requestSummary(messages)}${where(entry)}`] : [];
      })
      .join("\n");
  }
  const matches = archived.filter((entry) => entry.id.includes(query));
  // This worktree's open threads too: pair status shows their IDs. A lane pair can't read doesn't hide the others.
  // A finished thread still in its lane is already among the matches.
  const open = lanesOf(channel).flatMap((thread) => {
    let dir: string | undefined;
    try { dir = currentThreadDir(thread); }
    catch (error) {
      warn(`skipped the open thread of ${basename(thread.lane)}: ${errorMessage(error)}`);
      return [];
    }
    return dir !== undefined && basename(dir).includes(query) && !matches.some((entry) => entry.dir === dir) ? [{ id: basename(dir), dir, thread }] : [];
  });
  if (matches.length + open.length !== 1) {
    const count = matches.length + open.length;
    const found = count === 0 ? "no thread matches" : `${count} threads match`;
    const listed = [...open.map((each) => `\n  ${each.id}  (open)`), ...matches.map((entry) => `\n  ${entry.id}${where(entry)}`)];
    throw new PairError(`${found} "${query}"${listed.join("")}`);
  }
  if (open[0]) {
    const { id, dir, thread } = open[0];
    let messages: Message[];
    try { messages = readThread(dir, thread); }
    catch (error) {
      if (isMissing(error)) throw new PairError(`thread ${id} finished while reading it; run pair history ${id} again`);
      throw error;
    }
    const laneName = basename(thread.lane);
    const transcript = messages.map((message) => `${messageHeader(message, laneName)}\n${message.body.trimEnd()}`);
    return [`== thread ${id} · ${laneName} · open: ${openState(thread, messages)} ==`, ...transcript].join("\n\n");
  }
  const [entry] = matches;
  // An access error names the sandbox root of the channel it happened in, not this worktree's.
  const messages = entry.worktree ? channelAccess(channelDir(entry.worktree), () => readArchived(entry)) : readArchived(entry);
  if (!messages) {
    throw new PairError(`finished thread ${entry.id} was removed while reading it`);
  }
  const transcript = messages.map((message) => `${messageHeader(message, entry.laneName)}\n${message.body.trimEnd()}`);
  const worktree = entry.worktree ? ` · worktree ${entry.worktree}` : "";
  return [`== thread ${entry.id} · ${entry.laneName} · ${entry.outcome}${worktree} ==`, ...transcript].join("\n\n");
}

function clean(channel: string, keepValue: string | undefined): string {
  if (keepValue === undefined) {
    throw new PairError("clean needs --keep N, the number of newest finished threads to keep");
  }
  const keep = parseKeep(keepValue, "--keep");
  return `removed ${prune(channel, keep)} finished thread(s), kept up to ${keep}`;
}

/** Back up whole lanes so reset also repairs legacy, corrupt, and partially written requests. */
function reset(channel: string, root: string, author: Agent | undefined, dryRun: boolean): string {
  const lanes = lanesOf(channel, true)
    .filter((thread) => author === undefined || thread.author === author)
    .flatMap((thread) => {
      const { lane } = thread;
      const stat = lstatSync(lane, { throwIfNoEntry: false });
      if (!stat || (stat.isDirectory() && readdirSync(lane).length === 0)) return [];
      let label = `${basename(lane)}: ${stat.isSymbolicLink() ? "symlink" : "unparseable"}`;
      if (stat.isDirectory()) {
        try { label = describe(thread); } catch { /* backup must still work for malformed requests */ }
      }
      return [{ lane, label }];
    });
  if (lanes.length === 0) return `nothing to reset in ${root}`;
  if (dryRun) return [
    `would reset in ${root}:`,
    ...lanes.map(({ label }) => `  ${label}`),
    `would preserve their contents under ${join(channel, "resets")}; no files changed`,
  ].join("\n");

  const resetRoot = join(channel, "resets");
  const stat = lstatSync(resetRoot, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new PairError(`refusing to write reset backups through a non-directory or symlink: ${resetRoot}`);
  const backup = join(resetRoot, newThreadId());
  mkdirSync(backup, { recursive: true });
  const moved: string[] = [];
  try {
    writeFileSync(join(backup, "reset.json"), `${JSON.stringify({ resetAt: new Date().toISOString(), worktree: root, plannedLanes: lanes.map(({ lane }) => basename(lane)) }, null, 2)}\n`);
    for (const { lane } of lanes) {
      renameSync(lane, join(backup, basename(lane)));
      moved.push(basename(lane));
    }
  } catch (error) {
    const failure = channelError(channel, error);
    throw new PairError(`reset failed${moved.length ? ` after moving ${moved.join(", ")}` : ""}; any moved requests are preserved at ${backup}: ${errorMessage(failure)}`);
  }
  return [
    ...lanes.map(({ label }) => `reset: ${label}`),
    `saved pending requests: ${backup}`,
    "Archived history and source files are unchanged. Restart manual agents before sending a fresh request.",
  ].join("\n");
}

function renderPrompt(agent: Backend): string {
  const template = readFileSync(join(PACKAGE_ROOT, "prompts", "pair.md"), "utf8");
  const cli = agent === "claude" ? "Claude Code" : "Codex";
  return template.replaceAll("{{AGENT}}", agent).replaceAll("{{PARTNER}}", partnerOf(agent)).replaceAll("{{CLI}}", cli);
}

/** The reviewer's section of the instructions, for managed prompts: a served worktree may not have the files. */
function reviewerRules(agent: Backend): string {
  const text = renderPrompt(agent);
  const start = text.indexOf("## Review for ");
  if (start < 0) throw new PairError("prompts/pair.md has no reviewer section");
  return text.slice(start);
}

function claudeSkill(): string {
  const header = `---\nname: pair\ndescription: Request a code review from codex after finishing a task, brainstorm a design with codex, or act as codex's reviewer ("be my reviewer", "listen"), via the pair CLI.\n---\n\n`;
  return `${header}<!-- pair ${PACKAGE.version} -->\n${renderPrompt("claude")}`;
}

function codexSection(): string {
  return `<!-- pair:start -->\n<!-- pair ${PACKAGE.version} -->\n${renderPrompt("codex").trimEnd()}\n<!-- pair:end -->\n`;
}

function init(channel: string, root: string): string {
  channelAccess(channel, () => mkdirSync(channel, { recursive: true }));
  recordWorktree(channel, root);

  // Current files keep their stamp too: a newer pair may have written the same text.
  const kept = (state: string): string | undefined =>
    state === "current" ? " (current)" : state.startsWith("newer") ? " (a newer pair wrote it; run `pair upgrade`, or delete it to downgrade)"
      : state === "not written by pair" ? " (not written by pair; delete it to let pair init write it)" : undefined;
  const done: string[] = [];
  const skillDir = join(root, ".claude", "skills", "pair");
  const skillPath = join(skillDir, "SKILL.md");
  const skillState = instructionState(root, skillPath, claudeSkill());
  const skillKept = kept(skillState);
  if (skillKept) {
    done.push(`kept: ${skillPath}${skillKept}`);
  } else if (skillState.startsWith("refused")) {
    done.push(`refused: ${skillPath} (${skillState.slice("refused: ".length)})`);
  } else {
    writeInstruction(root, skillPath, claudeSkill());
    done.push(`wrote: ${skillPath}`);
  }

  const agentsPath = join(root, "AGENTS.md");
  const section = codexSection();
  const agentsState = instructionState(root, agentsPath, section, true);
  const agentsKept = kept(agentsState);
  if (agentsKept) {
    done.push(`kept: ${agentsPath} (pair section)${agentsKept}`);
  } else if (agentsState.startsWith("refused")) {
    done.push(`refused: ${agentsPath} (${agentsState.slice("refused: ".length)})`);
  } else {
    let existing = "";
    try { existing = readInstruction(root, agentsPath); } catch (error) { if (!isMissing(error)) throw error; }
    const updated = PAIR_SECTION.test(existing) ? existing.replace(PAIR_SECTION, () => section) : `${existing}${existing ? "\n" : ""}${section}`;
    writeInstruction(root, agentsPath, updated);
    done.push(`wrote: ${agentsPath} (pair section)`);
  }

  return [
    `channel: ${channel}`,
    ...done,
    "",
    sandboxConfig(channel),
    "",
    ...autoModeNote(channel),
    "To let pair wake Codex when a message arrives, instead of Codex polling, register pair's MCP server once:",
    `  ${mcpAddCommand(root)}`,
  ].join("\n");
}

/** init's job is the instruction files, so a bad socket setting, which only matters to pair start, is reported, not fatal. */
function autoModeNote(channel: string): string[] {
  if (process.platform === "win32") {
    return [];
  }
  try {
    return [`Auto mode: pair start adds sandbox.network.allowUnixSockets for ${autoSocketPath(stateDir(channel))} to the Claude sessions it starts, and nowhere else. No persistent socket setting is needed.`, ""];
  } catch (error) {
    return [`Auto mode is unavailable until this is fixed: ${errorMessage(error)}`, ""];
  }
}

/** Codex starts MCP servers with only HOME, PATH and a few more, so the command carries what `pair mcp` reads. */
function mcpAddCommand(root: string): string {
  const stateHome = process.env.XDG_STATE_HOME;
  const env = [
    ...(process.env.PAIR_HOME ? [`PAIR_HOME=${pairHome(root)}`] : []),
    ...(stateHome && isAbsolute(stateHome) ? [`XDG_STATE_HOME=${resolve(stateHome)}`] : []),
    `PAIR_CODEX=${findCodex(root) ?? "<absolute path of codex>"}`,
  ];
  const flags = env.map((entry) => `--env ${shellQuote(entry)}`).join(" ");
  return `codex mcp add ${flags} pair -- ${shellQuote(join(PACKAGE_ROOT, "dist", "pair.js"))} mcp`;
}

/**
 * `init` appends its section after exactly one added line ending. When the last section ends the file,
 * drop it with that one line ending, so the user's text ends exactly as before, final newline or not.
 */
function withoutAppendedSection(text: string): string {
  const end = text.lastIndexOf("<!-- pair:end -->");
  if (end === -1 || text.slice(end + "<!-- pair:end -->".length).trim() !== "") {
    return text;
  }
  const start = text.lastIndexOf("<!-- pair:start -->", end);
  return start === -1 ? text : text.slice(0, start).replace(/\r?\n$/, "");
}

/** Single-quoted for sh: the channel name comes from the worktree's name, which may hold `$(…)`. */
function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/** A path relative to the worktree, or undefined if it leads outside. */
function insideWorktree(root: string, path: string): string | undefined {
  const inside = relative(realpathSync(root), path);
  return inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside) ? undefined : inside;
}

/**
 * Git's index copy of a file in this worktree, which git status compares the file with. Undefined if git doesn't
 * track it, or this isn't a repository, or git is missing. Raw bytes as staged: no filters or textconv.
 */
function indexCopy(root: string, path: string): string | undefined {
  const inside = insideWorktree(root, path);
  if (inside === undefined) {
    return undefined;
  }
  try {
    return execFileSync("git", ["cat-file", "blob", `:${inside.split(sep).join("/")}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
}

/**
 * A skill pair wrote, perhaps edited since: stamped since 0.4.0, or exactly as 0.1.x wrote it. Not one that only
 * has pair's name. ponytail: 0.2.0 to 0.3.1 wrote neither, so theirs isn't recognized; add their hashes if that matters.
 */
function pairWroteSkill(text: string): boolean {
  return STAMP.test(text) || RELEASED_SKILL_SHA256.includes(createHash("sha256").update(text).digest("hex"));
}

/** The directory entry a path names, through linked parent directories: what deleting it removes. */
function entryPath(path: string): string {
  return join(realpathSync(dirname(path)), basename(path));
}

/**
 * Undoes `init` in this worktree. Every version so far wrote the same two paths and section markers,
 * so this also cleans up after older versions. History and global setup are only reported.
 */
function uninit(channel: string, root: string, purge: boolean): string {
  const removed: string[] = [];
  const notes: string[] = [];
  // Files whose index copy holds pair's instructions, which uninit removed: git status shows that removal.
  // Named as git sees them: the entry deleted, or the file rewritten through a link.
  const tracked: string[] = [];

  const skillDir = join(root, ".claude", "skills", "pair");
  const skillPath = join(skillDir, "SKILL.md");
  // Read like init writes: a path leading outside the worktree, or not a regular file, is left alone.
  const readOrNote = (path: string): string | undefined => {
    try { return readInstruction(root, path); }
    catch (error) {
      if (isMissing(error)) return undefined;
      notes.push(`kept: ${path} (${errorMessage(error)})`); // a refused path, a link loop, a file where a directory goes
      return undefined;
    }
  };
  const skill = readOrNote(skillPath);
  if (skill !== undefined) {
    if (unstamped(skill) === unstamped(claudeSkill()) || RELEASED_SKILL_SHA256.includes(createHash("sha256").update(skill).digest("hex"))) {
      const entry = entryPath(skillPath); // before the directories go
      if (pairWroteSkill(indexCopy(root, entry) ?? "")) tracked.push(entry); // git has pair's skill, not just a file at its path
      rmSync(skillPath);
      removed.push(skillPath);
      // Drop the directories init created, up to the first one that holds something else.
      for (const dir of [skillDir, dirname(skillDir), dirname(dirname(skillDir))]) {
        try {
          rmdirSync(dir);
        } catch {
          break; // not empty: someone else's files live there
        }
      }
    } else {
      notes.push(`kept: ${skillPath} (it isn't a file pair init wrote, so it may hold your changes; delete it yourself if not)`);
    }
  }

  const agentsPath = join(root, "AGENTS.md");
  const agents = readOrNote(agentsPath) ?? "";
  if (PAIR_SECTION.test(agents)) {
    const rest = withoutAppendedSection(agents).replace(PAIR_SECTIONS, "");
    // Through a link such as AGENTS.md -> CLAUDE.md, a rewrite changes the file linked to; a deletion, the link.
    const entry = rest.trim() === "" ? entryPath(agentsPath) : instructionPath(root, agentsPath);
    if (PAIR_SECTION.test(indexCopy(root, entry) ?? "")) tracked.push(entry);
    if (rest.trim() === "") {
      rmSync(agentsPath);
      removed.push(`${agentsPath} (it held only the pair section)`);
    } else {
      writeInstruction(root, agentsPath, rest);
      removed.push(`the pair section of ${agentsPath}`);
    }
  }
  if (tracked.length > 0) {
    const names = tracked.map((path) => insideWorktree(root, path) ?? path).join(" and ");
    notes.push(
      // Only what git shows: the committed copy has pair's marks, but may be partly or wholly the user's own text.
      `Git tracks ${names}, so git status shows changes to them after uninit. Check the diff and stage only the changes you mean to commit. `
        + "To put pair back, run `pair init`.",
    );
  }

  // A symlinked channel is never entered, only unlinked by --purge.
  const linked = lstatSync(channel, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
  if (linked) notes.push(`kept: registrations behind ${channel}, a symlink; pair doesn't follow it`);
  const registrations = linked ? [] : channelAccess(channel, () => registeredNamesTolerant(channel, (error) => notes.push(`kept: ${errorMessage(error)}; remove it by hand`)));
  if (registrations.length > 0) {
    channelAccess(channel, () => { for (const name of registrations) rmSync(registrationPath(channel, name), { force: true }); });
    removed.push(registrations.length === 1 ? "the codex session registration, so pair stops notifying it" : `the ${registrations.length} codex session registrations, so pair stops notifying them`);
  }

  // lstat, not exists: a symlink whose target is gone is still there to delete, and would break the next init.
  const history = [channel, stateDir(channel)].filter((dir) => {
    try { lstatSync(dir); return true; } catch { return false; }
  });
  if (purge) {
    channelAccess(channel, () => { for (const dir of history) rmSync(dir, { recursive: true, force: true }); }, false); // unlinks a link itself
    removed.push(...history.map((dir) => dir === channel ? `${dir} (the channel: message history)` : `${dir} (auto mode's state: the resume record and log)`));
  } else if (history.length > 0) {
    notes.push(`kept: message history. To delete it: pair uninit --purge, or rm -rf ${history.map(shellQuote).join(" ")}`);
  }
  notes.push(
    "If no repo uses pair anymore: run `codex mcp remove pair`, then `npm uninstall -g claude-codex-pair`, and remove the pair home from the sandbox settings `pair init` printed.",
  );
  const summary = removed.length > 0 ? removed.map((item) => `removed: ${item}`) : [`nothing from pair init found in ${root}`];
  return [...summary, ...notes].join("\n");
}

/** A channel, or auto mode's state for one, whose worktree pair knows from a record. */
interface RecordedChannel {
  name: string;
  worktree: string;
}

const CHANNEL_NAME = /^[\s\S]+-[0-9a-f]{8}$/;

/** Where prune records a worktree it's deleting, until both its directories are gone: in the state home, beside them. */
function pruneMarker(state: string): string {
  return join(dirname(state), ".pruning", basename(state));
}

/** A directory itself, not a link to one: a record behind a link doesn't count. */
function isRealDirectory(path: string): boolean {
  try { return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false; } catch { return false; }
}

/** Every control byte escaped, newlines too: a crafted name or path can't fake another entry or drive the terminal. */
function oneLine(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/**
 * The worktree a channel served, from any record of it: an unfinished prune's, the channel's own, auto mode's state,
 * a Codex registration or a reset. Agents can write the channel, so a path counts only if it still hashes to the channel's name.
 */
function recordedWorktree(name: string, channel: string, state: string): string | undefined {
  const read = (path: string): string | undefined => { try { return readRegularFile(path, { max: 64 * 1024 }); } catch { return undefined; } };
  const files = (dir: string): string[] => {
    if (!isRealDirectory(dir)) return [];
    try { return readdirSync(dir).map((entry) => join(dir, entry)); } catch { return []; }
  };
  const field = (text: string | undefined): string | undefined => {
    try {
      const value = text === undefined ? undefined : (JSON.parse(text) as { worktree?: unknown } | null)?.worktree;
      return typeof value === "string" ? value : undefined;
    } catch { return undefined; }
  };
  const own = isRealDirectory(channel);
  const records = [
    ...(isRealDirectory(dirname(pruneMarker(state))) ? [pruneMarker(state)] : []),
    ...(isRealDirectory(state) ? [join(state, "auto.json"), join(state, "author.json")] : []),
    ...(own ? [join(channel, SESSION_FILE), ...files(join(channel, "sessions")), ...files(join(channel, "resets")).filter(isRealDirectory).map((dir) => join(dir, "reset.json"))] : []),
  ];
  const recorded = own ? read(join(channel, WORKTREE_FILE)) : undefined;
  return [recorded?.endsWith("\n") ? recorded.slice(0, -1) : recorded, ...records.map((path) => field(read(path)))]
    .find((path) => path !== undefined && isAbsolute(path) && channelName(path) === name);
}

/** Only a missing path is gone: one pair can't stat (permissions, say) may still be there. */
function isGone(path: string): boolean {
  try { return lstatSync(path, { throwIfNoEntry: false }) === undefined; } catch { return false; }
}

/**
 * Whether a shell-style pattern matches a whole name: * any run of characters, ? any one, everything else literal.
 * By code point, so ? takes a whole emoji; the last-star backtrack keeps it O(pattern × name), whatever the stars.
 */
function globMatches(glob: string, name: string): boolean {
  const pattern = Array.from(glob);
  const text = Array.from(name);
  let at = 0;
  let star = -1;
  let resume = 0;
  for (let index = 0; index < text.length;) {
    if (at < pattern.length && pattern[at] === "*") {
      star = at++;
      resume = index;
    } else if (at < pattern.length && (pattern[at] === "?" || pattern[at] === text[index])) {
      at++;
      index++;
    } else if (star >= 0) {
      at = star + 1;
      index = ++resume;
    } else {
      return false;
    }
  }
  while (pattern[at] === "*") {
    at++;
  }
  return at === pattern.length;
}

/**
 * pair prune: delete the channels and auto state of worktrees that no longer exist, under this PAIR_HOME; with
 * patterns, only those whose name matches one.
 */
async function pruneRemoved(home: string, patterns: string[], dryRun: boolean, yes: boolean): Promise<string> {
  const named = (dir: string, isEntry: (entry: Dirent) => boolean): string[] => readdirOrEmpty(dir)
    .filter((entry) => isEntry(entry) && CHANNEL_NAME.test(entry.name)).map((entry) => entry.name);
  const markers = dirname(pruneMarker(join(stateHome(), "x")));
  const names = new Set([...named(home, (entry) => entry.isDirectory()), ...named(stateHome(), (entry) => entry.isDirectory()),
    ...(isRealDirectory(markers) ? named(markers, (entry) => entry.isFile()) : [])]);
  const selected = [...names].filter((name) => patterns.length === 0 || patterns.some((pattern) => globMatches(pattern, name)));
  if (selected.length === 0 && patterns.length > 0) return `no channel matches ${patterns.map((pattern) => oneLine(shellQuote(pattern))).join(" ")}`;
  const gone: RecordedChannel[] = [];
  const unknown: string[] = [];
  for (const name of selected.sort()) {
    const worktree = recordedWorktree(name, join(home, name), join(stateHome(), name));
    if (worktree === undefined) unknown.push(name);
    else if (isGone(worktree)) gone.push({ name, worktree });
  }
  const unknownNote = unknown.length === 0 ? [] : [
    `kept ${unknown.length} whose worktree pair doesn't know (they predate its record); check them by name:`,
    ...unknown.map((name) => `  ${oneLine(name)}`),
  ];
  if (gone.length === 0) return ["no channel belongs to a removed worktree", ...unknownNote].join("\n");
  const list = [`${gone.length} belong to worktrees that no longer exist:`, ...gone.map(({ name, worktree }) => `  ${oneLine(name)} (was ${oneLine(worktree)})`)];
  if (dryRun) return [...list, ...unknownNote].join("\n");
  if (!yes) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new PairError([...list, "Pass --yes to delete them without asking."].join("\n"));
    console.log(list.join("\n"));
    if (!(await confirm("Delete their message history and auto mode state? [y/N] ", false))) return "nothing deleted";
  }
  const results: string[] = [];
  for (const { name, worktree } of gone) {
    const channel = join(home, name);
    const state = stateDir(channel);
    let stateRemoved = false;
    try {
      // The lock refuses while an auto session still runs there or serves it.
      await withAutoStopped(state, () => {
        // Checked again under the lock: the worktree may be back since the list, say while the question was open.
        if (recordedWorktree(name, channel, state) !== worktree || !isGone(worktree)) throw new PairError("its worktree is back, or its record changed");
        // A record outside both targets, where agents can't write, until both are gone: whatever a failure leaves,
        // the next prune finds. Each target goes whole, so a link swapped in for one is unlinked, never followed.
        const marker = pruneMarker(state);
        mkdirSync(dirname(marker), { recursive: true, mode: 0o700 });
        writeChannelFile(marker, JSON.stringify({ worktree }), constants.O_TRUNC);
        const hadState = !isGone(state);
        rmSync(state, { recursive: true, force: true });
        stateRemoved = hadState;
        rmSync(channel, { recursive: true, force: true });
        rmSync(marker, { force: true });
      }, "prune");
      results.push(`removed: ${oneLine(name)} (was ${oneLine(worktree)})`);
    } catch (error) {
      results.push(`kept: ${oneLine(name)}${stateRemoved ? " (its auto state was removed)" : ""}: ${oneLine(errorMessage(error))}`);
    }
  }
  return [...results, ...unknownNote].join("\n");
}

interface OsProcess {
  pid: number;
  ppid: number;
  started: string;
  command: string;
}

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ [\d:]+ \d{4})\s+(.*)$/; // lstart is always 5 fields
// node itself runs the script, so a wrapper whose command line mentions it (`zsh -c "… pair.js wait"`) doesn't match
const PAIR_PROCESS = /^(?:\S*\/)?node(?: -\S+)* \S*\/(?:bin\/pair|dist\/pair\.js) ((?:mcp|wait|start|_auto-guardian)\b.*)$/;
const SHELL = /^(?:\S*\/)?(?:zsh|bash|sh|dash|fish)(?: |$)/;

function listProcesses(): OsProcess[] {
  let out: string;
  try {
    out = execFileSync("ps", ["-axo", "pid=,ppid=,lstart=,command="], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  } catch (error) {
    throw new PairError(`can't list processes (${errorMessage(error)}); agent sandboxes often block ps, so run pair ps in your own terminal`);
  }
  return out.split("\n").flatMap((line) => {
    const match = PS_LINE.exec(line);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), started: match[3], command: match[4] }] : [];
  });
}

/** Working directories by pid: /proc on Linux, lsof elsewhere. Unknown ones are left out. */
function workingDirs(pids: number[]): Map<number, string> {
  const dirs = new Map<number, string>();
  if (existsSync("/proc/self/cwd")) {
    for (const pid of pids) {
      try {
        dirs.set(pid, realpathSync(`/proc/${pid}/cwd`));
      } catch {
        // gone, or not ours
      }
    }
    return dirs;
  }
  let out = "";
  try {
    out = execFileSync("lsof", ["-w", "-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (error) {
    // lsof exits 1 when one of the pids is gone, but still prints the rest
    out = error instanceof Error && "stdout" in error ? String(error.stdout) : "";
  }
  let pid = 0;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1));
    } else if (line.startsWith("n")) {
      dirs.set(pid, line.slice(1));
    }
  }
  return dirs;
}

/** A short name for what started a pair process; `pair ps -v` shows the full command. */
function hostName(command: string): string {
  if (command.includes("/ChatGPT.app/")) {
    return "ChatGPT app";
  }
  const daemon = /\/app-server-daemon\/releases\/(\d[\w.]*?)-/.exec(command);
  if (daemon) {
    return `Codex CLI ${daemon[1]}`;
  }
  const [argv0 = "", ...args] = command.split(" ");
  const name = basename(argv0);
  if (name === "claude") {
    const worktree = /--worktree (\S+)/.exec(command)?.[1];
    const session = /--resume ([0-9a-f]{8})/.exec(command)?.[1];
    const hint = worktree ? `worktree ${worktree}` : session ? `resume ${session}` : args.includes("--resume") ? "resume" : "";
    return hint ? `Claude Code (${hint})` : "Claude Code";
  }
  return name === "codex" ? "Codex CLI" : name;
}

function age(started: string): string {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(started).getTime()) / 60_000));
  if (minutes < 60) {
    return `${minutes}m`;
  }
  return minutes < 24 * 60 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / (24 * 60))}d`;
}

/** `~` for home, and only the last four parts of a long path. */
function shortPath(path: string): string {
  const home = homedir();
  const tilde = path === home || path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
  const parts = tilde.split(sep);
  return tilde.length > 40 && parts.length > 5 ? [parts[0], "…", ...parts.slice(-4)].join(sep) : tilde;
}

/**
 * The worktree's registered Codex session and when pair last woke it, or undefined. It reads with this shell's
 * PAIR_HOME and XDG_STATE_HOME, which may not be the agents', so it only reports what it finds, never an absence.
 */
function codexLine(root: string): string | undefined {
  const channel = channelDir(root);
  try {
    const registration = readRegistration(channel);
    if (!registration) {
      return undefined;
    }
    const mine = ` notified ${registration.thread} about `; // not a note to an earlier session
    const log = join(stateDir(channel), LISTEN_LOG);
    const notified = existsSync(log) ? readChannelFile(log).trimEnd().split("\n").findLast((line) => line.includes(mine)) : undefined;
    const id = registration.thread.slice(0, 8);
    return notified ? `registered ${id} · last note ${age(notified.split(" ")[0])} ago` : `registered ${id}`;
  } catch (error) {
    return errorMessage(error);
  }
}

interface PairProcess extends OsProcess {
  kind: "mcp" | "wait" | "start" | "guardian";
  host: OsProcess | undefined;
}

/** Pair listeners, waits, auto launchers and guardians on this machine, grouped by worktree. */
async function ps(verbose: boolean): Promise<string> {
  const all = listProcesses();
  const byPid = new Map(all.map((proc) => [proc.pid, proc]));
  const ours: PairProcess[] = all.flatMap((proc) => {
    const match = PAIR_PROCESS.exec(proc.command);
    if (!match) {
      return [];
    }
    let host = byPid.get(proc.ppid);
    while (host && SHELL.test(host.command)) {
      host = byPid.get(host.ppid); // an agent runs pair wait through a shell; show the agent
    }
    const command = match[1].split(" ")[0];
    const kind = command === "_auto-guardian" ? "guardian" : command as PairProcess["kind"];
    return [{ ...proc, kind, host }];
  });
  if (ours.length === 0) {
    return "no pair mcp, wait, start or guardian is running";
  }
  const dirs = workingDirs(ours.map((proc) => proc.pid));
  const groups = new Map<string, { root: string | undefined; procs: PairProcess[] }>();
  for (const proc of ours) {
    const dir = dirs.get(proc.pid) ?? "?";
    const top = dir === "?" ? undefined : gitPath("--show-toplevel", dir);
    const root = top ? realpathOrSelf(top) : undefined;
    const key = root ?? dir;
    const group = groups.get(key) ?? { root, procs: [] };
    group.procs.push(proc);
    groups.set(key, group);
  }
  const blocks = [...groups].sort(([a, x], [b, y]) => Number(!x.root) - Number(!y.root) || a.localeCompare(b));
  return (await Promise.all(blocks
    .map(async ([path, { root, procs }]) => {
      const name = root ? basename(root) : path !== "?" && !existsSync(path) ? "(deleted)" : "(no worktree)";
      const lines = [`${name}  ${shortPath(path)}`];
      const codex = root ? codexLine(root) : undefined;
      if (codex) {
        lines.push(`  codex   ${codex}`);
      }
      if (root && procs.some((proc) => proc.kind === "start" || proc.kind === "guardian")) {
        lines.push(...(await autoStatus(stateDir(channelDir(root)), root)).map((line) => `  ${line}`));
      }
      procs.sort((a, b) => a.kind.localeCompare(b.kind) || a.pid - b.pid);
      for (const proc of procs) {
        const host = proc.host ? hostName(proc.host.command) : `⚠ parent gone (${proc.ppid})`;
        lines.push(`  ${proc.kind.padEnd(6)}  ${String(proc.pid).padEnd(6)} ${age(proc.started).padEnd(4)} ${host}`);
        if (verbose && proc.host) {
          lines.push(`          started by ${proc.host.pid}: ${proc.host.command}`);
        }
      }
      return lines.join("\n");
    })))
    .join("\n\n");
}

function readBody(source: string | undefined): string {
  if (!source) {
    throw new PairError("send needs a message file, or - for stdin");
  }
  if (source !== "-" && !existsSync(source)) {
    throw new PairError(`message file not found: ${source}`);
  }
  const body = readFileSync(source === "-" ? 0 : source, "utf8");
  if (!body.trim()) {
    throw new PairError("message body is empty");
  }
  return body;
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], what: string): T {
  if (!value || !allowed.includes(value as T)) {
    throw new PairError(`${what} must be one of: ${allowed.join(", ")}${value ? ` (got "${value}")` : ""}`);
  }
  return value as T;
}

const USAGE = `usage:
  pair start [AUTHOR_CLI [REVIEWER_CLI]] [--as NAME] [--reviewer NAME] [--worktree NAME] [--resume]
             [--reviewer-model MODEL] [--reviewer-effort LEVEL] [advanced options] [-- AUTHOR_ARGS...]
  pair stop                                           (stop this worktree's auto session and its managed agents)
  pair brief                                          (the auto author's first command: its instructions for this launch)
  pair reviewer [--reviewer-model MODEL|default] [--reviewer-effort LEVEL|default] [--thread current|ID]
                                                      (change a running auto session's reviewer, without a restart)
  pair send <request|review|response> --as NAME [--to NAME] [--brainstorm] [--evidence] [--verdict approve|changes|continue|complete] <file|->
  pair test <command>                                 (run a check and record its result, for pair send --evidence)
  pair wait --as NAME [--timeout seconds]             (prints "no message … yet" on timeout)
  pair status [--json]
  pair history [thread-id]                            (list finished threads, or show any thread)
  pair diff [thread-id] [--stat] [--full] [-- PATH...]  (what changed since the last review, or since the last approval)
  pair clean --keep N                                 (delete all but the N newest finished threads)
  pair reset [--as NAME] [--dry-run]                  (back up pending lanes; --as selects their author, default: all)
  pair init
  pair upgrade                                        (install the latest pair from npm, then refresh this worktree)
  pair uninit [--purge]                               (undo pair init here; --purge also deletes history)
  pair prune [PATTERN...] [--dry-run] [--yes]         (delete the channels of worktrees that no longer exist)
  pair register | unregister [--as NAME]              (in Codex's shell: let pair_listen notify this session)
  pair mcp                                            (stdio MCP server for Codex, providing pair_listen)
  pair ps [-v]                                        (running pair processes, including auto owners, by worktree; -v: full commands)
  pair help [command]                                 (this list, or one command's options; same as pair <command> --help)`;

const HELP = `${USAGE}

environment:
  PAIR_HOME              root directory for channels (default ~/.pair)
  PAIR_AGENT             your participant name: the default for --as (pair start: only without CLIs)
  PAIR_PARTNER           whom a new request goes to without --to (default: claude's or codex's partner)
  PAIR_MAX_ROUNDS        review rounds before a thread is escalated, or a new brainstorm's turns (default 3)
  PAIR_KEEP              finished threads to keep: a number, or all (default 100)
  PAIR_NO_SNAPSHOT       any value: send doesn't record the files of a review round, so pair diff can't compare them
  PAIR_NO_UPDATE_CHECK   any value turns off automatic npm version checks
  PAIR_AUTO_UPGRADE      any value: pair start installs a newer pair from npm first, then runs with it (not with PAIR_NO_UPDATE_CHECK)
  PAIR_BELL              any value: pair start rings the terminal bell when a review round finishes
  PAIR_AUTO_SOCKET_DIR   private absolute directory for auto-mode sockets (default /tmp/pair-auto-<uid>)`;

const AS_OPTION = "  --as NAME                    the participant running the command (default: $PAIR_AGENT)";

const REGISTER_HELP = `usage: pair register [--as NAME] | pair unregister [--as NAME]

Run by Codex in its own shell. register records this Codex session as participant NAME (default
codex) so the pair_listen tool from pair mcp wakes it when a message for NAME arrives. One session
is one participant. unregister stops the notifications; run it before pair start in this worktree.`;

const COMMAND_HELP: Record<string, string> = {
  start: `usage: pair start [AUTHOR_CLI [REVIEWER_CLI]] [options] [-- AUTHOR_ARGS...]

Auto mode (macOS and Linux). Opens the author interactively; each review request starts the
reviewer for one round, and the review comes back inline to the author's pair send. Run it in your
own terminal, outside Claude or Codex. It prints what it will run and waits for Enter, and runs
pair init first if pair's instructions are missing.

Each CLI is claude or codex; the reviewer's defaults to the other one. Each participant is named
after its CLI unless you name it; a reviewer that would get the author's name is <cli>_reviewer.
Without CLIs, as before 0.10, --as claude|codex (default: $PAIR_AGENT) also picks the author's CLI.
Otherwise, in a terminal, pair start asks whether to resume the recorded conversation (if any, with
its session's settings), else for the CLIs, where to run, and the reviewer's model and effort, and
shows the command it runs.

  pair start claude                                   claude, reviewed by codex
  pair start codex                                    codex, reviewed by claude
  pair start claude claude                            claude, reviewed by claude_reviewer
  pair start claude claude --as alice --reviewer bob  alice, reviewed by bob, both on Claude
  pair start codex --worktree feature/login --resume

options:
  --as NAME                    the author's participant name
  --reviewer NAME              the reviewer's participant name
  --worktree NAME              run in the git worktree ../<repo>-NAME, created on branch NAME (new
                               from HEAD, or tracking a remote NAME) on the first run
  --resume                     resume the conversation pair last recorded for the session's checkout
  --reviewer-model MODEL       the reviewer's model (default: its CLI's)
  --reviewer-effort LEVEL      the reviewer's reasoning effort, such as high (default: its CLI's).
                               pair reviewer changes the model and effort while the session runs.
  -- AUTHOR_ARGS...            options for the interactive claude or codex, such as --model, or the
                               conversation to continue: claude --resume ID or --continue, codex
                               resume ID (first). Only options from an allowlist are accepted.

advanced options:
  -y, --yes                    start without waiting for Enter
  --reviewer-args="ARGS"       more reviewer options from an allowlist, split on spaces (use =)
  --handoff turn|records       continue the last author's task without the question: turn asks that
                               conversation for a handoff first (one headless turn, shown, with its
                               tokens); records gives the new author pair's records only
  --serve-worktrees            also review subagents in other worktrees of this repository
  --reviewers N                review rounds at once with --serve-worktrees (default 1, max 8)
  --claude PATH, --codex PATH  absolute path of each CLI (default: the first on PATH)
  --timeout SECONDS            limit for each review round, not counting sleep (default 1800,
                               max 86400); pair reviewer --timeout changes it later
  --max-reviews N              reviewer launches allowed this run, retries and served worktrees
                               included (default 0: no limit); pair reviewer --max-reviews
                               changes it later
  --grace SECONDS              wait between terminating and killing a process (default 2, max 30)

When another author worked here last (Codex before a Claude start, or the other way round), pair
start shows it, its open threads and whether the checkout changed since, and asks whether to continue
its task: Y first asks that conversation for a handoff note, in one headless turn with no tools and
nothing saved, shown here with the tokens it used; r continues from pair's records (the transcript,
the checkout and the threads); n starts without continuing. A failed turn falls back to the records.

README, Auto mode, has the details. From another terminal in the session's worktree, pair status and
pair ps -v show it, and pair stop stops it.`,
  brief: `usage: pair brief

Run by the author of an auto session as its first command in each launch, as its launch message
says. It reports the author's conversation to pair, so pair stop and a later author can find it, and
prints this launch's instructions: for Codex the pair author rules, and for both any earlier
author's task to continue. A managed reviewer and other sessions can't run it.`,
  reviewer: `usage: pair reviewer [--reviewer-model MODEL|default] [--reviewer-effort LEVEL|default] [--thread current|ID]
       pair reviewer [--timeout SECONDS] [--max-reviews N]

Change the reviewer settings of this worktree's running auto session without restarting it. Run it
in your own terminal; the author and its reviewer can't. A thread keeps the settings it had at its
first review round, so by default the change applies to new threads only. pair status shows both.

options:
  --reviewer-model MODEL       the reviewer CLI's model ID or alias; default: that CLI's default
  --reviewer-effort LEVEL      reviewer reasoning effort, such as high; default: the CLI's
  --thread current|ID          change only the pending thread whose last review round failed, for
                               example over a mistyped model. Its next round starts a new reviewer
                               conversation, which reads the thread so far; the author's pair wait
                               retries it. Refused while a round runs.
  --timeout SECONDS            each review round's limit, not counting sleep (max 86400). It
                               applies from the next round, a failed thread's retry included.
  --max-reviews N              reviewer launches allowed this run, retries and served worktrees
                               included; 0 removes the limit. pair wait then retries a review
                               the limit stopped.

  pair reviewer --reviewer-model gpt-6.1-sol
  pair reviewer --timeout 3600
  pair reviewer --max-reviews 20
  pair reviewer --thread current --reviewer-model gpt-6.1-sol --reviewer-effort default`,
  stop: `usage: pair stop

Stop this worktree's auto session (pair start): the author, its managed reviewers, and their tools.
When pair knows the author's conversation ID, it prints a command that starts the session again in
this worktree and resumes that conversation; pair start --resume does the same with new options.
If Codex still has the conversation open elsewhere, close it there before resuming.`,
  send: `usage: pair send <request|review|response> --as NAME [--to NAME] [--brainstorm] [--evidence] [--verdict VERDICT] <FILE|->

Send a message on this worktree's channel. The body is read from FILE, or from stdin with -.
NAME is a participant: claude and codex are the defaults, any lowercase name (letters, digits, _)
works. --to names the partner: for a request, else PAIR_PARTNER, else claude's or codex's default
partner; for a review or response, the participant whose message pair wait delivered (its == next:
line names it), required except between claude and codex.
  request    as the author, open a review thread (fails while your previous thread is still open)
  review     as the reviewer, reply to the waiting request or response; needs --verdict
  response   as the author, answer a review: what you fixed, rejected or deferred, and why

options:
${AS_OPTION}
  --to NAME                    the partner the message goes to (see above)
  --brainstorm                 with request: open a brainstorm instead of a review
  --evidence                   with request or response: attach the latest pair test result of each
                               command run on the checkout as it is now (see pair help test)
  --verdict <approve|changes>  required for review; approve closes the thread
  --verdict <continue|complete>
                               the same in a brainstorm; complete closes it with a summary

A thread is escalated when changes are still requested after PAIR_MAX_ROUNDS rounds (default 3).
A brainstorm gets PAIR_MAX_ROUNDS turns from the reviewer, fixed when it opens, and the last one
must complete it. In auto mode, request and response wait for the managed reply and print it.`,
  test: `usage: pair test <command>

Run a check, such as a build or tests, and record its result so pair send --evidence can attach it.
The command runs through the platform shell in this directory, as you'd type it. Pass it as one
quoted argument, as in pair test 'npm test -- --grep x'. Its output is shown as usual and pair test
exits with its status. That's the status the shell returns, so don't pipe the check or add
|| true: for 'npm test | tail -5', it's tail's.

pair records the command, its directory, exit status and time, and a fingerprint of the files Git
shows: HEAD, plus every changed or untracked file that isn't ignored. A send with --evidence
attaches, per command and directory, the latest run that started from the checkout as it is now, so
change a file and the earlier runs no longer count. A message carries at most 10, runs that don't
count as a pass first. When the reviewer's pair wait delivers the message, pair marks its header
with evidence, shows the runs under it, before the message, checks the checkout again and says
whether it still matches. It checks the files, not the results, which the author reports: evidence
saves re-running checks between partners that trust each other, and doesn't prove them.

Not covered: ignored files (such as build output and dependencies), changes Git doesn't show (line
endings it normalizes, modes with core.fileMode off, filtered files), the toolchain and the sandbox.
Without a commit, with a submodule, or with assume-unchanged or skip-worktree files, pair runs the
command but can't record it. The command is copied into
the thread when attached: don't put secrets in it.`,
  wait: `usage: pair wait --as NAME [--timeout SECONDS]

Wait until a message for --as arrives in any of its lanes (replies it owes as an author first, then
reviews, oldest first), print it with what to do next, and exit. On timeout it prints
"pair: no message for <agent> yet." and exits 0. In auto mode, the author's wait retries a failed
review round.

options:
${AS_OPTION}
  --timeout SECONDS            give up after this long (default ${DEFAULT_WAIT_SECONDS})`,
  status: `usage: pair status [--json]

Show this worktree's channel, the CLI and Node versions and paths, each lane's state, whether the instruction
files on disk are current, whether the checkout still has the files of the last approval, the Codex
notification registration, and auto mode, including the running round and the last finished one. It
doesn't modify the worktree or the channel. --json
prints the lanes, instruction states and the auto session's own state as JSON, for scripts.`,
  history: `usage: pair history [THREAD]

With no argument, list finished threads, newest first. With THREAD (any unique part of a thread
id), print that thread's messages, including a thread still open in this worktree. It covers this worktree and the repository's other existing
worktrees (git worktree list), whose threads are marked with their path; their channels are found
with this shell's PAIR_HOME.`,
  diff: `usage: pair diff [THREAD] [--stat] [--full] [-- PATH...]

Show what changed around a review, as a diff. While a message waits for review: from the files sent
in the previous round to the ones sent now, or in round 1 from the last commit, so changes already
committed aren't in it. While the author owes a response, and after an approval: from the files last
sent to the checkout now. THREAD is any unique part of a thread id in this worktree; without it,
pair takes the open review, else the latest approval.

A diff over 32 KiB, about 8,000 tokens, isn't printed: pair lists its files instead, the first 200 of
them. Name some after --, or pass --full.

Each pair send request and pair send response of a review records the files Git shows: the last
commit, plus every changed or untracked file that isn't ignored. The copy stays in the thread, and
pair keeps it for open threads and the latest approval only. It isn't taken without a commit, with a
submodule, with assume-unchanged or skip-worktree files, when a changed file needs a Git filter
such as LFS, or when the changes are too large; the message is still sent.

options:
  --stat                       list the files with their line counts instead
  --full                       lift both limits, up to 4 MiB
  -- PATH...                   only these files or directories, relative to the worktree's root`,
  clean: `usage: pair clean --keep N

Delete all but the N newest finished threads. Pair also does this whenever a thread finishes,
keeping PAIR_KEEP threads (default 100).`,
  reset: `usage: pair reset [--as NAME] [--dry-run]

Clear stale pending requests by moving whole lanes into a timestamped backup under the channel's
resets/ directory, and print its path. Source files and finished history are left alone. Stop
manual agent sessions first; it refuses while auto mode owns the worktree (run pair stop).

options:
  --as NAME                    reset only the lanes this participant authored (default: every lane)
  --dry-run                    show the lanes it would reset without changing anything`,
  init: `usage: pair init

Set up this worktree: create its channel and write the agent instructions (the pair section of
AGENTS.md and .claude/skills/pair/SKILL.md), then print the sandbox and codex mcp add setup.
Rerun it to refresh stale instructions; it keeps files that a newer pair wrote.`,
  upgrade: `usage: pair upgrade

Run in your own terminal. If npm has a newer version, install it globally, then refresh this
worktree's instructions. Restart Claude Code and Codex afterwards.`,
  uninit: `usage: pair uninit [--purge]

Undo pair init in this worktree: remove the pair section of AGENTS.md, the pair skill (unless you
changed it), and the Codex session registration. Message history is kept.

  --purge   also delete this worktree's channel (message history) and auto mode's state (the
            resume record and log). Refused while an auto session runs here or serves this
            worktree; stop any agents waiting on the channel first.`,
  prune: `usage: pair prune [PATTERN...] [--dry-run] [--yes]

Delete the channel (message history) and auto mode's state of each worktree that no longer exists,
for worktrees removed without pair uninit --purge. Run it anywhere; it covers this shell's PAIR_HOME.
Pair records a channel's worktree when init or send runs there; it lists older channels it can't
place, for you to check by name. A worktree on an unmounted volume also looks removed, so read the
list first. It asks before deleting, and keeps a channel while an auto session runs in or serves
its worktree.

With PATTERNs, it covers only the channels whose name matches one: * matches any run of
characters and ? any one, as in the shell. Quote them so the shell doesn't expand them, e.g.
pair prune 'acq-mono-at-18*'. A pattern never selects a channel prune can't place.

options:
  --dry-run                    list them without deleting anything
  -y, --yes                    delete without asking (needed when stdin isn't a terminal)`,
  help: HELP,
  register: REGISTER_HELP,
  unregister: REGISTER_HELP,
  mcp: `usage: pair mcp

The stdio MCP server that gives Codex the pair_listen tool. Codex starts it; add it with the
codex mcp add command that pair init prints.`,
  ps: `usage: pair ps [-v]

List running pair processes by worktree, including auto launchers and guardians.

options:
  -v, --verbose                show full command lines`,
};

const OPTIONS = { as: { type: "string" }, verdict: { type: "string" }, brainstorm: { type: "boolean" }, timeout: { type: "string" }, keep: { type: "string" }, verbose: { type: "boolean", short: "v" }, claude: { type: "string" }, codex: { type: "string" }, grace: { type: "string" }, help: { type: "boolean", short: "h" }, "reviewer-model": { type: "string" }, "reviewer-effort": { type: "string" }, "reviewer-args": { type: "string" }, worktree: { type: "string" }, thread: { type: "string" }, "dry-run": { type: "boolean" }, yes: { type: "boolean", short: "y" }, resume: { type: "boolean" }, purge: { type: "boolean" }, "serve-worktrees": { type: "boolean" }, reviewers: { type: "string" }, to: { type: "string" }, reviewer: { type: "string" }, json: { type: "boolean" }, "max-reviews": { type: "string" }, evidence: { type: "boolean" }, handoff: { type: "string" }, stat: { type: "boolean" }, full: { type: "boolean" } } as const;

async function main(argv: string[]): Promise<number> {
  const { values, positionals, tokens } = parseArgs({
    args: argv,
    allowPositionals: true,
    tokens: true,
    options: OPTIONS,
  });
  const [command, ...rest] = positionals;
  const terminator = tokens.find((token) => token.kind === "option-terminator");
  const passthrough = terminator ? argv.slice(terminator.index + 1) : [];
  if (values.help || command === "help") {
    const topic = command === "help" ? rest[0] : command;
    if (topic && !Object.hasOwn(COMMAND_HELP, topic)) {
      throw new PairError(`unknown command "${topic}"; run pair help for the list`);
    }
    console.log(topic ? COMMAND_HELP[topic] : HELP);
    return 0;
  }
  if (values["dry-run"] && command !== "reset" && command !== "prune") throw new PairError("--dry-run is only supported by pair reset and pair prune");
  if (values.purge && command !== "uninit") throw new PairError("--purge is only supported by pair uninit");
  if (values.yes && command !== "start" && command !== "prune") throw new PairError("--yes is only supported by pair start and pair prune");
  if (values.resume && command !== "start") throw new PairError("--resume is only supported by pair start");
  if (values.worktree !== undefined && command !== "start") {
    throw new PairError("--worktree is only supported by pair start");
  }
  if ((values["serve-worktrees"] || values.reviewers !== undefined) && command !== "start") {
    throw new PairError("--serve-worktrees and --reviewers are only supported by pair start");
  }
  if (values.thread !== undefined && command !== "reviewer") {
    throw new PairError("--thread is only supported by pair reviewer");
  }
  if (values.brainstorm && (command !== "send" || rest[0] !== "request")) {
    throw new PairError("--brainstorm is only supported by pair send request");
  }
  if (values.evidence && (command !== "send" || (rest[0] !== "request" && rest[0] !== "response"))) {
    throw new PairError("--evidence is only supported by pair send request and pair send response");
  }
  if (values["max-reviews"] !== undefined && command !== "start" && command !== "reviewer") {
    throw new PairError("--max-reviews is only supported by pair start and pair reviewer");
  }
  if (values.json && command !== "status") {
    throw new PairError("--json is only supported by pair status");
  }
  if (values.stat && command !== "diff") {
    throw new PairError("--stat is only supported by pair diff");
  }
  if (values.full && command !== "diff") {
    throw new PairError("--full is only supported by pair diff");
  }
  if (values.to !== undefined && command !== "send") {
    throw new PairError("--to is only supported by pair send");
  }
  if (values.reviewer !== undefined && command !== "start") {
    throw new PairError("--reviewer is only supported by pair start");
  }
  if (values.handoff !== undefined && (command !== "start" || !["turn", "records"].includes(values.handoff))) {
    throw new PairError(command === "start" ? `--handoff must be turn or records (got "${values.handoff}")` : "--handoff is only supported by pair start");
  }
  const root = worktreeRoot();
  const channel = channelDir(root);
  const named = (value: string | undefined, what: string): Agent => {
    if (!value || !NAME.test(value)) {
      throw new PairError(`${what} must be a participant name: a lowercase letter, then up to 31 lowercase letters, digits or _${value ? ` (got "${value}")` : ""}`);
    }
    return value;
  };
  const agent = (): Agent => named(values.as ?? process.env.PAIR_AGENT, "--as (or PAIR_AGENT)");
  const managedReviewer = process.env.PAIR_AUTO_ROLE === "reviewer";
  if (managedReviewer && !REVIEWER_COMMANDS.includes(command)) {
    throw new PairError(`a managed reviewer may only run pair ${REVIEWER_COMMANDS.join(", ")}`);
  }
  // A subagent's worktree served by its parent's session (or any author command outside that session's root).
  const owner = process.env.PAIR_AUTO_ROLE === "author" && process.env.PAIR_AUTO_OWNER ? process.env.PAIR_AUTO_OWNER : stateDir(channel);
  const servedChild = owner !== stateDir(channel);
  // Refreshing rewrites files in the worktree, which a reviewer must not modify, nor a served subagent's checkout.
  const refreshNote = REFRESHING_COMMANDS.includes(command) && !managedReviewer && !servedChild ? refreshInstructions(root) : undefined;
  // A managed author (and its subagents) works only in its session's lane, <author>-to-<reviewer>.
  const sessionLane = (me: Agent): Thread | undefined => {
    if (process.env.PAIR_AUTO_ROLE !== "author") return undefined;
    const partner = process.env.PAIR_PARTNER || defaultPartner(me);
    if (partner === undefined) return undefined;
    // From the environment, so checked like --to: a lane name never leaves the channel or pairs a participant with itself.
    if (named(partner, "PAIR_PARTNER") === me) throw new PairError(`PAIR_PARTNER names ${me} itself; a participant can't pair with itself`);
    return threadFor(channel, me, partner);
  };
  // Whom a send goes to. A new request may use the configured partner; a reply goes only where --to says,
  // or for the default pair to the default partner, so it can't land in another lane.
  const partnerFor = (me: Agent, type: MessageType): Agent => {
    const fixed = managedReviewer ? assignedLane(channel)?.author : sessionLane(me)?.reviewer;
    if (process.env.PAIR_AUTO_ROLE) {
      if (fixed === undefined) throw new PairError("this auto session has no lane for this message");
      if (values.to !== undefined && values.to !== fixed) throw new PairError(`this auto session's messages go to ${fixed}, not ${values.to}`);
      return fixed;
    }
    const given = values.to ?? (type === "request" ? process.env.PAIR_PARTNER || undefined : undefined) ?? defaultPartner(me);
    if (given === undefined) {
      throw new PairError(type === "request"
        ? "pass --to NAME, or set PAIR_PARTNER, to say whom the request goes to"
        : "pass --to with the participant whose message you're answering; the == next: line of pair wait names it");
    }
    const partner = named(given, "--to");
    if (partner === me) throw new PairError("a participant can't pair with itself");
    return partner;
  };
  const managedReview = async (me: Agent): Promise<boolean> => {
    if (process.env.PAIR_AUTO_ROLE !== "author" || !process.env.PAIR_AUTO_RUN) return false;
    const thread = sessionLane(me);
    if (!thread) return false;
    const state = channelAccess(channel, () => stateOf(listMessages(thread)));
    if (state.kind !== "awaiting-review") return false;
    try {
      // The author's own conversation ID, which its CLI sets for the commands it runs; the owner records it for pair stop.
      // A served subagent never reports one: the session's resume record is its root author's.
      const cli = process.env.PAIR_AUTO_CLI || me; // an older owner sets no PAIR_AUTO_CLI; its author is named after its CLI
      const author = servedChild ? undefined : cli === "claude" ? process.env.CLAUDE_CODE_SESSION_ID : process.env.CODEX_THREAD_ID;
      await autoCall(owner, { action: "review", run: process.env.PAIR_AUTO_RUN, file: state.last.file, root, author }, 24 * 60 * 60 * 1000);
    } catch (error) {
      if (hasCode(error, "EPERM", "EACCES")) {
        throw new PairError(`managed review cannot connect to ${autoSocketPath(owner)}. Claude needs sandbox.network.allowUnixSockets for this exact socket. pair start supplies it to Claude through --settings; check managed sandbox policy if access is still denied. The request remains on disk.`);
      }
      throw new PairError(`managed review failed: ${errorMessage(error)}. The request remains on disk.`);
    }
    return true;
  };
  try {
    switch (command) {
      case "_auto-guardian":
        await runGuardian();
        return 0;
      case "_claude-session": {
        // SessionStart supplies the new ID on stdin. Never send the hook payload or print
        // a brief into Claude's context. A disabled hook or a stopped owner is harmless.
        const { PAIR_AUTO_ROLE, PAIR_AUTO_CLI, PAIR_AUTO_RUN } = process.env;
        if (PAIR_AUTO_ROLE !== "author" || PAIR_AUTO_CLI !== "claude" || !PAIR_AUTO_RUN || servedChild) {
          return 0;
        }
        try {
          const event = JSON.parse(readFileSync(0, "utf8"));
          if (event.hook_event_name === "SessionStart" && (event.source === "clear" || event.source === "resume")
              && !event.agent_id && typeof event.session_id === "string") {
            await autoCall(owner, { action: "claude-session", run: PAIR_AUTO_RUN, root, author: event.session_id });
          }
        } catch { /* best effort, like the ID reported by a later brief or review */ }
        return 0;
      }
      case "start": {
        if (process.env.PAIR_AUTO_UPGRADE) {
          try { checkOwnTerminal(); } catch (error) { throw new PairError(errorMessage(error)); } // never npm install from inside an agent
          delete process.env.PAIR_AUTO_UPGRADE; // once: not again in the guided start's own run, nor in the new pair
          const status = await upgradeFirst(argv);
          if (status !== undefined) {
            return status;
          }
        }
        // pair start [AUTHOR_CLI [REVIEWER_CLI]] [--as NAME] [--reviewer NAME]: the words choose CLIs,
        // the flags names. The 0.9 form, --as claude|codex without CLIs, still names the author's CLI.
        const clis = rest.slice(0, rest.length - passthrough.length);
        if (clis.length > 2) {
          throw new PairError("pair start takes at most two CLIs, the author's and the reviewer's; put the author's own options after --");
        }
        const [authorCli, reviewerCli] = clis.map((value, index): Backend => {
          if (isBackend(value)) return value;
          throw new PairError(`${index === 0 ? "the author's" : "the reviewer's"} CLI must be claude or codex (got "${value}"); participant names go in --as and --reviewer`);
        });
        const guided = async (envName: string | undefined): Promise<string[] | undefined> => {
          try { checkOwnTerminal(); } catch (error) { throw new PairError(errorMessage(error)); }
          const facts: StartFacts = {
            installed: BACKENDS.filter((cli) => { try { executable(cli, values[cli]); return true; } catch { return false; } }),
            git: gitPath("--show-toplevel") !== undefined,
            repo: basename(root),
            checkWorktree: (name) => { planWorktree(root, name); },
            recorded: (cli, worktree) => {
              try { // the same record --resume would use, in the checkout the session would run in
                const plan = worktree === undefined ? undefined : planWorktree(root, worktree);
                if (plan?.add) return undefined;
                const target = plan ? realpathSync(plan.path) : root;
                return withRecordedSession(cli, passthrough, stateDir(channelDir(target)), target);
              } catch { return undefined; }
            },
            checkModel: (model) => checkSettings("claude", { model }),
            models: (cli) => knownModels(cli),
            efforts: EFFORTS,
          };
          const prompter = linePrompter(process.stdin, process.stdout);
          try {
            return await guideStart(prompter, facts, { worktree: values.worktree, resume: Boolean(values.resume), model: values["reviewer-model"], effort: values["reviewer-effort"] !== undefined, envName });
          } catch (error) {
            throw new PairError(errorMessage(error));
          } finally {
            prompter.close();
          }
        };
        // In a terminal, a start that doesn't name the author's CLI asks, then runs the command it shows.
        const given = values.as ?? (process.env.PAIR_AGENT || undefined);
        if (authorCli === undefined && (given === undefined || (NAME.test(given) && !isBackend(given))) && !values.yes && process.stdin.isTTY && process.stdout.isTTY) {
          const added = await guided(given === values.as ? undefined : given);
          if (!added) {
            throw new PairError("pair start cancelled; nothing was started");
          }
          const next = guidedArgv(argv, tokens.find((token) => token.kind === "positional")!.index, added, OPTIONS);
          console.error(`pair: command: pair ${next.map(shellWord).join(" ")}`);
          return await main(next);
        }
        if (authorCli === undefined && values.as === undefined && !process.env.PAIR_AGENT) {
          throw new PairError("name the author's CLI: pair start claude|codex (see pair help start)");
        }
        // With a CLI given, the author's name defaults to it, not to $PAIR_AGENT, so the command means the same in every shell.
        const authorName = authorCli !== undefined && values.as === undefined ? authorCli : agent();
        const me: Backend = authorCli ?? (isBackend(authorName) ? authorName
          : (() => { throw new PairError(`name the CLI that runs ${authorName}: pair start claude|codex --as ${authorName}`); })());
        const reviewer: Backend = reviewerCli ?? partnerOf(me);
        const defaultReviewer = reviewer === authorName ? `${reviewer}_reviewer` : reviewer;
        const reviewerName = values.reviewer !== undefined ? named(values.reviewer, "--reviewer") : defaultReviewer;
        if (reviewerName === authorName) throw new PairError("the reviewer must be a different participant from the author");
        // The restart command's pairing: the author's CLI always, then what the defaults wouldn't give back.
        const pairing = [
          me,
          ...(reviewer === partnerOf(me) ? [] : [reviewer]),
          ...(authorName === me ? [] : ["--as", authorName]),
          ...(reviewerName === defaultReviewer ? [] : ["--reviewer", reviewerName]),
        ];
        const who = (name: string, cli: Backend) => name === cli ? cli : `${name} (${cli})`;
        try {
          const timeout = positiveNumber(values.timeout ?? String(DEFAULT_REVIEW_SECONDS), "--timeout");
          const grace = positiveNumber(values.grace ?? "2", "--grace");
          if (timeout > MAX_REVIEW_SECONDS || grace > 30) throw new PairError(`--timeout must be at most ${MAX_REVIEW_SECONDS} seconds and --grace at most 30 seconds`);
          const maxLaunches = launchLimit(values["max-reviews"] ?? "0");
          const serveWorktrees = Boolean(values["serve-worktrees"]);
          if (values.reviewers !== undefined && !serveWorktrees) {
            throw new PairError("--reviewers needs --serve-worktrees: without it, only this worktree is reviewed, one round at a time");
          }
          const reviewers = values.reviewers === undefined ? 1 : Number(values.reviewers);
          if (!Number.isInteger(reviewers) || reviewers < 1 || reviewers > 8) {
            throw new PairError(`--reviewers must be a whole number from 1 to 8 (got "${values.reviewers}")`);
          }
          const choices = {
            author: me, reviewerCli: reviewer, claude: values.claude, codex: values.codex, reviewerModel: values["reviewer-model"], reviewerEffort: values["reviewer-effort"],
            authorArgs: passthrough, reviewerArgs: values["reviewer-args"]?.split(/\s+/).filter(Boolean) ?? [],
          };
          checkStart(choices);
          const plan = values.worktree === undefined ? undefined : planWorktree(root, values.worktree);
          const build = pairBuild();
          const target = plan?.add ? undefined : plan ? realpathSync(plan.path) : root;
          if (values.resume && target === undefined) {
            throw new PairError(`--resume needs an existing worktree; ${plan?.path} doesn't exist yet`);
          }
          // The author's conversation, checked before a running session is stopped for it, and read again after:
          // --resume takes the record that session keeps.
          const conversation = () => {
            if (!values.resume) {
              return { authorArgs: passthrough, recorded: undefined, session: authorSession(me, passthrough) };
            }
            const found = withRecordedSession(me, passthrough, stateDir(channelDir(target!)), target!);
            return { authorArgs: found.args, recorded: `${found.id} (resumed: the last author conversation here, recorded ${found.at})`, session: authorSession(me, found.args) };
          };
          let { authorArgs, recorded, session } = conversation();
          const replaced = target !== undefined && (await replaceOtherBuild(target, Boolean(values.yes), build));
          if (replaced) {
            ({ authorArgs, recorded, session } = conversation());
          }
          // An earlier author's task this one can continue (docs/specs/author-handoff.md §3-§4).
          const found = target === undefined ? undefined : handoffSource(stateDir(channelDir(target)), target, session);
          if (values.handoff !== undefined && !found) {
            throw new PairError(`nothing to continue: no earlier author is recorded for ${plan?.path ?? root}, other than the conversation this start resumes`);
          }
          const handoffLines = found ? (() => {
            const when = (iso: string | undefined) => {
              const at = new Date(iso ?? "");
              return Number.isNaN(at.getTime()) ? "" : `, launched ${at.toLocaleDateString("en-CA")} ${at.toTimeString().slice(0, 5)}`;
            };
            const { source, later } = found;
            const conversationOf = source.session ? `session ${source.session}${when(source.launchedAt)}` : `conversation unknown: ${source.note ?? "never reported"}`;
            return [
              `pair:   last author ${found.worked ? "that worked here" : "here"}: ${who(source.name, source.cli)} (${conversationOf}) · ${checkoutSince(source.end, fingerprint(target!), "it ended")}${source.session && !source.transcript ? " · transcript not found" : ""}`,
              ...(later ? [`pair:   later run: ${who(later.name, later.cli)} (session ${later.session}${when(later.launchedAt)}), with no work pair saw`] : []),
              ...openThreads(channelDir(target!)).map((open) => `pair:   open thread: ${describeOpenThread(open)}`),
            ];
          })() : [];
          console.error([
            `pair: start auto mode in ${plan?.path ?? root}${plan ? ` (${plan.add ? `new worktree, branch ${plan.name}` : `existing worktree, ${describeHead(plan.head ?? "")}`})` : ""}${plan?.add ? "; pair init runs there if its branch lacks the instructions" : needsInit(plan?.path ?? root) ? "; pair init runs there first" : ""}`,
            `pair:   author ${who(authorName, me)} · session ${session.kind === "resume" && recorded ? recorded : describeSession(session)}`,
            `pair:   reviewer ${who(reviewerName, reviewer)} · model ${choices.reviewerModel ?? "CLI default"} · effort ${choices.reviewerEffort ?? "CLI default"}${choices.reviewerArgs.length ? ` · args ${choices.reviewerArgs.join(" ")}` : ""}`,
            // Every setting pair reviewer can save is shown: confirming this start confirms them.
            `pair:   review time limit ${timeout}s per round · reviewer launches ${maxLaunches ? `at most ${maxLaunches}` : "no limit"}`,
            ...(serveWorktrees ? [`pair:   serves subagent worktrees · ${reviewers} reviewer${reviewers === 1 ? "" : "s"} at a time`] : []),
            ...handoffLines,
            ...(await updateNotice()).map((line) => `pair: ${line}`),
          ].join("\n"));
          const cancelled = replaced ? "pair start cancelled; the session that ran here is stopped, and pair start --resume continues its conversation" : "pair start cancelled; nothing was started";
          const interactive = !values.yes && process.stdin.isTTY && process.stdout.isTTY;
          let handoff = values.handoff as "turn" | "records" | undefined;
          if (found && handoff === undefined && interactive) {
            const name = who(found.source.name, found.source.cli);
            const saved = savedHandoff(stateDir(channelDir(target!)), found.source);
            const question = found.source.transcript
              ? ["Continue this task? [Y/n/r]",
                `  Y: ${saved ? `use the handoff ${name} wrote at ${saved.at}, without a new turn` : `first ask ${name} for a handoff (one headless turn on its conversation, shown here), then continue`}`,
                "  r: continue from pair's records only, without that turn", "  n: start without continuing", ""].join("\n")
              : "Continue this task from pair's records? [Y/n] ";
            for (;;) {
              const answer = await ask(question);
              if (answer === undefined) { throw new PairError(cancelled); }
              if (/^(|y|yes)$/i.test(answer)) {
                handoff = found.source.transcript ? "turn" : "records";
              } else if (/^r$/i.test(answer) && found.source.transcript) {
                handoff = "records";
              } else if (!/^(n|no)$/i.test(answer)) {
                continue; // anything else asks again
              }
              break;
            }
          } else if (found && handoff === undefined) {
            console.error("pair: not continuing the last author's task; pass --handoff turn or --handoff records to continue it");
          }
          // Before anything is created: a worktree, instruction files, the author record, the socket, any agent.
          if (interactive && !(await confirm("Start? [Y/n] "))) {
            throw new PairError(cancelled);
          }
          const startRoot = plan ? openWorktree(root, plan) : root;
          // The agents follow these instructions (finding, severity and verdict rules), so auto mode can't do without them.
          if (needsInit(startRoot)) {
            const wrote = init(channelDir(startRoot), startRoot).split("\n").filter((line) => /^(?:wrote|refused): |^kept: .*not written by pair/.test(line));
            console.error(wrote.map((line) => `pair: ${line}`).join("\n"));
          } else {
            // After an upgrade, the agents about to start load these files: not the previous release's.
            const refreshed = refreshInstructions(startRoot);
            if (refreshed) {
              console.error(refreshed);
            }
          }
          process.chdir(startRoot); // so pair ps groups this launcher with the worktree it runs
          const startChannel = channelDir(startRoot);
          // Its listener would wake that session for either lane, and its pair wait could take the auto author's reviews.
          const refusal = registrationRefusal(startChannel, "here");
          if (refusal) {
            throw new PairError(`${refusal} before starting auto mode`);
          }
          return await startAuto({
            ...choices, authorName, reviewerName, authorArgs, root: startRoot, channel: startChannel, stateDir: stateDir(startChannel), entry: CLI_PATH, session,
            restartOptions: pairing.concat([
              ["--claude", values.claude], ["--codex", values.codex], ["--timeout", values.timeout], ["--grace", values.grace], ["--max-reviews", values["max-reviews"]],
            ].flatMap(([name, value]) => value === undefined ? [] : [name!, value])).concat(values["reviewer-args"] === undefined ? [] : [`--reviewer-args=${values["reviewer-args"]}`])
              .concat(serveWorktrees ? ["--serve-worktrees", ...(values.reviewers === undefined ? [] : ["--reviewers", values.reviewers])] : []),
            timeoutMs: timeout * 1000,
            maxLaunches,
            version: PACKAGE.version,
            build,
            graceMs: grace * 1000,
            serveWorktrees, reviewers, reviewerRules: reviewerRules(reviewer),
            target: (laneChannel) => {
              const state = stateOf(listMessages(threadFor(laneChannel, authorName, reviewerName)));
              return state.kind === "awaiting-review"
                ? { file: state.last.file, thread: basename(dirname(state.last.file)), brainstorm: kindOf(state.last.status) === "brainstorm" }
                : undefined;
            },
            reviewed: (laneChannel, file) => {
              const messages = listMessages(threadFor(laneChannel, authorName, reviewerName));
              const index = messages.findIndex((message) => message.file === file);
              return index >= 0 && messages[index + 1]?.type === "review";
            },
            verdict: (laneChannel, file) => {
              const messages = listMessages(threadFor(laneChannel, authorName, reviewerName));
              const index = messages.findIndex((message) => message.file === file);
              const review = index >= 0 ? messages[index + 1] : undefined;
              return review?.status === "escalated" ? "escalated" : review?.verdict; // an escalation ends the thread on a changes verdict
            },
            // A served worktree's channel sits next to this one, under the same PAIR_HOME, whatever the caller's says.
            channelOf: (childRoot) => join(dirname(startChannel), basename(channelDir(childRoot))),
            stateDirOf: stateDir,
            registered: (childChannel) => registrationRefusal(childChannel, "there"),
            fingerprint,
            openThreads: () => openThreads(startChannel),
            ...(found && handoff ? { handoff: { mode: handoff, key: found.source.key } } : {}),
          });
        } catch (error) { throw new PairError(errorMessage(error)); }
      }
      case "brief": {
        // The author's first action in each launch: this launch's instructions, and its conversation reported to the owner.
        if (rest.length) { throw new PairError("pair brief takes no arguments"); }
        if (process.env.PAIR_AUTO_ROLE !== "author" || !process.env.PAIR_AUTO_RUN || servedChild) {
          throw new PairError("pair brief is for the author pair start launches, in its worktree; its launch message says when to run it");
        }
        const cli = process.env.PAIR_AUTO_CLI || process.env.PAIR_AGENT;
        const author = cli === "claude" ? process.env.CLAUDE_CODE_SESSION_ID : process.env.CODEX_THREAD_ID;
        try {
          const reply = await autoCall(owner, { action: "brief", run: process.env.PAIR_AUTO_RUN, root, author });
          if (typeof reply.file !== "string") { throw new Error(reply.error ?? "the auto owner sent no instructions"); }
          console.log(readFileSync(reply.file, "utf8"));
        } catch (error) { throw new PairError(`pair brief failed: ${errorMessage(error)}`); }
        return 0;
      }
      case "stop":
        try { console.log(await stopAuto(stateDir(channel), root)); }
        catch (error) { throw new PairError(errorMessage(error)); }
        return 0;
      case "reviewer": {
        // Workflow discipline, not a security boundary: an author shouldn't pick the reviewer that judges its work.
        if (process.env.PAIR_AUTO_ROLE) {
          throw new PairError("run pair reviewer in your own terminal; the author and its reviewer don't choose the reviewer's settings");
        }
        if (rest.length) throw new PairError("pair reviewer takes only options; see pair help reviewer");
        const setting = (value: string | undefined): string | null | undefined => value === "default" ? null : value;
        const timeoutSeconds = values.timeout === undefined ? undefined : positiveNumber(values.timeout, "--timeout");
        if (timeoutSeconds !== undefined && timeoutSeconds > MAX_REVIEW_SECONDS) throw new PairError(`--timeout must be at most ${MAX_REVIEW_SECONDS} seconds`);
        const maxLaunches = values["max-reviews"] === undefined ? undefined : launchLimit(values["max-reviews"]);
        const change = { model: setting(values["reviewer-model"]), effort: setting(values["reviewer-effort"]), thread: values.thread, timeoutSeconds, maxLaunches };
        if (change.model === undefined && change.effort === undefined && timeoutSeconds === undefined && maxLaunches === undefined) {
          throw new PairError("pass --reviewer-model or --reviewer-effort (a value, or default), --timeout or --max-reviews; pair status shows the current settings");
        }
        try { console.log(await setReviewer(stateDir(channel), change, root)); }
        catch (error) { throw new PairError(errorMessage(error)); }
        return 0;
      }
      case "send": {
        autoKeep(); // reject a bad PAIR_KEEP before touching any thread
        const type = oneOf(rest[0], MESSAGE_TYPES, "message type");
        const verdict = values.verdict === undefined ? undefined : oneOf(values.verdict, VERDICTS, "--verdict");
        const me = agent();
        if (process.env.PAIR_AUTO_ROLE && me !== process.env.PAIR_AGENT) throw new PairError(`this auto session runs you as ${process.env.PAIR_AGENT}: pass --as ${process.env.PAIR_AGENT}`);
        if (managedReviewer && (me !== process.env.PAIR_AGENT || type !== "review")) {
          throw new PairError("a managed reviewer may only send its own review verdict");
        }
        const body = readBody(rest[1]);
        const partner = partnerFor(me, type);
        // Judged before sending: a waiter here may take the request and leave at once.
        const misdirected = type === "request" && !process.env.PAIR_AUTO_ROLE ? elsewhereWarning(root, channel, partner) : undefined;
        const unwoken = process.env.PAIR_AUTO_ROLE ? undefined : unwokenWarning(channel, partner);
        const attach = values.evidence ? channelAccess(channel, () => evidenceToAttach(channel, root)) : undefined;
        const notes: string[] = [];
        console.log(`sent: ${channelAccess(channel, () => send(channel, me, partner, type, body, verdict, values.brainstorm, attach?.evidence, captureForSend(root, (reason) => notes.push(reason))))}`);
        for (const reason of notes) {
          console.error(forTerminal(`pair: note: sent without a copy of the files, so pair diff can't show this round: ${oneLine(reason)}`, process.stderr));
        }
        if (attach?.evidence.kind === "records") {
          const count = attach.evidence.records.length;
          const left = attach.omitted ? ` (${attach.omitted} more left out: a message carries at most ${EVIDENCE_ROWS}, runs that don't count as a pass first)` : "";
          console.log(`attached: evidence from ${count} pair test ${count === 1 ? "run" : "runs"}${left}`);
        }
        recordWorktree(channel, root);
        if (misdirected) console.error(forTerminal(misdirected, process.stderr));
        if (unwoken) console.error(forTerminal(unwoken, process.stderr));
        if (type !== "review" && await managedReview(me) && !(await wait(channel, root, me, 1, sessionLane(me)))) {
          throw new PairError("the managed review finished, but another pair wait already took it; run pair history to read it");
        }
        return 0;
      }
      case "test":
        // One shell command string: joining separate arguments would lose their boundaries and quoting.
        if (rest.length !== 1 || rest[0].trim() === "") {
          throw new PairError("pair test takes the command as one quoted argument, as in pair test 'npm test -- --grep x'");
        }
        return testAndRecord(channel, root, rest[0]);
      case "wait": {
        autoKeep(); // reject a bad PAIR_KEEP before touching any thread
        const me = agent();
        if (process.env.PAIR_AUTO_ROLE && me !== process.env.PAIR_AGENT) throw new PairError(`this auto session runs you as ${process.env.PAIR_AGENT}: pass --as ${process.env.PAIR_AGENT}`);
        const timeout = positiveNumber(values.timeout ?? String(DEFAULT_WAIT_SECONDS), "--timeout");
        await managedReview(me); // explicit retry after a failed managed round
        // An auto author's replies come back with its pair send. An extra wait doesn't idle, and it leaves a final
        // verdict in the lane for that send (or the next request) to archive, so it can't take the send's reply.
        const autoAuthor = process.env.PAIR_AUTO_ROLE === "author" && Boolean(process.env.PAIR_AUTO_RUN);
        // Only manual waits listen for a partner; auto mode delivers its rounds itself.
        const unmark = process.env.PAIR_AUTO_ROLE ? () => {} : markWaiting(channel, me);
        let delivered: boolean;
        try {
          delivered = await wait(channel, root, me, autoAuthor ? 0 : timeout, sessionLane(me), !autoAuthor);
        } finally {
          unmark();
        }
        if (!delivered) {
          if (autoAuthor) {
            console.log(`pair: no message for ${me} yet. In auto mode pair send returns the review itself; pair wait only retries a failed review.`);
            return 0;
          }
          // Exit 0: a timeout is routine, and agent UIs show any non-zero exit as a failure. No "run it
          // again" here: whether to wait again differs by agent (Codex must not poll), so the prompt says.
          console.log(`pair: no message for ${me} yet.`);
        }
        return 0;
      }
      case "status": {
        if (values.json) {
          console.log(await statusJson(channel, root));
          return 0;
        }
        const auto = await autoStatus(stateDir(channel), root);
        const served = auto[0]?.startsWith("auto mode: served by the session in ") ?? false;
        console.log(forTerminal([status(channel, root, served), ...auto, ...(await updateNotice())].join("\n")));
        return 0;
      }
      case "history":
        console.log(forTerminal(channelAccess(channel, () => history(channel, root, rest[0], (text) => console.error(forTerminal(`pair: warning: ${text}`, process.stderr))))));
        return 0;
      case "diff": {
        const threads = rest.slice(0, rest.length - passthrough.length);
        if (threads.length > 1) {
          throw new PairError("pair diff takes one thread; put paths after --, as in pair diff -- src");
        }
        const scope = managedReviewer ? assignedLane(channel) : process.env.PAIR_AUTO_ROLE === "author" ? sessionLane(agent()) : undefined;
        console.log(forTerminal(diffThread(channel, root, { query: threads[0], scope, stat: values.stat ?? false, full: values.full ?? false, paths: passthrough })));
        return 0;
      }
      case "clean":
        console.log(channelAccess(channel, () => clean(channel, values.keep)));
        return 0;
      case "prune":
        console.log(forTerminal(await pruneRemoved(pairHome(root), rest, values["dry-run"] ?? false, values.yes ?? false)));
        return 0;
      case "reset": {
        if (rest.length) throw new PairError("reset accepts no positional arguments; use --as NAME to select the lanes NAME authored");
        const author = values.as === undefined ? undefined : named(values.as, "--as");
        const operation = () => channelAccess(channel, () => reset(channel, root, author, values["dry-run"] ?? false));
        try {
          console.log(values["dry-run"] ? operation() : await withAutoStopped(stateDir(channel), operation));
        } catch (error) { throw new PairError(errorMessage(error)); }
        return 0;
      }
      case "init":
        console.log([init(channel, root), ...(await updateNotice())].join("\n"));
        return 0;
      case "upgrade":
        return upgrade(root);
      case "uninit":
        if (!values.purge) {
          console.log(forTerminal(uninit(channel, root, false))); // a name can come from a link in a cloned repository
          return 0;
        }
        // A running session, or one serving this worktree, holds its lock: purge never deletes a live channel.
        try { console.log(forTerminal(await withAutoStopped(stateDir(channel), () => uninit(channel, root, true), "uninit --purge"))); }
        catch (error) { throw new PairError(errorMessage(error)); }
        return 0;
      case "register":
        if (process.env.PAIR_AUTO_ROLE) throw new PairError("auto mode delivers reviews inline; session registration is unnecessary");
        console.log(channelAccess(channel, () => register(channel, root, named(values.as ?? (process.env.PAIR_AGENT || "codex"), "--as (or PAIR_AGENT)"))));
        return 0;
      case "unregister":
        console.log(channelAccess(channel, () => unregister(channel, named(values.as ?? (process.env.PAIR_AGENT || "codex"), "--as (or PAIR_AGENT)"))));
        return 0;
      case "mcp":
        await serveMcp();
        return 0;
      case "ps":
        console.log(await ps(values.verbose ?? false));
        return 0;
      default:
        console.error(USAGE);
        return 1;
    }
  } finally {
    if (refreshNote) {
      console.error(refreshNote);
    }
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const isUsageError =
      error instanceof PairError || (error instanceof Error && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS"));
    if (isUsageError) {
      console.error(forTerminal(`pair: ${error.message}`, process.stderr)); // errors quote channel data, such as a corrupt field
      process.exitCode = 1;
      return;
    }
    throw error;
  },
);
