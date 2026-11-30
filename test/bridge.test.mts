// Runs the real bridge against a real pi-intercom broker in a throwaway agent dir, with a fake agtermctl.
import { strict as assert } from "node:assert";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";

import { stableId } from "../bridge/lib.mts";

const run = promisify(execFile);
const root = new URL("..", import.meta.url).pathname;
const bin = join(root, "bin/crew-bridge");
const pkg = join(homedir(), ".pi/agent/npm/node_modules/pi-intercom");
const KEY = "lead-pane-1";

const tmp = mkdtempSync(join(tmpdir(), "pi-crew-it-"));
const fakeBin = join(tmp, "bin");
mkdirSync(fakeBin);
const agtermLog = join(tmp, "agterm.log");
const closedMarker = join(tmp, "worker-closed");
writeFileSync(
  join(fakeBin, "agtermctl"),
  `#!/bin/sh
printf '%s\\n' "$*" >> '${agtermLog}'
case "$1 $2" in
  "session new") echo '{"ok":true,"result":{"id":"agterm-worker-1"}}' ;;
  "session select") echo '{"ok":true}' ;;
  "session text") [ -e '${closedMarker}' ] && { echo '{"ok":false,"error":"no such session: x"}'; exit 1; }
                  echo 'screen' ;;
  "session close") [ "$4" = gone ] && { echo '{"ok":false,"error":"no such session: gone"}'; exit 1; }
                   [ "$4" = stuck ] && { echo '{"ok":false,"error":"busy"}'; exit 1; }
                   echo '{"ok":true}' ;;
esac
`,
);
chmodSync(join(fakeBin, "agtermctl"), 0o755);

const env = {
  ...process.env,
  PI_CODING_AGENT_DIR: join(tmp, "agent"),
  PI_CREW_DIR: join(tmp, "crew"),
  PI_CREW_INTERCOM_PKG: pkg,
  AGTERM_SESSION_ID: "lead-agterm",
  PI_CREW_EXIT_CHECK_MS: "300",
  PATH: `${fakeBin}:${process.env.PATH}`,
};
// The worker-side client must see the same broker dir before pi-intercom computes its paths.
process.env.PI_CODING_AGENT_DIR = env.PI_CODING_AGENT_DIR;
const { IntercomClient } = await import(join(pkg, "broker/client.ts"));

type Event = Record<string, any>;
class Bridge {
  proc: ChildProcess;
  events: Event[] = [];
  private waiters: Array<() => void> = [];
  constructor(key = KEY, e: NodeJS.ProcessEnv = env) {
    this.proc = spawn(bin, ["serve", "--key", key, "--name", "test-lead"], { env: e, stdio: ["ignore", "pipe", "inherit"] });
    let buf = "";
    this.proc.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        this.events.push(JSON.parse(buf.slice(0, nl)));
        buf = buf.slice(nl + 1);
        for (const w of this.waiters.splice(0)) w();
      }
    });
  }
  async next(pred: (e: Event) => boolean, ms = 20_000): Promise<Event> {
    const deadline = Date.now() + ms;
    for (;;) {
      const hit = this.events.find(pred);
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error(`timeout; events: ${JSON.stringify(this.events)}`);
      await new Promise<void>(resolve => {
        this.waiters.push(resolve);
        setTimeout(resolve, 200);
      });
    }
  }
  async stop() {
    if (this.proc.exitCode !== null) return;
    const exited = new Promise(resolve => this.proc.once("exit", resolve));
    this.proc.kill("SIGTERM");
    await exited;
  }
}

async function call(request: object, key = KEY, e: NodeJS.ProcessEnv = env): Promise<{ code: number; body: Event }> {
  try {
    const { stdout } = await run(bin, ["call", "--key", key, JSON.stringify(request)], { env: e });
    return { code: 0, body: JSON.parse(stdout) };
  } catch (error: any) {
    return { code: error.code, body: JSON.parse(error.stdout) };
  }
}

