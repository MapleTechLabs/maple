/**
 * A law over daily storage metering end to end: the hourly tick (`runStorageMetering`) on a real
 * (PGlite) ledger, sending through the usage tracker to a fake billing provider that fails the way
 * a real one does. Whatever the provider refuses, drops or counts without answering, once a clean
 * tick has run, what the provider counted equals a reference reducer over the ledger: every owed
 * (org, signal, day) once, at its GB-month share, and nothing else.
 *
 * The provider honours the `Idempotency-Key` header as the tracker relies on: a key it already
 * counted answers 409 and counts nothing. Its faults, cycled per call within a tick: refuse (503,
 * nothing counted), lost (counted, then 500), transport (nothing counted, the connection fails)
 * and lost transport (counted, then the connection fails).
 *
 * Limits: no billing-org links (payer is the org itself); ticks within three days of the first
 * ledger day, so every owed day stays inside the 7-day backfill; the ledger is written before the
 * first tick; provider timeouts are not generated (they take the transport branch).
 */
import { afterAll } from "@effect/vitest"
import {
	Arbitrary,
	Array as Arr,
	ConfigProvider,
	Context,
	DateTime,
	Effect,
	Layer,
	Order,
	String as Str,
} from "effect"
import { HttpClient, HttpClientError, HttpClientResponse, type HttpClientRequest } from "effect/http"
import { TestClock } from "effect/testing"
import { Diff, Gen, Oracle } from "@maple/oracle"
import { executeSql, makeReusableTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { runStorageMetering } from "./storage-metering"

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const GB = 1_000_000_000
/** 2026-11-25T00:00:00Z, a 30-day month. */
const TODAY = Date.UTC(2026, 10, 25)
/** The clean tick that drains every retry: 02:00 three days later. */
const DRAIN_DAY = 3
const DRAIN_HOUR = 2

// ---- histories ----

const SIGNALS = ["logs", "traces", "metrics", "events"] as const
const FAULTS = ["ok", "refuse", "lost", "transport", "lostTransport"] as const
type Fault = (typeof FAULTS)[number]

interface LedgerRow {
	readonly org: "org_a" | "org_b"
	readonly signal: (typeof SIGNALS)[number]
	/** Ingest day relative to TODAY. */
	readonly dayOffset: number
	readonly retentionDays: number
	readonly gb: number
}

interface Tick {
	readonly day: number
	readonly hour: number
	/** Cycled over the tick's provider calls; empty means every call succeeds. */
	readonly faults: ReadonlyArray<Fault>
}

interface History {
	readonly rows: ReadonlyArray<LedgerRow>
	readonly ticks: ReadonlyArray<Tick>
}

const arbitrary: Arbitrary.Arbitrary<History> = Arbitrary.all({
	rows: Gen.array(
		Arbitrary.all({
			org: Gen.pick(["org_a", "org_b"] as const),
			signal: Gen.pick(SIGNALS),
			dayOffset: Gen.int(-4, 1),
			retentionDays: Gen.pick([1, 2, 30]),
			gb: Gen.int(1, 40),
		}),
		{ maxLength: 6 },
	),
	ticks: Gen.array(
		Arbitrary.all({
			day: Gen.int(0, DRAIN_DAY - 1),
			// 01:00 to 05:00 bills; 00:xx and 05:00 onward are outside the metering hours.
			hour: Gen.int(0, 6),
			faults: Gen.array(Gen.pick(FAULTS), { maxLength: 4 }),
		}),
		{ minLength: 1, maxLength: 5 },
	),
})

// ---- plan ----

interface Plan {
	readonly rows: ReadonlyArray<LedgerRow>
	/** In time order, ending with the clean drain tick. */
	readonly ticks: ReadonlyArray<{ readonly atMs: number; readonly faults: ReadonlyArray<Fault> }>
}

const resolve = (h: History): Plan => ({
	rows: h.rows,
	ticks: [
		...Arr.map(
			Arr.sort(
				h.ticks,
				Order.mapInput(Order.Number, (t: Tick) => t.day * 24 + t.hour),
			),
			(t) => ({ atMs: TODAY + t.day * DAY_MS + t.hour * HOUR_MS + 60_000, faults: t.faults }),
		),
		{ atMs: TODAY + DRAIN_DAY * DAY_MS + DRAIN_HOUR * HOUR_MS, faults: [] },
	],
})

/** One usage the provider counted. */
interface Counted {
	readonly key: string
	readonly customer: string
	readonly feature: string
	readonly value: number
	/** The body's idempotency key agrees with the header the provider dedupes on. */
	readonly keysAgree: boolean
}

const byKey = Order.mapInput(Order.String, (c: Counted) => c.key)

// ---- model: a reference reducer over the ledger, from storage-metering's contract ----

const FEATURE = new Map([
	["logs", "storage_logs"],
	["traces", "storage_traces"],
	["metrics", "storage_metrics"],
	["profiles", "storage_profiles"],
])

const isoDay = (ms: number) => DateTime.formatIsoDateUtc(DateTime.makeUnsafe(ms))
const daysInMonth = (ms: number) =>
	DateTime.getPartUtc(DateTime.endOf(DateTime.makeUnsafe(ms), "month"), "day")

const model = (plan: Plan): ReadonlyArray<Counted> => {
	// The drain bills the 7 completed days ending the day before it; every earlier tick's days are inside.
	const lastDay = TODAY + (DRAIN_DAY - 1) * DAY_MS
	const days = Arr.makeBy(7, (i) => lastDay - (6 - i) * DAY_MS)
	const pairs = Arr.dedupe(Arr.map(plan.rows, (r) => `${r.org}|${r.signal}`))
	const owed = Arr.flatMap(days, (day) =>
		Arr.flatMap(pairs, (pair): ReadonlyArray<Counted> => {
			const [org, signal = ""] = Str.split("|")(pair)
			const feature = FEATURE.get(signal)
			// Received by the end of the day and still inside its own retention that day.
			const gb = Arr.reduce(plan.rows, 0, (sum, r) => {
				const ingest = TODAY + r.dayOffset * DAY_MS
				return `${r.org}|${r.signal}` === pair &&
					ingest <= day &&
					day < ingest + r.retentionDays * DAY_MS
					? sum + r.gb
					: sum
			})
			return feature === undefined || gb === 0
				? []
				: [
						{
							key: `storage:${org}:${signal}:${isoDay(day)}`,
							customer: org,
							feature,
							value: gb / daysInMonth(day),
							keysAgree: true,
						},
					]
		}),
	)
	return Arr.sort(owed, byKey)
}

// ---- the fake billing provider ----

interface ProviderState {
	readonly counted: Array<Counted>
	faults: ReadonlyArray<Fault>
	calls: number
}

class Provider extends Context.Service<Provider, ProviderState>()("StorageMeteringOracleProvider") {}
class OracleDb extends Context.Service<OracleDb, TestDb>()("StorageMeteringOracleDb") {}

interface TrackBody {
	readonly customer_id: string
	readonly feature_id: string
	readonly value: number
	readonly idempotency_key: string
}

const decodeBody = (request: HttpClientRequest.HttpClientRequest): TrackBody =>
	JSON.parse(request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}")

const providerClient = (state: ProviderState) =>
	HttpClient.make((request: HttpClientRequest.HttpClientRequest) =>
		Effect.suspend(() => {
			const fault =
				state.faults.length === 0 ? "ok" : (state.faults[state.calls % state.faults.length] ?? "ok")
			state.calls += 1
			const body = decodeBody(request)
			const key = request.headers["idempotency-key"] ?? ""
			const answer = (status: number) =>
				Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status })))
			const broken = Effect.fail(
				new HttpClientError.HttpClientError({
					reason: new HttpClientError.TransportError({ request, description: "connection reset" }),
				}),
			)
			if (Arr.some(state.counted, (c) => c.key === key)) return answer(409)
			const count = () =>
				state.counted.push({
					key,
					customer: body.customer_id,
					feature: body.feature_id,
					value: body.value,
					keysAgree: body.idempotency_key === key,
				})
			switch (fault) {
				case "ok":
					count()
					return answer(200)
				case "refuse":
					return answer(503)
				case "lost":
					count()
					return answer(500)
				case "transport":
					return broken
				case "lostTransport":
					count()
					return broken
			}
		}),
	)

