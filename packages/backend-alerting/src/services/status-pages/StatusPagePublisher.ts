import * as PG from "@maple-dev/effect-orm/postgres"
import { StatusPageCleanups, StatusPageCustomDomains, StatusPages } from "@maple/db/tables"
import type { StatusPageCleanupRow } from "@maple/db/tables"
import type { StatusPageId } from "@maple/primitives"
import { statusPageAddress } from "@maple/domain/status-page"
import {
	Number as Num,
	Cause,
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Result,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"
import { encodePlainJson } from "@maple/backend-platform/json"
import { CloudflareCustomHostnames, type CustomHostnamesApiError } from "./CloudflareCustomHostnames"
import {
	CLEANUP_DELETE_LEASE_MS,
	encodeCleanupDeleteLease,
	parseCleanupCloudflareId,
} from "./cleanup-delete-lease"
import { StatusPageGoneError, StatusPagePublishDbError } from "./publish-errors"
import {
	encodePublishLease,
	isPublishLeaseHeld,
	PUBLISH_LEASE_MS,
	PUBLISH_LEASE_PREFIX,
	PUBLISH_LEASE_STALE_SUFFIX,
	PUBLISH_TIMEOUT_MS,
} from "./publish-lease"
import { StatusPageSnapshotBuilder } from "./StatusPageSnapshotBuilder"
import { StatusPageStore, StatusPageStoreError } from "./StatusPageStore"

/** Pages published longer ago than this are republished so bars and freshness roll. */
export const STATUS_PAGE_REPUBLISH_AFTER_MS = Num.multiply(15, 60_000)
/** Pages one sweep publishes at most; the rest wait for the next minute. */
export const STATUS_PAGE_SWEEP_BATCH = 100
/** Edge cleanups one sweep drains at most, oldest first. */
export const STATUS_PAGE_CLEANUP_BATCH = 50
const SWEEP_CONCURRENCY = 4

export interface StatusPagePublishResult {
	readonly pageId: StatusPageId
	readonly revision: number
	/** False when the content matched the last publish, or the page is a draft, and nothing was written. */
	readonly written: boolean
	/** Another publish owns the page right now: nothing was done, and the next sweep publishes it. */
	readonly queued?: true
}

export interface StatusPageSweepResult {
	readonly due: number
	readonly written: number
	readonly unchanged: number
	/** Left for the next sweep: another publish owned the page. */
	readonly queued: number
	readonly failed: number
	/** Edge cleanups done (their rows deleted) and ones left for the next sweep. */
	readonly cleaned: number
	readonly cleanupsFailed: number
}

export type StatusPagePublishError = StatusPageGoneError | StatusPagePublishDbError | StatusPageStoreError

export interface StatusPagePublisherApi {
	/**
	 * A draft page is a no-op: nothing reaches the edge until it is made public. An internal page
	 * is taken off the edge instead: its slug route and snapshot go, each leaving an R2 tombstone.
	 * One publish runs per page at a time; a failed one leaves the page due with its hash cleared.
	 */
	readonly publish: (pageId: StatusPageId) => Effect.Effect<StatusPagePublishResult, StatusPagePublishError>
	/**
	 * Drains edge cleanups, publishes pages whose revision lags or whose last publish is stale
	 * (a failing page is logged and skipped), then writes the heartbeat. A database failure
	 * fails the whole sweep, so no heartbeat claims a live publisher.
	 */
	readonly sweep: (nowMs: number) => Effect.Effect<StatusPageSweepResult, StatusPagePublishDbError>
	/** Writes the heartbeat with the newest scheduled check across all monitors. */
	readonly heartbeat: (
		nowMs: number,
	) => Effect.Effect<void, StatusPagePublishDbError | StatusPageStoreError>
}

const toHex = (buffer: ArrayBuffer) =>
	Arr.join(
		Array.from(new Uint8Array(buffer), (byte) => Str.padStart(2, "0")(byte.toString(16))),
		"",
	)

export const sha256Hex = (text: string) =>
	Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).pipe(
		Effect.map(toHex),
	)

const DB_NOW_MS = PG.sql(PG.float8)`floor(extract(epoch from clock_timestamp()) * 1000)::float8`

const toDbError = makePersistenceErrorMapper(StatusPagePublishDbError, "Status page publish write failed")

