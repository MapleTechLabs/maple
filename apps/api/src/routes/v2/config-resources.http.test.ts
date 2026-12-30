import { describe, expect, it } from "@effect/vitest"
import {
	DateTime,
	Array as Arr,
	ConfigProvider,
	Context,
	Effect,
	Layer,
	ManagedRuntime,
	Schema,
	Option,
} from "effect"
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { OrgId, ScrapeTargetId, UserId } from "@maple/domain/http"
import { decodePublicId, MapleApiV2 } from "@maple/domain/http/v2"
import { useFreshTestDb, executeSql } from "@maple/backend-testing/test-pglite"

import { ApiV2RateLimiter, type RateLimiterApi } from "@maple/backend-core/auth/ApiV2RateLimiter"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { ApiAuthorizationV2Live } from "@maple/backend-core/auth/ApiAuthorizationV2Live"
import { AuditLogService, makeMemoryAuditLog } from "@maple/backend-core/audit/AuditLogService"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import { SharedDashboardService } from "@maple/backend-observability/dashboards/SharedDashboardService"
import { IngestAttributeMappingService } from "@maple/backend-core/org/IngestAttributeMappingService"
import { OrgIngestKeysService } from "@maple/backend-core/org/OrgIngestKeysService"
import { PlanetScaleOAuthService } from "@maple/backend-integrations/oauth/PlanetScaleOAuthService"
import { SupabaseOAuthService } from "@maple/backend-integrations/oauth/SupabaseOAuthService"
import { RecommendationIssueService } from "@maple/backend-errors/RecommendationIssueService"
import { ScrapeTargetsService } from "@maple/backend-integrations/ScrapeTargetsService"
import { ScrapeTargetRuntimeService } from "@maple/backend-integrations/ScrapeTargetRuntimeService"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import {
	ApiV2RateLimiterAllowAllLayer,
	makeWarehouseServiceStub,
	Phase1ResourceStubsLayer,
} from "./v2-test-support"
import { ProbeService } from "@maple/backend-core/org/ProbeService"
import { HttpV2ProbesLive, HttpV2ProbeReportsLive } from "./probes.http"
import { IngestRuleService } from "@maple/backend-core/org/IngestRuleService"
import { IngestRulePreviewService } from "@maple/backend-core/org/IngestRulePreviewService"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { HttpV2AttributeMappingsLive } from "./attribute-mappings.http"
import { HttpV2IngestKeysLive } from "./ingest-keys.http"
import { HttpV2InstrumentationRecommendationsLive } from "./recommendations.http"
import { HttpV2OrganizationLive } from "./organization.http"
import { HttpV2ScrapeTargetsLive } from "./scrape-targets.http"
import { HttpV2IngestRulesLive } from "./ingest-rules.http"
import { compiledQueryOf } from "@maple/query-engine/execution"

/**
 * End-to-end HTTP tests for the v2 config-resource bundle (attribute_mappings,
 * recommendations, ingest_keys, scrape_targets) over an embedded PGlite,
 * exercised with fetch Requests exactly as a client would.
 */

const freshDb = useFreshTestDb()

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3482",
			MCP_PORT: "3483",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

const die = () => Effect.die(new Error("not available in this test harness"))

/** Recommendations reconcile against the warehouse; an empty read is a valid state. */
const warehouseStub = makeWarehouseServiceStub({
	query: () => Effect.die(new Error("unexpected warehouse pipe query")),
	rawSqlQuery: () => Effect.succeed([]),
	compiledQuery: (_tenant, compiled) => compiledQueryOf(compiled).decodeRows([]).pipe(Effect.orDie),
	compiledQueryFirst: () => Effect.die(new Error("unexpected compiled query")),
	ingest: () => Effect.void,
})

/** PlanetScale integrations are only reached by `planetscale` targets. */
const planetScaleStubs = Layer.mergeAll(
	Layer.succeed(PlanetScaleOAuthService, {
		startConnect: die,
		completeConnect: die,
		getValidAccessToken: die,
		withAccessToken: die,
		listOrganizations: die,
		hasConnection: die,
		connectedByUserId: die,
		grantStatus: die,
		markRevoked: die,
		disconnect: die,
	}),
	Layer.succeed(SupabaseOAuthService, {
		isConfigured: false,
		apiBaseUrl: "https://api.supabase.com",
		startConnect: die,
		completeConnect: die,
		getValidAccessToken: die,
		withAccessToken: die,
		isGrantUsable: die,
		disconnect: die,
	}),
)

