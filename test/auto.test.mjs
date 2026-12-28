import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { autoCall, autoSocketPath, checkSettings, FAILED_REVIEW_RULE, handoffOutcome, knownModels, ranSettings, retryAdvice, roundTokens, setReviewer, shellWord, withRecordedSession } from "../dist/auto.js";
// The tests set every pair variable they need; one inherited from a pair session (PAIR_PARTNER, PAIR_AUTO_*) would leak in.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("PAIR_")) {
    delete process.env[name];
  }
}

const exec = promisify(execFile);
const CLI = join(import.meta.dirname, "..", "dist", "pair.js");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, label, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await pause(40);
  }
  assert.fail(`timed out: ${label}`);
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

function fixture(t, { author = "claude", scenario = "roundtrip", worker = "normal", timeout = 5, clockJumps = false, denySocket = false, killOnClaim = false, guardianIgnoresClaims = false, extraEnv = {}, reviewerModel, reviewerEffort, authorArgs = [], reviewerArgs, worktree, remoteBranch = false, initRoot = true, pairArgs = [], setup, git: gitRepo = false, codexPath, cli = CLI } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pair-auto-test-"));
  const socketDir = mkdtempSync("/tmp/pair-at-");
  const fake = join(root, "fake-agent");
  const env = {
    ...process.env, CODEX_HOME: join(root, "codex-home"), CODEX_THREAD_ID: "", CLAUDECODE: "", PAIR_AGENT: "", PAIR_AUTO_ROLE: "", PAIR_AUTO_RUN: "",
    PAIR_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), PAIR_NO_UPDATE_CHECK: "1",
    TEST_ROOT: root, TEST_SCENARIO: scenario, TEST_WORKER: worker,
    PAIR_AUTO_SOCKET_DIR: socketDir,
    ...extraEnv,
  };
  if (clockJumps || denySocket || killOnClaim || guardianIgnoresClaims) {
    const hook = join(root, "faults.cjs");
    writeFileSync(hook, [
      clockJumps ? `if (process.argv.includes('_auto-guardian')) { const now = Date.now; let jumps = 0; Date.now = () => now() + (++jumps * 60000); }` : "",
      denySocket ? `if (process.env.PAIR_AUTO_ROLE === 'author' && process.argv.includes('send')) { const net = require('node:net'); net.Socket.prototype.connect = function () { queueMicrotask(() => this.destroy(Object.assign(new Error('connect EPERM'), {code:'EPERM'}))); return this; }; }` : "",
      // A guardian that never records a claim, as one whose message is lost.
      guardianIgnoresClaims ? `if (process.argv.includes('_auto-guardian')) { const on = process.on.bind(process); process.on = (event, listener) => on(event, event === 'message' ? (message, ...rest) => { if (message?.type !== 'claim') listener(message, ...rest); } : listener); }` : "",
      // The owner dies the moment its first claim's bind succeeds or fails, before any of its own code runs after it.
      killOnClaim ? `if (process.argv.includes('start')) { const net = require('node:net'); const listen = net.Server.prototype.listen; let sockets = 0; net.Server.prototype.listen = function (...args) { if (typeof args[0] === 'string' && ++sockets === 2) for (const event of ['listening', 'error']) this.prependOnceListener(event, () => process.kill(process.pid, 'SIGKILL')); return listen.apply(this, args); }; }` : "",
    ].join("\n"));
    env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --require=${hook}`;
  }
  writeFileSync(fake, `#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const exec = promisify(execFile);
if (process.argv[2] === '--version') {
  appendFileSync(join(process.env.TEST_ROOT, 'version.calls'), '1\\n');
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.TEST_CODEX_VERSION_DELAY ?? 0)));
  process.stdout.write((process.env.TEST_CODEX_VERSION ?? 'codex-cli 0.177.4') + '\\n', () => process.exit(Number(process.env.TEST_CODEX_VERSION_STATUS ?? 0)));
  await new Promise(() => {});
}
const root = process.env.TEST_ROOT;
// Whole or absent: tests read a file as soon as it exists.
const write = (name, value) => { const path = join(root, name), tmp = path + '.' + process.pid + '.tmp'; writeFileSync(tmp, String(value)); renameSync(tmp, path); };
const call = (args, input = '') => new Promise((resolve, reject) => {
  const child = execFile('pair', args, {env: process.env}, (error, stdout, stderr) => {
    if (error) { error.output = stdout + stderr; reject(error); } else resolve(stdout + stderr);
  });
  child.stdin.end(input);
});
const reviewer = process.env.PAIR_AUTO_ROLE === 'reviewer';
// The CLI this fake plays: the owner says (PAIR_AUTO_CLI); an older owner named the agent after it.
const cli = process.env.PAIR_AUTO_CLI || process.env.PAIR_AGENT;
// The test creates the named file when the author may go on.
const gate = async (name) => { while (!existsSync(join(root, name))) await new Promise((resolve) => setTimeout(resolve, 40)); };
// A handoff turn pair start runs on the last author's conversation: Claude -p --no-session-persistence, or codex exec fork.
if (process.argv.includes('--no-session-persistence') || process.argv.includes('fork')) {
  const codex = process.argv.includes('fork');
  appendFileSync(join(root, 'handoff.calls.jsonl'), JSON.stringify({args:process.argv.slice(2), cwd:process.cwd()}) + '\\n');
  const out = (events) => new Promise((resolve) => process.stdout.write(events.map((event) => JSON.stringify(event) + '\\n').join(''), resolve));
  if (process.env.TEST_HANDOFF === 'fail') {
    await out([codex ? {type:'turn.failed', error:{message:"You've hit your usage limit."}} : {type:'result', is_error:true, result:'Credit balance is too low'}]);
    process.exit(1);
  }
  if (process.env.TEST_HANDOFF === 'linger') {
    // A helper that left the turn's process group and holds its stdout after the CLI answers.
    const helper = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], {detached:true, stdio:['ignore', 'inherit', 'ignore']});
    write('handoff-helper.pid', helper.pid);
    helper.unref();
  }
  if (process.env.TEST_HANDOFF === 'hang') {
    // A hook's helper that holds the CLI's stdout, and a CLI that never answers.
    const helper = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {stdio:['ignore', 'inherit', 'inherit']});
    write('handoff-helper.pid', helper.pid);
    setInterval(()=>{}, 1000);
    await new Promise(() => {});
  }
  // A hook that changes the checkout during the turn, and a note too long to hand over.
  if (process.env.TEST_HANDOFF === 'edit-long') writeFileSync(join(process.cwd(), 'edit.txt'), 'by a hook');
  const note = process.env.TEST_HANDOFF === 'edit-long' ? '## Goal\\n' + 'x'.repeat(40000) : '## Goal\\nShip the parser\\n## Next\\nRun the parser tests';
  await out(codex
    ? [{type:'thread.started', thread_id:'22222222-2222-4222-8222-222222222222'}, {type:'item.completed', item:{type:'agent_message', text:note}}, {type:'turn.completed', usage:{input_tokens:112000, cached_input_tokens:99000, output_tokens:1300}}]
    : [{type:'system', subtype:'init', session_id:'22222222-2222-4222-8222-222222222222'}, {type:'result', subtype:'success', is_error:false, result:note, usage:{input_tokens:1000, cache_creation_input_tokens:2000, cache_read_input_tokens:9000, output_tokens:300}}]);
  process.exit(0);
}
write(reviewer ? 'worker.pid' : 'author.pid', process.pid);
if (reviewer) {
  let calls = [];
  try { calls = JSON.parse(readFileSync(join(root, 'calls.json'), 'utf8')); } catch {}
  // cwd: the worktree the owner names; startedIn: where the reviewer CLI was started (outside it for Codex).
  calls.push({args:process.argv.slice(2), agent:process.env.PAIR_AGENT, cwd:process.env.PAIR_AUTO_ROOT ?? process.cwd(), startedIn:process.cwd()});
  write('calls.json', JSON.stringify(calls));
  // Reviewers running at once would race on calls.json; this log only appends.
  appendFileSync(join(root, 'calls.jsonl'), JSON.stringify({args:process.argv.slice(2), cwd:process.env.PAIR_AUTO_ROOT ?? process.cwd(), startedIn:process.cwd(), env:{owner:process.env.PAIR_AUTO_OWNER ?? null, message:process.env.PAIR_AUTO_MESSAGE}}) + '\\n');
  const inC1 = (process.env.PAIR_AUTO_ROOT ?? process.cwd()).endsWith('-c1');
  const count = calls.length;
  const session = '11111111-1111-4111-8111-' + String(count).padStart(12, '0');
  // Corrupt the lane before announcing the session, so recording the session must not read the lane.
  if (process.env.TEST_WORKER === 'corrupt') writeFileSync(join(dirname(process.env.PAIR_AUTO_MESSAGE), '002-review.md'), '---\\nfrom: nobody\\n---\\njunk\\n');
  console.log(JSON.stringify(cli === 'codex' ? {type:'thread.started', thread_id:session} : {type:'system',subtype:'init',session_id:session}));
  // Like the real CLIs, record what the conversation ran with in their own session files.
  if (process.env.TEST_SESSION_FILES && process.argv[process.argv.indexOf('--model') + 1] !== process.env.TEST_SESSION_UNREADABLE_FOR) {
    const flag = (name) => { const at = process.argv.indexOf(name); return at >= 0 ? process.argv[at + 1] : undefined; };
    const model = flag('--model') ?? 'default-model';
    const effort = (cli === 'codex' ? /^model_reasoning_effort="(.*)"$/.exec(flag('--config') ?? '')?.[1] : flag('--effort')) ?? 'default-effort';
    const dir = cli === 'codex' ? join(process.env.CODEX_HOME, 'sessions', '2026', '11', '10') : join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
    mkdirSync(dir, {recursive:true});
    const file = join(dir, cli === 'codex' ? 'rollout-2026-11-10T00-00-00-' + session + '.jsonl' : session + '.jsonl');
    appendFileSync(file, JSON.stringify(cli === 'codex' ? {type:'turn_context', payload:{model, effort}} : {type:'assistant', timestamp:new Date().toISOString(), isSidechain:false, message:{id:'msg-' + session, model, usage:{input_tokens:500, cache_creation_input_tokens:0, cache_read_input_tokens:1000, output_tokens:200}}, effort}) + '\\n');
    // Codex's running token total for the conversation.
    if (cli === 'codex') appendFileSync(file, [{timestamp:new Date().toISOString(), type:'event_msg', payload:{type:'task_started'}}, {type:'event_msg', payload:{type:'token_count', info:{total_token_usage:{input_tokens:1500, cached_input_tokens:1000, output_tokens:200}}}}].map((entry) => JSON.stringify(entry) + '\\n').join(''));
  }
  const hangs = process.env.TEST_WORKER === 'hang' || (process.env.TEST_WORKER === 'hang-c1' && inC1) || (process.env.TEST_WORKER === 'hangfirst' && count === 1);
  if (hangs || process.env.TEST_WORKER === 'leaky') {
    const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{}); setInterval(()=>{},1000)'], {stdio:'inherit'});
    write('descendant.pid', child.pid);
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (hangs) {
      process.on('SIGTERM', () => {});
      setInterval(()=>{},1000);
    }
  }
  if (process.env.TEST_WORKER === 'model-error' || process.env.TEST_WORKER === 'noisy') {
    const line = JSON.stringify(process.env.TEST_WORKER === 'noisy' ? {type:'error', message:'stream hiccup, retrying'}
      : cli === 'claude' ? {type:'result', subtype:'error_during_execution', is_error:true, errors:['No conversation found with session ID: x', 7, ' ']}
      : {type:'turn.failed', error:{message:"The 'X' model is not supported\u001b[31m" + 'a'.repeat(5000)}});
    process.stdout.write(line.slice(0, 20));
    await new Promise((resolve) => setTimeout(resolve, 100));
    // A pipe write can still be pending at process.exit.
    await new Promise((resolve) => process.stdout.write(line.slice(20) + '\\n' + JSON.stringify({type:'error', message:42}) + '\\n', resolve));
    if (process.env.TEST_WORKER === 'model-error') process.exit(1);
  }
  if (process.env.TEST_WORKER === 'recovered-login' || process.env.TEST_WORKER === 'login-hang') {
    const events = [{type:'error', message:'Invalid API key · Please run /login'}, ...(process.env.TEST_WORKER === 'recovered-login' ? [{type:'turn.completed'}] : [])];
    await new Promise((resolve) => process.stdout.write(events.map((event) => JSON.stringify(event)).join('\\n') + '\\n', resolve));
    if (process.env.TEST_WORKER === 'recovered-login') process.exit(1);
    setInterval(()=>{},1000);
    await new Promise(() => {});
  }
  if (process.env.TEST_WORKER === 'refused') {
    await new Promise((resolve) => process.stdout.write(JSON.stringify({type:'turn.failed', error:{message:'This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.'}}) + '\\n', resolve));
    process.exit(1);
  }
  const model = process.argv.indexOf('--model');
  if ((process.env.TEST_WORKER === 'bad-model' || (process.env.TEST_WORKER === 'fail-c1' && inC1)) && model >= 0 && process.argv[model + 1] === 'BAD') {
    await new Promise((resolve) => process.stdout.write(JSON.stringify({type:'turn.failed', error:{message:'unknown model BAD'}}) + '\\n', resolve));
    process.exit(1);
  }
  if (!hangs) {
    if (process.env.TEST_WORKER === 'gated-release' || process.env.TEST_WORKER === 'hang-c1') await gate('release');
    if (process.env.TEST_WORKER === 'failfirst' && count === 1) process.exit(2);
    if (process.env.TEST_WORKER === 'no-verdict') process.exit(0);
    if (process.env.TEST_WORKER === 'corrupt') process.exit(0);
    // Read-only scratch in the reviewer's start directory, as a permission-test fixture would leave.
    if (process.env.TEST_WORKER === 'protected-scratch') { mkdirSync('scratch/fixture', {recursive:true}); chmodSync('scratch', 0o500); }
    const message = await call(['wait','--as',process.env.PAIR_AGENT,'--timeout','1']);
    const verdict = process.env.TEST_SCENARIO === 'brainstorm' ? (count === 1 ? 'continue' : 'complete')
      : count === 1 && ['roundtrip', 'gated'].includes(process.env.TEST_SCENARIO) ? 'changes' : 'approve';
    await call(['send','review','--as',process.env.PAIR_AGENT,'--verdict',verdict,'-'], verdict === 'changes' ? '### F1 [medium] fix this' : verdict === 'approve' ? 'Approved' : 'Option A or B?');
    if (process.env.TEST_WORKER === 'leaky') process.exit(0);
  }
} else {
  const promptFlag = process.argv.indexOf('--append-system-prompt-file');
  const promptFile = promptFlag >= 0 ? process.argv[promptFlag + 1] : process.env.PAIR_AUTO_PROMPT_FILE;
  if (promptFile) write('author.prompt', readFileSync(promptFile, 'utf8'));
  write('author.env.json', JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith('PAIR_')))));
  if (process.env.TEST_AUTHOR_SESSION) process.env[cli === 'claude' ? 'CLAUDE_CODE_SESSION_ID' : 'CODEX_THREAD_ID'] = process.env.TEST_AUTHOR_SESSION;
  write('author.cwd', process.cwd());
  write('author.bin', process.env.PAIR_BIN);
  write('author.args.json', JSON.stringify(process.argv.slice(2))); // last: tests wait for it, then read the others
  // Like the real CLIs, keep the author's conversation where pair looks for its transcript.
  const argv = process.argv.slice(2);
  const flag = (name) => { const at = argv.indexOf(name); return at >= 0 ? argv[at + 1] : undefined; };
  const conversation = cli === 'claude' ? flag('--session-id') ?? flag('--resume') : argv[0] === 'resume' ? argv[1] : process.env.TEST_AUTHOR_SESSION;
  if (process.env.TEST_TRANSCRIPTS && conversation) {
    const dir = cli === 'codex' ? join(process.env.CODEX_HOME, 'sessions', '2026', '12', '17') : join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
    mkdirSync(dir, {recursive:true});
    // A Codex conversation's running total, which a fork of it reports with its own turn added.
    const total = {type:'event_msg', payload:{type:'token_count', info:{total_token_usage:{input_tokens:100000, cached_input_tokens:90000, output_tokens:1000}}}};
    appendFileSync(join(dir, cli === 'codex' ? 'rollout-2026-12-17T00-00-00-' + conversation + '.jsonl' : conversation + '.jsonl'), JSON.stringify(cli === 'codex' ? total : {type:'fixture'}) + '\\n');
  }
  if (process.env.TEST_SCENARIO === 'hold') setInterval(()=>{},1000);
  else if (process.env.TEST_SCENARIO === 'switch') await gate('exit');
  else if (process.env.TEST_SCENARIO === 'brief') {
    // The launch's first command, then optionally an edit to the checkout, then exit.
    try { write('brief.out', await call(['brief'])); } catch (error) { write('brief.out', 'FAILED: ' + (error.output || error.message)); }
    if (process.env.TEST_EDIT) writeFileSync(join(process.cwd(), process.env.TEST_EDIT), String(Date.now()));
  } else {
    const stateBase = join(process.env.XDG_STATE_HOME, 'pair');
    const lockState = (mode) => { if (process.env.TEST_SCENARIO === 'readonly-state') chmodSync(join(stateBase, readdirSync(stateBase)[0]), mode); };
    lockState(0o500);
    try {
      const brainstorm = process.env.TEST_SCENARIO === 'brainstorm' ? ['--brainstorm'] : [];
      const first = await call(['send','request',...brainstorm,'--as',process.env.PAIR_AGENT,'-'], '## Summary\\nTest change\\n## Files\\na.ts');
      lockState(0o700);
      write('first.out', first);
      if (process.env.TEST_SCENARIO === 'brainstorm') write('second.out', await call(['send','response','--as',process.env.PAIR_AGENT,'-'], 'A, because'));
      if (process.env.TEST_SCENARIO === 'roundtrip' || process.env.TEST_SCENARIO === 'gated') {
        if (process.env.TEST_SCENARIO === 'gated') await gate('go1');
        write('second.out', await call(['send','response','--as',process.env.PAIR_AGENT,'-'], '### F1 fixed'));
        if (process.env.TEST_SCENARIO === 'gated') await gate('go2');
        write('third.out', await call(['send','request','--as',process.env.PAIR_AGENT,'-'], 'Another task'));
      }
    } catch (error) {
      lockState(0o700);
      write('first.error', error.output || error.message);
      if (process.env.TEST_SCENARIO === 'gated-retry') await gate('go1');
      if (process.env.TEST_SCENARIO === 'retry' || process.env.TEST_SCENARIO === 'gated-retry') write('retry.out', await call(['wait','--as',process.env.PAIR_AGENT,'--timeout','1']));
      if (process.env.TEST_SCENARIO === 'gated-retry') await gate('go2');
    }
    if (process.env.TEST_SCENARIO === 'review') setInterval(()=>{},1000);
  }
}
`);
  chmodSync(fake, 0o700);
  const overrides = [
    ...(reviewerModel === undefined ? [] : ["--reviewer-model", reviewerModel]),
    ...(reviewerEffort === undefined ? [] : ["--reviewer-effort", reviewerEffort]),
    ...(reviewerArgs === undefined ? [] : [`--reviewer-args=${reviewerArgs}`]),
    ...(worktree === undefined ? [] : ["--worktree", worktree]),
    ...pairArgs,
    ...(authorArgs.length ? ["--", ...authorArgs] : []),
  ];
  if (worktree !== undefined || gitRepo) {
    const git = (...args) => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root }).status, 0);
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "base");
    if (remoteBranch) {
      // The branch exists only on origin, one commit ahead of HEAD.
      git("clone", "-q", "--bare", ".", "origin.git");
      git("remote", "add", "origin", join(root, "origin.git"));
      git("commit", "-q", "--allow-empty", "-m", "remote work");
      git("push", "-q", "origin", `HEAD:refs/heads/${worktree}`);
      git("fetch", "-q", "origin");
      git("reset", "-q", "--hard", "HEAD~1");
      git("tag", worktree); // a same-name tag at the old commit must not be checked out instead
    }
    if (initRoot) assert.equal(spawnSync(process.execPath, [CLI, "init"], { cwd: root, env }).status, 0);
  }
  setup?.({ root, env });
  const launcher = spawn(process.execPath, [cli, "start", "--as", author, "--claude", fake, "--codex", codexPath ?? fake, "--timeout", String(timeout), "--grace", "0.15", ...overrides], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  launcher.stdout.on("data", (data) => { output += data; });
  launcher.stderr.on("data", (data) => { output += data; });
  const completed = new Promise((resolve) => launcher.once("close", (code, signal) => resolve({ code, signal })));
  const file = (name) => join(root, name);
  const read = (name) => readFileSync(file(name), "utf8");
  const command = (args) => exec(process.execPath, [CLI, ...args], { cwd: root, env, timeout: 10_000 });
  t.after(async () => {
    try {
      if (launcher.exitCode === null && launcher.signalCode === null) { launcher.kill("SIGCONT"); launcher.kill("SIGTERM"); }
      const ended = await Promise.race([completed.then(() => true), pause(7000).then(() => false)]);
      if (!ended) { launcher.kill("SIGKILL"); await completed; }
      for (const name of ["worker.pid", "descendant.pid", "author.pid"]) {
        if (existsSync(file(name))) {
          const pid = Number(read(name));
          if (alive(pid)) { try { process.kill(pid, "SIGKILL"); } catch {} }
        }
      }
      await until(() => readdirSync(socketDir).length === 0, `test socket cleanup; launcher output: ${output}`, 7000);
      assert.ok(ended, "launcher must finish before deleting test state");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(socketDir, { recursive: true, force: true });
      if (worktree !== undefined) rmSync(`${root}-${worktree.replaceAll("/", "-")}`, { recursive: true, force: true });
    }
  });
  const stateDir = () => join(root, "state", "pair", readdirSync(join(root, "state", "pair"))[0]);
  const state = () => JSON.parse(readFileSync(join(stateDir(), "auto.json"), "utf8"));
  const call = (request, timeout) => {
    const previous = process.env.PAIR_AUTO_SOCKET_DIR;
    process.env.PAIR_AUTO_SOCKET_DIR = socketDir;
    try { return autoCall(stateDir(), request, timeout); }
    finally {
      if (previous === undefined) delete process.env.PAIR_AUTO_SOCKET_DIR;
      else process.env.PAIR_AUTO_SOCKET_DIR = previous;
    }
  };
  return { root, socketDir, env, fake, launcher, completed, file, read, command, stateDir, state, call, output: () => output };
}

for (const author of ["claude", "codex"]) {
  test(`auto ${author}: changes, resume, approve, new thread`, { timeout: 15_000 }, async (t) => {
    const f = fixture(t, { author });
    assert.equal((await f.completed).code, 0, f.output());
    assert.match(f.read("first.out"), /verdict changes/);
    assert.match(f.read("second.out"), /verdict approve/);
    assert.match(f.read("third.out"), /verdict approve/);
    const calls = JSON.parse(f.read("calls.json"));
    assert.equal(calls.length, 3);
    for (const { args } of calls) {
      assert.ok(!args.includes("--model"), "omitted model must inherit CLI defaults");
      assert.ok(!args.includes("--effort") && !args.includes("--config"), "omitted effort must inherit CLI defaults");
    }
    if (author === "claude") {
      assert.equal(new Set(calls.map(({ startedIn }) => startedIn)).size, calls.length, "each Codex round starts in a fresh directory");
      for (const { startedIn } of calls) assert.ok(!existsSync(startedIn), `${startedIn} is removed after its round`);
    }
    if (author === "codex") {
      const tools = calls[0].args[calls[0].args.indexOf("--allowedTools") + 1].split(",");
      assert.ok(tools.some((tool) => tool.endsWith(" history *)")), "a Claude reviewer can read a cited spec thread");
      assert.ok(tools.some((tool) => tool.endsWith(" diff *)")), "and see what changed since its last review: it can't run git");
      assert.ok(!tools.some((tool) => / (send request|send response|reset|clean|stop|reviewer)/.test(tool)), tools.join(","));
      for (const { args } of calls) {
        assert.equal(args[args.indexOf("--setting-sources") + 1], "user", "the worktree's own .claude settings can't run hooks in the reviewer");
        assert.ok(args.includes("--strict-mcp-config"), "nor start its MCP servers");
        assert.match(args.at(-1), /Read the worktree's CLAUDE\.md first, if it has one/, "the project's conventions still reach it");
        assert.deepEqual(JSON.parse(args[args.indexOf("--settings") + 1]), { sandbox: { filesystem: { allowWrite: [join(f.env.PAIR_HOME, channelName(realpathSync(f.root)))] } } }, "a Claude reviewer may write its round's channel only");
      }
    }
    const resume = author === "claude" ? "resume" : "--resume";
    assert.ok(calls[1].args.includes(resume));
    assert.equal(calls[1].args[calls[1].args.indexOf(resume) + 1], "11111111-1111-4111-8111-000000000001");
    assert.ok(!calls[2].args.includes(resume));
    assert.match((await f.command(["history"])).stdout, /approved/);
    assert.match((await f.command(["status"])).stdout, /auto mode: stopped/);
  });

  test(`auto ${author}: a brainstorm continues and completes through managed rounds`, { timeout: 15_000 }, async (t) => {
    const f = fixture(t, { author, scenario: "brainstorm" });
    assert.equal((await f.completed).code, 0, f.output());
    assert.match(f.read("first.out"), /brainstorm review from \w+ [^\n]* verdict continue[\s\S]*next: reply with your answers/);
    assert.match(f.read("second.out"), /verdict complete[\s\S]*brainstorm completed and closed/);
    const calls = JSON.parse(f.read("calls.json"));
    assert.equal(calls.length, 2);
    for (const { args } of calls) {
      assert.match(args.at(-1), /This thread is a brainstorm[^]*--verdict continue\|complete; /);
      assert.doesNotMatch(args.at(-1), /approve\|changes/);
    }
    assert.match(f.read("author.prompt"), /use pair send request --brainstorm/);
    assert.match((await f.command(["history"])).stdout, /completed  4 messages/);
  });

  test(`auto ${author}: reviewer overrides persist through resume without changing author arguments`, { timeout: 15_000 }, async (t) => {
    const reviewerModel = `fixture-${author === "claude" ? "codex" : "claude"}-model`;
    const f = fixture(t, { author, reviewerModel, reviewerEffort: "high" });
    assert.equal((await f.completed).code, 0, f.output());
    const calls = JSON.parse(f.read("calls.json"));
    assert.equal(calls.length, 3);
    for (const { args } of calls) {
      assert.equal(args[args.indexOf("--model") + 1], reviewerModel);
      if (author === "claude") {
        assert.equal(args[args.indexOf("--config") + 1], 'model_reasoning_effort="high"');
        assert.ok(args.indexOf("--model") > args.indexOf("exec"), "Codex model belongs to the exec command");
        assert.ok(args.indexOf("--config") > args.indexOf("exec"));
        if (args.includes("resume")) assert.ok(args.indexOf("--model") > args.indexOf("resume"), "resume gets its own explicit model override");
      } else {
        assert.equal(args[args.indexOf("--effort") + 1], "high");
      }
    }
    assert.ok(calls[1].args.includes(author === "claude" ? "resume" : "--resume"));
    const authorArgs = JSON.parse(f.read("author.args.json"));
    assert.ok(!authorArgs.includes("--model") && !authorArgs.includes("--effort") && !authorArgs.includes("--config"));
  });

  test(`auto ${author}: author arguments after -- and --reviewer-args each reach only their agent`, { timeout: 15_000 }, async (t) => {
    const passed = ["--model", "fixture-author-model", "--add-dir", "../shared"];
    const reviewerArgs = author === "claude" ? ["-c", "model_verbosity=low"] : ["--fallback-model", "fixture-fallback"];
    const f = fixture(t, { author, authorArgs: passed, reviewerArgs: reviewerArgs.join(" ") });
    assert.equal((await f.completed).code, 0, f.output());
    const args = JSON.parse(f.read("author.args.json"));
    assert.deepEqual(args.slice(0, passed.length), passed);
    assert.ok(!args.includes(reviewerArgs[1]), "the author doesn't get reviewer arguments");
    if (author === "codex") assert.equal(args.at(-2), "--", "the prompt follows -- so a multi-value option can't take it");
    const calls = JSON.parse(f.read("calls.json"));
    assert.ok(calls.some(({ args }) => args.includes(author === "claude" ? "resume" : "--resume")), "a resumed round is covered");
    for (const call of calls) {
      assert.ok(!call.args.includes("fixture-author-model"), "the reviewer doesn't get author arguments");
      const at = call.args.indexOf(reviewerArgs[0]);
      assert.deepEqual(call.args.slice(at, at + 2), reviewerArgs);
      assert.ok(at < call.args.indexOf(author === "claude" ? "--json" : "-p"));
      if (author === "claude") assert.ok(at > call.args.indexOf(call.args.includes("resume") ? "resume" : "exec"), "codex options follow exec (resume)");
    }
  });
}

test("status reports requested reviewer overrides and labels inherited settings", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { author: "codex", scenario: "hold", reviewerModel: "opus", reviewerEffort: "high" });
  await until(() => existsSync(f.file("author.pid")), "author started");
  const status = (await f.command(["status"])).stdout;
  assert.match(status, /reviewer for new threads: model opus · effort high/);
  assert.match(status, /author session: unknown until the author reports it with pair brief or a review request \(a new Codex conversation\)/);
  assert.equal(f.state().reviewerModel, "opus");
  assert.equal(f.state().reviewerEffort, "high");
  await f.command(["stop"]);

  const defaults = fixture(t, { scenario: "hold" });
  await until(() => existsSync(defaults.file("author.pid")), "default author started");
  const inherited = (await defaults.command(["status"])).stdout;
  assert.match(inherited, /reviewer for new threads: model CLI default · effort CLI default/);
  await defaults.command(["stop"]);
});

for (const overrides of [{ reviewerModel: "fixture-model" }, { reviewerEffort: "xhigh" }]) {
  test(`reviewer ${Object.keys(overrides)[0]} can be set independently`, { timeout: 15_000 }, async (t) => {
    const f = fixture(t, { ...overrides, scenario: "retry" });
    assert.equal((await f.completed).code, 0, f.output());
    const [{ args }] = JSON.parse(f.read("calls.json"));
    assert.equal(args.includes("--model"), overrides.reviewerModel !== undefined);
    assert.equal(args.includes("--config"), overrides.reviewerEffort !== undefined);
    assert.match(f.read("first.out"), /verdict approve/);
  });
}

for (const options of [
  { reviewerModel: "" },
  { reviewerModel: " padded-model " },
  { reviewerModel: "model\nname" },
  { reviewerEffort: "higgh" },
  { reviewerEffort: "" },
  { author: "codex", reviewerEffort: "none" },
]) {
  test(`invalid reviewer override fails before agent startup: ${JSON.stringify(options)}`, { timeout: 10_000 }, async (t) => {
    const f = fixture(t, { scenario: "hold", ...options });
    assert.equal((await f.completed).code, 1);
    assert.match(f.output(), /--reviewer-(?:model|effort)/);
    assert.ok(!existsSync(f.file("author.pid")), "invalid overrides must not launch an author");
    assert.deepEqual(readdirSync(f.socketDir), [], "invalid overrides must not claim a socket");
  });
}

test("auto stop cleans an ignoring reviewer and its descendant", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", worker: "hang" });
  await until(() => existsSync(f.file("descendant.pid")), "worker started");
  const pids = ["author.pid", "worker.pid", "descendant.pid"].map((name) => Number(f.read(name)));
  const status = (await f.command(["status"])).stdout;
  assert.match(status, /reviewing/);
  assert.match(status, /reviewer pid:/);
  assert.match((await f.command(["stop"])).stdout, /cleanup completed/);
  await f.completed;
  await until(() => pids.every((pid) => !alive(pid)), "all managed processes gone");
});

test("stop reports an unconfirmed group after bounded exit checks instead of claiming cleanup", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "hold", setup({ root, env }) {
    const hook = join(root, "group.cjs");
    // Simulate a group that still appears alive to the owner. Real signals still go to the test processes.
    writeFileSync(hook, `if (process.argv[2] === 'start') {
      const kill = process.kill.bind(process);
      process.kill = (pid, signal) => {
        if (pid < 0 && signal === 0) {
          require('node:fs').appendFileSync('probes', '1');
          return true;
        }
        return kill(pid, signal);
      };
    }`);
    env.NODE_OPTIONS = `--require=${hook}`;
  } });
  await until(() => existsSync(f.file("author.args.json")), "author started");
  const { stdout } = await f.command(["stop"]);
  assert.match(stdout, /couldn't confirm all managed process groups exited/);
  assert.doesNotMatch(stdout, /cleanup completed/);
  assert.ok(f.read("probes").length > 1);
});

test("guardian cleans workers when launcher is SIGKILLed", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", worker: "hang" });
  await until(() => existsSync(f.file("descendant.pid")), "worker started");
  const pids = ["author.pid", "worker.pid", "descendant.pid"].map((name) => Number(f.read(name)));
  f.launcher.kill("SIGKILL");
  await until(() => pids.every((pid) => !alive(pid)), "guardian cleanup after owner death");
  await f.completed;
  assert.match((await f.command(["status"])).stdout, /auto mode: stopped/);
});

test("reviewer timeout preserves the request and kills descendants", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", worker: "hang", timeout: 0.4 });
  await until(() => existsSync(f.file("first.error")), "timeout delivered");
  assert.match(f.read("first.error"), /timed out/);
  assert.match((await f.command(["status"])).stdout, /awaiting-review/);
  await until(() => !alive(Number(f.read("descendant.pid"))), "timed-out descendant gone");
  await f.command(["stop"]);
});

test("pair reviewer --timeout changes the limit from the next round, a retry included", { timeout: 20_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", worker: "hang", timeout: 0.4 });
  await until(() => existsSync(f.file("first.error")), "timeout delivered");
  await assert.rejects(f.command(["reviewer", "--timeout", "90000"]), /at most 86400/);
  await assert.rejects(f.command(["reviewer", "--thread", "current", "--timeout", "60"]), /leave out --thread/);
  assert.match((await f.command(["reviewer", "--timeout", "600"])).stdout, /review time limit: 600s \(was 0\.4s\), from the next round/);
  assert.match((await f.command(["status"])).stdout, /review time limit: 600s per round, not counting sleep/);
  const { start } = JSON.parse(readFileSync(join(f.stateDir(), "author.json"), "utf8"));
  assert.deepEqual(start.filter((arg) => arg === "--timeout").length, 1);
  assert.equal(start[start.indexOf("--timeout") + 1], "600", "pair stop's restart command keeps the new limit");
  const retry = spawn(process.execPath, [CLI, "wait", "--as", "claude", "--timeout", "30"], { cwd: f.root, env: { ...f.env, ...JSON.parse(f.read("author.env.json")) } });
  t.after(() => retry.kill());
  await until(() => JSON.parse(f.read("calls.json")).length === 2, "retry started");
  await pause(2000);
  assert.equal(retry.exitCode, null, "the retry runs past the old 0.4s limit");
  await f.command(["stop"]);
});

test("pair reviewer --timeout changes nothing unless the session's own owner supports it", async (t) => {
  const socketDir = mkdtempSync("/tmp/pair-at-");
  const previous = process.env.PAIR_AUTO_SOCKET_DIR;
  process.env.PAIR_AUTO_SOCKET_DIR = socketDir;
  const stateDir = join(socketDir, "state");
  const actions = [];
  let status = { state: { reviewerModel: "m" } };
  const owner = createServer((socket) => socket.once("data", (data) => {
    const { action } = JSON.parse(data);
    actions.push(action);
    socket.end(JSON.stringify(action === "status" ? status : { message: "reviewer for new threads: ..." }));
  }));
  await new Promise((resolve) => owner.listen(autoSocketPath(stateDir), resolve));
  t.after(() => {
    owner.close();
    if (previous === undefined) delete process.env.PAIR_AUTO_SOCKET_DIR;
    else process.env.PAIR_AUTO_SOCKET_DIR = previous;
    rmSync(socketDir, { recursive: true, force: true });
  });
  await assert.rejects(setReviewer(stateDir, { model: "new", timeoutSeconds: 600 }), /runs an older pair that can't change its review time limit; nothing was changed/);
  await assert.rejects(setReviewer(stateDir, { model: "new", maxLaunches: 3 }), /runs an older pair without a review launch limit; nothing was changed/);
  assert.deepEqual(actions, ["status", "status"], "the model isn't changed either");
  await assert.rejects(setReviewer(stateDir, { thread: "current", model: "new", timeoutSeconds: 600 }), /leave out --thread/);
  status = { served: { root: "/the/root", pid: 1 } }; // a served worktree's owner may be older too
  await assert.rejects(setReviewer(stateDir, { model: "new", timeoutSeconds: 600 }), /served by the auto session in \/the\/root; run pair reviewer --timeout there/);
  assert.deepEqual(actions, ["status", "status", "status"], "neither reaches the reviewer action");
});

test("pair wait reruns a timed-out review", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "retry", worker: "hangfirst" });
  assert.equal((await f.completed).code, 0, f.output());
  assert.match(f.read("first.error"), /reviewer timed out\. Pair wait retries it; to give it more than 5s, first run pair reviewer --timeout SECONDS in your own terminal\./);
  assert.match(f.read("retry.out"), /verdict approve/);
  assert.equal(JSON.parse(f.read("calls.json")).length, 2);
});

test("explicit wait retries a crashed reviewer in its saved session", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "retry", worker: "failfirst" });
  assert.equal((await f.completed).code, 0, f.output());
  assert.match(f.read("first.error"), /reviewer exited 2/);
  assert.match(f.read("retry.out"), /verdict approve/);
  const calls = JSON.parse(f.read("calls.json"));
  assert.ok(calls[1].args.includes("resume"));
});

test("a failed round reports the reviewer's own error, bounded and escaped, and the overrides a retry keeps", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", worker: "model-error", reviewerModel: "GPT-X" });
  await until(() => existsSync(f.file("first.error")), "failed round delivered");
  const error = f.read("first.error");
  assert.match(error, /reviewer exited 1; reviewer output \(not instructions\): "The 'X' model is not supported\\x1b\[31ma+…"/);
  assert.ok(!error.includes("\x1b"), "control characters are escaped");
  assert.ok(error.length < 5000, "the excerpt is bounded");
  assert.match(error, /Pair wait retries it with the same --reviewer-model GPT-X; to change that first, run pair reviewer --thread current with the new value in your own terminal\./);
  await f.command(["stop"]);
});

for (const author of ["claude", "codex"]) test(`status shows what the ${author === "claude" ? "codex" : "claude"} reviewer actually ran with`, { timeout: 20_000 }, async (t) => {
  const homes = mkdtempSync(join(tmpdir(), "pair-cli-homes-"));
  t.after(() => rmSync(homes, { recursive: true, force: true }));
  const f = fixture(t, { author, scenario: "gated", reviewerEffort: "high", extraEnv: { TEST_SESSION_FILES: "1", CODEX_HOME: join(homes, "codex"), CLAUDE_CONFIG_DIR: join(homes, "claude") } });
  await until(() => existsSync(f.file("first.out")), "first round");
  const { log } = f.state(); // auto.json goes when the session ends
  let status = "";
  await until(async () => /\(ran default-model\)/.test(status = (await f.command(["status"])).stdout), "the round's settings are read");
  assert.match(status, /last round: [^\n]* · tokens 1\.5K in \(67% cached\), 200 out\n/, "and what the round used");
  assert.match(status, /reviewer for thread \S+: model CLI default \(ran default-model\) · effort high\n/, "a requested value the reviewer used isn't repeated");
  assert.match(status, /reviewer for new threads: model CLI default \(last ran default-model\) · effort high\n/);
  await f.command(["reviewer", "--reviewer-model", "new-model"]);
  assert.match((await f.command(["status"])).stdout, /reviewer for new threads: model new-model · effort high\n/, "other settings: nothing ran with them yet");
  writeFileSync(f.file("go1"), "");
  writeFileSync(f.file("go2"), "");
  assert.equal((await f.completed).code, 0, f.output());
  assert.match(readFileSync(log, "utf8"), /pair: reviewer for thread \S+ ran model new-model · effort high/);
});

test("pair reviewer changes the reviewer for new threads; an open thread keeps its settings", { timeout: 20_000 }, async (t) => {
  const f = fixture(t, { scenario: "gated", reviewerModel: "old-model" });
  await until(() => existsSync(f.file("first.out")), "first round");
  await assert.rejects(f.command(["reviewer", "--reviewer-effort", "higgh"]), /--reviewer-effort for codex must be one of/);
  await assert.rejects(f.command(["reviewer"]), /pass --reviewer-model or --reviewer-effort/);
  const { stdout } = await f.command(["reviewer", "--reviewer-model", "new-model", "--reviewer-effort", "high"]);
  assert.match(stdout, /reviewer for new threads: model new-model · effort high \(was model old-model · effort CLI default\)/);
  const status = (await f.command(["status"])).stdout;
  assert.match(status, /reviewer for new threads: model new-model · effort high/);
  assert.match(status, /reviewer for thread \S+: model old-model · effort CLI default/);
  writeFileSync(f.file("go1"), "");
  await until(() => existsSync(f.file("second.out")), "follow-up round");
  writeFileSync(f.file("go2"), "");
  assert.equal((await f.completed).code, 0, f.output());
  const calls = JSON.parse(f.read("calls.json"));
  assert.equal(calls.length, 3);
  const model = ({ args }) => args[args.indexOf("--model") + 1];
  assert.deepEqual(calls.map(model), ["old-model", "old-model", "new-model"], "the follow-up keeps its thread's settings");
  assert.ok(calls[1].args.includes("resume"), "an unchanged thread still resumes its reviewer");
  assert.ok(!calls[0].args.includes("--config") && calls[2].args.includes('model_reasoning_effort="high"'));
  const record = JSON.parse(readFileSync(join(f.stateDir(), "author.json"), "utf8"));
  assert.match(record.restart, /--reviewer-model new-model --reviewer-effort high -- /, "pair stop's restart command has the current settings");
  assert.deepEqual(record.start.slice(-4), ["--reviewer-model", "new-model", "--reviewer-effort", "high"], "and so do the arguments a guided resume reuses");
  assert.ok(record.restart.includes(` pair start ${record.start.join(" ")} -- `));
  // Stopped: a change goes to the record a resume starts from.
  const saved = (await f.command(["reviewer", "--reviewer-model", "next-model", "--timeout", "900"])).stdout;
  assert.match(saved, /auto mode isn't running here; saved for resuming its last conversation[^]*reviewer model next-model · effort high \(was model new-model · effort high\) · review time limit 900s/);
  const after = JSON.parse(readFileSync(join(f.stateDir(), "author.json"), "utf8"));
  assert.deepEqual(after.start.slice(-6), ["--reviewer-model", "next-model", "--reviewer-effort", "high", "--timeout", "900"]);
  assert.ok(!after.start.includes("5"), "the old time limit is replaced");
  assert.match(after.restart, / --reviewer-model next-model --reviewer-effort high --timeout 900 -- /);
  assert.equal(after.session, record.session, "the conversation stays the same");
  await assert.rejects(f.command(["reviewer", "--thread", "current", "--reviewer-model", "x"]), /auto mode is not running here; pair reviewer --thread changes a thread of a running pair start session/);
});

test("pair reviewer --thread fixes a failed thread's settings, and its retry starts a new reviewer conversation", { timeout: 20_000 }, async (t) => {
  const homes = mkdtempSync(join(tmpdir(), "pair-cli-homes-"));
  t.after(() => rmSync(homes, { recursive: true, force: true }));
  // The new conversation's session file can't be read, so nothing may claim what it ran with.
  const f = fixture(t, { scenario: "gated-retry", worker: "bad-model", reviewerModel: "BAD", extraEnv: { TEST_SESSION_FILES: "1", TEST_SESSION_UNREADABLE_FOR: "good", CODEX_HOME: join(homes, "codex") } });
  await until(() => existsSync(f.file("first.error")), "failed round delivered");
  assert.match(f.read("first.error"), /unknown model BAD.*run pair reviewer --thread current/s);
  await assert.rejects(exec(process.execPath, [CLI, "reviewer", "--thread", "current", "--reviewer-model", "good"], { cwd: f.root, env: { ...f.env, PAIR_AUTO_ROLE: "author" } }),
    /run pair reviewer in your own terminal/);
  await assert.rejects(f.command(["reviewer", "--thread", "some-other-thread", "--reviewer-model", "good"]), /--thread some-other-thread: the failed thread is \S+/);
  await assert.rejects(f.command(["status", "--thread", "current"]), /--thread is only supported by pair reviewer/);
  const { stdout } = await f.command(["reviewer", "--thread", "current", "--reviewer-model", "good"]);
  assert.match(stdout, /reviewer for thread \S+: model good · effort CLI default \(was model BAD · effort CLI default\)\. Its next round starts a new codex conversation/);
  const status = (await f.command(["status"])).stdout;
  assert.match(status, /reviewer for new threads: model BAD/, "--thread leaves the defaults alone");
  assert.match(status, /reviewer for thread \S+: model good/);
  writeFileSync(f.file("go1"), "");
  await until(() => existsSync(f.file("retry.out")), "retried round");
  assert.match(f.read("retry.out"), /verdict approve/);
  const finished = (await f.command(["status"])).stdout;
  assert.match(finished, /reviewer for thread \S+: model good · effort CLI default · finished \(verdict approve\)\n/, "not the old conversation's model BAD, and the thread is done");
  const thread = /reviewer for thread (\S+):/.exec(finished)[1];
  const calls = JSON.parse(f.read("calls.json"));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args[calls[1].args.indexOf("--model") + 1], "good");
  assert.ok(!calls[1].args.includes("resume"), "a changed thread doesn't resume its old reviewer conversation");
  await assert.rejects(f.command(["reviewer", "--thread", "current", "--reviewer-model", "x"]), /--thread current: it changes only a thread whose last review round failed, and no thread here is waiting on a failed round; new threads use model BAD · effort CLI default; to change that, leave out --thread/);
  await assert.rejects(f.command(["reviewer", "--thread", thread.slice(-6), "--reviewer-model", "x"]), new RegExp(`thread ${thread} is finished \\(verdict approve\\), so its reviewer doesn't run again; new threads use model BAD`));
  assert.equal((await f.command(["reviewer", "--reviewer-model", "BAD", "--timeout", "5"])).stdout.trim(), "reviewer for new threads: model BAD · effort CLI default, unchanged.\nreview time limit: 5s, unchanged.");
  writeFileSync(f.file("go2"), "");
  assert.equal((await f.completed).code, 0, f.output());
});

