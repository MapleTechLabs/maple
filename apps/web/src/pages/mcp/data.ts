import type {
	McpErrorSeriesPoint,
	McpOverviewResponse,
	McpSeriesPoint,
	McpServerErrorItem,
	McpToolResponse,
} from "@maple/domain/http"
import { Number as Num, Array as Arr } from "effect"
import type {
	McpCallItem,
	McpClientItem,
	McpErrorGroupItem,
	McpMethodItem,
	McpToolItem,
} from "@maple/domain/http"
import type { ToolSeriesPoint } from "../../kit/tools/model"

// What the MCP hub reads, per server and per tool. Every field comes from the MCP semantic
// conventions (`mcp.method.name`, `gen_ai.tool.name`, `error.type`, `user_agent.original`).

export type McpToolRow = McpToolItem

export type McpClientRow = McpClientItem

export type McpMethodRow = typeof McpMethodItem.Type

export type McpFailureKind = Readonly<{
	label: string
	codes: ReadonlyArray<string>
	/** Exact `error.type` to filter traces by when the row represents a single error code. */
	errorType?: string | undefined
	/** Exact `error.type` values to match when the row aggregates multiple codes (e.g. JSON-RPC). */
	errorTypes?: ReadonlyArray<string> | undefined
	detail: string
	count: number
}>

export type McpCoverageRow = Readonly<{
	isPresent: boolean
	label: string
	attributes: ReadonlyArray<string>
	detail: string
}>

export type McpServerOverview = Readonly<{
	service: string
	protocolVersion: string
	transport: string
	firstSpanMs: number
	nowMs: number
	series: ReadonlyArray<ToolSeriesPoint>
	clientSeries: ReadonlyArray<ToolSeriesPoint>
	errorSeries: ReadonlyArray<McpErrorSeriesPoint>
	totals: Readonly<{
		calls: number
		errors: number
		statusErrors: number
		p50: number
		p90: number
		p95: number
	}>
	tools: ReadonlyArray<McpToolRow>
	clients: ReadonlyArray<McpClientRow>
	clientInfo: ReadonlyArray<Readonly<{ name: string; count: number; connects: number }>>
	clientInfoUnit: "connect" | "request"
	failures: ReadonlyArray<McpFailureKind>
	errorGroups: ReadonlyArray<McpServerErrorItem>
	methods: ReadonlyArray<McpMethodRow>
	coverage: ReadonlyArray<McpCoverageRow>
}>

/** One call in the Calls table; the table never reads the span id. */
export type McpCallRow = Omit<McpCallItem, "spanId">

export type McpErrorGroup = McpErrorGroupItem

export type McpToolDetail = Readonly<{
	tool: string
	calls: number
	errors: number
	clients: number
	firstCallMs: number
	lastCallMs: number
	series: ReadonlyArray<ToolSeriesPoint>
	clientSeries: ReadonlyArray<ToolSeriesPoint>
	errorGroups: ReadonlyArray<McpErrorGroup>
	/** The Calls table's three lists: the slowest calls, the failed ones, the latest. */
	slowest: ReadonlyArray<McpCallRow>
	failed: ReadonlyArray<McpCallRow>
	recent: ReadonlyArray<McpCallRow>
}>

// The hub's reads in the shapes the MCP views draw. Counts arrive raw; the words are here.

type Overview = McpOverviewResponse
type Tool = McpToolResponse

const plural = (count: number, one: string, many = `${one}s`) =>
	`${count.toLocaleString()} ${count === 1 ? one : many}`

const point = (row: McpSeriesPoint): ToolSeriesPoint => ({ ...row, sessions: 0 })

const JSON_RPC_CODE = /^-32\d{3}$/

/**
 * The failure panel: generic `tool_error` failures, named `error.type` reasons (such as
 * `rate_limited`, `forbidden`, `timeout`), and actual JSON-RPC server error codes (`-32xxx`).
 */
export const failureKinds = (failures: Overview["failures"]): ReadonlyArray<McpFailureKind> => {
	const toolErrors = Arr.filter(failures, (row) => row.errorType === "tool_error")
	const rpc = Arr.filter(failures, (row) => JSON_RPC_CODE.test(row.errorType))
	const named = Arr.filter(
		failures,
		(row) => row.errorType !== "tool_error" && !JSON_RPC_CODE.test(row.errorType),
	)
	const toolCount = Arr.reduce(toolErrors, 0, (sum, row) => Num.sum(sum, row.count))
	const rpcCount = Arr.reduce(rpc, 0, (sum, row) => Num.sum(sum, row.count))
	return [
		...Arr.map(named, (row): McpFailureKind => ({
			label: row.errorType,
			codes: [`error.type = ${row.errorType}`],
			errorType: row.errorType,
			detail: "Classified failure reason.",
			count: row.count,
		})),
		{
			label: "Tool errors",
			codes: ["error.type = tool_error"],
			errorType: "tool_error",
			detail: "The tool answered with isError: true.",
			count: toolCount,
		},
		{
			label: "JSON-RPC errors",
			codes: rpc.length === 0 ? ["-32603"] : Arr.map(rpc, (row) => row.errorType),
			...(rpc.length === 1 && rpc[0] !== undefined
				? { errorType: rpc[0].errorType }
				: rpc.length > 1
					? { errorTypes: Arr.map(rpc, (row) => row.errorType) }
					: undefined),
			detail: "The server failed to answer the request.",
			count: rpcCount,
		},
	]
}

