# Architecture

pi-crew is a Claude Code mod plus a local bridge process. The crew pane is a read-only observer.
The Pi transport uses the installed pi-intercom client rather than a separate messaging protocol.
Native Claude observation uses the host's mod API inside the mod, independently of the bridge. The diagram below shows the Pi transport path.

## Boundaries

```mermaid
flowchart LR
    Mod["Claude Code mod<br/>lead tools, observer pane"]
    Bridge["crew-bridge<br/>one lead identity per pane"]
    Broker["pi-intercom<br/>local broker"]
    Workers["Pi workers<br/>agterm sessions"]
    State[("Crew state<br/>local files")]
    Mod <-->|Control socket / JSON events| Bridge
    Bridge <-->|Installed client| Broker
    Broker <-->|Intercom messages| Workers
    Bridge -->|Launch and close| Workers
    Bridge --- State
    classDef core fill:#ecfdf5,stroke:#059669,color:#064e3b
    classDef ext fill:#eef2ff,stroke:#6366f1,color:#1e1b4b
    classDef store fill:#fff7ed,stroke:#ea580c,color:#431407
    class Mod,Bridge core
    class Broker,Workers ext
    class State store
```

| Module | Responsibility |
| --- | --- |
| [hooks/register.tsx](../hooks/register.tsx) | Registers tools, commands, lifecycle hooks, and progress delivery on user prompts. |
| [hooks/crew.ts](../hooks/crew.ts) | Plugin state, bridge supervision, prompt submission, manager acknowledgements, and read-only history navigation. |
| [hooks/claude.ts](../hooks/claude.ts) | Conversation-scoped native roster, lifecycle/message observation and explicit conversation snapshots; no manager delivery. |
| [hooks/claude-pane.tsx](../hooks/claude-pane.tsx) | Read-only native worker rows and threads in the shared pane. |
| [hooks/model.ts](../hooks/model.ts) | Pure layout, ordering, text framing, and shared UI vocabulary. |
| [hooks/band.tsx](../hooks/band.tsx), [hooks/pane.tsx](../hooks/pane.tsx) | Render the band and crew pane through the mod UI API. |
| [bridge/crew-bridge.mts](../bridge/crew-bridge.mts) | Process entry point, Unix control socket, broker connection, timers, and shutdown. |
| [bridge/crew.mts](../bridge/crew.mts) | Worker lifecycle, inbox, message feed, requests, and git-check orchestration. |
| [bridge/lib.mts](../bridge/lib.mts) | Parsing, state transitions, launch scripts, git checks, and file helpers. |
| [types/index.d.ts](../types/index.d.ts) | Shared request, event, worker, and plugin-state contracts. |

The bridge injects broker, terminal, git, clock, and event boundaries into `createCrew`.
The installed intercom client interface is mirrored for version 0.18.1. Changes to that internal API require integration testing.

## Worker lifecycle

```mermaid
stateDiagram-v2
    direction LR
    state "Active worker" as active {
        idle --> working: New assignment
        working --> needsAnswer: Question
        idle --> needsAnswer: Question
        needsAnswer --> working: Lead reply
        working --> idle: DONE
    }
    [*] --> active: Spawn
    active --> stopped: Stop or session exits
    stopped --> [*]: Forget or prune
```

Spawn starts in working state when given a task, otherwise idle.
Progress does not change task state. An unanswered question stays open even if a DONE follows it.
A new spawn has a run-derived broker identity. Existing pre-upgrade workers retain their names and addresses for unthreaded sends; respawn them for generation-safe wake and threaded replies. A nudge does not close a question or start a new assignment.

## Delivery and recovery

