import { randomUUID } from "node:crypto"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Deployments, type DeploymentRow } from "@maple/db/tables"
import {
	DEPLOYMENT_MAX_EDGES,
	DEPLOYMENT_MAX_SERVICES,
	DEPLOYMENT_MAX_RESOURCES,
	DEPLOYMENT_MAX_SNAPSHOT_BYTES,
	type DeploymentDiff,
	diffSnapshots,
	snapshotFitsCaps,
} from "@maple/domain/deployments"
import {
	DeploymentInvalidError,
	DeploymentNotFoundError,
	DeploymentsDisabledError,
	DeploymentStorageError,
} from "@maple/domain/http"
import type { V2DeploymentRecordRequest } from "@maple/domain/http/v2"
import { DeploymentId, type OrgId } from "@maple/primitives"
import { Number as Num, Array as Arr, Clock, Context, Duration, Effect, Layer, Option } from "effect"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import type { MapleDb } from "@maple/db/client"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend/platform/db-execute"
import { timestampMs } from "@maple/backend/platform/time"

export interface DeploymentListFilter {
	readonly stack?: string | undefined
	readonly stage?: string | undefined
	readonly finishedFrom?: number
	readonly finishedTo?: number
	readonly environment?: string | readonly string[] | undefined
	readonly latestSnapshots?: boolean
	readonly service?: string | undefined
	readonly limit: number
	readonly offset: number
}

/** A record without its snapshot, as lists return it. */
export type DeploymentSummary = Omit<DeploymentRow, "snapshot"> & { readonly hasSnapshot: boolean }

export interface RecordedDeployment {
	readonly row: DeploymentRow
	/** False when an earlier record with the same idempotency key was returned instead. */
	readonly created: boolean
}

export interface DeploymentDetail {
	readonly row: DeploymentRow
	/** The record before this one for the same stack and stage that carries a snapshot. */
	readonly previous: Option.Option<DeploymentRow>
	/** Null when this record has no snapshot. */
	readonly diff: DeploymentDiff | null
}

export interface DeploymentsServiceApi {
	/** Stores the record; a repeat with the same idempotency key returns the first one. */
	readonly record: (
		orgId: OrgId,
		input: V2DeploymentRecordRequest,
	) => Effect.Effect<
		RecordedDeployment,
		DeploymentInvalidError | DeploymentStorageError | DeploymentsDisabledError
	>
	/** Newest first; `limit` rows from `offset`. */
	readonly list: (
		orgId: OrgId,
		filter: DeploymentListFilter,
	) => Effect.Effect<ReadonlyArray<DeploymentSummary>, DeploymentStorageError | DeploymentsDisabledError>
	/** The record and its diff against the previous snapshot of the same stack and stage. */
	readonly get: (
		orgId: OrgId,
		id: DeploymentId,
	) => Effect.Effect<
		DeploymentDetail,
		DeploymentNotFoundError | DeploymentStorageError | DeploymentsDisabledError
	>
}

const toStorageError = makePersistenceErrorMapper(DeploymentStorageError, "Deployments persistence failed")

/** Records older than this are deleted when the org records its next deploy. */
export const DEPLOYMENT_RETENTION = Duration.days(90)
/** Records one stack and stage keeps; older ones are deleted on the next record. */
export const DEPLOYMENTS_KEPT_PER_STAGE = 200
/** How far ahead of the server's clock a recorder's timestamp may be. */
const CLOCK_SKEW = Duration.minutes(10)

