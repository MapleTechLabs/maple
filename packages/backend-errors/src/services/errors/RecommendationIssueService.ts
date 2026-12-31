import { randomUUID } from "node:crypto"
import {
	IsoDateTimeString,
	OrgId,
	RecommendationIssue,
	RecommendationIssueId,
	RecommendationIssueKind,
	RecommendationIssueNotFoundError,
	RecommendationIssuePersistenceError,
	RecommendationIssuesListResponse,
	RecommendationIssueTransitionError,
	type RecommendationIssueStatus,
	type TenantContext,
} from "@maple/domain/http"
import { canonicalKeysToProbe, detectAttributeRecommendations, planReconcileIssues } from "./recommendations"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	OrgIngestAttributeMappings,
	OrgRecommendationIssues,
	type OrgRecommendationIssueInsert,
	type OrgRecommendationIssueRow,
} from "@maple/db/tables"
import { CH, formatWarehouseDateTime } from "@maple/query-engine"
import { DateTime, Number as Num, Clock, Context, Effect, Layer, Option, Schema, Array as Arr } from "effect"
import { Database, type DatabaseError } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"

type IssueRow = OrgRecommendationIssueRow

export interface RecommendationTransitionResult {
	readonly issues: ReadonlyArray<RecommendationIssue>
	readonly changed: boolean
}

export interface RecommendationIssueServiceApi {
	/** Reconciles live telemetry → persisted issues, then returns the full numbered list. */
	readonly listReconciled: (
		tenant: TenantContext,
	) => Effect.Effect<RecommendationIssuesListResponse, RecommendationIssuePersistenceError>
	readonly dismiss: (
		tenant: TenantContext,
		id: RecommendationIssueId,
	) => Effect.Effect<
		RecommendationTransitionResult,
		| RecommendationIssueNotFoundError
		| RecommendationIssueTransitionError
		| RecommendationIssuePersistenceError
	>
	readonly reopen: (
		tenant: TenantContext,
		id: RecommendationIssueId,
	) => Effect.Effect<
		RecommendationTransitionResult,
		| RecommendationIssueNotFoundError
		| RecommendationIssueTransitionError
		| RecommendationIssuePersistenceError
	>
}

const decodeIssueIdSync = Schema.decodeUnknownSync(RecommendationIssueId)
const decodeKindSync = Schema.decodeUnknownSync(RecommendationIssueKind)
const decodeIsoSync = Schema.decodeUnknownSync(IsoDateTimeString)

/** The statuses a user may move an issue from; applied and resolved belong to reconcile. */
const USER_TRANSITIONS = {
	dismissed: ["open"],
	open: ["dismissed"],
} as const satisfies Partial<Record<RecommendationIssueStatus, ReadonlyArray<RecommendationIssueStatus>>>

const toPersistenceError = (error: DatabaseError) =>
	new RecommendationIssuePersistenceError({ message: error.message })

const rowToIssue = (row: IssueRow): RecommendationIssue =>
	new RecommendationIssue({
		id: decodeIssueIdSync(row.id),
		number: row.number,
		recommendationKey: row.recommendationKey,
		kind: decodeKindSync(row.kind),
		sourceKey: row.sourceKey,
		...(row.canonicalKey != null ? { canonicalKey: row.canonicalKey } : undefined),
		status: row.status,
		usageCount: row.usageCount,
		openedAt: decodeIsoSync(DateTime.formatIso(DateTime.makeUnsafe(row.openedAt))),
		updatedAt: decodeIsoSync(DateTime.formatIso(DateTime.makeUnsafe(row.updatedAt))),
		...(row.resolvedAt != null
			? { resolvedAt: decodeIsoSync(DateTime.formatIso(DateTime.makeUnsafe(row.resolvedAt))) }
			: undefined),
	})

export class RecommendationIssueService extends Context.Service<
	RecommendationIssueService,
	RecommendationIssueServiceApi
