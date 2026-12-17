# Maple MCP App

The public MCP server links nine read-only tools to `ui://maple/investigate-v1.html`.
The host loads this document in a sandbox and passes it the tool's structured result.
Clients without MCP Apps support still receive the usual text.

## Try the sample incident

Run `bun run --cwd apps/ai mcp:app --demo` from the repository root and open
`apps/ai/dist/maple-demo.html`. In **Latency**, click the 10:42 UTC spike, choose
**Traces in bucket**, expand **POST /checkout** and open the trace. Select the red
payment span to inspect the timeout.

The demo tabs switch between sample tool results. The embedded app opens directly
on the result a host sends. It includes neither the sample records nor the tabs.

## Update and test

1. Edit the view modules or stylesheet here. Keep telemetry in text nodes and use
   the host for reads. The browser bundle has no network dependencies.
2. Run `mise exec -- bun run --cwd apps/ai mcp:app` and include the regenerated
   `src/mcp/resources/maple-app.generated.ts` with the source changes. Use the
   repository's pinned Bun version because minification can change across releases.
3. Install Chromium with `mise exec -- bun run playwright install chromium` or set
   `CHROMIUM_PATH` to use an existing executable. Run
   `mise exec -- bun run --cwd apps/ai mcp:app:test`. The Browser e2e job runs this
   same check when the app or its build inputs change. It checks bundle freshness,
   exercises the sandbox with a simulated host and runs the demo flows.

## Host capabilities

With `serverTools`, users can load a saved panel, follow a log to a trace, or read
a full span. Each call goes through the host and the server's usual tenant and
permission checks. With `updateModelContext.text`, **Use in chat** shares only the
selected trace and span IDs for the next turn. Local interactions such as zoom,
filtering and span selection work without either capability.

`preview_dashboard` checks the proposed layout without running queries or saving
it. For a saved widget, `inspect_chart_data` accepts `include_points: true`. Complete
series share a 2,000-value budget across base and formula queries. A query that
doesn't fit keeps its summary samples.