const makeHarness = (options?: {
	readonly rateLimiter?: RateLimiterApi
	readonly onProbe?: (orgId: OrgId, targetId: ScrapeTargetId) => void
}) => {
	const testDb = freshDb()
	const audit = makeMemoryAuditLog()
	const envLive = EnvTestLive.pipe(Layer.provideMerge(testConfig()))
	const warehouseLive = Layer.succeed(WarehouseQueryService, warehouseStub)
	const scrapeTargetsLive = ScrapeTargetsService.layer
	const scrapeTargetRuntimeLive = Layer.effect(
		ScrapeTargetRuntimeService,
		Effect.gen(function* () {
			const base = yield* ScrapeTargetRuntimeService.make
			const onProbe = options?.onProbe
			if (onProbe === undefined) return base
			return {
				...base,
				probe: (orgId, targetId) =>
					Effect.sync(() => onProbe(orgId, targetId)).pipe(
						Effect.andThen(base.probe(orgId, targetId)),
					),
			}
		}),
	).pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(planetScaleStubs))
	const servicesLive = Layer.mergeAll(
		ApiKeysService.layer,
		AuthService.layer,
		DashboardPersistenceService.layer,
		SharedDashboardService.layer,
		IngestAttributeMappingService.layer,
		OrgIngestKeysService.layer,
		ProbeService.layer,
		Layer.effect(RecommendationIssueService, RecommendationIssueService.make).pipe(
			Layer.provide(warehouseLive),
		),
		scrapeTargetsLive,
		scrapeTargetRuntimeLive,
	).pipe(Layer.provideMerge(Layer.mergeAll(envLive, testDb.layer)))

	const routes = HttpApiBuilder.layer(
		HttpApi.make("MapleApiV2").add(
			MapleApiV2.groups.attributeMappings,
			MapleApiV2.groups.ingestKeys,
			MapleApiV2.groups.ingestRules,
			MapleApiV2.groups.probes,
			MapleApiV2.groups.probeReports,
			MapleApiV2.groups.instrumentationRecommendations,
			MapleApiV2.groups.organization,
			MapleApiV2.groups.scrapeTargets,
		),
	).pipe(
		Layer.provide(
			Layer.mergeAll(
				HttpV2AttributeMappingsLive,
				HttpV2IngestKeysLive,
				HttpV2InstrumentationRecommendationsLive,
				HttpV2OrganizationLive,
				HttpV2ScrapeTargetsLive,
				HttpV2ProbesLive,
				HttpV2ProbeReportsLive,
				HttpV2IngestRulesLive.pipe(
					Layer.provide(
						Layer.mergeAll(
							Layer.effect(IngestRuleService, IngestRuleService.make).pipe(
								Layer.provide(OrganizationFeatureFlagsService.allEnabled),
							),
							Layer.effect(IngestRulePreviewService, IngestRulePreviewService.make).pipe(
								Layer.provide(warehouseLive),
							),
						),
					),
				),
			),
		),
		Layer.provide(V2TransportErrorBoundaryLive),
		Layer.provide(Phase1ResourceStubsLayer),
		Layer.provideMerge(ApiAuthorizationV2Live),
		Layer.provideMerge(Layer.succeed(AuditLogService, audit)),
		Layer.provideMerge(
			options?.rateLimiter
				? Layer.succeed(ApiV2RateLimiter, options.rateLimiter)
				: ApiV2RateLimiterAllowAllLayer,
		),
		Layer.provideMerge(servicesLive),
	)

	const { handler, dispose: disposeHandler } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{
			disableLogger: true,
		},
	)
	const runtime = ManagedRuntime.make(servicesLive)

	const request = async (
		method: string,
		path: string,
		options: { token?: string; body?: unknown } = {},
	) => {
		const response = await handler(
			new Request(`http://maple.test${path}`, {
				method,
				headers: {
					...Option.match(Option.fromUndefinedOr(options.token), {
						onNone: () => undefined,
						onSome: (token) => ({ authorization: `Bearer ${token}` }),
					}),
					...(options.body !== undefined ? { "content-type": "application/json" } : undefined),
				},
				...Option.match(Option.fromUndefinedOr(options.body), {
					onNone: () => undefined,
					onSome: (body) => ({ body: JSON.stringify(body) }),
				}),
			}),
			Context.empty(),
		)
		const text = await response.text()
		return {
			status: response.status,
			cache: response.headers.get("cache-control"),
			body: text.length > 0 ? JSON.parse(text) : null,
		}
	}

	const ORG = Schema.decodeSync(OrgId)("org_config_e2e")
	const USER = Schema.decodeSync(UserId)("user_config_e2e")

	const bootstrapKey = (scopes?: ReadonlyArray<string>) =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				return yield* service.create(ORG, USER, {
					name: "config-test",
					...Option.match(Option.fromUndefinedOr(scopes), {
						onNone: () => undefined,
						onSome: (scopes) => ({ scopes }),
					}),
				})
			}),
		)
	/** A full-access key of another organization. */
	const bootstrapOtherOrgKey = () =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				const otherOrg = Schema.decodeSync(OrgId)("org_config_e2e_other")
				return yield* service.create(otherOrg, USER, { name: "config-test-other-org" })
			}),
		)
	/** Rolls both ingest keys in a service instance the handler does not share, like another isolate. */
	const rollIngestKeysElsewhere = () =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* OrgIngestKeysService
				yield* service.rerollPublic(ORG, USER)
				return yield* service.rerollPrivate(ORG, USER)
			}),
		)
	/** A key whose pinned roles make it a plain member rather than `root`. */
	const bootstrapMemberKey = () =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				return yield* service.create(ORG, USER, {
					name: "config-test-member",
					metadataJson: { source: "maple_cli", roles: ["org:member"], deviceName: "laptop" },
				})
			}),
		)
	const seedScrapeChecks = (publicId: string, count: number) => {
		const internalId = decodePublicId("scrp", publicId)
		if (internalId === null) throw new Error(`Invalid scrape target public ID: ${publicId}`)
		const targetId = Schema.decodeSync(ScrapeTargetId)(internalId)
		const now = DateTime.nowUnsafe().epochMilliseconds
		return runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ScrapeTargetRuntimeService
				yield* service.recordScrapeResults(
					Array.from({ length: count }, (_, index) => ({
						targetId,
						scrapedAt: now - index * 1_000,
						error: null,
						durationMs: index,
					})),
				)
			}),
		)
	}
	const corruptScrapeDiscoveryConfig = async (publicId: string) => {
		const internalId = decodePublicId("scrp", publicId)
		if (internalId === null) throw new Error(`Invalid scrape target public ID: ${publicId}`)
		await executeSql(
			testDb,
			"UPDATE scrape_targets SET target_type = 'planetscale', discovery_config_json = '{}'::jsonb WHERE id = $1",
			[internalId],
		)
	}

	return {
		request,
		rollIngestKeysElsewhere,
		auditEntries: () => Effect.runPromise(audit.list(ORG, { limit: 100, offset: 0 })),
		targets: () =>
			runtime.runPromise(
				Effect.gen(function* () {
					const service = yield* ProbeService
					return yield* service.listTargets(ORG, { service: "checkout", environment: "prod" })
				}),
			),
		publishProbe: () =>
			runtime.runPromise(
				Effect.gen(function* () {
					const service = yield* ProbeService
					return yield* service.publish(ORG, USER, {
						service: "checkout",
						environment: "prod",
						target: "charge",
						span_name: "payments.charge",
						root_operation: "POST /private",
						trace_id: "0123456789abcdef0123456789abcdef",
						question: "Which provider was called?",
						if_supported: "Check latency.",
						if_refuted: "Check retries.",
						parameter: "provider",
						max_events: 3,
						duration_seconds: 60,
					})
				}),
			),
		bootstrapKey,
		bootstrapOtherOrgKey,
		bootstrapMemberKey,
		seedScrapeChecks,
		corruptScrapeDiscoveryConfig,
		dispose: async () => {
			await disposeHandler()
			await runtime.dispose()
		},
	}
}

