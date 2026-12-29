import { afterEach, assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Layer, Option, String as Str } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { TestClock } from "effect/testing"
import {
	decodeStatusPageSnapshotJson,
	StatusPageKeys,
	statusPageAddress,
	statusPageOrgKey,
} from "@maple/domain/status-page"
import { StatusPageId } from "@maple/primitives"
import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend-testing/test-pglite"
import {
	CloudflareCustomHostnames,
	CustomHostnamesApiError,
	CustomHostnamesNotConfiguredError,
	type CloudflareCustomHostnamesApi,
} from "./CloudflareCustomHostnames"
import { CLEANUP_DELETE_LEASE_MS, encodeCleanupDeleteLease } from "./cleanup-delete-lease"
import { PUBLISH_LEASE_MS, PUBLISH_TIMEOUT_MS } from "./publish-lease"
import { DnsTxtResolver } from "@maple/backend-platform/DnsTxtResolver"
import { StatusPageCustomDomainsService } from "./StatusPageCustomDomainsService"
import { StatusPagePublisher } from "./StatusPagePublisher"
import { StatusPageSnapshotBuilder } from "./StatusPageSnapshotBuilder"
import { StatusPageStore, type InMemoryStatusPageStore, type StatusPageStoreApi } from "./StatusPageStore"
import {
	type InMemoryCustomHostnames,
	bumpRevision,
	cleanupRows,
	makeInMemoryDns,
	NOW,
	newPageId,
	ORG,
	OTHER_ORG,
	readPage,
	seedCleanup,
	seedComponent,
	seedCustomDomain,
	seedPage,
} from "./status-page-test-support"

/** The edge key a page of the test org gets for a slug. */
const ORG_ADDRESS_KEY = await Effect.runPromise(statusPageOrgKey(ORG))
const route = (slug: string) => `${ORG_ADDRESS_KEY}/${slug}`

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

/** Runs `body` with a publisher over a fresh database and an in-memory store. */
const withPublisher = <A, E>(
	body: (ctx: {
		readonly testDb: TestDb
		readonly store: InMemoryStatusPageStore
		readonly cloudflare: InMemoryCustomHostnames
		readonly publisher: StatusPagePublisher["Service"]
	}) => Effect.Effect<A, E>,
	/** Wraps the store the publisher sees, to land a concurrent change mid-publish. */
	wrap: (api: StatusPageStoreApi, testDb: TestDb) => StatusPageStoreApi = (api) => api,
	/** Wraps Cloudflare custom hostnames, to land a concurrent change mid-cleanup. */
	wrapCloudflare: (api: CloudflareCustomHostnamesApi, testDb: TestDb) => CloudflareCustomHostnamesApi = (
		api,
	) => api,
) =>
	Effect.gen(function* () {
		yield* TestClock.setTime(NOW)
		const testDb = createTestDb(trackedDbs)
		const store = yield* StatusPageStore.makeInMemory
		const cloudflare = yield* CloudflareCustomHostnames.makeInMemory()
		const layer = Layer.effect(StatusPagePublisher, StatusPagePublisher.make).pipe(
			Layer.provide(StatusPageSnapshotBuilder.layer),
			Layer.provide(Layer.succeed(CloudflareCustomHostnames, wrapCloudflare(cloudflare.api, testDb))),
			Layer.provide(Layer.succeed(StatusPageStore, wrap(store.api, testDb))),
			Layer.provide(testDb.layer),
		)
		return yield* StatusPagePublisher.use((publisher) =>
			body({ testDb, store, cloudflare, publisher }),
		).pipe(Effect.provide(layer))
	})

