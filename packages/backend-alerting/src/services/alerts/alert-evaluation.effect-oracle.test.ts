/**
 * A law over alert evaluation end to end: a rule created through the service, the real scheduler
 * tick (`runSchedulerTick`) once a minute on a real (PGlite) database, and a warehouse that answers
 * each check with that minute's generated observation. From the series and the rule's comparator,
 * thresholds, minimum samples, breaches to fire and resolve after, the incidents that open and
 * resolve, and the trigger and resolve notifications queued for them, equal an independent model.
 *
 * The model reads only the docs (rule-evaluation.md, incidents.md): each check is breached,
 * healthy or skipped (no data, or fewer samples than the minimum); an incident opens on the Nth
 * breached check in a row and resolves on the Rth healthy check in a row; a skipped check moves
 * neither counter; a resolved incident stays resolved and a later breach opens a new one; a
 * reopen inside the renotify interval sends no trigger and no resolve (Flapping).
 *
 * Limits: one ungrouped error-rate rule with a 5-minute window (checked every minute) and one
 * warning tier; no "Out of the last" window; renotify fixed at a day, so every reopen in a series
 * is inside it and renotifications never fall due; no data never runs long enough for a hold's
 * time limit; one row per check. Reused only as reading: alerting-core's hysteresis model.
 */
import { afterAll } from "@effect/vitest"
import { AlertRuleUpsertRequest, type AlertComparator } from "@maple/domain/http"
import {
	Arbitrary,
	Array as Arr,
	Context,
	DateTime,
	Effect,
	Layer,
	Number as Num,
	Option,
	Order,
	String as Str,
} from "effect"
import { TestClock } from "effect/testing"
import { Gen, Oracle } from "@maple/oracle"
import { makeReusableTestDb } from "@maple/backend-testing/test-pglite"
import {
	adminGrants,
	alertServices,
	asOrgId,
	asUserId,
	createWebhookDestination,
	makeLayer,
	okFetch,
	tracesRow,
} from "./alerts-service-test-support"
import { stubWarehouseRows } from "./alerts-warehouse-test-support"
import { makeWarehouseServiceStub } from "@maple/backend-core/warehouse/warehouse-test-support"

const MINUTE_MS = 60_000
/** Minute-aligned; each check runs a second past its minute. */
const T0 = Date.UTC(2026, 10, 10, 12, 0, 0)
const ORG = asOrgId("org_alert_eval_oracle")
const USER = asUserId("user_alert_eval_oracle")
const RENOTIFY_MINUTES = 1440

// ---- histories ----

const COMPARATORS = ["gt", "gte", "lt", "lte", "eq", "neq", "between", "not_between"] as const

type Observation =
	| { readonly kind: "noData" }
	| { readonly kind: "value"; readonly value: number; readonly samples: number }

interface History {
	readonly comparator: (typeof COMPARATORS)[number]
	readonly threshold: number
	/** `thresholdUpper - threshold` for the range comparators. */
	readonly width: number
	readonly minimumSamples: number
	readonly breachesToFire: number
	readonly resolveAfter: number
	readonly series: ReadonlyArray<Observation>
}

const observation: Arbitrary.Arbitrary<Observation> = Gen.weighted(
	{ weight: 1, arbitrary: Arbitrary.Constant<Observation>({ kind: "noData" }) },
	{
		weight: 6,
		arbitrary: Arbitrary.map(
			Arbitrary.all({ value: Gen.int(0, 6), samples: Gen.pick([5, 50]) }),
			(o): Observation => ({ kind: "value", ...o }),
		),
	},
)

const arbitrary: Arbitrary.Arbitrary<History> = Arbitrary.all({
	comparator: Gen.pick(COMPARATORS),
	threshold: Gen.int(0, 6),
	width: Gen.int(0, 3),
	minimumSamples: Gen.pick([0, 10]),
	breachesToFire: Gen.int(1, 3),
	resolveAfter: Gen.int(1, 3),
	// Runs of one observation, so breach and healthy streaks (open, resolve, reopen) are common.
	series: Arbitrary.map(
		Gen.array(Arbitrary.all([observation, Gen.int(1, 4)]), { minLength: 1, maxLength: 12 }),
		(runs) =>
			Arr.take(
				Arr.flatMap(runs, ([o, n]) => Arr.replicate(o, n)),
				12,
			),
	),
})