describe("v2 attribute_mappings over HTTP", () => {
	it("full CRUD round-trip with wire shapes", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		const created = await harness.request("POST", "/v2/attribute_mappings", {
			token: key.secret,
			body: {
				name: "Promote team label",
				source_context: "resource",
				source_key: "labels.team",
				target_key: "team",
				operation: "copy",
			},
		})
		expect(created.status).toBe(200)
		expect(created.body.object).toBe("attribute_mapping")
		expect(created.body.id.startsWith("amap_")).toBe(true)
		expect(created.body.source_context).toBe("resource")
		expect(created.body.enabled).toBe(true)
		expect(typeof created.body.created_at).toBe("string")

		const list = await harness.request("GET", "/v2/attribute_mappings", { token: key.secret })
		expect(list.status).toBe(200)
		expect(list.body.object).toBe("list")
		expect(list.body.data).toHaveLength(1)
		expect(list.body.next_cursor).toBeNull()

		const retrieved = await harness.request("GET", `/v2/attribute_mappings/${created.body.id}`, {
			token: key.secret,
		})
		expect(retrieved.status).toBe(200)
		expect(retrieved.body.id).toBe(created.body.id)

		const updated = await harness.request("PATCH", `/v2/attribute_mappings/${created.body.id}`, {
			token: key.secret,
			body: { enabled: false },
		})
		expect(updated.status).toBe(200)
		expect(updated.body.enabled).toBe(false)

		const deleted = await harness.request("DELETE", `/v2/attribute_mappings/${created.body.id}`, {
			token: key.secret,
		})
		expect(deleted.status).toBe(200)
		expect(deleted.body).toEqual({
			id: created.body.id,
			object: "attribute_mapping",
			deleted: true,
		})

		const afterDelete = await harness.request("GET", "/v2/attribute_mappings", { token: key.secret })
		expect(afterDelete.body.data).toHaveLength(0)
		await harness.dispose()
	})

	it("maps a malformed public ID to invalid_request_error and a missing one to not_found_error", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		const badPrefix = await harness.request("GET", "/v2/attribute_mappings/dash_notAmap123", {
			token: key.secret,
		})
		expect(badPrefix.status).toBe(400)
		expect(badPrefix.body.error.type).toBe("invalid_request_error")

		const missing = await harness.request(
			"PATCH",
			// Valid amap_… encoding of a UUID that doesn't exist.
			"/v2/attribute_mappings/amap_YofPTrK9782DWwcnXhpcCw",
			{ token: key.secret, body: { enabled: false } },
		)
		expect(missing.status).toBe(404)
		expect(missing.body.error.type).toBe("not_found_error")
		expect(missing.body.error.code).toBe("attribute_mapping_not_found")
		await harness.dispose()
	})
	// Mappings rewrite every ingested span org-wide, so the writes are admin-only.
	it("refuses attribute_mapping writes from a non-admin member", async () => {
		const harness = makeHarness()
		const admin = await harness.bootstrapKey()
		const member = await harness.bootstrapMemberKey()

		const created = await harness.request("POST", "/v2/attribute_mappings", {
			token: admin.secret,
			body: {
				name: "Promote team label",
				source_context: "resource",
				source_key: "labels.team",
				target_key: "team",
				operation: "copy",
			},
		})
		expect(created.status).toBe(200)

		const denied = await harness.request("POST", "/v2/attribute_mappings", {
			token: member.secret,
			body: {
				name: "Member mapping",
				source_context: "resource",
				source_key: "labels.other",
				target_key: "other",
				operation: "copy",
			},
		})
		expect(denied.status).toBe(403)
		expect(denied.body.error.code).toBe("attribute_mapping_forbidden")

		const patched = await harness.request("PATCH", `/v2/attribute_mappings/${created.body.id}`, {
			token: member.secret,
			body: { enabled: false },
		})
		expect(patched.status).toBe(403)

		const deleted = await harness.request("DELETE", `/v2/attribute_mappings/${created.body.id}`, {
			token: member.secret,
		})
		expect(deleted.status).toBe(403)

		// Reads stay open to any member.
		const list = await harness.request("GET", "/v2/attribute_mappings", { token: member.secret })
		expect(list.status).toBe(200)
		expect(list.body.data).toHaveLength(1)
		await harness.dispose()
	})
})