describe("StatusPagePublisher.publish", () => {
	it.effect("rewrites a slug route lost at the edge even when the content is unchanged", () =>
		withPublisher(({ testDb, store, publisher }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, { id: pageId, slug: "acme-route" })
				yield* publisher.publish(pageId)
				yield* store.api.deleteRoutes({ address: route("acme-route"), hostnames: [] })

				yield* bumpRevision(testDb, pageId)
				yield* TestClock.adjust("1 minute")
				assert.isFalse((yield* publisher.publish(pageId)).written)
				assert.strictEqual(
					(yield* store.contents).kv.get(StatusPageKeys.slug(route("acme-route"))),
					pageId,
				)
			}),
		),
	)

	it.effect("marks a newer publish's lease stale, so the page is rewritten after it", () =>
		Effect.gen(function* () {
			{
				const pageId = newPageId()
				const race = { armed: false }
				yield* withPublisher(
					({ testDb, publisher }) =>
						Effect.gen(function* () {
							yield* seedPage(testDb, { id: pageId, slug: "acme-race", revision: 3 })
							yield* publisher.publish(pageId)
							yield* seedComponent(testDb, {
								id: SecureRandom.uuidV4Unsafe(),
								pageId,
								name: "API",
								position: 0,
							})
							yield* bumpRevision(testDb, pageId)
							race.armed = true
							yield* publisher.publish(pageId)
							const row = yield* readPage(testDb, pageId)
							// Still held, so no third publish starts beside the newer one.
							assert.strictEqual(row?.published_hash, "publishing:9999999999999:other:stale")
							assert.isTrue((yield* publisher.publish(pageId)).queued)
							// Behind its revision, so the next sweep publishes it again.
							assert.strictEqual(row?.published_revision, "3")
						}),
					(api, testDb) => ({
						...api,
						// Our lease ran out and another publish took the page during our edge write.
						putSnapshot: (id, json) =>
							(race.armed
								? Effect.promise(() =>
										executeSql(
											testDb,
											"UPDATE status_pages SET published_hash = 'publishing:9999999999999:other' WHERE id = $1",
											[id],
										),
									)
								: Effect.void
							).pipe(Effect.andThen(api.putSnapshot(id, json))),
					}),
				)
			}
			{
				// takes back its edge writes when the page is deleted mid-publish
				const pageId = newPageId()
				yield* withPublisher(
					({ testDb, store, publisher }) =>
						Effect.gen(function* () {
							yield* seedPage(testDb, { id: pageId, slug: "acme-gone" })
							const exit = yield* Effect.exit(publisher.publish(pageId))
							assert.isTrue(Exit.isFailure(exit))
							const { kv } = yield* store.contents
							assert.isFalse(kv.has(StatusPageKeys.snapshot(pageId)))
							assert.isFalse(kv.has(StatusPageKeys.slug(route("acme-gone"))))
						}),
					(api, testDb) => ({
						...api,
						putSnapshot: (id, json) =>
							Effect.promise(() =>
								executeSql(testDb, "DELETE FROM status_pages WHERE id = $1", [id]),
							).pipe(Effect.andThen(api.putSnapshot(id, json))),
					}),
				)
			}

			// records the store failure and leaves published_revision behind
			yield* withPublisher(({ testDb, store, publisher }) =>
				Effect.gen(function* () {
					const pageId = newPageId()
					yield* seedPage(testDb, { id: pageId, slug: "acme-down", revision: 2 })
					yield* store.setFailing(true)
					const exit = yield* Effect.exit(publisher.publish(pageId))
					assert.isTrue(Exit.isFailure(exit))
					const row = yield* readPage(testDb, pageId)
					assert.strictEqual(row?.published_revision, "0")
					assert.include(row?.last_publish_error ?? "", "kv.put")

					yield* store.setFailing(false)
					yield* publisher.publish(pageId)
					assert.isNull((yield* readPage(testDb, pageId))?.last_publish_error)
				}),
			)
		}),
	)
})

