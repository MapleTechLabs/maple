import {
	McpOverviewResponse,
	McpServersResponse,
	McpSessionResponse,
	McpSessionsResponse,
	McpToolResponse,
	type McpCallItem,
	type McpClientItem,
	type McpOverviewRequest,
	type McpSeriesPoint,
	type McpSessionItem,
	type McpServersRequest,
	type McpSessionRequest,
	type McpSessionRequestItem,
	type McpSessionsRequest,
	type McpToolRequest,
	type TenantContext,
} from "@maple/domain/http"
import { MCP_CLIENT_KINDS, UNKNOWN_MCP_CLIENT } from "@maple/domain/mcp-clients"
import {
	Number as Num,
	Array as Arr,
	DateTime,
	Effect,
	Option,
	Order,
	pipe,
	Record as Rec,
	String as Str,
} from "effect"
import { CH, formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import * as Integrations from "@maple/query-engine-integrations"
import { timestampMs } from "@maple/backend-platform/time"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"

// The MCP hub's reads: each page is one request fanning out, in parallel, to `ch/queries/mcp.ts`.

type Window = Readonly<{ startTime: string; endTime: string; bucketSeconds: number }>

const TOOLS_CALL = "tools/call"
/** Warehouse reads one page request runs at once; the rest queue behind them. */
const MCP_READ_CONCURRENCY = 4
/** A window never draws more buckets than this; a finer request is widened. */
const MAX_BUCKETS = 500

/** Epoch ms of a warehouse DateTime, `0` for the empty aggregate over no rows. */
const toMs = (value: DateTime.Utc): number => Num.ReducerMax.combine(0, DateTime.toEpochMillis(value))

/** The request's window with its bucket widened to at most {@link MAX_BUCKETS}, minute-aligned. */
const windowOf = (payload: Window): Window => {
	const span = Num.divideUnsafe(
		Num.subtract(parseWarehouseDateTime(payload.endTime), parseWarehouseDateTime(payload.startTime)),
		1000,
	)
	const floor = Num.multiply(
		Math.ceil(Num.divideUnsafe(Num.divideUnsafe(Num.ReducerMax.combine(0, span), MAX_BUCKETS), 60)),
		60,
	)
	return {
		startTime: payload.startTime,
		endTime: payload.endTime,
		bucketSeconds: Num.ReducerMax.combine(payload.bucketSeconds, floor),
	}
}

/** The window's buckets, epoch-aligned like `toStartOfInterval`. */
const bucketsOf = (window: Window): ReadonlyArray<number> => {
	const step = Num.multiply(window.bucketSeconds, 1000)
	const first = Num.multiply(
		Math.floor(Num.divideUnsafe(parseWarehouseDateTime(window.startTime), step)),
		step,
	)
	const end = parseWarehouseDateTime(window.endTime)
	return Array.from(
		{
			length: Num.ReducerMax.combine(
				0,
				Num.increment(Math.floor(Num.divideUnsafe(Num.subtract(end, first), step))),
			),
		},
		(_, i) => Num.sum(first, Num.multiply(i, step)),
	)
}

const sumBy = <A>(rows: ReadonlyArray<A>, read: (row: A) => number) =>
	Arr.reduce(rows, 0, (total, row) => Num.sum(total, read(row)))

type MergedRow = Readonly<{
	bucket: string
	calls: number
	errors: number
	p50: number
	p90: number
	p95: number
}>

/** The merged series over every bucket, zeros where nothing ran. */
const mergedSeries = (
	buckets: ReadonlyArray<number>,
	rows: ReadonlyArray<MergedRow>,
): ReadonlyArray<McpSeriesPoint> => {
	const byBucket = new Map(Arr.map(rows, (row) => [timestampMs(row.bucket), row]))
	return Arr.map(buckets, (bucket) => {
		const row = byBucket.get(bucket)
		return {
			bucket,
			seriesKey: "all",
			calls: row?.calls ?? 0,
			errors: row?.errors ?? 0,
			p50: row?.p50 ?? 0,
			p90: row?.p90 ?? 0,
			p95: row?.p95 ?? 0,
		}
	})
}

/** Calls and errors per key over every bucket, zeros where nothing ran. */
const splitSeries = (
	buckets: ReadonlyArray<number>,
	rows: ReadonlyArray<Readonly<{ bucket: string; key: string; calls: number; errors: number }>>,
): ReadonlyArray<McpSeriesPoint> =>
	Arr.flatMap(Rec.toEntries(Arr.groupBy(rows, (row) => row.key)), ([seriesKey, keyed]) => {
		const byBucket = new Map(Arr.map(keyed, (row) => [timestampMs(row.bucket), row]))
		return Arr.map(buckets, (bucket) => ({
			bucket,
			seriesKey,
			calls: byBucket.get(bucket)?.calls ?? 0,
			errors: byBucket.get(bucket)?.errors ?? 0,
			p50: 0,
			p90: 0,
			p95: 0,
		}))
	})

type ClientReach = Readonly<{
	client: string
	kind: string
	calls: number
	errors: number
	connects: number
	sources: number
	lastSeen: DateTime.Utc
}>

const kindOf = (value: string) =>
	Option.getOrElse(
		Arr.findFirst(MCP_CLIENT_KINDS, (kind) => kind === value),
		(): "unknown" => "unknown",
	)

/**
 * The reach rows the overview may list as connect-only: under the client and kind selection, and
 * none under a tool search or failing-only, which tool calls alone can match.
 */
export const quietClientsFor = (
	reach: ReadonlyArray<ClientReach>,
	selection: Readonly<{ client?: string; kind?: string; search?: string; failingOnly?: boolean }>,
): ReadonlyArray<ClientReach> =>
	selection.search !== undefined || selection.failingOnly === true
		? []
		: Arr.filter(
				reach,
				(row) =>
					(selection.client === undefined || row.client === selection.client) &&
					(selection.kind === undefined || row.kind === selection.kind),
			)

/**
 * Tool-call clients with their reach. `quiet` also lists the clients that connected but called
 * no tool, after the callers. A quiet row made no tool call and at least one connect, so a caller
 * past the calls read's limit, or a client that only listed tools, stays out.
 */
export const clientItems = (
	rows: ReadonlyArray<
		Readonly<{ client: string; kind: string; calls: number; errors: number; p50?: number; p95?: number }>
	>,
	reach: ReadonlyArray<ClientReach> = [],
	quiet: ReadonlyArray<ClientReach> = [],
): ReadonlyArray<McpClientItem> => {
	const reachOf = new Map(Arr.map(reach, (row) => [row.client, row]))
	const callers = new Set(Arr.map(rows, (row) => row.client))
	return [
		...Arr.map(rows, (row) => {
			const seen = reachOf.get(row.client)
			return {
				name: row.client,
				kind: kindOf(row.kind),
				calls: row.calls,
				errors: row.errors,
				p50: row.p50 ?? 0,
				p95: row.p95 ?? 0,
				connects: seen?.connects ?? 0,
				sources: seen?.sources ?? 0,
				lastSeenMs: seen === undefined ? 0 : toMs(seen.lastSeen),
			}
		}),
		...Arr.map(
			Arr.filter(quiet, (row) => row.calls === 0 && row.connects > 0 && !callers.has(row.client)),
			(row) => ({
				name: row.client,
				kind: kindOf(row.kind),
				calls: 0,
				errors: 0,
				p50: 0,
				p95: 0,
				connects: row.connects,
				sources: row.sources,
				lastSeenMs: toMs(row.lastSeen),
			}),
		),
	]
}

export const readMcpServers = Effect.fn("McpReads.servers")(function* (
	tenant: TenantContext,
	payload: McpServersRequest,
) {
	const warehouse = yield* WarehouseQueryService
	yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
	const window = windowOf(payload)
	const params = { orgId: tenant.orgId, ...window }
	const services = yield* warehouse.compiledQuery(tenant, CH.compile(CH.mcpServicesQuery(), params), {
		profile: "list",
		context: "mcpServices",
	})
	const names = Arr.map(
		Arr.filter(services, (row) => row.serverSpans > 0),
		(row) => row.service,
	)
	yield* Effect.annotateCurrentSpan({ "maple.mcp.servers": names.length })
	if (names.length === 0) return new McpServersResponse({ servers: [] })
	const [stats, sparks, clients] = yield* Effect.all(
		[
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpServerStatsQuery(names), params), {
				profile: "aggregation",
				context: "mcpServerStats",
			}),
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpServerSparkQuery(names), params), {
				profile: "aggregation",
				context: "mcpServerSpark",
			}),
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpServerClientsQuery(names), params), {
				profile: "aggregation",
				context: "mcpServerClients",
			}),
		],
		{ concurrency: MCP_READ_CONCURRENCY },
	)
	const buckets = bucketsOf(window)
	const servers = Arr.map(
		Arr.filter(stats, (row) => row.calls > 0),
		(row) => {
			const spark = new Map(
				Arr.map(
					Arr.filter(sparks, (entry) => entry.service === row.service),
					(entry) => [timestampMs(entry.bucket), entry.calls],
				),
			)
			const top = Arr.reduce<(typeof clients)[number], Readonly<{ client: string; calls: number }>>(
				Arr.filter(clients, (entry) => entry.service === row.service),
				{ client: "", calls: 0 },
				(best, entry) => (entry.calls > best.calls ? entry : best),
			)
			return {
				service: row.service,
				protocolVersion: row.protocolVersion,
				calls: row.calls,
				errors: row.errors,
				p95: row.p95,
				tools: row.tools,
				topClient: top.client,
				topClientShare: Num.divideUnsafe(top.calls, row.calls),
				lastCallMs: toMs(row.lastCall),
				spark: Arr.map(buckets, (bucket) => spark.get(bucket) ?? 0),
			}
		},
	).sort((a, b) => Num.subtract(b.calls, a.calls))
	return new McpServersResponse({ servers })
})