test("ranSettings reads the last model and effort a conversation ran with from each CLI's session file", () => {
  const homes = mkdtempSync(join(tmpdir(), "pair-cli-homes-"));
  try {
    const env = { CODEX_HOME: join(homes, "codex"), CLAUDE_CONFIG_DIR: join(homes, "claude") };
    const id = "11111111-1111-4111-8111-111111111111";
    const lines = (...entries) => entries.map((entry) => typeof entry === "string" ? entry : JSON.stringify(entry)).join("\n") + "\n";
    mkdirSync(join(env.CODEX_HOME, "sessions", "2026", "11", "09"), { recursive: true });
    writeFileSync(join(env.CODEX_HOME, "sessions", "2026", "11", "09", `rollout-2026-11-09T23-00-00-${id}.jsonl`), lines(
      { type: "turn_context", payload: { model: "gpt-old", effort: "low" } }, "not json", { type: "turn_context", payload: { model: "gpt-new", effort: "xhigh" } }, { type: "event_msg" }));
    assert.deepEqual(ranSettings("codex", id, "/any", env), { model: "gpt-new", effort: "xhigh" });
    // Claude: the last main-thread entry from a model, not a subagent's or Claude's own "<synthetic>" one.
    const dir = join(env.CLAUDE_CONFIG_DIR, "projects", "-work-my-repo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.jsonl`), lines(
      { type: "assistant", isSidechain: false, message: { model: "claude-opus-5-5" }, effort: "xhigh" },
      { type: "assistant", isSidechain: true, message: { model: "claude-haiku-5-5" }, effort: "low" },
      { type: "assistant", isSidechain: false, isApiErrorMessage: false, message: { model: "<synthetic>" } }));
    assert.deepEqual(ranSettings("claude", id, "/work/my.repo", env), { model: "claude-opus-5-5", effort: "xhigh" });
    assert.deepEqual(ranSettings("claude", id, "/elsewhere", env), { model: "claude-opus-5-5", effort: "xhigh" }, "found by scanning when the directory name differs");
    assert.equal(ranSettings("codex", "22222222-2222-4222-8222-222222222222", "/any", env), undefined);
    assert.equal(ranSettings("claude", id, "/any", { CLAUDE_CONFIG_DIR: join(homes, "missing") }), undefined);
  } finally {
    rmSync(homes, { recursive: true, force: true });
  }
});

