// BOUNDARY-FILE: This module handles unparsed scrape target labels and external HTTP probe responses.
import {
	type CreateScrapeTargetRequest,
	type OrgId,
	type ScrapeIntervalSeconds,
	type ScrapeResultReport,
	type ScrapeTargetEncryptionError,
	type ScrapeTargetId,
	type ScrapeTargetNotFoundError,
	ScrapeTargetPersistenceError,
	ScrapeTargetProbeResponse,
	ScrapeTargetUpstreamError,
} from "@maple/domain/http"
import { SCRAPE_REQUEST_HEADERS } from "@maple/domain/http/scraper-internal"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	PlanetscaleConnections,
	ScrapeTargetChecks,
	ScrapeTargets,
	Sources,
	type ScrapeTargetRow,
} from "@maple/db/tables"
import {
	Array as Arr,
	Cause,
	Clock,
	Context,
	DateTime,
	Effect,
	Exit,
	Layer,
	Number as Num,
	Option,
	Record as Rec,
	String as Str,
} from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { nonInterruptCause, summarizeCause } from "@maple/backend-platform/describe-cause"
import { Env } from "@maple/backend-platform/Env"
import { forkRequestScoped } from "@maple/backend-platform/fork-request-scoped"
import { msToSqlTimestamp } from "@maple/backend-platform/time"
import { buildScrapeAuthHeaders } from "@maple/backend-core/auth/scrape-auth"
import {
	PlanetScaleOAuthService,
	planetScaleBearerHeader,
	type PlanetScaleAccessTokenError,
} from "@maple/backend-integrations/oauth/PlanetScaleOAuthService"
import {
	SupabaseOAuthService,
	type SupabaseAccessTokenError,
} from "@maple/backend-integrations/oauth/SupabaseOAuthService"
import { type PollOutcome, pollReportDue, reportPoll } from "@maple/backend-core/org/integration-sources"
import type { MapleDb } from "@maple/db/client"
import type { SourceId } from "@maple/primitives"
import { countSamples, parsePrometheusText } from "@maple/prometheus-otlp"
import { describeHttpClientError, guard, readTextPrefix } from "@maple/safe-fetch"
import { scrapeResource } from "./integration-inventory"
import {
	decodeIsoDateTimeStringSync,
	loadScrapeTargetKeyring,
	makeScrapeTargetLookup,
	toPersistenceError,
	type ScrapeTargetCredentials,
} from "./scrape-target-store"
import type { ScrapeTargetMutationOptions, ScrapeTargetsServiceApi } from "./ScrapeTargetsService"

/** A row the scraper lists, its labels as stored. */
export type EnabledScrapeTarget = Omit<ScrapeTargetRow, "labelsJson"> & { readonly labelsJson: unknown }

/** One scrape attempt as reported by the scraper loop or a manual probe: what the row converges on. */
export type ScrapeResult = Pick<ScrapeResultReport, "targetId" | "scrapedAt" | "error" | "subTargetKey">

/**
 * Row state one target converges on after applying its results in order.
 * `lastScrapeAt` is null when no result succeeded, leaving the stored value untouched.
 */
export interface ScrapeTargetSummary {
	readonly lastScrapeAt: number | null
	readonly lastScrapeError: string | null
	readonly updatedAt: number
	/** Newest `scrapedAt`, the furthest the write may advance the row to. */
	readonly reportedAt: number
}