export const readMcpOverview = Effect.fn("McpReads.overview")(function* (
	tenant: TenantContext,
	payload: McpOverviewRequest,
) {
	const warehouse = yield* WarehouseQueryService
	yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "maple.mcp.service": payload.service })
	const window = windowOf(payload)
	const params = { orgId: tenant.orgId, serviceName: payload.service, ...window }
	const filter: CH.McpCallFilter = {
		...Option.match(Option.fromUndefinedOr(payload.search), {
			onNone: () => undefined,
			onSome: (search) => ({ search }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.client), {
			onNone: () => undefined,
			onSome: (client) => ({ client }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.kind), {
			onNone: () => undefined,
			onSome: (kind) => ({ kind }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.failingOnly), {
			onNone: () => undefined,
			onSome: (failingOnly) => ({ failingOnly }),
		}),
	}
	const aggregate = { profile: "aggregation" } as const
	const [
		summary,
		clientInfo,
		methods,
		allClients,
		clients,
		totals,
		series,
		toolSeries,
		clientSeries,
		errorSeriesRows,
		tools,
		toolErrors,
		allTotals,
		firstSeen,
		reach,
	] = yield* Effect.all(
		[
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpSpanSummaryQuery(), params), {
				...aggregate,
				context: "mcpSpanSummary",
			}),
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpClientInfoQuery(), params), {
				...aggregate,
				context: "mcpClientInfo",
			}),
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpMethodsQuery(), params), {
				...aggregate,
				context: "mcpMethods",
			}),
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpClientsQuery(), params), {
				...aggregate,
				context: "mcpAllClients",
			}),
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpClientsQuery(filter), params), {
				...aggregate,
				context: "mcpClients",
			}),
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpCallTotalsQuery(filter), params), {
				...aggregate,
				context: "mcpCallTotals",
			}),
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpCallSeriesQuery(filter), params), {
				...aggregate,
				context: "mcpCallSeries",
			}),
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpCallSplitSeriesQuery("tool", filter), params), {
				...aggregate,
				context: "mcpToolSeries",
			}),
			warehouse.compiledQuery(
				tenant,
				CH.compile(CH.mcpCallSplitSeriesQuery("client", filter), params),
				{
					...aggregate,
					context: "mcpClientSeries",
				},
			),
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpErrorSeriesQuery(filter), params), {
				...aggregate,
				context: "mcpErrorSeries",
			}),
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpToolStatsQuery(filter), params), {
				...aggregate,
				context: "mcpToolStats",
			}),
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpToolErrorsQuery(filter), params), {
				...aggregate,
				context: "mcpToolErrors",
			}),
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpCallTotalsQuery(), params), {
				...aggregate,
				context: "mcpAllTotals",
			}),
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpFirstSeenQuery(), params), {
				profile: "list",
				context: "mcpFirstSeen",
			}),
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpClientReachQuery(), params), {
				...aggregate,
				context: "mcpClientReach",
			}),
		],
		{ concurrency: MCP_READ_CONCURRENCY },
	)
	// A tool search or failing-only selection matches tool calls alone, so it hides quiet clients.
	const quiet = quietClientsFor(reach, payload)
	const buckets = bucketsOf(window)
	const sparks = Arr.groupBy(toolSeries, (row) => row.key)
	const calls = Arr.filter(summary, (row) => row.method === TOOLS_CALL)
	const failedCalls = Arr.filter(calls, (row) => row.errorType !== "")
	const firstSpans = Arr.filter(
		Arr.map(summary, (row) => toMs(row.firstSpan)),
		(ms) => ms > 0,
	)
	const firstInWindow = firstSpans.length === 0 ? 0 : Num.ReducerMin.combineAll(firstSpans)
	// The rollup knows calls before the window; within it, the window's own first span is exact.
	const firstHour = toMs(firstSeen[0]?.firstHour ?? DateTime.makeUnsafe(0))
	const firstSpanMs =
		firstHour > 0 && firstHour < parseWarehouseDateTime(window.startTime) ? firstHour : firstInWindow
	// Rows arrive most frequent first, so a tool's first row is its top error.
	const topErrors = new Map<string, string>()
	Arr.forEach(toolErrors, (row) => {
		if (!topErrors.has(row.tool)) topErrors.set(row.tool, row.errorType)
	})
	const protocolVersion = Option.getOrElse(
		Option.map(
			Arr.findFirst(summary, (row) => row.protocolVersion !== ""),
			(row) => row.protocolVersion,
		),
		() => "",
	)
	const transport = Option.getOrElse(
		Option.map(
			Arr.findFirst(summary, (row) => row.transport !== ""),
			(row) => row.transport,
		),
		() => "",
	)
	const failures = Arr.groupBy(toolErrors, (row) => row.errorType)
	const total = totals[0]
	return new McpOverviewResponse({
		service: payload.service,
		protocolVersion,
		transport,
		firstSpanMs,
		toolCount: allTotals[0]?.tools ?? 0,
		series: mergedSeries(buckets, series),
		clientSeries: splitSeries(buckets, clientSeries),
		errorSeries: Arr.map(errorSeriesRows, (row) => ({
			bucket: timestampMs(row.bucket),
			errorType: row.errorType,
			count: row.count,
		})),
		totals: {
			calls: total?.calls ?? 0,
			errors: total?.errors ?? 0,
			statusErrors: total?.statusErrors ?? 0,
			p50: total?.p50 ?? 0,
			p90: total?.p90 ?? 0,
			p95: total?.p95 ?? 0,
		},
		tools: Arr.map(tools, (row) => {
			const spark = new Map(
				Arr.map(sparks[row.tool] ?? [], (entry) => [timestampMs(entry.bucket), entry.calls]),
			)
			return {
				tool: row.tool,
				calls: row.calls,
				errors: row.errors,
				p50: row.p50,
				p90: row.p90,
				p95: row.p95,
				topError: topErrors.get(row.tool) ?? null,
				lastCallMs: toMs(row.lastCall),
				spark: Arr.map(buckets, (bucket) => spark.get(bucket) ?? 0),
			}
		}),
		clients: clientItems(clients, reach, quiet),
		allClients: clientItems(allClients, reach),
		clientInfo,
		failures: Arr.map(Rec.toEntries(failures), ([errorType, rows]) => ({
			errorType,
			count: sumBy(rows, (row) => row.count),
		})).sort((a, b) => Num.subtract(b.count, a.count)),
		errorGroups: Arr.map(Arr.take(toolErrors, 50), (row) => ({
			tool: row.tool === "" ? null : row.tool,
			errorType: row.errorType,
			count: row.count,
			clients: row.clients,
			lastSeenMs: toMs(row.lastSeen),
		})),
		methods: Arr.map(methods, (row) => ({
			method: row.method,
			calls: row.calls,
			p50: row.p50,
			p95: row.p95,
		})),
		coverage: {
			toolCalls: sumBy(calls, (row) => row.spans),
			withToolName: sumBy(calls, (row) => row.withToolName),
			withUserAgent: sumBy(calls, (row) => row.withUserAgent),
			toolErrors: sumBy(failedCalls, (row) => row.spans),
			errorsWithMessage: sumBy(failedCalls, (row) => row.withMessage),
			withSession: sumBy(calls, (row) => row.withSession),
			withUser: sumBy(calls, (row) => row.withUser),
			withCallerTrace: sumBy(calls, (row) => row.withCallerTrace),
			protocolVersion,
			transport,
		},
	})
})

