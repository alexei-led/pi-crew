// Drives createCrew with fakes: no broker, no agterm, no git. The wire-level behavior is in bridge.test.mts.
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createCrew, type Crew, type CrewDeps, type Incoming, type Peer } from "../bridge/crew.mts";
import { readLines, stableId, type Git, type SessionInfo } from "../bridge/lib.mts";
import type { BridgeEvent } from "../types/index.d.ts";

const KEY = "pane-1";
const LEGACY_API_ID = stableId("pi-crew-worker", KEY, "api");
const NO_SESSION = Object.assign(new Error("exit 1"), { stdout: '{"ok":false,"error":"no such session: s1"}' });

type Setup = {
  dir: string;
  crew: Crew;
  events: BridgeEvent[];
  agtermCalls: string[][];
  sent: Array<{ to: string; text: string; replyTo?: string }>;
  receipts: string[];
  sessions: SessionInfo[];
  clock: { at: number };
  /** Replaces what the fake agtermctl does for a command. */
  agtermFails: Map<string, unknown>;
  gitOut: Map<string, string>;
  sendResults: Array<{ delivered: boolean; id?: string; reason?: string; code?: string }>;
  spawnedIds: Map<string, string>;
};

function setup(options: { dir?: string; deps?: Partial<CrewDeps> } = {}): Setup {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "pi-crew-unit-"));
  const events: BridgeEvent[] = [];
  const agtermCalls: string[][] = [];
  const sent: Setup["sent"] = [];
  const receipts: string[] = [];
  const sessions: SessionInfo[] = [];
  const clock = { at: 1_000_000 };
  const agtermFails = new Map<string, unknown>();
  const gitOut = new Map<string, string>();
  const sendResults: Setup["sendResults"] = [];
  const git: Git = async (_cwd, args) => gitOut.get(args.join(" "));
  const crew = createCrew(dir, {
    key: KEY,
    leadName: "lead",
    emit: event => events.push(event),
    client: {
      listSessions: async () => sessions,
      send: async (to, opts) => {
        sent.push({ to, text: opts.text, ...(opts.replyTo ? { replyTo: opts.replyTo } : {}) });
        return sendResults.shift() ?? { delivered: true, id: `sent-${sent.length}` };
      },
      sendMessageReceipt: r => receipts.push(r.messageId),
    },
    agterm: async args => {
      agtermCalls.push(args);
      const fail = agtermFails.get(args.slice(0, 2).join(" "));
      if (fail) throw fail;
      return args[1] === "new" ? '{"ok":true,"result":{"id":"s1"}}' : args[1] === "text" ? "screen\n" : "";
    },
    git,
    now: () => clock.at,
    agtermSession: "lead-pane",
    defaultModel: "test/model",
    exitCheckMs: 0,
    ...options.deps,
  });
  const spawnedIds = new Map<string, string>();
  const handle = crew.handle;
  crew.handle = async request => {
    const result = await handle(request);
    if ("worker" in result) {
      const worker = result.worker as { name: string; id: string };
      spawnedIds.set(worker.name, worker.id);
    }
    return result;
  };
  return { dir, crew, events, agtermCalls, sent, receipts, sessions, clock, agtermFails, gitOut, sendResults, spawnedIds };
}

const eventsOf = <T extends BridgeEvent["type"]>(s: Setup, type: T) => s.events.filter((e): e is Extract<BridgeEvent, { type: T }> => e.type === type);
const lastWorkers = (s: Setup) => eventsOf(s, "workers").at(-1)!.workers;
const apiId = (s: Setup) => s.spawnedIds.get("api")!;
const errors = (s: Setup) => eventsOf(s, "error").map(e => e.error);
const json = (dir: string, name: string) => JSON.parse(readFileSync(join(dir, name), "utf8"));
const peer = (id: string, name = "api"): Peer => ({ id, name, cwd: "/work" });
const incoming = (id: string, text: string, extra: Partial<Incoming> = {}): Incoming => ({ id, content: { text }, ...extra });
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 5));
  assert.ok(check(), `timed out waiting for ${what}`);
}

test("spawn uses Pi's default model and a per-worker executable when requested", async () => {
  const s = setup();
  for (const [name, model] of [["api", undefined], ["web", "other/model"]] as const) {
    const command = "/opt/pi personal";
    await s.crew.handle({ op: "spawn", name, cwd: "/work", command, model });
    const script = readFileSync(join(s.dir, "workers", name, "launch.sh"), "utf8");
    assert.ok(script.includes("exec '/opt/pi personal'" + (model ? " --model 'other/model'" : "") + " --name"));
    const worker = lastWorkers(s).find(w => w.name === name);
    assert.deepEqual([worker?.command, worker?.model], [command, model]);
  }
});