// One database for the file, emptied before each history: restoring the snapshot per history
// took most of each run and pushed its CI lane past the 240s budget.
const evaluationDb = makeReusableTestDb()
afterAll(() => evaluationDb.db.close())

/** An emptied database, provider and clock per evaluation. */
const evaluationLayer = Layer.unwrap(
	Effect.map(evaluationDb.fresh, (db) => {
		const state: ProviderState = { counted: [], faults: [], calls: 0 }
		return Layer.mergeAll(
			db.layer,
			Layer.succeed(OracleDb, db),
			Layer.succeed(Provider, state),
			Layer.succeed(HttpClient.HttpClient, providerClient(state)),
			ConfigProvider.layer(ConfigProvider.fromUnknown({ AUTUMN_SECRET_KEY: "test_key" })),
			TestClock.layer(),
		)
	}),
)

const run = (plan: Plan) =>
	Effect.gen(function* () {
		const db = yield* OracleDb
		const provider = yield* Provider
		yield* Effect.forEach(
			plan.rows,
			(r) =>
				Effect.promise(() =>
					executeSql(
						db,
						`INSERT INTO ingest_storage_ledger (org_id, signal, day, retention_days, bytes)
						 VALUES ($1, $2, to_timestamp($3::float8 / 1000), $4, $5)
						 ON CONFLICT (org_id, signal, day, retention_days) DO UPDATE
						 SET bytes = ingest_storage_ledger.bytes + excluded.bytes`,
						[r.org, r.signal, TODAY + r.dayOffset * DAY_MS, r.retentionDays, r.gb * GB],
					),
				),
			{ discard: true },
		)
		yield* Effect.forEach(
			plan.ticks,
			(tick) =>
				Effect.gen(function* () {
					provider.faults = tick.faults
					provider.calls = 0
					yield* TestClock.setTime(tick.atMs)
					// A tick with an unbilled day fails; the next tick retries it.
					yield* Effect.ignore(runStorageMetering)
				}),
			{ discard: true },
		)
		return Arr.sort(provider.counted, byKey)
	})

