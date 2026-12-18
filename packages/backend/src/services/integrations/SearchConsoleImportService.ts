// Google Search Console importer: each tick claims due properties and runs one import each, HEAD
// (trailing days through today) or BACKFILL (toward the 16-month floor), one day at a time at all
// three grains. Each whole day moves the frontier as it lands; a failure backs the property off.
import { IntegrationsPersistenceError, OrgId } from "@maple/domain/http"
import { SearchConsoleSiteId } from "@maple/primitives"
import type { SearchConsoleDailyRow } from "@maple/domain/tinybird"
import * as PG from "@maple-dev/effect-orm/postgres"
import { leaseClaimable, leaseStillOurs, nextImportBackoffMs } from "./lease"
import { OAuthConnections, SearchConsoleSites, type SearchConsoleSiteRow } from "@maple/db/tables"
import {
	Number as Num,
	Clock,
	Context,
	Effect,
	Layer,
	Ref,
	Result,
	Schedule,
	Schema,
	Array as Arr,
} from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend/platform/db-execute"
import { pollFleet } from "./poll-fleet"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend/services/auth/system-tenant"
import { GoogleOAuthService } from "@maple/backend/services/auth/GoogleOAuthService"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import {
	querySearchAnalytics,
	SEARCH_ANALYTICS_MAX_ROW_LIMIT,
	SearchConsoleApiError,
	type SearchAnalyticsRow,
} from "./google-search-console/client"
import {
	daysBetween,
	GRAINS,
	type ImportPlan,
	pacificToday,
	planImport,
	SEARCH_CONSOLE_DATASOURCE,
	toCompletionMarker,
	toDailyRows,
	toWarehouseDateTime64,
	addDays,
	HEAD_REFETCH_DAYS,
	historyFloor,
} from "./google-search-console/import-plan"

/** Longer than the lane deadline, so a live tick never loses its claim. */
const LEASE_MS = Num.multiply(15, 60_000)
/** How often a current property re-imports its head. */
const HEAD_INTERVAL_MS = Num.multiply(Num.multiply(6, 60), 60_000)
/** A 429 sits the property out at least this long. */
const QUOTA_HOLD_MS = Num.multiply(25, 60_000)
/** A tick that starts a little early still picks up a backoff that ends on its schedule. */
const TICK_SLACK_MS = 60_000
const MAX_SITES_PER_TICK = 20
const SITE_CONCURRENCY = 2
/** Google answers about 50k rows per day and search type; 4 pages of 25k bounds what one grain holds. */
const MAX_PAGES_PER_QUERY = 4
/** Rows per `ingest` request, so a full Google page splits into bounded Events API bodies. */
const INGEST_BATCH_ROWS = 10_000
/** 3 attempts per batch, 500ms then 1s apart. Rows are idempotent under the sorting key. */
const INGEST_RETRY_SCHEDULE = Schedule.max([Schedule.exponential("500 millis", 2.0), Schedule.recurs(2)])

export class SearchConsoleImportWriteError extends Schema.TaggedError<SearchConsoleImportWriteError>()(
	"@maple/backend/integrations/SearchConsoleImportWriteError",
	{ message: Schema.String },
) {}

export class SearchConsoleImportRowLimitError extends Schema.TaggedError<SearchConsoleImportRowLimitError>()(
	"@maple/backend/integrations/SearchConsoleImportRowLimitError",
	{ message: Schema.String },
) {}

/** Internal only: failing with it inside the failure span records the exception event error views read. */
class SearchConsoleImportFailedError extends Schema.TaggedError<SearchConsoleImportFailedError>()(
	"@maple/backend/integrations/SearchConsoleImportFailedError",
	{ message: Schema.String, orgId: OrgId, siteId: SearchConsoleSiteId, errorTag: Schema.String },
) {}

/** A cron tick claims with backoff; the prime claims with the lease alone and never steps it. */
type ImportMode = "tick" | "prime"

export interface SearchConsoleImportSummary {
	/** Due properties this tick looked at. */
	readonly due: number
	readonly imported: number
	/** Claimed by another tick, or nothing to do. */
	readonly skipped: number
	readonly failures: number
	readonly rowsWritten: number
	readonly days: number
}

export interface SearchConsoleOrgImportSummary extends SearchConsoleImportSummary {
	/** False when the org has no live Google grant, so nothing ran. */
	readonly connected: boolean
}