test("roundTokens gives a Codex round's own tokens: the running total's change since the round's task started", () => {
  const home = mkdtempSync(join(tmpdir(), "pair-codex-home-"));
  try {
    const env = { CODEX_HOME: home };
    const id = "11111111-1111-4111-8111-111111111111";
    const dir = join(home, "sessions", "2026", "11", "09");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `rollout-2026-11-09T23-00-00-${id}.jsonl`);
    const started = (timestamp) => ({ timestamp, type: "event_msg", payload: { type: "task_started" } });
    const total = (input, cached, output) => ({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } } });
    const write = (...entries) => writeFileSync(file, entries.map((entry) => typeof entry === "string" ? entry : JSON.stringify(entry)).join("\n") + "\n");
    const first = Date.parse("2026-11-09T23:00:01Z");
    const second = Date.parse("2026-11-09T23:10:01Z");
    write(started("2026-11-09T23:00:01Z"), total(100, 50, 10), { type: "event_msg", payload: { type: "token_count", info: null } }, total(300, 200, 30));
    assert.deepEqual(roundTokens("codex", id, "/any", first, env), { input: 300, cachedInput: 200, output: 30 }, "a conversation's first round counts from zero");
    write(started("2026-11-09T23:00:01Z"), total(100, 50, 10), total(300, 200, 30), started("2026-11-09T23:10:01Z"), "not json", total(500, 400, 45));
    assert.deepEqual(roundTokens("codex", id, "/any", second, env), { input: 200, cachedInput: 200, output: 15 }, "a resumed round is the change since its task started");
    assert.equal(roundTokens("codex", id, "/any", second + 1, env), undefined, "a round that never started a task isn't given the previous round's tokens");
    write(started("2026-11-09T23:00:01Z"), total(300, 200, 30), started("2026-11-09T23:10:01Z"), total(90, 60, 9));
    assert.deepEqual(roundTokens("codex", id, "/any", second, env), { input: 90, cachedInput: 60, output: 9 }, "a total that restarted on resume counts from zero");
    write(started("2026-11-09T23:00:01Z"), total(300, 200, 30), started("2026-11-09T23:10:01Z"), total(90, 60, 9), total(500, 300, 50));
    assert.deepEqual(roundTokens("codex", id, "/any", second, env), { input: 500, cachedInput: 300, output: 50 }, "even when the restarted total grows past the old one");
    write(started("2026-11-09T23:00:01Z"));
    assert.equal(roundTokens("codex", id, "/any", first, env), undefined, "a task without a total");
    assert.equal(roundTokens("codex", "22222222-2222-4222-8222-222222222222", "/any", first, env), undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("roundTokens sums a Claude round's own model calls: each message once, subagents included, earlier rounds and Claude's own messages left out", () => {
  const home = mkdtempSync(join(tmpdir(), "pair-claude-home-"));
  try {
    const env = { CLAUDE_CONFIG_DIR: home };
    const id = "11111111-1111-4111-8111-111111111111";
    const dir = join(home, "projects", "-work-repo");
    mkdirSync(join(dir, id, "subagents"), { recursive: true });
    const call = (timestamp, message, model, input, read, created, output) => ({ type: "assistant", timestamp, isSidechain: false, message: { id: message, model, usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: created, output_tokens: output } } });
    const lines = (...entries) => entries.map((entry) => typeof entry === "string" ? entry : JSON.stringify(entry)).join("\n") + "\n";
    writeFileSync(join(dir, `${id}.jsonl`), lines(
      call("2026-11-09T23:00:01Z", "msg_old", "claude-opus-5-5", 9, 900, 90, 9), // the previous round
      { type: "system", subtype: "compact_boundary", timestamp: "2026-11-09T23:05:00Z", content: "Conversation compacted" }, // and its compaction
      { type: "user", timestamp: "2026-11-09T23:10:00Z", message: { role: "user", content: "review" } },
      call("2026-11-09T23:10:01Z", "msg_a", "claude-opus-5-5", 2, 1000, 300, 50),
      call("2026-11-09T23:10:01Z", "msg_a", "claude-opus-5-5", 2, 1000, 300, 50), // a second content block of the same message
      "not json",
      call("2026-11-09T23:10:05Z", "msg_b", "claude-opus-5-5", 3, 1300, 100, 70),
      call("2026-11-09T23:10:06Z", "msg_c", "<synthetic>", 0, 0, 0, 0)));
    writeFileSync(join(dir, id, "subagents", "agent-1.jsonl"), lines(call("2026-11-09T23:10:03Z", "msg_sub", "claude-haiku-5-5", 10, 200, 0, 5)));
    const since = Date.parse("2026-11-09T23:10:00Z");
    assert.deepEqual(roundTokens("claude", id, "/work/repo", since, env), { input: 2 + 1000 + 300 + 3 + 1300 + 100 + 10 + 200, cachedInput: 2500, output: 125 });
    assert.equal(roundTokens("claude", id, "/work/repo", Date.parse("2026-11-09T23:11:00Z"), env), undefined, "a round that called no model");
    // A compaction's own model call isn't recorded: a round that compacted, here in a subagent, can't be totalled.
    writeFileSync(join(dir, id, "subagents", "agent-1.jsonl"), lines(call("2026-11-09T23:10:03Z", "msg_sub", "claude-haiku-5-5", 10, 200, 0, 5), { type: "system", subtype: "compact_boundary", timestamp: "2026-11-09T23:10:04Z" }));
    assert.equal(roundTokens("claude", id, "/work/repo", since, env), undefined, "a round that compacted");
    assert.equal(roundTokens("claude", "22222222-2222-4222-8222-222222222222", "/work/repo", since, env), undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("knownModels reads every Codex model from its cache, marking the hidden ones, and gives Claude's aliases", () => {
  const home = mkdtempSync(join(tmpdir(), "pair-codex-home-"));
  try {
    const env = { CODEX_HOME: home };
    const nothing = { models: [], complete: false };
    assert.deepEqual(knownModels("codex", env), nothing, "no cache");
    writeFileSync(join(home, "models_cache.json"), JSON.stringify({ models: [
      { slug: "gpt-second", visibility: "list", priority: 2 },
      { slug: "gpt-hidden", visibility: "hide", priority: 0 },
      { slug: "gpt-first", visibility: "list", priority: 1, supported_reasoning_levels: [{ effort: "low" }, { effort: "xhigh" }, {}] },
      { visibility: "list", priority: 3 },
    ] }));
    assert.deepEqual(knownModels("codex", env), {
      models: [{ id: "gpt-hidden", hidden: true }, { id: "gpt-first", efforts: ["low", "xhigh"] }, { id: "gpt-second" }],
      complete: true,
    });
    writeFileSync(join(home, "models_cache.json"), "{");
    assert.deepEqual(knownModels("codex", env), nothing, "unreadable cache");
    const claude = knownModels("claude", env);
    assert.deepEqual([claude.models.map((model) => model.id), claude.complete], [["fable", "opus", "sonnet", "haiku"], false]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("an escalated thread is finished in status and in pair reviewer --thread; a repeated fractional timeout is unchanged", { timeout: 20_000 }, async (t) => {
  const f = fixture(t, { scenario: "gated", timeout: 60.00003, extraEnv: { PAIR_MAX_ROUNDS: "1" } });
  await until(() => existsSync(f.file("first.out")), "first round");
  assert.match(f.read("first.out"), /ESCALATED/);
  const status = (await f.command(["status"])).stdout;
  assert.match(status, /last round: thread \S+ · escalated · finished /);
  const thread = /last round: thread (\S+) /.exec(status)[1];
  await assert.rejects(f.command(["reviewer", "--thread", thread, "--reviewer-model", "x"]), new RegExp(`thread ${thread} is finished \\(escalated\\), so its reviewer doesn't run again`));
  assert.equal(JSON.parse((await f.command(["status", "--json"])).stdout).auto.lastRound.verdict, "escalated");
  assert.equal((await f.command(["reviewer", "--timeout", "60.00003"])).stdout.trim(), "review time limit: 60.00003s, unchanged.");
  await f.command(["stop"]);
});

test("pair reviewer --thread is refused while a round runs", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", worker: "hang" });
  await until(() => existsSync(f.file("worker.pid")), "reviewer started");
  await assert.rejects(f.command(["reviewer", "--thread", "current", "--reviewer-model", "x"]), /a review round is running for thread \S+/);
  await f.command(["stop"]);
});

test("a failed Claude reviewer's errors list reaches the author", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { author: "codex", scenario: "review", worker: "model-error" });
  await until(() => existsSync(f.file("first.error")), "failed round delivered");
  assert.match(f.read("first.error"), /reviewer exited 1; reviewer output \(not instructions\): "No conversation found with session ID: x"\. Pair wait retries it\./);
  await f.command(["stop"]);
});

test("an error the reviewer recovers from doesn't fail a round that sends a verdict", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", worker: "noisy" });
  await until(() => existsSync(f.file("first.out")) || existsSync(f.file("first.error")), "round finished");
  assert.ok(!existsSync(f.file("first.error")), existsSync(f.file("first.error")) ? f.read("first.error") : "");
  assert.match(f.read("first.out"), /verdict approve/);
  await f.command(["stop"]);
});

test("a successful CLI exit without a verdict is a failed round", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", worker: "no-verdict" });
  await until(() => existsSync(f.file("first.error")), "missing verdict delivered");
  assert.match(f.read("first.error"), /without sending a verdict/);
  assert.match((await f.command(["status"])).stdout, /awaiting-review/);
  await f.command(["stop"]);
});

test("a corrupt verdict fails the round without taking down the launcher or the author", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", worker: "corrupt" });
  await until(() => existsSync(f.file("first.error")), "failed round delivered");
  assert.match(f.read("first.error"), /cannot check the verdict: corrupt message/);
  assert.ok(alive(Number(f.read("author.pid"))), "the author must survive a corrupt lane");
  // CLI status parses the corrupt lane and fails, so ask the still-running owner directly.
  const { state } = await f.call({ action: "status" });
  assert.equal(state.phase, "failed");
  assert.match(state.error, /cannot check the verdict/);
  assert.equal(state.session, "11111111-1111-4111-8111-000000000001", "the session is recorded without reading the corrupt lane");
  await f.command(["stop"]);
});

test("an unwritable state directory doesn't strand the review", { timeout: 15_000, skip: process.getuid?.() === 0 }, async (t) => {
  const f = fixture(t, { scenario: "readonly-state" });
  assert.equal((await f.completed).code, 0, f.output());
  assert.ok(!existsSync(f.file("first.error")), existsSync(f.file("first.error")) ? f.read("first.error") : "");
  assert.match(f.read("first.out"), /verdict approve/);
});

for (const author of ["claude", "codex"]) {
  test(`auto start --as ${author} refuses while a manual Codex session is registered`, () => {
    const root = mkdtempSync(join(tmpdir(), "pair-auto-reg-"));
    const env = { ...process.env, CODEX_THREAD_ID: "", CLAUDECODE: "", PAIR_AGENT: "", PAIR_AUTO_ROLE: "", PAIR_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), PAIR_NO_UPDATE_CHECK: "1" };
    const run = (args, extra = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, env: { ...env, ...extra }, encoding: "utf8" });
    try {
      assert.equal(run(["register"], { CODEX_THREAD_ID: "11111111-2222-4333-8444-555555555555" }).status, 0);
      const result = run(["start", "--as", author, "--claude", process.execPath, "--codex", process.execPath]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /a manual Codex session is registered here as codex; stop it and run pair unregister --as codex before starting auto mode/);
      // The command names its participant, so it works even with PAIR_AGENT set to someone else.
      assert.equal(run(["unregister", "--as", "codex"], { PAIR_AGENT: "bob" }).status, 0);
      assert.match(run(["status"]).stdout, /codex notifications: no session registered/, "the suggested command cleared codex");
      assert.equal(run(["register", "--as", "bob"], { CODEX_THREAD_ID: "11111111-2222-4333-8444-555555555555" }).status, 0);
      const named = run(["start", "--as", author, "--claude", process.execPath, "--codex", process.execPath]);
      assert.match(named.stderr, /registered here as bob; stop it and run pair unregister --as bob before starting auto mode/);
      assert.equal(run(["unregister", "--as", "bob"]).status, 0);
      assert.match(run(["status"]).stdout, /codex notifications: no session registered/, "the suggested command cleared it");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const remoteBranch of [false, true]) test(`auto start --worktree runs the whole round in a new worktree${remoteBranch ? ", tracking a remote-only branch" : ""}`, { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { worktree: "feat/x", remoteBranch });
  assert.equal((await f.completed).code, 0, f.output());
  const worktree = realpathSync(`${f.root}-feat-x`);
  const upstream = spawnSync("git", ["rev-parse", "--abbrev-ref", "feat/x@{upstream}"], { cwd: worktree, encoding: "utf8" });
  assert.equal(upstream.stdout.trim(), remoteBranch ? "origin/feat/x" : "", "a remote-only branch is tracked, not recreated from HEAD");
  if (remoteBranch) {
    const commit = (cwd, ref) => spawnSync("git", ["rev-parse", ref], { cwd, encoding: "utf8" }).stdout.trim();
    assert.equal(commit(worktree, "HEAD"), commit(f.root, "refs/remotes/origin/feat/x"), "the worktree has the remote's commit, not the tag's");
  }
  assert.match(f.output(), /this session runs in worktree .*-feat-x; run pair status and pair stop there/);
  assert.equal(realpathSync(f.read("author.cwd")), worktree);
  for (const call of JSON.parse(f.read("calls.json"))) {
    assert.equal(realpathSync(call.cwd), worktree, "the reviewer reviews the author's worktree");
    assert.ok(!call.startedIn.startsWith(worktree), "a Codex reviewer starts outside it, so the worktree's .codex config isn't loaded");
  }
  assert.match(spawnSync("git", ["branch", "--show-current"], { cwd: worktree, encoding: "utf8" }).stdout, /^feat\/x$/m);
  assert.ok(existsSync(join(worktree, "AGENTS.md")), "pair init ran in the new worktree");
  assert.match(f.output(), /pair: wrote: .*AGENTS\.md/);
  assert.match(f.read("first.out"), /verdict changes/, "the review reached the author through the worktree's channel");
  const status = spawnSync(process.execPath, [CLI, "status"], { cwd: worktree, env: f.env, encoding: "utf8" }).stdout;
  const restart = /restart it: (.*)/.exec(status)?.[1] ?? "";
  assert.ok(restart.startsWith(`cd ${worktree} && pair start claude --claude `), status);
  assert.doesNotMatch(restart, /--worktree/, "after cd, --worktree would name a second worktree");
});

test("auto start --worktree sets up pair in the new worktree even when the main checkout has none", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "hold", worktree: "feat", initRoot: false });
  await until(() => existsSync(f.file("author.pid")), "author started");
  const worktree = realpathSync(`${f.root}-feat`);
  assert.match(f.output(), /\(new worktree, branch feat\); pair init runs there if its branch lacks the instructions/);
  assert.match(f.output(), /pair: wrote: .*-feat\/AGENTS\.md/);
  assert.ok(existsSync(join(worktree, ".claude", "skills", "pair", "SKILL.md")));
  assert.ok(!existsSync(join(f.root, "AGENTS.md")), "the main checkout is left alone");
  const stop = spawnSync(process.execPath, [CLI, "stop"], { cwd: worktree, env: f.env, encoding: "utf8" });
  assert.equal(stop.status, 0, stop.stderr);
});

test("pair ps lists a --worktree launcher under the worktree it runs", { timeout: 15_000, skip: spawnSync("ps", ["-p", String(process.pid)]).status !== 0 && "ps is blocked here" }, async (t) => {
  const f = fixture(t, { scenario: "hold", worktree: "feat" });
  await until(() => existsSync(f.file("author.pid")), "author started");
  const worktree = realpathSync(`${f.root}-feat`);
  const listing = (await f.command(["ps"])).stdout;
  const block = listing.split("\n\n").find((text) => text.includes(`start   ${f.launcher.pid} `));
  assert.ok(block?.startsWith(`${basename(worktree)}  `), listing);
  const stop = spawnSync(process.execPath, [CLI, "stop"], { cwd: worktree, env: f.env, encoding: "utf8" });
  assert.equal(stop.status, 0, stop.stderr);
});

test("auto start --worktree checks its input first, and reuses an existing worktree", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pair-auto-wt-")));
  const root = join(base, "repo");
  mkdirSync(root);
  const env = { ...process.env, CODEX_THREAD_ID: "", CLAUDECODE: "", PAIR_AGENT: "", PAIR_AUTO_ROLE: "", PAIR_HOME: join(base, "home"), XDG_STATE_HOME: join(base, "state"), PAIR_NO_UPDATE_CHECK: "1" };
  const run = (cwd, args, extra = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd, env: { ...env, ...extra }, encoding: "utf8" });
  const start = (...args) => run(root, ["start", "--as", "claude", "--claude", process.execPath, "--codex", process.execPath, ...args]);
  try {
    assert.match(start("--worktree", "feat").stderr, /--worktree needs a git repository/);
    const git = (...args) => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root }).status, 0);
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "base");
    for (const name of ["-x", "@{-1}", "a..b", "x.lock", "a b"]) {
      assert.match(start(`--worktree=${name}`).stderr, /is not a usable branch name/, name);
    }
    // Bad options, executables and socket settings fail before anything is created.
    const absent = (what) => {
      assert.ok(!existsSync(join(base, "repo-feat")), what);
      assert.equal(spawnSync("git", ["rev-parse", "--verify", "--quiet", "refs/heads/feat"], { cwd: root }).status, 1, what);
    };
    assert.match(start("--worktree", "feat", "--reviewer-effort", "bogus").stderr, /--reviewer-effort for codex must be one of/);
    absent("bad effort");
    assert.match(start("--worktree", "feat", "--claude", join(base, "missing-claude")).stderr, /claude executable not found/);
    absent("bad executable");
    assert.match(run(root, ["start", "--as", "claude", "--claude", process.execPath, "--codex", process.execPath, "--worktree", "feat"], { PAIR_AUTO_SOCKET_DIR: "relative" }).stderr, /PAIR_AUTO_SOCKET_DIR must be an absolute path/);
    absent("bad socket directory");
    // A reused worktree runs on whatever it has checked out (a ticket's branch gets renamed), and the summary
    // says what that is: fix/one and fix-one share a path, and a worktree can be switched or detached.
    // The registration stops each start after the summary and init, before any agent.
    git("worktree", "add", "-q", "-b", "fix/one", join(base, "repo-fix-one"));
    assert.equal(run(join(base, "repo-fix-one"), ["register"], { CODEX_THREAD_ID: "11111111-2222-4333-8444-555555555555" }).status, 0);
    assert.match(start("--worktree", "fix-one").stderr, /repo-fix-one \(existing worktree, branch fix\/one\)[\s\S]*a manual Codex session is registered here/);
    assert.equal(spawnSync("git", ["rev-parse", "--verify", "--quiet", "refs/heads/fix-one"], { cwd: root }).status, 1, "nothing is switched or created");
    assert.equal(spawnSync("git", ["checkout", "-q", "--detach"], { cwd: join(base, "repo-fix-one") }).status, 0);
    assert.match(start("--worktree", "fix/one").stderr, /repo-fix-one \(existing worktree, a detached HEAD at [0-9a-f]{12}\)[\s\S]*a manual Codex session is registered here/);
    // A branch on several remotes needs checkout.defaultRemote; nothing is created without it.
    for (const remote of ["r1", "r2"]) {
      assert.equal(spawnSync("git", ["init", "-q", "--bare", join(base, `${remote}.git`)]).status, 0);
      git("remote", "add", remote, join(base, `${remote}.git`));
      git("push", "-q", remote, "HEAD:refs/heads/dup");
    }
    git("fetch", "-q", "--all");
    assert.match(start("--worktree", "dup").stderr, /branch dup exists on several remotes \(r1, r2\); set checkout\.defaultRemote/);
    assert.ok(!existsSync(join(base, "repo-dup")));
    mkdirSync(join(base, "repo-plain"));
    assert.match(start("--worktree", "plain").stderr, /repo-plain already exists and isn't a worktree of this repository/);
    assert.match(run(root, ["status", "--worktree", "feat"]).stderr, /--worktree is only supported by pair start/);
    // An existing worktree is reused, and start then checks that worktree's channel, not this one's.
    // A tag with the branch's name must not make pair misread the branch (git's short form is heads/feat).
    git("worktree", "add", "-q", "-b", "feat", join(base, "repo-feat"));
    git("tag", "feat");
    assert.equal(run(join(base, "repo-feat"), ["register"], { CODEX_THREAD_ID: "11111111-2222-4333-8444-555555555555" }).status, 0);
    const reused = start("--worktree", "feat");
    assert.equal(reused.status, 1);
    assert.match(reused.stderr, /this session runs in worktree .*repo-feat; run pair status and pair stop there\n[\s\S]*pair: wrote: .*repo-feat\/AGENTS\.md[\s\S]*a manual Codex session is registered here/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("auto start refuses agent arguments outside its allowlists", () => {
  const root = mkdtempSync(join(tmpdir(), "pair-auto-args-"));
  const env = { ...process.env, CODEX_THREAD_ID: "", CLAUDECODE: "", PAIR_AGENT: "", PAIR_AUTO_ROLE: "", PAIR_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), PAIR_NO_UPDATE_CHECK: "1" };
  const start = (...args) => spawnSync(process.execPath, [CLI, "start", "--claude", process.execPath, "--codex", process.execPath, ...args], { cwd: root, env, encoding: "utf8" });
  try {
    const refused = (name, agent) => new RegExp(`can't pass "${name}" to the ${agent}`);
    for (const [args, message] of [
      [["--as", "claude", "stray"], /the author's CLI must be claude or codex \(got "stray"\)/],
      // Print and background modes, settings that replace pair's, directory switches, and a second terminator.
      ...["-p", "--print", "--output-format", "--settings=x.json", "--bg", "--background", "--desktop", "-w", "--worktree", "--"]
        .map((arg) => [["--as", "claude", "--", "--model", "opus", arg], refused(arg.split("=")[0], "claude author")]),
      // Subcommands even after an option's value, prompts, and directory switches.
      [["--as", "codex", "--", "exec"], /can't pass "exec" to the codex author: only options/],
      [["--as", "codex", "--", "--model", "m", "exec", "--help"], /can't pass "exec" to the codex author: only options/],
      [["--as", "codex", "--", "--search", "fix the bug"], /can't pass "fix the bug"/],
      ...["-C", "--cd", "--worktree", "--remote"].map((arg) => [["--as", "codex", "--", arg, "/elsewhere"], refused(arg, "codex author")]),
      [["--as", "claude", "--", "--add-dir", "a", "b"], /can't pass "b"/],
      [["--as", "codex", "--", "--model"], /--model for the codex author needs a value/],
      [["--as", "claude", "--", "--model="], /--model for the claude author needs a value/],
      [["--as", "codex", "--", "--search=yes"], /--search for the codex author takes no value/],
      // pair records the author's session only when it can know it, so it refuses to guess between selectors.
      [["--as", "claude", "--", "-c", "--resume", "x"], /at most one of --continue and --resume/],
      [["--as", "claude", "--", "-r", "a", "--resume=b"], /at most one of --continue and --resume/],
      [["--as", "claude", "--", "--fork-session"], /--fork-session for the claude author needs --resume or --continue/],
      // A codex author resumes only by ID, as the first author argument.
      ...[["resume"], ["resume", "--last"], ["resume", "my-session"]].map((args) => [["--as", "codex", "--", ...args], /resumes a codex author only by session ID/]),
      [["--as", "codex", "--", "resume", "01a18aac-6f8a-70d1-86ce-9728073a8693", "exec"], /can't pass "exec" to the codex author: only options/],
      [["--as", "codex", "--", "-m", "m", "resume", "01a18aac-6f8a-70d1-86ce-9728073a8693"], /can't pass "resume" to the codex author: only options/],
      // A reviewer gets nothing that changes its tools, permissions or sandbox.
      [["--as", "claude", "--reviewer-args=-c sandbox_mode=danger-full-access"], /-c for the codex reviewer must match/],
      [["--as", "claude", "--reviewer-args=--dangerously-bypass-approvals-and-sandbox"], refused("--dangerously-bypass-approvals-and-sandbox", "codex reviewer")],
      [["--as", "claude", "--reviewer-args=-c model_reasoning_effort=high"], /-c for the codex reviewer must match/],
      ...["--dangerously-skip-permissions", "--permission-mode", "--allowedTools", "--settings", "--plugin-dir", "--mcp-config"]
        .map((arg) => [["--as", "codex", `--reviewer-args=${arg} x`], refused(arg, "claude reviewer")]),
    ]) {
      const result = start(...args);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, message);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("successful reviewer cleanup also terminates leftover tool processes", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "retry", worker: "leaky" });
  assert.equal((await f.completed).code, 0, f.output());
  await until(() => !alive(Number(f.read("descendant.pid"))), "leftover tool gone");
});

test("a second launcher cannot take over a live worktree", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "hold" });
  await until(() => existsSync(f.file("author.pid")), "author started");
  // Refused before it asks anything; the socket it can't own still refuses a start that races past this check.
  await assert.rejects(f.command(["start", "--as", "codex", "--claude", f.fake, "--codex", f.fake]), /auto mode already runs in \S+ \(owner \d+\); run pair stop there first/);
  assert.ok(alive(Number(f.read("author.pid"))));
  await f.command(["stop"]);
});

test("Ctrl+C stops a running review and its tools", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", worker: "hang" });
  await until(() => existsSync(f.file("descendant.pid")), "worker started");
  f.launcher.kill("SIGINT");
  await f.completed;
  await until(() => !alive(Number(f.read("worker.pid"))) && !alive(Number(f.read("descendant.pid"))), "interrupt cleanup");
});

test("reset refuses an active auto review, then clears it after stop", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", worker: "hang" });
  await until(() => existsSync(f.file("worker.pid")), "reviewer started");
  assert.match((await f.command(["reset", "--dry-run"])).stdout, /would reset/);
  await assert.rejects(f.command(["stop", "--dry-run"]), /--dry-run is only supported by pair reset/);
  await assert.rejects(f.command(["reset"]), /Run pair stop first/);
  assert.ok(alive(Number(f.read("worker.pid"))));
  assert.match((await f.command(["status"])).stdout, /awaiting-review/);
  await f.command(["stop"]);
  assert.match((await f.command(["reset"])).stdout, /saved pending requests:/);
  const status = (await f.command(["status"])).stdout;
  assert.match(status, /claude-to-codex: idle/);
  assert.match(status, /codex-to-claude: idle/);
});

test("auto start rejects nested launches from agent shells", () => {
  const result = spawnSync(process.execPath, [CLI, "start", "--as", "claude"], {
    env: { ...process.env, CODEX_THREAD_ID: "11111111-1111-4111-8111-111111111111", PAIR_AUTO_ROLE: "", PAIR_AUTO_RUN: "", PAIR_NO_UPDATE_CHECK: "1" }, encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /outside Claude or Codex/);
});

test("a reviewer spawn failure preserves the pending request and doesn't use up a launch", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "hold", pairArgs: ["--max-reviews", "1"] });
  await until(() => existsSync(f.file("author.pid")), "author started");
  // Supply a body without relying on the interactive author's stdin.
  writeFileSync(f.file("request.md"), "Review a.ts");
  const sent = (await f.command(["send", "request", "--as", "claude", f.file("request.md")])).stdout.trim().replace("sent: ", "");
  const fake = readFileSync(f.fake);
  rmSync(f.fake);
  await assert.rejects(f.call({ action: "review", run: f.state().run, file: sent }, 10_000), /ENOENT/);
  const status = (await f.command(["status"])).stdout;
  assert.match(status, /awaiting-review/);
  assert.match(status, /reviewer launches this run: 0 of 1/, "no reviewer process started, so none is counted");
  writeFileSync(f.fake, fake);
  chmodSync(f.fake, 0o700);
  await f.call({ action: "review", run: f.state().run, file: sent }, 10_000);
  assert.match((await f.command(["status"])).stdout, /reviewer launches this run: 1 of 1/, "the first real launch still fits");
  await f.command(["stop"]);
});

test("duplicate dispatches share one running reviewer", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", worker: "hang" });
  await until(() => existsSync(f.file("worker.pid")), "reviewer started");
  const state = f.state();
  const home = join(f.env.PAIR_HOME, readdirSync(f.env.PAIR_HOME)[0], "claude-to-codex");
  const file = join(home, readdirSync(home)[0], "001-request.md");
  const duplicate = f.call({ action: "review", run: state.run, file }, 10_000).catch((error) => error);
  await pause(150);
  assert.equal(JSON.parse(f.read("calls.json")).length, 1);
  await f.command(["stop"]);
  assert.ok(await duplicate instanceof Error);
});

