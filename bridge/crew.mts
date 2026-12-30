// The crew: workers, the lead's inbox, open asks and the feed, and the handlers that change them. The broker client,
// agtermctl, git, the clock and the event sink are injected (see CrewDeps), so a test drives it with fakes; state lives on
// disk under `dir`, and the exit-check delay uses a real timer. Importing this file has no side effects.
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import {
  FEED_LINES, FEED_PER_WORKER, FEED_REPLAY, FEED_TTL_MS, GROUP_NAME, PREVIEW_LIMIT, WORKER_NAME, appendLine, applyIn, applyOut, classify, defaultBranch, errorMessage, idleDue,
  isNoSuchSession, isRecord, launchScript, nextNumber, parseDone, parseRequest, parseSessionId, prune, quietSince, readJson, readLines, resolveTarget,
  setAside, stableId, trackLive, upgrade, verifyDone, workerBrief, writeJson, writeLines, type Git, type Live, type Msg, type SessionInfo, type Worker,
} from "./lib.mts";
import { discoverPeers } from "./discovery.mts";
import type { BridgeEvent, CrewHistory, CrewInbound as Inbound, CrewRequest as Request } from "../types/index.d.ts";

/**
 * The slice of pi-intercom's IntercomClient (broker/client.ts) the bridge uses. Mirrors pi-intercom 0.18.1, the version
 * installed under ~/.pi/agent/npm/node_modules when this was written; recheck it when Pi updates the package.
 */
export interface IntercomClient {
  connect(session: Record<string, unknown>, sessionId: string): Promise<void>;
  disconnect(): Promise<void>;
  listSessions(): Promise<SessionInfo[]>;
  send(to: string, options: { text: string; replyTo?: string }): Promise<{ delivered: boolean; id?: string; reason?: string; code?: string }>;
  sendMessageReceipt(receipt: { messageId: string; status: "receiver_received"; timestamp: number }): void;
  onBrokerMessage(handler: (message: BrokerMessage) => void): unknown;
  on(event: "message", listener: (from: Peer, message: Incoming) => void): unknown;
  on(event: "error", listener: (error: unknown) => void): unknown;
  on(event: "disconnected", listener: () => void): unknown;
}
export type Peer = { id: string; name?: string; cwd: string };
export type Incoming = { id: string; replyTo?: string; expectsReply?: boolean; content: { text: string } };
export type BrokerMessage = { type: string; sessionId?: string; session?: SessionInfo };

export type CrewDeps = {
  /** The id the crew's stable ids derive from: one per agterm pane. */
  key: string;
  leadName: string;
  emit: (event: BridgeEvent) => void;
  client: Pick<IntercomClient, "listSessions" | "send" | "sendMessageReceipt">;
  /** Runs agtermctl with these arguments; resolves to its stdout, rejects with its error. */
  agterm: (args: string[]) => Promise<string>;
  git: Git;
  now: () => number;
  /** The agterm session the lead runs in; new worker sessions open after it. */
  agtermSession?: string;
  leadCwd?: string;
  defaultModel?: string;
  /** How long a worker that left the broker has to come back before its agterm session is checked. */
  exitCheckMs?: number;
  /** A worker idle this long on a task gets an inspection notice; 0 turns it off. */
  idleMs?: number;
  /** Maximum retained feed messages per worker run; defaults to 50. */
  historyLimit?: number;
};

/** "12m", "3h": how long ago, for list rows the model reads. */
const ago = (at: number, now = Date.now()) => {
  const m = Math.floor(Math.max(0, now - at) / 60_000);
  return m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
};

/** agtermctl puts its reason on stdout and the exit failure in the message; look at both. */
const agtermDetail = (error: unknown) => `${isRecord(error) && typeof error.stdout === "string" ? error.stdout : ""} ${errorMessage(error)}`;

const isInbound = (m: unknown): m is Inbound =>
  isRecord(m) && typeof m.id === "string" && typeof m.kind === "string" && typeof m.text === "string" && isRecord(m.from) && typeof m.from.id === "string";

