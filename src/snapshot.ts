import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

/** What Git shows of a worktree, as pair can't record it: the message says why. */
export class NotCovered extends Error {}
/** Git printed more than pair reads. */
export class TooLong extends NotCovered {}
/** Git ran and failed; the status is null when it couldn't run or was killed. */
class GitFailed extends NotCovered {
  constructor(message: string, readonly status: number | null) {
    super(message);
  }
}
export const NO_COMMIT = "this worktree has no commit yet, or isn't a git repository";

/** The files a request or response was sent with: a Git tree, and the tree of the commit it was made on. */
export interface Snapshot { tree: string; base: string }

export const PACK_BYTES = 16 * 1024 * 1024; // one snapshot's stored file at most, written and read
const CHANGED_BYTES = 64 * 1024 * 1024; // changed and untracked bytes a snapshot reads at most
const DIFF_BYTES = 4 * 1024 * 1024; // a diff pair prints at most, when asked for all of it
const READABLE_BYTES = 32 * 1024; // and otherwise: about 8,000 tokens, which an agent then carries for the rest of its turn
const LISTED_FILES = 200;
const LIST_BYTES = 64 * 1024 * 1024;
const TOTAL_MS = 30_000; // for one whole capture or comparison, so a slow git never holds up a message for longer
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** `complete`: a warning fails it too, since git lists what it could and exits with 0 when it can't open a directory. */
type Git = (args: string[], options?: { input?: string | Buffer; max?: number; env?: NodeJS.ProcessEnv; complete?: boolean }) => Buffer;

/** NUL-separated output, such as git's -z, as raw byte strings: a path needn't be valid UTF-8. */
export function splitNul(bytes: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  for (let end = bytes.indexOf(0); end !== -1; end = bytes.indexOf(0, start)) {
    if (end > start) {
      parts.push(bytes.subarray(start, end));
    }
    start = end + 1;
  }
  if (start < bytes.length) {
    parts.push(bytes.subarray(start));
  }
  return parts;
}

function headCommit(git: (args: string[]) => Buffer): string {
  const lookup = (name: string): string => git(["rev-parse", "--verify", "--quiet", name]).toString("utf8").trim();
  // A send doesn't mention NO_COMMIT, so any other failure withSnapshots reports, such as a timeout, stays itself.
  const unlessAbsent = (error: unknown): void => {
    if (error instanceof NotCovered && !(error instanceof GitFailed && (error.status === 1 || error.message.includes("not a git repository")))) {
      throw error;
    }
  };
  try {
    return lookup("HEAD^{commit}");
  } catch (error) {
    unlessAbsent(error);
  }
  try {
    lookup("HEAD"); // names a commit even if git can't read it, which the lookup above doesn't tell from having none
  } catch (error) {
    unlessAbsent(error);
    throw new NotCovered(NO_COMMIT);
  }
  throw new NotCovered("git can't read the last commit");
}

/**
 * HEAD's commit, and every path where the worktree differs from it (or from the index, to update a copy of that) or
 * that is untracked and not ignored, sorted by its bytes. Untracked files in ownDirs (pair's own) are left out,
 * matched by file identity: Git may spell a directory differently (case, Unicode normalization) from the configured
 * path. Tracked changes always count.
 *
 * `deleted` holds the paths, as hex, that Git counts as gone. Something may still be there, and isn't the user's
 * change: a file taken out of the index and ignored, or one reached through a link that replaced its directory.
 */
