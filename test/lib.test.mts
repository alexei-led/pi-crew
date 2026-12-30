import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

import {
  ASK_LIMIT, PREVIEW_LIMIT, WORKER_NAME, appendLine, prune, applyIn, applyOut, classify, defaultBranch, idleDue, idleMs, launchScript, nextNumber, parseDone,
  parseRequest, parseSessionId, readJson, readLines, resolveTarget, setAside, stableId, trackLive, upgrade, verifyDone, workerBrief, writeJson,
  type Git, type Msg, type Worker,
} from "../bridge/lib.mts";

const base: Worker = { name: "api", id: "w", cwd: "/x", model: "m", n: 1, state: "work", unread: 0, startedAt: 0, lastAt: 0 };
const msg = (kind: Msg["kind"], text: string, id = text): Msg => ({ id, at: 5, kind, text, peer: "api", worker: "api" });

test("stableId is deterministic, UUID-shaped and part-sensitive", () => {
  const id = stableId("pi-crew-worker", "k", "api");
  assert.equal(id, stableId("pi-crew-worker", "k", "api"));
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(id, stableId("pi-crew-worker", "k", "api2"));
  assert.notEqual(stableId("a", "bc"), stableId("ab", "c"));
});

test("WORKER_NAME accepts short lowercase names only", () => {
  for (const ok of ["a", "api", "tests-1", "x".repeat(32)]) assert.ok(WORKER_NAME.test(ok), ok);
  for (const bad of ["", "1api", "Api", "a b", "a/b", "-a", "x".repeat(33), "a;rm"]) assert.ok(!WORKER_NAME.test(bad), bad);
});

test("workerBrief names the lead id and carries the task", () => {
  const worker = base;
  const brief = workerBrief({ name: "lead", id: "LEAD-ID" }, worker, "do the thing");
  assert.match(brief, /to: "LEAD-ID"/);
  assert.match(brief, /if you changed files, commit first/);
  assert.match(brief, /changes nothing reports the current HEAD/);
  assert.match(brief, /Report the checks you actually ran and their rc; use `tests: none` only if you ran none/);
  assert.match(brief, /After a Q: or DONE: send, stop and wait/);
  assert.match(brief, /"Q: " when the lead must decide something or you are blocked/);
  assert.match(brief, /After a progress report, keep working/);
  assert.match(brief, /Progress reports are allowed/);
  assert.match(brief, /a progress report: it does not wake the lead, who reads it later\. Never put a question or a blocker in one\./);
  assert.match(brief, /First task:\ndo the thing$/);
  assert.match(brief, /working directory is \/x\. Run every command there/);
  for (const field of ["head", "branch", "tests", "rc", "logs"]) assert.match(brief, new RegExp(`^ +${field}: <`, "m"), field);
  assert.match(workerBrief({ name: "lead", id: "L" }, worker), /send the lead one line "ready"/);
});

test("parseSessionId reads both agtermctl shapes and rejects junk", () => {
  assert.equal(parseSessionId('{"ok":true,"result":{"id":"s1"}}'), "s1");
  assert.equal(parseSessionId('{"ok":true,"result":{"session":{"id":"s2"}}}'), "s2");
  for (const bad of ["", "not json", '{"ok":false}', '{"result":{"id":5}}']) assert.equal(parseSessionId(bad), undefined);
});