test("spawn records the worker, writes brief and launcher, opens the agterm session after the lead's", async () => {
  const s = setup();
  const { worker } = (await s.crew.handle({
    op: "spawn",
    name: "api",
    cwd: "/work",
    task: "build it",
    group: "backend",
  })) as { worker: any };
  assert.deepEqual(
    [worker.model, worker.n, worker.group, worker.state, worker.agtermSession],
    ["test/model", 1, "backend", "work", "s1"],
  );
  assert.match(worker.id, /^[0-9a-f-]{36}$/);
  assert.notEqual(worker.id, LEGACY_API_ID);
  assert.equal(typeof worker.runId, "string");
  assert.deepEqual(worker.task, { text: "build it", at: s.clock.at });
  assert.equal(worker.last.text, "you: build it");
  assert.match(readFileSync(join(s.dir, "workers/api/brief.md"), "utf8"), /First task:\nbuild it$/);
  assert.match(readFileSync(join(s.dir, "workers/api/launch.sh"), "utf8"), /--model 'test\/model'/);
  assert.deepEqual(s.agtermCalls[0]!.slice(0, 5), [
    "session",
    "new",
    "--after",
    "lead-pane",
    "--no-select",
  ]);
  assert.equal(json(s.dir, "workers.json")[0].agtermSession, "s1");
  assert.deepEqual(
    eventsOf(s, "feed").map((e) => [e.msg.kind, e.msg.text, e.msg.worker]),
    [["out", "build it", "api"]],
  );
  assert.deepEqual(
    [eventsOf(s, "feed")[0]!.msg.sender, eventsOf(s, "feed")[0]!.msg.runId],
    ["lead", worker.runId],
  );
  const restarted = setup({ dir: s.dir });
  const history = (await restarted.crew.handle({ op: "history", name: "api" })) as {
    runId: string;
  };
  assert.equal(history.runId, worker.runId, "the persisted run identity survives bridge restart");
});

test("spawn is refused for a bad name or group, a duplicate, a missing agterm, or the default branch", async () => {
  const s = setup();
  await assert.rejects(s.crew.handle({ op: "spawn", name: "Bad Name", cwd: "/w" }), /worker name must match/);
  await assert.rejects(s.crew.handle({ op: "spawn", name: "ok", cwd: "/w", group: "Bad" }), /group must match/);
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w" });
  await assert.rejects(s.crew.handle({ op: "spawn", name: "api", cwd: "/w" }), /already exists; stop it first/);
  const both = await Promise.allSettled([1, 2].map(() => s.crew.handle({ op: "spawn", name: "dup", cwd: "/w" })));
  assert.deepEqual(both.map(r => r.status).sort(), ["fulfilled", "rejected"]);
  s.gitOut.set("branch --show-current", "main");
  s.gitOut.set("symbolic-ref --short refs/remotes/origin/HEAD", "origin/main");
  await assert.rejects(s.crew.handle({ op: "spawn", name: "edit", cwd: "/repo", task: "x" }), /on the default branch main/);
  assert.ok(await s.crew.handle({ op: "spawn", name: "edit", cwd: "/repo", task: "x", allowDefaultBranch: true }));
  const outside = setup({ deps: { agtermSession: undefined } });
  await assert.rejects(outside.crew.handle({ op: "spawn", name: "api", cwd: "/w" }), /not running inside agterm/);
});

test("a failed agterm session leaves the worker gone and says why", async () => {
  const s = setup();
  s.agtermFails.set("session new", new Error("agtermctl exploded"));
  await assert.rejects(s.crew.handle({ op: "spawn", name: "api", cwd: "/w" }), /agtermctl session new failed: agtermctl exploded/);
  assert.equal(lastWorkers(s)[0]!.state, "gone");
  s.agtermFails.clear();
  const again = (await s.crew.handle({ op: "spawn", name: "api", cwd: "/w" })) as { worker: { n: number } };
  assert.equal(again.worker.n, 2, "a gone name can be spawned again, with a new number");
});

test("send tasks update only when explicitly named and delivered", async () => {
  const s = setup();
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w", task: "initial task" });
  const initialTask = lastWorkers(s)[0]!.task;
  s.crew.onMessage(peer(apiId(s)), incoming("r1", "progress"));
  assert.equal(lastWorkers(s)[0]!.unread, 1);
  const reply = (await s.crew.handle({ op: "send", to: "api", text: "ordinary reply" })) as {
    to: string;
    delivered: boolean;
  };
  assert.deepEqual(
    [reply.to, reply.delivered, s.sent],
    [apiId(s), true, [{ to: apiId(s), text: "ordinary reply" }]],
  );
  let w = lastWorkers(s)[0]!;
  assert.deepEqual(
    [w.state, w.unread, w.last!.text, w.task],
    ["work", 1, "you: ordinary reply", initialTask],
  );
  assert.deepEqual(
    [eventsOf(s, "feed").at(-1)!.msg.sender, eventsOf(s, "feed").at(-1)!.msg.runId],
    ["lead", w.runId],
  );

  await s.crew.handle({ op: "send", to: "api", text: "begin search", task: "search the codebase" });
  w = lastWorkers(s)[0]!;
  assert.deepEqual(w.task, { text: "search the codebase", at: s.clock.at });
  assert.equal(json(s.dir, "workers.json")[0].task.text, "search the codebase");
});

