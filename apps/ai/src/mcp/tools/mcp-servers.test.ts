import { describe, expect, it } from "vitest"
import { Effect, Layer, Schema } from "effect"
import * as Policy from "@maple/domain/policy"
import { McpReadService } from "@maple/backend/services/mcp/McpReadService"
import {
	McpOverviewResponse,
	McpServersResponse,
	McpToolResponse,
	OrgId,
	UserId,
	type TenantContext,
} from "@maple/domain/http"
import { CurrentMcpTenant } from "../tenant"
import { renderToolDoc } from "../lib/tool-doc"
import { registerListMcpServersTool } from "./list-mcp-servers"
import { registerGetMcpServerOverviewTool } from "./get-mcp-server-overview"
import { ignoreFamily, type McpToolRegistrar } from "./types"

const TENANT: TenantContext = {
	orgId: Schema.decodeSync(OrgId)("org_test"),
	userId: Schema.decodeSync(UserId)("user_test"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}
const MS = 1_000_000
const NOW = Date.UTC(2026, 10, 1, 12, 30)

const mockMcpReads = Layer.succeed(McpReadService, {
	servers: () =>
		Effect.succeed(
			new McpServersResponse({
				servers: [
					{
						service: "maple-ai",
						protocolVersion: "2025-06-18",
						calls: 387,
						errors: 7,
						p95: 600 * MS,
						tools: 3,
						topClient: "Claude Code",
						topClientShare: 0.72,
						lastCallMs: NOW,
						spark: [10, 20],
					},
				],
			}),
		),
	overview: () =>
		Effect.succeed(
			new McpOverviewResponse({
				service: "maple-ai",
				protocolVersion: "2025-06-18",
				transport: "tcp",
				firstSpanMs: NOW - 3_600_000,
				toolCount: 2,
				series: [],
				clientSeries: [],
				errorSeries: [{ bucket: NOW, errorType: "rate_limited", count: 3 }],
				totals: {
					calls: 387,
					errors: 7,
					statusErrors: 2,
					p50: 120 * MS,
					p90: 360 * MS,
					p95: 600 * MS,
				},
				tools: [
					{
						tool: "run_sql",
						calls: 115,
						errors: 7,
						p50: 140 * MS,
						p90: 700 * MS,
						p95: 1196 * MS,
						topError: "rate_limited",
						lastCallMs: NOW,
						spark: [],
					},
				],
				clients: [
					{
						name: "Claude Code",
						kind: "agent",
						calls: 95,
						errors: 3,
						p50: 165 * MS,
						p95: 910 * MS,
						connects: 12,
						sources: 2,
						lastSeenMs: NOW,
					},
				],
				allClients: [],
				clientInfo: [],
				failures: [
					{ errorType: "rate_limited", count: 4 },
					{ errorType: "tool_error", count: 3 },
				],
				errorGroups: [
					{ tool: "run_sql", errorType: "rate_limited", count: 4, clients: 2, lastSeenMs: NOW },
				],
				methods: [{ method: "tools/call", calls: 387, p50: 120 * MS, p95: 600 * MS }],
				coverage: {
					toolCalls: 387,
					withToolName: 387,
					withUserAgent: 387,
					toolErrors: 7,
					errorsWithMessage: 2,
					withSession: 0,
					withUser: 95,
					withCallerTrace: 12,
					protocolVersion: "2025-06-18",
					transport: "tcp",
				},
			}),
		),
	tool: () =>
		Effect.succeed(
			new McpToolResponse({
				service: "maple-ai",
				tool: "run_sql",
				calls: 115,
				errors: 7,
				clients: 2,
				firstCallMs: NOW - 3_600_000,
				lastCallMs: NOW,
				series: [],
				clientSeries: [],
				allClients: [],
				errorGroups: [
					{
						errorType: "rate_limited",
						message: "Rate limit exceeded",
						count: 4,
						clients: 2,
						lastSeenMs: NOW,
						trend: [1, 3],
					},
				],
				slowest: [],
				failed: [
					{
						timeMs: NOW,
						client: "Claude Code",
						requestId: "req-1",
						durationNs: 900 * MS,
						errorType: "rate_limited",
						traceId: "a".repeat(32),
						spanId: "b".repeat(16),
					},
				],
				recent: [],
			}),
		),
	sessions: () => Effect.die("unused"),
	session: () => Effect.die("unused"),
})

const testLayer = Layer.merge(mockMcpReads, Layer.succeed(CurrentMcpTenant, TENANT))

const makeInvoker = (register: (server: McpToolRegistrar) => void) => {
	let untrustedOutput: boolean | undefined
	let invoke: (
		params: Readonly<Record<string, unknown>>,
	) => Effect.Effect<
		{ readonly output: unknown; readonly text: string; readonly untrustedOutput: boolean | undefined },
		unknown,
		McpReadService | CurrentMcpTenant
	> = () => Effect.die("unregistered")
	register({
		family: ignoreFamily,
		define: (spec) => {
			untrustedOutput = spec.untrustedOutput
			invoke = (params) =>
				Schema.decodeEffect(spec.parameters)(params).pipe(
					Effect.orDie,
					Effect.flatMap(
						(decoded) =>
							spec.handler(decoded) as Effect.Effect<
								Parameters<typeof spec.render>[0],
								unknown,
								McpReadService | CurrentMcpTenant
							>,
					),
					Effect.map((output) => ({
						output,
						text: renderToolDoc(spec.render(output)),
						untrustedOutput,
					})),
				)
		},
	})
	return invoke
}

describe("MCP server observability tools", () => {
	const invokeList = makeInvoker(registerListMcpServersTool)
	const invokeOverview = makeInvoker(registerGetMcpServerOverviewTool)

	it("lists MCP servers with error rates and P95 in ms", async () => {
		const result = await Effect.runPromise(
			invokeList({ start_time: "2026-10-31 12:30:00", end_time: "2026-11-01 12:30:00" }).pipe(
				Effect.provide(testLayer),
			),
		)
		expect(result.output).toMatchObject({
			total: 1,
			servers: [{ service: "maple-ai", calls: 387, errors: 7, p95Ms: 600, topClient: "Claude Code" }],
		})
		expect(result.untrustedOutput).toBe(true)
		expect(result.text).toContain("maple-ai")
		expect(result.text).toContain("get_mcp_server_overview")
	})

	it("returns server overview with per-client latency and error groups", async () => {
		const result = await Effect.runPromise(
			invokeOverview({
				service: "maple-ai",
				client: "Claude Code",
				kind: "agent",
				failing_only: true,
				start_time: "2026-10-31 12:30:00",
				end_time: "2026-11-01 12:30:00",
			}).pipe(Effect.provide(testLayer)),
		)
		expect(result.untrustedOutput).toBe(true)
		expect(result.output).toMatchObject({
			service: "maple-ai",
			clients: [{ name: "Claude Code", p50Ms: 165, p95Ms: 910 }],
			errorGroups: [{ tool: "run_sql", errorType: "rate_limited", count: 4 }],
		})
		expect(result.text).toContain("rate_limited")
		expect(result.text).toContain("Claude Code")
		expect(result.text).toContain('client="Claude Code"')
		expect(result.text).toContain('kind="agent"')
		expect(result.text).toContain("failing_only=true")
	})

	it("drills into a single tool with error groups and sample trace IDs", async () => {
		const result = await Effect.runPromise(
			invokeOverview({
				service: "maple-ai",
				tool: "run_sql",
				start_time: "2026-10-31 12:30:00",
				end_time: "2026-11-01 12:30:00",
			}).pipe(Effect.provide(testLayer)),
		)
		expect(result.output).toMatchObject({
			service: "maple-ai",
			toolDetail: {
				tool: "run_sql",
				errorGroups: [{ errorType: "rate_limited", count: 4 }],
				failed: [{ traceId: "a".repeat(32), durationMs: 900 }],
			},
		})
		expect(result.text).toContain("inspect_trace")
	})
})