1. The bridge persists an incoming report before sending its broker receipt.
2. After the initial crew snapshot, it announces reports in order within each sender and run. DONE verification does not block other runs.
3. Only an explicit question, broker ask, or DONE from a current owned run is eligible to wake the active lead conversation. Progress waits for a human prompt or that run's urgent turn. Quiet alerts, outside-crew traffic, and stale or unverifiable reports remain available for inspection without entering prompt context.
4. Model delivery is acknowledged only when accepted prompt context still contains the digest or the correlated automatic turn starts. The mod records delivered IDs and queues acknowledgements; failed acks retry without resubmitting an accepted report. A broker receipt establishes transport receipt, not model intake.

The agterm pane id determines the lead identity. Reload, clear, and resume in the same pane reuse it.
A restarted bridge replays unacknowledged reports and rechecks DONE claims.
The mod keeps recent seen ids to suppress duplicate delivery after reloads.

A busy lead holds urgent reports and can receive up to four in one wake after its turn ends. The mod rechecks conversation, worker run, and lead activity immediately before submitting. The host skips the submitting plugin's own `prompt.submit` hook, so the mod cannot recheck a queued wake there. It tries a definitely refused wake at most three times, 15 seconds apart, and stops trying to wake for a report after 15 minutes. A queued submission or an unknown outcome is not resubmitted automatically. The next human prompt can take waiting reports from the current conversation; stale and unowned replays stay in inspection history.

The read-only strip, `/crew`, and `list` show transport health. The bridge reports count and oldest known arrival time for reports awaiting ack. This is not a count of unread turns. The mod separately reports repeated submission failures and failed acks.
The mod retries bridge exits with exponential backoff, up to 30 seconds between starts.
It stops after 20 consecutive attempts without a ready event.

Delivery is not exactly-once. A crash between prompt entry and recording its receipt can cause replay into inspection history. The host owns turn scheduling; the mod cannot cancel a prompt the host has already admitted.
The broker's offline mailbox is in memory. Restarting the broker loses messages not yet persisted by the bridge.

## Discovery and replies

`list` defaults to the owned Pi crew and delivery health. Explicit `related` discovery uses local Git identity to match the physical checkout, shared clone, or canonical repository of the lead or a current owned worker; `all` exposes all live sessions. Repository proximity is discovery, not ownership. Non-crew sends require an exact live broker ID; aliases are local to the crew.

A threaded reply must resolve a retained message to its original sender and current worker run. A wrong recipient, expired or unverifiable binding, broker refusal, or uncertain outcome never triggers an automatic plain send. Broker asks use the broker's reply mechanism; locally threaded messages use the same verified recipient.

## Observer and manager separation

The lead still owns spawn/send/stop tools and delivery acknowledgements.
The pane queries history and can focus an agterm terminal. Browsing never calls send, stop, read-marker, or ack.

```mermaid
flowchart LR
    Human["Human in agent terminal"] --> Lead["Lead tools and delivery"]
    Lead <--> Bridge["Existing bridge"]
    Bridge --> History["Bounded run history"]
    History --> Observer["Read-only crew pane"]
    Observer --> View["Selection and scroll state"]
```

Worker records keep a per-spawn run id and an assignment separate from the last report.
Spawn records its first task. A new `send.task` explicitly replaces the assignment after delivery succeeds.
Ordinary replies leave it intact.

History requests use the same control socket: worker name, run id, optional exclusive message-id cursor, and a bounded page size.
They read the retained feed, not only the 200-message startup replay.
Expired cursors and changed runs fail instead of silently switching conversations.

New feed messages record whether the sender is the lead or worker.
Legacy outgoing records remain unattributed: their UI label is "To worker".
DONE feed records retain git-check results and check time. A result is evidence about that inspection, not ongoing checkout state.

The mod's local view keeps the selected run, expanded text, and a bounded history page.
Scrolling back or loading older records freezes that snapshot. Incoming reports only add observer-local newer ids until latest is selected.
A request counter rejects stale replies from overtaken navigation.

## Native Claude observation

Native records and view state use separate mod atoms. They never become bridge workers, Pi feed messages, held progress or delivery acknowledgements.
The pane combines the two sources only when rendering. Native observation requires no broker connection.