test("launchScript passes hostile values through the shell unchanged", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-crew-launch-"));
  const cwd = join(dir, `it's $(touch pwned) "q" \`x\``);
  execFileSync("mkdir", ["-p", cwd]);
  const fake = join(dir, "fake-pi");
  writeFileSync(fake, '#!/bin/sh\nprintf "%s\\n" "$PWD" "$PI_INTERCOM_STABLE_ID" "$PI_INTERCOM_SCOPE_ID" "$CREW_NET_ROLE" "$@"\n');
  chmodSync(fake, 0o755);
  const worker = { name: "api", id: "id-1", cwd, model: "router/x; echo boom" };
  const brief = join(dir, "brief $x.md");
  const script = join(dir, "launch.sh");
  const scope = `scope'$(touch pwned)`;
  for (const expected of [scope, undefined]) {
    writeFileSync(script, launchScript(worker, brief, { PATH: process.env.PATH, PI_CREW_PI_COMMAND: fake, PI_INTERCOM_SCOPE_ID: expected }));
    const out = execFileSync("sh", [script], { encoding: "utf8", cwd: dir, env: { ...process.env, PI_INTERCOM_SCOPE_ID: "unrelated-scope" } }).trim().split("\n");
    assert.deepEqual(out.slice(1), ["id-1", expected ?? "", "worker", "--model", "router/x; echo boom", "--name", "api", `@${brief}`]);
    assert.equal(realpathSync(out[0]!), realpathSync(cwd));
  }
  assert.throws(() => execFileSync("test", ["-e", join(dir, "pwned")]));
});

test("launcher carries the lead broker directory and omits an unspecified model", () => {
  const script = launchScript({ name: "api", id: "id", cwd: "/tmp" }, "/tmp/brief", { PI_CODING_AGENT_DIR: "/tmp/agent space" });
  assert.match(script, /export PI_CODING_AGENT_DIR='\/tmp\/agent space'/);
  assert.match(script, /exec 'pi' --name 'api'/);
  const custom = launchScript({ name: "api", id: "id", cwd: "/tmp", command: "other" }, "/brief",
    { PI_CREW_PI_COMMAND: "lead", PI_CODING_AGENT_DIR: "rel/agent" });
  assert.ok(custom.includes("export PI_CODING_AGENT_DIR='" + resolve("rel/agent") + "'"));
  assert.match(custom, /exec 'other' --name/);
  assert.doesNotMatch(script, /--model/);
  assert.match(launchScript({ name: "api", id: "id", cwd: "/tmp" }, "/tmp/brief", {}), /unset PI_CODING_AGENT_DIR/);
});

test("classify reads the Q:/DONE: markers, an intercom ask and a trailing question", () => {
  const cases: Array<[string, boolean, string, string]> = [
    ["Q: drop it?", false, "ask", "drop it?"],
    ["question:  which db", false, "ask", "which db"],
    ["DONE: shipped", false, "done", "shipped"],
    ["done:shipped", false, "done", "shipped"],
    ["tests pass", false, "report", "tests pass"],
    ["found 3 bugs.\nfix them all?", false, "report", "found 3 bugs.\nfix them all?"],
    ["is it? no, it is fine", false, "report", "is it? no, it is fine"],
    ["plain", true, "ask", "plain"],
    ["  Q:   spaced  ", false, "ask", "spaced"],
  ];
  for (const [text, expects, kind, out] of cases) assert.deepEqual(classify(text, expects), { kind, text: out }, text);
});

test("an open question keeps far more than the preview, up to its own limit", () => {
  const long = "q".repeat(PREVIEW_LIMIT * 3);
  const w = applyIn(base, msg("ask", long));
  assert.equal(w.ask?.text, long);
  assert.equal(w.last?.text.length, PREVIEW_LIMIT);
  assert.equal(applyIn(base, msg("ask", "q".repeat(ASK_LIMIT + 50))).ask?.text.length, ASK_LIMIT);
});

test("worker state: ask opens and stays open until the lead answers; done goes idle; gone stays gone", () => {
  let w = applyIn(base, msg("report", "r1"));
  assert.deepEqual([w.state, w.unread, w.last?.text], ["work", 1, "r1"]);
  w = applyIn(w, msg("ask", "which db?"));
  assert.deepEqual([w.state, w.ask?.text, w.unread], ["ask", "which db?", 2]);
  w = applyIn(w, msg("done", "finished"));
  assert.deepEqual([w.state, w.ask?.text], ["ask", "which db?"]);
  w = applyOut(w, msg("out", "unrelated"));
  assert.equal(w.state, "ask");
  w = applyOut(w, { ...msg("out", "postgres"), replyTo: "which db?" });
  assert.deepEqual([w.state, w.ask, w.unread, w.last?.text], ["work", undefined, 3, "you: postgres"]);
  w = applyIn(w, msg("done", "all good"));
  assert.equal(w.state, "idle");
  const gone = { ...base, state: "gone" as const };
  assert.equal(applyIn(gone, msg("ask", "late?")).state, "gone");
  assert.equal(applyOut(gone, msg("out", "x")).state, "gone");
  assert.equal(applyIn(base, msg("report", "x".repeat(1000))).last!.text.length, 300);
});

