import { describe, expect, it } from "@effect/vitest"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertIncidents, Deployments, ErrorIssueEvents, ErrorIssues } from "@maple/db/tables"
import { OrgId, UserId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import {
	DISABLED_ORGANIZATION_FEATURE_FLAGS,
	ENABLED_ORGANIZATION_FEATURE_FLAGS,
} from "@maple/domain/organization-feature-flags"
import {
	AlertIncidentId,
	AlertRuleId,
	DeploymentId,
	ErrorIssueEventId,
	ErrorIssueId,
} from "@maple/primitives"
import {
	Number as Num,
	Array as Arr,
	ConfigProvider,
	Context,
	DateTime,
	Duration,
	Effect,
	Layer,
	Option,
	Schema,
	Tracer,
} from "effect"
import { HttpRouter } from "effect/http"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { Env } from "@maple/backend/platform/Env"
import { EdgeCacheServiceLive } from "@maple/backend/platform/CacheBackendLive"
import { ApiKeysService } from "@maple/backend/services/org/ApiKeysService"
import { AuthService } from "@maple/backend/services/auth/AuthService"
import { ErrorActorsService } from "@maple/backend/services/errors/ErrorActorsService"
import { McpToolRateLimiter } from "@maple/backend/services/auth/McpToolRateLimiter"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { useFreshTestDb } from "@maple/backend/testing/test-pglite"
import { mcpLiveWithFeatureFlags } from "../app"
import { McpToolExecutorLoader } from "../executor-loader"
import {
	MCP_EVENTS_CAPABILITY,
	MCP_EVENTS_ERROR_CODES,
	MCP_EVENTS_EXTENSION_ID,
	decodeEventCursor,
	encodeEventCursor,
} from "./protocol"

const freshDb = useFreshTestDb()

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_APP_BASE_URL: "https://app.example.com",
			MAPLE_API_BASE_URL: "https://api.example.com",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
		}),
	)

const makeExecutorStub = () =>
	Layer.succeed(McpToolExecutorLoader, {
		load: Effect.succeed({
			execute: () => Effect.succeed({ content: [{ type: "text" as const, text: "ok" }] }),
			prepareRepository: () => Effect.void,
			prepareConnectedRepositories: () => Effect.void,
			listDataSources: () => Effect.succeed([]),
		}),
		loadReportingBuild: Effect.succeed({
			executor: {
				execute: () => Effect.succeed({ content: [{ type: "text" as const, text: "ok" }] }),
				prepareRepository: () => Effect.void,
				prepareConnectedRepositories: () => Effect.void,
				listDataSources: () => Effect.succeed([]),
			},
			build: "reused" as const,
		}),
		prewarm: Effect.void,
	})

const makeFlagsLayer = (enabled: boolean) => {
	const flags = enabled ? ENABLED_ORGANIZATION_FEATURE_FLAGS : DISABLED_ORGANIZATION_FEATURE_FLAGS
	return Layer.succeed(OrganizationFeatureFlagsService, {
		flags: () => Effect.succeed(flags),
		known: () => Effect.succeedSome(flags),
	})
}

const STATELESS_META = {
	"io.modelcontextprotocol/protocolVersion": "2026-07-28",
	"io.modelcontextprotocol/clientCapabilities": {},
	"io.modelcontextprotocol/clientInfo": { name: "events-test-client", version: "1.0.0" },
}

const makeStatelessRequest = (
	secret: string,
	method: string,
	params: Record<string, unknown> = {},
	options?: {
		readonly id?: number
		readonly version?: string
		readonly headerMethod?: string
		readonly headerName?: string | null
		readonly omitMeta?: boolean
	},
) => {
	const nameParam = typeof params.name === "string" ? params.name : undefined
	const headerName = options?.headerName === undefined ? nameParam : (options.headerName ?? undefined)
	const version = options?.version ?? "2026-07-28"
	return new Request("https://api.example.com/mcp", {
		method: "POST",
		headers: {
			authorization: `Bearer ${secret}`,
			accept: "application/json, text/event-stream",
			"content-type": "application/json",
			host: "api.example.com",
			"x-forwarded-proto": "https",
			"mcp-protocol-version": version,
			"mcp-method": options?.headerMethod ?? method,
			...Option.match(Option.fromUndefinedOr(headerName), {
				onNone: () => undefined,
				onSome: (value) => ({ "mcp-name": value }),
			}),
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: options?.id ?? 1,
			method,
			params: options?.omitMeta ? params : { _meta: STATELESS_META, ...params },
		}),
	})
}

