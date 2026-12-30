/** work: on a task · ask: waiting for the lead · idle: done or no task · gone: stopped. */
export type CrewState = 'work' | 'ask' | 'idle' | 'gone'

export type CrewPreview = { id: string; at: number; text: string }

/** A worker as the bridge records it (bridge/lib.mts `Worker`). */
export type CrewWorker = {
  name: string
  id: string
  cwd: string
  command?: string
  model?: string
  allowDefaultBranch?: boolean
  agtermSession?: string
  /** Spawn order: the number the UI shows next to the name. Not reused while the record exists. */
  n: number
  /** Unique identity for this spawn; stable across bridge restarts. Legacy workers can lack it until respawn. */
  runId?: string
  /** True when the broker address belongs only to this run, not to the reusable worker name. */
  runScoped?: true
  /** The latest task explicitly assigned to this run. */
  task?: { text: string; at: number }
  group?: string
  state: CrewState
  unread: number
  startedAt: number
  lastAt: number
  last?: CrewPreview
  /** The open question. The protocol bit is present only for questions with a verified sender. */
  ask?: CrewPreview & { expectsReply?: boolean }
  /** When the lead was last told this worker sits idle; one alert per idle stretch. */
  alertedAt?: number
}

/** One feed message (bridge/lib.mts `Msg`). `worker` is unset for a session the lead did not spawn. */
export type CrewMsg = {
  id: string
  at: number
  kind: 'ask' | 'done' | 'report' | 'out' | 'idle'
  text: string
  worker?: string
  peer: string
  senderId?: string
  cwd?: string
  expectsReply?: boolean
  /** Kept for inspection, not delivered into prompt context. */
  inspection?: boolean
  replyTo?: string
  /** The worker run and sender identity are absent on legacy feed records. */
  runId?: string
  sender?: 'lead' | 'worker'
  checks?: { ok: boolean; notes: string[]; at: number }
}

/** One chronological page from the current worker run's retained feed. */
export type CrewHistory = { name: string; runId?: string; messages: CrewMsg[]; hasOlder: boolean }

/** A request to the bridge's control socket: `crew-bridge call --key <k> '<json>'`. */
export type CrewRequest =
  | { op: 'list'; scope?: 'crew' | 'related' | 'all' }
  | { op: 'send'; to: string; text: string; replyTo?: string; task?: string }
  | { op: 'history'; name: string; runId?: string; before?: string; limit?: number }
  | { op: 'spawn'; name: string; cwd: string; model?: string; command?: string; task?: string; group?: string; allowDefaultBranch?: boolean }
  | { op: 'stop'; name: string }
  | { op: 'read'; name: string }
  | { op: 'focus'; name: string }
  | { op: 'ack'; id: string }
  | { op: 'park'; id: string }

export type CrewInboundBase = {
  type: 'message'
  runId?: string
  replay?: boolean
  from: { id: string; name?: string; cwd: string; worker?: string }
  id: string
  replyTo?: string
  expectsReply: boolean
  text: string
  receivedAt?: number
}

/** A report the bridge hands the lead. Only `done` carries `checks`. */
export type CrewInbound =
  | (CrewInboundBase & { kind: Exclude<CrewMsg['kind'], 'done'> })
  | (CrewInboundBase & {
      kind: 'done'
      /** What the bridge found checking the worker's claims against git. */
      checks?: { ok: boolean; notes: string[] }
    })

export type CrewInbox = { awaitingAck: number; oldestAt?: number }
export type CrewDelivery = { bridge: 'starting' | 'connected' | 'reconnecting' | 'stopped'; inbox?: CrewInbox; deferred: number; ackDelayed: number }

/** One JSON line the bridge writes to stdout for the mod. */
export type BridgeEvent =
  | { type: 'ready'; lead: { name: string; id: string }; agtermSession: string | null; workers: CrewWorker[]; feed: CrewMsg[] }
  | { type: 'inbox'; inbox: CrewInbox }
  | { type: 'workers'; workers: CrewWorker[] }
  | { type: 'feed'; msg: CrewMsg }
  | { type: 'feedset'; feed: CrewMsg[] }
  | { type: 'error'; error: string }
  | CrewInbound

export type CrewView = {
  sel?: string
  inspecting?: boolean
  runId?: string
  collapsed: string[]
  expanded: string[]
  following: boolean
  newer: string[]
  request: number
  loading?: boolean
  arriving?: CrewMsg[]
  history?: CrewHistory
  error?: string
}

export type ClaudeStatus = 'pending' | 'running' | 'waiting' | 'idle' | 'completed' | 'failed' | 'killed'

/** Native Claude records are observer state, never Pi bridge/control records. */
export type ClaudeWorker = {
  id: string
  generation: number
  name?: string
  teammateId?: string
  parentId?: string
  description: string
  type: string
  status: ClaudeStatus
  present: boolean
  startedAt: number
  lastAt: number
  spawnId?: string
  task?: string
  model?: string
}
export type ClaudeMsg = {
  id: string
  worker: string
  generation: number
  at: number
  kind: 'assignment' | 'message' | 'result'
  sender: 'lead' | 'worker' | 'parent'
  text: string
  delivery?: 'queued' | 'unverified'
}
export type ClaudeCrew = { sessionId: string; workers: ClaudeWorker[]; messages: ClaudeMsg[]; sequence: number; error?: string }
export type ClaudeView = {
  selected?: { sessionId: string; id: string; generation: number }
  messages: ClaudeMsg[]
  following: boolean
  newer: string[]
  expanded: string[]
  request: number
  loading: boolean
  conversation?: Array<{ role: 'user' | 'assistant'; text: string; tools: string[] }>
  error?: string
}

declare module 'claude-code' {
  interface PluginState {
    'pi-crew': {
      claude: Shaped<ClaudeCrew>
      claudeView: Shaped<ClaudeView>
      workers: Shaped<CrewWorker[]>
      feed: Shaped<CrewMsg[]>
      view: Shaped<CrewView>
      /** A counter bumped each minute while workers are listed, so ages redraw. */
      tick: Shaped<number>
      /** Ids of worker messages the lead already has: a replay after a reload is skipped. */
      seen: Shaped<string[]>
      /** Progress reports waiting for the next turn. */
      held: Shaped<{ owner: string; items: CrewInbound[] }>
      delivery: Shaped<CrewDelivery>
    }
  }
}