const applyScrapeResult = (
	previous: ScrapeTargetSummary | undefined,
	result: ScrapeResult,
): ScrapeTargetSummary => {
	const scrapedAt = result.scrapedAt
	const lastScrapeAt =
		result.error === null
			? previous?.lastScrapeAt != null
				? Num.ReducerMax.combine(previous.lastScrapeAt, scrapedAt)
				: scrapedAt
			: (previous?.lastScrapeAt ?? null)
	// Stale out-of-order results within the same batch must not rewind updatedAt or overwrite a newer error,
	// while a successful scrape still advances lastScrapeAt independently.
	if (previous !== undefined && scrapedAt < previous.updatedAt) {
		return { ...previous, lastScrapeAt }
	}
	// Discovered sub-targets roll up: any branch failure surfaces branch-prefixed.
	// Per-branch health stays visible in check history via the per-branch `instance`.
	const error =
		result.error !== null && result.subTargetKey
			? `[branch:${result.subTargetKey}] ${result.error}`
			: result.error
	return {
		// Failure keeps lastScrapeAt at the last good scrape so data gaps stay visible.
		lastScrapeAt,
		lastScrapeError: error,
		updatedAt: scrapedAt,
		reportedAt:
			previous !== undefined && previous.reportedAt > scrapedAt ? previous.reportedAt : scrapedAt,
	}
}

/**
 * Folds a report into the row state per target that one UPDATE per result, in
 * order, would have left behind. Only that final state was ever durable, so the
 * old per-result writes cost ~95k UPDATEs a day to persist ~8k outcomes.
 */
export const summarizeScrapeResults = (
	results: ReadonlyArray<ScrapeResult>,
): ReadonlyMap<ScrapeTargetId, ScrapeTargetSummary> =>
	new Map(
		Arr.map(
			Rec.values(Arr.groupBy(results, (result) => result.targetId)),
			(group) =>
				[
					Arr.headNonEmpty(group).targetId,
					Arr.reduce(
						Arr.tailNonEmpty(group),
						applyScrapeResult(undefined, Arr.headNonEmpty(group)),
						applyScrapeResult,
					),
				] as const,
		),
	)

/** A probe parses at most this much of a target's body; the scraper itself reads up to 32 MiB. */
const PROBE_MAX_BODY_BYTES = Num.multiply(Num.multiply(4, 1024), 1024)

export interface ScrapeTargetRuntimeServiceApi {
	readonly listAllEnabled: (
		interval?: ScrapeIntervalSeconds,
	) => Effect.Effect<ReadonlyArray<EnabledScrapeTarget>, ScrapeTargetPersistenceError>
	/**
	 * The request headers a target's stored credential decrypts to (an
	 * `Authorization` entry, or `{}` for `none`). For managed PlanetScale rows
	 * this resolves the org's OAuth grant instead — that header authenticates
	 * the http_sd DISCOVERY call only, so the scraper's target list never asks
	 * for it (branch scrapes carry a signed URL).
	 */
	readonly authHeaders: (
		row: ScrapeTargetCredentials,
	) => Effect.Effect<
		Record<string, string>,
		ScrapeTargetEncryptionError | PlanetScaleAccessTokenError | SupabaseAccessTokenError
	>
	readonly recordScrapeResults: (
		results: ReadonlyArray<{
			readonly targetId: ScrapeTargetId
			readonly scrapedAt: number
			readonly error: string | null
			readonly subTargetKey?: string | null
			readonly durationMs?: number
			readonly samplesScraped?: number
			readonly samplesPostMetricRelabeling?: number
		}>,
		options?: {
			/**
			 * Persist a `scrape_target_checks` row per result (default). Manual
			 * probes opt out so check history only reflects scheduled scrapes.
			 */
			readonly recordChecks?: boolean
		},
	) => Effect.Effect<void, ScrapeTargetPersistenceError>
	readonly probe: (
		orgId: OrgId,
		targetId: ScrapeTargetId,
	) => Effect.Effect<
		ScrapeTargetProbeResponse,
		| ScrapeTargetNotFoundError
		| ScrapeTargetPersistenceError
		| ScrapeTargetEncryptionError
		| PlanetScaleAccessTokenError
		| SupabaseAccessTokenError
	>
}

export class ScrapeTargetRuntimeService extends Context.Service<
	ScrapeTargetRuntimeService,
	ScrapeTargetRuntimeServiceApi
