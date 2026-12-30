// Observer-only crew overview and bounded conversation history. The host owns the close mark and scrolling.
import type { EngineInterface as Engine, On } from 'claude-code'
import { pauseClaude, readClaude } from './claude'
import { claudeRows, claudeThread } from './claude-pane'
import type { CrewMsg, CrewView, CrewWorker } from '../types'
import { PANE, act, expandMessage, loadHistory, openThread, pauseHistory, readCrew, setView, toggleGroup } from './crew'
import { GLYPH, TONE, age, clampText, clip, deliveryWarning, groups, messageSender, oneLine, tag, tally, toneProps, workerSummary } from './model'

type Ctx = {
  ui: ReturnType<Engine['ui']['resolve']>
  v: CrewView
  now: number
  cols: number
  feed: CrewMsg[]
}

function back($: Engine, { ui: { Button } }: Ctx) {
  return <Button plain hotkey="b" key="back" label="Crew" onPress={async () => {
    await setView($, { sel: undefined, history: undefined, newer: [], error: undefined })
    await $.ui.scroll({ in: PANE, to: 'start' })
  }} />
}

function row($: Engine, c: Ctx, w: CrewWorker, focus: boolean) {
  const { ui: { Box, Button, Text }, cols, now } = c
  const summary = workerSummary(w, c.feed)
  const last = c.feed.findLast(m => m.worker === w.name && m.runId === w.runId)
  const activity = w.ask ? oneLine(w.ask.text) : last ? messageSender(w.name, last) + ': ' + oneLine(last.text) : ''
  return <Box key={'row-' + w.name} flexDirection="column" marginBottom={1}>
    <Button plain key={'w-' + w.name} hotkey={w.n >= 1 && w.n < 10 ? String(w.n) : undefined} autoFocus={focus ? true : undefined} label={tag(w)} onPress={() => openThread($, w)}>
      <Text {...toneProps(TONE[w.state])}>{clip(GLYPH[w.state] + ' ' + w.name + ' · ' + summary.label, Math.max(1, cols - 3))}</Text>
    </Button>
    <Text>{clip(w.task ? oneLine(w.task.text) : 'No recorded assignment', cols)}</Text>
    <Text dimColor>{clip((summary.evidence ? summary.evidence + ' · ' : '') + 'last activity ' + age(w.lastAt, now) + (activity ? ' · ' + activity : ''), cols)}</Text>
  </Box>
}

function excerpt($: Engine, c: Ctx, text: string, key: string, lines: number) {
  const { ui: { Box, Text, Button }, v, cols } = c
  const expanded = v.expanded.includes(key)
  const body = clampText(text, lines, Math.max(1, cols))
  return <Box flexDirection="column">
    <Text>{expanded ? text : body.text + (body.more ? ' …' : '')}</Text>
    {body.more && <Button plain key={'expand-' + key} label={expanded ? 'collapse' : 'expand'} onPress={() => expandMessage($, key)} />}
  </Box>
}

const messageKind: Record<CrewMsg['kind'], string> = { done: 'DONE reported', ask: 'question', out: '', report: 'progress', idle: 'quiet notice' }

function message($: Engine, c: Ctx, m: CrewMsg, w?: CrewWorker, inspecting = false) {
  const { ui: { Box, Text }, cols, now } = c
  const sender = m.kind === 'idle' ? 'Bridge · ' + oneLine(m.peer)
    : w ? messageSender(w.name, m) : m.worker ? oneLine(m.worker) + ' · earlier or unverified run' : 'Intercom · ' + oneLine(m.peer)
  const kind = messageKind[m.kind]
  return <Box key={'msg-' + m.id} flexDirection="column" marginBottom={1}>
    <Text {...toneProps(m.kind === 'ask' ? TONE.ask : undefined)}>{clip(sender + (kind ? ' · ' + kind : '') + ' · ' + age(m.at, now), cols)}</Text>
    {inspecting && m.senderId && <Text dimColor>{oneLine(m.senderId) + ' · message ' + oneLine(m.id)}</Text>}
    {excerpt($, c, m.text, m.id, 5)}
    {m.checks && <Box flexDirection="column">
      <Text color={m.checks.ok ? 'success' : 'warning'}>{clip('Git checks ' + (m.checks.ok ? 'passed' : 'failed') + ' · checked ' + age(m.checks.at, now), cols)}</Text>
      {m.checks.notes.map((note, i) => <Text key={'check-' + i}>{note}</Text>)}
      <Text dimColor>Does not prove tests ran or work is correct.</Text>
    </Box>}
  </Box>
}