// ---- plan ----

type Plan = History

/** One incident as minutes since T0. */
interface Incident {
	readonly opened: number
	readonly resolved: number | null
}

interface Outcome {
	readonly incidents: ReadonlyArray<Incident>
	/** Minutes after whose check an open incident was held ("waiting on data"). */
	readonly held: ReadonlyArray<number>
	/** Trigger and resolve notifications, by the incident's position in `incidents`. */
	readonly notifications: ReadonlyArray<{ readonly incident: number; readonly type: "trigger" | "resolve" }>
}

// ---- model, from rule-evaluation.md and incidents.md ----

const breaches = (plan: Plan, value: number): boolean => {
	const t = plan.threshold
	const upper = t + plan.width
	switch (plan.comparator) {
		case "gt":
			return value > t
		case "gte":
			return value >= t
		case "lt":
			return value < t
		case "lte":
			return value <= t
		case "eq":
			return value === t
		case "neq":
			return value !== t
		case "between":
			return value >= t && value <= upper
		case "not_between":
			return value < t || value > upper
	}
}

type Check = "breached" | "healthy" | "skipped"

const checkOf = (plan: Plan, o: Observation): Check =>
	o.kind === "noData" || o.samples < plan.minimumSamples
		? "skipped"
		: breaches(plan, o.value)
			? "breached"
			: "healthy"

interface ModelState {
	readonly breachRun: number
	readonly healthyRun: number
	readonly incidents: ReadonlyArray<Incident & { readonly silent: boolean }>
	readonly holding: boolean
	readonly held: ReadonlyArray<number>
}

const INITIAL: ModelState = { breachRun: 0, healthyRun: 0, incidents: [], holding: false, held: [] }

/** No data while open holds the incident; the hold lasts until a breach or the incident resolves. */
const withHold = (plan: Plan, o: Observation, minute: number, state: ModelState): ModelState => {
	const last = state.incidents[state.incidents.length - 1]
	const open = last !== undefined && last.resolved === null
	const holding = open && (o.kind === "noData" || (state.holding && checkOf(plan, o) !== "breached"))
	return { ...state, holding, held: holding ? [...state.held, minute] : state.held }
}

const model = (plan: Plan): Outcome => {
	const final = Arr.reduce(plan.series, INITIAL, (state, o, minute) =>
		withHold(plan, o, minute, step(plan, state, o, minute)),
	)
	return {
		held: final.held,
		incidents: Arr.map(final.incidents, ({ opened, resolved }) => ({ opened, resolved })),
		notifications: Arr.flatMap(final.incidents, (incident, index) =>
			incident.silent
				? []
				: [
						{ incident: index, type: "trigger" as const },
						...(incident.resolved === null
							? []
							: [{ incident: index, type: "resolve" as const }]),
					],
		),
	}
}

/** One check's effect on the breach and healthy runs and the incidents. */
const step = (plan: Plan, state: ModelState, o: Observation, minute: number): ModelState => {
	const check = checkOf(plan, o)
	if (check === "skipped") return state
	const last = state.incidents[state.incidents.length - 1]
	const open = last !== undefined && last.resolved === null
	if (check === "breached") {
		const breachRun = state.breachRun + 1
		if (open || breachRun < plan.breachesToFire) return { ...state, breachRun, healthyRun: 0 }
		// Every reopen is inside the day-long renotify interval of the first incident's trigger.
		return {
			...state,
			breachRun,
			healthyRun: 0,
			incidents: [
				...state.incidents,
				{ opened: minute, resolved: null, silent: state.incidents.length > 0 },
			],
		}
	}
	const healthyRun = state.healthyRun + 1
	if (!open || healthyRun < plan.resolveAfter) return { ...state, breachRun: 0, healthyRun }
	return {
		...state,
		breachRun: 0,
		healthyRun,
		incidents: [...Arr.dropRight(state.incidents, 1), { ...last, resolved: minute }],
	}
}