// ---- constructed histories ----

const twoSignals: ReadonlyArray<LedgerRow> = [
	{ org: "org_a", signal: "logs", dayOffset: -2, retentionDays: 30, gb: 30 },
	{ org: "org_a", signal: "traces", dayOffset: -1, retentionDays: 2, gb: 6 },
]

Oracle.testLayer(
	Oracle.law({
		id: "storage-metering-provider-total",
		statement:
			"For every storage ledger and sequence of hourly ticks whose provider calls are refused, lost after counting, or broken in transit, once a clean tick has run the billing provider has counted every owed (org, signal, day) exactly once, at that day's GB-month share of the GB kept that day, and nothing else.",
		authority:
			"storage-metering.ts module JSDoc (each completed day billed once per org and signal, a refused day billed again under its own idempotency key, a 409 counted as accepted); autumn-tracker.ts (Idempotency-Key on every track call; trackFeatureUsageOrFail fails unless the provider accepted); storage-metering.ts keptOn (a row counts on days day..day+retention-1).",
		limits: "No billing-org links; every owed day inside the 7-day backfill; ledger fixed before the first tick; no provider timeouts.",
		owns: [
			"packages/backend-core/src/services/billing/storage-metering.ts#meterStorage",
			"packages/backend-core/src/services/billing/autumn-tracker.ts#trackFeatureUsageOrFail",
		],
		histories: {
			arbitrary,
			runs: 25,
			states: ["retried after a lost answer", "refused then billed", "ticks outside the hours"],
			constructed: [
				{
					name: "every call refused until the drain",
					history: {
						rows: twoSignals,
						ticks: [{ day: 0, hour: 1, faults: ["refuse"] }],
					},
				},
				{
					// The provider counts, then the answer is lost: the retry must not count again.
					name: "counted but the answer lost, retried twice",
					history: {
						rows: twoSignals,
						ticks: [
							{ day: 0, hour: 1, faults: ["lost"] },
							{ day: 0, hour: 2, faults: ["lostTransport"] },
						],
					},
				},
				{
					name: "one signal accepted, the other refused, on the same day",
					history: {
						rows: twoSignals,
						ticks: [
							{ day: 1, hour: 1, faults: ["ok", "refuse"] },
							{ day: 1, hour: 3, faults: ["refuse", "ok"] },
						],
					},
				},
				{
					name: "a row received after the day it would bill, and an unbilled signal",
					history: {
						rows: [
							{ org: "org_b", signal: "logs", dayOffset: 1, retentionDays: 1, gb: 3 },
							{ org: "org_b", signal: "events", dayOffset: -1, retentionDays: 30, gb: 9 },
						],
						ticks: [{ day: 2, hour: 4, faults: ["transport"] }],
					},
				},
				{
					name: "ticks only outside the metering hours",
					history: {
						rows: twoSignals,
						ticks: [
							{ day: 0, hour: 0, faults: [] },
							{ day: 1, hour: 6, faults: [] },
						],
					},
				},
			],
		},
		resolve,
		model,
		run,
		check: (_plan, observed, expected) => Oracle.differs("counted", observed, expected, Diff.near(1e-9)),
		reached: (plan) => {
			const faults = Arr.flatMap(plan.ticks, (t) => t.faults)
			const inHours = (atMs: number) => {
				const since = atMs % DAY_MS
				return since >= HOUR_MS && since < 5 * HOUR_MS
			}
			return [
				...(Arr.some(faults, (f) => f === "lost" || f === "lostTransport")
					? ["retried after a lost answer"]
					: []),
				...(Arr.some(faults, (f) => f === "refuse" || f === "transport")
					? ["refused then billed"]
					: []),
				...(Arr.some(Arr.dropRight(plan.ticks, 1), (t) => !inHours(t.atMs))
					? ["ticks outside the hours"]
					: []),
			]
		},
		calibrations: [
			{
				name: "a duplicated report",
				history: "counted but the answer lost, retried twice",
				corrupt: (counted) => Arr.sort([...counted, ...Arr.take(counted, 1)], byKey),
			},
			{
				name: "a dropped report",
				history: "one signal accepted, the other refused, on the same day",
				corrupt: (counted) => Arr.drop(counted, 1),
			},
		],
	}),
	evaluationLayer,
	{ timeout: 120_000 },
)