test("progress never puts a worker to work: a worker without a task, or one that reported DONE, stays idle", () => {
  const noTask: Worker = { ...base, state: "idle" };
  const ready = applyIn(noTask, msg("report", "ready"));
  assert.deepEqual([ready.state, ready.unread], ["idle", 1]);
  assert.equal(idleDue({ ...ready, agtermSession: "s1" }, { status: "idle", since: 0 }, 3_600_000, 60_000), false, "no quiet alert for it");
  assert.equal(applyIn(applyIn(base, msg("done", "finished")), msg("report", "pushed too")).state, "idle");
  assert.equal(applyOut(ready, msg("out", "hello")).state, "idle");
  assert.equal(applyOut(ready, msg("out", "first task"), true).state, "work");
});

test("upgrade numbers 0.1 records in file order and keeps numbers already set", () => {
  const ws = upgrade([{ name: "a", id: "1", cwd: "/", model: "m" }, { name: "b", id: "2", cwd: "/", model: "m", n: 7 }, { name: "c", id: "3", cwd: "/", model: "m" }], 9);
  assert.deepEqual(ws.map(w => [w.name, w.n, w.state, w.unread, w.startedAt]), [["a", 8, "work", 0, 9], ["b", 7, "work", 0, 9], ["c", 9, "work", 0, 9]]);
  assert.equal(nextNumber(ws), 10);
  assert.equal(nextNumber([]), 1);
});

test("appendLine trims to the newest three quarters; readLines skips torn lines", () => {
  const file = join(mkdtempSync(join(tmpdir(), "pi-crew-feed-")), "feed.jsonl");
  for (let i = 0; i < 9; i++) appendLine(file, { i }, 8);
  assert.deepEqual(readLines<{ i: number }>(file).map(x => x.i), [3, 4, 5, 6, 7, 8]);
  writeFileSync(file, `${readFileSync(file, "utf8")}{"i":`);
  assert.deepEqual(readLines<{ i: number }>(file, 2).map(x => x.i), [7, 8]);
  assert.deepEqual(readLines(join(dirname(file), "missing.jsonl")), []);
});

test("readJson is undefined for a missing file and throws for anything unreadable; setAside keeps the file", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-crew-json-"));
  const file = join(dir, "state.json");
  assert.equal(readJson(file), undefined);
  writeJson(file, { a: 1 });
  assert.deepEqual(readJson(file), { a: 1 });
  writeFileSync(file, "{not json");
  assert.throws(() => readJson(file), SyntaxError);
  const aside = setAside(file, 42);
  assert.equal(aside, `${file}.bad-42`);
  assert.equal(readFileSync(aside, "utf8"), "{not json");
  assert.equal(readJson(file), undefined);
});

test("upgrade retains records without a selected model and rejects invalid identity or model", () => {
  const ok = { name: "a", id: "1", cwd: "/", model: "m" };
  const bad = [null, 7, "x", [], {}, { ...ok, name: undefined }, { ...ok, id: 3 }, { ...ok, cwd: "" }, { ...ok, model: null }];
  assert.deepEqual(upgrade([...bad, ok, { name: "default", id: "2", cwd: "/" }], 9).map(w => w.name), ["a", "default"]);
});