const leadId = stableId("pi-crew-lead", KEY);
let workerId = "";
const clients: any[] = [];
let bridge: Bridge | undefined;
let broker: ChildProcess;
before(async () => {
  broker = spawn(process.execPath, ["--import", join(homedir(), ".pi/agent/npm/node_modules/tsx/dist/esm/index.mjs"), join(pkg, "broker/broker.ts")], { env, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((resolve, reject) => {
    broker.stdout!.on("data", chunk => { if (String(chunk).includes("Intercom broker started")) resolve(); });
    broker.once("error", reject);
    broker.once("exit", code => reject(new Error(`broker exited before startup: ${code}`)));
  });
});
after(async () => {
  await bridge?.stop();
  for (const c of clients) await c.disconnect().catch(() => {});
  if (broker && broker.exitCode === null && broker.signalCode === null) {
    const exited = new Promise(resolve => broker.once("exit", resolve));
    broker.kill("SIGTERM");
    await exited;
  }
  rmSync(tmp, { recursive: true, force: true });
});

async function workerClient(id = workerId, name = "api", status?: string) {
  const client = new IntercomClient();
  const inbox: any[] = [];
  client.on("message", (_from: unknown, message: any) => inbox.push(message));
  await client.connect({ cwd: tmp, model: "fake", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now(), name, ...(status ? { status } : {}) }, id);
  clients.push(client);
  return { client, inbox };
}

test("bridge round trip: start broker, spawn, both directions, replay until ack, stop", async t => {
  bridge = new Bridge();
  const ready = await bridge.next(e => e.type === "ready");
  assert.equal(ready.lead.id, leadId);
  let runId = "";

  await t.test("spawn writes brief and launcher and records the agterm session", async () => {
    const { code, body } = await call({
      op: "spawn",
      name: "api",
      cwd: tmp,
      task: "say hi",
      group: "backend",
    });
    assert.equal(code, 0, JSON.stringify(body));
    assert.match(body.worker.id, /^[0-9a-f-]{36}$/);
    workerId = body.worker.id;
    assert.equal(body.worker.agtermSession, "agterm-worker-1");
    assert.equal(typeof body.worker.runId, "string");
    runId = body.worker.runId;
    assert.deepEqual(body.worker.task, { text: "say hi", at: body.worker.startedAt });
    assert.deepEqual([body.worker.n, body.worker.group, body.worker.state], [1, "backend", "work"]);
    await bridge!.next((e) => e.type === "feed" && e.msg.kind === "out" && e.msg.text === "say hi");
    assert.equal((await call({ op: "spawn", name: "web", cwd: tmp, group: "Bad Group" })).code, 1);
    const wdir = join(env.PI_CREW_DIR, KEY, "workers/api");
    assert.match(readFileSync(join(wdir, "brief.md"), "utf8"), new RegExp(leadId));
    assert.ok(existsSync(join(wdir, "launch.sh")));
    assert.match(readFileSync(agtermLog, "utf8"), /session new --after lead-agterm --no-select/);
    assert.equal((await call({ op: "spawn", name: "api", cwd: tmp })).code, 1);
    assert.equal((await call({ op: "spawn", name: "Bad Name", cwd: tmp })).code, 1);
  });

  const worker = await workerClient();

  await t.test("lead → worker by name; only an explicit new task updates task state", async () => {
    const { code, body } = await call({ op: "send", to: "api", text: "ordinary reply" });
    assert.equal(code, 0, JSON.stringify(body));
    for (let i = 0; i < 50 && worker.inbox.length === 0; i++)
      await new Promise((r) => setTimeout(r, 100));
    assert.equal(worker.inbox[0]?.content.text, "ordinary reply");
    const file = join(env.PI_CREW_DIR, KEY, "workers.json");
    assert.equal(JSON.parse(readFileSync(file, "utf8"))[0].task.text, "say hi");
    const next = await call({ op: "send", to: "api", text: "start task 2", task: "task 2" });
    assert.equal(next.code, 0, JSON.stringify(next.body));
    assert.equal(JSON.parse(readFileSync(file, "utf8"))[0].task.text, "task 2");
    const bad = await call({ op: "send", to: "00000000-0000-4000-8000-000000000000", text: "x" });
    assert.equal(bad.code, 1);
    assert.equal(bad.body.ok, false);
  });

  let reportId = "";
  await t.test("worker → lead arrives as a message event tagged with the worker name", async () => {
    const sent = await worker.client.send(leadId, { text: "done: hi" });
    assert.equal(sent.delivered, true);
    reportId = sent.id;
    const ev = await bridge!.next((e) => e.type === "message" && e.id === reportId);
    assert.equal(ev.from.worker, "api");
    assert.equal(ev.text, "done: hi");
    assert.equal(ev.kind, "done");
    const feed = await bridge!.next((e) => e.type === "feed" && e.msg.id === reportId);
    assert.deepEqual(
      [feed.msg.kind, feed.msg.text, feed.msg.worker, feed.msg.sender, feed.msg.runId],
      ["done", "hi", "api", "worker", runId],
    );
    const checked = await bridge!.next(
      (e) => e.type === "feedset" && e.feed.some((m: any) => m.id === reportId && m.checks?.at),
    );
    const checkedMsg = checked.feed.find((m: any) => m.id === reportId);
    assert.deepEqual([checkedMsg.sender, checkedMsg.runId], ["worker", runId]);
    assert.equal(typeof checkedMsg.checks.at, "number");
    const history = await call({ op: "history", name: "api", limit: 10 });
    assert.equal(history.code, 0, JSON.stringify(history.body));
    assert.ok(history.body.messages.some((m: any) => m.id === reportId && m.checks?.at));
    assert.equal(history.body.runId, runId);
    const w = await bridge!.next((e) => e.type === "workers" && e.workers[0].unread === 1);
    assert.equal(w.workers[0].state, "idle");
  });

  await t.test("a Q: report opens a question; the lead's answer closes it; read clears unread", async () => {
    const asked = await worker.client.send(leadId, { text: "Q: drop the old table?" });
    const open = await bridge!.next(e => e.type === "workers" && e.workers[0].state === "ask");
    assert.deepEqual([open.workers[0].ask.id, open.workers[0].ask.text, open.workers[0].unread], [asked.id, "drop the old table?", 2]);
    await worker.client.send(leadId, { text: "still checking" });
    await bridge!.next(e => e.type === "workers" && e.workers[0].unread === 3 && e.workers[0].state === "ask");
    const answer = await call({ op: "send", to: "api", text: "yes", replyTo: asked.id });
    assert.equal(answer.code, 0, JSON.stringify(answer.body));
    const answered = await bridge!.next(e => e.type === "workers" && e.workers[0].state === "work");
    assert.deepEqual([answered.workers[0].ask, answered.workers[0].unread], [undefined, 0]);
    await worker.client.send(leadId, { text: "progress" });
    await bridge!.next(e => e.type === "workers" && e.workers[0].unread === 1);
    assert.equal((await call({ op: "read", name: "api" })).code, 0);
    await bridge!.next(e => e.type === "workers" && e.workers[0].unread === 0 && e.workers[0].last.text === "progress");
    assert.equal((await call({ op: "focus", name: "api" })).code, 0);
    assert.match(readFileSync(agtermLog, "utf8"), /session select --target agterm-worker-1/);
    for (const id of [asked.id]) await call({ op: "ack", id });
  });

  await t.test("an un-acked report is replayed after a bridge restart, an acked one is not", async () => {
    await bridge!.stop();
    bridge = new Bridge();
    const ready = await bridge.next(e => e.type === "ready");
    assert.ok(ready.feed.some((m: any) => m.id === reportId), "ready replays the feed");
    assert.equal(ready.workers[0].n, 1);
    assert.equal(ready.workers[0].runId, runId);
    await bridge.next(e => e.type === "message" && e.id === reportId);
    assert.equal((await call({ op: "ack", id: reportId })).code, 0);
    await bridge.stop();
    bridge = new Bridge();
    await bridge.next(e => e.type === "ready");
    await new Promise(r => setTimeout(r, 500));
    assert.deepEqual(bridge.events.filter(e => e.type === "message").map(e => e.id).filter(id => id === reportId), []);
  });

  await t.test("a report sent while the bridge is down comes once, after ready and the older unacked ones", async () => {
    await bridge!.stop();
    const sent = await worker.client.send(leadId, { text: "while you were out" });
    assert.equal(sent.delivered, true);
    bridge = new Bridge();
    await bridge.next(e => e.type === "message" && e.text === "while you were out");
    await new Promise(r => setTimeout(r, 300));
    const kinds = bridge.events.filter(e => e.type === "ready" || e.type === "message").map(e => (e.type === "ready" ? "ready" : e.text));
    assert.equal(kinds[0], "ready");
    assert.deepEqual(kinds.filter(k => k === "while you were out"), ["while you were out"], "announced once");
    for (const older of ["still checking", "progress"]) assert.ok(kinds.indexOf(older) > 0 && kinds.indexOf(older) < kinds.indexOf("while you were out"), older);
  });

  await t.test("replies survive a bridge restart and never fall back after a cancelled ask", async () => {
    const waitFor = async (pred: (m: any) => boolean) => {
      for (let i = 0; i < 50 && !worker.inbox.some(pred); i++) await new Promise(r => setTimeout(r, 100));
      return worker.inbox.find(pred);
    };
    const asked = await worker.client.send(leadId, { text: "which port?", expectsReply: true });
    await bridge!.next(e => e.type === "message" && e.id === asked.id);
    await call({ op: "ack", id: asked.id });
    await bridge!.stop();
    bridge = new Bridge();
    await bridge.next(e => e.type === "ready");
    assert.equal((await call({ op: "send", to: "api", text: "8080", replyTo: asked.id })).code, 0);
    assert.equal((await waitFor(m => m.content.text === "8080"))?.replyTo, asked.id);

    const dropped = await worker.client.send(leadId, { text: "which host?", expectsReply: true });
    await bridge.next(e => e.type === "message" && e.id === dropped.id);
    await call({ op: "ack", id: dropped.id });
    worker.client.cancelAsk(dropped.id);
    await worker.client.listSessions(); // Same connection: the broker processes cancellation before this response.
    const late = await call({ op: "send", to: "api", text: "localhost", replyTo: dropped.id });
    if (late.code === 0) {
      // 0.19 can demote the verified late reply itself. A bridge retry would lose this evidence.
      assert.equal(late.body.demoted, "late_reply");
      const received = await waitFor(m => m.content.text === "localhost");
      assert.ok(received);
      assert.equal(received.replyTo, undefined);
    } else {
      assert.match(late.body.error, /E_REPLY_TARGET/);
      assert.ok(!worker.inbox.some((m: any) => m.content.text === "localhost"));
    }
  });

  await t.test("list returns the crew as rows and the live sessions", async () => {
    const { code, body } = await call({ op: "list" });
    assert.equal(code, 0);
    assert.equal(body.sessions, undefined);
    const all = await call({ op: "list", scope: "all" });
    assert.equal(all.code, 0, JSON.stringify(all.body));
    assert.ok(all.body.sessions.some((s: any) => s.id === workerId));
    const [row] = body.crew;
    assert.deepEqual([row.n, row.name, row.waitingOnLead, row.cwd, row.id], [1, "api", false, tmp, workerId]);
    assert.match(row.lastMessage, /^\d+m ago$/);
    assert.equal(row.live, "status unknown", "no status from this client, and first seen by this bridge: no duration");
  });

  await t.test("a worker that leaves the broker stays live while its session is open, is stopped once closed", async () => {
    await worker.client.disconnect();
    await new Promise(r => setTimeout(r, 1200));
    const before = bridge!.events.filter(e => e.type === "workers").at(-1);
    assert.notEqual(before?.workers[0].state, "gone");
    const again = await workerClient();
    writeFileSync(closedMarker, "");
    await again.client.disconnect();
    const gone = await bridge!.next(e => e.type === "workers" && e.workers[0].state === "gone");
    assert.equal(gone.workers[0].agtermSession, undefined);
  });

  await t.test("stop keeps the worker when close fails, marks it gone, then a second stop forgets it", async () => {
    const file = join(env.PI_CREW_DIR, KEY, "workers.json");
    const setSession = (id: string) => {
      const ws = JSON.parse(readFileSync(file, "utf8"));
      ws[0].agtermSession = id;
      ws[0].state = "work";
      writeFileSync(file, JSON.stringify(ws));
    };
    await bridge!.stop();
    setSession("stuck");
    bridge = new Bridge();
    await bridge.next(e => e.type === "ready");
    assert.equal((await call({ op: "stop", name: "api" })).code, 1);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).length, 1);
    await bridge.stop();
    setSession("gone");
    bridge = new Bridge();
    await bridge.next(e => e.type === "ready");
    assert.equal((await call({ op: "stop", name: "api" })).code, 0);
    const gone = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual([gone.length, gone[0].state, gone[0].agtermSession], [1, "gone", undefined]);
    const again = await call({ op: "spawn", name: "api", cwd: tmp });
    assert.equal(again.code, 0, JSON.stringify(again.body));
    assert.equal(again.body.worker.n, 2, "numbers are never reused");
    assert.notEqual(again.body.worker.id, workerId, "each spawn gets a new identity");
    assert.equal((await call({ op: "stop", name: "api" })).code, 0);
    assert.equal((await call({ op: "stop", name: "api" })).code, 0);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).length, 0);
    const feed = readFileSync(join(env.PI_CREW_DIR, KEY, "feed.jsonl"), "utf8");
    assert.doesNotMatch(feed, /"worker":"api"/, "forgetting a worker drops its messages");
    await bridge!.next(e => e.type === "feedset" && e.feed.every((m: any) => m.worker !== "api"));
  });

  await t.test("call to a missing bridge exits 2", async () => {
    await bridge!.stop();
    const { code, body } = await call({ op: "list" });
    assert.equal(code, 2);
    assert.match(body.error, /bridge unreachable/);
  });
});