export function gitVisible(git: (args: string[]) => Buffer, root: string, ownDirs: string[], since: "HEAD" | "index" = "HEAD"): { head: string; paths: Buffer[]; deleted: Set<string> } {
  const head = headCommit(git);
  const identity = (dir: string | Buffer): string | undefined => {
    try {
      const stats = statSync(dir, { throwIfNoEntry: false, bigint: true });
      return stats?.isDirectory() ? `${stats.dev}:${stats.ino}` : undefined;
    } catch {
      return undefined;
    }
  };
  const own = new Set(ownDirs.map(identity).filter((id): id is string => id !== undefined));
  const ownByDir = new Map<string, boolean>(); // by the directory's bytes
  const owned = (path: Buffer): boolean => {
    for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
      const dir = path.subarray(0, end);
      const key = dir.toString("hex");
      if (!ownByDir.has(key)) {
        const id = identity(inRoot(root, dir));
        ownByDir.set(key, id !== undefined && own.has(id));
      }
      if (ownByDir.get(key)) {
        return true;
      }
    }
    return false;
  };
  // Each entry is "TAG MODE OBJECT STAGE\tPATH". A lowercase tag is assume-unchanged, S skip-worktree, mode
  // 160000 a submodule: Git doesn't show changes to the first two, and a submodule can change (or be deinitialized)
  // without any diff from HEAD.
  for (const entry of splitNul(git(["ls-files", "-v", "-s", "-z"]))) {
    if (/^[a-zS] /.test(entry.subarray(0, 2).toString("latin1"))) {
      throw new NotCovered("a file is marked assume-unchanged or skip-worktree, so Git doesn't show its changes");
    }
    if (entry.subarray(2, 9).toString("latin1") === "160000 ") {
      throw new NotCovered("this repository has a submodule, which pair doesn't cover");
    }
  }
  const listed = new Map<string, Buffer>(); // by the path's bytes
  const deleted = new Set<string>();
  const changes = splitNul(git(["diff", ...(since === "HEAD" ? [head] : []), "--name-status", "-z", "--no-renames"])); // STATUS, PATH, STATUS, PATH, …
  for (let index = 0; index + 1 < changes.length; index += 2) {
    const key = changes[index + 1].toString("hex");
    listed.set(key, changes[index + 1]);
    if (changes[index].toString("latin1") === "D") {
      deleted.add(key);
    }
  }
  for (const path of splitNul(git(["ls-files", "--others", "--exclude-standard", "-z"])).filter((untracked) => !owned(untracked))) {
    const key = path.toString("hex");
    listed.set(key, path);
    deleted.delete(key); // taken out of the index only
  }
  return { head, paths: [...listed.values()].sort(Buffer.compare), deleted };
}