test("send that the broker does not deliver is an error and records or updates nothing", async () => {
  const s = setup();
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w", task: "existing task" });
  const before = lastWorkers(s)[0]!.task;
  s.sendResults.push({ delivered: false, reason: "offline", code: "E_OFFLINE" });
  await assert.rejects(
    s.crew.handle({ op: "send", to: "api", text: "x", task: "undelivered task" }),
    /not delivered to api: offline \(E_OFFLINE\)/,
  );
  assert.deepEqual(lastWorkers(s)[0]!.task, before);
  assert.equal(eventsOf(s, "feed").length, 1, "only the spawn task was recorded");
});

test("history pages chronologically with exclusive cursors and never changes inbox or unread state", async () => {
  const s = setup();
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w" });
  for (let i = 1; i <= 12; i++)
    s.crew.onMessage(peer(apiId(s)), incoming(`h${String(i).padStart(2, "0")}`, `message ${i}`));
  const workersBefore = readFileSync(join(s.dir, "workers.json"), "utf8");
  const inboxBefore = readFileSync(join(s.dir, "inbox.json"), "utf8");
  const feedBefore = readFileSync(join(s.dir, "feed.jsonl"), "utf8");
  const receiptsBefore = [...s.receipts];
  const eventsBefore = s.events.length;

  const first = (await s.crew.handle({ op: "history", name: "api" })) as {
    runId: string;
    messages: Array<{ id: string }>;
    hasOlder: boolean;
  };
  assert.equal(first.runId, lastWorkers(s)[0]!.runId);
  assert.deepEqual(
    first.messages.map((m) => m.id),
    Array.from({ length: 10 }, (_, i) => `h${String(i + 3).padStart(2, "0")}`),
  );
  assert.equal(first.hasOlder, true);
  const older = (await s.crew.handle({ op: "history", name: "api", before: "h08", limit: 3 })) as {
    messages: Array<{ id: string }>;
    hasOlder: boolean;
  };
  assert.deepEqual(
    older.messages.map((m) => m.id),
    ["h05", "h06", "h07"],
  );
  assert.equal(older.hasOlder, true);
  const oldest = (await s.crew.handle({ op: "history", name: "api", before: "h03", limit: 5 })) as {
    messages: Array<{ id: string }>;
    hasOlder: boolean;
  };
  assert.deepEqual(
    oldest.messages.map((m) => m.id),
    ["h01", "h02"],
  );
  assert.equal(oldest.hasOlder, false);

  assert.deepEqual(
    [
      readFileSync(join(s.dir, "workers.json"), "utf8"),
      readFileSync(join(s.dir, "inbox.json"), "utf8"),
      readFileSync(join(s.dir, "feed.jsonl"), "utf8"),
      s.receipts,
      s.events.length,
    ],
    [workersBefore, inboxBefore, feedBefore, receiptsBefore, eventsBefore],
    "history reads are side-effect free",
  );
});

test("history reads older data beyond the 200-message UI replay cap", async () => {
  const s = setup({ deps: { historyLimit: 500 } });
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w" });
  for (let i = 1; i <= 210; i++)
    s.crew.onMessage(peer(apiId(s)), incoming(`m${String(i).padStart(3, "0")}`, `message ${i}`));
  s.crew.ready();
  assert.equal(eventsOf(s, "ready")[0]!.feed.length, 200);
  const page = (await s.crew.handle({ op: "history", name: "api", before: "m210", limit: 50 })) as {
    messages: Array<{ id: string }>;
    hasOlder: boolean;
  };
  assert.equal(page.messages.length, 50);
  assert.deepEqual([page.messages[0]!.id, page.messages.at(-1)!.id], ["m160", "m209"]);
  assert.equal(page.hasOlder, true);
});

test("history rejects expired or unknown cursors and a requested run that is not current", async () => {
  const s = setup();
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w" });
  const oldRunId = lastWorkers(s)[0]!.runId;
  s.crew.onMessage(peer(apiId(s)), incoming("old", "old message"));
  await s.crew.handle({ op: "stop", name: "api" });
  const spawned = (await s.crew.handle({ op: "spawn", name: "api", cwd: "/w" })) as {
    worker: { runId: string };
  };
  assert.notEqual(spawned.worker.runId, oldRunId, "respawn gets a fresh run identity");
  await assert.rejects(
    s.crew.handle({ op: "history", name: "api", runId: "not-current" }),
    /run.*mismatch|not current/i,
  );
  await assert.rejects(
    s.crew.handle({ op: "history", name: "api", before: "old" }),
    /cursor.*(retained|unknown|history)/i,
  );
  s.crew.onMessage(peer(apiId(s)), incoming("fresh", "fresh message"));
  s.clock.at += 25 * 60 * 60_000;
  s.crew.prune();
  await assert.rejects(
    s.crew.handle({ op: "history", name: "api", before: "fresh" }),
    /cursor.*(retained|unknown|history)/i,
  );
});

