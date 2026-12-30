# Changelog

## [0.10.0]

### Summary

Run Pi workers without a built-in work-profile dependency, and choose a trusted executable and model per worker.

### Changes

- Use `pi` and its configured model by default. Set `command` and `model` per worker to mix profiles; an explicit command does not inherit the lead's default model.
- Pass the lead's Pi agent directory and intercom scope to workers. Workers must share the same broker and scope to exchange messages. Wrappers must preserve those settings.
- Show the worker command in the crew pane and list. Absolute command paths or executable names on PATH are supported.

### Upgrade

Before starting Claude Code, set `PI_CREW_PI_COMMAND=pi-work` and `PI_CREW_DEFAULT_MODEL=router/openai-work` if you need the previous defaults. Without these settings, new workers use `pi` and its configured model instead. Reload the plugin or restart Claude Code after updating.

Mixing work and personal profiles can send code and messages to a different provider; choose each worker's profile deliberately.

[Compare v0.9.0...v0.10.0](https://github.com/alexei-led/pi-crew/compare/v0.9.0...v0.10.0)

## [0.9.0]

### Summary

Scope discovery and delivery to the lead's crew, and bind replies and wake eligibility to the owned worker run.

### Changes

- Default `list` to current Pi workers and delivery health; opt into `related` or `all` to discover other live sessions. Related discovery uses checkout, clone, or canonical repository identity, including repositories of owned workers.
- Require an exact live broker ID for non-crew recipients. Threaded replies require a retained message bound to the intended current worker run; failed or uncertain replies do not fall back to plain sends.
- Wake only for explicit questions, broker asks, and DONE reports from current owned runs. Progress waits for the next human prompt or a related urgent turn; quiet alerts and outside-crew traffic remain inspectable without waking the lead.
- Keep `/crew` read-only and the prompt band exception-only. Stale or replayed wake events do not start new ambient turns.
- Pass the lead’s intercom scope to workers launched in agterm so they stay in the same broker scope.

### Upgrade

Reload the plugin or restart Claude Code after updating. Existing workers retain their names and addresses for unthreaded sends; respawn them for generation-safe wake and threaded replies. Previously retained messages without a provable run binding cannot authorize a reply.

No new pi-intercom API is required. Broker integration tests passed with 0.19.0; the 0.18.1 runtime was not retested for this release.

[Compare v0.8.0...v0.9.0](https://github.com/alexei-led/pi-crew/compare/v0.8.0...v0.9.0)

## [0.8.0]

### Summary

Worker reports recover from dropped submissions and failed acknowledgements without a plugin reload. The prompt area stays quiet unless delivery is degraded.

### Changes

- Keep report order within each worker run. A slow DONE check or a retry does not block other runs.
- Retry dropped or failed submissions automatically. Retry failed acknowledgements without submitting the same accepted report again.
- Deliver bounded progress digests. Count omitted updates and acknowledge them only after the lead accepts the digest.
- Show bridge health, pending acknowledgements, and questions waiting on the lead in `/crew`. The `list` tool also reports delivery health. The prompt strip never shows message text.

### Upgrade

Run `/reload-plugins` or restart Claude Code after updating. Keep using pi-intercom 0.18.1; this release does not require a broker protocol upgrade.

[Compare v0.7.0...v0.8.0](https://github.com/alexei-led/pi-crew/compare/v0.7.0...v0.8.0)

## [0.7.0]

### Summary

Observe native Claude workers alongside Pi workers in the read-only crew pane.

### Changes

- Separate Pi and Claude roster sections, even when workers share a name. Native rows preserve Claude's statuses and distinguish missing agents from confirmed termination.
- Show observed Claude assignments, lead/worker messages and final turn reports without changing either manager's delivery.
- Read an explicit, bounded conversation snapshot through the host API. Tool names are visible; thinking, tool arguments and outputs are not copied into the snapshot.
- Preserve pinned reading, isolate replacement spawns and conversation changes, and retain recent observations across plugin reloads.
- Keep Claude observation independent of the Pi broker. No private Claude files are parsed and no new Pi extension is required.

### Upgrade

Use a mod-capable Claude Code build with native agent APIs (tested on 2.1.323) and reload the plugin after updating. Keep using native Claude tools for Claude workers; pi-crew tools still manage Pi workers only.
Native observation is not a complete archive. Full pane-hosted conversations are unavailable through the host API, and mailbox sender claims remain unverified.
Existing Pi worker records and delivery behavior are unchanged.

[Compare v0.6.0...v0.7.0](https://github.com/alexei-led/pi-crew/compare/v0.6.0...v0.7.0)

## [0.6.0]

### Summary

The crew pane is now a read-only observer of the lead and its Pi workers.

### Changes

- Replace the messaging inbox, reply controls, and stop actions with an assignment overview and recent conversations.
- Browse history without clearing manager unread counts or acknowledging reports. New messages do not interrupt reading back.
- Show explicit message actors and recorded DONE check evidence. Legacy outgoing authors remain unknown.
- Retain up to 50 messages per worker by default, within the existing age/global limits. Configure the count with `PI_CREW_HISTORY_LIMIT`.
- Keep assignments separate from progress. The lead can label a new assignment with `send.task`.
- Separate respawned worker runs so their conversations do not mix.

### Upgrade

Reload the plugin after updating. Direct workers through agent terminals instead of pane replies or stop buttons.
Lead tools are unchanged except for optional `send.task`. Existing records without assignment metadata are shown without an inferred task.
Increasing history retention does not recover already-discarded messages.

[Compare v0.5.1...v0.6.0](https://github.com/alexei-led/pi-crew/compare/v0.5.1...v0.6.0)

## [0.5.1]

### Summary

pi-crew now keeps routine worker progress quiet and makes DONE verification more reliable.

### Changes

- Progress waits for the next prompt or worker turn. Questions, DONE reports, and quiet alerts still start a turn.
- Worker messages are quoted as information, not instructions. The crew band and pane share controls and visual conventions with crew-net.
- DONE reports are rechecked after bridge restarts. Failed git inspections no longer report a clean checkout.
- The README, user guide, and architecture docs now explain setup, worker controls, data retention, and trust limits.

[Compare v0.4.1...v0.5.1](https://github.com/alexei-led/pi-crew/compare/v0.4.1...v0.5.1)