test("parseRequest accepts each op and rejects wrong types with the field name", () => {
  const good: Array<[unknown, unknown]> = [
    [{ op: "list" }, { op: "list" }],
    [{ op: "spawn", name: "a", cwd: "/", command: "/opt/pi work" }, { op: "spawn", name: "a", cwd: "/", command: "/opt/pi work" }],
    [
      { op: "send", to: "a", text: "t", extra: 1 },
      { op: "send", to: "a", text: "t" },
    ],
    [
      { op: "send", to: "a", text: "", replyTo: "r", task: "new task" },
      { op: "send", to: "a", text: "", replyTo: "r", task: "new task" },
    ],
    [
      { op: "history", name: "api" },
      { op: "history", name: "api" },
    ],
    [
      { op: "history", name: "api", runId: "run-1", before: "m2", limit: 5 },
      { op: "history", name: "api", runId: "run-1", before: "m2", limit: 5 },
    ],
    [
      { op: "spawn", name: "n", cwd: "/", task: "t", allowDefaultBranch: true },
      { op: "spawn", name: "n", cwd: "/", task: "t", allowDefaultBranch: true },
    ],
    [
      { op: "spawn", name: "n", cwd: "/", model: "router/x", group: "g" },
      { op: "spawn", name: "n", cwd: "/", model: "router/x", group: "g" },
    ],
    [
      { op: "stop", name: "n" },
      { op: "stop", name: "n" },
    ],
    [
      { op: "read", name: "n" },
      { op: "read", name: "n" },
    ],
    [
      { op: "focus", name: "n" },
      { op: "focus", name: "n" },
    ],
    [
      { op: "ack", id: "i" },
      { op: "ack", id: "i" },
    ],
  ];
  for (const [input, parsed] of good) assert.deepEqual(parseRequest(input), parsed);
  const bad: Array<[unknown, RegExp]> = [
    [{ op: "spawn", command: "./wrapper" }, /command/],
    [{ op: "spawn", command: "~/bin/pi" }, /command/],
    [null, /must be a JSON object/],
    [[], /must be a JSON object/],
    [{}, /unknown op undefined/],
    [{ op: "rm" }, /unknown op "rm"/],
    [{ op: "send", to: "a" }, /send: "text" must be a string/],
    [{ op: "send", to: 1, text: "t" }, /send: "to" must be a string/],
    [{ op: "send", to: "a", text: "t", replyTo: 5 }, /"replyTo" must be a string/],
    [{ op: "send", to: "a", text: "t", task: 5 }, /"task" must be a string/],
    [{ op: "history", name: "api", runId: 5 }, /"runId" must be a string/],
    [{ op: "history", name: "api", before: false }, /"before" must be a string/],
    [{ op: "history", name: "api", limit: "10" }, /"limit" must be an integer from 1 to 50/],
    [{ op: "history", name: "api", limit: 0 }, /"limit" must be an integer from 1 to 50/],
    [{ op: "history", name: "api", limit: 1.5 }, /"limit" must be an integer from 1 to 50/],
    [{ op: "history", name: "api", limit: 51 }, /"limit" must be an integer from 1 to 50/],
    [{ op: "history" }, /history: "name" must be a string/],
    [{ op: "spawn", name: "n" }, /spawn: "cwd" must be a string/],
    [{ op: "spawn", name: "n", cwd: "/", task: {} }, /"task" must be a string/],
    [
      { op: "spawn", name: "n", cwd: "/", allowDefaultBranch: "yes" },
      /"allowDefaultBranch" must be a boolean/,
    ],
    [{ op: "stop" }, /stop: "name" must be a string/],
    [{ op: "ack", id: null }, /ack: "id" must be a string/],
  ];
  for (const [input, message] of bad) assert.throws(() => parseRequest(input), message);
});

test("prune forgets stopped workers after their grace time, with their messages, and drops old messages", () => {
  const hour = 3_600_000;
  const now = 100 * hour;
  const ws: Worker[] = [
    { ...base, name: "live", lastAt: 0 },
    { ...base, name: "fresh-gone", state: "gone", lastAt: now - 10 * 60_000 },
    { ...base, name: "old-gone", state: "gone", lastAt: now - hour },
  ];
  const m = (id: string, worker: string | undefined, at: number): Msg => ({ id, at, kind: "report", text: id, peer: worker ?? "x", ...(worker ? { worker } : {}) });
  const feed = [m("old", "live", now - 25 * hour), m("live", "live", now - hour), m("fg", "fresh-gone", now), m("og", "old-gone", now), m("stranger", undefined, now)];
  const kept = prune(ws, feed, now);
  assert.deepEqual(kept.workers.map(w => w.name), ["live", "fresh-gone"]);
  assert.deepEqual(kept.forgotten, ["old-gone"]);
  assert.deepEqual(kept.feed.map(x => x.id), ["live", "fg", "stranger"]);
});

