import * as PG from "@maple-dev/effect-orm/postgres"
import { OrgIngestKeys, OrgOnboardingState } from "@maple/db/tables"
import { OnboardingPersistenceError, type OrgId } from "@maple/domain/http"
import {
	Number as Num,
	Array as Arr,
	Clock,
	Context,
	Duration,
	Effect,
	Layer,
	Option,
	Order,
	String as Str,
} from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import { OnboardingService } from "./OnboardingService"
import { OrganizationService } from "./OrganizationService"
import { readOrgCreatedAt } from "./org-created-at"
import { SignalPresenceService } from "./SignalPresenceService"
import { firstDataSeen } from "./first-data"

/**
 * Orgs younger than this are probed until their first data lands. Older ones that never sent
 * data are abandoned signups; the setup audit still stamps them if they come back.
 */
export const FIRST_DATA_SWEEP_WINDOW = Duration.days(30)
/**
 * Bounds one tick's warehouse reads. Applied after the due check, not in SQL, so newer orgs that
 * are not due take no place. Newest first: older due orgs are left out while 100 newer ones are due.
 */
export const FIRST_DATA_SWEEP_LIMIT = 100
/** Safety cap on the 30-day candidate read; signups per window are far below it. */
const CANDIDATE_ROWS_CAP = 5_000
const PROBE_CONCURRENCY = 4
/** Probed every tick while this young; most orgs that send data do it in the first days. */
const EAGER_AGE = Duration.days(3)
/** The pollers' `first_data` cron interval; their schedule test fails when the two differ. */
export const FIRST_DATA_SWEEP_INTERVAL = Duration.minutes(5)
const TICK_MS = Duration.toMillis(FIRST_DATA_SWEEP_INTERVAL)
/** After that, once every six hours, so an abandoned signup costs ~970 probes, not ~8,600. */
const LATE_EVERY_TICKS = 72

/** Spreads late probes across the ticks instead of all orgs landing on the same one. */
const orgSlot = (orgId: string): number =>
	Arr.reduce(Str.split("")(orgId), 0, (hash, char) =>
		Num.remainder(
			Num.sum(
				Num.multiply(hash, 31),
				Option.getOrElse(Str.charCodeAt(char, 0), () => 0),
			),
			LATE_EVERY_TICKS,
		),
	)

/**
 * Whether an org first seen at `sinceMs` is probed on the tick at `nowMs`. A missed tick leaves its
 * older orgs for their next turn, six hours later.
 */
export const isProbeDue = (orgId: string, sinceMs: number, nowMs: number): boolean =>
	Num.subtract(nowMs, sinceMs) < Duration.toMillis(EAGER_AGE) ||
	Num.remainder(Num.sum(Math.floor(Num.divideUnsafe(nowMs, TICK_MS)), orgSlot(orgId)), LATE_EVERY_TICKS) ===
		0

interface Candidate {
	readonly orgId: OrgId
	/** When the org became a candidate: its onboarding row or its ingest key. */
	readonly sinceMs: number
	readonly userId: string | null
}

export interface FirstDataSweepResult {
	readonly candidates: number
	readonly stamped: number
	readonly failures: number
}

const toPersistenceError = (error: unknown) =>
	new OnboardingPersistenceError({
		message: error instanceof Error ? error.message : `First data sweep error: ${String(error)}`,
	})

/**
 * Stamps `firstDataReceivedAt` (and so emits `first_data_received`) for recent orgs whose
 * telemetry has arrived. Before this the stamp was only written when someone opened the setup
 * audit, so most orgs with data were never stamped and the funnel event barely fired.
 */