test("history keeps legacy messages and unknown legacy senders until the worker is respawned", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-crew-unit-"));
  const legacy = {
    name: "api",
    id: LEGACY_API_ID,
    cwd: "/w",
    model: "m",
    n: 1,
    state: "idle",
    unread: 0,
    startedAt: 1,
    lastAt: 1,
  };
  writeFileSync(join(dir, "workers.json"), JSON.stringify([legacy]));
  writeFileSync(
    join(dir, "feed.jsonl"),
    [
      { id: "legacy-out", at: 2, kind: "out", text: "old task", peer: "api", worker: "api" },
      { id: "legacy-in", at: 3, kind: "report", text: "old reply", peer: "api", worker: "api" },
    ]
      .map((x) => JSON.stringify(x))
      .join("\n") + "\n",
  );
  const s = setup({ dir });
  const old = (await s.crew.handle({ op: "history", name: "api" })) as {
    runId?: string;
    messages: Array<{ id: string; sender?: string }>;
  };
  assert.equal(old.runId, undefined);
  assert.deepEqual(
    old.messages.map((m) => m.id),
    ["legacy-out", "legacy-in"],
  );
  assert.equal(
    old.messages[0]!.sender,
    undefined,
    "do not manufacture lead identity for legacy outgoing messages",
  );
  await s.crew.handle({ op: "stop", name: "api" });
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w" });
  const current = (await s.crew.handle({ op: "history", name: "api" })) as {
    runId: string;
    messages: Array<{ id: string }>;
  };
  assert.equal(typeof current.runId, "string");
  assert.deepEqual(current.messages, []);
});

test("history retention honors a configured per-run cap and the 24-hour expiry", async () => {
  const s = setup({ deps: { historyLimit: 2 } });
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w" });
  for (let i = 1; i <= 3; i++) s.crew.onMessage(peer(apiId(s)), incoming(`r${i}`, `message ${i}`));
  s.crew.prune();
  const history = (await s.crew.handle({ op: "history", name: "api" })) as {
    messages: Array<{ id: string }>;
    hasOlder: boolean;
  };
  assert.deepEqual(
    history.messages.map((m) => m.id),
    ["r2", "r3"],
  );
  assert.equal(history.hasOlder, false, "pruned entries are not advertised as older pages");
  s.clock.at += 24 * 60 * 60_000;
  s.crew.prune();
  assert.deepEqual(
    ((await s.crew.handle({ op: "history", name: "api" })) as { messages: unknown[] }).messages,
    [],
  );
});

test("a Q: report opens a question; an ask reply is not retried when the broker rejects it", async () => {
  const s = setup();
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w" });
  s.crew.onMessage(peer(apiId(s)), incoming("q1", "Q: drop the table?"));
  s.crew.onMessage(peer(apiId(s)), incoming("a1", "which port?", { expectsReply: true }));
  assert.deepEqual(s.receipts, ["q1", "a1"]);
  const asked = lastWorkers(s)[0]!;
  assert.deepEqual([asked.state, asked.ask!.text, asked.unread], ["ask", "which port?", 2]);
  assert.deepEqual(json(s.dir, "inbox.json").map((m: any) => m.id), ["q1", "a1"]);

  await s.crew.handle({ op: "send", to: "api", text: "8080", replyTo: "a1" });
  assert.deepEqual(s.sent[0], { to: apiId(s), text: "8080", replyTo: "a1" });
  assert.deepEqual([lastWorkers(s)[0]!.state, lastWorkers(s)[0]!.ask], ["work", undefined]);

  s.crew.onMessage(peer(apiId(s)), incoming("a2", "which host?", { expectsReply: true }));
  s.sendResults.push({ delivered: false, code: "E_REPLY_TARGET" });
  await assert.rejects(s.crew.handle({ op: "send", to: "api", text: "localhost", replyTo: "a2" }), /E_REPLY_TARGET/);
  assert.deepEqual(s.sent.slice(1), [{ to: apiId(s), text: "localhost", replyTo: "a2" }]);
  assert.equal(lastWorkers(s)[0]!.ask?.text, "which host?");
});

test("an unmanaged message seen twice is inspected once and receipted both times, without entering the inbox", async () => {
  const s = setup();
  s.crew.onMessage(peer("stranger-id", "ci"), incoming("m1", "hello"));
  s.crew.onMessage(peer("stranger-id", "ci"), incoming("m1", "hello"));
  assert.deepEqual(s.receipts, ["m1", "m1"]);
  assert.equal(eventsOf(s, "feed").length, 1);
  assert.equal(eventsOf(s, "feed")[0]!.msg.peer, "ci");
  assert.equal(eventsOf(s, "feed")[0]!.msg.sender, undefined, "unmanaged sessions have no inferred sender role");
  assert.equal(eventsOf(s, "feed")[0]!.msg.inspection, true);
  assert.equal(existsSync(join(s.dir, "inbox.json")), false);
  assert.deepEqual(await s.crew.handle({ op: "ack", id: "m1" }), { acked: "m1" });
});