test("prune keeps each worker's newest messages and gives strangers one shared budget", () => {
  const ws: Worker[] = [{ ...base, name: "a" }, { ...base, name: "b" }];
  const m = (id: string, worker?: string): Msg => ({ id, at: 0, kind: "report", text: id, peer: worker ?? id, ...(worker ? { worker } : {}) });
  const feed = [m("a1", "a"), m("b1", "b"), m("a2", "a"), m("x1"), m("a3", "a"), m("x2"), m("x3")];
  assert.deepEqual(prune(ws, feed, 0, { goneMs: 1, feedMs: 1, perWorker: 2 }).feed.map(x => x.id), ["b1", "a2", "a3", "x2", "x3"]);
});

test("prune retains separate budgets per worker run, including legacy messages", () => {
  const worker: Worker = { ...base, runId: "new" };
  const make = (id: string, runId?: string): Msg => ({
    id,
    at: 0,
    kind: "report",
    text: id,
    peer: "api",
    worker: "api",
    ...(runId ? { runId } : {}),
  });
  const feed = [
    make("legacy-1"),
    make("old-1", "old"),
    make("new-1", "new"),
    make("legacy-2"),
    make("old-2", "old"),
    make("new-2", "new"),
  ];
  assert.deepEqual(
    prune([worker], feed, 0, { goneMs: 1, feedMs: 1, perWorker: 1 }).feed.map((m) => m.id),
    ["legacy-2", "old-2", "new-2"],
  );
});

test("default prune retains 50 messages per worker run within the day window", () => {
  const worker: Worker = { ...base, runId: "run-1" };
  const feed = Array.from({ length: 55 }, (_, i): Msg => ({
    id: `m${i + 1}`,
    at: 0,
    kind: "report",
    text: "x",
    peer: "api",
    worker: "api",
    runId: "run-1",
  }));
  const kept = prune([worker], feed, 0);
  assert.equal(kept.feed.length, 50);
  assert.deepEqual([kept.feed[0]!.id, kept.feed.at(-1)!.id], ["m6", "m55"]);
});

test("historyLimit accepts only decimal integers from 1 through 500", async () => {
  const module: Record<string, unknown> = await import("../bridge/lib.mts");
  assert.equal(typeof module.historyLimit, "function");
  const getLimit = module.historyLimit as (env: Record<string, string | undefined>) => number;
  for (const [raw, expected] of [
    [undefined, 50],
    ["", 50],
    [" 25 ", 25],
    ["1", 1],
    ["500", 500],
    ["0", 50],
    ["501", 50],
    ["1.5", 50],
    ["-1", 50],
    ["no", 50],
    ["0x10", 50],
  ] as const)
    assert.equal(getLimit({ PI_CREW_HISTORY_LIMIT: raw }), expected, String(raw));
});

test("idleMs reads PI_CREW_IDLE_MIN; 0, junk and negatives turn the alert off", () => {
  const cases: Array<[string | undefined, number]> = [[undefined, 600_000], ["", 600_000], ["2", 120_000], ["0.5", 30_000], ["0", 0], ["-1", 0], ["soon", 0]];
  for (const [raw, ms] of cases) assert.equal(idleMs({ PI_CREW_IDLE_MIN: raw }), ms, String(raw));
});

