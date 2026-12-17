import { afterEach, assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Duration, Effect, Layer, Schema, Array as Arr, Option } from "effect"
import { TestClock } from "effect/testing"
import { FetchHttpClient } from "effect/http"
import { EnvTestLive } from "@maple/backend/testing/env-test-support"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend/testing/test-pglite"
import { LinearOAuthService } from "@maple/backend/services/auth/LinearOAuthService"
import * as VendorFake from "@maple/backend/testing/vendor-fake"
import { LinearIssueTracker } from "./LinearIssueTracker"
import { isAnticipatedAlertingFailure } from "./expected-failures"
import {
	DEFAULT_CLOCK_EPOCH_MS,
	adminGrants,
	asOrgId,
	asUserId,
	createErrorRateRule,
	insertDeliveryEventRow,
	makeLayer,
	makeWarehouseStub,
	tracesRow,
	alertServices,
} from "./alerts-service-test-support"
import { LinearAlertDestinationConfig, LinearFeatureSettingsRequest } from "@maple/domain/http"

const GraphqlRequest = Schema.fromJsonString(
	Schema.Struct({
		operationName: Schema.String,
		variables: Schema.Record(Schema.String, Schema.Unknown),
	}),
)
const decodeGraphqlRequest = Schema.decodeUnknownSync(GraphqlRequest)

/** Linear's token endpoint, answering every exchange with one token. */
const tokenRoute = (refreshToken: string): VendorFake.VendorFakeRoute => ({
	path: "/oauth/token",
	respond: () =>
		VendorFake.json({
			access_token: "lin-access",
			refresh_token: refreshToken,
			expires_in: 86399,
			scope: "read,write",
		}),
})

const trackedDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(trackedDbs))

interface Operation {
	readonly name: string
	readonly variables: { readonly input?: Record<string, unknown> } & Record<string, unknown>
}

/** Linear over HTTP: OAuth token exchange plus the GraphQL operations Maple sends, kept in memory. */
const linearServer = () => {
	const operations: Operation[] = []
	const issues = new Map<string, { id: string; identifier: string; url: string }>()
	const graphql = (request: VendorFake.VendorFakeRequest) => {
		const body = decodeGraphqlRequest(request.body)
		const operation: Operation = { name: body.operationName, variables: body.variables }
		operations.push(operation)
		switch (operation.name) {
			case "MapleConnectedWorkspace":
				return VendorFake.json({ data: { organization: { id: "lin_org", name: "Acme" } } })
			case "MapleTeamLookup": {
				if (operation.variables.id === "team_2")
					return VendorFake.json({
						data: { team: { id: "team_2", key: "OPS", name: "Operations" } },
					})
				const known = operation.variables.id === "team_1"
				return known
					? VendorFake.json({ data: { team: { id: "team_1", key: "ENG", name: "Engineering" } } })
					: VendorFake.json({
							data: null,
							errors: [
								{
									message: "Could not find referenced Team.",
									extensions: { code: "INPUT_ERROR" },
								},
							],
						})
			}
			case "MapleTeam":
				return VendorFake.json({
					data: {
						team: {
							id: "team_1",
							key: "ENG",
							name: "Engineering",
							triageEnabled: true,
							triageIssueState: { id: "state_triage" },
							states: { nodes: [{ id: "state_todo", position: 1 }] },
						},
					},
				})
			case "MapleTeams":
				return VendorFake.json({
					data: { teams: { nodes: [{ id: "team_1", key: "ENG", name: "Engineering" }] } },
				})
			case "MapleIssue": {
				const issue = issues.get(String(operation.variables.id))
				return issue === undefined
					? VendorFake.json({
							data: null,
							errors: [
								{
									message: "Could not find referenced Issue.",
									extensions: { code: "INPUT_ERROR" },
								},
							],
						})
					: VendorFake.json({
							data: { issue: { ...issue, state: { type: "triage" }, team: { id: "team_1" } } },
						})
			}
			case "MapleIssueCreate": {
				const id = String(operation.variables.input?.id)
				const issue = { id, identifier: "ENG-1", url: "https://linear.app/acme/issue/ENG-1" }
				issues.set(id, issue)
				return VendorFake.json({ data: { issueCreate: { success: true, issue } } })
			}
			default:
				return VendorFake.json({ data: { ok: { success: true } } })
		}
	}
	const fake = VendorFake.make({
		routes: [
			tokenRoute("lin-refresh"),
			{ path: "/graphql", respond: graphql },
			{ respond: () => VendorFake.text("ok") },
		],
	})
	return { fetch: fake.fetch, operations }
}

