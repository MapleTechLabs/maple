import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Schema } from "effect"
import { MCP_CLIENT_KINDS } from "../mcp-clients"
import { TinybirdDateTime } from "../query-engine"
import { BucketSeconds } from "./query-engine"
import { SessionAuthorization } from "./current-tenant"
import { warehouseReadHttpErrors } from "./warehouse"
import { EndpointAccess, requires } from "./endpoint-access"
import { AuditedRead } from "./audit-log"

// MCP hub endpoint schemas (`/mcp-servers`, a server's overview, its tool page and its sessions).
//
// Backed by MCP server spans that follow the OpenTelemetry MCP conventions
// (`docs/mcp-hub-plan.md`), read raw from `traces` by `ch/queries/mcp.ts`.
// Durations are nanoseconds, times and buckets epoch milliseconds.

const selectionText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

/** Who called: an agent, a script or HTTP library, one of the org's own services, or unrecognised. */
export const McpClientKind = Schema.Literals(MCP_CLIENT_KINDS)
export type McpClientKind = typeof McpClientKind.Type

const windowFields = {
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
}

/** The toolbar's selection. `client` is a client family name as `clients` reports it. */
const selectionFields = {
	client: Schema.optionalKey(selectionText),
	kind: Schema.optionalKey(McpClientKind),
}

const measures = {
	calls: Schema.Number,
	errors: Schema.Number,
	p50: Schema.Number,
	p90: Schema.Number,
	p95: Schema.Number,
}

export const McpSeriesPoint = Schema.Struct({
	bucket: Schema.Number,
	/** `all` for a merged series, else the tool or client family it measures. */
	seriesKey: Schema.String,
	...measures,
})
export type McpSeriesPoint = typeof McpSeriesPoint.Type

export const McpClientItem = Schema.Struct({
	name: Schema.String,
	kind: McpClientKind,
	calls: Schema.Number,
	errors: Schema.Number,
	p50: Schema.Number,
	p95: Schema.Number,
	/** `initialize` requests: connections, which a client can open many of without calling a tool. */
	connects: Schema.Number,
	/** Distinct `client.address` values across its MCP requests. */
	sources: Schema.Number,
	/** Its latest MCP request of any method; `0` when unknown. */
	lastSeenMs: Schema.Number,
})
export type McpClientItem = typeof McpClientItem.Type

export class McpServersRequest extends Schema.Class<McpServersRequest>("McpServersRequest")({
	...windowFields,
}) {}

export const McpServerItem = Schema.Struct({
	service: Schema.String,
	protocolVersion: Schema.String,
	calls: Schema.Number,
	errors: Schema.Number,
	p95: Schema.Number,
	tools: Schema.Number,
	topClient: Schema.String,
	topClientShare: Schema.Number,
	lastCallMs: Schema.Number,
	/** Calls per bucket over the whole window, zeros included. */
	spark: Schema.Array(Schema.Number),
})
export type McpServerItem = typeof McpServerItem.Type

export class McpServersResponse extends Schema.Class<McpServersResponse>("McpServersResponse")({
	servers: Schema.Array(McpServerItem),
}) {}

export class McpOverviewRequest extends Schema.Class<McpOverviewRequest>("McpOverviewRequest")({
	service: selectionText,
	...windowFields,
	...selectionFields,
	/** Case-insensitive tool-name substring. */
	search: Schema.optionalKey(selectionText),
	failingOnly: Schema.optionalKey(Schema.Boolean),
}) {}

export const McpToolItem = Schema.Struct({
	tool: Schema.String,
	...measures,
	topError: Schema.NullOr(Schema.String),
	lastCallMs: Schema.Number,
	spark: Schema.Array(Schema.Number),
})
export type McpToolItem = typeof McpToolItem.Type

export const McpMethodItem = Schema.Struct({
	method: Schema.String,
	calls: Schema.Number,
	p50: Schema.Number,
	p95: Schema.Number,
})

/** Raw counts behind the data-coverage checklist; the page words them. */
export const McpCoverage = Schema.Struct({
	toolCalls: Schema.Number,
	withToolName: Schema.Number,
	withUserAgent: Schema.Number,
	toolErrors: Schema.Number,
	/** Failed calls carrying a status message, the only "why" a span can give. */
	errorsWithMessage: Schema.Number,
	withSession: Schema.Number,
	/** Tool calls naming their user (`user.id`), which a stateless server's sessions are built from. */
	withUser: Schema.Number,
	withCallerTrace: Schema.Number,
	protocolVersion: Schema.String,
	transport: Schema.String,
})
export type McpCoverage = typeof McpCoverage.Type