// ---- the service ----

const bucketOf = (ms: number) =>
	Str.replace("T", " ")(Str.slice(0, 19)(DateTime.formatIso(DateTime.makeUnsafe(ms))))

const rowsFor = (o: Observation, minute: number): ReadonlyArray<Record<string, unknown>> =>
	o.kind === "noData"
		? []
		: [
				tracesRow({
					// Inside the window that ends at this check's minute.
					bucket: bucketOf(T0 + (minute - 1) * MINUTE_MS),
					count: o.samples,
					errorRate: o.value,
				}),
			]

/** The series as the warehouse reads it, and the check the scheduler is running. */
interface Warehouse {
	series: ReadonlyArray<Observation>
	minute: number
}
class OracleWarehouse extends Context.Service<OracleWarehouse, Warehouse>()("AlertEvalOracleWarehouse") {}

const tickAt = (minute: number) => T0 + minute * MINUTE_MS + 1_000
const epochOf = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso))

/**
 * Spans the window ending at `endMs` held: the samples of the check that ran then, 0 at any other
 * time (a day before, or before the series). The liveness probe reads its windows this way.
 */
const spansEndingAt = (warehouse: Warehouse, endMs: number): number => {
	const minute = Num.round((endMs - 1_000 - T0) / MINUTE_MS, 0)
	const gap = tickAt(minute) - endMs
	const o = warehouse.series[minute]
	return o === undefined || o.kind === "noData" || gap > 30_000 || gap < -30_000 ? 0 : o.samples
}

/** The latest datetime literal in a compiled query: the end of its window. */
const windowEndOf = (sql: string): number =>
	Arr.reduce(
		Option.getOrElse(Str.match(/\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/g)(sql), () => []),
		0,
		(end, literal) => Num.max(end, epochOf(`${Str.replace(" ", "T")(literal)}Z`)),
	)

/** A warehouse answering the rule's query with the current check and the liveness probe by window. */
const seriesWarehouse = (warehouse: Warehouse) => {
	const checkRows = () =>
		Effect.succeed(rowsFor(warehouse.series[warehouse.minute] ?? { kind: "noData" }, warehouse.minute))
	return makeWarehouseServiceStub({
		rawSqlQuery: checkRows,
		...stubWarehouseRows((options, _tenant, sql) => {
			if (options?.context !== "telemetryLivenessPulse") return checkRows()
			const count = spansEndingAt(warehouse, windowEndOf(sql()))
			return Effect.succeed(count === 0 ? [] : [{ signal: "spans", count, lastSeen: bucketOf(T0) }])
		}),
		ingest: () => Effect.void,
	})
}

// One database for the file, emptied before each history: restoring the snapshot per history
// took most of each run and pushed its CI lane past the 240s budget.
const evaluationDb = makeReusableTestDb()
afterAll(() => evaluationDb.db.close())

/** An emptied database, alert services, warehouse and clock per evaluation. */
const evaluationLayer = Layer.unwrap(
	Effect.map(evaluationDb.fresh, (db) => {
		const warehouse: Warehouse = { series: [], minute: 0 }
		return Layer.mergeAll(
			makeLayer(db, seriesWarehouse(warehouse), { fetch: okFetch }),
			Layer.succeed(OracleWarehouse, warehouse),
			TestClock.layer(),
		)
	}),
)

/** Minutes since T0 of a check's timestamp (its tick, a second past the minute, or the minute itself). */
const minuteOf = (iso: string) => Num.round((epochOf(iso) - T0 - 1_000) / MINUTE_MS, 0)

