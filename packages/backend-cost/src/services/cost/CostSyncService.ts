// Cost sync: each tick brings `cost_sources` in step with the provider connections that supply cost,
// then claims due sources and runs a few plan steps each: HEAD (the trailing days), SETTLE (the open
// months) or BACKFILL (a month toward the floor). A step pulls its window through the provider's
// adapter and writes it whole under one `IngestedAt`; a failure backs the source off.
import { CostProvider } from "@maple/domain/cost"
import { IntegrationsPersistenceError, OrgId } from "@maple/domain/http"
import type { CostDailyRow } from "@maple/domain/tinybird"
import { CostSourceId } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import { CostSources, type CostSourceRow } from "@maple/db/tables"
import {
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Result,
	Schedule,
	Schema,
	Array as Arr,
	Number as Num,
	String as Str,
} from "effect"
import { Database, type DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { leaseClaimable, leaseStillOurs, nextImportBackoffMs } from "@maple/backend-integrations/lease"
import { pollFleet } from "@maple/backend-integrations/poll-fleet"
import type { CostProviderAdapter, CostProviderError } from "./CostProvider"
import { reconcileAwsCostSources } from "./aws-cost-sources"
import {
	type CostConnectionProvider,
	COST_CONNECTION_PROVIDERS,
	reconcileCostConnectionSources,
} from "./cost-connection-sources"
import { reconcileGithubCostSources } from "./github-cost-sources"
import { reconcileOpenRouterCostSources } from "./openrouter-cost-sources"
import { reconcilePlanetScaleCostSources } from "./planetscale-cost-sources"
import { reconcileVercelCostSources } from "./vercel-cost-sources"
import { AwsCostProvider } from "./providers/aws/AwsCostProvider"
import { AnthropicCostProvider } from "./providers/anthropic/AnthropicCostProvider"
import { CloudflareCostProvider } from "./providers/cloudflare/CloudflareCostProvider"
import { GithubCostProvider } from "./providers/github/GithubCostProvider"
import { OpenAiCostProvider } from "./providers/openai/OpenAiCostProvider"
import { MorphCostProvider } from "./providers/morph/MorphCostProvider"
import { OpenRouterCostProvider } from "./providers/openrouter/OpenRouterCostProvider"
import { PlanetScaleCostProvider } from "./providers/planetscale/PlanetScaleCostProvider"
import { VercelCostProvider } from "./providers/vercel/VercelCostProvider"
import { GcpCostProvider } from "./providers/gcp/GcpCostProvider"
import { reconcileGcpCostSources } from "./gcp-cost-sources"
import {
	advanceCostSync,
	batchWholeDays,
	COST_DATASOURCE,
	type CostSyncPlan,
	type CostSyncStep,
	HEAD_INTERVAL_MS,
	historyFloor,
	nextMonthStartMs,
	oversizedDay,
	planCostSync,
	toCostDailyRows,
	toWarehouseDateTime64,
	utcMonth,
	utcToday,
	BUDGET_REASON,
} from "./sync-plan"

/** Longer than the lane's 270-second deadline, so a live tick never loses its claim. */
const LEASE_MS = Num.multiply(20, 60_000)
/** `not_ready` and `auth` need the customer to change something: the source sits out at least this long. */
const SETUP_HOLD_MS = Num.multiply(Num.multiply(6, 60), 60_000)
/** A throttled provider sits the source out at least this long. */
const RATE_LIMIT_HOLD_MS = Num.multiply(60, 60_000)
/** A pull too large to read fails the same way on a retry, and bills again: one try a day. */
const TOO_LARGE_HOLD_MS = Num.multiply(Num.multiply(24, 60), 60_000)
/** A source whose history waits on the month's request budget is looked at again this much later at most. */
const BACKFILL_BUDGET_HOLD_MS = Num.multiply(Num.multiply(24, 60), 60_000)
const BUDGET_MESSAGE = "This month's provider request budget is spent; pulls resume next month."
/** A tick that starts a little early still picks up a backoff that ends on its schedule. */
const TICK_SLACK_MS = 60_000
/** At about a minute per claim (up to three steps) and two at a time, this fits the 270-second lane. */
const MAX_SOURCES_PER_TICK = 6
const SOURCE_CONCURRENCY = 2
/** Plan steps one claim runs, so a new source gets its open months and two months of history at once. */
const MAX_STEPS_PER_CLAIM = 3
/** Rows per `ingest` request, so a large window splits into bounded Events API bodies. */
const INGEST_BATCH_ROWS = 10_000
/** 3 attempts per batch, 500ms then 1s apart. Rows are idempotent under the sorting key. */
const INGEST_RETRY_SCHEDULE = Schedule.max([Schedule.exponential("500 millis", 2.0), Schedule.recurs(2)])
const LAST_ERROR_MAX_CHARS = 500

export class CostSyncWriteError extends Schema.TaggedError<CostSyncWriteError>()(
	"@maple/backend/cost/CostSyncWriteError",
	{ message: Schema.String },
) {}

/** Internal only: failing with it inside the failure span records the exception event error views read. */
class CostSyncFailedError extends Schema.TaggedError<CostSyncFailedError>()(
	"@maple/backend/cost/CostSyncFailedError",
	{
		message: Schema.String,
		orgId: OrgId,
		sourceId: CostSourceId,
		reason: Schema.String,
		reconnect: Schema.Boolean,
	},
) {}

export interface CostSyncSummary {
	/** Due sources this tick looked at. */
	readonly due: number
	readonly synced: number
	/** Claimed by another tick, or nothing to do. */
	readonly skipped: number
	readonly failures: number
	readonly rowsWritten: number
	/** Billable provider API requests the tick made. */
	readonly requests: number
}

export interface CostSyncServiceApi {
	readonly pollAllSources: Effect.Effect<CostSyncSummary, IntegrationsPersistenceError>
	/**
	 * Single-source step for the Effect Cluster `CostSourceEntity`. Claims and syncs up to
	 * `MAX_STEPS_PER_CLAIM` steps, returning the exact next epoch ms to wake (or `null` when the
	 * source is gone or disabled).
	 */
	readonly syncSourceById: (
		orgId: OrgId,
		sourceId: CostSourceId,
	) => Effect.Effect<{ readonly nextAtMs: number | null }, IntegrationsPersistenceError>
	/** Reconciles provider cost sources and returns every enabled source for Cluster seeding. */
	readonly reconcileAndListActiveSources: Effect.Effect<
		ReadonlyArray<{ readonly orgId: OrgId; readonly sourceId: CostSourceId }>,
		IntegrationsPersistenceError
	>
}

interface SourceOutcome {
	readonly status: "synced" | "skipped" | "failed"
	readonly rowsWritten: number
	readonly requests: number
}

/** `CostProviderError["reason"]`, or `write` when the warehouse did not take the rows. */
type FailureReason = CostProviderError["reason"] | "write"

interface StepFailure {
	readonly reason: FailureReason
	readonly message: string
	readonly reconnect?: boolean
}

/** A claim's run so far. `source` mirrors what the steps wrote, so the next plan reads it. */
interface SyncProgress {
	readonly source: CostSourceRow
	readonly plan: CostSyncPlan
	readonly steps: number
	/** Steps whose rows were written and whose frontier moved. */
	readonly advanced: number
	readonly rowsWritten: number
	readonly requests: number
	readonly failure: StepFailure | null
	/** Another tick holds the row now (or it is gone): nothing more is written. */
	readonly leaseLost: boolean
}

/** How long a failure holds the source at least; the claim's backoff stands when it is longer. */
const holdMs = (reason: FailureReason): number =>
	reason === "not_ready" || reason === "auth"
		? SETUP_HOLD_MS
		: reason === "rate_limited"
			? RATE_LIMIT_HOLD_MS
			: reason === "too_large"
				? TOO_LARGE_HOLD_MS
				: 0

const SKIPPED: SourceOutcome = { status: "skipped", rowsWritten: 0, requests: 0 }
const FAILED: SourceOutcome = { status: "failed", rowsWritten: 0, requests: 0 }

const makeCostDbExecute = (database: DatabaseApi) =>
	makeDbExecute(
		database,
		"CostSyncService",
		makePersistenceErrorMapper(IntegrationsPersistenceError, "Cost sync database error"),
	)

class CostConnectionProviders extends Context.Service<CostConnectionProviders>()(
	"@maple/backend/services/CostConnectionProviders",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeCostDbExecute(database)
			const adapters = {
				cloudflare: yield* CloudflareCostProvider,
				anthropic: yield* AnthropicCostProvider,
				openai: yield* OpenAiCostProvider,
				morph: yield* MorphCostProvider,
			} satisfies Record<CostConnectionProvider, CostProviderAdapter>
			/** The sources of every provider read with a pasted credential, in step with `cost_connections`. */
			const reconcileConnections = Effect.fn("CostSyncService.reconcileConnections")(function* (
				now: number,
			) {
				const reconciled = yield* dbExecute((db) =>
					Effect.forEach(COST_CONNECTION_PROVIDERS, (provider) =>
						reconcileCostConnectionSources(db, now, provider),
					),
				)
				yield* Effect.annotateCurrentSpan({
					"maple.cost.sources_created": Num.sumAll(Arr.map(reconciled, (entry) => entry.created)),
					"maple.cost.sources_removed": Num.sumAll(Arr.map(reconciled, (entry) => entry.removed)),
				})
			})
			return { adapters, reconcileConnections }
		}),
	},
) {}

