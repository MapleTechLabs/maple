// SAFETY-FILE: JSON in this test is emitted by the fixture before its fields are asserted.
// Replays AlertDeliveryLease model paths (packages/alerting-core/src/protocols) against two
// AlertsService workers on one PGlite database, comparing the row and the workers after each step.
// The all-clear model is not mapped yet: its steps sit inside transactions, which one PGlite
// connection cannot hold open beside another worker's statements.
import { EmailAlertDestinationConfig, WebhookAlertDestinationConfig } from "@maple/domain/http"
import {
	leaseCases,
	STALLED_LEDGER_TRACE,
	STALLED_TRACE,
} from "@maple/alerting-core/delivery-lease-oracle-model"
import { describe, expect, it } from "@effect/vitest"
import { Conform, type Oracle } from "@maple/oracle"
import type { QueryOptions, Results } from "@electric-sql/pglite"
import {
	Array as Arr,
	Cause,
	Clock,
	DateTime,
	Deferred,
	Effect,
	Exit,
	Layer,
	Option,
	Schema,
	String as Str,
} from "effect"
import { TestClock } from "effect/testing"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDatabaseFromInstance } from "@maple/backend/testing/DatabasePgliteLive"
import { createTestDb, executeSql, type TestDb } from "@maple/backend/testing/test-pglite"
import {
	adminGrants,
	alertServices,
	asOrgId,
	asUserId,
	createErrorRateRule,
	emptyWarehouseRows,
	insertDeliveryEventRow,
	makeLayer,
	makeWarehouseStub,
	stubEmailService,
} from "./alerts-service-test-support"

type LeaseState = (typeof leaseCases.Shipped.model)["initial"]
type Pc = LeaseState["workers"][number]["pc"]

const BASE = 1_710_000_500_000
// One model tick is the renewal interval, a third of the 30s delivery lease.
const TICK = 10_000
const STOP_MARGIN = 5_000
const DELIVERY_KEY = "conform-page"
const INCIDENT_ID = "00000000-0000-4000-8000-000000000801"

class Stuck extends Schema.TaggedError<Stuck>()("Stuck", { message: Schema.String }) {}

/** A statement held at the database until the path says how it ends. */
interface Held {
	readonly release: () => void
	readonly refuse: () => void
}

interface Worker {
	readonly name: string
	readonly landed: Deferred.Deferred<void>
	forked: boolean
	sending: boolean
	sent: boolean
	done: boolean
	/** Set when the scheduler tick failed, so a failed drain never reads as an empty one. */
	failure: Option.Option<string>
	renew: Option.Option<Held>
	/** The send ledger write after a landed send. */
	mark: Option.Option<Held>
	finalize: Option.Option<Held>
	renewing: boolean
	renewalEnded: boolean
	leaseUntil: number
	id: string
}

interface Provider {
	sends: number
	/** Alerts the destination shows: a webhook receiver counts each new `idempotency-key` once. */
	effects: number
	readonly keys: Set<string>
}

/** Email has no idempotency key; the webhook receiver dedupes on the key `keyOf` reads. */
type Destination = (
	| { readonly kind: "email" }
	| { readonly kind: "webhook"; readonly keyOf: (key: string, worker: Worker) => string }
) & { readonly blindLedger?: boolean }

const HOOK_URL = "https://example.com/maple-hook"

type WorkerContext = Effect.Success<ReturnType<typeof buildWorker>>

interface Ctx {
	readonly db: TestDb
	readonly provider: Provider
	readonly workers: ReadonlyArray<{ readonly state: Worker; readonly context: WorkerContext }>
}

const newWorker = (name: string): Worker => ({
	name,
	landed: Deferred.makeUnsafe<void>(),
	forked: false,
	sending: false,
	sent: false,
	done: false,
	failure: Option.none(),
	renew: Option.none(),
	mark: Option.none(),
	finalize: Option.none(),
	renewing: false,
	renewalEnded: false,
	leaseUntil: 0,
	id: "",
})

