import { OrgId } from "@maple/domain/http"
import { Array as Arr, Effect, Match, Metric, Ref, Schema, Number as Num } from "effect"
import * as CloudflareAnalyticsMetrics from "@maple/backend-platform/observability/CloudflareAnalyticsMetrics"
import { type CloudflareAnalyticsStateRow, DATASET_BY_ID } from "./datasets"
import { type WorkItem, buildWorkItems } from "./poll-plan"
import type { AnalyticsState } from "./analytics-state"
import {
	allPartsFailed,
	type DatasetContext,
	type DatasetPollFailure,
	type makeDatasetChunk,
} from "./dataset-chunk"

/** Take one call from the grant's shared tick budget; false once `callLimit` is spent. */
export const takeCall = (budget: Ref.Ref<number>, callLimit: number) =>
	Ref.modify(budget, (calls) => (calls >= callLimit ? [false, calls] : [true, Num.increment(calls)]))

/**
 * Internal-only tagged error — never returned over HTTP. Failing with it inside the
 * `datasetPollFailed` span records an OTel exception event, so a broken integration surfaces in
 * `find_errors` / the errors page through the SAME pipeline as every other error, instead of being
 * buried in `cloudflare_analytics_state.lastError` where nothing watches it.
 */
class CloudflareAnalyticsPollError extends Schema.TaggedError<CloudflareAnalyticsPollError>()(
	"@maple/backend/integrations/CloudflareAnalyticsPollError",
	{
		message: Schema.String,
		orgId: OrgId,
		dataset: Schema.String,
		kind: Schema.Literals(["authz", "upstream", "revoked", "billing", "other"]),
	},
) {}

/** Failures the tenant (permissions, plan) or Cloudflare (5xx, timeouts) owns; only `other` may be ours. */
const isTenantOrVendorFailure = (kind: DatasetPollFailure["kind"]) => kind !== "other"

interface DatasetLag {
	readonly dataset: string
	readonly zoneName: string | null
	readonly lagMs: number
}

/** Worst watermark lag per dataset across enabled, already-polled rows. */
const datasetLags = (rows: ReadonlyArray<CloudflareAnalyticsStateRow>, now: number): Array<DatasetLag> => {
	const worst = new Map<string, DatasetLag>()
	for (const row of rows) {
		if (!row.enabled || row.watermarkAt === null || !DATASET_BY_ID.has(row.dataset)) continue
		const lag = {
			dataset: row.dataset,
			zoneName: row.zoneName,
			lagMs: Num.subtract(now, row.watermarkAt),
		}
		const current = worst.get(row.dataset)
		if (current === undefined || lag.lagMs > current.lagMs) worst.set(row.dataset, lag)
	}
	return [...worst.values()]
}

type PollStopReason =
	| "revoked"
	| "ingest_refused"
	| "rate_limited"
	| "caught_up"
	| "budget_exhausted"
	| "no_progress"

/**
 * The single seam that turns a poll failure into signal: health is on the rows and the summary;
 * only an `other` failure (possibly ours) adds an OTel exception event + ERROR log, the tenant's or
 * Cloudflare's own failures log a warning on an Ok span. This
 * is the ONLY place that reacts to a `DatasetPollFailure`; every failure path just classifies and
 * returns one, so a new failure path is observable by construction rather than by remembering to
 * instrument it. Expected degradations (`quantiles-downgraded`, `disabled`) never reach here.
 */
const observeDatasetFailure = (orgId: OrgId, failure: DatasetPollFailure) =>
	Effect.gen(function* () {
		const fields = {
			orgId,
			dataset: failure.datasetId,
			scope: failure.scope,
			kind: failure.kind,
			affectedRows: failure.rowIds.length,
			error: failure.message,
		}
		// The tenant's grant or Cloudflare's outage, already on the rows and the source's health:
		// a warning, not an exception event every tick (one org's token raised ~1.2k a day).
		if (isTenantOrVendorFailure(failure.kind)) {
			return yield* Effect.logWarning("cloudflare-analytics dataset poll refused", fields)
		}
		yield* Effect.logError("cloudflare-analytics dataset poll failed", fields)
		// Failing inside the span below is what records the exception event that error_events /
		// find_errors unwrap. Caught immediately after the span boundary so a single bad dataset
		// never fails the org poll.
		return yield* new CloudflareAnalyticsPollError({
			message: failure.message,
			orgId,
			dataset: failure.datasetId,
			kind: failure.kind,
		})
	}).pipe(
		Effect.withSpan("CloudflareAnalyticsService.datasetPollFailed", {
			attributes: {
				orgId,
				"maple.cloudflare.dataset": failure.datasetId,
				"maple.cloudflare.error.kind": failure.kind,
				"maple.cloudflare.error": failure.message,
			},
		}),
		// Swallow after the span boundary so one bad dataset never fails the org poll — the span
		// has already recorded the exception event by the time we get here.
		Effect.ignore,
	)