const oauthConfig = ConfigProvider.layer(
	ConfigProvider.fromUnknown({
		PORT: "3472",
		TINYBIRD_HOST: "https://maple-managed.tinybird.co",
		TINYBIRD_TOKEN: "managed-token",
		MAPLE_AUTH_MODE: "self_hosted",
		MAPLE_ROOT_PASSWORD: "test-root-password",
		MAPLE_DEFAULT_ORG_ID: "default",
		MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString("base64"),
		MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "lookup-key",
		MAPLE_INGEST_PUBLIC_URL: "http://127.0.0.1:3474",
		LINEAR_OAUTH_CLIENT_ID: "lin-client-id",
		LINEAR_OAUTH_CLIENT_SECRET: "lin-client-secret",
	}),
)

/** The real OAuth service and issue tracker, against the same database and key as the alerts layer. */
const linearLayers = (testDb: TestDb, fetch: typeof globalThis.fetch) =>
	Layer.mergeAll(
		LinearOAuthService.layer,
		Layer.effect(LinearIssueTracker, LinearIssueTracker.make).pipe(
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(LinearOAuthService.layer),
		),
	).pipe(
		Layer.provide(testDb.layer),
		Layer.provide(EnvTestLive),
		Layer.provide(oauthConfig),
		Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, fetch)),
	)

const connectLinear = (testDb: TestDb, fetch: typeof globalThis.fetch, orgId: ReturnType<typeof asOrgId>) =>
	Effect.gen(function* () {
		const service = yield* LinearOAuthService
		const userId = asUserId("user_linear")
		const { state } = yield* service.startConnect(orgId, userId, { callbackUrl: "https://api.test/cb" })
		yield* service.completeConnect("code", state, { orgId, userId })
	}).pipe(Effect.provide(linearLayers(testDb, fetch)))

const breaching = tracesRow({
	count: 200,
	avgDuration: 40,
	p50Duration: 20,
	p95Duration: 120,
	p99Duration: 240,
	errorRate: 10,
	satisfiedCount: 180,
	toleratingCount: 10,
	apdexScore: 0.925,
})
const healthy = tracesRow({
	count: 200,
	avgDuration: 40,
	p50Duration: 20,
	p95Duration: 120,
	p99Duration: 240,
	errorRate: 0,
	satisfiedCount: 190,
	toleratingCount: 10,
	apdexScore: 0.975,
})

