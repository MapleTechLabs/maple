import { assert, describe, it } from "@effect/vitest"

import {
	ConfigProvider,
	Deferred,
	Effect,
	Fiber,
	Layer,
	Number as Num,
	Order,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { TestClock } from "effect/testing"
import { FetchHttpClient } from "effect/http"
import { OrgId, UserId, VercelConnectRequest, VercelSettingsRequest } from "@maple/domain/http"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { useFreshTestDb, executeSql, queryFirstRow, type TestDb } from "@maple/backend-testing/test-pglite"
import { OrgIngestKeysService } from "@maple/backend-core/org/OrgIngestKeysService"
import { publicSourceId } from "@maple/backend-core/org/integration-sources"
import { SourceId } from "@maple/primitives"
import * as VendorFake from "@maple/backend-testing/vendor-fake"
import { VercelIntegrationService } from "./VercelIntegrationService"
import { IntegrationCostLifecycle } from "./integration-lifecycle-hooks"

const now = Date.UTC(2026, 9, 19, 12, 0, 0)
const minute = 60_000

const freshDb = useFreshTestDb()

const makeConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			MAPLE_INGEST_PUBLIC_URL: "https://ingest.test/",
		}),
	)

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))
const asObject = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))

const orgId = asOrgId("org_vercel")
const userId = asUserId("user_1")
const LOGS_ENDPOINT = "https://ingest.test/v1/logpush/vercel?maple_org=org_vercel"
const TRACES_ENDPOINT = "https://ingest.test/v1/traces?maple_org=org_vercel"
const AI_GATEWAY_ENDPOINT = "https://ingest.test/v1/vercel/ai-gateway?maple_org=org_vercel"
const SPEED_INSIGHTS_ENDPOINT = "https://ingest.test/v1/vercel/speed-insights?maple_org=org_vercel"
const WEB_ANALYTICS_ENDPOINT = "https://ingest.test/v1/vercel/web-analytics?maple_org=org_vercel"
const AUDIT_LOG_ENDPOINT = "https://ingest.test/v1/vercel/audit-log?maple_org=org_vercel"

interface VercelCall {
	readonly method: string
	readonly path: string
	readonly teamId: string | null
	readonly body: unknown
	readonly authorization: string | null
}

interface Deployment {
	readonly uid: string
	readonly created: number
	readonly readyState: string
	readonly target: string | null
	readonly projectId: string
	readonly buildingAt?: number
	readonly ready?: number
	readonly errorCode?: string
	readonly errorMessage?: string | null
}

interface FakeDrain {
	readonly id: string
	readonly teamId: string
	readonly createdAt: number
	status: string
	/** The create body with every PATCH merged in. */
	body: Readonly<Record<string, unknown>>
}

/** A fake Vercel account: its teams, `prj_web` plus any project its deployments name, its deployments, and the drains on its teams. */
interface Fake {
	readonly calls: Array<VercelCall>
	readonly drains: Map<string, FakeDrain>
	mode: "ok" | "token_rejected"
	teams: ReadonlyArray<{
		readonly id: string
		readonly slug: string
		readonly name: string
		readonly billing?: { readonly plan: string }
	}>
	deployments: ReadonlyArray<Deployment>
	created: number
	/** Answers a call before the default handling when it returns a response. */
	respond: (
		call: VercelCall,
		signal: AbortSignal | null | undefined,
	) => VendorFake.VendorFakeReply | Promise<VendorFake.VendorFakeReply>
}

const makeFake = (deployments?: ReadonlyArray<Deployment>): Fake => ({
	calls: [],
	drains: new Map(),
	mode: "ok",
	teams: [{ id: "team_1", slug: "acme", name: "Acme" }],
	created: 0,
	respond: () => undefined,
	deployments: deployments ?? [
		{
			uid: "dpl_1",
			created: now - 60 * minute,
			readyState: "READY",
			target: "production",
			projectId: "prj_web",
		},
		{
			uid: "dpl_2",
			created: now - 10 * minute,
			readyState: "BUILDING",
			target: null,
			projectId: "prj_web",
		},
	],
})

/** Adds a drain the way Vercel stores a create. */
const addDrain = (fake: Fake, teamId: string, body: unknown) => {
	fake.created++
	const drain: FakeDrain = {
		id: `drn_${fake.created}`,
		teamId,
		createdAt: now + fake.created,
		status: "enabled",
		body: asObject(body),
	}
	fake.drains.set(drain.id, drain)
	return drain
}

const logDrainBody = (endpoint: string) => ({
	name: "Maple logs",
	projects: "some",
	projectIds: ["prj_web"],
	schemas: { log: { version: "v1" } },
	delivery: { type: "http", endpoint, encoding: "ndjson", compression: "none", headers: {} },
	sampling: [{ type: "head_sampling", rate: 0.5 }],
})

const traceDrainBody = (endpoint: string) => ({
	name: "Maple traces",
	projects: "some",
	projectIds: ["prj_web"],
	schemas: { trace: { version: "v1" } },
	delivery: { type: "otlphttp", endpoint: { traces: endpoint }, encoding: "proto", headers: {} },
	sampling: [{ type: "head_sampling", rate: 0.5 }],
})

/** The listing Vercel answers with: headers redacted, `projects` not echoed. */
const listed = (drain: FakeDrain) => {
	const { projects: _projects, projectIds, delivery, ...rest } = drain.body
	return {
		...rest,
		id: drain.id,
		createdAt: drain.createdAt,
		status: drain.status,
		...(Arr.isArray(projectIds) ? { projectIds } : undefined),
		delivery: { ...asObject(delivery), headers: {} },
	}
}

const { json } = VendorFake

const toCall = (request: VendorFake.VendorFakeRequest): VercelCall => ({
	method: request.method,
	path: request.path,
	teamId: request.search.get("teamId"),
	body: request.body === "" ? null : decodeJson(request.body),
	authorization: request.authorization,
})

/** The drain a request names, on the team it names; a 404 answer when there is none. */
const drainOf = (fake: Fake, call: VercelCall) => {
	const drain = fake.drains.get(Str.split("/")(call.path)[3] ?? "")
	return drain === undefined || drain.teamId !== (call.teamId ?? "")
		? json({ error: { code: "not_found", message: "Drain not found" } }, 404)
		: drain
}