>()("@maple/backend/services/ScrapeTargetRuntimeService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const { dbExecute, selectById, requireTarget } = makeScrapeTargetLookup(database)
		const env = yield* Env
		const psOAuth = yield* PlanetScaleOAuthService
		const supabaseOAuth = yield* SupabaseOAuthService
		// Scoped per hop, so an unread body (non-2xx, PlanetScale) is cancelled on exit.
		const httpClient = yield* HttpClient.HttpClient
		const probeClient = guard(HttpClient.withScope(httpClient), {
			strictRedirects: true,
			ownHeaders: ["accept", "user-agent"],
		})
		const keyring = yield* loadScrapeTargetKeyring(env)

		// Managed PlanetScale and Supabase targets store no credentials: the org's OAuth grant
		// is resolved (and refreshed) at scrape time. Everything else decrypts the
		// row's stored credentials.
		const authHeadersForRow = Effect.fn("ScrapeTargetsService.authHeadersForRow")(function* (
			row: ScrapeTargetCredentials,
		) {
			if (row.authType === "planetscale_oauth") {
				const { accessToken } = yield* psOAuth.getValidAccessToken(row.orgId)
				return { Authorization: planetScaleBearerHeader(accessToken) }
			}
			if (row.authType === "supabase_oauth") {
				const { accessToken } = yield* supabaseOAuth.getValidAccessToken(row.orgId)
				return { Authorization: `Bearer ${accessToken}` }
			}
			return yield* buildScrapeAuthHeaders(row, keyring)
		})

		const listAllEnabled = Effect.fn("ScrapeTargetsService.listAllEnabled")(function* (
			interval?: ScrapeIntervalSeconds,
		) {
			const now = yield* Clock.currentTimeMillis
			const [rows, metricsOff, paused] = yield* dbExecute((db) =>
				Effect.all(
					[
						db.run(
							PG.from(ScrapeTargets)
								// Labels as stored: the scraper reads a malformed document as no labels
								// rather than failing every org's target list.
								.select(($) => ({ ...$, labelsJson: PG.undecoded($.labelsJson) }))
								.where(($) => [
									$.enabled.eq(true),
									Option.getOrUndefined(
										Option.map(Option.fromUndefinedOr(interval), (seconds) =>
											$.scrapeIntervalSeconds.eq(seconds),
										),
									),
								]),
						),
						// PlanetScale targets whose connection has metrics switched off. Few, so read whole.
						db.run(
							PG.from(PlanetscaleConnections)
								.select("scrapeTargetId")
								.where(($) => [$.metricsEnabled.eq(false), $.scrapeTargetId.isNotNull()]),
						),
						// A paused source is not scraped. Paused sources are few, so they are read whole.
						db.run(
							PG.from(Sources)
								.select("id")
								.where(($) => [
									$.kind.eq("integration"),
									$.pausedAt.isNotNull(),
									PG.or($.pausedUntil.isNull(), $.pausedUntil.gt(now)),
								]),
						),
					],
					{ concurrency: "unbounded" },
				),
			)
			const pausedIds = new Set(Arr.map(paused, (source) => source.id))
			const switchedOff = new Set(Arr.map(metricsOff, (connection) => connection.scrapeTargetId))
			return Arr.filter(
				rows,
				(row) => !switchedOff.has(row.id) && (row.sourceId === null || !pausedIds.has(row.sourceId)),
			)
		})

		/**
		 * Reports a batch onto each target's source with the error the target itself stores, named
		 * when the source has several targets; failing or behind targets count as unhealthy.
		 */
		const reportSources = Effect.fnUntraced(function* (
			db: MapleDb,
			batchTargets: ReadonlyArray<{
				readonly id: ScrapeTargetId
				readonly sourceId: SourceId | null
			}>,
		) {
			const [first, ...rest] = Arr.dedupe(
				Arr.flatMap(batchTargets, (target) => (target.sourceId === null ? [] : [target.sourceId])),
			)
			if (first === undefined) return
			const siblings = yield* db.run(
				PG.from(ScrapeTargets)
					.select(
						"id",
						"name",
						"url",
						"serviceName",
						"managedBy",
						"sourceId",
						"scrapeIntervalSeconds",
						"lastScrapeAt",
						"lastScrapeError",
					)
					.where(($) => [$.sourceId.in_(first, ...rest), $.enabled.eq(true)]),
			)
			// Results arrive every few seconds; a source is only written when its state moves.
			const sources = yield* db.run(
				PG.from(Sources)
					.select("id", "lastPollAt", "lastPollError", "disconnectedAt")
					.where(($) => [$.id.in_(first, ...rest)]),
			)
			const current = new Map(Arr.map(sources, (source) => [source.id, source]))
			const now = yield* Clock.currentTimeMillis
			// A PlanetScale connection's targets leave its source to the connection's own poller.
			const managed = new Set(
				Arr.flatMap(siblings, (target) =>
					target.managedBy === null || target.sourceId === null ? [] : [target.sourceId],
				),
			)
			// A source whose targets are all switched off reads paused; a probe of one reports nothing.
			const scraped = new Set(Arr.map(siblings, (target) => target.sourceId))
			yield* Effect.forEach(
				Arr.filter([first, ...rest], (sourceId) => !managed.has(sourceId) && scraped.has(sourceId)),
				(sourceId) => {
					// Each target's stored state after this batch, so a sibling's earlier failure still counts.
					const targets = Arr.filter(siblings, (target) => target.sourceId === sourceId)
					const several = targets.length >= 2
					const resources = several
						? {
								total: targets.length,
								unhealthy: Arr.filter(targets, (target) => {
									const { status } = scrapeResource(target, now, "scrape target")
									return status === "failing" || status === "stale"
								}).length,
							}
						: undefined
					const failing = Option.getOrUndefined(
						Arr.findFirst(targets, (target) => target.lastScrapeError !== null),
					)
					const outcome: PollOutcome =
						failing === undefined || failing.lastScrapeError === null
							? { _tag: "Ok", resources }
							: {
									_tag: "Failed",
									error: several
										? `${failing.name}: ${failing.lastScrapeError}`
										: failing.lastScrapeError,
									resources,
								}
					const state = current.get(sourceId)
					return state === undefined || !pollReportDue(state, outcome, now)
						? Effect.void
						: reportPoll(db, sourceId, outcome, now)
				},
				{ discard: true },
			)
		})

		const recordScrapeResults = Effect.fn("ScrapeTargetsService.recordScrapeResults")(function* (
			results: ReadonlyArray<{
				readonly targetId: ScrapeTargetId
				readonly scrapedAt: number
				readonly error: string | null
				readonly subTargetKey?: string | null
				readonly durationMs?: number
				readonly samplesScraped?: number
				readonly samplesPostMetricRelabeling?: number
			}>,
			options?: { readonly recordChecks?: boolean },
		) {
			if (results.length === 0) return

			const summaryByTarget = summarizeScrapeResults(results)

			const recordChecks = options?.recordChecks !== false

			// One `execute` — one span — for the whole report. Outside a transaction
			// each statement checks out its own pooled client, and a transaction is
			// deliberately not used: these are independent per-target writes that
			// were never atomic, and wrapping them would add lock scope for no benefit.
			yield* database
				.execute((db) =>
					Effect.gen(function* () {
						const values = Orm.sql.join(
							Arr.map([...summaryByTarget], ([targetId, summary]) => {
								const scrapeAt =
									summary.lastScrapeAt === null
										? null
										: msToSqlTimestamp(summary.lastScrapeAt)
								return Orm.sql`(${targetId}::text, ${scrapeAt}::timestamptz, ${scrapeAt !== null}::boolean, ${summary.lastScrapeError}::text, ${msToSqlTimestamp(summary.updatedAt)}::timestamptz, ${msToSqlTimestamp(summary.reportedAt)}::timestamptz)`
							}),
							Orm.sql`, `,
						)
						// One UPDATE for the report, skipping rows something newer already wrote
						// (the scraper loop and creation probes both report). Compares `updated_at`:
						// a failing batch never moves `last_scrape_at`. Equal timestamps still apply.
						yield* db.execute(Orm.sql`
							UPDATE scrape_targets AS t SET
								last_scrape_at = CASE
									WHEN NOT v.set_scrape_at THEN t.last_scrape_at
									WHEN t.last_scrape_at IS NULL THEN v.last_scrape_at
									ELSE GREATEST(t.last_scrape_at, v.last_scrape_at)
								END,
								last_scrape_error = v.last_scrape_error,
								updated_at = v.updated_at
							FROM (VALUES ${values}) AS v(id, last_scrape_at, set_scrape_at, last_scrape_error, updated_at, reported_at)
							WHERE t.id = v.id AND t.updated_at <= v.reported_at`)

						const [firstTargetId, ...restTargetIds] = [...summaryByTarget.keys()]
						if (firstTargetId === undefined) return
						const targetRows = yield* db.run(
							PG.from(ScrapeTargets)
								.select("id", "orgId", "sourceId")
								.where(($) => [$.id.in_(firstTargetId, ...restTargetIds)]),
						)
						// Best effort: a failed health report must not fail the scrape report.
						yield* reportSources(db, targetRows).pipe(
							Effect.catch((error) =>
								Effect.logWarning("scrape source health report failed").pipe(
									Effect.annotateLogs({ error: error.message }),
								),
							),
						)

						if (!recordChecks) return

						// Durable check history: one row per scheduled scrape attempt.
						// Results for deleted targets are skipped (the FK would reject
						// them anyway).
						const orgIdByTarget = new Map(Arr.map(targetRows, (row) => [row.id, row.orgId]))

						const checkRows = Arr.flatMap(results, (result) => {
							const orgId = orgIdByTarget.get(result.targetId)
							if (orgId === undefined) return []
							return [
								{
									targetId: result.targetId,
									orgId,
									subTargetKey: result.subTargetKey ?? "",
									checkedAt: result.scrapedAt,
									error: result.error,
									durationMs: result.durationMs ?? null,
									samplesScraped: result.samplesScraped ?? null,
									samplesPostRelabel: result.samplesPostMetricRelabeling ?? null,
								},
							]
						})

						if (checkRows.length > 0) {
							yield* db.run(PG.insertInto(ScrapeTargetChecks).values(checkRows))
						}
					}),
				)
				.pipe(Effect.mapError(toPersistenceError))
		})

		const probe = Effect.fn("ScrapeTargetsService.probe")(function* (
			orgId: OrgId,
			targetId: ScrapeTargetId,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.scrape_target.id": targetId })
			const row = yield* requireTarget(orgId, targetId)
			const headers = yield* authHeadersForRow(row)

			const now = yield* Clock.currentTimeMillis
			// `guard` supplies SSRF protection + redirect re-validation; the 10s
			// timeout interrupts (and aborts) the request and lands as a failure in
			// the captured Exit (→ success: false).
			const requestExit = yield* probeClient
				.execute(
					HttpClientRequest.get(row.url, { headers: { ...SCRAPE_REQUEST_HEADERS, ...headers } }),
				)
				.pipe(
					Effect.catchTags({
						"@maple/safe-fetch/UrlValidationError": (cause) =>
							Effect.fail(new ScrapeTargetUpstreamError({ message: cause.message })),
						HttpClientError: (cause) =>
							Effect.fail(
								new ScrapeTargetUpstreamError({
									message: describeHttpClientError(cause),
								}),
							),
					}),
					Effect.flatMap((response) => {
						if (response.status < 200 || response.status >= 300) {
							return Effect.fail(
								new ScrapeTargetUpstreamError({
									message: `HTTP ${response.status}`,
									status: response.status,
								}),
							)
						}
						// A PlanetScale row's url is its discovery endpoint (JSON); anything else
						// must parse the way the scraper will, so an HTML 200 doesn't pass.
						if (row.targetType === "planetscale") return Effect.void
						return readTextPrefix(response, PROBE_MAX_BODY_BYTES).pipe(
							Effect.mapBoth({
								onFailure: () =>
									new ScrapeTargetUpstreamError({
										message: "Failed to read response body",
									}),
								// A cut body ends mid-line; judge the complete lines before it.
								onSuccess: ({ text, truncated }) =>
									truncated
										? Str.slice(
												0,
												Option.match(Str.lastIndexOf("\n")(text), {
													onNone: () => 0,
													onSome: (i) => Num.increment(i),
												}),
											)(text)
										: text,
							}),
							Effect.flatMap((body) =>
								countSamples(parsePrometheusText(body).families) > 0
									? Effect.void
									: Effect.fail(
											new ScrapeTargetUpstreamError({
												message: "Response contained no Prometheus metrics",
											}),
										),
							),
						)
					}),
					Effect.timeoutOrElse({
						duration: 10_000,
						orElse: () =>
							Effect.fail(
								new ScrapeTargetUpstreamError({ message: "No answer within 10 seconds" }),
							),
					}),
					Effect.scoped,
					Effect.exit,
				)
			const requestError = Exit.isFailure(requestExit)
				? Option.match(Cause.findErrorOption(requestExit.cause), {
						onNone: () => "Connection failed",
						onSome: (error) => error.message,
					})
				: null

			// Manual probes update lastScrapeAt/lastScrapeError but must not
			// fabricate scheduled-check history rows.
			yield* recordScrapeResults(
				[
					{
						targetId,
						scrapedAt: now,
						error: requestError,
					},
				],
				{ recordChecks: false },
			)

			const updated = yield* selectById(orgId, targetId)
			if (Option.isNone(updated)) {
				return yield* new ScrapeTargetPersistenceError({
					message: "Failed to load probed scrape target",
				})
			}

			return new ScrapeTargetProbeResponse({
				success: Exit.isSuccess(requestExit),
				lastScrapeAt:
					updated.value.lastScrapeAt !== null
						? decodeIsoDateTimeStringSync(
								DateTime.formatIso(DateTime.makeUnsafe(updated.value.lastScrapeAt)),
							)
						: null,
				lastScrapeError: updated.value.lastScrapeError ?? null,
			})
		})

		return {
			listAllEnabled,
			authHeaders: authHeadersForRow,
			recordScrapeResults,
			probe,
		} satisfies ScrapeTargetRuntimeServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(Layer.mergeAll(PlanetScaleOAuthService.layer, SupabaseOAuthService.layer)),
	)
}