describe("StatusPagePublisher concurrent publishes", () => {
	const PASSWORD_HASH = "pbkdf2-sha256$1$c2FsdA$a2V5"
	const change = (testDb: TestDb, pageId: StatusPageId, visibility: string) =>
		Effect.promise(() =>
			executeSql(
				testDb,
				"UPDATE status_pages SET visibility = $2, revision = revision + 1 WHERE id = $1",
				[pageId, visibility],
			),
		)
	const expireLease = (testDb: TestDb, pageId: StatusPageId) =>
		Effect.promise(() =>
			executeSql(testDb, "UPDATE status_pages SET published_hash = 'publishing:1:old' WHERE id = $1", [
				pageId,
			]),
		)
	const edgePassword = (store: InMemoryStatusPageStore, pageId: StatusPageId) =>
		store.contents.pipe(
			Effect.map(
				({ kv }) =>
					Option.getOrThrow(
						decodeStatusPageSnapshotJson(kv.get(StatusPageKeys.snapshot(pageId)) ?? ""),
					).passwordHash,
			),
		)
	interface Hook {
		next: Effect.Effect<unknown>
	}
	/** `run`, put before an edge write, runs `hook.next` once. */
	const makeHook = () => {
		const hook: Hook = { next: Effect.void }
		const run = Effect.suspend(() => {
			const next = hook.next
			hook.next = Effect.void
			return next
		})
		return { hook, run }
	}

	it.effect.each([
		{ name: "while the older one holds the page", takenOver: false, routeFails: true },
		{ name: "after taking over a lease, the older one failing", takenOver: true, routeFails: true },
		{ name: "after taking over a lease, the older one finishing", takenOver: true, routeFails: false },
	])("never leaves public content after a password publish $name", ({ takenOver, routeFails }) => {
		const { hook, run } = makeHook()
		return withPublisher(
			({ testDb, store, publisher }) =>
				Effect.gen(function* () {
					const pageId = newPageId()
					yield* seedPage(testDb, {
						id: pageId,
						slug: "acme-late",
						visibility: "public",
						passwordHash: PASSWORD_HASH,
					})
					hook.next = Effect.gen(function* () {
						yield* change(testDb, pageId, "password")
						if (takenOver) yield* expireLease(testDb, pageId)
						const newer = yield* publisher.publish(pageId)
						assert.strictEqual(newer.queued, takenOver ? undefined : true)
						yield* store.setFailing(
							(key) => routeFails && key === StatusPageKeys.slug(route("acme-late")),
						)
					}).pipe(Effect.orDie)
					const older = yield* Effect.exit(publisher.publish(pageId))
					assert.strictEqual(Exit.isFailure(older), routeFails)
					if (routeFails || takenOver)
						assert.isNull((yield* readPage(testDb, pageId))?.published_hash)

					yield* store.setFailing(false)
					yield* publisher.sweep(NOW + 60_000)
					assert.strictEqual(yield* edgePassword(store, pageId), PASSWORD_HASH)
				}),
			(api) => ({ ...api, putSnapshot: (id, json) => Effect.andThen(run, api.putSnapshot(id, json)) }),
		)
	})

	it.effect("rewrites the page after a newer publish that an older one wrote over", () => {
		const older = makeHook()
		const newer = makeHook()
		return withPublisher(
			({ testDb, store, publisher }) =>
				Effect.gen(function* () {
					const pageId = newPageId()
					yield* seedPage(testDb, {
						id: pageId,
						slug: "acme-overlap",
						visibility: "public",
						passwordHash: PASSWORD_HASH,
					})
					const started = yield* Deferred.make<void>()
					const release = yield* Deferred.make<void>()
					const running = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>()
					newer.hook.next = Deferred.succeed(started, undefined).pipe(
						Effect.andThen(Deferred.await(release)),
					)
					older.hook.next = Effect.gen(function* () {
						yield* change(testDb, pageId, "password")
						yield* expireLease(testDb, pageId)
						yield* Deferred.succeed(running, yield* Effect.forkDetach(publisher.publish(pageId)))
						yield* Deferred.await(started)
					}).pipe(Effect.orDie)
					yield* publisher.publish(pageId)
					assert.isTrue((yield* publisher.publish(pageId)).queued)
					yield* Deferred.succeed(release, undefined)
					yield* Fiber.join(yield* Deferred.await(running))
					assert.isNull((yield* readPage(testDb, pageId))?.published_hash)
					const swept = yield* publisher.sweep(NOW + 60_000)
					assert.deepStrictEqual([swept.written, swept.queued], [1, 0])
					assert.strictEqual(yield* edgePassword(store, pageId), PASSWORD_HASH)
				}),
			(api) => ({
				...api,
				// The older write is held first, then the newer one's.
				putSnapshot: (id, json) =>
					Effect.andThen(
						Effect.suspend(() => (older.hook.next === Effect.void ? newer.run : older.run)),
						api.putSnapshot(id, json),
					),
			}),
		)
	})

	it.effect.each([{ takenOver: false }, { takenOver: true }])(
		"publishes a page reopened during its unpublish (lease taken over: $takenOver)",
		({ takenOver }) => {
			const { hook, run } = makeHook()
			return withPublisher(
				({ testDb, store, publisher }) =>
					Effect.gen(function* () {
						const pageId = newPageId()
						yield* seedPage(testDb, { id: pageId, slug: "acme-reopen", visibility: "internal" })
						hook.next = Effect.gen(function* () {
							yield* change(testDb, pageId, "public")
							if (takenOver) yield* expireLease(testDb, pageId)
							yield* publisher.publish(pageId)
						}).pipe(Effect.orDie)
						yield* publisher.publish(pageId)
						yield* publisher.sweep(NOW + 60_000)
						const { kv } = yield* store.contents
						assert.isTrue(kv.has(StatusPageKeys.snapshot(pageId)))
						assert.strictEqual(kv.get(StatusPageKeys.slug(route("acme-reopen"))), pageId)
					}),
				(api) => ({ ...api, retireSnapshot: (id) => Effect.andThen(run, api.retireSnapshot(id)) }),
			)
		},
	)

	it.effect("takes down an internal page an older worker wrote back before it failed", () =>
		withPublisher(({ testDb, store, publisher }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, { id: pageId, slug: "acme-legacy" })
				yield* publisher.publish(pageId)
				// The page is hidden and up to date as recorded, while its public copy is still served.
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						"UPDATE status_pages SET visibility = 'internal', published_hash = NULL, last_publish_error = 'route write failed' WHERE id = $1",
						[pageId],
					),
				)
				assert.strictEqual((yield* publisher.sweep(NOW + 60_000)).due, 1)
				assert.isFalse((yield* store.contents).kv.has(StatusPageKeys.snapshot(pageId)))
				assert.strictEqual((yield* publisher.sweep(NOW + 120_000)).due, 0)
			}),
		),
	)

	it.effect("frees a page whose publish hung or died once its lease runs out", () => {
		const { hook, run } = makeHook()
		return withPublisher(
			({ testDb, store, publisher }) =>
				Effect.gen(function* () {
					const pageId = newPageId()
					yield* seedPage(testDb, { id: pageId, slug: "acme-hung" })
					const started = yield* Deferred.make<void>()
					hook.next = Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
					const hung = yield* Effect.forkChild(Effect.exit(publisher.publish(pageId)))
					yield* Deferred.await(started)
					yield* TestClock.adjust(PUBLISH_TIMEOUT_MS)
					assert.isTrue(Exit.isFailure(yield* Fiber.join(hung)))

					// The cut-off write may still land, so nobody else writes before the lease is over.
					// A worker whose clock runs ahead waits too: the database's clock decides.
					yield* TestClock.adjust(PUBLISH_LEASE_MS)
					const early = yield* publisher.sweep(NOW + PUBLISH_LEASE_MS)
					assert.deepStrictEqual([early.queued, early.unchanged], [1, 0])
					yield* expireLease(testDb, pageId)
					assert.strictEqual((yield* publisher.sweep(NOW + PUBLISH_LEASE_MS + 60_000)).written, 1)
					assert.isTrue((yield* store.contents).kv.has(StatusPageKeys.snapshot(pageId)))
				}),
			(api) => ({ ...api, putSnapshot: (id, json) => Effect.andThen(run, api.putSnapshot(id, json)) }),
		)
	})

	it.effect("waits for the R2 write before failing on the KV one", () =>
		Effect.gen(function* () {
			const landed: Array<string> = []
			const store = StatusPageStore.fromBindings(
				{
					get: async () => null,
					put: async () => {
						throw new Error("kv down")
					},
					delete: async () => undefined,
					list: async () => ({ keys: [], list_complete: true }),
				},
				{
					put: async (key) => {
						await new Promise((resolve) => setTimeout(resolve, 20))
						landed.push(key)
						return null
					},
					delete: async () => undefined,
				},
			)
			const pageId = newPageId()
			yield* StatusPageStore.use((api) => Effect.flip(api.putSnapshot(pageId, "{}"))).pipe(
				Effect.provide(store),
			)
			assert.deepStrictEqual(landed, [StatusPageKeys.snapshotObject(pageId)])
		}),
	)
})