// Bound timestamps reach PGlite as ISO strings.
const millis = (value: string) =>
	Option.getOrElse(Option.map(DateTime.make(value), DateTime.toEpochMillis), () => Number.NaN)

const RENEW = 'UPDATE "alert_delivery_events" SET "claim_expires_at" = $1'
const CLAIM =
	'UPDATE "alert_delivery_events" SET "status" = $1, "claimed_at" = $2, "claim_expires_at" = $3, "claimed_by" = $4'
const FINALIZE = 'UPDATE "alert_delivery_events" SET "attempted_at"'
const MARK = 'INSERT INTO "alert_delivery_sends"'
const LEDGER_READ = 'FROM "alert_delivery_sends"'

/**
 * PGlite as one worker sees it: its lease renewals, ledger and success writes wait for the path,
 * and every `execute` gets its own client, so a held statement blocks only itself, as a pool
 * would. `blindLedger` answers every send ledger read with no rows, as code without the check would.
 */
const gatedDatabase = (db: TestDb, worker: Worker, blindLedger: boolean) => {
	const query = <T>(
		sql: string,
		params: Array<string> = [],
		options?: QueryOptions,
	): Promise<Results<T>> => {
		const run = () => db.pglite.query<T>(sql, params, options)
		if (blindLedger && Str.startsWith("SELECT")(sql) && Str.includes(LEDGER_READ)(sql))
			return run().then((result) => ({ ...result, rows: [] }))
		if (Str.startsWith(CLAIM)(sql))
			return run().then((result) => {
				if (result.rows.length > 0) {
					worker.leaseUntil = millis(params[2] ?? "")
					worker.id = params[3] ?? ""
				}
				return result
			})
		const kind = Str.startsWith(RENEW)(sql)
			? "renew"
			: Str.startsWith(FINALIZE)(sql) && Arr.contains(params, "success")
				? "finalize"
				: Str.startsWith(MARK)(sql)
					? "mark"
					: undefined
		if (kind === undefined) return run()
		return new Promise<Results<T>>((resolve, reject) => {
			const held: Held = {
				release: () => {
					worker[kind] = Option.none()
					const landed = run().then((result) => {
						if (kind === "renew") {
							worker.renewing = false
							if (result.rows.length > 0) worker.leaseUntil = millis(params[0] ?? "")
							else worker.renewalEnded = true
						}
						return result
					})
					resolve(landed)
				},
				refuse: () => {
					worker[kind] = Option.none()
					worker.renewing = false
					reject(new Error(`${kind} refused`))
				},
			}
			if (kind === "renew") worker.renewing = true
			worker[kind] = Option.some(held)
		})
	}
	// Only `query` is exposed: @effect/sql-pglite's connection calls nothing else.
	const proxy = new Proxy(db.pglite, { get: (_, property) => (property === "query" ? query : undefined) })
	return Layer.effect(
		Database,
		Effect.gen(function* () {
			yield* Effect.promise(() => db.pglite.waitReady)
			return Database.of({
				execute: (fn) =>
					Effect.scoped(
						Effect.flatMap(Effect.orDie(makeDatabaseFromInstance(proxy)), (live) =>
							live.execute(fn),
						),
					),
			})
		}),
	)
}

/** The send blocks until the path lands it, then reaches the provider. */
const landSend = (worker: Worker, provider: Provider, key: Option.Option<string>) =>
	Effect.gen(function* () {
		worker.sending = true
		yield* Deferred.await(worker.landed)
		provider.sends += 1
		const fresh = Option.match(key, { onNone: () => true, onSome: (k) => !provider.keys.has(k) })
		if (fresh) provider.effects += 1
		Option.map(key, (k) => provider.keys.add(k))
		worker.sent = true
	})

