import {
	AlertDestinationInUseError,
	AlertRuleUpsertRequest,
	AlertSilenceCreateRequest,
	AlertValidationError,
	EscalationChainCreateRequest,
	EscalationChainId,
	EscalationChainInUseError,
	IsoDateTimeString,
	WebhookAlertDestinationConfig,
	type AlertDestinationId,
	type AlertThreshold,
	type OrgId,
	type UserId,
} from "@maple/domain/http"
import { assert, describe, it } from "@effect/vitest"
import {
	DateTime,
	Clock,
	Duration,
	Effect,
	Exit,
	Layer,
	Schema,
	Array as Arr,
	String as Str,
	Option,
} from "effect"
import { TestClock } from "effect/testing"
import { useFreshTestDb, executeSql, type TestDb } from "@maple/backend-testing/test-pglite"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { AlertSilencesService } from "./AlertSilencesService"
import { applyEscalationPlan, planEscalationWork, selectEscalationWork } from "./alert-escalation-runs"
import type { AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import { EscalationChainsService } from "./EscalationChainsService"
import {
	type AlertServices,
	DEFAULT_CLOCK_EPOCH_MS,
	adminGrants,
	asOrgId,
	asUserId,
	getError,
	makeLayer,
	makeWarehouseStub,
	stubOrgMembersService,
	tracesRow,
	alertServices,
} from "./alerts-service-test-support"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"

const decodeChainId = Schema.decodeUnknownSync(EscalationChainId)
const decodeIso = Schema.decodeUnknownSync(IsoDateTimeString)
const freshDb = useFreshTestDb()

const errorRateRows = (errorRate: number): ReadonlyArray<Record<string, unknown>> => [
	tracesRow({
		count: 200,
		avgDuration: 40,
		p50Duration: 20,
		p95Duration: 120,
		p99Duration: 240,
		errorRate,
		satisfiedCount: 180,
		toleratingCount: 10,
		apdexScore: 0.925,
	}),
]

/** `trigger https://example.com/slack` per webhook request, in send order. */
const recordingFetch = (requests: Array<string>, refuses: (request: string) => boolean = () => false) =>
	(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input)
		const request = `${new Headers(init?.headers).get("x-maple-event-type")} ${Str.replace("https://example.com/", "")(url)}`
		requests.push(request)
		return new Response("ok", { status: refuses(request) ? 503 : 200 })
	}) as typeof fetch

const layerFor = (
	testDb: TestDb,
	state: { tracesAggregateRows: ReadonlyArray<Record<string, unknown>> },
	requests: Array<string>,
	refuses?: (request: string) => boolean,
	runtime: Partial<AlertRuntimeApi> = {},
) =>
	Layer.mergeAll(
		makeLayer(testDb, makeWarehouseStub(state), { ...runtime, fetch: recordingFetch(requests, refuses) }),
		Layer.effect(EscalationChainsService, EscalationChainsService.make).pipe(
			Layer.provide(testDb.layer),
			Layer.provide(Layer.succeed(OrgMembersService, stubOrgMembersService())),
		),
		testDb.layer,
	)

const tick = (alerts: AlertServices, minutes = 1) =>
	Effect.gen(function* () {
		yield* TestClock.adjust(Duration.minutes(minutes))
		yield* alerts.runSchedulerTick()
	})

/** Ticks once a minute for `minutes` minutes. */
const ticks = (alerts: AlertServices, minutes: number) =>
	Effect.forEach(Arr.range(1, minutes), () => tick(alerts), { discard: true })

const webhook = (alerts: AlertServices, orgId: OrgId, userId: UserId, name: string) =>
	alerts.createDestination(
		orgId,
		userId,
		adminGrants,
		new WebhookAlertDestinationConfig({
			type: "webhook",
			name,
			enabled: true,
			url: `https://example.com/${name}`,
			signingSecret: `${name}-secret`,
		}),
	)