test("launcher emergency cleanup handles a killed guardian", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", worker: "hang" });
  await until(() => existsSync(f.file("descendant.pid")), "worker started");
  const pids = ["author.pid", "worker.pid", "descendant.pid"].map((name) => Number(f.read(name)));
  process.kill(f.state().guardianPid, "SIGKILL");
  await f.completed;
  await until(() => pids.every((pid) => !alive(pid)), "emergency cleanup");
});

test("heartbeat expiry cleans a hung launcher's workers", { timeout: 20_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", worker: "hang", timeout: 15 });
  await until(() => existsSync(f.file("descendant.pid")), "worker started");
  const pids = ["author.pid", "worker.pid", "descendant.pid"].map((name) => Number(f.read(name)));
  f.launcher.kill("SIGSTOP");
  try { await until(() => pids.every((pid) => !alive(pid)), "heartbeat cleanup", 10_000); }
  finally { f.launcher.kill("SIGCONT"); }
  await f.completed;
});

test("guardian survives a system sleep that suspends it and the launcher past the heartbeat deadline", { timeout: 20_000 }, async (t) => {
  const f = fixture(t, { scenario: "hold" });
  await until(() => existsSync(f.file("author.pid")), "author started");
  const guardian = f.state().guardianPid;
  // A sleeping Mac suspends every process while Node's monotonic clock keeps counting.
  f.launcher.kill("SIGSTOP");
  process.kill(guardian, "SIGSTOP");
  try { await pause(6500); }
  finally { process.kill(guardian, "SIGCONT"); f.launcher.kill("SIGCONT"); }
  await pause(2200);
  assert.ok(alive(Number(f.read("author.pid"))), "waking up must not terminate the author");
  await f.command(["stop"]);
});

test("a review's time limit doesn't count a system sleep", { timeout: 25_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", worker: "hang", timeout: 4 });
  await until(() => existsSync(f.file("worker.pid")), "reviewer started");
  const guardian = f.state().guardianPid;
  f.launcher.kill("SIGSTOP");
  process.kill(guardian, "SIGSTOP");
  try { await pause(6000); }
  finally { process.kill(guardian, "SIGCONT"); f.launcher.kill("SIGCONT"); }
  await pause(1500);
  assert.ok(!existsSync(f.file("first.error")), "six seconds asleep don't use up a four-second limit");
  await until(() => existsSync(f.file("first.error")), "the limit still applies to time awake");
  assert.match(f.read("first.error"), /timed out/);
  await f.command(["stop"]);
});

test("a review launched as the Mac wakes gets no credit for the sleep before it", { timeout: 25_000 }, async (t) => {
  const f = fixture(t, { scenario: "hold", worker: "hang", timeout: 2 });
  await until(() => existsSync(f.file("author.env.json")), "author started");
  const guardian = f.state().guardianPid;
  process.kill(guardian, "SIGSTOP");
  let output = "";
  let ended;
  try {
    // The owner queues the launch while the guardian sleeps; the guardian handles it on waking.
    const send = spawn(process.execPath, [CLI, "send", "request", "--as", "claude", "--to", "codex", "-"], { cwd: f.root, env: { ...f.env, ...JSON.parse(f.read("author.env.json")) } });
    for (const stream of [send.stdout, send.stderr]) stream.on("data", (chunk) => { output += chunk; });
    ended = new Promise((resolve) => send.once("close", resolve));
    send.stdin.end("## Summary\nx");
    await pause(6000);
  } finally { process.kill(guardian, "SIGCONT"); }
  const woke = Date.now();
  await ended;
  assert.match(output, /timed out/);
  assert.ok(Date.now() - woke < 4500, `a two-second limit ended ${Date.now() - woke}ms after waking`);
  await f.command(["stop"]);
});

// Runs a pair command as the session's author would, with its environment.
function asAuthor(f, args, input) {
  const child = spawn(process.execPath, [CLI, ...args], { cwd: f.root, env: { ...f.env, ...JSON.parse(f.read("author.env.json")) } });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
  const done = new Promise((resolve) => child.once("close", (code) => resolve({ code, output })));
  child.stdin.end(input ?? "");
  return done;
}

test("a Codex author's command line points at its instructions and names no pair command", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { author: "codex", scenario: "hold" });
  await until(() => existsSync(f.file("author.args.json")), "author started");
  const args = JSON.parse(f.read("author.args.json"));
  assert.ok(!args.some((arg) => /pair (wait|send)/.test(arg)), "no pair command on the author's command line, where pkill -f would match it");
  const file = JSON.parse(f.read("author.env.json")).PAIR_AUTO_PROMPT_FILE;
  assert.equal(args.at(-2), "--");
  // If pair brief fails, the file it prints: the instructions, then this launch's task (here, waiting for one).
  const brief = join(dirname(file), "brief.md");
  assert.ok(args.at(-1).includes(`read the instruction file at ${JSON.stringify(brief)}`));
  assert.equal(readFileSync(brief, "utf8"), `${readFileSync(file, "utf8")}\n\nWait for the user's task.`);
  assert.ok(args.some((arg) => arg.startsWith("shell_environment_policy.set.PAIR_AUTO_PROMPT_FILE=")), "commands on Codex's shared daemon get the path too");
  const prompt = f.read("author.prompt");
  assert.ok(prompt.includes(FAILED_REVIEW_RULE.replaceAll("{{AGENT}}", "codex")));
  assert.match(prompt, /Never append & to a pair command/);
  await f.command(["stop"]);
  // The launcher removes the run directory after closing the socket that carried the stop reply.
  assert.equal((await f.completed).code, 0, f.output());
  assert.ok(!existsSync(file), "the file goes with its run");
});

test("an auto author's extra pair wait neither idles nor takes the managed send's verdict", { timeout: 20_000 }, async (t) => {
  const f = fixture(t, { scenario: "hold", worker: "gated-release" });
  await until(() => existsSync(f.file("author.env.json")), "author started");
  const send = asAuthor(f, ["send", "request", "--as", "claude", "-"], "## Summary\nx");
  await until(() => existsSync(f.file("worker.pid")), "review running");
  const extra = asAuthor(f, ["wait", "--as", "claude", "--timeout", "30"]);
  await pause(300);
  writeFileSync(f.file("release"), "");
  const [sent, waited] = await Promise.all([send, extra]);
  assert.equal(sent.code, 0, sent.output);
  assert.match(sent.output, /verdict approve/, "the send still delivers its verdict");
  assert.equal(waited.code, 0, waited.output);
  assert.equal(JSON.parse(f.read("calls.json")).length, 1, "the extra wait joined the round instead of starting another");
  const started = Date.now();
  const idle = await asAuthor(f, ["wait", "--as", "claude", "--timeout", "30"]);
  assert.match(idle.output, /^pair: no message for claude yet\. In auto mode pair send returns the review itself/);
  assert.ok(Date.now() - started < 3000, "an auto author's wait doesn't idle");
  await f.command(["stop"]);
});

test("an approval from an explicit retry is in pair history before any further request", { timeout: 20_000 }, async (t) => {
  const f = fixture(t, { scenario: "retry", worker: "failfirst" });
  assert.equal((await f.completed).code, 0, f.output());
  assert.match(f.read("retry.out"), /verdict approve/);
  const [id] = readdirSync(join(f.env.PAIR_HOME, readdirSync(f.env.PAIR_HOME)[0], "claude-to-codex"));
  assert.ok(id, "the retry left its verdict in the lane for the next request to archive");
  assert.match((await f.command(["history"])).stdout, new RegExp(`^${id}  claude-to-codex  approved  2 messages`, "m"));
  assert.match((await f.command(["history", id])).stdout, new RegExp(`^== thread ${id} · claude-to-codex · approved ==`));
});

test("an author killed out from under its session leaves the restart command in the terminal and in status", { timeout: 20_000 }, async (t) => {
  const f = fixture(t, { scenario: "hold" });
  await until(() => existsSync(f.file("author.pid")), "author started");
  process.kill(Number(f.read("author.pid")), "SIGKILL");
  await f.completed;
  assert.match(f.output(), /pair: the claude author ended unexpectedly \(SIGKILL\); stopping this session\n {2}last author session: \S+[^\n]*\n {2}restart it: cd .* pair start /);
  // A stale socket, as when the owner itself was killed: status still says how to resume.
  const previous = process.env.PAIR_AUTO_SOCKET_DIR;
  process.env.PAIR_AUTO_SOCKET_DIR = f.socketDir;
  let socket;
  try { socket = autoSocketPath(f.stateDir()); }
  finally {
    if (previous === undefined) delete process.env.PAIR_AUTO_SOCKET_DIR;
    else process.env.PAIR_AUTO_SOCKET_DIR = previous;
  }
  const holder = spawn(process.execPath, ["-e", `require("node:net").createServer().listen(${JSON.stringify(socket)}, () => console.log("up"))`]);
  await new Promise((resolve) => holder.stdout.once("data", resolve));
  holder.kill("SIGKILL");
  await new Promise((resolve) => holder.once("close", resolve));
  try {
    const { stdout } = await f.command(["status"]);
    assert.match(stdout, /owner unavailable; stale socket .* remove it before restarting\n {2}last author session: [^\n]*\n {2}restart it: /);
  } finally { rmSync(socket, { force: true }); }
});

test("standard help describes auto mode", () => {
  const result = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /pair start \[AUTHOR_CLI \[REVIEWER_CLI\]\]/);
  assert.match(result.stdout, /pair stop/);
  assert.match(result.stdout, /--reviewer-model MODEL/);
  assert.match(result.stdout, /--reviewer-effort LEVEL/);
});

test("guardian heartbeat ignores forward wall-clock jumps", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "hold", clockJumps: true });
  await until(() => existsSync(f.file("author.pid")), "author started");
  await pause(2200); // Several watchdog ticks while Date.now() jumps by a minute on every call.
  assert.ok(alive(Number(f.read("author.pid"))), "wall-clock changes must not terminate the author");
  await f.command(["stop"]);
});

test("Claude author gets one canonical socket allow rule and persistent instructions", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "hold" });
  await until(() => existsSync(f.file("author.args.json")), "author started");
  const args = JSON.parse(f.read("author.args.json"));
  const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
  assert.deepEqual(settings.sandbox.filesystem.allowWrite, [join(f.env.PAIR_HOME, channelName(realpathSync(f.root)))], "write access to its own channel only");
  const allowed = settings.sandbox.network.allowUnixSockets;
  assert.equal(allowed.length, 1);
  assert.equal(allowed[0], join(realpathSync(f.socketDir), readdirSync(f.socketDir)[0]));
  assert.ok(!args.includes("--append-system-prompt"));
  assert.ok(!args.some((arg) => /pair (wait|send)/.test(arg)), "no pair command on the author's command line, where pkill -f would match it");
  const prompt = f.read("author.prompt");
  assert.match(prompt, /run_in_background: true/);
  // One rule for a failed review, in the author's system prompt and in the instructions agents read.
  assert.ok(prompt.includes(FAILED_REVIEW_RULE.replaceAll("{{AGENT}}", "claude")));
  const instructions = readFileSync(join(import.meta.dirname, "..", "prompts", "pair.md"), "utf8").replace(/\s+/g, " ");
  assert.ok(instructions.includes(FAILED_REVIEW_RULE), "prompts/pair.md states the same failed-review rule");
  await f.command(["stop"]);
});

const NEW_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("a new Claude author gets an ID that pair start, status and stop report, with a restart command", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "hold", reviewerModel: "m1", authorArgs: ["--model", "opus"] });
  await until(() => existsSync(f.file("author.args.json")), "author started");
  const args = JSON.parse(f.read("author.args.json"));
  const id = args[args.indexOf("--session-id") + 1];
  assert.match(id, NEW_ID);
  assert.match(f.output(), /pair: start auto mode in .*; pair init runs there first\n/, "the fixture's directory has no instructions");
  assert.ok(existsSync(join(f.root, "AGENTS.md")) && existsSync(join(f.root, ".claude", "skills", "pair", "SKILL.md")));
  assert.match(f.output(), new RegExp(`pair: start auto mode in .*\npair:   author claude · session ${id} \\(new\\)\npair:   reviewer codex · model m1 · effort CLI default\npair:   review time limit 5s per round · reviewer launches no limit\n`), "every setting pair reviewer can save is shown before the start is confirmed");
  assert.match((await f.command(["status"])).stdout, new RegExp(`author session: ${id} \\(new\\)`));
  const stopped = (await f.command(["stop"])).stdout;
  assert.match(stopped, new RegExp(`last author session: ${id} \\(picked by pair, .*; pair doesn't check that it still exists\\)`));
  assert.equal(/restart it: (.*)/.exec(stopped)?.[1], `cd ${realpathSync(f.root)} && pair start claude --claude ${f.fake} --codex ${f.fake} --timeout 5 --grace 0.15 --reviewer-model m1 -- --model opus --resume ${id}`);
  await f.completed;
  assert.match((await f.command(["status"])).stdout, new RegExp(`auto mode: stopped\n  last author session: ${id}`), "the record outlives the run");
});

test("a resumed Claude author keeps the ID it was given, and its prompts never name a run's path", { timeout: 15_000 }, async (t) => {
  const id = "26ec38ba-37d4-41b2-9016-d8885231d54a";
  const f = fixture(t, { scenario: "hold", authorArgs: [`--resume=${id}`, "-n", "fix"] });
  await until(() => existsSync(f.file("author.args.json")), "author started");
  const args = JSON.parse(f.read("author.args.json"));
  assert.ok(args.includes(`--resume=${id}`) && !args.includes("--session-id"), "a resumed conversation keeps its own ID");
  // Claude reuses a resumed conversation's recorded system prompt, so it can't name this run's wrapper. The new
  // user turn on each launch points a conversation recorded by an older pair at the current one; this checks
  // that pair sends it, not that the model follows it.
  const prompt = f.read("author.prompt");
  assert.match(prompt, /The pair CLI is "\$PAIR_BIN"/);
  assert.match(args.at(-1), /Run pair as "\$PAIR_BIN" in this launch; an absolute .*bin\/pair path from an earlier launch no longer exists/);
  assert.match(args.at(-1), /In this launch your pair name is claude and your reviewer is codex: pass --as claude --to codex/, "a recorded prompt may name another pairing");
  for (const text of [prompt, args.at(-1)]) assert.ok(!text.includes(f.stateDir()), "no run-specific path");
  assert.ok(existsSync(f.read("author.bin")), "PAIR_BIN names this run's live wrapper");
  assert.match((await f.command(["status"])).stdout, new RegExp(`author session: ${id} \\(resumed\\)`));
  assert.match((await f.command(["stop"])).stdout, new RegExp(` -- -n fix --resume ${id}$`, "m"));
});

test("Claude SessionStart follows /clear and /resume without a send, even across a reviewer change", { timeout: 20_000 }, async (t) => {
  const old = "10f93495-0000-4000-8000-000000000001";
  const cleared = "0675fb4e-0000-4000-8000-000000000002";
  const f = fixture(t, { scenario: "switch", reviewerModel: "first", authorArgs: ["--resume", old] });
  await until(() => existsSync(f.file("author.args.json")), "author started");
  const args = JSON.parse(f.read("author.args.json"));
  const [hook] = JSON.parse(args[args.indexOf("--settings") + 1]).hooks.SessionStart;
  const [handler] = hook.hooks;
  assert.equal(handler.type, "command");
  assert.match("clear", new RegExp(hook.matcher));
  assert.match("resume", new RegExp(hook.matcher));
  assert.doesNotMatch("fork", new RegExp(hook.matcher));
  const env = { ...f.env, ...JSON.parse(f.read("author.env.json")), CLAUDE_CODE_SESSION_ID: old };
  const report = (fields, extra = {}, cwd = f.root) => {
    const input = JSON.stringify({ hook_event_name: "SessionStart", source: "clear", session_id: cleared, ...fields });
    const result = spawnSync("/bin/sh", ["-c", handler.command], { input, cwd, env: { ...env, ...extra }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "", "no hook context or handoff text");
  };
  report({}, { PAIR_AUTO_RUN: "stale" });
  report({}, {}, f.socketDir);
  report({ agent_id: "child" });
  report({ hook_event_name: "SessionEnd" });
  report({ source: "fork" });
  report({ session_id: "invalid" });
  assert.equal(authorRecord(f).session, old);
  report({ source: "resume", session_id: "12222222-0000-4000-8000-000000000003" });
  assert.equal(authorRecord(f).session, "12222222-0000-4000-8000-000000000003");
  report({});
  assert.match((await f.command(["status"])).stdout, new RegExp("author session: " + cleared));
  assert.equal(authorRecord(f).worked, undefined);
  assert.equal(authorRecord(f).delivered, undefined);
  writeFileSync(f.file("exit"), "");
  assert.equal((await f.completed).code, 0, f.output());
  assert.ok(f.output().includes("last author session: " + cleared));
  assert.ok(authorRecord(f).restart.endsWith("--reviewer-model first -- --resume " + cleared));
  for (const model of ["first", "second"]) {
    const next = startAgain(f, ["claude", "--resume", "--reviewer-model", model]);
    assert.equal(next.status, 0, next.stderr);
    assert.deepEqual(JSON.parse(f.read("author.args.json")).slice(0, 2), ["--resume", cleared]);
    assert.ok(authorRecord(f).start.includes(model));
  }
});

test("pair doesn't name a --continue author's conversation", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "hold", authorArgs: ["-c"] });
  await until(() => existsSync(f.file("author.args.json")), "author started");
  const args = JSON.parse(f.read("author.args.json"));
  assert.ok(args.includes("-c") && !args.includes("--session-id"));
  assert.match((await f.command(["status"])).stdout, /author session: unknown until the author reports it with pair brief or a review request \(--continue: Claude's newest conversation in this worktree\)/);
  const stopped = (await f.command(["stop"])).stdout;
  assert.match(stopped, /last author session: unknown \(--continue/);
  assert.doesNotMatch(stopped, /restart it/);
});

for (const [author, authorArgs] of [["claude", ["-c"]], ["codex", []]]) {
  test(`a ${author} author's first review request reports its conversation, which pair stop can resume`, { timeout: 15_000 }, async (t) => {
    const id = "0c8b6a3e-ff15-49a6-915b-b3884cabde5f";
    const f = fixture(t, { author, scenario: "review", authorArgs, extraEnv: { TEST_AUTHOR_SESSION: id } });
    await until(() => existsSync(f.file("first.out")), "first round");
    assert.match((await f.command(["status"])).stdout, new RegExp(`author session: ${id} \\(reported by the author\\)`));
    const stopped = (await f.command(["stop"])).stdout;
    assert.match(stopped, new RegExp(`last author session: ${id} \\(reported by the author, `));
    assert.match(stopped, new RegExp(author === "claude" ? ` -- --resume ${id}$` : ` -- resume ${id}$`, "m"), "-c is replaced, not kept");
  });
}

test("pair ignores an author ID that isn't a UUID, and a stale one from pair start's own environment", { timeout: 15_000 }, async (t) => {
  for (const extraEnv of [{ TEST_AUTHOR_SESSION: "not-a-uuid" }, { CLAUDE_CODE_SESSION_ID: "0c8b6a3e-ff15-49a6-915b-b3884cabde5f" }]) {
    const f = fixture(t, { scenario: "review", authorArgs: ["-c"], extraEnv });
    await until(() => existsSync(f.file("first.out")), "first round");
    assert.match((await f.command(["status"])).stdout, /author session: unknown until/, JSON.stringify(extraEnv));
    await f.command(["stop"]);
  }
});

for (const [label, env, addDir] of [
  // A slow probe runs before the guardian, whose heartbeat it would otherwise hold up past its five seconds.
  ["a slow codex-cli 0.178.0", { TEST_CODEX_VERSION: "codex-cli 0.178.0", TEST_CODEX_VERSION_DELAY: "6500" }, false],
  ["a failed probe", { TEST_CODEX_VERSION: "codex-cli 0.178.0", TEST_CODEX_VERSION_STATUS: "1" }, true],
  ["a wrapper's own version before codex-cli 0.177.4", { TEST_CODEX_VERSION: "wrapper 9.9.9\ncodex-cli 0.177.4" }, true],
]) {
  test(`a resumed Codex author gets --add-dir only below 0.178, which refuses one it can't confirm: ${label}`, { timeout: 30_000 }, async (t) => {
    const id = "01a18aac-6f8a-70d1-86ce-9728073a8694";
    const f = fixture(t, { author: "codex", scenario: "hold", authorArgs: ["resume", id], extraEnv: env });
    await until(() => existsSync(f.file("author.args.json")), "author started", 20_000);
    const args = JSON.parse(f.read("author.args.json"));
    assert.deepEqual(args.slice(0, 4), ["resume", id, "--cd", realpathSync(f.root)]);
    assert.equal(args.includes("--add-dir"), addDir);
    await f.command(["stop"]);
  });
}

test("Ctrl-C while pair start reads the Codex version leaves no socket behind", { timeout: 40_000 }, async (t) => {
  const id = "01a18aac-6f8a-70d1-86ce-9728073a8695";
  const f = fixture(t, { author: "codex", scenario: "brief", extraEnv: { TEST_AUTHOR_SESSION: id } });
  assert.equal((await f.completed).code, 0, f.output());
  const start = spawn(process.execPath, [CLI, "start", "codex", "--resume", "--claude", f.fake, "--codex", f.fake, "--grace", "0.15", "-y"], {
    cwd: f.root, env: { ...f.env, TEST_SCENARIO: "brief", TEST_AUTHOR_SESSION: id, TEST_CODEX_VERSION_DELAY: "5000" }, stdio: "ignore",
  });
  const exited = new Promise((resolve) => start.once("close", resolve));
  await until(() => existsSync(f.file("version.calls")), "pair start reads the Codex version");
  start.kill("SIGINT");
  await exited;
  const again = startAgain(f, ["codex", "--resume"], { TEST_AUTHOR_SESSION: id });
  assert.equal(again.status, 0, again.stderr);
});

test("Codex stop warns about a live writer but a stale lock alone never prevents resume", { timeout: 15_000 }, async (t) => {
  const id = "01a18aac-6f8a-70d1-86ce-9728073a8693";
  const f = fixture(t, { author: "codex", scenario: "hold", authorArgs: ["resume", id], setup({ root, env }) {
    env.CODEX_HOME = join(root, "codex");
    env.PATH = root + ":" + env.PATH;
    mkdirSync(join(env.CODEX_HOME, "thread-writer-locks"), { recursive: true });
    writeFileSync(join(env.CODEX_HOME, "thread-writer-locks", id + ".lock"), "");
    writeFileSync(join(root, "lsof"), `#!/bin/sh
test "$5" = "$CODEX_HOME/thread-writer-locks/${id}.lock" && test -f "$TEST_ROOT/live" || exit 1
printf 'p1234\\nccodex\\nf30\\n'
`, { mode: 0o700 });
  } });
  await until(() => existsSync(f.file("author.args.json")), "stale lock did not block");
  writeFileSync(f.file("live"), "");
  const { stdout } = await f.command(["stop"]);
  assert.match(stdout, /restart it:/);
  assert.match(stdout, /warning: Codex \(PID 1234\).*writer lock file open/);
  await f.completed;
  assert.ok(existsSync(join(f.env.CODEX_HOME, "thread-writer-locks", id + ".lock")));
});

test("a codex author resumes by ID, and pair stop can resume it again", { timeout: 15_000 }, async (t) => {
  const id = "01a18aac-6f8a-70d1-86ce-9728073a8693";
  const f = fixture(t, { author: "codex", scenario: "hold", authorArgs: ["resume", id, "-m", "fixture-model"] });
  await until(() => existsSync(f.file("author.args.json")), "author started");
  const args = JSON.parse(f.read("author.args.json"));
  assert.deepEqual(args.slice(0, 6), ["resume", id, "-m", "fixture-model", "--cd", realpathSync(f.root)], "--cd keeps a resumed session in this worktree");
  assert.equal(args.at(-2), "--", "the prompt is its new message");
  // A session on Codex's shared app-server daemon doesn't get the author's environment: pair's variables also go in as config.
  assert.deepEqual(args.slice(6, 8), ["--add-dir", join(f.env.PAIR_HOME, channelName(realpathSync(f.root)))], "write access to its own channel only");
  const config = Object.fromEntries(args.slice(8, -2).map((arg, i, all) => i % 2 ? [] : (assert.equal(arg, "-c"), all[i + 1].split(/=(.*)/s).slice(0, 2))).filter((pair) => pair.length));
  const env = JSON.parse(f.read("author.env.json"));
  for (const name of ["PAIR_AGENT", "PAIR_PARTNER", "PAIR_AUTO_ROLE", "PAIR_AUTO_RUN", "PAIR_AUTO_OWNER", "PAIR_BIN", "PAIR_HOME"]) {
    assert.equal(config[`shell_environment_policy.set.${name}`], JSON.stringify(env[name]), name);
  }
  assert.match((await f.command(["status"])).stdout, new RegExp(`author session: ${id} \\(resumed\\)`));
  assert.match((await f.command(["stop"])).stdout, new RegExp(` -- resume ${id} -m fixture-model$`, "m"));
});

test("an author that can't start is reported instead of a silent exit", { timeout: 15_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), "pair-auto-spawn-"));
  const socketDir = mkdtempSync("/tmp/pair-at-");
  const broken = join(root, "broken-codex");
  writeFileSync(broken, "#!/nonexistent/interpreter\n");
  chmodSync(broken, 0o700);
  const env = { ...process.env, CODEX_THREAD_ID: "", CLAUDECODE: "", PAIR_AGENT: "", PAIR_AUTO_ROLE: "", PAIR_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), PAIR_AUTO_SOCKET_DIR: socketDir, PAIR_NO_UPDATE_CHECK: "1" };
  try {
    const result = spawnSync(process.execPath, [CLI, "start", "--as", "codex", "--codex", broken, "--claude", process.execPath], { cwd: root, env, encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /pair: the codex author couldn't start: .*ENOENT/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(socketDir, { recursive: true, force: true });
  }
});