export const McpErrorSeriesPoint = Schema.Struct({
	bucket: Schema.Number,
	errorType: Schema.String,
	count: Schema.Number,
})
export type McpErrorSeriesPoint = typeof McpErrorSeriesPoint.Type

export const McpServerErrorItem = Schema.Struct({
	tool: Schema.NullOr(Schema.String),
	errorType: Schema.String,
	count: Schema.Number,
	clients: Schema.Number,
	lastSeenMs: Schema.Number,
})
export type McpServerErrorItem = typeof McpServerErrorItem.Type

export class McpOverviewResponse extends Schema.Class<McpOverviewResponse>("McpOverviewResponse")({
	service: Schema.String,
	protocolVersion: Schema.String,
	transport: Schema.String,
	/** The service's first MCP tool call on record (hour precision before the window); `0` when none. */
	firstSpanMs: Schema.Number,
	/** Tools called in the window before the selection narrows it. */
	toolCount: Schema.Number,
	series: Schema.Array(McpSeriesPoint),
	clientSeries: Schema.Array(McpSeriesPoint),
	/** Failed calls per (bucket, error.type) under the selection, for "Failed calls by reason". */
	errorSeries: Schema.Array(McpErrorSeriesPoint),
	totals: Schema.Struct({ ...measures, statusErrors: Schema.Number }),
	tools: Schema.Array(McpToolItem),
	/** Clients under the selection. */
	clients: Schema.Array(McpClientItem),
	/** Every client in the window, for the client and kind facets. */
	allClients: Schema.Array(McpClientItem),
	/** Requests per `clientInfo.name` (`connects` of them `initialize`): stateless requests send it too. */
	clientInfo: Schema.Array(
		Schema.Struct({ name: Schema.String, count: Schema.Number, connects: Schema.Number }),
	),
	/** Failed calls per `error.type` under the selection. */
	failures: Schema.Array(Schema.Struct({ errorType: Schema.String, count: Schema.Number })),
	/** Failed calls per (tool, error.type) under the selection, busiest first. */
	errorGroups: Schema.Array(McpServerErrorItem),
	methods: Schema.Array(McpMethodItem),
	coverage: McpCoverage,
}) {}

export class McpToolRequest extends Schema.Class<McpToolRequest>("McpToolRequest")({
	service: selectionText,
	tool: selectionText,
	...windowFields,
	...selectionFields,
	failingOnly: Schema.optionalKey(Schema.Boolean),
}) {}

export const McpCallItem = Schema.Struct({
	timeMs: Schema.Number,
	client: Schema.String,
	requestId: Schema.String,
	durationNs: Schema.Number,
	errorType: Schema.NullOr(Schema.String),
	traceId: Schema.String,
	spanId: Schema.String,
})
export type McpCallItem = typeof McpCallItem.Type

export const McpErrorGroupItem = Schema.Struct({
	errorType: Schema.String,
	message: Schema.NullOr(Schema.String),
	count: Schema.Number,
	clients: Schema.Number,
	lastSeenMs: Schema.Number,
	trend: Schema.Array(Schema.Number),
})
export type McpErrorGroupItem = typeof McpErrorGroupItem.Type

export class McpToolResponse extends Schema.Class<McpToolResponse>("McpToolResponse")({
	service: Schema.String,
	tool: Schema.String,
	calls: Schema.Number,
	errors: Schema.Number,
	clients: Schema.Number,
	/** `0` when the tool had no call in the window. */
	firstCallMs: Schema.Number,
	lastCallMs: Schema.Number,
	series: Schema.Array(McpSeriesPoint),
	clientSeries: Schema.Array(McpSeriesPoint),
	allClients: Schema.Array(McpClientItem),
	errorGroups: Schema.Array(McpErrorGroupItem),
	slowest: Schema.Array(McpCallItem),
	failed: Schema.Array(McpCallItem),
	recent: Schema.Array(McpCallItem),
}) {}

export class McpSessionsRequest extends Schema.Class<McpSessionsRequest>("McpSessionsRequest")({
	service: selectionText,
	...windowFields,
	...selectionFields,
	/** Case-insensitive substring of the session id or the user id. */
	search: Schema.optionalKey(selectionText),
	failingOnly: Schema.optionalKey(Schema.Boolean),
}) {}

/**
 * Where a session comes from: `issued` by the server (`mcp.session.id`), or a `user`'s requests to a
 * stateless server from one client, split at 30 idle minutes.
 */
export const McpSessionSource = Schema.Literals(["issued", "user"])
export type McpSessionSource = typeof McpSessionSource.Type

