// Supabase integration: binds the one Supabase organization a grant (SupabaseOAuthService) covers,
// owns its source, discovers its projects and keeps one managed scrape target per project. Discovery
// also lists each project's log drains; an opt-in drain sends OTLP logs to the ingest gateway as its
// own logs-only `maple_src_` token source.
import { randomUUID } from "node:crypto"
import {
	IntegrationsNotConnectedError,
	IntegrationsNotFoundError,
	IntegrationsPersistenceError,
	IntegrationsPlanRequiredError,
	IntegrationsUpstreamError,
	IntegrationsValidationError,
	type OrgId,
	SupabaseIntegrationStatus,
	type SupabaseLogDrainSummary,
	SupabaseOrganizationSummary,
	SupabaseProjectStatus,
	type SupabaseProjectUpdateRequest,
	type UserId,
} from "@maple/domain/http"
import { SupabaseConnectionId, SupabaseProjectId, type SupabaseProjectRef } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import { leaseClaimable, leaseStillOurs } from "./lease"
import { SupabaseConnections, SupabaseProjects, type SupabaseConnectionRow } from "@maple/db/tables"
import {
	Number as Num,
	Cause,
	Clock,
	Context,
	Duration,
	Effect,
	Layer,
	Option,
	Ref,
	Schema,
	String as Str,
	Array as Arr,
} from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { deleteTokenSources } from "@maple/backend-core/org/source-mutations"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import { pollFleet } from "./poll-fleet"
import { Env } from "@maple/backend-platform/Env"
import { ingestBaseUrl } from "@maple/backend-core/ingest/ingest-sender"
import {
	type SupabaseAccessTokenError,
	SupabaseOAuthService,
} from "@maple/backend-integrations/oauth/SupabaseOAuthService"
import { SourcesService } from "@maple/backend-core/org/SourcesService"
import {
	deleteSourcesOf,
	integrationSourceName,
	type PollOutcome,
	reportPoll,
	upsertWithSource,
} from "@maple/backend-core/org/integration-sources"
import { listProjects, type SupabaseOrganization, type SupabaseProject } from "./supabase/api"
import { deleteSupabaseScrapeTargets, reconcileSupabaseScrapeTargets } from "./supabase/scrape-targets"
import { makeSupabaseDrains } from "./supabase/log-drains"
export { mapleDrainDescription } from "./supabase/log-drains"

/** A discovery holds its lease this long; a crashed run frees the org after it. */
const LEASE_MS = Num.multiply(5, 60_000)
/** The cron skips connections discovered more recently than this (it fires hourly). */
const DISCOVERY_INTERVAL_MS = Num.multiply(50, 60_000)
const DISCOVERY_TIMEOUT = Duration.seconds(60)
/** Sync runs discovery inline; what does not finish is left to the cron. */
const DISCOVER_NOW_TIMEOUT = Duration.seconds(20)
/** The skip reason of an organization another run is discovering, or that a 429 holds. */
const LEASE_HELD = "lease held"
/** Floor for a 429 hold, so a missing reset header still backs off. */
const RATE_LIMIT_HOLD_MS = 60_000
/** Bounds the hourly lane: no org starts after this. */
const TICK_BUDGET_MS = Num.multiply(10, 60_000)

/** Statuses Supabase reports for a project that needs attention. */
export const UNHEALTHY_STATUSES: ReadonlySet<string> = new Set([
	"ACTIVE_UNHEALTHY",
	"INIT_FAILED",
	"RESTORE_FAILED",
	"PAUSE_FAILED",
])

const REVOKED_REASON = "Supabase no longer accepts this authorization. Reconnect Supabase."

const decodeConnectionId = Schema.decodeUnknownSync(SupabaseConnectionId)
const decodeProjectId = Schema.decodeUnknownSync(SupabaseProjectId)

const toPersistenceError = makePersistenceErrorMapper(IntegrationsPersistenceError, "Supabase database error")

export interface SupabaseDiscoverySummary {
	readonly orgId: OrgId
	readonly skipped: string | null
	readonly projects: number
	readonly removed: number
	readonly error: string | null
}