const buildWorker = (db: TestDb, worker: Worker, provider: Provider, destination: Destination) => {
	const warehouse = makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows })
	const layer = { ...db, layer: gatedDatabase(db, worker, destination.blindLedger === true) }
	if (destination.kind === "email") {
		const email = { ...stubEmailService(), send: () => landSend(worker, provider, Option.none()) }
		return Layer.build(makeLayer(layer, warehouse, {}, email))
	}
	const receiver: typeof fetch = (input, init) =>
		(typeof input === "string" ? input : input instanceof URL ? input.href : input.url) !== HOOK_URL
			? Promise.resolve(new Response("", { status: 404 }))
			: Effect.runPromise(
					landSend(
						worker,
						provider,
						Option.map(
							Option.fromNullishOr(new Headers(init?.headers).get("idempotency-key")),
							(key) => destination.keyOf(key, worker),
						),
					),
				).then(() => new Response("", { status: 200 }))
	// The send waits on the path for ticks at a time, longer than the default delivery timeout.
	return Layer.build(
		makeLayer(
			layer,
			warehouse,
			{ fetch: receiver, deliveryTimeoutMs: () => 600_000 },
			stubEmailService(),
		),
	)
}

/** Waits, on the real event loop, until `ready` holds. */
const until = (ready: () => boolean, what: string) =>
	Effect.suspend(() =>
		ready() ? Effect.succeed(true) : Effect.as(TestClock.withLive(Effect.sleep("2 millis")), false),
	).pipe(
		Effect.repeat({ until: (ok) => ok, times: 2_500 }),
		Effect.flatMap((ok) =>
			ok || ready() ? Effect.void : Effect.fail(new Stuck({ message: `Waiting for ${what}` })),
		),
	)

const settle = TestClock.withLive(Effect.sleep("10 millis"))

const seed = (db: TestDb, kind: Destination["kind"]) =>
	Effect.gen(function* () {
		const alerts = yield* alertServices
		const orgId = asOrgId("org_conform")
		const userId = asUserId("user_conform")
		const destination = yield* Effect.orDie(
			alerts.createDestination(
				orgId,
				userId,
				adminGrants,
				kind === "email"
					? new EmailAlertDestinationConfig({
							type: "email",
							name: "On-call inbox",
							enabled: true,
							memberUserIds: [asUserId("user_ops")],
						})
					: new WebhookAlertDestinationConfig({
							type: "webhook",
							name: "Receiver",
							enabled: true,
							url: HOOK_URL,
						}),
			),
		)
		const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
		// The rule itself queues nothing; only the seeded page is delivered.
		yield* Effect.promise(() =>
			executeSql(db, "update alert_rules set query_spec_json = '{}'::jsonb where id = $1", [rule.id]),
		)
		yield* Effect.promise(() =>
			executeSql(
				db,
				`insert into alert_incidents (
				   id, org_id, rule_id, incident_key, rule_name, group_key, signal_type,
				   severity, status, comparator, threshold, first_triggered_at,
				   last_triggered_at, dedupe_key, created_at, updated_at
				 ) values (
				   $1, $2, $3, $1, 'Rule', 'checkout', 'error_rate', 'critical', 'open',
				   'gt', 5, now(), now(), $4, now(), now()
				 )`,
				[INCIDENT_ID, orgId, rule.id, DELIVERY_KEY],
			),
		)
		yield* Effect.promise(() =>
			insertDeliveryEventRow(db, {
				id: "00000000-0000-4000-8000-000000000802",
				orgId,
				incidentId: INCIDENT_ID,
				ruleId: rule.id,
				destinationId: destination.id,
				deliveryKey: DELIVERY_KEY,
				eventType: "trigger",
				attemptNumber: 1,
				status: "queued",
				scheduledAt: BASE - 10,
				payloadJson: JSON.stringify({
					eventType: "trigger",
					incidentId: INCIDENT_ID,
					incidentStatus: "open",
					dedupeKey: DELIVERY_KEY,
					observed: { value: 9, sampleCount: 10 },
				}),
			}),
		)
	})

const tickOf = (clock: number) => (clock - BASE - ((clock - BASE) % TICK)) / TICK

