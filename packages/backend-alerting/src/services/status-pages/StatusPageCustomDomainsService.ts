import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	StatusPageCleanups,
	StatusPageCustomDomains,
	StatusPages,
	type StatusPageCustomDomainRow,
} from "@maple/db/tables"
import {
	StatusPageCustomDomainNotFoundError,
	StatusPageCustomDomainsUnavailableError,
	StatusPageCustomDomainTakenError,
	StatusPageNotFoundError,
	StatusPagePersistenceError,
	StatusPageValidationError,
} from "@maple/domain/http"
import {
	customDomainIssue,
	normalizeCustomDomain,
	type StatusPageCustomDomainDnsRecord,
} from "@maple/domain/status-page"
import type { OrgId, StatusPageCustomDomainStatus, StatusPageId } from "@maple/primitives"
import { Number as Num, Clock, Context, Effect, Layer, Option, Array as Arr } from "effect"
import { Database, type DatabaseError } from "@maple/backend-platform/DatabaseLive"
import { AlertingClusterWake } from "@maple/backend-platform/cluster-wake"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { DnsTxtResolver } from "@maple/backend-platform/DnsTxtResolver"
import { postgresSqlState } from "@maple/backend-platform/postgres-errors"
import {
	CloudflareCustomHostnames,
	type CustomHostnameState,
	type CustomHostnamesError,
} from "./CloudflareCustomHostnames"
import { isCleanupDeleting, parseCleanupCloudflareId } from "./cleanup-delete-lease"
import {
	customDomainOwnershipRecord,
	fitsOwnershipRecord,
	type CustomDomainClaim,
} from "./custom-domain-ownership"
import { bumpPage, queueCustomDomainRemoval } from "./outbox"

// A status page's custom domain through its Cloudflare for SaaS lifecycle: added as a row that
// waits for its ownership TXT record, created at Cloudflare once that record is found, polled by
// the alerting tick or "Check now" until active, then routed by the publisher. Removing or
// replacing it queues the old one's teardown on the cleanup queue the publisher drains.

/** Domains one poll checks at most; the rest wait for the next minute. */
export const CUSTOM_DOMAIN_POLL_BATCH = 20
/** A new domain is checked every minute for its first hour, when the customer is setting DNS up. */
const FRESH_FOR_MS = Num.multiply(60, 60_000)
const FRESH_INTERVAL_MS = 60_000
/** After that, a pending domain is checked every ten minutes. */
const PENDING_INTERVAL_MS = Num.multiply(10, 60_000)
/** Active and failed domains are re-checked a few times a day, to notice a moved or expired one. */
const SETTLED_INTERVAL_MS = Num.multiply(Num.multiply(6, 60), 60_000)
/** A domain that never went live is dropped after a week, so stale claims do not pile up. */
const CLAIM_EXPIRES_MS = Num.multiply(Num.multiply(Num.multiply(7, 24), 60), 60_000)
const POLL_CONCURRENCY = 4

/** The custom domain section of a page: whether this deployment offers them, and the page's one. */
export interface StatusPageCustomDomainView {
	readonly pageId: StatusPageId
	readonly available: boolean
	readonly cnameTarget: string | null
	readonly domain: StatusPageCustomDomainRow | null
}

export interface StatusPageCustomDomainPollResult {
	readonly checked: number
	readonly activated: number
	readonly failed: number
	/** Checks that failed before recording anything (the database); tried again next time. */
	readonly errored: number
	/** Domains dropped for never going live within a week. */
	readonly expired: number
}

type DomainError =
	| StatusPageNotFoundError
	| StatusPageValidationError
	| StatusPageCustomDomainTakenError
	| StatusPageCustomDomainsUnavailableError
	| StatusPagePersistenceError

export interface StatusPageCustomDomainsServiceApi {
	readonly get: (
		orgId: OrgId,
		pageId: StatusPageId,
	) => Effect.Effect<StatusPageCustomDomainView, StatusPageNotFoundError | StatusPagePersistenceError>
	/** Sets the page's domain, replacing a different one; setting the same hostname again changes nothing. */
	readonly set: (
		orgId: OrgId,
		pageId: StatusPageId,
		hostname: string,
	) => Effect.Effect<StatusPageCustomDomainView, DomainError>
	readonly remove: (
		orgId: OrgId,
		pageId: StatusPageId,
	) => Effect.Effect<
		StatusPageCustomDomainView,
		StatusPageNotFoundError | StatusPageCustomDomainNotFoundError | StatusPagePersistenceError
	>
	/** Asks Cloudflare again now (and to retry validation when it is not active yet). */
	readonly check: (
		orgId: OrgId,
		pageId: StatusPageId,
	) => Effect.Effect<
		StatusPageCustomDomainView,
		| StatusPageNotFoundError
		| StatusPageCustomDomainNotFoundError
		| StatusPageCustomDomainsUnavailableError
		| StatusPagePersistenceError
	>
	/** Checks domains whose next check is due, and drops claims that never went live. A failing one is skipped. */
	readonly poll: (
		nowMs: number,
	) => Effect.Effect<StatusPageCustomDomainPollResult, StatusPagePersistenceError>
	/**
	 * Single-domain check for the Effect Cluster `CustomDomainEntity`.
	 * Expires claims past 7 days, refreshes DNS/Cloudflare state, and returns the exact next wake
	 * epoch ms (or `null` when the domain was removed, replaced, or expired).
	 */
	readonly pollOne: (
		orgId: OrgId,
		pageId: StatusPageId,
		hostname: string,
		options?: { readonly revalidate?: boolean },
	) => Effect.Effect<{ readonly nextAtMs: number | null }, StatusPagePersistenceError>
}