/** What toggling a project can fail with; drain toggles reach Supabase and mint a token source. */
export type SupabaseProjectUpdateError =
	| IntegrationsNotFoundError
	| IntegrationsPersistenceError
	| IntegrationsPlanRequiredError
	| IntegrationsValidationError
	| SupabaseAccessTokenError

export interface SupabaseDiscoverAllSummary {
	readonly orgs: number
	readonly discovered: number
	readonly skipped: number
	readonly failures: number
}

/** Whether a listed project belongs to the granted organization (`organization_id`, slug as fallback). */
const belongsToOrganization = (
	project: SupabaseProject,
	connection: Pick<SupabaseConnectionRow, "supabaseOrganizationId" | "supabaseOrganizationSlug">,
) =>
	project.organization_id === connection.supabaseOrganizationId ||
	(project.organization_slug !== undefined &&
		project.organization_slug === connection.supabaseOrganizationSlug)

export interface SupabaseConnectionServiceApi {
	readonly getStatus: (
		orgId: OrgId,
	) => Effect.Effect<SupabaseIntegrationStatus, IntegrationsPersistenceError>
	/**
	 * Bind a freshly exchanged grant's organization. Called by the callback, which must stay fast:
	 * the first discovery runs from `sync` (the dashboard, after the popup reports) or the hourly cron.
	 */
	readonly finalizeConnect: (
		orgId: OrgId,
		userId: UserId,
		organization: SupabaseOrganization,
	) => Effect.Effect<SupabaseIntegrationStatus, IntegrationsPersistenceError>
	/** Discovers now instead of waiting for the hourly cron. */
	readonly sync: (
		orgId: OrgId,
	) => Effect.Effect<
		SupabaseIntegrationStatus,
		IntegrationsNotConnectedError | IntegrationsPersistenceError | IntegrationsUpstreamError
	>
	/**
	 * Metrics and log drain switches; polled logs are SupabaseLogsService's. Turning a drain on
	 * turns polling off, so a project's logs arrive once.
	 */
	readonly updateProject: (
		orgId: OrgId,
		userId: UserId,
		ref: SupabaseProjectRef,
		request: SupabaseProjectUpdateRequest,
	) => Effect.Effect<SupabaseIntegrationStatus, SupabaseProjectUpdateError>
	/** Delete Maple's log drains (best effort), revoke the grant, then drop the connection, its projects and sources. */
	readonly disconnect: (orgId: OrgId) => Effect.Effect<
		{
			readonly disconnected: boolean
			/** False when a managed log drain could not be deleted at Supabase. */
			readonly drainsRemoved: boolean
			/** False when the stored grant was not revoked at Supabase. */
			readonly grantRevoked: boolean
		},
		IntegrationsPersistenceError
	>
	readonly discoverOrg: (
		orgId: OrgId,
	) => Effect.Effect<SupabaseDiscoverySummary, IntegrationsPersistenceError>
	readonly discoverAllOrgs: Effect.Effect<SupabaseDiscoverAllSummary, IntegrationsPersistenceError>
}

export class SupabaseConnectionService extends Context.Service<
	SupabaseConnectionService,
	SupabaseConnectionServiceApi
