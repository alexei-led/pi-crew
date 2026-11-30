// The lead's side of the bridge: shared state, the bridge client, its supervisor, and the actions the band and pane run.
import { atom, read, update } from 'claude-code'
import type { EngineInterface as Engine, PromptSubmitInput, PromptSubmitResult } from 'claude-code'

import type { BridgeEvent, CrewDelivery, CrewInbound, CrewMsg, CrewRequest, CrewView, CrewWorker } from '../types'
import { closeClaude, readClaude, refreshClaude } from './claude'
import { HISTORY_PAGE_SIZE, isHistory, mergeMessages, observeMessage, progressDigest, progressText, startsTurn, turnText } from './model'

export const PLUGIN = 'pi-crew'
export const PANE = 'pi-crew'
const TITLE = 'crew'
// The transcript keeps every message; the pane needs only each worker's latest few.
const FEED_LIMIT = 200
const SEEN_LIMIT = 500
const WAKE_ATTEMPTS = 3
const WAKE_BATCH = 4
const WAKE_AGE_MS = 15 * 60_000
const SUBMIT_RETRY_MS = 15_000
const BRIDGE_ATTEMPTS = 20
const BACKOFF_BASE_MS = 1_000
const BACKOFF_MAX_MS = 30_000
const TICK_MS = 60_000

// The plugin name is a literal here, not PLUGIN: the engine's state scan accepts only literal plugin and key.
const workers = atom({ plugin: 'pi-crew', key: 'workers' } as const, [] as CrewWorker[], { shape: 'workers-1' })
const feed = atom({ plugin: 'pi-crew', key: 'feed' } as const, [] as CrewMsg[], { shape: 'feed-1' })
const START: CrewView = { collapsed: [], expanded: [], following: true, newer: [], request: 0 }
const view = atom({ plugin: 'pi-crew', key: 'view' } as const, START, { shape: 'view-4' })
const tick = atom({ plugin: 'pi-crew', key: 'tick' } as const, 0, { shape: 'tick-1' })
const seen = atom({ plugin: 'pi-crew', key: 'seen' } as const, [] as string[], { shape: 'seen-1' })
const held = atom({ plugin: 'pi-crew', key: 'held' } as const, { owner: '', items: [] as CrewInbound[] }, { shape: 'held-2' })
const delivery = atom({ plugin: 'pi-crew', key: 'delivery' } as const, { bridge: 'starting', deferred: 0, ackDelayed: 0 } as CrewDelivery, { shape: 'delivery-1' })

// Module state; a reload re-runs register and session.start, which set it again.
let bridgeKey = ''
let bridgeBin = ''
let attempt = 0
let activity = 0
let mainTurn: { owner: string; id: string } | undefined
let humanPrompts = 0
let pumping = false
let wakeAgain = false
let wakeSequence = 0
let scheduleWake: () => void
let armed: { owner: string; marker: string; ids: Set<string> } | undefined
const wakeAttempts = new Map<string, { attempts: number; after: number }>()
let progressUpdate: Promise<unknown> = Promise.resolve()
const claimedProgress = new Set<string>()
const settlements = new Map<string, 'ack' | 'park'>()
let acking = false

/** True once session.start has claimed this session as a lead. */
export const connected = () => bridgeKey !== ''

export async function call($: Engine, request: CrewRequest): Promise<{ ok: boolean; error?: string; raw: string }> {
  const ran = await $.process.run([bridgeBin, 'call', '--key', bridgeKey, JSON.stringify(request)])
  const raw = ran.stdout.trim() || JSON.stringify({ ok: false, error: ran.stderr.trim() || `exit ${ran.exitCode}` })
  try {
    const parsed = JSON.parse(raw) as { ok?: boolean; error?: string }
    return { ok: parsed.ok === true, error: parsed.error, raw }
  } catch {
    return { ok: false, error: raw, raw }
  }
}

/** One key per agterm pane: reloads, /clear and resume in that pane keep the same lead id and workers. */
async function resolveKey($: Engine): Promise<string> {
  const ran = await $.process.run(['sh', '-c', 'printf %s "${AGTERM_SESSION_ID:-}"'])
  const raw = ran.stdout.trim() || (await $.session.id())
  return raw.replace(/[^A-Za-z0-9-]/g, '').slice(0, 64)
}

