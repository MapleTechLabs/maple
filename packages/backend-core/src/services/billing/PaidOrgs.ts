import {
	type BillingAccountPersistenceError,
	type BillingNotConfiguredError,
	BillingUpstreamError,
	OrgId,
} from "@maple/domain/http"
import { aiCardGateOf } from "@maple/domain/billing"
import { EdgeCacheService, sharedAcrossPartitions } from "@maple/cache"
import { OrgBillingLinks } from "@maple/db/tables"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Array as Arr, Clock, Context, Effect, Layer, Number as Num, Option, Schema, Stream } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { decodeUpstream, ensureOk } from "./autumn-client"
import { AutumnClient } from "./autumn-http"
import { toBillingAccountPersistenceError } from "./BillingCustomerResolver"

export const PAID_ORGS_CACHE_BUCKET = "paid-orgs"
const PAID_ORGS_CACHE_KEY = "all"
/** How long a list is served before it is read again: a new plan counts within this window. */
export const PAID_ORGS_FRESH_MS = 300_000
/** How long after a failed read before the next one, so an outage does not cost every caller a wait. */
export const PAID_ORGS_RETRY_MS = 60_000
/** How long the last good list stands in while billing cannot be read. */
const PAID_ORGS_KEPT_MS = 86_400_000
// A miss costs a whole customer list, so wait longer for the cache than the 40 ms default.
const PAID_ORGS_READ_TIMEOUT_MS = 1_000