/** Cloudflare hostname statuses that mean the hostname will not come up without someone acting. */
const FAILED_HOSTNAME_STATUSES: ReadonlySet<string> = new Set([
	"blocked",
	"pending_blocked",
	"moved",
	"deleted",
	"pending_deletion",
	"test_failed",
	"test_blocked",
])
const ACTIVE_HOSTNAME_STATUSES: ReadonlySet<string> = new Set(["active", "active_redeploying"])
/** A certificate in these states serves; `pending_expiration` is a renewal under way. */
const ACTIVE_SSL_STATUSES: ReadonlySet<string> = new Set(["active", "pending_expiration"])
const FAILED_SSL_STATUSES: ReadonlySet<string> = new Set([
	"initializing_timed_out",
	"validation_timed_out",
	"issuance_timed_out",
	"deployment_timed_out",
	"deletion_timed_out",
	"expired",
	"deleted",
	"inactive",
	"deactivating",
])

const HOSTNAME_STATUS_MESSAGE = new Map([
	["moved", "The hostname no longer points at Maple. Check its CNAME record."],
	["blocked", "Cloudflare blocked this hostname."],
	["pending_blocked", "Cloudflare blocked this hostname."],
	["deleted", "The hostname was removed at Cloudflare. Remove the domain and add it again."],
	["pending_deletion", "The hostname was removed at Cloudflare. Remove the domain and add it again."],
])

export interface CustomDomainProgress {
	readonly status: StatusPageCustomDomainStatus
	readonly dnsRecords: ReadonlyArray<StatusPageCustomDomainDnsRecord>
	readonly error: string | null
}

/** Where a check leaves a domain: its progress and the Cloudflare pieces it holds. */
interface CheckedDomain extends CustomDomainProgress {
	readonly hostnameId: string | null
	readonly routeId: string | null
}

/**
 * True for a claim that has to prove ownership before anything is created for it: nothing at
 * Cloudflare yet and never live. A domain already there was added before the rule and is left alone.
 */
const awaitsOwnership = (domain: Pick<StatusPageCustomDomainRow, "cloudflareHostnameId" | "status">) =>
	domain.cloudflareHostnameId === null && domain.status !== "active"

const OWNERSHIP_NOT_FOUND =
	"Maple did not find the ownership TXT record yet. DNS changes can take a few minutes to appear."
const OWNERSHIP_LOOKUP_FAILED = "Maple could not look up the ownership TXT record. It tries again shortly."

/** The CNAME every domain needs: the hostname, pointing at Maple's custom domain target. */
const routingRecord = (hostname: string, cnameTarget: string): StatusPageCustomDomainDnsRecord => ({
	type: "CNAME",
	name: hostname,
	value: cnameTarget,
	purpose: "routing",
})

/**
 * Where a domain stands from what Cloudflare says, and the DNS records to show: the CNAME always,
 * the ownership TXT until the hostname is verified, certificate TXTs while one is asked for. Once
 * active a domain stays active through a pending re-check; only a failure takes it down.
 */
export const customDomainProgress = (input: {
	readonly hostname: string
	readonly cnameTarget: string
	readonly previous: StatusPageCustomDomainStatus
	readonly state: CustomHostnameState
}): CustomDomainProgress => {
	const { state } = input
	const hostnameActive = ACTIVE_HOSTNAME_STATUSES.has(state.status)
	const sslActive = state.sslStatus !== null && ACTIVE_SSL_STATUSES.has(state.sslStatus)
	const records: Array<StatusPageCustomDomainDnsRecord> = [routingRecord(input.hostname, input.cnameTarget)]
	if (!hostnameActive && state.ownership !== null)
		records.push({ type: "TXT", ...state.ownership, purpose: "ownership" })
	if (!sslActive)
		for (const record of state.validationRecords)
			if (record.txtName !== null && record.txtValue !== null)
				records.push({
					type: "TXT",
					name: record.txtName,
					value: record.txtValue,
					purpose: "certificate",
				})
	const reported = state.errors[0] ?? null
	if (FAILED_HOSTNAME_STATUSES.has(state.status))
		return {
			status: "failed",
			dnsRecords: records,
			error:
				HOSTNAME_STATUS_MESSAGE.get(state.status) ??
				reported ??
				`Cloudflare reports ${state.status}.`,
		}
	if (state.sslStatus !== null && FAILED_SSL_STATUSES.has(state.sslStatus))
		return {
			status: "failed",
			dnsRecords: records,
			error:
				reported ??
				"The certificate was not issued in time. Check the CNAME record, then Check now to try again.",
		}
	if (hostnameActive && sslActive) return { status: "active", dnsRecords: records, error: null }
	const status = input.previous === "active" ? "active" : hostnameActive ? "pending_ssl" : "pending_dns"
	return { status, dnsRecords: records, error: reported }
}