>()("@maple/backend/services/SupabaseConnectionService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const oauth = yield* SupabaseOAuthService
		const httpClient = yield* HttpClient.HttpClient
		const sources = yield* SourcesService
		const env = yield* Env
		const ingestBase = ingestBaseUrl(env)
		const dbExecute = makeDbExecute(database, "SupabaseConnectionService", toPersistenceError)

		const loadConnection = (orgId: OrgId) =>
			dbExecute((db) =>
				db.run(
					PG.from(SupabaseConnections)
						.select()
						.where(($) => [$.orgId.eq(orgId)])
						.limit(1),
				),
			).pipe(Effect.map((rows) => rows[0] ?? null))

		const loadProjects = (connectionId: SupabaseConnectionId) =>
			dbExecute((db) =>
				db.run(
					PG.from(SupabaseProjects)
						.select()
						.where(($) => [$.connectionId.eq(connectionId)]),
				),
			)

		const updateConnection = (
			connectionId: SupabaseConnectionId,
			set: PG.UpdateSetOf<typeof SupabaseConnections>,
		) =>
			dbExecute((db) =>
				db.run(
					PG.update(SupabaseConnections)
						.set(set)
						.where(($) => [$.id.eq(connectionId)]),
				),
			)

		/** Best effort: a failed health report must not fail the discovery it describes. */
		const reportTick = (connection: SupabaseConnectionRow, outcome: PollOutcome, now: number) =>
			dbExecute((db) => reportPoll(db, connection.sourceId, outcome, now)).pipe(
				Effect.catchTag("@maple/http/errors/IntegrationsPersistenceError", (error) =>
					Effect.logWarning("supabase source health report failed").pipe(
						Effect.annotateLogs({ sourceId: connection.sourceId, error: error.message }),
					),
				),
			)

		/** Converge the connection's managed scrape targets on its projects, in one transaction. */
		const reconcileTargets = Effect.fn("SupabaseConnectionService.reconcileTargets")(function* (
			connection: SupabaseConnectionRow,
			now: number,
		) {
			const summary = yield* dbExecute((db) =>
				db.transaction(reconcileSupabaseScrapeTargets(db, connection, oauth.apiBaseUrl, now)),
			)
			yield* Effect.annotateCurrentSpan({
				"maple.supabase.targets_created": summary.created,
				"maple.supabase.targets_updated": summary.updated,
				"maple.supabase.targets_deleted": summary.deleted,
			})
			return summary
		})

		const updateProjectRow = (
			projectId: SupabaseProjectId,
			set: PG.UpdateSetOf<typeof SupabaseProjects>,
		) =>
			dbExecute((db) =>
				db.run(
					PG.update(SupabaseProjects)
						.set(set)
						.where(($) => [$.id.eq(projectId)]),
				),
			)

		const { listDrains, summarizeDrain, enableDrain, teardownDrain, inspectDrains, retireDrains } =
			makeSupabaseDrains({ dbExecute, oauth, httpClient, sources, ingestBase, loadProjects })

		const getStatus = Effect.fn("SupabaseConnectionService.getStatus")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const connection = yield* loadConnection(orgId)
			const grantUsable = yield* oauth.isGrantUsable(orgId)
			if (connection === null) {
				return new SupabaseIntegrationStatus({
					configured: oauth.isConfigured,
					connected: false,
					organization: null,
					connectedByUserId: null,
					connectedAt: null,
					revoked: false,
					lastDiscoveryAt: null,
					lastDiscoveryError: null,
					projects: [],
				})
			}
			const projects = yield* loadProjects(connection.id)
			return new SupabaseIntegrationStatus({
				configured: oauth.isConfigured,
				connected: true,
				organization: new SupabaseOrganizationSummary({
					id: connection.supabaseOrganizationId,
					slug: connection.supabaseOrganizationSlug,
					name: connection.supabaseOrganizationName,
				}),
				connectedByUserId: connection.connectedByUserId,
				connectedAt: connection.createdAt,
				// A connection whose grant row vanished cannot discover either.
				revoked: !grantUsable,
				lastDiscoveryAt: connection.lastDiscoveryAt,
				lastDiscoveryError: connection.lastDiscoveryError,
				projects: Arr.map(
					Arr.filter(projects, (row) => row.removedAt === null).sort((a, b) => {
						const byName = Str.localeCompare(b.name)(a.name)
						return byName !== 0 ? byName : Str.localeCompare(b.projectRef)(a.projectRef)
					}),
					(row) =>
						new SupabaseProjectStatus({
							ref: row.projectRef,
							name: row.name,
							region: row.region,
							status: row.status,
							metricsEnabled: row.metricsEnabled,
							logDrainEnabled: row.logDrainEnabled,
							logDrainError: row.logDrainEnabled ? row.logDrainError : null,
							logDrainSourceId: row.logDrainSourceId,
							logDrains: row.logDrainsJson,
							logDrainsCheckedAt: row.logDrainsCheckedAt,
							logsEnabled: row.logsEnabled,
							logsLastPolledAt: row.logsLastPolledAt,
							logsError: row.logsError,
							lastSeenAt: row.lastSeenAt,
						}),
				),
			})
		})

		/**
		 * Upsert the organization's listed projects; stamp `removedAt` on the ones that disappeared.
		 * An incomplete listing (`skipped > 0`) cannot prove absence, so it removes nothing.
		 */
		const reconcileProjects = Effect.fn("SupabaseConnectionService.reconcileProjects")(function* (
			connection: SupabaseConnectionRow,
			listed: ReadonlyArray<SupabaseProject>,
			skipped: number,
			now: number,
		) {
			const projects = Arr.filter(listed, (project) => belongsToOrganization(project, connection))
			const existing = yield* loadProjects(connection.id)
			yield* Effect.forEach(
				projects,
				(project) =>
					dbExecute((db) =>
						db.run(
							PG.insertInto(SupabaseProjects)
								.values({
									id: decodeProjectId(randomUUID()),
									orgId: connection.orgId,
									connectionId: connection.id,
									projectRef: project.ref,
									name: project.name,
									region: project.region,
									status: project.status,
									lastSeenAt: now,
									createdAt: now,
									updatedAt: now,
								})
								.onConflictDoUpdate({
									target: ["connectionId", "projectRef"],
									set: () => ({
										name: project.name,
										region: project.region,
										status: project.status,
										lastSeenAt: now,
										removedAt: null,
										updatedAt: now,
									}),
								}),
						),
					),
				{ discard: true },
			)
			const seen = new Set<string>(Arr.map(projects, (project) => project.ref))
			const complete = skipped === 0
			const gone = complete
				? Arr.filter(existing, (row) => row.removedAt === null && !seen.has(row.projectRef))
				: []
			if (!complete) {
				yield* Effect.logWarning("supabase project listing incomplete; skipping removals", {
					orgId: connection.orgId,
					skipped,
				})
			}
			yield* Effect.forEach(
				gone,
				(row) =>
					dbExecute((db) =>
						db.run(
							PG.update(SupabaseProjects)
								.set({ removedAt: now, updatedAt: now })
								.where(($) => [$.id.eq(row.id)]),
						),
					),
				{ discard: true },
			)
			// A deleted project's drain went with it; its source and any upstream remnant follow.
			yield* retireDrains(connection.orgId, gone, now)
			const unhealthy = Arr.filter(projects, (project) => UNHEALTHY_STATUSES.has(project.status)).length
			yield* Effect.annotateCurrentSpan({
				"maple.supabase.projects": projects.length,
				"maple.supabase.projects_removed": gone.length,
				"maple.supabase.projects_other_org": Num.subtract(listed.length, projects.length),
				"maple.supabase.projects_undecodable": skipped,
				"maple.supabase.removal_skipped": !complete,
			})
			return { projects: projects.length, removed: gone.length, unhealthy }
		})

		const claimLease = (connectionId: SupabaseConnectionId, now: number) =>
			dbExecute((db) =>
				db.run(
					PG.update(SupabaseConnections)
						.set({ discoveryLeaseUntil: Num.sum(now, LEASE_MS), updatedAt: now })
						.where(($) => [
							$.id.eq(connectionId),
							// A bogus far-future lease (clock jump, crashed writer) must not wedge the org.
							leaseClaimable(
								$.discoveryLeaseUntil,
								now,
								Num.multiply(Num.multiply(2, 60), 60_000),
							),
						])
						.returning(),
				),
			).pipe(Effect.map((rows) => rows[0] ?? null))

		/** Compare-and-set on our own claim so a late run never clears a successor's lease. */
		const releaseLease = (connection: SupabaseConnectionRow, holdUntil: number | null) =>
			dbExecute((db) =>
				db.run(
					PG.update(SupabaseConnections)
						.set({ discoveryLeaseUntil: holdUntil })
						.where(($) => [
							$.id.eq(connection.id),
							leaseStillOurs($.discoveryLeaseUntil, connection.discoveryLeaseUntil),
						]),
				),
			)

		const discoverOrg = Effect.fn("SupabaseConnectionService.discoverOrg")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const skip = (reason: string): SupabaseDiscoverySummary => ({
				orgId,
				skipped: reason,
				projects: 0,
				removed: 0,
				error: null,
			})
			const connection = yield* loadConnection(orgId)
			if (connection === null) return skip("not connected")
			const now = yield* Clock.currentTimeMillis
			if (!(yield* oauth.isGrantUsable(orgId))) {
				yield* reportTick(connection, { _tag: "Disconnected", reason: REVOKED_REASON }, now)
				return skip("grant revoked")
			}
			const claimed = yield* claimLease(connection.id, now)
			if (claimed === null) return skip(LEASE_HELD)

			const holdUntilRef = yield* Ref.make<number | null>(null)
			return yield* Effect.gen(function* () {
				const listed = yield* Effect.result(
					oauth
						.withAccessToken(orgId, (accessToken) =>
							listProjects(httpClient, oauth.apiBaseUrl, accessToken),
						)
						.pipe(
							Effect.timeoutOrElse({
								duration: DISCOVERY_TIMEOUT,
								orElse: () =>
									Effect.fail(
										new IntegrationsUpstreamError({
											message: "Supabase project discovery timed out",
										}),
									),
							}),
						),
				)
				if (listed._tag === "Success") {
					const result = yield* reconcileProjects(
						claimed,
						listed.success.projects,
						listed.success.skipped,
						now,
					)
					yield* reconcileTargets(claimed, now)
					yield* inspectDrains(claimed, now)
					yield* updateConnection(claimed.id, {
						lastDiscoveryAt: now,
						lastDiscoveryError: null,
						updatedAt: now,
					})
					yield* reportTick(
						claimed,
						{ _tag: "Ok", resources: { total: result.projects, unhealthy: result.unhealthy } },
						now,
					)
					return {
						orgId,
						skipped: null,
						projects: result.projects,
						removed: result.removed,
						error: null,
					} satisfies SupabaseDiscoverySummary
				}
				const failure = listed.failure
				const revoked = failure._tag === "@maple/http/errors/IntegrationsRevokedError"
				if (failure._tag === "@maple/supabase/SupabaseApiError" && failure.kind === "rate_limited") {
					const retryMs = Num.multiply(failure.retryAfterSeconds ?? 0, 1000)
					yield* Ref.set(
						holdUntilRef,
						Num.sum(now, Num.ReducerMax.combine(retryMs, RATE_LIMIT_HOLD_MS)),
					)
				}
				const error = Str.slice(0, 500)(revoked ? REVOKED_REASON : failure.message)
				yield* Effect.logWarning("supabase discovery failed", { orgId, tag: failure._tag, error })
				yield* updateConnection(claimed.id, { lastDiscoveryError: error, updatedAt: now })
				yield* reportTick(
					claimed,
					revoked ? { _tag: "Disconnected", reason: REVOKED_REASON } : { _tag: "Failed", error },
					now,
				)
				return {
					orgId,
					skipped: null,
					projects: 0,
					removed: 0,
					error,
				} satisfies SupabaseDiscoverySummary
			}).pipe(
				Effect.ensuring(
					Ref.get(holdUntilRef).pipe(
						Effect.flatMap((holdUntil) => releaseLease(claimed, holdUntil)),
						Effect.ignore,
					),
				),
			)
		})

		/** A discovery someone waits on, so one that listed nothing says why instead of looking done. */
		const discoverNow = (orgId: OrgId) =>
			discoverOrg(orgId).pipe(
				Effect.timeoutOption(DISCOVER_NOW_TIMEOUT),
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logWarning("supabase on-demand discovery failed", {
								orgId,
								error: summarizeCause(cause),
							}).pipe(
								Effect.andThen(
									// Maple's own database failing keeps its error; only a defect gets this one.
									Effect.fail(
										Option.getOrElse(
											Cause.findErrorOption(cause),
											() =>
												new IntegrationsUpstreamError({
													message:
														"Couldn't sync the Supabase projects. Try again in a minute.",
												}),
										),
									),
								),
							),
				),
				Effect.flatMap(
					Option.match({
						onNone: () =>
							Effect.fail(
								new IntegrationsUpstreamError({
									message:
										"Supabase did not list the projects in time. Try again in a minute.",
								}),
							),
						onSome: (summary) =>
							summary.skipped === LEASE_HELD
								? Effect.fail(
										new IntegrationsUpstreamError({
											message:
												"A sync is already running, or Supabase asked Maple to slow down. Try again in a few minutes.",
										}),
									)
								: Effect.void,
					}),
				),
			)

		const finalizeConnect = Effect.fn("SupabaseConnectionService.finalizeConnect")(function* (
			orgId: OrgId,
			userId: UserId,
			organization: SupabaseOrganization,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.supabase.organization": organization.slug })
			const now = yield* Clock.currentTimeMillis
			const binding = {
				supabaseOrganizationId: organization.id,
				supabaseOrganizationSlug: organization.slug,
				supabaseOrganizationName: organization.name,
				connectedByUserId: userId,
			}
			// A reconnect keeps the connection id and so its source and project toggles.
			const connection = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						const [existing] = yield* db.run(
							PG.from(SupabaseConnections)
								.select("id", "sourceId", "supabaseOrganizationId")
								.where(($) => [$.orgId.eq(orgId)])
								.limit(1)
								// Held until the upsert, so a concurrent disconnect cannot delete the reused source.
								.forUpdate(),
						)
						const organizationChanged =
							existing !== undefined && existing.supabaseOrganizationId !== organization.id
						// The old organization's projects are no longer granted.
						if (organizationChanged) {
							// The new grant cannot reach the old organization's drains, so their token sources
							// go instead: ingest then refuses whatever those drains still send.
							const drained = yield* db.run(
								PG.from(SupabaseProjects)
									.select("logDrainSourceId")
									.where(($) => [
										$.connectionId.eq(existing.id),
										$.logDrainSourceId.isNotNull(),
									]),
							)
							yield* db.run(
								PG.update(SupabaseProjects)
									.set({
										removedAt: now,
										updatedAt: now,
										logDrainEnabled: false,
										logDrainId: null,
										logDrainSourceId: null,
										logDrainError: null,
									})
									.where(($) => [$.connectionId.eq(existing.id), $.removedAt.isNull()]),
							)
							const drainSourceIds = Arr.flatMap(drained, (row) =>
								row.logDrainSourceId === null ? [] : [row.logDrainSourceId],
							)
							yield* deleteTokenSources(db, orgId, drainSourceIds)
						}
						const rebind = { ...binding, lastDiscoveryError: null, updatedAt: now }
						const connection = yield* upsertWithSource(
							db,
							orgId,
							{ platform: "supabase", name: integrationSourceName.supabase(organization) },
							now,
							Effect.succeed(existing?.sourceId ?? null),
							(sourceId) =>
								db
									.run(
										PG.insertInto(SupabaseConnections)
											.values({
												id: decodeConnectionId(randomUUID()),
												orgId,
												sourceId,
												...binding,
												createdAt: now,
												updatedAt: now,
											})
											.onConflictDoUpdate({
												target: ["orgId"],
												// A new organization is due for the next cron tick's discovery.
												set: () =>
													organizationChanged
														? { ...rebind, lastDiscoveryAt: null }
														: rebind,
											})
											.returning(),
									)
									.pipe(Effect.map(([row]) => row)),
						)
						// Drop the old organization's targets with its projects, in this transaction.
						if (organizationChanged && connection !== undefined) {
							yield* reconcileSupabaseScrapeTargets(db, connection, oauth.apiBaseUrl, now)
						}
						return connection
					}),
				),
			)
			if (connection === undefined) {
				return yield* new IntegrationsPersistenceError({
					message: "Failed to save the Supabase connection",
				})
			}
			return yield* getStatus(orgId)
		})

		const sync = Effect.fn("SupabaseConnectionService.sync")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			if ((yield* loadConnection(orgId)) === null) {
				return yield* new IntegrationsNotConnectedError({
					message: "Supabase is not connected for this organization",
				})
			}
			yield* discoverNow(orgId)
			return yield* getStatus(orgId)
		})

		const updateProject = Effect.fn("SupabaseConnectionService.updateProject")(function* (
			orgId: OrgId,
			userId: UserId,
			ref: SupabaseProjectRef,
			request: SupabaseProjectUpdateRequest,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.supabase.project_ref": ref })
			if (request.logDrainEnabled === true && request.logsEnabled === true) {
				return yield* new IntegrationsValidationError({
					message: "A project's logs come from either a log drain or polling, not both.",
				})
			}
			const now = yield* Clock.currentTimeMillis
			const connection = yield* loadConnection(orgId)
			const projects = connection === null ? [] : yield* loadProjects(connection.id)
			const project = Option.getOrUndefined(
				Arr.findFirst(projects, (row) => row.projectRef === ref && row.removedAt === null),
			)
			if (connection === null || project === undefined) {
				return yield* new IntegrationsNotFoundError({
					message: `No Supabase project ${ref} is connected to this organization`,
				})
			}
			// Refused before any write, so a request never half-applies on these preconditions.
			// Turning polling on lists the drains live, so one set up since discovery is seen; a refused
			// listing (Free plan, paused project) falls back to the stored snapshot.
			const listedNow =
				request.logsEnabled === true
					? yield* listDrains(orgId, ref).pipe(
							Effect.map(
								Option.map((listed) =>
									Arr.map(listed, (drain) =>
										summarizeDrain(orgId, drain, project.logDrainId),
									),
								),
							),
							Effect.orElseSucceed(() => Option.none<ReadonlyArray<SupabaseLogDrainSummary>>()),
						)
					: Option.none()
			// A good live listing replaces the snapshot, so the polling switch's own check agrees with it.
			// Never overwrite `logDrainsCheckedAt` while a drain enable is pending (it holds the enable's
			// claim stamp and lease age), and fence on `logDrainEnabled` so a concurrent enable wins.
			if (Option.isSome(listedNow)) {
				const pendingDrain = project.logDrainEnabled && project.logDrainId === null
				yield* dbExecute((db) =>
					db.run(
						PG.update(SupabaseProjects)
							.set({
								logDrainsJson: listedNow.value,
								...(pendingDrain ? undefined : { logDrainsCheckedAt: now }),
							})
							.where(($) => [
								$.id.eq(project.id),
								$.logDrainEnabled.eq(project.logDrainEnabled),
								project.logDrainId === null
									? $.logDrainId.isNull()
									: $.logDrainId.eq(project.logDrainId),
							]),
					),
				)
			}
			const drainsNow = Option.getOrElse(listedNow, () => project.logDrainsJson)
			const manual = Option.getOrUndefined(
				Arr.findFirst(drainsNow, (drain) => drain.toMaple && !drain.managedByMaple),
			)
			if (request.logsEnabled === true && manual !== undefined) {
				return yield* new IntegrationsValidationError({
					message: `Supabase project ${ref} already sends its logs to Maple through the drain "${manual.name}". Polling too would store them twice.`,
				})
			}
			if (
				request.logsEnabled === true &&
				request.logDrainEnabled !== false &&
				project.logDrainEnabled
			) {
				return yield* new IntegrationsValidationError({
					message: `Supabase project ${ref} delivers its logs through a log drain. Turn the drain off to poll instead.`,
				})
			}
			// The drain goes first: it is the write that can fail upstream.
			if (request.logDrainEnabled === true) yield* enableDrain(orgId, userId, project, now)
			if (request.logDrainEnabled === false) yield* teardownDrain(orgId, project, now)
			if (request.metricsEnabled !== undefined) {
				yield* updateProjectRow(project.id, {
					metricsEnabled: request.metricsEnabled,
					updatedAt: now,
				})
				yield* reconcileTargets(connection, now)
			}
			return yield* getStatus(orgId)
		})

		const disconnect = Effect.fn("SupabaseConnectionService.disconnect")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const now = yield* Clock.currentTimeMillis
			// Drains go before the revoke, which ends the access token their deletes need.
			const existing = yield* loadConnection(orgId)
			const projects = existing === null ? [] : yield* loadProjects(existing.id)
			const drainsRemoved = yield* retireDrains(orgId, projects, now)
			yield* Effect.annotateCurrentSpan({ "maple.supabase.drains_removed": drainsRemoved })
			// Revoke next: it needs the stored refresh token.
			const grant = yield* oauth.disconnect(orgId)
			// The connection's source goes with it, and its projects through the cascade.
			const deleted = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						const connections = yield* db.run(
							PG.from(SupabaseConnections)
								.select("id", "orgId")
								.where(($) => [$.orgId.eq(orgId)]),
						)
						yield* Effect.forEach(
							connections,
							(connection) => deleteSupabaseScrapeTargets(db, connection),
							{
								discard: true,
							},
						)
						// Drain sources a failed retire left behind go with their projects.
						const drainSources = yield* db.run(
							PG.deleteFrom(SupabaseProjects)
								.where(($) => [$.orgId.eq(orgId)])
								.returning("logDrainSourceId"),
						)
						const drainSourceIds = Arr.flatMap(drainSources, (row) =>
							row.logDrainSourceId === null ? [] : [row.logDrainSourceId],
						)
						yield* deleteTokenSources(db, orgId, drainSourceIds)
						const rows = yield* db.run(
							PG.deleteFrom(SupabaseConnections)
								.where(($) => [$.orgId.eq(orgId)])
								.returning("id", "sourceId"),
						)
						yield* deleteSourcesOf(db, orgId, rows)
						return rows
					}),
				),
			)
			return {
				disconnected: deleted.length > 0 || grant.disconnected,
				drainsRemoved,
				grantRevoked: grant.grantRevoked,
			}
		})

		const discoverAllOrgs = Effect.gen(function* () {
			const started = yield* Clock.currentTimeMillis
			const due = yield* dbExecute((db) =>
				db.run(
					PG.from(SupabaseConnections)
						.select("orgId")
						.where(($) => [
							PG.or(
								$.lastDiscoveryAt.isNull(),
								$.lastDiscoveryAt.lt(Num.subtract(started, DISCOVERY_INTERVAL_MS)),
							),
						]),
				),
			)
			const summaries = yield* pollFleet(
				due,
				(row) =>
					Effect.gen(function* () {
						const orgId = row.orgId
						const currentTimeMs = yield* Clock.currentTimeMillis
						if (Num.subtract(currentTimeMs, started) >= TICK_BUDGET_MS) {
							return { orgId, skipped: "tick budget", projects: 0, removed: 0, error: null }
						}
						return yield* discoverOrg(orgId)
					}),
				{
					message: "supabase org discovery failed",
					annotations: (row) => ({ orgId: row.orgId }),
					fallback: (row): SupabaseDiscoverySummary => ({
						orgId: row.orgId,
						skipped: null,
						projects: 0,
						removed: 0,
						error: "org discovery failed",
					}),
				},
			)
			const summary = {
				orgs: due.length,
				discovered: Arr.filter(summaries, (item) => item.skipped === null && item.error === null)
					.length,
				skipped: Arr.filter(summaries, (item) => item.skipped !== null).length,
				failures: Arr.filter(summaries, (item) => item.error !== null).length,
			} satisfies SupabaseDiscoverAllSummary
			yield* Effect.annotateCurrentSpan({
				"maple.supabase.orgs": summary.orgs,
				"maple.supabase.discovered": summary.discovered,
				"maple.supabase.failures": summary.failures,
			})
			return summary
		}).pipe(Effect.withSpan("SupabaseConnectionService.discoverAllOrgs"))

		return {
			getStatus,
			finalizeConnect,
			sync,
			updateProject,
			disconnect,
			discoverOrg,
			discoverAllOrgs,
		} satisfies SupabaseConnectionServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(SupabaseOAuthService.layer),
		Layer.provide(SourcesService.layer),
	)
}