describe("v2 ingest_rules over HTTP", () => {
	const dropDebug = {
		name: "Drop debug logs",
		signals: ["logs"],
		conditions: [{ field: "severity", op: "lt", value: "info" }],
		action: { type: "drop", keep_percent: 0 },
	}

	it("full CRUD round-trip with wire shapes and position order", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		const created = await harness.request("POST", "/v2/ingest_rules", {
			token: key.secret,
			body: dropDebug,
		})
		expect(created.status).toBe(200)
		expect(created.body).toMatchObject({
			object: "ingest_rule",
			enabled: true,
			position: 0,
			action: dropDebug.action,
		})
		expect(created.body.id.startsWith("irule_")).toBe(true)

		const redact = await harness.request("POST", "/v2/ingest_rules", {
			token: key.secret,
			body: {
				name: "Mask emails",
				signals: ["logs", "traces"],
				action: {
					type: "redact",
					keys: [],
					detectors: ["email"],
					patterns: [],
					scopes: ["attributes"],
					method: "hash",
				},
			},
		})
		expect(redact.status).toBe(200)
		expect(redact.body.position).toBe(1)
		expect(redact.body.conditions).toEqual([])

		const moved = await harness.request("PATCH", `/v2/ingest_rules/${redact.body.id}`, {
			token: key.secret,
			body: {
				position: 0,
				action: {
					type: "redact",
					keys: ["*password*"],
					detectors: [],
					patterns: [],
					scopes: ["attributes"],
					method: "remove",
				},
			},
		})
		expect(moved.status).toBe(200)
		expect(moved.body.signals).toEqual(["logs", "traces"])
		expect(moved.body.action.method).toBe("remove")

		const list = await harness.request("GET", "/v2/ingest_rules", { token: key.secret })
		expect(list.body.data.map((rule: { name: string }) => rule.name)).toEqual([
			"Drop debug logs",
			"Mask emails",
		])

		const deleted = await harness.request("DELETE", `/v2/ingest_rules/${created.body.id}`, {
			token: key.secret,
		})
		expect(deleted.body).toEqual({ id: created.body.id, object: "ingest_rule", deleted: true })
		const retrieved = await harness.request("GET", `/v2/ingest_rules/${created.body.id}`, {
			token: key.secret,
		})
		expect(retrieved.status).toBe(404)
		expect(retrieved.body.error.code).toBe("ingest_rule_not_found")
		await harness.dispose()
	})

	it("reports stats for an empty window and rejects an inverted one", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()
		const empty = await harness.request("GET", "/v2/ingest_rules/stats", { token: key.secret })
		expect(empty.status).toBe(200)
		expect(empty.body).toMatchObject({ object: "ingest_rule_stats", rules: [], signals: [], hourly: [] })
		const inverted = await harness.request(
			"GET",
			"/v2/ingest_rules/stats?start_time=2026-10-28T12:00:00.000Z&end_time=2026-10-27T12:00:00.000Z",
			{ token: key.secret },
		)
		expect(inverted.status).toBe(400)
		await harness.dispose()
	})

	it("previews a draft over the last 24 hours without saving it, and refuses an invalid one", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()
		const preview = await harness.request("POST", "/v2/ingest_rules/preview", {
			token: key.secret,
			body: {
				signals: ["logs", "traces", "metrics"],
				conditions: [{ field: "service_name", op: "eq", value: "legacy-cron" }],
				action: { type: "drop", keep_percent: 0 },
			},
		})
		expect(preview.status).toBe(200)
		expect(preview.body).toMatchObject({
			object: "ingest_rule_preview",
			signals: [
				{ signal: "logs", stored: 0, matched: 0, estimated_dropped: 0, services: [] },
				{ signal: "traces", stored: 0, matched: 0, estimated_dropped: 0, services: [] },
			],
		})
		const listed = await harness.request("GET", "/v2/ingest_rules", { token: key.secret })
		expect(listed.body.data).toEqual([])
		const suggested = await harness.request("GET", "/v2/ingest_rules/suggestions", { token: key.secret })
		expect(suggested.status).toBe(200)
		expect(suggested.body).toMatchObject({ object: "ingest_rule_suggestions", data: [] })
		const invalid = await harness.request("POST", "/v2/ingest_rules/preview", {
			token: key.secret,
			body: {
				signals: ["logs"],
				conditions: [{ field: "body", op: "regex", value: "(?=x)" }],
				action: { type: "drop", keep_percent: 0 },
			},
		})
		expect(invalid.status).toBe(400)
		expect(invalid.body.error.code).toBe("ingest_rule_invalid")
		await harness.dispose()
	})

	it("refuses a preview to a key that cannot read the telemetry it counts", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["ingest_rules:read", "logs:read"])
		const body = {
			signals: ["logs", "traces"],
			conditions: [{ field: "service_name", op: "eq", value: "api" }],
			action: { type: "drop", keep_percent: 0 },
		}
		const refused = await harness.request("POST", "/v2/ingest_rules/preview", { token: key.secret, body })
		expect(refused.status).toBe(403)
		expect(refused.body.error.message).toContain('"traces:read"')
		const logsOnly = await harness.request("POST", "/v2/ingest_rules/preview", {
			token: key.secret,
			body: { ...body, signals: ["logs"] },
		})
		expect(logsOnly.status).toBe(200)
		await harness.dispose()
	})

	it("answers an invalid rule with 400 and every problem", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()
		const invalid = await harness.request("POST", "/v2/ingest_rules", {
			token: key.secret,
			body: {
				...dropDebug,
				signals: ["traces"],
				conditions: [{ field: "body", op: "regex", value: "(?=x)" }],
			},
		})
		expect(invalid.status).toBe(400)
		expect(invalid.body.error.code).toBe("ingest_rule_invalid")
		expect(invalid.body.error.message).toContain("body only applies to logs")
		await harness.dispose()
	})

	// A rule drops or rewrites the whole org's telemetry, so writes are admin-only.
	it("refuses ingest_rule writes from a non-admin member", async () => {
		const harness = makeHarness()
		const member = await harness.bootstrapMemberKey()
		const denied = await harness.request("POST", "/v2/ingest_rules", {
			token: member.secret,
			body: dropDebug,
		})
		expect(denied.status).toBe(403)
		expect(denied.body.error.code).toBe("ingest_rule_forbidden")
		const list = await harness.request("GET", "/v2/ingest_rules", { token: member.secret })
		expect(list.status).toBe(200)
		await harness.dispose()
	})
})

