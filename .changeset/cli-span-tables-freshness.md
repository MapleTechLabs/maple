---
"@maple/cli": minor
---

Three read commands, each working in local and remote mode with JSON output by default and `--format table` for a terminal.

- `maple span <trace-id> <span-id>` inspects one span: its name, kind, status and duration, the platform it ran on, and its complete span and resource attributes. `--timestamp` gives a time near the span so the read skips locating the trace. In remote mode an AI agent span also carries its decoded messages and tool calls.
- `maple tables [table...]` is the catalog behind `maple query`: every table with its time column, or the columns, sorting key and notes of up to five named tables.
- `maple freshness` reports the newest received timestamp per signal (traces, logs, metrics), its lag behind the end of the window and the last hour with data.
