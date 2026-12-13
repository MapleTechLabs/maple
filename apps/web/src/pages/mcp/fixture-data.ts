/** The MCP hub's reads as the API answers them, for the parity baselines, the tests and the lab. */
import type {
	McpCallItem,
	McpClientItem,
	McpSeriesPoint,
	McpServerItem,
	McpSessionItem,
} from "@maple/domain/http"
import type {
	OverviewData as McpOverviewResponse,
	SessionData as McpSessionResponse,
	SessionsData as McpSessionsResponse,
	ToolData as McpToolResponse,
} from "../../queries/mcp"
import { Number as Num, Array as Arr } from "effect"

const MS = 1_000_000
const BUCKET_MS = Num.multiply(15, 60_000)
const FIRST_BUCKET = Date.UTC(2026, 10, 1, 9, 30)
const BUCKETS = 13

/** The fixture clock and the window a URL without its own range resolves to. */
export const MCP_NOW = Date.UTC(2026, 10, 1, 12, 35)
export const MCP_WINDOW = { startTime: "2026-10-31 12:35:00", endTime: "2026-11-01 12:35:00" }

const at = (hour: number, minute: number) => Date.UTC(2026, 10, 1, hour, minute)
const bucketAt = (index: number) => Num.sum(FIRST_BUCKET, Num.multiply(index, BUCKET_MS))

type Reading = readonly [calls: number, errors: number, p50: number, p90: number, p95: number]

const series = (readings: Readonly<Record<number, Reading>>, seriesKey = "all"): Array<McpSeriesPoint> =>
	Arr.map(Arr.range(0, Num.decrement(BUCKETS)), (index) => {
		const [calls, errors, p50, p90, p95] = readings[index] ?? [0, 0, 0, 0, 0]
		return {
			bucket: bucketAt(index),
			seriesKey,
			calls,
			errors,
			p50: Num.multiply(p50, MS),
			p90: Num.multiply(p90, MS),
			p95: Num.multiply(p95, MS),
		}
	})

const SERVER_SERIES = series({
	0: [5, 2, 189, 225, 239],
	8: [8, 0, 230, 330, 352],
	9: [101, 0, 107, 300, 404],
	10: [169, 3, 134, 360, 507],
	11: [95, 2, 118, 700, 1196],
	12: [9, 0, 156, 250, 304],
})

const CLIENT_SERIES = [
	...series({ 9: [80, 0, 0, 0, 0], 10: [140, 2, 0, 0, 0], 11: [59, 0, 0, 0, 0] }, "curl"),
	...series({ 0: [5, 2, 0, 0, 0], 8: [8, 0, 0, 0, 0] }, "preview-verifier"),
	...series(
		{ 9: [21, 0, 0, 0, 0], 10: [29, 1, 0, 0, 0], 11: [36, 2, 0, 0, 0], 12: [9, 0, 0, 0, 0] },
		"Claude Code",
	),
]

export const SERVERS: ReadonlyArray<McpServerItem> = [
	{
		service: "maple-ai",
		protocolVersion: "2025-06-18",
		calls: 387,
		errors: 7,
		p95: Num.multiply(600, MS),
		tools: 13,
		topClient: "curl",
		topClientShare: Num.divideUnsafe(279, 387),
		lastCallMs: at(12, 31),
		spark: Arr.map(SERVER_SERIES, (point) => point.calls),
	},
	{
		service: "docs-mcp",
		protocolVersion: "2025-03-26",
		calls: 42,
		errors: 0,
		p95: Num.multiply(80, MS),
		tools: 3,
		topClient: "Claude Code",
		topClientShare: 1,
		lastCallMs: at(9, 2),
		spark: [],
	},
]

const client = (
	name: string,
	kind: McpClientItem["kind"],
	calls: number,
	errors: number,
	connects: number,
	p50Ms = 0,
	p95Ms = 0,
): McpClientItem => ({
	name,
	kind,
	calls,
	errors,
	p50: Num.multiply(p50Ms, MS),
	p95: Num.multiply(p95Ms, MS),
	connects,
	sources: calls === 0 ? 0 : 2,
	lastSeenMs: at(12, 30),
})

const CLIENTS: ReadonlyArray<McpClientItem> = [
	client("curl", "script", 279, 2, 31, 95, 420),
	client("Claude Code", "agent", 95, 3, 12, 165, 910),
	client("preview-verifier", "internal", 13, 2, 4, 210, 1180),
	client("Cursor", "agent", 0, 0, 3),
]