test("lead feedback, quiet notices, and explicit peer addressing", async t => {
  const key = "lead-pane-2";
  rmSync(closedMarker, { force: true });
  const e2 = { ...env, PI_CREW_IDLE_MIN: "0.01", PI_CREW_IDLE_CHECK_MS: "100" };
  const g = (cwd: string, ...args: string[]) => run("git", ["-C", cwd, ...args]).then(r => r.stdout.trim());
  const main = join(tmp, "repo");
  await run("git", ["init", "-q", "-b", "main", main]);
  for (const [k, v] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"]]) await g(main, "config", k!, v!);
  writeFileSync(join(main, "a.txt"), "a\n");
  await g(main, "add", ".");
  await g(main, "commit", "-qm", "init");
  const wt = join(tmp, "repo-wt");
  await g(main, "worktree", "add", "-q", "-b", "feat/x", wt);

  let b = new Bridge(key, e2);
  t.after(() => b.stop());
  const lead2 = stableId("pi-crew-lead", key);
  await b.next(e => e.type === "ready");

  await t.test("a task in a checkout on the default branch is refused unless allowed", async () => {
    const refused = await call({ op: "spawn", name: "onmain", cwd: main, task: "edit" }, key, e2);
    assert.equal(refused.code, 1);
    assert.match(refused.body.error, /on the default branch main; give the worker its own worktree/);
    const spawned = await call({ op: "spawn", name: "onmain", cwd: main, task: "edit", allowDefaultBranch: true }, key, e2);
    assert.equal(spawned.code, 0, JSON.stringify(spawned.body));
    const onmain = await workerClient(spawned.body.worker.id, "onmain", "thinking");
    const head = await g(main, "rev-parse", "HEAD");
    const report = await onmain.client.send(lead2, { text: `DONE: inspected\nhead: ${head}\nbranch: main\ntests: none\nrc: 0\nlogs: none` });
    const checked = (await b.next(e => e.type === "message" && e.id === report.id)).checks;
    assert.deepEqual(checked, { ok: true, notes: [] });
    const ready = JSON.parse(readFileSync(join(e2.PI_CREW_DIR, key, "workers.json"), "utf8"));
    assert.equal(ready.find((w: { name: string; allowDefaultBranch?: boolean }) => w.name === "onmain").allowDefaultBranch, true);
    assert.equal((await call({ op: "stop", name: "onmain" }, key, e2)).code, 0);
  });

  const spawned = await call({ op: "spawn", name: "slim", cwd: wt, task: "fix it" }, key, e2);
  assert.equal(spawned.code, 0, JSON.stringify(spawned.body));
  const slimId = spawned.body.worker.id;
  const slim = await workerClient(slimId, "slim", "thinking");

  await t.test("DONE carries the bridge's git checks", async () => {
    const head = await g(wt, "rev-parse", "HEAD");
    const ok = await slim.client.send(lead2, { text: `DONE: fixed\nhead: ${head}\nbranch: feat/x\ntests: bin/test\nrc: 0\nlogs: none` });
    const good = await b.next(e => e.type === "message" && e.id === ok.id);
    assert.deepEqual(good.checks, { ok: true, notes: [] });
    const lie = await slim.client.send(lead2, { text: "DONE: fixed, trust me" });
    const bad = await b.next(e => e.type === "message" && e.id === lie.id);
    assert.equal(bad.checks.ok, false);
    assert.match(bad.checks.notes[0], /^missing head, branch, tests, rc, logs$/);
    const progress = await slim.client.send(lead2, { text: "still going" });
    assert.equal((await b.next(e => e.type === "message" && e.id === progress.id)).checks, undefined);
  });

  await t.test("a working worker idle on intercom adds an inspection once per idle stretch", async () => {
    // Its DONE left it idle; only a task from the lead puts it back to work.
    assert.equal((await call({ op: "send", to: "slim", text: "one more thing", task: "one more thing" }, key, e2)).code, 0);
    slim.client.updatePresence({ status: "idle" });
    const alert = await b.next(e => e.type === "feed" && e.msg.kind === "idle" && e.msg.worker === "slim", 5_000);
    assert.match(alert.msg.text, /^idle on intercom for \d+m, last message \d+m ago, with no Q: or DONE:\./);
    assert.equal(alert.msg.inspection, true);
    await new Promise(r => setTimeout(r, 800));
    assert.equal(b.events.filter(e => e.type === "feed" && e.msg.kind === "idle").length, 1, "no repeat in the same stretch");
    assert.equal(b.events.some(e => e.type === "message" && e.kind === "idle"), false);
    slim.client.updatePresence({ status: "thinking" });
    await new Promise(r => setTimeout(r, 300));
    slim.client.updatePresence({ status: "idle" });
    await b.next(e => e.type === "feed" && e.msg.kind === "idle" && e.msg.id !== alert.msg.id, 5_000);
  });

  await t.test("send resolves an external session by exact id and rejects a miss", async () => {
    const other = await workerClient("55555555-eeee-4eee-8eee-000000000055", "CI-Agent");
    const sent = await call({ op: "send", to: "55555555-eeee-4eee-8eee-000000000055", text: "hello ci" }, key, e2);
    assert.equal(sent.code, 0, JSON.stringify(sent.body));
    assert.equal(sent.body.to, "55555555-eeee-4eee-8eee-000000000055");
    for (let i = 0; i < 50 && other.inbox.length === 0; i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(other.inbox[0]?.content.text, "hello ci");
    const external = await other.client.send(lead2, { text: "external report" });
    const pane = await b.next(e => e.type === "feed" && e.msg.id === external.id);
    assert.equal(pane.msg.inspection, true);
    assert.equal(pane.msg.text, "external report");
    await new Promise(r => setTimeout(r, 300));
    assert.equal(b.events.some(e => e.type === "message" && e.id === external.id), false);
    const miss = await call({ op: "send", to: "nobody", text: "x" }, key, e2);
    assert.equal(miss.code, 1);
    assert.match(miss.body.error, /no live worker or session with exact id "nobody"/);
  });

  await t.test("list shows live status and the open question", async () => {
    await slim.client.send(lead2, { text: "Q: merge now?" });
    await b.next(e => e.type === "workers" && e.workers.some((w: any) => w.name === "slim" && w.state === "ask"));
    const { body } = await call({ op: "list" }, key, e2);
    const row = body.crew.find((r: any) => r.name === "slim");
    assert.deepEqual([row.waitingOnLead, row.question, row.state], [true, "merge now?", "ask"]);
    assert.match(row.live, /^idle \d+m$/);
  });

  await t.test("an answer sent by session id updates the worker record", async () => {
    const sent = await call({ op: "send", to: slimId, text: "yes, merge" }, key, e2);
    assert.equal(sent.code, 0, JSON.stringify(sent.body));
    await b.next(e => e.type === "workers" && e.workers.some((w: any) => w.name === "slim" && w.state === "work" && !w.ask));
    await b.next(e => e.type === "feed" && e.msg.kind === "out" && e.msg.text === "yes, merge" && e.msg.worker === "slim");
  });

  await t.test("two spawns of one name at once: exactly one wins", async () => {
    const both = await Promise.all([1, 2].map(() => call({ op: "spawn", name: "dup", cwd: wt, task: "x" }, key, e2)));
    assert.deepEqual(both.map(r => r.code).sort(), [0, 1]);
    assert.match(both.find(r => r.code === 1)!.body.error, /worker dup already exists/);
  });

  await t.test("a DONE replayed from the inbox after a restart gets its checks", async () => {
    await b.stop();
    const inboxFile = join(e2.PI_CREW_DIR, key, "inbox.json");
    const id = "replayed-done-1";
    writeFileSync(inboxFile, JSON.stringify([{
      type: "message", runId: JSON.parse(readFileSync(join(e2.PI_CREW_DIR, key, "workers.json"), "utf8")).find((w: any) => w.name === "slim").runId, from: { id: slimId, name: "slim", cwd: wt, worker: "slim" }, id, expectsReply: false, kind: "done", text: "DONE: shipped",
    }]));
    b = new Bridge(key, e2);
    const ev = await b.next(e => e.type === "message" && e.id === id);
    assert.equal(ev.checks?.ok, false);
    assert.match(ev.checks.notes[0], /^missing head/);
    assert.ok(JSON.parse(readFileSync(inboxFile, "utf8")).find((m: any) => m.id === id).checks, "stored with its checks");
  });
});
