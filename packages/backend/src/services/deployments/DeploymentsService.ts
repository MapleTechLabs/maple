import { randomUUID } from "node:crypto"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Deployments, type DeploymentRow } from "@maple/db/tables"
import { type DeploymentDiff, diffSnapshots } from "@maple/domain/deployments"
import { DeploymentInvalidError, DeploymentNotFoundError, DeploymentStorageError } from "@maple/domain/http"
import type { V2DeploymentRecordRequest } from "@maple/domain/http/v2"
import { DeploymentId, type OrgId } from "@maple/primitives"
import { Clock, Context, Effect, Layer, Option } from "effect"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend/platform/db-execute"

export interface DeploymentListFilter {
	readonly stack?: string | undefined
	readonly stage?: string | undefined
	readonly limit: number
	readonly offset: number
}

/** A record without its snapshot, as lists return it. */
export type DeploymentSummary = Omit<DeploymentRow, "snapshot">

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
	) => Effect.Effect<RecordedDeployment, DeploymentInvalidError | DeploymentStorageError>
	/** Newest first; `limit` rows from `offset`. */
	readonly list: (
		orgId: OrgId,
		filter: DeploymentListFilter,
	) => Effect.Effect<ReadonlyArray<DeploymentSummary>, DeploymentStorageError>
	/** The record and its diff against the previous snapshot of the same stack and stage. */
	readonly get: (
		orgId: OrgId,
		id: DeploymentId,
	) => Effect.Effect<DeploymentDetail, DeploymentNotFoundError | DeploymentStorageError>
}

const toStorageError = makePersistenceErrorMapper(DeploymentStorageError, "Deployments persistence failed")

export class DeploymentsService extends Context.Service<DeploymentsService, DeploymentsServiceApi>()(
	"@maple/backend/services/deployments/DeploymentsService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeDbExecute(database, "DeploymentsService", toStorageError)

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
				const services = input.services ?? []
				if (input.snapshot === undefined && services.length === 0) {
					return yield* new DeploymentInvalidError({
						message: "A deployment needs a snapshot or at least one service.",
						param: "services",
					})
				}
				const now = yield* Clock.currentTimeMillis
				const key = input.idempotency_key
				return yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							if (key !== undefined) {
								// One writer per key: a retry racing the first attempt waits, then finds it.
								yield* db.execute(
									Orm.sql`select pg_advisory_xact_lock(hashtext(${orgId}), hashtext(${key}))`,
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
										createdAt: now,
									})
									.returning(),
							)
							if (saved === undefined) {
								return yield* new DeploymentStorageError({
									message: "The deployment was not saved",
								})
							}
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
				return yield* dbExecute((db) =>
					db.run(
						PG.from(Deployments)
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
								resourceCount: $.resourceCount,
								edgeCount: $.edgeCount,
								createdAt: $.createdAt,
							}))
							.where(($) => [
								$.orgId.eq(orgId),
								...(filter.stack === undefined ? [] : [$.stack.eq(filter.stack)]),
								...(filter.stage === undefined ? [] : [$.stage.eq(filter.stage)]),
							])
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
