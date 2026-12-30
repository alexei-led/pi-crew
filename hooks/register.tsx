import type { Register } from 'claude-code'

import type { CrewRequest } from '../types'
import { completeClaudeTurn, registerClaude, startClaude, startClaudeTurn } from './claude'
import { registerBand } from './band'
import { PLUGIN, call, completeTurn, connect, connected, openPane, readDelivery, startTurn, superviseBridge, tickLoop, withProgress } from './crew'
import { registerPane } from './pane'

const TOOLS = [
  {
    name: 'spawn',
    description:
      'Start a Pi worker in a new agterm session after this one. It registers on pi-intercom with an id unique to the worker run, ' +
      'learns that this session leads it, and reports back with intercom send. A question ("Q:"), a finished task ("DONE:") ' +
      'can start a new turn here; progress waits for the next prompt and quiet alerts remain in the pane. A DONE carries head, ' +
      'branch, tests, rc and logs, which the bridge checks against git. Give a first task to start it working at once. With a ' +
      'task, a cwd on the default branch is refused: give each worker its own worktree.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Worker name: lowercase letters, digits, dashes; starts with a letter.' },
        cwd: { type: 'string', description: 'Absolute working directory for the worker.' },
        model: { type: 'string', description: 'Explicit model wins. Otherwise PI_CREW_DEFAULT_MODEL applies only without command; then Pi chooses.' },
        command: { type: 'string', description: 'Trusted Pi wrapper: name on PATH or absolute path, no ~ or arguments. Keep PI_CODING_AGENT_DIR and PI_INTERCOM_SCOPE_ID unchanged.' },
        task: { type: 'string', description: 'First task. Omit to start the worker idle.' },
        group: { type: 'string', description: 'Optional group shown in the crew pane, e.g. "backend". Lowercase, dashes.' },
        allowDefaultBranch: { type: 'boolean', description: 'Allow a task in a checkout on the default branch. Default false.' },
      },
      required: ['name', 'cwd'],
    },
  },
  {
    name: 'send',
    description:
      'Send to a crew worker by name or to another live intercom session by its exact full id. ' +
      'Fails when the broker could not deliver it. To answer a question, pass its message id as replyTo.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string' },
        text: { type: 'string' },
        replyTo: { type: 'string', description: 'Message id being answered.' },
        task: { type: 'string', description: 'Short assignment summary for a NEW task. Omit for answers or progress nudges.' },
      },
      required: ['to', 'text'],
    },
  },
  {
    name: 'list',
    description:
      'List the crew (number, name, state, waitingOnLead, unread, time since the last message, live intercom status ' +
      'with the time since it last turned busy or idle, context %, open question), and delivery health. ' +
      'Use related or all to discover live intercom sessions outside the crew.',
    inputSchema: { type: 'object', properties: { scope: { type: 'string', enum: ['crew', 'related', 'all'], description: 'Discovery scope; defaults to crew.' } } },
  },
  {
    name: 'stop',
    description: "Close a worker's agterm session; it stays listed as stopped. Stopping a stopped worker forgets it.",
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  },
] as const

type ToolOp = 'spawn' | 'send' | 'list' | 'stop'
type ToolRequest<K extends ToolOp> = Extract<CrewRequest, { op: K }>
// The engine checks a tool call against its inputSchema, so each builder sees the fields of its own request.
const OPS: { [K in ToolOp]: (input: Omit<ToolRequest<K>, 'op'>) => ToolRequest<K> } = {
  spawn: input => ({
    op: 'spawn', name: input.name, cwd: input.cwd, model: input.model, command: input.command, task: input.task, group: input.group,
    allowDefaultBranch: input.allowDefaultBranch,
  }),
  send: input => ({ op: 'send', to: input.to, text: input.text, replyTo: input.replyTo, task: input.task }),
  list: input => ({ op: 'list', scope: input.scope }),
  stop: input => ({ op: 'stop', name: input.name }),
}

export const register: Register = on => {
  registerClaude(on)
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if (e.isInteractive) await startClaude($)
    if (!e.isInteractive || connected()) return started

    await connect($)

    for (const tool of TOOLS) await $.tool.register({ ...tool, isDeferred: false })
    await $.command.register({ name: 'crew', description: 'Open the crew pane: Pi and native Claude workers this session leads' })

    // Both loops end when the module unloads: the engine aborts the wait they sit in.
    void superviseBridge($).catch(() => {})
    void tickLoop($).catch(() => {})

    return started
  })

  on('tool.call', async ($, e, next) => {
    const op = e.tool.startsWith(`mcp__${PLUGIN}__`) ? e.tool.slice(`mcp__${PLUGIN}__`.length) : undefined
    if (!op || !Object.hasOwn(OPS, op)) return next(e)
    if (!connected()) return { deny: 'pi-crew runs only in an interactive session' }
    // `op` names an entry of OPS and the engine has checked `e` against that tool's schema; TS cannot correlate the two.
    const build = OPS[op as ToolOp] as (input: unknown) => CrewRequest
    const answer = await call($, build(e)).catch((error: unknown) => ({
      ok: false, error: String(error), raw: JSON.stringify({ ok: false, error: String(error) }),
    }))
    if (op !== 'list') return { result: answer.raw }
    const { bridge, deferred, ackDelayed } = await readDelivery($)
    return { result: JSON.stringify({ ...(answer.ok ? JSON.parse(answer.raw) : { ok: false, error: answer.error }), leadDelivery: { bridge, deferred, ackDelayed } }) }
  })

  on('prompt.submit', ($, e, next) => {
    if (!connected()) return next(e)
    return e.origin.kind === 'composer' || e.origin.kind === 'bridge' ? withProgress($, e, next) : next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      if (connected()) await startTurn($, e.turnId, e.text)
      return next(e)
    }
    const result = await next(e)
    await startClaudeTurn($)
    return result
  })
  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) return completeClaudeTurn($, e, next)
    const result = await next(e)
    if (connected()) completeTurn(e.turnId)
    return result
  })

  on('command.run', { command: 'crew' }, async $ => {
    await openPane($)
    return { text: 'Crew pane opened.' }
  })

  registerBand(on)
  registerPane(on)
}
