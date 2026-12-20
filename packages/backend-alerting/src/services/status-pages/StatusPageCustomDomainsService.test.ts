import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Layer, Ref, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { OrgId, type StatusPageId } from "@maple/primitives"
import { DnsTxtResolver } from "@maple/backend-platform/DnsTxtResolver"
import { useFreshTestDb, executeSql, type TestDb } from "@maple/backend-testing/test-pglite"
import { CloudflareCustomHostnames, type CloudflareCustomHostnamesApi } from "./CloudflareCustomHostnames"
import { encodeCleanupDeleteLease } from "./cleanup-delete-lease"
import { customDomainOwnershipRecord } from "./custom-domain-ownership"
import { StatusPageCustomDomainsService } from "./StatusPageCustomDomainsService"
import { StatusPagesService } from "./StatusPagesService"
import {
	cleanupRows,
	type InMemoryCustomHostnames,
	type InMemoryDns,
	makeInMemoryDns,
	NOW,
	newPageId,
	ORG,
	readPage,
	seedCustomDomain,
	seedPage,
} from "./status-page-test-support"

const freshDb = useFreshTestDb()

const OTHER_ORG = Schema.decodeSync(OrgId)("org_status_pages_other")
const TARGET = "status-domains.maple.test"

const withDomains = <A, E>(
	body: (ctx: {
		readonly testDb: TestDb
		readonly cloudflare: InMemoryCustomHostnames
		readonly dns: InMemoryDns
		readonly domains: StatusPageCustomDomainsService["Service"]
		readonly pages: StatusPagesService["Service"]
	}) => Effect.Effect<A, E>,
	options: {
		readonly cnameTarget?: string | null
		/** Stands in for parts of the double, to act while a check is mid-call to Cloudflare. */
		readonly api?: (api: CloudflareCustomHostnamesApi) => CloudflareCustomHostnamesApi
	} = {},
) =>
	Effect.gen(function* () {
		yield* TestClock.setTime(NOW)
		const testDb = freshDb()
		const cloudflare = yield* CloudflareCustomHostnames.makeInMemory({
			cnameTarget: options.cnameTarget === undefined ? TARGET : options.cnameTarget,
		})
		const dns = yield* makeInMemoryDns
		const layer = Layer.mergeAll(
			Layer.effect(StatusPageCustomDomainsService, StatusPageCustomDomainsService.make).pipe(
				Layer.provide(
					Layer.succeed(
						CloudflareCustomHostnames,
						options.api === undefined ? cloudflare.api : options.api(cloudflare.api),
					),
				),
				Layer.provide(Layer.succeed(DnsTxtResolver, dns.api)),
			),
			Layer.effect(StatusPagesService, StatusPagesService.make),
		).pipe(Layer.provide(testDb.layer))
		return yield* Effect.gen(function* () {
			const domains = yield* StatusPageCustomDomainsService
			const pages = yield* StatusPagesService
			return yield* body({ testDb, cloudflare, dns, domains, pages })
		}).pipe(Effect.provide(layer))
	})

/** Publishes the ownership record of the page's claim on `hostname`, as the zone's owner would. */
const publishOwnership = (dns: InMemoryDns, pageId: StatusPageId, hostname: string, orgId: OrgId = ORG) =>
	dns.publish(customDomainOwnershipRecord({ orgId, pageId, hostname }))

const moveToOtherOrg = (testDb: TestDb, pageId: StatusPageId) =>
	Effect.promise(() =>
		executeSql(testDb, `UPDATE status_pages SET org_id = $1 WHERE id = $2`, [OTHER_ORG, pageId]),
	)

const revision = (testDb: TestDb, pageId: string) =>
	readPage(testDb, pageId).pipe(Effect.map((row) => Number(row?.revision)))

const onlyHostnameId = (cloudflare: InMemoryCustomHostnames) =>
	cloudflare.hostnames.pipe(Effect.map((map) => [...map.keys()][0] ?? ""))

/** An effect to run once, the next time `before` wraps a Cloudflare call, ahead of that call. */
const interleave = Effect.gen(function* () {
	const next = yield* Ref.make<Effect.Effect<void>>(Effect.void)
	return {
		arm: (during: Effect.Effect<void, unknown>) => Ref.set(next, Effect.orDie(during)),
		before: <A, E>(call: Effect.Effect<A, E>) =>
			Ref.getAndSet(next, Effect.void).pipe(Effect.flatten, Effect.andThen(call)),
	}
})