export async function connect($: Engine) {
  bridgeKey = await resolveKey($)
  bridgeBin = `${$.plugin.root}/bin/crew-bridge`
  scheduleWake = () => kick($)
  await update($, delivery, () => ({ bridge: 'starting', deferred: 0, ackDelayed: 0 }))
}

async function flushAcks($: Engine) {
  if (acking) return
  acking = true
  try {
    while (settlements.size) {
      let failed = 0
      for (const [id, op] of settlements) {
        try {
          const answer = await call($, { op, id })
          if (!answer.ok) throw new Error(answer.error)
          if (settlements.get(id) === op) settlements.delete(id)
        } catch (error) {
          failed++
          $.ui.log(`pi-crew: ${op} ${id}: ${String(error)}`, { to: 'debug' })
        }
      }
      await update($, delivery, d => ({ ...d, ackDelayed: failed }))
      if (failed) await $.clock.sleep(SUBMIT_RETRY_MS)
    }
  } finally {
    acking = false
  }
}

function settle($: Engine, op: 'ack' | 'park', ids: Iterable<string>) {
  for (const id of ids) {
    if (settlements.get(id) !== 'ack') settlements.set(id, op)
    wakeAttempts.delete(id)
  }
  void flushAcks($).catch(error => $.ui.log(`pi-crew: ack loop: ${String(error)}`, { to: 'debug' }))
}

// Scope changes and receipts share one queue; a reload can replay the bridge inbox while either is pending.
function changeProgress<T>(change: () => Promise<T>): Promise<T> {
  const next = progressUpdate.then(change)
  progressUpdate = next.catch(() => {})
  return next
}

function currentWorker(ws: CrewWorker[], ev: CrewInbound) {
  return ws.find(w => w.runScoped && w.runId && w.runId === ev.runId && w.id === ev.from.id && w.state !== 'gone')
}

async function refreshPending($: Engine) {
  const ws = await read($, workers)
  const owner = await $.session.id()
  let stale: CrewInbound[] = []
  const scoped = await update($, held, h => {
    const keep = (ev: CrewInbound) => h.owner === owner && !!currentWorker(ws, ev)
    stale = h.items.filter(ev => !keep(ev))
    return h.owner !== owner || stale.length ? { owner, items: h.items.filter(keep) } : h
  })
  if (stale.length) settle($, 'park', stale.map(ev => ev.id))
  return { ...scoped, ws }
}

async function taken($: Engine, owner: string, ids: Set<string>) {
  await changeProgress(async () => {
    await update($, seen, list => [
      ...list.filter(id => settlements.get(id) === 'ack' && !ids.has(id)),
      ...list.filter(id => settlements.get(id) !== 'ack' && !ids.has(id)).slice(-SEEN_LIMIT),
      ...ids,
    ])
    await update($, held, h => h.owner === owner ? { ...h, items: h.items.filter(ev => !ids.has(ev.id)) } : h)
    settle($, 'ack', ids)
  })
}

async function receive($: Engine, ev: CrewInbound) {
  const arrivedIn = await $.session.id()
  await changeProgress(async () => {
    if ((await read($, seen)).includes(ev.id)) return settle($, 'ack', [ev.id])
    const { owner, items, ws } = await refreshPending($)
    if (items.some(m => m.id === ev.id)) return
    if (arrivedIn !== owner || ev.replay || ev.kind === 'idle' || !currentWorker(ws, ev)) return settle($, 'park', [ev.id])
    if (startsTurn(ev)) wakeAttempts.set(ev.id, { attempts: 0, after: 0 })
    await update($, held, h => ({ owner, items: [...h.items, ev] }))
  })
  scheduleWake()
}

function kick($: Engine) {
  if (pumping) { wakeAgain = true; return }
  pumping = true
  void pump($).catch(error => $.ui.log(`pi-crew: wake: ${String(error)}`, { to: 'debug' })).finally(() => {
    pumping = false
    if (wakeAgain) { wakeAgain = false; scheduleWake() }
  })
}

function retryLater($: Engine) {
  void $.clock.sleep(SUBMIT_RETRY_MS).then(() => scheduleWake()).catch(() => {})
}

async function refreshDeferred($: Engine) {
  const deferred = Array.from(wakeAttempts.values()).filter(entry => entry.attempts > 0).length
  await update($, delivery, d => ({ ...d, deferred }))
}

