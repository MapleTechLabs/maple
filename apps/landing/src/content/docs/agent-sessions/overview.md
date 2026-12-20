---
title: "AI agent sessions"
description: "Group OpenTelemetry traces of an AI agent conversation into one view of turns, model calls, tool calls, tokens, cost, and tool failures."
group: "Agent Sessions"
order: 1
navLabel: "Overview"
---

Each user message in a conversation is usually its own trace. [Maple’s Agent Sessions view](/features/agent-sessions) groups those traces into one conversation and shows it turn by turn. To send your agent's traces, pick your framework in [Trace your AI agent](/docs/agent-tracing).

## Sessions, turns and calls

| Level          | What it is                                                           | Where it comes from                                                             |
| -------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| **Session**    | One conversation, from the first message to the last.                | Every trace that carries the same session id, such as `gen_ai.conversation.id`. |
| **Turn**       | One user message and everything the agent did to answer it.          | Usually one trace, rooted at an `invoke_agent` span.                            |
| **Model call** | One request to an LLM: the prompt, the reply, tokens, finish reason. | A `chat` (or `generate_content`, `text_completion`) span.                       |
| **Tool call**  | One function the model asked to run, with its arguments and result.  | An `execute_tool` span.                                                         |

Sub-agents show up inside a turn as their own lane, labeled with their `gen_ai.agent.name`. A background job with no user is also a session, usually one trace long.

## Read a session

The example below is a support agent where the customer asks to change a delivery address and ends up canceling the order.

<figure class="shot">
  <img src="/screenshots/docs/agent-sessions-02-overview.webp" alt="A session's overview page: a Needs attention check naming a rejected update_shipping_address call in turn 2, the passed and unchecked checks, a tools table with calls, failures and a timeline, and a right column with where the time went, cost by model and token buckets." loading="lazy" />
  <figcaption>The overview. The failed tool call leads the page: <code>update_shipping_address</code> rejected a call in turn 2 with <code>Order region is US</code>, and the check says what to tighten.</figcaption>
</figure>

The **overview** splits the session's wall clock into model time, tool time and idle time, and totals cost and tokens per model.

Below that is the verdict (completed, completed with warnings, or failed, with the span that ended it) and the checks behind it, failing ones first. A check that needs data your instrumentation doesn't record says it was skipped and what to capture.

<figure class="shot">
  <img src="/screenshots/docs/agent-sessions-03-transcript.webp" alt="The transcript view of a session: turns headed by their tokens, cost, start time and duration, system prompts, user and assistant messages in sequence with each reply labeled by its model, and a tool call row with its latency and payload sizes." loading="lazy" />
  <figcaption>The transcript. Each turn carries its tokens and cost, each reply its model; tool calls sit where the model made them.</figcaption>
</figure>

The **transcript** is the conversation as the model saw it: system instructions, user and assistant messages, and tool calls with arguments and results. The transcript needs message content on your spans. Most instrumentations leave content off by default, and each framework guide shows the switch.

<figure class="shot">
  <img src="/screenshots/docs/agent-sessions-05-trace.webp" alt="The trace view of a session: three turns, each with an invoke_agent span, chat spans labeled with their model and token counts, and execute_tool spans, on a time axis with the idle gaps between turns removed. One tool span is marked with its error type." loading="lazy" />
  <figcaption>The trace. Spans grouped by turn, with 2 minutes 10 seconds of idle time cut from the axis and the failed tool span flagged.</figcaption>
</figure>

The **trace** view puts every span of every turn on one time axis, with the idle time between turns removed.

<figure class="shot">
  <img src="/screenshots/docs/agent-sessions-01-list.webp" alt="The Agent Sessions list in Maple, one row per session with services, model, duration, LLM call and tool call counts, tokens, cost, errors and start time, and a filter sidebar on the left." loading="lazy" />
  <figcaption>The list. One row per conversation, filterable by framework, service, environment, model, agent and tool.</figcaption>
</figure>

