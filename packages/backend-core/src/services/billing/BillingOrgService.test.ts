import * as Policy from "@maple/domain/policy"
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Exit, Layer, Option, Schema, Array as Arr, String as Str } from "effect"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { EdgeCacheService, MemoryCacheBackendLive } from "@maple/cache"
import { OrgId, RoleName, UserId } from "@maple/domain/http"
import { executeSql, useFreshTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { seedOrgRow } from "@maple/backend-testing/test-two-orgs"
import { OrgMembershipService } from "@maple/backend-core/auth/OrgMembershipService"
import { AutumnClient, type AutumnResult } from "@maple/backend-core/billing/autumn-http"
import { OrganizationRegionService } from "@maple/backend-core/org/OrganizationRegionService"
import { OrganizationService } from "@maple/backend-core/org/OrganizationService"
import { ownBillingCustomer } from "./billing-customer"
import { BillingCustomerResolver } from "./BillingCustomerResolver"
import { BillingOrgService } from "./BillingOrgService"
import { runStorageMetering } from "./storage-metering"

/** Fetch bodies arrive as a string or, from the Effect HTTP client, as bytes. */
const requestBodyText = (body: RequestInit["body"]): string =>
	body instanceof Uint8Array ? new TextDecoder().decode(body) : typeof body === "string" ? body : ""

const freshDb = useFreshTestDb()

const orgId = Schema.decodeUnknownSync(OrgId)
const PAYER = orgId("org_payer")
const MEMBER = orgId("org_member")
const OTHER = orgId("org_other")
const USER = Schema.decodeSync(UserId)("user_admin")
const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER_ROLE = Policy.grantsOf(["org:member"])

interface World {
	/** Orgs whose Autumn customer holds the `billing_sub_orgs` flag. */
	enabled: Set<string>
	/** The caller's role in each org, as Clerk reports it. */
	roles: Map<string, string>
	/** Orgs served by another region. */
	elsewhere: Set<string>
	/** Each org's own subscriptions, as Autumn returns them. */
	subscriptions: Map<string, ReadonlyArray<Record<string, unknown>>>
	cancelled: Array<{ customerId: string; planId: string; action: string }>
	/** Autumn calls that cancel plans, each one request. */
	cancelCalls: number
	/** Fail every cancel request, the way an Autumn outage would. */
	cancelFails: boolean
	/** Refuse storage usage, the way an Autumn outage would. */
	storageFails: boolean
	/** Runs while a storage charge is on its way to Autumn. */
	onStorage: () => Promise<void>
	/** Every usage track sent to Autumn: customer, feature, value. */
	tracked: Array<{ customer: string; feature: string; value: number }>
}

const makeWorld = (overrides: Partial<World> = {}): World => ({
	enabled: new Set([PAYER, OTHER]),
	roles: new Map([
		[PAYER, "org:admin"],
		[OTHER, "org:admin"],
		[MEMBER, "org:admin"],
	]),
	elsewhere: new Set(),
	subscriptions: new Map(),
	cancelled: [],
	cancelCalls: 0,
	cancelFails: false,
	storageFails: false,
	onStorage: () => Promise.resolve(),
	tracked: [],
	...overrides,
})

const die = () => Effect.die(new Error("not used by this test"))

const customer = (world: World, id: string): AutumnResult => ({
	statusCode: 200,
	response: {
		id,
		subscriptions: world.subscriptions.get(id) ?? [],
		flags: world.enabled.has(id) ? { billing_sub_orgs: { featureId: "billing_sub_orgs" } } : {},
	},
})

const layerFor = (testDb: TestDb, world: World) =>
	Layer.effect(BillingOrgService, BillingOrgService.make).pipe(
		Layer.provideMerge(BillingCustomerResolver.layer),
		Layer.provide(
			Layer.mergeAll(
				Layer.succeed(AutumnClient, {
					getOrCreateCustomer: (customerId) => Effect.sync(() => customer(world, customerId)),
					cancelPlans: (customerId, cancels) =>
						Effect.sync((): AutumnResult => {
							world.cancelCalls += 1
							if (world.cancelFails) return { statusCode: 503, response: { message: "down" } }
							world.cancelled.push(...Arr.map(cancels, (cancel) => ({ customerId, ...cancel })))
							// Autumn stamps the cancellation, so the next read skips it.
							world.subscriptions.set(
								customerId,
								Arr.map(world.subscriptions.get(customerId) ?? [], (sub) =>
									Arr.some(cancels, (cancel) => cancel.planId === sub.planId)
										? { ...sub, canceledAt: 1 }
										: sub,
								),
							)
							return { statusCode: 200, response: {} }
						}),
					aggregateEvents: die,
					attach: die,
					previewAttach: die,
					openCustomerPortal: die,
					listCustomers: die,
					listPlans: die,
					applyReward: die,
					updateCustomerBillingControls: die,
					updateCustomerIdentity: die,
				}),
				Layer.mock(OrgMembershipService)({
					directory: "clerk",
					verify: (_userId, org) =>
						Effect.sync(() => {
							const role = world.roles.get(org)
							return role === undefined
								? Option.none()
								: Option.some({
										orgId: org,
										role: Schema.decodeSync(RoleName)(role),
										customPermissions: [],
									})
						}),
				}),
				Layer.succeed(OrganizationRegionService, {
					region: "us",
					ensureServedHere: () => Effect.void,
					servedHere: (org) => Effect.succeed(world.elsewhere.has(org) ? "elsewhere" : "here"),
					forget: () => Effect.void,
				}),
				Layer.succeed(OrganizationService, {
					create: die,
					chooseRegion: die,
					retrieve: (id) =>
						Effect.succeed({
							id,
							name: `Name of ${id}`,
							slug: null,
							imageUrl: null,
							createdAtMs: null,
						}),
				}),
				FetchHttpClient.layer,
			),
		),
		// Autumn's track route, recorded: the uptime monitor transfer goes through it.
		Layer.provideMerge(
			Layer.succeed(FetchHttpClient.Fetch, async (_input, init) => {
				const body = JSON.parse(requestBodyText(init?.body) || "{}")
				if (Str.startsWith("storage_")(body.feature_id)) {
					if (world.storageFails) return new Response("{}", { status: 503 })
					await world.onStorage()
				}
				world.tracked.push({
					customer: body.customer_id,
					feature: body.feature_id,
					value: body.value,
				})
				return new Response("{}", { status: 200 })
			}),
		),
		Layer.provide(EdgeCacheService.layer.pipe(Layer.provide(MemoryCacheBackendLive))),
		Layer.provide(testDb.layer),
		// Read when a track runs, so it has to reach the test's fiber.
		Layer.provideMerge(
			ConfigProvider.layer(ConfigProvider.fromUnknown({ AUTUMN_SECRET_KEY: "am_sk_test" })),
		),
	)

const run = <A, E>(
	world: World,
	effect: Effect.Effect<A, E, BillingOrgService | BillingCustomerResolver>,
	seed: (testDb: TestDb) => Effect.Effect<void> = () => Effect.void,
) => {
	const testDb = freshDb()
	return seed(testDb).pipe(Effect.andThen(effect), Effect.provide(layerFor(testDb, world)))
}

const linkMember = (to = PAYER) =>
	Effect.gen(function* () {
		const service = yield* BillingOrgService
		return yield* service.link({ orgId: MEMBER, userId: USER, permissions: ADMIN, billingOrgId: to })
	})

const rejection = <A, E extends { readonly _tag: string }>(exit: Exit.Exit<A, E>) =>
	Exit.isFailure(exit)
		? Option.match(Exit.findErrorOption(exit), {
				onNone: () => "defect",
				onSome: (error) =>
					"reason" in error && typeof error.reason === "string" ? error.reason : error._tag,
			})
		: "succeeded"

describe("BillingOrgService", () => {
	it.effect("bills a linked org to its billing org, and keeps billing writes with the payer", () =>
		Effect.gen(function* () {
			yield* run(
				makeWorld(),
				Effect.gen(function* () {
					const resolver = yield* BillingCustomerResolver
					const service = yield* BillingOrgService
					assert.strictEqual(yield* resolver.customerFor(MEMBER), ownBillingCustomer(MEMBER))

					const linked = yield* linkMember()
					assert.strictEqual(linked.role, "member")
					assert.strictEqual(linked.billingOrg.orgId, PAYER)
					assert.strictEqual(linked.billingOrg.name, "Name of org_payer")

					assert.strictEqual(yield* resolver.customerFor(MEMBER), ownBillingCustomer(PAYER))
					assert.strictEqual(yield* resolver.customerFor(PAYER), ownBillingCustomer(PAYER))
					const write = yield* Effect.exit(resolver.requireOwnBilling(MEMBER))
					assert.strictEqual(rejection(write), "@maple/http/errors/BillingManagedByBillingOrgError")
					assert.strictEqual(yield* resolver.requireOwnBilling(PAYER), ownBillingCustomer(PAYER))

					const payer = yield* service.account(PAYER)
					assert.strictEqual(payer.role, "billing_org")
					assert.deepStrictEqual(
						Arr.map(payer.members, (member) => member.orgId),
						[MEMBER],
					)
					assert.isNumber(payer.members[0]?.linkedAt)
				}),
			)

			// reads an unlinked org as standalone
			yield* run(
				makeWorld(),
				Effect.gen(function* () {
					const account = yield* (yield* BillingOrgService).account(OTHER)
					assert.strictEqual(account.role, "standalone")
					assert.strictEqual(account.billingOrg.orgId, OTHER)
					assert.deepStrictEqual(account.members, [])
				}),
			)

			{
				// cancels the linked org's own plans in one request, once
				const world = makeWorld({
					subscriptions: new Map([
						[
							MEMBER,
							[
								{ planId: "startup", status: "active" },
								{ planId: "openrouter_byok", status: "active", addOn: true },
								{ planId: "old", status: "active", canceledAt: 1 },
								// A downgrade the org scheduled before linking would start on its own card.
								{ planId: "hobby", status: "scheduled" },
								{ planId: "older", status: "expired" },
								{ planId: "free", status: "active", autoEnable: true },
							],
						],
					]),
				})
				yield* run(
					world,
					Effect.gen(function* () {
						yield* linkMember()
						// The same link again is a no-op, not a second round of cancellations.
						yield* linkMember()
						assert.deepStrictEqual(world.cancelled, [
							{ customerId: MEMBER, planId: "startup", action: "cancel_end_of_cycle" },
							{ customerId: MEMBER, planId: "openrouter_byok", action: "cancel_end_of_cycle" },
							{ customerId: MEMBER, planId: "hobby", action: "cancel_immediately" },
						])
						assert.strictEqual(world.cancelCalls, 1)
					}),
				)
			}
			{
				// leaves no link behind when the cancel fails, and a retry finishes it
				const world = makeWorld({
					cancelFails: true,
					subscriptions: new Map([[MEMBER, [{ planId: "startup", status: "active" }]]]),
				})
				yield* run(
					world,
					Effect.gen(function* () {
						const resolver = yield* BillingCustomerResolver
						const failed = yield* Effect.exit(linkMember())
						assert.isTrue(Exit.isFailure(failed))
						assert.isTrue(Option.isNone(yield* resolver.readLink(MEMBER)))
						// No link, so the member's monitors never left it.
						assert.deepStrictEqual(world.tracked, [])

						world.cancelFails = false
						assert.strictEqual((yield* linkMember()).role, "member")
						assert.deepStrictEqual(world.cancelled, [
							{ customerId: MEMBER, planId: "startup", action: "cancel_end_of_cycle" },
						])
					}),
					(testDb) => seedOrgRow(testDb, "uptime_monitors", "org_id", MEMBER).pipe(Effect.orDie),
				)
			}
		}),
	)

	it.effect("leaves a link made while the unlink was still billing storage", () => {
		const world = makeWorld()
		const testDb = freshDb()
		const sql = (statement: string) => executeSql(testDb, statement)
		return Effect.gen(function* () {
			yield* TestClock.setTime(Date.UTC(2026, 10, 25, 12))
			yield* Effect.promise(() =>
				sql(
					`INSERT INTO org_billing_links (org_id, billing_org_id, linked_by, created_at)
					 VALUES ('org_member', 'org_payer', 'user_a', '2026-11-20T12:00:00Z')`,
				),
			)
			yield* Effect.promise(() =>
				sql(
					`INSERT INTO ingest_storage_ledger (org_id, signal, day, retention_days, bytes)
					 VALUES ('org_member', 'traces', '2026-11-22T00:00:00Z', 30, 30000000000)`,
				),
			)
			world.onStorage = async () => {
				await sql(
					"UPDATE org_billing_links SET billing_org_id = 'org_other', created_at = '2026-11-25T12:00:00Z'",
				)
			}
			const service = yield* BillingOrgService
			const unlink = service.unlink({ orgId: MEMBER, permissions: ADMIN, memberOrgId: MEMBER })
			assert.strictEqual(
				rejection(yield* Effect.exit(unlink)),
				"@maple/http/errors/BillingAccountPersistenceError",
			)
			const account = yield* service.account(MEMBER)
			assert.deepStrictEqual([account.role, account.billingOrg.orgId], ["member", OTHER])
		}).pipe(Effect.provide(layerFor(testDb, world)))
	})

	it.effect("bills a member's storage so far to its billing org before the link goes", () => {
		const world = makeWorld({ storageFails: true })
		const now = Date.UTC(2026, 10, 25, 12)
		const testDb = freshDb()
		const sql = (statement: string) => Effect.promise(() => executeSql(testDb, statement))
		return Effect.gen(function* () {
			yield* TestClock.setTime(now)
			// Linked on the 23rd at noon: the 22nd and 23rd are the member's own, the 24th is the payer's.
			yield* sql(
				`INSERT INTO org_billing_links (org_id, billing_org_id, linked_by, created_at)
				 VALUES ('org_member', 'org_payer', 'user_a', '2026-11-23T12:00:00Z')`,
			)
			yield* sql(
				`INSERT INTO ingest_storage_ledger (org_id, signal, day, retention_days, bytes)
				 VALUES ('org_member', 'traces', '2026-11-22T00:00:00Z', 30, 30000000000),
				        ('org_other', 'traces', '2026-11-22T00:00:00Z', 30, 30000000000)`,
			)
			const service = yield* BillingOrgService
			const unlink = service.unlink({ orgId: MEMBER, permissions: ADMIN, memberOrgId: MEMBER })

			// Autumn refuses the days: the member stays linked, so nothing is lost or misbilled.
			assert.strictEqual(
				rejection(yield* Effect.exit(unlink)),
				"@maple/http/errors/BillingAccountPersistenceError",
			)
			assert.strictEqual((yield* service.account(MEMBER)).role, "member")

			world.storageFails = false
			assert.strictEqual((yield* unlink).role, "standalone")
			// A stranger's storage waits for the hourly tick.
			assert.deepStrictEqual(
				Arr.map(world.tracked, (track) => [track.customer, track.feature]),
				[
					[MEMBER, "storage_traces"],
					[MEMBER, "storage_traces"],
					[PAYER, "storage_traces"],
				],
			)
		}).pipe(Effect.provide(layerFor(testDb, world)))
	})

	it.effect("leaves a day the gateway may still add to for the hourly tick, billed once and whole", () => {
		const world = makeWorld()
		const testDb = freshDb()
		const sql = (statement: string) => Effect.promise(() => executeSql(testDb, statement))
		return Effect.gen(function* () {
			yield* TestClock.setTime(Date.UTC(2026, 10, 25, 0, 0, 1))
			yield* sql(
				`INSERT INTO org_billing_links (org_id, billing_org_id, linked_by, created_at)
				 VALUES ('org_member', 'org_payer', 'user_a', '2026-11-22T12:00:00Z')`,
			)
			yield* sql(
				`INSERT INTO ingest_storage_ledger (org_id, signal, day, retention_days, bytes)
				 VALUES ('org_member', 'traces', '2026-11-23T00:00:00Z', 1, 30000000000),
				        ('org_member', 'traces', '2026-11-24T00:00:00Z', 1, 30000000000)`,
			)
			const service = yield* BillingOrgService
			yield* service.unlink({ orgId: MEMBER, permissions: ADMIN, memberOrgId: MEMBER })
			// The gateway's last flush of the 24th lands after the unlink.
			yield* TestClock.adjust("20 seconds")
			yield* sql(
				"UPDATE ingest_storage_ledger SET bytes = bytes * 2 WHERE day = '2026-11-24T00:00:00Z'",
			)
			yield* TestClock.adjust("1 hour")
			yield* runStorageMetering.pipe(Effect.provide([testDb.layer, FetchHttpClient.layer]))
			assert.deepStrictEqual(
				Arr.map(world.tracked, (track) => [track.customer, track.value]),
				[
					[PAYER, 1],
					[MEMBER, 2],
				],
			)
		}).pipe(Effect.provide(layerFor(testDb, world)))
	})

	it.effect("two links at once make one cancel, one link and one monitor move", () =>
		Effect.gen(function* () {
			{
				const world = makeWorld({
					subscriptions: new Map([[MEMBER, [{ planId: "startup", status: "active" }]]]),
				})
				yield* run(
					world,
					Effect.gen(function* () {
						const results = yield* Effect.all([linkMember(), linkMember()], { concurrency: 2 })
						assert.deepStrictEqual(
							Arr.map(results, (account) => account.role),
							["member", "member"],
						)
						assert.strictEqual(world.cancelCalls, 1)
						const service = yield* BillingOrgService
						assert.deepStrictEqual(
							Arr.map(yield* service.members(PAYER), (row) => row.orgId),
							[MEMBER],
						)
						assert.deepStrictEqual(
							Arr.filter(world.tracked, (track) => track.feature === "uptime_monitors"),
							[
								{ customer: MEMBER, feature: "uptime_monitors", value: -1 },
								{ customer: PAYER, feature: "uptime_monitors", value: 1 },
							],
						)
					}),
					(testDb) => seedOrgRow(testDb, "uptime_monitors", "org_id", MEMBER).pipe(Effect.orDie),
				)
			}
			{
				// moves the member's monitors to the payer on link and back on unlink, once each
				const world = makeWorld()
				yield* run(
					world,
					Effect.gen(function* () {
						const service = yield* BillingOrgService
						yield* linkMember()
						yield* linkMember()
						yield* service.unlink({ orgId: MEMBER, permissions: ADMIN, memberOrgId: MEMBER })
						const monitorMoves = Arr.filter(
							world.tracked,
							(track) => track.feature === "uptime_monitors",
						)
						assert.deepStrictEqual(monitorMoves, [
							{ customer: MEMBER, feature: "uptime_monitors", value: -2 },
							{ customer: PAYER, feature: "uptime_monitors", value: 2 },
							// The repeated link finds the row and moves nothing.
							{ customer: PAYER, feature: "uptime_monitors", value: -2 },
							{ customer: MEMBER, feature: "uptime_monitors", value: 2 },
						])
					}),
					(testDb) =>
						Effect.all(
							[
								seedOrgRow(testDb, "uptime_monitors", "org_id", MEMBER),
								seedOrgRow(testDb, "uptime_monitors", "org_id", MEMBER),
							],
							{ discard: true },
						).pipe(Effect.orDie),
				)
			}
			{
				// refuses links the rules forbid
				const attempt = (
					world: World,
					input: { orgId: OrgId; billingOrgId: OrgId; permissions?: typeof ADMIN },
				) =>
					run(
						world,
						Effect.gen(function* () {
							const service = yield* BillingOrgService
							return yield* service.link({ userId: USER, permissions: ADMIN, ...input })
						}),
					).pipe(Effect.exit, Effect.map(rejection))

				assert.strictEqual(
					yield* attempt(makeWorld(), { orgId: MEMBER, billingOrgId: MEMBER }),
					"same_org",
				)
				assert.strictEqual(
					yield* attempt(makeWorld({ roles: new Map([[PAYER, "org:member"]]) }), {
						orgId: MEMBER,
						billingOrgId: PAYER,
					}),
					"not_admin_of_billing_org",
				)
				assert.strictEqual(
					yield* attempt(makeWorld({ roles: new Map() }), { orgId: MEMBER, billingOrgId: PAYER }),
					"not_admin_of_billing_org",
				)
				assert.strictEqual(
					yield* attempt(makeWorld({ enabled: new Set() }), { orgId: MEMBER, billingOrgId: PAYER }),
					"not_enabled",
				)
				assert.strictEqual(
					yield* attempt(makeWorld({ elsewhere: new Set([PAYER]) }), {
						orgId: MEMBER,
						billingOrgId: PAYER,
					}),
					"region_mismatch",
				)
				assert.strictEqual(
					yield* attempt(makeWorld(), {
						orgId: MEMBER,
						billingOrgId: PAYER,
						permissions: MEMBER_ROLE,
					}),
					"@maple/http/errors/BillingForbiddenError",
				)
			}
		}),
	)

	it.effect(
		"keeps billing one level deep and lets the member leave or the payer let it go, and nobody else",
		() =>
			Effect.gen(function* () {
				yield* run(
					makeWorld(),
					Effect.gen(function* () {
						const service = yield* BillingOrgService
						yield* linkMember()
						// A member cannot pay for others, a payer cannot be billed elsewhere, and a member
						// cannot move to a second payer without leaving the first.
						const throughMember = yield* Effect.exit(
							service.link({
								orgId: OTHER,
								userId: USER,
								permissions: ADMIN,
								billingOrgId: MEMBER,
							}),
						)
						assert.strictEqual(rejection(throughMember), "billing_org_is_member")
						const payerElsewhere = yield* Effect.exit(
							service.link({
								orgId: PAYER,
								userId: USER,
								permissions: ADMIN,
								billingOrgId: OTHER,
							}),
						)
						assert.strictEqual(rejection(payerElsewhere), "org_is_billing_org")
						assert.strictEqual(rejection(yield* Effect.exit(linkMember(OTHER))), "already_linked")
					}),
				)

				yield* run(
					makeWorld(),
					Effect.gen(function* () {
						const resolver = yield* BillingCustomerResolver
						const service = yield* BillingOrgService
						yield* linkMember()

						const stranger = yield* Effect.exit(
							service.unlink({ orgId: OTHER, permissions: ADMIN, memberOrgId: MEMBER }),
						)
						assert.strictEqual(rejection(stranger), "not_a_member")
						const nonAdmin = yield* Effect.exit(
							service.unlink({ orgId: PAYER, permissions: MEMBER_ROLE, memberOrgId: MEMBER }),
						)
						assert.strictEqual(rejection(nonAdmin), "@maple/http/errors/BillingForbiddenError")

						const payer = yield* service.unlink({
							orgId: PAYER,
							permissions: ADMIN,
							memberOrgId: MEMBER,
						})
						assert.strictEqual(payer.role, "standalone")
						assert.strictEqual(yield* resolver.customerFor(MEMBER), ownBillingCustomer(MEMBER))

						yield* linkMember()
						const left = yield* service.unlink({
							orgId: MEMBER,
							permissions: ADMIN,
							memberOrgId: MEMBER,
						})
						assert.strictEqual(left.role, "standalone")
						assert.strictEqual(yield* resolver.customerFor(MEMBER), ownBillingCustomer(MEMBER))
					}),
				)
			}),
	)
})