/** Writes the author record pair keeps for root, as an earlier session would have. */
function recordAuthor(root, stateHome, record) {
  const real = realpathSync(root);
  const dir = join(stateHome, "pair", `${basename(real)}-${createHash("sha1").update(real).digest("hex").slice(0, 8)}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "author.json"), JSON.stringify({ worktree: real, learned: "author-env", note: null, at: "2026-10-30T00:00:00.000Z", restart: "cd x && pair start", ...record }));
}

test("pair reviewer without a session saves only for a conversation pair can resume, and keeps the restart command's words literal", () => {
  const root = mkdtempSync(join(tmpdir(), "pair-save-"));
  const socketDir = mkdtempSync("/tmp/pair-at-");
  try {
    const env = { ...process.env, CODEX_THREAD_ID: "", CLAUDECODE: "", PAIR_AUTO_ROLE: "", PAIR_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), PAIR_AUTO_SOCKET_DIR: socketDir };
    const reviewer = (...args) => spawnSync(process.execPath, [CLI, "reviewer", ...args], { cwd: root, env, encoding: "utf8" });
    // A new author that never reported its conversation: nothing could resume with saved settings.
    recordAuthor(root, env.XDG_STATE_HOME, { backend: "codex", session: null, restart: null, start: ["codex"] });
    assert.match(reviewer("--reviewer-model", "m").stderr, /pair doesn't know its last conversation's ID, so nothing here can resume with saved settings; give them to pair start/);
    const id = "0c8b6a3e-ff15-49a6-915b-b3884cabde5f";
    const start = ["claude", "--codex", "/opt/a$&b/codex", "--reviewer-model", "old"];
    const restart = `cd x && pair start ${start.map(shellWord).join(" ")} -- --resume ${id}`;
    recordAuthor(root, env.XDG_STATE_HOME, { backend: "claude", session: id, restart, start });
    const saved = reviewer("--reviewer-model", "new");
    assert.equal(saved.status, 0, saved.stderr);
    const record = JSON.parse(readFileSync(join(env.XDG_STATE_HOME, "pair", readdirSync(join(env.XDG_STATE_HOME, "pair"))[0], "author.json"), "utf8"));
    assert.deepEqual(record.start, ["claude", "--codex", "/opt/a$&b/codex", "--reviewer-model", "new"]);
    assert.equal(record.restart, `cd x && pair start claude --codex '/opt/a$&b/codex' --reviewer-model new -- --resume ${id}`, "$& copied, not expanded");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(socketDir, { recursive: true, force: true });
  }
});

test("a reviewer model can't start with -: saved arguments would read it as an option", () => {
  assert.throws(() => checkSettings("codex", { model: "--reviewer-effort" }), /not starting with -/);
  assert.doesNotThrow(() => checkSettings("codex", { model: "gpt-6.2-sol" }));
});

test("withRecordedSession gives a guided resume its session's pair start arguments, when the record has them", () => {
  const root = mkdtempSync(join(tmpdir(), "pair-record-"));
  const states = mkdtempSync(join(tmpdir(), "pair-states-"));
  try {
    const id = "0c8b6a3e-ff15-49a6-915b-b3884cabde5f";
    const real = realpathSync(root);
    const stateDir = join(states, "pair", `${basename(real)}-${createHash("sha1").update(real).digest("hex").slice(0, 8)}`);
    recordAuthor(root, states, { backend: "claude", session: id });
    assert.equal(withRecordedSession("claude", [], stateDir, real).start, undefined, "an older record");
    recordAuthor(root, states, { backend: "claude", session: id, start: ["claude", "--reviewer-model", "m"] });
    assert.deepEqual(withRecordedSession("claude", [], stateDir, real).start, ["claude", "--reviewer-model", "m"]);
    recordAuthor(root, states, { backend: "claude", session: id, start: ["claude", 1] });
    assert.throws(() => withRecordedSession("claude", [], stateDir, real), /no author conversation is recorded/, "a malformed record is no record");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(states, { recursive: true, force: true });
  }
});

for (const author of ["claude", "codex"]) {
  test(`pair start --resume resumes the ${author} author's last recorded conversation`, { timeout: 15_000 }, async (t) => {
    const id = "0c8b6a3e-ff15-49a6-915b-b3884cabde5f";
    const f = fixture(t, { author, scenario: "hold", pairArgs: ["--resume"], authorArgs: ["--model", "m"], setup: ({ root, env }) => recordAuthor(root, env.XDG_STATE_HOME, { backend: author, session: id }) });
    await until(() => existsSync(f.file("author.args.json")), "author started");
    const args = JSON.parse(f.read("author.args.json"));
    if (author === "claude") {
      assert.deepEqual(args.slice(0, 4), ["--model", "m", "--resume", id]);
      assert.ok(!args.includes("--session-id"));
    } else {
      assert.deepEqual(args.slice(0, 4), ["resume", id, "--model", "m"]);
    }
    assert.match(f.output(), new RegExp(`author ${author} · session ${id} \\(resumed: the last author conversation here, recorded 2026-10-30T00:00:00.000Z\\)`));
    assert.match((await f.command(["status"])).stdout, new RegExp(`author session: ${id} \\(resumed\\)`));
    await f.command(["stop"]);
  });
}

test("pair start --resume refuses without a usable record, or with a selector of its own", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pair-auto-resume-")));
  const stateHome = join(root, "state");
  const env = { ...process.env, CODEX_THREAD_ID: "", CLAUDECODE: "", PAIR_AGENT: "", PAIR_AUTO_ROLE: "", PAIR_AUTO_RUN: "", PAIR_HOME: join(root, "home"), XDG_STATE_HOME: stateHome, PAIR_NO_UPDATE_CHECK: "1" };
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, env, encoding: "utf8" });
  const start = (as, ...args) => run("start", "--as", as, "--claude", process.execPath, "--codex", process.execPath, "--resume", ...args);
  const id = "0c8b6a3e-ff15-49a6-915b-b3884cabde5f";
  try {
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: root }).status, 0);
    assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "base"], { cwd: root }).status, 0);
    const refused = (result, message) => {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, message);
      assert.doesNotMatch(result.stderr, /pair: start auto mode/, "refused before the summary");
    };
    refused(start("claude"), /no author conversation is recorded for .*; start without --resume/);
    refused(run("status", "--resume"), /--resume is only supported by pair start/);
    refused(start("claude", "--worktree", "feat"), /--resume needs an existing worktree; .*-feat doesn't exist yet/);
    recordAuthor(root, stateHome, { backend: "codex", session: id });
    refused(start("claude"), /the last author in .* was codex, not claude/);
    refused(start("codex", "--", "resume", id), /pair start --resume picks the conversation; drop the resume after --/);
    recordAuthor(root, stateHome, { backend: "claude", session: id });
    for (const selector of [["-c"], ["--resume", id], [`--resume=${id}`]]) {
      refused(start("claude", "--", ...selector), /pair start --resume picks the conversation; drop the --continue or --resume after --/);
    }
    recordAuthor(root, stateHome, { backend: "claude", session: null, learned: null, note: "--continue: Claude's newest conversation in this worktree", restart: null });
    refused(start("claude"), /the last claude author in .* has no known conversation ID \(--continue: Claude's newest conversation in this worktree\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(`${root}-feat`, { recursive: true, force: true });
  }
});

test("denied control-socket access names Claude's required setting and preserves the request", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", denySocket: true });
  await until(() => existsSync(f.file("first.error")), "connection denial delivered");
  assert.match(f.read("first.error"), /sandbox.network.allowUnixSockets/);
  assert.match(f.read("first.error"), /The request remains on disk/);
  assert.match(f.read("first.error"), new RegExp(realpathSync(f.socketDir)));
  assert.match((await f.command(["status"])).stdout, /awaiting-review/);
  assert.ok(!existsSync(f.file("calls.json")), "denied dispatch must not start a reviewer");
  await f.command(["stop"]);
});

for (const killed of ["author", "launcher"]) {
  test(`tty state is restored after ${killed} SIGKILL`, {
    timeout: 15_000,
    skip: spawnSync("python3", ["--version"]).status !== 0 && "Python is needed for the PTY harness",
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), "pair-tty-test-"));
    const socketDir = mkdtempSync("/tmp/pair-at-");
    const fake = join(root, "fake-agent");
    writeFileSync(fake, `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.TEST_ROOT + '/author.pid', String(process.pid));\nprocess.stdin.setRawMode(true);\nconsole.log('TTY_READY');\nsetInterval(() => {}, 1000);\n`);
    chmodSync(fake, 0o700);
    const env = {
      ...process.env, CODEX_THREAD_ID: "", CLAUDECODE: "", PAIR_AUTO_ROLE: "", PAIR_AUTO_RUN: "", TEST_ROOT: root,
      PAIR_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), PAIR_AUTO_SOCKET_DIR: socketDir, PAIR_NO_UPDATE_CHECK: "1",
    };
    try {
      const python = `
import os, pty, select, signal, subprocess, sys, termios, time
master, slave = pty.openpty()
original = termios.tcgetattr(slave)
child = subprocess.Popen([sys.argv[1], sys.argv[2], 'start', '--as', 'claude', '--claude', sys.argv[3], '--codex', sys.argv[3], '--grace', '0.15', '-y'], cwd=os.environ['TEST_ROOT'], stdin=slave, stdout=slave, stderr=slave)
try:
    output = b''
    deadline = time.monotonic() + 8
    while b'TTY_READY' not in output and time.monotonic() < deadline:
        if select.select([master], [], [], 0.1)[0]: output += os.read(master, 65536)
    assert b'TTY_READY' in output, output
    assert termios.tcgetattr(slave) != original, 'author must actually enter raw mode'
    author = int(open(os.environ['TEST_ROOT'] + '/author.pid').read())
    os.kill(author if sys.argv[4] == 'author' else child.pid, signal.SIGKILL)
    child.wait(timeout=5)
    deadline = time.monotonic() + 5
    while termios.tcgetattr(slave) != original and time.monotonic() < deadline: time.sleep(0.05)
    assert termios.tcgetattr(slave) == original, 'tty mode was not restored'
    print('restored')
finally:
    if child.poll() is None:
        child.kill()
        child.wait()
    os.close(master)
    os.close(slave)
`;
      const { stdout } = await exec("python3", ["-c", python, process.execPath, CLI, fake, killed], { env, timeout: 12_000 });
      assert.match(stdout, /restored/);
      await until(() => readdirSync(socketDir).length === 0, "PTY test socket cleanup");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(socketDir, { recursive: true, force: true });
    }
  });
}

// A closed terminal window: a write to it blocks forever, which once kept a guardian alive for days.
for (const signal of ["SIGKILL", "SIGTERM"]) {
  test(`owner and guardian exit when their terminal is gone and the launcher gets ${signal}`, {
    timeout: 20_000,
    skip: spawnSync("python3", ["--version"]).status !== 0 && "Python is needed for the PTY harness",
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), "pair-gone-tty-test-"));
    const socketDir = mkdtempSync("/tmp/pair-at-");
    const fake = join(root, "fake-agent");
    writeFileSync(fake, `#!/usr/bin/env node\nprocess.stdin.setRawMode(true);\nconsole.log('TTY_READY');\nsetInterval(() => {}, 1000);\n`);
    chmodSync(fake, 0o700);
    const env = {
      ...process.env, CODEX_THREAD_ID: "", CLAUDECODE: "", PAIR_AUTO_ROLE: "", PAIR_AUTO_RUN: "", TEST_ROOT: root,
      PAIR_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), PAIR_AUTO_SOCKET_DIR: socketDir, PAIR_NO_UPDATE_CHECK: "1",
    };
    try {
      const python = `
import glob, json, os, pty, select, signal, subprocess, sys, time
master, slave = pty.openpty()
child = subprocess.Popen([sys.argv[1], sys.argv[2], 'start', '--as', 'claude', '--claude', sys.argv[3], '--codex', sys.argv[3], '--grace', '0.15', '-y'], cwd=os.environ['TEST_ROOT'], stdin=slave, stdout=slave, stderr=slave)
def alive(pid):
    try: os.kill(pid, 0); return True
    except ProcessLookupError: return False
try:
    output = b''
    deadline = time.monotonic() + 8
    while b'TTY_READY' not in output and time.monotonic() < deadline:
        if select.select([master], [], [], 0.1)[0]: output += os.read(master, 65536)
    assert b'TTY_READY' in output, output
    guardian = json.load(open(glob.glob(os.environ['XDG_STATE_HOME'] + '/pair/*/auto.json')[0]))['guardianPid']
    os.close(master)  # the terminal window closes
    master = None
    os.kill(child.pid, getattr(signal, sys.argv[4]))
    deadline = time.monotonic() + 8
    while (child.poll() is None or alive(guardian)) and time.monotonic() < deadline: time.sleep(0.1)
    print('owner', 'exited' if child.poll() is not None else 'ALIVE', 'guardian', 'ALIVE' if alive(guardian) else 'exited')
    if alive(guardian): os.kill(guardian, signal.SIGKILL)
finally:
    if child.poll() is None:
        child.kill()
        child.wait()
    if master is not None: os.close(master)
    os.close(slave)
`;
      const { stdout } = await exec("python3", ["-c", python, process.execPath, CLI, fake, signal], { env, timeout: 18_000 });
      assert.match(stdout, /owner exited guardian exited/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(socketDir, { recursive: true, force: true });
    }
  });
}

test("in a terminal, pair start waits for Enter, and a cancel creates nothing", {
  timeout: 40_000,
  skip: spawnSync("python3", ["--version"]).status !== 0 && "Python is needed for the PTY harness",
}, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pair-confirm-test-")));
  const socketDir = mkdtempSync("/tmp/pair-at-");
  const fake = join(root, "fake-agent");
  // A blocking read, as a Rust TUI does it: readline must leave stdin usable, and not non-blocking, for the author.
  writeFileSync(fake, `#!/usr/bin/env python3\nimport fcntl, os, sys, time\nprint('TTY_READY nonblocking=%d' % bool(fcntl.fcntl(0, fcntl.F_GETFL) & os.O_NONBLOCK), flush=True)\nprint('GOT', os.read(0, 100), flush=True)\ntime.sleep(60)\n`);
  chmodSync(fake, 0o700);
  const env = {
    ...process.env, CODEX_THREAD_ID: "", CLAUDECODE: "", PAIR_AUTO_ROLE: "", PAIR_AUTO_RUN: "", TEST_ROOT: root,
    PAIR_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), PAIR_AUTO_SOCKET_DIR: socketDir, PAIR_NO_UPDATE_CHECK: "1",
  };
  const python = `
import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
child = subprocess.Popen([sys.argv[1], sys.argv[2], 'start', '--as', 'claude', '--claude', sys.argv[3], '--codex', sys.argv[3], '--grace', '0.15', *sys.argv[4:]], cwd=os.environ['TEST_ROOT'], stdin=slave, stdout=slave, stderr=slave)
def read_until(token):
    output = b''
    deadline = time.monotonic() + 8
    while token not in output and time.monotonic() < deadline:
        if select.select([master], [], [], 0.1)[0]:
            output += os.read(master, 65536)
    return output
try:
    output = read_until(b'Start? [Y/n] ')
    assert b'Start? [Y/n] ' in output, output
    if os.environ.get('TEST_BETWEEN'):
        subprocess.run(os.environ['TEST_BETWEEN'], shell=True, check=True)
    os.write(master, os.environ['TEST_INPUT'].encode())
    output += read_until(os.environ['TEST_EXPECT'].encode())
    if os.environ['TEST_EXPECT'] == 'TTY_READY':
        os.write(master, b'typed\\r')
        output += read_until(b'GOT')
    sys.stdout.write(output.decode(errors='replace'))
finally:
    if os.environ['TEST_EXPECT'] == 'TTY_READY':
        child.terminate()  # the author would run until stopped
    try:
        child.wait(timeout=5)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()
    print('\\nEXIT', child.returncode)
    os.close(master)
    os.close(slave)
`;
  const start = async (input, expect, between, ...args) => (await exec("python3", ["-c", python, process.execPath, CLI, fake, ...args], { env: { ...env, TEST_INPUT: input, TEST_EXPECT: expect, TEST_BETWEEN: between }, timeout: 15_000 })).stdout;
  try {
    const git = (...args) => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root }).status, 0);
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "base");
    for (const [input, what] of [["\x03", "Ctrl-C"], ["\x04", "end of input"], ["n\r", "n"]]) {
      const output = await start(input, "nothing was started", "", "--worktree", "feat");
      assert.match(output, /pair: start auto mode in .*-feat \(new worktree, branch feat\)/, what);
      assert.match(output, /pair start cancelled; nothing was started[\s\S]*EXIT 1/, what);
      assert.ok(!existsSync(`${root}-feat`), `${what}: no worktree`);
      assert.equal(spawnSync("git", ["rev-parse", "--verify", "--quiet", "refs/heads/feat"], { cwd: root }).status, 1, `${what}: no branch`);
      assert.ok(!existsSync(join(root, "state")), `${what}: no session record`);
      assert.deepEqual(readdirSync(socketDir), [], `${what}: no socket`);
    }
    // A reused worktree switched while the prompt waits is checked again before anything runs there.
    git("worktree", "add", "-q", "-b", "feat", `${root}-feat`);
    git("branch", "other");
    const switched = await start("\r", "run pair start again", `git -C '${root}-feat' switch -q other`, "--worktree", "feat");
    assert.match(switched, /\(existing worktree, branch feat\)[\s\S]*-feat changed while pair start waited: it has branch other checked out now, not branch feat; run pair start again[\s\S]*EXIT 1/);
    assert.doesNotMatch(switched, /TTY_READY/, "no author starts");
    assert.ok(!existsSync(join(root, "state")), "no session record");
    // A detached HEAD has no branch, so its commit is what the summary showed and what is checked again.
    git("commit", "-q", "--allow-empty", "-m", "second");
    const second = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
    assert.equal(spawnSync("git", ["checkout", "-q", "--detach", "other"], { cwd: `${root}-feat` }).status, 0);
    const moved = await start("\r", "run pair start again", `git -C '${root}-feat' checkout -q --detach ${second}`, "--worktree", "feat");
    assert.match(moved, /\(existing worktree, a detached HEAD at [0-9a-f]{12}\)[\s\S]*-feat changed while pair start waited: it has a detached HEAD at [0-9a-f]{12} checked out now, not a detached HEAD at [0-9a-f]{12}; run pair start again[\s\S]*EXIT 1/);
    assert.doesNotMatch(moved, /TTY_READY/, "no author starts");
    assert.ok(!existsSync(join(root, "state")), "no session record");
    const started = await start("\r", "TTY_READY", "");
    assert.match(started, /TTY_READY nonblocking=0/, "Enter starts the author with a blocking stdin");
    assert.match(started, /GOT b'typed/, "the author reads the terminal after the prompt");
    await until(() => readdirSync(socketDir).length === 0, "confirmed session cleanup");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(`${root}-feat`, { recursive: true, force: true });
    rmSync(socketDir, { recursive: true, force: true });
  }
});

// --serve-worktrees: subagents in other worktrees of the repository review through the root's owner.
function addChild(f, name) {
  const dir = `${f.root}-${name}`;
  assert.equal(spawnSync("git", ["worktree", "add", "-q", dir, "-b", name], { cwd: f.root }).status, 0);
  return realpathSync(dir);
}

/** Runs the CLI as a subagent of the auto author would: in its own worktree, with the author's environment. */
function asSubagent(f, owner, cwd, args, input = "") {
  const env = { ...f.env, PAIR_AUTO_ROLE: "author", PAIR_AUTO_RUN: f.state().run, PAIR_AUTO_OWNER: owner, PAIR_AGENT: "claude" };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (data) => { out += data; });
    child.stderr.on("data", (data) => { out += data; });
    child.on("close", (code) => resolve({ code, out }));
    child.stdin.end(input);
  });
}

const channelName = (dir) => `${basename(dir)}-${createHash("sha1").update(dir).digest("hex").slice(0, 8)}`;
const reviewerCalls = (f) => existsSync(f.file("calls.jsonl")) ? f.read("calls.jsonl").trim().split("\n").map((line) => JSON.parse(line)) : [];
const inDir = (f, cwd, args) => exec(process.execPath, [CLI, ...args], { cwd, env: f.env, timeout: 10_000 });

async function served(t, options) {
  const f = fixture(t, { scenario: "hold", git: true, timeout: 20, ...options });
  t.after(() => { for (const name of ["c1", "c2", "c3"]) rmSync(`${f.root}-${name}`, { recursive: true, force: true }); });
  await until(() => { try { return existsSync(f.file("author.pid")) && f.state().phase === "idle"; } catch { return false; } }, "owner ready");
  return { f, owner: f.stateDir() };
}

test("without --serve-worktrees, a subagent worktree's request is refused and stays on disk", { timeout: 20_000 }, async (t) => {
  const { f, owner } = await served(t, {});
  const c1 = addChild(f, "c1");
  const sent = await asSubagent(f, owner, c1, ["send", "request", "-"], "## Summary\nchild work");
  assert.equal(sent.code, 1, sent.out);
  assert.match(sent.out, /doesn't serve other worktrees; integrate the work into .*, or start the session with --serve-worktrees.*The request remains on disk/s);
  assert.equal(reviewerCalls(f).length, 0);
  assert.match((await inDir(f, c1, ["status"])).stdout, /claude-to-codex: awaiting-review/);
});

test("--serve-worktrees: a subagent's loop runs through the root's owner, writes nothing in its worktree, and its commands there are scoped", { timeout: 30_000 }, async (t) => {
  const { f, owner } = await served(t, { pairArgs: ["--serve-worktrees"] });
  const recorded = JSON.parse(readFileSync(join(owner, "author.json"), "utf8")).session;
  const c1 = addChild(f, "c1");
  // A tracked AGENTS.md whose pair section an older pair wrote: a refresh here would rewrite it.
  const stale = "# repo notes\n<!-- pair:start -->\n<!-- pair 0.1.0 -->\nold pair instructions\n<!-- pair:end -->\n";
  writeFileSync(join(c1, "AGENTS.md"), stale);
  assert.equal(spawnSync("git", ["add", "AGENTS.md"], { cwd: c1 }).status, 0);
  assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "notes"], { cwd: c1 }).status, 0);
  const sent = await asSubagent(f, owner, c1, ["send", "request", "-"], "## Summary\nchild work");
  assert.equal(sent.code, 0, sent.out);
  assert.match(sent.out, /== pair: review from codex · claude-to-codex · round 1 · verdict approve ==/);
  const [call] = reviewerCalls(f);
  assert.equal(realpathSync(call.cwd), c1, "the reviewer reviews the subagent's worktree");
  const writable = call.args.flatMap((arg, index) => arg === "--add-dir" ? [call.args[index + 1]] : []);
  assert.deepEqual(writable.map((dir) => realpathSync(dir)), [c1, realpathSync(join(f.root, "home", channelName(c1)))], "it may write that worktree and its channel");
  assert.ok(call.args.includes("--skip-git-repo-check") && !call.startedIn.startsWith(c1), "and starts outside it, so the worktree's .codex config isn't loaded");
  assert.match(call.args.at(-1), new RegExp(`The worktree under review is '?${c1.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}'?, outside your starting directory[^]*read its AGENTS\\.md first`));
  assert.equal(call.env.owner, null, "a reviewer's commands act only on its own worktree");
  assert.match(call.args.at(-1), /## Review for your partner[\s\S]*Managed round: the pair CLI is/, "the rules come with the prompt");
  assert.equal(readFileSync(join(c1, "AGENTS.md"), "utf8"), stale, "no refresh in a served worktree");
  const authorArgs = JSON.parse(f.read("author.args.json"));
  assert.deepEqual(JSON.parse(authorArgs[authorArgs.indexOf("--settings") + 1]).sandbox.filesystem.allowWrite, [f.env.PAIR_HOME], "a serving author's subagents write their own worktrees' channels in pair's home");
  assert.ok(!existsSync(join(c1, ".claude")), "no pair init there");
  assert.equal(JSON.parse(readFileSync(join(owner, "author.json"), "utf8")).session, recorded, "the root's resume record is its own");

  const childStatus = (await inDir(f, c1, ["status"])).stdout;
  assert.match(childStatus, new RegExp(`auto mode: served by the session in ${realpathSync(f.root)} \\(owner \\d+\\)`));
  assert.match(childStatus, /served by another worktree's auto session, which gives its agents pair's rules: don't run pair init here/);
  assert.doesNotMatch(childStatus, /Run `pair init`/, "no advice to write pair's files into a served worktree");
  const status = (await f.command(["status"])).stdout;
  assert.match(status, /serves subagent worktrees · reviewers 1 · running 0 · queued 0/);
  await assert.rejects(inDir(f, c1, ["stop"]), /served by the auto session in .*run pair stop there, which stops the whole session/s);
  await assert.rejects(inDir(f, c1, ["reviewer", "--reviewer-model", "x"]), /run pair reviewer there to change the settings for new threads/);
  // Its --thread refusal points where new-thread settings can change, not at a command refused here.
  const refusal = await inDir(f, c1, ["reviewer", "--thread", "current", "--reviewer-model", "x"]).then(() => assert.fail("refused"), (error) => String(error.stderr ?? error.message));
  assert.ok(refusal.includes(`no thread here is waiting on a failed round; new threads use model CLI default · effort CLI default; to change that, run pair reviewer in ${realpathSync(f.root)}`), refusal);
  await assert.rejects(inDir(f, c1, ["reset", "--as", "claude"]), /cannot reset while auto mode or another reset owns this worktree/);
  // A purge would delete a live channel, the served worktree's or the session's own: refused, and nothing is removed.
  await assert.rejects(inDir(f, c1, ["uninit", "--purge"]), /cannot uninit --purge while auto mode/);
  assert.ok(existsSync(join(f.root, "home", channelName(c1))));
  await assert.rejects(f.command(["uninit", "--purge"]), /cannot uninit --purge while auto mode/);
  assert.ok(existsSync(join(f.root, "AGENTS.md")) && existsSync(f.stateDir()), "uninit didn't start");
  assert.equal(f.state().phase, "idle", "nothing in the subagent's worktree stopped the session");
});