const ruleRequest = (thresholds: Arr.NonEmptyReadonlyArray<AlertThreshold>) =>
	new AlertRuleUpsertRequest({
		name: "Checkout error rate",
		enabled: true,
		serviceNames: ["checkout"],
		signalType: "error_rate",
		comparator: "gt",
		thresholds,
		windowMinutes: 5,
		minimumSampleCount: 10,
		consecutiveBreachesRequired: 2,
		consecutiveHealthyRequired: 2,
		renotifyIntervalMinutes: 60,
	})

const tier = (
	severity: AlertThreshold["severity"],
	value: number,
	destinationIds: ReadonlyArray<AlertDestinationId>,
	escalationChainId: EscalationChainId | null,
): AlertThreshold => ({
	severity,
	value,
	upper: null,
	recoveryValue: null,
	destinationIds,
	escalationChainId,
})

/** "#team" on the tier; the chain notifies slack, waits 10 minutes, then pages, waits 15. */
const setup = (orgName: string, options: { readonly repeatCount?: number } = {}) =>
	Effect.gen(function* () {
		const alerts = yield* alertServices
		const chains = yield* EscalationChainsService
		const orgId = asOrgId(orgName)
		const userId = asUserId(`user_${orgName}`)
		const team = yield* webhook(alerts, orgId, userId, "team")
		const slack = yield* webhook(alerts, orgId, userId, "slack")
		const pager = yield* webhook(alerts, orgId, userId, "pager")
		const chain = yield* chains.create(
			orgId,
			userId,
			adminGrants,
			new EscalationChainCreateRequest({
				name: "API escalation",
				steps: [
					{ targets: [{ type: "destination", destinationId: slack.id }], waitMinutes: 10 },
					{ targets: [{ type: "destination", destinationId: pager.id }], waitMinutes: 15 },
				],
				...Option.match(Option.fromUndefinedOr(options.repeatCount), {
					onNone: () => undefined,
					onSome: (repeatCount) => ({ repeatCount }),
				}),
			}),
		)
		const rule = yield* alerts.createRule(
			orgId,
			userId,
			adminGrants,
			ruleRequest([tier("critical", 5, [team.id], chain.id)]),
		)
		return { alerts, chains, orgId, userId, team, slack, pager, chain, rule }
	})

const runRows = (testDb: TestDb, orgId: OrgId) =>
	Effect.promise(() =>
		testDb.pglite.query<{ status: string; steps_sent: number; chain_name: string }>(
			"select status, steps_sent, chain_name from alert_escalation_runs where org_id = $1 order by created_at",
			[orgId],
		),
	).pipe(Effect.map((result) => result.rows))

/** The severity each run's next step will page with. */
const runPayloadSeverities = (testDb: TestDb, orgId: OrgId) =>
	Effect.promise(() =>
		testDb.pglite.query<{ severity: string | null }>(
			"select payload_json->'rule'->>'severity' as severity from alert_escalation_runs where org_id = $1 order by created_at",
			[orgId],
		),
	).pipe(Effect.map((result) => Arr.map(result.rows, (row) => row.severity)))

const setAck = (testDb: TestDb, orgId: OrgId, acknowledged: boolean) =>
	Effect.promise(() =>
		executeSql(
			testDb,
			acknowledged
				? `update alert_incidents set acknowledged_at = now(), acknowledged_by_name = 'Ana', acknowledged_via = 'web' where org_id = $1`
				: `update alert_incidents set acknowledged_at = null, acknowledged_by_name = null, acknowledged_via = null where org_id = $1`,
			[orgId],
		),
	)

/** Silences the `checkout` service, for an hour by default; ended early with `silences.end`. */
const silenceCheckout = (orgId: OrgId, userId: UserId, minutes = 60) =>
	Effect.gen(function* () {
		const silences = yield* AlertSilencesService
		const nowMs = yield* Clock.currentTimeMillis
		const silence = yield* silences.create(
			orgId,
			userId,
			adminGrants,
			new AlertSilenceCreateRequest({
				reason: "checkout deploy",
				matchers: { services: ["checkout"] },
				endsAt: decodeIso(DateTime.formatIso(DateTime.makeUnsafe(nowMs + minutes * 60_000))),
			}),
		)
		return { end: silences.end(orgId, userId, adminGrants, silence.id) }
	})