export interface SearchConsoleImportServiceApi {
	readonly pollAllSites: Effect.Effect<SearchConsoleImportSummary, IntegrationsPersistenceError>
	/**
	 * One org's due properties now, as a tick would import them, except a property that has never
	 * imported skips its backoff, and neither a failure nor a cut-off prime steps the backoff.
	 * Held leases are still left alone.
	 */
	readonly importOrg: (
		orgId: OrgId,
	) => Effect.Effect<SearchConsoleOrgImportSummary, IntegrationsPersistenceError>
	/**
	 * Single-site step for the Effect Cluster `SearchConsoleSiteEntity`. Claims and imports one
	 * bounded chunk for `siteId`, returning the exact next epoch ms to wake (or `null` when the
	 * site is disabled, deleted, or its Google grant is revoked).
	 */
	readonly importSiteById: (
		orgId: OrgId,
		siteId: SearchConsoleSiteId,
		mode?: "tick" | "prime",
	) => Effect.Effect<{ readonly nextAtMs: number | null }, IntegrationsPersistenceError>
	/** Enabled properties under live Google grants, for Cluster bootstrap/reconciliation. */
	readonly listActiveSites: Effect.Effect<
		ReadonlyArray<{ readonly orgId: OrgId; readonly siteId: SearchConsoleSiteId }>,
		IntegrationsPersistenceError
	>
}

interface SiteOutcome {
	readonly status: "imported" | "skipped" | "failed"
	readonly rowsWritten: number
	readonly days: number
}

const isSearchConsoleApiError = Schema.is(SearchConsoleApiError)

const SKIPPED: SiteOutcome = { status: "skipped", rowsWritten: 0, days: 0 }
const FAILED: SiteOutcome = { status: "failed", rowsWritten: 0, days: 0 }

export class SearchConsoleImportService extends Context.Service<
	SearchConsoleImportService,
	SearchConsoleImportServiceApi