async function pump($: Engine) {
  if (armed || humanPrompts || !wakeAttempts.size) return
  const rev = activity
  const { owner, items, ws } = await changeProgress(() => refreshPending($))
  if (mainTurn?.owner === owner) return
  const now = await $.clock.now()
  const ids = new Set<string>()
  const reports: string[] = []
  const urgent: string[] = []
  const blocked = new Set<string>()
  for (let i = 0; i < items.length && urgent.length < WAKE_BATCH; i++) {
    const ev = items[i]!
    const state = wakeAttempts.get(ev.id)
    if (!state) continue
    if (ev.receivedAt !== undefined && now - ev.receivedAt >= WAKE_AGE_MS) { wakeAttempts.delete(ev.id); continue }
    if (blocked.has(ev.from.id)) continue
    if (state.after > now || claimedProgress.has(ev.id)) { blocked.add(ev.from.id); continue }
    const earlier = items.slice(0, i).filter(m => m.kind === 'report' && m.from.id === ev.from.id && !ids.has(m.id) && !claimedProgress.has(m.id))
    for (const m of earlier) ids.add(m.id)
    ids.add(ev.id)
    urgent.push(ev.id)
    reports.push(turnText(currentWorker(ws, ev), ev, earlier))
  }
  if (!urgent.length) { await refreshDeferred($); return }
  // The host skips this plugin's own prompt.submit hook. Fence the handoff at the call site.
  const current = await changeProgress(() => refreshPending($))
  if (current.owner !== owner || current.items.filter(ev => ids.has(ev.id)).length !== ids.size ||
      await $.session.id() !== owner || activity !== rev || humanPrompts || mainTurn?.owner === owner) return
  const request = { owner, ids, marker: `pi-crew delivery ${now}-${++wakeSequence}.` }
  armed = request
  let drop: string | undefined
  try {
    drop = (await $.prompt.submit({ text: `${reports.join('\n\n')}\n\n${request.marker}` })).drop
  } catch (error) {
    $.ui.log(`pi-crew: wake outcome unknown: ${String(error)}`, { to: 'debug' })
  }
  if (armed !== request) { await refreshDeferred($); return }
  if (drop !== undefined) {
    armed = undefined
    const after = await $.clock.now() + SUBMIT_RETRY_MS
    let retry = false
    for (const id of urgent) {
      const previous = wakeAttempts.get(id)
      if (!previous) continue
      const attempts = previous.attempts + 1
      if (attempts >= WAKE_ATTEMPTS) wakeAttempts.delete(id)
      else { wakeAttempts.set(id, { attempts, after }); retry = true }
    }
    if (retry) retryLater($)
    scheduleWake()
  } else {
    for (const id of urgent) wakeAttempts.delete(id)
    // Unknown or only queued: don't resubmit. Wait briefly for a turn receipt, then leave the batch pending.
    void $.clock.sleep(SUBMIT_RETRY_MS).then(() => {
      if (armed === request) { armed = undefined; scheduleWake() }
    }).catch(() => {})
  }
  await refreshDeferred($)
}

export async function startTurn($: Engine, id: string, text: string) {
  ++activity
  const request = armed
  const owner = await $.session.id()
  mainTurn = { owner, id }
  if (!request || armed !== request || request.owner !== owner) return
  // The host frames plugin prompts; the receipt line survives that framing.
  if (!text.split('\n').some(line => line.trim() === request.marker)) return
  const scope = await changeProgress(() => refreshPending($))
  if (scope.owner === owner && scope.items.filter(ev => request.ids.has(ev.id)).length === request.ids.size) await taken($, owner, request.ids)
  if (armed === request) armed = undefined
}

export function completeTurn(id: string) {
  ++activity
  if (mainTurn?.id === id) mainTurn = undefined
  scheduleWake()
}