describe("AlertsService with a Linear destination", () => {
	it.effect("reads the team from Linear when the destination is created", () => {
		const testDb = createTestDb(trackedDbs)
		const linear = linearServer()
		const orgId = asOrgId("org_linear_create")
		return Effect.gen(function* () {
			yield* connectLinear(testDb, linear.fetch, orgId)
			const alerts = yield* alertServices
			const destination = yield* alerts.createDestination(
				orgId,
				asUserId("user_linear"),
				adminGrants,
				new LinearAlertDestinationConfig({
					type: "linear",
					name: "Engineering triage",
					teamId: "team_1",
				}),
			)
			assert.strictEqual(destination.summary, "Linear · Engineering")
			assert.strictEqual(destination.channelLabel, "ENG")
			assert.strictEqual(destination.linearTeamId, "team_1")

			const tested = yield* alerts.testDestination(
				orgId,
				asUserId("user_linear"),
				adminGrants,
				destination.id,
			)
			assert.strictEqual(tested.message, "Linear team Engineering (ENG) is reachable")
			assert.notInclude(
				Arr.map(linear.operations, (operation) => operation.name),
				"MapleIssueCreate",
			)

			const error = yield* alerts
				.createDestination(
					orgId,
					asUserId("user_linear"),
					adminGrants,
					new LinearAlertDestinationConfig({
						type: "linear",
						name: "Elsewhere",
						teamId: "team_unknown",
					}),
				)
				.pipe(Effect.flip)
			assert.include(error.message, "not in the connected Linear workspace")
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: [] }), { fetch: linear.fetch }),
			),
		)
	})

	it.effect(
		"rolls back a team change when thread cleanup fails and clears automatic failures on retry",
		() => {
			const testDb = createTestDb(trackedDbs)
			const linear = linearServer()
			const orgId = asOrgId("org_linear_update")
			const user = asUserId("user_linear")
			return Effect.gen(function* () {
				yield* connectLinear(testDb, linear.fetch, orgId)
				const alerts = yield* alertServices
				const destination = yield* alerts.createDestination(
					orgId,
					user,
					adminGrants,
					new LinearAlertDestinationConfig({ type: "linear", name: "Team", teamId: "team_1" }),
				)
				const update = alerts.updateDestination(orgId, user, adminGrants, destination.id, {
					type: "linear",
					teamId: "team_2",
					enabled: true,
				})
				const wrongType = yield* Effect.flip(
					alerts.updateDestination(orgId, user, adminGrants, destination.id, { type: "discord" }),
				)
				assert.strictEqual(wrongType.message, "Destination type cannot be changed")
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`INSERT INTO alert_linear_issues (id, org_id, destination_id, thread_key, linear_team_id, linear_issue_id,
					linear_identifier, linear_url, created_at, updated_at)
				VALUES ('thread', $1, $2, 'group', 'team_1', 'issue', 'ENG-1', 'https://linear.app', now(), now())`,
						[orgId, destination.id],
					),
				)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`UPDATE alert_destinations SET enabled = false,
				consecutive_failures = 5, disabled_at = now(), last_failure_at = now(), disabled_reason = 'failed' WHERE id = $1`,
						[destination.id],
					),
				)
				const snapshot = Effect.promise(() =>
					queryFirstRow<{
						team: string
						enabled: boolean
						failures: number
						disabledAt: string | null
						disabledReason: string | null
						lastFailureAt: string | null
						threads: number
					}>(
						testDb,
						`SELECT config_json->>'linearTeamId' AS team, enabled, consecutive_failures AS failures,
				disabled_at::text AS "disabledAt", disabled_reason AS "disabledReason", last_failure_at::text AS "lastFailureAt",
				(SELECT count(*)::int FROM alert_linear_issues WHERE destination_id = $1) AS threads
				FROM alert_destinations WHERE id = $1`,
						[destination.id],
					),
				)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`CREATE FUNCTION refuse_cleanup() RETURNS trigger AS $$
				BEGIN RAISE EXCEPTION 'thread cleanup failed'; END; $$ LANGUAGE plpgsql`,
					),
				)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						"CREATE TRIGGER block_cleanup BEFORE DELETE ON alert_linear_issues FOR EACH ROW EXECUTE FUNCTION refuse_cleanup()",
					),
				)
				const before = yield* snapshot
				assert.strictEqual(before?.team, "team_1")
				assert.strictEqual(before?.enabled, false)
				assert.strictEqual(before?.failures, 5)
				assert.strictEqual(before?.threads, 1)
				assert.isString(before?.disabledAt)
				assert.isString(before?.lastFailureAt)
				assert.strictEqual(before?.disabledReason, "failed")
				yield* Effect.flip(update)
				assert.deepStrictEqual(yield* snapshot, before)
				yield* Effect.promise(() =>
					executeSql(testDb, "DROP TRIGGER block_cleanup ON alert_linear_issues"),
				)
				yield* update
				assert.deepStrictEqual(yield* snapshot, {
					team: "team_2",
					enabled: true,
					failures: 0,
					disabledAt: null,
					disabledReason: null,
					lastFailureAt: null,
					threads: 0,
				})
			}).pipe(
				Effect.provide(
					makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: [] }), {
						fetch: linear.fetch,
					}),
				),
			)
		},
	)

	it.effect("opens one issue when an incident fires and comments when it resolves", () => {
		const testDb = createTestDb(trackedDbs)
		const linear = linearServer()
		const state = { tracesAggregateRows: [breaching] }
		const orgId = asOrgId("org_linear_incident")
		const userId = asUserId("user_linear")
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			yield* connectLinear(testDb, linear.fetch, orgId)
			const alerts = yield* alertServices
			const destination = yield* alerts.createDestination(
				orgId,
				userId,
				adminGrants,
				new LinearAlertDestinationConfig({
					type: "linear",
					name: "Engineering triage",
					teamId: "team_1",
				}),
			)
			yield* createErrorRateRule(alerts, orgId, userId, destination.id)

			yield* alerts.runSchedulerTick()
			yield* TestClock.adjust(Duration.minutes(1))
			yield* alerts.runSchedulerTick()

			const incidents = yield* alerts.listIncidents(orgId)
			assert.lengthOf(incidents.incidents, 1)
			const create = Option.getOrUndefined(
				Arr.findFirst(linear.operations, (operation) => operation.name === "MapleIssueCreate"),
			)
			assert.strictEqual(create?.variables.input?.teamId, "team_1")
			const thread = yield* Effect.promise(() =>
				queryFirstRow<{ linear_identifier: string; incident_id: string }>(
					testDb,
					"SELECT linear_identifier, incident_id FROM alert_linear_issues WHERE org_id = $1",
					[orgId],
				),
			)
			assert.strictEqual(thread?.linear_identifier, "ENG-1")
			assert.strictEqual(thread?.incident_id, Option.getOrThrow(Arr.head(incidents.incidents)).id)

			state.tracesAggregateRows = [healthy]
			yield* TestClock.adjust(Duration.minutes(1))
			yield* alerts.runSchedulerTick()
			yield* TestClock.adjust(Duration.minutes(1))
			yield* alerts.runSchedulerTick()

			const comments = Arr.filter(linear.operations, (operation) => operation.name === "MapleComment")
			assert.lengthOf(comments, 1)
			assert.include(String(Option.getOrThrow(Arr.head(comments)).variables.input?.body), "Resolved")
			assert.lengthOf(
				Arr.filter(linear.operations, (operation) => operation.name === "MapleIssueCreate"),
				1,
			)
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: linear.fetch })))
	})

	it.effect("files a late ticket resolved and never sends it an all-clear", () => {
		const testDb = createTestDb(trackedDbs)
		const linear = linearServer()
		const orgId = asOrgId("org_linear_late")
		const userId = asUserId("user_linear")
		const incidentId = "00000000-0000-4000-8000-000000000901"
		const fixedTime = DEFAULT_CLOCK_EPOCH_MS
		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			yield* connectLinear(testDb, linear.fetch, orgId)
			const alerts = yield* alertServices
			const destination = yield* alerts.createDestination(
				orgId,
				userId,
				adminGrants,
				new LinearAlertDestinationConfig({
					type: "linear",
					name: "Engineering triage",
					teamId: "team_1",
				}),
			)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			// Break the rule's stored query so the tick queues nothing of its own.
			yield* Effect.promise(() =>
				executeSql(testDb, "update alert_rules set query_spec_json = '{}'::jsonb where id = $1", [
					rule.id,
				]),
			)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO alert_incidents
					   (id, org_id, rule_id, incident_key, rule_name, group_key, signal_type, severity, status,
					    comparator, threshold, first_triggered_at, last_triggered_at, resolved_at, dedupe_key,
					    created_at, updated_at)
					 VALUES ($1, $2, $3, 'k', 'Checkout error rate', '__total__', 'error_rate', 'warning',
					    'resolved', 'gt', 5, to_timestamp($4 / 1000.0), to_timestamp($4 / 1000.0),
					    to_timestamp($5 / 1000.0), 'dedupe-late-ticket', to_timestamp($4 / 1000.0),
					    to_timestamp($4 / 1000.0))`,
					[incidentId, orgId, rule.id, fixedTime - 120_000, fixedTime - 30_000],
				),
			)
			yield* Effect.promise(() =>
				insertDeliveryEventRow(testDb, {
					id: "00000000-0000-4000-8000-000000000902",
					orgId,
					incidentId,
					ruleId: rule.id,
					destinationId: destination.id,
					deliveryKey: "late-ticket",
					eventType: "trigger",
					attemptNumber: 2,
					status: "queued",
					scheduledAt: fixedTime - 500,
					payloadJson: JSON.stringify({
						eventType: "trigger",
						incidentId,
						dedupeKey: "dedupe-late-ticket",
						rule: { id: rule.id, name: "Checkout error rate", severity: "warning" },
					}),
				}),
			)
			yield* Effect.forEach(
				Arr.range(1, 3),
				() => alerts.runSchedulerTick().pipe(Effect.andThen(TestClock.adjust(Duration.minutes(1)))),
				{ discard: true },
			)
			const named = (name: string) =>
				Arr.filter(linear.operations, (operation) => operation.name === name)
			assert.lengthOf(named("MapleIssueCreate"), 1)
			// Filing it late posts its own resolved note; nothing after it comments again.
			const comments = named("MapleComment")
			assert.lengthOf(comments, 1)
			assert.include(
				String(Option.getOrThrow(Arr.head(comments)).variables.input?.body),
				"resolved before",
			)
			const allClears = yield* Effect.promise(() =>
				queryFirstRow<{ count: number }>(
					testDb,
					"SELECT count(*)::int AS count FROM alert_delivery_events WHERE event_type = 'resolve'",
					[],
				),
			)
			assert.strictEqual(allClears?.count, 0)
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: [] }), { fetch: linear.fetch }),
			),
		)
	})

	it.effect("opens no issue and sends no comment when the org switched both off", () => {
		const testDb = createTestDb(trackedDbs)
		const linear = linearServer()
		const state = { tracesAggregateRows: [breaching] }
		const orgId = asOrgId("org_linear_off")
		const userId = asUserId("user_linear")
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			yield* connectLinear(testDb, linear.fetch, orgId)
			yield* LinearOAuthService.use((service) =>
				service.setFeatures(
					orgId,
					userId,
					new LinearFeatureSettingsRequest({
						openIssuesEnabled: false,
						resolveCommentsEnabled: false,
					}),
				),
			).pipe(Effect.provide(linearLayers(testDb, linear.fetch)))
			const alerts = yield* alertServices
			const destination = yield* alerts.createDestination(
				orgId,
				userId,
				adminGrants,
				new LinearAlertDestinationConfig({
					type: "linear",
					name: "Engineering triage",
					teamId: "team_1",
				}),
			)
			yield* createErrorRateRule(alerts, orgId, userId, destination.id)

			yield* alerts.runSchedulerTick()
			yield* TestClock.adjust(Duration.minutes(1))
			yield* alerts.runSchedulerTick()
			assert.lengthOf((yield* alerts.listIncidents(orgId)).incidents, 1)

			state.tracesAggregateRows = [healthy]
			yield* TestClock.adjust(Duration.minutes(1))
			yield* alerts.runSchedulerTick()
			yield* TestClock.adjust(Duration.minutes(1))
			yield* alerts.runSchedulerTick()

			const sent = Arr.map(linear.operations, (operation) => operation.name)
			assert.notInclude(sent, "MapleIssueCreate")
			assert.notInclude(sent, "MapleComment")
			const threads = yield* Effect.promise(() =>
				queryFirstRow<{ count: number }>(
					testDb,
					"SELECT count(*)::int AS count FROM alert_linear_issues WHERE org_id = $1",
					[orgId],
				),
			)
			assert.strictEqual(threads?.count, 0)
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: linear.fetch })))
	})

	it.effect("fails terminally when Linear no longer has the team or refuses access", () => {
		const testDb = createTestDb(trackedDbs)
		const orgId = asOrgId("org_linear_gone")
		const answers = {
			MapleIssueCreate: {
				data: null,
				errors: [{ message: "Could not find referenced Team.", extensions: { code: "INPUT_ERROR" } }],
			},
			MapleComment: {
				data: null,
				errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN" } }],
			},
		}
		const { fetch } = VendorFake.make({
			routes: [
				tokenRoute("r"),
				{
					respond: (request) => {
						const name = decodeGraphqlRequest(request.body).operationName
						return VendorFake.json(
							name === "MapleIssueCreate" || name === "MapleComment"
								? answers[name]
								: { data: { organization: { id: "lin_org", name: "Acme" } } },
						)
					},
				},
			],
		})
		const operation = (name: string) => ({ name, document: "", variables: {} })
		return Effect.gen(function* () {
			yield* connectLinear(testDb, fetch, orgId)
			const tracker = yield* LinearIssueTracker
			const missing = yield* tracker
				.request(orgId, operation("MapleIssueCreate"), Schema.Unknown)
				.pipe(Effect.flip)
			assert.strictEqual(missing._tag, "@maple/http/errors/AlertDeliveryTargetMissingError")
			const forbidden = yield* tracker
				.request(orgId, operation("MapleComment"), Schema.Unknown)
				.pipe(Effect.flip)
			assert.strictEqual(forbidden._tag, "@maple/http/errors/AlertDeliveryTargetMissingError")
			// A comment tolerates a missing issue, but a refusal is never recorded as delivered.
			const refused = yield* tracker
				.request(orgId, operation("MapleComment"), Schema.Unknown, {
					missingIsNull: true,
					duplicateIsSuccess: true,
				})
				.pipe(Effect.flip)
			assert.strictEqual(refused._tag, "@maple/http/errors/AlertDeliveryTargetMissingError")
			const read = yield* tracker.request(orgId, operation("MapleIssueCreate"), Schema.Unknown, {
				missingIsNull: true,
			})
			assert.isNull(read)
		}).pipe(Effect.provide(linearLayers(testDb, fetch)))
	})

	it.effect("reports a workspace at its Linear plan's issue limit as a refusal not worth retrying", () => {
		const testDb = createTestDb(trackedDbs)
		const orgId = asOrgId("org_linear_limit")
		const { fetch } = VendorFake.make({
			routes: [
				tokenRoute("r"),
				{
					respond: (request) =>
						VendorFake.json(
							decodeGraphqlRequest(request.body).operationName === "MapleIssueCreate"
								? {
										data: null,
										errors: [
											{
												message:
													"You've exceeded the free issue limit for this workspace. Please upgrade.",
												extensions: { code: "INPUT_ERROR" },
											},
										],
									}
								: { data: { organization: { id: "lin_org", name: "Acme" } } },
						),
				},
			],
		})
		return Effect.gen(function* () {
			yield* connectLinear(testDb, fetch, orgId)
			const tracker = yield* LinearIssueTracker
			const refused = yield* tracker
				.request(orgId, { name: "MapleIssueCreate", document: "", variables: {} }, Schema.Unknown)
				.pipe(Effect.flip)
			assert.strictEqual(refused._tag, "@maple/http/errors/AlertDeliveryRejectedError")
			assert.isFalse(refused.error.retryable)
			assert.isTrue(isAnticipatedAlertingFailure(refused))
		}).pipe(Effect.provide(linearLayers(testDb, fetch)))
	})
})
