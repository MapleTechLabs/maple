import { randomUUID } from "node:crypto"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import { CostServiceLinks, type CostServiceLinkRow } from "@maple/db/tables"
import {
	COST_SERVICE_LINKS_MAX,
	COST_SERVICE_LINKS_MAX_BYTES,
	costServiceLinkBytes,
} from "@maple/domain/cost"
import {
	CloudCostPersistenceError,
	type CostServiceLink,
	CostServiceLinkLimitError,
	CostServiceLinkNotFoundError,
	type CostServiceLinkPutRequest,
} from "@maple/domain/http"
import { CostServiceLinkId, type OrgId, type UserId } from "@maple/primitives"
import { Number as Num, Array as Arr, Clock, Context, Effect, Layer } from "effect"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend/platform/db-execute"

export interface CostServiceLinksServiceApi {
	/** The org's links, by matched field then value. */
	readonly list: (orgId: OrgId) => Effect.Effect<ReadonlyArray<CostServiceLink>, CloudCostPersistenceError>
	readonly put: (
		orgId: OrgId,
		input: CostServiceLinkPutRequest,
		updatedBy: UserId,
	) => Effect.Effect<CostServiceLink, CloudCostPersistenceError | CostServiceLinkLimitError>
	readonly remove: (
		orgId: OrgId,
		id: CostServiceLinkId,
	) => Effect.Effect<CostServiceLinkId, CloudCostPersistenceError | CostServiceLinkNotFoundError>
}

const toPersistenceError = makePersistenceErrorMapper(
	CloudCostPersistenceError,
	"Cost service links persistence failed",
)

/**
 * The org's links as a cost read applies them (`CostServiceLinkRule`). A stable order keeps the
 * compiled SQL, and so the cached answer, the same between reads.
 */
export const serviceLinkRulesQuery = (orgId: OrgId) =>
	PG.from(CostServiceLinks)
		.select("match", "value", "serviceName")
		.where(($) => [$.orgId.eq(orgId)])
		.orderBy(["match", "asc"], ["value", "asc"])

/** Whether a read narrows by service, and so needs the links to resolve one. */
export const filtersByService = (filters: { readonly service?: ReadonlyArray<string> } | undefined) =>
	(filters?.service ?? []).length > 0

const toLink = (row: CostServiceLinkRow): CostServiceLink => ({
	id: row.id,
	match: row.match,
	value: row.value,
	serviceName: row.serviceName,
	updatedAt: row.updatedAt,
})

export class CostServiceLinksService extends Context.Service<
	CostServiceLinksService,
	CostServiceLinksServiceApi
>()("@maple/backend/services/cost/CostServiceLinksService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const dbExecute = makeDbExecute(database, "CostServiceLinksService", toPersistenceError)

		const rows = (orgId: OrgId) =>
			dbExecute((db) =>
				db.run(
					PG.from(CostServiceLinks)
						.select()
						.where(($) => [$.orgId.eq(orgId)])
						.orderBy(["match", "asc"], ["value", "asc"]),
				),
			)

		const list = Effect.fn("CostServiceLinksService.list")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const stored = yield* rows(orgId)
			return Arr.map(stored, toLink)
		})

		const put = Effect.fn("CostServiceLinksService.put")(function* (
			orgId: OrgId,
			input: CostServiceLinkPutRequest,
			updatedBy: UserId,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.cost.link_match": input.match })
			const now = yield* Clock.currentTimeMillis
			const row = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						// One writer per org at a time: two new links cannot both pass the cap's count.
						yield* db.execute(
							Orm.sql`select pg_advisory_xact_lock(hashtext(${orgId}), hashtext('cost_service_links'))`,
						)
						const held = yield* db.run(
							PG.from(CostServiceLinks)
								.select("match", "value", "serviceName")
								.where(($) => [$.orgId.eq(orgId)]),
						)
						// Moving a held value to another service adds no link: it replaces that one.
						const others = Arr.filter(
							held,
							(link) => !(link.match === input.match && link.value === input.value),
						)
						if (others.length === held.length && held.length >= COST_SERVICE_LINKS_MAX) {
							return yield* new CostServiceLinkLimitError({
								message: `An organization can hold at most ${COST_SERVICE_LINKS_MAX} service links.`,
							})
						}
						// Every read by service inlines all the links: together they must fit its query.
						const bytes = Arr.reduce(others, costServiceLinkBytes(input), (sum, link) =>
							Num.sum(sum, costServiceLinkBytes(link)),
						)
						if (bytes > COST_SERVICE_LINKS_MAX_BYTES) {
							return yield* new CostServiceLinkLimitError({
								message:
									"The organization's service links are too long in total. Remove a link, or use shorter names.",
							})
						}
						const [saved] = yield* db.run(
							PG.insertInto(CostServiceLinks)
								.values({
									id: CostServiceLinkId.make(randomUUID()),
									orgId,
									match: input.match,
									value: input.value,
									serviceName: input.serviceName,
									createdAt: now,
									updatedAt: now,
									updatedBy,
								})
								.onConflictDoUpdate({
									target: ["orgId", "match", "value"],
									set: { serviceName: input.serviceName, updatedAt: now, updatedBy },
								})
								.returning(),
						)
						if (saved === undefined) {
							return yield* new CloudCostPersistenceError({ message: "The link was not saved" })
						}
						return saved
					}),
				),
			)
			return toLink(row)
		})

		const remove = Effect.fn("CostServiceLinksService.remove")(function* (
			orgId: OrgId,
			id: CostServiceLinkId,
		) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const deleted = yield* dbExecute((db) =>
				db.run(
					PG.deleteFrom(CostServiceLinks)
						.where(($) => [$.orgId.eq(orgId), $.id.eq(id)])
						.returning(($) => ({ id: $.id })),
				),
			)
			if (deleted.length === 0) {
				return yield* new CostServiceLinkNotFoundError({
					linkId: id,
					message: "Service link not found",
				})
			}
			return id
		})

		return { list, put, remove } satisfies CostServiceLinksServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}