const run = (plan: Plan) =>
	Effect.gen(function* () {
		const alerts = yield* alertServices
		const warehouse = yield* OracleWarehouse
		yield* TestClock.setTime(T0 - MINUTE_MS)
		const destination = yield* createWebhookDestination(alerts, ORG, USER)
		const range = plan.comparator === "between" || plan.comparator === "not_between"
		const comparator: AlertComparator = plan.comparator
		yield* alerts.createRule(
			ORG,
			USER,
			adminGrants,
			new AlertRuleUpsertRequest({
				name: "Oracle error rate",
				severity: "warning",
				enabled: true,
				signalType: "error_rate",
				comparator,
				threshold: plan.threshold,
				...(range ? { thresholdUpper: plan.threshold + plan.width } : undefined),
				windowMinutes: 5,
				minimumSampleCount: plan.minimumSamples,
				consecutiveBreachesRequired: plan.breachesToFire,
				consecutiveHealthyRequired: plan.resolveAfter,
				renotifyIntervalMinutes: RENOTIFY_MINUTES,
				destinationIds: [destination.id],
			}),
		)
		warehouse.series = plan.series
		const held = yield* Effect.forEach(plan.series, (_o, minute) =>
			Effect.gen(function* () {
				warehouse.minute = minute
				yield* TestClock.setTime(tickAt(minute))
				yield* alerts.runSchedulerTick()
				const after = yield* alerts.listIncidents(ORG, { limit: 100 })
				return Arr.some(after.incidents, (i) => i.resolvedAt === null && i.holdReason !== null)
					? [minute]
					: []
			}),
		).pipe(Effect.map(Arr.flatten))
		const listed = yield* alerts.listIncidents(ORG, { limit: 100 })
		const incidents = Arr.sort(
			listed.incidents,
			Order.mapInput(Order.String, (i: (typeof listed.incidents)[number]) => i.firstTriggeredAt),
		)
		const events = yield* alerts.listDeliveryEvents(ORG, { limit: 100, notificationsOnly: true })
		const positionOf = (id: string | null) =>
			Option.getOrElse(
				Arr.findFirstIndex(incidents, (i) => i.id === id),
				() => -1,
			)
		const outcome: Outcome = {
			held,
			incidents: Arr.map(incidents, (i) => ({
				opened: minuteOf(i.firstTriggeredAt),
				resolved: i.resolvedAt === null ? null : minuteOf(i.resolvedAt),
			})),
			notifications: Arr.sort(
				Arr.flatMap(events.events, (e) =>
					e.eventType === "trigger" || e.eventType === "resolve"
						? [{ incident: positionOf(e.incidentId), type: e.eventType }]
						: [],
				),
				Order.mapInput(
					Order.Tuple([Order.Number, Order.String]),
					(n: Outcome["notifications"][number]) =>
						[n.incident, n.type === "trigger" ? "a" : "b"] as const,
				),
			),
		}
		return outcome
	})

// ---- constructed histories ----

const v = (value: number, samples = 50): Observation => ({ kind: "value", value, samples })
const none: Observation = { kind: "noData" }

const base: History = {
	comparator: "gt",
	threshold: 3,
	width: 0,
	minimumSamples: 10,
	breachesToFire: 2,
	resolveAfter: 2,
	series: [v(5), v(5), v(1), v(1)],
}