export class CostSyncService extends Context.Service<CostSyncService, CostSyncServiceApi>()(
	"@maple/backend/services/cost/CostSyncService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeCostDbExecute(database)
			const connections = yield* CostConnectionProviders.make
			const warehouse = yield* WarehouseQueryService
			// One adapter per provider literal: a new provider does not compile until it has one.
			const adapters = {
				aws: yield* AwsCostProvider,
				openrouter: yield* OpenRouterCostProvider,
				github: yield* GithubCostProvider,
				vercel: yield* VercelCostProvider,
				planetscale: yield* PlanetScaleCostProvider,
				gcp: yield* GcpCostProvider,
				...connections.adapters,
			} satisfies Record<CostProvider, CostProviderAdapter>

			const leaseFree = ($: PG.ColumnAccessor<typeof CostSources.columns>, now: number) =>
				// A live lease never reaches past now + LEASE_MS; anything further is a corrupt value.
				leaseClaimable($.leaseUntil, now, Num.multiply(2, LEASE_MS))

			/** No hold or backoff stands on the row, give or take the tick's slack. */
			const attemptDue = ($: PG.ColumnAccessor<typeof CostSources.columns>, now: number) =>
				PG.or($.nextAttemptAt.isNull(), $.nextAttemptAt.lte(Num.sum(now, TICK_SLACK_MS)))

			/** AWS sources in step with every org's connections (see `reconcileAwsCostSources`). */
			const reconcileAws = Effect.fn("CostSyncService.reconcileAws")(function* (now: number) {
				const reconciled = yield* dbExecute((db) => reconcileAwsCostSources(db, now))
				yield* Effect.annotateCurrentSpan({
					"maple.cost.provider": "aws",
					"maple.cost.sources_created": reconciled.created,
					"maple.cost.sources_disabled": reconciled.disabled,
					"maple.cost.sources_enabled": reconciled.enabled,
					"maple.cost.sources_removed": reconciled.removed,
				})
			})

			/** OpenRouter sources in step with every org's saved key (see `reconcileOpenRouterCostSources`). */
			const reconcileOpenRouter = Effect.fn("CostSyncService.reconcileOpenRouter")(function* (
				now: number,
			) {
				const reconciled = yield* dbExecute((db) => reconcileOpenRouterCostSources(db, now))
				yield* Effect.annotateCurrentSpan({
					"maple.cost.provider": "openrouter",
					"maple.cost.sources_created": reconciled.created,
					"maple.cost.sources_removed": reconciled.removed,
				})
			})

			/** GitHub sources whose installation can no longer be read (see `reconcileGithubCostSources`). */
			const reconcileGithub = Effect.fn("CostSyncService.reconcileGithub")(function* () {
				const reconciled = yield* dbExecute((db) => reconcileGithubCostSources(db))
				yield* Effect.annotateCurrentSpan({
					"maple.cost.provider": "github",
					"maple.cost.sources_removed": reconciled.removed,
				})
			})

			/** Vercel sources whose connection is gone are removed (see `reconcileVercelCostSources`). */
			const reconcileVercel = Effect.fn("CostSyncService.reconcileVercel")(function* () {
				const reconciled = yield* dbExecute((db) => reconcileVercelCostSources(db))
				yield* Effect.annotateCurrentSpan({
					"maple.cost.provider": "vercel",
					"maple.cost.sources_removed": reconciled.removed,
				})
			})

			/** PlanetScale sources whose connection is gone or reads another organization by now. */
			const reconcilePlanetScale = Effect.fn("CostSyncService.reconcilePlanetScale")(function* () {
				const reconciled = yield* dbExecute((db) => reconcilePlanetScaleCostSources(db))
				yield* Effect.annotateCurrentSpan({
					"maple.cost.provider": "planetscale",
					"maple.cost.sources_removed": reconciled.removed,
				})
			})

			/** GCP sources whose billing export is gone, with its connector or by itself. */
			const reconcileGcp = Effect.fn("CostSyncService.reconcileGcp")(function* () {
				const reconciled = yield* dbExecute((db) => reconcileGcpCostSources(db))
				yield* Effect.annotateCurrentSpan({
					"maple.cost.provider": "gcp",
					"maple.cost.sources_removed": reconciled.removed,
				})
			})

			/** One function per provider or connection table; each owns the sources of its own. */
			const reconcile = (now: number) =>
				Effect.all(
					[
						reconcileAws(now),
						reconcileOpenRouter(now),
						reconcileGithub(),
						reconcileVercel(),
						connections.reconcileConnections(now),
						reconcilePlanetScale(),
						reconcileGcp(),
					],
					{ discard: true },
				)

			/** Enabled sources with a pull due and no backoff, healthy ones first. */
			const loadDue = (now: number) => {
				const today = utcToday(now)
				return dbExecute((db) =>
					db.run(
						PG.from(CostSources)
							.select(($) => ({
								id: $.id,
								orgId: $.orgId,
								consecutiveFailures: $.consecutiveFailures,
							}))
							.where(($) => [
								$.enabled.eq(true),
								leaseFree($, now),
								attemptDue($, now),
								PG.or(
									$.watermarkDate.isNull(),
									$.lastSyncedAt.isNull(),
									// A head due.
									$.lastSyncedAt.lte(Num.subtract(now, HEAD_INTERVAL_MS)),
									// History left to walk, down to each provider's own floor.
									...Arr.map(CostProvider.literals, (provider) =>
										PG.and(
											$.provider.eq(provider),
											$.backfillDate.gt(historyFloor(provider, today)),
										),
									),
									// A budget hold that ran out is claimed once more, if only to clear it.
									$.lastErrorReason.eq(BUDGET_REASON),
								),
							])
							.orderBy(($) => [
								// Failing sources go last, so a pile of them cannot take every slot.
								[PG.asBoolean($.lastError.isNull()), "desc"],
								[PG.asBoolean($.lastSyncedAt.isNull()), "desc"],
								[$.lastSyncedAt, "asc"],
								[$.updatedAt, "asc"],
							])
							.limit(MAX_SOURCES_PER_TICK),
					),
				)
			}

			/**
			 * Leases the row and backs it off up front, counting the attempt as a failure until it
			 * succeeds, so a sync killed mid-way also waits, longer each time. Success resets the count.
			 */
			const claim = (candidate: Pick<CostSourceRow, "id" | "consecutiveFailures">, now: number) =>
				dbExecute((db) =>
					db.run(
						PG.update(CostSources)
							.set({
								leaseUntil: Num.sum(now, LEASE_MS),
								nextAttemptAt: Num.sum(
									now,
									nextImportBackoffMs(candidate.consecutiveFailures),
								),
								consecutiveFailures: Num.increment(candidate.consecutiveFailures),
								updatedAt: now,
							})
							.where(($) => [
								$.id.eq(candidate.id),
								$.enabled.eq(true),
								leaseFree($, now),
								// An overlapping tick may have held the row since this one loaded it as due.
								attemptDue($, now),
							])
							.returning(),
					),
				).pipe(Effect.map((rows) => rows[0] ?? null))

			/**
			 * Compare-and-set on the claimed lease, so a tick that outlived it never touches a
			 * successor's row. False when the row was not ours any more.
			 */
			const updateLeased = (
				source: CostSourceRow,
				set: PG.UpdateSetOf<typeof CostSources>,
				now: number,
			) =>
				dbExecute((db) =>
					db.run(
						PG.update(CostSources)
							.set({ updatedAt: now, ...set })
							.where(($) => [
								$.id.eq(source.id),
								leaseStillOurs($.leaseUntil, source.leaseUntil),
							])
							.returning(($) => ({ id: $.id })),
					),
				).pipe(Effect.map(Arr.isReadonlyArrayNonEmpty))

			const finish = (source: CostSourceRow, set: PG.UpdateSetOf<typeof CostSources>, now: number) =>
				updateLeased(source, { leaseUntil: null, ...set }, now)

			/** Logs the failure and fails a child span with it, so it reaches error views; never fails the caller. */
			const observeFailure = (source: CostSourceRow, failure: StepFailure) =>
				Effect.gen(function* () {
					yield* Effect.logWarning("cost sync failed").pipe(
						Effect.annotateLogs({
							orgId: source.orgId,
							sourceId: source.id,
							provider: source.provider,
							reason: failure.reason,
							error: failure.message,
						}),
					)
					return yield* new CostSyncFailedError({
						message: failure.message,
						orgId: source.orgId,
						sourceId: source.id,
						reason: failure.reason,
						reconnect: failure.reconnect ?? false,
					})
				}).pipe(
					Effect.withSpan("CostSyncService.syncFailed", {
						attributes: {
							orgId: source.orgId,
							"maple.cost.source_id": source.id,
							"maple.cost.provider": source.provider,
							"maple.cost.error_reason": failure.reason,
							"maple.cost.error": failure.message,
						},
					}),
					Effect.ignore,
				)

			// A batch that still fails after its retries leaves the earlier batches newest until a re-pull.
			// Batches hold whole days, so those are complete days: a step with a day above the size is refused.
			const write = (orgId: OrgId, rows: ReadonlyArray<CostDailyRow>) =>
				Effect.forEach(
					batchWholeDays(rows, INGEST_BATCH_ROWS),
					(batch) =>
						warehouse
							.ingest(systemTenant(orgId, ALERTING_SYSTEM_USER_ID), COST_DATASOURCE, batch)
							.pipe(Effect.retry(INGEST_RETRY_SCHEDULE)),
					{ discard: true },
				).pipe(
					Effect.mapError(
						(error) =>
							new CostSyncWriteError({
								message: `Maple could not store the cost rows: ${error.message}`,
							}),
					),
				)

			/** The month's billable request count with `requests` more; a new UTC month starts it over. */
			const countRequests = (source: CostSourceRow, requests: number, now: number) => {
				const month = utcMonth(now)
				return {
					requestsMonth: month,
					requestsCount:
						source.requestsMonth === month ? Num.sum(source.requestsCount, requests) : requests,
				}
			}

			/**
			 * One plan step: pull the window, count its requests, write it whole under one `IngestedAt`,
			 * then move the frontier. A failure or a lost lease leaves the frontier where it was.
			 */
			const syncStep = Effect.fn("CostSyncService.syncStep")(function* (
				progress: SyncProgress,
				step: CostSyncStep,
			) {
				const { source } = progress
				const now = yield* Clock.currentTimeMillis
				yield* Effect.annotateCurrentSpan({
					orgId: source.orgId,
					"maple.cost.provider": source.provider,
					"maple.cost.mode": step.mode,
					"maple.cost.start_day": step.startDay,
					"maple.cost.end_day": step.endDay,
				})
				const pulled = yield* adapters[source.provider]
					.pull(
						{ orgId: source.orgId, connectionRef: source.connectionRef },
						{ startDay: step.startDay, endDay: step.endDay },
					)
					.pipe(Effect.result)
				// A failed pull was billed for what it asked before it failed.
				const requests = Result.isFailure(pulled) ? pulled.failure.requests : pulled.success.requests
				yield* Effect.annotateCurrentSpan("maple.cost.requests", requests)
				const counted = countRequests(source, requests, now)
				const done = (set: Partial<SyncProgress>): SyncProgress => ({
					...progress,
					source: { ...source, ...counted },
					steps: Num.increment(progress.steps),
					requests: Num.sum(progress.requests, requests),
					...set,
				})
				// Doubles as the lease check before anything reaches the warehouse.
				if (!(yield* updateLeased(source, counted, now))) return done({ leaseLost: true })
				if (Result.isFailure(pulled)) {
					const { reason, message, reconnect = false } = pulled.failure
					return done({ failure: { reason, message, reconnect } })
				}
				// Readers keep only the newest `IngestedAt` per source and day, so each must be a whole pull.
				const { rows, outsideWindow } = toCostDailyRows(
					{
						orgId: source.orgId,
						sourceId: source.id,
						provider: source.provider,
						ingestedAt: toWarehouseDateTime64(now),
					},
					pulled.success.rows,
					step,
				)
				yield* Effect.annotateCurrentSpan("maple.cost.rows_outside_window", outsideWindow)
				if (outsideWindow > 0) {
					yield* Effect.logWarning("cost pull returned rows outside its window").pipe(
						Effect.annotateLogs({
							orgId: source.orgId,
							sourceId: source.id,
							provider: source.provider,
							startDay: step.startDay,
							endDay: step.endDay,
							rowsOutsideWindow: outsideWindow,
						}),
					)
				}
				// Before any row is written: a day split over two requests could be published by halves.
				const oversized = oversizedDay(rows, INGEST_BATCH_ROWS)
				if (Option.isSome(oversized)) {
					const { day, rows: dayRows } = oversized.value
					yield* Effect.annotateCurrentSpan("maple.cost.oversized_day", day)
					return done({
						failure: {
							reason: "too_large",
							message: `${day} has ${dayRows} cost rows: the account has more cost rows a day than one pull stores (${INGEST_BATCH_ROWS}).`,
						},
					})
				}
				const written = yield* write(source.orgId, rows).pipe(Effect.result)
				if (Result.isFailure(written)) {
					return done({ failure: { reason: "write", message: written.failure.message } })
				}
				yield* Effect.annotateCurrentSpan("maple.cost.rows_written", rows.length)
				const advanced = advanceCostSync(source, step, now)
				const rowsWritten = Num.sum(progress.rowsWritten, rows.length)
				if (!(yield* updateLeased(source, advanced, now)))
					return done({ rowsWritten, leaseLost: true })
				const next = { ...source, ...counted, ...advanced }
				return done({
					source: next,
					rowsWritten,
					advanced: Num.increment(progress.advanced),
					plan: planCostSync(next, now),
				})
			})

			/** Step after step, re-planning from what the last one wrote, until idle, a failure or the cap. */
			const runSteps = (
				state: SyncProgress,
			): Effect.Effect<SyncProgress, IntegrationsPersistenceError> =>
				state.failure !== null ||
				state.leaseLost ||
				state.plan.mode === "idle" ||
				state.steps >= MAX_STEPS_PER_CLAIM
					? Effect.succeed(state)
					: syncStep(state, state.plan).pipe(Effect.flatMap(runSteps))

			const syncSource = Effect.fn("CostSyncService.syncSource")(function* (
				claimed: CostSourceRow,
				claimedAt: number,
			) {
				yield* Effect.annotateCurrentSpan({
					orgId: claimed.orgId,
					"maple.cost.source_id": claimed.id,
					"maple.cost.provider": claimed.provider,
				})
				const first = planCostSync(claimed, claimedAt)
				yield* Effect.annotateCurrentSpan("maple.cost.mode", first.mode)
				const progress = yield* runSteps({
					source: claimed,
					plan: first,
					steps: 0,
					advanced: 0,
					rowsWritten: 0,
					requests: 0,
					failure: null,
					leaseLost: false,
				})
				const { source, failure, plan, rowsWritten, requests } = progress
				const budget = plan.mode === "idle" ? plan.budget : undefined
				const now = yield* Clock.currentTimeMillis
				const outcome = (status: SourceOutcome["status"]) =>
					Effect.annotateCurrentSpan({
						"maple.cost.steps": progress.steps,
						"maple.cost.rows_written": rowsWritten,
						"maple.cost.requests": requests,
						"maple.cost.outcome": status,
						"maple.cost.budget": budget ?? "none",
					}).pipe(Effect.as({ status, rowsWritten, requests } satisfies SourceOutcome))
				if (progress.leaseLost) return yield* outcome("skipped")
				if (failure !== null) {
					yield* observeFailure(source, failure)
					// The claim already counted this failure and set its backoff. A claim that moved a frontier
					// first is not a failing source: its count starts over and the rest waits the base backoff.
					const progressed = progress.advanced > 0
					const backoffUntil = progressed
						? Num.sum(now, nextImportBackoffMs(0))
						: (source.nextAttemptAt ?? Num.sum(now, nextImportBackoffMs(0)))
					yield* finish(
						source,
						{
							lastError: Str.slice(0, LAST_ERROR_MAX_CHARS)(failure.message),
							lastErrorReason: failure.reason,
							// Some reasons wait longer than the backoff.
							nextAttemptAt: Num.ReducerMax.combine(
								backoffUntil,
								Num.sum(now, holdMs(failure.reason)),
							),
							consecutiveFailures: progressed ? 0 : source.consecutiveFailures,
						},
						now,
					)
					return yield* outcome("failed")
				}
				const stepped = progress.steps > 0
				// A budget hold is not a failure: a claim that only met it leaves the count as it found it.
				const failuresBeforeClaim = Num.ReducerMax.combine(
					0,
					Num.decrement(source.consecutiveFailures),
				)
				if (budget === "monthly") {
					yield* Effect.logWarning("cost sync held by the monthly request budget").pipe(
						Effect.annotateLogs({
							orgId: source.orgId,
							sourceId: source.id,
							provider: source.provider,
							requestsMonth: source.requestsMonth,
							requestsCount: source.requestsCount,
						}),
					)
					// Until the month's count starts over; without the hold every tick would claim it again.
					yield* finish(
						source,
						{
							lastError: BUDGET_MESSAGE,
							lastErrorReason: BUDGET_REASON,
							nextAttemptAt: nextMonthStartMs(now),
							consecutiveFailures: stepped ? 0 : failuresBeforeClaim,
						},
						now,
					)
					return yield* outcome(stepped ? "synced" : "skipped")
				}
				// History waits for next month: look again when the head is next due, a day on at most.
				const heldUntil =
					budget === "backfill"
						? Num.ReducerMin.combine(
								Num.sum(now, BACKFILL_BUDGET_HOLD_MS),
								source.lastSyncedAt === null
									? Num.sum(now, BACKFILL_BUDGET_HOLD_MS)
									: Num.sum(source.lastSyncedAt, HEAD_INTERVAL_MS),
							)
						: null
				if (!stepped) {
					const wasHeld = source.lastErrorReason === BUDGET_REASON
					yield* finish(
						source,
						{
							nextAttemptAt: heldUntil,
							consecutiveFailures: budget === "backfill" ? failuresBeforeClaim : 0,
							// The hold ended (a new month) and nothing was due: it is no error to keep.
							lastError: wasHeld ? null : source.lastError,
							lastErrorReason: wasHeld ? null : source.lastErrorReason,
						},
						now,
					)
					return yield* outcome("skipped")
				}
				yield* finish(
					source,
					{
						lastError: null,
						lastErrorReason: null,
						nextAttemptAt: heldUntil,
						consecutiveFailures: 0,
					},
					now,
				)
				return yield* outcome("synced")
			})

			/** Claim and sync each due source; a lost claim is a skip. */
			const syncDue = (
				due: ReadonlyArray<Pick<CostSourceRow, "id" | "orgId" | "consecutiveFailures">>,
			) =>
				Effect.gen(function* () {
					yield* Effect.annotateCurrentSpan("maple.cost.due_sources", due.length)
					// One source's database failure must not fail the tick.
					const outcomes = yield* pollFleet(
						due,
						(candidate) =>
							Effect.gen(function* () {
								// Each claim reads its own clock: a late claim in a long tick still gets a full lease.
								const claimedAt = yield* Clock.currentTimeMillis
								const source = yield* claim(candidate, claimedAt)
								return source === null ? SKIPPED : yield* syncSource(source, claimedAt)
							}),
						{
							message: "cost sync failed",
							annotations: (candidate) => ({ orgId: candidate.orgId, sourceId: candidate.id }),
							fallback: () => FAILED,
						},
						SOURCE_CONCURRENCY,
					)
					const count = (status: SourceOutcome["status"]) =>
						Arr.filter(outcomes, (outcome) => outcome.status === status).length
					const summary = {
						due: due.length,
						synced: count("synced"),
						skipped: count("skipped"),
						failures: count("failed"),
						rowsWritten: Arr.reduce(outcomes, 0, (sum, outcome) =>
							Num.sum(sum, outcome.rowsWritten),
						),
						requests: Arr.reduce(outcomes, 0, (sum, outcome) => Num.sum(sum, outcome.requests)),
					} satisfies CostSyncSummary
					yield* Effect.annotateCurrentSpan({
						"maple.cost.synced_sources": summary.synced,
						"maple.cost.failed_sources": summary.failures,
						"maple.cost.rows_written": summary.rowsWritten,
						"maple.cost.requests": summary.requests,
					})
					return summary
				})

			const pollAllSources = Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis
				yield* reconcile(now)
				const due = yield* loadDue(now)
				return yield* syncDue(due)
			}).pipe(Effect.withSpan("CostSyncService.pollAllSources"))

			const nextSourceWakeAt = (row: CostSourceRow, now: number): number => {
				if (row.nextAttemptAt !== null && row.nextAttemptAt > now) return row.nextAttemptAt
				const nextPlan = planCostSync(row, now)
				if (nextPlan.mode !== "idle") {
					return Num.sum(now, 30_000)
				}
				return row.lastSyncedAt === null
					? Num.sum(now, HEAD_INTERVAL_MS)
					: Num.ReducerMax.combine(
							Num.sum(now, 60_000),
							Num.sum(row.lastSyncedAt, HEAD_INTERVAL_MS),
						)
			}

			const syncSourceById = Effect.fn("CostSyncService.syncSourceById")(function* (
				orgId: OrgId,
				sourceId: CostSourceId,
			) {
				const now = yield* Clock.currentTimeMillis
				const [current] = yield* dbExecute((db) =>
					db.run(
						PG.from(CostSources)
							.select("id", "orgId", "consecutiveFailures", "enabled")
							.where(($) => [$.id.eq(sourceId), $.orgId.eq(orgId)])
							.limit(1),
					),
				)
				if (current === undefined || !current.enabled) {
					return { nextAtMs: null }
				}
				const claimed = yield* claim(
					{ id: current.id, consecutiveFailures: current.consecutiveFailures },
					now,
				)
				if (claimed !== null) {
					yield* syncSource(claimed, now)
				}
				const afterNow = yield* Clock.currentTimeMillis
				const [refreshed] = yield* dbExecute((db) =>
					db.run(
						PG.from(CostSources)
							.select()
							.where(($) => [$.id.eq(sourceId), $.orgId.eq(orgId), $.enabled.eq(true)])
							.limit(1),
					),
				)
				return { nextAtMs: refreshed === undefined ? null : nextSourceWakeAt(refreshed, afterNow) }
			})

			const reconcileAndListActiveSources = Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis
				yield* reconcile(now)
				return yield* dbExecute((db) =>
					db.run(
						PG.from(CostSources)
							.select(($) => ({ orgId: $.orgId, sourceId: $.id }))
							.where(($) => [$.enabled.eq(true)]),
					),
				)
			}).pipe(Effect.withSpan("CostSyncService.reconcileAndListActiveSources"))

			return {
				pollAllSources,
				syncSourceById,
				reconcileAndListActiveSources,
			} satisfies CostSyncServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				AwsCostProvider.layer,
				OpenRouterCostProvider.layer,
				GithubCostProvider.layer,
				VercelCostProvider.layer,
				CloudflareCostProvider.layer,
				PlanetScaleCostProvider.layer,
				AnthropicCostProvider.layer,
				OpenAiCostProvider.layer,
				GcpCostProvider.layer,
				MorphCostProvider.layer,
				WarehouseQueryService.layer,
			),
		),
	)
}