type CleanupColumnPlan =
	| { readonly action: "none" }
	| { readonly action: "busy" }
	| { readonly action: "claimed" }
	| { readonly action: "delete"; readonly id: string; readonly lease: string }

const NONE_PLAN: CleanupColumnPlan = { action: "none" }

const planCleanupColumn = (
	raw: string | null,
	claimedId: string | null,
	nowMs: number,
	leaseUntilMs: number,
): CleanupColumnPlan => {
	if (raw === null) return NONE_PLAN
	const parsed = parseCleanupCloudflareId(raw)
	if (parsed._tag === "deleting" && nowMs < parsed.untilMs) return { action: "busy" }
	if (claimedId === parsed.id) return { action: "claimed" }
	return {
		action: "delete",
		id: parsed.id,
		lease: encodeCleanupDeleteLease(parsed.id, leaseUntilMs),
	}
}

export class StatusPagePublisher extends Context.Service<StatusPagePublisher, StatusPagePublisherApi>()(
	"@maple/backend/services/status-pages/StatusPagePublisher",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const store = yield* StatusPageStore
			const builder = yield* StatusPageSnapshotBuilder
			const customHostnames = yield* CloudflareCustomHostnames
			const dbExecute = makeDbExecute(database, "StatusPagePublisher", toDbError)

			/**
			 * Leaves the page due with no hash, so the next publish rewrites the edge. A newer publish still
			 * running keeps its lease, marked stale: it requeues in turn. False when the page is gone.
			 */
			const requeue = (
				pageId: StatusPageId,
				lease: string,
				nowMs: number,
				lastPublishError: string | null,
			) =>
				dbExecute((db) =>
					db.run(
						PG.update(StatusPages)
							.set(($) => ({
								publishedHash: PG.sql(PG.nullable(PG.text))`case
									when starts_with(${$.publishedHash}, ${lease}) then null
									when starts_with(${$.publishedHash}, ${PUBLISH_LEASE_PREFIX}) then
										case when split_part(${$.publishedHash}, ':', 2)::float8 > ${DB_NOW_MS}
											then ${$.publishedHash} || ${PUBLISH_LEASE_STALE_SUFFIX}::text end
								end`,
								publishedRevision: PG.least($.publishedRevision, $.revision.add(-1)),
								publishAttemptedAt: nowMs,
								lastPublishError,
							}))
							.where(($) => [$.id.eq(pageId)])
							.returning("id"),
					),
				).pipe(Effect.map((rows) => rows.length > 0))

			const readPage = (pageId: StatusPageId) =>
				dbExecute((db) =>
					db.run(
						PG.from(StatusPages)
							.select(($) => ({
								orgId: $.orgId,
								revision: $.revision,
								publishedHash: $.publishedHash,
								draft: $.draft,
								visibility: $.visibility,
								slug: $.slug,
								// Leases are dated and judged by this one clock, whatever each worker's says.
								dbNowMs: DB_NOW_MS,
							}))
							.where(($) => [$.id.eq(pageId)])
							.limit(1),
					),
				).pipe(Effect.map((rows) => Option.fromUndefinedOr(rows[0])))

			const pageGone = (pageId: StatusPageId) =>
				new StatusPageGoneError({ message: `Status page ${pageId} not found`, pageId })

			/** Writes, or takes down, the edge copy of a page this publish holds the lease of. */
			const publishLeased: (
				pageId: StatusPageId,
				lease: string,
				previousHash: string | null,
				nowMs: number,
			) => Effect.Effect<StatusPagePublishResult, StatusPagePublishError> = Effect.fn(
				"StatusPagePublisher.publishLeased",
			)(function* (pageId, lease, previousHash, nowMs) {
				// Read under the lease: no older publish can still be writing what a newer one hides.
				const current = yield* readPage(pageId).pipe(
					Effect.flatMap(
						Option.match({
							onNone: () => pageGone(pageId),
							onSome: (page) => Effect.succeed(page),
						}),
					),
				)
				/** Ends the publish; false when the lease was lost, to another publish or the page's delete. */
				const finish = (publishedHash: string | null) =>
					dbExecute((db) =>
						db.run(
							PG.update(StatusPages)
								.set({
									// The read revision, not the build's: a bump since then republishes next sweep.
									publishedRevision: current.revision,
									publishedAt: nowMs,
									publishedHash,
									publishAttemptedAt: nowMs,
									lastPublishError: null,
								})
								.where(($) => [$.id.eq(pageId), $.publishedHash.eq(lease)])
								.returning("id"),
						),
					).pipe(Effect.map((rows) => rows.length > 0))

				if (current.visibility === "internal") {
					yield* Effect.annotateCurrentSpan({ "maple.status_page.visibility": "internal" })
					const address = yield* statusPageAddress(current.orgId, current.slug)
					yield* unpublish(pageId, address)
					// No hash: made public again, the page is written even if nothing else changed.
					if (!(yield* finish(null))) yield* requeue(pageId, lease, nowMs, null)
					return { pageId, revision: current.revision, written: false }
				}
				const snapshot = yield* builder.build(pageId, nowMs)
				// What a visitor sees: a bump or a stale republish with no visible change writes nothing.
				const contentJson = encodePlainJson({ ...snapshot, generatedAt: 0, revision: 0 })
				const hash = yield* sha256Hex(contentJson)
				const written = hash !== previousHash
				// An active custom domain routes here too; the snapshot carries it, so its hash covers it.
				const customDomain = snapshot.page.customDomain
				const routes = {
					address: yield* statusPageAddress(current.orgId, snapshot.page.slug),
					hostnames: customDomain === null ? [] : [customDomain],
				}
				// The build may have read what a visibility change made meanwhile hides: start over then.
				const latest = yield* readPage(pageId)
				if (Option.exists(latest, (page) => page.visibility !== current.visibility)) {
					return yield* publishLeased(pageId, lease, previousHash, nowMs)
				}
				if (written) {
					yield* store.putSnapshot(pageId, encodePlainJson(snapshot))
					yield* store.putRoutes(pageId, routes)
				} else {
					// The hash covers content only, so a route lost at the edge is checked for on its own.
					const [slugTo, hostTo] = yield* Effect.all(
						[
							store.readSlugRoute(routes.address),
							customDomain === null
								? Effect.succeed(pageId)
								: store.readHostRoute(customDomain),
						],
						{ concurrency: "unbounded" },
					)
					if (slugTo !== pageId || hostTo !== pageId) yield* store.putRoutes(pageId, routes)
				}
				if (!(yield* finish(hash)) && !(yield* requeue(pageId, lease, nowMs, null))) {
					// Deleted mid-publish, maybe after its cleanup drained: take back what we wrote.
					if (written)
						yield* cleanEdgeSnapshot({
							orgId: current.orgId,
							pageId,
							slug: snapshot.page.slug,
							deleteSnapshot: true,
							hostname: customDomain,
						})
					return yield* pageGone(pageId)
				}
				return { pageId, revision: current.revision, written }
			})

			const publish: StatusPagePublisherApi["publish"] = Effect.fn("StatusPagePublisher.publish")(
				function* (pageId: StatusPageId) {
					yield* Effect.annotateCurrentSpan({ "maple.status_page.id": pageId })
					const page = yield* readPage(pageId)
					if (Option.isNone(page)) return yield* pageGone(pageId)
					const { dbNowMs, draft, publishedHash, revision } = page.value
					if (draft) {
						yield* Effect.annotateCurrentSpan({ "maple.status_page.draft": true })
						return { pageId, revision, written: false }
					}
					const nowMs = yield* Clock.currentTimeMillis
					const lease = encodePublishLease(
						Num.sum(dbNowMs, PUBLISH_LEASE_MS),
						SecureRandom.uuidV4Unsafe(),
					)
					// One publish at a time touches a page's edge copy: an older one finishing last would put
					// back what a newer one hid. The lease replaces the hash it read, so one caller wins it.
					const taken = isPublishLeaseHeld(publishedHash, dbNowMs)
						? []
						: yield* dbExecute((db) =>
								db.run(
									PG.update(StatusPages)
										.set({ publishedHash: lease })
										.where(($) => [
											$.id.eq(pageId),
											publishedHash === null
												? $.publishedHash.isNull()
												: $.publishedHash.eq(publishedHash),
										])
										.returning("id"),
								),
							)
					if (taken.length === 0) {
						yield* Effect.annotateCurrentSpan({ "maple.status_page.queued": true })
						return { pageId, revision, written: false, queued: true as const }
					}
					const result = yield* publishLeased(pageId, lease, publishedHash, nowMs).pipe(
						// Interrupted, a write may still be in flight: the lease stays until it expires.
						Effect.tapCause((cause) =>
							Cause.hasInterrupts(cause)
								? Effect.void
								: requeue(
										pageId,
										lease,
										nowMs,
										Option.getOrNull(
											Option.map(
												Option.filter(
													Cause.findErrorOption(cause),
													Schema.is(StatusPageStoreError),
												),
												(error) => error.message,
											),
										),
									).pipe(
										Effect.ignore({
											log: "Warn",
											message: "Failed to requeue a failed status page publish",
										}),
									),
						),
						Effect.timeoutOrElse({
							duration: PUBLISH_TIMEOUT_MS,
							orElse: () =>
								Effect.fail(
									new StatusPageStoreError({
										message: `Status page publish timed out for ${pageId}`,
										operation: "publish",
										key: pageId,
										cause: new Error("publish timed out"),
									}),
								),
						}),
					)
					yield* Effect.annotateCurrentSpan({
						"maple.status_page.revision": result.revision,
						"maple.status_page.written": result.written,
					})
					return result
				},
			)

			/**
			 * Takes an internal page off the edge: its address route while it still names the page, and its
			 * snapshot. Both leave a tombstone in R2, so the status Worker answers "not found" from R2
			 * when KV fails instead of serving a copy it cached while the page was public. The next
			 * publish or the page's delete replaces or removes them.
			 */
			const unpublish = Effect.fn("StatusPagePublisher.unpublish")(function* (
				pageId: StatusPageId,
				address: string,
			) {
				const routedTo = yield* store.readSlugRoute(address)
				if (routedTo === pageId) yield* store.retireSlugRoute(address)
				yield* store.retireSnapshot(pageId)
			})

			const cleanSlugRoutes = (row: Pick<StatusPageCleanupRow, "orgId" | "pageId" | "slug">) =>
				Effect.gen(function* () {
					if (row.slug === null) return
					const slug = row.slug
					const owners = yield* dbExecute((db) =>
						db.run(
							PG.from(StatusPages)
								.select(($) => ({ id: $.id }))
								.where(($) => [$.orgId.eq(row.orgId), $.slug.eq(slug)])
								.limit(1),
						),
					)
					const address = yield* statusPageAddress(row.orgId, slug)
					const routedTo = yield* store.readSlugRoute(address)
					const slugIsOurs = owners.length === 0 && (routedTo === null || routedTo === row.pageId)
					if (slugIsOurs) yield* store.deleteRoutes({ address, hostnames: [] })
					// The bare-slug route of a page published before slugs were per org; nothing writes those now.
					const legacyTo = yield* store.readSlugRoute(slug)
					if (legacyTo === row.pageId) yield* store.deleteRoutes({ address: slug, hostnames: [] })
				})

			const cleanHostRoute = (pageId: StatusPageId, hostname: string) =>
				Effect.gen(function* () {
					const [claimed] = yield* dbExecute((db) =>
						db.run(
							PG.from(StatusPageCustomDomains)
								.select(($) => ({ pageId: $.pageId }))
								.where(($) => [$.hostname.eq(hostname)])
								.limit(1),
						),
					)
					// A route at the page claiming the hostname stays, even when that is the removed page
					// itself (removed and added back before this drained); one still at a page that let the
					// hostname go is dropped, so it never serves on a hostname another page is claiming.
					const routedTo = yield* store.readHostRoute(hostname)
					if (routedTo !== claimed?.pageId && (routedTo === null || routedTo === pageId)) {
						yield* store.deleteHostRoute(hostname)
					}
				})

			const isPageAlive = (pageId: StatusPageId) =>
				dbExecute((db) =>
					db.run(
						PG.from(StatusPages)
							.select(($) => ({ id: $.id }))
							.where(($) => [$.id.eq(pageId)])
							.limit(1),
					),
				).pipe(Effect.map((rows) => rows.length > 0))

			/**
			 * Removes edge snapshot and KV routes only (no Cloudflare API calls, so no
			 * `CustomHostnamesApiError` in the error channel). Used when rolling back a
			 * mid-publish delete.
			 */
			const cleanEdgeSnapshot = (
				row: Pick<StatusPageCleanupRow, "orgId" | "pageId" | "slug" | "deleteSnapshot" | "hostname">,
			) =>
				Effect.gen(function* () {
					const alive = yield* isPageAlive(row.pageId)
					yield* cleanSlugRoutes(row)
					if (row.hostname !== null) yield* cleanHostRoute(row.pageId, row.hostname)
					if (row.deleteSnapshot && !alive) yield* store.deletePage(row.pageId)
				})

			/**
			 * Removes one cleanup row's edge data and Cloudflare custom hostname/route resources; a
			 * slug or hostname another live page now uses is left alone. A page that still exists keeps
			 * its snapshot: its delete never committed (an org purge that failed later on). Returns
			 * false when another worker still holds an active Cloudflare delete lease.
			 */
			const cleanEdgeCloudflare = (row: StatusPageCleanupRow, nowMs: number) =>
				Effect.gen(function* () {
					const alive = yield* isPageAlive(row.pageId)
					yield* cleanSlugRoutes(row)
					let completed = true
					if (row.hostname !== null) {
						completed = yield* cleanCustomDomain({ ...row, hostname: row.hostname }, nowMs)
					}
					if (row.deleteSnapshot && !alive) yield* store.deletePage(row.pageId)
					return completed
				})

			/**
			 * Takes a removed custom domain down: its Cloudflare route and hostname, then its edge route.
			 * A hostname a live page claims again keeps the Cloudflare pieces that page took over, and
			 * an edge route already at the claimer stays. Without Cloudflare configured here the edge
			 * route still goes. Returns false when another worker holds an active delete lease.
			 */
			const cleanCustomDomain = Effect.fn("StatusPagePublisher.cleanCustomDomain")(function* (
				row: {
					readonly id: string
					readonly pageId: StatusPageId
					readonly hostname: string
					readonly cloudflareHostnameId: string | null
					readonly cloudflareRouteId: string | null
				},
				nowMs: number,
			) {
				// Lock the cleanup row and stamp durable in-flight delete leases before calling
				// Cloudflare so concurrent `set()` cannot adopt them while teardown is in flight
				// and a crash/interrupt before deletion completes never loses the IDs.
				const cleanupId = row.id
				const leaseUntilMs = Num.sum(nowMs, CLEANUP_DELETE_LEASE_MS)
				const { routePlan, hostnamePlan } = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const [fresh] = yield* db.run(
								PG.from(StatusPageCleanups)
									.select(($) => ({
										cloudflareHostnameId: $.cloudflareHostnameId,
										cloudflareRouteId: $.cloudflareRouteId,
									}))
									.where(($) => [$.id.eq(cleanupId)])
									.limit(1)
									.forUpdate(),
							)
							if (fresh === undefined) {
								return { routePlan: NONE_PLAN, hostnamePlan: NONE_PLAN }
							}
							const [claimed] = yield* db.run(
								PG.from(StatusPageCustomDomains)
									.select(($) => ({
										cloudflareHostnameId: $.cloudflareHostnameId,
										cloudflareRouteId: $.cloudflareRouteId,
									}))
									.where(($) => [$.hostname.eq(row.hostname)])
									.limit(1),
							)
							const route = planCleanupColumn(
								fresh.cloudflareRouteId,
								claimed?.cloudflareRouteId ?? null,
								nowMs,
								leaseUntilMs,
							)
							const hostname = planCleanupColumn(
								fresh.cloudflareHostnameId,
								claimed?.cloudflareHostnameId ?? null,
								nowMs,
								leaseUntilMs,
							)
							if (
								route.action === "delete" ||
								route.action === "claimed" ||
								hostname.action === "delete" ||
								hostname.action === "claimed"
							) {
								const nextRouteId =
									route.action === "delete"
										? route.lease
										: route.action === "claimed"
											? null
											: fresh.cloudflareRouteId
								const nextHostnameId =
									hostname.action === "delete"
										? hostname.lease
										: hostname.action === "claimed"
											? null
											: fresh.cloudflareHostnameId
								yield* db.run(
									PG.update(StatusPageCleanups)
										.set({
											cloudflareRouteId: nextRouteId,
											cloudflareHostnameId: nextHostnameId,
										})
										.where(($) => [$.id.eq(cleanupId)]),
								)
							}
							return { routePlan: route, hostnamePlan: hostname }
						}),
					),
				)
				const stillPending = routePlan.action === "busy" || hostnamePlan.action === "busy"
				if (routePlan.action === "delete" || hostnamePlan.action === "delete") {
					const [routeResult, hostnameResult] = yield* Effect.all(
						[
							routePlan.action === "delete"
								? Effect.result(customHostnames.deleteRoute(routePlan.id))
								: Effect.succeed(Result.succeed(undefined)),
							hostnamePlan.action === "delete"
								? Effect.result(customHostnames.deleteHostname(hostnamePlan.id))
								: Effect.succeed(Result.succeed(undefined)),
						],
						{ concurrency: "unbounded" },
					)
					const routeError = Result.isFailure(routeResult) ? routeResult.failure : null
					const hostnameError = Result.isFailure(hostnameResult) ? hostnameResult.failure : null
					const routeApiError =
						routeError?._tag === "@maple/backend/status-pages/CustomHostnamesApiError"
							? routeError
							: null
					const hostnameApiError =
						hostnameError?._tag === "@maple/backend/status-pages/CustomHostnamesApiError"
							? hostnameError
							: null
					const nextRouteValue =
						routePlan.action === "delete"
							? routeError === null
								? null
								: encodeCleanupDeleteLease(routePlan.id, 0)
							: undefined
					const nextHostnameValue =
						hostnamePlan.action === "delete"
							? hostnameError === null
								? null
								: encodeCleanupDeleteLease(hostnamePlan.id, 0)
							: undefined
					const persistPostDelete = dbExecute((db) =>
						db.run(
							PG.update(StatusPageCleanups)
								.set(
									nextRouteValue !== undefined && nextHostnameValue !== undefined
										? {
												cloudflareRouteId: nextRouteValue,
												cloudflareHostnameId: nextHostnameValue,
											}
										: nextRouteValue !== undefined
											? { cloudflareRouteId: nextRouteValue }
											: { cloudflareHostnameId: nextHostnameValue ?? null },
								)
								.where(($) => [$.id.eq(cleanupId)]),
						),
					)
					const firstApiError = routeApiError ?? hostnameApiError
					if (firstApiError !== null) {
						yield* persistPostDelete.pipe(
							Effect.ignore({
								log: "Warn",
								message: "Failed to persist Cloudflare cleanup delete lease",
							}),
						)
						return yield* firstApiError
					}
					yield* persistPostDelete
					const notConfigured =
						routeError?._tag ===
							"@maple/backend/status-pages/CustomHostnamesNotConfiguredError" ||
						hostnameError?._tag ===
							"@maple/backend/status-pages/CustomHostnamesNotConfiguredError"
					if (notConfigured) {
						yield* Effect.logWarning(
							"Custom domain left at Cloudflare: custom domains are not configured",
						).pipe(Effect.annotateLogs({ "maple.status_page.custom_domain": row.hostname }))
					}
					if (stillPending) return false
					yield* cleanHostRoute(row.pageId, row.hostname)
					return !notConfigured
				}
				if (stillPending) return false
				yield* cleanHostRoute(row.pageId, row.hostname)
				return true
			})

			const cleanupFailed = (
				pageId: StatusPageId,
				error: StatusPageStoreError | CustomHostnamesApiError,
				key: string | null,
			) =>
				Effect.logWarning("Status page edge cleanup failed").pipe(
					Effect.annotateLogs({
						"maple.status_page.id": pageId,
						"maple.status_page.cleanup.operation": error.operation,
						"maple.status_page.cleanup.key": key,
						"error.type": error._tag,
						"error.message": error.message,
					}),
					Effect.as("failed" as const),
				)

			/** Oldest first; a row goes only once its edge deletes succeeded. */
			const drainCleanups = (nowMs: number) =>
				Effect.gen(function* () {
					const rows = yield* dbExecute((db) =>
						db.run(
							PG.from(StatusPageCleanups)
								.select()
								.orderBy(["createdAt", "asc"], ["id", "asc"])
								.limit(STATUS_PAGE_CLEANUP_BATCH),
						),
					)
					// In order: a rename's slug cleanup lands before a later delete of the same page.
					const outcomes = yield* Effect.forEach(rows, (row) =>
						cleanEdgeCloudflare(row, nowMs).pipe(
							Effect.flatMap((completed) =>
								completed
									? dbExecute((db) =>
											db.run(
												PG.deleteFrom(StatusPageCleanups).where(($) => [
													$.id.eq(row.id),
												]),
											),
										).pipe(Effect.as("cleaned" as const))
									: Effect.succeed("pending" as const),
							),
							Effect.catchTags({
								"@maple/backend/status-pages/StatusPageStoreError": (error) =>
									cleanupFailed(row.pageId, error, error.key),
								"@maple/backend/status-pages/CustomHostnamesApiError": (error) =>
									cleanupFailed(row.pageId, error, row.hostname),
							}),
						),
					)
					return {
						cleaned: Arr.filter(outcomes, (outcome) => outcome === "cleaned").length,
						cleanupsFailed: Arr.filter(outcomes, (outcome) => outcome === "failed").length,
					}
				})

			const heartbeat = Effect.fn("StatusPagePublisher.heartbeat")(function* (nowMs: number) {
				const probesSeenAt = yield* builder.probesSeenAt(nowMs)
				yield* store.putHeartbeat({ at: nowMs, probesSeenAt })
			})

			const sweep = Effect.fn("StatusPagePublisher.sweep")(function* (nowMs: number) {
				const cleanups = yield* drainCleanups(nowMs)
				const staleBefore = Num.subtract(nowMs, STATUS_PAGE_REPUBLISH_AFTER_MS)
				// Longest-waiting attempt first (never-attempted before all), so failing pages can't starve the rest.
				const due = yield* dbExecute((db) =>
					db.run(
						PG.from(StatusPages)
							.select(($) => ({ id: $.id }))
							.where(($) => [
								$.draft.eq(false),
								// An internal page has nothing at the edge to refresh, only a change to take down.
								PG.or(
									$.revision.gt($.publishedRevision),
									// A publish that never finished: its worker died, or it is still running.
									PG.sql.cond`${$.publishedHash} LIKE ${`${PUBLISH_LEASE_PREFIX}%`}`,
									// A worker of the version before leases may have failed after writing a page hidden since.
									PG.and($.visibility.eq("internal"), $.lastPublishError.isNotNull()),
									PG.and(
										$.visibility.neq("internal"),
										PG.or($.publishedAt.isNull(), $.publishedAt.lt(staleBefore)),
									),
								),
							])
							.orderBy(($) => [
								[PG.asBoolean($.publishAttemptedAt.isNotNull()), "asc"],
								[$.publishAttemptedAt, "asc"],
								[$.id, "asc"],
							])
							.limit(STATUS_PAGE_SWEEP_BATCH),
					),
				)
				// Marked up front, so a page whose build fails still moves to the back of the queue.
				if (due.length > 0) {
					yield* dbExecute((db) =>
						db.run(
							PG.update(StatusPages)
								.set({ publishAttemptedAt: nowMs })
								.where(($) => [
									PG.inList(
										$.id,
										Arr.map(due, (row) => row.id),
									),
								]),
						),
					)
				}
				const outcomes = yield* Effect.forEach(
					due,
					({ id }) =>
						publish(id).pipe(
							Effect.map((result) =>
								result.queued === true
									? ("queued" as const)
									: result.written
										? ("written" as const)
										: ("unchanged" as const),
							),
							Effect.catch((error) =>
								Effect.logWarning("Status page publish failed").pipe(
									Effect.annotateLogs({
										"maple.status_page.id": id,
										"error.type": error._tag,
										"error.message": error.message,
									}),
									Effect.as("failed" as const),
								),
							),
						),
					{ concurrency: SWEEP_CONCURRENCY },
				)
				const result: StatusPageSweepResult = {
					due: due.length,
					written: Arr.filter(outcomes, (o) => o === "written").length,
					unchanged: Arr.filter(outcomes, (o) => o === "unchanged").length,
					queued: Arr.filter(outcomes, (o) => o === "queued").length,
					failed: Arr.filter(outcomes, (o) => o === "failed").length,
					...cleanups,
				}
				// Only after a sweep that reached the database; a store failure here is logged.
				yield* heartbeat(nowMs).pipe(
					Effect.catchTag("@maple/backend/status-pages/StatusPageStoreError", (error) =>
						Effect.logWarning("Status page heartbeat write failed").pipe(
							Effect.annotateLogs({ "error.message": error.message }),
						),
					),
				)
				yield* Effect.annotateCurrentSpan({
					"maple.status_page.due_count": result.due,
					"maple.status_page.written_count": result.written,
					"maple.status_page.queued_count": result.queued,
					"maple.status_page.failed_count": result.failed,
					"maple.status_page.cleaned_count": result.cleaned,
				})
				return result
			})

			return { publish, sweep, heartbeat }
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(Layer.mergeAll(StatusPageSnapshotBuilder.layer, CloudflareCustomHostnames.layer)),
	)
}
