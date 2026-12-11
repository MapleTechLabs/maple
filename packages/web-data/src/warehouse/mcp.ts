// The warehouse reads behind the MCP hub (`/mcp-servers`, a server's overview, its tool page, its sessions).
// The API already returns epoch-ms times and nanosecond durations, so these pass through.

import { Effect, Schema, Option } from "effect"
import {
	McpClientKind,
	McpOverviewRequest,
	McpServersRequest,
	McpSessionRequest,
	McpSessionsRequest,
	McpToolRequest,
} from "@maple/domain/http"
import { MapleInternalHttp } from "./warehouse-services"
import { WarehouseDateTimeString, decodeInput, runWarehouseQuery } from "./effect-utils"

/** The API's own bounds, so an over-long value is a load error here instead of a throw in its request class. */
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

const McpWindowInput = Schema.Struct({
	startTime: WarehouseDateTimeString,
	endTime: WarehouseDateTimeString,
	bucketSeconds: Schema.Number,
})

const McpOverviewInput = Schema.Struct({
	...McpWindowInput.fields,
	service: text,
	client: Schema.optional(text),
	kind: Schema.optional(McpClientKind),
	search: Schema.optional(text),
	failingOnly: Schema.optional(Schema.Boolean),
})
export type McpOverviewInput = typeof McpOverviewInput.Type

const McpToolInput = Schema.Struct({
	...McpWindowInput.fields,
	service: text,
	tool: text,
	client: Schema.optional(text),
	kind: Schema.optional(McpClientKind),
	failingOnly: Schema.optional(Schema.Boolean),
})
export type McpToolInput = typeof McpToolInput.Type

const McpSessionsInput = Schema.Struct({
	...McpWindowInput.fields,
	service: text,
	client: Schema.optional(text),
	kind: Schema.optional(McpClientKind),
	search: Schema.optional(text),
	failingOnly: Schema.optional(Schema.Boolean),
})
export type McpSessionsInput = typeof McpSessionsInput.Type

const McpSessionInput = Schema.Struct({
	...McpWindowInput.fields,
	service: text,
	sessionId: McpSessionRequest.fields.sessionId,
})
export type McpSessionInput = typeof McpSessionInput.Type

/** Absent optionals stay absent on the wire. */
const selection = (input: { client?: string | undefined; kind?: McpClientKind | undefined }) => ({
	...Option.match(Option.fromUndefinedOr(input.client), {
		onNone: () => undefined,
		onSome: (client) => ({ client }),
	}),
	...Option.match(Option.fromUndefinedOr(input.kind), {
		onNone: () => undefined,
		onSome: (kind) => ({ kind }),
	}),
})

export const getMcpServers = Effect.fn("Mcp.servers")(function* ({
	data,
}: {
	data: typeof McpWindowInput.Type
}) {
	const input = yield* decodeInput(McpWindowInput, data, "mcpServers")
	return yield* runWarehouseQuery("mcpServers", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.mcpInternal.servers({ payload: new McpServersRequest(input) })
		}),
	)
})

export const getMcpOverview = Effect.fn("Mcp.overview")(function* ({ data }: { data: McpOverviewInput }) {
	const input = yield* decodeInput(McpOverviewInput, data, "mcpOverview")
	return yield* runWarehouseQuery("mcpOverview", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.mcpInternal.overview({
				payload: new McpOverviewRequest({
					service: input.service,
					startTime: input.startTime,
					endTime: input.endTime,
					bucketSeconds: input.bucketSeconds,
					...selection(input),
					...Option.match(Option.fromUndefinedOr(input.search), {
						onNone: () => undefined,
						onSome: (search) => ({ search }),
					}),
					...(input.failingOnly === true && { failingOnly: true }),
				}),
			})
		}),
	)
})

export const getMcpTool = Effect.fn("Mcp.tool")(function* ({ data }: { data: McpToolInput }) {
	const input = yield* decodeInput(McpToolInput, data, "mcpTool")
	return yield* runWarehouseQuery("mcpTool", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.mcpInternal.tool({
				payload: new McpToolRequest({
					service: input.service,
					tool: input.tool,
					startTime: input.startTime,
					endTime: input.endTime,
					bucketSeconds: input.bucketSeconds,
					...selection(input),
					...(input.failingOnly === true && { failingOnly: true }),
				}),
			})
		}),
	)
})

export const getMcpSessions = Effect.fn("Mcp.sessions")(function* ({ data }: { data: McpSessionsInput }) {
	const input = yield* decodeInput(McpSessionsInput, data, "mcpSessions")
	return yield* runWarehouseQuery("mcpSessions", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.mcpInternal.sessions({
				payload: new McpSessionsRequest({
					service: input.service,
					startTime: input.startTime,
					endTime: input.endTime,
					bucketSeconds: input.bucketSeconds,
					...selection(input),
					...Option.match(Option.fromUndefinedOr(input.search), {
						onNone: () => undefined,
						onSome: (search) => ({ search }),
					}),
					...(input.failingOnly === true && { failingOnly: true }),
				}),
			})
		}),
	)
})

export const getMcpSession = Effect.fn("Mcp.session")(function* ({ data }: { data: McpSessionInput }) {
	const input = yield* decodeInput(McpSessionInput, data, "mcpSession")
	return yield* runWarehouseQuery("mcpSession", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.mcpInternal.session({ payload: new McpSessionRequest(input) })
		}),
	)
})