Successful spawns record identity, initial assignment and resolved model even before the asynchronous roster publishes the worker.
The host roster reconciles every five seconds; unchanged rosters do not rewrite observer state.
Agent IDs identify loops, teammate addresses identify team members, and display names resolve only when unique.
Confirmed replacement spawns increment a generation. Resumed turns preserve the generation and initial assignment.
Turn reports use turn IDs; identical message text is not deduplicated.

Successful `session.send` calls observe main-to-worker and worker-to-main communication.
The receive hook observes external teammate mailbox deliveries only when the harness marks them unverified.
This avoids duplicating in-process sends. It does not promise complete worker-to-worker traffic or recovery of unobserved sends.
The pane labels unverified sender claims and queued delivery without claiming a read receipt.

A conversation ID change hides old state immediately and resets it on reconciliation. Async reads reject stale owners, generations and navigation requests.
A conversation snapshot is an explicit agent-scoped API read; a denial never falls back to the main conversation.
Snapshot rows contain visible text and tool names only. No private transcript/inbox files are parsed and no native UI view is switched.
Reading or expanding content never sends messages, injects prompts, alters tasks, or acknowledges manager deliveries.

## Stored data

State lives under `PI_CREW_DIR/<pane>/`. See [settings](guide.md#settings) for its default.
Native observations live in mod state, scoped to the Claude conversation: at most 100 worker records, 50 messages per generation and 200 messages globally. Feed records expire after 24 hours; absent workers expire 30 minutes after their last observed activity. Assignment, message and snapshot text is bounded to 16,000 characters plus a truncation marker. Pinned view/snapshot content stays until navigation or conversation reset. These are recent observations, not an archive.

New crew directories use mode `0700`. JSON state, feed files, and briefs use `0600`. Launch scripts use `0700`.

| Data | Retention or bound |
| --- | --- |
| Worker records | Until forgotten. Stopped records are eligible for removal after 30 minutes. |
| Open questions | Until specifically answered or the worker stops; expiry of wake eligibility alone does not close them. |
| Message feed | Latest 50 messages per worker run by default, no older than 24 hours, after pruning, configurable with `PI_CREW_HISTORY_LIMIT`. The global feed is capped at 1,000 lines and compacts to 750. Non-crew senders share one configured message budget. |
| Unacknowledged inbox | Until acknowledgement. Progress stays pending until the lead accepts a digest in a related report or user prompt. The digest includes up to 50 reports and 12,000 characters of rendered report text. It counts omitted updates explicitly. Full text is subject to feed retention. |
| Reply bindings | Retained sender and run identity is required to reply; expired or legacy unbound records cannot authorize a reply. Broker asks can expire earlier than local history. |
| Worker briefs and launchers | Remain in the crew directory, including after a worker is forgotten. |
| Other inactive crew directories | Removed at bridge startup after seven days without a change. |

Pruning runs at startup and every five minutes.
Malformed workers, inbox, or asks files are renamed to `<name>.bad-<timestamp>` and reported instead of silently overwritten.
The pane is a recent-message view, not a permanent archive. Delivered report text is also in the lead's transcript.

## Trust and limits

- Workers have the Pi process's filesystem, command, network, and credential access. A worktree is not a sandbox.
- The working-directory brief and git checks detect some mistakes. They do not confine workers or detect every edit outside a worktree.
- DONE verification checks current git state and reported fields. It does not execute tests, validate log contents, or attribute main-checkout changes to a worker.
- The Unix control socket uses mode `0600`. This is a same-user local workflow, not an authenticated multi-user service.
- Outside-crew broker messages remain inspectable but do not wake the lead or enter prompt context. Quoting worker text does not prevent prompt injection.
- Task briefs and worker messages can contain private code or secrets and can enter the lead's model context.
- Transport is local. Model API requests still follow each agent's provider configuration.