test("unread counts what the lead does not have yet: an ack lowers it, never below what still waits", async () => {
  const s = setup({ deps: { idleMs: 60_000 } });
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w", task: "t" });
  const unread = () => lastWorkers(s)[0]!.unread;
  s.crew.onMessage(peer(apiId(s)), incoming("p1", "step 1"));
  s.crew.onMessage(peer(apiId(s)), incoming("p2", "step 2"));
  assert.equal(unread(), 2);
  await s.crew.handle({ op: "ack", id: "p1" });
  assert.equal(unread(), 1, "the lead has p1");
  await s.crew.handle({ op: "ack", id: "p1" });
  assert.equal(unread(), 1, "an ack twice changes nothing");
  await s.crew.handle({ op: "read", name: "api" });
  s.crew.onMessage(peer(apiId(s)), incoming("p3", "step 3"));
  await s.crew.handle({ op: "ack", id: "p2" });
  assert.equal(unread(), 1, "p3 arrived after the user read the thread and still waits");
  s.clock.at += 5 * 60_000;
  await s.crew.checkIdle();
  assert.ok(eventsOf(s, "feed").some(e => e.msg.kind === "idle" && e.msg.inspection), "the quiet alert is inspection only");
  await s.crew.handle({ op: "ack", id: "p3" });
  assert.equal(unread(), 0, "the quiet alert was never counted");
  assert.equal(json(s.dir, "workers.json")[0].unread, 0);
});

test("a record written before 0.5 that counts messages the lead already has is corrected at load", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-crew-unit-"));
  const record = { name: "api", id: LEGACY_API_ID, cwd: "/w", model: "m", n: 1, state: "work", startedAt: 0, lastAt: 0 };
  writeFileSync(join(dir, "workers.json"), JSON.stringify([{ ...record, unread: 3 }, { ...record, name: "web", id: "web-id", n: 2, unread: 2 }]));
  const waits = (id: string) => ({ type: "message", from: { id: "web-id", cwd: "/w", worker: "web" }, id, expectsReply: false, kind: "report", text: "step" });
  writeFileSync(join(dir, "inbox.json"), JSON.stringify([waits("p1"), waits("p2")]));
  const s = setup({ dir });
  s.crew.ready();
  assert.deepEqual(eventsOf(s, "ready")[0]!.workers.map(w => [w.name, w.unread]), [["api", 0], ["web", 2]]);
});

test("a worker spawned without a task stays idle after its ready and raises no quiet alert", async () => {
  const s = setup({ deps: { idleMs: 60_000 } });
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w" });
  s.crew.onMessage(peer(apiId(s)), incoming("r1", "ready"));
  assert.equal(lastWorkers(s)[0]!.state, "idle");
  s.clock.at += 60 * 60_000;
  await s.crew.checkIdle();
  assert.equal(json(s.dir, "inbox.json").some((m: any) => m.kind === "idle"), false);
});

test("reports are held until ready, then arrive in order; a DONE carries the git checks and is stored with them", async () => {
  const s = setup();
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w" });
  const head = "a".repeat(40);
  for (const [args, out] of [["rev-parse HEAD", head], ["branch --show-current", "feat/x"], ["status --porcelain", ""], ["worktree list --porcelain", "worktree /w"], ["rev-parse --show-toplevel", "/w"]]) s.gitOut.set(args!, out!);
  s.crew.onMessage(peer(apiId(s)), incoming("p1", "progress"));
  s.crew.onMessage(peer(apiId(s)), incoming("d1", `DONE: shipped\nhead: ${head}\nbranch: feat/x\ntests: bin/test\nrc: 0\nlogs: none`));
  s.crew.onMessage(peer(apiId(s)), incoming("d2", "DONE: trust me"));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(eventsOf(s, "message").length, 0, "nothing before ready");
  s.crew.ready();
  await until(() => eventsOf(s, "message").length === 3, "three messages");
  const types = s.events.map(e => e.type);
  assert.ok(types.indexOf("ready") < types.indexOf("message"));
  const [p1, d1, d2] = eventsOf(s, "message") as any[];
  assert.deepEqual([p1.id, d1.id, d2.id], ["p1", "d1", "d2"]);
  assert.equal(p1.checks, undefined);
  assert.deepEqual(d1.checks, { ok: true, notes: [] });
  assert.equal(d2.checks.ok, false);
  assert.match(d2.checks.notes[0], /^missing head, branch, tests, rc, logs$/);
  assert.deepEqual(json(s.dir, "inbox.json").find((m: any) => m.id === "d1").checks, d1.checks);
  const checkedFeed = readLines<any>(join(s.dir, "feed.jsonl")).find(m => m.id === "d1");
  assert.deepEqual(checkedFeed.checks, { ...d1.checks, at: s.clock.at });
  assert.deepEqual([checkedFeed.runId, checkedFeed.sender], [lastWorkers(s)[0]!.runId, "worker"]);
  assert.ok(eventsOf(s, "feedset").some(e => e.feed.some(m => m.id === "d1" && m.checks?.at === s.clock.at)), "feed update carries checks and identity");
  assert.equal(lastWorkers(s)[0]!.state, "idle");
});