export class DeploymentsService extends Context.Service<DeploymentsService, DeploymentsServiceApi>()(
	"@maple/backend/services/deployments/DeploymentsService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const featureFlags = yield* OrganizationFeatureFlagsService
			const dbExecute = makeDbExecute(database, "DeploymentsService", toStorageError)

			const requireEnabled = Effect.fn("DeploymentsService.requireEnabled")(function* (orgId: OrgId) {
				const flags = yield* featureFlags.flags(orgId)
				if (!flags.deployments)
					return yield* new DeploymentsDisabledError({
						message: "Deployments are not enabled for this organization.",
					})
			})

			/**
			 * Retention, run with each new record: the org's records past {@link DEPLOYMENT_RETENTION},
			 * and this stack and stage's beyond the newest {@link DEPLOYMENTS_KEPT_PER_STAGE}.
			 */
			const prune = (db: MapleDb, orgId: OrgId, saved: DeploymentRow, now: number) =>
				Effect.gen(function* () {
					yield* db.run(
						PG.deleteFrom(Deployments).where(($) => [
							$.orgId.eq(orgId),
							$.createdAt.lt(Num.subtract(now, Duration.toMillis(DEPLOYMENT_RETENTION))),
						]),
					)
					const [oldestKept] = yield* db.run(
						PG.from(Deployments)
							.select(($) => ({ createdAt: $.createdAt, id: $.id }))
							.where(($) => [
								$.orgId.eq(orgId),
								$.stack.eq(saved.stack),
								$.stage.eq(saved.stage),
							])
							.orderBy(($) => [
								[$.createdAt, "desc"],
								[$.id, "desc"],
							])
							.limit(1)
							.offset(Num.decrement(DEPLOYMENTS_KEPT_PER_STAGE)),
					)
					if (oldestKept === undefined) return
					yield* db.run(
						PG.deleteFrom(Deployments).where(($) => [
							$.orgId.eq(orgId),
							$.stack.eq(saved.stack),
							$.stage.eq(saved.stage),
							// The list's order, so rows written in the same millisecond cannot outlive the cap.
							PG.or(
								$.createdAt.lt(oldestKept.createdAt),
								PG.and($.createdAt.eq(oldestKept.createdAt), $.id.lt(oldestKept.id)),
							),
						]),
					)
				})

			const record = Effect.fn("DeploymentsService.record")(function* (
				orgId: OrgId,
				input: V2DeploymentRecordRequest,
			) {
				yield* Effect.annotateCurrentSpan({
					orgId,
					"maple.deployment.stack": input.stack,
					"maple.deployment.stage": input.stage,
					"maple.deployment.resources": input.snapshot?.resources.length ?? 0,
				})
				yield* requireEnabled(orgId)
				// A graph-only POST must join to service charts and investigations too.
				const services = Arr.take(
					Arr.dedupe([
						...(input.services ?? []),
						...Arr.flatMap(input.snapshot?.resources ?? [], (r) =>
							r.service ? [r.service] : [],
						),
					]),
					DEPLOYMENT_MAX_SERVICES,
				)
				if (input.snapshot === undefined && services.length === 0) {
					return yield* new DeploymentInvalidError({
						message: "A deployment needs a snapshot or at least one service.",
						param: "services",
					})
				}
				// The request schema already bounds the counts; this adds the byte cap in the same check.
				if (input.snapshot !== undefined && !snapshotFitsCaps(input.snapshot)) {
					return yield* new DeploymentInvalidError({
						message: `The snapshot is over a cap: ${DEPLOYMENT_MAX_RESOURCES} resources, ${DEPLOYMENT_MAX_EDGES} edges or ${DEPLOYMENT_MAX_SNAPSHOT_BYTES} bytes as JSON.`,
						param: "snapshot",
					})
				}
				const now = yield* Clock.currentTimeMillis
				const latest = Num.sum(now, Duration.toMillis(CLOCK_SKEW))
				const finishedAt = input.finished_at === undefined ? now : timestampMs(input.finished_at)
				const startedAt = input.started_at === undefined ? null : timestampMs(input.started_at)
				// An unparseable time is NaN, which every comparison lets through.
				if (Number.isNaN(finishedAt) || (startedAt !== null && Number.isNaN(startedAt))) {
					return yield* new DeploymentInvalidError({
						message: "started_at and finished_at must be ISO-8601 UTC timestamps.",
						param: Number.isNaN(finishedAt) ? "finished_at" : "started_at",
					})
				}
				// Older than retention would be deleted on arrival, and is never a real deploy time.
				const earliest = Num.subtract(now, Duration.toMillis(DEPLOYMENT_RETENTION))
				if (finishedAt < earliest || (startedAt !== null && startedAt < earliest)) {
					return yield* new DeploymentInvalidError({
						message: "started_at and finished_at must be within the last 90 days.",
						param: finishedAt < earliest ? "finished_at" : "started_at",
					})
				}
				if (finishedAt > latest || (startedAt !== null && startedAt > finishedAt)) {
					return yield* new DeploymentInvalidError({
						message:
							"started_at must not be after finished_at, and neither may be in the future.",
						param: startedAt !== null && startedAt > finishedAt ? "started_at" : "finished_at",
					})
				}
				const key = input.idempotency_key
				return yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							if (key !== undefined) {
								// One writer per key: a retry racing the first attempt waits, then finds it. The
								// key is namespaced: other services lock (orgId, '<domain>'), and a caller's key
								// must never land on one of theirs.
								yield* db.execute(
									Orm.sql`select pg_advisory_xact_lock(hashtext(${orgId}), hashtext(${`deployments:${key}`}))`,
								)
								const [existing] = yield* db.run(
									PG.from(Deployments)
										.select()
										.where(($) => [$.orgId.eq(orgId), $.idempotencyKey.eq(key)])
										.limit(1),
								)
								if (existing !== undefined) return { row: existing, created: false }
							}
							const [saved] = yield* db.run(
								PG.insertInto(Deployments)
									.values({
										id: DeploymentId.make(randomUUID()),
										orgId,
										stack: input.stack,
										stage: input.stage,
										environment: input.environment ?? null,
										release: input.release ?? null,
										services,
										outcome: input.outcome ?? "succeeded",
										ciUrl: input.ci_url ?? null,
										actor: input.actor ?? null,
										idempotencyKey: key ?? null,
										snapshot: input.snapshot ?? null,
										resourceCount: input.snapshot?.resources.length ?? 0,
										edgeCount: input.snapshot?.edges.length ?? 0,
										startedAt,
										finishedAt,
										createdAt: now,
									})
									.returning(),
							)
							if (saved === undefined) {
								return yield* new DeploymentStorageError({
									message: "The deployment was not saved",
								})
							}
							yield* prune(db, orgId, saved, now)
							return { row: saved, created: true }
						}),
					),
				)
			})

			const list = Effect.fn("DeploymentsService.list")(function* (
				orgId: OrgId,
				filter: DeploymentListFilter,
			) {
				yield* Effect.annotateCurrentSpan({ orgId })
				yield* requireEnabled(orgId)
				const matching = PG.from(Deployments)
					.where(($) => [
						$.orgId.eq(orgId),
						...(filter.stack === undefined ? [] : [$.stack.eq(filter.stack)]),
						...(filter.stage === undefined ? [] : [$.stage.eq(filter.stage)]),
						...(filter.service === undefined
							? []
							: [PG.jsonContains($.services, [filter.service])]),
						...(filter.environment === undefined
							? []
							: [$.environment.in_(...Arr.ensure(filter.environment))]),
						...(filter.finishedFrom === undefined ? [] : [$.finishedAt.gte(filter.finishedFrom)]),
						...(filter.finishedTo === undefined ? [] : [$.finishedAt.lte(filter.finishedTo)]),
					])
					.select(($) => ({
						id: $.id,
						orgId: $.orgId,
						stack: $.stack,
						stage: $.stage,
						environment: $.environment,
						release: $.release,
						services: $.services,
						outcome: $.outcome,
						ciUrl: $.ciUrl,
						actor: $.actor,
						idempotencyKey: $.idempotencyKey,
						hasSnapshot: PG.asBoolean($.snapshot.isNotNull()),
						resourceCount: $.resourceCount,
						edgeCount: $.edgeCount,
						startedAt: $.startedAt,
						finishedAt: $.finishedAt,
						createdAt: $.createdAt,
					}))
				if (filter.latestSnapshots) {
					// Select one graph per stack before pagination so retries and release-only
					// records don't hide another stack's wiring.
					const latest = matching
						.distinctOn("stack", "stage")
						.where(($) => [$.snapshot.isNotNull()])
						.orderBy(($) => [
							[$.stack, "asc"],
							[$.stage, "asc"],
							[$.finishedAt, "desc"],
							[$.createdAt, "desc"],
							[$.id, "desc"],
						])
					return yield* dbExecute((db) =>
						db.run(
							PG.fromQuery(latest, "latest")
								.select()
								.orderBy(($) => [
									[$.finishedAt, "desc"],
									[$.id, "desc"],
								])
								.limit(filter.limit)
								.offset(filter.offset),
						),
					)
				}
				return yield* dbExecute((db) =>
					db.run(
						matching
							.orderBy(($) => [
								[$.createdAt, "desc"],
								[$.id, "desc"],
							])
							.limit(filter.limit)
							.offset(filter.offset),
					),
				)
			})

			const get = Effect.fn("DeploymentsService.get")(function* (orgId: OrgId, id: DeploymentId) {
				yield* Effect.annotateCurrentSpan({ orgId })
				yield* requireEnabled(orgId)
				const [row] = yield* dbExecute((db) =>
					db.run(
						PG.from(Deployments)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.id.eq(id)])
							.limit(1),
					),
				)
				if (row === undefined) {
					return yield* new DeploymentNotFoundError({
						message: "Deployment not found",
						deploymentId: id,
					})
				}
				const [previousRow] = yield* dbExecute((db) =>
					db.run(
						PG.from(Deployments)
							.select()
							.where(($) => [
								$.orgId.eq(orgId),
								$.stack.eq(row.stack),
								$.stage.eq(row.stage),
								// The list's order (newest, then id), so a same-millisecond pair has one answer.
								PG.or(
									$.createdAt.lt(row.createdAt),
									PG.and($.createdAt.eq(row.createdAt), $.id.lt(row.id)),
								),
								$.snapshot.isNotNull(),
							])
							.orderBy(($) => [
								[$.createdAt, "desc"],
								[$.id, "desc"],
							])
							.limit(1),
					),
				)
				const previous = Option.fromNullishOr(previousRow)
				const diff =
					row.snapshot === null
						? null
						: diffSnapshots(
								Option.getOrUndefined(Option.flatMapNullishOr(previous, (p) => p.snapshot)),
								row.snapshot,
							)
				return { row, previous, diff } satisfies DeploymentDetail
			})

			return { record, list, get } satisfies DeploymentsServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
