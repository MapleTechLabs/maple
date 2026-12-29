import { at } from "@maple/backend-testing/indexed"
import * as Policy from "@maple/domain/policy"
import { randomUUID } from "node:crypto"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { vi } from "vitest"
import {
	ConfigProvider,
	Deferred,
	Effect,
	Exit,
	Fiber,
	Layer,
	Number as Num,
	Option,
	Schema,
	Array as Arr,
	Record as Rec,
} from "effect"
import { TestClock } from "effect/testing"
import { FetchHttpClient } from "effect/http"
import { EdgeCacheService, MemoryCacheBackendLive } from "@maple/cache"
import * as PG from "@maple-dev/effect-orm/postgres"
import { ErrorIssueVerifications, OrgErasures, PlanetscaleDatabases } from "@maple/db/tables"
import {
	BillingForbiddenError,
	BillingNotConfiguredError,
	EnterpriseSsoUnavailableError,
	IntegrationsPersistenceError,
	OrganizationForbiddenError,
	OrganizationPersistenceError,
	OrganizationProviderError,
	OrgId,
	RoleName,
} from "@maple/domain/http"
import { ErrorIssueId, ErrorIssuePullRequestId, ErrorIssueVerificationId } from "@maple/primitives"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { Env } from "@maple/backend-platform/Env"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend-testing/test-pglite"
import { countOrgRows, ORG_A, ORG_B, seedOrgRow, USER_A } from "@maple/backend-testing/test-two-orgs"
import {
	fakeOffboardingProviders,
	OFFBOARDED_PROVIDERS,
	type FakeOffboardingOptions,
	type OffboardedProvider,
} from "@maple/backend-integrations/offboarding-providers-test-support"
import { OrgMembershipService } from "@maple/backend-core/auth/OrgMembershipService"
import { AutumnClient } from "@maple/backend-core/billing/autumn-http"
import { DELETION_RESERVATION_TTL_MS } from "@maple/backend-core/billing/billing-link-rows"
import { BillingCustomerResolver } from "@maple/backend-core/billing/BillingCustomerResolver"
import { BillingOrgService } from "@maple/backend-core/billing/BillingOrgService"
import { IntegrationOffboardingService } from "@maple/backend-integrations/IntegrationOffboardingService"
import {
	EnterpriseSsoService,
	type EnterpriseSsoServiceApi,
} from "@maple/backend-core/org/enterprise-sso/EnterpriseSsoService"
import { OrganizationDeletionService } from "./OrganizationDeletionService"
import { OrganizationRegionService } from "@maple/backend-core/org/OrganizationRegionService"
import { ORG_DELETE_REGISTRY, OrganizationService } from "@maple/backend-core/org/OrganizationService"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

type RemoveSso = EnterpriseSsoServiceApi["removeForDeletedOrganization"]

/** The real offboarding steps over integration services that reach no vendor. */
const offboardingOver = (options: FakeOffboardingOptions) =>
	Layer.effect(IntegrationOffboardingService, IntegrationOffboardingService.make).pipe(
		Layer.provide(fakeOffboardingProviders(options)),
	)

const nothingConnected = offboardingOver({ teardown: () => Effect.void })

/** An Autumn holding each customer's subscriptions; `down` refuses every cancel. */
const fakeAutumn = (subscriptions: Record<string, ReadonlyArray<Record<string, unknown>>> = {}) => {
	const state = {
		subscriptions: { ...subscriptions },
		down: false,
		cancelled: [] as Array<{ customerId: string; planId: string; action: string }>,
	}
	const layer = Layer.mock(AutumnClient)({
		getOrCreateCustomer: (id) =>
			Effect.sync(() => ({
				statusCode: 200,
				response: { id, subscriptions: state.subscriptions[id] ?? [] },
			})),
		cancelPlans: (customerId, cancels) =>
			Effect.sync(() => {
				if (state.down) return { statusCode: 503, response: { message: "down" } }
				state.cancelled.push(...Arr.map(cancels, (cancel) => ({ customerId, ...cancel })))
				state.subscriptions[customerId] = Arr.map(state.subscriptions[customerId] ?? [], (sub) =>
					Arr.some(cancels, (cancel) => cancel.planId === sub.planId)
						? { ...sub, canceledAt: 1 }
						: sub,
				)
				return { statusCode: 200, response: {} }
			}),
	})
	return { state, layer }
}