export const McpSessionItem = Schema.Struct({
	sessionId: Schema.String,
	source: McpSessionSource,
	/** `user.id`, else `enduser.id`; `null` when no request named one. */
	user: Schema.NullOr(Schema.String),
	/** `user.name`, else `user.email`. */
	userName: Schema.NullOr(Schema.String),
	client: Schema.String,
	kind: McpClientKind,
	/** Requests of every method, `initialize` and `tools/list` included. */
	requests: Schema.Number,
	calls: Schema.Number,
	errors: Schema.Number,
	tools: Schema.Number,
	firstSeenMs: Schema.Number,
	lastSeenMs: Schema.Number,
})
export type McpSessionItem = typeof McpSessionItem.Type

export class McpSessionsResponse extends Schema.Class<McpSessionsResponse>("McpSessionsResponse")({
	service: Schema.String,
	/** Under the selection, failing-only aside. */
	totals: Schema.Struct({
		sessions: Schema.Number,
		failingSessions: Schema.Number,
		users: Schema.Number,
		calls: Schema.Number,
		errors: Schema.Number,
	}),
	/** Sessions and users active per bucket, zeros included. */
	activity: Schema.Array(
		Schema.Struct({ bucket: Schema.Number, sessions: Schema.Number, users: Schema.Number }),
	),
	/** The window's tool calls, those carrying `mcp.session.id` and those naming a user: none of either means no sessions view. */
	toolCalls: Schema.Number,
	/** The window's other MCP requests (`initialize`, `tools/list`...): a server can answer those and call no tool. */
	otherRequests: Schema.Number,
	withSession: Schema.Number,
	withUser: Schema.Number,
	/** Tool calls in a session of either kind: carrying a session id, a user, or both. */
	inSession: Schema.Number,
	/** The read of users' activity hit its limit: the oldest user sessions are missing or cut short. */
	isUserActivityCut: Schema.Boolean,
	/** The latest sessions under the selection, at most the list's limit. */
	sessions: Schema.Array(McpSessionItem),
	/** Every client in the window, for the client and kind facets. */
	allClients: Schema.Array(McpClientItem),
}) {}

/** An issued session id, or a user session's key, which carries the user id. */
const sessionKeyText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))

export class McpSessionRequest extends Schema.Class<McpSessionRequest>("McpSessionRequest")({
	service: selectionText,
	sessionId: sessionKeyText,
	...windowFields,
}) {}

export const McpSessionRequestItem = Schema.Struct({
	timeMs: Schema.Number,
	method: Schema.String,
	tool: Schema.NullOr(Schema.String),
	requestId: Schema.String,
	durationNs: Schema.Number,
	errorType: Schema.NullOr(Schema.String),
	message: Schema.NullOr(Schema.String),
	traceId: Schema.String,
	spanId: Schema.String,
	/** The Agent Session whose trace made this request, when the caller propagated one. */
	agentSessionId: Schema.NullOr(Schema.String),
})
export type McpSessionRequestItem = typeof McpSessionRequestItem.Type

export class McpSessionResponse extends Schema.Class<McpSessionResponse>("McpSessionResponse")({
	service: Schema.String,
	sessionId: Schema.String,
	source: McpSessionSource,
	user: Schema.NullOr(Schema.String),
	userName: Schema.NullOr(Schema.String),
	client: Schema.String,
	kind: McpClientKind,
	protocolVersion: Schema.String,
	/** The session's requests in the window, in order, at most the read's limit. */
	requests: Schema.Array(McpSessionRequestItem),
	/** More requests matched than `requests` holds. */
	isTruncated: Schema.Boolean,
}) {}

export class McpInternalApiGroup extends HttpApiGroup.make("mcpInternal")
	.add(
		HttpApiEndpoint.post("servers", "/servers", {
			payload: McpServersRequest,
			success: McpServersResponse,
			error: warehouseReadHttpErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("overview", "/overview", {
			payload: McpOverviewRequest,
			success: McpOverviewResponse,
			error: warehouseReadHttpErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("tool", "/tool", {
			payload: McpToolRequest,
			success: McpToolResponse,
			error: warehouseReadHttpErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("sessions", "/sessions", {
			payload: McpSessionsRequest,
			success: McpSessionsResponse,
			error: warehouseReadHttpErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("session", "/session", {
			payload: McpSessionRequest,
			success: McpSessionResponse,
			error: warehouseReadHttpErrors,
		}),
	)
	.prefix("/internal/mcp-servers")
	.middleware(SessionAuthorization)
	// Every endpoint here only reads, so an analyst may call it.
	.annotate(EndpointAccess, requires("telemetry:read"))
	// Transcripts and tool calls are customer telemetry, so each read is audited.
	.annotate(AuditedRead, "telemetry.read") {}