test("trackLive moves `since` only when a session turns idle or busy; a first sighting is fresh until it does", () => {
  const a = trackLive(undefined, { status: "thinking" }, 1);
  const b = trackLive(a, { status: "tool:bash", contextPct: 40 }, 2);
  const c = trackLive(b, { status: "idle · waiting on CI" }, 3);
  const d = trackLive(c, { status: "idle" }, 4);
  assert.deepEqual([a.since, b.since, c.since, d.since], [1, 1, 3, 3]);
  assert.deepEqual([a.fresh, b.fresh, c.fresh, d.fresh], [true, true, undefined, undefined]);
  assert.equal(b.contextPct, 40);
});

test("idleDue: a working worker quiet past the threshold, once per idle stretch", () => {
  const ms = 1000;
  const w: Worker = { ...base, agtermSession: "s", lastAt: 0 };
  const idle = { status: "idle", since: 0 };
  const cases: Array<[string, Worker, Parameters<typeof idleDue>[1], number, boolean]> = [
    ["idle past threshold", w, idle, 1000, true],
    ["idle, not yet", w, idle, 999, false],
    ["busy", w, { status: "thinking", since: 0 }, 5000, false],
    ["off the broker", w, undefined, 1000, true],
    ["waiting on the lead", { ...w, state: "ask" }, idle, 5000, false],
    ["done", { ...w, state: "idle" }, idle, 5000, false],
    ["no agterm session", { ...w, agtermSession: undefined }, idle, 5000, false],
    ["already alerted this stretch", { ...w, alertedAt: 1000 }, idle, 5000, false],
    ["new message after the alert", { ...w, alertedAt: 1000, lastAt: 2000 }, idle, 3000, true],
    ["went idle again after the alert", { ...w, alertedAt: 1000 }, { status: "idle", since: 2000 }, 3000, true],
    ["bridge restarted mid-stretch: no repeat", { ...w, alertedAt: 1000 }, { status: "idle", since: 2000, fresh: true }, 9000, false],
    ["bridge restarted, never alerted", w, { status: "idle", since: 5000, fresh: true }, 1000, true],
    ["dropped off and back after the alert: no repeat", { ...w, alertedAt: 1000 }, undefined, 9000, false],
  ];
  for (const [what, worker, live, now, due] of cases) assert.equal(idleDue(worker, live, now, ms), due, what);
  assert.equal(idleDue(w, idle, 1e9, 0), false, "disabled");
});

test("resolveTarget: worker, exact id, session name in any case, unique id prefix; ambiguity and misses fail with candidates", () => {
  const api: Worker = { ...base, id: "11111111-aaaa-4aaa-8aaa-000000000001" };
  const sessions = [
    { id: "22222222-bbbb-4bbb-8bbb-000000000002", name: "CI-Agent" },
    { id: "33333333-cccc-4ccc-8ccc-000000000003", name: "twin" },
    { id: "33333333-dddd-4ddd-8ddd-000000000004", name: "twin" },
  ];
  assert.deepEqual(resolveTarget("api", [api], sessions), { id: api.id, worker: api });
  assert.deepEqual(resolveTarget(api.id, [api], sessions), { id: api.id, worker: api });
  assert.equal(resolveTarget(sessions[0]!.id, [api], sessions).id, sessions[0]!.id);
  for (const to of ["API", "111111", "ci-agent", "222222", "twin", "44444444-eeee-4eee-8eee-000000000005"]) {
    assert.throws(() => resolveTarget(to, [api], sessions), /no live worker or session/);
  }
  assert.throws(() => resolveTarget("api", [{ ...api, state: "gone" }], sessions), /no live worker or session/);
});

test("parseDone reads the report fields; the last of each wins over a body line that looks like one", () => {
  const text = [
    "fixed verify.sh", "rc: 1 on the first run, fixed the flake", "Branch: rebased onto main", "",
    "head: `abc1234def`", "- branch: feat/x,", "tests: bin/test --filter verify", "rc=0", "logs: /tmp/a.log /tmp/b.log",
  ].join("\n");
  assert.deepEqual(parseDone(text), { head: "abc1234def", branch: "feat/x", tests: "bin/test --filter verify", rc: "0", logs: "/tmp/a.log /tmp/b.log" });
  assert.deepEqual(parseDone("all good"), {});
});