The **list** has one row per session with its model, duration, call counts, tokens, cost and errors. Sort by cost to find expensive conversations, or filter to sessions that called a given tool.

## Find the tools that fail

The **Tools** tab covers every tool call across all sessions.

<figure class="shot">
  <img src="/screenshots/docs/agent-sessions-04-tools.webp" alt="The Tools tab: a metric strip with tool calls, sessions, error rate and duration, a chart of calls over time, and a table ranking each tool by calls, p50, p90, p95, error rate, errors, sessions and last call." loading="lazy" />
  <figcaption><strong>Which tool is failing?</strong> Every tool ranked by calls, latency percentiles and error rate. <strong>Failing only</strong> keeps just the ones that have failed.</figcaption>
</figure>

<figure class="shot">
  <img src="/screenshots/docs/agent-sessions-08-tool-detail.webp" alt="A tool's detail page: four charts for tool calls, error rate, duration percentiles and calls per session, then an errors table with one row per error showing trend, share, count, sessions and last seen." loading="lazy" />
  <figcaption><strong>Why?</strong> A tool's page charts its calls, error rate, duration and calls per session, then groups its failures with a trend and the sessions they hit.</figcaption>
</figure>

<figure class="shot">
  <img src="/screenshots/docs/agent-sessions-09-tool-error.webp" alt="The error group dialog for a tool: the error type, how many calls and sessions it affected, a failed-calls-per-day chart, a Where it happens panel listing the model and service, a sessions list, and a sample failed call with its JSON arguments and JSON result side by side." loading="lazy" />
  <figcaption><strong>What exactly happened?</strong> An error group opens on the failed calls themselves: arguments on the left, the result on the right, and a link to the trace.</figcaption>
</figure>

A tool call counts as failed when its span has an `ERROR` status or an `error.type` attribute. Failures with the same message, ignoring ids and numbers, form one group.

## Query sessions from your coding agent

The [MCP server](/docs/reference/mcp) exposes the same data:

- `list_agent_sessions` finds sessions by cost, model, tool or failure.
- `get_agent_session` returns a session's verdict, checks and turns.
- `get_agent_session_transcript` returns what the session did, step by step.
- `get_agent_tools_overview` and `get_agent_tool_error` return the tool rankings and failure groups.

## When a session doesn't look right

- **Every message is its own session.** No span carried a session id Maple reads (`gen_ai.conversation.id` for most frameworks, `session.id` for some). The framework's guide shows where to set it.
- **The transcript is empty.** Content capture is off, or the framework writes content only to span events or logs. Content on span attributes must be a JSON string such as a `[{role, parts}]` array.
- **Cost shows as unpriced.** Maple shows cost only when spans carry a cost attribute: `gen_ai.usage.cost`, `gen_ai.usage.total_cost`, `llm.cost.total`, `litellm.cost.total`, `operation.cost` or `openrouter.cost`. It does not price tokens itself.
- **Token totals look doubled.** Two instrumentations recorded the same model call, usually the framework's and a provider SDK instrumentor. Turn one off.
- **Nothing appears at all.** Check **Explore → Traces** for the service first. If the service has no traces, the exporter isn't reaching Maple. A common cause is a short-lived script that exits before flushing. If the service has traces but no session, the framework's tracing isn't on.

A framework shown as **Unidentified** still gets sessions, transcripts and tools. If your framework has no guide, [the OpenTelemetry GenAI guide](/docs/agent-tracing/opentelemetry) works for any agent. A sample trace sent to [support@maple.dev](mailto:support@maple.dev) or [Discord](https://discord.gg/BnXjKuwJqP) helps us add a guide.

## Next steps

- [Trace AI agents](/docs/agent-tracing): setup guides for 25+ AI frameworks, provider SDKs, and gateways.
- [Monitor MCP servers](/docs/mcp-servers/overview): inspect tool calls on your own MCP servers.
- [Redaction and privacy](/docs/ingestion/redaction): redact sensitive content in captured transcripts.