describe("StatusPagePublisher visibility", () => {
	const setVisibility = (testDb: TestDb, pageId: StatusPageId, visibility: string) =>
		Effect.promise(() =>
			executeSql(testDb, "UPDATE status_pages SET visibility = $2 WHERE id = $1", [pageId, visibility]),
		).pipe(Effect.andThen(bumpRevision(testDb, pageId)))

	it.effect("rewrites the edge copy after a publish whose route write failed was switched back", () =>
		withPublisher(({ testDb, store, publisher }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, {
					id: pageId,
					slug: "acme-back",
					visibility: "password",
					passwordHash: "pbkdf2-sha256$1$c2FsdA$a2V5",
				})
				yield* publisher.publish(pageId)
				yield* setVisibility(testDb, pageId, "public")
				yield* store.setFailing((key) => key === StatusPageKeys.slug(route("acme-back")))
				yield* Effect.flip(publisher.publish(pageId))

				yield* store.setFailing(false)
				yield* setVisibility(testDb, pageId, "password")
				assert.isTrue((yield* publisher.publish(pageId)).written)
				const { kv } = yield* store.contents
				const copy = decodeStatusPageSnapshotJson(kv.get(StatusPageKeys.snapshot(pageId)) ?? "")
				assert.isNotNull(Option.getOrThrow(copy).passwordHash)
			}),
		),
	)

	it.effect("never publishes components read after the page went internal mid-publish", () => {
		const race = { armed: false }
		return withPublisher(({ testDb, store, publisher }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, { id: pageId, slug: "acme-hide" })
				yield* seedComponent(testDb, {
					id: SecureRandom.uuidV4Unsafe(),
					pageId,
					name: "Public API",
					position: 0,
				})
				yield* publisher.publish(pageId)
				const query = testDb.pglite.query.bind(testDb.pglite)
				// Lands between the build's page read and its component read.
				testDb.pglite.query = async (sql, ...args) => {
					const result = await query<never>(sql, ...args)
					if (race.armed && Str.includes("break_glass_token_sha256")(sql)) {
						race.armed = false
						await testDb.pglite.exec(`
							UPDATE status_pages SET visibility = 'internal', revision = revision + 1;
							UPDATE status_page_components SET name = 'Secret backend';`)
					}
					return result
				}
				race.armed = true
				yield* publisher.publish(pageId)
				assert.isFalse(race.armed)
				const { kv, objects } = yield* store.contents
				assert.isFalse(kv.has(StatusPageKeys.snapshot(pageId)))
				assert.isFalse(kv.has(StatusPageKeys.slug(route("acme-hide"))))
				assert.notInclude(objects.get(StatusPageKeys.snapshotObject(pageId)) ?? "", "Secret backend")
			}),
		)
	})

	it.effect("publishes the password hash only while the page is password-protected", () =>
		withPublisher(({ testDb, store, publisher }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, {
					id: pageId,
					slug: "acme-locked",
					visibility: "password",
					passwordHash: "pbkdf2-sha256$1$c2FsdA$a2V5",
				})
				yield* publisher.publish(pageId)
				const published = () =>
					store.contents.pipe(
						Effect.map(({ kv }) =>
							Option.getOrUndefined(
								decodeStatusPageSnapshotJson(kv.get(StatusPageKeys.snapshot(pageId))),
							),
						),
					)
				const locked = yield* published()
				assert.strictEqual(locked?.passwordHash, "pbkdf2-sha256$1$c2FsdA$a2V5")
				assert.strictEqual(locked?.page.visibility, "password")

				yield* setVisibility(testDb, pageId, "public")
				yield* publisher.publish(pageId)
				assert.isNull((yield* published())?.passwordHash)
			}),
		),
	)
})

describe("StatusPagePublisher.sweep", () => {
	it.effect("writes no heartbeat when the sweep cannot read the database", () =>
		withPublisher(({ testDb, store, publisher }) =>
			Effect.gen(function* () {
				yield* Effect.promise(() =>
					executeSql(testDb, `ALTER TABLE status_pages RENAME TO status_pages_gone`, []),
				)
				const exit = yield* Effect.exit(publisher.sweep(NOW))
				assert.isTrue(Exit.isFailure(exit))
				assert.isFalse((yield* store.contents).kv.has(StatusPageKeys.heartbeat))
			}),
		),
	)
})