describe("escalation chains", () => {
	it.effect("pages the next step after the wait, once, and ends after the last step", () => {
		const testDb = freshDb()
		const state = { tracesAggregateRows: errorRateRows(10) }
		const requests: Array<string> = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const { alerts, orgId } = yield* setup("org_esc_walk")
			yield* alerts.runSchedulerTick()
			yield* tick(alerts)
			// Opened: the tier's destination and the chain's first step, in the same tick.
			assert.sameMembers(requests, ["trigger team", "trigger slack"])

			yield* ticks(alerts, 9)
			assert.lengthOf(requests, 2)
			yield* tick(alerts)
			assert.deepStrictEqual(requests.slice(2), ["trigger pager"])

			yield* ticks(alerts, 20)
			assert.lengthOf(requests, 3)
			assert.deepStrictEqual(yield* runRows(testDb, orgId), [
				{ status: "exhausted", steps_sent: 2, chain_name: "API escalation" },
			])
			// A receiver that dedupes on the CloudEvents id must not drop the later step.
			const events = yield* Effect.promise(() =>
				testDb.pglite.query<{ id: string }>(
					"select distinct payload_json->'event'->>'id' as id from alert_delivery_events where org_id = $1",
					[orgId],
				),
			)
			assert.lengthOf(events.rows, 2)
		}).pipe(Effect.provide(layerFor(testDb, state, requests)))
	})

	it.effect("repeats the whole chain repeatCount more times", () => {
		const testDb = freshDb()
		const state = { tracesAggregateRows: errorRateRows(10) }
		const requests: Array<string> = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const { alerts, orgId } = yield* setup("org_esc_repeat", { repeatCount: 1 })
			yield* alerts.runSchedulerTick()
			yield* tick(alerts)
			// slack at 0, pager at 10, slack again at 25, pager at 35.
			yield* ticks(alerts, 40)
			assert.deepStrictEqual(
				Arr.filter(requests, (request) => request !== "trigger team"),
				["trigger slack", "trigger pager", "trigger slack", "trigger pager"],
			)
			assert.strictEqual((yield* runRows(testDb, orgId))[0]?.status, "exhausted")
		}).pipe(Effect.provide(layerFor(testDb, state, requests)))
	})

	it.effect("stops at an acknowledgement and picks up where it was after an unacknowledge", () => {
		const testDb = freshDb()
		const state = { tracesAggregateRows: errorRateRows(10) }
		const requests: Array<string> = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const { alerts, orgId } = yield* setup("org_esc_ack")
			yield* alerts.runSchedulerTick()
			yield* tick(alerts)
			yield* setAck(testDb, orgId, true)
			yield* ticks(alerts, 20)
			// Nobody paged while Ana is on it.
			assert.sameMembers(requests, ["trigger team", "trigger slack"])
			assert.strictEqual((yield* runRows(testDb, orgId))[0]?.status, "acknowledged")

			yield* setAck(testDb, orgId, false)
			yield* tick(alerts)
			assert.deepStrictEqual(requests.slice(2), ["trigger pager"])
		}).pipe(Effect.provide(layerFor(testDb, state, requests)))
	})

	it.effect("ends without paging once the incident resolves mid-wait", () => {
		const testDb = freshDb()
		const state = { tracesAggregateRows: errorRateRows(10) }
		const requests: Array<string> = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const { alerts, orgId } = yield* setup("org_esc_resolve")
			yield* alerts.runSchedulerTick()
			yield* tick(alerts)
			state.tracesAggregateRows = errorRateRows(1)
			yield* ticks(alerts, 3)
			yield* ticks(alerts, 20)
			assert.notInclude(requests, "trigger pager")
			assert.strictEqual((yield* runRows(testDb, orgId))[0]?.status, "resolved")
		}).pipe(Effect.provide(layerFor(testDb, state, requests)))
	})

	it.effect("reads only runs with a decision to make, so standing acks cannot crowd out a due step", () => {
		const testDb = freshDb()
		const state = { tracesAggregateRows: errorRateRows(10) }
		const requests: Array<string> = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const { alerts, orgId } = yield* setup("org_esc_starve")
			const database = yield* Database
			yield* alerts.runSchedulerTick()
			yield* tick(alerts)
			yield* setAck(testDb, orgId, true)
			// Read once it falls due, and paused there.
			yield* ticks(alerts, 12)
			assert.strictEqual((yield* runRows(testDb, orgId))[0]?.status, "acknowledged")
			// Paused on a standing ack: nothing to decide, however long it has been due.
			const nowMs = DEFAULT_CLOCK_EPOCH_MS + 120 * 60_000
			assert.lengthOf(yield* database.execute((db) => selectEscalationWork(db, nowMs, 1)), 0)
			yield* setAck(testDb, orgId, false)
			assert.lengthOf(yield* database.execute((db) => selectEscalationWork(db, nowMs, 1)), 1)
		}).pipe(Effect.provide(layerFor(testDb, state, requests)))
	})

	/** Only the warning tier names a chain: slack, wait 10, then pager, wait 15. A critical incident inherits it. */
	const setupInherited = (orgName: string) =>
		Effect.gen(function* () {
			const alerts = yield* alertServices
			const chains = yield* EscalationChainsService
			const orgId = asOrgId(orgName)
			const userId = asUserId(`user_${orgName}`)
			const team = yield* webhook(alerts, orgId, userId, "team")
			const slack = yield* webhook(alerts, orgId, userId, "slack")
			const pager = yield* webhook(alerts, orgId, userId, "pager")
			const chain = yield* chains.create(
				orgId,
				userId,
				adminGrants,
				new EscalationChainCreateRequest({
					name: "API escalation",
					steps: [
						{ targets: [{ type: "destination", destinationId: slack.id }], waitMinutes: 10 },
						{ targets: [{ type: "destination", destinationId: pager.id }], waitMinutes: 15 },
					],
				}),
			)
			yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				ruleRequest([tier("warning", 5, [team.id], chain.id), tier("critical", 20, [team.id], null)]),
			)
			return { alerts, orgId, pager }
		})

	for (const [before, after] of [
		["warning", "critical"],
		["critical", "warning"],
	] as const) {
		it.effect(`uses the refreshed ${after} payload when a worker selected the step at ${before}`, () => {
			const testDb = freshDb()
			const state = { tracesAggregateRows: errorRateRows(before === "warning" ? 10 : 30) }
			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const { alerts, orgId, pager } = yield* setupInherited(`org_esc_refresh_${after}`)
				const database = yield* Database
				yield* alerts.runSchedulerTick()
				yield* tick(alerts)
				const nowMs = DEFAULT_CLOCK_EPOCH_MS + 11 * 60_000
				const [row] = yield* database.execute((db) => selectEscalationWork(db, nowMs))
				if (row === undefined) return assert.fail("expected a due run")
				const plan = planEscalationWork(row, false, nowMs)
				assert.deepStrictEqual(yield* runPayloadSeverities(testDb, orgId), [before])
				state.tracesAggregateRows = errorRateRows(after === "warning" ? 10 : 30)
				yield* ticks(alerts, 4)
				assert.deepStrictEqual(yield* runPayloadSeverities(testDb, orgId), [after])
				const outcome = yield* database.execute((db) =>
					db.transaction(
						applyEscalationPlan(db, {
							row,
							plan,
							nowMs,
							enabled: new Set([pager.id]),
							makeDeliveryId: crypto.randomUUID.bind(crypto),
						}),
					),
				)
				assert.strictEqual(outcome, "sent")
				const queued = yield* Effect.promise(() =>
					testDb.pglite.query<{ severity: string }>(
						"select payload_json->'rule'->>'severity' as severity from alert_delivery_events where org_id = $1 and destination_id = $2",
						[orgId, pager.id],
					),
				)
				assert.deepStrictEqual(queued.rows, [{ severity: after }])
			}).pipe(Effect.provide(layerFor(testDb, state, [])))
		})
	}

	it.effect(
		"keeps the inherited chain running when an incident that opened critical drops to warning",
		() => {
			const testDb = freshDb()
			const state = { tracesAggregateRows: errorRateRows(30) }
			const requests: Array<string> = []
			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const { alerts, orgId } = yield* setupInherited("org_esc_inherit_drop")
				yield* alerts.runSchedulerTick()
				yield* tick(alerts)
				assert.include(requests, "trigger slack")
				state.tracesAggregateRows = errorRateRows(10)
				yield* ticks(alerts, 4)
				// The chain is the warning tier's own, so the warning incident keeps it.
				assert.deepStrictEqual(
					Arr.map(yield* runRows(testDb, orgId), (row) => row.status),
					["active"],
				)
				// Its next step pages about the warning breach that is left, not the critical one that ended.
				assert.deepStrictEqual(yield* runPayloadSeverities(testDb, orgId), ["warning"])
				yield* ticks(alerts, 8)
				assert.include(requests, "trigger pager")
			}).pipe(Effect.provide(layerFor(testDb, state, requests)))
		},
	)

	it.effect("counts one window once, however often the scheduler runs in its minute", () => {
		const testDb = freshDb()
		const state = { tracesAggregateRows: errorRateRows(30) }
		return Effect.gen(function* () {
			yield* TestClock.setTime(Date.UTC(2026, 8, 7, 12, 1))
			const { alerts } = yield* setup("org_one_window")
			assert.strictEqual((yield* alerts.runSchedulerTick()).evaluatedCount, 1)
			// Past the 30 s claim, still in the same minute.
			yield* TestClock.adjust("35 seconds")
			assert.strictEqual((yield* alerts.runSchedulerTick()).evaluatedCount, 0)
			const breaches = yield* Effect.promise(() =>
				testDb.pglite.query<{ n: number }>("select consecutive_breaches as n from alert_rule_states"),
			)
			assert.deepStrictEqual(breaches.rows, [{ n: 1 }])
			yield* TestClock.adjust("25 seconds")
			assert.strictEqual((yield* alerts.runSchedulerTick()).evaluatedCount, 1)
		}).pipe(Effect.provide(layerFor(testDb, state, [])))
	})

	it.effect("checks every window when each tick claims its rules in the next minute", () => {
		const testDb = freshDb()
		const state = { tracesAggregateRows: errorRateRows(30) }
		const lag = { ms: 0 }
		const query = testDb.pglite.query.bind(testDb.pglite)
		// Two seconds pass between reading the claims and taking them.
		testDb.pglite.query = async (sql, ...args) => {
			const result = await query<never>(sql, ...args)
			if (/^\s*select[^]*from "alert_rule_claims"/i.test(sql)) lag.ms = 2_000
			return result
		}
		return Effect.gen(function* () {
			yield* TestClock.setTime(Date.UTC(2026, 8, 7, 12, 1, 59))
			const { alerts } = yield* setup("org_late_claims")
			const evaluated = yield* Effect.forEach(Arr.range(1, 3), () =>
				Effect.gen(function* () {
					lag.ms = 0
					const { evaluatedCount } = yield* alerts.runSchedulerTick()
					assert.strictEqual(lag.ms, 2_000)
					lag.ms = 0
					yield* TestClock.adjust("1 minute")
					return evaluatedCount
				}),
			)
			assert.deepStrictEqual(evaluated, [1, 1, 1])
		}).pipe(
			Effect.provide(
				layerFor(testDb, state, [], undefined, {
					now: Effect.map(Clock.currentTimeMillis, (ms) => ms + lag.ms),
				}),
			),
		)
	})

	it.effect("stops the critical tier's chain when the incident drops back to warning", () => {
		const testDb = freshDb()
		const state = { tracesAggregateRows: errorRateRows(30) }
		const requests: Array<string> = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const chains = yield* EscalationChainsService
			const orgId = asOrgId("org_esc_deescalate")
			const userId = asUserId("user_esc_deescalate")
			const team = yield* webhook(alerts, orgId, userId, "team")
			const pager = yield* webhook(alerts, orgId, userId, "pager")
			const chain = yield* chains.create(
				orgId,
				userId,
				adminGrants,
				new EscalationChainCreateRequest({
					name: "Page chain",
					steps: [{ targets: [{ type: "destination", destinationId: pager.id }], waitMinutes: 10 }],
					repeatCount: 3,
				}),
			)
			yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				ruleRequest([tier("critical", 20, [], chain.id), tier("warning", 5, [team.id], null)]),
			)
			yield* alerts.runSchedulerTick()
			yield* tick(alerts)
			assert.include(requests, "trigger pager")
			state.tracesAggregateRows = errorRateRows(10)
			yield* ticks(alerts, 30)
			assert.lengthOf(
				Arr.filter(requests, (request) => request === "trigger pager"),
				1,
			)
			assert.strictEqual((yield* runRows(testDb, orgId))[0]?.status, "superseded")
		}).pipe(Effect.provide(layerFor(testDb, state, requests)))
	})

	it.effect.each([{ repeatCount: 0 }, { repeatCount: 3 }])(
		"stops retrying a critical step once the incident drops back to warning (repeats $repeatCount)",
		({ repeatCount }) => {
			const testDb = freshDb()
			const state = { tracesAggregateRows: errorRateRows(30) }
			const requests: Array<string> = []
			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const alerts = yield* alertServices
				const chains = yield* EscalationChainsService
				const orgId = asOrgId("org_esc_stale_step")
				const userId = asUserId("user_esc_stale_step")
				const team = yield* webhook(alerts, orgId, userId, "team")
				const pager = yield* webhook(alerts, orgId, userId, "pager")
				const chain = yield* chains.create(
					orgId,
					userId,
					adminGrants,
					new EscalationChainCreateRequest({
						name: "Page chain",
						steps: [
							{ targets: [{ type: "destination", destinationId: pager.id }], waitMinutes: 10 },
						],
						repeatCount,
					}),
				)
				yield* alerts.createRule(
					orgId,
					userId,
					adminGrants,
					ruleRequest([tier("critical", 20, [], chain.id), tier("warning", 5, [team.id], null)]),
				)
				yield* alerts.runSchedulerTick()
				yield* tick(alerts)
				state.tracesAggregateRows = errorRateRows(10)
				const severity = Effect.promise(() =>
					testDb.pglite.query<{ severity: string }>("select severity from alert_incidents"),
				).pipe(Effect.map((result) => result.rows[0]?.severity))
				yield* tick(alerts).pipe(
					Effect.andThen(severity),
					Effect.repeat({ until: (current) => current === "warning", times: 5 }),
				)
				assert.strictEqual(yield* severity, "warning")
				const paged = Arr.filter(requests, (request) => request === "trigger pager").length
				yield* ticks(alerts, 15)
				assert.lengthOf(
					Arr.filter(requests, (request) => request === "trigger pager"),
					paged,
				)
				const steps = yield* Effect.promise(() =>
					testDb.pglite.query<{ error_message: string }>(
						"select error_message from alert_delivery_events where destination_id = $1 order by attempt_number desc limit 1",
						[pager.id],
					),
				)
				assert.include(steps.rows[0]?.error_message ?? "", "dropped to a lower severity")
			}).pipe(
				Effect.provide(layerFor(testDb, state, requests, (request) => request === "trigger pager")),
			)
		},
	)

	it.effect("holds a step that falls due under a silence, and sends it once the silence ends", () => {
		const testDb = freshDb()
		const state = { tracesAggregateRows: errorRateRows(10) }
		const requests: Array<string> = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const { alerts, orgId, userId } = yield* setup("org_esc_silenced_step")
			yield* alerts.runSchedulerTick()
			yield* tick(alerts)
			assert.sameMembers(requests, ["trigger team", "trigger slack"])
			const silence = yield* silenceCheckout(orgId, userId)
			// The pager step falls due at minute 10; the silence holds it.
			yield* ticks(alerts, 15)
			assert.lengthOf(requests, 2)
			assert.strictEqual((yield* runRows(testDb, orgId))[0]?.status, "active")

			yield* silence.end
			yield* tick(alerts)
			assert.deepStrictEqual(requests.slice(2), ["trigger pager"])
			yield* ticks(alerts, 5)
			assert.deepStrictEqual(requests.slice(2), ["trigger pager"])
		}).pipe(Effect.provide(layerFor(testDb, state, requests)))
	})

	it.effect(
		"starts the chain of an incident that opens under a silence, paging step 1 once it ends",
		() => {
			const testDb = freshDb()
			const state = { tracesAggregateRows: errorRateRows(10) }
			const requests: Array<string> = []
			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const { alerts, orgId, userId } = yield* setup("org_esc_opened_silenced")
				const silence = yield* silenceCheckout(orgId, userId)
				yield* alerts.runSchedulerTick()
				yield* ticks(alerts, 5)
				assert.deepStrictEqual(requests, [])
				assert.deepStrictEqual(yield* runRows(testDb, orgId), [
					{ status: "active", steps_sent: 0, chain_name: "API escalation" },
				])

				yield* silence.end
				yield* tick(alerts)
				// The tier's held-back trigger and the chain's first step, each once.
				assert.sameMembers(requests, ["trigger team", "trigger slack"])
				yield* ticks(alerts, 5)
				assert.sameMembers(requests, ["trigger team", "trigger slack"])
			}).pipe(Effect.provide(layerFor(testDb, state, requests)))
		},
	)

	it.effect("restarts on the critical tier's own chain when a warning incident escalates", () => {
		const testDb = freshDb()
		const state = { tracesAggregateRows: errorRateRows(10) }
		const requests: Array<string> = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const chains = yield* EscalationChainsService
			const orgId = asOrgId("org_esc_supersede")
			const userId = asUserId("user_esc_supersede")
			const slack = yield* webhook(alerts, orgId, userId, "slack")
			const pager = yield* webhook(alerts, orgId, userId, "pager")
			const create = (name: string, destinationId: AlertDestinationId, repeatCount: number) =>
				chains.create(
					orgId,
					userId,
					adminGrants,
					new EscalationChainCreateRequest({
						name,
						steps: [{ targets: [{ type: "destination", destinationId }], waitMinutes: 30 }],
						repeatCount,
					}),
				)
			// The warning chain is still waiting to repeat when the incident escalates.
			const warnChain = yield* create("Warn chain", slack.id, 1)
			const pageChain = yield* create("Page chain", pager.id, 0)
			yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				ruleRequest([tier("critical", 20, [], pageChain.id), tier("warning", 5, [], warnChain.id)]),
			)
			yield* alerts.runSchedulerTick()
			yield* tick(alerts)
			assert.deepStrictEqual(requests, ["trigger slack"])
			state.tracesAggregateRows = errorRateRows(30)
			yield* ticks(alerts, 2)
			assert.deepStrictEqual(requests, ["trigger slack", "trigger pager"])
			assert.deepStrictEqual(
				Arr.map(yield* runRows(testDb, orgId), (row) => [row.chain_name, row.status]),
				[
					["Warn chain", "superseded"],
					["Page chain", "exhausted"],
				],
			)
		}).pipe(Effect.provide(layerFor(testDb, state, requests)))
	})

	it.effect("refuses a rule naming an unknown chain, and deleting a chain or destination in use", () => {
		const testDb = freshDb()
		const state = { tracesAggregateRows: errorRateRows(10) }
		const requests: Array<string> = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const { alerts, chains, orgId, userId, team, slack, chain, rule } = yield* setup("org_esc_guards")
			const unknown = yield* Effect.exit(
				alerts.createRule(
					orgId,
					userId,
					adminGrants,
					ruleRequest([
						tier("critical", 5, [team.id], decodeChainId("00000000-0000-4000-8000-0000000000ff")),
					]),
				),
			)
			assert.instanceOf(getError(unknown), AlertValidationError)

			const inUse = getError(yield* Effect.exit(chains.delete(orgId, adminGrants, chain.id)))
			assert.instanceOf(inUse, EscalationChainInUseError)
			assert.deepStrictEqual((yield* chains.get(orgId, chain.id)).ruleIds, [rule.id])

			const destinationInUse = getError(
				yield* Effect.exit(alerts.deleteDestination(orgId, adminGrants, slack.id)),
			)
			if (!Schema.is(AlertDestinationInUseError)(destinationInUse))
				return assert.fail("expected in use")
			assert.include(destinationInUse.message, "API escalation")

			yield* alerts.deleteRule(orgId, adminGrants, rule.id)
			yield* chains.delete(orgId, adminGrants, chain.id)
			assert.lengthOf((yield* chains.list(orgId)).chains, 0)
		}).pipe(Effect.provide(layerFor(testDb, state, requests)))
	})

	it.effect("refuses to delete a destination the error, security or AI alert settings notify", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const orgId = asOrgId("org_policy_guards")
			const userId = asUserId("user_policy_guards")
			const usesOf = (name: string, write: (id: string) => Promise<void>) =>
				Effect.gen(function* () {
					const { id } = yield* webhook(alerts, orgId, userId, name)
					yield* Effect.promise(() => write(id))
					const exit = yield* Effect.exit(alerts.deleteDestination(orgId, adminGrants, id))
					if (Exit.isSuccess(exit)) return "deleted"
					const error = getError(exit)
					return Schema.is(AlertDestinationInUseError)(error)
						? error.message
						: assert.fail("expected in use")
				})
			const used = "Destination is still used by the settings for"
			assert.strictEqual(
				yield* usesOf("route", (id) =>
					executeSql(
						testDb,
						`insert into error_notification_policies (org_id, environment_routes_json, updated_at, updated_by)
						values ($1, $2::jsonb, now(), 'u')`,
						[orgId, JSON.stringify([{ environments: ["production"], destinationIds: [id] }])],
					),
				),
				`${used} error notifications`,
			)
			assert.strictEqual(
				yield* usesOf("severity", (id) =>
					executeSql(
						testDb,
						`insert into issue_escalation_policies (org_id, rules_json, updated_at, updated_by)
						values ($1, $2::jsonb, now(), 'u')`,
						[orgId, JSON.stringify([{ severity: "critical", destinationIds: [id] }])],
					),
				),
				`${used} issue escalation`,
			)
			assert.strictEqual(
				yield* usesOf("overdue", (id) =>
					executeSql(
						testDb,
						`insert into security_finding_policies
						(org_id, critical_days, high_days, medium_days, low_days, overdue_destination_ids, created_at, updated_at, updated_by)
						values ($1, 1, 2, 3, 4, $2::jsonb, now(), now(), 'u')`,
						[orgId, JSON.stringify([id])],
					),
				),
				`${used} security due dates`,
			)
			assert.strictEqual(
				yield* usesOf("warning", (id) =>
					executeSql(
						testDb,
						`insert into smart_alerts_settings
						(org_id, page_destination_ids_json, warning_destination_ids_json, updated_at, updated_by)
						values ($1, '[]'::jsonb, $2::jsonb, now(), 'u')`,
						[orgId, JSON.stringify([id])],
					),
				),
				`${used} Maple AI Alerts`,
			)
			assert.strictEqual(yield* usesOf("free", () => Promise.resolve()), "deleted")
		}).pipe(Effect.provide(layerFor(testDb, { tracesAggregateRows: [] }, [])))
	})
})