/** Only a genuine, nonqueued prompt may take its conversation's waiting reports. */
export async function withProgress(
  $: Engine, e: PromptSubmitInput, next: (e: PromptSubmitInput) => Promise<PromptSubmitResult>,
): Promise<PromptSubmitResult> {
  ++activity
  humanPrompts++
  let waiting: CrewInbound[] = []
  try {
    if (e.command !== undefined || e.turnId !== undefined || e.wait) return await next(e)
    const scope = await changeProgress(async () => {
      const state = await refreshPending($)
      // A human prompt cannot take reports already offered to the host.
      const offered = armed?.owner === state.owner ? armed.ids : undefined
      let urgent = 0
      waiting = state.items.filter(ev => !offered?.has(ev.id) && !claimedProgress.has(ev.id) && (!startsTurn(ev) || urgent++ < WAKE_BATCH))
      for (const ev of waiting) claimedProgress.add(ev.id)
      return state
    })
    if (!waiting.length || await $.session.id() !== scope.owner) return await next(e)
    const render = (ev: CrewInbound) => turnText(currentWorker(scope.ws, ev), ev)
    const frame = progressText([...waiting.filter(startsTurn).map(render), ...progressDigest(waiting.filter(ev => !startsTurn(ev)), render)])
    const result = await next({ ...e, context: [...(e.context ?? []), frame] })
    if (result.drop === undefined && result.context?.includes(frame) && await $.session.id() === scope.owner) {
      await taken($, scope.owner, new Set(waiting.map(ev => ev.id)))
    }
    return result
  } finally {
    for (const ev of waiting) claimedProgress.delete(ev.id)
    humanPrompts--
    await refreshDeferred($)
    scheduleWake()
  }
}

async function onEvent($: Engine, ev: BridgeEvent) {
  switch (ev.type) {
    case 'ready':
      attempt = 0
      await update($, workers, () => ev.workers)
      await update($, feed, () => ev.feed.slice(-FEED_LIMIT))
      const selected = await read($, view)
      if (selected.sel) void loadHistory($).catch(error => $.ui.log(String(error), { to: 'debug' }))
      await update($, delivery, (d): CrewDelivery => ({ ...d, bridge: 'connected' }))
      return
    case 'inbox':
      await update($, delivery, d => ({ ...d, inbox: ev.inbox }))
      return
    case 'workers':
      await update($, workers, () => ev.workers)
      await changeProgress(() => refreshPending($))
      await refreshDeferred($)
      return
    case 'feed':
      await update($, feed, list => [...list.filter(m => m.id !== ev.msg.id), ev.msg].slice(-FEED_LIMIT))
      await update($, view, v => observeMessage(v, ev.msg))
      if ((await read($, view)).sel && (await read($, view)).following) await $.ui.scroll({ in: PANE, to: 'end' })
      return
    case 'feedset':
      await update($, feed, () => ev.feed.slice(-FEED_LIMIT))
      await update($, view, v => !v.following || !v.history ? v : { ...v, history: { ...v.history, messages: v.history.messages.map(m => ev.feed.find(f => f.id === m.id) ?? m) } })
      return
    case 'error':
      $.ui.log(`pi-crew: ${ev.error}`, { to: 'debug' })
      return
    case 'message':
      await receive($, ev)
      return
    default:
      ev satisfies never
  }
}

/** Restart a bridge that exits (broker gone, crash); the module unloading ends the loop. */
export async function superviseBridge($: Engine) {
  for (; attempt < BRIDGE_ATTEMPTS; attempt++) {
    let pending = ''
    try {
      const bridge = $.process.spawn({ argv: [bridgeBin, 'serve', '--key', bridgeKey] })
      for await (const { stream, text } of bridge) {
        if (stream === 'stderr') {
          $.ui.log(text, { to: 'debug' })
          continue
        }
        pending += text
        let nl: number
        while ((nl = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, nl)
          pending = pending.slice(nl + 1)
          if (!line.trim()) continue
          try {
            await onEvent($, JSON.parse(line) as BridgeEvent)
          } catch (error) {
            $.ui.log(`pi-crew: bad bridge line: ${String(error)}`, { to: 'debug' })
          }
        }
      }
    } catch (error) {
      $.ui.log(`pi-crew: bridge failed: ${String(error)}`, { to: 'debug' })
    }
    await update($, delivery, (d): CrewDelivery => ({ ...d, bridge: 'reconnecting', inbox: undefined }))
    await $.clock.sleep(Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt))
  }
  await update($, delivery, (d): CrewDelivery => ({ ...d, bridge: 'stopped', inbox: undefined }))
}

/** Ages in the band and pane redraw once a minute while any worker is listed: a stopped worker's row shows one too. */
export async function tickLoop($: Engine) {
  for (;;) {
    await $.clock.sleep(TICK_MS)
    if ((await read($, workers)).length > 0 || (await readClaude($)).crew.workers.length > 0) await update($, tick, t => t + 1)
  }
}