test("slow DONE checks preserve run order without delaying another sender", async () => {
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const s = setup({ deps: { git: async (_cwd, args) => {
    if (args.join(" ") === "rev-parse HEAD") await gate;
    return undefined;
  } } });
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w" });
  const other = (await s.crew.handle({ op: "spawn", name: "other", cwd: "/w" })) as { worker: { id: string } };
  s.crew.ready();
  const head = "a".repeat(40);
  s.crew.onMessage(peer(apiId(s)), incoming("done", `DONE: shipped\nhead: ${head}\nbranch: feat/x\ntests: bin/test\nrc: 0\nlogs: none`));
  s.crew.onMessage(peer(apiId(s)), incoming("same", "Q: same worker?"));
  s.clock.at += 5_000;
  s.crew.onMessage(peer(other.worker.id, "other"), incoming("other", "Q: another sender?"));
  try {
    await until(() => eventsOf(s, "message").some(e => e.id === "other"), "other sender question");
    assert.deepEqual(eventsOf(s, "message").map(e => e.id), ["other"]);
    assert.deepEqual(await s.crew.handle({ op: "list" }).then(result => "delivery" in result && result.delivery),
      { awaitingAck: 3, oldestAt: 1_000_000 });
  } finally {
    finish();
  }
  await until(() => eventsOf(s, "message").length === 3, "remaining reports");
  assert.deepEqual(eventsOf(s, "message").map(e => e.id), ["other", "done", "same"]);
  await s.crew.handle({ op: "ack", id: "done" });
  await s.crew.handle({ op: "ack", id: "same" });
  assert.deepEqual(eventsOf(s, "inbox").at(-1)?.inbox, { awaitingAck: 1, oldestAt: 1_005_000 });
});

test("a DONE left in the inbox is checked again even when it already has a result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-crew-unit-"));
  const first = setup({ dir });
  await first.crew.handle({ op: "spawn", name: "api", cwd: "/w" });
  const head = "a".repeat(40);
  const outputs = [["rev-parse HEAD", head], ["branch --show-current", "feat/x"], ["status --porcelain", ""], ["worktree list --porcelain", "worktree /w"], ["rev-parse --show-toplevel", "/w"]];
  for (const [args, out] of outputs) first.gitOut.set(args!, out!);
  first.crew.ready();
  first.crew.onMessage(peer(apiId(first)), incoming("d1", `DONE: shipped\nhead: ${head}\nbranch: feat/x\ntests: none\nrc: 0\nlogs: none`));
  await until(() => eventsOf(first, "message").length === 1, "the first DONE");
  assert.deepEqual(json(dir, "inbox.json")[0].checks, { ok: true, notes: [] });
  assert.deepEqual(readLines<any>(join(dir, "feed.jsonl")).find(m => m.id === "d1").checks, { ok: true, notes: [], at: first.clock.at });

  const second = setup({ dir });
  for (const [args, out] of outputs) second.gitOut.set(args!, out!);
  second.gitOut.set("status --porcelain", " M changed.txt");
  second.crew.ready();
  await until(() => eventsOf(second, "message").length === 1, "the replayed DONE");
  const done = eventsOf(second, "message")[0]!;
  assert.equal(done.id, "d1");
  assert.equal(done.kind, "done");
  if (done.kind !== "done") throw new Error("expected DONE");
  assert.deepEqual(done.checks, { ok: false, notes: ["uncommitted changes in /w: 1 path(s)"] });
  assert.deepEqual(json(dir, "inbox.json")[0].checks, done.checks);
  assert.deepEqual(readLines<any>(join(dir, "feed.jsonl")).find(m => m.id === "d1").checks, { ...done.checks, at: second.clock.at });
});

test("stop closes the session and marks the worker gone; a second stop forgets it", async () => {
  const s = setup();
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w", task: "t" });
  assert.deepEqual(await s.crew.handle({ op: "stop", name: "api" }), { stopped: "api" });
  assert.deepEqual(s.agtermCalls.at(-1), ["session", "close", "--target", "s1"]);
  const w = lastWorkers(s)[0]!;
  assert.deepEqual([w.state, w.agtermSession, w.ask], ["gone", undefined, undefined]);
  assert.deepEqual(await s.crew.handle({ op: "stop", name: "api" }), { forgot: "api" });
  assert.deepEqual(json(s.dir, "workers.json"), []);
  assert.doesNotMatch(readFileSync(join(s.dir, "feed.jsonl"), "utf8"), /"worker":"api"/, "its messages go with it");
  await assert.rejects(s.crew.handle({ op: "stop", name: "api" }), /no worker named api/);
});