// The region service is irrelevant to delete; `servesAll` spares it the edge cache.
const makeLayer = (
	testDb: TestDb,
	removeSso: RemoveSso = () => Effect.void,
	offboarding: Layer.Layer<IntegrationOffboardingService> = nothingConnected,
	autumn: Layer.Layer<AutumnClient> = fakeAutumn().layer,
) =>
	Layer.effect(OrganizationDeletionService, OrganizationDeletionService.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				OrganizationRegionService.servesAll,
				Layer.mock(EnterpriseSsoService)({ removeForDeletedOrganization: removeSso }),
				offboarding,
				autumn,
				FetchHttpClient.layer,
			),
		),
		Layer.provide(testDb.layer),
		Layer.provide(Env.layer),
		Layer.provide(
			ConfigProvider.layer(
				ConfigProvider.fromUnknown({
					PORT: "3474",
					MCP_PORT: "3475",
					TINYBIRD_HOST: "https://api.tinybird.co",
					TINYBIRD_TOKEN: "test-token",
					// Self-hosted: no Clerk, so delete touches nothing but Postgres.
					MAPLE_AUTH_MODE: "self_hosted",
					MAPLE_ROOT_PASSWORD: "test-root-password",
					MAPLE_DEFAULT_ORG_ID: "default",
					MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
					MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
				}),
			),
		),
	)

const role = Schema.decodeUnknownSync(RoleName)
const TEST_NOW_MS = Date.UTC(2026, 6, 6, 9, 0, 0)

/** Every purged table with the column that ties its rows to an org. */
const purgedTables = [
	...Arr.map(ORG_DELETE_REGISTRY.orgScoped, (table) => ({ name: table.ddl.table.name, column: "org_id" })),
	...Arr.map(ORG_DELETE_REGISTRY.approvedOrgScoped, (table) => ({
		name: table.ddl.table.name,
		column: "approved_org_id",
	})),
]

/** One row per purged table for each org; returns per-table counts for both. */
const seedBothOrgs = (testDb: TestDb) =>
	Effect.forEach(
		purgedTables,
		(table) =>
			Effect.all([
				seedOrgRow(testDb, table.name, table.column, ORG_A),
				seedOrgRow(testDb, table.name, table.column, ORG_B),
			]),
		{ discard: true },
	)

const countsFor = (testDb: TestDb, orgId: OrgId) =>
	Effect.forEach(purgedTables, (table) =>
		countOrgRows(testDb, table.name, table.column, orgId).pipe(
			Effect.map((count) => [table.name, count] as const),
		),
	).pipe(Effect.map((entries) => Rec.fromEntries(entries)))

const everyTableAt = (count: number) => Rec.fromEntries(Arr.map(purgedTables, (table) => [table.name, count]))