const setup = (destination: Destination) =>
	Effect.gen(function* () {
		const db = yield* Effect.acquireRelease(
			Effect.sync(() => createTestDb()),
			(opened) => Effect.promise(() => opened.close()),
		)
		const provider: Provider = { sends: 0, effects: 0, keys: new Set() }
		const workers = yield* Effect.forEach(["w1", "w2"], (name) => {
			const state = newWorker(name)
			return Effect.map(buildWorker(db, state, provider, destination), (context) => ({
				state,
				context,
			}))
		})
		yield* TestClock.setTime(BASE)
		yield* Effect.forEach(
			Arr.take(workers, 1),
			({ context }) => Effect.provide(seed(db, destination.kind), context),
			{ discard: true },
		)
		const ctx: Ctx = { db, provider, workers }
		return ctx
	})

const RetryRow = Schema.Struct({
	attempt_number: Schema.Number,
	status: Schema.String,
	scheduled_ms: Schema.Number,
})

// alertDeliveryRetryDelayMs for attempt 1: a minute, plus up to 999 ms of jitter.
const RETRY_DELAY = 60_000
const RETRY_JITTER = 1_000

/** The stopped attempt is failed and its retry is queued a minute after the stop. */
const expectRetry = (ctx: Ctx, stoppedAt: number) =>
	Effect.gen(function* () {
		const result = yield* Effect.promise(() =>
			ctx.db.pglite.query(
				`select attempt_number, status, (extract(epoch from scheduled_at) * 1000)::float8 as scheduled_ms
				 from alert_delivery_events where delivery_key = $1 order by attempt_number`,
				[DELIVERY_KEY],
			),
		)
		const rows = Schema.decodeUnknownSync(Schema.Array(RetryRow))(result.rows)
		const stopped = Arr.get(rows, rows.length - 2)
		const retry = Arr.last(rows)
		const ok =
			Option.exists(stopped, (row) => row.status === "failed") &&
			Option.exists(
				retry,
				(row) =>
					row.status === "queued" &&
					Option.exists(stopped, (s) => row.attempt_number === s.attempt_number + 1) &&
					row.scheduled_ms >= stoppedAt + RETRY_DELAY &&
					row.scheduled_ms < stoppedAt + RETRY_DELAY + RETRY_JITTER,
			)
		if (!ok)
			return yield* new Stuck({
				message: `Expected a failed attempt and a retry due ${RETRY_DELAY}ms after ${stoppedAt}, got ${JSON.stringify(rows)}`,
			})
	})

/** A worker's scheduler tick that failed, surfaced at the step where it was seen. */
const failedTicks = (ctx: Ctx) =>
	Effect.forEach(
		ctx.workers,
		({ state }) =>
			Option.match(state.failure, {
				onNone: () => Effect.void,
				onSome: (cause) =>
					Effect.fail(new Stuck({ message: `${state.name}'s scheduler tick failed: ${cause}` })),
			}),
		{ discard: true },
	)

const step = (ctx: Ctx, action: string) => Effect.andThen(applyStep(ctx, action), () => failedTicks(ctx))