const fakeVercel = (fake: Fake) =>
	VendorFake.make({
		routes: [
			{
				respond: (request) => {
					const call = toCall(request)
					fake.calls.push(call)
					return fake.respond(call, request.signal)
				},
			},
			{
				respond: () =>
					fake.mode === "token_rejected"
						? json({ error: { code: "forbidden", message: "Not authorized" } }, 403)
						: undefined,
			},
			{ path: "/v2/teams", respond: () => json({ teams: fake.teams, pagination: { next: null } }) },
			{
				path: "/v10/projects",
				respond: () =>
					json({
						projects: [
							{
								id: "prj_web",
								name: "web",
								framework: "nextjs",
								targets: { production: { id: "dpl_1" } },
							},
							...Arr.map(
								Arr.filter(
									[...new Set(Arr.map(fake.deployments, (d) => d.projectId))],
									(id) => id !== "prj_web",
								),
								(id) => ({ id, name: id, framework: null }),
							),
						],
						pagination: { next: null },
					}),
			},
			{
				path: "/v7/deployments",
				// Newest first, both bounds exclusive, and the next page is `until` its oldest entry.
				respond: ({ search }) => {
					const since = Number(search.get("since") ?? "0")
					const until = Number(search.get("until") ?? String(Number.MAX_SAFE_INTEGER))
					const limit = Number(search.get("limit") ?? "20")
					const matching = Arr.sort(
						Arr.filter(fake.deployments, (d) => d.created > since && d.created < until),
						Order.mapInput(Order.flip(Order.Number), (d: Deployment) => d.created),
					)
					const page = Arr.take(matching, limit)
					return json({
						deployments: Arr.map(page, (d) => ({
							...d,
							url: `${d.uid}.vercel.app`,
							meta: { githubCommitSha: `sha_${d.uid}`, githubCommitRef: "main" },
							creator: { username: "dev" },
						})),
						pagination: { next: matching.length > limit ? (page.at(-1)?.created ?? null) : null },
					})
				},
			},
			{
				method: "POST",
				path: "/v1/drains",
				respond: (request) => {
					const drain = addDrain(fake, request.search.get("teamId") ?? "", toCall(request).body)
					return json({ id: drain.id, status: drain.status })
				},
			},
			{
				method: "GET",
				path: "/v1/drains",
				respond: (request) =>
					json({
						drains: Arr.map(
							Arr.filter(
								[...fake.drains.values()],
								(d) => d.teamId === (request.search.get("teamId") ?? ""),
							),
							listed,
						),
					}),
			},
			{
				method: "DELETE",
				path: /^\/v1\/drains\/[^/]+$/,
				respond: (request) => {
					const drain = drainOf(fake, toCall(request))
					if (drain instanceof Response) return drain
					fake.drains.delete(drain.id)
					return VendorFake.empty(204)
				},
			},
			{
				path: /^\/v1\/drains\/[^/]+$/,
				respond: (request) => {
					const call = toCall(request)
					const drain = drainOf(fake, call)
					if (drain instanceof Response) return drain
					if (call.method === "PATCH") {
						const patch = asObject(call.body)
						drain.body = { ...drain.body, ...patch }
						if (typeof patch.status === "string") drain.status = patch.status
					}
					return json({ id: drain.id, status: drain.status })
				},
			},
		],
	})

const makeLayer = (testDb: TestDb, fake: VendorFake.VendorFake) =>
	Layer.effect(VercelIntegrationService, VercelIntegrationService.make).pipe(
		Layer.provideMerge(Layer.mergeAll(FetchHttpClient.layer, OrgIngestKeysService.layer)),
		Layer.provide(fake.layer),
		Layer.provide(testDb.layer),
		Layer.provide(IntegrationCostLifecycle.noop),
		Layer.provide(EnvTestLive),
		Layer.provide(makeConfig()),
	)

const run = <A, E>(
	testDb: TestDb,
	fake: Fake,
	effect: Effect.Effect<A, E, VercelIntegrationService | OrgIngestKeysService>,
) =>
	Effect.gen(function* () {
		yield* TestClock.setTime(now)
		return yield* effect
	}).pipe(Effect.provide(makeLayer(testDb, fakeVercel(fake))))

const connectRequest = (overrides: Partial<VercelConnectRequest> = {}) =>
	new VercelConnectRequest({
		token: "vc_token_123",
		teamId: "team_1",
		projectScope: "some",
		projectIds: ["prj_web"],
		samplingRate: 0.5,
		logsEnabled: true,
		tracesEnabled: true,
		...overrides,
	})

const connect = (overrides: Partial<VercelConnectRequest> = {}) =>
	VercelIntegrationService.use((vercel) => vercel.connect(orgId, userId, connectRequest(overrides)))

const callsTo = (fake: Fake, method: string, path: string) =>
	Arr.filter(fake.calls, (call) => call.method === method && Str.startsWith(path)(call.path))

/** Ids of the drains on `teamId` that deliver to `endpoint`, oldest first. */
const drainsTo = (fake: Fake, endpoint: string, teamId = "team_1") =>
	Arr.map(
		Arr.filter(
			[...fake.drains.values()],
			(drain) => drain.teamId === teamId && Str.includes(endpoint)(JSON.stringify(drain.body)),
		),
		(drain) => drain.id,
	)

/** The `src_` id of the connection's pull source, as the drains send it. */
const vercelSourceId = (testDb: TestDb) =>
	Effect.promise(() =>
		queryFirstRow<{ id: string }>(
			testDb,
			"SELECT source_id AS id FROM vercel_connections WHERE org_id = $1",
			[orgId],
		),
	).pipe(Effect.map((row) => publicSourceId(Schema.decodeSync(SourceId)(row!.id))))

const vercelError = (status: number, message: string) => json({ error: { message } }, status)

const poll = () => VercelIntegrationService.use((vercel) => vercel.pollOrg(orgId))
const status = () => VercelIntegrationService.use((vercel) => vercel.getStatus(orgId))
const disconnect = () => VercelIntegrationService.use((vercel) => vercel.disconnect(orgId))