function thread($: Engine, c: Ctx, w?: CrewWorker) {
  const { ui: { Box, Button, Text }, v, cols, now } = c
  if (!w || w.runId !== v.runId) return <Box flexDirection="column">
    {back($, c)}<Text>{w ? 'Worker restarted. Open its new run from Crew.' : 'Worker is no longer retained.'}</Text>
  </Box>
  const history = v.history
  return <Box flexDirection="column">
    <Box flexDirection="row" flexWrap="wrap">
      <Box marginRight={2}>{back($, c)}</Box>
      {w.agtermSession && <Button plain hotkey="o" key="open" label="worker terminal" onPress={() => act($, { op: 'focus', name: w.name }, 'open worker terminal')} />}
    </Box>
    <Text bold>{clip(tag(w) + ' · ' + workerSummary(w, history?.messages ?? c.feed).label, cols)}</Text>
    {excerpt($, c, w.task?.text ?? 'No recorded assignment', 'task-' + w.name, 3)}
    <Text dimColor>{clip((w.command ? w.command + ' · ' : '') + w.cwd + ' · ' + (w.model ?? 'Pi default model'), cols)}</Text>
    {w.ask && <Box flexDirection="column"><Text color="warning">{'Waiting on lead · ' + age(w.ask.at, now)}</Text>{excerpt($, c, w.ask.text, 'question-' + w.ask.id, 3)}</Box>}
    <Box flexDirection="row" flexWrap="wrap" marginTop={1}>
      {history?.hasOlder && <Box marginRight={2}><Button plain hotkey="p" key="older" label="older retained messages" onPress={() => loadHistory($, true)} /></Box>}
      <Button plain hotkey="l" key="latest" label={v.following ? 'latest' : v.newer.length ? v.newer.length + ' newer · latest' : 'reading history · latest'} onPress={() => loadHistory($)} />
    </Box>
    {v.error && <Text color="warning">{v.error}</Text>}
    {!history && !v.error && <Text dimColor>Loading recent conversation…</Text>}
    {history && <Box flexDirection="column">
      <Text dimColor>{history.messages.length + ' retained messages shown · read-only'}</Text>
      {!history.hasOlder && <Text dimColor>Start of retained history. Older records may have expired.</Text>}
      {history.messages.map(m => message($, c, m, w))}
      {history.messages.length === 0 && <Text dimColor>No retained messages for this run.</Text>}
    </Box>}
  </Box>
}

function inspection($: Engine, c: Ctx, workers: CrewWorker[], messages: CrewMsg[]) {
  const { ui: { Box, Button, Text }, v } = c
  if (!messages.length) return null
  return <Box flexDirection="column">
    <Button plain key="inspection" label={(v.inspecting ? '▾ ' : '▸ ') + 'Inspection history · ' + messages.length} onPress={() => setView($, { inspecting: !v.inspecting })} />
    {v.inspecting && <Box flexDirection="column">
      <Text dimColor>Recent notices and messages · read-only</Text>
      {messages.map(m => message($, c, m, workers.find(w => w.runScoped && w.name === m.worker && w.id === m.senderId && w.runId === m.runId), true))}
    </Box>}
  </Box>
}

export const registerPane = (on: On) => {
  on('ui.scroll', { requestId: PANE }, async ($, e, next) => {
    if (e.origin.kind === 'person' && (e.by < 0 || e.offset < Math.max(0, e.contentRows - e.bodyRows))) {
      if ((await readClaude($)).view.selected) await pauseClaude($)
      else await pauseHistory($)
    }
    return next(e)
  })
  return on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { view, workers, feed, now, delivery } = await readCrew($)
    const c: Ctx = { ui: $.ui.resolve(e), v: view, feed, now, cols: Math.max(1, e.props.bodyColumns) }
    const native = await readClaude($)
    if (native.view.selected) return claudeThread($, c.ui, native, c.cols, now)
    if (view.sel) return thread($, c, workers.find(w => w.name === view.sel))
    const notices = feed.filter(m => m.inspection || m.kind === 'idle' || (!m.worker && m.kind !== 'out'))
    const { Box, Button, Text } = c.ui
    const sections = groups(workers)
    const first = sections.find(g => !view.collapsed.includes(g.name))?.workers[0]
    const warning = deliveryWarning(delivery)
    const inbox = delivery.bridge === 'connected' ? delivery.inbox : undefined
    const { ask } = tally(workers)
    return <Box flexDirection="column">
      <Text bold>Crew · delivery and blockers</Text>
      <Text {...toneProps(warning ? 'warning' : undefined)}>{clip(
        (warning ?? 'Bridge ' + delivery.bridge) + (inbox ? ' · ' + inbox.awaitingAck + ' awaiting ack' : ' · inbox unknown'), c.cols)}</Text>
      {!!inbox?.awaitingAck && inbox.oldestAt !== undefined && <Text dimColor>{'Oldest stored report: ' + age(inbox.oldestAt, now)}</Text>}
      {delivery.bridge === 'stopped' && <Text color="warning">Run /reload-plugins to retry the bridge.</Text>}
      {delivery.deferred > 0 && <Text color="warning">{delivery.deferred + ' report(s) retrying wake'}</Text>}
      {delivery.ackDelayed > 0 && <Text color="warning">{delivery.ackDelayed + ' ack(s) retrying'}</Text>}
      {ask > 0 && <Text color="warning">{ask + ' waiting on lead'}</Text>}
      {workers.length === 0 && native.crew.workers.length === 0 && !native.crew.error && <Text dimColor>No workers yet. Ask the lead to delegate a task.</Text>}
      {workers.length > 0 && native.crew.workers.length > 0 && <Text bold>Pi workers</Text>}
      {sections.map(g => <Box key={'group-' + g.name} flexDirection="column">
        {sections.length > 1 && <Button plain key={'group-' + g.name} label={(view.collapsed.includes(g.name) ? '▸ ' : '▾ ') + g.name} onPress={() => toggleGroup($, g.name)} />}
        {!view.collapsed.includes(g.name) && g.workers.map(w => row($, c, w, w === first))}
      </Box>)}
      {(native.crew.workers.length > 0 || native.crew.error) && claudeRows($, c.ui, native, c.cols, workers.length === 0)}
      {inspection($, c, workers, notices)}
      <Text dimColor>Explore here. Direct agents in their terminals.</Text>
    </Box>
  })
}