const domainRows = (testDb: TestDb) =>
	Effect.promise(() =>
		testDb.pglite.query<{ page_id: string; hostname: string; cloudflare_hostname_id: string | null }>(
			`SELECT page_id, hostname, cloudflare_hostname_id FROM status_page_custom_domains ORDER BY page_id`,
		),
	).pipe(Effect.map((result) => result.rows))

const queuedCloudflareRemovals = (testDb: TestDb) =>
	Effect.promise(() =>
		testDb.pglite.query<{
			hostname: string
			cloudflare_hostname_id: string | null
			cloudflare_route_id: string | null
		}>(
			`SELECT hostname, cloudflare_hostname_id, cloudflare_route_id FROM status_page_cleanups
			 WHERE cloudflare_hostname_id IS NOT NULL OR cloudflare_route_id IS NOT NULL`,
		),
	).pipe(Effect.map((result) => result.rows))

describe("StatusPageCustomDomainsService", () => {
	it.effect("a record published for another organization or another page does not verify", () =>
		withDomains(({ testDb, cloudflare, dns, domains }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				const otherPage = newPageId()
				yield* seedPage(testDb, { id: pageId, slug: "acme" })
				yield* seedPage(testDb, { id: otherPage, slug: "other" })
				yield* publishOwnership(dns, pageId, "status.acme.com", OTHER_ORG)
				yield* publishOwnership(dns, otherPage, "status.acme.com")
				yield* publishOwnership(dns, pageId, "status.acme.io")

				yield* domains.set(ORG, pageId, "status.acme.com")
				const checked = yield* domains.check(ORG, pageId)
				assert.strictEqual(checked.domain?.status, "pending_dns")
				assert.isNull(checked.domain?.cloudflareHostnameId ?? null)
				assert.strictEqual((yield* cloudflare.hostnames).size, 0)
			}),
		),
	)

	it.effect("moves through DNS and certificate to active on the poll, and republishes the page", () =>
		withDomains(({ testDb, cloudflare, dns, domains }) =>
			Effect.gen(function* () {
				const pageId = newPageId()
				yield* seedPage(testDb, { id: pageId, slug: "acme" })
				yield* publishOwnership(dns, pageId, "status.acme.com")
				yield* domains.set(ORG, pageId, "status.acme.com")
				const id = yield* onlyHostnameId(cloudflare)
				const before = yield* revision(testDb, pageId)

				yield* cloudflare.setHostname(id, {
					status: "active",
					sslStatus: "pending_validation",
					errors: [],
				})
				yield* TestClock.adjust(60_000)
				const first = yield* domains.poll(NOW + 60_000)
				assert.strictEqual(first.checked, 1)
				const pendingSsl = yield* domains.get(ORG, pageId)
				assert.strictEqual(pendingSsl.domain?.status, "pending_ssl")
				// Verified: the ownership record is no longer asked for.
				assert.deepStrictEqual(
					Arr.map(pendingSsl.domain?.dnsRecords ?? [], (record) => record.purpose),
					["routing"],
				)
				assert.strictEqual(yield* revision(testDb, pageId), before)

				yield* cloudflare.setHostname(id, { sslStatus: "active" })
				yield* TestClock.adjust(60_000)
				const second = yield* domains.poll(NOW + 120_000)
				assert.strictEqual(second.activated, 1)
				const active = yield* domains.get(ORG, pageId)
				assert.strictEqual(active.domain?.status, "active")
				assert.strictEqual(active.domain?.activatedAt, NOW + 120_000)
				assert.isNull(active.domain?.lastError ?? null)
				assert.strictEqual(yield* revision(testDb, pageId), before + 1)
			}),
		),
	)

	it.effect("rejects hostnames that cannot be a custom domain", () =>
		Effect.gen(function* () {
			yield* withDomains(({ testDb, domains }) =>
				Effect.gen(function* () {
					const pageId = newPageId()
					yield* seedPage(testDb, { id: pageId, slug: "acme" })
					for (const hostname of [
						"acme.com",
						"status.maple.dev",
						"10.0.0.1",
						"https://status.acme.com",
						"a_b.acme.com",
					]) {
						const exit = yield* Effect.exit(domains.set(ORG, pageId, hostname))
						assert.isTrue(Exit.isFailure(exit), hostname)
						if (Exit.isFailure(exit)) {
							const error = exit.cause.reasons[0]
							assert.strictEqual(
								error?._tag === "Fail" ? error.error._tag : null,
								"@maple/http/errors/StatusPageValidationError",
								hostname,
							)
						}
					}
				}),
			)

			// refuses a hostname another org's page has proved it owns
			yield* withDomains(({ testDb, dns, domains }) =>
				Effect.gen(function* () {
					const pageId = newPageId()
					const otherPage = newPageId()
					yield* seedPage(testDb, { id: pageId, slug: "acme" })
					yield* seedPage(testDb, { id: otherPage, slug: "other" })
					yield* moveToOtherOrg(testDb, otherPage)
					yield* publishOwnership(dns, otherPage, "status.acme.com", OTHER_ORG)
					const held = yield* domains.set(OTHER_ORG, otherPage, "status.acme.com")
					// Even with its own record published, a page cannot take a hostname another has proved.
					yield* publishOwnership(dns, pageId, "status.acme.com")

					const exit = yield* Effect.exit(domains.set(ORG, pageId, "status.acme.com"))
					const reason = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined
					assert.strictEqual(
						reason?._tag === "Fail" ? reason.error._tag : null,
						"@maple/http/errors/StatusPageCustomDomainTakenError",
					)
					assert.deepStrictEqual((yield* domains.get(OTHER_ORG, otherPage)).domain, held.domain)
					assert.isNull((yield* domains.get(ORG, pageId)).domain)
				}),
			)

			// never touches another org's page
			yield* withDomains(({ testDb, domains }) =>
				Effect.gen(function* () {
					const pageId = newPageId()
					yield* seedPage(testDb, { id: pageId, slug: "acme" })
					const exit = yield* Effect.exit(domains.set(OTHER_ORG, pageId, "status.acme.com"))
					const reason = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined
					assert.strictEqual(
						reason?._tag === "Fail" ? reason.error._tag : null,
						"@maple/http/errors/StatusPageNotFoundError",
					)
				}),
			)

			// says custom domains are unavailable where Cloudflare is not configured
			yield* withDomains(
				({ testDb, domains }) =>
					Effect.gen(function* () {
						const pageId = newPageId()
						yield* seedPage(testDb, { id: pageId, slug: "acme" })
						const view = yield* domains.get(ORG, pageId)
						assert.isFalse(view.available)
						const exit = yield* Effect.exit(domains.set(ORG, pageId, "status.acme.com"))
						const reason = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined
						assert.strictEqual(
							reason?._tag === "Fail" ? reason.error._tag : null,
							"@maple/http/errors/StatusPageCustomDomainsUnavailableError",
						)
						assert.deepStrictEqual(yield* domains.poll(NOW), {
							checked: 0,
							activated: 0,
							failed: 0,
							errored: 0,
							expired: 0,
						})
					}),
				{ cnameTarget: null },
			)

			// never reads, checks or removes another org's domain
			yield* withDomains(({ testDb, domains }) =>
				Effect.gen(function* () {
					const pageId = newPageId()
					yield* seedPage(testDb, { id: pageId, slug: "acme" })
					yield* seedCustomDomain(testDb, {
						pageId,
						hostname: "status.acme.com",
						status: "active",
						cloudflareHostnameId: "cfh-acme",
						cloudflareRouteId: "route-acme",
					})
					const before = yield* domainRows(testDb)

					for (const attempt of [
						domains.get(OTHER_ORG, pageId),
						domains.check(OTHER_ORG, pageId),
						domains.remove(OTHER_ORG, pageId),
					]) {
						const refused = yield* Effect.flip(attempt)
						assert.strictEqual(refused._tag, "@maple/http/errors/StatusPageNotFoundError")
					}
					assert.deepStrictEqual(yield* domainRows(testDb), before)
					assert.deepStrictEqual(yield* cleanupRows(testDb), [])
				}),
			)
		}),
	)

	it.effect("a check racing another keeps the hostname the other created", () =>
		Effect.gen(function* () {
			const race = yield* interleave
			yield* withDomains(
				({ testDb, cloudflare, dns, domains }) =>
					Effect.gen(function* () {
						const pageId = newPageId()
						yield* seedPage(testDb, { id: pageId, slug: "acme" })
						// While set's check asks Cloudflare, a "Check now" creates the hostname first.
						yield* race.arm(domains.check(ORG, pageId))

						yield* publishOwnership(dns, pageId, "status.acme.com")
						const result = yield* domains.set(ORG, pageId, "status.acme.com")
						const id = yield* onlyHostnameId(cloudflare)
						assert.strictEqual((yield* cloudflare.hostnames).size, 1)
						assert.strictEqual(result.domain?.status, "pending_dns")
						assert.strictEqual(result.domain?.cloudflareHostnameId, id)
						assert.strictEqual((yield* domains.get(ORG, pageId)).domain?.cloudflareHostnameId, id)
						assert.deepStrictEqual(yield* cleanupRows(testDb), [])
					}),
				{
					api: (api) => ({
						...api,
						createHostname: (hostname) => race.before(api.createHostname(hostname)),
					}),
				},
			)

			// does not take over a hostname another organization's removal still has queued
			yield* withDomains(({ testDb, cloudflare, dns, domains }) =>
				Effect.gen(function* () {
					const pageId = newPageId()
					const otherPage = newPageId()
					yield* seedPage(testDb, { id: pageId, slug: "acme" })
					yield* seedPage(testDb, { id: otherPage, slug: "other" })
					yield* moveToOtherOrg(testDb, otherPage)
					yield* publishOwnership(dns, otherPage, "status.acme.com", OTHER_ORG)
					yield* domains.set(OTHER_ORG, otherPage, "status.acme.com")
					const id = yield* onlyHostnameId(cloudflare)
					yield* domains.remove(OTHER_ORG, otherPage)

					const result = yield* domains.set(ORG, pageId, "status.acme.com")
					assert.strictEqual(result.domain?.status, "pending_dns")
					assert.isNull(result.domain?.cloudflareHostnameId ?? null)
					assert.isNull(result.domain?.cloudflareRouteId ?? null)
					// The other organization's teardown keeps what it has to remove.
					assert.deepStrictEqual(
						Arr.map(yield* queuedCloudflareRemovals(testDb), (row) => row.cloudflare_hostname_id),
						[id],
					)
				}),
			)

			// adopts this organization's queued Cloudflare IDs atomically inside claim, before refresh runs
			const observed = { adoptedBeforeRefresh: false, queuedBeforeRefresh: -1 }
			let currentDb: TestDb | null = null
			yield* withDomains(
				({ testDb, cloudflare, dns, domains }) =>
					Effect.gen(function* () {
						currentDb = testDb
						const pageId = newPageId()
						yield* seedPage(testDb, { id: pageId, slug: "acme" })
						yield* publishOwnership(dns, pageId, "status.acme.com")
						yield* domains.set(ORG, pageId, "status.acme.com")
						const id = yield* onlyHostnameId(cloudflare)
						yield* domains.remove(ORG, pageId)

						const readded = yield* domains.set(ORG, pageId, "status.acme.com")
						assert.strictEqual(readded.domain?.cloudflareHostnameId, id)
						assert.isTrue(observed.adoptedBeforeRefresh)
						assert.strictEqual(observed.queuedBeforeRefresh, 0)
					}),
				{
					api: (api) => ({
						...api,
						getHostname: (hostnameId) =>
							Effect.gen(function* () {
								// If claim adopted inside its transaction, getHostname is called immediately
								// with the adopted ID and the cleanup row's Cloudflare IDs are already cleared.
								observed.adoptedBeforeRefresh = hostnameId.length > 0
								if (currentDb !== null) {
									observed.queuedBeforeRefresh = (yield* queuedCloudflareRemovals(
										currentDb,
									)).length
								}
								return yield* api.getHostname(hostnameId)
							}),
					}),
				},
			)

			// never adopts queued Cloudflare IDs that already carry a deleting lease
			yield* withDomains(({ testDb, cloudflare, dns, domains }) =>
				Effect.gen(function* () {
					const pageId = newPageId()
					yield* seedPage(testDb, { id: pageId, slug: "acme" })
					yield* publishOwnership(dns, pageId, "status.acme.com")
					yield* domains.set(ORG, pageId, "status.acme.com")
					const id = yield* onlyHostnameId(cloudflare)
					yield* domains.remove(ORG, pageId)
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							`UPDATE status_page_cleanups
							 SET cloudflare_hostname_id = $1, cloudflare_route_id = $2
							 WHERE hostname = $3`,
							[
								encodeCleanupDeleteLease(id, 0),
								encodeCleanupDeleteLease("route-in-flight", 0),
								"status.acme.com",
							],
						),
					)

					// Ownership remains published so set() reaches refresh -> createHostname -> findHostname;
					// neither direct adoption nor provider rediscovery may reuse the deletion target `id`.
					const readded = yield* domains.set(ORG, pageId, "status.acme.com")
					assert.notStrictEqual(readded.domain?.cloudflareHostnameId, id)
					assert.notStrictEqual(
						readded.domain?.cloudflareHostnameId,
						encodeCleanupDeleteLease(id, 0),
					)
					assert.isNull(readded.domain?.cloudflareHostnameId)
					assert.deepStrictEqual(
						Arr.map(yield* queuedCloudflareRemovals(testDb), (row) => [
							row.cloudflare_hostname_id,
							row.cloudflare_route_id,
						]),
						[[encodeCleanupDeleteLease(id, 0), encodeCleanupDeleteLease("route-in-flight", 0)]],
					)
				}),
			)
		}),
	)
})