const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
const realGit: Git = async (cwd, args) => {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
};
function repo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-crew-git-")));
  const main = join(dir, "main");
  execFileSync("git", ["init", "-q", "-b", "main", main]);
  for (const [k, v] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"]]) sh(main, "config", k!, v!);
  writeFileSync(join(main, "a.txt"), "a\n");
  sh(main, "add", ".");
  sh(main, "commit", "-qm", "init");
  const wt = join(dir, "wt");
  sh(main, "worktree", "add", "-q", "-b", "feat/x", wt);
  return { main, wt, head: sh(wt, "rev-parse", "HEAD") };
}

test("defaultBranch: origin HEAD, else main or master", async () => {
  const { main, wt } = repo();
  assert.equal(await defaultBranch(realGit, wt), "main");
  sh(main, "update-ref", "refs/remotes/origin/trunk", "HEAD");
  sh(main, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  assert.equal(await defaultBranch(realGit, wt), "trunk");
  assert.equal(await defaultBranch(realGit, mkdtempSync(join(tmpdir(), "pi-crew-nogit-"))), undefined);
});

test("verifyDone checks the claims against the checkout", async () => {
  const { main, wt, head } = repo();
  const good = { head, branch: "feat/x", tests: "bin/test", rc: "0", logs: "none" };
  assert.deepEqual(await verifyDone(good, wt, realGit), { ok: true, notes: [] });
  assert.deepEqual(await verifyDone({ ...good, head: head.slice(0, 7) }, wt, realGit), { ok: true, notes: [] }, "a short sha is enough");

  const bad = await verifyDone({ head: "abc", branch: "feat/y", rc: "1" }, wt, realGit);
  assert.deepEqual(bad.notes, [
    "missing tests, logs",
    "reported rc=1",
    `head abc is not HEAD ${head.slice(0, 12)}`,
    "branch feat/y is not the checked-out feat/x",
  ]);

  writeFileSync(join(wt, "b.txt"), "b\n");
  writeFileSync(join(main, "a.txt"), "escaped\n");
  assert.deepEqual((await verifyDone(good, wt, realGit)).notes, [
    `uncommitted changes in ${wt}: 1 path(s)`,
    `main checkout ${main} has uncommitted changes`,
  ]);
  assert.deepEqual((await verifyDone({ ...good, branch: "main" }, main, realGit)).notes, ["on the default branch main", `uncommitted changes in ${main}: 1 path(s)`]);

  assert.deepEqual((await verifyDone({ ...good, branch: "main" }, main, realGit, true)).notes, [`uncommitted changes in ${main}: 1 path(s)`]);
  assert.deepEqual((await verifyDone({ ...good, branch: "wrong", head: "bad", rc: "1" }, main, realGit, true)).notes, [
    "reported rc=1", `head bad is not HEAD ${head.slice(0, 12)}`, "branch wrong is not the checked-out main", `uncommitted changes in ${main}: 1 path(s)`,
  ]);

  const none = mkdtempSync(join(tmpdir(), "pi-crew-nogit-"));
  assert.deepEqual(await verifyDone(good, none, realGit), { ok: false, notes: [`${none} is not a git checkout; head and branch unchecked`] });
});

test("verifyDone does not claim a clean checkout when git inspection fails", async () => {
  const { main, wt, head } = repo();
  const fields = { head, branch: "feat/x", tests: "none", rc: "0", logs: "none" };
  for (const [cwd, command] of [
    [wt, "branch --show-current"],
    [wt, "status --porcelain"],
    [main, "status --porcelain"],
    [wt, "worktree list --porcelain"],
    [wt, "rev-parse --show-toplevel"],
  ]) {
    const failingGit: Git = async (dir, args) => dir === cwd && args.join(" ") === command ? undefined : realGit(dir, args);
    const result = await verifyDone(fields, wt, failingGit);
    assert.equal(result.ok, false, `${cwd}: ${command}`);
    assert.ok(result.notes.some(note => note.includes("unchecked")), JSON.stringify(result));
  }
});