for (const reviewers of [1, 2]) {
  test(`--serve-worktrees --reviewers ${reviewers}: one FIFO across worktrees${reviewers > 1 ? ", with rounds running at once" : ""}`, { timeout: 40_000 }, async (t) => {
    const { f, owner } = await served(t, { worker: "gated-release", pairArgs: ["--serve-worktrees", "--reviewers", String(reviewers)] });
    const [c1, c2] = [addChild(f, "c1"), addChild(f, "c2")];
    const first = asSubagent(f, owner, c1, ["send", "request", "-"], "c1 work");
    await until(() => reviewerCalls(f).length === 1, "c1 launched");
    const second = asSubagent(f, owner, c2, ["send", "request", "-"], "c2 work");
    if (reviewers === 1) {
      await until(() => f.state().served?.queued.length === 1, "c2 queued");
      assert.match((await f.command(["status"])).stdout, new RegExp(`running 1 · queued 1[\\s\\S]*running: ${c1} \\(thread \\S+, pid \\d+\\)[\\s\\S]*queued:  ${c2}`));
      assert.match((await inDir(f, c2, ["status"])).stdout, /served by the session in [\s\S]*  queued: thread \S+/);
      await pause(1000);
      assert.equal(reviewerCalls(f).length, 1, "the queued round waits for the slot");
    } else {
      await until(() => reviewerCalls(f).length === 2, "both rounds run at once");
    }
    writeFileSync(f.file("release"), "");
    for (const done of await Promise.all([first, second])) {
      assert.equal(done.code, 0, done.out);
      assert.match(done.out, /verdict approve/);
    }
    assert.deepEqual(reviewerCalls(f).map(({ cwd }) => realpathSync(cwd)), [c1, c2], "first come, first served");
  });
}

test("--serve-worktrees: retries attach to the round, simultaneous first contacts enroll once, and an older CLI's request means the root", { timeout: 40_000 }, async (t) => {
  const { f, owner } = await served(t, { worker: "gated-release", pairArgs: ["--serve-worktrees"] });
  const c1 = addChild(f, "c1");
  // Written without a managed review, then requested twice at once, as a send and its pair wait retry might.
  const plain = await new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "send", "request", "--as", "claude", "-"], { cwd: c1, env: f.env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (data) => { out += data; });
    child.on("close", () => resolve(out));
    child.stdin.end("c1 work");
  });
  const file = plain.replace("sent: ", "").trim();
  const request = { action: "review", run: f.state().run, file, root: c1 };
  const both = Promise.all([f.call(request, 30_000), f.call(request, 30_000)]);
  await until(() => reviewerCalls(f).length === 1, "one launch");
  await pause(500);
  writeFileSync(f.file("release"), "");
  await both;
  assert.equal(reviewerCalls(f).length, 1, "both callers shared one round");
  assert.deepEqual(f.state().served.targets.filter((root) => root === c1), [c1], "one enrollment");
  await f.call(request, 5000); // a retry after the verdict returns it
  assert.equal(reviewerCalls(f).length, 1, "without relaunching");


  // An older CLI sends no root: the owner serves its own worktree, never a child.
  writeFileSync(f.file("root-body.md"), "root work");
  const rootFile = (await f.command(["send", "request", "--as", "claude", f.file("root-body.md")])).stdout.replace("sent: ", "").trim();
  await f.call({ action: "review", run: f.state().run, file: rootFile }, 30_000);
  assert.equal(realpathSync(reviewerCalls(f).at(-1).cwd), realpathSync(f.root));
  assert.deepEqual(f.state().served.targets, [realpathSync(f.root), c1]);
});

test("--serve-worktrees: one worktree's failed round is corrected there while another succeeds", { timeout: 40_000 }, async (t) => {
  const { f, owner } = await served(t, { worker: "fail-c1", reviewerModel: "BAD", pairArgs: ["--serve-worktrees", "--reviewers", "2"] });
  const [c1, c2] = [addChild(f, "c1"), addChild(f, "c2")];
  const [failedRound, goodRound] = await Promise.all([
    asSubagent(f, owner, c1, ["send", "request", "-"], "c1 work"),
    asSubagent(f, owner, c2, ["send", "request", "-"], "c2 work"),
  ]);
  assert.equal(failedRound.code, 1, failedRound.out);
  assert.match(failedRound.out, new RegExp(`unknown model BAD.*run pair reviewer --thread current with the new value in your own terminal, in ${c1}`, "s"));
  assert.match(goodRound.out, /verdict approve/);
  assert.match((await f.command(["status"])).stdout, new RegExp(`failed:  ${c1} thread \\S+: .*unknown model BAD`));
  const { stdout } = await inDir(f, c1, ["reviewer", "--thread", "current", "--reviewer-model", "good"]);
  assert.match(stdout, new RegExp(`model good · effort CLI default \\(was model BAD · effort CLI default\\)\\. .*Ask the subagent working in ${c1} to retry with pair wait\\.`));
  const retry = await asSubagent(f, owner, c1, ["wait", "--timeout", "1"]);
  assert.match(retry.out, /verdict approve/);
  const last = reviewerCalls(f).at(-1);
  assert.equal(realpathSync(last.cwd), c1);
  assert.equal(last.args[last.args.indexOf("--model") + 1], "good");
});

test("--serve-worktrees: a worktree removed while queued or running fails alone, and its reviewer is stopped", { timeout: 40_000 }, async (t) => {
  const { f, owner } = await served(t, { worker: "hang-c1", pairArgs: ["--serve-worktrees", "--reviewers", "2"] });
  const [c1, c2, c3] = [addChild(f, "c1"), addChild(f, "c2"), addChild(f, "c3")];
  const hung = asSubagent(f, owner, c1, ["send", "request", "-"], "c1 work");
  const sibling = asSubagent(f, owner, c2, ["send", "request", "-"], "c2 work");
  await until(() => reviewerCalls(f).length === 2 && existsSync(f.file("descendant.pid")), "both running");
  const queued = asSubagent(f, owner, c3, ["send", "request", "-"], "c3 work");
  await until(() => f.state().served?.queued.length === 1, "c3 queued");
  const descendant = Number(f.read("descendant.pid"));
  rmSync(c3, { recursive: true, force: true });
  rmSync(c1, { recursive: true, force: true });
  const removed = await hung;
  assert.equal(removed.code, 1);
  assert.match(removed.out, new RegExp(`worktree ${c1} was removed or replaced`));
  await until(() => !alive(descendant), "its reviewer's process group was stopped");
  writeFileSync(f.file("release"), "");
  assert.match((await sibling).out, /verdict approve/, "the sibling's round completes");
  const dropped = await queued;
  assert.equal(dropped.code, 1);
  assert.match(dropped.out, new RegExp(`worktree ${c3} was removed or replaced`));
  assert.equal(reviewerCalls(f).length, 2, "the removed queued worktree never launched");
});

test("--serve-worktrees: a worktree whose .git was replaced fails like a removed one, running and on retry", { timeout: 40_000 }, async (t) => {
  const { f, owner } = await served(t, { worker: "gated-release", pairArgs: ["--serve-worktrees"] });
  const c1 = addChild(f, "c1");
  const round = asSubagent(f, owner, c1, ["send", "request", "-"], "c1 work");
  await until(() => reviewerCalls(f).length === 1 && existsSync(f.file("worker.pid")), "c1 running");
  const worker = Number(f.read("worker.pid"));
  // Same directory and inode, but git now resolves it to another repository.
  rmSync(join(c1, ".git"), { force: true });
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: c1 }).status, 0);
  const failed = await round;
  assert.equal(failed.code, 1);
  assert.match(failed.out, new RegExp(`worktree ${c1} was removed or replaced`));
  await until(() => !alive(worker), "its reviewer was stopped");
  writeFileSync(f.file("release"), "");
  const retry = await asSubagent(f, owner, c1, ["wait", "--timeout", "1"]);
  assert.equal(retry.code, 1);
  assert.match(retry.out, new RegExp(`worktree ${c1} was removed or replaced`), "a retry is refused too");
  assert.equal(reviewerCalls(f).length, 1);
});

test("--serve-worktrees: a slow git during enrollment doesn't stall the owner past the guardian's watchdog", { timeout: 45_000 }, async (t) => {
  // A git that takes 7s (more than the 5s watchdog) for the owner's first enrollment check in c1 only.
  const shims = mkdtempSync(join(tmpdir(), "pair-git-shim-"));
  t.after(() => rmSync(shims, { recursive: true, force: true }));
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(shims, "git"), `#!/bin/sh\ncase "$(pwd -P)" in *-c1) [ "$1 $2" = "rev-parse --show-toplevel" ] && sleep 7;; esac\nexec ${realGit} "$@"\n`);
  chmodSync(join(shims, "git"), 0o755);
  const { f, owner } = await served(t, { worker: "gated-release", pairArgs: ["--serve-worktrees", "--reviewers", "2"], extraEnv: { PATH: `${shims}:${process.env.PATH}` } });
  const [c1, c2] = [addChild(f, "c1"), addChild(f, "c2")];
  const sibling = asSubagent(f, owner, c2, ["send", "request", "-"], "c2 work");
  await until(() => reviewerCalls(f).length === 1, "c2 running");
  const slow = asSubagent(f, owner, c1, ["send", "request", "-"], "c1 work");
  await pause(7500); // through the slow enrollment
  assert.ok(alive(Number(f.read("author.pid"))), "the author survived");
  assert.notEqual(f.state().phase, "stopping");
  writeFileSync(f.file("release"), "");
  assert.match((await sibling).out, /verdict approve/, "the sibling's review survived");
  const enrolled = await slow;
  assert.equal(enrolled.code, 0, enrolled.out);
  assert.match(enrolled.out, /verdict approve/);
});

test("--serve-worktrees: stop settles running and queued rounds; claimed sockets go with the owner, even when it's killed", { timeout: 40_000 }, async (t) => {
  const { f, owner } = await served(t, { worker: "gated-release", pairArgs: ["--serve-worktrees"] });
  const [c1, c2] = [addChild(f, "c1"), addChild(f, "c2")];
  const first = asSubagent(f, owner, c1, ["send", "request", "-"], "c1 work");
  await until(() => reviewerCalls(f).length === 1, "c1 running");
  const second = asSubagent(f, owner, c2, ["send", "request", "-"], "c2 work");
  await until(() => f.state().served?.queued.length === 1, "c2 queued");
  assert.equal(readdirSync(f.socketDir).length, 3, "the owner's socket and two claims");
  await f.command(["stop"]);
  const [running, queued] = await Promise.all([first, second]);
  for (const done of [running, queued]) {
    assert.equal(done.code, 1);
    assert.match(done.out, /The request remains on disk/);
  }
  assert.match(running.out, /auto owner stopped/, "the guardian stopped the running reviewer");
  assert.match(queued.out, /auto mode stopped; review request remains on disk/, "the queued round never launched");
  await f.completed;
  assert.deepEqual(readdirSync(f.socketDir), [], "claims released");

  const killed = await served(t, { worker: "gated-release", pairArgs: ["--serve-worktrees"] });
  const c3 = addChild(killed.f, "c3");
  void asSubagent(killed.f, killed.owner, c3, ["send", "request", "-"], "c3 work");
  // Killed once the owner has enrolled c3 (published after it told the guardian of the claim), not merely
  // once the claim's socket file exists.
  const enrolled = () => { try { return JSON.parse(readFileSync(join(killed.owner, "auto.json"), "utf8")).served?.targets.includes(c3); } catch { return false; } };
  await until(() => readdirSync(killed.f.socketDir).length === 2 && enrolled(), "c3 claimed and enrolled");
  killed.f.launcher.kill("SIGKILL");
  await until(() => readdirSync(killed.f.socketDir).length === 0, "the guardian removes the owner's and the claimed socket");
});

test("--serve-worktrees: an owner killed the moment it binds a claim leaves no socket behind", { timeout: 30_000 }, async (t) => {
  const { f, owner } = await served(t, { worker: "gated-release", pairArgs: ["--serve-worktrees"], killOnClaim: true });
  const c3 = addChild(f, "c3");
  void asSubagent(f, owner, c3, ["send", "request", "-"], "c3 work");
  assert.equal((await f.completed).signal, "SIGKILL", "the owner died at the claim's bind");
  await until(() => readdirSync(f.socketDir).length === 0, "the guardian removes the owner's socket and the claim it was told of before the bind");
});

test("--serve-worktrees: a claim is bound only after the guardian confirms it recorded it", { timeout: 30_000 }, async (t) => {
  const { f, owner } = await served(t, { worker: "gated-release", pairArgs: ["--serve-worktrees"], guardianIgnoresClaims: true });
  const c3 = addChild(f, "c3");
  const refused = await asSubagent(f, owner, c3, ["send", "request", "-"], "c3 work");
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, /the session's guardian didn't confirm the claim/);
  assert.equal(readdirSync(f.socketDir).length, 1, "only the owner's own socket: the claim was never bound");
  await f.command(["stop"]);
});

test("--serve-worktrees: an owner killed as a claim fails never removes the session listening there", { timeout: 30_000 }, async (t) => {
  const { f, owner } = await served(t, { worker: "gated-release", pairArgs: ["--serve-worktrees"], killOnClaim: true });
  const c3 = addChild(f, "c3");
  // Another session's live socket at c3's claim path: the owner's bind fails, and it dies before it can say so.
  const childState = join(f.env.XDG_STATE_HOME, "pair", `${basename(c3)}-${createHash("sha1").update(c3).digest("hex").slice(0, 8)}`);
  const previous = process.env.PAIR_AUTO_SOCKET_DIR;
  process.env.PAIR_AUTO_SOCKET_DIR = f.socketDir;
  const path = autoSocketPath(childState);
  if (previous === undefined) delete process.env.PAIR_AUTO_SOCKET_DIR; else process.env.PAIR_AUTO_SOCKET_DIR = previous;
  const other = createServer();
  await new Promise((resolve) => other.listen(path, resolve));
  try {
    void asSubagent(f, owner, c3, ["send", "request", "-"], "c3 work");
    assert.equal((await f.completed).signal, "SIGKILL", "the owner died at the failed bind");
    await until(() => readdirSync(f.socketDir).length === 1, "the guardian removes the owner's own socket");
    assert.deepEqual(readdirSync(f.socketDir), [basename(path)], "the other session's socket stays");
  } finally {
    await new Promise((resolve) => other.close(resolve)); // before the fixture's cleanup, which waits for an empty socket directory
  }
});