/**
 * Shared target-creation operation that persists the target via `ScrapeTargetsService`
 * and forks exactly one request-scoped initial probe via `ScrapeTargetRuntimeService`.
 */
export const createAndProbeScrapeTarget = Effect.fn("ScrapeTargetsService.createAndProbe")(function* (
	targets: Pick<ScrapeTargetsServiceApi, "create">,
	runtime: Pick<ScrapeTargetRuntimeServiceApi, "probe">,
	orgId: OrgId,
	request: CreateScrapeTargetRequest,
	options?: ScrapeTargetMutationOptions,
) {
	const created = yield* targets.create(orgId, request, options)

	// Fire the first scrape in the background so target creation returns
	// promptly, but never swallow its failure silently: a probe that fails
	// before it can record a result (e.g. a revoked/not-connected OAuth
	// grant) would otherwise leave the fresh target
	// looking healthy with no log and no lastScrapeError row.
	// Scoped, not detached: the probe records its result through the
	// request's Postgres socket, which is released when the request ends.
	yield* forkRequestScoped(
		runtime.probe(orgId, created.id).pipe(
			Effect.catchCauseFilter(nonInterruptCause, (cause) =>
				Effect.logWarning("Initial scrape probe failed").pipe(
					Effect.annotateLogs({
						orgId,
						scrapeTargetId: created.id,
						error: summarizeCause(cause),
					}),
				),
			),
		),
	)

	return created
})