export const readMcpTool = Effect.fn("McpReads.tool")(function* (
	tenant: TenantContext,
	payload: McpToolRequest,
) {
	const warehouse = yield* WarehouseQueryService
	yield* Effect.annotateCurrentSpan({
		orgId: tenant.orgId,
		"maple.mcp.service": payload.service,
		"maple.mcp.tool": payload.tool,
	})
	const window = windowOf(payload)
	const params = { orgId: tenant.orgId, serviceName: payload.service, ...window }
	const filter: CH.McpCallFilter = {
		tool: payload.tool,
		...Option.match(Option.fromUndefinedOr(payload.client), {
			onNone: () => undefined,
			onSome: (client) => ({ client }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.kind), {
			onNone: () => undefined,
			onSome: (kind) => ({ kind }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.failingOnly), {
			onNone: () => undefined,
			onSome: (failingOnly) => ({ failingOnly }),
		}),
	}
	const aggregate = { profile: "aggregation" } as const
	const list = (order: CH.McpCallOrder) =>
		warehouse.compiledQuery(tenant, CH.compile(CH.mcpCallListQuery(order, filter), params), {
			profile: "list",
			context: `mcpCalls.${order}`,
		})
	const [allClients, clients, totals, series, clientSeries, groups, slowest, failed, recent] =
		yield* Effect.all(
			[
				warehouse.compiledQuery(
					tenant,
					CH.compile(CH.mcpClientsQuery({ tool: payload.tool }), params),
					{
						...aggregate,
						context: "mcpToolAllClients",
					},
				),
				warehouse.compiledQuery(tenant, CH.compile(CH.mcpClientsQuery(filter), params), {
					...aggregate,
					context: "mcpToolClients",
				}),
				warehouse.compiledQuery(tenant, CH.compile(CH.mcpCallTotalsQuery(filter), params), {
					...aggregate,
					context: "mcpToolTotals",
				}),
				warehouse.compiledQuery(tenant, CH.compile(CH.mcpCallSeriesQuery(filter), params), {
					...aggregate,
					context: "mcpToolCallSeries",
				}),
				warehouse.compiledQuery(
					tenant,
					CH.compile(CH.mcpCallSplitSeriesQuery("client", filter), params),
					{
						...aggregate,
						context: "mcpToolClientSeries",
					},
				),
				warehouse.compiledQuery(tenant, CH.compile(CH.mcpErrorGroupsQuery(filter), params), {
					...aggregate,
					context: "mcpErrorGroups",
				}),
				list("slowest"),
				list("failed"),
				list("recent"),
			],
			{ concurrency: MCP_READ_CONCURRENCY },
		)
	// The trends read only the groups the panel lists.
	const trend =
		groups.length === 0
			? []
			: yield* warehouse.compiledQuery(
					tenant,
					CH.compile(
						CH.mcpErrorTrendQuery(
							filter,
							Arr.map(groups, (group) => group.message),
						),
						params,
					),
					{ ...aggregate, context: "mcpErrorTrend" },
				)
	const buckets = bucketsOf(window)
	const callItem = (row: (typeof slowest)[number]): McpCallItem => ({
		timeMs: toMs(row.timestamp),
		client: row.client,
		requestId: row.requestId,
		durationNs: row.duration,
		errorType: row.errorType === "" ? null : row.errorType,
		traceId: row.traceId,
		spanId: row.spanId,
	})
	const total = totals[0]
	const hasCalls = total !== undefined && total.calls > 0
	return new McpToolResponse({
		service: payload.service,
		tool: payload.tool,
		calls: total?.calls ?? 0,
		errors: total?.errors ?? 0,
		clients: clients.length,
		firstCallMs: hasCalls ? toMs(total.firstCall) : 0,
		lastCallMs: hasCalls ? toMs(total.lastCall) : 0,
		series: mergedSeries(buckets, series),
		clientSeries: splitSeries(buckets, clientSeries),
		allClients: clientItems(allClients),
		errorGroups: Arr.map(groups, (group) => {
			const counts = new Map(
				Arr.map(
					Arr.filter(
						trend,
						(row) => row.errorType === group.errorType && row.message === group.message,
					),
					(row) => [timestampMs(row.bucket), row.count],
				),
			)
			return {
				errorType: group.errorType,
				message: group.message === "" ? null : group.message,
				count: group.count,
				clients: group.clients,
				lastSeenMs: toMs(group.lastSeen),
				trend: Arr.map(buckets, (bucket) => counts.get(bucket) ?? 0),
			}
		}),
		slowest: Arr.map(slowest, callItem),
		failed: Arr.map(failed, callItem),
		recent: Arr.map(recent, callItem),
	})
})

const SESSION_LIST_LIMIT = 200
/** Requests the session page reads at most; one more tells it the session was cut. */
const SESSION_REQUEST_LIMIT = 1_000
/** (user, client, minute) rows the list reads at most to build user sessions. */
const USER_ACTIVITY_LIMIT = 50_000
/** An agent turn can start this long before its first MCP call, and only its first spans may name the session. */
const AGENT_TURN_LEAD_MS = 3_600_000
/** How far past its start a user session's page looks for the rest of it. */
const USER_SESSION_LOOKAHEAD_MS = 86_400_000
/** A user's stateless requests from one client this far apart start a new session. */
export const USER_SESSION_GAP_MS = Num.multiply(30, 60_000)

const USER_SESSION_PREFIX = "user:"
/**
 * The latest key start a page can read: a day before 9999-12-31T23:59:59.999Z, the last instant a
 * four-digit-year warehouse time holds, so the start and its lookahead both format.
 */
const LATEST_KEY_START_MS = Num.subtract(253_402_300_799_999, USER_SESSION_LOOKAHEAD_MS)

/** base64url: no `/`, `:` or `%`, which the key's separator and the route path would trip on. */
const toKeyPart = (value: string): string =>
	pipe(
		btoa(
			Arr.join(
				Array.from(new TextEncoder().encode(value), (byte) => String.fromCharCode(byte)),
				"",
			),
		),
		Str.replace(/\+/g, "-"),
		Str.replace(/\//g, "_"),
		Str.replace(/=+$/, ""),
	)

const fromKeyPart = Option.liftThrowable((part: string): string =>
	new TextDecoder("utf-8", { fatal: true }).decode(
		Uint8Array.from(atob(pipe(part, Str.replace(/-/g, "+"), Str.replace(/_/g, "/"))), (char) =>
			Option.getOrElse(Str.charCodeAt(0)(char), () => 0),
		),
	),
)

/** A user session's key: its first request, its client and its user, so its page can find it again. */
export const userSessionKey = (startMs: number, client: string, user: string): string =>
	`${USER_SESSION_PREFIX}${startMs}:${toKeyPart(client)}:${toKeyPart(user)}`

/** The parts of a user session's key; `undefined` for anything else, an issued session's id included. */
export const parseUserSessionKey = (
	key: string,
): Readonly<{ startMs: number; client: string; user: string }> | undefined => {
	if (!Str.startsWith(USER_SESSION_PREFIX)(key)) return undefined
	const parts = Str.split(Str.slice(USER_SESSION_PREFIX.length)(key), ":")
	const [start, client = "", user = ""] = parts
	const startMs = Number(start)
	// A start a date can hold: past it the warehouse time it formats to would throw.
	if (
		parts.length !== 3 ||
		!/^\d+$/.test(start) ||
		startMs > LATEST_KEY_START_MS ||
		client === "" ||
		user === ""
	)
		return undefined
	return Option.match(Option.all([fromKeyPart(client), fromKeyPart(user)]), {
		onNone: () => undefined,
		onSome: ([clientName, userId]) =>
			clientName === "" || userId === "" ? undefined : { startMs, client: clientName, user: userId },
	})
}

type ActivityRow = Readonly<{
	user: string
	client: string
	kind: string
	userName: string
	requests: number
	calls: number
	errors: number
	tools: ReadonlyArray<string | null>
	firstSeen: DateTime.Utc
	lastSeen: DateTime.Utc
}>

type UserSession = McpSessionItem & Readonly<{ user: string }>

const activityOrder = Order.combineAll<ActivityRow>([
	(a, b) => Str.localeCompare(b.user)(a.user),
	(a, b) => Str.localeCompare(b.client)(a.client),
	Order.mapInput(Order.Number, (row: ActivityRow) => toMs(row.firstSeen)),
])

/**
 * A stateless server's sessions: each user's minutes from one client, in order, split where the
 * user went quiet for `gapMs`.
 */
export const stitchUserSessions = (
	rows: ReadonlyArray<ActivityRow>,
	gapMs: number = USER_SESSION_GAP_MS,
): ReadonlyArray<UserSession> =>
	Arr.map(
		Arr.reduce<ActivityRow, Array<UserSession & { readonly toolSet: ReadonlySet<string> }>>(
			Arr.sort(rows, activityOrder),
			[],
			(sessions, row) => {
				const firstMs = toMs(row.firstSeen)
				const lastMs = toMs(row.lastSeen)
				const tools = Arr.filter(row.tools, (tool): tool is string => tool !== null)
				const open = sessions.at(-1)
				if (
					open !== undefined &&
					open.user === row.user &&
					open.client === row.client &&
					Num.subtract(firstMs, open.lastSeenMs) < gapMs
				) {
					const toolSet = new Set([...open.toolSet, ...tools])
					sessions[Num.decrement(sessions.length)] = {
						...open,
						userName: open.userName ?? (row.userName === "" ? null : row.userName),
						requests: Num.sum(open.requests, row.requests),
						calls: Num.sum(open.calls, row.calls),
						errors: Num.sum(open.errors, row.errors),
						tools: toolSet.size,
						toolSet,
						lastSeenMs: Num.ReducerMax.combine(open.lastSeenMs, lastMs),
					}
					return sessions
				}
				const toolSet = new Set(tools)
				sessions.push({
					sessionId: userSessionKey(firstMs, row.client, row.user),
					source: "user",
					user: row.user,
					userName: row.userName === "" ? null : row.userName,
					client: row.client,
					kind: kindOf(row.kind),
					requests: row.requests,
					calls: row.calls,
					errors: row.errors,
					tools: toolSet.size,
					toolSet,
					firstSeenMs: firstMs,
					lastSeenMs: lastMs,
				})
				return sessions
			},
		),
		({ toolSet: _toolSet, ...session }) => session,
	)

type IssuedRow = Readonly<{
	sessionId: string
	client: string
	kind: string
	user: string
	userName: string
	requests: number
	calls: number
	errors: number
	tools: number
	firstSeen: DateTime.Utc
	lastSeen: DateTime.Utc
}>

/** A session the server issued (`mcp.session.id`), as the lists show it. */
export const issuedSession = (row: IssuedRow): McpSessionItem => ({
	sessionId: row.sessionId,
	source: "issued",
	user: row.user === "" ? null : row.user,
	userName: row.userName === "" ? null : row.userName,
	client: row.client === "" ? UNKNOWN_MCP_CLIENT : row.client,
	kind: kindOf(row.kind),
	requests: row.requests,
	calls: row.calls,
	errors: row.errors,
	tools: row.tools,
	firstSeenMs: toMs(row.firstSeen),
	lastSeenMs: toMs(row.lastSeen),
})

/** Session rows each listed MCP server contributes to one user's stitched read (a per-server cap). */
const ONE_USER_ACTIVITY_LIMIT = 5_000

export type ServerUserSession = McpSessionItem & Readonly<{ service: string }>

/**
 * One user's sessions on the listed MCP servers in one query pair: issued, and stitched per
 * (service, user, client) from stateless requests, so each id opens on its server's session page.
 */
export const readUserMcpSessions = Effect.fn("McpReads.userSessions")(function* (
	tenant: TenantContext,
	window: Readonly<{ startTime: string; endTime: string }>,
	selection: Readonly<{
		services: ReadonlyArray<string>
		user: string
		namespaces: ReadonlyArray<string>
		limit: number
	}>,
) {
	if (selection.services.length === 0) return []
	const warehouse = yield* WarehouseQueryService
	const params = { orgId: tenant.orgId, ...window }
	const filter: CH.McpSessionFilter = { user: selection.user, namespaces: selection.namespaces }
	const [issued, activityRows] = yield* Effect.all(
		[
			warehouse.compiledQuery(
				tenant,
				CH.compile(
					CH.mcpServersSessionListQuery(selection.services, filter, selection.limit),
					params,
				),
				{ profile: "list", context: "userMcpSessionList" },
			),
			warehouse.compiledQuery(
				tenant,
				CH.compile(
					CH.mcpServersUserActivityQuery(selection.services, filter, ONE_USER_ACTIVITY_LIMIT),
					params,
				),
				{ profile: "list", context: "userMcpActivity" },
			),
		],
		{ concurrency: 2 },
	)
	const byService = Arr.groupBy(activityRows, (row) => row.service)
	const stitched = Arr.flatMap(Rec.toEntries(byService), ([service, rows]) =>
		Arr.map(stitchUserSessions(rows), (session): ServerUserSession => ({ ...session, service })),
	)
	return Arr.take(
		Arr.sort(
			[
				...Arr.map(issued, (row): ServerUserSession => ({
					...issuedSession(row),
					service: row.service,
				})),
				...stitched,
			],
			Order.flip(Order.mapInput(Order.Number, (session: ServerUserSession) => session.lastSeenMs)),
		),
		selection.limit,
	)
})

export const readMcpSessions = Effect.fn("McpReads.sessions")(function* (
	tenant: TenantContext,
	payload: McpSessionsRequest,
) {
	const warehouse = yield* WarehouseQueryService
	yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "maple.mcp.service": payload.service })
	const window = windowOf(payload)
	const params = { orgId: tenant.orgId, serviceName: payload.service, ...window }
	const selection: CH.McpSessionFilter = {
		...Option.match(Option.fromUndefinedOr(payload.client), {
			onNone: () => undefined,
			onSome: (client) => ({ client }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.kind), {
			onNone: () => undefined,
			onSome: (kind) => ({ kind }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.search), {
			onNone: () => undefined,
			onSome: (search) => ({ search }),
		}),
	}
	const aggregate = { profile: "aggregation" } as const
	const [summary, allClients, totals, issued, activityRows, activity] = yield* Effect.all(
		[
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpSpanSummaryQuery(), params), {
				...aggregate,
				context: "mcpSessionCoverage",
			}),
			// Every MCP request, not only tool calls: a session can hold just initialize and tools/list.
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpClientReachQuery(), params), {
				...aggregate,
				context: "mcpSessionClients",
			}),
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpSessionTotalsQuery(selection), params), {
				...aggregate,
				context: "mcpSessionTotals",
			}),
			warehouse.compiledQuery(
				tenant,
				CH.compile(
					CH.mcpSessionListQuery(
						{
							...selection,
							...Option.match(Option.fromUndefinedOr(payload.failingOnly), {
								onNone: () => undefined,
								onSome: (failingOnly) => ({ failingOnly }),
							}),
						},
						SESSION_LIST_LIMIT,
					),
					params,
				),
				{ ...aggregate, context: "mcpSessionList" },
			),
			warehouse.compiledQuery(
				tenant,
				CH.compile(CH.mcpUserActivityQuery(selection, Num.increment(USER_ACTIVITY_LIMIT)), params),
				{ ...aggregate, context: "mcpUserActivity" },
			),
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpSessionActivityQuery(selection), params), {
				...aggregate,
				context: "mcpSessionActivity",
			}),
		],
		{ concurrency: MCP_READ_CONCURRENCY },
	)
	// One row past the limit says the read was cut; it is never stitched.
	const userSessions = stitchUserSessions(activityRows.slice(0, USER_ACTIVITY_LIMIT))
	const failingUserSessions = Arr.filter(userSessions, (session) => session.errors > 0)
	const calls = Arr.filter(summary, (row) => row.method === TOOLS_CALL)
	const total = totals[0]
	const sessions = [
		...Arr.map(issued, issuedSession),
		...(payload.failingOnly === true ? failingUserSessions : userSessions),
	]
		.sort((a, b) => Num.subtract(b.lastSeenMs, a.lastSeenMs))
		.slice(0, SESSION_LIST_LIMIT)
	const activeBy = new Map(Arr.map(activity, (row) => [timestampMs(row.bucket), row]))
	yield* Effect.annotateCurrentSpan({
		"maple.mcp.sessions": Num.sum(total?.sessions ?? 0, userSessions.length),
		"maple.mcp.user_sessions": userSessions.length,
		"maple.mcp.user_activity_rows": activityRows.length,
	})
	const isUserActivityCut = activityRows.length > USER_ACTIVITY_LIMIT
	return new McpSessionsResponse({
		service: payload.service,
		totals: {
			sessions: Num.sum(total?.sessions ?? 0, userSessions.length),
			failingSessions: Num.sum(total?.failingSessions ?? 0, failingUserSessions.length),
			users: total?.users ?? 0,
			calls: total?.calls ?? 0,
			errors: total?.errors ?? 0,
		},
		activity: Arr.map(bucketsOf(window), (bucket) => ({
			bucket,
			sessions: activeBy.get(bucket)?.sessions ?? 0,
			users: activeBy.get(bucket)?.users ?? 0,
		})),
		toolCalls: sumBy(calls, (row) => row.spans),
		otherRequests: sumBy(
			Arr.filter(summary, (row) => row.method !== TOOLS_CALL),
			(row) => row.spans,
		),
		withSession: sumBy(calls, (row) => row.withSession),
		withUser: sumBy(calls, (row) => row.withUser),
		inSession: sumBy(calls, (row) => row.inSession),
		isUserActivityCut,
		sessions,
		allClients: clientItems(allClients, allClients),
	})
})