const setupTestServer = async (options?: {
	readonly deploymentsEnabled?: boolean
	readonly metadataJson?: Record<string, unknown>
}) => {
	const db = freshDb()
	const base = Layer.mergeAll(db.layer, Env.layer.pipe(Layer.provide(testConfig())), EdgeCacheServiceLive)
	const services = Layer.mergeAll(
		ApiKeysService.layer,
		ErrorActorsService.layer,
		AuthService.layer,
		makeExecutorStub(),
		Layer.succeed(McpToolRateLimiter, { check: () => Effect.succeed("allowed" as const) }),
	).pipe(Layer.provideMerge(base))

	const orgId = Schema.decodeSync(OrgId)("org_events")
	const userId = Schema.decodeSync(UserId)("user_events")
	const key = await Effect.runPromise(
		Effect.gen(function* () {
			const apiKeys = yield* ApiKeysService
			return yield* apiKeys.create(orgId, userId, {
				name: "Events test key",
				...Option.match(Option.fromUndefinedOr(options?.metadataJson), {
					onNone: () => ({ kind: "mcp" as const }),
					onSome: (metadataJson) => ({ metadataJson }),
				}),
			})
		}).pipe(Effect.provide(services)),
	)

	const routes = mcpLiveWithFeatureFlags(makeFlagsLayer(options?.deploymentsEnabled ?? false)).pipe(
		Layer.provideMerge(services),
	)
	const web = HttpRouter.toWebHandler(routes, { disableLogger: true })
	return { db, services, orgId, userId, key, ...web }
}

describe("MCP Events cursor codec", () => {
	it("round-trips cursors and rejects tampered or cross-event tokens", () => {
		const token = encodeEventCursor({
			eventName: "alert.triggered",
			timestampMs: 1_780_000_000_123,
			rowId: "row-1",
		})
		const decoded = decodeEventCursor(token, "alert.triggered")
		expect(Option.isSome(decoded)).toBe(true)
		if (Option.isSome(decoded)) {
			expect(decoded.value).toEqual({
				eventName: "alert.triggered",
				timestampMs: 1_780_000_000_123,
				rowId: "row-1",
			})
		}
		expect(Option.isNone(decodeEventCursor(token, "alert.resolved"))).toBe(true)
		expect(Option.isNone(decodeEventCursor("not-valid-base64!!!", "alert.triggered"))).toBe(true)
		expect(Option.isNone(decodeEventCursor("", "alert.triggered"))).toBe(true)
	})
})