const applyStep = (ctx: Ctx, action: string) =>
	Effect.gen(function* () {
		if (action === "Tick") {
			const clock = yield* Clock.currentTimeMillis
			yield* TestClock.setTime(BASE + (tickOf(clock) + 1) * TICK)
			return yield* settle
		}
		const parsed = /^(\w+)\(w([12])\)$/.exec(action)
		const worker = Arr.get(ctx.workers, Number(parsed?.[2] ?? 0) - 1)
		if (parsed === null || Option.isNone(worker))
			return yield* new Stuck({ message: `Unmapped action ${action}` })
		const { state: w, context } = worker.value
		switch (parsed[1]) {
			case "Claim": {
				w.forked = true
				const tick = Effect.flatMap(alertServices, (alerts) => alerts.runSchedulerTick())
				yield* Effect.forkScoped(
					tick.pipe(
						Effect.exit,
						Effect.tap((exit) =>
							Effect.sync(() => {
								if (Exit.isFailure(exit)) w.failure = Option.some(Cause.pretty(exit.cause))
							}),
						),
						Effect.ensuring(Effect.sync(() => (w.done = true))),
						Effect.provide(context),
					),
				)
				// A claim that finds the send in the ledger goes straight to the success write.
				return yield* until(
					() => w.sending || w.done || Option.isSome(w.finalize),
					`${w.name} to claim and start sending`,
				)
			}
			case "RenewOk":
			case "RenewFail": {
				yield* until(() => Option.isSome(w.renew) || w.renewalEnded || w.done, `${w.name} to renew`)
				const ok = parsed[1] === "RenewOk"
				Option.map(w.renew, (held) => (ok ? held.release() : held.refuse()))
				yield* until(() => !w.renewing, `${w.name}'s renewal write`)
				return yield* settle
			}
			case "SendLands": {
				yield* Deferred.succeed(w.landed, undefined)
				yield* until(() => w.sent, `${w.name}'s send to land`)
				return yield* until(
					() => Option.isSome(w.mark) || Option.isSome(w.finalize) || w.done,
					`${w.name}'s send ledger write`,
				)
			}
			case "MarkSent": {
				yield* until(() => Option.isSome(w.mark) || w.done, `${w.name}'s send ledger write`)
				Option.map(w.mark, (held) => held.release())
				return yield* until(() => Option.isSome(w.finalize) || w.done, `${w.name}'s success write`)
			}
			case "StopSend": {
				// The send is cut where the confirmed lease has STOP_MARGIN left, inside this tick.
				const stoppedAt = w.leaseUntil - STOP_MARGIN
				yield* TestClock.setTime(stoppedAt)
				yield* until(() => w.done, `${w.name} to stop sending`)
				return yield* Effect.andThen(failedTicks(ctx), () => expectRetry(ctx, stoppedAt))
			}
			case "FinalizeOk": {
				yield* until(() => Option.isSome(w.finalize) || w.done, `${w.name}'s success write`)
				Option.map(w.finalize, (held) => held.release())
				return yield* until(() => w.done, `${w.name} to finish`)
			}
			default:
				return yield* new Stuck({ message: `Unmapped action ${action}` })
		}
	})

const DeliveryRow = Schema.Struct({
	status: Schema.String,
	claimed_by: Schema.NullOr(Schema.String),
	expires_ms: Schema.NullOr(Schema.Number),
})

const pcOf = (w: Worker): Pc | "claiming" =>
	!w.forked
		? "idle"
		: w.done
			? "done"
			: Option.isSome(w.mark)
				? "marking"
				: w.sent || Option.isSome(w.finalize)
					? "finalize"
					: w.sending
						? "sending"
						: "claiming"

/** The delivery as both sides see it: one key, however many attempt rows the code keeps. */
const observe = (ctx: Ctx) =>
	Effect.gen(function* () {
		const clock = yield* Clock.currentTimeMillis
		const result = yield* Effect.promise(() =>
			ctx.db.pglite.query(
				`select status, claimed_by, (extract(epoch from claim_expires_at) * 1000)::float8 as expires_ms
				 from alert_delivery_events where delivery_key = $1 order by attempt_number`,
				[DELIVERY_KEY],
			),
		)
		const rows = Schema.decodeUnknownSync(Schema.Array(DeliveryRow))(result.rows)
		const ledger = yield* Effect.promise(() =>
			ctx.db.pglite.query("select delivery_key from alert_delivery_sends where delivery_key = $1", [
				DELIVERY_KEY,
			]),
		)
		const holder = Arr.findFirst(rows, (row) => row.status === "processing")
		const nameOf = (id: string | null) =>
			Option.getOrElse(
				Option.map(
					Arr.findFirst(ctx.workers, ({ state }) => state.id === id),
					({ state }) => state.name,
				),
				() => `unknown:${id}`,
			)
		return {
			now: tickOf(clock),
			sends: ctx.provider.sends,
			effects: ctx.provider.effects,
			marked: ledger.rows.length > 0,
			status: Arr.some(rows, (row) => row.status === "success")
				? "success"
				: Option.isSome(holder)
					? "processing"
					: "queued",
			claimedBy: Option.match(holder, {
				onNone: () => "none",
				onSome: (row) => nameOf(row.claimed_by),
			}),
			expires: Option.match(holder, {
				onNone: () => 0,
				onSome: (row) => ((row.expires_ms ?? Number.NaN) - BASE) / TICK,
			}),
			workers: Arr.map(ctx.workers, ({ state }) => pcOf(state)),
		}
	})