describe("VercelIntegrationService", () => {
	it.effect(
		"connect creates a log, a trace and an AI Gateway drain carrying the org's ingest key and source",
		() => {
			const testDb = freshDb()
			const fake = makeFake()
			return run(
				testDb,
				fake,
				Effect.gen(function* () {
					const connected = yield* connect()
					const keys = yield* OrgIngestKeysService.use((service) =>
						service.getOrCreate(orgId, userId),
					)
					const headers = {
						authorization: `Bearer ${keys.privateKey}`,
						"x-maple-source-id": yield* vercelSourceId(testDb),
					}
					const created = Arr.map(callsTo(fake, "POST", "/v1/drains"), (call) => call.body)
					assert.deepStrictEqual(created, [
						{
							name: "Maple logs",
							projects: "some",
							projectIds: ["prj_web"],
							schemas: { log: { version: "v1" } },
							delivery: {
								type: "http",
								endpoint: LOGS_ENDPOINT,
								encoding: "ndjson",
								compression: "none",
								headers,
							},
							sampling: [{ type: "head_sampling", rate: 0.5 }],
						},
						{
							name: "Maple traces",
							projects: "some",
							projectIds: ["prj_web"],
							schemas: { trace: { version: "v1" } },
							delivery: {
								type: "otlphttp",
								endpoint: { traces: TRACES_ENDPOINT },
								encoding: "proto",
								headers,
							},
							sampling: [{ type: "head_sampling", rate: 0.5 }],
						},
						// Sampled usage events would undercount cost: no sampling at a rate below 1.
						{
							name: "Maple AI Gateway",
							projects: "some",
							projectIds: ["prj_web"],
							schemas: { ai_gateway: { version: "v1" } },
							delivery: {
								type: "http",
								endpoint: AI_GATEWAY_ENDPOINT,
								encoding: "json",
								compression: "none",
								headers,
							},
						},
					])
					assert.isTrue(
						Arr.every(fake.calls, (call) => call.authorization === "Bearer vc_token_123"),
					)
					assert.deepStrictEqual(
						{ ...connected.team },
						{ id: "team_1", slug: "acme", name: "Acme" },
					)
					assert.deepStrictEqual(
						{ ...connected.drains.logs },
						{ id: "drn_1", status: "enabled", lastError: null },
					)
					assert.deepStrictEqual(
						{ ...connected.drains.traces },
						{ id: "drn_2", status: "enabled", lastError: null },
					)
					assert.deepStrictEqual(
						{ ...connected.drains.aiGateway },
						{ id: "drn_3", status: "enabled", lastError: null },
					)
					// The opt-in drains stay off unless asked for.
					assert.deepStrictEqual(
						[
							connected.speedInsightsEnabled,
							connected.webAnalyticsEnabled,
							connected.auditLogEnabled,
						],
						[false, false, false],
					)
					assert.isTrue(connected.aiGatewayEnabled)
					// The first sync ran inline and left the drains as they were.
					assert.strictEqual(callsTo(fake, "PATCH", "/v1/drains").length, 0)
					const project = connected.projects[0]
					assert.strictEqual(project?.forwarded, true)
					assert.strictEqual(project?.productionDeployment?.id, "dpl_1")
					assert.strictEqual(project?.latestDeployment?.id, "dpl_2")
					assert.strictEqual(project?.latestDeployment?.commitSha, "sha_dpl_2")
					assert.isNotNull(connected.lastSuccessAt)
					const row = yield* Effect.promise(() =>
						queryFirstRow<{ token_ciphertext: string }>(
							testDb,
							"SELECT token_ciphertext FROM vercel_connections WHERE org_id = $1",
							[orgId],
						),
					)
					assert.notInclude(row!.token_ciphertext, "vc_token_123")
				}),
			)
		},
	)

	it.effect(
		"the opt-in drains are never sampled, the audit log covers the whole team, and disconnect removes them",
		() =>
			Effect.gen(function* () {
				{
					const testDb = freshDb()
					const fake = makeFake()
					yield* run(
						testDb,
						fake,
						Effect.gen(function* () {
							const connected = yield* connect({
								speedInsightsEnabled: true,
								webAnalyticsEnabled: true,
								auditLogEnabled: true,
							})
							const headers = {
								authorization: `Bearer ${(yield* OrgIngestKeysService.use((service) => service.getOrCreate(orgId, userId))).privateKey}`,
								"x-maple-source-id": yield* vercelSourceId(testDb),
							}
							const delivery = (endpoint: string) => ({
								type: "http",
								endpoint,
								encoding: "json",
								compression: "none",
								headers,
							})
							const created = Arr.map(callsTo(fake, "POST", "/v1/drains"), (call) => call.body)
							assert.deepStrictEqual(Arr.drop(created, 3), [
								{
									name: "Maple Speed Insights",
									projects: "some",
									projectIds: ["prj_web"],
									schemas: { speed_insights: { version: "v1" } },
									delivery: delivery(SPEED_INSIGHTS_ENDPOINT),
								},
								{
									name: "Maple Web Analytics",
									projects: "some",
									projectIds: ["prj_web"],
									schemas: { analytics: { version: "v2" } },
									delivery: delivery(WEB_ANALYTICS_ENDPOINT),
								},
								// Team-wide, whatever projects the other drains forward.
								{
									name: "Maple audit log",
									projects: "all",
									schemas: { audit_log: { version: "v1" } },
									delivery: delivery(AUDIT_LOG_ENDPOINT),
								},
							])
							assert.deepStrictEqual(
								[
									connected.drains.speedInsights?.id,
									connected.drains.webAnalytics?.id,
									connected.drains.auditLog?.id,
								],
								["drn_4", "drn_5", "drn_6"],
							)
							// The audit log drain matches the settings even though the connection picks projects.
							yield* poll()
							assert.strictEqual(callsTo(fake, "PATCH", "/v1/drains").length, 0)

							yield* disconnect()
							assert.strictEqual(fake.drains.size, 0)
						}),
					)
				}
				{
					// connect leaves sampling out at a rate of 1 and fails on a token Vercel rejects
					const testDb = freshDb()
					const fake = makeFake()
					yield* run(
						testDb,
						fake,
						Effect.gen(function* () {
							yield* connect({
								samplingRate: 1,
								tracesEnabled: false,
								aiGatewayEnabled: false,
								projectScope: "all",
								projectIds: [],
							})
							const created = callsTo(fake, "POST", "/v1/drains")
							assert.strictEqual(created.length, 1)
							assert.notProperty(created[0]?.body, "sampling")
							assert.notProperty(created[0]?.body, "projectIds")

							fake.mode = "token_rejected"
							const error = yield* Effect.flip(connect())
							assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsValidationError")
						}),
					)
				}
			}),
	)

	it.effect("turning logs off deletes the log drain and keeps the trace drain", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const fake = makeFake()
				yield* run(
					testDb,
					fake,
					Effect.gen(function* () {
						yield* connect()
						const updated = yield* VercelIntegrationService.use((vercel) =>
							vercel.updateSettings(
								orgId,
								VercelSettingsRequest.make({ logsEnabled: false, samplingRate: 1 }),
							),
						)
						assert.deepStrictEqual(
							Arr.map(callsTo(fake, "DELETE", "/v1/drains"), (call) => call.path),
							["/v1/drains/drn_1"],
						)
						const patched = callsTo(fake, "PATCH", "/v1/drains")
						assert.deepStrictEqual(
							Arr.map(patched, (call) => call.path),
							["/v1/drains/drn_2"],
						)
						// An update clears the sampling rule the drain was created with and re-enables the drain.
						assert.deepInclude(patched[0]?.body, { sampling: [], status: "enabled" })
						assert.isNull(updated.drains.logs)
						assert.strictEqual(updated.drains.traces?.id, "drn_2")
						assert.isFalse(updated.logsEnabled)
						// Applied once: the next poll finds nothing to change.
						yield* poll()
						assert.strictEqual(callsTo(fake, "PATCH", "/v1/drains").length, 1)
					}),
				)
			}
			{
				// turning AI Gateway off deletes its drain and leaves the log and trace drains alone
				const testDb = freshDb()
				const fake = makeFake()
				yield* run(
					testDb,
					fake,
					Effect.gen(function* () {
						yield* connect()
						const updated = yield* VercelIntegrationService.use((vercel) =>
							vercel.updateSettings(
								orgId,
								VercelSettingsRequest.make({ aiGatewayEnabled: false }),
							),
						)
						assert.deepStrictEqual(
							Arr.map(callsTo(fake, "DELETE", "/v1/drains"), (call) => call.path),
							["/v1/drains/drn_3"],
						)
						assert.strictEqual(callsTo(fake, "PATCH", "/v1/drains").length, 0)
						assert.isFalse(updated.aiGatewayEnabled)
						assert.isNull(updated.drains.aiGateway)
						assert.deepStrictEqual(
							[updated.drains.logs?.id, updated.drains.traces?.id],
							["drn_1", "drn_2"],
						)
					}),
				)
			}
			{
				// a poll deletes duplicate drains of the org and leaves other drains on the team alone
				const testDb = freshDb()
				const fake = makeFake()
				yield* run(
					testDb,
					fake,
					Effect.gen(function* () {
						yield* connect()
						// Newer than the ones on record, yet the stored ids win.
						const extraLogs = addDrain(fake, "team_1", logDrainBody(LOGS_ENDPOINT))
						const extraTraces = addDrain(fake, "team_1", traceDrainBody(TRACES_ENDPOINT))
						const otherOrg = addDrain(
							fake,
							"team_1",
							logDrainBody("https://ingest.test/v1/logpush/vercel?maple_org=org_other"),
						)
						const otherEndpoint = addDrain(
							fake,
							"team_1",
							traceDrainBody("https://collector.example/v1/traces"),
						)
						const summary = yield* poll()
						assert.strictEqual(summary.drainsRepaired, 2)
						assert.sameMembers(
							Arr.map(callsTo(fake, "DELETE", "/v1/drains"), (call) => call.path),
							[`/v1/drains/${extraLogs.id}`, `/v1/drains/${extraTraces.id}`],
						)
						assert.sameMembers(
							[...fake.drains.keys()],
							["drn_1", "drn_2", "drn_3", otherOrg.id, otherEndpoint.id],
						)
						const after = yield* status()
						assert.deepStrictEqual(
							[after.drains.logs?.id, after.drains.traces?.id],
							["drn_1", "drn_2"],
						)
					}),
				)
			}
		}),
	)

	it.effect("disconnect deletes every drain Maple made for the org and the rows", () => {
		const testDb = freshDb()
		const fake = makeFake()
		return run(
			testDb,
			fake,
			Effect.gen(function* () {
				yield* connect()
				const duplicate = addDrain(fake, "team_1", logDrainBody(LOGS_ENDPOINT))
				const otherOrg = addDrain(
					fake,
					"team_1",
					traceDrainBody("https://ingest.test/v1/traces?maple_org=org_other"),
				)
				// A drain Vercel answers 410 Gone for counts as deleted.
				fake.respond = (call) =>
					call.method === "DELETE" && call.path === "/v1/drains/drn_2"
						? vercelError(410, "Gone")
						: undefined
				const result = yield* disconnect()
				assert.deepStrictEqual(result, { disconnected: true, drainsRemoved: true })
				assert.sameMembers(
					Arr.map(callsTo(fake, "DELETE", "/v1/drains"), (call) => call.path),
					[
						"/v1/drains/drn_1",
						"/v1/drains/drn_2",
						"/v1/drains/drn_3",
						`/v1/drains/${duplicate.id}`,
					],
				)
				assert.isTrue(fake.drains.has(otherOrg.id))
				const after = yield* status()
				assert.isFalse(after.connected)
				assert.deepStrictEqual(after.projects, [])
			}),
		)
	})

	it.effect(
		"a settings save that finds the org disconnected meanwhile deletes the drain it created",
		() => {
			const testDb = freshDb()
			const fake = makeFake()
			let reached = (): void => undefined
			const listing = new Promise<void>((resolve) => {
				reached = resolve
			})
			let release = (): void => undefined
			const disconnected = new Promise<void>((resolve) => {
				release = resolve
			})
			return run(
				testDb,
				fake,
				Effect.gen(function* () {
					yield* connect({ logsEnabled: false })
					let held = false
					fake.respond = async (call) => {
						if (held || call.method !== "GET" || call.path !== "/v1/drains") return undefined
						held = true
						reached()
						await disconnected
						return undefined
					}
					const saving = yield* Effect.forkChild(
						Effect.exit(
							VercelIntegrationService.use((vercel) =>
								vercel.updateSettings(
									orgId,
									VercelSettingsRequest.make({ logsEnabled: true }),
								),
							),
						),
					)
					yield* Effect.promise(() => listing)
					assert.deepStrictEqual(yield* disconnect(), { disconnected: true, drainsRemoved: true })
					release()
					yield* Fiber.join(saving)
					// The save created the log drain after the disconnect, then took it back.
					assert.isAbove(callsTo(fake, "POST", "/v1/drains").length, 1)
					assert.strictEqual(fake.drains.size, 0)
				}),
			)
		},
	)

	it.effect("a poll that finds the org disconnected meanwhile deletes the drains it re-created", () => {
		const testDb = freshDb()
		const fake = makeFake()
		let reached = (): void => undefined
		const pollListing = new Promise<void>((resolve) => {
			reached = resolve
		})
		let release = (): void => undefined
		const disconnected = new Promise<void>((resolve) => {
			release = resolve
		})
		return run(
			testDb,
			fake,
			Effect.gen(function* () {
				yield* connect()
				let held = false
				fake.respond = async (call) => {
					if (held || call.method !== "GET" || call.path !== "/v1/drains") return undefined
					held = true
					reached()
					await disconnected
					return undefined
				}
				const polling = yield* Effect.forkChild(poll())
				yield* Effect.promise(() => pollListing)
				assert.deepStrictEqual(yield* disconnect(), { disconnected: true, drainsRemoved: true })
				release()
				const summary = yield* Fiber.join(polling)
				assert.strictEqual(summary.skipped, "disconnected")
				// The poll saw no drains and created three, then took them back.
				assert.strictEqual(callsTo(fake, "POST", "/v1/drains").length, 6)
				assert.strictEqual(fake.drains.size, 0)
			}),
		)
	})

	it.effect("a poll after the private ingest key rolled rewrites every drain with the new key", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const fake = makeFake()
				yield* run(
					testDb,
					fake,
					Effect.gen(function* () {
						yield* connect()
						const rolled = yield* OrgIngestKeysService.use((keys) =>
							keys.rerollPrivate(orgId, userId),
						)
						const summary = yield* poll()
						assert.strictEqual(summary.drainsRepaired, 3)
						const patched = callsTo(fake, "PATCH", "/v1/drains")
						assert.deepStrictEqual(
							Arr.map(patched, (call) => call.path),
							["/v1/drains/drn_1", "/v1/drains/drn_2", "/v1/drains/drn_3"],
						)
						const deliveries = new Map<string, object>([
							[
								"/v1/drains/drn_1",
								{
									type: "http",
									endpoint: LOGS_ENDPOINT,
									encoding: "ndjson",
									compression: "none",
								},
							],
							[
								"/v1/drains/drn_2",
								{
									type: "otlphttp",
									endpoint: { traces: TRACES_ENDPOINT },
									encoding: "proto",
								},
							],
							[
								"/v1/drains/drn_3",
								{
									type: "http",
									endpoint: AI_GATEWAY_ENDPOINT,
									encoding: "json",
									compression: "none",
								},
							],
						])
						for (const call of patched) {
							assert.deepInclude(call.body, {
								delivery: {
									...deliveries.get(call.path),
									headers: {
										authorization: `Bearer ${rolled.privateKey}`,
										"x-maple-source-id": yield* vercelSourceId(testDb),
									},
								},
							})
						}
						// The AI Gateway drain's update clears sampling rather than taking the connection's rate.
						assert.deepInclude(patched[2]?.body, { sampling: [] })
						// Re-keyed once: the next poll only reads the drains.
						yield* poll()
						assert.strictEqual(callsTo(fake, "PATCH", "/v1/drains").length, 3)
					}),
				)
			}
			{
				// a drain 403 while polling is recorded on the drain without pausing the token
				const testDb = freshDb()
				const fake = makeFake()
				yield* run(
					testDb,
					fake,
					Effect.gen(function* () {
						yield* connect()
						const logs = fake.drains.get("drn_1")!
						logs.body = { ...logs.body, sampling: [] }
						fake.respond = (call) =>
							call.method === "PATCH" && call.path === "/v1/drains/drn_1"
								? vercelError(403, "Drains are not available on the Hobby plan")
								: undefined
						const summary = yield* poll()
						assert.strictEqual(summary.failures, 1)
						const after = yield* status()
						assert.isFalse(after.authFailed)
						assert.include(after.lastError ?? "", "Hobby plan")
						assert.strictEqual(after.drains.logs?.status, "enabled")
						assert.include(after.drains.logs?.lastError ?? "", "Hobby plan")
						assert.strictEqual(after.drains.traces?.status, "enabled")
					}),
				)
			}
			{
				// a token rejected while polling pauses the connection
				const testDb = freshDb()
				const fake = makeFake()
				yield* run(
					testDb,
					fake,
					Effect.gen(function* () {
						yield* connect()
						fake.mode = "token_rejected"
						yield* poll()
						assert.isTrue((yield* status()).authFailed)
						const calls = fake.calls.length
						assert.strictEqual((yield* poll()).skipped, "token rejected")
						assert.strictEqual(fake.calls.length, calls)
					}),
				)
			}
		}),
	)

	it.effect("a 429 holds the org off polling, through a settings save, and shows as its last error", () => {
		const testDb = freshDb()
		const fake = makeFake()
		return run(
			testDb,
			fake,
			Effect.gen(function* () {
				yield* connect()
				fake.respond = (call) =>
					call.path === "/v7/deployments" ? vercelError(429, "Too many requests") : undefined
				const limited = yield* poll()
				assert.strictEqual(limited.skipped, "rate_limited")
				assert.include((yield* status()).lastError ?? "", "429")
				fake.respond = () => undefined
				yield* VercelIntegrationService.use((vercel) =>
					vercel.updateSettings(orgId, VercelSettingsRequest.make({ samplingRate: 1 })),
				)
				// The hold reads apart from an overlapping tick's lease.
				assert.strictEqual((yield* poll()).skipped, "held")
			}),
		)
	})

	it.effect("a 429 with a long Retry-After holds the org that long, not the default 15 minutes", () => {
		const testDb = freshDb()
		const fake = makeFake()
		return run(
			testDb,
			fake,
			Effect.gen(function* () {
				yield* connect()
				fake.respond = (call) =>
					call.path === "/v7/deployments"
						? json({ error: { message: "Too many requests" } }, 429, { "retry-after": "1800" })
						: undefined
				assert.strictEqual((yield* poll()).skipped, "rate_limited")
				fake.respond = () => undefined
				yield* TestClock.setTime(now + 20 * minute)
				assert.strictEqual((yield* poll()).skipped, "held")
				yield* TestClock.setTime(now + 31 * minute)
				assert.isNull((yield* poll()).skipped)
			}),
		)
	})

	it.effect("production deployments outlive fifty newer previews, the current one whatever its age", () => {
		const testDb = freshDb()
		const build = (uid: string, minutesAgo: number, target: string | null): Deployment => ({
			uid,
			created: now - minutesAgo * minute,
			readyState: "READY",
			target,
			projectId: "prj_web",
		})
		// `dpl_1` is what the project serves, though 60 newer production builds exist.
		const fake = makeFake([
			...Arr.makeBy(60, (n) => build(`preview_${n}`, n + 1, null)),
			...Arr.makeBy(60, (n) => build(`production_${n}`, n + 100, "production")),
			build("dpl_1", 500, "production"),
		])
		return run(
			testDb,
			fake,
			Effect.gen(function* () {
				const connected = yield* connect()
				assert.strictEqual(connected.projects[0]?.productionDeployment?.id, "dpl_1")
				const listed = (target?: string) =>
					VercelIntegrationService.use((vercel) =>
						vercel.deployments(orgId, "prj_web", 200, target),
					)
				assert.strictEqual((yield* listed("production")).length, 51)
				assert.strictEqual((yield* listed()).length, 101)
			}),
		)
	})

	it.effect("a first sync past the page cap reads every older build over the next ticks", () => {
		const testDb = freshDb()
		// 1,600 builds of 40 projects, most in the last hours; `prj_web` has only the very oldest.
		const fake = makeFake([
			...Arr.makeBy(1_600, (n): Deployment => ({
				uid: `busy_${n}`,
				created: now - Num.round((n + 1) * (1 + n / 400) * minute, 0),
				readyState: "READY",
				target: null,
				projectId: `prj_${n % 40}`,
			})),
			{
				uid: "dpl_1",
				created: now - 9_000 * minute,
				readyState: "READY",
				target: "production",
				projectId: "prj_web",
			},
		])
		const stored = Effect.promise(() =>
			queryFirstRow<{ n: number }>(testDb, "SELECT count(*)::int AS n FROM vercel_deployments"),
		).pipe(Effect.map((row) => row?.n ?? 0))
		return run(
			testDb,
			fake,
			Effect.gen(function* () {
				yield* connect()
				const listings = () => callsTo(fake, "GET", "/v7/deployments").length
				yield* Effect.forEach(Arr.range(1, 8), (tick) =>
					TestClock.setTime(now + tick * 5 * minute).pipe(Effect.andThen(poll())),
				)
				assert.strictEqual(yield* stored, 1_601)
				// Caught up: a tick re-covers only the lookback again.
				const before = listings()
				yield* poll()
				assert.strictEqual(listings() - before, 1)
			}),
		)
	})

	it.effect("keeps every deployment created in the same millisecond as a page's edge", () => {
		const testDb = freshDb()
		// The oldest slice's first page ends between two deployments of one timestamp.
		const fake = makeFake(
			Arr.makeBy(601, (n) => ({
				uid: `dpl_${n}`,
				created: now - (n < 500 ? n + 1 : 9_400 + (n === 600 ? 599 : n)) * minute,
				readyState: "READY",
				target: null,
				projectId: n === 600 ? "prj_web" : `prj_${n % 40}`,
			})),
		)
		return run(
			testDb,
			fake,
			Effect.gen(function* () {
				yield* connect()
				yield* Effect.forEach(Arr.range(1, 25), (tick) =>
					TestClock.setTime(now + tick * 5 * minute).pipe(Effect.andThen(poll())),
				)
				const stored = yield* Effect.promise(() =>
					queryFirstRow<{ n: number }>(testDb, "SELECT count(*)::int AS n FROM vercel_deployments"),
				)
				assert.strictEqual(stored?.n, 601)
			}),
		)
	})

	it.effect("crosses the quiet days between a busy hour and older builds in a few ticks", () => {
		const testDb = freshDb()
		// The newest five pages cover 50 minutes; two builds are days older.
		const fake = makeFake(
			Arr.makeBy(602, (n) => ({
				uid: `dpl_${n}`,
				created: now - (n < 600 ? (n + 1) / 10 : n === 600 ? 5_000 : 9_000) * minute,
				readyState: "READY",
				target: null,
				projectId: `prj_${n % 40}`,
			})),
		)
		return run(
			testDb,
			fake,
			Effect.gen(function* () {
				yield* connect()
				yield* Effect.forEach(Arr.range(1, 4), (tick) =>
					TestClock.setTime(now + tick * 5 * minute).pipe(Effect.andThen(poll())),
				)
				const stored = yield* Effect.promise(() =>
					queryFirstRow<{ n: number }>(testDb, "SELECT count(*)::int AS n FROM vercel_deployments"),
				)
				assert.strictEqual(stored?.n, 602)
			}),
		)
	})

	it.effect("reads on past a full page of one timestamp", () => {
		const testDb = freshDb()
		const fake = makeFake(
			Arr.makeBy(150, (n) => ({
				uid: `dpl_${n}`,
				created: now - (n < 100 ? 10 : n) * minute,
				readyState: "READY",
				target: null,
				projectId: `prj_${n % 40}`,
			})),
		)
		return run(
			testDb,
			fake,
			Effect.gen(function* () {
				yield* connect({ projectScope: "all", projectIds: [] })
				yield* poll()
				const stored = yield* Effect.promise(() =>
					queryFirstRow<{ n: number }>(testDb, "SELECT count(*)::int AS n FROM vercel_deployments"),
				)
				assert.strictEqual(stored?.n, 150)
			}),
		)
	})

	it.effect("deployments without a project are the whole team's, newest first", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const deployment = (
					uid: string,
					projectId: string,
					minutesAgo: number,
					target: string | null = null,
				) => ({
					uid,
					created: now - minutesAgo * minute,
					readyState: "READY",
					target,
					projectId,
				})
				const fake = makeFake([
					deployment("dpl_web_old", "prj_web", 30),
					deployment("dpl_api_new", "prj_api", 5),
					deployment("dpl_web_new", "prj_web", 10),
					deployment("dpl_api_old", "prj_api", 40, "production"),
				])
				yield* run(
					testDb,
					fake,
					Effect.gen(function* () {
						yield* connect()
						const deployments = yield* VercelIntegrationService.use((vercel) =>
							vercel.deployments(orgId, undefined, 3),
						)
						assert.deepStrictEqual(
							Arr.map(deployments, (d) => [d.id, d.projectId]),
							[
								["dpl_api_new", "prj_api"],
								["dpl_web_new", "prj_web"],
								["dpl_web_old", "prj_web"],
							],
						)
						// A production deploy is found behind any number of newer previews.
						const production = yield* VercelIntegrationService.use((vercel) =>
							vercel.deployments(orgId, undefined, 1, "production"),
						)
						assert.deepStrictEqual(
							Arr.map(production, (d) => d.id),
							["dpl_api_old"],
						)
					}),
				)
			}
			{
				// reconnecting to another team deletes the old team's drains with the old token
				const testDb = freshDb()
				const fake = makeFake()
				fake.teams = [
					{ id: "team_1", slug: "acme", name: "Acme" },
					{ id: "team_2", slug: "beta", name: "Beta" },
				]
				yield* run(
					testDb,
					fake,
					Effect.gen(function* () {
						yield* connect()
						// The old team's trace drain cannot be deleted: the new connection still stands.
						fake.respond = (call) =>
							call.method === "DELETE" && call.path === "/v1/drains/drn_2"
								? vercelError(500, "internal")
								: undefined
						const reconnected = yield* VendorFake.elapsing(
							connect({ token: "vc_token_456", teamId: "team_2" }),
						)
						assert.deepStrictEqual(
							Arr.map(callsTo(fake, "DELETE", "/v1/drains"), (call) => [
								call.path,
								call.teamId,
								call.authorization,
							]),
							[
								["/v1/drains/drn_1", "team_1", "Bearer vc_token_123"],
								// The failing delete is retried twice, with the same old token.
								["/v1/drains/drn_2", "team_1", "Bearer vc_token_123"],
								["/v1/drains/drn_2", "team_1", "Bearer vc_token_123"],
								["/v1/drains/drn_2", "team_1", "Bearer vc_token_123"],
								["/v1/drains/drn_3", "team_1", "Bearer vc_token_123"],
							],
						)
						assert.strictEqual(reconnected.team?.id, "team_2")
						assert.include(reconnected.lastError ?? "", "previous team (acme)")
						assert.deepStrictEqual(
							[
								reconnected.drains.logs?.id,
								reconnected.drains.traces?.id,
								reconnected.drains.aiGateway?.id,
							],
							["drn_4", "drn_5", "drn_6"],
						)
						assert.deepStrictEqual(drainsTo(fake, TRACES_ENDPOINT, "team_2"), ["drn_5"])
					}),
				)
			}
			{
				// a drain Vercel cannot deliver to names Maple's ingest endpoint
				const testDb = freshDb()
				const fake = makeFake()
				fake.respond = (call) =>
					call.method === "POST" && call.path === "/v1/drains"
						? vercelError(400, "Invalid delivery endpoint")
						: undefined
				yield* run(
					testDb,
					fake,
					Effect.gen(function* () {
						const error = yield* Effect.flip(connect())
						assert.include(
							error.message,
							"Vercel could not reach Maple's ingest endpoint at https://ingest.test",
						)
						assert.include(error.message, "(Vercel: Invalid delivery endpoint)")
					}),
				)
			}
		}),
	)

	it.effect("a failing first connect does not wipe a concurrently saved connection", () => {
		const testDb = freshDb()
		const fake = makeFake()
		fake.teams = [
			{ id: "team_1", slug: "acme", name: "Acme" },
			{ id: "team_2", slug: "beta", name: "Beta" },
		]
		return run(
			testDb,
			fake,
			Effect.gen(function* () {
				const team1DrainStarted = yield* Deferred.make<void>()
				const releaseTeam1Drain = yield* Deferred.make<void>()
				const runForked = Effect.runPromiseWith(yield* Effect.context())
				fake.respond = (call) => {
					if (call.method === "POST" && call.path === "/v1/drains" && call.teamId === "team_1") {
						return runForked(
							Deferred.succeed(team1DrainStarted, undefined).pipe(
								Effect.andThen(Deferred.await(releaseTeam1Drain)),
								Effect.as(vercelError(403, "Pro plan required")),
							),
						)
					}
					return undefined
				}

				const firstConnect = yield* Effect.forkChild(
					Effect.flip(connect({ token: "vc_token_1", teamId: "team_1" })),
					{ startImmediately: true },
				)
				yield* Deferred.await(team1DrainStarted)

				// A second connect to team_2 commits while team_1's first connect is in flight.
				const second = yield* connect({ token: "vc_token_2", teamId: "team_2" })
				assert.isTrue(second.connected)
				assert.strictEqual(second.team?.id, "team_2")

				// Now team_1's first connect fails and rolls back; team_2's connection must survive.
				yield* Deferred.succeed(releaseTeam1Drain, undefined)
				const firstError = yield* Fiber.join(firstConnect)
				assert.strictEqual(firstError._tag, "@maple/http/errors/IntegrationsValidationError")

				const after = yield* status()
				assert.isTrue(after.connected)
				assert.strictEqual(after.team?.id, "team_2")
				assert.isAbove(after.projects.length, 0)
			}),
		)
	})

	it.effect("a failing first connect does not wipe a concurrent same-team reconnect", () => {
		const testDb = freshDb()
		const fake = makeFake()
		return run(
			testDb,
			fake,
			Effect.gen(function* () {
				const firstDrainStarted = yield* Deferred.make<void>()
				const releaseFirstDrain = yield* Deferred.make<void>()
				const runForked = Effect.runPromiseWith(yield* Effect.context())
				fake.respond = (call) => {
					if (
						call.method === "GET" &&
						call.path === "/v1/drains" &&
						call.authorization === "Bearer vc_token_1"
					) {
						return runForked(
							Deferred.succeed(firstDrainStarted, undefined).pipe(
								Effect.andThen(Deferred.await(releaseFirstDrain)),
								Effect.as(vercelError(403, "Pro plan required")),
							),
						)
					}
					return undefined
				}

				const firstConnect = yield* Effect.forkChild(
					Effect.flip(connect({ token: "vc_token_1", teamId: "team_1" })),
					{ startImmediately: true },
				)
				yield* Deferred.await(firstDrainStarted)

				// A second connect to the SAME team with a new token commits while the first is in flight,
				// reusing the connection id and teamId.
				const second = yield* connect({ token: "vc_token_2", teamId: "team_1" })
				assert.isTrue(second.connected)
				assert.strictEqual(second.team?.id, "team_1")
				const secondRow = yield* Effect.promise(() =>
					queryFirstRow<{ id: string; token_ciphertext: string }>(
						testDb,
						"SELECT id, token_ciphertext FROM vercel_connections WHERE org_id = $1",
						[orgId],
					),
				)

				// Now the first connect fails and attempts rollback; tokenCiphertext fencing preserves the reconnect.
				yield* Deferred.succeed(releaseFirstDrain, undefined)
				const firstError = yield* Fiber.join(firstConnect)
				assert.strictEqual(firstError._tag, "@maple/http/errors/IntegrationsValidationError")

				const after = yield* status()
				assert.isTrue(after.connected)
				assert.strictEqual(after.team?.id, "team_1")
				assert.isAbove(after.projects.length, 0)
				const afterRow = yield* Effect.promise(() =>
					queryFirstRow<{ id: string; token_ciphertext: string }>(
						testDb,
						"SELECT id, token_ciphertext FROM vercel_connections WHERE org_id = $1",
						[orgId],
					),
				)
				assert.strictEqual(afterRow?.id, secondRow?.id)
				assert.strictEqual(afterRow?.token_ciphertext, secondRow?.token_ciphertext)
			}),
		)
	})

	it.effect(
		"a saveOutcomes failure after creating drains cleans them up before rolling back, or keeps the connection when removal fails",
		() =>
			Effect.gen(function* () {
				const dropRejectUpdate = (testDb: TestDb) =>
					Effect.promise(async () => {
						await executeSql(
							testDb,
							"DROP TRIGGER IF EXISTS reject_vercel_update ON vercel_connections",
						)
						await executeSql(testDb, "DROP FUNCTION IF EXISTS reject_vercel_update()")
					})
				const installRejectUpdate = (testDb: TestDb) =>
					Effect.promise(async () => {
						await executeSql(
							testDb,
							`CREATE OR REPLACE FUNCTION reject_vercel_update() RETURNS trigger LANGUAGE plpgsql AS $$
							 BEGIN RAISE EXCEPTION 'saveOutcomes rejected'; END $$`,
						)
						await executeSql(
							testDb,
							"DROP TRIGGER IF EXISTS reject_vercel_update ON vercel_connections",
						)
						await executeSql(
							testDb,
							`CREATE TRIGGER reject_vercel_update BEFORE UPDATE ON vercel_connections
							 FOR EACH ROW EXECUTE FUNCTION reject_vercel_update()`,
						)
					})

				{
					// Drain cleanup succeeds -> upstream drains are removed and connection is rolled back.
					const testDb = freshDb()
					const fake = makeFake()
					yield* run(
						testDb,
						fake,
						Effect.gen(function* () {
							yield* installRejectUpdate(testDb)
							const error = yield* Effect.flip(connect())
							assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsPersistenceError")
							assert.strictEqual(callsTo(fake, "POST", "/v1/drains").length, 3)
							assert.strictEqual(fake.drains.size, 0)
							assert.isFalse((yield* status()).connected)
						}).pipe(Effect.ensuring(dropRejectUpdate(testDb))),
					)
				}
				{
					// Drain cleanup fails -> connection row is kept so the next poll can repair the upstream drains.
					const testDb = freshDb()
					const fake = makeFake()
					fake.respond = (call) =>
						call.method === "DELETE" && Str.startsWith("/v1/drains/")(call.path)
							? vercelError(500, "internal")
							: undefined
					yield* run(
						testDb,
						fake,
						Effect.gen(function* () {
							yield* installRejectUpdate(testDb)
							const error = yield* VendorFake.elapsing(Effect.flip(connect()))
							assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsPersistenceError")
							assert.strictEqual(fake.drains.size, 3)
							assert.isTrue((yield* status()).connected)

							// Once the DB recovers, the next poll adopts the existing drains cleanly.
							yield* dropRejectUpdate(testDb)
							fake.respond = () => undefined
							yield* poll()
							const repaired = yield* status()
							assert.strictEqual(repaired.drains.logs?.id, "drn_1")
							assert.strictEqual(repaired.drains.traces?.id, "drn_2")
							assert.strictEqual(repaired.drains.aiGateway?.id, "drn_3")
						}).pipe(Effect.ensuring(dropRejectUpdate(testDb))),
					)
				}
			}),
	)

	it.effect("reconnecting clears a stale holdUntil so polling resumes immediately", () => {
		const testDb = freshDb()
		const fake = makeFake()
		return run(
			testDb,
			fake,
			Effect.gen(function* () {
				yield* connect()
				fake.respond = (call) =>
					call.path === "/v7/deployments" ? vercelError(429, "Too many requests") : undefined
				assert.strictEqual((yield* poll()).skipped, "rate_limited")
				fake.respond = () => undefined
				assert.strictEqual((yield* poll()).skipped, "held")

				// Reconnecting clears holdUntil so the connection is pollable immediately.
				yield* connect({ token: "vc_token_fresh" })
				const row = yield* Effect.promise(() =>
					queryFirstRow<{ hold_until: Date | null }>(
						testDb,
						"SELECT hold_until FROM vercel_connections WHERE org_id = $1",
						[orgId],
					),
				)
				assert.isNull(row!.hold_until)
				assert.isNull((yield* poll()).skipped)
			}),
		)
	})
})