// Owned by the connection, so partial progress is visible to its finalizer on any exit.
interface PollProgress {
	readonly rateLimitedRef: Ref.Ref<boolean>
	readonly deliveryBlockedRef: Ref.Ref<boolean>
	readonly answeredCallsRef: Ref.Ref<number>
	readonly rowsIngestedRef: Ref.Ref<number>
}

export const makeDatasetExecution = (
	pollDatasetChunk: ReturnType<typeof makeDatasetChunk>,
	{ recordError, recordConnectionError }: AnalyticsState,
) =>
	Effect.fnUntraced(function* (input: {
		readonly context: DatasetContext
		readonly rows: ReadonlyArray<CloudflareAnalyticsStateRow>
		readonly collected: (
			all: ReadonlyArray<CloudflareAnalyticsStateRow>,
		) => ReadonlyArray<CloudflareAnalyticsStateRow>
		readonly now: number
		readonly budget: Ref.Ref<number>
		readonly callLimit: number
		readonly callsAtStart: number
		readonly orgRefusal: Ref.Ref<string | null>
		readonly progress: PollProgress
	}) {
		const { context, rows, collected, now, budget, callLimit, callsAtStart, orgRefusal, progress } = input
		const { orgId, accountId } = context
		const { rateLimitedRef, deliveryBlockedRef, answeredCallsRef, rowsIngestedRef } = progress
		// Set when Cloudflare rejects the token mid-loop — every further call would 401 too.
		const revokedRef = yield* Ref.make(false)
		// Genuine dataset failures this tick (authz/upstream/revoked/billing/other) — the seam pushes
		// here so the org summary carries a failure count and the tick can escalate.
		const datasetFailuresRef = yield* Ref.make<ReadonlyArray<DatasetPollFailure>>([])
		// Rows that failed sit out the rest of the tick: re-asking a failing dataset every round
		// while its siblings backfill costs a call and an exception event each time.
		const failedRowIdsRef = yield* Ref.make<ReadonlySet<CloudflareAnalyticsStateRow["id"]>>(new Set())

		// Round-based catch-up: every round advances each behind zone/dataset by one window;
		// loop until caught up or the call budget is spent (backfill resumes next tick).
		const stopped = Effect.all([
			Ref.get(revokedRef),
			Ref.get(deliveryBlockedRef),
			Ref.get(rateLimitedRef),
			Ref.get(budget),
		]).pipe(
			Effect.map(
				([revoked, deliveryBlocked, rateLimited, calls]) =>
					revoked || deliveryBlocked || rateLimited || calls >= callLimit,
			),
		)
		// One budgeted call; an exhausted budget answers with no results, like a skipped item.
		const pollItem = (item: WorkItem) =>
			Effect.gen(function* () {
				if (!(yield* takeCall(budget, callLimit))) return []
				return yield* pollDatasetChunk(item, context, now).pipe(
					Effect.tap((results) =>
						Arr.some(results, ({ outcome }) => outcome.kind === "rate-limited")
							? Effect.void
							: Ref.update(answeredCallsRef, (count) => Num.increment(count)),
					),
					Effect.catchTags({
						"@maple/http/errors/IntegrationsRevokedError": (error) =>
							// Stop this connection's loop; the seam disables + records health
							// connection-wide. The grant is NOT stamped revoked: a mid-poll
							// 401/403 is account-scoped (access to this account was removed),
							// and stamping would stop the grant's other accounts too. Disabling
							// this account's rows is what keeps it from being re-polled.
							Ref.set(revokedRef, true).pipe(
								Effect.as(
									allPartsFailed(item, "revoked", error.message, {
										orgWide: true,
										disable: true,
									}),
								),
							),
						"@maple/http/errors/IntegrationsUpstreamError": (error) =>
							Effect.succeed(allPartsFailed(item, "upstream", error.message)),
					}),
				)
			})

		// Re-query the parts a failing sibling voided for as long as each pass drops a failed
		// part, so it ends within one pass per part; voided parts left over wait for the next round.
		const pollWithRequery = (item: WorkItem): ReturnType<typeof pollItem> =>
			pollItem(item).pipe(
				Effect.flatMap((results) => {
					const voided = Arr.flatMap(results, ({ part, outcome }) =>
						outcome.kind === "voided" ? [part] : [],
					)
					return stopped.pipe(
						Effect.flatMap((stop) =>
							stop || voided.length === 0 || voided.length === item.parts.length
								? Effect.succeed(results)
								: pollWithRequery({ ...item, parts: voided }).pipe(
										Effect.map((more) => [...results, ...more]),
									),
						),
					)
				}),
			)

		// One round; succeeds with whether another round should run.
		const round = Effect.gen(function* () {
			if (yield* stopped) return false
			const failedRowIds = yield* Ref.get(failedRowIdsRef)
			const work = buildWorkItems(
				Arr.filter(collected(rows), (row) => !failedRowIds.has(row.id)),
				now,
			)
			if (work.length === 0) return false
			const progressedRef = yield* Ref.make(false)

			// The stop conditions only ever turn on, so skipping each remaining item is a break.
			yield* Effect.forEach(
				work,
				(item) =>
					Effect.gen(function* () {
						if (yield* stopped) return
						// The round was planned up front: a row that failed earlier in it (its
						// head window, say) must not be asked again for its backfill window.
						const failedRowIds = yield* Ref.get(failedRowIdsRef)
						const parts = Arr.flatMap(item.parts, (part) => {
							const live = Arr.filter(part.rows, (row) => !failedRowIds.has(row.id))
							return live.length === 0 ? [] : [{ ...part, rows: live }]
						})
						if (parts.length === 0) return
						const partResults = yield* pollWithRequery({ ...item, parts })

						// Mirror the DB writes onto the in-memory rows so the next round re-plans
						// without a per-round SELECT.
						yield* Effect.forEach(
							partResults,
							({ part, outcome }) =>
								Match.value(outcome).pipe(
									Match.discriminatorsExhaustive("kind")({
										advanced: ({ ingested }) =>
											Ref.update(rowsIngestedRef, (count) =>
												Num.sum(count, ingested),
											).pipe(
												Effect.andThen(Ref.set(progressedRef, true)),
												Effect.map(() => {
													if (item.phase === "head") {
														const watermark = item.window.end
														const seed = item.window.start
														for (const row of part.rows) {
															row.watermarkAt = watermark
															// Seed the backfill frontier once (mirrors advanceHead's
															// isNull guard) so this tick's later rounds plan history.
															if (row.backfillAt == null) row.backfillAt = seed
														}
													} else {
														const frontier = item.window.start
														for (const row of part.rows) row.backfillAt = frontier
													}
												}),
											),
										"quantiles-downgraded": () =>
											Ref.set(progressedRef, true).pipe(
												Effect.andThen(
													Effect.sync(() => {
														for (const row of part.rows)
															row.quantilesAvailable = false
													}),
												),
											),
										disabled: () =>
											Effect.sync(() => {
												for (const row of part.rows) row.enabled = false
											}),
										// Expected degradation, handled like `quantiles-downgraded`: a warning and a
										// span attribute, NOT an exception event. Nothing is written to the state
										// rows — the windows simply didn't advance and are retried after the
										// backoff, and stamping `lastError` would surface our own pacing as a
										// tenant-facing integration error.
										"rate-limited": ({ message }) =>
											Ref.get(answeredCallsRef).pipe(
												Effect.flatMap((answeredCalls) =>
													Effect.logWarning(
														"cloudflare-analytics rate limited by Cloudflare",
														{
															orgId,
															dataset: part.dataset.id,
															answeredCalls,
															error: message,
														},
													),
												),
												Effect.andThen(
													Effect.annotateCurrentSpan({
														"maple.cloudflare.poll_outcome": "rate_limited",
														"maple.cloudflare.rate_limited": true,
													}),
												),
												// Ends the org's tick: every further document would deplete the same
												// account budget, and the frontier only advances on success.
												Effect.andThen(Ref.set(rateLimitedRef, true)),
											),
										// Billing or a refused key, not a failure: the tenant sees it on the connection's health, and
										// the org sits out the backoff instead of re-fetching windows that have
										// nowhere to land (the frontier only advances on acceptance).
										"plan-blocked": ({ message }) =>
											recordConnectionError(orgId, accountId, message, now).pipe(
												Effect.andThen(
													Effect.logWarning(
														"cloudflare-analytics ingest refused the org",
														{
															orgId,
															accountId,
															error: message,
														},
													),
												),
												Effect.andThen(
													Effect.annotateCurrentSpan(
														"maple.cloudflare.poll_outcome",
														"plan_blocked",
													),
												),
												Effect.andThen(Ref.set(deliveryBlockedRef, true)),
												Effect.andThen(Ref.set(orgRefusal, message)),
											),
										// Not advanced and not failed: re-queried above or next round.
										voided: () => Effect.void,
										// The one seam: record health to Postgres AND emit an observable signal.
										failed: ({ failure }) =>
											Effect.gen(function* () {
												if (failure.orgWide) {
													yield* recordConnectionError(
														orgId,
														accountId,
														failure.message,
														now,
														{
															disable: failure.disable === true,
														},
													)
													for (const row of rows)
														if (failure.disable) row.enabled = false
												} else {
													yield* recordError(failure.rowIds, failure.message, now, {
														disable: failure.disable === true,
													})
												}
												yield* observeDatasetFailure(orgId, failure)
												yield* Ref.update(datasetFailuresRef, (failures) => [
													...failures,
													failure,
												])
												yield* Ref.update(
													failedRowIdsRef,
													(ids) => new Set([...ids, ...failure.rowIds]),
												)
											}),
									}),
								),
							{ discard: true },
						)
					}),
				{ discard: true },
			)

			return yield* Ref.get(progressedRef)
		})
		yield* Effect.repeat(round, { while: (again) => again })

		// Why the loop ended and what it left behind: an account that ends with pending work
		// on "budget_exhausted" spent its share (see `call_limit` and `budget_used_before`).
		const [revoked, deliveryBlocked, rateLimited] = yield* Effect.all([
			Ref.get(revokedRef),
			Ref.get(deliveryBlockedRef),
			Ref.get(rateLimitedRef),
		])
		const pendingItems = buildWorkItems(collected(rows), now).length
		const stopReason: PollStopReason = revoked
			? "revoked"
			: deliveryBlocked
				? "ingest_refused"
				: rateLimited
					? "rate_limited"
					: pendingItems === 0
						? "caught_up"
						: (yield* Ref.get(budget)) >= callLimit
							? "budget_exhausted"
							: "no_progress"
		const lags = datasetLags(rows, now)
		const slowest = Arr.reduce<DatasetLag, DatasetLag | null>(lags, null, (worst, lag) =>
			worst === null || lag.lagMs > worst.lagMs ? lag : worst,
		)
		yield* Effect.annotateCurrentSpan({
			"maple.cloudflare.stop_reason": stopReason,
			"maple.cloudflare.pending_items": pendingItems,
			"maple.cloudflare.budget_used_before": callsAtStart,
		})
		if (slowest !== null) {
			yield* Effect.annotateCurrentSpan({
				"maple.cloudflare.max_lag_ms": slowest.lagMs,
				"maple.cloudflare.max_lag_dataset": slowest.dataset,
				"maple.cloudflare.max_lag_zone": slowest.zoneName ?? "",
			})
		}
		yield* Effect.forEach(
			lags,
			(lag) =>
				Metric.update(
					Metric.withAttributes(CloudflareAnalyticsMetrics.datasetLagSeconds, {
						org_id: orgId,
						account_id: accountId,
						dataset: lag.dataset,
					}),
					Num.round(Num.divideUnsafe(lag.lagMs, 1000), 0),
				),
			{ discard: true },
		)

		const rowsIngested = yield* Ref.get(rowsIngestedRef)
		const callsAtEnd = yield* Ref.get(budget)
		const callsMade = Num.subtract(callsAtEnd, callsAtStart)
		const datasetFailures = yield* Ref.get(datasetFailuresRef)
		// Metrics ship through the ingest gateway (see emitMetrics), so Autumn metering
		// happens there — no self-report here.
		yield* Effect.annotateCurrentSpan({
			"maple.cloudflare.calls": callsMade,
			"maple.cloudflare.rows_ingested": rowsIngested,
			"maple.cloudflare.dataset_failures": datasetFailures.length,
		})

		return { callsMade, rowsIngested, failures: datasetFailures, rateLimited }
	})