const makeDriver = (destination: Destination) => ({
	setup: setup(destination),
	apply: step,
	abstract: observe,
})

const driver = makeDriver({ kind: "email" })
/** A receiver that dedupes on `idempotency-key`, as the webhook docs ask. */
const webhookDriver = makeDriver({ kind: "webhook", keyOf: (key) => key })

// A send stopped for its lease fails the attempt and queues a retry a minute out, where the
// model leaves the row to its lease. Either way nobody holds it, so both read as queued.
const stopped = (s: LeaseState) =>
	s.status === "processing" &&
	Option.exists(
		Arr.get(s.workers, s.claimedBy === "w1" ? 0 : s.claimedBy === "w2" ? 1 : -1),
		(w) => w.pc === "done",
	)

const view = (s: LeaseState) => {
	const held = s.status === "processing" && !stopped(s)
	return {
		now: s.now,
		sends: s.sends,
		effects: s.effects,
		marked: s.marked,
		status: stopped(s) ? "queued" : s.status,
		claimedBy: held ? s.claimedBy : "none",
		expires: held ? s.expires : 0,
		workers: Arr.map(s.workers, (w): Pc | "claiming" => w.pc),
	}
}

/** The model without a reclaim after a stopped send: the code's retry is due a minute later. */
const withoutReclaimAfterStop = (model: Oracle.Model<LeaseState>): Oracle.Model<LeaseState> => ({
	...model,
	next: (s) =>
		Arr.filter(
			Arr.fromIterable(model.next(s)),
			([action]) => !(stopped(s) && Str.startsWith("Claim")(action)),
		),
})

const words = (actions: string) => Str.split(actions, " ")

describe("AlertDeliveryLease model against AlertsService", () => {
	it.effect(
		"Shipped: the real workers follow every replayed path",
		() =>
			Effect.gen(function* () {
				const report = yield* Conform.check(
					withoutReclaimAfterStop(leaseCases.Shipped.model),
					driver,
					{
						abstraction: view,
						paths: [
							words("Claim(w1) SendLands(w1) MarkSent(w1) FinalizeOk(w1) Tick"),
							words("Claim(w1) Tick RenewFail(w1) Tick RenewFail(w1) StopSend(w1) Tick"),
							words(
								"Claim(w1) Tick RenewOk(w1) Tick RenewOk(w1) SendLands(w1) Tick RenewOk(w1) MarkSent(w1) FinalizeOk(w1)",
							),
							words(
								"Claim(w2) Tick RenewFail(w2) Tick RenewOk(w2) Tick RenewOk(w2) SendLands(w2) MarkSent(w2) FinalizeOk(w2)",
							),
						],
						depth: 3,
						walks: { count: 24, length: 14, seed: 20261213 },
					},
				)
				expect(report.paths).toBe(44)
			}),
		120_000,
	)
})