/**
 * What a render draws from. The engine lists the state a module reads by scanning for atoms declared in the same
 * file as the `read`, so band and pane read through here, and `tick` is read so a render redraws each minute.
 */
export async function readCrew($: Engine) {
  const [ws, fd, v] = [await read($, workers), await read($, feed), await read($, view)]
  await read($, tick)
  return { workers: ws, feed: fd, view: v, delivery: await readDelivery($), now: await $.clock.now() }
}

export function readDelivery($: Engine) {
  return read($, delivery)
}

export async function act($: Engine, request: CrewRequest, what: string): Promise<boolean> {
  if (!bridgeKey) {
    $.ui.toast('pi-crew: the bridge is not running')
    return false
  }
  const answer = await call($, request)
  if (!answer.ok) $.ui.toast(`pi-crew: ${what} failed: ${answer.error ?? 'unknown'}`)
  return answer.ok
}

// The engine follows `$` only into imported function declarations, so these are not arrow consts.
export function setView($: Engine, patch: Partial<CrewView>) {
  return update($, view, v => ({ ...v, ...patch }))
}

export function toggleGroup($: Engine, name: string) {
  return update($, view, v => ({ ...v, collapsed: v.collapsed.includes(name) ? v.collapsed.filter(n => n !== name) : [...v.collapsed, name] }))
}

export function showPane($: Engine) {
  return $.ui.open({ id: PANE, title: TITLE, focus: true, closeOnEscape: true })
}

/** Browsing is independent of manager delivery: no read marker or ack is sent here. */
export async function openThread($: Engine, w: CrewWorker) {
  await closeClaude($)
  await setView($, { inspecting: undefined, sel: w.name, runId: w.runId, history: undefined, loading: false, arriving: [], error: undefined, expanded: [], following: true, newer: [] })
  await loadHistory($)
}

export async function openPane($: Engine, w?: CrewWorker) {
  await closeClaude($)
  await refreshClaude($)
  await setView($, { sel: undefined, history: undefined, loading: false, arriving: [], error: undefined, newer: [], expanded: [], following: true })
  if (w) await openThread($, w)
  await showPane($)
  if (w) await $.ui.scroll({ in: PANE, to: 'end' })
}

/** The request counter discards replies for an older navigation or an overtaken query. */
export async function loadHistory($: Engine, older = false) {
  let current!: CrewView
  await update($, view, v => {
    current = { ...v, request: v.request + 1, error: undefined, following: !older, loading: true, arriving: [] }
    return current
  })
  if (!current.sel) return
  try {
    if (!connected()) throw new Error('bridge not connected; run /reload-plugins')
    const before = older ? current.history?.messages[0]?.id : undefined
    const answer = await call($, { op: 'history', name: current.sel, runId: current.runId, before, limit: HISTORY_PAGE_SIZE })
    if (!answer.ok) throw new Error(answer.error ?? 'history unavailable')
    const page: unknown = JSON.parse(answer.raw)
    if (!isHistory(page) || page.name !== current.sel || page.runId !== current.runId) throw new Error('invalid history response')
    let accepted = false
    await update($, view, v => {
      if (v.request !== current.request || v.sel !== current.sel || v.runId !== current.runId) return v
      accepted = true
      const messages = older && v.history ? mergeMessages(page.messages, v.history.messages) : mergeMessages(page.messages, v.arriving ?? [])
      return {
        ...v, loading: false, arriving: [],
        history: { ...page, messages: older ? messages : messages.slice(-HISTORY_PAGE_SIZE), hasOlder: page.hasOlder || (!older && messages.length > HISTORY_PAGE_SIZE) },
        newer: older ? v.newer : [], error: undefined,
      }
    })
    if (accepted) await $.ui.scroll({ in: PANE, to: older ? 'start' : 'end' })
  } catch (error) {
    await update($, view, v => v.request !== current.request || v.sel !== current.sel || v.runId !== current.runId ? v : { ...v, error: String(error), following: false, loading: false, arriving: [] })
  }
}

export function expandMessage($: Engine, id: string) {
  return update($, view, v => ({
    ...v, following: false,
    expanded: v.expanded.includes(id) ? v.expanded.filter(i => i !== id) : [...v.expanded, id],
  }))
}

export function pauseHistory($: Engine) {
  return setView($, { following: false })
}
