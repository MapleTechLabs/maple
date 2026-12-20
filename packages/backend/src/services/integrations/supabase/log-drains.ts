import {
	IntegrationsPersistenceError,
	IntegrationsPlanRequiredError,
	IntegrationsValidationError,
	type OrgId,
	type SupabaseLogDrainSummary,
	type UserId,
} from "@maple/domain/http"
import type { SourceId, SupabaseConnectionId, SupabaseProjectRef } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import { SupabaseProjects, type SupabaseConnectionRow, type SupabaseProjectRow } from "@maple/db/tables"
import { Effect, Number as Num, Option, Redacted, Ref, String as Str, Array as Arr } from "effect"
import type { HttpClient } from "effect/http"
import type { makeDbExecute } from "@maple/backend/platform/db-execute"
import { nonInterruptCause, summarizeCause } from "@maple/backend/platform/describe-cause"
import type { SupabaseOAuthService } from "@maple/backend/services/auth/SupabaseOAuthService"
import { toUpstreamError } from "@maple/backend/services/auth/oauth/connection-helpers"
import type { SourcesService } from "@maple/backend/services/org/SourcesService"
import {
	createLogDrain,
	DRAINS_PLAN_MESSAGE,
	deleteLogDrain,
	listLogDrains,
	logDrainDestination,
	type SupabaseApiError,
	type SupabaseLogDrain,
} from "./api"
import { SUPABASE_LOG_PROJECT_REF_ATTRIBUTE, SUPABASE_SERVICE_NAME } from "@maple/query-engine-integrations"
import { deleteTokenSources } from "@maple/backend/services/org/source-mutations"

const DRAIN_MISSING = "The log drain was removed in Supabase. Turn it off and on again to recreate it."
const DRAIN_SOURCE_DELETED =
	"The Maple source this log drain sends as was deleted. Turn it off and on again to recreate it."
const DRAIN_CONCURRENCY = 3
/** A pending enable (`logDrainEnabled=true, logDrainId=null`) older than this is treated as abandoned. */
const PENDING_ENABLE_LEASE_MS = Num.multiply(2, 60_000)
/**
 * Marks the drains one Maple org on one deployment creates, so a drain it lost track of is never
 * taken for a hand-made one, and another org's or deployment's drain is never taken for its own.
 */
export const mapleDrainDescription = (orgId: string, ingestHost: string | null) =>
	`OpenTelemetry logs to Maple, managed by the Maple Supabase integration (${orgId} via ${ingestHost ?? "unknown"}).`

