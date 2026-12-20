import {
	IntegrationsRevokedError,
	ScrapeTargetAuthError,
	ScrapeTargetEncryptionError,
	ScrapeTargetPersistenceError,
	ScrapeTargetUpstreamError,
} from "@maple/domain/http"
import { globToRegExp } from "@maple/domain/glob"
import type { ScrapeTargetRow as StoredScrapeTargetRow } from "@maple/db/tables"

/** Discovery reads a target's connection, never its labels. */
type ScrapeTargetRow = Omit<StoredScrapeTargetRow, "labelsJson">
import {
	Number as Num,
	Clock,
	Context,
	Deferred,
	Duration,
	Effect,
	HashMap,
	Layer,
	Option,
	Ref,
	Result,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { secretKeyringFromEnv } from "@maple/backend-platform/SecretBox"
import { Env } from "@maple/backend-platform/Env"
import { buildScrapeAuthHeaders } from "@maple/backend-core/auth/scrape-auth"
import { parseExternalUrl } from "@maple/safe-fetch"
import { decodeDiscoveryConfig } from "./planetscale/discovery-config"
import {
	PlanetScaleOAuthService,
	planetScaleBearerHeader,
	type PlanetScaleAccessTokenError,
} from "@maple/backend-integrations/oauth/PlanetScaleOAuthService"

/**
 * Resolves PlanetScale `planetscale`-type scrape targets into their concrete
 * per-database-branch scrape endpoints via PlanetScale's Prometheus http_sd
 * discovery API (`GET /v1/organizations/{org}/metrics`). The Authorization
 * header authenticates the DISCOVERY call only: managed targets
 * (`authType "planetscale_oauth"`) use the org's OAuth grant
 * (`Authorization: Bearer …`), manual escape-hatch targets the service-token
 * scheme (`Authorization: token {ID}:{SECRET}`). The metrics DATA PLANE
 * (`metrics.psdb.cloud`) does not use that header at all — it authenticates
 * with a signed, expiring URL (`?sig=…&exp=…`) that the SD response mints per
 * branch (see {@link subTargetsFromGroup} / {@link PlanetScaleSubTarget.signedUrl}).
 *
 * Discovery results are cached in-memory per target with a 10-minute TTL
 * (PlanetScale's documented refresh cadence). On refresh failure stale entries
 * keep being served so transient control-plane blips don't drop every branch
 * scrape; the error is remembered and surfaced by the caller.
 */

export interface PlanetScaleSubTarget {
	/**
	 * Per-branch scrape endpoint WITHOUT auth params (`https://{host}{__metrics_path__}`).
	 * Stable across discovery refreshes, so it's the scraper-facing target url
	 * (fiber identity + `instance` label). NOT fetched directly — see `signedUrl`.
	 */
	readonly url: string
	/**
	 * `url` plus PlanetScale's signed, expiring auth query params (`?sig=…&exp=…`),
	 * promoted from the http_sd `__param_*` meta labels. This is the URL that
	 * actually authenticates against the metrics data plane; fetching `url`
	 * without them returns `403 invalid signature`. Equals `url` when the SD group
	 * carried no `__param_*` labels.
	 */
	readonly signedUrl: string
	/** Stable discriminator: `planetscale_database_branch_id` SD label, falling back to `host:port` + metrics path. */
	readonly subTargetKey: string
	/** SD labels minus `__`-prefixed Prometheus meta labels. */
	readonly labels: Record<string, string>
}

export const HttpSdResponse = Schema.Array(
	Schema.Struct({
		targets: Schema.Array(Schema.String),
		labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	}),
)

const DISCOVERY_TTL_MS = Duration.toMillis(Duration.minutes(10))
const DISCOVERY_TIMEOUT = Duration.seconds(10)

export const planetScaleDiscoveryUrl = (organization: string): string =>
	`https://api.planetscale.com/v1/organizations/${encodeURIComponent(organization)}/metrics`

interface CacheEntry {
	readonly fetchedAt: number
	readonly entries: ReadonlyArray<PlanetScaleSubTarget>
	readonly lastError: string | null
}

type DiscoveryError =
	| ScrapeTargetPersistenceError
	| ScrapeTargetEncryptionError
	| ScrapeTargetAuthError
	| ScrapeTargetUpstreamError
	| PlanetScaleAccessTokenError

// Provider-side (http_sd) failures: transport, timeout, non-2xx non-auth, or an
// undecodable payload. Kept distinct from persistence (our DB) so the class —
// not a regex over the message — carries the failure kind downstream.
const toUpstreamError = (message: string, status?: number) =>
	new ScrapeTargetUpstreamError({ message, ...(!(status === undefined) ? { status } : undefined) })

/** Convert one http_sd group into sub-targets, dropping SSRF-invalid hosts. */
const subTargetsFromGroup = (group: {
	readonly targets: ReadonlyArray<string>
	readonly labels?: Record<string, string> | undefined
}): { readonly ok: Array<PlanetScaleSubTarget>; readonly dropped: Array<string> } => {
	const sdLabels = group.labels ?? {}
	const scheme = sdLabels.__scheme__ ?? "https"
	const path = sdLabels.__metrics_path__ ?? "/metrics"
	// PlanetScale authenticates the metrics data plane with a signed, expiring URL
	// (`?sig=…&exp=…`) minted per branch in the http_sd response — NOT the discovery
	// credential (the service token / OAuth bearer only auths the SD listing).
	// Prometheus convention promotes `__param_<name>` meta labels to `?<name>=`
	// query params on the scrape URL; forward them or every scrape returns
	// `403 invalid signature`.
	const labels: Record<string, string> = {}
	const authParams = new URLSearchParams()
	for (const [key, value] of Rec.toEntries(sdLabels)) {
		if (Str.startsWith("__param_")(key)) authParams.set(Str.slice("__param_".length)(key), value)
		else if (!Str.startsWith("__")(key)) labels[key] = value
	}
	// PlanetScale's current http_sd payload names the human-readable identity
	// labels with a `_name` suffix. Keep those canonical upstream keys and emit
	// the historical aliases too so existing Maple dashboards continue to work.
	const databaseName = labels.planetscale_database_name ?? labels.planetscale_database
	const branchName = labels.planetscale_branch_name ?? labels.planetscale_branch
	if (databaseName !== undefined) labels.planetscale_database = databaseName
	if (branchName !== undefined) labels.planetscale_branch = branchName
	const query = authParams.toString()
	const branchId = sdLabels.planetscale_database_branch_id

	const ok: Array<PlanetScaleSubTarget> = []
	const dropped: Array<string> = []
	for (const hostPort of group.targets) {
		const url = `${scheme}://${hostPort}${path}`
		if (Result.isFailure(parseExternalUrl(url))) {
			dropped.push(url)
			continue
		}
		// The no-branch-id fallback keys on host + path (not bare host): groups
		// that differ only by `__metrics_path__` are distinct endpoints, and a
		// host-only key would silently collapse them away in dedupe. The signed
		// `?sig=&exp=` params are deliberately excluded from the key so per-branch
		// fiber identity stays stable as PlanetScale rotates them each refresh.
		const subTargetKey =
			branchId && group.targets.length === 1
				? branchId
				: branchId
					? `${branchId}:${hostPort}`
					: `${hostPort}${path}`
		ok.push({ url, signedUrl: query ? `${url}?${query}` : url, subTargetKey, labels })
	}
	return { ok, dropped }
}

/**
 * Collapse sub-targets sharing a `subTargetKey` (last wins). The scraper keys
 * one scrape-loop fiber per `(targetId, subTargetKey)`, so duplicate keys would
 * each fork a fiber that the scheduler can't track — a runaway scrape loop.
 * Two entries with the same key resolve to the same scrape URL (the fallback
 * key is host + path), so collapsing them is lossless. Happens when an http_sd
 * payload exposes several groups that fall back to the same host+path key
 * (no `planetscale_database_branch_id`).
 */
const dedupeBySubTargetKey = (
	entries: ReadonlyArray<PlanetScaleSubTarget>,
): ReadonlyArray<PlanetScaleSubTarget> => {
	const byKey = new Map<string, PlanetScaleSubTarget>()
	for (const entry of entries) byKey.set(entry.subTargetKey, entry)
	return [...byKey.values()]
}

/**
 * Branch name a filter pattern matches against: current PlanetScale http_sd
 * payloads expose `planetscale_branch_name`; Maple also emits the historical
 * `planetscale_branch` alias. Older payloads may only carry the branch id.
 */
const branchNameForFilter = (entry: PlanetScaleSubTarget): string =>
	entry.labels.planetscale_branch_name ??
	entry.labels.planetscale_branch ??
	entry.labels.planetscale_database_branch_id ??
	entry.subTargetKey

export interface BranchFilters {
	readonly include: ReadonlyArray<string>
	readonly exclude: ReadonlyArray<string>
}

/** Read include/exclude branch globs off the row's `discovery_config_json`. */
export const parseBranchFilters = (discoveryConfigJson: unknown): BranchFilters => {
	const cfg = decodeDiscoveryConfig(discoveryConfigJson)
	return { include: cfg?.includeBranches ?? [], exclude: cfg?.excludeBranches ?? [] }
}

/** exclude wins over include; an empty include list means "all branches". */
export const branchPassesFilters = (name: string, filters: BranchFilters): boolean => {
	if (Arr.some(filters.exclude, (pattern) => globToRegExp(pattern).test(name))) return false
	if (
		filters.include.length > 0 &&
		!Arr.some(filters.include, (pattern) => globToRegExp(pattern).test(name))
	)
		return false
	return true
}

export interface PlanetScaleDiscoveryServiceApi {
	/**
	 * Resolve a planetscale target row into its discovered sub-targets,
	 * refreshing the cache when older than the TTL. Fails only when discovery
	 * fails AND no stale cache exists.
	 */
	readonly discover: (
		row: ScrapeTargetRow,
	) => Effect.Effect<
		ReadonlyArray<PlanetScaleSubTarget>,
		| ScrapeTargetPersistenceError
		| ScrapeTargetEncryptionError
		| ScrapeTargetAuthError
		| ScrapeTargetUpstreamError
		| PlanetScaleAccessTokenError
	>
	/** Last discovery error for a target (null when the last refresh succeeded). */
	readonly lastError: (targetId: string) => Effect.Effect<string | null>
	/** Drop a target's cached discovery (after credential/org changes or delete). */
	readonly invalidate: (targetId: string) => Effect.Effect<void>
}

// Target edits and discovery share this layer. Evicting stale endpoints needs
// the cached entries and pending refreshes, without a provider client.
export class PlanetScaleDiscoveryCache extends Context.Service<PlanetScaleDiscoveryCache>()(
	"@maple/backend/services/PlanetScaleDiscoveryCache",
	{
		make: Effect.gen(function* () {
			const cache = yield* Ref.make(HashMap.empty<string, CacheEntry>())

			// In-flight refresh dedup keyed by target id (the bucket-cache/edge-cache
			// idiom): N per-branch scrapes that miss the TTL together must share one
			// SD fetch against PlanetScale's rate-limited endpoint instead of issuing
			// N identical ones.
			const inFlight = new Map<
				string,
				{ readonly await: Effect.Effect<ReadonlyArray<PlanetScaleSubTarget>, DiscoveryError> }
			>()
			const generations = new Map<string, number>()

			const generation = (targetId: string) => generations.get(targetId) ?? 0

			const invalidate = (targetId: string) =>
				Effect.uninterruptible(
					Effect.sync(() => {
						// Increment generation and drop in-flight before clearing cache so an
						// in-flight refresh started before this invalidation cannot re-poison
						// cache or delete a successor's in-flight entry.
						generations.set(targetId, Num.increment(generation(targetId)))
						inFlight.delete(targetId)
					}).pipe(Effect.andThen(Ref.update(cache, HashMap.remove(targetId)))),
				)

			return { cache, inFlight, generation, invalidate }
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}

export class PlanetScaleDiscoveryService extends Context.Service<
	PlanetScaleDiscoveryService,
	PlanetScaleDiscoveryServiceApi
>()("@maple/backend/services/PlanetScaleDiscoveryService", {
	make: Effect.gen(function* () {
		const env = yield* Env
		const psOAuth = yield* PlanetScaleOAuthService
		const httpClient = yield* HttpClient.HttpClient
		const keyring = yield* secretKeyringFromEnv(
			env,
			(message) => new ScrapeTargetEncryptionError({ message }),
		)

		const { cache, inFlight, generation, invalidate } = yield* PlanetScaleDiscoveryCache

		// Managed rows store no credentials — resolve (and auto-refresh) the org's
		// OAuth grant at discovery time; manual rows decrypt their stored token.
		const authHeadersForRow = Effect.fn("PlanetScaleDiscoveryService.authHeadersForRow")(function* (
			row: ScrapeTargetRow,
		) {
			if (row.authType !== "planetscale_oauth") {
				return yield* buildScrapeAuthHeaders(row, keyring)
			}
			const { accessToken } = yield* psOAuth.getValidAccessToken(row.orgId)
			return { Authorization: planetScaleBearerHeader(accessToken) }
		})

		const fetchSubTargets = Effect.fnUntraced(function* (row: ScrapeTargetRow) {
			const headers = yield* authHeadersForRow(row)
			const response = yield* Effect.gen(function* () {
				const request = HttpClientRequest.get(row.url).pipe(HttpClientRequest.setHeaders(headers))
				const res = yield* httpClient.execute(request)
				const text = yield* res.text
				return { status: res.status, text }
			}).pipe(
				Effect.mapError((error) =>
					toUpstreamError(`PlanetScale discovery request failed: ${error.message}`),
				),
				Effect.timeoutOrElse({
					duration: DISCOVERY_TIMEOUT,
					orElse: () =>
						Effect.fail(toUpstreamError("PlanetScale discovery request timed out after 10s")),
				}),
			)

			// Preserve the OAuth grant's exact public failure. A manual service token
			// has no integration grant, so it keeps the scrape-target auth tag.
			if (response.status === 401 || response.status === 403) {
				return yield* row.authType === "planetscale_oauth"
					? new IntegrationsRevokedError({
							message: `PlanetScale discovery rejected the OAuth token (HTTP ${response.status}). Check the OAuth app's read_metrics_endpoints scope and reconnect.`,
						})
					: new ScrapeTargetAuthError({
							reason: "config",
							message: `PlanetScale discovery rejected the service token (HTTP ${response.status}). Check the token id/secret and its read_metrics_endpoints permission.`,
						})
			}
			if (response.status < 200 || response.status >= 300) {
				return yield* toUpstreamError(
					`PlanetScale discovery failed: HTTP ${response.status}`,
					response.status,
				)
			}

			const groups = yield* Schema.decodeEffect(Schema.fromJsonString(HttpSdResponse))(
				response.text,
			).pipe(
				Effect.mapError(() =>
					toUpstreamError("PlanetScale discovery returned an unexpected payload"),
				),
			)

			const collected: Array<PlanetScaleSubTarget> = []
			const dropped: Array<string> = []
			for (const group of groups) {
				const converted = subTargetsFromGroup(group)
				collected.push(...converted.ok)
				dropped.push(...converted.dropped)
			}

			// Track label drift: PlanetScale documents `planetscale_database_branch_id`
			// on every group, and its absence forces the host+path fallback key (losing
			// per-branch attribution). Log the label keys actually seen so a rename on
			// their side is diagnosable from prod logs.
			const missingBranchLabel = Arr.filter(
				groups,
				(group) => (group.labels ?? {}).planetscale_database_branch_id === undefined,
			)
			if (missingBranchLabel.length > 0) {
				yield* Effect.logInfo("PlanetScale http_sd groups missing the branch-id label").pipe(
					Effect.annotateLogs({
						scrapeTargetId: row.id,
						groupsMissingLabel: missingBranchLabel.length,
						groupsTotal: groups.length,
						observedLabelKeys: Arr.join(Rec.keys(missingBranchLabel[0]?.labels ?? {}), ", "),
					}),
				)
			}
			if (dropped.length > 0) {
				yield* Effect.logWarning(
					"Dropped PlanetScale discovered targets failing URL validation",
				).pipe(Effect.annotateLogs({ scrapeTargetId: row.id, dropped: Arr.join(dropped, ", ") }))
			}

			// Guarantee one entry per subTargetKey so the scraper never forks more
			// than one loop fiber per key (a runaway scrape loop otherwise).
			const entries = dedupeBySubTargetKey(collected)
			if (entries.length < collected.length) {
				yield* Effect.logWarning("Collapsed duplicate PlanetScale sub-targets sharing a key").pipe(
					Effect.annotateLogs({
						scrapeTargetId: row.id,
						collapsed: Num.subtract(collected.length, entries.length),
						distinct: entries.length,
					}),
				)
			}

			// Apply the org's branch include/exclude globs so PR-preview branches
			// (et al.) aren't scraped — the main lever against PlanetScale 429s from
			// fanning out across every branch in the org.
			const filters = parseBranchFilters(row.discoveryConfigJson)
			if (filters.include.length === 0 && filters.exclude.length === 0) {
				return entries
			}
			const kept = Arr.filter(entries, (entry) =>
				branchPassesFilters(branchNameForFilter(entry), filters),
			)
			if (kept.length < entries.length) {
				yield* Effect.logInfo("Filtered PlanetScale branches by include/exclude globs").pipe(
					Effect.annotateLogs({
						scrapeTargetId: row.id,
						kept: kept.length,
						filtered: Num.subtract(entries.length, kept.length),
					}),
				)
			}
			return kept
		})

		const discover = Effect.fn("PlanetScaleDiscoveryService.discover")(function* (row: ScrapeTargetRow) {
			yield* Effect.annotateCurrentSpan({ orgId: row.orgId })
			// A revoked grant fails every call until a reconnect; skip it without an error, before
			// the cache (its signed URLs would keep scraping), so a reconnect resumes on the next call.
			if (row.authType === "planetscale_oauth") {
				// An unreadable grant falls through to the fetch, which keeps the stale fallback.
				const revoked = yield* psOAuth.grantStatus(row.orgId).pipe(
					Effect.map((grant) => grant.revokedAt !== null),
					Effect.orElseSucceed(() => false),
				)
				if (revoked) {
					yield* Effect.annotateCurrentSpan({ "maple.planetscale.skip_reason": "grant_revoked" })
					return []
				}
			}
			const now = yield* Clock.currentTimeMillis
			const cacheMap = yield* Ref.get(cache)
			const cached = Option.getOrUndefined(HashMap.get(cacheMap, row.id))
			if (cached && Num.subtract(now, cached.fetchedAt) < DISCOVERY_TTL_MS) {
				return cached.entries
			}

			return yield* Effect.uninterruptibleMask((restore) => {
				const existingAwaiter = inFlight.get(row.id)
				if (existingAwaiter) {
					return restore(existingAwaiter.await)
				}
				// Construct the deferred synchronously (makeUnsafe, not `yield* make`) so
				// the check-then-set across `inFlight` has no yield point in between —
				// otherwise two fibers discovering the same row could both miss the guard
				// and both issue the rate-limited SD fetch, defeating the single-flight.
				const myGen = generation(row.id)
				const deferred = Deferred.makeUnsafe<ReadonlyArray<PlanetScaleSubTarget>, DiscoveryError>()
				const myEntry = { await: Deferred.await(deferred) }
				inFlight.set(row.id, myEntry)

				const setCacheIfCurrent = (entry: CacheEntry) =>
					Ref.update(cache, (entries) =>
						generation(row.id) === myGen ? HashMap.set(entries, row.id, entry) : entries,
					)

				// The span wraps the stale fallback too: a failure served from cache closes Ok with
				// `error.type`, so a slow discovery endpoint does not open an error issue per refresh.
				const refresh = Effect.gen(function* () {
					const fresh = yield* Effect.result(fetchSubTargets(row))
					if (Result.isSuccess(fresh)) {
						yield* setCacheIfCurrent({
							fetchedAt: now,
							entries: fresh.success,
							lastError: null,
						})
						return fresh.success
					}

					const message = fresh.failure.message

					if (cached) {
						// Serve stale entries through transient discovery failures; keep the
						// stale fetchedAt so the next call retries instead of waiting a TTL.
						yield* Effect.annotateCurrentSpan({ "error.type": fresh.failure._tag })
						yield* Effect.logWarning("PlanetScale discovery failed; serving stale targets").pipe(
							Effect.annotateLogs({ scrapeTargetId: row.id, error: message }),
						)
						yield* setCacheIfCurrent({ ...cached, lastError: message })
						return cached.entries
					}

					return yield* fresh.failure
				}).pipe(
					Effect.withSpan("PlanetScaleDiscoveryService.fetchSubTargets", {
						attributes: { orgId: row.orgId, "maple.scraper.target_id": row.id },
					}),
				)

				return restore(refresh).pipe(
					Effect.onExit((exit) =>
						Deferred.done(deferred, exit).pipe(
							Effect.andThen(
								Effect.sync(() => {
									if (inFlight.get(row.id) === myEntry) {
										inFlight.delete(row.id)
									}
								}),
							),
						),
					),
				)
			})
		})

		const lastError = (targetId: string) =>
			Ref.get(cache).pipe(
				Effect.map((map) =>
					Option.match(HashMap.get(map, targetId), {
						onNone: () => null,
						onSome: (entry) => entry.lastError,
					}),
				),
			)

		return { discover, lastError, invalidate } satisfies PlanetScaleDiscoveryServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(PlanetScaleDiscoveryCache.layer),
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(PlanetScaleOAuthService.layer),
	)
}