const toPersistenceError = (error: unknown) =>
	new StatusPagePersistenceError({
		message: error instanceof Error ? error.message : "Custom domain persistence failed",
		cause: error,
	})

const unavailable = () =>
	new StatusPageCustomDomainsUnavailableError({
		message: "Custom domains are not configured on this deployment",
	})

export class StatusPageCustomDomainsService extends Context.Service<
	StatusPageCustomDomainsService,
	StatusPageCustomDomainsServiceApi
>()("@maple/backend/services/status-pages/StatusPageCustomDomainsService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const cloudflare = yield* CloudflareCustomHostnames
		const dns = yield* DnsTxtResolver
		const dbExecute = makeDbExecute(database, "StatusPageCustomDomainsService", toPersistenceError)
		const cnameTarget = Option.getOrNull(cloudflare.cnameTarget)

		const findPage = (db: MapleDb, orgId: OrgId, pageId: StatusPageId) =>
			db
				.run(
					PG.from(StatusPages)
						.select(($) => ({ id: $.id, visibility: $.visibility }))
						.where(($) => [$.orgId.eq(orgId), $.id.eq(pageId)])
						.limit(1)
						.forUpdate(),
				)
				.pipe(
					Effect.flatMap(([row]) =>
						row === undefined
							? Effect.fail(
									new StatusPageNotFoundError({ pageId, message: "Status page not found" }),
								)
							: Effect.succeed(row),
					),
				)

		const readDomain = (db: MapleDb, pageId: StatusPageId) =>
			db
				.run(
					PG.from(StatusPageCustomDomains)
						.select()
						.where(($) => [$.pageId.eq(pageId)])
						.limit(1),
				)
				.pipe(Effect.map(([row]) => row ?? null))

		/** Queues the domain's teardown and deletes it; a page it served goes back to its Maple address. */
		const dropDomain = (db: MapleDb, domain: StatusPageCustomDomainRow) =>
			Effect.gen(function* () {
				// The publisher takes it down at Cloudflare and at the edge on its next sweep.
				yield* queueCustomDomainRemoval(db, domain.orgId, domain.pageId, domain)
				yield* db.run(
					PG.deleteFrom(StatusPageCustomDomains).where(($) => [$.pageId.eq(domain.pageId)]),
				)
				if (domain.status === "active") yield* bumpPage(db, domain.orgId, domain.pageId)
			})

		const view = (
			pageId: StatusPageId,
			domain: StatusPageCustomDomainRow | null,
		): StatusPageCustomDomainView => ({
			pageId,
			available: cnameTarget !== null,
			cnameTarget,
			domain,
		})

		const load = (orgId: OrgId, pageId: StatusPageId) =>
			dbExecute((db) => findPage(db, orgId, pageId).pipe(Effect.andThen(readDomain(db, pageId))))

		/**
		 * Whether the claim's ownership record is published. A failed lookup is not a proof: it is
		 * reported as the reason, and the next check asks again.
		 */
		const lookUpOwnership = (claim: CustomDomainClaim) => {
			const record = customDomainOwnershipRecord(claim)
			return dns.lookupTxt(record.name).pipe(
				Effect.map((values) =>
					Arr.contains(values, record.value)
						? { record, proven: true, error: null }
						: { record, proven: false, error: OWNERSHIP_NOT_FOUND },
				),
				Effect.catchTag("@maple/backend/platform/DnsLookupError", (error) =>
					Effect.logWarning("Custom domain ownership lookup failed").pipe(
						Effect.annotateLogs({
							"maple.status_page.id": claim.pageId,
							"error.type": error._tag,
							"error.message": error.message,
						}),
						Effect.as({ record, proven: false, error: OWNERSHIP_LOOKUP_FAILED }),
					),
				),
			)
		}

		/**
		 * Takes over the Cloudflare hostname and route of this organization's own removal of this
		 * hostname still queued, so removing a domain and adding it back does not race its own
		 * teardown. Another organization's queued removal is never taken over.
		 */
		const adoptQueued = (row: StatusPageCustomDomainRow) =>
			dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						const queuedRows = yield* db.run(
							PG.from(StatusPageCleanups)
								.select(($) => ({
									id: $.id,
									cloudflareHostnameId: $.cloudflareHostnameId,
									cloudflareRouteId: $.cloudflareRouteId,
								}))
								.where(($) => [
									$.orgId.eq(row.orgId),
									$.hostname.eq(row.hostname),
									$.cloudflareHostnameId.isNotNull(),
								])
								.forUpdate(),
						)
						const queued = Arr.findFirst(
							queuedRows,
							(candidate) => !isCleanupDeleting(candidate.cloudflareHostnameId),
						)
						if (Option.isNone(queued)) return row
						const adoptRouteId = isCleanupDeleting(queued.value.cloudflareRouteId)
							? null
							: queued.value.cloudflareRouteId
						yield* db.run(
							PG.update(StatusPageCleanups)
								.set({
									cloudflareHostnameId: null,
									...(adoptRouteId === null ? undefined : { cloudflareRouteId: null }),
								})
								.where(($) => [$.id.eq(queued.value.id)]),
						)
						const [adopted] = yield* db.run(
							PG.update(StatusPageCustomDomains)
								.set({
									cloudflareHostnameId: queued.value.cloudflareHostnameId,
									cloudflareRouteId: adoptRouteId,
								})
								.where(($) => [$.pageId.eq(row.pageId), $.hostname.eq(row.hostname)])
								.returning(),
						)
						return adopted ?? row
					}),
				),
			)

		/**
		 * Looks for the ownership record of a claim with nothing at Cloudflare yet (unless
		 * `ownershipProven` says it was just found), then creates what is missing at Cloudflare, reads
		 * the hostname (asking it to validate again when `revalidate`), and records where the domain
		 * stands. A Cloudflare failure is recorded on the row as its last error, never raised: the next
		 * check tries again.
		 */
		const refresh = Effect.fn("StatusPageCustomDomainsService.refresh")(function* (
			row: StatusPageCustomDomainRow,
			options: { readonly revalidate: boolean; readonly ownershipProven?: boolean },
		) {
			yield* Effect.annotateCurrentSpan({ "maple.status_page.id": row.pageId })
			const nowMs = yield* Clock.currentTimeMillis
			const target = cnameTarget ?? row.hostname
			const current = row.cloudflareHostnameId === null ? yield* adoptQueued(row) : row
			const recordUnreachable = (error: CustomHostnamesError) =>
				Effect.logWarning("Custom domain check failed").pipe(
					Effect.annotateLogs({
						"maple.status_page.id": current.pageId,
						"error.type": error._tag,
						"error.message": error.message,
						...(error._tag === "@maple/backend/status-pages/CustomHostnamesApiError"
							? {
									"maple.cloudflare.operation": error.operation,
									...Option.match(Option.fromUndefinedOr(error.status), {
										onNone: () => undefined,
										onSome: (status) => ({ "http.response.status_code": status }),
									}),
									...Option.match(Option.fromUndefinedOr(error.detail), {
										onNone: () => undefined,
										onSome: (detail) => ({ "maple.cloudflare.error_detail": detail }),
									}),
								}
							: undefined),
					}),
					Effect.andThen(
						Effect.annotateCurrentSpan({ "maple.status_page.custom_domain_error": error._tag }),
					),
					Effect.as({
						hostnameId: current.cloudflareHostnameId,
						routeId: current.cloudflareRouteId,
						status: current.status,
						dnsRecords:
							current.dnsRecords.length === 0
								? [routingRecord(current.hostname, target)]
								: current.dnsRecords,
						error: "Maple could not reach Cloudflare to check this domain. It tries again shortly.",
					}),
				)
			// Nothing is created at Cloudflare for a claim until its ownership record is published.
			const proof =
				awaitsOwnership(current) && options.ownershipProven !== true
					? yield* lookUpOwnership(current)
					: null
			const unproven: CheckedDomain | null =
				proof === null || proof.proven
					? null
					: {
							hostnameId: null,
							routeId: current.cloudflareRouteId,
							status: "pending_dns",
							dnsRecords: [routingRecord(current.hostname, target), proof.record],
							// A claim just added has had no time to publish the record: nothing to report yet.
							error:
								current.lastCheckedAt === null && proof.error === OWNERSHIP_NOT_FOUND
									? null
									: proof.error,
						}
			const progress = yield* Effect.gen(function* () {
				if (unproven !== null) return unproven
				let hostnameId = current.cloudflareHostnameId
				let routeId = current.cloudflareRouteId
				let state: CustomHostnameState | null = null
				if (hostnameId !== null) {
					const read = yield* options.revalidate && current.status !== "active"
						? cloudflare.revalidateHostname(hostnameId)
						: cloudflare.getHostname(hostnameId)
					// Removed at Cloudflare (or by a teardown we raced): start over with a new one.
					if (Option.isNone(read)) {
						hostnameId = null
						routeId = null
					} else state = read.value
				}
				if (state === null) {
					const createdOrFound = yield* cloudflare.createHostname(current.hostname).pipe(
						// The zone has it already: a concurrent check, or an earlier one that never
						// recorded its id, created it. Ours unless another stage routes it or a
						// teardown sweep is actively deleting that exact hostname id.
						Effect.catchTag(
							"@maple/backend/status-pages/CustomHostnameConflictError",
							(conflict) =>
								Effect.gen(function* () {
									const found = yield* cloudflare.findHostname(current.hostname)
									if (Option.isNone(found)) return yield* conflict
									const cleanups = yield* dbExecute((db) =>
										db.run(
											PG.from(StatusPageCleanups)
												.select("cloudflareHostnameId")
												.where(($) => [
													$.hostname.eq(current.hostname),
													$.cloudflareHostnameId.isNotNull(),
												]),
										),
									)
									const deletingFound = Arr.some(cleanups, (row) => {
										if (row.cloudflareHostnameId === null) return false
										const parsed = parseCleanupCloudflareId(row.cloudflareHostnameId)
										return parsed._tag === "deleting" && parsed.id === found.value.id
									})
									return deletingFound ? null : found.value
								}),
						),
					)
					if (createdOrFound === null) {
						return {
							hostnameId: null,
							routeId: current.cloudflareRouteId,
							status: current.status,
							dnsRecords: current.dnsRecords,
							error: "Previous Cloudflare custom hostname teardown is still in progress; retrying shortly.",
						}
					}
					state = createdOrFound
					hostnameId = state.id
				}
				if (routeId === null) routeId = yield* cloudflare.createRoute(current.hostname)
				return {
					hostnameId,
					routeId,
					...customDomainProgress({
						hostname: current.hostname,
						cnameTarget: target,
						previous: current.status,
						state,
					}),
				}
			}).pipe(
				Effect.catchTags({
					"@maple/backend/status-pages/CustomHostnameConflictError": () =>
						Effect.succeed({
							hostnameId: null,
							routeId: current.cloudflareRouteId,
							status: "failed" as const,
							dnsRecords: [routingRecord(current.hostname, target)],
							error: "This hostname is already set up with Cloudflare for another service. Remove it there, then Check now.",
						}),
					"@maple/backend/status-pages/CustomHostnamesNotConfiguredError": recordUnreachable,
					"@maple/backend/status-pages/CustomHostnamesApiError": recordUnreachable,
				}),
			)
			const activated = progress.status === "active" && current.status !== "active"
			const changedServing = (progress.status === "active") !== (current.status === "active")
			const saved = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						// Only over the row this check started from: a concurrent check may have saved
						// other Cloudflare ids meanwhile, and the page may have dropped or replaced it.
						const [updated] = yield* db.run(
							PG.update(StatusPageCustomDomains)
								.set({
									status: progress.status,
									cloudflareHostnameId: progress.hostnameId,
									cloudflareRouteId: progress.routeId,
									dnsRecords: progress.dnsRecords,
									lastError: progress.error,
									lastCheckedAt: nowMs,
									...(activated && current.activatedAt === null
										? { activatedAt: nowMs }
										: undefined),
									updatedAt: nowMs,
								})
								.where(($) => [
									$.pageId.eq(current.pageId),
									$.hostname.eq(current.hostname),
									current.cloudflareHostnameId === null
										? $.cloudflareHostnameId.isNull()
										: $.cloudflareHostnameId.eq(current.cloudflareHostnameId),
									current.cloudflareRouteId === null
										? $.cloudflareRouteId.isNull()
										: $.cloudflareRouteId.eq(current.cloudflareRouteId),
								])
								.returning(),
						)
						if (updated === undefined) {
							// What we created at Cloudflare that the row (if still there) does not hold goes.
							const [now] = yield* db.run(
								PG.from(StatusPageCustomDomains)
									.select()
									.where(($) => [
										$.pageId.eq(current.pageId),
										$.hostname.eq(current.hostname),
									])
									.limit(1),
							)
							const orphaned = (id: string | null, had: string | null, held: string | null) =>
								id === had || id === held ? null : id
							const created = {
								hostname: current.hostname,
								cloudflareHostnameId: orphaned(
									progress.hostnameId,
									current.cloudflareHostnameId,
									now?.cloudflareHostnameId ?? null,
								),
								cloudflareRouteId: orphaned(
									progress.routeId,
									current.cloudflareRouteId,
									now?.cloudflareRouteId ?? null,
								),
							}
							if (created.cloudflareHostnameId !== null || created.cloudflareRouteId !== null)
								yield* queueCustomDomainRemoval(db, current.orgId, current.pageId, created)
							return now ?? null
						}
						// The page's canonical address and edge route follow the domain going live or down.
						if (changedServing) yield* bumpPage(db, current.orgId, current.pageId)
						return updated
					}),
				),
			)
			return { row: saved, activated, failed: progress.status === "failed" }
		})

		/** Drops domains that never went live within a week of being added. */
		const expireClaims = (nowMs: number) =>
			dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						const expired = yield* db.run(
							PG.from(StatusPageCustomDomains)
								.select()
								.where(($) => [
									$.activatedAt.isNull(),
									$.createdAt.lte(Num.subtract(nowMs, CLAIM_EXPIRES_MS)),
								])
								.limit(CUSTOM_DOMAIN_POLL_BATCH)
								.forUpdate(),
						)
						yield* Effect.forEach(expired, (domain) => dropDomain(db, domain), { discard: true })
						return expired.length
					}),
				),
			)

		const get = Effect.fn("StatusPageCustomDomainsService.get")(function* (
			orgId: OrgId,
			pageId: StatusPageId,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.id": pageId })
			const domain = yield* load(orgId, pageId)
			return view(pageId, domain)
		})

		const set = Effect.fn("StatusPageCustomDomainsService.set")(function* (
			orgId: OrgId,
			pageId: StatusPageId,
			raw: string,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.id": pageId })
			if (cnameTarget === null) return yield* unavailable()
			const hostname = normalizeCustomDomain(raw)
			const issue = customDomainIssue(hostname)
			if (issue !== null) return yield* new StatusPageValidationError({ message: issue })
			if (!fitsOwnershipRecord(hostname))
				return yield* new StatusPageValidationError({
					message: "This hostname is too long to verify. Use a shorter one.",
				})
			yield* Effect.annotateCurrentSpan({ "maple.status_page.custom_domain": hostname })
			const nowMs = yield* Clock.currentTimeMillis
			const ownership = customDomainOwnershipRecord({ orgId, pageId, hostname })
			const taken = () =>
				new StatusPageCustomDomainTakenError({
					hostname,
					message: `${hostname} is already used by another status page.`,
				})
			/**
			 * Claims the hostname for the page. One held by a claim that never proved ownership is
			 * `contested`: it gives way only when `ownershipProven` says this page's record is published.
			 */
			const claim = (ownershipProven: boolean) =>
				makeDbExecute(database, "StatusPageCustomDomainsService", (error: DatabaseError) =>
					postgresSqlState(error) === "23505" ? taken() : toPersistenceError(error),
				)((db) =>
					db.transaction(
						Effect.gen(function* () {
							const page = yield* findPage(db, orgId, pageId)
							// Locked with the page, so it cannot go internal while the domain is added.
							if (page.visibility === "internal")
								return yield* new StatusPageValidationError({
									message:
										"An internal page is served on no address, so it cannot have a custom domain. Make it public or password-protected first.",
								})
							const existing = yield* readDomain(db, pageId)
							if (existing?.hostname === hostname) return { contested: false, row: null }
							const [holder] = yield* db.run(
								PG.from(StatusPageCustomDomains)
									.select()
									.where(($) => [$.hostname.eq(hostname)])
									.limit(1)
									.forUpdate(),
							)
							if (holder !== undefined) {
								if (!awaitsOwnership(holder)) return yield* taken()
								if (!ownershipProven) return { contested: true, row: null }
								yield* dropDomain(db, holder)
							}
							if (existing !== null) yield* dropDomain(db, existing)
							// Adopt this organization's own still-queued Cloudflare teardown inside the claim
							// transaction so the new domain row is never visible with NULL Cloudflare IDs while
							// an adoptable cleanup exists for the publisher to race against.
							const queuedRows = yield* db.run(
								PG.from(StatusPageCleanups)
									.select(($) => ({
										id: $.id,
										cloudflareHostnameId: $.cloudflareHostnameId,
										cloudflareRouteId: $.cloudflareRouteId,
									}))
									.where(($) => [
										$.orgId.eq(orgId),
										$.hostname.eq(hostname),
										$.cloudflareHostnameId.isNotNull(),
									])
									.forUpdate(),
							)
							const queued = Arr.findFirst(
								queuedRows,
								(candidate) => !isCleanupDeleting(candidate.cloudflareHostnameId),
							)
							const adoptedHostnameId = Option.isSome(queued)
								? queued.value.cloudflareHostnameId
								: null
							const adoptedRouteId =
								Option.isSome(queued) && !isCleanupDeleting(queued.value.cloudflareRouteId)
									? queued.value.cloudflareRouteId
									: null
							if (Option.isSome(queued)) {
								yield* db.run(
									PG.update(StatusPageCleanups)
										.set({
											cloudflareHostnameId: null,
											...(adoptedRouteId === null
												? undefined
												: { cloudflareRouteId: null }),
										})
										.where(($) => [$.id.eq(queued.value.id)]),
								)
							}
							const [row] = yield* db.run(
								PG.insertInto(StatusPageCustomDomains)
									.values({
										pageId,
										orgId,
										hostname,
										status: "pending_dns",
										cloudflareHostnameId: adoptedHostnameId,
										cloudflareRouteId: adoptedRouteId,
										dnsRecords: [routingRecord(hostname, cnameTarget), ownership],
										lastError: null,
										lastCheckedAt: null,
										activatedAt: null,
										createdAt: nowMs,
										updatedAt: nowMs,
									})
									.returning(),
							)
							return { contested: false, row: row ?? null }
						}),
					),
				)
			const first = yield* claim(false)
			// The lookup runs between the two transactions, so no row stays locked while DNS answers.
			const proven = first.contested && (yield* lookUpOwnership({ orgId, pageId, hostname })).proven
			if (first.contested && !proven)
				return yield* new StatusPageCustomDomainTakenError({
					hostname,
					message: `${hostname} is held by another status page that has not proved it owns the domain. To claim it, add a TXT record named ${ownership.name} with the value ${ownership.value} at your DNS provider, then add the domain again.`,
				})
			const { row: inserted } = first.contested ? yield* claim(true) : first
			if (inserted === null) {
				const current = yield* load(orgId, pageId)
				return view(pageId, current)
			}
			const refreshed = yield* refresh(inserted, { revalidate: false, ownershipProven: proven })
			const finalRow = refreshed.row ?? (yield* load(orgId, pageId))
			if (finalRow !== null) {
				const alertingWake = yield* Effect.serviceOption(AlertingClusterWake)
				if (Option.isSome(alertingWake)) {
					const now = yield* Clock.currentTimeMillis
					yield* alertingWake.value.trigger({
						_tag: "CustomDomain",
						orgId,
						pageId,
						hostname: finalRow.hostname,
						dueAt: nextDomainCheckAt(finalRow, now),
					})
				}
			}
			return view(pageId, finalRow)
		})

		const remove = Effect.fn("StatusPageCustomDomainsService.remove")(function* (
			orgId: OrgId,
			pageId: StatusPageId,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.id": pageId })
			yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						yield* findPage(db, orgId, pageId)
						const existing = yield* readDomain(db, pageId)
						if (existing === null)
							return yield* new StatusPageCustomDomainNotFoundError({
								pageId,
								message: "This status page has no custom domain",
							})
						yield* dropDomain(db, existing)
					}),
				),
			)
			return view(pageId, null)
		})

		const check = Effect.fn("StatusPageCustomDomainsService.check")(function* (
			orgId: OrgId,
			pageId: StatusPageId,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.id": pageId })
			if (cnameTarget === null) return yield* unavailable()
			const existing = yield* load(orgId, pageId)
			if (existing === null)
				return yield* new StatusPageCustomDomainNotFoundError({
					pageId,
					message: "This status page has no custom domain",
				})
			const refreshed = yield* refresh(existing, { revalidate: true })
			const finalRow = refreshed.row ?? (yield* load(orgId, pageId))
			if (finalRow !== null) {
				const alertingWake = yield* Effect.serviceOption(AlertingClusterWake)
				if (Option.isSome(alertingWake)) {
					const now = yield* Clock.currentTimeMillis
					yield* alertingWake.value.trigger({
						_tag: "CustomDomain",
						orgId,
						pageId,
						hostname: finalRow.hostname,
						dueAt: nextDomainCheckAt(finalRow, now),
					})
				}
			}
			return view(pageId, finalRow)
		})

		const poll = Effect.fn("StatusPageCustomDomainsService.poll")(function* (nowMs: number) {
			if (cnameTarget === null) return { checked: 0, activated: 0, failed: 0, errored: 0, expired: 0 }
			const expired = yield* expireClaims(nowMs)
			// Due by status: never checked, settled after hours, pending every minute for its first
			// hour and every ten minutes after. Never-checked first, then the oldest check.
			const due = yield* dbExecute((db) =>
				db.run(
					PG.from(StatusPageCustomDomains)
						.select()
						.where(($) => [
							PG.or(
								$.lastCheckedAt.isNull(),
								$.lastCheckedAt.lte(Num.subtract(nowMs, SETTLED_INTERVAL_MS)),
								PG.and(
									$.status.in_("pending_dns", "pending_ssl"),
									PG.or(
										$.lastCheckedAt.lte(Num.subtract(nowMs, PENDING_INTERVAL_MS)),
										PG.and(
											$.createdAt.gt(Num.subtract(nowMs, FRESH_FOR_MS)),
											$.lastCheckedAt.lte(Num.subtract(nowMs, FRESH_INTERVAL_MS)),
										),
									),
								),
							),
						])
						.orderBy(($) => [
							[PG.asBoolean($.lastCheckedAt.isNotNull()), "asc"],
							[$.lastCheckedAt, "asc"],
							[$.pageId, "asc"],
						])
						.limit(CUSTOM_DOMAIN_POLL_BATCH),
				),
			)
			const outcomes = yield* Effect.forEach(
				due,
				(row) =>
					refresh(row, { revalidate: false }).pipe(
						Effect.map((outcome) => ({ ...outcome, ok: true })),
						Effect.catch((error) =>
							Effect.logWarning("Custom domain poll failed").pipe(
								Effect.annotateLogs({
									"maple.status_page.id": row.pageId,
									"error.type": error._tag,
									"error.message": error.message,
								}),
								Effect.as({ row: null, activated: false, failed: false, ok: false }),
							),
						),
					),
				{ concurrency: POLL_CONCURRENCY },
			)
			const result = {
				checked: Arr.filter(outcomes, (outcome) => outcome.ok).length,
				activated: Arr.filter(outcomes, (outcome) => outcome.activated).length,
				failed: Arr.filter(outcomes, (outcome) => outcome.failed).length,
				errored: Arr.filter(outcomes, (outcome) => !outcome.ok).length,
				expired,
			}
			yield* Effect.annotateCurrentSpan({
				"maple.status_page.custom_domains_checked": result.checked,
				"maple.status_page.custom_domains_activated": result.activated,
				"maple.status_page.custom_domains_errored": result.errored,
				"maple.status_page.custom_domains_expired": result.expired,
			})
			return result
		})

		const nextDomainCheckAt = (row: StatusPageCustomDomainRow, baseMs: number): number => {
			const normalNext =
				row.status === "pending_dns" || row.status === "pending_ssl"
					? Num.sum(
							baseMs,
							Num.subtract(baseMs, row.createdAt) < FRESH_FOR_MS
								? FRESH_INTERVAL_MS
								: PENDING_INTERVAL_MS,
						)
					: Num.sum(baseMs, SETTLED_INTERVAL_MS)
			return row.activatedAt === null
				? Num.min(normalNext, Num.sum(row.createdAt, CLAIM_EXPIRES_MS))
				: normalNext
		}

		const pollOne = Effect.fn("StatusPageCustomDomainsService.pollOne")(function* (
			orgId: OrgId,
			pageId: StatusPageId,
			hostname: string,
			options?: { readonly revalidate?: boolean },
		) {
			if (cnameTarget === null) return { nextAtMs: null }
			const nowMs = yield* Clock.currentTimeMillis
			const [current] = yield* dbExecute((db) =>
				db.run(
					PG.from(StatusPageCustomDomains)
						.select()
						.where(($) => [$.orgId.eq(orgId), $.pageId.eq(pageId), $.hostname.eq(hostname)])
						.limit(1),
				),
			)
			if (current === undefined) return { nextAtMs: null }
			if (current.activatedAt === null && Num.subtract(nowMs, current.createdAt) >= CLAIM_EXPIRES_MS) {
				// Re-read and lock inside the transaction so a concurrent activation or hostname
				// replacement is never deleted by a stale pre-transaction snapshot.
				const dropped = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const [locked] = yield* db.run(
								PG.from(StatusPageCustomDomains)
									.select()
									.where(($) => [
										$.orgId.eq(orgId),
										$.pageId.eq(pageId),
										$.hostname.eq(hostname),
										$.activatedAt.isNull(),
										$.createdAt.lte(Num.subtract(nowMs, CLAIM_EXPIRES_MS)),
									])
									.limit(1)
									.forUpdate(),
							)
							if (locked === undefined) return false
							yield* dropDomain(db, locked)
							return true
						}),
					),
				)
				if (dropped) return { nextAtMs: null }
				const [fresh] = yield* dbExecute((db) =>
					db.run(
						PG.from(StatusPageCustomDomains)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.pageId.eq(pageId), $.hostname.eq(hostname)])
							.limit(1),
					),
				)
				if (fresh === undefined) return { nextAtMs: null }
				const afterMs = yield* Clock.currentTimeMillis
				return { nextAtMs: nextDomainCheckAt(fresh, afterMs) }
			}
			if (options?.revalidate !== true && current.lastCheckedAt !== null) {
				const scheduledAt = nextDomainCheckAt(current, current.lastCheckedAt)
				if (scheduledAt > nowMs) {
					return { nextAtMs: scheduledAt }
				}
			}
			const outcome = yield* refresh(current, { revalidate: options?.revalidate === true })
			const updated = outcome.row
			if (updated === null) return { nextAtMs: null }
			const afterMs = yield* Clock.currentTimeMillis
			return { nextAtMs: nextDomainCheckAt(updated, afterMs) }
		})

		return { get, set, remove, check, poll, pollOne } satisfies StatusPageCustomDomainsServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(Layer.mergeAll(CloudflareCustomHostnames.layer, DnsTxtResolver.layer)),
	)
}

export type { CustomHostnamesError }
