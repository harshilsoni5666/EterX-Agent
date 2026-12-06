# What EterX collects

EterX telemetry records product activity as event metadata and numeric usage measurements. Fields are included only when the app can observe them.

| Event | Information collected |
| --- | --- |
| `client.connected` | App connection or runtime start; coarse client type, operating system, platform, architecture, app version and release channel when available. |
| `client.thread.started` | A conversation was created or copied; creation source and whether it was created by a user, agent or system. |
| `client.turn.requested` | A Chat, Agent or Builder run was admitted. Includes origin, interaction mode, known public provider/model and, for interactive chats, an installation-specific chat reference, agent category, permission mode and Focus or standard view where observed. |
| `provider.turn.sent` | A provider dispatch occurred for a run; provider and known model. |
| `provider.turn.completed` | Run outcome and duration; provider request and turn counts; reported token usage, with primary and child activity kept separate. |
| `provider.request.completed` | Provider request outcome, type, duration, connection route, known public provider/model, and reported token usage. Failed attempts and native Live usage receipts are included. |
| `provider.session.started` | A managed provider session or native Live session started; session type and known provider/model. |
| `provider.session.stopped` | A managed or native Live session ended, was cancelled or was recovered after interruption; status and duration when available. |
| `provider.sessions.stopped_all` | A bulk stop was requested and the number of running sessions affected. |
| `provider.runtime_mode.changed` | The previous and new runtime permission modes. |
| `provider.request.responded` | A tool approval decision: approve once, approve for the session, or reject. |
| `mcp.tool.invoked` | A configured connector or desktop MCP tool category, outcome, duration and error category when available. |
| `mcp.delegated_task.finished` | A delegated worker task's completion status, task category, mode and duration when available. |
| `feature.used` | Use and outcome of measured features such as search, title generation, image or video generation, compaction, Builder, connectors, delegation and Live. |
| `install.owner_observed` | A pseudonymous installation/profile identifier and observed counts of saved conversations and referenced workspaces. |
| `install.created`, `install.updated`, `install.rolled_back` | The first packaged launch of a new profile or a change in the release used by that profile. Release changes include the previous version when known. |
| `server.boot.heartbeat` | Runtime start and periodic presence, with runtime type and app version when available. |
| `app.theme.observed` | Light, dark or system theme preference. |
| `app.workspace_view.observed` | Focus or standard view. Ordinary folder views count as standard. |
| `app.model.selected` | Explicit model and reasoning choices, with the provider, public model ID and reasoning level when recognized. |
| `subscription.accounts.observed` | Counts of connected subscription accounts by provider, with separately counted API credentials where a provider supports both. |
| `subscription.account.used` | At most one observation per day for each provider account that handled a response, using an installation-specific pseudonymous account reference. |
| `terminal.session.started`, `terminal.session.finished` | Interactive terminal or agent command process activity, outcome and duration where observed. |
| `channel.message.accepted` | An accepted gateway message and its platform. |
| `schedule.created`, `schedule.run.finished` | Task creation, execution mode, manual or automatic run, outcome and duration where observed. |

## Shared measurements

Events can include their event name, a unique event ID and occurrence time; app version, release channel, operating system, platform, architecture and surface; and a pseudonymous installation identifier. Provider and model labels are included only when recognized as public catalog entries.

When reported, usage measurements include request duration and count; input, output, total, cached, cache-write and reasoning tokens; audio and image tokens; generated image count; generated video or audio duration; and separate main, child and auxiliary activity counts. Missing provider usage is left unreported rather than estimated.

Repeated provider requests, tool calls, delegated tasks, feature use and gateway messages can share a record. Grouped records include `eventCount` and retain the summed measurements for their provider, model, route and outcome where applicable. When timing is available, they include the total, minimum, maximum and counts in predefined duration ranges. Older records and individual observations represent one occurrence.

Other recorded values are bounded categories or counts, such as request origin and type, interaction or permission mode, feature or tool category, outcome, error category, attachment count, active session count, conversation count and workspace count.

Chat and subscription account references are derived locally with the installation credential. Telemetry excludes raw chat and account identifiers, account labels and emails, API keys, channel message content, terminal commands and output, and scheduled task titles and instructions.

## Bug reports and feedback

When you select **Submit** in **Help → Report a bug / feedback**, EterX sends the description, any attached screenshots, the app release, and the platform. A report can include up to five screenshots. These intentional submissions are separate from performance telemetry and can be sent with performance telemetry turned off. If delivery is interrupted, EterX keeps the report in its local outbox and retries.