test("stop keeps the record when the close fails, and treats an already closed session as stopped", async () => {
  const s = setup();
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w", task: "t" });
  s.agtermFails.set("session close", Object.assign(new Error("exit 1"), { stdout: '{"error":"busy"}' }));
  await assert.rejects(s.crew.handle({ op: "stop", name: "api" }), /close failed: .*busy/);
  assert.equal(json(s.dir, "workers.json")[0].state, "work");
  s.agtermFails.set("session close", NO_SESSION);
  assert.deepEqual(await s.crew.handle({ op: "stop", name: "api" }), { stopped: "api" });
});

test("checkExited marks a worker gone once it left the broker and its session is closed", async () => {
  const s = setup();
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w", task: "t" });
  s.sessions.push({ id: apiId(s) });
  await s.crew.checkExited("api");
  assert.equal(lastWorkers(s)[0]!.state, "work", "still on the broker");
  s.sessions.length = 0;
  await s.crew.checkExited("api");
  assert.equal(lastWorkers(s)[0]!.state, "work", "off the broker but its session is open");
  s.agtermFails.set("session text", NO_SESSION);
  await s.crew.checkExited("api");
  assert.deepEqual([lastWorkers(s)[0]!.state, lastWorkers(s)[0]!.agtermSession], ["gone", undefined]);
});

test("checkIdle records one inspection per idle stretch without reading the worker's screen", async () => {
  const s = setup({ deps: { idleMs: 60_000 } });
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w", task: "t" });
  await s.crew.checkIdle();
  assert.equal(eventsOf(s, "message").length, 0, "not quiet long enough");
  s.clock.at += 5 * 60_000;
  await s.crew.checkIdle();
  await s.crew.checkIdle();
  const alerts = eventsOf(s, "feed").filter(e => e.msg.kind === "idle");
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]!.msg.inspection, true);
  assert.match(alerts[0]!.msg.text, /^not on intercom; no message for 5m, last message 5m ago, with no Q: or DONE:\.$/);
  assert.equal(eventsOf(s, "message").length, 0);
  assert.equal(s.agtermCalls.some(call => call[1] === "text"), false);
});

test("list gives one row per worker and the live sessions without the lead", async () => {
  const s = setup();
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w" });
  s.crew.onMessage(peer(apiId(s)), incoming("q1", "Q: merge?"));
  s.sessions.push({ id: apiId(s), name: "api", status: "idle" }, { id: s.crew.lead.id, name: "lead" });
  const result = (await s.crew.handle({ op: "list" })) as { crew: any[]; sessions?: any[] };
  assert.deepEqual([result.crew[0].name, result.crew[0].waitingOnLead, result.crew[0].question, result.crew[0].live], ["api", true, "merge?", "idle"]);
  assert.equal(result.sessions, undefined);
  const all = (await s.crew.handle({ op: "list", scope: "all" })) as { sessions: any[] };
  assert.deepEqual(all.sessions.map(x => x.id), [apiId(s)]);
});

test("a malformed request is a clear error, not a crash, and changes nothing", async () => {
  const s = setup();
  for (const [req, message] of [
    ["list", /must be a JSON object/],
    [null, /must be a JSON object/],
    [{ op: "nope" }, /unknown op "nope"/],
    [{ op: "spawn", name: "api" }, /spawn: "cwd" must be a string/],
    [{ op: "spawn", name: 5, cwd: "/w" }, /spawn: "name" must be a string/],
    [{ op: "send", to: "api", text: 7 }, /send: "text" must be a string/],
    [{ op: "spawn", name: "api", cwd: "/w", task: ["x"] }, /"task" must be a string/],
  ] as const) await assert.rejects(s.crew.handle(req), message);
  assert.deepEqual([s.events, s.agtermCalls], [[], []]);
});

test("a corrupt state file is set aside, reported, and not overwritten by the next save", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-crew-unit-"));
  writeFileSync(join(dir, "inbox.json"), '[{"id":"d1","kind":"done"');
  writeFileSync(join(dir, "workers.json"), '{"not":"a list"}');
  const s = setup({ dir });
  assert.equal(errors(s).length, 2);
  assert.match(errors(s).join("\n"), /inbox\.json: .*; kept as inbox\.json\.bad-1000000/);
  assert.match(errors(s).join("\n"), /workers\.json: unexpected content; kept as workers\.json\.bad-1000000/);
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/w" });
  s.crew.onMessage(peer(apiId(s)), incoming("m1", "hello"));
  assert.equal(readFileSync(join(dir, "inbox.json.bad-1000000"), "utf8"), '[{"id":"d1","kind":"done"');
  assert.equal(readFileSync(join(dir, "workers.json.bad-1000000"), "utf8"), '{"not":"a list"}');
  assert.deepEqual(json(dir, "inbox.json").map((m: any) => m.id), ["m1"]);
});