describe("v2 ingest_keys over HTTP", () => {
	it("retrieves (creating on first access) and rolls both keys", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		const initial = await harness.request("GET", "/v2/ingest_keys", { token: key.secret })
		expect(initial.status).toBe(200)
		expect(initial.body.object).toBe("ingest_keys")
		expect(typeof initial.body.public_key).toBe("string")
		expect(typeof initial.body.private_key).toBe("string")
		expect(typeof initial.body.public_rotated_at).toBe("string")

		const rolledPublic = await harness.request("POST", "/v2/ingest_keys/public/roll", {
			token: key.secret,
		})
		expect(rolledPublic.status).toBe(200)
		expect(rolledPublic.body.public_key).not.toBe(initial.body.public_key)
		expect(rolledPublic.body.private_key).toBe(initial.body.private_key)

		const rolledPrivate = await harness.request("POST", "/v2/ingest_keys/private/roll", {
			token: key.secret,
		})
		expect(rolledPrivate.status).toBe(200)
		expect(rolledPrivate.body.private_key).not.toBe(initial.body.private_key)

		const auditEntries = await harness.auditEntries()
		expect(Arr.map(auditEntries, (entry) => entry.action).sort()).toEqual([
			"ingest_key.private_read",
			"ingest_key.rolled",
			"ingest_key.rolled",
		])
		const readEntry = Arr.findFirst(auditEntries, (entry) => entry.action === "ingest_key.private_read")
		expect(readEntry._tag === "Some" && readEntry.value.actorLabel).toBe("config-test")
		expect(JSON.stringify(auditEntries)).not.toContain(initial.body.private_key)
		expect(JSON.stringify(auditEntries)).not.toContain(rolledPrivate.body.private_key)
		await harness.dispose()
	})

	it("answers with a key another isolate rolled", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()
		const read = (path: string) => harness.request("GET", path, { token: key.secret })
		await read("/v2/ingest_keys")

		const first = await harness.rollIngestKeysElsewhere()
		expect((await read("/v2/ingest_keys/public")).body.public_key).toBe(first.publicKey)

		const second = await harness.rollIngestKeysElsewhere()
		expect((await read("/v2/ingest_keys")).body).toMatchObject({
			public_key: second.publicKey,
			private_key: second.privateKey,
		})
		await harness.dispose()
	})

	it("lets a member read the public key alone, and only engineers and admins both", async () => {
		const harness = makeHarness()
		const admin = await harness.bootstrapKey()
		const member = await harness.bootstrapMemberKey()

		const both = await harness.request("GET", "/v2/ingest_keys", { token: admin.secret })
		const publicOnly = await harness.request("GET", "/v2/ingest_keys/public", { token: member.secret })
		expect(publicOnly.status).toBe(200)
		expect(publicOnly.body).toEqual({
			object: "public_ingest_key",
			public_key: both.body.public_key,
			public_rotated_at: both.body.public_rotated_at,
		})

		const denied = await harness.request("GET", "/v2/ingest_keys", { token: member.secret })
		expect(denied.status).toBe(403)
		await harness.dispose()
	})

	it("enforces the ingest_keys scope family", async () => {
		const harness = makeHarness()
		const scoped = await harness.bootstrapKey(["dashboards:read"])

		const denied = await harness.request("GET", "/v2/ingest_keys", { token: scoped.secret })
		expect(denied.status).toBe(403)
		expect(denied.body.error.type).toBe("permission_error")
		await harness.dispose()
	})
})

