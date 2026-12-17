import { McpServer } from "effect/ai"
import { Effect } from "effect"

/** The usage guide's text: cross-cutting rules every Maple MCP client reads. */
export const MCP_INSTRUCTIONS = `# Maple MCP Tool Usage Guide

## Time Format
- Timestamps are YYYY-MM-DD HH:mm:ss in UTC. \`start_time\` and \`end_time\` also take \`now\` or an offset back from now (\`-15m\`, \`-6h\`, \`-7d\`); the result states the absolute range it read
- Default window is 6 hours for most tools, query_data included; each tool's \`start_time\` description states its own default. A tool that narrows the window (a query_data breakdown covers a bounded range) says so in its response, so check the window it reports
- Specify explicit time ranges for targeted investigations

## Investigation Workflow
1. Start with \`list_services\` for the big picture (error rates, latency, throughput per service)
2. Use \`find_errors\` or \`find_slow_traces\` to identify issues
3. Drill down with \`error_detail\` or \`inspect_trace\` for root cause
4. Check \`service_map\` for dependency issues
5. Use \`compare_periods\` to detect regressions

## Error Issue Lifecycle

\`find_errors\` reads the warehouse; **issues** are the durable, assignable records built on top of
it, and they are what you act on. One issue per error fingerprint, with a workflow state, a lease,
a severity, an append-only timeline, and — when a PR is attached — an automatic post-merge check.

The flow, end to end:

\`\`\`
first occurrences ──> (candidate) ──> issue in \`triage\`
                                          │
        AI investigation runs automatically (if the org enabled it): it writes a
        diagnosis and a severity onto the issue as an \`ai_triage\` timeline event
                                          │
   claim_error_issue ──> \`in_progress\`   (a lease, so two agents don't fix the same bug)
                                          │
   propose_fix (with pr_url) ──> \`in_review\`   (claims it too, if you skipped the step above)
                                          │
                    PR merges ──> \`verifying\`   (Maple watches; nobody acts)
                                          │
        ┌─────────────────────────────────┼──────────────────────────────┐
   fix holds                        still firing                   not enough traffic
   ──> \`done\`, or the verdict       ──> \`in_progress\`,             ──> one longer window,
   posted for a human to close       reopened for another go        then \`in_review\`
   (high/critical never auto-close)
\`\`\`

### The rules that matter

1. **Claiming is how two agents avoid fixing the same bug.** \`claim_error_issue\` takes a 30-minute
   lease and moves \`triage\`/\`todo\` to \`in_progress\`; any later action renews it, and
   \`release_error_issue\` hands it back. You do not have to call it first: \`propose_fix\` and a
   transition to \`in_progress\` both take the lease for you. What you cannot do is work an issue
   somebody else holds — those calls come back as a lease conflict naming the holder.
2. **Read the timeline first.** \`list_error_issue_events\` carries the AI diagnosis (\`ai_triage\`),
   past fix attempts (\`fix_proposed\`), regressions, and prior verdicts
   (\`verification_verdict\`). An issue that has been fixed and regressed is a different problem from
   one nobody has touched, and the timeline is the only place that distinction lives.
3. **Attach the PR.** \`propose_fix\` when you are proposing the work; \`link_pull_request\` when the
   PR already exists. Both link it; only \`propose_fix\` claims the issue and moves it to
   \`in_review\` — from wherever it is, including straight from \`triage\`. You never need to walk
   the state machine by hand to get there.
4. **Do not close an issue you linked a PR to.** The merge opens a verification window sized by the
   issue's severity and its own pre-merge rate, and the verdict moves the issue. Closing it yourself
   throws that check away.
5. **\`regressed\` and \`verifying\` are not yours to set** — \`transition_error_issue\` rejects them.
   Each records something Maple observed, not something you intend.
6. **Severity drives escalation.** \`set_issue_severity\` can page people, and it decides how long a
   verification window runs and whether a \`verified\` verdict may auto-close. Set it from evidence.

### Picking a tool

- \`list_error_issues\` — the work queue. Filter by \`workflow_state\` and \`severity\`.
- \`list_error_issue_events\` — one issue's history. Read before acting.
- \`get_investigation\` — Maple's whole diagnosis for an investigation id a dashboard prompt hands you.
- \`claim_error_issue\` / \`release_error_issue\` — the lease.
- \`comment_on_error_issue\` — findings that are not yet a fix.
- \`set_issue_severity\` — how bad it is, with a reason.
- \`propose_fix\` / \`link_pull_request\` — attach the fix.
- \`transition_error_issue\` — everything else, e.g. \`wontfix\` with a \`snooze_until\`.
- \`transition_error_issues\`: the same move on many issues at once (one note, per-issue results).
  \`propose_fix\` takes \`also_issue_ids\` when one PR fixes several issues.
- \`merge_error_issues\`: fold duplicates of one bug into one issue. Only after you have confirmed
  they share a root cause; their future occurrences land on the kept issue.
- \`explain_error_grouping\` shows why an issue holds each fingerprint; \`list_similar_error_issues\`
  suggests duplicates to check before merging; \`detach_error_fingerprint\` splits off one the grouping
  key joined by mistake (merged ones are unmerged instead).

## Attribute Filtering
- Call \`explore_attributes\` before filtering by custom attributes
- Prefer the \`service\` filter to narrow results before free-text search
- Common span attributes: http.method, http.route, http.status_code, db.system
- Common resource attributes: service.name, deployment.environment, service.version

## Metrics Queries
- Always call \`list_metrics\` first to discover metric names and types
- For traces: available metrics are count, avg_duration, p50/p95/p99_duration, error_rate, apdex
- For logs: only count is available
- For custom metrics: specify both metric_name and metric_type
- From a metric spike to its cause: get_metric_exemplars lists the traces behind its highest values (where the SDK records exemplars); inspect_trace them
- Where a histogram metric's observations sit: get_metric_distribution lists its bucket ranges with counts and shares, in the metric's unit, for the window (over_time=true per time bucket). A sum or gauge has no buckets
- Counters (sum metrics, Prometheus \`*_total\` gauges): use metric=increase or metric=rate, computed per series and reset-aware. metric=sum adds raw cumulative samples and is not a real total
- Metric percentiles: query_data takes p50/p75/p90/p95/p99 for a histogram or exponential_histogram metric (estimated from its buckets); for request latency source=traces p95_duration also works

## Pagination
- Most list and search tools page by \`offset\`: when more rows remain the response says so and gives the \`offset\` of the next page (\`nextOffset\`)
- \`list_error_issues\` and \`list_users\` page by \`cursor\` instead: pass the response's \`nextCursor\` back as \`cursor\`; it is absent on the last page
- A tool with neither parameter returns one capped page: raise \`limit\` up to the tool's maximum, or narrow the filters or the window where it has them. Rows past the cap cannot be paged to

## Tool Selection Guide
- Error investigation: find_errors -> error_detail -> inspect_trace
- Acting on an error (claiming, fixing, closing): see **Error Issue Lifecycle** above
- Performance analysis: find_slow_traces -> inspect_trace -> get_service_top_operations
- Ad hoc questions: run_sql answers anything the warehouse holds (describe_warehouse_tables gives a table's columns and the rollups to read first)
- A plain trend or top-N without SQL: query_data (timeseries or breakdown)
- Service discovery: list_services -> diagnose_service
- What a service depends on: service_dependencies lists the services, databases, external HTTP hosts, RPC services and messaging destinations one service calls, and the services that call it, with calls, error rate and latency. service_map is the org-wide graph of traced service-to-service edges only
- Sources: list_ingest_sources is everything that sends data (SDKs, collectors, clusters, scrape targets, integrations) with whether data is arriving; its \`src_\` ids match the \`maple_source_id\` resource attribute. Admins and engineers change one with manage_ingest_source: action=pause (optionally resume_at) drops what it sends, action=resume lets it back in, action=update renames it or limits its signals, action=delete revokes its token. A new source and a rolled token are made in Sources, where the token is shown once.
- Data sources (their two tools are listed only for an org that has data sources): databases and APIs the org connected to query in place (orders, payments, user accounts), separate from its telemetry. \`list_data_sources\` lists them, finds the table by topic (\`query\`) and gives a source's tables, fields and query language (\`data_source\`, \`entries\`); \`query_data_source\` runs SQL or a resource query. \`run_sql\` never reaches them.
- Integrations: list_integrations is what is connected and broken (revoked grants, stale pollers, repos that stop syncing, failing scrape targets); audit_setup adds fix hints. Admins can poll Railway or Vercel now (sync_railway, sync_vercel) and manage plain Prometheus scrape targets (manage_scrape_target action=create, manage_scrape_target action=update enabled=false to pause, manage_scrape_target action=delete); connecting a provider stays in Settings.
- Security (Security Center): list_security_findings (no \`area\` = overview of the code audit, vulnerable dependencies, scanner probes services answered and runtimes with CVEs or past end of life, worst first; \`area\` = one in full, \`service\` narrows all four) -> inspect_security_finding (a finding in full by its id; an advisory id such as CVE-… answers "are we affected" with what was checked). Audit runs: list_security_audit_runs (run history, why a run stopped, spend against the monthly limit) -> inspect_security_audit_run (what a run covered or skipped, rejected claims, its step log). Code audit findings and run detail are admin-only.
- Infrastructure (hosts, Kubernetes pods/nodes/workloads, Docker containers): list_infra (no \`kind\` = overview of what reports, hottest first) -> inspect_infra (CPU/memory over the window with the peak time, a node's or workload's pods). diagnose_service shows the workload and pods a service runs on. Connected integrations add kinds: cloudflare_zones / cloudflare_workers (requests, 5xx, latency; inspect a zone with section=traffic|breakdown|security|dns), railway_services, planetscale_databases, vercel_projects (requests, 5xx and error logs from the Vercel log drain), aws_resources and gcp_workloads (every tab of their page in one list; resource_type keeps one) and supabase_projects; list_integrations says which are connected and healthy. inspect_infra on a host, pod, node or container ends with the search_traces, search_logs and query_data calls that read its traces, logs and services. Resource metrics are also chartable: create_dashboard group_by \`resource.host.name\` / \`resource.k8s.pod.name\` on source=metrics
- Deploy verification: service_deployments (compare recorded attempts, unfinished resources and changed bindings against versions actually serving, even on failed deploys) -> compare_periods around the rollout. Route usage over up to 90 days: route_usage. Silence check before calling an outage: ingest_freshness. Volume per service: ingest_usage. Database query shapes by volume: db_query_volume
- Alert management: list_alert_rules / list_alert_destinations -> get_alert_rule -> preview_alert_rule (dry-run before saving; a window with no data is a blind rule, not a healthy one) -> create_alert_rule / update_alert_rule / delete_alert_rule -> list_alert_incidents
- Where alerts go: manage_alert_destination action=test runs a destination's test and reports what it did (not every passing test sends a message); action=update renames a destination or turns it off (enabled=false); action=delete removes one no rule uses; action=create adds an email destination for workspace members (default: the caller). Every other destination type needs a credential and is added in Alerts > Destinations.
- Paging step by step until someone acknowledges: list_escalation_chains / manage_escalation_chain action=create (steps of destinations + wait_minutes) / manage_escalation_chain action=update / manage_escalation_chain action=delete; attach to a rule with create_alert_rule / update_alert_rule escalation_chain_id. The rule's own destinations still fire at once.
- Planned quiet periods (a nightly job, a weekly maintenance slot): manage_maintenance_window action=create (once or weekly, with matchers) / list_maintenance_windows / manage_maintenance_window action=update (change the schedule, matchers or enabled in place; never create a second window to change one) / manage_maintenance_window action=delete. Each occurrence silences notifications while it runs and, for services or environments, keeps its hours out of anomaly baselines.
- Who is on call when: list_oncall_schedules / who_is_on_call (schedule id or name, optional at) / manage_oncall_schedule action=create (layers of workspace members rotating daily, weekly or every N hours) / manage_oncall_schedule action=update / manage_oncall_schedule action=delete; cover a window with manage_oncall_schedule action=add_override / manage_oncall_schedule action=remove_override.
- Quieting alerts for a window (maintenance, a known outage): manage_alert_silence action=create (matchers + duration_minutes or ends_at) / list_alert_silences / manage_alert_silence action=end. Incidents still open; only notifications are held back.
- Uptime: list_uptime_monitors is every http/tcp/dns check and heartbeat with its status and last check; a failed check's trace id goes to inspect_trace. Admins manage them with manage_uptime_monitor action=create / manage_uptime_monitor action=update (enabled=false pauses) / manage_uptime_monitor action=delete. A down monitor opens an alert incident with signal type \`uptime\`; its rule is managed only through the monitor.
- SLOs: list_slos is every SLO with its SLI, budget left and worst burn rate, burning ones first -> inspect_slo (each 5m/30m/1h/6h burn window, which tier breaches, alerting) -> get_incident_timeline rule_id=<its alert rule>. Admins and engineers manage them with manage_slo action=create / manage_slo action=update (alerting_enabled=false silences it) / manage_slo action=delete. An SLO's burn-rate rule (signal type \`slo_burn_rate\`) is managed only through the SLO.
- Status pages (what customers see, separate from alert incidents): get_status_page (no page: every page; with page: component statuses, open incidents, freshness) -> manage_status_page action=post_update (no incident: opens one, or maintenance with starts_at/ends_at, a draft unless publish=true; with incident: the next update, status=resolved closes it). Every message is public text. Admins edit a whole page (settings, theme, components) with get_status_page include_config=true -> manage_status_page action=apply_config, one atomic write. Setting a page up end to end: manage_status_page action=create (a draft) -> get_status_page include_config=true -> manage_status_page action=apply_config -> manage_status_page action=set_domain (optional own subdomain; returns the DNS records, call again with the same domain to check) -> manage_status_page action=publish once the user wants it public.
- AI agent sessions (LLM agent traces — NOT browser replays): list_agent_sessions -> get_agent_session (verdict and checks) -> get_agent_session_transcript (what it did step by step; \`failed_only\`, \`turn\`) -> inspect_span (one span in full)
- End users (people the org's apps identified with identify() or a \`user.id\` attribute): list_users (most recently seen first; \`has_errors\`, \`search\`) -> inspect_user (sessions, MCP sessions, the issues they hit, failed requests) -> inspect_trace / error_detail / get_session_transcript
- Agent tool health: get_agent_tools_overview -> get_agent_tools_overview tool="<tool>" (its failure groups) -> get_agent_tool_error
- Product analytics / conversion: list_product_events -> query_funnel (steps over page views, \`track()\` events and server events, stitched per person, or per account with \`key_by="group"\`; \`breakdown_by\` a UTM/referrer dimension or an event attribute; \`details=true\` for time to convert and where the drop-offs went; a page step may end in \`*\`; \`exclusions_json\` for "converted without doing X in between") -> add_dashboard_widget with \`panel_type: "funnel"\` and \`display_json.funnel.steps\` to pin it (\`display_json.funnel.variant: "dropoff"\` for the step-by-step drop-off view), or \`panel_type: "paths"\` with \`display_json.paths.anchor\` for what people do after / before one event
- Product analytics / counts and retention: query_data source="product_events" (events, users, visitors or \`groups\` over time or by event, page, property, country or UTM; \`sum\`/\`avg\` of a numeric property with \`value_attribute\`); explore_attributes source="product_events" for an event's properties; query_retention for who comes back (cohorts by first-ever event, per day, week or month); query_paths for what people do right after, or before, one event or page; query_cohort for who did one thing and did not do another (users, or accounts with \`key_by="group"\`)

## Dashboards

Authoring or editing a dashboard widget? **Call \`describe_dashboard_schema\` first.** It returns
the panel-type table, the four data-source kinds with worked examples, the unit vocabulary, valid
aggregations and group-by tokens per source, the display config, and the raw-SQL conventions —
all generated from the live schema, so unlike a remembered example they cannot be stale.

Three things worth knowing before you get there, because each one fails silently:

1. **A data source is a \`kind\`-discriminated union** (\`query\` | \`raw_sql\` | \`route\` | \`static\`).
   The old \`{ "endpoint": …, "params": … }\` shape is retired and will not decode. A \`query\`
   source spreads \`queries\`/\`formulas\` at the top level and requires \`resultShape\`.
2. **\`percent\` means a 0–1 fraction** (multiplied by 100 on render); \`percent_100\` means 0–100.
   This is inverted from Grafana. The traces \`error_rate\` aggregation returns 0–1, so it pairs
   with \`percent\`. Any other string — \`"ms"\`, \`"%"\`, \`"GB"\` — saves fine and renders as a bare
   number.
3. **\`groupBy\` is ignored unless \`addOns.groupBy\` is \`true\`.** The array being present is not
   enough; the chart quietly shows an ungrouped total.

### Picking a tool

- \`describe_dashboard_schema\` — what a widget can be. Read before writing.
- \`create_dashboard\` — a new board, from a template, a simplified \`widgets\` array, or full JSON.
- \`add_dashboard_widget\` / \`update_dashboard_widget\` / \`remove_dashboard_widget\` — one widget.
  Pass \`panel_type\` (\`line\`, \`bar\`, \`area\`, \`hbar\`, \`pie\`, \`stat\`, \`gauge\`, \`table\`, \`list\`,
  \`histogram\`, \`heatmap\`, \`funnel\`, \`paths\`, \`markdown\`); the \`chartId\` and raw-SQL display type follow.
- \`replace_dashboard_widgets\` — rebuild the whole widget list atomically. Prefer it over many
  incremental calls or a full \`dashboard_json\` replace.
- \`reorder_dashboard_widgets\` — layout only.
- \`inspect_chart_data\` — what a widget actually returns. Use it after writing.

### Verification

The mutation tools reject a widget whose query has clauses the engine cannot honor, and one that
cannot render at all (a note wired to a query, a scalar with no \`reduceToValue\`, a list backed by
SQL) — nothing is saved in either case. Softer problems come back as render warnings alongside an
automatic \`inspect_chart_data\` summary. Read the summary; a \`suspicious\` or \`broken\` verdict means
the chart is not showing what you intended. Flags worth knowing: \`EMPTY_GROUPING\` (the group-by
found zero distinct values), \`METRIC_NOT_FOUND\` (the metric name is not in the warehouse, as
distinct from a real metric with no recent data), \`PERCENT_SCALE_MISMATCH\` (the unit and the data
disagree about 0–1 vs 0–100), \`UNIT_MISMATCH\`. \`SUSPICIOUS_GAP\` is informational and never
downgrades a verdict on its own.

Whole-document writes (\`create_dashboard\`/\`update_dashboard\` with \`dashboard_json\`) report the
same problems as warnings but never block — they are the restore path, and a board that predates
a rule still has to round-trip.
`

export const InstructionsResource = McpServer.resource({
	uri: "maple://instructions",
	name: "Maple MCP Usage Guide",
	description: "Cross-cutting rules for using Maple MCP tools effectively",
	audience: ["assistant"] as ReadonlyArray<"user" | "assistant">,
	priority: 1,
	content: Effect.succeed(MCP_INSTRUCTIONS),
})