const ERROR_SERIES = [
	{ bucket: bucketAt(0), errorType: "rate_limited", count: 2 },
	{ bucket: bucketAt(10), errorType: "tool_error", count: 2 },
	{ bucket: bucketAt(10), errorType: "rate_limited", count: 1 },
	{ bucket: bucketAt(11), errorType: "tool_error", count: 1 },
	{ bucket: bucketAt(11), errorType: "-32603", count: 1 },
]

export const OVERVIEW: McpOverviewResponse = {
	service: "maple-ai",
	protocolVersion: "2025-06-18",
	transport: "tcp",
	firstSpanMs: at(9, 33),
	toolCount: 3,
	series: SERVER_SERIES,
	clientSeries: CLIENT_SERIES,
	errorSeries: ERROR_SERIES,
	totals: {
		calls: 387,
		errors: 7,
		p50: Num.multiply(120, MS),
		p90: Num.multiply(360, MS),
		p95: Num.multiply(600, MS),
		statusErrors: 2,
	},
	tools: [
		{
			tool: "run_sql",
			calls: 115,
			errors: 7,
			p50: Num.multiply(140, MS),
			p90: Num.multiply(700, MS),
			p95: Num.multiply(1196, MS),
			topError: "tool_error",
			lastCallMs: at(12, 31),
			spark: [0, 0, 30, 50, 35],
		},
		{
			tool: "list_services",
			calls: 160,
			errors: 0,
			p50: Num.multiply(90, MS),
			p90: Num.multiply(200, MS),
			p95: Num.multiply(260, MS),
			topError: null,
			lastCallMs: at(12, 20),
			spark: [10, 40, 60, 50],
		},
		{
			tool: "get_trace",
			calls: 112,
			errors: 0,
			p50: Num.multiply(110, MS),
			p90: Num.multiply(300, MS),
			p95: Num.multiply(410, MS),
			topError: null,
			lastCallMs: at(11, 50),
			spark: [],
		},
	],
	clients: CLIENTS,
	allClients: Arr.filter(CLIENTS, (entry) => entry.calls > 0),
	clientInfo: [
		{ name: "claude-code", count: 12, connects: 12 },
		{ name: "curl", count: 31, connects: 31 },
		{ name: "maple-preview", count: 4, connects: 4 },
		{ name: "cursor-vscode", count: 3, connects: 3 },
	],
	failures: [
		{ errorType: "tool_error", count: 3 },
		{ errorType: "rate_limited", count: 3 },
		{ errorType: "-32603", count: 1 },
	],
	errorGroups: [
		{ tool: "run_sql", errorType: "tool_error", count: 3, clients: 2, lastSeenMs: at(12, 10) },
		{ tool: "run_sql", errorType: "rate_limited", count: 3, clients: 2, lastSeenMs: at(12, 5) },
		{ tool: "run_sql", errorType: "-32603", count: 1, clients: 1, lastSeenMs: at(11, 40) },
	],
	methods: [
		{ method: "tools/call", calls: 387, p50: Num.multiply(120, MS), p95: Num.multiply(600, MS) },
		{ method: "initialize", calls: 50, p50: 0, p95: Num.multiply(2, MS) },
		{ method: "tools/list", calls: 48, p50: Num.multiply(1, MS), p95: Num.multiply(3, MS) },
	],
	coverage: {
		toolCalls: 387,
		withToolName: 387,
		withUserAgent: 380,
		toolErrors: 7,
		errorsWithMessage: 0,
		withSession: 0,
		withUser: 95,
		withCallerTrace: 12,
		protocolVersion: "2025-06-18",
		transport: "tcp",
	},
}

/** The server answered no tool call in the window: two clients only connected. */
export const QUIET_OVERVIEW: McpOverviewResponse = {
	...OVERVIEW,
	toolCount: 0,
	series: [],
	clientSeries: [],
	errorSeries: [],
	totals: { calls: 0, errors: 0, p50: 0, p90: 0, p95: 0, statusErrors: 0 },
	tools: [],
	clients: [client("Cursor", "agent", 0, 0, 3), client("Claude Code", "agent", 0, 0, 1)],
	allClients: [],
	failures: [],
	errorGroups: [],
}

const callAt = (
	minute: number,
	clientName: string,
	durationMs: number,
	errorType: string | null,
): McpCallItem => ({
	timeMs: at(12, minute),
	client: clientName,
	requestId: `req-${minute}`,
	durationNs: Num.multiply(durationMs, MS),
	errorType,
	traceId: `trace${minute}abcdef0123456789abcdef01`,
	spanId: `span${minute}`,
})