it.effect("StatusPagePublisher.sweep edge cleanups", () =>
	Effect.gen(function* () {
		// gives the same slug in two orgs a route each
		yield* withPublisher(({ testDb, store, publisher }) =>
			Effect.gen(function* () {
				const mine = newPageId()
				const theirs = newPageId()
				yield* seedPage(testDb, { id: mine, slug: "status" })
				yield* seedPage(testDb, { id: theirs, slug: "status", orgId: OTHER_ORG })
				yield* publisher.sweep(NOW)
				const { kv } = yield* store.contents
				assert.strictEqual(kv.get(StatusPageKeys.slug(route("status"))), mine)
				assert.strictEqual(
					kv.get(StatusPageKeys.slug(yield* statusPageAddress(OTHER_ORG, "status"))),
					theirs,
				)
			}),
		)

		// drops the bare-slug route a page kept from before slugs were per org
		yield* withPublisher(({ testDb, store, publisher }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				const other = newPageId()
				yield* seedPage(testDb, { id: pageId, slug: "old-name" })
				yield* store.api.putRoutes(pageId, { address: "old-name", hostnames: [] })
				// Another page's bare-slug route stays.
				yield* store.api.putRoutes(other, { address: "kept-name", hostnames: [] })
				yield* seedCleanup(testDb, { pageId, slug: "old-name", deleteSnapshot: true, at: NOW })
				yield* seedCleanup(testDb, { pageId, slug: "kept-name", deleteSnapshot: false, at: NOW })
				yield* Effect.promise(() =>
					executeSql(testDb, `DELETE FROM status_pages WHERE id = $1`, [pageId]),
				)

				yield* publisher.sweep(NOW + 60_000)
				const { kv, objects } = yield* store.contents
				assert.isFalse(kv.has(StatusPageKeys.slug("old-name")))
				assert.isFalse(objects.has(StatusPageKeys.slugObject("old-name")))
				assert.strictEqual(kv.get(StatusPageKeys.slug("kept-name")), other)
			}),
		)
	}),
)