export function createCrew(dir: string, deps: CrewDeps) {
  const { emit, client, agterm, git, now } = deps;
  const lead = { name: deps.leadName, id: stableId("pi-crew-lead", deps.key) };
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  /**
   * A state file's content, or `empty` when it does not exist. One that cannot be read or does not parse to the
   * expected shape is set aside as `<name>.bad-<time>`: the next save must not overwrite it, it may hold unacked reports.
   */
  const load = <T,>(name: string, empty: T, parse: (raw: unknown) => T | undefined): T => {
    const file = join(dir, name);
    let problem: string;
    try {
      const raw = readJson(file);
      if (raw === undefined) return empty;
      const value = parse(raw);
      if (value !== undefined) return value;
      problem = "unexpected content";
    } catch (error) {
      problem = errorMessage(error);
    }
    let kept: string;
    try {
      kept = `kept as ${basename(setAside(file, now()))}`;
    } catch (error) {
      kept = `could not be set aside: ${errorMessage(error)}`;
    }
    emit({ type: "error", error: `${name}: ${problem}; ${kept}` });
    return empty;
  };

  const workersFile = join(dir, "workers.json");
  const feedFile = join(dir, "feed.jsonl");
  const records = load<unknown[]>("workers.json", [], raw => (Array.isArray(raw) ? raw : undefined));
  const workers = new Map<string, Worker>(upgrade(records, now()).map(w => [w.name, w]));
  if (workers.size < records.length) emit({ type: "error", error: `workers.json: dropped ${records.length - workers.size} record(s) without name, id or cwd, or with an invalid model` });
  // Reports the lead has not yet taken in. Kept on disk so a bridge restart or mod reload replays them.
  const inbox = new Map<string, Inbound>(
    load<Inbound[]>("inbox.json", [], raw => (Array.isArray(raw) && raw.every(isInbound) ? raw : undefined)).map(m => [m.id, m]),
  );
  const waitingFrom = (w: Worker) => [...inbox.values()].filter(m => m.from.id === w.id && m.runId === w.runId && m.kind !== "idle").length;
  // A retained report from an earlier run must not keep a replacement's unread count high.
  for (const w of workers.values()) {
    const waiting = waitingFrom(w);
    if (w.unread > waiting) workers.set(w.name, { ...w, unread: waiting });
  }
  const feedIds = new Set(readLines<Msg>(feedFile).map(m => m.id));
  /** Presence of every broker session by id: Pi's status, since when, context use. */
  const liveSessions = new Map<string, Live>();
  const spawning = new Set<string>();
  const replying = new Set<string>();

  const saveWorkers = () => {
    writeJson(workersFile, [...workers.values()]);
    emit({ type: "workers", workers: [...workers.values()] });
  };
  const inboxSummary = () => {
    let oldestAt: number | undefined;
    for (const { receivedAt } of inbox.values()) {
      if (receivedAt !== undefined && (oldestAt === undefined || receivedAt < oldestAt)) oldestAt = receivedAt;
    }
    return { awaitingAck: inbox.size, ...(oldestAt === undefined ? {} : { oldestAt }) };
  };
  const inboxFile = join(dir, "inbox.json");
  const saveInbox = () => writeJson(inboxFile, [...inbox.values()]);
  const publishInbox = () => emit({ type: "inbox", inbox: inboxSummary() });
  const storeIncoming = (event: Inbound) => {
    const stored = { ...event, receivedAt: now() };
    writeJson(inboxFile, [...inbox.values(), stored]);
    inbox.set(stored.id, stored);
    publishInbox();
    return stored;
  };
  const workerName = (id: string) => [...workers.values()].find(w => w.id === id)?.name;
  const noteLive = (s: SessionInfo) => liveSessions.set(s.id, trackLive(liveSessions.get(s.id), s, now()));
  const record = (msg: Msg) => {
    if (feedIds.has(msg.id)) return false;
    appendLine(feedFile, msg);
    feedIds.add(msg.id);
    if (feedIds.size > FEED_LINES * 2) {
      const oldest = feedIds.values().next().value;
      if (oldest !== undefined) feedIds.delete(oldest);
    }
    emit({ type: "feed", msg });
    return true;
  };
  const reportError = (what: string) => (error: unknown) => emit({ type: "error", error: `${what}: ${errorMessage(error)}` });

  // Drops stopped workers past their grace time with their messages, anything older than a day, and all but
  // each worker's latest few.
  const pruneNow = () => {
    const feed = readLines<Msg>(feedFile);
    const kept = prune([...workers.values()], feed, now(), { perWorker: deps.historyLimit ?? FEED_PER_WORKER });
    if (kept.forgotten.length === 0 && kept.feed.length === feed.length) return;
    for (const name of kept.forgotten) workers.delete(name);
    writeLines(feedFile, kept.feed);
    if (kept.forgotten.length) saveWorkers();
    emit({ type: "feedset", feed: kept.feed.slice(-FEED_REPLAY) });
  };

  // Preserve order within a run. A slow DONE check must not stall another worker's question.
  let isReady = false;
  let start!: () => void;
  const ready = new Promise<void>(resolve => (start = resolve));
  const announcing = new Map<string, Promise<unknown>>();
  const updateFeed = (id: string, change: (msg: Msg) => Msg) => {
    const feed = readLines<Msg>(feedFile);
    const index = feed.findIndex(msg => msg.id === id);
    if (index < 0) return false;
    feed[index] = change(feed[index]!);
    writeLines(feedFile, feed);
    emit({ type: "feedset", feed: feed.slice(-FEED_REPLAY) });
    return true;
  };
  const withChecks = async (event: Inbound): Promise<Inbound> => {
    const w = event.from.worker ? workers.get(event.from.worker) : undefined;
    if (!w || event.kind !== "done") return event;
    const matches = (worker: Worker | undefined) => worker?.runScoped === true && !!worker.runId && worker.state !== "gone" && worker.id === event.from.id && worker.runId === event.runId;
    // A delayed or replayed DONE must never be verified against a replacement checkout.
    const result = matches(w) ? await verifyDone(parseDone(classify(event.text).text), w.cwd, git, w.allowDefaultBranch) : undefined;
    const checks = (matches(workers.get(w.name)) && result) || { ok: false, notes: ["previous worker run or missing run identity; checkout unchecked"] };
    const checked: Inbound = { ...event, checks };
    if (inbox.has(event.id)) {
      inbox.set(event.id, checked);
      saveInbox();
    }
    updateFeed(event.id, msg => ({ ...msg, checks: { ...checks, at: now() } }));
    return checked;
  };
  const announce = (event: Inbound) => {
    const key = `${event.from.id}:${event.runId ?? ""}`;
    const next = (announcing.get(key) ?? ready).then(async () => {
      let checked = event;
      try {
        checked = await withChecks(event);
      } catch (error) {
        reportError("DONE checks")(error);
        if (event.kind === "done") checked = { ...event, checks: { ok: false, notes: ["git checks could not finish"] } };
      }
      emit(checked);
    }).catch(reportError("announce")).finally(() => {
      if (announcing.get(key) === next) announcing.delete(key);
    });
    announcing.set(key, next);
  };
  const feedRecord = (event: Inbound, inspection: boolean, text = classify(event.text, event.expectsReply).text): Msg => ({
    id: event.id, at: event.receivedAt ?? now(), kind: event.kind, text,
    peer: event.from.worker ?? event.from.name ?? event.from.id,
    senderId: event.kind === "idle" ? undefined : event.from.id,
    cwd: event.from.cwd, expectsReply: event.expectsReply,
    worker: event.from.worker, sender: event.from.worker && event.kind !== "idle" ? "worker" : undefined,
    runId: event.runId, replyTo: event.replyTo,
    ...(event.kind === "done" && event.checks ? { checks: { ...event.checks, at: now() } } : {}),
    ...(inspection ? { inspection: true } : {}),
  });

  /** Store the report before acknowledging its transport receipt; only owned runs enter the prompt inbox. */
  const ingest = (from: Peer, message: Incoming) => {
    const worker = workerName(from.id);
    const { kind, text } = classify(message.content.text, message.expectsReply === true);
    const w = worker ? workers.get(worker) : undefined;
    const event: Inbound = {
      type: "message",
      ...(w?.runId ? { runId: w.runId } : {}),
      from: { id: from.id, name: from.name, cwd: from.cwd, worker },
      id: message.id,
      ...(message.replyTo ? { replyTo: message.replyTo } : {}),
      expectsReply: message.expectsReply === true,
      kind,
      text: message.content.text,
    };
    const eligible = w?.runScoped === true && w.state !== "gone";
    const stored = eligible ? storeIncoming(isReady ? event : { ...event, replay: true }) : undefined;
    const msg = feedRecord(stored ?? event, !eligible, text);
    record(msg);
    if (eligible && w) {
      workers.set(w.name, applyIn(w, msg));
      saveWorkers();
    }
    if (stored) announce(stored);
  };

  const onMessage = (from: Peer, message: Incoming) => {
    if (!inbox.has(message.id) && !feedIds.has(message.id)) ingest(from, message);
    // Stored on disk: tell the sender it arrived. A crash before this makes the sender see a retryable failure.
    client.sendMessageReceipt({ messageId: message.id, status: "receiver_received", timestamp: now() });
  };

  const sessionClosed = async (id?: string) => {
    if (!id) return false;
    try {
      await agterm(["session", "text", "--target", id]);
      return false;
    } catch (error) {
      return isNoSuchSession(agtermDetail(error));
    }
  };
  // A worker left the broker: if it did not come back and its agterm session is closed, it finished and exited.
  const checkExited = async (name: string) => {
    const w = workers.get(name);
    if (!w || w.state === "gone") return;
    const sessions = await client.listSessions().catch(() => []);
    if (sessions.some(x => x.id === w.id) || !(await sessionClosed(w.agtermSession))) return;
    const cur = workers.get(name);
    // A stop and respawn under the same name during the awaits is a new worker: leave it alone.
    if (!cur || cur.state === "gone" || cur.id !== w.id || cur.agtermSession !== w.agtermSession) return;
    workers.set(name, { ...cur, state: "gone", agtermSession: undefined, ask: undefined, lastAt: now() });
    saveWorkers();
  };

  const onBrokerMessage = (m: BrokerMessage) => {
    if (m.session?.id && (m.type === "session_joined" || m.type === "presence_update")) noteLive(m.session);
    if (m.type === "session_left" && m.sessionId) liveSessions.delete(m.sessionId);
    const w = m.type === "session_left" ? [...workers.values()].find(x => x.id === m.sessionId) : undefined;
    if (w && w.state !== "gone") setTimeout(() => checkExited(w.name).catch(reportError("exit check")), deps.exitCheckMs ?? 3_000).unref();
  };

  // One inspection notice per quiet stretch, without a turn or terminal capture.
  const checkIdle = async () => {
    const at = now();
    for (const w of workers.values()) {
      if (!idleDue(w, liveSessions.get(w.id), at, deps.idleMs ?? 0)) continue;
      workers.set(w.name, { ...w, alertedAt: at });
      saveWorkers();
      const l = liveSessions.get(w.id);
      const quiet = ago(quietSince(w, l), at);
      const where = l ? `idle on intercom for ${quiet}` : `not on intercom; no message for ${quiet}`;
      record({
        at, peer: w.name, worker: w.name, inspection: true,
        ...(w.runId ? { runId: w.runId } : {}),
        id: `idle-${w.id}-${at}`,
        kind: "idle",
        text: [
          `${where}, last message ${ago(w.lastAt, at)} ago, with no Q: or DONE:.`,
          ...(l?.contextPct != null ? [`Context ${l.contextPct}%.`] : []),
        ].join("\n"),
      });
    }
  };

  const list = async (scope: "crew" | "related" | "all" = "crew") => {
    const sessions = await client.listSessions();
    for (const s of sessions) noteLive(s);
    const at = now();
    const row = (w: Worker) => {
      const l = liveSessions.get(w.id);
      return {
        command: w.command, model: w.model,
        n: w.n, name: w.name, state: w.state, waitingOnLead: w.state === "ask", unread: w.unread,
        lastMessage: `${ago(w.lastAt, at)} ago`,
        live: l ? `${l.status ?? "status unknown"}${l.fresh ? "" : ` ${ago(l.since, at)}`}` : w.state === "gone" ? "stopped" : "not on intercom",
        ...(l?.contextPct != null ? { contextPct: l.contextPct } : {}),
        ...(w.ask ? { question: w.ask.text, questionId: w.ask.id } : {}),
        ...(w.group ? { group: w.group } : {}),
        cwd: w.cwd, id: w.id, ...(w.agtermSession ? { agtermSession: w.agtermSession } : {}),
      };
    };
    const peers = sessions.filter(s => s.id !== lead.id && !workerName(s.id));
    const discovered = scope === "related" ? await discoverPeers(git, deps.leadCwd, [...workers.values()].filter(w => w.state !== "gone" && w.task).map(w => w.cwd), peers) : [];
    const sessionRow = (s: SessionInfo) => ({ id: s.id, name: s.name, status: s.status, cwd: s.cwd, ...(s.contextPct != null ? { contextPct: s.contextPct } : {}), ...(s.lastActivity ? { lastActivity: `${ago(s.lastActivity, at)} ago` } : {}) });
    return {
      delivery: inboxSummary(),
      crew: [...workers.values()].sort((a, b) => a.n - b.n).map(row),
      ...(scope === "related" ? { sessions: discovered.map(({ session, ...relation }) => ({ ...sessionRow(session), ...relation })) } : scope === "all" ? { sessions: sessions.filter(s => s.id !== lead.id).map(sessionRow) } : {}),
    };
  };

  const replyBinding = (id: string, worker: Worker | undefined) => {
    const ask = worker?.ask;
    if (worker?.runScoped && ask?.id === id && typeof ask.expectsReply === "boolean") {
      return { senderId: worker.id, runId: worker.runId, at: ask.at, expectsReply: ask.expectsReply };
    }
    const pending = inbox.get(id);
    if (pending && pending.kind !== "idle" && pending.receivedAt !== undefined) {
      return { senderId: pending.from.id, runId: pending.runId, at: pending.receivedAt, expectsReply: pending.expectsReply };
    }
    return readLines<Msg>(feedFile).find(m => m.id === id && m.kind !== "idle" && m.kind !== "out");
  };

  const send = async (req: Extract<Request, { op: "send" }>) => {
    const sessions = workers.has(req.to) ? [] : await client.listSessions();
    const { id: target, worker: w } = resolveTarget(req.to, workers.values(), sessions);
    if (target === lead.id) throw new Error("cannot send to the lead itself");
    if (req.task !== undefined && !w?.runScoped) throw new Error("tasks require a current run-scoped worker");
    const { replyTo } = req;
    const original = replyTo ? replyBinding(replyTo, w) : undefined;
    if (replyTo && (!original || original.senderId !== target || !original.runId || !w?.runScoped || w.runId !== original.runId || now() - original.at >= FEED_TTL_MS)) {
      throw new Error(`reply target ${replyTo} has no retained current-run owner`);
    }
    if (replyTo && replying.has(replyTo)) throw new Error(`a reply to ${replyTo} is already in flight`);
    if (replyTo) replying.add(replyTo);
    const result = await client.send(target, { text: req.text, ...(original?.expectsReply ? { replyTo } : {}) })
      .finally(() => { if (replyTo) replying.delete(replyTo); });
    if (!result.delivered) throw new Error(`not delivered to ${req.to}: ${result.reason ?? "unknown"}${result.code ? ` (${result.code})` : ""}`);
    const at = now();
    const msg: Msg = {
      id: result.id ?? `out-${at}-${Math.random().toString(36).slice(2, 8)}`, at, kind: "out",
      text: req.text, peer: w?.name ?? req.to, sender: "lead",
      ...(w ? { worker: w.name } : {}), ...(w?.runId ? { runId: w.runId } : {}),
      ...(req.replyTo ? { replyTo: req.replyTo } : {}),
    };
    record(msg);
    const current = w ? workers.get(w.name) : undefined;
    if (current && current.id === w?.id && current.state !== "gone") {
      const updated = applyOut(current, msg, req.task !== undefined);
      workers.set(current.name, req.task !== undefined ? { ...updated, task: { text: req.task, at } } : updated);
      saveWorkers();
    }
    return { ...result, to: target };
  };

  const history = (req: Extract<Request, { op: "history" }>): CrewHistory => {
    const w = workers.get(req.name);
    if (!w) throw new Error(`no worker named ${req.name}`);
    if (req.runId !== undefined && req.runId !== w.runId) {
      throw new Error(`worker ${req.name} run mismatch: requested ${req.runId}, current ${w.runId ?? "legacy"}`);
    }
    const at = now();
    const messages = readLines<Msg>(feedFile)
      .filter(msg => msg.worker === w.name && msg.runId === w.runId && at - msg.at < FEED_TTL_MS)
      .sort((a, b) => a.at - b.at)
      .slice(-(deps.historyLimit ?? FEED_PER_WORKER));
    const limit = req.limit ?? 10;
    const cursor = req.before === undefined ? messages.length : messages.findIndex(msg => msg.id === req.before);
    if (cursor < 0) throw new Error(`history cursor ${JSON.stringify(req.before)} is not retained for worker ${req.name}'s current run`);
    const start = Math.max(0, cursor - limit);
    return {
      name: w.name,
      ...(w.runId ? { runId: w.runId } : {}),
      messages: messages.slice(start, cursor),
      hasOlder: start > 0,
    };
  };

  const read = (req: Extract<Request, { op: "read" }>) => {
    const w = workers.get(req.name);
    if (!w) throw new Error(`no worker named ${req.name}`);
    if (w.unread) {
      workers.set(w.name, { ...w, unread: 0 });
      saveWorkers();
    }
    return { read: req.name };
  };

  const focus = async (req: Extract<Request, { op: "focus" }>) => {
    const w = workers.get(req.name);
    if (!w?.agtermSession) throw new Error(`worker ${req.name} has no open session`);
    await agterm(["session", "select", "--target", w.agtermSession]);
    return { focused: req.name };
  };

  /** The lead has the message. What it has is not new: a worker's unread never exceeds its messages still in the inbox. */
  const ack = (req: Extract<Request, { op: "ack" }>) => {
    const from = inbox.get(req.id)?.from.worker;
    if (inbox.has(req.id)) {
      writeJson(inboxFile, [...inbox.values()].filter(event => event.id !== req.id));
      inbox.delete(req.id);
      publishInbox();
    }
    const w = from ? workers.get(from) : undefined;
    if (w) {
      const waiting = waitingFrom(w);
      if (w.unread > waiting) {
        workers.set(w.name, { ...w, unread: waiting });
        saveWorkers();
      }
    }
    return { acked: req.id };
  };

  type Spawn = Extract<Request, { op: "spawn" }>;

  /** A worker with a task must not edit the repository's default branch unless the lead allows it. */
  const refuseDefaultBranch = async (req: Spawn) => {
    if (!req.task || req.allowDefaultBranch) return;
    const branch = await git(req.cwd, ["branch", "--show-current"]);
    const base = branch ? await defaultBranch(git, req.cwd) : undefined;
    if (branch && branch === base) {
      throw new Error(`${req.cwd} is on the default branch ${base}; give the worker its own worktree, or pass allowDefaultBranch: true`);
    }
  };

  const newWorker = (req: Spawn, at: number): Worker => ({
    name: req.name,
    id: randomUUID(),
    runId: randomUUID(),
    runScoped: true,
    cwd: req.cwd,
    command: req.command || process.env.PI_CREW_PI_COMMAND || "pi",
    model: req.model || (req.command ? undefined : deps.defaultModel?.trim() || undefined),
    ...(req.allowDefaultBranch ? { allowDefaultBranch: true } : {}),
    n: nextNumber(workers.values()),
    ...(req.group ? { group: req.group } : {}),
    state: req.task ? "work" : "idle",
    unread: 0,
    startedAt: at,
    lastAt: at,
    ...(req.task ? { task: { text: req.task, at } } : {}),
    // The preview is cut a character short of the limit, like clip() without its ellipsis.
    ...(req.task ? { last: { id: `task-${at}-${req.name}`, at, text: `you: ${req.task.slice(0, PREVIEW_LIMIT - 1)}` } } : {}),
  });

  /** Writes the brief and the launcher the agterm session runs; returns the launcher's path. */
  const writeLaunchFiles = (worker: Worker, task?: string) => {
    const wdir = join(dir, "workers", worker.name);
    mkdirSync(wdir, { recursive: true, mode: 0o700 });
    const briefPath = join(wdir, "brief.md");
    writeFileSync(briefPath, workerBrief(lead, worker, task), { mode: 0o600 });
    const launch = join(wdir, "launch.sh");
    writeFileSync(launch, launchScript(worker, briefPath));
    chmodSync(launch, 0o700);
    return launch;
  };

  /** Opens the worker's agterm session; `failure` says why there is none. */
  const openSession = async (worker: Worker, parent: string, launch: string) => {
    try {
      const out = await agterm([
        "session", "new", "--after", parent, "--no-select", "--cwd", worker.cwd,
        "--name", worker.name, "--command", launch, "--wait", "--json",
      ]);
      const session = parseSessionId(out);
      return session ? { session } : { failure: `agtermctl returned no session id: ${out.trim().slice(0, 200)}` };
    } catch (error) {
      return { failure: `agtermctl session new failed: ${errorMessage(error)}` };
    }
  };

  const spawn = async (req: Spawn) => {
    if (!WORKER_NAME.test(req.name)) throw new Error(`worker name must match ${WORKER_NAME}`);
    if (req.group && !GROUP_NAME.test(req.group)) throw new Error(`group must match ${GROUP_NAME}`);
    const old = workers.get(req.name);
    if (spawning.has(req.name) || (old && old.state !== "gone")) throw new Error(`worker ${req.name} already exists; stop it first`);
    const parent = deps.agtermSession;
    if (!parent) throw new Error("not running inside agterm (AGTERM_SESSION_ID unset)");
    // Claimed before any await, so a second spawn of this name fails the check above.
    spawning.add(req.name);
    try {
      await refuseDefaultBranch(req);
      const at = now();
      const worker = newWorker(req, at);
      const launch = writeLaunchFiles(worker, req.task);
      // Recorded before agterm runs, so its id resolves for sends even while the session starts.
      workers.set(worker.name, worker);
      saveWorkers();
      if (req.task) record({
        id: `task-${at}-${worker.name}-${worker.runId}`, at, kind: "out", text: req.task, peer: worker.name,
        worker: worker.name, runId: worker.runId, sender: "lead",
      });
      const { session, failure } = await openSession(worker, parent, launch);
      // A report may have updated the record while agterm ran: merge into the current one.
      const current = workers.get(worker.name) ?? worker;
      workers.set(worker.name, session ? { ...current, agtermSession: session } : { ...current, state: "gone" });
      saveWorkers();
      if (!session) throw new Error(failure);
        return { worker: workers.get(worker.name) };
    } finally {
      spawning.delete(req.name);
    }
  };

  const stop = async (req: Extract<Request, { op: "stop" }>) => {
    if (spawning.has(req.name)) throw new Error(`worker ${req.name} is still starting`);
    const worker = workers.get(req.name);
    if (!worker) throw new Error(`no worker named ${req.name}`);
    // A second stop forgets a stopped worker.
    if (worker.state === "gone") {
      workers.delete(req.name);
      saveWorkers();
      pruneNow();
      return { forgot: req.name };
    }
    if (worker.agtermSession) {
      try {
        await agterm(["session", "close", "--target", worker.agtermSession]);
      } catch (error) {
        const detail = agtermDetail(error);
        // A session the user already closed is gone; anything else keeps the record for a retry.
        if (!isNoSuchSession(detail)) throw new Error(`close failed: ${detail.trim()}`);
      }
    }
    const current = workers.get(req.name);
    if (!current || current.id !== worker.id || current.runId !== worker.runId) throw new Error(`worker ${req.name} changed while stopping`);
    workers.set(req.name, { ...current, state: "gone", agtermSession: undefined, ask: undefined, lastAt: now() });
    saveWorkers();
    return { stopped: req.name };
  };

  /** Runs a decoded control-socket request; throws with a message the caller can show. */
  const handle = async (raw: unknown): Promise<object> => {
    const req = parseRequest(raw);
    switch (req.op) {
      case "list": return list(req.scope);
      case "ack": return ack(req);
      case "park": {
        const event = inbox.get(req.id);
        if (event && !updateFeed(req.id, msg => ({ ...msg, inspection: true }))) {
          // History can rotate before a durable inbox item is parked. Restore it before settling the inbox.
          feedIds.delete(req.id);
          record(feedRecord(event, true));
        }
        ack({ op: "ack", id: req.id });
        return { parked: req.id };
      }
      case "send": return send(req);
      case "history": return history(req);
      case "read": return read(req);
      case "focus": return focus(req);
      case "spawn": return spawn(req);
      case "stop": return stop(req);
      default: return req satisfies never;
    }
  };

  // Unacked reports from an earlier run go first; the broker flushes what queued meanwhile at registration.
  for (const pending of inbox.values()) announce({ ...pending, replay: true });

  return {
    lead,
    handle,
    /** The intercom client's "message" handler: attach before connecting, the broker flushes its queue at registration. */
    onMessage,
    /** The handler for the broker's presence and session_joined/left messages. */
    onBrokerMessage,
    checkIdle,
    checkExited,
    prune: pruneNow,
    /** Tells the mod the crew, then lets held reports through. Call once, after connecting. */
    ready() {
      emit({
        type: "ready", lead, agtermSession: deps.agtermSession ?? null,
        workers: [...workers.values()], feed: readLines<Msg>(feedFile, FEED_REPLAY),
      });
      publishInbox();
      isReady = true;
      start();
      },
  };
}

export type Crew = ReturnType<typeof createCrew>;