type SessionRow = Readonly<{ traceId: string; linkTraceId: string }>

/** Each request's caller traces, its own first: `params._meta` parents the span, a link is the fallback. */
const callerTraces = (row: SessionRow): ReadonlyArray<string> =>
	Arr.filter([row.traceId, row.linkTraceId], (id) => id !== "")

/** The Agent Session of each request: the first of its caller traces that one is filed under. */
export const agentSessionsOf = (
	rows: ReadonlyArray<SessionRow>,
	filed: ReadonlyArray<Readonly<{ traceId: string; sessionId: string }>>,
): ReadonlyArray<string | null> => {
	const sessionOf = new Map(Arr.map(filed, (row) => [row.traceId, row.sessionId]))
	return Arr.map(rows, (row) =>
		Option.getOrNull(Arr.findFirst(callerTraces(row), (id) => Option.fromNullishOr(sessionOf.get(id)))),
	)
}

/**
 * A user session's own bounds, found again from its key: that user's minutes from the client from
 * the session's first request on, split as the list splits them. `undefined` when it is gone.
 */
const userSessionBounds = Effect.fn("McpReads.userSessionBounds")(function* (
	tenant: TenantContext,
	payload: McpSessionRequest,
	key: Readonly<{ startMs: number; client: string; user: string }>,
) {
	const warehouse = yield* WarehouseQueryService
	const window = windowOf(payload)
	const rows = yield* warehouse.compiledQuery(
		tenant,
		CH.compile(CH.mcpUserActivityQuery({ user: key.user, client: key.client }, USER_ACTIVITY_LIMIT), {
			orgId: tenant.orgId,
			serviceName: payload.service,
			startTime: formatWarehouseDateTime(key.startMs),
			// A link can carry a window that ends before the session it names: read on past it.
			endTime: formatWarehouseDateTime(
				Num.ReducerMax.combine(
					parseWarehouseDateTime(window.endTime),
					Num.sum(key.startMs, USER_SESSION_LOOKAHEAD_MS),
				),
			),
		}),
		{ profile: "list", context: "mcpUserSessionBounds" },
	)
	return Arr.findFirst(stitchUserSessions(rows), (session) => session.firstSeenMs === key.startMs)
})