export class FirstDataSweepService extends Context.Service<FirstDataSweepService>()(
	"@maple/backend/services/org/FirstDataSweepService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const onboarding = yield* OnboardingService
			const signals = yield* SignalPresenceService
			const organizations = yield* OrganizationService
			const dbExecute = makeDbExecute(database, "FirstDataSweepService", toPersistenceError)

			const probe = Effect.fn("FirstDataSweepService.probe")(function* (candidate: Candidate) {
				yield* Effect.annotateCurrentSpan({ orgId: candidate.orgId })
				const report = yield* signals.read(systemTenant(candidate.orgId, ALERTING_SYSTEM_USER_ID), {
					excludeTestTrace: true,
				})
				const firstData = firstDataSeen(report)
				if (firstData === undefined) return false
				// The org's real creation time dates a row created here and lifts the event's time.
				return yield* onboarding.recordFirstDataReceived(
					candidate.orgId,
					readOrgCreatedAt(organizations, candidate.orgId),
					firstData,
					candidate.userId,
				)
			})

			/**
			 * Unstamped onboarding rows, plus orgs whose ingest key is recent but that have no stamp:
			 * Quick Start can send data before anything writes the onboarding row. Telemetry needs the
			 * key, so an org stamped since the window opened is the only one to leave out.
			 */
			const findCandidates = Effect.fn("FirstDataSweepService.findCandidates")(function* (
				cutoff: number,
				now: number,
			) {
				const [unstamped, stampedRecently, recentKeys] = yield* Effect.all(
					[
						dbExecute((db) =>
							db.run(
								PG.from(OrgOnboardingState)
									.select(($) => ({
										orgId: $.orgId,
										createdAt: $.createdAt,
										userId: $.userId,
									}))
									.where(($) => [$.firstDataReceivedAt.isNull(), $.createdAt.gt(cutoff)])
									.orderBy(($) => [[$.createdAt, "desc"]])
									.limit(CANDIDATE_ROWS_CAP),
							),
						),
						dbExecute((db) =>
							db.run(
								PG.from(OrgOnboardingState)
									.select(($) => ({ orgId: $.orgId }))
									.where(($) => [$.firstDataReceivedAt.gt(cutoff)]),
							),
						),
						dbExecute((db) =>
							db.run(
								PG.from(OrgIngestKeys)
									.select(($) => ({
										orgId: $.orgId,
										createdAt: $.createdAt,
										createdBy: $.createdBy,
									}))
									.where(($) => [$.createdAt.gt(cutoff)])
									.orderBy(($) => [[$.createdAt, "desc"]])
									.limit(CANDIDATE_ROWS_CAP),
							),
						),
					],
					{ concurrency: "unbounded" },
				)
				const known = new Set<string>([
					...Arr.map(unstamped, (row) => row.orgId),
					...Arr.map(stampedRecently, (row) => row.orgId),
				])
				const fromRows: ReadonlyArray<Candidate> = Arr.map(unstamped, (row) => ({
					orgId: row.orgId,
					sinceMs: row.createdAt,
					userId: row.userId,
				}))
				const fromKeys: ReadonlyArray<Candidate> = Arr.map(
					Arr.filter(recentKeys, (row) => !known.has(row.orgId)),
					(row) => ({
						orgId: row.orgId,
						createdAt: null,
						sinceMs: row.createdAt,
						userId: row.createdBy,
					}),
				)
				// Newest first across both sources, so the cap never drops a newer key-only org.
				const due = Arr.sort(
					Arr.filter([...fromRows, ...fromKeys], (candidate) =>
						isProbeDue(candidate.orgId, candidate.sinceMs, now),
					),
					Order.flip(Order.mapInput(Order.Number, (candidate: Candidate) => candidate.sinceMs)),
				)
				return Arr.take(due, FIRST_DATA_SWEEP_LIMIT)
			})

			const runTick = Effect.fn("FirstDataSweepService.runTick")(function* () {
				const now = yield* Clock.currentTimeMillis
				const candidates = yield* findCandidates(
					Num.subtract(now, Duration.toMillis(FIRST_DATA_SWEEP_WINDOW)),
					now,
				)
				// One org's failure must not stop the rest; the next tick probes it again.
				const outcomes = yield* Effect.forEach(
					candidates,
					(row) =>
						probe(row).pipe(
							Effect.map((stamped) => (stamped ? "stamped" : "pending")),
							Effect.catch((error) =>
								Effect.logWarning("First data probe failed").pipe(
									Effect.annotateLogs({ orgId: row.orgId, error: error.message }),
									Effect.as("failed"),
								),
							),
						),
					{ concurrency: PROBE_CONCURRENCY },
				)
				const result: FirstDataSweepResult = {
					candidates: candidates.length,
					stamped: Arr.filter(outcomes, (outcome) => outcome === "stamped").length,
					failures: Arr.filter(outcomes, (outcome) => outcome === "failed").length,
				}
				yield* Effect.annotateCurrentSpan({
					"maple.first_data.candidates": result.candidates,
					"maple.first_data.stamped": result.stamped,
					"maple.first_data.failures": result.failures,
				})
				return result
			})

			return { runTick }
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(OnboardingService.layer, SignalPresenceService.layer, OrganizationService.layer),
		),
	)
}