>()("@maple/backend/services/SearchConsoleImportService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const google = yield* GoogleOAuthService
		const warehouse = yield* WarehouseQueryService
		const httpClient = yield* HttpClient.HttpClient
		const dbExecute = makeDbExecute(
			database,
			"SearchConsoleImportService",
			makePersistenceErrorMapper(IntegrationsPersistenceError, "Search Console import database error"),
		)

		const leaseFree = ($: PG.ColumnAccessor<typeof SearchConsoleSites.columns>, now: number) =>
			// A live lease never reaches past now + LEASE_MS; anything further is a corrupt value.
			leaseClaimable($.leaseUntil, now, Num.multiply(2, LEASE_MS))

		/**
		 * Enabled properties under a live grant with work to do and no backoff, healthy ones first.
		 * `firstImport` scopes it to one org and lets a never-imported property skip its backoff.
		 */
		const loadDue = (now: number, firstImport?: { readonly orgId: OrgId }) => {
			const today = pacificToday(now)
			return dbExecute((db) =>
				db.run(
					PG.from(SearchConsoleSites, "s")
						.innerJoin(OAuthConnections, "c", (site, connection) =>
							connection.id.eq(site.oauthConnectionId),
						)
						.select(($) => ({
							id: $.id,
							orgId: $.orgId,
							consecutiveFailures: $.consecutiveFailures,
						}))
						.where(($) => [
							$.enabled.eq(true),
							$.c.revokedAt.isNull(),
							leaseFree($, now),
							firstImport === undefined
								? PG.or(
										$.nextAttemptAt.isNull(),
										$.nextAttemptAt.lte(Num.sum(now, TICK_SLACK_MS)),
									)
								: PG.and(
										$.orgId.eq(firstImport.orgId),
										PG.or(
											$.nextAttemptAt.isNull(),
											$.nextAttemptAt.lte(Num.sum(now, TICK_SLACK_MS)),
											$.watermarkDate.isNull(),
										),
									),
							PG.or(
								$.watermarkDate.isNull(),
								$.lastSyncedAt.isNull(),
								$.lastSyncedAt.lt(Num.subtract(now, HEAD_INTERVAL_MS)),
								$.watermarkDate.lt(addDays(today, -HEAD_REFETCH_DAYS)),
								$.backfillDate.isNull(),
								$.backfillDate.gt(historyFloor(today)),
							),
						])
						.orderBy(($) => [
							// Failing properties go last, so a pile of them cannot take every slot.
							[PG.asBoolean($.lastError.isNull()), "desc"],
							[PG.asBoolean($.lastSyncedAt.isNull()), "desc"],
							[$.lastSyncedAt, "asc"],
							[$.updatedAt, "asc"],
						])
						.limit(MAX_SITES_PER_TICK),
				),
			)
		}

		/**
		 * A tick leases the row and backs it off up front, counting the attempt as a failure until it
		 * succeeds, so an import killed mid-way also waits, longer each time. Success resets the count.
		 * The prime takes the lease only: the cron's backoff is never its to step.
		 */
		const claim = (
			candidate: Pick<SearchConsoleSiteRow, "id" | "consecutiveFailures">,
			now: number,
			mode: ImportMode,
		) =>
			dbExecute((db) =>
				db.run(
					PG.update(SearchConsoleSites)
						.set(
							mode === "tick"
								? {
										leaseUntil: Num.sum(now, LEASE_MS),
										nextAttemptAt: Num.sum(
											now,
											nextImportBackoffMs(candidate.consecutiveFailures),
										),
										consecutiveFailures: Num.increment(candidate.consecutiveFailures),
										updatedAt: now,
									}
								: { leaseUntil: Num.sum(now, LEASE_MS), updatedAt: now },
						)
						.where(($) => [$.id.eq(candidate.id), $.enabled.eq(true), leaseFree($, now)])
						.returning(),
				),
			).pipe(Effect.map((rows) => rows[0] ?? null))

		/** Compare-and-set on the claimed lease, so a tick that outlived it never touches a successor's row. */
		const updateLeased = (
			site: SearchConsoleSiteRow,
			set: PG.UpdateSetOf<typeof SearchConsoleSites>,
			now: number,
		) =>
			dbExecute((db) =>
				db.run(
					PG.update(SearchConsoleSites)
						.set({ updatedAt: now, ...set })
						.where(($) => [$.id.eq(site.id), leaseStillOurs($.leaseUntil, site.leaseUntil)]),
				),
			)

		const finish = (
			site: SearchConsoleSiteRow,
			set: PG.UpdateSetOf<typeof SearchConsoleSites>,
			now: number,
		) => updateLeased(site, { leaseUntil: null, ...set }, now)

		/** Logs the failure and fails a child span with it, so it reaches error views; never fails the caller. */
		const observeFailure = (
			site: SearchConsoleSiteRow,
			failure: { readonly _tag: string; readonly message: string },
		) =>
			Effect.gen(function* () {
				yield* Effect.logWarning("search console import failed").pipe(
					Effect.annotateLogs({
						orgId: site.orgId,
						siteId: site.id,
						errorTag: failure._tag,
						error: failure.message,
					}),
				)
				return yield* new SearchConsoleImportFailedError({
					message: failure.message,
					orgId: site.orgId,
					siteId: site.id,
					errorTag: failure._tag,
				})
			}).pipe(
				Effect.withSpan("SearchConsoleImportService.importFailed", {
					attributes: {
						orgId: site.orgId,
						"maple.search_console.site_id": site.id,
						"maple.search_console.error.tag": failure._tag,
						"maple.search_console.error": failure.message,
					},
				}),
				Effect.ignore,
			)

		/**
		 * A batch that still fails after its retries fails the day before its completion markers are
		 * written. Durable: each answers once stored, so the markers sent after them never land first.
		 */
		const write = (orgId: OrgId, rows: ReadonlyArray<SearchConsoleDailyRow>) =>
			Effect.forEach(
				Arr.chunksOf(rows, INGEST_BATCH_ROWS),
				(batch) =>
					warehouse
						.ingest(
							systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
							SEARCH_CONSOLE_DATASOURCE,
							batch,
							{ durable: true },
						)
						.pipe(Effect.retry(INGEST_RETRY_SCHEDULE)),
				{ discard: true },
			).pipe(
				Effect.mapError(
					(error) =>
						new SearchConsoleImportWriteError({
							message: `Maple could not store the Search Console rows: ${error.message}`,
						}),
				),
			)

		/** Every page of one grain for one day, held in memory: nothing is written until all arrived. */
		const fetchDayGrain = (
			accessToken: string,
			site: SearchConsoleSiteRow,
			grain: (typeof GRAINS)[number],
			day: string,
		) => {
			const fetchPages = (
				startRow: number,
				pages: ReadonlyArray<ReadonlyArray<SearchAnalyticsRow>>,
			): Effect.Effect<
				ReadonlyArray<SearchAnalyticsRow>,
				SearchConsoleImportRowLimitError | Effect.Error<ReturnType<typeof querySearchAnalytics>>
			> =>
				Effect.gen(function* () {
					if (pages.length >= MAX_PAGES_PER_QUERY) {
						return yield* new SearchConsoleImportRowLimitError({
							message: `Google returned more than ${Num.multiply(MAX_PAGES_PER_QUERY, SEARCH_ANALYTICS_MAX_ROW_LIMIT)} ${grain.grain} rows for ${day}`,
						})
					}
					const page = yield* querySearchAnalytics(httpClient, accessToken, site.siteUrl, {
						startDate: day,
						endDate: day,
						dimensions: grain.dimensions,
						startRow,
						dataState: "all",
					})
					const fetched = Arr.append(pages, page.rows)
					return page.nextStartRow === null
						? Arr.flatten(fetched)
						: yield* fetchPages(page.nextStartRow, fetched)
				})
			return fetchPages(0, [])
		}

		/**
		 * One day at every grain: all pages of all grains first, then the writes, each grain with one
		 * `IngestedAt`, then the grains' completion markers. A failure before the markers land leaves
		 * the day's previous marked import the one readers keep; a grain Google answered empty is
		 * just its marker, so it replaces the rows an older import held.
		 */
		const importDay = Effect.fn("SearchConsoleImportService.importDay")(function* (
			accessToken: string,
			site: SearchConsoleSiteRow,
			day: string,
			ingestedAt: string,
		) {
			yield* Effect.annotateCurrentSpan("maple.search_console.day", day)
			const fetched = yield* Effect.forEach(GRAINS, (grain) =>
				fetchDayGrain(accessToken, site, grain, day).pipe(
					Effect.map((rows) =>
						toDailyRows(
							{
								orgId: site.orgId,
								siteUrl: site.siteUrl,
								grain: grain.grain,
								dimensions: grain.dimensions,
								ingestedAt,
							},
							rows,
						),
					),
				),
			)
			const rows = Arr.flatten(fetched)
			yield* write(site.orgId, rows)
			// Its own request, after every row batch, so a marker never lands ahead of its rows.
			yield* write(
				site.orgId,
				Arr.map(GRAINS, ({ grain }) =>
					toCompletionMarker({ orgId: site.orgId, siteUrl: site.siteUrl, grain, day, ingestedAt }),
				),
			)
			yield* Effect.annotateCurrentSpan("maple.search_console.rows_written", rows.length)
			return rows.length
		})

		/** Head walks up from its start, backfill down from its end, so either frontier moves day by day. */
		const daysOf = (plan: Exclude<ImportPlan, { readonly mode: "idle" }>): ReadonlyArray<string> => {
			const ascending = Arr.map(
				Arr.range(0, Num.decrement(daysBetween(plan.startDate, plan.endDate))),
				(offset) => addDays(plan.startDate, offset),
			)
			return plan.mode === "head" ? ascending : Arr.reverse(ascending)
		}

		/**
		 * Imports day by day, moving the frontier after each whole day under the lease, so an import cut
		 * off part-way keeps its days. Returns the day and row counts and the failure that stopped it.
		 */
		const runImport = (
			site: SearchConsoleSiteRow,
			plan: Exclude<ImportPlan, { readonly mode: "idle" }>,
			now: number,
		) =>
			Effect.gen(function* () {
				// Readers keep only the newest `IngestedAt` per day and grain, so each must be a whole import.
				const ingestedAt = toWarehouseDateTime64(now)
				const completed = yield* Ref.make(0)
				const rowsWritten = yield* Ref.make(0)
				const watermark = yield* Ref.make(site.watermarkDate)
				// Head walks up and never moves back (a catch-up step ends before today); backfill walks down.
				const advance = (day: string) =>
					plan.mode === "head"
						? Ref.updateAndGet(watermark, (current) =>
								current !== null && current > day ? current : day,
							).pipe(
								Effect.flatMap((watermarkDate) =>
									updateLeased(
										site,
										{ watermarkDate, backfillDate: site.backfillDate ?? plan.startDate },
										now,
									),
								),
							)
						: updateLeased(site, { backfillDate: day }, now)
				const result = yield* google
					.withAccessToken(site.orgId, (accessToken) =>
						Effect.forEach(
							daysOf(plan),
							(day) =>
								importDay(accessToken, site, day, ingestedAt).pipe(
									Effect.tap(() => advance(day)),
									Effect.flatMap((rows) =>
										Effect.andThen(
											Ref.update(rowsWritten, (sum) => Num.sum(sum, rows)),
											Ref.update(completed, (sum) => Num.increment(sum)),
										),
									),
								),
							{ discard: true },
						),
					)
					.pipe(Effect.result)
				return {
					completed: yield* Ref.get(completed),
					rowsWritten: yield* Ref.get(rowsWritten),
					failure: Result.isFailure(result) ? result.failure : null,
				}
			})

		const importSite = Effect.fn("SearchConsoleImportService.importSite")(function* (
			site: SearchConsoleSiteRow,
			now: number,
			mode: ImportMode,
		) {
			const plan = planImport(site, now, HEAD_INTERVAL_MS)
			yield* Effect.annotateCurrentSpan({
				orgId: site.orgId,
				"maple.search_console.site_url": site.siteUrl,
				"maple.search_console.mode": plan.mode,
				"maple.search_console.trigger": mode,
			})
			if (plan.mode === "idle") {
				yield* finish(site, { nextAttemptAt: null, consecutiveFailures: 0 }, now)
				return SKIPPED
			}
			yield* Effect.annotateCurrentSpan({
				"maple.search_console.start_date": plan.startDate,
				"maple.search_console.end_date": plan.endDate,
				"maple.search_console.days": daysBetween(plan.startDate, plan.endDate),
			})
			const { completed, rowsWritten, failure } = yield* runImport(site, plan, now)
			yield* Effect.annotateCurrentSpan({
				"maple.search_console.days_completed": completed,
				"maple.search_console.rows_written": rowsWritten,
			})
			if (failure !== null) {
				yield* Effect.annotateCurrentSpan("maple.search_console.outcome", "failed")
				yield* observeFailure(site, failure)
				if (mode === "prime") {
					yield* finish(site, { lastError: failure.message }, now)
					return { status: "failed", rowsWritten, days: completed } satisfies SiteOutcome
				}
				// The claim already counted this failure and set its backoff; a 429 waits at least the quota hold.
				const backoffUntil = site.nextAttemptAt ?? Num.sum(now, nextImportBackoffMs(0))
				const quota = isSearchConsoleApiError(failure) && failure.status === 429
				yield* finish(
					site,
					{
						lastError: failure.message,
						nextAttemptAt: quota
							? Num.ReducerMax.combine(backoffUntil, Num.sum(now, QUOTA_HOLD_MS))
							: backoffUntil,
					},
					now,
				)
				return { status: "failed", rowsWritten, days: completed } satisfies SiteOutcome
			}
			yield* finish(
				site,
				{
					lastSyncedAt: plan.mode === "head" ? now : site.lastSyncedAt,
					lastError: null,
					nextAttemptAt: null,
					consecutiveFailures: 0,
				},
				now,
			)
			yield* Effect.annotateCurrentSpan("maple.search_console.outcome", "imported")
			return { status: "imported", rowsWritten, days: completed } satisfies SiteOutcome
		})

		/** Claim and import each due property; a lost claim is a skip. */
		const importDue = (
			due: ReadonlyArray<Pick<SearchConsoleSiteRow, "id" | "orgId" | "consecutiveFailures">>,
			mode: ImportMode,
		) =>
			Effect.gen(function* () {
				yield* Effect.annotateCurrentSpan("maple.search_console.due_sites", due.length)
				// One property's database failure must not fail the tick.
				const outcomes = yield* pollFleet(
					due,
					(candidate) =>
						Effect.gen(function* () {
							// Each claim reads its own clock: a late claim in a long tick still gets a full lease.
							const claimedAt = yield* Clock.currentTimeMillis
							const site = yield* claim(candidate, claimedAt, mode)
							return site === null ? SKIPPED : yield* importSite(site, claimedAt, mode)
						}),
					{
						message: "search console import failed",
						annotations: (candidate) => ({ orgId: candidate.orgId, siteId: candidate.id }),
						fallback: () => FAILED,
					},
					SITE_CONCURRENCY,
				)
				const count = (status: SiteOutcome["status"]) =>
					Arr.filter(outcomes, (outcome) => outcome.status === status).length
				const summary = {
					due: due.length,
					imported: count("imported"),
					skipped: count("skipped"),
					failures: count("failed"),
					rowsWritten: Arr.reduce(outcomes, 0, (sum, outcome) => Num.sum(sum, outcome.rowsWritten)),
					days: Arr.reduce(outcomes, 0, (sum, outcome) => Num.sum(sum, outcome.days)),
				} satisfies SearchConsoleImportSummary
				yield* Effect.annotateCurrentSpan({
					"maple.search_console.imported_sites": summary.imported,
					"maple.search_console.failed_sites": summary.failures,
					"maple.search_console.rows_written": summary.rowsWritten,
				})
				return summary
			})

		const pollAllSites = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			const due = yield* loadDue(now)
			return yield* importDue(due, "tick")
		}).pipe(Effect.withSpan("SearchConsoleImportService.pollAllSites"))

		const importOrg = Effect.fn("SearchConsoleImportService.importOrg")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const connection = yield* google.getConnection(orgId)
			const connected = connection !== null && !connection.revoked
			yield* Effect.annotateCurrentSpan("maple.search_console.connected", connected)
			if (!connected) {
				return { connected, due: 0, imported: 0, skipped: 0, failures: 0, rowsWritten: 0, days: 0 }
			}
			const now = yield* Clock.currentTimeMillis
			const due = yield* loadDue(now, { orgId })
			const summary = yield* importDue(due, "prime")
			return { ...summary, connected } satisfies SearchConsoleOrgImportSummary
		})

		const nextSiteWakeAt = (row: SearchConsoleSiteRow, now: number): number => {
			if (row.nextAttemptAt !== null && row.nextAttemptAt > now) return row.nextAttemptAt
			const nextPlan = planImport(
				{
					watermarkDate: row.watermarkDate,
					backfillDate: row.backfillDate,
					lastSyncedAt: row.lastSyncedAt,
				},
				now,
				HEAD_INTERVAL_MS,
			)
			if (nextPlan.mode !== "idle") {
				// Backfilling or head still behind: continue after a short cooperative pause.
				return Num.sum(now, 30_000)
			}
			return row.lastSyncedAt === null
				? Num.sum(now, HEAD_INTERVAL_MS)
				: Num.ReducerMax.combine(Num.sum(now, 60_000), Num.sum(row.lastSyncedAt, HEAD_INTERVAL_MS))
		}

		const importSiteById = Effect.fn("SearchConsoleImportService.importSiteById")(function* (
			orgId: OrgId,
			siteId: SearchConsoleSiteId,
			mode: ImportMode = "tick",
		) {
			const now = yield* Clock.currentTimeMillis
			const [current] = yield* dbExecute((db) =>
				db.run(
					PG.from(SearchConsoleSites, "s")
						.innerJoin(OAuthConnections, "c", (site, connection) =>
							connection.id.eq(site.oauthConnectionId),
						)
						.select(($) => ({
							id: $.id,
							orgId: $.orgId,
							consecutiveFailures: $.consecutiveFailures,
							enabled: $.enabled,
							revokedAt: $.c.revokedAt,
							nextAttemptAt: $.nextAttemptAt,
							watermarkDate: $.watermarkDate,
							backfillDate: $.backfillDate,
							lastSyncedAt: $.lastSyncedAt,
						}))
						.where(($) => [$.id.eq(siteId), $.orgId.eq(orgId)])
						.limit(1),
				),
			)
			if (current === undefined || !current.enabled || current.revokedAt !== null) {
				return { nextAtMs: null }
			}
			const claimed = yield* claim(
				{ id: current.id, consecutiveFailures: current.consecutiveFailures },
				now,
				mode,
			)
			if (claimed !== null) {
				yield* importSite(claimed, now, mode)
			}
			const afterNow = yield* Clock.currentTimeMillis
			const [refreshed] = yield* dbExecute((db) =>
				db.run(
					PG.from(SearchConsoleSites)
						.select()
						.where(($) => [$.id.eq(siteId), $.orgId.eq(orgId), $.enabled.eq(true)])
						.limit(1),
				),
			)
			return { nextAtMs: refreshed === undefined ? null : nextSiteWakeAt(refreshed, afterNow) }
		})

		const listActiveSites = dbExecute((db) =>
			db.run(
				PG.from(SearchConsoleSites, "s")
					.innerJoin(OAuthConnections, "c", (site, connection) =>
						connection.id.eq(site.oauthConnectionId),
					)
					.select(($) => ({ orgId: $.orgId, siteId: $.id }))
					.where(($) => [$.enabled.eq(true), $.c.revokedAt.isNull()]),
			),
		)

		return {
			pollAllSites,
			importOrg,
			importSiteById,
			listActiveSites,
		} satisfies SearchConsoleImportServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(Layer.mergeAll(GoogleOAuthService.layer, WarehouseQueryService.layer)),
	)
}