describe("AlertDeliveryLease known divergences", () => {
	it.effect("a stopped send is retried a minute later, not when its lease ends as the model allows", () =>
		Effect.gen(function* () {
			const failure = yield* Effect.flip(
				Conform.check(leaseCases.Shipped.model, driver, {
					abstraction: view,
					paths: [
						words("Claim(w1) Tick RenewFail(w1) Tick RenewFail(w1) StopSend(w1) Tick Claim(w2)"),
					],
				}),
			)
			expect(failure.actions).toEqual(
				words("Claim(w1) Tick RenewFail(w1) Tick RenewFail(w1) StopSend(w1) Tick Claim(w2)"),
			)
			expect(failure.message).toContain(`at .status the system has "queued", the model "processing"`)
		}),
	)

	// The success write stalls past the lease and a second worker claims the row. It finds the
	// send in the ledger written right after the send, and records it instead of sending again.
	const stalled = words(STALLED_LEDGER_TRACE)

	it.effect("StalledFinalize: an email destination gets one email from two workers", () =>
		Effect.gen(function* () {
			const report = yield* Conform.check(leaseCases.StalledFinalizeNoKey.model, driver, {
				abstraction: view,
				paths: [stalled],
			})
			expect(report).toEqual({ paths: 1, steps: stalled.length })
		}),
	)

	it.effect("StalledFinalize: a webhook gets one send, deduped or not", () =>
		Effect.gen(function* () {
			const report = yield* Conform.check(leaseCases.StalledFinalize.model, webhookDriver, {
				abstraction: view,
				paths: [stalled],
			})
			expect(report).toEqual({ paths: 1, steps: stalled.length })
		}),
	)

	// Residual: the ledger write itself stalls past the lease, so the reclaim misses it and resends.
	const stalledMark = words(STALLED_TRACE)

	it.effect("StalledMark: a ledger write that outlasts the lease still mails twice (residual)", () =>
		Effect.gen(function* () {
			const report = yield* Conform.check(leaseCases.StalledMark.model, driver, {
				abstraction: view,
				paths: [stalledMark],
			})
			expect(report).toEqual({ paths: 1, steps: stalledMark.length })
		}),
	)

	it.effect("StalledMark: a webhook receiver deduping on idempotency-key still shows one alert", () =>
		Effect.gen(function* () {
			const report = yield* Conform.check(leaseCases.StalledMarkKeyed.model, webhookDriver, {
				abstraction: view,
				paths: [stalledMark],
			})
			expect(report).toEqual({ paths: 1, steps: stalledMark.length })
		}),
	)

	it.effect("calibration: a reclaim that skips the ledger check is caught sending again", () =>
		Effect.gen(function* () {
			const blind = makeDriver({ kind: "email", blindLedger: true })
			const failure = yield* Effect.flip(
				Conform.check(leaseCases.StalledFinalizeNoKey.model, blind, {
					abstraction: view,
					paths: [stalled],
				}),
			)
			expect(failure.actions).toEqual(Arr.dropRight(stalled, 1))
			expect(failure.message).toContain(`the system has "sending", the model "finalize"`)
		}),
	)

	it.effect("calibration: a key that changes with the claim is caught as a second alert", () =>
		Effect.gen(function* () {
			const perClaim = makeDriver({ kind: "webhook", keyOf: (key, worker) => `${key}@${worker.id}` })
			const failure = yield* Effect.flip(
				Conform.check(leaseCases.StalledMarkKeyed.model, perClaim, {
					abstraction: view,
					paths: [stalledMark],
				}),
			)
			expect(failure.actions).toEqual(stalledMark)
			expect(failure.message).toContain("at .effects the system has 2, the model 1")
		}),
	)

	it.effect("calibration: a renewal that lands where the model says it failed is caught", () =>
		Effect.gen(function* () {
			const lying: typeof driver = {
				...driver,
				apply: (ctx, action) => step(ctx, Str.replace("RenewFail", "RenewOk")(action)),
			}
			const failure = yield* Effect.flip(
				Conform.check(leaseCases.Shipped.model, lying, {
					abstraction: view,
					paths: [words("Claim(w1) Tick RenewFail(w1)")],
				}),
			)
			expect(failure.message).toContain("at .expires the system has 4, the model 3")
		}),
	)
})