export const readMcpSession = Effect.fn("McpReads.session")(function* (
	tenant: TenantContext,
	payload: McpSessionRequest,
) {
	const warehouse = yield* WarehouseQueryService
	yield* Effect.annotateCurrentSpan({
		orgId: tenant.orgId,
		"maple.mcp.service": payload.service,
		"maple.mcp.session.id": payload.sessionId,
	})
	const window = windowOf(payload)
	const parsed = parseUserSessionKey(payload.sessionId)
	const bounds = parsed === undefined ? Option.none() : yield* userSessionBounds(tenant, payload, parsed)
	// An issued id can look like a user session's key; with no such user session it is read as issued.
	const userKey = Option.isNone(bounds) ? undefined : parsed
	yield* Effect.annotateCurrentSpan({
		"maple.mcp.session.source": userKey === undefined ? "issued" : "user",
	})
	const read =
		userKey === undefined || Option.isNone(bounds)
			? yield* warehouse.compiledQuery(
					tenant,
					CH.compile(CH.mcpSessionRequestsQuery(Num.increment(SESSION_REQUEST_LIMIT)), {
						orgId: tenant.orgId,
						serviceName: payload.service,
						sessionId: payload.sessionId,
						...window,
					}),
					{ profile: "list", context: "mcpSessionRequests" },
				)
			: yield* warehouse.compiledQuery(
					tenant,
					CH.compile(CH.mcpUserSessionRequestsQuery(Num.increment(SESSION_REQUEST_LIMIT)), {
						orgId: tenant.orgId,
						serviceName: payload.service,
						userId: userKey.user,
						client: userKey.client,
						// Whole seconds around the session's own first and last request.
						startTime: formatWarehouseDateTime(bounds.value.firstSeenMs),
						endTime: formatWarehouseDateTime(Num.sum(bounds.value.lastSeenMs, 1_000)),
					}),
					{ profile: "list", context: "mcpUserSessionRequests" },
				)
	const rows = read.slice(0, SESSION_REQUEST_LIMIT)
	const traceIds = [...new Set(Arr.flatMap(rows, (row) => callerTraces(row)))]
	const firstMs = rows[0] === undefined ? parseWarehouseDateTime(window.startTime) : toMs(rows[0].timestamp)
	const lastRow = rows.at(-1)
	const lastMs = lastRow === undefined ? 0 : toMs(lastRow.timestamp)
	const filed =
		traceIds.length === 0
			? []
			: yield* warehouse.compiledQuery(
					tenant,
					CH.compile(Integrations.aiSessionsOfTracesQuery(traceIds), {
						orgId: tenant.orgId,
						startTime: formatWarehouseDateTime(Num.subtract(firstMs, AGENT_TURN_LEAD_MS)),
						// A user session is read past the window's end; its callers' traces run as far.
						endTime: formatWarehouseDateTime(
							Num.ReducerMax.combine(
								parseWarehouseDateTime(window.endTime),
								Num.sum(lastMs, 1_000),
							),
						),
					}),
					{ profile: "list", context: "mcpSessionAgentSessions" },
				)
	const agentSessions = agentSessionsOf(rows, filed)
	const named = Option.orElse(
		Arr.findFirst(rows, (row) => row.rpcClient !== ""),
		() => Arr.findFirst(rows, (row) => row.client !== UNKNOWN_MCP_CLIENT),
	)
	yield* Effect.annotateCurrentSpan({
		"maple.mcp.session.requests": rows.length,
		"maple.mcp.session.agent_sessions": new Set(Arr.filter(agentSessions, (id) => id !== null)).size,
	})
	return new McpSessionResponse({
		service: payload.service,
		sessionId: payload.sessionId,
		source: userKey === undefined ? "issued" : "user",
		user: Option.getOrNull(
			Option.map(
				Arr.findFirst(rows, (row) => row.user !== ""),
				(row) => row.user,
			),
		),
		userName: Option.getOrNull(
			Option.map(
				Arr.findFirst(rows, (row) => row.userName !== ""),
				(row) => row.userName,
			),
		),
		client: Option.getOrElse(
			Option.map(named, (row) => row.client),
			() => UNKNOWN_MCP_CLIENT,
		),
		kind: kindOf(
			Option.getOrElse(
				Option.map(named, (row) => row.kind),
				() => "unknown",
			),
		),
		protocolVersion: Option.getOrElse(
			Option.map(
				Arr.findFirst(rows, (row) => row.protocolVersion !== ""),
				(row) => row.protocolVersion,
			),
			() => "",
		),
		requests: Arr.map(rows, (row, index): McpSessionRequestItem => ({
			timeMs: toMs(row.timestamp),
			method: row.method,
			tool: row.tool === "" ? null : row.tool,
			requestId: row.requestId,
			durationNs: row.duration,
			errorType: row.errorType === "" ? null : row.errorType,
			message: row.message === "" ? null : row.message,
			traceId: row.traceId,
			spanId: row.spanId,
			agentSessionId: agentSessions[index] ?? null,
		})),
		isTruncated: read.length > SESSION_REQUEST_LIMIT,
	})
})