export const makeSupabaseDrains = ({
	dbExecute,
	oauth,
	httpClient,
	sources,
	ingestBase,
	loadProjects,
}: {
	readonly dbExecute: ReturnType<typeof makeDbExecute<IntegrationsPersistenceError>>
	readonly oauth: typeof SupabaseOAuthService.Service
	readonly httpClient: HttpClient.HttpClient
	readonly sources: typeof SourcesService.Service
	readonly ingestBase: string
	readonly loadProjects: (
		connectionId: SupabaseConnectionId,
	) => Effect.Effect<ReadonlyArray<SupabaseProjectRow>, IntegrationsPersistenceError>
}) => {
	const ingestLogsUrl = `${ingestBase}/v1/logs`
	const ingestHost = URL.canParse(ingestBase) ? new URL(ingestBase).host : null
	const toUpstream = (error: SupabaseApiError) => toUpstreamError(error.message, error.status)

	/** Run one Management API call with the org's token; Supabase failures become domain errors. */
	const withSupabase = <A>(
		orgId: OrgId,
		use: (accessToken: string) => Effect.Effect<A, SupabaseApiError>,
	) =>
		oauth
			.withAccessToken(orgId, use)
			.pipe(
				Effect.catchTag("@maple/supabase/SupabaseApiError", (error) =>
					Effect.fail(toUpstream(error)),
				),
			)

	/** Drain token sources are `token` kind, so the integration source sweep never reaches them. */
	const deleteDrainSource = (orgId: OrgId, sourceId: SourceId) =>
		dbExecute((db) => deleteTokenSources(db, orgId, [sourceId]))

	/** Cleanup on a path that already failed or is best effort: log, never fail. */
	const bestEffort =
		(what: string, orgId: OrgId, ref: string) =>
		<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | void, never, R> =>
			Effect.catchCauseFilter(effect, nonInterruptCause, (cause) =>
				Effect.logWarning(`supabase ${what} failed`, {
					orgId,
					ref,
					error: summarizeCause(cause),
				}),
			)

	const deleteUpstreamDrain = (orgId: OrgId, ref: SupabaseProjectRef, drainId: string) =>
		withSupabase(orgId, (accessToken) =>
			deleteLogDrain(httpClient, oauth.apiBaseUrl, accessToken, ref, drainId),
		)

	const listDrains = (orgId: OrgId, ref: SupabaseProjectRef) =>
		withSupabase(orgId, (accessToken) => listLogDrains(httpClient, oauth.apiBaseUrl, accessToken, ref))

	/** A listed drain without its secrets; `toMaple` compares the destination host with our ingest. */
	const isOurs = (orgId: OrgId, drain: SupabaseLogDrain) =>
		drain.attributes.description === mapleDrainDescription(orgId, ingestHost)

	const summarizeDrain = (
		orgId: OrgId,
		drain: SupabaseLogDrain,
		managedDrainId: string | null,
	): SupabaseLogDrainSummary => {
		const destination = logDrainDestination(drain)
		const backendType = drain.attributes.backend_type
		const managedByMaple = drain.id === managedDrainId || isOurs(orgId, drain)
		return {
			id: drain.id,
			name: drain.attributes.name,
			backendType,
			destination,
			toMaple:
				managedByMaple ||
				((backendType === "otlp" || backendType === "webhook") &&
					ingestHost !== null &&
					destination === ingestHost),
			managedByMaple,
		}
	}

	/** Delete the drain at Supabase (a 404 is fine), then its source, then clear the row. */
	const teardownDrain = Effect.fn("SupabaseConnectionService.teardownDrain")(function* (
		orgId: OrgId,
		project: SupabaseProjectRow,
		now: number,
		options: { readonly deleteUpstream: boolean } = { deleteUpstream: true },
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.supabase.project_ref": project.projectRef })
		const drainId = project.logDrainId
		if (drainId !== null && options.deleteUpstream) {
			yield* deleteUpstreamDrain(orgId, project.projectRef, drainId)
		}
		if (project.logDrainSourceId !== null) yield* deleteDrainSource(orgId, project.logDrainSourceId)
		// Only clears the drain it tore down: a concurrent enable's new drain stays recorded.
		yield* dbExecute((db) =>
			db.run(
				PG.update(SupabaseProjects)
					.set({
						logDrainEnabled: false,
						logDrainId: null,
						logDrainSourceId: null,
						logDrainError: null,
						logDrainsJson: Arr.filter(project.logDrainsJson, (drain) => drain.id !== drainId),
						updatedAt: now,
					})
					.where(($) => [
						$.id.eq(project.id),
						drainId === null ? $.logDrainId.isNull() : $.logDrainId.eq(drainId),
					]),
			),
		)
	})

	/**
	 * Delete this org's marked drains that no row records (a timed-out create, a failed retire).
	 * The recorded id is re-read first, so a concurrent enable's drain is never deleted. Best effort.
	 */
	const deleteOrphanDrains = (project: SupabaseProjectRow, candidates: ReadonlyArray<string>) =>
		Effect.gen(function* () {
			if (candidates.length === 0) return
			const [current] = yield* dbExecute((db) =>
				db.run(
					PG.from(SupabaseProjects)
						.select("logDrainId")
						.where(($) => [$.id.eq(project.id)])
						.limit(1),
				),
			)
			const recorded = current?.logDrainId ?? null
			yield* Effect.forEach(
				Arr.filter(candidates, (drainId) => drainId !== recorded),
				(drainId) => deleteUpstreamDrain(project.orgId, project.projectRef, drainId),
				{ discard: true },
			)
		}).pipe(bestEffort("orphan drain delete", project.orgId, project.projectRef))

	/**
	 * Mint the project's token source, then create the drain at Supabase. A failed drain deletes
	 * the source again; the row records both only once the drain exists. A drain to Maple set up
	 * by hand blocks this: two drains would store every log twice.
	 */
	const enableDrain = Effect.fn("SupabaseConnectionService.enableDrain")(function* (
		orgId: OrgId,
		userId: UserId,
		project: SupabaseProjectRow,
		now: number,
	) {
		const ref = project.projectRef
		yield* Effect.annotateCurrentSpan({ orgId, "maple.supabase.project_ref": ref })
		const healthy =
			project.logDrainEnabled &&
			project.logDrainError === null &&
			project.logDrainId !== null &&
			project.logDrainSourceId !== null
		if (healthy) return
		const listed = yield* listDrains(orgId, ref)
		// Free refuses the listing before a create could answer 402, so the plan gate shows here.
		if (Option.isNone(listed)) {
			return yield* new IntegrationsPlanRequiredError({ message: DRAINS_PLAN_MESSAGE })
		}
		const existing = Arr.map(listed.value, (drain) => summarizeDrain(orgId, drain, project.logDrainId))
		const manual = Option.getOrUndefined(
			Arr.findFirst(existing, (drain) => drain.toMaple && !drain.managedByMaple),
		)
		if (manual !== undefined) {
			return yield* new IntegrationsValidationError({
				message: `This project already sends logs to Maple through the drain "${manual.name}" set up in Supabase. Keep using it, or delete it in Supabase before letting Maple manage one.`,
			})
		}
		// What is left of a drain flagged broken goes first, so a re-enable never leaves two.
		// Skip teardown on a cleanly disabled or already-pending row so a concurrent enable
		// cannot clear an in-flight enable's pending flag before its own claim runs.
		if (
			project.logDrainId !== null ||
			project.logDrainSourceId !== null ||
			project.logDrainError !== null
		) {
			yield* teardownDrain(orgId, project, now)
		}
		const claimStamp = Num.ReducerMax.combine(now, Num.increment(project.logDrainsCheckedAt ?? 0))
		const staleCutoff = Num.subtract(now, PENDING_ENABLE_LEASE_MS)
		// Mark the drain pending using `logDrainsCheckedAt` (owned exclusively by log-drains, so
		// discovery/metrics/scrape-target writes to `updatedAt` cannot invalidate the claim or
		// extend its lease). A concurrent enable loses this CAS, and a disable clears
		// `logDrainEnabled` so the final write fails its condition and undoes.
		const claimed = yield* dbExecute((db) =>
			db.run(
				PG.update(SupabaseProjects)
					.set({
						logDrainEnabled: true,
						logDrainError: null,
						logDrainsCheckedAt: claimStamp,
						updatedAt: now,
					})
					.where(($) => [
						$.id.eq(project.id),
						$.logDrainId.isNull(),
						PG.or(
							$.logDrainEnabled.eq(false),
							$.logDrainsCheckedAt.isNull(),
							$.logDrainsCheckedAt.lt(staleCutoff),
						),
					])
					.returning("id"),
			),
		)
		// Another enable is already in flight or stored its drain first.
		if (claimed.length === 0) return
		const releasePending = dbExecute((db) =>
			db.run(
				PG.update(SupabaseProjects)
					.set({ logDrainEnabled: false, updatedAt: now })
					.where(($) => [
						$.id.eq(project.id),
						$.logDrainId.isNull(),
						$.logDrainsCheckedAt.eq(claimStamp),
					]),
			),
		).pipe(bestEffort("pending drain release", orgId, ref))
		yield* deleteOrphanDrains(
			project,
			Arr.map(
				Arr.filter(existing, (drain) => drain.managedByMaple),
				(drain) => drain.id,
			),
		).pipe(Effect.onError(() => releasePending))
		const minted = yield* sources
			.create(orgId, userId, {
				name: Str.slice(0, 100)(`Supabase logs: ${project.name}`),
				platform: "supabase",
				description: `Log drain of Supabase project ${ref}, created by the Supabase integration.`,
				allowedSignals: ["logs"],
				resourceAttributes: [
					{ key: SUPABASE_LOG_PROJECT_REF_ATTRIBUTE, value: ref, mode: "set" },
					{ key: "supabase.project.name", value: project.name, mode: "set" },
					{ key: "service.name", value: SUPABASE_SERVICE_NAME, mode: "default" },
				],
			})
			.pipe(
				Effect.catchTags({
					"@maple/http/errors/SourceValidationError": (error) =>
						Effect.fail(new IntegrationsValidationError({ message: error.message })),
					"@maple/http/errors/SourcePersistenceError": (error) =>
						Effect.fail(new IntegrationsPersistenceError({ message: error.message })),
				}),
				Effect.onError(() => releasePending),
			)
		const sourceId = minted.source.id
		const token = Redacted.make(minted.secret)
		yield* Effect.annotateCurrentSpan({ "maple.source.id": sourceId })
		const removeSource = deleteDrainSource(orgId, sourceId).pipe(
			bestEffort("drain source rollback", orgId, ref),
		)
		const drain = yield* oauth
			.withAccessToken(orgId, (accessToken) =>
				createLogDrain(httpClient, oauth.apiBaseUrl, accessToken, ref, {
					name: "Maple",
					description: mapleDrainDescription(orgId, ingestHost),
					endpoint: ingestLogsUrl,
					token,
				}),
			)
			.pipe(
				Effect.catchTags({
					"@maple/supabase/SupabasePlanRequiredError": (error) =>
						Effect.fail(new IntegrationsPlanRequiredError({ message: error.message })),
					"@maple/supabase/SupabaseApiError": (error) => Effect.fail(toUpstream(error)),
				}),
				// A timeout or 5xx may still have stored the drain; sweep it so it is not billed unrecorded.
				Effect.onError(() =>
					Effect.andThen(releasePending, removeSource).pipe(
						Effect.andThen(
							listDrains(orgId, ref).pipe(
								Effect.flatMap((listed) =>
									deleteOrphanDrains(
										project,
										Arr.map(
											Arr.filter(
												Option.getOrElse(listed, () => []),
												(drain) => isOurs(orgId, drain),
											),
											(drain) => drain.id,
										),
									),
								),
								bestEffort("orphan drain sweep", orgId, ref),
							),
						),
					),
				),
			)
		yield* Effect.annotateCurrentSpan({ "maple.supabase.log_drain_id": drain.id })
		// Each half runs on its own: a failed upstream delete must not leave the token live.
		const undo = Effect.andThen(
			deleteUpstreamDrain(orgId, ref, drain.id).pipe(bestEffort("drain rollback", orgId, ref)),
			deleteDrainSource(orgId, sourceId).pipe(bestEffort("drain source rollback", orgId, ref)),
		)
		// Conditional on no drain recorded, so a concurrent enable cannot leave a second one behind.
		// Polling stops in the same write: the drain now delivers this project's logs.
		const stored = yield* dbExecute((db) =>
			db.run(
				PG.update(SupabaseProjects)
					.set({
						logDrainEnabled: true,
						logDrainId: drain.id,
						logDrainSourceId: sourceId,
						logDrainError: null,
						logDrainsJson: [
							// The teardown above deleted any earlier managed drain.
							...Arr.filter(existing, (item) => !item.managedByMaple && item.id !== drain.id),
							summarizeDrain(orgId, drain, drain.id),
						],
						logDrainsCheckedAt: now,
						logsEnabled: false,
						logsError: null,
						updatedAt: now,
					})
					.where(($) => [
						$.id.eq(project.id),
						$.logDrainId.isNull(),
						$.logDrainEnabled.eq(true),
						$.logDrainsCheckedAt.eq(claimStamp),
					])
					.returning("id"),
			),
		).pipe(Effect.onError(() => Effect.andThen(undo, releasePending)))
		if (stored.length === 0) yield* undo
	})

	/**
	 * List every live project's drains and store their summaries, and flag an enabled managed
	 * drain that stopped delivering (gone upstream, or its source deleted). Never recreates; that
	 * waits for the user. A failed listing keeps the previous snapshot.
	 */
	const inspectDrains = Effect.fn("SupabaseConnectionService.inspectDrains")(function* (
		connection: SupabaseConnectionRow,
		now: number,
	) {
		const orgId = connection.orgId
		const projects = yield* loadProjects(connection.id)
		const live = Arr.filter(projects, (row) => row.removedAt === null)
		const failures = yield* Ref.make(0)
		yield* Effect.forEach(
			live,
			(row) =>
				Effect.gen(function* () {
					const listed = yield* listDrains(orgId, row.projectRef)
					// A plan without drains keeps the (empty) snapshot; nothing to record.
					if (Option.isNone(listed)) return
					const drains = Arr.map(listed.value, (drain) =>
						summarizeDrain(orgId, drain, row.logDrainId),
					)
					// Pending enable (`logDrainEnabled && logDrainId === null`) is still in flight;
					// skip error classification so discovery does not stamp it as missing/deleted.
					const drainError =
						!row.logDrainEnabled || row.logDrainId === null
							? null
							: row.logDrainSourceId === null
								? DRAIN_SOURCE_DELETED
								: Arr.some(drains, (drain) => drain.id === row.logDrainId)
									? null
									: DRAIN_MISSING
					// Skipped if an enable or disable landed since the read: its write is newer.
					// Leave `logDrainsCheckedAt` and `updatedAt` alone on a pending enable so its
					// claim stamp and lease age stay intact.
					const pending = row.logDrainEnabled && row.logDrainId === null
					yield* dbExecute((db) =>
						db.run(
							PG.update(SupabaseProjects)
								.set({
									logDrainsJson: drains,
									logDrainError: drainError,
									...(pending ? undefined : { logDrainsCheckedAt: now, updatedAt: now }),
								})
								.where(($) => [
									$.id.eq(row.id),
									$.logDrainEnabled.eq(row.logDrainEnabled),
									row.logDrainId === null
										? $.logDrainId.isNull()
										: $.logDrainId.eq(row.logDrainId),
								]),
						),
					)
				}).pipe(
					// Free-plan or paused projects may refuse the listing; that is not a discovery failure.
					Effect.catchCauseFilter(nonInterruptCause, (cause) =>
						Ref.update(failures, Num.increment).pipe(
							Effect.andThen(
								Effect.logDebug("supabase log drain listing failed", {
									orgId,
									ref: row.projectRef,
									error: summarizeCause(cause),
								}),
							),
						),
					),
				),
			{ concurrency: DRAIN_CONCURRENCY, discard: true },
		)
		yield* Effect.annotateCurrentSpan({
			"maple.supabase.log_drain_projects": live.length,
			"maple.supabase.log_drain_failures": yield* Ref.get(failures),
		})
	})

	/**
	 * Best effort: delete these projects' managed drains upstream and their sources, and clear the
	 * rows. Answers whether every upstream delete went through.
	 */
	const retireDrains = Effect.fn("SupabaseConnectionService.retireDrains")(function* (
		orgId: OrgId,
		projects: ReadonlyArray<SupabaseProjectRow>,
		now: number,
	) {
		const drained = Arr.filter(
			projects,
			(row) => row.logDrainId !== null || row.logDrainSourceId !== null,
		)
		yield* Effect.annotateCurrentSpan({ orgId, "maple.supabase.log_drains": drained.length })
		const removed = yield* Effect.forEach(
			drained,
			(row) =>
				Effect.gen(function* () {
					const drainId = row.logDrainId
					// A failed delete leaves a marked drain the next enable sweeps up.
					const deleted =
						drainId === null
							? true
							: yield* deleteUpstreamDrain(orgId, row.projectRef, drainId).pipe(
									Effect.as(true),
									bestEffort("log drain delete", orgId, row.projectRef),
									Effect.map((done) => done === true),
								)
					yield* teardownDrain(orgId, row, now, { deleteUpstream: false })
					return deleted
				}).pipe(
					bestEffort("log drain retire", orgId, row.projectRef),
					Effect.map((done) => done === true),
				),
			{ concurrency: DRAIN_CONCURRENCY },
		)
		return Arr.every(removed, (done) => done)
	})

	return { listDrains, summarizeDrain, enableDrain, teardownDrain, inspectDrains, retireDrains }
}