>()("@maple/backend/services/RecommendationIssueService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const warehouse = yield* WarehouseQueryService

		const dbExecute = makeDbExecute(database, "RecommendationIssueService", toPersistenceError)

		const selectAll = (orgId: OrgId) =>
			dbExecute((db) =>
				db.run(
					PG.from(OrgRecommendationIssues)
						.select()
						.where(($) => [$.orgId.eq(orgId)])
						.orderBy(["number", "asc"]),
				),
			)

		const listResponse = (orgId: OrgId) =>
			selectAll(orgId).pipe(
				Effect.map(
					(rows) => new RecommendationIssuesListResponse({ issues: Arr.map(rows, rowToIssue) }),
				),
			)

		// Reads span attribute keys (last 24h): the top keys, or exactly `keys` when given.
		const querySpanKeys = Effect.fn("RecommendationIssueService.querySpanKeys")(function* (
			tenant: TenantContext,
			keys: ReadonlyArray<string> | undefined,
		) {
			const now = yield* Clock.currentTimeMillis
			const query = keys
				? CH.attributeKeysQuery({ scope: "span", keys, limit: keys.length })
				: CH.attributeKeysQuery({ scope: "span" })
			const compiled = CH.compile(query, {
				orgId: tenant.orgId,
				startTime: formatWarehouseDateTime(
					Num.subtract(now, Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)),
				),
				endTime: formatWarehouseDateTime(now),
			})
			const rows = yield* warehouse
				.compiledQuery(tenant, compiled, {
					profile: "discovery",
					context: keys ? "recommendationCanonicalKeys" : "recommendationIssues",
				})
				.pipe(
					Effect.tapCause((cause) =>
						Effect.logError("Recommendation span-key query failed").pipe(
							Effect.annotateLogs({ cause }),
						),
					),
					Effect.mapError(
						() =>
							new RecommendationIssuePersistenceError({
								message: "Failed to read span attribute keys",
							}),
					),
				)
			return Arr.map(rows, (row) => ({
				attributeKey: row.attributeKey,
				usageCount: row.usageCount,
			}))
		})

		// The top keys miss a rare key, so rename targets and the keys of open issues are checked by exact
		// key: an issue whose key only fell out of the top is not fixed.
		const fetchSpanKeys = Effect.fn("RecommendationIssueService.fetchSpanKeys")(function* (
			tenant: TenantContext,
			mappingSourceKeys: ReadonlyArray<string>,
			openSourceKeys: ReadonlyArray<string>,
		) {
			const topKeys = yield* querySpanKeys(tenant, undefined)
			const top = new Set(Arr.map(topKeys, (row) => row.attributeKey))
			const missingOpen = Arr.filter(openSourceKeys, (key) => !top.has(key))
			const probe = Arr.dedupe([
				...missingOpen,
				...canonicalKeysToProbe(
					[...topKeys, ...Arr.map(missingOpen, (attributeKey) => ({ attributeKey }))],
					mappingSourceKeys,
				),
			])
			if (probe.length === 0) return topKeys
			return [...topKeys, ...(yield* querySpanKeys(tenant, probe))]
		})

		const listReconciled = Effect.fn("RecommendationIssueService.listReconciled")(function* (
			tenant: TenantContext,
		) {
			const orgId = tenant.orgId
			yield* Effect.annotateCurrentSpan("orgId", orgId)

			// Reconcile needs live span keys. If the warehouse is unavailable, degrade gracefully:
			// return the stored issues unchanged rather than failing the whole settings page.
			const mappingRows = yield* dbExecute((db) =>
				db.run(
					PG.from(OrgIngestAttributeMappings)
						.select("sourceKey")
						.where(($) => [$.orgId.eq(orgId), $.sourceContext.eq("span")]),
				),
			)
			const mappingSourceKeys = Arr.map(mappingRows, (row) => row.sourceKey)
			const existing = yield* selectAll(orgId)
			const openSourceKeys = Arr.map(
				Arr.filter(existing, (row) => row.status === "open"),
				(row) => row.sourceKey,
			)

			const spanKeysOpt = yield* fetchSpanKeys(tenant, mappingSourceKeys, openSourceKeys).pipe(
				Effect.option,
			)
			if (Option.isNone(spanKeysOpt)) {
				yield* Effect.logWarning(
					"Recommendation reconcile skipped: warehouse unavailable, returning stored issues",
				)
				return yield* listResponse(orgId)
			}
			const spanKeys = spanKeysOpt.value

			const detected = detectAttributeRecommendations(spanKeys, mappingSourceKeys)
			const existingLike = Arr.map(existing, (row) => ({
				id: row.id,
				number: row.number,
				recommendationKey: row.recommendationKey,
				sourceKey: row.sourceKey,
				status: row.status,
			}))
			const plan = planReconcileIssues(
				detected,
				existingLike,
				mappingSourceKeys,
				new Map(Arr.map(spanKeys, (row) => [row.attributeKey, row.usageCount] as const)),
			)
			const readStatus = new Map(Arr.map(existing, (row) => [row.id, row.status] as const))

			const now = yield* Clock.currentTimeMillis

			if (plan.inserts.length > 0) {
				const rows = Arr.map(plan.inserts, (insert): OrgRecommendationIssueInsert => ({
					id: decodeIssueIdSync(randomUUID()),
					orgId,
					number: insert.number,
					recommendationKey: insert.recommendationKey,
					kind: insert.kind,
					sourceKey: insert.sourceKey,
					canonicalKey: insert.canonicalKey ?? null,
					status: "open",
					usageCount: insert.usageCount,
					openedAt: now,
					updatedAt: now,
					resolvedAt: null,
				}))
				// A concurrent list already opened the same key; its row stands.
				yield* dbExecute((db) =>
					db.run(PG.insertInto(OrgRecommendationIssues).values(rows).onConflictDoNothing()),
				)
			}

			yield* Effect.forEach(
				plan.updates,
				(update) => {
					const fields: Partial<OrgRecommendationIssueInsert> = {
						updatedAt: now,
						...Option.match(Option.fromUndefinedOr(update.usageCount), {
							onNone: () => undefined,
							onSome: (usageCount) => ({ usageCount }),
						}),
						...Option.match(Option.fromUndefinedOr(update.nextStatus), {
							onNone: () => undefined,
							onSome: (nextStatus) => ({
								status: nextStatus,
								resolvedAt: nextStatus === "open" ? null : now,
							}),
						}),
					}
					// A status move applies only from the status the plan read: a dismissal or reopen
					// that landed since is the user's, and stands.
					const from = update.nextStatus === undefined ? undefined : readStatus.get(update.id)
					return dbExecute((db) =>
						db.run(
							PG.update(OrgRecommendationIssues)
								.set(fields)
								.where(($) => [
									$.orgId.eq(orgId),
									$.id.eq(update.id),
									...(from === undefined ? [] : [$.status.eq(from)]),
								]),
						),
					)
				},
				{ discard: true },
			)

			return yield* listResponse(orgId)
		})

		const setStatus = Effect.fn("RecommendationIssueService.setStatus")(function* (
			tenant: TenantContext,
			id: RecommendationIssueId,
			to: keyof typeof USER_TRANSITIONS,
			fields: Partial<OrgRecommendationIssueInsert>,
		) {
			const orgId = tenant.orgId
			yield* Effect.annotateCurrentSpan({ orgId, "maple.recommendation_issue.id": id })
			const existing = yield* dbExecute((db) =>
				db.run(
					PG.from(OrgRecommendationIssues)
						.select("id", "status")
						.where(($) => [$.orgId.eq(orgId), $.id.eq(id)])
						.limit(1),
				),
			)
			const current = existing[0]
			if (current === undefined) {
				yield* Effect.logWarning("Recommendation issue not found").pipe(
					Effect.annotateLogs({ issueId: id, orgId }),
				)
				return yield* new RecommendationIssueNotFoundError({
					id,
					message: "Recommendation not found",
				})
			}

			const refuse = (from: RecommendationIssueStatus) =>
				new RecommendationIssueTransitionError({
					id,
					from,
					to,
					message: `This recommendation is ${from}, so it cannot be ${to === "open" ? "reopened" : "dismissed"}.`,
				})
			// A repeated request (a double click, a retry) finds the issue already there.
			if (current.status === to) {
				const response = yield* listResponse(orgId)
				return { issues: response.issues, changed: false }
			}
			const allowed: ReadonlyArray<RecommendationIssueStatus> = USER_TRANSITIONS[to]
			if (!allowed.includes(current.status)) return yield* refuse(current.status)

			const now = yield* Clock.currentTimeMillis
			// Only from the status read: a reconcile or another user's move since then wins.
			// Run the transition and list reload in one transaction so a reload failure rolls back
			// the update rather than leaving a committed transition unaudited on retry.
			const updated = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						const moved = yield* db.run(
							PG.update(OrgRecommendationIssues)
								.set({ ...fields, updatedAt: now })
								.where(($) => [$.orgId.eq(orgId), $.id.eq(id), $.status.eq(current.status)])
								.returning("id"),
						)
						if (moved.length === 0) return null
						const rows = yield* db.run(
							PG.from(OrgRecommendationIssues)
								.select()
								.where(($) => [$.orgId.eq(orgId)])
								.orderBy(["number", "asc"]),
						)
						return Arr.map(rows, rowToIssue)
					}),
				),
			)
			if (updated !== null) {
				return { issues: updated, changed: true }
			}
			const latest = yield* dbExecute((db) =>
				db.run(
					PG.from(OrgRecommendationIssues)
						.select("status")
						.where(($) => [$.orgId.eq(orgId), $.id.eq(id)])
						.limit(1),
				),
			)
			const status = latest[0]?.status
			if (status !== undefined && status !== to) return yield* refuse(status)
			const response = yield* listResponse(orgId)
			return { issues: response.issues, changed: false }
		})

		// Dismissal closes the issue like reconcile's applied/resolved do, so it stamps resolvedAt too.
		const dismiss = (tenant: TenantContext, id: RecommendationIssueId) =>
			Clock.currentTimeMillis.pipe(
				Effect.flatMap((now) =>
					setStatus(tenant, id, "dismissed", { status: "dismissed", resolvedAt: now }),
				),
			)

		const reopen = (tenant: TenantContext, id: RecommendationIssueId) =>
			setStatus(tenant, id, "open", { status: "open", resolvedAt: null })

		return { listReconciled, dismiss, reopen } satisfies RecommendationIssueServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(WarehouseQueryService.layer))
}