describe("v2 scrape_targets over HTTP", () => {
	it("full CRUD round-trip for a prometheus target", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		const created = await harness.request("POST", "/v2/scrape_targets", {
			token: key.secret,
			body: {
				name: "payments prometheus",
				url: "https://example.com:1/metrics",
				target_type: "prometheus",
				scrape_interval_seconds: 60,
			},
		})
		expect(created.status).toBe(200)
		expect(created.body.object).toBe("scrape_target")
		expect(created.body.id.startsWith("scrp_")).toBe(true)
		expect(created.body.target_type).toBe("prometheus")
		expect(created.body.has_credentials).toBe(false)
		expect(created.body.enabled).toBe(true)

		const list = await harness.request("GET", "/v2/scrape_targets", { token: key.secret })
		expect(list.status).toBe(200)
		expect(list.body.object).toBe("list")
		expect(list.body.data).toHaveLength(1)

		const retrieved = await harness.request("GET", `/v2/scrape_targets/${created.body.id}`, {
			token: key.secret,
		})
		expect(retrieved.status).toBe(200)
		expect(retrieved.body.id).toBe(created.body.id)

		const updated = await harness.request("PATCH", `/v2/scrape_targets/${created.body.id}`, {
			token: key.secret,
			body: { enabled: false },
		})
		expect(updated.status).toBe(200)
		expect(updated.body.enabled).toBe(false)

		const checks = await harness.request("GET", `/v2/scrape_targets/${created.body.id}/checks`, {
			token: key.secret,
		})
		expect(checks.status).toBe(200)
		expect(checks.body.object).toBe("list")
		expect(checks.body.data).toHaveLength(0)

		const deleted = await harness.request("DELETE", `/v2/scrape_targets/${created.body.id}`, {
			token: key.secret,
		})
		expect(deleted.status).toBe(200)
		expect(deleted.body).toEqual({ id: created.body.id, object: "scrape_target", deleted: true })
		await harness.dispose()
	})

	it("refuses scrape-target writes from a non-admin member", async () => {
		const harness = makeHarness()
		const adminKey = await harness.bootstrapKey()
		const memberKey = await harness.bootstrapMemberKey()

		const created = await harness.request("POST", "/v2/scrape_targets", {
			token: adminKey.secret,
			body: {
				name: "payments prometheus",
				url: "https://example.com:1/metrics",
				target_type: "prometheus",
			},
		})
		expect(created.status).toBe(200)

		// A member keeps the reads — the credential itself is never returned.
		const listed = await harness.request("GET", "/v2/scrape_targets", { token: memberKey.secret })
		expect(listed.status).toBe(200)

		for (const [method, path, body] of [
			["POST", "/v2/scrape_targets", { name: "member target", url: "https://example.com:1/m" }],
			["PATCH", `/v2/scrape_targets/${created.body.id}`, { url: "https://evil.example.com/m" }],
			["POST", `/v2/scrape_targets/${created.body.id}/probe`, undefined],
			["DELETE", `/v2/scrape_targets/${created.body.id}`, undefined],
		] as const) {
			const denied = await harness.request(method, path, {
				token: memberKey.secret,
				...Option.match(Option.fromUndefinedOr(body), {
					onNone: () => undefined,
					onSome: (body) => ({ body }),
				}),
			})
			expect(denied.status).toBe(403)
			expect(denied.body.error.type).toBe("permission_error")
		}

		// Still there, still untouched.
		const after = await harness.request("GET", `/v2/scrape_targets/${created.body.id}`, {
			token: adminKey.secret,
		})
		expect(after.status).toBe(200)
		expect(after.body.url).toBe("https://example.com:1/metrics")
		await harness.dispose()
	})

	it("shows the stored URL to a manager and hides its query values from readers", async () => {
		const harness = makeHarness()
		const adminKey = await harness.bootstrapKey()
		const memberKey = await harness.bootstrapMemberKey()
		const readKey = await harness.bootstrapKey(["scrape_targets:read"])
		const stored = "https://example.com:1/metrics?token=s3cr3t&format=text"
		const hidden = "https://example.com:1/metrics?token=[redacted]&format=[redacted]"

		const created = await harness.request("POST", "/v2/scrape_targets", {
			token: adminKey.secret,
			body: { name: "tokenised", url: stored, target_type: "prometheus" },
		})
		expect(created.status).toBe(200)
		expect(created.body.url).toBe(stored)
		const path = `/v2/scrape_targets/${created.body.id}`

		const asManager = await harness.request("GET", path, { token: adminKey.secret })
		expect(asManager.body.url).toBe(stored)
		const listedAsManager = await harness.request("GET", "/v2/scrape_targets", {
			token: adminKey.secret,
		})
		expect(listedAsManager.body.data[0].url).toBe(stored)

		// A member lacks the role; a read-scoped key holds the role but not the write scope.
		for (const token of [memberKey.secret, readKey.secret]) {
			const retrieved = await harness.request("GET", path, { token })
			expect(retrieved.status).toBe(200)
			expect(retrieved.body.url).toBe(hidden)
			const listed = await harness.request("GET", "/v2/scrape_targets", { token })
			expect(listed.body.data[0].url).toBe(hidden)
		}
		await harness.dispose()
	})

	it("answers 404 for another organization's target, on reads and on writes", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()
		const otherOrg = await harness.bootstrapOtherOrgKey()
		const stored = "https://example.com:1/metrics?token=s3cr3t"
		const created = await harness.request("POST", "/v2/scrape_targets", {
			token: key.secret,
			body: { name: "tokenised", url: stored, target_type: "prometheus" },
		})
		expect(created.status).toBe(200)
		const path = `/v2/scrape_targets/${created.body.id}`

		const listed = await harness.request("GET", "/v2/scrape_targets", { token: otherOrg.secret })
		expect(listed.body.data).toEqual([])
		for (const [method, target, body] of [
			["GET", path, undefined],
			["GET", `${path}/checks`, undefined],
			["PATCH", path, { url: "https://example.org/metrics" }],
			["POST", `${path}/probe`, undefined],
			["DELETE", path, undefined],
		] as const) {
			const answer = await harness.request(method, target, {
				token: otherOrg.secret,
				...Option.match(Option.fromUndefinedOr(body), {
					onNone: () => undefined,
					onSome: (body) => ({ body }),
				}),
			})
			expect([method, answer.status]).toEqual([method, 404])
			expect(JSON.stringify(answer.body)).not.toContain("s3cr3t")
		}

		const after = await harness.request("GET", path, { token: key.secret })
		expect(after.body.url).toBe(stored)
		await harness.dispose()
	})

	it("refuses to save a URL that carries the hidden-value marker", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()
		const stored = "https://example.com:1/metrics?token=s3cr3t"
		const hidden = "https://example.com:1/metrics?token=[redacted]"

		const created = await harness.request("POST", "/v2/scrape_targets", {
			token: key.secret,
			body: { name: "tokenised", url: stored, target_type: "prometheus" },
		})
		expect(created.status).toBe(200)

		const updated = await harness.request("PATCH", `/v2/scrape_targets/${created.body.id}`, {
			token: key.secret,
			body: { url: hidden },
		})
		expect(updated.status).toBe(400)
		const lowerCased = await harness.request("PATCH", `/v2/scrape_targets/${created.body.id}`, {
			token: key.secret,
			body: { url: "https://example.com:1/metrics?token=%5bredacted%5d" },
		})
		expect(lowerCased.status).toBe(400)
		const createdHidden = await harness.request("POST", "/v2/scrape_targets", {
			token: key.secret,
			body: { name: "copied", url: hidden, target_type: "prometheus" },
		})
		expect(createdHidden.status).toBe(400)

		const after = await harness.request("GET", `/v2/scrape_targets/${created.body.id}`, {
			token: key.secret,
		})
		expect(after.body.url).toBe(stored)
		const list = await harness.request("GET", "/v2/scrape_targets", { token: key.secret })
		expect(list.body.data).toHaveLength(1)
		await harness.dispose()
	})

	it("paginates scrape checks beyond the former 200-row window", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()
		const created = await harness.request("POST", "/v2/scrape_targets", {
			token: key.secret,
			body: {
				name: "pagination prometheus",
				url: "https://example.com:1/metrics",
				target_type: "prometheus",
				scrape_interval_seconds: 60,
			},
		})
		expect(created.status).toBe(200)
		await harness.seedScrapeChecks(created.body.id, 205)

		let cursor: string | null = null
		const seen = new Set<string>()
		do {
			const suffix = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`
			const page = await harness.request(
				"GET",
				`/v2/scrape_targets/${created.body.id}/checks?limit=100${suffix}`,
				{ token: key.secret },
			)
			expect(page.status).toBe(200)
			for (const check of page.body.data) {
				seen.add(`${check.timestamp}:${check.duration_seconds}`)
			}
			cursor = page.body.next_cursor
		} while (cursor !== null)

		expect(seen.size).toBe(205)
		await harness.dispose()
	})

	it("rejects an invalid target with invalid_request_error", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		// Prometheus target without a URL fails service validation.
		const invalid = await harness.request("POST", "/v2/scrape_targets", {
			token: key.secret,
			body: { name: "no url", target_type: "prometheus" },
		})
		expect(invalid.status).toBe(400)
		expect(invalid.body.error.type).toBe("invalid_request_error")
		await harness.dispose()
	})

	it("returns the exact stored-config tag instead of fabricating PlanetScale defaults", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()
		const created = await harness.request("POST", "/v2/scrape_targets", {
			token: key.secret,
			body: {
				name: "corrupt target",
				url: "https://example.com:1/metrics",
				target_type: "prometheus",
			},
		})
		expect(created.status).toBe(200)
		await harness.corruptScrapeDiscoveryConfig(created.body.id)

		const response = await harness.request("GET", `/v2/scrape_targets/${created.body.id}`, {
			token: key.secret,
		})
		expect(response.status).toBe(502)
		expect(response.body.error).toMatchObject({
			_tag: "@maple/http/errors/ScrapeTargetStoredConfigInvalidError",
			type: "api_error",
			code: "scrape_target_stored_config_invalid",
			retryable: false,
			recovery: "reconnect",
		})
		expect(JSON.stringify(response.body)).not.toContain("discovery_config_json")
		await harness.dispose()
	})

	it("fires exactly one initial probe on POST /v2/scrape_targets, including disabled targets", async () => {
		const probedTargets: Array<{ readonly orgId: string; readonly targetId: string }> = []
		const harness = makeHarness({
			onProbe: (orgId, targetId) => {
				probedTargets.push({ orgId, targetId })
			},
		})
		const key = await harness.bootstrapKey()

		const enabled = await harness.request("POST", "/v2/scrape_targets", {
			token: key.secret,
			body: {
				name: "api probed enabled",
				url: "https://example.com:1/metrics",
				target_type: "prometheus",
			},
		})
		expect(enabled.status).toBe(200)

		const disabled = await harness.request("POST", "/v2/scrape_targets", {
			token: key.secret,
			body: {
				name: "api probed disabled",
				url: "https://example.com:1/metrics-disabled",
				target_type: "prometheus",
				enabled: false,
			},
		})
		expect(disabled.status).toBe(200)

		expect(probedTargets).toEqual([
			{ orgId: "org_config_e2e", targetId: decodePublicId("scrp", enabled.body.id) },
			{ orgId: "org_config_e2e", targetId: decodePublicId("scrp", disabled.body.id) },
		])
		await harness.dispose()
	})
})

describe("v2 instrumentation recommendations over HTTP", () => {
	it("returns the list envelope (empty telemetry reconciles to no issues)", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		const list = await harness.request("GET", "/v2/instrumentation/recommendations", {
			token: key.secret,
		})
		expect(list.status).toBe(200)
		expect(list.body.object).toBe("list")
		expect(list.body.data).toEqual([])
		expect(list.body.has_more).toBe(false)

		const missing = await harness.request(
			"POST",
			"/v2/instrumentation/recommendations/rec_YofPTrK9782DWwcnXhpcCw/dismiss",
			{ token: key.secret },
		)
		expect(missing.status).toBe(404)
		expect(missing.body.error.type).toBe("not_found_error")
		await harness.dispose()
	})

	it("uses the instrumentation scope family", async () => {
		const harness = makeHarness()
		const readOnly = await harness.bootstrapKey(["instrumentation:read"])

		const list = await harness.request("GET", "/v2/instrumentation/recommendations", {
			token: readOnly.secret,
		})
		expect(list.status).toBe(200)

		const dismiss = await harness.request(
			"POST",
			"/v2/instrumentation/recommendations/rec_YofPTrK9782DWwcnXhpcCw/dismiss",
			{ token: readOnly.secret },
		)
		expect(dismiss.status).toBe(403)
		expect(dismiss.body.error.code).toBe("insufficient_scope")

		const oldFamily = await harness.bootstrapKey(["recommendations:read"])
		const denied = await harness.request("GET", "/v2/instrumentation/recommendations", {
			token: oldFamily.secret,
		})
		expect(denied.status).toBe(403)
		await harness.dispose()
	})
})

describe("v2 unexpected-error envelope", () => {
	it("sanitizes route defects without exposing their message", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()
		const response = await harness.request("GET", "/v2/organization", { token: key.secret })
		expect(response.status).toBe(500)
		expect(response.body).toEqual({
			error: {
				_tag: "@maple/http/v2/UnexpectedError",
				type: "api_error",
				code: "internal_error",
				title: "Something went wrong",
				message: "An unexpected error occurred on our end.",
				retryable: false,
				recovery: "contact_support",
			},
		})
		expect(JSON.stringify(response.body)).not.toContain("not available in this test harness")
		await harness.dispose()
	})
})

describe("v2 probe configuration over HTTP", () => {
	it("applies the v2 key limit before storing a process report", async () => {
		const keys: string[] = []
		const harness = makeHarness({
			rateLimiter: {
				check: (key) => {
					keys.push(key)
					return Effect.succeed("limited")
				},
			},
		})
		try {
			const key = await harness.bootstrapKey(["probe_reports~checkout~prod:write"])
			const response = await harness.request("POST", "/v2/probe_reports", {
				token: key.secret,
				body: {
					service: "checkout",
					environment: "prod",
					revision: 0,
					instance: "2580ee4e-d011-4c62-9eb3-3c568c0de9f0",
					targets: [{ target: "charge", parameters: ["provider"], bound: true }],
				},
			})
			expect(response.status).toBe(429)
			expect(keys).toEqual([expect.stringMatching(/^v2:.+/)])
			expect((await harness.targets()).instances).toBe(0)
		} finally {
			await harness.dispose()
		}
	})

	it("accepts bounded reports only from authorized SDKs and isolates processes by organization", async () => {
		const harness = makeHarness()
		const path = "/v2/probe_reports"
		const body = {
			service: "checkout",
			environment: "prod",
			revision: 0,
			instance: "2580ee4e-d011-4c62-9eb3-3c568c0de9f0",
			targets: [
				{ target: "charge", span_name: "payments.charge", parameters: ["provider"], bound: true },
			],
		}
		const read = await harness.bootstrapKey(["probes:read"])
		const member = await harness.bootstrapMemberKey()
		for (const key of [read, member])
			expect((await harness.request("POST", path, { token: key.secret, body })).status).toBe(403)
		const other = await harness.bootstrapOtherOrgKey()
		expect((await harness.request("POST", path, { token: other.secret, body })).status).toBe(200)
		expect((await harness.targets()).instances).toBe(0)
		const { secret: token } = await harness.bootstrapKey([
			"probes:read",
			"probe_reports~checkout~prod:write",
		])
		for (const change of [{ service: "other" }, { environment: "dev" }])
			expect(
				(await harness.request("POST", path, { token, body: { ...body, ...change } })).status,
			).toBe(403)
		const bad = { ...body, targets: [{ target: "charge", parameters: ["invalid.name"], bound: true }] }
		expect((await harness.request("POST", path, { token, body: bad })).status).toBe(400)
		expect((await harness.request("POST", path, { token, body })).status).toBe(200)
		expect((await harness.targets()).targets).toEqual([
			{
				target: "charge",
				parameter: "provider",
				span_name: "payments.charge",
				configured_instances: 1,
				bound_instances: 1,
			},
		])
		const duplicate = { ...body, targets: [...body.targets, { ...body.targets[0]!, span_name: "other" }] }
		expect((await harness.request("POST", path, { token, body: duplicate })).status).toBe(400)
		const conflicting = {
			...body,
			instance: "2580ee4e-d011-4c62-9eb3-3c568c0de9f1",
			targets: [{ target: "charge", parameters: ["provider"], bound: true, span_name: "other" }],
		}
		expect((await harness.request("POST", path, { token, body: conflicting })).status).toBe(200)
		expect((await harness.targets()).targets).toEqual([
			{ target: "charge", parameter: "provider", configured_instances: 2, bound_instances: 2 },
		])
		await harness.dispose()
	})
	it("requires the probe scope and permission, isolates orgs and environments, and forbids caching", async () => {
		const harness = makeHarness()
		const config = await harness.publishProbe()
		const { secret: token } = await harness.bootstrapKey(["probes:read"])
		const path = "/v2/probes/config?service=checkout&environment=prod"
		const response = await harness.request("GET", path, { token })
		expect(response.status).toBe(200)
		expect(response.cache).toBe("no-store")
		expect(config.snapshot).toHaveProperty("root_operation")
		expect(response.body.snapshot).not.toHaveProperty("root_operation")
		expect(response.body).toEqual({
			...config,
			snapshot: { ...config.snapshot, root_operation: undefined },
		})
		const other = await harness.bootstrapOtherOrgKey()
		const off = { revision: 0, target: null }
		expect((await harness.request("GET", path, { token: other.secret })).body.snapshot).toEqual(off)
		expect(
			(await harness.request("GET", "/v2/probes/config?service=checkout&environment=test", { token }))
				.body.snapshot,
		).toEqual(off)
		const wrong = await harness.bootstrapKey(["traces:read"])
		const member = await harness.bootstrapMemberKey()
		for (const key of [wrong, member])
			expect((await harness.request("GET", path, { token: key.secret })).status).toBe(403)
		expect((await harness.request("GET", "/v2/probes/config?service=checkout", { token })).status).toBe(
			400,
		)
		await harness.dispose()
	})
})