it.effect("StatusPagePublisher custom domains", () =>
	Effect.gen(function* () {
		// restores a host route lost at the edge on an unchanged republish
		yield* withPublisher(({ testDb, store, publisher }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, { id: pageId, slug: "acme" })
				yield* seedCustomDomain(testDb, { pageId, hostname: "status.acme.com", status: "active" })
				yield* publisher.publish(pageId)
				yield* store.api.deleteHostRoute("status.acme.com")

				const result = yield* publisher.publish(pageId)
				assert.isFalse(result.written)
				const { kv } = yield* store.contents
				assert.strictEqual(kv.get(StatusPageKeys.host("status.acme.com")), pageId)
			}),
		)

		// takes a removed domain down at Cloudflare and at the edge, keeping the page
		yield* withPublisher(({ testDb, store, cloudflare, publisher }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, { id: pageId, slug: "acme" })
				const hostname = yield* cloudflare.api.createHostname("status.acme.com")
				const routeId = yield* cloudflare.api.createRoute("status.acme.com")
				yield* seedCustomDomain(testDb, {
					pageId,
					hostname: "status.acme.com",
					status: "active",
					cloudflareHostnameId: hostname.id,
					cloudflareRouteId: routeId,
				})
				yield* publisher.sweep(NOW)
				yield* Effect.promise(() =>
					executeSql(testDb, `DELETE FROM status_page_custom_domains WHERE page_id = $1`, [pageId]),
				)
				yield* seedCleanup(testDb, {
					pageId,
					slug: null,
					deleteSnapshot: false,
					at: NOW,
					hostname: "status.acme.com",
					cloudflareHostnameId: hostname.id,
					cloudflareRouteId: routeId,
				})

				const result = yield* publisher.sweep(NOW + 60_000)
				assert.strictEqual(result.cleaned, 1)
				assert.strictEqual((yield* cloudflare.hostnames).size, 0)
				assert.strictEqual((yield* cloudflare.routes).size, 0)
				const { kv, objects } = yield* store.contents
				assert.isFalse(kv.has(StatusPageKeys.host("status.acme.com")))
				assert.isFalse(objects.has(StatusPageKeys.hostObject("status.acme.com")))
				assert.strictEqual(kv.get(StatusPageKeys.slug(route("acme"))), pageId)
				assert.isTrue(kv.has(StatusPageKeys.snapshot(pageId)))
				assert.deepStrictEqual(yield* cleanupRows(testDb), [])
			}),
		)

		// does not delete a Cloudflare hostname/route adopted after drainCleanups loaded the batch
		{
			const pageId = newPageId()
			const adopted = { done: false }
			yield* withPublisher(
				({ testDb, store, cloudflare, publisher }) =>
					Effect.gen(function* () {
						yield* seedPage(testDb, { id: pageId, slug: "acme" })
						const hostname = yield* cloudflare.api.createHostname("status.acme.com")
						const routeId = yield* cloudflare.api.createRoute("status.acme.com")
						yield* seedCustomDomain(testDb, {
							pageId,
							hostname: "status.acme.com",
							status: "active",
							cloudflareHostnameId: hostname.id,
							cloudflareRouteId: routeId,
						})
						yield* publisher.sweep(NOW)
						// Remove the domain and queue a cleanup row that also has a slug cleanup step before it.
						yield* Effect.promise(() =>
							executeSql(testDb, `DELETE FROM status_page_custom_domains WHERE page_id = $1`, [
								pageId,
							]),
						)
						yield* seedCleanup(testDb, {
							pageId,
							slug: "old-slug",
							deleteSnapshot: false,
							at: NOW,
							hostname: "status.acme.com",
							cloudflareHostnameId: hostname.id,
							cloudflareRouteId: routeId,
						})

						// While drainCleanups is processing the row (after SELECT already loaded the
						// stale cloudflareHostnameId/cloudflareRouteId), another request adopts them.
						yield* publisher.sweep(NOW + 60_000)
						assert.isTrue(adopted.done)
						assert.isTrue((yield* cloudflare.hostnames).has(hostname.id))
						assert.isTrue((yield* cloudflare.routes).has(routeId))
						assert.strictEqual(
							(yield* store.contents).kv.get(StatusPageKeys.host("status.acme.com")),
							pageId,
						)
					}),
				(api, testDb) => ({
					...api,
					readSlugRoute: (slug) =>
						Effect.gen(function* () {
							if (!adopted.done && Str.endsWith("/old-slug")(slug)) {
								adopted.done = true
								// Simulate atomic adoption by StatusPageCustomDomainsService.set():
								// clear the cleanup's Cloudflare IDs and insert the new domain row with them.
								const rows = yield* Effect.promise(() =>
									testDb.pglite.query<{
										id: string
										cloudflare_hostname_id: string
										cloudflare_route_id: string
									}>(
										`SELECT id, cloudflare_hostname_id, cloudflare_route_id
										 FROM status_page_cleanups WHERE hostname = $1`,
										["status.acme.com"],
									),
								)
								const queued = rows.rows[0]
								if (queued !== undefined) {
									yield* Effect.promise(() =>
										executeSql(
											testDb,
											`UPDATE status_page_cleanups SET cloudflare_hostname_id = NULL, cloudflare_route_id = NULL WHERE id = $1`,
											[queued.id],
										),
									)
									yield* seedCustomDomain(testDb, {
										pageId,
										hostname: "status.acme.com",
										status: "active",
										cloudflareHostnameId: queued.cloudflare_hostname_id,
										cloudflareRouteId: queued.cloudflare_route_id,
									})
								}
							}
							return yield* api.readSlugRoute(slug)
						}),
				}),
			)
		}

		// prevents set() from adopting Cloudflare IDs that cleanCustomDomain has already committed to deleting
		{
			const pageId = newPageId()
			const raced = {
				attempted: false,
				readdedHostnameId: null as string | null,
				inFlightHostnameId: null as string | null,
				inFlightRouteId: null as string | null,
			}
			yield* withPublisher(
				({ testDb, cloudflare, publisher }) =>
					Effect.gen(function* () {
						yield* seedPage(testDb, { id: pageId, slug: "acme" })
						const hostname = yield* cloudflare.api.createHostname("status.acme.com")
						const routeId = yield* cloudflare.api.createRoute("status.acme.com")
						yield* seedCleanup(testDb, {
							pageId,
							slug: null,
							deleteSnapshot: false,
							at: NOW,
							hostname: "status.acme.com",
							cloudflareHostnameId: hostname.id,
							cloudflareRouteId: routeId,
						})

						yield* publisher.sweep(NOW + 60_000)
						assert.isTrue(raced.attempted)
						// While teardown is in flight, the cleanup row durably holds a delete lease.
						assert.strictEqual(
							raced.inFlightHostnameId,
							encodeCleanupDeleteLease(hostname.id, NOW + 60_000 + CLEANUP_DELETE_LEASE_MS),
						)
						assert.strictEqual(
							raced.inFlightRouteId,
							encodeCleanupDeleteLease(routeId, NOW + 60_000 + CLEANUP_DELETE_LEASE_MS),
						)
						// set() did NOT adopt the hostname being deleted by cleanCustomDomain.
						assert.notStrictEqual(raced.readdedHostnameId, hostname.id)
						assert.isFalse((yield* cloudflare.hostnames).has(hostname.id))
					}),
				(api) => api,
				(cfApi, testDb) => ({
					...cfApi,
					deleteHostname: (id) =>
						Effect.gen(function* () {
							if (!raced.attempted) {
								raced.attempted = true
								const queued = yield* Effect.promise(() =>
									testDb.pglite.query<{
										cloudflare_hostname_id: string | null
										cloudflare_route_id: string | null
									}>(
										`SELECT cloudflare_hostname_id, cloudflare_route_id
										 FROM status_page_cleanups WHERE hostname = $1`,
										["status.acme.com"],
									),
								)
								raced.inFlightHostnameId = queued.rows[0]?.cloudflare_hostname_id ?? null
								raced.inFlightRouteId = queued.rows[0]?.cloudflare_route_id ?? null
								const dns = yield* makeInMemoryDns
								const domainsLayer = Layer.effect(
									StatusPageCustomDomainsService,
									StatusPageCustomDomainsService.make,
								).pipe(
									Layer.provide(Layer.succeed(CloudflareCustomHostnames, cfApi)),
									Layer.provide(Layer.succeed(DnsTxtResolver, dns.api)),
									Layer.provide(testDb.layer),
								)
								const readded = yield* StatusPageCustomDomainsService.use((domains) =>
									domains.set(ORG, pageId, "status.acme.com"),
								).pipe(Effect.provide(domainsLayer), Effect.orDie)
								raced.readdedHostnameId = readded.domain?.cloudflareHostnameId ?? null
							}
							return yield* cfApi.deleteHostname(id)
						}),
				}),
			)
		}

		// retains durable delete leases across an interrupted sweep and completes after lease expiry
		{
			const pageId = newPageId()
			const hang = { enabled: true }
			const enteredDelete = yield* Deferred.make<void>()
			yield* withPublisher(
				({ testDb, cloudflare, publisher }) =>
					Effect.gen(function* () {
						yield* seedPage(testDb, { id: pageId, slug: "acme" })
						const hostname = yield* cloudflare.api.createHostname("status.acme.com")
						const routeId = yield* cloudflare.api.createRoute("status.acme.com")
						yield* seedCleanup(testDb, {
							pageId,
							slug: null,
							deleteSnapshot: false,
							at: NOW,
							hostname: "status.acme.com",
							cloudflareHostnameId: hostname.id,
							cloudflareRouteId: routeId,
						})

						// Interrupt the first sweep while Cloudflare deletion is in flight.
						const firstAt = NOW + 60_000
						const fiber = yield* Effect.forkChild(publisher.sweep(firstAt))
						yield* Deferred.await(enteredDelete)
						yield* Fiber.interrupt(fiber)

						// Both IDs remain durably in status_page_cleanups with their delete leases.
						const afterInterrupt = yield* Effect.promise(() =>
							testDb.pglite.query<{
								cloudflare_hostname_id: string | null
								cloudflare_route_id: string | null
							}>(
								`SELECT cloudflare_hostname_id, cloudflare_route_id
								 FROM status_page_cleanups WHERE hostname = $1`,
								["status.acme.com"],
							),
						)
						const expectedLeaseUntil = firstAt + CLEANUP_DELETE_LEASE_MS
						assert.deepStrictEqual(afterInterrupt.rows, [
							{
								cloudflare_hostname_id: encodeCleanupDeleteLease(
									hostname.id,
									expectedLeaseUntil,
								),
								cloudflare_route_id: encodeCleanupDeleteLease(routeId, expectedLeaseUntil),
							},
						])
						assert.isTrue((yield* cloudflare.hostnames).has(hostname.id))
						assert.isTrue((yield* cloudflare.routes).has(routeId))

						// A sweep before the lease expires leaves the row alone instead of deleting it.
						hang.enabled = false
						const whileLeased = yield* publisher.sweep(firstAt + 60_000)
						assert.strictEqual(whileLeased.cleaned, 0)
						assert.strictEqual(whileLeased.cleanupsFailed, 0)
						assert.strictEqual((yield* cleanupRows(testDb)).length, 1)
						assert.isTrue((yield* cloudflare.hostnames).has(hostname.id))
						assert.isTrue((yield* cloudflare.routes).has(routeId))

						// Once the lease expires, the next sweep deletes both at Cloudflare and drops the row.
						const afterExpiry = yield* publisher.sweep(expectedLeaseUntil)
						assert.strictEqual(afterExpiry.cleaned, 1)
						assert.strictEqual(afterExpiry.cleanupsFailed, 0)
						assert.isFalse((yield* cloudflare.hostnames).has(hostname.id))
						assert.isFalse((yield* cloudflare.routes).has(routeId))
						assert.deepStrictEqual(yield* cleanupRows(testDb), [])
					}),
				(api) => api,
				(cfApi) => ({
					...cfApi,
					deleteRoute: (id) =>
						hang.enabled
							? Deferred.succeed(enteredDelete, undefined).pipe(Effect.andThen(Effect.never))
							: cfApi.deleteRoute(id),
					deleteHostname: (id) =>
						hang.enabled
							? Deferred.succeed(enteredDelete, undefined).pipe(Effect.andThen(Effect.never))
							: cfApi.deleteHostname(id),
				}),
			)
		}

		// API failure on deleteHostname clears succeeded routeId and stamps deleting:0 for immediate retry
		{
			const pageId = newPageId()
			const failHostname = { enabled: true }
			yield* withPublisher(
				({ testDb, cloudflare, publisher }) =>
					Effect.gen(function* () {
						yield* seedPage(testDb, { id: pageId, slug: "acme" })
						const hostname = yield* cloudflare.api.createHostname("status.acme.com")
						const routeId = yield* cloudflare.api.createRoute("status.acme.com")
						yield* seedCleanup(testDb, {
							pageId,
							slug: null,
							deleteSnapshot: false,
							at: NOW,
							hostname: "status.acme.com",
							cloudflareHostnameId: hostname.id,
							cloudflareRouteId: routeId,
						})

						const failed = yield* publisher.sweep(NOW + 60_000)
						assert.strictEqual(failed.cleaned, 0)
						assert.strictEqual(failed.cleanupsFailed, 1)
						assert.isFalse((yield* cloudflare.routes).has(routeId))
						assert.isTrue((yield* cloudflare.hostnames).has(hostname.id))

						// Route is cleared; hostname stays stamped with deleting:0 for immediate retry.
						const remaining = yield* Effect.promise(() =>
							testDb.pglite.query<{
								cloudflare_hostname_id: string | null
								cloudflare_route_id: string | null
							}>(
								`SELECT cloudflare_hostname_id, cloudflare_route_id
								 FROM status_page_cleanups WHERE hostname = $1`,
								["status.acme.com"],
							),
						)
						assert.deepStrictEqual(remaining.rows, [
							{
								cloudflare_hostname_id: encodeCleanupDeleteLease(hostname.id, 0),
								cloudflare_route_id: null,
							},
						])

						// The next sweep retries immediately without waiting for CLEANUP_DELETE_LEASE_MS.
						failHostname.enabled = false
						const retried = yield* publisher.sweep(NOW + 60_001)
						assert.strictEqual(retried.cleaned, 1)
						assert.strictEqual(retried.cleanupsFailed, 0)
						assert.isFalse((yield* cloudflare.hostnames).has(hostname.id))
						assert.deepStrictEqual(yield* cleanupRows(testDb), [])
					}),
				(api) => api,
				(cfApi) => ({
					...cfApi,
					deleteHostname: (id) =>
						failHostname.enabled
							? Effect.fail(
									new CustomHostnamesApiError({
										message: "Cloudflare 503",
										operation: "deleteHostname",
										status: 503,
									}),
								)
							: cfApi.deleteHostname(id),
				}),
			)
		}

		// NotConfigured deletes drop the edge host route while preserving durable Cloudflare IDs for a configured stage
		{
			const pageId = newPageId()
			const configured = { enabled: false }
			yield* withPublisher(
				({ testDb, store, cloudflare, publisher }) =>
					Effect.gen(function* () {
						yield* seedPage(testDb, { id: pageId, slug: "acme" })
						const hostname = yield* cloudflare.api.createHostname("status.acme.com")
						const routeId = yield* cloudflare.api.createRoute("status.acme.com")
						yield* seedCustomDomain(testDb, {
							pageId,
							hostname: "status.acme.com",
							status: "active",
							cloudflareHostnameId: hostname.id,
							cloudflareRouteId: routeId,
						})
						yield* publisher.sweep(NOW)
						assert.isTrue((yield* store.contents).kv.has(StatusPageKeys.host("status.acme.com")))
						yield* Effect.promise(() =>
							executeSql(testDb, `DELETE FROM status_page_custom_domains WHERE page_id = $1`, [
								pageId,
							]),
						)
						yield* seedCleanup(testDb, {
							pageId,
							slug: null,
							deleteSnapshot: false,
							at: NOW,
							hostname: "status.acme.com",
							cloudflareHostnameId: hostname.id,
							cloudflareRouteId: routeId,
						})

						const unconfiguredSweep = yield* publisher.sweep(NOW + 60_000)
						assert.strictEqual(unconfiguredSweep.cleaned, 0)
						assert.strictEqual(unconfiguredSweep.cleanupsFailed, 0)
						// Edge host route is removed even without Cloudflare credentials here.
						assert.isFalse((yield* store.contents).kv.has(StatusPageKeys.host("status.acme.com")))
						// Cloudflare handles remain durably leased in status_page_cleanups so a configured stage can delete them.
						const remaining = yield* Effect.promise(() =>
							testDb.pglite.query<{
								cloudflare_hostname_id: string | null
								cloudflare_route_id: string | null
							}>(
								`SELECT cloudflare_hostname_id, cloudflare_route_id
								 FROM status_page_cleanups WHERE hostname = $1`,
								["status.acme.com"],
							),
						)
						assert.deepStrictEqual(remaining.rows, [
							{
								cloudflare_hostname_id: encodeCleanupDeleteLease(hostname.id, 0),
								cloudflare_route_id: encodeCleanupDeleteLease(routeId, 0),
							},
						])

						// Once a configured stage runs, it deletes both Cloudflare resources and drains the row.
						configured.enabled = true
						const configuredSweep = yield* publisher.sweep(NOW + 60_001)
						assert.strictEqual(configuredSweep.cleaned, 1)
						assert.strictEqual(configuredSweep.cleanupsFailed, 0)
						assert.isFalse((yield* cloudflare.hostnames).has(hostname.id))
						assert.isFalse((yield* cloudflare.routes).has(routeId))
						assert.deepStrictEqual(yield* cleanupRows(testDb), [])
					}),
				(api) => api,
				(cfApi) => ({
					...cfApi,
					deleteRoute: (id) =>
						configured.enabled
							? cfApi.deleteRoute(id)
							: Effect.fail(
									new CustomHostnamesNotConfiguredError({
										message: "not configured",
									}),
								),
					deleteHostname: (id) =>
						configured.enabled
							? cfApi.deleteHostname(id)
							: Effect.fail(
									new CustomHostnamesNotConfiguredError({
										message: "not configured",
									}),
								),
				}),
			)
		}
	}),
)
