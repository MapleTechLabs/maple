import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Layer, Order, Schema } from "effect"
import { TestClock } from "effect/testing"
import { EdgeCacheService, MemoryCacheBackendLive } from "@maple/cache"
import { OrgBillingLinks } from "@maple/db/tables"
import { OrgId, UserId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { AutumnClient, type AutumnResult } from "@maple/backend-core/billing/autumn-http"
import { PAID_ORGS_FRESH_MS, PAID_ORGS_RETRY_MS, PaidOrgs } from "./PaidOrgs"

const freshDb = useFreshTestDb()
const orgId = Schema.decodeUnknownSync(OrgId)

const customer = (id: string | null, ...subscriptions: ReadonlyArray<Record<string, unknown>>) => ({
	id,
	subscriptions,
})
const STARTUP = { planId: "startup", status: "active", addOn: false, autoEnable: false }

interface World {
	pages: ReadonlyArray<ReadonlyArray<ReturnType<typeof customer>>>
	isDown: boolean
	readonly cursors: Array<string | undefined>
}

const makeWorld = (...pages: World["pages"]): World => ({ pages, isDown: false, cursors: [] })

/** Autumn's list, paged: a page's cursor is the index of the next one. */
const listCustomers = (world: World, cursor: string | undefined) =>
	Effect.sync((): AutumnResult => {
		world.cursors.push(cursor)
		if (world.isDown) return { statusCode: 503, response: { message: "down" } }
		const index = Number(cursor ?? 0)
		return {
			statusCode: 200,
			response: {
				list: world.pages[index] ?? [],
				nextCursor: index + 1 < world.pages.length ? String(index + 1) : null,
			},
		}
	})

const run = <A, E>(world: World, effect: Effect.Effect<A, E, PaidOrgs | Database>) =>
	effect.pipe(
		Effect.provide(
			Layer.effect(PaidOrgs, PaidOrgs.make).pipe(
				Layer.provideMerge(freshDb().layer),
				Layer.provide(
					Layer.mergeAll(
						Layer.mock(AutumnClient)({
							listCustomers: ({ cursor }) => listCustomers(world, cursor),
						}),
						EdgeCacheService.layer.pipe(Layer.provide(MemoryCacheBackendLive)),
					),
				),
			),
		),
	)

const paidOrgs = Effect.gen(function* () {
	const paying = yield* (yield* PaidOrgs).list
	return Arr.sort(Arr.fromIterable(paying), Order.String)
})

const link = (member: string, payer: string) =>
	Effect.gen(function* () {
		const database = yield* Database
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(OrgBillingLinks).values({
					orgId: orgId(member),
					billingOrgId: orgId(payer),
					linkedBy: UserId.make("user_admin"),
					createdAt: 0,
				}),
			),
		)
	})

describe("PaidOrgs", () => {
	it.effect("lists only orgs with an active paid plan, from every page", () => {
		const world = makeWorld(
			[
				customer("org_startup", STARTUP),
				customer("org_past_due", { ...STARTUP, pastDue: true }),
				customer("org_custom", { ...STARTUP, planId: "acme_custom" }),
				customer("org_trial", { ...STARTUP, planId: "trial" }),
				customer("org_none"),
				customer("org_lapsed", { ...STARTUP, status: "expired" }),
			],
			[
				customer("org_free", { ...STARTUP, planId: "free" }),
				customer("org_legacy_free", { ...STARTUP, planId: "free_v1", plan: { name: "Free" } }),
				customer("org_addon", { ...STARTUP, planId: "openrouter_byok", addOn: true }),
				customer(null, STARTUP),
				customer("org_second_page", { planId: "starter", status: "active" }),
			],
		)
		return run(
			world,
			Effect.gen(function* () {
				assert.deepStrictEqual(yield* paidOrgs, [
					orgId("org_custom"),
					orgId("org_past_due"),
					orgId("org_second_page"),
					orgId("org_startup"),
				])
				assert.deepStrictEqual(world.cursors, [undefined, "1"])
			}),
		)
	})

	it.effect("counts a member org by its billing org's plan", () =>
		run(
			makeWorld([
				customer("org_payer", STARTUP),
				customer("org_unpaid"),
				// Its own plan runs out the period it paid for, but the org it bills to pays nothing.
				customer("org_member_of_unpaid", STARTUP),
			]),
			Effect.gen(function* () {
				yield* link("org_member", "org_payer")
				yield* link("org_member_of_unpaid", "org_unpaid")
				assert.deepStrictEqual(yield* paidOrgs, [orgId("org_member"), orgId("org_payer")])
			}),
		),
	)

	it.effect("serves one list for five minutes and keeps the last one while billing is down", () => {
		const world = makeWorld([customer("org_a", STARTUP)])
		return run(
			world,
			Effect.gen(function* () {
				assert.deepStrictEqual(yield* paidOrgs, [orgId("org_a")])
				world.pages = [[customer("org_b", STARTUP)]]
				yield* TestClock.adjust(PAID_ORGS_FRESH_MS - 1)
				assert.deepStrictEqual(yield* paidOrgs, [orgId("org_a")])
				assert.strictEqual(world.cursors.length, 1)

				world.isDown = true
				yield* TestClock.adjust(1)
				assert.deepStrictEqual(yield* paidOrgs, [orgId("org_a")])
				assert.strictEqual(world.cursors.length, 2)
				// The outage costs one caller a minute the wait, not every one.
				yield* TestClock.adjust(PAID_ORGS_RETRY_MS - 1)
				assert.deepStrictEqual(yield* paidOrgs, [orgId("org_a")])
				assert.strictEqual(world.cursors.length, 2)

				yield* TestClock.adjust(1)
				// An answer with nobody paying is as broken as no answer.
				world.isDown = false
				world.pages = [[customer("org_a")]]
				assert.deepStrictEqual(yield* paidOrgs, [orgId("org_a")])

				assert.strictEqual(world.cursors.length, 3)

				yield* TestClock.adjust(PAID_ORGS_RETRY_MS)
				world.pages = [[customer("org_b", STARTUP)]]
				assert.deepStrictEqual(yield* paidOrgs, [orgId("org_b")])
			}),
		)
	})

	it.effect("stops using a list a day after it was read, however often a refresh failed", () => {
		const world = makeWorld([customer("org_a", STARTUP)])
		return run(
			world,
			Effect.gen(function* () {
				yield* paidOrgs
				world.isDown = true
				yield* TestClock.adjust("23 hours")
				assert.deepStrictEqual(yield* paidOrgs, [orgId("org_a")])
				yield* TestClock.adjust("1 hour")
				const error = yield* Effect.flip(paidOrgs)
				assert.strictEqual(error._tag, "@maple/http/errors/BillingUpstreamError")
			}),
		)
	})

	it.effect("fails when billing is down and no list was ever read", () => {
		const world = makeWorld()
		world.isDown = true
		return run(
			world,
			Effect.gen(function* () {
				const error = yield* Effect.flip((yield* PaidOrgs).list)
				assert.strictEqual(error._tag, "@maple/http/errors/BillingUpstreamError")
			}),
		)
	})
})
