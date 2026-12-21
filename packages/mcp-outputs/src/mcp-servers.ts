import { Schema } from "effect"
import { McpClientKind } from "@maple/domain/http/mcp"
import { OutputTimeRange } from "./shared"

export const McpServerSummaryRow = Schema.Struct({
	service: Schema.String,
	protocolVersion: Schema.String,
	calls: Schema.Number,
	errors: Schema.Number,
	errorRate: Schema.Number,
	p95Ms: Schema.Number,
	tools: Schema.Number,
	topClient: Schema.String,
	topClientShare: Schema.Number,
	lastCallMs: Schema.Number,
})

export const ListMcpServersOutput = Schema.Struct({
	timeRange: OutputTimeRange,
	total: Schema.Number,
	servers: Schema.Array(McpServerSummaryRow),
})

export const McpOverviewToolRow = Schema.Struct({
	tool: Schema.String,
	calls: Schema.Number,
	errors: Schema.Number,
	errorRate: Schema.Number,
	p50Ms: Schema.Number,
	p90Ms: Schema.Number,
	p95Ms: Schema.Number,
	topError: Schema.NullOr(Schema.String),
	lastCallMs: Schema.Number,
})

export const McpOverviewClientRow = Schema.Struct({
	name: Schema.String,
	kind: McpClientKind,
	calls: Schema.Number,
	errors: Schema.Number,
	errorRate: Schema.Number,
	p50Ms: Schema.Number,
	p95Ms: Schema.Number,
	connects: Schema.Number,
	sources: Schema.Number,
	lastSeenMs: Schema.Number,
})

export const McpOverviewFailureRow = Schema.Struct({
	errorType: Schema.String,
	count: Schema.Number,
})

export const McpOverviewErrorGroupRow = Schema.Struct({
	tool: Schema.NullOr(Schema.String),
	errorType: Schema.String,
	count: Schema.Number,
	clients: Schema.Number,
	lastSeenMs: Schema.Number,
})

export const McpOverviewMethodRow = Schema.Struct({
	method: Schema.String,
	calls: Schema.Number,
	p50Ms: Schema.Number,
	p95Ms: Schema.Number,
})

export const McpToolErrorGroupRow = Schema.Struct({
	errorType: Schema.String,
	message: Schema.NullOr(Schema.String),
	count: Schema.Number,
	clients: Schema.Number,
	lastSeenMs: Schema.Number,
})

export const McpToolCallSampleRow = Schema.Struct({
	timeMs: Schema.Number,
	client: Schema.String,
	requestId: Schema.String,
	durationMs: Schema.Number,
	errorType: Schema.NullOr(Schema.String),
	traceId: Schema.String,
	spanId: Schema.String,
})

export const McpServerSelection = Schema.Struct({
	tool: Schema.optionalKey(Schema.String),
	client: Schema.optionalKey(Schema.String),
	kind: Schema.optionalKey(McpClientKind),
	failingOnly: Schema.optionalKey(Schema.Boolean),
})

export const GetMcpServerOverviewOutput = Schema.Struct({
	timeRange: OutputTimeRange,
	service: Schema.String,
	selection: McpServerSelection,
	protocolVersion: Schema.optionalKey(Schema.String),
	transport: Schema.optionalKey(Schema.String),
	totals: Schema.optionalKey(
		Schema.Struct({
			calls: Schema.Number,
			errors: Schema.Number,
			errorRate: Schema.Number,
			statusErrors: Schema.Number,
			p50Ms: Schema.Number,
			p90Ms: Schema.Number,
			p95Ms: Schema.Number,
		}),
	),
	tools: Schema.optionalKey(Schema.Array(McpOverviewToolRow)),
	clients: Schema.optionalKey(Schema.Array(McpOverviewClientRow)),
	failures: Schema.optionalKey(Schema.Array(McpOverviewFailureRow)),
	errorGroups: Schema.optionalKey(Schema.Array(McpOverviewErrorGroupRow)),
	methods: Schema.optionalKey(Schema.Array(McpOverviewMethodRow)),
	toolDetail: Schema.optionalKey(
		Schema.Struct({
			tool: Schema.String,
			calls: Schema.Number,
			errors: Schema.Number,
			errorRate: Schema.Number,
			clients: Schema.Number,
			lastCallMs: Schema.Number,
			errorGroups: Schema.Array(McpToolErrorGroupRow),
			slowest: Schema.Array(McpToolCallSampleRow),
			failed: Schema.Array(McpToolCallSampleRow),
			recent: Schema.Array(McpToolCallSampleRow),
		}),
	),
})