test("a state file that is missing is empty without a fuss; worker records without an identity are dropped with a note", async () => {
  const fresh = setup();
  assert.deepEqual(errors(fresh), []);
  assert.deepEqual(readdirSync(fresh.dir), []);
  const dir = mkdtempSync(join(tmpdir(), "pi-crew-unit-"));
  const ok = { name: "api", id: LEGACY_API_ID, cwd: "/w", model: "m", n: 1, state: "work", unread: 0, startedAt: 1, lastAt: 1 };
  writeFileSync(join(dir, "workers.json"), JSON.stringify([ok, { name: "ghost" }, null]));
  const s = setup({ dir });
  assert.match(errors(s)[0]!, /workers\.json: dropped 2 record\(s\) without name, id or cwd, or with an invalid model/);
  s.crew.ready();
  assert.deepEqual(eventsOf(s, "ready")[0]!.workers.map(w => w.name), ["api"]);
  assert.ok(!existsSync(join(dir, "workers.json.bad-1000000")), "a readable list is not set aside");
});

test("a queued DONE from a previous worker run is explicitly unverified", async () => {
  const s = setup();
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/old" });
  const oldRun = lastWorkers(s)[0]!.runId;
  s.crew.onMessage(peer(apiId(s)), incoming("old-done", "DONE: old result"));
  await s.crew.handle({ op: "stop", name: "api" });
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/new" });
  assert.notEqual(lastWorkers(s)[0]!.runId, oldRun);
  s.crew.ready();
  await until(() => eventsOf(s, "message").length === 1, "old DONE is announced");
  const done = eventsOf(s, "message")[0]!;
  assert.equal(done.kind, "done");
  if (done.kind !== "done") throw new Error("expected DONE");
  assert.equal(done.checks?.ok, false);
  assert.match(done.checks?.notes.join(" ") ?? "", /previous worker run/);
});

test("park restores a rotated replay and replies never target a replacement run", async () => {
  const s = setup({ deps: { historyLimit: 1 } });
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/old" });
  const old = lastWorkers(s)[0]!;
  s.crew.onMessage(peer(old.id), incoming("before-ready", "Q: choose", { expectsReply: true }));
  s.crew.ready();
  await until(() => eventsOf(s, "message").length === 1, "replay");
  assert.equal(eventsOf(s, "message")[0]!.replay, true);
  s.crew.onMessage(peer(old.id), incoming("routine", "still waiting"));
  s.crew.prune();
  assert.ok(!readLines<{ id: string }>(join(s.dir, "feed.jsonl")).some(m => m.id === "before-ready"));
  await s.crew.handle({ op: "park", id: "before-ready" });
  assert.equal(readLines<any>(join(s.dir, "feed.jsonl")).find(m => m.id === "before-ready").inspection, true);
  s.sendResults.push({ delivered: false, code: "E_REPLY_TARGET" });
  await assert.rejects(s.crew.handle({ op: "send", to: "api", text: "answer", replyTo: "before-ready" }), /E_REPLY_TARGET/);
  assert.deepEqual(s.sent, [{ to: old.id, text: "answer", replyTo: "before-ready" }]);
  s.crew.onMessage(peer(old.id), incoming("another-routine", "still working"));
  s.crew.prune();
  assert.ok(!readLines<{ id: string }>(join(s.dir, "feed.jsonl")).some(m => m.id === "before-ready"));
  await s.crew.handle({ op: "send", to: "api", text: "answer after rotation", replyTo: "before-ready" });
  assert.deepEqual(s.sent.at(-1), { to: old.id, text: "answer after rotation", replyTo: "before-ready" });
  await s.crew.handle({ op: "stop", name: "api" });
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/new" });
  const current = lastWorkers(s)[0]!;
  assert.notEqual(current.id, old.id);
  s.crew.onMessage(peer(old.id), incoming("late", "Q: stale"));
  assert.equal(lastWorkers(s)[0]!.state, "idle");
  assert.equal(readLines<any>(join(s.dir, "feed.jsonl")).find(m => m.id === "late").inspection, true);
  await assert.rejects(s.crew.handle({ op: "send", to: "api", text: "wrong run", replyTo: "before-ready" }), /current-run owner/);
});

test("a send finishing after respawn cannot overwrite the new worker run", async () => {
  let delivered!: () => void;
  const wait = new Promise<{ delivered: boolean; id: string }>(resolve => { delivered = () => resolve({ delivered: true, id: "old-send" }); });
  const s = setup({ deps: { client: { listSessions: async () => [], send: async () => wait, sendMessageReceipt: () => {} } } });
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/old", task: "old task" });
  s.crew.ready();
  s.crew.onMessage(peer(apiId(s)), incoming("question", "Q: old question"));
  const request = { op: "send", to: "api", text: "old message", replyTo: "question", task: "old replacement" };
  const sending = s.crew.handle(request);
  await assert.rejects(s.crew.handle(request), /already in flight/);
  await s.crew.handle({ op: "stop", name: "api" });
  await s.crew.handle({ op: "spawn", name: "api", cwd: "/new", task: "new task" });
  const newRun = lastWorkers(s)[0]!.runId;
  delivered();
  await sending;
  assert.equal(json(s.dir, "workers.json")[0].runId, newRun);
  assert.equal(json(s.dir, "workers.json")[0].task.text, "new task");
});