describe("MCP 2026-07-28 discovery and SEP-3415 Events", () => {
	it("advertises 2026-07-28 and io.modelcontextprotocol/events in server/discover and rejects subscriptions/listen", async () => {
		const env = await setupTestServer({ deploymentsEnabled: false })
		try {
			const discoverRes = await env.handler(
				makeStatelessRequest(env.key.secret, "server/discover"),
				Context.empty(),
			)
			expect(discoverRes.status).toBe(200)
			const discover = await discoverRes.json<{
				result: {
					resultType: string
					supportedVersions: ReadonlyArray<string>
					instructions: string
					capabilities: {
						tools?: { listChanged?: boolean }
						extensions?: Record<string, unknown>
					}
				}
			}>()
			expect(discover.result.resultType).toBe("complete")
			expect(discover.result.supportedVersions).toEqual(["2026-07-28", "2025-11-25", "2025-06-18"])
			expect(discover.result.capabilities.tools).toEqual({ listChanged: false })
			expect(discover.result.capabilities.extensions?.[MCP_EVENTS_EXTENSION_ID]).toEqual(
				MCP_EVENTS_CAPABILITY,
			)
			expect(discover.result.instructions.length).toBeGreaterThan(0)

			// Stateless 2026-07-28 tools/call works directly without initialize.
			const callRes = await env.handler(
				makeStatelessRequest(env.key.secret, "tools/call", {
					name: "inspect_trace",
					arguments: {},
				}),
				Context.empty(),
			)
			expect(callRes.status).toBe(200)
			const called = await callRes.json<{ result?: { resultType?: string } }>()
			expect(called.result?.resultType).toBe("complete")

			// subscriptions/listen is unavailable on stateless Workers.
			const subRes = await env.handler(
				makeStatelessRequest(env.key.secret, "subscriptions/listen", {
					notifications: { toolsListChanged: true },
				}),
				Context.empty(),
			)
			const subBody = await subRes.json<{ error?: { code: number } }>()
			expect(subBody.error?.code).toBe(-32601)
		} finally {
			await env.dispose()
		}
	})

	it("enforces 2026-07-28 routing headers (Mcp-Protocol-Version, Mcp-Method, Mcp-Name)", async () => {
		const env = await setupTestServer()
		try {
			const badMethod = await env.handler(
				makeStatelessRequest(env.key.secret, "events/list", {}, { headerMethod: "tools/list" }),
				Context.empty(),
			)
			expect(badMethod.status).toBe(400)
			expect((await badMethod.json<{ error: { code: number } }>()).error.code).toBe(
				MCP_EVENTS_ERROR_CODES.headerMismatch,
			)

			const badName = await env.handler(
				makeStatelessRequest(
					env.key.secret,
					"events/poll",
					{ name: "alert.triggered", cursor: null },
					{ headerName: "alert.resolved" },
				),
				Context.empty(),
			)
			expect(badName.status).toBe(400)
			expect((await badName.json<{ error: { code: number } }>()).error.code).toBe(
				MCP_EVENTS_ERROR_CODES.headerMismatch,
			)

			const missingName = await env.handler(
				makeStatelessRequest(
					env.key.secret,
					"events/poll",
					{ name: "alert.triggered", cursor: null },
					{ headerName: null },
				),
				Context.empty(),
			)
			expect(missingName.status).toBe(400)
			expect((await missingName.json<{ error: { code: number } }>()).error.code).toBe(
				MCP_EVENTS_ERROR_CODES.headerMismatch,
			)

			const unsupportedVersion = await env.handler(
				makeStatelessRequest(
					env.key.secret,
					"events/list",
					{
						_meta: {
							"io.modelcontextprotocol/protocolVersion": "2099-01-01",
							"io.modelcontextprotocol/clientCapabilities": {},
						},
					},
					{ version: "2099-01-01", omitMeta: true },
				),
				Context.empty(),
			)
			expect(unsupportedVersion.status).toBe(400)
			expect((await unsupportedVersion.json<{ error: { code: number } }>()).error.code).toBe(-32022)
		} finally {
			await env.dispose()
		}
	})

	it("lists events according to org feature flags and polls alert, error issue, and deployment events", async () => {
		const env = await setupTestServer({ deploymentsEnabled: true })
		try {
			const listRes = await env.handler(
				makeStatelessRequest(env.key.secret, "events/list"),
				Context.empty(),
			)
			expect(listRes.status).toBe(200)
			const listed = await listRes.json<{
				result: {
					resultType: string
					events: ReadonlyArray<{
						name: string
						delivery: ReadonlyArray<string>
						inputSchema: { type: string }
						payloadSchema: { type: string }
					}>
				}
			}>()
			expect(listed.result.resultType).toBe("complete")
			expect(Arr.map(listed.result.events, (e) => e.name)).toEqual([
				"alert.triggered",
				"alert.resolved",
				"error_issue.created",
				"error_issue.regressed",
				"deployment.recorded",
			])
			for (const event of listed.result.events) {
				expect(event.delivery).toEqual(["poll"])
				expect(event.inputSchema.type).toBe("object")
				expect(event.payloadSchema.type).toBe("object")
			}

			// Initial cursor: null poll anchors at "now" and returns no events.
			const anchorRes = await env.handler(
				makeStatelessRequest(env.key.secret, "events/poll", {
					name: "alert.triggered",
					cursor: null,
				}),
				Context.empty(),
			)
			expect(anchorRes.status).toBe(200)
			const anchor = await anchorRes.json<{
				result: {
					events: ReadonlyArray<unknown>
					cursor: string
					truncated: boolean
					hasMore: boolean
					nextPollMs: number
				}
			}>()
			expect(anchor.result.events).toEqual([])
			expect(anchor.result.truncated).toBe(false)
			expect(anchor.result.hasMore).toBe(false)
			expect(anchor.result.nextPollMs).toBeGreaterThan(0)
			expect(typeof anchor.result.cursor).toBe("string")

			// Seed events strictly after the anchor timestamp.
			const decodedAnchor = decodeEventCursor(anchor.result.cursor, "alert.triggered")
			expect(Option.isSome(decodedAnchor)).toBe(true)
			const baseMs = Option.isSome(decodedAnchor) ? decodedAnchor.value.timestampMs : 0
			const ruleId = Schema.decodeSync(AlertRuleId)("00000000-0000-4000-8000-000000000010")
			const issueId = Schema.decodeSync(ErrorIssueId)("00000000-0000-4000-8000-000000000020")

			await Effect.runPromise(
				Effect.gen(function* () {
					const database = yield* Database
					yield* database.execute((conn) =>
						conn.run(
							PG.insertInto(AlertIncidents).values([
								{
									id: Schema.decodeSync(AlertIncidentId)(
										"00000000-0000-4000-8000-000000000501",
									),
									orgId: env.orgId,
									ruleId,
									incidentKey: "key-1",
									ruleName: "High 5xx",
									groupKey: "payments",
									signalType: "error_rate",
									severity: "critical",
									status: "resolved",
									comparator: "gt",
									threshold: 5,
									lastObservedValue: 12.5,
									labelsJson: { service: "payments", environment: "production" },
									firstTriggeredAt: Num.sum(baseMs, 100),
									lastTriggeredAt: Num.sum(baseMs, 100),
									resolvedAt: Num.sum(baseMs, 400),
									dedupeKey: "dedupe-501",
									createdAt: Num.sum(baseMs, 100),
									updatedAt: Num.sum(baseMs, 400),
								},
								{
									id: Schema.decodeSync(AlertIncidentId)(
										"00000000-0000-4000-8000-000000000502",
									),
									orgId: env.orgId,
									ruleId,
									incidentKey: "key-2",
									ruleName: "High 5xx",
									groupKey: "payments",
									signalType: "error_rate",
									severity: "critical",
									status: "open",
									comparator: "gt",
									threshold: 5,
									lastObservedValue: 18,
									labelsJson: { service: "payments", environment: "production" },
									firstTriggeredAt: Num.sum(baseMs, 200),
									lastTriggeredAt: Num.sum(baseMs, 200),
									resolvedAt: null,
									dedupeKey: "dedupe-502",
									createdAt: Num.sum(baseMs, 200),
									updatedAt: Num.sum(baseMs, 200),
								},
							]),
						),
					)
					yield* database.execute((conn) =>
						conn.run(
							PG.insertInto(ErrorIssues).values({
								id: issueId,
								orgId: env.orgId,
								kind: "error",
								fingerprintHash: "fp-501",
								serviceName: "payments",
								exceptionType: "StripeError",
								exceptionMessage: "Card declined",
								topFrame: "payments.ts:91",
								workflowState: "triage",
								severity: "high",
								priority: 2,
								occurrenceCount: 7,
								firstSeenAt: Num.sum(baseMs, 300),
								lastSeenAt: Num.sum(baseMs, 300),
								createdAt: Num.sum(baseMs, 300),
								updatedAt: Num.sum(baseMs, 300),
							}),
						),
					)
					yield* database.execute((conn) =>
						conn.run(
							PG.insertInto(ErrorIssueEvents).values({
								id: Schema.decodeSync(ErrorIssueEventId)(
									"00000000-0000-4000-8000-000000000601",
								),
								orgId: env.orgId,
								issueId,
								type: "created",
								fromState: null,
								toState: "triage",
								payloadJson: {},
								createdAt: Num.sum(baseMs, 300),
							}),
						),
					)
					yield* database.execute((conn) =>
						conn.run(
							PG.insertInto(Deployments).values({
								id: Schema.decodeSync(DeploymentId)("00000000-0000-4000-8000-000000000701"),
								orgId: env.orgId,
								stack: "maple",
								stage: "prd",
								environment: "production",
								release: "v2.4.0",
								services: ["payments"],
								outcome: "succeeded",
								actor: "deploy-bot",
								ciUrl: null,
								resourceCount: 8,
								edgeCount: 3,
								startedAt: Num.sum(baseMs, 350),
								finishedAt: Num.sum(baseMs, 360),
								createdAt: Num.sum(baseMs, 360),
							}),
						),
					)
				}).pipe(Effect.provide(env.db.layer)),
			)

			// Poll alert.triggered with maxEvents: 1 -> drains across 2 pages cleanly.
			const page1Res = await env.handler(
				makeStatelessRequest(env.key.secret, "events/poll", {
					name: "alert.triggered",
					arguments: { service: "payments", severity: "critical" },
					cursor: anchor.result.cursor,
					maxEvents: 1,
				}),
				Context.empty(),
			)
			const page1 = await page1Res.json<{
				result: {
					events: ReadonlyArray<{ eventId: string; data: { incidentId: string } }>
					cursor: string
					hasMore: boolean
					nextPollMs: number
					truncated: boolean
				}
			}>()
			expect(Arr.map(page1.result.events, (e) => e.data.incidentId)).toEqual([
				"00000000-0000-4000-8000-000000000501",
			])
			expect(page1.result.hasMore).toBe(true)
			expect(page1.result.nextPollMs).toBe(0)
			expect(page1.result.truncated).toBe(false)

			const page2Res = await env.handler(
				makeStatelessRequest(env.key.secret, "events/poll", {
					name: "alert.triggered",
					arguments: { service: "payments", severity: "critical" },
					cursor: page1.result.cursor,
					maxEvents: 10,
				}),
				Context.empty(),
			)
			const page2 = await page2Res.json<{
				result: {
					events: ReadonlyArray<{ eventId: string; data: { incidentId: string } }>
					hasMore: boolean
					nextPollMs: number
				}
			}>()
			expect(Arr.map(page2.result.events, (e) => e.data.incidentId)).toEqual([
				"00000000-0000-4000-8000-000000000502",
			])
			expect(page2.result.hasMore).toBe(false)
			expect(page2.result.nextPollMs).toBeGreaterThan(0)

			// Poll error_issue.created and deployment.recorded from a cursor right before baseMs.
			const issueCursor = encodeEventCursor({
				eventName: "error_issue.created",
				timestampMs: baseMs,
				rowId: "",
			})
			const issueRes = await env.handler(
				makeStatelessRequest(env.key.secret, "events/poll", {
					name: "error_issue.created",
					arguments: { service: "payments" },
					cursor: issueCursor,
				}),
				Context.empty(),
			)
			const issueBody = await issueRes.json<{
				result: { events: ReadonlyArray<{ data: { exceptionType: string } }> }
			}>()
			expect(Arr.map(issueBody.result.events, (e) => e.data.exceptionType)).toEqual(["StripeError"])

			const deployCursor = encodeEventCursor({
				eventName: "deployment.recorded",
				timestampMs: baseMs,
				rowId: "",
			})
			const deployRes = await env.handler(
				makeStatelessRequest(env.key.secret, "events/poll", {
					name: "deployment.recorded",
					arguments: { service: "payments", outcome: "succeeded" },
					cursor: deployCursor,
				}),
				Context.empty(),
			)
			const deployBody = await deployRes.json<{
				result: { events: ReadonlyArray<{ data: { release: string } }> }
			}>()
			expect(Arr.map(deployBody.result.events, (e) => e.data.release)).toEqual(["v2.4.0"])
		} finally {
			await env.dispose()
		}
	})

	it("truncates stale cursors against maxAgeMs and returns SEP-3415 errors for invalid/unsupported calls", async () => {
		const env = await setupTestServer({ deploymentsEnabled: false })
		try {
			// deployment.recorded is hidden and returns NOT_FOUND when deployments flag is off.
			const listRes = await env.handler(
				makeStatelessRequest(env.key.secret, "events/list"),
				Context.empty(),
			)
			const listed = await listRes.json<{ result: { events: ReadonlyArray<{ name: string }> } }>()
			expect(Arr.map(listed.result.events, (e) => e.name)).not.toContain("deployment.recorded")

			const disabledDeployRes = await env.handler(
				makeStatelessRequest(env.key.secret, "events/poll", {
					name: "deployment.recorded",
					cursor: null,
				}),
				Context.empty(),
			)
			const disabledDeploy = await disabledDeployRes.json<{
				error: { code: number; data?: { kind?: string } }
			}>()
			expect(disabledDeploy.error.code).toBe(MCP_EVENTS_ERROR_CODES.notFound)
			expect(disabledDeploy.error.data?.kind).toBe("event")

			// Stale cursor older than maxAgeMs sets truncated: true and advances cursor.
			const ancientCursor = encodeEventCursor({
				eventName: "alert.triggered",
				timestampMs: Num.subtract(
					DateTime.toEpochMillis(DateTime.nowUnsafe()),
					Duration.toMillis(Duration.hours(2)),
				),
				rowId: "",
			})
			const truncRes = await env.handler(
				makeStatelessRequest(env.key.secret, "events/poll", {
					name: "alert.triggered",
					cursor: ancientCursor,
					maxAgeMs: 1_000,
				}),
				Context.empty(),
			)
			const truncBody = await truncRes.json<{
				result: { truncated: boolean; cursor: string; events: ReadonlyArray<unknown> }
			}>()
			expect(truncBody.result.truncated).toBe(true)
			expect(truncBody.result.cursor).not.toBe(ancientCursor)

			// Excess filter argument is rejected with -32602.
			const badFilterRes = await env.handler(
				makeStatelessRequest(env.key.secret, "events/poll", {
					name: "alert.triggered",
					arguments: { unknown_filter: "foo" },
					cursor: null,
				}),
				Context.empty(),
			)
			expect((await badFilterRes.json<{ error: { code: number } }>()).error.code).toBe(
				MCP_EVENTS_ERROR_CODES.invalidParams,
			)

			// Webhook and push modes return -32026 UNSUPPORTED with feature metadata.
			const subRes = await env.handler(
				makeStatelessRequest(env.key.secret, "events/subscribe", {
					name: "alert.triggered",
					url: "https://client.example.com/webhook",
					secret: "whsec_dGVzdA==",
				}),
				Context.empty(),
			)
			const subBody = await subRes.json<{
				error: { code: number; data?: { feature?: string; value?: string } }
			}>()
			expect(subBody.error.code).toBe(MCP_EVENTS_ERROR_CODES.unsupported)
			expect(subBody.error.data).toEqual({ feature: "delivery", value: "webhook" })

			const streamRes = await env.handler(
				makeStatelessRequest(env.key.secret, "events/stream", {
					name: "alert.triggered",
				}),
				Context.empty(),
			)
			const streamBody = await streamRes.json<{
				error: { code: number; data?: { feature?: string; value?: string } }
			}>()
			expect(streamBody.error.code).toBe(MCP_EVENTS_ERROR_CODES.unsupported)
			expect(streamBody.error.data).toEqual({ feature: "delivery", value: "push" })

			const unsubRes = await env.handler(
				makeStatelessRequest(env.key.secret, "events/unsubscribe", {
					subscriptionId: "sub_123",
				}),
				Context.empty(),
			)
			const unsubBody = await unsubRes.json<{
				error: { code: number; data?: { feature?: string; value?: string } }
			}>()
			expect(unsubBody.error.code).toBe(MCP_EVENTS_ERROR_CODES.unsupported)
			expect(unsubBody.error.data).toEqual({ feature: "delivery", value: "webhook" })
		} finally {
			await env.dispose()
		}
	})

	it("hides events and returns FORBIDDEN (-32024) when caller lacks telemetry:read permission", async () => {
		const env = await setupTestServer({
			deploymentsEnabled: true,
			metadataJson: {
				source: "maple_cli",
				roles: ["org:custom"],
				permissions: [...Policy.encodePermissions([])],
				deviceName: "laptop",
			},
		})
		try {
			const listRes = await env.handler(
				makeStatelessRequest(env.key.secret, "events/list"),
				Context.empty(),
			)
			expect(listRes.status).toBe(200)
			const listed = await listRes.json<{ result: { events: ReadonlyArray<unknown> } }>()
			expect(listed.result.events).toEqual([])

			const pollRes = await env.handler(
				makeStatelessRequest(env.key.secret, "events/poll", {
					name: "alert.triggered",
					cursor: null,
				}),
				Context.empty(),
			)
			expect(pollRes.status).toBe(200)
			const polled = await pollRes.json<{ error: { code: number } }>()
			expect(polled.error.code).toBe(MCP_EVENTS_ERROR_CODES.forbidden)
		} finally {
			await env.dispose()
		}
	})

	it("records an OpenTelemetry MCP server span for events/poll", async () => {
		const env = await setupTestServer()
		const spans: Array<Tracer.NativeSpan> = []
		const tracer = Tracer.make({
			span(options) {
				const span = new Tracer.NativeSpan(options)
				spans.push(span)
				return span
			},
		})
		try {
			const res = await env.handler(
				makeStatelessRequest(env.key.secret, "events/poll", {
					name: "alert.triggered",
					cursor: null,
				}),
				Context.make(Tracer.Tracer, tracer),
			)
			expect(res.status).toBe(200)
			const pollSpan = Option.getOrUndefined(
				Arr.findFirst(spans, (span) => span.name === "events/poll alert.triggered"),
			)
			expect(pollSpan).toBeDefined()
			expect(pollSpan?.attributes.get("mcp.method.name")).toBe("events/poll")
			expect(pollSpan?.attributes.get("maple.mcp.event.name")).toBe("alert.triggered")
			expect(pollSpan?.attributes.get("mcp.protocol.version")).toBe("2026-07-28")
		} finally {
			await env.dispose()
		}
	})
})