Oracle.testLayer(
	Oracle.law({
		id: "alert-evaluation-incidents",
		statement:
			"For every error-rate rule (comparator, thresholds, minimum samples, breaches to fire, resolve after) and every series of per-minute observations, the scheduler opens an incident on the Nth breached check in a row and resolves it on the Rth healthy check in a row, skipped checks (no data, too few samples) moving neither, a later breach opening a new incident; the first incident's trigger and resolve are queued, and a reopen inside the renotify interval queues neither.",
		authority:
			"apps/landing docs: alerting/rule-evaluation.md (Windows and checks, Skipped checks and no data, Minimum samples, Check interval) and alerting/incidents.md (Lifecycle, Flapping); AlertComparator JSDoc for the range comparators.",
		limits: "One ungrouped error-rate rule, 5-minute window checked each minute, one warning tier, no Out of the last, renotify a day, one row per check.",
		owns: [
			"packages/backend-alerting/src/services/alerts/alert-rule-evaluator.ts#evaluateRule",
			"packages/backend-alerting/src/services/alerts/alert-evaluation-processor.ts",
		],
		histories: {
			arbitrary,
			runs: 50,
			base,
			states: ["opened", "resolved", "reopened silently", "skipped while open"],
			// Open, resolve and reopen rarely fit one 12-minute series; its constructed edges reach it.
			constructedOnly: ["reopened silently"],
			constructed: [
				{
					name: "opens on the second breach and resolves on the second healthy check",
					history: base,
				},
				{
					name: "a skipped check between breaches keeps the run",
					history: { ...base, series: [v(5), none, v(5, 5), v(5)] },
				},
				{
					name: "a healthy check between breaches restarts the run",
					history: { ...base, series: [v(5), v(1), v(5), v(5)] },
				},
				{
					name: "the value at the threshold with gt",
					history: { ...base, breachesToFire: 1, series: [v(3), v(4)] },
				},
				{
					name: "the value at the threshold with gte",
					history: { ...base, comparator: "gte", breachesToFire: 1, series: [v(3), v(4)] },
				},
				{
					name: "exactly the minimum sample count is a real check",
					history: { ...base, breachesToFire: 1, series: [v(5, 10), v(1, 10), v(1, 10)] },
				},
				{
					name: "a range rule at both bounds",
					history: {
						...base,
						comparator: "between",
						threshold: 2,
						width: 2,
						breachesToFire: 1,
						resolveAfter: 1,
						series: [v(2), v(5), v(4), v(1)],
					},
				},
				{
					name: "a reopen inside the renotify interval",
					history: {
						...base,
						breachesToFire: 1,
						resolveAfter: 1,
						series: [v(5), v(1), v(5), v(1)],
					},
				},
				{
					name: "a third incident after a silent reopen",
					history: {
						...base,
						breachesToFire: 1,
						resolveAfter: 1,
						series: [v(5), v(1), v(5), v(1), v(5), v(1)],
					},
				},
				{
					name: "no data while open holds the incident",
					history: { ...base, series: [v(5), v(5), none, none, v(1), v(1)] },
				},
			],
		},
		resolve: (h) => h,
		model,
		run,
		check: (_plan, observed, expected) => Oracle.differs("outcome", observed, expected),
		reached: (plan, _observed, expected) => {
			const checks = Arr.map(plan.series, (o) => checkOf(plan, o))
			const openAt = (minute: number) =>
				Arr.some(
					expected.incidents,
					(i) => i.opened < minute && (i.resolved === null || i.resolved > minute),
				)
			return [
				...(expected.incidents.length > 0 ? ["opened"] : []),
				...(Arr.some(expected.incidents, (i) => i.resolved !== null) ? ["resolved"] : []),
				...(expected.incidents.length > 1 ? ["reopened silently"] : []),
				...(Arr.some(checks, (c, minute) => c === "skipped" && openAt(minute))
					? ["skipped while open"]
					: []),
			]
		},
		calibrations: [
			{
				name: "an incident opened a check early",
				history: "opens on the second breach and resolves on the second healthy check",
				corrupt: (o) => ({
					...o,
					incidents: Arr.map(o.incidents, (i) => ({ ...i, opened: i.opened - 1 })),
				}),
			},
			{
				name: "no data while open recorded no hold",
				history: "no data while open holds the incident",
				corrupt: (o) => ({ ...o, held: [] }),
			},
			{
				name: "a resolve notification for a silent reopen",
				history: "a reopen inside the renotify interval",
				corrupt: (o): Outcome => ({
					...o,
					notifications: [...o.notifications, { incident: 1, type: "resolve" }],
				}),
			},
		],
	}),
	evaluationLayer,
	{ timeout: 240_000 },
)