export function inRoot(root: string, path: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${root}${sep}`), path]);
}

/** What is at a path Git listed, if anything. */
export function statInRoot(root: string, path: Buffer): Stats | undefined {
  try {
    return lstatSync(inRoot(root, path), { throwIfNoEntry: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") { // a file replaced its directory
      return undefined;
    }
    throw error;
  }
}

/**
 * A path pair can't cover: a nested repository, or neither a file, a link nor a directory. Git lists an untracked
 * nested repository with a trailing /, and one that replaced a tracked file only as that file's deletion.
 */
export function isUncovered(root: string, path: Buffer, stats: { isFile(): boolean; isSymbolicLink(): boolean; isDirectory(): boolean }): boolean {
  if (stats.isFile() || stats.isSymbolicLink()) {
    return false;
  }
  return !stats.isDirectory() || path[path.length - 1] === 0x2f || existsSync(Buffer.concat([inRoot(root, path), Buffer.from(`${sep}.git`)]));
}

/** A snapshot from a message's header, or undefined for one pair wouldn't have written. */
export function parseSnapshot(text: string | undefined): Snapshot | undefined {
  if (text === undefined) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null) {
      const { tree, base } = value as Record<string, unknown>;
      if (typeof tree === "string" && typeof base === "string" && OBJECT_ID.test(tree) && OBJECT_ID.test(base) && tree.length === base.length) {
        return { tree, base };
      }
    }
  } catch {
    // not JSON, as below
  }
  return undefined;
}

export interface Snapshots {
  /** The checkout as it is now, captured once. */
  live(): Snapshot;
  /** What `snapshot` adds to its base tree, as one Git pack. */
  pack(snapshot: Snapshot): Buffer;
  /** Makes a stored snapshot's files readable here. */
  load(pack: Buffer): void;
  /** How many files differ between two trees. */
  changed(from: string, to: string): number;
  /**
   * Their diff, or per-file counts, for all files or the given paths, relative to the worktree's root. Unless `full`,
   * a long diff throws TooLong, and long counts are cut.
   */
  diff(from: string, to: string, options: { stat: boolean; full: boolean; paths: string[] }): Buffer;
}

/**
 * Runs `use` with a private scratch directory for Git's index and objects, removed afterwards. Nothing is added to
 * .git or changed in it, beyond file times git renews on what it reads, so this works where .git is read-only. A
 * stored pack never becomes an object directory: git copies it into the scratch one, checking every object's hash.
 *
 * A snapshot is the tree git add -A would leave to commit: the index, plus the files that changed since they were
 * staged or are untracked, stored the way git add would store them (line endings included). pair runs no hook, no
 * filter driver, no fsmonitor and no external diff for it: a file it has to store that needs a filter driver, such as
 * Git LFS's, makes the snapshot unavailable.
 */
export function withSnapshots<T>(root: string, ownDirs: string[], use: (snapshots: Snapshots) => T): T {
  const scratch = mkdtempSync(join(tmpdir(), "pair-snapshot-")); // 0700
  try {
    const objects = join(scratch, "objects");
    mkdirSync(objects);
    const deadline = Date.now() + TOTAL_MS;
    let config = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.safecrlf=false", "-c", "core.splitIndex=false", "-c", "core.quotePath=false"];
    let stores: NodeJS.ProcessEnv = {};
    const git: Git = (args, { input, max = LIST_BYTES, env = {}, complete = false } = {}) => {
      const command = args[0];
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new NotCovered(`git took longer than ${TOTAL_MS / 1000}s`);
      }
      const result = spawnSync("git", ["--literal-pathspecs", "--no-pager", ...config, ...args], {
        cwd: root, input: input ?? "", maxBuffer: max, timeout: left, killSignal: "SIGKILL",
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...stores, ...env },
      });
      const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ETIMEDOUT") {
        throw new NotCovered(`git took longer than ${TOTAL_MS / 1000}s`);
      }
      if (code === "ENOBUFS") {
        throw new TooLong(`git ${command} printed more than ${max} bytes`);
      }
      if (result.error || result.status !== 0) {
        const detail = result.error?.message ?? result.stderr.toString("utf8").trim().split("\n")[0].slice(0, 300);
        const [, path, driver] = /^fatal: (.*): clean filter '(.*)' failed$/.exec(detail) ?? [];
        if (driver !== undefined) {
          throw new NotCovered(`${path} needs the Git filter ${driver}, which pair doesn't run (if you didn't change that file, run git status and it may clear)`);
        }
        throw new GitFailed(`git ${command} failed${detail ? `: ${detail}` : ""}`, result.status);
      }
      // Git also warns where it can't renew a split index's file times, as with .git read-only: that skips nothing.
      const warning = complete ? result.stderr.toString("utf8").split("\n").find((line) => line.trim() && !line.startsWith("warning: could not freshen shared index ")) : undefined;
      if (warning !== undefined) {
        throw new NotCovered(`git ${command} may have left files out: ${warning.trim().slice(0, 300)}`);
      }
      return result.stdout;
    };

    headCommit(git); // first, so a directory without Git gets that reason
    // Filter drivers are commands from the user's configuration. Blanked but required, git fails wherever it would
    // run one: to store a file, or to tell whether a touched one changed.
    let drivers: string[] = [];
    try {
      drivers = splitNul(git(["config", "-z", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process)$"]))
        .map((name) => name.toString("utf8").replace(/^filter\./, "").replace(/\.(clean|process)$/, ""));
    } catch (error) {
      if (!(error instanceof GitFailed && error.status === 1)) { // 1 means none are configured
        throw error; // or git would run the ones pair doesn't know of
      }
    }
    if (drivers.some((driver) => driver.includes("="))) {
      throw new NotCovered("a Git filter's name has a = in it, so pair can't turn it off");
    }
    config = [...config, ...drivers.flatMap((driver) => ["clean=", "process=", "required=true"].flatMap((value) => ["-c", `filter.${driver}.${value}`]))];

    const gitPath = (name: string): string => resolve(root, git(["rev-parse", "--git-path", name]).toString("utf8").replace(/\r?\n$/, ""));
    const index = gitPath("index");
    // A quoted entry may hold the separator; what the environment already names stays readable.
    const repository = JSON.stringify(gitPath("objects"));
    const alternates = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
    stores = { GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates ? `${repository}${process.platform === "win32" ? ";" : ":"}${alternates}` : repository };

    const capture = (): Snapshot => {
      // A copy of the index, which holds what the worktree can't show: a mode with core.fileMode off, a file staged
      // through a filter. It is dated before the original, since git compares the content only of files at least as
      // new as its index: in a newer copy, an edit from the moment the original was written would go unseen.
      const env = { GIT_INDEX_FILE: join(scratch, "index") };
      copyFileSync(index, env.GIT_INDEX_FILE);
      const { atime, mtimeMs } = statSync(index);
      utimesSync(env.GIT_INDEX_FILE, atime, new Date(Math.floor(mtimeMs) - 1));
      const { head, paths, deleted } = gitVisible((args) => git(args, { env, complete: true }), root, [...ownDirs, scratch], "index");
      let bytes = 0;
      const gone: Buffer[] = [];
      const present: Buffer[] = [];
      for (const path of paths) {
        const stats = statInRoot(root, path);
        if (stats && isUncovered(root, path, stats)) {
          throw new NotCovered(`${path.toString()} is a nested repository or another kind of file pair can't cover`);
        }
        if (!stats || deleted.has(path.toString("hex"))) {
          gone.push(path);
          continue;
        }
        present.push(path);
        bytes += stats.isFile() ? stats.size : 0;
        if (bytes > CHANGED_BYTES) {
          throw new NotCovered(`the changed and untracked files hold more than ${CHANGED_BYTES} bytes`);
        }
      }
      const list = (items: Buffer[]): Buffer => Buffer.concat(items.flatMap((path) => [path, Buffer.from("\0")]));
      // `complete`: update-index only warns about a path Git refuses, such as one under git~1, and leaves it out.
      git(["update-index", "--force-remove", "-z", "--stdin"], { env, input: list(gone), complete: true }); // without a look at the worktree
      git(["update-index", "--add", "--remove", "--replace", "-z", "--stdin"], { env, input: list(present), complete: true });
      const id = (output: Buffer): string => output.toString("utf8").trim();
      return { tree: id(git(["write-tree"], { env })), base: id(git(["rev-parse", "--verify", `${head}^{tree}`])) };
    };
    let live: Snapshot | undefined;
    return use({
      live: () => (live ??= capture()),
      // Without the base's tree: excluding its commit instead would pack every unchanged file.
      pack: ({ tree, base }) => git(["pack-objects", "--revs", "--stdout", "-q"], { input: `${tree}\n^${base}\n`, max: PACK_BYTES }),
      load: (pack) => { git(["index-pack", "--stdin"], { input: pack }); },
      changed: (from, to) => splitNul(git(["diff-tree", "-r", "-z", "--name-only", "--no-renames", from, to])).length,
      diff: (from, to, { stat, full, paths }) => git([
        "diff-tree", "-r", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color",
        ...(stat ? ["--stat=500", "--stat-graph-width=20", ...(full ? [] : [`--stat-count=${LISTED_FILES}`])] : ["-p"]), from, to, "--", ...paths,
      ], { max: stat || full ? DIFF_BYTES : READABLE_BYTES }),
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