describe("OrganizationDeletionService.delete", () => {
	it.effect("purges every registered table for the deleted org and leaves the other org intact", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(TEST_NOW_MS)
			{
				const testDb = createTestDb(trackedDbs)
				yield* Effect.gen(function* () {
					// An empty registry would make every assertion below vacuous.
					assert.isAbove(purgedTables.length, 0)
					yield* seedBothOrgs(testDb)
					// The seed must actually land in every table, or "B is intact" proves nothing.
					assert.deepStrictEqual(yield* countsFor(testDb, ORG_A), everyTableAt(1))
					assert.deepStrictEqual(yield* countsFor(testDb, ORG_B), everyTableAt(1))

					const organizations = yield* OrganizationDeletionService
					yield* organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")]))

					assert.deepStrictEqual(yield* countsFor(testDb, ORG_A), everyTableAt(0))
					assert.deepStrictEqual(yield* countsFor(testDb, ORG_B), everyTableAt(1))
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// refuses a non-admin and deletes nothing
				const testDb = createTestDb(trackedDbs)
				yield* Effect.gen(function* () {
					yield* seedBothOrgs(testDb)
					const organizations = yield* OrganizationDeletionService

					const exit = yield* Effect.exit(
						organizations.delete(ORG_A, Policy.grantsOf([role("org:member")])),
					)

					assert.isTrue(Exit.isFailure(exit))
					assert.instanceOf(
						Option.getOrUndefined(Exit.findErrorOption(exit)),
						OrganizationForbiddenError,
					)
					assert.deepStrictEqual(yield* countsFor(testDb, ORG_A), everyTableAt(1))
					assert.deepStrictEqual(yield* countsFor(testDb, ORG_B), everyTableAt(1))
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// refuses to delete an org other orgs are billed through
				const testDb = createTestDb(trackedDbs)
				yield* Effect.gen(function* () {
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							"INSERT INTO org_billing_links (org_id, billing_org_id, linked_by, created_at) VALUES ($1, $2, 'user_a', now())",
							[ORG_B, ORG_A],
						),
					)
					const organizations = yield* OrganizationDeletionService

					const exit = yield* Effect.exit(
						organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")])),
					)
					assert.instanceOf(
						Option.getOrUndefined(Exit.findErrorOption(exit)),
						OrganizationForbiddenError,
					)

					// The member itself can still go, and takes its link with it.
					yield* organizations.delete(ORG_B, Policy.grantsOf([role("org:admin")]))
					assert.strictEqual(
						yield* countOrgRows(testDb, "org_billing_links", "billing_org_id", ORG_A),
						0,
					)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// removes the org's single sign-on before its rows, and keeps the rows when that fails
				const testDb = createTestDb(trackedDbs)
				const clerk = { down: true }
				// What the SSO removal still finds of the org's connection row when it runs.
				const rowsSeen: Array<number> = []
				const removeSso: RemoveSso = (orgId) =>
					countOrgRows(testDb, "org_sso_connections", "org_id", orgId).pipe(
						Effect.orDie,
						Effect.flatMap((count) => {
							rowsSeen.push(count)
							return clerk.down
								? Effect.fail(new EnterpriseSsoUnavailableError({ message: "Clerk is down" }))
								: Effect.void
						}),
					)
				yield* Effect.gen(function* () {
					yield* seedBothOrgs(testDb)
					const organizations = yield* OrganizationDeletionService

					const exit = yield* Effect.exit(
						organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")])),
					)
					assert.instanceOf(
						Option.getOrUndefined(Exit.findErrorOption(exit)),
						OrganizationProviderError,
					)
					// SSO removal runs before billing unlink and purge, so every row (including org_billing_links)
					// stays intact for retry; the reclaimed reservation is released on failure.
					assert.deepStrictEqual(yield* countsFor(testDb, ORG_A), {
						...everyTableAt(1),
						org_deletion_reservations: 0,
					})

					// The retry finds the connection row it needs, and then the purge runs.
					clerk.down = false
					yield* organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")]))
					assert.deepStrictEqual(rowsSeen, [1, 1])
					assert.deepStrictEqual(yield* countsFor(testDb, ORG_A), everyTableAt(0))
					assert.deepStrictEqual(yield* countsFor(testDb, ORG_B), everyTableAt(1))
				}).pipe(Effect.provide(makeLayer(testDb, removeSso)))
			}
			{
				// ends the org's grant at every vendor while its rows still exist, then purges them
				const testDb = createTestDb(trackedDbs)
				// What each vendor teardown still finds of the org's stored grants when it runs.
				const grantsSeen: Array<readonly [OffboardedProvider, number]> = []
				const offboarding = offboardingOver({
					teardown: (provider, orgId) =>
						countOrgRows(testDb, "oauth_connections", "org_id", orgId).pipe(
							Effect.orDie,
							Effect.map((count) => void grantsSeen.push([provider, count])),
						),
				})
				yield* Effect.gen(function* () {
					yield* seedBothOrgs(testDb)
					const organizations = yield* OrganizationDeletionService
					yield* organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")]))

					assert.sameDeepMembers(
						grantsSeen,
						Arr.map(OFFBOARDED_PROVIDERS, (provider) => [provider, 1] as const),
					)
					assert.deepStrictEqual(yield* countsFor(testDb, ORG_A), everyTableAt(0))
					assert.deepStrictEqual(yield* countsFor(testDb, ORG_B), everyTableAt(1))
				}).pipe(Effect.provide(makeLayer(testDb, undefined, offboarding)))
			}
		}),
	)

	it.effect("cancels the org's own plans before the purge, and stops when Autumn refuses", () => {
		const testDb = createTestDb(trackedDbs)
		const teardowns = { count: 0 }
		const autumn = fakeAutumn({
			[ORG_A]: [
				{ planId: "startup", status: "active" },
				{ planId: "addon", status: "trialing" },
				{ planId: "downgrade", status: "scheduled" },
				{ planId: "free", status: "active", autoEnable: true },
				{ planId: "leaving", status: "active", canceledAt: 5 },
				{ planId: "old", status: "expired" },
			],
		})
		const offboarding = offboardingOver({
			teardown: () => Effect.sync(() => void (teardowns.count += 1)),
		})
		const rename = (from: string, to: string) =>
			Effect.promise(() => executeSql(testDb, `alter table "${from}" rename to "${to}"`))
		const failureOf = <A, E>(exit: Exit.Exit<A, E>) => Option.getOrUndefined(Exit.findErrorOption(exit))
		return Effect.gen(function* () {
			yield* TestClock.setTime(TEST_NOW_MS)
			yield* seedBothOrgs(testDb)
			const organizations = yield* OrganizationDeletionService
			const remove = organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")]))

			autumn.state.down = true
			assert.instanceOf(failureOf(yield* Effect.exit(remove)), OrganizationProviderError)
			assert.deepStrictEqual(yield* countsFor(testDb, ORG_A), {
				...everyTableAt(1),
				org_deletion_reservations: 0,
			})
			assert.strictEqual(teardowns.count, 0)

			// The plans are cancelled once, though the deletion fails after it and is tried again.
			autumn.state.down = false
			yield* rename("org_erasures", "org_erasures_away")
			assert.instanceOf(failureOf(yield* Effect.exit(remove)), OrganizationPersistenceError)
			yield* rename("org_erasures_away", "org_erasures")
			yield* remove
			assert.deepStrictEqual(autumn.state.cancelled, [
				{ customerId: ORG_A, planId: "startup", action: "cancel_end_of_cycle" },
				{ customerId: ORG_A, planId: "addon", action: "cancel_end_of_cycle" },
				{ customerId: ORG_A, planId: "downgrade", action: "cancel_immediately" },
			])
			assert.deepStrictEqual(yield* countsFor(testDb, ORG_A), everyTableAt(0))
		}).pipe(Effect.provide(makeLayer(testDb, undefined, offboarding, autumn.layer)))
	})

	it.effect("leaves the billing org's plan alone, and deletes an org where billing is not set up", () =>
		Effect.gen(function* () {
			{
				const testDb = createTestDb(trackedDbs)
				const autumn = fakeAutumn({ [ORG_B]: [{ planId: "startup", status: "active" }] })
				yield* Effect.gen(function* () {
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							"INSERT INTO org_billing_links (org_id, billing_org_id, linked_by, created_at) VALUES ($1, $2, 'user_a', now())",
							[ORG_A, ORG_B],
						),
					)
					const organizations = yield* OrganizationDeletionService
					yield* organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")]))
					assert.deepStrictEqual(autumn.state.cancelled, [])
				}).pipe(Effect.provide(makeLayer(testDb, undefined, undefined, autumn.layer)))
			}
			{
				const testDb = createTestDb(trackedDbs)
				const unconfigured = Layer.mock(AutumnClient)({
					getOrCreateCustomer: () =>
						Effect.fail(new BillingNotConfiguredError({ message: "Billing is not configured" })),
				})
				yield* Effect.gen(function* () {
					const organizations = yield* OrganizationDeletionService
					const deleted = yield* organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")]))
					assert.isTrue(deleted.deleted)
				}).pipe(Effect.provide(makeLayer(testDb, undefined, undefined, unconfigured)))
			}
			{
				// a key Autumn rejects is not "no billing": the plan may still be running
				const testDb = createTestDb(trackedDbs)
				const rejected = Layer.mock(AutumnClient)({
					getOrCreateCustomer: () => Effect.succeed({ statusCode: 401, response: {} }),
				})
				yield* Effect.gen(function* () {
					const organizations = yield* OrganizationDeletionService
					const error = yield* Effect.flip(
						organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")])),
					)
					assert.instanceOf(error, OrganizationProviderError)
				}).pipe(Effect.provide(makeLayer(testDb, undefined, undefined, rejected)))
			}
		}),
	)

	it.effect("gives the monitor count back to the org that paid, however often the credit fails", () => {
		const testDb = createTestDb(trackedDbs)
		const credits: Array<{ customer: string; value: number }> = []
		// What Autumn counted: a key it has seen is refused, even when the first answer was lost.
		const counted = new Set<string>()
		const disconnected: Array<OffboardedProvider> = []
		const offboarding = offboardingOver({
			teardown: (provider) => Effect.sync(() => void disconnected.push(provider)),
		})
		const autumn = { status: 503, counts: false }
		const sql = (statement: string, params: Array<string> = []) =>
			Effect.promise(() => executeSql(testDb, statement, params))
		return Effect.gen(function* () {
			yield* TestClock.setTime(TEST_NOW_MS)
			yield* seedOrgRow(testDb, "uptime_monitors", "org_id", ORG_A)
			yield* sql(
				"INSERT INTO org_billing_links (org_id, billing_org_id, linked_by, created_at) VALUES ($1, $2, 'user_a', now())",
				[ORG_A, ORG_B],
			)
			const organizations = yield* OrganizationDeletionService
			const remove = organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")]))

			assert.instanceOf(yield* Effect.flip(remove), OrganizationProviderError)
			assert.strictEqual(yield* countOrgRows(testDb, "org_billing_links", "org_id", ORG_A), 1)
			assert.strictEqual(yield* countOrgRows(testDb, "uptime_monitors", "org_id", ORG_A), 1)
			// The org is still there, so what it is connected to is too.
			assert.deepStrictEqual(disconnected, [])

			// Autumn counts the credit and its answer is lost; the org makes another monitor before retrying.
			autumn.status = 500
			autumn.counts = true
			assert.instanceOf(yield* Effect.flip(remove), OrganizationProviderError)
			assert.strictEqual(counted.size, 1)
			yield* seedOrgRow(testDb, "uptime_monitors", "org_id", ORG_A)

			// The purge fails after the credit went through: the retry has no payer left to read.
			autumn.status = 200
			const scoped = ORG_DELETE_REGISTRY.approvedOrgScoped
			const last = at(scoped, scoped.length - 1).ddl.table.name
			yield* sql(`alter table "${last}" rename to "${last}_away"`)
			assert.instanceOf(yield* Effect.flip(remove), OrganizationPersistenceError)
			yield* sql(`alter table "${last}_away" rename to "${last}"`)
			yield* remove
			assert.sameMembers(Arr.dedupe(disconnected), [...OFFBOARDED_PROVIDERS])
			// Two monitors, two credits, however many times the deletion was tried.
			assert.strictEqual(counted.size, 2)
			assert.lengthOf(credits, 4)
			assert.isTrue(Arr.every(credits, ({ customer, value }) => customer === ORG_B && value === -1))
			assert.strictEqual(yield* countOrgRows(testDb, "org_billing_links", "org_id", ORG_A), 0)
		}).pipe(
			Effect.provide(makeLayer(testDb, undefined, offboarding)),
			Effect.provideService(FetchHttpClient.Fetch, async (_input, init) => {
				const body = JSON.parse(await new Response(init?.body).text())
				credits.push({ customer: body.customer_id, value: body.value })
				if (autumn.counts) counted.add(body.idempotency_key)
				return new Response("{}", { status: autumn.status })
			}),
			Effect.provide(
				ConfigProvider.layer(ConfigProvider.fromUnknown({ AUTUMN_SECRET_KEY: "am_sk_test" })),
			),
		)
	})

	it.effect("bills a member's unbilled storage to the org that pays before purging it", () => {
		const testDb = createTestDb(trackedDbs)
		const charged: Array<string> = []
		const autumn = { status: 503 }
		const sql = (statement: string, params: Array<string> = []) =>
			Effect.promise(() => executeSql(testDb, statement, params))
		return Effect.gen(function* () {
			yield* TestClock.setTime(Date.UTC(2026, 10, 25, 12))
			yield* sql(
				"INSERT INTO org_billing_links (org_id, billing_org_id, linked_by, created_at) VALUES ($1, $2, 'user_a', '2026-11-20T12:00:00Z')",
				[ORG_A, ORG_B],
			)
			yield* sql(
				"INSERT INTO ingest_storage_ledger (org_id, signal, day, retention_days, bytes) VALUES ($1, 'traces', '2026-11-23T00:00:00Z', 30, 30000000000)",
				[ORG_A],
			)
			const organizations = yield* OrganizationDeletionService
			const remove = organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")]))
			assert.instanceOf(yield* Effect.flip(remove), OrganizationProviderError)
			assert.strictEqual(yield* countOrgRows(testDb, "ingest_storage_ledger", "org_id", ORG_A), 1)

			autumn.status = 200
			charged.length = 0
			yield* remove
			assert.isNotEmpty(charged)
			assert.deepStrictEqual(Arr.dedupe(charged), [ORG_B])
			assert.strictEqual(yield* countOrgRows(testDb, "ingest_storage_ledger", "org_id", ORG_A), 0)
		}).pipe(
			Effect.provide(makeLayer(testDb)),
			Effect.provideService(FetchHttpClient.Fetch, async (_input, init) => {
				charged.push(JSON.parse(await new Response(init?.body).text()).customer_id)
				return new Response("{}", { status: autumn.status })
			}),
			Effect.provide(
				ConfigProvider.layer(ConfigProvider.fromUnknown({ AUTUMN_SECRET_KEY: "am_sk_test" })),
			),
		)
	})

	it.effect("still deletes the org when one vendor fails and another never answers", () => {
		const testDb = createTestDb(trackedDbs)
		const started: Array<OffboardedProvider> = []
		const offboarding = offboardingOver({
			// Chat's own teardown completes, with one workspace's revoke refused by its platform.
			refusedBy: ["chat"],
			teardown: (provider) =>
				Effect.andThen(
					Effect.sync(() => void started.push(provider)),
					provider === "linear"
						? Effect.fail(new IntegrationsPersistenceError({ message: "Linear is down" }))
						: provider === "supabase"
							? Effect.never
							: Effect.void,
				),
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(TEST_NOW_MS)
			yield* seedBothOrgs(testDb)
			const organizations = yield* OrganizationDeletionService
			const pending = yield* Effect.forkChild(
				organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")])),
			)
			// The stalled vendor is waited on for a bounded time; the deletion then goes on.
			yield* Effect.promise(() => vi.waitFor(() => assert.include(started, "supabase")))
			yield* TestClock.adjust("1 minute")
			const deleted = yield* Fiber.join(pending)

			assert.isTrue(deleted.deleted)
			// The caller is told which vendors may still hold access.
			assert.sameMembers([...(deleted.incompleteTeardowns ?? [])], ["linear", "supabase", "chat"])
			assert.sameMembers(started, [...OFFBOARDED_PROVIDERS])
			assert.deepStrictEqual(yield* countsFor(testDb, ORG_A), everyTableAt(0))
			assert.deepStrictEqual(yield* countsFor(testDb, ORG_B), everyTableAt(1))
		}).pipe(Effect.provide(makeLayer(testDb, undefined, offboarding)))
	})

	it.effect("a deletion retried after a failed purge finishes the job", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(TEST_NOW_MS)
			{
				const testDb = createTestDb(trackedDbs)
				const teardowns = { count: 0 }
				const offboarding = offboardingOver({
					teardown: (provider) =>
						provider === "linear" ? Effect.sync(() => void (teardowns.count += 1)) : Effect.void,
				})
				// The table the purge reaches last: renamed away, its delete fails after every other ran.
				const scoped = ORG_DELETE_REGISTRY.approvedOrgScoped
				const last = at(scoped, scoped.length - 1).ddl.table.name
				const rename = (from: string, to: string) =>
					Effect.promise(() => executeSql(testDb, `alter table "${from}" rename to "${to}"`))
				yield* Effect.gen(function* () {
					yield* seedBothOrgs(testDb)
					const organizations = yield* OrganizationDeletionService
					yield* rename(last, `${last}_away`)
					const exit = yield* Effect.exit(
						organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")])),
					)
					assert.instanceOf(
						Option.getOrUndefined(Exit.findErrorOption(exit)),
						OrganizationPersistenceError,
					)

					yield* rename(`${last}_away`, last)
					const deleted = yield* organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")]))

					assert.isTrue(deleted.deleted)
					// The teardown ran again on the retry and found nothing it could not handle.
					assert.strictEqual(teardowns.count, 2)
					assert.isUndefined(deleted.incompleteTeardowns)
					assert.deepStrictEqual(yield* countsFor(testDb, ORG_A), everyTableAt(0))
					assert.deepStrictEqual(yield* countsFor(testDb, ORG_B), everyTableAt(1))
				}).pipe(Effect.provide(makeLayer(testDb, undefined, offboarding)))
			}
			{
				// leaves the org's integrations connected when the deletion is refused or stops early
				const testDb = createTestDb(trackedDbs)
				const tornDown: Array<OffboardedProvider> = []
				const offboarding = offboardingOver({
					teardown: (provider) => Effect.sync(() => void tornDown.push(provider)),
				})
				const ssoDown: RemoveSso = () =>
					Effect.fail(new EnterpriseSsoUnavailableError({ message: "Clerk is down" }))
				yield* Effect.gen(function* () {
					yield* seedBothOrgs(testDb)
					const organizations = yield* OrganizationDeletionService
					yield* Effect.exit(organizations.delete(ORG_A, Policy.grantsOf([role("org:member")])))
					yield* Effect.exit(organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")])))
					assert.deepStrictEqual(tornDown, [])
				}).pipe(Effect.provide(makeLayer(testDb, ssoDown, offboarding)))
			}
			{
				// queues the org's conversations and replays for erasure, then purges the rows naming them
				const testDb = createTestDb(trackedDbs)
				yield* Effect.gen(function* () {
					yield* seedOrgRow(testDb, "investigations", "org_id", ORG_A)
					yield* seedOrgRow(testDb, "investigations", "org_id", ORG_B)
					const organizations = yield* OrganizationDeletionService
					yield* organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")]))

					const database = yield* Database
					const queued = yield* database.execute((db) =>
						db.run(
							PG.from(OrgErasures)
								.select("orgId", "kind")
								.orderBy(($) => [[$.kind, "asc"]]),
						),
					)
					assert.isTrue(Arr.every(queued, (row) => row.orgId === ORG_A))
					assert.deepStrictEqual(Arr.dedupe(Arr.map(queued, (row) => row.kind)), [
						"chat_session",
						"replay_blobs",
						"source_maps",
						"warehouse",
					])
					assert.strictEqual(yield* countOrgRows(testDb, "investigations", "org_id", ORG_A), 0)
					assert.strictEqual(yield* countOrgRows(testDb, "investigations", "org_id", ORG_B), 1)
				}).pipe(Effect.provide(Layer.merge(makeLayer(testDb), testDb.layer)))
			}
			{
				// leaves the verification tick nothing due for the deleted org
				const testDb = createTestDb(trackedDbs)
				const NOW_MS = Date.UTC(2026, 6, 6, 9, 0, 0)
				const waiting = (orgId: OrgId) => ({
					id: ErrorIssueVerificationId.make(randomUUID()),
					orgId,
					issueId: ErrorIssueId.make(randomUUID()),
					pullRequestId: ErrorIssuePullRequestId.make(randomUUID()),
					mergedAt: NOW_MS - 7_200_000,
					verifyAfter: NOW_MS - 3_600_000,
					createdAt: NOW_MS - 7_200_000,
					updatedAt: NOW_MS - 7_200_000,
				})
				yield* Effect.gen(function* () {
					const database = yield* Database
					yield* database.execute((db) =>
						db.run(
							PG.insertInto(ErrorIssueVerifications).values([waiting(ORG_A), waiting(ORG_B)]),
						),
					)
					const organizations = yield* OrganizationDeletionService
					yield* organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")]))

					// What the tick selects: every org's waiting rows whose window has closed.
					const due = yield* database.execute((db) =>
						db.run(
							PG.from(ErrorIssueVerifications)
								.select("orgId")
								.where(($) => [$.status.eq("waiting"), $.verifyAfter.lte(NOW_MS)]),
						),
					)
					assert.deepStrictEqual(
						Arr.map(due, (row) => row.orgId),
						[ORG_B],
					)
				}).pipe(Effect.provide(Layer.merge(makeLayer(testDb), testDb.layer)))
			}
		}),
	)

	it.effect(
		"refreshes stale deletion reservations so BillingOrgService.link stays blocked and rejects overlapping deletions",
		() => {
			const testDb = createTestDb(trackedDbs)
			const die = () => Effect.die(new Error("not used by this test"))
			const billingLayer = Layer.effect(BillingOrgService, BillingOrgService.make).pipe(
				Layer.provideMerge(BillingCustomerResolver.layer),
				Layer.provide(
					Layer.mergeAll(
						Layer.succeed(AutumnClient, {
							getOrCreateCustomer: (id) =>
								Effect.succeed({
									statusCode: 200,
									response: {
										id,
										subscriptions: [],
										flags: { billing_sub_orgs: { featureId: "billing_sub_orgs" } },
									},
								}),
							cancelPlans: () => Effect.succeed({ statusCode: 200, response: {} }),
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
								Effect.succeedSome({
									orgId: org,
									role: role("org:admin"),
									customPermissions: [],
								}),
						}),
						OrganizationRegionService.servesAll,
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
				Layer.provide(EdgeCacheService.layer.pipe(Layer.provide(MemoryCacheBackendLive))),
				Layer.provide(testDb.layer),
			)

			return Effect.gen(function* () {
				yield* TestClock.setTime(TEST_NOW_MS)
				const ssoEntered = yield* Deferred.make<void>()
				const allowSsoFinish = yield* Deferred.make<void>()
				const ssoCalls = { count: 0 }
				const offboardCalls = { count: 0 }

				const removeSso: RemoveSso = () =>
					Effect.gen(function* () {
						ssoCalls.count += 1
						yield* Deferred.succeed(ssoEntered, undefined)
						yield* Deferred.await(allowSsoFinish)
					})
				const offboarding = offboardingOver({
					teardown: () => Effect.sync(() => void (offboardCalls.count += 1)),
				})

				const layer = Layer.mergeAll(makeLayer(testDb, removeSso, offboarding), billingLayer)

				yield* Effect.gen(function* () {
					// Seed an EXPIRED deletion reservation (> 15 min old).
					const staleAt = Num.subtract(TEST_NOW_MS, Num.sum(DELETION_RESERVATION_TTL_MS, 60_000))
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							"INSERT INTO org_deletion_reservations (org_id, created_at) VALUES ($1, to_timestamp($2 / 1000.0))",
							[ORG_A, staleAt],
						),
					)

					const organizations = yield* OrganizationDeletionService
					const billing = yield* BillingOrgService

					// Start deletion of ORG_A; it reclaims and refreshes the stale reservation before SSO teardown.
					const firstFiber = yield* Effect.forkChild(
						organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")])),
					)
					yield* Deferred.await(ssoEntered)

					const refreshed = yield* Effect.promise(() =>
						queryFirstRow<{ created_at: Date }>(
							testDb,
							"SELECT created_at FROM org_deletion_reservations WHERE org_id = $1",
							[ORG_A],
						),
					)
					assert.strictEqual(refreshed?.created_at.getTime(), TEST_NOW_MS)

					// Because created_at was refreshed, BillingOrgService.link must reject linking with ORG_A.
					const linkExit = yield* Effect.exit(
						billing.link({
							orgId: ORG_B,
							userId: USER_A,
							permissions: Policy.grantsOf([role("org:admin")]),
							billingOrgId: ORG_A,
						}),
					)
					assert.instanceOf(
						Option.getOrUndefined(Exit.findErrorOption(linkExit)),
						BillingForbiddenError,
					)

					// A concurrent deletion of ORG_A while the first holds a fresh reservation fails fast
					// without running SSO/offboarding or clearing the active reservation.
					const concurrentExit = yield* Effect.exit(
						organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")])),
					)
					assert.instanceOf(
						Option.getOrUndefined(Exit.findErrorOption(concurrentExit)),
						OrganizationForbiddenError,
					)
					assert.strictEqual(ssoCalls.count, 1)
					assert.strictEqual(offboardCalls.count, 0)
					assert.strictEqual(
						yield* countOrgRows(testDb, "org_deletion_reservations", "org_id", ORG_A),
						1,
					)

					// Let the owning deletion finish cleanly.
					yield* Deferred.succeed(allowSsoFinish, undefined)
					const result = yield* Fiber.join(firstFiber)
					assert.isTrue(result.deleted)
					assert.strictEqual(
						yield* countOrgRows(testDb, "org_deletion_reservations", "org_id", ORG_A),
						0,
					)
				}).pipe(Effect.provide(layer))
			})
		},
	)

	it.effect("releases the deletion reservation when unlinkForOrgDeletion fails before purge", () => {
		const testDb = createTestDb(trackedDbs)
		// Simulate a member link appearing right before unlinkForOrgDeletion runs (e.g., manual DB state
		// or constraint error during unlink), causing unlinkForOrgDeletion to fail before purge.
		const removeSso: RemoveSso = () =>
			Effect.promise(() =>
				executeSql(
					testDb,
					"INSERT INTO org_billing_links (org_id, billing_org_id, linked_by, created_at) VALUES ($1, $2, 'user_a', now())",
					[ORG_B, ORG_A],
				),
			).pipe(Effect.asVoid)

		return Effect.gen(function* () {
			yield* TestClock.setTime(TEST_NOW_MS)
			const organizations = yield* OrganizationDeletionService
			const exit = yield* Effect.exit(organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")])))
			assert.instanceOf(Option.getOrUndefined(Exit.findErrorOption(exit)), OrganizationForbiddenError)
			// Reservation must be released since nothing was purged.
			assert.strictEqual(yield* countOrgRows(testDb, "org_deletion_reservations", "org_id", ORG_A), 0)
		}).pipe(Effect.provide(makeLayer(testDb, removeSso)))
	})

	it.effect(
		"releases the deletion reservation when an early purge step fails before org_deletion_reservations is deleted",
		() => {
			const testDb = createTestDb(trackedDbs)
			const rename = (from: string, to: string) =>
				Effect.promise(() => executeSql(testDb, `alter table "${from}" rename to "${to}"`))

			return Effect.gen(function* () {
				yield* TestClock.setTime(TEST_NOW_MS)
				yield* seedBothOrgs(testDb)
				const organizations = yield* OrganizationDeletionService

				// Fail `queueOrgErasures` at the start of `purgeOrgScopedRows`, before any
				// table delete (including `org_deletion_reservations`) has run.
				yield* rename("org_erasures", "org_erasures_away")
				const exit = yield* Effect.exit(
					organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")])),
				)
				assert.instanceOf(
					Option.getOrUndefined(Exit.findErrorOption(exit)),
					OrganizationPersistenceError,
				)
				assert.strictEqual(
					yield* countOrgRows(testDb, "org_deletion_reservations", "org_id", ORG_A),
					0,
				)

				// Immediate retry must succeed rather than failing with "already being deleted".
				yield* rename("org_erasures_away", "org_erasures")
				const deleted = yield* organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")]))
				assert.isTrue(deleted.deleted)
				assert.deepStrictEqual(yield* countsFor(testDb, ORG_A), everyTableAt(0))
				assert.deepStrictEqual(yield* countsFor(testDb, ORG_B), everyTableAt(1))
			}).pipe(Effect.provide(makeLayer(testDb)))
		},
	)

	it.effect(
		"purges planetscale_databases rows holding encrypted webhook secrets only for the deleted org",
		() => {
			const testDb = createTestDb(trackedDbs)
			const dbRow = (orgId: OrgId, id: string) => ({
				id,
				orgId,
				databaseId: `ps_db_${id}`,
				name: `db-${id}`,
				kind: "mysql",
				state: "ready",
				region: "us-east",
				plan: "scaler",
				branchesJson: null,
				webhookId: `wh_${id}`,
				webhookSecretCiphertext: `v3.secret.${id}`,
				webhookSecretIv: "iv-bytes",
				webhookSecretTag: "tag-bytes",
				webhookError: null,
				deletedAt: null,
				createdAt: TEST_NOW_MS,
				updatedAt: TEST_NOW_MS,
			})
			return Effect.gen(function* () {
				yield* TestClock.setTime(TEST_NOW_MS)
				const database = yield* Database
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(PlanetscaleDatabases).values([
							dbRow(ORG_A, "ps_row_a"),
							dbRow(ORG_B, "ps_row_b"),
						]),
					),
				)
				const organizations = yield* OrganizationDeletionService
				yield* organizations.delete(ORG_A, Policy.grantsOf([role("org:admin")]))

				assert.strictEqual(yield* countOrgRows(testDb, "planetscale_databases", "org_id", ORG_A), 0)
				assert.strictEqual(yield* countOrgRows(testDb, "planetscale_databases", "org_id", ORG_B), 1)
			}).pipe(Effect.provide(Layer.merge(makeLayer(testDb), testDb.layer)))
		},
	)
})
