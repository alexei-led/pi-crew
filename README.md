# pi-crew

**Delegate to Pi agents and observe mixed Pi/Claude crews without leaving Claude Code.**

Running several agents in separate terminals means watching for blockers and copying results between sessions.
pi-crew gives Claude Code a crew of [Pi](https://github.com/badlogic/pi-mono) workers in [agterm](https://agterm.dev).
The lead assigns tasks, answers questions, and reviews completed work. The read-only crew pane also observes native Claude subagents and teammates in this conversation. Direct agents through their terminals; keep using Claude's native tools for Claude workers.

```mermaid
flowchart LR
    You -->|Delegate a task| Lead["Claude Code<br/>lead + pi-crew"]
    Lead -->|Tasks and answers| Workers["Pi workers<br/>separate agterm sessions"]
    Workers -->|Questions and DONE reports| Lead
    Lead --- Pane["/crew<br/>blockers and delivery status"]
    classDef core fill:#ecfdf5,stroke:#059669,color:#064e3b
    classDef ext fill:#eef2ff,stroke:#6366f1,color:#1e1b4b
    class Lead,Pane core
    class Workers ext
```

Explicit questions and DONE reports from current owned worker runs are eligible to wake the lead.
Routine progress waits for your next prompt or an urgent turn about that worker. Quiet alerts and outside-crew messages remain available for inspection without starting a turn.
Pi messages travel through the local [pi-intercom](https://github.com/nicobailon/pi-intercom) broker.
Native Claude workers are observed through Claude's mod API, independently of that broker. Their recent messages and turn reports appear alongside Pi workers; conversation snapshots are available when the host permits them. See [native Claude workers](docs/guide.md#native-claude-workers) for limits.

## Install

You need:

- Claude Code with **mod support and native agent APIs** (tested on 2.1.323), running inside agterm with `agtermctl` on `PATH`.
- Pi with pi-intercom and its sibling `tsx` package installed. The default location is `~/.pi/agent/npm/node_modules/`.
- A `pi` executable and a model configured in Pi. pi-crew does not choose a work or personal profile.

By default workers use `pi` and its configured model. To choose a different executable or default model, set `PI_CREW_PI_COMMAND` and/or `PI_CREW_DEFAULT_MODEL` before starting Claude Code. Individual workers can also specify `command` and `model`. See [settings](docs/guide.md#settings) for mixed profiles and broker requirements.

```sh
claude plugin marketplace add alexei-led/pi-crew
claude plugin install pi-crew@pi-crew
```

Start a new Claude Code session in agterm, or run `/reload-plugins`.
Open `/crew` to check that the pane loads.

## Try it

Ask Claude Code:

> Create a worktree for a Pi worker named `api`. Have it add a health endpoint, run the relevant tests, commit its changes, and report back.

Each worker opens in a separate agterm session. Ask the lead to answer questions or redirect work. You can open `/crew` to check delivery health or explore a worker’s recent conversation, but you do not need it for messages to arrive.

**Workers are not sandboxed.** Use one worktree per editing worker and review its diff before merging.
DONE checks compare reports with git state. They do not prove that tests ran or that the work is correct.

## Documentation

- [User guide](docs/guide.md) — messages, pane controls, tools, settings, and troubleshooting.
- [Architecture](docs/architecture.md) — module boundaries, delivery, stored data, and trust limits.
- [Contributing](CONTRIBUTING.md) — setup and verification.

For collaboration across developers and machines, see [crew-net](https://github.com/alexei-led/crew-net).
pi-crew manages workers on this machine.

## License

[MIT](LICENSE)