const CustomerPage = Schema.Struct({
	list: Schema.Array(
		Schema.Struct({
			id: Schema.NullOr(Schema.String),
			subscriptions: Schema.Array(
				Schema.Struct({
					planId: Schema.optionalKey(Schema.NullOr(Schema.String)),
					plan: Schema.optionalKey(
						Schema.NullOr(
							Schema.Struct({ name: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
						),
					),
					status: Schema.optionalKey(Schema.NullOr(Schema.String)),
					addOn: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
					autoEnable: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
				}),
			),
		}),
	),
	nextCursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const Snapshot = Schema.Struct({
	readAt: Schema.Number,
	/** When it is next read again: later than usual after a failed read. */
	refreshAt: Schema.Number,
	orgIds: Schema.Array(OrgId),
})
const decodeSnapshot = Schema.decodeUnknownOption(Snapshot)
const decodeOrgId = Schema.decodeUnknownOption(OrgId)

export type PaidOrgsError = BillingUpstreamError | BillingNotConfiguredError | BillingAccountPersistenceError

export interface PaidOrgsApi {
	/**
	 * Every org with an active paid plan, its own or its billing org's, by the rule that turns on
	 * Maple AI (`aiCardGateOf`): a trial does not count, a past-due plan does.
	 */
	readonly list: Effect.Effect<ReadonlySet<OrgId>, PaidOrgsError>
}

/** Which orgs pay, for work Maple runs on its own across all of them. */
export class PaidOrgs extends Context.Service<PaidOrgs, PaidOrgsApi>()(
	"@maple/backend/services/billing/PaidOrgs",
	{
		make: Effect.gen(function* () {
			const autumn = yield* AutumnClient
			const database = yield* Database
			// The same list for every caller, so never filed under a caller's cache partition.
			const edgeCache = yield* Effect.map(EdgeCacheService, sharedAcrossPartitions)
			const dbExecute = makeDbExecute(database, "PaidOrgs", toBillingAccountPersistenceError)

			const payingCustomers = Stream.paginate(Option.none<string>(), (cursor: Option.Option<string>) =>
				autumn.listCustomers({ cursor: Option.getOrUndefined(cursor) }).pipe(
					Effect.flatMap(ensureOk),
					Effect.flatMap((response) => decodeUpstream(CustomerPage, response)),
					Effect.map((page) => {
						const next = Option.fromNullishOr(page.nextCursor)
						return [
							Arr.filter(page.list, (customer) =>
								Option.isNone(aiCardGateOf(customer.subscriptions)),
							),
							Option.map(next, Option.some),
						] as const
					}),
				),
			).pipe(
				Stream.runCollect,
				Effect.map(Arr.flatMap((customer) => Option.toArray(decodeOrgId(customer.id)))),
				// Nobody paying is a broken answer, not a reason to stop serving everyone.
				Effect.filterOrFail(
					Arr.isReadonlyArrayNonEmpty,
					() => new BillingUpstreamError({ message: "Autumn listed no paying customer" }),
				),
			)

			const links = dbExecute((db) =>
				db.run(
					PG.from(OrgBillingLinks).select(($) => ({
						orgId: $.orgId,
						billingOrgId: $.billingOrgId,
					})),
				),
			)

			const read = Effect.gen(function* () {
				const [customers, linked] = yield* Effect.all([payingCustomers, links], { concurrency: 2 })
				const paying = new Set<OrgId>(customers)
				const members = new Set(Arr.map(linked, (link) => link.orgId))
				// A member org is paid for by its billing org, whatever its own customer says.
				return [
					...Arr.filter(customers, (orgId) => !members.has(orgId)),
					...Arr.map(
						Arr.filter(linked, (link) => paying.has(link.billingOrgId)),
						(link) => link.orgId,
					),
				]
			})

			const cached = edgeCache
				.rawGetDetailed<unknown>(PAID_ORGS_CACHE_BUCKET, PAID_ORGS_CACHE_KEY, {
					readTimeoutMs: PAID_ORGS_READ_TIMEOUT_MS,
				})
				.pipe(
					Effect.map(({ value }) => Option.flatMap(value, decodeSnapshot)),
					Effect.orElseSucceed(() => Option.none<typeof Snapshot.Type>()),
				)

			/** Kept until a day after it was read, however often it is written again. */
			const keep = (snapshot: typeof Snapshot.Type, now: number) =>
				edgeCache
					.rawPut(
						PAID_ORGS_CACHE_BUCKET,
						PAID_ORGS_CACHE_KEY,
						snapshot,
						Math.ceil(
							Num.divideUnsafe(
								Num.subtract(Num.sum(snapshot.readAt, PAID_ORGS_KEPT_MS), now),
								1000,
							),
						),
					)
					.pipe(Effect.ignore)

			const refresh = Effect.gen(function* () {
				const orgIds = yield* read
				const readAt = yield* Clock.currentTimeMillis
				yield* keep({ readAt, refreshAt: Num.sum(readAt, PAID_ORGS_FRESH_MS), orgIds }, readAt)
				return orgIds
			})

			const isUsableAt =
				(now: number) =>
				({ readAt }: typeof Snapshot.Type) =>
					now < Num.sum(readAt, PAID_ORGS_KEPT_MS)

			const list = Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis
				const snapshot = yield* cached
				if (Option.isSome(snapshot) && now < snapshot.value.refreshAt)
					return new Set(snapshot.value.orgIds)
				const fallback = (error: PaidOrgsError) =>
					Effect.gen(function* () {
						// The failed read can take a while, so the list's age is checked again.
						const failedAt = yield* Clock.currentTimeMillis
						const last = Option.filter(snapshot, isUsableAt(failedAt))
						if (Option.isNone(last)) return yield* error
						yield* Effect.logWarning(
							"Paying organizations could not be read; using the last list",
						).pipe(Effect.annotateLogs({ error: error._tag }))
						yield* keep(
							{ ...last.value, refreshAt: Num.sum(failedAt, PAID_ORGS_RETRY_MS) },
							failedAt,
						)
						return last.value.orgIds
					})
				const orgIds = yield* refresh.pipe(Effect.catch(fallback))
				return new Set(orgIds)
			}).pipe(Effect.withSpan("PaidOrgs.list"))

			return { list } satisfies PaidOrgsApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(AutumnClient.layer))
}