export const coverageRows = (coverage: Overview["coverage"]): ReadonlyArray<McpCoverageRow> => {
	const calls = coverage.toolCalls
	const every = (count: number, what: string) =>
		count === calls ? `On every ${what}.` : `On ${count.toLocaleString()} of ${plural(calls, what)}.`
	return [
		{
			isPresent: calls > 0 && coverage.withToolName === calls,
			label: "Method and tool",
			attributes: ["mcp.method.name", "gen_ai.tool.name"],
			detail: every(coverage.withToolName, "tool call"),
		},
		{
			isPresent: coverage.toolErrors > 0,
			label: "Tool failures",
			attributes: ["error.type"],
			detail:
				coverage.toolErrors === 0
					? "No failed calls in this window, so this can't be checked yet"
					: `${plural(coverage.toolErrors, "failed call")} in this window`,
		},
		{
			isPresent: calls > 0 && coverage.withUserAgent === calls,
			label: "Client per call",
			attributes: ["user_agent.original", "vercel.rpc.client.name"],
			detail: every(coverage.withUserAgent, "tool call"),
		},
		{
			isPresent: coverage.protocolVersion !== "",
			label: "Protocol",
			attributes: ["mcp.protocol.version", "network.transport"],
			detail:
				coverage.protocolVersion === ""
					? "Not sent."
					: `${coverage.protocolVersion}${coverage.transport === "" ? "" : ` over ${coverage.transport}`}.`,
		},
		{
			isPresent: coverage.withUser > 0,
			label: "Users",
			attributes: ["user.id"],
			detail:
				coverage.withUser > 0
					? every(coverage.withUser, "tool call")
					: "Not sent: calls can't be counted or grouped by who made them.",
		},
		{
			isPresent: coverage.withSession > 0,
			label: "Sessions",
			attributes: ["mcp.session.id"],
			detail:
				coverage.withSession > 0
					? every(coverage.withSession, "tool call")
					: coverage.withUser > 0
						? "Not sent: sessions are built from each user's calls instead."
						: "Only older, stateful servers have one: send user.id above for sessions.",
		},
		{
			isPresent: coverage.withCallerTrace > 0,
			label: "Caller's trace",
			attributes: ["params._meta.traceparent"],
			detail: `${coverage.withCallerTrace.toLocaleString()} of ${plural(calls, "call")} join an agent's trace.`,
		},
		{
			isPresent: coverage.errorsWithMessage > 0,
			label: "Why a tool failed",
			attributes: ["error.message", "exception"],
			detail:
				coverage.errorsWithMessage > 0
					? `${coverage.errorsWithMessage.toLocaleString()} of ${plural(coverage.toolErrors, "failed call")} say why.`
					: "Tool errors carry no message, so failures can't be grouped by cause.",
		},
	]
}

/** What the clientInfo counts are: handshakes while every one came on `initialize`, else requests. */
export const clientInfoUnit = (
	entries: ReadonlyArray<Readonly<{ count: number; connects: number }>>,
): "connect" | "request" =>
	Arr.every(entries, (entry) => entry.count === entry.connects) ? "connect" : "request"

export const overviewOf = (response: Overview, nowMs: number): McpServerOverview => ({
	service: response.service,
	protocolVersion: response.protocolVersion,
	transport: response.transport === "tcp" ? "HTTP" : response.transport,
	firstSpanMs: response.firstSpanMs,
	nowMs,
	series: Arr.map(response.series, point),
	clientSeries: Arr.map(response.clientSeries, point),
	errorSeries: response.errorSeries,
	totals: response.totals,
	tools: response.tools,
	clients: response.clients,
	clientInfo: response.clientInfo,
	clientInfoUnit: clientInfoUnit(response.clientInfo),
	failures: failureKinds(response.failures),
	errorGroups: response.errorGroups,
	methods: response.methods,
	coverage: coverageRows(response.coverage),
})

export const toolOf = (response: Tool): McpToolDetail => ({
	tool: response.tool,
	calls: response.calls,
	errors: response.errors,
	clients: response.clients,
	firstCallMs: response.firstCallMs,
	lastCallMs: response.lastCallMs,
	series: Arr.map(response.series, point),
	clientSeries: Arr.map(response.clientSeries, point),
	errorGroups: response.errorGroups,
	slowest: response.slowest,
	failed: response.failed,
	recent: response.recent,
})

export type McpSessionsScreen = "quiet" | "noSessions" | "list"

/** What the Sessions tab shows: any session lists, even one of only protocol requests. */
export const sessionsScreen = (
	response: Readonly<{
		totals: Readonly<{ sessions: number }>
		toolCalls: number
		withSession: number
		withUser: number
	}>,
): McpSessionsScreen =>
	response.totals.sessions > 0
		? "list"
		: response.toolCalls === 0
			? "quiet"
			: response.withSession === 0 && response.withUser === 0
				? "noSessions"
				: "list"