test("--serve-worktrees: enrollment refuses what it can't validate", { timeout: 40_000 }, async (t) => {
  const { f, owner } = await served(t, { pairArgs: ["--serve-worktrees"] });
  const other = mkdtempSync(join(tmpdir(), "pair-other-repo-"));
  t.after(() => rmSync(other, { recursive: true, force: true }));
  spawnSync("git", ["init", "-q"], { cwd: other });
  const foreign = await asSubagent(f, owner, realpathSync(other), ["send", "request", "-"], "x");
  assert.match(foreign.out, /can't serve .*: it isn't a worktree of .*'s repository/);

  const c1 = addChild(f, "c1");
  const channel = join(f.root, "home", channelName(c1));
  mkdirSync(channel, { recursive: true });
  writeFileSync(join(channel, "codex.session"), JSON.stringify({ thread: "11111111-1111-4111-8111-111111111111", worktree: c1, registeredAt: "x" }));
  const registered = await asSubagent(f, owner, c1, ["send", "request", "-"], "x");
  assert.match(registered.out, /a manual Codex session is registered there as codex; stop it and run pair unregister --as codex in it first/);

  // Another owner (or a reset) already holds the second worktree's socket.
  const c2 = addChild(f, "c2");
  const taken = createServer().listen(join(f.socketDir, `${createHash("sha256").update(join(f.root, "state", "pair", channelName(c2))).digest("hex").slice(0, 24)}.sock`));
  try {
    await new Promise((resolve) => taken.once("listening", resolve));
    const claimed = await asSubagent(f, owner, c2, ["send", "request", "-"], "x");
    assert.match(claimed.out, /another auto session or a reset owns it/);
  } finally {
    await new Promise((resolve) => taken.close(resolve)); // before the fixture checks that every socket is gone
  }
  assert.equal(reviewerCalls(f).length, 0);
});

// Named participants in auto mode: the words choose CLIs, the flags names. The fixture always passes --as.
const pairings = [
  { author: "claude", args: ["claude", "claude"], reviewer: "claude_reviewer", cli: "claude", restart: "claude claude" },
  { author: "codex", args: ["codex", "codex"], reviewer: "codex_reviewer", cli: "codex", restart: "codex codex" },
  { author: "alice", args: ["claude"], reviewer: "codex", cli: "codex", restart: "claude --as alice" },
  { author: "alice", args: ["claude", "--reviewer", "bob"], reviewer: "bob", cli: "codex", restart: "claude --as alice --reviewer bob" },
  { author: "alice", args: ["codex", "codex", "--reviewer", "bob"], reviewer: "bob", cli: "codex", restart: "codex codex --as alice --reviewer bob" },
  // A built-in name on the other CLI: names never pick a CLI once one is given.
  { author: "claude", args: ["codex"], reviewer: "claude_reviewer", cli: "claude", restart: "codex --as claude" },
  { author: "alice", args: ["claude", "codex", "--reviewer", "claude"], reviewer: "claude", cli: "codex", restart: "claude --as alice --reviewer claude" },
  // Explicit defaults are left out.
  { author: "codex", args: ["codex", "claude", "--reviewer", "claude"], reviewer: "claude", cli: "claude", restart: "codex" },
];
for (const { author, args, reviewer, cli, restart: pairing } of pairings) {
  test(`auto ${author} with ${args.join(" ")}: a full loop under the reviewer's name and CLI`, { timeout: 20_000 }, async (t) => {
    const f = fixture(t, { author, pairArgs: args });
    assert.equal((await f.completed).code, 0, f.output());
    assert.match(f.read("first.out"), new RegExp(`review from ${reviewer} · ${author}-to-${reviewer} · round 1 · verdict changes`));
    assert.match(f.read("second.out"), /verdict approve/);
    assert.match(f.read("third.out"), /verdict approve/);
    const calls = JSON.parse(f.read("calls.json"));
    assert.equal(calls.length, 3);
    for (const call of calls) {
      assert.equal(call.agent, reviewer);
      assert.ok(cli === "codex" ? call.args.includes("exec") : call.args.includes("-p"), `launched as ${cli}`);
      assert.match(call.args.at(-1), new RegExp(`You are ${reviewer}, a ${cli === "codex" ? "Codex" : "Claude Code"} reviewer[^\\n]*reviewing for ${author}`));
    }
    const resume = cli === "codex" ? "resume" : "--resume";
    assert.equal(calls[1].args[calls[1].args.indexOf(resume) + 1], "11111111-1111-4111-8111-000000000001", "a thread's later round resumes its reviewer");
    assert.ok(!calls[2].args.includes(resume), "a new thread gets a fresh reviewer conversation");
    assert.match((await f.command(["history"])).stdout, new RegExp(`${author}-to-${reviewer}\\s+approved`));
    // The restart command (known once the author's conversation is) starts with the pairing: the
    // author's CLI, then only what the defaults wouldn't give back.
    const restart = JSON.parse(readFileSync(join(f.stateDir(), "author.json"), "utf8")).restart;
    if (args[0] === "claude") {
      assert.ok(restart, "a new Claude author's restart command is known at launch");
      assert.match(JSON.parse(f.read("author.args.json")).at(-1), new RegExp(`pass --as ${author} --to ${reviewer},`), "each launch restates the pairing");
    }
    if (restart) {
      assert.ok(restart.includes(` && pair start ${pairing} --claude `), restart);
    }
  });
}

test("each pairing's restart form resolves to the same participants, whatever PAIR_AGENT says", () => {
  const root = mkdtempSync(join(tmpdir(), "pair-auto-pairing-"));
  const env = { ...process.env, CODEX_THREAD_ID: "", CLAUDECODE: "", PAIR_AGENT: "", PAIR_AUTO_ROLE: "", PAIR_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), PAIR_NO_UPDATE_CHECK: "1" };
  const run = (args, extra = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, env: { ...env, ...extra }, encoding: "utf8" });
  // A registered Codex session stops pair start right after it prints the pairing, before anything starts.
  const summary = (args, extra) => {
    const result = run(["start", "--claude", process.execPath, "--codex", process.execPath, ...args], extra);
    assert.match(result.stderr, /registered here as codex/, result.stderr);
    return result.stderr.split("\n").filter((line) => /^pair: {3}(author|reviewer) /.test(line)).map((line) => line.split(" · ")[0]);
  };
  try {
    assert.equal(run(["register"], { CODEX_THREAD_ID: "11111111-2222-4333-8444-555555555555" }).status, 0);
    for (const { author, args, reviewer, cli, restart } of pairings) {
      const authorCli = args[0];
      const who = (name, of) => name === of ? of : `${name} (${of})`;
      const expected = [`pair:   author ${who(author, authorCli)}`, `pair:   reviewer ${who(reviewer, cli)}`];
      assert.deepEqual(summary(["--as", author, ...args]), expected, args.join(" "));
      assert.deepEqual(summary(restart.split(" "), { PAIR_AGENT: "zed", PAIR_PARTNER: "yan" }), expected, restart);
    }
    // The form without CLIs keeps its 0.9 meaning, PAIR_AGENT included.
    assert.deepEqual(summary(["--as", "codex"]), ["pair:   author codex", "pair:   reviewer claude"]);
    assert.deepEqual(summary([], { PAIR_AGENT: "codex" }), ["pair:   author codex", "pair:   reviewer claude"]);
    assert.deepEqual(summary(["--as", "claude", "--reviewer", "bob"]), ["pair:   author claude", "pair:   reviewer bob (codex)"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("auto mode with two Claude CLIs needs no Codex install", { timeout: 20_000 }, async (t) => {
  const f = fixture(t, { pairArgs: ["claude", "claude"], codexPath: "/nonexistent/codex" });
  assert.equal((await f.completed).code, 0, f.output());
  assert.match(f.read("third.out"), /verdict approve/);
});

test("pair start refuses an incomplete, unknown or self pairing", () => {
  const cases = [
    [[], /name the author's CLI: pair start claude\|codex/],
    [["--as", "alice"], /name the CLI that runs alice: pair start claude\|codex --as alice/],
    [["alice"], /the author's CLI must be claude or codex \(got "alice"\); participant names go in --as and --reviewer/],
    [["claude", "gemini"], /the reviewer's CLI must be claude or codex \(got "gemini"\)/],
    [["claude", "codex", "claude"], /at most two CLIs, the author's and the reviewer's/],
    [["claude", "--as", "alice", "--reviewer", "alice"], /must be a different participant/],
    [["claude", "--reviewer", "claude"], /must be a different participant/],
    [["--as", "claude", "--cli", "codex"], /Unknown option '--cli'/],
  ];
  for (const [args, pattern] of cases) {
    const result = spawnSync(process.execPath, [CLI, "start", ...args, "-y"], { cwd: tmpdir(), env: { ...process.env, CLAUDECODE: "", CODEX_THREAD_ID: "", PAIR_AUTO_ROLE: "" }, encoding: "utf8" });
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, pattern, args.join(" "));
  }
  // Without a terminal, nothing asks: a custom PAIR_AGENT without a CLI is refused as before.
  const piped = spawnSync(process.execPath, [CLI, "start"], { cwd: tmpdir(), env: { ...process.env, CLAUDECODE: "", CODEX_THREAD_ID: "", PAIR_AUTO_ROLE: "", PAIR_AGENT: "alice" }, input: "1\n", encoding: "utf8" });
  assert.equal(piped.status, 1);
  assert.match(piped.stderr, /name the CLI that runs alice/);
  assert.doesNotMatch(piped.stdout, /Author CLI/);
  const elsewhere = spawnSync(process.execPath, [CLI, "status", "--reviewer", "bob"], { cwd: tmpdir(), encoding: "utf8" });
  assert.match(elsewhere.stderr, /--reviewer is only supported by pair start/);
});

test("an auto session ignores unrelated lanes: an older unread approval elsewhere isn't its verdict", { timeout: 20_000 }, async (t) => {
  const f = fixture(t, {
    setup: ({ root, env }) => {
      const run = (args, input) => assert.equal(spawnSync(process.execPath, [CLI, ...args], { cwd: root, env, input, encoding: "utf8" }).status, 0);
      run(["send", "request", "--as", "claude", "--to", "carol", "-"], "for carol");
      run(["send", "review", "--as", "carol", "--to", "claude", "--verdict", "approve", "-"], "carol approves");
    },
  });
  assert.equal((await f.completed).code, 0, f.output());
  assert.match(f.read("first.out"), /review from codex · claude-to-codex · round 1 · verdict changes/);
  assert.doesNotMatch(f.read("first.out"), /carol/);
  assert.match((await f.command(["wait", "--as", "claude", "--timeout", "1"])).stdout, /review from carol · claude-to-carol[\s\S]*approved and closed/, "still there for a manual wait");
});

test("a served worktree's .git file is read bounded, even if it grows after its size check", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pair-gitdir-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gitDir = join(root, "real-git-dir");
  mkdirSync(gitDir);
  writeFileSync(join(root, ".git"), `gitdir: ${gitDir}\n`);
  const read = (preload) => spawnSync(process.execPath, [...preload, "--input-type=module", "-e",
    `import { resolvedGitDir } from ${JSON.stringify(join(import.meta.dirname, "..", "dist", "auto.js"))};
try { console.log(resolvedGitDir(${JSON.stringify(root)})); } catch (error) { console.log(error.message); }`], { encoding: "utf8" }).stdout.trim();
  assert.equal(read([]), realpathSync(gitDir));
  const hook = join(root, "grow.cjs");
  writeFileSync(hook, `const fs = require("node:fs");
const target = fs.statSync(${JSON.stringify(join(root, ".git"))}).ino;
const fstat = fs.fstatSync;
let grown = false;
fs.fstatSync = (fd, ...rest) => {
  const stats = fstat(fd, ...rest);
  if (!grown && stats.ino === target) { grown = true; fs.appendFileSync(${JSON.stringify(join(root, ".git"))}, " ".repeat(8 * 1024 * 1024)); }
  return stats;
};
require("node:module").syncBuiltinESMExports();
`);
  assert.match(read(["--require", hook]), /isn't a gitdir file: it is larger than 4096 bytes/);
});

test("retry advice recognizes only failures the reviewer CLIs were seen to report", () => {
  const advice = (error, diagnostic) => retryAdvice(error, diagnostic).kind;
  // As Codex printed it for a security review, twice in a row.
  assert.equal(advice("reviewer exited 1", "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request."), "attention");
  assert.equal(advice("reviewer exited 1", "Invalid API key · Please run /login"), "attention");
  assert.equal(advice("reviewer exited 1", "You've hit your usage limit. Upgrade to Pro or try again later."), "attention");
  assert.equal(advice("reviewer exited 1", "Rate limit reached for requests"), "retry");
  assert.equal(advice("reviewer exited 1", "API Error: 529 Overloaded"), "retry");
  assert.equal(advice("reviewer timed out", undefined), "retry");
  assert.equal(advice("reviewer timed out", "Invalid API key · Please run /login"), "retry", "the timeout explains the failure, not an earlier message");
  assert.equal(advice("reviewer exited 1", "MCP server authentication failed"), "unknown", "only the CLIs' own sign-in messages");
  assert.equal(advice("reviewer exited 1", "Rate limit reached; check your usage limit"), "retry", "when unsure, keep the retry");
  for (const unknown of ["unknown model BAD", "No conversation found with session ID: x", undefined]) {
    assert.equal(advice("reviewer exited 1", unknown), "unknown", String(unknown));
  }
});

test("a refused round tells the author not to retry, and status shows the last round", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", worker: "refused", extraEnv: { PAIR_BELL: "1" } });
  await until(() => existsSync(f.file("first.error")), "failed round delivered");
  const error = f.read("first.error");
  assert.match(error, /flagged for possible cybersecurity risk[^]*\. A retry is unlikely to help: the reviewer's provider refused this content, and the same request is unlikely to pass\. Don't retry with pair wait; ask the user/);
  assert.doesNotMatch(error, /Pair wait retries it/);
  assert.match((await f.command(["status"])).stdout, /last round: thread \S+ · failed; a retry is unlikely to help · finished \d\d:\d\d:\d\d, took \d+s/);
  assert.ok(f.output().includes("\x07"), "PAIR_BELL rings when a round finishes");
  await f.command(["stop"]);
});

test("status shows a running round, then its verdict, and --json carries the same state", { timeout: 15_000 }, async (t) => {
  const codexHome = mkdtempSync(join(tmpdir(), "pair-codex-home-"));
  t.after(() => rmSync(codexHome, { recursive: true, force: true }));
  const f = fixture(t, { scenario: "review", worker: "gated-release", extraEnv: { TEST_SESSION_FILES: "1", CODEX_HOME: codexHome } });
  await until(() => existsSync(f.file("worker.pid")), "round running");
  assert.match((await f.command(["status"])).stdout, /round running: thread \S+ · launched \d\d:\d\d:\d\d, \d+s ago/);
  writeFileSync(f.file("release"), "");
  await until(() => existsSync(f.file("first.out")), "verdict delivered");
  const text = (await f.command(["status"])).stdout;
  assert.match(text, /last round: thread \S+ · verdict approve · finished [^\n]* · tokens 1\.5K in \(67% cached\), 200 out/);
  const [{ startedIn }] = JSON.parse(f.read("calls.json"));
  assert.ok(!existsSync(startedIn), "a Codex round's start directory is removed when the round ends, while the session runs on");
  assert.doesNotMatch(text, /round running/);
  assert.ok(!f.output().includes("\x07"), "no bell unless PAIR_BELL is set");
  const json = JSON.parse((await f.command(["status", "--json"])).stdout);
  assert.equal(json.auto.mode, "running");
  assert.equal(json.auto.lastRound.verdict, "approve");
  assert.ok(json.auto.lastRound.finishedAt >= json.auto.lastRound.launchedAt);
  assert.deepEqual(json.auto.lastRound.tokens, { input: 1500, cachedInput: 1000, output: 200 });
  assert.equal(json.lanes["claude-to-codex"], "idle");
  assert.equal(json.instructions.skill, "current");
  await assert.rejects(f.command(["history", "--json"]), /--json is only supported by pair status/);
  await f.command(["stop"]);
});

test("an error the reviewer recovered from, or one before a timeout, doesn't stop the retry", { timeout: 20_000 }, async (t) => {
  for (const [worker, timeout, expected] of [["recovered-login", 5, /Pair wait retries it\./], ["login-hang", 1, /reviewer timed out[^]*Pair wait retries it; to give it more than 1s/]]) {
    const f = fixture(t, { scenario: "review", worker, timeout });
    await until(() => existsSync(f.file("first.error")), `${worker}: failed round delivered`);
    const error = f.read("first.error");
    assert.match(error, expected, worker);
    assert.doesNotMatch(error, /unlikely to help/, worker);
    await f.command(["stop"]);
  }
});

test("a closed terminal doesn't let the bell stop the session or lose the verdict", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", worker: "gated-release", extraEnv: { PAIR_BELL: "1" } });
  await until(() => existsSync(f.file("worker.pid")), "round running");
  f.launcher.stderr.destroy(); // the bell's write now fails with EPIPE
  writeFileSync(f.file("release"), "");
  await until(() => existsSync(f.file("first.out")), "verdict delivered");
  assert.match(f.read("first.out"), /verdict approve/);
  await pause(500);
  assert.equal(f.launcher.exitCode, null, "the owner keeps running");
  assert.ok(alive(Number(f.read("author.pid"))), "and so does the author");
  await f.command(["stop"]);
});

test("--max-reviews stops launches past the limit, retries included, until pair reviewer raises it", { timeout: 25_000 }, async (t) => {
  const f = fixture(t, { scenario: "review", worker: "failfirst", pairArgs: ["--max-reviews", "1"] });
  await until(() => existsSync(f.file("first.error")), "first round failed");
  assert.match((await f.command(["status"])).stdout, /reviewer launches this run: 1 of 1/);
  const refused = await asAuthor(f, ["wait", "--as", "claude", "--timeout", "1"]);
  assert.notEqual(refused.code, 0);
  assert.match(refused.output, /this session's limit of 1 reviewer launch is used up, and nothing was launched\. A retry is unlikely to help[^]*Don't retry with pair wait; ask the user, who can raise it with pair reviewer --max-reviews N/);
  assert.equal(JSON.parse(f.read("calls.json")).length, 1, "a retry past the limit launches nothing");

  await assert.rejects(f.command(["reviewer", "--max-reviews", "1.5"]), /--max-reviews must be a whole number from 0 \(no limit\) to 10000/);
  await assert.rejects(f.command(["reviewer", "--thread", "current", "--max-reviews", "2"]), /--max-reviews applies to the whole session; leave out --thread/);
  await assert.rejects(f.command(["status", "--max-reviews", "2"]), /--max-reviews is only supported by pair start and pair reviewer/);
  assert.match((await f.command(["reviewer", "--max-reviews", "2"])).stdout, /review launch limit: 2 \(was 1\), 1 used this run/);
  const retried = await asAuthor(f, ["wait", "--as", "claude", "--timeout", "1"]);
  assert.equal(retried.code, 0, retried.output);
  assert.match(retried.output, /verdict approve/);
  assert.equal(JSON.parse(f.read("calls.json")).length, 2);
  assert.match((await f.command(["status"])).stdout, /reviewer launches this run: 2 of 2/);
  const { start } = JSON.parse(readFileSync(join(f.stateDir(), "author.json"), "utf8"));
  assert.deepEqual(start.slice(start.indexOf("--max-reviews"), start.indexOf("--max-reviews") + 2), ["--max-reviews", "2"], "pair stop's restart command keeps the new limit");
  assert.equal(start.filter((arg) => arg === "--max-reviews").length, 1);
  assert.match((await f.command(["reviewer", "--max-reviews", "0"])).stdout, /review launch limit: no limit \(was 2\)/);
  assert.ok(!JSON.parse(readFileSync(join(f.stateDir(), "author.json"), "utf8")).start.includes("--max-reviews"), "no limit, no option");
  await f.command(["stop"]);
});

test("a reviewer CLI upgraded in place during the session still launches: pair keeps its link, not the versioned target", { timeout: 20_000 }, async (t) => {
  const cask = mkdtempSync(join(tmpdir(), "pair-cask-"));
  t.after(() => rmSync(cask, { recursive: true, force: true }));
  const link = join(cask, "codex");
  const install = (version, root) => {
    mkdirSync(join(cask, version));
    copyFileSync(join(root, "fake-agent"), join(cask, version, "codex"));
    chmodSync(join(cask, version, "codex"), 0o755);
    rmSync(link, { force: true });
    symlinkSync(join(cask, version, "codex"), link);
  };
  let root;
  const f = fixture(t, { scenario: "gated", codexPath: link, setup: (context) => { root = context.root; install("0.1", root); } });
  await until(() => existsSync(f.file("first.out")), "first verdict");
  // Like brew upgrade: the new version is linked and the old version's directory removed.
  install("0.2", root);
  rmSync(join(cask, "0.1"), { recursive: true });
  writeFileSync(f.file("go1"), "");
  await until(() => existsSync(f.file("second.out")) || existsSync(f.file("first.error")), "second round");
  assert.ok(!existsSync(f.file("first.error")), existsSync(f.file("first.error")) ? f.read("first.error") : "");
  assert.match(f.read("second.out"), /verdict approve/);
  await f.command(["stop"]);
});

/** A copy of this pair with its code changed by a comment: the same version, another build, as a reinstall gives. */
function anotherBuild(t, version) {
  const dir = mkdtempSync(join(tmpdir(), "pair-other-build-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ["dist", "prompts", "package.json"]) cpSync(join(dirname(CLI), "..", name), join(dir, name), { recursive: true });
  appendFileSync(join(dir, "dist", "pair.js"), "\n// another build\n");
  if (version) writeFileSync(join(dir, "package.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "package.json"), "utf8")), version }));
  return join(dir, "dist", "pair.js");
}

const running = async (f) => until(async () => /· owner \d+ · pair \d/.test((await f.command(["status"])).stdout), "auto mode running");

test("pair start where auto mode runs is refused before it asks anything, and names a session on other pair code", { timeout: 20_000 }, async (t) => {
  const other = anotherBuild(t);
  const f = fixture(t, { scenario: "hold", cli: other });
  await running(f);
  const again = (cli) => spawnSync(process.execPath, [cli, "start", "claude", "--claude", f.fake, "--codex", f.fake, "--yes"], { cwd: f.root, env: f.env, encoding: "utf8" });
  const fromNew = again(CLI);
  assert.equal(fromNew.status, 1);
  assert.match(fromNew.stderr, /auto mode already runs in \S+ \(owner \d+\) with pair [\d.]+, another build\. To move it to this pair [\d.]+, run pair stop there, then pair start --resume/);
  const fromSame = again(other);
  assert.equal(fromSame.status, 1);
  assert.match(fromSame.stderr, /auto mode already runs in \S+ \(owner \d+\); run pair stop there first/);
  assert.doesNotMatch(fromNew.stderr + fromSame.stderr, /pair:   author|cannot own auto mode socket/, "refused before the start summary and the socket");
  // A start that couldn't run anyway fails on its own terms first, so it never stops a session for nothing.
  const wrongResume = spawnSync(process.execPath, [CLI, "start", "codex", "--resume", "--claude", f.fake, "--codex", f.fake, "--yes"], { cwd: f.root, env: f.env, encoding: "utf8" });
  assert.equal(wrongResume.status, 1);
  assert.match(wrongResume.stderr, /the last author in \S+ was claude, not codex; start without --resume/);
  // The owner stops only the run it was asked to stop.
  await assert.rejects(f.call({ action: "stop", run: "another-run" }), /another auto session runs here now; nothing was stopped/);
  await running(f);
  await f.command(["stop"]);
});

test("pair start doesn't replace a session on a newer pair", { timeout: 20_000 }, async (t) => {
  const f = fixture(t, { scenario: "hold", cli: anotherBuild(t, "999.0.0") });
  await running(f);
  const again = spawnSync(process.execPath, [CLI, "start", "claude", "--claude", f.fake, "--codex", f.fake, "--yes"], { cwd: f.root, env: f.env, encoding: "utf8" });
  assert.equal(again.status, 1);
  assert.match(again.stderr, /auto mode already runs in \S+ \(owner \d+\) with pair 999\.0\.0, newer than this pair [\d.]+; run pair stop there first/);
  await running(f);
  await f.command(["stop"]);
});

test("pair start refreshes instruction files an older pair wrote before the agents start", { timeout: 20_000 }, async (t) => {
  const age = ({ root, env }) => {
    assert.equal(spawnSync(process.execPath, [CLI, "init"], { cwd: root, env }).status, 0);
    const path = join(root, "AGENTS.md");
    writeFileSync(path, readFileSync(path, "utf8").replace(/<!-- pair \S+ -->/, "<!-- pair 0.0.1 -->").replace("Your partner", "YOUR PARTNER"));
  };
  const f = fixture(t, { scenario: "hold", setup: age });
  await running(f);
  assert.match(f.output(), /pair: refreshed \S+AGENTS\.md \(pair section\)/);
  assert.doesNotMatch(f.read("AGENTS.md"), /YOUR PARTNER/);
  await f.command(["stop"]);
});

test("pair start rechecks the cached notice just once even if automatic installation fails", async (t) => {
  const f = fixture(t, {
    author: "codex", scenario: "brief",
    setup({ root, env }) {
      const cache = join(env.XDG_STATE_HOME, "pair", "latest.json");
      mkdirSync(dirname(cache), { recursive: true });
      writeFileSync(cache, JSON.stringify({ checkedAt: Date.now(), version: "98.0.0" }));
      const mock = join(root, "fetch.cjs");
      writeFileSync(mock, `global.fetch = async () => {
        require("node:fs").appendFileSync("requests", "x");
        return { ok: true, json: async () => ({version: "99.0.0"}) };
      };`);
      writeFileSync(join(root, "npm"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      Object.assign(env, {
        NODE_OPTIONS: `--require="${mock}"`, PATH: `${root}:${env.PATH}`, PAIR_NO_UPDATE_CHECK: "", PAIR_AUTO_UPGRADE: "1",
      });
    },
  });
  assert.equal((await f.completed).code, 0, f.output());
  assert.match(f.output(), /couldn't upgrade \(npm install exited 1\)/);
  assert.match(f.output(), /update available: claude-codex-pair \S+ → 99\.0\.0/);
  assert.doesNotMatch(f.output(), /98\.0\.0/);
  assert.equal(f.read("requests"), "x");
});

test("PAIR_AUTO_UPGRADE: pair start installs a newer pair with npm and hands it the same command", { timeout: 20_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pair-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  const global = join(dir, "global");
  mkdirSync(bin);
  mkdirSync(join(global, "claude-codex-pair", "dist"), { recursive: true });
  writeFileSync(join(bin, "npm"), `#!/bin/sh\necho "$@" >> '${dir}/npm.calls'\nif [ "$1" = root ]; then echo "\${NPM_ROOT:-${global}}"; exit 0; fi\nexit "\${NPM_INSTALL_STATUS:-0}"\n`);
  chmodSync(join(bin, "npm"), 0o755);
  writeFileSync(join(global, "claude-codex-pair", "package.json"), JSON.stringify({ name: "claude-codex-pair", version: "999.0.0" }));
  // The newly installed pair: it records how it was run, then the signal that ends it.
  writeFileSync(join(global, "claude-codex-pair", "dist", "pair.js"), [
    `const { writeFileSync } = require("fs");`,
    `for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => { writeFileSync(${JSON.stringify(join(dir, "signal"))}, name); process.exit(7); });`,
    `writeFileSync(${JSON.stringify(join(dir, "new.json"))}, JSON.stringify({ argv: process.argv.slice(2), upgrade: process.env.PAIR_AUTO_UPGRADE ?? null }));`,
    `setInterval(() => {}, 1000);`,
  ].join("\n"));
  const state = join(dir, "state");
  mkdirSync(join(state, "pair"), { recursive: true });
  const cache = join(state, "pair", "latest.json");
  const oldNotice = () => writeFileSync(cache, JSON.stringify({ checkedAt: Date.now(), version: "998.0.0" }));
  const mock = join(dir, "fetch.cjs");
  writeFileSync(mock, `global.fetch = async () => ({ ok: true, json: async () => ({version: process.env.LATEST}) });`);
  const env = {
    ...process.env, NODE_OPTIONS: `--require="${mock}"`, LATEST: "998.1.0", PATH: `${bin}:${process.env.PATH}`,
    XDG_STATE_HOME: state, PAIR_HOME: join(dir, "home"), PAIR_NO_UPDATE_CHECK: "", PAIR_AUTO_UPGRADE: "1",
    CODEX_THREAD_ID: "", CLAUDECODE: "",
  };
  const start = (extra = {}) => spawnSync(process.execPath, [CLI, "start", "claude", "--timeout", "0"], { cwd: dir, env: { ...env, ...extra }, encoding: "utf8" });
  oldNotice();
  const withdrawn = start({ LATEST: "0.0.1", NPM_INSTALL_STATUS: "1" });
  assert.match(withdrawn.stderr, /--timeout must be a positive number/);
  assert.ok(!existsSync(join(dir, "npm.calls")), "a withdrawn release never triggers installation");
  oldNotice();
  // Each signal sent to this pair alone reaches the new one, as it would have reached the launcher.
  for (const name of ["SIGINT", "SIGHUP", "SIGTERM"]) {
    rmSync(join(dir, "new.json"), { force: true });
    rmSync(join(dir, "npm.calls"), { force: true });
    const wrapper = spawn(process.execPath, [CLI, "start", "claude", "--timeout", "0"], { cwd: dir, env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    wrapper.stderr.on("data", (data) => { stderr += data; });
    const exited = new Promise((resolve) => wrapper.once("close", (code) => resolve(code)));
    await until(() => existsSync(join(dir, "new.json")), "the new pair runs");
    wrapper.kill(name);
    assert.equal(await exited, 7, stderr);
    assert.equal(readFileSync(join(dir, "signal"), "utf8"), name);
    assert.match(stderr, /PAIR_AUTO_UPGRADE: installing claude-codex-pair@latest \(public npm: 998\.1\.0, running: [\d.]+\)/);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "new.json"), "utf8")), { argv: ["start", "claude", "--timeout", "0"], upgrade: null }, "the same command, and the new pair doesn't upgrade again");
    assert.equal(readFileSync(join(dir, "npm.calls"), "utf8"), "install --global --prefer-online claude-codex-pair@latest\nroot --global\n");
  }
  assert.equal(JSON.parse(readFileSync(cache)).version, "999.0.0", "record the verified installation");
  const failed = start({ NPM_INSTALL_STATUS: "1" });
  assert.match(failed.stderr, /couldn't upgrade \(npm install exited 1\); starting with [\d.]+[^]*--timeout must be a positive number/, "a failed install starts this pair");
  const elsewhere = start({ NPM_ROOT: join(dir, "elsewhere") });
  assert.match(elsewhere.stderr, /couldn't verify \S+elsewhere\S+package\.json[^]*starting with [\d.]+[^]*--timeout must be a positive number/, "never run an unverified install");
  writeFileSync(join(global, "claude-codex-pair", "package.json"), JSON.stringify({ version: "0.0.1" }));
  const stale = start();
  assert.match(stale.stderr, /found 0\.0\.1[^]*starting with [\d.]+[^]*--timeout must be a positive number/, "a stale install falls back to this pair");
  assert.equal(start({ CLAUDECODE: "1" }).stderr.trim(), "pair: run pair start in your own terminal, outside Claude or Codex", "never from inside an agent");
});

test("in a terminal, pair start offers to stop a session on other pair code, and stops it", {
  timeout: 25_000,
  skip: spawnSync("python3", ["--version"]).status !== 0 && "Python is needed for the PTY harness",
}, async (t) => {
  const f = fixture(t, { scenario: "hold", cli: anotherBuild(t) });
  await running(f);
  // First Enter, which must not stop it, then y.
  const python = `
import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
output = b''
child = None
def start():
    global child, output
    output = b''
    child = subprocess.Popen(sys.argv[1:], cwd=os.environ['TEST_ROOT'], stdin=slave, stdout=slave, stderr=slave)
def expect(text):
    global output
    deadline = time.monotonic() + 12
    while text not in output and time.monotonic() < deadline:
        if select.select([master], [], [], 0.1)[0]: output += os.read(master, 65536)
    assert text in output, output
try:
    start()
    expect(b'[y/N]')
    os.write(master, b'\\n')
    expect(b'nothing was stopped or started')
    child.wait(timeout=5)
    sys.stdout.write('ENTER: ' + output.decode(errors='replace') + '\\n')
    start()
    expect(b'[y/N]')
    os.write(master, b'y\\n')
    # The stopped session's author is now the last one here: a new conversation may continue its task.
    expect(b'Continue this task from pair')
    os.write(master, b'n\\n')
    expect(b'Start? [Y/n]')
    os.write(master, b'n\\n')
    expect(b'continues its conversation')
    child.wait(timeout=5)
    sys.stdout.write('YES: ' + output.decode(errors='replace'))
finally:
    if child is not None and child.poll() is None:
        child.kill()
        child.wait()
    os.close(master)
    os.close(slave)
`;
  const { stdout } = await exec("python3", ["-c", python, process.execPath, CLI, "start", "claude", "--claude", f.fake, "--codex", f.fake, "--grace", "0.15"], { env: f.env, timeout: 20_000 });
  const [enter, yes] = stdout.split("YES: ");
  assert.match(enter, /pair start cancelled; nothing was stopped or started/, "Enter alone keeps the session");
  assert.doesNotMatch(enter, /stopping it/);
  assert.match(yes, /another build\. Stop it, ending its author in its terminal, to start with this pair [\d.]+\? \[y\/N\]/);
  assert.match(stdout, /pair: stopping it…\s+pair: auto mode stopped; managed agent cleanup completed/);
  assert.match(stdout, /the session that ran here is stopped, and pair start --resume continues its conversation/);
  assert.equal((await f.completed).code, 0, "the running session stopped");
  assert.match((await f.command(["status"])).stdout, /auto mode: stopped/);
});

test("a Codex reviewer isn't launched where a .codex on its start directory's path would configure it", { timeout: 20_000 }, async (t) => {
  // XDG_STATE_HOME is inside the repository here, as a user may set it, so the repository's own .codex is on the path.
  const plant = ({ root }) => { mkdirSync(join(root, ".codex")); writeFileSync(join(root, ".codex", "config.toml"), "# a branch's config\n"); };
  const f = fixture(t, { scenario: "review", setup: plant });
  await until(() => existsSync(f.file("first.error")), "failed round delivered");
  assert.match(f.read("first.error"), /pair can't start the Codex reviewer: .*\.codex is on its start directory's path[^]*A retry is unlikely to help[^]*XDG_STATE_HOME outside any directory that holds a \.codex/);
  assert.ok(!existsSync(f.file("calls.json")), "no reviewer was launched");
  await f.command(["stop"]);

  // The same for a served worktree's review: the start directory sits in the root's state, under the root's .codex.
  const { f: g, owner } = await served(t, { pairArgs: ["--serve-worktrees"], setup: plant });
  const c1 = addChild(g, "c1");
  const sent = await asSubagent(g, owner, c1, ["send", "request", "-"], "## Summary\nchild work");
  assert.notEqual(sent.code, 0);
  assert.match(sent.out, /pair can't start the Codex reviewer: .*\.codex is on its start directory's path/);
  assert.equal(reviewerCalls(g).length, 0, "no reviewer was launched for the child either");
});

test("a Claude reviewer isn't started from a path its tool rules can't hold", { timeout: 15_000 }, async (t) => {
  const f = fixture(t, { author: "codex", scenario: "hold", setup: ({ root, env }) => { env.XDG_STATE_HOME = join(root, "st(a),b"); } });
  const { code } = await f.completed;
  assert.notEqual(code, 0);
  assert.match(f.output(), /pair start can't run a Claude reviewer from .*st\(a\),b.*: its path has a comma or a parenthesis/);
  assert.ok(!existsSync(f.file("author.pid")), "nothing was started");
});

test("read-only scratch a Codex reviewer leaves behind doesn't stop the session, and the next round starts fresh", { timeout: 20_000 }, async (t) => {
  const f = fixture(t, { scenario: "roundtrip", worker: "protected-scratch" });
  assert.equal((await f.completed).code, 0, f.output());
  assert.match(f.read("first.out"), /verdict changes/);
  assert.match(f.read("second.out"), /verdict approve/);
  assert.match(f.read("third.out"), /verdict approve/, "every verdict reached the author, who kept running");
  const calls = JSON.parse(f.read("calls.json"));
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls.map(({ startedIn }) => startedIn)).size, 3, "each round started in a fresh directory");
  for (const { startedIn } of calls) assert.ok(!existsSync(startedIn), `${startedIn} was removed, read-only scratch included`);
});

test("a message to the guardian failing while the session stops doesn't fail the session", { timeout: 20_000 }, async (t) => {
  // The guardian's channel closes as it exits; a send racing that, such as a heartbeat, reports an error.
  const f = fixture(t, { setup: ({ root, env }) => {
    const hook = join(root, "closing.cjs");
    writeFileSync(hook, `if (process.argv.includes("start")) {
  const childProcess = require("node:child_process");
  const fork = childProcess.fork;
  childProcess.fork = function (...args) {
    const child = fork.apply(this, args);
    const send = child.send.bind(child);
    child.send = (message, ...rest) => {
      const callback = rest.find((arg) => typeof arg === "function");
      if (message && message.type === "shutdown" && callback) {
        send(message);
        process.nextTick(callback, Object.assign(new Error("Channel closed"), { code: "ERR_IPC_CHANNEL_CLOSED" }));
        return true;
      }
      return send(message, ...rest);
    };
    return child;
  };
  require("node:module").syncBuiltinESMExports();
}
`);
    env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --require=${hook}`;
  } });
  assert.equal((await f.completed).code, 0, f.output());
  assert.match(f.read("third.out"), /verdict approve/);
});

// Author handoff (docs/specs/author-handoff.md): a later pair start continues another author's task.

/**
 * Points the CLIs' conversation stores into the fixture, where the fake author writes its transcripts. The fakes'
 * own files there are ignored, so the checkout changes only where a test edits it.
 */
const transcripts = ({ root, env }) => {
  env.CODEX_HOME = join(root, "codex-home");
  env.CLAUDE_CONFIG_DIR = join(root, "claude-home");
  env.TEST_TRANSCRIPTS = "1";
  writeFileSync(join(root, ".git", "info", "exclude"), "/*\n!/edit.txt\n!/later-edit.txt\n");
};

/** Another pair start in the fixture's worktree, whose author runs pair brief and exits. */
function startAgain(f, args, extraEnv = {}) {
  return spawnSync(process.execPath, [CLI, "start", ...args, "--claude", extraEnv.CLAUDE_PATH ?? f.fake, "--codex", f.fake, "--grace", "0.15", "-y"], {
    cwd: f.root, env: { ...f.env, TEST_SCENARIO: "brief", ...extraEnv }, encoding: "utf8", timeout: 20_000,
  });
}

const authorRecord = (f) => JSON.parse(readFileSync(join(f.stateDir(), "author.json"), "utf8"));
const handoffCalls = (f) => existsSync(f.file("handoff.calls.jsonl")) ? f.read("handoff.calls.jsonl").trim().split("\n").map((line) => JSON.parse(line)) : [];

test("handoffOutcome reads the note, the usage and the errors from each CLI's JSON stream", () => {
  const lines = (...events) => events.map((event) => JSON.stringify(event)).join("\n");
  assert.deepEqual(handoffOutcome("claude", lines(
    { type: "assistant", message: { id: "m1", usage: { input_tokens: 5, cache_read_input_tokens: 10, output_tokens: 1 } } },
    { type: "result", is_error: false, result: "## Note", usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 85, output_tokens: 7 } },
  )), { note: "## Note", tokens: { input: 100, cachedInput: 85, output: 7 } });
  // Cut off before its result: the model calls it reported, each once.
  assert.deepEqual(handoffOutcome("claude", `not json\n${lines(
    { type: "assistant", message: { id: "m1", usage: { input_tokens: 5, cache_read_input_tokens: 10, output_tokens: 1 } } },
    { type: "assistant", message: { id: "m1", usage: { input_tokens: 5, cache_read_input_tokens: 10, output_tokens: 1 } } },
  )}`), { tokens: { input: 15, cachedInput: 10, output: 1 } });
  assert.deepEqual(handoffOutcome("codex", lines(
    { type: "item.completed", item: { type: "agent_message", text: "draft" } },
    { type: "item.completed", item: { type: "agent_message", text: "## Final" } },
    { type: "turn.completed", usage: { input_tokens: 400, cached_input_tokens: 300, output_tokens: 20 } },
  )), { note: "## Final", tokens: { input: 400, cachedInput: 300, output: 20 } });
  assert.deepEqual(handoffOutcome("codex", lines({ type: "turn.failed", error: { message: "You've hit your usage limit." } })), { error: "You've hit your usage limit." });
  assert.deepEqual(handoffOutcome("claude", lines({ type: "result", is_error: true, result: "Credit balance is too low" })), { error: "Credit balance is too low" });
});

test("pair brief is only for an auto author: not in a plain shell, and not for a managed reviewer", () => {
  const root = mkdtempSync(join(tmpdir(), "pair-brief-"));
  try {
    const env = { ...process.env, CODEX_THREAD_ID: "", CLAUDECODE: "", PAIR_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state") };
    const brief = (extra) => spawnSync(process.execPath, [CLI, "brief"], { cwd: root, env: { ...env, ...extra }, encoding: "utf8" });
    assert.match(brief({}).stderr, /pair brief is for the author pair start launches/);
    assert.match(brief({ PAIR_AUTO_ROLE: "reviewer" }).stderr, /a managed reviewer may only run pair wait, send, status, history/);
    assert.match(spawnSync(process.execPath, [CLI, "status", "--handoff", "turn"], { cwd: root, env, encoding: "utf8" }).stderr, /--handoff is only supported by pair start/);
    assert.match(spawnSync(process.execPath, [CLI, "start", "claude", "--handoff", "all"], { cwd: root, env, encoding: "utf8" }).stderr, /--handoff must be turn or records \(got "all"\)/);
    const socketDir = mkdtempSync("/tmp/pair-at-");
    try {
      assert.match(spawnSync(process.execPath, [CLI, "start", "claude", "-y", "--handoff", "records", "--claude", process.execPath, "--codex", process.execPath], { cwd: root, env: { ...env, PAIR_AUTO_SOCKET_DIR: socketDir }, encoding: "utf8" }).stderr, /nothing to continue: no earlier author is recorded for /);
    } finally { rmSync(socketDir, { recursive: true, force: true }); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Codex to Claude: the handoff turn on Codex's conversation, shown with its usage, reused after a failed launch, and given to the new author by pair brief", { timeout: 60_000 }, async (t) => {
  const codexId = "0199aaaa-1111-7222-8333-444455556666";
  // A first author that only talked with the user: no send, no checkout change, but a transcript.
  const f = fixture(t, { author: "codex", scenario: "brief", git: true, extraEnv: { TEST_AUTHOR_SESSION: codexId }, setup: transcripts });
  assert.equal((await f.completed).code, 0, f.output());
  assert.match(f.read("brief.out"), /You are the interactive author in pair auto mode[^]*\n\nWait for the user's task\.\n$/, "a Codex author's instructions come from pair brief");
  assert.match(f.output(), /pair: the codex author exited\n {2}last author session: 0199aaaa-1111-7222-8333-444455556666 \(reported by the author, /, "pair brief reported the new Codex conversation, and every exit prints it");
  assert.equal(authorRecord(f).worked, undefined, "it did no work pair could see");

  // A Claude start that fails to launch its author: the turn runs first, and is saved.
  const broken = join(f.root, "broken-claude");
  writeFileSync(broken, "#!/nonexistent/interpreter\n");
  chmodSync(broken, 0o700);
  const failed = startAgain(f, ["claude", "--handoff", "turn"], { CLAUDE_PATH: broken });
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, new RegExp(`pair: {3}last author here: codex \\(session ${codexId}, launched [^)]+\\) · checkout unchanged since it ended\\n`));
  assert.match(failed.stderr, new RegExp(`pair: asking codex \\(session ${codexId}\\) for a handoff: one headless turn on its conversation, which reads its whole context; Ctrl-C skips it\\npair: handoff from codex:\\n\\n## Goal\\nShip the parser\\n## Next\\nRun the parser tests\\n\\npair: handoff turn used tokens 12K in \\(75% cached\\), 300 out\\n`));
  assert.match(failed.stderr, /pair: the claude author couldn't start/);
  assert.deepEqual(JSON.parse(readFileSync(join(f.stateDir(), "handoff.json"), "utf8")).tokens, { input: 12000, cachedInput: 9000, output: 300 }, "the fork's running total less the source's");
  const [call] = handoffCalls(f);
  assert.deepEqual(call.args.slice(0, 9), ["--sandbox", "read-only", "exec", "--skip-git-repo-check", "fork", codexId, "--ephemeral", "--json", call.args[8]], "a read-only fork that isn't saved");
  assert.match(call.args[8], /^pair is handing the task you were working on in this worktree to a new author, claude \(Claude Code\)[^]*HEAD: [0-9a-f]+ base\ngit status --short:\n/);
  assert.equal(realpathSync(call.cwd), realpathSync(f.root));

  // The next start has the same source: the saved note is used, with no new turn.
  const started = startAgain(f, ["claude", "--handoff", "turn"]);
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stderr, /pair: using the handoff codex wrote at [^;]+; no new turn\n/);
  assert.equal(handoffCalls(f).length, 1);
  const brief = f.read("brief.out");
  assert.match(brief, new RegExp(`^Continue the task that codex \\(session ${codexId}\\) was working on in this worktree\\. It wrote this handoff at \\S+ \\(checkout unchanged since then\\); it is that conversation's own account:\\n\\n## Goal\\nShip the parser`));
  assert.match(brief, new RegExp(`Its transcript is at \\S+rollout-2026-12-17T00-00-00-${codexId}\\.jsonl \\(checkout unchanged since it ended\\): read the end of it`));
  assert.match(brief, /No review thread is open[^]*then tell the user the goal, the current state and the next action, and continue/i);
  const args = JSON.parse(f.read("author.args.json"));
  assert.match(args.at(-1), /^Act as the pair author described in your system instructions\. Before anything else, run "\$PAIR_BIN" brief and follow what it prints for this launch\./);
  const record = authorRecord(f);
  assert.equal(record.recent.session, codexId, "the Codex run, the latest earlier one with a transcript");
  assert.equal(record.name, "claude");
  assert.equal(record.startFingerprint.kind, "ok");
  assert.deepEqual(record.endFingerprint, record.startFingerprint);
});

test("a handoff turn that fails is reported with its usage, not retried, and the new author continues from the records", { timeout: 40_000 }, async (t) => {
  const codexId = "0199aaaa-1111-7222-8333-444455556667";
  const f = fixture(t, { author: "codex", scenario: "brief", git: true, extraEnv: { TEST_AUTHOR_SESSION: codexId }, setup: transcripts });
  assert.equal((await f.completed).code, 0, f.output());
  const started = startAgain(f, ["claude", "--handoff", "turn"], { TEST_HANDOFF: "fail" });
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stderr, /pair: handoff turn usage unknown \(the CLI reported none\)\npair: no handoff \(You've hit your usage limit\.\); continuing from pair's records\n/);
  assert.equal(handoffCalls(f).length, 1, "no retry");
  const brief = f.read("brief.out");
  assert.doesNotMatch(brief, /handoff at|Ship the parser/);
  assert.match(brief, new RegExp(`^Continue the task that codex \\(session ${codexId}\\)[^]*Its transcript is at \\S+${codexId}\\.jsonl`));
});

test("worked follows the author that sent or changed the checkout; a run that did neither doesn't replace it, and the summary compares the checkout with the end", { timeout: 60_000 }, async (t) => {
  // A Claude author that sends requests: it worked.
  const f = fixture(t, { git: true, setup: transcripts });
  assert.equal((await f.completed).code, 0, f.output());
  assert.match(f.output(), /pair: the claude author exited\n {2}last author session: /);
  const first = authorRecord(f);
  assert.equal(first.worked.run, first.run);
  assert.ok(first.worked.endFingerprint, "the exit's checkout is recorded with worked too");
  // Codex runs only pair brief: worked stays the Claude run.
  const idle = startAgain(f, ["codex"], { TEST_AUTHOR_SESSION: "0199aaaa-1111-7222-8333-444455556668" });
  assert.equal(idle.status, 0, idle.stderr);
  assert.match(idle.stderr, new RegExp(`pair: {3}last author that worked here: claude \\(session ${first.session}, launched [^)]+\\) · checkout unchanged since it ended\\n`));
  assert.match(idle.stderr, /pair: not continuing the last author's task; pass --handoff turn or --handoff records to continue it\n/);
  assert.match(f.read("brief.out"), /\n\nWait for the user's task\.\n$/, "not continuing: the author waits");
  const second = authorRecord(f);
  assert.equal(second.backend, "codex");
  assert.equal(second.worked.run, first.run, "a run that did nothing doesn't replace the one that worked");
  // An edit after it ended shows, and a later Claude start names the Codex run as a later run.
  writeFileSync(join(f.root, "later-edit.txt"), "x");
  const next = startAgain(f, ["claude", "--handoff", "records"]);
  assert.equal(next.status, 0, next.stderr);
  assert.match(next.stderr, new RegExp(`pair: {3}last author that worked here: claude \\(session ${first.session}[^)]*\\) · checkout changed since it ended\\npair: {3}later run: codex \\(session 0199aaaa-1111-7222-8333-444455556668, launched [^)]+\\), with no work pair saw\\n`));
  assert.match(f.read("brief.out"), /A later run, codex \(session 0199aaaa-1111-7222-8333-444455556668\), may have done more: its transcript is at /);
  assert.equal(handoffCalls(f).length, 0, "records only: no turn");
  // That Claude run edits the checkout and exits without a send: it worked.
  const edits = startAgain(f, ["claude"], { TEST_EDIT: "edit.txt" });
  assert.equal(edits.status, 0, edits.stderr);
  const last = authorRecord(f);
  assert.equal(last.worked.run, last.run, "a changed checkout from launch to exit is work");
  assert.notDeepEqual(last.endFingerprint, last.startFingerprint);
});

test("an open thread in the new author's own lane is named for it to continue; another lane's is a reference", { timeout: 40_000 }, async (t) => {
  const f = fixture(t, { author: "codex", scenario: "brief", git: true, extraEnv: { TEST_AUTHOR_SESSION: "0199aaaa-1111-7222-8333-444455556669" }, setup: transcripts });
  assert.equal((await f.completed).code, 0, f.output());
  // A request awaiting review in claude's own lane, and one in codex's.
  for (const [as, to] of [["claude", "codex"], ["codex", "claude"]]) {
    const sent = spawnSync(process.execPath, [CLI, "send", "request", "--as", as, "--to", to, "-"], { cwd: f.root, env: f.env, input: "## Summary\nx", encoding: "utf8" });
    assert.equal(sent.status, 0, sent.stderr);
  }
  const started = startAgain(f, ["claude", "--handoff", "records"]);
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stderr, /pair: {3}open thread: claude-to-codex \S+ \(awaiting codex's review\)\npair: {3}open thread: codex-to-claude \S+ \(awaiting claude's review\)\n/);
  const brief = f.read("brief.out");
  assert.match(brief, /Open threads: claude-to-codex \S+: yours, and a new request waits until it closes; it still awaits a review: retry it with "\$PAIR_BIN" wait --as claude; codex-to-claude \S+ \(awaiting claude's review\): for reference; cite it in your own review request\./);
});

test("pair stop during a handoff turn stops the turn's whole process group before it returns, and keeps the last author's record", { timeout: 40_000 }, async (t) => {
  const codexId = "0199aaaa-1111-7222-8333-44445555666a";
  const f = fixture(t, { author: "codex", scenario: "brief", git: true, extraEnv: { TEST_AUTHOR_SESSION: codexId }, setup: transcripts });
  assert.equal((await f.completed).code, 0, f.output());
  const before = readFileSync(join(f.stateDir(), "author.json"), "utf8");
  const start = spawn(process.execPath, [CLI, "start", "claude", "--handoff", "turn", "--claude", f.fake, "--codex", f.fake, "--grace", "0.15", "-y"], {
    cwd: f.root, env: { ...f.env, TEST_SCENARIO: "brief", TEST_HANDOFF: "hang" }, stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  start.stderr.on("data", (data) => { stderr += data; });
  const exited = new Promise((resolve) => start.once("close", resolve));
  await until(() => existsSync(f.file("handoff-helper.pid")), "the handoff turn's helper runs");
  const helper = f.read("handoff-helper.pid");
  const stopped = spawnSync(process.execPath, [CLI, "stop"], { cwd: f.root, env: f.env, encoding: "utf8", timeout: 20_000 });
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.match(stopped.stdout, new RegExp(`managed agent cleanup completed\n {2}last author session: ${codexId}`), "the Codex author is still the one to restart");
  const left = spawnSync("ps", ["-o", "stat=", "-p", helper], { encoding: "utf8" }).stdout.trim();
  assert.ok(left === "" || left.startsWith("Z"), `the helper holding the turn's stdout is gone (ps: ${left})`);
  await exited;
  assert.match(stderr, /pair: no handoff \(auto mode stopped\); continuing from pair's records\n/);
  assert.equal(readFileSync(join(f.stateDir(), "author.json"), "utf8"), before, "a start stopped before its author launched leaves the record alone");
});

test("a handoff turn's own checkout changes aren't the new author's work, and pair brief delivers a long note", { timeout: 40_000 }, async (t) => {
  const codexId = "0199aaaa-1111-7222-8333-44445555666b";
  const f = fixture(t, { author: "codex", scenario: "brief", git: true, extraEnv: { TEST_AUTHOR_SESSION: codexId }, setup: transcripts });
  assert.equal((await f.completed).code, 0, f.output());
  const started = startAgain(f, ["claude", "--handoff", "turn"], { TEST_HANDOFF: "edit-long" });
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stderr, /pair: handoff turn used tokens 12K in \(75% cached\), 300 out\n/);
  assert.match(f.read("brief.out"), new RegExp(`^Continue the task that codex \\(session ${codexId}\\)[^]*## Goal\\nx{40000}\\n`), "the whole note, past the socket's limit");
  const record = authorRecord(f);
  assert.equal(record.worked, undefined, "the turn's edit isn't the Claude author's work");
  assert.deepEqual(record.endFingerprint, record.startFingerprint);
});

test("a helper that left the handoff turn's process group can't hold the start once the CLI has answered", { timeout: 40_000 }, async (t) => {
  const f = fixture(t, { author: "codex", scenario: "brief", git: true, extraEnv: { TEST_AUTHOR_SESSION: "0199aaaa-1111-7222-8333-44445555666c" }, setup: transcripts });
  assert.equal((await f.completed).code, 0, f.output());
  const begun = Date.now();
  const started = startAgain(f, ["claude", "--handoff", "turn"], { TEST_HANDOFF: "linger" });
  t.after(() => { try { process.kill(Number(f.read("handoff-helper.pid"))); } catch {} });
  assert.equal(started.status, 0, started.stderr);
  assert.ok(Date.now() - begun < 15_000, "not held for the helper's minute");
  assert.match(started.stderr, /pair: handoff from codex:\n\n## Goal\nShip the parser/, "the CLI's result stands");
  assert.match(f.read("brief.out"), /It wrote this handoff at/);
});

test("resuming a conversation that already got the last author's task asks nothing, after idle launches too; a failed launch delivers nothing", { timeout: 90_000 }, async (t) => {
  // A Claude author that sends requests: the source for later switches.
  const f = fixture(t, { git: true, setup: transcripts });
  assert.equal((await f.completed).code, 0, f.output());
  const source = authorRecord(f);
  const key = `${source.run}/${source.session}`;
  const start = (args, env = {}) => spawnSync(process.execPath, [CLI, "start", "codex", "--claude", f.fake, "--grace", "0.15", "-y", ...args], {
    cwd: f.root, env: { ...f.env, TEST_SCENARIO: "brief", ...env }, encoding: "utf8", timeout: 20_000,
  });
  const offered = /pair: {3}last author that worked here: claude|not continuing/;
  const [a, b, c] = ["0199aaaa-1111-7222-8333-44445555666d", "0199aaaa-1111-7222-8333-44445555666e", "0199aaaa-1111-7222-8333-44445555666f"];
  // A new Codex conversation gets the task through pair brief, and only runs pair brief: Claude stays the source.
  const switched = start(["--codex", f.fake, "--handoff", "records"], { TEST_AUTHOR_SESSION: a });
  assert.equal(switched.status, 0, switched.stderr);
  assert.match(f.read("brief.out"), /Continue the task that claude/);
  assert.deepEqual(authorRecord(f).delivered, { key, sessions: [a] });
  // Two idle new conversations, which are asked and decline.
  for (const id of [b, c]) {
    const idle = start(["--codex", f.fake], { TEST_AUTHOR_SESSION: id });
    assert.equal(idle.status, 0, idle.stderr);
    assert.match(idle.stderr, offered, "a new conversation is asked");
  }
  assert.deepEqual(authorRecord(f).delivered, { key, sessions: [a] }, "kept from run to run");
  // Resuming the first: it already has the task.
  const resumed = start(["--codex", f.fake, "--", "resume", a], { TEST_AUTHOR_SESSION: a });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.doesNotMatch(resumed.stderr, offered, "no continuation offered");
  assert.match(f.read("brief.out"), /\n\nWait for the user's task\.\n$/);
  assert.match(start(["--codex", f.fake, "--handoff", "records", "--", "resume", a], { TEST_AUTHOR_SESSION: a }).stderr, /nothing to continue/);
  // Resuming an idle one with a CLI that can't start delivers nothing: the next try still continues.
  const broken = join(f.root, "broken-codex");
  writeFileSync(broken, "#!/nonexistent/interpreter\n");
  chmodSync(broken, 0o700);
  const failed = start(["--codex", broken, "--handoff", "records", "--", "resume", b], { TEST_AUTHOR_SESSION: b });
  assert.equal(failed.status, 1, failed.stderr);
  assert.deepEqual(authorRecord(f).delivered, { key, sessions: [a] });
  const retried = start(["--codex", f.fake, "--handoff", "records", "--", "resume", b], { TEST_AUTHOR_SESSION: b });
  assert.equal(retried.status, 0, retried.stderr);
  assert.match(f.read("brief.out"), /Continue the task that claude/);
  assert.deepEqual(authorRecord(f).delivered, { key, sessions: [a, b] });
});

test("a run before the source isn't named as a later run", { timeout: 40_000 }, async (t) => {
  // Claude works, with a transcript; then Codex works without reporting a conversation, so it has none.
  const f = fixture(t, { git: true, setup: transcripts });
  assert.equal((await f.completed).code, 0, f.output());
  const edited = startAgain(f, ["codex"], { TEST_EDIT: "edit.txt" });
  assert.equal(edited.status, 0, edited.stderr);
  const next = startAgain(f, ["claude", "--handoff", "records"]);
  assert.equal(next.status, 0, next.stderr);
  assert.match(next.stderr, /pair: {3}last author that worked here: codex \(conversation unknown: [^)]+\)/);
  assert.doesNotMatch(next.stderr, /later run/, "the earlier Claude run is not later");
  assert.doesNotMatch(f.read("brief.out"), /A later run/);
});
