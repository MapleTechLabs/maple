/**
 * Idle TTLs for the reads that go through `ReadCache`.
 */
export const IdleTtl = {
	spanHierarchy: 60_000,
	traceSpanEvents: 60_000,
	logsCount: 60_000,
	productEventsForTrace: 60_000,
	replaysForTrace: 60_000,
	tracesFacets: 30_000,
	serviceOverview: 30_000,
	serviceSparklines: 30_000,
	listReplays: 30_000,
	replaysFacets: 30_000,
	/** `/users`: the directory list. */
	listUsers: 30_000,
	/** `/users?groupBy=group`: the directory grouped. */
	listUserGroups: 30_000,
	/** `/users`: the rail facets and summary. */
	usersFacets: 30_000,
	/** `/users/$userId`: the profile, stats, rail, sessions, events, MCP sessions and timeline. */
	userOverview: 30_000,
	/** `/users/$userId`: the Traces tab's requests. */
	userTraces: 30_000,
	/** `/users/$userId`: the Logs tab's lines. */
	userLogs: 30_000,
	/** A year of days that change only at the day's edge: kept a few minutes. */
	userCalendar: 300_000,
	replay: 60_000,
	replayManifest: 240_000,
	sessionTranscript: 60_000,
	/** The infra timeseries reads (host, pod, node, container). */
	infraTimeseries: 30_000,
	servicesFacets: 300_000,
	releases: 30_000,
	/** Commit details. */
	commitDetail: 300_000,
	/** `GET /v2/telemetry_signals`: shared by every page's empty state. */
	signalPresence: 60_000,
	/** `GET /v2/instrumentation_recommendations`: the recommendation page and its preload. */
	recommendations: 30_000,
	/** `/metrics`: the grid's catalog and the table's list. */
	listMetrics: 30_000,
	/** `/metrics`: the type filter's counts. */
	metricsSummary: 30_000,
	/** `/metrics`: one grid page's sparklines for one metric type. */
	metricSparklines: 30_000,
	/** `/mcp-servers`: the server list, a server's overview, a tool, the sessions and one session. */
	mcp: 30_000,
	/** `/agent-sessions/*`: the evaluators, an evaluator, the tools and a tool. */
	agentSessions: 30_000,
	/** `/code-review/*`: a tab's reads, which the next tab reuses within a minute. */
	codeReview: 60_000,
	/** Retained queries, such as the open anomaly counts. */
	retainedQuery: 60_000,
} as const