export const TOOL: McpToolResponse = {
	service: "maple-ai",
	tool: "run_sql",
	calls: 115,
	errors: 7,
	clients: 3,
	firstCallMs: at(9, 34),
	lastCallMs: at(12, 31),
	series: series({ 9: [30, 0, 120, 400, 600], 10: [50, 3, 140, 700, 900], 11: [35, 4, 160, 1100, 1196] }),
	clientSeries: Arr.filter(CLIENT_SERIES, (point) => point.seriesKey !== "preview-verifier"),
	allClients: Arr.filter(CLIENTS, (entry) => entry.calls > 0),
	errorGroups: [
		{
			errorType: "tool_error",
			message: null,
			count: 5,
			clients: 2,
			lastSeenMs: at(12, 10),
			trend: [0, 1, 2, 2],
		},
		{
			errorType: "-32603",
			message: "Query timed out",
			count: 2,
			clients: 1,
			lastSeenMs: at(11, 40),
			trend: [0, 2],
		},
	],
	slowest: [
		callAt(10, "curl", 1196, null),
		callAt(12, "Claude Code", 900, "tool_error"),
		callAt(20, "curl", 700, null),
	],
	failed: [callAt(12, "Claude Code", 900, "tool_error"), callAt(25, "curl", 300, "-32603")],
	recent: [callAt(31, "curl", 140, null), callAt(30, "Claude Code", 160, null)],
}

const sessionItem = (
	sessionId: string,
	source: McpSessionItem["source"],
	user: string | null,
	calls: number,
	errors: number,
): McpSessionItem => ({
	sessionId,
	source,
	user,
	userName: user === null ? null : `${user}@acme.dev`,
	client: "Claude Code",
	kind: "agent",
	requests: Num.sum(calls, 2),
	calls,
	errors,
	tools: Num.ReducerMin.combine(calls, 4),
	firstSeenMs: at(11, 2),
	lastSeenMs: at(12, 20),
})

export const SESSIONS: McpSessionsResponse = {
	service: "maple-ai",
	totals: { sessions: 3, failingSessions: 1, users: 2, calls: 60, errors: 3 },
	activity: Arr.map(Arr.range(0, Num.decrement(BUCKETS)), (index) => ({
		bucket: bucketAt(index),
		sessions: index > 8 ? 2 : 0,
		users: index > 8 ? 1 : 0,
	})),
	toolCalls: 387,
	otherRequests: 98,
	withSession: 0,
	withUser: 95,
	inSession: 60,
	isUserActivityCut: false,
	sessions: [
		sessionItem("user:u_42:1761995520000", "user", "u_42", 40, 3),
		sessionItem("user:u_7:1761990000000", "user", "u_7", 12, 0),
		sessionItem("7f3c2a9e", "issued", null, 8, 0),
	],
	allClients: Arr.filter(CLIENTS, (entry) => entry.calls > 0),
}

/** Tool calls, none naming a user or a session: no sessions to list. */
export const NO_SESSIONS: McpSessionsResponse = {
	...SESSIONS,
	totals: { sessions: 0, failingSessions: 0, users: 0, calls: 0, errors: 0 },
	withUser: 0,
	inSession: 0,
	sessions: [],
}

/** No tool call in the window at all. */
export const QUIET_SESSIONS: McpSessionsResponse = { ...NO_SESSIONS, toolCalls: 0, otherRequests: 0 }

const request = (
	minute: number,
	method: string,
	tool: string | null,
	errorType: string | null,
	agentSessionId: string | null,
) => ({
	timeMs: at(12, minute),
	method,
	tool,
	requestId: `req-${minute}`,
	durationNs: Num.multiply(tool === null ? 2 : 140, MS),
	errorType,
	message: errorType === null ? null : 'relation "spans" does not exist',
	traceId: `trace${minute}abcdef0123456789abcdef01`,
	spanId: `span${minute}`,
	agentSessionId,
})

export const SESSION: McpSessionResponse = {
	service: "maple-ai",
	sessionId: "7f3c2a9e",
	source: "issued",
	user: null,
	userName: null,
	client: "Claude Code",
	kind: "agent",
	protocolVersion: "2025-06-18",
	requests: [
		request(2, "initialize", null, null, null),
		request(3, "tools/list", null, null, null),
		request(4, "tools/call", "run_sql", null, "as_1"),
		request(6, "tools/call", "run_sql", "tool_error", "as_1"),
		request(9, "tools/call", "get_trace", null, null),
	],
	isTruncated: false,
}

export const USER_SESSION: McpSessionResponse = {
	...SESSION,
	sessionId: "user:u_42:1761995520000",
	source: "user",
	user: "u_42",
	userName: "u_42@acme.dev",
	isTruncated: true,
}
